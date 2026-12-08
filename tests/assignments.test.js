import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import {
  getAssignmentDetail,
  getAssignmentSubmitView,
  listAssignments,
  listAssignmentsWithCourses,
  submitAssignment,
  uploadAssignmentAttachment,
} from '../server/services/assignments.js'

/**
 * 作业服务与路由。接口形状按 docs/api-reference.md §2.3–2.4（【实测】）mock。
 */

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

// ── 服务层 ──────────────────────────────────────────────────────────────────

test('listAssignments：POST student/list，不带 siteId，透传 records', async (t) => {
  let seen = {}
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    seen = { url: String(url), method: options.method, body: options.body, headers: options.headers }
    return json({ code: 200, success: true, data: { records: [{ id: 'a1' }, { id: 'a2' }] } })
  })

  const records = await listAssignments({ token: 'tk' })

  assert.deepEqual(records, [{ id: 'a1' }, { id: 'a2' }])
  assert.ok(seen.url.includes('/ykt-site/work/student/list'))
  assert.equal(seen.method, 'POST')
  assert.equal(JSON.parse(seen.body).siteId, undefined, '不传 siteId 才是全量')
  assert.equal(seen.headers['Blade-Auth'], 'tk')
})

test('getAssignmentDetail：参数名是单数 assignmentId，返回正文要求、说明与附件', async (t) => {
  let seenUrl = ''
  t.mock.method(globalThis, 'fetch', async (url) => {
    seenUrl = String(url)
    return json({
      code: 200,
      success: true,
      data: {
        assignmentContent: '<p>完成实验，提交<strong>实验报告</strong>。</p>',
        assignmentDescription: '报告中附上运行截图。',
        assignmentResource: [
          { resourceId: 'r1', resourceName: '实验指导书.pdf', resourceType: 'pdf' },
          { resourceId: '', resourceName: '坏的' },
          { resourceName: '没有 ID 的' },
        ],
      },
    })
  })

  const detail = await getAssignmentDetail({ token: 'tk', assignmentId: 'A-99' })

  assert.ok(seenUrl.includes('work/detail?assignmentId=A-99'), seenUrl)
  assert.equal(detail.content, '<p>完成实验，提交<strong>实验报告</strong>。</p>')
  assert.equal(detail.description, '报告中附上运行截图。')
  assert.deepEqual(detail.attachments, [
    { resourceId: 'r1', resourceName: '实验指导书.pdf', resourceType: 'pdf' },
    { resourceId: '', resourceName: '坏的', resourceType: '' },
  ].filter((item) => item.resourceId))
  assert.equal(detail.attachments.length, 1, '空 resourceId 应被过滤')
  assert.equal(detail.uploadUserId, '')
})

test('getAssignmentSubmitView：按作业 ID 读取学校提交记录', async (t) => {
  let seen = {}
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    seen = { url: String(url), method: options.method, headers: options.headers }
    return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
  })

  const view = await getAssignmentSubmitView({ token: 'tk', assignmentId: 'a 1' })
  assert.match(seen.url, /work\/submit-view\?assignmentId=a\+1/)
  assert.equal(seen.method, undefined)
  assert.equal(seen.headers['Blade-Auth'], 'tk')
  assert.deepEqual(view, { assignmentStatus: 99 })
})

test('submitAssignment：服务端从学校详情补齐归属字段并提交附件 ID', async (t) => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (String(url).includes('/work/detail?')) {
      return json({ code: 200, success: true, data: { assignmentType: '2', commitId: 17, groupId: null } })
    }
    return json({ code: 200, success: true, data: {} })
  })

  await submitAssignment({
    token: 'tk', userId: 'user-1', assignmentId: 'a1', content: '报告正文', attachmentIds: ['file-1'],
  })

  assert.equal(calls.length, 3, '先防重读取状态，再读取作业详情，最后提交')
  assert.match(calls[0].url, /work\/submit-view\?assignmentId=a1/)
  assert.match(calls[1].url, /work\/detail\?assignmentId=a1/)
  assert.match(calls[2].url, /work\/submit$/)
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    attachmentIds: ['file-1'],
    assignmentContent: '报告正文',
    assignmentId: 'a1',
    assignmentType: 2,
    commitId: '17',
    groupId: '',
    userId: 'user-1',
  })
})

test('submitAssignment：学校已记录时返回 409，不再次发送提交请求', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    return json({ code: 200, success: true, data: { assignmentStatus: 0 } })
  })

  await assert.rejects(
    () => submitAssignment({ token: 'tk', userId: 'u1', assignmentId: 'a1' }),
    (error) => error.status === 409 && /已记录/.test(error.message),
  )
  assert.equal(calls, 1, '防重命中后不得读取详情或调用提交端点')
})

