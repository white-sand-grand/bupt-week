import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'

const DAY = 86400000

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function makeApp() {
  const store = new MemorySessionStore()
  return { store, app: createBackend({ getSessionStore: () => store, allowedOrigins: [] }) }
}

function post(app, path, body) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function nearExpirySession(overrides = {}) {
  const now = Date.now()
  return {
    kind: 'ucloud', accessToken: 'tk', refreshToken: 'rt', userId: 'user-1', username: 'u',
    createdAt: now - 8 * DAY, expiresAt: now + 5 * DAY,
    ...overrides,
  }
}

test('对抗：探活卡在上游时 logout，释放后探活 401 且会话不复活', async (t) => {
  let gateNow = null
  t.mock.method(globalThis, 'fetch', async () => {
    if (gateNow) {
      gateNow.entered()
      await gateNow.gate
    }
    return json({ code: 200, success: true, data: { id: 'user-1' } })
  })

  for (const remaining of [7 * DAY, 5 * DAY]) {
    const { app, store } = makeApp()
    const now = Date.now()
    await store.set('sid', {
      kind: 'ucloud', accessToken: 'tk', refreshToken: 'rt', userId: 'user-1',
      username: 'u', realName: '张三',
      createdAt: now - 8 * DAY, expiresAt: now + remaining,
    })
    let entered
    const started = new Promise((resolve) => { entered = resolve })
    let release
    const gate = new Promise((resolve) => { release = resolve })
    gateNow = { entered, gate }

    const probe = post(app, '/api/ucloud/session', { sessionId: 'sid' })
    await started
    assert.equal((await post(app, '/api/ucloud/logout', { sessionId: 'sid' })).status, 200)
    release()
    const response = await probe
    gateNow = null

    assert.equal(response.status, 401, `剩余 ${remaining === 7 * DAY ? '充足' : '不足 6 天'}时 logout 后探活应 401`)
    assert.equal(await store.get('sid'), undefined, '登出后的会话不能被迟到探活复活')
  }
})

test('对抗：两个并发业务请求同时需要滑动续期，均成功且会话保留最新状态', async (t) => {
  const { app, store } = makeApp()
  const now = Date.now()
  await store.set('uc', nearExpirySession())

  let listCalls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    if (options.body) {
      listCalls += 1
      if (listCalls === 2) release()
      await gate
    }
    return json({ code: 200, success: true, data: { records: [] } })
  })

  const [a, b] = await Promise.all([
    post(app, '/api/ucloud/assignments', { sessionId: 'uc' }),
    post(app, '/api/ucloud/assignments', { sessionId: 'uc' }),
  ])
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
  const stored = await store.get('uc')
  assert.ok(stored, '并发续期不能把会话丢掉')
  assert.ok(Math.abs(stored.expiresAt - (now + 7 * DAY)) < 60_000, '最终会话应已滑动续期')
})

test('对抗：会话条件写存储异常返回 503，不伪装成 401', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', nearExpirySession())
  t.mock.method(globalThis, 'fetch', async () => json({ code: 200, success: true, data: { records: [] } }))
  store.setIfUnchanged = async () => { throw new Error('disk full') }

  const response = await post(app, '/api/ucloud/assignments', { sessionId: 'uc' })
  assert.equal(response.status, 503)
  assert.equal((await response.json()).success, false)
})

test('对抗：学校已接受提交后 logout，不把提交结果改写成 401', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', nearExpirySession())
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/work/submit-view')) {
      return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    }
    if (target.includes('/work/detail')) {
      return json({ code: 200, success: true, data: { assignmentType: 1 } })
    }
    if (target.includes('/work/submit')) {
      await post(app, '/api/ucloud/logout', { sessionId: 'uc' })
      return json({ code: 200, success: true, data: {} })
    }
    return json({ code: 200, success: true, data: {} })
  })

  const response = await post(app, '/api/ucloud/assignment/submit', {
    sessionId: 'uc', assignmentId: 'a1', content: '正文', attachmentIds: ['f1'],
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { submitted: true })
  assert.equal(await store.get('uc'), undefined, '登出后的会话不能复活')
})

test('对抗：附件已上传后 logout，不把上传结果改写成 401', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', nearExpirySession())
  t.mock.method(globalThis, 'fetch', async () => {
    await post(app, '/api/ucloud/logout', { sessionId: 'uc' })
    return json({ code: 200, success: true, data: { resourceId: 'file-1' } })
  })

  const form = new FormData()
  form.append('file', new Blob(['contents'], { type: 'text/plain' }), 'report.txt')
  const response = await app.request('/api/ucloud/assignment/upload', {
    method: 'POST',
    headers: { 'X-BUPT-Session-Id': 'uc' },
    body: form,
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { attachmentId: 'file-1' })
  assert.equal(await store.get('uc'), undefined, '登出后的会话不能复活')
})
