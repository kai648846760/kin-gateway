/**
 * Quota + concurrency policy per Claude plan.
 *
 * Three policies: `pro`, `max` and `default`. A Pro account uses `pro`, a Max
 * account (5x / 20x) uses `max`; every other account — Team, Enterprise, Free,
 * unidentified — uses `default`.
 *
 * Canonical names: limit_5h / limit_7d. Disk may still have safety_ratio /
 * weekly_safety_ratio; both are written back so old readers keep working.
 */

import { GATE_OPEN, gateZone, quotaGateOf } from './quota-gate.mjs'
import { isOfficialWindowLimited, listQuotaFromHeaders } from './quota-window.mjs'

export const TIER_KEYS = ['default', 'pro', 'max']

export const DEFAULT_TIER_POLICIES = {
  default: {
    max_concurrency: 2,
    max_rpm: 0,
    limit_5h: 0.85,
    limit_7d: 0.8,
    safety_ratio: 0.85,
    weekly_safety_ratio: 0.8,
    warn_ratio: 0.75,
  },
  // Product defaults for a fresh install; an existing config gets `default`
  // copied into pro / max once (migrateTiersScheme) so nothing shifts on upgrade.
  pro: {
    max_concurrency: 2,
    max_rpm: 0,
    limit_5h: 0.85,
    limit_7d: 0.8,
    safety_ratio: 0.85,
    weekly_safety_ratio: 0.8,
    warn_ratio: 0.75,
  },
  max: {
    max_concurrency: 4,
    max_rpm: 0,
    limit_5h: 0.85,
    limit_7d: 0.8,
    safety_ratio: 0.85,
    weekly_safety_ratio: 0.8,
    warn_ratio: 0.75,
  },
}

export function clampRatio(n, fallback) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.min(1, Math.max(0.3, v))
}

export function clampConcurrency(n, fallback) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return fallback
  return Math.min(256, Math.round(v))
}

/** 0 = unlimited. */
export function clampRpm(n, fallback = 0) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return fallback
  return Math.min(1e6, Math.round(v))
}

export function resolveTierKey(tier) {
  const k = String(tier || '').toLowerCase()
  return k === 'pro' || k === 'max' ? k : 'default'
}

const lower = (v) => String(v || '').trim().toLowerCase()
const PLAN_LABELS = new Set(['free', 'pro', 'max', 'team', 'enterprise'])

/**
 * Claude plan of an account from its profile metadata: pro | max | team |
 * enterprise | free | null. Same rules as the panel badge (web claudeTier):
 * an organisation seat (Team / Enterprise) wins over the rate-limit tier —
 * Team Premium seats carry `default_claude_max_5x` but are not Max accounts.
 */
export function claudePlanOf(src = {}) {
  const tier = lower(src.account_tier)
  const rlt = lower(src.rate_limit_tier)
  const orgType = lower(src.organization_type)
  const seat = lower(src.seat_tier)
  if (tier === 'team' || tier === 'enterprise') return tier
  if (orgType.includes('enterprise')) return 'enterprise'
  if (orgType.includes('team') || /^team_/.test(seat)) return 'team'
  if (tier === 'max') return 'max'
  if (tier === 'pro' && lower(src.account_tier_source) === 'profile') return 'pro'
  // Imported credentials may carry a default Pro subscription next to a Max rate limit.
  if ((!tier || tier === 'free' || tier === 'pro') && /(?:^|_)claude_max(?:_|$)/.test(rlt)) return 'max'
  // `raven` is the Team plan's rate-limit tier.
  if (!tier && /(?:^|_)raven(?:_|$)/.test(rlt)) return 'team'
  return PLAN_LABELS.has(tier) ? tier : null
}

/** Gate policy key for a Claude plan: pro / max, everything else default. */
export function tierKeyForPlan(plan) {
  return plan === 'pro' || plan === 'max' ? plan : 'default'
}

/** Profile fields of a slot record (raw vm.json or listVms summary). */
export function vmPlanFields(vm) {
  if (!vm || typeof vm !== 'object') return {}
  const c = vm.claude && typeof vm.claude === 'object' ? vm.claude : {}
  const pick = (k) => c[k] ?? vm[k] ?? null
  return {
    account_tier: pick('account_tier'),
    account_tier_source: pick('account_tier_source'),
    rate_limit_tier: pick('rate_limit_tier'),
    seat_tier: pick('seat_tier'),
    organization_type: pick('organization_type'),
  }
}

/** Gate policy key of a slot. */
export function vmTierKey(vm) {
  return tierKeyForPlan(claudePlanOf(vmPlanFields(vm)))
}

/**
 * Plan type of an account — the unit plans align to: accounts of one type have
 * the same official 5h / 7d (and Fable) limits, so their readings can be pooled.
 * team_premium | team_standard | team | enterprise | max_20x | max_5x | max | pro | free | null.
 */
export const PLAN_TYPE_LABELS = Object.freeze({
  team_premium: 'Team 高级',
  team_standard: 'Team 标准',
  team: 'Team',
  enterprise: 'Enterprise',
  max_20x: 'Max 20x',
  max_5x: 'Max 5x',
  max: 'Max',
  pro: 'Pro',
  free: 'Free',
})

