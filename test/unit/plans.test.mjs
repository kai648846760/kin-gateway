import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { cleanCrossings, pooledCap, seriesCap, weightedQuantile, windowCrossings } from '../../src/lib/admin/plan-calibration.mjs'

/** 单个窗口推算 + 汇总(正式 / 初步),替代旧的 bestCapEstimate。 */
function estimate(points, rows, opts) {
  const one = seriesCap(windowCrossings(points, rows, opts))
  return { series: one, pooled: pooledCap(one ? [one] : []) }
}
import { UsageLogsRepo } from '../../src/lib/db/repos/usage-logs-repo.mjs'
import {
  PLAN_FABLE_7D_WEIGHT,
  PlanStore,
  accountWindowEstimate,
  assertPlanAvailable,
  isFableModel,
  makePlanGateErrorBody,
  planWindowStatus,
  plansForKey,
} from '../../src/lib/admin/plans.mjs'

function store(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plans-'))
  const db = createDatabase({ dbPath: path.join(dir, 'plans.db') })
  t.after(() => db.close?.())
  return new PlanStore({ db })
}

const FIXED = { name: '基础', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 }

/** 按模型分开的花费:fable = Fable 模型的花费,others = 其他模型;7d 查询带 fableWeight 时按倍数加总。 */
function splitCost(fable, others) {
  return {
    sumUserCost: (uid, since, opts = {}) =>
      opts.fableOnly ? fable : opts.excludeFable ? others : others + (opts.fableWeight ?? 1) * fable,
    sumVmCost: () => 0,
  }
}

function usageRepo({ user5h = 0, user7d = 0, vm = 0 } = {}) {
  return {
    sumUserCost: (userId, since) => (since.length > 0 && String(since) > new Date(Date.now() - 6 * 3600e3).toISOString() ? user5h : user7d),
    sumVmCost: () => vm,
  }
}

test('创建:名称必填且唯一,固定额度必须 >0,自动必须选账号', (t) => {
  const s = store(t)
  const p = s.create(FIXED)
  assert.equal(p.mode_5h, 'fixed')
  assert.equal(p.limit_7d, 100)
  assert.throws(() => s.create({ ...FIXED }), /套餐名称已存在/)
  assert.throws(() => s.create({ name: '', limit_5h: 1, mode_7d: 'fixed', limit_7d: 1 }), /套餐名称/)
  assert.throws(() => s.create({ ...FIXED, name: '零额度', limit_5h: 0 }), /大于 0/)
  assert.throws(() => s.create({ name: 'a', mode_5h: 'auto', account_id_5h: '', mode_7d: 'fixed', limit_7d: 1 }), /选择套餐类型/)
  const auto = s.create({ name: '自动', mode_5h: 'auto', account_id_5h: 'acc-1', mode_7d: 'auto', account_id_7d: 'acc-1' })
  assert.equal(auto.mode_5h, 'auto')
  const listed = s.list().map((x) => x.name).sort()
  assert.deepEqual(listed, ['基础', '自动'])
})

test('更新:改名、切换模式、不存在返回 null', (t) => {
  const s = store(t)
  const p = s.create(FIXED)
  const renamed = s.update(p.id, { name: '高级', mode_5h: 'auto', account_id_5h: 'acc-9' })
  assert.equal(renamed.name, '高级')
  assert.equal(renamed.mode_5h, 'auto')
  assert.equal(renamed.account_id_5h, 'acc-9')
  assert.throws(() => s.update(p.id, { mode_7d: 'auto', account_id_7d: '' }), /选择套餐类型/)
  assert.equal(s.update('missing', { name: 'x' }), null)
})

test('fixed 窗口:5h 或 7d 任一剩余不足 1% 即拒绝,错误码 plan_quota_exhausted', (t) => {
  const s = store(t)
  const p = s.create(FIXED)
  const ok = assertPlanAvailable(p, 'u1', { usageRepo: usageRepo({ user5h: 5, user7d: 50 }) })
  assert.equal(ok.ok, true)
  const deny5h = assertPlanAvailable(p, 'u1', { usageRepo: usageRepo({ user5h: 9.95, user7d: 1 }) })
  assert.equal(deny5h.ok, false)
  assert.equal(deny5h.limit_type, 'plan_5h')
  assert.equal(deny5h.message, '当前额度不足')
  const deny7d = assertPlanAvailable(p, 'u1', { usageRepo: usageRepo({ user5h: 1, user7d: 99.9 }) })
  assert.equal(deny7d.ok, false)
  assert.equal(deny7d.limit_type, 'plan_7d')
  const err = makePlanGateErrorBody(deny5h)
  assert.equal(err.status, 402)
  assert.equal(err.body.error.code, 'plan_quota_exhausted')
  assert.equal(err.body.error.message, '当前额度不足')
})

const H = 3600e3
const MIN = 60e3

test('阶段反推:你的例子——网关花 $10、账号显示 20% → 正好 $50', () => {
  const ws = 1_000_000_000_000
  const rows = [{ start: ws + 10 * MIN, end: ws + 11 * MIN, cost: 10 }]
  // 30 分钟内就读到 20%:网关从窗口开头就在看,窗口起点可当 0% 读数。
  const { pooled } = estimate([{ u: 0.2, first: ws + 30 * MIN }], rows, { windowStart: ws, windowMs: 5 * H })
  assert.ok(Math.abs(pooled.cap - 50) < 1e-9, JSON.stringify(pooled))
  assert.equal(pooled.quality, 'solid')
})

test('阶段反推:网关外的基线用量被抵消(旧算法会把总额算成十分之一)', () => {
  const ws = 1_000_000_000_000
  // 网关接入时账号已被直接使用到 34%(网关只记录到 $2);之后网关花 $10,账号涨到 44%。
  const rows = [
    { start: ws + 1 * H, end: ws + 1 * H + MIN, cost: 2 },
    { start: ws + 3 * H, end: ws + 3 * H + 5 * MIN, cost: 10 },
  ]
  const points = [
    { u: 0.34, first: ws + 2 * H, last: ws + 2.5 * H },
    { u: 0.44, first: ws + 4 * H, last: ws + 4.5 * H },
  ]
  const { series, pooled } = estimate(points, rows, { windowStart: ws })
  // 旧算法:12 / 0.44 = $27;34%→44%:10 / 0.10 = $100。
  assert.ok(Math.abs(pooled.cap - 100) < 1e-9, JSON.stringify(pooled))
  assert.equal(series.from, ws + 2 * H, '跨越点取该比例最早出现的时刻')
})

test('阶段反推回归(temp 被误判打满):读数紧跟在请求之后,刚结束的请求必须计入', () => {
  // 线上 19:45 读数 0%;temp 19:49:48 起连发请求共 $0.071 在 19:50:13 前结束;19:50:13 读数 2%。
  const ws = Date.parse('2026-11-27T19:20:00Z')
  const at = (hms) => Date.parse(`2026-11-27T${hms}Z`)
  const rows = [
    { start: at('19:23:49'), end: at('19:23:53'), cost: 0.00047 },
    { start: at('19:49:48'), end: at('19:50:10'), cost: 0.071 },
    { start: at('19:50:15'), end: at('19:50:21'), cost: 0.026 }, // 读数之后才开始
  ]
  const points = [
    { u: 0, first: at('19:24:12'), last: at('19:45:04') },
    { u: 0.02, first: at('19:50:13'), last: at('19:50:13') },
  ]
  const { pooled } = estimate(points, rows, { windowStart: ws })
  assert.equal(pooled.quality, 'provisional', '2 个百分点不够正式推算')
  // 0% 读数(19:24)→ 2%(19:50:13)之间花了 $0.071:0.071 / 0.02,按 2/(2+1) 打折 ≈ $2.37
  // (上一版用 2 分钟余量排除了这 $0.071,得出 $0.0158;19:50:15 才开始的请求不算)
  assert.ok(Math.abs(pooled.cap - 0.071 / 0.03) < 1e-6, JSON.stringify(pooled))
})

test('阶段反推:比例没涨不出样本;0.29 − 0.28 的浮点误差仍算 1 个百分点', () => {
  const ws = 1_000_000_000_000
  const t = ws + 2 * H
  const rows = [{ start: ws + MIN, end: ws + 2 * MIN, cost: 4 }]
  assert.equal(estimate([{ u: 0, first: t }], rows, { windowStart: ws }).pooled, null)
  const step = estimate(
    [{ u: 0.28, first: ws + H }, { u: 0.29, first: ws + 3 * H }],
    [{ start: ws + 2 * H, end: ws + 2 * H + MIN, cost: 1 }],
    { windowStart: ws },
  )
  assert.ok(step.pooled && Math.abs(step.pooled.cap - 1 / 0.02) < 1e-6, JSON.stringify(step))
})

