import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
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

async function runAgent(t, { protocol, body, worker, vms, agent = 'agy', routing, cfg, stickyRouter, ops = {} }) {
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
    agent,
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
    ...(routing ? { routing } : {}),
    ...(cfg ? { cfg } : {}),
    ...(stickyRouter ? { stickyRouter } : {}),
    ops: {
      ...ops,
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

test('a model the slot account does not list, or its whitelist excludes, is refused with the list', async (t) => {
  const { agentModelBlock } = await import('../../src/lib/protocol/handle-agent.mjs')
  const vm = { agent_models: [{ id: 'gpt-6-sol' }, { id: 'gpt-6-luna' }], allowed_models: ['gpt-6-luna'] }
  assert.equal(agentModelBlock(vm, 'gpt-5.5'), 'model_unsupported')
  assert.equal(agentModelBlock(vm, 'gpt-6-sol'), 'model_not_allowed')
  assert.equal(agentModelBlock(vm, 'gpt-6-luna'), '')
  assert.equal(agentModelBlock({ agent_models: [] }, 'anything'), '')
  const { replied, logBag } = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-9', messages: [{ role: 'user', content: 'hi' }] },
    vms: [{ id: 'vm-02', platform: 'google', family: 'agy', status: 'running', agent_models: [{ id: 'gemini-3.8-flash-low' }] }],
    worker: async () => assert.fail('no worker call expected'),
  })
  assert.equal(replied.status, 400)
  assert.equal(logBag.error_code, 'model_not_supported')
  assert.match(replied.payload.error.message, /gemini-3\.8-flash-low/)
})

test('the family default effort fills in only when the request names none', async () => {
  const { withDefaultEffort } = await import('../../src/lib/protocol/handle-agent.mjs')
  assert.deepEqual(withDefaultEffort({ model: 'm' }, { default_effort: 'high' }).output_config, { effort: 'high' })
  assert.equal(withDefaultEffort({ model: 'm', output_config: { effort: 'low' } }, { default_effort: 'high' }).output_config.effort, 'low')
  assert.equal(withDefaultEffort({ model: 'm', thinking: { type: 'disabled' } }, { default_effort: 'high' }).output_config, undefined)
  assert.equal(withDefaultEffort({ model: 'm' }, { default_effort: '' }).output_config, undefined)
})

test('agy keeps the account address beside its token; Codex lists its catalog cache', (t) => {
  const root = project(t)
  writeVm(root, { id: 'vm-03', platform: 'google', family: 'agy' })
  const dir = path.join(root, 'vms/vm-03/cli-home/.gemini/antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'antigravity-oauth-token'),
    JSON.stringify({ token: { access_token: 'a', refresh_token: 'r', expiry: '2030-01-01T00:00:00Z' }, auth_method: 'oauth-personal', id_token_email: 'dev@example.test' }),
  )
  const auth = readAgyAuth(root, 'vm-03')
  assert.equal(auth.email, 'dev@example.test')
  assert.equal(auth.login_method, 'oauth-personal')
  writeVm(root, { id: 'vm-02', platform: 'openai', family: 'codex' })
  const codexDir = path.join(root, 'vms/vm-02/cli-home/.codex')
  fs.mkdirSync(codexDir, { recursive: true })
  fs.writeFileSync(
    path.join(codexDir, 'models_cache.json'),
    JSON.stringify({ models: [
      { slug: 'gpt-6-sol', display_name: 'GPT-6-Sol', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'max' }] },
      { slug: 'gpt-reserve', display_name: 'GPT-Reserve', visibility: 'hide' },
    ] }),
  )
  const summary = summarizeVm({ id: 'vm-02', platform: 'openai', family: 'codex' }, root)
  assert.deepEqual(summary.agent_models, [{ id: 'gpt-6-sol', name: 'GPT-6-Sol', efforts: ['low', 'max'] }])
  assert.equal(summary.agent, 'codex')
})

