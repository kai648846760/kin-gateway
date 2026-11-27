import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  callGoWorker,
  finalizeWorkerPayload,
  streamGoWorker,
  workerHealth,
} from '../../src/lib/transport/go-worker-client.mjs'

const unixTest = process.platform === 'win32' ? test.skip : test

async function fixture(handler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-native-worker-'))
  const runDir = path.join(root, 'run')
  fs.mkdirSync(runDir, { recursive: true })
  fs.writeFileSync(path.join(runDir, 'internal.token'), 'native-test\n', { mode: 0o600 })
  const socket = path.join(runDir, 'worker.sock')
  const server = http.createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  return {
    exec: {
      vmId: 'vm-native',
      homeDir: path.join(root, 'cli-home'),
      vm: { runtime: { worker_socket: socket, worker_run_dir: runDir, worker_token_file: path.join(runDir, 'internal.token') } },
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
      fs.rmSync(root, { recursive: true, force: true })
    },
  }
}

test('native payload contains protocol data only, never synthetic Claude identity', () => {
  const payload = finalizeWorkerPayload({
    body: {
      model: 'claude-sonnet-4-6',
      system: [{ type: 'text', text: 'caller instruction' }],
      messages: [{ role: 'user', content: 'hello' }],
    },
  })
  assert.equal(payload.headers.accept, 'application/json')
  assert.equal(Object.hasOwn(payload.headers, 'authorization'), false)
  assert.equal(Object.hasOwn(payload.headers, 'x-api-key'), false)
  assert.deepEqual(payload.body.system, [{ type: 'text', text: 'caller instruction' }])
  assert.equal(JSON.stringify(payload.body).includes('x-anthropic-billing-header'), false)
  assert.equal(JSON.stringify(payload.body).includes('You are Claude Code'), false)
})

unixTest('callGoWorker authenticates the private socket and returns native CLI JSON', async (t) => {
  const fx = await fixture(async (req, res) => {
    assert.equal(req.headers['x-kin-internal-token'], 'native-test')
    assert.equal(req.url, '/internal/v1/messages')
    let body = ''
    for await (const chunk of req) body += chunk
    const envelope = JSON.parse(body)
    assert.equal(envelope.body.model, 'claude-sonnet-4-6')
    assert.equal(envelope.stream, false)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'msg_native',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: 'native ok' }],
      usage: { input_tokens: 1, output_tokens: 2 },
    }))
  })
  t.after(() => fx.close())
  const result = await callGoWorker({
    exec: fx.exec,
    body: { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hello' }] },
  })
  assert.equal(result.ok, true)
  assert.equal(result.body.content[0].text, 'native ok')
})

unixTest('streamGoWorker forwards native SSE events without rewriting identity', async (t) => {
  const fx = await fixture((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_native","role":"assistant","content":[]}}\n\n')
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n')
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n')
  })
  t.after(() => fx.close())
  const lines = []
  const result = await streamGoWorker({
    exec: fx.exec,
    body: { model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hello' }] },
    onEvent: (line) => lines.push(line),
  })
  assert.equal(result.ok, true)
  assert.ok(lines.some((line) => line.includes('message_stop')))
})

unixTest('workerHealth exposes native CLI driver readiness', async (t) => {
  const fx = await fixture((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, ready: true, engine: 'native-claude-cli', dataplane: 'native-cli' }))
  })
  t.after(() => fx.close())
  const health = await workerHealth(fx.exec)
  assert.equal(health.ok, true)
  assert.equal(health.engine, 'native-claude-cli')
})
