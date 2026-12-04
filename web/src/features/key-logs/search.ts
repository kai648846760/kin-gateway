/** 查询页的两个 Tab：总览（统计）和日志。记在 URL 里（`#/apikeylogs?tab=logs`），刷新不丢。 */
export type KeyLogsTab = 'overview' | 'logs'

export const KEY_LOGS_TABS: KeyLogsTab[] = ['overview', 'logs']

export function keyLogsSearch(search: Record<string, unknown>): {
  tab?: KeyLogsTab
} {
  return search.tab === 'logs' ? { tab: 'logs' } : {}
}
