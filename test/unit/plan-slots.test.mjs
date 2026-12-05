import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import {
  PLAN_SLOT_MAX,
  PlanStore,
  keyBindsPlan,
  keyPlanCopyId,
  parseKeyPlanEntry,
  parsePlanBindingKey,
  planBindingKey,
  planExpirySummary,
  planSlotName,
  userPlanGate,
} from '../../src/lib/admin/plans.mjs'

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-slots-'))
  const db = createDatabase({ dbPath: path.join(dir, 'p.db') })
  t.after(() => db.close?.())
  return { s: new PlanStore({ db }), db }
}
const FIXED = { mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 }

/** usage_logs 的替身:按归属键(plan_id)记花费。 */
function fakeUsage(rows) {
  const match = (r, uid, pid, since) => r.user_id === uid && r.plan_id === pid && r.at >= Date.parse(since)
  return {
    sumUserCost: (uid, since, { planId } = {}) =>
      rows.filter((r) => match(r, uid, planId, since)).reduce((n, r) => n + r.cost, 0),
    firstUserPlanCostMs: (uid, pid, since) => {
      const hit = rows.filter((r) => match(r, uid, pid, since) && r.cost > 0).map((r) => r.at)
      return hit.length ? Math.min(...hit) : null
    },
  }
}

test('binding keys: copy 1 is the plan id, copy n is「plan id#n」, bad keys are rejected', () => {
  assert.equal(planBindingKey('p1'), 'p1')
  assert.equal(planBindingKey('p1', 1), 'p1')
  assert.equal(planBindingKey('p1', 2), 'p1#2')
  assert.deepEqual(parsePlanBindingKey('p1'), { plan_id: 'p1', slot: 1, binding: 'p1' })
  assert.deepEqual(parsePlanBindingKey('p1#3'), { plan_id: 'p1', slot: 3, binding: 'p1#3' })
  assert.deepEqual(parsePlanBindingKey('p1#1'), { plan_id: 'p1', slot: 1, binding: 'p1' }, '#1 is the same copy as the bare id')
  assert.equal(parsePlanBindingKey('p1#0'), null)
  assert.equal(parsePlanBindingKey(`p1#${PLAN_SLOT_MAX + 1}`), null)
  assert.equal(parsePlanBindingKey('p1#x'), null)
  assert.equal(parsePlanBindingKey(''), null)
  assert.equal(planSlotName('高级版', 1), '高级版')
  assert.equal(planSlotName('高级版', 2), '高级版 · 第 2 份')
})

test('the same plan bound twice: two entries, each with its own expiry, names say 第 2 份', (t) => {
  const { s } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  const b = s.create({ name: '标准版', ...FIXED })
  const now = Date.now()
  const soon = new Date(now + 5 * 864e5).toISOString()
  const later = new Date(now + 35 * 864e5).toISOString()
  const bound = s.setUserPlans('u1', [a.id, `${a.id}#2`, b.id, `${a.id}#2`], {
    expires: { [a.id]: soon, [`${a.id}#2`]: later, [b.id]: null },
  })
  assert.deepEqual(bound, [a.id, `${a.id}#2`, b.id], 'a repeated key is kept once')
  const list = s.listUserPlans('u1', { includeExpired: true })
  assert.deepEqual(
    list.map((p) => [p.id, p.binding, p.slot, p.name, p.base_name]),
    [
      [a.id, a.id, 1, '高级版', '高级版'],
      [a.id, `${a.id}#2`, 2, '高级版 · 第 2 份', '高级版'],
      [b.id, b.id, 1, '标准版', '标准版'],
    ],
  )
  assert.deepEqual(
    list.map((p) => p.expires_at),
    [new Date(soon).toISOString(), new Date(later).toISOString(), null],
  )
  // Re-saving without expires keeps each copy's own date; "#1" addresses copy 1.
  s.setUserPlans('u1', [`${a.id}#2`, `${a.id}#1`])
  const again = s.listUserPlans('u1', { includeExpired: true })
  assert.deepEqual(again.map((p) => p.binding), [`${a.id}#2`, a.id], 'queue order follows the given order')
  assert.deepEqual(again.map((p) => p.expires_at), [new Date(later).toISOString(), new Date(soon).toISOString()])
  // A user with two copies is still one assigned user.
  assert.deepEqual(s.assignedUserIds(a.id), ['u1'])
})

