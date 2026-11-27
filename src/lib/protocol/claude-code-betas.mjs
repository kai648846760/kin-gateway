/**
 * Compatibility names for the removed Claude Code HTTP impersonation layer.
 *
 * The native slot CLI owns beta negotiation on its own network connection.
 * The gateway never invents, validates, or merges Claude Code beta headers.
 * These constants stay only so older protocol/config readers can load safely.
 */
export const BETA_OAUTH = 'oauth-2025-04-20'
export const BETA_CLAUDE_CODE = 'claude-code-20250219'
export const BETA_INTERLEAVED = 'interleaved-thinking-2025-05-14'
export const BETA_THINKING_TOKEN_COUNT = 'thinking-token-count-2026-05-13'
export const BETA_PROMPT_CACHING_SCOPE = 'prompt-caching-scope-2026-01-05'
export const BETA_MID_CONVERSATION_SYSTEM = 'mid-conversation-system-2026-04-07'
export const BETA_MID_CONVERSATION_SYSTEM_CLEAR_AT = 'mid-conversation-system-clear-at-2026-08-21'
export const BETA_MID_CONVERSATION_TOOL_CHANGES = 'mid-conversation-tool-changes-2026-07-01'
export const BETA_MID_CONVERSATION_OUTPUT_CONFIG = 'mid-conversation-output-config-2026-07-01'
export const BETA_ADVANCED_TOOL_USE = 'advanced-tool-use-2025-11-20'
export const BETA_THINKING_BINDING_CONTROLS = 'thinking-binding-controls-2026-08-01'
export const BETA_EFFORT = 'effort-2025-11-24'
export const BETA_EXTENDED_CACHE_TTL = 'extended-cache-ttl-2025-04-11'
export const BETA_CACHE_DIAGNOSIS = 'cache-diagnosis-2026-04-07'
export const BETA_TOOL_PROVENANCE = 'tool-provenance-2026-10-26'
export const BETA_CONTEXT_MANAGEMENT = 'context-management-2025-06-27'
export const BETA_FALLBACK_CREDIT = 'fallback-credit-2026-06-01'
export const BETA_CONTEXT_1M = 'context-1m-2025-08-07'
export const BETA_THINKING_DISPLAY_UPDATES = 'thinking-display-updates-2026-08-18'
export const BETA_DANGEROUS_TOOL_USE = 'dangerous-tool-use-2026-09-03'
export const BETA_INLINE_TOOLS = 'inline-tools-2026-09-15'

export function withRequestProtocolBetas(tokens = []) {
  return Array.isArray(tokens) ? [...new Set(tokens.filter(Boolean))] : []
}

export const HAIKU_BETA_HEADER = ''
export const DEFAULT_BETA_HEADER = ''
export const API_KEY_BETAS = Object.freeze([])

export function fullClaudeCodeMimicryBetas() {
  return []
}

export function defaultOfficialBetaHeader() {
  return ''
}

export function joinBetas(tokens = []) {
  return Array.isArray(tokens) ? tokens.filter(Boolean).join(',') : ''
}

export function stripOauthBeta(header = '') {
  return String(header || '')
}

export function apiKeyBetaHeader(header = '') {
  return String(header || '')
}

export function setupTokenBetaHeader() {
  return ''
}

export function ensureMimicryBetas(header = '') {
  return String(header || '')
}

export function ensureOauthBeta(header = '') {
  return String(header || '')
}
