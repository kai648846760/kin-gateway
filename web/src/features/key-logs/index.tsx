/**
 * 公开的「Key 用量查询」页（`/console#/apikeylogs`）：不登录面板，输入 API Key
 * 看这个 Key 自己的数据。打开后和控制台同一套布局：侧边栏切换总览（统计）
 * 和日志（筛选 + 翻页，`?tab=logs`）。
 * 数据只按这个 Key 取，日志只有 8 列
 * （后端 `src/lib/admin/key-logs.mjs`、`src/lib/db/repos/key-usage.mjs`）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { format } from 'date-fns'
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import type { StatsRange } from '@/types/panel-statistics'
import {
  Clock,
  Coins,
  DollarSign,
  Eye,
  EyeOff,
  KeyRound,
  RefreshCw,
  Search,
  TrendingUp,
} from 'lucide-react'
import { Logo } from '@/assets/logo'
import { ApiError } from '@/lib/api'
import {
  formatCurrency,
  formatDuration,
  formatTokenAmount,
} from '@/lib/usage-format'
import { cn } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { PageHeader } from '@/components/page-header'
import { ThemeSwitch } from '@/components/theme-switch'
import { BentoCard, BentoGrid } from '@/features/statistics/bento'
import { BentoMetricCard } from '@/features/statistics/metric-card'
import {
  statisticsQueryOptions,
  type StatisticsSource,
} from '@/features/statistics/queries'
import { StatisticsChartCard } from '@/features/statistics/statistics-chart-card'
import {
  browserTimeZone,
  percentChange,
} from '@/features/statistics/stats-format'
import {
  clearSession,
  endsSession,
  fetchFacets,
  fetchKey,
  fetchLogs,
  fetchStatistics,
  loadSession,
  openSession,
  retryKeyLogs,
  saveSession,
  type KeyLogsKey,
  type KeyLogsSession,
  type KeyStatistics,
} from './api'
import {
  filtersToQuery,
  hasActiveFilters,
  sameFilters,
  type KeyLogFilterState,
} from './filter-state'
import { KeyLogsFilterBar } from './key-logs-filters'
import { KeyLogsShell } from './key-logs-shell'
import { KeyLogsTable } from './key-logs-table'
import { KEY_STATUS_VIEW } from './key-status'
import type { KeyLogsTab } from './search'

const PAGE_TITLE = 'API Key 用量查询'
/** 查询页的请求不弹全局错误提示：页面自己显示。 */
const SILENT = { silent: true }

function when(iso: string | null): string {
  if (!iso) return '-'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '-' : format(d, 'yyyy-MM-dd HH:mm')
}

export function KeyLogsPage({
  tab,
  onTabChange,
}: {
  /** 当前 Tab（路由从 URL 读）；不传则页面自己记 */
  tab?: KeyLogsTab
  onTabChange?: (tab: KeyLogsTab) => void
} = {}) {
  const queryClient = useQueryClient()
  const [localTab, setLocalTab] = useState<KeyLogsTab>(tab ?? 'overview')
  const activeTab = onTabChange ? (tab ?? 'overview') : localTab
  const changeTab = onTabChange ?? setLocalTab
  const [session, setSession] = useState<KeyLogsSession | null>(() =>
    loadSession()
  )
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const previous = document.title
    document.title = PAGE_TITLE
    return () => {
      document.title = previous
    }
  }, [])

  const exit = useCallback(
    (message = '') => {
      clearSession()
      queryClient.removeQueries({ queryKey: ['keylogs'] })
      setSession(null)
      setNotice(message)
    },
    [queryClient]
  )

  if (session) {
    return (
      <KeyDashboard
        session={session}
        onExit={exit}
        tab={activeTab}
        onTabChange={changeTab}
      />
    )
  }

  return (
    <div className='welcome-theme relative flex min-h-svh flex-col bg-background text-foreground'>
      <div
        aria-hidden
        className='pointer-events-none absolute inset-0 opacity-20 dark:opacity-[0.08]'
        style={{
          background: [
            'radial-gradient(ellipse 50% 45% at 30% 20%, oklch(0.72 0.18 250 / 70%) 0%, transparent 70%)',
            'radial-gradient(ellipse 40% 40% at 75% 60%, oklch(0.70 0.12 280 / 50%) 0%, transparent 70%)',
          ].join(', '),
        }}
      />
      <header className='relative flex h-16 items-center justify-between gap-4 px-4 md:px-6'>
        <div className='flex items-center gap-2.5'>
          <Logo aria-hidden className='size-7' />
          <span className='text-sm font-semibold tracking-tight'>
            Kin Gateway
          </span>
          <span className='hidden text-sm text-muted-foreground sm:inline'>
            · {PAGE_TITLE}
          </span>
        </div>
        <ThemeSwitch />
      </header>
      <main className='relative flex flex-1 flex-col px-4 pb-12 md:px-6'>
        <KeyEntry
          notice={notice}
          onOpened={(next) => {
            saveSession(next)
            setNotice('')
            setSession(next)
          }}
        />
      </main>
    </div>
  )
}

