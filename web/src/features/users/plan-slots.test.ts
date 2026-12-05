import type { Plan } from '@/types/plans'
import { describe, expect, it } from 'vitest'
import {
  bindingKey,
  nextSlot,
  parseBinding,
  previousSlotKey,
  selectedPlanTotals,
  slotLabel,
  slotsOf,
} from './plan-slots'

const plan = (id: string, over: Partial<Plan> = {}): Plan => ({
  id,
  name: id,
  notes: '',
  mode_5h: 'fixed',
  limit_5h: 10,
  account_id_5h: '',
  mode_7d: 'fixed',
  limit_7d: 100,
  account_id_7d: '',
  ...over,
})

describe('plan slots', () => {
  it('copy 1 is the plan id, copy n is「plan id#n」', () => {
    expect(bindingKey('p', 1)).toBe('p')
    expect(bindingKey('p', 2)).toBe('p#2')
    expect(parseBinding('p#3')).toEqual({ planId: 'p', slot: 3 })
    expect(parseBinding('p')).toEqual({ planId: 'p', slot: 1 })
    expect(slotLabel(1)).toBe('')
    expect(slotLabel(2)).toBe('第 2 份')
  })

  it('adds the next free copy and finds the copy before it', () => {
    const value = ['p', 'q', 'p#3']
    expect(slotsOf(value, 'p').map((b) => b.slot)).toEqual([1, 3])
    expect(nextSlot(value, 'p')).toBe(2)
    expect(nextSlot(['p#2'], 'p')).toBe(1)
    expect(previousSlotKey(value, 'p#3')).toBe('p')
    expect(previousSlotKey(value, 'p')).toBeNull()
    const full = Array.from({ length: 10 }, (_, i) => bindingKey('p', i + 1))
    expect(nextSlot(full, 'p')).toBeNull()
  })

  it('totals add every running copy; expired copies and uncalibrated caps are left out', () => {
    const now = Date.parse('2026-12-05T00:00:00Z')
    const plans = [
      plan('p'),
      plan('auto', {
        mode_5h: 'auto',
        mode_7d: 'auto',
        windows: {
          '5h': {
            mode: 'auto',
            used: null,
            limit: 0,
            remaining: 0,
            limit_usd: 0,
            reset_at: null,
            label: '',
          },
          '7d': {
            mode: 'auto',
            used: null,
            limit: 40,
            remaining: 1,
            limit_usd: 40,
            reset_at: null,
            label: '',
          },
          fable: {
            mode: 'off',
            used: null,
            limit: null,
            remaining: null,
            reset_at: null,
            label: '',
          },
        },
      }),
    ]
    const t = selectedPlanTotals(
      ['p', 'p#2', 'auto', 'p#3'],
      plans,
      { 'p#3': '2026-12-01T00:00:00Z' },
      now
    )
    expect(t.count).toBe(3)
    expect(t.expired).toBe(1)
    expect(t['5h']).toEqual({ limit: 20, unknown: 1 })
    expect(t['7d']).toEqual({ limit: 240, unknown: 0 })
  })
})
