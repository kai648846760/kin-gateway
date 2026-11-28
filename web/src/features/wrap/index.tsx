import { useQuery } from '@tanstack/react-query'
import { SquareTerminal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { PageHeader } from '@/components/page-header'
import { meQueryOptions } from '@/features/auth/queries'
import {
  kernelRouteHint,
  kernelRouteLabel,
} from '@/features/vm/dataplane-contract'
import { ClaudeCliUpdateButton } from '@/features/wrap/claude-cli-update'

/** The one inference driver: the official Claude Code CLI inside each slot. */
export function WrapSamplePage() {
  const me = useQuery(meQueryOptions())
  // 更新 CLI 是管理员接口。
  const canUpdate = me.data?.role === 'admin'
  return (
    <PageHeader title='推理驱动' description='槽位处理请求所用的驱动方式。'>
      <section className='flex items-center gap-4 rounded-2xl border bg-card p-5 shadow-xs'>
        <div className='grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary'>
          <SquareTerminal aria-hidden className='size-5' />
        </div>
        <div className='min-w-0 flex-1'>
          <div className='flex flex-wrap items-center gap-2'>
            <span className='font-semibold'>{kernelRouteLabel()}</span>
            <Badge variant='secondary'>当前</Badge>
          </div>
          <p className='mt-1 text-sm text-muted-foreground'>
            {kernelRouteHint()}
          </p>
        </div>
        {canUpdate ? (
          <div className='shrink-0'>
            <ClaudeCliUpdateButton />
          </div>
        ) : null}
      </section>
    </PageHeader>
  )
}
