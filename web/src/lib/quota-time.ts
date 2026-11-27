import { fmtCountdown } from '@/lib/format'

export function expiresAtToMs(value: unknown): number {
  if (value == null || value === '') return 0
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 10_000_000_000 ? value * 1000 : value
  }
  const text = String(value).trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    const number = Number(text)
    return Number.isFinite(number) ? (number < 10_000_000_000 ? number * 1000 : number) : 0
  }
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : 0
}

export function resetCountdown(value: unknown, now = Date.now()): string | null {
  const timestamp = expiresAtToMs(value)
  if (!timestamp) return null
  const left = timestamp - now
  return left <= 0 ? '已过重置' : fmtCountdown(left)
}

export function fmtResetClock(value: unknown): string | null {
  const timestamp = expiresAtToMs(value)
  if (!timestamp) return null
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime())) return null
  const pad = (number: number) => String(number).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function fmtReset(value: unknown): string {
  const timestamp = expiresAtToMs(value)
  if (!timestamp) return value == null ? '' : String(value)
  const left = timestamp - Date.now()
  return left >= 0 ? `${Math.round(Math.abs(left) / 3600000)}h 后重置` : '已过重置'
}

export function statusColorForPct(value: number): string {
  if (value >= 100) return 'var(--status-bad)'
  if (value >= 95) return 'var(--status-warn)'
  if (value >= 85) return 'var(--status-caution)'
  return 'var(--status-ok)'
}

export type ConcurrencyInfo = { max: number; inf: number; hot: boolean; title: string }
export type RpmInfo = { max: number; n: number; hot: boolean }
export type VmCostSummary = { w: number; today: number; total: number; req: number; tok: number }

export function vmCost(subject: Record<string, unknown>): VmCostSummary {
  const number = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : 0
  return { w: number(subject.window_5h_cost), today: number(subject.today_cost), total: number(subject.total_cost), req: number(subject.window_5h_requests) || number(subject.today_requests), tok: number(subject.window_5h_tokens) || number(subject.today_tokens) }
}

export function concInfo(subject: Record<string, unknown>, tiers?: Record<string, { max_concurrency?: number }>): ConcurrencyInfo {
  const tier = String(subject.account_tier || 'default')
  const max = Number(subject.max_concurrency) || Number(tiers?.[tier]?.max_concurrency ?? tiers?.default?.max_concurrency ?? 2)
  const inf = Number(subject.inflight) || 0
  return { max, inf, hot: max > 0 && inf >= max, title: `账号 ${inf}/${max}` }
}

export function rpmInfo(subject: Record<string, unknown>, acc?: Record<string, unknown>): RpmInfo | null {
  const max = Number(acc?.max_rpm ?? subject.max_rpm ?? 0)
  if (!max) return null
  const n = Number(acc?.rpm ?? subject.rpm ?? 0)
  return { max, n, hot: n >= max }
}

export function extraUsageText(value: unknown): string {
  if (!value || typeof value !== 'object') return '—'
  const item = value as Record<string, unknown>
  return `${item.is_enabled ? '开' : '关'}${item.status ? ` · ${String(item.status)}` : ''}`
}