function calAccount({ u5 = 0.2, u7 = 0.1, at, reset5, reset7 } = {}) {
  const sampled = new Date(at).toISOString()
  return {
    account_id: 'acc-1',
    vm_id: 'vm-01',
    name: 'owner@example.com',
    unified: {
      headers: {
        '5h': { utilization: u5, reset: new Date(reset5).toISOString(), status: 'allowed', sampled_at: sampled },
        '7d': { utilization: u7, reset: new Date(reset7).toISOString(), status: 'allowed', sampled_at: sampled },
        sampled_at: sampled,
      },
    },
  }
}

test('校准落库:按账号共用,读数变化时重算;重新校准清零', (t) => {
  const s = store(t)
  const now = Date.now()
  const reset5 = now + 1 * H // 5h 窗口起点 = now − 4h
  const reset7 = now + 3 * 24 * H
  const ws5 = reset5 - 5 * H
  const rows = [
    { start: ws5 + 10 * MIN, end: ws5 + 11 * MIN, cost: 3 },
    { start: ws5 + 2 * H, end: ws5 + 2 * H + MIN, cost: 10 },
  ]
  const repo = { listVmSpendRows: (vm, since) => rows.filter((r) => r.start >= Date.parse(since)) }
  // 第一次读数:窗口过去 1 小时才读到 30%(网关只花了 $3,其余是接入前的用量)。
  // 窗口起点不能当 0% 读数(旧规则得出 3/0.30 = $10,实际总额是 $100,低估 10 倍),
  // 只有一个读数时没有阶段,不出推算。
  s.observeAccount(calAccount({ u5: 0.3, at: ws5 + 1 * H, reset5, reset7 }), { usageRepo: repo, now })
  assert.equal(s.getCalibration('acc-1', '5h'), null)
  // 第二次读数:网关再花 $10,账号涨到 40% → 阶段 30%→40%:10 / 0.10 = $100
  s.observeAccount(calAccount({ u5: 0.4, at: ws5 + 3 * H, reset5, reset7 }), { usageRepo: repo, now })
  const second = s.getCalibration('acc-1', '5h')
  assert.ok(Math.abs(second.cap_usd - 100) < 1e-3, JSON.stringify(second))
  assert.ok(Math.abs(second.basis_util - 0.1) < 1e-9)
  // 同一读数重复观察不写库、不变化
  assert.equal(s.observeAccount(calAccount({ u5: 0.4, at: ws5 + 3 * H, reset5, reset7 }), { usageRepo: repo, now }), false)
  // 套餐状态直接用账号校准;用户花 $55 → 剩余 45%
  const plan = s.create({ name: '对齐', mode_5h: 'auto', account_id_5h: 'acc-1', mode_7d: 'fixed', limit_7d: 1000 })
  const st = planWindowStatus(plan, '5h', {
    userId: 'u1',
    accountsRepo: { get: () => calAccount({ u5: 0.4, at: ws5 + 3 * H, reset5, reset7 }) },
    usageRepo: { sumUserCost: () => 55 },
    plansRepo: s,
    now,
  })
  assert.equal(st.state, 'ok')
  assert.equal(st.calibration.quality, 'solid')
  assert.ok(Math.abs(st.used_ratio - 0.55) < 1e-3, JSON.stringify(st))
  assert.ok(Math.abs(st.remaining - 0.45) < 1e-3)
  assert.equal(accountWindowEstimate(calAccount({ u5: 0.4, at: now, reset5, reset7 }), '5h', { plansRepo: s }).estimate, second.cap_usd)
  s.resetCalibration('acc-1')
  assert.equal(s.getCalibration('acc-1', '5h'), null)
})

test('auto 门控:推算不足 $5(含未推算)按 $5,超过按推算;账号失效 → 无额度', (t) => {
  const s = store(t)
  const now = Date.now()
  const plan = s.create({ name: '对齐2', mode_5h: 'auto', account_id_5h: 'acc-1', mode_7d: 'auto', account_id_7d: 'acc-1' })
  const used = { get: () => calAccount({ u5: 0.3, u7: 0.3, at: now - MIN, reset5: now + H, reset7: now + 24 * H }) }
  const st = planWindowStatus(plan, '5h', { userId: 'u1', accountsRepo: used, usageRepo: { sumUserCost: () => 0 }, plansRepo: s, now })
  assert.equal(st.state, 'ok')
  assert.equal(st.limit, 5)
  assert.equal(st.floored, true)
  // 花 $4 剩 20% 放行;花 $4.99 剩 0.2% < 1% 拒绝
  assert.equal(assertPlanAvailable(plan, 'u1', { accountsRepo: used, usageRepo: { sumUserCost: () => 4 }, plansRepo: s, now }).ok, true)
  const deny = assertPlanAvailable(plan, 'u1', { accountsRepo: used, usageRepo: { sumUserCost: () => 4.99 }, plansRepo: s, now })
  assert.equal(deny.ok, false)
  assert.equal(deny.limit_type, 'plan_5h')
  // 账号窗口全新同样按 $5
  const fresh = { get: () => calAccount({ u5: 0, u7: 0, at: now - MIN, reset5: now + H, reset7: now + 24 * H }) }
  assert.equal(planWindowStatus(plan, '5h', { userId: 'u1', accountsRepo: fresh, usageRepo: { sumUserCost: () => 0 }, plansRepo: s, now }).limit, 5)
  // 对齐账号失效:不套下限,无额度
  assert.equal(assertPlanAvailable(plan, 'u1', { accountsRepo: { get: () => null }, plansRepo: s }).ok, false)
})

test('auto 门控:打到校准总额才拒绝;402 错误体只给剩余百分比,不暴露美元总额', (t) => {
  const s = store(t)
  const now = Date.now()
  const reset5 = now + H
  const reset7 = now + 24 * H
  const rows = [{ start: now - 3 * H, end: now - 3 * H + MIN, cost: 10.1 }]
  const repo = { listVmSpendRows: () => rows }
  // 第一次读数 8%(≤10%,窗口起点可当 0% 读数):5h/7d 都校准成 10.1 / 0.08 = 126.25
  s.observeAccount(calAccount({ u5: 0.08, u7: 0.08, at: now - H, reset5, reset7 }), { usageRepo: repo, now })
  const plan = s.create({ name: '对齐3', mode_5h: 'auto', account_id_5h: 'acc-1', mode_7d: 'auto', account_id_7d: 'acc-1' })
  const accountsRepo = { get: () => calAccount({ u5: 0.08, u7: 0.08, at: now - H, reset5, reset7 }) }
  assert.equal(assertPlanAvailable(plan, 'u1', { accountsRepo, usageRepo: { sumUserCost: () => 100 }, plansRepo: s, now }).ok, true)
  const deny = assertPlanAvailable(plan, 'u1', { accountsRepo, usageRepo: { sumUserCost: () => 125.5 }, plansRepo: s, now })
  assert.equal(deny.ok, false)
  const err = makePlanGateErrorBody(deny)
  assert.equal(err.status, 402)
  assert.ok(err.body.error.remaining < 0.01)
  assert.equal('cap_usd' in err.body.error, false)
  assert.equal('remaining_usd' in err.body.error, false)
})

test('auto 用户花费起点:账号没有 reset 时退回滚动窗口,不会从 1970 年算起', (t) => {
  const s = store(t)
  const now = Date.now()
  const plan = s.create({ name: '无reset', mode_5h: 'auto', account_id_5h: 'acc-1', mode_7d: 'fixed', limit_7d: 1000 })
  let seenSince = null
  const accountsRepo = { get: () => ({ account_id: 'acc-1', vm_id: 'vm-01', unified: {} }) }
  planWindowStatus(plan, '5h', { userId: 'u1', accountsRepo, usageRepo: { sumUserCost: (u, since) => ((seenSince = since), 0) }, plansRepo: s, now })
  assert.equal(seenSince, new Date(now - 5 * H).toISOString())
})

function userLogs(logs, clock) {
  const visible = (since) => logs.filter((l) => l.at <= clock.now && l.at >= Date.parse(since))
  return {
    firstUserPlanCostMs: (u, p, since) => {
      const hits = visible(since).filter((l) => l.cost > 0).map((l) => l.at).sort((a, b) => a - b)
      return hits.length ? hits[0] : null
    },
    sumUserCost: (u, since) => visible(since).reduce((sum, l) => sum + l.cost, 0),
  }
}

