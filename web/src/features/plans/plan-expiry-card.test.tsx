import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { MeResponse } from '@/types/panel-auth'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { PlanExpiryBadge, PlanExpiryLine } from './plan-expiry-card'

const state = { me: null as MeResponse | null }

vi.mock('@/stores/auth-store', () => ({
  useAuthStore: (selector: (s: { me: MeResponse | null }) => unknown) =>
    selector(state),
}))

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>()
  return {
    ...actual,
    useQuery: () => ({ data: state.me, isLoading: false, isError: false }),
  }
})

function render(node: React.ReactNode) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>{node}</QueryClientProvider>
  )
}

function tenant(planExpiry: MeResponse['plan_expiry']): MeResponse {
  return { user: 'tenant', role: 'user', plan_expiry: planExpiry }
}

const plan = (name: string, day: string | null, days: number | null) => ({
  id: name,
  name,
  expires_at: day ? `${day}T15:59:59.000Z` : null,
  expired: false,
  days_left: days,
})

describe('tenant plan expiry', () => {
  it('each plan card shows its own expiry date, not one shared summary', () => {
    const html = render(
      <div>
        <PlanExpiryLine
          expiresAt={plan('标准', '2026-12-06', 5).expires_at}
          expired={false}
          daysLeft={5}
        />
        <PlanExpiryLine
          expiresAt={plan('高级', '2027-01-20', 50).expires_at}
          expired={false}
          daysLeft={50}
        />
      </div>
    )
    expect(html).toContain('2026-12-06 到期 · 还剩 5 天')
    expect(html).toContain('2027-01-20 到期 · 还剩 50 天')
    expect(html).not.toContain('$')
  })

  it('a permanent plan shows no expiry line at all', () => {
    expect(
      render(
        <PlanExpiryLine expiresAt={null} expired={false} daysLeft={null} />
      )
    ).toBe('')
  })

  it('the badge names how many plans there are and the soonest date', () => {
    state.me = tenant({
      items: [plan('标准', '2026-12-06', 5), plan('高级', '2027-01-20', 50)],
      expired: false,
      next_expiry: plan('标准', '2026-12-06', 5),
    })
    const html = render(<PlanExpiryBadge />)
    expect(html).toContain('2 个套餐')
    expect(html).toContain('剩 5 天')
    expect(html).toContain('2026-12-06')
    // 两个套餐的到期日都在悬停提示里
    expect(html).toContain('高级')
    expect(html).toContain('2027-01-20')
  })

  it('badge says the plan is gone once every plan expired', () => {
    state.me = tenant({
      items: [{ ...plan('标准', '2026-11-30', 0), expired: true }],
      expired: true,
      next_expiry: null,
    })
    expect(render(<PlanExpiryBadge />)).toContain('套餐已过期')
  })

  it('permanent plans and admins show nothing alarming', () => {
    state.me = tenant({
      items: [plan('标准', null, null)],
      expired: false,
      next_expiry: null,
    })
    expect(render(<PlanExpiryBadge />)).toContain('套餐永久有效')
    state.me = { user: 'boss', role: 'admin', plan_expiry: null }
    expect(render(<PlanExpiryBadge />)).toBe('')
  })
})
