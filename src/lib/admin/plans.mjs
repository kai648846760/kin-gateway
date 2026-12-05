/**
 * Claude 套餐(plan)store + 请求门控。
 *
 * 套餐给用户三个窗口上限:5 小时、7 天、Fable。每个窗口二选一:
 *   fixed —— limit 是美元花费上限(滚动窗口,按 usage_logs.total_cost × 模型系数聚合,见下);
 *   auto  —— 对齐一种账号套餐类型(Team 高级 / Team 标准 / Max 5x …,存为
 *     account_id_* = 'tier:<类型>'):同类所有账号的读数一起推算一份窗口总额
 *     (plan-calibration,先剪掉网关看不全花费的段,再取加权中位斜率;每个号取中位数,同类账号再取中位数)。旧套餐里的单个账号 id 仍可用
 *     (按那个账号自己的读数推算),升级时迁移成该账号的类型。
 *     每位成员在这个美元预算内各自计花费;总额不足 $5 或还没推算出来按 $5。
 * 任一窗口剩余不足 1% 即拒绝请求(“当前额度不足”)。
 *
 * 扣额度的规则(2.1.64 / 2.1.65,运营定):请求花费 × 套餐的模型系数 = 扣掉的额度(plan-weights.mjs)。
 *   Opus / Sonnet / Haiku / 其他 —— 扣 5h + 7d(同一个系数,默认 1 / 2 / 40 / 1),门控只看 5h / 7d
 *                                  (Fable 用满不影响);
 *   Fable 模型                   —— 扣 Fable(原价)+ 7d(× Fable 系数,即 fable_7d_weight,默认 3),
 *                                  不扣 5h;门控看 Fable / 7d。7d 用满所有模型都不能用,Fable 用满只停 Fable。
 *   系数在请求时定下来(usage_logs.plan_weight),改系数只影响之后的请求。
 *   Fable 窗口和 7d 窗口同一个起点、同一个刷新时间(没用过 Fable 也一样)。
 */

import crypto from 'node:crypto'
import { resolveStoreDb } from '../db/database.mjs'
import { DEFAULT_FABLE_7D_WEIGHT, PlansRepo, fableWeightOf } from '../db/repos/plans-repo.mjs'
import { WINDOW_5H_MS, WINDOW_7D_MS, parseResetMs } from '../pool/quota-window.mjs'
import { PlanCalibration, accountWindowNow, hasWeeklyFable, normUtil } from './plan-calibration.mjs'
import { PLAN_TYPE_LABELS } from '../pool/quota-tiers.mjs'
import { DEFAULT_PLAN_WEIGHTS, PLAN_WEIGHT_FAMILIES, PLAN_WEIGHT_MAX, planWeightValue, planWeightsOf } from './plan-weights.mjs'

export { DEFAULT_PLAN_WEIGHTS, PLAN_WEIGHT_FAMILIES, planModelFamily, planWeightForModel } from './plan-weights.mjs'

/** auto 窗口的对齐目标:'tier:<类型>' = 套餐类型,其余 = 单个账号 id(旧套餐)。 */
export const PLAN_TYPE_PREFIX = 'tier:'
export function alignTargetOf(value) {
  const raw = String(value || '').trim()
  if (raw.startsWith(PLAN_TYPE_PREFIX)) return { type: raw.slice(PLAN_TYPE_PREFIX.length) }
  return raw ? { account: raw } : null
}
export function planTypeLabel(type) {
  return PLAN_TYPE_LABELS[type] || type || '--'
}

export const PLAN_MODES = ['fixed', 'auto']
// fable 模式额外支持的第三窗口;'off' = 未配置,fable 模型请求只看 7d。
export const PLAN_FABLE_MODES = ['off', 'fixed', 'auto']
export const PLAN_WINDOWS = ['5h', '7d', 'fable']
// Fable(usage-credits)模型按官方命名族识别。
export function isFableModel(model) {
  return /^claude-fable\b/i.test(String(model || '').toLowerCase())
}
// Fable 窗口跟着 7d 窗口走,长度也是 7 天。
function windowMs(key) {
  return key === '5h' ? WINDOW_5H_MS : WINDOW_7D_MS
}

/**
 * 同一个套餐可以给同一个用户绑多份(slot = 第几份,1 起),每份各自到期、各自的额度。
 * 归属键(binding):第 1 份 = 套餐 id,第 n 份 = 「套餐 id#n」。请求花费
 * (usage_logs.plan_id)和用户窗口(plan_user_windows.plan_id)都按归属键分开记,
 * 所以第 1 份和以前的数据完全一样。管理端和接口里用户的套餐列表也用归属键标识每一份。
 */
