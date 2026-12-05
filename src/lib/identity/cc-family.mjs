/**
 * Claude Code family check for inbound traffic (面板「入站准入 → 仅允许 Claude Code 家族请求」).
 *
 * The gate runs before a slot is picked: with it on (the default: only an
 * explicit `false` turns it off), a request to a Claude model that does not
 * look like an official Claude client is answered 403 `claude_code_only`
 * without spending a seat. With it off nothing is rejected — the verdict is
 * still computed and written to the request log (`inbound_family`).
 *
 * What is admitted:
 * - Claude Code, direct: `claude-cli/x.y.z (external, <entrypoint>)` with the
 *   Stainless header bundle, a strict `metadata.user_id` whose session matches
 *   the session header, and (for a normal turn) the official system identity.
 * - Claude Code, auxiliary calls of the same process: count_tokens, the quota
 *   probe, WebSearch / WebFetch side queries, the security classifier, and
 *   compaction / title / summary / child calls. These carry the same header
 *   bundle but not always the main system prompt.
 * - Claude Code, billing-verified: the header bundle and user_id hold, and the
 *   billing block's fp3 is the one the binary computes over this request, but
 *   the system prompt opens with no official identity (auto mode's
 *   classifier, a custom subagent's or an SDK caller's own prompt) or the
 *   claude-code beta is missing (some side requests).
 * - Claude Desktop: the Electron chat client and Desktop's gateway sign-in
 *   probe. Desktop sends no Claude Code headers and no billing block, so it is
 *   recognised by its own shape (see `isClaudeDesktopRequest`).
 * - Relayed official Claude Code: a gateway in front of Claude Code strips the
 *   `claude-cli/` UA. When the panel switch 「识别代理转发的官方 CC」 is on, the
 *   billing fingerprint decides instead of the headers.
 *
 * The billing block (`x-anthropic-billing-header:` in the first system block)
 * is the hardest part to fake and is what makes a plain header copy fail:
 * - `cc_version=<x.y.z>.<fp3>`: fp3 is a 3-hex SHA-256 over the first user
 *   message's 4th, 7th and 20th UTF-16 characters, a fixed salt and the
 *   version. It changes with the prompt, not with the headers.
 * - `cch=<5 hex>`: xxh64 (fixed seed) over the raw request body with the
 *   billing value reset to 00000, every `"model":"…"` value cleared, and
 *   `fallbacks` / `fallback_credit_token` / numeric `max_tokens` cut out; the
 *   low 20 bits. It changes with the whole body.
 *
 * The tool-name allowlist and the clone signatures catch clients that copy the
 * headers and the system prompt but speak their own protocol.
 *
 * This module never rewrites the request. It reads it and answers one of:
 * `claude-code`, `claude-desktop`, `claude-code-relayed`, `third-party`.
 */

import { createHash } from 'node:crypto'
import { ErrorCode, ErrorType, makeError } from '../core/errors.mjs'
import { xxh64 } from './xxh64.mjs'

export const FINGERPRINT_SALT = '59cf53e54c78'
export const CCH_PLACEHOLDER = '00000'
export const CCH_XXH64_SEED = 0x4d659218e32a3268n

/**
 * `claude-cli/2.1.335 (external, cli)` and its variants: `sdk-cli`,
 * `claude-desktop-3p, agent-sdk/0.3.330`, `orca, agent-sdk/0.3.330`,
 * `local-agent, agent-sdk/0.3.334`, `workload/<name>` and an optional
 * `, <host>` suffix.
 */
export const STRICT_CLAUDE_CLI_UA_RE =
  /^claude-cli\/(\d+\.\d+\.\d+) \(external, ([a-z0-9_-]+)(?:,\s*(?:agent-sdk|client-app|workload)\/[^\s,)]+)*(?:,\s*[^\s,)]+)?\)$/

/** The Electron chat client: `Mozilla/5.0 (…) … Claude/6.28899.6 Chrome/… Electron/45.3.3 Safari/…`. */
const DESKTOP_UA_RE = /^Mozilla\/5\.0 .*\bClaude\/\d+\.\d+\.\d+\b.*\bElectron\/\d+\.\d+\.\d+\b/

const CLAUDE_CLI_PREFIX_RE = /^claude-cli\//i
const DESKTOP_AGENT_SDK_RE = /(?:^|[ (,])agent-sdk\/\d+\.\d+\.\d+(?=[,)])/
const SEMVER_RE = /^\d+\.\d+\.\d+$/
const RUNTIME_VERSION_RE = /^v?\d+\.\d+/
const PACKAGE_VERSION_RE = /^\d+\.\d+\.\d+/
const DIGITS_RE = /^\d+$/
const VALID_X_APP = new Set(['cli', 'cli-bg'])
const VALID_STAINLESS_OS = new Set(['Linux', 'MacOS', 'Windows', 'Other'])
const VALID_STAINLESS_ARCH = new Set(['x64', 'arm64', 'x32', 'other'])
const VALID_STAINLESS_RUNTIME = new Set(['node', 'bun', 'deno'])
const CLAUDE_CODE_BETA = 'claude-code-20250219'
const INTERLEAVED_THINKING_BETA = 'interleaved-thinking-2025-05-14'
const HEX64_LOWER_RE = /^[0-9a-f]{64}$/
const ALL_ZERO_HEX64_RE = /^0{64}$/
const UUIDV4_LOWER_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const LEGACY_STRICT_USER_ID_RE = /^user_([0-9a-f]{64})_account_([0-9a-f-]{0,36})_session_([0-9a-f-]{36})$/
const USER_ID_MAX_BYTES = 512
const INVISIBLE_UNICODE_RE = /[­᠎​-‏⁠-⁤﻿]/g
const BILLING_RE = /^\s*x-anthropic-billing-header:/i
const META_WRAPPER_TAGS = Object.freeze([
  ['<system-reminder>', '</system-reminder>'],
  ['<local-command-caveat>', '</local-command-caveat>'],
])

/**
 * Claude Code's own tools, by name (CC 2.1.32x–2.1.33x). A client that speaks
 * another protocol names its own tools here instead.
 *
 * Several of these ship behind feature flags, and new ones arrive with almost
 * every release, so the list is never complete for long. A request whose
 * billing block proves the Claude Code binary built it (`billingVerified`:
 * the fp3 over its first user turn, and the cch when it is checked) may also
 * carry a PascalCase tool that is not listed yet; lower-case and snake_case
 * names, which other harnesses use, stay rejected.
 */
