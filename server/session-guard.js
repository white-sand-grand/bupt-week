import { ApiError } from './http.js'
import { derivedSessionKeys } from './session-keys.js'

const CONDITIONAL_STATUSES = new Set(['updated', 'missing', 'revoked', 'conflict'])

function normalizeStatus(value) {
  if (CONDITIONAL_STATUSES.has(value)) return value
  return value ? 'updated' : 'conflict'
}

async function writeIfUnchanged(store, sessionId, snapshot, next) {
  try {
    if (typeof store.setIfUnchanged === 'function') {
      return normalizeStatus(await store.setIfUnchanged(sessionId, snapshot, next))
    }
    const latest = await store.get(sessionId)
    if (!latest) return 'missing'
    if (JSON.stringify(latest) !== JSON.stringify(snapshot)) return 'conflict'
    await store.set(sessionId, next)
    return 'updated'
  } catch {
    return 'storage_error'
  }
}

/**
 * 条件回写会话，并处理并发版本冲突。
 *
 * - updated/current：写入成功，或重读后最新会话已经包含所需状态
 * - missing/revoked：会话已不存在或已撤销（路由映射 401）
 * - storage_error：存储异常（路由必须映射 503，不能伪装成 401）
 *
 * 冲突时权威重读最新会话：仍有效就采用最新快照，幂等请求至多重试一次写入。
 * update(current) 返回同一个引用表示无需写入。
 */
export async function persistSession(store, sessionId, snapshot, update) {
  try {
    const next = update(snapshot)
    if (next === snapshot) {
      const latest = await store.get(sessionId)
      if (!latest) return { status: 'missing' }
      return { status: 'current', session: latest }
    }
    const first = await writeIfUnchanged(store, sessionId, snapshot, next)
    if (first === 'updated') return { status: 'updated', session: next }
    if (first === 'missing' || first === 'revoked' || first === 'storage_error') {
      return { status: first }
    }

    const latest = await store.get(sessionId)
    if (!latest) return { status: 'missing' }
    const retried = update(latest)
    if (retried === latest) return { status: 'current', session: latest }
    const second = await writeIfUnchanged(store, sessionId, latest, retried)
    if (second === 'updated') return { status: 'updated', session: retried }
    if (second === 'missing' || second === 'revoked' || second === 'storage_error') {
      return { status: second }
    }
    const authoritative = await store.get(sessionId)
    if (!authoritative) return { status: 'missing' }
    return { status: 'current', session: authoritative }
  } catch {
    return { status: 'storage_error' }
  }
}

/** 把 persistSession 的结果翻译成路由需要的响应；有效时返回实际采用的最新会话。 */
export function activeSessionFromUpdate(result, {
  stage = '',
  goneMsg = '登录已退出，请重新登录',
  goneStatus = 401,
  storageMsg = '会话保存失败，请稍后重试',
  storageStage = stage,
} = {}) {
  if (result.status === 'storage_error') {
    throw new ApiError(503, {
      ...(storageStage ? { stage: storageStage } : {}),
      msg: storageMsg,
    })
  }
  if (result.status === 'missing' || result.status === 'revoked') {
    throw new ApiError(goneStatus, {
      ...(stage ? { stage } : {}),
      msg: goneMsg,
    })
  }
  return result.session
}

/**
 * 401 清会话的并发守卫。
 *
 * 背景：探活/业务路由在校验失败时直接删会话，但校验是异步的——并发请求
 * 里另一个可能已经续期并回写（refresh token 轮换后，手里这份旧快照必然
 * 校验失败），迟到的失败若照删，会把别人刚续活的会话连带删掉，表现为
 * 用户被随机强制登出（多标签页恢复 + 心跳探活重叠时最容易触发）。
 *
 * 判据：删前重读存储，只有「仍然是我们手里这份未变动的快照」才删；期间
 * 被任何人写过（续期/滑动/换凭证）都不删——多留一拍无害，下一次校验
 * 失败还会走到这里再清。快照与存储同源（都是 store.get 的 JSON 解析结果），
 * 键序一致，整对象序列化比对即逐字段比对。
 *
 * 主会话（ucloud）被撤销时同步撤销派生的 BYR Docs 凭证，避免留下孤儿凭证。
 */
export async function deleteSessionIfUnchanged(store, sessionId, snapshot) {
  try {
    let changed = false
    if (typeof store.revokeIfUnchanged === 'function') {
      const result = normalizeStatus(await store.revokeIfUnchanged(sessionId, snapshot))
      changed = result === 'updated'
    } else {
      const latest = await store.get(sessionId)
      if (latest && JSON.stringify(latest) === JSON.stringify(snapshot)) {
        await store.delete(sessionId)
        changed = true
      }
    }
    if (changed) {
      for (const key of derivedSessionKeys(sessionId, snapshot)) await revokeSession(store, key)
    }
  } catch {
    // 清理是尽力而为：删不掉不影响 401 的语义
  }
}

/**
 * 条件删除指定快照（不写墓碑），用于可以重新连接的派生凭证：
 * 旧 401 清理不能误删并发重连后的新 token，也不应让后续重连无法写入。
 */
export async function removeSessionIfUnchanged(store, sessionId, snapshot) {
  try {
    if (typeof store.deleteIfUnchanged === 'function') {
      return normalizeStatus(await store.deleteIfUnchanged(sessionId, snapshot))
    }
    const latest = await store.get(sessionId)
    if (!latest) return 'missing'
    if (JSON.stringify(latest) !== JSON.stringify(snapshot)) return 'conflict'
    await store.delete(sessionId)
    return 'updated'
  } catch {
    return 'storage_error'
  }
}

export async function revokeSession(store, sessionId) {
  if (typeof store.revoke === 'function') return store.revoke(sessionId)
  return store.delete(sessionId)
}
