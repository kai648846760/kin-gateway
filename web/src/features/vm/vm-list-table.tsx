import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react'
import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import {
  ArrowDown,
  ArrowUp,
  Ban,
  ChevronDown,
  ChevronRight,
  Eye,
  Layers,
  CircleCheck,
  CircleOff,
  ExternalLink,
  TriangleAlert,
  Zap,
} from 'lucide-react'
import { credentialRegistrationOf } from '@/lib/cred-type'
import { fmtNum, fmtUsd } from '@/lib/format'
import { fmtResetClock, resetCountdown } from '@/lib/quota-time'
import { tierVisual } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import {
  fmtHealthPct,
  HEALTH_FG,
  healthSummary,
  healthTone,
  SLOT_BG,
  type SlotState,
} from '@/lib/vm-health'
import {
  clipLabel,
  formatSlotEmail,
  hasFiveHourWindow,
  isAgyVm,
  slotRawEmail,
} from '@/lib/vm-kind'
import {
  claudeTier,
  poolStatus,
  scheduleStateLabel,
  seatTitle,
  type ScheduleStateLabel,
  vmRequestingCount,
} from '@/lib/vm-status'
import { vmCostLedger, vmTodayStats, vmWeekOutcome } from '@/lib/vm-usage'
import { useNow } from '@/hooks/use-now'
import { Button } from '@/components/ui/button'
import { ProxyChip } from '@/features/proxies/proxy-chip'
import {
  SchedulableSwitch,
  vmSchedulableProps,
} from '@/features/vm/schedulable-switch'
import { riskFg, RISK_SOLID, riskLevel } from '@/features/vm/usage-meter'
import { PlatformMark } from '@/features/vm/vm-account-identity'
import { VmActionMenu } from '@/features/vm/vm-action-menu'
import { useVmActions } from '@/features/vm/vm-actions-context'
import {
  emptyZoneCounts,
  vmWindows,
  type WindowKey,
  type WindowReadout,
  ZONES,
  zoneOf,
  type VmZone,
} from '@/features/vm/vm-rack-model'
import { VmRowDetail } from '@/features/vm/vm-row-detail'
import { schedulingPriorityTextClass } from '@/features/vm/vm-type-visual'
import { windowTiming } from '@/features/vm/window-timing'
import { slotDriverOf } from '@/features/wrap/cli-mode'
import { CliModeTag } from '@/features/wrap/cli-mode-tag'

/** 行内点到这些元素时不切换展开。 */
const ROW_INTERACTIVE =
  'button, a, input, select, textarea, label, [role="switch"], [role="menuitem"], [data-row-stop]'

/**
 * 网格列宽由 `COLS[i].w` 拼出来（槽位列 + 数据列 + 操作列），列数永远与单元格一致。
 * 槽位名和打开按钮横向滚动时固定在左边。
 */
const OPEN_W = 34
const SLOT_W = 268
const ACTIONS_W = 64

function gridOf(cols: Col[]): { style: CSSProperties; minWidth: number } {
  return {
    style: {
      gridTemplateColumns: [
        `${OPEN_W}px`,
        `minmax(${SLOT_W}px,1.5fr)`,
        ...cols.map((c) => c.w),
        `${ACTIONS_W}px`,
      ].join(' '),
    },
    minWidth: OPEN_W + SLOT_W + ACTIONS_W + cols.reduce((n, c) => n + c.min, 0),
  }
}

/** 悬停才出现的次要信息。 */
const SEC =
  'group-data-[pin=true]/tbl:opacity-100 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100 group-aria-expanded:opacity-100 motion-reduce:transition-none'

const NUM = 'justify-end font-mono tabular-nums'
const TERT = 'text-[color:var(--text-tertiary)]'

const STATE_STYLE: Record<
  ScheduleStateLabel,
  { cls: string; icon: typeof CircleCheck }
> = {
  开: { cls: 'text-muted-foreground font-medium', icon: CircleCheck },
  受限: { cls: 'text-[color:var(--status-warn)]', icon: TriangleAlert },
  关: { cls: TERT, icon: CircleOff },
  不可调度: { cls: 'text-[color:var(--status-bad)]', icon: Ban },
}

const STATE_ICON_FG: Partial<Record<ScheduleStateLabel, string>> = {
  开: 'text-[color:var(--status-ok)]',
}

