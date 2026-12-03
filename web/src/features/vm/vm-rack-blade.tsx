import {
  memo,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import { Download, LifeBuoy, Link2, RefreshCw } from 'lucide-react'
import { fmtAgo, fmtNum, fmtUsd } from '@/lib/format'
import { tierVisual } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import { isAgentCliVm, platformLabel } from '@/lib/vm-kind'
import {
  claudeTier,
  credentialStatus,
  poolStatus,
  restrictionCopy,
  seatTitle,
  vmFailedAt,
} from '@/lib/vm-status'
import { vmTotalCost, vmTotalTokens } from '@/lib/vm-usage'
import { StatusMark } from '@/components/status-mark'
import { ProxyChip } from '@/features/proxies/proxy-chip'
import {
  SchedulableSwitch,
  vmSchedulableProps,
} from '@/features/vm/schedulable-switch'
import {
  VmCostLedger,
  VmQuotaActions,
  VmUsageWindows,
} from '@/features/vm/usage-windows'
import { VmAccountIdentity } from '@/features/vm/vm-account-identity'
import { VmActionMenu } from '@/features/vm/vm-action-menu'
import { useVmActions } from '@/features/vm/vm-actions-context'
import { useVmPerms } from '@/features/vm/vm-perms'
import {
  bladeState,
  zoneOf,
  type BladeState,
} from '@/features/vm/vm-rack-model'

export type RackSize = 's' | 'm' | 'l'

const TIER_VARS: Record<string, CSSProperties> = {
  pro: {
    '--tc': 'var(--tier-pro-solid)',
    '--tf': 'var(--tier-pro-fg)',
  } as CSSProperties,
  max: {
    '--tc': 'var(--tier-max-solid)',
    '--tf': 'var(--tier-max-fg)',
  } as CSSProperties,
  codex: {
    '--tc': 'var(--tier-codex-solid)',
    '--tf': 'var(--tier-codex-fg)',
  } as CSSProperties,
}

const CREDENTIAL_DEATH =
  /^(oauth_|no_credential$|credential_|organization_disabled$)/

export function tierStyle(vm: Vm): CSSProperties | undefined {
  return TIER_VARS[tierVisual(vm).key]
}

export function TierBadge({ vm, className }: { vm: Vm; className?: string }) {
  const skin = tierVisual(vm)
  if (skin.key === 'none') return null
  return (
    <span
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10px] leading-none font-bold tracking-[0.04em] whitespace-nowrap uppercase',
        skin.badge,
        className
      )}
    >
      {claudeTier(vm).label}
    </span>
  )
}

export const BLADE_STATE_CLASS: Record<BladeState, string> = {
  live: 'bg-muted/50',
  unprobed: 'bg-muted/50',
  dead: 'bg-[color:color-mix(in_oklab,var(--status-bad-bg)_35%,var(--card))]',
  vacant: 'bg-transparent shadow-[inset_0_0_0_1px_var(--border)]',
}

export function useOpenOnKey(vm: Vm) {
  const actions = useVmActions()
  return {
    onClick: () => actions.openDetail(vm),
    onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) return
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      actions.openDetail(vm)
    },
  }
}

