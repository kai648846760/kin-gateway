import test from 'node:test'
import assert from 'node:assert/strict'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import {
  agyModelFamily,
  agyPolicyView,
  agyPublicId,
  isAgyModelEnabled,
  listAgyPolicyModels,
  loadAgyModelPolicy,
  resetAgyModelPolicy,
  saveAgyModelPolicy,
} from '../../src/lib/protocol/agy-model-policy.mjs'
import { gatewayModelCatalog } from '../../src/lib/protocol/models.mjs'

function withDb(t) {
  openDatabase({ dbPath: ':memory:' })
  loadAgyModelPolicy({ force: true })
  resetAgyModelPolicy()
  t.after(() => {
    resetAgyModelPolicy()
    closeDatabase()
    loadAgyModelPolicy({ force: true })
  })
}

const LIVE = [
  { id: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { id: 'claude-opus-4-6-thinking', name: 'Claude Opus 4.6 (Thinking)' },
  { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
]

test('public ids: Gemini as is, everything else under agy/', () => {
  assert.equal(agyPublicId('gemini-4-hydrogen-low'), 'gemini-4-hydrogen-low')
  assert.equal(agyPublicId('claude-opus-4-6-thinking'), 'agy/claude-opus-4-6-thinking')
  assert.equal(agyPublicId('agy/gpt-oss-120b-medium'), 'agy/gpt-oss-120b-medium')
  assert.equal(agyPublicId('  '), '')
  assert.equal(agyModelFamily('gemini-4-hydrogen-low'), 'gemini')
  assert.equal(agyModelFamily('agy/claude-sonnet-4-6'), 'claude')
  assert.equal(agyModelFamily('agy/gpt-oss-120b-medium'), 'gpt-oss')
})

test('every model an account lists is public until the admin hides it', (t) => {
  withDb(t)
  assert.equal(isAgyModelEnabled('gemini-4-hydrogen-low'), true)
  saveAgyModelPolicy({ models: { 'gemini-4-hydrogen-low': { enabled: false } } })
  assert.equal(isAgyModelEnabled('gemini-4-hydrogen-low'), false)
  // the stored row survives a reload (it is the settings store, not memory)
  loadAgyModelPolicy({ force: true })
  assert.equal(isAgyModelEnabled('gemini-4-hydrogen-low'), false)
  // an id never stored is still public
  assert.equal(isAgyModelEnabled('agy/claude-sonnet-4-6'), true)
})

test('/v1/models drops a hidden agy model and keeps the rest', (t) => {
  withDb(t)
  const ids = (models) =>
    gatewayModelCatalog({ available: { claude: false, gpt: false, google: true }, agyModels: models }).data.map(
      (m) => m.id,
    )
  assert.deepEqual(ids(LIVE.map((m) => m.id)), [
    'gemini-4-hydrogen-low',
    'agy/claude-opus-4-6-thinking',
    'agy/gpt-oss-120b-medium',
  ])
  saveAgyModelPolicy({ models: { 'agy/gpt-oss-120b-medium': { enabled: false } } })
  assert.deepEqual(ids(LIVE.map((m) => m.id)), ['gemini-4-hydrogen-low', 'agy/claude-opus-4-6-thinking'])
})

test('a save keeps rows the body does not carry', (t) => {
  withDb(t)
  saveAgyModelPolicy({ models: { 'agy/claude-opus-4-6-thinking': { enabled: false } } })
  saveAgyModelPolicy({ models: { 'gemini-4-hydrogen-low': { enabled: true } } })
  assert.equal(isAgyModelEnabled('agy/claude-opus-4-6-thinking'), false)
  assert.equal(isAgyModelEnabled('gemini-4-hydrogen-low'), true)
})

test('the panel view lists the account models with their switches', (t) => {
  withDb(t)
  saveAgyModelPolicy({ models: { 'agy/claude-opus-4-6-thinking': { enabled: false } } })
  const view = agyPolicyView(LIVE)
  assert.equal(view.platform, 'agy')
  assert.deepEqual(Object.keys(view.models), [
    'gemini-4-hydrogen-low',
    'agy/claude-opus-4-6-thinking',
    'agy/gpt-oss-120b-medium',
  ])
  assert.equal(view.models['gemini-4-hydrogen-low'].enabled, true)
  assert.equal(view.models['agy/claude-opus-4-6-thinking'].enabled, false)
  assert.equal(view.models['gemini-4-hydrogen-low'].display_name, 'Gemini 4 Hydrogen (Low)')
  assert.equal(view.models['agy/claude-opus-4-6-thinking'].family, 'claude')
})

test('with no signed-in slot the view falls back to the stored rows', (t) => {
  withDb(t)
  saveAgyModelPolicy({ models: { 'gemini-3.8-flash-low': { enabled: false } } })
  const view = agyPolicyView([])
  assert.deepEqual(Object.keys(view.models), ['gemini-3.8-flash-low'])
  assert.equal(listAgyPolicyModels()[0].id, 'gemini-3.8-flash-low')
})

test('reset makes every model public again', (t) => {
  withDb(t)
  saveAgyModelPolicy({ models: { 'gemini-4-hydrogen-low': { enabled: false } } })
  resetAgyModelPolicy()
  assert.equal(isAgyModelEnabled('gemini-4-hydrogen-low'), true)
})
