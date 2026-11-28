import { memo } from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import { fmtNum, fmtUsd } from '@/lib/format'
import { resetCountdown } from '@/lib/quota-time'
import { cn } from '@/lib/utils'
import { vmCostLedger } from '@/lib/vm-usage'
import { RISK_SOLID, riskFg, riskLevel } from '@/features/vm/usage-meter'
import { VmAccountIdentity } from '@/features/vm/vm-account-identity'
import {
  BLADE_STATE_CLASS,
  BladeControls,
  tierStyle,
  useOpenOnKey,
  VmSeats,
} from '@/features/vm/vm-rack-blade'
import {
  bladeState,
  vmWindows,
  zoneOf,
  type WindowReadout,
} from '@/features/vm/vm-rack-model'

const BATTERY_TEXT =
  'absolute inset-0 flex items-center justify-center font-mono text-[10px] leading-none font-semibold tabular-nums'

/**
 * 电量条：横向填色 = 已用比例，数字在条内。填色部分的数字用深色（clip-path 只露出
 * 填色范围），浅色底上用前景色，两边都看得清。重置倒计时在悬停提示里。
 */
function MiniBattery({ w, now }: { w: WindowReadout; now: number }) {
  const reset = w.reset ? resetCountdown(w.reset, now) : null
  const tip = [
    `${w.label} ${w.pct == null ? w.note || '未探测' : `已用 ${Math.round(w.pct)}%`}`,
    reset && `${reset} 后重置`,
  ]
    .filter(Boolean)
    .join(' · ')
  const pct = w.pct == null ? null : Math.max(0, Math.min(100, w.pct))
  const text = pct == null ? '—' : `${Math.round(pct)}%`
  return (
    <span className='flex min-w-0 items-center gap-1.5' title={tip}>
      <span className='w-8 shrink-0 text-[9.5px] text-[color:var(--text-tertiary)]'>
        {w.label}
      </span>
      <span className='relative flex min-w-0 flex-1 items-center pe-[3px]'>
        <span className='relative block h-[15px] w-full overflow-hidden rounded-[4px] bg-[color:var(--track)]'>
          {pct == null ? (
            <span
              className={cn(
                BATTERY_TEXT,
                'bg-[repeating-linear-gradient(135deg,var(--muted)_0_3px,transparent_3px_6px)] text-[color:var(--text-tertiary)]'
              )}
            >
              {text}
            </span>
          ) : (
            <>
              <span
                className={cn(
                  BATTERY_TEXT,
                  riskLevel(pct) === 'ok' ? 'text-foreground/85' : riskFg(pct)
                )}
              >
                {text}
              </span>
              <span
                aria-hidden
                className={cn(BATTERY_TEXT, 'text-[oklch(0.2_0_0)]')}
                style={{
                  backgroundColor: RISK_SOLID[riskLevel(pct)],
                  clipPath: `inset(0 ${100 - pct}% 0 0)`,
                }}
              >
                {text}
              </span>
            </>
          )}
        </span>
        {/* 电池正极 */}
        <i
          aria-hidden
          className='absolute end-0 top-1/2 h-[7px] w-[2.5px] -translate-y-1/2 rounded-e-[1px] bg-[color:var(--track)]'
        />
      </span>
    </span>
  )
}

const NOTE: Record<string, string> = {
  dead: '无效凭证',
  vacant: '未绑定账号',
  unprobed: '额度未探测',
}

/** 小档单元：一屏看全队。重置在电量条悬停提示里，5H / 7D / 总计成本在总计的提示里。 */
export const VmUnit = memo(function VmUnit({
  vm,
  accounts,
  now,
}: {
  vm: Vm
  accounts?: UsageAccountRow[]
  now: number
}) {
  const open = useOpenOnKey(vm)
  const state = bladeState(vm)
  const windows = vmWindows(vm)
  const ledger = vmCostLedger(vm, accounts)
  const total = ledger[ledger.length - 1]
  const stateNote = NOTE[state]
  return (
    <article
      role='button'
      tabIndex={0}
      aria-label={`查看 ${vm.id} 详情`}
      style={tierStyle(vm)}
      className={cn(
        'relative grid min-h-[136px] min-w-0 cursor-pointer grid-cols-[minmax(0,1fr)_auto] grid-rows-[auto_auto_1fr_auto] gap-x-2 gap-y-1 rounded-[9px] px-2.5 ps-3 pt-2 pb-1.5 shadow-[inset_0_0_0_1px_var(--hairline)] transition-colors duration-150 ease-out hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
        "before:absolute before:top-2.5 before:left-0 before:h-3.5 before:w-0.5 before:rounded-r-[2px] before:bg-[color:var(--tc,transparent)] before:content-['']",
        BLADE_STATE_CLASS[state],
        zoneOf(vm) === 'off' && 'opacity-80'
      )}
      {...open}
    >
      <div className='col-span-2 min-w-0'>
        <VmAccountIdentity vm={vm} compact />
      </div>
      {state === 'live' && windows.length > 0 ? (
        <span className='grid min-w-0 content-center gap-1 self-center'>
          {windows.map((w) => (
            <MiniBattery key={w.key} w={w} now={now} />
          ))}
        </span>
      ) : (
        <span
          className={cn(
            'self-center truncate text-[11px] text-muted-foreground',
            state === 'dead' && 'text-[color:var(--status-bad)]',
            state === 'unprobed' && 'text-[color:var(--status-caution)]'
          )}
          title={stateNote}
        >
          {stateNote}
        </span>
      )}
      {total.cost || total.tokens ? (
        <span
          className='grid gap-px self-center border-l border-[color:color-mix(in_oklch,var(--tc,var(--border))_55%,transparent)] ps-2 text-right'
          title={ledger
            .map(
              (r) => `${r.label} ${fmtUsd(r.cost, 2)} · ${fmtNum(r.tokens)} tok`
            )
            .join('\n')}
        >
          <b className='text-[13px] font-[640] tracking-[-0.015em] text-[color:var(--tf,var(--foreground))] tabular-nums'>
            {fmtUsd(total.cost, 0)}
          </b>
          <span className='font-mono text-[10.5px] text-muted-foreground tabular-nums'>
            {fmtNum(total.tokens)}
          </span>
        </span>
      ) : null}
      <div className='hairline-t col-span-2 mt-0.5 flex items-center gap-1 pt-1 text-[10.5px] text-muted-foreground'>
        <VmSeats vm={vm} compact />
        <BladeControls vm={vm} />
      </div>
    </article>
  )
})
