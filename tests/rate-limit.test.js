import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { serve } from '@hono/node-server'
import { createBackend } from '../server/app.js'
import { createNodeHandler } from '../server/node-handler.js'
import { MemorySessionStore } from '../server/storage/memory.js'

const CAS_PAGE = '<input type="hidden" name="execution" value="e1s2e3" />'

function makeApp() {
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  return { app, store }
}

function post(app, path, body) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** CAS 恒定拒绝密码（302 缺失 → cas-login 401）。 */
function casAlwaysRejects(t) {
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('authserver/login?service=')) {
      if (options.method === 'POST') {
        return new Response('<html><body><p>Invalid credentials.</p></body></html>')
      }
      return new Response(CAS_PAGE, { headers: { 'set-cookie': 'a=1' } })
    }
    return new Response(JSON.stringify({}), { headers: { 'Content-Type': 'application/json' } })
  })
}

test('登录失败达到阈值后返回 429，并带可读信息', async (t) => {
  const { app } = makeApp()
  casAlwaysRejects(t)

  // 默认阈值 10 次。每次都是密码错（401），应逐次放行。
  for (let attempt = 1; attempt <= 10; attempt += 1) {
    const response = await post(app, '/api/auth/login', { username: 'u', password: 'bad' })
    assert.equal(response.status, 401, `第 ${attempt} 次不该被限速`)
  }

  const blocked = await post(app, '/api/auth/login', { username: 'u', password: 'bad' })
  assert.equal(blocked.status, 429)
  const body = await blocked.json()
  assert.equal(body.success, false)
  assert.equal(body.stage, 'rate-limit')
  assert.match(body.msg, /稍后/)
  assert.match(blocked.headers.get('Retry-After'), /^[1-9]\d*$/, '429 必须带 Retry-After 秒数')
})

test('限速按应用实例隔离：新实例（新进程/新 isolate）从零开始', async (t) => {
  casAlwaysRejects(t)

  const first = makeApp()
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await post(first.app, '/api/auth/login', { username: 'u', password: 'bad' })
  }
  assert.equal((await post(first.app, '/api/auth/login', { username: 'u', password: 'bad' })).status, 429)

  const second = makeApp()
  assert.equal((await post(second.app, '/api/auth/login', { username: 'u', password: 'bad' })).status, 401)
})

test('参数缺失（400）不占限速额度', async (t) => {
  const { app } = makeApp()
  casAlwaysRejects(t)

  for (let attempt = 0; attempt < 15; attempt += 1) {
    await post(app, '/api/auth/login', { username: '', password: '' })
  }

  // 15 次 400 之后，真正的密码尝试仍应走到上游（401），不是 429
  assert.equal((await post(app, '/api/auth/login', { username: 'u', password: 'bad' })).status, 401)
})

// ── 2026-10-25 对抗加固轮 ────────────────────────────────────────────────────

import { createLoginRateLimiter, createRequestRateLimiter } from '../server/rate-limit.js'
import { ApiError } from '../server/http.js'

function ipContext(ip = '9.9.9.9') {
  return { req: { header: (name) => (name === 'CF-Connecting-IP' ? ip : undefined) } }
}

