/**
 * 套餐到期按**北京时间**的日历日:选某天 = 北京时间那天 23:59:59 到期。面板、租户页和每日
 * 到期推送都按北京日期显示,管理员浏览器在别的时区也不会差一天。北京时间没有夏令时,固定 +8。
 */
export const PLAN_TZ_LABEL = '北京时间'
const BJ_OFFSET_MS = 8 * 3_600_000
const DAY_MS = 86_400_000

export type Ymd = { y: number; m: number; d: number }

function bjYmd(t: number): Ymd {
  const d = new Date(t + BJ_OFFSET_MS)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }
}

/** 北京时间 y-m-d 23:59:59。 */
export function bjEndOfDay({ y, m, d }: Ymd): Date {
  return new Date(Date.UTC(y, m - 1, d, 23, 59, 59) - BJ_OFFSET_MS)
}

function bjDayNumber(t: number): number {
  const p = bjYmd(t)
  return Date.UTC(p.y, p.m - 1, p.d) / DAY_MS
}

/** 从 `from` 的北京日期起加 n 个月(月底溢出时落在目标月最后一天),当天 23:59:59 到期。 */
export function addMonths(from: Date, n: number): Date {
  const { y, m, d } = bjYmd(from.getTime())
  const first = new Date(Date.UTC(y, m - 1 + n, 1))
  const ty = first.getUTCFullYear()
  const tm = first.getUTCMonth() + 1
  const last = new Date(Date.UTC(ty, tm, 0)).getUTCDate()
  return bjEndOfDay({ y: ty, m: tm, d: Math.min(d, last) })
}

/** 新勾选套餐的默认到期:1 个月后。 */
export function defaultPlanExpiry(now = new Date()): string {
  return addMonths(now, 1).toISOString()
}

/** 到期日(北京日期)的 YYYY-MM-DD;无效为空串。 */
export function planExpiryDate(iso: string | null | undefined): string {
  if (!iso) return ''
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return ''
  const { y, m, d } = bjYmd(t)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${y}-${p(m)}-${p(d)}`
}

/** 还剩几天 = 到期日期 − 今天日期(北京时间);0 = 今天到期。 */
export function planDaysLeft(iso: string, now = Date.now()): number {
  return bjDayNumber(Date.parse(iso)) - bjDayNumber(now)
}

export function planExpiryLabel(
  iso: string | null | undefined,
  now = Date.now()
): string {
  if (!iso) return '永久'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '永久'
  const day = planExpiryDate(iso)
  if (t <= now) return `已到期(${day})`
  const days = planDaysLeft(iso, now)
  return days <= 0 ? `今天到期(${day})` : `剩 ${days} 天 · ${day} 到期`
}