test('the slot test tab sends an agent slot through /v1/messages pinned to it, using the account\'s own models', async (t) => {
  const { resolveTestModels, runVmTestChat } = await import('../../src/lib/admin/vm-test-chat.mjs')
  const root = project(t)
  fs.mkdirSync(path.join(root, 'src', 'config'), { recursive: true })
  fs.writeFileSync(path.join(root, 'src', 'config', 'routing.json'), '{}')
  writeVm(root, {
    id: 'vm-03',
    platform: 'google',
    family: 'agy',
    status: 'running',
    proxy_cli_enabled: true,
    proxy: { id: 'proxy-vm-03', url: 'socks5h://127.0.0.1:1080', host: '127.0.0.1', port: 1080 },
    agy: { models: [{ id: 'gemini-3.8-flash-low', name: 'Gemini 3.8 Flash (Low)' }, { id: 'claude-sonnet-4-6' }] },
  })
  const listed = await resolveTestModels({ projectRoot: root, vmId: 'vm-03' })
  assert.deepEqual(listed.items.map((m) => m.id), ['gemini-3.8-flash-low', 'agy/claude-sonnet-4-6'])
  assert.equal(listed.inbound_path, '/v1/messages')

  const calls = []
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    calls.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'gemini-3.8-flash-low',
      content: [{ type: 'text', text: 'OK' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3, output_tokens: 1 },
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const run = (extra = {}) => runVmTestChat({ projectRoot: root, vmId: 'vm-03', prompt: 'hi', apiKey: 'k', baseUrl, ...extra })

  assert.equal((await run()).error.code, 'no_credential')
  const dir = path.join(root, 'vms/vm-03/cli-home/.gemini/antigravity-cli')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'antigravity-oauth-token'),
    JSON.stringify({ token: { access_token: 'a', refresh_token: 'r', expiry: '2030-01-01T00:00:00Z' }, auth_method: 'consumer' }),
  )

  const ok = await run()
  assert.equal(ok.ok, true, JSON.stringify({ error: ok.error, log: ok.log?.slice(-4) }))
  assert.equal(ok.text, 'OK')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, '/v1/messages')
  assert.equal(calls[0].headers['x-kin-vm'], 'vm-03')
  assert.equal(calls[0].body.model, 'gemini-3.8-flash-low')

  const refused = await run({ model: 'gemini-9' })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'model_not_allowed')
  assert.equal(calls.length, 1)
})

const agyVms = [
  { id: 'vm-02', platform: 'google', family: 'agy', status: 'running' },
  { id: 'vm-03', platform: 'google', family: 'agy', status: 'running' },
]

test('a model at capacity is answered at once: no other slot, the binding kept, 503 to OpenAI callers', async (t) => {
  const unbound = []
  const stickyRouter = {
    collectPoolKeys: () => ['conv-1'],
    extractPoolKey: () => 'conv-1',
    resolve: () => ({ vmId: 'vm-02' }),
    bind() {},
    unbind: (key) => unbound.push(key),
  }
  const overloaded = {
    ok: false,
    status: 529,
    body: { type: 'error', error: { type: 'overloaded_error', code: 'overloaded_error', message: 'agy: the model has no capacity upstream right now' } },
    headers: {},
  }
  const anthropic = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    stickyRouter,
    worker: async () => overloaded,
  })
  assert.equal(anthropic.calls.length, 1)
  assert.equal(anthropic.calls[0].exec.vmId, 'vm-02')
  assert.equal(anthropic.replied.status, 529)
  assert.equal(anthropic.replied.payload.error.type, 'overloaded_error')
  assert.equal(anthropic.replied.payload.error.message, 'agy: the model has no capacity upstream right now')
  assert.deepEqual(unbound, [])
  const chat = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-3.1-pro-low', messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    worker: async () => overloaded,
  })
  assert.equal(chat.calls.length, 1)
  assert.equal(chat.replied.status, 503)
  assert.equal(chat.replied.payload.error.code, 'overloaded_error')
  assert.equal(chat.logBag.upstream_status, 529)
})