function KeyEntry({
  notice,
  onOpened,
}: {
  notice: string
  onOpened: (session: KeyLogsSession) => void
}) {
  const [value, setValue] = useState('')
  const [show, setShow] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault()
    const key = value.trim()
    if (!key) {
      setError('请输入 API Key。')
      return
    }
    setError('')
    setPending(true)
    try {
      const session = await openSession(key)
      setValue('')
      onOpened(session)
    } catch (err) {
      setError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : '查询失败，请稍后再试。'
      )
    } finally {
      setPending(false)
    }
  }

  return (
    <div className='flex flex-1 items-center justify-center pb-16'>
      <div className='welcome-fade-up w-full max-w-[26rem]'>
        <div className='mb-4 flex size-11 items-center justify-center rounded-xl border bg-card/70'>
          <KeyRound aria-hidden className='size-5 text-primary' />
        </div>
        <h1 className='text-xl font-semibold tracking-tight'>{PAGE_TITLE}</h1>
        <p className='mt-2 text-sm text-muted-foreground'>
          输入 API Key，查看这个 Key 的用量统计和请求日志。
        </p>
        {notice ? (
          <p
            className='mt-4 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-700/60 dark:bg-amber-950/30 dark:text-amber-300'
            role='status'
          >
            {notice}
          </p>
        ) : null}
        <form className='mt-6 space-y-4' onSubmit={onSubmit}>
          <div className='space-y-2'>
            <Label htmlFor='keylogs-key'>API Key</Label>
            <div className='relative'>
              <Input
                id='keylogs-key'
                type={show ? 'text' : 'password'}
                className='h-10 rounded-lg pe-10 font-mono'
                autoComplete='off'
                spellCheck={false}
                placeholder='sk-…'
                autoFocus
                value={value}
                onChange={(e) => setValue(e.target.value)}
              />
              <button
                type='button'
                aria-label={show ? '隐藏 Key' : '显示 Key'}
                onClick={() => setShow((v) => !v)}
                className='absolute inset-y-0 end-0 flex w-10 items-center justify-center rounded-e-lg text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none'
              >
                {show ? (
                  <EyeOff aria-hidden className='size-4' />
                ) : (
                  <Eye aria-hidden className='size-4' />
                )}
              </button>
            </div>
          </div>
          {error ? (
            <p className='text-sm text-destructive' role='alert'>
              {error}
            </p>
          ) : null}
          <Button
            className='h-10 w-full rounded-lg font-medium'
            type='submit'
            disabled={pending}
          >
            <Search aria-hidden className='size-4' />
            {pending ? '查询中…' : '查询'}
          </Button>
          <p className='text-xs text-muted-foreground'>
            同一 IP 输错 3 次，将被禁止查询 24 小时。Key
            只用于本次查询，不会保存在浏览器里。
          </p>
        </form>
      </div>
    </div>
  )
}

