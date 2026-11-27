/**
 * Official Messages body shaping only.
 * Inference runs in the per-slot native Claude Code connector. This file only
 * sanitizes the body before it is handed to that connector.
 */
import {
  applyStructuredOutput,
  canonicalizeClaudeMessagesShape,
  copyOfficialAnthropicFields,
  normalizeAnthropicMessages,
  stripEmptyEffort,
  stripIllegalBodyContentFields,
} from './sanitize.mjs'
import { sanitizeAnthropicTools } from './web-search.mjs'
import { defaultMaxTokensForModel } from './model-policy.mjs'

export function officialMessagesBody(
  body = {},
  { stream = undefined, preserveContentShape = false, preserveConsecutiveUser = false } = {},
) {
  let out = copyOfficialAnthropicFields(body)
  applyStructuredOutput(out, body)
  out = stripEmptyEffort(out)
  normalizeAnthropicMessages(out, { preserveConsecutiveUser })
  stripIllegalBodyContentFields(out)
  if (Array.isArray(out.tools)) out.tools = sanitizeAnthropicTools(out.tools)
  if (stream !== undefined) out.stream = !!stream
  if (!out.max_tokens) out.max_tokens = defaultMaxTokensForModel(out.model)
  if (Array.isArray(out.tools) && out.tools.length === 0) delete out.tools
  if (out.stop_sequences) delete out.stop
  else if (out.stop != null) {
    out.stop_sequences = Array.isArray(out.stop) ? out.stop : [out.stop]
    delete out.stop
  }
  return canonicalizeClaudeMessagesShape(out, { preserveContentShape })
}

const DISABLED = {
  status: 501,
  ok: false,
  via: 'anthropic-messages-disabled',
  body: {
    type: 'error',
    error: {
      type: 'api_error',
      message: 'Direct host HTTP hop is disabled. All Anthropic I/O goes through the Go slot worker.',
    },
  },
  headers: {},
}

/** Host-process HTTP hops stay disabled; the slot connector owns native CLI I/O. */
export async function callAnthropicMessages(_opts = {}) {
  return { ...DISABLED }
}

export async function streamAnthropicMessages(_opts = {}) {
  return { ...DISABLED }
}