test('用户窗口按自己的使用计时:第一笔花费开窗,到期后下一笔再开,没在用时已用 0%', (t) => {
  const s = store(t)
  const plan = s.create({ name: '个人窗口', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 })
  const T0 = Date.parse('2026-11-27T00:00:00Z')
  const clock = { now: T0 + 2 * H }
  const logs = [
    { at: T0, cost: 4 }, // 开启第一个 5h 窗口 [T0, T0+5h)
    { at: T0 + 1 * H, cost: 3 },
    { at: T0 + 5.5 * H, cost: 0 }, // 失败请求没有花费,不开窗
    { at: T0 + 6 * H, cost: 2 }, // 第二个窗口 [T0+6h, T0+11h)
  ]
  const repo = userLogs(logs, clock)
  const st = (key) => planWindowStatus(plan, key, { userId: 'u1', usageRepo: repo, plansRepo: s, now: clock.now })
  let w = st('5h')
  assert.equal(w.reset_at, new Date(T0 + 5 * H).toISOString(), '重置时间 = 用户第一笔请求 + 5h')
  assert.equal(w.used, 7)
  assert.ok(Math.abs(w.remaining - 0.3) < 1e-9)
  // 窗口到期、还没有新请求:没有计时,已用 0%
  clock.now = T0 + 5.75 * H
  w = st('5h')
  assert.equal(w.idle, true)
  assert.equal(w.used, 0)
  assert.equal(w.remaining, 1)
  assert.equal(w.reset_at, null)
  // 下一笔有花费的请求开启新窗口
  clock.now = T0 + 8 * H
  w = st('5h')
  assert.equal(w.reset_at, new Date(T0 + 11 * H).toISOString())
  assert.equal(w.used, 2)
  // 7d 窗口独立:从第一笔请求起 7 天
  const w7 = st('7d')
  assert.equal(w7.reset_at, new Date(T0 + 7 * 24 * H).toISOString())
  assert.equal(w7.used, 9)
  // 不传用户(管理员看套餐)时不开计时
  assert.equal(planWindowStatus(plan, '5h', { usageRepo: repo, plansRepo: s, now: clock.now }).reset_at, null)
})

test('用户窗口门控:窗口内打满拒绝,用户自己的窗口到期后恢复;删除套餐清掉计时', (t) => {
  const s = store(t)
  const plan = s.create({ name: '个人窗口2', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 })
  const T0 = Date.parse('2026-11-27T00:00:00Z')
  const clock = { now: T0 + 3 * H }
  const logs = [{ at: T0 + 1 * H, cost: 6 }, { at: T0 + 2 * H, cost: 3.95 }]
  const repo = userLogs(logs, clock)
  const deny = assertPlanAvailable(plan, 'u1', { usageRepo: repo, plansRepo: s, now: clock.now })
  assert.equal(deny.ok, false)
  assert.equal(deny.limit_type, 'plan_5h')
  assert.equal(deny.reset_at, new Date(T0 + 6 * H).toISOString(), '告诉用户自己的窗口何时重置')
  clock.now = T0 + 6 * H + MIN
  assert.equal(assertPlanAvailable(plan, 'u1', { usageRepo: repo, plansRepo: s, now: clock.now }).ok, true)
  s.remove(plan.id)
  const left = s.db.prepare('SELECT COUNT(*) AS n FROM plan_user_windows WHERE plan_id = ?').get(plan.id)
  assert.equal(Number(left.n), 0)
})

test('没有套餐或套餐已删 → 不限', (t) => {
  const s = store(t)
  const p = s.create(FIXED)
  s.remove(p.id)
  assert.equal(assertPlanAvailable(s.get(p.id), 'u1', { usageRepo: usageRepo({ user5h: 999 }) }).ok, true)
  assert.equal(assertPlanAvailable(p, null, { usageRepo: usageRepo({ user5h: 999 }) }).ok, true)
})

// ---------- 多套餐排队 + Fable 第三窗口 ----------

test('多套餐排队:前面的打满自动走后面的,全部打满才拒绝', (t) => {
  const s = store(t)
  const a = s.create({ name: 'A', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 1000 })
  const b = s.create({ name: 'B', mode_5h: 'fixed', limit_5h: 50, mode_7d: 'fixed', limit_7d: 1000 })
  s.setUserPlans('u1', [a.id, b.id])
  assert.deepEqual(s.listUserPlans('u1').map((p) => p.id), [a.id, b.id])
  const usage = (cost) => ({ sumUserCost: () => cost, sumVmCost: () => 0 })
  // 花 $30:A(10)打满 → 归属 B
  const d1 = assertPlanAvailable(s.listUserPlans('u1'), 'u1', { usageRepo: usage(30) })
  assert.equal(d1.ok, true)
  assert.equal(d1.plan.id, b.id)
  // 花 $60:两个都打满 → 拒绝,报第一个套餐的原因
  const d2 = assertPlanAvailable(s.listUserPlans('u1'), 'u1', { usageRepo: usage(60) })
  assert.equal(d2.ok, false)
  assert.equal(d2.plan_id, a.id)
  assert.equal(d2.limit_type, 'plan_5h')
  // 只花 $5:A 有剩余,归属 A
  const d3 = assertPlanAvailable(s.listUserPlans('u1'), 'u1', { usageRepo: usage(5) })
  assert.equal(d3.plan.id, a.id)
  // 删除套餐自动解绑;clearUserPlans 清空
  s.remove(b.id)
  assert.deepEqual(s.listUserPlans('u1').map((p) => p.id), [a.id])
  assert.deepEqual(s.assignedUserIds(a.id), ['u1'])
  s.clearUserPlans('u1')
  assert.deepEqual(s.listUserPlans('u1'), [])
  // 非法 id 忽略、重复去重、保持顺序
  assert.deepEqual(s.setUserPlans('u2', [b.id, 'ghost', a.id, a.id]), [a.id])
})

test('fable off:Fable 模型只看 7d(不看 5h),Fable 花费按 3 倍计入 7d', (t) => {
  const s = store(t)
  const plan = s.create({ name: 'off版', mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000 })
  assert.equal(plan.mode_fable, 'off')
  assert.equal(planWindowStatus(plan, 'fable', { userId: 'u1' }).mode, 'off')
  // 非 Fable 花了 400(5h 打满),Fable 花了 150 → 7d = 400 + 3×150 = 850 / 1000
  const repo = splitCost(150, 400)
  assert.equal(assertPlanAvailable(plan, 'u1', { model: 'claude-fable-5', usageRepo: repo }).ok, true, '5h 满了不影响 Fable')
  assert.equal(assertPlanAvailable(plan, 'u1', { model: 'claude-opus-5-5', usageRepo: repo }).limit_type, 'plan_5h')
  assert.equal(planWindowStatus(plan, '7d', { userId: 'u1', usageRepo: repo }).used, 850)
  assert.equal(planWindowStatus(plan, '5h', { userId: 'u1', usageRepo: repo }).used, 400)
  // Fable 再多 50 → 7d = 400 + 600 = 1000:Fable 和其他模型都拒绝(报 7d)
  const full = splitCost(200, 400)
  const d = assertPlanAvailable(plan, 'u1', { model: 'claude-fable-5', usageRepo: full })
  assert.equal(d.ok, false)
  assert.equal(d.limit_type, 'plan_7d')
})

test('isFableModel 识别 fable 家族', () => {
  assert.equal(isFableModel('claude-fable-5'), true)
  assert.equal(isFableModel('Claude-Fable-5-2'), true)
  assert.equal(isFableModel('claude-opus-5-5'), false)
  assert.equal(isFableModel(''), false)
})

test('fable fixed:Fable 请求过 Fable + 7d(不看 5h),非 Fable 过 5h + 7d(不看 Fable)', (t) => {
  const s = store(t)
  const plan = s.create({
    name: '带fable',
    mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000,
    mode_fable: 'fixed', limit_fable: 20,
  })
  const at = splitCost
  const gate = (repo, model) => assertPlanAvailable(plan, 'u1', { model, usageRepo: repo })
  // Fable 用了 19.9/20(剩 0.5% <1%)→ Fable 拒绝(报 Fable),其他模型照常
  assert.equal(gate(at(19.9, 50), 'claude-fable-5').limit_type, 'plan_fable')
  assert.equal(gate(at(19.9, 50), 'claude-opus-5-5').ok, true, 'Fable 用满只停 Fable')
  // 5h 已打满、Fable 和 7d 都有余量:Fable 照常(Fable 不扣 5h),其他模型拒绝
  assert.equal(gate(at(10, 400), 'claude-fable-5').ok, true, '5h 用满不影响 Fable')
  assert.equal(gate(at(10, 400), 'claude-opus-5-5').limit_type, 'plan_5h')
  // 7d 打满:7d = 970 + 3×10 = 1000 → 所有模型都拒绝
  const d = gate(at(10, 970), 'claude-fable-5')
  assert.equal(d.ok, false)
  assert.equal(d.limit_type, 'plan_7d', '7d 用满 Fable 也不能用')
  assert.equal(gate(at(10, 970), 'claude-opus-5-5').limit_type, 'plan_5h')
  // 状态视图:Fable 窗口只算 Fable(1 倍);5h 只算非 Fable;7d = 非 Fable + Fable × 3
  const repo = at(10, 50)
  const st = planWindowStatus(plan, 'fable', { userId: 'u1', usageRepo: repo })
  assert.equal(st.limit, 20)
  assert.equal(st.used, 10)
  assert.equal(planWindowStatus(plan, '5h', { userId: 'u1', usageRepo: repo }).used, 50)
  assert.equal(planWindowStatus(plan, '7d', { userId: 'u1', usageRepo: repo }).used, 80)
  assert.equal(PLAN_FABLE_7D_WEIGHT, 3)
})

