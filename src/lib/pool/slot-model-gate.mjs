import { getModelEntry, getPolicyCatalogIds, resolvePolicyModelId } from '../protocol/model-policy.mjs'
import { getGptPolicyCatalogIds, listImageToolModels, resolveGptFastAlias } from '../protocol/gpt-model-policy.mjs'
import { isCodexCatalogModel } from '../protocol/models.mjs'
import { isCodexVm } from '../vm/vm-kind.mjs'

export function normalizeAllowedModels(raw) {
  if (raw == null) return null
  if (!Array.isArray(raw)) return null
  const ids = [...new Set(raw.map((item) => String(item || '').trim()).filter(Boolean))]
  return ids.length ? ids : null
}

/** A snapshot suffix names the same model: claude-sonnet-4-5-20250929, claude-3-5-haiku-latest. */
const SNAPSHOT_SUFFIX = /-(?:\d{8}|latest)$/

/** `model` is a dated snapshot of `base`, not a different model generation. */
function isSnapshotOf(model, base) {
  return model.startsWith(`${base}-`) && SNAPSHOT_SUFFIX.test(model.slice(base.length))
}

/**
 * Every id that names the same model as `raw`: the id itself, the catalog id it
 * resolves to, and the catalog's aliases for it. Two models are the same exactly
 * when one of these keys meets one of the other's — `claude-sonnet-5` and
 * `claude-sonnet-5-5` never do, however much one's text begins the other's.
 */
function modelKeys(model) {
  const raw = String(model || '').trim().toLowerCase()
  if (!raw) return []
  const keys = new Set([raw])
  const add = (value) => {
    const key = String(value || '').trim().toLowerCase()
    if (key) keys.add(key)
  }
  const resolved = resolvePolicyModelId(raw) || raw
  add(resolved)
  const entry = getModelEntry(raw)
  add(entry?.id)
  for (const alias of entry?.aliases || []) add(alias)
  // gpt-5.5-fast is gpt-5.5 at the priority tier, not a separate model.
  const fast = resolveGptFastAlias(raw)
  if (fast?.kind === 'fast') add(fast.base)
  else if (fast?.kind === 'actual') add(fast.model)
  else if (raw.endsWith('-fast')) {
    const base = raw.slice(0, -'-fast'.length)
    if (base && getGptPolicyCatalogIds().some((id) => String(id).toLowerCase() === base)) add(base)
  }
  return [...keys]
}

function keysIntersect(left, right) {
  for (const a of left) {
    for (const b of right) {
      if (a === b) return true
      if (isSnapshotOf(a, b) || isSnapshotOf(b, a)) return true
    }
  }
  return false
}

export function modelMatchesAllowlist(model, allowed) {
  const list = normalizeAllowedModels(allowed)
  if (!list) return true
  const requestKeys = modelKeys(model)
  if (!requestKeys.length) return false
  for (const item of list) {
    if (keysIntersect(requestKeys, modelKeys(item))) return true
  }
  return false
}

export function parseAllowedModelsPatch(raw, opts = {}) {
  if (raw == null) return { ok: true, value: null }
  if (!Array.isArray(raw)) return { ok: false, error: 'allowed_models must be an array' }
  // Codex / Antigravity on their own CLI: the slot account's own model list decides
  if (Array.isArray(opts.agentModels)) {
    const own = new Set(opts.agentModels.map((id) => String(id).toLowerCase()))
    const ids = []
    for (const item of raw) {
      const value = String(item || '').trim()
      if (!value) continue
      if (own.size && !own.has(value.toLowerCase())) return { ok: false, error: `unknown model: ${value}` }
      ids.push(value)
    }
    return { ok: true, value: normalizeAllowedModels(ids) }
  }
  const gpt = opts.platform === 'openai' || opts.platform === 'gpt' || opts.platform === 'codex' || isCodexVm(opts.vm)
  const catalog = new Set(
    (gpt
      ? [
          ...getGptPolicyCatalogIds({ enabledOnly: false }),
          ...listImageToolModels().flatMap((model) => [model.id, ...(model.snapshots || [])]),
        ]
      : getPolicyCatalogIds({ enabledOnly: false })
    ).map((id) => id.toLowerCase()),
  )
  const ids = []
  for (const item of raw) {
    const value = String(item || '').trim()
    if (!value) continue
    if (gpt) {
      const known = catalog.has(value.toLowerCase())
      if (!known) return { ok: false, error: `unknown model: ${value}` }
      ids.push(value)
      continue
    }
    const resolved = resolvePolicyModelId(value) || value
    const entry = getModelEntry(value)
    const known =
      catalog.has(resolved.toLowerCase()) ||
      catalog.has(value.toLowerCase()) ||
      catalog.has(String(entry?.id || '').toLowerCase()) ||
      (entry?.aliases || []).some((alias) => String(alias).toLowerCase() === value.toLowerCase())
    if (!known) return { ok: false, error: `unknown model: ${value}` }
    ids.push(entry?.id || resolved)
  }
  return { ok: true, value: normalizeAllowedModels(ids) }
}

function quotaView(vm, account) {
  const unified = account?.unified && typeof account.unified === 'object' ? account.unified : {}
  return {
    model_denied_until: unified.model_denied_until || {},
  }
}

/** Compatibility helper retained for callers that only need an open slot. */
export function resolveSlotTier(_vm, _account = null) {
  return 'open'
}

export function slotAllowsModel({ vm, account = null, model } = {}) {
  const requestedModel = String(model || '').trim()
  const fast = resolveGptFastAlias(requestedModel)
  if (fast.kind === 'unavailable') return { ok: false, reason: 'model_fast_unavailable' }
  const modelKey = fast.kind === 'fast' ? fast.base : requestedModel
  if (!modelKey) return { ok: true }
  if (isCodexVm(vm)) {
    if (!isCodexCatalogModel(modelKey)) return { ok: false, reason: 'codex_model_required' }
  } else if (isCodexCatalogModel(modelKey)) {
    return { ok: false, reason: 'claude_model_required' }
  }
  const canonical = resolvePolicyModelId(modelKey) || modelKey
  const deniedUntil = Number(quotaView(vm, account).model_denied_until?.[canonical]) || 0
  if (deniedUntil > Date.now()) return { ok: false, reason: 'model_not_supported' }
  // Raw VM records keep it under policy; panel/worker summaries lift it to the top.
  const allowed = normalizeAllowedModels(vm?.allowed_models ?? vm?.policy?.allowed_models)
  if (allowed && !modelMatchesAllowlist(modelKey, allowed)) {
    return { ok: false, reason: 'model_not_allowed' }
  }
  // The account's own catalog (recorded by catalog sync): a model it cannot use
  // (e.g. Fable on a Team Standard seat without extra usage) is not routed there.
  // No record yet → no restriction.
  const supported = !isCodexVm(vm) && Array.isArray(vm?.account_models) && vm.account_models.length ? vm.account_models : null
  if (supported && canonical !== 'auto' && !modelMatchesAllowlist(modelKey, supported)) {
    return { ok: false, reason: 'model_not_supported' }
  }
  return { ok: true }
}
