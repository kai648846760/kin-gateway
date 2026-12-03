import type { UsageAccountRow } from '@/types/panel-usage'
import type { Vm } from '@/types/panel-vm'
import { usedPctOf } from '@/lib/format'
import { windowProbed } from '@/lib/pool-quota'
import { hasFiveHourWindow, isCodexVm, vmKindOf } from '@/lib/vm-kind'
import { fleetGroup, type FleetGroup } from '@/lib/vm-status'
import { vmCostLedger, type VmLedgerRow } from '@/lib/vm-usage'

/**
 * 状态分区。机架内按它分段，顶部构成条用它筛选。
 * `bad`、`revoke` 与其余「不可调度」合成一区：都要人工处理后再调度开，
 * 分开只会让运维多扫一段。
 */
export type VmZone =
  | 'pool'
  | 'host_verified'
  | 'pending'
  | 'host_failed'
  | 'restricted'
  | 'off'
  | 'none'
  | 'dead'
export type VmZoneFilter = VmZone | 'all'

export type ZoneDef = {
  key: VmZone
  label: string
  hint: string
  /** StatusMark 的形状档。 */
  tone: 'ok' | 'warn' | 'off' | 'none' | 'bad'
  color: string
  /** 状态分区条上的一句短说明。 */
  brief: string
}

export const ZONES: readonly ZoneDef[] = [
  {
    key: 'pool',
    brief: '正在接单',
    label: '在池',
    hint: '正在接单',
    tone: 'ok',
    color: 'var(--status-ok-solid)',
  },
  {
    key: 'restricted',
    brief: '暂时出池',
    label: '受限',
    hint: '冷却、熔断或窗口将满，自动出池',
    tone: 'warn',
    color: 'var(--status-warn-solid)',
  },
  {
    key: 'off',
    brief: '人工关闭',
    label: '关闭调用',
    hint: '人工关掉了调度',
    tone: 'off',
    color: 'var(--status-none)',
  },
  {
    key: 'none',
    brief: '无凭证',
    label: '未使用',
    hint: '无凭证',
    tone: 'none',
    color: 'color-mix(in oklch, var(--status-none) 55%, transparent)',
  },
  {
    key: 'dead',
    brief: '需人工处理',
    label: '不可调度',
    hint: '凭证失效、组织禁用或配置错误，需人工处理；最近坏的在前',
    tone: 'bad',
    color: 'var(--status-bad-solid)',
  },
]

export function zoneOfGroup(group: FleetGroup): VmZone {
  return group === 'bad' || group === 'revoke' || group === 'unschedulable'
    ? 'dead'
    : group
}

export function zoneOf(vm: Vm): VmZone {
  return zoneOfGroup(fleetGroup(vm))
}

export function emptyZoneCounts(): Record<VmZone, number> {
  return {
    pool: 0,
    restricted: 0,
    off: 0,
    none: 0,
    dead: 0,
    host_verified: 0,
    pending: 0,
    host_failed: 0,
  }
}

export function zoneCounts(vms: Vm[]): Record<VmZone, number> {
  const c = emptyZoneCounts()
  for (const vm of vms) c[zoneOf(vm)] += 1
  return c
}

// ---------- 单台额度窗口 ----------

export type WindowKey = '5h' | '7d' | (string & {})

/** 只描述额度占用；费用与 token 走 `vmCostLedger`，两处不重复。 */
export type WindowReadout = {
  key: WindowKey
  label: string
  /** null = 未探测（或无凭证）。 */
  pct: number | null
  note: string | null
  reset: unknown
  windowMinutes?: number | null
}

function clampCodexPercent(value: unknown): number | null {
  if (value == null || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.min(100, n))
}

type CodexWindow = NonNullable<
  NonNullable<Vm['codex_usage']>['windows']
>[number]

/** Codex 的 5 小时窗口：GPT 账号不看它，列表、卡片、详情都不显示。 */
function isCodexFiveHour(w: CodexWindow): boolean {
  return w?.id === '5h' || Number(w?.window_minutes) === 300
}

function isCodexWeek(w: CodexWindow): boolean {
  return w?.id === '7d' || Number(w?.window_minutes) === 10080
}