test('反代注入的 env.clientIp 优先于连接地址：不同客户端各自分桶，不共享 127.0.0.1', async () => {
  const limiter = createLoginRateLimiter({ maxFailures: 2 })
  const handler = limiter(async () => {
    throw new ApiError(401, { stage: 'cas-login', msg: '密码错' })
  })
  // Node 入口在 TRUST_PROXY=1 时注入 env.clientIp；连接地址全是反代回环。
  const context = (clientIp) => ({
    env: { clientIp, incoming: { socket: { remoteAddress: '127.0.0.1' } } },
    req: { header: () => undefined },
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(handler(context('1.1.1.1')), (error) => error.status === 401)
  }
  await assert.rejects(handler(context('1.1.1.1')), (error) => error.status === 429)

  // 另一个真实来源不应被前一个 IP 的失败连坐。
  await assert.rejects(handler(context('2.2.2.2')), (error) => error.status === 401)
})

test('对抗：并发失败突刺全额计数，不被读改写竞态免单', async () => {
  const limiter = createLoginRateLimiter({ maxFailures: 5 })
  const handler = limiter(async () => {
    throw new ApiError(401, { stage: 'cas-login', msg: '密码错' })
  })

  // 20 个并发 401：旧实现里各自拿着 await 前的旧桶引用回写，
  // 互相覆盖后计数停在 1，突刺全免单；修后必须全额累计
  await Promise.allSettled(Array.from({ length: 20 }, () => handler(ipContext())))

  await assert.rejects(
    () => handler(ipContext()),
    (error) => error.status === 429,
    '突刺之后的下一个请求必须已被挡',
  )
})

test('P0：并发请求在途时先占用失败额度，突刺最多只有 maxFailures 个进入 handler', async () => {
  const limiter = createLoginRateLimiter({ maxFailures: 5 })
  let entered = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const handler = limiter(async () => {
    entered += 1
    await gate
    throw new ApiError(401, { stage: 'cas-login', msg: '密码错' })
  })

  const pending = Array.from({ length: 20 }, () => handler(ipContext()))
  assert.equal(entered, 5, '同步占位后，同一窗口最多只能有 maxFailures 个请求进入密码校验')

  const early = await Promise.allSettled(pending.slice(5))
  for (const result of early) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.status, 429)
  }

  release()
  const active = await Promise.allSettled(pending.slice(0, 5))
  for (const result of active) {
    assert.equal(result.status, 'rejected')
    assert.equal(result.reason.status, 401)
  }
  await assert.rejects(() => handler(ipContext()), (error) => error.status === 429)
})

test('P0：成功与非密码失败释放占位，不消耗失败额度', async () => {
  const limiter = createLoginRateLimiter({ maxFailures: 1 })
  let calls = 0
  const handler = limiter(async () => {
    calls += 1
    if (calls === 1) throw new ApiError(502, { stage: 'cas-connect', msg: '上游不可达' })
    return 'ok'
  })

  await assert.rejects(() => handler(ipContext()), (error) => error.status === 502)
  assert.equal(await handler(ipContext()), 'ok')
  assert.equal(await handler(ipContext()), 'ok')
})

test('对抗：请求级限速按命中次数计数（不分成败），超限 429', async () => {
  const limiter = createRequestRateLimiter({ maxRequests: 3 })
  const handler = limiter(async () => 'ok')

  for (let i = 0; i < 3; i += 1) {
    assert.equal(await handler(ipContext()), 'ok')
  }
  await assert.rejects(
    () => handler(ipContext()),
    (error) => error.status === 429 && error.body.retryAfter > 0,
  )
  // 不同来源互不影响
  assert.equal(await handler(ipContext('8.8.8.8')), 'ok')
})

test('Node：登录按真实连接地址隔离，伪造代理头不能换桶', async (t) => {
  casAlwaysRejects(t)
  const { app } = makeApp()
  const server = serve({
    fetch: createNodeHandler(app, { hostname: '127.0.0.1', trustProxy: false }),
    hostname: '127.0.0.1',
    port: 0,
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')

  function attempt(localAddress, spoofedIp) {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1',
        port: server.address().port,
        localAddress,
        method: 'POST',
        path: '/api/auth/login',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': spoofedIp,
          'X-Forwarded-For': spoofedIp,
          'X-Real-IP': spoofedIp,
        },
      }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
      req.on('error', reject)
      req.end(JSON.stringify({ username: 'u', password: 'bad' }))
    })
  }

  for (let i = 0; i < 10; i += 1) {
    assert.equal(await attempt('127.0.0.1', '198.51.100.1'), 401)
  }
  assert.equal(await attempt('127.0.0.2', '198.51.100.1'), 401, '其他地址不应被连带封禁')
  assert.equal(await attempt('127.0.0.1', '198.51.100.2'), 429, '改头不能绕过连接地址限速')
})

test('Node：请求级限速也使用真实连接地址，Workers 继续按 CF 来源头分桶', async () => {
  const handler = createRequestRateLimiter({ maxRequests: 1 })(async () => 'ok')
  const nodeContext = (address, header) => ({
    ...ipContext(header),
    env: { incoming: { socket: { remoteAddress: address } } },
  })
  assert.equal(await handler(nodeContext('192.0.2.1', undefined)), 'ok')
  await assert.rejects(() => handler(nodeContext('192.0.2.1', '198.51.100.2')), { status: 429 })
  assert.equal(await handler(nodeContext('192.0.2.2', undefined)), 'ok')
  assert.equal(await handler(ipContext('203.0.113.1')), 'ok')
  assert.equal(await handler(ipContext('203.0.113.2')), 'ok')
})

