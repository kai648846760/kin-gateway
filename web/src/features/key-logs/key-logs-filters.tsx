/**
 * 日志页顶部的筛选栏：一行排开——时间（全部 / 今天 / 昨天 / 近 7 天 / 近 30 天 / 自定义）、
 * 计费模型、思考强度、状态，右边「重置」「查询」。窄屏自动折行。
 * 改的是草稿，点「查询」才生效（回到第 1 页），「重置」清空并立即生效。
 * 下拉选项来自这个 Key 自己用过的值（`/api/keylogs/filters`），带次数。
 */
import { useState } from 'react'
import { CalendarIcon, RotateCcw, Search } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useIsMobile } from '@/hooks/use-mobile'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  QUICK_PERIODS,
  detectQuickPeriod,
  formatDate,
  getDateRangeForPeriod,
  parseDate,
  type DateRangeStrings,
  type QuickPeriod,
} from '@/features/logs/filters/time-range'
import { NO_EFFORT, type KeyLogFacets } from './api'
import {
  hasActiveFilters,
  sameFilters,
  type KeyLogFilterState,
} from './filter-state'

const ALL = '__all__'

const PERIOD_LABELS: Record<QuickPeriod, string> = {
  today: '今天',
  yesterday: '昨天',
  last7days: '近 7 天',
  last30days: '近 30 天',
}

function effortLabel(value: string) {
  return value === NO_EFFORT ? '无' : value
}

function statusLabel(value: string | undefined) {
  if (value === 'success') return '成功'
  if (value === 'error') return '失败'
  return value
}

/** 自定义范围按钮上的字：今年的日期省掉年份。 */
function rangeLabel(startDate: string, endDate: string) {
  const year = String(new Date().getFullYear())
  const short = (d: string) => (d.startsWith(`${year}-`) ? d.slice(5) : d)
  return startDate === endDate
    ? short(startDate)
    : `${short(startDate)} 至 ${short(endDate)}`
}

function Count({ n }: { n: number }) {
  return (
    <span className='ml-auto pl-3 text-xs text-muted-foreground tabular-nums'>
      {n.toLocaleString()}
    </span>
  )
}

