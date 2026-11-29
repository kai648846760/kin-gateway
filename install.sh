#!/usr/bin/env bash
#
# Kin Gateway 一键安装 / 更新 / 自动更新
#
# 仓库公开，安装和更新不需要 Token。从私有 fork 安装时设 KIN_GITHUB_REPO=owner/name
# 和 KIN_GITHUB_TOKEN（classic token 勾 repo，或 fine-grained token 给 Contents: Read-only）。
#
# 安装（首次）:
#   curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh \
#     | sudo bash -s -- install
#
# 更新（同样直接用 GitHub 上最新的脚本，失败自动回滚）:
#   curl -fsSL https://raw.githubusercontent.com/kai648846760/kin-gateway/main/install.sh \
#     | sudo bash -s -- update                         # 更新到最新版本
#   … | sudo bash -s -- update --version v2.1.0        # 指定版本
#   … | sudo bash -s -- check                          # 只检查有没有新版本
#   … | sudo bash -s -- status
#   … | sudo bash -s -- auto-update on|off             # 定时自动更新（默认开，每 6 小时）
# 安装目录不是 /opt/kin-gateway 时加 --dir <目录>。安装目录里的 install.sh 是同一个脚本，
# 离线排查时也可以直接执行（例如 sudo /opt/kin-gateway/install.sh status）。
#
# 同一台机器上已有别的服务（例如另一套网关占了 8787 / 6379）时，首次安装可以指定端口和目录：
#   PORT=8790 KIN_REDIS_PORT=6380 KIN_PG_PORT=5433 bash install.sh install --dir /opt/kin-dev
# 这些只在首次安装时写进 .env；之后改 .env 即可。新装的槽容器、网络、网桥一律以 loki 开头
# （KIN_SLOT_PREFIX，可设别的 2–8 位小写字母/数字）；更新绝不改它，老安装保持 kin。
#
# 面板「系统 → 关于」里的「立即更新」也走这里：面板写一个请求文件，
# 宿主上的 kin-gateway-upgrade.path 看到后执行 `install.sh update`。
#
set -euo pipefail

# systemd runs the panel's 「立即更新」 (kin-gateway-upgrade.service), the timer's auto
# update and `systemd-run` without HOME; `git config --global` then dies with
# "fatal: $HOME not set" before anything happens (docker's buildx wants it too).
if [ -z "${HOME:-}" ]; then
  HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
  export HOME="${HOME:-/root}"
fi

REPO="${KIN_GITHUB_REPO:-kai648846760/kin-gateway}"
INSTALL_DIR="${KIN_DIR:-/opt/kin-gateway}"
PROJECT="kin-gateway"
SERVICE="kin-gateway"
# Ports / prefix given on the command line apply to a fresh install only (ensure_env_fresh).
PORT_ARG="${PORT:-}"
PG_PORT_ARG="${KIN_PG_PORT:-}"
REDIS_PORT_ARG="${KIN_REDIS_PORT:-}"
SLOT_PREFIX_ARG="${KIN_SLOT_PREFIX:-}"
NEW_SLOT_PREFIX="loki"
COMPOSE_FILES=(-f docker-compose.yml -f docker-compose.build.yml -f docker-compose.local.yml)
UPGRADE_DIR_REL="data/upgrade"
LOCK_FILE="/run/kin-gateway-install.lock"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; BLUE='\033[0;34m'; NC='\033[0m'
info() { echo -e "${BLUE}[信息]${NC} $*"; }
ok() { echo -e "${GREEN}[完成]${NC} $*"; }
warn() { echo -e "${YELLOW}[注意]${NC} $*"; }
die() { echo -e "${RED}[错误]${NC} $*" >&2; exit 1; }

need_root() { [ "$(id -u)" = 0 ] || die "请用 root 运行（sudo）"; }

