/** Panel pricing tab payload: effective prices, sources, overrides and catalog health. */
import { getPolicyCatalogIds } from '../protocol/model-policy.mjs'
import { getGptPolicyCatalogIds, listImageToolModels } from '../protocol/gpt-model-policy.mjs'
import { agyPublicId } from '../protocol/agy-model-policy.mjs'
import { readCatalogSync } from './catalog-monitor.mjs'
import {
  getModelsDevStatus,
  listPriceCatalog,
  listPriceOverrides,
  resolvePrice,
  setSupportedModelIds,
} from './price-catalog.mjs'

/**
 * Every model id the gateway serves: what a price sync keeps. agy models come
 * from the accounts (`agy models`), so their public ids ride along — a Gemini
 * variant priced in the catalog is otherwise invisible to the pricing tab.
 */
export function supportedModelIds({ agyIds = [] } = {}) {
  return [
    ...getPolicyCatalogIds(),
    ...getGptPolicyCatalogIds(),
    ...listImageToolModels().map((m) => m.id),
    ...agyIds.map((id) => agyPublicId(id)),
  ].filter((id) => id && id !== 'auto')
}

setSupportedModelIds(() => supportedModelIds())

function policyPrices(agyIds = []) {
  const out = {}
  for (const id of supportedModelIds({ agyIds })) {
    const hit = resolvePrice(id)
    out[id] = hit ? { id: hit.id, source: hit.source, effective: hit.price } : null
  }
  return out
}

export function buildPricing({ requestLog = null, agyIds = [] } = {}) {
  const policy = policyPrices(agyIds)
  const inPolicy = new Set([...Object.keys(policy), ...Object.values(policy).flatMap((row) => (row ? [row.id] : []))])
  let unpriced = []
  try {
    unpriced = requestLog?.repo?.unpricedModels?.() || []
  } catch {
    unpriced = []
  }
  return {
    // Only models the gateway serves: the full builtin/source tables would list
    // hundreds of models nobody can call here.
    models: listPriceCatalog()
      .map((entry) => ({ ...entry, in_policy: inPolicy.has(entry.id) }))
      .filter((entry) => entry.in_policy || entry.override),
    models_dev: getModelsDevStatus(),
    overrides: listPriceOverrides(),
    unpriced,
    policy,
    catalog_sync: readCatalogSync(),
  }
}
