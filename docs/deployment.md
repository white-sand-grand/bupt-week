# 部署

目标形态：**前端在 GitHub Pages，后端在 Cloudflare Workers**，两边独立发布。

```
https://<user>.github.io/<repo>/          ← GitHub Pages（Vite 构建产物）
https://bupt-week.<subdomain>.workers.dev ← Cloudflare Workers（Hono）
```

## 0. 当前生产形态：自托管 + Cloudflare Tunnel（2026-12 起）

线上实际部署为**前后端同源自托管**（`*.workers.dev` 在国内不可达）：

```
https://<你的域名>/          ← 反向代理静态托管 dist/
https://<你的域名>/api/**    ← 反向代理 → Node（只监听回环）
https://<你的域名>/file/**   ← 课件/附件流式代理
```

- 进程：Node 单实例（systemd 单元，专用低权限用户），只监听 `127.0.0.1`；
  用 `WorkingDirectory` 把 `.sessions.local.d/`（会话）和 `.business.local.d/`
  （班级/Agent 单快照）固定在数据目录，代码升级不碰数据
- 数据权限：目录 0700、记录 0600；内容含学校会话 token 与班级数据，
  备份必须加密或仅 root 可读
- 反代：透传 `Host $host`、`X-Forwarded-Proto`、`X-Real-IP $remote_addr`；
  隧道回环来源固定 https，局域网直连按 `$scheme`；真实 IP 头只信任回环来源写入的值
- 对外：独立 Cloudflare Tunnel（本地 ingress 文件），**不要复用 dashboard 远程托管的
  共享隧道**——那种隧道的本地 config.yml ingress 会被远程配置覆盖
- 环境变量：`HOST=127.0.0.1`、`TRUST_PROXY=1`、`CORS_ORIGINS`（含公网与局域网来源）、
  `FRONTEND_URL`；可选 `NODE_OPTIONS=--dns-result-order=ipv4first`
- 前端构建：**不设 `VITE_BACKEND_URL`**（同源相对路径，CSP `connect-src 'self'`）
- 更新：`sh scripts/deploy-server.sh`（需设置 `DEPLOY_HOST`；本地测试 + 构建 + tar 上传 +
  `npm ci --omit=dev` + 重启）
- 限流：Node 入口 `TRUST_PROXY=1` 时用反代覆写的 `X-Real-IP` 分桶（否则所有公网
  用户共享 127.0.0.1，10 次错密码全站锁 10 分钟）；反代层另做兜底限速
- 局域网直连（可选）：反代额外监听内网地址的端口，`CORS_ORIGINS` 加入该来源。
  注意这是 **HTTP 明文**，只适合可信内网；企业微信登录依赖 Secure cookie，
  只能在 https 公网域名下用
- 发行版差异：某些系统（如带 SELinux 的发行版）对反代可监听端口有白名单，
  换端口要同步调整，否则 `bind() Permission denied`

Workers / Pages 部署方式仍保留为备用（见下文），但 `*.workers.dev` 在国内不可达。

### 慢连接与静态资源加载

先分别测内网反代、公网首页、`/api/health` 与带哈希的 JS/CSS，区分源站处理、
隧道往返与静态下载。`CF-Cache-Status: HIT` 才能证明该次请求命中了边缘缓存；
浏览器缓存命中和 CF 边缘命中是两件事。

Nginx 的站点 `server` 块可加入下列配置，并把两个 `location` 的内容合并进已有块：

```nginx
gzip_vary on;
gzip_proxied any;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_types text/css application/javascript image/svg+xml;

location /assets/ {
    gzip on;
    try_files $uri =404;
    expires 30d;
    add_header Cache-Control "public, immutable";
}

location / {
    gzip on;
    add_header Cache-Control "no-cache";
    try_files $uri $uri/ /index.html;
}
```

