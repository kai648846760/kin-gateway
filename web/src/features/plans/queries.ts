import { queryOptions } from '@tanstack/react-query'
import { api } from '@/lib/api'
import type { PlanAccountsPayload, PlansPayload } from '@/types/plans'

export function plansQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'plans'] as const,
    queryFn: () => api<PlansPayload>('/api/panel/plans'),
  })
}

/** 自动对齐账号候选:带各账号 5h/7d 窗口读数与额度粗估。 */
export function planAccountsQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'plans', 'accounts'] as const,
    queryFn: () => api<PlanAccountsPayload>('/api/panel/plans/accounts'),
  })
}
