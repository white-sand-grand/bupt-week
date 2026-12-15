import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import {
  __clearGithubCache,
  __resetGithubBudget,
  getGithubFile,
  getGithubRepository,
  listGithubContents,
} from '../server/services/github.js'

const HOUR = 3600_000
const SHA = 'a'.repeat(40)
const json = (data, status = 200) => Response.json(data, { status })

function reset() {
  __resetGithubBudget()
  __clearGithubCache()
}

test('GitHub 小时预算：50/51 边界与整点重置，429 带 Retry-After', async (t) => {
  reset()
  let now = 10 * HOUR - 1000
  t.mock.method(Date, 'now', () => now)
  let calls = 0
  const fetchImpl = async () => {
    calls += 1
    return json([{ name: 'a', path: 'a', type: 'file', size: 1 }])
  }
  for (let i = 0; i < 50; i += 1) {
    const data = await listGithubContents({ owner: 'o', repo: 'r', ref: 'main', path: `p-${i}` }, { fetchImpl })
    assert.equal(data.entries.length, 1)
  }
  assert.equal(calls, 50)
  await assert.rejects(
    () => listGithubContents({ owner: 'o', repo: 'r', ref: 'main', path: 'p-50' }, { fetchImpl }),
    (error) => {
      assert.equal(error.status, 429)
      assert.match(error.message, /额度/)
      assert.ok(error.body.retryAfter >= 1)
      return true
    },
  )
  assert.equal(calls, 50, '预算耗尽必须在出站前拦截')
  now = 10 * HOUR
  const after = await listGithubContents({ owner: 'o', repo: 'r', ref: 'main', path: 'p-51' }, { fetchImpl })
  assert.equal(after.entries.length, 1)
  assert.equal(calls, 51, '整点后重新给 50 次额度')
})

test('GitHub 缓存：命中与参数校验失败不扣额；key 区分 owner/repo/ref/path', async () => {
  reset()
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    const parsed = new URL(url)
    if (parsed.pathname.includes('/contents/')) {
      const parts = parsed.pathname.split('/')
      const owner = parts[2]
      const repo = parts[3]
      const path = decodeURIComponent(parts.slice(5).join('/'))
      const ref = parsed.searchParams.get('ref')
      return json([{ name: `${owner}|${repo}|${ref}|${path}`, path, type: 'file', size: 1 }])
    }
    const parts = parsed.pathname.split('/')
    return json({ private: false, owner: { login: parts[2] }, name: parts[3], default_branch: 'main' })
  }
  const query = { owner: 'o', repo: 'r', ref: 'main', path: '' }
  const first = await listGithubContents(query, { fetchImpl })
  assert.equal(first.entries[0].name, 'o|r|main|')
  for (let i = 0; i < 60; i += 1) {
    const again = await listGithubContents(query, { fetchImpl })
    assert.equal(again.entries[0].name, 'o|r|main|')
  }
  assert.equal(calls, 1, '缓存命中 60 次都不扣额也不出站')
  for (let i = 0; i < 60; i += 1) {
    await assert.rejects(
      () => listGithubContents({ owner: '..', repo: 'r', ref: 'main', path: '' }, { fetchImpl }),
      (error) => error.status === 400,
    )
  }
  assert.equal(calls, 1, '参数校验失败不扣额也不出站')

  const sub = await listGithubContents({ ...query, path: 'sub' }, { fetchImpl })
  assert.equal(sub.entries[0].name, 'o|r|main|sub')
  const dev = await listGithubContents({ ...query, ref: 'dev' }, { fetchImpl })
  assert.equal(dev.entries[0].name, 'o|r|dev|')
  const otherRepo = await listGithubContents({ ...query, repo: 'r2' }, { fetchImpl })
  assert.equal(otherRepo.entries[0].name, 'o|r2|main|')
  assert.equal(calls, 4, 'path/ref/repo 任一不同都不能复用缓存')

  const repo1 = await getGithubRepository('https://github.com/Teacher/Homework', { fetchImpl })
  const repo2 = await getGithubRepository('https://github.com/teacher/homework.git', { fetchImpl })
  assert.deepEqual(repo1, repo2)
  assert.equal(calls, 5, '仓库元数据缓存命中不扣额')
})

