import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { conversationFingerprint, sessionQueueKey } from '../../src/lib/pool/conversation-key.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const fixtures = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/conversation-fingerprint.json'), 'utf8'))

// The worker (Go) owns the fingerprint; this file must agree with it turn for
// turn, or the gateway queue and the worker's process split disagree about what
// one conversation is.
test('the gateway fingerprint matches the worker on every fixture', () => {
  assert.ok(fixtures.length > 0)
  for (const fixture of fixtures) {
    assert.equal(conversationFingerprint(fixture.body), fixture.fingerprint, fixture.name)
  }
})

test('a per-turn billing header does not split a conversation', () => {
  const base = {
    system: 'You are Claude Code.\nx-anthropic-billing-header: cc_version=2.1.333; cch=aaaa',
    messages: [{ role: 'user', content: 'Do the thing' }],
  }
  const next = {
    ...base,
    system: 'You are Claude Code.\nx-anthropic-billing-header: cc_version=2.1.333; cch=ffff',
  }
  assert.equal(conversationFingerprint(base), conversationFingerprint(next))
})

test('different first messages are different conversations under one session', () => {
  const system = 'You are Claude Code.'
  const a = conversationFingerprint({ system, messages: [{ role: 'user', content: 'Conversation A' }] })
  const b = conversationFingerprint({ system, messages: [{ role: 'user', content: 'Conversation B' }] })
  assert.notEqual(a, b)
})

test('conversation is the default scope; session scope is unchanged', () => {
  const bodyA = { system: 's', messages: [{ role: 'user', content: 'A' }] }
  const bodyB = { system: 's', messages: [{ role: 'user', content: 'B' }] }
  const key = 'p:anthropic:sess:fixture-session'
  assert.equal(sessionQueueKey(key, bodyA, 'session'), key)
  assert.equal(sessionQueueKey(key, bodyB, 'session'), key)
  // Default scope is per conversation.
  assert.equal(sessionQueueKey(key, bodyA), sessionQueueKey(key, bodyA, 'conversation'))
  const convA = sessionQueueKey(key, bodyA, 'conversation')
  const convB = sessionQueueKey(key, bodyB, 'conversation')
  assert.notEqual(convA, convB)
  assert.ok(convA.startsWith(`${key}#`))
  // A later turn of the same conversation (more messages, same opening) queues with it.
  const laterA = sessionQueueKey(
    key,
    {
      system: 's',
      messages: [
        { role: 'user', content: 'A' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'go on' },
      ],
    },
    'conversation',
  )
  assert.equal(laterA, convA)
  // Sessionless requests have nothing to order.
  assert.equal(sessionQueueKey('', bodyA, 'conversation'), '')
  assert.equal(sessionQueueKey(null, bodyA, 'conversation'), '')
})