test('uploadAssignmentAttachment：固定上传地址、服务端令牌与流式 multipart 头', async () => {
  const form = new FormData()
  form.append('file', new Blob(['hello'], { type: 'text/plain' }), 'report.txt')
  form.append('userId', 'user-1')
  form.append('userld', 'user-1')
  form.append('bizType', '3')
  const request = new Request('https://app.example/api/ucloud/assignment/upload', {
    method: 'POST',
    headers: { 'X-BUPT-Session-Id': 'private-session', Origin: 'https://app.example' },
    body: form,
  })
  let seen = {}
  const attachmentId = await uploadAssignmentAttachment({
    token: 'private-token',
    request,
    fetchImpl: async (url, options) => {
      seen = { url: String(url), options }
      const body = await new Request(String(url), options).formData()
      assert.equal(body.get('file').name, 'report.txt')
      assert.equal(body.get('userId'), 'user-1')
      assert.equal(body.get('bizType'), '3')
      return json({ code: 200, success: true, data: { id: 'resource-1' } })
    },
  })

  assert.equal(attachmentId, 'resource-1')
  assert.equal(seen.url, 'https://apiucloud.bupt.edu.cn/blade-source/resource/upload/biz')
  assert.equal(seen.options.method, 'POST')
  assert.match(seen.options.headers.get('content-type'), /^multipart\/form-data; boundary=/)
  assert.equal(seen.options.headers.get('Blade-Auth'), 'private-token')
  assert.equal(seen.options.headers.get('Authorization'), 'Basic c3dvcmQ6c3dvcmRfc2VjcmV0')
  assert.equal(seen.options.headers.get('Tenant-Id'), '000000')
  assert.equal(seen.options.headers.get('X-BUPT-Session-Id'), null)
  assert.equal(seen.options.duplex, 'half')
})

test('getAssignmentDetail：兼容 MYUCLOUD 的说明别名、结构化正文与空要求', async (t) => {
  const cases = [
    [{ assignmentContent: { className: '教学班', task: '完成第 3 题' }, description: '独立完成' },
      { content: '{\n  "className": "教学班",\n  "task": "完成第 3 题"\n}', description: '独立完成', attachments: [], uploadUserId: '' }],
    [{ content: '教材 P30 第 1—5 题' }, { content: '', description: '教材 P30 第 1—5 题', attachments: [], uploadUserId: '' }],
    [{ assignmentContent: null, assignmentDescription: null }, { content: '', description: '', attachments: [], uploadUserId: '' }],
  ]
  for (const [data, expected] of cases) {
    t.mock.method(globalThis, 'fetch', async () => json({ code: 200, success: true, data }))
    assert.deepEqual(await getAssignmentDetail({ token: 'tk', assignmentId: 'a1' }), expected)
  }
})

test('上游 401 映射为会话过期，而不是 502', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => json({ msg: 'token 过期' }, 401))
  await assert.rejects(
    () => listAssignments({ token: 'expired' }),
    (error) => error.status === 401 && error.stage === 'ucloud-auth',
  )
})

// ── 课程名映射（列表接口实测不带 siteId/siteName，见 docs/api-reference §2.3）──

/** 按 URL 特征分流的作业上游 mock：全量列表 / 课程列表 / 按课程列表。 */
function mockCourseUpstream({ coursesFail = false, oneCourseFails = false } = {}) {
  return async (url, options = {}) => {
    const target = String(url)
    const body = options.body ? JSON.parse(options.body) : {}
    if (target.includes('/work/student/list')) {
      if (!body.siteId) {
        return json({ code: 200, success: true, data: { records: [{ id: 'a1' }, { id: 'a2' }, { id: 'a3' }] } })
      }
      if (body.siteId === 'c1' && oneCourseFails) return json({ msg: 'boom' }, 500)
      const byCourse = {
        c1: [{ id: 'a1' }, { id: 'a9' }],
        c2: [{ id: 'a2' }],
      }
      return json({ code: 200, success: true, data: { records: byCourse[body.siteId] || [] } })
    }
    if (target.includes('/site/list/student')) {
      if (coursesFail) return json({ msg: 'course list boom' }, 500)
      return json({
        code: 200,
        success: true,
        data: { records: [{ id: 'c1', siteName: '设计思维' }, { id: 'c2', name: '数据结构' }] },
      })
    }
    return json({ code: 200, success: true, data: {} })
  }
}

