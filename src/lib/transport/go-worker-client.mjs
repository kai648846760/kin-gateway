import http from 'node:http'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { prepareCliNodeRequest } from '../protocol/kernel-request.mjs'
import { extractCallerCwd, validateCallerCwd } from '../protocol/caller-cwd.mjs'
import { officialMessagesBody } from '../protocol/anthropic-messages.mjs'
import { canRefreshCredential, credentialModeFromOauth, isApiKeyMode } from '../oauth/credential-mode.mjs'
import {
  classifyCredentialRefresh,
  expiresAtToMs,
  hasAccessPresence,
  hasCredentialPresence,
  hasRefreshPresence,
  needsRefresh,
  readWorkerCredentialFile,
  refreshErrorCodeOf,
  REFRESH_SKEW_MS,
  stripWorkerCredentialEmail,
  writeWorkerCredentialFile,
  ensureOfficialCredentialLink,
  slotUidGidFromHomeDir,
} from '../oauth/oauth-credentials.mjs'
import { probeAttemptGuard, runSlotOauth } from './slot-oauth.mjs'
import { slotHost } from '../vm/slot-host.mjs'
import { ensureRemoteOfficialCredentialLink } from '../cluster/remote-slot-files.mjs'
import { applyClaudeSSELineToMessage, createClaudeMessageAssembler } from '../protocol/convert.mjs'
import {
  clientCancelledResult,
  ErrorCode,
  isClaudeSlotOAuthError,
  isClientCancelledResult,
  isCompleteAssistantMessage,
  isWrapConnectionError,
  mapUpstreamError,
} from '../core/errors.mjs'
import { extraHeadersFromLimitError } from '../pool/quota-window.mjs'
import { createStreamTiming } from '../protocol/stream-timing.mjs'
import { mergeUsage } from '../protocol/openai-usage.mjs'
import { ensureRedaction, maskJson, restoreJsonValue, createSseRestorer } from '../redaction/runtime.mjs'
import { inferenceCodec } from './inference-codec.mjs'
import { parseWorkerJson as parseJson } from './inference-codec-json.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { resolveCliMode } from '../vm/slot-engine.mjs'
import { getVm } from '../vm/vm-registry.mjs'

const MAX_BODY = 64 * 1024 * 1024
const credentialRefreshTail = new Map()

function withCredentialRefreshLock(key, fn) {
  const prev = credentialRefreshTail.get(key) || Promise.resolve()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const tail = prev.catch(() => {}).then(() => gate)
  credentialRefreshTail.set(key, tail)
  return prev
    .catch(() => {})
    .then(async () => {
      try {
        return await fn()
      } finally {
        release()
        if (credentialRefreshTail.get(key) === tail) credentialRefreshTail.delete(key)
      }
    })
}

export function workerPaths(exec = {}) {
  const slotRoot = exec.homeDir ? path.dirname(exec.homeDir) : null
  const runDir =
    exec.runRoot && exec.vm?.id
      ? path.join(exec.runRoot, exec.vm.id)
      : exec.vm?.runtime?.worker_run_dir || (slotRoot ? path.join(slotRoot, 'run') : null)
  return {
    runDir,
    socketPath: exec.vm?.runtime?.worker_socket || (runDir ? path.join(runDir, 'worker.sock') : null),
    tokenPath: exec.vm?.runtime?.worker_token_file || (runDir ? path.join(runDir, 'internal.token') : null),
  }
}

function readInternalToken(exec) {
  const { tokenPath } = workerPaths(exec)
  if (!tokenPath) return ''
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim()
  } catch {
    return ''
  }
}

class InferencePostDenied extends Error {
  constructor(result) {
    super('inference admission denied')
    this.result = result
  }
}

async function checkInferencePost(beforeInferencePost) {
  const rejection = await beforeInferencePost()
  if (rejection) throw new InferencePostDenied(rejection)
}

async function workerRequest(
  exec,
  {
    method = 'GET',
    requestPath,
    body = null,
    signal,
    timeoutMs = 180000,
    timeoutMode = 'overall',
    headers = {},
    maxRequestBytes = 0,
    inference = false,
    onRequestStarted,
    beforeInferencePost,
    requireInternalToken = false,
  } = {},
) {
  if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
  const { socketPath } = workerPaths(exec)
  if (!socketPath) {
    throw Object.assign(new Error('slot worker socket is not configured'), { code: 'worker_socket_missing' })
  }
  const payload =
    body == null
      ? null
      : inference
        ? await inferenceCodec.encode(body, { signal })
        : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))
  // Non-managed inference may serialize on an async codec. Authorize after it, before opening HTTP.
  if (beforeInferencePost && !signal?.aborted) await checkInferencePost(beforeInferencePost)
  if (signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { code: 'ABORT_ERR' })
  return new Promise((resolve, reject) => {
    // Include the headers, session metadata and request_id added around the caller's body.
    if (maxRequestBytes > 0 && payload?.length > maxRequestBytes) {
      reject(
        Object.assign(new Error(`Request envelope exceeds ${maxRequestBytes} bytes`), {
          status: 413,
          code: 'body_too_large',
        }),
      )
      return
    }
    const internalToken = readInternalToken(exec)
    if (requireInternalToken && !internalToken) {
      reject(Object.assign(new Error('slot worker internal token is not configured'), { code: 'worker_token_missing' }))
      return
    }
    const requestHeaders = { ...headers }
    if (payload) {
      requestHeaders['content-type'] = 'application/json'
      requestHeaders['content-length'] = String(payload.length)
    }
    if (internalToken) {
      // Rust/Codex kernels use the namespaced header; retain the legacy worker header.
      requestHeaders['x-kin-internal-token'] = internalToken
      requestHeaders['x-internal-token'] = internalToken
    }
    let timer = null
    const clearTimer = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
    }
    const arm = (ms, message) => {
      clearTimer()
      const wait = Math.max(1, Number(ms) || 0)
      timer = setTimeout(() => {
        req.destroy(Object.assign(new Error(message), { code: 'worker_timeout' }))
      }, wait)
      timer.unref?.()
    }
    const req = http.request(
      {
        socketPath,
        path: requestPath,
        method,
        headers: requestHeaders,
        signal,
      },
      (res) => {
        if (timeoutMode === 'first-byte') clearTimer()
        resolve(res)
      },
    )
    if (timeoutMs != null) arm(timeoutMs, `slot worker timeout after ${timeoutMs}ms`)
    req.once('close', clearTimer)
    req.once('error', reject)
    if (payload) req.write(payload)
    req.end()
    // Once handed to HTTP, the kernel may see the request before 'finish'.
    onRequestStarted?.()
  })
}

async function inferenceRequest(
  exec,
  {
    envelope,
    requestId,
    stream,
    deliveryMode,
    timeoutMs,
    idleTimeoutMs,
    routing,
    requestPath,
    beforeInferencePost,
    ...options
  },
) {
  const headers = stream ? { te: 'trailers' } : {}
  const body = { ...envelope, request_id: requestId }
  if (beforeInferencePost && !options.signal?.aborted) await checkInferencePost(beforeInferencePost)
  body.stream = stream
  return workerRequest(exec, {
    ...options,
    beforeInferencePost: undefined,
    requestPath,
    inference: options.inference,
    requireInternalToken: true,
    method: 'POST',
    body,
    headers,
    timeoutMs,
    timeoutMode: stream ? 'first-byte' : 'overall',
  })
}

