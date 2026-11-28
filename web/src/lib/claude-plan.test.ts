import type { Vm } from '@/types/panel-vm'
import { describe, expect, it } from 'vitest'
import { claudeGateTier, claudePlanKey, claudeTier } from './vm-status'

const vm = (over: Partial<Vm>) =>
  ({ id: 'vm-x', has_token: true, ...over }) as Vm

describe('Claude plan recognition', () => {
  it('Team Premium is Team even before the profile arrives (rate limit says max 5x)', () => {
    const premium = vm({
      rate_limit_tier: 'default_claude_max_5x',
      seat_tier: 'team_tier_1',
    })
    expect(claudePlanKey(premium)).toBe('team')
    expect(claudeTier(premium).label).toBe('Team 高级')
    expect(claudeGateTier(premium)).toBe('default')
  })

  it('Team Standard with only the raven rate limit is Team, not 未识别', () => {
    expect(claudeTier(vm({ rate_limit_tier: 'default_raven' })).label).toBe(
      'Team'
    )
  })

  it('personal Max / Pro keep their own gate tier', () => {
    const max = vm({
      account_tier: 'pro',
      rate_limit_tier: 'default_claude_max_20x',
    })
    expect(claudeTier(max).label).toBe('Max 20x')
    expect(claudeGateTier(max)).toBe('max')
    expect(
      claudeGateTier(
        vm({
          account_tier: 'pro',
          account_tier_source: 'profile',
        } as Partial<Vm>)
      )
    ).toBe('pro')
  })
})