function SchedCell({ vm }: { vm: Vm }) {
  const level = Number(vm.schedule_level)
  const levelOk = Number.isInteger(level) && level >= 1 && level <= 10
  const manual = vm.schedule_level_mode === 'manual'
  const label = scheduleStateLabel(vm)
  const tone = poolStatus(vm)
  const breaker = label === '受限' && tone.key === 'circuit'
  const style = STATE_STYLE[label]
  const Icon = breaker ? Zap : style.icon
  const reason =
    label === '受限' || label === '不可调度'
      ? vm.restriction_text || vm.unschedulable_text || tone.text
      : label === '关'
        ? '手动关闭'
        : null
  const reasonTitle = reason ?? undefined
  return (
    <>
      <SchedulableSwitch {...vmSchedulableProps(vm)} />
      {/* 原因放在状态下面一行：放在优先级后面时，这一列太窄，只剩「7..」。 */}
      <span className='grid w-[72px] shrink-0 gap-px'>
        <span
          className={cn(
            'inline-flex items-center gap-1 font-semibold',
            breaker ? 'text-[color:var(--status-caution)]' : style.cls
          )}
        >
          <Icon
            className={cn('size-3 shrink-0', STATE_ICON_FG[label])}
            aria-hidden
          />
          {label}
        </span>
        {reason ? (
          <span
            className={cn(
              'truncate text-[10.5px] leading-tight font-normal',
              label === '关'
                ? TERT
                : breaker
                  ? 'text-[color:var(--status-caution)]'
                  : style.cls
            )}
            title={reasonTitle}
          >
            {reason}
          </span>
        ) : null}
      </span>
      {vm.schedule_active ? (
        <span
          className='w-[42px] shrink-0 rounded-[3px] bg-primary px-1 text-center text-[11px] leading-[1.5] font-bold text-primary-foreground'
          title={`已设为活跃：新会话最先用这个账号；满了或受限后再按分配策略。原优先级 P${levelOk ? level : '—'}`}
        >
          活跃
        </span>
      ) : (
        <span
          className={cn(
            'w-[42px] shrink-0 rounded-[3px] px-1 text-center text-[11px] leading-[1.5] font-bold tabular-nums',
            levelOk
              ? cn(
                  schedulingPriorityTextClass(level),
                  manual ? 'shadow-[inset_0_0_0_1px_currentColor]' : 'bg-muted'
                )
              : TERT
          )}
          title={
            levelOk
              ? `${manual ? '手动指定' : '自动分配'}的优先级，数字越大越优先`
              : '没有调度优先级'
          }
        >
          P{levelOk ? level : '—'}
          {levelOk && manual ? (
            <small className='ml-0.5 font-sans font-semibold'>手</small>
          ) : null}
        </span>
      )}
    </>
  )
}

/** 颜色 + 高度双重编码（越高越糟），不只靠颜色。 */
const SLOT_HEIGHT: Record<SlotState, string> = {
  ok: '55%',
  slow: '78%',
  down: '100%',
  none: '2px',
}

function HealthCell({ vm }: { vm: Vm }) {
  const h = healthSummary(vm.health_24h)
  return (
    <>
      <span
        role='img'
        aria-label='近 24 小时 48 格请求健康时间线'
        className='inline-grid h-4 shrink-0 auto-cols-[2px] grid-flow-col items-end gap-0 min-[1800px]:gap-px'
      >
        {h.slots.map((s, i) => (
          <i
            key={i}
            className='block'
            style={{ height: SLOT_HEIGHT[s], backgroundColor: SLOT_BG[s] }}
          />
        ))}
      </span>
      {h.req ? (
        <>
          <b
            className={cn(
              'font-mono font-bold tabular-nums',
              HEALTH_FG[h.tone]
            )}
            title='近 24h 成功请求 ÷ 总请求'
          >
            {fmtHealthPct(h.pct)}
          </b>
          <span
            className={cn(
              'hidden font-mono text-muted-foreground tabular-nums min-[1800px]:inline',
              SEC
            )}
            title={`成功 ${fmtNum(h.ok)} / 总数 ${fmtNum(h.req)}`}
          >
            {`${h.ok}/${h.req}`}
          </span>
        </>
      ) : (
        <span className={cn('truncate', TERT)} title='近 24 小时没有请求'>
          无请求
        </span>
      )}
    </>
  )
}

