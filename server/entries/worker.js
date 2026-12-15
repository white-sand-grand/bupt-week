import { createBackend } from '../app.js'
import { MemorySessionStore } from '../storage/memory.js'
import { KvSessionStore } from '../storage/kv.js'
import { DurableBusinessClient } from '../storage/durable-business.js'
import { logStructured } from '../log-redact.js'
export { BusinessObject } from '../storage/durable-business.js'

// 模块级缓存：同一 isolate 内的多个请求复用同一个应用实例与存储。
let cachedApp
const cachedStores = new Map()

function getStore(env, binding = 'SESSIONS') {
  if (cachedStores.has(binding)) return cachedStores.get(binding)

  let store
  if (env[binding]) {
    store = new KvSessionStore(env[binding])
  } else {
    // 没绑 KV 时退化为内存存储：功能可用，但 isolate 一回收数据就没了。
    // 真要用起来必须按 wrangler.toml 里的说明建好 KV namespace。
    logStructured('warn', 'worker_missing_binding', {
      stage: 'worker',
      reason: binding === 'SESSIONS' ? 'missing-sessions-binding' : 'missing-kv-binding',
    })
    store = new MemorySessionStore()
  }
  cachedStores.set(binding, store)
  return store
}

function parseOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
}

/**
 * Cloudflare Workers 入口。
 *
 * 与 entries/node.js 调用同一个 createBackend，server/ 下没有任何环境判断。
 * 两个入口唯一的差别就是注入哪种会话存储。
 */
export default {
  fetch(request, env, executionCtx) {
    if (!cachedApp) {
      try {
        cachedApp = createBackend({
          getSessionStore: () => getStore(env),
          // 班级与 Agent 授权共用强一致事务，学校会话仍单独使用 KV。
          getBusinessService: () => new DurableBusinessClient(env.BUSINESS),
          allowedOrigins: parseOrigins(env.CORS_ORIGINS),
          publicBackendOrigin: env.PUBLIC_BACKEND_ORIGIN || '',
          requirePublicOrigin: true,
          // 缺 SESSIONS 或 BUSINESS 绑定时 readiness 非 200（health 仍只作 liveness）。
          checkReadiness: () => Boolean(env.SESSIONS && env.BUSINESS),
          // 企业微信登录成功后跳回前端。必须是公网可达的地址。
          frontendUrl: env.FRONTEND_URL || '',
        })
      } catch (error) {
        // 配置错误只记录白名单字段名与错误码，不记录原始异常/配置值。
        const field = ['PUBLIC_BACKEND_ORIGIN', 'CORS_ORIGINS', 'FRONTEND_URL'].includes(error?.field)
          ? error.field
          : 'UNKNOWN'
        logStructured('error', 'worker_invalid_config', {
          stage: 'worker',
          code: 'INVALID_CONFIG',
          reason: `${field}-invalid`,
        })
        return Response.json({ success: false, msg: '后端配置错误，请联系站点维护者' }, {
          status: 503,
          headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' },
        })
      }
    }
    return cachedApp.fetch(request, env, executionCtx)
  },
}
