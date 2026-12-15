import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { READY_CACHE_TTL_MS, createBackend } from '../server/app.js'
import { BusinessObject } from '../server/storage/durable-business.js'
import { FileSessionStore } from '../server/storage/file.js'
import { MemorySessionStore } from '../server/storage/memory.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

class FakeDurableStorage {
  constructor() {
    this.map = new Map()
    this.alarm = null
    this.setAlarmCalls = 0
    this.setAlarmFailures = 0
  }

  async getAlarm() {
    return this.alarm
  }

  async setAlarm(timestamp) {
    this.setAlarmCalls += 1
    if (this.setAlarmFailures > 0) {
      this.setAlarmFailures -= 1
      throw new Error('模拟 setAlarm 失败')
    }
    this.alarm = timestamp
  }

  async list({ startAfter, limit = 256 } = {}) {
    const keys = [...this.map.keys()].sort().filter((key) => startAfter === undefined || key > startAfter)
    return new Map(keys.slice(0, limit).map((key) => [key, this.map.get(key)]))
  }

  async transaction(operation) {
    const tx = {
      get: async (key) => this.map.get(key),
      put: async (key, value) => { this.map.set(key, value) },
      delete: async (key) => this.map.delete(key),
    }
    return operation(tx)
  }
}

test('P2-4：setAlarm 失败不改变业务成功响应，下次请求补设闹钟；alarm 清理过期记录', async (t) => {
  const storage = new FakeDurableStorage()
  storage.setAlarmFailures = 1
  const object = new BusinessObject({ storage }, {})
  t.mock.method(console, 'warn', () => {})
  let serviceCalls = 0
  const originalCall = object.service.call.bind(object.service)
  object.service.call = (...args) => {
    serviceCalls += 1
    return originalCall(...args)
  }
  const call = (action, args) => object.fetch(new Request('https://business.internal/operation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, args }),
  }))

  const created = await call('create', { username: 'alice', input: { name: '班级', password: 'class-pass' } })
  assert.equal(created.status, 200)
  assert.equal((await created.json()).success, true)
  assert.equal(serviceCalls, 1, '闹钟失败不得重放业务调用')
  assert.equal(storage.setAlarmCalls, 1)
  assert.equal(storage.alarm, null, '首次设置失败后闹钟为空')

  const listed = await call('list', { username: 'alice' })
  assert.equal(listed.status, 200)
  assert.equal(serviceCalls, 2)
  assert.equal(storage.setAlarmCalls, 2)
  assert.ok(storage.alarm > Date.now(), '后续请求应补设闹钟')

  storage.map.set('agent:expired-key', { expiresAt: Date.now() - 10 })
  storage.map.set('agent:live-key', { expiresAt: Date.now() + 60_000 })
  storage.alarm = null
  await object.alarm()
  assert.equal(storage.map.has('agent:expired-key'), false, 'alarm 应清理过期业务键')
  assert.equal(storage.map.has('agent:live-key'), true)
  assert.ok(storage.alarm > Date.now(), 'alarm 完成后重新设置下一次闹钟')
})

test('P2-5：/api/ready 检查存储可用性，只返回通用状态；结果按 TTL 缓存', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let checks = 0
  let healthy = false
  const store = {
    check: async () => {
      checks += 1
      return healthy
    },
  }
  const app = createBackend({ getSessionStore: () => store })

  const first = await app.request('/api/ready')
  assert.equal(first.status, 503)
  assert.deepEqual(await first.json(), { success: false, msg: '服务尚未就绪' })
  assert.equal(checks, 1)

  // 缓存窗口内不再探测
  assert.equal((await app.request('/api/ready')).status, 503)
  assert.equal(checks, 1)

  healthy = true
  now += READY_CACHE_TTL_MS
  const ready = await app.request('/api/ready')
  assert.equal(ready.status, 200)
  assert.deepEqual(await ready.json(), { success: true, data: { ok: true } })
  assert.equal(checks, 2)
  assert.equal((await app.request('/api/ready')).status, 200)
  assert.equal(checks, 2, 'TTL 内复用缓存结果')

  // 健康检查仍是 liveness，不受 readiness 影响
  assert.equal((await app.request('/api/health')).status, 200)

  // 存储异常时只返回通用 503，不泄露内部路径/错误
  const broken = createBackend({
    getSessionStore: () => ({
      check: async () => { throw new Error('/secret/path 绑定 ID 泄漏') },
    }),
  })
  const failed = await broken.request('http://localhost/api/ready')
  assert.equal(failed.status, 503)
  const text = await failed.text()
  assert.equal(text.includes('secret'), false)
  assert.equal(text.includes('绑定'), false)
})