/** Codex 的窗口名：一周 → 7D，其他按分钟数。 */
function codexWindowLabel(id: string, minutes: number | null | undefined) {
  const m = Number(minutes)
  if (m === 10080 || id === '7d') return '7D'
  if (m > 0) return m % 1440 === 0 ? `${m / 1440}D` : `${Math.round(m / 60)}H`
  return id.toUpperCase()
}

/**
 * Codex 只看 7 天窗口：有实测读数就用实测（账号另有的非 5 小时窗口也列出），
 * 否则用账号存的 7D 读数。5 小时窗口一律不显示。
 */
function codexWindows(vm: Vm): WindowReadout[] {
  const rows = (vm.codex_usage?.windows || []).filter(
    (w) => !isCodexFiveHour(w)
  )
  const measured = rows.filter((w) => clampCodexPercent(w.used_percent) != null)
  const custom = rows.some((w) => w?.id && !isCodexWeek(w))
  if (measured.length || custom) {
    return (measured.length ? measured : rows).map((w) => {
      const id = String(w.id || w.label || 'window')
      const week = isCodexWeek(w)
      return {
        key: week ? '7d' : id,
        label: measured.length
          ? codexWindowLabel(id, w.window_minutes)
          : String(w.label || id).toUpperCase(),
        pct: vm.has_token ? clampCodexPercent(w.used_percent) : null,
        note: null,
        reset: w.reset_at ?? (week ? vm.reset_7d : null),
        windowMinutes: w.window_minutes ?? null,
      }
    })
  }
  return [
    {
      key: '7d',
      label: '7D',
      pct: vm.has_token && windowProbed(vm, '7d') ? usedPctOf(vm, '7d') : null,
      note: null,
      reset: vm.reset_7d,
    },
  ]
}

/**
 * 卡片上的用量窗口，各账号体系用自己的：
 * - Antigravity：agy /usage 的模型组（Gemini / Claude & GPT…，每周）；
 * - Codex：只有 7D（账号另有的非 5 小时窗口也列出）；
 * - Claude：5H → 7D（+ Team 高级席位的 Fable 7D）。
 */
export function vmWindows(vm: Vm): WindowReadout[] {
  if (vmKindOf(vm) === 'agy') {
    const groups = vm.agy_quota?.groups || []
    if (!groups.length)
      return [{ key: 'agy', label: '额度', pct: null, note: null, reset: null }]
    return groups.map((g) => ({
      key: `agy-${g.id || g.label}`,
      label: String(g.label || g.id || '额度'),
      pct: vm.has_token ? clampCodexPercent(g.used_percent) : null,
      note: null,
      reset: g.reset_at ?? null,
      windowMinutes: g.window_minutes ?? null,
    }))
  }
  if (isCodexVm(vm)) return codexWindows(vm)
  const probed = (w: '5h' | '7d') =>
    vm.has_token && windowProbed(vm, w) ? usedPctOf(vm, w) : null
  const windows: WindowReadout[] = [
    {
      key: '5h',
      label: '5H',
      pct: probed('5h'),
      note: null,
      reset: vm.reset_5h,
    },
    {
      key: '7d',
      label: '7D',
      pct: probed('7d'),
      note: null,
      reset: vm.reset_7d,
    },
  ]
  // Team 高级席位：Fable 有自己的 7 天额度（只有支持的账号有这个读数）。
  const fable = vm.utilization_7d_fable
  if (vm.has_token && fable != null && Number.isFinite(Number(fable))) {
    windows.push({
      key: 'fable',
      label: 'FABLE',
      pct: Math.max(0, Math.min(100, Number(fable) * 100)),
      note: null,
      reset: vm.reset_7d_fable ?? null,
      windowMinutes: 7 * 24 * 60,
    })
  }
  return windows
}

/**
 * 刀片主体画什么：读数表，或一句说明加一步动作。
 * `unprobed` = 有凭证但没有任何窗口实测值——画 0% 会冒充「还很空」。
 */
export type BladeState = 'live' | 'dead' | 'vacant' | 'unprobed'

