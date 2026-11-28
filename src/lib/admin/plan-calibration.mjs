/**
 * 套餐 auto 窗口的总额校准(按账号 × 窗口;对齐同一账号的套餐共用一份)。
 *
 * 官方 /usage 只给已用比例(整数百分比),不给美元。按「使用阶段」反推:同一窗口内
 * 两次读数 (u_a @ t_a) → (u_b @ t_b) 之间,网关在该账号上已完成请求的花费增量 Δs
 * 与已用比例增量 Δu:
 *
 *     正式推算(Δu ≥ 5 个百分点):总额 = Δs / Δu
 *     初步推算(1–4 个百分点):  总额 = Δs / (Δu + 1%)   取整误差太大,保守估
 *
 * - 花费按「读数时刻前已结束的请求」算。读数在网关请求结束后立刻刷新,不能再留
 *   时间余量 —— 上一版留了 2 分钟,恰好把造成这次增长的请求全排除了,算出 $0.0158。
 * - 网关外的用量(本人直接用 Claude Code、网关上线前的用量)只会让 Δu 变大 → 估算
 *   偏低;所以取所有阶段里最大的那个,用量涨得越多越准。
 * - 有正式推算就只用正式推算;初步推算只在还没有正式推算时顶上,避免卡死。
 * - 窗口起点本身是一个读数(0%,花费 0)。
 */

import { WINDOW_5H_MS, WINDOW_7D_MS, parseResetMs } from '../pool/quota-window.mjs'
import { headerWindowOrEmpty, officialWindow } from '../pool/quota-window.mjs'

// fable: Team 高级席位的 Fable 7 天窗口(账号有这个窗口时才有读数)。
export const CALIBRATION_WINDOWS = ['5h', '7d', 'fable']
/** 读数精度:官方 /usage 是整数百分比。 */
export const CALIBRATION_EPS = 0.01
/** 一个阶段至少要看到比例涨了这么多(低于读数精度的增量没有信息量)。 */
export const CALIBRATION_MIN_DU = 0.01
/** 比例增长达到这么多才算正式推算(取整误差 ≤ ±20%)。 */
export const CALIBRATION_SOLID_DU = 0.05
/** 窗口起点可当 0% 读数的条件:第一次读数 ≤ 10%,或在窗口开头 10%(至少 30 分钟)内读到。 */
export const ANCHOR_MAX_FIRST_UTIL = 0.1
export const ANCHOR_MAX_FIRST_DELAY = 0.1
const ANCHOR_MIN_DELAY_MS = 30 * 60_000
/** 同一窗口 reset 的抖动容差(官方 resets_at 带请求时刻的亚秒尾数)。 */
const RESET_TOLERANCE_MS = 10 * 60_000

function windowMs(key) {
  return key === '5h' ? WINDOW_5H_MS : WINDOW_7D_MS
}

/** Team 高级席位:Fable 有自己的 7 天额度,且计入全模型的 5h/7d。 */
export function hasWeeklyFable(account) {
  const w = account?.unified?.seven_day_fable
  return !!(w && (w.utilization != null || w.reset))
}

/** 0..1 比例;兼容残留的 0..100 百分比。 */
export function normUtil(value) {
  const n = Number(value)
  if (value == null || value === '' || !Number.isFinite(n) || n < 0) return null
  return n > 1.5 ? Math.min(n / 100, 4) : n
}

function sampledAtMs(unified, key, source) {
  const raw =
    source === 'headers'
      ? unified?.headers?.[key]?.sampled_at || unified?.headers?.sampled_at
      : unified?.official?.updated_at || unified?.official?.[key]?.sampled_at || unified?.last_probe?.at
  const t = Date.parse(raw || '')
  return Number.isFinite(t) ? t : null
}

/**
 * 账号某窗口的一次读数:{ utilization, resetMs, sampledAt }。没有时间戳或窗口已在
 * 读数时刻结束的读数不可用于校准(无法与花费对齐),返回 null。
 */
