import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { callGoWorker, streamGoWorker } from '../../src/lib/transport/go-worker-client.mjs'

// A slot worker that answers on a Unix socket, as the real one does: the
// reply carries the slot CLI's own calls (X-Kin-Cli-Calls) as a header of
// a JSON reply or a trailer of a stream.
async function fixture(t, handler) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kin-cli-calls-'))
  const socket = path.join(root, 'worker.sock')
  const token = path.join(root, 'internal.token')
  fs.writeFileSync(token, 'cli-calls-token\n')
  const server = http.createServer((req, res) => handler(req, res))
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(socket, resolve)
  })
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    fs.rmSync(root, { recursive: true, force: true })
  })
  return {
    vmId: 'calls-slot',
    vm: {
      runtime: {
        worker_socket: socket,
        kernel_socket: socket,
        codex_kernel_socket: socket,
        worker_token_file: token,
        worker_run_dir: root,
      },
    },
  }
}

const CALLS = [
  { class: 'summary-extraction', path: '/v1/messages', usage: { input_tokens: 1200, output_tokens: 30 } },
  { class: 'main', path: '/v1/messages/cache_touch', usage: { input_tokens: 2, cache_read_input_tokens: 900000 } },
]

const body = { model: 'claude-test', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }

test('a JSON reply hands the CLI calls over as a header', async (t) => {
  const exec = await fixture(t, (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('X-Kin-Cli-Calls', JSON.stringify(CALLS))
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }] }))
  })
  const seen = []
  const result = await callGoWorker({ exec, body, onCliCalls: (calls) => seen.push(calls) })
  assert.equal(result.ok, true)
  assert.deepEqual(seen, [CALLS])
})

test('an error reply keeps the CLI calls it carries', async (t) => {
  const exec = await fixture(t, (req, res) => {
    res.statusCode = 500
    res.setHeader('content-type', 'application/json')
    res.setHeader('X-Kin-Cli-Calls', JSON.stringify(CALLS))
    res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'upstream broke' } }))
  })
  const seen = []
  await callGoWorker({ exec, body, onCliCalls: (calls) => seen.push(calls) })
  assert.deepEqual(seen, [CALLS], 'a failed turn still reports what it spent')
})

test('a stream hands them over from its trailer', async (t) => {
  const exec = await fixture(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', Trailer: 'X-Kin-Cli-Calls' })
    for (const event of [
      {
        type: 'message_start',
        message: { id: 'm', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5 } },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]) {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    }
    res.addTrailers({ 'X-Kin-Cli-Calls': JSON.stringify(CALLS) })
    res.end()
  })
  const seen = []
  const result = await streamGoWorker({ exec, body, onCliCalls: (calls) => seen.push(calls), onEvent: async () => {} })
  assert.equal(result.ok, true)
  assert.deepEqual(seen, [CALLS])
})

test('a reply with no calls hands nothing over', async (t) => {
  const exec = await fixture(t, (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }))
  })
  const seen = []
  await callGoWorker({ exec, body, onCliCalls: (calls) => seen.push(calls) })
  assert.deepEqual(seen, [])
})

test('a malformed calls header is ignored, not fatal', async (t) => {
  const exec = await fixture(t, (req, res) => {
    res.setHeader('content-type', 'application/json')
    res.setHeader('X-Kin-Cli-Calls', '{not json')
    res.end(JSON.stringify({ type: 'message', role: 'assistant', content: [] }))
  })
  const seen = []
  const result = await callGoWorker({ exec, body, onCliCalls: (calls) => seen.push(calls) })
  assert.equal(result.ok, true)
  assert.deepEqual(seen, [])
})
