import { Badge } from '@/components/ui/badge'
import { kernelProfile } from '@/features/vm/create-options'

export function KernelFeatTags({
  kernel,
  cli,
  className,
}: {
  kernel?: string | null
  /** 槽里跑的不是 Claude Code 时（Codex / Antigravity），用它的 CLI 名替换「cc cli」。 */
  cli?: string
  className?: string
}) {
  const profile = kernelProfile(kernel)
  if (!profile?.feats.length) return null
  const feats = cli
    ? profile.feats.map((f) => (f === 'cc cli' ? cli.toLowerCase() : f))
    : profile.feats
  return (
    <div className={className ?? 'flex flex-wrap gap-1'}>
      {feats.map((f) => (
        <Badge key={f} variant='secondary' className='px-1.5 py-0 text-[10px]'>
          {f}
        </Badge>
      ))}
    </div>
  )
}
