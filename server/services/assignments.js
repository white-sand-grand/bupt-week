import { ApiError, limitedBody } from '../http.js'
import { fetchWithTimeout, isUpstreamTimeout } from '../upstream.js'
import {
  assignmentAlreadySubmittedError,
  submissionFingerprint,
  submissionInProgressError,
  submissionResultUnknownError,
  submissionStorageError,
  submissionViewState,
} from './submission-intents.js'

const API_ORIGIN = 'https://apiucloud.bupt.edu.cn'
const BUSINESS_AUTH = 'Basic c3dvcmQ6c3dvcmRfc2VjcmV0'
const TENANT_ID = '000000'
const UCLOUD_ORIGIN = 'https://ucloud.bupt.edu.cn'
const UPLOAD_URL = `${API_ORIGIN}/blade-source/resource/upload/biz`

// 普通 JSON 单次上游请求 25s；submit-view 后端上限 15s（前端 20s）。
// submit 三次串行上游上限 15 + 25 + 25 = 65s < 前端 90s。
const REQUEST_TIMEOUT_MS = 25_000
const SUBMIT_VIEW_TIMEOUT_MS = 15_000
// Workers 免费版 50 个子请求上限，预留 10 给 refresh / KV / DO。
const SUBREQUEST_BUDGET = 40
const FILL_CONCURRENCY = 4
const ASSIGNMENT_PAGE_SIZE = 100
const ASSIGNMENT_MAX_PAGES = 40
// 课程映射缓存 45 秒（30-60s 区间），key 必须包含用户/会话身份。
const COURSE_MAPPING_CACHE_TTL_MS = 45_000
const COURSE_MAPPING_CACHE_MAX = 50
const courseMappingCache = new Map()

/** 测试用：清空课程映射缓存。 */
export function __clearCourseMappingCache() {
  courseMappingCache.clear()
}

function courseMappingCacheKey(userId, token) {
  return `${encodeURIComponent(String(userId ?? ''))}\u0000${encodeURIComponent(String(token ?? ''))}`
}

function pruneCourseMappingCache(now = Date.now()) {
  for (const [key, entry] of courseMappingCache) {
    if (entry.expiresAt <= now) courseMappingCache.delete(key)
  }
}

function readCourseMappingCache(userId, token, fetchImpl) {
  const key = courseMappingCacheKey(userId, token)
  const entry = courseMappingCache.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now() || entry.fetchImpl !== fetchImpl) {
    courseMappingCache.delete(key)
    return null
  }
  return entry.mapping
}

function writeCourseMappingCache(userId, token, mapping, fetchImpl) {
  const now = Date.now()
  pruneCourseMappingCache(now)
  const key = courseMappingCacheKey(userId, token)
  courseMappingCache.delete(key)
  if (courseMappingCache.size >= COURSE_MAPPING_CACHE_MAX) {
    const oldest = courseMappingCache.keys().next().value
    if (oldest !== undefined) courseMappingCache.delete(oldest)
  }
  courseMappingCache.set(key, {
    mapping: new Map(mapping),
    fetchImpl,
    expiresAt: now + COURSE_MAPPING_CACHE_TTL_MS,
  })
}

function applyCourseMapping(records, mapping) {
  for (const record of records) {
    if (record.siteId) continue
    const hit = mapping.get(String(record.id))
    if (hit) {
      record.siteId = hit.siteId
      record.siteName = hit.siteName
    }
  }
}
// 上传独立阶段超时：连接 / 上传空闲 / 等待响应。不套用普通 JSON 的 25s 总超时。
const UPLOAD_CONNECT_TIMEOUT_MS = 15_000
const UPLOAD_IDLE_TIMEOUT_MS = 30_000
const UPLOAD_RESPONSE_TIMEOUT_MS = 30_000

export const ASSIGNMENT_TIMEOUTS = Object.freeze({
  requestMs: REQUEST_TIMEOUT_MS,
  submitViewMs: SUBMIT_VIEW_TIMEOUT_MS,
  uploadConnectMs: UPLOAD_CONNECT_TIMEOUT_MS,
  uploadIdleMs: UPLOAD_IDLE_TIMEOUT_MS,
  uploadResponseMs: UPLOAD_RESPONSE_TIMEOUT_MS,
})
export const ASSIGNMENT_SUBREQUEST_BUDGET = SUBREQUEST_BUDGET
export const ASSIGNMENT_FILL_CONCURRENCY = FILL_CONCURRENCY
export const ASSIGNMENT_PAGE_LIMIT = ASSIGNMENT_MAX_PAGES
export const ASSIGNMENT_PAGE_SIZE_LIMIT = ASSIGNMENT_PAGE_SIZE
export const ASSIGNMENT_COURSE_CACHE_TTL = COURSE_MAPPING_CACHE_TTL_MS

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

