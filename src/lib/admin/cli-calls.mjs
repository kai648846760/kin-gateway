/**
 * CLI internal calls: the API calls a slot's own CLI makes beside the turn.
 *
 * Claude Code asks Anthropic for more than the caller's reply: a session
 * title, the suggestion after a turn, a cache warm, the summary behind
 * /compact. The worker's tap sees each of those replies, and the worker
 * reports their usage (worker cli_usage) with the turn that was running.
 * The gateway never counted them as anything: the request row holds only
 * the turn's own message. They are recorded here as usage rows of their
 * own, `via = 'cli-internal'`, tied to the request that caused them
 * (`request_id = <request>#cli-<n>`), so they show in the request log and
 * count toward the tenant's plan and the account's calibration like any
 * other spend.
 */

import crypto from 'node:crypto'
import { costColumnsFromUsage } from './pricing.mjs'
import { planWeightForModel } from './plan-weights.mjs'

/** The via of a CLI internal call's row. */
export const CLI_INTERNAL_VIA = 'cli-internal'

/**
 * The row's error code. The row is not an error — it is a call that was
 * answered — but the request log's error filters count a row by this
 * column, and a call nobody asked for must not show up as one of the
 * caller's failed requests. The class resolves to "other", and the code
 * is ignored by the success/error predicates.
 */
export const CLI_INTERNAL_CODE = 'cli_internal_call'

/** The cache write split into 5m and 1h (as request-log's own rows are). */
function cacheCreationBreakdown(usage) {
  const nested = usage?.cache_creation
  let five = Number(nested?.ephemeral_5m_input_tokens) || 0
  let hour = Number(nested?.ephemeral_1h_input_tokens) || 0
  const total = Number(usage?.cache_creation_input_tokens ?? usage?.cache_creation_tokens) || 0
  const unsplit = total - five - hour
  if (unsplit > 0) five += unsplit
  if (five === 0 && hour === 0) return { cache_creation_5m_tokens: null, cache_creation_1h_tokens: null }
  return { cache_creation_5m_tokens: five, cache_creation_1h_tokens: hour }
}

/**
 * Claude Code's request class, as the log says it: the class itself, or the
 * endpoint past /v1/messages for a cache touch (which keeps class main).
 */
export function cliCallKind(call = {}) {
  const path = String(call.path || '')
  // a cache touch keeps the class main and names its endpoint; any other
  // request beside the turn is its class
  if (path.endsWith('/cache_touch')) return 'cache_touch'
  if (path && !path.endsWith('/v1/messages')) return 'other:' + path
  return String(call.class || 'unknown')
}

function tokenCount(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
}

/** The usage a worker report carries, in the shape the pricing takes. */
export function cliCallUsage(call = {}) {
  const usage = call.usage || {}
  const cache = Number(usage.cache_creation_input_tokens) || 0
  // the reply says how much of the write is 1h; the rest is 5m (the CLI
  // writes the caller's TTL, which the parent row knows)
  const nested = usage.cache_creation || {}
  const hour = Math.min(cache, Number(nested.ephemeral_1h_input_tokens) || 0)
  return {
    input_tokens: tokenCount(usage.input_tokens),
    output_tokens: tokenCount(usage.output_tokens),
    cache_creation_input_tokens: tokenCount(cache),
    cache_read_input_tokens: tokenCount(usage.cache_read_input_tokens),
    cache_creation: {
      ephemeral_5m_input_tokens: Math.max(0, tokenCount(cache) - tokenCount(hour)),
      ephemeral_1h_input_tokens: tokenCount(hour),
    },
  }
}

/** Whether a call carries any usage at all (an empty one says nothing). */
export function cliCallHasUsage(call = {}) {
  const usage = cliCallUsage(call)
  return (
    usage.input_tokens + usage.output_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens > 0
  )
}

/**
 * Write one usage row per reported call. `parent` is the log row of the
 * request the calls came with (its logBag): the row carries the parent's
 * tenant, key, slot and model, the CLI's own call class as the model's
 * note, and its own cost. `seq` numbers the calls under one parent; a
 * retried write keeps the same ids (the repo inserts if absent).
 */
export function logCliCalls({ repo, parent = {}, calls = [], seq = 0, now = new Date() } = {}) {
  if (!repo || !Array.isArray(calls) || calls.length === 0) return []
  const parentId = String(parent.request_id || '')
  if (!parentId) return []
  const at = (now instanceof Date ? now : new Date(now)).toISOString()
  const model = parent.upstream_model || parent.model || null
  const rows = []
  calls.forEach((call, index) => {
    if (!cliCallHasUsage(call)) return
    const usage = cliCallUsage(call)
    const priced = costColumnsFromUsage(usage, model)
    const n = seq + index + 1
    const row = {
      id: 'log_' + crypto.randomBytes(6).toString('hex'),
      // unique per call (usage_logs.request_id is unique), and the request
      // log groups the suffix back to the request that caused it
      request_id: `${parentId}#cli-${n}`,
      ts: at,
      log_mode: parent.log_mode || 'normal',
      method: 'POST',
      path: '/v1/messages',
      protocol: parent.protocol || 'anthropic.messages',
      model,
      requested_model: parent.requested_model || parent.model || model,
      upstream_model: model,
      stream: true,
      status: 200,
      final_state: 'verified',
      duration_ms: null,
      api_key_kind: parent.api_key_kind || null,
      api_key_id: parent.api_key_id || null,
      user_id: parent.user_id ?? null,
      plan_id: parent.plan_id ?? null,
      plan_weight: parent.plan_id ? planWeightForModel(parent.plan_weights, model) : null,
      group_id: parent.group_id ?? 1,
      rate_multiplier: Number.isFinite(Number(parent.rate_multiplier)) ? Number(parent.rate_multiplier) : 1,
      vm_id: parent.vm_id || null,
      account_id: parent.account_id || null,
      final_account_id: parent.final_account_id || parent.account_id || null,
      session_id: parent.session_id || null,
      outbound_session_id: parent.outbound_session_id || null,
      cli_mode: parent.cli_mode || null,
      reasoning_effort: parent.reasoning_effort || null,
      via: CLI_INTERNAL_VIA,
      // what the CLI was doing, in the row's own fields: the request log
      // shows the via, and the log's own error class names the call
      stop_reason: cliCallKind(call),
      error_code: CLI_INTERNAL_CODE,
      has_tools: 0,
      attempt_count: 0,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_creation_tokens: usage.cache_creation_input_tokens,
      cache_read_tokens: usage.cache_read_input_tokens,
      ...cacheCreationBreakdown(usage),
      ...priced,
    }
    if (row.total_cost != null) row.actual_cost = row.total_cost * row.rate_multiplier
    rows.push(row)
  })
  const written = []
  for (const row of rows) {
    try {
      if (repo.insertSummaryIfAbsent(row)) written.push(row)
    } catch {
      // a row that cannot be written must not fail the request it came with
    }
  }
  return written
}

/** How many calls one report may carry (a misbehaving worker is bounded). */
export const CLI_CALLS_PER_REPORT_MAX = 64
