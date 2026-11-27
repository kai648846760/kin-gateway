/** Redacted structural helpers for native connector envelopes. */
import { createHash } from 'node:crypto'

function markerShape(control) {
  if (!control || typeof control !== 'object') return null
  const out = { type: control.type }
  if (control.ttl != null) out.ttl = control.ttl
  if (control.scope != null) out.scope = control.scope
  return out
}

function textKind(text, role) {
  const value = String(text || '')
  if (value.startsWith('<system-reminder>')) return 'reminder'
  if (role === 'system' && value.trimStart().startsWith('# Environment')) return 'env'
  return 'text'
}

function blockShape(block, role) {
  if (!block || typeof block !== 'object') return { type: typeof block }
  const out = { type: block.type }
  if (typeof block.text === 'string') {
    out.kind = textKind(block.text, role)
    out.len = block.text.length
  }
  const marker = markerShape(block.cache_control)
  if (marker) out.cache_control = marker
  return out
}

function systemShape(system) {
  if (system == null) return null
  if (typeof system === 'string') return [{ type: 'string', kind: textKind(system, 'system'), len: system.length }]
  if (!Array.isArray(system)) return [{ type: typeof system }]
  return system.map((block) => {
    const text = typeof block === 'string' ? block : String(block?.text || '')
    const out = {
      type: typeof block === 'string' ? 'string' : block?.type,
      kind: textKind(text, 'system'),
      len: text.length,
    }
    const marker = markerShape(block?.cache_control)
    if (marker) out.cache_control = marker
    return out
  })
}

function messageShape(message) {
  const role = message?.role
  const content = message?.content
  if (typeof content === 'string') {
    const out = { role, content: 'string', kind: textKind(content, role), len: content.length }
    const marker = markerShape(message.cache_control)
    if (marker) out.cache_control = marker
    return out
  }
  return { role, content: 'array', blocks: Array.isArray(content) ? content.map((b) => blockShape(b, role)) : [] }
}

function collectMarkers(body) {
  const out = []
  const note = (where, control) => {
    const marker = markerShape(control)
    if (marker) out.push({ where, ttl: marker.ttl ?? '5m' })
  }
  if (Array.isArray(body?.tools)) body.tools.forEach((tool, i) => note(`tools[${i}]`, tool?.cache_control))
  if (Array.isArray(body?.system)) body.system.forEach((block, i) => note(`system[${i}]`, block?.cache_control))
  if (Array.isArray(body?.messages)) {
    body.messages.forEach((message, i) => {
      note(`messages[${i}]`, message?.cache_control)
      if (Array.isArray(message?.content)) {
        message.content.forEach((block, j) => note(`messages[${i}].content[${j}]`, block?.cache_control))
      }
    })
  }
  note('top_level', body?.cache_control)
  return out
}

export function outboundShape(body) {
  const markers = collectMarkers(body)
  return {
    top_level: Object.keys(body || {}),
    model: typeof body?.model === 'string' ? body.model : null,
    system: systemShape(body?.system),
    messages: Array.isArray(body?.messages) ? body.messages.map(messageShape) : null,
    tools: Array.isArray(body?.tools)
      ? { count: body.tools.length, markers: body.tools.filter((tool) => tool?.cache_control).length }
      : null,
    metadata_keys: body?.metadata && typeof body.metadata === 'object' ? Object.keys(body.metadata) : null,
    thinking: body?.thinking && typeof body.thinking === 'object' ? { ...body.thinking } : (body?.thinking ?? null),
    output_config_keys:
      body?.output_config && typeof body.output_config === 'object' ? Object.keys(body.output_config) : null,
    stream: body?.stream ?? null,
    markers: { total: markers.length, at: markers },
  }
}

function structural(value) {
  if (Array.isArray(value)) return value.map(structural)
  if (!value || typeof value !== 'object') return value
  const out = {}
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'len' || key === 'model') continue
    out[key] = structural(inner)
  }
  return out
}

export function diffShapes(expected, actual, path = '') {
  const a = structural(expected)
  const b = structural(actual)
  const out = []
  const walk = (x, y, at) => {
    if (JSON.stringify(x) === JSON.stringify(y)) return
    const xObj = x && typeof x === 'object'
    const yObj = y && typeof y === 'object'
    if (!xObj || !yObj || Array.isArray(x) !== Array.isArray(y)) {
      out.push({ path: at || '.', expected: x, actual: y })
      return
    }
    if (Array.isArray(x)) {
      if (at.endsWith('top_level')) {
        out.push({ path: at, expected: x, actual: y })
        return
      }
      const n = Math.max(x.length, y.length)
      for (let i = 0; i < n; i++) walk(x[i], y[i], `${at}[${i}]`)
      return
    }
    for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[key], y[key], at ? `${at}.${key}` : key)
  }
  walk(a, b, path)
  return out
}

function genericRules(body) {
  const problems = []
  const shape = outboundShape(body)
  if (shape.tools?.markers) problems.push('tools carry markers')
  for (const [index, message] of (shape.messages || []).entries()) {
    if (message.role !== 'system') continue
    const marked = message.cache_control || (message.blocks || []).some((block) => block.cache_control)
    if (marked) problems.push(`messages[${index}] role=system carries a marker`)
  }
  return problems
}

