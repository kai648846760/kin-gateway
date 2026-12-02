/**
 * Conversation identity for the same-session turn queue.
 *
 * The worker already runs one CLI process per *conversation*: its key is the
 * caller's session id plus `conversationFingerprint` (worker/internal/driver/
 * server.go). Claude Code sends its title, summary, compaction and side-reply
 * requests with the main conversation's session id, and a client that opens
 * several conversations under one session id sends them all with it — each has
 * its own system prompt or first user message.
 *
 * The control plane's turn queue used to key on the session id alone, so those
 * independent conversations waited for each other: one 10-minute generation
 * held every other conversation of the same session for its whole duration.
 * This module mirrors the worker's fingerprint so the queue can order turns of
 * one conversation while letting different conversations of one session run
 * side by side.
 *
 * Parity with Go is best-effort, and deliberately so: the worker takes a
 * per-process lock on every turn, so a fingerprint that differs from the
 * worker's only makes the gateway queue finer or coarser than the worker's
 * process split — never lets two turns of one process overlap.
 */
import crypto from 'node:crypto'

const BILLING_HEADER = /^\s*x-anthropic-billing-header:/

/** worker `systemPrompt`: strings and text blocks, joined with a blank line. */
function systemPrompt(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  const parts = []
  for (const block of value) {
    if (typeof block === 'string') {
      if (block) parts.push(block)
      continue
    }
    const text = typeof block?.text === 'string' ? block.text : ''
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/** worker `renderHistoryContent`, the text a first user message contributes. */
function renderHistoryContent(content) {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
      continue
    }
    if (!block || typeof block !== 'object') return ''
    switch (String(block.type || '')) {
      case 'text':
        if (block.text) parts.push(String(block.text))
        break
      case 'image':
        parts.push('[image content]')
        break
      case 'tool_use':
        parts.push(`[tool use: ${String(block.name || '')}]\n${goJson(block.input)}`)
        break
      case 'tool_result':
        parts.push(`[tool result]\n${renderHistoryContent(block.content)}`)
        break
      case 'thinking':
      case 'redacted_thinking':
        break
      default:
        parts.push(`[${String(block.type || '')}]`)
    }
  }
  return parts.join('\n')
}

/** Sorted-key JSON close to Go's encoding/json for the small tool inputs seen here. */
function goJson(value) {
  if (value == null) return 'null'
  if (typeof value === 'number') {
    // Go writes whole floats without a decimal point (2, not 2.0).
    return Number.isFinite(value) ? String(value) : 'null'
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(goJson).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${goJson(value[key])}`).join(',')}}`
  }
  return 'null'
}

/**
 * Same inputs as the worker's `conversationFingerprint`: the system prompt with
 * billing header lines dropped (they change every request) and the first user
 * message, cut to the worker's 512-byte system prefix. Returns 16 hex chars.
 */
export function conversationFingerprint(body = {}) {
  const system = systemPrompt(body?.system)
    .split('\n')
    .filter((line) => !BILLING_HEADER.test(line))
    .join('\n')
    .trim()
  const prefix = Buffer.from(system, 'utf8').subarray(0, 512)
  let first = ''
  if (Array.isArray(body?.messages)) {
    const user = body.messages.find((message) => String(message?.role || '') === 'user')
    if (user) first = renderHistoryContent(user.content)
  }
  const digest = crypto.createHash('sha256')
  digest.update(prefix)
  digest.update('\u0000')
  digest.update(Buffer.from(first, 'utf8'))
  return digest.digest('hex').slice(0, 16)
}

/**
 * Key for the same-session turn queue.
 *
 * `conversation` (default): one queue per conversation inside that session, so
 * parallel conversations of one session no longer wait for each other.
 * `session`: one queue per caller session, the historical behaviour.
 */
export function sessionQueueKey(stickyKey, body, scope = 'conversation') {
  const key = String(stickyKey || '')
  if (
    !key ||
    String(scope || '')
      .trim()
      .toLowerCase() !== 'conversation'
  )
    return key
  return `${key}#${conversationFingerprint(body || {})}`
}