export function planTypeOf(src = {}) {
  const plan = claudePlanOf(src)
  if (!plan) return null
  const seat = lower(src.seat_tier)
  if (plan === 'team' || plan === 'enterprise') {
    if (plan === 'enterprise') return 'enterprise'
    if (/premium/.test(seat) || /^(?:team|enterprise)_tier_\d+$/.test(seat)) return 'team_premium'
    if (/standard/.test(seat)) return 'team_standard'
    return 'team'
  }
  if (plan === 'max') {
    const m = /(?:^|_)claude_max_(5x|20x)(?:_|$)/.exec(lower(src.rate_limit_tier))
    return m ? `max_${m[1]}` : 'max'
  }
  return PLAN_TYPE_LABELS[plan] ? plan : null
}

export function vmPlanType(vm) {
  return planTypeOf(vmPlanFields(vm))
}

export function mergeTierMaps(prev = {}, next = {}) {
  const out = { ...prev }
  if (!next || typeof next !== 'object') return out
  for (const key of TIER_KEYS) {
    if (next[key] && typeof next[key] === 'object') {
      out[key] = { ...(prev[key] || {}), ...next[key] }
    }
  }
  return out
}

function readLimit5h(t, base) {
  return clampRatio(t.limit_5h ?? t.safety_ratio, base.limit_5h)
}

function readLimit7d(t, base) {
  return clampRatio(t.limit_7d ?? t.weekly_safety_ratio ?? t.weekly_ratio, base.limit_7d)
}

export function normalizeTiers(raw = {}, _quota = {}, _concurrency = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const out = {}
  for (const key of TIER_KEYS) {
    const t = src[key] && typeof src[key] === 'object' ? src[key] : {}
    const base = DEFAULT_TIER_POLICIES[key]
    const limit5 = readLimit5h(t, base)
    const limit7 = readLimit7d(t, base)
    let warn = clampRatio(t.warn_ratio, base.warn_ratio)
    if (warn > limit5) warn = limit5
    out[key] = {
      max_concurrency: clampConcurrency(t.max_concurrency, base.max_concurrency),
      max_rpm: clampRpm(t.max_rpm, base.max_rpm),
      limit_5h: limit5,
      limit_7d: limit7,
      safety_ratio: limit5,
      weekly_safety_ratio: limit7,
      warn_ratio: warn,
    }
  }
  return out
}

/**
 * Configs written before per-plan tiers came back had `pro` / `max` reset to the
 * built-in defaults while every account actually ran on `default`. Copy
 * `default` into them once so upgrading changes nothing until an admin edits them.
 */
export const TIERS_SCHEME = 2
export function migrateTiersScheme(doc) {
  if (!doc || typeof doc !== 'object' || Number(doc.tiers_scheme) >= TIERS_SCHEME) return false
  const tiers = doc.tiers && typeof doc.tiers === 'object' ? doc.tiers : {}
  const def = tiers.default && typeof tiers.default === 'object' ? tiers.default : {}
  doc.tiers = { ...tiers, default: { ...def }, pro: { ...def }, max: { ...def } }
  doc.tiers_scheme = TIERS_SCHEME
  return true
}

/** Policy of one gate key (`pro` / `max` / `default`; anything else = `default`). */
export function resolveTierPolicy(config = {}, tier) {
  const tiers =
    config?.tiers && typeof config.tiers === 'object'
      ? normalizeTiers(config.tiers, config.quota, config.concurrency)
      : normalizeTiers({}, config.quota, config.concurrency)
  return tiers[resolveTierKey(tier)] || tiers.default
}

/** Gate policy key of a pool account; `vm` (its slot record) carries the profile fields. */
export function accountTierKey(acc, vm = null) {
  const fromVm = vmPlanFields(vm)
  const u = acc?.unified || {}
  return tierKeyForPlan(
    claudePlanOf({
      account_tier: fromVm.account_tier ?? u.account_tier ?? acc?.account_tier,
      account_tier_source: fromVm.account_tier_source ?? u.account_tier_source ?? acc?.account_tier_source,
      rate_limit_tier: fromVm.rate_limit_tier ?? acc?.rate_limit_tier,
      seat_tier: fromVm.seat_tier ?? acc?.seat_tier,
      organization_type: fromVm.organization_type ?? acc?.organization_type,
    }),
  )
}

function utilRatio(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return 0
  return n > 1.5 ? n / 100 : n
}

/** Draining or gated on 5h/7d (quota-gate.mjs): the account is at or near its line. */
export function isNearLimit(acc, policy, { now = Date.now() } = {}) {
  const p = policy || resolveTierPolicy({}, accountTierKey(acc))
  const limit5 = Number(p.limit_5h ?? p.safety_ratio ?? 0.85)
  const limit7 = Number(p.limit_7d ?? p.weekly_safety_ratio ?? 0.8)
  const gate = quotaGateOf(p)
  const u = acc?.unified || {}
  const listed = listQuotaFromHeaders(u, { now })
  const o5 = u.official?.['5h'] || u['5h'] || {}
  const o7 = u.official?.['7d'] || u['7d'] || {}
  const u5 = isOfficialWindowLimited(o5, { now })
    ? 1
    : listed.utilization_5h != null
      ? listed.utilization_5h
      : o5.utilization
  const u7 = isOfficialWindowLimited(o7, { now })
    ? 1
    : listed.utilization_7d != null
      ? listed.utilization_7d
      : o7.utilization
  return gateZone(utilRatio(u5), limit5, gate) !== GATE_OPEN || gateZone(utilRatio(u7), limit7, gate) !== GATE_OPEN
}
