import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FailoverRunner } from '../../src/lib/pool/failover-runner.mjs'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'
import {
  THIRD_PARTY_SESSION_REASON,
  matchRefusalSession,
  refusalGuardError,
  thirdPartyClientHop,
} from '../../src/lib/core/refusal-guard.mjs'

const SESSION = '6f1d2c3b-4a59-4e8f-9b0a-1c2d3e4f5a6b'
const OTHER = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
const THIRD_PARTY =
  'API Error: 400 Third-party apps now draw from extra usage, not plan limits. Ask your workspace admin to add more and keep going.'

function failed(message, status = 400) {
  return {
    ok: false,
    status,
    body: { type: 'error', error: { type: 'invalid_request_error', code: 'upstream_invalid_request', message } },
  }
}

test('only a failed hop carrying the third-party sentence counts', () => {
  assert.equal(thirdPartyClientHop(failed(THIRD_PARTY)), true)
  assert.equal(
    thirdPartyClientHop(failed('Third-party apps now draw from your extra usage, not your plan limits.')),
    true,
  )
  assert.equal(thirdPartyClientHop({ ok: false, status: 400, body: THIRD_PARTY }), true)
  assert.equal(thirdPartyClientHop({ ok: false, status: 400, upstreamError: { message: THIRD_PARTY } }), true)
  // A completed answer that quotes the sentence, a transport failure, or no upstream call: no.
  assert.equal(thirdPartyClientHop({ ok: true, status: 200, body: THIRD_PARTY }), false)
  assert.equal(thirdPartyClientHop({ ...failed(THIRD_PARTY), status: 200 }), false)
  assert.equal(thirdPartyClientHop({ ...failed(THIRD_PARTY), transportError: true }), false)
  assert.equal(thirdPartyClientHop({ ...failed(THIRD_PARTY), upstreamExecutions: 0 }), false)
  // A content refusal is a different record.
  assert.equal(
    thirdPartyClientHop(failed('API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy')),
    false,
  )
  assert.equal(thirdPartyClientHop(failed('prompt is too long')), false)
  assert.equal(thirdPartyClientHop(null), false)
})

test('a third-party session block answers with its own message', () => {
  const sessions = { get: (id) => (id === SESSION ? { session_id: SESSION, reason: THIRD_PARTY_SESSION_REASON } : null) }
  const match = matchRefusalSession({ inbound: {}, headers: { 'x-claude-code-session-id': SESSION }, sessions })
  const error = refusalGuardError('req-2', match)
  assert.equal(error.status, 400)
  assert.match(error.body.error.message, /第三方客户端/)
  assert.doesNotMatch(error.body.error.message, /refusal guard/)
  assert.equal(error.body.error.details.ban_reason, THIRD_PARTY_SESSION_REASON)
  assert.equal(error.body.error.details.retryable, false)
  const refused = refusalGuardError('req-3', {
    kind: 'session',
    sessionId: SESSION,
    row: { session_id: SESSION, reason: 'upstream_refusal' },
  })
  assert.match(refused.body.error.message, /被上游拒答/)
})

function memorySessions() {
  const rows = new Map()
  return {
    rows,
    get: (id) => rows.get(id) || null,
    block({ sessionId, requestId, reason }) {
      if (!rows.has(sessionId))
        rows.set(sessionId, { session_id: sessionId, source_request_id: requestId, reason, hit_count: 0 })
      return rows.get(sessionId)
    },
    hit(id) {
      const row = rows.get(id)
      if (row) row.hit_count++
      return row
    },
  }
}

