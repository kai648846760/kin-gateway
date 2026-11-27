import { useEffect, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useParams } from '@tanstack/react-router'
import { VIEW_TITLES } from '@/config/nav'
import type { Dashboard } from '@/types/panel-overview'
import type { NotifyConfig } from '@/types/panel-routing'
import type { QuotaTierPolicy } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api, patchVm } from '@/lib/api'
import {
  cacheBreakpointsFromCompat,
  cacheTtlFromCompat,
} from '@/lib/cache-breakpoints'
import {
  personaInjectFromPreset,
  personaPresetFromCompat,
} from '@/lib/persona-template'
import { cn } from '@/lib/utils'
import { isCodexVm } from '@/lib/vm-kind'
import { PageHeader } from '@/components/page-header'
import { QueryGate } from '@/components/query-gate'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { AboutPane } from '@/features/settings/about-pane'
import { BackupPane } from '@/features/settings/backup-pane'
import { HealthPane } from '@/features/settings/health-pane'
import { LogsPane } from '@/features/settings/logs-pane'
import {
  SETTINGS_TAB_LABELS,
  settingsTabId,
  type SettingsTabId,
} from '@/features/settings/navigation'
import { NotifyPane } from '@/features/settings/notify-pane'
import { PoolPane } from '@/features/settings/pool-pane'
import {
  inheritProtocolOnSlots,
  sessionIdleTtlFromInference,
  thinkingDisplayFromCompat,
} from '@/features/settings/protocol-authority'
import { notifyQueryOptions, outboundProfileQueryOptions, routingQueryOptions } from '@/features/settings/queries'
import { QuotaTierPane } from '@/features/settings/quota-tier-pane'
import { SaveBar } from '@/features/settings/save-bar'
import { SettingsNav } from '@/features/settings/settings-nav'
import { SettingsSkeleton } from '@/features/settings/settings-skeleton'
import { Socks5Pane } from '@/features/settings/socks5-pane'
import { StickyPane } from '@/features/settings/sticky-pane'
import { ProtocolPane } from './protocol-pane'
import { RedactionPane } from './redaction-pane'

