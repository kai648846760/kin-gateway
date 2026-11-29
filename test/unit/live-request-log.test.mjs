import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { UsageLogsView, liveUsageLogRows, overlayLiveSessions } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { redactTenantLogBatch, redactTenantSessions } from '../../src/lib/admin/tenant-redact.mjs'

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

test('active sessions show in-flight requests and list sessions that have none finished yet', () => {
  const store = tmpStore()
  // A finished request in session sess-a.
  const done = begin(store)
  done.bag.session_id = 'sess-a'
  store.finish(done.ctx, {
    status: 200,
    model: 'claude-sonnet-4-5',
    api_key_kind: 'managed',
    api_key_id: 'key_1',
    session_id: 'sess-a',
    outbound_session_id: 'out-a',
  })
  // Another finished, older-looking one-off session.
  const other = begin(store)
  store.finish(other.ctx, {
    status: 500,
    model: 'claude-sonnet-4-5',
    api_key_kind: 'managed',
    api_key_id: 'key_1',
    session_id: 'sess-b',
    outbound_session_id: 'out-b',
    has_tools: true,
  })
  const base = new UsageLogsView(store.db).activeSessions({ minutes: 5 })
  assert.equal(base.sessions.length, 2)

  // Two in flight in sess-a, one in a brand-new session sess-c, one without any id.
  for (const sid of ['sess-a', 'sess-a', 'sess-c']) {
    const live = begin(store, sid === 'sess-c' ? { userId: 'u_2', keyId: 'key_2' } : {})
    live.bag.session_id = sid
    live.bag.vm_id = 'vm-07'
  }
  begin(store)

  const out = overlayLiveSessions(store.db, base, store.liveRows(), { limit: 50 })
  assert.equal(out.total, 3)
  assert.equal(out.inProgressTotal, 2)
  const byId = Object.fromEntries(out.sessions.map((s) => [s.sessionId, s]))
  assert.equal(byId['sess-a'].inProgress, true)
  assert.equal(byId['sess-a'].inflightCount, 2)
  assert.equal(byId['sess-a'].requests, 1)
  // One finished request, now more in flight: no longer a one-off.
  assert.equal(base.sessions.find((x) => x.sessionId === 'sess-a').oneOff, true)
  assert.equal(byId['sess-a'].oneOff, false)
  assert.equal(out.oneOffTotal, base.oneOffTotal - 1)
  assert.equal(byId['sess-b'].inProgress, false)
  assert.equal(byId['sess-b'].inflightCount, 0)
  assert.equal(byId['sess-c'].inProgress, true)
  assert.equal(byId['sess-c'].lastStatus, null)
  assert.equal(byId['sess-c'].vmId, 'vm-07')
  // In-progress sessions first.
  assert.deepEqual(out.sessions.slice(0, 2).map((s) => s.inProgress), [true, true])
  assert.equal(out.sessions[2].sessionId, 'sess-b')

  // Limit applies after the overlay.
  assert.equal(overlayLiveSessions(store.db, base, store.liveRows(), { limit: 1 }).sessions.length, 1)

  // Tenant: only their own in-flight requests, operator fields stripped.
  const tenant = redactTenantSessions(
    overlayLiveSessions(store.db, { minutes: 5, total: 0, oneOffTotal: 0, sessions: [] }, store.liveRows({ ownerUserId: 'u_2' })),
  )
  assert.deepEqual(tenant.sessions.map((s) => s.sessionId), ['sess-c'])
  assert.equal(tenant.sessions[0].inProgress, true)
  assert.equal(tenant.sessions[0].vmId, undefined)
})

test('active sessions match an in-flight request by the outbound id too', () => {
  const store = tmpStore()
  const base = {
    minutes: 5,
    total: 1,
    oneOffTotal: 0,
    sessions: [{ sessionId: 'out-x', clientSessionId: null, oneOff: false, lastAt: '2026-01-01T00:00:00.000Z', requests: 3 }],
  }
  const live = begin(store)
  live.bag.outbound_session_id = 'out-x'
  const out = overlayLiveSessions(store.db, base, store.liveRows())
  assert.equal(out.sessions.length, 1)
  assert.equal(out.sessions[0].inflightCount, 1)
  assert.ok(out.sessions[0].lastAt > '2026-01-01T00:00:00.000Z')
})
