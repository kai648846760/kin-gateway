import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtExpiresAt } from '@/lib/format'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Switch } from '@/components/ui/switch'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { useVmPerms } from '@/features/vm/vm-perms'

type AutoReset = { week: boolean; expiring: boolean; lead_minutes: number }

const LEADS = [3, 5, 10, 15, 30, 60, 120, 180, 360, 720, 1440]

const WHY: Record<string, string> = {
  week: '周额度用完',
  expiring: '快过期',
  hand: '手动',
}

function leadLabel(m: number) {
  return m >= 60 ? `${m / 60} 小时` : `${m} 分钟`
}

/**
 * Codex 重置卡自动使用：
 * - 周额度用完时：每周窗口用到 100% 且还没到重置时间，用一张（每周最多一张）；
 * - 快过期前：有卡在设定时间内过期、且账号已经用过额度，就先用掉，免得浪费。
 * 后台每几分钟检查一次；用卡记录列在下面。
 */
export function CodexAutoResetCard({ vm }: { vm: Vm }) {
  const qc = useQueryClient()
  const perms = useVmPerms()
  const cfg: AutoReset = {
    week: vm.codex_auto_reset?.week === true,
    expiring: vm.codex_auto_reset?.expiring === true,
    lead_minutes: vm.codex_auto_reset?.lead_minutes || 30,
  }
  const save = useMutation({
    mutationFn: (next: Partial<AutoReset>) =>
      api(`/api/panel/vms/${encodeURIComponent(vm.id)}/codex-auto-reset`, {
        method: 'PUT',
        body: JSON.stringify({ ...cfg, ...next }),
      }),
    onSuccess: async () => {
      toast.success('已保存重置卡自动使用设置')
      await Promise.all([
        qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
      ])
    },
    onError: (e: Error) => toast.error(e.message),
  })
  const canEdit = perms.usageQuery && !save.isPending
  const used = [...(vm.codex_resets_used || [])].reverse()
  return (
    <Card>
      <CardHeader className='pb-2'>
        <CardTitle className='text-sm'>重置卡自动使用</CardTitle>
      </CardHeader>
      <CardContent className='space-y-3 pt-0 text-sm'>
        <label className='flex items-center justify-between gap-3'>
          <span>
            周额度用完时
            <span className='block text-xs text-muted-foreground'>
              每周窗口用到 100% 时用一张，每周最多一张
            </span>
          </span>
          <Switch
            checked={cfg.week}
            disabled={!canEdit}
            onCheckedChange={(week) => save.mutate({ week })}
          />
        </label>
        <label className='flex items-center justify-between gap-3'>
          <span>
            快过期前
            <span className='block text-xs text-muted-foreground'>
              卡快过期且账号已用过额度时先用掉
            </span>
          </span>
          <Switch
            checked={cfg.expiring}
            disabled={!canEdit}
            onCheckedChange={(expiring) => save.mutate({ expiring })}
          />
        </label>
        <div className='flex items-center justify-between gap-3'>
          <span className='text-muted-foreground'>过期前多久用</span>
          <Select
            value={String(cfg.lead_minutes)}
            disabled={!canEdit || !cfg.expiring}
            onValueChange={(v) => save.mutate({ lead_minutes: Number(v) })}
          >
            <SelectTrigger className='h-8 w-28'>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {LEADS.map((m) => (
                <SelectItem key={m} value={String(m)}>
                  {leadLabel(m)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className='border-t pt-2'>
          <div className='mb-1 text-xs text-muted-foreground'>最近用卡</div>
          {used.length ? (
            <ul className='space-y-0.5 text-xs'>
              {used.map((r, i) => (
                <li key={`${r.at}-${i}`} className='flex justify-between gap-2'>
                  <span>{fmtExpiresAt(r.at)}</span>
                  <span className='text-muted-foreground'>
                    {WHY[r.why || ''] || r.why}
                    {r.ok === false ? ` · 失败${r.code ? `（${r.code}）` : ''}` : ''}
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className='text-xs text-muted-foreground'>还没有用过</p>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
