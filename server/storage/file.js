import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, open, readFile, readdir, rename, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isLive } from './is-live.js'
import { businessRecords } from './business-records.js'
import { derivedSessionKeys } from '../session-keys.js'
import { logStructured } from '../log-redact.js'

const isRevoked = (value) => value?.kind === 'revoked'

/**
 * Node 单实例文件存储：每个键一个文件，异步原子替换，不随全库大小放大写入。
 * 旧 .sessions.local JSON 在首次访问时迁移到 .sessions.local.d/。
 * 目录 0700、记录 0600，均被 .gitignore 挡住；Workers 不引用此模块。
 */
export class FileSessionStore {
  constructor(file = resolve('.sessions.local'), {
    now = () => Date.now(),
    scanBatchSize = 100,
    scanIntervalMs = 5 * 60_000,
  } = {}) {
    this.file = file
    this.directory = `${file}.d`
    this.ready = null
    this.pending = new Map()
    this.now = now
    this.scanBatchSize = Number.isFinite(scanBatchSize) ? Math.max(0, Math.floor(scanBatchSize)) : 100
    this.scanIntervalMs = Number.isFinite(scanIntervalMs) ? scanIntervalMs : 5 * 60_000
    this.scanCursor = undefined
    this.lastScanAt = 0
    this.scanning = null
  }

  recordPath(id) {
    // 键含 class:/user: 等前缀；哈希同时避免路径穿越与文件名长度限制。
    return join(this.directory, `${createHash('sha256').update(id).digest('hex')}.json`)
  }