function QuotaCell({
  vm,
  w,
  now,
}: {
  vm: Vm
  w: WindowReadout | undefined
  now: number
}) {
  if (!w) return <span className={TERT}>不适用</span>
  if (w.note)
    return (
      <span className='truncate text-[color:var(--status-warn)]' title={w.note}>
        {w.note}
      </span>
    )
  if (w.pct == null)
    return (
      <div className='grid w-full grid-cols-[auto_1fr] gap-y-1 font-mono'>
        <span className={TERT}>—</span>
        <span className={cn('text-right text-[11px]', TERT)}>未探测</span>
        <span
          className='col-span-2 h-1 rounded-full bg-[repeating-linear-gradient(135deg,var(--muted)_0_3px,transparent_3px_6px)]'
          aria-hidden
        />
      </div>
    )
  const t = windowTiming(w, now)
  const full = w.pct >= 100
  const hot = w.pct >= 90
  const left = vm.has_token ? resetCountdown(w.reset, now) : null
  // 满了只写倒计时（红字已表示「到时恢复」），否则 100% + 「2d5h44m恢复」挤出 100px 的列。
  const eta = full ? left || '已满' : left || '未开窗'
  const etaTitle = full && left ? `${left}后恢复` : undefined
  return (
    <div
      className='grid w-full grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-1.5 gap-y-1 font-mono tabular-nums'
      title={`${w.label} 用量 ${w.pct.toFixed(0)}%${
        t.elapsedPct != null
          ? ` · 时间已过 ${t.elapsedPct.toFixed(0)}% · ${fmtResetClock(w.reset)} 重置`
          : ''
      }`}
    >
      <span
        className={cn(
          w.pct >= 70 ? riskFg(w.pct) : 'text-foreground',
          hot ? 'font-extrabold' : 'font-medium'
        )}
      >
        {w.pct.toFixed(0)}%
      </span>
      <span
        title={etaTitle}
        className={cn(
          'truncate text-right text-[11px] whitespace-nowrap',
          full
            ? 'font-semibold text-[color:var(--status-bad)]'
            : cn('text-muted-foreground', !hot && SEC)
        )}
      >
        {eta}
      </span>
      <span className='relative col-span-2 h-1 rounded-full bg-muted'>
        <i
          className='absolute inset-y-0 left-0 rounded-full'
          style={{
            width: `${Math.min(100, w.pct)}%`,
            backgroundColor: RISK_SOLID[riskLevel(w.pct)],
          }}
        />
        {/* 时间进度只放 title 提示，不在轨道上画刻线——
            进度条内任何竖线（无论形态/透明度）都会被读成「用量游标」，
            降透明刻线两轮实测仍稳定被误读。 */}
      </span>
    </div>
  )
}

/** 一行需要的数字，排序与渲染共用。 */
type RowData = {
  vm: Vm
  health: number | null
  hOk: number
  hReq: number
  win: Partial<Record<WindowKey, WindowReadout>>
  today: number
  seatsUsed: number
  seatsMax: number | null
  queue: number
  inflight: number
  spend: number
  tokens: number
  perReq: number | null
  total: number
}

/**
 * Antigravity 的 7D 列：按模型组计的每周额度里用得最多的那一组（组名在悬停提示里）；
 * 还没读到额度时是「未探测」，只有非每周的组时为空（不适用）。
 */
function agyWeekReadout(windows: WindowReadout[]): WindowReadout | undefined {
  if (windows.length === 1 && windows[0].key === 'agy') return windows[0]
  let top: WindowReadout | undefined
  for (const w of windows) {
    if (w.windowMinutes !== 10080) continue
    if (!top || (w.pct ?? -1) > (top.pct ?? -1)) top = w
  }
  return top
}

function rowData(vm: Vm, accounts?: UsageAccountRow[]): RowData {
  const [, d7, total] = vmCostLedger(vm, accounts)
  const week = vmWeekOutcome(vm, accounts)
  const win: RowData['win'] = {}
  const windows = vmWindows(vm)
  for (const w of windows) win[w.key] = w
  if (isAgyVm(vm)) win['7d'] = agyWeekReadout(windows)
  const h = healthSummary(vm.health_24h)
  return {
    vm,
    health: h.pct,
    hOk: h.ok,
    hReq: h.req,
    win,
    today: vmTodayStats(vm, accounts).req,
    seatsUsed: Number(vm.seats_used) || 0,
    seatsMax: vm.seats_max == null ? null : Number(vm.seats_max),
    queue: Number(vm.queue_depth) || 0,
    inflight: vmRequestingCount(vm),
    spend: d7.cost,
    tokens: d7.tokens,
    perReq: week.req > 0 && d7.cost ? d7.cost / week.req : null,
    total: total.cost,
  }
}

type SortKey =
  | 'health'
  | '5h'
  | '7d'
  | 'fable'
  | 'today'
  | 'seats'
  | 'queue'
  | 'inflight'
  | 'spend'
  | 'tokens'
  | 'perReq'
  | 'total'

const SORT_VALUE: Record<SortKey, (r: RowData) => number | null> = {
  health: (r) => r.health,
  '5h': (r) => r.win['5h']?.pct ?? null,
  '7d': (r) => r.win['7d']?.pct ?? null,
  fable: (r) => r.win.fable?.pct ?? null,
  today: (r) => r.today,
  seats: (r) => (r.seatsMax ? r.seatsUsed / r.seatsMax : null),
  queue: (r) => r.queue,
  inflight: (r) => r.inflight,
  spend: (r) => r.spend,
  tokens: (r) => r.tokens,
  perReq: (r) => r.perReq,
  total: (r) => r.total,
}

