/**
 * Claude 套餐(plan)store + 请求门控。
 *
 * 套餐给用户三个窗口上限:5 小时、7 天、Fable。每个窗口二选一:
 *   fixed —— limit 是美元花费上限(滚动窗口,按 usage_logs.total_cost 聚合);
 *   auto  —— 对齐某个 Claude 账号的对应窗口:窗口总额由 plan-calibration 按账号
 *     「分阶段增量反推」(总额 ≥ Δ网关花费 ÷ (Δ已用比例 + 1%),取所有阶段最大值),
 *     对齐同一账号的套餐共用;Fable 直接用官方 extra_usage 的月度上限(美分 → 美元)。
 *     每位成员在这个美元预算内各自计花费。
 * 任一窗口剩余不足 1% 即拒绝请求(“当前额度不足”)。总额还没校准出来时按无额度
 * 处理(唯一例外:账号窗口用量仍为 0 —— 窗口本来就是空的,按满额放行,
 * 否则第一笔花费永远不会发生、也就永远校准不出来)。
 */

import crypto from 'node:crypto'
import { resolveStoreDb } from '../db/database.mjs'
import { PlansRepo } from '../db/repos/plans-repo.mjs'
import { WINDOW_5H_MS, WINDOW_7D_MS, WINDOW_FABLE_MS, parseResetMs } from '../pool/quota-window.mjs'
import { PlanCalibration, accountWindowNow, hasWeeklyFable, normUtil } from './plan-calibration.mjs'

export const PLAN_MODES = ['fixed', 'auto']
// fable 模式额外支持的第三窗口;'off' = 未配置,fable 模型请求回退 5h/7d 门控。
export const PLAN_FABLE_MODES = ['off', 'fixed', 'auto']
export const PLAN_WINDOWS = ['5h', '7d', 'fable']
// Fable(usage-credits)模型按官方命名族识别。
export function isFableModel(model) {
  return /^claude-fable\b/i.test(String(model || '').toLowerCase())
}
function windowMs(key, { weeklyFable = false } = {}) {
  if (key === 'fable') return weeklyFable ? WINDOW_7D_MS : WINDOW_FABLE_MS
  return key === '7d' ? WINDOW_7D_MS : WINDOW_5H_MS
}
export const PLAN_LOW_RATIO = 0.01 // 剩余低于 1% 直接拒绝
/**
 * 对齐账号的窗口总额下限(美元)。读数不够、推算偏低或还没推算出来时按这个金额,
 * 避免因数据不足用不了;推算超过它就按推算。账号失效 / 没开通 Fable 不适用。
 */
export const PLAN_AUTO_MIN_USD = 5
function withAutoFloor(cap) {
  const n = Number(cap) || 0
  return n > PLAN_AUTO_MIN_USD ? n : PLAN_AUTO_MIN_USD
}

function nowIso() {
  return new Date().toISOString()
}

function clampLimit(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.round(Math.min(n, 1_000_000_000) * 1e6) / 1e6
}

function modeOf(value) {
  return value === 'auto' ? 'auto' : 'fixed'
}

function fableModeOf(value) {
  return value === 'auto' || value === 'fixed' ? value : 'off'
}

function accountIdOf(value) {
  return String(value || '').trim()
}

export class PlanStore {
  constructor({ dataDir, db } = {}) {
    this.db = resolveStoreDb({ db, dataDir })
    this.repo = new PlansRepo(this.db)
    this.calibration = new PlanCalibration(this.db)
  }

  rebind(db) {
    this.db = db
    this.repo = new PlansRepo(db)
    this.calibration.rebind(db)
  }

  /** 账号窗口的总额校准(auto 模式共用)。 */
  getCalibration(accountId, key) {
    return this.calibration.get(accountId, key)
  }

  observeAccount(account, opts = {}) {
    return this.calibration.observe(account, opts)
  }

  resetCalibration(accountId) {
    this.calibration.reset(accountId)
  }

  rebuildCalibration(account, opts = {}) {
    return this.calibration.rebuildFromReadings(account, opts)
  }

