import { useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtAgo } from '@/lib/format'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

export type ClaudeCliJob = {
  running: boolean
  action: 'update' | 'reset' | null
  target: string | null
  phase: 'resolving' | 'installing' | 'verifying' | 'switching' | null
  started_at: string | null
  finished_at: string | null
  error: string | null
  result: { from: string | null; to: string | null } | null
}

export type ClaudeCliStatus = {
  current: string | null
  source: 'managed' | 'bundled'
  bundled: string | null
  latest: string | null
  update_available: boolean
  /** agy：最新版本只有它自己更新时才知道（「检查并更新」）。 */
  self_updating?: boolean
  installed_at: string | null
  job: ClaudeCliJob
}

const PHASE_TEXT: Record<NonNullable<ClaudeCliJob['phase']>, string> = {
  resolving: '查询版本…',
  installing: '下载并安装中（通常 1–3 分钟）…',
  verifying: '校验新版本能否运行…',
  switching: '切换槽位使用的版本…',
}


/**
 * 「推理驱动」页 Claude Code CLI 卡片里的「更新 CLI」：把槽位里的 CLI 升到 npm 最新版。
 * 安装在服务端后台进行，这里轮询进度；正在跑的请求不受影响，新请求用新版本。
 */
export function ClaudeCliUpdateButton() {
  return <CliUpdateButton title='Claude Code CLI' endpoint='/api/panel/claude-cli' />
}

/** Codex / Antigravity：同一套更新流程，接口 /api/panel/agent-cli/:agent。 */
export function AgentCliUpdateButton({
  agent,
  title,
}: {
  agent: 'codex' | 'agy'
  title: string
}) {
  return <CliUpdateButton title={title} endpoint={`/api/panel/agent-cli/${agent}`} />
}

function CliUpdateButton({ title, endpoint }: { title: string; endpoint: string }) {
  const KEY = useMemo(() => ['panel', endpoint] as const, [endpoint])
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  // 打开弹窗才查 npm 最新版本；顶栏只用缓存的结果点亮「有新版本」小圆点。
  const status = useQuery({
    queryKey: ['panel', endpoint],
    queryFn: () => api<ClaudeCliStatus>(endpoint),
    staleTime: 30 * 60_000,
    refetchOnWindowFocus: false,
  })
  const running = Boolean(status.data?.job.running)
  const progress = useQuery({
    queryKey: ['panel', endpoint, 'progress'],
    queryFn: () => api<ClaudeCliStatus>(`${endpoint}?latest=0`),
    enabled: running,
    refetchInterval: running ? 2000 : false,
  })
  // 轮询结果回写主查询，任务结束时给出结果提示。
  const lastFinished = useRef<string | null>(null)
  useEffect(() => {
    const next = progress.data
    if (!next) return
    qc.setQueryData<ClaudeCliStatus>(KEY, (prev) =>
      prev ? { ...prev, ...next, latest: prev.latest ?? next.latest } : next
    )
    const job = next.job
    if (
      !job.running &&
      job.finished_at &&
      job.finished_at !== lastFinished.current
    ) {
      lastFinished.current = job.finished_at
      if (job.error) toast.error(`${title} 更新失败：${job.error}`)
      else if (job.result)
        toast.success(
          `${title} 已${job.action === 'reset' ? '恢复' : '更新'}：${job.result.from || '?'} → ${job.result.to || '?'}`
        )
      void qc.invalidateQueries({ queryKey: KEY })
    }
  }, [progress.data, qc, KEY, title])

  const start = useMutation({
    mutationFn: (body: { version?: string; action?: 'reset' }) =>
      api<ClaudeCliStatus>(`${endpoint}/update`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    onSuccess: (data, body) => {
      qc.setQueryData<ClaudeCliStatus>(KEY, (prev) =>
        prev ? { ...prev, ...data, latest: prev.latest ?? data.latest } : data
      )
      if (body.action === 'reset') {
        const r = data.job.result
        toast.success(`已恢复内置版本：${r?.from || '?'} → ${r?.to || '?'}`)
        lastFinished.current = data.job.finished_at
      }
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const s = status.data
  const job = s?.job
  return (
    <>
      <Button
        variant='outline'
        size='sm'
        className='relative'
        onClick={() => {
          setOpen(true)
          void status.refetch()
        }}
        loading={running}
        title={`更新槽位内的 ${title}`}
      >
        更新 CLI
        {s?.update_available && !running ? (
          <span
            aria-label='有新版本'
            className='absolute -top-0.5 -right-0.5 size-2 rounded-full bg-[color:var(--status-warn)]'
          />
        ) : null}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className='sm:max-w-md'>
          <DialogHeader>
            <DialogTitle>更新 {title}</DialogTitle>
            <DialogDescription>
              所有本机槽位共用一份
              CLI。更新后正在进行的请求不受影响，新请求立即使用新版本，不用重启槽位。
            </DialogDescription>
          </DialogHeader>
          <dl className='grid grid-cols-[6rem_1fr] gap-y-1.5 text-sm'>
            <dt className='text-muted-foreground'>槽位在用</dt>
            <dd className='font-mono'>
              {s?.current ?? (status.isFetching ? '查询中…' : '未知')}
              <span className='ml-2 font-sans text-xs text-muted-foreground'>
                {s?.source === 'managed'
                  ? `面板安装${s.installed_at ? ` · ${fmtAgo(s.installed_at)}` : ''}`
                  : '镜像内置'}
              </span>
            </dd>
            <dt className='text-muted-foreground'>最新版本</dt>
            <dd className='font-mono'>
              {s?.self_updating ? (
                <span className='font-sans text-muted-foreground'>
                  更新时由 CLI 自己检查
                </span>
              ) : (
                (s?.latest ??
                (status.isFetching ? '查询中…' : '查不到（registry 不可达）'))
              )}
            </dd>
            {s?.source === 'managed' && s.bundled ? (
              <>
                <dt className='text-muted-foreground'>镜像内置</dt>
                <dd className='font-mono'>{s.bundled}</dd>
              </>
            ) : null}
          </dl>
          {job?.running ? (
            <p role='status' className='text-sm text-muted-foreground'>
              {job.target ? `目标 ${job.target} · ` : ''}
              {job.phase ? PHASE_TEXT[job.phase] : '处理中…'}
            </p>
          ) : job?.error ? (
            <p className='text-sm break-words text-destructive'>
              上次更新失败：{job.error}
            </p>
          ) : null}
          <p className='text-xs text-muted-foreground'>
            集群远端节点的槽位使用节点自己的 CLI，不随这里更新。
          </p>
          <DialogFooter className='gap-2 sm:justify-between'>
            {s?.source === 'managed' ? (
              <Button
                variant='ghost'
                disabled={running || start.isPending}
                onClick={() => start.mutate({ action: 'reset' })}
              >
                恢复内置版本
              </Button>
            ) : (
              <span />
            )}
            <div className='flex gap-2'>
              <Button variant='outline' onClick={() => setOpen(false)}>
                关闭
              </Button>
              <Button
                disabled={
                  running ||
                  start.isPending ||
                  (!s?.self_updating && (!s?.latest || !s.update_available))
                }
                loading={running || start.isPending}
                onClick={() => start.mutate({ version: s?.latest || 'latest' })}
              >
                {running
                  ? '更新中'
                  : s?.self_updating
                    ? '检查并更新'
                    : s?.update_available
                      ? `更新到 ${s.latest}`
                      : '已是最新'}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
