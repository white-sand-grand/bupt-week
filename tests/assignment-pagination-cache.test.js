import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import {
  ASSIGNMENT_COURSE_CACHE_TTL,
  ASSIGNMENT_SUBREQUEST_BUDGET,
  __clearCourseMappingCache,
  listAssignments,
  listAssignmentsWithCourses,
} from '../server/services/assignments.js'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const ids = (start, count) => Array.from({ length: count }, (_, i) => ({ id: String(start + i) }))

const tokenOf = (options) => {
  const headers = options?.headers
  if (!headers) return ''
  if (typeof headers.get === 'function') return headers.get('Blade-Auth') || ''
  return headers['Blade-Auth'] || ''
}

test('listAssignments：total=150 分两页拉全，不截断在 100 条', async () => {
  const pagesSeen = []
  const fetchImpl = async (url, options = {}) => {
    const body = JSON.parse(options.body)
    pagesSeen.push(body.current)
    const offset = (body.current - 1) * 100
    return json({
      code: 200, success: true,
      data: { records: ids(offset, body.current === 1 ? 100 : 50), total: 150 },
    })
  }
  const records = await listAssignments({ token: 'tk', fetchImpl })
  assert.equal(records.length, 150)
  assert.equal(records[149].id, '149')
  assert.deepEqual(pagesSeen, [1, 2])
})

test('listAssignments：total/pages 分页中途失败或数据不足时明确报错，不返回半份', async () => {
  // page 2 网络/上游失败
  const failingPage2 = async (url, options = {}) => {
    const body = JSON.parse(options.body)
    if (body.current === 1) return json({ code: 200, success: true, data: { records: ids(0, 100), total: 150 } })
    return json({ msg: 'boom' }, 502)
  }
  await assert.rejects(
    () => listAssignments({ token: 'tk', fetchImpl: failingPage2 }),
    (error) => error.status === 502 && error.stage === 'ucloud-assignments',
  )

  // total 说还有但 pages 已到，记录数不足
  const inconsistent = async (url, options = {}) => {
    const body = JSON.parse(options.body)
    return json({
      code: 200, success: true,
      data: { records: body.current === 1 ? ids(0, 100) : ids(100, 40), total: 150, pages: 2 },
    })
  }
  await assert.rejects(
    () => listAssignments({ token: 'tk', fetchImpl: inconsistent }),
    (error) => error.status === 502 && /不完整/.test(error.message),
  )
})

test('listAssignments：缺 total/pages 时满页继续、短页或空页停止；超过最大页数明确报错', async () => {
  for (const secondPageCount of [30, 0]) {
    let calls = 0
    const fetchImpl = async (url, options = {}) => {
      calls += 1
      const body = JSON.parse(options.body)
      const records = body.current === 1 ? ids(0, 100) : ids(100, secondPageCount)
      return json({ code: 200, success: true, data: { records } })
    }
    const records = await listAssignments({ token: 'tk', fetchImpl })
    assert.equal(records.length, 100 + secondPageCount)
    assert.equal(calls, 2)
  }

  // pages 声称还有 41 页，超过 40 页保护上限 → 明确报错而非静默截断
  let calls = 0
  const tooMany = async (url, options = {}) => {
    calls += 1
    const body = JSON.parse(options.body)
    return json({ code: 200, success: true, data: { records: ids(body.current, 100), pages: 41 } })
  }
  await assert.rejects(
    () => listAssignments({ token: 'tk', fetchImpl: tooMany }),
    (error) => error.status === 502 && /上限/.test(error.message),
  )
  assert.equal(calls, 40)
})

test('listAssignmentsWithCourses：全量作业与课程列表并行发起', async () => {
  __clearCourseMappingCache()
  let started = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async (url) => {
    started += 1
    if (started === 2) release()
    await gate
    return json({ code: 200, success: true, data: { records: [] } })
  }
  const work = listAssignmentsWithCourses({ token: 'tk-parallel', userId: 'u-parallel', fetchImpl })
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('请求未并行发起')), 300))
  const records = await Promise.race([work, timeout])
  assert.deepEqual(records, [])
  assert.equal(started, 2, '全量作业与课程列表应同时在途')
})

