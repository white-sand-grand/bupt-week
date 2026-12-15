import { serve } from '@hono/node-server'
import { createBackend } from '../app.js'
import { FileBusinessStore, FileSessionStore } from '../storage/file.js'
import { createNodeHandler } from '../node-handler.js'
import { isLoopbackHostname } from '../request-policy.js'
import { logStructured } from '../log-redact.js'

const port = Number(process.env.PORT || 8787)
// 默认只绑回环。会话里存着上游 Cookie 和 token，不要暴露到局域网。
const hostname = process.env.HOST || '127.0.0.1'
// 部署在自控反向代理（nginx）后面时置 1：限流来源改用代理覆写的 X-Real-IP。
// 只能在「本机反代」场景开——直接对外时这个头客户端可以随便写。
const trustProxy = process.env.TRUST_PROXY === '1'
if (!['', '0', '1'].includes(process.env.TRUST_PROXY || '')) throw new Error('TRUST_PROXY 只能设置为 0 或 1')

const allowedOrigins = String(process.env.CORS_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

// 数据目录独立于发布目录（DATA_DIR；未设置时退回当前工作目录，兼容旧部署）。
// 会话与班级/Agent 授权分目录存放，学校凭证不复制到业务快照。
// 同一目录只由一个实例写入。
const dataDir = String(process.env.DATA_DIR || process.cwd()).replace(/[\\/]+$/, '')
const store = new FileSessionStore(`${dataDir}/.sessions.local`)
const businessStore = new FileBusinessStore(`${dataDir}/.business.local`, store)

const app = createBackend({
  getSessionStore: () => store,
  getClassStore: () => businessStore,
  allowedOrigins,
  publicBackendOrigin: process.env.PUBLIC_BACKEND_ORIGIN || '',
  requirePublicOrigin: process.env.NODE_ENV === 'production' || trustProxy || !isLoopbackHostname(hostname),
  // 企业微信登录成功后跳回前端；不设则按 Referer 推断
  frontendUrl: process.env.FRONTEND_URL || '',
})

serve({
  fetch: createNodeHandler(app, { hostname, trustProxy }),
  hostname,
  port,
}, () => {
  logStructured('info', 'server_listening', { port })
  if (allowedOrigins.length === 0) {
    logStructured('info', 'server_cors_not_configured', { reason: 'no-cors-origins' })
  }
})
