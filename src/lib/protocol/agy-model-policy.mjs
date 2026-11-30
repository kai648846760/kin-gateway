/**
 * Antigravity (agy) model switches.
 *
 * An agy slot's model list belongs to the account: `agy models` inside the slot
 * is the source of truth, and it changes when the account changes. This store
 * therefore keeps only the admin's decisions about those ids — whether the
 * gateway lists a model in /v1/models — keyed by the model's public id. An id
 * the store has never seen is listed; disabling one hides it, as the GPT
 * policy does for gpt-*.
 */
import { SettingsRepo } from '../db/repos/settings-repo.mjs'

const SETTINGS_KEY = 'agy_model_policy'

/** Public id of an agy model: Gemini as is; agy's Claude / GPT-OSS models as agy/<id> (those names route elsewhere). */
export function agyPublicId(id) {
  const s = String(id || '').trim()
  if (!s) return ''
  return /^gemini-/i.test(s) ? s : /^agy\//i.test(s) ? s : `agy/${s}`
}

/** Which vendor's model an agy slot serves: the 系列 filter on the models page. */
export function agyModelFamily(publicId) {
  const s = String(publicId || '').toLowerCase()
  if (s.startsWith('gemini-')) return 'gemini'
  if (s.startsWith('agy/claude-')) return 'claude'
  if (s.startsWith('agy/gpt-') || s.startsWith('agy/o')) return 'gpt-oss'
  return 'other'
}

let policy = { version: 1, models: {} }
let loaded = false

function normalize(raw) {
  const models = {}
  for (const [rawId, row] of Object.entries(raw?.models && typeof raw.models === 'object' ? raw.models : {})) {
    const id = agyPublicId(rawId)
    if (!id) continue
    const cfg = row && typeof row === 'object' ? row : {}
    models[id] = {
      enabled: cfg.enabled !== false,
      ...(cfg.display_name ? { display_name: String(cfg.display_name) } : {}),
      ...(Number.isFinite(Number(cfg.sort)) ? { sort: Number(cfg.sort) } : {}),
    }
  }
  return { version: 1, models }
}

function persist() {
  try {
    new SettingsRepo().set(SETTINGS_KEY, policy)
  } catch (e) {
    console.warn('[agy-model-policy] persist failed', e?.message || e)
  }
}

export function loadAgyModelPolicy({ force = false } = {}) {
  if (loaded && !force) return policy
  try {
    const stored = new SettingsRepo().get(SETTINGS_KEY, null)
    policy = normalize(stored)
    policy.updated_at = stored?.updated_at || null
    policy.source = stored ? 'settings' : 'seed'
  } catch {
    policy = { version: 1, models: {}, source: 'seed' }
  }
  loaded = true
  return policy
}

export function getAgyModelPolicy() {
  if (!loaded) loadAgyModelPolicy()
  return policy
}

/**
 * Store the panel's decisions. Rows absent from the body keep their previous
 * switch: a model that is only offline right now (no signed-in slot lists it)
 * must not lose its setting.
 */
export function saveAgyModelPolicy(next) {
  if (!loaded) loadAgyModelPolicy()
  const merged = { models: { ...(policy.models || {}) } }
  const rows = next?.models && typeof next.models === 'object' ? next.models : {}
  for (const [rawId, row] of Object.entries(rows)) {
    const id = agyPublicId(rawId)
    if (!id || !row || typeof row !== 'object') continue
    const prev = merged.models[id] || {}
    merged.models[id] = {
      enabled: typeof row.enabled === 'boolean' ? row.enabled : prev.enabled !== false,
      ...(row.display_name ? { display_name: String(row.display_name) } : prev.display_name ? { display_name: prev.display_name } : {}),
      ...(Number.isFinite(Number(row.sort)) ? { sort: Number(row.sort) } : prev.sort != null ? { sort: prev.sort } : {}),
    }
  }
  policy = { version: 1, models: merged.models, updated_at: new Date().toISOString(), source: 'panel' }
  persist()
  return policy
}

/** Every switch back to its default: a model the account lists is public. */
export function resetAgyModelPolicy() {
  policy = { version: 1, models: {}, updated_at: new Date().toISOString(), source: 'seed' }
  loaded = true
  persist()
  return policy
}

/** Stored rows only — for ids that are not live right now (no signed-in agy slot). */
export function listAgyPolicyModels(ids = []) {
  if (!loaded) loadAgyModelPolicy()
  const stored = policy.models || {}
  if (!ids.length) {
    return Object.entries(stored).map(([id, cfg]) => ({ id, ...cfg, family: agyModelFamily(id) }))
  }
  const seen = new Set()
  const out = []
  for (const raw of ids) {
    const id = agyPublicId(raw)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, enabled: stored[id]?.enabled !== false, ...(stored[id]?.display_name ? { display_name: stored[id].display_name } : {}), family: agyModelFamily(id) })
  }
  return out
}

/** Whether the gateway lists this agy model. Unknown ids are public. */
export function isAgyModelEnabled(publicId) {
  if (!loaded) loadAgyModelPolicy()
  const id = agyPublicId(publicId)
  if (!id) return true
  return policy.models?.[id]?.enabled !== false
}

/**
 * The policy document the models page edits: every model the signed-in agy
 * slots list, with its stored switch and the name the account gave it. With no
 * signed-in slot it is the stored rows, so the page still shows past models.
 */
export function agyPolicyView(live = []) {
  if (!loaded) loadAgyModelPolicy()
  const stored = policy.models || {}
  const models = {}
  if (live.length) {
    live.forEach((row, index) => {
      const id = agyPublicId(row?.id)
      if (!id || models[id]) return
      models[id] = {
        enabled: stored[id]?.enabled !== false,
        display_name: String(row?.name || stored[id]?.display_name || id),
        family: agyModelFamily(id),
        sort: Number.isFinite(Number(stored[id]?.sort)) ? Number(stored[id].sort) : index,
      }
    })
  } else {
    for (const [id, cfg] of Object.entries(stored)) {
      models[id] = { ...cfg, family: agyModelFamily(id) }
    }
  }
  return { version: 1, updated_at: policy.updated_at || null, source: policy.source || 'seed', platform: 'agy', models }
}
