import { MemorySessionStore } from './memory.js'
import { isLive } from './is-live.js'

/**
 * Cloudflare KV 存储，用于 Workers 部署。
 *
 * KV 是最终一致的：刚写进去立刻在别的节点读，可能拿到旧值。本项目是单用户
 * 个人工具，靠「内存 L1 + KV L2 写穿透」规避：
 *   - 读先查内存，命中就不再碰 KV
 *   - 写同时更新内存和 KV
 *   - 进程内缓存由 entries/worker.js 的模块级单例保住
 *
 * 代价是 isolate 被回收后首次请求要回源 KV 一次，可接受。
 *
 * 非字符串键一律当不存在（与 FileSessionStore 同规）：畸形请求体里
 * sessionId 可能是 undefined/null，KV.get 对非串会抛异常，那会把本该
 * 401 的「未登录」变成 500。
 */
export class KvSessionStore {
  /** @param {{ get: Function, put: Function, delete: Function }} kv KV namespace 绑定 */
  constructor(kv) {
    if (!kv) throw new Error('KvSessionStore 需要 KV namespace 绑定')
    this.kv = kv
    this.cache = new MemorySessionStore()
    this.pending = new Map()
  }

  run(id, operation) {
    const previous = this.pending.get(id) || Promise.resolve()
    const task = previous.catch(() => {}).then(operation)
    this.pending.set(id, task)
    task.then(() => { if (this.pending.get(id) === task) this.pending.delete(id) }, () => { if (this.pending.get(id) === task) this.pending.delete(id) })
    return task
  }

  async get(id) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async () => {
      const cached = await this.cache.get(id)
      if (cached) return cached
      const raw = await this.kv.get(id)
      if (!raw) return undefined
      let session
      try { session = JSON.parse(raw) } catch { await this.kv.delete(id); return undefined }
      if (session?.kind === 'revoked') return undefined
      if (!isLive(session)) { await this.kv.delete(id); return undefined }
      await this.cache.set(id, session)
      return session
    })
  }

  async set(id, session) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async () => {
      if (this.cache.map.get(id)?.kind === 'revoked' && session.kind !== 'byrdocs') return undefined
      const current = await this.cache.get(id)
      await this.cache.set(id, session)
      const ttl = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000))
      await this.kv.put(id, JSON.stringify(session), { expirationTtl: ttl })
      return session
    })
  }

  async delete(id) {
    if (typeof id !== 'string') return false
    return this.run(id, async () => {
      await this.cache.delete(id)
      await this.kv.delete(id)
      return true
    })
  }

  async setIfUnchanged(id, expected, session) {
    if (typeof id !== 'string') return false
    return this.run(id, async () => {
      let current = await this.cache.get(id)
      if (!current) {
        const raw = await this.kv.get(id)
        if (raw) {
          try { current = JSON.parse(raw) } catch { current = undefined }
        }
      }
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return false
      await this.cache.set(id, session)
      const ttl = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000))
      await this.kv.put(id, JSON.stringify(session), { expirationTtl: ttl })
      return true
    })
  }

  async revoke(id, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return false
    return this.run(id, async () => {
      await this.cache.set(id, { kind: 'revoked', expiresAt: Date.now() + ttlMs })
      await this.kv.put(id, JSON.stringify({ kind: 'revoked', expiresAt: Date.now() + ttlMs }), { expirationTtl: Math.ceil(ttlMs / 1000) })
      return true
    })
  }

  async revokeIfUnchanged(id, expected, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return false
    return this.run(id, async () => {
      let current = await this.cache.get(id)
      if (!current) {
        const raw = await this.kv.get(id)
        if (raw) {
          try { current = JSON.parse(raw) } catch { current = undefined }
        }
      }
      if (!current || JSON.stringify(current) !== JSON.stringify(expected)) return false
      const revoked = { kind: 'revoked', expiresAt: Date.now() + ttlMs }
      await this.cache.set(id, revoked)
      await this.kv.put(id, JSON.stringify(revoked), { expirationTtl: Math.ceil(ttlMs / 1000) })
      return true
    })
  }
}
