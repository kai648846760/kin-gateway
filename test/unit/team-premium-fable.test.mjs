import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { usageFromLimits, parseOfficialCcStats } from '../../src/lib/oauth/official-cc-stats.mjs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { PlanStore, planWindowStatus, accountWindowEstimate } from '../../src/lib/admin/plans.mjs'
import { accountReading, hasWeeklyFable } from '../../src/lib/admin/plan-calibration.mjs'

// Real shape of Claude Code 2.1.330's /usage report for a Team Premium seat.
const PREMIUM_LIMITS = {
  extra_usage: { currency: null, is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
  limits: [
    { group: 'session', kind: 'session', percent: 3, resets_at: '2026-11-28T11:19:59Z', scope: null },
    { group: 'weekly', kind: 'weekly_all', percent: 72, resets_at: '2026-11-30T13:59:59Z', scope: null },
    { group: 'weekly', kind: 'weekly_scoped', percent: 47, resets_at: '2026-11-30T13:59:59Z', scope: { model: { display_name: 'Fable' } } },
  ],
}

test('the Team Premium weekly Fable limit is parsed from the usage report', () => {
  const u = usageFromLimits(PREMIUM_LIMITS)
  assert.equal(u.seven_day.utilization, 0.72)
  assert.equal(u.seven_day_fable.utilization, 0.47)
  assert.equal(u.seven_day_fable.resets_at, '2026-11-30T13:59:59Z')
  assert.equal(u.seven_day_sonnet, null)
})

test('the text form of the report also yields the Fable week', () => {
  const text =
    'Current session: 3% used · resets Nov 28\nCurrent week (all models): 72% used · resets Nov 30\nCurrent week (Fable): 47% used · resets Nov 30'
  const parsed = parseOfficialCcStats(text)
  assert.equal(parsed.seven_day.utilization, 0.72)
  assert.equal(parsed.seven_day_fable.utilization, 0.47)
})

test('a plan aligned to a Team Premium account uses its 7-day Fable window', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-premium-'))
  const db = createDatabase({ dbPath: path.join(dir, 'p.db') })
  t.after(() => db.close?.())
  const store = new PlanStore({ db })
  const now = Date.parse('2026-11-28T08:00:00Z')
  const account = {
    account_id: 'acc-premium',
    vm_id: 'vm-02',
    email: 'premium@example.com',
    unified: {
      extra_usage: { is_enabled: false },
      seven_day_fable: { utilization: 0.47, reset: '2026-11-30T13:59:59Z', sampled_at: '2026-11-28T07:59:00Z' },
    },
  }
  assert.equal(hasWeeklyFable(account), true)
  const reading = accountReading(account, 'fable')
  assert.equal(reading.utilization, 0.47)
  const plan = store.create({ name: 'premium', mode_5h: 'fixed', limit_5h: 5, mode_7d: 'fixed', limit_7d: 10, mode_fable: 'auto', account_id_fable: 'acc-premium' })
  const accountsRepo = { get: (id) => (id === 'acc-premium' ? account : null) }
  const st = planWindowStatus(plan, 'fable', { userId: 'u1', accountsRepo, plansRepo: store, now })
  // Previously: extra usage disabled → "fable_disabled" (no quota at all).
  assert.notEqual(st.state, 'fable_disabled')
  assert.equal(st.utilization, 0.47)
  assert.equal(st.account_reset_at, '2026-11-30T13:59:59Z')
  const est = accountWindowEstimate(account, 'fable', { plansRepo: store, now })
  assert.equal(est.utilization, 0.47)
  assert.notEqual(est.enabled, false)
  // An account without the weekly window keeps the extra-usage rule.
  const standard = { account_id: 'acc-std', unified: { extra_usage: { is_enabled: false } } }
  assert.equal(accountWindowEstimate(standard, 'fable', { plansRepo: store, now }).enabled, false)
})
