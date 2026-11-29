import type { Vm } from '@/types/panel-vm'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import OpenAI from '@lobehub/icons/es/OpenAI/components/Mono'
import AntigravityColor from '@lobehub/icons/es/Antigravity/components/Color'
import { credentialRegistrationOf } from '@/lib/cred-type'
import { tierVisual } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import {
  clipLabel,
  formatSlotEmail,
  slotRawEmail,
  vmKindOf,
} from '@/lib/vm-kind'
import { claudeTier } from '@/lib/vm-status'
import { ActiveVmBadge } from '@/features/vm/active-vm-badge'
import { cliModeShort } from '@/features/wrap/cli-mode'
import { CliModeTag } from '@/features/wrap/cli-mode-tag'

export function PlatformMark({ vm }: { vm: Vm }) {
  const kind = vmKindOf(vm)
  const Icon =
    kind === 'codex' ? OpenAI : kind === 'agy' ? AntigravityColor : ClaudeColor
  const label =
    kind === 'codex' ? 'openai' : kind === 'agy' ? 'google antigravity' : 'anthropic'
  return (
    <span
      className='inline-flex size-3.5 shrink-0 items-center justify-center'
      role='img'
      aria-label={label}
      title={label}
    >
      <Icon className='size-3.5' aria-hidden />
    </span>
  )
}

/**
 * 卡片抬头：名称 + 等级徽标一行；邮箱单独一行（长了截断，悬停看全）；
 * 运行时 · 凭证 · 节点 一行灰字。所有槽都是 Claude Code CLI 驱动，不再单独挂标签。
 */
export function VmAccountIdentity({
  vm,
  compact = false,
}: {
  vm: Vm
  compact?: boolean
}) {
  const email = slotRawEmail(vm)
  const registration = credentialRegistrationOf(vm)
  const node = vm.node_name || vm.node_id || 'local'
  const tier = claudeTier(vm)
  const meta = [
    vm.runtime_type === 'kvm' ? 'kvm' : 'vm',
    registration === 'none' ? '无凭证' : registration,
    node,
  ].join(' · ')
  return (
    <div className='grid min-w-0 gap-0.5'>
      <div className='flex min-w-0 items-center gap-1.5 text-[11px]'>
        <PlatformMark vm={vm} />
        <span
          className='shrink-0 font-mono font-semibold'
          title={vm.name ? `${vm.name} · ${vm.id}` : vm.id}
        >
          {clipLabel(vm.name || vm.id, 16)}
        </span>
        <ActiveVmBadge vm={vm} />
        {/* 窄卡放不下时套餐徽标先截断，槽位号和 TUI / CLI 始终完整。 */}
        <span className='ms-auto flex min-w-0 items-center justify-end gap-1'>
          {compact ? null : (
            <CliModeTag mode={vm.resolved_cli_mode} inherited={!vm.cli_mode} />
          )}
          {tier.label && tier.label !== '—' ? (
            <span
              className={cn(
                'min-w-0 truncate rounded px-1.5 text-[10px] leading-[1.6] font-semibold whitespace-nowrap',
                tierVisual(vm).badge
              )}
              title={tier.text || undefined}
            >
              {tier.label}
            </span>
          ) : null}
        </span>
      </div>
      <div
        className={cn(
          'min-w-0 truncate leading-tight font-semibold',
          compact ? 'text-[11.5px]' : 'text-xs'
        )}
        title={email || undefined}
      >
        {email ? formatSlotEmail(email) : '未绑定邮箱'}
      </div>
      <div
        className='flex min-w-0 items-center gap-1 text-[11px] text-muted-foreground'
        title={`推理驱动：Claude Code CLI${vm.resolved_cli_mode ? ` · ${cliModeShort(vm.resolved_cli_mode)}` : ''} · ${meta}`}
      >
        <span className='min-w-0 truncate'>{meta}</span>
        {/* 小卡第一行放不下槽位号 + 活跃 + 驱动 + 套餐，驱动标签放到这一行。 */}
        {compact ? (
          <CliModeTag
            mode={vm.resolved_cli_mode}
            inherited={!vm.cli_mode}
            className='ms-auto'
          />
        ) : null}
      </div>
    </div>
  )
}
