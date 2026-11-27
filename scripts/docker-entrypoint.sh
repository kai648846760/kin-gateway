#!/bin/sh
set -eu

ROOT="${KIN_PROJECT_ROOT:-/opt/kin-gateway}"
IMAGE_BIN="/opt/kin-gateway/image-bin"
mkdir -p "$ROOT/data"
# Modes:
#   (default)  leader boot: take the data-dir lock, refresh shared binaries, exec the server.
#   standby    KIN_STANDBY=1 without its activation marker: a blue/green standby boots next to the
#              leader. It neither locks nor touches shared files; the server takes the lock when it
#              is activated and calls `kin-gateway-entrypoint sync` once the old controller has exited.
#   sync       refresh shared binaries only (caller already holds the lock).
MODE="${1:-run}"
STANDBY=0
if [ "$MODE" = run ] && [ "${KIN_STANDBY:-}" = 1 ]; then
  if [ -z "${KIN_STANDBY_ACTIVE_FILE:-}" ] || [ ! -f "$KIN_STANDBY_ACTIVE_FILE" ]; then
    STANDBY=1
  fi
fi
# A blue/green install (an activation marker exists) runs only through deploy/bluegreen/bg-deploy.sh.
# A container started the single-container way (plain `docker compose up -d`) would contend with the
# active colour for the lock and the shared files, so it refuses to start.
if [ "$MODE" = run ] && [ "${KIN_STANDBY:-}" != 1 ]; then
  for marker in "$ROOT"/data/run/bg-active-*; do
    [ -e "$marker" ] || continue
    echo "kin_bluegreen_install: this install runs blue/green ($(basename "$marker")); deploy with deploy/bluegreen/bg-deploy.sh, not docker compose up." >&2
    echo "kin_bluegreen_install: to go back to a single container, see docs/BLUEGREEN.md (rollback)." >&2
    exit 78
  done
fi
if [ "$MODE" = run ] && [ "$STANDBY" = 0 ]; then
  # Match the Node startup lock before replacing any shared binaries or configuration.
  exec 9<"$ROOT/data"
  flock -n -E 75 9 || {
    rc=$?
    if [ "$rc" = 75 ]; then
      echo 'kin_control_plane_already_running: stop the other controller first' >&2
    fi
    exit "$rc"
  }
fi
mkdir -p "$ROOT/vms" "$ROOT/bin"

