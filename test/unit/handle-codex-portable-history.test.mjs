import { test } from 'node:test'
import assert from 'node:assert/strict'
import { portableHistoryFallback, runCodexKernelHop } from '../../src/lib/protocol/handle-codex.mjs'

const user = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })

function movedConversation() {
  return [
    user('first'),
    { type: 'reasoning', id: 'rs_elsewhere', encrypted_content: 'foreign-org-blob', summary: [] },
    { type: 'item_reference', id: 'msg_ref_elsewhere' },
    {
      type: 'message',
      id: 'msg_elsewhere',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'answer' }],
    },
    { type: 'function_call', id: 'fc_elsewhere', call_id: 'call_1', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    user('next'),
  ]
}

function argsFor(input = movedConversation()) {
  const body = { model: 'gpt-5.4', stream: true, input }
  return { body, envelope: { body, headers: {}, session: {} } }
}

function rejected(status, error) {
  return { ok: false, status, committed: false, transportError: false, body: { error } }
}

const ENCRYPTED = rejected(400, {
  type: 'invalid_request_error',
  code: 'invalid_encrypted_content',
  message: 'The encrypted content for item rs_elsewhere could not be verified.',
})
const NOT_FOUND = rejected(404, {
  type: 'invalid_request_error',
  code: null,
  param: 'input',
  message:
    "Item with id 'msg_elsewhere' not found. Items are not persisted when `store` is set to false. Try again with `store` set to true, or remove this item from your input.",
})

test('portableHistoryFallback drops foreign reasoning on invalid_encrypted_content and keeps item ids', () => {
  const args = argsFor()
  const fallback = portableHistoryFallback(args, ENCRYPTED)
  assert.equal(fallback.info.reason, 'invalid_encrypted_content')
  assert.equal(fallback.info.dropped_reasoning, 1)
  assert.equal(fallback.info.dropped_references, 1)
  assert.equal(fallback.info.stripped_ids, 0)
  assert.deepEqual(
    fallback.args.body.input.map((item) => item.type),
    ['message', 'message', 'function_call', 'function_call_output', 'message'],
  )
  assert.equal(fallback.args.body.input[1].id, 'msg_elsewhere')
  assert.equal(fallback.args.envelope.body, fallback.args.body)
  assert.equal(args.body.input.length, 7, 'original body untouched')
})

test('portableHistoryFallback strips item ids when the backend cannot find a stored item', () => {
  const fallback = portableHistoryFallback(argsFor(), NOT_FOUND)
  assert.equal(fallback.info.reason, 'item_not_found')
  assert.equal(fallback.info.stripped_ids, 2)
  assert.ok(fallback.args.body.input.every((item) => item.id === undefined))
  assert.equal(fallback.args.body.input[2].call_id, 'call_1')
})

test('portableHistoryFallback ignores other failures and history with nothing to drop', () => {
  assert.equal(portableHistoryFallback(argsFor(), rejected(400, { code: 'invalid_value', message: 'bad' })), null)
  assert.equal(portableHistoryFallback(argsFor(), rejected(500, { code: 'server_error', message: 'x' })), null)
  assert.equal(portableHistoryFallback(argsFor(), { ...ENCRYPTED, committed: true }), null)
  assert.equal(portableHistoryFallback(argsFor([user('only')]), ENCRYPTED), null)
  const ac = new AbortController()
  ac.abort()
  assert.equal(portableHistoryFallback({ ...argsFor(), signal: ac.signal }, ENCRYPTED), null)
})

test('runCodexKernelHop retries a moved conversation once with portable history', async () => {
  for (const failure of [ENCRYPTED, NOT_FOUND]) {
    const hops = []
    const seen = []
    const result = await runCodexKernelHop({
      hop: async (call) => {
        hops.push(call.body.input)
        return hops.length === 1 ? failure : { ok: true, status: 200, terminalState: 'verified' }
      },
      args: argsFor(),
      onPortableFallback: (info) => seen.push(info.reason),
    })
    assert.equal(hops.length, 2)
    assert.equal(hops[0].length, 7)
    assert.ok(hops[1].every((item) => item.type !== 'reasoning' && item.type !== 'item_reference'))
    assert.equal(result.ok, true)
    assert.equal(result.portable_history_retried, true)
    assert.equal(result.portable_history_fallback.reason, seen[0])
  }
})

test('runCodexKernelHop does not retry portable history after output started or twice', async () => {
  let n = 0
  const emitted = await runCodexKernelHop({
    hop: async ({ onEvent }) => {
      n += 1
      await onEvent('data: {"type":"response.created"}')
      return ENCRYPTED
    },
    args: argsFor(),
  })
  assert.equal(n, 1)
  assert.equal(emitted.portable_history_retried, undefined)

  n = 0
  const stillFailing = await runCodexKernelHop({
    hop: async () => {
      n += 1
      return ENCRYPTED
    },
    args: argsFor(),
  })
  assert.equal(n, 2)
  assert.equal(stillFailing.ok, false)
  assert.equal(stillFailing.portable_history_retried, true)
})