function harness(t, { answer, settings = {} }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'third-party-session-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  // Plain test requests, not Claude Code: the family gate is on by default.
  const routing = { compatibility: { persona_preset: 'official_full', claude_code_only: false } }
  const routingFile = path.join(root, 'routing.json')
  fs.writeFileSync(routingFile, JSON.stringify(routing))
  const vm = { id: 'fixture-slot', official_cc_inference: 'cli-hop', claude: { account_tier: 'max' } }
  const runner = new FailoverRunner({
    scheduler: {
      async selectAndReserve() {
        return { ok: true, vmId: vm.id, accountId: vm.id, vm, exec: { vmId: vm.id, vm, homeDir: root }, release() {} }
      },
      markSuccess() {},
      markCooldown() {},
      releaseAccountSessions() {},
    },
    config: { max_same_account_retries: 0, total_retry_deadline_ms: 100 },
  })
  const attempts = []
  const logs = []
  const sessions = memorySessions()
  let n = 0
  const handler = createHandleProtocol({
    json(res, status, body) {
      res.statusCode = status
      res.body = body
    },
    writeSSEHeaders() {},
    readBody: async (req) => req.body,
    requireAuth: () => true,
    settings: { get: (key, fallback) => (Object.hasOwn(settings, key) ? settings[key] : fallback) },
    refusalSessions: sessions,
    refusalGuards: { get: () => null, remember() {}, hit() {}, findSimilar: () => null },
    refusalDevices: { findBan: () => null, recordViolation() {}, hit() {} },
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1024 * 1024, upstream_timeout_ms: 2000 },
      paths: { data: root, project: root },
    },
    requestLog: { start: () => ({ request_id: `third-party-${++n}` }), finish: (_ctx, row) => logs.push(row) },
    stickyRouter: { extractPoolKey: () => null, collectPoolKeys: () => [] },
    accountQuota: { ingestHeaders() {} },
    apiKeyStore: { acquire: () => ({ ok: true }), release() {}, recordUsage() {} },
    apiScheduler: {},
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfigPath: routingFile,
    routingConfig: routing,
    groupsRepo: { rateMultiplier: () => 1 },
    failoverRunner: {
      run(opts) {
        return runner.run({
          ...opts,
          callAttempt({ body }) {
            attempts.push(body)
            return answer(body)
          },
        })
      },
    },
  })
  async function send(session, headers = {}) {
    const req = Object.assign(new EventEmitter(), {
      method: 'POST',
      url: '/v1/messages',
      headers: { 'user-agent': 'test-client', 'x-claude-code-session-id': session, ...headers },
      body: { model: 'claude-opus-5-5', max_tokens: 32, messages: [{ role: 'user', content: 'Reply OK.' }] },
      apiKeyKind: 'master',
    })
    const res = Object.assign(new EventEmitter(), { statusCode: 200, headersSent: false, write() {}, end() {} })
    await handler.handleProtocol(req, res, 'anthropic.messages', req.url)
    return res
  }
  return { send, attempts, logs, sessions }
}

const ok = (body) => ({
  ok: true,
  status: 200,
  terminalState: 'verified',
  body: {
    id: 'fixture-response',
    type: 'message',
    role: 'assistant',
    model: body.model,
    content: [{ type: 'text', text: 'OK' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 10, output_tokens: 1 },
  },
})

test('a third-party 400 blocks the session; its later turns and sub-agents never hop again', async (t) => {
  let thirdParty = true
  const h = harness(t, { answer: (body) => (thirdParty ? failed(THIRD_PARTY) : ok(body)) })

  const first = await h.send(SESSION)
  assert.equal(first.statusCode, 400, JSON.stringify(first.body))
  assert.equal(first.body.error.code, 'third_party_client')
  assert.match(first.body.error.message, /此会话已封禁/)
  assert.equal(h.attempts.length, 1)
  assert.equal(h.sessions.get(SESSION)?.reason, THIRD_PARTY_SESSION_REASON)

  thirdParty = false
  const again = await h.send(SESSION)
  assert.equal(again.statusCode, 400, JSON.stringify(again.body))
  assert.equal(again.body.error.code, 'refusal_guard')
  assert.match(again.body.error.message, /第三方客户端/)
  const sub = await h.send(SESSION, { 'x-claude-code-agent-id': 'agent-1' })
  assert.equal(sub.statusCode, 400)
  assert.equal(h.attempts.length, 1, 'blocked turns never reach a slot')
  assert.equal(h.sessions.get(SESSION).hit_count, 2)

  const other = await h.send(OTHER)
  assert.equal(other.statusCode, 200, JSON.stringify(other.body))
  assert.equal(h.attempts.length, 2)
})

test('with the session block switched off the third-party 400 only fails that request', async (t) => {
  const h = harness(t, {
    answer: () => failed(THIRD_PARTY),
    settings: { refusal_session_block_enabled: false },
  })
  const first = await h.send(SESSION)
  assert.equal(first.statusCode, 400)
  assert.equal(first.body.error.code, 'third_party_client')
  assert.doesNotMatch(first.body.error.message, /此会话已封禁/)
  assert.equal(h.sessions.rows.size, 0)
  await h.send(SESSION)
  assert.equal(h.attempts.length, 2)
})
