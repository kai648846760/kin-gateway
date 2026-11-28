import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { UsageLogsView, liveUsageLogRows } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { redactTenantLogBatch } from '../../src/lib/admin/tenant-redact.mjs'

function tmpStore(mode = 'normal') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-live-'))
  return new RequestLogStore({ dataDir: dir, mode })
}

function begin(store, { userId = 'u_1', keyId = 'key_1', authed = true } = {}) {
  const req = {
    method: 'POST',
    headers: { 'user-agent': 'claude-cli/2' },
    socket: {},
    apiKeyKind: authed ? 'managed' : undefined,
    apiKeyRecord: authed ? { id: keyId, user_id: userId } : undefined,
  }
  const ctx = store.start(req, { protocol: 'anthropic.messages', pathName: '/v1/messages' })
  const bag = { protocol: 'anthropic.messages', model: 'claude-sonnet-4-5', stream: true, vm_id: null, cli_mode: null }
  store.trackLive(ctx, { req, bag })
  return { ctx, req, bag }
}

test('liveRows lists authenticated in-flight requests, newest first, and follows the bag', () => {
  const store = tmpStore()
  const a = begin(store, { userId: 'u_1' })
  a.ctx.t0 -= 2000
  const b = begin(store, { userId: 'u_2', keyId: 'key_2' })
  begin(store, { authed: false })

  let rows = store.liveRows()
  assert.equal(rows.length, 2)
  assert.equal(rows[0].request_id, b.ctx.request_id)
  assert.equal(rows[1].request_id, a.ctx.request_id)
  assert.equal(rows[1].phase, 'routing')
  assert.ok(rows[1].elapsed_ms >= 2000)

  // 选中槽位后快照跟着 logBag 变。
  a.bag.vm_id = 'vm-07'
  a.bag.cli_mode = 'interactive'
  rows = store.liveRows()
  const ra = rows.find((r) => r.request_id === a.ctx.request_id)
  assert.equal(ra.phase, 'running')
  assert.equal(ra.vm_id, 'vm-07')
  assert.equal(ra.cli_mode, 'interactive')

  // 租户只看自己的。
  assert.deepEqual(
    store.liveRows({ ownerUserId: 'u_2' }).map((r) => r.request_id),
    [b.ctx.request_id],
  )
})

test('finish and endLive remove the request; finish stores the driver', () => {
  const store = tmpStore()
  const a = begin(store)
  const b = begin(store)
  a.bag.cli_mode = 'print'
  const sum = store.finish(a.ctx, {
    status: 200,
    model: 'claude-sonnet-4-5',
    api_key_kind: 'managed',
    api_key_id: 'key_1',
    cli_mode: 'print',
  })
  assert.equal(sum.cli_mode, 'print')
  store.endLive(b.ctx)
  assert.equal(store.liveRows().length, 0)

  const c = begin(store)
  const bogus = store.finish(c.ctx, { status: 200, api_key_kind: 'managed', cli_mode: 'weird' })
  assert.equal(bogus.cli_mode, null)

  const batch = new UsageLogsView(store.db).listBatch({ limit: 10 })
  const row = batch.logs.find((r) => r.requestId === a.ctx.request_id)
  assert.equal(row.cliMode, 'print')
})

test('logging off never tracks; stale entries expire', () => {
  const off = tmpStore('off')
  begin(off)
  assert.equal(off.liveRows().length, 0)

  const store = tmpStore()
  const a = begin(store)
  assert.equal(store.liveRows({ now: a.ctx.t0 + 31 * 60_000 }).length, 0)
  assert.equal(store.liveRows().length, 0)
})

test('liveUsageLogRows applies list filters and hides on result-only filters', () => {
  const store = tmpStore()
  const a = begin(store, { userId: 'u_1' })
  a.bag.vm_id = 'vm-07'
  a.bag.cli_mode = 'interactive'
  begin(store, { userId: 'u_2', keyId: 'key_2' })
  const entries = store.liveRows()

  const all = liveUsageLogRows(store.db, entries, {})
  assert.equal(all.length, 2)
  const row = all.find((r) => r.requestId === a.ctx.request_id)
  assert.equal(row.inFlight, true)
  assert.equal(row.statusCode, null)
  assert.equal(row.cliMode, 'interactive')
  assert.equal(row.live.phase, 'running')
  assert.equal(row.vmId, 'vm-07')

  assert.equal(liveUsageLogRows(store.db, entries, { user_id: 'u_2' }).length, 1)
  assert.equal(liveUsageLogRows(store.db, entries, { vm_id: 'vm-07' }).length, 1)
  assert.equal(liveUsageLogRows(store.db, entries, { q: 'sonnet' }).length, 2)
  assert.equal(liveUsageLogRows(store.db, entries, { q: 'nomatch' }).length, 0)
  assert.equal(liveUsageLogRows(store.db, entries, { status_code: 200 }).length, 0)
  assert.equal(liveUsageLogRows(store.db, entries, { failed_only: true }).length, 0)
  assert.equal(liveUsageLogRows(store.db, entries, { cursor_created_at: '2026-01-01T00:00:00Z' }).length, 0)
  assert.equal(liveUsageLogRows(store.db, entries, { end_time: '2020-01-01T00:00:00Z' }).length, 0)
  assert.equal(liveUsageLogRows(store.db, entries, { start_time: '2999-01-01T00:00:00Z' }).length, 0)
})

test('tenant redaction keeps the live marker', () => {
  const store = tmpStore()
  const a = begin(store)
  a.bag.vm_id = 'vm-07'
  a.bag.cli_mode = 'print'
  const logs = liveUsageLogRows(store.db, store.liveRows(), {})
  const out = redactTenantLogBatch({ logs, nextCursor: null, hasMore: false, inFlight: logs.length })
  assert.equal(out.logs.length, 1)
  assert.equal(out.logs[0].inFlight, true)
  assert.equal(out.logs[0].live.phase, 'running')
  assert.equal(out.logs[0].vmId, undefined)
})
