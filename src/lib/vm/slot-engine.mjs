/**
 * Slot data-plane engine + native Claude Code connector.
 *
 * Every Claude slot resolves to the native `claude` executable. `kin-worker`
 * remains only as the open connector/control socket and OAuth helper. Prompt
 * and persona presets are intentionally unsupported: the native CLI owns the
 * complete system prompt and transport identity.
 */
import { isCodexVm, slotAgent } from './vm-kind.mjs'

export const INFERENCE_ENGINES = Object.freeze(['open'])
export const SLOT_PERSONA_PRESETS = Object.freeze(['native'])
export const KERNEL_DATAPLANES = Object.freeze(['open'])
export const CONTAINER_CLI_NODE_BIN = '/usr/local/bin/claude'
export const CONTAINER_CC_NODE_BIN = '/usr/local/bin/claude'
// Image copies under /opt/kin stay for old containers. New commands and the
// CLI path use the slot-bin mount, so a kernel pull updates bytes without a
// new image. The wrapper is replaced by rename, never unlinked first.
export const REMOTE_KIN_DIR = '/opt/kin'
export const REMOTE_LIVE_DIR = '/opt/kin-live'
export const REMOTE_KERNEL_ENTRY = `${REMOTE_LIVE_DIR}/kin-worker`
export const REMOTE_CLI_NODE_BIN = `${REMOTE_LIVE_DIR}/claude`
export const REMOTE_CC_NODE_BIN = `${REMOTE_LIVE_DIR}/claude`

export const KERNEL_NATIVE_SLOT_COUNT = 20
export const SESSION_SLOT_MIN = 1
export const SESSION_SLOT_MAX = KERNEL_NATIVE_SLOT_COUNT
export const SESSION_IDLE_TTL_MIN = 1
export const SESSION_IDLE_TTL_MAX = 86400
export const SESSION_IDLE_TTL_DEFAULT = 600

export function normalizeSessionIdleTtlSeconds(value, fallback = SESSION_IDLE_TTL_DEFAULT) {
  const fallbackValue = Number(fallback)
  const safeFallback =
    Number.isInteger(fallbackValue) && fallbackValue >= SESSION_IDLE_TTL_MIN && fallbackValue <= SESSION_IDLE_TTL_MAX
      ? fallbackValue
      : SESSION_IDLE_TTL_DEFAULT
  if (value == null || value === '') return safeFallback
  const n = value
  if (typeof n !== 'number' || !Number.isInteger(n) || n < SESSION_IDLE_TTL_MIN || n > SESSION_IDLE_TTL_MAX)
    return safeFallback
  return n
}

export function normalizeSessionSlots(value, fallback = SESSION_SLOT_MAX) {
  const fallbackValue = Number(fallback)
  const safeFallback =
    Number.isFinite(fallbackValue) && fallbackValue >= SESSION_SLOT_MIN && fallbackValue <= SESSION_SLOT_MAX
      ? Math.round(fallbackValue)
      : SESSION_SLOT_MAX
  if (value == null || value === '') return safeFallback
  const n = Number(value)
  if (!Number.isFinite(n)) return safeFallback
  return Math.min(SESSION_SLOT_MAX, Math.max(SESSION_SLOT_MIN, Math.round(n)))
}

export function resolveSessionSlots(vm, routing = {}) {
  return normalizeSessionSlots(vm?.policy?.sessionSlots ?? vm?.session_slots, routing?.inference?.session_slots)
}

export function normalizeInferenceEngine(value, { inherit = false } = {}) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!raw) return inherit ? '' : 'open'
  if (['open', 'open-source', 'messages', 'anthropic-messages'].includes(raw)) return 'open'
  return inherit ? '' : 'open'
}

/**
 * How the slot's Claude Code runs: 'print' = `claude -p` stream-json (the
 * original driver), 'interactive' = Claude Code's interactive mode in a
 * terminal of the worker's own (`kin-worker claude-tui`, a ported design),
 * which Anthropic counts as the CLI's own entrypoint. Both run on the same Go
 * worker; the mode goes with each request, so switching restarts nothing.
 */
export const CLI_MODES = ['print', 'interactive']

export function normalizeCliMode(value, { inherit = false } = {}) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('_', '-')
  // 面板标签：TUI = 交互模式，CLI = -p 模式；别名跟标签一致。TUI 是默认。
  if (['interactive', 'tui', 'terminal'].includes(raw)) return 'interactive'
  if (['print', 'cli', 'p', '-p', 'sdk', 'sdk-cli', 'stream-json'].includes(raw)) return 'print'
  return inherit ? '' : 'interactive'
}

