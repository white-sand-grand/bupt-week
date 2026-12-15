import { ApiError } from './http.js'

function configError(message, field) {
  const error = new Error(message)
  error.field = field
  return error
}

function httpUrl(value, name) {
  try {
    if (typeof value !== 'string' || /[\s\\]/.test(value)) throw new Error()
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || !url.hostname || url.hostname.endsWith('.') || value.includes('?') || value.includes('#')) throw new Error()
    return url
  } catch {
    throw configError(`${name} 必须是有效的 HTTP(S) 地址，不能含凭证、查询参数或片段`, name)
  }
}

function pureOrigin(value, name) {
  const url = httpUrl(value, name)
  if (!/^https?:\/\/[^/]+$/i.test(value)) {
    throw configError(`${name} 只能填写协议、主机和可选端口，不能带路径或尾斜杠`, name)
  }
  return url.origin
}

export function validateBackendConfig({ publicBackendOrigin, allowedOrigins, frontendUrl, requirePublicOrigin }) {
  if (requirePublicOrigin && !publicBackendOrigin) {
    throw configError('生产环境必须配置 PUBLIC_BACKEND_ORIGIN', 'PUBLIC_BACKEND_ORIGIN')
  }
  return {
    publicBackendOrigin: publicBackendOrigin ? pureOrigin(publicBackendOrigin, 'PUBLIC_BACKEND_ORIGIN') : '',
    allowedOrigins: allowedOrigins.map((value) => pureOrigin(value, 'CORS_ORIGINS')),
    frontendUrl: frontendUrl ? httpUrl(frontendUrl, 'FRONTEND_URL').href : '',
  }
}

export function isLoopbackAddress(address = '') {
  const value = address.replace(/^::ffff:/i, '')
  return value === '::1' || /^127(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(value)
    && value.split('.').every((part) => Number(part) <= 255)
}

export function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '[::1]' || isLoopbackAddress(hostname)
}

function normalizedHost(value, protocol) {
  if (!value || /[\s/\\?#@]/.test(value)) return null
  try {
    const url = new URL(`${protocol}//${value}`)
    if (!url.hostname || url.hostname.endsWith('.')) return null
    // 允许大小写和显式默认端口；拒绝尾点、非常规 IP 写法等隐式别名。
    const lower = value.toLowerCase()
    if (lower !== url.host && lower !== `${url.hostname}:${protocol === 'https:' ? '443' : '80'}`) return null
    return url.host
  } catch {
    return null
  }
}

/** 在路由、预检、上游和存储之前建立可信 origin，来源准入不再自行信任 Host。 */
export function backendRequestPolicy(publicBackendOrigin) {
  const configured = publicBackendOrigin ? new URL(publicBackendOrigin) : null
  return async (c, next) => {
    const url = new URL(c.req.url)
    const header = c.req.header('Host')
    const host = normalizedHost(header || url.host, configured?.protocol || url.protocol)
    const sameHost = !header || normalizedHost(header, url.protocol) === normalizedHost(url.host, url.protocol)
    const loopback = isLoopbackHostname(url.hostname)
    // 部署脚本直连回环探活（liveness / readiness）；该例外不覆盖登录、文件或任何业务路径。
    const localHealth = loopback && (c.req.path === '/api/health' || c.req.path === '/api/ready')
      && ['GET', 'HEAD'].includes(c.req.method)
    if (!['http:', 'https:'].includes(url.protocol) || !host || !sameHost
      || (configured ? host !== configured.host && !localHealth : !loopback)) {
      throw new ApiError(403, '请求 Host 不在后端白名单内')
    }
    // 只有 Node 适配器在验证真实连接来源后才会注入此协议；不读取客户端转发头。
    const forwarded = c.env?.trustedProxyProtocol
    const ownProtocol = ['http:', 'https:'].includes(forwarded) ? forwarded : url.protocol
    c.set('backendOrigin', publicBackendOrigin || `${ownProtocol}//${url.host}`)
    c.set('localDevelopment', !configured && loopback)
    await next()
  }
}
