/**
 * Agent-slot hop: gpt-* on Codex slots and gemini-* / agy/<model> on agy slots,
 * each answered by the vendor's own CLI in its interactive mode inside the slot
 * (kin-worker agent-tui). The slot's kin-worker speaks Anthropic Messages for
 * them as it does for Claude Code, so this path converts the caller's protocol
 * to Messages and back exactly as the Claude path does; only slot choice,
 * logging and billing are its own. Both drivers — the CLI's TUI
 * ('interactive', the default) and Antigravity's CLI mode ('print') — take the
 * caller's tools (over MCP, handed back as tool_use) and images.
 */
import crypto from 'node:crypto'
import { queueKeepaliveDelayMs, resolveStreamIdleTimeoutMs } from '../core/config.mjs'
import { agyQuotaExhaustedUntil, persistAgyPlan, refreshAgyModels } from '../vm/agy-quota.mjs'
import {
  toClaudeMessages,
  isClientStream,
  fromClaudeToOpenAIChat,
  fromClaudeToOpenAICompletions,
  fromClaudeToResponses,
  createOpenAIChatStreamState,
  claudeSSELineToOpenAIChatChunks,
  createOpenAICompletionStreamState,
  claudeSSELineToOpenAICompletionChunks,
  createResponsesStreamState,
  claudeSSELineToResponsesEvents,
} from './convert.mjs'
import { getVm, listVms, persistCodexUsage } from '../vm/vm-registry.mjs'
import { normalizeVmKind } from '../vm/vm-kind.mjs'
import { slotExec } from '../vm/slot-runtime.mjs'
import { keyAllowsVm, keyScopeFromRequest } from '../admin/key-scope.mjs'
import { ownerScopeFromRequest, pinnedVmIdFromRequest, vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { extractCallerSession } from '../identity/identity-rewrite.mjs'
import { sessionIdForLog } from './log-fields.mjs'
import { streamGoWorker } from '../transport/go-worker-client.mjs'
import { ensureRustKernel } from '../transport/rust-kernel-supervisor.mjs'
import { createDownstreamKeepalive } from './stream-keepalive.mjs'

const AGENT_LABEL = { codex: 'Codex', agy: 'Antigravity' }
const STICKY_PLATFORM = { codex: 'openai', agy: 'google' }
const MAX_ATTEMPTS = 3
/** The slot CLI's answer to a model its account does not have (agent-tui, agy -p). */
const MODEL_NOT_SUPPORTED = 'model_not_supported'
/** How long a hop waits for a slot's `agy models` after agy did not know a model. */
const MODELS_REFRESH_MS = 30_000
/** The worker's rate-limit side event: read by the hop, never shown to the caller. */
const HEADERS_EVENT = ['response', 'headers'].join('_')

/** In-flight requests per slot: the least busy signed-in slot takes a new conversation. */
const inflight = new Map()

function kindOf(agent) {
  return agent === 'agy' ? 'agy' : 'codex'
}

/** Why a slot of the right kind cannot take a request now ('' = it can). */
export function agentSlotBlock(vm) {
  if (!vm) return 'missing'
  if (String(vm.status || '').toLowerCase() !== 'running') return 'not_running'
  if (!vm.has_token) return 'not_signed_in'
  const reason = vm.unschedulable?.reason || vm.schedule_disabled_reason || ''
  // no_credential is stale once the CLI signed in inside the slot
  if (vm.schedulable === false && reason !== 'no_credential') return 'unschedulable'
  if (vm.schedule_hold) return 'held'
  return ''
}

/**
 * Candidate slots in order: a pin alone; else the conversation's bound slot
 * first, then the least busy. Rows are listVms summaries.
 */
/**
 * Whether the slot's account can serve model: its own model list (Codex's
 * catalog cache, agy's `agy models`) when known, and the slot's whitelist.
 */
export function agentModelBlock(vm, model) {
  const id = String(model || '').trim()
  if (!id) return ''
  const own = Array.isArray(vm?.agent_models) ? vm.agent_models.map((m) => m?.id).filter(Boolean) : []
  if (own.length && !own.includes(id)) return 'model_unsupported'
  const allowed = Array.isArray(vm?.allowed_models)
    ? vm.allowed_models.map((value) => String(value || '').trim().toLowerCase())
    : []
  if (allowed.length && !allowed.includes(id.toLowerCase())) return 'model_not_allowed'
  return ''
}

export function orderAgentSlots(
  vms,
  { agent, model = '', pin = null, boundVmId = null, excluded = new Set(), scope = null, owner = null } = {},
) {
  const kind = kindOf(agent)
  const same = (vms || []).filter((vm) => normalizeVmKind(vm).kind === kind)
  if (pin) {
    const vm = (vms || []).find((v) => v.id === pin)
    if (!vm || normalizeVmKind(vm).kind !== kind) return { error: 'platform_mismatch', ids: [] }
    if (scope && !keyAllowsVm(scope, vm)) return { error: 'key_group_mismatch', ids: [] }
    if (excluded.has(vm.id)) return { error: 'candidates_exhausted', ids: [] }
    const block = agentSlotBlock(vm) || agentModelBlock(vm, model) || agentQuotaBlock(vm, model)
    return block ? { error: block, ids: [], blocked: { [vm.id]: block } } : { ids: [vm.id] }
  }
  const allowed = same.filter((vm) => (!scope || keyAllowsVm(scope, vm)) && (!owner || vmMatchesOwnerScope(vm, owner)))
  if (!allowed.length) return { error: same.length ? 'key_group_mismatch' : 'no_slot', ids: [] }
  const blocked = {}
  const ready = []
  for (const vm of allowed) {
    if (excluded.has(vm.id)) continue
    const why = agentSlotBlock(vm) || agentModelBlock(vm, model) || agentQuotaBlock(vm, model)
    if (why) blocked[vm.id] = why
    else ready.push(vm)
  }
  if (!ready.length) return { error: Object.keys(blocked).length ? 'no_ready_slot' : 'candidates_exhausted', ids: [], blocked }
  ready.sort((a, b) => {
    if (a.id === boundVmId) return -1
    if (b.id === boundVmId) return 1
    return (inflight.get(a.id) || 0) - (inflight.get(b.id) || 0) || Math.random() - 0.5
  })
  return { ids: ready.map((vm) => vm.id), blocked }
}

/** A stable id for a conversation from its opening: system prompt and first user message. */
export function conversationKey(agent, body = {}) {
  const first = (Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : []).find(
    (m) => m && (m.role === 'user' || m.type === 'message'),
  )
  const opening = JSON.stringify([agent, body?.system ?? body?.instructions ?? null, first?.content ?? body?.input ?? body?.prompt ?? null])
  const h = crypto.createHash('sha256').update(opening).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}

/** 'quota_exhausted' when an Antigravity slot's quota group for the model is used up (agy /usage). */
export function agentQuotaBlock(vm, model) {
  return normalizeVmKind(vm).kind === 'agy' && agyQuotaExhaustedUntil(vm, model) ? 'quota_exhausted' : ''
}

/** The family's default effort (推理驱动 page) for a request that names none. */
export function withDefaultEffort(body, settings) {
  const effort = String(settings?.default_effort || '').trim()
  if (!effort) return body
  const thinking = body?.thinking?.type
  if (thinking === 'disabled' || body?.output_config?.effort) return body
  if ((thinking === 'enabled' || thinking === 'adaptive') && Number(body?.thinking?.budget_tokens) > 0) return body
  return { ...body, output_config: { ...(body.output_config || {}), effort } }
}

function errorBody(protocol, status, code, message) {
  const type =
    status === 400
      ? 'invalid_request_error'
      : status === 401
        ? 'authentication_error'
        : status === 403
          ? 'permission_error'
          : status === 429
            ? 'rate_limit_error'
            : status === 529
              ? 'overloaded_error'
              : 'api_error'
  return protocol === 'anthropic.messages'
    ? { type: 'error', error: { type, code, message } }
    : { error: { type, code, message } }
}

/** The HTTP status a caller sees: 529 is Anthropic's own; OpenAI's clients know 503. */
export function agentClientStatus(protocol, status) {
  return status === 529 && protocol !== 'anthropic.messages' ? 503 : status
}

/** 400: the model is not among those the family's slot accounts list (their lists named). */
function modelListMessage(agent, model, vms) {
  const name = AGENT_LABEL[agent] || agent
  const kind = kindOf(agent)
  const ids = [
    ...new Set(
      (vms || [])
        .filter((vm) => normalizeVmKind(vm).kind === kind)
        .flatMap((vm) => (vm.agent_models || []).map((m) => m.id)),
    ),
  ]
  return [
    400,
    `模型 ${model} 不在 ${name} 槽位账号可用的模型里${ids.length ? `：${ids.slice(0, 20).join(', ')}` : ''}`,
    MODEL_NOT_SUPPORTED,
  ]
}

function noSlotMessage(agent, picked, model = '', vms = []) {
  const name = AGENT_LABEL[agent] || agent
  const reasons = Object.values(picked.blocked || {})
  if (reasons.length && reasons.every((r) => r === 'model_unsupported' || r === 'model_not_allowed')) {
    return modelListMessage(agent, model, vms)
  }
  switch (picked.error) {
    case 'platform_mismatch':
      return [400, `固定的槽位不是 ${name} 槽位`]
    case 'key_group_mismatch':
      return [403, `此密钥不能使用 ${name} 槽位`]
    case 'no_slot':
      return [503, `没有 ${name} 槽位：在面板新建一个，并在它的「账号」页打开登录终端登录`]
    case 'not_signed_in':
      return [503, `${name} 槽位还没有登录：在面板该槽位的「账号」页打开登录终端登录`]
    case 'not_running':
      return [503, `${name} 槽位未运行`]
    case 'quota_exhausted':
    case 'no_ready_slot': {
      const reasons = Object.values(picked.blocked || {})
      if (reasons.length && reasons.every((r) => r === 'quota_exhausted')) {
        const until = Math.min(
          ...(vms || []).filter((vm) => picked.blocked[vm.id]).map((vm) => agyQuotaExhaustedUntil(vm, model) || Infinity),
        )
        const when = Number.isFinite(until) ? `，${new Date(until).toISOString()} 恢复` : ''
        return [429, `${name} 槽位这个模型所在组的额度已用完${when}`, 'quota_exhausted']
      }
      if (reasons.length && reasons.every((r) => r === 'not_signed_in'))
        return [503, `${name} 槽位都还没有登录：在面板槽位的「账号」页打开登录终端登录`]
      return [503, `没有可调度的 ${name} 槽位（未运行、未登录或已停用）`]
    }
    default:
      return [503, `没有可用的 ${name} 槽位`]
  }
}

/**
 * Whether a failed hop may move to another slot (nothing of the answer was
 * sent to the caller). Not a model at capacity (529): the vendor's model is
 * busy for every account, and each other slot would start its CLI and paste
 * the whole conversation only to wait minutes for the same answer.
 */
export function agentRetryable(result) {
  if (!result) return true
  if (result.transportError) return true
  const status = Number(result.status) || 0
  if (status === 529) return false
  return status === 0 || status === 401 || status === 403 || status === 429 || status >= 500
}

/**
 * Whether a hop that failed in transport may run again on the same slot once
 * its worker is brought up: only when the worker never took the request. A
 * worker that timed out or had started answering is up; running the hop again
 * there starts the CLI over and pastes the whole conversation a second time.
 */
export function agentWorkerDown(result) {
  if (!result?.transportError) return false
  if (result.body?.error?.code === 'worker_timeout') return false
  return result.firstByteAt == null
}

function errorCodeOf(result) {
  const err = result?.body?.error
  return err && typeof err === 'object' ? String(err.code || '') : ''
}

function usageOf(result) {
  const u = result?.usage || result?.body?.usage || null
  if (!u) return null
  return {
    input_tokens: Number(u.input_tokens) || 0,
    output_tokens: Number(u.output_tokens) || 0,
    cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
  }
}

function hopError(result) {
  const body = result?.body
  const err = body?.error && typeof body.error === 'object' ? body.error : null
  const status = Number(result?.status) >= 400 ? Number(result.status) : 502
  return {
    status,
    code: err?.code || err?.type || (result?.transportError ? 'slot_worker_unreachable' : 'agent_upstream_error'),
    message:
      err?.message ||
      (result?.transportError ? '槽位 worker 无法连接' : typeof body === 'string' ? body : 'agent slot returned an error'),
  }
}

export async function handleAgentProtocol({
  agent,
  req,
  res,
  protocol,
  ctx,
  inbound,
  logBag,
  stats,
  json,
  writeSSEHeaders,
  routing = {},
  projectRoot,
  cfg = null,
  stickyRouter = null,
  keyScope = null,
  ownerScope = null,
  pinVmId = undefined,
  model = '',
  requestStartedAt = Date.now(),
  cliMode = 'interactive',
  ops = {},
}) {
  const label = AGENT_LABEL[agent] || agent
  logBag.via = cliMode === 'print' ? `agent-print:${agent}` : `agent-tui:${agent}`
  logBag.cli_mode = cliMode
  logBag.attempt_count = 0
  const requestedModel = String(model || ctx.body?.model || '').trim()
  let converted
  try {
    // portable_history: a conversation that moved here from another channel (stored-item
    // references, hosted tool items, foreign reasoning) still converts; the slot's CLI
    // holds its own history and never replays upstream item ids.
    converted = toClaudeMessages(
      protocol,
      { ...ctx.body, model: requestedModel },
      { rewrite: false, model_map: false, portable_history: true },
    )
  } catch (error) {
    if (!error?.body?.error) throw error
    stats.errors++
    logBag.error_code = error.code || error.body.error.code || 'invalid_request'
    logBag.error_message = error.body.error.message || null
    return json(res, error.status || 400, error.body)
  }
  const claudeBody = withDefaultEffort({ ...converted.claude, model: requestedModel }, routing?.inference?.agents?.[agent])
  const stream = isClientStream(inbound || ctx.body, req.headers) && ctx.body?.stream !== false
  logBag.stream = stream
  stats.requests++
  stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
  stats.convert++

  const scope = keyScope || keyScopeFromRequest(req)
  const owner = ownerScope || ownerScopeFromRequest(req)
  const pin = pinVmId === undefined ? pinnedVmIdFromRequest(req) : pinVmId
  const platform = STICKY_PLATFORM[agent]
  const stickyKeys = stickyRouter?.collectPoolKeys?.(req, inbound || ctx.body || {}, { platform }) || []
  const sessionKey = stickyRouter?.extractPoolKey?.(req, inbound || ctx.body || {}, { platform }) || stickyKeys[0] || null
  const bound = sessionKey ? stickyRouter?.resolve?.(sessionKey) : null
  const callerSession = String(extractCallerSession({ inbound: inbound || {}, body: ctx.body || {}, headers: req.headers }) || '')
  if (!logBag.session_id && callerSession) logBag.session_id = sessionIdForLog(callerSession)
  const sessionId = callerSession || sessionKey || ''
  // The conversation the slot's CLI holds: what the request log's sessions
  // (活跃 Session, 进行中) group by. Without a caller session, the content
  // names it, as the worker keys its live processes.
  logBag.outbound_session_id = sessionIdForLog(sessionId || conversationKey(agent, ctx.body))

  const controller = new AbortController()
  const onGone = () => controller.abort()
  req?.once?.('aborted', onGone)
  res?.once?.('close', onGone)
  const excluded = new Set()
  const timeoutMs = cfg?.limits?.upstream_timeout_ms ?? 600_000
  const idleTimeoutMs = resolveStreamIdleTimeoutMs(routing, cfg)
  const stream_ = ops.streamGoWorker || streamGoWorker
  const ensure = ops.ensureRustKernel || ensureRustKernel
  const refreshModels = ops.refreshAgyModels || refreshAgyModels
  // Bytes to a streaming caller while the slot's CLI starts and thinks: the
  // first once the queue delay has passed (a failure sooner still answers
  // with its own status, and may move to another slot), then one each
  // interval. A proxy in front closes a request that sends nothing for long
  // (Cloudflare: 524 after 100 s), and an agent's turn can think for minutes.
  const keepaliveMs = Number(routing?.failover?.stream_keepalive_ms ?? cfg?.limits?.stream_keepalive_ms ?? 15_000)
  // an Anthropic stream is written as the worker's lines: a ping goes between
  // events only
  let midEvent = false
  const keepalive =
    stream && keepaliveMs > 0
      ? (ops.createDownstreamKeepalive || createDownstreamKeepalive)({
          intervalMs: keepaliveMs,
          userAgent: req.headers?.['user-agent'] || '',
          protocol,
          write: (chunk) => {
            if (midEvent || res.writableEnded || res.destroyed) return
            if (!res.headersSent) writeSSEHeaders(res)
            res.write(chunk)
          },
        })
      : null
  keepalive?.armAfter(queueKeepaliveDelayMs(routing, cfg?.limits?.queue_keepalive_delay_ms))
  const writeSseError = (body) => {
    if (protocol === 'anthropic.messages') {
      res.write(`${midEvent ? '\n' : ''}event: error\ndata: ${JSON.stringify(body)}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify(body)}\n\n`)
      if (protocol !== 'openai.responses') res.write('data: [DONE]\n\n')
    }
    midEvent = false
  }
  // An error before any answer: its status, or (the stream's keepalive already
  // out) an error event in the caller's protocol.
  const fail = (status, code, message) => {
    keepalive?.stop()
    const body = errorBody(protocol, status, code, message)
    if (!res.headersSent) return json(res, agentClientStatus(protocol, status), body)
    if (res.writableEnded) return undefined
    writeSseError(body)
    return res.end()
  }
  const labelled = (message) => (/^(codex|agy|antigravity)\b/i.test(String(message)) ? String(message) : `${label}: ${message}`)
  let last = null
  let lastVm = null
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const vms = (ops.listVms || listVms)(projectRoot)
      const picked = orderAgentSlots(vms, {
        agent,
        model: requestedModel,
        pin,
        boundVmId: bound?.vmId || null,
        excluded,
        scope,
        owner,
      })
      if (!picked.ids.length) {
        if (last) break
        const [status, message, code] = noSlotMessage(agent, picked, requestedModel, vms)
        stats.errors++
        logBag.error_code = code || picked.error || 'no_agent_slot'
        logBag.error_message = message
        return fail(status, logBag.error_code, message)
      }
      const vmId = picked.ids[0]
      const raw = getVm(projectRoot, vmId)
      const exec = raw ? slotExec(projectRoot, raw) : null
      if (!exec) {
        excluded.add(vmId)
        continue
      }
      lastVm = vmId
      logBag.vm_id = vmId
      logBag.attempt_count = attempt + 1
      inflight.set(vmId, (inflight.get(vmId) || 0) + 1)
      let state = null
      if (protocol === 'openai.chat') state = createOpenAIChatStreamState(requestedModel, vmId)
      else if (protocol === 'openai.completions') state = createOpenAICompletionStreamState(requestedModel, vmId)
      else if (protocol === 'openai.responses')
        state = createResponsesStreamState(requestedModel, vmId, converted.responseTools)
      let committed = false
      const hop = () =>
        stream_({
          exec,
          envelope: {
            body: { ...claudeBody, stream: true },
            stream: true,
            ...(sessionId ? { session_id: sessionId } : {}),
            agent,
            cli_mode: cliMode,
          },
          routing,
          signal: controller.signal,
          timeoutMs,
          idleTimeoutMs,
          onCommit: () => {
            committed = true
            if (stream && !res.headersSent) writeSSEHeaders(res)
          },
          onEvent: async (line) => {
            if (!stream) return
            if (String(line).includes(HEADERS_EVENT)) return
            if (protocol === 'anthropic.messages') {
              if (!res.headersSent) writeSSEHeaders(res)
              res.write(String(line).endsWith('\n') ? String(line) : String(line) + '\n')
              midEvent = String(line).trim() !== ''
              keepalive?.observeLine(String(line))
              return
            }
            const chunks =
              protocol === 'openai.chat'
                ? claudeSSELineToOpenAIChatChunks(line, state)
                : protocol === 'openai.completions'
                  ? claudeSSELineToOpenAICompletionChunks(line, state)
                  : claudeSSELineToResponsesEvents(line, state)
            if (!chunks?.length) return
            if (!res.headersSent) writeSSEHeaders(res)
            for (const chunk of chunks) {
              const event = protocol === 'openai.responses' ? `event: ${chunk.type}\n` : ''
              res.write(`${event}data: ${JSON.stringify(chunk)}\n\n`)
            }
            keepalive?.observeLine(String(line))
          },
        })
      let result
      try {
        result = await hop()
        if (!committed && agentWorkerDown(result) && !controller.signal.aborted) {
          // The slot's worker is not up (slot restarted, first request after
          // start): bring it up and try once more before moving on.
          const up = await ensure(exec, { allowMissingCredential: true, timeoutMs: 30_000 })
          if (up?.ok) result = await hop()
        }
      } catch (error) {
        result = { ok: false, status: 0, transportError: true, body: { error: { message: String(error?.message || error) } } }
      } finally {
        const n = (inflight.get(vmId) || 1) - 1
        if (n > 0) inflight.set(vmId, n)
        else inflight.delete(vmId)
      }
      last = result
      if (agent === 'codex' && result?.headers) {
        try {
          persistCodexUsage(projectRoot, vmId, { headers: result.headers })
        } catch {}
      }
      // agy's plan, read off its welcome screen when the session started
      if (agent === 'agy' && result?.headers?.['x-agy-plan']) {
        try {
          persistAgyPlan(projectRoot, vmId, result.headers['x-agy-plan'])
        } catch {}
      }
      logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
        ? Math.max(0, result.firstTokenAt - requestStartedAt)
        : (result?.ttftMs ?? null)
      logBag.first_byte_ms = Number.isFinite(result?.firstByteAt)
        ? Math.max(0, result.firstByteAt - requestStartedAt)
        : (result?.firstByteMs ?? null)
      logBag.generation_ms = result?.generationMs ?? null
      if (controller.signal.aborted && !result?.ok) {
        logBag.final_state = 'cancelled'
        return res.headersSent ? res.end() : undefined
      }
      if (result?.ok) {
        const usage = usageOf(result)
        logBag.usage = usage || { input_tokens: 0, output_tokens: 0 }
        logBag.input_tokens = usage?.input_tokens ?? null
        logBag.output_tokens = usage?.output_tokens ?? null
        logBag.cache_read_tokens = usage?.cache_read_input_tokens ?? null
        logBag.cache_creation_tokens = usage?.cache_creation_input_tokens ?? null
        logBag.upstream_model = result.model || requestedModel
        logBag.final_state = result.terminalState || 'verified'
        logBag.stop_reason = result.stopReason || null
        if (sessionKey && stickyRouter?.bind) {
          for (const key of stickyKeys.length ? stickyKeys : [sessionKey]) {
            try {
              stickyRouter.bind(key, { accountId: vmId, vmId })
            } catch {}
          }
        }
        if (stream) {
          if (!res.headersSent) writeSSEHeaders(res)
          // as the Claude path ends an OpenAI-shaped stream
          if (protocol !== 'anthropic.messages') res.write('data: [DONE]\n\n')
          return res.end()
        }
        const message = result.body
        const output =
          protocol === 'openai.chat'
            ? fromClaudeToOpenAIChat(message, requestedModel, vmId, converted.mode)
            : protocol === 'openai.completions'
              ? fromClaudeToOpenAICompletions(message, requestedModel)
              : protocol === 'openai.responses'
                ? fromClaudeToResponses(message, requestedModel, vmId, converted.mode, converted.responseTools)
                : message
        return json(res, 200, output)
      }
      if (committed) {
        // Part of the answer is out: end it with an error event in the caller's protocol.
        keepalive?.stop()
        const err = hopError(result)
        stats.errors++
        logBag.error_code = err.code
        logBag.error_message = err.message
        logBag.upstream_status = result?.status || 0
        logBag.final_state = 'incomplete'
        if (!res.headersSent) writeSSEHeaders(res)
        writeSseError(errorBody(protocol, err.status, err.code, err.message))
        return res.end()
      }
      if (errorCodeOf(result) === MODEL_NOT_SUPPORTED) {
        // The slot's account does not have the model (agy says so in its log,
        // or answers so in -p): its saved list is old. Read it again, so this
        // and later requests go where the model is, and try another slot.
        if (agent === 'agy') {
          const vm = vms.find((v) => v.id === vmId) || raw
          try {
            await Promise.race([
              refreshModels(projectRoot, vm, { timeoutMs: MODELS_REFRESH_MS }),
              new Promise((resolve) => setTimeout(resolve, MODELS_REFRESH_MS + 1000).unref?.()),
            ])
          } catch {}
        }
        if (pin) break
        excluded.add(vmId)
        continue
      }
      if (pin || !agentRetryable(result)) break
      excluded.add(vmId)
      if (bound?.vmId === vmId) {
        for (const key of stickyKeys.length ? stickyKeys : [sessionKey]) stickyRouter?.unbind?.(key)
      }
    }
  } finally {
    req?.off?.('aborted', onGone)
    res?.off?.('close', onGone)
    keepalive?.stop()
  }
  const err = hopError(last)
  let message = labelled(err.message)
  if (err.code === MODEL_NOT_SUPPORTED) {
    // the models the family's slots list now (read again above)
    const [, list] = modelListMessage(agent, requestedModel, (ops.listVms || listVms)(projectRoot))
    message = `${message}；${list}`
  }
  stats.errors++
  logBag.error_code = err.code
  logBag.error_message = message
  logBag.upstream_status = last?.status || 0
  logBag.vm_id = lastVm
  logBag.final_state = 'error'
  return fail(err.status, err.code, message)
}