test('Fable 扣 7 天的倍数每个套餐自己设:默认 3,可改成别的、0 = 不扣 7 天;范围外报错', (t) => {
  const s = store(t)
  const base = { mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000, mode_fable: 'fixed', limit_fable: 500 }
  const dflt = s.create({ name: '默认倍数', ...base })
  assert.equal(dflt.fable_7d_weight, 3)
  const two = s.create({ name: '两倍', ...base, fable_7d_weight: 2 })
  assert.equal(two.fable_7d_weight, 2)
  assert.equal(s.get(two.id).fable_7d_weight, 2, '存进数据库再读出来')
  const repo = splitCost(100, 50)
  const used7d = (plan) => planWindowStatus(plan, '7d', { userId: 'u1', usageRepo: repo }).used
  assert.equal(used7d(dflt), 350)
  assert.equal(used7d(two), 250)
  // 改成 1.5 倍、0 倍(Fable 不扣 7 天)
  assert.equal(used7d(s.update(two.id, { fable_7d_weight: 1.5 })), 200)
  const zero = s.update(two.id, { fable_7d_weight: 0 })
  assert.equal(zero.fable_7d_weight, 0)
  assert.equal(used7d(zero), 50)
  // 倍数 0:7d 只看非 Fable,Fable 照样受 Fable 额度限制
  const full7d = splitCost(100, 1000)
  assert.equal(assertPlanAvailable(zero, 'u1', { model: 'claude-fable-5', usageRepo: full7d }).limit_type, 'plan_7d', '7d 用满所有模型都停')
  assert.equal(assertPlanAvailable(zero, 'u1', { model: 'claude-fable-5', usageRepo: splitCost(100, 900) }).ok, true)
  // 只改别的字段不动倍数
  assert.equal(s.update(two.id, { notes: 'x' }).fable_7d_weight, 0)
  // 范围外 / 非数字报错,不静默改成默认
  assert.throws(() => s.update(two.id, { fable_7d_weight: -1 }), /0 到 100/)
  assert.throws(() => s.update(two.id, { fable_7d_weight: 101 }), /0 到 100/)
  assert.throws(() => s.create({ name: '坏倍数', ...base, fable_7d_weight: 'abc' }), /0 到 100/)
  // 两位小数
  assert.equal(s.update(two.id, { fable_7d_weight: 2.345 }).fable_7d_weight, 2.35)
})

test('fable fixed 0 = 套餐不含 Fable:Fable 请求排到含 Fable 的套餐,都不含时拒绝;5h/7d 仍要求 > 0', (t) => {
  const s = store(t)
  const noFable = s.create({
    name: '不含fable',
    mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000,
    mode_fable: 'fixed', limit_fable: 0,
  })
  assert.equal(noFable.limit_fable, 0)
  assert.throws(() => s.create({ name: '坏', mode_5h: 'fixed', limit_5h: 0, mode_7d: 'fixed', limit_7d: 10 }), /大于 0/)
  const repo = { sumUserCost: () => 0, sumVmCost: () => 0 }
  const st = planWindowStatus(noFable, 'fable', { userId: 'u1', usageRepo: repo })
  assert.equal(st.state, 'none')
  assert.equal(st.none, true)
  // 只有不含 Fable 的套餐:Fable 请求拒绝,其它模型正常
  const d = assertPlanAvailable([noFable], 'u1', { model: 'claude-fable-5-2', usageRepo: repo })
  assert.equal(d.ok, false)
  assert.equal(d.limit_type, 'plan_fable')
  assert.equal(d.message, '当前套餐不含 Fable 额度')
  assert.equal('excluded' in d, false)
  assert.equal(assertPlanAvailable([noFable], 'u1', { model: 'claude-opus-5-5', usageRepo: repo }).ok, true)
  // 排在后面的套餐含 Fable:Fable 请求归属它
  const withFable = s.create({
    name: '含fable',
    mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000,
    mode_fable: 'fixed', limit_fable: 20,
  })
  const d2 = assertPlanAvailable([noFable, withFable], 'u1', { model: 'claude-fable-5-2', usageRepo: repo })
  assert.equal(d2.ok, true)
  assert.equal(d2.plan.id, withFable.id)
  // 含 Fable 的套餐也用满:报「额度不足」,不是排在前面的「不含 Fable」
  const full = splitCost(20, 0)
  const d3 = assertPlanAvailable([noFable, withFable], 'u1', { model: 'claude-fable-5-2', usageRepo: full })
  assert.equal(d3.ok, false)
  assert.equal(d3.message, '当前额度不足')
  assert.equal(d3.plan_id, withFable.id)
  // 改回正数 / 改成 0 都能保存
  assert.equal(s.update(noFable.id, { limit_fable: 5 }).limit_fable, 5)
  assert.equal(s.update(noFable.id, { limit_fable: 0 }).limit_fable, 0)
})

test('fable auto:官方金额是美分,月度上限换算成美元即总额;没有上限时 已用÷比例;账号没开通按无额度', (t) => {
  const s = store(t)
  const account = (eu) => ({ account_id: 'acc-f', vm_id: 'vm-01', name: 'owner@x', unified: { extra_usage: eu } })
  const resets_at = new Date(Date.now() + 20 * 864e5).toISOString()
  const accountsRepo = { get: () => account({ is_enabled: true, utilization: 0.4, monthly_limit: 10000, used_credits: 4000, resets_at }) }
  const plan = s.create({
    name: 'fable对齐',
    mode_5h: 'fixed', limit_5h: 100, mode_7d: 'fixed', limit_7d: 1000,
    mode_fable: 'auto', account_id_fable: 'acc-f',
  })
  const repo = { sumUserCost: (uid, since, opts = {}) => (opts.fableOnly ? 40 : 0) }
  const st = planWindowStatus(plan, 'fable', { userId: 'u1', accountsRepo, usageRepo: repo, plansRepo: s })
  assert.equal(st.state, 'ok')
  assert.equal(st.limit, 100, '10000 美分 = $100')
  assert.ok(Math.abs(st.remaining - 0.6) < 1e-6)
  // 没有月度上限:$25 已用 ÷ 25% = $100
  const noLimit = { get: () => account({ is_enabled: true, utilization: 25, monthly_limit: null, used_credits: 2500, resets_at }) }
  assert.equal(planWindowStatus(plan, 'fable', { userId: 'u1', accountsRepo: noLimit, usageRepo: repo, plansRepo: s }).limit, 100)
  assert.equal(accountWindowEstimate(accountsRepo.get(), 'fable').estimate, 100)
  // 账号没开通 extra usage → fable 请求按无额度;非 fable 请求不受影响
  const offRepo = { get: () => account({ is_enabled: false }) }
  const d = assertPlanAvailable(plan, 'u1', { model: 'claude-fable-5', accountsRepo: offRepo, usageRepo: repo, plansRepo: s })
  assert.equal(d.ok, false)
  assert.equal(d.limit_type, 'plan_fable')
  const d2 = assertPlanAvailable(plan, 'u1', { model: 'claude-sonnet-4-5', accountsRepo: offRepo, usageRepo: repo, plansRepo: s })
  assert.equal(d2.ok, true)
})

test('密钥绑定套餐:只消耗所选套餐,仍按用户的套餐顺序依次扣减;不选 = 全部套餐', (t) => {
  const s = store(t)
  const a = s.create({ name: 'KA', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 1000 })
  const b = s.create({ name: 'KB', mode_5h: 'fixed', limit_5h: 20, mode_7d: 'fixed', limit_7d: 1000 })
  const c = s.create({ name: 'KC', mode_5h: 'fixed', limit_5h: 30, mode_7d: 'fixed', limit_7d: 1000 })
  s.setUserPlans('u1', [a.id, b.id, c.id])
  const mine = s.listUserPlans('u1')
  assert.deepEqual(plansForKey(mine, []).map((p) => p.name), ['KA', 'KB', 'KC'])
  // 绑定顺序写反了也按用户的顺序;只剩所选的两个
  assert.deepEqual(plansForKey(mine, [c.id, a.id]).map((p) => p.name), ['KA', 'KC'])
  // 依次消费:A 花满 → 归属 C(B 没绑定,不会被这个密钥用到)
  const spent = (byPlan) => ({ sumUserCost: (u, since, opts = {}) => byPlan[opts.planId] || 0 })
  const d = assertPlanAvailable(plansForKey(mine, [a.id, c.id]), 'u1', { usageRepo: spent({ [a.id]: 10 }) })
  assert.equal(d.ok, true)
  assert.equal(d.plan.id, c.id)
  // 所选套餐都花满 → 拒绝(哪怕 B 还有余额)
  const full = assertPlanAvailable(plansForKey(mine, [a.id, c.id]), 'u1', { usageRepo: spent({ [a.id]: 10, [c.id]: 30 }) })
  assert.equal(full.ok, false)
  // 绑定的套餐都已从用户身上移除 → 没有可用套餐
  assert.deepEqual(plansForKey(mine, ['gone']), [])
})

