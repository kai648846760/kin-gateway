import { keepPreviousData, queryOptions } from '@tanstack/react-query'
import type {
  LeaderboardData,
  LeaderboardScope,
  StatisticsData,
  StatsDimension,
  StatsRange,
} from '@/types/panel-statistics'
import type {
  ActiveSessionsData,
  UsageLogsOverview,
} from '@/types/panel-usage-logs'
import { api } from '@/lib/api'

const STATS_KEY = ['panel', 'statistics'] as const

export function usageOverviewQueryOptions(tz: string) {
  return queryOptions({
    queryKey: ['panel', 'usage-logs-overview', tz] as const,
    queryFn: () =>
      api<UsageLogsOverview>(
        `/api/panel/usage-logs/overview?tz=${encodeURIComponent(tz)}`
      ),
    refetchInterval: 15_000,
    staleTime: 10_000,
    refetchOnWindowFocus: false,
  })
}

/**
 * 统计图的另一个数据源（公开的「Key 用量查询」页用 `/api/keylogs/statistics`）。
 * 返回形状同面板 `/api/panel/statistics`。
 */
export type StatisticsSource = {
  key: readonly unknown[]
  load: (
    range: StatsRange,
    dimension: StatsDimension,
    tz: string
  ) => Promise<StatisticsData>
  refetchInterval?: number
  retry?: (failureCount: number, error: Error) => boolean
  meta?: Record<string, unknown>
}

export function statisticsQueryOptions(
  range: StatsRange,
  dimension: StatsDimension,
  tz: string,
  source?: StatisticsSource
) {
  if (source) {
    return queryOptions({
      queryKey: [...source.key, range, dimension, tz] as readonly unknown[],
      queryFn: () => source.load(range, dimension, tz),
      staleTime: 10_000,
      placeholderData: keepPreviousData,
      refetchInterval: source.refetchInterval ?? 15_000,
      refetchOnWindowFocus: false,
      ...(source.retry ? { retry: source.retry } : {}),
      ...(source.meta ? { meta: source.meta } : {}),
    })
  }
  return queryOptions({
    queryKey: [
      ...STATS_KEY,
      'chart',
      range,
      dimension,
      tz,
    ] as readonly unknown[],
    queryFn: () => {
      const qs = new URLSearchParams({ range, dimension, tz })
      return api<StatisticsData>(`/api/panel/statistics?${qs.toString()}`)
    },
    staleTime: 30_000,
    placeholderData: keepPreviousData,
    refetchInterval: 5000,
    refetchOnWindowFocus: false,
  })
}

export function leaderboardQueryOptions(
  range: StatsRange,
  scope: LeaderboardScope,
  limit: number,
  tz: string
) {
  return queryOptions({
    queryKey: [...STATS_KEY, 'leaderboard', range, scope, limit, tz] as const,
    queryFn: () => {
      const qs = new URLSearchParams({
        range,
        scope,
        limit: String(limit),
        tz,
      })
      return api<LeaderboardData>(
        `/api/panel/statistics/leaderboard?${qs.toString()}`
      )
    },
    staleTime: 60_000,
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
  })
}

export function activeSessionsQueryOptions(minutes = 5, limit = 12) {
  return queryOptions({
    queryKey: ['panel', 'usage-logs-active-sessions', minutes, limit] as const,
    queryFn: () =>
      api<ActiveSessionsData>(
        `/api/panel/usage-logs/active-sessions?minutes=${minutes}&limit=${limit}`
      ),
    // 有会话进行中时 2 秒一刷，完成后尽快变回 LIVE / FAIL。
    refetchInterval: (query) =>
      (query.state.data?.inProgressTotal ?? 0) > 0 ? 2000 : 5000,
    refetchOnWindowFocus: false,
  })
}
