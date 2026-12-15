import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { serve } from '@hono/node-server'
import { createBackend } from '../server/app.js'
import { createNodeHandler } from '../server/node-handler.js'
import { MemorySessionStore } from '../server/storage/memory.js'
import { limitedBody, readJson } from '../server/http.js'
import { uploadAssignmentAttachment } from '../server/services/assignments.js'

const LIMIT = 128 * 1024

function streamRequest(text, { contentLength } = {}) {
  const bytes = new TextEncoder().encode(text)
  const headers = { 'content-type': 'application/json' }
  if (contentLength !== undefined) headers['content-length'] = String(contentLength)
  return new Request('https://example.org/api/test', {
    method: 'POST',
    headers,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    duplex: 'half',
  })
}

test('readJson：128 KiB 边界按字节计数（-1 / 恰好 / +1）', async () => {
  for (const size of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    const payload = JSON.stringify({ x: 'a'.repeat(size - 8) })
    assert.equal(new TextEncoder().encode(payload).byteLength, size)
    const request = streamRequest(payload)
    assert.equal(request.headers.get('content-length'), null)
    if (size <= LIMIT) {
      const body = await readJson(request)
      assert.equal(body.x.length, size - 8)
    } else {
      await assert.rejects(
        () => readJson(request),
        (error) => error.status === 413 && error.stage === 'body-too-large',
      )
    }
  }
})

test('readJson：跨 chunk 的多字节 UTF-8 正确解码；上限按 UTF-8 字节而非 UTF-16 字符', async () => {
  const value = '汉字'
  const text = JSON.stringify({ x: value.repeat(20_000) }) // 120008 UTF-8 bytes（40000 字符）
  const bytes = new TextEncoder().encode(text)
  // 第一个切点落在一个 3 字节汉字中间
  const pieces = [bytes.slice(0, 7), bytes.slice(7, 10)]
  for (let offset = 10; offset < bytes.length; offset += 7_777) pieces.push(bytes.slice(offset, offset + 7_777))
  const request = new Request('https://example.org/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({
      start(controller) {
        for (const piece of pieces) controller.enqueue(piece)
        controller.close()
      },
    }),
    duplex: 'half',
  })
  const body = await readJson(request)
  assert.equal(body.x, value.repeat(20_000))

  // 44000 个汉字 = 132000 字节 > 128 KiB，但 UTF-16 长度 44000 < 131072
  const big = JSON.stringify({ x: '汉'.repeat(44_000) })
  assert.ok(big.length < LIMIT)
  await assert.rejects(
    () => readJson(streamRequest(big)),
    (error) => error.status === 413 && error.stage === 'body-too-large',
  )
})

test('readJson：无 Content-Length 的 chunked 超限立即 cancel；Content-Length 谎报不能绕过', async () => {
  let pulls = 0
  let cancelled = false
  const endless = () => new ReadableStream({
    pull(controller) {
      pulls += 1
      controller.enqueue(new Uint8Array(64 * 1024).fill(0x61))
    },
    cancel() {
      cancelled = true
    },
  })
  const request = new Request('https://example.org/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': '10' },
    body: endless(),
    duplex: 'half',
  })
  await assert.rejects(() => readJson(request), (error) => error.status === 413)
  assert.equal(cancelled, true, '超限必须立即取消底层请求流')
  assert.ok(pulls <= 4, `不应继续读取超限后的数据，pull=${pulls}`)

  // Content-Length 预检超限：直接拒绝且不读取请求体
  let pulled = false
  const smallStream = new ReadableStream({
    pull(controller) {
      pulled = true
      controller.enqueue(new Uint8Array(10))
      controller.close()
    },
  })
  const declared = new Request('https://example.org/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'content-length': String(LIMIT + 1) },
    body: smallStream,
    duplex: 'half',
  })
  await assert.rejects(() => readJson(declared), (error) => error.status === 413)
  assert.equal(pulled, false)
})