test('真实日志:Fable 扣 Fable(1 倍)+ 7d(3 倍)、不扣 5h;Fable 窗口和 7d 同一个刷新时间(没用过 Fable 也一样)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plans-fable-'))
  const db = createDatabase({ dbPath: path.join(dir, 'plans.db') })
  t.after(() => db.close?.())
  const s = new PlanStore({ db })
  const logs = new UsageLogsRepo(db)
  const withFable = s.create({ name: 'F', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100, mode_fable: 'fixed', limit_fable: 50 })
  const noFable = s.create({ name: 'N', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100 })
  // Fable 对齐到走额外用量(usage credits)的号:也一样按 Fable + 7d×3 扣
  const credits = {
    account_id: 'acc-credits',
    vm_id: 'vm-c',
    name: 'credits@example.com',
    unified: { extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 900, utilization: 0.18 } },
  }
  const accountsRepo = { get: (id) => (id === credits.account_id ? credits : null), list: () => [credits] }
  const separate = s.create({ name: 'S', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100, mode_fable: 'auto', account_id_fable: credits.account_id })
  const idleFable = s.create({ name: 'I', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 100, mode_fable: 'fixed', limit_fable: 50 })
  const now = Date.now()
  const row = (id, planId, model, cost, agoMin) =>
    logs.insertSummary({
      id,
      request_id: id,
      created_at: new Date(now - agoMin * 60e3).toISOString(),
      user_id: 'u1',
      plan_id: planId,
      vm_id: 'vm-02',
      model,
      status: 200,
      total_cost: cost,
    })
  // 先一笔 fable(9 美元),后一笔 opus(2 美元)
  row('f1', withFable.id, 'claude-fable-5-2', 9, 60)
  row('o1', withFable.id, 'claude-opus-5-5', 2, 30)
  row('f2', noFable.id, 'claude-fable-5-2', 9, 60)
  row('o2', noFable.id, 'claude-opus-5-5', 2, 30)
  row('f3', separate.id, 'claude-fable-5-2', 9, 60)
  row('o3', separate.id, 'claude-opus-5-5', 2, 30)
  // 只用过 opus 的套餐(两天前开的 7d 窗口)
  row('o4', idleFable.id, 'claude-opus-5-5', 2, 2 * 24 * 60)
  const deps = { userId: 'u1', usageRepo: logs, plansRepo: s, accountsRepo, now }
  const iso = (agoMin) => Date.parse(new Date(now - agoMin * 60e3).toISOString())

  for (const plan of [withFable, separate]) {
    const f5 = planWindowStatus(plan, '5h', deps)
    assert.equal(f5.used, 2, `${plan.name}: 5h 不扣 Fable`)
    assert.equal(Date.parse(f5.reset_at), iso(30) + 5 * 3600e3, `${plan.name}: 5h 由非 Fable 请求开窗`)
    const f7 = planWindowStatus(plan, '7d', deps)
    assert.equal(f7.used, 2 + 27, `${plan.name}: 7d = 2 + 9×3`)
    assert.equal(Date.parse(f7.reset_at), iso(60) + 7 * 864e5, `${plan.name}: 7d 由第一笔请求(Fable)开窗`)
    const ff = planWindowStatus(plan, 'fable', deps)
    assert.equal(ff.used, 9, `${plan.name}: Fable 窗口按 1 倍`)
    assert.equal(ff.reset_at, f7.reset_at, `${plan.name}: Fable 和 7d 同一个刷新时间`)
  }
  // 没配 Fable 窗口:Fable 一样不扣 5h、按 3 倍扣 7d
  assert.equal(planWindowStatus(noFable, '5h', deps).used, 2)
  assert.equal(planWindowStatus(noFable, '7d', deps).used, 29)
  // 5h 已用 2/10 但 Fable 不看 5h;7d 29/100 有余量 → Fable 放行
  assert.equal(assertPlanAvailable(withFable, 'u1', { model: 'claude-fable-5-2', usageRepo: logs, plansRepo: s, accountsRepo, now }).ok, true)

  // 没用过 Fable:Fable 窗口照样显示 7d 的刷新时间,已用 0
  const i7 = planWindowStatus(idleFable, '7d', deps)
  const iF = planWindowStatus(idleFable, 'fable', deps)
  assert.equal(iF.used, 0)
  assert.equal(iF.idle, undefined)
  assert.equal(iF.reset_at, i7.reset_at)
  assert.equal(Date.parse(iF.reset_at), iso(2 * 24 * 60) + 7 * 864e5)
  // 5h:两天前那笔早过了 5 小时,现在没有进行中的 5h 窗口
  assert.equal(planWindowStatus(idleFable, '5h', deps).idle, true)

  // 推算账号总额的口径不变:没有 Fable 周额度的号 5h/7d 不计 fable 花费,有的计入
  const spend = logs.listVmSpendRows('vm-02', new Date(now - 3 * 3600e3).toISOString())
  assert.deepEqual(spend.map((r) => r.cost).sort(), [2, 2, 2])
  const all = logs.listVmSpendRows('vm-02', new Date(now - 3 * 3600e3).toISOString(), { fable: 'include' })
  assert.equal(all.reduce((n, r) => n + r.cost, 0), 33)
})

test('账号中途接入网关:第一次读数已很高时不把窗口起点当 0% 读数(vm-02 的 $0.12 Fable 总额)', () => {
  const D7 = 7 * 24 * H
  const reset = Date.parse('2026-11-30T14:00:00Z')
  const ws = reset - D7
  // 网关 11-28 06:52 才接入,读到 Fable 已用 47%;此时网关在窗口内只花了 $0.057。
  const rows = [{ start: Date.parse('2026-11-28T07:20:00Z'), end: Date.parse('2026-11-28T07:21:00Z'), cost: 0.0568 }]
  const points = [{ u: 0.47, first: Date.parse('2026-11-28T07:15:36Z') }]
  assert.equal(estimate(points, rows, { windowStart: ws, windowMs: D7 }).pooled, null, '旧规则:0.0568 / 0.47 = $0.12')
  // 之后网关继续用、比例从 47% 涨到 52%:47%→52% 才是有效样本。
  const more = [...rows, { start: Date.parse('2026-11-28T09:00:00Z'), end: Date.parse('2026-11-28T09:30:00Z'), cost: 4 }]
  const later = [...points, { u: 0.52, first: Date.parse('2026-11-28T10:00:00Z') }]
  const est = estimate(later, more, { windowStart: ws, windowMs: D7 })
  assert.equal(est.pooled.quality, 'solid')
  // 47% 读数之后的花费($0.0568 + $4)都算在 47%→52% 这一段。
  assert.ok(Math.abs(est.pooled.cap - 4.0568 / 0.05) < 1e-6, JSON.stringify(est))
})

test('rebuildCalibration 用已存读数按当前规则重算并替换(不取最大值)', (t) => {
  const s = store(t)
  const now = Date.now()
  const reset5 = now + H
  const reset7 = now + 3 * 24 * H
  const ws5 = reset5 - 5 * H
  const rows = [{ start: ws5 + 2 * H, end: ws5 + 2 * H + MIN, cost: 3 }]
  const repo = { listVmSpendRows: (vm, since) => rows.filter((r) => r.start >= Date.parse(since)) }
  s.observeAccount(calAccount({ u5: 0.3, at: ws5 + 3 * H, reset5, reset7 }), { usageRepo: repo, now })
  // 模拟旧规则留下的偏低总额
  s.db.prepare("INSERT INTO plan_calibrations (account_id, window_key, cap_usd, basis_util, basis_usd, window_reset, sample_from, sample_to, provisional_cap_usd, provisional_basis_util, provisional_basis_usd, updated_at) VALUES ('acc-1','5h',10,0.3,3,0,0,0,0,0,0,'x') ON CONFLICT (account_id, window_key) DO UPDATE SET cap_usd = 10").run()
  assert.equal(s.getCalibration('acc-1', '5h').cap_usd, 10)
  s.rebuildCalibration(calAccount({ u5: 0.3, at: ws5 + 3 * H, reset5, reset7 }), { usageRepo: repo, now })
  assert.equal(s.getCalibration('acc-1', '5h'), null, '只有一个窗口中途读数:不出推算')
})

