import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createBackend } from '../server/app.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import { createNodeHandler } from '../server/node-handler.js'

const PUBLIC_ORIGIN = 'https://backend.example'
const FRONTEND_ORIGIN = 'https://frontend.example'
const run = promisify(execFile)

function makeApp(options = {}) {
  const store = new MemorySessionStore()
  return createBackend({
    publicBackendOrigin: PUBLIC_ORIGIN,
    allowedOrigins: [FRONTEND_ORIGIN],
    getSessionStore: () => store,
    ...options,
  })
}

function mockCas(t) {
  return t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 302,
    headers: { Location: 'https://app.bupt.edu.cn/uc/api/oauth/index?state=trusted-state' },
  }))
}

test('企微 start/callback：未知 Host 在 CAS 和存储访问前拒绝', async (t) => {
  let storageCalls = 0
  const app = makeApp({ getSessionStore: () => { storageCalls += 1; throw new Error('不应访问存储') } })
  const upstream = mockCas(t)
  for (const host of ['evil.example', '127.0.0.1', 'localhost', '[::1]', 'backend.example.', 'backend.example:8443']) {
    for (const path of ['/api/auth/wecom/start', '/api/auth/wecom/callback?code=C&state=S']) {
      const response = await app.request(`http://${host}${path}`, {
        headers: { Cookie: 'bupt-week-wecom-state=S', 'X-Forwarded-Host': 'backend.example' },
      })
      assert.equal(response.status, 403, `${host}${path}`)
      assert.equal((await response.json()).success, false)
      assert.equal(response.headers.get('location'), null)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
    }
  }
  assert.equal(upstream.mock.callCount(), 0)
  assert.equal(storageCalls, 0)
})

test('可信 Host：大小写/默认端口规范化，回调固定为配置 origin', async (t) => {
  mockCas(t)
  const app = makeApp()
  for (const host of ['backend.example', 'BACKEND.EXAMPLE', 'backend.example:443']) {
    const response = await app.request(`http://${host}/api/auth/wecom/start`, {
      headers: { 'X-Forwarded-Proto': 'ftp', 'X-Forwarded-Host': 'evil.example' },
    })
    assert.equal(response.status, 302, host)
    const target = new URL(response.headers.get('location'))
    assert.equal(target.searchParams.get('redirect'), `${PUBLIC_ORIGIN}/api/auth/wecom/callback`)
    assert.equal(target.searchParams.get('state'), 'trusted-state')
  }
  const custom = makeApp({ publicBackendOrigin: 'https://backend.example:8443' })
  assert.equal((await custom.request('http://backend.example/api/health')).status, 403)
  const response = await custom.request('http://backend.example:8443/api/auth/wecom/start')
  assert.equal(response.status, 302)
  assert.equal(new URL(response.headers.get('location')).searchParams.get('redirect'),
    'https://backend.example:8443/api/auth/wecom/callback')
  const unusual = makeApp({ publicBackendOrigin: 'https://backend.example:80' })
  assert.equal((await unusual.request('http://backend.example/api/health', {
    headers: { Host: 'backend.example:80' },
  })).status, 200, '入口 HTTP 默认端口不能吞掉公开 HTTPS origin 的非默认端口')
})

test('显式 Host 头与请求 URL 不匹配时不能绕过全局校验', async () => {
  const app = makeApp()
  for (const [url, host] of [[PUBLIC_ORIGIN, 'evil.example'], ['https://evil.example', 'backend.example']]) {
    const response = await app.request(`${url}/api/health`, { headers: { Host: host } })
    assert.equal(response.status, 403)
  }
})

test('来源准入：伪造回环 Host 不能绕过文件、GitHub 或 BYR Docs 白名单', async (t) => {
  const app = makeApp()
  const upstream = mockCas(t)
  for (const host of ['backend.example', '127.0.0.1', 'LOCALHOST', 'localhost:8787', 'localhost.']) {
    for (const path of ['/file/test.pdf', '/api/sources/github/contents?owner=a&repo=b&ref=main', '/api/sources/byrdocs/search']) {
      const response = await app.request(`http://${host}${path}`, {
        method: path.endsWith('/search') ? 'POST' : 'GET', headers: { Origin: 'https://evil.example' },
      })
      assert.equal(response.status, 403, `${host}${path}`)
    }
  }
  assert.equal(upstream.mock.callCount(), 0)
})

