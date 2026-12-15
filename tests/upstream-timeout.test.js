import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import {
  UpstreamTimeoutError,
  fetchWithTimeout,
  isUpstreamTimeout,
  withUpstreamTimeout,
} from '../server/upstream.js'
import { casAuthenticate } from '../server/services/cas.js'
import { getUserInfo } from '../server/services/ucloud.js'
import {
  ASSIGNMENT_SUBREQUEST_BUDGET,
  ASSIGNMENT_TIMEOUTS,
  getAssignmentSubmitView,
  listAssignments,
  listAssignmentsWithCourses,
  submitAssignment,
  uploadAssignmentAttachment,
} from '../server/services/assignments.js'
import { listCoursewareTree } from '../server/services/courseware.js'
import { resolveResourceDownload } from '../server/services/resources.js'
import { fetchTimetable } from '../server/services/timetable.js'
import { __clearSemesterCache, loginJwglweixin } from '../server/services/jwglweixin.js'
import { DurableBusinessClient } from '../server/storage/durable-business.js'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('withUpstreamTimeout：上游永不返回时超时，并 abort 传给 fetch 的 signal', async () => {
  const fetchImpl = async (url, options) => {
    assert.equal(options.signal instanceof AbortSignal, true)
    return new Promise(() => {})
  }
  const seen = []
  await assert.rejects(
    () => fetchWithTimeout((url, options) => {
      seen.push(options.signal)
      return fetchImpl(url, options)
    }, 'https://example.test', {}, { timeoutMs: 20, read: 'json' }),
    (error) => error instanceof UpstreamTimeoutError && isUpstreamTimeout(error),
  )
  assert.equal(seen[0].aborted, true)
})

test('fetchWithTimeout：响应头已返回但正文停流也会超时', async () => {
  let signal
  const fetchImpl = async (url, options) => {
    signal = options.signal
    return new Response(new ReadableStream({ start() { /* 永不 close */ } }))
  }
  await assert.rejects(
    () => fetchWithTimeout(fetchImpl, 'https://example.test', {}, { timeoutMs: 20, read: 'text' }),
    (error) => error instanceof UpstreamTimeoutError,
  )
  assert.equal(signal.aborted, true)
})

test('listAssignments：上游永不返回时在阈值内超时并映射 502 + stage，不是 401', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(globalThis, 'fetch', () => new Promise(() => {}))
  const settled = listAssignments({ token: 'tk' }).then(() => null, (error) => error)
  t.mock.timers.tick(ASSIGNMENT_TIMEOUTS.requestMs)
  const error = await settled
  assert.ok(error)
  assert.equal(error.status, 502)
  assert.equal(error.stage, 'ucloud-assignments')
  assert.match(error.message, /超时/)
})

