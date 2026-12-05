import type { MyPlan } from '@/types/plans'
import { describe, expect, it } from 'vitest'
import {
  isKeyPlanChecked,
  keyPlanOptions,
  keyPlansLabel,
  toggleKeyPlan,
  visibleKeyPlanOptions,
} from './key-plans'

const window = {
  mode: 'fixed' as const,
  used_ratio: 0,
  remaining: 1,
  reset_at: null,
}
const my = (id: string, name: string, over: Partial<MyPlan> = {}): MyPlan => {
  const [planId, slot] = id.split('#')
  return {
    id,
    plan_id: planId,
    slot: slot ? Number(slot) : 1,
    name,
    base_name: name.replace(/ · 第 \d+ 份$/, ''),
    windows: { '5h': window, '7d': window, fable: window },
    ...over,
  }
}

describe('key plan options: every copy is its own choice', () => {
  const options = keyPlanOptions([
    my('p', '高级版'),
    my('p#2', '高级版 · 第 2 份'),
    my('q', '标准版'),
  ])

  it('lists each copy the tenant holds, copy 1 written as「id#1」', () => {
    expect(options.map((o) => [o.id, o.name])).toEqual([
      ['p#1', '高级版'],
      ['p#2', '高级版 · 第 2 份'],
      ['q#1', '标准版'],
    ])
  })

  it('a copy is checked when bound on its own or through the whole plan', () => {
    expect(isKeyPlanChecked(['p#2'], options[0])).toBe(false)
    expect(isKeyPlanChecked(['p#2'], options[1])).toBe(true)
    expect(isKeyPlanChecked(['p'], options[0])).toBe(true)
    expect(isKeyPlanChecked(['p'], options[1])).toBe(true)
    expect(isKeyPlanChecked(['p'], options[2])).toBe(false)
  })

  it('checking adds the copy; unchecking a copy of an old whole-plan binding keeps the other copies in place', () => {
    expect(toggleKeyPlan([], options, options[1], true)).toEqual(['p#2'])
    expect(toggleKeyPlan(['q#1'], options, options[0], true)).toEqual([
      'q#1',
      'p#1',
    ])
    expect(toggleKeyPlan(['p'], options, options[1], true)).toEqual(['p'])
    expect(toggleKeyPlan(['p#1', 'p#2'], options, options[0], false)).toEqual([
      'p#2',
    ])
    expect(toggleKeyPlan(['q#1', 'p'], options, options[0], false)).toEqual([
      'q#1',
      'p#2',
    ])
    // Single-copy plan bound the old way: unchecking it leaves nothing of it.
    expect(toggleKeyPlan(['q', 'p#2'], options, options[2], false)).toEqual([
      'p#2',
    ])
  })

  it('hides expired copies unless the key still uses them', () => {
    const withExpired = keyPlanOptions([
      my('p', '高级版', { expired: true }),
      my('p#2', '高级版 · 第 2 份'),
    ])
    expect(visibleKeyPlanOptions([], withExpired).map((o) => o.id)).toEqual([
      'p#2',
    ])
    expect(
      visibleKeyPlanOptions(['p#1'], withExpired).map((o) => o.id)
    ).toEqual(['p#1', 'p#2'])
  })

  it('labels the key row by copy, an old whole-plan binding by plan name', () => {
    expect(keyPlansLabel(['p#2', 'q#1'], options)).toBe(
      '高级版 · 第 2 份、标准版'
    )
    expect(keyPlansLabel(['p'], options)).toBe('高级版（全部 2 份）')
    expect(keyPlansLabel(['q'], options)).toBe('标准版')
    expect(keyPlansLabel(['p#3', 'gone'], options)).toBe('已移除的套餐')
  })
})
