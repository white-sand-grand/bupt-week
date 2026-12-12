import { ApiError, limitedBody, withDeadline } from '../http.js'

const API_ORIGIN = 'https://apiucloud.bupt.edu.cn'
const BUSINESS_AUTH = 'Basic c3dvcmQ6c3dvcmRfc2VjcmV0'
const TENANT_ID = '000000'
const UCLOUD_ORIGIN = 'https://ucloud.bupt.edu.cn'
const UPLOAD_URL = `${API_ORIGIN}/blade-source/resource/upload/biz`

/**
 * 云邮作业。接口形状见 docs/api-reference.md §2.2–2.5（【实测】）。
 *
 * 字段语义（真实账号核对结论，比 api-reference §2.3 的早期记录更准）：
 * - status 是作业自身状态（2=进行中、3=已截止），与是否提交无关；
 * - assignmentStatus 才是本人提交状态（99=未提交、0=已提交、1=已批改）；
 * - submitTime 有值即已提交。三层判断都在前端 utils/deadline.js 里做。
 */

function authHeaders(token) {
  return {
    'Blade-Auth': token,
    Authorization: BUSINESS_AUTH,
    'Tenant-Id': TENANT_ID,
  }
}

async function requestJson(url, options, { stage, what }, fetchImpl = fetch) {
  let response
  let body
  try {
    await withDeadline(url.includes('submit-view') ? 15000 : 25000, async (signal) => {
      response = await fetchImpl(url, { ...options, signal })
      body = await response.json().catch(() => null)
    })
    if (response.status === 401) {
      // access_token 约 2 小时过期。这里报 401 让前端引导重新登录，
      // 而不是当成上游故障报 502。
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
    }
    if (!response.ok) {
      throw new ApiError(502, { stage, msg: `${what}失败（HTTP ${response.status}）` })
    }
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, { stage, msg: `无法连接云邮服务（${API_ORIGIN.replace(/^https?:\/\//, '')}）` })
  }

  if (!body || body.success === false || (body.code !== undefined && body.code !== 200)) {
    throw new ApiError(502, { stage, msg: `${what}失败：${body?.msg || '上游返回异常'}` })
  }
  return body
}

/**
 * 全量作业列表（不传 siteId 即全部课程，前端自己分组）。
 * @returns {Promise<Array>} records 原样透传——分级/排序是前端的职责（薄后端）
 */
export async function listAssignments({ token, siteId, fetchImpl = fetch }) {
  if (!token) {
    throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  }

  const records = []
  for (let current = 1; current <= 40; current++) {
    const { data } = await requestJson(
      API_ORIGIN + '/ykt-site/work/student/list',
      {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ current, size: 100, siteId }),
      },
      { stage: 'ucloud-assignments', what: '获取作业列表' },
      fetchImpl,
    )
    if (!Array.isArray(data?.records)) break
    records.push(...data.records)
    if (data.total == null ? data.records.length < 100 : records.length >= Number(data.total)) return records
    if (!data.records.length) break
  }
  throw new ApiError(502, { stage: 'ucloud-assignments', msg: '作业分页不完整，请稍后刷新' })
}

/**
 * 课程列表（§2.2）。返回 [{ id, name, teacher }]，size=9999 一次拉全避免分页。
 * 课件视图也要用（选课 → 拉该课的资料树），所以导出。
 */
export async function listCourses({ token, userId, fetchImpl = fetch }) {
  const body = await requestJson(
    `${API_ORIGIN}/ykt-site/site/list/student/current?userId=${encodeURIComponent(userId)}`
      + '&siteRoleCode=2&current=1&size=9999',
    { headers: authHeaders(token) },
    { stage: 'ucloud-assignments', what: '获取课程列表' },
    fetchImpl,
  )
  const records = Array.isArray(body?.data?.records) ? body.data.records : []
  return records
    .map((course) => {
      // 云邮 teachers / primaryTeachers 的读取方式与参考实现 MYUCLOUD 一致。
      const teachers = Array.isArray(course.teachers) ? course.teachers : []
      const names = teachers.map((teacher) => teacher?.realName || teacher?.name)
        .filter((name) => typeof name === 'string' && name.trim())
        .map((name) => name.trim())
      return {
        id: String(course.id ?? ''),
        name: course.siteName || course.name || '',
        teacher: [...new Set(names)].join('、')
          || (typeof course.primaryTeachers === 'string' ? course.primaryTeachers.trim() : ''),
      }
    })
    .filter((course) => course.id && course.name)
}

