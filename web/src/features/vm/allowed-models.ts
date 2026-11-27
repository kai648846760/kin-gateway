/** Keep existing allowlists usable after correcting dotted 5.1 / 5.5 ids. */
export function canonicalAllowedModelId(id: string) {
  return String(id)
    .trim()
    .replace(/^claude-sonnet-5(?:\.1|-1)(?=-|$)/i, 'claude-sonnet-5-1')
    .replace(/^claude-opus-5(?:\.5|-5)(?=-|$)/i, 'claude-opus-5-5')
}

/** Match dated aliases without treating a point release as its parent model. */
export function matchesAllowedModel(modelId: string, entry: string) {
  const model = canonicalAllowedModelId(modelId).toLowerCase()
  const allowed = canonicalAllowedModelId(entry).toLowerCase()
  if (model === allowed) return true
  const opus55 = /^claude-opus-5-5(?:-|$)/
  if (opus55.test(model) !== opus55.test(allowed)) return false
  return model.startsWith(`${allowed}-`) || allowed.startsWith(`${model}-`)
}

export function toggleAllowedModel(
  current: string[],
  id: string,
  checked: boolean
) {
  const target = canonicalAllowedModelId(id)
  const next = [...new Set(current.map(canonicalAllowedModelId))]
  if (checked) return next.includes(target) ? next : [...next, target]
  return next.filter((entry) => entry.toLowerCase() !== target.toLowerCase())
}
