import test from 'node:test'
import assert from 'node:assert/strict'
import { displayQuotaWindow } from '../../src/lib/admin/panel-api.mjs'

const now = Date.parse('2026-11-26T18:10:00Z')
// Passive 5h header whose reset elapsed at 11:49 (headerWindowOrEmpty wipes it to 0 + stale).
const stalePassive = { utilization: 0, status: 'active', reset: '2026-11-26T11:49:59.928982+00:00', stale: true }

test('a live official reading replaces an elapsed passive window, reset included', () => {
  const official = { utilization: 0.01, status: 'allowed', reset: '2026-11-26T23:00:00.217507+00:00' }
  assert.deepEqual(displayQuotaWindow(stalePassive, official, { now }), {
    utilization: 0.01,
    status: 'allowed',
    reset: '2026-11-26T23:00:00.217507+00:00',
  })
})

test('an official limit shows its own future reset, never the elapsed passive one', () => {
  const official = { utilization: 1, status: 'rejected', reset: '2026-11-26T23:00:00Z' }
  const w = displayQuotaWindow(stalePassive, official, { now })
  assert.equal(w.utilization, 1)
  assert.equal(w.status, 'rejected')
  assert.equal(w.reset, '2026-11-26T23:00:00Z')
})

test('a fresh passive window still wins over the slower official probe', () => {
  const passive = { utilization: 0.4, status: 'allowed', reset: '2026-11-26T21:00:00Z' }
  const official = { utilization: 0.3, status: 'allowed', reset: '2026-11-26T21:00:00Z' }
  assert.equal(displayQuotaWindow(passive, official, { now }).utilization, 0.4)
})

test('with only an elapsed passive window the card keeps it (0% after reset)', () => {
  assert.equal(displayQuotaWindow(stalePassive, {}, { now }).utilization, 0)
})
