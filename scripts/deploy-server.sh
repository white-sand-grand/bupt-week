#!/usr/bin/env bash
# 部署前后端到自托管服务器（同源：反代静态托管 dist + 反代 Node）。
# 用法：DEPLOY_HOST=user@your-server [REMOTE_DIR=/your/dir] [DATA_DIR=/var/lib/bupt-week] sh scripts/deploy-server.sh
# 前置：本机可免密 ssh 到 DEPLOY_HOST；服务器已装 Node 24 与 bash。
set -euo pipefail

# 服务器地址必须由环境变量给出，不要把真实主机写进仓库
HOST="${DEPLOY_HOST:?请设置 DEPLOY_HOST=user@your-server}"
NODE_BIN_DIR="${NODE_BIN_DIR:-/usr/local/bin}"
# 按服务器实际代码目录设置（默认 /srv/bupt-week）
REMOTE="${REMOTE_DIR:-/srv/bupt-week}"
# 数据目录必须独立于发布目录，升级/回滚时不会随 $REMOTE 被整体移动
DATA_DIR="${DATA_DIR:-/var/lib/bupt-week}"
READY_URL="${READY_URL:-http://127.0.0.1:8787/api/ready}"

case "$DATA_DIR" in
  "$REMOTE"|"$REMOTE"/*)
    echo "DATA_DIR ($DATA_DIR) 不能位于发布目录 $REMOTE 内" >&2
    exit 1
    ;;
esac

# 同源部署：不带 VITE_BACKEND_URL，前端走相对路径，CSP 保持 'self'
unset VITE_BACKEND_URL
npm test
npm run build

# 本地打包到临时文件并校验和，上传失败不会在远端留下半份发布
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
STAMP="$(date -u +%Y%m%d%H%M%S)"
REMOTE_TAR="/tmp/bupt-week-${STAMP}.tar.gz"
BEFORE_TOKEN="before-${STAMP}"
AFTER_TOKEN="after-${STAMP}"

ssh "$HOST" "cat > '$REMOTE_TAR'" < "$TMP_TAR"

ssh "$HOST" "bash -s -- $(printf '%q ' \
  "$REMOTE" "$DATA_DIR" "$REMOTE_TAR" "$CHECKSUM" "$NODE_BIN_DIR" \
  "$BEFORE_TOKEN" "$AFTER_TOKEN" "$READY_URL")" <<'REMOTE_SCRIPT'
set -euo pipefail
REMOTE="$1"
DATA_DIR="$2"
TARBALL="$3"
CHECKSUM="$4"
NODE_BIN_DIR="$5"
BEFORE_TOKEN="$6"
AFTER_TOKEN="$7"
READY_URL="$8"
WORK="${REMOTE}.new"
OLD="${REMOTE}.old"
FAILED="${REMOTE}.failed"
AFTER_WRITTEN=0

if [ "$(sha256sum "$TARBALL" | cut -d' ' -f1)" != "$CHECKSUM" ]; then
  echo '上传包校验和不匹配，未改动现有发布' >&2
  rm -f "$TARBALL"
  exit 1
fi

mkdir -p "$DATA_DIR"
rm -rf "$WORK" "$FAILED"
mkdir -p "$WORK"
tar xzf "$TARBALL" -C "$WORK"
rm -f "$TARBALL"
cd "$WORK"
"$NODE_BIN_DIR/npm" ci --omit=dev --no-audit --no-fund >/dev/null 2>&1
chown -R root:root "$WORK"
chmod -R go-w "$WORK"

# 升级前写入哨兵会话/班级记录（在共享 DATA_DIR，不随发布目录移动）
node "$WORK/scripts/storage-sentinel.mjs" write "$DATA_DIR" "$BEFORE_TOKEN"

ROLLBACK_ALLOWED=0
if [ -e "$REMOTE" ]; then
  rm -rf "$OLD"
  mv "$REMOTE" "$OLD"
  ROLLBACK_ALLOWED=1
fi
mv "$WORK" "$REMOTE"

rollback() {
  echo '新版本部署失败，准备回滚' >&2
  if [ "$ROLLBACK_ALLOWED" -eq 1 ] && [ -e "$OLD" ]; then
    rm -rf "$FAILED"
    if [ -e "$REMOTE" ]; then mv "$REMOTE" "$FAILED" || true; fi
    mv "$OLD" "$REMOTE"
    chown -R root:root "$REMOTE" || true
    if ! systemctl restart bupt-week; then
      echo '回滚版本重启失败，请手动检查' >&2
    fi
    TOKENS=("$BEFORE_TOKEN")
    if [ "$AFTER_WRITTEN" -eq 1 ]; then TOKENS+=("$AFTER_TOKEN"); fi
    if node "$FAILED/scripts/storage-sentinel.mjs" verify "$DATA_DIR" "${TOKENS[@]}"; then
      echo '已回滚上一版本，哨兵数据仍在' >&2
    else
      echo '已回滚上一版本，但哨兵数据校验失败，请停止写入并手动检查数据目录' >&2
    fi
  else
    rm -rf "$FAILED"
    if [ -e "$REMOTE" ]; then mv "$REMOTE" "$FAILED" || true; fi
    systemctl stop bupt-week || true
    echo "首次部署失败且无上一版本可回滚；新包留在 $FAILED，服务已停止" >&2
  fi
  exit 1
}

if ! systemctl restart bupt-week; then
  rollback
fi

ready=0
BODY_FILE="$(mktemp "${TMPDIR:-/tmp}/bupt-ready.XXXXXX")"
for attempt in $(seq 1 15); do
  code="$(curl -sS --max-time 5 -o "$BODY_FILE" -w '%{http_code}' "$READY_URL" || true)"
  if [ "$code" = "200" ] && node -e '
    const fs = require("fs")
    try {
      const body = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
      process.exit(body && body.success === true ? 0 : 1)
    } catch {
      process.exit(1)
    }
  ' "$BODY_FILE"; then
    ready=1
    break
  fi
  sleep 1
done
rm -f "$BODY_FILE"
if [ "$ready" -ne 1 ]; then
  echo 'readiness 检查未通过（必须精确 HTTP 200 且 JSON success=true；302 不算成功）' >&2
  rollback
fi

# 升级后再写一个新哨兵，验证旧哨兵未丢、新写入落盘
if ! node "$REMOTE/scripts/storage-sentinel.mjs" write "$DATA_DIR" "$AFTER_TOKEN"; then
  rollback
fi
AFTER_WRITTEN=1
if ! node "$REMOTE/scripts/storage-sentinel.mjs" verify "$DATA_DIR" "$BEFORE_TOKEN" "$AFTER_TOKEN"; then
  rollback
fi
echo '部署成功，readiness 与哨兵会话/班级记录校验通过'
REMOTE_SCRIPT
