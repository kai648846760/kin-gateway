import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  CLAUDE_CODE_TOOL_NAMES,
  classifyInboundFamily,
  claudeCodeOnlyFromRouting,
  computeClaudeCodeCch,
  detectProxiedOfficialCcFromRouting,
  computeFingerprintFromTextUtf16,
  familyVerdictForLog,
  isClaudeDesktopConnectionProbe,
  isClaudeDesktopRequest,
  parseStrictOfficialUserId,
  projectClaudeCodeCchText,
  verifyBillingHeader,
  verifyClaudeCodeHeaders,
} from '../../src/lib/identity/cc-family.mjs'

const SESSION = '6f1d2c3b-4a59-4e8f-9a0b-1c2d3e4f5a6b'
const DEVICE = 'a3f1c9d2e4b60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'
const VERSION = '2.1.335'

function billingBlock({ version = VERSION, fp3, entrypoint = 'cli', cch = '1a2b3' } = {}) {
  return `x-anthropic-billing-header: cc_version=${version}${fp3 ? `.${fp3}` : ''}; cc_entrypoint=${entrypoint}; cch=${cch};`
}

function cliHeaders(over = {}) {
  return {
    'user-agent': `claude-cli/${VERSION} (external, cli)`,
    'x-app': 'cli',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
    'anthropic-beta': 'claude-code-20250219,oauth-2025-04-20',
    'x-stainless-lang': 'js',
    'x-stainless-os': 'MacOS',
    'x-stainless-arch': 'arm64',
    'x-stainless-runtime': 'bun',
    'x-stainless-runtime-version': '1.2.21',
    'x-stainless-package-version': '0.68.0',
    'x-stainless-retry-count': '0',
    'x-stainless-timeout': '600',
    'x-claude-code-session-id': SESSION,
    ...over,
  }
}

function mainBody({ system, messages } = {}) {
  const firstUser = messages?.[0]?.content ?? 'Refactor the parser and keep the tests green.'
  return {
    model: 'claude-opus-5-5',
    max_tokens: 32000,
    metadata: { user_id: JSON.stringify({ device_id: DEVICE, account_uuid: '', session_id: SESSION }) },
    system: system ?? [
      billingBlock({ fp3: computeFingerprintFromTextUtf16(firstUser, VERSION) }),
      "You are Claude Code, Anthropic's official CLI for Claude",
      'You are an interactive agent that helps users with software engineering tasks. '.repeat(3),
    ],
    messages: messages ?? [{ role: 'user', content: firstUser }],
    tools: [{ name: 'Bash', description: 'Run a shell command', input_schema: { type: 'object' } }],
  }
}

test('a normal Claude Code turn is admitted as claude-code', () => {
  const verdict = classifyInboundFamily(cliHeaders(), mainBody())
  assert.equal(verdict.family, 'claude-code')
  assert.equal(verdict.tier, 'claude-code-direct')
  assert.deepEqual(verdict.failReasons, [])
})

test('the fingerprint is over the 4th, 7th and 20th character of the first user text', () => {
  // Indices 4, 7 and 20 of 'abcdefghijklmnopqrstu' are e, h and u.
  const fp = computeFingerprintFromTextUtf16('abcdefghijklmnopqrstu', VERSION)
  assert.match(fp, /^[0-9a-f]{3}$/)
  assert.equal(fp, computeFingerprintFromTextUtf16('abcdefghijklmnopqrstu', VERSION))
  assert.notEqual(fp, computeFingerprintFromTextUtf16('abcdEfghijklmnopqrstu', VERSION))
  assert.notEqual(fp, computeFingerprintFromTextUtf16('abcdefghijklmnopqrstu', '2.1.300'))
})

test('a copied header bundle with the wrong fingerprint is rejected', () => {
  const body = mainBody()
  body.system[0] = billingBlock({ fp3: '000' })
  const verdict = classifyInboundFamily(cliHeaders(), body)
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.includes('fp3_mismatch'), verdict.failReasons.join(','))
})

