import { Hono } from 'hono'
import { ApiError } from './http.js'
import { backendCors } from './cors.js'
import { mountProxyRoutes } from './routes/proxy.js'
import { createApiRoutes } from './routes/api.js'
import { createAuthRoutes } from './routes/auth.js'
import { createClassesRoutes } from './routes/classes.js'
import { createSourcesRoutes } from './routes/sources.js'
import { createByrdocsRoutes } from './routes/byrdocs.js'
import { createAgentRoutes } from './routes/agent.js'
import { BusinessService } from './services/business.js'
import { createUcloudSessionManager } from './services/ucloud-session.js'
import { createSubmissionIntentManager } from './services/submission-intents.js'
import { backendRequestPolicy, validateBackendConfig } from './request-policy.js'
import {
  createRequestId,
  logStructured,
  recordDegradation,
} from './log-redact.js'

/**
 * 后端应用工厂。
 *
 * Node 入口和 Workers 入口调用的是同一个函数，代码不分支。
 * 环境差异（文件系统 / KV / 监听端口）全部由入口注入。
 *
 * @param {{ getSessionStore?: object, getClassStore?: object, getBusinessService?: Function, allowedOrigins?: string[], frontendUrl?: string, publicBackendOrigin?: string, requirePublicOrigin?: boolean }} options
 */
export const READY_CACHE_TTL_MS = 5000

function fallbackStage(route = '') {
  if (route === '/file' || route.startsWith('/file/')) return 'file-proxy'
  if (route.startsWith('/api/sources/github')) return 'github'
  if (route.startsWith('/api/sources/byrdocs') || route.startsWith('/api/byrdocs')) return 'byrdocs'
  if (route.startsWith('/api/agent')) return 'agent'
  if (route.startsWith('/api/classes')) return 'classes'
  if (route.startsWith('/api/auth')) return 'auth'
  if (route === '/api/ready') return 'ready'
  return 'server'
}