/**
 * 带课程名的作业列表。
 *
 * 作业列表接口【实测 2026-10-24，38/38 条】根本不带 siteId/siteName（文档 §2.3
 * 早期的记录不成立），前端只能归到「未知课程」。课程名只能这样拿：先全量拉
 * 保底（跨学期/已结课的作业也都在），再用课程列表逐课程拉一遍，按作业 ID 把
 * siteId/siteName 回填到全量记录上。课程映射失败不致命——退化为无课程名，
 * 和旧行为一致。
 */
export async function listAssignmentsWithCourses({ token, userId, fetchImpl = fetch, status = {} }) {
  let remaining = 40
  function budgetedFetch(...args) {
    if (remaining <= 0) throw new ApiError(502, '作业请求次数超限')
    remaining--
    return fetchImpl(...args)
  }
  const records = await listAssignments({ token, fetchImpl: budgetedFetch })
  let courses
  try {
    courses = await listCourses({ token, userId, fetchImpl: budgetedFetch })
  } catch {
    status.degraded = true
    return records
  }
  const byId = new Map(records.map(record => [String(record.id), record]))
  const queue = courses.values()
  async function fillCourses() {
    for (const course of queue) {
      if (!remaining) {
        status.degraded = true
        return
      }
      try {
        const items = await listAssignments({ token, siteId: course.id, fetchImpl: budgetedFetch })
        for (const item of items) {
          const record = byId.get(String(item.id))
          if (record && !record.siteId) {
            record.siteId = course.id
            record.siteName = course.name
          }
        }
      } catch {
        status.degraded = true
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, courses.length) }, fillCourses))
  return records
}

/**
 * 单个作业详情：正文在 assignmentContent，说明字段沿用 MYUCLOUD 的回退顺序。
 * 附件元数据在 data.assignmentResource
 * （resourceId / resourceName / resourceType，无下载链接——下载走 preview-url）。
 */
async function fetchAssignmentData({ token, assignmentId, fetchImpl = fetch }) {
  if (!token) {
    throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  }
  if (!assignmentId) {
    throw new ApiError(400, '缺少作业 ID')
  }

  // 参数名是单数 assignmentId，写成小写 L 的 assignmentld 会报缺少参数
  return requestJson(
    `${API_ORIGIN}/ykt-site/work/detail?assignmentId=${encodeURIComponent(assignmentId)}`,
    { headers: authHeaders(token) },
    { stage: 'ucloud-assignments', what: '获取作业详情' },
    fetchImpl,
  )
}

function asText(value) {
  return value === undefined || value === null || value === '' ? '' : String(value)
}

export async function getAssignmentDetail({ token, assignmentId, userId = '', fetchImpl = fetch }) {
  const body = await fetchAssignmentData({ token, assignmentId, fetchImpl })

  const data = body?.data || {}
  const text = (value) => typeof value === 'string' ? value
    : value && typeof value === 'object' ? JSON.stringify(value, null, 2) : ''
  return {
    content: text(data.assignmentContent),
    description: text(data.assignmentDescription || data.description || data.content),
    attachments: Array.isArray(data.assignmentResource)
      ? data.assignmentResource.map((item) => ({
        resourceId: String(item.resourceId ?? ''),
        resourceName: item.resourceName || '附件',
        resourceType: item.resourceType || '',
      })).filter((item) => item.resourceId)
      : [],
    // 仅供当前页面组装上传表单；不是凭证，不写入 localStorage。
    uploadUserId: asText(userId),
  }
}

/** 查询学校记录，用于提交前防重和提交后的确认。 */
export async function getAssignmentSubmitView({ token, assignmentId, fetchImpl = fetch }) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  if (!assignmentId) throw new ApiError(400, '缺少作业 ID')

  const params = new URLSearchParams({ assignmentId: String(assignmentId) })
  const body = await requestJson(
    `${API_ORIGIN}/ykt-site/work/submit-view?${params}`,
    { headers: authHeaders(token) },
    { stage: 'ucloud-assignment-submit', what: '读取学校提交记录' },
    fetchImpl,
  )
  return body?.data ?? body
}

