import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { RequestLogStore } from '../../src/lib/admin/request-log.mjs'

import { calculateCost, costColumnsFromUsage } from '../../src/lib/admin/pricing.mjs'
import { toClaudeMessages } from '../../src/lib/protocol/convert.mjs'
import {
  agentRequestedEffort,
  publicAgentSseLine,
  usageCallsOf,
  withAgentEffort,
  withoutKinCalls,
} from '../../src/lib/protocol/handle-agent.mjs'

const MODEL = 'gpt-6.1-sol'
const call = (input, cacheRead, output) => ({
  input_tokens: input,
  cache_read_input_tokens: cacheRead,
  output_tokens: output,
})
const sum = (calls) => ({
  input_tokens: calls.reduce((a, c) => a + c.input_tokens, 0),
  cache_read_input_tokens: calls.reduce((a, c) => a + c.cache_read_input_tokens, 0),
  output_tokens: calls.reduce((a, c) => a + c.output_tokens, 0),
})
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-7, `${a} != ${b}`)

// 一轮 3 次调用、每次提示 98k：整轮加总 294k 过了 272k，但没有一次是长上下文
test('a turn of short calls is priced at the standard band even when its sum is long', () => {
  const calls = [call(8_000, 90_000, 400), call(1_000, 97_000, 300), call(1_200, 96_800, 900)]
  const turn = sum(calls)
  const summed = calculateCost(turn, MODEL)
  assert.equal(summed.long_context, true)

  const priced = calculateCost({ ...turn, calls }, MODEL)
  assert.equal(priced.long_context, false)
  const each = calls.map((c) => calculateCost(c, MODEL))
  close(
    priced.total_cost,
    each.reduce((a, c) => a + c.total_cost, 0),
  )
  close(
    priced.input_cost,
    each.reduce((a, c) => a + c.input_cost, 0),
  )
  assert.ok(priced.total_cost < summed.total_cost)
})

test('only the long call of a turn takes the long-context price', () => {
  const calls = [call(10_000, 0, 100), call(20_000, 290_000, 500)]
  const priced = calculateCost({ ...sum(calls), calls }, MODEL)
  assert.equal(priced.long_context, true)
  const each = calls.map((c) => calculateCost(c, MODEL))
  assert.equal(each[0].long_context, false)
  assert.equal(each[1].long_context, true)
  close(priced.total_cost, each[0].total_cost + each[1].total_cost)
})

test('calls that do not add up to the turn are not trusted', () => {
  const calls = [call(8_000, 90_000, 400), call(1_000, 97_000, 300)]
  const turn = { ...sum(calls), input_tokens: sum(calls).input_tokens + 200_000 }
  assert.deepEqual(calculateCost({ ...turn, calls }, MODEL), calculateCost(turn, MODEL))
  const one = [call(8_000, 290_000, 400)]
  assert.deepEqual(calculateCost({ ...sum(one), calls: one }, MODEL), calculateCost(sum(one), MODEL))
})

// 重新计价读的是数据库里的 JSON 字符串
test('a stored usage_calls string reprices per call', () => {
  const calls = [call(8_000, 90_000, 400), call(1_000, 97_000, 300), call(1_200, 96_800, 900)]
  const row = {
    input_tokens: sum(calls).input_tokens,
    output_tokens: sum(calls).output_tokens,
    cache_read_tokens: sum(calls).cache_read_input_tokens,
    calls: JSON.stringify(calls),
  }
  const priced = costColumnsFromUsage(row, MODEL)
  assert.ok(!priced.long_context)
  close(priced.total_cost, calculateCost({ ...sum(calls), calls }, MODEL).total_cost)
  assert.ok(calculateCost({ ...row, calls: '{oops' }, MODEL).long_context)
})

test('the worker kin_calls become usage calls and never reach an Anthropic caller', () => {
  assert.deepEqual(
    usageCallsOf({
      kin_calls: [
        [9000, 0, 20],
        [140, 8960, 30],
      ],
    }),
    [call(9000, 0, 20), call(140, 8960, 30)],
  )
  assert.equal(usageCallsOf({ kin_calls: [[1, 2, 3]] }), null)
  assert.equal(usageCallsOf({ input_tokens: 3 }), null)
  assert.equal(usageCallsOf({ kin_calls: [[1, 2, 3], 'x'] }), null)

  const message = { id: 'm', usage: { input_tokens: 1, output_tokens: 2, kin_calls: [[1, 0, 1]] } }
  assert.deepEqual(withoutKinCalls(message).usage, { input_tokens: 1, output_tokens: 2 })
  assert.equal(withoutKinCalls({ id: 'm', usage: { input_tokens: 1 } }).usage.input_tokens, 1)

  const delta = `data: ${JSON.stringify({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: {
      output_tokens: 5,
      kin_calls: [
        [1, 0, 1],
        [2, 0, 4],
      ],
    },
  })}`
  const out = publicAgentSseLine(delta)
  assert.ok(!out.includes('kin_calls'))
  assert.equal(JSON.parse(out.slice(5)).usage.output_tokens, 5)
  assert.equal(publicAgentSseLine('event: message_delta'), 'event: message_delta')
  const plain = `data: ${JSON.stringify({ type: 'ping' })}`
  assert.equal(publicAgentSseLine(plain), plain)
})

