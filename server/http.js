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

export function limitedBody(request, limit) {
  const error = new ApiError(413, { stage: 'body-too-large', msg: '请求体太大' })
  if (Number(request.headers.get('content-length')) > limit) {
    request.body?.cancel().catch(() => {})
    throw error
  }
  let bytes = 0
  return request.body?.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > limit) throw error
      controller.enqueue(chunk)
    },
  }))
}

export async function readJson(request) {
  try {
    const body = await new Response(limitedBody(request, MAX_BODY_BYTES)).json()
    return body && typeof body === 'object' ? body : {}
  } catch (error) {
    if (error instanceof ApiError) throw error
    return {}
  }
}

export async function withDeadline(ms, operation) {
  const controller = new AbortController()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('上游请求超时'))
    }, ms)
  })
  try {
    return await Promise.race([operation(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}
