/**
 * Native Claude Code prompt compatibility surface.
 *
 * Prompt/persona templates used to be a second, closed-source Claude Code
 * implementation. The slot now starts the real `claude` executable, so the
 * CLI owns its system prompt, identity, billing markers and cache policy.
 *
 * These exports remain for older panel/config readers. They deliberately
 * resolve to the native connector and never render provider identity, billing
 * text or copied Claude Code prompt fixtures.
 */

export const PERSONA_PRESETS = Object.freeze(['native'])
export const DEFAULT_PERSONA_PRESET = 'native'
export const OFFICIAL_303_PRESET = 'native'
export const OVERLAY_PRESETS = Object.freeze(['off'])
export const DEFAULT_OVERLAY_PRESET = 'off'

export const PERSONA_TEMPLATE_META_KEYS = Object.freeze(['id', 'note', 'drop_if_empty', 'hide', 'role'])
export const PERSONA_TEMPLATE_BLOCK_MAX = 40_000
export const PERSONA_TEMPLATE_TOTAL_MAX = 200_000
export const PERSONA_TEMPLATE_BLOCKS_MAX = 24

/** No gateway-owned prompt variables remain; the native CLI supplies them. */
export const PERSONA_TEMPLATE_VARS = Object.freeze([])
export const OVERLAY_TEMPLATE_VARS = Object.freeze([])
export const DEFAULT_AGENT_STANDING = ''
export const AGENT_STANDING_MAX = 0
export const EMPTY_BLOCK_TEXT = '\u200b'

export const DEFAULT_PERSONA_TEMPLATES = Object.freeze({ native: Object.freeze([]) })
export const DEFAULT_OVERLAY_TEMPLATES = Object.freeze({})
export const PRESET_FLAG_FIELDS = Object.freeze([])

export function normalizePersonaPreset() {
  return DEFAULT_PERSONA_PRESET
}

export function templatePresetFor() {
  return DEFAULT_PERSONA_PRESET
}

/** Remove retired gateway prompt settings instead of carrying them forward. */
export function canonicalPersonaCompat(compat = {}) {
  if (!compat || typeof compat !== 'object' || Array.isArray(compat)) return compat
  const next = { ...compat }
  for (const key of [
    'persona_preset',
    'persona_inject',
    'persona_templates',
    'overlay_preset',
    'overlay_templates',
    'persona_block_presets',
    'persona_standing',
    'agent_standing',
    'persona_hides',
    'model_env_extra',
    'cc_entrypoint',
  ]) delete next[key]
  for (const key of PRESET_FLAG_FIELDS) delete next[key]
  return next
}

export function normalizeOverlayPreset() {
  return DEFAULT_OVERLAY_PRESET
}

export function personaPresetFromLegacyMode() {
  return DEFAULT_PERSONA_PRESET
}

export function agentStandingText() {
  return ''
}

export function presetFlagEnabled() {
  return false
}

export function selectedTemplateBlocks() {
  return []
}

export function agentStandingVar() {
  return ''
}

export function parsePersonaTemplateLines(text) {
  const blocks = []
  const errors = []
  for (const [index, raw] of String(text ?? '').split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith('//')) continue
    try {
      const parsed = JSON.parse(line)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ line: index + 1, message: '每行必须是一个 JSON 对象' })
      } else {
        blocks.push(parsed)
      }
    } catch (error) {
      errors.push({ line: index + 1, message: `不是合法 JSON：${error.message}` })
    }
  }
  return { blocks, errors }
}

export function stringifyPersonaTemplate(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && typeof block === 'object' && !Array.isArray(block))
    .map((block) => JSON.stringify(block))
    .join('\n')
}

export function extractTemplateVars() {
  return []
}

export function renderPersonaTemplate() {
  return []
}

export function renderOverlayTemplate() {
  return ''
}

export function templateHidesAnything() {
  return false
}

export function parsePersonaHides(value) {
  if (value === true || value === false) return value
  if (value == null || value === '') return null
  const raw = String(value).trim().toLowerCase()
  if (raw === 'true' || raw === '1' || raw === 'on') return true
  if (raw === 'false' || raw === '0' || raw === 'off') return false
  return null
}

export function migrateLegacyOfficialTemplate() {
  return []
}

export function resolvePersonaTemplate() {
  return []
}

export function resolveOverlayTemplate() {
  return []
}

/** Reject non-empty gateway templates; native CLI must be the only owner. */
export function validatePersonaTemplate(blocks) {
  if (blocks == null) return []
  if (!Array.isArray(blocks)) return ['模板必须是数组']
  return blocks.length ? ['gateway persona templates are disabled; native Claude Code owns the prompt'] : []
}
