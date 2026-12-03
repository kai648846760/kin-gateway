import test from 'node:test'
import assert from 'node:assert/strict'

import { agyGroupFor, agyQuotaExhaustedUntil, parseAgyUsage } from '../../src/lib/vm/agy-quota.mjs'
import { codexAutoResetDecision } from '../../src/lib/admin/agent-quota-monitor.mjs'
import { agentDriver, normalizeAgentInference } from '../../src/lib/vm/slot-engine.mjs'
import { agentQuotaBlock } from '../../src/lib/protocol/handle-agent.mjs'

const USAGE = JSON.stringify({
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash',
          buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.85, reset_time: '2030-12-04T19:09:41Z' }],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Sonnet 4.6, GPT-OSS 120B',
          buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0, reset_time: '2030-12-06T20:12:36Z' }],
        },
      ],
    },
  },
})

test('agy /usage becomes model groups with used % and reset time', () => {
  const parsed = parseAgyUsage(`some log line\n${USAGE}\n`)
  assert.equal(parsed.groups.length, 2)
  assert.deepEqual(
    parsed.groups.map((g) => [g.label, Math.round(g.used_percent), g.window_minutes]),
    [
      ['Gemini', 15, 10080],
      ['Claude & GPT', 100, 10080],
    ],
  )
  assert.equal(parseAgyUsage('Error: not signed in'), null)
})

test('a used-up group blocks only the models it holds', () => {
  const groups = parseAgyUsage(USAGE).groups
  const vm = { platform: 'google', family: 'agy', agy_quota: { groups } }
  assert.equal(agyGroupFor(groups, 'gemini-3.8-flash-low').label, 'Gemini')
  assert.equal(agyGroupFor(groups, 'agy/claude-sonnet-4-6').label, 'Claude & GPT')
  const now = Date.parse('2030-12-01T00:00:00Z')
  assert.equal(agyQuotaExhaustedUntil(vm, 'gemini-3.8-flash-low', now), 0)
  assert.equal(agyQuotaExhaustedUntil(vm, 'agy/gpt-oss-120b-medium', now), Date.parse('2030-12-06T20:12:36Z'))
  assert.equal(agentQuotaBlock(vm, 'agy/claude-sonnet-4-6'), Date.now() < Date.parse('2030-12-06T20:12:36Z') ? 'quota_exhausted' : '')
  assert.equal(agentQuotaBlock(vm, 'gemini-4-hydrogen-high'), '')
})

test('reset cards: a used-up week spends one card once; an expiring card is spent before it lapses', () => {
  const now = Date.parse('2030-01-01T00:00:00Z')
  const week = { id: '7d', window_minutes: 10080, used_percent: 100, reset_at: '2030-01-03T00:00:00Z' }
  const base = {
    codex: { reset_credits: { available_count: 2, credits: [{ expires_at: '2030-02-01T00:00:00Z' }] }, usage: { windows: [week] } },
  }
  assert.equal(codexAutoResetDecision({ ...base }, now), null, 'off by default')
  const on = { ...base, codex_auto_reset: { week: true } }
  assert.deepEqual(codexAutoResetDecision(on, now), { why: 'week', week_end: '2030-01-03T00:00:00.000Z' })
  assert.equal(
    codexAutoResetDecision({ ...on, codex_resets_used: [{ why: 'week', week_end: '2030-01-03T00:00:00.000Z' }] }, now),
    null,
    'one per week',
  )
  const notFull = { ...on, codex: { ...base.codex, usage: { windows: [{ ...week, used_percent: 60 }] } } }
  assert.equal(codexAutoResetDecision(notFull, now), null)
  const expiring = {
    codex_auto_reset: { expiring: true, lead_minutes: 30 },
    codex: {
      reset_credits: { available_count: 1, credits: [{ expires_at: '2030-01-01T00:20:00Z' }] },
      usage: { windows: [{ ...week, used_percent: 5 }] },
    },
  }
  assert.equal(codexAutoResetDecision(expiring, now).why, 'expiring')
  const unused = { ...expiring, codex: { ...expiring.codex, usage: { windows: [{ ...week, used_percent: 0 }] } } }
  assert.equal(codexAutoResetDecision(unused, now), null, 'nothing used: nothing to reset')
  assert.equal(codexAutoResetDecision({ ...on, codex: { ...base.codex, reset_credits: { available_count: 0 } } }, now), null)
})

test('drivers: TUI is the default for both; Codex also has API, Antigravity CLI mode; unknown values fall back', () => {
  assert.equal(agentDriver({}, 'codex'), 'tui')
  assert.equal(agentDriver({}, 'agy'), 'tui')
  assert.equal(agentDriver({ inference: { agents: { codex: { driver: 'api' } } } }, 'codex'), 'api')
  assert.equal(agentDriver({ inference: { agents: { agy: { driver: 'print' } } } }, 'agy'), 'print')
  assert.equal(agentDriver({ inference: { agents: { agy: { driver: 'api' } } } }, 'agy'), 'tui')
  assert.deepEqual(normalizeAgentInference({ agy: { driver: 'print', default_effort: 'high' } }).agy, { driver: 'print', default_effort: 'high' })
})