  /**
   * 用户在某套餐某窗口的当前窗口起点(ms);没有进行中的窗口返回 null。
   * 规则同官方 5 小时会话:用户在本套餐下第一笔有花费的请求开启窗口,窗口到期后
   * 下一笔请求再开启新窗口。起点由 usage_logs 推导,缓存在 plan_user_windows。
   */
  userWindowStart(userId, planId, key, { usageRepo, now = Date.now(), excludeFable = false, weeklyFable = false } = {}) {
    const uid = String(userId || '')
    const pid = String(planId || '')
    if (!uid || !pid || typeof usageRepo?.firstUserPlanCostMs !== 'function') return null
    const ms = windowMs(key, { weeklyFable })
    const row = this.db
      .prepare('SELECT started_at FROM plan_user_windows WHERE user_id = ? AND plan_id = ? AND window_key = ?')
      .get(uid, pid, key)
    const cached = row ? Number(row.started_at) : null
    if (cached != null && now < cached + ms) return cached
    // 从缓存窗口的结束(没有缓存则从头)往后,一个窗口一个窗口推进到现在。
    const opts = { fableOnly: key === 'fable', excludeFable: key !== 'fable' && excludeFable }
    let cursor = cached != null ? cached + ms : 0
    let latest = cached
    let active = null
    for (let i = 0; i < 10_000; i++) {
      const t = usageRepo.firstUserPlanCostMs(uid, pid, new Date(cursor).toISOString(), opts)
      if (t == null || t > now) break
      latest = t
      if (now < t + ms) {
        active = t
        break
      }
      cursor = t + ms
    }
    if (latest != null && latest !== cached) {
      this.db
        .prepare(
          `INSERT INTO plan_user_windows (user_id, plan_id, window_key, started_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (user_id, plan_id, window_key) DO UPDATE SET started_at = excluded.started_at`,
        )
        .run(uid, pid, key, latest)
    }
    return active
  }

  /** 被任一套餐 auto 窗口对齐的账号 id(校准循环只刷新这些账号的官方用量)。 */
  alignedAccountIds() {
    const ids = new Set()
    for (const plan of this.list()) {
      if (plan.mode_5h === 'auto' && plan.account_id_5h) ids.add(plan.account_id_5h)
      if (plan.mode_7d === 'auto' && plan.account_id_7d) ids.add(plan.account_id_7d)
      if (plan.mode_fable === 'auto' && plan.account_id_fable) ids.add(plan.account_id_fable)
    }
    return ids
  }

  list() {
    return this.repo.list()
  }

  get(id) {
    return this.repo.getById(id)
  }

  create({ name, notes = '', mode_5h = 'fixed', limit_5h = 0, account_id_5h = '', mode_7d = 'fixed', limit_7d = 0, account_id_7d = '', mode_fable = 'off', limit_fable = 0, account_id_fable = '' } = {}) {
    const clean = assertPlanName(name)
    if (this.repo.getByName(clean)) {
      const err = new Error('套餐名称已存在')
      err.code = 'plan_name_exists'
      throw err
    }
    const rec = {
      id: crypto.randomUUID(),
      name: clean,
      notes: String(notes || '').slice(0, 500),
      mode_5h: modeOf(mode_5h),
      limit_5h: clampLimit(limit_5h),
      account_id_5h: accountIdOf(account_id_5h),
      mode_7d: modeOf(mode_7d),
      limit_7d: clampLimit(limit_7d),
      account_id_7d: accountIdOf(account_id_7d),
      mode_fable: fableModeOf(mode_fable),
      limit_fable: clampLimit(limit_fable),
      account_id_fable: accountIdOf(account_id_fable),
      created_at: nowIso(),
      updated_at: nowIso(),
    }
    assertPlanShape(rec)
    return this.repo.insert(rec)
  }

  update(id, patch = {}) {
    const rec = this.repo.getById(id)
    if (!rec) return null
    const next = { ...rec }
    if (patch.name != null) {
      const clean = assertPlanName(patch.name)
      const clash = this.repo.getByName(clean)
      if (clash && clash.id !== id) {
        const err = new Error('套餐名称已存在')
        err.code = 'plan_name_exists'
        throw err
      }
      next.name = clean
    }
    if (patch.notes != null) next.notes = String(patch.notes || '').slice(0, 500)
    for (const k of ['5h', '7d', 'fable']) {
      const modeKey = `mode_${k}`
      const limitKey = `limit_${k}`
      const accountKey = `account_id_${k}`
      if (patch[modeKey] != null) next[modeKey] = k === 'fable' ? fableModeOf(patch[modeKey]) : modeOf(patch[modeKey])
      if (patch[limitKey] != null) next[limitKey] = clampLimit(patch[limitKey])
      if (patch[accountKey] !== undefined) next[accountKey] = accountIdOf(patch[accountKey])
    }
    assertPlanShape(next)
    next.updated_at = nowIso()
    return this.repo.update(next)
  }

