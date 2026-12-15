/** 服务端会话有效期策略（Node / Workers 共用，不依赖平台 API）。 */
// 服务端会话 7 天；探活/业务成功时滑动续期，30 天绝对上限。
// 上游会话可能提前失效，届时提示重新登录即可。
export const SESSION_TTL_MS = 7 * 86400000
// 滑动续期的绝对上限：无论怎么活跃，距创建 30 天必须重新登录——
// 被盗 sessionId 的最长有效窗口要有硬顶
export const SESSION_ABSOLUTE_MS = 30 * 86400000
// 剩余时间低于 6 天才滑动：每次成功请求都回写是写放大（KV 按天配额），
// 这样每天最多滑一次，剩余充足时零写入
export const SESSION_SLIDE_BELOW_MS = 6 * 86400000

export function expiresAt(now = Date.now()) {
  return now + SESSION_TTL_MS
}

/**
 * 滑动续期（纯函数，不碰存储）：会话被正常使用且剩余不足 6 天时，把过期
 * 时间推到 min(现在+7天, 创建起 30 天绝对上限)。调用方比较返回值与入参
 * 的引用决定是否回写 store（与 token/cookie 刷新合并成一次写）。
 *
 * 老会话（滑动机制上线前建的）没有 createdAt：按 expiresAt-7天 补推，
 * 绝对上限从此刻起算，不会被无限续。
 * @returns {object} 无需续期时原样返回入参引用，否则返回带新 expiresAt 的副本
 */
export function slideSessionExpiry(session) {
  const now = Date.now()
  const createdAt = Number.isFinite(session.createdAt) ? session.createdAt : session.expiresAt - SESSION_TTL_MS
  if (session.expiresAt - now >= SESSION_SLIDE_BELOW_MS) return session
  const expiresAt = Math.min(now + SESSION_TTL_MS, createdAt + SESSION_ABSOLUTE_MS)
  if (expiresAt <= session.expiresAt) return session
  return { ...session, createdAt, expiresAt }
}