export const CLAUDE_CODE_TOOL_NAMES = Object.freeze([
  'Agent',
  'Artifact',
  'ArtifactCheck',
  'ArtifactComments',
  'ArtifactData',
  'AskUserQuestion',
  'Bash',
  'BashOutput',
  'Brief',
  'Config',
  'CronCreate',
  'CronDelete',
  'CronList',
  'CtxInspect',
  'DeferredToolPlaceholder',
  'DesignSync',
  'Edit',
  'EndConversation',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'GetGoal',
  'Glob',
  'Grep',
  'KillShell',
  'LS',
  'LSP',
  'ListAgents',
  'ListMcpResourcesTool',
  'ListPeers',
  'McpTaskCheck',
  'McpTaskResumePolling',
  'McpTaskShowQuestion',
  'Monitor',
  'MultiEdit',
  'NotebookEdit',
  'OfferChromeSetup',
  'PauseGoal',
  'PowerShell',
  'ProposeGoal',
  'PushNotification',
  'REPL',
  'Read',
  'ReadCloudSession',
  'ReadMcpResourceDirTool',
  'ReadMcpResourceTool',
  'ReadNotifications',
  'ReadWidgetContext',
  'RemoteTrigger',
  'ReportFindings',
  'ScheduleWakeup',
  'SendMessage',
  'SendUserFile',
  'SendUserMessage',
  'SetGoal',
  'ShowOnboardingRolePicker',
  'Skill',
  'Sleep',
  'Snip',
  'StructuredOutput',
  'SubagentHandback',
  'SubscribePR',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskOutput',
  'TaskStop',
  'TaskUpdate',
  'TeamCreate',
  'TeamDelete',
  'TerminalCapture',
  'TodoWrite',
  'ToolSearch',
  'VerifyPlanExecution',
  'WaitForMcpServers',
  'WebBrowser',
  'WebFetch',
  'WebSearch',
  'Workflow',
  'Write',
])
const TOOL_NAME_SET = new Set(CLAUDE_CODE_TOOL_NAMES)
const VERSIONED_SERVER_TOOL_TYPE_RE =
  /^(?:(?:web_search|web_fetch|code_execution|text_editor|computer|bash|memory|advisor)_\d+|tool_search_tool_[a-z0-9_]+|str_replace_based_edit_tool)$/
const OFFICIAL_MCP_TOOL_RE = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.:-]+$/
/**
 * An Anthropic server tool by family, whatever its version tag: `web_search`,
 * `web_search_20250305`, a later `web_search_<tag>`. Only trusted when the
 * billing block proves the binary (see isOfficialToolName).
 */
const SERVER_TOOL_FAMILY_RE =
  /^(?:web_search|web_fetch|code_execution|text_editor|computer|bash|memory|advisor|tool_search_tool)(?:_[a-z0-9]+)*$/

/** The first system block of an official request starts with one of these. */
export const OFFICIAL_CC_IDENTITY_PREFIXES = Object.freeze([
  "You are Claude Code, Anthropic's official CLI for Claude",
  "You are a Claude agent, built on Anthropic's Claude Agent SDK",
  "You are Claude Code, built on Anthropic's Claude Agent SDK",
])
/** Auxiliary calls (child agents, compaction, explore) carry one of these. */
export const OFFICIAL_CC_CHILD_PROMPT_PREFIXES = Object.freeze([
  ...OFFICIAL_CC_IDENTITY_PREFIXES,
  'You are a file search specialist for Claude Code',
  'You are a helpful AI assistant tasked with summarizing conversations',
  'You are an interactive CLI tool that helps users',
  'You are an assistant for performing a web search tool use',
])
/** Session-title calls: the older prompt, and the one since about 2.1.33x. */
const OFFICIAL_TITLE_PREFIXES = Object.freeze([
  'You write short session titles',
  'You are naming a coding session',
])
const isTitlePrompt = (text) => OFFICIAL_TITLE_PREFIXES.some((prefix) => text.startsWith(prefix))
const SIDE_QUERY_IDENTITY_PREFIXES = Object.freeze([
  "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
])
const SECURITY_MONITOR_PREFIXES = Object.freeze([
  'You are a security monitor for autonomous AI coding agents',
])
const AUXILIARY_REQUEST_CLASSES = new Set(['compaction', 'auxiliary', 'side_reply', 'subagent'])

/** Request classes Claude Code marks in `x-claude-code-request-class`. */
export const CLAUDE_CODE_REQUEST_CLASSES = Object.freeze([
  'main',
  'compaction',
  'auxiliary',
  'side_reply',
  'subagent',
])

/**
 * Signatures of other harnesses in a system prompt or a tool description.
 * Checked on every text block; a hit is a hard rejection.
 */