test('listAssignmentsWithCourses：按课程回填 siteId/siteName，全量记录保底', async (t) => {
  t.mock.method(globalThis, 'fetch', mockCourseUpstream())

  const records = await listAssignmentsWithCourses({ token: 'tk', userId: 'u1' })

  const byId = new Map(records.map((record) => [String(record.id), record]))
  assert.equal(byId.get('a1').siteId, 'c1')
  assert.equal(byId.get('a1').siteName, '设计思维')
  assert.equal(byId.get('a2').siteId, 'c2')
  assert.equal(byId.get('a2').siteName, '数据结构')
  // a3 不属于任何当前课程：保留全量记录，课程信息留空（退化为未知课程）
  assert.equal(byId.get('a3').siteId, undefined)
  // a9 只在按课程列表里出现，不混进全量结果
  assert.equal(byId.has('a9'), false)
})

test('listAssignmentsWithCourses：课程列表失败时退化为无课程名，不整体失败', async (t) => {
  t.mock.method(globalThis, 'fetch', mockCourseUpstream({ coursesFail: true }))

  const records = await listAssignmentsWithCourses({ token: 'tk', userId: 'u1' })

  assert.equal(records.length, 3)
  assert.equal(records[0].siteId, undefined)
})

test('listAssignmentsWithCourses：单课程失败只丢那一门的名字', async (t) => {
  t.mock.method(globalThis, 'fetch', mockCourseUpstream({ oneCourseFails: true }))

  const records = await listAssignmentsWithCourses({ token: 'tk', userId: 'u1' })

  const byId = new Map(records.map((record) => [String(record.id), record]))
  assert.equal(byId.get('a2').siteName, '数据结构')
  assert.equal(byId.get('a1').siteId, undefined, 'c1 失败，a1 拿不到课程名')
})

// ── 路由 ────────────────────────────────────────────────────────────────────

test('POST /api/ucloud/assignments：返回全量列表', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', { kind: 'ucloud', accessToken: 'tk', expiresAt: Date.now() + 86400000 })
  t.mock.method(globalThis, 'fetch', async () =>
    json({ code: 200, success: true, data: { records: [{ id: 'a1', assignmentTitle: '第一次作业' }] } }),
  )

  const response = await post(app, '/api/ucloud/assignments', { sessionId: 'uc' })
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.equal(body.data.assignments[0].assignmentTitle, '第一次作业')
})

test('POST /api/ucloud/assignments：教务会话/无会话都返回 401', async () => {
  const { app, store } = makeApp()
  await store.set('jw', { kind: 'jwgl', cookies: 'x', expiresAt: Date.now() + 86400000 })

  assert.equal((await post(app, '/api/ucloud/assignments', { sessionId: 'jw' })).status, 401)
  assert.equal((await post(app, '/api/ucloud/assignments', { sessionId: 'nope' })).status, 401)
})

test('POST /api/ucloud/assignment/detail：缺 assignmentId 报 400', async () => {
  const { app, store } = makeApp()
  await store.set('uc', { kind: 'ucloud', accessToken: 'tk', expiresAt: Date.now() + 86400000 })
  assert.equal((await post(app, '/api/ucloud/assignment/detail', { sessionId: 'uc' })).status, 400)
})

test('POST /api/ucloud/assignment/detail：登录后可读取要求与上传身份，无云邮会话不可读取', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', { kind: 'ucloud', accessToken: 'tk', userId: 'user-1', expiresAt: Date.now() + 86400000 })
  await store.set('jw', { kind: 'jwgl', cookies: 'x', expiresAt: Date.now() + 86400000 })
  t.mock.method(globalThis, 'fetch', async () => json({
    code: 200, success: true,
    data: { assignmentContent: '<p>完成实验报告</p>', assignmentDescription: '附上源代码' },
  }))
  const response = await post(app, '/api/ucloud/assignment/detail', { sessionId: 'uc', assignmentId: 'a1' })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, {
    content: '<p>完成实验报告</p>', description: '附上源代码', attachments: [], uploadUserId: 'user-1',
  })
  for (const sessionId of ['jw', 'missing']) {
    assert.equal((await post(app, '/api/ucloud/assignment/detail', { sessionId, assignmentId: 'a1' })).status, 401)
  }
})

