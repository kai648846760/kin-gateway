import { useMemo, useState } from 'react'
import type { OpsModelRow } from '@/types/panel-overview'
import type { Vm } from '@/types/panel-vm'
import { vmKindOf, type VmKind } from '@/lib/vm-kind'
import { fmtMs, fmtNum } from '@/lib/format'
import { cn } from '@/lib/utils'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ModelVendorIcon } from '@/components/model-vendor-icon'
import { PanelCard } from '@/features/overview/panel-card'

const FAMILY_GRID =
  'grid grid-cols-[minmax(6.5rem,1fr)_minmax(7rem,2fr)_repeat(4,minmax(4.5rem,0.8fr))] items-center gap-x-4 px-4'

const CLAUDE_FAMILIES = [
  { id: 'fable', label: 'Fable' },
  { id: 'opus', label: 'Opus' },
  { id: 'sonnet', label: 'Sonnet' },
  { id: 'haiku', label: 'Haiku' },
  // 其余模型（自定义名）只在有请求时出现。
  { id: 'other', label: '其他' },
] as const

const TAB_LABEL: Record<VmKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Antigravity',
}

export type FamilyRow = {
  id: string
  model: string
  icon: string | null
  requests: number
  errors: number
  avg_first_token_ms: number | null
  avg_duration_ms: number | null
}

