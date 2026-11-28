/**
 * Usage helpers for the native Claude Code transport.
 *
 * Both passive observations and an explicit probe stay on the official CLI
 * path. The active probe asks the slot worker to run `claude -p /usage`; it
 * never turns an OAuth token into a control-plane HTTP request.
 */

import { runSlotOauth } from '../transport/slot-oauth.mjs'
import { accountPlanDetailFromOauth, accountPlanFromOauth } from './oauth-identity.mjs'

export const PASSIVE_HEADER_SOURCE = 'messages-headers'
export const ACTIVE_USAGE_UNSUPPORTED = 'unsupported_capability'

function finiteNumber(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** Convert either a 0..1 ratio or a percentage into a 0..1 ratio. */
export function normUtilization(value) {
  const number = finiteNumber(value)
  if (number == null || number < 0) return null
  return number > 1.5 ? number / 100 : number
}

function statusFromUtilization(utilization) {
  if (utilization == null) return null
  if (utilization >= 1) return 'rejected'
  if (utilization >= 0.85) return 'allowed_warning'
  return 'allowed'
}

function windowOf(value) {
  if (!value || typeof value !== 'object') return null
  // A field named percent is 0-100 by definition; only the bare `utilization` field is ambiguous.
  const explicitPercent = value.used_percent ?? value.percent_used ?? value.utilization_pct ?? value.percent
  const utilization =
    explicitPercent != null
      ? (() => {
          const number = finiteNumber(explicitPercent)
          return number == null || number < 0 ? null : number / 100
        })()
      : normUtilization(value.utilization)
  const reset =
    value.reset ?? value.resets_at ?? value.resetsAt ?? value.reset_at ?? value.resetAt ?? value.reset_time ?? null
  const status = value.status || statusFromUtilization(utilization)
  if (utilization == null && !reset && !status) return null
  return {
    utilization,
    utilization_pct: utilization == null ? null : Math.round(utilization * 1000) / 10,
    resets_at: reset,
    status,
  }
}

function extraUsageOf(value) {
  if (!value || typeof value !== 'object') return null
  return {
    is_enabled: !!(value.is_enabled ?? value.enabled),
    monthly_limit: value.monthly_limit ?? value.monthlyLimit ?? null,
    used_credits: value.used_credits ?? value.usedCredits ?? null,
    utilization: normUtilization(value.utilization),
    resets_at: value.resets_at ?? value.resetsAt ?? null,
    status: value.status ?? value.overage_status ?? value.overageStatus ?? null,
  }
}

/**
 * Parse the common, non-classifying utilization shape returned by CLI seams.
 * This is a pure parser; it does not imply that a network usage request is
 * supported or should be made.
 */
export function parseOAuthUsage(data = {}) {
  const value = data && typeof data === 'object' ? data : {}
  return {
    five_hour: windowOf(value.five_hour),
    seven_day: windowOf(value.seven_day),
    seven_day_sonnet: windowOf(value.seven_day_sonnet),
    seven_day_fable: windowOf(value.seven_day_fable),
    seven_day_opus: windowOf(value.seven_day_opus),
    seven_day_oauth_apps: windowOf(value.seven_day_oauth_apps),
    extra_usage: extraUsageOf(value.extra_usage ?? value.extraUsage),
  }
}

/** Whether a parsed usage object contains a complete pair of windows. */
export function isCompleteOAuthUsage(data = {}, parsed = null) {
  const value = data && typeof data === 'object' ? data : {}
  const result = parsed || parseOAuthUsage(value)
  if (!result.seven_day) return false
  if (value.five_hour != null && !result.five_hour) return false
  return true
}

function normalizeHeaders(headers = {}) {
  const normalized = {}
  if (!headers || typeof headers !== 'object') return normalized
  for (const [key, value] of Object.entries(headers)) normalized[String(key).toLowerCase()] = value
  return normalized
}

function headerWindow(headers, key) {
  const h = normalizeHeaders(headers)
  return windowOf({
    utilization: h[`anthropic-ratelimit-unified-${key}-utilization`],
    reset: h[`anthropic-ratelimit-unified-${key}-reset`],
    status: h[`anthropic-ratelimit-unified-${key}-status`],
  })
}

/**
 * Parse one response-header window. The function accepts either raw
 * `anthropic-ratelimit-unified-*` headers or a persisted `{ utilization,
 * reset, status }` window.
 */
export function windowFromRateLimitHeaders(headers = {}, prefix = '7d') {
  const key = String(prefix || '7d').replace(/^anthropic-ratelimit-unified-/, '')
  const raw = normalizeHeaders(headers)
  if (Object.keys(raw).some((name) => name.includes('anthropic-ratelimit-unified-'))) {
    return headerWindow(raw, key)
  }
  return windowOf(headers)
}

function passiveWindow(value) {
  if (!value || typeof value !== 'object') return null
  return windowOf(value)
}

/**
 * Read usage already persisted from Messages response headers. No request is
 * made and no account metadata is inferred from the header values.
 */
export function probeFromPassiveHeaders(unified = {}, nowIso = new Date().toISOString()) {
  const stored = unified?.headers
  const nestedFive = passiveWindow(stored?.['5h'] || stored?.five_hour)
  const nestedSeven = passiveWindow(stored?.['7d'] || stored?.seven_day)
  const rawHeaders = stored && !nestedFive && !nestedSeven ? stored : null
  const fiveHour = nestedFive || (rawHeaders ? windowFromRateLimitHeaders(rawHeaders, '5h') : null)
  const sevenDay = nestedSeven || (rawHeaders ? windowFromRateLimitHeaders(rawHeaders, '7d') : null)
  if (!fiveHour && !sevenDay) return null
  return {
    ok: true,
    source: PASSIVE_HEADER_SOURCE,
    via: 'passive-headers',
    five_hour: fiveHour,
    seven_day: sevenDay,
    probed_at: nowIso,
  }
}

/** Extract a useful message without exposing the original response object. */
export function usageErrorText(probe = {}) {
  const raw = probe?.usage_error ?? probe?.error ?? probe?.message ?? ''
  const values = raw && typeof raw === 'object' ? [raw.message, raw.type, raw.code] : [raw]
  return values.find((value) => typeof value === 'string' && value.trim()) || ''
}

export function parseUsageRetryAfterMs(headers = {}, body = {}) {
  const normalized = normalizeHeaders(headers)
  const raw = normalized['retry-after'] ?? body?.error?.retry_after ?? body?.retry_after
  const seconds = finiteNumber(raw)
  if (seconds == null || seconds < 0) return null
  return seconds > 180 ? seconds : seconds * 1000
}

/** Identify a transport response that asks the caller to retry later. */
export function isOfficialUsageRateLimited(probe = {}) {
  if (!probe || typeof probe !== 'object') return false
  const status = Number(probe.usage_status ?? probe.status ?? 0)
  const text = usageErrorText(probe)
  // A few Claude Code releases attach `rate_limited: true` to every failed
  // usage envelope.  A 400/401/403 organization refusal is not a retryable
  // usage throttle: parking it as a rate limit hides the real account error
  // and prevents the scheduler from marking the organization disabled.
  if (
    status === 400 ||
    status === 401 ||
    status === 403
  ) {
    if (
      /organization\s+has\s+been\s+disabled|organization.*(?:blocked|banned|disabled)|oauth authentication is currently not allowed|not allowed for this organization/i.test(
        text,
      )
    ) {
      return false
    }
  }
  if (probe.rate_limited === true) return true
  if (status === 429) return true
  return /rate.?limited|please try again later|too many requests/i.test(text)
}

export function usageProbeBackoffRemainingMs(unified = {}, now = Date.now()) {
  const until = Date.parse(unified?.usage_rate_limited_until || '')
  return Number.isFinite(until) && until > now ? until - now : 0
}

/** Active usage probes are executed by the official CLI, not by OAuth HTTP. */
export function shouldHopOfficialUsage() {
  return true
}

/**
 * Background probes may answer from the CLI's own usage cache when it is this
 * fresh (and fetched for the logged-in account); explicit queries pass 0.
 */
export const USAGE_CACHE_MAX_AGE_MS = 90_000

function sameId(a, b) {
  return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase()
}

/**
 * The account the usage numbers belong to (`cachedUsageUtilization.accountUuid`
 * written by the run itself, else the CLI's oauthAccount) against the slot's
 * record. A different account means the numbers must not land on the recorded
 * account; the observed identity is still returned so the record can follow.
 */
export function usageIdentityMismatch(expected = {}, identity = {}) {
  const want = String(expected?.account_uuid || '').trim()
  const seen = String(identity?.usage_account_uuid || identity?.account_uuid || '').trim()
  if (want && seen && !sameId(want, seen)) return 'account_uuid'
  return null
}

/** The /usage local command must not run a model turn; report it if it did. */
export function usageRunConsumption(cli, officialUsageEvents) {
  let result = null
  if (cli && typeof cli === 'object' && !Array.isArray(cli) && cli.type === 'result') result = cli
  else {
    const raw = typeof cli === 'string' ? cli : cli == null ? '' : JSON.stringify(cli)
    result = officialUsageEvents(raw)?.result || null
  }
  if (!result) return null
  const turns = Number(result.num_turns) || 0
  const cost = Number(result.total_cost_usd) || 0
  return turns > 0 || cost > 0 ? { num_turns: turns, total_cost_usd: cost } : null
}

/**
 * Ask the official Claude Code executable for its own `/usage` report.
 * `runSlotOauth` is a historical worker-control name; the implementation is
 * local CLI execution and does not perform an OAuth HTTP hop for this op.
 * Cheapest first: the CLI's fresh usage cache (when `cacheMaxAgeMs` > 0), then
 * `claude auth status` + `/usage` (the original path).
 */
export async function probeVmUsage({
  exec,
  timeoutMs = 45000,
  cacheMaxAgeMs = 0,
  checkIdentity = true,
  transport = runSlotOauth,
} = {}) {
  const probedAt = new Date().toISOString()
  if (!exec) {
    return {
      ok: false,
      source: 'official-cc-usage',
      via: 'native-claude-cli',
      error: 'probe_requires_vm_exec',
      usage_error: 'probe_requires_vm_exec',
      usage_status: 0,
      limits_present: false,
      probed_at: probedAt,
    }
  }
  let response
  try {
    response = await transport(exec, 'usage', {
      timeoutMs,
      body: {
        cache_max_age_ms: Math.max(0, Math.trunc(Number(cacheMaxAgeMs) || 0)),
        check_identity: checkIdentity !== false,
      },
    })
  } catch (error) {
    const message = String(error?.message || error)
    return {
      ok: false,
      source: 'official-cc-usage',
      via: 'native-claude-cli',
      error: message,
      usage_error: message,
      usage_status: 0,
      limits_present: false,
      probed_at: probedAt,
    }
  }
  if (!response?.ok) {
    const message = response?.body?.error?.message || response?.body?.error?.code || 'native Claude Code usage failed'
    return {
      ok: false,
      source: 'official-cc-usage',
      via: 'native-claude-cli',
      error: message,
      usage_error: message,
      usage_status: Number(response?.status || 0),
      limits_present: false,
      probed_at: probedAt,
    }
  }
  const body = response.body || {}
  const cli = body.cli
  // Keep the parser lazy: official-cc-stats imports the pure helpers from this
  // module, and a static import here would create an unnecessary initialization
  // cycle on every panel boot.
  const { parseOfficialCcStats, usageFromLimits, officialUsageEvents } = await import('./official-cc-stats.mjs')
  const fromCache = body.source === 'local_cache'
  const observedAtMs = fromCache ? Number(body.fetched_at_ms) : NaN
  const observedAt = Number.isFinite(observedAtMs) && observedAtMs > 0 ? new Date(observedAtMs).toISOString() : null
  // The cache holds the usage API object; its `limits` rows carry the Fable
  // sub-limit, which the plain five_hour / seven_day keys do not.
  const parsed = fromCache
    ? parseOfficialCcStats(
        (Array.isArray(cli?.limits) && usageFromLimits({ limits: cli.limits, extra_usage: cli.extra_usage ?? null })) ||
          cli ||
          {},
      )
    : parseOfficialCcStats(typeof cli === 'string' ? cli : JSON.stringify(cli ?? {}))
  const identity = body.identity && typeof body.identity === 'object' ? body.identity : {}
  const auth = body.auth && typeof body.auth === 'object' ? body.auth : null
  const consumed = fromCache ? null : usageRunConsumption(cli, officialUsageEvents)
  if (consumed) {
    console.warn(
      `[usage-probe] ${exec?.vmId || exec?.vm?.id || 'slot'}: /usage ran a model turn (turns=${consumed.num_turns} cost=${consumed.total_cost_usd})`,
    )
  }
  const mismatch = usageIdentityMismatch(exec?.vm?.claude || exec?.oauth || {}, identity)
  // Account metadata lives in the official CLI profile rather than the usage
  // report. Reading it through the same isolated worker keeps the panel's
  // email/package display complete without turning an OAuth token into an HTTP
  // profile request.
  let profile = null
  try {
    const profileReply = await transport(exec, 'profile', { timeoutMs: Math.min(timeoutMs, 10_000) })
    profile = profileReply?.ok === true ? profileReply.body?.oauthAccount || null : null
  } catch {}
  const profileEmail = profile?.emailAddress || profile?.email || profile?.email_address || null
  const profileAccountUuid = profile?.accountUuid || profile?.account_uuid || null
  const profileOrgUuid = profile?.organizationUuid || profile?.orgUuid || profile?.org_uuid || null
  const profileTier = accountPlanFromOauth(profile || {}).account_tier
  const planDetail = Object.fromEntries(
    Object.entries(accountPlanDetailFromOauth(profile || {})).filter(([, value]) => value),
  )
  const seenEmail = auth?.email || identity.email || null
  const seenOrg = auth?.org_uuid || identity.org_uuid || null
  const seenAccount = identity.usage_account_uuid || identity.account_uuid || null
  if (mismatch) {
    console.warn(`[usage-probe] ${exec?.vmId || exec?.vm?.id || 'slot'}: CLI account differs from the slot record (${mismatch})`)
    return {
      ok: false,
      source: 'official-cc-usage',
      via: fromCache ? 'claude-usage-cache' : 'native-claude-cli',
      error: 'identity_mismatch',
      usage_error: '槽内 Claude Code 登录的账号与槽位记录不一致，已按实际账号更新记录，请重新查询',
      usage_status: 409,
      identity_mismatch: mismatch,
      limits_present: false,
      // The record follows the account the CLI is really using.
      ...(seenEmail ? { email: seenEmail } : {}),
      ...(seenAccount ? { account_uuid: seenAccount } : {}),
      ...(seenOrg ? { org_uuid: seenOrg } : {}),
      probed_at: probedAt,
    }
  }
  return {
    ...parsed,
    ok: parsed.ok === true,
    source: 'official-cc-usage',
    via: fromCache ? 'claude-usage-cache' : 'native-claude-cli',
    usage_source: fromCache ? 'local_cache' : 'cli_usage',
    ...(observedAt ? { observed_at: observedAt, started_at: observedAt } : {}),
    ...(consumed ? { usage_consumed: consumed } : {}),
    ...(auth ? { cli_auth: { email: auth.email || null, org_uuid: auth.org_uuid || null } } : {}),
    usage_status: Number(response.status || 200),
    usage_error: parsed.error || null,
    ...(profileEmail ? { email: profileEmail } : {}),
    ...(profileAccountUuid ? { account_uuid: profileAccountUuid } : {}),
    ...(profileOrgUuid ? { org_uuid: profileOrgUuid } : {}),
    ...(profileTier ? { account_tier: profileTier, account_tier_source: 'profile' } : {}),
    ...planDetail,
    // A cache answer was observed when the CLI fetched it, not now.
    probed_at: observedAt || probedAt,
  }
}
