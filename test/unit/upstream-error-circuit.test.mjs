import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyUpstreamResult } from '../../src/lib/pool/upstream-error-policy.mjs'

const err = (status, code, message) => ({
  ok: false,
  status,
  body: { type: 'error', error: { type: 'invalid_request_error', code, message } },
  headers: {},
})

test("a caller's malformed request stops without counting against the account circuit", () => {
  const policy = classifyUpstreamResult(err(400, 'invalid_request', 'messages: text content blocks must be non-empty'))
  assert.equal(policy.scope, 'request')
  assert.equal(policy.action, 'stop')
  assert.equal(policy.reason, 'invalid_request')
  assert.notEqual(policy.circuit, true)
})

test('kernel preflight rejections stay request-scoped and circuit-free', () => {
  for (const code of ['invalid_kernel_request', 'unsupported_capability']) {
    const policy = classifyUpstreamResult(err(400, code, 'bad tools'))
    assert.equal(policy.scope, 'request')
    assert.notEqual(policy.circuit, true)
  }
})

test('account-level refusals still open the circuit', () => {
  const disabled = classifyUpstreamResult(err(400, 'invalid_request_error', 'This organization has been disabled.'))
  assert.equal(disabled.reason, 'organization_disabled')
  assert.equal(disabled.circuit, true)
})