/** 健康默认升序（差的在前），其余默认降序。 */
const ASC_FIRST: ReadonlySet<SortKey> = new Set(['health'])

type Col = {
  label: string
  /** grid 轨道（px 或 minmax）。 */
  w: string
  /** 轨道最小宽度，用来算表格最小宽度。 */
  min: number
  /** 只在有账号用得上时显示：Fable 周额度；5H 只有 Claude 账号有。 */
  optional?: 'fable' | '5h'
  title?: string
  sort?: SortKey
  num?: boolean
  dim?: boolean
  cell: (r: RowData, now: number) => ReactNode
}

const COLS: Col[] = [
  {
    label: '调度 · 优先级',
    w: 'minmax(196px,1fr)',
    min: 196,
    cell: (r) => <SchedCell vm={r.vm} />,
  },
  {
    label: '健康 · 24h',
    w: 'minmax(168px,0.8fr)',
    min: 168,
    sort: 'health',
    cell: (r) => <HealthCell vm={r.vm} />,
  },
  {
    label: '5H',
    w: 'minmax(100px,0.55fr)',
    min: 100,
    optional: '5h',
    title: 'Claude 账号的 5 小时额度；Codex、Antigravity 没有 5 小时窗口',
    sort: '5h',
    cell: (r, now) =>
      hasFiveHourWindow(r.vm) ? (
        <QuotaCell vm={r.vm} w={r.win['5h']} now={now} />
      ) : null,
  },
  {
    label: '7D',
    w: 'minmax(100px,0.55fr)',
    min: 100,
    title: '7 天额度；Antigravity 按模型组计，这里是用得最多的那一组',
    sort: '7d',
    cell: (r, now) => <QuotaCell vm={r.vm} w={r.win['7d']} now={now} />,
  },
  {
    label: 'FABLE',
    w: 'minmax(100px,0.55fr)',
    min: 100,
    optional: 'fable',
    title: 'Team 高级席位的 Fable 7 天额度；其他账号不适用',
    sort: 'fable',
    cell: (r, now) =>
      r.win.fable ? (
        <QuotaCell vm={r.vm} w={r.win.fable} now={now} />
      ) : (
        <span className={TERT}>—</span>
      ),
  },
  {
    label: '今日请求数',
    w: '82px',
    min: 82,
    sort: 'today',
    num: true,
    cell: (r) => (r.today ? fmtNum(r.today) : <span className={TERT}>0</span>),
  },
  {
    label: '席位',
    w: '58px',
    min: 58,
    sort: 'seats',
    num: true,
    cell: (r) =>
      r.seatsMax == null ? (
        <span className={TERT}>—</span>
      ) : (
        <span
          className={cn(
            r.seatsUsed >= r.seatsMax &&
              r.seatsMax > 0 &&
              'font-semibold text-[color:var(--status-warn)]'
          )}
          title={seatTitle(r.vm)}
        >
          {r.seatsUsed}/{r.seatsMax}
        </span>
      ),
  },
  {
    label: '排队',
    w: '50px',
    min: 50,
    sort: 'queue',
    num: true,
    cell: (r) =>
      r.queue ? (
        <b className='text-[color:var(--status-warn)]'>{r.queue}</b>
      ) : (
        <span className={TERT}>0</span>
      ),
  },
  {
    label: '请求中',
    w: '58px',
    min: 58,
    sort: 'inflight',
    num: true,
    cell: (r) => (r.inflight ? r.inflight : <span className={TERT}>0</span>),
  },
  {
    label: '7 天窗口花费',
    w: '98px',
    min: 98,
    sort: 'spend',
    num: true,
    cell: (r) =>
      r.spend ? <b>{fmtUsd(r.spend, 2)}</b> : <span className={TERT}>—</span>,
  },
  {
    label: 'Token',
    w: '78px',
    min: 78,
    sort: 'tokens',
    num: true,
    dim: true,
    cell: (r) => (r.tokens ? fmtNum(r.tokens) : '—'),
  },
  {
    label: '$/请求',
    w: '70px',
    min: 70,
    sort: 'perReq',
    num: true,
    dim: true,
    cell: (r) => (r.perReq == null ? '—' : `$${r.perReq.toFixed(3)}`),
  },
  {
    label: '总费用',
    w: '70px',
    min: 70,
    sort: 'total',
    num: true,
    dim: true,
    cell: (r) => (r.total ? fmtUsd(r.total, 0) : '—'),
  },
]

