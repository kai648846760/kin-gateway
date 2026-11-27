/** Native Claude Code owns transport headers inside each slot. */
import { isOfficialClaudeUa, isUnofficialClaudeEntrypointUa, CLAUDE_CLI_UA_RE } from './official-claude-ua.mjs'

export { isOfficialClaudeUa, isUnofficialClaudeEntrypointUa, CLAUDE_CLI_UA_RE }

export function stripBetaTokens(header) {
  return header
}

export function shouldStripContext1m() {
  return false
}

export function extractClaudeCodeHeaders() {
  return {}
}

export function protocolHeadersOnly() {
  return {}
}

export function stripDeviceHeaders(headers = {}) {
  return headers && typeof headers === 'object' ? { ...headers } : {}
}

export function acceptLanguageFromLocale() {
  return ''
}

export function storeAccountHeaders() {
  return { stored: false, wrote: false }
}

export function loadStoredHeaders() {
  return null
}

export function resolveVmCharacteristicHeaders() {
  return {}
}

export function resolveCrsHeaders() {
  return {}
}
