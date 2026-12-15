import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'

const TTL = 7 * 86400000

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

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

function tokenOf(options) {
  const headers = options?.headers
  if (!headers) return ''
  if (typeof headers.get === 'function') return headers.get('Blade-Auth') || ''
  return headers['Blade-Auth'] || ''
}

function seedSession(overrides = {}) {
  const now = Date.now()
  return {
    kind: 'ucloud',
    username: 'user-1',
    realName: '张三',
    userId: 'user-1',
    accessToken: 'old-at',
    refreshToken: 'old-rt',
    createdAt: now,
    expiresAt: now + TTL,
    ...overrides,
  }
}

test('并发 5 次探活只触发一次 refresh、一次条件持久化和一次确认接口', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())

  let tokenCalls = 0
  let oldInfoCalls = 0
  let confirmCalls = 0
  let persistCalls = 0
  const realSetIfUnchanged = store.setIfUnchanged.bind(store)
  store.setIfUnchanged = (...args) => {
    persistCalls += 1
    return realSetIfUnchanged(...args)
  }

  let releaseRefresh
  const refreshGate = new Promise((resolve) => { releaseRefresh = resolve })
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      await refreshGate
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt', expires_in: 7199 })
    }
    if (target.includes('/ykt-basics/info')) {
      const token = tokenOf(options)
      if (token === 'fresh-at') {
        confirmCalls += 1
        return json({ code: 200, success: true, data: { id: 'user-1' } })
      }
      oldInfoCalls += 1
      if (oldInfoCalls === 5) releaseRefresh()
      return json({ msg: 'token 过期' }, 401)
    }
    throw new Error(`unexpected ${target}`)
  })

  const responses = await Promise.all(
    Array.from({ length: 5 }, () => post(app, '/api/ucloud/session', { sessionId: 'sid' })),
  )
  for (const response of responses) assert.equal(response.status, 200)
  assert.equal(tokenCalls, 1, '只调用一次 refresh')
  assert.equal(persistCalls, 1, '只做一次条件持久化')
  assert.equal(confirmCalls, 1, '只调用一次新 token 确认接口')
  assert.equal(oldInfoCalls, 5, '每个探活自有一次初始探测')

  const stored = await store.get('sid')
  assert.equal(stored.accessToken, 'fresh-at')
  assert.equal(stored.refreshToken, 'fresh-rt')
})

test('refresh 瞬态失败：并发探活都返回 502 保留会话，失败后 single-flight 清理可重试', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())

  let mode = 'fail'
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      return mode === 'fail'
        ? json({ msg: 'upstream down' }, 502)
        : json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return tokenOf(options) === 'fresh-at'
        ? json({ code: 200, success: true, data: { id: 'user-1' } })
        : json({ msg: 'token 过期' }, 401)
    }
    throw new Error(`unexpected ${target}`)
  })

  const responses = await Promise.all(
    Array.from({ length: 5 }, () => post(app, '/api/ucloud/session', { sessionId: 'sid' })),
  )
  for (const response of responses) assert.equal(response.status, 502)
  const kept = await store.get('sid')
  assert.ok(kept, '瞬态失败不能删除会话')
  assert.equal(kept.refreshToken, 'old-rt')

  mode = 'ok'
  const retry = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(retry.status, 200, '失败后在途 Promise 已从 Map 清理，可以重新刷新')
  assert.equal((await store.get('sid')).accessToken, 'fresh-at')
})

test('refresh 明确 invalid_grant：返回 401 并撤销会话', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      return json({ error: 'invalid_grant', error_description: 'refresh token expired' }, 400)
    }
    if (target.includes('/ykt-basics/info')) return json({ msg: 'token 过期' }, 401)
    throw new Error(`unexpected ${target}`)
  })

  const response = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(response.status, 401)
  assert.equal((await response.json()).stage, 'ucloud-auth')
  assert.equal(await store.get('sid'), undefined)
  assert.equal(store.map.get('sid')?.kind, 'revoked', '失效会话应被墓碑撤销')
})

test('refresh 400 invalid_request：探活返回 502、会话保留，不按状态码或文案猜 401', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      return json({ error: 'invalid_request', error_description: 'refresh 过期 consumed' }, 400)
    }
    if (target.includes('/ykt-basics/info')) return json({ msg: 'token 过期' }, 401)
    throw new Error(`unexpected ${target}`)
  })

  const response = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(response.status, 502)
  assert.ok(await store.get('sid'), '非认证拒绝不能清会话')
})

