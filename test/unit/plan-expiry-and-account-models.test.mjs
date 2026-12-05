import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import {
  PlanStore,
  calendarDaysLeft,
  formatPlanExpiryReport,
  planExpiryNotifyMessage,
  planExpirySummary,
  userPlanGate,
} from '../../src/lib/admin/plans.mjs'
import { accountSupportedModels } from '../../src/lib/admin/catalog-monitor.mjs'
import { slotAllowsModel } from '../../src/lib/pool/slot-model-gate.mjs'
import { normalizeNotifyConfig, mergeNotifyConfig, dispatchNotify } from '../../src/lib/admin/notify.mjs'

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-expiry-'))
  const db = createDatabase({ dbPath: path.join(dir, 'p.db') })
  t.after(() => db.close?.())
  return new PlanStore({ db })
}
const FIXED = { mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 }

test('user plans carry an expiry; expired ones drop out of the active list; omitted expiry is kept', (t) => {
  const s = store(t)
  const a = s.create({ name: 'A', ...FIXED })
  const b = s.create({ name: 'B', ...FIXED })
  const now = Date.now()
  const past = new Date(now - 3600e3).toISOString()
  const future = new Date(now + 10 * 86400e3).toISOString()
  s.setUserPlans('u1', [a.id, b.id], { expires: { [a.id]: past, [b.id]: future } })
  assert.deepEqual(s.listUserPlans('u1').map((p) => p.name), ['B'])
  const all = s.listUserPlans('u1', { includeExpired: true })
  assert.deepEqual(all.map((p) => [p.name, p.expired]), [['A', true], ['B', false]])
  assert.equal(all[1].days_left, 10)
  // Re-saving the list without expires keeps each plan's expiry.
  s.setUserPlans('u1', [b.id, a.id])
  assert.equal(s.listUserPlans('u1', { includeExpired: true }).find((p) => p.id === b.id).expires_at, new Date(future).toISOString())
  // null = permanent
  s.setUserPlans('u1', [b.id], { expires: { [b.id]: null } })
  assert.equal(s.listUserPlans('u1')[0].expires_at, null)
  assert.throws(() => s.setUserPlans('u1', [b.id], { expires: { [b.id]: 'not-a-date' } }), /到期时间无效/)
})

test('daily expiry report lists every user plan, expired and expiring first', (t) => {
  const s = store(t)
  const a = s.create({ name: '标准', ...FIXED })
  const b = s.create({ name: '高级', ...FIXED })
  const now = Date.parse('2026-11-28T01:00:00Z')
  s.setUserPlans('u1', [a.id], { expires: { [a.id]: '2026-11-30T15:59:59Z' } })
  s.setUserPlans('u2', [b.id], { expires: { [b.id]: '2026-11-27T15:59:59Z' } })
  s.setUserPlans('u3', [a.id], { expires: { [a.id]: null } })
  const names = { u1: 'alice', u2: 'bob', u3: 'carol' }
  const report = s.planExpiryReport({ now, usernameOf: (id) => names[id] })
  const text = formatPlanExpiryReport(report, { now, timeZone: 'Asia/Shanghai' })
  const lines = text.split('\n')
  assert.match(text, /3 位用户 · 3 个套餐 · 已过期 1 · 3 天内到期 1/)
  const body = lines.filter((l) => / · /.test(l) && /(到期|过期|永久)/.test(l) && !/位用户/.test(l))
  assert.match(body[0], /bob · 高级 · 已过期\(2026\/11\/27\)/)
  assert.match(body[1], /alice · 标准 · 还剩 2 天\(2026\/11\/30 到期\)/)
  assert.match(body[2], /carol · 标准 · 永久/)
})

test('notify config carries the daily expiry report settings', () => {
  const cfg = normalizeNotifyConfig({})
  assert.deepEqual(cfg.plan_expiry, { enabled: true, hour: 9, timezone: 'Asia/Shanghai' })
  const merged = mergeNotifyConfig(cfg, { plan_expiry: { hour: 21, timezone: 'Not/AZone' } })
  assert.equal(merged.plan_expiry.hour, 21)
  assert.equal(merged.plan_expiry.timezone, 'Asia/Shanghai')
})

