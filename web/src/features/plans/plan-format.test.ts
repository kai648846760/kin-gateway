import type { MyPlanWindow, PlanWindowStatus } from '@/types/plans'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PLAN_WEIGHTS,
  equivalentSpend,
  fableWeight,
  fableWeightText,
  isDefaultWeight,
  pct,
  planWeights,
  weightRuleText,
  weightText,
  weightValue,
  remainingPctText,
  usd,
  usedRatio,
  windowCellParts,
  windowNote,
  windowState,
  windowSummary,
} from './plan-format'

describe('plan-format', () => {
  it('formats currency and percent', () => {
    expect(usd(25)).toBe('US$25.00')
    expect(usd(0.0001)).toBe('US$0.0001')
    expect(pct(0.42)).toBe('42%')
    expect(pct(null)).toBe('--')
  })

  it('tenant windows are percentages only', () => {
    const ok: MyPlanWindow = {
      mode: 'auto',
      state: 'ok',
      used_ratio: 0.23,
      remaining: 0.77,
      reset_at: null,
    }
    expect(usedRatio(ok)).toBeCloseTo(0.23)
    expect(remainingPctText(ok)).toBe('剩 77%')
    // 全新窗口:已用 0%、剩余 100%
    const fresh: MyPlanWindow = {
      mode: 'auto',
      state: 'fresh',
      used_ratio: 0,
      remaining: null,
      reset_at: null,
    }
    expect(remainingPctText(fresh)).toBe('剩 100%')
    // 校准中 / 未配置 / 不可用 都不给数字
    expect(
      remainingPctText({
        ...ok,
        state: 'pending',
        used_ratio: null,
        remaining: 0,
      })
    ).toBe('额度校准中')
    expect(windowNote({ ...ok, mode: 'off', state: 'unset' })).toBe('未配置')
    expect(windowNote({ ...ok, state: 'fable_disabled' })).toBe('暂不可用')
    // 旧响应(无 state / used_ratio)按 remaining 推
    expect(
      remainingPctText({
        mode: 'fixed',
        used_ratio: null,
        remaining: 0.4,
        reset_at: null,
      })
    ).toBe('剩 40%')
  })

  it('summarizes fixed and auto windows for admins', () => {
    const fixed = {
      mode: 'fixed',
      state: 'ok',
      used: 3,
      limit: 25,
      remaining: 0.88,
      reset_at: null,
      label: '',
    } satisfies PlanWindowStatus
    expect(windowSummary(fixed)).toBe('固定 US$25.00')
    const auto = {
      mode: 'auto',
      state: 'ok',
      used: 3.2,
      limit: 90.91,
      remaining: 0.96,
      sampled: true,
      utilization: 0.44,
      reset_at: null,
      label: 'owner@example.com',
      calibration: {
        basis_util: 0.1,
        basis_usd: 10,
        updated_at: '2026-11-27T00:00:00Z',
      },
    } satisfies PlanWindowStatus
    expect(windowSummary(auto)).toBe(
      '对齐 owner@example.com · 推算总额 US$90.91(依据:累计 +10% 期间网关花 US$10.00) · 账号已用 44%'
    )
    const pending = {
      mode: 'auto',
      state: 'pending',
      used: 0,
      limit: 0,
      remaining: 0,
      utilization: 0.38,
      reset_at: null,
      label: 'owner@example.com',
    } satisfies PlanWindowStatus
    expect(windowSummary(pending)).toBe(
      '对齐 owner@example.com · 总额校准中,暂按无额度 · 账号已用 38%'
    )
    const fresh = {
      ...pending,
      state: 'fresh',
      limit: null,
      remaining: null,
      utilization: 0,
    } satisfies PlanWindowStatus
    expect(windowSummary(fresh)).toBe(
      '对齐 owner@example.com · 账号窗口未开始使用,按满额放行'
    )
    expect(windowSummary({ ...auto, state: 'missing' })).toBe(
      '对齐账号已失效(按无额度)'
    )
  })

  it('splits admin cells into total / account line / basis', () => {
    const auto = {
      mode: 'auto',
      state: 'ok',
      used: 0,
      limit: 6.83,
      remaining: 1,
      utilization: 0.38,
      reset_at: null,
      label: 'owner@example.com',
      calibration: { basis_util: 0.38, basis_usd: 2.66, updated_at: '' },
    } satisfies PlanWindowStatus
    expect(windowCellParts(auto)).toEqual({
      main: 'US$6.83',
      sub: '对齐 owner@example.com · 账号已用 38%',
      hint: '依据:累计 +38% 期间网关花 US$2.66',
    })
    const prov = {
      ...auto,
      limit: 2.38,
      calibration: {
        quality: 'provisional' as const,
        basis_util: 0.02,
        basis_usd: 0.07,
        updated_at: '',
      },
    }
    expect(windowCellParts(prov).main).toBe('US$2.38(初步)')
    expect(windowCellParts(prov).hint).toBe(
      '初步推算:累计 +2% 期间网关花 US$0.07,用量再涨会更准'
    )
    expect(windowCellParts({ ...auto, state: 'pending' }).main).toBe('校准中')
    expect(windowCellParts({ ...auto, state: 'fresh' }).main).toBe('满额放行')
    expect(windowCellParts({ ...auto, mode: 'off', state: 'unset' })).toEqual({
      main: '未配置',
      muted: true,
    })
    // Fable 固定 0 = 套餐不含 Fable:展示「--」
    const none = { ...auto, mode: 'fixed' as const, state: 'none' as const }
    expect(windowCellParts(none).main).toBe('--')
    expect(windowCellParts(none).muted).toBe(true)
    expect(remainingPctText(none)).toBe('--')
    expect(windowSummary(none)).toContain('不含 Fable')
    expect(windowState({ ...none, state: undefined, none: true })).toBe('none')
    expect(
      windowCellParts({
        mode: 'fixed',
        state: 'ok',
        used: 0,
        limit: 25,
        remaining: 1,
        reset_at: null,
        label: '',
      }).main
    ).toBe('US$25.00')
  })

  it('shows plan-type alignment with member count and pooled basis', () => {
    const st = {
      mode: 'auto' as const,
      state: 'ok' as const,
      used: 10,
      limit: 120,
      remaining: 0.9,
      reset_at: null,
      label: 'Team 高级',
      align_type: 'team_premium',
      members: 6,
      utilization: 0.3,
      calibration: {
        quality: 'solid' as const,
        basis_util: 0.41,
        basis_usd: 52.1,
        series: 7,
        accounts: 3,
        updated_at: '',
      },
    }
    const parts = windowCellParts(st)
    expect(parts.main).toBe('US$120.00')
    expect(parts.sub).toBe('对齐 Team 高级(6 个号) · 平均已用 30%')
    expect(parts.hint).toBe('依据:3 个号 · 7 个窗口,累计 +41% 期间网关花 US$52.10')
    expect(windowCellParts({ ...st, state: 'missing' }).sub).toBe(
      'Team 高级 账号已经没有了'
    )
  })
})

