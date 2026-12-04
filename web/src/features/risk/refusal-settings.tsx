import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  RefusalGuardConfig,
  RefusalSessionBlock,
  RequestBanItem,
} from '@/types/panel-routing'
import type {
  UsageLogRow,
  UsageLogsBatchResult,
} from '@/types/panel-usage-logs'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtExpiresAt } from '@/lib/format'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Group, ToggleItem, ToggleList } from './blocks'
import { refusalGuardsQueryOptions } from './queries'
import { RiskPolicyForm } from './risk-policy-form'

const SIMILARITY_CHOICES = [80, 85, 90, 95] as const

const SESSION_BLOCK_REASONS: Record<string, string> = {
  upstream_refusal: '上游拒答',
  third_party_client: '第三方客户端（额外用量）',
}

function sessionBlockReason(reason: string | null | undefined) {
  const key = reason || 'upstream_refusal'
  return SESSION_BLOCK_REASONS[key] ?? key
}

function shortFp(fp: string) {
  const s = String(fp || '')
  if (s.length <= 16) return s
  return `${s.slice(0, 10)}…${s.slice(-6)}`
}

export function RefusalSettings({
  section,
  onDirtyChange,
}: {
  section: 'preflight' | 'jev'
  onDirtyChange: (dirty: boolean) => void
}) {
  const qc = useQueryClient()
  const q = useQuery(refusalGuardsQueryOptions())

  const save = useMutation({
    mutationFn: (patch: Partial<RefusalGuardConfig>) =>
      api<RefusalGuardConfig>('/api/panel/refusal-guards', {
        method: 'PUT',
        body: JSON.stringify(patch),
      }),
    onSuccess: async (data) => {
      toast.success(section === 'jev' ? '已保存降级策略' : '已保存前置策略')
      qc.setQueryData(refusalGuardsQueryOptions().queryKey, data)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (q.error) return <SettingsError error={q.error} />
  if (!q.data) return <SettingsLoading />
  const data = q.data
  const similarity = data.similarity ?? 90

  return (
    <div className='space-y-8 p-4'>
      {section === 'preflight' && (
        <Group
          title='何时拦截'
          hint='上游策略拒答回填为指纹。重复命中返回不可重试的 400；相似匹配只比较用户正文。开关立即生效。'
        >
          <ToggleList>
            <ToggleItem
              label='封锁拒答会话'
              desc='上游拒答一次，或把它识别为第三方客户端（额外用量计费）一次，这个会话（含子 agent）永久不再转发，也不换号重试；不受下面总开关影响'
            >
              <Switch
                checked={data.session_block_enabled !== false}
                disabled={save.isPending}
                onCheckedChange={(session_block_enabled) =>
                  save.mutate({ session_block_enabled })
                }
              />
            </ToggleItem>
            <ToggleItem
              label='拦截重复拒答'
              desc='REFUSAL_GUARD=0 时不使用拒答缓存'
            >
              <Switch
                checked={data.enabled}
                disabled={save.isPending}
                onCheckedChange={(enabled) => save.mutate({ enabled })}
              />
            </ToggleItem>
            <ToggleItem label='近似拦截' desc='不含共享 system'>
              <Switch
                checked={data.similarity_enabled !== false}
                disabled={save.isPending || !data.enabled}
                onCheckedChange={(similarity_enabled) =>
                  save.mutate({ similarity_enabled })
                }
              />
            </ToggleItem>
            <ToggleItem
              label='启用分级封禁'
              desc='设备／机器按违规次数升级；违规会话永久阻止。'
            >
              <Switch
                checked={data.device_block_enabled !== false}
                disabled={save.isPending || !data.enabled}
                onCheckedChange={(device_block_enabled) =>
                  save.mutate({ device_block_enabled })
                }
              />
            </ToggleItem>
            <ToggleItem label='相似度' desc='越高越不容易误伤'>
              <div
                role='radiogroup'
                aria-label='相似度'
                className='flex rounded-lg bg-muted p-0.5'
              >
                {SIMILARITY_CHOICES.map((choice) => (
                  <button
                    key={choice}
                    type='button'
                    role='radio'
                    aria-checked={similarity === choice}
                    disabled={
                      save.isPending ||
                      !data.enabled ||
                      data.similarity_enabled === false
                    }
                    onClick={() => save.mutate({ similarity: choice })}
                    className='cursor-pointer rounded-md px-2 py-1 text-xs text-muted-foreground tabular-nums transition-colors duration-200 hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50 aria-checked:bg-background aria-checked:text-foreground aria-checked:shadow-sm'
                  >
                    {choice}%
                  </button>
                ))}
              </div>
            </ToggleItem>
          </ToggleList>
        </Group>
      )}
      <RiskPolicyForm
        key={JSON.stringify(data.risk_audit)}
        section={section}
        value={data.risk_audit}
        pending={save.isPending}
        onDirtyChange={onDirtyChange}
        onSave={(risk_audit) => save.mutate({ risk_audit })}
      />
    </div>
  )
}

function SettingsError({ error }: { error: Error }) {
  return (
    <p className='p-4 text-sm text-destructive' role='alert'>
      {error.message}
    </p>
  )
}

function SettingsLoading() {
  return (
    <div
      className='h-40 animate-pulse bg-muted/40 motion-reduce:animate-none'
      aria-busy='true'
    />
  )
}

export function RefusalRecords({
  onOpen,
}: {
  onOpen: (row: UsageLogRow) => void
}) {
  const qc = useQueryClient()
  const q = useQuery(refusalGuardsQueryOptions())
  const [clearOpen, setClearOpen] = useState(false)
  const [clearDevicesOpen, setClearDevicesOpen] = useState(false)
  const [clearSessionsOpen, setClearSessionsOpen] = useState(false)
  const [deleteFp, setDeleteFp] = useState<string | null>(null)
  const [unblockId, setUnblockId] = useState<string | null>(null)
  const [pendingSession, setPendingSession] = useState<string | null>(null)

  const source = useMutation({
    mutationFn: async (item: {
      source_request_id?: string | null
      session_id?: string | null
    }) => {
      const params = new URLSearchParams({
        request_id: item.source_request_id || '',
        include_muted: '1',
        limit: '1',
      })
      if (item.session_id) params.set('session_id', item.session_id)
      const result = await api<UsageLogsBatchResult>(
        `/api/panel/usage-logs?${params}`
      )
      if (!result.logs[0]) throw new Error('原始请求日志已过保留期或未保存。')
      return result.logs[0]
    },
    onSuccess: onOpen,
    onError: (error: Error) => toast.error(error.message),
  })

  const remove = useMutation({
    mutationFn: (fingerprint: string) =>
      api<RefusalGuardConfig>(`/api/panel/refusal-guards/${fingerprint}`, {
        method: 'DELETE',
      }),
    onSuccess: async () => {
      toast.success('已删除指纹')
      setDeleteFp(null)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const clear = useMutation({
    mutationFn: () =>
      api<RefusalGuardConfig>('/api/panel/refusal-guards', {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true }),
      }),
    onSuccess: async () => {
      toast.success('已清空拒答缓存')
      setClearOpen(false)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const unblock = useMutation({
    mutationFn: (deviceId: string) =>
      api<RefusalGuardConfig & { lifted?: RequestBanItem[] }>(
        '/api/panel/refusal-device-blocks',
        {
          method: 'DELETE',
          body: JSON.stringify({ device_id: deviceId }),
        }
      ),
    onSuccess: async (data) => {
      const extra = (data.lifted?.length ?? 1) - 1
      toast.success(
        extra > 0 ? `已解除，并一并解除 ${extra} 条关联的会话封禁` : '已解除'
      )
      setUnblockId(null)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const clearDevices = useMutation({
    mutationFn: () =>
      api<RefusalGuardConfig>('/api/panel/refusal-device-blocks', {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true }),
      }),
    onSuccess: async () => {
      toast.success('已清空 device 封禁')
      setClearDevicesOpen(false)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const unblockSessionBlock = useMutation({
    mutationFn: (sessionId: string) =>
      api<RefusalGuardConfig>('/api/panel/refusal-session-blocks', {
        method: 'DELETE',
        body: JSON.stringify({ session_id: sessionId }),
      }),
    onSuccess: async () => {
      toast.success('已解除会话封锁')
      setPendingSession(null)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const clearSessions = useMutation({
    mutationFn: () =>
      api<RefusalGuardConfig>('/api/panel/refusal-session-blocks', {
        method: 'DELETE',
        body: JSON.stringify({ confirm: true }),
      }),
    onSuccess: async () => {
      toast.success('已解除全部会话封锁')
      setClearSessionsOpen(false)
      await qc.invalidateQueries({
        queryKey: refusalGuardsQueryOptions().queryKey,
      })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  if (q.error) return <SettingsError error={q.error} />
  if (!q.data) return <SettingsLoading />
  const data = q.data
  const devices = data.devices ?? []
  const deviceCount = data.device_count ?? devices.length
  const sessions: RefusalSessionBlock[] = data.sessions ?? []
  const sessionCount = data.session_count ?? sessions.length
  const deleting = data.items.find((item) => item.fingerprint === deleteFp)
  const unblocking = devices.find((item) => item.device_id === unblockId)

  return (
    <div className='space-y-8 p-4'>
      <div className='grid gap-8 xl:grid-cols-2'>
        <Group
          title='设备与会话封禁'
          hint={
            deviceCount
              ? devices.length < deviceCount
                ? `显示最近 ${devices.length} / ${deviceCount} 条，含已到期记录`
                : `${deviceCount} 条，含已到期记录`
              : '还没有'
          }
          action={
            <Button
              size='sm'
              variant='outline'
              className='cursor-pointer'
              disabled={!deviceCount || clearDevices.isPending}
              onClick={() => setClearDevicesOpen(true)}
            >
              全部解除
            </Button>
          }
        >
          {devices.length ? (
            <ul className='max-h-80 divide-y overflow-y-auto rounded-xl border'>
              {devices.map((item) => (
                <li
                  key={item.device_id}
                  className='flex flex-wrap items-center justify-between gap-2 px-3 py-2'
                >
                  <div className='min-w-0 flex-1'>
                    <p className='text-xs break-all'>
                      {item.subject_kind === 'session' ? '会话' : '设备／机器'}{' '}
                      · <code>{item.identity_value || item.device_id}</code>
                    </p>
                    <p className='text-xs text-muted-foreground tabular-nums'>
                      {item.reason || 'refusal_guard'} · 第 {item.violations}{' '}
                      次违规 · 命中 {item.hit_count} ·{' '}
                      {item.expires_at
                        ? `${Date.parse(item.expires_at) <= Date.now() ? '已到期' : '封禁至'} ${fmtExpiresAt(item.expires_at)}`
                        : '永久'}
                    </p>
                    {item.subject_kind !== 'session' && item.session_id ? (
                      <p className='text-xs break-all text-muted-foreground'>
                        触发会话：<code>{item.session_id}</code>
                      </p>
                    ) : null}
                  </div>
                  {item.source_request_id ? (
                    <Button
                      size='sm'
                      variant='outline'
                      disabled={source.isPending}
                      onClick={() => source.mutate(item)}
                    >
                      查看原始日志
                    </Button>
                  ) : null}
                  <Button
                    size='sm'
                    variant='ghost'
                    className='cursor-pointer'
                    onClick={() => setUnblockId(item.device_id)}
                  >
                    解除
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </Group>
        <Group
          title='拒答指纹'
          hint={
            data.count
              ? data.items.length < data.count
                ? `显示最近 ${data.items.length} / ${data.count}`
                : `${data.count} 条`
              : '还没有上游拒答'
          }
          action={
            <Button
              size='sm'
              variant='outline'
              className='cursor-pointer'
              disabled={!data.count || clear.isPending}
              onClick={() => setClearOpen(true)}
            >
              清空指纹
            </Button>
          }
        >
          {data.items.length ? (
            <ul className='max-h-80 divide-y overflow-y-auto rounded-xl border'>
              {data.items.map((item) => (
                <li
                  key={item.fingerprint}
                  className='flex items-center justify-between gap-2 px-3 py-2'
                >
                  <div className='min-w-0 flex-1'>
                    <p
                      className='line-clamp-3 text-sm break-words'
                      title={item.preview || undefined}
                    >
                      {item.preview || '（无预览）'}
                    </p>
                    {item.error_message ? (
                      <p
                        className='line-clamp-2 text-xs break-words text-muted-foreground'
                        title={item.error_message}
                      >
                        {item.error_message}
                      </p>
                    ) : null}
                    <p className='truncate font-mono text-xs text-muted-foreground tabular-nums'>
                      {item.model || '—'} · {shortFp(item.fingerprint)} · 命中{' '}
                      {item.hit_count} · {fmtExpiresAt(item.last_seen_at)}
                    </p>
                  </div>
                  <Button
                    size='sm'
                    variant='ghost'
                    className='cursor-pointer'
                    onClick={() => setDeleteFp(item.fingerprint)}
                  >
                    删除
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </Group>
      </div>
      <Group
        title='拒答会话封锁'
        hint={
          sessionCount
            ? `${sessionCount} 个会话被上游拒答或识别为第三方客户端后永久停止转发；解除后同一个会话可以再次请求，上游若再次拒答会重新封锁。`
            : '还没有被封锁的会话。'
        }
        action={
          <Button
            size='sm'
            variant='outline'
            className='cursor-pointer'
            disabled={!sessionCount || clearSessions.isPending}
            onClick={() => setClearSessionsOpen(true)}
          >
            全部解除
          </Button>
        }
      >
        {sessions.length ? (
          <ul className='max-h-80 divide-y overflow-y-auto rounded-xl border'>
            {sessions.map((item) => (
              <li
                key={item.session_id}
                className='flex flex-wrap items-center justify-between gap-2 px-3 py-2'
              >
                <div className='min-w-0 flex-1'>
                  <p
                    className='line-clamp-2 text-sm break-words'
                    title={item.preview || undefined}
                  >
                    {item.preview || '（无预览）'}
                  </p>
                  <p className='text-xs break-all text-muted-foreground'>
                    会话 <code>{item.session_id}</code>
                  </p>
                  <p className='truncate font-mono text-xs text-muted-foreground tabular-nums'>
                    {item.model || '—'} · {sessionBlockReason(item.reason)} · 命中{' '}
                    {item.hit_count} · {fmtExpiresAt(item.last_seen_at)}
                  </p>
                </div>
                {item.source_request_id ? (
                  <Button
                    size='sm'
                    variant='outline'
                    disabled={source.isPending}
                    onClick={() => source.mutate(item)}
                  >
                    查看原始日志
                  </Button>
                ) : null}
                <Button
                  size='sm'
                  variant='ghost'
                  className='cursor-pointer'
                  onClick={() => setPendingSession(item.session_id)}
                >
                  解除
                </Button>
              </li>
            ))}
          </ul>
        ) : null}
      </Group>
      <ConfirmDialog
        open={clearOpen}
        onOpenChange={setClearOpen}
        title='清空拒答缓存'
        desc='清空后同样请求会再次 hop 上游。已封禁的 device 不会一起解除。'
        confirmText='清空'
        cancelBtnText='取消'
        destructive
        isLoading={clear.isPending}
        handleConfirm={() => clear.mutate()}
      />
      <ConfirmDialog
        open={clearDevicesOpen}
        onOpenChange={setClearDevicesOpen}
        title='解除全部 device 封禁'
        desc='解除后这些 device 可以再次请求。拒答指纹还在，相同或足够近似的正文仍会被拦。'
        confirmText='全部解除'
        cancelBtnText='取消'
        destructive
        isLoading={clearDevices.isPending}
        handleConfirm={() => clearDevices.mutate()}
      />
      <ConfirmDialog
        open={!!deleteFp}
        onOpenChange={(open) => {
          if (!open) setDeleteFp(null)
        }}
        title='删除这条指纹'
        desc={`删除后「${deleting?.preview || shortFp(deleteFp || '')}」会再次打上游。`}
        confirmText='删除'
        cancelBtnText='取消'
        destructive
        isLoading={remove.isPending}
        handleConfirm={() => {
          if (deleteFp) remove.mutate(deleteFp)
        }}
      />
      <ConfirmDialog
        open={!!unblockId}
        onOpenChange={(open) => {
          if (!open) setUnblockId(null)
        }}
        title={
          unblocking?.subject_kind === 'session'
            ? '解除这个会话的封禁'
            : '解除这台设备的封禁'
        }
        desc={
          unblocking?.subject_kind === 'session'
            ? `解除后会话 ${unblocking.identity_value} 的新请求不再因为这条记录被拦。`
            : `解除后设备 ${unblocking?.identity_value || unblockId || ''} 的新请求不再被拦；它被记过违规的会话${unblocking?.session_id ? `（含触发会话 ${unblocking.session_id}）` : ''}、以及这些会话的会话封锁也一并解除。`
        }
        confirmText='解除'
        cancelBtnText='取消'
        destructive
        isLoading={unblock.isPending}
        handleConfirm={() => {
          if (unblockId) unblock.mutate(unblockId)
        }}
      />
      <ConfirmDialog
        open={!!pendingSession}
        onOpenChange={(open) => {
          if (!open) setPendingSession(null)
        }}
        title='解除这个会话的封锁'
        desc='解除后这个会话会重新转发到上游。如果上游再次拒答，它会被再次永久封锁；需要换新会话才能真正绕开。'
        confirmText='解除'
        cancelBtnText='取消'
        destructive
        isLoading={unblockSessionBlock.isPending}
        handleConfirm={() => {
          if (pendingSession) unblockSessionBlock.mutate(pendingSession)
        }}
      />
      <ConfirmDialog
        open={clearSessionsOpen}
        onOpenChange={setClearSessionsOpen}
        title='解除全部会话封锁'
        desc='解除后这些会话都会重新转发到上游。上游再次拒答的会话会被重新封锁。'
        confirmText='全部解除'
        cancelBtnText='取消'
        destructive
        isLoading={clearSessions.isPending}
        handleConfirm={() => clearSessions.mutate()}
      />
    </div>
  )
}
