import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBackend } from '../server/app.js'

const decoder = new TextDecoder()

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('P2-3：持续 chunk 超过 120 秒仍完成（每个数据 chunk 重置空闲计时）', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = createBackend({ allowedOrigins: [] })
  let source
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    start(controller) { source = controller },
  }), { status: 200, headers: { 'content-type': 'application/octet-stream' } }))

  const response = await app.request('/file/big.bin')
  assert.equal(response.status, 200)
  const reader = response.body.getReader()

  const readWithGap = async (ms, text) => {
    const pending = reader.read()
    await Promise.resolve()
    await Promise.resolve()
    t.mock.timers.tick(ms)
    source.enqueue(new TextEncoder().encode(text))
    const { value, done } = await pending
    assert.equal(done, false)
    return decoder.decode(value)
  }

  // 每 50 秒一个 chunk（< 空闲超时 60s），持续总时长 200 秒 > 旧 120s 总超时
  assert.equal(await readWithGap(50_000, 'a'), 'a')
  assert.equal(await readWithGap(50_000, 'b'), 'b')
  assert.equal(await readWithGap(50_000, 'c'), 'c')
  assert.equal(await readWithGap(50_000, 'd'), 'd')
  const last = reader.read()
  await Promise.resolve()
  await Promise.resolve()
  source.close()
  assert.equal((await last).done, true)
})

test('P2-3：空闲停流超时 abort 上游并让响应流报错；最后一个 chunk 重置计时', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = createBackend({ allowedOrigins: [] })
  let source
  let cancelled = false
  let signal
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    signal = options.signal
    return new Response(new ReadableStream({
      start(controller) { source = controller },
      cancel() { cancelled = true },
    }), { status: 200 })
  })
  const response = await app.request('/file/stall.bin')
  const reader = response.body.getReader()
  const first = reader.read()
  await Promise.resolve()
  await Promise.resolve()
  t.mock.timers.tick(50_000)
  source.enqueue(new TextEncoder().encode('first'))
  assert.equal(decoder.decode((await first).value), 'first')

  // 首个 chunk 到达时已把空闲计时重置到 t=110s（原计时会在 t=60s 触发）；
  // 距上一 chunk 59.999s 仍存活，满 60s 才超时。
  const stalled = reader.read()
  t.mock.timers.tick(59_999)
  assert.equal(signal.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(() => stalled, (error) => /空闲超时/.test(error.message))
  assert.equal(signal.aborted, true)
  await Promise.resolve()
  assert.equal(cancelled, true)
})

test('P2-3：连接超时返回 502 并中止 fetch', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const app = createBackend({ allowedOrigins: [] })
  const entered = deferred()
  let signal
  t.mock.method(globalThis, 'fetch', (url, options = {}) => {
    signal = options.signal
    entered.resolve()
    return new Promise(() => {})
  })
  const pending = app.request('/file/hang.bin')
  await entered.promise
  t.mock.timers.tick(15_000)
  const response = await pending
  assert.equal(response.status, 502)
  assert.match((await response.json()).msg, /连接上游服务超时/)
  assert.equal(signal.aborted, true)
})

test('P2-3：redirect 使用 manual，3xx 不被跟随', async (t) => {
  const app = createBackend({ allowedOrigins: [] })
  let calls = 0
  let seenOptions
  t.mock.method(globalThis, 'fetch', async (request, options = {}) => {
    calls += 1
    seenOptions = options
    return new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } })
  })
  const response = await app.request('/file/redirect.pdf')
  assert.equal(calls, 1, '不得自动跟随重定向')
  assert.equal(seenOptions.redirect, 'manual')
  assert.equal(response.status, 502)
  assert.match((await response.json()).msg, /重定向/)
})

