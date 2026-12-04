import { createFileRoute } from '@tanstack/react-router'
import { KeyLogsRoutePage } from '@/features/key-logs/route-page'
import { keyLogsSearch } from '@/features/key-logs/search'

/** 公开的「Key 用量查询」页：不需要登录面板，凭 API Key 查看这个 Key 的用量。 */
export const Route = createFileRoute('/apikeylogs')({
  validateSearch: keyLogsSearch,
  component: KeyLogsRoutePage,
})
