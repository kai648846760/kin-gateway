/**
 * Repository for Claude 套餐 (subscription plans).
 *
 * A plan gives its assigned users a 5-hour and a 7-day ceiling. Each window is
 * either 'fixed' (limit_* = USD spend cap, rolling) or 'auto' (account_id_* =
 * mirror that Claude account's live 5h/7d window). Soft delete keeps history.
 */

import { planWeightsOf } from '../../admin/plan-weights.mjs'

const COLUMNS = [
  'id',
  'name',
  'notes',
  'mode_5h',
  'limit_5h',
  'account_id_5h',
  'cap_5h_usd',
  'mode_7d',
  'limit_7d',
  'account_id_7d',
  'cap_7d_usd',
  'mode_fable',
  'limit_fable',
  'account_id_fable',
  'cap_fable_usd',
  'fable_7d_weight',
  'model_weights',
  'created_at',
  'updated_at',
  'deleted_at',
]

/** Fable 花费在 7d 额度里的倍数:0–100(0 = 不扣 7d),缺省 / 非法按 3。 */
export const DEFAULT_FABLE_7D_WEIGHT = 3
export function fableWeightOf(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_FABLE_7D_WEIGHT
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > 100) return DEFAULT_FABLE_7D_WEIGHT
  return Math.round(n * 100) / 100
}

/** 存库:Opus / Sonnet / Haiku / 其他四格(Fable 一格存在 fable_7d_weight 列)。 */
function modelWeightsColumn(rec) {
  const { fable: _fable, ...rest } = planWeightsOf(rec.model_weights, { fable: rec.fable_7d_weight })
  return JSON.stringify(rest)
}

function rowToRec(row) {
  if (!row) return null
  return {
    id: row.id,
    name: row.name,
    notes: row.notes ?? '',
    mode_5h: row.mode_5h === 'auto' ? 'auto' : 'fixed',
    limit_5h: Number(row.limit_5h) || 0,
    account_id_5h: row.account_id_5h ?? '',
    cap_5h_usd: Number(row.cap_5h_usd) || 0,
    mode_7d: row.mode_7d === 'auto' ? 'auto' : 'fixed',
    limit_7d: Number(row.limit_7d) || 0,
    account_id_7d: row.account_id_7d ?? '',
    cap_7d_usd: Number(row.cap_7d_usd) || 0,
    mode_fable: row.mode_fable === 'auto' || row.mode_fable === 'fixed' ? row.mode_fable : 'off',
    limit_fable: Number(row.limit_fable) || 0,
    account_id_fable: row.account_id_fable ?? '',
    cap_fable_usd: Number(row.cap_fable_usd) || 0,
    fable_7d_weight: fableWeightOf(row.fable_7d_weight),
    // 模型系数表(五类齐全);Fable 这一格就是 fable_7d_weight。
    model_weights: planWeightsOf(row.model_weights, { fable: fableWeightOf(row.fable_7d_weight) }),
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

export class PlansRepo {
  constructor(db) {
    this.db = db
    this._list = db.prepare('SELECT * FROM plans WHERE deleted_at IS NULL ORDER BY created_at, name')
    this._get = db.prepare('SELECT * FROM plans WHERE id = ? AND deleted_at IS NULL')
    this._getByName = db.prepare('SELECT * FROM plans WHERE name = ? AND deleted_at IS NULL')
    this._insert = db.prepare(`
      INSERT INTO plans (${COLUMNS.join(', ')})
      VALUES (${COLUMNS.map(() => '?').join(', ')})
    `)
    this._softDelete = db.prepare('UPDATE plans SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
  }

  list() {
    return this._list.all().map(rowToRec)
  }

  getById(id) {
    return rowToRec(this._get.get(id))
  }

  getByName(name) {
    return rowToRec(this._getByName.get(String(name || '').trim()))
  }

  insert(rec) {
    this._insert.run(
      ...COLUMNS.map((c) => {
        if (c === 'notes') return rec.notes ?? ''
        if (c === 'mode_fable') return rec[c] === 'auto' || rec[c] === 'fixed' ? rec[c] : 'off'
        if (c === 'mode_5h' || c === 'mode_7d') return rec[c] === 'auto' ? 'auto' : 'fixed'
        if (c === 'limit_5h' || c === 'limit_7d' || c === 'limit_fable') return Number(rec[c]) || 0
        if (c.startsWith('account_id_')) return rec[c] ?? ''
        if (c === 'fable_7d_weight') return fableWeightOf(rec[c])
        if (c === 'model_weights') return modelWeightsColumn(rec)
        if (c.startsWith('cap_')) return rec[c] ?? 0
        if (c === 'deleted_at') return null
        return rec[c] ?? null
      }),
    )
    return this.getById(rec.id)
  }

  update(rec) {
    const cols = COLUMNS.filter((c) => c !== 'id' && c !== 'deleted_at')
    const sql = `UPDATE plans SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND deleted_at IS NULL`
    this.db.prepare(sql).run(
      ...cols.map((c) => {
        if (c === 'notes') return rec.notes ?? ''
        if (c === 'mode_fable') return rec[c] === 'auto' || rec[c] === 'fixed' ? rec[c] : 'off'
        if (c === 'mode_5h' || c === 'mode_7d') return rec[c] === 'auto' ? 'auto' : 'fixed'
        if (c === 'limit_5h' || c === 'limit_7d' || c === 'limit_fable') return Number(rec[c]) || 0
        if (c.startsWith('account_id_')) return rec[c] ?? ''
        if (c === 'fable_7d_weight') return fableWeightOf(rec[c])
        if (c === 'model_weights') return modelWeightsColumn(rec)
        if (c.startsWith('cap_')) return rec[c] ?? 0
        return rec[c] ?? null
      }),
      rec.id,
    )
    return this.getById(rec.id)
  }

  softDelete(id, nowIso) {
    const info = this._softDelete.run(nowIso, nowIso, id)
    return info.changes > 0
  }
}
