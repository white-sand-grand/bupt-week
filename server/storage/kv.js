import { MemorySessionStore } from './memory.js'
import { isLive } from './is-live.js'
import { derivedSessionKeys } from '../session-keys.js'

const isRevoked = (value) => value?.kind === 'revoked'

/**
 * Cloudflare KV 存储，用于 Workers 部署。
 *
 * KV 是最终一致的：刚写进去立刻在别的节点读，可能拿到旧值。本项目是单用户
 * 个人工具，靠「内存 L1 + KV L2 写穿透」规避：
 *   - 读先查内存，命中就不再碰 KV
 *   - 写同时更新内存和 KV
 *   - 进程内缓存由 entries/worker.js 的模块级单例保住
 *
 * 条件写只在本 isolate 的按键队列内串行，不是跨 isolate 的原子 CAS——
 * 跨 isolate 强一致（P1-8）尚未实现，不能据此宣称 Workers 强撤销。
 *
 * 代价是 isolate 被回收后首次请求要回源 KV 一次，可接受。
 *
 * 非字符串键一律当不存在（与 FileSessionStore 同规）：畸形请求体里
 * sessionId 可能是 undefined/null，KV.get 对非串会抛异常，那会把本该
 * 401 的「未登录」变成 500。
 */
export class KvSessionStore {
  /**
   * @param {{ get: Function, put: Function, delete: Function }} kv KV namespace 绑定
   * @param {{ maxCacheEntries?: number }} options L1 容量上限
   */
  constructor(kv, { maxCacheEntries = 1000 } = {}) {
    if (!kv) throw new Error('KvSessionStore 需要 KV namespace 绑定')
    this.kv = kv
    this.cache = new MemorySessionStore({ maxEntries: maxCacheEntries })
    this.pending = new Map()
  }

  // 企微一次性上下文不进 L1，避免匿名 start 流量把会话缓存挤满。
  cacheable(id) {
    return typeof id === 'string' && !id.startsWith('wecomctx:')
  }

  run(id, operation) {
    const previous = this.pending.get(id) || Promise.resolve()
    const task = previous.catch(() => {}).then(operation)
    this.pending.set(id, task)
    task.then(() => { if (this.pending.get(id) === task) this.pending.delete(id) }, () => { if (this.pending.get(id) === task) this.pending.delete(id) })
    return task
  }

  async dropDerived(id, session) {
    for (const key of derivedSessionKeys(id, session)) {
      await this.cache.delete(key)
      await this.kv.delete(key)
    }
  }

  /** 读取原始记录（含撤销墓碑），顺带清理过期/损坏项。须在 run(id) 内调用。 */
  async currentRecord(id) {
    const cached = this.cache.map.get(id)
    if (cached && isLive(cached)) {
      this.cache.touch(id)
      return cached
    }
    if (cached) {
      await this.cache.delete(id)
      await this.dropDerived(id, cached)
    }
    const raw = await this.kv.get(id)
    if (!raw) return undefined
    let value
    try { value = JSON.parse(raw) } catch { await this.kv.delete(id); return undefined }
    if (!isLive(value)) {
      await this.kv.delete(id)
      await this.dropDerived(id, value)
      return undefined
    }
    if (this.cacheable(id)) await this.cache.set(id, value)
    return value
  }

  async get(id) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async () => {
      const current = await this.currentRecord(id)
      return current && !isRevoked(current) ? current : undefined
    })
  }

  async set(id, session) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async () => {
      if (this.cacheable(id)) {
        const cached = this.cache.map.get(id)
        // 撤销墓碑在有效期内阻止任何写回（包括 BYR Docs 派生凭证）。
        if (cached && isLive(cached) && isRevoked(cached)) return undefined
        if (cached && !isLive(cached)) await this.cache.delete(id)
        await this.cache.set(id, session)
      }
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
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async () => {
      const current = await this.currentRecord(id)
      if (!current) return 'missing'
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      if (this.cacheable(id)) await this.cache.set(id, session)
      const ttl = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000))
      await this.kv.put(id, JSON.stringify(session), { expirationTtl: ttl })
      return 'updated'
    })
  }

  async createIfAbsent(id, session) {
    if (typeof id !== 'string') return 'exists'
    return this.run(id, async () => {
      const current = await this.currentRecord(id)
      if (current) return 'exists'
      if (this.cacheable(id)) await this.cache.set(id, session)
      const ttl = Math.max(1, Math.ceil((session.expiresAt - Date.now()) / 1000))
      await this.kv.put(id, JSON.stringify(session), { expirationTtl: ttl })
      return 'created'
    })
  }

  async deleteIfUnchanged(id, expected) {
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async () => {
      const current = await this.currentRecord(id)
      if (!current) return 'missing'
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      await this.cache.delete(id)
      await this.kv.delete(id)
      return 'updated'
    })
  }

  async revoke(id, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return false
    return this.run(id, async () => {
      if (this.cacheable(id)) await this.cache.revoke(id, ttlMs)
      await this.kv.put(id, JSON.stringify({ kind: 'revoked', expiresAt: Date.now() + ttlMs }), {
        expirationTtl: Math.max(1, Math.ceil(ttlMs / 1000)),
      })
      return true
    })
  }

  async revokeIfUnchanged(id, expected, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async () => {
      const current = await this.currentRecord(id)
      if (!current) return 'missing'
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      const revoked = { kind: 'revoked', expiresAt: Date.now() + ttlMs }
      if (this.cacheable(id)) await this.cache.set(id, revoked)
      await this.kv.put(id, JSON.stringify(revoked), {
        expirationTtl: Math.max(1, Math.ceil(ttlMs / 1000)),
      })
      return 'updated'
    })
  }

  async check() {
    return Boolean(this.kv)
  }
}