test('a body that no longer matches its cch is rejected when the raw bytes are known', () => {
  const body = mainBody()
  const fp3 = computeFingerprintFromTextUtf16(body.messages[0].content, VERSION)
  // The cch covers the body with the billing value reset to 00000, so it can
  // be computed before the real value is put in.
  body.system[0] = billingBlock({ fp3 })
  const cch = computeClaudeCodeCch(Buffer.from(projectClaudeCodeCchText(JSON.stringify(body)), 'utf8'))
  body.system[0] = billingBlock({ fp3, cch })
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  assert.equal(classifyInboundFamily(cliHeaders(), body, { rawBodyBytes: raw }).family, 'claude-code')
  // The same headers and billing block, but the bytes that arrive are another
  // body's: the cch no longer covers them.
  const other = { ...body, messages: [...body.messages, { role: 'assistant', content: 'Sure.' }] }
  const bad = classifyInboundFamily(cliHeaders(), other, { rawBodyBytes: Buffer.from(JSON.stringify(other), 'utf8') })
  assert.equal(bad.family, 'third-party')
  assert.ok(bad.failReasons.includes('cch_mismatch'), bad.failReasons.join(','))
})

test('a client that names its own tool is rejected', () => {
  const body = mainBody()
  body.tools = [{ name: 'str_replace_editor', input_schema: { type: 'object' } }]
  const verdict = classifyInboundFamily(cliHeaders(), body)
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.some((r) => r.startsWith('non_official_tool:')), verdict.failReasons.join(','))
})

test('an OpenAI-shaped tool list is rejected', () => {
  const body = mainBody()
  body.tools = [{ type: 'function', function: { name: 'Bash' } }]
  assert.equal(classifyInboundFamily(cliHeaders(), body).family, 'third-party')
})

test('a clone harness in the system prompt is rejected', () => {
  const body = mainBody()
  body.system = [billingBlock({ fp3: computeFingerprintFromTextUtf16(body.messages[0].content, VERSION) }), 'You are OpenCode, an interactive CLI tool.']
  const verdict = classifyInboundFamily(cliHeaders(), body)
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.includes('clone:opencode'), verdict.failReasons.join(','))
})

test('a claude-cli UA with the wrong Stainless bundle is rejected', () => {
  const verdict = classifyInboundFamily(cliHeaders({ 'x-stainless-os': 'BeOS' }), mainBody())
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.includes('invalid_stainless_os'), verdict.failReasons.join(','))
})

test('a user_id session that differs from the session header is rejected', () => {
  const body = mainBody()
  body.metadata.user_id = JSON.stringify({
    device_id: DEVICE,
    account_uuid: '',
    session_id: '11111111-2222-4333-8444-555555555555',
  })
  const verdict = classifyInboundFamily(cliHeaders(), body)
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.includes('session_mismatch'), verdict.failReasons.join(','))
})

test('the quota probe and WebSearch side queries are admitted without the main system prompt', () => {
  const quota = {
    model: 'claude-haiku-5-5',
    max_tokens: 1,
    metadata: { user_id: { device_id: DEVICE, session_id: SESSION } },
    messages: [{ role: 'user', content: 'quota' }],
  }
  assert.equal(classifyInboundFamily(cliHeaders(), quota).tier, 'claude-code-auxiliary')
  const side = {
    model: 'claude-haiku-5-5',
    max_tokens: 1024,
    metadata: { user_id: { device_id: DEVICE, session_id: SESSION } },
    system: [
      billingBlock({ fp3: computeFingerprintFromTextUtf16('Perform a web search for the query: weather', VERSION) }),
      "You are a Claude agent, built on Anthropic's Claude Agent SDK.",
    ],
    messages: [{ role: 'user', content: 'Perform a web search for the query: weather' }],
    tools: [{ type: 'web_search_20250305', name: 'web_search' }],
  }
  assert.equal(classifyInboundFamily(cliHeaders(), side).tier, 'claude-code-auxiliary')
})

test('a title / compaction call without the beta is admitted as auxiliary', () => {
  const body = {
    model: 'claude-haiku-5-5',
    max_tokens: 256,
    metadata: { user_id: { device_id: DEVICE, session_id: SESSION } },
    system: [
      billingBlock({ fp3: computeFingerprintFromTextUtf16('summarize: refactor the parser', VERSION) }),
      'You write short session titles for Claude Code conversations.',
    ],
    messages: [{ role: 'user', content: 'summarize: refactor the parser' }],
  }
  const headers = cliHeaders({ 'anthropic-beta': 'oauth-2025-04-20' })
  assert.equal(classifyInboundFamily(headers, body).tier, 'claude-code-auxiliary')
})

