import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  MyPlan,
  MyPlansPayload,
  MyPlanWindow,
  Plan,
  PlanEstimate,
  PlanModelFamily,
  PlanModelWeights,
  PlanWindowKey,
  PlanWindowMode,
  PlanWindowStatus,
} from '@/types/plans'
import { Info, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtAgo } from '@/lib/format'
import { resetCountdown } from '@/lib/quota-time'
import { planTypeBadge } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import { useNow } from '@/hooks/use-now'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { EmptyState } from '@/components/empty-state'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { meQueryOptions } from '@/features/auth/queries'
import { PlanExpiryLine } from '@/features/plans/plan-expiry-card'
import {
  DEFAULT_PLAN_WEIGHTS,
  equivalentSpend,
  fableWeight,
  fableWeightText,
  isDefaultWeight,
  pct,
  PLAN_WEIGHT_MAX,
  PLAN_WEIGHT_ROWS,
  planLapseText,
  planWeights,
  usd,
  usedRatio,
  weightRuleText,
  weightText,
  weightValue,
  windowCellParts,
  windowNote,
  windowState,
  windowSummary,
} from '@/features/plans/plan-format'
import {
  planAccountsQueryOptions,
  plansQueryOptions,
} from '@/features/plans/queries'
import { riskFg, UsageMeter } from '@/features/vm/usage-meter'

export function PlansPage() {
  const me = useQuery(meQueryOptions())
  if (me.data?.role === 'user') return <MyPlansPage />
  return <AdminPlansPage />
}

/** 窗口这一格能折合多少原价花费:只在总额已知时(固定额度,或对齐后已推算 / 按下限)。 */
function windowLimit(st?: PlanWindowStatus): number | null {
  const state = windowState(st)
  if (state !== 'ok' && state !== 'fresh') return null
  const n = Number(st?.limit)
  return n > 0 ? n : null
}

/** 管理员卡片里的一个额度:窗口名、总额、对齐与用量、推算依据。 */
function AdminWindowBlock({
  label,
  st,
}: {
  label: string
  st?: PlanWindowStatus
}) {
  const c = windowCellParts(st)
  return (
    <div
      className='min-w-0 rounded-md border bg-muted/30 px-3 py-2.5'
      title={windowSummary(st)}
    >
      <div className='text-xs font-medium text-muted-foreground'>{label}</div>
      <div
        className={cn(
          'mt-0.5 text-base font-semibold tabular-nums',
          c.muted && 'font-normal text-muted-foreground',
          c.warn && 'text-[color:var(--status-warn)]'
        )}
      >
        {c.main}
      </div>
      {c.sub ? (
        <div className='truncate text-xs text-muted-foreground'>{c.sub}</div>
      ) : null}
      {c.hint ? (
        <div className='truncate text-[11px] text-[color:var(--text-tertiary)]'>
          {c.hint}
        </div>
      ) : null}
    </div>
  )
}

/** 一个系数小标签;和默认值不同的加底色,鼠标悬停说明扣哪些额度。 */
function WeightChip({
  family,
  label,
  weight,
}: {
  family: PlanModelFamily
  label: string
  weight: number
}) {
  const changed = !isDefaultWeight(family, weight)
  return (
    <span
      className={cn(
        'inline-flex items-baseline gap-1 rounded-md border px-2 py-0.5 text-xs',
        changed && 'border-primary/40 bg-primary/5'
      )}
      title={`${label}:${weightRuleText(family, weight)}${changed ? `(默认 ${weightText(DEFAULT_PLAN_WEIGHTS[family])})` : ''}`}
    >
      <span className='text-muted-foreground'>{label}</span>
      <span
        className={cn(
          'font-mono font-semibold tabular-nums',
          weight === 0 && 'text-muted-foreground line-through'
        )}
      >
        ×{weightText(weight)}
      </span>
    </span>
  )
}