export function accountReading(account, key) {
  const unified = account?.unified || {}
  let source = 'headers'
  let win = null
  let sampledAt
  if (key === 'fable') {
    if (!hasWeeklyFable(account)) return null
    win = unified.seven_day_fable
    const t = Date.parse(win.sampled_at || '')
    sampledAt = Number.isFinite(t) ? t : sampledAtMs(unified, key, 'official')
  } else {
    const header = unified?.headers?.[key]
    win = header && (header.utilization != null || header.reset) ? header : null
    if (!win) {
      source = 'official'
      win = officialWindow(unified, key)
    }
    sampledAt = sampledAtMs(unified, key, source)
  }
  const utilization = normUtil(win?.utilization ?? win?.utilization_pct)
  const resetMs = parseResetMs(win?.reset ?? win?.resets_at)
  if (utilization == null || !Number.isFinite(resetMs) || sampledAt == null) return null
  if (resetMs <= sampledAt) return null
  return { utilization, resetMs: Math.round(resetMs / 60_000) * 60_000, sampledAt }
}

/** 账号某窗口的当前读数(给门控/展示):已过 reset 的窗口记 0。 */
export function accountWindowNow(account, key, now = Date.now()) {
  const unified = account?.unified || {}
  if (key === 'fable') {
    const w = unified.seven_day_fable || {}
    const reset = w.reset ?? w.resets_at ?? null
    const resetMs = parseResetMs(reset)
    const elapsed = Number.isFinite(resetMs) && resetMs <= now
    return { utilization: elapsed ? 0 : normUtil(w.utilization) || 0, reset, elapsed }
  }
  const header = headerWindowOrEmpty(unified, key, { now })
  if (header.utilization != null) {
    return { utilization: normUtil(header.utilization) || 0, reset: header.reset || null, elapsed: !!header.stale }
  }
  const official = officialWindow(unified, key)
  const reset = official.reset ?? official.resets_at ?? null
  const resetMs = parseResetMs(reset)
  const elapsed = Number.isFinite(resetMs) && resetMs <= now
  return { utilization: elapsed ? 0 : normUtil(official.utilization ?? official.utilization_pct) || 0, reset, elapsed }
}

/**
 * 纯函数:给定窗口读数与花费明细,求正式推算与初步推算各自的最大值。
 * points: [{ u, first, last }](同一窗口,u 为 0..1);rows: [{ start, end, cost }]。
 * 返回 { solid, provisional },各为 { cap, du, ds, from, to } 或 null。
 */
export function bestCapEstimate(
  points,
  rows,
  {
    windowStart,
    windowMs: spanMs = null,
    eps = CALIBRATION_EPS,
    minDu = CALIBRATION_MIN_DU,
    solidDu = CALIBRATION_SOLID_DU,
  } = {},
) {
  const seen = points.filter((p) => Number.isFinite(p.first) && p.first >= windowStart).sort((a, b) => a.first - b.first)
  // 窗口起点(0%)只有在网关从窗口开头就在看这个账号时才是读数:第一次读数本身接近 0,
  // 或来得足够早。账号中途接入网关时(第一次读数已是 47%、窗口已过去几天),
  // 0% → 47% 的增长几乎全是接入前的用量,当成网关花费换来的会把总额算低几十倍。
  const earliest = seen[0]
  const watchedFromStart =
    !earliest ||
    earliest.u <= ANCHOR_MAX_FIRST_UTIL + 1e-9 ||
    (Number.isFinite(spanMs) &&
      spanMs > 0 &&
      earliest.first - windowStart <= Math.max(spanMs * ANCHOR_MAX_FIRST_DELAY, ANCHOR_MIN_DELAY_MS))
  const anchors = [...(watchedFromStart ? [{ u: 0, first: windowStart, last: windowStart }] : []), ...seen].sort(
    (a, b) => a.u - b.u || a.first - b.first,
  )
  const doneBy = (t) => rows.reduce((s, r) => (r.end <= t ? s + r.cost : s), 0)
  // 起点:每个比例值最早见到的时刻;终点:最后见到的时刻(同一比例下计入的花费最多)。
  const from = anchors.map((p) => ({ u: p.u, t: p.first, s: doneBy(p.first) }))
  const to = anchors.map((p) => ({ u: p.u, t: p.last, s: doneBy(p.last) }))
  let solid = null
  let provisional = null
  for (const b of to) {
    for (const a of from) {
      const du = b.u - a.u
      // 比例来自万分比整数,浮点相减会出现 0.00999…,留 1e-9 容差。
      if (du < minDu - 1e-9 || b.t <= a.t) continue
      const ds = b.s - a.s
      if (!(ds > 0)) continue
      if (du >= solidDu - 1e-9) {
        const cap = ds / du
        if (!solid || cap > solid.cap) solid = { cap, du, ds, from: a.t, to: b.t }
      } else {
        const cap = ds / (du + eps)
        if (!provisional || cap > provisional.cap) provisional = { cap, du, ds, from: a.t, to: b.t }
      }
    }
  }
  return { solid, provisional }
}