/**
 * Client went away: name the hop to the kernel so it cancels that job on the
 * CLI right now. The dropped socket alone left the kernel guessing whether
 * the CLI still owned the job. Best effort: the kernel also sees the drop,
 * and an old worker without the route just answers 404.
 */
function createHopAbortScope(signal) {
  if (!signal) return { signal: undefined, disarm: () => {} }
  const controller = new AbortController()
  let disarmed = false
  const onAbort = () => {
    if (disarmed) return
    controller.abort(signal.reason)
  }
  if (signal.aborted) {
    controller.abort(signal.reason)
    return { signal: controller.signal, disarm: () => {} }
  }
  signal.addEventListener('abort', onAbort, { once: true })
  return {
    signal: controller.signal,
    disarm: () => {
      if (disarmed) return
      disarmed = true
      signal.removeEventListener('abort', onAbort)
    },
  }
}

/**
 * A small JSON call to the slot worker (not inference): { status, body }.
 * Throws on transport errors (socket missing, worker down, timeout).
 */
export async function workerJson(exec, { method = 'POST', requestPath, body = null, timeoutMs = 20000 } = {}) {
  const res = await workerRequest(exec, { method, requestPath, body, timeoutMs, requireInternalToken: true })
  const raw = await readAll(res)
  let parsed = null
  try {
    parsed = raw.length ? JSON.parse(raw.toString('utf8')) : null
  } catch {
    parsed = { error: { message: raw.toString('utf8').slice(0, 300) } }
  }
  return { status: Number(res.statusCode) || 0, body: parsed }
}

function cancelOnAbort(exec, signal, requestId) {
  if (!signal) return () => {}
  const onAbort = () => {
    workerRequest(exec, {
      method: 'POST',
      requestPath: '/internal/v1/cancel',
      body: { request_id: requestId },
      timeoutMs: 3000,
    })
      .then((res) => res.resume())
      .catch((error) => {
        console.warn(`[kernel-cancel] ${exec?.vmId || 'slot'} ${requestId}: ${error?.code || error?.message || error}`)
      })
  }
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  return () => signal.removeEventListener('abort', onAbort)
}

