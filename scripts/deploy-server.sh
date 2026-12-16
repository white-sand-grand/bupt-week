#!/usr/bin/env bash
# 部署前后端到自托管服务器（同源：nginx 静态托管 dist + 反代 Node）。
# 当前生产发布布局：
#   /opt/bupt-week                   稳定入口（符号链接）-> /opt/bupt-week-releases/<release>
#   /opt/bupt-week-releases/<name>   每次部署的独立版本目录（依赖、server、dist 都在其中）
#   /var/lib/bupt-week               数据目录（systemd WorkingDirectory，属主 buptweek）
#   systemd 服务 bupt-week（User=buptweek）
#
# 用法：
#   DEPLOY_HOST=root@your-server [REMOTE_DIR=/opt/bupt-week] [RELEASES_DIR=/opt/bupt-week-releases] \
#     [DATA_DIR=/var/lib/bupt-week] [SERVICE_NAME=bupt-week] [SERVICE_USER=buptweek] \
#     [NODE_BIN_DIR=...] [RELEASE_NAME=...] bash scripts/deploy-server.sh
#
# 前置：本机可免密 ssh（root 权限）到 DEPLOY_HOST；服务器已装 Node 24、bash、runuser，
# systemd 服务已存在。旧版本目录不会被自动删除，失败版本保留供排查。
set -euo pipefail

HOST="${DEPLOY_HOST:?请设置 DEPLOY_HOST=user@your-server}"
# 稳定入口（符号链接），不是发布目录本身
REMOTE="${REMOTE_DIR:-/opt/bupt-week}"
RELEASES_DIR="${RELEASES_DIR:-/opt/bupt-week-releases}"
DATA_DIR="${DATA_DIR:-/var/lib/bupt-week}"
SERVICE_NAME="${SERVICE_NAME:-bupt-week}"
SERVICE_USER="${SERVICE_USER:-buptweek}"
# 留空则在服务器自动探测（优先 /usr/local/node-v24.15.0-linux-x64/bin）
NODE_BIN_DIR="${NODE_BIN_DIR:-}"
READY_URL="${READY_URL:-http://127.0.0.1:8787/api/ready}"

