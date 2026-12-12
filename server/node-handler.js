import { isLoopbackAddress } from './request-policy.js'

/** Node 独有的代理信任边界；保持 Web API，不能引入 node:*。 */
export function createNodeHandler(app, { hostname, trustProxy }) {
  if (trustProxy && !isLoopbackAddress(hostname)) {
    throw new Error('TRUST_PROXY=1 要求 HOST 绑定回环 IP，不能在非回环监听上信任代理头')
  }
  return (request, env, ...rest) => {
    // Node 没有 Cloudflare 覆写，客户端提供的 CF-Connecting-IP 不可信。
    request.headers.delete('CF-Connecting-IP')
    const peer = env?.incoming?.socket?.remoteAddress
    const trusted = trustProxy && isLoopbackAddress(peer)
    const protocol = trusted ? (request.headers.get('X-Forwarded-Proto') || '').trim().toLowerCase() : ''
    return app.fetch(request, {
      ...env,
      clientIp: trusted ? request.headers.get('X-Real-IP') || peer : peer,
      trustedProxyProtocol: ['http', 'https'].includes(protocol) ? `${protocol}:` : '',
    }, ...rest)
  }
}