async function requestJson(url, options, { stage, what, timeoutMs = REQUEST_TIMEOUT_MS, timeoutMsg }, fetchImpl = fetch) {
  let response
  let body
  try {
    ({ response, body } = await fetchWithTimeout(fetchImpl, url, options, { timeoutMs, read: 'json' }))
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
    if (isUpstreamTimeout(error)) {
      throw new ApiError(502, { stage, msg: timeoutMsg || `${what}超时，请稍后重试`, cause: error })
    }
    throw new ApiError(502, { stage, msg: `无法连接云邮服务（${API_ORIGIN.replace(/^https?:\/\//, '')}）`, cause: error })
  }

  if (!body || body.success === false || (body.code !== undefined && body.code !== 200)) {
    throw new ApiError(502, { stage, msg: `${what}失败：${body?.msg || '上游返回异常'}` })
  }
  return body
}

function finiteNumber(value) {
  if (value === undefined || value === null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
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
  for (let current = 1; current <= ASSIGNMENT_MAX_PAGES; current++) {
    const { data } = await requestJson(
      API_ORIGIN + '/ykt-site/work/student/list',
      {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ current, size: ASSIGNMENT_PAGE_SIZE, siteId }),
      },
      { stage: 'ucloud-assignments', what: '获取作业列表' },
      fetchImpl,
    )
    if (!Array.isArray(data?.records)) {
      throw new ApiError(502, { stage: 'ucloud-assignments', msg: '作业列表返回格式异常，请稍后刷新' })
    }
    const pageRecords = data.records
    const total = finiteNumber(data.total)
    const pages = finiteNumber(data.pages)
    records.push(...pageRecords)

    if (total !== null && records.length >= total) return records
    if (pages !== null && current >= pages) {
      if (total !== null && records.length < total) {
        throw new ApiError(502, { stage: 'ucloud-assignments', msg: '作业分页不完整，请稍后刷新' })
      }
      return records
    }
    if (pageRecords.length === 0) {
      if (total !== null || pages !== null) {
        throw new ApiError(502, { stage: 'ucloud-assignments', msg: '作业分页不完整，请稍后刷新' })
      }
      return records
    }
    if (total === null && pages === null && pageRecords.length < ASSIGNMENT_PAGE_SIZE) return records
    if (total !== null && pages === null && pageRecords.length < ASSIGNMENT_PAGE_SIZE) {
      // total 声称还有更多，但本页不足一页：上游返回不完整，不能当完整数据返回。
      throw new ApiError(502, { stage: 'ucloud-assignments', msg: '作业分页不完整，请稍后刷新' })
    }
  }
  throw new ApiError(502, {
    stage: 'ucloud-assignments',
    msg: `作业分页超过上限（${ASSIGNMENT_MAX_PAGES} 页），无法完整加载，请稍后刷新`,
  })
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
export async function listAssignmentsWithCourses({
  token, userId, fetchImpl = fetch, status = {}, maxSubrequests = SUBREQUEST_BUDGET,
}) {
  let remaining = maxSubrequests
  const budgetError = new ApiError(502, { stage: 'ucloud-assignments', msg: '作业请求次数超限' })
  function budgetedFetch(...args) {
    if (remaining <= 0) throw budgetError
    remaining--
    return fetchImpl(...args)
  }
  function markDegraded(reason) {
    if (!status.degraded) status.degraded = { courseNames: false, reason }
  }

  // 命中课程映射缓存：只拉全量作业并套用映射，省掉课程列表与逐课程请求。
  const cachedMapping = readCourseMappingCache(userId, token, fetchImpl)
  if (cachedMapping) {
    const records = await listAssignments({ token, fetchImpl: budgetedFetch })
    applyCourseMapping(records, cachedMapping)
    return records
  }

  // 全量作业与课程列表并行发起；预算按每个实际出站请求同步扣减。
  const [recordsResult, coursesResult] = await Promise.allSettled([
    listAssignments({ token, fetchImpl: budgetedFetch }),
    listCourses({ token, userId, fetchImpl: budgetedFetch }),
  ])
  if (recordsResult.status === 'rejected') throw recordsResult.reason
  const records = recordsResult.value
  if (coursesResult.status === 'rejected') {
    const error = coursesResult.reason
    // 401 交给上层刷新会话后整体重试；其他课程映射失败才降级为无课程名。
    if (error instanceof ApiError && error.status === 401) throw error
    markDegraded(error === budgetError ? 'subrequest-budget' : 'course-list-failed')
    return records
  }
  const courses = coursesResult.value

  const byId = new Map(records.map(record => [String(record.id), record]))
  const mapping = new Map()
  let mappingComplete = true
  const queue = courses.values()
  async function fillCourses() {
    for (const course of queue) {
      if (remaining <= 0) {
        mappingComplete = false
        markDegraded('subrequest-budget')
        return
      }
      try {
        const items = await listAssignments({ token, siteId: course.id, fetchImpl: budgetedFetch })
        for (const item of items) {
          const id = String(item.id)
          const record = byId.get(id)
          if (record && !record.siteId) {
            record.siteId = course.id
            record.siteName = course.name
            mapping.set(id, { siteId: course.id, siteName: course.name })
          }
        }
      } catch (error) {
        // 单课程失败只丢课程名；401 需要冒泡给上层刷新后整体重试。
        if (error instanceof ApiError && error.status === 401) throw error
        mappingComplete = false
        markDegraded(error === budgetError ? 'subrequest-budget' : 'course-fetch-failed')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(FILL_CONCURRENCY, courses.length) }, fillCourses))
  if (mappingComplete && !status.degraded) writeCourseMappingCache(userId, token, mapping, fetchImpl)
  return records
}