test('本人直接用的一段:单个窗口会被拉低;同一个号只有两个窗口时以低的为准(保守)', () => {
  const ws = 1_000_000_000_000
  // 真实总额 $100(每 1% 花 $1)。窗口 A 里 3%→6% 是本人直接用的,网关没花钱;窗口 B 干净。
  const window = (start, external) => {
    const points = []
    const rows = []
    let t = start + MIN
    for (let pp = 1; pp <= 12; pp++) {
      if (!external || pp < 4 || pp > 6) rows.push({ start: t, end: t + 1000, cost: 1 })
      t += 10 * MIN
      points.push({ u: pp / 100, first: t })
    }
    return seriesCap(windowCrossings(points, rows, { windowStart: start, windowMs: 5 * H }))
  }
  const a = window(ws, true)
  const b = window(ws + 5 * H, false)
  assert.ok(a.cap < 80, `被自用拉低:${a.cap}`)
  assert.ok(Math.abs(b.cap - 100) < 1e-6)
  const pooled = pooledCap([a, b])
  assert.ok(Math.abs(pooled.cap - a.cap) < 1e-6, JSON.stringify(pooled))
  // 同一个号窗口多了,中位数不再被单个偏低的窗口带走
  const c = window(ws + 10 * H, false)
  assert.ok(Math.abs(pooledCap([a, b, c]).cap - 100) < 1e-6)
})

test('跨越点估计:用「首次出现」的时刻,不把同一比例停留期间的花费算进上一段', () => {
  const ws = 1_000_000_000_000
  // 10% 首次 1h 出现,停留到 2h(期间又花了 $0.9,还不够下一个 1%);20% 在 3h 出现。
  const rows = [
    { start: ws + 0.5 * H, end: ws + 0.5 * H + MIN, cost: 10 },
    { start: ws + 1.5 * H, end: ws + 1.5 * H + MIN, cost: 0.9 },
    { start: ws + 2.5 * H, end: ws + 2.5 * H + MIN, cost: 9.1 },
  ]
  const points = [
    { u: 0.1, first: ws + 1 * H, last: ws + 2 * H },
    { u: 0.2, first: ws + 3 * H, last: ws + 3 * H },
  ]
  const { pooled } = estimate(points, rows, { windowStart: ws, windowMs: 5 * H })
  // 0%→10% 花 $10,10%→20% 花 $10:总额 $100(旧算法终点取最后见到的时刻,会算出 $109)。
  assert.ok(Math.abs(pooled.cap - 100) < 1e-6, JSON.stringify(pooled))
})

test('多窗口汇总:同类账号之间取中位数(五个高级号 1000/1200/1100/1500/1700 → 1200)', () => {
  const five = pooledCap(
    [1000, 1200, 1100, 1500, 1700].map((cap, i) => ({ cap, span: 0.2, spend: cap * 0.2, account_id: `acc-${i}` })),
  )
  assert.equal(five.quality, 'solid')
  assert.equal(five.cap, 1200)
  assert.equal(five.median_account, 'acc-1')
  assert.equal(five.accounts, 5)
  assert.deepEqual(five.by_account.map((x) => x.cap), [1000, 1100, 1200, 1500, 1700])
})

test('多窗口汇总:每个号先取自己窗口的中位数,再在号之间取中位数(两个号取低的);跨度不够的不参与;初步推算打折', () => {
  const solid = pooledCap([
    { cap: 1300, span: 0.1, spend: 130, account_id: 'a' },
    { cap: 1000, span: 0.1, spend: 100, account_id: 'b' }, // b 的偶然偏低窗口
    { cap: 1250, span: 0.1, spend: 125, account_id: 'b' },
    { cap: 1200, span: 0.1, spend: 120, account_id: 'b' },
    { cap: 500, span: 0.02, spend: 10, account_id: 'c' }, // 跨度不够,不参与
  ])
  assert.equal(solid.quality, 'solid')
  assert.equal(solid.cap, 1200, 'b 的中位数 1200 < a 的 1300,两个号取低的')
  assert.equal(solid.median_account, 'b')
  assert.equal(solid.series, 4)
  assert.equal(solid.accounts, 2)
  const prov = pooledCap([{ cap: 120, span: 0.03, spend: 3.6 }])
  assert.equal(prov.quality, 'provisional')
  assert.ok(Math.abs(prov.cap - 90) < 1e-9, '120 × 3/(3+1)')
  assert.equal(pooledCap([]), null)
  assert.equal(weightedQuantile([[1, 1], [2, 1], [3, 1], [4, 1]], 0.75), 3)
})

function typeFixture(t) {
  const s = store(t)
  const now = Date.now()
  const reset5 = now + H
  const reset7 = now + 3 * 24 * H
  const ws5 = reset5 - 5 * H
  const acct = (id, vm, extra = {}) => ({ account_id: id, vm_id: vm, name: `${id}@example.com`, unified: {}, ...extra })
  const types = { 'vm-a': 'team_premium', 'vm-b': 'team_premium', 'vm-c': 'team_standard' }
  s.setPlanTypeResolver((vm) => types[vm] || null)
  const accounts = { 'acc-a': acct('acc-a', 'vm-a'), 'acc-b': acct('acc-b', 'vm-b'), 'acc-c': acct('acc-c', 'vm-c') }
  const accountsRepo = { list: () => Object.values(accounts), get: (id) => accounts[id] || null }
  // vm-a:每 1% $1(总额 $100);vm-b:每 1% $1.2(总额 $120)。各读两次,跨度 10 个百分点。
  const spend = {
    'vm-a': [{ start: ws5 + 1.5 * H, end: ws5 + 1.5 * H + MIN, cost: 10 }],
    'vm-b': [{ start: ws5 + 1.5 * H, end: ws5 + 1.5 * H + MIN, cost: 12 }],
  }
  const usageRepo = { listVmSpendRows: (vm, since) => (spend[vm] || []).filter((r) => r.start >= Date.parse(since)) }
  const read = (id, u, at) => {
    const a = { ...accounts[id], ...calAccount({ u5: u, u7: u, at, reset5, reset7 }), account_id: id, vm_id: accounts[id].vm_id }
    accounts[id] = a
    s.observeAccount(a, { usageRepo, now })
  }
  for (const id of ['acc-a', 'acc-b']) {
    read(id, 0.2, ws5 + 1 * H)
    read(id, 0.3, ws5 + 2 * H)
  }
  return { s, now, accountsRepo, usageRepo }
}

test('按套餐类型对齐:同类账号的读数一起推算,套餐状态带类型与账号数', (t) => {
  const { s, now, accountsRepo, usageRepo } = typeFixture(t)
  assert.ok(s.rebuildTypeCalibration('team_premium', { accountsRepo, usageRepo, now }))
  const cal = s.getCalibration('tier:team_premium', '5h')
  assert.equal(cal.quality, 'solid')
  assert.equal(cal.cap_usd, 100, '两个号 $100 / $120,以低的为准取 $100')
  assert.equal(cal.series, 2)
  assert.equal(cal.accounts, 2)
  const plan = s.create({ name: '高级', mode_5h: 'auto', account_id_5h: 'tier:team_premium', mode_7d: 'fixed', limit_7d: 1000 })
  const st = planWindowStatus(plan, '5h', { userId: 'u1', accountsRepo, usageRepo: { sumUserCost: () => 60 }, plansRepo: s, now })
  assert.equal(st.state, 'ok')
  assert.equal(st.limit, 100)
  assert.equal(st.align_type, 'team_premium')
  assert.equal(st.members, 2)
  assert.equal(st.label, 'Team 高级')
  assert.ok(Math.abs(st.remaining - 0.4) < 1e-9, "$60 of $100")
  assert.equal(st.calibration.accounts, 2)
  // 没有 Fable 周额度的类型:Fable 按「未开通」处理
  const fable = s.create({ name: '标准F', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 10, mode_fable: 'auto', account_id_fable: 'tier:team_standard' })
  assert.equal(planWindowStatus(fable, 'fable', { userId: 'u1', accountsRepo, usageRepo: { sumUserCost: () => 0 }, plansRepo: s, now }).state, 'fable_disabled')
  // 这一类账号都没了 → 无额度
  const gone = s.create({ name: 'Max', mode_5h: 'auto', account_id_5h: 'tier:max_5x', mode_7d: 'fixed', limit_7d: 10 })
  assert.equal(planWindowStatus(gone, '5h', { userId: 'u1', accountsRepo, usageRepo: { sumUserCost: () => 0 }, plansRepo: s, now }).state, 'missing')
  assert.throws(() => s.create({ name: '坏', mode_5h: 'auto', account_id_5h: 'tier:bogus', mode_7d: 'fixed', limit_7d: 1 }), /未知的套餐类型/)
  assert.deepEqual([...s.alignedTypes()].sort(), ['max_5x', 'team_premium', 'team_standard'])
})

test('升级:按单个账号对齐的旧套餐迁移成该账号的套餐类型', (t) => {
  const { s, accountsRepo } = typeFixture(t)
  const plan = s.create({ name: '旧', mode_5h: 'auto', account_id_5h: 'acc-b', mode_7d: 'auto', account_id_7d: 'acc-c' })
  assert.deepEqual([...s.alignedAccountIds()].sort(), ['acc-b', 'acc-c'])
  assert.equal(s.migrateAlignToTypes(accountsRepo), 2)
  const after = s.get(plan.id)
  assert.equal(after.account_id_5h, 'tier:team_premium')
  assert.equal(after.account_id_7d, 'tier:team_standard')
  assert.equal(s.alignedAccountIds().size, 0)
  assert.equal(s.migrateAlignToTypes(accountsRepo), 0, '只迁一次')
})