test('an agent conversation gets a stable session id from its opening when the caller names none', async () => {
  const { conversationKey } = await import('../../src/lib/protocol/handle-agent.mjs')
  const a = conversationKey('codex', { system: 's', messages: [{ role: 'user', content: 'hi' }] })
  const b = conversationKey('codex', { system: 's', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }, { role: 'user', content: 'more' }] })
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(a, b, 'later turns of the same conversation share it')
  assert.notEqual(a, conversationKey('agy', { system: 's', messages: [{ role: 'user', content: 'hi' }] }))
})

test('the agent monitor reads an agy slot model list again once it is hours old', async () => {
  const { createAgentQuotaMonitor } = await import('../../src/lib/admin/agent-quota-monitor.mjs')
  let clock = Date.parse('2026-12-03T12:00:00Z')
  const records = {
    'vm-02': { id: 'vm-02', platform: 'google', agy: { models_at: '2026-12-03T11:00:00Z' } },
    'vm-03': { id: 'vm-03', platform: 'google', agy: { models_at: '2026-12-03T01:00:00Z' } },
  }
  const asked = []
  const monitor = createAgentQuotaMonitor({
    projectRoot: '/nowhere',
    listVms: () => Object.values(records).map((vm) => ({ ...vm, has_token: true, status: 'running' })),
    readVm: (id) => records[id],
    refreshAgyQuota: async () => ({ ok: true }),
    refreshAgyModels: async (_root, vm) => {
      asked.push(vm.id)
      return null // a failed read: the slot waits its turn all the same
    },
    now: () => clock,
  })
  await monitor.runOnce()
  assert.deepEqual(asked, ['vm-03'])
  await monitor.runOnce()
  assert.deepEqual(asked, ['vm-03'])
  clock += 6 * 60 * 60_000
  await monitor.runOnce()
  assert.deepEqual(asked, ['vm-03', 'vm-02', 'vm-03'])
})

test('agy /usage on an account Google refused names why; other replies do not', async () => {
  const { agyIneligibleReason, agyIneligibleMessage } = await import('../../src/lib/vm/agy-quota.mjs')
  const why =
    'Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.'
  const reply = JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: why, usage: null })
  assert.equal(agyIneligibleReason(reply), why)
  assert.equal(agyIneligibleReason(`${reply}\nmore`), why, 'a reply with a trailing line')
  assert.equal(
    agyIneligibleReason(`Print mode: eligibility check failed: ${why}`),
    `Print mode: eligibility check failed: ${why}`,
  )
  assert.equal(agyIneligibleReason(JSON.stringify({ status: 'ERROR', error: 'deadline exceeded' })), null)
  assert.equal(agyIneligibleReason('Gemini models  12% used'), null)
  assert.equal(agyIneligibleReason(''), null)
  assert.match(agyIneligibleMessage(why), /拒绝了该槽位的账号.*按账号判断.*换一个能用 Antigravity 的 Google 账号$/)
  assert.doesNotMatch(agyIneligibleMessage(why), /代理/, 'another exit does not help')
  const other = agyIneligibleMessage('Eligibility check failed: other')
  assert.doesNotMatch(other, /地区/)
  assert.match(other, /换一个能用 Antigravity 的 Google 账号$/)
})

test('the agent monitor parks an agy slot whose account Google refused, once', async () => {
  const { createAgentQuotaMonitor } = await import('../../src/lib/admin/agent-quota-monitor.mjs')
  let clock = Date.parse('2026-12-03T12:00:00Z')
  const records = {
    'vm-02': { id: 'vm-02', platform: 'google' },
    'vm-03': { id: 'vm-03', platform: 'google' },
  }
  const parked = []
  const monitor = createAgentQuotaMonitor({
    projectRoot: '/nowhere',
    listVms: () => Object.values(records).map((vm) => ({ ...vm, has_token: true, status: 'running' })),
    readVm: (id) => records[id],
    refreshAgyQuota: async (_root, vm) =>
      vm.id === 'vm-02'
        ? { ok: false, ineligible: 'Eligibility check failed: not currently available in your location.' }
        : { ok: false, ineligible: null },
    markUnschedulable: (_root, id, reason, detail) => {
      parked.push({ id, reason, message: detail?.message })
      records[id].unschedulable = { reason, detail }
    },
    now: () => clock,
  })
  await monitor.runOnce()
  assert.equal(parked.length, 1)
  assert.equal(parked[0].id, 'vm-02')
  assert.equal(parked[0].reason, 'account_ineligible')
  assert.match(parked[0].message, /Antigravity 拒绝了该槽位的账号/)
  assert.match(parked[0].message, /换一个能用 Antigravity 的 Google 账号$/, 'the advice is whole')
  clock += 11 * 60_000
  await monitor.runOnce()
  assert.equal(parked.length, 1, 'a slot already parked for it is not written again')
  // a note an older worker cut off mid-character is written over, once
  records['vm-02'].unschedulable.detail = { message: 'Antigravity 拒绝了该槽位的账号（…）：请\ufffd\ufffd' }
  clock += 11 * 60_000
  await monitor.runOnce()
  assert.equal(parked.length, 2)
  clock += 11 * 60_000
  await monitor.runOnce()
  assert.equal(parked.length, 2)
})