/**
 * 单个作业详情：正文在 assignmentContent，说明字段沿用 MYUCLOUD 的回退顺序。
 * 附件元数据在 data.assignmentResource
 * （resourceId / resourceName / resourceType，无下载链接——下载走 preview-url）。
 */
async function fetchAssignmentData({ token, assignmentId, fetchImpl = fetch, timeoutMsg }) {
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
    { stage: 'ucloud-assignments', what: '获取作业详情', timeoutMsg },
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
export async function getAssignmentSubmitView({ token, assignmentId, fetchImpl = fetch, timeoutMsg }) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  if (!assignmentId) throw new ApiError(400, '缺少作业 ID')

  const params = new URLSearchParams({ assignmentId: String(assignmentId) })
  const body = await requestJson(
    `${API_ORIGIN}/ykt-site/work/submit-view?${params}`,
    { headers: authHeaders(token) },
    {
      stage: 'ucloud-assignment-submit',
      what: '读取学校提交记录',
      timeoutMs: SUBMIT_VIEW_TIMEOUT_MS,
      timeoutMsg,
    },
    fetchImpl,
  )
  return body?.data ?? body
}

/**
 * 附件上传走固定学校端点。request.body 保持流式转发，避免把大文件读进
 * Node / Workers 内存；浏览器的 session header 不向学校转发。
 *
 * 独立阶段超时：连接（fetch 开始消费请求体前）/ 上传空闲（chunk 间隔）/
 * 响应（请求体发完后等待学校响应）。不套用普通 JSON 的 25s 总超时。
 */