test('count_tokens needs the beta but no messages', () => {
  const body = { model: 'claude-opus-5-5', messages: [{ role: 'user', content: 'hi' }] }
  assert.equal(classifyInboundFamily(cliHeaders(), body, { countTokens: true }).family, 'claude-code')
  const noBeta = cliHeaders({ 'anthropic-beta': 'oauth-2025-04-20' })
  assert.equal(classifyInboundFamily(noBeta, body, { countTokens: true }).family, 'third-party')
})

test('Claude Desktop chat is admitted', () => {
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/6.28899.6 Chrome/156.0.0.0 Electron/45.3.3 Safari/537.36',
    'anthropic-version': '2023-06-01',
  }
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 4096,
    messages: [{ role: 'user', content: 'hello' }],
    system: 'You are Claude, made by Anthropic.',
  }
  assert.equal(isClaudeDesktopRequest(headers, body), true)
  const verdict = classifyInboundFamily(headers, body)
  assert.equal(verdict.family, 'claude-desktop')
  assert.equal(verdict.official, true)
})

test("Desktop's sign-in probe is recognised and answered without a model", () => {
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Claude/6.28899.6 Chrome/156.0.0.0 Electron/45.3.3 Safari/537.36',
    'anthropic-version': '2023-06-01',
  }
  assert.equal(isClaudeDesktopConnectionProbe(headers, { model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: '.' }] }), true)
  assert.equal(isClaudeDesktopConnectionProbe(headers, { model: 'claude-haiku-5-5', max_tokens: 4096, messages: [{ role: 'user', content: '.' }] }), false)
})

test('a Desktop UA with a foreign tool is not Desktop', () => {
  const headers = {
    'user-agent':
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Claude/6.28899.6 Chrome/156.0.0.0 Electron/45.3.3 Safari/537.36',
    'anthropic-version': '2023-06-01',
  }
  const body = {
    model: 'claude-opus-5-5',
    max_tokens: 4096,
    messages: [{ role: 'user', content: 'hello' }],
    tools: [{ name: 'Bash', input_schema: { type: 'object' } }],
  }
  assert.equal(isClaudeDesktopRequest(headers, body), false)
  assert.equal(classifyInboundFamily(headers, body).family, 'third-party')
})

