#!/usr/bin/env sh
# 部署前后端到自托管服务器（同源：反代静态托管 dist + 反代 Node）。
# 用法：DEPLOY_HOST=user@your-server [REMOTE_DIR=/your/dir] sh scripts/deploy-server.sh
# 前置：本机可免密 ssh 到 DEPLOY_HOST；服务器已装 Node 24。
set -eu

# 服务器地址必须由环境变量给出，不要把真实主机写进仓库
HOST="${DEPLOY_HOST:?请设置 DEPLOY_HOST=user@your-server}"
NODE_BIN_DIR="${NODE_BIN_DIR:-/usr/local/bin}"
# 按服务器实际代码目录设置（默认 /srv/bupt-week）
REMOTE="${REMOTE_DIR:-/srv/bupt-week}"

# 同源部署：不带 VITE_BACKEND_URL，前端走相对路径，CSP 保持 'self'
unset VITE_BACKEND_URL
npm test
npm run build

tar czf - server scripts/with-env-proxy.mjs package.json package-lock.json dist \
  | ssh "$HOST" "
    set -e
    rm -rf $REMOTE.new $REMOTE.failed
    mkdir -p $REMOTE.new
    tar xzf - -C $REMOTE.new
    cd $REMOTE.new
    $NODE_BIN_DIR/npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1
    rm -rf $REMOTE.old
    mv $REMOTE $REMOTE.old
    mv $REMOTE.new $REMOTE
    chown -R root:root $REMOTE
    chmod -R go-w $REMOTE
    if ! systemctl restart bupt-week; then
      echo '新版本重启失败，准备回滚' >&2
    fi
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      if curl -sf --max-time 5 http://127.0.0.1:8787/api/health >/dev/null; then
        exit 0
      fi
      sleep 1
    done
    mv $REMOTE $REMOTE.failed
    mv $REMOTE.old $REMOTE
    chown -R root:root $REMOTE
    systemctl restart bupt-week || echo '回滚后重启失败，请手动检查' >&2
    echo '新版本健康检查失败，已回滚到上一版本' >&2
    exit 1
  "

ssh "$HOST" 'curl -sf --max-time 5 http://127.0.0.1:8787/api/health && echo " <- backend ok"'
