/** Lifting refusal bans: device + its session strikes, and everything one logged request is stopped by. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { closeDatabase, createDatabase, openDatabase } from '../../src/lib/db/database.mjs'
import { RefusalDeviceBlocksRepo } from '../../src/lib/db/repos/refusal-device-blocks-repo.mjs'
import { RefusalSessionBlocksRepo } from '../../src/lib/db/repos/refusal-session-blocks-repo.mjs'
import { RefusalGuardsRepo } from '../../src/lib/db/repos/refusal-guards-repo.mjs'
import { refusalAuditIdentity, refusalGuardPolicy } from '../../src/lib/core/refusal-guard.mjs'
import { applyUnban, planRequestUnban, planUnban } from '../../src/lib/core/refusal-unban.mjs'
import { blockLogDetails } from '../../src/lib/protocol/intercept-gate.mjs'
import { sanitizeErrorDetailsForLog } from '../../src/lib/core/errors.mjs'
import { toUsageLogRow } from '../../src/lib/db/repos/usage-logs-view.mjs'
import { createPanelHandler } from '../../src/lib/admin/panel-routes.mjs'

const DEVICE = '1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d'
const SESSION = '11111111-2222-4333-8444-555555555555'
const OTHER_SESSION = '66666666-7777-4888-9999-aaaaaaaaaaaa'
const FP = 'a'.repeat(64)
const steps = refusalGuardPolicy().risk_audit.ban_steps
const start = Date.parse('2026-12-01T00:00:00Z')

function identity(sessionId, extra = {}, principal = 'user:u-test-1') {
  return refusalAuditIdentity({
    inbound: { metadata: { user_id: JSON.stringify({ device_id: DEVICE, session_id: sessionId, ...extra }) } },
    principal,
  })
}

function repos(db) {
  return {
    devices: new RefusalDeviceBlocksRepo(db),
    sessions: new RefusalSessionBlocksRepo(db),
    guards: new RefusalGuardsRepo(db),
  }
}

function withDb(fn) {
  const db = createDatabase({ dbPath: ':memory:' })
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

test('lifting a device also lifts the session strike recorded with it (device unbanned, session still blocked)', () => {
  withDb((db) => {
    const r = repos(db)
    const caller = identity(SESSION)
    const ban = r.devices.recordViolation(caller, { steps, now: start, reason: 'upstream:usage_policy' })
    assert.equal(ban.subject_kind, 'device')
    assert.equal(r.devices.count(), 2, 'one upstream refusal writes a device row and a session row')

    // Before 2.1.60 the panel removed only the device row; the session row kept blocking.
    const plan = planUnban({ banKeys: [ban.device_id] }, r, start)
    assert.deepEqual(
      plan.map((item) => [item.store, item.subject_kind]),
      [
        ['ban', 'device'],
        ['ban', 'session'],
      ],
    )
    const lifted = applyUnban(plan, r)
    assert.equal(lifted.length, 2)
    assert.equal(r.devices.count(), 0)
    assert.equal(r.devices.findBan(caller, start + 1), null, 'the same session passes after the device unban')
  })
})

test('every session a device was struck for is linked and lifted with it, with their session blocks', () => {
  withDb((db) => {
    const r = repos(db)
    const first = r.devices.recordViolation(identity(SESSION), { steps, now: start })
    // Second strike after the first expired: the device row now names OTHER_SESSION.
    const later = start + steps[0] * 60_000 + 1
    const second = r.devices.recordViolation(identity(OTHER_SESSION), { steps, now: later })
    assert.equal(second.device_id, first.device_id)
    assert.equal(second.violations, 2)
    r.sessions.block({ sessionId: SESSION, reason: 'refusal' })
    r.sessions.block({ sessionId: OTHER_SESSION, reason: 'refusal' })
    r.sessions.block({ sessionId: 'unrelated-session-0001', reason: 'refusal' })

    const plan = planUnban({ banKeys: [first.device_id] }, r, later)
    const sessionRows = plan.filter((item) => item.store === 'ban' && item.subject_kind === 'session')
    assert.deepEqual(sessionRows.map((item) => item.session_id).sort(), [SESSION, OTHER_SESSION].sort())
    assert.deepEqual(
      plan.filter((item) => item.store === 'session_block').map((item) => item.key).sort(),
      [SESSION, OTHER_SESSION].sort(),
    )
    applyUnban(plan, r)
    assert.equal(r.devices.count(), 0)
    assert.equal(r.sessions.count(), 1, 'a session the device was never struck for keeps its block')
    assert.ok(r.sessions.get('unrelated-session-0001'))
    const links = db.prepare('SELECT COUNT(*) AS n FROM risk_device_aliases').get().n
    assert.equal(Number(links), 0, 'no dangling session links')
  })
})

test('a device row written before session links still takes its trigger session along', () => {
  withDb((db) => {
    const r = repos(db)
    const ban = r.devices.recordViolation(identity(SESSION), { steps, now: start })
    db.prepare('DELETE FROM risk_device_aliases').run()
    const plan = planUnban({ banKeys: [ban.device_id] }, r, start)
    assert.equal(plan.filter((item) => item.subject_kind === 'session').length, 1)
    applyUnban(plan, r)
    assert.equal(r.devices.count(), 0)
  })
})

test('lifting a lone session row leaves the device ban in place', () => {
  withDb((db) => {
    const r = repos(db)
    const ban = r.devices.recordViolation(identity(SESSION), { steps, now: start })
    const session = r.devices.list().find((row) => row.subject_kind === 'session')
    const lifted = applyUnban(planUnban({ banKeys: [session.device_id] }, r, start), r)
    assert.deepEqual(
      lifted.map((item) => item.subject_kind),
      ['session'],
    )
    assert.ok(r.devices.get(ban.device_id))
  })
})

test('a logged request plans its session row, device row, session block and the fingerprint that stopped it', () => {
  withDb((db) => {
    const r = repos(db)
    r.devices.recordViolation(identity(SESSION), { steps, now: start })
    r.devices.recordViolation(identity('someone-else', {}, 'user:other'), { steps, now: start })
    r.sessions.block({ sessionId: SESSION, reason: 'refusal' })
    r.guards.remember({ fingerprint: FP, model: 'claude-opus-5-5', requestId: 'r0', errorMessage: 'refused', preview: 'x' })
    const log = {
      request_id: 'blocked-1',
      session_id: SESSION,
      inbound_device_id: DEVICE,
      user_id: 'u-test-1',
      api_key_id: 'key_test0001',
      error_details: { blocked_by: 'exact', fingerprint: FP },
    }
    const plan = planRequestUnban(log, r, start)
    const kinds = plan.map((item) => `${item.store}:${item.subject_kind}`).sort()
    assert.deepEqual(kinds, ['ban:device', 'ban:session', 'fingerprint:fingerprint', 'session_block:session'])
    applyUnban(plan, r)
    assert.equal(r.devices.count(), 2, "the same install under another owner keeps its own ban")
    assert.equal(r.sessions.count(), 0)
    assert.equal(r.guards.get(FP), null)
    assert.deepEqual(planRequestUnban(log, r, start), [])
  })
})

test('a machine-first strike is found from a later request that also sends a device id', () => {
  withDb((db) => {
    const r = repos(db)
    const machineOnly = refusalAuditIdentity({
      inbound: { metadata: { machine_id: 'machine-install-0001', session_id: 'machine-session-1' } },
      principal: 'key:key_abc',
    })
    r.devices.recordViolation(machineOnly, { steps, now: start })
    const both = refusalAuditIdentity({
      inbound: {
        metadata: { device_id: 'device-install-0001', machine_id: 'machine-install-0001', session_id: 'both-1' },
      },
      principal: 'key:key_abc',
    })
    // Later strike binds the device id as an alias of the machine row.
    r.devices.recordViolation(both, { steps, now: start + steps[0] * 60_000 + 1 })
    const plan = planRequestUnban(
      { session_id: 'unrelated', inbound_device_id: 'device-install-0001', api_key_id: 'key_abc' },
      r,
      start,
    )
    const device = plan.find((item) => item.subject_kind === 'device')
    assert.equal(device?.identity_value, 'machine-install-0001')
    // A log that cannot name the owner still finds the install's rows.
    const anyOwner = planRequestUnban({ inbound_device_id: 'machine-install-0001' }, r, start)
    assert.equal(anyOwner.find((item) => item.subject_kind === 'device')?.identity_value, 'machine-install-0001')
  })
})

test('gate blocks log the record that stopped them; the log page tags every gateway refusal', () => {
  const device = blockLogDetails({
    action: 'block',
    kind: 'device',
    deviceId: 'risk:' + 'b'.repeat(64),
    error: { body: { error: { details: { blocked_by: 'device', reason: 'session' } } } },
  })
  assert.equal(device.ban_key, 'risk:' + 'b'.repeat(64))
  const kept = sanitizeErrorDetailsForLog(device, { status: 400 })
  assert.equal(kept.ban_key, device.ban_key)
  assert.equal(kept.reason, 'session')
  const session = sanitizeErrorDetailsForLog(
    blockLogDetails({ action: 'block', kind: 'session', sessionId: SESSION }),
    { status: 400 },
  )
  assert.equal(session.blocked_session, SESSION)
  const fp = sanitizeErrorDetailsForLog(blockLogDetails({ action: 'block', kind: 'similar', fingerprint: FP }), {
    status: 400,
  })
  assert.equal(fp.fingerprint, FP)
  assert.equal(sanitizeErrorDetailsForLog({ ban_key: 'not-a-key' }), null)
  assert.equal(blockLogDetails({ action: 'pass' }), null)

  const names = { keys: new Map(), accounts: new Map(), vms: new Map(), users: new Map() }
  for (const [state, by] of [
    ['claude_code_only', 'claude_code_only'],
    ['refusal_session', 'refusal_guard'],
    ['refusal_device', 'refusal_guard'],
    ['policy_blocked', 'policy'],
  ]) {
    assert.equal(toUsageLogRow({ final_state: state, status: 403 }, names).blockedBy, by, state)
  }
  assert.equal(toUsageLogRow({ final_state: 'rejected', status: 400 }, names).blockedBy, null)
})

test('panel: request bans are admin-only, listed by GET and lifted by DELETE with confirm', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'refusal-unban-panel-'))
  t.after(() => {
    closeDatabase()
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  const dataDir = path.join(tmp, 'data')
  fs.mkdirSync(dataDir)
  const db = openDatabase({ dataDir })
  const r = repos(db)
  const ban = r.devices.recordViolation(identity(SESSION), { steps, now: Date.now() })
  const log = { request_id: 'blocked-req', session_id: SESSION, inbound_device_id: DEVICE, user_id: 'u-test-1' }

  async function call(method, url, { role = 'admin', body } = {}) {
    const response = {}
    const handler = createPanelHandler({
      cfg: { paths: { project: tmp, root: tmp } },
      routingConfig: {},
      requestLog: { repo: { getByRequestId: (id) => (id === log.request_id ? log : null) } },
      readBody: async () => body || {},
      requireAuth(req) {
        Object.assign(req, { panelUser: 'u', panelRole: role })
        return true
      },
      json(_res, status, payload) {
        Object.assign(response, { status, body: payload })
        return true
      },
    })
    await handler({ method, headers: {} }, {}, new URL('http://localhost' + url))
    return response
  }

  const listUrl = '/api/panel/usage-logs/blocked-req/bans'
  assert.equal((await call('GET', listUrl, { role: 'super' })).status, 403)
  assert.equal((await call('GET', listUrl, { role: 'user' })).status, 403)
  assert.equal((await call('GET', '/api/panel/usage-logs/missing/bans')).status, 404)
  const listed = await call('GET', listUrl)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.data.items.length, 2)
  assert.equal(listed.body.data.device_id, DEVICE)
  assert.equal((await call('DELETE', listUrl)).status, 400, 'DELETE needs confirm')
  assert.equal(r.devices.count(), 2)
  const lifted = await call('DELETE', listUrl, { body: { confirm: true } })
  assert.equal(lifted.status, 200)
  assert.equal(lifted.body.data.lifted.length, 2)
  assert.deepEqual(lifted.body.data.items, [])
  assert.equal(r.devices.count(), 0)

  // Risk page device unban takes the session row along.
  r.devices.recordViolation(identity(SESSION), { steps, now: Date.now() })
  const device = await call('DELETE', '/api/panel/refusal-device-blocks', { body: { device_id: ban.device_id } })
  assert.equal(device.status, 200)
  assert.equal(device.body.data.lifted.length, 2)
  assert.equal(device.body.data.device_count, 0)
  assert.equal(
    (await call('DELETE', '/api/panel/refusal-device-blocks', { body: { device_id: ban.device_id } })).status,
    404,
  )
})
