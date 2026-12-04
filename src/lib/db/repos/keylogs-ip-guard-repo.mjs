/**
 * keylogs_ip_guard — 公开「Key 用量查询」页的防试 Key：每个 IP 一行，输错计数和封禁。
 * 规则在 key-logs.mjs（KeyLogsGuard）。
 */
import { getDb } from '../database.mjs'

function rowToRec(row) {
  if (!row) return null
  return {
    ip: row.ip,
    fails: Number(row.fails) || 0,
    first_fail_at: row.first_fail_at || null,
    last_fail_at: row.last_fail_at || null,
    banned_at: row.banned_at || null,
    banned_until: row.banned_until || null,
    user_agent: row.user_agent || null,
    updated_at: row.updated_at,
  }
}

export class KeyLogsIpGuardRepo {
  constructor(db = getDb()) {
    this.db = db
    this._get = db.prepare('SELECT * FROM keylogs_ip_guard WHERE ip = ?')
    this._upsert = db.prepare(`
      INSERT INTO keylogs_ip_guard (ip, fails, first_fail_at, last_fail_at, banned_at, banned_until, user_agent, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET
        fails = excluded.fails,
        first_fail_at = excluded.first_fail_at,
        last_fail_at = excluded.last_fail_at,
        banned_at = excluded.banned_at,
        banned_until = excluded.banned_until,
        user_agent = excluded.user_agent,
        updated_at = excluded.updated_at
    `)
    this._list = db.prepare('SELECT * FROM keylogs_ip_guard ORDER BY updated_at DESC, ip LIMIT ?')
    this._remove = db.prepare('DELETE FROM keylogs_ip_guard WHERE ip = ?')
    this._prune = db.prepare(
      'DELETE FROM keylogs_ip_guard WHERE updated_at < ? AND (banned_until IS NULL OR banned_until < ?)',
    )
  }

  get(ip) {
    const id = String(ip || '').trim()
    return id ? rowToRec(this._get.get(id)) : null
  }

  put(rec) {
    const id = String(rec?.ip || '').trim()
    if (!id) return null
    this._upsert.run(
      id,
      Math.max(0, Math.trunc(Number(rec.fails) || 0)),
      rec.first_fail_at || null,
      rec.last_fail_at || null,
      rec.banned_at || null,
      rec.banned_until || null,
      rec.user_agent ? String(rec.user_agent).slice(0, 200) : null,
      rec.updated_at || new Date().toISOString(),
    )
    return this.get(id)
  }

  list(limit = 200) {
    const n = Math.min(1000, Math.max(1, Number(limit) || 200))
    return this._list.all(n).map(rowToRec)
  }

  remove(ip) {
    const id = String(ip || '').trim()
    if (!id) return false
    return this._remove.run(id).changes > 0
  }

  /** 删掉早于 beforeIso 没再动过、也不在封禁中的行。 */
  prune(beforeIso, nowIso) {
    return this._prune.run(beforeIso, nowIso).changes || 0
  }
}
