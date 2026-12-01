/**
 * What a request actually carries, measured by the slot's official Claude Code CLI.
 *
 * The native driver no longer assembles a system prompt: Claude Code builds its own and the caller's
 * `system` is appended with --append-system-prompt. The worker's `context` op runs the CLI's local
 * /context command with the inference launch settings, which makes no model request and spends no quota.
 */
import path from 'node:path'
import { runSlotOauth } from '../transport/slot-oauth.mjs'
import { isAgyVm, isCodexVm } from '../vm/vm-kind.mjs'
import { vmHasClaudeCredential } from '../vm/vm-registry.mjs'

// Mirrors the worker's argv guard: an alphanumeric first byte can never be read as a flag.
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/
// The worker caps the whole JSON input at 256 KiB; stay well under it after encoding.
export const MAX_CALLER_SYSTEM_CHARS = 60_000

function failure(status, code, message) {
  return { status, body: { ok: false, error: { code, message } } }
}

function count(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : null
}

function rowsOf(value) {
  return (Array.isArray(value) ? value : [])
    .filter((row) => row && typeof row === 'object')
    .map((row) => ({
      name: String(row.name || row.path || row.id || '').trim(),
      source: row.source ? String(row.source) : null,
      tokens: count(row.tokens) ?? 0,
    }))
    .filter((row) => row.name)
}

/** Read the CLI's structured `context_usage` event; the markdown `result` is only a rendering of it. */
export function parseNativeContext(cli) {
  const events = (Array.isArray(cli) ? cli : [cli]).filter((event) => event && typeof event === 'object')
  const usage = events.map((event) => event.context_usage).find((value) => value && typeof value === 'object')
  if (!usage) return null
  const init = events.find((event) => event.type === 'system' && event.subtype === 'init') || {}
  return {
    model: usage.model || init.model || null,
    claude_code_version: init.claude_code_version || null,
    permission_mode: init.permissionMode || null,
    total_tokens: count(usage.total_tokens),
    context_window: count(usage.raw_max_tokens),
    percentage: count(usage.percentage),
    // kind: used (sent every request) | deferred (loaded on demand) | buffer | free
    categories: (Array.isArray(usage.categories) ? usage.categories : [])
      .filter((row) => row && typeof row.name === 'string')
      .map((row) => ({ name: row.name, tokens: count(row.tokens) ?? 0, kind: String(row.kind || 'used') })),
    skills: rowsOf(usage.skills),
    mcp_tools: rowsOf(usage.mcp_tools),
    memory_files: rowsOf(usage.memory_files),
    agents: rowsOf(usage.agents),
    tools: (Array.isArray(init.tools) ? init.tools : []).filter((tool) => typeof tool === 'string'),
  }
}

export function createNativeContextQuery({ run = runSlotOauth, now = () => new Date() } = {}) {
  const flights = new Map()
  return async function query({ projectRoot, vm, model = '', system = '' }) {
    if (!vm) return failure(404, 'vm_not_found', '没有可测量的 Claude 槽位')
    if (isCodexVm(vm)) return failure(400, 'unsupported_platform', 'GPT 槽位不经过 Claude Code')
    if (isAgyVm(vm)) return failure(400, 'unsupported_platform', 'Antigravity 槽位不经过 Claude Code')
    if (!vmHasClaudeCredential(vm)) return failure(400, 'no_oauth_token', '该槽位还没有账号凭证')
    const modelId = String(model || '').trim()
    if (modelId && !MODEL_RE.test(modelId)) return failure(400, 'invalid_model', '模型名无效')
    if (typeof system !== 'string') return failure(400, 'invalid_system', 'system 必须是字符串')
    if (system.length > MAX_CALLER_SYSTEM_CHARS) {
      return failure(400, 'invalid_system', `system 最多 ${MAX_CALLER_SYSTEM_CHARS} 个字符`)
    }
    // One /context per slot at a time; a second click joins the running measurement.
    const key = `${projectRoot}:${vm.id}`
    if (flights.has(key)) return await flights.get(key)
    const pending = (async () => {
      const exec = { vmId: vm.id, homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'), oauth: vm.claude, vm }
      let reply
      try {
        reply = await run(exec, 'context', { body: { model: modelId, system }, timeoutMs: 90_000 })
      } catch (error) {
        return failure(502, 'context_query_failed', String(error?.message || error).slice(0, 240))
      }
      if (!reply?.ok) {
        const error = reply?.body?.error || reply?.error || {}
        return failure(
          502,
          error.code || 'context_query_failed',
          String(error.message || error.code || '官方 CLI 测量失败').slice(0, 300),
        )
      }
      const parsed = parseNativeContext(reply.body?.cli)
      if (!parsed) return failure(502, 'context_unreadable', '官方 CLI 没有返回 /context 数据，请升级槽内 Claude Code')
      return {
        status: 200,
        body: {
          ok: true,
          data: {
            vm_id: vm.id,
            vm_name: vm.name || null,
            measured_at: now().toISOString(),
            caller_system_chars: system.length,
            ...parsed,
          },
        },
      }
    })()
    flights.set(key, pending)
    try {
      return await pending
    } finally {
      flights.delete(key)
    }
  }
}

export const queryNativeContext = createNativeContextQuery()
