/** Passive usage reconciliation for slots running the native Claude CLI. */
import { hasRefreshPresence } from './oauth-credentials.mjs'
import { vmHasProxyPath } from './credential-refresh-monitor.mjs'

export const DEFAULT_USAGE_PROBE = Object.freeze({
  enabled: false,
  interval_sec: 60,
  stale_sec: 300,
  reset_delay_sec: 0,
  reset_jitter_sec: 0,
  run_on_start: true,
  concurrency: 2,
  timeout_ms: 60_000,
})

const HARD_DOWN = new Set(['stopped', 'dead', 'error', 'disabled'])

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function asBool(value, fallback) {
  if (value == null) return fallback
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (['true', '1', 'yes', 'on'].includes(text)) return true
  if (['false', '0', 'no', 'off'].includes(text)) return false
  return fallback
}

export function normalizeUsageProbeConfig(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: asBool(source.enabled, DEFAULT_USAGE_PROBE.enabled),
    interval_sec: clampInt(source.interval_sec, 30, 3600, DEFAULT_USAGE_PROBE.interval_sec),
    stale_sec: clampInt(source.stale_sec, 60, 86_400, DEFAULT_USAGE_PROBE.stale_sec),
    reset_delay_sec: clampInt(source.reset_delay_sec, 0, 3600, DEFAULT_USAGE_PROBE.reset_delay_sec),
    reset_jitter_sec: clampInt(source.reset_jitter_sec, 0, 3600, DEFAULT_USAGE_PROBE.reset_jitter_sec),
    run_on_start: asBool(source.run_on_start, DEFAULT_USAGE_PROBE.run_on_start),
    concurrency: clampInt(source.concurrency, 1, 8, DEFAULT_USAGE_PROBE.concurrency),
    timeout_ms: clampInt(source.timeout_ms, 10_000, 180_000, DEFAULT_USAGE_PROBE.timeout_ms),
  }
}

export function isUsageProbeTarget(vm) {
  if (!vm?.id) return false
  // An agent slot signed in through its own CLI (agy, or Codex's ~/.codex/auth.json)
  // has nothing for the Claude / codex-credentials probes to read.
  if (vm.platform === 'google' || vm.family === 'agy' || vm.oauth_source === 'codex-cli') return false
  if (!hasRefreshPresence(vm.claude) && !vm.has_refresh && !vm.has_token) return false
  const grantError = String(vm.claude?.refresh_error || vm.refresh_error || '')
  if (/invalid_grant|refresh token not found|oauth_revoked|token_revoked|invalidated oauth token/i.test(grantError)) {
    return false
  }
  if (vm.unschedulable?.reason === 'organization_disabled') return false
  if (HARD_DOWN.has(String(vm.status || '').toLowerCase())) return false
  return vmHasProxyPath(vm)
}

export function latestUsageSampleMs(account = {}) {
  const unified = account?.unified || {}
  const values = [
    unified.headers?.sampled_at,
    account?.last_probe?.at,
    unified.last_probe?.at,
    unified.last_probe?.probed_at,
  ]
    .map((value) => Date.parse(value || ''))
    .filter(Number.isFinite)
  return values.length ? Math.max(...values) : null
}

/** Active account probes are unsupported; response headers are passive only. */
export function isUsageProbeDue() {
  return { due: false, reason: 'passive_only' }
}

export function createUsageProbeMonitor(opts = {}) {
  let config = normalizeUsageProbeConfig(opts.config)
  let timer = null
  let lastRun = null
  const nowFn = opts.now || (() => Date.now())

  const listTargets = () => {
    const vms = typeof opts.listTargets === 'function' ? opts.listTargets() || [] : []
    return vms.filter((vm) => isUsageProbeTarget(vm))
  }

  const runOnce = async () => {
    const started = nowFn()
    const items = []
    for (const vm of listTargets()) {
      const account = typeof opts.accountForVm === 'function' ? opts.accountForVm(vm) : null
      if (typeof opts.reconcile === 'function') {
        try {
          opts.reconcile(vm, account)
        } catch {}
      }
      items.push({ vm_id: vm.id, ok: true, reason: 'passive_only', source: 'messages-headers' })
    }
    lastRun = {
      at: new Date(nowFn()).toISOString(),
      duration_ms: nowFn() - started,
      due: 0,
      items,
    }
    return lastRun
  }

  const stop = () => {
    if (timer) clearInterval(timer)
    timer = null
  }

  const start = ({ immediate = false } = {}) => {
    stop()
    if (!config.enabled) return { started: false, reason: 'disabled' }
    timer = setInterval(() => runOnce().catch(() => {}), config.interval_sec * 1000)
    timer.unref?.()
    if (immediate && config.run_on_start) queueMicrotask(() => runOnce().catch(() => {}))
    return { started: true, interval_sec: config.interval_sec, run_on_start: config.run_on_start }
  }

  const setConfig = (next, { restart = true } = {}) => {
    config = normalizeUsageProbeConfig(next)
    if (restart) start()
    return config
  }

  return {
    getConfig: () => config,
    setConfig,
    getSnapshot: () => lastRun,
    runOnce,
    probeNow: (vmId) => Promise.resolve({ vm_id: vmId, ok: false, reason: 'passive_only', source: 'messages-headers' }),
    start,
    stop,
  }
}
