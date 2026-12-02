/** Keep existing allowlists usable after correcting dotted 5.1 / 5.5 ids. */
export function canonicalAllowedModelId(id: string) {
  return String(id)
    .trim()
    .replace(/^claude-sonnet-5(?:\.1|-1)(?=-|$)/i, 'claude-sonnet-5-1')
    .replace(/^claude-opus-5(?:\.5|-5)(?=-|$)/i, 'claude-opus-5-5')
}

/** Maps a model id (typed by the CLI, or stored in an allowlist) to its catalog id. */
export type ModelResolver = (id: string) => string

type PolicyShape = {
  aliases?: Record<string, string>
  models?: Record<string, { aliases?: string[] }>
}

/** `claude-sonnet-4-5-20250929` is a snapshot of `claude-sonnet-4-5`, not another model. */
const SNAPSHOT_SUFFIX = /-(?:\d{8}|latest)$/

function baseModelId(id: string) {
  return String(id || '')
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/, '')
}

function canonical(id: string) {
  return canonicalAllowedModelId(baseModelId(id)).toLowerCase()
}

const resolveCanonical: ModelResolver = (id) => canonical(id)

/**
 * Alias table from the model-policy payload the panel already reads. Mirrors the
 * server: a top-level alias wins, then the catalog's own id, then its aliases.
 */
export function buildModelResolver(policy?: PolicyShape): ModelResolver {
  const aliasTargets = new Map<string, string>()
  for (const [alias, id] of Object.entries(policy?.aliases || {})) {
    const key = canonical(alias)
    if (key) aliasTargets.set(key, canonical(id))
  }
  const follow = (id: string) => {
    let target = id
    // A short chain is all the catalog ever has; the bound stops a bad payload looping.
    for (let i = 0; i < 4; i++) {
      const next = aliasTargets.get(target)
      if (!next || next === target) break
      target = next
    }
    return target
  }
  const resolved = new Map<string, string>()
  for (const key of aliasTargets.keys()) resolved.set(key, follow(key))
  for (const [id, cfg] of Object.entries(policy?.models || {})) {
    const key = canonical(id)
    if (!key) continue
    if (!resolved.has(key)) resolved.set(key, follow(key))
    const target = resolved.get(key) as string
    for (const alias of cfg?.aliases || []) {
      const name = canonical(alias)
      if (name && !resolved.has(name)) resolved.set(name, target)
    }
  }
  return (id) => {
    const key = canonical(id)
    return resolved.get(key) || key
  }
}

function isSnapshotOf(model: string, base: string) {
  return (
    model.startsWith(`${base}-`) &&
    SNAPSHOT_SUFFIX.test(model.slice(base.length))
  )
}

/** Same model? Its alias or its dated snapshot — never a sibling release. */
export function matchesAllowedModel(
  modelId: string,
  entry: string,
  resolve: ModelResolver = resolveCanonical
) {
  const model = resolve(modelId)
  const allowed = resolve(entry)
  if (!model || !allowed) return false
  if (model === allowed) return true
  return isSnapshotOf(model, allowed) || isSnapshotOf(allowed, model)
}

/** A selection covers every listed model — i.e. it is the same as inheriting. */
export function listCoversModels(
  list: string[],
  itemIds: string[],
  resolve: ModelResolver = resolveCanonical
) {
  return (
    itemIds.length > 0 &&
    itemIds.every((id) =>
      list.some((entry) => matchesAllowedModel(id, entry, resolve))
    )
  )
}

export function toggleAllowedModel(
  current: string[],
  id: string,
  checked: boolean,
  resolve: ModelResolver = resolveCanonical
) {
  const stored = String(id || '').trim()
  const target = resolve(stored)
  const next = [
    ...new Set(
      current.map((entry) => String(entry || '').trim()).filter(Boolean)
    ),
  ]
  if (!stored) return next
  if (checked) {
    // A catalog alias already in the list names this model; don't store a twin.
    return next.some((entry) => matchesAllowedModel(entry, target, resolve))
      ? next
      : [...next, stored]
  }
  return next.filter((entry) => !matchesAllowedModel(entry, target, resolve))
}
