import type { RequestBanItem } from '@/types/panel-routing'
import type { UsageLogRow } from '@/types/panel-usage-logs'
import { describe, expect, it } from 'vitest'
import {
  banItemLabel,
  banItemState,
  blockedByKeyPenalty,
  canUnbanRow,
} from './unban-model'

/** 被「惩罚」封禁的 Key：鉴权就拒绝，日志行没有会话和设备，只有 Key。 */
function bannedRow(overrides: Partial<UsageLogRow> = {}): UsageLogRow {
  return {
    requestId: '00000000-0000-4000-8000-0000000000ba',
    clientSessionId: null,
    inboundDeviceId: null,
    keyId: 'key-1',
    keyName: 'team-a',
    finalState: null,
    errorCode: 'api_key_banned',
    status: 403,
    ...overrides,
  } as UsageLogRow
}

describe('log detail unban for a banned key', () => {
  it('offers 解禁 on a banned-key rejection even without session or device', () => {
    expect(blockedByKeyPenalty(bannedRow())).toBe(true)
    expect(canUnbanRow(bannedRow(), 'admin')).toBe(true)
    expect(canUnbanRow(bannedRow(), 'super')).toBe(false)
    expect(canUnbanRow(bannedRow(), 'admin', true)).toBe(false)
    expect(canUnbanRow(bannedRow({ keyId: null }), 'admin')).toBe(false)
    // the claude_code_only 403s that led to the ban stay without the button
    expect(
      canUnbanRow(
        bannedRow({
          errorCode: 'claude_code_only',
          finalState: 'claude_code_only',
        }),
        'admin'
      )
    ).toBe(false)
  })

  it('names the key ban and when it ends', () => {
    const item: RequestBanItem = {
      store: 'api_key',
      key: 'key-1',
      subject_kind: 'api_key',
      identity_value: 'key-1',
      session_id: null,
      reason: '累计 3 次「非官方客户端」（claude_code_only）',
      violations: 1,
      hit_count: null,
      expires_at: '2026-12-04T13:00:00.000Z',
      active: true,
    }
    expect(banItemLabel(item)).toBe('API Key 封禁（惩罚）')
    expect(banItemState(item)).toContain('封禁至')
    expect(banItemState({ ...item, expires_at: null })).toBe('永久')
  })
})
