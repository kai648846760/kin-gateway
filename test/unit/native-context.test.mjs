import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createNativeContextQuery, parseNativeContext } from '../../src/lib/oauth/native-context.mjs'

// Captured from Claude Code 2.1.330 `claude -p /context --output-format json --verbose`
// with the inference launch settings and an appended caller system.
const fixture = JSON.parse(fs.readFileSync(new URL('../fixtures/native-context-2.1.330.json', import.meta.url), 'utf8'))

const vm = { id: 'vm-01', name: '01', claude: { has_access: true, account_uuid: 'acct' } }

test('reads the structured context_usage the official CLI reports', () => {
  const parsed = parseNativeContext(fixture)
  assert.equal(parsed.model, 'claude-sonnet-5-5')
  assert.equal(parsed.claude_code_version, '2.1.330')
  assert.equal(parsed.permission_mode, 'dontAsk')
  assert.equal(parsed.context_window, 1_000_000)
  const byName = Object.fromEntries(parsed.categories.map((row) => [row.name, row]))
  assert.equal(byName['System prompt'].kind, 'used')
  assert.equal(byName['System tools (deferred)'].kind, 'deferred')
  // Deferred tools load on demand: the reported total only sums what every request carries.
  const used = parsed.categories.filter((row) => row.kind === 'used').reduce((sum, row) => sum + row.tokens, 0)
  assert.equal(parsed.total_tokens, used)
  assert.ok(parsed.skills.length > 0 && parsed.skills.every((row) => row.name && row.tokens >= 0))
  assert.ok(parsed.tools.includes('Read'))
})

test('a report without context_usage is not mistaken for a measurement', () => {
  assert.equal(parseNativeContext([{ type: 'result', result: '## Context Usage' }]), null)
  assert.equal(parseNativeContext(null), null)
})

test('the query runs the worker context op with model and caller system', async () => {
  const calls = []
  const query = createNativeContextQuery({
    run: async (exec, op, opts) => {
      calls.push({ vmId: exec.vmId, homeDir: exec.homeDir, op, body: opts.body })
      return { ok: true, status: 200, body: { cli: fixture } }
    },
    now: () => new Date('2026-11-26T19:00:00Z'),
  })
  const result = await query({ projectRoot: '/srv', vm, model: 'claude-sonnet-5-5', system: 'Be brief.' })
  assert.equal(result.status, 200)
  assert.deepEqual(calls, [
    { vmId: 'vm-01', homeDir: '/srv/vms/vm-01/cli-home', op: 'context', body: { model: 'claude-sonnet-5-5', system: 'Be brief.' } },
  ])
  assert.equal(result.body.data.vm_id, 'vm-01')
  assert.equal(result.body.data.measured_at, '2026-11-26T19:00:00.000Z')
  assert.equal(result.body.data.caller_system_chars, 9)
})

test('bad input and unusable slots fail before the worker runs', async () => {
  const query = createNativeContextQuery({ run: async () => assert.fail('must not run') })
  assert.equal((await query({ projectRoot: '/srv', vm: null })).status, 404)
  assert.equal((await query({ projectRoot: '/srv', vm: { id: 'g', platform: 'openai', family: 'codex' } })).status, 400)
  const agy = await query({ projectRoot: '/srv', vm: { id: 'a', platform: 'google', family: 'agy', claude: vm.claude } })
  assert.equal(agy.status, 400)
  assert.equal(agy.body.error.code, 'unsupported_platform')
  assert.equal((await query({ projectRoot: '/srv', vm: { id: 'empty' } })).status, 400)
  assert.equal((await query({ projectRoot: '/srv', vm, model: '--dangerously-skip-permissions' })).body.error.code, 'invalid_model')
  assert.equal((await query({ projectRoot: '/srv', vm, system: 'x'.repeat(60_001) })).body.error.code, 'invalid_system')
})

test('worker failures surface their own message', async () => {
  const query = createNativeContextQuery({
    run: async () => ({ ok: false, status: 502, body: { error: { code: 'native_cli_context_failed', message: 'Claude Code /context failed' } } }),
  })
  const result = await query({ projectRoot: '/srv', vm })
  assert.equal(result.status, 502)
  assert.deepEqual(result.body.error, { code: 'native_cli_context_failed', message: 'Claude Code /context failed' })
})

test('concurrent clicks on one slot share a single measurement', async () => {
  let runs = 0
  let release
  const gate = new Promise((resolve) => (release = resolve))
  const query = createNativeContextQuery({
    run: async () => {
      runs++
      await gate
      return { ok: true, status: 200, body: { cli: fixture } }
    },
  })
  const first = query({ projectRoot: '/srv', vm })
  const second = query({ projectRoot: '/srv', vm })
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(runs, 1)
  assert.equal(a.status, 200)
  assert.equal(b.status, 200)
})
