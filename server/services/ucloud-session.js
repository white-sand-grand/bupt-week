import { ApiError } from '../http.js'
import { deleteSessionIfUnchanged, persistSession } from '../session-guard.js'
import { slideSessionExpiry } from '../session-policy.js'
import { getUserInfo, refreshAccessToken } from './ucloud.js'

// 持久化失败时保留刚换到的新 token，后续请求先补写，绝不拿旧 refresh token 重试。
// 保留到会话自身过期（最短 10 分钟），登出/撤销时显式清理。
const PENDING_TOKEN_MIN_TTL_MS = 10 * 60 * 1000

const goneError = (detail = {}) => new ApiError(401, {
  stage: 'ucloud-auth',
  msg: '云邮登录已过期，请重新登录',
  ...detail,
})

const storageError = () => new ApiError(503, {
  stage: 'oauth-refresh-persist',
  msg: '续期保存失败，请稍后重试',
})

/**
 * 云邮会话的刷新 single-flight 管理器。
 *
 * 边界固定为「刷新 + 条件持久化 + 确认」，返回统一 `{ session, error }`：
 * - 同一 sessionId 的并发调用共享同一个在途 Promise（finally 清理）；
 * - refresh 成功先条件持久化新 token，再调用 getUserInfo 确认；
 * - 确认失败也不撤销已持久化的新 token；
 * - 持久化失败返回 503 stage=oauth-refresh-persist，并短时保留新 token 供补写。
 *
 * 仅进程内（Node 单实例 / 同 isolate）；Workers 跨 isolate 强一致延期到 P1-8。
 */
export function createUcloudSessionManager({ getSessionStore }) {
  const inflight = new Map()
  const pendingTokens = new Map()

  function prunePending() {
    const now = Date.now()
    for (const [id, entry] of pendingTokens) {
      if (entry.expiresAt <= now) pendingTokens.delete(id)
    }
  }

  function rememberPending(sessionId, tokens, sessionExpiresAt = 0) {
    prunePending()
    const floor = Date.now() + PENDING_TOKEN_MIN_TTL_MS
    pendingTokens.set(sessionId, {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: Math.max(floor, Number.isFinite(sessionExpiresAt) ? sessionExpiresAt : 0),
    })
  }

  function readPending(sessionId) {
    const entry = pendingTokens.get(sessionId)
    if (!entry) return null
    if (entry.expiresAt <= Date.now()) {
      pendingTokens.delete(sessionId)
      return null
    }
    return entry
  }

  function forget(sessionId) {
    pendingTokens.delete(sessionId)
  }

  async function persistTokens(sessionId, store, snapshot, tokens) {
    const result = await persistSession(store, sessionId, snapshot, (current) => {
      // 并发兄弟已经换到另一组 token：采用最新会话，不能用旧快照覆盖。
      if (current.accessToken !== snapshot.accessToken) return current
      return slideSessionExpiry({
        ...current,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || current.refreshToken,
      })
    })
    if (result.status === 'storage_error') {
      rememberPending(sessionId, tokens, snapshot.expiresAt)
      return { session: null, error: storageError() }
    }
    if (result.status === 'missing' || result.status === 'revoked' || result.session?.kind !== 'ucloud') {
      forget(sessionId)
      return { session: null, error: goneError() }
    }
    forget(sessionId)
    return { session: result.session, error: null }
  }

  async function runRefresh(sessionId, failedAccessToken) {
    const store = getSessionStore()
    let latest
    try {
      latest = await store.get(sessionId)
    } catch {
      return { session: null, error: storageError() }
    }
    if (!latest || latest.kind !== 'ucloud') {
      forget(sessionId)
      return { session: null, error: goneError() }
    }
    if (failedAccessToken && latest.accessToken !== failedAccessToken) {
      forget(sessionId)
      return { session: latest, error: null }
    }

    let tokens = readPending(sessionId)
    if (!tokens) {
      if (!latest.refreshToken) {
        await deleteSessionIfUnchanged(store, sessionId, latest)
        forget(sessionId)
        return { session: null, error: goneError() }
      }
      let response
      try {
        response = await refreshAccessToken(latest.refreshToken)
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          await deleteSessionIfUnchanged(store, sessionId, latest)
          forget(sessionId)
          return {
            session: null,
            error: goneError({
              upstreamCode: error.upstreamCode,
              upstreamStatus: error.upstreamStatus,
              cause: error.cause || error,
            }),
          }
        }
        const failure = error instanceof ApiError
          ? error
          : new ApiError(502, { stage: 'oauth-refresh', msg: '云邮凭证服务暂时不可用，请稍后重试', cause: error })
        return { session: null, error: failure }
      }
      if (!response?.access_token) {
        return {
          session: null,
          error: new ApiError(502, { stage: 'oauth-refresh', msg: '云邮凭证服务返回异常，请稍后重试' }),
        }
      }
      tokens = {
        accessToken: response.access_token,
        refreshToken: response.refresh_token || latest.refreshToken,
      }
    }

    // 先条件持久化新 token，再确认它可用。
    const persisted = await persistTokens(sessionId, store, latest, tokens)
    if (persisted.error) return persisted
    const session = persisted.session

    try {
      await getUserInfo(session.accessToken)
    } catch (error) {
      // 确认失败不撤销会话，也不丢弃刚持久化的新 refresh token。
      const upstreamStatus = error instanceof ApiError
        ? (error.upstreamStatus ?? error.status)
        : undefined
      return {
        session,
        error: new ApiError(502, {
          stage: 'oauth-refresh',
          msg: '云邮凭证确认失败，请稍后重试',
          ...(Number.isFinite(upstreamStatus) ? { upstreamStatus } : {}),
          cause: error instanceof ApiError ? (error.cause || error) : error,
        }),
      }
    }
    return { session, error: null }
  }

  /**
   * 刷新云邮会话（single-flight）。
   * @param {string} sessionId
   * @param {{ failedAccessToken?: string }} options 触发本次刷新的旧 accessToken；
   *   若权威会话已被别人刷新过则直接采用最新会话，不再重复消费 refresh token。
   * @returns {Promise<{ session: object|null, error: ApiError|null }>}
   */
  function refresh(sessionId, { failedAccessToken = '' } = {}) {
    if (typeof sessionId !== 'string' || !sessionId) {
      return Promise.resolve({ session: null, error: goneError() })
    }
    if (inflight.has(sessionId)) return inflight.get(sessionId)
    const task = runRefresh(sessionId, failedAccessToken)
      .catch((error) => ({
        session: null,
        error: error instanceof ApiError
          ? error
          : new ApiError(502, { stage: 'oauth-refresh', msg: '续期云邮登录失败，请稍后重试', cause: error }),
      }))
      .finally(() => {
        if (inflight.get(sessionId) === task) inflight.delete(sessionId)
      })
    inflight.set(sessionId, task)
    return task
  }

  return { refresh, forget }
}
