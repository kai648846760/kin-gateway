/**
 * Native connector identity helpers.
 *
 * Claude Code owns its prompt, headers and usage accounting inside the slot.
 * The control plane deliberately does not recognise, manufacture or rewrite a
 * Claude Code persona. The compatibility surface remains for old imports.
 */

export const DEFAULT_CLI_VERSION = 'native'
export const CRS_OFFICIAL_CLI_SYSTEM = ''
export const CRS_OFFICIAL_SYSTEM = ''
export const CRS_COMPACT_IDENTITY = ''
export const CRS_STANDING_CONSTRAINT = ''
export const CRS_EMPTY_IDENTITY_TEXT = ''
export const CRS_AGENT_PROMPT_MINIMAL = ''
export const CRS_AGENT_PROMPT_REQUIRED = ''
export const CRS_PARK_SANITIZE = ''
export const CRS_SYSTEM_INTRO = ''
export const CRS_SYSTEM_SECTION = ''
export const CRS_SYSTEM_DOING_TASKS = ''
export const CRS_SYSTEM_TONE = ''
export const CRS_SYSTEM_OUTPUT = ''
export const CRS_SYSTEM_EXPANSION = ''
export const CRS_REPORTING_OUTCOMES = ''
export const CRS_AGENT_EXPANSION = ''
export const CRS_OFFICIAL_AGENT_IDENTITY = ''
export const CRS_OFFICIAL_AGENT_PROMPT = ''
export const CRS_OFFICIAL_AGENT_PROMPT_303 = ''
export const CRS_OFFICIAL_CONTINUATION = ''
export const AGENT_EXPANSION_CACHE_CONTROL = null
export const DEFAULT_PERSONA_MODE = 'none'
export const DEFAULT_PERSONA_PARK = false
export const DEFAULT_PERSONA_PARK_STYLE = 'user'
export const DEFAULT_PERSONA_AGENT = 'default'
export const DEFAULT_CACHE_CONTROL_TTL = null
export const DEFAULT_PERSONA_EXPANSION = 'never'
export const PERSONA_MODES = Object.freeze(['none'])
export const PERSONA_PARK_STYLES = Object.freeze(['user', 'append', 'messages'])
export const PERSONA_AGENT_MODES = Object.freeze(['default'])
export const PERSONA_EXPANSION_MODES = Object.freeze(['never'])
export const CLAUDE_CODE_TOOL_NAMES = Object.freeze([])
export const PERSONA_STANDING_MAX = 0
export const FINGERPRINT_SALT = ''
export const SYSTEM_INSTRUCTIONS_PREFIX = ''
export const SYSTEM_INSTRUCTIONS_ACK = ''
export const OFFICIAL_CC_ENTRYPOINT_RE = /(?!)/
export const OFFICIAL_CC_IDENTITY_VARIANT_RE = /(?!)/
export const OFFICIAL_CC_CHILD_PROMPT_PREFIXES = Object.freeze([])
export const CLAUDE_CODE_SECURITY_MONITOR_PREFIX = ''
export const CLAUDE_CODE_SECURITY_MONITOR_MIN_LEN = 0
export const CLAUDE_CODE_SECURITY_MONITOR_MARKERS = Object.freeze([])

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'string' ? block : block?.type === 'text' ? String(block.text || '') : ''))
    .join('')
}

export function systemToText(system) {
  if (typeof system === 'string') return system
  if (!Array.isArray(system)) return ''
  return system.map((block) => (typeof block === 'string' ? block : String(block?.text || ''))).join('\n')
}

export function eachSystemText(system) {
  if (typeof system === 'string') return [system]
  if (!Array.isArray(system)) return []
  return system.map((block) => (typeof block === 'string' ? block : String(block?.text || '')))
}

export function extractFirstUserText(messages) {
  if (!Array.isArray(messages)) return ''
  const message = messages.find((entry) => entry?.role === 'user')
  return contentText(message?.content)
}

export function computeClaudeCodeFingerprint() {
  return ''
}

export function parseCliVersion(input) {
  return String(input || '').trim() || DEFAULT_CLI_VERSION
}

export function billingPromptId() {
  return ''
}

export function billingTurnSuffix() {
  return ''
}

export function billingIndexesFromMessages() {
  return null
}

export function stampBillingPromptId(body) {
  return body
}

export function stripSubagentBilling(body) {
  return body
}

export function buildBillingAttributionText() {
  return ''
}

export function ccEntrypointFromRouting() {
  return ''
}

export function ensureBillingAttribution(body) {
  return body
}

export function modelEnvExtra() {
  return ''
}

export function hasOfficialClaudeChildPrompt() {
  return false
}

export function findClaudeSecurityMonitorPrompt() {
  return ''
}

export function isOfficialClaudeSecurityMonitorPrompt() {
  return false
}

export function hasOfficialClaudeEntrypoint() {
  return false
}

export function hasOfficialClaudeIdentityVariant() {
  return false
}

export function hasOfficialClaudeLine() {
  return false
}

export function isKnownOfficialSystemText() {
  return false
}

export function hasEnvironmentSection() {
  return false
}

export function isLeakyClientFingerprint() {
  return false
}

export function stripLeakyClientText(text) {
  return text
}

export function callerSystemBlocksWithoutBilling(system) {
  return system
}

