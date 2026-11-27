/**
 * In-process VM connectivity probe input.
 *
 * The probe exercises the normal Anthropic Messages route and lets the
 * isolated slot's native Claude CLI own its prompt, headers and credentials.
 * It intentionally does not manufacture Claude Code User-Agent, stainless,
 * billing, or persona fields.
 */

import crypto from 'node:crypto'
import { formatMetadataUserId } from '../identity/vm-identity.mjs'

/** Generic probe marker; it is never forwarded as a provider identity. */
export const CLAUDE_CLI_UA = 'kin-gateway-native-cli-test/1.0'

export function claudeCodeInboundHeaders({ sessionId, accept = 'text/event-stream' } = {}) {
  const headers = {
    'user-agent': CLAUDE_CLI_UA,
    'anthropic-version': '2023-06-01',
    accept,
  }
  // Keep the panel probe on one gateway session without pretending that the
  // caller supplied a Claude Code session header.
  if (sessionId) headers['x-session-id'] = String(sessionId)
  return headers
}

export function claudeCodeInboundBody({
  model,
  messages,
  maxTokens,
  thinking = null,
  stream = true,
} = {}) {
  const body = {
    model,
    max_tokens: maxTokens,
    stream: !!stream,
    messages: Array.isArray(messages) ? messages : [],
  }
  if (thinking) body.thinking = thinking
  return body
}
