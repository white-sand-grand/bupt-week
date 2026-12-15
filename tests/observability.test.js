import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import { createRequestRateLimiter } from '../server/rate-limit.js'
import {
  LOG_FIELDS,
  __resetObservabilityForTests,
  getDegradationCounts,
  logStructured,
  sanitizeLogFields,
} from '../server/log-redact.js'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const requestBody = (sessionId, extra = {}) => JSON.stringify({ sessionId, ...extra })

function captureConsole(t) {
  const lines = []
  for (const method of ['log', 'warn', 'error']) {
    t.mock.method(console, method, (...args) => {
      lines.push(args.map(String).join(' '))
    })
  }
  return {
    lines,
    records() {
      return lines.map((line) => JSON.parse(line))
    },
  }
}

test('日志字段白名单：丢弃凭证/原始异常/URL/请求体，只保留校验后的排障字段', (t) => {
  const cap = captureConsole(t)
  logStructured('error', 'test_event', {
    requestId: 'req-123',
    method: 'post',
    route: '/api/sample',
    status: 502,
    stage: 'ucloud-assignments',
    code: 'UPSTREAM_TIMEOUT',
    durationMs: 12,
    retryAfter: 3,
    count: 2,
    upstreamStatus: 500,
    upstreamCode: 'invalid_grant',
    password: 'CANARY_PASSWORD',
    token: 'CANARY_TOKEN',
    cookie: 'CANARY_COOKIE',
    sessionId: 'CANARY_SESSION',
    studentId: '2021001234',
    agentKey: 'CANARY_AGENT_KEY',
    url: 'https://example.test/file?sig=CANARY_SIGNED',
    error: new Error('CANARY_ERROR'),
    msg: 'CANARY_MESSAGE',
    body: { password: 'CANARY_PASSWORD' },
  })

  const records = cap.records()
  assert.equal(records.length, 1)
  const record = records[0]
  assert.equal(record.event, 'test_event')
  assert.equal(record.level, 'error')
  assert.equal(record.requestId, 'req-123')
  assert.equal(record.method, 'POST')
  assert.equal(record.route, '/api/sample')
  assert.equal(record.status, 502)
  assert.equal(record.stage, 'ucloud-assignments')
  assert.equal(record.code, 'UPSTREAM_TIMEOUT')
  assert.equal(record.durationMs, 12)
  assert.equal(record.retryAfter, 3)
  assert.equal(record.count, 2)
  assert.equal(record.upstreamStatus, 500)
  assert.equal(record.upstreamCode, 'invalid_grant')

  const allowed = new Set(['ts', 'level', 'event', ...LOG_FIELDS])
  for (const key of Object.keys(record)) assert.equal(allowed.has(key), true, `非白名单字段 ${key}`)
  const raw = cap.lines.join('\n')
  for (const canary of [
    'CANARY_PASSWORD', 'CANARY_TOKEN', 'CANARY_COOKIE', 'CANARY_SESSION', '2021001234',
    'CANARY_AGENT_KEY', 'CANARY_SIGNED', 'CANARY_ERROR', 'CANARY_MESSAGE',
  ]) {
    assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)
  }

  assert.deepEqual(sanitizeLogFields({
    route: '/api/x?token=CANARY_SIGNED',
    stage: 'bad stage CANARY',
    method: 'POST;canary',
    status: 700,
    durationMs: -1,
  }), { method: 'OTHER', route: '/*' })
})

test('请求日志：未处理 5xx 带 requestId/方法/路由模板/状态/code/耗时，且 no raw error', async (t) => {
  const cap = captureConsole(t)
  const app = createBackend({ getSessionStore: () => new MemorySessionStore(), allowedOrigins: [] })
  app.post('/api/observability/boom', () => {
    throw new Error('CANARY_ERROR /var/db/CANARY_PASSWORD?token=CANARY_TOKEN')
  })

  const canaries = [
    'CANARY_PASSWORD', 'CANARY_TOKEN', 'CANARY_COOKIE', 'CANARY_SESSION',
    '2021001234', 'CANARY_AGENT_KEY', 'CANARY_SIGNED', 'CANARY_ERROR',
  ]
  const response = await app.request('/api/observability/boom?token=CANARY_SIGNED&sessionId=CANARY_SESSION', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer CANARY_AGENT_KEY',
      Cookie: 'sid=CANARY_COOKIE',
      'X-BUPT-Session-Id': 'CANARY_SESSION',
      'X-Student-Id': '2021001234',
    },
    body: JSON.stringify({
      password: 'CANARY_PASSWORD',
      token: 'CANARY_TOKEN',
      studentId: '2021001234',
      agentKey: 'CANARY_AGENT_KEY',
    }),
  })
  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), { success: false, msg: '服务器内部错误，请稍后再试' })

  const records = cap.records()
  assert.equal(records.length, 1)
  const record = records[0]
  assert.equal(record.level, 'error')
  assert.equal(record.event, 'request')
  assert.match(record.requestId, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(record.method, 'POST')
  assert.equal(record.route, '/api/observability/boom')
  assert.equal(record.status, 500)
  assert.equal(record.code, 'INTERNAL_ERROR')
  assert.equal(typeof record.durationMs, 'number')

  const raw = cap.lines.join('\n')
  for (const canary of canaries) assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)

  const second = await app.request('/api/observability/boom', { method: 'POST' })
  assert.equal(second.status, 500)
  const both = cap.records()
  assert.equal(both.length, 2)
  assert.notEqual(both[0].requestId, both[1].requestId, '不同请求的 requestId 应不同')
})