  async write(file, data) {
    // 唯一临时名 + wx 独占创建：避免跨进程共用同一 .tmp 造成内容交错或误删。
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      const handle = await open(temporary, 'wx', 0o600)
      try {
        await handle.writeFile(data)
        await handle.sync()
      } finally {
        await handle.close()
      }
      await rename(temporary, file)
    } finally {
      await unlink(temporary).catch(() => {})
    }
  }

  async initialize() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    let records = null
    try {
      records = Object.entries(JSON.parse(await readFile(this.file, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        // 损坏的旧文件保留供恢复；权限或 I/O 错误必须交给调用方。
        if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error
        logStructured('warn', 'storage_recover_failed', { stage: 'storage', reason: 'legacy-snapshot-corrupt' })
      }
    }

    if (records) {
      for (const [id, session] of records) {
        if (!isLive(session, this.now())) continue
        const file = this.recordPath(id)
        try {
          await access(file)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
          await this.write(file, JSON.stringify(session))
        }
      }
      // 全部迁移成功才删旧文件；中途退出可重试，已有记录优先，不覆盖新值。
      await unlink(this.file)
    }
    // 有界启动扫描：每次只处理一批过期记录，其余交给低频扫描。
    await this.scanExpiredBatch().catch(() => {})
    this.lastScanAt = this.now()
  }

  async scanExpiredBatch() {
    if (this.scanBatchSize <= 0) return 0
    let names
    try {
      names = await readdir(this.directory)
    } catch (error) {
      if (error.code === 'ENOENT') return 0
      throw error
    }
    const files = names.filter((name) => name.endsWith('.json')).sort()
    if (files.length === 0) {
      this.scanCursor = undefined
      return 0
    }
    let start = 0
    if (this.scanCursor) {
      const index = files.findIndex((name) => name > this.scanCursor)
      if (index === -1) this.scanCursor = undefined
      else start = index
    }
    const batch = files.slice(start, start + this.scanBatchSize)
    let removed = 0
    for (const name of batch) {
      const path = join(this.directory, name)
      let value
      try {
        value = JSON.parse(await readFile(path, 'utf8'))
      } catch {
        continue
      }
      // 跳过非会话记录（例如业务快照数组）与损坏形态。
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      if (!isLive(value, this.now())) {
        try {
          await unlink(path)
          removed += 1
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
    }
    this.scanCursor = start + batch.length < files.length ? batch.at(-1) : undefined
    return removed
  }

  /** 显式清理一批过期文件（测试 / 运维用）。 */
  async cleanupExpired() {
    await (this.ready ||= this.initialize().catch((error) => {
      this.ready = null
      throw error
    }))
    this.lastScanAt = this.now()
    return this.scanExpiredBatch()
  }

  maybeScanExpired() {
    if (this.scanIntervalMs <= 0 || this.scanning) return
    const now = this.now()
    if (now - this.lastScanAt < this.scanIntervalMs) return
    this.lastScanAt = now
    this.scanning = this.scanExpiredBatch().catch(() => {}).finally(() => {
      this.scanning = null
    })
  }

  async check() {
    try {
      await (this.ready ||= this.initialize().catch((error) => {
        this.ready = null
        throw error
      }))
      await access(this.directory, constants.R_OK | constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  run(id, operation) {
    // 同键按调用顺序执行，防止旧写入迟到覆盖新值或登出后复活；异键可并行。
    const previous = this.pending.get(id) || Promise.resolve()
    const task = previous.catch(() => {}).then(async () => {
      await (this.ready ||= this.initialize().catch((error) => {
        this.ready = null
        throw error
      }))
      this.maybeScanExpired()
      return operation(this.recordPath(id))
    })
    this.pending.set(id, task)
    const cleanup = () => {
      if (this.pending.get(id) === task) this.pending.delete(id)
    }
    task.then(cleanup, cleanup)
    return task
  }

  async readState(id, file) {
    let value
    try {
      value = JSON.parse(await readFile(file, 'utf8'))
    } catch (error) {
      if (error.code === 'ENOENT') return { state: 'missing' }
      throw error
    }
    if (!isLive(value, this.now())) {
      try {
        await unlink(file)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }

      // 主会话过期后同步清理派生凭证键。
      for (const key of derivedSessionKeys(id, value)) await this.delete(key)
      return { state: 'missing' }
    }
    return isRevoked(value) ? { state: 'revoked' } : { state: 'live', value }
  }

  async get(id) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async (file) => {
      const { state, value } = await this.readState(id, file)
      return state === 'live' ? value : undefined
    })
  }

  async set(id, session) {
    if (typeof id !== 'string') return undefined
    return this.run(id, async (file) => {
      const { state } = await this.readState(id, file)
      // 撤销墓碑在有效期内阻止任何写回（包括 BYR Docs 派生凭证）。
      if (state === 'revoked') return undefined
      await this.write(file, JSON.stringify(session))
      return session
    })
  }

  async delete(id) {
    if (typeof id !== 'string') return false
    return this.run(id, async (file) => {
      try {
        await unlink(file)
        return true
      } catch (error) {
        if (error.code === 'ENOENT') return false
        throw error
      }
    })
  }

  async setIfUnchanged(id, expected, session) {
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async (file) => {
      const { state, value } = await this.readState(id, file)
      if (state !== 'live') return state
      if (JSON.stringify(value) !== JSON.stringify(expected)) return 'conflict'
      await this.write(file, JSON.stringify(session))
      return 'updated'
    })
  }

  async createIfAbsent(id, session) {
    if (typeof id !== 'string') return 'exists'
    return this.run(id, async (file) => {
      const { state } = await this.readState(id, file)
      if (state !== 'missing') return 'exists'
      await this.write(file, JSON.stringify(session))
      return 'created'
    })
  }

  async deleteIfUnchanged(id, expected) {
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async (file) => {
      const { state, value } = await this.readState(id, file)
      if (state !== 'live') return state
      if (JSON.stringify(value) !== JSON.stringify(expected)) return 'conflict'
      await unlink(file)
      return 'updated'
    })
  }

  async revoke(id, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return false
    return this.run(id, async (file) => {
      await this.write(file, JSON.stringify({ kind: 'revoked', expiresAt: this.now() + ttlMs }))
      return true
    })
  }

  async revokeIfUnchanged(id, expected, ttlMs = 24 * 3600000) {
    if (typeof id !== 'string') return 'missing'
    return this.run(id, async (file) => {
      const { state, value } = await this.readState(id, file)
      if (state !== 'live') return state
      if (JSON.stringify(value) !== JSON.stringify(expected)) return 'conflict'
      await this.write(file, JSON.stringify({ kind: 'revoked', expiresAt: this.now() + ttlMs }))
      return 'updated'
    })
  }
}

/**
 * 小规模单实例的班级事务：业务键单独存为一个原子快照，学校会话不在其中。
 * 旧班级键按需从原会话目录迁入；墓碑随快照持久化，删除后重启不复活。
 * 同一目录只能由一个进程使用，与 FileSessionStore 的部署约束一致。
 */
export class FileBusinessStore {
  constructor(file = resolve('.business.local'), legacy = new FileSessionStore(), { now = () => Date.now() } = {}) {
    this.files = new FileSessionStore(file, { now, scanBatchSize: 0 })
    this.legacy = legacy
    this.now = now
  }

  async check() {
    try {
      await (this.files.ready ||= this.files.initialize().catch((error) => {
        this.files.ready = null
        throw error
      }))
      await access(this.files.directory, constants.R_OK | constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  transaction(operation, { readOnly = false } = {}) {
    return this.files.run('business', async (file) => {
      let entries = []
      try {
        entries = JSON.parse(await readFile(file, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      const records = new Map(entries)
      const view = businessRecords(records, (key) => this.legacy.get(key), { now: this.now, readOnly })
      const result = await operation(view)
      // 只有确实发生修改（set/delete、过期清理、legacy 迁移、墓碑）才写盘。
      if (!readOnly && view.dirty) await this.files.write(file, JSON.stringify([...records]))
      return result
    })
  }

  get(key) { return this.transaction((store) => store.get(key)) }
  set(key, value) { return this.transaction((store) => store.set(key, value)) }
  delete(key) { return this.transaction((store) => store.delete(key)) }
}
