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
  用 `DATA_DIR=/var/lib/bupt-week` 把 `.sessions.local.d/`（会话）与
  `.business.local.d/`（班级/Agent 单快照）固定在发布目录之外的独立数据目录
  （未设置 `DATA_DIR` 时兼容退回进程当前目录）；服务账号必须对该目录有写权限，
  代码升级/回滚不碰数据
- readiness：`/api/health` 保持 liveness；`/api/ready` 检查会话/业务存储可用性
  （Node 文件存储 `check()` 验证目录可读写；Workers 要求 `SESSIONS` 与 `BUSINESS`
  绑定都存在），结果缓存 5 秒，失败返回 503 且只给通用文案「服务尚未就绪」，
  不泄露路径/绑定 ID。回环 Host 可访问 health/ready 供部署脚本探活；Worker 缺绑定
  或配置非法时 readiness 非 200（非法配置 fail closed 返回 503）
- 数据权限：目录 0700、记录 0600；内容含学校会话 token 与班级数据，
  备份必须加密或仅 root 可读
- 反代：透传 `Host $host`、`X-Forwarded-Proto`、`X-Real-IP $remote_addr`；
  隧道回环来源固定 https，局域网直连按 `$scheme`；真实 IP 头只信任回环来源写入的值
- 对外：独立 Cloudflare Tunnel（本地 ingress 文件，可部署在稳定中继机），
  **不要复用 dashboard 远程托管的共享隧道**——那种隧道的本地 config.yml ingress 会被远程配置覆盖
- 环境变量：`NODE_ENV=production`、`HOST=127.0.0.1`、`TRUST_PROXY=1`、
  `PUBLIC_BACKEND_ORIGIN=https://<你的域名>`、`CORS_ORIGINS`、`FRONTEND_URL`、
  `DATA_DIR=/var/lib/bupt-week`；可选 `NODE_OPTIONS=--dns-result-order=ipv4first`
- 前端构建：**不设 `VITE_BACKEND_URL`**（同源相对路径，CSP `connect-src 'self'`）
- 发布布局：稳定入口 `/opt/bupt-week` 是指向 `/opt/bupt-week-releases/<release>` 的
  符号链接；每次部署新建独立版本目录（含 `node_modules`、`server`、`dist`），
  systemd 的 `ExecStart` 固定走 `/opt/bupt-week/server/entries/node.js`，nginx 的
  `root` 固定指向 `/opt/bupt-week/dist`。旧版本目录不自动删除，失败版本保留供排查。
  `DATA_DIR` 默认 `/var/lib/bupt-week`，属主为 systemd 服务账号（默认 `buptweek`）；
  该账号必须对数据目录有读写权限，发布目录归 root 且不可被服务账号写。
- 更新：`DEPLOY_HOST=root@<你的服务器> bash scripts/deploy-server.sh`（也可设置
  `REMOTE_DIR` 默认 `/opt/bupt-week`、`RELEASES_DIR` 默认 `/opt/bupt-week-releases`、
  `DATA_DIR` 默认 `/var/lib/bupt-week`、`SERVICE_NAME` 默认 `bupt-week`、
  `SERVICE_USER` 默认 `buptweek`、`NODE_BIN_DIR` 留空则自动探测版本化 Node 路径、
  `RELEASE_NAME` 默认 `<git短哈希>-<时间戳>`）。流程：本地 `npm test` + 构建 →
  临时 tar 文件 + sha256 → 远端暂存到独立发布目录并 `npm ci --omit=dev` →
  以服务账号预检并确认数据目录可写 → 停服 → 在停服窗口内以服务账号写入升级前、
  升级后哨兵 → 原子替换稳定符号链接 → `systemctl start` → 只认 `/api/ready` 精确
  HTTP 200 且 JSON `success=true`（302 不算成功）→ 只读校验两个哨兵。
  `DATA_DIR` 位于稳定入口或发布目录内会直接拒绝；稳定入口存在但不是符号链接时拒绝覆盖
  （先迁移）；首次安装无旧版本时失败会移除新链接、停止服务并报告「无上一版本可回滚」；
  start/readiness/哨兵失败立即把符号链接切回上一版本、重启旧版本并以服务账号校验哨兵。
  哨兵写入只发生在停服窗口内；服务运行时只做只读校验，避免独立哨兵进程与在线事务
  并发改写同一份业务快照。哨兵以服务账号写入，避免 root 产物落到数据目录后服务账号只读不了。脚本未在非 root
  SSH 或缺失 `runuser` 的服务器上做隐式降级，会直接报错。
- 示例 systemd 片段（数据目录独立于发布目录）：
  ```
  [Service]
  User=bupt-week
  Environment=DATA_DIR=/var/lib/bupt-week
  Environment=HOST=127.0.0.1
  Environment=TRUST_PROXY=1
  ```
  启动前确保 `/var/lib/bupt-week` 属主是服务账号（或对该目录有读写权限）。
