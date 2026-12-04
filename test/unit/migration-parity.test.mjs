import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sqliteDir = path.join(root, 'src/lib/db/migrations')
const pgDir = path.join(root, 'src/lib/db/pg/pg-migrations')

/**
 * Production runs Postgres; the dev box and tests run SQLite. A column added to
 * only one of the two schemas is invisible until deploy, and the request log's
 * insert failure is caught, so the rows just vanish.
 *
 * Columns added with `ALTER TABLE usage_logs ADD COLUMN` on the SQLite side are
 * checked against both the Postgres ALTERs and the Postgres `CREATE TABLE`
 * (older columns live in 001_init there). Columns added only on the Postgres
 * side must have a SQLite ALTER too.
 */
function sqliteAlterColumns(dir) {
  const out = new Map()
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(dir, file), 'utf8')
    const re = /ALTER\s+TABLE\s+usage_logs\s+ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-z0-9_]+)/gi
    for (const m of sql.matchAll(re)) out.set(m[1].toLowerCase(), file)
  }
  return out
}

function pgKnownColumns() {
  const out = new Set()
  for (const file of fs.readdirSync(pgDir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(pgDir, file), 'utf8')
    const alter = /ALTER\s+TABLE\s+usage_logs\s+ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-z0-9_]+)/gi
    for (const m of sql.matchAll(alter)) out.add(m[1].toLowerCase())
    const create = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+usage_logs\s*\(([\s\S]*?)\n\);/i.exec(sql)
    if (!create) continue
    for (const line of create[1].split('\n')) {
      const col = /^\s*([a-z0-9_]+)\s+[A-Z]/i.exec(line)
      if (col) out.add(col[1].toLowerCase())
    }
  }
  return out
}

test('every usage_logs column added by a SQLite migration also exists in the Postgres schema', () => {
  const pg = pgKnownColumns()
  const missing = [...sqliteAlterColumns(sqliteDir)].filter(([col]) => !pg.has(col))
  assert.deepEqual(
    missing.map(([col, file]) => `${col} (from ${file})`),
    [],
    'these columns exist in the SQLite schema only; production would drop the rows',
  )
})

test('every usage_logs column added by a Postgres migration also has a SQLite migration', () => {
  const sqlite = sqliteAlterColumns(sqliteDir)
  const pgAlter = new Map()
  for (const file of fs.readdirSync(pgDir).filter((f) => f.endsWith('.sql')).sort()) {
    const sql = fs.readFileSync(path.join(pgDir, file), 'utf8')
    const re = /ALTER\s+TABLE\s+usage_logs\s+ADD\s+COLUMN(?:\s+IF\s+NOT\s+EXISTS)?\s+([a-z0-9_]+)/gi
    for (const m of sql.matchAll(re)) pgAlter.set(m[1].toLowerCase(), file)
  }
  const missing = [...pgAlter].filter(([col]) => !sqlite.has(col))
  assert.deepEqual(
    missing.map(([col, file]) => `${col} (from ${file})`),
    [],
    'these columns exist in the Postgres schema only; the dev box and tests would not have them',
  )
})
