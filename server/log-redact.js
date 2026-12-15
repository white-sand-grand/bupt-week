/**
 * 结构化日志与降级计数（Node / Workers 通用，不依赖平台 API）。
 *
 * 安全原则：
 * - 只输出字段白名单内的排障字段；请求体、query、原始 URL、异常 message/stack、
 *   sessionId、token、cookie、Agent Key、学号等一律不进入日志。
 * - 凭证不做前后缀截断脱敏：任何凭证片段都不应出现在日志里。
 * - 字段值按类型/字符集校验，校验失败直接丢弃，避免把用户输入写进日志。
 */

export const LOG_FIELDS = new Set([
  'requestId', 'method', 'route', 'status', 'stage', 'code',
  'durationMs', 'reason', 'count', 'retryAfter',
  'upstreamStatus', 'upstreamCode', 'port',
])

const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/
const ROUTE = /^\/[A-Za-z0-9_/:.*-]{0,159}$/
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])

function integerInRange(value, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return undefined
  const integer = Math.trunc(number)
  return integer >= min && integer <= max ? integer : undefined
}

function slug(value) {
  return typeof value === 'string' && SLUG.test(value) ? value : ''
}

export function sanitizeRoute(value) {
  return typeof value === 'string' && ROUTE.test(value) ? value : '/*'
}

/** 只保留白名单字段并校验值；未知字段（password/token/url/body/error 等）直接丢弃。 */
export function sanitizeLogFields(fields = {}) {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return {}
  const result = {}
  for (const key of Object.keys(fields)) {
    if (!LOG_FIELDS.has(key)) continue
    const value = fields[key]
    if (value === undefined || value === null) continue
    if (key === 'requestId') {
      if (typeof value === 'string' && REQUEST_ID.test(value)) result.requestId = value
    } else if (key === 'method') {
      const method = typeof value === 'string' ? value.toUpperCase() : ''
      result.method = METHODS.has(method) ? method : 'OTHER'
    } else if (key === 'route') {
      result.route = sanitizeRoute(value)
    } else if (key === 'stage' || key === 'code' || key === 'reason' || key === 'upstreamCode') {
      const safe = slug(value)
      if (safe) result[key] = safe
    } else if (key === 'status' || key === 'upstreamStatus') {
      const status = integerInRange(value, 100, 599)
      if (status !== undefined) result[key] = status
    } else if (key === 'durationMs') {
      const duration = integerInRange(value, 0, 86_400_000)
      if (duration !== undefined) result.durationMs = duration
    } else if (key === 'count') {
      const count = integerInRange(value, 0, 1_000_000_000)
      if (count !== undefined) result.count = count
    } else if (key === 'retryAfter') {
      const retryAfter = integerInRange(value, 0, 86_400)
      if (retryAfter !== undefined) result.retryAfter = retryAfter
    } else if (key === 'port') {
      const port = integerInRange(value, 0, 65_535)
      if (port !== undefined) result.port = port
    }
  }
  return result
}

export function createRequestId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function safeEvent(value) {
  return slug(value) || 'log'
}

/** 输出单行 JSON；info 走 console.log，warn/error 走对应通道。 */
export function logStructured(level, event, fields = {}) {
  const safeLevel = level === 'error' || level === 'warn' ? level : 'info'
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level: safeLevel,
    event: safeEvent(event),
    ...sanitizeLogFields(fields),
  })
  if (safeLevel === 'error') console.error(line)
  else if (safeLevel === 'warn') console.warn(line)
  else console.log(line)
}

/** 在路由/中间件中用当前请求上下文补齐 requestId/method/route/durationMs。 */
export function logRequest(c, level, event, fields = {}) {
  const startedAt = c.get('requestStartedAt')
  logStructured(level, event, {
    requestId: c.get('requestId'),
    method: c.req.method,
    route: c.req.routePath || '/*',
    durationMs: Number.isFinite(startedAt) ? Math.max(0, Date.now() - startedAt) : undefined,
    ...fields,
  })
}

const degradationCounts = new Map()

/** 进程内按原因累计降级次数；日志里的 count 是该原因的累计值。 */
export function recordDegradation(reason) {
  const safeReason = slug(reason)
  if (!safeReason) return 0
  const count = (degradationCounts.get(safeReason) || 0) + 1
  degradationCounts.set(safeReason, count)
  return count
}

export function getDegradationCounts() {
  return Object.fromEntries(degradationCounts)
}

export function __resetObservabilityForTests() {
  degradationCounts.clear()
}

/** 标记一次请求内发生了静默降级；由请求日志中间件统一输出并计数。 */
export function markDegraded(c, reason, stage = '') {
  const safeReason = slug(reason)
  if (!safeReason) return
  const safeStage = slug(stage)
  const list = c.get('degradations') || []
  list.push({ reason: safeReason, ...(safeStage ? { stage: safeStage } : {}) })
  c.set('degradations', list)
}