test('迁移结转:迁移时已用比例按当前总额计入,只累加迁移之后的花费,窗口滚动后作废', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plans-carry-'))
  const db = createDatabase({ dbPath: path.join(dir, 'plans.db') })
  t.after(() => db.close?.())
  const s = new PlanStore({ db })
  const logs = new UsageLogsRepo(db)
  const plan = s.create({ name: 'C', mode_5h: 'fixed', limit_5h: 10, mode_7d: 'fixed', limit_7d: 200 })
  const D = 24 * 3600e3
  const now = Date.now()
  const start = now - 3 * D
  const cutover = now - 1 * D
  const row = (id, cost, at) =>
    logs.insertSummary({ id, request_id: id, created_at: new Date(at).toISOString(), user_id: 'u1', plan_id: plan.id, model: 'claude-opus-5-5', status: 200, total_cost: cost })
  row('before-1', 30, start + 60e3) // 迁移前(导入的历史日志),由结转比例代表
  row('before-2', 20, cutover - 60e3)
  row('after-1', 8, cutover + 60e3) // 迁移后新产生的花费
  const deps = { userId: 'u1', usageRepo: logs, plansRepo: s, now }

  // 没有结转:按历史日志累加
  assert.equal(planWindowStatus(plan, '7d', deps).used, 58)

  // vm2api 官方 7 天已用 75% → 结转 0.75 × $200 = $150,加迁移后的 $8
  s.setWindowCarry('u1', plan.id, '7d', { startedAt: start + 60e3, ratio: 0.75, from: cutover })
  const w = planWindowStatus(plan, '7d', deps)
  assert.equal(w.used, 158)
  assert.equal(w.used_ratio, 0.79)
  assert.equal(w.carry_ratio, 0.75)
  assert.equal(Date.parse(w.reset_at), start + 60e3 + 7 * D, '刷新时间沿用迁移时对齐的起点')
  // 门控按含结转的剩余判断
  assert.equal(assertPlanAvailable(plan, 'u1', { model: 'claude-opus-5-5', usageRepo: logs, plansRepo: s, now }).ok, true)
  s.setWindowCarry('u1', plan.id, '7d', { startedAt: start + 60e3, ratio: 1, from: cutover })
  assert.equal(assertPlanAvailable(plan, 'u1', { model: 'claude-opus-5-5', usageRepo: logs, plansRepo: s, now }).ok, false, '迁移时已用满:到重置前不可用')

  // 窗口到期:下一笔请求开新窗口,结转清零
  const later = start + 60e3 + 7 * D + 3600e3
  row('next', 5, later - 60e3)
  const next = planWindowStatus(plan, '7d', { ...deps, now: later })
  assert.equal(next.used, 5)
  assert.equal(next.carry_ratio, undefined)
  const left = s.db.prepare('SELECT carry_ratio, carry_from FROM plan_user_windows WHERE user_id = ? AND plan_id = ? AND window_key = ?').get('u1', plan.id, '7d')
  assert.equal(Number(left.carry_ratio), 0)
  assert.equal(left.carry_from, null)
})

test('日志覆盖:窗口开始前就有这个号的日志时,起点按 0% 算;日志开始前的读数不参与', () => {
  const D = 24 * H
  const ws = 1_000_000_000_000
  // 真实总额 $1200(每 1% $12)。网关 5 天后才开始记读数:第一次读到已是 60%。
  const rows = []
  for (let pp = 1; pp <= 75; pp++) rows.push({ start: ws + pp * 1.5 * H, end: ws + pp * 1.5 * H + MIN, cost: 12 })
  const points = [
    { u: 0.6, first: ws + 5 * D },
    { u: 0.75, first: ws + 6 * D },
  ]
  // 不知道日志从哪开始:中途接入,不把起点当 0%,只有 60%→75% 一段
  const blind = windowCrossings(points, rows, { windowStart: ws, windowMs: 7 * D })
  assert.equal(blind[0].u, 0.6)
  // 日志在窗口开始前就有(导入的历史 / 一直在用):起点算 0%,得到整窗的推算
  const full = windowCrossings(points, rows, { windowStart: ws, windowMs: 7 * D, coveredFrom: ws - D })
  assert.equal(full[0].u, 0)
  const est = seriesCap(full)
  assert.ok(Math.abs(est.cap - 1200) < 1e-6, JSON.stringify(est))
  assert.ok(est.span >= 0.75 - 1e-9)
  // 日志从窗口中途才有(前面的被保留期清理掉了):起点不算,日志之前的读数也不用
  const pruned = windowCrossings(points, rows.filter((r) => r.start >= ws + 5.5 * D), { windowStart: ws, windowMs: 7 * D, coveredFrom: ws + 5.5 * D })
  assert.deepEqual(pruned.map((p) => p.u), [0.75])
  assert.equal(seriesCap(pruned), null, '只剩一个点:不出推算,而不是算出一个偏低的总额')
})

test('多窗口汇总:被污染的号偏低,中位数不受少数几个影响,也不再单独排除;偶数个取较低的那个', () => {
  // 测试服务器上标准号 5 小时:两个号有网关看不到的用量,比例涨了花费没记上
  const std = pooledCap(
    [3.96, 9.35, 28.09, 29.01, 50.79].map((cap, i) => ({ cap, span: 0.3, spend: cap * 0.3, account_id: `vm-${i}` })),
  )
  assert.equal(std.cap, 28.09)
  assert.equal(std.median_account, 'vm-2')
  assert.equal(std.accounts, 5)
  assert.equal(std.excluded, undefined)
  // 线上高级号 5 小时(清洗后):vm-13 仍偏低。偶数个取较低的中位数 $144.51;若再排除
  // 低于中位数一半的号,只剩五个号,中位数会被推高到 $191.01。
  const prem = pooledCap(
    [55.68, 140.69, 144.51, 191.01, 195.39, 210.38].map((cap, i) => ({
      cap,
      span: 0.3,
      spend: cap * 0.3,
      account_id: `p${i}`,
    })),
  )
  assert.equal(prem.cap, 144.51)
  assert.equal(prem.median_account, 'p2')
  // 真实差异取中间的那个号
  assert.equal(
    pooledCap([1000, 1700, 1200].map((cap, i) => ({ cap, span: 0.3, spend: cap * 0.3, account_id: `r${i}` }))).cap,
    1200,
  )
  // 只有两个号:无从判断哪个被污染,保守取低
  assert.equal(pooledCap([{ cap: 10, span: 0.3, spend: 3, account_id: 'a' }, { cap: 100, span: 0.3, spend: 30, account_id: 'b' }]).cap, 10)
})

test('清洗:报错没记花费的请求在跑的段整段剪掉,后面的点扣掉这段的比例和花费', () => {
  const ws = 1_000_000_000_000
  // 真实总额 $100(每 1% 花 $1)。4%–6% 这三段网关的请求都报错了:CLI 跑了、额度用了,日志记 $0。
  const rows = []
  const failed = []
  const points = []
  let t = ws + MIN
  for (let pp = 1; pp <= 12; pp++) {
    if (pp >= 4 && pp <= 6) failed.push({ start: t, end: t + 60_000 })
    else rows.push({ start: t, end: t + 1000, cost: 1 })
    t += 10 * MIN
    points.push({ u: pp / 100, first: t })
  }
  const raw = windowCrossings(points, rows, { windowStart: ws, windowMs: 5 * H })
  assert.ok(seriesCap(raw).cap < 80, '不清洗:报错那三段比例涨了、花费没记上,总额被拉低')
  const clean = cleanCrossings(raw, { rows, failed, windowStart: ws })
  assert.ok(Math.abs(clean.dropped - 0.03) < 1e-9, JSON.stringify(clean.dropped))
  assert.equal(clean.crossings.length, raw.length - 3)
  // 剪掉的段之后的点扣掉了 3 个百分点和那三段的花费,其余各段首尾相接
  assert.ok(Math.abs(clean.crossings.at(-1).u - 0.09) < 1e-9)
  assert.ok(Math.abs(clean.crossings.at(-1).s - 9) < 1e-9)
  assert.equal(clean.crossings.at(-1).t, raw.at(-1).t)
  const est = seriesCap(clean.crossings)
  assert.ok(Math.abs(est.cap - 100) < 1e-6, JSON.stringify(est))
  assert.ok(Math.abs(est.span - 0.09) < 1e-9)
  // 报错请求只要和段有重叠就算:跨在两段交界上的,两段都剪;只碰到端点的不算
  const four = [
    { u: 0, s: 0, t: ws },
    { u: 0.1, s: 10, t: ws + H },
    { u: 0.11, s: 11, t: ws + 2 * H },
    { u: 0.2, s: 20, t: ws + 3 * H },
    { u: 0.3, s: 30, t: ws + 4 * H },
  ]
  const busy = [{ start: ws, end: ws + 4 * H, cost: 30 }]
  const straddle = cleanCrossings(four, { rows: busy, failed: [{ start: ws + 2 * H - MIN, end: ws + 2 * H + MIN }] })
  assert.deepEqual(
    straddle.crossings.map((p) => [Math.round(p.u * 100), Math.round(p.s)]),
    [
      [0, 0],
      [10, 10],
      [20, 20],
    ],
  )
  assert.ok(Math.abs(straddle.dropped - 0.1) < 1e-9)
  const touching = cleanCrossings(four, { rows: busy, failed: [{ start: ws + 4 * H, end: ws + 5 * H }] })
  assert.equal(touching.dropped, 0)
})

