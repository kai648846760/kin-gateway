import type { PanelUser, PanelUserPlan } from '@/types/panel-users'
import type { PlanWindowStatus } from '@/types/plans'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { usdTotal, usersQuotaSummary } from './quota-summary'
import { UsersQuotaSummary } from './users-quota-summary'

function win(
  limit: number | null,
  used: number,
  extra: Partial<PlanWindowStatus> = {}
): PlanWindowStatus {
  const limited = limit != null && limit > 0
  return {
    mode: 'fixed',
    state: 'ok',
    used: used,
    limit,
    remaining: limited ? (limit - used) / limit : null,
    used_usd: used,
    limit_usd: limit,
    remaining_usd: limited ? Math.max(0, limit - used) : limit === 0 ? 0 : null,
    reset_at: null,
    label: '',
    ...extra,
  }
}

function plan(
  name: string,
  five: PlanWindowStatus,
  seven: PlanWindowStatus,
  extra: Partial<PanelUserPlan> = {}
): PanelUserPlan {
  return {
    id: name,
    name,
    windows: {
      '5h': five,
      '7d': seven,
      fable: win(null, 0, { mode: 'off', state: 'unset' }),
    },
    ...extra,
  }
}

function user(
  name: string,
  plans: PanelUserPlan[],
  extra: Partial<PanelUser> = {}
): PanelUser {
  return {
    id: name,
    username: name,
    role: 'user',
    enabled: true,
    plans,
    ...extra,
  }
}

describe('usersQuotaSummary', () => {
  it('adds every running plan, including a second queued plan of the same user', () => {
    const s = usersQuotaSummary([
      user('a', [plan('标准', win(25, 0, { idle: true }), win(160, 24.8))]),
      user('b', [
        plan('标准', win(25, 0), win(160, 8.22)),
        plan('高级', win(125, 2.05), win(750, 200.19)),
      ]),
      user('admin', [], { role: 'admin' }),
    ])
    expect(s.users).toBe(2)
    expect(s.plans).toBe(3)
    expect(s['5h'].limit).toBe(175)
    expect(s['5h'].used).toBeCloseTo(2.05)
    expect(s['5h'].remaining).toBeCloseTo(172.95)
    expect(s['7d'].limit).toBe(1070)
    expect(s['7d'].used).toBeCloseTo(233.21)
    expect(s['7d'].remaining).toBeCloseTo(836.79)
    expect(s['7d'].unknown).toBe(0)
  })

  it('leaves out disabled users and expired plans', () => {
    const s = usersQuotaSummary([
      user('off', [plan('高级', win(125, 0), win(750, 0))], { enabled: false }),
      user('mixed', [
        plan('旧', win(125, 0), win(800, 790), { expired: true }),
        plan('新', win(25, 1), win(160, 10)),
      ]),
    ])
    expect(s.users).toBe(1)
    expect(s.plans).toBe(1)
    expect(s['5h'].limit).toBe(25)
    expect(s['7d'].limit).toBe(160)
  })

  it('counts plans without a known cap separately instead of adding $0', () => {
    const s = usersQuotaSummary([
      user('auto', [
        plan(
          '自动',
          win(0, 0, { mode: 'auto', state: 'pending' }),
          win(null, 0, { mode: 'auto', state: 'fresh' })
        ),
        plan('固定', win(25, 0), win(160, 0)),
      ]),
    ])
    expect(s.plans).toBe(2)
    expect(s['5h']).toMatchObject({ limit: 25, plans: 1, unknown: 1 })
    expect(s['7d']).toMatchObject({ limit: 160, plans: 1, unknown: 1 })
  })

  it('never lets one overrun plan eat into the others’ remaining', () => {
    const s = usersQuotaSummary([
      user('x', [plan('A', win(25, 0), win(160, 170))]),
      user('y', [plan('B', win(25, 0), win(160, 60))]),
    ])
    expect(s['7d'].used).toBe(230)
    expect(s['7d'].remaining).toBe(100)
  })

  it('handles an empty or missing list', () => {
    expect(usersQuotaSummary(undefined)['5h'].limit).toBe(0)
    expect(usersQuotaSummary([]).users).toBe(0)
  })
})

describe('usdTotal', () => {
  it('uses thousands separators and two decimals', () => {
    expect(usdTotal(5780)).toBe('US$5,780.00')
    expect(usdTotal(4029.705)).toBe('US$4,029.71')
    expect(usdTotal(0)).toBe('US$0.00')
    expect(usdTotal(Number.NaN)).toBe('US$0.00')
  })
})

describe('UsersQuotaSummary', () => {
  it('shows the 5H and 7D totals with used / remaining', () => {
    const html = renderToStaticMarkup(
      <UsersQuotaSummary
        users={[
          user('a', [plan('高级', win(125, 2.2), win(750, 473.17))]),
          user('b', [plan('高级', win(125, 0), win(750, 669.62))]),
        ]}
      />
    )
    expect(html).toContain('所有用户 5H 所需额度')
    expect(html).toContain('所有用户 7D 所需额度')
    expect(html).toContain('US$250.00')
    expect(html).toContain('US$1,500.00')
    expect(html).toContain('已用 US$1,142.79')
    expect(html).toContain('还剩 US$357.21')
    expect(html).toContain('2 位用户')
    expect(html).not.toContain('未计入')
  })

  it('says how many plans were left out when a cap is unknown', () => {
    const html = renderToStaticMarkup(
      <UsersQuotaSummary
        users={[
          user('a', [
            plan(
              '自动',
              win(0, 0, { mode: 'auto', state: 'pending' }),
              win(160, 0)
            ),
          ]),
        ]}
      />
    )
    expect(html).toContain('1 个套餐总额未定未计入')
    expect(html).toContain('暂不计入')
  })
})
