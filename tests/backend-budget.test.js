import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readJson } from '../server/http.js'
import { listAssignmentsWithCourses } from '../server/services/assignments.js'
import { DurableBusinessClient } from '../server/storage/durable-business.js'

test('无长度声明的 JSON 按 UTF-8 字节计数', async () => {
  const body = JSON.stringify({ text: '字'.repeat(45000) })
  await assert.rejects(readJson(new Request('https://example.org', { method: 'POST', body })), { status: 413 })
})

test('作业 150 条、30 门课在 40 次请求内降级，最多并发四次', async () => {
  let active = 0
  let peak = 0
  let calls = 0
  const status = {}
  const fetchImpl = async (url, options) => {
    calls++
    active++
    peak = Math.max(active, peak)
    await new Promise(resolve => setImmediate(resolve))
    active--
    if (!options.body) {
      const records = Array.from({ length: 30 }, (_, id) => ({ id, name: '课程' }))
      return Response.json({ data: { records } })
    }
    const offset = (JSON.parse(options.body).current - 1) * 100
    const records = Array.from({ length: offset ? 50 : 100 }, (_, i) => ({ id: offset + i }))
    return Response.json({ data: { records, total: 150 } })
  }
  const records = await listAssignmentsWithCourses({ token: 'mock', userId: 'mock', fetchImpl, status })
  assert.equal(records.length, 150)
  assert.equal(records[149].id, 149)
  assert.equal(peak, 4)
  assert.equal(calls, 40)
  assert.deepEqual(status.degraded, { courseNames: false, reason: 'subrequest-budget' })
})

test('RPC 正文停流时返回 503', async () => {
  const client = new DurableBusinessClient({
    idFromName: name => name,
    get: () => ({ fetch: async () => new Response(new ReadableStream()) }),
  }, 20)
  await assert.rejects(client.call('test', {}), { status: 503 })
})
