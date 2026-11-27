import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { ApiKeyStore, normalizeKeyPlanIds, parseKeyPlanIds, publicKeyView } from '../../src/lib/admin/api-keys.mjs'

test('a key stores its bound plans; empty means all of the user plans', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-keyplans-'))
  const db = createDatabase({ dbPath: path.join(dir, 'k.db') })
  t.after(() => db.close?.())
  const store = new ApiKeyStore({ db })
  const all = store.create({ name: 'all' })
  assert.deepEqual(publicKeyView(store.getById(all.id)).plan_ids, [])
  const bound = store.create({ name: 'bound', plan_ids: ['p2', ' p1 ', 'p2', ''] })
  assert.deepEqual(publicKeyView(store.getById(bound.id)).plan_ids, ['p2', 'p1'])
  store.update(bound.id, { plan_ids: ['p3'] })
  assert.deepEqual(publicKeyView(store.getById(bound.id)).plan_ids, ['p3'])
  store.update(bound.id, { name: 'renamed' })
  assert.deepEqual(publicKeyView(store.getById(bound.id)).plan_ids, ['p3'], 'a patch without plan_ids keeps them')
  store.update(bound.id, { plan_ids: [] })
  assert.deepEqual(publicKeyView(store.getById(bound.id)).plan_ids, [])
})

test('plan id parsing tolerates bad input', () => {
  assert.deepEqual(normalizeKeyPlanIds(null), [])
  assert.deepEqual(parseKeyPlanIds('not json'), [])
  assert.deepEqual(parseKeyPlanIds('["a","a","b"]'), ['a', 'b'])
})