test('the effort a Codex or Antigravity caller names reaches the slot as named', () => {
  assert.equal(agentRequestedEffort('openai.chat', { reasoning_effort: 'ultra' }), 'ultra')
  assert.equal(agentRequestedEffort('openai.chat', { reasoning: { effort: ' MAX ' } }), 'max')
  assert.equal(agentRequestedEffort('openai.chat', { reasoning_effort: 'turbo' }), '')
  assert.equal(agentRequestedEffort('openai.responses', { reasoning: { effort: 'high' } }), 'high')
  assert.equal(
    agentRequestedEffort('openai.responses', {
      reasoning: { effort: 'low' },
      input: [
        { role: 'user', content: 'hi' },
        { type: 'configuration_update', reasoning: { effort: 'ultra' } },
      ],
    }),
    'ultra',
  )
  assert.equal(agentRequestedEffort('anthropic.messages', { output_config: { effort: 'high' } }), '')

  const body = { model: 'gpt-x', messages: [], thinking: { type: 'enabled', budget_tokens: 32768 } }
  assert.equal(withAgentEffort(body, 'openai.chat', { reasoning_effort: 'max' }).output_config.effort, 'max')
  const off = { ...body, thinking: { type: 'disabled' } }
  assert.equal(withAgentEffort(off, 'openai.chat', { reasoning_effort: 'max' }), off)
  assert.equal(withAgentEffort(body, 'openai.chat', {}), body)
})

test('Responses accepts ultra (Claude takes it as max)', () => {
  const { claude } = toClaudeMessages(
    'openai.responses',
    { model: 'gpt-x', input: 'hi', reasoning: { effort: 'ultra' } },
    { rewrite: false, model_map: false, portable_history: true },
  )
  assert.equal(claude.thinking?.type, 'enabled')
  assert.equal(claude.thinking?.budget_tokens, 32768)
  const chat = toClaudeMessages(
    'openai.chat',
    { model: 'gpt-x', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'ultra' },
    { rewrite: false, model_map: false },
  ).claude
  assert.equal(chat.thinking?.budget_tokens, 32768)
})

// 一轮的逐次用量随请求记录落库；之后改价重算（repriceRange）仍按逐次判断长上下文
test('a logged turn keeps its calls, and a reprice still prices them one by one', () => {
  const store = new RequestLogStore({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'kin-calls-')), mode: 'normal' })
  const calls = [call(8_000, 90_000, 400), call(1_000, 97_000, 300), call(1_200, 96_800, 900)]
  const turn = sum(calls)
  const ctx = store.start({ method: 'POST', headers: {}, socket: {} }, { protocol: 'openai.chat', pathName: '/v1' })
  const row = store.finish(ctx, {
    status: 200,
    model: MODEL,
    upstream_model: MODEL,
    vm_id: 'vm-t',
    usage: { ...turn, calls },
    usage_calls: calls,
  })
  const want = calculateCost({ ...turn, calls }, MODEL).total_cost
  assert.ok(!row.long_context)
  close(row.total_cost, want)
  const stored = store.db.prepare('SELECT usage_calls, long_context FROM usage_logs WHERE id = ?').get(row.id)
  assert.deepEqual(JSON.parse(stored.usage_calls), calls)

  store.db.prepare('UPDATE usage_logs SET total_cost = 99, long_context = 1 WHERE id = ?').run(row.id)
  store.repo.repriceRange({ since: row.created_at, until: row.created_at })
  const after = store.db.prepare('SELECT total_cost, long_context FROM usage_logs WHERE id = ?').get(row.id)
  close(after.total_cost, want)
  assert.ok(!after.long_context)

  // a one-call turn stores no calls
  const one = store.finish(
    store.start({ method: 'POST', headers: {}, socket: {} }, { protocol: 'x', pathName: '/v1' }),
    {
      status: 200,
      model: MODEL,
      usage: turn,
    },
  )
  assert.equal(store.db.prepare('SELECT usage_calls FROM usage_logs WHERE id = ?').get(one.id).usage_calls, null)
})