export async function uploadAssignmentAttachment({ token, request, fetchImpl = fetch, timeouts = {} }) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  const contentType = request.headers.get('content-type') || ''
  if (!/^multipart\/form-data\s*;\s*boundary=/i.test(contentType)) {
    throw new ApiError(400, { stage: 'ucloud-assignment-upload', msg: '附件请求格式无效，请重新选择文件' })
  }

  const headers = new Headers({ 'Content-Type': contentType })
  const declaredLength = request.headers.get('content-length')
  if (declaredLength !== null && declaredLength !== '') headers.set('Content-Length', declaredLength)
  headers.set('Blade-Auth', token)
  headers.set('Authorization', BUSINESS_AUTH)
  headers.set('Tenant-Id', TENANT_ID)
  headers.set('Origin', UCLOUD_ORIGIN)
  headers.set('Referer', `${UCLOUD_ORIGIN}/`)

  const connectMs = timeouts.connectMs ?? UPLOAD_CONNECT_TIMEOUT_MS
  const idleMs = timeouts.idleMs ?? UPLOAD_IDLE_TIMEOUT_MS
  const responseMs = timeouts.responseMs ?? UPLOAD_RESPONSE_TIMEOUT_MS
  const uploadError = (msg) => new ApiError(502, { stage: 'ucloud-assignment-upload', msg })

  const controller = new AbortController()
  let active = true
  let timer
  let rejectTimeout
  const timeout = new Promise((_, reject) => { rejectTimeout = reject })
  const clear = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const arm = (ms, message) => {
    clear()
    if (!active) return
    timer = setTimeout(() => {
      rejectTimeout(uploadError(message))
      controller.abort()
    }, ms)
  }
  const forwardAbort = () => {
    controller.abort()
    rejectTimeout(uploadError('附件上传已取消'))
  }
  if (request.signal) {
    if (request.signal.aborted) forwardAbort()
    else request.signal.addEventListener('abort', forwardAbort, { once: true })
  }

  let response
  let body
  try {
    arm(connectMs, '连接学校上传服务超时，请稍后重试')
    const source = limitedBody(request, 100_000_000)
    const bodyStream = source?.pipeThrough(new TransformStream({
      transform(chunk, streamController) {
        clear()
        arm(idleMs, '附件上传长时间没有进展，请稍后重试')
        streamController.enqueue(chunk)
      },
      flush() {
        clear()
        arm(responseMs, '学校上传服务响应超时，请稍后重试')
      },
    }))
    response = await Promise.race([
      fetchImpl(UPLOAD_URL, {
        method: 'POST',
        headers,
        body: bodyStream,
        duplex: 'half',
        redirect: 'manual',
        signal: controller.signal,
      }),
      timeout,
    ])
    // 上游可能提前返回（如 401/413）；从这里起只等待响应体。
    clear()
    arm(responseMs, '学校上传服务响应超时，请稍后重试')
    body = await Promise.race([
      response.json().catch(() => null),
      timeout,
    ])
    clear()
  } catch (error) {
    clear()
    active = false
    let apiError = null
    for (let current = error, depth = 0; current && depth < 4; current = current.cause, depth += 1) {
      if (current instanceof ApiError) {
        apiError = current
        break
      }
    }
    if (apiError) throw apiError
    if (request.signal?.aborted) throw uploadError('附件上传已取消')
    throw new ApiError(502, {
      stage: 'ucloud-assignment-upload',
      msg: '附件上传连接中断，请检查网络后重试',
      cause: error,
    })
  } finally {
    active = false
    clear()
    request.signal?.removeEventListener?.('abort', forwardAbort)
  }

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

function buildSubmissionPayload({ detail, userId, assignmentId, content, attachmentIds }) {
  const rawType = Number(detail.assignmentType ?? 0)
  return {
    attachmentIds: attachmentIds.map(String),
    assignmentContent: String(content),
    assignmentId: String(assignmentId),
    assignmentType: Number.isFinite(rawType) ? rawType : 0,
    commitId: asText(detail.commitId),
    groupId: asText(detail.groupId),
    userId: String(userId),
  }
}

/**
 * 发出学校提交 POST，并区分三类结果：
 * - accepted：学校明确接受
 * - rejected：收到学校明确拒绝（尚未/不会产生提交记录，可释放占位）
 * - unknown：超时/响应丢失，学校可能已收到，绝不能当成未提交（进入 unknown）
 */
async function sendSchoolSubmission({ token, payload, fetchImpl }) {
  let response
  let body
  try {
    ({ response, body } = await fetchWithTimeout(
      fetchImpl,
      `${API_ORIGIN}/ykt-site/work/submit`,
      {
        method: 'POST',
        headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      { timeoutMs: REQUEST_TIMEOUT_MS, read: 'json' },
    ))
  } catch (error) {
    const timedOut = isUpstreamTimeout(error)
    const failure = new ApiError(503, {
      stage: 'ucloud-assignment-submit',
      code: 'SUBMIT_RESULT_UNKNOWN',
      msg: timedOut
        ? '提交请求超时，结果未知：学校可能已收到提交，请先到云邮核对记录，不要直接重复提交'
        : '提交请求响应中断，结果未知：学校可能已收到提交，请先到云邮核对记录，不要直接重复提交',
      cause: error,
    })
    return { kind: 'unknown', error: failure }
  }

  if (response.status === 401) {
    return {
      kind: 'rejected',
      error: new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已过期，请重新登录' }),
    }
  }
  if (response.status === 409) {
    return { kind: 'rejected', error: assignmentAlreadySubmittedError() }
  }
  // 5xx/408/429 不代表学校明确拒绝：可能已落库但响应异常，必须进入 unknown，
  // 不能释放占位让重试再次 POST。
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return {
      kind: 'unknown',
      error: new ApiError(503, {
        stage: 'ucloud-assignment-submit',
        code: 'SUBMIT_RESULT_UNKNOWN',
        msg: `提交请求响应异常（HTTP ${response.status}），结果未知：学校可能已收到提交，请先到云邮核对记录，不要直接重复提交`,
      }),
    }
  }
  if (!response.ok) {
    return {
      kind: 'rejected',
      error: new ApiError(502, { stage: 'ucloud-assignment-submit', msg: `提交作业失败（HTTP ${response.status}）` }),
    }
  }
  // HTTP 200 但响应体不可解析（连接中断、返回 HTML 等）同样无法确认是否已提交。
  if (!body) {
    return {
      kind: 'unknown',
      error: new ApiError(503, {
        stage: 'ucloud-assignment-submit',
        code: 'SUBMIT_RESULT_UNKNOWN',
        msg: '提交响应无法读取，结果未知：学校可能已收到提交，请先到云邮核对记录，不要直接重复提交',
      }),
    }
  }
  if (body.success === false || (body.code !== undefined && body.code !== 200)) {
    return {
      kind: 'rejected',
      error: new ApiError(502, {
        stage: 'ucloud-assignment-submit',
        msg: `提交作业失败：${body?.msg || '上游返回异常'}`,
      }),
    }
  }
  return { kind: 'accepted', body }
}