- 限流：Node 入口 `TRUST_PROXY=1` 时用反代覆写的 `X-Real-IP` 分桶（否则所有公网
  用户共享 127.0.0.1，10 次错密码全站锁 10 分钟）；反代层另做兜底限速
- 后端生产业务只接受 `PUBLIC_BACKEND_ORIGIN` 的 Host；保留局域网反代入口时，
  nginx 必须明确校验其 Host、覆写为规范后端 Host，并将内网来源加入 `CORS_ORIGINS`。
  企业微信登录依赖 Secure cookie，回调始终使用 https 公网域名
- 发行版差异：某些系统（如带 SELinux 的发行版）对反代可监听端口有白名单，
  换端口要同步调整，否则 `bind() Permission denied`

Workers / Pages 部署方式仍保留为备用（见下文），但 `*.workers.dev` 在国内不可达。

### 稳定中继形态

当源站机的国际出口不稳定时，可把 `cloudflared` 放到另一台**无公网 IP 也可**、但能同时访问
Cloudflare 和源站内网地址的机器上：

```
用户 -> Cloudflare -> 中继机 cloudflared -> 内网 nginx:8443 -> Node
```

- 中继机只需要出站 TCP 7844 到 Cloudflare，以及到源站 `8443` 的内网访问。
- 先新增中继 connector 做 canary，确认公网成功率和连接日志稳定后，再停用源站机上的 connector。
- Tunnel 凭证与 ingress 文件只放服务器，权限 `0600`，不要提交仓库。
- 回滚时重新启用源站机 connector；不要同时让两条不稳定链路长期分摊流量。

### 后端 origin、Host 与可信代理（A1）

`PUBLIC_BACKEND_ORIGIN` 和 `CORS_ORIGINS` 的每项只能填纯 origin：
`https://example.org` 或 `https://example.org:8443`，不能带路径、尾斜杠、查询参数、
片段或凭证。`FRONTEND_URL` 可以带 Pages 子路径，例如
`https://user.github.io/bupt-week/`，但同样不能含凭证、查询参数或片段。
三项均在 Node 启动 / Worker 首次初始化时校验，错误配置立即失败。

Node 在 `NODE_ENV=production`、`TRUST_PROXY=1` 或非回环监听时必须配置
`PUBLIC_BACKEND_ORIGIN`；未配置的普通本地开发仅接受回环 Host。
Worker 始终要求显式配置，不根据请求 Host 或转发头猜测公开地址。
仓库 `wrangler.toml` 中的空值是必填项，部署前必须替换为实例的实际公开 origin。

所有路由（包括 OPTIONS）先校验 Host，再访问学校或存储。域名大小写和默认端口
规范化后比较；其他端口、尾点或未知 Host 返回 403。企微 callback 固定使用公开
origin，不受 `X-Forwarded-Host` / `X-Forwarded-Proto` 影响。
`GET/HEAD /api/health` 额外接受回环 Host，部署脚本原有
`curl http://127.0.0.1:8787/api/health` 可继续使用；这个例外不放行任何业务接口。

当前 `TRUST_PROXY=1` 仅支持本机反代：`HOST` 必须绑定回环 IP（如 `127.0.0.1`
或 `::1`），绑定 `0.0.0.0` 等地址会启动失败。每次请求还检查真实 TCP 连接来源，
只有回环连接才能采用代理覆写的 `X-Real-IP` 和单值 `http/https` 转发协议；其他
连接和默认关闭状态一律忽略这些头。固定公开 origin 优先于转发协议。
Worker 忽略客户端提供的这些代理信任信号。

nginx 必须拒绝未知 Host，并覆写代理头；不要让默认站点把任意 Host 转入 Node。
以下为本机 Tunnel 的最小示意（替换域名和静态目录；已有默认站点应合并而非重复创建）：

```nginx
# 本机 Tunnel 连接的 HTTP 入口。HTTPS 监听也应配置拒绝未知 Host 的默认站点。
server {
    listen 127.0.0.1:8080 default_server;
    server_name _;
    return 444;
}

server {
    listen 127.0.0.1:8080;
    server_name week.example.org;
    root /srv/bupt-week/dist;

    location / {
        try_files $uri $uri/ /index.html;
    }
    location ~ ^/(api|file)(/|$) {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host week.example.org;
        # 该入口仅供本机 Tunnel，公网 HTTPS 在 Cloudflare 终止，不读客户端转发头。
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Real-IP $remote_addr;
    }
}
```