  /**
   * 用户名下套餐(多套餐),按绑定顺序返回;花费排队:先归属第一个有剩余的套餐。
   * 默认只返回未到期的;includeExpired 时连已到期的一起返回(带 expires_at / expired)。
   */
  listUserPlans(userId, { includeStatus = false, includeExpired = false, usageRepo, accountsRepo, now = Date.now() } = {}) {
    const rows = this.userPlanRows(userId, { now })
    const plans = rows
      .filter((r) => includeExpired || !r.expired)
      .map((r) => {
        const plan = this.get(r.plan_id)
        return plan ? { ...plan, expires_at: r.expires_at, expired: r.expired, days_left: r.days_left } : null
      })
      .filter(Boolean)
    if (!includeStatus) return plans
    return plans.map((plan) => ({
      ...plan,
      windows: Object.fromEntries(
        PLAN_WINDOWS.map((key) => [key, planWindowStatus(plan, key, { userId, usageRepo, accountsRepo, plansRepo: this })]),
      ),
    }))
  }

  /** 用户的套餐绑定行:{ plan_id, position, expires_at, expired, days_left(北京日历日之差) }。 */
  userPlanRows(userId, { now = Date.now() } = {}) {
    return this.db
      .prepare('SELECT plan_id, position, expires_at FROM user_plans WHERE user_id = ? ORDER BY position, plan_id')
      .all(String(userId || ''))
      .map((r) => {
        const exp = r.expires_at ? Date.parse(r.expires_at) : NaN
        const has = Number.isFinite(exp)
        return {
          plan_id: r.plan_id,
          position: Number(r.position) || 0,
          expires_at: has ? new Date(exp).toISOString() : null,
          expired: has && exp <= now,
          days_left: has ? calendarDaysLeft(exp, now) : null,
        }
      })
  }

  /**
   * 覆盖式绑定用户套餐列表;非法/已删除的套餐 id 忽略。
   * expires:{ [planId]: ISO 时间 | null(永久) };没给的套餐保留原到期时间(新绑定 = 永久)。
   */
  setUserPlans(userId, ids, { expires, clearLapse = false } = {}) {
    const uid = String(userId || '')
    const clean = [...new Set((Array.isArray(ids) ? ids : []).map((v) => String(v || '').trim()).filter(Boolean))]
    const valid = clean.filter((id) => !!this.get(id))
    const previous = new Map(this.userPlanRows(uid).map((r) => [r.plan_id, r.expires_at]))
    const given = expires && typeof expires === 'object' && !Array.isArray(expires) ? expires : {}
    const expiryOf = (id) => {
      if (!Object.hasOwn(given, id)) return previous.get(id) ?? null
      const raw = given[id]
      if (raw == null || raw === '') return null
      const t = Date.parse(String(raw))
      if (!Number.isFinite(t)) {
        const err = new Error('套餐到期时间无效')
        err.code = 'plan_expiry_invalid'
        throw err
      }
      return new Date(t).toISOString()
    }
    const rows = valid.map((id) => [id, expiryOf(id)])
    const del = this.db.prepare('DELETE FROM user_plans WHERE user_id = ?')
    const ins = this.db.prepare('INSERT INTO user_plans (user_id, plan_id, position, expires_at) VALUES (?, ?, ?, ?)')
    del.run(uid)
    rows.forEach(([id, exp], i) => ins.run(uid, id, i, exp))
    // 重新分配了套餐(或管理员明确改为不限额)才解除到期拦截;只改别的字段、套餐仍为空时保持拦截。
    if (valid.length || clearLapse) this.clearPlanLapse(uid)
    return valid
  }

  /**
   * 回收到期套餐:删掉 expires_at 已过的绑定行,写回收记录。返回 [{ user_id, plans, blocked }],
   * blocked = 回收后用户名下已没有套餐(之后的请求按「套餐已到期」拦截)。
   */
  reclaimExpiredPlans({ now = Date.now() } = {}) {
    const nowIso = new Date(now).toISOString()
    const rows = this.db
      .prepare('SELECT user_id, plan_id, expires_at FROM user_plans WHERE expires_at IS NOT NULL ORDER BY user_id, position')
      .all()
      .filter((r) => {
        const t = Date.parse(r.expires_at)
        return Number.isFinite(t) && t <= now
      })
    if (!rows.length) return []
    const byUser = new Map()
    for (const r of rows) {
      if (!byUser.has(r.user_id)) byUser.set(r.user_id, [])
      byUser.get(r.user_id).push(r)
    }
    const del = this.db.prepare('DELETE FROM user_plans WHERE user_id = ? AND plan_id = ?')
    const out = []
    for (const [uid, list] of byUser) {
      const reclaimed = list.map((r) => ({
        plan_id: r.plan_id,
        name: this.get(r.plan_id)?.name || r.plan_id,
        expires_at: new Date(Date.parse(r.expires_at)).toISOString(),
      }))
      for (const r of list) del.run(uid, r.plan_id)
      const prev = this.planLapse(uid)
      const merged = [...(prev?.plans || []).filter((p) => !reclaimed.some((x) => x.plan_id === p.plan_id)), ...reclaimed]
      this.db
        .prepare(
          `INSERT INTO user_plan_lapses (user_id, plans, reclaimed_at) VALUES (?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET plans = excluded.plans, reclaimed_at = excluded.reclaimed_at`,
        )
        .run(uid, JSON.stringify(merged.slice(-20)), nowIso)
      const left = this.db.prepare('SELECT COUNT(*) AS n FROM user_plans WHERE user_id = ?').get(uid)
      out.push({ user_id: uid, plans: reclaimed, blocked: !(Number(left?.n) > 0) })
    }
    return out
  }