test('an account supports only what its own catalog offers it', () => {
  const catalog = {
    extra_usage_enabled: false,
    models: [
      { id: 'claude-opus-5-5' },
      { id: 'claude-fable-5-2', billing: 'usage_credits' },
      { id: 'claude-haiku-4-5-20251001' },
    ],
  }
  // Team Standard: Fable needs usage credits and extra usage is off.
  assert.deepEqual(accountSupportedModels(catalog), ['claude-opus-5-5', 'claude-haiku-4-5-20251001'])
  // Team Premium (no usage_credits badge) or extra usage on: Fable is usable.
  assert.ok(accountSupportedModels({ ...catalog, extra_usage_enabled: true }).includes('claude-fable-5-2'))
  const standard = { id: 'vm-01', account_models: accountSupportedModels(catalog) }
  assert.deepEqual(slotAllowsModel({ vm: standard, model: 'claude-fable-5-2' }), { ok: false, reason: 'model_not_supported' })
  assert.equal(slotAllowsModel({ vm: standard, model: 'claude-opus-5-5' }).ok, true)
  // Alias resolves to the dated id the catalog lists.
  assert.equal(slotAllowsModel({ vm: standard, model: 'claude-haiku-4-5' }).ok, true)
  // No record yet → no restriction.
  assert.equal(slotAllowsModel({ vm: { id: 'vm-9' }, model: 'claude-fable-5-2' }).ok, true)
})

test('expired plans are reclaimed; a user left with none stays blocked until reassigned', (t) => {
  const s = store(t)
  const a = s.create({ name: '月卡', ...FIXED })
  const b = s.create({ name: '周卡', ...FIXED })
  const now = Date.now()
  const past = new Date(now - 60e3).toISOString()
  const future = new Date(now + 5 * 86400e3).toISOString()
  s.setUserPlans('u1', [a.id, b.id], { expires: { [a.id]: past, [b.id]: future } })
  s.setUserPlans('u2', [a.id], { expires: { [a.id]: past } })
  s.setUserPlans('u3', [b.id], { expires: { [b.id]: null } })

  const out = s.reclaimExpiredPlans({ now })
  assert.deepEqual(
    out.map((r) => [r.user_id, r.plans.map((p) => p.name), r.blocked]).sort(),
    [
      ['u1', ['月卡'], false],
      ['u2', ['月卡'], true],
    ],
  )
  // u1 keeps the plan that has not expired; u2 has none left but is blocked, not unlimited.
  assert.deepEqual(s.listUserPlans('u1', { includeExpired: true }).map((p) => p.name), ['周卡'])
  assert.equal(s.listUserPlans('u2', { includeExpired: true }).length, 0)
  assert.equal(s.isPlanLapsed('u1'), false)
  assert.equal(s.isPlanLapsed('u2'), true)
  assert.equal(s.isPlanLapsed('u3'), false)
  assert.equal(s.planLapse('u2').plans[0].name, '月卡')
  // Second sweep is a no-op.
  assert.deepEqual(s.reclaimExpiredPlans({ now }), [])

  // Saving the user with no plans keeps the block; an explicit lift or a new plan clears it.
  s.setUserPlans('u2', [])
  assert.equal(s.isPlanLapsed('u2'), true)
  s.setUserPlans('u2', [b.id], { expires: { [b.id]: future } })
  assert.equal(s.isPlanLapsed('u2'), false)
  assert.equal(s.planLapse('u2'), null)
  s.setUserPlans('u2', [], {})
  assert.equal(s.isPlanLapsed('u2'), false, 'removing plans by hand after a reassignment = unlimited again')

  s.setUserPlans('u4', [a.id], { expires: { [a.id]: past } })
  s.reclaimExpiredPlans({ now })
  s.setUserPlans('u4', [], { clearLapse: true })
  assert.equal(s.isPlanLapsed('u4'), false)
})

test('the daily report lists users whose plans were all reclaimed', (t) => {
  const s = store(t)
  const a = s.create({ name: '月卡', ...FIXED })
  const now = Date.parse('2026-11-28T01:00:00Z')
  s.setUserPlans('u1', [a.id], { expires: { [a.id]: '2026-11-27T15:59:59Z' } })
  s.reclaimExpiredPlans({ now })
  const report = s.planExpiryReport({ now, usernameOf: (id) => ({ u1: 'dave' })[id] })
  assert.equal(report.length, 1)
  assert.equal(report[0].lapsed, true)
  const text = formatPlanExpiryReport(report, { now, timeZone: 'Asia/Shanghai' })
  assert.match(text, /dave · 月卡 · 已过期\(2026\/11\/27\),所有 Key 不可用/)
})