test('请求日志：动态路由只记录路由模板，不泄露路径参数或 query', async (t) => {
  const cap = captureConsole(t)
  const app = createBackend({ getSessionStore: () => new MemorySessionStore(), allowedOrigins: [] })
  app.get('/api/agent/v1/classes/:classId/observability', () => {
    throw new Error('boom')
  })
  const response = await app.request('/api/agent/v1/classes/CANARY_CLASS/observability?agentKey=CANARY_AGENT_KEY')
  assert.equal(response.status, 500)
  const records = cap.records()
  assert.equal(records.length, 1)
  assert.equal(records[0].route, '/api/agent/v1/classes/:classId/observability')
  assert.equal(records[0].method, 'GET')
  const raw = cap.lines.join('\n')
  for (const canary of ['CANARY_CLASS', 'CANARY_AGENT_KEY']) {
    assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)
  }
})

test('请求日志：429 限流记录 stage/route/retryAfter，不记录 query/cookie/body', async (t) => {
  const cap = captureConsole(t)
  const app = createBackend({ allowedOrigins: [] })
  const limited = createRequestRateLimiter({ maxRequests: 1, windowMs: 60_000 })
  app.post('/api/observability/limited', limited((c) => c.json({ success: true })))

  const first = await app.request('/api/observability/limited', { method: 'POST' })
  assert.equal(first.status, 200)
  const blocked = await app.request('/api/observability/limited?token=CANARY_SIGNED', {
    method: 'POST',
    headers: { Cookie: 'sid=CANARY_COOKIE', Authorization: 'Bearer CANARY_AGENT_KEY' },
    body: JSON.stringify({ password: 'CANARY_PASSWORD' }),
  })
  assert.equal(blocked.status, 429)
  assert.match(blocked.headers.get('retry-after') || '', /^[1-9]\d*$/)

  const records = cap.records()
  assert.equal(records.length, 1)
  const record = records[0]
  assert.equal(record.level, 'warn')
  assert.equal(record.event, 'rate_limit')
  assert.equal(record.method, 'POST')
  assert.equal(record.route, '/api/observability/limited')
  assert.equal(record.status, 429)
  assert.equal(record.stage, 'rate-limit')
  assert.equal(typeof record.retryAfter, 'number')
  assert.match(record.requestId, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(typeof record.durationMs, 'number')

  const raw = cap.lines.join('\n')
  for (const canary of ['CANARY_SIGNED', 'CANARY_COOKIE', 'CANARY_AGENT_KEY', 'CANARY_PASSWORD']) {
    assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)
  }
})

test('请求日志：上游超时 502 带 stage 与路由模板', async (t) => {
  const cap = captureConsole(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  await store.set('sid-timeout', {
    kind: 'ucloud',
    accessToken: 'CANARY_TOKEN',
    refreshToken: 'CANARY_REFRESH',
    userId: 'u1',
    username: '2021001234',
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
  })
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}))

  const pending = app.request('/api/ucloud/assignments?token=CANARY_SIGNED', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'sid=CANARY_COOKIE' },
    body: requestBody('sid-timeout', { password: 'CANARY_PASSWORD' }),
  })
  await new Promise((resolve) => setImmediate(resolve))
  t.mock.timers.tick(25_000)
  const response = await pending
  assert.equal(response.status, 502)
  assert.equal((await response.json()).stage, 'ucloud-assignments')

  const record = cap.records().find((item) => item.event === 'request')
  assert.ok(record, '应输出 5xx 请求日志')
  assert.equal(record.level, 'error')
  assert.equal(record.method, 'POST')
  assert.equal(record.route, '/api/ucloud/assignments')
  assert.equal(record.status, 502)
  assert.equal(record.stage, 'ucloud-assignments')
  assert.match(record.requestId, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(typeof record.durationMs, 'number')

  const raw = cap.lines.join('\n')
  for (const canary of ['sid-timeout', 'CANARY_TOKEN', 'CANARY_REFRESH', 'CANARY_SIGNED', 'CANARY_COOKIE', 'CANARY_PASSWORD', '2021001234']) {
    assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)
  }
})