  /** 到期回收记录:{ reclaimed_at, plans:[{plan_id,name,expires_at}] };没有为 null。 */
  planLapse(userId) {
    const row = this.db.prepare('SELECT plans, reclaimed_at FROM user_plan_lapses WHERE user_id = ?').get(String(userId || ''))
    if (!row) return null
    let plans = []
    try {
      const parsed = JSON.parse(row.plans || '[]')
      if (Array.isArray(parsed)) plans = parsed
    } catch {}
    return { reclaimed_at: row.reclaimed_at, plans }
  }

  /** 用户被到期拦截:名下没有套餐,且有回收记录。 */
  isPlanLapsed(userId) {
    const uid = String(userId || '')
    const left = this.db.prepare('SELECT COUNT(*) AS n FROM user_plans WHERE user_id = ?').get(uid)
    if (Number(left?.n) > 0) return false
    return !!this.planLapse(uid)
  }

  clearPlanLapse(userId) {
    this.db.prepare('DELETE FROM user_plan_lapses WHERE user_id = ?').run(String(userId || ''))
  }

  /** 所有有套餐的用户的到期情况(每日到期报告用)。 */
  planExpiryReport({ now = Date.now(), usernameOf = (id) => id } = {}) {
    const users = this.db.prepare('SELECT DISTINCT user_id FROM user_plans').all().map((r) => r.user_id)
    const out = []
    for (const uid of users) {
      const name = usernameOf(uid)
      if (!name) continue
      const plans = this.userPlanRows(uid, { now })
        .map((r) => ({ ...r, name: this.get(r.plan_id)?.name || null }))
        .filter((r) => r.name)
      if (plans.length) out.push({ user_id: uid, username: name, plans })
    }
    // 套餐已全部到期回收、仍被拦截的用户。
    for (const row of this.db.prepare('SELECT user_id FROM user_plan_lapses').all()) {
      if (users.includes(row.user_id) || !this.isPlanLapsed(row.user_id)) continue
      const name = usernameOf(row.user_id)
      if (!name) continue
      const lapse = this.planLapse(row.user_id)
      out.push({
        user_id: row.user_id,
        username: name,
        lapsed: true,
        plans: (lapse?.plans || []).map((p) => ({
          plan_id: p.plan_id,
          name: p.name,
          expires_at: p.expires_at,
          expired: true,
          reclaimed: true,
          days_left: null,
        })),
      })
    }
    return out
  }

  clearUserPlans(userId) {
    this.db.prepare('DELETE FROM user_plans WHERE user_id = ?').run(String(userId || ''))
    this.clearPlanLapse(userId)
  }

  assignedUserIds(planId) {
    return this.db
      .prepare('SELECT user_id FROM user_plans WHERE plan_id = ? ORDER BY position')
      .all(String(planId || ''))
      .map((r) => r.user_id)
  }

  remove(id) {
    const ok = this.repo.softDelete(id, nowIso())
    if (ok) {
      this.db.prepare('DELETE FROM user_plans WHERE plan_id = ?').run(String(id))
      this.db.prepare('DELETE FROM plan_user_windows WHERE plan_id = ?').run(String(id))
    }
    return ok
  }
}

function assertPlanName(name) {
  const clean = String(name || '').trim()
  if (!clean || clean.length > 60) {
    const err = new Error('套餐名称必填,且不超过 60 个字符')
    err.code = 'plan_name_invalid'
    throw err
  }
  return clean
}

