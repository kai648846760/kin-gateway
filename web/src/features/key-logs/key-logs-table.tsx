import { useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Loader2,
} from 'lucide-react'
import {
  calculateOutputRate,
  formatCurrency,
  formatDuration,
  formatTokenAmount,
} from '@/lib/usage-format'
import { cn, getPageNumbers } from '@/lib/utils'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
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
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { StatusBadge, ThinkingEffortBadge } from '@/features/logs/log-cells'
import { cacheWriteSplit } from '@/features/logs/log-display'
import { RelativeTime } from '@/features/logs/relative-time'
import type { KeyLogRow } from './api'

const TTL_BADGE =
  'text-[10px] leading-tight px-1 bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/30 dark:text-blue-300 dark:border-blue-800'

/** 查询页的日志列：时间、计费模型、思考强度、Tokens、缓存、成本、性能、状态。 */
const KEY_LOG_COLUMNS = [
  '时间',
  '计费模型',
  '思考强度',
  'Tokens',
  '缓存',
  '成本',
  '性能',
  '状态',
] as const

function KeyLogTableRow({ row }: { row: KeyLogRow }) {
  const cache = cacheWriteSplit({
    total: row.cacheCreationInputTokens,
    fiveM: row.cacheCreation5mInputTokens,
    oneH: row.cacheCreation1hInputTokens,
    ttl: row.cacheTtlApplied,
  })
  const rate = calculateOutputRate(row.outputTokens, row.generationMs)
  return (
    <TableRow className='font-mono text-xs'>
      <TableCell className='whitespace-nowrap'>
        <RelativeTime date={row.createdAt} fallback='-' />
      </TableCell>
      <TableCell className='max-w-[260px]'>
        <div className='flex min-w-0 items-center gap-1.5'>
          {row.model ? <ModelVendorIcon modelId={row.model} /> : null}
          <span className='truncate' title={row.model ?? undefined}>
            {row.model || '-'}
          </span>
        </div>
      </TableCell>
      <TableCell>
        {row.reasoningEffort ? (
          <ThinkingEffortBadge effort={row.reasoningEffort} />
        ) : (
          <span className='text-muted-foreground'>-</span>
        )}
      </TableCell>
      <TableCell className='text-right'>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <div className='flex cursor-help flex-col items-end leading-tight tabular-nums'>
              <span>{formatTokenAmount(row.inputTokens)}</span>
              <span className='text-muted-foreground'>
                {formatTokenAmount(row.outputTokens)}
              </span>
            </div>
          </TooltipTrigger>
          <TooltipContent align='end' className='space-y-1 text-xs'>
            <div>输入: {formatTokenAmount(row.inputTokens)}</div>
            <div>输出: {formatTokenAmount(row.outputTokens)}</div>
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className='text-right'>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <div className='flex cursor-help flex-col items-end leading-tight tabular-nums'>
              <div className='flex items-center gap-1'>
                {row.cacheTtlApplied ? (
                  <Badge variant='outline' className={TTL_BADGE}>
                    {row.cacheTtlApplied}
                  </Badge>
                ) : null}
                <span>{formatTokenAmount(row.cacheCreationInputTokens)}</span>
              </div>
              <span className='text-muted-foreground'>
                {formatTokenAmount(row.cacheReadInputTokens)}
              </span>
            </div>
          </TooltipTrigger>
          <TooltipContent align='end' className='space-y-1 text-xs'>
            <div className='font-medium'>缓存写入</div>
            <div className='pl-2'>5m: {formatTokenAmount(cache.fiveM)}</div>
            <div className='pl-2'>1h: {formatTokenAmount(cache.oneH)}</div>
            <div className='mt-1 font-medium'>缓存读取</div>
            <div className='pl-2'>
              {formatTokenAmount(row.cacheReadInputTokens)}
            </div>
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell className='text-right whitespace-nowrap tabular-nums'>
        {row.costUsd == null ? '-' : formatCurrency(row.costUsd, 6)}
      </TableCell>
      <TableCell className='text-right'>
        <Tooltip delayDuration={250}>
          <TooltipTrigger asChild>
            <div className='flex cursor-help flex-col items-end leading-tight tabular-nums'>
              <span>{formatDuration(row.durationMs)}</span>
              {row.ttftMs != null && row.ttftMs > 0 ? (
                <span className='text-[10px] text-muted-foreground'>
                  TTFT {formatDuration(row.ttftMs)}
                </span>
              ) : null}
              {rate != null ? (
                <span className='text-[10px] text-muted-foreground'>
                  {rate.toFixed(0)} tok/s
                </span>
              ) : null}
            </div>
          </TooltipTrigger>
          <TooltipContent align='end' className='space-y-1 text-xs'>
            <div>总耗时: {formatDuration(row.durationMs)}</div>
            {row.ttftMs != null ? (
              <div>首 Token 时间（TTFT）: {formatDuration(row.ttftMs)}</div>
            ) : null}
            {row.generationMs != null && row.generationMs > 0 ? (
              <div>输出时间（含推理）: {formatDuration(row.generationMs)}</div>
            ) : null}
            {rate != null ? <div>输出速率: {rate.toFixed(1)} tok/s</div> : null}
          </TooltipContent>
        </Tooltip>
      </TableCell>
      <TableCell>
        <StatusBadge statusCode={row.statusCode} />
      </TableCell>
    </TableRow>
  )
}

