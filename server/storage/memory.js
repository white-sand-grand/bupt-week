import { isLive } from './is-live.js'
import { businessRecords } from './business-records.js'
import { derivedSessionKeys } from '../session-keys.js'

const isRevoked = (value) => value?.kind === 'revoked'
const DEFAULT_MAX_ENTRIES = 1000

/** 内存存储。测试用，也作为 KV 存储的 L1 缓存实现（带容量上限与 LRU 淘汰）。 */
export class MemorySessionStore {
  constructor({ maxEntries = DEFAULT_MAX_ENTRIES, now = () => Date.now() } = {}) {
    this.map = new Map()
    this.pending = Promise.resolve()
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ENTRIES
    this.now = now
  }

  run(operation) {
    const task = this.pending.catch(() => {}).then(operation)
    this.pending = task.then(() => {}, () => {})
    return task
  }

  touch(id) {
    const value = this.map.get(id)
    if (value === undefined) return
    this.map.delete(id)
    this.map.set(id, value)
  }

  dropExpired(id, session) {
    this.map.delete(id)
    for (const key of derivedSessionKeys(id, session)) this.map.delete(key)
  }

  /** 主动清理所有过期项（含过期墓碑），返回删除条数。 */
  prune(now = this.now()) {
    let removed = 0
    for (const [id, value] of this.map) {
      if (!isLive(value, now)) {
        this.dropExpired(id, value)
        removed += 1
      }
    }
    return removed
  }

  enforceCapacity(now = this.now()) {
    if (this.map.size <= this.maxEntries) return
    this.prune(now)
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      const value = this.map.get(oldest)
      if (derivedSessionKeys(oldest, value).length) this.dropExpired(oldest, value)
      else this.map.delete(oldest)
    }
  }

  reload(id, value) {
    this.map.delete(id)
    this.map.set(id, value)
    this.enforceCapacity()
  }

  async get(id) {
    return this.run(() => {
      const session = this.map.get(id)
      if (!session) return undefined
      if (!isLive(session, this.now())) {
        this.dropExpired(id, session)
        return undefined
      }
      if (isRevoked(session)) return undefined
      this.map.delete(id)
      this.map.set(id, session)
      return session
    })
  }

  async set(id, session) {
    if (typeof id !== 'string') return undefined
    return this.run(() => {
      const current = this.map.get(id)
      // 撤销墓碑在有效期内阻止任何写回（包括 BYR Docs 派生凭证）。
      if (isRevoked(current) && isLive(current, this.now())) return undefined
      this.reload(id, session)
      return session
    })
  }

  async delete(id) {
    return this.run(() => this.map.delete(id))
  }

  async setIfUnchanged(id, expected, session) {
    if (typeof id !== 'string') return 'missing'
    return this.run(() => {
      const current = this.map.get(id)
      if (!current || !isLive(current, this.now())) {
        if (current) this.dropExpired(id, current)
        return 'missing'
      }
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      this.reload(id, session)
      return 'updated'
    })
  }

  async createIfAbsent(id, session) {
    if (typeof id !== 'string') return 'exists'
    return this.run(() => {
      const current = this.map.get(id)
      if (current && isLive(current, this.now())) return 'exists'
      if (current) this.dropExpired(id, current)
      this.reload(id, session)
      return 'created'
    })
  }

  async deleteIfUnchanged(id, expected) {
    if (typeof id !== 'string') return 'missing'
    return this.run(() => {
      const current = this.map.get(id)
      if (!current || !isLive(current, this.now())) {
        if (current) this.dropExpired(id, current)
        return 'missing'
      }
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      this.map.delete(id)
      return 'updated'
    })
  }

  async revoke(id, ttlMs = 24 * 3600000) {
    return this.run(() => {
      this.reload(id, { kind: 'revoked', expiresAt: this.now() + ttlMs })
      return true
    })
  }

  async revokeIfUnchanged(id, expected, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return 'missing'
    return this.run(() => {
      const current = this.map.get(id)
      if (!current || !isLive(current, this.now())) {
        if (current) this.dropExpired(id, current)
        return 'missing'
      }
      if (isRevoked(current)) return 'revoked'
      if (JSON.stringify(current) !== JSON.stringify(expected)) return 'conflict'
      this.reload(id, { kind: 'revoked', expiresAt: this.now() + ttlMs })
      return 'updated'
    })
  }

  async check() {
    return true
  }

  transaction(operation, { readOnly = false } = {}) {
    return this.run(async () => {
      const snapshot = structuredClone(this.map)
      const view = businessRecords(snapshot, undefined, { now: this.now, readOnly })
      const result = await operation(view)
      // 只在整个业务操作成功且确实修改后提交；失败不会留下半份成员或幂等结果。
      if (!readOnly && view.dirty) {
        this.map = new Map([...snapshot].filter(([, value]) => value !== null))
        this.enforceCapacity()
      }
      return result
    })
  }

  get size() {
    const now = this.now()
    return [...this.map.values()].filter((value) => isLive(value, now) && !isRevoked(value)).length
  }
}