function assertPlanShape(rec) {
  for (const k of PLAN_WINDOWS) {
    if (k === 'fable' && rec.mode_fable === 'off') continue
    if (rec[`mode_${k}`] === 'auto' && !rec[`account_id_${k}`]) {
      const err = new Error('自动对齐必须选择账号')
      err.code = 'plan_account_required'
      throw err
    }
    // Fable 固定额度可以是 0 = 本套餐不含 Fable 额度(Fable 请求不走这个套餐);5h/7d 必须 > 0。
    if (rec[`mode_${k}`] === 'fixed' && !(rec[`limit_${k}`] > 0) && !(k === 'fable' && rec.limit_fable === 0)) {
      const err = new Error('固定额度必须是大于 0 的美元金额')
      err.code = 'plan_limit_invalid'
      throw err
    }
  }
}

/**
 * 账号 extra_usage(官方 usage-credits / Fable 额度)读数。官方金额是货币最小单位
 * (美元即美分),这里换算成美元;utilization 统一成 0..1。
 */
export function accountFableUsage(account, now = Date.now()) {
  const eu = account?.unified?.extra_usage || {}
  const reset = eu.resets_at ?? eu.resetsAt ?? null
  const resetMs = parseResetMs(reset)
  const elapsed = Number.isFinite(resetMs) && resetMs <= now
  const enabled = eu.is_enabled === true || eu.isEnabled === true
  const minor = (v) => {
    const n = Number(v)
    return v == null || !Number.isFinite(n) || n <= 0 ? 0 : n / 100
  }
  return {
    enabled,
    utilization: enabled && !elapsed ? normUtil(eu.utilization) || 0 : 0,
    reset: elapsed ? null : reset,
    monthly_limit_usd: minor(eu.monthly_limit ?? eu.monthlyLimit),
    used_usd: enabled && !elapsed ? minor(eu.used_credits ?? eu.usedCredits) : 0,
  }
}

/** Fable 窗口总额:官方月度上限优先;没有上限时用 已用金额 ÷ 已用比例。 */
function fableCapUsd(fable) {
  if (fable.monthly_limit_usd > 0) return fable.monthly_limit_usd
  if (fable.used_usd > 0 && fable.utilization >= 0.01) return Math.round((fable.used_usd / fable.utilization) * 1e4) / 1e4
  return 0
}

/**
 * 用户自己的窗口:{ since, reset, idle }。有 plansRepo 时按用户在本套餐的使用计时
 * (idle = 没有进行中的窗口,已用按 0);没有时(单测/旧调用)退回滚动窗口。
 */
/** 套餐配了 Fable 窗口:fable 请求只走 Fable 窗口,5h/7d 不计它的花费,也不由它开启计时。 */
function hasFableWindow(plan) {
  return fableModeOf(plan?.mode_fable) !== 'off'
}

function userWindow(plan, key, { userId, usageRepo, plansRepo, now, weeklyFable = false }) {
  const ms = windowMs(key, { weeklyFable })
  if (!userId) return { since: null, reset: null, idle: true }
  if (typeof plansRepo?.userWindowStart !== 'function' || typeof usageRepo?.firstUserPlanCostMs !== 'function') {
    return { since: new Date(now - ms).toISOString(), reset: null, idle: false }
  }
  const excludeFable = key !== 'fable' && hasFableWindow(plan)
  const start = plansRepo.userWindowStart(userId, plan?.id, key, { usageRepo, now, excludeFable, weeklyFable })
  if (start == null) return { since: null, reset: null, idle: true }
  return { since: new Date(start).toISOString(), reset: new Date(start + ms).toISOString(), idle: false }
}

const roundRatio = (n) => Math.round(Math.min(1, Math.max(0, n)) * 1e4) / 1e4

function statusOf({ mode, state, usedUsd = null, cap = null, utilization = null, reset = null, label = '', accountId, calibration = null, idle = false, accountReset = null, floored = false }) {
  const limited = cap != null && cap > 0
  const remaining = limited ? roundRatio((cap - (usedUsd || 0)) / cap) : state === 'fresh' || state === 'unset' ? null : 0
  return {
    mode,
    state,
    used: usedUsd,
    limit: limited ? cap : state === 'fresh' || state === 'unset' ? null : 0,
    remaining,
    used_ratio: limited ? roundRatio((usedUsd || 0) / cap) : state === 'fresh' ? 0 : null,
    used_usd: usedUsd,
    limit_usd: limited ? cap : state === 'fresh' || state === 'unset' ? null : 0,
    remaining_usd: limited ? Math.max(0, cap - (usedUsd || 0)) : state === 'fresh' || state === 'unset' ? null : 0,
    sampled: limited,
    utilization,
    reset_at: reset || null,
    label,
    ...(accountId ? { account_id: accountId } : {}),
    ...(calibration ? { calibration } : {}),
    ...(state === 'unset' ? { unset: true } : {}),
    ...(state === 'missing' ? { missing: true } : {}),
    ...(state === 'fable_disabled' ? { fable_disabled: true } : {}),
    ...(state === 'none' ? { none: true } : {}),
    ...(idle ? { idle: true } : {}),
    ...(accountReset ? { account_reset_at: accountReset } : {}),
    ...(floored ? { floored: true } : {}),
  }
}