/** 卡片下半部分:两组系数(扣 5 小时 + 7 天 / 扣 Fable + 7 天)与 5 小时额度折合的原价。 */
function PlanWeightStrip({ plan }: { plan: Plan }) {
  const weights = planWeights(plan)
  const limit5h = windowLimit(plan.windows?.['5h'])
  const shared = PLAN_WEIGHT_ROWS.filter((r) => r.family !== 'fable')
  const fable = PLAN_WEIGHT_ROWS.find((r) => r.family === 'fable')!
  const equiv = limit5h
    ? shared
        .filter((r) => r.family !== 'other')
        .map((r) => {
          const n = equivalentSpend(limit5h, weights[r.family])
          return `${r.label} ${n == null ? '不扣' : usd(n)}`
        })
        .join(' · ')
    : ''
  return (
    <div className='space-y-2 rounded-md border border-dashed px-3 py-2.5'>
      <div className='flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5'>
        <span className='text-xs font-medium text-muted-foreground'>
          模型系数
        </span>
        <span className='text-[11px] text-[color:var(--text-tertiary)]'>
          花费 × 系数 = 扣掉的额度
        </span>
      </div>
      <div className='grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-x-2 gap-y-1.5'>
        <span className='text-[11px] text-muted-foreground'>
          扣 5 小时 + 7 天
        </span>
        <div className='flex flex-wrap gap-1.5'>
          {shared.map((r) => (
            <WeightChip
              key={r.family}
              family={r.family}
              label={r.label}
              weight={weights[r.family]}
            />
          ))}
        </div>
        <span className='text-[11px] text-muted-foreground'>
          扣 Fable + 7 天
        </span>
        <div className='flex flex-wrap items-baseline gap-1.5'>
          <WeightChip
            family='fable'
            label={fable.label}
            weight={weights.fable}
          />
          <span className='text-[11px] text-[color:var(--text-tertiary)]'>
            {weights.fable === 0
              ? 'Fable 额度按原价扣,不扣 7 天'
              : '系数只乘 7 天,Fable 额度按原价扣'}
          </span>
        </div>
      </div>
      {equiv ? (
        <p
          className='truncate text-[11px] text-muted-foreground'
          title={`5 小时额度 ${usd(limit5h!)} 用满时,各模型的原价花费`}
        >
          5 小时 {usd(limit5h!)} 折合原价:{equiv}
        </p>
      ) : null}
    </div>
  )
}

/** 页面顶部的扣额度规则:哪类模型扣哪些额度。 */
function WeightRuleCard() {
  const cell = 'py-1.5 pr-4'
  const off = 'text-[color:var(--text-tertiary)]'
  return (
    <div className='rounded-lg border bg-muted/30 px-4 py-3 text-xs'>
      <div className='flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1'>
        <p className='text-sm font-medium'>扣额度规则</p>
        <p className='text-muted-foreground'>
          请求花费 × 套餐的模型系数 =
          扣掉的额度;系数在请求时定下来,改系数只影响之后的请求
        </p>
      </div>
      <table className='mt-2 w-full max-w-2xl text-left tabular-nums'>
        <thead className='text-muted-foreground'>
          <tr>
            <th className={cn(cell, 'font-normal')}>模型</th>
            <th className={cn(cell, 'font-normal')}>5 小时</th>
            <th className={cn(cell, 'font-normal')}>7 天</th>
            <th className={cn(cell, 'font-normal')}>Fable 额度</th>
          </tr>
        </thead>
        <tbody>
          <tr className='border-t'>
            <td className={cell}>Opus · Sonnet · Haiku · 其他</td>
            <td className={cell}>× 系数</td>
            <td className={cell}>× 系数</td>
            <td className={cn(cell, off)}>不扣</td>
          </tr>
          <tr className='border-t'>
            <td className={cell}>Fable</td>
            <td className={cn(cell, off)}>不扣</td>
            <td className={cell}>× 系数</td>
            <td className={cell}>原价</td>
          </tr>
        </tbody>
      </table>
      <p className='mt-2 text-muted-foreground'>
        默认系数 Opus 1 · Sonnet 2 · Haiku 40 · Fable 3 · 其他 1(按官方单价折成
        Opus 等价金额),每个套餐可以自己改,0 = 这一类不扣。7
        天用满所有模型都停,Fable 额度用满只停 Fable。
      </p>
    </div>
  )
}

function AdminPlanCard({
  plan,
  onEdit,
  onRecalibrate,
  onRemove,
}: {
  plan: Plan
  onEdit: () => void
  onRecalibrate: () => void
  onRemove: () => void
}) {
  const auto =
    plan.mode_5h === 'auto' ||
    plan.mode_7d === 'auto' ||
    plan.mode_fable === 'auto'
  return (
    <Card className='gap-3 py-4'>
      <CardHeader className='flex items-start justify-between gap-3 px-4'>
        <div className='min-w-0'>
          <CardTitle className='truncate text-base' title={plan.name}>
            {plan.name}
          </CardTitle>
          <p className='mt-0.5 text-xs text-muted-foreground'>
            {plan.assigned_users ?? 0} 位成员 · 创建于{' '}
            {fmtAgo(plan.created_at) || '--'}
          </p>
          {plan.notes ? (
            <p
              className='mt-0.5 truncate text-xs text-muted-foreground'
              title={plan.notes}
            >
              {plan.notes}
            </p>
          ) : null}
        </div>
        <div className='-mt-1 -mr-2 flex shrink-0 items-center'>
          <Button
            size='icon'
            variant='ghost'
            className='size-8'
            title='编辑'
            aria-label={`编辑 ${plan.name}`}
            onClick={onEdit}
          >
            <Pencil className='size-4' />
          </Button>
          {auto ? (
            <Button
              size='icon'
              variant='ghost'
              className='size-8'
              title='重新推算对齐总额'
              aria-label={`重新校准 ${plan.name}`}
              onClick={onRecalibrate}
            >
              <RotateCcw className='size-4' />
            </Button>
          ) : null}
          <Button
            size='icon'
            variant='ghost'
            className='size-8 text-muted-foreground hover:text-destructive'
            title='删除'
            aria-label={`删除 ${plan.name}`}
            onClick={onRemove}
          >
            <Trash2 className='size-4' />
          </Button>
        </div>
      </CardHeader>
      <CardContent className='space-y-3 px-4'>
        <div className='grid gap-2 sm:grid-cols-3'>
          {(['5h', '7d', 'fable'] as const).map((key) => (
            <AdminWindowBlock
              key={key}
              label={
                key === 'fable' ? 'Fable 额度' : `${WINDOW_LABELS[key]}额度`
              }
              st={plan.windows?.[key]}
            />
          ))}
        </div>
        <PlanWeightStrip plan={plan} />
      </CardContent>
    </Card>
  )
}