export function resolveCliMode(vm, routing = {}) {
  // Codex / agy slots always run their CLI's interactive mode (kin-worker agent-tui)
  if (slotAgent(vm)) return 'interactive'
  if (isCodexVm(vm)) return null
  return normalizeCliMode(vm?.cli_mode, { inherit: true }) || normalizeCliMode(routing?.inference?.cli_mode)
}

export function parseCliModePatch(value) {
  if (value == null) return { ok: true, value: '' }
  const raw = String(value).trim().toLowerCase()
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default') return { ok: true, value: '' }
  const mode = normalizeCliMode(raw, { inherit: true })
  if (!mode) return { ok: false, error: 'cli_mode must be print, interactive or empty' }
  return { ok: true, value: mode }
}

export function normalizeSlotPersonaPreset(value, { inherit = false } = {}) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default') {
    return inherit ? '' : null
  }
  if (raw === 'native' || raw === 'native-cli' || raw === 'native_connector') return 'native'
  return inherit ? '' : null
}

function optionalBool(value, fallback) {
  if (value == null || value === '') return fallback
  return value === true
}

function optionalTtlMs(value, fallback = 2000) {
  if (value == null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return fallback
  return n
}

/** Effort levels a family's default may be set to ('' = the CLI's own default). */
export const AGENT_EFFORTS = Object.freeze({
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
})

/**
 * How a Codex / Antigravity slot answers (the first is the default; names on
 * the panel: TUI 模式 / CLI 模式 / API 模式):
 * - `tui`: the vendor CLI's interactive screen in the slot (kin-worker
 *   agent-tui), with the caller's tools over MCP and images. Default for all.
 * - Codex `api`: the Codex Responses API with the slot CLI's own sign-in, the
 *   way the Codex CLI calls it.
 * - Antigravity `print`: agy's own print mode (`agy -p`, stream-json). Every
 *   Antigravity request is made by agy itself: calling Google's API with agy's
 *   sign-in from another client gets accounts banned.
 */
export const AGENT_DRIVERS = Object.freeze({ codex: ['tui', 'api'], agy: ['tui', 'print'] })

export function normalizeAgentDriver(value, agent = 'codex') {
  const choices = AGENT_DRIVERS[agent] || AGENT_DRIVERS.codex
  const v = String(value || '').trim().toLowerCase()
  return choices.includes(v) ? v : choices[0]
}

/** Codex / Antigravity (agy) slot settings: { codex: { driver, default_effort }, agy: { … } }. */
export function normalizeAgentInference(raw = {}) {
  const out = {}
  for (const agent of Object.keys(AGENT_EFFORTS)) {
    const effort = String(raw?.[agent]?.default_effort || '').trim().toLowerCase()
    out[agent] = {
      driver: normalizeAgentDriver(raw?.[agent]?.driver, agent),
      default_effort: AGENT_EFFORTS[agent].includes(effort) ? effort : '',
    }
  }
  return out
}

/** The driver a family's requests use now (routing.inference.agents.<agent>.driver). */
export function agentDriver(routing, agent) {
  return normalizeAgentDriver(routing?.inference?.agents?.[agent]?.driver, agent)
}

export function normalizeInferenceConfig(raw = {}) {
  return {
    engine: normalizeInferenceEngine(raw.engine),
    fallback_to_go: false,
    strict: raw.strict === true,
    eager_start: optionalBool(raw.eager_start, true),
    health_ttl_ms: optionalTtlMs(raw.health_ttl_ms, 2000),
    // Consumed by rustHealthTimeoutMs (gateway dial budget); without this entry
    // the key is stripped on save and can never be configured from the panel.
    health_timeout_ms: optionalTtlMs(raw.health_timeout_ms, 800),
    // Consumed by rustDownReprobeMs (kernel-router.mjs); 0 turns the local-slot
    // re-probe off, so 0 must survive normalisation like any other value.
    kernel_down_reprobe_ms: Math.min(10_000, Math.round(optionalTtlMs(raw.kernel_down_reprobe_ms, 2500))),
    tcp_nodelay: optionalBool(raw.tcp_nodelay, true),
    session_slots: normalizeSessionSlots(raw.session_slots),
    prewarm_enabled: raw.prewarm_enabled === true,
    session_idle_ttl_seconds: normalizeSessionIdleTtlSeconds(raw.session_idle_ttl_seconds),
    dataplane: normalizeKernelDataplane(raw.dataplane),
    cli_mode: normalizeCliMode(raw.cli_mode),
    agents: normalizeAgentInference(raw.agents),
  }
}

export function resolveInferenceEngine(vm, routing = {}) {
  if (isCodexVm(vm)) return null
  const fromVm = normalizeInferenceEngine(vm?.inference_engine, { inherit: true })
  if (fromVm) return fromVm
  return normalizeInferenceEngine(routing?.inference?.engine)
}

export function normalizeKernelDataplane(value, { inherit = false } = {}) {
  const raw = String(value ?? '')
    .trim()
    .toLowerCase()
    .replaceAll('_', '-')
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default' || raw === 'auto') {
    return inherit ? '' : 'open'
  }
  if (['open', 'open-source', 'messages', 'anthropic-messages'].includes(raw)) return 'open'
  return inherit ? '' : 'open'
}

