import { Hono } from 'hono'
import { ApiError, readJson, withDeadline } from '../http.js'
import { isAdmitted } from '../admission.js'
import { fetchWithTimeout } from '../upstream.js'
import { CAS_CLIENTS, casAuthenticate, casClientRedirect, mergeCookies } from '../services/cas.js'
import { getUserInfo, loginUcloudWithTicket } from '../services/ucloud.js'
import { createUcloudSessionManager } from '../services/ucloud-session.js'
import { loginJwgl, loginJwglWithTicket, validateJwglSession } from '../services/jwgl.js'
import { loginJwglweixin, validateWeixinSession } from '../services/jwglweixin.js'
import { createLoginRateLimiter, createRequestRateLimiter } from '../rate-limit.js'
import { deleteSessionIfUnchanged, revokeSession, persistSession, activeSessionFromUpdate } from '../session-guard.js'
import { expiresAt, slideSessionExpiry } from '../session-policy.js'
import { withUserAgent } from '../user-agent.js'
import { byrdocsSessionKey, loginByrdocs, saveByrdocsSession } from '../services/byrdocs.js'
import { logRequest, markDegraded } from '../log-redact.js'

export { slideSessionExpiry }

const UCLOUD_SERVICE = 'https://ucloud.bupt.edu.cn'

// /wecom/start 时把前端地址存进这个 cookie，callback 时读出来
const FRONTEND_COOKIE = 'bupt-week-frontend'
// /wecom/start 时把 CAS 的 state 存进这个 cookie，callback 时必须对上。
// 一次性绑定：证明这次回流确实由我们发起、且发生在同一个浏览器里。
const WECOM_STATE_COOKIE = 'bupt-week-wecom-state'
const JWGL_SERVICE = 'https://jwgl.bupt.edu.cn/'

// 匿名企微 start 每次都会写一条一次性上下文；给单实例设日上限，避免耗尽
// Workers KV 免费写配额并把所有登录一起拖垮（密码登录不受影响）。
const WECOM_DAILY_LIMIT = 300

function newSessionId() {
  return crypto.randomUUID()
}

/**
 * 用一次 CAS 认证同时登两个系统。
 *
 * 关键在 Cookie 罐：第一次认证建立 CASTGC（SSO 会话），第二次用同一个 Cookie
 * 请求另一个 service 的 ticket，CAS 直接给、不重新认证。这就是"统一登录"——
 * 两个系统共用同一套统一身份认证（实测见 docs/unified-login-plan.md）。
 *
 * 教务侧的数据源优先级（2026-10-24 起）：
 *   1. 移动教务 jwglweixin（主源：公网可达，token 登录不走 CAS）
 *   2. 教务处 jwgl（回退：CAS ticket 路径【待验证】→ encodeInp 老登录）
 * 全部失败时降级（云邮照常登录、教务 null）：
 *   - 移动教务报密码错（401）→ jwglPasswordNeeded，提示教务密码可能与统一
 *     身份密码不同，前端给补填入口
 *   - jwgl-connect（网络不可达）→ 校园网场景文案
 */
async function loginBothSystems({ username, password, fetchImpl = fetch }) {
  // 第一次：云邮。这次会真正校验学号密码。
  const ucloudCas = await casAuthenticate({ username, password, service: UCLOUD_SERVICE, fetchImpl })
  const ucloud = await loginUcloudWithTicket(ucloudCas.ticket, { username, fetchImpl })

  // 第二次：教务。先试移动教务。
  let jwgl
  let jwglVia = 'weixin'
  let jwglMessage = ''
  let jwglPasswordNeeded = false
  try {
    jwgl = { kind: 'jwglweixin', ...(await loginJwglweixin({ username, password, fetchImpl })) }
  } catch (weixinError) {
    // 401 = 密码不匹配（教务密码 ≠ 统一身份密码）；502 = 移动教务不可达。
    // 两种都要继续试 jwgl——校内可能 jwglweixin 故障，校外密码不同但校内可回退。
    const passwordWrong = weixinError.status === 401
    jwglVia = 'cas'
    try {
      const jwglCas = await casAuthenticate({
        username,
        password,
        service: JWGL_SERVICE,
        fetchImpl: reuseCookies(fetchImpl, ucloudCas.cookies),
      })
      jwgl = { kind: 'jwgl', ...(await loginJwglWithTicket(jwglCas.ticket, fetchImpl)) }
    } catch {
      jwglVia = 'legacy'
      try {
        jwgl = { kind: 'jwgl', ...(await loginJwgl({ username, password, fetchImpl })) }
      } catch (legacyError) {
        const unreachable = legacyError.stage === 'jwgl-connect'
        if (unreachable || (passwordWrong && legacyError.status === 401)) {
          return {
            ucloud,
            jwgl: null,
            jwglVia: 'unavailable',
            jwglMessage: passwordWrong
              ? '教务登录失败：教务系统密码可能与统一身份密码不同。作业功能不受影响；可在课表页补填教务密码。'
              : legacyError.message,
            jwglPasswordNeeded: passwordWrong,
          }
        }
        throw legacyError
      }
    }
  }

  return { ucloud, jwgl, jwglVia, jwglMessage, jwglPasswordNeeded }
}

