/**
 * Panel sign-in backoff, per username (IP is not trusted: behind a proxy every
 * client shares one, and X-Forwarded-For is client-controlled).
 *
 * Five failures are free; after that each further attempt must wait
 * 30s, 60s, 120s … up to 15 minutes. A successful sign-in clears it. This caps
 * password guessing at a few hundred tries a day, while someone deliberately
 * failing as the admin can only delay the real admin by at most 15 minutes.
 */
const FREE_FAILURES = 5
const BASE_DELAY_MS = 30_000
const MAX_DELAY_MS = 15 * 60_000
const FORGET_AFTER_MS = 30 * 60_000
const MAX_TRACKED = 10_000

const state = new Map()

function keyOf(username) {
  return String(username || '')
    .trim()
    .toLowerCase()
}

/** Milliseconds this username must still wait before another attempt (0 = may try now). */
export function loginWaitMs(username, now = Date.now()) {
  const rec = state.get(keyOf(username))
  if (!rec) return 0
  if (now - rec.last > FORGET_AFTER_MS && now >= rec.until) {
    state.delete(keyOf(username))
    return 0
  }
  return Math.max(0, rec.until - now)
}

export function recordLoginFailure(username, now = Date.now()) {
  const key = keyOf(username)
  let rec = state.get(key)
  if (!rec || (now - rec.last > FORGET_AFTER_MS && now >= rec.until)) rec = { fails: 0, last: now, until: 0 }
  rec.fails += 1
  rec.last = now
  if (rec.fails >= FREE_FAILURES) {
    rec.until = now + Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (rec.fails - FREE_FAILURES))
  }
  state.delete(key)
  state.set(key, rec)
  if (state.size > MAX_TRACKED) state.delete(state.keys().next().value)
}

export function recordLoginSuccess(username) {
  state.delete(keyOf(username))
}

export function resetLoginThrottle() {
  state.clear()
}