function AdminPlansPage() {
  const queryClient = useQueryClient()
  const plans = useQuery(plansQueryOptions())
  const items = plans.data?.items || []
  const [editing, setEditing] = useState<Plan | null>(null)
  const [creating, setCreating] = useState(false)
  const [removing, setRemoving] = useState<Plan | null>(null)
  const [recalibrating, setRecalibrating] = useState<Plan | null>(null)

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['panel', 'plans'] })
  }

  const recalibrate = useMutation({
    mutationFn: async (plan: Plan) => {
      const targets = new Set<string>()
      if (plan.mode_5h === 'auto' && plan.account_id_5h)
        targets.add(plan.account_id_5h)
      if (plan.mode_7d === 'auto' && plan.account_id_7d)
        targets.add(plan.account_id_7d)
      if (plan.mode_fable === 'auto' && plan.account_id_fable)
        targets.add(plan.account_id_fable)
      for (const target of targets)
        await api('/api/panel/plans/recalibrate', {
          method: 'POST',
          body: JSON.stringify(
            target.startsWith(PLAN_TYPE_PREFIX)
              ? { type: target.slice(PLAN_TYPE_PREFIX.length) }
              : { account_id: target }
          ),
        })
    },
    onSuccess: async () => {
      toast.success('已用已存读数重新推算')
      setRecalibrating(null)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: (id: string) =>
      api(`/api/panel/plans/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success('已删除；原套餐成员恢复为不限额')
      setRemoving(null)
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <PageHeader
      title='套餐'
      description='5 小时 / 7 天 / Fable 三个额度:固定美元上限,或对齐一种账号套餐类型(同类账号的读数一起推算)。不同模型按套餐的系数折算扣减,多套餐按顺序排队,用户侧只显示百分比。'
      extra={
        <Button onClick={() => setCreating(true)}>
          <Plus className='size-4' /> 新建套餐
        </Button>
      }
    >
      <QueryGate loading={plans.isPending} error={plans.error}>
        <div className='space-y-4'>
          <WeightRuleCard />
          {items.length === 0 ? (
            <EmptyState
              reason='还没有套餐。'
              actionLabel='新建套餐'
              onAction={() => setCreating(true)}
            />
          ) : (
            <div className='grid gap-4 xl:grid-cols-2'>
              {items.map((plan) => (
                <AdminPlanCard
                  key={plan.id}
                  plan={plan}
                  onEdit={() => setEditing(plan)}
                  onRecalibrate={() => setRecalibrating(plan)}
                  onRemove={() => setRemoving(plan)}
                />
              ))}
            </div>
          )}
        </div>
      </QueryGate>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className='max-h-[92vh] overflow-y-auto sm:max-w-2xl'>
          <PlanForm
            plan={null}
            onClose={() => setCreating(false)}
            onDone={refresh}
          />
        </DialogContent>
      </Dialog>
      <Dialog
        open={!!editing}
        onOpenChange={(open) => !open && setEditing(null)}
      >
        <DialogContent className='max-h-[92vh] overflow-y-auto sm:max-w-2xl'>
          {editing ? (
            <PlanForm
              plan={editing}
              onClose={() => setEditing(null)}
              onDone={refresh}
            />
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={!!recalibrating}
        onOpenChange={(open) => !open && setRecalibrating(null)}
        title={`重新推算「${recalibrating?.name ?? ''}」的对齐总额`}
        desc='用同类账号已存的读数立即重新推算窗口总额(后台每 10 分钟也会自动重算一次)。对齐同一套餐类型的其他套餐也会一起更新。'
        confirmText='重新校准'
        isLoading={recalibrate.isPending}
        handleConfirm={() => recalibrating && recalibrate.mutate(recalibrating)}
      />
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`删除套餐「${removing?.name ?? ''}」`}
        desc='删除后使用该套餐的用户恢复为不限额。'
        confirmText='删除'
        destructive
        isLoading={remove.isPending}
        handleConfirm={() => removing && remove.mutate(removing.id)}
      />
    </PageHeader>
  )
}

const WINDOW_LABELS: Record<PlanWindowKey, string> = {
  '5h': '5 小时',
  '7d': '7 天',
  fable: 'Fable',
}

/**
 * 租户的一个窗口:标题行(窗口名 + 剩余%)、用量条、脚注(已用% + 重置时间)。
 * 只给百分比,不给美元。
 */
function PlanWindowBlock({
  label,
  st,
  now,
}: {
  label: string
  st?: MyPlanWindow
  now: number
}) {
  const note = windowNote(st)
  const none = windowState(st) === 'none'
  const used = usedRatio(st)
  const usedPct = used == null ? null : used * 100
  const reset = st?.reset_at ? resetCountdown(st.reset_at, now) : null
  return (
    <div className='space-y-1.5'>
      <div className='flex items-baseline justify-between gap-2 text-xs'>
        <span className='font-medium text-muted-foreground'>{label}</span>
        {none ? (
          <span
            className='font-mono font-semibold text-[color:var(--text-tertiary)]'
            title='本套餐不含这项额度'
          >
            {note}
          </span>
        ) : note ? (
          <span className='font-medium text-[color:var(--status-warn)]'>
            {note}
          </span>
        ) : (
          <span
            className={cn(
              'font-mono font-semibold tabular-nums',
              usedPct == null
                ? 'text-[color:var(--text-tertiary)]'
                : riskFg(usedPct)
            )}
          >
            剩余 {used == null ? '--' : pct(1 - used)}
          </span>
        )}
      </div>
      {none ? null : usedPct == null ? (
        <div
          className='h-[5px] w-full rounded-full track-recessed'
          aria-hidden='true'
        />
      ) : (
        <UsageMeter value={usedPct} size='sm' ticks={false} />
      )}
      <div
        className={cn(
          'flex justify-between gap-2 text-[11px] text-muted-foreground tabular-nums',
          none && 'hidden'
        )}
      >
        <span>{usedPct == null ? '' : `已用 ${Math.round(usedPct)}%`}</span>
        <span>
          {note
            ? ''
            : reset
              ? `${reset} 后重置`
              : st?.idle
                ? '首次使用后开始计时'
                : ''}
        </span>
      </div>
    </div>
  )
}

function MyPlansPage() {
  const plans = useQuery(plansQueryOptions())
  const now = useNow()
  const items = (plans.data?.items ?? []) as unknown as MyPlan[]
  const lapse = (plans.data as MyPlansPayload | undefined)?.lapse ?? null
  return (
    <PageHeader
      title='套餐'
      description='你名下的套餐与当前用量。每个窗口从你自己的第一次使用开始计时,到点重置;多个套餐按顺序排队使用,全部用满后请求会被拒绝。'
    >
      <QueryGate loading={plans.isPending} error={plans.error}>
        {items.length === 0 && lapse ? (
          <div
            role='alert'
            className='rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm'
          >
            <p className='font-medium text-destructive'>套餐已过期</p>
            <p className='mt-1 text-muted-foreground'>
              {planLapseText(lapse)}
              ,所有 API Key 暂不可用。请联系管理员续期或分配新套餐。
            </p>
          </div>
        ) : items.length === 0 ? (
          <p className='text-sm text-muted-foreground'>
            还没有分配套餐,请联系管理员。
          </p>
        ) : (
          <div className='grid gap-4 sm:grid-cols-2 xl:grid-cols-3'>
            {items.map((plan, index) => (
              <Card key={plan.id} className='gap-4 py-4'>
                <CardHeader className='flex items-center justify-between gap-2 px-4'>
                  <div className='min-w-0'>
                    <CardTitle className='truncate text-sm' title={plan.name}>
                      {plan.name}
                    </CardTitle>
                    <PlanExpiryLine
                      className='mt-0.5'
                      expiresAt={plan.expires_at}
                      expired={plan.expired}
                      daysLeft={plan.days_left}
                    />
                  </div>
                  {items.length > 1 ? (
                    <span className='shrink-0 text-[11px] text-muted-foreground'>
                      第 {index + 1} 顺位
                    </span>
                  ) : null}
                </CardHeader>
                <CardContent className='space-y-4 px-4'>
                  {(['5h', '7d', 'fable'] as const)
                    .filter(
                      (key) => windowState(plan.windows?.[key]) !== 'unset'
                    )
                    .map((key) => (
                      <PlanWindowBlock
                        key={key}
                        label={WINDOW_LABELS[key]}
                        st={plan.windows?.[key]}
                        now={now}
                      />
                    ))}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </QueryGate>
    </PageHeader>
  )
}

const WINDOW_FIELDS = {
  '5h': {
    label: '5 小时',
    modeKey: 'mode_5h',
    limitKey: 'limit_5h',
    accountKey: 'account_id_5h',
  },
  '7d': {
    label: '7 天',
    modeKey: 'mode_7d',
    limitKey: 'limit_7d',
    accountKey: 'account_id_7d',
  },
  fable: {
    label: 'Fable',
    modeKey: 'mode_fable',
    limitKey: 'limit_fable',
    accountKey: 'account_id_fable',
  },
} as const

/** 自动对齐下拉里每个账号的一行小字:当前已用 + 推算总额。 */
/** 套餐类型对齐值的前缀(和后端 PLAN_TYPE_PREFIX 一致)。 */
const PLAN_TYPE_PREFIX = 'tier:'

function typeEstimateText(
  est?: PlanEstimate | null,
  key?: PlanWindowKey
): string {
  if (!est) return '暂无读数'
  if (key === 'fable' && est.enabled === false)
    return '这一类账号没有 Fable 周额度'
  const total =
    est.estimate != null && est.estimate > (est.min_usd ?? 5)
      ? `推算总额 ${usd(est.estimate)}${est.quality === 'provisional' ? '(初步)' : ''}`
      : est.estimate != null
        ? `推算 ${usd(est.estimate)} 不足 $5,按 $5`
        : '尚未推算,按下限 $5'
  const basis =
    est.estimate != null && est.series
      ? `,依据 ${est.accounts ?? 0} 个号 ${est.series} 个窗口`
      : ''
  return `同类 ${est.members ?? 0} 个号 · 平均已用 ${pct(est.utilization)} · ${total}${basis}`
}

function accountEstimateText(
  est?: PlanEstimate | null,
  key?: PlanWindowKey
): string {
  if (!est) return '暂无读数'
  if (key === 'fable' && est.enabled === false) return '该账号未开通 Fable 额度'
  const total =
    est.estimate != null && est.estimate > (est.min_usd ?? 5)
      ? `推算总额 ${usd(est.estimate)}${est.quality === 'provisional' ? '(初步)' : ''}`
      : est.estimate != null
        ? `推算 ${usd(est.estimate)} 不足 $5,按 $5`
        : '尚未推算,按下限 $5'
  return `账号已用 ${pct(est.utilization)} · ${total}`
}

/** 系数表单里的输入草稿:一律显示成去掉多余 0 的字符串。 */
function weightDraft(w: PlanModelWeights): Record<PlanModelFamily, string> {
  return Object.fromEntries(
    PLAN_WEIGHT_ROWS.map((r) => [r.family, weightText(w[r.family])])
  ) as Record<PlanModelFamily, string>
}

/** 「5 小时 ×40」「Fable 原价」「7 天 不扣」这样的小标签。 */
function WeightWindowPill({
  window: key,
  family,
  weight,
}: {
  window: PlanWindowKey
  family: PlanModelFamily
  weight: number | null
}) {
  // Fable 额度按原价扣,不乘系数。
  const raw = family === 'fable' && key === 'fable'
  const off = !raw && weight === 0
  return (
    <span
      className={cn(
        'inline-flex items-baseline gap-1 rounded bg-muted px-1.5 py-0.5 text-[11px]',
        off && 'text-[color:var(--text-tertiary)]'
      )}
    >
      {key === 'fable' ? 'Fable 额度' : WINDOW_LABELS[key]}
      <span className='font-mono font-semibold text-foreground tabular-nums'>
        {raw
          ? '原价'
          : weight == null
            ? '?'
            : off
              ? '不扣'
              : `×${weightText(weight)}`}
      </span>
    </span>
  )
}

function PlanForm({
  plan,
  onClose,
  onDone,
}: {
  plan: Plan | null
  onClose: () => void
  onDone: () => Promise<unknown>
}) {
  const accounts = useQuery(planAccountsQueryOptions())
  const accountItems = accounts.data?.items || []
  // 对齐的是账号套餐类型:同类账号的官方额度相同,读数一起推算。
  const typeItems = accounts.data?.types || []
  const [name, setName] = useState(plan?.name ?? '')
  const [notes, setNotes] = useState(plan?.notes ?? '')
  type WindowDraft = { mode: PlanWindowMode; limit: string; account: string }
  const [w, setW] = useState<Record<PlanWindowKey, WindowDraft>>(() => ({
    '5h': {
      mode: plan?.mode_5h ?? 'fixed',
      limit: String(plan?.limit_5h || ''),
      account: plan?.account_id_5h ?? '',
    },
    '7d': {
      mode: plan?.mode_7d ?? 'fixed',
      limit: String(plan?.limit_7d || ''),
      account: plan?.account_id_7d ?? '',
    },
    fable: {
      mode: plan?.mode_fable ?? 'off',
      // Fable 固定额度 0 = 不含 Fable,编辑时要显示 0 而不是空框。
      limit:
        plan?.mode_fable === 'fixed'
          ? String(plan.limit_fable ?? 0)
          : String(plan?.limit_fable || ''),
      account: plan?.account_id_fable ?? '',
    },
  }))
  // 模型系数(花费 × 系数 = 扣掉的额度),输入框里是字符串,保存时校验。
  const [weights, setWeights] = useState<Record<PlanModelFamily, string>>(() =>
    weightDraft(planWeights(plan))
  )
  const parsed = Object.fromEntries(
    PLAN_WEIGHT_ROWS.map((r) => [r.family, weightValue(weights[r.family])])
  ) as Record<PlanModelFamily, number | null>
  const allDefault = PLAN_WEIGHT_ROWS.every(
    (r) => parsed[r.family] === DEFAULT_PLAN_WEIGHTS[r.family]
  )
  const fableShown = fableWeightText(parsed.fable ?? fableWeight(plan))
  const setWin = (key: PlanWindowKey, patch: Partial<WindowDraft>) =>
    setW((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))
  const anyAuto = (['5h', '7d', 'fable'] as const).some(
    (key) => w[key].mode === 'auto'
  )
  /** 对齐目标的推算(类型优先;旧套餐按单个账号对齐时是那个账号)。 */
  const alignOf = (key: PlanWindowKey) => {
    const account = w[key].account
    const typeOpt = typeItems.find((t) => t.value === account)
    // 旧套餐按单个账号对齐(升级时会自动迁移成类型,这里只做兜底展示)。
    const legacy = account.startsWith(PLAN_TYPE_PREFIX)
      ? null
      : accountItems.find((a) => a.account_id === account)
    const est = typeOpt ? typeOpt.windows?.[key] : legacy?.windows?.[key]
    return { typeOpt, legacy, est }
  }
  /** 草稿里这个窗口的总额(美元);未知为 null。用来把系数折成原价花费。 */
  const draftLimit = (key: '5h' | '7d'): number | null => {
    const d = w[key]
    if (d.mode === 'fixed') {
      const n = Number(d.limit)
      return n > 0 ? n : null
    }
    if (d.mode !== 'auto' || !d.account) return null
    const est = alignOf(key).est
    if (!est) return null
    const min = est.min_usd ?? 5
    return est.effective ?? Math.max(est.estimate ?? 0, min)
  }
  const limit5h = draftLimit('5h')
  const limit7d = draftLimit('7d')

  const body = () => ({
    name: name.trim(),
    notes,
    mode_5h: w['5h'].mode,
    limit_5h: Number(w['5h'].limit) || 0,
    account_id_5h: w['5h'].mode === 'auto' ? w['5h'].account : '',
    mode_7d: w['7d'].mode,
    limit_7d: Number(w['7d'].limit) || 0,
    account_id_7d: w['7d'].mode === 'auto' ? w['7d'].account : '',
    mode_fable: w.fable.mode,
    limit_fable: Number(w.fable.limit) || 0,
    account_id_fable: w.fable.mode === 'auto' ? w.fable.account : '',
    model_weights: Object.fromEntries(
      PLAN_WEIGHT_ROWS.map((r) => [r.family, parsed[r.family]])
    ),
  })

  const save = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error('套餐名称必填')
      for (const r of PLAN_WEIGHT_ROWS)
        if (parsed[r.family] == null)
          throw new Error(`${r.label} 的系数请填 0 到 100 之间的数`)
      for (const key of ['5h', '7d', 'fable'] as const) {
        const f = WINDOW_FIELDS[key]
        if (w[key].mode === 'auto' && !w[key].account)
          throw new Error(`${f.label}额度选了对齐,请先选择套餐类型`)
        if (key === 'fable' && w.fable.mode === 'fixed') {
          const v = w.fable.limit.trim()
          if (v === '' || !(Number(v) >= 0))
            throw new Error(
              'Fable 固定额度请填金额;填 0 表示本套餐不含 Fable 额度'
            )
          continue
        }
        if (w[key].mode === 'fixed' && !(Number(w[key].limit) > 0))
          throw new Error(`${f.label}固定额度必须大于 0`)
      }
      return api(
        plan
          ? `/api/panel/plans/${encodeURIComponent(plan.id)}`
          : '/api/panel/plans',
        {
          method: plan ? 'PATCH' : 'POST',
          body: JSON.stringify(body()),
        }
      )
    },
    onSuccess: async () => {
      toast.success(plan ? '已更新' : '已创建')
      onClose()
      await onDone()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <form
      className='space-y-5'
      onSubmit={(e) => {
        e.preventDefault()
        save.mutate()
      }}
    >
      <DialogHeader>
        <DialogTitle>{plan ? `编辑「${plan.name}」` : '新建套餐'}</DialogTitle>
        <DialogDescription>
          每个额度可以填固定美元上限,也可以对齐一种账号套餐类型自动推算;不同模型按下方系数折算扣减。
        </DialogDescription>
      </DialogHeader>

      <div className='grid gap-4 sm:grid-cols-2'>
        <div className='space-y-1.5'>
          <Label htmlFor='plan-name'>名称</Label>
          <Input
            id='plan-name'
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            placeholder='如:Team 标准版'
          />
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='plan-notes'>备注(可选)</Label>
          <Input
            id='plan-notes'
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            maxLength={200}
          />
        </div>
      </div>

      <div className='space-y-1.5'>
        <Label>额度</Label>
        <div className='divide-y rounded-md border'>
          {(['5h', '7d', 'fable'] as const).map((key) => {
            const f = WINDOW_FIELDS[key]
            const { mode, limit, account } = w[key]
            const { typeOpt, legacy, est } = alignOf(key)
            return (
              <div
                key={key}
                className='grid grid-cols-[4.5rem_8rem_minmax(0,1fr)] items-start gap-3 p-3'
              >
                <span className='pt-2 text-sm font-medium'>{f.label}</span>
                <Select
                  value={mode}
                  onValueChange={(v) =>
                    setWin(key, { mode: v as PlanWindowMode })
                  }
                >
                  <SelectTrigger aria-label={`${f.label}额度方式`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {key === 'fable' ? (
                      <SelectItem value='off'>不单独限制</SelectItem>
                    ) : null}
                    <SelectItem value='fixed'>固定额度</SelectItem>
                    <SelectItem value='auto'>对齐套餐类型</SelectItem>
                  </SelectContent>
                </Select>
                <div className='min-w-0 space-y-1'>
                  {mode === 'fixed' ? (
                    <div className='relative'>
                      <span className='pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground'>
                        $
                      </span>
                      <Input
                        type='number'
                        min={0}
                        step='0.01'
                        inputMode='decimal'
                        className='pl-6'
                        placeholder={
                          key === 'fable' ? '美元上限,0 = 不含' : '美元上限'
                        }
                        value={limit}
                        onChange={(e) => setWin(key, { limit: e.target.value })}
                        aria-label={`${f.label}固定额度(美元)`}
                      />
                    </div>
                  ) : mode === 'auto' ? (
                    <>
                      <Select
                        value={account}
                        onValueChange={(v) => setWin(key, { account: v })}
                      >
                        <SelectTrigger
                          className='w-full'
                          aria-label={`${f.label}对齐套餐类型`}
                        >
                          <SelectValue
                            placeholder={
                              accounts.isPending
                                ? '读取账号中…'
                                : '选择套餐类型'
                            }
                          />
                        </SelectTrigger>
                        <SelectContent>
                          {typeItems.map((t) => {
                            const noFable =
                              key === 'fable' &&
                              t.windows?.fable?.enabled === false
                            return (
                              <SelectItem
                                key={t.value}
                                value={t.value}
                                disabled={noFable}
                              >
                                <span className='flex min-w-0 items-center gap-2'>
                                  <span
                                    className={cn(
                                      'shrink-0 rounded px-1.5 text-[10px] leading-[1.6] font-semibold whitespace-nowrap',
                                      planTypeBadge(t.type)
                                    )}
                                  >
                                    {t.label}
                                  </span>
                                  <span className='shrink-0 text-xs text-muted-foreground'>
                                    {t.members.length} 个号
                                  </span>
                                  <span
                                    className='min-w-0 truncate font-mono text-[11px] text-muted-foreground'
                                    title={t.members
                                      .map((m) => `${m.vm_id} ${m.label}`)
                                      .join('\n')}
                                  >
                                    {noFable
                                      ? '没有 Fable 周额度'
                                      : t.members.map((m) => m.vm_id).join(' ')}
                                  </span>
                                </span>
                              </SelectItem>
                            )
                          })}
                          {legacy ? (
                            <SelectItem value={legacy.account_id}>
                              {legacy.label}(旧:单个账号)
                            </SelectItem>
                          ) : null}
                        </SelectContent>
                      </Select>
                      {account ? (
                        <p className='truncate text-xs text-muted-foreground'>
                          {typeOpt
                            ? typeEstimateText(est, key)
                            : accountEstimateText(est, key)}
                        </p>
                      ) : null}
                    </>
                  ) : (
                    <p className='pt-2 text-xs text-muted-foreground'>
                      Fable 请求只看本套餐的 7 天额度({fableShown}
                      ),不扣 5 小时。倍数在下方「模型系数」里改
                    </p>
                  )}
                  {key === 'fable' &&
                  mode === 'fixed' &&
                  limit.trim() !== '' &&
                  Number(limit) === 0 ? (
                    <p className='text-xs text-muted-foreground'>
                      本套餐不含 Fable 额度:Fable 请求不走这个套餐(用户有其他含
                      Fable 的套餐时排到那里,否则拒绝),展示为「--」
                    </p>
                  ) : key === 'fable' && mode !== 'off' ? (
                    <p className='text-xs text-muted-foreground'>
                      Fable 请求扣 Fable 额度(原价),同时{fableShown}
                      ,不扣 5 小时;7 天用满所有模型都停,Fable 用满只停
                      Fable。Fable 和 7 天同一个刷新时间。不含 Fable 的套餐填 0
                    </p>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      <div className='space-y-1.5'>
        <div className='flex items-end justify-between gap-3'>
          <div className='space-y-0.5'>
            <Label>模型系数</Label>
            <p className='text-xs text-muted-foreground'>
              请求花费 × 系数 = 扣掉的额度;0 =
              这一类不扣。改动只影响之后的请求。
            </p>
          </div>
          <Button
            type='button'
            variant='ghost'
            size='sm'
            className='shrink-0'
            disabled={allDefault}
            onClick={() => setWeights(weightDraft(DEFAULT_PLAN_WEIGHTS))}
          >
            <RotateCcw className='size-3.5' /> 恢复默认
          </Button>
        </div>
        <div className='divide-y rounded-md border'>
          {PLAN_WEIGHT_ROWS.map(({ family, label, windows }) => {
            const v = parsed[family]
            const base = family === 'fable' ? limit7d : limit5h
            const eq = v != null && base ? equivalentSpend(base, v) : null
            return (
              <div
                key={family}
                className='grid grid-cols-[5rem_6.5rem_minmax(0,1fr)] items-center gap-3 px-3 py-2'
              >
                <Label
                  htmlFor={`plan-weight-${family}`}
                  className='text-sm font-medium'
                >
                  {label}
                </Label>
                <div className='relative'>
                  <span className='pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-sm text-muted-foreground'>
                    ×
                  </span>
                  <Input
                    id={`plan-weight-${family}`}
                    type='number'
                    min={0}
                    max={PLAN_WEIGHT_MAX}
                    step='0.1'
                    inputMode='decimal'
                    className='h-8 pl-6 tabular-nums'
                    value={weights[family]}
                    onChange={(e) =>
                      setWeights((prev) => ({
                        ...prev,
                        [family]: e.target.value,
                      }))
                    }
                    aria-label={`${label} 系数`}
                    aria-invalid={v == null}
                  />
                </div>
                <div className='min-w-0 space-y-0.5 text-xs text-muted-foreground'>
                  <div className='flex flex-wrap items-center gap-1'>
                    {windows.map((k) => (
                      <WeightWindowPill
                        key={k}
                        window={k}
                        family={family}
                        weight={v}
                      />
                    ))}
                    {family !== 'fable' ? (
                      <span className='text-[11px] text-[color:var(--text-tertiary)]'>
                        不扣 Fable
                      </span>
                    ) : (
                      <span className='text-[11px] text-[color:var(--text-tertiary)]'>
                        不扣 5 小时
                      </span>
                    )}
                    {v != null && !isDefaultWeight(family, v) ? (
                      <span className='text-[11px] text-[color:var(--text-tertiary)]'>
                        · 默认 {weightText(DEFAULT_PLAN_WEIGHTS[family])}
                      </span>
                    ) : null}
                  </div>
                  {v == null ? (
                    <p className='text-[11px] text-destructive'>
                      请填 0 到 {PLAN_WEIGHT_MAX} 之间的数
                    </p>
                  ) : eq != null && base ? (
                    <p className='truncate text-[11px]'>
                      {family === 'fable' ? '7 天' : '5 小时'} {usd(base)} 用满
                      ≈ {label} 原价 {usd(eq)}
                    </p>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {anyAuto ? (
        <Collapsible className='rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground'>
          <CollapsibleTrigger className='flex w-full items-center gap-1 font-medium text-foreground hover:underline'>
            <Info className='size-3.5' /> 「对齐套餐类型」的总额怎么算
          </CollapsibleTrigger>
          <CollapsibleContent className='mt-2 space-y-1.5 leading-relaxed'>
            <p>
              同一套餐类型(如 Team
              高级)的账号官方额度相同。网关记下每个号每个窗口里「用量第一次到
              1%、2%、3%…」时已经花了多少钱,两两之间的斜率就是「每 1%
              额度值多少美元」。
            </p>
            <p>
              每个窗口取这些斜率的(按跨度加权)中位数,每个号自己最近 7 天(7
              天窗口为 28 天)的多个窗口再取中位数;同类账号之间以额度低的号为准——
              不是所有号都能跑到高额度,五个号分别 $1000 / $1200 / $1100 / $1500
              / $1700 时总额按 $1000。同类 3
              个以上的号时,低于中位数一半的号视为有网关看不到的用量(号主直接用等),不参与。跨度不到
              5 个百分点时给保守的初步值。后台每 10 分钟重算。
            </p>
            <p>
              账号只决定总额。每位成员的窗口从他自己第一次使用开始计时、到点重置,在这个总额内各自计花费。
            </p>
            <p>
              推算不足 $5 或还没推算出来时,总额按 $5
              计,避免数据不足时用不了;推算超过 $5 后按推算金额。
            </p>
            <p>
              Fable:只有带 Fable 周额度的类型(Team 高级)可以对齐,与 5 小时 / 7
              天一样推算。
            </p>
          </CollapsibleContent>
        </Collapsible>
      ) : null}

      <DialogFooter>
        <Button type='button' variant='outline' onClick={onClose}>
          取消
        </Button>
        <Button type='submit' disabled={save.isPending}>
          {save.isPending ? '保存中…' : '保存'}
        </Button>
      </DialogFooter>
    </form>
  )
}
