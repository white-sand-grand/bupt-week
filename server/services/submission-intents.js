import { ApiError } from '../http.js'

/**
 * 作业提交意图的持久化状态机。
 *
 * 权威互斥键是服务端会话里的 userId + assignmentId；sessionId 只写入记录用于
 * 归属和诊断。状态只有：
 *   in_flight → confirmed | unknown
 *
 * - in_flight：某个请求正在提交（尚未得出结果）
 * - confirmed：学校已确认接收
 * - unknown：学校 POST 可能已发出但结果未知（超时/响应丢失/崩溃遗留）
 *
 * unknown 不能因为租约过期或进程重启自动视为可提交：只有权威 submit-view
 * 明确确认未提交、明确确认已提交，或人工删键（运维脚本/存储操作）才会改变状态。
 */
// 10 年：文件存储按 expiresAt 判活；不设短 TTL，避免 unknown 自动消失。
export const SUBMISSION_INTENT_TTL_MS = 10 * 365 * 86400000

export const submissionIntentKey = (userId, assignmentId) =>
  `submit-intent:${encodeURIComponent(String(userId))}:${encodeURIComponent(String(assignmentId))}`

export const submissionInProgressError = (msg = '这份作业正在提交处理中，请稍后核对学校记录，不要重复提交') =>
  new ApiError(409, {
    stage: 'ucloud-assignment-submit',
    code: 'SUBMISSION_IN_PROGRESS',
    msg,
  })

export const assignmentAlreadySubmittedError = () =>
  new ApiError(409, {
    stage: 'ucloud-assignment-submit',
    code: 'ASSIGNMENT_ALREADY_SUBMITTED',
    msg: '学校已记录这份作业的提交，请先核对作业状态',
  })

export const submissionResultUnknownError = (msg = '提交结果未知：学校可能已收到提交，请先到云邮核对记录，不要直接重复提交') =>
  new ApiError(503, {
    stage: 'ucloud-assignment-submit',
    code: 'SUBMIT_RESULT_UNKNOWN',
    msg,
  })

export const submissionStorageError = () =>
  new ApiError(503, {
    stage: 'ucloud-assignment-submit',
    code: 'SUBMIT_STATE_UNAVAILABLE',
    msg: '提交状态存储暂时不可用，请稍后重试',
  })

/** 学校 submit-view 的三态判断；只有明确 submitted/unsubmitted 才用于释放意图。 */
export function submissionViewState(view) {
  const record = view?.data ?? view
  if (!record || typeof record !== 'object') return 'unknown'
  const status = Number(record.assignmentStatus)
  if (status === 0 || status === 1
    || record.submitTime || record.submitAt || record.submissionTime || record.submissionId) {
    return 'submitted'
  }
  if (status === 99) return 'unsubmitted'
  return 'unknown'
}

/** 载荷指纹：用于区分并发时是否是同一份提交内容（不持久化正文本身）。 */
export function submissionFingerprint({ assignmentId, content = '', attachmentIds = [] }) {
  const source = JSON.stringify([String(assignmentId), String(content), attachmentIds.map(String)])
  let hash = 2166136261
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${source.length}:${(hash >>> 0).toString(16)}`
}

export function createSubmissionIntentManager({ getSessionStore, ownerId = crypto.randomUUID() }) {
  const store = () => getSessionStore()

  function buildIntent({
    userId, assignmentId, sessionId = '', fingerprint = '', state = 'in_flight', previous = null,
  }) {
    const now = Date.now()
    return {
      kind: 'submission-intent',
      userId: String(userId),
      assignmentId: String(assignmentId),
      state,
      ownerId,
      sessionId: String(sessionId || ''),
      fingerprint: String(fingerprint || ''),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      expiresAt: now + SUBMISSION_INTENT_TTL_MS,
    }
  }

  async function read(userId, assignmentId) {
    try {
      return await store().get(submissionIntentKey(userId, assignmentId))
    } catch {
      throw submissionStorageError()
    }
  }

  async function create(userId, assignmentId, intent) {
    try {
      const target = store()
      const key = submissionIntentKey(userId, assignmentId)
      if (typeof target.createIfAbsent === 'function') {
        const result = await target.createIfAbsent(key, intent)
        return result === 'created' || result === true ? 'created' : 'exists'
      }
      const current = await target.get(key)
      if (current) return 'exists'
      await target.set(key, intent)
      return 'created'
    } catch {
      throw submissionStorageError()
    }
  }

  async function transition(userId, assignmentId, expected, next) {
    try {
      const target = store()
      const key = submissionIntentKey(userId, assignmentId)
      if (typeof target.setIfUnchanged === 'function') {
        const result = await target.setIfUnchanged(key, expected, next)
        if (typeof result === 'string') return result === 'revoked' ? 'conflict' : result
        return result ? 'updated' : 'conflict'
      }
      const current = await target.get(key)
      if (!current) return 'missing'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      await target.set(key, next)
      return 'updated'
    } catch {
      return 'storage_error'
    }
  }

  async function release(userId, assignmentId, expected) {
    try {
      const target = store()
      const key = submissionIntentKey(userId, assignmentId)
      if (typeof target.deleteIfUnchanged === 'function') {
        const result = await target.deleteIfUnchanged(key, expected)
        if (typeof result === 'string') return result === 'revoked' ? 'conflict' : result
        return result ? 'updated' : 'conflict'
      }
      const current = await target.get(key)
      if (!current) return 'missing'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      await target.delete(key)
      return 'updated'
    } catch {
      return 'storage_error'
    }
  }

  return { ownerId, buildIntent, read, create, transition, release }
}