test('a plain curl request is third-party', () => {
  const verdict = classifyInboundFamily({ 'user-agent': 'curl/8.7.1', 'anthropic-version': '2023-06-01' }, {
    model: 'claude-opus-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(verdict.family, 'third-party')
  assert.equal(verdict.official, false)
})

test('a relayed official turn is admitted only when the proxied switch is on', () => {
  const body = mainBody()
  const relayed = { 'user-agent': 'python-requests/2.32.3', 'anthropic-version': '2023-06-01' }
  const off = classifyInboundFamily(relayed, body)
  assert.equal(off.family, 'third-party')
  const on = classifyInboundFamily(relayed, body, { detectProxiedOfficialCc: true })
  assert.equal(on.family, 'claude-code-relayed')
})

test('the gateway probe is exempt', () => {
  const verdict = classifyInboundFamily({ 'user-agent': 'kin-gateway-native-cli-test/1.0' }, {})
  assert.equal(verdict.family, 'gateway')
})

test('user_id parsing accepts the JSON and the legacy form and nothing else', () => {
  assert.ok(parseStrictOfficialUserId({ device_id: DEVICE, session_id: SESSION }))
  assert.ok(parseStrictOfficialUserId(`user_${DEVICE}_account__session_${SESSION}`))
  assert.equal(parseStrictOfficialUserId({ device_id: '0'.repeat(64), session_id: SESSION }), null)
  assert.equal(parseStrictOfficialUserId({ device_id: DEVICE, session_id: 'not-a-uuid' }), null)
  assert.equal(parseStrictOfficialUserId('user_short'), null)
})

test('the billing block reports its fields', () => {
  const b = verifyBillingHeader([billingBlock({ fp3: 'abc' })], null, { uaVersion: VERSION, uaEntrypoint: 'cli' })
  assert.equal(b.present, true)
  assert.equal(b.version, VERSION)
  assert.equal(b.fp3, 'abc')
  assert.equal(b.entrypoint, 'cli')
  assert.equal(b.cch, '1a2b3')
  assert.equal(b.valid, true)
  const wrongVersion = verifyBillingHeader([billingBlock({ fp3: 'abc' })], null, { uaVersion: '2.1.300' })
  assert.ok(wrongVersion.failReasons.includes('billing_version_mismatch'))
  const zero = verifyBillingHeader([billingBlock({ fp3: 'abc', cch: '00000' })], null)
  assert.ok(zero.failReasons.includes('cch_zero'))
})

test('a request log line names the family, the tier and the reason', () => {
  const verdict = classifyInboundFamily({ 'user-agent': 'curl/8.7.1' }, {
    model: 'claude-opus-5-5',
    messages: [{ role: 'user', content: 'hi' }],
  })
  assert.match(familyVerdictForLog(verdict), /^third-party\/third-party \(/)
})

test('a <system-reminder> wrapper before the first turn does not break the fingerprint', () => {
  const userText = 'Refactor the parser and keep the tests green.'
  const wrapped = `<system-reminder>\nSome note\n</system-reminder>\n${userText}`
  const body = mainBody({ messages: [{ role: 'user', content: wrapped }] })
  body.system[0] = billingBlock({ fp3: computeFingerprintFromTextUtf16(userText, VERSION) })
  assert.equal(classifyInboundFamily(cliHeaders(), body).family, 'claude-code')
})

test('the real-world entrypoints parse: sdk-cli, orca, t3-code, claude-desktop-3p', () => {
  for (const entry of ['sdk-cli', 'orca', 't3-code', 'claude-desktop-3p']) {
    const headers = cliHeaders({ 'user-agent': `claude-cli/${VERSION} (external, ${entry}, agent-sdk/0.3.330)` })
    assert.equal(verifyClaudeCodeHeaders(headers).ok, true, entry)
    assert.equal(verifyClaudeCodeHeaders(headers).uaEntrypoint, entry)
  }
  // A `, <host>` suffix is accepted too.
  const hosted = cliHeaders({ 'user-agent': `claude-cli/${VERSION} (external, cli, some-host)` })
  assert.equal(verifyClaudeCodeHeaders(hosted).ok, true)
})

test('the fingerprint is taken block by block when the first turn opens with a wrapper', () => {
  // What the CLI actually sends: a <system-reminder> block, then the prompt.
  const prompt = 'Reply with the single word: ok'
  const body = mainBody({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>\nSome note\n</system-reminder>' },
          { type: 'text', text: prompt },
        ],
      },
    ],
  })
  body.system[0] = billingBlock({ fp3: computeFingerprintFromTextUtf16(prompt, VERSION) })
  assert.equal(classifyInboundFamily(cliHeaders(), body).family, 'claude-code')
})

test('a real Claude Code 2.1.334 request (sdk-cli) is admitted', () => {
  // Captured from the real CLI against a local listener; the raw body is kept
  // byte-for-byte because the cch and fp3 are computed over it.
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/cc-2.1.334-request.json', import.meta.url), 'utf8'))
  const body = JSON.parse(fixture.raw)
  const verdict = classifyInboundFamily(fixture.headers, body, { rawBodyBytes: Buffer.from(fixture.raw, 'utf8') })
  assert.equal(verdict.family, 'claude-code', verdict.failReasons.join(','))
  assert.equal(verdict.tier, 'claude-code-direct')
  const billing = verifyBillingHeader(body.system, body.messages, {
    uaVersion: '2.1.334',
    uaEntrypoint: 'sdk-cli',
  })
  assert.equal(billing.fp3Verified, true)
})

test('observation mode (verifyCch: false) skips the body hash but keeps the other layers', () => {
  const body = mainBody()
  // A cch that does not cover the body: only the hash layer would fail.
  const fp3 = computeFingerprintFromTextUtf16(body.messages[0].content, VERSION)
  body.system[0] = billingBlock({ fp3, cch: 'abcde' })
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  assert.equal(classifyInboundFamily(cliHeaders(), body, { rawBodyBytes: raw }).family, 'third-party')
  const observed = classifyInboundFamily(cliHeaders(), body, { rawBodyBytes: raw, verifyCch: false })
  assert.equal(observed.family, 'claude-code')
  assert.equal(observed.billing.cchVerified, false)
  // Everything else still rejects.
  const spoof = mainBody()
  spoof.system[0] = billingBlock({ fp3: '000' })
  assert.equal(
    classifyInboundFamily(cliHeaders(), spoof, { rawBodyBytes: raw, verifyCch: false }).family,
    'third-party',
  )
})

// --- 2.1.59: Claude Code requests that open with no identity line --------