/** 槽位列两行：名称 + 等级；邮箱 · 节点 · 代理。长邮箱截断，悬停看全。 */
function ProdCell({ vm }: { vm: Vm }) {
  const tier = claudeTier(vm)
  const plan = tier.label
  const registration = credentialRegistrationOf(vm)
  const node = vm.node_name || vm.node_id || 'local'
  const email = slotRawEmail(vm)
  const driver = slotDriverOf(vm)
  return (
    <div className='grid min-w-0 flex-1 gap-0.5'>
      <div className='flex min-w-0 items-center gap-1.5'>
        <PlatformMark vm={vm} />
        <span
          className='shrink-0 font-mono font-semibold'
          title={vm.name ? `${vm.name} · ${vm.id}` : vm.id}
        >
          {clipLabel(vm.name || vm.id, 16)}
        </span>
        {plan && plan !== '—' ? (
          <span
            className={cn(
              'shrink-0 rounded-[3px] px-1 text-[10px] leading-[1.5] font-semibold whitespace-nowrap',
              tierVisual(vm).badge
            )}
            title={tier.text || undefined}
          >
            {plan}
          </span>
        ) : null}
        <CliModeTag mode={driver.mode} inherited={driver.inherited} />
        <span
          className={cn(
            'ms-auto min-w-0 truncate text-[11px] text-muted-foreground',
            SEC
          )}
          title={`${vm.runtime_type === 'kvm' ? 'kvm' : 'vm'} · ${registration === 'none' ? '无凭证' : registration} · ${node}`}
        >
          {registration === 'none' ? '无凭证' : registration} · {node}
        </span>
      </div>
      <div className='flex min-w-0 items-center gap-1.5 text-[11.5px] leading-tight text-muted-foreground'>
        <span className='min-w-0 truncate' title={email || undefined}>
          {email ? formatSlotEmail(email) : '未绑定邮箱'}
        </span>
        <span className={cn('ms-auto min-w-0 shrink-0', SEC)}>
          <ProxyChip vm={vm} compact />
        </span>
      </div>
    </div>
  )
}

type Agg = {
  n: number
  ok: number
  req: number
  today: number
  spend: number
  used: number
  cap: number
  queue: number
  queued: number
  by: Record<VmZone, number>
  top: RowData | null
}

function aggregate(rows: RowData[]): Agg {
  const a: Agg = {
    n: rows.length,
    ok: 0,
    req: 0,
    today: 0,
    spend: 0,
    used: 0,
    cap: 0,
    queue: 0,
    queued: 0,
    by: emptyZoneCounts(),
    top: null,
  }
  for (const r of rows) {
    a.ok += r.hOk
    a.req += r.hReq
    a.today += r.today
    a.spend += r.spend
    a.used += r.seatsUsed
    a.cap += r.seatsMax ?? 0
    a.queue += r.queue
    if (r.queue) a.queued++
    a.by[zoneOf(r.vm)]++
    if (r.spend && (!a.top || r.spend > a.top.spend)) a.top = r
  }
  return a
}

const aggPct = (a: Agg) => (a.req ? (a.ok / a.req) * 100 : null)

/** 本机记住的列表开关。 */
function useFlag(key: string, initial: boolean) {
  const [on, setOn] = useState(() => {
    try {
      const raw = localStorage.getItem(key)
      return raw == null ? initial : raw === '1'
    } catch {
      return initial
    }
  })
  useEffect(() => {
    try {
      localStorage.setItem(key, on ? '1' : '0')
    } catch {
      /* 隐私模式下写不进去，只影响下次默认值 */
    }
  }, [key, on])
  return [on, setOn] as const
}

function Kpi({
  k,
  v,
  x,
  tone,
}: {
  k: string
  v: ReactNode
  x: ReactNode
  tone?: string
}) {
  return (
    <div className='min-w-0 flex-1 border-l px-3 first:border-l-0'>
      <div className='text-[11px] text-muted-foreground'>{k}</div>
      <div className='flex items-baseline gap-2 whitespace-nowrap'>
        <b className={cn('font-mono text-[15px] tabular-nums', tone)}>{v}</b>
        <span className='truncate text-[11px] text-muted-foreground'>{x}</span>
      </div>
    </div>
  )
}

