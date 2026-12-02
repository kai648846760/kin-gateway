import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHandleProtocol } from '../../src/lib/protocol/handle-protocol.mjs'

// A pinned slot (x-kin-vm) is a diagnostic shortcut to that slot, not a way
// around its model whitelist: the request must stop with a clear 400 before
// anything is scheduled.
function harness({ vms, model }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-pin-allow-'))
  fs.mkdirSync(path.join(root, 'vms'))
  for (const vm of vms) {
    fs.writeFileSync(path.join(root, 'vms', `${vm.id}.json`), JSON.stringify(vm))
  }
  const seen = { acquire: 0, picks: [], runner: 0 }
  const handler = createHandleProtocol({
    json(res, status, payload) {
      res.statusCode = status
      res.body = payload
      return payload
    },
    writeSSEHeaders() {},
    readBody: async () => ({ model, max_tokens: 16, messages: [{ role: 'user', content: 'hello' }] }),
    requireAuth: () => true,
    cfg: {
      rewrite: { enabled: false },
      intercept: { rules: [] },
      distill: { enabled: false },
      limits: { max_body_bytes: 1 << 20, upstream_timeout_ms: 2000 },
      paths: { data: os.tmpdir(), project: root },
    },
    requestLog: { start: () => ({ request_id: 'req-pin-allow' }), finish() {} },
    stickyRouter: {},
    accountQuota: {},
    apiKeyStore: {
      users: { getById: () => ({ role: 'admin' }) },
      acquire() {
        seen.acquire += 1
        return { ok: false, status: 429, code: 'api_key_concurrency_limit', message: 'stop' }
      },
      release() {},
    },
    apiScheduler: {
      pick(id) {
        seen.picks.push(id)
        return { ok: false, code: 'model_not_found', message: 'stop' }
      },
    },
    apiEndpointStore: {},
    stats: { errors: 0, requests: 0, by_route: {}, passthrough: 0, rewrite: 0, convert: 0 },
    routingConfig: {},
    groupsRepo: { rateMultiplier: () => 1 },
    failoverRunner: {
      run() {
        seen.runner += 1
        throw new Error('runner reached')
      },
    },
  })
  return { handler, seen, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

function pinnedReq(vmId) {
  return {
    method: 'POST',
    headers: { authorization: 'Bearer sk-vm-test', 'user-agent': 'test-client', 'x-kin-vm': vmId },
    apiKeyKind: 'master',
    once() {},
    off() {},
  }
}

function fakeRes() {
  return { statusCode: 0, body: null, headersSent: false, on() {}, once() {}, off() {}, write() {}, end() {} }
}

const slot = (allowed) => ({
  id: 'vm-pin',
  name: 'vm-pin',
  platform: 'anthropic',
  family: 'claude',
  schedulable: true,
  status: 'running',
  has_token: true,
  policy: allowed ? { allowed_models: allowed } : {},
})

const run = async ({ vms, model }) => {
  const h = harness({ vms, model })
  const res = fakeRes()
  try {
    await h.handler.handleProtocol(pinnedReq('vm-pin'), res, 'anthropic.messages', '/v1/messages')
  } catch {
    // the stub runner throwing past the handler is still proof it was reached
  } finally {
    h.cleanup()
  }
  return { res, seen: h.seen }
}

test('a pinned request cannot reach a model outside the slot whitelist', async () => {
  const { res, seen } = await run({ vms: [slot(['claude-sonnet-5'])], model: 'claude-sonnet-5-5' })
  assert.equal(res.statusCode, 400)
  assert.equal(res.body.error.type, 'invalid_request_error')
  assert.equal(res.body.error.code, 'model_not_allowed')
  assert.match(res.body.error.message, /vm-pin/)
  assert.equal(seen.acquire, 0)
  assert.deepEqual(seen.picks, [])
  assert.equal(seen.runner, 0)
})

test('a pinned request inside the slot whitelist still reaches scheduling', async () => {
  const { res, seen } = await run({ vms: [slot(['claude-sonnet-5'])], model: 'claude-sonnet-5' })
  assert.notEqual(res.body?.error?.code, 'model_not_allowed')
  assert.equal(seen.runner, 1)
  assert.equal(seen.acquire, 0)
})

test('a slot without a whitelist keeps serving every model it supports', async () => {
  const { res, seen } = await run({ vms: [slot(null)], model: 'claude-sonnet-5-5' })
  assert.notEqual(res.body?.error?.code, 'model_not_allowed')
  assert.equal(seen.runner, 1)
})