test('requests queue onto the second copy once the first is used up, and are charged to「plan id#2」', (t) => {
  const { s } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  const now = Date.now()
  s.setUserPlans('u1', [a.id, `${a.id}#2`])
  const rows = []
  const usageRepo = fakeUsage(rows)
  const gate = (keyPlanIds = []) => userPlanGate(s, 'u1', { model: 'claude-opus-5-5', keyPlanIds, usageRepo, now })

  const first = gate()
  assert.equal(first.ok, true)
  assert.equal(first.plan_key, a.id, 'copy 1 keeps the bare plan id, same as before slots existed')
  // Copy 1's 5h window is full ($10 of $10): the next request goes to copy 2.
  rows.push({ user_id: 'u1', plan_id: a.id, cost: 10, at: now - 60e3 })
  const second = gate()
  assert.equal(second.ok, true)
  assert.equal(second.plan_key, `${a.id}#2`)
  assert.equal(second.plan.name, '高级版 · 第 2 份')
  // A key bound to the plan draws on both copies.
  assert.equal(gate([a.id]).plan_key, `${a.id}#2`)
  // Both full: denied with the first copy's reason.
  rows.push({ user_id: 'u1', plan_id: `${a.id}#2`, cost: 10, at: now - 30e3 })
  const denied = gate()
  assert.equal(denied.ok, false)
  assert.equal(denied.limit_type, 'plan_5h')
  // Copy windows are timed separately.
  const status = s.listUserPlans('u1', { includeStatus: true, usageRepo, now })
  assert.deepEqual(status.map((p) => p.windows['5h'].used_usd), [10, 10])
})

test('a key can bind one copy: 「plan id#n」 draws on that copy only, the bare plan id on every copy', (t) => {
  const { s } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  const b = s.create({ name: '标准版', ...FIXED })
  const now = Date.now()
  s.setUserPlans('u1', [a.id, `${a.id}#2`, b.id])
  const rows = []
  const usageRepo = fakeUsage(rows)
  const gate = (keyPlanIds) => userPlanGate(s, 'u1', { model: 'claude-opus-5-5', keyPlanIds, usageRepo, now })

  assert.equal(keyPlanCopyId(a.id, 1), `${a.id}#1`, 'copy 1 is written with #1 in a key')
  assert.deepEqual(parseKeyPlanEntry(a.id), { plan_id: a.id, slot: null })
  assert.deepEqual(parseKeyPlanEntry(`${a.id}#2`), { plan_id: a.id, slot: 2 })
  assert.equal(parseKeyPlanEntry(`${a.id}#0`), null)
  assert.equal(keyBindsPlan([`${a.id}#2`], { id: a.id, slot: 1 }), false)
  assert.equal(keyBindsPlan([`${a.id}#2`], { id: a.id, slot: 2 }), true)
  assert.equal(keyBindsPlan([a.id], { id: a.id, slot: 2 }), true)

  // One key on copy 1, another on copy 2.
  assert.equal(gate([`${a.id}#1`]).plan_key, a.id)
  assert.equal(gate([`${a.id}#2`]).plan_key, `${a.id}#2`)
  // Copy 1's 5h window is full: the copy-1 key stops, the copy-2 key is untouched.
  rows.push({ user_id: 'u1', plan_id: a.id, cost: 10, at: now - 60e3 })
  const full = gate([`${a.id}#1`])
  assert.equal(full.ok, false)
  assert.equal(full.limit_type, 'plan_5h')
  assert.equal(gate([`${a.id}#2`]).plan_key, `${a.id}#2`)
  // A key bound the old way (bare plan id) still queues onto copy 2.
  assert.equal(gate([a.id]).plan_key, `${a.id}#2`)
  // Copy 1 + 标准版: copy 1 is full, so the request goes to 标准版, never to copy 2.
  assert.equal(gate([`${a.id}#1`, b.id]).plan_key, b.id)

  // The tenant expiry summary narrows the same way.
  assert.deepEqual(
    planExpirySummary(s, 'u1', { now, keyPlanIds: [`${a.id}#2`] }).items.map((p) => p.id),
    [`${a.id}#2`],
  )
  assert.deepEqual(
    planExpirySummary(s, 'u1', { now, keyPlanIds: [`${a.id}#1`, b.id] }).items.map((p) => p.id),
    [a.id, b.id],
  )

  // A key bound only to a copy the user no longer holds gets nothing (never「all plans」).
  s.setUserPlans('u1', [a.id, b.id])
  const gone = gate([`${a.id}#2`])
  assert.equal(gone.ok, false)
  assert.equal(gone.limit_type, 'plan_unbound')
})

