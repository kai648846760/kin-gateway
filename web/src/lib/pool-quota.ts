import type { Vm } from '@/types/panel-vm'
import { expiresAtToMs } from '@/lib/quota-time'
import { usedPctOf } from '@/lib/format'
import { vmKindOf, type VmKind } from '@/lib/vm-kind'
import { accountUsable } from '@/lib/vm-status'

export type PoolQuotaSeg = { id: string; name: string; usedPct: number; probed: boolean; resetAt: number }
export type PoolWindow = {
  key: string
  label: string
  /** 「账号」或「高级席位」：容量的单位。 */
  unit: string
  segs: PoolQuotaSeg[]
  capacity: number
  usedAccounts: number
  remainAccounts: number
  remainPct: number
}
export type PoolGroup = {
  kind: VmKind
  label: string
  windows: PoolWindow[]
  eligible: number
  withToken: number
}

export function windowProbed(vm: Vm, window: '5h' | '7d'): boolean {
  return Boolean((window === '5h' ? vm.utilization_5h : vm.utilization_7d) != null || vm.codex_usage?.windows?.some((item) => item.id === window && item.used_percent != null))
}

function buildWindow(key: string, label: string, segs: PoolQuotaSeg[], unit = '账号'): PoolWindow {
  segs.sort((left, right) => right.usedPct - left.usedPct)
  const usedAccounts = segs.reduce((sum, item) => sum + item.usedPct / 100, 0)
  const capacity = segs.length
  return { key, label, unit, segs, capacity, usedAccounts, remainAccounts: capacity - usedAccounts, remainPct: capacity ? ((capacity - usedAccounts) / capacity) * 100 : 0 }
}

const clampPct = (n: number) => Math.max(0, Math.min(100, n))
const segName = (vm: Vm) => String(vm.name || vm.id)

/** 账号带 Team 高级席位的 Fable 7 天窗口（有读数才算）。 */
function fableUtil(vm: Vm): number | null {
  const raw = vm.utilization_7d_fable
  const n = Number(raw)
  return raw == null || !Number.isFinite(n) ? null : clampPct(n * 100)
}

function claudeWindows(usable: Vm[]): PoolWindow[] {
  const windows = (['5h', '7d'] as const).map((key) => buildWindow(key, `${key} 窗口`, usable.map((vm) => ({
    id: vm.id,
    name: segName(vm),
    usedPct: usedPctOf(vm, key),
    probed: windowProbed(vm, key),
    resetAt: expiresAtToMs(key === '5h' ? vm.reset_5h : vm.reset_7d),
  }))))
  // Fable 周额度只有 Team 高级席位有；没有这种账号就不画这一格。
  const fable = usable.filter((vm) => fableUtil(vm) != null)
  if (fable.length) {
    windows.push(buildWindow('fable', 'Fable 7d 窗口', fable.map((vm) => ({
      id: vm.id,
      name: segName(vm),
      usedPct: fableUtil(vm) ?? 0,
      probed: true,
      resetAt: expiresAtToMs(vm.reset_7d_fable),
    })), '高级席位'))
  }
  return windows
}

/**
 * Codex：窗口跟账号走（Plus / Pro 有 5 小时 + 每周，有的账号只有每周）。
 * 只画至少一个账号有读数的窗口；全没探测过时仍画每周一格（虚线段）。
 */
function codexWindows(usable: Vm[]): PoolWindow[] {
  const has = (id: string) => usable.some((vm) => vm.codex_usage?.windows?.some((w) => w.id === id && w.used_percent != null))
  const ids = (['5h', '7d'] as const).filter(has)
  if (!ids.length) ids.push('7d')
  return ids.map((key) => {
    // 有读数却没有这一窗口的账号不受它限制，不计入容量；还没读数的按未探测计。
    const own = usable.filter((vm) => {
      const ws = vm.codex_usage?.windows || []
      return !ws.some((w) => w.used_percent != null) || ws.some((w) => w.id === key)
    })
    return buildWindow(`codex-${key}`, key === '5h' ? '5 小时' : '每周', own.map((vm) => {
      const w = vm.codex_usage?.windows?.find((row) => row.id === key)
      return {
        id: vm.id,
        name: segName(vm),
        usedPct: usedPctOf(vm, key),
        probed: w?.used_percent != null,
        resetAt: expiresAtToMs(w?.reset_at),
      }
    }))
  })
}

/**
 * Antigravity：额度按模型组算（Gemini / Claude & GPT…），每组各自的周期，
 * 组名与周期来自账号自己的额度读数（`vm.agy_quota.groups`）。
 */
function agyWindows(usable: Vm[]): PoolWindow[] {
  const order: string[] = []
  const labels = new Map<string, string>()
  for (const vm of usable) {
    for (const g of vm.agy_quota?.groups || []) {
      const id = String(g.id || g.label || '')
      if (!id) continue
      if (!labels.has(id)) {
        order.push(id)
        labels.set(id, String(g.label || id))
      }
    }
  }
  if (!order.length) {
    return [buildWindow('agy', '额度', usable.map((vm) => ({ id: vm.id, name: segName(vm), usedPct: 0, probed: false, resetAt: 0 })))]
  }
  return order.map((id) => buildWindow(`agy-${id}`, labels.get(id) || id, usable.map((vm) => {
    const g = (vm.agy_quota?.groups || []).find((row) => String(row.id || row.label || '') === id)
    return {
      id: vm.id,
      name: segName(vm),
      usedPct: g?.used_percent != null ? clampPct(Number(g.used_percent)) : 0,
      probed: g?.used_percent != null,
      resetAt: expiresAtToMs(g?.reset_at),
    }
  })))
}

const GROUP_LABEL: Record<VmKind, string> = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' }

/**
 * 号池额度按槽位类型分组：Claude / Codex / Antigravity 各算各的，
 * 只出现有槽位的类型。容量按「有效凭证」计，口径同 KPI「可用账号」。
 */
export function poolQuotaGroups(vms: Vm[]): PoolGroup[] {
  const groups: PoolGroup[] = []
  for (const kind of ['claude', 'codex', 'agy'] as const) {
    const mine = vms.filter((vm) => vmKindOf(vm) === kind)
    if (!mine.length) continue
    const usable = mine.filter(accountUsable)
    const windows = kind === 'claude' ? claudeWindows(usable) : kind === 'codex' ? codexWindows(usable) : agyWindows(usable)
    groups.push({ kind, label: GROUP_LABEL[kind], windows, eligible: usable.length, withToken: mine.filter((vm) => vm.has_token).length })
  }
  return groups
}