test('GitHub 下载：contents + blob 各扣 1 次；contents 缓存后只扣 blob；并发不超发', async (t) => {
  reset()
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    const parsed = new URL(url)
    if (parsed.pathname.includes('/git/blobs/')) {
      return new Response('%PDF', { headers: { 'content-length': '4' } })
    }
    if (parsed.pathname.endsWith('/contents/a.pdf')) {
      return json({ name: 'a.pdf', path: 'a.pdf', type: 'file', sha: SHA, size: 4 })
    }
    return json([])
  }
  const query = { owner: 'o', repo: 'r', ref: 'main', path: 'a.pdf' }
  const first = await getGithubFile(query, { fetchImpl })
  assert.equal(await first.response.text(), '%PDF')
  assert.equal(calls, 2, '首次下载 contents + blob 两次出站扣 2 次')
  const second = await getGithubFile(query, { fetchImpl })
  assert.equal(await second.response.text(), '%PDF')
  assert.equal(calls, 3, 'contents 缓存命中，只再出站 blob 一次')

  // 已用 3 次，剩余 47；47 个新路径应成功，第 48 个才 429
  for (let i = 0; i < 47; i += 1) {
    await listGithubContents({ ...query, path: `l-${i}` }, { fetchImpl })
  }
  await assert.rejects(
    () => listGithubContents({ ...query, path: 'l-47' }, { fetchImpl }),
    (error) => error.status === 429,
  )
  assert.equal(calls, 50)

  // 并发 20 个下载（不同路径，每个 2 次 = 40 次）不超发
  reset()
  calls = 0
  const concurrentFetch = async (url) => {
    calls += 1
    const parsed = new URL(url)
    if (parsed.pathname.includes('/git/blobs/')) return new Response('%PDF')
    const path = decodeURIComponent(parsed.pathname.split('/contents/')[1].split('/').slice(0, -1).join('/'))
    return json({ name: 'f.pdf', path, type: 'file', sha: SHA, size: 4 })
  }
  const downloads = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      getGithubFile({ owner: 'o', repo: 'r', ref: 'main', path: `d-${i}/f.pdf` }, { fetchImpl: concurrentFetch })
        .then(async (result) => ({ result, text: await result.response.text() })),
    ),
  )
  assert.equal(downloads.length, 20)
  assert.equal(calls, 40, '20 个下载只发出 40 次出站请求')
  for (let i = 0; i < 5; i += 1) {
    const result = await getGithubFile({ owner: 'o', repo: 'r', ref: 'main', path: `e-${i}/f.pdf` }, { fetchImpl: concurrentFetch })
    await result.response.text()
  }
  await assert.rejects(
    () => getGithubFile({ owner: 'o', repo: 'r', ref: 'main', path: 'e-5/f.pdf' }, { fetchImpl: concurrentFetch }),
    (error) => error.status === 429,
  )
  assert.equal(calls, 50, '预算 50 硬上限不被并发突破')
})

