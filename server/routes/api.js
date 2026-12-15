import { Hono } from 'hono'
import { ApiError, readJson } from '../http.js'
import { resolveResourceDownload } from '../services/resources.js'
import { fetchTimetable } from '../services/timetable.js'
import { fetchTimetableWeixin } from '../services/jwglweixin.js'
import {
  getAssignmentDetail,
  getAssignmentSubmitView,
  listAssignmentsWithCourses,
  listCourses,
  submitAssignment,
  uploadAssignmentAttachment,
} from '../services/assignments.js'
import { listCoursewareTree } from '../services/courseware.js'
import { createSubmissionIntentManager } from '../services/submission-intents.js'
import { slideSessionExpiry } from '../session-policy.js'
import { deleteSessionIfUnchanged, persistSession, activeSessionFromUpdate } from '../session-guard.js'
import { markDegraded } from '../log-redact.js'

/**
 * 本站自己的业务接口。
 *
 * 约定：sessionId 走请求体，不放在 query 里——query 会进访问日志和 Referer。
 */
export function createApiRoutes({ getSessionStore, ucloudSessions, submissionIntents = null }) {
  const routes = new Hono()
  const intentManager = submissionIntents || createSubmissionIntentManager({ getSessionStore })

  /**
   * 幂等读接口的 401 重试：最多刷新并重放一次，使用刷新后的新快照。
   * 非幂等接口（上传/提交）不得走这里。
   */
  async function retryOnUcloud401(sessionId, session, operation) {
    try {
      return { session, value: await operation(session) }
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401 || error.stage !== 'ucloud-auth') {
        throw error
      }
      const refreshed = await ucloudSessions.refresh(sessionId, { failedAccessToken: session.accessToken })
      if (refreshed.error) throw refreshed.error
      if (!refreshed.session) {
        throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
      }
      // 只重放一次；若再次 401 直接抛出，不再次刷新。
      return { session: refreshed.session, value: await operation(refreshed.session) }
    }
  }

  routes.post('/ucloud/resource/download', async (c) => {
    const { sessionId, resourceId } = await readJson(c.req.raw)

    const session = await getSessionStore().get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const { value: fileUrl } = await retryOnUcloud401(sessionId, session, (current) =>
      resolveResourceDownload({ token: current.accessToken, resourceId }),
    )

    return c.json({ success: true, data: { fileUrl } })
  })

  routes.post('/jwgl/timetable', async (c) => {
    const { sessionId, week, mode } = await readJson(c.req.raw)

    const store = getSessionStore()
    const session = await store.get(sessionId)
    if (!session || (session.kind !== 'jwgl' && session.kind !== 'jwglweixin')) {
      throw new ApiError(401, { stage: 'jwgl-auth', msg: '教务登录已过期，请重新登录' })
    }

    // 移动教务（主源）：token 会话，无 mode 概念（前端传来的固定值直接忽略）
    if (session.kind === 'jwglweixin') {
      let result
      try {
        result = await fetchTimetableWeixin({ token: session.token, week })
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          // 迟到的 401 不能删掉并发请求刚续期回写的会话（见 session-guard）
          await deleteSessionIfUnchanged(store, sessionId, session)
        }
        throw error
      }
      return c.json({ success: true, data: { timetable: result.timetable } })
    }

    let result
    try {
      result = await fetchTimetable({ cookies: session.cookies, week, mode })
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        await deleteSessionIfUnchanged(store, sessionId, session)
      }
      throw error
    }

    if (result.cookies !== session.cookies || slideSessionExpiry(session) !== session) {
      const updated = await persistSession(store, sessionId, session, (current) => {
        if (current.cookies !== session.cookies) return slideSessionExpiry(current)
        const withCookies = result.cookies !== current.cookies ? { ...current, cookies: result.cookies } : current
        return slideSessionExpiry(withCookies)
      })
      activeSessionFromUpdate(updated, { stage: 'jwgl-auth', goneMsg: '教务登录已退出，请重新登录' })
    }

    return c.json({ success: true, data: { timetable: result.timetable } })
  })

  routes.post('/ucloud/assignments', async (c) => {
    const { sessionId } = await readJson(c.req.raw)

    const store = getSessionStore()
    const session = await store.get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const status = {}
    const { session: active, value: records } = await retryOnUcloud401(sessionId, session, (current) => {
      for (const key of Object.keys(status)) delete status[key]
      return listAssignmentsWithCourses({ status, token: current.accessToken, userId: current.userId })
    })
    if (status.degraded) markDegraded(c, status.degraded.reason, 'ucloud-assignments')

    // 正常使用即续命：作业拉取成功说明会话活着，滑动续期（剩余充足时零写入）
    const slid = slideSessionExpiry(active)
    if (slid !== active) {
      const updated = await persistSession(store, sessionId, active, slideSessionExpiry)
      activeSessionFromUpdate(updated, { stage: 'ucloud-auth', goneMsg: '云邮登录已退出，请重新登录' })
    }

    return c.json({ success: true, data: { assignments: records, ...status } })
  })

  routes.post('/ucloud/assignment/detail', async (c) => {
    const { sessionId, assignmentId } = await readJson(c.req.raw)

    const session = await getSessionStore().get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const { value: detail } = await retryOnUcloud401(sessionId, session, (current) =>
      getAssignmentDetail({ token: current.accessToken, userId: current.userId, assignmentId }),
    )
    return c.json({ success: true, data: detail })
  })

  routes.post('/ucloud/assignment/submit-view', async (c) => {
    const { sessionId, assignmentId } = await readJson(c.req.raw)
    const store = getSessionStore()
    const session = await store.get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const { session: active, value: view } = await retryOnUcloud401(sessionId, session, (current) =>
      getAssignmentSubmitView({ token: current.accessToken, assignmentId }),
    )
    const slid = slideSessionExpiry(active)
    if (slid !== active) {
      const updated = await persistSession(store, sessionId, active, slideSessionExpiry)
      activeSessionFromUpdate(updated, { stage: 'ucloud-auth', goneMsg: '云邮登录已退出，请重新登录' })
    }
    return c.json({ success: true, data: { submitView: view } })
  })

  routes.post('/ucloud/assignment/upload', async (c) => {
    // 上传文件体是流式 multipart，sessionId 走专用头，不解析/缓冲整个文件，
    // 也不把这个会话标识转发给学校。
    const sessionId = c.req.header('X-BUPT-Session-Id') || ''
    const store = getSessionStore()
    const session = await store.get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const attachmentId = await uploadAssignmentAttachment({ token: session.accessToken, request: c.req.raw })
    const slid = slideSessionExpiry(session)
    // 附件已经传到学校：续期保存失败不能把成功结果改写成 401，否则用户重试会重复上传。
    if (slid !== session) await persistSession(store, sessionId, session, slideSessionExpiry)
    return c.json({ success: true, data: { attachmentId } })
  })

  routes.post('/ucloud/assignment/submit', async (c) => {
    const { sessionId, assignmentId, content = '', attachmentIds = [] } = await readJson(c.req.raw)
    const store = getSessionStore()
    const session = await store.get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }
    // 互斥键必须用服务端会话里的 userId；缺失直接拒绝，不退回 sessionId。
    if (!session.userId) {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮用户信息缺失，请重新登录' })
    }
    if (!assignmentId) throw new ApiError(400, '缺少作业 ID')
    if (typeof content !== 'string') throw new ApiError(400, '提交内容格式无效')
    if (!Array.isArray(attachmentIds) || attachmentIds.length > 100
      || attachmentIds.some((id) => typeof id !== 'string' || !id || id.length > 200)) {
      throw new ApiError(400, '附件列表格式无效')
    }

    const sessionCheck = async () => {
      const latest = await store.get(sessionId)
      return Boolean(latest && latest.kind === 'ucloud' && latest.userId === session.userId)
    }
    await submitAssignment({
      token: session.accessToken,
      userId: session.userId,
      assignmentId,
      content,
      attachmentIds,
      intents: intentManager,
      sessionId,
      sessionCheck,
    })
    const slid = slideSessionExpiry(session)
    // 学校已接受提交：之后无论会话是否被登出/续期冲突，都返回成功，不能改写成 401。
    if (slid !== session) await persistSession(store, sessionId, session, slideSessionExpiry)
    return c.json({ success: true, data: { submitted: true } })
  })

  /** 课件视图的课程下拉。作业回填用的是同一服务函数，形状 [{ id, name }]。 */
  routes.post('/ucloud/courses', async (c) => {
    const { sessionId } = await readJson(c.req.raw)

    const session = await getSessionStore().get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }

    const { value: courses } = await retryOnUcloud401(sessionId, session, (current) =>
      listCourses({ token: current.accessToken, userId: current.userId }),
    )
    return c.json({ success: true, data: { courses } })
  })

  /** 一门课的课件资料树。userId 从会话取，不信任前端传的。 */
  routes.post('/ucloud/courseware', async (c) => {
    const { sessionId, siteId } = await readJson(c.req.raw)

    const session = await getSessionStore().get(sessionId)
    if (!session || session.kind !== 'ucloud') {
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }
    if (!siteId) throw new ApiError(400, '缺少课程 ID')

    const { value: tree } = await retryOnUcloud401(sessionId, session, (current) =>
      listCoursewareTree({
        token: current.accessToken,
        siteId,
        userId: current.userId,
      }),
    )
    return c.json({ success: true, data: { tree } })
  })

  return routes
}
