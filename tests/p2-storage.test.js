import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileBusinessStore, FileSessionStore } from '../server/storage/file.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import { KvSessionStore } from '../server/storage/kv.js'
import { BucketMap, createLoginRateLimiter, createRequestRateLimiter } from '../server/rate-limit.js'
import { BusinessService } from '../server/services/business.js'
import { __clearSemesterCache, fetchTimetableWeixin } from '../server/services/jwglweixin.js'

const DAY = 86400000
const YEAR = 365 * DAY
const json = (body, status = 200) => Response.json(body, { status })

class FakeKv {
  constructor() {
    this.map = new Map()
  }
  async get(key) { return this.map.has(key) ? this.map.get(key) : null }
  async put(key, value) { this.map.set(key, value) }
  async delete(key) { this.map.delete(key) }
}

test('P2-1：文件业务事务纯读 0 次写；过期清理/legacy 迁移/墓碑各恰好 1 次写并持久化', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bupt-p2-business-'))
  let now = 1_000_000_000_000
  const legacyPath = join(directory, '.sessions.local')
  const file = join(directory, '.business.local')
  try {
    const legacy = new FileSessionStore(legacyPath, { now: () => now })
    await legacy.set('class:legacy', { id: 'legacy', name: '旧班级', expiresAt: now + YEAR })
    const store = new FileBusinessStore(file, legacy, { now: () => now })
    await store.set('agent:key:exp', { expiresAt: now + 10 })
    await store.set('class:live', { id: 'live', name: '在期', expiresAt: now + YEAR })

    const writeSpy = () => {
      let writes = 0
      const original = store.files.write
      store.files.write = async (...args) => {
        writes += 1
        return original.apply(store.files, args)
      }
      return { count: () => writes, restore: () => { store.files.write = original } }
    }

    // 纯读 0 次写
    let spy = writeSpy()
    assert.equal((await store.get('class:live')).name, '在期')
    assert.equal((await store.get('agent:key:missing')), undefined)
    await store.transaction(async (tx) => { await tx.get('class:live') })
    assert.equal(spy.count(), 0, '纯读事务不应重写快照')
    spy.restore()

    // 过期清理恰好 1 次写并持久化
    now += 20
    spy = writeSpy()
    assert.equal((await store.get('class:live')).name, '在期')
    assert.equal(spy.count(), 1, '过期清理应恰好写盘 1 次')
    spy.restore()
    const rawAfterCleanup = JSON.parse(await readFile(store.files.recordPath('business'), 'utf8'))
    assert.equal(rawAfterCleanup.some(([key]) => key === 'agent:key:exp'), false)
    const restarted = new FileBusinessStore(file, legacy, { now: () => now })
    assert.equal(await restarted.get('agent:key:exp'), undefined)

    // legacy 迁移恰好 1 次写并持久化
    spy = writeSpy()
    assert.equal((await store.get('class:legacy')).name, '旧班级')
    assert.equal(spy.count(), 1, 'legacy 迁移应恰好写盘 1 次')
    spy.restore()
    const legacyWrites = []
    const legacyGet = legacy.get.bind(legacy)
    legacy.get = async (key) => {
      legacyWrites.push(key)
      return legacyGet(key)
    }
    const restarted2 = new FileBusinessStore(file, legacy, { now: () => now })
    assert.equal((await restarted2.get('class:legacy')).name, '旧班级')
    assert.equal(legacyWrites.length, 0, '已迁移后不再回读旧存储')

    // 墓碑恰好 1 次写并跨重启保留，不会从旧存储复活
    spy = writeSpy()
    await store.delete('class:legacy')
    assert.equal(spy.count(), 1, '墓碑写入应恰好写盘 1 次')
    spy.restore()
    const rawAfterTombstone = JSON.parse(await readFile(store.files.recordPath('business'), 'utf8'))
    assert.deepEqual(rawAfterTombstone.find(([key]) => key === 'class:legacy'), ['class:legacy', null])
    const restarted3 = new FileBusinessStore(file, legacy, { now: () => now })
    spy = writeSpy()
    assert.equal(await restarted3.get('class:legacy'), undefined)
    assert.equal(spy.count(), 0)
    spy.restore()
    // 重复删除已经是墓碑的键不再写盘
    spy = writeSpy()
    await store.delete('class:legacy')
    assert.equal(spy.count(), 0)
    spy.restore()

    // 写操作仍正确持久化
    await store.set('class:new', { id: 'new', name: '新班', expiresAt: now + YEAR })
    assert.equal((await new FileBusinessStore(file, legacy, { now: () => now }).get('class:new')).name, '新班')

    // 事务失败 0 次写，且不留下半份数据
    spy = writeSpy()
    await assert.rejects(store.transaction(async (tx) => {
      await tx.set('class:temp', { id: 'temp', expiresAt: now + YEAR })
      throw new Error('中断事务')
    }), /中断/)
    assert.equal(spy.count(), 0)
    spy.restore()
    assert.equal(await store.get('class:temp'), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('P0：只读事务不触发过期清理/迁移/墓碑写入，不留下 .tmp 临时文件', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bupt-p0-business-ro-'))
  let now = 1_000_000_000_000
  const legacy = new FileSessionStore(join(directory, '.sessions.local'), { now: () => now })
  const file = join(directory, '.business.local')
  try {
    const store = new FileBusinessStore(file, legacy, { now: () => now })
    await store.set('agent:key:expired', { expiresAt: now + 10 })
    await store.set('class:deploy-sentinel-token', { id: 'sentinel', token: 'token', expiresAt: now + YEAR })
    const snapshotPath = store.files.recordPath('business')
    const before = await readFile(snapshotPath, 'utf8')

    now += 20 // agent:key:expired 已过期；普通事务会清理并写盘
    const record = await store.transaction((tx) => tx.get('class:deploy-sentinel-token'), { readOnly: true })
    assert.equal(record.token, 'token')
    assert.equal(await readFile(snapshotPath, 'utf8'), before, '只读校验不得改写共享业务快照')
    await assert.rejects(
      store.transaction((tx) => tx.set('class:new', { id: 'new', expiresAt: now + YEAR }), { readOnly: true }),
      /只读事务/,
    )
    assert.equal((await readdir(join(directory, '.business.local.d'))).some((name) => name.endsWith('.tmp')), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('P2-2：MemorySessionStore 容量精确上限、LRU 保护活跃项、过期 prune', async () => {
  let now = 1_000_000
  const store = new MemorySessionStore({ maxEntries: 3, now: () => now })
  const session = (id, expiresAt = now + 1000) => ({ id, expiresAt })
  await store.set('a', session('a'))
  await store.set('b', session('b'))
  await store.get('a') // 活跃：移动到 LRU 末尾
  await store.set('c', session('c'))
  assert.equal(store.map.size, 3)
  await store.set('d', session('d'))
  assert.equal(store.map.size, 3, '容量精确上限')
  assert.equal(store.map.has('b'), false, '最久未用桶被淘汰')
  assert.equal(store.map.has('a'), true, '活跃/最近访问桶不被误淘汰')
  assert.equal(store.map.has('d'), true)

  await store.set('exp', session('exp', now - 1))
  // exp 刚写入时可能已触发容量淘汰；直接构造一个过期项再 prune
  await store.set('e', session('e', now + 1000))
  store.map.set('old', { expiresAt: now - 1 })
  const removed = store.prune(now)
  assert.ok(removed >= 1)
  assert.equal(store.map.has('old'), false, '过期项被主动清理')

  // 随机 key 突刺后容量不增长
  for (let i = 0; i < 200; i += 1) await store.set(`burst-${i}`, session(`burst-${i}`))
  assert.ok(store.map.size <= 3, `容量应保持 <=3，实际 ${store.map.size}`)
})

test('P2-2：KV L1 容量上限且企微上下文不进 L1', async () => {
  const kv = new FakeKv()
  const store = new KvSessionStore(kv, { maxCacheEntries: 3 })
  const expiresAt = Date.now() + 3600_000
  for (let i = 0; i < 20; i += 1) {
    await store.set(`k-${i}`, { token: `t-${i}`, expiresAt })
  }
  assert.ok(store.cache.map.size <= 3, `L1 容量上限应生效，实际 ${store.cache.map.size}`)
  assert.equal((await store.get('k-19')).token, 't-19')

  await store.set('wecomctx:state', { cookies: 'JSESSIONID=x', expiresAt })
  assert.equal(store.cache.map.has('wecomctx:state'), false, '企微上下文不进入 L1')
  assert.equal((await store.get('wecomctx:state')).cookies, 'JSESSIONID=x')
  assert.equal(store.cache.map.has('wecomctx:state'), false)
})

test('P2-2：文件存储有界启动扫描 + 低频扫描清理过期记录，保留有效记录', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'bupt-p2-scan-'))
  let now = 1_000_000
  const file = join(directory, '.sessions.local')
  try {
    const writer = new FileSessionStore(file, { now: () => now, scanBatchSize: 0 })
    for (let i = 0; i < 5; i += 1) {
      await writer.set(`expired-${i}`, { token: 'x', expiresAt: now - 1 })
    }
    await writer.set('live', { token: 'live', expiresAt: now + 100000 })
    const dir = `${file}.d`
    assert.equal((await readdir(dir)).filter((n) => n.endsWith('.json')).length, 6)

    // 有界启动扫描：默认每批 2 个，首次初始化最多处理一批
    const reader = new FileSessionStore(file, { now: () => now, scanBatchSize: 2, scanIntervalMs: 1000 })
    assert.equal((await reader.get('live')).token, 'live')
    const afterStartup = (await readdir(dir)).filter((n) => n.endsWith('.json')).length
    assert.ok(afterStartup >= 4, `启动扫描应是有界的，实际剩 ${afterStartup} 个文件`)
    // 继续分批清理直到干净
    for (let i = 0; i < 5; i += 1) await reader.cleanupExpired()
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json'))
    assert.equal(names.length, 1, '只剩未过期记录')
    assert.equal((await reader.get('live')).token, 'live')

    // 低频扫描：推进时钟后触发 maybeScanExpired
    await writer.set('expired-late', { token: 'x', expiresAt: now + 10 })
    const lowFreq = new FileSessionStore(file, { now: () => now, scanBatchSize: 10, scanIntervalMs: 1000 })
    await lowFreq.get('live')
    now += 2000
    lowFreq.maybeScanExpired()
    await lowFreq.scanning
    assert.equal(await lowFreq.get('expired-late'), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('P2-2：限流 BucketMap 容量上限/LRU/过期队列，不每次全量遍历', () => {
  let now = 1_000_000
  const buckets = new BucketMap(3)
  for (const key of ['a', 'b', 'c']) buckets.add(key, { count: 1, expiresAt: now + 1000 }, now)
  buckets.touch('a', buckets.get('a', now))
  buckets.add('d', { count: 1, expiresAt: now + 1000 }, now)
  assert.equal(buckets.size, 3)
  assert.equal(buckets.get('b', now), null, 'LRU 最久未用桶被淘汰')
  assert.ok(buckets.get('a', now), '活跃桶保留')
  // 随机 key 突刺容量不增长
  for (let i = 0; i < 500; i += 1) {
    buckets.add(`rand-${i}`, { count: 1, expiresAt: now + 1000 }, now)
  }
  assert.equal(buckets.size, 3, '容量硬上限')
  // 过期清理
  now += 2000
  buckets.prune(now)
  assert.equal(buckets.size, 0, '整点过期后全部清理')
})

test('P2-2：限流器活跃桶不被随机突刺误淘汰，过期后重置', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const limiter = createRequestRateLimiter({ windowMs: 1000, maxRequests: 3, maxBuckets: 2 })
  const handler = limiter(async () => 'ok')
  const ctx = (ip) => ({ req: { header: (name) => (name === 'CF-Connecting-IP' ? ip : undefined) } })
  assert.equal(await handler(ctx('A')), 'ok')
  assert.equal(await handler(ctx('A')), 'ok')
  assert.equal(await handler(ctx('B')), 'ok')
  assert.equal(await handler(ctx('A')), 'ok') // A 第 3 次，刷新为活跃
  assert.equal(await handler(ctx('C')), 'ok') // 容量满，淘汰最久未用的 B
  await assert.rejects(() => handler(ctx('A')), (error) => error.status === 429, '活跃桶 A 仍在计数')
  assert.equal(await handler(ctx('B')), 'ok', '被淘汰的 B 重置计数')
  now += 1001
  assert.equal(await handler(ctx('A')), 'ok', '窗口过期后重置')
})

test('P2-2：移动教务整学期缓存并发冷请求只打一次上游，失败后可重试', async (t) => {
  __clearSemesterCache()
  const current = { code: 1, data: [{ date: [{ mxrq: '2026-10-26', xqid: '1', zc: '2' }], semesterId: '2026-2027-1' }] }
  const all = { code: 1, data: [{ courses: [{ courseName: '高数', weekDay: '1', classTime: '10102', classWeek: '1-3周' }] }] }
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls += 1
    await gate
    const week = new URL(String(url)).searchParams.get('week')
    return json(week === 'all' ? all : current)
  })
  const p1 = fetchTimetableWeixin({ token: 'same-token' })
  const p2 = fetchTimetableWeixin({ token: 'same-token' })
  await new Promise((resolve) => setImmediate(resolve))
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.timetable.week, 2)
  assert.equal(r2.timetable.week, 2)
  assert.equal(calls, 2, '整学期两个上游请求只发一次（并发去重）')

  // 失败时清理在途 Promise，下一次可以重试
  __clearSemesterCache()
  let fail = true
  let failCalls = 0
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async (url) => {
    failCalls += 1
    if (fail) return json({ code: 0, msg: 'token失效' }, 500)
    return json(new URL(String(url)).searchParams.get('week') === 'all' ? all : current)
  })
  await assert.rejects(() => fetchTimetableWeixin({ token: 'retry-token' }))
  fail = false
  const retried = await fetchTimetableWeixin({ token: 'retry-token' })
  assert.equal(retried.timetable.week, 2)
  assert.equal(failCalls, 4, '失败 2 次上游后重试成功 2 次')
})

test('P2-6：班级主记录 expiresAt 为权威，聚合键对齐；335 天改密码 / 366 天统一过期', async (t) => {
  let now = 1_700_000_000_000
  t.mock.method(Date, 'now', () => now)
  const classStore = new MemorySessionStore({ now: () => now })
  const service = new BusinessService(classStore)
  const created = await service.call('create', { username: 'alice', input: { name: '班级', password: 'class-pass' } })
  const { classId, code } = created
  const expected = now + YEAR
  const keys = [
    `class:${classId}`,
    `class:${classId}:members`,
    `code:${code}`,
    'user:alice:classes',
  ]
  for (const key of keys) {
    const record = await classStore.get(key)
    assert.equal(record.expiresAt, expected, `${key} 到期时间应对齐主记录`)
  }

  // 加入成员、作业、资料源都沿用主记录 expiresAt
  now += 10 * DAY
  await service.call('join', { username: 'bob', input: { code, password: 'class-pass' } })
  await service.call('addAssignment', {
    username: 'alice', classId, input: { title: '作业', subject: '数学', content: '内容' },
  })
  await service.call('addSource', {
    username: 'alice', classId, input: { type: 'link', url: 'https://example.org/a', name: '源' },
  })
  for (const key of [
    `class:${classId}:members`, `class:${classId}:assigns`, `class:${classId}:sources`,
    'user:alice:classes', 'user:bob:classes',
  ]) {
    assert.equal((await classStore.get(key)).expiresAt, expected, `${key} 应沿用主记录到期时间`)
  }

  // 第 335 天改密码后所有键到期时间仍一致
  now = 1_700_000_000_000 + 335 * DAY
  await service.call('changePassword', {
    username: 'alice', classId, input: { password: 'new-class-pass' },
  })
  for (const key of keys) {
    assert.equal((await classStore.get(key)).expiresAt, expected, `${key} 改密码后仍对齐`)
  }
  assert.equal((await classStore.get(`class:${classId}`)).expiresAt, expected)

  // 第 366 天全部过期：list/join 行为一致，不返回半份数据
  now = expected + 1
  assert.deepEqual((await service.call('list', { username: 'alice' })).classes, [])
  await assert.rejects(
    () => service.call('join', { username: 'carol', input: { code, password: 'new-class-pass' } }),
    (error) => error.status === 404,
  )
  await assert.rejects(
    () => service.call('listAssignments', { username: 'alice', classId }),
    (error) => error.status === 404,
  )
  assert.ok(classStore.prune(now) >= 1, '过期班级聚合键可被统一清理')
  assert.equal(classStore.map.has(`class:${classId}`), false)
})
