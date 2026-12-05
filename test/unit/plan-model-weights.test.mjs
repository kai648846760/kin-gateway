import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'
import { logCliCalls } from '../../src/lib/admin/cli-calls.mjs'
import {
  DEFAULT_PLAN_WEIGHTS,
  PlanStore,
  assertPlanAvailable,
  planModelFamily,
  planWeightForModel,
  planWindowStatus,
} from '../../src/lib/admin/plans.mjs'
import { planWeightsOf } from '../../src/lib/admin/plan-weights.mjs'

const FIXED = { mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000 }
const SINCE = '1970-01-01T00:00:00.000Z'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plan-weights-'))
  const db = createDatabase({ dbPath: path.join(dir, 'p.db') })
  t.after(() => {
    db.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  return { db, store: new PlanStore({ db }), repo: new UsageLogsRepo(db) }
}

let seq = 0
/** One finished request row: cost in USD, plan_weight as the gateway would have written it. */
function row(repo, { model, cost, planId = 'p1', weight = null, at = new Date().toISOString() }) {
  seq += 1
  repo.insertSummary({
    id: `log_w${seq}`,
    request_id: `req-w${seq}`,
    created_at: at,
    method: 'POST',
    path: '/v1/messages',
    model,
    status: 200,
    user_id: 'u1',
    plan_id: planId,
    plan_weight: weight,
    total_cost: cost,
  })
}

test('model families: Fable by its id prefix (same as the usage SQL), then Haiku / Sonnet / Opus, else other', () => {
  assert.equal(planModelFamily('claude-fable-5-2'), 'fable')
  assert.equal(planModelFamily('claude-haiku-5-5'), 'haiku')
  assert.equal(planModelFamily('claude-haiku-4-5-20251001'), 'haiku')
  assert.equal(planModelFamily('claude-sonnet-5-5[1m]'), 'sonnet')
  assert.equal(planModelFamily('claude-opus-5-5'), 'opus')
  assert.equal(planModelFamily('gpt-6-sol'), 'other')
  assert.equal(planModelFamily(''), 'other')
  assert.deepEqual(DEFAULT_PLAN_WEIGHTS, { opus: 1, sonnet: 2, haiku: 40, fable: 3, other: 1 })
  const w = planWeightsOf({ haiku: 10 })
  assert.equal(planWeightForModel(w, 'claude-haiku-5-5'), 10)
  assert.equal(planWeightForModel(w, 'claude-sonnet-5-5'), 2)
  assert.equal(planWeightForModel(w, 'claude-fable-5-2'), 3)
  assert.equal(planWeightForModel(null, 'claude-opus-5-5'), null, 'no table → no weight (legacy rule applies)')
  // Bad stored values fall back to the default, never to 0 / NaN.
  assert.deepEqual(planWeightsOf('{"opus":"x","sonnet":-1,"haiku":101}'), DEFAULT_PLAN_WEIGHTS)
  assert.deepEqual(planWeightsOf('not json'), DEFAULT_PLAN_WEIGHTS)
})

test('a plan stores its coefficients: defaults 1 / 2 / 40 / 3 / 1, partial edits keep the rest, Fable stays in step with fable_7d_weight', (t) => {
  const { store } = fixture(t)
  const plain = store.create({ name: '默认', ...FIXED })
  assert.deepEqual(plain.model_weights, DEFAULT_PLAN_WEIGHTS)
  assert.equal(plain.fable_7d_weight, 3)

  const custom = store.create({ name: '自定义', ...FIXED, model_weights: { haiku: 20, sonnet: 1.5 }, fable_7d_weight: 2 })
  assert.deepEqual(store.get(custom.id).model_weights, { opus: 1, sonnet: 1.5, haiku: 20, fable: 2, other: 1 }, 'read back from the database')

  const edited = store.update(custom.id, { model_weights: { opus: 0.5, fable: 4 } })
  assert.deepEqual(edited.model_weights, { opus: 0.5, sonnet: 1.5, haiku: 20, fable: 4, other: 1 })
  assert.equal(edited.fable_7d_weight, 4, 'the Fable cell is the 7-day multiplier')
  assert.equal(store.update(custom.id, { fable_7d_weight: 1 }).model_weights.fable, 1, 'the old field still works')
  assert.deepEqual(store.update(custom.id, { notes: 'x' }).model_weights, { opus: 0.5, sonnet: 1.5, haiku: 20, fable: 1, other: 1 })
  assert.equal(store.update(custom.id, { model_weights: { haiku: 12.345 } }).model_weights.haiku, 12.35)

  assert.throws(() => store.update(custom.id, { model_weights: { haiku: 101 } }), /Haiku 的系数需在 0 到 100 之间/)
  assert.throws(() => store.update(custom.id, { model_weights: { other: 'abc' } }), /其他模型 的系数/)
  assert.throws(() => store.create({ name: '坏', ...FIXED, model_weights: [1, 2] }), /格式不对/)
  assert.equal(store.get(custom.id).model_weights.haiku, 12.35, 'a rejected edit changes nothing')
})

test('a plan saved before coefficients existed (model_weights NULL) reads as the defaults', (t) => {
  const { db, store } = fixture(t)
  const p = store.create({ name: '老套餐', ...FIXED, fable_7d_weight: 2 })
  db.prepare('UPDATE plans SET model_weights = NULL WHERE id = ?').run(p.id)
  assert.deepEqual(store.get(p.id).model_weights, { ...DEFAULT_PLAN_WEIGHTS, fable: 2 })
})

test('window spend = cost × the coefficient each row was charged at; rows without one keep the old rule', (t) => {
  const { repo } = fixture(t)
  row(repo, { model: 'claude-opus-5-5', cost: 1, weight: 1 })
  row(repo, { model: 'claude-sonnet-5-5', cost: 1, weight: 2 })
  row(repo, { model: 'claude-haiku-5-5', cost: 0.5, weight: 40 })
  row(repo, { model: 'claude-fable-5-2', cost: 2, weight: 3 })
  // Before the release: no coefficient on the row.
  row(repo, { model: 'claude-haiku-5-5', cost: 1, weight: null })
  row(repo, { model: 'claude-fable-5-2', cost: 1, weight: null })
  // Another plan's rows never count.
  row(repo, { model: 'claude-opus-5-5', cost: 100, weight: 1, planId: 'p2' })

  const sum = (opts) => repo.sumUserCost('u1', SINCE, { planId: 'p1', ...opts })
  // 5h: non-Fable only, each at its own weight; the old Haiku row at × 1.
  assert.equal(sum({ excludeFable: true }), 1 + 2 + 20 + 1)
  // 7d: everything; the old Fable row at the plan's current Fable multiplier.
  assert.equal(sum({ fableWeight: 3 }), 1 + 2 + 20 + 6 + 1 + 3)
  assert.equal(sum({ fableWeight: 0 }), 1 + 2 + 20 + 6 + 1 + 0, 'multiplier 0 → old Fable rows do not count; new rows keep theirs')
  // Fable window: Fable rows at list price.
  assert.equal(sum({ fableOnly: true }), 3)
})

test('the gate charges Haiku at its coefficient: $2.50 of Haiku fills a $100 5-hour window', (t) => {
  const { store, repo } = fixture(t)
  const plan = store.create({ name: '标准', ...FIXED })
  store.setUserPlans('u1', [plan.id])
  row(repo, { model: 'claude-haiku-5-5', cost: 2.5, weight: planWeightForModel(plan.model_weights, 'claude-haiku-5-5'), planId: plan.id })
  const st = planWindowStatus(plan, '5h', { userId: 'u1', usageRepo: repo })
  assert.equal(st.used, 100)
  const deny = assertPlanAvailable(plan, 'u1', { model: 'claude-opus-5-5', usageRepo: repo })
  assert.equal(deny.ok, false)
  assert.equal(deny.limit_type, 'plan_5h')
  // Fable does not use the 5-hour window, so it still passes (7d has 100 of 1000 used).
  assert.equal(assertPlanAvailable(plan, 'u1', { model: 'claude-fable-5-2', usageRepo: repo }).ok, true)
})

test('changing a coefficient only affects later requests', (t) => {
  const { store, repo } = fixture(t)
  const plan = store.create({ name: '标准', ...FIXED })
  row(repo, { model: 'claude-haiku-5-5', cost: 1, weight: planWeightForModel(plan.model_weights, 'claude-haiku-5-5'), planId: plan.id })
  const cheaper = store.update(plan.id, { model_weights: { haiku: 10 } })
  row(repo, { model: 'claude-haiku-5-5', cost: 1, weight: planWeightForModel(cheaper.model_weights, 'claude-haiku-5-5'), planId: plan.id })
  assert.equal(planWindowStatus(cheaper, '5h', { userId: 'u1', usageRepo: repo }).used, 40 + 10)
})

test('the request log writes the coefficient of the plan the request was charged to, by the row\'s own model', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plan-weights-log-'))
  const log = new RequestLogStore({ dataDir: dir, mode: 'normal' })
  const finish = (extra) => {
    const ctx = log.start({ method: 'POST', headers: {}, socket: {} }, { protocol: 'anthropic.messages', pathName: '/v1/messages' })
    return log.finish(ctx, { status: 200, user_id: 'u1', ...extra })
  }
  const weights = { ...DEFAULT_PLAN_WEIGHTS, haiku: 25 }
  assert.equal(finish({ model: 'claude-haiku-5-5', plan_id: 'p1', plan_weights: weights }).plan_weight, 25)
  assert.equal(finish({ model: 'claude-fable-5-2', plan_id: 'p1', plan_weights: weights }).plan_weight, 3)
  assert.equal(finish({ model: 'claude-opus-5-5', plan_id: null, plan_weights: weights }).plan_weight, null, 'not charged to a plan')
  assert.equal(finish({ model: 'claude-opus-5-5', plan_id: 'p1' }).plan_weight, null, 'no table → legacy rule')
  fs.rmSync(dir, { recursive: true, force: true })
})

