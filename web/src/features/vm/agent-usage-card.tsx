import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtExpiresAt } from '@/lib/format'
import { vmKindOf } from '@/lib/vm-kind'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { Field, Meter } from '@/features/vm/detail-section-primitives'
import { formatCodexCreditBalance } from '@/features/vm/openai-credits'
import { vmQueryOptions, vmsListQueryOptions } from '@/features/vm/queries'
import { useVmPerms } from '@/features/vm/vm-perms'

function windowLabel(w: { label?: string; window_minutes?: number | null }) {
  const m = Number(w.window_minutes)
  if (m === 300) return '5 小时'
  if (m === 10080) return '每周'
  if (m > 0)
    return m % 1440 === 0 ? `${m / 1440} 天` : `${Math.round(m / 60)} 小时`
  return w.label || '窗口'
}

function useRefresh(vm: Vm) {
  const qc = useQueryClient()
  const agy = vmKindOf(vm) === 'agy'
  return useMutation({
    mutationFn: () =>
      api(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/${agy ? 'agy-quota' : 'openai-quota'}/refresh`,
        { method: 'POST' }
      ),
    onSuccess: async () => {
      toast.success('已刷新额度')
      await Promise.all([
        qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey }),
        qc.invalidateQueries({ queryKey: vmsListQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
      ])
    },
    onError: (e: Error) => toast.error(e.message),
  })
}

/**
 * Codex / Antigravity 槽的额度，各自的展示方式：
 * - Codex：7 天窗口（不显示 5 小时窗口）、积分余额、重置卡；
 *   每几分钟用槽内 CLI 的登录读一次 ChatGPT 用量，请求后也从回答里更新。
 * - Antigravity：`agy /usage` 的模型组额度（Gemini / Claude & GPT…，每周）。
 */
export function AgentUsageCard({ vm }: { vm: Vm }) {
  const kind = vmKindOf(vm)
  const perms = useVmPerms()
  const refresh = useRefresh(vm)
  // Codex 只看 7 天窗口：5 小时窗口不显示
  const codexWindows = (vm.codex_usage?.windows || []).filter(
    (w) =>
      w.used_percent != null &&
      w.id !== '5h' &&
      Number(w.window_minutes) !== 300
  )
  const groups = vm.agy_quota?.groups || []
  const balance = formatCodexCreditBalance(vm.codex_credits?.balance)
  const showCredits =
    kind === 'codex' &&
    vm.codex_credits?.has_credits &&
    !vm.codex_credits?.unlimited &&
    balance
  const cards = vm.reset_credits?.available_count ?? null
  const soonest = (vm.reset_credits?.credits || [])
    .map((c) => c.expires_at)
    .filter(Boolean)
    .sort()[0]
  const checkedAt =
    kind === 'agy' ? vm.agy_quota?.checked_at : vm.reset_credits?.fetched_at
  return (
    <Card>
      <CardHeader className='flex flex-row items-center justify-between pb-2'>
        <CardTitle className='text-sm'>额度</CardTitle>
        {perms.usageQuery && vm.has_token ? (
          <Button
            size='sm'
            variant='ghost'
            className='h-7 px-2 text-xs'
            disabled={refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            <RefreshCw
              className={refresh.isPending ? 'size-3.5 animate-spin' : 'size-3.5'}
            />
            主动查询
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className='space-y-3 pt-0'>
        {kind === 'codex' && codexWindows.length
          ? codexWindows.map((w) => (
              <Meter
                key={w.id || windowLabel(w)}
                label={`${windowLabel(w)}已用`}
                value={Math.round(Number(w.used_percent))}
                hint={w.reset_at ? `${fmtExpiresAt(w.reset_at)} 重置` : undefined}
              />
            ))
          : null}
        {kind === 'agy' && groups.length
          ? groups.map((g) => (
              <Meter
                key={g.id || g.label}
                label={`${g.label || g.id} · ${windowLabel(g)}已用`}
                value={Math.round(Number(g.used_percent || 0))}
                hint={g.reset_at ? `${fmtExpiresAt(g.reset_at)} 重置` : undefined}
              />
            ))
          : null}
        {(kind === 'codex' && !codexWindows.length) ||
        (kind === 'agy' && !groups.length) ? (
          <p className='text-xs leading-relaxed text-muted-foreground'>
            {vm.has_token
              ? kind === 'agy' && vm.agy_quota?.error
                ? `读取失败：${vm.agy_quota.error}`
                : '还没有读数：点「主动查询」读一次（之后每几分钟自动读）。'
              : '登录后显示。'}
          </p>
        ) : null}
        {kind === 'codex' ? (
          <div className='divide-y'>
            {showCredits ? (
              <Field label='积分' compact>
                <span className='whitespace-nowrap tabular-nums'>{balance} credits</span>
              </Field>
            ) : null}
            {cards != null ? (
              <Field label='重置卡' compact>
                <span className='text-end tabular-nums'>
                  {cards} 张
                  {soonest ? (
                    <span className='block text-xs whitespace-nowrap text-muted-foreground'>
                      最早 {fmtExpiresAt(soonest)} 过期
                    </span>
                  ) : null}
                </span>
              </Field>
            ) : null}
          </div>
        ) : null}
        {checkedAt ? (
          <p className='text-[11px] text-muted-foreground'>
            读取于 {fmtExpiresAt(checkedAt)}
          </p>
        ) : null}
      </CardContent>
    </Card>
  )
}

/**
 * 概览页「额度」栏的 Antigravity 部分：agy /usage 的模型组额度 + 刷新按钮。
 */
export function AgyQuotaPanel({ vm }: { vm: Vm }) {
  const perms = useVmPerms()
  const refresh = useRefresh(vm)
  const groups = vm.agy_quota?.groups || []
  return (
    <div className='grid gap-3'>
      {groups.length ? (
        groups.map((g) => (
          <Meter
            key={g.id || g.label}
            label={`${g.label || g.id} · ${windowLabel(g)}已用`}
            value={Math.round(Number(g.used_percent || 0))}
            hint={g.reset_at ? `${fmtExpiresAt(g.reset_at)} 重置` : undefined}
          />
        ))
      ) : (
        <p className='text-xs leading-relaxed text-muted-foreground'>
          {vm.has_token
            ? vm.agy_quota?.error
              ? `读取失败：${vm.agy_quota.error}`
              : '还没有读数：点「主动查询」读一次（之后每几分钟自动读）。'
            : '登录后显示。'}
        </p>
      )}
      <div className='flex flex-wrap items-center gap-2'>
        {perms.usageQuery && vm.has_token ? (
          <Button
            size='sm'
            variant='outline'
            disabled={refresh.isPending}
            loading={refresh.isPending}
            onClick={() => refresh.mutate()}
          >
            <RefreshCw className='size-3.5' />
            主动查询
          </Button>
        ) : null}
        {vm.agy_quota?.checked_at ? (
          <span className='text-[11px] text-muted-foreground'>
            读取于 {fmtExpiresAt(vm.agy_quota.checked_at)}
          </span>
        ) : null}
      </div>
    </div>
  )
}

/** 虚拟机卡片上的 Antigravity 额度按钮：重新读一次 agy /usage。 */
export function AgyQuotaAction({ vm }: { vm: Vm }) {
  const perms = useVmPerms()
  const refresh = useRefresh(vm)
  if (!perms.usageQuery || !vm.has_token) return null
  return (
    <Button
      size='sm'
      variant='ghost'
      className='h-7 px-2 text-xs'
      disabled={refresh.isPending}
      onClick={() => refresh.mutate()}
    >
      <RefreshCw
        className={refresh.isPending ? 'size-3.5 animate-spin' : 'size-3.5'}
      />
      {refresh.isPending ? '查询中' : '主动查询'}
    </Button>
  )
}
