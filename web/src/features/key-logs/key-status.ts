/** Key 状态的文字和颜色（侧边栏、页头共用）。 */
import type { KeyLogsKey } from './api'

export const KEY_STATUS_VIEW: Record<
  KeyLogsKey['status'],
  { label: string; className: string; dot: string }
> = {
  active: {
    label: '正常',
    className:
      'border-green-300 bg-green-100 text-green-700 dark:border-green-700 dark:bg-green-900/30 dark:text-green-400',
    dot: 'bg-green-500',
  },
  expired: {
    label: '已过期',
    className:
      'border-gray-300 bg-gray-100 text-gray-700 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-300',
    dot: 'bg-gray-400',
  },
  quota_exhausted: {
    label: '额度已用完',
    className:
      'border-amber-300 bg-amber-100 text-amber-700 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
    dot: 'bg-amber-500',
  },
  banned: {
    label: '已封禁',
    className:
      'border-red-300 bg-red-100 text-red-700 dark:border-red-700 dark:bg-red-900/30 dark:text-red-400',
    dot: 'bg-red-500',
  },
}