const CLONE_SIGNATURES = Object.freeze([
  ['omp', /^You are omp['’]s trusted coding assistant\.?\s*$/im],
  ['omp', /RFC 2119 keywords:\s*MUST,\s*REQUIRED,\s*SHOULD/i],
  ['omp', /<project-context>[\s\S]*?<workstation>/i],
  ['omp', /<system-conventions>/i],
  ['omp', /\b(?:oh my pi|pi coding harness|omp coding harness)\b/i],
  ['pi', /\ba coding assistant running inside pi\b/i],
  ['opencode', /^\s*You are OpenCode\b/im],
  ['openclaw', /\brunning inside OpenClaw\b/i],
  ['openclaw', /^## OpenClaw Control\b/m],
  ['openclaw', /\bdocs\.openclaw\.ai\b/i],
  ['hermes', /\bYou are Hermes Agent\b/i],
  ['hermes', /\ban intelligent AI assistant (?:created|built) by Nous Research\b/i],
  ['codex', /\bYou are Codex,\s*an?\s*(?:coding\s+)?agent based on GPT-/i],
  ['codex', /\bYou are a coding agent running in the Codex CLI\b/i],
  ['cline', /^\s*You are (?:Cline|Roo|Kilo Code)\b/im],
  ['deepseek_harness', /\bpowered by DeepSeek Harness\b/i],
  ['keli_agent', /\bKeli Agent\b/],
  ['toonflow', /^\s*你是\s*Toonflow\b/im],
])

/** UA-level clone signatures, checked before anything else. */
const CLONE_UA_SIGNATURES = Object.freeze([
  ['omp', /\b(?:oh-my-pi|omp\/|pi-coding-agent|pi-ai)\b/i],
  ['opencode', /\bopencode\b/i],
  ['openclaw', /\bopenclaw\b/i],
  ['cline', /\b(?:cline|roo-code|kilo-code)\b/i],
])

function normalizeHeaders(reqOrHeaders = {}) {
  const src =
    reqOrHeaders && typeof reqOrHeaders === 'object' && reqOrHeaders.headers && typeof reqOrHeaders.headers === 'object'
      ? reqOrHeaders.headers
      : reqOrHeaders
  const out = {}
  if (!src || typeof src !== 'object') return out
  for (const [k, v] of Object.entries(src)) {
    if (v == null || v === '') continue
    out[String(k).toLowerCase()] = Array.isArray(v) ? v.join(',') : String(v)
  }
  return out
}

function headerStr(headers, key) {
  return String(headers?.[key] ?? '').trim()
}

function stripInvisible(text) {
  return String(text ?? '').replace(INVISIBLE_UNICODE_RE, '')
}

function betaTokens(headers) {
  return headerStr(headers, 'anthropic-beta')
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean)
}

function systemBlockTexts(system) {
  if (system == null) return []
  if (typeof system === 'string') return system.trim() ? [system] : []
  if (Array.isArray(system)) {
    const out = []
    for (const block of system) {
      if (typeof block === 'string') {
        if (block.trim()) out.push(block)
      } else if (block && typeof block === 'object' && typeof block.text === 'string' && block.text.trim()) {
        out.push(block.text)
      }
    }
    return out
  }
  if (typeof system === 'object' && typeof system.text === 'string' && system.text.trim()) return [system.text]
  return []
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

/**
 * Removes the wrappers Claude Code puts in front of the caller's first turn.
 * Upstream strips any leading `<system-reminder>` and at most one
 * `<local-command-caveat>`; a wrapper that is never closed is left alone.
 */
function stripMetaWrappers(text) {
  let t = String(text ?? '')
  let caveatSeen = false
  for (let guard = 0; guard < 4; guard += 1) {
    const trimmed = t.trimStart()
    const tag = META_WRAPPER_TAGS.find(([open, close]) => {
      if (!trimmed.startsWith(open)) return false
      if (open === '<local-command-caveat>') {
        if (caveatSeen) return false
        caveatSeen = true
      }
      return trimmed.includes(close)
    })
    if (!tag) break
    const [open, close] = tag
    t = trimmed.slice(trimmed.indexOf(close) + close.length).trimStart()
  }
  return t
}

function isMetaWrapperOnly(text) {
  const t = String(text ?? '').trim()
  if (!t) return false
  const stripped = stripMetaWrappers(t).trim()
  return stripped.length === 0 && META_WRAPPER_TAGS.some(([open]) => t.startsWith(open))
}

/**
 * The texts the fingerprint may have been taken over.
 *
 * The first user turn is tried whole, without its leading meta wrappers, and
 * block by block (Claude Code computes it over the caller's text, which a
 * wrapper in front of it does not change). When the turn is nothing but a
 * wrapper, the first real text after it is tried too.
 */
function candidateFirstUserTexts(messages) {
  if (!Array.isArray(messages)) return ['']
  const out = []
  const add = (val) => {
    if (typeof val !== 'string') return
    if (!out.includes(val)) out.push(val)
  }
  const addCand = (val) => {
    add(val)
    const stripped = stripMetaWrappers(val)
    if (stripped !== val) add(stripped)
  }
  const blocks = (content) =>
    Array.isArray(content)
      ? content.map((block) => (typeof block === 'string' ? block : block?.type === 'text' ? block.text : ''))
      : []
  let firstUser = null
  for (const msg of messages) {
    if (msg?.role !== 'user') continue
    firstUser = msg
    break
  }
  if (!firstUser) return out
  const text = textOfContent(firstUser.content)
  addCand(text)
  for (const blockText of blocks(firstUser.content)) if (blockText) addCand(blockText)
  if (text && !isMetaWrapperOnly(text)) return out
  for (const msg of messages) {
    if (msg?.role !== 'user' || msg === firstUser) continue
    for (const blockText of blocks(msg.content)) {
      if (!blockText || isMetaWrapperOnly(blockText)) continue
      addCand(blockText)
      return out
    }
  }
  return out
}

/** fp3 over the 4th, 7th and 20th UTF-16 characters of the first user text. */
export function computeFingerprintFromTextUtf16(text = '', version = '') {
  const s = String(text ?? '')
  const chars = [4, 7, 20].map((i) => (i < s.length ? s[i] : '0')).join('')
  return createHash('sha256')
    .update(`${FINGERPRINT_SALT}${chars}${version}`, 'utf8')
    .digest('hex')
    .slice(0, 3)
}

function isNonZeroUuid(value) {
  return UUIDV4_LOWER_RE.test(value)
}

/** `metadata.user_id`: the JSON form, or the legacy `user_<hex>_account_<uuid>_session_<uuid>` form. */
export function parseStrictOfficialUserId(raw) {
  if (raw == null) return null
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    let serialized = ''
    try {
      serialized = JSON.stringify(raw)
    } catch {
      return null
    }
    if (Buffer.byteLength(serialized, 'utf8') > USER_ID_MAX_BYTES) return null
    return validateUserIdObject(raw)
  }
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || Buffer.byteLength(s, 'utf8') > USER_ID_MAX_BYTES) return null
  if (s.startsWith('{')) {
    try {
      return validateUserIdObject(JSON.parse(s))
    } catch {
      return null
    }
  }
  const legacy = LEGACY_STRICT_USER_ID_RE.exec(s)
  if (!legacy) return null
  if (ALL_ZERO_HEX64_RE.test(legacy[1])) return null
  if (!isNonZeroUuid(legacy[3])) return null
  if (legacy[2] && !isNonZeroUuid(legacy[2])) return null
  return { valid: true, format: 'legacy', deviceId: legacy[1], accountUuid: legacy[2], sessionId: legacy[3] }
}

function validateUserIdObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  const deviceId = typeof obj.device_id === 'string' ? obj.device_id : ''
  const sessionId = typeof obj.session_id === 'string' ? obj.session_id : ''
  const accountUuid = obj.account_uuid === undefined ? '' : typeof obj.account_uuid === 'string' ? obj.account_uuid : null
  if (!HEX64_LOWER_RE.test(deviceId) || ALL_ZERO_HEX64_RE.test(deviceId)) return null
  // A session is required by the main turn, but auxiliary calls (count_tokens,
  // the quota probe) may carry the device alone; the session check below only
  // compares when both sides have one.
  if (sessionId && !isNonZeroUuid(sessionId)) return null
  if (accountUuid === null) return null
  if (accountUuid !== '' && !isNonZeroUuid(accountUuid)) return null
  const parentSessionId = typeof obj.parent_session_id === 'string' ? obj.parent_session_id : ''
  const rootSessionId = typeof obj.root_session_id === 'string' ? obj.root_session_id : ''
  if (parentSessionId && !isNonZeroUuid(parentSessionId)) return null
  if (rootSessionId && !isNonZeroUuid(rootSessionId)) return null
  return { valid: true, format: 'json', deviceId, accountUuid, sessionId, parentSessionId, rootSessionId }
}