test('the expiry report reaches Telegram / WeCom as the full per-user countdown, not a bare "KIN"', async (t) => {
  const s = store(t)
  const a = s.create({ name: '标准', ...FIXED })
  const b = s.create({ name: '高级', ...FIXED })
  const now = Date.parse('2026-11-28T01:00:00Z')
  s.setUserPlans('u1', [a.id], { expires: { [a.id]: '2026-12-27T15:59:59Z' } })
  s.setUserPlans('u2', [b.id], { expires: { [b.id]: '2026-11-30T15:59:59Z' } })
  const names = { u1: 'alice', u2: 'bob' }
  const report = s.planExpiryReport({ now, usernameOf: (id) => names[id] })
  const message = planExpiryNotifyMessage(report, { now, timeZone: 'Asia/Shanghai' })
  assert.equal(message.title, '每日套餐到期')
  const sent = []
  const fetch = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) })
    return new Response(JSON.stringify(url.includes('qyapi') ? { errcode: 0 } : { ok: true }), { status: 200 })
  }
  const cfg = {
    telegram: { enabled: true, bot_token: '123:abc', chat_id: '42' },
    wecom: { enabled: true, webhook: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=k-123456789' },
  }
  const out = await dispatchNotify(cfg, message, { fetch })
  assert.equal(out.ok, true, JSON.stringify(out))
  const tg = sent.find((x) => x.url.includes('api.telegram.org')).body.text
  const wc = sent.find((x) => x.url.includes('qyapi')).body.text.content
  for (const text of [tg, wc]) {
    assert.notEqual(text, 'KIN')
    assert.match(text, /【KIN】每日套餐到期/)
    assert.match(text, /bob · 高级 · 还剩 2 天\(2026\/11\/30 到期\)/)
    assert.match(text, /alice · 标准 · 还剩 29 天\(2026\/12\/27 到期\)/)
    assert.match(text, /2026\/11\/28 09:00 北京时间/)
  }
  // bob (3 days left) is listed before alice (30 days)
  assert.ok(tg.indexOf('bob') < tg.indexOf('alice'))

  // A plain string still goes out as the full text (title = first line).
  sent.length = 0
  await dispatchNotify({ telegram: cfg.telegram }, '【KIN】测试\n\n第二行', { fetch })
  assert.equal(sent[0].body.text, '【KIN】测试\n\n第二行')
})

test('a very long expiry report is cut to fit one Telegram message', async (t) => {
  const report = Array.from({ length: 300 }, (_, i) => ({
    user_id: `u${i}`,
    username: `user-${String(i).padStart(3, '0')}`,
    plans: [{ plan_id: 'p', name: '标准月卡', expires_at: '2026-12-27T15:59:59Z', expired: false, days_left: 30 }],
  }))
  const message = planExpiryNotifyMessage(report, { now: Date.parse('2026-11-28T01:00:00Z') })
  assert.ok(message.text.length > 4096)
  let body
  const fetch = async (url, init) => {
    body = JSON.parse(init.body)
    return new Response('{"ok":true}', { status: 200 })
  }
  await dispatchNotify({ telegram: { enabled: true, bot_token: '1:x', chat_id: '1' } }, message, { fetch })
  assert.ok(Array.from(body.text).length <= 4096)
  assert.match(body.text, /…$/)
})

test('an empty expiry report says no user has a plan', () => {
  const m = planExpiryNotifyMessage([], { now: Date.parse('2026-11-28T01:00:00Z') })
  assert.match(m.text, /当前没有用户绑定套餐/)
})

test('days left are calendar days in Beijing time; the last day reads 今天到期', (t) => {
  const now = Date.parse('2026-11-28T14:30:00Z') // 22:30 北京时间
  assert.equal(calendarDaysLeft(Date.parse('2026-12-28T15:59:59Z'), now), 30, '1 个月 = 30 天,不是 31')
  assert.equal(calendarDaysLeft(Date.parse('2026-11-28T15:59:59Z'), now), 0)
  assert.equal(calendarDaysLeft(Date.parse('2026-11-29T15:59:59Z'), now), 1)
  const s = store(t)
  const a = s.create({ name: '月卡', ...FIXED })
  s.setUserPlans('u1', [a.id], { expires: { [a.id]: '2026-11-28T15:59:59Z' } })
  const report = s.planExpiryReport({ now, usernameOf: () => 'erin' })
  assert.equal(report[0].plans[0].days_left, 0)
  assert.match(formatPlanExpiryReport(report, { now }), /⚠️ erin · 月卡 · 今天到期\(2026\/11\/28\)/)
})

