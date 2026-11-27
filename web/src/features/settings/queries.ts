import { queryOptions } from '@tanstack/react-query'
import type {
  BackupConfigPayload,
  BackupsPayload,
  NotifyStatus,
} from '@/types/panel-routing'
import { api } from '@/lib/api'

export type ChangelogEntry = {
  version: string
  tag: string | null
  date: string | null
  heading: string
  title: string
  body: string
  bullets: string[]
  needs_wrap_cli_sync: boolean
}
export type ReleaseStatus = {
  current: string
  current_tag: string
  latest: string | null
  latest_tag: string | null
  update_available: boolean | null
  check_status: 'ok' | 'failed' | 'disabled'
  html_url: string
  published_at: string | null
  name: string | null
  notes: string
  changelog: ChangelogEntry[]
  needs_wrap_cli_sync: boolean
  upgrade_command: string
  check_command: string
  repo: string
  source_error?: string | null
  started?: boolean
  target?: string
  command?: string
  message?: string
  upgrade?: {
    state: 'queued' | 'running' | 'succeeded' | 'failed' | 'idle'
    target?: string
    message?: string
    version?: string | null
    at?: string | null
    exit_code?: number | null
    log_command: string
  }
}

export type ChangelogPayload = {
  current: string
  current_tag: string
  entries: ChangelogEntry[]
}

export function routingQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'routing'] as const,
    queryFn: () => api<Record<string, unknown>>('/api/panel/routing'),
  })
}
export function notifyQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'notify'] as const,
    queryFn: () => api<NotifyStatus>('/api/panel/notify'),
  })
}

export function backupsQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'backups'] as const,
    queryFn: () => api<BackupsPayload>('/api/panel/backups'),
  })
}

export function backupConfigQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'backups-config'] as const,
    queryFn: () => api<BackupConfigPayload>('/api/panel/backups/config'),
  })
}

export function fetchVersionStatus(opts?: { refresh?: boolean }) {
  return api<ReleaseStatus>(
    opts?.refresh ? '/api/panel/version?refresh=1' : '/api/panel/version'
  )
}

export function versionQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'version'] as const,
    queryFn: () => fetchVersionStatus(),
    staleTime: 60_000,
  })
}

export function changelogQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'changelog'] as const,
    queryFn: () => api<ChangelogPayload>('/api/panel/changelog'),
    staleTime: 60_000,
  })
}

export type HealthSnapshotView = {
  ok: boolean
  at: string | null
  stale: boolean
  vm_id: string | null
  model: string | null
  error: string | null
  age_ms: number | null
  next_at?: string | null
  cache_ttl_sec?: number
}

export type HealthProbePayload = {
  config: Record<string, unknown>
  snapshot: HealthSnapshotView | null
  snapshots: {
    anthropic: HealthSnapshotView
    openai: HealthSnapshotView
  } | null
}

export function healthProbeQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'health-probe'] as const,
    queryFn: () => api<HealthProbePayload>('/api/panel/health-probe'),
    refetchInterval: 30_000,
  })
}

export function runHealthProbe() {
  return api<HealthProbePayload>('/api/panel/health-probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'all' }),
  })
}

/** `GET /api/panel/outbound-profile` → native slot connector metadata. */
export type OutboundProfile = {
  connector: string
  transport: string
  input_format: string
  output_format: string
  credentials: string
  session: string
}

export function outboundProfileQueryOptions() {
  return queryOptions({
    queryKey: ['panel', 'outbound-profile'] as const,
    queryFn: () =>
      api<{ profile: OutboundProfile }>('/api/panel/outbound-profile'),
  })
}