export function resolveKernelDataplane(vm, routing = {}) {
  if (isCodexVm(vm)) return null
  const fromVm = normalizeKernelDataplane(vm?.dataplane, { inherit: true })
  if (fromVm) return fromVm
  return normalizeKernelDataplane(routing?.inference?.dataplane)
}

/** Resolve the official CLI that serves inference; native OAuth is independent. */
export function resolveSlotClaude(vm, routing = {}, host = {}) {
  return { bin: host.bins?.claude || CONTAINER_CLI_NODE_BIN, native: true, open_source: false }
}

export function parseKernelDataplanePatch(value) {
  if (value == null || value === '') return { ok: true, value: '' }
  const raw = String(value).trim().toLowerCase()
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default') return { ok: true, value: '' }
  if (raw !== 'open' && raw !== 'open-source' && raw !== 'messages' && raw !== 'anthropic-messages') {
    return { ok: false, error: 'dataplane must be open' }
  }
  return { ok: true, value: 'open' }
}

export function resolveSlotPersonaPreset(vm, routing = {}) {
  if (isCodexVm(vm)) return null
  // Keep the field observable for old panel clients, but it can no longer
  // select a gateway-owned prompt implementation.
  void routing
  return 'native'
}

export function personaModeFromPreset(preset) {
  void preset
  return null
}

/** Native CLI owns system layout; no gateway persona mode is selected. */
export function resolveCliSystemLayout(vm, routing = {}) {
  void vm
  void routing
  return 'native'
}

/** Explicit hop mode when the VM overrides global protocol. Null = inherit. */
export function slotPersonaModeOverride(vm) {
  return personaModeFromPreset(normalizeSlotPersonaPreset(vm?.persona_preset, { inherit: true }))
}

export function parseInferenceEnginePatch(value) {
  if (value == null) return { ok: true, value: '' }
  const raw = String(value).trim().toLowerCase()
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default') {
    return { ok: true, value: '' }
  }
  if (['open', 'open-source', 'messages', 'anthropic-messages'].includes(raw)) {
    return { ok: true, value: 'open' }
  }
  return { ok: false, error: 'inference_engine must be open or empty' }
}

export function parseSlotPersonaPresetPatch(value) {
  if (value == null) return { ok: true, value: '' }
  const raw = String(value).trim().toLowerCase()
  if (!raw || raw === 'inherit' || raw === 'global' || raw === 'default') {
    return { ok: true, value: '' }
  }
  const preset = normalizeSlotPersonaPreset(raw)
  if (preset === 'native') return { ok: true, value: preset }
  return { ok: false, error: 'persona_preset is disabled; native Claude Code owns the prompt' }
}

export function parseSlotEnginePolicyPatch(body = {}) {
  const hasEngine = Object.prototype.hasOwnProperty.call(body, 'inference_engine')
  const hasPersona = Object.prototype.hasOwnProperty.call(body, 'persona_preset')
  const hasDataplane = Object.prototype.hasOwnProperty.call(body, 'dataplane')
  const hasCliMode = Object.prototype.hasOwnProperty.call(body, 'cli_mode')
  if (!hasEngine && !hasPersona && !hasDataplane && !hasCliMode) {
    return { ok: false, error: 'inference_engine, persona_preset, dataplane or cli_mode required' }
  }
  const patch = {}
  if (hasEngine) {
    const parsed = parseInferenceEnginePatch(body.inference_engine)
    if (!parsed.ok) return parsed
    patch.inference_engine = parsed.value
  }
  if (hasPersona) {
    const parsed = parseSlotPersonaPresetPatch(body.persona_preset)
    if (!parsed.ok) return parsed
    patch.persona_preset = parsed.value
  }
  if (hasDataplane) {
    const parsed = parseKernelDataplanePatch(body.dataplane)
    if (!parsed.ok) return parsed
    patch.dataplane = parsed.value
  }
  if (hasCliMode) {
    const parsed = parseCliModePatch(body.cli_mode)
    if (!parsed.ok) return parsed
    patch.cli_mode = parsed.value
  }
  return { ok: true, patch }
}

