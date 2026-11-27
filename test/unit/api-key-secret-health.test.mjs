import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { createDatabase } from '../../src/lib/db/database.mjs'
import { ApiKeyStore } from '../../src/lib/admin/api-keys.mjs'

// Seen live: every container start minted a new KIN_DB_SECRET (the entrypoint's
// write-back to .env was a no-op), so every user key returned 401 after a deploy.
test('secretHealth flags keys written under a different KIN_DB_SECRET', (t) => {
  const prev = process.env.KIN_DB_SECRET
  t.after(() => {
    if (prev == null) delete process.env.KIN_DB_SECRET
    else process.env.KIN_DB_SECRET = prev
  })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-keyhealth-'))
  const db = createDatabase({ dbPath: path.join(dir, 'k.db') })
  t.after(() => db.close?.())

  process.env.KIN_DB_SECRET = 'boot-one'
  const before = new ApiKeyStore({ db })
  const { key } = before.create({ name: 'a' })
  assert.deepEqual(before.secretHealth(), { checked: 1, unreadable: 0 })
  assert.equal(before.authenticate(key).ok, true)

  // Same secret after a restart: still healthy.
  assert.deepEqual(new ApiKeyStore({ db }).secretHealth(), { checked: 1, unreadable: 0 })

  // A restart that minted a new secret: the key can no longer be verified.
  process.env.KIN_DB_SECRET = 'boot-two'
  const after = new ApiKeyStore({ db })
  assert.deepEqual(after.secretHealth(), { checked: 1, unreadable: 1 })
})