for dir in "$REMOTE" "$RELEASES_DIR"; do
  case "$DATA_DIR" in
    "$dir"|"$dir"/*)
      echo "DATA_DIR ($DATA_DIR) 不能位于发布目录 $dir 内" >&2
      exit 1
      ;;
  esac
done

# 同源部署：不带 VITE_BACKEND_URL，前端走相对路径，CSP 保持 'self'
unset VITE_BACKEND_URL
npm test
npm run build

# 本地打包到临时文件并校验和，上传失败不会留下半份发布
TMP_TAR="$(mktemp "${TMPDIR:-/tmp}/bupt-week.XXXXXX.tar.gz")"
cleanup() { rm -f "$TMP_TAR"; }
trap cleanup EXIT

tar czf "$TMP_TAR" \
  server scripts/with-env-proxy.mjs scripts/storage-sentinel.mjs package.json package-lock.json dist

if command -v sha256sum >/dev/null 2>&1; then
  CHECKSUM="$(sha256sum "$TMP_TAR" | cut -d' ' -f1)"
else
  CHECKSUM="$(shasum -a 256 "$TMP_TAR" | cut -d' ' -f1)"
fi
STAMP="$(date +%Y%m%d-%H%M%S)"
GIT_REV="${RELEASE_REV:-$(git rev-parse --short HEAD 2>/dev/null || echo release)}"
RELEASE_NAME="${RELEASE_NAME:-${GIT_REV}-${STAMP}}"
case "$RELEASE_NAME" in
  ''|*[!A-Za-z0-9._-]*)
    echo "RELEASE_NAME 只允许字母、数字、点、下划线和连字符" >&2
    exit 1
    ;;
esac
REMOTE_TAR="/tmp/bupt-week-${STAMP}.tar.gz"
BEFORE_TOKEN="before-${STAMP}"
AFTER_TOKEN="after-${STAMP}"

ssh "$HOST" "cat > '$REMOTE_TAR'" < "$TMP_TAR"

# 1) 暂存：校验、解包、安装生产依赖到独立发布目录；不触碰当前稳定入口与服务
ssh "$HOST" "bash -s -- $(printf '%q ' \
  "$REMOTE" "$RELEASES_DIR" "$DATA_DIR" "$REMOTE_TAR" "$CHECKSUM" "$NODE_BIN_DIR" "$RELEASE_NAME" "$SERVICE_USER")" <<'STAGE_SCRIPT'
set -euo pipefail
REMOTE="$1"
RELEASES_DIR="$2"
DATA_DIR="$3"
TARBALL="$4"
CHECKSUM="$5"
NODE_BIN_DIR="$6"
RELEASE_NAME="$7"
SERVICE_USER="$8"
NEW_RELEASE="${RELEASES_DIR}/${RELEASE_NAME}"

if [ "$(id -u)" -ne 0 ]; then
  echo '需要 root SSH（chown、数据目录权限与后续服务切换）' >&2
  rm -f "$TARBALL"
  exit 1
fi
if [ "$(sha256sum "$TARBALL" | cut -d' ' -f1)" != "$CHECKSUM" ]; then
  echo '上传包校验和不匹配，未改动现有发布' >&2
  rm -f "$TARBALL"
  exit 1
fi
if [ -e "$NEW_RELEASE" ]; then
  echo "发布目录已存在：$NEW_RELEASE" >&2
  rm -f "$TARBALL"
  exit 1
fi
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  echo "服务账号不存在：$SERVICE_USER" >&2
  rm -f "$TARBALL"
  exit 1
fi
if [ "$SERVICE_USER" != root ] && ! command -v runuser >/dev/null 2>&1; then
  echo '服务器缺少 runuser，无法以服务账号执行哨兵/预检' >&2
  rm -f "$TARBALL"
  exit 1
fi

# 自动探测 Node 24 所在目录（生产使用版本化目录）
if [ -z "$NODE_BIN_DIR" ]; then
  for candidate in /usr/local/node-v24.15.0-linux-x64/bin /usr/local/bin /usr/bin; do
    if [ -x "$candidate/node" ] && [ -x "$candidate/npm" ]; then
      NODE_BIN_DIR="$candidate"
      break
    fi
  done
fi
if [ -z "$NODE_BIN_DIR" ] || [ ! -x "$NODE_BIN_DIR/node" ] || [ ! -x "$NODE_BIN_DIR/npm" ]; then
  echo '找不到 node/npm，请设置 NODE_BIN_DIR' >&2
  rm -f "$TARBALL"
  exit 1
fi
NODE="$NODE_BIN_DIR/node"
NPM="$NODE_BIN_DIR/npm"
run_as_service() {
  if [ "$SERVICE_USER" = root ]; then
    "$@"
  else
    runuser -u "$SERVICE_USER" -- "$@"
  fi
}

# 新目录确认不存在后才开启失败清理，避免误删任何已有发布
STAGED=0
cleanup_stage() {
  if [ "$STAGED" -eq 0 ]; then
    rm -rf "$NEW_RELEASE" 2>/dev/null || true
  fi
}
trap cleanup_stage EXIT

mkdir -p "$RELEASES_DIR"
mkdir "$NEW_RELEASE"
tar xzf "$TARBALL" -C "$NEW_RELEASE"
rm -f "$TARBALL"
(
  cd "$NEW_RELEASE"
  PATH="$NODE_BIN_DIR:$PATH" "$NPM" ci --omit=dev --no-audit --no-fund >/dev/null 2>&1
)
chown -R root:root "$NEW_RELEASE"
chmod -R go-w "$NEW_RELEASE"

# 数据目录不存在则创建为服务账号所有；存在则检查服务账号可写
if [ ! -d "$DATA_DIR" ]; then
  mkdir -p "$DATA_DIR"
  chown "$SERVICE_USER:$SERVICE_USER" "$DATA_DIR"
  chmod 700 "$DATA_DIR"
fi
if ! run_as_service test -w "$DATA_DIR"; then
  echo "服务账号 $SERVICE_USER 对 $DATA_DIR 没有写权限" >&2
  exit 1
fi

# 确认依赖可加载、入口脚本可被服务账号读取（不启动服务）
(
  cd "$NEW_RELEASE"
  run_as_service "$NODE" --input-type=module -e "await import('file://$NEW_RELEASE/server/app.js')"
)
run_as_service "$NODE" --check "$NEW_RELEASE/scripts/storage-sentinel.mjs"

STAGED=1
echo "STAGED_OK $NEW_RELEASE"
STAGE_SCRIPT

# 2) 切换：停服 -> 写升级前/后哨兵 -> 原子替换稳定符号链接 -> 启动并精确检查 readiness
#    -> 只读校验哨兵；任一步失败按 PREV_TARGET 回滚并重启旧版本。
#    哨兵写入必须都在停服窗口内完成；服务启动后只用只读 verify，避免独立进程与
#    在线事务并发改写同一份业务快照。
ssh "$HOST" "bash -s -- $(printf '%q ' \
  "$REMOTE" "$RELEASES_DIR" "$DATA_DIR" "$RELEASE_NAME" "$NODE_BIN_DIR" "$SERVICE_NAME" "$SERVICE_USER" \
  "$BEFORE_TOKEN" "$AFTER_TOKEN" "$READY_URL")" <<'SWITCH_SCRIPT'
set -euo pipefail
REMOTE="$1"
RELEASES_DIR="$2"
DATA_DIR="$3"
RELEASE_NAME="$4"
NODE_BIN_DIR="$5"
SERVICE_NAME="$6"
SERVICE_USER="$7"
BEFORE_TOKEN="$8"
AFTER_TOKEN="$9"
READY_URL="${10}"
NEW_RELEASE="${RELEASES_DIR}/${RELEASE_NAME}"

if [ "$(id -u)" -ne 0 ]; then
  echo '需要 root SSH（systemctl 与稳定符号链接切换）' >&2
  exit 1
fi
if [ -z "$NODE_BIN_DIR" ]; then
  for candidate in /usr/local/node-v24.15.0-linux-x64/bin /usr/local/bin /usr/bin; do
    if [ -x "$candidate/node" ]; then
      NODE_BIN_DIR="$candidate"
      break
    fi
  done
fi
NODE="${NODE_BIN_DIR}/node"
if [ -z "$NODE_BIN_DIR" ] || [ ! -x "$NODE" ]; then
  echo '找不到 node，请设置 NODE_BIN_DIR' >&2
  exit 1
fi
if [ "$SERVICE_USER" != root ] && ! command -v runuser >/dev/null 2>&1; then
  echo '服务器缺少 runuser，无法以服务账号执行哨兵' >&2
  exit 1
fi
run_as_service() {
  if [ "$SERVICE_USER" = root ]; then
    "$@"
  else
    runuser -u "$SERVICE_USER" -- "$@"
  fi
}

if [ ! -d "$NEW_RELEASE" ] || [ ! -f "$NEW_RELEASE/scripts/storage-sentinel.mjs" ]; then
  echo "暂存发布目录不存在：$NEW_RELEASE" >&2
  exit 1
fi

PREV_TARGET=""
ROLLBACK_ALLOWED=0
if [ -L "$REMOTE" ]; then
  PREV_TARGET="$(readlink -f "$REMOTE")"
  if [ -z "$PREV_TARGET" ] || [ ! -d "$PREV_TARGET" ]; then
    echo "稳定入口指向的上一版本不存在：$REMOTE -> ${PREV_TARGET:-<empty>}" >&2
    exit 1
  fi
  ROLLBACK_ALLOWED=1
elif [ -e "$REMOTE" ]; then
  echo "稳定入口存在但不是符号链接，拒绝覆盖：$REMOTE（请先迁移为符号链接发布布局）" >&2
  exit 1
fi

SWITCHED=0
STOPPED=0
BEFORE_WRITTEN=0
AFTER_WRITTEN=0
SUCCESS=0
TMP_LINK="${REMOTE}.link.$$"
READY_BODY=""

switch_link() {
  local target="$1"
  rm -f "$TMP_LINK"
  ln -s "$target" "$TMP_LINK"
  mv -Tf "$TMP_LINK" "$REMOTE"
}

rollback() {
  echo '新版本部署失败，准备回滚' >&2
  if [ -n "${READY_BODY:-}" ]; then
    rm -f "$READY_BODY" 2>/dev/null || true
  fi
  rm -f "$TMP_LINK" 2>/dev/null || true
  if [ "$STOPPED" -eq 0 ] && [ "$SWITCHED" -eq 0 ]; then
    echo '部署中止，未改动运行中的服务与稳定入口' >&2
    return 0
  fi
  if [ "$ROLLBACK_ALLOWED" -eq 1 ] && [ -n "$PREV_TARGET" ]; then
    if switch_link "$PREV_TARGET"; then
      echo "已把稳定入口切回 $PREV_TARGET；失败版本保留在 $NEW_RELEASE" >&2
    else
      echo "稳定入口回滚失败：$REMOTE 仍指向当前版本，请手动处理" >&2
    fi
    if [ "$STOPPED" -eq 1 ]; then
      if ! systemctl restart "$SERVICE_NAME"; then
        echo '回滚版本重启失败，请手动检查' >&2
      fi
    fi
    if [ "$BEFORE_WRITTEN" -eq 1 ]; then
      TOKENS=("$BEFORE_TOKEN")
      if [ "$AFTER_WRITTEN" -eq 1 ]; then TOKENS+=("$AFTER_TOKEN"); fi
      if run_as_service "$NODE" "$NEW_RELEASE/scripts/storage-sentinel.mjs" verify "$DATA_DIR" "${TOKENS[@]}"; then
        echo '已回滚上一版本，哨兵数据仍在' >&2
      else
        echo '已回滚上一版本，但哨兵数据校验失败，请停止写入并手动检查数据目录' >&2
      fi
    fi
  else
    if [ "$SWITCHED" -eq 1 ]; then
      rm -f "$REMOTE" || true
    fi
    if [ "$STOPPED" -eq 1 ] || [ "$SWITCHED" -eq 1 ]; then
      systemctl stop "$SERVICE_NAME" || true
    fi
    echo "首次部署失败且无上一版本可回滚；新包留在 $NEW_RELEASE，服务已停止或未启动" >&2
  fi
}

on_exit() {
  local code=$?
  if [ "$code" -ne 0 ] && [ "$SUCCESS" -ne 1 ]; then
    rollback
  fi
}
trap on_exit EXIT

# 停服后写升级前/后哨兵、切换链接，避免与旧/新进程并发写业务快照
if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  systemctl stop "$SERVICE_NAME"
  STOPPED=1
fi
if ! run_as_service "$NODE" "$NEW_RELEASE/scripts/storage-sentinel.mjs" write "$DATA_DIR" "$BEFORE_TOKEN"; then
  echo '升级前哨兵写入失败' >&2
  exit 1
fi
BEFORE_WRITTEN=1
# 升级后哨兵也必须在停服窗口内写入：此时没有在线服务与独立哨兵进程并发写快照。
if ! run_as_service "$NODE" "$NEW_RELEASE/scripts/storage-sentinel.mjs" write "$DATA_DIR" "$AFTER_TOKEN"; then
  echo '升级后哨兵写入失败' >&2
  exit 1
fi
AFTER_WRITTEN=1
if ! switch_link "$NEW_RELEASE"; then
  echo '稳定入口切换失败' >&2
  exit 1
fi
SWITCHED=1

if systemctl is-active --quiet "$SERVICE_NAME" 2>/dev/null; then
  # 若 systemd 在停服后自动拉起旧进程，这里强制重启到新版本
  if ! systemctl restart "$SERVICE_NAME"; then
    echo '新版本启动失败' >&2
    journalctl -u "$SERVICE_NAME" -n 20 --no-pager >&2 || true
    exit 1
  fi
else
  if ! systemctl start "$SERVICE_NAME"; then
    echo '新版本启动失败' >&2
    journalctl -u "$SERVICE_NAME" -n 20 --no-pager >&2 || true
    exit 1
  fi
fi
STOPPED=1

ready=0
READY_BODY="$(mktemp "${TMPDIR:-/tmp}/bupt-week-ready.XXXXXX")"
for attempt in $(seq 1 15); do
  code="$(curl -sS --max-time 5 -o "$READY_BODY" -w '%{http_code}' "$READY_URL" || true)"
  if [ "$code" = '200' ] && "$NODE" -e '
    const fs = require("fs")
    try {
      const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      process.exit(body && body.success === true ? 0 : 1)
    } catch {
      process.exit(1)
    }
  ' "$READY_BODY"; then
    ready=1
    break
  fi
  sleep 1
done
rm -f "$READY_BODY"
READY_BODY=""
if [ "$ready" -ne 1 ]; then
  echo 'readiness 检查未通过（必须精确 HTTP 200 且 JSON success=true；302 不算成功）' >&2
  journalctl -u "$SERVICE_NAME" -n 20 --no-pager >&2 || true
  exit 1
fi

if ! run_as_service "$NODE" "$NEW_RELEASE/scripts/storage-sentinel.mjs" verify "$DATA_DIR" "$BEFORE_TOKEN" "$AFTER_TOKEN"; then
  echo '升级后哨兵校验失败' >&2
  exit 1
fi

SUCCESS=1
echo "DEPLOY_OK release=$NEW_RELEASE previous=${PREV_TARGET:-none} service=$SERVICE_NAME user=$SERVICE_USER"
echo "ACTIVE=$(systemctl is-active "$SERVICE_NAME" || true)"
SWITCH_SCRIPT

echo "部署完成：$RELEASES_DIR/$RELEASE_NAME"
