/** Pure helpers for interpreting usage windows already returned by Claude Code. */

export function rawNumber(value) {
  if (value == null || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** Official CLI output uses percentages in the 0..100 range. */
export function normUsagePercent(value) {
  const number = rawNumber(value)
  if (number == null || number < 0) return null
  return Math.min(number / 100, 4)
}

/** Response headers may use either a ratio or a percentage. */
export function normLegacyMixed(value) {
  const number = rawNumber(value)
  if (number == null || number < 0) return null
  return number > 1.5 ? number / 100 : number
}

export function statusFromUsedFrac(utilization) {
  if (utilization == null) return null
  if (utilization >= 1) return 'rejected'
  if (utilization >= 0.85) return 'allowed_warning'
  return 'allowed'
}

function viewWindow(rawWindow, scale = 'percent') {
  if (!rawWindow || typeof rawWindow !== 'object') return null
  const raw = rawNumber(rawWindow.utilization ?? rawWindow.percent)
  const resetsAt = rawWindow.resets_at || rawWindow.resetsAt || rawWindow.reset || rawWindow.reset_at || null
  const rawStatus = rawWindow.status || null
  if (raw == null && !resetsAt && !rawStatus) return null
  const utilization = scale === 'legacy' ? normLegacyMixed(raw) : normUsagePercent(raw)
  const usedPct = utilization == null ? null : Math.round(utilization * 1000) / 10
  return {
    raw,
    utilization,
    utilization_pct: usedPct,
    used_pct: usedPct,
    remain_pct: usedPct == null ? null : Math.max(0, Math.round((100 - usedPct) * 10) / 10),
    resets_at: resetsAt,
    status: rawStatus || statusFromUsedFrac(utilization),
  }
}

function extraView(data = {}, scale = 'percent') {
  const extra = data.extra_usage || data.extraUsage
  if (!extra || typeof extra !== 'object') return null
  const utilization = scale === 'legacy' ? normLegacyMixed(extra.utilization) : normUsagePercent(extra.utilization)
  return {
    is_enabled: !!(extra.is_enabled ?? extra.enabled),
    monthly_limit: extra.monthly_limit ?? extra.monthlyLimit ?? null,
    used_credits: extra.used_credits ?? extra.usedCredits ?? null,
    utilization,
    used_pct: utilization == null ? null : Math.round(utilization * 1000) / 10,
    resets_at: extra.resets_at || extra.resetsAt || null,
    status: extra.status || extra.overage_status || extra.overageStatus || null,
  }
}

/** Normalize the official Usage object without assigning account metadata. */
export function interpretOfficialUsage(data = {}) {
  const fiveHour = viewWindow(data.five_hour, 'percent')
  const sevenDay = viewWindow(data.seven_day, 'percent')
  const sevenDaySonnet = viewWindow(data.seven_day_sonnet, 'percent')
  const sevenDayFable = viewWindow(data.seven_day_fable, 'percent')
  const sevenDayOauthApps = viewWindow(data.seven_day_oauth_apps, 'percent')
  const sevenDayOpus = viewWindow(data.seven_day_opus, 'percent')
  return {
    ok: !!(fiveHour || sevenDay || sevenDaySonnet || sevenDayOauthApps || sevenDayOpus || extraView(data)),
    source: 'official-cc-usage',
    five_hour: fiveHour,
    seven_day: sevenDay,
    seven_day_sonnet: sevenDaySonnet,
    seven_day_fable: sevenDayFable,
    seven_day_oauth_apps: sevenDayOauthApps,
    seven_day_opus: sevenDayOpus,
    extra_usage: extraView(data),
  }
}

/** Parse the legacy mixed-scale shape for callers migrating cached records. */
export function interpretKinLegacyUsage(data = {}) {
  const fiveHour = viewWindow(data.five_hour, 'legacy')
  const sevenDay = viewWindow(data.seven_day, 'legacy')
  const sevenDaySonnet = viewWindow(data.seven_day_sonnet, 'legacy')
  return {
    ok: !!(fiveHour || sevenDay || sevenDaySonnet || extraView(data, 'legacy')),
    source: 'headers-legacy',
    five_hour: fiveHour,
    seven_day: sevenDay,
    seven_day_sonnet: sevenDaySonnet,
    extra_usage: extraView(data, 'legacy'),
  }
}

/** Compare only usage windows, never account classifications. */
export function compareUsageInterpretations(data = {}) {
  const official = interpretOfficialUsage(data)
  const legacy = interpretKinLegacyUsage(data)
  const keys = ['five_hour', 'seven_day', 'seven_day_sonnet']
  const disagree = []
  for (const key of keys) {
    const officialPct = official[key]?.used_pct
    const legacyPct = legacy[key]?.used_pct
    if (officialPct == null && legacyPct == null) continue
    if (officialPct !== legacyPct) {
      disagree.push({
        window: key,
        raw: official[key]?.raw ?? legacy[key]?.raw ?? null,
        official_used_pct: officialPct,
        legacy_used_pct: legacyPct,
      })
    }
  }
  return {
    official,
    legacy,
    disagree,
    same_scale: disagree.length === 0,
  }
}
