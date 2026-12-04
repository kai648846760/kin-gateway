import { useNavigate, useSearch } from '@tanstack/react-router'
import { KeyLogsPage } from './index'

/** `/apikeylogs` 路由：Tab 从 URL 读、写回 URL（`?tab=logs`）。 */
export function KeyLogsRoutePage() {
  const { tab = 'overview' } = useSearch({ from: '/apikeylogs' })
  const navigate = useNavigate({ from: '/apikeylogs' })
  return (
    <KeyLogsPage
      tab={tab}
      onTabChange={(next) =>
        void navigate({
          search: next === 'logs' ? { tab: 'logs' } : {},
          replace: true,
        })
      }
    />
  )
}
