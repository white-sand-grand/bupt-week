import { withUpstreamTimeout } from './upstream.js'

export class ApiError extends Error {
  /**
   * @param {number} status HTTP 状态码
   * @param {string|{msg?: string, stage?: string}} body 字符串或错误详情对象
   */
  constructor(status, body) {
    const detail = typeof body === 'string' ? { msg: body } : body || {}
    super(detail.msg || '请求失败')
    this.name = 'ApiError'
    this.status = status
    this.stage = detail.stage
    this.upstreamCode = typeof detail.upstreamCode === 'string' ? detail.upstreamCode : ''
    this.upstreamStatus = Number.isFinite(detail.upstreamStatus) ? detail.upstreamStatus : undefined
    this.code = typeof detail.code === 'string' ? detail.code : ''
    // 保留原始网络/上游异常供调用方分类；不进入响应体。
    this.cause = detail.cause
    this.body = { success: false, msg: this.message,
      ...(detail.stage ? { stage: detail.stage } : {}),
      ...(typeof detail.code === 'string' ? { code: detail.code } : {}),
      ...(Number.isFinite(detail.retryAfter) ? { retryAfter: detail.retryAfter } : {}),
    }
  }
}

/** 请求体上限：最大的合法载荷是班级作业正文（2000 字），128KB 是数十倍富余。
 *  超限直接 413——没有这道闸，一个匿名 logout 带几百 MB 的 JSON 就能把
 *  Node 入口的内存打尖（Workers 有自身的请求体限制，Node 没有）。 */
const MAX_BODY_BYTES = 128 * 1024

function bodyTooLargeError() {
  return new ApiError(413, { stage: 'body-too-large', msg: '请求体太大' })
}

function declaredTooLarge(request, limit) {
  const raw = request.headers.get('content-length')
  if (raw === null || raw === '') return false
  const declared = Number(raw)
  return Number.isFinite(declared) && declared > limit
}

/**
 * 把请求体包装成按总字节限流的流（上传用），Content-Length 仅作快速预检。
 * 超限时立即取消底层 reader 并让流以 413 ApiError 失败，不缓冲整个请求体。
 */
export function limitedBody(request, limit) {
  const error = bodyTooLargeError()
  if (declaredTooLarge(request, limit)) {
    request.body?.cancel().catch(() => {})
    throw error
  }
  if (!request.body) return null
  const reader = request.body.getReader()
  let bytes = 0
  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            controller.close()
            return
          }
          if (!value || value.byteLength === 0) continue
          bytes += value.byteLength
          if (bytes > limit) {
            await reader.cancel().catch(() => {})
            controller.error(error)
            return
          }
          controller.enqueue(value)
          return
        }
      } catch (cause) {
        controller.error(cause)
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason)
      } catch {
        // 取消是尽力而为
      }
    },
  })
}

/** 按 UTF-8 字节读取 JSON（128 KiB 上限），用 TextDecoder 解码，超限立即 cancel。 */
export async function readJson(request) {
  if (declaredTooLarge(request, MAX_BODY_BYTES)) {
    await request.body?.cancel().catch(() => {})
    throw bodyTooLargeError()
  }
  if (!request.body) return {}
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      bytes += value.byteLength
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {})
        throw bodyTooLargeError()
      }
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } catch (error) {
    if (error instanceof ApiError) throw error
    return {}
  }
  try {
    const body = JSON.parse(text)
    return body && typeof body === 'object' ? body : {}
  } catch {
    return {}
  }
}

export async function withDeadline(ms, operation) {
  return withUpstreamTimeout(ms, operation)
}
