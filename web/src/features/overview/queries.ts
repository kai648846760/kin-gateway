import { queryOptions } from '@tanstack/react-query'
import type { Dashboard } from '@/types/panel-overview'
import type { BillingPayload } from '@/types/panel-billing'
import type { UsagePayload } from '@/types/panel-usage'
import { api } from '@/lib/api'

export function dashboardQueryOptions(refetchInterval?: number) {
  return queryOptions({
    queryKey: ['panel', 'dashboard'] as const,
    queryFn: () => api<Dashboard>('/api/panel/dashboard'),
    ...(refetchInterval
      ? { refetchInterval, refetchOnWindowFocus: false }
      : {}),
  })
}

export function usageQueryOptions(refetchInterval?: number) {
  return queryOptions({
    queryKey: ['panel', 'usage'] as const,
    queryFn: () => api<UsagePayload>('/api/panel/usage'),
    ...(refetchInterval
      ? { refetchInterval, refetchOnWindowFocus: false }
      : {}),
  })
}

export function billingQueryOptions(groupBy: 'vm' | 'key' = 'vm') {
  return queryOptions({
    queryKey: ['panel', 'billing', groupBy] as const,
    queryFn: () =>
      api<BillingPayload>(
        `/api/panel/billing?group_by=${encodeURIComponent(groupBy)}`
      ),
  })
}