/**
 * 用户在某套餐某窗口的状态。窗口按**用户自己的使用**计时(第一笔有花费的请求开启,
 * 到期后下一笔请求再开启),reset_at 是用户自己的重置时间。总额:fixed = 美元上限;
 * auto = 对齐账号校准出的窗口总额(账号只决定总额,不决定用户的计时)。预算只统计
 * 归属到本套餐的花费(多套餐排队);fable 窗口只统计 claude-fable* 模型。
 * state:ok 正常(对齐账号的总额不足 $5 或还没推算出来时按 $5,floored=true)
 *   | unset 未配置 | missing 对齐账号失效 | fable_disabled 账号没开通 Fable 额度
 *   | none 套餐不含该额度(Fable 固定 0)。
 * idle=true:用户在这个窗口还没有进行中的计时(已用 0%)。
 * remaining/used_ratio 为 0..1;remaining=null 表示不参与门控。
 */
export function planWindowStatus(plan, windowKey, { userId, usageRepo, accountsRepo, plansRepo = null, now = Date.now() } = {}) {
  const key = PLAN_WINDOWS.includes(windowKey) ? windowKey : '5h'
  const mode = key === 'fable' ? fableModeOf(plan?.mode_fable) : plan?.[`mode_${key}`] === 'auto' ? 'auto' : 'fixed'
  // 未配置 fable 额度:fable 模型请求回退 5h/7d,窗口本身不参与门控。
  if (key === 'fable' && mode === 'off') return statusOf({ mode: 'off', state: 'unset' })
  // Fable 固定额度 0:套餐不含 Fable,fable 请求在这个套餐上一律拒绝(排队到下一个套餐)。
  if (key === 'fable' && mode === 'fixed' && !(Number(plan?.limit_fable) > 0)) return statusOf({ mode, state: 'none' })
  // Team 高级席位:对齐账号有 Fable 7 天窗口 → 套餐的 Fable 窗口也按 7 天、按该窗口校准。
  const fableAccount = key === 'fable' && mode === 'auto' ? accountsRepo?.get?.(plan.account_id_fable) || null : null
  const weeklyFable = hasWeeklyFable(fableAccount)
  const win = userWindow(plan, key, { userId, usageRepo, plansRepo, now, weeklyFable })
  const spendOpts = { planId: plan?.id || null, fableOnly: key === 'fable', excludeFable: key !== 'fable' && hasFableWindow(plan) }
  const usedUsd = win.idle || !win.since ? 0 : Number(usageRepo?.sumUserCost?.(userId, win.since, spendOpts)) || 0
  const own = { usedUsd, reset: win.reset, idle: win.idle && !!userId }
  if (mode !== 'auto') {
    return statusOf({ mode, state: 'ok', cap: Number(plan[`limit_${key}`]) || 0, ...own })
  }
  const account = accountsRepo?.get?.(plan[`account_id_${key}`]) || null
  // 对齐账号已失效 = 没有可依据的额度:按无额度处理。
  if (!account) return statusOf({ mode, state: 'missing' })
  const label = account.name || account.email || account.account_id
  const base = { mode, label, accountId: account.account_id }
  if (key === 'fable' && !weeklyFable) {
    const fable = accountFableUsage(account, now)
    if (!fable.enabled) return statusOf({ ...base, state: 'fable_disabled', utilization: 0 })
    // 官方月度上限是准确值,原样使用;只有反推 / 未知时套 $5 下限。
    const exact = fable.monthly_limit_usd > 0
    const estimated = fableCapUsd(fable)
    const cap = exact ? fable.monthly_limit_usd : withAutoFloor(estimated)
    const floored = !exact && estimated < PLAN_AUTO_MIN_USD
    return statusOf({ ...base, ...own, state: 'ok', cap, utilization: fable.utilization, accountReset: fable.reset, floored })
  }
  const w = accountWindowNow(account, key, now)
  const cal = plansRepo?.getCalibration?.(account.account_id, key) || null
  const estimated = cal?.cap_usd > 0 ? cal.cap_usd : 0
  const calibration = cal
    ? { quality: cal.quality, basis_util: cal.basis_util, basis_usd: cal.basis_usd, updated_at: cal.updated_at }
    : null
  // 推算不足 $5(含还没推算出来)按 $5,超过按推算。
  const cap = withAutoFloor(estimated)
  return statusOf({
    ...base,
    ...own,
    state: 'ok',
    floored: estimated < PLAN_AUTO_MIN_USD,
    cap,
    utilization: w.utilization,
    accountReset: w.elapsed ? null : w.reset,
    calibration,
  })
}