export function checkOfficial303Rules(body) {
  return genericRules(body)
}

export function checkOfficial303WireRules(body) {
  return genericRules(body)
}

export function isAllowedSkeletonDiff(diff) {
  const at = String(diff?.path || '')
  if (at === 'system' || at.startsWith('system[')) return true
  if (at.startsWith('markers') || at === 'messages' || at.startsWith('messages[')) return true
  if (at === 'top_level') {
    const allowed = new Set(['context_management', 'temperature', 'tool_choice', 'kin_outbound_shape'])
    const strip = (keys) => (Array.isArray(keys) ? keys.filter((key) => !allowed.has(key)).sort() : keys)
    return JSON.stringify(strip(diff.expected)) === JSON.stringify(strip(diff.actual))
  }
  if (at === 'tools.count' || at.startsWith('thinking') || at.startsWith('output_config_keys')) return true
  return false
}

export function checkOfficial303Wire(wire) {
  const problems = []
  const body = wire?.body || {}
  const keys = Object.keys(body)
  if (keys.includes('kin_outbound_shape')) problems.push({ id: 'wire.kin_outbound_shape' })
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUser = messages.reduce((last, message, index) => (message?.role === 'user' ? index : last), -1)
  messages.forEach((message, index) => {
    if (index > lastUser && message?.role === 'system' && typeof message.content !== 'string') {
      problems.push({ id: 'wire.tail_system_not_string', index })
    }
  })
  const length = Buffer.byteLength(String(wire?.raw ?? ''))
  if (wire?.headers?.['content-length'] != null && length !== Number(wire.headers['content-length'])) {
    problems.push({ id: 'wire.content_length', bytes: length, header: wire.headers['content-length'] })
  }
  return problems
}

function partTexts(content) {
  if (typeof content === 'string') return [content]
  if (!Array.isArray(content)) return []
  return content
    .filter((part) => typeof part?.text === 'string' && ['text', 'input_text'].includes(part.type))
    .map((part) => part.text)
}

function callerSystemTexts(inbound, protocol) {
  if (protocol === 'openai.chat') {
    return (inbound?.messages || [])
      .filter((message) => message?.role === 'system' || message?.role === 'developer')
      .flatMap((message) => partTexts(message.content))
  }
  if (protocol === 'openai.responses') {
    const input = Array.isArray(inbound?.input) ? inbound.input : []
    return [
      ...(typeof inbound?.instructions === 'string' ? [inbound.instructions] : []),
      ...input
        .filter((item) => item?.role === 'system' || item?.role === 'developer')
        .flatMap((item) => partTexts(item.content)),
    ]
  }
  const system = inbound?.system
  if (typeof system === 'string') return [system]
  return Array.isArray(system)
    ? system.map((block) => (typeof block === 'string' ? block : String(block?.text || '')))
    : []
}

function outboundTexts(body) {
  const out = []
  if (typeof body?.system === 'string') out.push({ at: 'system', text: body.system })
  else if (Array.isArray(body?.system))
    body.system.forEach((block, i) => out.push({ at: `system[${i}]`, text: String(block?.text ?? block ?? '') }))
  ;(Array.isArray(body?.messages) ? body.messages : []).forEach((message, i) => {
    if (typeof message?.content === 'string') return out.push({ at: `messages[${i}]`, text: message.content })
    ;(Array.isArray(message?.content) ? message.content : []).forEach((block, j) => {
      if (typeof block?.text === 'string') out.push({ at: `messages[${i}].content[${j}]`, text: block.text })
      if (Array.isArray(block?.content))
        block.content.forEach((inner, k) => {
          if (typeof inner?.text === 'string') out.push({ at: `messages[${i}].content[${j}].content[${k}]`, text: inner.text })
        })
      else if (typeof block?.content === 'string') out.push({ at: `messages[${i}].content[${j}].content`, text: block.content })
    })
  })
  return out
}

const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

export function checkCallerPlacement(outBody, inbound, { protocol = 'anthropic.messages' } = {}) {
  const problems = []
  for (const key of ['temperature', 'context_management']) {
    if (Object.hasOwn(outBody || {}, key) && !Object.hasOwn(inbound || {}, key)) {
      problems.push({ id: `caller.${key}_added` })
    }
  }
  const slots = outboundTexts(outBody)
  const firstUser = (outBody?.messages || []).findIndex((message) => message?.role === 'user')
  const allowedAt = `messages[${firstUser}].content[0]`
  for (const text of callerSystemTexts(inbound, protocol)) {
    for (const para of String(text || '').split(/\n{2,}/).map((part) => part.trim()).filter((part) => part.length >= 40)) {
      if (/^x-anthropic-billing-header:/i.test(para)) continue
      const hits = slots.filter((slot) => slot.text.includes(para)).map((slot) => slot.at)
      const detail = { para_sha: sha12(para), para_len: para.length }
      if (!hits.length) problems.push({ id: 'caller.system_missing', ...detail })
      for (const at of hits) {
        if (at !== allowedAt && !at.startsWith('system')) problems.push({ id: 'caller.system_leak', ...detail, at })
      }
    }
  }
  return problems
}