/** 公开模型名：agy 槽账号自己的 Claude / GPT-OSS 模型写成 agy/<id>。 */
function publicModelId(kind: VmKind, id: string): string {
  const s = String(id || '')
  if (kind !== 'agy' || !s || /^gemini-/i.test(s) || /^agy\//i.test(s)) return s
  return `agy/${s}`
}

/**
 * 窗口内还没有请求时，列出这类槽位账号自己的模型（请求 / 错误留空）。
 * 只列 Codex / Antigravity：它们的模型名由账号决定，光看空表看不出能调什么；
 * Claude 的家族是固定的，空表就是空表。
 */
function accountRows(vms: Vm[], kind: VmKind): FamilyRow[] {
  if (kind === 'claude') return []
  const seen = new Set<string>()
  const out: FamilyRow[] = []
  for (const vm of vms) {
    if (vmKindOf(vm) !== kind) continue
    for (const model of vm.agent_models || []) {
      const name = publicModelId(kind, model?.id || '')
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push({
        id: name,
        model: name,
        icon: name.replace(/^agy\//i, ''),
        requests: 0,
        errors: 0,
        avg_first_token_ms: null,
        avg_duration_ms: null,
      })
    }
  }
  return out.sort((a, b) => a.model.localeCompare(b.model))
}

/**
 * 一条 `by_model` 属于哪一类槽位：服务端按 `via` 给出 platform；
 * 没路由到槽位的请求（platform 为空）按模型名猜。
 */
export function rowKind(row: OpsModelRow): VmKind {
  const p = String(row.platform || '')
  if (p === 'google') return 'agy'
  if (p === 'openai') return 'codex'
  if (p === 'anthropic') return 'claude'
  const m = String(row.model || '').toLowerCase()
  if (m.startsWith('gemini-') || m.startsWith('agy/')) return 'agy'
  if (m.startsWith('gpt-') || m.startsWith('codex-') || /^o\d/.test(m)) return 'codex'
  return 'claude'
}

function claudeFamilyOf(id: string | undefined): string {
  const s = String(id || '').toLowerCase()
  if (s.includes('fable')) return 'fable'
  if (s.includes('haiku')) return 'haiku'
  if (s.includes('opus')) return 'opus'
  if (s.includes('sonnet')) return 'sonnet'
  return 'other'
}

type Bag = {
  requests: number
  errors: number
  ttftSum: number
  ttftN: number
  durSum: number
  durN: number
}

const emptyBag = (): Bag => ({
  requests: 0,
  errors: 0,
  ttftSum: 0,
  ttftN: 0,
  durSum: 0,
  durN: 0,
})

function addRow(b: Bag, row: OpsModelRow) {
  const n = Number(row.requests || 0)
  b.requests += n
  b.errors += Number(row.errors || 0)
  if (row.avg_first_token_ms != null) {
    const samples = Number(row.ttft_samples || n) || 0
    b.ttftSum += Number(row.avg_first_token_ms) * samples
    b.ttftN += samples
  }
  if (row.avg_duration_ms != null) {
    const samples = Number(row.ttft_samples || n) || n
    b.durSum += Number(row.avg_duration_ms) * samples
    b.durN += samples
  }
}

function finish(id: string, model: string, icon: string | null, b: Bag): FamilyRow {
  return {
    id,
    model,
    icon,
    requests: b.requests,
    errors: b.errors,
    avg_first_token_ms: b.ttftN ? Math.round(b.ttftSum / b.ttftN) : null,
    avg_duration_ms: b.durN ? Math.round(b.durSum / b.durN) : null,
  }
}

/**
 * 某一类槽位的模型行。Claude 按家族（Fable / Opus / Sonnet / Haiku）聚合，
 * 对齐 index.html 的 `opsModelFamilyRows`；Codex 与 Antigravity 的模型名
 * 由账号决定，逐个模型列出（按请求数降序）。
 */
export function familyRows(byModel: OpsModelRow[], kind: VmKind): FamilyRow[] {
  const rows = (byModel || []).filter((r) => rowKind(r) === kind)
  if (kind === 'claude') {
    const bag: Record<string, Bag> = Object.fromEntries(
      CLAUDE_FAMILIES.map((f) => [f.id, emptyBag()])
    )
    for (const row of rows) addRow(bag[claudeFamilyOf(row.model)], row)
    return CLAUDE_FAMILIES.filter(
      (f) => f.id !== 'other' || bag.other.requests > 0
    ).map((f) =>
      finish(f.id, f.label, f.id === 'other' ? null : `claude-${f.id}`, bag[f.id])
    )
  }
  const byName = new Map<string, Bag>()
  for (const row of rows) {
    const name = String(row.model || '—')
    if (!byName.has(name)) byName.set(name, emptyBag())
    addRow(byName.get(name)!, row)
  }
  return [...byName.entries()]
    .map(([name, b]) => finish(name, name, name.replace(/^agy\//i, ''), b))
    .sort((a, b) => b.requests - a.requests)
}

/**
 * 「模型家族」面板：Claude / Codex / Antigravity 分页，有对应槽位或近期有
 * 请求的才出页；只有一类时不画分页条。
 */
export function ModelFamilies({
  byModel,
  kinds,
  vms = [],
}: {
  byModel: OpsModelRow[]
  kinds: VmKind[]
  /** 槽位列表：窗口内没有请求时，Codex / Antigravity 页列出账号自己的模型。 */
  vms?: Vm[]
}) {
  const present = new Set<VmKind>(kinds)
  for (const row of byModel || []) {
    if (Number(row.requests || 0) > 0) present.add(rowKind(row))
  }
  if (!present.size) present.add('claude')
  const tabs = (['claude', 'codex', 'agy'] as const).filter((k) =>
    present.has(k)
  )
  const [picked, setPicked] = useState<VmKind>(tabs[0])
  const tab = tabs.includes(picked) ? picked : tabs[0]
  const models = familyRows(byModel, tab)
  const total = models.reduce((n, m) => n + m.requests, 0)
  // 没有请求、但有这类槽位：把账号的模型列出来，而不是一句「没有请求」。
  const idle = useMemo(() => accountRows(vms, tab), [vms, tab])
  const rows = models.length ? models : idle

  return (
    <PanelCard
      title='模型家族'
      meta='近 1 小时'
      action={
        tabs.length > 1 ? (
          <Tabs value={tab} onValueChange={(v) => setPicked(v as VmKind)}>
            <TabsList className='h-8'>
              {tabs.map((k) => (
                <TabsTrigger key={k} value={k} className='px-3 text-xs'>
                  {TAB_LABEL[k]}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        ) : null
      }
    >
      <div
        className={cn(
          FAMILY_GRID,
          'h-8 bg-muted/30 text-[11px] font-medium text-muted-foreground/80'
        )}
      >
        <div>{tab === 'claude' ? '模型家族' : '模型'}</div>
        <div>{models.length ? '请求占比' : '来源'}</div>
        <div className='text-right'>请求</div>
        <div className='text-right'>错误</div>
        <div className='text-right'>首字 avg</div>
        <div className='text-right'>耗时 avg</div>
      </div>
      {rows.length ? (
        rows.map((m) => {
          const share = total ? (m.requests / total) * 100 : 0
          // 账号模型（窗口内还没有请求）：只列名字，不画 0% 的条
          const idleRow = !models.length
          return (
            <div
              key={m.id}
              className={cn(
                FAMILY_GRID,
                'h-9 border-t text-xs',
                !m.requests && 'text-muted-foreground'
              )}
            >
              <div className='flex min-w-0 items-center gap-1.5 font-mono'>
                {m.icon ? <ModelVendorIcon modelId={m.icon} /> : null}
                <span className='truncate' title={m.model}>
                  {m.model}
                </span>
              </div>
              <div className='flex min-w-0 items-center gap-2'>
                {idleRow ? (
                  <span className='text-[11px] text-muted-foreground'>
                    账号模型
                  </span>
                ) : (
                  <>
                    <span className='relative h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted'>
                      <i
                        className='absolute inset-y-0 left-0 rounded-full bg-primary/70'
                        style={{ width: `${share}%` }}
                      />
                    </span>
                    <span className='w-9 shrink-0 text-right text-[11px] text-muted-foreground tabular-nums'>
                      {m.requests ? `${share.toFixed(0)}%` : '—'}
                    </span>
                  </>
                )}
              </div>
              <div className='text-right tabular-nums'>
                {idleRow ? '—' : fmtNum(m.requests)}
              </div>
              <div
                className='text-right tabular-nums'
                style={m.errors ? { color: 'var(--status-bad)' } : undefined}
              >
                {idleRow ? '—' : fmtNum(m.errors)}
              </div>
              <div className='text-right tabular-nums'>
                {fmtMs(m.avg_first_token_ms)}
              </div>
              <div className='text-right tabular-nums'>
                {fmtMs(m.avg_duration_ms)}
              </div>
            </div>
          )
        })
      ) : (
        <div className='border-t px-4 py-5 text-center text-xs text-muted-foreground'>
          近 1 小时没有 {TAB_LABEL[tab]} 请求
          {tab === 'claude'
            ? ''
            : '，也没有已登录的槽位能列出账号模型'}
        </div>
      )}
    </PanelCard>
  )
}