export function SettingsPage() {
  const { tab: raw } = useParams({ from: '/_authenticated/settings/$tab' })
  const tab = settingsTabId(raw)
  const routing = useQuery(routingQueryOptions())
  const qc = useQueryClient()
  const [draft, setDraft] = useState<Record<string, unknown>>({})
  const [discardKey, setDiscardKey] = useState(0)
  const hydrated = useRef(false)
  const serverSnapshot = useRef<Record<string, unknown> | null>(null)
  const acceptNextServer = useRef(false)
  useEffect(() => {
    if (!routing.data) return
    const next = routing.data
    const shouldAccept = acceptNextServer.current
    acceptNextServer.current = false
    const previousSnapshot = serverSnapshot.current
    const wasHydrated = hydrated.current
    setDraft((current) => {
      const clean =
        previousSnapshot === null ||
        JSON.stringify(current) === JSON.stringify(previousSnapshot)
      if (!wasHydrated || clean || shouldAccept) return next
      return current
    })
    serverSnapshot.current = next
    hydrated.current = true
  }, [routing.data])

  const save = useMutation({
    mutationFn: () => {
      const body = { ...draft }
      delete body.redaction_runtime
      const compat = (body.compatibility as Record<string, unknown>) || {}
      if (tab === 'protocol') {
        const preset = personaPresetFromCompat(compat)
        const breakpoints = cacheBreakpointsFromCompat(compat)
        body.compatibility = {
          ...compat,
          persona_preset: preset,
          overlay_preset: 'off',
          persona_standing: String(compat.persona_standing ?? ''),
          persona_inject: personaInjectFromPreset(
            preset,
            compat.persona_inject
          ),
          persona_park: false,
          cache_ttl: cacheTtlFromCompat(compat),
          cache_breakpoints: {
            ...breakpoints,
            system_tail: false,
            tools_tail: false,
            messages: 'rewrite',
          },
          thinking_display: thinkingDisplayFromCompat(compat),
        }
      }
      if (tab === 'protocol') {
        const inference = (body.inference as Record<string, unknown>) || {}
        body.inference = {
          ...inference,
          engine: 'open',
          fallback_to_go: false,
          session_idle_ttl_seconds: sessionIdleTtlFromInference(inference),
        }
      }
      return api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify(body),
      })
    },
    onSuccess: async () => {
      let inherited = 0
      if (tab === 'protocol') {
        try {
          const dash = await api<Dashboard>('/api/panel/dashboard')
          const follow = await inheritProtocolOnSlots(
            (dash.vms || []).filter((vm) => !isCodexVm(vm)),
            patchVm
          )
          inherited = follow.changed
          if (follow.errors.length) {
            toast.error(
              `协议已保存，${follow.errors.length} 个槽位未跟随：${follow.errors
                .slice(0, 3)
                .map(
                  (item) => `${item.id} ${protocolFollowError(item.message)}`
                )
                .join('；')}`
            )
          }
        } catch (error) {
          toast.error(
            `协议已保存，槽位未跟随全局：${protocolFollowError(
              error instanceof Error ? error.message : String(error)
            )}`
          )
        }
      }
      toast.success(settingsSaveToast(tab, inherited))
      acceptNextServer.current = true
      await Promise.all([
        qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey }),
        qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey }),
        qc.invalidateQueries({
          queryKey: outboundProfileQueryOptions().queryKey,
        }),
        ...(tab === 'notify'
          ? [qc.invalidateQueries({ queryKey: notifyQueryOptions().queryKey })]
          : []),
      ])
    },
    onError: (error: Error) => toast.error(protocolFollowError(error.message)),
  })
  const sticky = (draft.sticky as Record<string, unknown> | undefined) || {}
  const pool = (draft.pool as Record<string, unknown> | undefined) || {}
  const failover = (draft.failover as Record<string, unknown> | undefined) || {}
  const quota = (draft.quota as Record<string, unknown> | undefined) || {}
  const logging = (draft.logging as Record<string, unknown> | undefined) || {}
  const inference =
    (draft.inference as Record<string, unknown> | undefined) || {}
  const serverJson = routing.data ? JSON.stringify(routing.data) : null
  const dirty =
    serverJson !== null &&
    Object.keys(draft).length > 0 &&
    JSON.stringify(draft) !== serverJson
  const hideSave =
    tab === 'socks5' || tab === 'backup' || tab === 'about'
  const showSaveBar = dirty && !hideSave

  const discard = () => {
    const next = routing.data ?? {}
    setDraft(next)
    serverSnapshot.current = next
    hydrated.current = true
    setDiscardKey((k) => k + 1)
  }

  // Ctrl/Cmd+S = 保存。设置页里浏览器的「保存网页」永远不是本意，直接拦。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key !== 's') return
      e.preventDefault()
      if (!dirty || hideSave || save.isPending) return
      save.mutate()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  return (
    <PageHeader
      title={VIEW_TITLES.settings}
      description={
        tab === 'quota'
          ? 'Claude 配额闸线、并发、RPM，以及请求体上限。个人自用引导会把闸关掉并拉到上限；这里仍可再改。'
          : tab === 'logs'
            ? '设置请求日志的记录模式、保留时间和存储上限。逐条记录在日志页查看。'
            : undefined
      }
    >
      <div className='@2xl/content:grid @2xl/content:grid-cols-[10.5rem_1fr] @2xl/content:gap-8'>
        <SettingsNav active={tab} />
        <div
          className={cn(
            'mt-4 min-w-0 @2xl/content:mt-0',
            showSaveBar && 'pb-16'
          )}
        >
          <QueryGate
            loading={routing.isLoading}
            error={routing.error}
            skeleton={<SettingsSkeleton />}
          >
            <div
              key={`${tab}:${discardKey}`}
              className='animate-settings-pane-in space-y-3'
            >
              {tab === 'sticky' ? (
                <StickyPane
                  value={sticky}
                  saving={save.isPending}
                  pending={dirty}
                  onChange={(patch) =>
                    setDraft((current) => ({
                      ...current,
                      sticky: {
                        ...((current.sticky as Record<string, unknown>) || {}),
                        ...patch,
                      },
                    }))
                  }
                />
              ) : null}
              {tab === 'pool' ? (
                <div className='space-y-4'>
                  <PoolPane
                    pool={pool}
                    failover={failover}
                    inference={inference}
                    saving={save.isPending}
                    pending={dirty}
                    onPoolChange={(patch) =>
                      setDraft((current) => ({
                        ...current,
                        pool: {
                          ...((current.pool as Record<string, unknown>) || {}),
                          ...patch,
                        },
                      }))
                    }
                    onFailoverChange={(patch) =>
                      setDraft((current) => ({
                        ...current,
                        failover: {
                          ...((current.failover as Record<string, unknown>) ||
                            {}),
                          ...patch,
                        },
                      }))
                    }
                    onInferenceChange={(patch) =>
                      setDraft((current) => ({
                        ...current,
                        inference: {
                          ...((current.inference as Record<string, unknown>) ||
                            {}),
                          ...patch,
                        },
                      }))
                    }
                  />
                </div>
              ) : null}
              {tab === 'quota' ? (
                <QuotaTierPane
                  tiers={
                    (draft.tiers as
                      Record<string, QuotaTierPolicy> | undefined) || {}
                  }
                  quota={quota}
                  failover={failover}
                  onChange={(tier, next) =>
                    setDraft((current) => {
                      const currentTiers =
                        (current.tiers as
                          Record<string, QuotaTierPolicy> | undefined) || {}
                      return {
                        ...current,
                        tiers: {
                          ...currentTiers,
                          [tier]: {
                            ...(currentTiers[tier] || {}),
                            ...next,
                          },
                        },
                      }
                    })
                  }
                  onQuotaChange={(patch) =>
                    setDraft((current) => {
                      const currentQuota =
                        (current.quota as Record<string, unknown>) || {}
                      const currentWeekly =
                        (currentQuota.weekly_split as
                          Record<string, unknown> | undefined) || {}
                      return {
                        ...current,
                        quota: {
                          ...currentQuota,
                          ...patch,
                          ...(patch.weekly_split
                            ? {
                                weekly_split: {
                                  ...currentWeekly,
                                  ...(patch.weekly_split as Record<
                                    string,
                                    unknown
                                  >),
                                },
                              }
                            : {}),
                        },
                      }
                    })
                  }
                  onFailoverChange={(patch) =>
                    setDraft((current) => ({
                      ...current,
                      failover: {
                        ...((current.failover as Record<string, unknown>) ||
                          {}),
                        ...patch,
                      },
                    }))
                  }
                  saving={save.isPending}
                  pending={dirty}
                />
              ) : null}
              {tab === 'logs' ? (
                <LogsPane
                  value={logging}
                  onChange={(next) => setDraft({ ...draft, logging: next })}
                />
              ) : null}
              {tab === 'protocol' ? (
                <ProtocolPane
                  compat={
                    (draft.compatibility as
                      Record<string, unknown> | undefined) || {}
                  }
                  inference={inference}
                  onCompatChange={(next) =>
                    setDraft((current) => ({ ...current, compatibility: next }))
                  }
                  onInferenceChange={(patch) =>
                    setDraft((current) => ({
                      ...current,
                      inference: {
                        ...((current.inference as
                          Record<string, unknown> | undefined) || {}),
                        ...patch,
                      },
                    }))
                  }
                />
              ) : null}
              {tab === 'redaction' ? (
                <RedactionPane
                  redaction={
                    (draft.redaction as
                      Record<string, unknown> | undefined) || {
                      enabled: false,
                      secrets: true,
                      personal: true,
                      words: [],
                      wordsAnyCase: false,
                      rules: [],
                      kinds: {},
                      allow: [],
                    }
                  }
                  runtime={
                    (draft.redaction_runtime as
                      Record<string, unknown> | undefined) || {}
                  }
                  onChange={(next) =>
                    setDraft((current) => ({ ...current, redaction: next }))
                  }
                />
              ) : null}
              {tab === 'health' ? (
                <HealthPane
                  title={SETTINGS_TAB_LABELS[tab]}
                  healthProbe={
                    draft.health_probe as Record<string, unknown> | undefined
                  }
                  compatibility={
                    (draft.compatibility as
                      Record<string, unknown> | undefined) || {}
                  }
                  onHealthProbeChange={(next) =>
                    setDraft({ ...draft, health_probe: next })
                  }
                  onCompatibilityChange={(next) =>
                    setDraft({ ...draft, compatibility: next })
                  }
                />
              ) : null}
              {tab === 'notify' ? (
                <NotifyPane
                  value={draft.notify as NotifyConfig | undefined}
                  onChange={(next) => setDraft({ ...draft, notify: next })}
                />
              ) : null}
              {tab === 'socks5' ? <Socks5Pane /> : null}
              {tab === 'backup' ? <BackupPane /> : null}
              {tab === 'about' ? <AboutPane /> : null}
            </div>
          </QueryGate>
        </div>
      </div>
      {showSaveBar ? (
        <SaveBar
          saving={save.isPending}
          onSave={() => save.mutate()}
          onDiscard={discard}
        />
      ) : null}
    </PageHeader>
  )
}

function settingsSaveToast(tab: SettingsTabId, inherited: number) {
  if (tab === 'protocol') {
    const hot = '槽内 Claude Code 将在 15 秒内采用新配置（新开会话生效）'
    if (!inherited) return `已保存，${hot}`
    return `已保存，${inherited} 个槽位改为跟随全局；${hot}`
  }
  return '已保存'
}

function protocolFollowError(message: string) {
  if (/config_missing|kernel_start_failed|wrap_cli_missing/i.test(message)) {
    return 'worker 文件缺失，请先启动槽位 worker 后重试'
  }
  return message
}
