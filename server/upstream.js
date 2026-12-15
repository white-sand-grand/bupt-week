/**
 * 统一的上游请求超时封装（Node / Workers 共用，不依赖平台 API）。
 *
 * 关键约束：AbortController 的 signal 必须同时覆盖 fetch 与响应体解析；
 * 超时既 abort signal，也立刻 reject（即使某个实现不响应 abort）。
 * 具体服务负责把超时映射成带 stage 的 502/503，不能映射成 401。
 */

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 25_000

export class UpstreamTimeoutError extends Error {
  constructor(timeoutMs) {
    super(`上游请求超时（${timeoutMs}ms）`)
    this.name = 'UpstreamTimeoutError'
    // 让 describeNetworkError 等既有文案识别为连接超时
    this.code = 'ETIMEDOUT'
    this.timeoutMs = timeoutMs
  }
}

export function isUpstreamTimeout(error) {
  return error instanceof UpstreamTimeoutError
    || error?.name === 'TimeoutError'
    || error?.code === 'ETIMEDOUT'
    || error?.cause?.code === 'ETIMEDOUT'
}

/**
 * 给一段上游操作（通常包含 fetch + 响应体解析）套应用级 deadline。
 * @param {number} timeoutMs
 * @param {(signal: AbortSignal) => Promise<any>} operation
 */
export async function withUpstreamTimeout(timeoutMs, operation) {
  const controller = new AbortController()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new UpstreamTimeoutError(timeoutMs))
    }, timeoutMs)
  })
  try {
    return await Promise.race([operation(controller.signal), deadline])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 统一的上游 fetch：signal 覆盖 fetch 与 read(response) 整个阶段。
 *
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit} options
 * @param {{ timeoutMs?: number, read?: 'json'|'text'|'none'|((response: Response) => Promise<any>) }} config
 * @returns {Promise<{ response: Response, body: any }>}
 */
export function fetchWithTimeout(fetchImpl, url, options = {}, {
  timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  read = 'json',
} = {}) {
  return withUpstreamTimeout(timeoutMs, async (signal) => {
    const response = await fetchImpl(url, { ...options, signal })
    if (read === 'none') return { response, body: undefined }
    if (read === 'text') return { response, body: await response.text() }
    if (read === 'json') return { response, body: await response.json().catch(() => null) }
    return { response, body: await read(response) }
  })
}
