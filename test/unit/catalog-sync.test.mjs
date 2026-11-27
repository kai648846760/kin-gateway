import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDatabase, closeDatabase } from '../../src/lib/db/database.mjs'
import { SettingsRepo } from '../../src/lib/db/repos/settings-repo.mjs'
import { loadModelPolicy, getModelPolicy } from '../../src/lib/protocol/model-policy.mjs'
import {
  loadGptModelPolicy,
  getGptModelPolicy,
  syncGptIdsIntoPolicy,
} from '../../src/lib/protocol/gpt-model-policy.mjs'
import { clearModelsCache } from '../../src/lib/protocol/models.mjs'
import { readCatalogSync, syncClaudeCatalog } from '../../src/lib/admin/catalog-monitor.mjs'

function seedClaudeVm(root, id) {
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'vms', `${id}.json`),
    JSON.stringify({
      id,
      status: 'running',
      claude: { access_token: 'at', refresh_token: 'rt', account_uuid: `acc-${id}` },
      proxy: { url: 'socks5h://127.0.0.1:1080' },
    }),
  )
}

function withDb(t, catalogMode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-catalog-sync-'))
  openDatabase({ dbPath: ':memory:' })
  if (catalogMode) new SettingsRepo().set('model_policy', { catalog_mode: catalogMode, models: {} })
  loadModelPolicy({ force: true })
  loadGptModelPolicy({ force: true })
  clearModelsCache()
  t.after(() => {
    closeDatabase()
    loadModelPolicy({ force: true })
    loadGptModelPolicy({ force: true })
    clearModelsCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  return root
}

const catalog = (models, { extraUsage = false } = {}) => async () => ({
  ok: true,
  status: 200,
  body: { models: models.map((m) => (typeof m === 'string' ? { id: m } : m)), extra_usage_enabled: extraUsage },
})

test("an account's catalog replaces the Claude list: new ids enabled, retired ids dropped", async (t) => {
  const root = withDb(t, 'policy_only')
  seedClaudeVm(root, 'vm-1')
  const status = await syncClaudeCatalog({
    projectRoot: root,
    runOauth: catalog([{ id: 'claude-opus-5-5', name: 'Opus 5.5' }, { id: 'claude-opus-6', name: 'Opus 6' }]),
  })
  assert.equal(status.status, 'ok')
  assert.deepEqual(status.added, ['claude-opus-6'])
  const models = getModelPolicy().models
  const claude = Object.keys(models).filter((id) => id.startsWith('claude-'))
  assert.deepEqual(claude.sort(), ['claude-opus-5-5', 'claude-opus-6'])
  assert.equal(models['claude-opus-6'].enabled, true)
  assert.equal(models['claude-opus-6'].display_name, 'Opus 6')
  assert.ok(status.removed.includes('claude-haiku-4-5-20251001'))
  assert.equal(readCatalogSync().claude.status, 'ok')
})

test('a known model keeps the operator switch and takes the catalog name', async (t) => {
  const root = withDb(t, 'policy_only')
  seedClaudeVm(root, 'vm-1')
  new SettingsRepo().set('model_policy', { catalog_mode: 'policy_only', models: { 'claude-sonnet-5-5': { enabled: false, display_name: 'x' } } })
  loadModelPolicy({ force: true })
  await syncClaudeCatalog({ projectRoot: root, runOauth: catalog([{ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' }]) })
  const model = getModelPolicy().models['claude-sonnet-5-5']
  assert.equal(model.enabled, false)
  assert.equal(model.display_name, 'Sonnet 5.5')
})

test('usage-credit models count only for an account with extra usage on', async (t) => {
  const root = withDb(t, 'policy_only')
  seedClaudeVm(root, 'vm-1')
  const list = [{ id: 'claude-opus-5-5' }, { id: 'claude-fable-5-2', billing: 'usage_credits' }]
  await syncClaudeCatalog({ projectRoot: root, runOauth: catalog(list) })
  assert.equal(getModelPolicy().models['claude-fable-5-2'], undefined)
  await syncClaudeCatalog({ projectRoot: root, runOauth: catalog(list, { extraUsage: true }) })
  assert.equal(getModelPolicy().models['claude-fable-5-2'].enabled, true)
})

test('one unreachable account adds models but never drops any', async (t) => {
  const root = withDb(t, 'policy_only')
  seedClaudeVm(root, 'vm-1')
  seedClaudeVm(root, 'vm-2')
  const before = Object.keys(getModelPolicy().models).filter((id) => id.startsWith('claude-'))
  const status = await syncClaudeCatalog({
    projectRoot: root,
    runOauth: async (exec) =>
      exec.vmId === 'vm-1'
        ? { ok: true, status: 200, body: { models: [{ id: 'claude-opus-6' }] } }
        : { ok: false, status: 502, body: { error: { code: 'native_cli_models_failed' } } },
  })
  assert.equal(status.status, 'partial')
  const after = Object.keys(getModelPolicy().models).filter((id) => id.startsWith('claude-'))
  for (const id of before) assert.ok(after.includes(id), `${id} must be kept`)
  assert.ok(after.includes('claude-opus-6'))
})

test('Claude sync without a reachable slot records the failure and changes nothing', async (t) => {
  const root = withDb(t, 'policy_only')
  seedClaudeVm(root, 'vm-1')
  const before = structuredClone(getModelPolicy().models)
  const status = await syncClaudeCatalog({
    projectRoot: root,
    runOauth: async () => ({ ok: false, status: 404, body: { error: { code: 'model_catalog_missing' } } }),
  })
  assert.equal(status.status, 'error')
  assert.equal(status.error, 'model_catalog_missing')
  assert.deepEqual(getModelPolicy().models, before)
})

test('a GPT id new to the policy starts disabled; known ids keep their switch', (t) => {
  withDb(t)
  new SettingsRepo().set('gpt_model_policy', {
    version: 1,
    models: { 'gpt-5.6': { enabled: true }, 'gpt-known-disabled': { enabled: false } },
  })
  loadGptModelPolicy({ force: true })
  const result = syncGptIdsIntoPolicy([{ id: 'gpt-5.6' }, { id: 'gpt-known-disabled' }, { id: 'gpt-7-preview' }])
  assert.deepEqual(result.added, ['gpt-7-preview'])
  const models = getGptModelPolicy().models
  assert.equal(models['gpt-5.6'].enabled, true)
  assert.equal(models['gpt-7-preview'].enabled, false)
  assert.equal(models['gpt-known-disabled'].enabled, false)
  assert.ok(!result.ids.includes('gpt-7-preview'))
})

test('a successful account login schedules a model sync; a failed one does not', async () => {
  const { withCatalogSyncOnLogin } = await import('../../src/lib/admin/catalog-monitor.mjs')
  const scheduled = []
  const schedule = (opts) => scheduled.push(opts.projectRoot)
  const ok = withCatalogSyncOnLogin(async () => ({ ok: true, existing: {} }), { projectRoot: '/srv', schedule })
  const failed = withCatalogSyncOnLogin(async () => ({ ok: false, status: 502 }), { projectRoot: '/srv', schedule })
  assert.equal((await failed({})).ok, false)
  assert.deepEqual(scheduled, [])
  assert.equal((await ok({})).ok, true)
  assert.deepEqual(scheduled, ['/srv'])
})
