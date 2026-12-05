import type { Plan } from '@/types/plans'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { PlanMultiPicker } from './plan-picker'

const plan = (id: string, name: string): Plan => ({
  id,
  name,
  notes: '',
  mode_5h: 'fixed',
  limit_5h: 10,
  account_id_5h: '',
  mode_7d: 'fixed',
  limit_7d: 100,
  account_id_7d: '',
})

describe('plan picker with copies', () => {
  const plans = [plan('p', '高级版'), plan('q', '标准版')]
  const future = new Date(Date.now() + 20 * 864e5).toISOString()

  it('shows each copy with its own expiry, 对齐上一份 only from the 2nd copy, and the total above', () => {
    const html = renderToStaticMarkup(
      <PlanMultiPicker
        plans={plans}
        value={['p', 'p#2']}
        onChange={() => {}}
        expires={{ p: future, 'p#2': null }}
        onExpiresChange={() => {}}
      />
    )
    expect(html).toContain('第 2 份')
    expect(html).toContain('aria-label="高级版 · 第 2 份 到期日"')
    expect(html.match(/对齐上一份/g)).toHaveLength(1)
    expect(html.match(/再加一份/g)).toHaveLength(1)
    expect(html).toContain('合计 2 份')
    expect(html).toContain('5H US$20.00')
    expect(html).toContain('7D US$200.00')
    // Two copies: each can be removed on its own.
    expect(html).toContain('aria-label="移除 高级版 · 第 2 份"')
    expect(html).toContain('aria-label="移除 高级版"')
    expect(html.indexOf('合计')).toBeLessThan(html.indexOf('高级版'))
  })

  it('a single copy has no remove button and no total when nothing is picked', () => {
    const one = renderToStaticMarkup(
      <PlanMultiPicker
        plans={plans}
        value={['q']}
        onChange={() => {}}
        expires={{ q: future }}
        onExpiresChange={() => {}}
      />
    )
    expect(one).not.toContain('移除')
    expect(one).not.toContain('对齐上一份')
    expect(one).toContain('合计 1 份')
    const none = renderToStaticMarkup(
      <PlanMultiPicker
        plans={plans}
        value={[]}
        onChange={() => {}}
        expires={{}}
        onExpiresChange={() => {}}
      />
    )
    expect(none).not.toContain('合计')
    expect(none).not.toContain('再加一份')
    expect(none).toContain('全不勾 = 不限额')
  })
})