/** The strict direct Claude Code header bundle. */
export function verifyClaudeCodeHeaders(reqOrHeaders = {}, { requireCodeBeta = true } = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  const failReasons = []
  const ua = headerStr(h, 'user-agent')
  const uaMatch = STRICT_CLAUDE_CLI_UA_RE.exec(ua)
  const uaVersion = uaMatch?.[1] || ''
  const uaEntrypoint = uaMatch?.[2] || ''
  if (!uaMatch) {
    failReasons.push('ua_syntax')
  } else if (uaEntrypoint === 'local-agent' && !hasVerifiedDesktopHeaders(h)) {
    // Desktop Cowork sends `local-agent` on a CLI UA; it must also carry
    // Desktop's three headers. `claude-desktop-3p` is a plain direct client.
    failReasons.push('desktop_headers_missing')
  }
  if (!VALID_X_APP.has(headerStr(h, 'x-app').toLowerCase())) failReasons.push('invalid_x_app')
  if (headerStr(h, 'anthropic-version') !== '2023-06-01') failReasons.push('invalid_anthropic_version')
  if (headerStr(h, 'anthropic-dangerous-direct-browser-access').toLowerCase() !== 'true') {
    failReasons.push('missing_browser_access_header')
  }
  if (headerStr(h, 'x-stainless-lang') !== 'js') failReasons.push('invalid_stainless_lang')
  if (!VALID_STAINLESS_OS.has(headerStr(h, 'x-stainless-os'))) failReasons.push('invalid_stainless_os')
  if (!VALID_STAINLESS_ARCH.has(headerStr(h, 'x-stainless-arch'))) failReasons.push('invalid_stainless_arch')
  if (!VALID_STAINLESS_RUNTIME.has(headerStr(h, 'x-stainless-runtime'))) failReasons.push('invalid_stainless_runtime')
  if (!RUNTIME_VERSION_RE.test(headerStr(h, 'x-stainless-runtime-version'))) {
    failReasons.push('invalid_stainless_runtime_version')
  }
  if (!PACKAGE_VERSION_RE.test(headerStr(h, 'x-stainless-package-version'))) {
    failReasons.push('invalid_stainless_package_version')
  }
  if (!DIGITS_RE.test(headerStr(h, 'x-stainless-retry-count'))) failReasons.push('invalid_stainless_retry_count')
  if (!DIGITS_RE.test(headerStr(h, 'x-stainless-timeout'))) failReasons.push('invalid_stainless_timeout')
  const sessionId = headerStr(h, 'x-claude-code-session-id')
  if (!UUIDV4_LOWER_RE.test(sessionId)) failReasons.push('invalid_session_header')
  const hasCodeBeta = betaTokens(h).includes(CLAUDE_CODE_BETA)
  if (requireCodeBeta && !hasCodeBeta) failReasons.push('missing_claude_code_beta')
  return { ok: failReasons.length === 0, uaVersion, uaEntrypoint, sessionId, hasCodeBeta, failReasons }
}

/** Desktop Cowork: the CLI UA with `local-agent` and Desktop's own three headers. */
function hasVerifiedDesktopHeaders(headers) {
  const h = normalizeHeaders(headers)
  const ua = headerStr(h, 'user-agent')
  const match = STRICT_CLAUDE_CLI_UA_RE.exec(ua)
  if (!match || match[2] !== 'local-agent') return false
  if (!DESKTOP_AGENT_SDK_RE.test(ua)) return false
  if (headerStr(h, 'anthropic-client-platform') !== 'desktop_app') return false
  return SEMVER_RE.test(headerStr(h, 'anthropic-client-version'))
}

/**
 * The billing block, when the first system block is one.
 *
 * `messages` may be null (count_tokens carries none): then only the version,
 * the entrypoint and the cch are checked, not the fingerprint.
 */
export function verifyBillingHeader(system, messages, { uaVersion = '', uaEntrypoint = '', rawBodyBytes = null } = {}) {
  const blocks = systemBlockTexts(system)
  const result = {
    present: false,
    valid: true,
    unanchoredBilling: false,
    version: '',
    fp3: '',
    entrypoint: '',
    cch: '',
    fp3Verified: false,
    cchVerified: false,
    failReasons: [],
  }
  if (!blocks.length) return result
  const firstRaw = blocks[0]
  if (!BILLING_RE.test(firstRaw)) {
    result.unanchoredBilling = blocks.some((b) => /x-anthropic-billing-header/i.test(b))
    return result
  }
  result.present = true
  const lines = firstRaw.split(/\r?\n/)
  const firstLine = lines[0]
  if (lines.slice(1).some((line) => line.trim().length > 0)) result.failReasons.push('billing_trailing_content')
  const verField = /\bcc_version=([^;\s]*)/i.exec(firstLine)
  if (!verField) {
    result.failReasons.push('billing_version_missing')
  } else {
    const parsed = /^(\d+\.\d+\.\d+)(?:\.([0-9a-f]{3}))?$/.exec(verField[1])
    if (!parsed) result.failReasons.push('billing_version_invalid')
    else {
      result.version = parsed[1]
      result.fp3 = parsed[2] || ''
    }
  }
  const epField = /\bcc_entrypoint=([^;\s]*)/i.exec(firstLine)
  if (!epField || !/^[a-z0-9_-]+$/i.test(epField[1])) {
    result.failReasons.push('billing_entrypoint_missing')
  } else {
    result.entrypoint = epField[1].toLowerCase()
  }
  const cchField = /\bcch=([^;\s]*)/i.exec(firstLine)
  if (cchField) {
    const value = cchField[1]
    result.cch = value
    if (value === CCH_PLACEHOLDER) result.failReasons.push('cch_zero')
    else if (!/^[0-9a-f]{5}$/.test(value)) result.failReasons.push('cch_invalid')
    else if (rawBodyBytes != null) {
      if (billingCchMatches(rawBodyBytes, value)) result.cchVerified = true
      else result.failReasons.push('cch_mismatch')
    }
  }
  if (uaVersion && result.version && result.version !== uaVersion) result.failReasons.push('billing_version_mismatch')
  if (uaEntrypoint && result.entrypoint && result.entrypoint !== uaEntrypoint.toLowerCase()) {
    result.failReasons.push('billing_entrypoint_mismatch')
  }
  if (result.version && result.fp3 && messages != null) {
    const matched = candidateFirstUserTexts(messages).some(
      (text) => computeFingerprintFromTextUtf16(text, result.version) === result.fp3,
    )
    if (matched) result.fp3Verified = true
    else result.failReasons.push('fp3_mismatch')
  }
  result.valid = result.failReasons.length === 0
  return result
}

/** Low 20 bits of xxh64 over the projected raw body. */
export function computeClaudeCodeCch(bodyBytes) {
  const h = xxh64(Buffer.isBuffer(bodyBytes) ? bodyBytes : Buffer.from(String(bodyBytes ?? ''), 'utf8'), CCH_XXH64_SEED)
  return (h & 0xfffffn).toString(16).padStart(5, '0')
}

function cutField(text, start, end) {
  if (end < text.length && text[end] === ',') end += 1
  else if (start > 0 && text[start - 1] === ',') start -= 1
  return text.slice(0, start) + text.slice(end)
}

