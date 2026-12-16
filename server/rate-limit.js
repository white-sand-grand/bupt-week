import { ApiError } from './http.js'

const WINDOW_MS = 10 * 60_000
const MAX_FAILURES = 10
export const DEFAULT_MAX_BUCKETS = 1000

/**
 * 有界固定窗口桶：LRU Map（访问刷新顺序，淘汰最久未用）+ 过期队列（低开销清理，
 * 避免每次请求全量遍历）。容量硬上限 maxBuckets，活跃桶在空闲淘汰时优先保留。
 */
export class BucketMap {
  constructor(maxBuckets = DEFAULT_MAX_BUCKETS) {
    this.maxBuckets = Number.isFinite(maxBuckets) && maxBuckets > 0 ? Math.floor(maxBuckets) : DEFAULT_MAX_BUCKETS
    this.map = new Map()
    this.queue = []
    this.head = 0
  }

  get size() {
    return this.map.size
  }

  prune(now) {
    while (this.head < this.queue.length && this.queue[this.head].expiresAt <= now) {
      const entry = this.queue[this.head]
      this.head += 1
      const bucket = this.map.get(entry.key)
      if (bucket && bucket.expiresAt === entry.expiresAt) this.map.delete(entry.key)
    }
    if (this.head > 1024 && this.head * 2 > this.queue.length) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
  }

  compact() {
    const current = []
    for (let i = this.head; i < this.queue.length; i += 1) {
      const entry = this.queue[i]
      const bucket = this.map.get(entry.key)
      if (bucket && bucket.expiresAt === entry.expiresAt) current.push(entry)
    }
    this.queue = current
    this.head = 0
  }

  get(key, now) {
    const bucket = this.map.get(key)
    if (!bucket) return null
    if (bucket.expiresAt <= now) {
      this.map.delete(key)
      return null
    }
    return bucket
  }

  touch(key, bucket) {
    this.map.delete(key)
    this.map.set(key, bucket)
  }

  remove(key, bucket) {
    if (this.map.get(key) === bucket) this.map.delete(key)
  }

  add(key, bucket, now) {
    this.prune(now)
    while (this.map.size >= this.maxBuckets) {
      const oldest = this.map.keys().next().value
      if (oldest === undefined) break
      this.map.delete(oldest)
    }
    this.map.delete(key)
    this.map.set(key, bucket)
    this.queue.push({ key, expiresAt: bucket.expiresAt })
    if (this.queue.length - this.head > this.maxBuckets * 4) this.compact()
  }
}

/**
 * 计入登录限速的明确密码失败阶段。
 *
 * 未登录/会话过期（ucloud-auth、jwgl-auth）、参数错误、存储故障、来源拒绝
 * 等 401 不算密码失败，不能消耗用户的密码尝试额度。
 */
export const PASSWORD_FAILURE_STAGES = new Set([
  'cas-login',        // 统一身份认证：学号或密码错误
  'jwgl-login',       // 教务处旧登录：登录页/密码错
  'jwglweixin-login', // 移动教务登录：仅 HTTP 401 计入
  'byrdocs-auth',     // BYR Docs 认证未通过（connect 路由）
  'class-password',   // 班级加入密码错误
])

export function requestSourceIp(c) {
  // 自控反向代理（nginx）场景：Node 入口在 TRUST_PROXY=1 时把代理覆写的
  // X-Real-IP 放进 env.clientIp（见 entries/node.js）。转发头本身在 Node
  // 可被客户端伪造，不能直接信——只信入口注入的值。Workers 没有 clientIp，
  // 继续用 Cloudflare 覆写的来源头。
  return c.env?.clientIp
    || c.env?.incoming?.socket?.remoteAddress
    || c.req.header('CF-Connecting-IP')
    || 'local'
}

