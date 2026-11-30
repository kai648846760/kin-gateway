/**
 * The caller's working directory.
 *
 * Tools execute on the caller's machine; the inference process runs in a slot
 * sandbox. A Claude Code client states its own environment in a `role: system`
 * message right after its first user turn ("Primary working directory: …"), and
 * some clients declare `<cwd>…</cwd>` in the system prompt. Neither is a
 * supported Claude Code CLI start option, so the gateway reads the directory
 * here and hands it to the worker with the request.
 *
 * Only an absolute, printable path is accepted: it is quoted back to the model
 * and used as the CLI's working directory when the slot has it.
 */

const MAX_CALLER_CWD_BYTES = 512

// The caller's own declarations, most specific first. Each captures one line.
// A bullet or an indent may precede the label (" - Primary working directory:").
const CWD_TAG = /(?:^|\n)[ \t]*<cwd>[ \t]*\r?\n?[ \t]*([^\r\n]+?)[ \t]*\r?\n?[ \t]*<\/cwd>[ \t]*(?:\r?\n|$)/
const PRIMARY_CWD = /(?:^|\n)[ \t]*(?:[-*][ \t]+)?Primary working directory:[ \t]*([^\r\n]+)/
const PLAIN_CWD = /(?:^|\n)[ \t]*(?:[-*][ \t]+)?Working directory:[ \t]*([^\r\n]+)/

/** A declaration's value without the "(was …)" an environment update adds. */
function declaredPath(raw) {
  return String(raw || '')
    .replace(/[ \t]*\(was[^)]*\)[ \t]*$/i, '')
    .trim()
}

/** A path the worker may quote and use, or null. */
export function validateCallerCwd(raw) {
  if (typeof raw !== 'string') return null
  const cwd = raw.replace(/^ +| +$/g, '')
  if (!cwd || !cwd.isWellFormed() || Buffer.byteLength(cwd) > MAX_CALLER_CWD_BYTES) return null
  // No markup, control characters or HTML entities: this text goes into a prompt.
  if (/[<>\p{Cc}\p{Zl}\p{Zp}]/u.test(cwd) || /&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i.test(cwd)) return null
  if (cwd.startsWith('/')) return cwd
  const drive = /^[a-z]:[\\/]/i.test(cwd)
  const unc = cwd.match(/^\\\\([^\\/]+)[\\/]([^\\/]+)/)
  if (!drive && (!unc || unc.slice(1).some((part) => ['', '.', '..'].includes(part.replace(/^ +| +$/g, '')))))
    return null
  return /["|?*:]/.test(drive ? cwd.slice(2) : cwd) ? null : cwd
}

function blockText(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map((block) => (typeof block === 'string' ? block : block?.type === 'text' ? String(block.text || '') : ''))
    .join('\n')
}

/** Every text the caller wrote: the system prompt, then its system turns in order. */
function callerTexts(body) {
  const texts = []
  if (body?.system != null) texts.push(blockText(body.system))
  for (const message of Array.isArray(body?.messages) ? body.messages : []) {
    const role = String(message?.role || '')
      .trim()
      .toLowerCase()
    if (role !== 'system' && role !== 'developer') continue
    texts.push(blockText(message.content))
  }
  return texts
}

/**
 * The caller's working directory, as it declared it. The first declaration in
 * the caller's own text wins; nothing is inferred from model or account data.
 */
export function extractCallerCwd(body) {
  for (const text of callerTexts(body)) {
    if (!text) continue
    for (const pattern of [CWD_TAG, PRIMARY_CWD, PLAIN_CWD]) {
      const match = text.match(pattern)
      const cwd = match && validateCallerCwd(declaredPath(match[1]))
      if (cwd) return cwd
    }
  }
  return null
}