function clearModelValues(text) {
  const needle = '"model":"'
  const out = []
  let i = 0
  for (;;) {
    const j = text.indexOf(needle, i)
    if (j < 0) {
      out.push(text.slice(i))
      break
    }
    let k = j + needle.length
    while (k < text.length) {
      if (text[k] === '\\' && k + 1 < text.length) {
        k += 2
        continue
      }
      if (text[k] === '"') break
      k += 1
    }
    out.push(text.slice(i, j + needle.length))
    i = k
  }
  return out.join('')
}

function stripJsonArray(text, key) {
  const j = text.indexOf(key)
  if (j < 0) return text
  let i = j + key.length - 1
  let depth = 0
  let inString = false
  let escaped = false
  while (i < text.length) {
    const c = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '[') depth += 1
    else if (c === ']') {
      depth -= 1
      if (depth === 0) return cutField(text, j, i + 1)
    }
    i += 1
  }
  return text
}

function stripJsonStringField(text, key) {
  const j = text.indexOf(key)
  if (j < 0) return text
  let k = j + key.length
  while (k < text.length) {
    if (text[k] === '\\' && k + 1 < text.length) {
      k += 2
      continue
    }
    if (text[k] === '"') return cutField(text, j, k + 1)
    k += 1
  }
  return text
}

function stripNumericField(text, key) {
  const j = text.indexOf(key)
  if (j < 0) return text
  let k = j + key.length
  if (k >= text.length || !/\d/.test(text[k])) return text
  while (k < text.length && /\d/.test(text[k])) k += 1
  return cutField(text, j, k)
}

function normalizeBillingCch(text) {
  return text.replace(/(^\s*x-anthropic-billing-header:)([^\r\n]*)/i, (line) => {
    let found = false
    const normalized = line.replace(/\s*cch=[^;\s]*;?/gi, () => {
      if (found) return ''
      found = true
      return ` cch=${CCH_PLACEHOLDER};`
    })
    if (found) return normalized
    const trimmed = normalized.trimEnd()
    return `${trimmed}${trimmed.endsWith(';') ? '' : ';'} cch=${CCH_PLACEHOLDER};`
  })
}

/**
 * The bytes Claude Code hashes for cch: the billing value back to 00000, every
 * model value cleared, `fallbacks` / `fallback_credit_token` / numeric
 * `max_tokens` cut out. The wire keeps the real fields; only the copy changes.
 */
export function projectClaudeCodeCchText(raw) {
  const body = JSON.parse(String(raw ?? ''))
  let billing = false
  const mapText = (text) => {
    if (billing || !BILLING_RE.test(text)) return text
    billing = true
    return normalizeBillingCch(text)
  }
  const system = body?.system
  if (typeof system === 'string') body.system = mapText(system)
  else if (Array.isArray(system)) {
    for (const block of system) {
      if (typeof block === 'string') {
        const mapped = mapText(block)
        if (mapped !== block) system[system.indexOf(block)] = mapped
      } else if (block && typeof block.text === 'string') block.text = mapText(block.text)
    }
  } else if (system && typeof system === 'object' && typeof system.text === 'string') {
    system.text = mapText(system.text)
  }
  if (!billing) throw new Error('billing header not found')
  return stripNumericField(
    stripJsonStringField(stripJsonArray(clearModelValues(JSON.stringify(body)), '"fallbacks":['), '"fallback_credit_token":"'),
    '"max_tokens":',
  )
}

function billingCchMatches(rawBodyBytes, expected) {
  const raw = Buffer.isBuffer(rawBodyBytes) ? rawBodyBytes.toString('utf8') : String(rawBodyBytes ?? '')
  try {
    if (computeClaudeCodeCch(Buffer.from(projectClaudeCodeCchText(raw), 'utf8')) === expected) return true
  } catch {
    // Not JSON we can project; fall through to the raw bytes.
  }
  return computeClaudeCodeCch(Buffer.from(raw, 'utf8')) === expected
}

function hasOpenAIToolShape(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : []
  if (tools.some((tool) => tool && (tool.type === 'function' || (tool.function && !tool.name)))) return true
  const choice = body?.tool_choice
  return !!(choice && typeof choice === 'object' && String(choice.type || '').toLowerCase() === 'function')
}

/** A built-in Claude Code tool name: PascalCase, letters and digits only. */
const BUILTIN_TOOL_NAME_RE = /^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)*$/

/**
 * The billing block is Claude Code's own: well-formed, its version and
 * entrypoint the UA's, and its fp3 the one the binary computes over this
 * request's first user turn (and its cch the body's, when checked).
 */
function billingVerified(billing) {
  return !!(billing?.present && billing.valid && billing.fp3Verified)
}

/**
 * A server tool as Claude Code declares it: no input_schema (the API runs it),
 * named and typed by a server tool family. Custom tools always carry a schema,
 * so another harness's own `web_search` function never matches.
 */
function isServerToolShape(name, tool) {
  if (!tool || typeof tool !== 'object' || tool.input_schema !== undefined) return false
  if (typeof name !== 'string' || !SERVER_TOOL_FAMILY_RE.test(name)) return false
  return tool.type == null || (typeof tool.type === 'string' && SERVER_TOOL_FAMILY_RE.test(tool.type))
}

/** The only user turn of Claude Code's WebSearch side query starts with this. */
const WEB_SEARCH_SIDE_QUERY_PREFIX = 'Perform a web search for the query:'
/** `web_search`, or with the prefix a router puts on it when the name is taken. */
const RELAY_SEARCH_TOOL_NAME_RE = /^(?:[a-z0-9]+_)*web_search$/

/**
 * Claude Code's WebSearch side query: its first message is the user turn the
 * CLI writes for the search. A relay that runs the search itself may have
 * appended rounds after it.
 */
function isWebSearchSideQuery(body) {
  const first = Array.isArray(body?.messages) ? body.messages[0] : null
  if (first?.role !== 'user') return false
  return textOfContent(first.content).trimStart().startsWith(WEB_SEARCH_SIDE_QUERY_PREFIX)
}

/**
 * A local router's stand-in for the web search server tool. A router in front
 * of an upstream it does not know to search by itself may take the server
 * tool off Claude Code's WebSearch side query and offer the model a plain
 * `web_search(query)` function instead (prefixed when the name is taken),
 * run the searches the model asks for and ask again with their results. The
 * CLI's billing block and messages go through as written, so the binary is
 * still proven; only this one function is the router's. Trusted on that side
 * query alone, never in a conversation's tool list.
 */
function isRelaySearchTool(name, tool) {
  if (typeof name !== 'string' || !RELAY_SEARCH_TOOL_NAME_RE.test(name)) return false
  if (!tool || typeof tool !== 'object' || (tool.type != null && tool.type !== 'custom')) return false
  const props = tool.input_schema?.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return false
  const keys = Object.keys(props)
  return keys.length === 1 && keys[0] === 'query' && props.query?.type === 'string'
}