const round4 = (n) => Math.round(Number(n) * 1e4) / 1e4

export class PlanCalibration {
  constructor(db) {
    this.rebind(db)
  }

  rebind(db) {
    this.db = db
    this._seen = new Map()
  }

  get(accountId, key) {
    const row = this.db
      .prepare('SELECT * FROM plan_calibrations WHERE account_id = ? AND window_key = ?')
      .get(String(accountId || ''), String(key))
    if (!row) return null
    const solid = Number(row.cap_usd) || 0
    const provisional = Number(row.provisional_cap_usd) || 0
    if (!(solid > 0) && !(provisional > 0)) return null
    // 有正式推算就只用正式推算;初步推算只在还没有正式推算时顶上。
    return solid > 0
      ? {
          cap_usd: solid,
          quality: 'solid',
          basis_util: Number(row.basis_util) || 0,
          basis_usd: Number(row.basis_usd) || 0,
          window_reset: Number(row.window_reset) || 0,
          sample_from: Number(row.sample_from) || 0,
          sample_to: Number(row.sample_to) || 0,
          updated_at: row.updated_at,
        }
      : {
          cap_usd: provisional,
          quality: 'provisional',
          basis_util: Number(row.provisional_basis_util) || 0,
          basis_usd: Number(row.provisional_basis_usd) || 0,
          window_reset: Number(row.window_reset) || 0,
          sample_from: 0,
          sample_to: 0,
          updated_at: row.updated_at,
        }
  }

  /** 管理员「重新校准」:清掉该账号的校准与读数,从下一次读数重新累计。 */
  reset(accountId) {
    const id = String(accountId || '')
    this.db.prepare('DELETE FROM plan_calibrations WHERE account_id = ?').run(id)
    this.db.prepare('DELETE FROM plan_usage_readings WHERE account_id = ?').run(id)
    for (const k of [...this._seen.keys()]) if (k.startsWith(`${id}|`)) this._seen.delete(k)
  }

  /**
   * 记录账号当前读数,读数有变化时重算校准。返回本次是否有窗口的总额变大。
   * 调用方:每 60s 的校准循环 + 官方用量刷新之后。
   */
  observe(account, { usageRepo, now = Date.now() } = {}) {
    const accountId = account?.account_id
    if (!accountId || !account?.vm_id) return false
    let raised = false
    for (const key of CALIBRATION_WINDOWS) {
      const r = accountReading(account, key)
      if (!r) continue
      const memo = `${accountId}|${key}`
      const seenKey = `${r.resetMs}|${Math.round(r.utilization * 1e4)}|${r.sampledAt}`
      if (this._seen.get(memo) === seenKey) continue
      this._seen.set(memo, seenKey)
      this._record(accountId, key, r)
      if (this._recompute(account, key, r.resetMs, { usageRepo, now })) raised = true
    }
    return raised
  }

  /**
   * 用已存的读数重算该账号所有窗口的总额(替换,不取最大值)。估算规则改动后
   * 用它纠正以前按旧规则算出、只增不减而卡住的偏低总额。
   */
  rebuildFromReadings(account, { usageRepo, now = Date.now() } = {}) {
    const accountId = account?.account_id
    if (!accountId || !account?.vm_id) return false
    this.db.prepare('DELETE FROM plan_calibrations WHERE account_id = ?').run(accountId)
    let any = false
    for (const key of CALIBRATION_WINDOWS) {
      const latest = this.db
        .prepare('SELECT MAX(window_reset) AS r FROM plan_usage_readings WHERE account_id = ? AND window_key = ?')
        .get(accountId, key)
      const resetMs = Number(latest?.r)
      if (!Number.isFinite(resetMs) || resetMs <= 0) continue
      if (this._recompute(account, key, resetMs, { usageRepo, now })) any = true
    }
    return any
  }

