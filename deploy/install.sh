#!/usr/bin/env bash
#
# 一键部署脚本（在 Linux 服务器上以 root 运行）。
#
#   bash deploy/install.sh /path/to/songlist-source
#
# 做的事情：
#   1. 建 songlist 系统用户和 /opt/songlist/{app,data} 目录
#   2. 把源码同步到 /opt/songlist/app（不动 data 目录）
#   3. 装依赖并构建前端（需要 Node >= 22.5，推荐 24）
#   4. 生成 /opt/songlist/app.env（已存在就不覆盖）
#   5. 安装并启动 systemd 服务
#
# 幂等：可以反复运行，用来升级。
set -euo pipefail

SRC="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
APP_DIR="${APP_DIR:-/opt/songlist/app}"
ENV_FILE="${ENV_FILE:-/opt/songlist/app.env}"
DATA_DIR="${DATA_DIR:-}"
SERVICE="${SERVICE:-/etc/systemd/system/songlist.service}"
RUN_USER="${RUN_USER:-songlist}"

log() { printf '\033[36m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31m错误：\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "请用 root 运行（sudo bash deploy/install.sh）"
[[ -f "$SRC/package.json" && -f "$SRC/pnpm-lock.yaml" && -f "$SRC/deploy/songlist.service" ]] || die "请指定完整的歌单项目源码目录"
SRC="$(realpath "$SRC")"
ENV_FILE="$(realpath -m "$ENV_FILE")"
if [[ -f "$ENV_FILE" ]]; then
  saved_data="$(sed -n 's/^DATA_DIR=//p' "$ENV_FILE" | tail -n 1)"
  saved_data="${saved_data%\"}"
  saved_data="${saved_data#\"}"
  [[ "$saved_data" == /* ]] || die "$ENV_FILE 中请用 DATA_DIR=/绝对路径 指定数据目录"
  DATA_DIR="${DATA_DIR:-$saved_data}"
  [[ "$(realpath -m "$saved_data")" == "$(realpath -m "$DATA_DIR")" ]] || die "DATA_DIR 与现有配置不符"
fi
DATA_DIR="${DATA_DIR:-/opt/songlist/data}"

# 版本够不够：需要 >= 22.5（22.x 还得加 --experimental-sqlite），24 直接可用
version_ok() {
  local v="${1#v}"
  local major="${v%%.*}"
  local minor
  minor="$(echo "$v" | cut -d. -f2)"
  [[ "$major" -gt 22 || ( "$major" -eq 22 && "$minor" -ge 5 ) ]]
}

# 找 Node：显式指定的路径优先，随后检查系统、1Panel、nvm 和 PATH。
# 用法：NODE_BIN=/path/to/node bash deploy/install.sh  可以手动指定
REQUESTED_NODE="${NODE_BIN:-}"
find_node() {
  if [[ -n "$REQUESTED_NODE" ]]; then
    [[ -x "$REQUESTED_NODE" ]] || die "NODE_BIN=$REQUESTED_NODE 不可执行"
    echo "$REQUESTED_NODE"
    return
  fi

  local candidate
  # 优先使用两个普通账号都可以访问的系统安装。
  for candidate in /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$candidate" ]] && version_ok "$("$candidate" -v)"; then
      echo "$candidate"
      return
    fi
  done
  # 候选位置，按优先级：
  #   1Panel 运行环境：/opt/1panel/runtime/node/<名称>/bin/node
  #                    或 …/<名称>/node-v24.5.0-linux-x64/bin/node（解压官方 tarball 会多一层）
  #   nvm：           ~/.nvm/versions/node/<版本>/bin/node
  # 注意：用 sudo 跑时 PATH 会被重置成安全路径，nvm 里的 node 就不在 PATH 里了；
  # 但 sudo 会留下 SUDO_USER，据此可以去原用户家目录把它找出来。
  local candidates=(
    /opt/1panel/runtime/node/*/bin/node
    /opt/1panel/runtime/node/*/*/bin/node
    /opt/1panel/runtime/node/*/*/*/bin/node
    "$HOME"/.nvm/versions/node/*/bin/node
  )
  if [[ -n "${SUDO_USER:-}" ]]; then
    candidates+=(/home/"$SUDO_USER"/.nvm/versions/node/*/bin/node)
  fi

  for candidate in "${candidates[@]}"; do
    [[ -x "$candidate" ]] || continue
    if version_ok "$("$candidate" -v 2>/dev/null || echo v0)"; then
      echo "$candidate"
      return
    fi
  done

  # 兜底：把面板 runtime 目录整个搜一遍（只认可执行的 node）
  if [[ -d /opt/1panel/runtime ]]; then
    while IFS= read -r candidate; do
      [[ -n "$candidate" && -x "$candidate" ]] || continue
      if version_ok "$("$candidate" -v 2>/dev/null || echo v0)"; then
        echo "$candidate"
        return
      fi
    done < <(find /opt/1panel/runtime -maxdepth 6 -type f -name node 2>/dev/null || true)
  fi

  # 再退回系统 PATH
  if command -v node >/dev/null 2>&1; then
    command -v node
    return
  fi
  echo ""
}

NODE_BIN="$(find_node)"
[[ -n "$NODE_BIN" ]] || die "找不到 Node。要么用 1Panel 装一个 Node.js 运行环境，要么用 NODE_BIN=/path/to/node 指定"
NODE_DIR="$(dirname "$NODE_BIN")"
NODE_VERSION="$("$NODE_BIN" -v | sed 's/^v//')"
version_ok "$NODE_VERSION" || die "Node 版本太低（当前 $NODE_VERSION）。需要 >= 22.5，推荐 24"
log "使用 Node $NODE_VERSION（$NODE_BIN）"

# 构建账号只在临时目录安装锁文件指定的依赖。
BUILD_USER="${BUILD_USER:-songlist-build}"
[[ "$BUILD_USER" != "$RUN_USER" ]] || die "构建账号与运行账号必须分开"
command -v rsync >/dev/null || die "请先安装 rsync"
command -v runuser >/dev/null || die "请先安装 util-linux（runuser）"
if [[ -x "$NODE_DIR/corepack" ]]; then
  PM=("$NODE_DIR/corepack" pnpm)
elif command -v pnpm >/dev/null; then
  PM=("$(command -v pnpm)")
else
  die "请先安装 pnpm 或 Corepack"
fi

# 1. 用户与目录
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  log "创建系统用户 $RUN_USER"
  useradd --system --home-dir /opt/songlist --shell /usr/sbin/nologin "$RUN_USER"
fi
if ! id -u "$BUILD_USER" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir /var/lib/songlist-build --shell /usr/sbin/nologin "$BUILD_USER"
fi
[[ "$(id -u "$RUN_USER")" != 0 && "$(id -u "$BUILD_USER")" != 0 ]] || die "服务和构建必须使用普通用户"
for account in "$RUN_USER" "$BUILD_USER"; do
  runuser -u "$account" -- test -x "$NODE_BIN" || die "$account 无权执行 $NODE_BIN，请指定系统安装的 Node"
done
runuser -u "$BUILD_USER" -- test -x "${PM[0]}" || die "构建账号无权执行 ${PM[0]}"
APP_DIR="$(realpath -m "$APP_DIR")"
DATA_DIR="$(realpath -m "$DATA_DIR")"
[[ "$APP_DIR" != / && "$DATA_DIR" != / ]] || die "请指定独立的应用和数据目录"
[[ "$DATA_DIR/" != "$APP_DIR/"* && "$APP_DIR/" != "$DATA_DIR/"* ]] || die "应用和数据目录必须分开"
[[ ! -e "$APP_DIR/data" && ! -e "$APP_DIR/server/data" ]] || die "应用目录存在运行数据，请先迁移到独立 DATA_DIR"
[[ "$ENV_FILE" != "$APP_DIR/"* && "$ENV_FILE" != "$DATA_DIR/"* ]] || die "配置文件应独立放在应用和数据目录之外"
[[ "$SRC/" != "$DATA_DIR/"* && "$DATA_DIR/" != "$SRC/"* ]] || die "源码和数据目录必须分开"
if [[ -d "$DATA_DIR" && -n "$(ls -A "$DATA_DIR")" && ! -f "$DATA_DIR/songlist.db" ]]; then
  die "数据目录已有其他内容，请指定空目录或含 songlist.db 的歌单数据目录"
fi
[[ "$SRC/" != "$APP_DIR/"* && "$APP_DIR/" != "$SRC/"* ]] || die "源码和部署目录必须分开"
if [[ -d "$APP_DIR" && -n "$(ls -A "$APP_DIR")" ]]; then
  [[ -f "$APP_DIR/server/index.mjs" && -f "$APP_DIR/package.json" ]] || die "目标目录已有其他内容，请指定独立的歌单应用目录"
fi
if [[ "$APP_DIR" == /opt/songlist/app ]]; then
  install -d -o root -g root -m 755 /opt/songlist
fi
mkdir -p "$APP_DIR" "$DATA_DIR"

# 2. 在独立目录构建，失败时当前版本仍可运行。
BUILD_ROOT="$(mktemp -d /var/tmp/songlist-build.XXXXXXXX)"
trap 'rm -rf -- "$BUILD_ROOT"' EXIT
mkdir "$BUILD_ROOT/app"
rsync -a --exclude node_modules --exclude dist --exclude data --exclude .git \
  --exclude .tmp --exclude .shots --exclude 'app.env' --exclude '.env*' --exclude '*.log' \
  "$SRC"/ "$BUILD_ROOT/app/"
chown -R "$BUILD_USER" "$BUILD_ROOT"

run_pnpm() {
  runuser -u "$BUILD_USER" -- env -i PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin" \
    XDG_CONFIG_HOME="$BUILD_ROOT/config" XDG_CACHE_HOME="$BUILD_ROOT/cache" XDG_DATA_HOME="$BUILD_ROOT/share" \
    COREPACK_HOME="$BUILD_ROOT/corepack" CI=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0 "${PM[@]}" "$@"
}

# 3. 安装、构建、裁剪均使用同一份锁文件。
(
  cd "$BUILD_ROOT/app"
  run_pnpm install --frozen-lockfile
  run_pnpm build
  if [[ "${SKIP_PRUNE:-0}" != 1 ]]; then
    run_pnpm install --prod --frozen-lockfile
  fi
)
[[ -f "$BUILD_ROOT/app/dist/admin.html" && -f "$BUILD_ROOT/app/dist/index.html" ]] || die "前端构建不完整"
rsync -a --delete --chown=root:root --chmod=go-w,go+rX --exclude /.git/ \
  --exclude '/.env*' --exclude /app.env --exclude /data --exclude /server/data \
  "$BUILD_ROOT/app/" "$APP_DIR/"
chown root:root "$APP_DIR"
chmod 755 "$APP_DIR"
chown -R "$RUN_USER:$RUN_USER" "$DATA_DIR"
chmod 700 "$DATA_DIR"

# 4. 配置文件
if [[ -f "$ENV_FILE" ]]; then
  log "$ENV_FILE 已存在，保留不动"
else
  log "生成 $ENV_FILE（请检查里面的路径与开关）"
  umask 077
  cat > "$ENV_FILE" <<EOF
PORT=5181
HOST=127.0.0.1
DATA_DIR=$DATA_DIR
STATIC_DIR=$APP_DIR/dist
BACKUP_KEEP=60
ADMIN_USER=admin
COOKIE_SECURE=1
TRUST_PROXY=1
LOG_LEVEL=silent
EOF
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

# 5. systemd（想用 1Panel 面板的「Node 项目」来托管进程时，加 SKIP_SERVICE=1 跳过这步）
if [[ "${SKIP_SERVICE:-0}" == "1" ]]; then
  log "SKIP_SERVICE=1，跳过 systemd，进程交给 1Panel 面板托管"
  cat <<EOF

已装好依赖并完成构建。接下来在 1Panel 面板里新建「Node 项目」：
  项目目录    $APP_DIR
  启动方式    node
  启动文件    server/index.mjs
  端口        5181
  环境变量    DATA_DIR=$DATA_DIR  STATIC_DIR=$APP_DIR/dist  HOST=127.0.0.1  COOKIE_SECURE=1
（不要和 systemd 同时管同一个进程）

EOF
  exit 0
fi

log "安装 systemd 服务"

# Node 装在 /home 下（nvm 的常见情况）时，unit 里的 ProtectHome=true 会让服务看不见 /home，
# 结果就是 ExecStart 里的 node 根本执行不了。放宽成 read-only 就够用了。
PROTECT_HOME=true
case "$NODE_BIN" in
  /home/*|/root/*)
    PROTECT_HOME=read-only
    log "Node 位于 $NODE_BIN，单元里的 ProtectHome 放宽为 read-only"
    ;;
esac

# 把 unit 里的 node 路径和目录替换成本机实际值（Node 用的是上面找到的那个）
sed -e "s#^WorkingDirectory=.*#WorkingDirectory=$APP_DIR#" \
    -e "s#^EnvironmentFile=.*#EnvironmentFile=$ENV_FILE#" \
    -e "s#^ExecStart=.*#ExecStart=$NODE_BIN server/index.mjs#" \
    -e "s#^User=.*#User=$RUN_USER#" \
    -e "s#^Group=.*#Group=$RUN_USER#" \
    -e "s#^ReadWritePaths=.*#ReadWritePaths=$DATA_DIR#" \
    -e "s#^ProtectHome=.*#ProtectHome=$PROTECT_HOME#" \
    "$SRC/deploy/songlist.service" > "$SERVICE"
chmod 644 "$SERVICE"

systemctl daemon-reload
systemctl enable songlist >/dev/null
systemctl restart songlist
sleep 2

log "服务状态"
systemctl --no-pager --lines=15 status songlist || true

cat <<EOF

完成。接下来：

  1. 仅新站未设置密码时，交互设置管理员密码：
       sudo -u "$RUN_USER" "$NODE_BIN" "$APP_DIR/scripts/reset-password.mjs" --data-dir "$DATA_DIR"

  2. Nginx / 1Panel 反向代理到 127.0.0.1:5181（见 deploy/nginx-site.conf）

  3. 打开 https://你的域名/admin 登录，使用环境变量初始密码时请按提示改密

  4. 生成完整备份：
       "$NODE_BIN" "$APP_DIR/scripts/backup-data.mjs" "$DATA_DIR" /root/backup/songlist.tar.gz

EOF