function isOfficialToolName(
  name,
  tool,
  { allowClassifierTool = false, allowUnlistedBuiltin = false, allowRelaySearchTool = false } = {},
) {
  if (typeof name === 'string' && TOOL_NAME_SET.has(name)) return true
  if (allowUnlistedBuiltin && typeof name === 'string' && !tool?.type && BUILTIN_TOOL_NAME_RE.test(name)) return true
  // The web search side query (WebSearch tool) under a version tag or shape
  // this list has not seen yet; the verified billing block proves the binary.
  if (allowUnlistedBuiltin && isServerToolShape(name, tool)) return true
  if (allowRelaySearchTool && isRelaySearchTool(name, tool)) return true
  if (typeof name === 'string' && OFFICIAL_MCP_TOOL_RE.test(name) && !name.startsWith('mcp__openclaw__')) return true
  if (typeof tool?.type === 'string' && VERSIONED_SERVER_TOOL_TYPE_RE.test(tool.type)) return true
  if (allowClassifierTool && name === 'classify_result') return true
  return false
}

/**
 * `name` for an ordinary custom tool; `name[type]` or `name[no_schema]` when
 * the tool is server-shaped, so a rejected request's log says which form it
 * carried (the body itself is not kept in normal log mode).
 */
function toolShapeForReason(tool) {
  const name = String(tool?.name || tool?.type || 'unknown').slice(0, 64)
  if (!tool || typeof tool !== 'object') return name
  const type = typeof tool.type === 'string' ? tool.type.slice(0, 48) : ''
  if (type && type !== 'custom' && typeof tool.name === 'string') return `${name}[${type}]`
  if (!type && tool.input_schema === undefined && tool.function === undefined) return `${name}[no_schema]`
  return name
}

function isAnchoredOfficialPrefix(text, { allowChild = true, allowTitle = false } = {}) {
  const t = String(text || '').trimStart()
  if (!t) return false
  const prefixes = allowChild ? OFFICIAL_CC_CHILD_PROMPT_PREFIXES : OFFICIAL_CC_IDENTITY_PREFIXES
  if (prefixes.some((prefix) => t.startsWith(prefix))) return true
  return !!(allowTitle && isTitlePrompt(t))
}

function isForeignOfficialSystemBlock(text, { isSecurityMonitor = false, allowTitle = false } = {}) {
  const t = stripInvisible(text).trimStart()
  if (!t) return false
  if (isSecurityMonitor && SECURITY_MONITOR_PREFIXES.some((prefix) => t.startsWith(prefix))) return false
  if (allowTitle && isTitlePrompt(t)) return false
  if (BILLING_RE.test(t)) return false
  if (t.startsWith('# Environment')) return false
  if (t === '__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__') return false
  if (t.startsWith('# Reporting outcomes')) return false
  return !OFFICIAL_CC_CHILD_PROMPT_PREFIXES.some((prefix) => t.startsWith(prefix)) && !looksLikeOfficialHarness(t)
}

/** Official harness text is long, and names Claude Code's own contract. */
function looksLikeOfficialHarness(text) {
  return (
    text.length >= 80 &&
    (/You are an interactive agent that helps users/.test(text) ||
      /You are an agent working with the user toward their goals/.test(text) ||
      /When you use a pronoun for someone/.test(text) ||
      /Write code that reads like the surrounding code/.test(text))
  )
}

function hasSubstantialOfficialHarness(blocks) {
  if (blocks.length < 2) return false
  return blocks.slice(1).some((block) => looksLikeOfficialHarness(stripInvisible(block)))
}

function cloneIdOf(text) {
  const t = stripInvisible(text)
  if (!t) return null
  for (const [id, re] of CLONE_SIGNATURES) if (re.test(t)) return id
  return null
}

/** Scans the UA, every system block and every tool description. */
export function detectCloneHarness(reqOrHeaders = {}, body = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  const ua = stripInvisible(headerStr(h, 'user-agent'))
  for (const [id, re] of CLONE_UA_SIGNATURES) if (re.test(ua)) return id
  const texts = systemBlockTexts(body?.system)
  const tools = Array.isArray(body?.tools) ? body.tools : []
  for (const tool of tools) {
    if (tool?.description) texts.push(String(tool.description))
    if (tool?.function?.description) texts.push(String(tool.function.description))
  }
  for (const text of texts) {
    const id = cloneIdOf(text)
    if (id) return id
  }
  return null
}

/** Desktop's gateway sign-in probe: one `.` turn, max_tokens 1 or 16, no system/tools. */
export function isClaudeDesktopConnectionProbe(reqOrHeaders = {}, body = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  if (!DESKTOP_UA_RE.test(headerStr(h, 'user-agent'))) return false
  if (headerStr(h, 'anthropic-version') !== '2023-06-01') return false
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  if (Object.keys(body).some((key) => !['model', 'max_tokens', 'messages', 'stream'].includes(key))) return false
  if (!/^claude-(?:haiku|sonnet|opus)-[a-z0-9.-]+$/.test(body.model || '')) return false
  if (![1, 16].includes(body.max_tokens)) return false
  if (body.stream !== undefined && body.stream !== false) return false
  if (!Array.isArray(body.messages) || body.messages.length !== 1) return false
  const turn = body.messages[0]
  return !!turn && Object.keys(turn).length === 2 && turn.role === 'user' && turn.content === '.'
}

/**
 * A request from Claude Desktop's own chat client.
 *
 * Desktop speaks the Messages API without Claude Code's headers, so there is
 * no header bundle to check. What it does send: the Electron UA above, a
 * Claude model, and a body that is a plain Messages turn (system as a string,
 * optional `metadata.user_id`, tools in the API's own shape). Third-party
 * harnesses are still rejected: a clone signature, a tool that is not Claude
 * Code's or an MCP tool, or an OpenAI-shaped tool list fails the request.
 */
export function isClaudeDesktopRequest(reqOrHeaders = {}, body = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  if (!DESKTOP_UA_RE.test(headerStr(h, 'user-agent'))) return false
  if (headerStr(h, 'anthropic-version') !== '2023-06-01') return false
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  if (!/^claude-(?:haiku|sonnet|opus|fable)-[a-z0-9.-]+$/.test(String(body.model || ''))) return false
  if (!Array.isArray(body.messages) || body.messages.length === 0) return false
  if (hasOpenAIToolShape(body)) return false
  if (detectCloneHarness(h, body)) return false
  const system = body.system
  if (system != null && typeof system !== 'string' && !Array.isArray(system)) return false
  // Desktop chat carries no Claude Code session header, and no CLI billing block.
  if (headerStr(h, 'x-claude-code-session-id')) return false
  if (systemBlockTexts(system).some((text) => BILLING_RE.test(text))) return false
  const tools = Array.isArray(body.tools) ? body.tools : []
  for (const tool of tools) {
    const name = tool?.name
    const mcp = typeof name === 'string' && OFFICIAL_MCP_TOOL_RE.test(name)
    const server = typeof tool?.type === 'string' && VERSIONED_SERVER_TOOL_TYPE_RE.test(tool.type)
    // Desktop's own tools arrive as server tool types; MCP tools are the user's.
    if (!mcp && !server) return false
  }
  return true
}

