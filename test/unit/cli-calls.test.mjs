import assert from 'node:assert'
import test from 'node:test'
import { cliCallKind, cliCallUsage, logCliCalls } from '../../src/lib/admin/cli-calls.mjs'

function store() {
  const rows = []
  return { rows, insertSummaryIfAbsent: (row) => (rows.push(row), true) }
}

const parent = {
  request_id: 'req-1',
  model: 'claude-opus-5-5',
  upstream_model: 'claude-opus-5-5',
  vm_id: 'vm-1',
  account_id: 'acc-1',
  final_account_id: 'acc-1',
  api_key_id: 'key-1',
  user_id: 7,
  plan_id: 'plan-1',
  group_id: 1,
  session_id: 'sess-1',
}

test('each CLI call beside a turn is a usage row of its own, under its request', () => {
  const repo = store()
  const written = logCliCalls({
    repo,
    parent,
    calls: [
      {
        class: 'summary-extraction',
        path: '/v1/messages',
        usage: { input_tokens: 1000, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
      {
        class: 'main',
        path: '/v1/messages/cache_touch',
        usage: { input_tokens: 2, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 900000 },
      },
      // a call that reported no usage says nothing
      { class: 'followup-generation', path: '/v1/messages', usage: { input_tokens: 0, output_tokens: 0 } },
    ],
  })
  assert.equal(written.length, 2)
  assert.deepEqual(
    written.map((row) => row.request_id),
    ['req-1#cli-1', 'req-1#cli-2'],
  )
  assert.deepEqual(
    written.map((row) => row.stop_reason),
    ['summary-extraction', 'cache_touch'],
  )
  for (const row of written) {
    assert.equal(row.via, 'cli-internal')
    assert.equal(row.model, 'claude-opus-5-5')
    assert.equal(row.vm_id, 'vm-1')
    assert.equal(row.account_id, 'acc-1')
    assert.equal(row.session_id, 'sess-1')
    assert.equal(row.status, 200)
    assert.ok(row.total_cost > 0, 'a call with usage is priced')
    assert.equal(row.actual_cost, row.total_cost)
  }
  assert.equal(written[0].total_cost, 0.0044)
})

test('a sequence keeps the ids distinct across reports of one request', () => {
  const repo = store()
  logCliCalls({
    repo,
    parent,
    calls: [{ class: 'main', path: '/v1/messages', usage: { input_tokens: 10, output_tokens: 1 } }],
  })
  logCliCalls({
    repo,
    parent,
    calls: [{ class: 'main', path: '/v1/messages', usage: { input_tokens: 20, output_tokens: 2 } }],
    seq: 1,
  })
  assert.deepEqual(
    repo.rows.map((row) => row.request_id),
    ['req-1#cli-1', 'req-1#cli-2'],
  )
})

test('a tenant-less request (operator key) logs no tenant or plan', () => {
  const repo = store()
  const written = logCliCalls({
    repo,
    parent: { ...parent, api_key_id: null, user_id: null, plan_id: null },
    calls: [{ class: 'main', path: '/v1/messages', usage: { input_tokens: 10, output_tokens: 1 } }],
  })
  assert.equal(written.length, 1)
  assert.equal(written[0].user_id, null)
  assert.equal(written[0].plan_id, null)
  // the account still pays for it: calibration reads the row by vm
  assert.equal(written[0].vm_id, 'vm-1')
})

test('a cache write keeps the 1h share the reply named', () => {
  const usage = cliCallUsage({
    usage: {
      cache_creation_input_tokens: 100,
      cache_creation: { ephemeral_1h_input_tokens: 60, ephemeral_5m_input_tokens: 40 },
    },
  })
  assert.equal(usage.cache_creation.ephemeral_1h_input_tokens, 60)
  assert.equal(usage.cache_creation.ephemeral_5m_input_tokens, 40)
})

test('the call kind names a cache touch and any other endpoint', () => {
  assert.equal(cliCallKind({ class: 'main', path: '/v1/messages' }), 'main')
  assert.equal(cliCallKind({ class: 'main', path: '/v1/messages/cache_touch' }), 'cache_touch')
  assert.equal(cliCallKind({ class: 'summary-extraction', path: '/v1/messages' }), 'summary-extraction')
  assert.equal(cliCallKind({}), 'unknown')
})

test('nothing is written without a request to tie it to', () => {
  const repo = store()
  assert.deepEqual(
    logCliCalls({ repo, parent: { ...parent, request_id: '' }, calls: [{ usage: { input_tokens: 1 } }] }),
    [],
  )
  assert.deepEqual(logCliCalls({ repo, parent, calls: [] }), [])
  assert.equal(repo.rows.length, 0)
})
