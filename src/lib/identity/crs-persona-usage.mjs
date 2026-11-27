/**
 * Legacy compatibility exports for the removed persona/usage rewrite layer.
 *
 * Usage is reported by the native Claude CLI running in the isolated slot.
 * The gateway never subtracts synthetic persona, billing, or tool tokens and
 * never rewrites provider usage before returning it to a caller.
 */

export const PERSONA_TOKEN_CHAR_DIVISOR = 3
export const SERVER_TOOL_INPUT_TOKENS = Object.freeze({})
export const ZERO_CLI_BILLING_INPUT_TOKENS = 0

export function estimateClaudeInputTokens() {
  return 0
}

export function officialPersonaText() {
  return ''
}

export function injectedOverlayText() {
  return ''
}

export function injectedTools() {
  return []
}

export function injectedToolsPayload() {
  return ''
}

export function injectedToolsHideTokens() {
  return 0
}

export function personaHideBreakdown() {
  return { official: 0, uncached: 0, overlay: 0, tools: 0, wipeCache: false }
}

export function personaHideInputTokens() {
  return 0
}

export function callerUsageBaseline(body) {
  return body && typeof body === 'object' ? body : { messages: [] }
}

export function personaHideForUnofficial() {
  return 0
}

export function zeroCliEnvText() {
  return ''
}

export function zeroCliLayoutHideTokens() {
  return 0
}

export function personaHideForCliZero() {
  return 0
}

export function hidePersonaUsage(usage) {
  return usage
}

export function hidePersonaUsageInEvent(event) {
  return event
}

export function hidePersonaUsageInSseLine(line) {
  return line
}

export function hidePersonaUsageOnMessage(body) {
  return body
}