async function acquireSubmissionIntent({
  intents, token, userId, assignmentId, sessionId, fingerprint, fetchImpl, sessionCheck,
}) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const existing = await intents.read(userId, assignmentId)
    if (!existing) {
      const record = intents.buildIntent({ userId, assignmentId, sessionId, fingerprint, state: 'in_flight' })
      const created = await intents.create(userId, assignmentId, record)
      if (created === 'created') return record
      continue
    }
    if (existing.state === 'confirmed') throw assignmentAlreadySubmittedError()
    if (existing.state === 'in_flight') {
      if (existing.ownerId === intents.ownerId) {
        const different = existing.fingerprint && existing.fingerprint !== fingerprint
        throw submissionInProgressError(different
          ? '另一份不同内容的提交正在处理中，请稍后核对学校记录，不要重复提交'
          : '这份作业正在提交处理中，请稍后核对学校记录，不要重复提交')
      }
      // 进程重启/崩溃遗留的 in_flight：转 unknown 后走权威核对，绝不自动视为可提交。
      const unknown = intents.buildIntent({
        userId,
        assignmentId,
        sessionId: existing.sessionId,
        fingerprint: existing.fingerprint,
        state: 'unknown',
        previous: existing,
      })
      const moved = await intents.transition(userId, assignmentId, existing, unknown)
      if (moved === 'storage_error') throw submissionStorageError()
      continue
    }
    if (existing.state === 'unknown') {
      if (sessionCheck) {
        let active
        try {
          active = await sessionCheck()
        } catch {
          throw submissionStorageError()
        }
        if (!active) throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已退出，请重新登录' })
      }
      let view
      try {
        view = await getAssignmentSubmitView({ token, assignmentId, fetchImpl })
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) throw error
        throw submissionResultUnknownError('上次提交结果尚未确认，请先到云邮核对记录，不要直接重复提交')
      }
      const state = submissionViewState(view)
      if (state === 'submitted') {
        const confirmed = intents.buildIntent({
          userId,
          assignmentId,
          sessionId: existing.sessionId,
          fingerprint: existing.fingerprint,
          state: 'confirmed',
          previous: existing,
        })
        await intents.transition(userId, assignmentId, existing, confirmed)
        throw assignmentAlreadySubmittedError()
      }
      if (state !== 'unsubmitted') {
        throw submissionResultUnknownError('上次提交结果尚未确认，请先到云邮核对记录，不要直接重复提交')
      }
      if (sessionCheck) {
        let active
        try {
          active = await sessionCheck()
        } catch {
          throw submissionStorageError()
        }
        if (!active) throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已退出，请重新登录' })
      }
      const record = intents.buildIntent({ userId, assignmentId, sessionId, fingerprint, state: 'in_flight' })
      const replaced = await intents.transition(userId, assignmentId, existing, record)
      if (replaced === 'updated') return record
      if (replaced === 'storage_error') throw submissionStorageError()
      continue
    }
    throw submissionResultUnknownError('提交状态异常，请先到云邮核对记录，不要直接重复提交')
  }
  throw submissionInProgressError()
}