export function BladeControls({
  vm,
  className,
}: {
  vm: Vm
  className?: string
}) {
  return (
    <div
      className={cn('ms-auto flex items-center gap-0.5', className)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <SchedulableSwitch {...vmSchedulableProps(vm)} />
      <VmActionMenu vm={vm} />
    </div>
  )
}

export function VmSeats({
  vm,
  compact = false,
}: {
  vm: Vm
  compact?: boolean
}) {
  if (vm.seats_max == null) return null
  const used = Number(vm.seats_used) || 0
  const max = Number(vm.seats_max) || 0
  const grace = Math.min(used, Number(vm.seats_grace) || 0)
  const queued = Number(vm.queue_depth) || 0
  const share = (n: number) => (max > 0 ? Math.min(100, (n / max) * 100) : 0)
  const active = share(used - grace)
  return (
    <span
      className='inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap'
      title={seatTitle(vm)}
    >
      <span
        aria-hidden='true'
        className={cn(
          'relative h-1.5 shrink-0 overflow-hidden rounded-full track-recessed',
          compact ? 'w-7' : 'w-12'
        )}
      >
        <i
          className='absolute inset-y-0 left-0 bg-primary motion-safe:transition-[width] motion-safe:duration-300'
          style={{ width: `${active}%` }}
        />
        <i
          className='absolute inset-y-0 bg-primary/35'
          style={{ left: `${active}%`, width: `${share(grace)}%` }}
        />
      </span>
      <span className='tabular-nums'>
        <b
          className={cn(
            'font-semibold',
            max > 0 && used >= max
              ? 'text-[color:var(--status-caution)]'
              : 'text-foreground'
          )}
        >
          {used}
        </b>
        /{max}
      </span>
      {queued ? (
        <span className='font-medium text-[color:var(--status-warn)] tabular-nums'>
          {compact ? `+${queued}` : `排队 ${queued}`}
        </span>
      ) : null}
    </span>
  )
}

function Callout({
  tone,
  title,
  children,
  action,
}: {
  tone: 'bad' | 'caution' | 'none'
  title: ReactNode
  children?: ReactNode
  action: ReactNode
}) {
  return (
    <div
      className={cn(
        'grid min-w-0 content-center gap-1.5 rounded-lg px-3.5 py-3 text-[12.5px]',
        tone === 'bad' &&
          'bg-[color:var(--status-bad-bg)] text-[color:var(--status-bad)]',
        tone === 'caution' &&
          'bg-[color:var(--status-caution-bg)] text-[color:var(--status-caution)]',
        tone === 'none' &&
          'border border-dashed border-border text-muted-foreground'
      )}
    >
      <b className='font-semibold'>{title}</b>
      {children}
      <div
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.stopPropagation()}
      >
        {action}
      </div>
    </div>
  )
}

function CalloutAction({
  icon,
  children,
  onClick,
}: {
  icon: ReactNode
  children: ReactNode
  onClick: () => void
}) {
  return (
    <button
      type='button'
      onClick={onClick}
      className='inline-flex h-[26px] items-center gap-1.5 rounded-md border border-current px-2.5 text-xs transition-colors hover:bg-[color:color-mix(in_oklch,currentColor_12%,transparent)] [&_svg]:size-3'
    >
      {icon}
      {children}
    </button>
  )
}

function lifeLine(vm: Vm, accounts?: UsageAccountRow[]) {
  const cost = vmTotalCost(vm, accounts)
  const tokens = vmTotalTokens(vm, accounts)
  if (!cost && !tokens) return null
  return (
    <span className='font-mono text-[11.5px] text-muted-foreground tabular-nums'>
      总计 {fmtUsd(cost, 2)} · {fmtNum(tokens)} tok
    </span>
  )
}

export function BladeCallout({
  vm,
  accounts,
  state,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  state: BladeState
}) {
  const actions = useVmActions()
  const perms = useVmPerms()
  const canCred = perms.credential
  if (state === 'dead') {
    const failed = vmFailedAt(vm)
    const ago = failed ? fmtAgo(new Date(failed).toISOString()) : ''
    const fixByService =
      vm.schedule_state === 'unschedulable' &&
      !CREDENTIAL_DEATH.test(String(vm.unschedulable_reason || ''))
    const detail = vm.unschedulable_detail || {}
    const note = String(
      vm.refresh_error || detail.message || detail.raw || ''
    ).trim()
    return (
      <Callout
        tone='bad'
        title={`${credentialStatus(vm).text || '无效凭证'}${ago ? ` · ${ago}` : ''}`}
        action={
          fixByService ? (
            perms.power ? (
              <CalloutAction
                icon={<LifeBuoy />}
                onClick={() => actions.openRecovery(vm)}
              >
                恢复服务
              </CalloutAction>
            ) : null
          ) : canCred ? (
            <CalloutAction
              icon={<Link2 />}
              onClick={() => actions.openReauth(vm)}
            >
              重新授权
            </CalloutAction>
          ) : null
        }
      >
        {note ? (
          <span className='truncate font-mono text-[11.5px] opacity-90'>
            {note}
          </span>
        ) : null}
        {lifeLine(vm, accounts)}
      </Callout>
    )
  }
  if (state === 'vacant') {
    return (
      <Callout
        tone='none'
        title='未绑定账号'
        action={
          canCred ? (
            <CalloutAction
              icon={<Download />}
              onClick={() => actions.openReauth(vm)}
            >
              绑定凭证
            </CalloutAction>
          ) : null
        }
      >
        <span>绑定后进入探测，再按结果入池。</span>
      </Callout>
    )
  }
  if (isAgentCliVm(vm)) {
    // Codex / Antigravity：没有 Claude 式的额度探测，登录即入池
    return (
      <Callout tone='none' title={`${platformLabel(vm)} 已登录`} action={null}>
        <span>
          {vm.agent === 'codex'
            ? '7 天额度在每次请求后从 Codex 的回答里更新。'
            : '额度按模型组计，每 5 分钟自动读一次，也可在详情页点「主动查询」。'}
        </span>
      </Callout>
    )
  }
  return (
    <Callout
      tone='caution'
      title='额度未探测'
      action={
        canCred ? (
          <CalloutAction
            icon={<RefreshCw />}
            onClick={() => actions.refreshToken(vm)}
          >
            刷新并探测
          </CalloutAction>
        ) : null
      }
    >
      <span>未探测的槽不计入可用余量。</span>
      {lifeLine(vm, accounts)}
    </Callout>
  )
}

