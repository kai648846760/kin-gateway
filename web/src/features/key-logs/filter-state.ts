/** 日志页筛选条件：页面状态 ↔ 接口参数。 */
import { dateWithClockToTimestamp } from '@/features/logs/filters/time-range'
import type { KeyLogQuery } from './api'

/** 页面上的筛选状态：日期按浏览器时区的自然日（yyyy-MM-dd，含首尾两天）。 */
export type KeyLogFilterState = {
  startDate?: string
  endDate?: string
  model?: string
  effort?: string
  status?: string
}

export function hasActiveFilters(filters: KeyLogFilterState): boolean {
  return Object.values(filters).some(Boolean)
}

/** 筛选状态 → 接口参数（日期换成 since / until，左闭右开）。 */
export function filtersToQuery(
  filters: KeyLogFilterState
): Omit<KeyLogQuery, 'page' | 'pageSize'> {
  const query: Omit<KeyLogQuery, 'page' | 'pageSize'> = {}
  if (filters.model) query.model = filters.model
  if (filters.effort) query.effort = filters.effort
  if (filters.status) query.status = filters.status
  if (filters.startDate && filters.endDate) {
    const since = dateWithClockToTimestamp(filters.startDate, '00:00:00')
    const last = dateWithClockToTimestamp(filters.endDate, '23:59:59')
    if (since != null && last != null) {
      query.since = new Date(since).toISOString()
      query.until = new Date(last + 1000).toISOString()
    }
  }
  return query
}

export function sameFilters(a: KeyLogFilterState, b: KeyLogFilterState) {
  const keys: (keyof KeyLogFilterState)[] = [
    'startDate',
    'endDate',
    'model',
    'effort',
    'status',
  ]
  return keys.every((k) => (a[k] || undefined) === (b[k] || undefined))
}