test('plan expiry summary gives tenants names and dates only: soonest running plan, then lapsed', (t) => {
  const s = store(t)
  const a = s.create({ name: '标准', ...FIXED })
  const b = s.create({ name: '高级', ...FIXED })
  const now = Date.parse('2026-11-28T01:00:00Z')
  s.setUserPlans('u1', [a.id, b.id], {
    expires: { [a.id]: '2026-12-10T15:59:59.000Z', [b.id]: '2026-12-02T15:59:59.000Z' },
  })
  const sum = planExpirySummary(s, 'u1', { now })
  assert.equal(sum.expired, false)
  assert.equal(sum.next_expiry.name, '高级', 'the soonest plan is the one that ends the quota first')
  assert.equal(sum.next_expiry.days_left, 4)
  assert.deepEqual(sum.items.map((p) => p.name), ['标准', '高级'])
  // A key bound to one plan only sees that plan.
  assert.deepEqual(planExpirySummary(s, 'u1', { now, keyPlanIds: [a.id] }).items.map((p) => p.name), ['标准'])
  // No plans and no lapse = unlimited: nothing to show.
  assert.equal(planExpirySummary(s, 'nobody', { now }), null)
  assert.equal(planExpirySummary(s, 'u1', { now, keyPlanIds: ['plan_missing'] }).next_expiry, null)
  // All reclaimed: still names what ended, and says the quota is gone.
  s.reclaimExpiredPlans({ now: Date.parse('2026-12-11T00:00:00Z') })
  const lapsed = planExpirySummary(s, 'u1', { now: Date.parse('2026-12-11T00:00:00Z') })
  assert.equal(lapsed.expired, true)
  assert.equal(lapsed.next_expiry, null)
  assert.deepEqual(lapsed.items.map((p) => p.name).sort(), ['标准', '高级'])
})

test('all plans expired: every key of the user gets 402 plan_expired, including keys bound to plans; unticking the expired plan keeps the block', (t) => {
  const s = store(t)
  const a = s.create({ name: 'A', ...FIXED })
  const b = s.create({ name: 'B', ...FIXED })
  const now = Date.now()
  const past = new Date(now - 3600e3).toISOString()
  const future = new Date(now + 5 * 864e5).toISOString()
  const usageRepo = { sumUserCost: () => 0, firstUserPlanCostMs: () => null }
  const gate = (uid, keyPlanIds = []) => userPlanGate(s, uid, { model: 'claude-opus-5-5', keyPlanIds, usageRepo })

  // Expired but not yet swept: blocked for a plain key and for a key bound to the plan.
  s.setUserPlans('u1', [a.id, b.id], { expires: { [a.id]: past, [b.id]: past } })
  for (const keyPlans of [[], [a.id], [b.id]]) {
    const d = gate('u1', keyPlans)
    assert.equal(d.ok, false)
    assert.equal(d.status, 402)
    assert.equal(d.limit_type, 'plan_expired')
    assert.equal(d.message, '套餐已过期')
    assert.equal(d.body.error.limit_type, 'plan_expired')
  }
  // Swept by the expiry tick: still blocked.
  s.reclaimExpiredPlans({ now })
  assert.equal(s.isPlanLapsed('u1'), true)
  assert.equal(gate('u1').limit_type, 'plan_expired')
  assert.equal(gate('u1', [a.id]).limit_type, 'plan_expired')

  // Admin unticks the expired plan before the sweep (saves with no plans): must not become unlimited.
  s.setUserPlans('u2', [a.id], { expires: { [a.id]: past } })
  s.setUserPlans('u2', [])
  assert.equal(s.isPlanLapsed('u2'), true)
  assert.equal(gate('u2').limit_type, 'plan_expired')
  assert.deepEqual(s.planLapse('u2').plans.map((p) => p.name), ['A'])
  // Only the explicit "改为不限额" (clearLapse) or a new plan lifts it.
  s.setUserPlans('u2', [], { clearLapse: true })
  assert.equal(gate('u2').ok, true)

  // One plan still running: requests go to it.
  s.setUserPlans('u3', [a.id, b.id], { expires: { [a.id]: past, [b.id]: future } })
  const ok = gate('u3')
  assert.equal(ok.ok, true)
  assert.equal(ok.plan.id, b.id)
  // A key bound only to the expired plan draws on nothing.
  assert.equal(gate('u3', [a.id]).limit_type, 'plan_unbound')

  // Removing running plans by hand is still "unlimited" (no expired plan was dropped).
  s.setUserPlans('u4', [b.id], { expires: { [b.id]: future } })
  s.setUserPlans('u4', [])
  assert.equal(s.isPlanLapsed('u4'), false)
  assert.equal(gate('u4').ok, true)
})
