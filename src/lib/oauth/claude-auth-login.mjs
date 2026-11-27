import fs from 'node:fs'
import { inspectContainer } from '../vm/vm-runtime.mjs'
import { execCapture, inspectContainerOrNull } from '../cluster/docker-remote.mjs'
import { slotExecCmd, slotExecContainer } from '../vm/slot-exec.mjs'
import { slotHost } from '../vm/slot-host.mjs'
import { flattenOauthIdentity } from './oauth-identity.mjs'
import { CAI_AUTHORIZE_URL, CLIENT_ID, FULL_OAUTH_SCOPE, REDIRECT_URI } from './oauth-contract.mjs'

export const AUTH_LOGIN_SOURCE = 'claude-auth-login'
export const AUTH_LOGIN_FLAVOR = 'claude_code'

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

/** Login uses the same open worker mounted into every slot. */
export function resolveAuthLoginClaude(vm) {
  return slotHost(vm).bins?.worker || '/usr/local/bin/kin-worker'
}

export async function assertAuthLoginReady(projectRoot, vm, { inspect = inspectContainer, cliExists = null } = {}) {
  const host = slotHost(vm)
  const container = slotExecContainer(vm)
  let running
  if (host.bakedKernel) {
    const info = await inspectContainerOrNull(host.dockerApi(), container)
    running = info?.State?.Running === true && info.State.Restarting !== true
  } else {
    running = inspect(container)?.running
  }
  if (!running) throw fail('container_not_ready', '虚拟机尚未运行，请先启动再打开终端')

  const bin = resolveAuthLoginClaude(vm)
  const { Cmd, User } = slotExecCmd(vm, ['sh', '-c', 'test -f "$1" && test -x "$1"', 'auth-cli', bin], {
    user: host.execUser(vm),
  })
  const present = cliExists
    ? await cliExists(bin, vm)
    : (await execCapture(host.dockerApi(), container, Cmd, { user: User })).exitCode === 0
  if (!present) throw fail('worker_missing', '槽位内的开源 kin-worker 不存在或不可执行，请先更新槽位')
  return bin
}

export function nativeLoginLaunch(bin, configDir) {
  const worker = String(bin || '/usr/local/bin/kin-worker')
  const loginDir = String(configDir || '')
  const script = `import base64, hashlib, json, os, secrets, subprocess, sys, urllib.parse

worker = sys.argv[1]
config_dir = sys.argv[2]
worker_config = os.environ.get("KIN_WORKER_CONFIG", "/run/kin/worker.json")
verifier = secrets.token_urlsafe(32)
challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
state = secrets.token_urlsafe(24)
redirect = "${REDIRECT_URI}"
params = {"code": "true", "client_id": "${CLIENT_ID}", "response_type": "code", "redirect_uri": redirect, "scope": "${FULL_OAUTH_SCOPE}", "code_challenge": challenge, "code_challenge_method": "S256", "state": state}
print("Open this URL in a browser:", flush=True)
print("${CAI_AUTHORIZE_URL}?" + urllib.parse.urlencode(params), flush=True)
print("Paste the complete callback URL or code#state:", flush=True)
callback = sys.stdin.readline().strip()
if not callback:
    raise SystemExit("authorization callback is required")
parsed = urllib.parse.urlparse(callback)
query = urllib.parse.parse_qs(parsed.query)
if "#" in callback and not query.get("code"):
    code, returned_state = callback.split("#", 1)
else:
    code = (query.get("code") or [callback])[0]
    returned_state = (query.get("state") or [state])[0]
if returned_state != state:
    raise SystemExit("authorization state mismatch")
payload = {"code": code, "code_verifier": verifier, "state": returned_state, "redirect_uri": redirect, "runtime_mode": "oauth"}
proc = subprocess.run([worker, "oauth", "exchange-code", "--config", worker_config], input=json.dumps(payload) + "\\n", text=True, capture_output=True)
if proc.returncode != 0:
    raise SystemExit(proc.stderr.strip() or "OAuth exchange failed")
reply = json.loads(proc.stdout.strip().splitlines()[-1])
token = reply.get("credential") or {}
if not token.get("access_token"):
    raise SystemExit("OAuth exchange returned no access token")
os.makedirs(config_dir, mode=0o700, exist_ok=True)
expires = int(token.get("expires_at", 0) or 0)
if expires and expires < 10000000000:
    expires *= 1000
oauth = {"accessToken": token.get("access_token"), "refreshToken": token.get("refresh_token", ""), "expiresAt": expires, "scopes": (token.get("scope") or "user:profile user:inference").split()}
with open(os.path.join(config_dir, ".credentials.json"), "w", encoding="utf-8") as handle:
    json.dump({"claudeAiOauth": oauth}, handle)
# Keep the official CLI profile complete as well. The profile is metadata only;
# access/refresh tokens stay in .credentials.json and are never mirrored into
# the control plane's vm.json.
profile_path = os.path.join(config_dir, ".claude.json")
try:
    with open(profile_path, encoding="utf-8") as handle:
        profile = json.load(handle)
    if not isinstance(profile, dict):
        profile = {}
except Exception:
    profile = {}
account = profile.get("oauthAccount")
if not isinstance(account, dict):
    account = {}
for source, target in (("email", "emailAddress"), ("email_address", "emailAddress"), ("emailAddress", "emailAddress"), ("account_uuid", "accountUuid"), ("accountUuid", "accountUuid"), ("organization_uuid", "organizationUuid"), ("org_uuid", "organizationUuid"), ("organizationUuid", "organizationUuid")):
    if token.get(source):
        account[target] = token[source]
for source, target in (("account_tier", "accountTier"), ("accountTier", "accountTier"), ("subscription_type", "accountTier"), ("subscriptionType", "accountTier"), ("rate_limit_tier", "accountTier"), ("rateLimitTier", "accountTier")):
    if token.get(source):
        account[target] = token[source]
profile["oauthAccount"] = account
with open(profile_path, "w", encoding="utf-8") as handle:
    json.dump(profile, handle)
open(os.path.join(config_dir, "complete"), "w").close()
print("Authorization completed.", flush=True)`
  return {
    // A private config directory prevents failed or cancelled login from overwriting the active grant.
    cmd: ['python3', '-c', script, worker, loginDir],
    env: [
      `CLAUDE_CONFIG_DIR=${loginDir}`,
      'KIN_AUTH_LOGIN=1',
      'BROWSER=true',
      'KIN_OAUTH_CLIENT_ID=9e7e6f1f-3c9f-4f33-8f4f-4a6d6fb2e2b5',
      'KIN_WORKER_CONFIG=/run/kin/worker.json',
    ],
  }
}