test('清洗:比例涨了 ≥ 2 个百分点而网关没有计费请求在跑的段剪掉;1 个百分点的取整抖动保留', () => {
  const ws = 1_000_000_000_000
  // 0%→10%:网关花 $10;10%→15%:号在别处被用,网关没在跑;15%→25%:网关花 $10;
  // 25%→26%:网关没在跑,但只涨 1 个百分点(读数取整),保留。
  const rows = [
    { start: ws - 2 * H, end: ws + 2.5 * H, cost: 3 }, // 窗口开始前的请求:不算这个窗口在跑
    { start: ws + 0.5 * H, end: ws + 0.6 * H, cost: 10 },
    { start: ws + 2.5 * H, end: ws + 2.6 * H, cost: 10 },
  ]
  const crossings = [
    { u: 0, s: 0, t: ws },
    { u: 0.1, s: 10, t: ws + H },
    { u: 0.15, s: 10, t: ws + 2 * H },
    { u: 0.25, s: 20, t: ws + 3 * H },
    { u: 0.26, s: 20, t: ws + 4 * H },
  ]
  assert.ok(seriesCap(crossings).cap < 90)
  const clean = cleanCrossings(crossings, { rows, windowStart: ws })
  assert.ok(Math.abs(clean.dropped - 0.05) < 1e-9)
  assert.deepEqual(
    clean.crossings.map((p) => [Math.round(p.u * 100), Math.round(p.s)]),
    [
      [0, 0],
      [10, 10],
      [20, 20],
      [21, 20],
    ],
  )
  assert.ok(Math.abs(seriesCap(clean.crossings).cap - 100) < 1e-6)
  // 有计费请求跨着这段在跑:不剪
  const busy = cleanCrossings(crossings, {
    rows: [...rows, { start: ws + 1.5 * H, end: ws + 1.7 * H, cost: 0.01 }],
    windowStart: ws,
  })
  assert.equal(busy.dropped, 0)
  assert.equal(busy.crossings.length, crossings.length)
})

test('清洗:reset 与上一个窗口矛盾(间隔不到一个窗口长)的窗口整个不用;失败请求按同一口径取', (t) => {
  const s = store(t)
  const now = Date.now()
  const ws = now - 20 * H
  const r1 = ws + 5 * H
  const r2 = r1 + 2 * H // 离上一个 reset 只有 2 小时:5 小时窗口不可能这样
  const r3 = r2 + 5 * H
  const insert = s.db.prepare(
    'INSERT INTO plan_usage_readings (account_id, window_key, window_reset, util_bp, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  const read = (reset, u, at) => insert.run('acc-x', '5h', reset, Math.round(u * 1e4), at, at)
  // 窗口 1:每 1% $1
  read(r1, 0.1, ws + H)
  read(r1, 0.3, ws + 3 * H)
  // 窗口 2(矛盾):比例涨到 90%,网关只花了 $1 —— 不剔掉的话跨度最大,把这个号拉到 $1 左右
  read(r2, 0.2, r1 + 0.25 * H)
  read(r2, 0.9, r1 + 1.5 * H)
  // 窗口 3:离窗口 2 的 reset 正好 5 小时,正常
  read(r3, 0.1, r2 + 0.5 * H)
  read(r3, 0.2, r2 + 1.5 * H)
  const spend = [
    { start: ws + 0.5 * H, end: ws + 0.5 * H + MIN, cost: 10 },
    { start: ws + 2 * H, end: ws + 2 * H + MIN, cost: 20 },
    { start: r1 + 0.1 * H, end: r1 + 0.1 * H + MIN, cost: 0.3 },
    { start: r1 + H, end: r1 + H + MIN, cost: 0.7 },
    { start: r2 + 0.25 * H, end: r2 + 0.25 * H + MIN, cost: 10 },
    { start: r2 + H, end: r2 + H + MIN, cost: 10 },
  ]
  const calls = []
  const usageRepo = {
    listVmSpendRows: (vm, since) => spend.filter((r) => r.start >= Date.parse(since)),
    listVmFailedRows: (vm, since, opts) => {
      calls.push({ vm, opts })
      return []
    },
  }
  const account = { account_id: 'acc-x', vm_id: 'vm-x', unified: {} }
  const series = s.calibration.seriesFor(account, '5h', { usageRepo, now })
  assert.equal(series.length, 2, JSON.stringify(series))
  assert.deepEqual(
    series.map((x) => Math.round(x.cap)),
    [100, 100],
  )
  assert.ok(series.every((x) => x.dropped === 0))
  assert.deepEqual(calls, [{ vm: 'vm-x', opts: { fable: 'exclude', minDurationMs: 5000 } }])
  assert.ok(s.calibration.rebuild('acc-x', [account], { usageRepo, now }))
  assert.equal(s.calibration.get('acc-x', '5h').cap_usd, 100)

  // 窗口 3 里有一笔报错没记花费的请求跨着 10%→20%:这段剪掉,窗口 3 只剩起点一段
  usageRepo.listVmFailedRows = () => [{ start: r2 + 0.75 * H, end: r2 + 0.8 * H }]
  const cut = s.calibration.seriesFor(account, '5h', { usageRepo, now })
  assert.equal(cut.length, 2)
  assert.ok(Math.abs(cut[1].dropped - 0.1) < 1e-9, JSON.stringify(cut[1]))
  assert.ok(Math.abs(cut[1].span - 0.1) < 1e-9)
})

test('listVmFailedRows:报错、没记花费、跑够 5 秒的请求;fable 口径同 listVmSpendRows', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-plans-failed-'))
  const db = createDatabase({ dbPath: path.join(dir, 'plans.db') })
  t.after(() => db.close?.())
  const logs = new UsageLogsRepo(db)
  const now = Date.now()
  const at = (agoMin) => new Date(now - agoMin * 60e3).toISOString()
  let n = 0
  const row = (fields) => {
    n++
    logs.insertSummary({
      id: `f${n}`,
      request_id: `f${n}`,
      vm_id: 'vm-02',
      model: 'claude-opus-5-5',
      status: 502,
      ...fields,
    })
  }
  row({ created_at: at(60), duration_ms: 60_000, total_cost: 0, error_code: 'native_cli_error' }) // 算
  row({ created_at: at(50), duration_ms: 5000, error_code: 'worker_timeout' }) // 花费为空也算,正好 5 秒
  row({ created_at: at(40), duration_ms: 4999, total_cost: 0, error_code: 'slot_busy' }) // 太短
  row({ created_at: at(30), duration_ms: 60_000, total_cost: 0.5, error_code: 'native_cli_error' }) // 记了花费
  row({ created_at: at(20), duration_ms: 60_000, total_cost: 0, status: 200 }) // 没报错
  row({ created_at: at(20), duration_ms: 60_000, total_cost: 0, error_code: '' }) // 空错误码
  row({
    created_at: at(10),
    duration_ms: 30_000,
    total_cost: 0,
    error_code: 'native_cli_error',
    model: 'claude-fable-5-2',
  })
  row({ created_at: at(10), duration_ms: 60_000, total_cost: 0, error_code: 'native_cli_error', vm_id: 'vm-03' }) // 别的 VM
  row({ created_at: at(200), duration_ms: 60_000, total_cost: 0, error_code: 'native_cli_error' }) // 早于起点
  const since = at(120)
  const failed = logs.listVmFailedRows('vm-02', since)
  assert.deepEqual(
    failed.map((r) => [r.start, r.end - r.start]).sort((a, b) => a[0] - b[0]),
    [
      [Date.parse(at(60)), 60_000],
      [Date.parse(at(50)), 5000],
    ],
  )
  assert.equal(logs.listVmFailedRows('vm-02', since, { fable: 'include' }).length, 3)
  assert.deepEqual(
    logs.listVmFailedRows('vm-02', since, { fable: 'only' }).map((r) => r.end - r.start),
    [30_000],
  )
  assert.equal(logs.listVmFailedRows('vm-02', since, { minDurationMs: 4999 }).length, 3)
  assert.deepEqual(logs.listVmFailedRows('', since), [])
  // 计费行仍只给 listVmSpendRows
  assert.deepEqual(
    logs.listVmSpendRows('vm-02', since).map((r) => r.cost),
    [0.5],
  )
})
