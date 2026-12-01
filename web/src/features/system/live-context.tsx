import { useState, type ReactNode } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { ChevronRight, Gauge, Loader2 } from 'lucide-react'
import { api } from '@/lib/api'
import { cn } from '@/lib/utils'
import { isAgentCliVm, slotDisplayTitle } from '@/lib/vm-kind'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { testModelsQueryOptions } from '@/features/vm/queries'
import {
  categoryLabel,
  fmtTokenCount,
  isSentKind,
  kindLabel,
  type ContextRow,
  type NativeContextReport,
} from './native-context'

// Radix Select cannot hold an empty value, so "let the CLI pick" needs a sentinel.
const CLI_DEFAULT_MODEL = '__cli_default__'
const PREFERRED_MODEL = 'claude-sonnet-5-5'

export function LiveContextCard() {
  const dash = useQuery(dashboardQueryOptions())
  // 这里量的是 Claude Code 的上下文；Codex / agy 槽走自己的 CLI，不能拿 Claude 口径测。
  const slots = (dash.data?.vms || []).filter(
    (vm) => !isAgentCliVm(vm) && vm.has_token
  )
  const [pickedSlot, setPickedSlot] = useState('')
  const vmId = slots.some((vm) => vm.id === pickedSlot)
    ? pickedSlot
    : (slots.find((vm) => vm.status === 'running') || slots[0])?.id || ''

  const models = useQuery(testModelsQueryOptions(vmId))
  const modelIds = [
    ...new Set(
      (models.data?.items || models.data?.models || [])
        .map((item) => item.id)
        .filter((id) => id.startsWith('claude'))
    ),
  ]
  const [pickedModel, setPickedModel] = useState('')
  const model =
    pickedModel === CLI_DEFAULT_MODEL || modelIds.includes(pickedModel)
      ? pickedModel
      : modelIds.includes(PREFERRED_MODEL)
        ? PREFERRED_MODEL
        : CLI_DEFAULT_MODEL

  const [system, setSystem] = useState('')
  const measure = useMutation({
    mutationFn: () =>
      api<NativeContextReport>('/api/panel/system/context', {
        method: 'POST',
        body: JSON.stringify({
          vm_id: vmId,
          model: model === CLI_DEFAULT_MODEL ? '' : model,
          system,
        }),
      }),
  })

  return (
    <Card className='gap-4 py-4'>
      <CardHeader className='px-4'>
        <CardTitle className='flex items-center gap-2 text-base'>
          <Gauge className='size-4 text-muted-foreground' aria-hidden />
          实时测量
        </CardTitle>
        <CardDescription>
          在槽里运行官方 CLI 的 <code className='font-mono'>/context</code>
          ，启动参数和真实请求一致。不调用模型，不消耗额度。
        </CardDescription>
      </CardHeader>
      <CardContent className='space-y-4 px-4'>
        <div className='grid gap-3 sm:grid-cols-2'>
          <div className='space-y-1.5'>
            <Label htmlFor='context-slot'>槽位</Label>
            <Select
              value={vmId}
              onValueChange={setPickedSlot}
              disabled={!slots.length}
            >
              <SelectTrigger id='context-slot' className='w-full'>
                <SelectValue
                  placeholder={dash.isLoading ? '加载中…' : '没有 Claude 槽位'}
                />
              </SelectTrigger>
              <SelectContent>
                {slots.map((vm) => (
                  <SelectItem key={vm.id} value={vm.id}>
                    {slotDisplayTitle(vm)}
                    {vm.status !== 'running' ? '（未运行）' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className='space-y-1.5'>
            <Label htmlFor='context-model'>模型</Label>
            <Select value={model} onValueChange={setPickedModel}>
              <SelectTrigger id='context-model' className='w-full'>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={CLI_DEFAULT_MODEL}>CLI 默认</SelectItem>
                {modelIds.map((id) => (
                  <SelectItem key={id} value={id}>
                    {id}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className='space-y-1.5'>
          <Label htmlFor='context-system'>客户端 system（可选）</Label>
          <Textarea
            id='context-system'
            value={system}
            onChange={(event) => setSystem(event.target.value)}
            placeholder='粘一段客户端会发的 system，按真实请求的方式追加，看它占多少 token'
            className='min-h-20 font-mono text-xs'
          />
        </div>
        <Button
          onClick={() => measure.mutate()}
          disabled={!vmId || measure.isPending}
        >
          {measure.isPending ? (
            <Loader2 className='size-4 animate-spin' aria-hidden />
          ) : (
            <Gauge className='size-4' aria-hidden />
          )}
          {measure.isPending ? '测量中…' : '运行 /context'}
        </Button>

        {measure.error ? (
          <p className='text-sm text-destructive'>{measure.error.message}</p>
        ) : null}
        {measure.data ? <ContextReport report={measure.data} /> : null}
      </CardContent>
    </Card>
  )
}

function ContextReport({ report }: { report: NativeContextReport }) {
  const sent = report.categories.filter((row) => isSentKind(row.kind))
  const largest = Math.max(1, ...sent.map((row) => row.tokens))
  const measuredAt = new Date(report.measured_at)
  return (
    <div className='space-y-4 border-t pt-4'>
      <div className='space-y-1'>
        <div className='flex flex-wrap items-baseline gap-x-2 gap-y-1'>
          <span className='text-2xl font-semibold tabular-nums'>
            {fmtTokenCount(report.total_tokens)}
          </span>
          <span className='text-sm text-muted-foreground'>
            tokens，每个新会话固定携带
          </span>
        </div>
        {report.context_window ? (
          <p className='text-xs text-muted-foreground tabular-nums'>
            占上下文 {fmtTokenCount(report.context_window)} 的{' '}
            {report.percentage ?? 0}%；「用到才发」的部分不计入
          </p>
        ) : null}
      </div>
      <div className='flex flex-wrap items-center gap-1.5 text-xs'>
        {report.model ? (
          <Badge variant='secondary' className='font-mono'>
            {report.model}
          </Badge>
        ) : null}
        {report.claude_code_version ? (
          <Badge variant='outline'>
            Claude Code {report.claude_code_version}
          </Badge>
        ) : null}
        {report.permission_mode ? (
          <Badge variant='outline' className='font-mono'>
            {report.permission_mode}
          </Badge>
        ) : null}
        <span className='text-muted-foreground'>
          {report.vm_name || report.vm_id} ·{' '}
          {Number.isNaN(measuredAt.getTime())
            ? report.measured_at
            : measuredAt.toLocaleTimeString()}
        </span>
      </div>

      <ul className='space-y-2.5'>
        {report.categories.map((row) => {
          const bar = isSentKind(row.kind)
          return (
            <li key={row.name} className='space-y-1'>
              <div className='flex items-center gap-2 text-sm'>
                <span
                  className={cn(
                    'min-w-0 flex-1 truncate',
                    !bar && 'text-muted-foreground'
                  )}
                >
                  {categoryLabel(row.name)}
                  {row.name === 'System prompt' &&
                  report.caller_system_chars > 0 ? (
                    <span className='ml-1.5 text-xs text-muted-foreground'>
                      含客户端 system
                    </span>
                  ) : null}
                </span>
                <span className='shrink-0 text-[11px] text-muted-foreground'>
                  {kindLabel(row.kind)}
                </span>
                <span className='w-14 shrink-0 text-right font-mono text-xs tabular-nums'>
                  {fmtTokenCount(row.tokens)}
                </span>
              </div>
              {bar ? (
                <div className='h-1.5 overflow-hidden rounded-full bg-muted'>
                  <div
                    className={cn(
                      'h-full rounded-full',
                      row.kind === 'used' ? 'bg-primary' : 'bg-primary/35'
                    )}
                    style={{
                      width: `${Math.max(2, (row.tokens / largest) * 100)}%`,
                    }}
                  />
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>

      <div className='space-y-1'>
        {report.tools.length ? (
          <Detail title='工具' count={report.tools.length}>
            <div className='flex flex-wrap gap-1'>
              {report.tools.map((tool) => (
                <Badge key={tool} variant='outline' className='font-mono'>
                  {tool}
                </Badge>
              ))}
            </div>
          </Detail>
        ) : null}
        <RowsDetail title='Skills' rows={report.skills} />
        <RowsDetail title='MCP 工具' rows={report.mcp_tools} />
        <RowsDetail title='记忆文件' rows={report.memory_files} />
        <RowsDetail title='自定义 Agents' rows={report.agents} />
      </div>
    </div>
  )
}

function Detail({
  title,
  count,
  children,
}: {
  title: string
  count: number
  children: ReactNode
}) {
  return (
    <Collapsible>
      <CollapsibleTrigger className='group flex w-full items-center gap-1.5 rounded-md py-1 text-sm text-muted-foreground hover:text-foreground'>
        <ChevronRight
          className='size-3.5 transition-transform group-data-[state=open]:rotate-90'
          aria-hidden
        />
        {title}
        <span className='font-mono text-xs tabular-nums'>{count}</span>
      </CollapsibleTrigger>
      <CollapsibleContent className='pt-1 pb-2 pl-5'>{children}</CollapsibleContent>
    </Collapsible>
  )
}

function RowsDetail({ title, rows }: { title: string; rows: ContextRow[] }) {
  if (!rows.length) return null
  return (
    <Detail title={title} count={rows.length}>
      <ul className='space-y-0.5 text-xs'>
        {rows.map((row) => (
          <li key={row.name} className='flex items-center gap-2'>
            <span className='min-w-0 flex-1 truncate font-mono'>{row.name}</span>
            {row.source ? (
              <span className='shrink-0 text-muted-foreground'>{row.source}</span>
            ) : null}
            <span className='w-12 shrink-0 text-right font-mono tabular-nums'>
              {fmtTokenCount(row.tokens)}
            </span>
          </li>
        ))}
      </ul>
    </Detail>
  )
}