上例 `$remote_addr` 是 nginx 看到的连接来源；若经 Tunnel 需要还原用户 IP，
先仅对实际 Tunnel 回环来源配置 nginx real-IP 信任，再覆写 `X-Real-IP`。
禁止对所有来源信任客户端 IP 头。非默认公网端口必须在 `PUBLIC_BACKEND_ORIGIN`
与 nginx 覆写的 Host 中一致填写，不能用省略端口的 `$host` 代替。

如需保留已有内网入口，在 nginx 明确列出允许的域名/IP 与端口（可用 `$http_host`
的 map 精确校验），通过后再把代理 Host 覆写为公开后端 Host，并保留内网 CORS
白名单。未知 Host 必须先拒绝；不能无条件把所有 Host 改成可信域名。这样内网
页面可继续同源调用，企微回调仍固定到公开 HTTPS 地址。

上线前先配置公开 origin 和前端来源，再 `nginx -t` 并重载反代，最后更新后端。
从服务器分别验证配置 Host 的业务请求、回环健康检查和未知 Host 的拒绝；再用
手机微信验证 start → callback → Pages 子路径回流。回滚应保留 Host 白名单和
固定回调边界；该批次不修改会话/业务存储格式。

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
PUBLIC_BACKEND_ORIGIN = "https://bupt-week.<subdomain>.workers.dev"
FRONTEND_URL = "https://<user>.github.io/<repo>/"

[[kv_namespaces]]
binding = "SESSIONS"
id = "<上一步的 id>"
```

`CORS_ORIGINS` 填你的 Pages origin（不带路径或尾斜杠），`PUBLIC_BACKEND_ORIGIN`
填后端实际公开 origin；`FRONTEND_URL` 填完整 Pages 地址（允许子路径）。

## 3. 后端部署

```sh
npm run deploy:worker     # wrangler deploy
```

发布后记下 Workers 地址，形如 `https://bupt-week.<subdomain>.workers.dev`。

### 本地先验证 Workers 行为

```sh
npx wrangler dev --local --var PUBLIC_BACKEND_ORIGIN:http://127.0.0.1:8787
# 本地模拟 Workers 运行时，含本地 KV；覆盖公开 origin，避免把本机 Host 当未知域名拒绝。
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
5. 同步把 `PUBLIC_BACKEND_ORIGIN` 改成新后端 origin 并重新部署 Worker；仓库
   **Settings → Variables → Actions** 把 `VITE_BACKEND_URL` 从 workers.dev 改成
   `https://api.<你的域名>`，推送 master 让 Pages 重建（它是构建期变量，改了必须重构建）。
6. `CORS_ORIGINS`/`FRONTEND_URL` 不用动（前端 origin 没变）；企微回调始终使用
   `PUBLIC_BACKEND_ORIGIN`，旧后端域名的业务请求将被拒绝。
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
备份应保存整个 `.sessions.local.d/` 目录与 `.business.local.d/`，迁移前则保存旧文件。
文件存储初始化时做有界过期扫描（每批 100 个记录），之后按 5 分钟低频继续清理；
Memory/KV L1 有容量上限（默认 1000 项，LRU 淘汰）；企微一次性上下文不进入 KV L1。
限流桶 Map 也有容量上限（默认 1000 个来源）并带过期队列清理；移动教务整学期缓存
并发冷请求共享同一在途 Promise。

### `/file` 代理预算与超时

`/file/*` 按来源 IP 限制 60 次/分钟、最多 8 个并发流（超出 429 + `Retry-After`）；
连接超时 15 秒，传输空闲超时 60 秒（每个数据 chunk 重置，慢速大文件只要持续有
数据就不会被总时长截断）；上游 3xx 不跟随（`redirect: manual`，直接视为上游故障）；
响应强制 `Cache-Control: private, no-store` 并剥离上游 `Set-Cookie`。**字节预算由
边缘（nginx / Cloudflare WAF）拦截**，应用层只做请求次数与并发限制。

会话 TTL 设 7 天（与 MYUCLOUD 一致）。上游会话可能提前失效，届时提示重新登录即可，不需要更短的 TTL。

### 结构化日志与降级计数

Node / Workers 共用 `server/log-redact.js`，日志是单行 JSON，字段严格白名单：
`ts`、`level`、`event`、`requestId`、`method`、`route`、`status`、`stage`、`code`、
`durationMs`、`reason`、`count`、`retryAfter`、`upstreamStatus`、`upstreamCode`、`port`。
请求日志只记录 5xx（`error`）、429（`rate_limit`）与静默降级（`degraded`）；
`route` 取 Hono 路由模板（如 `/api/agent/v1/classes/:classId/assignments`、`/file/*`，
未匹配为 `/*`），不记录 raw URL/query、请求体、请求头、原始异常 message/stack。
日志不记录 password、学号、sessionId、token、cookie、Agent Key 或签名 URL，也不做
凭证前后缀截断脱敏——凭证片段同样不允许落盘。`requestId` 每次请求随机生成，
同一次请求的 5xx/429/降级日志共用该 ID。降级 `reason` 包括 `course-list-failed`、
`course-fetch-failed`、`subrequest-budget`、`jwgl-*`、`byrdocs-unavailable` 等；
`count` 是该 reason 在当前进程内的累计降级次数（Node 单实例可直接观测，Workers
多 isolate 各自计数）。

