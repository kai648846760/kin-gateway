import test from 'node:test'
import assert from 'node:assert/strict'
import { pgRestoreArgs } from '../../src/lib/admin/backup-core.mjs'

test('pg_restore runs as one transaction that stops at the first error', () => {
  const args = pgRestoreArgs()
  assert.ok(args.includes('--single-transaction'), 'a failed restore must roll back instead of leaving a half-restored database')
  assert.ok(args.includes('--exit-on-error'))
  assert.ok(args.includes('--clean') && args.includes('--if-exists'))
})
