import { SquareTerminal } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { PageHeader } from '@/components/page-header'

/** The one inference driver: the official Claude Code CLI inside each slot. */
export function WrapSamplePage() {
  return (
    <PageHeader title='推理驱动' description='槽位处理请求所用的驱动方式。'>
      <section className='flex items-start gap-4 rounded-2xl border bg-card p-5 shadow-xs'>
        <div className='grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary'>
          <SquareTerminal aria-hidden className='size-5' />
        </div>
        <div className='min-w-0'>
          <div className='flex flex-wrap items-center gap-2'>
            <span className='font-semibold'>claude code cli</span>
            <Badge variant='secondary'>当前</Badge>
          </div>
          <p className='mt-1 text-sm text-muted-foreground'>
            原生claude code 驱动方式
          </p>
        </div>
      </section>
    </PageHeader>
  )
}