test('one copy expires and is reclaimed on its own; the other copy keeps serving', (t) => {
  const { s } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  const now = Date.now()
  const past = new Date(now - 3600e3).toISOString()
  const future = new Date(now + 20 * 864e5).toISOString()
  s.setUserPlans('u1', [a.id, `${a.id}#2`], { expires: { [a.id]: past, [`${a.id}#2`]: future } })
  const usageRepo = fakeUsage([])
  const live = userPlanGate(s, 'u1', { model: 'claude-opus-5-5', usageRepo, now })
  assert.equal(live.plan_key, `${a.id}#2`)

  const out = s.reclaimExpiredPlans({ now })
  assert.deepEqual(out.map((r) => [r.user_id, r.blocked, r.plans.map((p) => [p.slot, p.name])]), [['u1', false, [[1, '高级版']]]])
  assert.deepEqual(s.listUserPlans('u1').map((p) => p.binding), [`${a.id}#2`])
  assert.equal(s.isPlanLapsed('u1'), false)

  // When the second copy ends too, the lapse names it as 第 2 份.
  s.reclaimExpiredPlans({ now: now + 21 * 864e5 })
  assert.equal(s.isPlanLapsed('u1'), true)
  assert.deepEqual(s.planLapse('u1').plans.map((p) => p.name).sort(), ['高级版', '高级版 · 第 2 份'])
})

test('tenant expiry summary lists each copy under its own key; a key bound to the plan sees both', (t) => {
  const { s } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  const b = s.create({ name: '标准版', ...FIXED })
  const now = Date.parse('2026-12-05T01:00:00Z')
  s.setUserPlans('u1', [a.id, `${a.id}#2`, b.id], {
    expires: { [a.id]: '2026-12-20T15:59:59Z', [`${a.id}#2`]: '2026-12-08T15:59:59Z', [b.id]: null },
  })
  const sum = planExpirySummary(s, 'u1', { now })
  assert.deepEqual(sum.items.map((p) => [p.id, p.plan_id, p.slot, p.name]), [
    [a.id, a.id, 1, '高级版'],
    [`${a.id}#2`, a.id, 2, '高级版 · 第 2 份'],
    [b.id, b.id, 1, '标准版'],
  ])
  assert.equal(sum.next_expiry.id, `${a.id}#2`)
  assert.equal(sum.next_expiry.name, '高级版 · 第 2 份')
  assert.deepEqual(
    planExpirySummary(s, 'u1', { now, keyPlanIds: [a.id] }).items.map((p) => p.id),
    [a.id, `${a.id}#2`],
  )
})

test('deleting a plan removes every copy and every copy\'s window', (t) => {
  const { s, db } = store(t)
  const a = s.create({ name: '高级版', ...FIXED })
  s.setUserPlans('u1', [a.id, `${a.id}#2`])
  s.setWindowCarry('u1', a.id, '5h', { startedAt: Date.now(), ratio: 0.1, from: Date.now() })
  s.setWindowCarry('u1', `${a.id}#2`, '5h', { startedAt: Date.now(), ratio: 0.2, from: Date.now() })
  assert.equal(s.remove(a.id), true)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_plans').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM plan_user_windows').get().n, 0)
})
