/**
 * /v1 protocol handler. URLs, auth, and response envelopes stay with the
 * server wiring; this factory owns convert → pool → Go/Rust hop → client.
 */
import { applyIntercept } from '../core/intercept.mjs'
import { CLI_CALLS_PER_REPORT_MAX } from '../admin/cli-calls.mjs'
import { resolveStreamIdleTimeoutMs, inboundBodyLimit, queueKeepaliveDelayMs } from '../core/config.mjs'
import { applyEagerToolStreaming } from './eager-tool-streaming.mjs'
import { validateBetweenToolsThinking, validateToolChoice, getCapabilities } from './model-policy.mjs'
import { ToolResultPruneCache, dshPruneScope } from './tool-result-prune-cache.mjs'
import {
  refusalAuditIdentity,
  refusalGuardPolicy,
  refusalPreview,
  refusalSessionId,
  riskPrincipal,
  thirdPartyClientHop,
  THIRD_PARTY_SESSION_BLOCKED_SUFFIX,
  THIRD_PARTY_SESSION_REASON,
} from '../core/refusal-guard.mjs'
import { RefusalGuardsRepo } from '../db/repos/refusal-guards-repo.mjs'
import { RefusalDeviceBlocksRepo } from '../db/repos/refusal-device-blocks-repo.mjs'
import { RefusalSessionBlocksRepo } from '../db/repos/refusal-session-blocks-repo.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { findAccount } from '../admin/panel-api.mjs'
import { makeApiKeyGateError } from '../admin/api-keys.mjs'
import { readJevConfig, scopeAccountFromVm } from './jev-intercept.mjs'
import { blockLogDetails, observeUpstreamRisk, runProtocolIntercept, upstreamRiskClientError } from './intercept-gate.mjs'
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
  createClaudeMessageAssembler,
  applyClaudeSSELineToMessage,
} from './convert.mjs'
import { sanitizeInboundBody, defaultSeedPolicy, callerAutoCompactWindow } from './seed-policy.mjs'
import { fingerprintRequest } from './client-fingerprint.mjs'
import { validateOfficialModel } from './models.mjs'
import { handleCodexImages, handleCodexProtocol, handleCodexSearch } from './handle-codex.mjs'
import { handleAgentProtocol } from './handle-agent.mjs'
import { agentDriver } from '../vm/slot-engine.mjs'
import { codexDriver, isClaudeVm } from '../vm/vm-kind.mjs'
import { slotAllowsModel } from '../pool/slot-model-gate.mjs'
import { isMultipartFormData, normalizeImageEditBody } from './image-edit-multipart.mjs'
import { readRawBody } from '../http/respond.mjs'
import {
  classifyInboundFamily,
  claudeCodeOnlyError,
  claudeCodeOnlyFromRouting,
  detectProxiedOfficialCcFromRouting,
  familyVerdictForLog,
  isClaudeDesktopConnectionProbe,
} from '../identity/cc-family.mjs'
import { disjointOpenaiUsage } from './openai-usage.mjs'
import { costColumnsFromUsage } from '../admin/pricing.mjs'
import { detectInboundPlatform } from './platform-detect.mjs'
import { canonicalImageToolModel } from './image-tool-models.mjs'
import { imageModelAnswer, imageModelStreamError, imagesRequestFromTurn } from './image-model-bridge.mjs'
import { normalizeCodexRouting } from './codex-route.mjs'
import { applyCodexInboundModelRewrite } from './codex-model-mapping.mjs'
import { hasClaudeCode1mSuffix } from './context-1m.mjs'
import {
  DEFAULT_HEALTH_PROBE,
  isHealthRealBypass,
  isHealthShape,
  synthesizeProtocolResponse,
  formatHealthSse,
  healthUnavailableError,
} from '../admin/health-probe.mjs'
import {
  apiScheduleScope,
  resolveInferenceBackend,
  runApiInference,
  validateApiOpenAIRequest,
} from '../pool/api-protocol.mjs'
import { classifyClaudeRequestPurpose, prepareClassifierBody, classifierRequestSummary } from './request-purpose.mjs'
import { agentSummarySession } from './agent-summary.mjs'
import { summarizeBody, redactHeaders, presentedApiKeyForLog } from '../admin/request-log.mjs'
import { loggedReasoningEffort } from './thinking.mjs'
import { reasoningEffortOf, sessionIdForLog } from './log-fields.mjs'
import { ownerScopeFromRequest, pinnedVmIdFromRequest, vmMatchesOwnerScope } from '../admin/resource-owner.mjs'
import {
  applyVmPool,
  keyAllowsVm,
  keyScopeFromRequest,
  keyTierPolicyFromRecord,
  vmGroupType,
  vmPoolDenial,
} from '../admin/key-scope.mjs'
import { keyModelError } from '../admin/key-models.mjs'
import {
  resolveCliMode,
  resolveInferenceEngine,
} from '../vm/slot-engine.mjs'
import { readJsonParsedCached } from '../vm/vm-file.mjs'
import {
  makeError,
  mapUpstreamError,
  rewritePoolErrorForClient,
  validateRequestBody,
  mapModelError,
  isClientCancelledResult,
  isIncompleteAssistantMessage,
  finalizeAssembledAssistantHop,
  mergeAssembledAssistantHop,
  incompleteAssistantClientError,
  ErrorType,
  ErrorCode,
} from '../core/errors.mjs'
import { resolveWorkspaceMode } from './workspace-mode.mjs'
import { officialMessagesBody } from './anthropic-messages.mjs'
import { prepareOutboundEnvelope } from './outbound-attempt.mjs'
import { repairAnthropicRequest } from '../pool/upstream-error-policy.mjs'
import { loadVmIdentity } from '../identity/vm-identity.mjs'
import {
  subagentRootSession,
  extractCallerSession,
  extractFirstUserIdentity,
  outboundSessionMode,
  resolveInboundIdentity,
  resolveSeatIdentity,
  resolveOutboundSessionId,
  sessionIdFromOutboundBody,
  sessionContextDiscriminator,
} from '../identity/identity-rewrite.mjs'
import {
  clientIp,
  childDeclaredWithoutParent,
  explicitParentSessionId,
  isParentSessionCompanion,
  isShortProbeRequest,
  scopeStickyKey,
} from '../pool/sticky-router.mjs'
import {
  BatchGroups,
  batchGroupAppliesToKey,
  batchGroupKey,
  batchMemberSeatKey,
  mergeBatchGroupConfig,
} from '../pool/batch-group.mjs'
import { createDownstreamKeepalive } from './stream-keepalive.mjs'
import {
  buildAnthropicSseError,
  buildRetryableTruncationError,
  createAnthropicSseErrorRemapper,
  createAnthropicStreamTracker,
  isRecoverableTruncation,
  truncationReason,
} from './stream-truncation.mjs'
import {
  applyCacheTtlToUsage,
  enforceCacheTtlOrder,
  fillMissingCacheTtl,
  cacheBreakpointsFromRoutingFile,
  pinConversationCacheTtl,
  resolveCacheTtl,
} from './cache-ttl.mjs'
import {
  confirmCachePrefix,
  describeCacheContinuity,
  formatCacheBreak,
  peekInterceptSession,
  prepareCachePrefix,
} from './cache-prefix.mjs'
import { createIssuedToolReplay } from './issued-tool-replay.mjs'
import { createIssuedToolStream } from './issued-tool-stream.mjs'
import { createRequestBodyContext, shallowCopyBody } from './request-body-context.mjs'
import { jevInterceptSessionCache } from './jev-intercept.mjs'
import { dispatchStreamInference } from '../transport/kernel-router.mjs'
import { syncClaudeKernelConfigsFromFile } from '../transport/rust-kernel-supervisor.mjs'
import { ensureWorkerCredential } from '../transport/go-worker-client.mjs'
import { formatPoolSelectionSummary } from '../pool/pool-scheduler.mjs'
import { extraHeadersFromLimitError, isAccountQuotaExhausted } from '../pool/quota-window.mjs'
import { filterThinkingForAccount, recordThinkingOwners, thinkingOwners as defaultThinkingOwners } from '../pool/thinking-owner.mjs'
import { getVm, listVms } from '../vm/vm-registry.mjs'
import { credentialModeFromOauth, isApiKeyMode } from '../oauth/credential-mode.mjs'
import {
  prepareAnthropicRequest,
  enforceCacheLimit,
  rewriteToolNames,
  scrubUpstreamClientBody,
  toStandardAnthropicBody,
  composeToolNames,
  restoreToolNames,
  restoreToolNamesInSSELine,
  wantsFastMode,
} from './anthropic-policy.mjs'
import { materializeRemoteImageSources, validateImageDimensions } from './images.mjs'
import { applyMinMaxTokens } from './min-max-tokens.mjs'
import { detectWarmupIntercept, formatWarmupSse, warmupMockMessage } from './warmup-intercept.mjs'
import { queueAllowedByHeaders } from './queue-hint.mjs'

/**
 * Which upstream refusals end the caller session. Claude Code's auto-mode
 * classifier is a side request judging one tool action: its refusal stays on
 * that request. The main conversation carries the same transcript, so a real
 * violation still ends the session the first time the conversation itself is
 * refused.
 */
export function refusalSessionBlockDecision(reason, classifier = null) {
  if (reason !== 'upstream:usage_policy' && reason !== 'upstream:flagged_session') return { block: false }
  if (classifier?.purpose === 'auto_mode_classifier') return { block: false, skipped: 'auto_mode_classifier' }
  return { block: true }
}

/**
 * 套餐门控放行后,这次请求归属的套餐:归属键(「套餐 id」或「套餐 id#n」)+ 那个套餐此刻的
 * 模型系数表。日志行按自己的 model 从系数表里取系数写进 usage_logs.plan_weight,
 * 之后改系数不影响这条请求。
 */
export function planAttributionOf(planGate) {
  if (!planGate?.plan) return null
  return { plan_id: planGate.plan_key || planGate.plan.id, plan_weights: planGate.plan.model_weights || null }
}

function authenticatedTenant(req) {
  if (req.apiKeyRecord?.id != null) return `key:${req.apiKeyRecord.id}`
  if (req.apiKeyKind === 'master') return 'master'
  if (req.panelUserId != null) return `panel-id:${req.panelUserId}`
  if (req.panelUser) return `panel-user:${req.panelUser}`
  return ''
}

