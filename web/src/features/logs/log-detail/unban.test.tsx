import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { RequestBanItem } from '@/types/panel-routing'
import type { UsageLogRow } from '@/types/panel-usage-logs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { UnbanButton } from './unban-button'
import {
  banItemLabel,
  banItemState,
  blockedByRefusal,
  canUnbanRow,
  fingerprintUnknown,
  requestBansPath,
} from './unban-model'

const SESSION = '11111111-2222-4333-8444-555555555555'
const DEVICE = '1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d1a2b3c4d'

function row(overrides: Partial<UsageLogRow> = {}): UsageLogRow {
  return {
    requestId: '00000000-0000-4000-8000-00000000b10c',
    clientSessionId: SESSION,
    inboundDeviceId: DEVICE,
    finalState: 'refusal_device',
    ...overrides,
  } as UsageLogRow
}

function item(overrides: Partial<RequestBanItem> = {}): RequestBanItem {
  return {
    store: 'ban',
    key: 'risk:' + '1'.repeat(64),
    subject_kind: 'session',
    identity_value: SESSION,
    session_id: SESSION,
    reason: 'upstream:usage_policy',
    violations: 1,
    hit_count: 24,
    expires_at: null,
    active: true,
    ...overrides,
  }
}

describe('log detail unban', () => {
  it('is offered to admins only, on finished rows that name a session or device', () => {
    expect(canUnbanRow(row(), 'admin')).toBe(true)
    expect(canUnbanRow(row(), 'super')).toBe(false)
    expect(canUnbanRow(row(), 'user')).toBe(false)
    expect(canUnbanRow(row(), 'admin', true)).toBe(false)
    expect(canUnbanRow(row({ inFlight: true }), 'admin')).toBe(false)
    expect(
      canUnbanRow(row({ clientSessionId: null, inboundDeviceId: null }), 'admin')
    ).toBe(false)
    expect(canUnbanRow(null, 'admin')).toBe(false)
  })

  it('is offered only where a refusal record is behind the row', () => {
    // blocked by a record the button lifts
    for (const finalState of [
      'refusal_device',
      'refusal_session',
      'refusal_guard',
      'refusal_similar',
    ])
      expect(canUnbanRow(row({ finalState }), 'admin')).toBe(true)
    // the upstream refusal that recorded them
    for (const errorCode of ['refusal_guard', 'third_party_client'])
      expect(
        canUnbanRow(row({ finalState: 'failed', errorCode }), 'admin')
      ).toBe(true)
    // blocked by a rule: nothing to lift
    for (const finalState of [
      'claude_code_only',
      'policy_blocked',
      'distill_blocked',
    ])
      expect(canUnbanRow(row({ finalState }), 'admin')).toBe(false)
    expect(
      canUnbanRow(
        row({ finalState: 'claude_code_only', errorCode: 'claude_code_only' }),
        'admin'
      )
    ).toBe(false)
    // ordinary failures and successes
    expect(
      canUnbanRow(
        row({ finalState: 'failed', errorCode: 'upstream_error' }),
        'admin'
      )
    ).toBe(false)
    expect(
      canUnbanRow(row({ finalState: 'verified', errorCode: null }), 'admin')
    ).toBe(false)
  })

  it('names each record the way the risk page does', () => {
    expect(banItemLabel(item())).toBe('会话封禁')
    expect(banItemLabel(item({ subject_kind: 'device' }))).toBe('设备／机器封禁')
    expect(banItemLabel(item({ store: 'session_block' }))).toBe(
      '会话封锁（上游拒答）'
    )
    expect(banItemLabel(item({ store: 'fingerprint' }))).toBe('拒答指纹')
    expect(banItemState(item())).toBe('永久')
    expect(
      banItemState(
        item({ expires_at: '2026-12-04T12:02:27.000Z', active: false })
      )
    ).toContain('已到期')
  })

  it('points old fingerprint blocks without a logged fingerprint to the risk page', () => {
    expect(fingerprintUnknown(row({ finalState: 'refusal_guard' }), [])).toBe(
      true
    )
    expect(
      fingerprintUnknown(row({ finalState: 'refusal_guard' }), [
        item({ store: 'fingerprint' }),
      ])
    ).toBe(false)
    expect(fingerprintUnknown(row(), [])).toBe(false)
  })

  it('marks every refusal block, session blocks included', () => {
    expect(blockedByRefusal(row({ finalState: 'refusal_session' }))).toBe(true)
    expect(blockedByRefusal(row({ finalState: 'claude_code_only' }))).toBe(
      false
    )
    expect(requestBansPath('a/b')).toBe('/api/panel/usage-logs/a%2Fb/bans')
  })

  it('renders a 解禁 button', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <UnbanButton row={row()} />
      </QueryClientProvider>
    )
    expect(html).toContain('解禁')
  })
})
