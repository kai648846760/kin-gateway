/**
 * 套餐 auto 窗口的总额校准。
 *
 * 官方 /usage 只给已用比例(整数百分比),不给美元。每个窗口里记下「每个整数百分比
 * 第一次出现的时刻」,取那一刻网关在该账号上已完成请求的累计花费,得到一串
 * (百分比, 累计花费) 点;两点之间的斜率 = 每 1% 额度对应的美元。
 *
 * - 单个窗口:所有点两两求斜率,按百分比跨度加权取中位数(加权 Theil–Sen)。网关外
 *   的用量(本人直接用 Claude Code)让一段比例上涨而网关没花钱,只会拉低少数几对,
 *   中位数不受影响;跨度小的点对取整误差大,权重也小。
 * - 多个窗口(同一账号的历史窗口,或同一套餐类型的所有账号):按跨度加权取上四分位。
 *   被本人大量直接使用的账号整体偏低,取上四分位排除它们,又不像取最大值那样追噪声。
 * - 跨度 ≥ 5 个百分点算正式推算;1–4 个百分点是初步推算,按 跨度/(跨度+1%) 保守打折。
 *
 * 旧算法(所有阶段对取最大、终点取「该比例最后一次见到」)每段多算了近 1 个百分点的
 * 花费,又在几十个噪声样本里挑最大,线上系统性偏高 45%–90%。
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
const DAY_MS = 24 * 3600_000
/** 读数保留多久(推算用这段时间里的所有窗口)。 */
const RETENTION_MS = { '5h': 7 * DAY_MS, '7d': 28 * DAY_MS, fable: 28 * DAY_MS }
/** 同一个号多个窗口的汇总取的分位数(中位数);同类账号之间再取最低。 */
export const ACCOUNT_QUANTILE = 0.5
/**
 * 同类 ≥ 3 个号时,推算低于中位数这个比例的号不参与取最低:那不是额度真的小,而是这个号
 * 有网关看不到的用量(号主直接用、或另一套系统也在用),比例涨了花费没记上。真实差异
 * (同类号 $1000 vs $1700)远在这条线以上。
 */
export const ACCOUNT_OUTLIER_RATIO = 0.5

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

/** [[value, weight], …] 的加权分位数(q ∈ [0,1])。 */
export function weightedQuantile(pairs, q) {
  const list = pairs.filter(([v, w]) => Number.isFinite(v) && w > 0).sort((a, b) => a[0] - b[0])
  if (!list.length) return null
  const total = list.reduce((n, [, w]) => n + w, 0)
  let acc = 0
  for (const [v, w] of list) {
    acc += w
    if (acc >= total * q - 1e-12) return v
  }
  return list[list.length - 1][0]
}

/**
 * 一个窗口的百分比跨越点:[{ u, s, t }](u 0..1,s = 那一刻已完成请求的累计花费)。
 * points: [{ u, first }](同一窗口的读数);rows: [{ start, end, cost }]。
 * 窗口起点(0%,花费 0)只有在网关从窗口开头就掌握这个号的全部花费时才算一个点。
 * coveredFrom = 这个号最早一条日志的时间(ms):
 *   - 已知时按日志覆盖判断:窗口开始前就有日志 → 窗口内的花费是完整的,起点算 0%
 *     (导入的历史日志、或网关一直在用这个号);日志开始之前的读数不参与(花费不全,
 *     包括日志按保留期清理掉的那一段,用它会把总额算低)。
 *   - 未知时按读数判断:第一次读数本身接近 0,或来得足够早。账号中途接入(第一次读数
 *     已是 47%)时 0%→47% 几乎全是接入前的用量,当成网关花费换来的会把总额算低几十倍。
 */
