import { ApiError } from '../http.js'

const API_ORIGIN = 'https://api.github.com'
const NAME = /^[A-Za-z0-9_.-]+$/
const HOUR_MS = 3600_000
const HOURLY_BUDGET = 50
// 元数据短缓存（仓库 / contents）；原始文件流不进缓存。
const CACHE_TTL_MS = 60_000
const CACHE_MAX = 200

function repositoryPath(owner, repo) {
  if (typeof owner !== 'string' || typeof repo !== 'string'
    || !NAME.test(owner) || !NAME.test(repo) || /^\.+$/.test(owner) || /^\.+$/.test(repo)
    || owner.length > 100 || repo.length > 100) {
    throw new ApiError(400, 'GitHub 仓库地址无效')
  }
  return `/repos/${owner}/${repo}`
}

function contentsPath({ owner, repo, path = '', ref = '' }) {
  const base = repositoryPath(owner, repo)
  if (typeof path !== 'string' || path.length > 4096
    || /[\\\x00-\x1f\x7f]/.test(path)
    || (path && path.split('/').some((part) => !part || part === '.' || part === '..'))) {
    throw new ApiError(400, '仓库文件路径无效')
  }
  if (typeof ref !== 'string' || !ref || ref.length > 255 || /[\x00-\x1f\x7f]/.test(ref)) {
    throw new ApiError(400, '缺少或无效的仓库分支，请重新添加仓库')
  }
  return `${base}/contents/${path.split('/').map(encodeURIComponent).join('/')}?${new URLSearchParams({ ref })}`
}

// ── 共享小时预算（按后端实例/出口 IP） ──────────────────────────────────────
// 当前进程内预算适用于 Node 单实例；Workers 多 isolate 不共享（需 Durable Object
// 或边缘 WAF），不能用最终一致的 KV 冒充精确共享预算。

let resetAt = 0
let remaining = 0

/**
 * 在实际出站前原子预留额度（同步扣减，不跨越 await）。
 *
 * 扣额策略：
 * - 每次实际出站 GitHub API 扣 1 次（download 的 contents + blob 两次出站扣 2 次）；
 * - 实际出站后的失败（网络错误、404/422/上游限流等）同样扣额——请求已经发出；
 * - 参数校验失败、缓存命中不扣额。
 */
function reserveRequests(count = 1) {
  const now = Date.now()
  if (now >= resetAt) {
    resetAt = (Math.floor(now / HOUR_MS) + 1) * HOUR_MS
    remaining = HOURLY_BUDGET
  }
  if (count > remaining) {
    throw new ApiError(429, {
      msg: 'GitHub 本小时访问额度已用完，请稍后再试',
      retryAfter: Math.max(1, Math.ceil((resetAt - now) / 1000)),
    })
  }
  remaining -= count
}

/** 测试用：清空元数据缓存与共享预算。 */
export function __clearGithubCache() {
  cache.clear()
}
export function __resetGithubBudget() {
  resetAt = 0
  remaining = 0
}

// ── 元数据短缓存（key 含 owner/repo/ref/path；另校验 fetchImpl 引用） ────────

const cache = new Map()

function repositoryCacheKey(owner, repo) {
  return `repo\u0000${owner.toLowerCase()}\u0000${repo.toLowerCase()}`
}

function contentsCacheKey({ owner, repo, ref = '', path = '' }) {
  return `contents\u0000${String(owner)}\u0000${String(repo)}\u0000${String(ref)}\u0000${String(path)}`
}

function pruneCache(now = Date.now()) {
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key)
  }
}

function cacheGet(key, fetchImpl) {
  const entry = cache.get(key)
  if (!entry) return null
  if (entry.expiresAt <= Date.now() || entry.fetchImpl !== fetchImpl) {
    cache.delete(key)
    return null
  }
  return entry.data
}

function cacheSet(key, data, fetchImpl) {
  const now = Date.now()
  pruneCache(now)
  cache.delete(key)
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, { data, expiresAt: now + CACHE_TTL_MS, fetchImpl })
}

// ── 出站请求 ────────────────────────────────────────────────────────────────

function retryAfterFromResponse(response) {
  const raw = response.headers.get('retry-after')
  if (raw) {
    const seconds = Number(raw.trim())
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds)
  }
  const reset = Number(response.headers.get('x-ratelimit-reset'))
  if (Number.isFinite(reset) && reset > 0) return Math.max(1, Math.ceil(reset - Date.now() / 1000))
  return 60
}

