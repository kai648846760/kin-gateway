import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  MyPlan,
  MyPlansPayload,
  MyPlanWindow,
  Plan,
  PlanEstimate,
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { meQueryOptions } from '@/features/auth/queries'
import { PlanExpiryLine } from '@/features/plans/plan-expiry-card'
import {
  fableWeight,
  fableWeightText,
  pct,
  planLapseText,
  usd,
  usedRatio,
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

function WindowCell({ st, extra }: { st?: PlanWindowStatus; extra?: string }) {
  const c = windowCellParts(st)
  return (
    <TableCell className='align-top' title={windowSummary(st)}>
      <div
        className={cn(
          'text-sm font-medium tabular-nums',
          c.muted && 'font-normal text-muted-foreground',
          c.warn && 'text-[color:var(--status-warn)]'
        )}
      >
        {c.main}
      </div>
      {c.sub ? (
        <div className='max-w-[15rem] truncate text-xs text-muted-foreground'>
          {c.sub}
        </div>
      ) : null}
      {c.hint ? (
        <div className='max-w-[15rem] truncate text-[11px] text-[color:var(--text-tertiary)]'>
          {c.hint}
        </div>
      ) : null}
      {extra ? (
        <div className='max-w-[15rem] truncate text-[11px] text-muted-foreground'>
          {extra}
        </div>
      ) : null}
    </TableCell>
  )
}

function AdminPlansPage() {
  const queryClient = useQueryClient()
  const plans = useQuery(plansQueryOptions())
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
      description='5 小时 / 7 天 / Fable 三个额度:固定美元上限,或对齐一种账号套餐类型(同类账号的读数一起推算)。多套餐按顺序排队扣减,用户侧只显示百分比。'
      extra={
        <Button onClick={() => setCreating(true)}>
          <Plus className='size-4' /> 新建套餐
        </Button>
      }
    >
      <QueryGate loading={plans.isPending} error={plans.error}>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>名称</TableHead>
              <TableHead>5 小时额度</TableHead>
              <TableHead>7 天额度</TableHead>
              <TableHead>Fable 额度</TableHead>
              <TableHead className='text-right'>成员</TableHead>
              <TableHead>创建</TableHead>
              <TableHead className='text-end'>操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {(plans.data?.items || []).map((plan) => (
              <TableRow key={plan.id}>
                <TableCell className='font-medium'>
                  {plan.name}
                  {plan.notes ? (
                    <p className='text-xs font-normal text-muted-foreground'>
                      {plan.notes}
                    </p>
                  ) : null}
                </TableCell>
                <WindowCell st={plan.windows?.['5h']} />
                <WindowCell st={plan.windows?.['7d']} />
                <WindowCell
                  st={plan.windows?.fable}
                  extra={fableWeightText(fableWeight(plan))}
                />
                <TableCell className='text-right tabular-nums'>
                  {plan.assigned_users ?? 0}
                </TableCell>
                <TableCell className='text-muted-foreground'>
                  {fmtAgo(plan.created_at) || '--'}
                </TableCell>
                {/* 图标按钮:三个文字按钮在 1440 宽下会把操作列挤出表格。 */}
                <TableCell className='text-end whitespace-nowrap'>
                  <Button
                    size='icon'
                    variant='ghost'
                    className='size-8'
                    title='编辑'
                    aria-label={`编辑 ${plan.name}`}
                    onClick={() => setEditing(plan)}
                  >
                    <Pencil className='size-4' />
                  </Button>
                  {plan.mode_5h === 'auto' ||
                  plan.mode_7d === 'auto' ||
                  plan.mode_fable === 'auto' ? (
                    <Button
                      size='icon'
                      variant='ghost'
                      className='size-8'
                      title='重新推算对齐总额'
                      aria-label={`重新校准 ${plan.name}`}
                      onClick={() => setRecalibrating(plan)}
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
                    onClick={() => setRemoving(plan)}
                  >
                    <Trash2 className='size-4' />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </QueryGate>

      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent className='sm:max-w-2xl'>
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
        <DialogContent className='sm:max-w-2xl'>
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
  // Fable 花费在 7 天额度里按几倍扣(每个套餐自己设,默认 3)。
  const [weight, setWeight] = useState(() => String(fableWeight(plan)))
  const weightNum = Number(weight)
  const weightOk =
    weight.trim() !== '' &&
    Number.isFinite(weightNum) &&
    weightNum >= 0 &&
    weightNum <= 100
  const weightShown = fableWeightText(
    weightOk ? Math.round(weightNum * 100) / 100 : fableWeight(plan)
  )
  const setWin = (key: PlanWindowKey, patch: Partial<WindowDraft>) =>
    setW((prev) => ({ ...prev, [key]: { ...prev[key], ...patch } }))
  const anyAuto = (['5h', '7d', 'fable'] as const).some(
    (key) => w[key].mode === 'auto'
  )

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
    fable_7d_weight: Math.round(weightNum * 100) / 100,
  })

  const save = useMutation({
    mutationFn: async () => {
      if (!name.trim()) throw new Error('套餐名称必填')
      if (!weightOk)
        throw new Error('Fable 扣 7 天额度的倍数请填 0 到 100 之间的数')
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
          每个额度可以填固定美元上限,也可以对齐一种账号套餐类型自动推算。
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
            const typeOpt = typeItems.find((t) => t.value === account)
            // 旧套餐按单个账号对齐(升级时会自动迁移成类型,这里只做兜底展示)。
            const legacy = account.startsWith(PLAN_TYPE_PREFIX)
              ? null
              : accountItems.find((a) => a.account_id === account)
            const est = typeOpt
              ? typeOpt.windows?.[key]
              : legacy?.windows?.[key]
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
                      Fable 模型的请求只看本套餐的 7 天额度({weightShown}
                      ),不扣 5 小时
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
                      Fable 请求扣 Fable 额度,同时{weightShown}
                      额度,不扣 5 小时;7 天用满所有模型都停,Fable 用满只停
                      Fable。Fable 和 7 天同一个刷新时间。不含 Fable 的套餐填 0
                    </p>
                  ) : null}
                  {key === 'fable' ? (
                    <div className='flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground'>
                      <Label
                        htmlFor='plan-fable-weight'
                        className='text-xs font-normal text-muted-foreground'
                      >
                        扣 7 天额度的倍数
                      </Label>
                      <Input
                        id='plan-fable-weight'
                        type='number'
                        min={0}
                        max={100}
                        step='0.1'
                        inputMode='decimal'
                        className='h-8 w-20'
                        value={weight}
                        onChange={(e) => setWeight(e.target.value)}
                        aria-label='Fable 扣 7 天额度的倍数'
                        aria-invalid={!weightOk}
                      />
                      <span>
                        倍(Fable 花费 × 倍数 = 扣掉的 7 天额度;0 = 不扣 7
                        天,默认 3)
                      </span>
                    </div>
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