export function windowCrossings(points, rows, { windowStart, windowMs: spanMs = null, coveredFrom = null } = {}) {
  const covered = Number.isFinite(coveredFrom) && coveredFrom > 0 ? coveredFrom : null
  const seen = points
    .filter((p) => Number.isFinite(p.first) && p.first >= windowStart && (covered == null || p.first >= covered))
    .sort((a, b) => a.first - b.first)
  if (!seen.length) return []
  const earliest = seen[0]
  const watchedFromStart =
    covered != null
      ? covered <= windowStart
      : earliest.u <= ANCHOR_MAX_FIRST_UTIL + 1e-9 ||
        (Number.isFinite(spanMs) &&
          spanMs > 0 &&
          earliest.first - windowStart <= Math.max(spanMs * ANCHOR_MAX_FIRST_DELAY, ANCHOR_MIN_DELAY_MS))
  const own = rows.filter((r) => r.start >= windowStart)
  const doneBy = (t) => own.reduce((n, r) => (r.end <= t ? n + r.cost : n), 0)
  const out = watchedFromStart && earliest.u > 1e-9 ? [{ u: 0, s: 0, t: windowStart }] : []
  let top = -1
  for (const p of seen) {
    // 比例只会涨;来源混用时偶尔读到更低的值,丢掉。
    if (p.u <= top + 1e-9) continue
    top = p.u
    out.push({ u: p.u, s: doneBy(p.first), t: p.first })
  }
  return out
}

/** 一个窗口的总额推算:{ cap, span, spend, n, from, to };没有信息量时 null。 */
export function seriesCap(crossings, { minDu = CALIBRATION_MIN_DU } = {}) {
  if (!Array.isArray(crossings) || crossings.length < 2) return null
  const first = crossings[0]
  const last = crossings[crossings.length - 1]
  const span = last.u - first.u
  const spend = last.s - first.s
  if (span < minDu - 1e-9 || !(spend > 0)) return null
  const pairs = []
  for (let i = 0; i < crossings.length; i++) {
    for (let j = i + 1; j < crossings.length; j++) {
      const du = crossings[j].u - crossings[i].u
      // 比例来自万分比整数,浮点相减会出现 0.00999…,留 1e-9 容差。
      if (du < minDu - 1e-9) continue
      pairs.push([(crossings[j].s - crossings[i].s) / du, du])
    }
  }
  const cap = weightedQuantile(pairs, 0.5)
  if (!(cap > 0)) return null
  return { cap, span, spend, n: crossings.length, from: first.t, to: last.t }
}

/**
 * 多个窗口汇总,以额度低的号为准(不是所有号都能跑到高额度):
 *   1. 有正式推算(跨度 ≥ 5 个百分点)就只用正式的;否则用初步推算并打折。
 *   2. 每个号自己的多个窗口取(按跨度加权的)中位数 —— 单个窗口有取整误差(±20%),
 *      中位数避免被一个偶然偏低 / 偏高的窗口带偏。
 *   3. 同类账号之间取最低:五个号分别 $1000 / $1200 / $1100 / $1500 / $1700 → $1000。
 *      同类 ≥ 3 个号时,低于中位数一半的号视为数据被污染,不参与(见 ACCOUNT_OUTLIER_RATIO)。
 * series: [{ cap, span, spend, account_id? }]。
 * 返回 { cap, quality, series, accounts, span, spend, low_account, by_account, excluded } 或 null。
 */