const PAGE_SIZES = [20, 50, 100] as const

export type KeyLogsPaginationProps = {
  page: number
  pages: number
  total: number
  pageSize: number
  onPageChange: (page: number) => void
  onPageSizeChange: (size: number) => void
}

/** 底部翻页：总条数、每页条数、首页 / 上一页 / 页码 / 下一页 / 末页，页数多时可跳页。 */
export function KeyLogsPagination({
  page,
  pages,
  total,
  pageSize,
  onPageChange,
  onPageSizeChange,
}: KeyLogsPaginationProps) {
  const [jump, setJump] = useState('')
  const go = (n: number) => {
    const target = Math.min(pages, Math.max(1, Math.floor(n)))
    if (Number.isFinite(target) && target !== page) onPageChange(target)
  }
  return (
    <div className='flex flex-col gap-3 border-t border-border/50 px-4 py-3 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between'>
      <div className='flex flex-wrap items-center gap-x-3 gap-y-2'>
        <span className='tabular-nums'>
          显示第 {((page - 1) * pageSize + 1).toLocaleString()}–
          {Math.min(total, page * pageSize).toLocaleString()} 条，共{' '}
          {total.toLocaleString()} 条
        </span>
        <div className='flex items-center gap-1.5'>
          <span>每页</span>
          <Select
            value={String(pageSize)}
            onValueChange={(v) => onPageSizeChange(Number(v))}
          >
            <SelectTrigger size='sm' className='w-[72px]' aria-label='每页条数'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent side='top'>
              {PAGE_SIZES.map((n) => (
                <SelectItem key={n} value={String(n)}>
                  {n}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span>条</span>
        </div>
      </div>
      <nav aria-label='翻页' className='flex flex-wrap items-center gap-1'>
        <Button
          type='button'
          variant='outline'
          size='icon'
          className='size-8'
          aria-label='第一页'
          title='第一页'
          disabled={page <= 1}
          onClick={() => go(1)}
        >
          <ChevronsLeft className='h-4 w-4' />
        </Button>
        <Button
          type='button'
          variant='outline'
          size='icon'
          className='size-8'
          aria-label='上一页'
          title='上一页'
          disabled={page <= 1}
          onClick={() => go(page - 1)}
        >
          <ChevronLeft className='h-4 w-4' />
        </Button>
        {getPageNumbers(page, pages).map((n, i) =>
          n === '...' ? (
            <span key={`gap-${i}`} className='px-1' aria-hidden>
              …
            </span>
          ) : (
            <Button
              key={n}
              type='button'
              variant={n === page ? 'default' : 'outline'}
              size='sm'
              className='h-8 min-w-8 px-2 tabular-nums'
              aria-label={`第 ${n} 页`}
              aria-current={n === page ? 'page' : undefined}
              onClick={() => go(Number(n))}
            >
              {n}
            </Button>
          )
        )}
        <Button
          type='button'
          variant='outline'
          size='icon'
          className='size-8'
          aria-label='下一页'
          title='下一页'
          disabled={page >= pages}
          onClick={() => go(page + 1)}
        >
          <ChevronRight className='h-4 w-4' />
        </Button>
        <Button
          type='button'
          variant='outline'
          size='icon'
          className='size-8'
          aria-label='最后一页'
          title='最后一页'
          disabled={page >= pages}
          onClick={() => go(pages)}
        >
          <ChevronsRight className='h-4 w-4' />
        </Button>
        {pages > 5 ? (
          <form
            className='ml-1 flex items-center gap-1'
            onSubmit={(e) => {
              e.preventDefault()
              const n = Number(jump)
              if (jump && Number.isFinite(n)) go(n)
              setJump('')
            }}
          >
            <span>跳至</span>
            <Input
              type='number'
              inputMode='numeric'
              min={1}
              max={pages}
              value={jump}
              onChange={(e) => setJump(e.target.value)}
              className='h-8 w-16 px-2 text-xs'
              aria-label='跳到第几页'
            />
            <span>页</span>
          </form>
        ) : null}
      </nav>
    </div>
  )
}

export function KeyLogsTable({
  rows,
  loading,
  error,
  stale = false,
  filtered = false,
  toolbar,
  summary,
  pagination,
  className,
}: {
  rows: KeyLogRow[]
  loading: boolean
  error: string | null
  /** 正在换页 / 换筛选：先显示上一份数据并调暗 */
  stale?: boolean
  /** 有筛选条件（空结果的提示不同） */
  filtered?: boolean
  /** 表头上方的筛选栏 */
  toolbar?: React.ReactNode
  /** 筛选栏和表格之间的合计行 */
  summary?: React.ReactNode
  pagination?: KeyLogsPaginationProps | null
  className?: string
}) {
  return (
    <section
      className={cn(
        'overflow-hidden rounded-lg border border-border/60 bg-card',
        className
      )}
      aria-label='请求日志'
    >
      {toolbar}
      {summary}
      {loading ? (
        <div className='flex items-center justify-center py-12 text-muted-foreground'>
          <Loader2 className='h-5 w-5 animate-spin' />
          <span className='ml-2 text-sm'>加载中…</span>
        </div>
      ) : error && !rows.length ? (
        <div className='py-10 text-center text-sm text-destructive'>
          {error}
        </div>
      ) : !rows.length ? (
        <div className='py-10 text-center text-sm text-muted-foreground'>
          {filtered ? '没有符合筛选条件的请求' : '这个 Key 还没有请求记录'}
        </div>
      ) : (
        <div
          className={cn('transition-opacity', stale && 'opacity-60')}
          aria-busy={stale || undefined}
        >
          <Table density='compact'>
            <TableHeader>
              <TableRow>
                {KEY_LOG_COLUMNS.map((label) => (
                  <TableHead
                    key={label}
                    className={cn(
                      'text-[11px] whitespace-nowrap',
                      ['Tokens', '缓存', '成本', '性能'].includes(label) &&
                        'text-right'
                    )}
                  >
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <KeyLogTableRow key={row.id} row={row} />
              ))}
            </TableBody>
          </Table>
          {error ? (
            <p className='px-4 pt-2 text-xs text-destructive'>{error}</p>
          ) : null}
        </div>
      )}
      {pagination && !loading && pagination.total > 0 ? (
        <KeyLogsPagination {...pagination} />
      ) : null}
    </section>
  )
}
