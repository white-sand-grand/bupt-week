import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import { FileSessionStore } from '../server/storage/file.js'

const DAY = 86400000
const keyOf = (userId, assignmentId) =>
  `submit-intent:${encodeURIComponent(userId)}:${encodeURIComponent(assignmentId)}`

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function makeApp(store = new MemorySessionStore()) {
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

async function seedSession(store, id, userId = 'user-1') {
  await store.set(id, {
    kind: 'ucloud',
    userId,
    username: '2021001234',
    accessToken: `tk-${id}`,
    refreshToken: `rt-${id}`,
    createdAt: Date.now(),
    expiresAt: Date.now() + 7 * DAY,
  })
}

function submitBody(sessionId, content = '正文', assignmentId = 'a1') {
  return { sessionId, assignmentId, content, attachmentIds: [] }
}

test('P1-4：同一 userId 两个 sessionId 并发提交只产生一次学校 POST，第二个 409 SUBMISSION_IN_PROGRESS', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1', 'user-1')
  await seedSession(store, 's2', 'user-1')
  let submitCalls = 0
  let releaseSubmit
  const submitGate = new Promise((resolve) => { releaseSubmit = resolve })
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })

  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      signalStarted()
      await submitGate
      return json({ code: 200, success: true, data: {} })
    }
    throw new Error(`unexpected ${target}`)
  })

  const first = post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  await started
  const second = await post(app, '/api/ucloud/assignment/submit', submitBody('s2'))
  assert.equal(second.status, 409)
  const secondBody = await second.json()
  assert.equal(secondBody.code, 'SUBMISSION_IN_PROGRESS')
  assert.equal(secondBody.stage, 'ucloud-assignment-submit')
  assert.equal(submitCalls, 1, '第二个 sessionId 必须被 userId 级互斥挡住')

  releaseSubmit()
  const firstResponse = await first
  assert.equal(firstResponse.status, 200)
  assert.equal(submitCalls, 1)
  const intent = await store.get(keyOf('user-1', 'a1'))
  assert.equal(intent.state, 'confirmed')

  const again = await post(app, '/api/ucloud/assignment/submit', submitBody('s2'))
  assert.equal(again.status, 409)
  assert.equal((await again.json()).code, 'ASSIGNMENT_ALREADY_SUBMITTED')
  assert.equal(submitCalls, 1)
})

test('P1-4：不同正文的并发提交不会被静默丢弃，第二个仍返回处理中', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  await seedSession(store, 's2')
  let submitCalls = 0
  let releaseSubmit
  const gate = new Promise((resolve) => { releaseSubmit = resolve })
  let signalStarted
  const started = new Promise((resolve) => { signalStarted = resolve })
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      signalStarted()
      await gate
      return json({ code: 200, success: true, data: {} })
    }
    throw new Error(`unexpected ${target}`)
  })

  const first = post(app, '/api/ucloud/assignment/submit', submitBody('s1', '正文 A'))
  await started
  const second = await post(app, '/api/ucloud/assignment/submit', submitBody('s2', '正文 B'))
  assert.equal(second.status, 409)
  const body = await second.json()
  assert.equal(body.code, 'SUBMISSION_IN_PROGRESS')
  assert.match(body.msg, /不同内容|处理中/)
  assert.equal(submitCalls, 1)
  releaseSubmit()
  assert.equal((await first).status, 200)
})

test('P1-4：明确未发送 / 明确拒绝会释放占位，后续可重新提交', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  const intentKey = keyOf('user-1', 'a1')
  let mode = 'view-down'
  let submitCalls = 0

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) {
      if (mode === 'view-down') return json({ msg: 'upstream down' }, 502)
      return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    }
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      if (mode === 'reject') return json({ msg: '学校明确拒绝' }, 400)
      return json({ code: 200, success: true, data: {} })
    }
    throw new Error(`unexpected ${target} ${options.method}`)
  })

  // 尚未发出学校 POST：submit-view 失败，占位应释放
  const viewFailed = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(viewFailed.status, 502)
  assert.equal(submitCalls, 0)
  assert.equal(await store.get(intentKey), undefined, '尚未发出 POST 时应释放占位')

  // 学校 POST 明确拒绝（收到响应）：释放占位
  mode = 'reject'
  const rejected = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(rejected.status, 502)
  assert.equal(submitCalls, 1)
  assert.equal(await store.get(intentKey), undefined, '明确拒绝应释放占位')

  // 释放后可以重新提交
  mode = 'ok'
  const ok = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(ok.status, 200)
  assert.equal(submitCalls, 2)
  assert.equal((await store.get(intentKey)).state, 'confirmed')
})