export function pooledCap(series, { eps = CALIBRATION_EPS, solidDu = CALIBRATION_SOLID_DU, outlierRatio = ACCOUNT_OUTLIER_RATIO } = {}) {
  const valid = (series || []).filter((x) => x && x.cap > 0 && x.span > 0)
  if (!valid.length) return null
  const solid = valid.filter((x) => x.span >= solidDu - 1e-9)
  const use = solid.length ? solid : valid
  const groups = new Map()
  for (const x of use) {
    const id = x.account_id || ''
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push([solid.length ? x.cap : (x.cap * x.span) / (x.span + eps), x.span])
  }
  const byAccount = []
  for (const [id, pairs] of groups) {
    const cap = weightedQuantile(pairs, ACCOUNT_QUANTILE)
    if (cap > 0) byAccount.push({ account_id: id, cap, windows: pairs.length })
  }
  if (!byAccount.length) return null
  byAccount.sort((a, b) => a.cap - b.cap)
  let kept = byAccount
  if (byAccount.length >= 3) {
    const median = weightedQuantile(byAccount.map((x) => [x.cap, 1]), 0.5)
    kept = byAccount.filter((x) => x.cap >= median * outlierRatio - 1e-9)
  }
  return {
    cap: kept[0].cap,
    quality: solid.length ? 'solid' : 'provisional',
    series: use.length,
    accounts: byAccount.length,
    span: use.reduce((n, x) => n + x.span, 0),
    spend: use.reduce((n, x) => n + x.spend, 0),
    low_account: kept[0].account_id || null,
    by_account: byAccount,
    excluded: byAccount.filter((x) => !kept.includes(x)).map((x) => x.account_id || null),
  }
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
    const extra = { series: Number(row.series) || 0, accounts: Number(row.accounts) || 0, updated_at: row.updated_at }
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
          ...extra,
        }
      : {
          cap_usd: provisional,
          quality: 'provisional',
          basis_util: Number(row.provisional_basis_util) || 0,
          basis_usd: Number(row.provisional_basis_usd) || 0,
          window_reset: Number(row.window_reset) || 0,
          sample_from: 0,
          sample_to: 0,
          ...extra,
        }
  }

  /** 管理员「重新校准」(按账号对齐的旧套餐):清掉该账号的校准与读数,从下一次读数重新累计。 */
  reset(accountId) {
    const id = String(accountId || '')
    this.db.prepare('DELETE FROM plan_calibrations WHERE account_id = ?').run(id)
    this.db.prepare('DELETE FROM plan_usage_readings WHERE account_id = ?').run(id)
    for (const k of [...this._seen.keys()]) if (k.startsWith(`${id}|`)) this._seen.delete(k)
  }

  /**
   * 记录账号当前读数;有新读数时重算这个账号自己的推算(账号列表的参考值、按账号
   * 对齐的旧套餐)。返回是否记下了新读数——调用方据此重算该账号所属套餐类型。
   */
  observe(account, { usageRepo, now = Date.now() } = {}) {
    const accountId = account?.account_id
    if (!accountId || !account?.vm_id) return false
    let changed = false
    for (const key of CALIBRATION_WINDOWS) {
      const r = accountReading(account, key)
      if (!r) continue
      const memo = `${accountId}|${key}`
      const seenKey = `${r.resetMs}|${Math.round(r.utilization * 1e4)}|${r.sampledAt}`
      if (this._seen.get(memo) === seenKey) continue
      this._seen.set(memo, seenKey)
      if (this._record(accountId, key, r, now)) changed = true
    }
    if (changed) this.rebuild(accountId, [account], { usageRepo, now })
    return changed
  }

  /** 用已存读数重算一个账号自己的推算(替换旧值)。 */
  rebuildFromReadings(account, opts = {}) {
    if (!account?.account_id || !account?.vm_id) return false
    return this.rebuild(account.account_id, [account], opts)
  }

  /**
   * 用一组账号的已存读数重算,结果写到 calibration 行 `key`(账号 id,或 `tier:<套餐类型>`)。
   * 每次都是替换,不取最大值。返回是否有窗口推算出总额。
   */
  rebuild(key, accounts, { usageRepo, now = Date.now() } = {}) {
    const id = String(key || '')
    if (!id) return false
    let any = false
    for (const windowKey of CALIBRATION_WINDOWS) {
      const series = []
      for (const account of accounts || []) {
        if (!account?.account_id || !account?.vm_id) continue
        for (const one of this.seriesFor(account, windowKey, { usageRepo, now })) {
          series.push({ ...one, account_id: account.account_id })
        }
      }
      const pooled = pooledCap(series)
      if (!pooled) {
        this.db.prepare('DELETE FROM plan_calibrations WHERE account_id = ? AND window_key = ?').run(id, windowKey)
        continue
      }
      any = true
      const solid = pooled.quality === 'solid'
      const from = Math.min(...series.map((x) => x.from).filter(Number.isFinite))
      const to = Math.max(...series.map((x) => x.to).filter(Number.isFinite))
      this.db
        .prepare(
          `INSERT INTO plan_calibrations (account_id, window_key, cap_usd, basis_util, basis_usd, window_reset, sample_from, sample_to,
             provisional_cap_usd, provisional_basis_util, provisional_basis_usd, series, accounts, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (account_id, window_key) DO UPDATE SET
             cap_usd = excluded.cap_usd, basis_util = excluded.basis_util, basis_usd = excluded.basis_usd,
             window_reset = excluded.window_reset, sample_from = excluded.sample_from, sample_to = excluded.sample_to,
             provisional_cap_usd = excluded.provisional_cap_usd, provisional_basis_util = excluded.provisional_basis_util,
             provisional_basis_usd = excluded.provisional_basis_usd, series = excluded.series, accounts = excluded.accounts,
             updated_at = excluded.updated_at`,
        )
        .run(
          id,
          windowKey,
          solid ? round4(pooled.cap) : 0,
          solid ? round4(pooled.span) : 0,
          solid ? round4(pooled.spend) : 0,
          0,
          Number.isFinite(from) ? Math.round(from) : 0,
          Number.isFinite(to) ? Math.round(to) : 0,
          solid ? 0 : round4(pooled.cap),
          solid ? 0 : round4(pooled.span),
          solid ? 0 : round4(pooled.spend),
          pooled.series,
          pooled.accounts,
          new Date(now).toISOString(),
        )
    }
    return any
  }

  /** 一个账号某窗口类型的所有历史窗口推算:[{ cap, span, spend, n, from, to }]。 */
  seriesFor(account, windowKey, { usageRepo, now = Date.now() } = {}) {
    const ms = windowMs(windowKey)
    const rows = this.db
      .prepare(
        'SELECT window_reset, util_bp, first_at FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset > ? ORDER BY window_reset',
      )
      .all(account.account_id, windowKey, now - RETENTION_MS[windowKey] - ms)
    if (!rows.length) return []
    const groups = new Map()
    for (const r of rows) {
      const reset = Number(r.window_reset)
      if (!groups.has(reset)) groups.set(reset, [])
      groups.get(reset).push({ u: Number(r.util_bp) / 1e4, first: Number(r.first_at) })
    }
    const resets = [...groups.keys()].sort((a, b) => a - b)
    // 窗口起点:reset − 窗口长度,但不早于上一个窗口的 reset(避免把上个窗口的花费算进来)。
    const starts = resets.map((reset, i) => Math.max(reset - ms, i ? resets[i - 1] : 0))
    // Fable 窗口只看 fable 花费;5h/7d 在 Fable 是全模型子额度的账号上也算 fable 花费。
    const fable = windowKey === 'fable' ? 'only' : hasWeeklyFable(account) ? 'include' : 'exclude'
    const spend =
      usageRepo?.listVmSpendRows?.(account.vm_id, new Date(Math.min(...starts)).toISOString(), { fable }) || []
    // 这个号最早一条日志:判断哪些窗口的花费是完整的。
    const coveredFrom = Number(usageRepo?.firstVmActivityMs?.(account.vm_id)) || null
    const out = []
    resets.forEach((reset, i) => {
      const est = seriesCap(windowCrossings(groups.get(reset), spend, { windowStart: starts[i], windowMs: ms, coveredFrom }))
      if (est) out.push(est)
    })
    return out
  }

  /** 记一条读数;返回是否是新的(同一比例已有读数时只更新首次/最后见到的时间)。 */
  _record(accountId, key, r, now = Date.now()) {
    const bp = Math.round(r.utilization * 1e4)
    // 同一窗口 reset 抖动归并到已存的那个值上。
    const existing = this.db
      .prepare(
        'SELECT window_reset FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset BETWEEN ? AND ? LIMIT 1',
      )
      .get(accountId, key, r.resetMs - RESET_TOLERANCE_MS, r.resetMs + RESET_TOLERANCE_MS)
    const windowReset = existing ? Number(existing.window_reset) : r.resetMs
    const before = this.db
      .prepare(
        'SELECT first_at FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset = ? AND util_bp = ?',
      )
      .get(accountId, key, windowReset, bp)
    this.db
      .prepare(
        `INSERT INTO plan_usage_readings (account_id, window_key, window_reset, util_bp, first_at, last_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (account_id, window_key, window_reset, util_bp) DO UPDATE SET
           first_at = CASE WHEN excluded.first_at < plan_usage_readings.first_at THEN excluded.first_at ELSE plan_usage_readings.first_at END,
           last_at = CASE WHEN excluded.last_at > plan_usage_readings.last_at THEN excluded.last_at ELSE plan_usage_readings.last_at END`,
      )
      .run(accountId, key, windowReset, bp, r.sampledAt, r.sampledAt)
    this.db
      .prepare('DELETE FROM plan_usage_readings WHERE account_id = ? AND window_key = ? AND window_reset < ?')
      .run(accountId, key, now - RETENTION_MS[key] - windowMs(key) - RESET_TOLERANCE_MS)
    // 新的比例,或同一比例更早见到(首次出现时刻决定跨越点)才影响推算。
    return !before || r.sampledAt < Number(before.first_at)
  }
}
