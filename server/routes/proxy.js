import { ApiError } from '../http.js'
import { withUserAgent } from '../user-agent.js'
import { corsHeadersFor } from '../cors.js'
import { isAdmitted } from '../admission.js'
import { createRequestRateLimiter, requestSourceIp } from '../rate-limit.js'
import { logRequest } from '../log-redact.js'

const FILE_ORIGIN = 'https://fileucloud.bupt.edu.cn'
const SOURCE_ORIGIN = 'https://ucloud.bupt.edu.cn'

export const FILE_CONNECT_TIMEOUT_MS = 15_000
export const FILE_IDLE_TIMEOUT_MS = 60_000
const FILE_REQUESTS_PER_MINUTE = 60
const FILE_MAX_CONCURRENT = 8

const FORWARD_REQUEST_HEADERS = [
  'range', 'if-range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since',
]

// 同源部署下这些类型若以 inline 返回，浏览器会当作本站页面/脚本执行。
const ACTIVE_INLINE_TYPE = /^(?:text\/html|application\/xhtml\+xml|image\/svg\+xml|text\/xml|application\/xml|text\/javascript|application\/javascript|application\/ecmascript|text\/css)$/i

export function normalizeProxyResponse(response, extraHeaders = {}, body = response.body) {
  const headers = new Headers(extraHeaders)
  for (const name of ['content-type', 'content-disposition', 'content-range', 'accept-ranges',
    'etag', 'last-modified', 'content-length']) {
    if (response.headers.has(name)) headers.set(name, response.headers.get(name))
  }
  if (response.headers.has('content-encoding')) headers.delete('content-length')

  const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const responseBody = response.status === 204 || response.status === 304 ? null : body
  if (responseBody !== null && (!mime || ACTIVE_INLINE_TYPE.test(mime))) {
    // 危险或未知类型一律强制下载，覆盖上游的 inline；304/204 不带 body，不改语义。
    headers.set('Content-Disposition', 'attachment')
  }
  headers.set('X-Content-Type-Options', 'nosniff')
  headers.set('Referrer-Policy', 'no-referrer')
  headers.set('Cache-Control', 'private, no-store')
  return new Response(responseBody, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * 给上游流包一层空闲超时：每次收到数据 chunk 重置计时；空闲超时 abort 上游
 * 并让响应流以 502 错误结束。客户端取消时同步取消上游 reader。
 */
function wrapUpstreamBody(source, { controller, idleTimeoutMs, onFinish, onIdleTimeout }) {
  const reader = source.getReader()
  let timer
  let finished = false
  let streamControllerRef = null

  const clearTimer = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const markFinished = () => {
    if (finished) return false
    finished = true
    clearTimer()
    onFinish()
    return true
  }
  const arm = () => {
    if (finished) return
    clearTimer()
    timer = setTimeout(() => {
      if (finished) return
      const error = new ApiError(502, { msg: '上游文件传输空闲超时' })
      controller.abort()
      reader.cancel().catch(() => {})
      if (markFinished()) {
        onIdleTimeout?.()
        try {
          streamControllerRef?.error(error)
        } catch {
          // 流可能已被消费方取消
        }
      }
    }, idleTimeoutMs)
    timer?.unref?.()
  }

  return new ReadableStream({
    async pull(streamController) {
      streamControllerRef = streamController
      if (finished) return
      if (timer === undefined) arm()
      try {
        const { done, value } = await reader.read()
        if (finished) return
        if (done) {
          if (markFinished()) streamControllerRef.close()
          return
        }
        // 每个数据 chunk 重置空闲计时
        arm()
        streamController.enqueue(value)
      } catch (error) {
        if (markFinished()) {
          try {
            streamController.error(error)
          } catch {
            // 流可能已关闭
          }
        }
      }
    },
    async cancel(reason) {
      if (!markFinished()) return
      controller.abort()
      await reader.cancel(reason).catch(() => {})
    },
  })
}

/**
 * /file/* → https://fileucloud.bupt.edu.cn/*
 *
 * 只处理 GET：附件下载与视频 Range 请求都只需要读。
 */
export function mountProxyRoutes(app, { allowedOrigins = [], fileLimits = {} } = {}) {
  const connectTimeoutMs = fileLimits.connectTimeoutMs ?? FILE_CONNECT_TIMEOUT_MS
  const idleTimeoutMs = fileLimits.idleTimeoutMs ?? FILE_IDLE_TIMEOUT_MS
  const maxRequests = fileLimits.maxRequests ?? FILE_REQUESTS_PER_MINUTE
  const windowMs = fileLimits.windowMs ?? 60_000
  const maxConcurrent = fileLimits.maxConcurrent ?? FILE_MAX_CONCURRENT
  const rateLimit = createRequestRateLimiter({ maxRequests, windowMs })
  const active = new Map()

  const handler = async (c) => {
    const own = new URL(c.req.url)
    const iface = requestSourceIp(c)
    const current = active.get(iface) || 0
    if (current >= maxConcurrent) {
      throw new ApiError(429, {
        stage: 'rate-limit',
        msg: '文件下载并发请求太多，请稍后再试',
        retryAfter: 1,
      })
    }
    active.set(iface, current + 1)
    let released = false
    const release = () => {
      if (released) return
      released = true
      const remaining = (active.get(iface) || 0) - 1
      if (remaining > 0) active.set(iface, remaining)
      else active.delete(iface)
    }

    const target = new URL(FILE_ORIGIN)
    target.pathname = own.pathname.replace(/^\/file/, '') || '/'
    target.search = own.search

    // 请求头白名单：只透传读取所需的 Range / If-*；不透传代理头、会话头、客户端 IP。
    const headers = new Headers()
    for (const name of FORWARD_REQUEST_HEADERS) {
      if (c.req.header(name)) headers.set(name, c.req.header(name))
    }
    headers.set('Origin', SOURCE_ORIGIN)
    headers.set('Referer', `${SOURCE_ORIGIN}/`)

    const controller = new AbortController()
    let connectTimer
    let response
    try {
      const connectTimeout = new Promise((_, reject) => {
        connectTimer = setTimeout(() => {
          controller.abort()
          c.set('logError', { stage: 'file-proxy', code: 'UPSTREAM_CONNECT_TIMEOUT' })
          reject(new ApiError(502, { msg: `连接上游服务超时 ${target.hostname}` }))
        }, connectTimeoutMs)
      })
      try {
        response = await Promise.race([
          fetch(
            new Request(target, withUserAgent({ method: 'GET', headers })),
            { signal: controller.signal, redirect: 'manual' },
          ),
          connectTimeout,
        ])
      } finally {
        clearTimeout(connectTimer)
      }
    } catch (error) {
      release()
      if (error instanceof ApiError) throw error
      c.set('logError', {
        stage: 'file-proxy',
        code: 'UPSTREAM_CONNECT_FAILED',
        upstreamCode: error?.cause?.code || error?.code,
      })
      throw new ApiError(502, `无法连接上游服务 ${target.hostname}`)
    }

    try {
      if (response.status >= 300 && response.status < 400 && response.status !== 304) {
        await response.body?.cancel().catch(() => {})
        c.set('logError', { stage: 'file-proxy', code: 'UPSTREAM_REDIRECT' })
        throw new ApiError(502, '上游文件服务返回了重定向，已拒绝跟随')
      }

      // 中间件设的 CORS 头对原始 Response 不生效，这里自己补。
      // Vary: Origin 无条件带：共享缓存可能把「无 CORS 头」的响应错发给放行来源。
      const cors = { Vary: 'Origin', ...corsHeadersFor(c.req.header('Origin') || '', allowedOrigins) }
      if (!response.body || response.status === 204 || response.status === 304) {
        release()
        return normalizeProxyResponse(response, cors, null)
      }
      const body = wrapUpstreamBody(response.body, {
        controller,
        idleTimeoutMs,
        onFinish: release,
        onIdleTimeout: () => logRequest(c, 'error', 'request', {
          status: 502,
          stage: 'file-proxy',
          code: 'UPSTREAM_IDLE_TIMEOUT',
        }),
      })
      return normalizeProxyResponse(response, cors, body)
    } catch (error) {
      release()
      throw error
    }
  }

  const limited = rateLimit(handler)
  const routeHandler = (c) => {
    // Hono 会把 HEAD 映射到 GET 路由并丢弃响应体；若不在这里拦截，
    // 上游 GET 仍会发出并占用并发槽（直到空闲超时），可能被用来持续锁死下载。
    if (c.req.method !== 'GET') {
      throw new ApiError(405, { stage: 'file-proxy', msg: '文件代理只支持 GET' })
    }
    if (!isAdmitted(c.req.raw, allowedOrigins, c.get('localDevelopment'))) {
      throw new ApiError(403, '来源不在白名单内，拒绝代理该请求')
    }
    return limited(c)
  }

  app.get('/file', routeHandler)
  app.get('/file/*', routeHandler)
}