env_get() { # name [file]
  local f="${2:-$INSTALL_DIR/.env}"
  [ -f "$f" ] || return 0
  { grep -E "^$1=" "$f" 2>/dev/null || true; } | tail -n1 | cut -d= -f2- | tr -d "'\"\r"
}

env_set() { # name value — only fills an empty or missing key
  local f="$INSTALL_DIR/.env" cur
  cur="$(env_get "$1")"
  [ -n "$cur" ] && return 0
  if grep -qE "^$1=" "$f" 2>/dev/null; then
    sed -i "s|^$1=.*|$1=$2|" "$f"
  else
    printf '%s=%s\n' "$1" "$2" >>"$f"
  fi
}

env_put() { # name value — overwrite (fresh install only)
  local f="$INSTALL_DIR/.env"
  if grep -qE "^$1=" "$f" 2>/dev/null; then
    sed -i "s|^$1=.*|$1=$2|" "$f"
  else
    printf '%s=%s\n' "$1" "$2" >>"$f"
  fi
}

# The gateway listens on PORT from .env (docker-compose passes it through).
gateway_port() {
  local p
  p="$(env_get PORT)"
  printf '%s' "${p:-${PORT_ARG:-8787}}"
}

# docker exec needs the container name, which .env may override.
gateway_container() {
  local c
  c="$(env_get KIN_CONTAINER_NAME)"
  printf '%s' "${c:-$SERVICE}"
}

