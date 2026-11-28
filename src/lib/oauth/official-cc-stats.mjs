/** Parse usage text emitted by the native Claude Code CLI. */
import { isCompleteOAuthUsage, normUtilization, parseOAuthUsage } from './crs-usage-probe.mjs'

export function officialStatsText(raw) {
  if (raw == null) return ''
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    try {
      return officialStatsText(JSON.parse(trimmed))
    } catch {
      return trimmed
    }
  }
  if (typeof raw === 'object') {
    if (typeof raw.result === 'string') return raw.result
    if (typeof raw.text === 'string') return raw.text
    return JSON.stringify(raw)
  }
  return String(raw)
}

function windowFromText(text, patterns) {
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (!match) continue
    // Every pattern captures the number before a literal "%", so it is always a percentage.
    const percent = Number(match[1])
    if (!Number.isFinite(percent) || percent < 0) continue
    const utilization = percent / 100
    return {
      utilization,
      utilization_pct: Math.round(utilization * 1000) / 10,
      resets_at: null,
      status: utilization >= 1 ? 'rejected' : utilization >= 0.85 ? 'allowed_warning' : 'allowed',
    }
  }
  return null
}

/** Parse stream-json usage events without making any network request. */
export function officialUsageEvents(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  // `claude --output-format json --verbose` returns one JSON array, while the
  // streaming connector returns one JSON object per line. Accept both forms;
  // the usage report is the same official CLI event in either mode.
  try {
    const decoded = JSON.parse(trimmed)
    if (Array.isArray(decoded)) {
      const events = decoded.filter((event) => event && typeof event === 'object' && !Array.isArray(event))
      if (events.length) {
        const report = events.map((event) => event.usage_report).find((value) => value && typeof value === 'object') || null
        const result = [...events].reverse().find((event) => event.type === 'result') || null
        return { report, result }
      }
    }
  } catch {}
  const lines = trimmed
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length < 2) return null
  const events = []
  for (const line of lines) {
    try {
      const event = JSON.parse(line)
      if (event && typeof event === 'object') events.push(event)
    } catch {}
  }
  if (!events.length) return null
  const report = events.map((event) => event.usage_report).find((value) => value && typeof value === 'object') || null
  const result = [...events].reverse().find((event) => event.type === 'result') || null
  return { report, result }
}

/** Parse a JSON usage object printed inside a result event. */
export function cliUtilizationFromText(text) {
  const trimmed = String(text || '').trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const value = JSON.parse(trimmed)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    if (
      value.five_hour ||
      value.seven_day ||
      value.seven_day_sonnet ||
      value.seven_day_opus ||
      value.seven_day_oauth_apps ||
      value.extra_usage ||
      typeof value.error === 'string'
    ) {
      return value
    }
  } catch {}
  return null
}

/** Map generic session/weekly rows onto the common window shape. */
export function usageFromLimits(rateLimits) {
  if (rateLimits && typeof rateLimits === 'object' && !Array.isArray(rateLimits)) {
    const direct = parseOAuthUsage(rateLimits)
    if (direct.five_hour || direct.seven_day || direct.seven_day_sonnet || direct.seven_day_opus) {
      return {
        ...direct,
        limits_present: !!(direct.five_hour && direct.seven_day),
        account_tier: accountTierFromRaw(rateLimits),
      }
    }
  }
  const limits = Array.isArray(rateLimits?.limits) ? rateLimits.limits : null
  if (!limits) return null
  const rowWindow = (row) => {
    if (!row || typeof row !== 'object') return null
    // `percent` in Claude Code's usage_report is always 0-100: `percent: 1` is 1%, not a full window.
    const explicitPercent = row.used_percent ?? row.percent_used ?? row.utilization_pct ?? row.percent
    const utilization =
      explicitPercent != null
        ? Number.isFinite(Number(explicitPercent)) && Number(explicitPercent) >= 0
          ? Number(explicitPercent) / 100
          : null
        : normUtilization(row.utilization)
    if (utilization == null && !row.status && !row.reset && !row.resets_at && !row.reset_at) return null
    return {
      utilization,
      utilization_pct: utilization == null ? null : Math.round(utilization * 1000) / 10,
      resets_at: row.resets_at || row.reset_at || row.resetAt || row.reset || null,
      status: row.status || null,
    }
  }
  const byKind = (kind) => limits.find((row) => String(row?.kind || '').toLowerCase() === kind)
  const scoped = (pattern) =>
    limits.find(
      (row) =>
        String(row?.kind || '').toLowerCase() === 'weekly_scoped' &&
        pattern.test(String(row?.scope?.model?.display_name || row?.scope?.model?.name || '')),
    )
  const sonnet = scoped(/sonnet/i)
  // Team Premium seats carry a separate 7-day Fable limit (a sub-limit of the all-models week).
  const fable = scoped(/fable/i)
  return {
    five_hour: rowWindow(byKind('session')),
    seven_day: rowWindow(byKind('weekly_all')),
    seven_day_sonnet: rowWindow(sonnet),
    seven_day_fable: rowWindow(fable),
    limits_present: !!(byKind('session') && byKind('weekly_all')),
    extra_usage: rateLimits.extra_usage || null,
    account_tier: accountTierFromRaw(rateLimits),
  }
}

