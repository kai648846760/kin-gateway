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

// A slot's CLI failure that comes from the request itself must not open the
// seat's circuit: an open circuit takes the seat out of the pool and releases
// every conversation pinned there, which then rewrites its whole cache elsewhere.
const cliFailure = (message) => ({
  ok: false,
  status: 502,
  body: { type: 'error', error: { type: 'api_error', code: 'native_cli_error', message } },
  headers: {},
  committed: false,
  firstByteAt: null,
})

test('a prompt too long for the model stops at once and leaves the circuit alone', () => {
  for (const policy of [
    classifyUpstreamResult(cliFailure('Prompt is too long')),
    classifyUpstreamResult(err(400, 'invalid_request_error', 'Prompt is too long')),
    classifyUpstreamResult(err(400, 'invalid_request_error', 'prompt is too long: 215000 tokens > 200000 maximum')),
  ]) {
    assert.equal(policy.scope, 'request')
    assert.equal(policy.action, 'stop')
    assert.notEqual(policy.circuit, true)
  }
  assert.equal(classifyUpstreamResult(cliFailure('Prompt is too long')).reason, 'prompt_too_long')
})

test('a message the interactive mode cannot paste may try another seat but opens no circuit', () => {
  const policy = classifyUpstreamResult(
    cliFailure("this message can't be pasted into Claude Code's interactive mode: Claude Code dropped part of it"),
  )
  assert.equal(policy.action, 'continue')
  assert.equal(policy.reason, 'request_shaped_cli_failure')
  assert.notEqual(policy.circuit, true)
})

test('a cold start whose argv is too big may try another seat but opens no circuit', () => {
  const policy = classifyUpstreamResult(
    cliFailure('start claude CLI: fork/exec /usr/local/bin/kin-worker: argument list too long'),
  )
  assert.equal(policy.action, 'continue')
  assert.equal(policy.reason, 'request_shaped_cli_failure')
  assert.notEqual(policy.circuit, true)
})

test('an unexplained CLI failure still counts toward the seat circuit', () => {
  const policy = classifyUpstreamResult(cliFailure('Claude CLI exited: exit status 1'))
  assert.equal(policy.action, 'continue')
  assert.equal(policy.circuit, true)
})