test('P2-5：File/FileBusiness 存储 check 检查目录可写；不可写/异常路径返回 false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bupt-ready-'))
  try {
    const file = join(dir, '.sessions.local')
    const store = new FileSessionStore(file)
    assert.equal(await store.check(), true)

    const badPath = join(dir, 'blocked')
    await writeFile(`${badPath}.d`, 'not a directory')
    const bad = new FileSessionStore(badPath)
    assert.equal(await bad.check(), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const memory = new MemorySessionStore()
  assert.equal(await memory.check(), true)
})

test('P2-5：Worker readiness 在缺 SESSIONS/BUSINESS 绑定或配置非法时非 200', async () => {
  const publicOrigin = 'https://backend.example'
  const { default: workerMissing } = await import('../server/entries/worker.js?ready-missing')
  const missing = await workerMissing.fetch(new Request(`${publicOrigin}/api/ready`), {
    PUBLIC_BACKEND_ORIGIN: publicOrigin,
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
  })
  assert.equal(missing.status, 503)
  const missingBody = await missing.text()
  assert.equal(missingBody.includes('SESSIONS'), false)
  assert.equal(missingBody.includes('BUSINESS'), false)

  const { default: workerReady } = await import('../server/entries/worker.js?ready-ok')
  const env = {
    PUBLIC_BACKEND_ORIGIN: publicOrigin,
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    BUSINESS: {},
  }
  const ready = await workerReady.fetch(new Request(`${publicOrigin}/api/ready`), env)
  assert.equal(ready.status, 200)
  assert.equal((await ready.json()).success, true)

  // 非法配置仍在首次请求初始化时 fail closed
  const { default: workerBad } = await import('../server/entries/worker.js?ready-bad-config')
  const bad = await workerBad.fetch(new Request(`${publicOrigin}/api/health`), {
    PUBLIC_BACKEND_ORIGIN: `${publicOrigin}/path`,
    SESSIONS: env.SESSIONS,
    BUSINESS: {},
  })
  assert.equal(bad.status, 503)
})

test('P2-5：Node 入口按 DATA_DIR 独立存放会话与业务数据，readiness 可用', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bupt-data-'))
  const port = await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port: assigned } = server.address()
      server.close(() => resolve(assigned))
    })
  })
  const child = spawn(process.execPath, ['server/entries/node.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATA_DIR: dataDir,
      NODE_ENV: 'test',
      TRUST_PROXY: '',
      PUBLIC_BACKEND_ORIGIN: '',
      CORS_ORIGINS: '',
      FRONTEND_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk })
  try {
    let body = null
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/ready`)
        body = { status: response.status, json: await response.json() }
        break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
    }
    assert.ok(body, `Node 入口未启动：${stderr}`)
    assert.equal(body.status, 200, stderr)
    assert.equal(body.json.success, true)
    assert.equal(existsSync(join(dataDir, '.sessions.local.d')), true)
    assert.equal(existsSync(join(dataDir, '.business.local.d')), true)
  } finally {
    child.kill()
    await new Promise((resolve) => child.once('exit', resolve))
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('P2-5：部署哨兵脚本写入/校验 DATA_DIR 中的会话与班级记录', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'bupt-sentinel-'))
  const script = join(ROOT, 'scripts', 'storage-sentinel.mjs')
  try {
    execFileSync(process.execPath, [script, 'write', dataDir, 'token-1'], { stdio: 'pipe' })
    execFileSync(process.execPath, [script, 'verify', dataDir, 'token-1'], { stdio: 'pipe' })
    assert.equal(existsSync(join(dataDir, '.sessions.local.d')), true)
    assert.equal(existsSync(join(dataDir, '.business.local.d')), true)
    assert.throws(() => execFileSync(process.execPath, [script, 'verify', dataDir, 'token-2'], { stdio: 'pipe' }))
  } finally {
    await rm(dataDir, { recursive: true, force: true })
  }
})