  _record(accountId, key, r) {
    const bp = Math.round(r.utilization * 1e4)
    // 同一窗口 reset 抖动归并到已存的那个值上。
    const existing = this.db
      .prepare(
        'SELECT window_reset FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset BETWEEN ? AND ? LIMIT 1',
      )
      .get(accountId, key, r.resetMs - RESET_TOLERANCE_MS, r.resetMs + RESET_TOLERANCE_MS)
    const windowReset = existing ? Number(existing.window_reset) : r.resetMs
    this.db
      .prepare(
        `INSERT INTO plan_usage_readings (account_id, window_key, window_reset, util_bp, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, window_key, window_reset, util_bp) DO UPDATE SET
           first_at = CASE WHEN excluded.first_at < plan_usage_readings.first_at THEN excluded.first_at ELSE plan_usage_readings.first_at END,
           last_at = CASE WHEN excluded.last_at > plan_usage_readings.last_at THEN excluded.last_at ELSE plan_usage_readings.last_at END`,
      )
      .run(accountId, key, windowReset, bp, r.sampledAt, r.sampledAt)
    // 只保留最近两个窗口长度的读数。
    this.db
      .prepare('DELETE FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset < ?')
      .run(accountId, key, r.resetMs - 2 * windowMs(key) - RESET_TOLERANCE_MS)
  }

  _recompute(account, key, resetMs, { usageRepo, now }) {
    const accountId = account.account_id
    const ms = windowMs(key)
    const lo = resetMs - RESET_TOLERANCE_MS
    const hi = resetMs + RESET_TOLERANCE_MS
    const rows = this.db
      .prepare(
        'SELECT window_reset, util_bp, first_at, last_at FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset BETWEEN ? AND ?',
      )
      .all(accountId, key, lo, hi)
    if (!rows.length) return false
    const windowReset = Number(rows[0].window_reset)
    // 窗口起点:reset − 窗口长度,但不早于上一个窗口的 reset(避免把上个窗口的花费算进来)。
    const prev = this.db
      .prepare('SELECT MAX(window_reset) AS r FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset < ?')
      .get(accountId, key, lo)
    const windowStart = Math.max(windowReset - ms, Number(prev?.r) || 0)
    const points = rows.map((p) => ({ u: Number(p.util_bp) / 1e4, first: Number(p.first_at), last: Number(p.last_at) }))
    // Fable 窗口只看 fable 花费;5h/7d 在 Fable 是全模型子额度的账号上也算 fable 花费。
    const fable = key === 'fable' ? 'only' : hasWeeklyFable(account) ? 'include' : 'exclude'
    const spend = usageRepo?.listVmSpendRows?.(account.vm_id, new Date(windowStart).toISOString(), { fable }) || []
    const { solid, provisional } = bestCapEstimate(points, spend, { windowStart, windowMs: ms })
    if (!solid && !provisional) return false
    const row =
      this.db.prepare('SELECT * FROM plan_calibrations WHERE account_id = ? AND window_key = ?').get(accountId, key) || null
    const curSolid = Number(row?.cap_usd) || 0
    const curProv = Number(row?.provisional_cap_usd) || 0
    const nextSolid = solid && solid.cap > curSolid ? solid : null
    const nextProv = provisional && provisional.cap > curProv ? provisional : null
    if (!nextSolid && !nextProv) return false
    const pick = (next, cur, field) => (next ? round4(next[field]) : Number(cur?.[field]) || 0)
    this.db
      .prepare(
        `INSERT INTO plan_calibrations (account_id, window_key, cap_usd, basis_util, basis_usd, window_reset, sample_from, sample_to,
           provisional_cap_usd, provisional_basis_util, provisional_basis_usd, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, window_key) DO UPDATE SET
           cap_usd = excluded.cap_usd, basis_util = excluded.basis_util, basis_usd = excluded.basis_usd,
           window_reset = excluded.window_reset, sample_from = excluded.sample_from, sample_to = excluded.sample_to,
           provisional_cap_usd = excluded.provisional_cap_usd, provisional_basis_util = excluded.provisional_basis_util,
           provisional_basis_usd = excluded.provisional_basis_usd, updated_at = excluded.updated_at`,
      )
      .run(
        accountId,
        key,
        nextSolid ? round4(nextSolid.cap) : curSolid,
        nextSolid ? round4(nextSolid.du) : Number(row?.basis_util) || 0,
        nextSolid ? round4(nextSolid.ds) : Number(row?.basis_usd) || 0,
        nextSolid ? windowReset : Number(row?.window_reset) || windowReset,
        nextSolid ? Math.round(nextSolid.from) : Number(row?.sample_from) || 0,
        nextSolid ? Math.round(nextSolid.to) : Number(row?.sample_to) || 0,
        nextProv ? round4(nextProv.cap) : curProv,
        pick(nextProv && { du: nextProv.du }, { du: row?.provisional_basis_util }, 'du'),
        pick(nextProv && { ds: nextProv.ds }, { ds: row?.provisional_basis_usd }, 'ds'),
        new Date(now).toISOString(),
      )
    return true
  }
}