/**
 * 登录失败限速（进程内固定窗口计数，按来源 IP）。
 *
 * 登录接口部署在公网、无需认证、直通学校 CAS，不加限制就是一个现成的
 * 密码试探入口。这里挡的是单一来源的低成本爆破；分布式攻击和 Workers
 * 多 isolate 各自计数的场景挡不住，那一层要靠 Cloudflare 的 WAF 限速规则
 * （见 docs/deployment.md）。
 *
 * 只数明确密码失败阶段的 401（见 `PASSWORD_FAILURE_STAGES`）：成功登录、参数缺失、
 * 未登录/会话过期、上游故障等不占额度，正常用户输错几次不会被锁。
 * 并发请求进入 handler 前先占用 in-flight 额度，失败在 finally 结算；同一窗口
 * 最多只有 `maxFailures` 个请求能真正执行密码校验，突刺无法放大尝试次数。
 *
 * 注意必须是**包装 handler** 而不是中间件：Hono 注册了 onError 之后，
 * handler 抛出的异常由 compose 直接送进 onError，不会回流过前置中间件，
 * 中间件里根本数不到失败。
 *
 * @returns {(handler: Function) => Function} 包一层路由 handler
 */
export function createLoginRateLimiter({
  windowMs = WINDOW_MS,
  maxFailures = MAX_FAILURES,
  failureStages = PASSWORD_FAILURE_STAGES,
  maxBuckets = DEFAULT_MAX_BUCKETS,
} = {}) {
  const failures = new BucketMap(maxBuckets)

  return (handler) => async (c) => {
    const key = requestSourceIp(c)
    const now = Date.now()
    failures.prune(now)

    let bucket = failures.get(key, now)
    if (!bucket) {
      bucket = { count: 0, inflight: 0, expiresAt: now + windowMs }
      failures.add(key, bucket, now)
    }
    if (bucket.count + bucket.inflight >= maxFailures) {
      if (bucket.count === 0 && bucket.inflight === 0) failures.remove(key, bucket)
      throw new ApiError(429, {
        stage: 'rate-limit',
        msg: '登录尝试太多，请稍后再试',
        retryAfter: Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000)),
      })
    }

    // 先同步占位、await 后再结算：并发请求看到的额度包含在途尝试，
    // 不会在第一个失败落账前全部穿过闸门。
    bucket.inflight += 1
    failures.touch(key, bucket)

    let passwordFailure = false
    try {
      return await handler(c)
    } catch (error) {
      if (error instanceof ApiError && error.status === 401 && failureStages.has(error.stage)) {
        passwordFailure = true
      }
      throw error
    } finally {
      const nowAfter = Date.now()
      const current = failures.get(key, nowAfter)
      if (current === bucket) {
        bucket.inflight = Math.max(0, bucket.inflight - 1)
        if (passwordFailure) {
          bucket.count += 1
          failures.touch(key, bucket)
        } else if (bucket.count === 0 && bucket.inflight === 0) {
          failures.remove(key, bucket)
        }
      } else if (passwordFailure) {
        // 请求在途期间原桶已过期/被淘汰：把这次真实密码失败记到当前或新桶。
        let target = current
        if (!target) {
          target = { count: 0, inflight: 0, expiresAt: nowAfter + windowMs }
          failures.add(key, target, nowAfter)
        }
        target.count += 1
        failures.touch(key, target)
      }
    }
  }
}

/**
 * 请求级限速（不分成败，每次命中都计数）。
 *
 * 给无需认证、但每次命中都会写存储或打上游的匿名入口用（如企微 start：
 * 每次都写一条 KV，脚本耗尽每日写配额后全站登录跟着失败）。
 */
export function createRequestRateLimiter({
  windowMs = WINDOW_MS,
  maxRequests = 30,
  maxBuckets = DEFAULT_MAX_BUCKETS,
} = {}) {
  const counts = new BucketMap(maxBuckets)

  return (handler) => async (c) => {
    const key = requestSourceIp(c)
    const now = Date.now()
    counts.prune(now)

    const bucket = counts.get(key, now)
    if (!bucket) {
      if (1 > maxRequests) {
        throw new ApiError(429, {
          stage: 'rate-limit',
          msg: '请求太频繁，请稍后再试',
          retryAfter: Math.max(1, Math.ceil(windowMs / 1000)),
        })
      }
      counts.add(key, { count: 1, expiresAt: now + windowMs }, now)
      return handler(c)
    }
    const count = bucket.count + 1
    if (count > maxRequests) {
      throw new ApiError(429, {
        stage: 'rate-limit',
        msg: '请求太频繁，请稍后再试',
        retryAfter: Math.max(1, Math.ceil((bucket.expiresAt - now) / 1000)),
      })
    }
    bucket.count = count
    counts.touch(key, bucket)
    return handler(c)
  }
}
