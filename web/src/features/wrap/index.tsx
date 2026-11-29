import { useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { Vm } from '@/types/panel-vm'
import { SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { api, patchVm } from '@/lib/api'
import { tierVisual } from '@/lib/tier-visual'
import { cn } from '@/lib/utils'
import {
  clipLabel,
  formatSlotEmail,
  platformLabelOf,
  slotRawEmail,
  vmKindOf,
  type VmKind,
} from '@/lib/vm-kind'
import { accountStatus, claudeTier, vmRunning } from '@/lib/vm-status'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ChoiceTiles, Segmented } from '@/components/choice-tiles'
import { PageHeader } from '@/components/page-header'
import { StatusMark } from '@/components/status-mark'
import { meQueryOptions } from '@/features/auth/queries'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { routingQueryOptions } from '@/features/settings/queries'
import { ActiveVmBadge } from '@/features/vm/active-vm-badge'
import { vmsListQueryOptions } from '@/features/vm/queries'
import { AgentDriverPanel } from '@/features/wrap/agent-driver-panel'
import { ClaudeCliUpdateButton } from '@/features/wrap/claude-cli-update'
import {
  CLI_MODES,
  cliModeShort,
  normalizeCliMode,
  type CliMode,
} from '@/features/wrap/cli-mode'
import { CliModeTag } from '@/features/wrap/cli-mode-tag'

/** 单个槽位的设置：'' = 跟随全局。 */
type SlotChoice = CliMode | ''
type Filter = 'all' | CliMode | 'override'

const SLOT_CHOICES: { value: SlotChoice | 'inherit'; label: string }[] = [
  { value: 'inherit', label: '跟随全局' },
  { value: 'interactive', label: 'TUI 模式' },
  { value: 'print', label: 'CLI 模式' },
]

const GRID =
  'xl:grid-cols-[28px_minmax(200px,1.4fr)_minmax(120px,0.6fr)_minmax(150px,0.7fr)_minmax(260px,1fr)]'

function byId(a: Vm, b: Vm) {
  return String(a.id).localeCompare(String(b.id), undefined, { numeric: true })
}

/**
 * 推理驱动：槽位里官方 Claude Code CLI 的两种运行方式。
 * 上面是全局默认；下面逐个槽位列出，可单独设置或批量设置，没单独设置的跟随全局。
 */
export function WrapSamplePage() {
  const qc = useQueryClient()
  const me = useQuery(meQueryOptions())
  const canEdit = me.data?.role === 'admin'
  const routing = useQuery(routingQueryOptions())
  const vms = useQuery(vmsListQueryOptions())
  const inference = (routing.data?.inference || {}) as Record<string, unknown>
  const current: CliMode = normalizeCliMode(inference.cli_mode) || 'interactive'
  // 每类槽位一页：Claude Code / Codex / Antigravity，有这类槽位才显示
  const byKind = useMemo(() => {
    const out: Record<VmKind, Vm[]> = { claude: [], codex: [], agy: [] }
    for (const vm of vms.data?.items || []) out[vmKindOf(vm)].push(vm)
    for (const list of Object.values(out)) list.sort(byId)
    return out
  }, [vms.data])
  const claude = byKind.claude
  const families = (['claude', 'codex', 'agy'] as const).filter(
    (kind) => byKind[kind].length > 0
  )
  const shown: VmKind[] = families.length ? [...families] : ['claude']
  const [tabChoice, setTab] = useState<VmKind>('claude')
  const tab: VmKind = shown.includes(tabChoice) ? tabChoice : shown[0]
  const own = (vm: Vm): SlotChoice => normalizeCliMode(vm.cli_mode)
  const effective = (vm: Vm): CliMode =>
    own(vm) || normalizeCliMode(vm.resolved_cli_mode) || current
  const using = (mode: CliMode) =>
    claude.filter((vm) => effective(vm) === mode).length
  const overrides = (mode: CliMode) =>
    claude.filter((vm) => own(vm) === mode).length
  const overrideCount = claude.filter((vm) => own(vm)).length

  const [filter, setFilter] = useState<Filter>('all')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const rows = claude.filter((vm) =>
    filter === 'all'
      ? true
      : filter === 'override'
        ? Boolean(own(vm))
        : effective(vm) === filter
  )
  const visibleSelected = rows.filter((vm) => selected.has(vm.id))
  const allVisibleSelected =
    rows.length > 0 && visibleSelected.length === rows.length

  const refresh = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
    ])

  const saveGlobal = useMutation({
    mutationFn: (mode: CliMode) =>
      api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify({ inference: { cli_mode: mode } }),
      }),
    onSuccess: async (_data, mode) => {
      toast.success(
        `全局默认已改为${cliModeShort(mode)}；跟随全局的槽位新请求立即生效`
      )
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })

  // 逐个 PATCH：槽位不多，失败的单独报出来，不因一个失败整批回滚。
  const saveSlots = useMutation({
    mutationFn: async ({ ids, mode }: { ids: string[]; mode: SlotChoice }) => {
      const failed: string[] = []
      for (const id of ids) {
        try {
          await patchVm(id, { cli_mode: mode })
        } catch (error) {
          failed.push(
            `${id}：${error instanceof Error ? error.message : error}`
          )
        }
      }
      return { ok: ids.length - failed.length, failed }
    },
    onSuccess: async ({ ok, failed }, { ids, mode }) => {
      const what = mode ? cliModeShort(mode) : '跟随全局'
      if (failed.length) {
        toast.error(`${failed.length} 个槽位修改失败`, {
          description: failed.slice(0, 4).join('\n'),
        })
      }
      if (ok) {
        toast.success(
          ids.length === 1
            ? `${ids[0]} 已改为${what}；新请求立即生效`
            : `${ok} 个槽位已改为${what}；新请求立即生效`
        )
      }
      setSelected(new Set())
      await refresh()
    },
    onError: (error: Error) => toast.error(error.message),
  })
  const busy = saveGlobal.isPending || saveSlots.isPending

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })
  const toggleAll = (on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      for (const vm of rows) {
        if (on) next.add(vm.id)
        else next.delete(vm.id)
      }
      return next
    })
  const applyBatch = (mode: SlotChoice) => {
    const ids = visibleSelected
      .filter((vm) => own(vm) !== mode)
      .map((vm) => vm.id)
    if (!ids.length) {
      toast.info('选中的槽位已经是这个设置')
      return
    }
    saveSlots.mutate({ ids, mode })
  }

  const filters: { value: Filter; label: string }[] = [
    { value: 'all', label: `全部 ${claude.length}` },
    { value: 'interactive', label: `TUI ${using('interactive')}` },
    { value: 'print', label: `CLI ${using('print')}` },
    { value: 'override', label: `单独设置 ${overrideCount}` },
  ]

  const claudePanel = (
    <div className='space-y-5'>
      <section className='space-y-4 rounded-2xl border bg-card p-5 shadow-xs'>
        <div className='flex items-center gap-4'>
          <div className='grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary'>
            <SquareTerminal aria-hidden className='size-5' />
          </div>
          <div className='min-w-0 flex-1'>
            <div className='font-semibold'>Claude Code CLI</div>
            <p className='mt-0.5 text-sm text-muted-foreground'>
              原生 Claude Code
              驱动方式。这里是全局默认；下方列表里没单独设置的槽位都跟随它。
            </p>
          </div>
          {canEdit ? (
            <div className='shrink-0'>
              <ClaudeCliUpdateButton />
            </div>
          ) : null}
        </div>
        <ChoiceTiles
          label='全局默认推理驱动'
          value={current}
          onChange={(mode) => {
            if (!canEdit || mode === current || busy) return
            saveGlobal.mutate(mode)
          }}
          choices={CLI_MODES.map((m) => ({
            value: m.value,
            title: m.title,
            detail: m.detail,
            aside: `${using(m.value)} 个槽在用${overrides(m.value) ? ` · 其中 ${overrides(m.value)} 个单独设置` : ''}`,
            disabled: !canEdit || busy,
          }))}
        />
      </section>

      <section className='space-y-3'>
        <div className='flex flex-wrap items-center gap-3'>
          <h3 className='font-semibold'>槽位</h3>
          <Segmented
            label='按推理驱动筛选'
            value={filter}
            onChange={setFilter}
            options={filters}
          />
          {canEdit && overrideCount > 0 ? (
            <Button
              variant='ghost'
              size='sm'
              className='ms-auto h-8 text-xs'
              disabled={busy}
              onClick={() =>
                saveSlots.mutate({
                  ids: claude.filter((vm) => own(vm)).map((vm) => vm.id),
                  mode: '',
                })
              }
            >
              全部恢复跟随全局
            </Button>
          ) : null}
        </div>

        {canEdit && visibleSelected.length > 0 ? (
          <div
            role='toolbar'
            aria-label='批量设置推理驱动'
            className='flex flex-wrap items-center gap-2 rounded-xl border border-select-border/50 bg-select-surface/40 px-4 py-2 text-sm'
          >
            <span className='font-medium'>
              已选 {visibleSelected.length} 个槽位
            </span>
            <span className='text-muted-foreground'>设为</span>
            <Button
              size='sm'
              variant='outline'
              className='h-7'
              disabled={busy}
              onClick={() => applyBatch('')}
            >
              跟随全局
            </Button>
            <Button
              size='sm'
              variant='outline'
              className='h-7'
              disabled={busy}
              onClick={() => applyBatch('interactive')}
            >
              TUI 模式
            </Button>
            <Button
              size='sm'
              variant='outline'
              className='h-7'
              disabled={busy}
              onClick={() => applyBatch('print')}
            >
              CLI 模式
            </Button>
            <Button
              size='sm'
              variant='ghost'
              className='ms-auto h-7'
              onClick={() => setSelected(new Set())}
            >
              取消选择
            </Button>
          </div>
        ) : null}

        {!claude.length ? (
          <div className='rounded-xl border border-dashed py-12 text-center text-muted-foreground'>
            {vms.isLoading ? '加载中…' : '暂无 Claude 槽位。'}
            {vms.isLoading ? null : (
              <Link to='/vm' className='ml-2 underline underline-offset-4'>
                前往虚拟机
              </Link>
            )}
          </div>
        ) : (
          <div
            role='table'
            aria-label='槽位推理驱动'
            className='overflow-hidden rounded-xl border bg-card'
          >
            <div
              role='row'
              className={cn(
                'hidden items-center gap-4 border-b bg-muted/40 px-5 py-2.5 text-xs text-muted-foreground xl:grid',
                GRID
              )}
            >
              <div role='columnheader'>
                {canEdit ? (
                  <Checkbox
                    aria-label='全选当前列表'
                    checked={
                      allVisibleSelected
                        ? true
                        : visibleSelected.length
                          ? 'indeterminate'
                          : false
                    }
                    onCheckedChange={(v) => toggleAll(v === true)}
                  />
                ) : null}
              </div>
              <div role='columnheader'>虚拟机</div>
              <div role='columnheader'>状态</div>
              <div role='columnheader'>当前驱动</div>
              <div role='columnheader'>本槽设置</div>
            </div>
            <div role='rowgroup' className='divide-y'>
              {rows.map((vm) => (
                <SlotRow
                  key={vm.id}
                  vm={vm}
                  own={own(vm)}
                  effective={effective(vm)}
                  canEdit={canEdit}
                  busy={busy}
                  selected={selected.has(vm.id)}
                  onSelect={(on) => toggle(vm.id, on)}
                  onChange={(mode) => saveSlots.mutate({ ids: [vm.id], mode })}
                />
              ))}
              {!rows.length ? (
                <div className='py-8 text-center text-sm text-muted-foreground'>
                  没有符合筛选的槽位
                </div>
              ) : null}
            </div>
          </div>
        )}
        <p className='text-xs leading-relaxed text-muted-foreground'>
          TUI = TUI 模式（伪终端里运行官方交互界面，官方按 CLI 入口计入额度）；CLI = CLI 模式（claude -p stream-json，延迟最低，官方按 SDK 入口计入）。虚线框的标签表示跟随全局。
        </p>
      </section>
    </div>
  )

  const tabLabel = (kind: VmKind) =>
    kind === 'claude' ? 'Claude Code' : platformLabelOf(kind)

  return (
    <PageHeader
      title='推理驱动'
      description='各类槽位处理请求所用的驱动方式，每类槽位一页（有这类槽位才显示）。改动对新请求立即生效，不用重启槽位。'
    >
      <Tabs value={tab} onValueChange={(v) => setTab(v as VmKind)}>
        <TabsList>
          {shown.map((kind) => (
            <TabsTrigger key={kind} value={kind}>
              {tabLabel(kind)}
              <span className='ms-1.5 text-xs text-muted-foreground tabular-nums'>
                {byKind[kind].length}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value='claude' className='mt-4'>
          {claudePanel}
        </TabsContent>
        {byKind.codex.length ? (
          <TabsContent value='codex' className='mt-4'>
            <AgentDriverPanel
              agent='codex'
              vms={byKind.codex}
              inference={inference}
              canEdit={canEdit}
            />
          </TabsContent>
        ) : null}
        {byKind.agy.length ? (
          <TabsContent value='agy' className='mt-4'>
            <AgentDriverPanel
              agent='agy'
              vms={byKind.agy}
              inference={inference}
              canEdit={canEdit}
            />
          </TabsContent>
        ) : null}
      </Tabs>
    </PageHeader>
  )
}

function SlotRow({
  vm,
  own,
  effective,
  canEdit,
  busy,
  selected,
  onSelect,
  onChange,
}: {
  vm: Vm
  own: SlotChoice
  effective: CliMode
  canEdit: boolean
  busy: boolean
  selected: boolean
  onSelect: (on: boolean) => void
  onChange: (mode: SlotChoice) => void
}) {
  const email = slotRawEmail(vm)
  const tier = claudeTier(vm)
  const running = vmRunning(vm)
  const status = accountStatus(vm)
  return (
    <div
      role='row'
      data-vm={vm.id}
      className={cn(
        'grid min-w-0 items-center gap-x-4 gap-y-2 px-4 py-3 sm:grid-cols-[28px_1fr_auto] xl:px-5',
        GRID,
        selected && 'bg-select-surface/30'
      )}
    >
      <div role='cell'>
        {canEdit ? (
          <Checkbox
            aria-label={`选择 ${vm.name || vm.id}`}
            checked={selected}
            onCheckedChange={(v) => onSelect(v === true)}
          />
        ) : null}
      </div>
      <div role='cell' className='min-w-0'>
        <div className='flex min-w-0 items-center gap-1.5'>
          <Link
            to='/vm/$id'
            params={{ id: vm.id }}
            className='truncate font-mono text-sm font-semibold underline-offset-4 hover:underline'
            title={vm.name ? `${vm.name} · ${vm.id}` : vm.id}
          >
            {clipLabel(vm.name || vm.id, 16)}
          </Link>
          <ActiveVmBadge vm={vm} />
          {tier.label && tier.label !== '—' ? (
            <span
              className={cn(
                'shrink-0 rounded px-1.5 text-[10px] leading-[1.6] font-semibold whitespace-nowrap',
                tierVisual(vm).badge
              )}
              title={tier.text || undefined}
            >
              {tier.label}
            </span>
          ) : null}
        </div>
        <div
          className='truncate text-xs text-muted-foreground'
          title={email || undefined}
        >
          {email ? formatSlotEmail(email) : '未绑定邮箱'}
        </div>
      </div>
      <div role='cell' className='min-w-0'>
        <StatusMark
          tone={
            running
              ? status
              : { key: 'stopped', cls: 'off', text: '已停用', label: '已停用' }
          }
        />
      </div>
      <div role='cell' className='flex min-w-0 items-center gap-2'>
        <CliModeTag mode={effective} inherited={!own} />
        <span className='truncate text-xs text-muted-foreground'>
          {cliModeShort(effective)}
          {own ? ' · 单独设置' : ' · 跟随全局'}
        </span>
      </div>
      <div role='cell' className='min-w-0'>
        {canEdit ? (
          <Segmented
            label={`${vm.id} 的推理驱动`}
            value={own || 'inherit'}
            onChange={(v) => {
              if (busy) return
              const next: SlotChoice = v === 'inherit' ? '' : (v as CliMode)
              if (next !== own) onChange(next)
            }}
            options={SLOT_CHOICES}
          />
        ) : (
          <span className='text-xs text-muted-foreground'>
            {own ? cliModeShort(own) : '跟随全局'}
          </span>
        )}
      </div>
    </div>
  )
}
