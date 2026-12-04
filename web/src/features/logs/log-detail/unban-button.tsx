import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { RequestBans } from '@/types/panel-routing'
import type { UsageLogRow } from '@/types/panel-usage-logs'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/confirm-dialog'
import {
  keyPenaltiesQueryOptions,
  refusalGuardsQueryOptions,
} from '@/features/risk/queries'
import {
  banItemLabel,
  banItemState,
  blockedByKeyPenalty,
  blockedByRefusal,
  fingerprintUnknown,
  requestBansPath,
} from './unban-model'

export function UnbanButton({ row }: { row: UsageLogRow }) {
  const [open, setOpen] = useState(false)
  const qc = useQueryClient()
  const requestId = row.requestId || ''
  const plan = useQuery({
    queryKey: ['panel', 'request-bans', requestId] as const,
    queryFn: () => api<RequestBans>(requestBansPath(requestId)),
    enabled: open && !!requestId,
    staleTime: 0,
  })
  const lift = useMutation({
    mutationFn: () =>
      api<RequestBans>(requestBansPath(requestId), {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true }),
      }),
    onSuccess: async (data) => {
      const n = data.lifted?.length ?? 0
      toast.success(n ? `已解除 ${n} 条封禁记录` : '没有需要解除的记录')
      setOpen(false)
      await Promise.all([
        qc.invalidateQueries({
          queryKey: ['panel', 'request-bans', requestId],
        }),
        qc.invalidateQueries({
          queryKey: refusalGuardsQueryOptions().queryKey,
        }),
        qc.invalidateQueries({
          queryKey: keyPenaltiesQueryOptions().queryKey,
        }),
      ])
    },
    onError: (error: Error) => toast.error(error.message),
  })
  if (!requestId) return null
  const items = plan.data?.items ?? []
  const keyBanned = blockedByKeyPenalty(row)
  const blocked = blockedByRefusal(row) || keyBanned

  return (
    <>
      <Button
        size='sm'
        variant={blocked ? 'default' : 'outline'}
        className='h-7 cursor-pointer px-2 text-xs'
        onClick={() => setOpen(true)}
      >
        解禁
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        className='z-[100] sm:max-w-xl'
        overlayClassName='z-[95]'
        title='解禁这条请求的调用方'
        desc={
          plan.isLoading
            ? '正在查这条请求的会话、设备和 Key 有哪些封禁记录…'
            : plan.error
              ? (plan.error as Error).message
              : items.length
                ? keyBanned
                  ? '会一次解除下面这些记录。Key 解封后违规次数保留，再犯接着往上一级封；要清零到「风险审计 → 惩罚」。'
                  : '会一次解除下面这些记录。解除设备时，它被记过违规的会话也一并解除。上游再次拒答时会重新封禁。'
                : keyBanned
                  ? '这个 Key 目前没有封禁（可能已到期或已解封）。'
                  : '这条请求的会话和设备目前没有封禁记录。'
        }
        confirmText={items.length ? `全部解除（${items.length}）` : '解除'}
        cancelBtnText='取消'
        destructive
        disabled={!items.length || plan.isLoading}
        isLoading={lift.isPending}
        handleConfirm={() => lift.mutate()}
      >
        {plan.data ? (
          <div className='space-y-2 text-xs'>
            <p className='break-all text-muted-foreground'>
              会话 <code>{plan.data.session_id || '—'}</code> · 设备{' '}
              <code>{plan.data.device_id || '—'}</code>
              {plan.data.api_key_id ? (
                <>
                  {' '}
                  · Key <code>{row.keyName || plan.data.api_key_id}</code>
                </>
              ) : null}
            </p>
            {items.length ? (
              <ul className='max-h-64 divide-y overflow-y-auto rounded-md border'>
                {items.map((item) => (
                  <li key={`${item.store}:${item.key}`} className='px-3 py-2'>
                    <p className='font-medium'>
                      {banItemLabel(item)}
                      <span className='ml-2 font-normal text-muted-foreground'>
                        {banItemState(item)}
                        {item.violations
                          ? ` · 第 ${item.violations} 次违规`
                          : ''}
                        {item.hit_count != null
                          ? ` · 命中 ${item.hit_count}`
                          : ''}
                      </span>
                    </p>
                    <p className='break-all text-muted-foreground'>
                      <code>
                        {item.store === 'api_key'
                          ? row.keyName || item.identity_value
                          : item.identity_value}
                      </code>
                      {item.reason ? ` · ${item.reason}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            ) : null}
            {fingerprintUnknown(row, items) ? (
              <p className='text-amber-700 dark:text-amber-400'>
                这条请求是正文指纹命中的，但这条日志没有记下是哪条指纹（2.1.60
                之前的记录），需要到「风险审计 → 拒答指纹」里删除。
              </p>
            ) : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  )
}