/** Whether this request came from the gateway's own health probe / panel test chat. */
export function isGatewayProbeRequest(reqOrHeaders = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  const ua = headerStr(h, 'user-agent')
  return ua.startsWith('kin-gateway-native-cli-test/') || ua.startsWith('kin-console-test/')
}

function isQuotaProbeBody(body) {
  if (body?.max_tokens !== 1 || body.system != null) return false
  if (Array.isArray(body.tools) ? body.tools.length : body.tools != null) return false
  const messages = Array.isArray(body.messages) ? body.messages : []
  if (messages.length !== 1 || messages[0]?.role !== 'user') return false
  return textOfContent(messages[0].content) === 'quota'
}

function isSideQueryBody(body, billing, blocks) {
  if (!billing.present || !billing.valid) return false
  const second = String(blocks[1] || '')
  if (!SIDE_QUERY_IDENTITY_PREFIXES.some((prefix) => second.startsWith(prefix))) return false
  const messages = Array.isArray(body?.messages) ? body.messages : []
  if (messages.length !== 1 || messages[0]?.role !== 'user') return false
  const text = textOfContent(messages[0].content)
  const tools = body?.tools == null ? [] : body.tools
  if (!Array.isArray(tools)) return false
  if (tools.length === 0) return text.startsWith('\nWeb page content:\n---\n')
  return (
    tools.length === 1 &&
    /^web_search_\d+$/.test(String(tools[0]?.type ?? '')) &&
    tools[0]?.name === 'web_search' &&
    text.startsWith('Perform a web search for the query: ')
  )
}

function isSecurityMonitorSystem(system) {
  return systemBlockTexts(system).some((text) =>
    SECURITY_MONITOR_PREFIXES.some((prefix) => String(text).trimStart().startsWith(prefix)),
  )
}

/**
 * The verdict.
 *
 * @param {object} reqOrHeaders the HTTP request or a headers map
 * @param {object} body the parsed request body
 * @param {{
 *   countTokens?: boolean,
 *   rawBodyBytes?: Buffer|string|null,
 *   detectProxiedOfficialCc?: boolean,
 *   probe?: boolean,
 *   verifyCch?: boolean,
 * }} [opts] `countTokens` for /v1/messages/count_tokens (no messages to
 *   fingerprint); `probe` for the gateway's own health probe and panel test;
 *   `verifyCch: false` skips the body-wide cch hash (observation mode).
 * @returns {{
 *   family: 'claude-code'|'claude-desktop'|'claude-code-relayed'|'third-party'|'gateway',
 *   official: boolean,
 *   tier: string,
 *   failReasons: string[],
 *   requestClass: string,
 *   billing: object,
 * }}
 */