export function createBackend({
  getSessionStore = null, getClassStore = null, getBusinessService = null,
  allowedOrigins = [], frontendUrl = '', publicBackendOrigin = '', requirePublicOrigin = false,
  checkReadiness = null, fileLimits = {},
} = {}) {
  const config = validateBackendConfig({ allowedOrigins, frontendUrl, publicBackendOrigin, requirePublicOrigin })
  allowedOrigins = config.allowedOrigins
  frontendUrl = config.frontendUrl
  publicBackendOrigin = config.publicBackendOrigin
  const app = new Hono()
  const business = getBusinessService || (getClassStore ? () => new BusinessService(getClassStore()) : null)
  let readyCache = null
  let readyPending = null

  async function evaluateReadiness() {
    try {
      if (checkReadiness) {
        const ok = await checkReadiness()
        if (!ok) return false
      }
      if (getSessionStore) {
        const store = getSessionStore()
        if (store && typeof store.check === 'function' && !await store.check()) return false
      }
      if (getClassStore) {
        const classStore = getClassStore()
        if (classStore && typeof classStore.check === 'function' && !await classStore.check()) return false
      }
      return true
    } catch {
      return false
    }
  }

  async function readiness() {
    const now = Date.now()
    if (readyCache && now - readyCache.at < READY_CACHE_TTL_MS) return readyCache.ok
    if (!readyPending) {
      readyPending = evaluateReadiness()
        .then((ok) => {
          readyCache = { at: Date.now(), ok }
          return ok
        })
        .finally(() => { readyPending = null })
    }
    return readyPending
  }

  // 结构化请求日志：仅记录白名单字段；5xx、429 与降级事件各输出一行 JSON。
  app.use('*', async (c, next) => {
    const startedAt = Date.now()
    const requestId = createRequestId()
    c.set('requestId', requestId)
    c.set('requestStartedAt', startedAt)
    await next()
    const status = Number(c.res?.status ?? 500)
    const route = c.req.routePath || '/*'
    const method = c.req.method
    const durationMs = Math.max(0, Date.now() - startedAt)
    const info = c.get('logError') || {}
    if (status >= 500) {
      logStructured('error', 'request', {
        requestId, method, route, status, durationMs,
        stage: info.stage || fallbackStage(route),
        code: info.code,
        upstreamStatus: info.upstreamStatus,
        upstreamCode: info.upstreamCode,
        retryAfter: info.retryAfter,
      })
    } else if (status === 429) {
      logStructured('warn', 'rate_limit', {
        requestId, method, route, status, durationMs,
        stage: info.stage || 'rate-limit',
        code: info.code,
        retryAfter: info.retryAfter,
      })
    }
    for (const degradation of c.get('degradations') || []) {
      const count = recordDegradation(degradation.reason)
      logStructured('warn', 'degraded', {
        requestId, method, route, status, durationMs,
        stage: degradation.stage, reason: degradation.reason, count,
      })
    }
  })
  app.use('*', async (c, next) => {
    // 响应一律不缓存，避免代理层把登录态相关的数据缓存下来。
    // 原始流响应（/file 成功）会自行重建 Response 并补安全头。
    c.header('Cache-Control', 'no-store')
    // 基础加固：MIME 嗅探关闭、referrer 不外泄（接口域名不该出现在下游站点的来源里）
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    await next()
  })
  app.use('*', backendRequestPolicy(publicBackendOrigin))
  app.use('*', backendCors(allowedOrigins))

  app.get('/api/health', (c) =>
    c.json({ success: true, data: { ok: true, now: new Date().toISOString() } }),
  )

  // readiness 只返回通用状态，不泄露路径、绑定 ID 或内部错误；结果短时缓存。
  app.get('/api/ready', async (c) => {
    const ok = await readiness()
    if (!ok) {
      c.set('logError', { stage: 'ready', code: 'NOT_READY' })
      return c.json({ success: false, msg: '服务尚未就绪' }, 503)
    }
    return c.json({ success: true, data: { ok: true } })
  })

  // 公开仓库不需要学校登录态，也不访问会话存储；匿名入口带来源准入与限速。
  app.route('/api/sources', createSourcesRoutes({ allowedOrigins }))

  // 业务接口与会话都依赖存储，没注入就不挂——而不是挂上去每次都 401。
  if (getSessionStore) {
    const ucloudSessions = createUcloudSessionManager({ getSessionStore })
    const submissionIntents = createSubmissionIntentManager({ getSessionStore })
    app.route('/api/sources/byrdocs', createByrdocsRoutes({ getSessionStore, allowedOrigins }))
    app.route('/api', createApiRoutes({ getSessionStore, ucloudSessions, submissionIntents }))
    app.route('/api', createAuthRoutes({ getSessionStore, frontendUrl, allowedOrigins, ucloudSessions }))
    if (business) {
      app.route('/api', createClassesRoutes({ getSessionStore, getBusinessService: business }))
      app.route('/api/agent', createAgentRoutes({ getSessionStore, getBusinessService: business }))
    }
  }

  mountProxyRoutes(app, { allowedOrigins, fileLimits })

  app.notFound((c) => c.json({ success: false, msg: '接口不存在',
    ...(c.req.path.startsWith('/api/agent/v1/') ? { code: 'RESOURCE_NOT_FOUND' } : {}),
  }, 404))
  app.onError((error, c) => {
    if (error instanceof ApiError) {
      const body = { ...error.body }
      if (c.req.path.startsWith('/api/agent/v1/')) {
        body.code ||= ({ 400: 'INVALID_INPUT', 401: 'INVALID_API_KEY', 403: 'INSUFFICIENT_SCOPE', 404: 'RESOURCE_NOT_FOUND',
          409: 'IDEMPOTENCY_CONFLICT', 413: 'BODY_TOO_LARGE', 429: 'RATE_LIMITED', 502: 'UPSTREAM_UNAVAILABLE', 503: 'TEMPORARILY_UNAVAILABLE' })[error.status] || 'INTERNAL_ERROR'
        if (error.status === 429) body.retryAfter ||= 60
      }
      c.set('logError', {
        stage: error.stage,
        code: body.code || error.code,
        upstreamStatus: error.upstreamStatus,
        upstreamCode: error.upstreamCode,
        retryAfter: body.retryAfter,
      })
      if (body.retryAfter) c.header('Retry-After', String(body.retryAfter))
      return c.json(body, error.status)
    }
    // 不记录原始异常对象/message（可能含上游地址或用户输入），只记录路由模板与状态。
    c.set('logError', { code: 'INTERNAL_ERROR' })
    return c.json({ success: false, msg: '服务器内部错误，请稍后再试' }, 500)
  })

  return app
}
