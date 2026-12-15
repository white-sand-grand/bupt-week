import { api, ApiError, backendUrl } from './client.js'

const UPLOAD_PATH = '/api/ucloud/assignment/upload'
const UPLOAD_STALL_MS = 45_000
// 给 Cloudflare 约 100 秒的单请求上限留余量，避免界面等待到连接已被边缘断开。
const UPLOAD_RESPONSE_MS = 90_000
const VIEW_TIMEOUT_MS = 20_000
const SUBMIT_TIMEOUT_MS = 90_000

/** 为 fetch 请求加超时，并把外部取消信号的 abort 透传下去。 */
async function withTimeout(timeoutMs, signal, run) {
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const forwardAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) controller.abort()
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    return await run(controller.signal)
  } catch (error) {
    if (timedOut) {
      const timeoutError = new Error('请求超时，请稍后重试')
      timeoutError.name = 'TimeoutError'
      throw timeoutError
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', forwardAbort)
  }
}

export const getAssignmentSubmitView = (sessionId, assignmentId, { signal } = {}) =>
  withTimeout(VIEW_TIMEOUT_MS, signal, (requestSignal) =>
    api('/api/ucloud/assignment/submit-view', {
      method: 'POST',
      body: { sessionId, assignmentId },
      signal: requestSignal,
    }),
  ).then((data) => data.submitView)

export const submitAssignment = (sessionId, { assignmentId, content, attachmentIds, signal } = {}) =>
  withTimeout(SUBMIT_TIMEOUT_MS, signal, (requestSignal) =>
    api('/api/ucloud/assignment/submit', {
      method: 'POST',
      body: { sessionId, assignmentId, content, attachmentIds },
      signal: requestSignal,
    }),
  )

function jsonPayload(xhr) {
  try {
    return JSON.parse(xhr.responseText)
  } catch {
    return null
  }
}

/** 使用 XHR 获得上传进度；FormData 边界由浏览器生成，后端原样流式转发。 */
export function uploadAssignmentFile(sessionId, { file, userId, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    if (!sessionId || !userId) {
      reject(new ApiError('云邮会话或用户信息缺失，请重新登录', { status: 401, stage: 'ucloud-auth' }))
      return
    }
    if (signal?.aborted) {
      reject(new DOMException('上传已取消', 'AbortError'))
      return
    }

    const form = new FormData()
    form.append('file', file)
    form.append('userId', String(userId))
    // 云邮前端当前版本会同时发送 userId 与 userld（小写 L）。
    form.append('userld', String(userId))
    form.append('bizType', '3')

    const xhr = new XMLHttpRequest()
    const startedAt = Date.now()
    let timer = null
    let failure = null
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const finish = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      callback(value)
    }
    const arm = (milliseconds, message) => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        failure = new Error(message)
        failure.name = 'TimeoutError'
        xhr.abort()
      }, milliseconds)
    }
    const onAbort = () => xhr.abort()

    xhr.open('POST', backendUrl(UPLOAD_PATH))
    xhr.setRequestHeader('X-BUPT-Session-Id', sessionId)
    xhr.upload.onprogress = (event) => {
      arm(UPLOAD_STALL_MS, '上传长时间没有进展，请检查网络后重试。')
      onProgress?.({
        loaded: event.loaded,
        total: event.lengthComputable ? event.total : file.size,
        elapsedMs: Date.now() - startedAt,
        sent: false,
      })
    }
    xhr.upload.onload = () => {
      arm(UPLOAD_RESPONSE_MS, '文件已发出，但学校服务器长时间没有响应。')
      onProgress?.({ loaded: file.size, total: file.size, elapsedMs: Date.now() - startedAt, sent: true })
    }
    xhr.onload = () => {
      const payload = jsonPayload(xhr)
      if (xhr.status < 200 || xhr.status >= 300 || payload?.success !== true) {
        finish(reject, new ApiError(payload?.msg || `附件上传失败（HTTP ${xhr.status}）`, {
          status: xhr.status,
          stage: payload?.stage || 'ucloud-assignment-upload',
          code: payload?.code,
        }))
        return
      }
      const attachmentId = payload.data?.attachmentId
      if (typeof attachmentId !== 'string' || !attachmentId) {
        finish(reject, new ApiError('学校没有返回附件编号，请先核对云邮记录', { status: 502, stage: 'ucloud-assignment-upload' }))
        return
      }
      finish(resolve, attachmentId)
    }
    xhr.onerror = () => finish(reject, new TypeError('网络连接中断，附件上传结果未知。'))
    xhr.onabort = () => finish(reject, failure || new DOMException('上传已取消', 'AbortError'))
    signal?.addEventListener('abort', onAbort, { once: true })
    arm(UPLOAD_STALL_MS, '上传长时间没有进展，请检查网络后重试。')
    xhr.send(form)
  })
}