/** 时间：一组分段按钮 + 自定义日历。按浏览器时区的自然日。 */
function TimeRangeFilter({
  startDate,
  endDate,
  onChange,
}: DateRangeStrings & { onChange: (range: DateRangeStrings) => void }) {
  const isMobile = useIsMobile()
  const [open, setOpen] = useState(false)
  const hasRange = Boolean(startDate && endDate)
  const period = detectQuickPeriod(startDate, endDate)
  const custom = hasRange && !period
  const today = formatDate(new Date())
  const selected =
    startDate && endDate
      ? { from: parseDate(startDate), to: parseDate(endDate) }
      : undefined

  const segment = (
    key: string,
    label: string,
    active: boolean,
    pick: () => void
  ) => (
    <button
      key={key}
      type='button'
      aria-pressed={active}
      onClick={pick}
      className={cn(
        'h-full shrink-0 cursor-pointer rounded-[calc(var(--radius)-4px)] px-2.5 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50',
        active && 'bg-background text-foreground shadow-sm dark:bg-input/60'
      )}
    >
      {label}
    </button>
  )

  return (
    <div className='flex max-w-full min-w-0 flex-wrap items-center gap-2'>
      <div
        role='group'
        aria-label='时间范围'
        title='按浏览器时区的自然日，近 7 天 / 近 30 天含今天'
        className='inline-flex h-8 max-w-full items-center overflow-x-auto rounded-md border border-input bg-muted/60 p-0.5 dark:bg-input/20'
      >
        {segment('all', '全部', !hasRange, () => onChange({}))}
        {QUICK_PERIODS.map((p) =>
          segment(p, PERIOD_LABELS[p], period === p, () =>
            onChange(getDateRangeForPeriod(p))
          )
        )}
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            type='button'
            variant='outline'
            size='sm'
            aria-label='自定义时间范围'
            className={cn(
              'h-8 gap-1.5 px-2.5 font-normal',
              custom
                ? 'border-primary/50 bg-primary/5 text-foreground'
                : 'text-muted-foreground'
            )}
          >
            <CalendarIcon className='size-3.5' />
            <span className='tabular-nums'>
              {custom ? rangeLabel(startDate!, endDate!) : '自定义'}
            </span>
          </Button>
        </PopoverTrigger>
        <PopoverContent className='w-auto p-0' align='start'>
          <Calendar
            mode='range'
            defaultMonth={selected?.from}
            selected={selected}
            numberOfMonths={isMobile ? 1 : 2}
            disabled={{ after: parseDate(today) }}
            onSelect={(range) => {
              if (!range?.from) return
              const start = formatDate(range.from)
              onChange({
                startDate: start,
                endDate: range.to ? formatDate(range.to) : start,
              })
              if (range.to) setOpen(false)
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** 下拉：左边是灰色的名字，右边是选中的值；按钮上不带次数。 */
function FilterSelect({
  label,
  allLabel,
  value,
  display,
  onChange,
  className,
  children,
}: {
  label: string
  allLabel: string
  value: string | undefined
  display?: string
  onChange: (value: string | undefined) => void
  className?: string
  children: React.ReactNode
}) {
  return (
    <Select
      value={value ?? ALL}
      onValueChange={(next) => onChange(next === ALL ? undefined : next)}
    >
      <SelectTrigger
        size='sm'
        aria-label={label}
        className={cn(
          'min-w-0 justify-start gap-1.5 px-2.5 *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1',
          className
        )}
      >
        <span className='shrink-0 text-xs text-muted-foreground'>{label}</span>
        <SelectValue placeholder={allLabel}>
          <span
            className={cn(
              'truncate',
              value ? 'text-foreground' : 'text-muted-foreground'
            )}
          >
            {value ? (display ?? value) : allLabel}
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={ALL}>{allLabel}</SelectItem>
        {children}
      </SelectContent>
    </Select>
  )
}

export function KeyLogsFilterBar({
  filters,
  applied,
  facets,
  onChange,
  onApply,
  onReset,
}: {
  /** 表单里的草稿 */
  filters: KeyLogFilterState
  /** 正在生效的条件（用来判断草稿是否改过） */
  applied: KeyLogFilterState
  facets: KeyLogFacets | undefined
  onChange: (filters: KeyLogFilterState) => void
  onApply: () => void
  onReset: () => void
}) {
  const set = (patch: Partial<KeyLogFilterState>) =>
    onChange({ ...filters, ...patch })
  const models = facets?.models ?? []
  const efforts = facets?.efforts ?? []
  const statuses = facets?.statuses ?? []
  // 选中的值不在选项里（比如选项还没加载完）也要能显示
  const missing = <T,>(list: { value: T }[], value: string | undefined) =>
    value != null &&
    !['success', 'error'].includes(value) &&
    !list.some((item) => String(item.value) === value)
  const dirty = !sameFilters(filters, applied)
  const resettable = hasActiveFilters(filters) || hasActiveFilters(applied)

  return (
    <form
      className='flex flex-wrap items-center gap-2 border-b border-border/50 px-4 py-3'
      aria-label='筛选请求日志'
      onSubmit={(event) => {
        event.preventDefault()
        onApply()
      }}
    >
      <TimeRangeFilter
        startDate={filters.startDate}
        endDate={filters.endDate}
        onChange={(range) =>
          set({ startDate: range.startDate, endDate: range.endDate })
        }
      />
      <FilterSelect
        label='计费模型'
        allLabel='全部'
        value={filters.model}
        onChange={(model) => set({ model })}
        className='w-[230px] max-w-full'
      >
        {models.map((m) => (
          <SelectItem key={m.value} value={m.value}>
            <span className='truncate font-mono text-xs'>{m.value}</span>
            <Count n={m.count} />
          </SelectItem>
        ))}
        {missing(models, filters.model) ? (
          <SelectItem value={filters.model!}>{filters.model}</SelectItem>
        ) : null}
      </FilterSelect>
      <FilterSelect
        label='思考强度'
        allLabel='全部'
        value={filters.effort}
        display={filters.effort ? effortLabel(filters.effort) : undefined}
        onChange={(effort) => set({ effort })}
        className='w-[140px]'
      >
        {efforts.map((e) => (
          <SelectItem key={e.value} value={e.value}>
            {effortLabel(e.value)}
            <Count n={e.count} />
          </SelectItem>
        ))}
        {missing(efforts, filters.effort) ? (
          <SelectItem value={filters.effort!}>
            {effortLabel(filters.effort!)}
          </SelectItem>
        ) : null}
      </FilterSelect>
      <FilterSelect
        label='状态'
        allLabel='全部'
        value={filters.status}
        display={statusLabel(filters.status)}
        onChange={(status) => set({ status })}
        className='w-[120px]'
      >
        <SelectItem value='success'>成功</SelectItem>
        <SelectItem value='error'>失败</SelectItem>
        {statuses.length || missing(statuses, filters.status) ? (
          <>
            <SelectSeparator />
            <SelectGroup>
              <SelectLabel>状态码</SelectLabel>
              {statuses.map((s) => (
                <SelectItem key={s.value} value={String(s.value)}>
                  <span className='font-mono'>{s.value}</span>
                  <Count n={s.count} />
                </SelectItem>
              ))}
              {missing(statuses, filters.status) ? (
                <SelectItem value={filters.status!}>
                  <span className='font-mono'>{filters.status}</span>
                </SelectItem>
              ) : null}
            </SelectGroup>
          </>
        ) : null}
      </FilterSelect>
      <div className='ms-auto flex items-center gap-2'>
        {dirty ? (
          <span className='text-xs text-amber-600 dark:text-amber-400'>
            条件已修改，点「查询」生效
          </span>
        ) : null}
        <Button
          type='button'
          variant='ghost'
          size='sm'
          className='h-8 text-muted-foreground'
          disabled={!resettable}
          onClick={onReset}
        >
          <RotateCcw className='size-3.5' />
          重置
        </Button>
        <Button type='submit' size='sm' className='h-8'>
          <Search className='size-3.5' />
          查询
        </Button>
      </div>
    </form>
  )
}
