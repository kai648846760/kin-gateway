import type { ReactNode } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm, VmKernelSnapshot } from '@/types/panel-vm'
import { toast } from 'sonner'
import { patchVm } from '@/lib/api'
import { isCodexVm } from '@/lib/vm-kind'
import { Segmented } from '@/components/choice-tiles'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { useVmPerms } from '@/features/vm/vm-perms'
import {
  CLI_MODES,
  cliModeShort,
  normalizeCliMode,
  type CliMode,
} from '@/features/wrap/cli-mode'

/**
 * 槽位的推理驱动:官方 Claude Code CLI,运行方式(TUI 模式 / CLI 模式)跟随全局或本槽单独设置。
 * 切换随下一个请求生效,不重启槽位。
 */
export function VmEngineEditor({
  id,
  vm,
}: {
  id: string
  vm: Vm
  kernel?: VmKernelSnapshot | null
}) {
  const qc = useQueryClient()
  const canEdit = useVmPerms().admin
  const gpt = isCodexVm(vm)
  const cliMode = normalizeCliMode(vm.cli_mode)
  const resolved = normalizeCliMode(vm.resolved_cli_mode) || 'interactive'
  const setCliMode = useMutation({
    mutationFn: (mode: CliMode | '') => patchVm(id, { cli_mode: mode }),
    onSuccess: async (_data, mode) => {
      toast.success(
        mode
          ? `已改为${cliModeShort(mode)};这个槽的新请求立即生效`
          : '已改为跟随全局的推理驱动'
      )
      await Promise.all([
        qc.invalidateQueries({ queryKey: vmQueryOptions(id).queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
      ])
    },
    onError: (error: Error) => toast.error(`修改失败:${error.message}`),
  })

  return (
    <CardSection title='推理驱动'>
      <div className='grid gap-2 text-sm sm:grid-cols-2'>
        <EngineValue label='驱动' value={gpt ? '—' : 'Claude Code CLI'} />
        {gpt ? null : (
          <EngineValue
            label='运行方式'
            value={`${cliModeShort(resolved)}${cliMode ? '(本槽单独设置)' : '(跟随全局)'}`}
          />
        )}
      </div>
      {canEdit && !gpt ? (
        <div className='mt-3 max-w-xs'>
          <Segmented
            label='运行方式'
            value={cliMode || 'inherit'}
            onChange={(v) => {
              if (setCliMode.isPending) return
              const next = v === 'inherit' ? '' : (v as CliMode)
              if (next !== cliMode) setCliMode.mutate(next)
            }}
            options={[
              { value: 'inherit', label: '跟随全局' },
              ...CLI_MODES.map((m) => ({ value: m.value, label: m.short })),
            ]}
          />
        </div>
      ) : null}
      <p className='mt-3 text-xs leading-relaxed text-muted-foreground'>
        原生 Claude Code 驱动方式:每个 Claude 槽在隔离环境里运行官方 Claude Code
        CLI,以槽位账号的 OAuth
        凭证处理请求。TUI 模式在槽内伪终端里运行官方交互界面;CLI 模式用 claude -p
        的 stream-json 接口。
      </p>
    </CardSection>
  )
}

function CardSection({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <section className='rounded-md border p-4'>
      <h3 className='mb-3 text-sm font-medium'>{title}</h3>
      {children}
    </section>
  )
}

function EngineValue({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className='text-xs text-muted-foreground'>{label}</div>
      <div className='mt-1 font-medium'>{value}</div>
    </div>
  )
}