test('refresh 网络异常：探活返回 502 且会话保留', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ETIMEDOUT' } })
    }
    if (target.includes('/ykt-basics/info')) return json({ msg: 'token 过期' }, 401)
    throw new Error(`unexpected ${target}`)
  })

  const response = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(response.status, 502)
  const kept = await store.get('sid')
  assert.ok(kept)
  assert.equal(kept.refreshToken, 'old-rt')
})

test('refresh 成功但确认接口 502：新 refresh token 已持久化且会话保留', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return tokenOf(options) === 'fresh-at'
        ? json({ msg: 'bad gateway' }, 502)
        : json({ msg: 'token 过期' }, 401)
    }
    throw new Error(`unexpected ${target}`)
  })

  const response = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(response.status, 502)
  const stored = await store.get('sid')
  assert.ok(stored, '确认失败不能删会话')
  assert.equal(stored.accessToken, 'fresh-at')
  assert.equal(stored.refreshToken, 'fresh-rt', '确认失败不能丢掉已轮换的新 refresh token')
})

test('refresh 持久化失败返回 503 oauth-refresh-persist，不重试旧 refresh token，恢复后补写', async (t) => {
  const { app, store } = makeApp()
  await store.set('sid', seedSession())

  let tokenCalls = 0
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return tokenOf(options) === 'fresh-at'
        ? json({ code: 200, success: true, data: { id: 'user-1' } })
        : json({ msg: 'token 过期' }, 401)
    }
    throw new Error(`unexpected ${target}`)
  })

  const realSetIfUnchanged = store.setIfUnchanged.bind(store)
  let failures = 1
  store.setIfUnchanged = (...args) => {
    if (failures > 0) {
      failures -= 1
      return Promise.reject(new Error('disk full'))
    }
    return realSetIfUnchanged(...args)
  }

  const first = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(first.status, 503)
  assert.equal((await first.json()).stage, 'oauth-refresh-persist')
  assert.equal(tokenCalls, 1)
  assert.equal((await store.get('sid')).refreshToken, 'old-rt')

  failures = 0
  const second = await post(app, '/api/ucloud/session', { sessionId: 'sid' })
  assert.equal(second.status, 200)
  assert.equal(tokenCalls, 1, '补写新 token 不能再次调用 refresh 接口')
  const stored = await store.get('sid')
  assert.equal(stored.accessToken, 'fresh-at')
  assert.equal(stored.refreshToken, 'fresh-rt')
})

const WHITELIST_CASES = [
  {
    name: '/api/ucloud/assignments',
    path: '/api/ucloud/assignments',
    body: { sessionId: 'uc' },
    respond: (target) => json({ code: 200, success: true, data: { records: [] } }),
  },
  {
    name: '/api/ucloud/courses',
    path: '/api/ucloud/courses',
    body: { sessionId: 'uc' },
    respond: () => json({ code: 200, success: true, data: { records: [{ id: 'c1', siteName: '课' }] } }),
  },
  {
    name: '/api/ucloud/courseware',
    path: '/api/ucloud/courseware',
    body: { sessionId: 'uc', siteId: 'c1' },
    respond: () => json({ code: 200, success: true, data: [] }),
  },
  {
    name: '/api/ucloud/assignment/detail',
    path: '/api/ucloud/assignment/detail',
    body: { sessionId: 'uc', assignmentId: 'a1' },
    respond: () => json({ code: 200, success: true, data: { assignmentContent: '<p>正文</p>' } }),
  },
  {
    name: '/api/ucloud/assignment/submit-view',
    path: '/api/ucloud/assignment/submit-view',
    body: { sessionId: 'uc', assignmentId: 'a1' },
    respond: () => json({ code: 200, success: true, data: { assignmentStatus: 99 } }),
  },
  {
    name: '/api/ucloud/resource/download',
    path: '/api/ucloud/resource/download',
    body: { sessionId: 'uc', resourceId: 'r1' },
    respond: () => json({ code: 200, success: true, data: { previewUrl: 'https://fileucloud.bupt.edu.cn/x.pdf' } }),
  },
]