test('生产健康检查：配置 Host 和回环 Host 可用，其余 Host 拒绝；回环不放行业务', async () => {
  const app = makeApp()
  for (const origin of [PUBLIC_ORIGIN, 'http://127.0.0.1:8787', 'http://localhost:8787', 'http://[::1]:8787']) {
    assert.equal((await app.request(`${origin}/api/health`)).status, 200, origin)
  }
  assert.equal((await app.request('http://evil.example/api/health')).status, 403)
  assert.equal((await app.request('http://127.0.0.1/api/ucloud/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  })).status, 403)
})

test('未知 Host 的 OPTIONS 也被拒绝，可信 Host 的预检仍成功', async () => {
  const app = makeApp()
  for (const [host, expected] of [['evil.example', 403], ['backend.example', 204]]) {
    const response = await app.request(`https://${host}/api/ucloud/session`, {
      method: 'OPTIONS', headers: { Origin: FRONTEND_ORIGIN, 'Access-Control-Request-Method': 'POST' },
    })
    assert.equal(response.status, expected)
  }
})

test('未配置公开 origin 的开发模式只允许回环 Host，忽略伪造转发协议', async (t) => {
  mockCas(t)
  const app = createBackend({ getSessionStore: () => new MemorySessionStore() })
  assert.equal((await app.request('https://evil.example/api/auth/wecom/start')).status, 403)
  for (const host of ['localhost:8787', '127.0.0.1:8787', '[::1]:8787']) {
    const response = await app.request(`http://${host}/api/auth/wecom/start`, {
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'evil.example' },
    })
    assert.equal(response.status, 302)
    assert.equal(new URL(response.headers.get('location')).searchParams.get('redirect'),
      `http://${host}/api/auth/wecom/callback`)
  }
})

test('Node 转发协议：仅信任开关开启且真实连接来自回环时生效，多值/非法值忽略', async (t) => {
  mockCas(t)
  const app = createBackend({ getSessionStore: () => new MemorySessionStore() })
  const cases = [
    [false, '127.0.0.1', 'https', 'http'],
    [true, '127.0.0.1', 'https', 'https'],
    [true, '::1', 'HTTPS', 'https'],
    [true, '::ffff:127.0.0.1', 'https', 'https'],
    [true, '203.0.113.1', 'https', 'http'],
    [true, undefined, 'https', 'http'],
    [true, '127.0.0.1', 'https, http', 'http'],
    [true, '127.0.0.1', 'ftp', 'http'],
  ]
  for (const [trustProxy, remoteAddress, forwarded, protocol] of cases) {
    const handler = createNodeHandler(app, { hostname: '127.0.0.1', trustProxy })
    const response = await handler(new Request('http://localhost/api/auth/wecom/start', {
      headers: { 'X-Forwarded-Proto': forwarded },
    }), { incoming: { socket: { remoteAddress } } })
    assert.equal(response.status, 302)
    assert.equal(new URL(response.headers.get('location')).searchParams.get('redirect'),
      `${protocol}://localhost/api/auth/wecom/callback`, `${trustProxy}/${remoteAddress}/${forwarded}`)
  }
})

test('Worker：初始化缺失/非法配置失败；客户端转发信任信号不改变固定回调', async (t) => {
  const errors = t.mock.method(console, 'error', () => {})
  for (const [index, env] of [
    {}, { PUBLIC_BACKEND_ORIGIN: `${PUBLIC_ORIGIN}/path` },
    { PUBLIC_BACKEND_ORIGIN: PUBLIC_ORIGIN, CORS_ORIGINS: `${FRONTEND_ORIGIN}/path` },
    { PUBLIC_BACKEND_ORIGIN: PUBLIC_ORIGIN, FRONTEND_URL: 'javascript:alert(1)' },
  ].entries()) {
    const { default: worker } = await import(`../server/entries/worker.js?bad-config=${index}`)
    const response = await worker.fetch(new Request(`${PUBLIC_ORIGIN}/api/health`), env)
    assert.equal(response.status, 503)
    assert.deepEqual(await response.json(), { success: false, msg: '后端配置错误，请联系站点维护者' })
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
  }
  assert.equal(errors.mock.callCount(), 4)
  for (const call of errors.mock.calls) {
    const record = JSON.parse(call.arguments[0])
    assert.equal(record.code, 'INVALID_CONFIG')
    assert.match(record.reason, /PUBLIC_BACKEND_ORIGIN|CORS_ORIGINS|FRONTEND_URL/)
  }
  const upstream = mockCas(t)
  const { default: worker } = await import('../server/entries/worker.js?trusted-origin')
  const env = { PUBLIC_BACKEND_ORIGIN: PUBLIC_ORIGIN, TRUST_PROXY: '1',
    SESSIONS: { put: async () => {} }, FRONTEND_URL: `${FRONTEND_ORIGIN}/BUPT-week/` }
  const headers = { 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'evil.example', 'X-Real-IP': '127.0.0.1' }
  const response = await worker.fetch(new Request(`${PUBLIC_ORIGIN}/api/auth/wecom/start`, { headers }), env)
  assert.equal(response.status, 302)
  assert.equal(new URL(response.headers.get('location')).searchParams.get('redirect'),
    `${PUBLIC_ORIGIN}/api/auth/wecom/callback`)
  for (const path of ['/api/auth/wecom/start', '/api/auth/wecom/callback?code=C&state=S']) {
    const rejected = await worker.fetch(new Request(`http://evil.example${path}`, { headers }), env)
    assert.equal(rejected.status, 403)
  }
  assert.equal(upstream.mock.callCount(), 1)
})

test('配置校验：后端/CORS 只能填纯 origin，前端允许子路径', () => {
  for (const value of ['https://example.org/path', 'https://example.org/', 'https://example.org?x=1',
    'https://example.org#x', 'https://user:pass@example.org', 'ftp://example.org', 'https://example.org.', 'garbage']) {
    assert.throws(() => createBackend({ publicBackendOrigin: value }), /PUBLIC_BACKEND_ORIGIN/, value)
    assert.throws(() => createBackend({ allowedOrigins: [value] }), /CORS_ORIGINS/, value)
  }
  for (const value of ['javascript:alert(1)', 'https://user:pass@example.org/path', 'https://example.org/path#x', 'https://example.org?x=1']) {
    assert.throws(() => createBackend({ frontendUrl: value }), /FRONTEND_URL/, value)
  }
  assert.doesNotThrow(() => makeApp({ frontendUrl: `${FRONTEND_ORIGIN}/BUPT-week/` }))
  assert.throws(() => createBackend({ requirePublicOrigin: true }), /PUBLIC_BACKEND_ORIGIN/)
})

test('Node 入口：生产缺配置、非法来源或在非回环监听上信任代理时，启动即失败', async () => {
  const cases = [
    [{ NODE_ENV: 'production' }, /PUBLIC_BACKEND_ORIGIN/],
    [{ PUBLIC_BACKEND_ORIGIN: `${PUBLIC_ORIGIN}/path` }, /PUBLIC_BACKEND_ORIGIN/],
    [{ CORS_ORIGINS: 'https://example.org/path' }, /CORS_ORIGINS/],
    [{ FRONTEND_URL: 'javascript:alert(1)' }, /FRONTEND_URL/],
    [{ TRUST_PROXY: 'true' }, /TRUST_PROXY/],
    [{ HOST: '0.0.0.0', TRUST_PROXY: '1', PUBLIC_BACKEND_ORIGIN: PUBLIC_ORIGIN }, /TRUST_PROXY/],
  ]
  for (const [overrides, message] of cases) {
    await assert.rejects(run(process.execPath, ['server/entries/node.js'], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, HOST: '127.0.0.1', PORT: '0', NODE_ENV: 'test', TRUST_PROXY: '',
        PUBLIC_BACKEND_ORIGIN: '', CORS_ORIGINS: '', FRONTEND_URL: '', ...overrides },
      timeout: 2000,
    }), (error) => {
      assert.equal(error.killed, false, '配置应在监听前失败，而不是靠测试超时杀掉进程')
      assert.match(error.stderr, message)
      return true
    })
  }
})