export function bladeState(vm: Vm): BladeState {
  const zone = zoneOf(vm)
  if (zone === 'dead') return 'dead'
  if (zone === 'none' || !vm.has_token) return 'vacant'
  // Codex 只看 7D、Antigravity 看模型组：有一个读数就算已探测。
  if (vmKindOf(vm) !== 'claude')
    return vmWindows(vm).some((w) => w.pct != null) ? 'live' : 'unprobed'
  if (!windowProbed(vm, '5h') && !windowProbed(vm, '7d')) return 'unprobed'
  return 'live'
}

// ---------- 机架 ----------

export type RackZone = { zone: ZoneDef; vms: Vm[] }

export type Rack = {
  /** 节点 id；本机为 null。 */
  nodeId: string | null
  label: string
  zones: RackZone[]
  /** 本机架内当前可见的槽位（已应用分区筛选）。 */
  vms: Vm[]
}

/**
 * 按节点分机架，机架内按分区分段。入参应已排好序（`sortVms`），
 * 段内保持原顺序。本机架排第一，其余按标签。空机架不返回。
 */
export function buildRacks(vms: Vm[], filter: VmZoneFilter = 'all'): Rack[] {
  const byNode = new Map<string | null, Vm[]>()
  for (const vm of vms) {
    if (filter !== 'all' && zoneOf(vm) !== filter) continue
    const id = vm.node_id || null
    const list = byNode.get(id)
    if (list) list.push(vm)
    else byNode.set(id, [vm])
  }
  const racks: Rack[] = []
  for (const [nodeId, list] of byNode) {
    racks.push({
      nodeId,
      label: nodeId
        ? list.find((vm) => vm.node_name)?.node_name || nodeId
        : '本机',
      zones: ZONES.map((zone) => ({
        zone,
        vms: list.filter((vm) => zoneOf(vm) === zone.key),
      })).filter((z) => z.vms.length),
      vms: list,
    })
  }
  return racks.sort((a, b) =>
    a.nodeId === null
      ? -1
      : b.nodeId === null
        ? 1
        : a.label.localeCompare(b.label)
  )
}

export type RackTotals = {
  groups: Record<FleetGroup, number>
  seatsUsed: number
  seatsMax: number
  /** 5H / 7D / 总计，逐行与单台 `vmCostLedger` 同口径相加；5H 只算 Claude 槽，没有 Claude 槽时不列。 */
  ledger: VmLedgerRow[]
}

export function rackTotals(
  vms: Vm[],
  accounts?: UsageAccountRow[]
): RackTotals {
  const t: RackTotals = {
    groups: {
      pool: 0,
      restricted: 0,
      off: 0,
      none: 0,
      bad: 0,
      revoke: 0,
      unschedulable: 0,
      host_verified: 0,
      pending: 0,
      host_failed: 0,
    },
    seatsUsed: 0,
    seatsMax: 0,
    ledger: [],
  }
  const seenAccounts = new Set<string>()
  for (const vm of vms) {
    t.groups[fleetGroup(vm)] += 1
    if (vm.seats_max != null) {
      t.seatsUsed += Number(vm.seats_used) || 0
      t.seatsMax += Number(vm.seats_max) || 0
    }
    const rows = vmCostLedger(vm, accounts)
    const accountKey = isCodexVm(vm)
      ? `openai:${vm.org_uuid || vm.id}`
      : vm.account_uuid || vm.id
    const countTotal = !vm.lifetime_usage || !seenAccounts.has(accountKey)
    if (vm.lifetime_usage) seenAccounts.add(accountKey)
    // 5H 只算 Claude 槽：Codex / Antigravity 没有 5 小时窗口。
    const mixed = rows.map(({ note: _note, ...r }) =>
      r.key === 'total'
        ? { ...r, label: '总费用' }
        : r.key === '5h' && !hasFiveHourWindow(vm)
          ? { ...r, cost: 0, tokens: 0 }
          : r
    )
    t.ledger = t.ledger.length
      ? t.ledger.map((r, i) => ({
          ...r,
          cost: r.cost + (r.key === 'total' && !countTotal ? 0 : mixed[i].cost),
          tokens:
            r.tokens + (r.key === 'total' && !countTotal ? 0 : mixed[i].tokens),
        }))
      : mixed
  }
  // 整个机架没有 Claude 槽时不列 5H。
  if (!vms.some(hasFiveHourWindow))
    t.ledger = t.ledger.filter((r) => r.key !== '5h')
  return t
}
