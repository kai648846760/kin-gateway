import test from 'node:test'
import assert from 'node:assert/strict'
import {
  getModelsDevStatus,
  getPriceSyncSource,
  parseBasellmExpr,
  resolvePrice,
  setPriceCatalogTestHooks,
  setPriceSyncSource,
  setSupportedModelIds,
  syncPrices,
} from '../../src/lib/admin/price-catalog.mjs'

function memorySettings() {
  const store = {}
  return {
    get: (key, fallback = null) => (Object.hasOwn(store, key) ? store[key] : fallback),
    set: (key, value) => {
      store[key] = value
      return value
    },
  }
}
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } })

// Shapes taken from the live files (2026-11-27).
const BASELLM = {
  success: true,
  data: {
    billing_mode: { 'claude-opus-5-5': 'tiered_expr', 'claude-haiku-5-5': 'tiered_expr', 'qwen-flash': 'tiered_expr', 'deepseek-flash': 'tiered_expr' },
    billing_expr: {
      'claude-opus-5-5': 'tier("standard", p * 3.5 + cr * 0.2 + cc * 5 + cc1h * 8 + c * 20)',
      'claude-haiku-5-5':
        'len <= 100000 ? tier("0_100k", p * 0.1 + cr * 0.01 + cc * 0.125 + cc1h * 0.2 + c * 0.5) : tier("100k_plus", p * 0.5 + cr * 0.05 + cc * 0.625 + cc1h * 1 + c * 2.5)',
      'claude-opus-4-1': 'tier("standard", p * 15 + cr * 1.5 + cc * 18.75 + cc1h * 30 + c * 75)',
      'qwen-flash': 'tier("standard", p * 0.05 + c * 0.4)',
      'deepseek-flash': 'weekday("UTC") >= 1 ? tier("peak", p * 0.3 + c * 1.2) : tier("off_peak", p * 0.15 + c * 0.6)',
    },
  },
}
const MODELS_DEV = {
  anthropic: { id: 'anthropic', models: { 'claude-opus-5-5': { name: 'Claude Opus 5.5', cost: { input: 4.5, output: 20, cache_read: 0.2, cache_write: 5 } } } },
  openai: { id: 'openai', models: {} },
}

test.beforeEach(() => {
  setPriceCatalogTestHooks({ settings: memorySettings(), backgroundRefresh: false })
  setSupportedModelIds(() => ['claude-opus-5-5', 'claude-haiku-5-5'])
})
test.afterEach(() => {
  setPriceCatalogTestHooks(null)
  setSupportedModelIds(null)
})

test('basellm expressions: plain tier, context ladder, and skipped time-of-day prices', () => {
  assert.deepEqual(parseBasellmExpr('tier("standard", p * 4 + cr * 0.2 + cc * 5 + cc1h * 8 + c * 20)'), {
    input: 4,
    output: 20,
    cache_read: 0.2,
    cache_5m: 5,
    cache_1h: 8,
  })
  const haiku = parseBasellmExpr(BASELLM.data.billing_expr['claude-haiku-5-5'])
  assert.equal(haiku.input, 0.1)
  assert.deepEqual(haiku.tiers, [{ above: 100000, input: 0.5, output: 2.5, cache_read: 0.05, cache_5m: 0.625, cache_1h: 1 }])
  assert.equal(parseBasellmExpr(BASELLM.data.billing_expr['deepseek-flash']), null)
  assert.equal(parseBasellmExpr('tier("image", fixed(0.0035)) * image_count'), null)
})

test('the default source is basellm and a sync keeps only supported models', async () => {
  assert.equal(getPriceSyncSource(), 'basellm')
  let asked = null
  const status = await syncPrices({
    fetchImpl: async (url) => {
      asked = url
      return json(BASELLM)
    },
  })
  assert.match(asked, /basellm\.github\.io\/llm-metadata\/api\/newapi\/ratio_config-v1-base\.json$/)
  assert.equal(status.status, 'ok')
  assert.equal(status.source, 'basellm')
  assert.equal(status.models, 2, 'opus-5-5 and haiku-5-5 only')
  assert.ok(status.skipped >= 1, 'unsupported models are counted, not kept')
  const opus = resolvePrice('claude-opus-5-5')
  assert.equal(opus.source, 'basellm')
  assert.equal(opus.price.input, 3.5)
  assert.equal(resolvePrice('claude-opus-4-1').source, 'builtin', 'not supported: not synced, builtin still prices it')
})

test('switching to models.dev syncs from it; an unknown source is refused', async () => {
  assert.equal(setPriceSyncSource('nope').ok, false)
  assert.equal(setPriceSyncSource('models.dev').ok, true)
  assert.equal(getModelsDevStatus().selected, 'models.dev')
  let asked = null
  await syncPrices({
    fetchImpl: async (url) => {
      asked = url
      return json(MODELS_DEV)
    },
  })
  assert.equal(asked, 'https://models.dev/api.json')
  const opus = resolvePrice('claude-opus-5-5')
  assert.equal(opus.source, 'models.dev')
  assert.equal(opus.price.input, 4.5)
})

test('a failed sync keeps the last good prices and reports the error', async () => {
  await syncPrices({ fetchImpl: async () => json(BASELLM) })
  const status = await syncPrices({ fetchImpl: async () => json({ error: 'down' }, 503) })
  assert.equal(status.status, 'error')
  assert.match(status.error, /HTTP 503/)
  assert.equal(resolvePrice('claude-opus-5-5').price.input, 3.5)
})