test('Node 代理信任：仅回环连接可按覆写的真实 IP 分桶，不可信连接伪造头不能换桶', async (t) => {
  casAlwaysRejects(t)
  for (const remoteAddress of ['127.0.0.1', '203.0.113.1']) {
    const { app } = makeApp()
    const handler = createNodeHandler(app, { hostname: '127.0.0.1', trustProxy: true })
    const attempt = (ip) => handler(new Request('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Real-IP': ip, 'CF-Connecting-IP': ip },
      body: JSON.stringify({ username: 'u', password: 'bad' }),
    }), { incoming: { socket: { remoteAddress } } })
    for (let i = 0; i < 10; i += 1) assert.equal((await attempt('198.51.100.1')).status, 401)
    assert.equal((await attempt('198.51.100.1')).status, 429)
    assert.equal((await attempt('198.51.100.2')).status, remoteAddress === '127.0.0.1' ? 401 : 429)
  }
})

test('P1-9：匿名/错误 sessionId 的 401 不消耗密码失败额度；真实密码错才累计并可 429', async () => {
  const sessionStore = new MemorySessionStore()
  const classStore = new MemorySessionStore()
  const app = createBackend({
    getSessionStore: () => sessionStore,
    getClassStore: () => classStore,
    allowedOrigins: [],
  })
  const seed = (id, username) => sessionStore.set(id, {
    kind: 'ucloud', username, accessToken: 'tk', expiresAt: Date.now() + 3600_000,
  })
  await seed('creator', '2021001234')
  await seed('joiner', '2021005678')
  const created = await post(app, '/api/classes/create', { sessionId: 'creator', name: '限速测试班', password: 'class-pw' })
  const { code } = (await created.json()).data

  for (let i = 0; i < 12; i += 1) {
    const res = await post(app, '/api/classes/join', { sessionId: 'nope', code, password: 'x' })
    assert.equal(res.status, 401, `匿名第 ${i + 1} 次仍应是未登录 401，而不是 429`)
  }
  for (let i = 1; i <= 10; i += 1) {
    const res = await post(app, '/api/classes/join', { sessionId: 'joiner', code, password: 'wrong-pw' })
    assert.equal(res.status, 401, `真实错密码第 ${i} 次应放行`)
    assert.equal((await res.json()).stage, 'class-password')
  }
  const blocked = await post(app, '/api/classes/join', { sessionId: 'joiner', code, password: 'wrong-pw' })
  assert.equal(blocked.status, 429)
  assert.match(blocked.headers.get('Retry-After') || '', /^[1-9]\d*$/)
})

test('P1-9：跨站来源在限速前被拒绝，不消耗正常用户的请求额度', async (t) => {
  const base = 'https://backend.example'
  const app = createBackend({
    getSessionStore: () => new MemorySessionStore(),
    allowedOrigins: ['https://example.org'],
    publicBackendOrigin: base,
  })
  let upstreamBody = {
    full_name: 'a/b', private: false, owner: { login: 'a' }, name: 'b', default_branch: 'main',
  }
  t.mock.method(globalThis, 'fetch', async () => Response.json(upstreamBody))
  for (let i = 0; i < 61; i += 1) {
    const res = await app.request(`${base}/api/sources/github`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ url: 'https://github.com/a/b' }),
    })
    assert.equal(res.status, 403, `跨站第 ${i + 1} 次应在计数前被拒绝`)
  }
  const allowed = await app.request(`${base}/api/sources/github`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.org' },
    body: JSON.stringify({ url: 'https://github.com/a/b' }),
  })
  assert.equal(allowed.status, 200, '被拒绝的跨站请求不能耗尽正常来源的额度')

  upstreamBody = { results: [] }
  for (let i = 0; i < 31; i += 1) {
    const res = await app.request(`${base}/api/sources/byrdocs/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ keyword: '概率论', type: 'all' }),
    })
    assert.equal(res.status, 403)
  }
  const search = await app.request(`${base}/api/sources/byrdocs/search`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://example.org' },
    body: JSON.stringify({ keyword: '概率论', type: 'all' }),
  })
  assert.equal(search.status, 200, 'BYR 搜索的跨站拒绝也不占额度')
})
