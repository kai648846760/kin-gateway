import type { Vm } from '@/types/panel-vm'
import { expiresAtToMs } from '@/lib/quota-time'
import { usedPctOf } from '@/lib/format'
import { accountUsable } from '@/lib/vm-status'

export type PoolQuotaSeg = { id: string; name: string; usedPct: number; probed: boolean; resetAt: number }
export type PoolWindow = {
  key: '5h' | '7d'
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

export function poolQuota(vms: Vm[]): { windows: [PoolWindow, PoolWindow]; eligible: number; withToken: number } {
  const usable = vms.filter(accountUsable)
  const windows = (['5h', '7d'] as const).map((key) => buildWindow(key, `${key} 窗口`, usable.map((vm) => ({
    id: vm.id,
    name: String(vm.name || vm.id),
    usedPct: usedPctOf(vm, key),
    probed: windowProbed(vm, key),
    resetAt: expiresAtToMs(key === '5h' ? vm.reset_5h : vm.reset_7d),
  })))) as [PoolWindow, PoolWindow]
  return { windows, eligible: usable.length, withToken: vms.filter((vm) => vm.has_token).length }
}
