import type { Vm } from '@/types/panel-vm'
import ClaudeColor from '@lobehub/icons/es/Claude/components/Color'
import OpenAI from '@lobehub/icons/es/OpenAI/components/Mono'
import { credentialRegistrationOf } from '@/lib/cred-type'
import { tierVisual } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import {
  clipLabel,
  formatSlotEmail,
  isCodexVm,
  slotRawEmail,
} from '@/lib/vm-kind'
import { claudeTier } from '@/lib/vm-status'
import { ActiveVmBadge } from '@/features/vm/active-vm-badge'

export function PlatformMark({ vm }: { vm: Vm }) {
  const gpt = isCodexVm(vm)
  const Icon = gpt ? OpenAI : ClaudeColor
  const label = gpt ? 'openai' : 'anthropic'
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

export function VmAccountIdentity({ vm }: { vm: Vm }) {
  const email = slotRawEmail(vm)
  const registration = credentialRegistrationOf(vm)
  const node = vm.node_name || vm.node_id || 'local'
  return (
    <div className='min-w-0 space-y-0.5'>
      <div className='flex min-w-0 items-center gap-1.5 text-[11px]'>
        <PlatformMark vm={vm} />
        <span
          className='truncate font-mono font-medium'
          title={vm.name ? `${vm.name} · ${vm.id}` : vm.id}
        >
          {clipLabel(vm.name || vm.id, 16)}
        </span>
      </div>
      <div className='flex min-w-0 items-center gap-1.5'>
        <div
          className='min-w-0 break-all text-xs font-semibold leading-tight'
          title={email || undefined}
        >
          {email ? formatSlotEmail(email) : '未绑定邮箱'}
        </div>
        <ActiveVmBadge vm={vm} />
      </div>
      <div className='flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] text-muted-foreground'>
        <span
          className={cn('rounded px-1 font-semibold', tierVisual(vm).badge)}
          title={claudeTier(vm).text || undefined}
        >
          {claudeTier(vm).label}
        </span>
        <span aria-hidden='true'>|</span>
        <span>
          {vm.runtime_type === 'kvm' ? 'kvm' : 'vm'}
        </span>
        <span aria-hidden='true'>|</span>
        <span>{registration === 'none' ? '无凭证' : registration}</span>
      </div>
      <div className='flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground'>
        <span
          className={cn(
            'shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none font-semibold',
            'bg-zinc-200 text-zinc-700 dark:bg-zinc-300/20 dark:text-zinc-300'
          )}
          title='推理驱动：claude code cli'
        >
          cc cli
        </span>
        <span className='truncate' title={node}>
          {node}
        </span>
      </div>
    </div>
  )
}
