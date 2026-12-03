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
import { agyGroupFor, agyQuotaExhaustedUntil, persistAgyPlan, refreshAgyModels } from '../vm/agy-quota.mjs'
import {
  ACTIVE_SCHEDULE_LEVEL,
  compareResetProximity,
  isActiveVm,
  resolveCredentialScheduleLevel,
} from '../pool/credential-weight.mjs'
import { parseResetMs } from '../pool/quota-window.mjs'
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
import { getVm, listVms, markUnschedulable, persistCodexUsage } from '../vm/vm-registry.mjs'
import { normalizeVmKind } from '../vm/vm-kind.mjs'
import { slotExec } from '../vm/slot-runtime.mjs'
import { keyAllowsVm, keyScopeFromRequest } from '../admin/key-scope.mjs'
import { ownerScopeFromRequest, pinnedVmIdFromRequest, vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import { extractCallerSession } from '../identity/identity-rewrite.mjs'
import { firstNonEmptyEffort, isEmptyEffortValue, sessionIdForLog } from './log-fields.mjs'
import { streamGoWorker } from '../transport/go-worker-client.mjs'
import { ensureRustKernel } from '../transport/rust-kernel-supervisor.mjs'
import { createDownstreamKeepalive } from './stream-keepalive.mjs'

const AGENT_LABEL = { codex: 'Codex', agy: 'Antigravity' }
const STICKY_PLATFORM = { codex: 'openai', agy: 'google' }
const MAX_ATTEMPTS = 3
/** The slot CLI's answer to a model its account does not have (agent-tui, agy -p). */
const MODEL_NOT_SUPPORTED = 'model_not_supported'
/** Antigravity refused the slot's account (agy's eligibility check; agent-tui and agy -p). */
const ACCOUNT_INELIGIBLE = 'account_ineligible'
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
 * 槽位额度下次重置的时间（毫秒）：Codex 取 7D 窗口，Antigravity 取该模型所在额度组；未知为 null。
 */
export function agentResetMs(vm, model = '', now = Date.now()) {
  const kind = normalizeVmKind(vm).kind
  let at = null
  if (kind === 'codex') at = vm?.reset_7d ?? vm?.codex_usage?.quota?.reset_7d ?? null
  else if (kind === 'agy') at = agyGroupFor(vm?.agy_quota?.groups || vm?.agy?.quota?.groups, model)?.reset_at ?? null
  const ms = parseResetMs(at)
  return Number.isFinite(ms) && ms > now ? ms : null
}

/** 和 Claude 槽同一套级别：设为活跃 > 手动级别 / 临近重置的自动级别。 */
export function agentScheduleLevel(vm, resetMs) {
  if (isActiveVm(vm?.id)) return ACTIVE_SCHEDULE_LEVEL
  return resolveCredentialScheduleLevel({ manualLevel: vm?.schedule_level_manual ?? null, resetAt: resetMs }).level
}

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
  // The conversation's bound slot first (its CLI holds the conversation), then
  // as the Claude pool ranks: the slot set as active, the level (manual, or
  // nearer the reset), the soonest reset inside a level, the least busy.
  const now = Date.now()
  const rank = new Map(
    ready.map((vm) => {
      const resetMs = agentResetMs(vm, model, now)
      return [vm.id, { resetMs, level: agentScheduleLevel(vm, resetMs), tie: Math.random() }]
    }),
  )
  ready.sort((a, b) => {
    if (a.id === boundVmId) return -1
    if (b.id === boundVmId) return 1
    const ra = rank.get(a.id)
    const rb = rank.get(b.id)
    return (
      rb.level - ra.level ||
      compareResetProximity(ra.resetMs, rb.resetMs) ||
      (inflight.get(a.id) || 0) - (inflight.get(b.id) || 0) ||
      ra.tie - rb.tie
    )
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

const AGENT_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])

/**
 * 调用方用 OpenAI 协议点名的思考强度，原样交给 Codex / Antigravity 槽位。
 * 转成 Claude 请求时它会变成 thinking 预算，worker 再按预算反推档位：max 会被读成
 * xhigh，ultra 不在预算表里会退回 medium（Responses 协议还会直接 400）。
 * 所以这里取原值写进 output_config.effort，由 worker 按槽位所用 CLI 的档位处理。
 */
export function agentRequestedEffort(protocol, body) {
  if (!body || typeof body !== 'object') return ''
  let raw
  if (protocol === 'openai.chat' || protocol === 'openai.completions') {
    raw = firstNonEmptyEffort(body.reasoning_effort, body.reasoning?.effort)
  } else if (protocol === 'openai.responses') {
    raw = firstNonEmptyEffort(body.reasoning?.effort, body.reasoning_effort)
    const input = Array.isArray(body.input) ? body.input : Array.isArray(body.messages) ? body.messages : []
    for (const item of input) {
      if (item?.type === 'configuration_update' && !isEmptyEffortValue(item.reasoning?.effort)) {
        raw = item.reasoning.effort
      }
    }
  }
  const level = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return AGENT_EFFORTS.has(level) ? level : ''
}

/** 把调用方点名的强度写进转换后的请求（关闭思考的请求不动）。 */
export function withAgentEffort(claudeBody, protocol, body) {
  const effort = agentRequestedEffort(protocol, body)
  const thinking = claudeBody?.thinking?.type
  if (!effort || thinking === 'disabled' || thinking === 'between_tools') return claudeBody
  return { ...claudeBody, output_config: { ...(claudeBody.output_config || {}), effort } }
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
  const usage = {
    input_tokens: Number(u.input_tokens) || 0,
    output_tokens: Number(u.output_tokens) || 0,
    cache_read_input_tokens: Number(u.cache_read_input_tokens) || 0,
    cache_creation_input_tokens: Number(u.cache_creation_input_tokens) || 0,
  }
  const calls = usageCallsOf(u)
  if (calls) usage.calls = calls
  return usage
}

/**
 * 一轮里每次上游调用各自的用量（worker 的 usage.kin_calls：[未缓存输入, 缓存读, 输出]）。
 * Codex / Antigravity 一轮常调用模型多次，长上下文价按单次调用的提示长度判断，
 * 不能按整轮加总判断。两次以上才有意义，否则 null。
 */
export function usageCallsOf(usage) {
  const raw = usage?.kin_calls
  if (!Array.isArray(raw) || raw.length < 2) return null
  const calls = []
  for (const row of raw) {
    if (!Array.isArray(row)) return null
    const [input, cacheRead, output] = row.map((n) => Math.max(0, Number(n) || 0))
    calls.push({ input_tokens: input, cache_read_input_tokens: cacheRead, output_tokens: output })
  }
  return calls
}

/** 发给 Anthropic 协议调用方前去掉网关内部的 kin_calls。 */
export function withoutKinCalls(message) {
  if (!message?.usage || !('kin_calls' in message.usage)) return message
  const { kin_calls: _, ...usage } = message.usage
  return { ...message, usage }
}

export function publicAgentSseLine(line) {
  const text = String(line)
  if (!text.includes('"kin_calls"') || !text.startsWith('data:')) return text
  try {
    const event = JSON.parse(text.slice(5))
    let next = event
    if (event?.usage && 'kin_calls' in event.usage) next = withoutKinCalls(event)
    if (next?.message?.usage && 'kin_calls' in next.message.usage) {
      next = { ...next, message: withoutKinCalls(next.message) }
    }
    return next === event ? text : `data: ${JSON.stringify(next)}`
  } catch {
    return text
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
  const claudeBody = withDefaultEffort(
    withAgentEffort({ ...converted.claude, model: requestedModel }, protocol, ctx.body),
    routing?.inference?.agents?.[agent],
  )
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
              const text = publicAgentSseLine(line)
              res.write(text.endsWith('\n') ? text : text + '\n')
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
        logBag.usage_calls = usage?.calls || null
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
        const message = withoutKinCalls(result.body)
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
      if (errorCodeOf(result) === ACCOUNT_INELIGIBLE) {
        // Google refused the slot's account (agy: "Eligibility check failed",
        // by the exit's country as a rule): every request there fails the
        // same way, so the slot leaves scheduling until its proxy is rebound
        // or an operator turns it on again. The request moves on (403).
        try {
          ;(ops.markUnschedulable || markUnschedulable)(projectRoot, vmId, ACCOUNT_INELIGIBLE, {
            message: String(result?.body?.error?.message || '').slice(0, 300),
          })
        } catch {}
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