/**
 * The plans one API key may draw on: the user's plans in the user's order,
 * narrowed to the key's bound plan ids when it has any. Each request is still
 * attributed to exactly one of them (assertPlanAvailable), so a key bound to
 * several plans uses them one after another and never charges twice.
 */
export function plansForKey(userPlans, keyPlanIds) {
  const list = Array.isArray(userPlans) ? userPlans.filter(Boolean) : []
  const bound = Array.isArray(keyPlanIds) ? keyPlanIds.map(String) : []
  return bound.length ? list.filter((plan) => bound.includes(plan.id)) : list
}

/**
 * 多套餐排队门控:按绑定顺序找到第一个所有适用窗口剩余 ≥1% 的套餐并归属它;
 * 全部套餐打满才拒绝(报第一个套餐的拒绝原因)。fable 模型只过 Fable 窗口
 * (套餐未配置 fable 时回退 5h/7d)。没有套餐不限。
 */
export function assertPlanAvailable(plans, userId, { model, usageRepo, accountsRepo, plansRepo = null, now = Date.now() } = {}) {
  const list = (Array.isArray(plans) ? plans : [plans]).filter(Boolean)
  if (!list.length || !userId) return { ok: true, plan: null }
  const fableModel = isFableModel(model)
  let firstDeny = null
  for (const plan of list) {
    const windows = fableModel && plan.mode_fable && plan.mode_fable !== 'off' ? ['fable'] : ['5h', '7d']
    let deny = null
    for (const key of windows) {
      const st = planWindowStatus(plan, key, { userId, usageRepo, accountsRepo, plansRepo, now })
      if (st.remaining != null && st.remaining < PLAN_LOW_RATIO) {
        deny = {
          ok: false,
          window: key,
          limit_type: key === '7d' ? 'plan_7d' : key === 'fable' ? 'plan_fable' : 'plan_5h',
          message: st.state === 'none' ? '当前套餐不含 Fable 额度' : '当前额度不足',
          excluded: st.state === 'none',
          plan_id: plan.id,
          plan_name: plan.name,
          mode: st.mode,
          used: st.used,
          limit: st.limit,
          remaining: st.remaining,
          remaining_usd: st.remaining_usd,
          reset_at: st.reset_at,
          account_label: st.label || undefined,
        }
        break
      }
    }
    if (!deny) return { ok: true, plan }
    // 有套餐含 Fable 但已用满时,报「额度不足」,而不是排在前面的「不含 Fable」。
    if (!firstDeny || (firstDeny.excluded && !deny.excluded)) firstDeny = deny
  }
  const { excluded, ...out } = firstDeny
  return out
}

/** auto 套餐编辑页/列表的账号额度:当前已用比例 + 校准出的窗口总额(未校准为 null)。 */
export function accountWindowEstimate(account, key, { plansRepo = null, now = Date.now() } = {}) {
  if (!account) return null
  if (key === 'fable' && !hasWeeklyFable(account)) {
    const f = accountFableUsage(account, now)
    if (!f.enabled) return { utilization: 0, reset_at: f.reset, estimate: null, enabled: false }
    const cap = fableCapUsd(f)
    return { utilization: f.utilization, reset_at: f.reset, estimate: cap > 0 ? cap : null, enabled: true }
  }
  // Team 高级席位的 Fable 7 天窗口:与 5h/7d 一样按读数反推总额(下方通用逻辑)。
  const w = accountWindowNow(account, key, now)
  const cal = plansRepo?.getCalibration?.(account.account_id, key) || null
  return {
    utilization: w.utilization,
    reset_at: w.elapsed ? null : w.reset || null,
    estimate: cal?.cap_usd > 0 ? cal.cap_usd : null,
    effective: withAutoFloor(cal?.cap_usd),
    min_usd: PLAN_AUTO_MIN_USD,
    quality: cal?.quality ?? null,
    basis_util: cal?.basis_util ?? null,
    basis_usd: cal?.basis_usd ?? null,
    calibrated_at: cal?.updated_at ?? null,
  }
}

/** 门控拒绝时的 Anthropic 风格错误体。 */
export function makePlanGateErrorBody(decision) {
  return {
    status: 402,
    body: {
      type: 'error',
      error: {
        type: 'quota_error',
        code: 'plan_quota_exhausted',
        message: decision.message || '当前额度不足',
        limit_type: decision.limit_type,
        plan_mode: decision.mode,
        // 只给剩余百分比:错误体会直达租户的客户端,不暴露美元总额。
        remaining: decision.remaining != null ? Math.round(decision.remaining * 1e4) / 1e4 : null,
        reset_at: decision.reset_at || null,
      },
    },
  }
}