function SummaryBar({ a }: { a: Agg }) {
  const pct = aggPct(a)
  return (
    <section
      aria-label='全局汇总'
      className='flex flex-wrap gap-y-2 rounded-lg border border-border/60 bg-card py-2'
    >
      <Kpi
        k='在池'
        v={
          <>
            {a.by.pool}
            <span className='text-muted-foreground'>/{a.n}</span>
          </>
        }
        x={`受限 ${a.by.restricted} · 关闭 ${a.by.off} · 未使用 ${a.by.none} · 不可调度 ${a.by.dead}`}
      />
      <Kpi
        k='24h 成功率'
        v={fmtHealthPct(pct)}
        x={`失败 ${fmtNum(a.req - a.ok)}`}
        tone={HEALTH_FG[healthTone(pct)]}
      />
      <Kpi
        k='近 24h 请求'
        v={fmtNum(a.req)}
        x={`北京时间今日 ${fmtNum(a.today)}`}
      />
      <Kpi
        k='7 天窗口花费'
        v={a.spend ? fmtUsd(a.spend, 2) : '—'}
        x={a.top ? `最高 ${a.top.vm.id} ${fmtUsd(a.top.spend, 0)}` : ''}
      />
      <Kpi
        k='席位占用'
        v={
          <>
            {a.used}
            <span className='text-muted-foreground'>/{a.cap}</span>
          </>
        }
        x={a.cap ? `${Math.round((a.used / a.cap) * 100)}%` : ''}
      />
      <Kpi
        k='排队'
        v={a.queue}
        x={a.queued ? `${a.queued} 台有排队` : '无排队'}
        tone={a.queue ? 'text-[color:var(--status-warn)]' : undefined}
      />
    </section>
  )
}

function ToggleBtn({
  on,
  onClick,
  icon: Icon,
  children,
}: {
  on: boolean
  onClick: () => void
  icon: typeof Eye
  children: ReactNode
}) {
  return (
    <Button
      type='button'
      size='sm'
      variant={on ? 'default' : 'outline'}
      aria-pressed={on}
      className='h-7 gap-1 px-2 text-xs'
      onClick={onClick}
    >
      <Icon className='size-3.5' />
      {children}
    </Button>
  )
}