export const PLAN_SLOT_MAX = 10
export function planBindingKey(planId, slot = 1) {
  const n = Math.trunc(Number(slot)) || 1
  return n > 1 ? `${planId}#${n}` : String(planId || '')
}
/** 「套餐 id」/「套餐 id#n」→ { plan_id, slot, binding };格式不对返回 null。 */
export function parsePlanBindingKey(key) {
  const raw = String(key ?? '').trim()
  if (!raw) return null
  const m = /^(.+?)#(\d{1,3})$/.exec(raw)
  if (!m) return raw.includes('#') ? null : { plan_id: raw, slot: 1, binding: raw }
  const slot = Number(m[2])
  if (!(slot >= 1 && slot <= PLAN_SLOT_MAX)) return null
  return { plan_id: m[1], slot, binding: planBindingKey(m[1], slot) }
}
/** 给人看的名字:第 2 份起加「· 第 n 份」。 */
export function planSlotName(name, slot = 1) {
  const n = Math.trunc(Number(slot)) || 1
  return n > 1 ? `${name} · 第 ${n} 份` : String(name ?? '')
}
/** 一个套餐条目的花费归属键:用户名下的条目带 binding,普通套餐对象就是 id。 */
export function planAttributionKey(plan) {
  return plan?.binding || plan?.id || null
}
/** Fable 花费在 7d 额度里按几倍扣:套餐没设时的默认值(套餐的 fable_7d_weight 可改,0–100)。 */
export const PLAN_FABLE_7D_WEIGHT = DEFAULT_FABLE_7D_WEIGHT
export { fableWeightOf }

