/**
 * Lifting refusal bans from one logged request. A caller can be stopped by
 * three separate stores (device/session strikes, the permanent session block,
 * and the refused-prompt fingerprint); an operator who forgives the request
 * means all of them, so the plan lists every record and `apply` removes them.
 * A fourth, the risk audit's key penalty (key-penalty.mjs), stops the
 * request's API key: listed while it runs, lifted with its strike count kept.
 */

const FINGERPRINT_RE = /^[0-9a-f]{64}$/i

function parseDetails(value) {
  if (!value) return {}
  if (typeof value === 'object') return value
  try {
    const parsed = JSON.parse(String(value))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** Owners a device alias may be keyed under (riskPrincipal at request time). */
export function requestBanPrincipals(log) {
  const user = log?.user_id
  return [
    user != null && user !== '' ? `user:${user}` : '',
    log?.api_key_id ? `key:${log.api_key_id}` : '',
    'platform',
  ].filter(Boolean)
}

function activeUntil(expiresAt, now) {
  return !expiresAt || Date.parse(expiresAt) > now
}

function banItem(row, now) {
  return {
    store: 'ban',
    key: row.device_id,
    subject_kind: row.subject_kind === 'session' ? 'session' : 'device',
    identity_value: row.identity_value || row.device_id,
    session_id: row.session_id || null,
    reason: row.reason || null,
    violations: row.violations,
    hit_count: row.hit_count,
    expires_at: row.expires_at || null,
    active: activeUntil(row.expires_at, now),
  }
}

/**
 * Plan for the ban rows named by `banKeys` (and what lifting them takes
 * along), plus the session blocks and fingerprints named directly.
 */
export function planUnban(
  { banKeys = [], sessionIds = [], fingerprints = [] } = {},
  { devices, sessions, guards } = {},
  now = Date.now(),
) {
  const items = []
  const seen = new Set()
  const push = (item) => {
    const id = `${item.store}:${item.key}`
    if (seen.has(id)) return
    seen.add(id)
    items.push(item)
  }
  const sessionTargets = new Set(sessionIds.map((id) => String(id || '').trim()).filter(Boolean))
  for (const key of banKeys) {
    for (const row of devices?.liftPlan?.(key) || []) {
      push(banItem(row, now))
      if (row.subject_kind === 'session' && row.session_id) sessionTargets.add(row.session_id)
    }
  }
  for (const id of sessionTargets) {
    const row = sessions?.get?.(id)
    if (!row) continue
    push({
      store: 'session_block',
      key: row.session_id,
      subject_kind: 'session',
      identity_value: row.session_id,
      session_id: row.session_id,
      reason: row.reason || null,
      hit_count: row.hit_count,
      expires_at: null,
      active: true,
    })
  }
  for (const fingerprint of fingerprints) {
    if (!FINGERPRINT_RE.test(String(fingerprint || ''))) continue
    const row = guards?.get?.(fingerprint)
    if (!row) continue
    push({
      store: 'fingerprint',
      key: row.fingerprint,
      subject_kind: 'fingerprint',
      identity_value: row.preview || row.fingerprint,
      session_id: null,
      reason: row.error_message || null,
      hit_count: row.hit_count,
      expires_at: row.expires_at || null,
      active: activeUntil(row.expires_at, now),
    })
  }
  return items
}

/** Every record that stops (or carries the strike history of) this logged request's caller. */
export function planRequestUnban(log, repos, now = Date.now()) {
  if (!log) return []
  const details = parseDetails(log.error_details)
  const rows = repos.devices?.bansFor?.({
    sessionId: log.session_id,
    deviceId: log.inbound_device_id,
    principals: requestBanPrincipals(log),
    // No key and no user on the log: the request ran as 'platform', or the
    // owner is not recorded; match the install under any owner.
    anyOwner: !log.api_key_id && (log.user_id == null || log.user_id === ''),
  }) || []
  const banKeys = rows.map((row) => row.device_id)
  if (details.ban_key) banKeys.push(String(details.ban_key))
  const items = planUnban(
    {
      banKeys,
      sessionIds: [log.session_id, details.blocked_session],
      fingerprints: [details.fingerprint],
    },
    repos,
    now,
  )
  const keyBan = log.api_key_id ? repos.keys?.get?.(log.api_key_id) : null
  if (keyBan?.banned_at && keyActive(keyBan, now)) {
    items.push({
      store: 'api_key',
      key: keyBan.key_id,
      subject_kind: 'api_key',
      identity_value: keyBan.key_id,
      session_id: null,
      reason: keyBan.ban_reason || null,
      violations: keyBan.offenses,
      hit_count: null,
      expires_at: keyBan.banned_until || null,
      active: true,
    })
  }
  return items
}

function keyActive(rec, now) {
  return !rec.banned_until || Date.parse(rec.banned_until) > now
}

/** Removes every planned record. Returns the items actually removed. */
export function applyUnban(items, { devices, sessions, guards, keys } = {}) {
  const lifted = new Set()
  const done = new Set()
  for (const item of items) {
    if (item.store === 'ban') {
      // A device lift also removes the session rows planned beside it.
      if (!lifted.has(item.key)) for (const row of devices?.lift?.(item.key) || []) lifted.add(row.device_id)
      if (lifted.has(item.key)) done.add(item)
    } else if (item.store === 'session_block') {
      if (sessions?.remove?.(item.key)) done.add(item)
    } else if (item.store === 'fingerprint') {
      if (guards?.remove?.(item.key)) done.add(item)
    } else if (item.store === 'api_key') {
      // the key's strike count stays: the next ban goes on up its rule's ladder
      if (keys?.unban?.(item.key)) done.add(item)
    }
  }
  return items.filter((item) => done.has(item))
}
