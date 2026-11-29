import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pgServerMajor, pickPgTool } from '../../src/lib/admin/backup-core.mjs'

function libWith(versions, tool = 'pg_dump') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-pglib-'))
  for (const v of versions) {
    fs.mkdirSync(path.join(dir, String(v), 'bin'), { recursive: true })
    fs.writeFileSync(path.join(dir, String(v), 'bin', tool), '')
  }
  return dir
}

test('a server newer than the PATH client gets the versioned client that fits', () => {
  const libDir = libWith([15, 18])
  assert.equal(pickPgTool('pg_dump', 18, { libDir, probe: () => 15 }), path.join(libDir, '18', 'bin', 'pg_dump'))
  // A Postgres 15 server keeps its own client, so its dumps restore into 15.
  assert.equal(pickPgTool('pg_dump', 15, { libDir, probe: () => 15 }), path.join(libDir, '15', 'bin', 'pg_dump'))
  // No exact match: the closest newer one.
  assert.equal(pickPgTool('pg_dump', 16, { libDir, probe: () => 15 }), path.join(libDir, '18', 'bin', 'pg_dump'))
})

test('no client as new as the server means no pg_dump (the logical dump runs instead)', () => {
  const libDir = libWith([15])
  assert.equal(pickPgTool('pg_dump', 18, { libDir, probe: () => 15 }), null)
  assert.equal(pickPgTool('pg_dump', 18, { libDir: '/nonexistent', probe: () => 15 }), null)
})

test('without versioned installs the PATH client is used when it is new enough', () => {
  assert.equal(pickPgTool('pg_dump', 15, { libDir: '/nonexistent', probe: () => 16 }), 'pg_dump')
  assert.equal(pickPgTool('pg_restore', 0, { libDir: '/nonexistent', probe: () => 15 }), 'pg_restore')
  assert.equal(pickPgTool('pg_restore', 0, { libDir: '/nonexistent', probe: () => 0 }), null)
})

test('unknown server version picks the newest versioned client', () => {
  const libDir = libWith([13, 15], 'pg_restore')
  assert.equal(pickPgTool('pg_restore', 0, { libDir, probe: () => 0 }), path.join(libDir, '15', 'bin', 'pg_restore'))
})

test('pgServerMajor reads server_version_num and tolerates failures', async () => {
  assert.equal(await pgServerMajor({ query: async () => ({ rows: [{ server_version_num: '180001' }] }) }), 18)
  assert.equal(await pgServerMajor({ query: async () => ({ rows: [{ server_version_num: '150020' }] }) }), 15)
  assert.equal(await pgServerMajor({ query: async () => { throw new Error('down') } }), 0)
  assert.equal(await pgServerMajor(null), 0)
})