test('limitedBody：流式字节边界 ±1，超限取消上游 reader', async () => {
  for (const [limit, size, allowed] of [[100, 99, true], [100, 100, true], [100, 101, false]]) {
    let cancelled = false
    const data = new Uint8Array(size).fill(0x41)
    const pieces = [data.slice(0, Math.min(50, size))]
    if (size > 50) pieces.push(data.slice(50))
    if (!allowed) pieces.push(new Uint8Array(1))
    let index = 0
    const request = new Request('https://example.org/api/upload', {
      method: 'POST',
      body: new ReadableStream({
        pull(controller) {
          if (index < pieces.length) controller.enqueue(pieces[index++])
          else controller.close()
        },
        cancel() {
          cancelled = true
        },
      }),
      duplex: 'half',
    })
    const out = limitedBody(request, limit)
    const reader = out.getReader()
    if (allowed) {
      let total = 0
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
      }
      assert.equal(total, size)
    } else {
      await assert.rejects(async () => {
        while (true) {
          const { done } = await reader.read()
          if (done) break
        }
      }, (error) => error.status === 413)
      assert.equal(cancelled, true)
    }
  }
})

test('真实 Node HTTP：无 Content-Length 的 chunked JSON 超限提前返回 413 并断开', async (t) => {
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  const server = serve({
    fetch: createNodeHandler(app, { hostname: '127.0.0.1', trustProxy: false }),
    hostname: '127.0.0.1',
    port: 0,
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')
  const port = server.address().port

  let responded = false
  const result = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/api/ucloud/logout',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    }, (res) => {
      responded = true
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', (error) => { if (!responded) reject(error) })
    const chunk = Buffer.alloc(64 * 1024, 0x61)
    req.write(chunk)
    req.write(chunk)
    // 不调用 req.end()：越过 128 KiB 后服务端应立即响应并取消读取
    setTimeout(() => { try { req.write(Buffer.from('x')) } catch { /* 服务端已断开 */ } }, 5)
    setTimeout(() => {
      if (!responded) {
        req.destroy()
        reject(new Error('服务端未在超限后提前返回 413'))
      }
    }, 1500)
  })
  assert.equal(result.status, 413)
  assert.match(result.body, /请求体太大/)
})