/**
 * 每日套餐到期报告:每行「用户 · 套餐 · 还剩 N 天(日期 到期)」。已到期 / 3 天内到期的排前面;
 * 永久套餐也列出。返回 { summary, lines }(不含标题),文字版和各渠道消息共用。
 */
/** 时区里的日历日编号(天)。 */
function zonedDayNumber(t, timeZone) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(t))
      .map((p) => [p.type, p.value]),
  )
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86_400_000
}

/**
 * 套餐还剩几天 = 到期日期 − 今天日期(默认北京时间的日历日);0 = 今天到期。
 * 不用 ceil(剩余毫秒 / 一天):今天分配的「1 个月」会显示成 31 天,最后一天显示「剩 1 天」。
 */
export function calendarDaysLeft(expiresMs, now = Date.now(), timeZone = 'Asia/Shanghai') {
  return zonedDayNumber(expiresMs, timeZone) - zonedDayNumber(now, timeZone)
}

function planExpiryLines(report, { now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const day = (iso) =>
    new Intl.DateTimeFormat('zh-CN', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
  const rank = (p) => (p.expired ? 0 : p.days_left != null && p.days_left <= 3 ? 1 : p.expires_at ? 2 : 3)
  const rows = []
  for (const user of report || []) {
    for (const p of user.plans || []) {
      const exp = p.expires_at ? Date.parse(p.expires_at) : NaN
      // 剩余天数按报告时区重算,和行里显示的日期一致。
      const days = Number.isFinite(exp) && !p.expired ? calendarDaysLeft(exp, now, timeZone) : p.days_left
      rows.push({ user: user.username, ...p, days_left: days ?? null })
    }
  }
  rows.sort((a, b) => rank(a) - rank(b) || (a.days_left ?? 1e9) - (b.days_left ?? 1e9) || a.user.localeCompare(b.user))
  const expired = rows.filter((r) => r.expired).length
  const soon = rows.filter((r) => !r.expired && r.days_left != null && r.days_left <= 3).length
  const summary = `${report?.length || 0} 位用户 · ${rows.length} 个套餐 · 已到期 ${expired} · 3 天内到期 ${soon}`
  const lines = rows.map((r) => {
    const when = r.reclaimed
      ? `已到期回收(${day(r.expires_at)}),请求被拦截`
      : r.expired
        ? `已到期(${day(r.expires_at)})`
        : r.expires_at
          ? r.days_left != null && r.days_left <= 0
            ? `今天到期(${day(r.expires_at)})`
            : `还剩 ${r.days_left} 天(${day(r.expires_at)} 到期)`
          : '永久'
    const mark = r.expired ? '⛔' : r.days_left != null && r.days_left <= 3 ? '⚠️' : '·'
    return `${mark} ${r.user} · ${r.name} · ${when}`
  })
  return { summary, lines }
}

function reportClock(now, timeZone) {
  const f = new Intl.DateTimeFormat('zh-CN', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  })
  return f.format(new Date(now))
}

/** 报告的纯文字(日志 / 测试用)。 */
export function formatPlanExpiryReport(report, opts = {}) {
  const { summary, lines } = planExpiryLines(report, opts)
  return ['【KIN】每日套餐到期', '', summary, '', ...lines].join('\n')
}

/**
 * 发给通知渠道的消息对象(与 formatNotifyMessage 同形:title / text / subject / sections …)。
 * 渠道只认对象:直接传字符串时 Telegram 等只会发出兜底的「KIN」。
 */
export function planExpiryNotifyMessage(report, { now = Date.now(), timeZone = 'Asia/Shanghai' } = {}) {
  const title = '每日套餐到期'
  const time = reportClock(now, timeZone)
  const zone = timeZone === 'Asia/Shanghai' ? '北京时间' : timeZone
  const { summary, lines } = report?.length
    ? planExpiryLines(report, { now, timeZone })
    : { summary: '当前没有用户绑定套餐。', lines: [] }
  const text = [`【KIN】${title}`, '', summary, ...(lines.length ? ['', ...lines] : []), '', `${time} ${zone}`].join('\n')
  return {
    title,
    subject: `KIN · ${title}`,
    text,
    eventType: 'plan_expiry',
    sections: [{ title: summary, lines: lines.length ? lines : ['—'] }],
    time: `${time}`,
    timeZoneLabel: zone,
  }
}