test('GitHub 429：预算与上游限流响应都带 Retry-After；每 IP 第二层限流仍生效', async (t) => {
  reset()
  const app = createBackend()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls += 1
    const parts = new URL(url).pathname.split('/')
    return json({ private: false, owner: { login: parts[2] }, name: parts[3], default_branch: 'main' })
  })
  for (let i = 0; i < 50; i += 1) {
    const response = await app.request('/api/sources/github', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': `1.1.1.${i}` },
      body: JSON.stringify({ url: `https://github.com/o${i}/r${i}` }),
    })
    assert.equal(response.status, 200, `第 ${i + 1} 次应正常`)
  }
  const blocked = await app.request('/api/sources/github', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '2.2.2.2' },
    body: JSON.stringify({ url: 'https://github.com/o50/r50' }),
  })
  assert.equal(blocked.status, 429)
  assert.match(blocked.headers.get('Retry-After') || '', /^[1-9]\d*$/)
  assert.match((await blocked.json()).msg, /额度/)
  assert.equal(calls, 50, '不同客户端 IP 共享同一小时预算')

  // 同一 IP 继续请求，触发每 IP 60/分钟的第二层限流
  const sameIp = { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9' }
  for (let i = 0; i < 60; i += 1) {
    await app.request('/api/sources/github', {
      method: 'POST',
      headers: sameIp,
      body: JSON.stringify({ url: `https://github.com/ip${i}/repo${i}` }),
    })
  }
  const ipBlocked = await app.request('/api/sources/github', {
    method: 'POST',
    headers: sameIp,
    body: JSON.stringify({ url: 'https://github.com/ip60/repo60' }),
  })
  assert.equal(ipBlocked.status, 429)
  assert.match((await ipBlocked.json()).msg, /太频繁/)
  assert.match(ipBlocked.headers.get('Retry-After') || '', /^[1-9]\d*$/)

  // 上游 GitHub 429 的 Retry-After 也透出
  reset()
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => new Response('', {
    status: 429,
    headers: { 'Retry-After': '7' },
  }))
  const upstreamed = await app.request('/api/sources/github/contents?owner=o&repo=r&ref=main&path=')
  assert.equal(upstreamed.status, 429)
  assert.equal(upstreamed.headers.get('Retry-After'), '7')
})

test('GitHub 共享预算覆盖 sources / classes / agent 三条路径', async (t) => {
  reset()
  const sessions = new MemorySessionStore()
  const records = new MemorySessionStore()
  await sessions.set('alice', {
    kind: 'ucloud', username: 'alice', userId: '1', accessToken: 'tk', expiresAt: Date.now() + HOUR,
  })
  const app = createBackend({
    getSessionStore: () => sessions,
    getClassStore: () => records,
    allowedOrigins: ['https://example.org'],
  })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls += 1
    const parts = new URL(url).pathname.split('/')
    return json({ private: false, owner: { login: parts[2] }, name: parts[3], default_branch: 'main' })
  })
  const post = (path, body, headers = {}) => app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  const created = await post('/api/classes/create', { sessionId: 'alice', name: '预算测试班', password: 'class-pw' })
  const { classId } = (await created.json()).data
  const minted = await post('/api/agent/keys/create', {
    sessionId: 'alice', name: '预算助手', classIds: [classId], days: 30,
    scopes: ['sources:create'],
  })
  const { key } = (await minted.json()).data

  // 1) sources 路径
  const sourceRes = await post('/api/sources/github', { url: 'https://github.com/s1/repo' },
    { 'CF-Connecting-IP': '10.0.0.1' })
  assert.equal(sourceRes.status, 200)
  // 2) classes 路径
  const classRes = await post('/api/classes/source/add', {
    sessionId: 'alice', classId, type: 'github', url: 'https://github.com/c1/repo', name: 'c1',
  })
  assert.equal(classRes.status, 200, await classRes.clone().text())
  // 3) agent 路径
  const agentRes = await post(`/api/agent/v1/classes/${classId}/sources`, {
    type: 'github', url: 'https://github.com/a1/repo',
  }, { Authorization: `Bearer ${key}`, 'Idempotency-Key': crypto.randomUUID() })
  assert.ok([200, 201].includes(agentRes.status), await agentRes.clone().text())
  assert.equal(calls, 3)

  // 剩余额度与 sources 路由共享：再经过不同 IP/来源发 47 次 → 共 50 次成功，第 51 次 429
  for (let i = 0; i < 47; i += 1) {
    const response = await post('/api/sources/github', { url: `https://github.com/x${i}/repo` },
      { 'CF-Connecting-IP': `10.0.1.${i}` })
    assert.equal(response.status, 200, `共享预算内第 ${i + 4} 次应成功`)
  }
  const blocked = await post('/api/sources/github', { url: 'https://github.com/blocked/repo' },
    { 'CF-Connecting-IP': '10.0.2.1' })
  assert.equal(blocked.status, 429)
  assert.equal(calls, 50)
})