test('a worker that timed out is not run again on its slot: the conversation is not pasted twice', async (t) => {
  const ensured = []
  const timedOut = {
    ok: false,
    status: 0,
    transportError: true,
    body: { type: 'error', error: { type: 'worker_error', code: 'worker_timeout', message: 'slot worker idle timeout after 180000ms' } },
  }
  const down = { ok: false, status: 0, transportError: true, body: { type: 'error', error: { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' } } }
  const ok = { ok: true, status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, headers: {} }
  const seen = []
  const { replied } = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    ops: { ensureRustKernel: async (exec) => (ensured.push(exec.vmId), { ok: true }) },
    worker: async (opts) => {
      seen.push(opts.exec.vmId)
      // the first slot times out; the second's worker is down, then up
      if (seen.length === 1) return timedOut
      if (seen.length === 2) return down
      return ok
    },
  })
  assert.equal(seen[0] === seen[1], false, 'the timed-out slot is left, not rerun')
  assert.deepEqual(ensured, [seen[1]], 'a worker that never took the request is brought up and tried once more')
  assert.equal(seen[2], seen[1])
  assert.equal(replied.status, 200)
})

test('a model agy does not know on a slot: its list is read again and another slot answers', async (t) => {
  const refreshed = []
  const missing = {
    ok: false,
    status: 400,
    body: {
      type: 'error',
      error: { type: 'invalid_request_error', code: 'model_not_supported', message: 'Antigravity: this account has no model "gemini-9-pro"' },
    },
    headers: {},
  }
  const ok = { ok: true, status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, headers: {} }
  const seen = []
  const first = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-9-pro', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    ops: { refreshAgyModels: async (_root, vm) => (refreshed.push(vm.id), [{ id: 'gemini-3.1-pro-low' }]) },
    worker: async (opts) => (seen.push(opts.exec.vmId), seen.length === 1 ? missing : ok),
  })
  assert.equal(seen.length, 2)
  assert.notEqual(seen[0], seen[1])
  assert.deepEqual(refreshed, [seen[0]])
  assert.equal(first.replied.status, 200)

  // no slot has it: 400 with what the slots list
  refreshed.length = 0
  const none = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-9-pro', messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms.map((vm) => ({ ...vm, agent_models: [{ id: 'gemini-3.1-pro-low' }, { id: 'gemini-9-pro' }] })),
    ops: { refreshAgyModels: async (_root, vm) => (refreshed.push(vm.id), [{ id: 'gemini-3.1-pro-low' }]) },
    worker: async () => missing,
  })
  assert.equal(refreshed.length, 2)
  assert.equal(none.replied.status, 400)
  assert.equal(none.replied.payload.error.code, 'model_not_supported')
  assert.match(none.replied.payload.error.message, /this account has no model/)
})

// agy 1.5.20 holds the message back ("Eligibility check failed: … not
// currently available in your location"): the slot answers 403
// account_ineligible at once, leaves scheduling, and another slot answers.
test('a slot whose account Antigravity refused leaves scheduling; the request moves on', async (t) => {
  const marked = []
  const refused = {
    ok: false,
    status: 403,
    body: {
      type: 'error',
      error: {
        type: 'permission_error',
        code: 'account_ineligible',
        message: 'Antigravity 拒绝了该槽位的账号（Eligibility check failed: not currently available in your location）',
      },
    },
    headers: {},
  }
  const ok = { ok: true, status: 200, body: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }, headers: {} }
  const seen = []
  const { replied } = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    ops: { markUnschedulable: (_root, id, reason, detail) => marked.push([id, reason, detail.message]) },
    worker: async (opts) => (seen.push(opts.exec.vmId), seen.length === 1 ? refused : ok),
  })
  assert.equal(replied.status, 200)
  assert.equal(seen.length, 2)
  assert.deepEqual(marked, [[seen[0], 'account_ineligible', refused.body.error.message]])
  const parked = { platform: 'google', status: 'running', has_token: true, schedulable: false }
  assert.equal(agentSlotBlock({ ...parked, unschedulable: { reason: 'account_ineligible' } }), 'unschedulable')
})

test('a streamed turn that waits keeps the caller connection alive and may still move to another slot', async (t) => {
  const failed = { ok: false, status: 502, body: { type: 'error', error: { code: 'native_cli_error', message: 'boom' } }, headers: {} }
  const seen = []
  const worker = async (opts) => {
    seen.push(opts.exec.vmId)
    await new Promise((resolve) => setTimeout(resolve, 60))
    if (seen.length === 1) return failed
    opts.onCommit()
    for (const line of [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"model":"gemini-3.1-pro-low","usage":{"input_tokens":1,"output_tokens":0}}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ])
      await opts.onEvent(line)
    return { ok: true, status: 200, body: {}, usage: { input_tokens: 1, output_tokens: 1 }, headers: {} }
  }
  const routing = { failover: { stream_keepalive_ms: 10, queue_keepalive_delay_ms: 0 } }
  const ok = await runAgent(t, {
    protocol: 'anthropic.messages',
    body: { model: 'gemini-3.1-pro-low', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    routing,
    worker,
  })
  const out = ok.res.chunks.join('')
  assert.equal(seen.length, 2, 'the keepalive alone does not stop a move to another slot')
  assert.match(out, /^event: ping\n/)
  assert.match(out, /event: message_start\n/)
  assert.equal(ok.replied, null)
  assert.equal(ok.res.ended, true)

  // every slot fails after the keepalive went out: the error is an event, not a status
  seen.length = 0
  const bad = await runAgent(t, {
    protocol: 'openai.chat',
    body: { model: 'gemini-3.1-pro-low', stream: true, messages: [{ role: 'user', content: 'hi' }] },
    vms: agyVms,
    routing,
    worker: async (opts) => (seen.push(opts.exec.vmId), await new Promise((resolve) => setTimeout(resolve, 40)), failed),
  })
  const badOut = bad.res.chunks.join('')
  assert.equal(bad.replied, null)
  assert.match(badOut, /^: keepalive\n\n/)
  assert.match(badOut, /"code":"native_cli_error"/)
  assert.match(badOut, /data: \[DONE\]\n\n$/)
  assert.equal(bad.res.ended, true)
})