test('P2-3：请求头白名单生效，响应剥离 Set-Cookie 并强制 private, no-store', async (t) => {
  const app = createBackend({ allowedOrigins: [] })
  let seenHeaders
  t.mock.method(globalThis, 'fetch', async (request) => {
    seenHeaders = new Headers(request.headers)
    return new Response('data', {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-3/10',
        'Content-Length': '4',
        'Accept-Ranges': 'bytes',
        ETag: '"v1"',
        'Last-Modified': 'Tue, 01 Dec 2026 00:00:00 GMT',
        'Set-Cookie': 'upstream=secret',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': 'https://ucloud.bupt.edu.cn',
      },
    })
  })
  const response = await app.request('/file/range.pdf', {
    headers: {
      Range: 'bytes=0-3',
      'If-Range': '"v1"',
      'If-None-Match': '"v1"',
      'If-Modified-Since': 'Tue, 01 Dec 2026 00:00:00 GMT',
      'If-Match': '"v1"',
      'If-Unmodified-Since': 'Tue, 01 Dec 2026 00:00:00 GMT',
      Authorization: 'Bearer secret',
      Cookie: 'session=school',
      'X-Forwarded-For': '1.2.3.4',
      'X-Real-IP': '1.2.3.4',
      'CF-Connecting-IP': '1.2.3.4',
      'X-BUPT-Session-Id': 'sid',
      Referer: 'https://evil.example/page',
    },
  })
  for (const name of ['range', 'if-range', 'if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since']) {
    assert.ok(seenHeaders.get(name), `必要请求头 ${name} 应保留`)
  }
  for (const name of ['authorization', 'cookie', 'x-forwarded-for', 'x-real-ip', 'cf-connecting-ip', 'x-bupt-session-id']) {
    assert.equal(seenHeaders.has(name), false, `${name} 不应转发`)
  }
  assert.equal(seenHeaders.get('origin'), 'https://ucloud.bupt.edu.cn')
  assert.equal(seenHeaders.get('referer'), 'https://ucloud.bupt.edu.cn/')

  assert.equal(response.status, 206)
  assert.equal(response.headers.get('content-range'), 'bytes 0-3/10')
  assert.equal(response.headers.get('content-length'), '4')
  assert.equal(response.headers.get('content-type'), 'video/mp4')
  assert.equal(response.headers.get('etag'), '"v1"')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(await response.text(), 'data')
})

test('P2-3：304 Not Modified 不重建 body，仍带私有缓存头', async (t) => {
  const app = createBackend({ allowedOrigins: [] })
  let seen
  t.mock.method(globalThis, 'fetch', async (request) => {
    seen = new Headers(request.headers)
    return new Response(null, { status: 304, headers: { ETag: '"v1"', 'Set-Cookie': 'x=1' } })
  })
  const response = await app.request('/file/cached.pdf', { headers: { 'If-None-Match': '"v1"' } })
  assert.equal(seen.get('if-none-match'), '"v1"')
  assert.equal(response.status, 304)
  assert.equal(response.body, null)
  assert.equal(response.headers.get('etag'), '"v1"')
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('set-cookie'), null)
})

test('P2-3：客户端断开时取消上游请求', async (t) => {
  const app = createBackend({ allowedOrigins: [] })
  let cancelled = false
  let signal
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    signal = options.signal
    return new Response(new ReadableStream({
      start() { /* 挂着不发送 */ },
      cancel() { cancelled = true },
    }), { status: 200 })
  })
  const response = await app.request('/file/long.bin')
  await response.body.cancel('client gone')
  await Promise.resolve()
  assert.equal(signal.aborted, true)
  assert.equal(cancelled, true)
})

test('P2-3：每 IP 请求限速与并发预算返回 429，携带 Retry-After', async (t) => {
  const rateApp = createBackend({
    allowedOrigins: [],
    fileLimits: { maxRequests: 2, windowMs: 60_000, maxConcurrent: 10 },
  })
  t.mock.method(globalThis, 'fetch', async () => new Response('ok'))
  const call = (app, ip) => app.request('/file/x.pdf', { headers: { 'CF-Connecting-IP': ip } })
  for (let i = 0; i < 2; i += 1) {
    const res = await call(rateApp, '1.1.1.1')
    assert.equal(res.status, 200)
    await res.text()
  }
  const blocked = await call(rateApp, '1.1.1.1')
  assert.equal(blocked.status, 429)
  assert.match(blocked.headers.get('Retry-After') || '', /^[1-9]\d*$/)
  const otherIp = await call(rateApp, '2.2.2.2')
  assert.equal(otherIp.status, 200)
  await otherIp.text()

  const concurrencyApp = createBackend({
    allowedOrigins: [],
    fileLimits: { maxRequests: 10, windowMs: 60_000, maxConcurrent: 1 },
  })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => {
    await gate
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('ok'))
        controller.close()
      },
    }), { status: 200 })
  })
  const first = concurrencyApp.request('/file/held.bin', { headers: { 'CF-Connecting-IP': '3.3.3.3' } })
  // fetch 尚未返回响应头前，也占用并发预算
  await Promise.resolve()
  const second = await concurrencyApp.request('/file/held2.bin', { headers: { 'CF-Connecting-IP': '3.3.3.3' } })
  assert.equal(second.status, 429)
  assert.match((await second.json()).msg, /并发/)
  const other = concurrencyApp.request('/file/held3.bin', { headers: { 'CF-Connecting-IP': '4.4.4.4' } })
  release()
  const firstRes = await first
  assert.equal(firstRes.status, 200)
  await firstRes.text()
  const otherRes = await other
  assert.equal(otherRes.status, 200)
  await otherRes.text()
  const afterRelease = await concurrencyApp.request('/file/again.bin', { headers: { 'CF-Connecting-IP': '3.3.3.3' } })
  assert.equal(afterRelease.status, 200)
  await afterRelease.text()
})
