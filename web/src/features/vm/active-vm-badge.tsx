import type { Vm } from '@/types/panel-vm'
import { cn } from '@/lib/utils'
import { isActiveVmPointer } from '@/features/vm/active-vm'

/** 活跃槽（`vms/active.json`）标记：调度时排在所有优先级之前。 */
export function ActiveVmBadge({
  vm,
  className,
}: {
  vm: Vm | undefined
  className?: string
}) {
  if (!isActiveVmPointer(vm)) return null
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] leading-none font-semibold tracking-[0.02em] uppercase',
        'bg-[color:var(--tier-pro-bg)] text-[color:var(--tier-pro-solid)]',
        className
      )}
      title='已设为活跃：新会话最先用这个账号；满了或受限后再按分配策略（临近重置优先等）'
    >
      活跃
    </span>
  )
}
