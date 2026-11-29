import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeVmKind, slotAgent, usesHostCodexKernel, stampVmKind } from '../../src/lib/vm/vm-kind.mjs'
import { detectInboundPlatform } from '../../src/lib/protocol/platform-detect.mjs'
import {
  agentLoginLaunch,
  parseAgyModels,
  readAgyAuth,
  readCodexCliAuth,
  writeCodexCliAuth,
} from '../../src/lib/vm/agent-slot.mjs'
import { summarizeVm } from '../../src/lib/vm/vm-registry.mjs'
import { agentSlotBlock, handleAgentProtocol, orderAgentSlots } from '../../src/lib/protocol/handle-agent.mjs'
import { vmGroupType } from '../../src/lib/admin/key-scope.mjs'
import { gatewayModelCatalog } from '../../src/lib/protocol/models.mjs'

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const jwt = (payload) => `${b64({ alg: 'none' })}.${b64(payload)}.sig`

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-agent-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.mkdirSync(path.join(root, 'vms'), { recursive: true })
  return root
}

function writeVm(root, vm) {
  fs.mkdirSync(path.join(root, 'vms', vm.id, 'cli-home'), { recursive: true })
  fs.writeFileSync(path.join(root, 'vms', `${vm.id}.json`), JSON.stringify(vm))
  return vm
}

test('agy is a slot kind of its own; Codex slots run the Codex CLI unless the host kernel is chosen', () => {
  delete process.env.KIN_CODEX_DRIVER
  assert.deepEqual(normalizeVmKind({ platform: 'google' }), { platform: 'google', family: 'agy', kind: 'agy' })
  assert.equal(slotAgent({ platform: 'google' }), 'agy')
  assert.equal(slotAgent({ platform: 'openai' }), 'codex')
  assert.equal(slotAgent({ platform: 'anthropic' }), '')
  assert.equal(usesHostCodexKernel({ platform: 'openai' }), false)
  process.env.KIN_CODEX_DRIVER = 'kernel'
  try {
    assert.equal(usesHostCodexKernel({ platform: 'openai' }), true)
    assert.equal(slotAgent({ platform: 'openai' }), null)
  } finally {
    delete process.env.KIN_CODEX_DRIVER
  }
  const vm = { claude: { x: 1 } }
  stampVmKind(vm, { platform: 'google', family: 'agy' })
  assert.equal(vm.platform, 'google')
  assert.equal(vm.claude, undefined)
  assert.deepEqual(vm.agy, {})
  assert.equal(vmGroupType({ platform: 'google' }), 'google')
})

test('gemini-* and agy/<model> go to the google platform; claude and gpt stay where they were', () => {
  assert.deepEqual(detectInboundPlatform('gemini-3.1-pro-low'), {
    ok: true,
    platform: 'google',
    model: 'gemini-3.1-pro-low',
    agent: 'agy',
  })
  assert.equal(detectInboundPlatform('agy/claude-opus-5-5').model, 'claude-opus-5-5')
  assert.equal(detectInboundPlatform('agy/claude-opus-5-5').platform, 'google')
  assert.equal(detectInboundPlatform('claude-sonnet-4-6').platform, 'anthropic')
  assert.equal(detectInboundPlatform('gpt-5.5').platform, 'openai')
})

test('a Codex slot signed in by its own CLI reads as signed in, and a panel import writes the CLI file', (t) => {
  const root = project(t)
  const vm = writeVm(root, { id: 'vm-01', platform: 'openai', family: 'codex', status: 'running' })
  assert.equal(readCodexCliAuth(root, 'vm-01'), null)
  assert.equal(summarizeVm(vm, root).has_token, false)
  const idToken = jwt({ email: 'dev@example.test', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } })
  const auth = writeCodexCliAuth(root, vm, { access_token: jwt({ exp: 4102444800 }), refresh_token: 'rt', id_token: idToken })
  assert.equal(auth.has_token, true)
  assert.equal(auth.email, 'dev@example.test')
  const file = JSON.parse(fs.readFileSync(path.join(root, 'vms/vm-01/cli-home/.codex/auth.json'), 'utf8'))
  assert.equal(file.auth_mode, 'chatgpt')
  assert.equal(file.tokens.refresh_token, 'rt')
  const summary = summarizeVm(vm, root)
  assert.equal(summary.has_token, true)
  assert.equal(summary.email, 'dev@example.test')
  assert.equal(summary.oauth_source, 'codex-cli')
  assert.equal(summary.codex_driver, 'tui')
})