const PLAN_ALIASES = new Map([
  ['free', 'free'],
  ['guest', 'free'],
  ['pro', 'pro'],
  ['prolite', 'pro'],
  ['max', 'max'],
  ['team', 'team'],
  ['business', 'team'],
  ['enterprise', 'enterprise'],
])

function normalizeAccountTier(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return null
  if (PLAN_ALIASES.has(raw)) return PLAN_ALIASES.get(raw)
  if (/(?:^|[_-])claude[_-]?max(?:[_-]|$)|\bmax\s*(?:5x|20x)\b/.test(raw)) return 'max'
  if (/(?:^|[_-])claude[_-]?pro(?:[_-]|$)|\bpro\b/.test(raw)) return 'pro'
  if (/enterprise/.test(raw)) return 'enterprise'
  if (/business|team/.test(raw)) return 'team'
  if (/free|guest/.test(raw)) return 'free'
  return null
}

function accountTierFromRaw(raw) {
  if (!raw || typeof raw !== 'object') return null
  const keys = [
    'account_tier',
    'accountTier',
    'subscription_type',
    'subscriptionType',
    'plan_type',
    'planType',
    'plan',
    'rate_limit_tier',
    'rateLimitTier',
  ]
  for (const key of keys) {
    const tier = normalizeAccountTier(raw[key])
    if (tier) return tier
  }
  for (const key of ['account', 'organization', 'profile', 'oauthAccount', 'oauth_account', 'usage', 'stats', 'data']) {
    const tier = accountTierFromRaw(raw[key])
    if (tier) return tier
  }
  return null
}

const TEXT_ROW = /^Current (session|week \(([^)]+)\)):\s*(\d+(?:\.\d+)?)%\s*used/gim

/** Parse the human-readable usage rows printed by the native CLI. */
export function usageFromText(text = '') {
  const clean = String(text || '')
    .replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/\r/g, '')
  const rows = [...clean.matchAll(TEXT_ROW)]
  const out = {}
  for (const match of rows) {
    // The CLI prints percentages; keep them explicit so "1% used" is never read as a 1.0 ratio.
    const window = { used_percent: Number(match[3]) }
    if (match[1].toLowerCase() === 'session') {
      out.five_hour = window
      continue
    }
    const scope = match[2]
    if (/^all models$/i.test(scope)) out.seven_day = window
    else if (/^sonnet only$/i.test(scope)) out.seven_day_sonnet = window
    else if (/^fable$/i.test(scope)) out.seven_day_fable = window
  }
  // Recent Claude Code releases render a compact table rather than the older
  // "Current session: N% used" rows. Keep parsing tied to the official labels
  // so percentages in explanatory text cannot become quota readings.
  const labelled = [
    ['five_hour', /(?:current\s+)?session(?:\s+\(?(?:5\s*hour|5h)\)?|\s+limit)?[^\d%]{0,160}(\d+(?:\.\d+)?)\s*%/i],
    [
      'seven_day',
      /(?:current\s+)?(?:week|7\s*day)(?![^\n]{0,80}(?:sonnet|fable))(?:\s*\(\s*all\s+models\s*\))?[^\d%]{0,160}(\d+(?:\.\d+)?)\s*%/i,
    ],
    ['seven_day_sonnet', /(?:week|7\s*day)[^\n]{0,80}sonnet[^\d%]{0,160}(\d+(?:\.\d+)?)\s*%/i],
    ['seven_day_fable', /(?:week|7\s*day)[^\n]{0,80}fable[^\d%]{0,160}(\d+(?:\.\d+)?)\s*%/i],
  ]
  for (const [key, pattern] of labelled) {
    if (out[key]) continue
    const match = clean.match(pattern)
    if (match) out[key] = { used_percent: Number(match[1]) }
  }
  if (!Object.keys(out).length) return null
  out.limits_present = !!(out.five_hour && out.seven_day)
  return out
}