async function githubRequest(path, { raw = false, fetchImpl = fetch } = {}) {
  reserveRequests(1)
  let response
  try {
    response = await fetchImpl(`${API_ORIGIN}${path}`, {
      headers: {
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'User-Agent': 'BUPT-week',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      // 只访问固定 API 域名，不跟随上游重定向，也不复制浏览器的凭证。
      redirect: 'manual',
      signal: AbortSignal.timeout(raw ? 120_000 : 20_000),
    })
  } catch {
    throw new ApiError(502, '无法连接 GitHub，请检查网络后重试')
  }
  if (response.ok) return response
  const retryAfter = retryAfterFromResponse(response)
  await response.body?.cancel().catch(() => {})
  if (response.status === 404) throw new ApiError(404, '仓库或文件不存在，或该仓库不是公开仓库')
  if (response.status === 403 || response.status === 429) {
    throw new ApiError(429, {
      msg: 'GitHub 暂时限制了访问频率，请稍后重试，或前往原仓库下载',
      retryAfter,
    })
  }
  if (response.status >= 300 && response.status < 400) {
    throw new ApiError(422, '仓库地址已变更，请使用 GitHub 上的最新地址重新添加')
  }
  if (response.status === 409) throw new ApiError(422, '这个仓库还是空的，暂时没有可下载的文件')
  if (response.status === 422) throw new ApiError(422, 'GitHub 无法提供该文件，请前往原仓库下载')
  throw new ApiError(502, `GitHub 请求失败（HTTP ${response.status}），请稍后重试`)
}

async function githubJson(path, options) {
  const response = await githubRequest(path, options)
  const data = await response.json().catch(() => null)
  if (!data) throw new ApiError(502, 'GitHub 返回的数据无法读取，请稍后重试')
  return data
}

export async function getGithubRepository(url, options = {}) {
  let parsed
  try { parsed = new URL(url) } catch { throw new ApiError(400, '请输入完整的 GitHub 仓库地址') }
  const parts = parsed.pathname.replace(/\/+$/, '').split('/').slice(1)
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parsed.port
    || parsed.username || parsed.password || parts.length !== 2) {
    throw new ApiError(400, '请填写 https://github.com/作者/仓库 形式的仓库首页地址')
  }
  const [owner, rawRepo] = parts
  const repo = rawRepo.replace(/\.git$/, '')
  const path = repositoryPath(owner, repo)
  const fetchImpl = options.fetchImpl || fetch
  const key = repositoryCacheKey(owner, repo)
  const cached = cacheGet(key, fetchImpl)
  if (cached) return { ...cached }

  const data = await githubJson(path, { ...options, fetchImpl })
  if (data.private !== false || !data.owner?.login || !data.name || !data.default_branch) {
    throw new ApiError(422, '目前仅支持有默认分支的公开 GitHub 仓库')
  }
  repositoryPath(data.owner.login, data.name)
  const result = {
    owner: data.owner.login,
    repo: data.name,
    ref: data.default_branch,
    url: `https://github.com/${data.owner.login}/${data.name}`,
  }
  cacheSet(key, result, fetchImpl)
  return { ...result }
}

export async function listGithubContents(query, options = {}) {
  const path = contentsPath(query)
  const fetchImpl = options.fetchImpl || fetch
  const key = contentsCacheKey(query)
  let data = cacheGet(key, fetchImpl)
  if (!data) {
    data = await githubJson(path, { ...options, fetchImpl })
    if (!Array.isArray(data)) throw new ApiError(400, '请选择文件夹浏览')
    cacheSet(key, data, fetchImpl)
  }
  if (!Array.isArray(data)) throw new ApiError(400, '请选择文件夹浏览')
  const entries = data.map((item) => ({
    name: item.name,
    path: item.path,
    type: item.type === 'dir' ? 'dir' : item.type === 'file' && !item.submodule_git_url ? 'file' : 'link',
    size: item.size,
  }))
  entries.sort((a, b) => (a.type !== 'dir') - (b.type !== 'dir') || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }))
  return { entries, limited: data.length >= 1000 }
}

export async function getGithubFile(query, options = {}) {
  if (!query.path) throw new ApiError(400, '缺少要下载的文件路径')
  const path = contentsPath(query)
  const fetchImpl = options.fetchImpl || fetch
  const key = contentsCacheKey(query)
  let data = cacheGet(key, fetchImpl)
  if (!data) {
    data = await githubJson(path, { ...options, fetchImpl })
    if (!data || typeof data !== 'object') throw new ApiError(502, 'GitHub 返回的数据无法读取，请稍后重试')
    cacheSet(key, data, fetchImpl)
  }
  if (data.type !== 'file' || data.target || data.submodule_git_url || !/^[a-f0-9]{40,64}$/.test(data.sha || '')) {
    throw new ApiError(422, '该项目不是普通文件，请前往原仓库查看')
  }
  if (data.size > 100 * 1024 * 1024) throw new ApiError(422, '文件超过 100 MB，请前往原仓库下载')
  if (data.encoding === 'base64' && data.size < 1024 && data.content
    && atob(data.content.replace(/\s/g, '')).startsWith('version https://git-lfs.github.com/spec/v1')) {
    throw new ApiError(422, '该文件使用 Git LFS 存储，请前往原仓库下载完整文件')
  }
  // 用文件的 SHA 固定本次下载，避免分支在解析与取流之间更新（blob 出站再扣 1 次）。
  const response = await githubRequest(`${repositoryPath(query.owner, query.repo)}/git/blobs/${data.sha}`, {
    ...options,
    fetchImpl,
    raw: true,
  })
  return { response, filename: data.name }
}