for (const item of WHITELIST_CASES) {
  test(`业务 401 重试白名单：${item.name} 刷新后只重试一次并使用新 token`, async (t) => {
    const { app, store } = makeApp()
    await store.set('uc', seedSession())

    let tokenCalls = 0
    let oldCalls = 0
    let freshCalls = 0
    t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
      const target = String(url)
      if (target.includes('/ykt-basics/oauth/token')) {
        tokenCalls += 1
        return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
      }
      if (target.includes('/ykt-basics/info')) {
        return tokenOf(options) === 'fresh-at'
          ? json({ code: 200, success: true, data: { id: 'user-1' } })
          : json({ msg: 'token 过期' }, 401)
      }
      if (tokenOf(options) === 'old-at') {
        oldCalls += 1
        return json({ msg: 'token 过期' }, 401)
      }
      freshCalls += 1
      return item.respond(target)
    })

    const response = await post(app, item.path, item.body)
    assert.equal(response.status, 200)
    assert.equal(tokenCalls, 1)
    // 作业列表首次会并行发出全量与课程列表两个请求，二者都带旧 token。
    assert.ok(oldCalls >= 1 && oldCalls <= 2)
    assert.ok(freshCalls >= 1, '重试必须带新 token 发出')
    assert.equal((await store.get('uc')).accessToken, 'fresh-at')
  })
}

test('作业列表回填课程时 401 也会刷新后整体重试一次', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', seedSession())

  let tokenCalls = 0
  let oldFullList = 0
  let oldCourses = 0
  let fresh = 0
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return json({ code: 200, success: true, data: { id: 'user-1' } })
    }
    if (target.includes('/work/student/list')) {
      if (tokenOf(options) === 'old-at') {
        oldFullList += 1
        return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
      }
      fresh += 1
      return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
    }
    if (target.includes('/site/list/student/current')) {
      if (tokenOf(options) === 'old-at') {
        oldCourses += 1
        return json({ msg: 'token 过期' }, 401)
      }
      fresh += 1
      return json({ code: 200, success: true, data: { records: [] } })
    }
    throw new Error(`unexpected ${target}`)
  })

  const response = await post(app, '/api/ucloud/assignments', { sessionId: 'uc' })
  assert.equal(response.status, 200)
  assert.equal(tokenCalls, 1)
  assert.equal(oldFullList, 1)
  assert.equal(oldCourses, 1)
  assert.ok(fresh >= 2, '刷新后应重新拉全量列表与课程列表')
})

test('白名单路由重试仍 401 时不再刷新第二次', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', seedSession())

  let tokenCalls = 0
  let businessCalls = 0
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return json({ code: 200, success: true, data: { id: 'user-1' } })
    }
    businessCalls += 1
    return json({ msg: 'still unauthorized' }, 401)
  })

  const response = await post(app, '/api/ucloud/courses', { sessionId: 'uc' })
  assert.equal(response.status, 401)
  assert.equal(tokenCalls, 1, '最多刷新一次')
  assert.equal(businessCalls, 2, '最多重试一次')
})

test('上传与提交禁止自动重放：401 不触发刷新、不重发请求', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', seedSession())

  let tokenCalls = 0
  let businessCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    businessCalls += 1
    return json({ msg: 'token 过期' }, 401)
  })

  const form = new FormData()
  form.append('file', new Blob(['contents'], { type: 'text/plain' }), 'report.txt')
  const upload = await app.request('/api/ucloud/assignment/upload', {
    method: 'POST',
    headers: { 'X-BUPT-Session-Id': 'uc' },
    body: form,
  })
  assert.equal(upload.status, 401)
  assert.equal(tokenCalls, 0, '上传 401 不得自动刷新重放')
  assert.equal(businessCalls, 1)

  const submit = await post(app, '/api/ucloud/assignment/submit', {
    sessionId: 'uc', assignmentId: 'a1', content: '正文', attachmentIds: [],
  })
  assert.equal(submit.status, 401)
  assert.equal(tokenCalls, 0, '提交 401 不得自动刷新重放')
  assert.equal(businessCalls, 2, '提交只在 submit-view 处请求一次即停止')
})

test('上传响应丢失不自动重发', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', seedSession())

  let tokenCalls = 0
  let uploadCalls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    const target = String(url)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    uploadCalls += 1
    throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })
  })

  const form = new FormData()
  form.append('file', new Blob(['contents'], { type: 'text/plain' }), 'report.txt')
  const response = await app.request('/api/ucloud/assignment/upload', {
    method: 'POST',
    headers: { 'X-BUPT-Session-Id': 'uc' },
    body: form,
  })
  assert.equal(response.status, 502)
  assert.equal(tokenCalls, 0)
  assert.equal(uploadCalls, 1, '响应丢失不得自动重发')
})