describe('fable 7d weight', () => {
  it('defaults to 3 for plans saved before the setting existed', () => {
    expect(fableWeight({})).toBe(3)
    expect(fableWeight(null)).toBe(3)
    expect(fableWeight({ fable_7d_weight: 2 })).toBe(2)
    expect(fableWeight({ fable_7d_weight: 0 })).toBe(0)
  })
  it('says how Fable spend counts toward the 7-day quota', () => {
    expect(fableWeightText(3)).toBe('按 Fable 花费的 3 倍扣 7 天')
    expect(fableWeightText(1.5)).toBe('按 Fable 花费的 1.5 倍扣 7 天')
    expect(fableWeightText(0)).toBe('不扣 7 天')
  })
})

describe('model weights', () => {
  it('defaults match the backend: Opus 1 / Sonnet 2 / Haiku 40 / Fable 3 / other 1', () => {
    expect(DEFAULT_PLAN_WEIGHTS).toEqual({
      opus: 1,
      sonnet: 2,
      haiku: 40,
      fable: 3,
      other: 1,
    })
    expect(planWeights(null)).toEqual(DEFAULT_PLAN_WEIGHTS)
  })
  it('reads the plan table; an old response with only fable_7d_weight keeps its Fable value', () => {
    expect(
      planWeights({
        model_weights: { opus: 0.5, sonnet: 1.5, haiku: 20, fable: 2, other: 1 },
        fable_7d_weight: 2,
      })
    ).toEqual({ opus: 0.5, sonnet: 1.5, haiku: 20, fable: 2, other: 1 })
    expect(planWeights({ fable_7d_weight: 2 })).toEqual({
      ...DEFAULT_PLAN_WEIGHTS,
      fable: 2,
    })
    expect(fableWeight({ model_weights: { fable: 4 }, fable_7d_weight: 2 })).toBe(4)
    // Bad cells fall back to the default, never to 0.
    expect(
      planWeights({ model_weights: { haiku: 101, sonnet: -1 } as never })
    ).toEqual(DEFAULT_PLAN_WEIGHTS)
  })
  it('accepts 0–100 with two decimals, rejects blanks and junk', () => {
    expect(weightValue('40')).toBe(40)
    expect(weightValue('12.345')).toBe(12.35)
    expect(weightValue('0')).toBe(0)
    expect(weightValue('')).toBeNull()
    expect(weightValue(' ')).toBeNull()
    expect(weightValue('abc')).toBeNull()
    expect(weightValue('100.5')).toBeNull()
    expect(weightValue(true)).toBeNull()
    expect(weightText(1.5)).toBe('1.5')
    expect(weightText(40)).toBe('40')
    expect(isDefaultWeight('haiku', 40)).toBe(true)
    expect(isDefaultWeight('haiku', 20)).toBe(false)
  })
  it('turns a window budget into list-price spend per model', () => {
    expect(equivalentSpend(100, 40)).toBe(2.5)
    expect(equivalentSpend(100, 2)).toBe(50)
    expect(equivalentSpend(100, 0)).toBeNull()
  })
  it('says which quotas each family uses', () => {
    expect(weightRuleText('haiku', 40)).toBe('扣 5 小时、7 天各 × 40')
    expect(weightRuleText('opus', 0)).toBe('不扣额度')
    expect(weightRuleText('fable', 3)).toBe(
      '扣 Fable 额度(原价)+ 7 天 × 3,不扣 5 小时'
    )
    expect(weightRuleText('fable', 0)).toBe(
      '扣 Fable 额度(原价),不扣 7 天,不扣 5 小时'
    )
  })
})