test("the CLI's own calls beside a request are charged at the plan's coefficient for their model", (t) => {
  const { repo } = fixture(t)
  const written = logCliCalls({
    repo,
    parent: {
      request_id: 'req-parent',
      model: 'claude-sonnet-5-5',
      upstream_model: 'claude-sonnet-5-5',
      api_key_id: 'k1',
      user_id: 'u1',
      plan_id: 'p1',
      plan_weights: { ...DEFAULT_PLAN_WEIGHTS },
    },
    calls: [{ class: 'summary-extraction', path: '/v1/messages', usage: { input_tokens: 1000, output_tokens: 10 } }],
  })
  assert.equal(written.length, 1)
  assert.equal(written[0].plan_weight, 2)
  assert.equal(repo.sumUserCost('u1', SINCE, { planId: 'p1', excludeFable: true }), written[0].total_cost * 2)
})

test('a request that passes the plan gate carries the plan\'s coefficient table into its log rows', async (t) => {
  const { planAttributionOf } = await import('../../src/lib/protocol/handle-protocol.mjs')
  const { userPlanGate } = await import('../../src/lib/admin/plans.mjs')
  const { store, repo } = fixture(t)
  const a = store.create({ name: '高级', ...FIXED, model_weights: { haiku: 30 } })
  store.setUserPlans('u1', [a.id, `${a.id}#2`])
  const gate = userPlanGate(store, 'u1', { model: 'claude-haiku-5-5', usageRepo: repo })
  assert.deepEqual(planAttributionOf(gate), {
    plan_id: a.id,
    plan_weights: { opus: 1, sonnet: 2, haiku: 30, fable: 3, other: 1 },
  })
  // Copy 2 is the same plan: same coefficients, its own attribution key.
  row(repo, { model: 'claude-haiku-5-5', cost: 100, weight: 30, planId: a.id })
  const second = planAttributionOf(userPlanGate(store, 'u1', { model: 'claude-haiku-5-5', usageRepo: repo }))
  assert.equal(second.plan_id, `${a.id}#2`)
  assert.equal(second.plan_weights.haiku, 30)
  assert.equal(planAttributionOf({ ok: true, plan: null }), null)
})