test('P0：提交 POST 5xx 或 200 不可解析响应进入 unknown，不释放提交意图', async (t) => {
  let mode = '502'
  let submitCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) {
      return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    }
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      if (mode === '502') return json({ msg: 'bad gateway' }, 502)
      return new Response('<!DOCTYPE html>not json', { status: 200, headers: { 'Content-Type': 'text/html' } })
    }
    throw new Error(`unexpected ${target}`)
  })

  for (const nextMode of ['502', '200-bad']) {
    mode = nextMode
    submitCalls = 0
    const { app, store } = makeApp()
    const sessionId = `s-${nextMode}`
    await seedSession(store, sessionId)

    const response = await post(app, '/api/ucloud/assignment/submit', submitBody(sessionId))
    assert.equal(response.status, 503, nextMode)
    const body = await response.json()
    assert.equal(body.code, 'SUBMIT_RESULT_UNKNOWN', nextMode)
    assert.match(body.msg, /核对记录/, nextMode)
    assert.equal(submitCalls, 1, nextMode)
    const intent = await store.get(keyOf('user-1', 'a1'))
    assert.equal(intent.state, 'unknown', `${nextMode} 必须保留 unknown 意图，不能释放`)
  }
})

test('P1-4：unknown 持久化到文件存储，重启后第二次 POST 被拒直到权威核对确认未提交', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bupt-week-intent-'))
  const file = join(dir, '.sessions.local')
  try {
    const { app: app1, store: store1 } = makeApp(new FileSessionStore(file))
    await seedSession(store1, 's1')
    let mode = 'lost'
    let submitCalls = 0
    t.mock.method(globalThis, 'fetch', async (url) => {
      const target = String(url)
      if (target.includes('/work/submit-view?')) {
        if (mode === 'view-down') return json({ msg: 'view down' }, 502)
        if (mode === 'view-submitted') return json({ code: 200, success: true, data: { assignmentStatus: 0 } })
        return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
      }
      if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
      if (target.endsWith('/work/submit')) {
        submitCalls += 1
        if (mode === 'lost') throw new Error('socket closed')
        return json({ code: 200, success: true, data: {} })
      }
      throw new Error(`unexpected ${target}`)
    })

    const lost = await post(app1, '/api/ucloud/assignment/submit', submitBody('s1'))
    assert.equal(lost.status, 503)
    const lostBody = await lost.json()
    assert.equal(lostBody.code, 'SUBMIT_RESULT_UNKNOWN')
    assert.equal(lostBody.stage, 'ucloud-assignment-submit')
    assert.equal(submitCalls, 1)
    assert.equal((await store1.get(keyOf('user-1', 'a1'))).state, 'unknown')

    // 模拟进程重启：新 app / 新 FileSessionStore 读取同一文件
    const { app: app2, store: store2 } = makeApp(new FileSessionStore(file))
    assert.equal((await store2.get(keyOf('user-1', 'a1'))).state, 'unknown')

    // unknown + 权威核对失败：第二次 POST 被拒绝，不发出新 POST
    mode = 'view-down'
    const refused = await post(app2, '/api/ucloud/assignment/submit', submitBody('s1'))
    assert.equal(refused.status, 503)
    assert.equal((await refused.json()).code, 'SUBMIT_RESULT_UNKNOWN')
    assert.equal(submitCalls, 1, '核对失败时不得再次 POST 学校')
    assert.equal((await store2.get(keyOf('user-1', 'a1'))).state, 'unknown')

    // 权威 submit-view 明确确认未提交后才释放并提交
    mode = 'ok'
    const retried = await post(app2, '/api/ucloud/assignment/submit', submitBody('s1'))
    assert.equal(retried.status, 200)
    assert.equal(submitCalls, 2)
    assert.equal((await store2.get(keyOf('user-1', 'a1'))).state, 'confirmed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-4：unknown 状态下权威 submit-view 确认已提交 → 确认意图并返回 ASSIGNMENT_ALREADY_SUBMITTED', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  await store.set(keyOf('user-1', 'a1'), {
    kind: 'submission-intent',
    userId: 'user-1',
    assignmentId: 'a1',
    state: 'unknown',
    ownerId: 'crashed-process',
    sessionId: 's1',
    fingerprint: 'x',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + DAY,
  })
  let submitCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) {
      return json({ code: 200, success: true, data: { assignmentStatus: 0, submitTime: '2026-12-15 10:00:00' } })
    }
    if (target.endsWith('/work/submit')) submitCalls += 1
    throw new Error(`unexpected ${target}`)
  })
  const response = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(response.status, 409)
  assert.equal((await response.json()).code, 'ASSIGNMENT_ALREADY_SUBMITTED')
  assert.equal(submitCalls, 0)
  assert.equal((await store.get(keyOf('user-1', 'a1'))).state, 'confirmed')
})

test('P1-4：进程崩溃遗留的 in_flight 转为 unknown，不能自动视为可提交', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  await store.set(keyOf('user-1', 'a1'), {
    kind: 'submission-intent',
    userId: 'user-1',
    assignmentId: 'a1',
    state: 'in_flight',
    ownerId: 'dead-process',
    sessionId: 's1',
    fingerprint: 'x',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now() - 60_000,
    expiresAt: Date.now() + DAY,
  })
  let submitCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) return json({ msg: 'view down' }, 502)
    if (target.endsWith('/work/submit')) submitCalls += 1
    throw new Error(`unexpected ${target}`)
  })
  const response = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(response.status, 503)
  assert.equal((await response.json()).code, 'SUBMIT_RESULT_UNKNOWN')
  assert.equal(submitCalls, 0)
  assert.equal((await store.get(keyOf('user-1', 'a1'))).state, 'unknown')
})

