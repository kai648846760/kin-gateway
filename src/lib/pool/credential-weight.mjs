import { headerWindowOrEmpty, officialWindow, parseResetMs } from './quota-window.mjs'

const DAY_MS = 24 * 60 * 60 * 1000
const MIN_LEVEL = 1
const MAX_MANUAL_LEVEL = 10
const MAX_AUTO_LEVEL = 7

function normalizedManualLevel(value) {
  if (value == null || value === '' || String(value).trim().toLowerCase() === 'auto') return null
  const level = Number(value)
  return Number.isInteger(level) && level >= MIN_LEVEL && level <= MAX_MANUAL_LEVEL ? level : null
}

export function parseScheduleLevelInput(value) {
  if (value == null || String(value).trim().toLowerCase() === 'auto') {
    return { ok: true, value: null }
  }
  const level = Number(value)
  if (!Number.isInteger(level) || level < MIN_LEVEL || level > MAX_MANUAL_LEVEL) {
    return { ok: false, error: 'schedule_level must be an integer from 1 to 10, null, or "auto"' }
  }
  return { ok: true, value: level }
}

export function manualScheduleLevelOf(vm) {
  return normalizedManualLevel(vm?.policy?.priority)
}

/**
 * `routing.pool.reset_priority`: when on (default), an auto-level slot rises
 * one level per day closer to its weekly reset, so slots about to reset are
 * drained first. When off, every auto-level slot sits on one level and the
 * balanced ranking (occupancy, headroom) spreads load evenly. Manual levels
 * apply either way. The pool scheduler sets this on load and hot reload.
 */
let resetPriorityEnabled = true

export function setResetPriorityEnabled(enabled) {
  resetPriorityEnabled = enabled !== false
}

export function resetPriorityIsEnabled() {
  return resetPriorityEnabled
}

export function automaticScheduleLevel(resetAt, now = Date.now()) {
  if (!resetPriorityEnabled) return MIN_LEVEL
  const resetMs = parseResetMs(resetAt)
  if (!Number.isFinite(resetMs) || resetMs <= now) return MIN_LEVEL
  const fullDaysRemaining = Math.floor((resetMs - now) / DAY_MS)
  return Math.max(MIN_LEVEL, Math.min(MAX_AUTO_LEVEL, MAX_AUTO_LEVEL - fullDaysRemaining))
}

/**
 * Reset proximity inside one level: with `reset_priority` on, the account
 * whose weekly (7D) window resets soonest is used first, then the next, and
 * so on. The day-sized levels above only rank by whole days, so accounts that
 * reset on the same day used to be spread evenly between. Values are epoch ms;
 * an unknown reset goes after every known one. 0 when off or equal.
 */
export function compareResetProximity(leftMs, rightMs) {
  if (!resetPriorityEnabled) return 0
  const l = Number.isFinite(leftMs) ? leftMs : Infinity
  const r = Number.isFinite(rightMs) ? rightMs : Infinity
  return l === r ? 0 : l < r ? -1 : 1
}

/** Candidates whose weekly window resets soonest (all of them when off or none is known). */
export function soonestResetCandidates(candidates, resetOf = (candidate) => candidate.resetAt) {
  if (!resetPriorityEnabled || candidates.length < 2) return candidates
  let soonest = Infinity
  for (const candidate of candidates) {
    const ms = resetOf(candidate)
    if (Number.isFinite(ms) && ms < soonest) soonest = ms
  }
  if (!Number.isFinite(soonest)) return candidates
  return candidates.filter((candidate) => resetOf(candidate) === soonest)
}

/** Epoch ms of the account's weekly reset, or null. */
export function weeklyResetMs(unified = {}, now = Date.now()) {
  const ms = parseResetMs(weeklyResetAt(unified, now))
  return Number.isFinite(ms) ? ms : null
}

export function weeklyResetAt(unified = {}, now = Date.now()) {
  const header = headerWindowOrEmpty(unified, '7d', { now })
  const headerReset = header.reset ?? header.resets_at ?? null
  if (parseResetMs(headerReset) > now) return headerReset

  const official = officialWindow(unified, '7d')
  const officialReset = official.reset ?? official.resets_at ?? null
  return parseResetMs(officialReset) > now ? officialReset : null
}

/**
 * The slot set as active (「设为活跃」) is tried before every other slot: it
 * sits one level above the highest manual level. When it has no free seat or is
 * gated, the normal levels (manual, then reset-proximity) decide as before.
 * The server wires the resolver to `vms/active.json`.
 */
export const ACTIVE_SCHEDULE_LEVEL = MAX_MANUAL_LEVEL + 1
let activeVmIdOf = () => null

export function setActiveVmResolver(fn) {
  activeVmIdOf = typeof fn === 'function' ? fn : () => null
}

export function isActiveVm(id) {
  if (!id) return false
  try {
    return activeVmIdOf() === id
  } catch {
    return false
  }
}

/** Level the pool scheduler ranks by: the active slot first, then the configured / automatic level. */
export function effectiveScheduleLevel(args = {}) {
  if (isActiveVm(args.vm?.id)) return ACTIVE_SCHEDULE_LEVEL
  return resolveCredentialScheduleLevel(args).level
}

export function resolveCredentialScheduleLevel({
  vm = null,
  manualLevel,
  unified = {},
  resetAt,
  now = Date.now(),
} = {}) {
  const manual = manualLevel === undefined ? manualScheduleLevelOf(vm) : normalizedManualLevel(manualLevel)
  if (manual != null) return { level: manual, mode: 'manual' }
  const effectiveReset = resetAt === undefined ? weeklyResetAt(unified, now) : resetAt
  return { level: automaticScheduleLevel(effectiveReset, now), mode: 'auto' }
}
