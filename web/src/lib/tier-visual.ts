import type { Vm } from '@/types/panel-vm'
import { isCodexVm } from '@/lib/vm-kind'
import { claudeSeatShort, claudeTier } from '@/lib/vm-status'

export type TierKey =
  'free' | 'pro' | 'max' | 'team' | 'enterprise' | 'codex' | 'none' | 'unknown'

/**
 * 账号等级的视觉皮肤。等级轴与健康状态轴正交：
 * 状态用形状 + 状态色（`StatusMark`），等级用色相——实心徽标、表格行首 2px、
 * 机架刀片左沿色标。等级是分类，状态才是运营信号，所以不再整卡染色。
 *
 * `none`（无凭证）不着色。Codex / GPT 槽用绿相，不走 Claude Pro/Max。
 */
export type TierVisual = {
  key: TierKey
  label: string
  /** 表格行左侧 2px 色条 + 行 hover 底色。 */
  row: string
  /** 等级 badge：实心高饱身份色。淡底淡字在一屏十几张卡里认不出来。 */
  badge: string
}

const NEUTRAL: TierVisual = {
  key: 'none',
  label: '—',
  row: '',
  badge: 'bg-muted text-muted-foreground',
}

const SKIN: Record<
  'pro' | 'max' | 'team' | 'premium' | 'enterprise' | 'codex',
  TierVisual
> = {
  pro: {
    key: 'pro',
    label: 'Pro',
    row: 'border-l-2 border-l-[color:var(--tier-pro-border)] hover:bg-[color:var(--tier-pro-surface-hover)]',
    badge:
      'bg-[color:var(--tier-pro-solid)] text-[color:var(--tier-pro-solid-fg)]',
  },
  max: {
    key: 'max',
    label: 'Max',
    row: 'border-l-2 border-l-[color:var(--tier-max-border)] hover:bg-[color:var(--tier-max-surface-hover)]',
    badge:
      'bg-[color:var(--tier-max-solid)] text-[color:var(--tier-max-solid-fg)]',
  },
  team: {
    key: 'team',
    label: 'Team',
    row: 'border-l-2 border-l-[color:var(--tier-team-border)] hover:bg-[color:var(--tier-team-surface-hover)]',
    badge:
      'bg-[color:var(--tier-team-solid)] text-[color:var(--tier-team-solid-fg)]',
  },
  // Team 高级席位：同属 team 等级，换琥珀金色相，一眼和 Team 标准分开。
  premium: {
    key: 'team',
    label: 'Team 高级',
    row: 'border-l-2 border-l-[color:var(--tier-premium-border)] hover:bg-[color:var(--tier-premium-surface-hover)]',
    badge:
      'bg-[color:var(--tier-premium-solid)] text-[color:var(--tier-premium-solid-fg)]',
  },
  enterprise: {
    key: 'enterprise',
    label: 'Enterprise',
    row: 'border-l-2 border-l-[color:var(--tier-enterprise-border)] hover:bg-[color:var(--tier-enterprise-surface-hover)]',
    badge:
      'bg-[color:var(--tier-enterprise-solid)] text-[color:var(--tier-enterprise-solid-fg)]',
  },
  codex: {
    key: 'codex',
    label: 'GPT',
    row: 'border-l-2 border-l-[color:var(--tier-codex-border)] hover:bg-[color:var(--tier-codex-surface-hover)]',
    badge:
      'bg-[color:var(--tier-codex-solid)] text-[color:var(--tier-codex-solid-fg)]',
  },
}

/** 套餐类型(team_premium / max_5x …)的徽标颜色,和虚拟机页的账号徽标一致。 */
export function planTypeBadge(type: string): string {
  if (type === 'team_premium') return SKIN.premium.badge
  if (type === 'team_standard' || type === 'team') return SKIN.team.badge
  if (type === 'enterprise') return SKIN.enterprise.badge
  if (type.startsWith('max')) return SKIN.max.badge
  if (type === 'pro') return SKIN.pro.badge
  return NEUTRAL.badge
}

export function tierVisual(vm: Vm | undefined): TierVisual {
  if (isCodexVm(vm)) return SKIN.codex
  const { key, label } = claudeTier(vm)
  if (key === 'team' && claudeSeatShort(vm?.seat_tier) === '高级')
    return { ...SKIN.premium, label: label || SKIN.premium.label }
  if (key === 'pro' || key === 'max' || key === 'team' || key === 'enterprise')
    return { ...SKIN[key], label: label || SKIN[key].label }
  if (key === 'free' || key === 'unknown')
    return { ...NEUTRAL, key, label: label || '未识别' }
  return NEUTRAL
}