test('真实 Node HTTP：合法 chunked multipart 上传成功，逐跳头不转发给学校', async (t) => {
  const store = new MemorySessionStore()
  await store.set('uc', {
    kind: 'ucloud', accessToken: 'private-token', userId: 'user-1', username: 'u',
    expiresAt: Date.now() + 3600_000,
  })
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  const server = serve({
    fetch: createNodeHandler(app, { hostname: '127.0.0.1', trustProxy: false }),
    hostname: '127.0.0.1',
    port: 0,
  })
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')
  const port = server.address().port

  let upstreamHeaders
  let upstreamBody = Buffer.alloc(0)
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    upstreamHeaders = new Headers(options.headers)
    const chunks = []
    const reader = options.body.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(Buffer.from(value))
    }
    upstreamBody = Buffer.concat(chunks)
    return Response.json({ code: 200, success: true, data: { resourceId: 'file-1' } })
  })

  const boundary = '----bupt-week-boundary'
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="report.txt"\r\n`
    + 'Content-Type: text/plain\r\n\r\nhello world\r\n'
    + `--${boundary}--\r\n`,
  )
  const response = await new Promise((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/api/ucloud/assignment/upload',
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'X-BUPT-Session-Id': 'uc',
        Connection: 'keep-alive',
        'Keep-Alive': 'timeout=5',
        'Proxy-Authorization': 'Basic secret',
        TE: 'trailers',
      },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    // 不设 Content-Length，分两次写以触发真实 chunked Transfer-Encoding
    req.write(payload.subarray(0, 37))
    setTimeout(() => {
      req.write(payload.subarray(37))
      req.end()
    }, 5)
  })

  assert.equal(response.status, 200, response.body)
  assert.deepEqual(JSON.parse(response.body).data, { attachmentId: 'file-1' })
  for (const hop of ['transfer-encoding', 'connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect']) {
    assert.equal(upstreamHeaders.has(hop), false, `不应转发逐跳头 ${hop}`)
  }
  assert.match(upstreamHeaders.get('content-type'), /^multipart\/form-data; boundary=/)
  assert.equal(upstreamHeaders.get('Blade-Auth'), 'private-token')
  assert.equal(upstreamHeaders.has('x-bupt-session-id'), false)
  assert.match(upstreamBody.toString('utf8'), /hello world/)
})

test('上传转发保留 content-type/content-length，剥离全部逐跳头', async () => {
  const bodyText = '--b\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n'
  const bytes = new TextEncoder().encode(bodyText)
  const contentType = 'multipart/form-data; boundary=b'
  const headers = new Headers({
    'content-type': contentType,
    'content-length': String(bytes.byteLength),
    'transfer-encoding': 'chunked',
    connection: 'keep-alive',
    'keep-alive': 'timeout=5',
    'proxy-authorization': 'Basic secret',
    te: 'trailers',
    trailer: 'X-Test',
    upgrade: 'websocket',
    expect: '100-continue',
  })
  const request = {
    headers,
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.close()
      },
    }),
    signal: new AbortController().signal,
  }
  let seenHeaders
  let seenBytes = 0
  const attachmentId = await uploadAssignmentAttachment({
    token: 'tk',
    request,
    fetchImpl: async (url, options = {}) => {
      seenHeaders = new Headers(options.headers)
      const reader = options.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        seenBytes += value.byteLength
      }
      return Response.json({ code: 200, success: true, data: { resourceId: 'file-9' } })
    },
  })
  assert.equal(attachmentId, 'file-9')
  assert.equal(seenBytes, bytes.byteLength)
  assert.equal(seenHeaders.get('content-type'), contentType)
  assert.equal(seenHeaders.get('content-length'), String(bytes.byteLength))
  for (const hop of ['transfer-encoding', 'connection', 'keep-alive', 'proxy-authorization', 'te', 'trailer', 'upgrade', 'expect']) {
    assert.equal(seenHeaders.has(hop), false, hop)
  }
})

test('上传：超过 100 MB 的流式 multipart 请求体返回 413 并提前 cancel', async () => {
  const oneMiB = new Uint8Array(1024 * 1024)
  let produced = 0
  let cancelled = false
  const stream = new ReadableStream({
    pull(controller) {
      produced += 1
      if (produced <= 120) controller.enqueue(oneMiB) // 两个 60MB 文件级别的总请求体
      else controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  const request = {
    headers: new Headers({ 'content-type': 'multipart/form-data; boundary=x' }),
    body: stream,
    signal: new AbortController().signal,
  }
  let fetchCalled = false
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request,
      fetchImpl: async (url, options = {}) => {
        fetchCalled = true
        const reader = options.body.getReader()
        while (true) {
          const { done } = await reader.read()
          if (done) break
        }
        return Response.json({ code: 200, success: true, data: { resourceId: 'f' } })
      },
    }),
    (error) => error.status === 413 && error.stage === 'body-too-large',
  )
  assert.equal(fetchCalled, true)
  assert.equal(cancelled, true)
  assert.ok(produced <= 100, `超过 100MB 后应立即停止读取，实际产生 ${produced} 个 1MB chunk`)
})

test('上传：Content-Length 预检超过 100 MB 直接 413，不调用上游', async () => {
  let fetchCalled = false
  const request = {
    headers: new Headers({
      'content-type': 'multipart/form-data; boundary=x',
      'content-length': '100000001',
    }),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    }),
    signal: new AbortController().signal,
  }
  await assert.rejects(
    () => uploadAssignmentAttachment({
      token: 'tk',
      request,
      fetchImpl: async () => {
        fetchCalled = true
        return Response.json({ code: 200, success: true, data: { resourceId: 'f' } })
      },
    }),
    (error) => error.status === 413 && error.stage === 'body-too-large',
  )
  assert.equal(fetchCalled, false)
})
