import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { UsageLogsView } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { logCliCalls } from '../../src/lib/admin/cli-calls.mjs'

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cli-calls-db-'))
  const db = createDatabase({ dbPath: path.join(dir, 'logs.db') })
  db.exec(`
    INSERT INTO users (id, email, username, password_hash) VALUES ('u1', 'a@x', 'alice', 'x');
    INSERT INTO api_keys (id, name, key, user_id) VALUES ('k1', 'alice-key', 'sk-1', 'u1');
    INSERT INTO vms (id, name, vm_json) VALUES ('vm-a', 'Slot A', '{}');
  `)
  return { dir, db, repo: new UsageLogsRepo(db) }
}

const parent = {
  request_id: 'req-parent',
  model: 'claude-opus-5-5',
  upstream_model: 'claude-opus-5-5',
  vm_id: 'vm-a',
  account_id: 'acc-1',
  final_account_id: 'acc-1',
  api_key_id: 'k1',
  user_id: 'u1',
  plan_id: 'plan-1',
  group_id: 1,
  session_id: 'sess-1',
}

const CALLS = [
  {
    class: 'summary-extraction',
    path: '/v1/messages',
    usage: { input_tokens: 1_000_000, output_tokens: 0 },
  },
  {
    class: 'main',
    path: '/v1/messages/cache_touch',
    usage: { input_tokens: 2, cache_read_input_tokens: 1_000_000 },
  },
]

function close({ dir, db }) {
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

// The rows a request's CLI calls write count toward the tenant's plan and
// the account's calibration, like any request's own row.
test("a request's CLI calls count toward its tenant's plan and the account's spend", (t) => {
  const fx = freshDb()
  t.after(() => close(fx))
  const written = logCliCalls({ repo: fx.repo, parent, calls: CALLS })
  assert.equal(written.length, 2)
  const cost = written.reduce((sum, row) => sum + row.total_cost, 0)
  assert.ok(cost > 0, 'the calls are priced')
  assert.equal(fx.repo.sumUserCost('u1', '1970-01-01T00:00:00.000Z', { planId: 'plan-1' }), cost)
  assert.equal(fx.repo.sumVmCost('vm-a', '1970-01-01T00:00:00.000Z'), cost)
  assert.equal(fx.repo.listVmSpendRows('vm-a', '1970-01-01T00:00:00.000Z').length, 2)
})

// The rows are not the caller's requests: the log's success/error filters
// leave them out of both counts, and the panel shows them under the
// request that caused them.
test('CLI calls are neither a success nor an error of the caller', (t) => {
  const fx = freshDb()
  t.after(() => close(fx))
  logCliCalls({ repo: fx.repo, parent, calls: CALLS })
  const row = fx.db
    .prepare("SELECT status, error_code, via, request_id FROM usage_logs WHERE request_id = 'req-parent#cli-1'")
    .get()
  assert.equal(row.status, 200)
  assert.equal(row.error_code, 'cli_internal_call')
  assert.equal(row.via, 'cli-internal')
  const view = new UsageLogsView(fx.db)
  assert.equal(view.listBatch({ limit: 10, errors_only: true }).logs.length, 0, 'not an error')
  const listed = view.listBatch({ limit: 10 }).logs
  assert.equal(listed.length, 2)
  assert.equal(listed[0].requestId.startsWith('req-parent#cli-'), true)
})

// A call priced under a request with no tenant (an operator key) writes no
// tenant and no plan: the account still pays for it.
test('an operator-key call is logged to the account alone', (t) => {
  const fx = freshDb()
  t.after(() => close(fx))
  const written = logCliCalls({
    repo: fx.repo,
    parent: { ...parent, api_key_id: null, user_id: null, plan_id: null },
    calls: CALLS,
  })
  assert.equal(written.length, 2)
  assert.equal(fx.repo.sumUserCost('u1', '1970-01-01T00:00:00.000Z'), 0)
  assert.ok(fx.repo.sumVmCost('vm-a', '1970-01-01T00:00:00.000Z') > 0)
})

// A cache touch keeps the class main: the row names its endpoint, and the
// price reads the cached input at the read rate, not the write rate.
test('a cache touch is named and priced as a cache read', (t) => {
  const fx = freshDb()
  t.after(() => close(fx))
  const written = logCliCalls({ repo: fx.repo, parent, calls: [CALLS[1]] })
  assert.equal(written[0].stop_reason, 'cache_touch')
  assert.equal(written[0].cache_read_tokens, 1_000_000)
  // Opus 5.5 cache read is $0.20/MTok: the million read tokens cost $0.20,
  // and the two input tokens $0.000008
  assert.equal(written[0].total_cost, 0.200008)
})