test('Codex and Antigravity slots are sized by their CLI, not by Claude Code', async () => {
  const { effectiveSlotCount, slotsForLimits } = await import('../../src/lib/vm/slot-capacity.mjs')
  const slot = (platform, memory, pids_limit) => ({ id: 'vm-x', platform, machine: { memory, ...(pids_limit ? { pids_limit } : {}) } })
  // a 1 GiB Codex slot with the default 256 pids holds 3 native Codex sessions
  assert.equal(effectiveSlotCount(slot('openai', '1g')), 3)
  assert.equal(effectiveSlotCount(slot('openai', '512m')), 1)
  assert.equal(slotsForLimits({ memoryMiB: 2048, pids: 448, agent: 'agy' }), 6)
  // a Claude slot of the same 1 GiB holds 2
  assert.equal(effectiveSlotCount({ id: 'vm-y', machine: { memory: '1g', pids_limit: 448 }, claude: {} }), 2)
})

// Codex / Antigravity slots line up as the Claude pool does: the slot set as
// active, the level (manual, or nearer the reset), then inside a level the
// soonest reset (Codex's 7D window, the model's agy quota group); the
// conversation's bound slot keeps its CLI.
test('agent slots: active first, then level, then the soonest reset; the bound slot stays first', async (t) => {
  const { setActiveVmResolver, setResetPriorityEnabled } = await import('../../src/lib/pool/credential-weight.mjs')
  t.after(() => {
    setActiveVmResolver(null)
    setResetPriorityEnabled(true)
  })
  const hours = (h) => new Date(Date.now() + h * 3600_000).toISOString()
  const codex = (id, reset7d, extra = {}) => ({
    id,
    platform: 'openai',
    status: 'running',
    has_token: true,
    reset_7d: reset7d,
    ...extra,
  })
  const vms = [codex('far', hours(40)), codex('none', null), codex('soon', hours(30)), codex('later', hours(35))]
  const order = (opts = {}) => orderAgentSlots(vms, { agent: 'codex', ...opts }).ids
  assert.deepEqual(order(), ['soon', 'later', 'far', 'none'])
  // a manual level outranks the reset
  vms[1].schedule_level_manual = 9
  assert.deepEqual(order(), ['none', 'soon', 'later', 'far'])
  // the active slot outranks every level
  setActiveVmResolver(() => 'far')
  assert.deepEqual(order(), ['far', 'none', 'soon', 'later'])
  assert.deepEqual(order({ boundVmId: 'later' }), ['later', 'far', 'none', 'soon'])
  setActiveVmResolver(null)
  delete vms[1].schedule_level_manual
  // 临近重置优先 off: the least busy, as before
  setResetPriorityEnabled(false)
  assert.equal(new Set(order()).size, 4)

  setResetPriorityEnabled(true)
  const agy = (id, geminiReset, claudeReset) => ({
    id,
    platform: 'google',
    status: 'running',
    has_token: true,
    agy_quota: {
      groups: [
        { name: 'Gemini models', used_percent: 10, reset_at: geminiReset },
        { name: 'Claude and GPT models', used_percent: 10, reset_at: claudeReset },
      ],
    },
  })
  const slots = [agy('g1', hours(5), hours(1)), agy('g2', hours(2), hours(4))]
  assert.deepEqual(orderAgentSlots(slots, { agent: 'agy', model: 'gemini-3.1-pro-low' }).ids, ['g2', 'g1'])
  assert.deepEqual(orderAgentSlots(slots, { agent: 'agy', model: 'agy/claude-opus-5-5' }).ids, ['g1', 'g2'])
})
