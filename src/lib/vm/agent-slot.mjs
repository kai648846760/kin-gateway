/**
 * Agent slots: a slot whose kin-worker drives another vendor's official CLI in
 * its interactive mode (worker/internal/agenttui) instead of Claude Code.
 *
 *   codex  OpenAI's Codex CLI. Signs in with `codex login --device-auth` in the
 *          slot's terminal (or a panel import of ~/.codex/auth.json) and keeps
 *          the sign-in in /home/kincli/.codex/auth.json — the CLI refreshes and
 *          rewrites that file itself, so the control plane only reads it.
 *   agy    Google's Antigravity CLI. Signs in with `agy acp --login`; with
 *          SSH_CONNECTION set and no keyring it keeps the token in
 *          /home/kincli/.gemini/antigravity-cli/antigravity-oauth-token.
 *
 * The slot home (vms/<id>/cli-home) is bind-mounted at /home/kincli, so both
 * files are visible here without entering the container.
 */
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, readJsonCached } from './vm-file.mjs'
import { normalizeVmKind, slotAgent } from './vm-kind.mjs'
import { openaiClaimsFromIdToken, openaiIdentityFromOauthTokens } from '../oauth/openai-jwt.mjs'
import { replaceSlotOwnedFile } from '../oauth/oauth-credentials.mjs'

export const AGENT_HOME_IN_SLOT = '/home/kincli'

export function slotHomeDir(projectRoot, vmId) {
  return path.join(projectRoot, 'vms', vmId, 'cli-home')
}

export function codexAuthPath(projectRoot, vmId) {
  return path.join(slotHomeDir(projectRoot, vmId), '.codex', 'auth.json')
}