rand_hex() { openssl rand -hex 32 2>/dev/null || head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n'; }

token() {
  local t="${KIN_GITHUB_TOKEN:-${GITHUB_TOKEN:-}}"
  [ -n "$t" ] || t="$(env_get KIN_GITHUB_TOKEN)"
  printf '%s' "$t"
}

# git against the repo. Public repo: plain anonymous git. A token (private fork)
# goes in through git's environment config (never the command line, never .git/config).
git_auth() {
  local t
  t="$(token)"
  if [ -z "$t" ]; then
    GIT_TERMINAL_PROMPT=0 git "$@"
    return
  fi
  local basic
  basic="$(printf 'x-access-token:%s' "$t" | base64 | tr -d '\n')"
  GIT_TERMINAL_PROMPT=0 GIT_CONFIG_COUNT=1 \
    GIT_CONFIG_KEY_0="http.https://github.com/.extraheader" \
    GIT_CONFIG_VALUE_0="Authorization: Basic ${basic}" \
    git "$@"
}

compose() { (cd "$INSTALL_DIR" && docker compose -p "$PROJECT" "${COMPOSE_FILES[@]}" "$@"); }

# A tree copied in by another user (rsync -a, tar) is "dubious ownership" to
# root's git; trust exactly the install dir.
ensure_git_safe() {
  git config --global --get-all safe.directory 2>/dev/null | grep -qxF "$INSTALL_DIR" \
    || git config --global --add safe.directory "$INSTALL_DIR"
}

local_version() { tr -d '[:space:]' <"$INSTALL_DIR/VERSION" 2>/dev/null || echo "0.0.0"; }

latest_tag() {
  git_auth ls-remote --tags --refs "https://github.com/${REPO}.git" 'v*' 2>/dev/null \
    | awk -F/ '{print $3}' | { grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' || true; } | sort -V | tail -n1 || true
}

version_gt() { [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | tail -n1)" = "$1" ]; }

install_deps() {
  if ! command -v docker >/dev/null 2>&1; then
    info "安装 Docker…"
    curl -fsSL https://get.docker.com | sh
    systemctl enable --now docker >/dev/null 2>&1 || true
  fi
  docker compose version >/dev/null 2>&1 || die "需要 Docker Compose v2（docker compose）"
  for cmd in git curl openssl; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      if command -v apt-get >/dev/null 2>&1; then
        apt-get update -qq && apt-get install -y -qq "$cmd"
      elif command -v dnf >/dev/null 2>&1; then
        dnf install -y -q "$cmd"
      elif command -v yum >/dev/null 2>&1; then
        yum install -y -q "$cmd"
      else
        die "缺少 $cmd，请先安装"
      fi
    fi
  done
}

# Fresh install only: generate every secret. Never run on an existing install —
# a new KIN_DB_SECRET would orphan all API keys, a new POSTGRES_PASSWORD would
# not match the initialized database, a new admin password would lock you out.
ensure_env_fresh() {
  local f="$INSTALL_DIR/.env"
  if [ ! -f "$f" ]; then
    cp "$INSTALL_DIR/.env.example" "$f"
    chmod 600 "$f"
  fi
  env_set KIN_API_KEY "$(rand_hex)"
  env_set KIN_DB_SECRET "$(rand_hex)"
  env_set POSTGRES_PASSWORD "$(rand_hex | cut -c1-32)"
  env_set REDIS_PASSWORD "$(rand_hex | cut -c1-32)"
  env_set KIN_ADMIN_USER admin
  [ -z "$PORT_ARG" ] || env_put PORT "$PORT_ARG"
  [ -z "$PG_PORT_ARG" ] || env_put KIN_PG_PORT "$PG_PORT_ARG"
  [ -z "$REDIS_PORT_ARG" ] || env_put KIN_REDIS_PORT "$REDIS_PORT_ARG"
  # Slot / network / bridge names. Only here: an existing install that gained a new
  # prefix would lose sight of every slot and egress it already runs.
  env_put KIN_SLOT_PREFIX "${SLOT_PREFIX_ARG:-$NEW_SLOT_PREFIX}"
  if [ -z "$(env_get KIN_ADMIN_PASSWORD)" ] || [ "$(env_get KIN_ADMIN_PASSWORD)" = 123456 ]; then
    sed -i '/^KIN_ADMIN_PASSWORD=/d' "$f"
    printf 'KIN_ADMIN_PASSWORD=%s\n' "$(rand_hex | cut -c1-16)" >>"$f"
  fi
  ensure_env_update
}

# Update: only the update source; never touches secrets or passwords.
ensure_env_update() {
  local f="$INSTALL_DIR/.env"
  [ -f "$f" ] || die "$f 不存在"
  env_set KIN_GITHUB_REPO "$REPO"
  if [ -n "$(token)" ]; then env_set KIN_GITHUB_TOKEN "$(token)"; fi
  # A plain `docker compose` in the install dir must use the same project and files as this
  # script: docker-compose.yml alone puts Postgres / Redis on named volumes — an empty, different
  # database — and `up -d` silently switches the running gateway onto it.
  env_set COMPOSE_PROJECT_NAME "$PROJECT"
  env_set COMPOSE_FILE "docker-compose.yml:docker-compose.build.yml:docker-compose.local.yml"
  chmod 600 "$f"
}

# Slot OS images are built on this host from the in-repo Dockerfiles (local
# names, never pulled). Rebuild the ones already present (+ ubuntu-24.04, the
# default) so slot fixes ship with the update; Docker's cache keeps an
# unchanged image a no-op.
build_slot_images() {
  local image="$1" map line dir tag built=0
  map="$(docker run --rm --entrypoint node -w /opt/kin-gateway "$image" --input-type=module -e \
    "import('./src/lib/vm/os-catalog.mjs').then(m=>{for(const e of Object.values(m.OS_CATALOG))console.log(e.dir+' '+e.image)})" 2>/dev/null || true)"
  while read -r dir tag; do
    [ -n "$dir" ] && [ -f "$INSTALL_DIR/docker/kin-os/$dir/Dockerfile" ] || continue
    # ubuntu-24.04 is the default OS: always built, so the first slot does not wait on it.
    if [ "${dir#ubuntu}" != "$dir" ] || docker image inspect "$tag" >/dev/null 2>&1; then
      info "构建槽镜像 $tag"
      docker build -q -t "$tag" "$INSTALL_DIR/docker/kin-os/$dir" >/dev/null
      built=$((built + 1))
    fi
  done <<<"$map"
  [ "$built" -gt 0 ] || warn "没有构建槽镜像（首次启动槽时会自动构建）"
}

wait_health() {
  local i
  for i in $(seq 1 60); do
    if curl -fsS -m 3 "http://127.0.0.1:$(gateway_port)/health" >/dev/null 2>&1; then return 0; fi
    sleep 3
  done
  return 1
}

# Running slots keep their old kin-worker until refreshed.
refresh_slots() {
  docker exec "$(gateway_container)" node /opt/kin-gateway/scripts/fleet-services.mjs >/dev/null 2>&1 \
    && ok "槽内 worker 已刷新" || warn "槽内 worker 刷新失败；可在面板逐个重启槽"
}

build_and_start() {
  local version
  version="$(local_version)"
  info "构建控制面镜像 v${version}（首次约 5–10 分钟）"
  KIN_IMAGE=kin-gateway KIN_IMAGE_TAG="v${version}" compose build "$SERVICE"
  build_slot_images "kin-gateway:v${version}"
  KIN_IMAGE=kin-gateway KIN_IMAGE_TAG="v${version}" compose up -d
  wait_health || return 1
  sed -i '/^KIN_IMAGE=/d;/^KIN_IMAGE_TAG=/d' "$INSTALL_DIR/.env"
  printf 'KIN_IMAGE=kin-gateway\nKIN_IMAGE_TAG=v%s\n' "$version" >>"$INSTALL_DIR/.env"
}

install_units() {
  local up="$INSTALL_DIR/$UPGRADE_DIR_REL"
  mkdir -p "$up"
  cat >/etc/systemd/system/kin-gateway-upgrade.service <<EOF
[Unit]
Description=Kin Gateway update
After=docker.service

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/install.sh update --from-agent
EOF
  cat >/etc/systemd/system/kin-gateway-upgrade.path <<EOF
[Unit]
Description=Kin Gateway update requests from the panel

[Path]
PathExists=${up}/request.json
Unit=kin-gateway-upgrade.service

[Install]
WantedBy=multi-user.target
EOF
  cat >/etc/systemd/system/kin-gateway-autoupdate.timer <<EOF
[Unit]
Description=Kin Gateway auto update

[Timer]
OnBootSec=15min
OnUnitActiveSec=6h
RandomizedDelaySec=20min
Unit=kin-gateway-autoupdate.service

[Install]
WantedBy=timers.target
EOF
  cat >/etc/systemd/system/kin-gateway-autoupdate.service <<EOF
[Unit]
Description=Kin Gateway auto update check
After=docker.service

[Service]
Type=oneshot
ExecStart=${INSTALL_DIR}/install.sh update --auto
EOF
  systemctl daemon-reload
  systemctl enable --now kin-gateway-upgrade.path >/dev/null
  # Tells the panel an agent is listening for its 「立即更新」 requests.
  echo v1 >"$up/agent"
}

# Panel-owned config that is also tracked in the repo (defaults ship with it).
# `git checkout --force <tag>` would reset these to the release defaults, so the
# operator's live copies are set aside before the checkout and put back after.
LIVE_CONFIG=(src/config/routing.json src/config/distill-rules.json src/config/intercept-rules.json)

save_live_config() {
  local keep="$INSTALL_DIR/$UPGRADE_DIR_REL/live-config" f
  rm -rf "$keep"
  mkdir -p "$keep"
  for f in "${LIVE_CONFIG[@]}"; do
    [ -f "$INSTALL_DIR/$f" ] || continue
    mkdir -p "$keep/$(dirname "$f")"
    cp -p "$INSTALL_DIR/$f" "$keep/$f"
  done
}

restore_live_config() {
  local keep="$INSTALL_DIR/$UPGRADE_DIR_REL/live-config" f
  [ -d "$keep" ] || return 0
  for f in "${LIVE_CONFIG[@]}"; do
    [ -f "$keep/$f" ] || continue
    cp -p "$keep/$f" "$INSTALL_DIR/$f"
  done
  info "保留了面板里的设置（routing / 规则文件）"
}

write_status() { # state message
  local up="$INSTALL_DIR/$UPGRADE_DIR_REL"
  mkdir -p "$up"
  printf '{"state":"%s","message":"%s","version":"%s","at":"%s"}\n' \
    "$1" "${2//\"/\'}" "$(local_version)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$up/status.json"
}

cmd_install() {
  need_root
  install_deps
  if [ -d "$INSTALL_DIR/.git" ]; then
    warn "$INSTALL_DIR 已安装，改为执行更新"
    cmd_update
    return
  fi
  local tag="${TARGET_VERSION:-}"
  [ -n "$tag" ] || tag="$(latest_tag)"
  [ -n "$tag" ] || die "读不到 ${REPO} 的版本标签：检查网络能否访问 GitHub（私有 fork 需设 KIN_GITHUB_TOKEN）"
  info "下载 ${REPO} ${tag} 到 ${INSTALL_DIR}"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git_auth clone -q --branch "$tag" "https://github.com/${REPO}.git" "$INSTALL_DIR"
  chmod +x "$INSTALL_DIR/install.sh"
  ensure_env_fresh
  build_and_start || die "服务没有通过健康检查：cd $INSTALL_DIR && docker compose -p $PROJECT logs $SERVICE"
  install_units
  cmd_auto_update on >/dev/null
  write_status idle "installed $tag"
  local ip
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  ok "安装完成：http://${ip:-<服务器IP>}:$(gateway_port)/cc"
  echo "  管理员：$(env_get KIN_ADMIN_USER) / $(env_get KIN_ADMIN_PASSWORD)（登录后可改）"
  echo "  主控密钥：见 $INSTALL_DIR/.env 的 KIN_API_KEY"
  echo "  自动更新：已开启（每 6 小时检查一次；关闭：$INSTALL_DIR/install.sh auto-update off）"
}

cmd_update() {
  need_root
  [ -d "$INSTALL_DIR/.git" ] || die "$INSTALL_DIR 不是安装目录，先执行 install"
  ensure_git_safe
  local up="$INSTALL_DIR/$UPGRADE_DIR_REL" requested=""
  # Consume the panel's request first, so the path unit never re-fires on it.
  if [ "${FROM_AGENT:-0}" = 1 ] && [ -f "$up/request.json" ]; then
    requested="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\(v[0-9.]*\)".*/\1/p' "$up/request.json")"
    rm -f "$up/request.json"
  fi
  exec 9>"$LOCK_FILE"
  flock -n 9 || die "已有一个更新在进行"
  local current target
  current="v$(local_version)"
  target="${TARGET_VERSION:-$requested}"
  [ -n "$target" ] || target="$(latest_tag)"
  [ -n "$target" ] || { write_status failed "cannot read release tags"; die "读不到最新版本（网络不通；私有 fork 检查 KIN_GITHUB_TOKEN）"; }
  if [ "$target" = "$current" ] || { [ -z "${TARGET_VERSION:-}$requested" ] && ! version_gt "${target#v}" "${current#v}"; }; then
    [ "${AUTO:-0}" = 1 ] || ok "已是最新版本 ${current}"
    write_status idle "up to date ${current}"
    return 0
  fi
  info "更新 ${current} → ${target}"
  write_status running "updating ${current} -> ${target}"
  cd "$INSTALL_DIR"
  git_auth fetch -q --tags --force origin
  local previous
  previous="$(git rev-parse HEAD)"
  save_live_config
  git checkout -q --force "$target" || { restore_live_config; write_status failed "no such version ${target}"; die "没有版本 ${target}"; }
  restore_live_config
  chmod +x install.sh
  # Apply with the NEW script: build steps may have changed in this release.
  exec 9>&-
  exec "$INSTALL_DIR/install.sh" apply --previous "$previous" --from "$current" --to "$target"
}

# Internal: second half of update, run by the freshly checked-out script.
cmd_apply() {
  need_root
  exec 9>"$LOCK_FILE"
  flock -n 9 || die "已有一个更新在进行"
  local up="$INSTALL_DIR/$UPGRADE_DIR_REL"
  mkdir -p "$up"
  exec > >(tee -a "$up/upgrade.log") 2>&1
  cd "$INSTALL_DIR"
  ensure_env_update
  if build_and_start; then
    refresh_slots
    write_status succeeded "updated ${APPLY_FROM} -> ${APPLY_TO}"
    ok "已更新到 ${APPLY_TO}"
    return 0
  fi
  warn "新版本没有通过健康检查，回滚到 ${APPLY_FROM}"
  save_live_config
  git checkout -q --force "$APPLY_PREVIOUS"
  restore_live_config
  build_and_start || warn "回滚后仍未通过健康检查，请看 docker compose -p $PROJECT logs $SERVICE"
  write_status failed "${APPLY_TO} failed health check; rolled back to ${APPLY_FROM}"
  exit 1
}

cmd_check() {
  local current latest
  current="v$(local_version)"
  latest="$(latest_tag)"
  [ -n "$latest" ] || die "读不到最新版本"
  if version_gt "${latest#v}" "${current#v}"; then
    echo "有新版本：${current} → ${latest}"
    echo "  更新：curl -fsSL https://raw.githubusercontent.com/${REPO}/main/install.sh | sudo bash -s -- update$([ "$INSTALL_DIR" = /opt/kin-gateway ] || printf ' --dir %s' "$INSTALL_DIR")"
  else
    echo "已是最新版本 ${current}"
  fi
}

cmd_status() {
  echo "版本：v$(local_version)  目录：$INSTALL_DIR  仓库：$REPO"
  compose ps 2>/dev/null || true
  echo "自动更新：$(systemctl is-enabled kin-gateway-autoupdate.timer 2>/dev/null || echo off)"
  cat "$INSTALL_DIR/$UPGRADE_DIR_REL/status.json" 2>/dev/null || true
}

cmd_auto_update() {
  need_root
  case "${1:-on}" in
    on) systemctl enable --now kin-gateway-autoupdate.timer >/dev/null && ok "自动更新已开启（每 6 小时）" ;;
    off) systemctl disable --now kin-gateway-autoupdate.timer >/dev/null 2>&1; ok "自动更新已关闭" ;;
    *) die "用法：install.sh auto-update on|off" ;;
  esac
}