/**
 * 附件上传走固定学校端点。request.body 保持流式转发，避免把大文件读进
 * Node / Workers 内存；浏览器的 session header 不向学校转发。
 */
export async function uploadAssignmentAttachment({ token, request, fetchImpl = fetch }) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  const contentType = request.headers.get('content-type') || ''
  if (!/^multipart\/form-data\s*;\s*boundary=/i.test(contentType)) {
    throw new ApiError(400, { stage: 'ucloud-assignment-upload', msg: '附件请求格式无效，请重新选择文件' })
  }

  const headers = new Headers({ 'Content-Type': contentType })
  headers.set('Blade-Auth', token)
  headers.set('Authorization', BUSINESS_AUTH)
  headers.set('Tenant-Id', TENANT_ID)
  headers.set('Origin', UCLOUD_ORIGIN)
  headers.set('Referer', `${UCLOUD_ORIGIN}/`)

  let response
  try {
    response = await fetchImpl(UPLOAD_URL, {
      method: 'POST',
      headers,
      body: limitedBody(request, 100_000_000),
      duplex: 'half',
      redirect: 'manual',
      signal: request.signal,
    })
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error.cause instanceof ApiError) throw error.cause
    throw new ApiError(502, { stage: 'ucloud-assignment-upload', msg: '附件上传连接中断，请检查网络后重试' })
  }

  const body = await response.json().catch(() => null)
  if (response.status === 401) {
    throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' })
  }
  if (!response.ok || !body || body.success === false || (body.code !== undefined && body.code !== 200)) {
    throw new ApiError(502, {
      stage: 'ucloud-assignment-upload',
      msg: `附件上传失败：${body?.msg || `学校服务 HTTP ${response.status}`}`,
    })
  }

  const data = body.data ?? body
  const value = typeof data === 'string' || typeof data === 'number'
    ? data
    : data?.id ?? data?.resourceId ?? data?.fileId ?? data?.attachmentId
      ?? data?.resource?.id ?? data?.file?.id ?? data?.attachment?.id ?? data?.data?.id
  if (value === undefined || value === null || value === '') {
    throw new ApiError(502, { stage: 'ucloud-assignment-upload', msg: '学校没有返回附件编号，请勿重复提交，先核对云邮记录' })
  }
  return String(value)
}

/**
 * 提交时重新读取作业详情，由服务端填入 userId、assignmentType、commitId、groupId；
 * 浏览器不负责决定学校记录归属或覆盖这些协议字段。
 */
export async function submitAssignment({ token, userId, assignmentId, content = '', attachmentIds = [], fetchImpl = fetch }) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  if (!userId) throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮用户信息缺失，请重新登录' })
  if (!assignmentId) throw new ApiError(400, '缺少作业 ID')

  const currentView = await getAssignmentSubmitView({ token, assignmentId, fetchImpl })
  const currentStatus = Number(currentView?.assignmentStatus)
  if (currentStatus === 0 || currentStatus === 1
    || currentView?.submitTime || currentView?.submitAt || currentView?.submissionId) {
    throw new ApiError(409, { stage: 'ucloud-assignment-submit', msg: '学校已记录这份作业的提交，请先核对作业状态' })
  }

  const detail = (await fetchAssignmentData({ token, assignmentId, fetchImpl }))?.data || {}
  const rawType = Number(detail.assignmentType ?? 0)
  const payload = {
    attachmentIds: attachmentIds.map(String),
    assignmentContent: String(content),
    assignmentId: String(assignmentId),
    assignmentType: Number.isFinite(rawType) ? rawType : 0,
    commitId: asText(detail.commitId),
    groupId: asText(detail.groupId),
    userId: String(userId),
  }

  return requestJson(
    `${API_ORIGIN}/ykt-site/work/submit`,
    {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    },
    { stage: 'ucloud-assignment-submit', what: '提交作业' },
    fetchImpl,
  )
}