test('P1-4：logout 交错在 submit-view / detail 阶段 → 401 且释放占位、不发学校 POST', async (t) => {
  for (const phase of ['view', 'detail']) {
    const { app, store } = makeApp()
    await seedSession(store, 's1')
    let submitCalls = 0
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let entered
    const started = new Promise((resolve) => { entered = resolve })
    t.mock.method(globalThis, 'fetch', async (url) => {
      const target = String(url)
      if (target.includes('/work/submit-view?')) {
        if (phase === 'view') { entered(); await gate }
        return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
      }
      if (target.includes('/work/detail?')) {
        if (phase === 'detail') { entered(); await gate }
        return json({ code: 200, success: true, data: { assignmentType: 1 } })
      }
      if (target.endsWith('/work/submit')) submitCalls += 1
      return json({ code: 200, success: true, data: {} })
    })
    const pending = post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
    await started
    await post(app, '/api/ucloud/logout', { sessionId: 's1' })
    release()
    const response = await pending
    assert.equal(response.status, 401, `${phase} 阶段 logout 后应停止`)
    assert.equal(submitCalls, 0, `${phase} 阶段 logout 后不得发出学校 POST`)
    assert.equal(await store.get(keyOf('user-1', 'a1')), undefined, `${phase} 阶段占位应释放`)
  }
})

test('P1-4：logout 交错在学校 POST 阶段不把成功改成 401，意图保持 confirmed', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  await seedSession(store, 's2')
  let submitCalls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      entered()
      await gate
      return json({ code: 200, success: true, data: {} })
    }
    return json({ code: 200, success: true, data: {} })
  })
  const pending = post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  await started
  await post(app, '/api/ucloud/logout', { sessionId: 's1' })
  release()
  const response = await pending
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { submitted: true })
  assert.equal(submitCalls, 1)
  assert.equal((await store.get(keyOf('user-1', 'a1'))).state, 'confirmed')
  assert.equal(await store.get('s1'), undefined)

  const second = await post(app, '/api/ucloud/assignment/submit', submitBody('s2'))
  assert.equal(second.status, 409)
  assert.equal((await second.json()).code, 'ASSIGNMENT_ALREADY_SUBMITTED')
  assert.equal(submitCalls, 1)
})

test('P1-4：学校 POST 阶段 logout 且响应丢失 → 503 SUBMIT_RESULT_UNKNOWN，不改写 401 且意图 unknown', async (t) => {
  const { app, store } = makeApp()
  await seedSession(store, 's1')
  let submitCalls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let entered
  const started = new Promise((resolve) => { entered = resolve })
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view?')) return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    if (target.includes('/work/detail?')) return json({ code: 200, success: true, data: { assignmentType: 1 } })
    if (target.endsWith('/work/submit')) {
      submitCalls += 1
      entered()
      await gate
      throw new Error('socket closed')
    }
    return json({ code: 200, success: true, data: {} })
  })
  const pending = post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  await started
  await post(app, '/api/ucloud/logout', { sessionId: 's1' })
  release()
  const response = await pending
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.code, 'SUBMIT_RESULT_UNKNOWN')
  assert.equal(submitCalls, 1)
  assert.equal((await store.get(keyOf('user-1', 'a1'))).state, 'unknown')
})

test('P1-4：userId 缺失直接拒绝，不产生意图；学校已提交返回 ASSIGNMENT_ALREADY_SUBMITTED', async (t) => {
  const { app, store } = makeApp()
  await store.set('no-user', {
    kind: 'ucloud', username: 'u', accessToken: 'tk', expiresAt: Date.now() + DAY,
  })
  let fetchCalls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1
    return json({ code: 200, success: true, data: { assignmentStatus: 0 } })
  })
  const rejected = await post(app, '/api/ucloud/assignment/submit', submitBody('no-user'))
  assert.equal(rejected.status, 401)
  assert.match((await rejected.json()).msg, /用户信息缺失/)
  assert.equal(fetchCalls, 0)

  await seedSession(store, 's1')
  const already = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(already.status, 409)
  assert.equal((await already.json()).code, 'ASSIGNMENT_ALREADY_SUBMITTED')
  assert.equal(fetchCalls, 1)
  const again = await post(app, '/api/ucloud/assignment/submit', submitBody('s1'))
  assert.equal(again.status, 409)
  assert.equal((await again.json()).code, 'ASSIGNMENT_ALREADY_SUBMITTED')
  assert.equal(fetchCalls, 1, 'confirmed 意图直接拒绝，不再打学校')
})