export function sanitizeUnofficialMessages(messages) {
  return messages
}

export function collapseRepeatedBudgetReminders(text) {
  return text
}

export function collapseSystemBudgetReminders(body) {
  return body
}

export function parkableSystemTexts(system) {
  return eachSystemText(system).filter(Boolean)
}

export function parkableSystemText(system) {
  return parkableSystemTexts(system).join('\n\n')
}

export function collectEnvSourceTexts() {
  return []
}

export function extractInboundEnvFacts() {
  return {}
}

export function extractInboundCwd() {
  return ''
}

export function mergeIdentityIntoBilling(system) {
  return system
}

export function officialAgentPromptIntro() {
  return ''
}

export function emptyIdentityBlock() {
  return { type: 'text', text: '' }
}

export function normalizePersonaAgent() {
  return DEFAULT_PERSONA_AGENT
}

export function personaAgentFromRouting() {
  return DEFAULT_PERSONA_AGENT
}

export function buildZeroAgentBlock() {
  return null
}

export function requiredTimezone() {
  return 'UTC'
}

export function configuredTimezone() {
  return 'UTC'
}

export function buildZeroBillingText() {
  return ''
}

export function personaTemplateVars() {
  return {}
}

export function personaPreviewVars({ timezone = 'UTC', model = '' } = {}) {
  return { timezone, model, cliVersion: DEFAULT_CLI_VERSION, system: '', messages: [] }
}

export function officialSystemEnvFromIdentity() {
  return ''
}

export function looksLikeAgentPrompt() {
  return false
}

export function extractCallerAgentPrompt() {
  return ''
}

export function refreshOfficialSystemEnvironment(body) {
  return body
}

export function inboundHasTools(body = {}) {
  return Array.isArray(body.tools) && body.tools.length > 0
}

export function normalizePersonaExpansion() {
  return 'never'
}

export function isOfficialLookingTool() {
  return false
}

export function inboundHasOfficialLookingTools() {
  return false
}

export function forcesCustomTool() {
  return false
}

export function personaExpansionFromRouting() {
  return 'never'
}

export function personaExpansionToolsFromRouting() {
  return []
}

export function personaExpansionFromRoutingFile() {
  return 'never'
}

export function shouldAttachSystemExpansion() {
  return false
}

export function standingConstraintFromRoutingFile() {
  return ''
}

export function sanitizeForwardedSystemPrompt(text) {
  return text
}

export function appendOfficialSystemPrompt(system) {
  return system
}

export function wrapMandatoryConstraint(inner) {
  return inner
}

export function wrapSystemReminder(inner) {
  return inner
}

export function unwrapSystemReminder(text) {
  return text
}

export function wrapLeftoverMidSystem(text) {
  return text
}

export function prependRawToFirstUserMessage(messages) {
  return messages
}

export function prependToFirstUserMessage(messages) {
  return messages
}

export function collectCallerSystemAppend(body) {
  return body?.system || ''
}

export function parkBillingAfterCacheBoundary(system) {
  return system
}

export function normalizePersonaMode() {
  return 'none'
}

export function personaModeFromRouting() {
  return 'none'
}

export function normalizePersonaPark() {
  return false
}

export function personaParkFromRouting() {
  return false
}

export function normalizePersonaParkStyle() {
  return 'user'
}

export function personaParkStyleFromHeaders() {
  return 'user'
}

export function personaOptionsFromRouting() {
  return { mode: 'none', park: false, parkStyle: 'user', agent: 'default' }
}

export function personaModeFromRoutingFile() {
  return 'none'
}

export function personaParkFromRoutingFile() {
  return false
}

export function personaOptionsFromRoutingFile() {
  return personaOptionsFromRouting()
}

export function overlayPresetFromCompat() {
  return 'off'
}

export function personaTemplateSettingsFromRouting() {
  return personaOptionsFromRouting()
}

export function personaTemplateSettingsFromRoutingFile() {
  return personaOptionsFromRouting()
}

export function overlayPresetForCall() {
  return 'off'
}

export function personaUsesTemplate() {
  return false
}

export function personaPresetFromHopMode() {
  return 'none'
}

export function personaHidesUsageFromRoutingFile() {
  return false
}

export function standingUsageFromRoutingFile() {
  return 0
}

export function isValidOfficialUserId() {
  return false
}

export function looksLikeOhMyPiSystem() {
  return false
}

export function thirdPartyClientPrompt() {
  return ''
}

export function looksLikeOfficialClaudeSystem() {
  return false
}

export function inboundHasOpenAIToolShape(body = {}) {
  const tools = Array.isArray(body.tools) ? body.tools : []
  return tools.some((tool) => tool?.type === 'function' || (tool?.function && !tool?.name))
}

export function isOfficialClaudeCodeTraffic() {
  return false
}

export function systemLooksLikeRelayedClaudeCode() {
  return false
}

export function isProxiedOfficialClaudeCode() {
  return false
}

export function detectProxiedOfficialCcFromRouting() {
  return false
}

export function detectProxiedOfficialCcFromRoutingFile() {
  return false
}

export function officialCcPassthroughFromRouting() {
  return false
}

export function officialFamilyBodyPassthrough() {
  return false
}

export function insertMidConversationSystem(messages) {
  return messages
}

export function applyCrsUnofficialPersona(body) {
  return body
}
