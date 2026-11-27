import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'

// 2.0: slots are admin-only and shared by every tenant. A tenant left as the
// "owner" of vm-01 from the old VM assignment used to see every request vm-01
// served — other tenants' and the admin's (seen live: temp saw plancust's logs).
test('a tenant sees only their own rows, never rows a shared slot served for others', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-iso-'))
  const db = createDatabase({ dbPath: path.join(dir, 'iso.db') })
  t.after(() => db.close?.())
  const repo = new UsageLogsRepo(db)
  db.prepare("INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at) VALUES ('u-temp', 'temp', 'temp@x', 'x', 'user', '2026-11-27', '2026-11-27')").run()
  db.prepare("INSERT INTO users (id, username, email, password_hash, role, created_at, updated_at) VALUES ('u-plan', 'plancust', 'plan@x', 'x', 'user', '2026-11-27', '2026-11-27')").run()
  const row = (id, extra) =>
    repo.insertSummary({
      request_id: id,
      created_at: '2026-11-27T19:49:00.000Z',
      method: 'POST',
      path: '/v1/messages',
      status: 200,
      model: 'claude-haiku-5-5',
      vm_id: 'vm-01',
      vm_owner_user_id: 'u-temp', // stale stamp from the old assignment
      ...extra,
    })
  row('mine', { user_id: 'u-temp' })
  row('plancust', { user_id: 'u-plan' })
  row('admin-master', { user_id: null, api_key_kind: 'master' })
  const view = new UsageLogsView(db)
  const seen = view.listBatch({ owner_user_id: 'u-temp', limit: 50 }).logs.map((r) => r.requestId).sort()
  assert.deepEqual(seen, ['mine'])
  assert.equal(repo.belongsToOwner('plancust', 'u-temp'), false)
  assert.equal(repo.belongsToOwner('mine', 'u-temp'), true)
  // The admin (no owner filter) still sees everything.
  assert.equal(view.listBatch({ limit: 50 }).logs.length, 3)
})