/**
 * 包一层 fetch，把上一次 CAS 认证的 Cookie 并进请求。
 *
 * CAS 的 SSO 会话（CASTGC）就存在这些 Cookie 里。第二次请求带上它，
 * CAS 才会认"这人已经登过了"，直接签发新 ticket。
 *
 * 合并而不是覆盖：请求自带的 Cookie（新流程自己的 JSESSIONID，与 execution
 * 配对）优先，上次认证留下的 SSO Cookie 补位。直接覆盖会让两个流程的
 * JSESSIONID 错位，CAS 拒掉表单、静默回退到老登录。
 */
function reuseCookies(fetchImpl, cookies) {
  if (!cookies) return fetchImpl
  return async (url, options = {}) => {
    const headers = new Headers(options.headers)
    const merged = mergeCookies(cookies, headers.get('Cookie') || '')
    if (merged) headers.set('Cookie', merged)
    return fetchImpl(url, { ...options, headers })
  }
}

export function createAuthRoutes({ getSessionStore, frontendUrl = '', allowedOrigins = [], ucloudSessions = null }) {
  const routes = new Hono()
  const ucloudSessionManager = ucloudSessions || createUcloudSessionManager({ getSessionStore })
  const limitLogin = createLoginRateLimiter()
  const limitWecomStart = createRequestRateLimiter({ maxRequests: 30 })
  const limitWecomCallback = createRequestRateLimiter({ maxRequests: 60, windowMs: 10 * 60_000 })

  let wecomDay = ''
  let wecomDailyCount = 0

  function requireAdmitted(c) {
    // 同源自托管时前端与后端 origin 相同，即使 CORS_ORIGINS 留空也应放行本站请求。
    const ownOrigin = c.get('backendOrigin')
    const admittedOrigins = ownOrigin && !allowedOrigins.includes(ownOrigin)
      ? [...allowedOrigins, ownOrigin]
      : allowedOrigins
    if (!isAdmitted(c.req.raw, admittedOrigins, c.get('localDevelopment'))) {
      throw new ApiError(403, '来源不在白名单内，拒绝该请求')
    }
  }

  function requireJson(c) {
    const type = (c.req.header('Content-Type') || '').trim()
    if (!/^application\/json(?:\s*;|$)/i.test(type)) {
      throw new ApiError(415, { stage: 'content-type', msg: '请求体必须是 JSON（application/json）' })
    }
  }

  function admittedLogin(handler) {
    const limited = limitLogin(handler)
    return (c) => {
      requireAdmitted(c)
      return limited(c)
    }
  }

  function consumeWecomBudget() {
    const now = new Date()
    const day = now.toISOString().slice(0, 10)
    if (day !== wecomDay) {
      wecomDay = day
      wecomDailyCount = 0
    }
    if (wecomDailyCount >= WECOM_DAILY_LIMIT) {
      const nextDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
      throw new ApiError(429, {
        stage: 'rate-limit',
        msg: '企业微信识别今日次数已达上限，请使用学号密码登录',
        retryAfter: Math.max(1, Math.ceil((nextDay - now.getTime()) / 1000)),
      })
    }
    wecomDailyCount += 1
  }

  // ── 统一登录 ──────────────────────────────────────────────────────────────

  routes.post('/auth/login', admittedLogin(async (c) => {
    requireJson(c)
    const { username, password } = await readJson(c.req.raw)
    const { ucloud, jwgl, jwglVia, jwglMessage, jwglPasswordNeeded } = await loginBothSystems({ username, password })
    if (jwglVia !== 'weixin') markDegraded(c, `jwgl-${jwglVia}`, 'auth-login')
    const store = getSessionStore()
    const ucloudSessionId = newSessionId()

    await store.set(ucloudSessionId, {
      kind: 'ucloud',
      ...ucloud,
      createdAt: Date.now(),
      expiresAt: expiresAt(),
    })


    // 教务侧降级（jwgl 为 null）时不建会话。凭证形态按数据源分两种：
    // jwglweixin（token）/ jwgl（Cookie 罐），消费方按 kind 分流。
    let jwglSessionId = null
    if (jwgl) {
      jwglSessionId = newSessionId()
      await store.set(jwglSessionId, {
        kind: jwgl.kind,
        ...(jwgl.kind === 'jwglweixin' ? { token: jwgl.token } : { cookies: jwgl.cookies }),
        username,
        createdAt: Date.now(),
        expiresAt: expiresAt(),
      }).catch(async () => {
        await revokeSession(store, ucloudSessionId)
        throw new ApiError(503, '教务会话保存失败，请重试')
      })
    }

    const byrdocs = {}
    try {
      const token = await withDeadline(3000, () => loginByrdocs({ username, password }))
      const current = await store.get(ucloudSessionId)
      if (!current || current.kind !== 'ucloud') throw new Error('会话已退出')
      if (await saveByrdocsSession(store, ucloudSessionId, token)) byrdocs.token = token
      else throw new Error('会话已退出')
    } catch {
      byrdocs.message = 'BYR Docs 暂未连接，可在添加源页补充连接；课表和作业不受影响'
      markDegraded(c, 'byrdocs-unavailable', 'auth-login')
    }

    return c.json({
      success: true,
      data: {
        ucloud: { sessionId: ucloudSessionId, username: ucloud.username, realName: ucloud.realName },
        // 教务侧降级时为 null（jwglMessage 说明原因），前端据此呈现「仅云邮可用」
        jwgl: jwgl ? { sessionId: jwglSessionId, username } : null,
        // 方便排查：移动教务 / 教务处 CAS / 老登录 / 全部不可达
        jwglVia,
        byrdocs: { ready: Boolean(byrdocs.token), message: byrdocs.message || '' },
        ...(jwglMessage ? { jwglMessage } : {}),
        ...(jwglPasswordNeeded ? { jwglPasswordNeeded } : {}),
        expiresAt: expiresAt(),
      },
    })
  }))

  // ── 云邮（保留单系统入口，便于单独调试） ─────────────────────────────────

  routes.post('/ucloud/login', admittedLogin(async (c) => {
    requireJson(c)
    const { username, password } = await readJson(c.req.raw)
    const { ticket } = await casAuthenticate({ username, password, service: UCLOUD_SERVICE })
    const result = await loginUcloudWithTicket(ticket, { username })

    const sessionId = newSessionId()
    await getSessionStore().set(sessionId, { kind: 'ucloud', ...result, createdAt: Date.now(), expiresAt: expiresAt() })

    return c.json({
      success: true,
      data: { sessionId, username: result.username, realName: result.realName, expiresAt: expiresAt() },
    })
  }))

  routes.post('/ucloud/session', async (c) => {
    const { sessionId } = await readJson(c.req.raw)
    const store = getSessionStore()
    const session = await store.get(sessionId)

    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    let active = null
    try {
      await getUserInfo(session.accessToken)
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error
      const result = await ucloudSessionManager.refresh(sessionId, { failedAccessToken: session.accessToken })
      if (result.error) throw result.error
      if (!result.session) {
        throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
      }
      active = result.session
    }

    if (!active) {
      // 探活成功也要确认会话没有被并发登出/滑动续期（P0-1）
      const updated = await persistSession(store, sessionId, session, slideSessionExpiry)
      active = activeSessionFromUpdate(updated, {
        stage: 'ucloud-auth',
        goneMsg: '云邮登录已退出，请重新登录',
        storageStage: 'oauth-refresh-persist',
        storageMsg: '续期保存失败，请稍后重试',
      })
    }
    if (active?.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已退出，请重新登录' })
    }

    return c.json({
      success: true,
      data: {
        sessionId,
        username: active.username,
        realName: active.realName,
        expiresAt: active.expiresAt,
      },
    })
  })

  routes.post('/ucloud/logout', async (c) => {
    const { sessionId } = await readJson(c.req.raw)
    const store = getSessionStore()
    // 只删自己的会话键：logout 不带任何身份证明，见键就删等于给所有人一个
    // 匿名删键接口——Node 入口下班级数据（class:*/code:*/user:*）与会话
    // 同库，会被整键抹掉。删不存在的键保持幂等成功。
    const session = typeof sessionId === 'string' ? await store.get(sessionId) : null
    if (session?.kind === 'ucloud') {
      // 先清派生凭证再清主会话：并发的 BYR 补连若检查到主会话仍有效，派生键也已有
      // 墓碑挡住写入，不会出现「主会话已注销但派生凭证写回」的窗口。
      await revokeSession(store, byrdocsSessionKey(sessionId))
      await revokeSession(store, sessionId)
      ucloudSessionManager.forget(sessionId)
    }
    return c.json({ success: true })
  })

  // ── 教务处 ───────────────────────────────────────────────────────────────

  routes.post('/jwgl/login', admittedLogin(async (c) => {
    requireJson(c)
    const { username, password } = await readJson(c.req.raw)
    const result = await loginJwgl({ username, password })

    const sessionId = newSessionId()
    await getSessionStore().set(sessionId, {
      kind: 'jwgl',
      cookies: result.cookies,
      username: result.username,
      createdAt: Date.now(),
      expiresAt: expiresAt(),
    })

    return c.json({ success: true, data: { sessionId, username: result.username, expiresAt: expiresAt() } })
  }))

  routes.post('/jwgl/session', async (c) => {
    const { sessionId } = await readJson(c.req.raw)
    const store = getSessionStore()
    const session = await store.get(sessionId)

    if (!session || (session.kind !== 'jwgl' && session.kind !== 'jwglweixin')) {
      throw new ApiError(401, { stage: 'jwgl-auth', msg: '教务登录已过期，请重新登录' })
    }

    if (session.kind === 'jwglweixin') {
      try {
        await validateWeixinSession({ token: session.token })
      } catch (error) {
        if (error.status === 401) await deleteSessionIfUnchanged(store, sessionId, session)
        throw error
      }
      const slid = slideSessionExpiry(session)
      const active = slid === session ? session : activeSessionFromUpdate(
        await persistSession(store, sessionId, session, slideSessionExpiry),
        { stage: 'jwgl-auth', goneMsg: '教务登录已退出，请重新登录' },
      )
      return c.json({
        success: true,
        data: { sessionId, username: session.username, expiresAt: active.expiresAt },
      })
    }

    let cookies
    try {
      cookies = await validateJwglSession(session.cookies)
    } catch (error) {
      if (error.status === 401) await deleteSessionIfUnchanged(store, sessionId, session)
      throw error
    }

    // Cookie 刷新与滑动续期合并成至多一次回写
    let active = slideSessionExpiry(cookies !== session.cookies ? { ...session, cookies } : session)
    if (active !== session) {
      const updated = await persistSession(store, sessionId, session, (current) => {
        if (current.cookies !== session.cookies) return slideSessionExpiry(current)
        const withCookies = cookies !== current.cookies ? { ...current, cookies } : current
        return slideSessionExpiry(withCookies)
      })
      active = activeSessionFromUpdate(updated, { stage: 'jwgl-auth', goneMsg: '教务登录已退出，请重新登录' })
    }

    return c.json({
      success: true,
      data: { sessionId, username: session.username, expiresAt: active.expiresAt },
    })
  })

  /**
   * 补填教务密码：统一登录假定教务密码=统一身份密码，不同的人在这里补。
   *
   * 用云邮会话鉴权（能拿出有效云邮会话就是本人），拿会话里的学号 + 用户补填
   * 的密码登移动教务。密码只在这一次请求里用，不落任何存储。
   */
  routes.post('/auth/jwglweixin/password', admittedLogin(async (c) => {
    requireJson(c)
    const { sessionId, password } = await readJson(c.req.raw)
    const store = getSessionStore()
    const session = await store.get(sessionId)

    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const { token } = await loginJwglweixin({ username: session.username, password })

    const jwglSessionId = newSessionId()
    await store.set(jwglSessionId, {
      kind: 'jwglweixin',
      token,
      username: session.username,
      createdAt: Date.now(),
      expiresAt: expiresAt(),
    })

    return c.json({
      success: true,
      data: { sessionId: jwglSessionId, username: session.username, expiresAt: expiresAt() },
    })
  }))

  routes.post('/jwgl/logout', async (c) => {
    const { sessionId } = await readJson(c.req.raw)
    const store = getSessionStore()
    // 同 /ucloud/logout：只删 kind 匹配的教务会话，不给匿名删任意键的口子
    const session = typeof sessionId === 'string' ? await store.get(sessionId) : null
    if (session?.kind === 'jwgl' || session?.kind === 'jwglweixin') await revokeSession(store, sessionId)
    return c.json({ success: true })
  })

  // ── 企业微信 / 微信内自动识别 ─────────────────────────────────────────────

  /**
   * 第一步：把浏览器送去做企业微信识别。
   *
   * 做法见 docs/unified-login-plan.md 候选 A：
   *   1. 请 CAS 生成 mc-wx 跳转（service=云邮），拿到带 CAS state 的 app.bupt URL
   *   2. 只把该 URL 的 redirect 换成本站 callback，state 原样保留
   *      —— state 才是 CAS 认的凭证，redirect 在 app.bupt 侧、可以换（实测）
   *   3. 302 浏览器去那个地址
   *
   * 用户在微信里会被企业微信自动识别，无需再输学号密码。
   */
  // 匿名入口但每次命中都写一条 KV + 打一次上游 CAS：按来源限请求次数。
  // 没有这道闸，约 1 rps 跑 17 分钟就能把 KV 每日免费写配额（1000 次）耗尽，
  // 之后所有用户的登录（store.set 同步抛错）一起 500。
  const limitedWecomStart = limitWecomStart(async (c) => {
    consumeWecomBudget()
    const { redirectUrl, state, cookies: casCookies } = await casClientRedirect({
      clientName: CAS_CLIENTS.wecom,
      service: UCLOUD_SERVICE,
    })

    // CAS 的 TST state 绑定在发起 clientredirect 的那个会话上（实测：拿同一个
    // state 换个会话提交 code，CAS 只回登录表单，票据永远换不出来——这是
    // 真机 wecom-no-ticket 的根因）。把这次匿名 CAS 会话按 state 键控暂存，
    // callback 换票据时带回去；15 分钟 TTL，用完即删。里面没有用户身份
    // （此时用户还没被 CAS 认识），keyed by CAS 签发的随机 state。
    if (state) {
      await getSessionStore().set(`wecomctx:${state}`, {
        cookies: casCookies,
        expiresAt: Date.now() + 900_000,
      })
    }

    const target = new URL(redirectUrl)
    target.searchParams.set('redirect', `${c.get('backendOrigin')}/api/auth/wecom/callback`)

    const response = c.redirect(target.toString())

    // 一次性绑定：把 CAS 的 state 记进 HttpOnly cookie，callback 必须对上。
    // state 是 CAS 签发的随机值（猜不出），cookie 只在我们的域名上——
    // 这条链把「回流的 code/state」钉死在「我们发起的 start」和同一个浏览器上。
    if (state) {
      response.headers.append(
        'Set-Cookie',
        `${WECOM_STATE_COOKIE}=${encodeURIComponent(state)}; Path=/api/auth/wecom; HttpOnly; SameSite=Lax; Secure; Max-Age=900`,
      )
    }

    // 前端地址只在 Referer 命中白名单时才记 cookie。Referer 任何页面都能伪造——
    // 无条件信任等于允许把登录结果（URL 里带着 sessionId）302 到任意地址。
    // 此刻用户从我们页面点进来，Referer 是可信的，但只信白名单里的那些。
    // 配了 FRONTEND_URL 时它优先，这里不用记。
    if (!frontendUrl) {
      const refererOrigin = whitelistedRefererOrigin(c.req.header('Referer') || '', allowedOrigins)
      if (refererOrigin) {
        response.headers.append(
          'Set-Cookie',
          `${FRONTEND_COOKIE}=${encodeURIComponent(refererOrigin)}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=900`,
        )
      }
    }
    return response
  })
  routes.get('/auth/wecom/start', (c) => {
    requireAdmitted(c)
    return limitedWecomStart(c)
  })

  /**
   * 第二步：接收 app.bupt 回流的 code + CAS state。
   *
   * 带着这两个参数请求 CAS 的 mc-wx 登录页，CAS 校验 state、拿 code 换身份，
   * 然后 302 到 service?ticket=ST-xxx——ticket 就在那个 Location 里，我们读得到。
   *
   * 成功后 302 回前端，把 sessionId 放在 fragment 里（不进 Referer）。
   */
  // 回调来自 app.bupt 跳转，Referer 不是前端白名单，因此不套 isAdmitted；
  // 用 state cookie + 服务端一次性上下文 + 按 IP 限速约束。
  routes.get('/auth/wecom/callback', limitWecomCallback(async (c) => {
    const code = c.req.query('code') || ''
    const state = c.req.query('state') || ''

    if (!code || !state) {
      return redirectToFrontend(c, frontendUrl, '#/login?error=wecom-cancelled', [expireStateCookie()])
    }

    // start 时种下的 state cookie 必须与回流参数一致，否则这次回流不是我们
    // 发起的流程（或换了浏览器），拒绝——不校验的话任何人都能拿自己的
    // code/state 打到我们 callback，把别人的 sessionId 塞进受害者浏览器。
    const boundState = readCookie(c, WECOM_STATE_COOKIE)
    if (!boundState || boundState !== state) {
      logRequest(c, 'warn', 'wecom_callback', {
        status: 302, stage: 'wecom-callback', reason: 'state-mismatch',
      })
      return redirectToFrontend(c, frontendUrl, '#/login?error=wecom-state', [expireStateCookie()])
    }

    // 取回 start 时暂存的 CAS 会话（与这个 state 绑定的那个），用它换票据。
    // 没有上下文说明不是本实例发起的 start（或已过期/已用过），不得继续打 CAS；
    // 这样裸请求即使伪造匹配的 state cookie 也不能无限放大上游请求。
    const store = getSessionStore()
    const ctxKey = `wecomctx:${state}`
    let ctx = null
    try {
      ctx = await store.get(ctxKey)
    } catch {
      // 存储异常按缺少上下文处理
    }
    if (!ctx) {
      logRequest(c, 'warn', 'wecom_callback', {
        status: 302, stage: 'wecom-callback', reason: 'ctx-missing',
      })
      return redirectToFrontend(c, frontendUrl, '#/login?error=wecom-state', [expireStateCookie()])
    }
    await store.delete(ctxKey).catch(() => {})
    const casCookies = typeof ctx.cookies === 'string' ? ctx.cookies : ''

    const loginUrl = `https://auth.bupt.edu.cn/authserver/login?client_name=${CAS_CLIENTS.wecom}`
      + `&code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`

    let response
    try {
      ({ response } = await fetchWithTimeout(
        reuseCookies(fetch, casCookies),
        loginUrl,
        withUserAgent({ redirect: 'manual' }),
        { timeoutMs: 25_000, read: 'none' },
      ))
    } catch {
      return redirectToFrontend(c, frontendUrl, '#/login?error=wecom-connect', [expireStateCookie()])
    }

    const location = response.headers.get('location') || ''
    await response.body?.cancel().catch(() => {})
    let ticket = ''
    if (location) {
      try {
        ticket = new URL(location).searchParams.get('ticket') || ''
      } catch {
        ticket = ''
      }
    }

    if (!ticket) {
      // 修复会话绑定后仍走到这里：code 已过期，或 CAS 对这次交换另有要求。
      logRequest(c, 'warn', 'wecom_callback', {
        status: 302, stage: 'wecom-callback', reason: 'no-ticket', upstreamStatus: response.status,
      })
      return redirectToFrontend(c, frontendUrl, '#/login?error=wecom-no-ticket', [expireStateCookie()])
    }

    const ucloud = await loginUcloudWithTicket(ticket)
    const sessionId = newSessionId()
    await store.set(sessionId, { kind: 'ucloud', ...ucloud, createdAt: Date.now(), expiresAt: expiresAt() })

    return redirectToFrontend(
      c,
      frontendUrl,
      `#/login?wecom=ok&sessionId=${encodeURIComponent(sessionId)}`,
      [expireStateCookie()],
    )
  }))

  return routes
}

