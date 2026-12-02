import test from 'node:test'
import assert from 'node:assert/strict'
import { FailoverRunner } from '../../src/lib/pool/failover-runner.mjs'

/** Grants every seat at once; this file pins the runner's turn queue, not the scheduler. */
class OpenScheduler {
  async selectAndReserve() {
    return { ok: true, vmId: 'vm-01', accountId: 'account-1', selectionReason: 'balanced', waitMs: 0, release() {} }
  }
  markCooldown() {}
  markSuccess() {}
  releaseAccountSessions() {}
}

function ok() {
  return {
    ok: true,
    status: 200,
    terminalState: 'verified',
    body: {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  }
}

const SESSION = 'p:anthropic:sess:fixture-session'
const conversationA = {
  model: 'claude-opus-5-5',
  system: 'You are Claude Code.',
  messages: [{ role: 'user', content: 'Conversation A' }],
}
const conversationB = {
  model: 'claude-opus-5-5',
  system: 'You are Claude Code.',
  messages: [{ role: 'user', content: 'Conversation B' }],
}

/** Records hop starts and keeps each hop open until its release() is called. */
function gatedAttempt(log) {
  const releases = []
  const attempt = ({ body }) => {
    log.push(`start:${body.messages[0].content}`)
    return new Promise((resolve) => releases.push(() => resolve(ok())))
  }
  attempt.releases = releases
  return attempt
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

function start(runner, body, callAttempt) {
  return runner.run({
    requestId: `req-${body.messages[0].content}`,
    model: body.model,
    canonicalBody: body,
    stickyKey: SESSION,
    callAttempt,
  })
}

test('default scope: different conversations of one session run side by side', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler() })
  const attempt = gatedAttempt(log)
  const first = start(runner, conversationA, attempt)
  await tick()
  const second = start(runner, conversationB, attempt)
  await tick()
  assert.deepEqual([...log].sort(), ['start:Conversation A', 'start:Conversation B'])
  for (const release of attempt.releases) release()
  const results = await Promise.all([first, second])
  assert.ok(results.every((result) => result.ok))
})

test('session scope: a second conversation of one session waits for the first', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler(), config: { session_queue_scope: 'session' } })
  const attempt = gatedAttempt(log)
  const first = start(runner, conversationA, attempt)
  await tick()
  const second = start(runner, conversationB, attempt)
  await tick()
  assert.deepEqual(log, ['start:Conversation A'])
  attempt.releases[0]()
  await tick()
  assert.deepEqual(log, ['start:Conversation A', 'start:Conversation B'])
  attempt.releases[1]()
  const results = await Promise.all([first, second])
  assert.ok(results.every((result) => result.ok))
})

test('conversation scope: different conversations of one session run side by side', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler(), config: { session_queue_scope: 'conversation' } })
  const attempt = gatedAttempt(log)
  const first = start(runner, conversationA, attempt)
  await tick()
  const second = start(runner, conversationB, attempt)
  await tick()
  assert.deepEqual([...log].sort(), ['start:Conversation A', 'start:Conversation B'])
  for (const release of attempt.releases) release()
  const results = await Promise.all([first, second])
  assert.ok(results.every((result) => result.ok))
})

test('conversation scope: turns of the same conversation still wait for each other', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler(), config: { session_queue_scope: 'conversation' } })
  const attempt = gatedAttempt(log)
  const laterTurn = {
    ...conversationA,
    messages: [...conversationA.messages, { role: 'assistant', content: 'ok' }, { role: 'user', content: 'go on' }],
  }
  const first = start(runner, conversationA, attempt)
  await tick()
  const second = start(runner, laterTurn, attempt)
  await tick()
  assert.deepEqual(log, ['start:Conversation A'])
  attempt.releases[0]()
  await tick()
  assert.deepEqual(log, ['start:Conversation A', 'start:Conversation A'])
  attempt.releases[1]()
  const results = await Promise.all([first, second])
  assert.ok(results.every((result) => result.ok))
})

test('a per-turn billing header does not split the queue', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler(), config: { session_queue_scope: 'conversation' } })
  const attempt = gatedAttempt(log)
  const billing = (cch) => ({
    ...conversationA,
    system: `You are Claude Code.\nx-anthropic-billing-header: cc_version=2.1.333; cch=${cch}`,
  })
  const first = start(runner, billing('aaaa'), attempt)
  await tick()
  const second = start(runner, billing('bbbb'), attempt)
  await tick()
  assert.deepEqual(log, ['start:Conversation A'])
  attempt.releases[0]()
  await tick()
  assert.deepEqual(log, ['start:Conversation A', 'start:Conversation A'])
  attempt.releases[1]()
  await Promise.all([first, second])
})

test('an unknown scope keeps the historical session-wide queue', async () => {
  const log = []
  const runner = new FailoverRunner({ scheduler: new OpenScheduler(), config: { session_queue_scope: 'whatever' } })
  const attempt = gatedAttempt(log)
  const first = start(runner, conversationA, attempt)
  await tick()
  const second = start(runner, conversationB, attempt)
  await tick()
  assert.deepEqual(log, ['start:Conversation A'])
  attempt.releases[0]()
  await tick()
  assert.deepEqual(log, ['start:Conversation A', 'start:Conversation B'])
  attempt.releases[1]()
  await Promise.all([first, second])
})