### 登录限速

三个登录接口（`/api/auth/login`、`/api/ucloud/login`、`/api/jwgl/login`）及补填教务
密码接口内置进程内限速：同一来源 IP 10 分钟内密码错 10 次后返回 429（只统计明确
密码失败阶段；并发请求在进入 handler 前先占失败额度，无法用突刺绕过；429 带
`Retry-After`）。登录类 POST 要求 `application/json` 并在进入限速前校验来源白名单。
它挡的是单一来源的低成本爆破；分布式攻击、以及 Workers 多 isolate 各自计数的问题，
应用层挡不住。

另外的匿名入口每次命中都会写一条 KV、打第三方或流式转发大文件，应用层已按同 IP
限次：`/api/auth/wecom/start`（10 分钟 30 次、单实例每日 300 次，企微回流 state
暂存）、`/api/auth/wecom/callback`（10 分钟 60 次，且必须有 start 写入的服务端一次性
上下文才继续换票）、`/api/sources/github` 与 `/api/sources/github/contents`
（60 次/分钟，GitHub 匿名配额 60 次/小时按本站出口 IP 全站共享）、
`/api/sources/github/download`（20 次/分钟，单文件可达 100 MB）、
`/api/byrdocs/search`（30 次/分钟）。
除企微 callback（回流 Referer 是学校域名，改用一次性上下文绑定）外，这些匿名入口
与登录接口都带来源准入：请求只要带 Origin/Referer 就必须命中前端白名单，挡住把
接口当免费外链挂到别的站点；非浏览器直连不受准入约束，靠限速与 WAF 兜底。

GitHub 资料源另在 `server/services/github.js` 统一执行按后端实例共享的 **50 次/小时**
预算（覆盖 sources、班级资料源与 Agent 三条路径），实际出站前原子预留：每次出站扣
1 次，下载的 contents + blob 两次出站扣 2 次（contents 元数据 60 秒缓存命中时只扣
blob 1 次）。参数校验失败与缓存命中不扣额；已发出的出站请求即使失败（网络错误、
404/422、上游限流）也扣额。额度耗尽或上游限流返回 429 并带 `Retry-After`。
该预算是 Node 单实例进程内计数；Workers 多 isolate 不共享，需要 Durable Object 或
边缘 WAF，不能用最终一致的 KV 做精确预算。浏览器侧另受每 IP 限速兜底。

上线后建议在 Cloudflare 控制台给后端域名加 **WAF 限速规则**（同 IP 对以下
八个路径限速），作为外层兜底：`/api/auth/login`、`/api/ucloud/login`、
`/api/jwgl/login`、`/api/auth/wecom/start`、`/api/sources/github`、
`/api/sources/github/contents`、`/api/sources/github/download`、`/api/byrdocs/search`。

Node 以 TCP 连接的来源地址分桶，忽略客户端提供的 `CF-Connecting-IP`、
`X-Forwarded-For` 和 `X-Real-IP`。仅在 `TRUST_PROXY=1` 且真实连接来源为回环时，
采用本机反代覆写的 `X-Real-IP` 分桶；代理层仍需真实客户端 IP 限速。
Workers 使用 Cloudflare 覆写的来源头。

## 7. 发布前检查

- [ ] `npm test` 全绿
- [ ] `npm run test:browser` 全绿（需先 `npx playwright install chromium`）
- [ ] 本地 `npx wrangler dev --local --var PUBLIC_BACKEND_ORIGIN:http://127.0.0.1:8787` 下能完成两个系统的登录
- [ ] `PUBLIC_BACKEND_ORIGIN` 已填后端真实 origin，`CORS_ORIGINS` 不含路径或尾斜杠，`FRONTEND_URL` 保留 Pages 子路径
- [ ] 配置 Host / 回环健康检查成功，未知 Host 的 start/callback 在访问 CAS 前拒绝
- [ ] 无痕窗口打开 Pages 地址，登录 → 看课表 → 看作业 → 点跳转按钮，全通
- [ ] 跳转按钮打开的云邮页面确实是**那一门作业**的提交页，不是列表页也不是首页
- [ ] 后端日志为字段白名单 JSON，不含密码、学号、sessionId、完整或片段 token/cookie、Agent Key 或签名 URL；5xx/429/降级日志含 requestId、route、status 与 stage 或 code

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