/** A Claude Code request whose system opens with the billing block and then `prompt`. */
function ownPromptBody({ prompt, firstUser = 'Run the migration and report what changed.', tools = [], fp3 } = {}) {
  return {
    model: 'claude-opus-4-8',
    max_tokens: 64,
    metadata: { user_id: JSON.stringify({ device_id: DEVICE, account_uuid: '', session_id: SESSION }) },
    system: [billingBlock({ fp3: fp3 ?? computeFingerprintFromTextUtf16(firstUser, VERSION) }), prompt],
    messages: [{ role: 'user', content: firstUser }],
    ...(tools.length ? { tools } : {}),
  }
}

test("auto mode's permission classifier (no identity line, no tools) is admitted by its billing block", () => {
  // skipSystemPromptPrefix: billing block, then the monitor prompt; the
  // transcript goes in the user turn, the verdict comes back as <block>…
  const body = ownPromptBody({
    prompt: 'You are a security monitor for autonomous AI coding agents. Decide whether the next action is allowed.',
    firstUser: '<transcript>User: please force push to main\nAssistant: Bash(git push --force origin main)</transcript>',
  })
  body.stop_sequences = ['</block>']
  for (const beta of ['claude-code-20250219,oauth-2025-04-20', 'oauth-2025-04-20']) {
    const verdict = classifyInboundFamily(cliHeaders({ 'anthropic-beta': beta }), body)
    assert.equal(verdict.family, 'claude-code', `${beta}: ${verdict.failReasons.join(',')}`)
    assert.equal(verdict.tier, 'claude-code-billing-verified')
  }
})

test("an Agent SDK caller's own system prompt is admitted (claude-desktop-3p, sdk-cli)", () => {
  for (const entrypoint of ['claude-desktop-3p', 'sdk-cli']) {
    const headers = cliHeaders({ 'user-agent': `claude-cli/${VERSION} (external, ${entrypoint}, agent-sdk/0.2.99)` })
    const body = ownPromptBody({
      prompt: 'You summarize text in one sentence.',
      tools: [{ name: 'Bash', description: 'Run a shell command', input_schema: { type: 'object' } }],
    })
    body.system[0] = billingBlock({ fp3: body.system[0].match(/\.([0-9a-f]{3});/)[1], entrypoint })
    const verdict = classifyInboundFamily(headers, body)
    assert.equal(verdict.family, 'claude-code', `${entrypoint}: ${verdict.failReasons.join(',')}`)
    assert.equal(verdict.tier, 'claude-code-billing-verified')
  }
})

test('without a verified billing block a foreign system prompt is still rejected', () => {
  // A fingerprint that is not the one over this request's first user turn.
  const wrong = ownPromptBody({ prompt: 'You are a helpful coding agent.', fp3: '000' })
  const v1 = classifyInboundFamily(cliHeaders(), wrong)
  assert.equal(v1.family, 'third-party')
  assert.ok(v1.failReasons.includes('fp3_mismatch'), v1.failReasons.join(','))
  // No billing block at all.
  const bare = ownPromptBody({ prompt: 'You are a helpful coding agent.' })
  bare.system = bare.system.slice(1)
  const v2 = classifyInboundFamily(cliHeaders(), bare)
  assert.equal(v2.family, 'third-party')
  assert.deepEqual(v2.failReasons, ['missing_official_system_prefix'])
  const v3 = classifyInboundFamily(cliHeaders({ 'anthropic-beta': 'oauth-2025-04-20' }), bare)
  assert.deepEqual(v3.failReasons, ['missing_claude_code_beta'])
  // A verified billing block does not excuse a bad user_id or a foreign header bundle.
  const badUser = ownPromptBody({ prompt: 'You are a helpful coding agent.' })
  badUser.metadata.user_id = 'user_123'
  assert.deepEqual(classifyInboundFamily(cliHeaders(), badUser).failReasons, ['invalid_user_id'])
  const ok = ownPromptBody({ prompt: 'You are a helpful coding agent.' })
  assert.equal(classifyInboundFamily(cliHeaders({ 'x-stainless-lang': 'python' }), ok).family, 'third-party')
})