function BladeUsage({
  vm,
  accounts,
  now,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  now: number
}) {
  // 窄卡：额度在上、成本账在下；够宽（≥26rem）才左右并排，成本账不挤压额度条。
  return (
    <div className='@container min-w-0'>
      <div className='grid min-w-0 content-start gap-x-4 gap-y-2 @min-[26rem]:grid-cols-[minmax(0,1fr)_auto]'>
        <VmUsageWindows vm={vm} now={now} quiet />
        <VmCostLedger
          vm={vm}
          accounts={accounts}
          className='border-t border-[color:var(--hairline)] pt-2 @min-[26rem]:border-s @min-[26rem]:border-t-0 @min-[26rem]:ps-4 @min-[26rem]:pt-0'
        />
      </div>
    </div>
  )
}

export const VmBlade = memo(function VmBlade({
  vm,
  accounts,
  size,
  now,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  size: Exclude<RackSize, 's'>
  now: number
}) {
  const open = useOpenOnKey(vm)
  const state = bladeState(vm)
  const large = size === 'l'
  const restricted = zoneOf(vm) === 'restricted'
  return (
    <article
      role='button'
      tabIndex={0}
      aria-label={`查看 ${vm.id} 详情`}
      style={tierStyle(vm)}
      className={cn(
        'relative grid min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)] grid-rows-[auto_auto_1fr_auto] rounded-[10px] shadow-[inset_0_0_0_1px_var(--hairline)] transition-[background-color,box-shadow] duration-150 ease-out hover:bg-muted hover:shadow-[inset_0_0_0_1px_var(--border)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
        "before:absolute before:top-3 before:left-0 before:h-[18px] before:w-[3px] before:rounded-r-[2px] before:bg-[color:var(--tc,transparent)] before:content-['']",
        large
          ? 'gap-2.5 px-3 ps-3.5 pt-3 pb-2'
          : 'gap-2 px-2.5 ps-3 pt-2.5 pb-1.5',
        BLADE_STATE_CLASS[state],
        zoneOf(vm) === 'off' && 'opacity-80'
      )}
      {...open}
    >
      <div className='grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1'>
        <div className='col-span-2 min-w-0'>
          <VmAccountIdentity vm={vm} />
        </div>
        {restricted && state !== 'dead' ? (
          <StatusMark
            variant='pill'
            className='col-span-2 justify-self-start'
            tone={{
              ...poolStatus(vm),
              label: restrictionCopy(vm) || poolStatus(vm).text,
            }}
          />
        ) : null}
      </div>
      <ProxyChip vm={vm} className='min-w-0 justify-self-start' />
      {state === 'live' ? (
        <BladeUsage vm={vm} accounts={accounts} now={now} />
      ) : state === 'unprobed' ? (
        <div className='grid min-w-0 content-start gap-1.5'>
          <BladeCallout vm={vm} accounts={accounts} state={state} />
        </div>
      ) : (
        <BladeCallout vm={vm} accounts={accounts} state={state} />
      )}
      {/* 查询 / 重置一行，席位与开关一行：三个按钮挤在席位和开关之间会折成两行。 */}
      <div className='hairline-t grid min-w-0 gap-0.5 pt-1 text-[11.5px] text-muted-foreground'>
        {state === 'live' ? (
          <div
            className='-ms-1.5 min-w-0'
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => e.stopPropagation()}
          >
            <VmQuotaActions vm={vm} now={now} />
          </div>
        ) : null}
        <div className='flex min-h-8 min-w-0 items-center gap-2'>
          <VmSeats vm={vm} />
          <BladeControls vm={vm} />
        </div>
      </div>
    </article>
  )
})