压缩仅在静态路径开启，减少静态缓存未命中时穿过 Tunnel 的字节。
带哈希资源长期缓存；HTML 每次重验证，避免继续指向旧版本。
`/api/`、`/file/` 的代理配置独立保留，个人数据继续 `no-store`，不设置全站 Cache Everything。
修改前备份站点配置，`nginx -t` 通过后 reload，再实测响应的 `Content-Encoding`、
`Cache-Control` 与下载功能。Cloudflare 的行为依据见
[Origin Cache Control](https://developers.cloudflare.com/cache/concepts/cache-control/)。

### 实验提交的附件上传限额

实验性站内提交会把附件经 `/api/ucloud/assignment/upload` 转发到学校。nginx
默认的 `client_max_body_size 1m` 会在请求到达 Node 前返回 413，常见 PDF / Word
附件直接失败；前端 `AssignmentSubmitPanel.vue` 的 `MAX_FILE_BYTES` 也按同一上限
预检。若启用该功能，给上传路径单独放宽（与 Cloudflare 套餐的请求体上限对齐，
当前取 100 MB）：

```nginx
# 精确匹配优先于 /api/ 前缀；proxy_set_header 必须与现有 /api/ 块保持一致
location = /api/ucloud/assignment/upload {
    client_max_body_size 100m;
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $bupt_week_proto;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_request_buffering off;
    proxy_read_timeout 300s;
}
```

`$bupt_week_proto` 是 §0 里隧道/局域网直连的来源映射；若站点没有这个 map，
换成与现有 `/api/` 块相同的变量。改完先 `nginx -t`，再实际传一个大于 1 MB
的附件验证；前端上限与这里的 `client_max_body_size` 应保持同步。

前端的健康检查与登录恢复并行，健康检查等待上限为 10 秒；这能避免状态灯拖住
企微识别，但不会缩短底层 DNS/TLS 与跨境链路耗时。

构建产物的主题预置与模块入口脚本带 `data-cfasync="false"`，避免 Cloudflare
Rocket Loader 改写执行顺序、额外下载脚本后才启动页面；该属性在 Vite 生成最终
标签后加入，并位于 `src` 前。见 [Rocket Loader 排除脚本](https://developers.cloudflare.com/speed/optimization/content/rocket-loader/ignore-javascripts/)。

**发布产物与测试产物分开。** 浏览器跨域测试会使用 `backend.example.invalid`
作为哨兵域名，只能构建到临时目录；Pages 构建测试也使用临时目录。门禁结束后的
`dist/` 必须仍是正式构建。发布时先上传新哈希资源，再原子替换 `index.html`；
保留旧哈希资源供尚未刷新的页面使用。若线上请求出现 `.invalid`，应重新发布
正式构建，不能通过调整 DNS 或 Tunnel 来修复。

## 1. 为什么这么分

GitHub Pages 只服务静态文件，跑不了 Node。而本项目必须有服务端（见 README「为什么必须有后端」）。所以是静态前端 + 独立后端。

选 Cloudflare Workers 而不是自己找台 VPS：

- 免费额度对单用户个人工具完全够（10 万次请求/天）
- 不用维护服务器、不用配 HTTPS、不用管进程守护
- Hono 基于 Web 标准，**server/ 下的代码原样跑在 Workers 上**，不需要为部署目标写第二套

**代价与风险，说清楚：**

1. **`workers.dev` 域名在部分校园网/国内网络下不稳定。** 这是真实存在的风险，我不打算假装没有。缓解办法：Workers 可以绑自己的域名（需要你有域名），或者退回到 VPS 部署——后端代码不用改，`npm run server` 即可。
2. **没有文件系统。** 会话存储必须换成 KV。这正是 `createBackend` 把存储做成注入参数的原因。
3. **免费版 Workers 有 CPU 时间限制**（每次请求 10ms CPU，不含等待 IO）。本项目的耗时全在等学校服务器响应，不触这个限制。

## 2. 一次性准备

```sh
# 登录 Cloudflare
npx wrangler login

# 建 KV 命名空间，把输出的 id 填进 wrangler.toml
npx wrangler kv namespace create SESSIONS
```

`wrangler.toml`：

```toml
name = "bupt-week"
main = "server/entries/worker.js"
compatibility_date = "2025-01-01"

[vars]
CORS_ORIGINS = "https://<user>.github.io"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<上一步的 id>"
```

`CORS_ORIGINS` 填你的 Pages 地址。**只填协议+域名+端口，不带路径**——`https://user.github.io` 而不是 `https://user.github.io/BUPT-week/`。CORS 校验的是 origin，不含 path。

## 3. 后端部署

```sh
npm run deploy:worker     # wrangler deploy
```

发布后记下 Workers 地址，形如 `https://bupt-week.<subdomain>.workers.dev`。

### 本地先验证 Workers 行为

```sh
npx wrangler dev          # 本地模拟 Workers 运行时，含 KV
```

**不要跳过这一步直接 deploy。** KV 的最终一致性、`getSetCookie` 的可用性、冷启动行为，都值得在本地先撞一次。

### 国内可达：workers.dev 被墙的两个解法 【实测 2026-10-26】

`*.workers.dev` 在国内被 DNS 污染 + 连接层封锁（本机解析到 Facebook IP，`--resolve` 指真实 CF IP 也是 000），手机蜂窝流量部分运营商能通、家宽/校园网普遍不通。**封的是 `workers.dev` 这个域名，不是 Cloudflare 整体**——绑自定义域名即可绕开。本机实测数据（同一网络）：

| 目标 | 结果 |
|---|---|
| `*.workers.dev` | 000，完全不通 |
| CF 自定义域上的知名服务（gh-proxy.com） | 200，TTFB 3.2s——可达但慢 |
| 腾讯 EdgeOne（edgeone.ai / *.edgeone.app） | 200，0.45–1.7s——腾讯香港节点，国内体验好 |
| 前端 `github.io` | 200，0.95s——前端当前可达，不用动 |

**解法 A：Worker 绑自定义域名（推荐，改动≈0）**

1. 弄一个域名：买一个（.top/.xyz 首年 ¥10 内）或用免费域（如 DigitalPlat dpdns.org，需实名审核，免费域名有失效风险，正式用建议付费）。
2. 域名接入 Cloudflare（免费计划，注册商处改 NS，等 zone 激活）。
3. `wrangler.toml` 加一行路由（zone 激活前 deploy 会报错，先加域再加这行）：

   ```toml
   routes = [{ pattern = "api.<你的域名>", custom_domain = true }]
   ```

4. `npx wrangler deploy`——Cloudflare 自动签证书、建 DNS，无需手动配。
5. 仓库 **Settings → Variables → Actions** 把 `VITE_BACKEND_URL` 从 workers.dev 改成 `https://api.<你的域名>`，推送 master 让 Pages 重建（它是构建期变量，改了必须重构建）。
6. `CORS_ORIGINS`/`FRONTEND_URL` 不用动（前端 origin 没变）；企微回调地址按请求 Host 推导，自动跟随新域。
7. 验收：家宽/校园网无代理打开前端 → 登录 → 看作业，全通。

速度预期：国内用户落到 CF 海外节点，TTFB 1–3s（见实测），晚高峰可能更差。本项目请求本身要多跳学校服务器，占比可接受。想提速可玩 CloudflareSpeedTest 优选 IP，但那是另一个坑，先不展开。

**解法 B：整体迁腾讯 EdgeOne Pages（国内体验最好，半天～一天工作量）**

EdgeOne Pages（腾讯，免费）官方提供 Hono 模板与 CF 迁移文档，默认域 `*.edgeone.app` 免备案、非大陆可用区（香港节点）国内实测可达。迁移点：

- 入口：写 `functions/[[default]].js` catch-all 把请求转给现有 Hono app（约 20 行，`server/app.js` 零改动）。
- KV：EdgeOne KV **key 只允许字母数字下划线**——现有 key 含 `:`（`class:{uuid}:members` 等）和 `-`（UUID），需要一层 key 转义适配器（`storage/` 本来就是注入式，加一个 EdgeOneKvStore 即可）；`put` 无 TTL 参数，但本项目判活靠值内 `expiresAt`（is-live 契约），只影响垃圾回收不影响正确性。
- 全链路重验收：CAS/企微 OAuth/文件代理/深链都要在新域上再点一遍。

结论：先用解法 A 当天解决可用性；EdgeOne 留作国内体验有硬需求时的后续选项。

## 4. 前端部署

前端需要知道后端地址，构建时注入：

```sh
VITE_BACKEND_URL=https://bupt-week.<subdomain>.workers.dev npm run build
```

**只写来源，不带路径、不带尾斜杠。**

GitHub Actions 已配好（`.github/workflows/deploy.yml`），推送到 `master` 自动跑测试、构建、发布。需要做两件事：

1. 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**
2. 仓库 **Settings → Secrets and variables → Actions → Variables** 新建 `VITE_BACKEND_URL`，值为 Workers 地址

改了 `VITE_BACKEND_URL` 必须重新构建才生效——它是构建期变量，不是运行时变量。

### 仓库名带子路径的情况

如果仓库名不是 `<user>.github.io`，Pages 地址会带子路径（`https://<user>.github.io/BUPT-week/`）。`vite.config.js` 里 `base: './'` 已经处理了这种情况，静态资源用相对路径引用，无需额外配置。

### 自定义域名（可选）

Pages 绑自定义域名：仓库里放 `CNAME` 文件写域名，DNS 加 CNAME 指向 `<user>.github.io`。后端要同步改 `CORS_ORIGINS`。

## 5. 本地开发

```sh
npm ci

# 终端 A
npm run server          # 后端 → 127.0.0.1:8787

# 终端 B
npm run dev             # 前端 → 127.0.0.1:5173，/api 代理到 8787
```

开发时前端与后端**同源**，不需要配 CORS。后端默认只绑 `127.0.0.1`，不暴露到局域网。

### 本机走了代理的话

**Node 的 `fetch` 默认不读 `HTTP_PROXY`。** 如果开发机设了代理环境变量，后端连学校会直接
`ETIMEDOUT`——而 `curl` 是能通的，很容易误判成学校挂了。

两个 npm script 已带上 `NODE_USE_ENV_PROXY=1`（没有代理时它是空动作，无害）。
这个变量**只有 Node 24+ 认识**，Node 20/22 会被静默忽略；老版本要么升 Node，
要么自己用支持代理的方式起服务。

Cloudflare Workers 不受影响——它的 `fetch` 不走系统代理，直连。

> 副作用：`VAR=value cmd` 这种写在 script 里的形式在 Windows `cmd` 下不成立。
> Windows 上请用 PowerShell 设 `$env:NODE_USE_ENV_PROXY=1` 后再手动跑命令，
> 或者直接升到 Node 24 并用 WSL。

## 6. 凭证与会话的运维事实

| 环境 | 会话存哪 | 重启后 | 多实例 |
|---|---|---|---|
| 本机 Node | `.sessions.local.d/`（目录 0700，记录 0600） | 恢复 | 单实例 |
| Workers + KV | KV，带 TTL | 保留 | 多实例共享 |
| Workers 无 KV | 内存 | 丢失 | 不共享 |

**强烈建议配 KV。** 不配的话用户每次冷启动都可能要重新登录——Workers 的 isolate 随时可能被回收，内存会话不可靠。

Node 按键异步落盘，写入成功后接口才返回；同一目录只运行一个后端进程。
升级时旧 `.sessions.local` 会在首次访问存储时自动迁移，全部成功后删除旧文件。
备份应保存整个 `.sessions.local.d/` 目录，迁移前则保存旧文件。

会话 TTL 设 7 天（与 MYUCLOUD 一致）。上游会话可能提前失效，届时提示重新登录即可，不需要更短的 TTL。

### 登录限速

三个登录接口（`/api/auth/login`、`/api/ucloud/login`、`/api/jwgl/login`）内置了
进程内限速：同一来源 IP 10 分钟内密码错 10 次后返回 429。它挡的是单一来源的
低成本爆破；分布式攻击、以及 Workers 多 isolate 各自计数的问题，应用层挡不住。

另外五个匿名入口每次命中都会写一条 KV、打第三方或流式转发大文件，应用层已按
同 IP 每分钟限次：`/api/auth/wecom/start`（10 分钟 30 次，企微回流 state 暂存）、
`/api/sources/github` 与 `/api/sources/github/contents`（60 次/分钟，GitHub 匿名
配额 60 次/小时按本站出口 IP 全站共享）、`/api/sources/github/download`
（20 次/分钟，单文件可达 100 MB）、`/api/byrdocs/search`（30 次/分钟）。
这些路径还带来源准入：请求只要带 Origin/Referer 就必须命中前端白名单，挡住把
接口当免费外链挂到别的站点；非浏览器直连不受准入约束，靠限速与 WAF 兜底。

上线后建议在 Cloudflare 控制台给后端域名加 **WAF 限速规则**（同 IP 对以下
八个路径限速），作为外层兜底：`/api/auth/login`、`/api/ucloud/login`、
`/api/jwgl/login`、`/api/auth/wecom/start`、`/api/sources/github`、
`/api/sources/github/contents`、`/api/sources/github/download`、`/api/byrdocs/search`。

Node 以 TCP 连接的来源地址分桶，忽略客户端提供的 `CF-Connecting-IP`、
`X-Forwarded-For` 和 `X-Real-IP`。如果前面有 Vite 或反向代理，应用看到的是代理
地址；公网部署应在代理层按真实客户端 IP 限速。Workers 使用 Cloudflare 覆写的来源头。

## 7. 发布前检查

- [ ] `npm test` 全绿
- [ ] `npm run test:browser` 全绿（需先 `npx playwright install chromium`）
- [ ] `npx wrangler dev` 下能完成两个系统的登录
- [ ] `CORS_ORIGINS` 已改成真实 Pages 地址，且**不含路径**
- [ ] 无痕窗口打开 Pages 地址，登录 → 看课表 → 看作业 → 点跳转按钮，全通
- [ ] 跳转按钮打开的云邮页面确实是**那一门作业**的提交页，不是列表页也不是首页
- [ ] 后端日志里没有出现密码或完整 token（只允许长度和前后的 redact 形式）

## 8. 浏览器测试

### 班级与 Agent API 的新存储

班级和 Agent API 现在需要 `wrangler.toml` 中的 `BUSINESS` Durable Object 绑定及
`business-v1` SQLite migration，学校会话继续使用 SESSIONS KV。旧 CLASSES KV
仅作只读迁移来源，不能删除绑定后直接丢弃历史班级。

升级前备份 CLASSES；先在 `npx wrangler dev` 中验证旧班级导入、并发录入、重试
和撤销，再部署。所有新旧网页接口一起切换到事务存储，避免旧版后端继续写 KV。
切换后不要直接降级回读取旧 KV 的版本；应保留新存储并做有数据迁移的回滚。

Node 业务数据在 `.business.local.d/`，会话仍在 `.sessions.local.d/`，备份两者；
同一业务目录只运行一个进程。不新增账号体系或个人资料源云同步。
完整授权与调用说明见 [Agent API](agent-api.md)。

部署前除了接口测试，还要过一遍真实浏览器——接口测试覆盖不到 blob 落盘、`<a download>`
的文件名、以及 CORS 在真实浏览器里的放行/拦截。

```sh
npx playwright install chromium   # 只需完整的 chromium 构建
npm run test:browser
```

它内部会自己起后端、Vite dev server 和两个跨域静态源，不需要你手动准备。
chromium 装不上的机器上这条会直接报错并提示安装命令，不会假装通过。

## 9. 出问题时先看哪里

| 现象 | 先查 |
|---|---|
| 前端白屏，Console 报 CORS | `CORS_ORIGINS` 是否含路径 / 是否少了协议 |
| 登录一直失败，stage 在 `cas-get` | 校园网能否直连 `auth.bupt.edu.cn` |
| 报 `cas-connect` 且提到代理 | 开发机走了代理但 Node 的 fetch 不读它，见第 5 节 |
| 能登录但课表空 | 教务处会话过期，重新登录 |
| 作业列表空，课表正常 | 云邮 token 过期且续期失败 |
| 跳转按钮打开了登录页 | 用户浏览器没有云邮会话，属预期，登一次 |
| Workers 偶尔 500 | `wrangler tail` 看实时日志 |
