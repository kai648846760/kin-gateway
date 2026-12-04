import type { RequestBanItem } from '@/types/panel-routing'
import type { UsageLogRow } from '@/types/panel-usage-logs'
import { fmtExpiresAt } from '@/lib/format'

export function requestBansPath(requestId: string) {
  return `/api/panel/usage-logs/${encodeURIComponent(requestId)}/bans`
}

/** 这条请求是被拒答记录拦下的（设备／会话封禁、会话封锁、拒答指纹）。 */
export function blockedByRefusal(row: UsageLogRow): boolean {
  return (row.finalState || '').startsWith('refusal_')
}

export function banItemLabel(item: RequestBanItem): string {
  if (item.store === 'fingerprint') return '拒答指纹'
  if (item.store === 'session_block') return '会话封锁（上游拒答）'
  return item.subject_kind === 'session' ? '会话封禁' : '设备／机器封禁'
}

export function banItemState(item: RequestBanItem): string {
  if (item.store === 'fingerprint')
    return item.expires_at ? `有效至 ${fmtExpiresAt(item.expires_at)}` : '永久'
  if (item.store === 'session_block') return '永久'
  if (!item.expires_at) return '永久'
  return item.active
    ? `封禁至 ${fmtExpiresAt(item.expires_at)}`
    : `已到期（${fmtExpiresAt(item.expires_at)}），保留违规次数`
}

/** 指纹命中、但日志里没记下是哪条指纹的老记录：只能去风险审计里删。 */
export function fingerprintUnknown(row: UsageLogRow, items: RequestBanItem[]) {
  return (
    (row.finalState === 'refusal_guard' ||
      row.finalState === 'refusal_similar') &&
    !items.some((item) => item.store === 'fingerprint')
  )
}


/** 只有管理员能解禁（封禁记录的接口只对管理员开放），进行中的请求还没有日志行。 */
export function canUnbanRow(
  row: UsageLogRow | null | undefined,
  role: string | null | undefined,
  tenant = false
): boolean {
  return (
    !tenant &&
    role === 'admin' &&
    !!row?.requestId &&
    row.inFlight !== true &&
    !!(row.clientSessionId || row.inboundDeviceId)
  )
}