export function classifyInboundFamily(reqOrHeaders = {}, body = {}, opts = {}) {
  const h = normalizeHeaders(reqOrHeaders)
  const safeBody = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const countTokens = opts.countTokens === true
  const requestClass = headerStr(h, 'x-claude-code-request-class').toLowerCase()
  // `billing` is filled in below; every verdict carries it, early returns too.
  let billingVerdict = null
  const result = (family, tier, failReasons = []) => ({
    family,
    official: family !== 'third-party',
    tier,
    failReasons,
    requestClass,
    billing: billingVerdict,
  })

  if (opts.probe === true || isGatewayProbeRequest(h)) return result('gateway', 'gateway-probe')
  // Panel 的槽位测试对话：自己的客户端，不是租户流量，按面板诊断豁免。
  if (opts.panelTest === true) return result('gateway', 'panel-test')

  const ua = headerStr(h, 'user-agent')
  const uaMatch = STRICT_CLAUDE_CLI_UA_RE.exec(ua)
  const uaStartsWithClaudeCli = CLAUDE_CLI_PREFIX_RE.test(ua)
  const blocks = systemBlockTexts(safeBody.system)
  const tools = Array.isArray(safeBody.tools) ? safeBody.tools : []
  const zeroTools = tools.length === 0
  const isSecurityMonitor = isSecurityMonitorSystem(safeBody.system)
  const userId = parseStrictOfficialUserId(safeBody?.metadata?.user_id)
  // The cch is xxh64 over a re-projected copy of the whole body (~17 ms/MB),
  // so it is only computed when the gate is on and the answer decides a
  // request. Observation mode logs the other layers and skips it.
  const billing = verifyBillingHeader(safeBody.system, countTokens ? null : safeBody.messages, {
    uaVersion: uaStartsWithClaudeCli ? uaMatch?.[1] || '' : '',
    uaEntrypoint: uaStartsWithClaudeCli ? uaMatch?.[2] || '' : '',
    rawBodyBytes: opts.verifyCch === false ? null : (opts.rawBodyBytes ?? null),
  })
  billingVerdict = billing

  const hardFails = []
  if (hasOpenAIToolShape(safeBody)) hardFails.push('openai_tool_shape')
  const cloneId = detectCloneHarness(h, safeBody)
  if (cloneId) hardFails.push(`clone:${cloneId}`)
  const verified = billingVerified(billing)
  const allowRelaySearchTool = verified && isWebSearchSideQuery(safeBody)
  for (const tool of tools) {
    if (
      !isOfficialToolName(tool?.name, tool, {
        allowClassifierTool: isSecurityMonitor,
        allowUnlistedBuiltin: verified,
        allowRelaySearchTool,
      })
    ) {
      hardFails.push(`non_official_tool:${toolShapeForReason(tool)}`)
    }
  }
  if (billing.present && !billing.valid) hardFails.push(...billing.failReasons)

  const anchoredIdx = billing.present ? 1 : 0
  const anchorBlock = blocks[anchoredIdx] || ''
  const anchorTrimmed = String(anchorBlock || '').trimStart()

  if (hardFails.length > 0) {
    // Desktop is judged by its own shape; a clone signature still rejects it.
    if (DESKTOP_UA_RE.test(ua) && !cloneId) {
      return isClaudeDesktopRequest(h, safeBody)
        ? result('claude-desktop', 'desktop')
        : result('third-party', 'third-party', hardFails)
    }
    return result(uaStartsWithClaudeCli ? 'third-party' : 'third-party', 'spoofed_cc', hardFails)
  }

  if (uaStartsWithClaudeCli) {
    const headerCheck = verifyClaudeCodeHeaders(h, { requireCodeBeta: false })
    if (!headerCheck.ok) return result('third-party', 'spoofed_cc', headerCheck.failReasons)
    if (countTokens) {
      if (!headerCheck.hasCodeBeta) return result('third-party', 'spoofed_cc', ['missing_claude_code_beta'])
      return result('claude-code', 'claude-code-auxiliary')
    }
    if (!userId) return result('third-party', 'spoofed_cc', ['invalid_user_id'])
    if (userId.sessionId && headerCheck.sessionId !== userId.sessionId) {
      return result('third-party', 'spoofed_cc', ['session_mismatch'])
    }
    if (isQuotaProbeBody(safeBody)) return result('claude-code', 'claude-code-auxiliary')
    if (isSideQueryBody(safeBody, billing, blocks)) return result('claude-code', 'claude-code-auxiliary')
    if (isSecurityMonitor && tools.some((tool) => tool?.name === 'classify_result')) {
      return result('claude-code', 'claude-code-auxiliary')
    }
    const isChildOrTitleOnly =
      OFFICIAL_CC_CHILD_PROMPT_PREFIXES.some((prefix) => anchorTrimmed.startsWith(prefix)) ||
      isTitlePrompt(anchorTrimmed)
    const anchored = isAnchoredOfficialPrefix(anchorBlock, { allowChild: true, allowTitle: zeroTools })
    const isExplicitAuxClass = AUXILIARY_REQUEST_CLASSES.has(requestClass) && anchored
    if (headerCheck.hasCodeBeta && anchored) return result('claude-code', 'claude-code-direct')
    if (!headerCheck.hasCodeBeta && (isExplicitAuxClass || (zeroTools && isChildOrTitleOnly))) {
      return result('claude-code', 'claude-code-auxiliary')
    }
    // Claude Code's own requests that open with no identity line or another
    // prompt: auto mode's permission classifier and its critique
    // (`skipSystemPromptPrefix`: billing block, then "You are a security
    // monitor…", no tools, 64 tokens), the agent and subagent-config
    // classifiers, a custom subagent's or an SDK caller's own system prompt,
    // side requests sent without the claude-code beta. The header bundle and
    // the user_id are already checked above; the billing block, computed by
    // the binary over this very request, is what admits them.
    if (verified) return result('claude-code', 'claude-code-billing-verified')
    if (!headerCheck.hasCodeBeta) return result('third-party', 'spoofed_cc', ['missing_claude_code_beta'])
    return result('third-party', 'spoofed_cc', ['missing_official_system_prefix'])
  }

  if (isClaudeDesktopRequest(h, safeBody)) return result('claude-desktop', 'desktop')

  if (opts.detectProxiedOfficialCc !== true || countTokens) {
    return result('third-party', 'third-party', [
      countTokens ? 'proxied_count_tokens_disallowed' : 'proxied_detection_disabled',
    ])
  }

  if (blocks.some((text) => isForeignOfficialSystemBlock(text, { isSecurityMonitor, allowTitle: zeroTools }))) {
    return result('third-party', 'third-party', ['foreign_system_block'])
  }
  const ALLOWED_PROXIED_ENTRYPOINTS = new Set([
    'cli',
    'sdk-cli',
    'cli-bg',
    'sdk-ts',
    'claude-desktop-3p',
    'claude-desktop',
    'claude-vscode',
    'vscode',
    'cowork',
    'desktop',
    'local-agent',
  ])
  const OPTIONAL_USER_ID_ENTRYPOINTS = new Set(['claude-desktop-3p', 'sdk-ts'])
  if (billing.present) {
    if (!billing.fp3 || !billing.fp3Verified) return result('third-party', 'third-party', ['proxied_fp3_required'])
    if (!ALLOWED_PROXIED_ENTRYPOINTS.has(billing.entrypoint)) {
      return result('third-party', 'third-party', ['proxied_entrypoint_not_allowed'])
    }
    const secondBlock = blocks[1] || ''
    if (OPTIONAL_USER_ID_ENTRYPOINTS.has(billing.entrypoint)) {
      if (safeBody?.metadata?.user_id != null && !userId) return result('third-party', 'third-party', ['invalid_user_id'])
      if (!isAnchoredOfficialPrefix(secondBlock, { allowChild: false, allowTitle: zeroTools })) {
        return result('third-party', 'third-party', ['missing_official_system_prefix'])
      }
      return result('claude-code-relayed', 'claude-code-relayed')
    }
    if (!userId) return result('third-party', 'third-party', ['invalid_user_id'])
    const validSystem =
      isAnchoredOfficialPrefix(secondBlock, { allowChild: true, allowTitle: zeroTools }) || isSecurityMonitor
    if (!validSystem) return result('third-party', 'third-party', ['missing_official_system_prefix'])
    return result('claude-code-relayed', 'claude-code-relayed')
  }
  if (billing.unanchoredBilling) return result('third-party', 'third-party', ['unanchored_billing_header'])
  if (!userId) return result('third-party', 'third-party', ['invalid_user_id'])
  if (!betaTokens(h).includes(CLAUDE_CODE_BETA)) return result('third-party', 'third-party', ['missing_claude_code_beta'])
  const firstBlock = blocks[0] || ''
  const multiBlockOfficial =
    (isAnchoredOfficialPrefix(firstBlock, { allowChild: true, allowTitle: false }) &&
      hasSubstantialOfficialHarness(blocks)) ||
    isSecurityMonitor
  const verifiedZeroToolWarmup =
    zeroTools &&
    isAnchoredOfficialPrefix(firstBlock, { allowChild: false, allowTitle: false }) &&
    betaTokens(h).includes(INTERLEAVED_THINKING_BETA)
  if (multiBlockOfficial || verifiedZeroToolWarmup) return result('claude-code-relayed', 'claude-code-relayed')
  return result('third-party', 'third-party', ['insufficient_proxied_signals'])
}

/** The panel switch 「仅允许 Claude Code 家族请求」: on unless set false. */
export function claudeCodeOnlyFromRouting(routing = null) {
  return routing?.compatibility?.claude_code_only !== false
}

/** The panel switch 「识别代理转发的官方 CC」. */
export function detectProxiedOfficialCcFromRouting(routing = null) {
  return routing?.compatibility?.detect_proxied_official_cc === true
}

/** The 403 the panel switch answers a request that is not an official client. */
export function claudeCodeOnlyError() {
  return makeError({
    type: ErrorType.PERMISSION,
    code: ErrorCode.CLAUDE_CODE_ONLY,
    message: '当前仅允许官方 Claude Code / Claude Desktop 客户端调用 Claude 模型。请使用 Claude 官方客户端。',
    status: 403,
  })
}

/** One line for the request log: family, tier and why it failed. */
export function familyVerdictForLog(verdict) {
  if (!verdict) return null
  const reasons = verdict.failReasons?.length ? ` (${verdict.failReasons.join(',')})` : ''
  return `${verdict.family}/${verdict.tier}${reasons}`.slice(0, 400)
}