/** 管理员填的倍数:0–100(0 = Fable 不扣 7 天),两位小数;不合法报错,不静默改成默认值。 */
function fableWeightInput(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_FABLE_7D_WEIGHT
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 100) {
    const err = new Error('Fable 扣 7 天额度的倍数需在 0 到 100 之间')
    err.code = 'invalid_fable_weight'
    throw err
  }
  return Math.round(n * 100) / 100
}
const PLAN_WEIGHT_LABELS = { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', other: '其他模型' }

/**
 * 管理员填的模型系数(可只给几格):0–100,两位小数;不认识的格子忽略,数不合法报错,
 * 不静默改成默认值。base = 没给的格子沿用的值。
 */
function modelWeightsInput(raw, base) {
  if (raw === undefined || raw === null) return { ...base }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    const err = new Error('模型系数格式不对')
    err.code = 'invalid_model_weight'
    throw err
  }
  const out = { ...base }
  for (const family of PLAN_WEIGHT_FAMILIES) {
    if (!Object.hasOwn(raw, family)) continue
    const w = planWeightValue(raw[family])
    if (w == null) {
      const err = new Error(`${PLAN_WEIGHT_LABELS[family]} 的系数需在 0 到 ${PLAN_WEIGHT_MAX} 之间`)
      err.code = 'invalid_model_weight'
      throw err
    }
    out[family] = w
  }
  return out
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

  /** vmId → 账号套餐类型(server 启动时注入,读槽位 profile)。 */
  setPlanTypeResolver(fn) {
    this.planTypeResolver = typeof fn === 'function' ? fn : null
  }

  planTypeOfAccount(account) {
    if (!account?.vm_id || !this.planTypeResolver) return null
    try {
      return this.planTypeResolver(account.vm_id) || null
    } catch {
      return null
    }
  }

  /** 某套餐类型当前的所有账号(有槽位的)。 */
  typeMembers(type, accountsRepo) {
    if (!type) return []
    return (accountsRepo?.list?.() || []).filter((a) => a?.vm_id && this.planTypeOfAccount(a) === type)
  }

  /** 各套餐类型 → 账号列表。 */
  planTypes(accountsRepo) {
    const out = new Map()
    for (const a of accountsRepo?.list?.() || []) {
      const type = this.planTypeOfAccount(a)
      if (!type || !a?.vm_id) continue
      if (!out.has(type)) out.set(type, [])
      out.get(type).push(a)
    }
    return out
  }

  /** 用同类所有账号的已存读数重算该类型的窗口总额。 */
  rebuildTypeCalibration(type, { accountsRepo, usageRepo, now = Date.now() } = {}) {
    return this.calibration.rebuild(`${PLAN_TYPE_PREFIX}${type}`, this.typeMembers(type, accountsRepo), { usageRepo, now })
  }

  /** 被任一套餐 auto 窗口对齐的套餐类型。 */
  alignedTypes() {
    const out = new Set()
    for (const plan of this.list()) {
      for (const k of PLAN_WINDOWS) {
        const mode = k === 'fable' ? plan.mode_fable : plan[`mode_${k}`]
        const t = mode === 'auto' ? alignTargetOf(plan[`account_id_${k}`]) : null
        if (t?.type) out.add(t.type)
      }
    }
    return out
  }

  /**
   * 旧套餐按单个账号对齐 → 改成对齐该账号的套餐类型(一次性;找不到类型的保持原样)。
   * 返回改动的窗口数。
   */
  migrateAlignToTypes(accountsRepo) {
    let changed = 0
    for (const plan of this.list()) {
      const patch = {}
      for (const k of PLAN_WINDOWS) {
        const mode = k === 'fable' ? plan.mode_fable : plan[`mode_${k}`]
        const t = mode === 'auto' ? alignTargetOf(plan[`account_id_${k}`]) : null
        if (!t?.account) continue
        const type = this.planTypeOfAccount(accountsRepo?.get?.(t.account))
        if (!type) continue
        patch[`account_id_${k}`] = `${PLAN_TYPE_PREFIX}${type}`
        changed += 1
      }
      if (Object.keys(patch).length) this.update(plan.id, patch)
    }
    return changed
  }

  /**
   * 用户在某套餐某窗口的当前窗口起点(ms);没有进行中的窗口返回 null。
   * 规则同官方 5 小时会话:用户在本套餐下第一笔有花费的请求开启窗口,窗口到期后
   * 下一笔请求再开启新窗口。起点由 usage_logs 推导,缓存在 plan_user_windows。
   */
  userWindowStart(userId, planId, key, { usageRepo, now = Date.now(), excludeFable = false } = {}) {
    const uid = String(userId || '')
    const pid = String(planId || '')
    if (!uid || !pid || typeof usageRepo?.firstUserPlanCostMs !== 'function') return null
    const ms = windowMs(key)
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
           ON CONFLICT (user_id, plan_id, window_key) DO UPDATE SET started_at = excluded.started_at, carry_ratio = 0, carry_from = NULL`,
        )
        .run(uid, pid, key, latest)
    }
    return active
  }

  /**
   * 迁移结转(从 vm2api 等迁来的用户):窗口 startMs 在迁移时已用的比例 ratio(0..1),
   * from = 迁移时刻(ms)。只认起点完全一致的那个窗口,窗口滚动后自然失效;没有返回 null。
   */
  userWindowCarry(userId, planId, key, startMs) {
    if (startMs == null) return null
    const row = this.db
      .prepare('SELECT started_at, carry_ratio, carry_from FROM plan_user_windows WHERE user_id = ? AND plan_id = ? AND window_key = ?')
      .get(String(userId || ''), String(planId || ''), String(key || ''))
    const ratio = Number(row?.carry_ratio) || 0
    if (!row || Number(row.started_at) !== Number(startMs) || !(ratio > 0)) return null
    const from = Number(row.carry_from)
    return { ratio: Math.min(1, ratio), from: Number.isFinite(from) && from > 0 ? from : Number(startMs) }
  }

  /** 写入迁移结转:把用户这个窗口的起点定为 startedAt,迁移时已用 ratio,之后的花费从 from 起算。 */
  setWindowCarry(userId, planId, key, { startedAt, ratio, from }) {
    const r = Math.min(1, Math.max(0, Number(ratio) || 0))
    this.db
      .prepare(
        `INSERT INTO plan_user_windows (user_id, plan_id, window_key, started_at, carry_ratio, carry_from) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, plan_id, window_key) DO UPDATE SET started_at = excluded.started_at,
           carry_ratio = excluded.carry_ratio, carry_from = excluded.carry_from`,
      )
      .run(String(userId), String(planId), String(key), Math.trunc(Number(startedAt)), r, Math.trunc(Number(from)))
  }

  /** 仍按单个账号对齐的旧套餐引用的账号 id。 */
  alignedAccountIds() {
    const ids = new Set()
    for (const plan of this.list()) {
      for (const k of PLAN_WINDOWS) {
        const mode = k === 'fable' ? plan.mode_fable : plan[`mode_${k}`]
        const t = mode === 'auto' ? alignTargetOf(plan[`account_id_${k}`]) : null
        if (t?.account) ids.add(t.account)
      }
    }
    return ids
  }

  list() {
    return this.repo.list()
  }

  get(id) {
    return this.repo.getById(id)
  }

  create({ name, notes = '', mode_5h = 'fixed', limit_5h = 0, account_id_5h = '', mode_7d = 'fixed', limit_7d = 0, account_id_7d = '', mode_fable = 'off', limit_fable = 0, account_id_fable = '', fable_7d_weight = DEFAULT_FABLE_7D_WEIGHT, model_weights } = {}) {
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
    // 模型系数:Fable 一格和 fable_7d_weight 是同一个数(两种写法都收,model_weights 优先)。
    rec.model_weights = modelWeightsInput(model_weights, { ...DEFAULT_PLAN_WEIGHTS, fable: fableWeightInput(fable_7d_weight) })
    rec.fable_7d_weight = rec.model_weights.fable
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
    const weights = planWeightsOf(rec.model_weights, { fable: rec.fable_7d_weight })
    if (patch.fable_7d_weight !== undefined) weights.fable = fableWeightInput(patch.fable_7d_weight)
    next.model_weights = modelWeightsInput(patch.model_weights, weights)
    next.fable_7d_weight = next.model_weights.fable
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
        if (!plan) return null
        // id 仍是套餐 id,slot 是第几份(Key 的绑定按这两项筛,见 keyBindsPlan);binding 是这一份的归属键;
        // name 第 2 份起带「· 第 n 份」,base_name 是套餐本名。
        return {
          ...plan,
          base_name: plan.name,
          name: planSlotName(plan.name, r.slot),
          slot: r.slot,
          binding: r.binding,
          expires_at: r.expires_at,
          expired: r.expired,
          days_left: r.days_left,
        }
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

  /**
   * 用户的套餐绑定行:{ plan_id, slot, binding, position, expires_at, expired,
   * days_left(北京日历日之差) }。
   */
  userPlanRows(userId, { now = Date.now() } = {}) {
    return this.db
      .prepare('SELECT plan_id, slot, position, expires_at FROM user_plans WHERE user_id = ? ORDER BY position, plan_id, slot')
      .all(String(userId || ''))
      .map((r) => {
        const exp = r.expires_at ? Date.parse(r.expires_at) : NaN
        const has = Number.isFinite(exp)
        const slot = Math.trunc(Number(r.slot)) || 1
        return {
          plan_id: r.plan_id,
          slot,
          binding: planBindingKey(r.plan_id, slot),
          position: Number(r.position) || 0,
          expires_at: has ? new Date(exp).toISOString() : null,
          expired: has && exp <= now,
          days_left: has ? calendarDaysLeft(exp, now) : null,
        }
      })
  }

  /**
   * 覆盖式绑定用户套餐列表,按给的顺序排队。每项是归属键:「套餐 id」= 第 1 份,
   * 「套餐 id#n」= 第 n 份(同一个套餐绑多份);非法/已删除的套餐忽略,重复的只留第一个。
   * expires:{ [归属键]: ISO 时间 | null(永久) };没给的保留原到期时间(新绑定 = 永久)。
   * 返回实际绑上的归属键。
   */
  setUserPlans(userId, ids, { expires, clearLapse = false } = {}) {
    const uid = String(userId || '')
    const seen = new Set()
    const entries = []
    for (const raw of Array.isArray(ids) ? ids : []) {
      const parsed = parsePlanBindingKey(raw)
      if (!parsed || seen.has(parsed.binding) || !this.get(parsed.plan_id)) continue
      seen.add(parsed.binding)
      entries.push(parsed)
    }
    const valid = entries.map((e) => e.binding)
    const previous = new Map(this.userPlanRows(uid).map((r) => [r.binding, r.expires_at]))
    // 「套餐 id#1」和「套餐 id」是同一份。
    const given = {}
    if (expires && typeof expires === 'object' && !Array.isArray(expires)) {
      for (const [k, v] of Object.entries(expires)) {
        const parsed = parsePlanBindingKey(k)
        if (parsed) given[parsed.binding] = v
      }
    }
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
    const rows = entries.map((e) => [e, expiryOf(e.binding)])
    const now = Date.now()
    const before = this.userPlanRows(uid, { now })
    const del = this.db.prepare('DELETE FROM user_plans WHERE user_id = ?')
    const ins = this.db.prepare('INSERT INTO user_plans (user_id, plan_id, slot, position, expires_at) VALUES (?, ?, ?, ?, ?)')
    del.run(uid)
    rows.forEach(([e, exp], i) => ins.run(uid, e.plan_id, e.slot, i, exp))
    // 重新分配了套餐(或管理员明确改为不限额)才解除到期拦截;只改别的字段、套餐仍为空时保持拦截。
    if (valid.length || clearLapse) {
      this.clearPlanLapse(uid)
    } else {
      // 把已过期的套餐取消勾选、名下一个不剩:等同到期回收,继续拦截 —— 不能因此变成不限额。
      const dropped = before.filter((r) => r.expired)
      if (dropped.length) {
        this.recordPlanLapse(
          uid,
          dropped.map((r) => this.lapseEntry(r)),
          now,
        )
      }
    }
    return valid
  }

  /** 回收记录里的一条:{ plan_id, slot, name(第 2 份起带「· 第 n 份」), expires_at }。 */
  lapseEntry(row) {
    const slot = Math.trunc(Number(row.slot)) || 1
    const exp = Date.parse(row.expires_at)
    return {
      plan_id: row.plan_id,
      slot,
      name: planSlotName(this.get(row.plan_id)?.name || row.plan_id, slot),
      expires_at: Number.isFinite(exp) ? new Date(exp).toISOString() : null,
    }
  }

  /** 写到期回收记录(和已有记录合并,同一份套餐只留最新一条,最多 20 条)。 */
  recordPlanLapse(userId, reclaimed, now = Date.now()) {
    const uid = String(userId || '')
    const prev = this.planLapse(uid)
    const keyOf = (p) => planBindingKey(p.plan_id, p.slot)
    const merged = [...(prev?.plans || []).filter((p) => !reclaimed.some((x) => keyOf(x) === keyOf(p))), ...reclaimed]
    this.db
      .prepare(
        `INSERT INTO user_plan_lapses (user_id, plans, reclaimed_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET plans = excluded.plans, reclaimed_at = excluded.reclaimed_at`,
      )
      .run(uid, JSON.stringify(merged.slice(-20)), new Date(now).toISOString())
  }

  /**
   * 回收到期套餐:删掉 expires_at 已过的绑定行,写回收记录。返回 [{ user_id, plans, blocked }],
   * blocked = 回收后用户名下已没有套餐(之后的请求按「套餐已过期」拦截,用户所有 Key 都不能用)。
   */
  reclaimExpiredPlans({ now = Date.now() } = {}) {
    const rows = this.db
      .prepare('SELECT user_id, plan_id, slot, expires_at FROM user_plans WHERE expires_at IS NOT NULL ORDER BY user_id, position')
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
    const del = this.db.prepare('DELETE FROM user_plans WHERE user_id = ? AND plan_id = ? AND slot = ?')
    const out = []
    for (const [uid, list] of byUser) {
      const reclaimed = list.map((r) => this.lapseEntry(r))
      for (const r of list) del.run(uid, r.plan_id, Math.trunc(Number(r.slot)) || 1)
      this.recordPlanLapse(uid, reclaimed, now)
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
        .map((r) => {
          const base = this.get(r.plan_id)?.name
          return { ...r, name: base ? planSlotName(base, r.slot) : null }
        })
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

  /** 绑了这个套餐的用户(绑了多份的只算一次)。 */
  assignedUserIds(planId) {
    const ids = this.db
      .prepare('SELECT user_id FROM user_plans WHERE plan_id = ? ORDER BY position, slot')
      .all(String(planId || ''))
      .map((r) => r.user_id)
    return [...new Set(ids)]
  }

  remove(id) {
    const ok = this.repo.softDelete(id, nowIso())
    if (ok) {
      this.db.prepare('DELETE FROM user_plans WHERE plan_id = ?').run(String(id))
      // 每一份的窗口:第 1 份 = 套餐 id,第 n 份 = 套餐 id#n。
      this.db.prepare('DELETE FROM plan_user_windows WHERE plan_id = ? OR plan_id LIKE ?').run(String(id), `${id}#%`)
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
      const err = new Error('自动对齐必须选择套餐类型')
      err.code = 'plan_account_required'
      throw err
    }
    const target = rec[`mode_${k}`] === 'auto' ? alignTargetOf(rec[`account_id_${k}`]) : null
    if (target?.type && !PLAN_TYPE_LABELS[target.type]) {
      const err = new Error('未知的套餐类型')
      err.code = 'plan_type_invalid'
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
 *   5h    —— 只由非 Fable 请求开启(Fable 不扣 5h);
 *   7d    —— 任何有花费的请求都开启(Fable 也扣 7d);
 *   fable —— 就是 7d 窗口:同一个起点、同一个刷新时间,没用过 Fable 也一样。
 */
function userWindow(plan, key, { userId, usageRepo, plansRepo, now }) {
  const ms = windowMs(key)
  if (!userId) return { since: null, reset: null, idle: true }
  if (typeof plansRepo?.userWindowStart !== 'function' || typeof usageRepo?.firstUserPlanCostMs !== 'function') {
    return { since: new Date(now - ms).toISOString(), reset: null, idle: false }
  }
  const timerKey = key === 'fable' ? '7d' : key
  const start = plansRepo.userWindowStart(userId, planAttributionKey(plan), timerKey, { usageRepo, now, excludeFable: timerKey === '5h' })
  if (start == null) return { since: null, reset: null, idle: true }
  return { since: new Date(start).toISOString(), reset: new Date(start + ms).toISOString(), idle: false, startMs: start }
}

/**
 * 窗口内归属本套餐的已扣金额(美元):每条请求花费 × 它当时的系数(usage_logs.plan_weight)。
 *   5h    —— 只算非 Fable;
 *   7d    —— 全部模型(Fable 的系数就是扣 7 天的倍数,0 = 不扣);
 *   fable —— 只算 Fable,原价。
 * 没记系数的旧行按上线前的规则:非 Fable × 1,Fable × 套餐当前的 fable_7d_weight。
 */
function windowSpendUsd(usageRepo, userId, sinceIso, planId, key, fableWeight = DEFAULT_FABLE_7D_WEIGHT) {
  const opts =
    key === 'fable' ? { fableOnly: true } : key === '5h' ? { excludeFable: true } : { fableWeight: fableWeightOf(fableWeight) }
  return Number(usageRepo?.sumUserCost?.(userId, sinceIso, { planId, ...opts })) || 0
}

/** 推算依据(管理员视图):正式/初步、累计跨度、期间花费、参与的窗口数与账号数。 */
function calibrationView(cal) {
  return {
    quality: cal.quality,
    basis_util: cal.basis_util,
    basis_usd: cal.basis_usd,
    series: cal.series || 0,
    accounts: cal.accounts || 0,
    updated_at: cal.updated_at,
  }
}

const roundRatio = (n) => Math.round(Math.min(1, Math.max(0, n)) * 1e4) / 1e4

function statusOf({ mode, state, usedUsd = null, cap = null, utilization = null, reset = null, label = '', accountId, alignType = null, members = null, calibration = null, idle = false, accountReset = null, floored = false, carryRatio = 0 }) {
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
    ...(alignType ? { align_type: alignType, members: members ?? 0 } : {}),
    ...(calibration ? { calibration } : {}),
    ...(state === 'unset' ? { unset: true } : {}),
    ...(state === 'missing' ? { missing: true } : {}),
    ...(state === 'fable_disabled' ? { fable_disabled: true } : {}),
    ...(state === 'none' ? { none: true } : {}),
    ...(idle ? { idle: true } : {}),
    ...(accountReset ? { account_reset_at: accountReset } : {}),
    ...(floored ? { floored: true } : {}),
    // 迁移结转的已用比例(已计入 used / used_ratio)。
    ...(carryRatio > 0 ? { carry_ratio: carryRatio } : {}),
  }
}

/**
 * 用户在某套餐某窗口的状态。窗口按**用户自己的使用**计时(第一笔有花费的请求开启,
 * 到期后下一笔请求再开启),reset_at 是用户自己的重置时间。总额:fixed = 美元上限;
 * auto = 对齐账号校准出的窗口总额(账号只决定总额,不决定用户的计时)。预算只统计
 * 归属到本套餐的花费(多套餐排队);5h 不含 Fable,7d 含 Fable × 套餐的 fable_7d_weight,
 * fable 窗口只统计 claude-fable* 模型、和 7d 同一个计时。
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
  const target = mode === 'auto' ? alignTargetOf(plan?.[`account_id_${key}`]) : null
  // 对齐套餐类型:同类当前的所有账号。
  const members = target?.type ? plansRepo?.typeMembers?.(target.type, accountsRepo) || [] : null
  // Team 高级席位:有 Fable 7 天窗口 → 套餐的 Fable 总额按该窗口推算;没有的按官方额外用量。
  const fableAccount = key === 'fable' && target?.account ? accountsRepo?.get?.(target.account) || null : null
  const weeklyFable = key === 'fable' && (members ? members.some(hasWeeklyFable) : hasWeeklyFable(fableAccount))
  const win = userWindow(plan, key, { userId, usageRepo, plansRepo, now })
  // 迁移结转:迁移前的花费由结转比例代表,只累加迁移之后的花费。
  const carry = win.idle || !win.since ? null : plansRepo?.userWindowCarry?.(userId, planAttributionKey(plan), key, win.startMs) || null
  const spendSince = carry ? new Date(Math.max(Date.parse(win.since), carry.from)).toISOString() : win.since
  const spentUsd = win.idle || !win.since ? 0 : windowSpendUsd(usageRepo, userId, spendSince, planAttributionKey(plan), key, plan?.fable_7d_weight)
  const ownFor = (cap) => {
    const carried = carry && cap > 0 ? carry.ratio * cap : 0
    return { usedUsd: spentUsd + carried, reset: win.reset, idle: win.idle && !!userId, carryRatio: carry && cap > 0 ? carry.ratio : 0 }
  }
  if (mode !== 'auto') {
    const cap = Number(plan[`limit_${key}`]) || 0
    return statusOf({ mode, state: 'ok', cap, ...ownFor(cap) })
  }
  if (target?.type) {
    const base = { mode, label: planTypeLabel(target.type), alignType: target.type, members: members.length }
    // 这一类账号一个都没有了 = 没有可依据的额度。
    if (!members.length) return statusOf({ ...base, state: 'missing' })
    if (key === 'fable' && !weeklyFable) return statusOf({ ...base, ...ownFor(0), state: 'fable_disabled', utilization: 0 })
    const live = (key === 'fable' ? members.filter(hasWeeklyFable) : members).map((a) => accountWindowNow(a, key, now))
    const cal = plansRepo?.getCalibration?.(`${PLAN_TYPE_PREFIX}${target.type}`, key) || null
    const estimated = cal?.cap_usd > 0 ? cal.cap_usd : 0
    const cap = withAutoFloor(estimated)
    return statusOf({
      ...base,
      ...ownFor(cap),
      state: 'ok',
      floored: estimated < PLAN_AUTO_MIN_USD,
      cap,
      // 同类账号当前已用比例的平均值(仅展示)。
      utilization: live.length ? live.reduce((n, w) => n + w.utilization, 0) / live.length : null,
      calibration: cal ? calibrationView(cal) : null,
    })
  }
  const account = accountsRepo?.get?.(target?.account) || null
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
    return statusOf({ ...base, ...ownFor(cap), state: 'ok', cap, utilization: fable.utilization, accountReset: fable.reset, floored })
  }
  const w = accountWindowNow(account, key, now)
  const cal = plansRepo?.getCalibration?.(account.account_id, key) || null
  const estimated = cal?.cap_usd > 0 ? cal.cap_usd : 0
  const calibration = cal ? calibrationView(cal) : null
  // 推算不足 $5(含还没推算出来)按 $5,超过按推算。
  const cap = withAutoFloor(estimated)
  return statusOf({
    ...base,
    ...ownFor(cap),
    state: 'ok',
    floored: estimated < PLAN_AUTO_MIN_USD,
    cap,
    utilization: w.utilization,
    accountReset: w.elapsed ? null : w.reset,
    calibration,
  })
}

/**
 * Key 的套餐绑定写法(api_keys.plan_ids 里的每一项):
 *   「套餐 id」   —— 这个套餐的每一份(2.1.64 及以前的写法,也是以后再加的份自动算进来);
 *   「套餐 id#n」 —— 只用第 n 份,第 1 份写「套餐 id#1」(和花费归属键不同:归属键第 1 份不带 #)。
 */
export function keyPlanCopyId(planId, slot = 1) {
  const n = Math.trunc(Number(slot)) || 1
  return `${planId}#${n}`
}

/** Key 的一项绑定 → { plan_id, slot };slot = null 表示这个套餐的每一份。格式不对返回 null。 */
export function parseKeyPlanEntry(entry) {
  const raw = String(entry ?? '').trim()
  if (!raw) return null
  const m = /^(.+?)#(\d{1,3})$/.exec(raw)
  if (!m) return raw.includes('#') ? null : { plan_id: raw, slot: null }
  const slot = Number(m[2])
  if (!(slot >= 1 && slot <= PLAN_SLOT_MAX)) return null
  return { plan_id: m[1], slot }
}

/** 用户名下的一份套餐(id = 套餐 id,slot = 第几份)是否在 Key 的绑定里。 */
export function keyBindsPlan(keyPlanIds, plan) {
  if (!plan?.id) return false
  const slot = Math.trunc(Number(plan.slot)) || 1
  return (Array.isArray(keyPlanIds) ? keyPlanIds : []).some((entry) => {
    const e = parseKeyPlanEntry(entry)
    return !!e && e.plan_id === plan.id && (e.slot == null || e.slot === slot)
  })
}

/**
 * The plans one API key may draw on: the user's plans in the user's order,
 * narrowed to the key's bindings when it has any (a whole plan or single
 * copies, see keyPlanCopyId). Each request is still attributed to exactly one
 * of them (assertPlanAvailable), so a key bound to several uses them one after
 * another and never charges twice.
 */
export function plansForKey(userPlans, keyPlanIds) {
  const list = Array.isArray(userPlans) ? userPlans.filter(Boolean) : []
  const bound = Array.isArray(keyPlanIds) ? keyPlanIds.map(String).filter(Boolean) : []
  return bound.length ? list.filter((plan) => keyBindsPlan(bound, plan)) : list
}

/**
 * What a tenant may know about when their plans end (panel top bar and
 * GET /v1/me/quota): names and expiry only, never amounts. `keyPlanIds`
 * narrows it to the plans one key draws on. null = no plans and none
 * reclaimed (unlimited); `expired` = every plan is gone, so requests get 402
 * plan_expired; `next_expiry` = the soonest plan still running that has a date.
 */
export function planExpirySummary(store, userId, { keyPlanIds = [], now = Date.now() } = {}) {
  if (!store || !userId) return null
  const rows = store.userPlanRows(userId, { now })
  // 先按 Key 的绑定筛(套餐 id = 每一份,「套餐 id#n」= 那一份),再把 id 换成每一份的归属键。
  const perSlot = (p, slot) => ({ ...p, id: planBindingKey(p.id, slot), plan_id: p.id, slot })
  let items = plansForKey(
    rows
      .map((r) => {
        const base = store.get(r.plan_id)?.name
        return {
          id: r.plan_id,
          slot: r.slot,
          name: base ? planSlotName(base, r.slot) : null,
          expires_at: r.expires_at,
          expired: r.expired,
          days_left: r.days_left,
        }
      })
      .filter((p) => p.name),
    keyPlanIds,
  ).map((p) => perSlot(p, p.slot))
  if (!rows.length) {
    if (!store.isPlanLapsed?.(userId)) return null
    items = plansForKey(
      (store.planLapse(userId)?.plans || []).map((p) => {
        const exp = Date.parse(p.expires_at)
        return {
          id: p.plan_id || null,
          slot: Math.trunc(Number(p.slot)) || 1,
          name: p.name,
          expires_at: Number.isFinite(exp) ? new Date(exp).toISOString() : null,
          expired: true,
          days_left: Number.isFinite(exp) ? calendarDaysLeft(exp, now) : null,
        }
      }),
      keyPlanIds,
    ).map((p) => (p.id ? perSlot(p, p.slot) : p))
    return { items, expired: true, next_expiry: null }
  }
  const running = items.filter((p) => !p.expired)
  const dated = running.filter((p) => p.expires_at).sort((a, b) => Date.parse(a.expires_at) - Date.parse(b.expires_at))
  const next = dated[0]
  return {
    items,
    expired: items.length > 0 && !running.length,
    next_expiry: next ? { id: next.id, name: next.name, expires_at: next.expires_at, days_left: next.days_left } : null,
  }
}

/**
 * 多套餐排队门控:按绑定顺序找到第一个所有适用窗口剩余 ≥1% 的套餐并归属它;
 * 全部套餐打满才拒绝(报第一个套餐的拒绝原因)。非 Fable 模型看 5h + 7d;Fable 模型看
 * Fable + 7d(不看 5h;套餐未配置 Fable 窗口时只看 7d)。7d 用满所有模型都拒绝,Fable
 * 用满只拒绝 Fable。没有套餐不限。
 */
export function assertPlanAvailable(plans, userId, { model, usageRepo, accountsRepo, plansRepo = null, now = Date.now() } = {}) {
  const list = (Array.isArray(plans) ? plans : [plans]).filter(Boolean)
  if (!list.length || !userId) return { ok: true, plan: null }
  const fableModel = isFableModel(model)
  let firstDeny = null
  for (const plan of list) {
    // Fable 请求:先过 Fable 窗口(套餐不含 Fable 时报「不含」),再过 7d —— 7d 用满了 Fable
    // 也不能用;Fable 不扣 5h,5h 用满不影响 Fable。非 Fable 请求不看 Fable 窗口。
    const hasFable = fableModel && plan.mode_fable && plan.mode_fable !== 'off'
    const windows = !fableModel ? ['5h', '7d'] : hasFable ? ['fable', '7d'] : ['7d']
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
          plan_key: planAttributionKey(plan),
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
    if (!deny) return { ok: true, plan, plan_key: planAttributionKey(plan) }
    // 有套餐含 Fable 但已用满时,报「额度不足」,而不是排在前面的「不含 Fable」。
    if (!firstDeny || (firstDeny.excluded && !deny.excluded)) firstDeny = deny
  }
  const { excluded, ...out } = firstDeny
  return out
}

export const PLAN_EXPIRED_MESSAGE = '套餐已过期'

/**
 * 一个用户 + 一把 Key 的套餐门控(所有计费端点共用):
 *   - 绑过套餐但全部过期(还没回收的、已回收的都算)→ 402 plan_expired,这个用户的所有 Key 都拦;
 *   - 没有套餐 → 不限(但绑了套餐的 Key 不能因为用户套餐被收走就变成不限);
 *   - Key 绑定的套餐都不在了 → 402 plan_unbound;
 *   - 其余按 assertPlanAvailable 排队。
 * 返回 { ok: true, plan } 或 { ok: false, status, body, message, limit_type }。
 */
export function userPlanGate(store, userId, { model, keyPlanIds = [], usageRepo, accountsRepo, now = Date.now() } = {}) {
  if (!store || !userId) return { ok: true, plan: null }
  const deny = (decision) => {
    const gate = makePlanGateErrorBody(decision)
    return { ok: false, status: gate.status, body: gate.body, message: decision.message, limit_type: decision.limit_type }
  }
  const all = store.listUserPlans(userId, { includeExpired: true, now })
  let plans = all.filter((plan) => !plan.expired)
  const bound = Array.isArray(keyPlanIds) ? keyPlanIds.map(String).filter(Boolean) : []
  if ((all.length && !plans.length) || (!all.length && store.isPlanLapsed(userId))) {
    return deny({ message: PLAN_EXPIRED_MESSAGE, limit_type: 'plan_expired', mode: null, remaining: 0 })
  }
  if (!plans.length && !bound.length) return { ok: true, plan: null }
  plans = plansForKey(plans, bound)
  if (!plans.length) return deny({ message: '当前额度不足', limit_type: 'plan_unbound', mode: null, remaining: 0 })
  const decision = assertPlanAvailable(plans, userId, { model, usageRepo, accountsRepo, plansRepo: store, now })
  return decision.ok ? decision : deny(decision)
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

/**
 * 套餐编辑页的套餐类型额度:同类账号数、当前平均已用比例、推算的窗口总额及依据。
 * Fable 只对有 Fable 周额度的类型(Team 高级)有意义。
 */
export function typeWindowEstimate(type, key, { plansRepo = null, accountsRepo = null, now = Date.now() } = {}) {
  const members = plansRepo?.typeMembers?.(type, accountsRepo) || []
  const scoped = key === 'fable' ? members.filter(hasWeeklyFable) : members
  if (!scoped.length) return { members: members.length, enabled: false, estimate: null, effective: null }
  const live = scoped.map((a) => accountWindowNow(a, key, now))
  const cal = plansRepo?.getCalibration?.(`${PLAN_TYPE_PREFIX}${type}`, key) || null
  return {
    members: scoped.length,
    enabled: true,
    utilization: live.reduce((n, w) => n + w.utilization, 0) / live.length,
    reset_at: null,
    estimate: cal?.cap_usd > 0 ? cal.cap_usd : null,
    effective: withAutoFloor(cal?.cap_usd),
    min_usd: PLAN_AUTO_MIN_USD,
    quality: cal?.quality ?? null,
    basis_util: cal?.basis_util ?? null,
    basis_usd: cal?.basis_usd ?? null,
    series: cal?.series ?? 0,
    accounts: cal?.accounts ?? 0,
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
  const summary = `${report?.length || 0} 位用户 · ${rows.length} 个套餐 · 已过期 ${expired} · 3 天内到期 ${soon}`
  const lines = rows.map((r) => {
    const when = r.reclaimed
      ? `已过期(${day(r.expires_at)}),所有 Key 不可用`
      : r.expired
        ? `已过期(${day(r.expires_at)})`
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
