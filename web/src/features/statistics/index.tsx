import { useRef, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { VIEW_DESCRIPTIONS, VIEW_TITLES } from '@/config/nav'
import type { LeaderboardScope, StatsDimension } from '@/types/panel-statistics'
import { Activity, Clock, DollarSign, TrendingUp } from 'lucide-react'
import { formatCurrency, formatDuration } from '@/lib/usage-format'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { meQueryOptions } from '@/features/auth/queries'
import { BentoGrid } from './bento'
import { LeaderboardCard } from './leaderboard-card'
import { LeaderboardSection } from './leaderboard-section'
import { LiveSessionsPanel } from './live-sessions-panel'
import { BentoMetricCard } from './metric-card'
import { usageOverviewQueryOptions } from './queries'
import { StatisticsChartCard } from './statistics-chart-card'
import { browserTimeZone, percentChange } from './stats-format'
import { Link } from '@tanstack/react-router'
import { plansQueryOptions } from '@/features/plans/queries'
import { planLapseText, remainingPctText } from '@/features/plans/plan-format'
import { TenantUsage } from './tenant-usage'
import type { MyPlan, MyPlansPayload } from '@/types/plans'

/** 租户统计页顶部的套餐卡:替代旧「可用 VM」口径,展示各套餐剩余百分比并链接到套餐页。 */
function TenantPlansCard() {
  const plans = useQuery(plansQueryOptions())
  const items = (plans.data?.items ?? []) as unknown as MyPlan[]
  const lapse = (plans.data as MyPlansPayload | undefined)?.lapse ?? null
  return (
    <div className='rounded-lg border p-4'>
      <div className='mb-2 flex items-center justify-between'>
        <h3 className='text-sm font-medium'>可用套餐</h3>
        <Link to='/plans' className='text-xs text-primary hover:underline'>
          查看用量详情
        </Link>
      </div>
      {items.length === 0 && lapse ? (
        <p className='text-xs text-destructive'>
          {planLapseText(lapse)},请求会被拒绝,请联系管理员续期。
        </p>
      ) : items.length === 0 ? (
        <p className='text-xs text-muted-foreground'>还没有分配套餐。</p>
      ) : (
        <ul className='space-y-1 text-xs'>
          {items.map((p) => (
            <li key={p.id} className='flex flex-wrap gap-x-3 tabular-nums'>
              <span className='font-medium'>{p.name}</span>
              <span className='text-muted-foreground'>5h {remainingPctText(p.windows?.['5h'])}</span>
              <span className='text-muted-foreground'>7d {remainingPctText(p.windows?.['7d'])}</span>
              {p.windows?.fable && p.windows.fable.mode !== 'off' ? (
                <span className='text-muted-foreground'>Fable {remainingPctText(p.windows.fable)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const ADMIN_DIMENSIONS: StatsDimension[] = ['user', 'key', 'model', 'vm']
const USER_DIMENSIONS: StatsDimension[] = ['key', 'model']

const ADMIN_CARDS: { scope: LeaderboardScope; title: string }[] = [
  { scope: 'user', title: '用户排行' },
  { scope: 'vm', title: '虚拟机排行' },
  { scope: 'model', title: '模型排行' },
]
const USER_CARDS: { scope: LeaderboardScope; title: string }[] = [
  { scope: 'key', title: '密钥排行' },
  { scope: 'model', title: '模型排行' },
]
const CARD_ACCENTS = ['primary', 'purple', 'blue'] as const

export function StatisticsPage() {
  const me = useQuery(meQueryOptions())
  return (
    <PageHeader
      title={VIEW_TITLES.statistics}
      description={VIEW_DESCRIPTIONS.statistics}
    >
      <QueryGate loading={me.isLoading} error={me.error}>
        <StatisticsDashboard isUser={me.data?.role === 'user'} />
      </QueryGate>
    </PageHeader>
  )
}

function StatisticsDashboard({ isUser }: { isUser: boolean }) {
  const [tz] = useState(browserTimeZone)
  const dimensions = isUser ? USER_DIMENSIONS : ADMIN_DIMENSIONS
  const cards = isUser ? USER_CARDS : ADMIN_CARDS
  const boardScopes = cards.map((card) => card.scope)
  const [boardScope, setBoardScope] = useState<LeaderboardScope>(boardScopes[0])
  const boardRef = useRef<HTMLDivElement>(null)
  const overviewQuery = useQuery(usageOverviewQueryOptions(tz))
  const overview = overviewQuery.data

  const openBoard = (scope: LeaderboardScope) => {
    setBoardScope(scope)
    boardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  }

  const vsYesterday = (value: number | null) =>
    value == null ? undefined : [{ value, label: '较昨日同期' }]
  const durationChange = percentChange(
    overview?.todayAvgDurationMs,
    overview?.yesterdayAvgDurationMs
  )

  return (
    <div className='space-y-6'>
      <BentoGrid>
        <BentoMetricCard
          title='活跃 Session'
          value={overview ? overview.activeSessions : null}
          formatter={(v) => Math.round(v).toLocaleString()}
          icon={Activity}
          accentColor='emerald'
          className='min-h-[120px]'
          comparisons={
            overview?.rpm == null
              ? undefined
              : [{ value: overview.rpm, label: 'RPM', isPercentage: false }]
          }
        />
        <BentoMetricCard
          title='今日请求'
          value={overview ? overview.todayRequests : null}
          formatter={(v) => Math.round(v).toLocaleString()}
          icon={TrendingUp}
          accentColor='blue'
          className='min-h-[120px]'
          comparisons={vsYesterday(
            percentChange(overview?.todayRequests, overview?.yesterdayRequests)
          )}
        />
        <BentoMetricCard
          title='今日消费 · 官方价'
          value={overview ? overview.todayCost : null}
          formatter={(v) => formatCurrency(v)}
          icon={DollarSign}
          accentColor='amber'
          className='min-h-[120px]'
          comparisons={vsYesterday(
            percentChange(overview?.todayCost, overview?.yesterdayCost)
          )}
        />
        <BentoMetricCard
          title='平均响应时间'
          value={overview?.todayAvgDurationMs ?? null}
          formatter={(v) => formatDuration(Math.round(v))}
          icon={Clock}
          accentColor='purple'
          className='min-h-[120px]'
          // 响应时间变短是好事：保留下降箭头，只把颜色反过来。
          comparisons={vsYesterday(durationChange)}
          invertSentiment
        />
      </BentoGrid>

      {isUser ? <TenantUsage tz={tz} /> : null}

      {isUser ? <TenantPlansCard /> : null}

      <StatisticsChartCard dimensions={dimensions} tz={tz} />

      <div className='grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_280px]'>
        {cards.map((card, index) => (
          <LeaderboardCard
            key={card.scope}
            title={card.title}
            scope={card.scope}
            tz={tz}
            accentColor={CARD_ACCENTS[index]}
            onViewAll={() => openBoard(card.scope)}
          />
        ))}
        <LiveSessionsPanel className='min-h-[280px]' />
      </div>

      <div ref={boardRef} className='scroll-mt-20'>
        <LeaderboardSection
          scopes={boardScopes}
          tz={tz}
          scope={boardScope}
          onScopeChange={setBoardScope}
          entryLimit={isUser ? 100 : undefined}
        />
      </div>
    </div>
  )
}