export function agyTokenPath(projectRoot, vmId) {
  return path.join(slotHomeDir(projectRoot, vmId), '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

/** Whether vm is driven by kin-worker agent-tui ('codex' / 'agy'), not Claude Code. */
export function isAgentSlot(vm) {
  return !!slotAgent(vm)
}

function readJsonFile(file) {
  try {
    return readJsonCached(file)
  } catch {
    return null
  }
}

function decodeJwtPayload(token) {
  const part = String(token || '').split('.')[1]
  if (!part) return null
  try {
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  } catch {
    return null
  }
}

/** The Codex CLI's own sign-in (~/.codex/auth.json): presence and who it is. */
export function readCodexCliAuth(projectRoot, vmId) {
  if (!projectRoot || !vmId) return null
  const auth = readJsonFile(codexAuthPath(projectRoot, vmId))
  if (!auth || typeof auth !== 'object') return null
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? auth.tokens : {}
  const apiKey = typeof auth.OPENAI_API_KEY === 'string' && auth.OPENAI_API_KEY.trim() ? auth.OPENAI_API_KEY : ''
  const hasAccess = !!(tokens.access_token || apiKey)
  const hasRefresh = !!tokens.refresh_token
  if (!hasAccess && !hasRefresh) return null
  const identity = openaiIdentityFromOauthTokens({ id_token: tokens.id_token, access_token: tokens.access_token })
  const claims = openaiClaimsFromIdToken(tokens.id_token)
  const accessExp = Number(decodeJwtPayload(tokens.access_token)?.exp) || 0
  return {
    has_token: hasAccess || hasRefresh,
    has_refresh: hasRefresh,
    auth_mode: auth.auth_mode || (apiKey ? 'apikey' : 'chatgpt'),
    email: identity.email || null,
    chatgpt_account_id: tokens.account_id || identity.chatgpt_account_id || null,
    chatgpt_plan_type: claims.chatgpt_plan_type || null,
    chatgpt_subscription_active_until:
      claims.chatgpt_subscription_active_until || identity.chatgpt_subscription_active_until || null,
    expires_at: accessExp ? new Date(accessExp * 1000).toISOString() : null,
    last_refresh: auth.last_refresh || null,
  }
}

/** Raw tokens of the slot Codex CLI's auth.json (the control plane only reads them). */
export function readCodexCliTokens(projectRoot, vmId) {
  const auth = projectRoot && vmId ? readJsonFile(codexAuthPath(projectRoot, vmId)) : null
  const t = auth?.tokens && typeof auth.tokens === 'object' ? auth.tokens : null
  if (!t || (!t.access_token && !t.refresh_token)) return null
  return {
    access_token: String(t.access_token || ''),
    refresh_token: String(t.refresh_token || ''),
    account_id: String(t.account_id || ''),
  }
}

/** agy's own sign-in token file: presence and, when its id token says so, the account's email. */
export function readAgyAuth(projectRoot, vmId) {
  if (!projectRoot || !vmId) return null
  const file = agyTokenPath(projectRoot, vmId)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8').trim()
  } catch {
    return null
  }
  if (!text) return null
  if (text.startsWith('go-keyring-base64:')) {
    try {
      text = Buffer.from(text.slice(18), 'base64').toString('utf8')
    } catch {}
  }
  let token = null
  try {
    token = JSON.parse(text)
  } catch {}
  const inner = token?.token && typeof token.token === 'object' ? token.token : token || {}
  const idToken = inner.id_token || inner.idToken || token?.id_token || ''
  const claims = decodeJwtPayload(idToken) || {}
  const expiry = inner.expiry || inner.expires_at || token?.expiry || null
  return {
    has_token: true,
    has_refresh: !!(inner.refresh_token || inner.refreshToken || token?.refresh_token),
    // agy 1.5 keeps the account's address beside the token (id_token_email)
    email: claims.email || token?.id_token_email || token?.email || null,
    expires_at: expiry ? String(expiry) : null,
    login_method: token?.auth_method || null,
  }
}

export function codexModelsCachePath(projectRoot, vmId) {
  return path.join(slotHomeDir(projectRoot, vmId), '.codex', 'models_cache.json')
}

/**
 * The models this Codex account can use: the CLI's own catalog cache
 * (~/.codex/models_cache.json, fetched for the signed-in ChatGPT account on
 * its first run), the ones it lists in its picker. [] until it has run once.
 */
export function readCodexModels(projectRoot, vmId) {
  const doc = readJsonFile(codexModelsCachePath(projectRoot, vmId))
  const models = Array.isArray(doc?.models) ? doc.models : []
  return models
    .filter((m) => m && (m.slug || m.id) && (m.visibility == null || m.visibility === 'list'))
    .map((m) => ({
      id: String(m.slug || m.id),
      name: String(m.display_name || m.slug || m.id),
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((l) => l?.effort).filter(Boolean)
        : [],
    }))
}

/** An agent slot's model list ([{ id, name }]): Codex's catalog cache, agy's `agy models`. */
export function agentModels(projectRoot, vm) {
  const agent = slotAgent(vm)
  if (agent === 'codex') return readCodexModels(projectRoot, vm?.id)
  if (agent === 'agy') {
    return (Array.isArray(vm?.agy?.models) ? vm.agy.models : [])
      .map((m) => (typeof m === 'string' ? { id: m, name: m } : { id: m?.id, name: m?.name || m?.id }))
      .filter((m) => m.id)
  }
  return []
}

/** Sign-in of an agent slot ({ has_token, email, … }), null when it has none. */
export function agentAuth(projectRoot, vm) {
  const agent = slotAgent(vm)
  if (agent === 'codex') return readCodexCliAuth(projectRoot, vm?.id)
  if (agent === 'agy') return readAgyAuth(projectRoot, vm?.id)
  return null
}

export function agentHasCredential(projectRoot, vm) {
  return !!agentAuth(projectRoot, vm)?.has_token
}

/**
 * Write a Codex sign-in for the slot's CLI (panel import / OAuth link): the same
 * shape `codex login` writes. The CLI owns it from then on.
 */
export function writeCodexCliAuth(projectRoot, vm, { access_token, refresh_token, id_token, account_id, api_key } = {}) {
  if (!projectRoot || !vm?.id) throw new Error('projectRoot and vm required')
  if (normalizeVmKind(vm).kind !== 'codex') throw new Error('not a Codex slot')
  const dir = path.dirname(codexAuthPath(projectRoot, vm.id))
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const identity = openaiIdentityFromOauthTokens({ id_token, access_token })
  const doc = api_key
    ? { auth_mode: 'apikey', OPENAI_API_KEY: api_key }
    : {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: {
          id_token: id_token || '',
          access_token: access_token || '',
          refresh_token: refresh_token || '',
          account_id: account_id || identity.chatgpt_account_id || null,
        },
        last_refresh: new Date().toISOString(),
      }
  replaceSlotOwnedFile(codexAuthPath(projectRoot, vm.id), JSON.stringify(doc, null, 2) + '\n', vm)
  try {
    const { uid, gid } = fs.statSync(path.join(dir, '..'))
    fs.chownSync(dir, uid, gid)
  } catch {}
  return readCodexCliAuth(projectRoot, vm.id)
}

/** The command the slot terminal runs to sign the agent in, and its environment. */
export function agentLoginLaunch(agent) {
  if (agent === 'codex') {
    return {
      cmd: ['codex', 'login', '--device-auth', '-c', 'cli_auth_credentials_store="file"'],
      env: [`CODEX_HOME=${AGENT_HOME_IN_SLOT}/.codex`],
    }
  }
  if (agent === 'agy') {
    return {
      cmd: ['agy', 'acp', '--login'],
      env: ['SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0', 'AGY_CLI_DISABLE_AUTO_UPDATE=true'],
    }
  }
  return null
}

/** Environment a plain terminal in an agent slot gets, so `codex` / `agy` there use the slot's sign-in. */
export function agentShellEnv(agent) {
  if (agent === 'codex') return [`CODEX_HOME=${AGENT_HOME_IN_SLOT}/.codex`]
  if (agent === 'agy') return ['SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0', 'AGY_CLI_DISABLE_AUTO_UPDATE=true']
  return []
}

/** `agy models`: one "<id>  <name>" a line (the agy-tui plugin's reading). */
export function parseAgyModels(stdout) {
  const out = []
  for (const raw of String(stdout ?? '').split('\n')) {
    const m = /^(\S+)\s+(.+)$/.exec(raw.trim())
    if (m && /^[a-z0-9][\w.-]*$/i.test(m[1]) && !/^(fetching|error|usage|available)/i.test(m[1])) {
      out.push({ id: m[1], name: m[2].trim() })
    }
  }
  return out
}

/** The command listing an agy slot's models (run inside the slot as its user). */
export const AGY_MODELS_CMD = [
  '/usr/bin/env',
  `HOME=${AGENT_HOME_IN_SLOT}`,
  'SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0',
  'AGY_CLI_DISABLE_AUTO_UPDATE=true',
  '/opt/kin-agents/bin/agy',
  '--settings',
  '{"modelProvider":""}',
  'models',
]

/** Remember an agy slot's model list on its record (listed in /v1/models). */
export function persistAgyModels(projectRoot, vmId, models) {
  const file = path.join(projectRoot, 'vms', `${vmId}.json`)
  let vm
  try {
    vm = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (normalizeVmKind(vm).kind !== 'agy') return null
  vm.agy = { ...(vm.agy || {}), models: (models || []).map((m) => ({ id: m.id, name: m.name || m.id })), models_at: new Date().toISOString() }
  vm.updated_at = new Date().toISOString()
  atomicWriteJson(file, vm, { mode: 0o600 })
  return vm.agy.models
}