test('课程映射缓存：同用户同 token 在 TTL 内复用，过期后重新拉取', async (t) => {
  __clearCourseMappingCache()
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  let fullCalls = 0
  let courseCalls = 0
  let perCourseCalls = 0
  let courseName = '课程 A'
  const fetchImpl = async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/site/list/student/current')) {
      courseCalls += 1
      return json({
        code: 200, success: true,
        data: { records: [{ id: 'c1', siteName: courseName }] },
      })
    }
    const body = options.body ? JSON.parse(options.body) : {}
    if (body.siteId) {
      perCourseCalls += 1
      return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
    }
    fullCalls += 1
    return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
  }

  const first = await listAssignmentsWithCourses({ token: 'tk-cache', userId: 'u-cache', fetchImpl })
  assert.equal(first[0].siteName, '课程 A')
  assert.deepEqual([fullCalls, courseCalls, perCourseCalls], [1, 1, 1])

  courseName = '课程 B'
  const second = await listAssignmentsWithCourses({ token: 'tk-cache', userId: 'u-cache', fetchImpl })
  assert.equal(second[0].siteName, '课程 A', 'TTL 内复用映射缓存，不重复请求课程/逐课程')
  assert.deepEqual([fullCalls, courseCalls, perCourseCalls], [2, 1, 1])

  now += ASSIGNMENT_COURSE_CACHE_TTL + 1
  const third = await listAssignmentsWithCourses({ token: 'tk-cache', userId: 'u-cache', fetchImpl })
  assert.equal(third[0].siteName, '课程 B', '过期后重新拉取课程映射')
  assert.deepEqual([fullCalls, courseCalls, perCourseCalls], [3, 2, 2])
})

test('课程映射缓存：不同用户 / 不同会话 token 不共享', async () => {
  __clearCourseMappingCache()
  let courseCalls = 0
  const fetchImpl = async (url, options = {}) => {
    const target = String(url)
    if (target.includes('/site/list/student/current')) {
      courseCalls += 1
      const userId = new URL(target).searchParams.get('userId')
      const token = tokenOf(options)
      if (userId === 'user-a' && token === 'token-a') {
        return json({ code: 200, success: true, data: { records: [{ id: 'c1', siteName: 'A 的课' }] } })
      }
      if (userId === 'user-a' && token === 'token-b') {
        return json({ code: 200, success: true, data: { records: [{ id: 'c1', siteName: 'B 会话的课' }] } })
      }
      return json({ code: 200, success: true, data: { records: [] } })
    }
    const body = options.body ? JSON.parse(options.body) : {}
    if (body.siteId) return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
    return json({ code: 200, success: true, data: { records: [{ id: 'a1' }] } })
  }

  const a = await listAssignmentsWithCourses({ token: 'token-a', userId: 'user-a', fetchImpl })
  assert.equal(a[0].siteName, 'A 的课')

  // 不同用户：不能复用 user-a 的映射
  const b = await listAssignmentsWithCourses({ token: 'token-a', userId: 'user-b', fetchImpl })
  assert.equal(b[0].siteId, undefined, '不同用户不能共享课程映射缓存')
  assert.equal(courseCalls, 2)

  // 同用户不同会话 token：不能复用上一会话缓存
  const c = await listAssignmentsWithCourses({ token: 'token-b', userId: 'user-a', fetchImpl })
  assert.equal(c[0].siteName, 'B 会话的课', '不同会话 token 不共享缓存')
  assert.equal(courseCalls, 3)
})

test('P1-3：分页与课程预算同时触发 refresh 时，总出站子请求仍不超过 50 并留余量', async (t) => {
  __clearCourseMappingCache()
  const store = new MemorySessionStore()
  await store.set('uc', {
    kind: 'ucloud',
    userId: 'user-1',
    username: 'u',
    accessToken: 'old-at',
    refreshToken: 'old-rt',
    expiresAt: Date.now() + 7 * 86400000,
  })
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  let fetches = 0
  let tokenCalls = 0
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    fetches += 1
    const target = String(url)
    const token = tokenOf(options)
    if (target.includes('/ykt-basics/oauth/token')) {
      tokenCalls += 1
      return json({ access_token: 'fresh-at', refresh_token: 'fresh-rt' })
    }
    if (target.includes('/ykt-basics/info')) {
      return json({ code: 200, success: true, data: { id: 'user-1' } })
    }
    if (token === 'old-at') return json({ msg: 'token 过期' }, 401)
    if (target.includes('/site/list/student/current')) {
      return json({
        code: 200, success: true,
        data: { records: Array.from({ length: 30 }, (_, id) => ({ id: String(id), siteName: `课程${id}` })) },
      })
    }
    const body = JSON.parse(options.body)
    const offset = (body.current - 1) * 100
    const records = ids(offset, body.current === 1 ? 100 : 50)
    return json({ code: 200, success: true, data: { records, total: 150 } })
  })

  const response = await app.request('/api/ucloud/assignments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: 'uc' }),
  })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.data.assignments.length, 150)
  assert.equal(body.data.degraded.reason, 'subrequest-budget')
  assert.equal(tokenCalls, 1)
  assert.equal(ASSIGNMENT_SUBREQUEST_BUDGET, 40)
  assert.ok(fetches <= 50, `总子请求 ${fetches} 不应超过 Workers 免费 50`)
  assert.ok(50 - fetches >= 4, `需保留 refresh/KV/DO 余量，当前仅剩 ${50 - fetches}`)
})