function KeyHeader({ info }: { info: KeyLogsKey }) {
  const status = KEY_STATUS_VIEW[info.status] ?? KEY_STATUS_VIEW.active
  return (
    <BentoCard className='p-4 md:p-5'>
      <div className='flex flex-wrap items-center gap-x-3 gap-y-1'>
        <h1 className='text-lg font-semibold tracking-tight'>
          {info.name || '未命名 Key'}
        </h1>
        <span className='font-mono text-sm text-muted-foreground'>
          {info.masked}
        </span>
        <Badge variant='outline' className={status.className}>
          {status.label}
        </Badge>
      </div>
      <dl className='mt-3 flex flex-wrap gap-x-6 gap-y-1 text-xs text-muted-foreground'>
        <div className='flex gap-1'>
          <dt>创建于</dt>
          <dd className='text-foreground tabular-nums'>
            {when(info.created_at)}
          </dd>
        </div>
        <div className='flex gap-1'>
          <dt>最近使用</dt>
          <dd className='text-foreground tabular-nums'>
            {when(info.last_used_at)}
          </dd>
        </div>
        {info.expires_at ? (
          <div className='flex gap-1'>
            <dt>到期</dt>
            <dd className='text-foreground tabular-nums'>
              {when(info.expires_at)}
            </dd>
          </div>
        ) : null}
      </dl>
      {info.status === 'banned' ? (
        <p className='mt-3 text-xs text-destructive'>
          {info.banned_until
            ? `封禁到 ${when(info.banned_until)}`
            : '已永久封禁'}
          {info.ban_reason ? `：${info.ban_reason}` : ''}
        </p>
      ) : null}
    </BentoCard>
  )
}

