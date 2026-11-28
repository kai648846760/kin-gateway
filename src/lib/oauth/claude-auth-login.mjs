import fs from 'node:fs'
import { inspectContainer } from '../vm/vm-runtime.mjs'
import { execCapture, inspectContainerOrNull } from '../cluster/docker-remote.mjs'
import { slotExecCmd, slotExecContainer } from '../vm/slot-exec.mjs'
import { slotHost } from '../vm/slot-host.mjs'
import { flattenOauthIdentity } from './oauth-identity.mjs'

export const AUTH_LOGIN_SOURCE = 'claude-auth-login'
export const AUTH_LOGIN_FLAVOR = 'claude_code'

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

/**
 * The slot's official Claude Code CLI. Login runs its own `claude auth login`
 * (as vm2api does): PKCE, the code exchange and the credential file are all the
 * CLI's own, through the slot's egress. 2.1.15 and earlier ran a hand-written
 * script here that handed the code to `<claude> oauth exchange-code` — not a
 * Claude Code command — so every pasted code failed.
 */
export function resolveAuthLoginClaude(vm) {
  return slotHost(vm).bins?.claude || process.env.KIN_CLAUDE_BIN || '/usr/local/bin/claude'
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
  if (!present) throw fail('claude_cli_missing', '槽位内的官方 Claude Code CLI 不存在或不可执行，请先在「推理驱动」页更新 CLI')
  return bin
}

/**
 * `claude auth login --claudeai` in a private config directory: a failed or
 * cancelled login cannot overwrite the active grant, and only a successful one
 * leaves the `complete` marker the panel reads before importing.
 */
export function nativeLoginLaunch(bin, configDir) {
  return {
    cmd: [
      '/bin/sh',
      '-c',
      // User-paced: no wall clock on the login itself. The panel's commit
      // deadline covers the credential write, and closing the terminal ends it.
      'umask 077; mkdir -- "$CLAUDE_CONFIG_DIR" || exit; "$1" auth login --claudeai && : > "$CLAUDE_CONFIG_DIR/complete"',
      'auth-login',
      String(bin || '/usr/local/bin/claude'),
    ],
    env: [
      `CLAUDE_CONFIG_DIR=${configDir}`,
      'KIN_AUTH_LOGIN=1',
      // No browser in the slot: the CLI prints the link and waits for the code.
      'BROWSER=true',
      'DISABLE_AUTOUPDATER=1',
      'CLAUDE_CODE_USE_BEDROCK=0',
      'CLAUDE_CODE_USE_VERTEX=0',
      'CLAUDE_CODE_USE_FOUNDRY=0',
      'ANTHROPIC_BASE_URL=',
      'ANTHROPIC_API_KEY=',
      'ANTHROPIC_AUTH_TOKEN=',
      'CLAUDE_CODE_OAUTH_TOKEN=',
      'CLAUDE_CODE_OAUTH_REFRESH_TOKEN=',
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