test('请求日志：课程列表/逐课程失败降级记录 reason 与累计 count', async (t) => {
  __resetObservabilityForTests()
  const cap = captureConsole(t)
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  await store.set('sid-degraded', {
    kind: 'ucloud',
    accessToken: 'CANARY_TOKEN',
    refreshToken: 'CANARY_REFRESH',
    userId: 'u1',
    username: '2021001234',
    createdAt: Date.now(),
    expiresAt: Date.now() + 86_400_000,
  })
  let mode = 'course-list'
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-site/work/student/list')) {
      const body = JSON.parse(options.body)
      if (body.siteId) return json({ msg: 'CANARY_UPSTREAM_MSG' }, 500)
      return json({ code: 200, success: true, data: { records: [{ id: 'a1', title: '作业' }], total: 1 } })
    }
    if (target.includes('/ykt-site/site/list/student/current')) {
      if (mode === 'course-list') return json({ msg: 'CANARY_UPSTREAM_MSG' }, 500)
      return json({ code: 200, success: true, data: { records: [{ id: 'c1', name: '课程' }] } })
    }
    return json({ msg: 'CANARY_UPSTREAM_MSG' }, 500)
  })
  const call = () => app.request('/api/ucloud/assignments?token=CANARY_SIGNED', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: 'sid=CANARY_COOKIE', Authorization: 'Bearer CANARY_AGENT_KEY' },
    body: requestBody('sid-degraded', { password: 'CANARY_PASSWORD', studentId: '2021001234' }),
  })

  const first = await call()
  assert.equal(first.status, 200)
  assert.deepEqual((await first.json()).data.degraded, { courseNames: false, reason: 'course-list-failed' })
  const second = await call()
  assert.deepEqual((await second.json()).data.degraded, { courseNames: false, reason: 'course-list-failed' })
  mode = 'course-fetch'
  const third = await call()
  assert.deepEqual((await third.json()).data.degraded, { courseNames: false, reason: 'course-fetch-failed' })

  const records = cap.records()
  assert.equal(records.length, 3)
  assert.deepEqual(records.map((r) => [r.reason, r.count]), [
    ['course-list-failed', 1],
    ['course-list-failed', 2],
    ['course-fetch-failed', 1],
  ])
  for (const record of records) {
    assert.equal(record.level, 'warn')
    assert.equal(record.event, 'degraded')
    assert.equal(record.method, 'POST')
    assert.equal(record.route, '/api/ucloud/assignments')
    assert.equal(record.status, 200)
    assert.equal(record.stage, 'ucloud-assignments')
    assert.match(record.requestId, /^[A-Za-z0-9_-]{8,64}$/)
    assert.equal(typeof record.durationMs, 'number')
  }
  assert.deepEqual(getDegradationCounts(), { 'course-list-failed': 2, 'course-fetch-failed': 1 })

  const raw = cap.lines.join('\n')
  for (const canary of [
    'sid-degraded', 'CANARY_TOKEN', 'CANARY_REFRESH', 'CANARY_SIGNED', 'CANARY_COOKIE',
    'CANARY_AGENT_KEY', 'CANARY_PASSWORD', 'CANARY_UPSTREAM_MSG', '2021001234',
  ]) {
    assert.equal(raw.includes(canary), false, `日志泄露了 ${canary}`)
  }
})

test('请求日志：/api/ready 503 与 /file 空闲超时均带 stage/code 且不泄露签名 URL', async (t) => {
  __resetObservabilityForTests()
  const cap = captureConsole(t)
  const broken = createBackend({
    getSessionStore: () => ({ check: async () => false }),
    allowedOrigins: [],
  })
  const notReady = await broken.request('http://localhost/api/ready')
  assert.equal(notReady.status, 503)
  const readyLog = cap.records().find((item) => item.route === '/api/ready')
  assert.ok(readyLog)
  assert.equal(readyLog.event, 'request')
  assert.equal(readyLog.status, 503)
  assert.equal(readyLog.stage, 'ready')
  assert.equal(readyLog.code, 'NOT_READY')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  const proxyApp = createBackend({ allowedOrigins: [] })
  let source
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { source = controller },
  }), { status: 200 }))
  const response = await proxyApp.request('/file/secret.pdf?X-Amz-Signature=CANARY_SIGNED', {
    headers: { Range: 'bytes=0-1' },
  })
  assert.equal(response.status, 200)
  const pending = response.body.getReader().read()
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(60_000)
  await assert.rejects(() => pending, /空闲超时/)

  const records = cap.records()
  const idleLog = records.find((item) => item.code === 'UPSTREAM_IDLE_TIMEOUT')
  assert.ok(idleLog, '空闲超时应输出日志')
  assert.equal(idleLog.level, 'error')
  assert.equal(idleLog.event, 'request')
  assert.equal(idleLog.method, 'GET')
  assert.equal(idleLog.route, '/file/*')
  assert.equal(idleLog.status, 502)
  assert.equal(idleLog.stage, 'file-proxy')
  assert.match(idleLog.requestId, /^[A-Za-z0-9_-]{8,64}$/)
  assert.equal(typeof idleLog.durationMs, 'number')
  assert.equal(cap.lines.join('\n').includes('CANARY_SIGNED'), false)
  void source
})