function ModelsCard({
  models,
}: {
  models: KeyStatistics['models'] | undefined
}) {
  if (!models?.length) return null
  return (
    <BentoCard className='p-4 md:p-5'>
      <h2 className='mb-3 text-sm font-semibold'>模型用量</h2>
      <div className='overflow-x-auto'>
        <table className='w-full text-xs'>
          <thead>
            <tr className='border-b border-border/50 text-muted-foreground'>
              <th className='py-1.5 pr-3 text-left font-medium'>模型</th>
              <th className='px-3 py-1.5 text-right font-medium'>请求</th>
              <th className='px-3 py-1.5 text-right font-medium'>Tokens</th>
              <th className='py-1.5 pl-3 text-right font-medium'>消费</th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => (
              <tr
                key={m.model}
                className='border-b border-border/30 last:border-0'
              >
                <td className='py-1.5 pr-3'>
                  <div className='flex min-w-0 items-center gap-1.5 font-mono'>
                    <ModelVendorIcon modelId={m.model} />
                    <span className='truncate'>{m.model}</span>
                  </div>
                </td>
                <td className='px-3 py-1.5 text-right tabular-nums'>
                  {m.requests.toLocaleString()}
                </td>
                <td className='px-3 py-1.5 text-right tabular-nums'>
                  {formatTokenAmount(m.tokens)}
                </td>
                <td className='py-1.5 pl-3 text-right tabular-nums'>
                  {formatCurrency(m.cost)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </BentoCard>
  )
}

/** 查询凭证失效（Key 被删 / 停用 / IP 被封 / 过期）：回到输入框并说明原因。 */
function useSessionEnd(errors: unknown[], onExit: (message?: string) => void) {
  const ended = errors.find(endsSession)
  useEffect(() => {
    if (ended) onExit(ended.message)
  }, [ended, onExit])
}

function KeyDashboard({
  session,
  onExit,
  tab,
  onTabChange,
}: {
  session: KeyLogsSession
  onExit: (message?: string) => void
  tab: KeyLogsTab
  onTabChange: (tab: KeyLogsTab) => void
}) {
  const token = session.token
  const me = useQuery({
    queryKey: ['keylogs', token, 'me'],
    queryFn: () => fetchKey(token),
    initialData: { key: session.key },
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: false,
    retry: retryKeyLogs,
    meta: SILENT,
  })
  useSessionEnd([me.error], onExit)
  const info = me.data?.key ?? session.key

  return (
    <KeyLogsShell
      title={PAGE_TITLE}
      info={info}
      tab={tab}
      onTabChange={onTabChange}
      onExit={() => onExit()}
    >
      {tab === 'logs' ? (
        <KeyLogsPanel token={token} onExit={onExit} />
      ) : (
        <KeyOverview
          token={token}
          info={info}
          onExit={onExit}
          onOpenLogs={() => onTabChange('logs')}
        />
      )}
    </KeyLogsShell>
  )
}

/** 总览：指标卡、使用统计图、模型用量。 */
function KeyOverview({
  token,
  info,
  onExit,
  onOpenLogs,
}: {
  token: string
  info: KeyLogsKey
  onExit: (message?: string) => void
  onOpenLogs: () => void
}) {
  const [tz] = useState(browserTimeZone)
  const [range, setRange] = useState<StatsRange>('today')

  const source = useMemo<StatisticsSource>(
    () => ({
      key: ['keylogs', token, 'statistics'],
      load: (r, dimension, zone) => fetchStatistics(token, r, dimension, zone),
      refetchInterval: 15_000,
      retry: retryKeyLogs,
      meta: SILENT,
    }),
    [token]
  )
  const statsQuery = useQuery(
    statisticsQueryOptions(range, 'model', tz, source)
  )
  useSessionEnd([statsQuery.error], onExit)
  const stats = statsQuery.isPlaceholderData
    ? undefined
    : (statsQuery.data as KeyStatistics | undefined)

  const totals = stats?.totals
  const previous = stats?.previous
  const compareLabel = range === 'today' ? '较昨日同期' : '较上一周期'
  const compare = (cur?: number | null, prev?: number | null) => {
    const value = percentChange(cur, prev)
    return value == null ? undefined : [{ value, label: compareLabel }]
  }

  return (
    // 铺满内容区：大屏上不留两边空白（和日志页一致）
    <PageHeader
      title='总览'
      description='这个 Key 的用量统计，按浏览器时区'
      fluid
    >
      <div className='space-y-6'>
        <KeyHeader info={info} />
        <BentoGrid>
          <BentoMetricCard
            title='请求数'
            value={totals ? totals.requests : null}
            formatter={(v) => Math.round(v).toLocaleString()}
            icon={TrendingUp}
            accentColor='blue'
            className='min-h-[120px]'
            comparisons={compare(totals?.requests, previous?.requests)}
          />
          <BentoMetricCard
            title='消费'
            value={totals ? totals.cost : null}
            formatter={(v) => formatCurrency(v)}
            icon={DollarSign}
            accentColor='amber'
            className='min-h-[120px]'
            comparisons={compare(totals?.cost, previous?.cost)}
          />
          <BentoMetricCard
            title='Tokens'
            value={totals ? totals.tokens : null}
            formatter={(v) => formatTokenAmount(Math.round(v))}
            icon={Coins}
            accentColor='purple'
            className='min-h-[120px]'
            comparisons={compare(totals?.tokens, previous?.tokens)}
          />
          <BentoMetricCard
            title='平均响应时间'
            value={totals?.avgDurationMs ?? null}
            formatter={(v) => formatDuration(Math.round(v))}
            icon={Clock}
            accentColor='emerald'
            className='min-h-[120px]'
            comparisons={compare(
              totals?.avgDurationMs,
              previous?.avgDurationMs
            )}
            invertSentiment
          />
        </BentoGrid>
        {totals && totals.requests > 0 ? (
          <p className='-mt-3 text-xs text-muted-foreground'>
            失败 {totals.errors.toLocaleString()} 次 · 缓存命中率{' '}
            {(totals.cacheHitRate * 100).toFixed(1)}% · 消费按实际扣费计 ·{' '}
            <button
              type='button'
              className='text-primary underline-offset-4 hover:underline'
              onClick={onOpenLogs}
            >
              查看请求日志
            </button>
          </p>
        ) : null}

        <StatisticsChartCard
          dimensions={['model']}
          tz={tz}
          range={range}
          onRangeChange={setRange}
          source={source}
        />

        <ModelsCard models={stats?.models} />
      </div>
    </PageHeader>
  )
}

const DEFAULT_PAGE_SIZE = 50

/** 日志：顶部筛选（查询 / 重置）、合计、8 列表格、底部翻页。 */
function KeyLogsPanel({
  token,
  onExit,
}: {
  token: string
  onExit: (message?: string) => void
}) {
  const [draft, setDraft] = useState<KeyLogFilterState>({})
  const [applied, setApplied] = useState<KeyLogFilterState>({})
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const topRef = useRef<HTMLDivElement>(null)
  const query = useMemo(() => filtersToQuery(applied), [applied])

  const facets = useQuery({
    queryKey: ['keylogs', token, 'facets'],
    queryFn: () => fetchFacets(token),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: retryKeyLogs,
    meta: SILENT,
  })
  const logs = useQuery({
    queryKey: ['keylogs', token, 'logs', { page, pageSize, ...query }],
    queryFn: () => fetchLogs(token, { page, pageSize, ...query }),
    placeholderData: keepPreviousData,
    // 只有停在第 1 页时自动刷新：翻到后面时不让行跟着新请求挪位置
    refetchInterval: page === 1 ? 15_000 : false,
    refetchOnWindowFocus: false,
    retry: retryKeyLogs,
    meta: SILENT,
  })
  useSessionEnd([facets.error, logs.error], onExit)

  const data = logs.data
  // 页码超出（比如筛选后变少了）：服务器给的是最后一页，跟着改
  useEffect(() => {
    if (data && !logs.isPlaceholderData && data.page !== page)
      setPage(data.page)
  }, [data, logs.isPlaceholderData, page])

  const goPage = (next: number) => {
    setPage(next)
    const top = topRef.current?.getBoundingClientRect().top
    if (top != null && top < 0)
      topRef.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }
  const apply = () => {
    if (sameFilters(draft, applied) && page === 1) void logs.refetch()
    setApplied(draft)
    setPage(1)
  }
  const reset = () => {
    setDraft({})
    setApplied({})
    setPage(1)
  }

  const filtered = hasActiveFilters(applied)
  const errorText =
    logs.error && !endsSession(logs.error)
      ? logs.error instanceof Error
        ? logs.error.message
        : '加载失败'
      : null

  const refreshing = logs.isFetching && !logs.isPlaceholderData

  return (
    <PageHeader
      title='请求日志'
      description='这个 Key 的请求，最新的在前'
      fluid
      extra={
        <Button
          type='button'
          variant='outline'
          size='sm'
          className='h-8'
          onClick={() => {
            void logs.refetch()
            void facets.refetch()
          }}
          disabled={refreshing || logs.isLoading}
        >
          <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
          刷新
        </Button>
      }
    >
      <div ref={topRef} className='scroll-mt-16'>
        <KeyLogsTable
          className={cn(logs.isLoading && 'min-h-[200px]')}
          rows={data?.items ?? []}
          loading={logs.isLoading}
          error={errorText}
          stale={logs.isPlaceholderData}
          filtered={filtered}
          toolbar={
            <KeyLogsFilterBar
              filters={draft}
              applied={applied}
              facets={facets.data}
              onChange={setDraft}
              onApply={apply}
              onReset={reset}
            />
          }
          summary={
            data ? (
              // 新条件的数据没回来前，别把上一份的数字标成「筛选结果」
              <div
                className={cn(
                  'flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-border/50 px-4 py-2 text-xs text-muted-foreground transition-opacity',
                  logs.isPlaceholderData && 'opacity-60'
                )}
                aria-busy={logs.isPlaceholderData || undefined}
              >
                <span>
                  {logs.isPlaceholderData
                    ? '查询中…'
                    : filtered
                      ? '筛选结果'
                      : '全部请求'}
                </span>
                <span>
                  请求{' '}
                  <b className='font-semibold text-foreground tabular-nums'>
                    {data.total.toLocaleString()}
                  </b>{' '}
                  次
                </span>
                <span>
                  消费{' '}
                  <b className='font-semibold text-foreground tabular-nums'>
                    {formatCurrency(data.summary?.cost ?? 0)}
                  </b>
                </span>
                <span>
                  Tokens{' '}
                  <b className='font-semibold text-foreground tabular-nums'>
                    {formatTokenAmount(data.summary?.tokens ?? 0)}
                  </b>
                </span>
              </div>
            ) : null
          }
          pagination={
            data
              ? {
                  page,
                  // 换每页条数时旧数据还在：页数按当前条数现算，别用上一份的
                  pages: Math.max(1, Math.ceil(data.total / pageSize)),
                  total: data.total,
                  pageSize,
                  onPageChange: goPage,
                  onPageSizeChange: (size) => {
                    setPageSize(size)
                    setPage(1)
                  },
                }
              : null
          }
        />
      </div>
    </PageHeader>
  )
}