/**
 * 从 Referer 提取前端 origin；只在命中 CORS 白名单时返回，其余返回空串。
 *
 * Referer 是任何页面都能带的头，不能直接当可信输入——攻击者页面带上自己的
 * Referer 打 start，就能让 callback 把 sessionId 302 到他的域名。
 */
function whitelistedRefererOrigin(referer, allowedOrigins) {
  if (!referer) return ''
  try {
    const origin = new URL(referer).origin
    return allowedOrigins.includes(origin) ? origin : ''
  } catch {
    return ''
  }
}

/** 让 state cookie 立即过期。callback 无论成败都带上一条，一次性使用。 */
function expireStateCookie() {
  return `${WECOM_STATE_COOKIE}=; Path=/api/auth/wecom; Max-Age=0`
}

/**
 * 前端地址。企业微信流程最后要跳回前端。
 *
 * 取值优先级：环境变量 FRONTEND_URL > /wecom/start 时留下的 cookie。
 *
 * **不能用回调时的 Referer 推断。** 走到 callback 这一步，用户是从
 * app.bupt.edu.cn 跳回来的，Referer 是 app.bupt 而不是我们的前端——
 * 拿它当前端地址会把用户弹回 app.bupt。这是个实际踩过的坑。
 *
 * 两者都没有时返回空字符串，由调用方给出明确提示，而不是猜一个地址把用户
 * 送去一个 404 页面。
 */