ACTION="${1:-install}"
shift || true
TARGET_VERSION=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) TARGET_VERSION="$2"; shift 2 ;;
    --dir) INSTALL_DIR="$2"; shift 2 ;;
    --from-agent) FROM_AGENT=1; shift ;;
    --auto) AUTO=1; shift ;;
    --previous) APPLY_PREVIOUS="$2"; shift 2 ;;
    --from) APPLY_FROM="$2"; shift 2 ;;
    --to) APPLY_TO="$2"; shift 2 ;;
    on|off) AUTO_ARG="$1"; shift ;;
    *) die "未知参数 $1" ;;
  esac
done
# Run from GitHub (curl | bash) the shell has no KIN_GITHUB_REPO; an install from a
# fork recorded its repo in .env, so updates keep following that fork.
if [ -z "${KIN_GITHUB_REPO:-}" ] && [ "$ACTION" != install ]; then
  saved_repo="$(env_get KIN_GITHUB_REPO)"
  [ -z "$saved_repo" ] || REPO="$saved_repo"
fi
case "$ACTION" in
  install) cmd_install ;;
  update | upgrade) cmd_update ;;
  apply) cmd_apply ;;
  check) cmd_check ;;
  status) cmd_status ;;
  auto-update) cmd_auto_update "${AUTO_ARG:-on}" ;;
  *) die "用法：install.sh install|update|check|status|auto-update on|off" ;;
esac