export function VmTable({
  vms,
  accounts,
  zoom = 100,
}: {
  vms: Vm[]
  accounts?: UsageAccountRow[]
  /** 列表放大，100–200。100 为原尺寸。 */
  zoom?: number
}) {
  const actions = useVmActions()
  const now = useNow()
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null)
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [grouped, setGrouped] = useFlag('kin.vm.list-group', false)
  const [pinSec, setPinSec] = useFlag('kin.vm.list-pin-sec', false)
  const [collapsed, setCollapsed] = useState<ReadonlySet<VmZone>>(
    () => new Set<VmZone>(['off', 'none', 'dead'])
  )
  const toggleGroup = (k: VmZone) =>
    setCollapsed((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  const rows = useMemo(() => {
    const list = vms.map((vm) => rowData(vm, accounts))
    if (!sort) return list
    const f = SORT_VALUE[sort.key]
    // 无数据永远排在最后，不随方向翻转。
    return list
      .map((r, i) => ({ r, i, v: f(r) }))
      .sort((a, b) => {
        if (a.v == null || b.v == null)
          return a.v == null && b.v == null ? a.i - b.i : a.v == null ? 1 : -1
        return sort.dir * (a.v - b.v) || a.i - b.i
      })
      .map((x) => x.r)
  }, [vms, accounts, sort])

  const total = useMemo(() => aggregate(rows), [rows])
  // Fable 列只在有账号带 Fable 周额度时出现；5H 列只在列表里有 Claude 槽时出现。
  const hasFable = rows.some((r) => r.win.fable)
  const hasFiveHour = rows.some((r) => hasFiveHourWindow(r.vm))
  const cols = useMemo(
    () =>
      COLS.filter(
        (c) =>
          (c.optional !== 'fable' || hasFable) &&
          (c.optional !== '5h' || hasFiveHour)
      ),
    [hasFable, hasFiveHour]
  )
  const grid = useMemo(() => gridOf(cols), [cols])
  const sections = grouped
    ? ZONES.map(({ key: k }) => {
        const list = rows.filter((r) => zoneOf(r.vm) === k)
        return { key: k, rows: list, agg: aggregate(list), head: true }
      }).filter((g) => g.rows.length)
    : [{ key: 'all' as const, rows, agg: total, head: false }]

  const onSort = (key: SortKey) =>
    setSort((prev) =>
      prev?.key === key
        ? prev.dir === (ASC_FIRST.has(key) ? 1 : -1)
          ? { key, dir: ASC_FIRST.has(key) ? -1 : 1 }
          : null
        : { key, dir: ASC_FIRST.has(key) ? 1 : -1 }
    )

  const setOpen = (id: string, open: boolean) =>
    setExpanded((prev) => {
      if (prev.has(id) === open) return prev
      const next = new Set(prev)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  const toggle = (id: string) => setOpen(id, !expanded.has(id))
  const onRowClick = (e: MouseEvent<HTMLDivElement>, vm: Vm) => {
    if ((e.target as HTMLElement).closest(ROW_INTERACTIVE)) return
    if (String(window.getSelection?.() ?? '')) return
    toggle(vm.id)
  }
  const onRowKey = (e: KeyboardEvent<HTMLDivElement>, vm: Vm) => {
    if (e.target !== e.currentTarget) return
    if (e.key === 'Enter' && e.shiftKey) {
      e.preventDefault()
      actions.openDetail(vm)
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      toggle(vm.id)
    } else if (e.key === 'Escape') {
      setOpen(vm.id, false)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const list = [
        ...(e.currentTarget
          .closest('[data-vm-table]')
          ?.querySelectorAll<HTMLElement>('[data-vm-row]') ?? []),
      ]
      const next =
        list[list.indexOf(e.currentTarget) + (e.key === 'ArrowDown' ? 1 : -1)]
      if (next) {
        e.preventDefault()
        next.focus()
      }
    }
  }

  const stickyLeft = 'sticky z-[2] bg-[var(--row-bg)]'
  return (
    <div className='space-y-2'>
      <SummaryBar a={total} />
      <div className='flex items-center justify-end gap-1.5'>
        <ToggleBtn
          on={grouped}
          icon={Layers}
          onClick={() => setGrouped(!grouped)}
        >
          按状态分组
        </ToggleBtn>
        <ToggleBtn on={pinSec} icon={Eye} onClick={() => setPinSec(!pinSec)}>
          次要信息常显
        </ToggleBtn>
      </div>
      <div
        data-vm-table
        data-pin={pinSec}
        className='group/tbl overflow-x-auto rounded-lg border border-border/60 bg-card text-[12.5px]'
      >
        <div
          role='table'
          aria-label='槽位列表'
          style={{
            minWidth: grid.minWidth,
            ...(zoom === 100 ? null : { zoom: zoom / 100 }),
          }}
        >
          <div
            role='row'
            className='sticky top-0 z-[6] grid h-8 border-b bg-muted/40 text-[11.5px] text-muted-foreground [--row-bg:var(--card)]'
            style={grid.style}
          >
            <div role='columnheader' className={cn(stickyLeft, 'left-0')}>
              <span className='sr-only'>详情页</span>
            </div>
            <div
              role='columnheader'
              className={cn(stickyLeft, 'left-[34px] flex items-center px-2')}
            >
              槽位
            </div>
            {cols.map((c) => {
              const active = sort && c.sort === sort.key
              return (
                <div
                  key={c.label}
                  role='columnheader'
                  aria-sort={
                    active
                      ? sort.dir > 0
                        ? 'ascending'
                        : 'descending'
                      : undefined
                  }
                  className={cn(
                    'flex min-w-0 items-center px-2 whitespace-nowrap',
                    c.num && 'justify-end',
                    active && 'font-semibold text-foreground'
                  )}
                  title={c.title}
                >
                  {c.sort ? (
                    <button
                      type='button'
                      className='inline-flex items-center gap-0.5 rounded-sm hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
                      title='点击排序'
                      onClick={() => onSort(c.sort!)}
                    >
                      {c.label}
                      {active ? (
                        sort.dir > 0 ? (
                          <ArrowUp className='size-2.5' />
                        ) : (
                          <ArrowDown className='size-2.5' />
                        )
                      ) : null}
                    </button>
                  ) : (
                    c.label
                  )}
                </div>
              )
            })}
            <div role='columnheader'>
              <span className='sr-only'>操作</span>
            </div>
          </div>
          {sections.map((sec) => {
            const isCol = sec.head && collapsed.has(sec.key as VmZone)
            const pct = aggPct(sec.agg)
            return (
              <Fragment key={sec.key}>
                {sec.head ? (
                  <div className='border-b bg-muted/50'>
                    <div className='sticky left-0 flex h-8 w-max items-center gap-4 px-2.5 text-[11.5px] whitespace-nowrap text-muted-foreground'>
                      <button
                        type='button'
                        aria-expanded={!isCol}
                        className='inline-flex items-center gap-1.5 rounded-sm font-semibold text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
                        onClick={() => toggleGroup(sec.key as VmZone)}
                      >
                        <ChevronRight
                          className={cn(
                            'size-3 transition-transform motion-reduce:transition-none',
                            !isCol && 'rotate-90'
                          )}
                        />
                        {ZONES.find((z) => z.key === sec.key)?.label}
                        <span className='font-mono font-normal text-muted-foreground'>
                          {sec.rows.length} 台
                        </span>
                      </button>
                      <span>
                        成功率{' '}
                        <b className='font-mono text-foreground'>
                          {fmtHealthPct(pct)}
                        </b>
                      </span>
                      <span>
                        近 24h 请求{' '}
                        <b className='font-mono text-foreground'>
                          {fmtNum(sec.agg.req)}
                        </b>
                      </span>
                      <span>
                        7 天窗口花费{' '}
                        <b className='font-mono text-foreground'>
                          {sec.agg.spend ? fmtUsd(sec.agg.spend, 2) : '—'}
                        </b>
                      </span>
                      <span>
                        席位{' '}
                        <b className='font-mono text-foreground'>
                          {sec.agg.used}/{sec.agg.cap}
                        </b>
                      </span>
                      {isCol ? (
                        <span className='text-[color:var(--text-tertiary)]'>
                          已折叠
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {isCol
                  ? null
                  : sec.rows.map((r) => {
                      const vm = r.vm
                      const open = expanded.has(vm.id)
                      const label = scheduleStateLabel(vm)
                      const dim = label === '关'
                      const detailId = `vm-row-detail-${vm.id}`
                      const max = claudeTier(vm).key === 'max'
                      return (
                        <div key={vm.id} role='rowgroup'>
                          <div
                            data-vm-row
                            role='row'
                            tabIndex={0}
                            aria-expanded={open}
                            aria-label={`${vm.id}，${label}。Enter 展开明细，Shift+Enter 打开详情`}
                            className={cn(
                              'group relative grid min-h-[42px] cursor-pointer border-b border-[color:var(--hairline)] bg-[var(--row-bg)] outline-none [--row-bg:var(--card)] hover:[--row-bg:color-mix(in_oklab,var(--muted)_55%,var(--card))] focus-visible:after:pointer-events-none focus-visible:after:absolute focus-visible:after:inset-0 focus-visible:after:z-[4] focus-visible:after:border-2 focus-visible:after:border-ring',
                              open &&
                                '[--row-bg:color-mix(in_oklab,var(--muted)_75%,var(--card))]'
                            )}
                            style={grid.style}
                            onClick={(e) => onRowClick(e, vm)}
                            onKeyDown={(e) => onRowKey(e, vm)}
                          >
                            <div
                              role='cell'
                              className={cn(
                                stickyLeft,
                                'left-0 flex items-center justify-center',
                                max &&
                                  'shadow-[inset_2px_0_0_var(--tier-max-border)]'
                              )}
                            >
                              <Button
                                type='button'
                                size='icon'
                                variant='ghost'
                                className='size-6 text-muted-foreground hover:text-foreground'
                                title='打开详情页（Shift+Enter）'
                                aria-label={`打开 ${vm.id} 详情页`}
                                onClick={() => actions.openDetail(vm)}
                              >
                                <ExternalLink className='size-3.5' />
                              </Button>
                            </div>
                            <div
                              role='cell'
                              className={cn(
                                stickyLeft,
                                'left-[34px] flex min-w-0 items-center overflow-hidden px-2 py-1',
                                dim && 'opacity-50'
                              )}
                            >
                              <ProdCell vm={vm} />
                            </div>
                            {cols.map((c, i) => (
                              <div
                                key={c.label}
                                role='cell'
                                className={cn(
                                  'flex min-w-0 items-center gap-[7px] overflow-hidden px-2 whitespace-nowrap',
                                  c.num && NUM,
                                  c.dim && 'text-muted-foreground',
                                  // 调度列（第一列）保持可读，其余在关闭时淡出。
                                  dim && i > 0 && 'opacity-50'
                                )}
                              >
                                {c.cell(r, now)}
                              </div>
                            ))}
                            <div
                              role='cell'
                              className='flex items-center justify-end gap-px pr-1'
                            >
                              <Button
                                type='button'
                                size='icon'
                                variant='ghost'
                                className='size-6 text-muted-foreground'
                                aria-expanded={open}
                                aria-controls={detailId}
                                aria-label={`${open ? '收起' : '展开'} ${vm.id} 明细`}
                                title='展开明细（Enter）'
                                onClick={() => toggle(vm.id)}
                              >
                                <ChevronDown
                                  className={cn(
                                    'size-3.5 transition-transform duration-150 motion-reduce:transition-none',
                                    open && 'rotate-180'
                                  )}
                                />
                              </Button>
                              <span className={SEC}>
                                <VmActionMenu vm={vm} />
                              </span>
                            </div>
                          </div>
                          {open ? (
                            <VmRowDetail
                              id={detailId}
                              vm={vm}
                              accounts={accounts}
                              now={now}
                              onOpenDetail={() => actions.openDetail(vm)}
                            />
                          ) : null}
                        </div>
                      )
                    })}
              </Fragment>
            )
          })}
        </div>
      </div>
    </div>
  )
}
