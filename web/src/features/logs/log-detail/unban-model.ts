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

/** 这条请求是被风险审计「惩罚」封禁的 Key 拦下的（鉴权就拒绝，没有会话和设备）。 */
export function blockedByKeyPenalty(row: UsageLogRow): boolean {
  return row.errorCode === 'api_key_banned'
}

export function banItemLabel(item: RequestBanItem): string {
  if (item.store === 'api_key') return 'API Key 封禁（惩罚）'
  if (item.store === 'fingerprint') return '拒答指纹'
  if (item.store === 'session_block') return '会话封锁（上游拒答）'
  return item.subject_kind === 'session' ? '会话封禁' : '设备／机器封禁'
}

export function banItemState(item: RequestBanItem): string {
  if (item.store === 'api_key')
    return item.expires_at ? `封禁至 ${fmtExpiresAt(item.expires_at)}` : '永久'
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

/**
 * 上游拒答、由它记下封禁的那条请求的错误码：拒答（记指纹、设备违规、会话封锁）
 * 和第三方客户端（记会话封锁）。
 */
const REFUSAL_ORIGIN_CODES = new Set(['refusal_guard', 'third_party_client'])

/**
 * 这条请求和封禁记录有关、解禁能改变什么：被拒答记录拦下的，上游拒答、记下
 * 封禁的那一条，或被「惩罚」封禁的 Key 拦下的。按规则拦的（仅限官方客户端的
 * 403、策略、蒸馏）没有记录可解，普通失败和成功的请求也没有。
 */
export function unbannable(row: UsageLogRow): boolean {
  return (
    blockedByRefusal(row) ||
    blockedByKeyPenalty(row) ||
    REFUSAL_ORIGIN_CODES.has(row.errorCode || '')
  )
}

/**
 * 只有管理员能解禁（封禁记录的接口只对管理员开放），进行中的请求还没有日志行，
 * 且只在和拒答记录有关的请求上给（unbannable）。
 */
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
    !!(
      row.clientSessionId ||
      row.inboundDeviceId ||
      (blockedByKeyPenalty(row) && row.keyId)
    ) &&
    unbannable(row)
  )
}