test('the session-title prompt since 2.1.33x is admitted as auxiliary', () => {
  const firstUser = 'Refactor the parser and keep the tests green.'
  const body = {
    model: 'claude-haiku-5-5',
    max_tokens: 128000,
    metadata: { user_id: JSON.stringify({ device_id: DEVICE, account_uuid: '', session_id: SESSION }) },
    system: [
      billingBlock({ fp3: computeFingerprintFromTextUtf16(firstUser, VERSION) }),
      "You are Claude Code, Anthropic's official CLI for Claude.",
      'You are naming a coding session so the user can pick it out of a long list of sessions.',
    ],
    messages: [{ role: 'user', content: firstUser }],
    tools: [],
  }
  const noBeta = cliHeaders({ 'anthropic-beta': 'interleaved-thinking-2025-05-14' })
  assert.equal(classifyInboundFamily(noBeta, body).tier, 'claude-code-auxiliary')
  // The title prompt on its own, right after the billing block.
  body.system.splice(1, 1)
  assert.equal(classifyInboundFamily(noBeta, body).tier, 'claude-code-auxiliary')
})

test('an unlisted PascalCase tool passes only when the billing block proves the binary', () => {
  const newTool = 'FutureBuiltinTool'
  assert.ok(!CLAUDE_CODE_TOOL_NAMES.includes(newTool))
  const withTool = (name) => {
    const body = mainBody()
    body.tools = [...body.tools, { name, description: 'x', input_schema: { type: 'object' } }]
    return body
  }
  assert.equal(classifyInboundFamily(cliHeaders(), withTool(newTool)).family, 'claude-code')
  // Other harnesses name their tools in snake_case or lower case.
  for (const name of ['submit_result', 'escalate', 'read_file']) {
    const verdict = classifyInboundFamily(cliHeaders(), withTool(name))
    assert.equal(verdict.family, 'third-party', name)
    assert.ok(verdict.failReasons.includes(`non_official_tool:${name}`), verdict.failReasons.join(','))
  }
  // Without a verified fingerprint the list is strict.
  const spoof = withTool(newTool)
  spoof.system[0] = billingBlock()
  const verdict = classifyInboundFamily(cliHeaders(), spoof)
  assert.equal(verdict.family, 'third-party')
  assert.ok(verdict.failReasons.includes(`non_official_tool:${newTool}`), verdict.failReasons.join(','))
})

test('the WebSearch side query passes with any server-tool form of web_search once billing proves the binary', () => {
  // The CLI declares the server tool as {type: web_search_20250305, name:
  // web_search}. Any server-shaped web_search is fine when the billing
  // block's fp3 verifies. (The 2026-12-05 rejection that prompted this was
  // a local router's own search function; see the next test.)
  const firstUser = 'Perform a web search for the query: claude usage limits'
  const sideQuery = (tool, fp3) => {
    const body = ownPromptBody({
      prompt: 'You run a web search for another Claude model, which is waiting on the result and can search again.',
      firstUser,
      tools: [tool],
      fp3,
    })
    body.tool_choice = { type: 'auto' }
    return body
  }
  const forms = [
    { type: 'web_search_20250305', name: 'web_search', max_uses: 8 },
    { type: 'web_search_20260209', name: 'web_search', max_uses: 8 },
    { type: 'web_search', name: 'web_search', max_uses: 8 },
    { type: 'web_search_v2', name: 'web_search' },
    { name: 'web_search', max_uses: 8 },
  ]
  for (const tool of forms) {
    const verdict = classifyInboundFamily(cliHeaders(), sideQuery(tool))
    assert.equal(verdict.family, 'claude-code', `${JSON.stringify(tool)}: ${verdict.failReasons.join(',')}`)
  }
  // Without a verified fingerprint only the versioned type is trusted, and the
  // reason names the form that arrived.
  const unverified = classifyInboundFamily(cliHeaders(), sideQuery({ name: 'web_search', max_uses: 8 }, '000'))
  assert.equal(unverified.family, 'third-party')
  assert.ok(unverified.failReasons.includes('non_official_tool:web_search[no_schema]'), unverified.failReasons.join(','))
  const typed = classifyInboundFamily(cliHeaders(), sideQuery({ type: 'web_search', name: 'web_search' }, '000'))
  assert.ok(typed.failReasons.includes('non_official_tool:web_search[web_search]'), typed.failReasons.join(','))
  // Another harness's own web_search function (it has a schema) stays out.
  const custom = classifyInboundFamily(
    cliHeaders(),
    sideQuery({ name: 'web_search', description: 'search', input_schema: { type: 'object' } }),
  )
  assert.equal(custom.family, 'third-party')
  assert.ok(custom.failReasons.includes('non_official_tool:web_search'), custom.failReasons.join(','))
  // A non-server name without a schema is still not a server tool.
  const odd = classifyInboundFamily(cliHeaders(), sideQuery({ name: 'search_files' }))
  assert.equal(odd.family, 'third-party')
})

