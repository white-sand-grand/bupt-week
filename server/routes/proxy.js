import { ApiError } from '../http.js'
import { withUserAgent } from '../user-agent.js'
import { corsHeadersFor } from '../cors.js'
import { isAdmitted } from '../admission.js'

const FILE_ORIGIN = 'https://fileucloud.bupt.edu.cn'
const SOURCE_ORIGIN = 'https://ucloud.bupt.edu.cn'

const UPSTREAM_TIMEOUT_MS = 120_000

export function normalizeProxyResponse(response, extraHeaders = {}) {
  const headers = new Headers(extraHeaders)
  for (const name of ['content-type', 'content-disposition', 'content-range', 'accept-ranges',
    'etag', 'last-modified', 'content-length']) {
    if (response.headers.has(name)) headers.set(name, response.headers.get(name))
  }
  if (response.headers.has('content-encoding')) headers.delete('content-length')
  headers.set('Cache-Control', 'private, no-store')
  const body = response.status === 204 || response.status === 304 ? null : response.body
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

/**
 * /file/* → https://fileucloud.bupt.edu.cn/*
 *
 * 只处理 GET：附件下载与视频 Range 请求都只需要读。
 */
export function mountProxyRoutes(app, { allowedOrigins = [] } = {}) {
  const handler = async (c) => {
    const own = new URL(c.req.url)
    if (!isAdmitted(c.req.raw, allowedOrigins, c.get('localDevelopment'))) {
      throw new ApiError(403, '来源不在白名单内，拒绝代理该请求')
    }

    const incoming = own
    const target = new URL(FILE_ORIGIN)
    target.pathname = incoming.pathname.replace(/^\/file/, '') || '/'
    target.search = incoming.search

    // 显式构造请求头，只透传读取所需的头（Range 等）。不从 c.req.raw 复制请求
    // 对象——那头是 immutable 的，改写会抛错。
    const headers = new Headers()
    for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
      if (c.req.header(name)) headers.set(name, c.req.header(name))
    }
    headers.set('Origin', SOURCE_ORIGIN)
    headers.set('Referer', `${SOURCE_ORIGIN}/`)

    let response
    try {
      response = await fetch(
        new Request(target, withUserAgent({ method: 'GET', headers })),
        { signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
      )
    } catch (error) {
      // 不把原因吞掉：只报"连不上"而不说为什么，排查时等于没报。
      console.error('[proxy] 上游请求失败', {
        hostname: target.hostname,
        message: error?.message,
        cause: error?.cause?.message || error?.cause?.code,
      })
      throw new ApiError(502, `无法连接上游服务 ${target.hostname}`)
    }

    // 中间件设的 CORS 头对原始 Response 不生效，这里自己补。
    // Vary: Origin 无条件带：共享缓存可能把「无 CORS 头」的响应错发给放行来源。
    const cors = { Vary: 'Origin', ...corsHeadersFor(c.req.header('Origin') || '', allowedOrigins) }
    return normalizeProxyResponse(response, cors)
  }

  app.get('/file', handler)
  app.get('/file/*', handler)
}