test('提交接口：用当前云邮会话调用状态读取与提交，不接受教务会话', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', { kind: 'ucloud', accessToken: 'tk', userId: 'user-1', expiresAt: Date.now() + 86400000 })
  await store.set('jw', { kind: 'jwgl', cookies: 'x', expiresAt: Date.now() + 86400000 })
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    calls.push({ url: String(url), options })
    if (String(url).includes('/work/detail?')) {
      return json({ code: 200, success: true, data: { assignmentType: 1, commitId: 'c1', groupId: 'g1' } })
    }
    if (String(url).includes('/work/submit-view?')) {
      return json({ code: 200, success: true, data: { assignmentStatus: 99 } })
    }
    return json({ code: 200, success: true, data: {} })
  })

  const viewResponse = await post(app, '/api/ucloud/assignment/submit-view', { sessionId: 'uc', assignmentId: 'a1' })
  assert.equal(viewResponse.status, 200)
  assert.deepEqual((await viewResponse.json()).data.submitView, { assignmentStatus: 99 })
  const submitResponse = await post(app, '/api/ucloud/assignment/submit', {
    sessionId: 'uc', assignmentId: 'a1', content: '正文', attachmentIds: ['f1'],
  })
  assert.equal(submitResponse.status, 200)
  assert.deepEqual((await submitResponse.json()).data, { submitted: true })
  assert.equal(calls.length, 4, '前端状态读取 + 服务端防重 + 提交前详情 + 提交请求')
  assert.equal(JSON.parse(calls[3].options.body).userId, 'user-1')
  assert.equal((await post(app, '/api/ucloud/assignment/submit', {
    sessionId: 'jw', assignmentId: 'a1', content: '', attachmentIds: [],
  })).status, 401)
})

test('附件上传路由：sessionId 不入 URL，原样流式代理并剥除自定义会话头', async (t) => {
  const { app, store } = makeApp()
  await store.set('uc', { kind: 'ucloud', accessToken: 'tk', expiresAt: Date.now() + 86400000 })
  const form = new FormData()
  form.append('file', new Blob(['contents'], { type: 'text/plain' }), 'report.txt')
  form.append('userId', 'user-1')
  form.append('userld', 'user-1')
  form.append('bizType', '3')
  let seen = {}
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    seen = { url: String(url), options }
    return json({ code: 200, success: true, data: { resourceId: 'file-1' } })
  })

  const response = await app.request('/api/ucloud/assignment/upload', {
    method: 'POST',
    headers: { 'X-BUPT-Session-Id': 'uc' },
    body: form,
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { attachmentId: 'file-1' })
  assert.equal(seen.url, 'https://apiucloud.bupt.edu.cn/blade-source/resource/upload/biz')
  assert.equal(seen.options.headers.get('Blade-Auth'), 'tk')
  assert.equal(seen.options.headers.get('X-BUPT-Session-Id'), null)
  assert.equal((await new Request(seen.url, seen.options).formData()).get('file').name, 'report.txt')
  assert.equal((await app.request('/api/ucloud/assignment/upload', {
    method: 'POST', headers: { 'X-BUPT-Session-Id': 'missing', 'Content-Type': 'multipart/form-data; boundary=x' }, body: '--x--',
  })).status, 401)
})

test('POST /api/ucloud/assignments：拉取成功即滑动续期（正常使用不掉线）', async (t) => {
  const { app, store } = makeApp()
  const now = Date.now()
  await store.set('uc', {
    kind: 'ucloud', accessToken: 'tk',
    createdAt: now - 8 * 86400000, expiresAt: now + 5 * 86400000,
  })
  t.mock.method(globalThis, 'fetch', mockCourseUpstream())

  const response = await post(app, '/api/ucloud/assignments', { sessionId: 'uc' })
  assert.equal(response.status, 200)
  const stored = await store.get('uc')
  assert.ok(Math.abs(stored.expiresAt - (now + 7 * 86400000)) < 60_000, '作业拉取成功应把会话滑到 7 天后')
})

// ── 2026-12-04 fetchImpl 注入路径回归 ────────────────────────────────────────

test('listAssignments：自定义 fetchImpl 实际被调用（注入路径有效）', async () => {
  // requestJson 若始终走 globalThis.fetch，这里传的 fetchImpl 被忽略，
  // 全局 fetch 在没有 mock 的情况下会抛网络错误而不是走到 assert.ok
  let customCalled = false
  const customFetch = async () => {
    customCalled = true
    return new Response(JSON.stringify({ code: 200, success: true, data: { records: [] } }),
      { headers: { 'Content-Type': 'application/json' } })
  }
  const records = await listAssignments({ token: 'tk', fetchImpl: customFetch })
  assert.ok(customCalled, 'fetchImpl 参数应被实际调用，不是全局 fetch')
  assert.deepEqual(records, [])
})

test('getAssignmentDetail：自定义 fetchImpl 实际被调用', async () => {
  let customCalled = false
  const customFetch = async () => {
    customCalled = true
    return new Response(JSON.stringify({
      code: 200, success: true,
      data: { assignmentContent: 'x', assignmentResource: [] },
    }), { headers: { 'Content-Type': 'application/json' } })
  }
  const detail = await getAssignmentDetail({ token: 'tk', assignmentId: 'a1', fetchImpl: customFetch })
  assert.ok(customCalled, 'fetchImpl 参数应被实际调用')
  assert.equal(detail.content, 'x')
})
