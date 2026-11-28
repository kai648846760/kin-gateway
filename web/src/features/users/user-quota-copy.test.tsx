import type { Plan } from '@/types/plans'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

let RoleFields: typeof import('./index').RoleFields

beforeAll(async () => {
  vi.stubGlobal('localStorage', { getItem: () => '', setItem: () => {} })
  ;({ RoleFields } = await import('./index'))
}, 20_000)
afterAll(() => vi.unstubAllGlobals())

describe('user plan assignment wording', () => {
  it('lists plans for multi-select and explains the queued gate', () => {
    const html = renderToStaticMarkup(
      <RoleFields
        role='user'
        enabled
        setEnabled={() => {}}
        planIds={['p1']}
        setPlanIds={() => {}}
        plans={[{ id: 'p1', name: '基础版' } as Plan]}
        concurrency='0'
        setConcurrency={() => {}}
        concurrencyInvalid={false}
        setRole={() => {}}
      />
    )
    expect(html).toContain('aria-describedby="user-plan-help"')
    expect(html).toContain('排队')
    expect(html).toContain('Fable')
    expect(html).toContain('套餐在「套餐」页维护')
    expect(html).toContain('0 为不限')
    expect(html).not.toContain('自建 VM 配额')
  })
})
