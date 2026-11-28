/**
 * Setup-token compatibility helpers backed by the open OAuth importer.
 *
 * The open PTY helper drives the official Claude Code `setup-token` command
 * inside the isolated slot. OAuth authorization-code exchange remains owned by
 * `kin-worker`; this module never sends an inference request itself.
 */
import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AUTH_SCHEME_BEARER } from './auth-scheme.mjs'
import { slotExecArgv } from '../vm/slot-exec.mjs'
import { slotHost } from '../vm/slot-host.mjs'
import { getVm } from '../vm/vm-registry.mjs'

export const SETUP_TOKEN_SESSION_TTL_MS = 30 * 60 * 1000
export const SETUP_TOKEN_SOURCE = 'claude-setup-token'
export const SETUP_TOKEN_FLAVOR = 'claude_setup_token'

function fail(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function setupTokenSessionDir(projectRoot, vmId) {
  return path.join(String(projectRoot || ''), 'vms', String(vmId || ''), 'run', 'setup-token')
}

// Claude Code <=2.1.3xx printed claude.com/cai/oauth/authorize?...; 2.1.330
// prints a short claude.ai/oauth/authorize?<id> link. Accept both.
const AUTHORIZE_URL = String.raw`https:\/\/(?:claude\.com\/cai|claude\.ai)\/oauth\/authorize\?`

/** Terminal output as the user sees it: cursor-forward moves become spaces, other escapes go. */
function visibleTerminalText(raw) {
  return String(raw || '')
    .replace(/\x1b\[(\d*)C/g, (_, n) => ' '.repeat(Math.max(1, Number(n || 1))))
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .replace(/\r/g, '')
}

export function extractSetupTokenAuthUrl(raw = '') {
  const text = String(raw || '')
  const osc = text.match(new RegExp(String.raw`\x1b\]8;[^;]*;(` + AUTHORIZE_URL + String.raw`[^\x07]+)\x07`))
  if (osc?.[1]) return osc[1].trim()
  const lines = visibleTerminalText(text).split('\n')
  const start = new RegExp(AUTHORIZE_URL + String.raw`\S*`)
  for (let i = 0; i < lines.length; i++) {
    const hit = lines[i].match(start)
    if (!hit) continue
    // A long URL wraps onto following lines; a continuation line is one unbroken run.
    let url = hit[0]
    if (lines[i].slice(hit.index + url.length).trim() === '') {
      for (let j = i + 1; j < lines.length && /^\S+$/.test(lines[j].trim()); j++) url += lines[j].trim()
    }
    return url
  }
  return ''
}

export function extractSetupTokenValue(raw = '') {
  const compact = String(raw || '')
    .replace(/\x1b(?:\[[0-9;]*[A-Za-z\x1b]|].*?(?:\x07|\x1b\\))/g, '')
    .replace(/[\r\n\s]+/g, '')
  const match = compact.match(/sk-ant-oat01-[A-Za-z0-9._~+/-]{80,}=*/i)
  return match ? match[0].replace(/[.,;:]+$/, '') : ''
}

export function looksLikeOfficialSetupToken(value) {
  const token = String(value || '').replace(/[\r\n\s]+/g, '').trim()
  return /^sk-ant-oat01-/i.test(token) && token.length >= 100
}

export function pickPreferredSetupToken(fromDisk, ...rest) {
  for (const candidate of [fromDisk, ...rest]) {
    const token = String(candidate || '').replace(/[\r\n\s]+/g, '').trim()
    if (looksLikeOfficialSetupToken(token)) return token
  }
  return ''
}

export function officialSetupTokenToOauth(token, extra = {}) {
  const access = String(token || '').replace(/[\r\n\s]+/g, '').trim()
  if (!looksLikeOfficialSetupToken(access)) {
    throw fail('setup_token_invalid', '需要有效的一年期 sk-ant-oat01-… Setup Token')
  }
  return {
    type: 'official-setup-token',
    mode: 'official-setup-token',
    access_token: access,
    refresh_token: '',
    expires_at: Date.now() + 365 * 24 * 60 * 60 * 1000,
    scope: 'user:inference',
    scopes: ['user:inference'],
    source: SETUP_TOKEN_SOURCE,
    flavor: SETUP_TOKEN_FLAVOR,
    auth_scheme: AUTH_SCHEME_BEARER,
    ...extra,
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function readPidFile(file) {
  try {
    const value = Number(String(fs.readFileSync(file, 'utf8')).trim())
    return Number.isFinite(value) && value > 1 ? value : null
  } catch {
    return null
  }
}

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export function readSetupTokenSession(projectRoot, vmId) {
  const dir = setupTokenSessionDir(projectRoot, vmId)
  const status = readJson(path.join(dir, 'status.json'))
  if (!status) return null
  const ptyPid = readPidFile(path.join(dir, 'pty.pid'))
  const alive = !!(ptyPid && pidAlive(ptyPid))
  const expiresAt = Number(status.expires_at || 0)
  return {
    session_id: status.session_id || '',
    vm_id: status.vm_id || vmId,
    status: status.status || '',
    auth_url: status.auth_url || '',
    error: status.error || null,
    code_fed: !!status.code_fed,
    created_at: status.created_at || 0,
    updated_at: status.updated_at || 0,
    expires_at: expiresAt,
    flavor: SETUP_TOKEN_FLAVOR,
    source: SETUP_TOKEN_SOURCE,
    alive,
    expired: !!(expiresAt && Date.now() > expiresAt),
  }
}

export function isPersistentSetupTokenSession(session, { force = false } = {}) {
  return !!(!force && session?.alive && session.auth_url && !session.expired)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(fn, timeoutMs, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = fn()
    if (value) return value
    await sleep(intervalMs)
  }
  return null
}

function scriptsDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../scripts')
}

function readFreshOfficialSetupToken(homeDir, sinceMs = 0) {
  const file = path.join(homeDir, '.claude', '.credentials.json')
  try {
    const stat = fs.statSync(file)
    if (sinceMs && stat.mtimeMs + 2000 < sinceMs) return ''
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    const oauth = doc?.claudeAiOauth && typeof doc.claudeAiOauth === 'object' ? doc.claudeAiOauth : doc
    const access = oauth?.accessToken || oauth?.access_token || ''
    const refresh = oauth?.refreshToken || oauth?.refresh_token || ''
    return looksLikeOfficialSetupToken(access) && !refresh ? access : ''
  } catch {
    return ''
  }
}

export async function stopClaudeSetupTokenSession(projectRoot, vmId, { spawn: spawnImpl = spawnSync } = {}) {
  const dir = setupTokenSessionDir(projectRoot, vmId)
  const pids = [readPidFile(path.join(dir, 'pty.pid')), readPidFile(path.join(dir, 'child.pid'))].filter(Boolean)
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  const vm = { ...(getVm(projectRoot, vmId) || {}), id: vmId }
  try {
    const host = slotHost(vm)
    if (host.kind !== 'native') {
      spawnImpl('docker', slotExecArgv(vm, ['sh', '-lc', "pkill -f 'claude setup-token' >/dev/null 2>&1 || true"]), {
        stdio: 'ignore',
        timeout: 5000,
        ...(host.dockerEnv() ? { env: host.dockerEnv() } : {}),
      })
    }
  } catch {}
  for (const name of ['code.inbox', 'token', 'pty.pid', 'child.pid', 'pty.out', 'status.json']) {
    try {
      fs.rmSync(path.join(dir, name), { force: true })
    } catch {}
  }
  return { ok: true }
}

export async function startClaudeSetupTokenSession({ vm, projectRoot, force = false } = {}) {
  const vmId = vm?.id
  if (!vmId || !projectRoot) throw fail('vm_required', 'vm_id required')
  const existing = readSetupTokenSession(projectRoot, vmId)
  if (isPersistentSetupTokenSession(existing, { force })) {
    return {
      session_id: existing.session_id,
      auth_url: existing.auth_url,
      expires_at: existing.expires_at,
      vm_id: vmId,
      flavor: SETUP_TOKEN_FLAVOR,
      source: SETUP_TOKEN_SOURCE,
      reused: true,
    }
  }
  const host = slotHost(vm)
  if (host.kind === 'native') throw fail('setup_token_native_unsupported', '原生节点请在槽内运行 claude setup-token')
  await stopClaudeSetupTokenSession(projectRoot, vmId)
  const dir = setupTokenSessionDir(projectRoot, vmId)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const sessionId = crypto.randomBytes(16).toString('hex')
  const createdAt = Date.now()
  const expiresAt = createdAt + SETUP_TOKEN_SESSION_TTL_MS
  const cli = host.bins?.claude || '/usr/local/bin/claude'
  const execArgv = slotExecArgv(vm, [cli, 'setup-token'], {
    user: host.execUser(vm),
    interactive: true,
    tty: true,
    workdir: '/home/kincli',
    env: [
      'HOME=/home/kincli',
      'CLAUDE_CONFIG_DIR=/home/kincli/.claude',
      'KIN_SETUP_TOKEN=1',
      'USER_TYPE=external',
      'DISABLE_TELEMETRY=1',
      'DO_NOT_TRACK=1',
      'TERM=xterm-256color',
      'COLUMNS=220',
      'LINES=40',
    ],
  })
  const child = spawn('python3', [path.join(scriptsDir(), 'claude-setup-token-pty.py')], {
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      HOME: process.env.HOME || '/root',
      KIN_DOCKER_ARGV: JSON.stringify(execArgv),
      KIN_SESSION_DIR: dir,
      KIN_SESSION_ID: sessionId,
      KIN_VM_ID: vmId,
      KIN_CREATED_AT: String(createdAt),
      KIN_EXPIRES_AT: String(expiresAt),
      KIN_SESSION_TTL_MS: String(SETUP_TOKEN_SESSION_TTL_MS),
    },
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  const found = await waitFor(() => {
    const current = readSetupTokenSession(projectRoot, vmId)
    if (current?.error && current.status === 'error') throw fail('setup_token_failed', current.error)
    return current?.auth_url ? current : null
  }, 45_000)
  if (!found?.auth_url) throw fail('setup_token_url_timeout', '槽内 claude setup-token 未给出授权链接')
  return {
    session_id: found.session_id || sessionId,
    auth_url: found.auth_url,
    expires_at: found.expires_at || expiresAt,
    vm_id: vmId,
    flavor: SETUP_TOKEN_FLAVOR,
    source: SETUP_TOKEN_SOURCE,
    reused: false,
  }
}

export async function completeClaudeSetupToken({ projectRoot, vmId, sessionId, code } = {}) {
  const raw = String(code || '').trim()
  if (!raw) throw fail('code_required', '请粘贴授权码，或直接粘贴一年期 sk-ant-oat01-…')
  if (looksLikeOfficialSetupToken(raw)) {
    await stopClaudeSetupTokenSession(projectRoot, vmId)
    return officialSetupTokenToOauth(raw)
  }
  const session = readSetupTokenSession(projectRoot, vmId)
  if (!session || session.expired) throw fail('session_expired', '官方 setup-token 会话不存在或已过期，请重新生成授权链接')
  if (sessionId && session.session_id && session.session_id !== String(sessionId)) {
    throw fail('session_vm_mismatch', '授权会话与当前虚拟机不匹配')
  }
  const dir = setupTokenSessionDir(projectRoot, vmId)
  if (session.status === 'token_ready') {
    const ready =
      readFreshOfficialSetupToken(path.join(projectRoot, 'vms', vmId, 'cli-home'), session.created_at || 0) ||
      extractSetupTokenValue(fs.existsSync(path.join(dir, 'token')) ? fs.readFileSync(path.join(dir, 'token'), 'utf8') : '')
    if (ready) {
      await stopClaudeSetupTokenSession(projectRoot, vmId)
      return officialSetupTokenToOauth(ready)
    }
  }
  if (!session.alive) throw fail('session_expired', '官方 setup-token 会话不存在或已过期，请重新生成授权链接')
  fs.writeFileSync(path.join(dir, 'code.inbox'), raw + '\n', { mode: 0o600 })
  const token = await waitFor(() => {
    const current = readSetupTokenSession(projectRoot, vmId)
    if (current?.error && current.status === 'error') throw fail('setup_token_oauth_failed', current.error)
    return readFreshOfficialSetupToken(path.join(projectRoot, 'vms', vmId, 'cli-home'), session.created_at || 0) ||
      extractSetupTokenValue(fs.existsSync(path.join(dir, 'token')) ? fs.readFileSync(path.join(dir, 'token'), 'utf8') : '')
  }, 90_000, 300)
  if (!token) throw fail('setup_token_timeout', '官方 CLI 未写入一年期 Setup Token，请重试当前授权链接')
  await stopClaudeSetupTokenSession(projectRoot, vmId)
  return officialSetupTokenToOauth(token)
}
