import test from 'node:test'
import assert from 'node:assert/strict'
import {
  redactTenantFilterOptions,
  redactTenantLogBatch,
  redactTenantLogRecord,
  redactTenantSessions,
} from '../../src/lib/admin/tenant-redact.mjs'

test('tenant log rows drop the slot, the pool account and its e-mail, and the routing chain', () => {
  const row = {
    requestId: 'r1',
    model: 'claude-haiku-5-5',
    costUsd: 0.001,
    statusCode: 200,
    providerName: 'owner@example.com',
    accountId: 'acc-1',
    vmId: 'vm-01',
    vmName: '01',
    via: 'open-driver-stream',
    providerChain: [{ vmId: 'vm-01', providerName: 'owner@example.com' }],
  }
  const out = redactTenantLogBatch({ logs: [row], nextCursor: null }).logs[0]
  // providerChain stays an (empty) array: the panel iterates it.
  assert.deepEqual(out, { requestId: 'r1', model: 'claude-haiku-5-5', costUsd: 0.001, statusCode: 200, providerChain: [] })
  assert.equal(JSON.stringify(redactTenantSessions({ sessions: [row] })).includes('example.com'), false)
})

test('tenant log records keep their own request data but not slot-side capture', () => {
  const rec = {
    request_id: 'r1',
    model: 'claude-haiku-5-5',
    total_cost: 0.001,
    request: { body: '{}' },
    vm_id: 'vm-01',
    account_id: 'acc-1',
    final_account_id: 'acc-1',
    vm_owner_user_id: 'u9',
    worker_envelope_headers: { authorization: 'x' },
    hop_meta: {},
  }
  assert.deepEqual(redactTenantLogRecord(rec), {
    request_id: 'r1',
    model: 'claude-haiku-5-5',
    total_cost: 0.001,
    request: { body: '{}' },
  })
})

test('tenant filter options have no slots or pool accounts', () => {
  const out = redactTenantFilterOptions({ keys: [{ id: 'k' }], models: ['m'], vms: [{ id: 'vm-01' }], accounts: [{ name: 'a@b' }] })
  assert.deepEqual(out, { keys: [{ id: 'k' }], models: ['m'] })
})
