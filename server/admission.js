/**
 * 来源准入：请求只要带了 Origin 或 Referer，就必须命中白名单之一。
 *
 * 挡的是把本站公开代理/中继接口当免费外链挂到别的站点上（浏览器跨站引用
 * 一定带其一）。非浏览器的直连滥用它挡不住，那一层靠应用内限速加
 * Cloudflare 的 WAF 限速规则（见 docs/deployment.md）。
 * 只在入口已确认未配置公开 origin 的回环开发模式时直接放行。
 *
 * @param {Request} request
 * @param {string[]} allowedOrigins 配置允许的前端来源
 * @param {boolean} localDevelopment 由全局请求策略确认的开发模式，不从请求 Host 反推
 * @returns {boolean}
 */
export function isAdmitted(request, allowedOrigins, localDevelopment = false) {
  if (localDevelopment === true) return true

  const origin = request.headers.get('Origin')
  if (origin) return allowedOrigins.includes(origin)

  const referer = request.headers.get('Referer')
  if (referer) {
    try {
      return allowedOrigins.includes(new URL(referer).origin)
    } catch {
      return false
    }
  }
  return true
}