# 镜像安装没有仓库 checkout：把镜像内默认配置补进被 bind-mount 覆盖的 src/config。
mkdir -p "$ROOT/src/config"
if [ -d /opt/kin-gateway/image-config ]; then
  for f in /opt/kin-gateway/image-config/*; do
    [ -f "$f" ] || continue
    dest="$ROOT/src/config/$(basename "$f")"
    [ -f "$dest" ] || cp "$f" "$dest"
  done
fi

# ARM64 主机上 slot 是 amd64，依赖宿主 qemu-x86_64 binfmt handler（重启后可能丢失）。
# 静态 amd64 kin-worker 无参数时以 2 退出；shell 返回 126/127 表示无法执行 x86 程序。
# 只提示不阻塞：面板仍要能打开。
X86_PROBE="${KIN_X86_PROBE_BIN:-/opt/kin-gateway/cluster-bin-amd64/kin-worker}"
if [ "$(uname -m)" = aarch64 ] && [ -f "$X86_PROBE" ]; then
  probe_rc=0
  "$X86_PROBE" >/dev/null 2>&1 || probe_rc=$?
  if [ "$probe_rc" -eq 126 ] || [ "$probe_rc" -eq 127 ]; then
    echo "kin-gateway: 宿主缺少 qemu-x86_64 binfmt handler，amd64 slot 将无法启动。" >&2
    echo "kin-gateway: 在宿主执行 python3 deploy/prepare-arm64.py（详见 docs/ARM64.md）。" >&2
  fi
fi

# No seeded vm-01. A fresh fleet is empty. Seeding an active placeholder made
# the only slot undeletable: DELETE refuses the active VM, and the next start
# would recreate the files.

ensure_bin() {
  name="$1"
  dest="$ROOT/bin/$name"
  src="$IMAGE_BIN/$name"
  if [ ! -f "$src" ]; then
    if [ -f "$dest" ]; then
      chmod 755 "$dest" || true
    fi
    return 0
  fi
  tmp="$dest.new"
  cp "$src" "$tmp"
  chmod 755 "$tmp"
  mv -f "$tmp" "$dest"
}

sync_shared() {
  ensure_bin kin-egress
  ensure_bin kin-slot-gate
  ensure_bin kin-worker
  ensure_bin kin-api-kernel
  ensure_bin kin-redact
  DRIVER="${KIN_WORKER_BIN:-$ROOT/bin/kin-worker}"
  if [ ! -x "$DRIVER" ]; then
    echo "kin-gateway: $DRIVER missing or not executable after image-bin copy. Rebuild the control-plane image." >&2
    exit 1
  fi
  API_KERNEL="${KIN_API_KERNEL_BIN:-$ROOT/bin/kin-api-kernel}"
  if [ ! -x "$API_KERNEL" ]; then
    echo "kin-gateway: $API_KERNEL missing or not executable after image-bin copy. Rebuild the control-plane image so kin-api-kernel is staged in image-bin." >&2
    exit 1
  fi
  WRAP_CHANGED=0
}

WRAP_CHANGED=0
if [ "$STANDBY" = 0 ]; then
  sync_shared
fi
if [ "$MODE" = sync ]; then
  echo "DRIVER_CHANGED=$WRAP_CHANGED"
  exit 0
fi

if [ ! -S /var/run/docker.sock ]; then
  echo "kin-gateway: /var/run/docker.sock not mounted; slot create/start will fail." >&2
elif [ -f /opt/kin-gateway/docker/kin-os/build.mjs ]; then
  # 只拉预构建客体镜像；拉不到不阻塞启动，建槽时再兜底构建。
  node /opt/kin-gateway/docker/kin-os/build.mjs --pull-only ubuntu || true
fi

env_get_file() {
  name="$1"
  file="$2"
  [ -f "$file" ] || return 0
  grep -E "^${name}=" "$file" 2>/dev/null | tail -n1 | cut -d= -f2- | tr -d "'" | tr -d '"' | tr -d '\r'
}

env_upsert_if_empty() {
  name="$1"
  value="$2"
  file="$3"
  [ -n "$file" ] || return 0
  if [ -f "$file" ]; then
    current="$(env_get_file "$name" "$file")"
    if [ -n "$current" ]; then
      return 0
    fi
    if grep -qE "^${name}=" "$file"; then
      sed -i "s|^${name}=.*|${name}=${value}|" "$file"
    else
      printf '%s=%s\n' "$name" "$value" >>"$file"
    fi
  fi
}

rand_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  else
    python3 -c 'import secrets; print(secrets.token_hex(32))'
  fi
}

ENVF="${ROOT}/.env"
if [ -z "${KIN_ADMIN_USER:-}" ]; then
  KIN_ADMIN_USER=admin
  export KIN_ADMIN_USER
  env_upsert_if_empty KIN_ADMIN_USER admin "$ENVF"
fi
if [ -z "${KIN_ADMIN_PASSWORD:-}" ]; then
  KIN_ADMIN_PASSWORD=123456
  export KIN_ADMIN_PASSWORD
  env_upsert_if_empty KIN_ADMIN_PASSWORD 123456 "$ENVF"
  echo "kin-gateway: KIN_ADMIN_PASSWORD was empty; using default admin / 123456 (change after login)." >&2
fi
# Generated secrets must survive container re-creation. Compose passes the host
# .env as variables but does not mount the file, so writing it from here was a
# silent no-op: every deploy minted a new KIN_DB_SECRET, and since it keys the
# API-key HMAC and encrypts 2FA seeds / node credentials, every user API key
# stopped matching after a restart. Keep generated values in the data volume.
SECRETS_FILE="${ROOT}/data/.generated-secrets"
persisted_secret() {
  name="$1"
  env_get_file "$name" "$SECRETS_FILE"
}
persist_secret() {
  name="$1"
  value="$2"
  umask 077
  touch "$SECRETS_FILE"
  if ! grep -qE "^${name}=" "$SECRETS_FILE"; then
    printf '%s=%s\n' "$name" "$value" >>"$SECRETS_FILE"
  fi
  env_upsert_if_empty "$name" "$value" "$ENVF"
}
if [ -z "${KIN_API_KEY:-}" ]; then
  KIN_API_KEY="$(persisted_secret KIN_API_KEY)"
  if [ -z "$KIN_API_KEY" ]; then
    KIN_API_KEY="$(rand_hex)"
    persist_secret KIN_API_KEY "$KIN_API_KEY"
    echo "kin-gateway: generated KIN_API_KEY (empty in env); saved to ${SECRETS_FILE}." >&2
  fi
  export KIN_API_KEY
fi
if [ -z "${KIN_DB_SECRET:-}" ]; then
  KIN_DB_SECRET="$(persisted_secret KIN_DB_SECRET)"
  if [ -z "$KIN_DB_SECRET" ]; then
    KIN_DB_SECRET="$(rand_hex)"
    persist_secret KIN_DB_SECRET "$KIN_DB_SECRET"
    echo "kin-gateway: generated KIN_DB_SECRET; saved to ${SECRETS_FILE} (set it in .env to manage it yourself)." >&2
  fi
  export KIN_DB_SECRET
fi

if [ "$STANDBY" = 0 ]; then
  export KIN_BOOTSTRAP_LOCK_FD=9 KIN_BOOTSTRAP_WRAP_CHANGED="$WRAP_CHANGED"
fi

# Upgrade guard: if an existing SQLite installation (data/kin.db) upgraded its Compose file
# without setting KIN_DB_DRIVER or DATABASE_URL in .env, keep SQLite instead of letting
# docker-compose.yml's default DATABASE_HOST=127.0.0.1 accidentally boot an empty/unreachable PG.
if [ "${KIN_DB_DRIVER:-auto}" = "auto" ] && [ -f "${ROOT}/data/kin.db" ]; then
  if [ -z "${DATABASE_URL:-}" ] && [ -z "${KIN_DATABASE_URL:-}" ] \
    && [ -z "$(env_get_file KIN_DB_DRIVER "$ENVF")" ] \
    && [ -z "$(env_get_file DATABASE_URL "$ENVF")" ] \
    && [ -z "$(env_get_file KIN_DATABASE_URL "$ENVF")" ]; then
    KIN_DB_DRIVER=sqlite
    export KIN_DB_DRIVER
    echo "kin-gateway: existing SQLite detected (${ROOT}/data/kin.db) with no explicit PG config in .env; keeping SQLite. Run deploy/replace-db-to-pg.sh to migrate to PostgreSQL." >&2
  fi
fi

# Wait briefly for PostgreSQL readiness when configured so cold container boots never race PG init
if [ "${KIN_DB_DRIVER:-auto}" != "sqlite" ] && { [ "${KIN_DB_DRIVER:-auto}" = "postgres" ] || [ -n "${DATABASE_URL:-}" ] || [ -n "${KIN_DATABASE_URL:-}" ] || [ -n "${DATABASE_HOST:-}" ] || [ -n "${PGHOST:-}" ]; }; then
  if command -v pg_isready >/dev/null 2>&1; then
    pg_url="${KIN_DATABASE_URL:-${DATABASE_URL:-}}"
    pg_ready=0
    if [ -n "$pg_url" ]; then
      i=0
      while [ "$i" -lt 25 ]; do
        if pg_isready -d "$pg_url" >/dev/null 2>&1; then
          pg_ready=1
          break
        fi
        i=$((i + 1))
        sleep 1
      done
    else
      pg_host="${DATABASE_HOST:-${PGHOST:-127.0.0.1}}"
      pg_port="${DATABASE_PORT:-${PGPORT:-5432}}"
      pg_user="${DATABASE_USER:-${PGUSER:-kin-gateway}}"
      i=0
      while [ "$i" -lt 25 ]; do
        if pg_isready -h "$pg_host" -p "$pg_port" -U "$pg_user" >/dev/null 2>&1; then
          pg_ready=1
          break
        fi
        i=$((i + 1))
        sleep 1
      done
    fi
    if [ "$pg_ready" != 1 ]; then
      echo "kin-gateway: PostgreSQL not ready after 25s pre-wait; handing off to Node pool retry." >&2
    fi
  fi
fi

cd /opt/kin-gateway
exec node src/server.mjs