export function parseOfficialCcStats(raw) {
  const events = officialUsageEvents(raw)
  if (events) {
    const fromReport = usageFromLimits(events.report?.rate_limits)
    const fromResult = cliUtilizationFromText(typeof events.result?.result === 'string' ? events.result.result : '')
    const base = parseOfficialCcStats(fromReport || fromResult || events.result || '')
    return { ...base, limits_present: base.limits_present === true }
  }

  let structured = null
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) structured = raw
  else if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw.trim())
      if (parsed && typeof parsed === 'object') structured = parsed
    } catch {}
  }
  const embedded = cliUtilizationFromText(typeof structured?.result === 'string' ? structured.result : '')
  if (embedded) return parseOfficialCcStats(embedded)

  if (!structured || !(structured.five_hour || structured.seven_day || structured.limits)) {
    const fromText = usageFromText(officialStatsText(raw))
    if (fromText) return parseOfficialCcStats(fromText)
  }

  const fromStructured =
    structured && (structured.five_hour || structured.seven_day || structured.limits)
      ? parseOAuthUsage(structured)
      : null
  const nested = structured?.usage || structured?.stats || structured?.data || null
  const fromNested = nested && typeof nested === 'object' ? parseOAuthUsage(nested) : null
  const text = officialStatsText(raw)
  const fiveHour =
    fromStructured?.five_hour ||
    fromNested?.five_hour ||
    windowFromText(text, [
      /5[\s-]*hour[^%\d]{0,40}(\d+(?:\.\d+)?)\s*%/i,
      /(\d+(?:\.\d+)?)\s*%[^%]{0,24}5[\s-]*hour/i,
    ])
  const sevenDay =
    fromStructured?.seven_day ||
    fromNested?.seven_day ||
    windowFromText(text, [
      /7[\s-]*day[^%\d]{0,40}(\d+(?:\.\d+)?)\s*%/i,
      /weekly[^%\d]{0,40}(\d+(?:\.\d+)?)\s*%/i,
      /(\d+(?:\.\d+)?)\s*%[^%]{0,24}(7[\s-]*day|weekly)/i,
    ])
  const usage = {
    five_hour: fiveHour,
    seven_day: sevenDay,
    seven_day_sonnet: fromStructured?.seven_day_sonnet || fromNested?.seven_day_sonnet || null,
    seven_day_fable: fromStructured?.seven_day_fable || fromNested?.seven_day_fable || null,
    seven_day_opus: fromStructured?.seven_day_opus || fromNested?.seven_day_opus || null,
    seven_day_oauth_apps: fromStructured?.seven_day_oauth_apps || fromNested?.seven_day_oauth_apps || null,
    extra_usage: fromStructured?.extra_usage || fromNested?.extra_usage || null,
  }
  const limitsPresent = structured ? isCompleteOAuthUsage(structured, fromStructured) : false
  return {
    ok: !!(
      usage.five_hour ||
      usage.seven_day ||
      usage.seven_day_sonnet ||
      usage.seven_day_fable ||
      usage.seven_day_opus ||
      usage.extra_usage
    ),
    limits_present: limitsPresent,
    error: typeof structured?.error === 'string' ? structured.error : null,
    source: 'official-cc-usage-cli',
    text_len: text.length,
    account_tier: accountTierFromRaw(structured) || accountTierFromRaw(raw),
    ...usage,
  }
}
