import type { Vm } from '@/types/panel-vm'
import { expiresAtToMs } from '@/lib/quota-time'
import { usedPctOf } from '@/lib/format'
import { accountUsable } from '@/lib/vm-status'

export type PoolQuotaSeg = { id: string; name: string; usedPct: number; probed: boolean; resetAt: number }
export type PoolWindow = {
  key: '5h' | '7d' | 'fable'
  label: string
  segs: PoolQuotaSeg[]
  capacity: number
  usedAccounts: number
  remainAccounts: number
  remainPct: number
}

export function windowProbed(vm: Vm, window: '5h' | '7d'): boolean {
  return Boolean((window === '5h' ? vm.utilization_5h : vm.utilization_7d) != null || vm.codex_usage?.windows?.some((item) => item.id === window && item.used_percent != null))
}

function buildWindow(key: PoolWindow['key'], label: string, segs: PoolQuotaSeg[]): PoolWindow {
  segs.sort((left, right) => right.usedPct - left.usedPct)
  const usedAccounts = segs.reduce((sum, item) => sum + item.usedPct / 100, 0)
  const capacity = segs.length
  return { key, label, segs, capacity, usedAccounts, remainAccounts: capacity - usedAccounts, remainPct: capacity ? ((capacity - usedAccounts) / capacity) * 100 : 0 }
}

/** 账号带 Team 高级席位的 Fable 7 天窗口（有读数才算）。 */
function fableUtil(vm: Vm): number | null {
  const raw = vm.utilization_7d_fable
  const n = Number(raw)
  return raw == null || !Number.isFinite(n) ? null : Math.max(0, Math.min(100, n * 100))
}

export function poolQuota(vms: Vm[]): { windows: PoolWindow[]; eligible: number; withToken: number } {
  const usable = vms.filter(accountUsable)
  const windows: PoolWindow[] = (['5h', '7d'] as const).map((key) => buildWindow(key, `${key} 窗口`, usable.map((vm) => ({
    id: vm.id,
    name: String(vm.name || vm.id),
    usedPct: usedPctOf(vm, key),
    probed: windowProbed(vm, key),
    resetAt: expiresAtToMs(key === '5h' ? vm.reset_5h : vm.reset_7d),
  }))))
  // Fable 周额度只有 Team 高级席位有；没有这种账号就不画这一格。
  const fable = usable.filter((vm) => fableUtil(vm) != null)
  if (fable.length) {
    windows.push(buildWindow('fable', 'Fable 7d 窗口', fable.map((vm) => ({
      id: vm.id,
      name: String(vm.name || vm.id),
      usedPct: fableUtil(vm) ?? 0,
      probed: true,
      resetAt: expiresAtToMs(vm.reset_7d_fable),
    }))))
  }
  return { windows, eligible: usable.length, withToken: vms.filter((vm) => vm.has_token).length }
}
