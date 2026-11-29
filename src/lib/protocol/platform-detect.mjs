/**
 * Inbound platform from model id. Unknown models fail closed.
 * GPT = /^gpt/i minus SKIP_GPT. Claude = claude-* family. Not URL, not pin.
 */
import { SKIP_GPT, isGptSeriesId } from './gpt-ids.mjs'
export function detectInboundPlatform(model) {
  const raw = String(model || '').trim()
  if (!raw) {
    return {
      ok: false,
      code: 'model_required',
      message: 'model is required',
    }
  }
  // agy/<model> (or antigravity/<model>): any model of Google's Antigravity CLI,
  // its Claude and GPT-OSS models included, on an agy slot.
  const agyPrefixed = /^(agy|antigravity)\/(.+)$/i.exec(raw)
  if (agyPrefixed) return { ok: true, platform: 'google', model: agyPrefixed[2], agent: 'agy' }
  const id = raw.split('/').filter(Boolean).pop() || raw
  const lower = id.toLowerCase()
  if (/^gemini-/.test(lower)) return { ok: true, platform: 'google', model: id, agent: 'agy' }
  if (SKIP_GPT.test(lower)) {
    return {
      ok: false,
      code: 'model_not_supported',
      message: `model '${raw}' is not a GPT chat model`,
    }
  }
  if (isGptSeriesId(id)) return { ok: true, platform: 'openai', model: id }
  if (
    lower.startsWith('claude-') ||
    lower.startsWith('anthropic.claude-') ||
    /^(sonnet|opus|haiku)(-|$)/i.test(lower)
  ) {
    return { ok: true, platform: 'anthropic', model: id }
  }
  return {
    ok: false,
    code: 'model_not_supported',
    message: `model '${raw}' is not recognized. No hop.`,
  }
}