async function readAll(stream, limit = MAX_BODY) {
  const chunks = []
  let size = 0
  for await (const chunk of stream) {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += value.length
    if (size > limit) {
      stream.destroy?.()
      throw Object.assign(new Error(`worker response exceeds ${limit} bytes`), { code: 'worker_response_too_large' })
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

function publicHeaders(headers = {}) {
  const result = {}
  for (const [key, value] of Object.entries(headers || {})) {
    if (value == null) continue
    const lower = String(key).toLowerCase()
    if (lower === 'set-cookie' || lower === 'authorization' || lower === 'x-api-key') continue
    if (lower === 'x-kin-provider-result') continue
    if (lower === 'trailer') {
      const visible = String(value)
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name.toLowerCase() !== 'x-kin-provider-result')
      if (visible.length) result[lower] = visible.join(', ')
      continue
    }
    result[lower] = Array.isArray(value) ? value.join(',') : String(value)
  }
  return result
}

/** Flatten wrap `X-Rate-Limit-Headers` JSON into Anthropic Extra keys. */
function mergeRateLimitHeaders(headers = {}) {
  const out = { ...headers }
  const packed = headers['x-rate-limit-headers']
  if (!packed) return out
  try {
    const parsed = typeof packed === 'string' ? JSON.parse(packed) : packed
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
    for (const [key, value] of Object.entries(parsed)) {
      if (value == null || value === '') continue
      const lower = String(key).toLowerCase()
      if (lower.startsWith('anthropic-ratelimit-') || lower === 'retry-after' || lower === 'request-id') {
        out[lower] = String(value)
      }
    }
  } catch {}
  return out
}

/** Parse the X-Usage / X-Model / X-Stop-Reason worker metadata. */
function streamMetaFromHeaders(headers = {}) {
  let usage = null
  if (headers['x-usage']) {
    try {
      usage = JSON.parse(headers['x-usage'])
    } catch {}
  }
  return {
    usage,
    model: headers['x-model'] || null,
    stopReason: headers['x-stop-reason'] || null,
  }
}

/** First user-visible assistant output — never transport/terminal metadata alone. */
export function isDownstreamCommitEvent(event) {
  if (!event || typeof event !== 'object') return false
  const t = String(event.type || '')
  if (t === 'error' || t === 'message_start' || t === 'response_headers') return false
  if (t === 'message_stop' || t === 'response.completed' || t === 'response.done' || t === 'message_delta') return false

  if (t === 'content_block_delta') {
    const d = event.delta || {}
    return !!(
      d.text ||
      d.thinking ||
      d.partial_json ||
      d.refusal ||
      d.signature ||
      (d.type === 'thinking_delta' && Number.isFinite(d.estimated_tokens) && d.estimated_tokens > 0)
    )
  }
  if (t === 'content_block_start') {
    const b = event.content_block || {}
    const kind = String(b.type || '')
    return (
      (kind === 'redacted_thinking' && !!b.data) ||
      kind === 'tool_use' ||
      kind === 'server_tool_use' ||
      kind === 'mcp_tool_use' ||
      kind.endsWith('_tool_use') ||
      !!(b.text || b.thinking || b.refusal)
    )
  }
  return t.startsWith('response.output_')
}

/** The slot CLI's own calls beside a turn (worker X-Kin-Cli-Calls), as the header or trailer carries them. */
function cliCallsOf(headers = {}) {
  const raw = headers?.['x-kin-cli-calls'] ?? headers?.['X-Kin-Cli-Calls']
  if (!raw) return []
  try {
    const parsed = JSON.parse(String(raw))
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** Anthropic SSE: message_start.message.usage + message_delta.usage. OpenAI Responses: response.usage. */
export function usageFromSseEvent(event) {
  if (!event || typeof event !== 'object') return null
  if (event.usage && typeof event.usage === 'object') return event.usage
  if (event.response?.usage && typeof event.response.usage === 'object') return event.response.usage
  if (event.message?.usage && typeof event.message.usage === 'object') return event.message.usage
  return null
}

import { semanticStatusForStreamError } from '../protocol/stream-error-status.mjs'

export { semanticStatusForStreamError } from '../protocol/stream-error-status.mjs'

/** Restore recognized permission, limit and overload statuses. */
export function restoreKernelErrorStatus(result = {}, { now = Date.now() } = {}) {
  if (!result || result.ok || Number(result.status) !== 502) return result
  const body = result.body
  if (!(body?.type === 'error' || body?.error)) return result
  const status = semanticStatusForStreamError(body)
  if (status !== 403 && status !== 429 && status !== 503 && status !== 529) return result
  const headers =
    status === 429
      ? extraHeadersFromLimitError(String(body?.error?.message || ''), result.headers || {}, now)
      : result.headers
  return { ...result, status, headers, terminalState: 'rejected' }
}

/**
 * Uncommitted hop that streamed a real provider error gets that status.
 * A hop that ended with no visible output stays on its 2xx status and is an
 * empty hop. Promoting it to 502 makes a healthy VM look overloaded.
 */
function unfinishedEmptyHop(result) {
  return {
    ...result,
    ok: false,
    terminalState: 'incomplete',
    body: {
      type: 'error',
      error: {
        type: 'api_error',
        code: 'empty_response',
        message: 'Upstream stream ended without visible output',
      },
    },
  }
}

export function restoreUncommittedHop(result = {}, { now = Date.now() } = {}) {
  if (!result || result.committed || result.ok || isClientCancelledResult(result)) return result
  if (Number(result.status) < 200 || Number(result.status) >= 300) return result
  const body = result.body
  if (body?.type === 'error' || body?.error) {
    const status = semanticStatusForStreamError(body)
    const message = String(body?.error?.message || body?.message || '')
    const code = String(body?.error?.code || '')
    if (code && code !== 'empty_response') {
      const retryAfter = body?.error?.retry_after
      const coded = retryAfter ? { ...(result.headers || {}), 'retry-after': String(retryAfter) } : result.headers
      const headers = status === 429 ? extraHeadersFromLimitError(message, coded || {}, now) : coded
      return {
        ...result,
        status,
        headers,
        terminalState: status === 502 ? result.terminalState || 'incomplete' : 'rejected',
        streamError: status !== 502,
      }
    }
    if (status === 502 && !/overload|usage policy/i.test(message)) {
      if (isWrapConnectionError(message)) return { ...result, ok: false, terminalState: 'incomplete' }
      return unfinishedEmptyHop(result)
    }
    const headers =
      status === 429 ? extraHeadersFromLimitError(String(message), result.headers || {}, now) : result.headers
    const terminalState = status === 502 ? result.terminalState : 'rejected'
    return { ...result, status, headers, terminalState, streamError: status !== 502 }
  }
  if (Array.isArray(body?.content) && body.content.length) return result
  return unfinishedEmptyHop(result)
}

function dumpSessionEnvelope(envelope) {
  const dir = process.env.KIN_SESSION_DUMP
  if (!dir) return
  try {
    fs.mkdirSync(dir, { recursive: true })
    const headers = {}
    for (const [key, value] of Object.entries(envelope.headers || {})) {
      headers[key] = /authorization|api-key|cookie|token/i.test(key) ? '***REDACTED***' : value
    }
    const rec = {
      ts: new Date().toISOString(),
      hop: 'go-worker-envelope',
      note: 'Control-plane body and protocol headers sent to the open-source Messages worker.',
      stream: envelope.stream,
      delivery_mode: envelope.delivery_mode,
      headers,
      body: envelope.body,
    }
    const name = `${Date.now()}-${Math.random().toString(16).slice(2, 8)}-envelope.json`
    fs.writeFileSync(path.join(dir, name), JSON.stringify(rec, null, 2))
  } catch {}
}

/** Build the native CLI connector envelope without synthetic provider identity. */
export function prepareWorkerPayload({
  body,
  reqHeaders,
  exec,
  identity,
  routing,
  stream = false,
  want1m = false,
  requestContext = null,
  repaired = false,
  dropSampling = false,
} = {}) {
  const canonicalBody = prepareCliNodeRequest(body, { requestContext })
  const gated = officialMessagesBody(canonicalBody, { stream: undefined })
  return {
    headers: stream ? { accept: 'text/event-stream' } : { accept: 'application/json' },
    gated,
    routing,
  }
}

function sealPreparedPayload(prepared, gated) {
  return {
    headers: prepared.headers,
    body: gated,
  }
}

function nativeSessionIdFromBody(body) {
  if (!body || typeof body !== 'object') return ''
  for (const key of ['session_id', 'conversation_id', 'thread_id']) {
    const value = String(body[key] || '').trim()
    if (value) return value
  }
  const metadata = body.metadata
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const value = String(metadata.user_id || metadata.session_id || '').trim()
    if (value) return value
  }
  return ''
}

export function finalizeWorkerPayload(args = {}) {
  const prepared = prepareWorkerPayload(args)
  return sealPreparedPayload(prepared, prepared.gated)
}

export async function workerEnvelope({
  requestContext = null,
  body,
  reqHeaders,
  exec,
  identity,
  routing,
  stream,
  deliveryMode,
  want1m = false,
  cacheTtl = null,
  preserveCacheBreakpoints = null,
  sessionId = '',
  repaired = false,
  dropSampling = false,
  redactionPrincipal = '',
  redactionSession = '',
} = {}) {
  const prepared = prepareWorkerPayload({
    body,
    reqHeaders,
    exec,
    identity,
    routing,
    want1m,
    requestContext,
    repaired,
    dropSampling,
  })
  const callerCwd = extractCallerCwd(body) || extractCallerCwd(prepared.gated)
  const redaction = await redactionContext({ routing, exec, redactionPrincipal, redactionSession })
  // The caller's own working directory (tools run on its machine, not in the
  // slot). It travels beside the body so the worker can quote it and, when the
  // slot has that path, run the CLI there. It is masked like the system text it
  // was read from: a path can carry a user name.
  //
  // Mask the separated path with the same policy as the original system text.
  const separated = callerCwd ? { body: prepared.gated, caller_cwd: callerCwd } : { body: prepared.gated }
  const masked = redaction ? await maskJson(separated, redaction) : null
  const gated = redaction ? masked.body : prepared.gated
  const outgoingCwd = redaction ? validateCallerCwd(masked.caller_cwd) : callerCwd
  const finalized = sealPreparedPayload(prepared, gated)
  const envelope = {
    ...(requestContext ? { request_context: requestContext } : {}),
    ...(outgoingCwd ? { caller_cwd: outgoingCwd } : {}),
    body: finalized.body,
    ...(String(sessionId || nativeSessionIdFromBody(finalized.body)).trim()
      ? { session_id: String(sessionId || nativeSessionIdFromBody(finalized.body)).trim() }
      : {}),
    ...(finalized.headers ? { headers: finalized.headers } : {}),
    stream: !!stream,
    delivery_mode: deliveryMode || 'realtime',
    preserve_cache_breakpoints: preserveCacheBreakpoints == null ? cacheTtl == null : preserveCacheBreakpoints === true,
    cache_ttl: cacheTtl == null ? null : String(cacheTtl),
    // How the slot's Claude Code runs: -p stream-json or its interactive mode
    // (worker kin-worker claude-tui). Per request, so a switch restarts nothing.
    cli_mode: resolveCliMode(liveVmRecord(exec), routing) || 'interactive',
  }
  dumpSessionEnvelope(envelope)
  return { envelope, redaction }
}

/** The slot record as saved now (a per-slot cli_mode change applies to the next request). */
function liveVmRecord(exec) {
  try {
    return (exec?.projectRoot && exec?.vmId && getVm(exec.projectRoot, exec.vmId)) || exec?.vm || null
  } catch {
    return exec?.vm || null
  }
}

async function redactionContext({ routing, exec, redactionPrincipal, redactionSession }) {
  const projectRoot = exec?.projectRoot || process.env.KIN_PROJECT_ROOT || ''
  const state = await ensureRedaction(routing, { projectRoot })
  if (!state.enabled) return null
  return { principal: redactionPrincipal, session: redactionSession || '', maxBodyBytes: state.maxBodyBytes }
}

async function preparePrebuiltEnvelope(envelope, redaction, messages) {
  // A prebuilt (e.g. Codex) envelope has no trusted Messages-side cwd source
  // beyond the caller's own text: a caller_cwd field is read only after the
  // same validation the Messages path applies, and never taken from the body.
  const { caller_cwd: rawCwd, ...out } = envelope
  const callerCwd = validateCallerCwd(rawCwd) || extractCallerCwd(out.body) || null
  if (messages) {
    out.body = prepareCliNodeRequest(out.body, { requestContext: out.request_context || null })
    if (out.headers && typeof out.headers === 'object') {
      out.headers = Object.fromEntries(
        Object.entries(out.headers).filter(([name]) => name.toLowerCase() !== 'x-tenant-id'),
      )
    }
  }
  if (out.body && Object.hasOwn(out.body, 'caller_cwd')) {
    const { caller_cwd: _bodyCwd, ...body } = out.body
    out.body = body
  }
  // Mask the separated path with the same policy as the original system text.
  const separated = callerCwd ? { body: out.body, caller_cwd: callerCwd } : { body: out.body }
  const masked = redaction ? await maskJson(separated, redaction) : null
  if (masked) out.body = masked.body
  const cwd = callerCwd ? validateCallerCwd(masked?.caller_cwd ?? callerCwd) : null
  if (cwd) out.caller_cwd = cwd
  else delete out.caller_cwd
  return out
}

function invalidKernelResult(error) {
  return {
    ok: false,
    status: 400,
    via: 'kernel-preflight',
    body: error.body,
    headers: {},
    terminalState: 'rejected',
    transportError: false,
    committed: false,
    upstreamExecutions: 0,
  }
}

function redactionResult(error) {
  if (!String(error?.code || '').startsWith('redaction_')) return null
  return {
    ok: false,
    status: error.status || 503,
    via: 'redaction',
    body: {
      type: 'error',
      error: {
        type: error.status === 413 ? 'invalid_request_error' : 'api_error',
        code: error.code,
        message: String(error.message || error).slice(0, 300),
        ...(error.status === 413 ? { details: { retryable: false } } : {}),
      },
    },
    headers: {},
    terminalState: 'rejected',
    transportError: false,
    committed: false,
    upstreamExecutions: 0,
  }
}

/**
 * 把这一跳真正 POST 给槽位 worker 的 envelope 交给调用方（请求日志据此记录出站 body / headers）。
 * 只是旁路观察：回调抛错也不能影响这一跳。
 */
function reportEnvelope(onEnvelope, envelope) {
  if (typeof onEnvelope !== 'function') return
  try {
    onEnvelope(envelope)
  } catch {}
}

function restoreInferenceFailure(result, requestPath = '/internal/v1/messages') {
  if (requestPath === '/internal/v1/messages' && isClaudeSlotOAuthError(result?.body)) {
    return slotOAuthUnavailable(result)
  }
  return result
}

export function slotOAuthUnavailable(result = {}) {
  return {
    ...result,
    ok: false,
    status: 503,
    transportError: false,
    terminalState: result.committed ? 'incomplete' : 'rejected',
    body: {
      type: 'error',
      error: {
        type: 'worker_error',
        code: ErrorCode.SLOT_OAUTH_UNAVAILABLE,
        message: 'The VM slot could not load its Claude OAuth credential',
      },
    },
  }
}

async function callGoWorkerRaw({
  requestContext = null,
  exec,
  body,
  reqHeaders = {},
  timeoutMs,
  idleTimeoutMs,
  maxRequestBytes = 0,
  identity = null,
  routing,
  signal,
  want1m = false,
  cacheTtl = null,
  preserveCacheBreakpoints = null,
  sessionId = '',
  requestPath = '/internal/v1/messages',
  envelope = null,
  repaired = false,
  onEnvelope = null,
  onCliCalls = null,
  redactionPrincipal = '',
  redactionSession = '',
  beforeInferencePost,
} = {}) {
  const requestId = randomUUID()
  const hopSignal = createHopAbortScope(signal)
  let stopCancel = () => hopSignal.disarm()
  const clusterSlot = requestPath === '/internal/v1/messages' && !!vmNodeId(exec?.vm)
  let requestStarted = false
  let observedHeaders = {}
  try {
    const redaction = await redactionContext({ routing, exec, redactionPrincipal, redactionSession })
    const prepared = envelope
      ? {
          envelope: await preparePrebuiltEnvelope(
            envelope,
            redaction,
            requestPath === '/internal/v1/messages',
            exec,
          ),
          redaction,
        }
      : await workerEnvelope({
          body,
          reqHeaders,
          exec,
          identity,
          routing,
          stream: false,
          want1m,
          cacheTtl,
          preserveCacheBreakpoints,
          sessionId,
          requestContext,
          repaired,
          redactionPrincipal,
          redactionSession,
        })
    reportEnvelope(onEnvelope, prepared.envelope)
    const response = await inferenceRequest(exec, {
      stream: false,
      idleTimeoutMs,
      routing,
      requestPath,
      envelope: prepared.envelope,
      requestId,
      maxRequestBytes,
      inference: true,
      beforeInferencePost,
      onRequestStarted: () => {
        requestStarted = true
        const stopRemoteCancel = cancelOnAbort(exec, hopSignal.signal, requestId)
        stopCancel = () => {
          hopSignal.disarm()
          stopRemoteCancel()
        }
      },
      signal: hopSignal.signal,
      timeoutMs,
    })
    observedHeaders = mergeRateLimitHeaders(publicHeaders(response.headers))
    const data = await readAll(response)
    stopCancel()
    let parsed = await inferenceCodec.decode(data, { status: response.statusCode, signal: hopSignal.signal })
    if (prepared.redaction) parsed = await restoreJsonValue(parsed, prepared.redaction)
    const headers = mergeRateLimitHeaders(publicHeaders({ ...response.headers, ...response.trailers }))
    // the slot CLI's own calls beside the turn (worker X-Kin-Cli-Calls)
    if (onCliCalls) {
      const calls = cliCallsOf(response.headers)
      if (calls.length) {
        try {
          onCliCalls(calls)
        } catch {}
      }
    }
    const ok = response.statusCode >= 200 && response.statusCode < 300 && parsed?.type !== 'error' && !parsed?.error
    const result = restoreKernelErrorStatus({
      ok,
      status:
        response.statusCode || 0,
      upstreamStatus: response.statusCode ?? null,
      via: 'go-worker',
      body: parsed,
      headers,
      usage: parsed?.usage || null,
      model: parsed?.model || null,
      stopReason: parsed?.stop_reason || null,
      terminalState: headers['x-terminal-state'] || null,
      clusterDeliveryUnconfirmed: clusterSlot && ok && !isCompleteAssistantMessage({ body: parsed }),
      transportError: false,
    })
    return result
  } catch (error) {
    const blocked = redactionResult(error)
    if (blocked) return blocked
    if (error.code === 'invalid_kernel_request' || error.code === 'unsupported_capability')
      return invalidKernelResult(error)
    if (hopSignal.signal?.aborted) return clientCancelledResult({ via: 'go-worker' })
    if (error instanceof InferencePostDenied) return error.result
    return {
      ok: false,
      status:
        error.status === 413 ? 413 : 0,
      via: 'go-worker',
      body: {
        type: 'error',
        error: {
          type: error.status === 413 ? 'invalid_request_error' : 'worker_error',
          ...(error.status === 413 ? { details: { retryable: false } } : {}),
          code: error.code || 'worker_transport_error',
          message: String(error.message || error).slice(0, 300),
        },
      },
      headers: observedHeaders,
      clusterDeliveryUnconfirmed: clusterSlot && requestStarted,
      terminalState:
        error.status === 413 ? 'rejected' : 'transport_error',
      transportError: error.status !== 413,
    }
  } finally {
    stopCancel()
  }
}

async function streamGoWorkerRaw({
  requestContext = null,
  exec,
  body,
  reqHeaders = {},
  timeoutMs,
  idleTimeoutMs = 0,
  maxRequestBytes = 0,
  identity = null,
  routing,
  signal,
  deliveryMode = 'realtime',
  onEvent,
  onCommit,
  want1m = false,
  cacheTtl = null,
  preserveCacheBreakpoints = null,
  sessionId = '',
  requestPath = '/internal/v1/messages',
  envelope = null,
  repaired = false,
  onEnvelope = null,
  onOutboundHeaders = null,
  onCliCalls = null,
  redactionPrincipal = '',
  redactionSession = '',
  beforeInferencePost,
} = {}) {
  let committed = false
  const timing = createStreamTiming()
  const requestId = randomUUID()
  const hopSignal = createHopAbortScope(signal)
  let stopCancel = () => hopSignal.disarm()
  const clusterSlot = requestPath === '/internal/v1/messages' && !!vmNodeId(exec?.vm)
  let requestStarted = false
  let observedHeaders = {}
  try {
    const redaction = await redactionContext({ routing, exec, redactionPrincipal, redactionSession })
    const prepared = envelope
      ? {
          envelope: await preparePrebuiltEnvelope(
            envelope,
            redaction,
            requestPath === '/internal/v1/messages',
            exec,
          ),
          redaction,
        }
      : await workerEnvelope({
          body,
          reqHeaders,
          exec,
          identity,
          routing,
          stream: true,
          deliveryMode,
          want1m,
          cacheTtl,
          preserveCacheBreakpoints,
          sessionId,
          requestContext,
          repaired,
          redactionPrincipal,
          redactionSession,
        })
    reportEnvelope(onEnvelope, prepared.envelope)
    const response = await inferenceRequest(exec, {
      stream: true,
      deliveryMode,
      idleTimeoutMs,
      routing,
      requestPath,
      envelope: prepared.envelope,
      requestId,
      maxRequestBytes,
      inference: true,
      beforeInferencePost,
      onRequestStarted: () => {
        requestStarted = true
        const stopRemoteCancel = cancelOnAbort(exec, hopSignal.signal, requestId)
        stopCancel = () => {
          hopSignal.disarm()
          stopRemoteCancel()
        }
      },
      signal: hopSignal.signal,
      timeoutMs,
    })
    const headers = mergeRateLimitHeaders(publicHeaders(response.headers))
    observedHeaders = headers
    const claudeMessages = requestPath === '/internal/v1/messages'
    const jsonReply = claudeMessages && /^application\/json\b/i.test(response.headers['content-type'] || '')
    if (jsonReply || (response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
      const data = await readAll(response, 1024 * 1024)
      stopCancel()
      let decoded = await inferenceCodec.decode(data, { status: response.statusCode, signal: hopSignal.signal })
      if (prepared.redaction) decoded = await restoreJsonValue(decoded, prepared.redaction)
      // an error reply carries the slot CLI's own calls as a header too:
      // they ran, and their cost is real whatever the turn ended with
      if (onCliCalls) {
        const calls = cliCallsOf(response.headers)
        if (calls.length) {
          try {
            onCliCalls(calls)
          } catch {}
        }
      }
      // A real HTTP error remains the failure.
      const result = restoreKernelErrorStatus({
        ok: false,
        status: response.statusCode || 0,
        upstreamStatus: response.statusCode ?? null,
        via: 'go-worker-stream',
        body: decoded,
        headers,
        committed: false,
        terminalState: headers['x-terminal-state'] || 'error',
        transportError: false,
        })
      return result
    }
    let buffer = ''
    let receivedAt = null
    let lastError = null
    let dataBuf = ''
    let sseUsage = null
    let sseModel = null
    let sseStop = null
    let sseRateHeaders = {}
    const codexResponses = requestPath === '/internal/v1/codex/responses'
    let responsesId = null
    let responsesTerminal = null
    const assembler = createClaudeMessageAssembler()
    const pendingLines = []
    const takeSseEvent = () => {
      try {
        const event = JSON.parse(dataBuf)
        dataBuf = ''
        return event && typeof event === 'object' ? event : null
      } catch {
        return null
      }
    }
    const flushCommit = async () => {
      if (committed) return
      committed = true
      if (typeof onCommit === 'function') onCommit()
      if (onEvent) {
        for (const queued of pendingLines) await onEvent(queued)
      }
      pendingLines.length = 0
    }
    const emitLine = async (line) => {
      if (!committed) {
        pendingLines.push(line)
        return
      }
      if (onEvent) await onEvent(line)
    }
    const observeSseEvent = (event) => {
      if (!event) return event
      timing.observe(event, receivedAt)
      if (claudeMessages && isClaudeSlotOAuthError(event)) {
        lastError = slotOAuthUnavailable().body
        return lastError
      }
      if (event.type === 'response_headers' && event.headers && typeof event.headers === 'object') {
        sseRateHeaders = { ...sseRateHeaders, ...event.headers }
      }
      if (event.type === 'error' || (codexResponses && event.type === 'response.failed')) {
        const error = event.error ?? event.response?.error
        lastError = codexResponses
          ? {
              ...event,
              error: {
                type: 'upstream_error',
                message: 'Upstream returned a Responses error',
                ...error,
                code: error?.code || 'upstream_error',
              },
            }
          : event
      }
      if (codexResponses && event.response && typeof event.response === 'object' && !Array.isArray(event.response)) {
        if (typeof event.response.id === 'string') responsesId = event.response.id
        if (['response.completed', 'response.done', 'response.incomplete'].includes(event.type)) {
          responsesTerminal = event
          stopCancel()
        }
      }
      if (event.type === 'message_stop') {
        sawMessageStop = true
        stopCancel()
      }
      const evUsage = usageFromSseEvent(event)
      if (evUsage) sseUsage = mergeUsage(sseUsage, evUsage)
      if (event.message?.model) sseModel = event.message.model
      const stop = event.message?.stop_reason || event.delta?.stop_reason
      if (stop) sseStop = stop
      return event
    }
    const shouldCommit = (event) =>
      lastError?.error?.code !== ErrorCode.SLOT_OAUTH_UNAVAILABLE &&
      (isDownstreamCommitEvent(event) || (!!event && event === responsesTerminal))
    const publicSseLine = (line, event) => {
      if (event?.error?.code !== ErrorCode.SLOT_OAUTH_UNAVAILABLE) return line
      const { body } = mapUpstreamError(503, event)
      return `data: ${JSON.stringify({ type: 'error', ...body })}`
    }
    const firstByteMs = Math.max(0, Number(timeoutMs) || 0)
    const idleMs = Math.max(0, Number(idleTimeoutMs) || 0)
    let lastChunkAt = Date.now()
    let sawChunk = false
    let sawMessageStop = false
    let outboundHeadersFrame = false
    let idleTimer = null
    if (firstByteMs > 0 || idleMs > 0) {
      idleTimer = setInterval(() => {
        const limit = sawChunk ? idleMs : firstByteMs
        if (limit <= 0) return
        if (Date.now() - lastChunkAt < limit) return
        const which = sawChunk ? 'idle' : 'first-byte'
        response.destroy(
          Object.assign(new Error(`slot worker ${which} timeout after ${limit}ms`), { code: 'worker_timeout' }),
        )
      }, 1000)
      idleTimer.unref?.()
    }
    try {
      // message_stop is the protocol terminal event, but the kernel still sends
      // job_done and its trailers afterward. Keep reading until the worker
      // closes the response so a normal completion is not mistaken for cancel.
      const sseRestorer = prepared.redaction ? createSseRestorer(prepared.redaction) : null
      for await (const chunk of response) {
        receivedAt = Date.now()
        buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          let line = buffer.slice(0, newline).replace(/\r$/, '')
          if (sseRestorer) line = await sseRestorer.line(line)
          buffer = buffer.slice(newline + 1)
          if (line.startsWith('event:')) outboundHeadersFrame = false
          if (line) {
            sawChunk = true
            lastChunkAt = Date.now()
          }
          applyClaudeSSELineToMessage(line, assembler)
          if (line.startsWith('data:')) {
            const piece = line.slice(5).trim()
            if (piece && piece !== '[DONE]') {
              dataBuf = dataBuf ? `${dataBuf}\n${piece}` : piece
              const event = observeSseEvent(takeSseEvent())
              line = publicSseLine(line, event)
              if (shouldCommit(event)) await flushCommit()
            }
          } else if (line === '') {
            if (dataBuf) {
              const event = takeSseEvent()
              dataBuf = ''
              observeSseEvent(event)
              if (shouldCommit(event)) await flushCommit()
            }
          } else if (dataBuf && !line.startsWith('event:') && !line.startsWith(':')) {
            dataBuf = `${dataBuf}\n${line}`
            const event = observeSseEvent(takeSseEvent())
            if (shouldCommit(event)) await flushCommit()
          }
          await emitLine(line)
        }
        if (sawChunk && !outboundHeadersFrame && buffer) lastChunkAt = Date.now()
      }
      stopCancel()
      if (buffer && !outboundHeadersFrame) {
        applyClaudeSSELineToMessage(buffer, assembler)
        if (buffer.startsWith('data:')) {
          const piece = buffer.slice(5).trim()
          if (piece && piece !== '[DONE]') {
            dataBuf = dataBuf ? `${dataBuf}\n${piece}` : piece
            const event = observeSseEvent(takeSseEvent())
            buffer = publicSseLine(buffer, event)
            if (shouldCommit(event)) await flushCommit()
          }
        }
        await emitLine(buffer)
      }
      if (dataBuf) {
        const event = observeSseEvent(takeSseEvent())
        if (shouldCommit(event)) await flushCommit()
      }
      // the slot CLI's own calls beside the turn, sent as a trailer of the
      // stream: they ran whether the turn ended well or not
      if (onCliCalls) {
        const calls = cliCallsOf(response.trailers)
        if (calls.length) {
          try {
            onCliCalls(calls)
          } catch {}
        }
      }
      const trailers = mergeRateLimitHeaders(publicHeaders(response.trailers))
      const meta = streamMetaFromHeaders({ ...headers, ...trailers })
      const assembled = assembler.message
      const incomplete = responsesTerminal?.type === 'response.incomplete'
      const stopReason =
        responsesTerminal?.response.incomplete_details?.reason ||
        meta.stopReason ||
        sseStop ||
        assembled?.stop_reason ||
        null
      if (codexResponses && !responsesTerminal && !lastError) {
        lastError = {
          type: 'error',
          error: {
            type: 'upstream_error',
            code: 'upstream_stream_incomplete',
            message: 'Upstream closed the stream without a terminal Responses event',
          },
        }
        if (committed && onEvent) {
          const failed = { ...(responsesId ? { id: responsesId } : {}), status: 'failed', error: lastError.error }
          await onEvent(`data: ${JSON.stringify({ type: 'response.failed', response: failed })}`)
          await onEvent('')
        }
      }
      const complete =
        !lastError &&
        (codexResponses
          ? !!responsesTerminal
          : isCompleteAssistantMessage({ body: assembled, stopReason, sawMessageStop }))
      if (!committed && complete) await flushCommit()
      const terminalState = complete && !incomplete ? 'verified' : 'incomplete'
      const rateHeaders = mergeRateLimitHeaders({ ...sseRateHeaders, ...headers, ...trailers })
      const responseBody = lastError ||
        responsesTerminal?.response ||
        assembled || { type: 'message', role: 'assistant', content: [] }
      return restoreUncommittedHop({
        ok: response.statusCode === 200 && !lastError && complete,
        status: response.statusCode || 0,
        upstreamStatus: response.statusCode ?? null,
        via: 'go-worker-stream',

        body: responseBody,
        headers: rateHeaders,
        // Trailer stays authoritative, but it may carry totals only (Codex/Responses hops).
        // Merge so SSE `input_tokens_details` / cache breakdown survives instead of being short-circuited.
        usage: mergeUsage(mergeUsage(assembled?.usage || null, sseUsage), meta.usage),
        model: meta.model || responsesTerminal?.response.model || sseModel || assembled?.model || null,
        stopReason,
        // Keep provider diagnostics even when a later error replaces the assembled body.
        stopDetails: assembled?.stop_details ?? null,
        sawMessageStop,
        ...timing.snapshot(),
        committed,
        terminalState,
        clusterDeliveryUnconfirmed: clusterSlot && !complete && !sawMessageStop && !lastError,
        transportError: false,
        })
    } finally {
      if (idleTimer) clearInterval(idleTimer)
    }
  } catch (error) {
    const blocked = redactionResult(error)
    if (blocked) return { ...blocked, ...timing.snapshot(), committed }
    if (error.code === 'invalid_kernel_request' || error.code === 'unsupported_capability')
      return { ...invalidKernelResult(error), ...timing.snapshot(), committed }
    if (hopSignal.signal?.aborted) {
      return clientCancelledResult({
        via: 'go-worker-stream',
        ...timing.snapshot(),
        committed,
      })
    }
    if (error instanceof InferencePostDenied) return error.result
    return {
      ok: false,
      status: error.status === 413 ? 413 : 0,
      via: 'go-worker-stream',
      body: {
        type: 'error',
        error: {
          type: error.status === 413 ? 'invalid_request_error' : 'worker_error',
          ...(error.status === 413 ? { details: { retryable: false } } : {}),
          code: error.code || 'worker_transport_error',
          message: String(error.message || error).slice(0, 300),
        },
      },
      headers: observedHeaders,
      clusterDeliveryUnconfirmed: clusterSlot && requestStarted,
      ...timing.snapshot(),
      committed,
      terminalState:
        committed
          ? 'incomplete'
          : error.status === 413
            ? 'rejected'
            : 'transport_error',
      transportError: error.status !== 413,
    }
  } finally {
    stopCancel()
  }
}

export async function workerHealth(exec, { timeoutMs = 3000, signal, requireInternalToken = false } = {}) {
  try {
    const response = await workerRequest(exec, {
      requestPath: '/internal/health',
      timeoutMs,
      signal,
      requireInternalToken,
    })
    const body = parseJson(await readAll(response, 1024 * 1024))
    const status = response.statusCode || 0
    const ok = status === 200 && body?.ok === true
    const health = { ok, status, ...body }
    // Transport metadata is client-owned, never supplied by the response body.
    delete health.internalTokenAuthenticated
    if (requireInternalToken) {
      health.ok = ok
      health.status = status
      health.internalTokenAuthenticated = requireInternalToken ? true : undefined
    }
    return health
  } catch (error) {
    return {
      ok: false,
      status: 0,
      error: String(error.message || error).slice(0, 300),
      code: error.code || 'worker_unavailable',
    }
  }
}

/**
 * Relink a local slot's `.credentials.json` onto credentials.json. A regular file
 * left by the CLI's write-then-rename is adopted first when it holds the later
 * grant, so the refresh token the CLI already rotated to is the one kept.
 */
export function repairLocalCredentialLink(homeDir) {
  if (!homeDir) return Promise.resolve({ linked: false, error: 'home missing' })
  return withCredentialRefreshLock(String(homeDir), async () => relinkKeepingRotation(homeDir))
}

function relinkKeepingRotation(homeDir) {
  return ensureOfficialCredentialLink(homeDir, { ...slotUidGidFromHomeDir(homeDir), adoptOfficial: 'rotation' })
}

/** Whether the worker on this slot's node keeps the refresh attempt journal (no token, no network). */
export function probeWorkerAttemptGuard(exec, opts = {}) {
  return probeAttemptGuard(exec, opts)
}

export async function ensureWorkerCredential(exec, { force = false, skewMs = REFRESH_SKEW_MS } = {}) {
  // Adopt a later CLI grant: dropping it and refreshing the older RT revokes the grant.
  if (exec?.homeDir) relinkKeepingRotation(exec.homeDir)
  const credential = readWorkerCredentialFile(exec.homeDir)
  if (!credential) {
    return {
      ok: false,
      status: 400,
      refreshed: false,
      error: { code: 'credential_required', message: 'slot has no credential file' },
    }
  }

  const now = Date.now()
  const apiKey = isApiKeyMode(credential.type || credential.mode)
  const alreadyFresh = apiKey || (!force && !needsRefresh(credential.expires_at, now, skewMs))
  if (alreadyFresh) {
    return {
      ok: true,
      status: 200,
      refreshed: false,
      refresh_class: 'already_fresh',
      credential: credentialSummary(credential, now),
    }
  }

  const snapshotRefresh = String(credential.refresh_token || '')
  const lockKey = String(exec.homeDir || exec.vm?.id || 'credential')
  return withCredentialRefreshLock(lockKey, async () => {
    if (exec?.homeDir) relinkKeepingRotation(exec.homeDir)
    const live = readWorkerCredentialFile(exec.homeDir) || credential
    const liveRefresh = String(live?.refresh_token || '')
    if (snapshotRefresh && liveRefresh && snapshotRefresh !== liveRefresh) {
      return {
        ok: true,
        status: 200,
        refreshed: false,
        refresh_class: 'already_fresh',
        credential: credentialSummary(live, Date.now()),
      }
    }
    const liveNow = Date.now()
    if (!force && !needsRefresh(live.expires_at, liveNow, skewMs) && !isApiKeyMode(live.type || live.mode)) {
      return {
        ok: true,
        status: 200,
        refreshed: false,
        refresh_class: 'already_fresh',
        credential: credentialSummary(live, liveNow),
      }
    }
    // The slot oauth helper only refreshes inside its own 5-minute window; an early
    // scheduled refresh has to force it.
    const result = await runSlotOauth(exec, 'refresh', { force: !!force || skewMs > REFRESH_SKEW_MS })
    const body = result?.body || {}
    const refreshedCredential = readWorkerCredentialFile(exec.homeDir)
    const mapped = {
      ok: !!result?.ok,
      status: result?.status || 0,
      refreshed: !!body.refreshed,
      refresh_class: result?.ok ? (body.refreshed ? 'rotated' : 'already_fresh') : undefined,
      credential: result?.ok ? credentialSummary({ ...(refreshedCredential || {}), ...body }, Date.now()) : undefined,
      error: result?.ok ? undefined : body.error,
      attempt_guard: result?.attempt_guard,
    }
    if (!mapped.ok) mapped.refresh_class = classifyCredentialRefresh(mapped)
    return mapped
  })
}

export function credentialSummary(credential, now = Date.now()) {
  if (!credential) return undefined
  const expiresAt = credential.expires_at ?? null
  const expiresAtMs =
    Number(expiresAt) && Number(expiresAt) < 10_000_000_000 ? Number(expiresAt) * 1000 : Number(expiresAt)
  return {
    type: credential.type || credential.mode || null,
    mode: credential.mode || credential.type || null,
    account_uuid: credential.account_uuid || null,
    org_uuid: credential.org_uuid || null,
    scope: credential.scope || null,
    auth_scheme: credential.auth_scheme || null,
    has_access: credential.has_access ?? !!(credential.access_token || credential.api_key),
    has_refresh: credential.has_refresh ?? !!credential.refresh_token,
    needs_refresh: isApiKeyMode(credential.type || credential.mode)
      ? false
      : needsRefresh(expiresAt, now, REFRESH_SKEW_MS),
    expires_at: expiresAt,
    ttl_seconds:
      Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? Math.max(0, Math.ceil((expiresAtMs - now) / 1000)) : null,
    generation: credential._token_version || null,
  }
}

export async function importWorkerCredential(exec, credential, { timeoutMs = 60000, signal } = {}) {
  return withCredentialRefreshLock(String(exec.homeDir || exec.vm?.id || 'credential'), async () => {
    try {
      if (!writeWorkerCredentialFile(exec.homeDir, credential)) throw new Error('credential_required')
      // Import is the one case where the control plane's credential replaces the slot's copy.
      await slotHost(exec.vm).onImport(exec.vm, path.dirname(exec.homeDir))
    } catch (error) {
      return {
        ok: false,
        status: 500,
        error: { code: 'credential_import_failed', message: '凭证导入未完成，请检查 VM 连接后重试面板导入' },
      }
    }
    return {
      ok: true,
      status: 200,
      credential: {
        has_access: !!credential?.access_token || !!credential?.api_key,
        has_refresh: !!credential?.refresh_token,
        expires_at: credential?.expires_at || null,
        generation: Date.now(),
      },
    }
  })
}

function clientCredentialRequired() {
  return { ok: false, status: 409, error: { code: 'credential_required', message: '请先在面板导入凭证' } }
}

function staleClientCredential(result) {
  const code = refreshErrorCodeOf(result)
  // Only return known grant errors; worker output may contain credential values.
  const refreshCode = ['invalid_grant', 'invalid_refresh_token', 'refresh_token_missing', 'oauth_revoked'].includes(
    code,
  )
    ? code
    : undefined
  return {
    ok: false,
    status: refreshCode ? 409 : 502,
    refreshed: false,
    refresh_class: refreshCode ? 'fatal' : 'retryable',
    error: {
      code: 'client_credential_stale',
      ...(refreshCode ? { refresh_code: refreshCode } : {}),
      message: refreshCode ? '客户端凭证无法刷新，请在面板更新凭证' : '客户端凭证未能刷新，请检查 VM 连接后重试',
    },
  }
}

async function reconcileClaudeClientCredentials(
  exec,
  { host = slotHost(exec.vm), ensureRemoteLink = ensureRemoteOfficialCredentialLink, refreshInSlot } = {},
) {
  return withCredentialRefreshLock(String(exec.homeDir || exec.vm?.id || 'credential'), async () => {
    try {
      if (!exec.homeDir) return clientCredentialRequired()
      const slotDir = path.dirname(exec.homeDir)
      const repairRemoteLink = async () => {
        if (host.kind === 'node' && !(await ensureRemoteLink(exec.vm, slotDir))?.linked) {
          throw new Error('remote_link_failed')
        }
      }
      const repairLocalLink = () => {
        // A loose native alias is never a panel import source.
        if (!ensureOfficialCredentialLink(exec.homeDir, { adoptOfficial: false }).linked) {
          throw new Error('credential_link_failed')
        }
      }
      const sanitizeCredentials = async () => {
        const stripped = stripWorkerCredentialEmail(exec.homeDir)
        if (stripped.changed && host.kind === 'node' && typeof host.onImport === 'function') {
          await host.onImport(exec.vm, slotDir)
        }
      }
      if (host.kind === 'node') {
        const pulled = await host.afterRefresh(exec.vm, slotDir)
        if (pulled?.reason === 'remote_missing') {
          if (refreshInSlot) return clientCredentialRequired()
          throw new Error('remote_missing')
        }
        await sanitizeCredentials()
        await repairRemoteLink()
      }
      const credential = readWorkerCredentialFile(exec.homeDir)
      const mode = credential?.type || credential?.mode
      const refreshable = canRefreshCredential(mode)
      const hasAccess = hasAccessPresence(credential || {})
      const hasRefresh = hasRefreshPresence(credential || {})
      if (!hasAccess && !(refreshInSlot && refreshable && hasRefresh)) return clientCredentialRequired()
      await sanitizeCredentials()
      repairLocalLink()
      if (!refreshInSlot) {
        return {
          ok: true,
          synced: true,
          credential: credentialSummary(readWorkerCredentialFile(exec.homeDir) || credential),
        }
      }

      let live = credential
      let refreshed = false
      if (refreshable && (!hasAccess || needsRefresh(credential.expires_at))) {
        if (!hasRefresh) return staleClientCredential({ error: { code: 'refresh_token_missing' } })
        let result
        try {
          // This already holds the same lock as imports and worker refreshes.
          result = await refreshInSlot(exec, 'refresh', { force: false })
        } catch {
          return staleClientCredential()
        }
        if (!result?.ok) return staleClientCredential({ error: result?.body?.error })
        // Slot refresh also pulls the remote file back. Verify persisted expiry,
        // not the subprocess's reported expiry, before admitting the client.
        await sanitizeCredentials()
        live = readWorkerCredentialFile(exec.homeDir)
        if (!live || !hasAccessPresence(live) || needsRefresh(live.expires_at)) return staleClientCredential()
        await repairRemoteLink()
        repairLocalLink()
        refreshed = !!result.body?.refreshed
      } else if (!refreshable && !isApiKeyMode(mode)) {
        const expiry = expiresAtToMs(credential.expires_at)
        if (expiry && expiry <= Date.now()) return staleClientCredential({ error: { code: 'refresh_token_missing' } })
      }
      return {
        ok: true,
        status: 200,
        synced: true,
        refreshed,
        refresh_class: refreshed ? 'rotated' : 'already_fresh',
        credential: credentialSummary(live),
      }
    } catch {
      return {
        ok: false,
        status: 502,
        error: {
          code: 'client_credential_sync_failed',
          message: '客户端凭证同步失败，请检查 VM 连接后重试同步；无需重新换票',
        },
      }
    }
  })
}

/** Sync after a panel import or an explicit /sync, without exchanging a new token. */
export function syncClaudeClientCredentials(exec, options) {
  return reconcileClaudeClientCredentials(exec, options)
}

/** Prepare the native credential alias and refresh due OAuth grants via the slot. */
export function prepareClaudeClientCredentials(exec, { refreshInSlot = runSlotOauth, ...options } = {}) {
  return reconcileClaudeClientCredentials(exec, { ...options, refreshInSlot })
}

export async function callWorkerPost(
  exec,
  requestPath,
  body,
  { timeoutMs = 20000, signal, requireInternalToken = false } = {},
) {
  try {
    const response = await workerRequest(exec, {
      method: 'POST',
      requestPath,
      body,
      timeoutMs,
      signal,
      requireInternalToken,
      maxRequestBytes: 8192,
    })
    const parsed = parseJson(await readAll(response, 16384), response.statusCode)
    return {
      ok: response.statusCode >= 200 && response.statusCode < 300 && parsed?.ok !== false,
      status: response.statusCode || 0,
      body: parsed,
      headers: publicHeaders(response.headers),
      via: 'go-worker',
    }
  } catch (error) {
    return {
      ok: false,
      status: error.status === 413 ? 413 : 0,
      body: { error: { code: error.code || 'worker_transport_error', message: 'Slot control request failed' } },
      headers: {},
      via: 'go-worker',
      transportError: error.status !== 413,
    }
  }
}

export async function callWorkerGet(exec, requestPath, { timeoutMs = 30000, signal } = {}) {
  if (requestPath === '/internal/oauth/usage') {
    return runSlotOauth(exec, 'usage', { timeoutMs })
  }
  if (requestPath === '/internal/oauth/profile') {
    return runSlotOauth(exec, 'profile', { timeoutMs })
  }
  try {
    const response = await workerRequest(exec, {
      requestPath,
      timeoutMs,
      signal,
      requireInternalToken: requestPath.startsWith('/internal/'),
    })
    const data = await readAll(response)
    return {
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode || 0,
      body: parseJson(data),
      headers: mergeRateLimitHeaders(publicHeaders(response.headers)),
      via: 'go-worker',
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      body: {
        error: { code: error.code || 'worker_unavailable', message: String(error.message || error).slice(0, 300) },
      },
      headers: {},
      via: 'go-worker',
      transportError: true,
    }
  }
}

export async function countTokensViaWorker(exec, { body, headers = {}, timeoutMs = 45000 } = {}) {
  return runSlotOauth(exec, 'count-tokens', { body, headers, timeoutMs })
}

export const EMPTY_CONTENT_VERDICT = 'native request completed without response content'

export function isRecoverableThinkingOnly() {
  return false
}

/** Open Messages responses are already terminal; no provider replay is needed. */
export function recoverThinkingOnlyMaxTokens(result) {
  return result
}

export async function callGoWorker(opts = {}) {
  const result = restoreInferenceFailure(await callGoWorkerRaw(opts), opts.requestPath)
  return recoverThinkingOnlyMaxTokens(result)
}

export async function streamGoWorker(opts = {}) {
  const result = restoreInferenceFailure(
    await streamGoWorkerRaw(opts),
    opts.requestPath,
  )
  return recoverThinkingOnlyMaxTokens(result)
}