export async function readNativeLoginOauth(run, configDir) {
  const result = await run([
    '/bin/sh',
    '-c',
    // `dd iflag=nofollow` is GNU-only and made native macOS login silently
    // fail before the credentials could be parsed. The directory and files
    // are private to the slot; explicit no-symlink checks retain the same
    // safety without relying on a platform-specific `dd` flag.
    'read_json() { [ -f "$1" ] && [ ! -L "$1" ] && cat "$1"; }; ' +
      '[ ! -L "$1" ] && [ -f "$1/complete" ] && read_json "$1/.credentials.json" || exit 1; ' +
      'printf "\\n\\036\\n"; if [ -f "$1/.claude.json" ]; then read_json "$1/.claude.json"; fi',
    'native-oauth-result',
    configDir,
  ])
  let doc
  let profile
  if (result.exitCode === 0) {
    const [credential, settings] = result.stdout.split('\x1e')
    try {
      doc = JSON.parse(credential)
      profile = settings?.trim() ? JSON.parse(settings)?.oauthAccount : null
    } catch {
      throw fail('auth_login_incomplete', '无法读取原生 Claude Code 写入的授权凭证')
    }
  }
  return officialLoginCredentialToOauth(doc, profile)
}

/** Full OAuth written by official login, not an inference-only setup token. */
export function officialLoginCredentialToOauth(doc, profile) {
  const oauth = doc?.claudeAiOauth ?? doc ?? {}
  const access = String(oauth.accessToken || oauth.access_token || '').trim()
  const refresh = String(oauth.refreshToken || oauth.refresh_token || '').trim()
  if (!access || !refresh) throw fail('auth_login_incomplete', '官方登录未写入完整 OAuth 凭证')
  const scopes = Array.isArray(oauth.scopes)
    ? oauth.scopes
    : String(oauth.scope || '')
        .trim()
        .split(/\s+/)
  if (!scopes.includes('user:profile') || !scopes.includes('user:inference')) {
    throw fail('auth_login_scope', '官方登录没有拿到完整 OAuth 权限')
  }
  const expiresAt = Number(oauth.expiresAt || oauth.expires_at || 0)
  const expiryMs = expiresAt < 10_000_000_000 ? expiresAt * 1000 : expiresAt
  if (!Number.isFinite(expiryMs) || expiryMs <= Date.now()) {
    throw fail('auth_login_expired', '官方登录未写入有效期内的 OAuth 凭证')
  }
  const identity = flattenOauthIdentity({
    ...oauth,
    profile,
    email: profile?.emailAddress || oauth.email || oauth.emailAddress || oauth.email_address,
    account_uuid: profile?.accountUuid || oauth.accountUuid || oauth.account_uuid,
    org_uuid: profile?.organizationUuid || oauth.orgUuid || oauth.org_uuid,
  })
  return {
    access_token: access,
    refresh_token: refresh,
    token_type: 'Bearer',
    expires_at: Math.floor(expiryMs / 1000),
    scope: scopes.join(' '),
    ...identity,
    type: 'oauth',
    mode: 'oauth',
    source: AUTH_LOGIN_SOURCE,
    flavor: AUTH_LOGIN_FLAVOR,
  }
}