test('各上游服务把超时映射为带 stage 的 502，不映射成 401', async () => {
  const timeout = async () => { throw new UpstreamTimeoutError(25_000) }
  await assert.rejects(() => casAuthenticate({ username: 'u', password: 'p', service: 'https://s', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'cas-connect' && /超时/.test(error.message))
  await assert.rejects(() => getUserInfo('token', timeout),
    (error) => error.status === 502 && error.stage === 'user-info-connect')
  await assert.rejects(() => listCoursewareTree({ token: 'tk', siteId: 's1', userId: 'u1', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'ucloud-courseware' && /超时/.test(error.message))
  await assert.rejects(() => resolveResourceDownload({ token: 'tk', resourceId: 'r1', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'ucloud-resource' && /超时/.test(error.message))
  await assert.rejects(() => fetchTimetable({ cookies: 'a=1', week: 1, fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'jwgl-timetable' && /超时/.test(error.message))
  __clearSemesterCache()
  await assert.rejects(() => loginJwglweixin({ username: 'u', password: 'p', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'jwglweixin-connect' && /超时/.test(error.message))
})

test('超时错误不会删除有效会话（课表路由）', async (t) => {
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  await store.set('wx', {
    kind: 'jwglweixin', token: 'tk', username: 'u', expiresAt: Date.now() + 3600_000,
  })
  t.mock.method(globalThis, 'fetch', async () => { throw new UpstreamTimeoutError(30_000) })
  __clearSemesterCache()
  const response = await app.request('/api/jwgl/timetable', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'wx', week: 1 }),
  })
  assert.equal(response.status, 502)
  assert.equal((await response.json()).stage, 'jwglweixin-timetable')
  assert.ok(await store.get('wx'), '超时不能触发 401 清会话')
})

test('移动教务登录：5xx / 维护信息归 502，不再误判为密码错 401', async () => {
  const cases = [
    [500, { code: 0, Msg: '系统维护中，请稍后重试' }],
    [200, { code: 0, Msg: '系统维护中，请稍后重试' }],
    [502, null],
    [503, { code: 0, msg: '服务暂不可用' }],
  ]
  for (const [status, body] of cases) {
    const fetchImpl = async () => body
      ? json(body, status)
      : new Response('Bad Gateway', { status })
    await assert.rejects(
      () => loginJwglweixin({ username: 'u', password: 'p', fetchImpl }),
      (error) => error.status === 502 && error.stage === 'jwglweixin-login',
      `HTTP ${status} ${JSON.stringify(body)} 应归 502`,
    )
  }
  // 明确的账号/密码拒绝仍是 401
  await assert.rejects(
    () => loginJwglweixin({
      username: 'u',
      password: 'bad',
      fetchImpl: async () => json({ code: '0', Msg: '该帐号不存在或密码错误！' }),
    }),
    (error) => error.status === 401 && error.stage === 'jwglweixin-login',
  )
})

test('submit 链路超时信息说明是否已发出 POST，且总 deadline 小于前端 90s', async () => {
  assert.ok(ASSIGNMENT_TIMEOUTS.submitViewMs <= 15_000)
  assert.ok(ASSIGNMENT_TIMEOUTS.submitViewMs + 2 * ASSIGNMENT_TIMEOUTS.requestMs <= 80_000)
  assert.ok(ASSIGNMENT_TIMEOUTS.submitViewMs + 2 * ASSIGNMENT_TIMEOUTS.requestMs < 90_000)

  const timeout = async () => { throw new UpstreamTimeoutError(25_000) }
  await assert.rejects(
    () => getAssignmentSubmitView({ token: 'tk', assignmentId: 'a1', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-submit' && /超时/.test(error.message),
  )
  await assert.rejects(
    () => submitAssignment({ token: 'tk', userId: 'u1', assignmentId: 'a1', fetchImpl: timeout }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-submit'
      && /尚未发出提交请求/.test(error.message),
  )

  const submitTimeout = async (url) => {
    const target = String(url)
    if (target.includes('/submit-view')) return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    if (target.includes('/work/detail')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    throw new UpstreamTimeoutError(25_000)
  }
  await assert.rejects(
    () => submitAssignment({ token: 'tk', userId: 'u1', assignmentId: 'a1', fetchImpl: submitTimeout }),
    (error) => error.status === 503 && error.code === 'SUBMIT_RESULT_UNKNOWN'
      && /超时/.test(error.message) && /可能已收到提交/.test(error.message) && /不要直接重复提交/.test(error.message),
  )
})

function uploadRequest(size = 4096) {
  const form = new FormData()
  form.append('file', new Blob(['x'.repeat(size)], { type: 'text/plain' }), 'report.txt')
  return new Request('http://localhost/api/ucloud/assignment/upload', { method: 'POST', body: form })
}

test('上传独立超时：连接阶段——上游不接受请求体时按连接超时失败', async () => {
  const fetchImpl = () => new Promise(() => {})
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request: uploadRequest(),
      fetchImpl,
      timeouts: { connectMs: 20, idleMs: 200, responseMs: 200 },
    }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-upload' && /连接.*超时/.test(error.message),
  )
})

test('上传独立超时：空闲阶段——上游读取一段后停止读取时按上传空闲超时失败', async () => {
  const fetchImpl = async (url, options) => {
    const reader = options.body.getReader()
    await reader.read()
    return new Promise(() => {})
  }
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request: uploadRequest(),
      fetchImpl,
      timeouts: { connectMs: 200, idleMs: 20, responseMs: 200 },
    }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-upload' && /没有进展/.test(error.message),
  )
})

test('上传独立超时：响应阶段——请求体发完后学校不返回响应时按响应超时失败', async () => {
  const fetchImpl = async (url, options) => {
    const reader = options.body.getReader()
    while (true) {
      const { done } = await reader.read()
      if (done) break
    }
    return new Promise(() => {})
  }
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request: uploadRequest(),
      fetchImpl,
      timeouts: { connectMs: 200, idleMs: 200, responseMs: 20 },
    }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-upload' && /响应超时/.test(error.message),
  )
})

test('上传独立超时：响应头返回但响应体停流也会超时', async () => {
  const fetchImpl = async (url, options) => {
    const reader = options.body.getReader()
    while (true) {
      const { done } = await reader.read()
      if (done) break
    }
    return new Response(new ReadableStream({ start() { /* 永不 close */ } }))
  }
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request: uploadRequest(),
      fetchImpl,
      timeouts: { connectMs: 200, idleMs: 200, responseMs: 20 },
    }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignment-upload' && /响应超时/.test(error.message),
  )
})

test('作业子请求预算：全局上限为 Workers 50 减去 refresh/KV/DO 余量，预算耗尽明确 degraded', async () => {
  assert.ok(ASSIGNMENT_SUBREQUEST_BUDGET <= 40)
  let calls = 0
  const status = {}
  const fetchImpl = async (url, options = {}) => {
    calls += 1
    const body = options.body ? JSON.parse(options.body) : {}
    if (url.includes('/site/list/student/current')) {
      return json({ code: 200, success: true, data: { records: [{ id: 'c1', siteName: '课' }, { id: 'c2', siteName: '课' }] } })
    }
    if (!body.siteId) {
      return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
    }
    return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
  }
  const records = await listAssignmentsWithCourses({
    token: 'tk', userId: 'u1', fetchImpl, status, maxSubrequests: 2,
  })
  assert.equal(records.length, 1, '核心全量作业保底')
  assert.equal(calls, 2, '全局子请求数不超过预算')
  assert.deepEqual(status.degraded, { courseNames: false, reason: 'subrequest-budget' })
})

test('DO RPC：上游永不返回时在配置超时内 503', async () => {
  const client = new DurableBusinessClient({
    idFromName: (name) => name,
    get: () => ({ fetch: () => new Promise(() => {}) }),
  }, 20)
  await assert.rejects(client.call('test', {}), (error) => error.status === 503)
})