export function createHandleProtocol(deps) {
  const issuedTools = createIssuedToolReplay()
  const json = (...args) => deps.json(...args)
  const writeSSEHeaders = (...args) => deps.writeSSEHeaders(...args)
  const readBody = (...args) => deps.readBody(...args)
  const requireAuth = (...args) => deps.requireAuth(...args)
  const cfg = deps.cfg
  const requestLog = deps.requestLog
  const stickyRouter = deps.stickyRouter
  const getBatchGroups = () =>
  (deps.batchGroups ||= new BatchGroups({
    onExpire: (memberKey) => stickyRouter?.unbind?.(scopeStickyKey(memberKey, 'anthropic')),
  }))
  const accountQuota = deps.accountQuota
  const apiKeyStore = deps.apiKeyStore
  const apiScheduler = deps.apiScheduler
  const apiEndpointStore = deps.apiEndpointStore
  const stats = deps.stats
  const toolPruneCache = new ToolResultPruneCache()
  const routingConfigPath = deps.routingConfigPath
  const getRouting = () => (typeof deps.getRoutingConfig === 'function' ? deps.getRoutingConfig() : deps.routingConfig)
  const getHealthMonitor = () =>
    typeof deps.getHealthMonitor === 'function' ? deps.getHealthMonitor() : deps.healthMonitor
  const getFailoverRunner = () =>
    typeof deps.getFailoverRunner === 'function' ? deps.getFailoverRunner() : deps.failoverRunner
  const thinkingOwnerStore = deps.thinkingOwners || defaultThinkingOwners
  function responseClosed(res) {
    return !!(res?.destroyed || res?.writableEnded || res?.closed)
  }

  function usageForLog(usage, { cacheTtl = null, requestedSpeed = null } = {}) {
    let next = usage
    if (next && cacheTtl) next = applyCacheTtlToUsage(next, cacheTtl)
    if (next && requestedSpeed) next = { ...next, requested_speed: requestedSpeed }
    return disjointOpenaiUsage(next)
  }

  // CLI internal calls reported by a worker (the X-Kin-Cli-Calls trailer):
  // the usage of the requests the slot's Claude Code made beside the turn.
  // Each is a usage row of its own, tied to the request that caused it
  // (cli-calls.mjs). A request's calls arrive while it runs; their rows
  // are written when its own row is (flushCliCalls, at its finish), so
  // they carry the fields the turn ended with and are never written twice.
  function collectCliCalls(calls, parent) {
    if (!Array.isArray(calls) || calls.length === 0 || !parent) return
    for (const call of calls) {
      if (parent.pending.length >= CLI_CALLS_PER_REPORT_MAX) return
      parent.pending.push(call)
    }
  }

  function flushCliCalls(parent) {
    if (!parent?.request_id || parent.pending.length === 0) return
    const batch = parent.pending.splice(0, parent.pending.length)
    reportCliCalls(batch, parent)
  }

  // Whether a call is the tenant's to pay: the operator's own rows and
  // internal ones are not, and a plan's cap must not be spent on them.
  function billableCliCall(parent) {
    return !!parent?.api_key_id
  }

  function reportCliCalls(calls, parent) {
    if (!Array.isArray(calls) || calls.length === 0 || !parent?.request_id) return
    const batch = calls.slice(0, CLI_CALLS_PER_REPORT_MAX)
    if (batch.length === 0) return
    const row = {
      request_id: parent.request_id,
      log_mode: parent.log_mode || 'normal',
      protocol: parent.protocol || null,
      model: parent.model,
      requested_model: parent.requested_model,
      upstream_model: parent.upstream_model,
      vm_id: parent.vm_id,
      account_id: parent.account_id,
      final_account_id: parent.final_account_id,
      session_id: parent.session_id,
      outbound_session_id: parent.outbound_session_id,
      cli_mode: parent.cli_mode,
      reasoning_effort: parent.reasoning_effort,
      api_key_kind: parent.api_key_kind,
      api_key_id: parent.api_key_id,
      // the tenant's own calls count toward its plan; the operator's own
      // (a master-key request, an internal one) are logged to the account
      // alone, as the request row's own plan attribution is
      user_id: billableCliCall(parent) ? (parent.user_id ?? null) : null,
      plan_id: billableCliCall(parent) ? (parent.plan_id ?? null) : null,
      plan_weights: billableCliCall(parent) ? (parent.plan_weights ?? null) : null,
      group_id: parent.group_id,
      // the row is the caller's own, at its key's rate and plan, priced on
      // the model the turn ran: as any other row of the request is billed
      rate_multiplier:
        parent.rate_multiplier ??
        (() => {
          try {
            return deps.groupsRepo?.rateMultiplier ? deps.groupsRepo.rateMultiplier(parent.group_id ?? 1) : 1
          } catch {
            return 1
          }
        })(),
    }
    try {
      requestLog.logCliCalls?.(row, batch, { seq: parent.cliCallsReported || 0 })
    } catch {}
    parent.cliCallsReported = (parent.cliCallsReported || 0) + batch.length
  }

  function attachPricing(logBag, { managedKey = null, rateMultiplier = 1, bill = false } = {}) {
    const model = logBag.upstream_model || logBag.model
    const priced = costColumnsFromUsage(logBag.usage || {}, model)
    Object.assign(logBag, priced)
    if (!bill || !managedKey) return
    try {
      apiKeyStore.recordUsage(managedKey, logBag.usage || {}, {
        model,
        rateMultiplier,
        officialCost: priced.total_cost,
      })
    } catch { }
  }

  function respondKeyGateError(res, gate) {
    const err = makeApiKeyGateError(gate)
    if (err.headers) {
      for (const [header, value] of Object.entries(err.headers)) {
        if (value != null) res.setHeader?.(header, value)
      }
    }
    return json(res, err.status, err.body)
  }

  /** Key allowlist on the model the client named, before any mapping: 400 in the caller's protocol. */
  function rejectKeyModel(req, res, protocol, model, logBag) {
    const denied = keyModelError(req, model, { anthropic: protocol === 'anthropic.messages' })
    if (!denied) return false
    stats.errors++
    logBag.error_code = denied.body.error.code
    logBag.error_message = denied.body.error.message
    json(res, denied.status, denied.body)
    return true
  }

  // Codex handlers write usage onto logBag themselves. The key is charged the
  // official cost usage_logs prices for the same row (image generation
  // included) times the group rate; logBag is left as is so the row is too.
  function billCodexKey(managedKey, logBag) {
    if (
      logBag.final_state !== 'verified' &&
      !(logBag.final_state === 'incomplete' && logBag.usage && !logBag.error_code)
    )
      return
    const model = logBag.upstream_model || logBag.model
    const image = logBag.image_usage
      ? { usage: logBag.image_usage, model: logBag.image_model || null, only: logBag.protocol === 'openai.images' }
      : null
    try {
      const priced = costColumnsFromUsage(logBag.usage || {}, model, image)
      apiKeyStore.recordUsage(managedKey, logBag.usage || {}, {
        model,
        rateMultiplier: deps.groupsRepo.rateMultiplier(managedKey.group_id ?? 1),
        officialCost: priced.total_cost,
      })
    } catch { }
  }

  /** Codex handlers take the same managed-key acquire / release / spend as the Claude paths. */
  async function runWithCodexKey(req, res, logBag, run) {
    const managedKey = req.apiKeyRecord || null
    if (!managedKey) return run()
    const gate = apiKeyStore.acquire(managedKey)
    if (!gate.ok) {
      stats.errors++
      logBag.error_code = gate.code
      logBag.error_message = gate.message
      return respondKeyGateError(res, gate)
    }
    try {
      return await run()
    } finally {
      try {
        apiKeyStore.release(managedKey)
      } catch { }
      billCodexKey(managedKey, logBag)
    }
  }

  function finishClientCancel(res, result, logBag) {
    // Client cancellation is a lifecycle terminal, not a request error. Keep
    // final_state for audit, but leave error fields empty so the cancelled turn
    // can continue on the same sticky session with an edited request.
    logBag.error_code = null
    logBag.final_state = 'cancelled'
    logBag.error_message = null
    if (responseClosed(res)) return
    if (res.headersSent) res.end()
  }

  function bindClientAbort(req, res) {
    const abortController = new AbortController()
    let settled = false
    const onGone = () => {
      if (settled) return
      if (!abortController.signal.aborted) abortController.abort(new Error('client_aborted'))
    }
    req.once('aborted', onGone)
    res.once('close', onGone)
    return {
      signal: abortController.signal,
      settle() {
        settled = true
        req.off('aborted', onGone)
        res.off('close', onGone)
      },
    }
  }

  function mapProtocolClientError(result, logBag, fallbackCode) {
    const originalCode = result?.body?.error?.code || fallbackCode
    const originalMessage = result?.body?.error?.message || null
    const details = result?.body?.error?.details || {}
    const policyRefusal =
      logBag.risk_upstream_reason && logBag.risk_upstream_reason !== 'upstream:billing_refusal'
    const mapped = policyRefusal
      ? upstreamRiskClientError(logBag.risk_upstream_reason, logBag.risk_request_id)
      : rewritePoolErrorForClient(
        mapUpstreamError(result?.status || 503, result?.body, result?.headers || {}),
        result?.body,
      )
    if (mapped.body.error.code === ErrorCode.POOL_OVERLOADED && result?.poolReason === 'subagent_limit') {
      mapped.body.error.details = { reason: result.poolReason }
    }
    const summary = formatPoolSelectionSummary(details)
    const mappedCode = mapped.body?.error?.code
    if (mappedCode === ErrorCode.THIRD_PARTY_CLIENT && logBag.risk_session_blocked === THIRD_PARTY_SESSION_REASON) {
      mapped.body.error.message += THIRD_PARTY_SESSION_BLOCKED_SUFFIX
    }
    if (mappedCode === ErrorCode.REFUSAL_GUARD || mappedCode === ErrorCode.THIRD_PARTY_CLIENT) {
      // The kernel often names an AUP refusal upstream_invalid_request, and a
      // third-party extra-usage 400 upstream_error. Keep the mapped code so the
      // logs count it, and the upstream sentence so the row shows what happened.
      logBag.error_code = mappedCode
      logBag.error_message = logBag.error_message || originalMessage || mapped.body?.error?.message || null
    } else {
      logBag.error_code = originalCode || mappedCode
      logBag.error_message = summary || originalMessage || mapped.body?.error?.message || null
    }
    if (logBag.classifier) {
      logBag.classifier.error = {
        status: result?.status || null,
        type: result?.body?.error?.type || null,
        code: originalCode,
        upstream_code: result?.body?.error?.upstream_code || null,
        stop_reason: result?.stopReason || null,
        stop_details: result?.stopDetails ?? null,
        request_id: result?.body?.error?.request_id || result?.headers?.['request-id'] || null,
        retry_after: result?.body?.error?.retry_after || result?.headers?.['retry-after'] || null,
      }
    }
    // Pool 529 / pool-wide 429 always carry Retry-After: the runner's wake estimate, floored at 1s.
    // A 503 carries one only when the runner knows a wake (all-rest pool).
    if (!policyRefusal && Number(result?.retryAfterSec) > 0) {
      mapped.retryAfterSec = Math.max(1, Math.ceil(Number(result.retryAfterSec)))
    }
    return mapped
  }

  function sendMapped(res, mapped) {
    if (mapped.retryAfterSec) res.setHeader?.('retry-after', String(mapped.retryAfterSec))
    return json(res, mapped.status, mapped.body)
  }

  function acceptAssistantHop(result) {
    return finalizeAssembledAssistantHop(result)
  }

  function readRuntimeJev() {
    try {
      const settings = deps.settings || new SettingsRepo()
      return readJevConfig((key, fallback) => settings.get(key, fallback))
    } catch {
      return readJevConfig()
    }
  }

  async function applyProtocolIntercept({
    req,
    inbound,
    body,
    fp,
    logBag,
    requestId,
    res,
    account = null,
    scopeMatched = false,
    bodyCtx = null,
    interceptSessionKey = null,
    identity,
    mandatoryOnly = false,
    skipMandatory = false,
    backend,
    apiPlatform,
    riskState,
  }) {
    const interceptSession = interceptSessionKey ? peekInterceptSession(interceptSessionKey) : null
    const decision = await runProtocolIntercept({
      inbound,
      body,
      headers: req.headers,
      identity,
      // The native connector never classifies or impersonates a Claude Code
      // client. The slot's official CLI owns transport identity.
      official: false,
      zeroInject: isZeroInjectMode(),
      distillRules: cfg.distill,
      policy: riskState.policy,
      jev: mandatoryOnly ? null : readRuntimeJev(),
      repo: riskState.repo,
      devices: riskState.devices,
      sessions: riskState.sessions,
      requestId,
      account,
      scopeMatched,
      bodyCtx,
      interceptSession,
      mandatoryOnly,
      skipMandatory,
      backend,
      openaiPlatform: apiPlatform,
    })
    if (!decision || decision.action !== 'block') {
      if (!mandatoryOnly && decision?.intercept) logBag.intercept = decision.intercept
      if (decision?.route) logBag.risk_route = decision.route
      if (!mandatoryOnly) logBag.risk_wait = decision.wait === true
      return false
    }
    stats.errors++
    logBag.via = decision.via
    logBag.attempt_count = 0
    logBag.final_state = decision.final_state
    logBag.error_code = decision.error?.body?.error?.code || null
    logBag.error_message = decision.errorMessage || decision.error?.body?.error?.message || null
    logBag.intercept = decision.intercept || null
    logBag.error_details = blockLogDetails(decision)
    logBag.jev_state = decision.jevState || null
    if (res.headersSent && logBag.protocol === 'anthropic.messages') {
      res.write(buildAnthropicSseError(decision.error.body.error))
      res.end()
    } else {
      json(res, decision.error.status, decision.error.body)
    }
    return true
  }

  function isZeroInjectMode() {
    return false
  }

  function refusalRepo() {
    if (deps.refusalGuards) return deps.refusalGuards
    try {
      return new RefusalGuardsRepo()
    } catch {
      return null
    }
  }

  function deviceRepo() {
    if (deps.refusalDevices) return deps.refusalDevices
    try {
      return new RefusalDeviceBlocksRepo()
    } catch {
      return null
    }
  }

  function sessionRepo() {
    if (deps.refusalSessions) return deps.refusalSessions
    try {
      return new RefusalSessionBlocksRepo()
    } catch {
      return null
    }
  }

  /**
   * An upstream content refusal, or a third-party-client 400, ends the caller
   * session for good (own switch, default on). True when the session is stored.
   */
  function blockRefusedSession({
    inbound,
    body,
    headers,
    result,
    requestId,
    policy,
    sessions,
    reason = 'upstream_refusal',
  }) {
    if (policy?.session_block_enabled === false) return false
    const sessionId = refusalSessionId({ inbound, body, headers })
    if (!sessionId) return false
    try {
      return !!sessions?.block?.({
        sessionId,
        requestId,
        accountId: result?.accountId || null,
        model: body?.model || inbound?.model || '',
        preview: refusalPreview(body, inbound),
        reason,
      })
    } catch {
      /* the refusal itself still goes back to the caller */
      return false
    }
  }

  function refusalPolicy() {
    try {
      const settings = deps.settings || new SettingsRepo()
      return refusalGuardPolicy((key, fallback) => settings.get(key, fallback))
    } catch {
      return refusalGuardPolicy()
    }
  }

  async function streamAndAssembleClaudeMessage({
    candidate,
    body,
    reqHeaders,
    timeoutMs,
    idleTimeoutMs,
    signal,
    deliveryMode,
    toolNames = {},
    want1m = false,
    preserveCacheBreakpoints = false,
    repaired = false,
    requestContext = null,
    routing = {},
    sessionId = '',
    noGoFallback = false,
    onEnvelope = null,
    onOutboundHeaders = null,
    onCliCalls = null,
    redactionPrincipal = '',
    redactionSession = '',
  }) {
    const assembler = createClaudeMessageAssembler()
    const workerResult = await dispatchStreamInference({
      exec: candidate.exec,
      body,
      reqHeaders,
      timeoutMs,
      idleTimeoutMs,
      identity: loadVmIdentity(candidate.exec),
      signal,
      deliveryMode,
      want1m,
      routing,
      preserveCacheBreakpoints,
      repaired,
      requestContext,
      sessionId,
      slotWaitMs: candidate.slotWaitMs,
      slotWaitDeadlineMs: candidate.slotWaitDeadlineMs,
      noGoFallback,
      ensureCredential: (exec) => ensureWorkerCredential(exec),
      redactionPrincipal,
      redactionSession,
      onEnvelope,
      onOutboundHeaders,
      onCliCalls,
      onEvent: async (line) => {
        if (/response_headers/.test(String(line))) return
        applyClaudeSSELineToMessage(restoreToolNamesInSSELine(line, toolNames), assembler)
      },
    })
    Object.assign(workerResult, mergeAssembledAssistantHop(workerResult, assembler.message))
    if (workerResult?.body) {
      workerResult.body = restoreToolNames(workerResult.body, toolNames)
    }
    return acceptAssistantHop(workerResult)
  }

  async function handleProtocol(req, res, protocol, pathName, routeMeta = null) {
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    // 日志页实时显示进行中的请求;连接异常关闭(没有 finish)时也移除。
    res.once('close', () => requestLog.endLive?.(logCtx))
    // Registers its own 'finish' listener first so status/headers are final when finish() runs.
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_body: null,
      inbound_summary: null,
      hop_meta: null,
      upstream_status: null,
      outbound_body: null,
      outbound_headers: null,
      outbound_headers_source: 'unavailable',
      worker_envelope_headers: null,
      outbound_summary: null,
      cache_continuity: null,
      vm_id: null,
      account_id: null,
      workspace: 'client',
      has_tools: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'go-worker-pool',
      attempt_count: null,
      final_state: null,
      final_account_id: null,
      requested_model: null,
      upstream_model: null,
      first_token_ms: null,
      stop_reason: null,
      session_id: null,
      reasoning_effort: null,
      outbound_session_id: null,
      cli_mode: null,
    }
    requestLog.trackLive?.(logCtx, { req, bag: logBag })
    // what the CLI's own calls (cli_usage) are logged under: the request
    // they came with, its tenant and key; the live values are read at the
    // report, so a call reported after the turn still gets the slot it ran on
    const cliParent = {
      request_id: logCtx.request_id,
      log_mode: logCtx.mode,
      protocol,
      pending: [],
      get model() {
        return logBag.upstream_model || logBag.model || null
      },
      get requested_model() {
        return logBag.requested_model || null
      },
      get upstream_model() {
        return logBag.upstream_model || null
      },
      get vm_id() {
        return logBag.vm_id || null
      },
      get account_id() {
        return logBag.account_id || null
      },
      get final_account_id() {
        return logBag.final_account_id || logBag.account_id || null
      },
      get session_id() {
        return logBag.session_id || null
      },
      get outbound_session_id() {
        return logBag.outbound_session_id || null
      },
      get cli_mode() {
        return logBag.cli_mode || null
      },
      get reasoning_effort() {
        return logBag.reasoning_effort || null
      },
      get api_key_kind() {
        return req.apiKeyKind || null
      },
      get api_key_id() {
        return req.apiKeyRecord?.id || null
      },
      get user_id() {
        return req.apiKeyRecord?.user_id ?? null
      },
      get plan_id() {
        return req.planAttribution?.plan_id ?? null
      },
      get plan_weights() {
        return req.planAttribution?.plan_weights ?? null
      },
      get group_id() {
        return req.apiKeyRecord?.group_id ?? 1
      },
    }
    let toolPruneAttempt = null
    let toolPruneClosed = false
    const discardToolPrune = () => {
      toolPruneClosed = true
      toolPruneAttempt?.rollback()
    }
    res.once('close', discardToolPrune)
    req.once('aborted', discardToolPrune)
    res.on('finish', () => {
      const usage = logBag.usage || {}
      toolPruneAttempt?.commit({
        verified: res.statusCode === 200 && logBag.final_state === 'verified',
        attemptCount: logBag.attempt_count,
        inputTokens:
          Number(usage.input_tokens || 0) +
          Number(usage.cache_read_tokens ?? usage.cache_read_input_tokens ?? 0) +
          Number(usage.cache_creation_tokens ?? usage.cache_creation_input_tokens ?? 0),
        outputTokens: Number(usage.output_tokens || 0),
      })
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          plan_id: req.planAttribution?.plan_id ?? null,
          plan_weights: req.planAttribution?.plan_weights ?? null,
          group_id: groupId,
          rate_multiplier: deps.groupsRepo.rateMultiplier(groupId),
          ...logBag,
        })
        // the CLI's own calls beside the turn: written after the request's
        // own row, under it (cli-calls.mjs)
        flushCliCalls(cliParent)
      } catch { }
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }
    let inbound
    try {
      inbound = await readBody(req, inboundBodyLimit(getRouting(), cfg.limits.max_body_bytes))
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    logBag.inbound_body = logCtx.mode === 'debug' ? inbound : null
    logBag.inbound_summary = summarizeBody(inbound)
    logBag.model = inbound?.model || routeMeta?.routeModel || null
    logBag.requested_model = inbound?.model || routeMeta?.routeModel || null
    // 套餐门控(多套餐排队):fable 模型只看 Fable 窗口,其余看 5h/7d;
    // 通过的套餐记入 req.planAttribution,本次花费归属它。
    if (deps.checkPlanQuota && req.apiKeyRecord?.user_id) {
      const planGate = deps.checkPlanQuota(req.apiKeyRecord.user_id, inbound?.model || routeMeta?.routeModel || '', req.apiKeyRecord)
      if (!planGate.ok) {
        logBag.error_code = 'plan_quota_exhausted'
        logBag.error_message = planGate.message || '当前额度不足'
        return json(res, planGate.status || 402, planGate.body)
      }
      req.planAttribution = planAttributionOf(planGate)
    }
    logBag.stream = isClientStream(inbound, req.headers)
    logBag.has_tools = Array.isArray(inbound?.tools) && inbound.tools.length > 0
    const auditIdentity = refusalAuditIdentity({ inbound, headers: req.headers, principal: riskPrincipal(req) })
    logBag.session_id = sessionIdForLog(
      auditIdentity.sessionId || extractCallerSession({ inbound, headers: req.headers }),
    )
    logBag.inbound_device_id = sessionIdForLog(auditIdentity.deviceId)
    logBag.reasoning_effort = reasoningEffortOf(inbound)

    const rawInboundBackend = resolveInferenceBackend(req)
    const inboundKeyPolicy = req.apiKeyKind === 'managed' ? keyTierPolicyFromRecord(req.apiKeyRecord) : null
    const fp = fingerprintRequest(req, inbound)
    // Before the health probe: its synthesized or fail-closed replies would otherwise answer
    // probe-shaped third-party traffic, and with the switch on no probe is answered at all.
    // Official Claude Code only ever speaks Messages, so other inbound protocols on a Claude
    // model are third-party by construction. Master-key pinned calls are the panel's own
    // test chat and health monitor, not inbound clients. An admin's key may pin a slot too,
    // but it stays an inbound client: same client gate, same owner and key scope.
    const routingNow = getRouting()
    const pinVmId = pinnedVmIdFromRequest(req, apiKeyStore?.users)
    const panelDiagnostics = req.apiKeyKind === 'master' && !!pinVmId
    // 面板「入站准入 → 仅允许 Claude Code 家族请求」：关着时只把判定写进请求日志
    // （inbound_family），不拦任何请求；打开后非官方客户端在选号之前 403。
    // Desktop 的连网关探测请求即使开着也本地应答，不花账号。
    const familyVerdict = panelDiagnostics
      ? null
      : classifyInboundFamily(req, inbound, {
        countTokens: protocol === 'anthropic.count_tokens',
        rawBodyBytes: req._kinRawBody || null,
        detectProxiedOfficialCc: detectProxiedOfficialCcFromRouting(routingNow),
        // The cch hash walks the whole body; only pay for it when the answer
        // decides the request.
        verifyCch: claudeCodeOnlyFromRouting(routingNow),
      })
    if (familyVerdict) logBag.inbound_family = familyVerdictForLog(familyVerdict)
    if (claudeCodeOnlyFromRouting(routingNow) && !panelDiagnostics) {
      if (protocol === 'anthropic.messages' && isClaudeDesktopConnectionProbe(req.headers, inbound)) {
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
        logBag.via = 'desktop-connection-probe'
        logBag.attempt_count = 0
        logBag.usage = { input_tokens: 0, output_tokens: 0 }
        logBag.stop_reason = 'end_turn'
        logBag.final_state = 'desktop-connection-probe'
        return json(res, 200, {
          id: `msg_probe_${logCtx.request_id}`,
          type: 'message',
          role: 'assistant',
          model: inbound.model,
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: logBag.usage,
        })
      }
      if (
        detectInboundPlatform(inbound?.model).platform === 'anthropic' &&
        (protocol !== 'anthropic.messages' || familyVerdict?.official !== true)
      ) {
        stats.errors++
        const errorResult = claudeCodeOnlyError()
        logBag.final_state = 'claude_code_only'
        logBag.error_code = ErrorCode.CLAUDE_CODE_ONLY
        logBag.error_message = errorResult.body?.error?.message || null
        return json(res, errorResult.status, errorResult.body)
      }
    }
    if (rejectKeyModel(req, res, protocol, inbound?.model, logBag)) return
    const riskState = { policy: refusalPolicy(), repo: refusalRepo(), devices: deviceRepo(), sessions: sessionRepo() }
    const gateArgs = { req, inbound, fp, logBag, requestId: logCtx.request_id, res, identity: auditIdentity, riskState }
    if (await applyProtocolIntercept({ ...gateArgs, body: inbound, mandatoryOnly: true })) return
    const healthDecision = getHealthMonitor()?.decide?.(req.headers, inbound, protocol)
    if (healthDecision?.action === 'fail') {
      stats.requests++
      stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
      logBag.via = healthDecision.via
      logBag.attempt_count = 0
      logBag.vm_id = healthDecision.snapshot?.vm_id || null
      logBag.usage = { input_tokens: 0, output_tokens: 0 }
      logBag.stop_reason = null
      logBag.final_state = healthDecision.via
      stats.errors++
      const errBody = healthUnavailableError(healthDecision.snapshot, logCtx.request_id)
      logBag.error_code = ErrorCode.HEALTH_UNAVAILABLE
      logBag.error_message = errBody.error?.message || 'health probe unavailable'
      return json(res, 503, { error: errBody.error })
    }
    if (healthDecision?.action === 'cache') {
      const hpCfg = getHealthMonitor().getConfig()
      const cached = synthesizeProtocolResponse(protocol, inbound, healthDecision.snapshot || {}, hpCfg)
      if (cached) {
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
        logBag.via = healthDecision.via
        logBag.attempt_count = 0
        logBag.vm_id = healthDecision.snapshot?.vm_id || null
        logBag.usage = healthDecision.snapshot?.body?.usage || { input_tokens: 0, output_tokens: 0 }
        logBag.stop_reason = healthDecision.snapshot?.body?.stop_reason || 'end_turn'
        logBag.final_state = healthDecision.via
        const wantHealthStream = isClientStream(inbound, req.headers)
        if (wantHealthStream) {
          writeSSEHeaders(res)
          res.write(formatHealthSse(protocol, inbound, healthDecision.snapshot || {}, hpCfg))
          return res.end()
        }
        return json(res, 200, cached)
      }
    }
    const workspace = resolveWorkspaceMode(req, inbound, fp.client_class)
    if (workspace !== 'client') {
      stats.errors++
      logBag.error_code = 'vm_workspace_removed'
      logBag.error_message = 'VM workspace inference was removed; use client workspace'
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: 'vm_workspace_removed',
          message:
            'x-kin-workspace: vm is no longer supported. Go slot workers only relay Messages; tools execute on the client.',
          status: 400,
        }).body,
      )
    }

    const autoCompactWindow = callerAutoCompactWindow(inbound)
    let ctx = {
      path: pathName,
      protocol,
      body: sanitizeInboundBody(inbound, defaultSeedPolicy()),
      headers: { ...req.headers },
      autoCompactWindow,
    }
    ctx = applyIntercept(cfg.intercept.rules, 'before_convert', ctx)
    const bodyCheck = validateRequestBody(protocol, ctx.body)
    if (!bodyCheck.ok) {
      stats.errors++
      const errorResult = bodyCheck.errorResult
      logBag.error_code = errorResult.body?.error?.code || 'invalid_request'
      logBag.error_message = errorResult.body?.error?.message || null
      return json(res, errorResult.status, errorResult.body)
    }
    const rawBackend = resolveInferenceBackend(req)
    const reqOwnerScope = panelDiagnostics ? { type: 'any' } : ownerScopeFromRequest(req, apiKeyStore?.users)
    let keyScope = keyScopeFromRequest(req)
    if (inboundKeyPolicy) {
      keyScope = { ...keyScope, permission_tier: inboundKeyPolicy.permission_tier }
    }
    let inferenceBackend = rawBackend === 'api' ? 'api' : 'oauth'
    let apiScope = rawBackend === 'api' ? apiScheduleScope(req, keyScope.group_type, apiKeyStore?.users) : null
    // x-kin-vm 只是选定槽位，不放宽槽位能服务的模型：面板测试对话与健康探针
    // 也走该槽自己的模型白名单和账号目录，拒绝时给出明确原因而不是“无可用账号”。
    if (pinVmId && inferenceBackend !== 'api') {
      const pinnedVm = getVm(cfg.paths.project, pinVmId)
      if (pinnedVm && isClaudeVm(pinnedVm)) {
        const slotGate = slotAllowsModel({ vm: pinnedVm, model: ctx.body?.model })
        if (!slotGate.ok) {
          const message =
            slotGate.reason === 'model_not_allowed'
              ? `模型 ${ctx.body?.model} 不在槽位 ${pinVmId} 的模型白名单里`
              : slotGate.reason === 'model_not_supported'
                ? `账号 ${pinVmId} 不支持模型 ${ctx.body?.model}`
                : `槽位 ${pinVmId} 不接受模型 ${ctx.body?.model}`
          stats.errors++
          logBag.error_code = slotGate.reason
          logBag.error_message = message
          return json(
            res,
            400,
            makeError({
              type: ErrorType.INVALID_REQUEST,
              code: slotGate.reason,
              message,
              status: 400,
            }).body,
          )
        }
      }
    }
    if (rawBackend === 'api') {
      if (reqOwnerScope.type !== 'platform' && !apiScheduler?.hasOwnedEndpoints?.(reqOwnerScope, apiScope)) {
        stats.errors++
        const errorResult = makeError({
          type: ErrorType.PERMISSION,
          code: ErrorCode.API_BACKEND_FORBIDDEN,
          message: '租户密钥只能调用自己名下的槽位或 API 渠道',
          status: 403,
        })
        logBag.error_code = ErrorCode.API_BACKEND_FORBIDDEN
        logBag.error_message = errorResult.body?.error?.message || null
        return json(res, 403, errorResult.body)
      }
    } else if (rawBackend === 'all') {
      const candidateApiScope = apiScheduleScope(req, keyScope.group_type, apiKeyStore?.users)
      if (apiScheduler?.hasOwnedEndpoints?.(reqOwnerScope, candidateApiScope)) {
        const detected = detectInboundPlatform(ctx.body?.model)
        const targetPlatform = detected?.ok ? detected.platform : null
        let hasOwnedVm = false
        const vmDeniedByResourcePin =
          keyScope.permission_tier === 'resource' && !keyScope.vm_pool_id && (keyScope.allowed_vms?.length || 0) === 0
        if (!vmDeniedByResourcePin && cfg.paths?.project) {
          try {
            hasOwnedVm = listVms(cfg.paths.project).some(
              (vm) =>
                !vm.disabled &&
                vm.schedulable !== false &&
                vmMatchesOwnerScope(vm, reqOwnerScope) &&
                keyAllowsVm(keyScope, vm) &&
                (!targetPlatform || vmGroupType(vm) === targetPlatform),
            )
          } catch {
            hasOwnedVm = false
          }
        }
        if (!hasOwnedVm) {
          inferenceBackend = 'api'
          apiScope = candidateApiScope
        }
      }
    }
    let want1m = hasClaudeCode1mSuffix(inbound?.model) || hasClaudeCode1mSuffix(ctx.body?.model)
    const modelRewrite =
      inferenceBackend === 'api'
        ? { ok: true, mapped: false }
        : applyCodexInboundModelRewrite(ctx.body, getRouting() || {})
    if (!modelRewrite.ok) {
      stats.errors++
      const errorResult = makeError({
        type: ErrorType.INVALID_REQUEST,
        code: modelRewrite.code || 'codex_model_mapping_invalid',
        message: modelRewrite.message,
        status: 400,
        param: 'model',
      })
      logBag.error_code = errorResult.body?.error?.code || modelRewrite.code
      logBag.error_message = errorResult.body?.error?.message || null
      return json(res, errorResult.status, errorResult.body)
    }
    if (modelRewrite.mapped) {
      ctx = { ...ctx, body: modelRewrite.body }
      logBag.upstream_model = modelRewrite.upstreamModel || null
    }
    // Image models are listed in /v1/models but are not chat models: they run on the Images endpoint.
    // API endpoint protocols own routing; apply model overrides before choosing the channel.
    if (inferenceBackend === 'api') ctx = applyIntercept(cfg.intercept.rules, 'before_upstream', ctx)
    let apiInbound = inferenceBackend === 'api' ? ctx.body : null
    let apiPicked = apiScope ? apiScheduler.pick(ctx.body?.model, Date.now(), apiScope) : null
    if (apiPicked && !apiPicked.ok) {
      stats.errors++
      logBag.error_code = apiPicked.code
      logBag.error_message = apiPicked.message
      return json(res, apiPicked.code === 'model_not_found' ? 404 : 503, {
        type: 'error',
        error: { type: 'api_error', code: apiPicked.code, message: apiPicked.message },
      })
    }
    const imageModel = inferenceBackend === 'api' ? null : canonicalImageToolModel(ctx.body?.model)
    const platform = apiPicked
      ? {
        ok: true,
        platform:
          apiPicked.endpoint.protocol === 'openai'
            ? 'openai'
            : 'anthropic',
      }
      : imageModel
        ? { ok: true, platform: 'openai' }
        : detectInboundPlatform(ctx.body?.model)
    const apiOpenAI = inferenceBackend === 'api' && platform.platform === 'openai'
    const apiNonAnthropic = apiOpenAI
    const apiInputError = apiOpenAI ? validateApiOpenAIRequest(protocol, apiInbound) : null
    if (apiInputError) {
      stats.errors++
      logBag.error_code = apiInputError.code
      logBag.error_message = apiInputError.message
      return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', ...apiInputError } })
    }
    const apiRiskReview = apiPicked?.endpoint.risk_review_enabled === true
    const preReviewEnabled =
      !apiPicked ||
      apiOpenAI ||
      apiRiskReview ||
      !!riskState.policy.risk_audit.downgrade_endpoint ||
      !!riskState.policy.risk_audit.downgrade_model
    if (!platform.ok) {
      stats.errors++
      const errorResult = makeError({
        type: ErrorType.INVALID_REQUEST,
        code: platform.code || 'model_not_supported',
        message: platform.message,
        status: 400,
        param: 'model',
      })
      logBag.error_code = errorResult.body?.error?.code || 'model_not_supported'
      logBag.error_message = errorResult.body?.error?.message || null
      return json(res, errorResult.status, errorResult.body)
    }
    const poolDenial = vmPoolDenial(keyScope)
    if (poolDenial) {
      stats.errors++
      const errorResult = makeError({
        type: ErrorType.PERMISSION,
        code: ErrorCode.VM_POOL_UNAVAILABLE,
        message: poolDenial.message,
        status: 403,
      })
      logBag.error_code = ErrorCode.VM_POOL_UNAVAILABLE
      logBag.error_message = errorResult.body?.error?.message || null
      return json(res, 403, errorResult.body)
    }
    if (keyScope.group_type !== 'all' && keyScope.group_type !== platform.platform) {
      stats.errors++
      const errorResult = makeError({
        type: ErrorType.PERMISSION,
        code: ErrorCode.KEY_GROUP_MISMATCH,
        message: `此密钥仅可调用 ${keyScope.group_type}`,
        status: 403,
      })
      logBag.error_code = ErrorCode.KEY_GROUP_MISMATCH
      logBag.error_message = errorResult.body?.error?.message || null
      return json(res, 403, errorResult.body)
    }
    if (imageModel) return serveImageModelTurn({ req, res, protocol, body: ctx.body, logBag })
    if (platform.platform === 'anthropic') {
      try {
        validateImageDimensions(ctx.body)
      } catch (error) {
        if (!error.body?.error) throw error
        stats.errors++
        logBag.attempt_count = 0
        logBag.final_state = 'invalid_request'
        logBag.error_code = error.body.error.code
        logBag.error_message = error.body.error.message
        return json(res, error.status, error.body)
      }
    }
    // Codex returns before conversion. Distill does not apply to OpenAI platform models; the rest
    // of the gate scans them only when jev.openai_platform_enabled is on.
    if (
      platform.platform !== 'openai' &&
      inferenceBackend !== 'api' &&
      protocol === 'anthropic.messages' &&
      getHealthMonitor()?.getConfig?.()?.intercept_warmup === true
    ) {
      const warmupKind = detectWarmupIntercept(inbound, { userAgent: req.headers['user-agent'] || '' })
      if (warmupKind) {
        stats.requests++
        stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
        const mock = warmupMockMessage(warmupKind, inbound?.model)
        logBag.via = 'warmup-intercept'
        logBag.attempt_count = 0
        logBag.usage = mock.usage
        logBag.stop_reason = mock.stop_reason
        logBag.final_state = 'warmup-intercept'
        if (isClientStream(inbound, req.headers)) {
          writeSSEHeaders(res)
          res.write(formatWarmupSse(warmupKind, inbound?.model))
          return res.end()
        }
        return json(res, 200, mock)
      }
    }
    const auditBody = ctx.body
    const earlyBodyCtx = createRequestBodyContext(auditBody)
    if (
      preReviewEnabled &&
      (await applyProtocolIntercept({
        ...gateArgs,
        body: auditBody,
        scopeMatched: apiRiskReview,
        bodyCtx: earlyBodyCtx,
        skipMandatory: true,
        backend: inferenceBackend,
        apiPlatform: apiPicked ? apiOpenAI : undefined,
      }))
    ) {
      return
    }
    let observedHop = false
    const afterHop = (result) => {
      observedHop = true
      const reason = observeUpstreamRisk({
        ...riskState,
        inbound,
        body: inbound,
        identity: auditIdentity,
        result,
        logBag,
        requestId: logCtx.request_id,
      })
      // A third-party-client 400 is not a content refusal (no risk record, no
      // device ban), but the session would get it again on every seat.
      const thirdParty = !reason && thirdPartyClientHop(result)
      const sessionBlock = thirdParty ? { block: true } : refusalSessionBlockDecision(reason, logBag.classifier)
      if (sessionBlock.skipped) logBag.risk_session_block_skipped = sessionBlock.skipped
      if (sessionBlock.block) {
        const blocked = blockRefusedSession({
          inbound,
          body: inbound,
          headers: req.headers,
          result,
          requestId: logCtx.request_id,
          policy: riskState.policy,
          sessions: riskState.sessions,
          reason: thirdParty ? THIRD_PARTY_SESSION_REASON : 'upstream_refusal',
        })
        if (blocked && thirdParty) logBag.risk_session_blocked = THIRD_PARTY_SESSION_REASON
      }
      if (reason) {
        logBag.risk_upstream_reason = reason
        logBag.risk_request_id = logCtx.request_id
      }
      return reason
    }
    const scopedRiskGate = logBag.risk_wait === true
    const route = logBag.risk_route
    if (route) {
      const unavailable = () => {
        stats.errors++
        logBag.error_code = 'risk_route_unavailable'
        logBag.error_message = '审核指定的降级路线不可用；未使用原路线。'
        return json(
          res,
          503,
          makeError({
            type: ErrorType.OVERLOADED,
            code: logBag.error_code,
            message: logBag.error_message,
            status: 503,
          }).body,
        )
      }
      if (route.kind === 'pool') {
        const narrowed = applyVmPool({ ...keyScope, vm_pool_id: route.target })
        const pin = pinVmId || ''
        const owner = panelDiagnostics ? { type: 'any' } : ownerScopeFromRequest(req, apiKeyStore?.users)
        const eligible = narrowed.allowed_vms.filter((id) => {
          const vm = getVm(cfg.paths.project, id)
          return (
            vm &&
            vmMatchesOwnerScope(vm, owner) &&
            keyAllowsVm({ ...narrowed, group_type: platform.platform }, vm) &&
            keyAllowsVm(keyScope, vm)
          )
        })
        if (narrowed.vm_pool_error || !eligible.length || (pin && !eligible.includes(pin))) return unavailable()
        keyScope = { ...narrowed, allowed_vms: eligible }
      }
      if (route.kind === 'model') {
        if (keyModelError(req, route.target, { anthropic: protocol === 'anthropic.messages' })) return unavailable()
        if (inferenceBackend !== 'api') {
          const target = detectInboundPlatform(route.target)
          if (!target.ok || target.platform !== platform.platform || canonicalImageToolModel(route.target))
            return unavailable()
          want1m = hasClaudeCode1mSuffix(route.target)
        }
        ctx.body = { ...ctx.body, model: route.target }
        logBag.upstream_model = route.target
      }
      if (inferenceBackend === 'api') {
        if (apiScope.endpointId && route.kind === 'endpoint' && route.target !== apiScope.endpointId)
          return unavailable()
        if (
          route.kind === 'endpoint' &&
          Array.isArray(apiScope.allowedEndpointIds) &&
          !apiScope.allowedEndpointIds.includes(route.target)
        ) {
          return unavailable()
        }
        apiInbound = ctx.body
        apiPicked = apiScheduler.pick(ctx.body.model, Date.now(), {
          groupType: platform.platform,
          endpointId: route.kind === 'endpoint' ? route.target : apiScope.endpointId,
          ownerScope: apiScope.ownerScope,
          allowedEndpointIds: apiScope.allowedEndpointIds,
        })
        if (!apiPicked.ok) return unavailable()
        if (apiOpenAI && validateApiOpenAIRequest(protocol, apiInbound)) return unavailable()
      }
    }
    // gpt-* on Codex slots and gemini-* / agy/<model> on Antigravity slots. Each
    // family picks its driver (推理驱动): Antigravity always through agy itself
    // (`print` mode, or `tui` its screen); Codex `tui` = its CLI screen, `api` =
    // the Responses hop below, answered by the slot's worker with the CLI's sign-in.
    const agentFamily = platform.platform === 'google' ? 'agy' : platform.platform === 'openai' ? 'codex' : ''
    const familyDriver = agentFamily ? agentDriver(getRouting() || {}, agentFamily) : ''
    if (
      inferenceBackend !== 'api' &&
      agentFamily &&
      (agentFamily === 'agy' || (familyDriver === 'tui' && codexDriver() !== 'kernel'))
    ) {
      const agent = agentFamily
      return runWithCodexKey(req, res, logBag, () =>
        handleAgentProtocol({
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
          routing: getRouting() || {},
          projectRoot: cfg.paths.project,
          cfg,
          stickyRouter,
          keyScope,
          ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
          pinVmId,
          model: agent === 'agy' ? platform.model : ctx.body?.model,
          requestStartedAt: logCtx.t0,
          cliMode: agent === 'agy' && familyDriver === 'print' ? 'print' : 'interactive',
        }),
      )
    }
    if (platform.platform === 'openai' && inferenceBackend !== 'api') {
      const routing = getRouting() || {}
      const codexSticky = {
        cfg,
        requestStartedAt: logCtx.t0,
        stickyRouter,
        sessions: accountQuota?.sessions || null,
        body: ctx.body,
        ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
        pinVmId,
        keyScope,
        afterHop,
      }
      // Account scope needs the slot, so the Codex hop runs the same gate again
      // once a candidate is claimed. Without a scope the pre-hop verdict stands.
      const accountGate = !scopedRiskGate
        ? null
        : (account) =>
          applyProtocolIntercept({
            ...gateArgs,
            body: auditBody,
            account,
            skipMandatory: true,
          })
      if (protocol === 'anthropic.messages') {
        const codex = normalizeCodexRouting(routing.codex)
        return runWithCodexKey(req, res, logBag, () =>
          handleCodexProtocol({
            req,
            res,
            protocol,
            ctx,
            inbound,
            logBag,
            stats,
            json,
            writeSSEHeaders,
            routing: {
              ...routing,
              codex: {
                ...codex,
                protocols: {
                  ...codex.protocols,
                  'anthropic.messages': { mode: 'convert', enabled: true },
                },
                convert: { ...codex.convert, anthropic_to_codex: true },
              },
            },
            projectRoot: cfg.paths.project,
            captureOutbound: logCtx.capture_outbound === true,
            accountGate,
            ops: deps.codexOps || {},
            ...codexSticky,
          }),
        )
      }
      return runWithCodexKey(req, res, logBag, () =>
        handleCodexProtocol({
          req,
          res,
          protocol,
          ctx,
          inbound,
          logBag,
          stats,
          json,
          writeSSEHeaders,
          routing,
          projectRoot: cfg.paths.project,
          captureOutbound: logCtx.capture_outbound === true,
          accountGate,
          ops: deps.codexOps || {},
          ...codexSticky,
        }),
      )
    }
    if (inferenceBackend !== 'api') {
      const modelCheck = validateOfficialModel(ctx.body?.model)
      if (!modelCheck.ok) {
        stats.errors++
        const errorResult = mapModelError(modelCheck)
        logBag.error_code = errorResult.body?.error?.code || 'model_not_supported'
        logBag.error_message = errorResult.body?.error?.message || null
        return json(res, errorResult.status, errorResult.body)
      }
      want1m = want1m || !!modelCheck.want1m
      ctx.body = { ...ctx.body, model: modelCheck.model }
    }

    const hdrRewrite = String(req.headers['x-kin-rewrite'] || '') === '1'
    const rewriteEnabled = cfg.rewrite.enabled || hdrRewrite
    // Requests are ordinary protocol input. The isolated slot's native CLI is
    // the only component that owns Claude Code identity and transport headers.
    const requestContext = classifyClaudeRequestPurpose(inbound)
    const summarySession = agentSummarySession(inbound)
    const tenantPrincipal = authenticatedTenant(req)
    // Match on what the caller saw, before conversion, persona or outbound session rebuild.
    const publicSession =
      protocol === 'anthropic.messages' && !apiNonAnthropic && tenantPrincipal && !requestContext && !summarySession
        ? extractCallerSession({ inbound, headers: req.headers })
        : ''
    const replayScope = publicSession ? JSON.stringify([tenantPrincipal, publicSession, inbound.model]) : ''
    const rememberPublic = (content) => {
      if (replayScope && Array.isArray(content)) issuedTools.remember(replayScope, inbound.messages, content)
    }
    const sendPublicJson = (message) => {
      const sent = json(res, 200, message)
      if (message?.role === 'assistant' && message.type === 'message') rememberPublic(message.content)
      return sent
    }
    if (replayScope) ctx.body = issuedTools.restore(replayScope, ctx.body)
    // API endpoints may opt into preserving the caller's body shape. This is a
    // protocol policy, not a Claude Code identity or persona mode.
    const preserveApiCallerBody =
      inferenceBackend === 'api' && !apiNonAnthropic && apiPicked?.endpoint?.body_policy === 'caller'
    let converted
    try {
      converted =
        (apiOpenAI && protocol === 'openai.responses')
          ? { claude: ctx.body, mode: 'passthrough' }
          : toClaudeMessages(protocol, ctx.body, {
            rewrite: rewriteEnabled,
            model_map: false,
          })
    } catch (error) {
      if (
        !['invalid_responses_conversion', 'invalid_messages_conversion', 'thinking_incompatible'].includes(error.code)
      )
        throw error
      stats.errors++
      logBag.error_code = error.code
      logBag.error_message = error.body.error.message
      return json(res, error.status, error.body)
    }
    stats.requests++
    stats.by_route[protocol] = (stats.by_route[protocol] || 0) + 1
    if (converted.mode === 'passthrough') stats.passthrough++
    else if (converted.mode === 'rewrite') stats.rewrite++
    else stats.convert++

    ctx = { ...ctx, body: converted.claude }
    if (inferenceBackend !== 'api') {
      ctx = applyIntercept(cfg.intercept.rules, 'before_upstream', ctx)
      if (route?.kind === 'model') ctx.body = { ...ctx.body, model: validateOfficialModel(route.target).model }
    }
    if (requestContext) {
      logBag.classifier = classifierRequestSummary(inbound, ctx.body, requestContext)
      try {
        ctx.body = prepareClassifierBody(ctx.body)
        logBag.classifier = classifierRequestSummary(inbound, ctx.body, requestContext)
      } catch (error) {
        if (!error.body?.error) throw error
        stats.errors++
        logBag.error_code = error.body.error.code
        logBag.error_message = error.body.error.message
        return json(res, error.status, error.body)
      }
    } else if (!apiNonAnthropic) {
      // Classify against the original budget, before the floor and persona add content.
      // The health monitor can carry a longer diagnostic marker than an external short probe.
      if (
        !Object.hasOwn(ctx.body, 'thinking') &&
        !ctx.body.system?.length &&
        /^claude-haiku-4-5(?:-|$)/i.test(ctx.body.model || '') &&
        Number.isInteger(inbound.max_tokens) &&
        inbound.max_tokens > 0 &&
        inbound.max_tokens <= 64 &&
        (isShortProbeRequest(inbound) ||
          (isHealthRealBypass(req.headers) &&
            !ctx.body.tools?.length &&
            ctx.body.messages?.length === 1 &&
            ctx.body.messages[0]?.role === 'user'))
      ) {
        ctx.body = { ...ctx.body, thinking: { type: 'disabled' } }
      }
      ctx.body = applyMinMaxTokens(ctx.body, getRouting()?.compatibility?.min_max_tokens)
    }
    let inboundToolReverse = {}
    const deferToolNameRewrite =
      (protocol === 'anthropic.messages' && inferenceBackend !== 'api') || protocol === 'openai.responses'
    try {
      if (!preserveApiCallerBody && !apiNonAnthropic && !requestContext) {
        const standard = toStandardAnthropicBody(ctx.body, {
          official: false,
          rewriteTools: getRouting()?.compatibility?.tool_name_rewrite !== false,
          preserveToolNames: deferToolNameRewrite,
          reuseCanonicalHistory: inferenceBackend !== 'api',
        })
        ctx.body = standard.body
        inboundToolReverse = standard.reverse
      }
      validateBetweenToolsThinking(ctx.body)
      validateToolChoice(ctx.body)
    } catch (error) {
      if (!error.body?.error) throw error
      stats.errors++
      logBag.error_code = error.body.error.code
      logBag.error_message = error.body.error.message
      return json(res, error.status, error.body)
    }
    if (
      !toolPruneClosed &&
      !req.aborted &&
      !responseClosed(res) &&
      !requestContext &&
      inferenceBackend !== 'api' &&
      getRouting()?.compatibility?.preserve_pruned_tool_results === true
    ) {
      const scope = dshPruneScope({ headers: req.headers, apiKey: req.presentedApiKey })
      if (scope) {
        toolPruneAttempt = toolPruneCache.prepare({
          scope,
          body: ctx.body,
          contextWindow: Number(getCapabilities(ctx.body.model)?.context_window),
          maxBodyBytes: inboundBodyLimit(getRouting(), cfg.limits.max_body_bytes),
        })
        ctx.body = toolPruneAttempt.body
        logBag.hop_meta = {
          ...logBag.hop_meta,
          tool_result_prune: { restored: toolPruneAttempt.restored, reason: toolPruneAttempt.reason },
        }
      }
    }
    const bodyCtx = createRequestBodyContext(ctx.body)
    const callerSession = extractCallerSession({ inbound, body: ctx.body, headers: req.headers })
    const executionSession = summarySession || callerSession
    const firstUserIdentity =
      extractFirstUserIdentity(ctx.body?.messages) || extractFirstUserIdentity(inbound?.messages)
    const clientDiscriminator = sessionContextDiscriminator({
      clientIp: clientIp(req),
      userAgent: req.headers['user-agent'] || '',
      apiKeyId: req.apiKeyRecord?.id ?? '',
    })
    const sessionMode = outboundSessionMode(getRouting())
    const sessionContext = {
      clientDiscriminator,
      firstUserIdentity,
      mode: sessionMode,
      routing: getRouting(),
    }
    // Pool identity comes from inbound metadata.user_id (or an explicit device_id),
    // read before outbound cleaning. API key never scopes it.
    const inboundIdentity = resolveInboundIdentity({ inbound, body: ctx.body, headers: req.headers })
    const stickyDeviceId = inboundIdentity.deviceId
    if (childDeclaredWithoutParent(inbound, req.headers)) {
      stats.errors++
      logBag.error_code = 'family_relation_required'
      logBag.error_message = 'Child request is missing parent or root session'
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: 'family_relation_required',
          message: 'Child request is missing parent or root session',
          status: 400,
        }).body,
      )
    }
    const isProbe = isParentSessionCompanion(inbound) || isParentSessionCompanion(ctx.body)
    // One-shot account and channel tests keep their sticky identity without
    // holding a session seat the main conversation needs.
    const seatless = isProbe || isShortProbeRequest(inbound)
    // Seat = this client session. Same device, other session = other slot.
    let seatKey = seatless
      ? null
      : summarySession
        ? `seat:sess:${summarySession}`
        : resolveSeatIdentity({ inbound, body: ctx.body, headers: req.headers, clientIp: clientIp(req) }).key
    // Summary forks retain parent affinity, but must not migrate/bind its
    // aliases or join its serialization queue while the parent is streaming.
    const sessionKeys = summarySession
      ? { stickyKey: null, stickyKeys: [] }
      : stickyRouter?.sessionPoolKeys
        ? stickyRouter.sessionPoolKeys(req, inbound, {
          sessionId: inboundIdentity.sessionId,
          deviceId: stickyDeviceId,
          migrate: !isProbe,
        })
        : {
          stickyKey: stickyRouter?.extractPoolKey?.(req, inbound, { platform: 'anthropic' }) || null,
          stickyKeys: stickyRouter?.collectPoolKeys?.(req, inbound, { platform: 'anthropic' }) || [],
        }
    // Sessionless batch traffic: stick (key, workload) to a small elastic group
    // of accounts instead of fanning out over the pool. See pool/batch-group.mjs.
    let batchPick = null
    let batchApplied = false
    const batchCfg = mergeBatchGroupConfig(getRouting()?.batch_group)
    if (
      batchGroupAppliesToKey(batchCfg, req.apiKeyRecord?.id) &&
      !seatless &&
      !summarySession &&
      !callerSession &&
      !stickyDeviceId &&
      seatKey
    ) {
      const workload = String(req.headers['x-heyroute-user'] || '').trim()
      const groupKey = batchGroupKey({
        keyId: req.apiKeyRecord?.id,
        seatKey,
        workloadId: /^[A-Za-z0-9_-]{8,128}$/.test(workload) ? workload : '',
      })
      if (groupKey) {
        batchPick = getBatchGroups().acquire(groupKey, batchCfg)
        res.once('close', batchPick.release)
        logBag.batch_member = `${groupKey}#${batchPick.index}${batchCfg.observe ? ' (observe)' : ''}`
        if (!batchCfg.observe) {
          batchApplied = true
          seatKey = batchMemberSeatKey(groupKey, batchPick.index)
        }
      }
    }
    const batchStickyKey = batchApplied ? scopeStickyKey(batchPick.memberKey, 'anthropic') : null
    const stickyKey = batchStickyKey || sessionKeys.stickyKey || null
    const stickyKeys = batchStickyKey ? [batchStickyKey] : sessionKeys.stickyKeys || []
    const deviceKey = stickyDeviceId ? stickyRouter?.canonicalDeviceKey?.(stickyDeviceId) || null : null
    const parentSession = explicitParentSessionId(inbound, req.headers)
    const familySession = parentSession || callerSession
    const familyTrusted =
      !!parentSession || (!!inboundIdentity.sessionId && familySession === inboundIdentity.sessionId)
    const familyKey = !familySession
      ? null
      : stickyRouter?.familyPoolKey
        ? stickyRouter.familyPoolKey(req, familySession, { trusted: familyTrusted })
        : stickyRouter?.familyKey?.(req, familySession, 'anthropic') || null
    const familyVmId = familyKey ? stickyRouter?.resolve?.(familyKey)?.vmId || null : null
    const stickyBound =
      stickyKey && typeof stickyRouter?.resolve === 'function' ? stickyRouter.resolve(stickyKey) : null
    const outboundSessionId = resolveOutboundSessionId(executionSession, {
      ...sessionContext,
      accountId: stickyBound?.accountId || '',
      boundSessionId: stickyBound?.sessionId || '',
      boundAccountId: stickyBound?.accountId || '',
      boundVmId: stickyBound?.vmId || '',
      vmId: stickyBound?.vmId || '',
      epoch: 'pending',
    })
    let routingForCacheTtl = getRouting()
    try {
      const disk = routingConfigPath ? readJsonParsedCached(routingConfigPath) : null
      if (disk) routingForCacheTtl = disk
    } catch { }
    const requestedCacheTtl = pinConversationCacheTtl(
      stickyKey || callerSession || outboundSessionId,
      resolveCacheTtl({
        headers: req.headers,
        body: apiNonAnthropic ? inbound : ctx.body,
        routing: routingForCacheTtl,
        routingFile: routingConfigPath,
      }),
    )
    let cacheTtl = requestedCacheTtl
    let preserveCacheBreakpoints = false
    const cacheBreakpoints = cacheBreakpointsFromRoutingFile(routingConfigPath)
    const openaiCompat = String(protocol || '').startsWith('openai.')
    syncClaudeKernelConfigsFromFile(cfg.paths?.project, routingConfigPath)
    // After OpenAI→Anthropic conversion so function tools already have input_schema;
    // leftover OpenAI-shaped tools are still marked (rewrite / mixed inbound).
    if (!apiNonAnthropic) ctx.body = applyEagerToolStreaming(ctx.body, getRouting())
    // Fill omitted TTLs from the resolved session default while retaining
    // explicit caller 5m/1h markers. Caller-policy API endpoints preserve
    // their own omission semantics.
    if (!apiNonAnthropic && !requestContext) {
      if (!preserveApiCallerBody) {
        ctx.body = enforceCacheTtlOrder(fillMissingCacheTtl(ctx.body, requestedCacheTtl), requestedCacheTtl)
      } else {
        ctx.body = enforceCacheTtlOrder(ctx.body, requestedCacheTtl)
      }
    }
    const preparedBody = ctx.body
    // Capture caller cache ownership before the slot boundary applies its
    // session cache policy.
    const preserveMessageCache =
      preparedBody.cache_control != null ||
      (Array.isArray(preparedBody.system) && preparedBody.system.some((block) => block?.cache_control != null)) ||
      (Array.isArray(preparedBody.messages) &&
        preparedBody.messages.some(
          (message) => Array.isArray(message?.content) && message.content.some((block) => block?.cache_control != null),
        ))
    if (inferenceBackend === 'api') {
      // The API backend forwards ordinary protocol bodies without adding slot
      // identity, billing headers, or persona text.
      if (!requestContext) {
        ctx.body = preserveApiCallerBody
          ? enforceCacheTtlOrder(ctx.body, requestedCacheTtl)
          : enforceCacheTtlOrder(fillMissingCacheTtl(ctx.body, requestedCacheTtl), requestedCacheTtl)
      }
    }

    if (inferenceBackend === 'api') {
      const managedKey = req.apiKeyRecord || null
      if (managedKey) {
        const gate = apiKeyStore.acquire(managedKey)
        if (!gate.ok) {
          stats.errors++
          return respondKeyGateError(res, gate)
        }
      }
      const clientAbort = bindClientAbort(req, res)
      const clientStream = isClientStream(inbound, req.headers)
      const publicStream = replayScope && clientStream && !apiNonAnthropic ? createIssuedToolStream() : null
      const requestedDelivery = String(
        req.headers['x-kin-delivery'] || getRouting()?.failover?.delivery_mode || 'realtime',
      )
      // Worker hop stays realtime unless the caller asked for verified.
      // stream:false only changes the client response shape (assembled JSON).
      const deliveryMode = requestedDelivery === 'verified' ? 'verified' : 'realtime'
      logBag.via = 'api-kernel'
      // This backend forwards caller cache controls unchanged. Billing must
      // use the upstream 5m/1h split, not the TTL requested for template fills.
      cacheTtl = null
      let result
      try {
        result = await runApiInference({
          req,
          res,
          cfg,
          scheduler: apiScheduler,
          picked: apiPicked,
          store: apiEndpointStore,
          protocol,
          inbound: apiInbound,
          convertedBody: ctx.body,
          clientStream,
          deliveryMode,
          signal: clientAbort.signal,
          timeoutMs: cfg.limits.upstream_timeout_ms,
          cacheTtl,
          onPublicLine: publicStream ? (line) => publicStream.observe(line) : null,
          requestContext,
          routing: getRouting(),
          redactionPrincipal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
          redactionSession: String(req.headers?.['x-claude-code-session-id'] || ''),
          converters: {
            createClaudeMessageAssembler,
            applyClaudeSSELineToMessage,
            createOpenAIChatStreamState,
            claudeSSELineToOpenAIChatChunks,
            createOpenAICompletionStreamState,
            claudeSSELineToOpenAICompletionChunks,
            createResponsesStreamState: (model, id) => createResponsesStreamState(model, id, converted.responseTools),
            claudeSSELineToResponsesEvents,
            writeSSEHeaders,
          },
        })
      } finally {
        clientAbort.settle()
        if (managedKey) {
          try {
            apiKeyStore.release(managedKey)
          } catch { }
        }
      }
      // The api backend forwards the converted body untouched: its session is the outbound one.
      logBag.outbound_session_id = sessionIdForLog(sessionIdFromOutboundBody(ctx.body) || logBag.session_id)
      if (result?.outboundBody != null) {
        logBag.outbound_summary = summarizeBody(result.outboundBody)
        if (logCtx.capture_outbound) {
          logBag.outbound_body = result.outboundBody
          if (result.outboundBodySource) logBag.outbound_body_source = result.outboundBodySource
        }
      }
      if (result?.reasoningEffort) logBag.reasoning_effort = result.reasoningEffort
      if (result?.stopReason) logBag.stop_reason = result.stopReason
      logBag.account_id = result?.accountId || null
      logBag.final_account_id = result?.accountId || null
      logBag.upstream_status = result?.upstreamStatus ?? null
      logBag.usage = usageForLog(result?.usage || result?.body?.usage || null, { cacheTtl })
      logBag.upstream_model = result?.model || null
      // TTFT is generated content; the upstream window also includes hidden reasoning.
      logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
        ? Math.max(0, result.firstTokenAt - logCtx.t0)
        : (result?.ttftMs ?? null)
      logBag.first_byte_ms = Number.isFinite(result?.firstByteAt)
        ? Math.max(0, result.firstByteAt - logCtx.t0)
        : (result?.firstByteMs ?? null)
      logBag.generation_ms = result?.generationMs ?? null
      logBag.final_state = result?.terminalState || null
      logBag.attempt_count = result?.endpointId ? 1 : 0
      if (result?.upstreamStatus != null) afterHop(result)
      attachPricing(logBag, {
        managedKey,
        rateMultiplier: deps.groupsRepo.rateMultiplier(managedKey?.group_id ?? 1),
        bill: !!(result?.ok && managedKey),
      })
      if (clientStream) {
        if (result?.ok && !logBag.risk_upstream_reason) rememberPublic(publicStream?.completedContent())
        if (isClientCancelledResult(result)) return finishClientCancel(res, result, logBag)
        if (!res.headersSent) {
          const mapped = mapProtocolClientError(result, logBag, 'api_pool_exhausted')
          if (!isClientCancelledResult(result)) stats.errors++
          return sendMapped(res, mapped)
        }
        if (logBag.risk_upstream_reason && !apiNonAnthropic && protocol !== 'anthropic.messages') {
          const mapped = mapProtocolClientError(result, logBag, 'upstream_error')
          res.write(`data: ${JSON.stringify(mapped.body)}\n\n`)
          return res.end()
        }
        if (result?.ok && protocol !== 'anthropic.messages') res.write('data: [DONE]\n\n')
        return res.end()
      }
      if (!result?.ok || logBag.risk_upstream_reason || isIncompleteAssistantMessage(result)) {
        if (isClientCancelledResult(result)) return finishClientCancel(res, result, logBag)
        const failed = isIncompleteAssistantMessage(result) ? incompleteAssistantClientError(result) : result
        const mapped = mapProtocolClientError(failed, logBag, failed?.body?.error?.code || 'upstream_error')
        stats.errors++
        return sendMapped(res, mapped)
      }
      const clientBody = result.body
      let output
      if (protocol === 'anthropic.messages') output = clientBody
      else if (protocol === 'openai.chat') output = fromClaudeToOpenAIChat(clientBody, inbound.model)
      else if (protocol === 'openai.completions') output = fromClaudeToOpenAICompletions(clientBody, inbound.model)
      else
        output = apiOpenAI
          ? result.body
          : fromClaudeToResponses(
            clientBody,
            inbound.model,
            result.endpointId,
            converted.mode,
            converted.responseTools,
          )
      return sendPublicJson(output)
    }

    const canonicalBody = officialMessagesBody(ctx.body)
    const streamKeepaliveMs = Number(
      getRouting()?.failover?.stream_keepalive_ms ?? cfg.limits.stream_keepalive_ms ?? 15_000,
    )
    // First downstream byte during a queue wait. Short misses stay HTTP 429/529;
    // anything still waiting past this writes SSE so Cloudflare does not 524.
    const queueKeepaliveDelay = queueKeepaliveDelayMs(getRouting(), cfg.limits?.queue_keepalive_delay_ms)
    const streamIdleTimeoutMs = resolveStreamIdleTimeoutMs(getRouting(), cfg)
    const managedKey = req.apiKeyRecord || null
    if (managedKey) {
      const gate = apiKeyStore.acquire(managedKey)
      if (!gate.ok) {
        stats.errors++
        return respondKeyGateError(res, gate)
      }
    }

    const clientAbort = bindClientAbort(req, res)

    const clientStream = isClientStream(inbound, req.headers)
    const streamTracker = clientStream && protocol === 'anthropic.messages' ? createAnthropicStreamTracker() : null
    const anthropicSseErrorRemapper =
      clientStream && protocol === 'anthropic.messages'
        ? createAnthropicSseErrorRemapper({
          isStarted: () => streamTracker?.hasStarted() === true,
          // The client is told to retry, so the real cause has to survive here or
          // it survives nowhere: this relay path sets no other logBag fields, and
          // a deterministic capture fault would otherwise read exactly like a
          // transient disconnect while the client retries into it.
          onRetryableTruncation: (payload, mapped) => {
            const raw = payload?.error || payload || {}
            logBag.client_error_type = 'rate_limit_error'
            logBag.truncation_reason = 'mid_stream_error'
            logBag.error_code = raw.code || raw.type || mapped?.body?.error?.code || logBag.error_code || null
            logBag.error_message = raw.message || mapped?.body?.error?.message || logBag.error_message || null
          },
        })
        : null
    // One keepalive for the whole Claude stream, including session/seat queues
    // and the gaps between failover attempts. OpenAI keeps its per-attempt one.
    const anthropicKeepalive =
      clientStream && protocol === 'anthropic.messages' && streamKeepaliveMs > 0
        ? createDownstreamKeepalive({
          intervalMs: streamKeepaliveMs,
          userAgent: req.headers['user-agent'] || req.headers['User-Agent'] || '',
          protocol,
          write: (chunk) => {
            if (res.writableEnded || res.destroyed) return
            if (!res.headersSent) writeSSEHeaders(res)
            res.write(chunk)
          },
        })
        : null
    anthropicKeepalive?.armAfter(queueKeepaliveDelay)
    const upstreamStream = true
    const requestedDelivery = String(
      req.headers['x-kin-delivery'] || getRouting()?.failover?.delivery_mode || 'realtime',
    )
    // Worker hop stays realtime unless the caller asked for verified.
    // stream:false only changes the client response shape (assembled JSON).
    const deliveryMode = requestedDelivery === 'verified' ? 'verified' : 'realtime'
    const allowQueue = queueAllowedByHeaders(req.headers)
    // A master-key pin is panel test-chat / diagnostics (manage). Everything else is dispatch.
    const ownerScope = panelDiagnostics ? { type: 'any' } : ownerScopeFromRequest(req, apiKeyStore?.users)
    // Cache bypass is a client hint; only authenticated master-key probes may skip accounting.
    const healthReal = req.apiKeyKind === 'master' && isHealthRealBypass(req.headers)
    // Cache lives per account; a failover to another account starts cold by design.
    // The image floor follows the caller session across accounts, scoped to its key.
    // Returns the body to send: the image floor and break anchor may rewrite it.
    const imageKey = callerSession ? `${req.apiKeyRecord?.id || req.apiKeyKind || ''}:${callerSession}` : null
    const noteCachePrefix = (selected, sessionId, body) => {
      if (!sessionId) return body
      const key = `${selected.accountId}:${sessionId}`
      const { body: prepared, ...prefix } = prepareCachePrefix(key, body, Date.now(), {
        imageKey,
        preserveMessageCache,
        ctx: bodyCtx,
      }) || { body }
      logBag.cache_prefix = prefix
      logBag.cache_prefix_key = key
      if (prefix.image_floor_moved) {
        console.warn(
          `[cache-prefix] request ${logCtx.request_id} turn ${prefix.turn} image floor messages[${prefix.image_floor}]`,
        )
      }
      if (!prefix.break) return prepared
      const where = formatCacheBreak(prefix)
      const anchor = prefix.anchor == null ? '' : `; anchored messages[${prefix.anchor}]`
      const checkpoint = prefix.checkpoint == null ? '' : `; checkpoint messages[${prefix.checkpoint}]`
      console.warn(
        `[cache-prefix] request ${logCtx.request_id} turn ${prefix.turn} broke at ${where}${anchor}${checkpoint}`,
      )
      return prepared
    }
    // Keep the envelope separately; only the CLI send boundary owns final headers.
    // Clear each attempt so a failed retry cannot retain the previous hop's snapshot.
    const noteOutboundEnvelope = (envelope) => {
      if (logCtx.capture_outbound) logBag.outbound_body = envelope?.body ?? null
      if (envelope?.body) logBag.reasoning_effort = loggedReasoningEffort(envelope.body)
      logBag.worker_envelope_headers = envelope?.headers ? redactHeaders(envelope.headers) : null
      logBag.outbound_headers = null
      logBag.outbound_headers_source = 'unavailable'
    }
    const noteOutboundHeaders = (headers, extra = {}) => {
      if (!logCtx.capture_outbound) return
      logBag.outbound_headers = redactHeaders(headers)
      logBag.outbound_headers_source = 'cli_final'
      if (extra?.body != null) {
        logBag.outbound_body = extra.body
        logBag.outbound_body_source = 'cli_final'
        logBag.outbound_body_truncated = extra.body_truncated === true
      }
    }
    let result
    try {
      result = await getFailoverRunner().run({
        requestId: logCtx.request_id,
        canonicalBody,
        model: canonicalBody.model,
        stickyKey: isProbe ? null : stickyKey,
        stickyKeys: isProbe ? [] : stickyKeys,
        // Set only when a group member actually supplied the sticky key.
        batchMember: !isProbe && batchApplied,
        stickyDeviceId,
        deviceKey,
        skipSessionSeat: seatless,
        familyKey: summarySession ? null : familyKey,
        summarySession,
        rootSessionId: seatless && !summarySession ? null : subagentRootSession(inbound, req.headers, !!summarySession),
        seatKey,
        familyVmId,
        pinVmId,
        ownerScope,
        keyScope,
        countUsage: !healthReal,
        quotaRequest: {
          body: canonicalBody,
          sessionId: outboundSessionId || callerSession || stickyKey,
          preserveMessageCache,
          bodyCtx,
        },
        stream: upstreamStream,
        deliveryMode,
        allowQueue,
        signal: clientAbort.signal,
        applyAttempt: async (body, selected, extra = {}) => {
          // Only this account's own thinking replays as thinking. Another
          // account's signature, or one with no record, goes out as text.
          const owned = filterThinkingForAccount(body, selected.accountId, thinkingOwnerStore)
          body = owned.body
          if (owned.kept || owned.converted || owned.dropped) {
            const { kept, converted, dropped, unknown } = owned
            logBag.hop_meta = {
              ...logBag.hop_meta,
              thinking_owner: { account_id: selected.accountId, kept, converted, dropped, unknown },
            }
          }
          const attemptStartedAt = extra.attemptStartedAt ?? Date.now()
          // The runner snapshots after this session's queue turn, before VM prebinding.
          const attemptBound = extra.stickyBound
          const keptSession = extra.freshSlot ? '' : attemptBound?.sessionId || ''
          const keptAccount = extra.freshSlot ? '' : attemptBound?.accountId || ''
          const keptVm = extra.freshSlot ? '' : attemptBound?.vmId || ''
          const attemptSessionId = resolveOutboundSessionId(executionSession, {
            ...sessionContext,
            accountId: selected.accountId,
            boundSessionId: keptSession,
            boundAccountId: keptAccount,
            boundVmId: keptVm,
            vmId: selected.vmId,
            epoch: extra.freshSlot
              ? `slot:${selected.slotIndex ?? 'x'}:${attemptStartedAt}`
              : `${attemptStartedAt}:${selected.vmId || extra.attemptNo || ''}`,
          })
          if (scopedRiskGate) {
            const blocked = await applyProtocolIntercept({
              ...gateArgs,
              body: auditBody,
              account: scopeAccountFromVm(selected?.vm, findAccount(accountQuota, selected?.vm)?.unified),
              bodyCtx: earlyBodyCtx,
              skipMandatory: true,
              interceptSessionKey: attemptSessionId ? `${selected.accountId}:${attemptSessionId}` : null,
            })
            if (blocked) {
              const error = new Error('response already sent')
              error.code = 'response_sent'
              throw error
            }
          }
          const identity = loadVmIdentity(selected.exec)
          if (identity && attemptSessionId) identity.callerSessionId = attemptSessionId
          const credMode = credentialModeFromOauth(selected.vm?.claude || {})
          let routingNow = getRouting()
          try {
            const disk = readJsonParsedCached(routingConfigPath)
            if (disk) routingNow = disk
          } catch {
            // A mid-write routing file keeps the in-memory snapshot for this request.
          }
          const repaired = extra.repaired === true
          // An upstream that refused the sampling fields themselves gets a retry
          // with none of them; the assembly rebuilds from caller input after the
          // repairs replay, so the decision has to ride along to it.
          const dropSampling = (extra.repairs || []).some((policy) => policy?.reason === 'sampling_repairable')
          const preserveThinkingBlocks =
            !repaired &&
            routingNow?.failover?.signature_repair !== true &&
            (!keptAccount || keptAccount === selected.accountId)
          let hopBody = body
          cacheTtl = requestedCacheTtl
          if (!requestContext) {
            hopBody = officialMessagesBody(
              enforceCacheTtlOrder(fillMissingCacheTtl(shallowCopyBody(preparedBody), requestedCacheTtl), requestedCacheTtl),
            )
            for (const policy of extra.repairs || []) hopBody = repairAnthropicRequest(hopBody, policy)
          }
          logBag.inference_engine = resolveInferenceEngine(selected.vm, routingNow)
          // 推理驱动(Tui / Cli):按槽位当前保存的设置,和 worker 收到的 cli_mode 同一来源。
          logBag.cli_mode = resolveCliMode(getVm(cfg.paths.project, selected.vmId) || selected.vm, routingNow) || null
          if (selected.vmId) logBag.vm_id = selected.vmId
          logBag.provider = 'native_claude_cli'
          const prepared = prepareOutboundEnvelope({
            requestContext,
            canonicalBody: hopBody,
            inbound,
            identity,
            sessionId: attemptSessionId,
            accountId: selected.accountId,
            boundSessionId: keptSession,
            boundAccountId: keptAccount,
            boundVmId: keptVm,
            vmId: selected.vmId,
            epoch: attemptStartedAt,
            mode: sessionMode,
            routing: routingNow,
            clientDiscriminator,
            firstUserIdentity,
            apiKeyId: req.apiKeyRecord?.id ?? '',
            stream: upstreamStream,
            cacheControlLimit: Number(getRouting()?.compatibility?.cache_control_limit) || 4,
            toolNameRewrite: openaiCompat ? false : getRouting()?.compatibility?.tool_name_rewrite !== false,
            cacheTtl,
            cacheBreakpoints,
            preserveThinkingBlocks,
            reqHeaders: req.headers,
            homeDir: selected.exec?.homeDir || '',
            credentialMode: credMode,
            authScheme: isApiKeyMode(credMode) ? 'apikey' : 'oauth',
            want1m,
            dropSampling,
          })
          const outbound = noteCachePrefix(selected, attemptSessionId, prepared.body)
          logBag.outbound_summary = summarizeBody(outbound)
          logBag.cache_continuity = describeCacheContinuity({
            inbound,
            outbound,
            layer: 'node_object',
            ttl: cacheTtl,
            sessionId: attemptSessionId,
            vmId: selected.vmId,
            accountId: selected.accountId,
            requestId: logCtx.request_id,
            ctx: bodyCtx,
          })
          logBag.outbound_session_id = sessionIdForLog(sessionIdFromOutboundBody(outbound) || attemptSessionId)
          return {
            body: outbound,
            meta: {
              toolNames: composeToolNames(inboundToolReverse, prepared.toolNames),
              sessionId: attemptSessionId,
              repaired,
              dropSampling,
            },
          }
        },
        onUpstreamRisk: afterHop,
        callAttempt: async ({ candidate, body, attemptMeta, deliveryMode: attemptDelivery, signal, onCommit }) => {
          if (!clientStream) {
            return streamAndAssembleClaudeMessage({
              candidate,
              body,
              reqHeaders: req.headers,
              timeoutMs: cfg.limits.upstream_timeout_ms,
              idleTimeoutMs: streamIdleTimeoutMs,
              signal,
              deliveryMode: attemptDelivery,
              toolNames: attemptMeta?.toolNames || {},
              cacheTtl,
              preserveCacheBreakpoints,
              repaired: attemptMeta?.repaired === true,
              dropSampling: attemptMeta?.dropSampling === true,
              requestContext: attemptMeta?.requestContext || requestContext,
              sessionId: attemptMeta?.sessionId || '',
              want1m,
              routing: getRouting(),
              noGoFallback: !!pinVmId,
              onEnvelope: noteOutboundEnvelope,
              onOutboundHeaders: noteOutboundHeaders,
              onCliCalls: (calls) => collectCliCalls(calls, cliParent),
              redactionPrincipal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
              redactionSession: String(req.headers?.['x-claude-code-session-id'] || ''),
            })
          }
          const publicStream = replayScope ? createIssuedToolStream() : null
          let state
          if (protocol === 'openai.chat') {
            state = createOpenAIChatStreamState(inbound.model || body.model, candidate.vmId)
          } else if (protocol === 'openai.completions') {
            state = createOpenAICompletionStreamState(inbound.model || body.model, candidate.vmId)
          } else if (protocol === 'openai.responses') {
            state = createResponsesStreamState(inbound.model || body.model, candidate.vmId, converted.responseTools)
          }
          const keepalive =
            anthropicKeepalive ||
            createDownstreamKeepalive({
              intervalMs: streamKeepaliveMs,
              userAgent: req.headers['user-agent'] || req.headers['User-Agent'] || '',
              protocol,
              write: (chunk) => {
                if (res.writableEnded || res.destroyed) return
                if (!res.headersSent) writeSSEHeaders(res)
                res.write(chunk)
              },
            })
          keepalive.arm()
          try {
            const streamed = await dispatchStreamInference({
              exec: candidate.exec,
              cacheTtl,
              preserveCacheBreakpoints,
              repaired: attemptMeta?.repaired === true,
              dropSampling: attemptMeta?.dropSampling === true,
              requestContext: attemptMeta?.requestContext || requestContext,
              sessionId: attemptMeta?.sessionId || '',
              body,
              reqHeaders: req.headers,
              timeoutMs: cfg.limits.upstream_timeout_ms,
              idleTimeoutMs: streamIdleTimeoutMs,
              identity: loadVmIdentity(candidate.exec),
              signal,
              deliveryMode: attemptDelivery,
              want1m,
              routing: getRouting(),
              slotWaitMs: candidate.slotWaitMs,
              slotWaitDeadlineMs: candidate.slotWaitDeadlineMs,
              noGoFallback: !!pinVmId,
              ensureCredential: (exec) => ensureWorkerCredential(exec),
              redactionPrincipal: req.apiKeyRecord?.id || (req.apiKeyKind === 'master' ? 'master' : ''),
              redactionSession: String(req.headers?.['x-claude-code-session-id'] || ''),
              onEnvelope: noteOutboundEnvelope,
              onOutboundHeaders: noteOutboundHeaders,
              onCliCalls: (calls) => collectCliCalls(calls, cliParent),
              onCommit: () => {
                if (protocol === 'anthropic.messages' && !res.headersSent) writeSSEHeaders(res)
                onCommit()
              },
              onEvent: async (line) => {
                if (/response_headers/.test(String(line))) return
                line = restoreToolNamesInSSELine(line, attemptMeta?.toolNames || {})
                keepalive.observeLine(line)
                if (protocol === 'anthropic.messages') {
                  streamTracker?.observe(line)
                  if (!res.headersSent) writeSSEHeaders(res)
                  const outbound = anthropicSseErrorRemapper ? anthropicSseErrorRemapper.remapLine(line) : line
                  res.write(String(outbound).endsWith('\n') ? String(outbound) : String(outbound) + '\n')
                  publicStream?.observe(outbound)
                  return
                }
                const writeChunks = (chunks) => {
                  if (!chunks.length) return
                  if (!res.headersSent) writeSSEHeaders(res)
                  for (const chunk of chunks) {
                    const event = protocol === 'openai.responses' ? `event: ${chunk.type}\n` : ''
                    res.write(`${event}data: ${JSON.stringify(chunk)}\n\n`)
                  }
                }
                if (protocol === 'openai.chat') {
                  writeChunks(claudeSSELineToOpenAIChatChunks(line, state))
                  return
                }
                if (protocol === 'openai.completions') {
                  writeChunks(claudeSSELineToOpenAICompletionChunks(line, state))
                  return
                }
                writeChunks(claudeSSELineToResponsesEvents(line, state))
              },
            })
            if (streamed?.ok) rememberPublic(publicStream?.completedContent())
            return streamed
          } finally {
            if (anthropicKeepalive) anthropicKeepalive.endAttempt()
            else keepalive.stop()
          }
        },
      })
    } finally {
      anthropicKeepalive?.stop()
      clientAbort.settle()
      if (managedKey) {
        try {
          apiKeyStore.release(managedKey)
        } catch { }
      }
    }

    if (result?.responseSent) return

    result = acceptAssistantHop(result)
    if (result?.finalState === 'verified' && logBag.cache_prefix_key) {
      confirmCachePrefix(logBag.cache_prefix_key, Date.now(), {
        intercept: jevInterceptSessionCache(inbound, ctx.body, { ctx: bodyCtx }),
      })
    }
    logBag.vm_id = result?.vmId || null
    logBag.account_id = result?.accountId || null
    logBag.final_account_id = result?.accountId || null
    if (result?.accountId && (result.ok || result.committed))
      recordThinkingOwners(result.body, result.accountId, thinkingOwnerStore)
    // Zero executions is a real 0, not unknown; the VM is the last one that ran.
    logBag.attempt_count = result?.attemptCount ?? 0
    logBag.final_state = result?.finalState || result?.terminalState || null
    logBag.upstream_status = result?.upstreamStatus ?? (result?.attemptCount > 0 ? result.status : null)
    logBag.usage = usageForLog(result?.usage || result?.body?.usage || null, {
      cacheTtl,
      requestedSpeed: wantsFastMode(ctx.body) ? 'fast' : null,
    })
    logBag.upstream_model = result?.body?.model || result?.model || null
    // Kernel stream firstTokenAt is generated content; include admission/setup via t0.
    logBag.first_token_ms = Number.isFinite(result?.firstTokenAt)
      ? Math.max(0, result.firstTokenAt - logCtx.t0)
      : (result?.ttftMs ?? null)
    logBag.first_byte_ms = Number.isFinite(result?.firstByteAt)
      ? Math.max(0, result.firstByteAt - logCtx.t0)
      : (result?.firstByteMs ?? null)
    logBag.generation_ms = result?.generationMs ?? null
    logBag.stop_reason = result?.body?.stop_reason || result?.stopReason || null
    logBag.via = result?.via || 'go-worker-pool'
    if (result?.finalState === 'content_filter' || logBag.stop_reason === 'refusal') {
      logBag.error_code = logBag.error_code || 'content_filter_refusal'
      logBag.error_message = logBag.error_message || 'upstream stop_reason=refusal'
    }
    if (!observedHop && result?.attemptCount > 0) afterHop(result)

    // Zero-execution rejections (e.g. session_home_slot_busy) never reached generation.
    if (result?.accountId && result.attemptCount !== 0) {
      try {
        const limitText = [
          logBag.error_message,
          result?.body?.error?.message,
          result?.error?.message,
          typeof result?.error === 'string' ? result.error : '',
        ]
          .filter(Boolean)
          .join('\n')
        const headers = extraHeadersFromLimitError(limitText, result.headers || {})
        const exhausted = isAccountQuotaExhausted(result, limitText)
        const headerTiming = {
          requestStartedAt: result.attemptStartedAt ?? logCtx.t0,
          ...(result.attemptResetGenerations ? { resetGenerations: result.attemptResetGenerations } : {}),
        }
        accountQuota.ingestHeaders(result.accountId, headers, healthReal ? null : logBag.usage, {
          exhausted,
          status: result.status,
          countRequest: !healthReal,
          ...headerTiming,
        })
        const pool = typeof deps.getPoolScheduler === 'function' ? deps.getPoolScheduler() : deps.poolScheduler
        // Live `5h-status` on every response; `allowed` is the only early unblock.
        if (!exhausted) {
          pool?.rateLimitService?.updateSessionWindow?.({
            accountId: result.accountId,
            vmId: result.vmId || null,
            headers: result.headers || {},
            ...headerTiming,
          })
        }
        if (pool?.syncQuotaSchedule && result.vmId && cfg?.paths?.project) {
          const vm = getVm(cfg.paths.project, result.vmId)
          if (vm) pool.syncQuotaSchedule(vm)
        }
      } catch { }
      attachPricing(logBag, {
        managedKey,
        rateMultiplier: deps.groupsRepo.rateMultiplier(managedKey?.group_id ?? 1),
        bill: !!managedKey,
      })
    }

    if (clientStream) {
      if (isClientCancelledResult(result)) return finishClientCancel(res, result, logBag)
      if (!res.headersSent) {
        const mapped = mapProtocolClientError(result, logBag, result?.body?.error?.code || 'upstream_error')
        if (!isClientCancelledResult(result) && mapped.body?.error?.code !== 'client_cancelled') stats.errors++
        return sendMapped(res, mapped)
      }
      if (logBag.risk_upstream_reason && protocol !== 'anthropic.messages') {
        const mapped = mapProtocolClientError(result, logBag, 'upstream_error')
        res.write(`data: ${JSON.stringify(mapped.body)}\n\n`)
        return res.end()
      }
      if (result?.ok && protocol !== 'anthropic.messages') {
        res.write('data: [DONE]\n\n')
      }
      if (!result?.ok) {
        stats.errors++
        logBag.error_code = result?.body?.error?.code || 'stream_incomplete'
        logBag.error_message = result?.body?.error?.message || 'Stream did not reach a verified terminal state'
        if (protocol === 'openai.responses' && !res.writableEnded) {
          const { code, message, param = null } = mapProtocolClientError(result, logBag, logBag.error_code).body.error
          res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', code, message, param })}\n\n`)
          return res.end()
        }
        if (
          (logBag.error_code === ErrorCode.CLUSTER_DELIVERY_UNCONFIRMED ||
            logBag.error_code === ErrorCode.SLOT_OAUTH_UNAVAILABLE) &&
          !res.writableEnded
        ) {
          const { body } = mapProtocolClientError(result, logBag, logBag.error_code)
          if (protocol === 'anthropic.messages') {
            if (!streamTracker?.isFinished()) res.write(buildAnthropicSseError(body.error))
          } else {
            res.write(`data: ${JSON.stringify(body)}\n\n`)
          }
          return res.end()
        }
        const closing = isRecoverableTruncation(result) && !res.writableEnded ? streamTracker?.closingEvents() : null
        if (closing) res.write(closing)
        else if (protocol === 'anthropic.messages' && !res.writableEnded && !streamTracker?.isFinished()) {
          const mapped = mapProtocolClientError(result, logBag, logBag.error_code)
          const mappedErr = mapped.body?.error || {}
          if (streamTracker?.hasStarted() === true) {
            // A started stream that cannot close cleanly asks the client to retry.
            logBag.client_error_type = 'rate_limit_error'
            logBag.truncation_reason = truncationReason(result, streamTracker)
            res.write(buildRetryableTruncationError())
          } else {
            res.write(buildAnthropicSseError(mappedErr, result?.poolReason))
          }
        }
      }
      return res.end()
    }

    if (!result?.ok || logBag.risk_upstream_reason || isIncompleteAssistantMessage(result)) {
      if (isClientCancelledResult(result)) return finishClientCancel(res, result, logBag)
      const failed = isIncompleteAssistantMessage(result) ? incompleteAssistantClientError(result) : result
      const mapped = mapProtocolClientError(failed, logBag, failed?.body?.error?.code || 'upstream_error')
      if (mapped.body?.error?.code !== 'client_cancelled') stats.errors++
      return sendMapped(res, mapped)
    }

    let output
    const clientBody = result.body
    if (protocol === 'anthropic.messages') {
      output = { ...clientBody }
      if (String(req.headers['x-kin-debug'] || '') === '1') {
        output.kin = {
          vm_id: result.vmId,
          account_id: result.accountId,
          attempts: result.attemptCount,
          terminal_state: result.finalState,
        }
      }
    } else if (protocol === 'openai.chat') {
      output = fromClaudeToOpenAIChat(clientBody, inbound.model, result.vmId, converted.mode)
    } else if (protocol === 'openai.completions') {
      output = fromClaudeToOpenAICompletions(clientBody, inbound.model)
    } else {
      output = fromClaudeToResponses(clientBody, inbound.model, result.vmId, converted.mode, converted.responseTools)
    }
    ctx = applyIntercept(cfg.intercept.rules, 'before_client', { ...ctx, body: output })
    return sendPublicJson(ctx.body)
  }

  /** POST /v1/alpha/search (Codex web search): same logging, auth and body handling as handleProtocol. */
  async function handleSearch(req, res, pathName) {
    const protocol = 'openai.search'
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    // 日志页实时显示进行中的请求;连接异常关闭(没有 finish)时也移除。
    res.once('close', () => requestLog.endLive?.(logCtx))
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_summary: null,
      upstream_status: null,
      vm_id: null,
      account_id: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'codex-search',
      attempt_count: null,
      final_state: null,
    }
    requestLog.trackLive?.(logCtx, { req, bag: logBag })
    res.on('finish', () => {
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          plan_id: req.planAttribution?.plan_id ?? null,
          plan_weights: req.planAttribution?.plan_weights ?? null,
          group_id: groupId,
          rate_multiplier: deps.groupsRepo.rateMultiplier(groupId),
          ...logBag,
        })
      } catch { }
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }
    let body
    try {
      body = await readBody(req, inboundBodyLimit(getRouting(), cfg.limits.max_body_bytes))
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    logBag.model = typeof body?.model === 'string' ? body.model : null
    if (deps.checkPlanQuota && req.apiKeyRecord?.user_id) {
      const planGate = deps.checkPlanQuota(req.apiKeyRecord.user_id, typeof body?.model === 'string' ? body.model : '', req.apiKeyRecord)
      if (!planGate.ok) {
        logBag.error_code = 'plan_quota_exhausted'
        logBag.error_message = planGate.message || '当前额度不足'
        return json(res, planGate.status || 402, planGate.body)
      }
      req.planAttribution = planAttributionOf(planGate)
    }
    logBag.inbound_summary = summarizeBody(body)
    if (rejectKeyModel(req, res, protocol, body?.model, logBag)) return
    return runWithCodexKey(req, res, logBag, () =>
      handleCodexSearch({
        req,
        res,
        body,
        logBag,
        stats,
        json,
        routing: getRouting() || {},
        projectRoot: cfg.paths.project,
        stickyRouter,
        ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
      }),
    )
  }

  /** Field names and image count only: Images bodies carry base64 uploads. */
  function summarizeImagesBody(body) {
    if (!body || typeof body !== 'object') return null
    return {
      model: typeof body.model === 'string' ? body.model : null,
      fields: Object.keys(body).sort(),
      images: Array.isArray(body.images) ? body.images.length : body.image ? 1 : 0,
      mask: body.mask != null,
    }
  }

  /**
   * Chat Completions / Responses turn on an image model: one Images call (generation, or edit
   * when the last user message carries images) answered in the caller's protocol. The row is
   * an Images row, so it bills image usage alone like /v1/images.
   */
  async function serveImageModelTurn({ req, res, protocol, body, logBag }) {
    const turn = imagesRequestFromTurn(protocol, body)
    if (!turn.ok) {
      stats.errors++
      logBag.error_code = turn.code
      logBag.error_message = turn.message
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: turn.code,
          message: turn.message,
          status: 400,
          param: turn.param,
        }).body,
      )
    }
    logBag.protocol = 'openai.images'
    logBag.inbound_summary = summarizeImagesBody(turn.body)
    const stream = isClientStream(body, req.headers)
    const streamKeepaliveMs = Number(
      getRouting()?.failover?.stream_keepalive_ms ?? cfg.limits.stream_keepalive_ms ?? 15_000,
    )
    // Generation takes minutes: past the queue delay a stream commits SSE and pings so a
    // proxy in front does not time out. Before that, failures keep their HTTP status.
    const keepalive =
      stream && streamKeepaliveMs > 0
        ? createDownstreamKeepalive({
          intervalMs: streamKeepaliveMs,
          protocol,
          write: (chunk) => {
            if (responseClosed(res)) return
            if (!res.headersSent) writeSSEHeaders(res)
            res.write(chunk)
          },
        })
        : null
    let reply = null
    try {
      await runWithCodexKey(req, res, logBag, () => {
        keepalive?.armAfter(queueKeepaliveDelayMs(getRouting(), cfg.limits?.queue_keepalive_delay_ms))
        return handleCodexImages({
          req,
          res,
          kind: turn.kind,
          body: turn.body,
          logBag,
          stats,
          json: (_res, status, payload) => {
            reply = { status, payload }
          },
          routing: getRouting() || {},
          projectRoot: cfg.paths.project,
          stickyRouter,
          ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
          ops: deps.codexOps || {},
        })
      })
    } finally {
      keepalive?.stop()
    }
    if (responseClosed(res)) return
    if (!reply) {
      // Client gone (cancelled) or the key gate already answered.
      if (res.headersSent && !res.writableEnded) res.end()
      return
    }
    let { status, payload } = reply
    if (status < 400) {
      const answer = imageModelAnswer(protocol, payload, {
        model: body.model,
        stream,
        includeUsage: body.stream_options?.include_usage === true,
      })
      if (answer.ok) {
        if (!stream) return json(res, 200, answer.body)
        if (!res.headersSent) writeSSEHeaders(res)
        res.write(answer.sse)
        return res.end()
      }
      stats.errors++
      logBag.final_state = 'upstream_error'
      logBag.error_code = answer.code
      logBag.error_message = answer.message
      status = 502
      payload = { error: { type: 'api_error', code: answer.code, message: answer.message } }
    } else if (!logBag.error_message) {
      logBag.error_message = payload?.error?.message || null
    }
    if (!res.headersSent) return json(res, status, payload)
    res.write(imageModelStreamError(protocol, payload))
    return res.end()
  }

  /** POST /v1/images/{generations,edits}: same logging and auth as search; edits also take multipart. */
  async function handleImages(req, res, pathName, kind) {
    const protocol = 'openai.images'
    const logCtx = requestLog.start(req, { protocol, pathName })
    res._kinRequestId = logCtx.request_id
    // 日志页实时显示进行中的请求;连接异常关闭(没有 finish)时也移除。
    res.once('close', () => requestLog.endLive?.(logCtx))
    requestLog.tapResponse?.(logCtx, res)
    const logBag = {
      protocol,
      model: null,
      stream: false,
      inbound_summary: null,
      upstream_status: null,
      vm_id: null,
      account_id: null,
      usage: null,
      error_code: null,
      error_message: null,
      via: 'codex-images',
      attempt_count: null,
      final_state: null,
    }
    requestLog.trackLive?.(logCtx, { req, bag: logBag })
    res.on('finish', () => {
      try {
        const groupId = req.apiKeyRecord?.group_id ?? 1
        requestLog.finish(logCtx, {
          status: res.statusCode || 0,
          api_key_kind: req.apiKeyKind || null,
          api_key_id: req.apiKeyRecord?.id || null,
          user_id: req.apiKeyRecord?.user_id ?? null,
          plan_id: req.planAttribution?.plan_id ?? null,
          plan_weights: req.planAttribution?.plan_weights ?? null,
          group_id: groupId,
          rate_multiplier: deps.groupsRepo.rateMultiplier(groupId),
          ...logBag,
        })
      } catch { }
    })
    if (!requireAuth(req, res)) {
      logBag.error_code = req.authError?.code || ErrorCode.INVALID_API_KEY
      logBag.error_message = req.authError?.message || 'Invalid credentials'
      logBag.api_key_presented = presentedApiKeyForLog(req.presentedApiKey)
      return
    }
    let body
    try {
      const raw = await readRawBody(req, inboundBodyLimit(getRouting(), cfg.limits.max_body_bytes))
      const contentType = req.headers?.['content-type']
      if (kind === 'edits' && isMultipartFormData(contentType)) {
        const converted = await normalizeImageEditBody(raw, contentType)
        if (!converted.ok) {
          stats.errors++
          logBag.error_code = 'invalid_image_edit'
          logBag.error_message = converted.message
          return json(
            res,
            400,
            makeError({
              type: ErrorType.INVALID_REQUEST,
              code: 'invalid_image_edit',
              message: converted.message,
              status: 400,
            }).body,
          )
        }
        body = converted.body
      } else {
        const text = raw.toString('utf8')
        body = text ? JSON.parse(text) : {}
      }
    } catch (error) {
      stats.errors++
      logBag.error_code = error?.body?.error?.code || ErrorCode.INVALID_JSON
      logBag.error_message = error?.body?.error?.message || String(error?.message || error)
      if (error?.body?.error) return json(res, error.status || 400, error.body)
      return json(
        res,
        400,
        makeError({
          type: ErrorType.INVALID_REQUEST,
          code: ErrorCode.INVALID_JSON,
          message: String(error?.message || error),
          status: 400,
        }).body,
      )
    }
    logBag.model = typeof body?.model === 'string' ? body.model : null
    if (deps.checkPlanQuota && req.apiKeyRecord?.user_id) {
      const planGate = deps.checkPlanQuota(req.apiKeyRecord.user_id, typeof body?.model === 'string' ? body.model : '', req.apiKeyRecord)
      if (!planGate.ok) {
        logBag.error_code = 'plan_quota_exhausted'
        logBag.error_message = planGate.message || '当前额度不足'
        return json(res, planGate.status || 402, planGate.body)
      }
      req.planAttribution = planAttributionOf(planGate)
    }
    logBag.inbound_summary = summarizeImagesBody(body)
    // No model means the upstream default, which a limited key cannot name.
    if (rejectKeyModel(req, res, protocol, body?.model, logBag)) return
    return runWithCodexKey(req, res, logBag, () =>
      handleCodexImages({
        req,
        res,
        kind,
        body,
        logBag,
        stats,
        json,
        routing: getRouting() || {},
        projectRoot: cfg.paths.project,
        stickyRouter,
        ownerScope: ownerScopeFromRequest(req, apiKeyStore?.users),
      }),
    )
  }

  return {
    handleProtocol,
    handleSearch,
    handleImages,
    mapProtocolClientError,
    applyProtocolIntercept,
    streamAndAssembleClaudeMessage,
  }
}