test('an agy slot is signed in once its token file exists; its model list is parsed from agy models', (t) => {
  const root = project(t)
  const vm = writeVm(root, { id: 'vm-02', platform: 'google', family: 'agy', status: 'running' })
  assert.equal(summarizeVm(vm, root).has_token, false)
  const dir = path.join(root, 'vms/vm-02/cli-home/.gemini/antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'antigravity-oauth-token'),
    JSON.stringify({ access_token: 'a', refresh_token: 'r', expiry: '2030-01-01T00:00:00Z' }),
  )
  assert.equal(readAgyAuth(root, 'vm-02').has_refresh, true)
  const summary = summarizeVm({ ...vm, agy: { models: [{ id: 'gemini-3.1-pro-low' }] } }, root)
  assert.equal(summary.has_token, true)
  assert.equal(summary.platform, 'google')
  assert.deepEqual(summary.agy_models, ['gemini-3.1-pro-low'])
  assert.deepEqual(
    parseAgyModels('Fetching available models...\ngemini-3.1-pro-low  Gemini 3.1 Pro (Low)\nclaude-opus-5-5  Claude Opus 5.5\n'),
    [
      { id: 'gemini-3.1-pro-low', name: 'Gemini 3.1 Pro (Low)' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
  )
  assert.deepEqual(agentLoginLaunch('agy').cmd, ['agy', 'acp', '--login'])
  assert.equal(agentLoginLaunch('codex').cmd.includes('--device-auth'), true)
})

test('/v1/models lists agy models only when an agy slot is signed in', () => {
  const off = gatewayModelCatalog({ available: { claude: false, gpt: false } }).data.map((m) => m.id)
  assert.equal(off.some((id) => id.startsWith('gemini-')), false)
  const on = gatewayModelCatalog({
    available: { claude: false, gpt: false, google: true },
    agyModels: ['gemini-3.1-pro-low', 'claude-opus-5-5'],
  }).data.map((m) => m.id)
  assert.deepEqual(on, ['gemini-3.1-pro-low', 'agy/claude-opus-5-5'])
})

test('slot choice: only signed-in running slots of the agent kind, the bound one first', () => {
  const vms = [
    { id: 'c1', platform: 'anthropic', status: 'running', has_token: true },
    { id: 'g1', platform: 'google', status: 'running', has_token: false, schedulable: false, schedule_disabled_reason: 'no_credential' },
    { id: 'g2', platform: 'google', status: 'running', has_token: true, schedulable: false, schedule_disabled_reason: 'no_credential' },
    { id: 'g3', platform: 'google', status: 'running', has_token: true },
    { id: 'g4', platform: 'google', status: 'stopped', has_token: true },
  ]
  assert.equal(agentSlotBlock(vms[1]), 'not_signed_in')
  assert.equal(agentSlotBlock(vms[2]), '')
  assert.equal(agentSlotBlock(vms[4]), 'not_running')
  const picked = orderAgentSlots(vms, { agent: 'agy', boundVmId: 'g3' })
  assert.deepEqual(picked.ids, ['g3', 'g2'])
  assert.equal(orderAgentSlots(vms, { agent: 'codex' }).error, 'no_slot')
  assert.equal(orderAgentSlots(vms, { agent: 'agy', pin: 'c1' }).error, 'platform_mismatch')
  assert.equal(orderAgentSlots([vms[1]], { agent: 'agy' }).error, 'no_ready_slot')
})

function fakeRes() {
  const res = {
    statusCode: 0,
    headersSent: false,
    chunks: [],
    once() {},
    off() {},
    write(c) {
      this.chunks.push(String(c))
    },
    end() {
      this.ended = true
    },
  }
  return res
}

async function runAgent(t, { protocol, body, worker, vms }) {
  const root = project(t)
  for (const vm of vms) writeVm(root, vm)
  const res = fakeRes()
  let replied = null
  const json = (r, status, payload) => {
    replied = { status, payload }
  }
  const logBag = {}
  const stats = { errors: 0, requests: 0, convert: 0, by_route: {} }
  const calls = []
  await handleAgentProtocol({
    agent: 'agy',
    req: { headers: {}, once() {}, off() {} },
    res,
    protocol,
    ctx: { body },
    inbound: body,
    logBag,
    stats,
    json,
    writeSSEHeaders: (r) => {
      r.headersSent = true
    },
    projectRoot: root,
    keyScope: { group_type: 'all' },
    ownerScope: null,
    pinVmId: null,
    model: body.model,
    ops: {
      listVms: () => vms.map((vm) => ({ ...vm, has_token: true })),
      streamGoWorker: async (opts) => {
        calls.push(opts)
        return worker(opts)
      },
    },
  })
  return { replied, logBag, calls, res }
}

test('an agy request is converted to Messages, sent with agent=agy, and answered in the caller protocol', async (t) => {
  const { replied, logBag, calls } = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-3.1-pro-low', messages: [{ role: 'user', content: 'hi' }] },
    vms: [{ id: 'vm-02', platform: 'google', family: 'agy', status: 'running' }],
    worker: async () => ({
      ok: true,
      status: 200,
      body: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'gemini-3.1-pro-low',
        content: [{ type: 'text', text: 'hello' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 2 },
      },
      usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 },
      model: 'gemini-3.1-pro-low',
      terminalState: 'verified',
      headers: {},
    }),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].envelope.agent, 'agy')
  assert.equal(calls[0].envelope.body.model, 'gemini-3.1-pro-low')
  assert.equal(calls[0].envelope.body.messages[0].role, 'user')
  assert.equal(replied.status, 200)
  assert.equal(replied.payload.choices[0].message.content, 'hello')
  assert.equal(logBag.vm_id, 'vm-02')
  assert.equal(logBag.via, 'agent-tui:agy')
  assert.equal(logBag.cli_mode, 'interactive')
  assert.equal(logBag.final_state, 'verified')
  assert.equal(logBag.usage.cache_read_input_tokens, 5)
})

