import type { Vm } from '@/types/panel-vm'
import { describe, expect, it } from 'vitest'
import { accountStatus, fleetGroup, poolStatus } from '@/lib/vm-status'

function vm(availability: Vm['availability'], extra: Partial<Vm> = {}): Vm {
  return {
    id: 'vm-04',
    has_token: true,
    has_refresh: true,
    schedulable: true,
    schedule_state: 'on',
    status: 'running',
    utilization_7d: 0.93,
    availability,
    ...extra,
  } as Vm
}

describe('闸线：没到不算受限，到了才算', () => {
  it('闸线下的缓冲带：仍在池，黄色「临近闸线」', () => {
    const near = vm({
      key: 'ok',
      usable: true,
      text: '可用',
      near_gate: '7d',
    })
    expect(poolStatus(near)).toEqual({
      key: 'pool',
      text: '7d 临近闸线',
      cls: 'caution',
    })
    expect(fleetGroup(near)).toBe('pool')
    expect(accountStatus(near).text).toBe('7d 临近闸线')
  })

  it('已到闸线：受限（只拦新会话）', () => {
    const at = vm(
      {
        key: 'drain',
        usable: true,
        text: '7d 已到闸线',
        reason: 'gate_7d_draining',
      },
      {
        utilization_7d: 0.98,
        schedule_state: 'restricted',
        restriction_reason: 'gate_7d_draining',
        restriction_scope: 'new_session',
        restriction_text: '已到闸线',
      } as Partial<Vm>
    )
    expect(fleetGroup(at)).toBe('restricted')
    expect(poolStatus(at).key).toBe('drain')
  })

  it('远离闸线：普通可用', () => {
    const open = vm({ key: 'ok', usable: true, text: '可用' })
    expect(poolStatus(open)).toEqual({ key: 'pool', text: '可用', cls: 'ok' })
  })
})
