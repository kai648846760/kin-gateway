import test from 'node:test'
import assert from 'node:assert/strict'
import { loginWaitMs, recordLoginFailure, recordLoginSuccess, resetLoginThrottle } from '../../src/lib/admin/login-throttle.mjs'

test('five free failures, then a doubling wait capped at 15 minutes; success clears it', () => {
  resetLoginThrottle()
  const t0 = 1_000_000
  for (let i = 0; i < 4; i++) recordLoginFailure('Admin', t0)
  assert.equal(loginWaitMs('admin', t0), 0)
  recordLoginFailure('admin', t0)
  assert.equal(loginWaitMs('ADMIN', t0), 30_000)
  recordLoginFailure('admin', t0 + 30_000)
  assert.equal(loginWaitMs('admin', t0 + 30_000), 60_000)
  for (let i = 0; i < 10; i++) recordLoginFailure('admin', t0 + 40_000)
  assert.equal(loginWaitMs('admin', t0 + 40_000), 15 * 60_000)
  recordLoginSuccess('admin')
  assert.equal(loginWaitMs('admin', t0 + 40_000), 0)
  // Another username is unaffected.
  assert.equal(loginWaitMs('plancust', t0), 0)
})