test('a failed slot hands the request to the next one; with none left the caller gets the error', async (t) => {
  let n = 0
  const vms = [
    { id: 'vm-02', platform: 'google', family: 'agy', status: 'running' },
    { id: 'vm-03', platform: 'google', family: 'agy', status: 'running' },
  ]
  const { replied, calls } = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    vms,
    worker: async () => {
      n += 1
      return { ok: false, status: 401, body: { error: { type: 'authentication_error', message: 'agy 未登录' } }, headers: {} }
    },
  })
  assert.equal(n, 2)
  assert.notEqual(calls[0].exec.vmId, calls[1].exec.vmId)
  assert.equal(replied.status, 401)
  assert.equal(replied.payload.type, 'error')
  assert.match(replied.payload.error.message, /agy 未登录/)
})

test('no agy slot at all: 503 that says to create and sign one in', async (t) => {
  const { replied, logBag } = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-3.1-pro-low', messages: [{ role: 'user', content: 'hi' }] },
    vms: [],
    worker: async () => assert.fail('no worker call expected'),
  })
  assert.equal(replied.status, 503)
  assert.equal(logBag.error_code, 'no_slot')
  assert.match(replied.payload.error.message, /终端登录|登录/)
})

test('a streamed turn reaches the caller line by line; the worker header event does not', async (t) => {
  const headersEvent = ['response', 'headers'].join('_')
  const lines = [
    'event: message_start',
    'data: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"gemini-3.1-pro-low","usage":{"input_tokens":1,"output_tokens":0}}}',
    '',
    `event: ${headersEvent}`,
    `data: {"type":"${headersEvent}","headers":{"x":"1"}}`,
    '',
    'event: content_block_start',
    'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    '',
    'event: content_block_delta',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi there"}}',
    '',
    'event: content_block_stop',
    'data: {"type":"content_block_stop","index":0}',
    '',
    'event: message_delta',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
    '',
    'event: message_stop',
    'data: {"type":"message_stop"}',
    '',
  ]
  const worker = async (opts) => {
    opts.onCommit()
    for (const line of lines) await opts.onEvent(line)
    return { ok: true, status: 200, body: {}, usage: { input_tokens: 1, output_tokens: 2 }, headers: {} }
  }
  const vms = [{ id: 'vm-02', platform: 'google', family: 'agy', status: 'running' }]
  const anthropic = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] },
    vms,
    worker,
  })
  const out = anthropic.res.chunks.join('')
  assert.match(out, /event: message_start\n/)
  assert.match(out, /"text":"hi there"/)
  assert.equal(out.includes(headersEvent), false)
  assert.equal(anthropic.res.ended, true)
  const chat = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-3.1-pro-low', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    vms,
    worker,
  })
  const chatOut = chat.res.chunks.join('')
  assert.match(chatOut, /"content":"hi there"/)
  assert.equal(chatOut.includes(headersEvent), false)
})
