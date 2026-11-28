import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { isCodexVm } from '@/lib/vm-kind'
import { ChoiceTiles } from '@/components/choice-tiles'
import { PageHeader } from '@/components/page-header'
import { meQueryOptions } from '@/features/auth/queries'
import { routingQueryOptions } from '@/features/settings/queries'
import { vmsListQueryOptions } from '@/features/vm/queries'
import { ClaudeCliUpdateButton } from '@/features/wrap/claude-cli-update'
import {
  CLI_MODES,
  normalizeCliMode,
  type CliMode,
} from '@/features/wrap/cli-mode'

/**
 * 推理驱动:槽位里官方 Claude Code CLI 的两种运行方式(全局默认;槽位可在详情页单独设置)。
 */
export function WrapSamplePage() {
  const qc = useQueryClient()
  const me = useQuery(meQueryOptions())
  const canEdit = me.data?.role === 'admin'
  const routing = useQuery(routingQueryOptions())
  const vms = useQuery(vmsListQueryOptions())
  const inference = (routing.data?.inference || {}) as Record<string, unknown>
  const current: CliMode = normalizeCliMode(inference.cli_mode) || 'print'
  const claude = (vms.data?.items || []).filter((vm) => !isCodexVm(vm))
  const overrides = (mode: CliMode) =>
    claude.filter((vm) => normalizeCliMode(vm.cli_mode) === mode).length
  const using = (mode: CliMode) =>
    claude.filter(
      (vm) =>
        (normalizeCliMode(vm.cli_mode) ||
          normalizeCliMode(vm.resolved_cli_mode) ||
          current) === mode
    ).length

  const save = useMutation({
    mutationFn: (mode: CliMode) =>
      api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify({ inference: { cli_mode: mode } }),
      }),
    onSuccess: async (_data, mode) => {
      toast.success(
        `默认推理驱动已改为${CLI_MODES.find((m) => m.value === mode)?.short};新请求立即生效`
      )
      await Promise.all([
        qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      ])
    },
    onError: (error: Error) => toast.error(error.message),
  })

  return (
    <PageHeader
      title='推理驱动'
      description='槽位处理请求所用的驱动方式。两种方式用同一份官方 Claude Code CLI,切换后新请求立即生效,不用重启槽位。'
    >
      <section className='space-y-4 rounded-2xl border bg-card p-5 shadow-xs'>
        <div className='flex items-center gap-4'>
          <div className='grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary'>
            <SquareTerminal aria-hidden className='size-5' />
          </div>
          <div className='min-w-0 flex-1'>
            <div className='font-semibold'>Claude Code CLI</div>
            <p className='mt-0.5 text-sm text-muted-foreground'>
              原生 Claude Code
              驱动方式;下面选默认的运行方式,单个槽位可在详情页「运维」里单独设置。
            </p>
          </div>
          {canEdit ? (
            <div className='shrink-0'>
              <ClaudeCliUpdateButton />
            </div>
          ) : null}
        </div>
        <ChoiceTiles
          label='默认推理驱动'
          value={current}
          onChange={(mode) => {
            if (!canEdit || mode === current || save.isPending) return
            save.mutate(mode)
          }}
          choices={CLI_MODES.map((m) => ({
            value: m.value,
            title: m.title,
            detail: m.detail,
            aside: `${using(m.value)} 个槽${overrides(m.value) ? ` · ${overrides(m.value)} 个单独设置` : ''}`,
            disabled: !canEdit || save.isPending,
          }))}
        />
      </section>
    </PageHeader>
  )
}