function frontendOrigin(context, configured) {
  if (configured) return configured.replace(/\/+$/, '') + '/'

  const cookie = readCookie(context, FRONTEND_COOKIE)
  if (cookie) {
    try {
      return `${new URL(cookie).origin}/`
    } catch {
      // cookie 内容不可解析就往下走
    }
  }
  return ''
}

function readCookie(context, name) {
  const raw = context.req.header('Cookie') || ''
  for (const part of raw.split(';')) {
    const [key, ...value] = part.trim().split('=')
    if (key === name) {
      try {
        return decodeURIComponent(value.join('='))
      } catch {
        // 畸形百分号转义：当没这个 cookie 走既有兜底，别让回调 500
        return ''
      }
    }
  }
  return ''
}

/**
 * 跳回前端。拿不到前端地址时返回一段明确的文字，而不是拼一个坏 URL 把用户
 * 送到 404 页面——那种失败看起来像站点挂了，实际只是没配地址。
 *
 * @param {string[]} setCookies 额外要下发的 Set-Cookie（如清掉 state cookie）
 */
function redirectToFrontend(context, configured, hash, setCookies = []) {
  const origin = frontendOrigin(context, configured)
  const response = origin
    ? context.redirect(`${origin}${hash}`)
    : context.html(
        '<!DOCTYPE html><meta charset="utf-8"><title>登录完成</title>'
        + '<body style="font-family:system-ui;padding:2rem;line-height:1.7">'
        + '<h2>企业微信登录已完成</h2>'
        + '<p>但没能确定要跳回哪个页面。请手动打开站点首页，登录态已生效。</p>'
        + '<p style="color:#888;font-size:.85rem">'
        + '如果这是你自己部署的实例，在后端设置 FRONTEND_URL 环境变量即可自动跳回。'
        + '</p></body>',
      )
  for (const cookie of setCookies) {
    response.headers.append('Set-Cookie', cookie)
  }
  return response
}