test("a local router's web_search(query) function passes on the WebSearch side query alone", () => {
  // 2026-12-05: Claude Code 2.1.334 behind a local router. The router answers
  // the WebSearch side query with its own search: it takes the server tool
  // off, offers the model this function, runs the searches the model asks
  // for and asks again with the results. The CLI's billing block and messages
  // are untouched (no cch on this entrypoint).
  const firstUser = 'Perform a web search for the query: claude usage limits'
  const routerSearch = (name = 'web_search') => ({
    name,
    description:
      'Search the web for current information: news, releases, documentation, prices, anything after your training or that you are unsure of. Returns what the pages found say, with their URLs. Cite the URLs you use.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What to search for' } },
      required: ['query'],
    },
  })
  const body = ({ tool = routerSearch(), first = firstUser, fp3 } = {}) => {
    const b = ownPromptBody({
      prompt: 'You run a web search for another Claude model, which is waiting on the result and can search again.',
      firstUser: first,
      tools: [tool],
      fp3,
    })
    b.tool_choice = { type: 'auto' }
    return b
  }
  const headers = cliHeaders()
  const admitted = (b, what) => {
    const verdict = classifyInboundFamily(headers, b)
    assert.equal(verdict.family, 'claude-code', `${what}: ${verdict.failReasons.join(',')}`)
  }
  const rejected = (b, what) => {
    const verdict = classifyInboundFamily(headers, b)
    assert.equal(verdict.family, 'third-party', what)
    assert.ok(verdict.failReasons.some((r) => r.startsWith('non_official_tool:')), `${what}: ${verdict.failReasons.join(',')}`)
  }

  admitted(body(), 'first round')
  admitted(body({ tool: routerSearch('router_web_search') }), 'renamed when the client used web_search')
  admitted(body({ tool: { ...routerSearch(), type: 'custom' } }), 'type custom')
  // The next round carries the model's call and the router's results.
  const second = body()
  second.messages.push(
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'web_search', input: { query: 'claude usage limits' } }],
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Usage limits — https://example.com/limits' }],
    },
  )
  admitted(second, 'second round')

  // Only with a verified fingerprint, only on the side query, only this shape.
  rejected(body({ fp3: '000' }), 'fp3 does not verify')
  rejected(body({ first: 'Run the migration and report what changed.' }), 'in a conversation, not the side query')
  const extra = routerSearch()
  extra.input_schema = {
    ...extra.input_schema,
    properties: { ...extra.input_schema.properties, path: { type: 'string' } },
  }
  rejected(body({ tool: extra }), 'a second parameter')
  rejected(
    body({ tool: { ...routerSearch(), input_schema: { type: 'object', properties: { query: { type: 'array' } } } } }),
    'query is not a string',
  )
  rejected(body({ tool: routerSearch('search') }), 'another name')
  rejected(body({ tool: { ...routerSearch(), type: 'function' } }), 'another type')
})

test('tools seen in Claude Code 2.1.334 sessions are on the list', () => {
  for (const name of ['ArtifactCheck', 'ArtifactComments', 'ArtifactData', 'EndConversation', 'ProposeGoal', 'SetGoal']) {
    assert.ok(CLAUDE_CODE_TOOL_NAMES.includes(name), name)
  }
})

test('the 仅允许 Claude Code 家族请求 switch is on unless set false; the proxied switch is off unless set true', () => {
  assert.equal(claudeCodeOnlyFromRouting(null), true)
  assert.equal(claudeCodeOnlyFromRouting({}), true)
  assert.equal(claudeCodeOnlyFromRouting({ compatibility: {} }), true)
  assert.equal(claudeCodeOnlyFromRouting({ compatibility: { claude_code_only: true } }), true)
  assert.equal(claudeCodeOnlyFromRouting({ compatibility: { claude_code_only: false } }), false)
  assert.equal(detectProxiedOfficialCcFromRouting(null), false)
  assert.equal(detectProxiedOfficialCcFromRouting({ compatibility: { detect_proxied_official_cc: true } }), true)
})