export function parseSlotPolicyTargets(body = {}) {
  if (body.all === true) return { ok: true, all: true, ids: [] }
  if (!Array.isArray(body.ids)) {
    return { ok: false, error: 'ids or all required' }
  }
  const ids = [...new Set(body.ids.map((id) => String(id || '').trim()).filter(Boolean))]
  if (!ids.length) return { ok: false, error: 'ids required' }
  return { ok: true, all: false, ids }
}

export function validateInferenceRoutingPatch(body = {}) {
  if (!body || typeof body !== 'object' || body.inference == null) return []
  if (typeof body.inference !== 'object' || Array.isArray(body.inference)) {
    return ['inference 必须是对象']
  }
  const errors = []
  if (Object.prototype.hasOwnProperty.call(body.inference, 'engine')) {
    const parsed = parseInferenceEnginePatch(body.inference.engine)
    if (!parsed.ok) errors.push(parsed.error)
    else if (!parsed.value) errors.push('inference.engine 必须是 open')
  }
  if (
    Object.prototype.hasOwnProperty.call(body.inference, 'fallback_to_go') &&
    typeof body.inference.fallback_to_go !== 'boolean'
  ) {
    errors.push('inference.fallback_to_go 必须是布尔值')
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'strict') && typeof body.inference.strict !== 'boolean') {
    errors.push('inference.strict 必须是布尔值')
  }
  if (
    Object.prototype.hasOwnProperty.call(body.inference, 'eager_start') &&
    typeof body.inference.eager_start !== 'boolean'
  ) {
    errors.push('inference.eager_start 必须是布尔值')
  }
  if (
    Object.prototype.hasOwnProperty.call(body.inference, 'tcp_nodelay') &&
    typeof body.inference.tcp_nodelay !== 'boolean'
  ) {
    errors.push('inference.tcp_nodelay 必须是布尔值')
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'session_slots')) {
    const n = Number(body.inference.session_slots)
    if (!Number.isInteger(n) || n < SESSION_SLOT_MIN || n > SESSION_SLOT_MAX) {
      errors.push(`inference.session_slots 必须是 ${SESSION_SLOT_MIN}–${SESSION_SLOT_MAX} 的整数`)
    }
  }
  if (Object.hasOwn(body.inference, 'agents')) {
    const agents = body.inference.agents
    if (!agents || typeof agents !== 'object' || Array.isArray(agents)) {
      errors.push('inference.agents 必须是对象')
    } else {
      for (const [agent, value] of Object.entries(agents)) {
        if (!AGENT_EFFORTS[agent]) {
          errors.push(`inference.agents.${agent} 不是已知的槽位类型（codex / agy）`)
          continue
        }
        const driver = value?.driver
        if (driver != null && driver !== '' && !AGENT_DRIVERS[agent].includes(String(driver))) {
          errors.push(`inference.agents.${agent}.driver 必须是 ${AGENT_DRIVERS[agent].join(' / ')}`)
        }
        const effort = value?.default_effort
        if (effort != null && effort !== '' && !AGENT_EFFORTS[agent].includes(String(effort))) {
          errors.push(`inference.agents.${agent}.default_effort 必须是 ${AGENT_EFFORTS[agent].join(' / ')} 或空`)
        }
      }
    }
  }
  if (Object.hasOwn(body.inference, 'prewarm_enabled') && typeof body.inference.prewarm_enabled !== 'boolean') {
    errors.push('inference.prewarm_enabled 必须是布尔值')
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'session_idle_ttl_seconds')) {
    const n = body.inference.session_idle_ttl_seconds
    if (typeof n !== 'number' || !Number.isInteger(n) || n < SESSION_IDLE_TTL_MIN || n > SESSION_IDLE_TTL_MAX) {
      errors.push(`inference.session_idle_ttl_seconds 必须是 ${SESSION_IDLE_TTL_MIN}–${SESSION_IDLE_TTL_MAX} 的整数`)
    }
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'health_ttl_ms')) {
    const n = Number(body.inference.health_ttl_ms)
    if (!Number.isFinite(n) || n < 0) errors.push('inference.health_ttl_ms 必须是 >= 0 的数字')
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'dataplane')) {
    const parsed = parseKernelDataplanePatch(body.inference.dataplane)
    if (!parsed.ok) errors.push(parsed.error)
    else if (!parsed.value) errors.push('inference.dataplane 必须是 open')
  }
  if (Object.prototype.hasOwnProperty.call(body.inference, 'cli_mode')) {
    const parsed = parseCliModePatch(body.inference.cli_mode)
    if (!parsed.ok || !parsed.value) errors.push('inference.cli_mode 必须是 print 或 interactive')
  }
  return errors
}