async function submitAssignmentWithIntent({
  intents, token, userId, assignmentId, content, attachmentIds, fetchImpl, sessionId, sessionCheck,
}) {
  const fingerprint = submissionFingerprint({ assignmentId, content, attachmentIds })
  const intent = await acquireSubmissionIntent({
    intents, token, userId, assignmentId, sessionId, fingerprint, fetchImpl, sessionCheck,
  })

  const markConfirmed = async () => {
    const next = intents.buildIntent({
      userId,
      assignmentId,
      sessionId: intent.sessionId,
      fingerprint: intent.fingerprint,
      state: 'confirmed',
      previous: intent,
    })
    await intents.transition(userId, assignmentId, intent, next)
  }
  const markUnknown = async () => {
    const next = intents.buildIntent({
      userId,
      assignmentId,
      sessionId: intent.sessionId,
      fingerprint: intent.fingerprint,
      state: 'unknown',
      previous: intent,
    })
    await intents.transition(userId, assignmentId, intent, next)
  }
  const releaseIntent = async () => {
    await intents.release(userId, assignmentId, intent)
  }
  const ensureActive = async () => {
    if (!sessionCheck) return
    let active
    try {
      active = await sessionCheck()
    } catch {
      await releaseIntent()
      throw submissionStorageError()
    }
    if (!active) {
      await releaseIntent()
      throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮登录已退出，请重新登录' })
    }
  }

  // 1) 学校权威状态读取（尚未发出 POST；失败/登出都释放占位）
  await ensureActive()
  let currentView
  try {
    currentView = await getAssignmentSubmitView({
      token,
      assignmentId,
      fetchImpl,
      timeoutMsg: '读取学校提交记录超时，尚未发出提交请求，请稍后重试',
    })
  } catch (error) {
    await releaseIntent()
    throw error
  }
  await ensureActive()
  if (submissionViewState(currentView) === 'submitted') {
    await markConfirmed()
    throw assignmentAlreadySubmittedError()
  }

  // 2) 读取详情补齐协议字段（仍未发出 POST）
  let detail
  try {
    detail = (await fetchAssignmentData({
      token,
      assignmentId,
      fetchImpl,
      timeoutMsg: '读取作业详情超时，尚未发出提交请求，请稍后重试',
    }))?.data || {}
  } catch (error) {
    await releaseIntent()
    throw error
  }
  await ensureActive()

  // 3) 发出学校 POST：之后的结果语义不再受本地 logout 影响
  const payload = buildSubmissionPayload({ detail, userId, assignmentId, content, attachmentIds })
  const result = await sendSchoolSubmission({ token, payload, fetchImpl })
  if (result.kind === 'accepted') {
    await markConfirmed()
    return result.body
  }
  if (result.kind === 'unknown') {
    await markUnknown()
    throw result.error
  }
  if (result.error?.code === 'ASSIGNMENT_ALREADY_SUBMITTED') await markConfirmed()
  else await releaseIntent()
  throw result.error
}

/**
 * 提交时重新读取作业详情，由服务端填入 userId、assignmentType、commitId、groupId；
 * 浏览器不负责决定学校记录归属或覆盖这些协议字段。
 */
export async function submitAssignment({
  token, userId, assignmentId, content = '', attachmentIds = [], fetchImpl = fetch,
  intents = null, sessionId = '', sessionCheck = null,
}) {
  if (!token) throw new ApiError(401, { stage: 'ucloud-auth', msg: '请先登录云邮' })
  if (!userId) throw new ApiError(401, { stage: 'ucloud-auth', msg: '云邮用户信息缺失，请重新登录' })
  if (!assignmentId) throw new ApiError(400, '缺少作业 ID')

  if (intents) {
    return submitAssignmentWithIntent({
      intents, token, userId, assignmentId, content, attachmentIds, fetchImpl, sessionId, sessionCheck,
    })
  }

  const currentView = await getAssignmentSubmitView({
    token,
    assignmentId,
    fetchImpl,
    timeoutMsg: '读取学校提交记录超时，尚未发出提交请求，请稍后重试',
  })
  if (submissionViewState(currentView) === 'submitted') {
    throw assignmentAlreadySubmittedError()
  }

  const detail = (await fetchAssignmentData({
    token,
    assignmentId,
    fetchImpl,
    timeoutMsg: '读取作业详情超时，尚未发出提交请求，请稍后重试',
  }))?.data || {}
  const payload = buildSubmissionPayload({ detail, userId, assignmentId, content, attachmentIds })
  const result = await sendSchoolSubmission({ token, payload, fetchImpl })
  if (result.kind === 'accepted') return result.body
  throw result.error
}
