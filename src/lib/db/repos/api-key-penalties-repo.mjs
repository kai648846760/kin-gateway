/**
 * api_key_penalties — 风险审计「惩罚」的每个 Key 一行：规则命中计数、被封次数、
 * 当前封禁。规则本身在 settings 里（key-penalty.mjs）。
 */
import { getDb } from '../database.mjs'

function parseHits(value) {
  if (!value) return {}
  try {
    const parsed = JSON.parse(String(value))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out = {}
    for (const [rule, list] of Object.entries(parsed)) {
      if (Array.isArray(list)) out[rule] = list.filter((t) => typeof t === 'string')
    }
    return out
  } catch {
    return {}
  }
}

function rowToRec(row) {
  if (!row) return null
  return {
    key_id: row.key_id,
    hits: parseHits(row.hits),
    offenses: Number(row.offenses) || 0,
    banned_at: row.banned_at || null,
    banned_until: row.banned_until || null,
    ban_rule_id: row.ban_rule_id || null,
    ban_reason: row.ban_reason || null,
    ban_request_id: row.ban_request_id || null,
    last_hit_at: row.last_hit_at || null,
    last_hit_code: row.last_hit_code || null,
    last_hit_request_id: row.last_hit_request_id || null,
    updated_at: row.updated_at,
  }
}

function clip(value, max) {
  if (value == null) return null
  const s = String(value).trim()
  return s ? s.slice(0, max) : null
}

export class ApiKeyPenaltiesRepo {
  constructor(db = getDb()) {
    this.db = db
    this._get = db.prepare('SELECT * FROM api_key_penalties WHERE key_id = ?')
    this._upsert = db.prepare(`
      INSERT INTO api_key_penalties (
        key_id, hits, offenses, banned_at, banned_until, ban_rule_id, ban_reason, ban_request_id,
        last_hit_at, last_hit_code, last_hit_request_id, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key_id) DO UPDATE SET
        hits = excluded.hits,
        offenses = excluded.offenses,
        banned_at = excluded.banned_at,
        banned_until = excluded.banned_until,
        ban_rule_id = excluded.ban_rule_id,
        ban_reason = excluded.ban_reason,
        ban_request_id = excluded.ban_request_id,
        last_hit_at = excluded.last_hit_at,
        last_hit_code = excluded.last_hit_code,
        last_hit_request_id = excluded.last_hit_request_id,
        updated_at = excluded.updated_at
    `)
    this._banned = db.prepare('SELECT * FROM api_key_penalties WHERE banned_at IS NOT NULL')
    this._list = db.prepare('SELECT * FROM api_key_penalties ORDER BY updated_at DESC, key_id LIMIT ?')
    this._remove = db.prepare('DELETE FROM api_key_penalties WHERE key_id = ?')
  }

  get(keyId) {
    const id = String(keyId || '').trim()
    if (!id) return null
    return rowToRec(this._get.get(id))
  }

  /** Writes the whole row (rec as get returns it). */
  put(rec) {
    const id = String(rec?.key_id || '').trim()
    if (!id) return null
    this._upsert.run(
      id,
      JSON.stringify(rec.hits || {}),
      Math.max(0, Math.trunc(Number(rec.offenses) || 0)),
      rec.banned_at || null,
      rec.banned_until || null,
      clip(rec.ban_rule_id, 64),
      clip(rec.ban_reason, 240),
      clip(rec.ban_request_id, 120),
      rec.last_hit_at || null,
      clip(rec.last_hit_code, 64),
      clip(rec.last_hit_request_id, 120),
      rec.updated_at || new Date().toISOString(),
    )
    return this.get(id)
  }

  /** Rows with a ban on them, running or run out. */
  banned() {
    return this._banned.all().map(rowToRec)
  }

  list(limit = 500) {
    const n = Math.min(2000, Math.max(1, Number(limit) || 500))
    return this._list.all(n).map(rowToRec)
  }

  remove(keyId) {
    const id = String(keyId || '').trim()
    if (!id) return false
    return this._remove.run(id).changes > 0
  }
}
