import { describe, expect, it } from 'vitest'
import {
  addMonths,
  defaultPlanExpiry,
  planDaysLeft,
  planExpiryDate,
  planExpiryLabel,
} from './plan-expiry'

// 2026-11-28 22:30 北京时间(= 18:30 +04,浏览器在别的时区也一样)
const NOW = Date.parse('2026-11-28T14:30:00Z')

describe('plan expiry in Beijing calendar days', () => {
  it('one month from today ends at 23:59:59 Beijing on the same day next month', () => {
    expect(defaultPlanExpiry(new Date(NOW))).toBe('2026-12-28T15:59:59.000Z')
    expect(planExpiryDate('2026-12-28T15:59:59.000Z')).toBe('2026-12-28')
  })

  it('clamps month-end overflow', () => {
    expect(addMonths(new Date('2026-01-31T04:00:00Z'), 1).toISOString()).toBe(
      '2026-02-28T15:59:59.000Z'
    )
  })

  it('counts days as calendar-date difference; the last day reads 今天到期', () => {
    expect(planDaysLeft('2026-12-28T15:59:59.000Z', NOW)).toBe(30)
    expect(planExpiryLabel('2026-12-28T15:59:59.000Z', NOW)).toBe(
      '剩 30 天 · 2026-12-28 到期'
    )
    expect(planExpiryLabel('2026-11-28T15:59:59.000Z', NOW)).toBe(
      '今天到期(2026-11-28)'
    )
    expect(planExpiryLabel('2026-11-27T15:59:59.000Z', NOW)).toBe(
      '已过期(2026-11-27)'
    )
    expect(planExpiryLabel(null, NOW)).toBe('永久')
  })

  it('shows the Beijing date of an expiry picked in another timezone', () => {
    // 在 +04 时区选的「12/28 结束」= 12/29 03:59 北京时间
    expect(planExpiryDate('2026-12-28T19:59:59.000Z')).toBe('2026-12-29')
  })
})
