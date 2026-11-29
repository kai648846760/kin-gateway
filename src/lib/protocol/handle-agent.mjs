/**
 * Agent-slot hop: gpt-* on Codex slots and gemini-* / agy/<model> on agy slots,
 * each answered by the vendor's own CLI in its interactive mode inside the slot
 * (kin-worker agent-tui). The slot's kin-worker speaks Anthropic Messages for
 * them as it does for Claude Code, so this path converts the caller's protocol
 * to Messages and back exactly as the Claude path does; only slot choice,
 * logging and billing are its own. Text only: the caller's tools, images and
 * tool results are refused by the worker with a 400.
 */
import { resolveStreamIdleTimeoutMs } from '../core/config.mjs'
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

const AGENT_LABEL = { codex: 'Codex', agy: 'agy (Antigravity)' }
const STICKY_PLATFORM = { codex: 'openai', agy: 'google' }
const MAX_ATTEMPTS = 3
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
export function orderAgentSlots(vms, { agent, pin = null, boundVmId = null, excluded = new Set(), scope = null, owner = null } = {}) {
  const kind = kindOf(agent)
  const same = (vms || []).filter((vm) => normalizeVmKind(vm).kind === kind)
  if (pin) {
    const vm = (vms || []).find((v) => v.id === pin)
    if (!vm || normalizeVmKind(vm).kind !== kind) return { error: 'platform_mismatch', ids: [] }
    if (scope && !keyAllowsVm(scope, vm)) return { error: 'key_group_mismatch', ids: [] }
    if (excluded.has(vm.id)) return { error: 'candidates_exhausted', ids: [] }
    const block = agentSlotBlock(vm)
    return block ? { error: block, ids: [], blocked: { [vm.id]: block } } : { ids: [vm.id] }
  }
  const allowed = same.filter((vm) => (!scope || keyAllowsVm(scope, vm)) && (!owner || vmMatchesOwnerScope(vm, owner)))
  if (!allowed.length) return { error: same.length ? 'key_group_mismatch' : 'no_slot', ids: [] }
  const blocked = {}
  const ready = []
  for (const vm of allowed) {
    if (excluded.has(vm.id)) continue
    const why = agentSlotBlock(vm)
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
            : 'api_error'
  return protocol === 'anthropic.messages'
    ? { type: 'error', error: { type, code, message } }
    : { error: { type, code, message } }
}

function noSlotMessage(agent, picked) {
  const name = AGENT_LABEL[agent] || agent
  switch (picked.error) {
    case 'platform_mismatch':
      return [400, `固定的槽位不是 ${name} 槽位`]
    case 'key_group_mismatch':
      return [403, `此密钥不能使用 ${name} 槽位`]
    case 'no_slot':
      return [503, `没有 ${name} 槽位：在面板新建一个并在槽位终端登录`]
    case 'not_signed_in':
      return [503, `${name} 槽位还没有登录：在面板打开该槽位的「终端登录」`]
    case 'not_running':
      return [503, `${name} 槽位未运行`]
    case 'no_ready_slot': {
      const reasons = Object.values(picked.blocked || {})
      if (reasons.length && reasons.every((r) => r === 'not_signed_in'))
        return [503, `${name} 槽位都还没有登录：在面板打开槽位的「终端登录」`]
      return [503, `没有可调度的 ${name} 槽位（未运行、未登录或已停用）`]
    }
    default:
      return [503, `没有可用的 ${name} 槽位`]
  }
}

/** Whether a failed hop may move to another slot (nothing was sent to the caller). */
function retryable(result) {
  if (!result) return true
  if (result.transportError) return true
  const status = Number(result.status) || 0
  return status === 0 || status === 401 || status === 403 || status === 429 || status >= 500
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
  ops = {},
}) {
  const label = AGENT_LABEL[agent] || agent
  logBag.via = `agent-tui:${agent}`
  logBag.cli_mode = 'interactive'
  logBag.attempt_count = 0
  const requestedModel = String(model || ctx.body?.model || '').trim()
  let converted
  try {
    converted = toClaudeMessages(protocol, { ...ctx.body, model: requestedModel }, { rewrite: false, model_map: false })
  } catch (error) {
    if (!error?.body?.error) throw error
    stats.errors++
    logBag.error_code = error.code || error.body.error.code || 'invalid_request'
    logBag.error_message = error.body.error.message || null
    return json(res, error.status || 400, error.body)
  }
  const claudeBody = { ...converted.claude, model: requestedModel }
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

  const controller = new AbortController()
  const onGone = () => controller.abort()
  req?.once?.('aborted', onGone)
  res?.once?.('close', onGone)
  const excluded = new Set()
  const timeoutMs = cfg?.limits?.upstream_timeout_ms ?? 600_000
  const idleTimeoutMs = resolveStreamIdleTimeoutMs(routing, cfg)
  const stream_ = ops.streamGoWorker || streamGoWorker
  const ensure = ops.ensureRustKernel || ensureRustKernel
  let last = null
  let lastVm = null
  try {
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const vms = (ops.listVms || listVms)(projectRoot)
      const picked = orderAgentSlots(vms, { agent, pin, boundVmId: bound?.vmId || null, excluded, scope, owner })
      if (!picked.ids.length) {
        if (last) break
        const [status, message] = noSlotMessage(agent, picked)
        stats.errors++
        logBag.error_code = picked.error || 'no_agent_slot'
        logBag.error_message = message
        return json(res, status, errorBody(protocol, status, logBag.error_code, message))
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
            cli_mode: 'interactive',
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
          },
        })
      let result
      try {
        result = await hop()
        if (!committed && result?.transportError && !controller.signal.aborted) {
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
      logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
        ? Math.max(0, result.firstTokenAt - requestStartedAt)
        : (result?.ttftMs ?? null)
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
      if (committed || res.headersSent) {
        // Part of the answer is out: end it with an error event in the caller's protocol.
        const err = hopError(result)
        stats.errors++
        logBag.error_code = err.code
        logBag.error_message = err.message
        logBag.upstream_status = result?.status || 0
        logBag.final_state = 'incomplete'
        if (!res.headersSent) writeSSEHeaders(res)
        if (protocol === 'anthropic.messages') {
          res.write(`event: error\ndata: ${JSON.stringify(errorBody(protocol, err.status, err.code, err.message))}\n\n`)
        } else {
          res.write(`data: ${JSON.stringify(errorBody(protocol, err.status, err.code, err.message))}\n\n`)
          if (protocol !== 'openai.responses') res.write('data: [DONE]\n\n')
        }
        return res.end()
      }
      if (pin || !retryable(result)) break
      excluded.add(vmId)
      if (bound?.vmId === vmId) {
        for (const key of stickyKeys.length ? stickyKeys : [sessionKey]) stickyRouter?.unbind?.(key)
      }
    }
  } finally {
    req?.off?.('aborted', onGone)
    res?.off?.('close', onGone)
  }
  const err = hopError(last)
  stats.errors++
  logBag.error_code = err.code
  logBag.error_message = err.message
  logBag.upstream_status = last?.status || 0
  logBag.vm_id = lastVm
  logBag.final_state = 'error'
  return json(res, err.status, errorBody(protocol, err.status, err.code, `${label}: ${err.message}`))
}
