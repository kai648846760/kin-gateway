/**
 * Outbound request assembly for the native Claude Code connector.
 *
 * The slot owns the official `claude` executable and its credential store. The
 * control plane must not manufacture Claude Code persona text, billing headers,
 * telemetry, cache markers, or an Anthropic HTTP client identity. This module
 * therefore performs only protocol validation/normalisation and leaves the
 * caller's system and message content intact.
 */
import { officialMessagesBody } from './anthropic-messages.mjs'
import { applyConfiguredDefaultEffort } from './thinking.mjs'
import { prepareClassifierBody } from './request-purpose.mjs'
import { prepareCliNodeRequest } from './kernel-request.mjs'

export const INFERENCE_UA = ''

export function isCliOwnedSystemText() {
  return false
}

export function stripCliOwnedSystem(system) {
  return system
}

export function stabilizeOfficialContextBudget(text) {
  return String(text ?? '')
}

export function officialSystemTemplate(system) {
  return system
}

export function prepareCliPersonaInput(body) {
  return body
}

/** Compatibility export retained for old callers; it adds no gateway prompt. */
export function prepareCliHopBody(canonicalBody) {
  return canonicalBody
}

export function prepareOutboundAttempt({
  requestContext = null,
  canonicalBody,
  stream = true,
} = {}) {
  const body = requestContext?.purpose === 'auto_mode_classifier'
    ? prepareClassifierBody(canonicalBody, { stream })
    : prepareCliNodeRequest(canonicalBody, { requestContext })
  return { body, toolNames: {} }
}

/**
 * Headers are metadata for the connector socket, not upstream Anthropic
 * headers. Authentication and TLS are handled by the native CLI process.
 */
export function prepareOutboundHeaders(_reqHeaders, _homeDir, _identity, _model, { stream = false } = {}) {
  return stream ? { accept: 'text/event-stream' } : { accept: 'application/json' }
}

export function prepareOutboundEnvelope({
  requestContext = null,
  canonicalBody,
  stream = true,
} = {}) {
  const prepared = prepareOutboundAttempt({ requestContext, canonicalBody, stream })
  return {
    body: officialMessagesBody(applyConfiguredDefaultEffort(prepared.body), { stream }),
    headers: prepareOutboundHeaders({}, '', null, prepared.body?.model || '', { stream }),
    toolNames: prepared.toolNames,
  }
}
