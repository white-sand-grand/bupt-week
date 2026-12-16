// 安全门禁：依赖审计 + 密钥扫描 + 响应头探活。
// 由 scripts/gate/run.mjs 编排，也可单独跑：node scripts/gate/security.mjs
// 任何一项失败即非零退出，CI 上挡住合并。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createBackend } from '../../server/app.js'
import { MemorySessionStore } from '../../server/storage/memory.js'

const failures = []
const warnings = []
const ok = (name) => console.log(`  ✓ ${name}`)
const fail = (name, detail) => {
  failures.push(name)
  console.log(`  ✗ ${name}\n    ${detail}`)
}
const warn = (name, detail) => {
  warnings.push(name)
  console.log(`  ⚠ ${name}: ${detail}`)
}

/** Windows 上 npm 是 .cmd shim 且 Node 24 不允许直接 spawn，须过 shell；
 *  参数都是本脚本写死的固定串，没有注入面。CI（linux）同样兼容。 */
function npmAudit(args) {
  let raw
  try {
    raw = execFileSync('npm', ['audit', ...args, '--json'], {
      shell: true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
  } catch (error) {
    // npm 发现任意级别漏洞都可能退出 1；仍需解析报告，按本项目的严重度规则判定。
    if (error.status !== 1) throw error
    raw = error.stdout
  }
  const report = JSON.parse(raw)
  if (report.error || !report.vulnerabilities) {
    throw new Error('npm audit 未返回有效审计报告，请检查网络或 npm 审计服务')
  }
  return report
}

// ── 1. 依赖审计 ──────────────────────────────────────────────────────────────

function auditGate() {
  console.log('\n[1/3] 依赖审计（npm audit）')
  const report = npmAudit(['--omit=dev'])
  const vulnerabilities = Object.values(report.vulnerabilities || {})
  const blocking = vulnerabilities.filter((v) => v.severity === 'high' || v.severity === 'critical')
  if (blocking.length === 0) {
    const rest = vulnerabilities.length
    ok(`生产依赖无高危/严重漏洞${rest ? `（${rest} 个中低危仅记录）` : ''}`)
    if (rest) warn('生产依赖存在中低危', vulnerabilities.map((v) => `${v.name}(${v.severity})`).join(', '))
  } else {
    fail('生产依赖存在高危/严重漏洞', blocking.map((v) => `${v.name}: ${v.severity} → ${v.fixAvailable?.name || '无修复版本'}`).join('; '))
  }

  // 开发依赖只报告不拦截：vite/esbuild 的历史洞不影响线上产物
  try {
    const dev = Object.values(npmAudit([]).vulnerabilities)
    const devHigh = dev.filter((v) => v.severity === 'high' || v.severity === 'critical')
    if (devHigh.length) warn('开发依赖高危（不拦截）', devHigh.map((v) => v.name).join(', '))
  } catch {
    // 审计接口偶发 5xx 不该挡门禁
  }
}

// ── 2. 密钥/凭证扫描 ─────────────────────────────────────────────────────────
// 只扫高信号模式：宁可漏报不可误报成灾——误报会让门禁被人绕过。

export const SECRET_PATTERNS = [
  { name: '私钥块', pattern: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/ },
  { name: 'GitHub 令牌', pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}/ },
  { name: 'AWS 访问键', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'JWT 字面量', pattern: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\./ },
  {
    name: 'Cloudflare API 令牌',
    pattern: /(?:cloudflare[^\n]{0,80}?(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40}(?![A-Za-z0-9_-])[^\n]{0,80}?cloudflare)/i,
  },
]

export function findSecretMatches(content) {
  const hits = []
  if (typeof content !== 'string') return hits
  for (const { name, pattern } of SECRET_PATTERNS) {
    const match = content.match(pattern)
    if (match) hits.push({ name, match: match[0] })
  }
  return hits
}

// 硬编码学号（10 位、20 开头）：出现在 src/server/scripts 里就是往代码里塞真实账号。
// 用数字边界扫描全文，不能锚定文件开头；已知示例值（门禁/截图脚本）显式放行。
const STUDENT_ID_PATTERN = /(?<!\d)(20\d{8})(?!\d)/
export const ALLOWED_EXAMPLE_STUDENT_IDS = new Set(['2021001234'])

export function findStudentIds(content) {
  const ids = new Set()
  for (const match of String(content).matchAll(new RegExp(STUDENT_ID_PATTERN, 'g'))) {
    if (!ALLOWED_EXAMPLE_STUDENT_IDS.has(match[1])) ids.add(match[1])
  }
  return [...ids]
}

function scannablePath(path) {
  return !path.startsWith('dist/') && path !== 'package-lock.json'
}

function secretsGate() {
  console.log('\n[2/3] 密钥与凭证扫描（git 跟踪 + 未忽略的新文件）')
  // 除已跟踪文件外，还要扫「未跟踪但未被 gitignore」的新文件：
  // 本地提交前跑门禁时，新写的文件还没 git add，只扫 ls-files 会漏（对抗验证抓过）
  const gitBin = process.platform === 'win32' ? 'git.exe' : 'git'
  const listed = [
    execFileSync(gitBin, ['ls-files'], { encoding: 'utf8' }),
    execFileSync(gitBin, ['ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' }),
  ].join('\n')
  const candidates = listed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter(scannablePath)

  let hits = 0
  let scanned = 0
  for (const path of candidates) {
    let buffer
    try {
      buffer = readFileSync(path)
    } catch {
      continue
    }
    // 按内容而不是扩展名判断文本：.sh/.pem/.service/无扩展名密钥都可被扫描。
    if (buffer.includes(0)) continue
    scanned += 1
    const content = buffer.toString('utf8')

    for (const { name, match } of findSecretMatches(content)) {
      hits += 1
      fail(`发现${name}`, `${path}: …${String(match).slice(0, 24)}…`)
    }
    // 学号只扫源码与配置目录；测试与文档里的示例值不在此列。
    if (/^(src|server|scripts)\//.test(path)) {
      for (const id of findStudentIds(content)) {
        hits += 1
        fail('源码里硬编码了疑似学号', `${path}: ${id}（测试数据只允许出现在 tests/）`)
      }
    }
  }
  if (hits === 0) ok(`扫描 ${scanned} 个文本文件，未发现泄漏模式`)
}

// ── 3. 响应头探活（起真实应用） ──────────────────────────────────────────────

async function headersGate() {
  console.log('\n[3/3] 响应头探活（进程内起后端应用）')
  const store = new MemorySessionStore()
  const app = createBackend({ getSessionStore: () => store, allowedOrigins: [] })
  const response = await app.request('/api/health')

  const expected = {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  }
  let allGood = true
  for (const [header, want] of Object.entries(expected)) {
    const got = response.headers.get(header)
    if (got !== want) {
      allGood = false
      fail(`响应头 ${header}`, `期望 ${want}，实际 ${got ?? '缺失'}`)
    }
  }
  if (response.headers.get('x-powered-by')) {
    allGood = false
    fail('暴露实现栈', 'X-Powered-By 不该出现')
  }
  if (allGood) ok('no-store / nosniff / no-referrer 全部到位')
}

// ── 汇总 ────────────────────────────────────────────────────────────────────

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  auditGate()
  secretsGate()
  await headersGate()

  console.log(`\n安全门禁：${failures.length === 0 ? '通过' : `${failures.length} 项失败`}${warnings.length ? `，${warnings.length} 项警告` : ''}`)
  process.exit(failures.length === 0 ? 0 : 1)
}
