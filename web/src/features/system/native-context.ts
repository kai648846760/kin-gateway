/** Shape and labels for POST /api/panel/system/context (the slot CLI's own /context report). */

export type ContextCategory = { name: string; tokens: number; kind: string }

export type ContextRow = { name: string; source: string | null; tokens: number }

export type NativeContextReport = {
  vm_id: string
  vm_name: string | null
  measured_at: string
  caller_system_chars: number
  model: string | null
  claude_code_version: string | null
  permission_mode: string | null
  total_tokens: number | null
  context_window: number | null
  percentage: number | null
  categories: ContextCategory[]
  skills: ContextRow[]
  mcp_tools: ContextRow[]
  memory_files: ContextRow[]
  agents: ContextRow[]
  tools: string[]
}

const CATEGORY_LABELS: Record<string, string> = {
  'System prompt': '官方 System prompt',
  'System tools': '官方工具定义',
  'System tools (deferred)': '延迟加载工具',
  Skills: 'Skills',
  'MCP tools': 'MCP 工具',
  'MCP tools (deferred)': 'MCP 工具（延迟加载）',
  'Memory files': '记忆文件',
  'Custom agents': '自定义 Agents',
  Messages: '对话消息',
  'Autocompact buffer': '自动压缩预留',
  'Free space': '剩余空间',
}

const KIND_LABELS: Record<string, string> = {
  used: '每次发送',
  deferred: '用到才发',
  buffer: '预留',
  free: '空闲',
}

export function categoryLabel(name: string): string {
  return CATEGORY_LABELS[name] ?? name
}

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? kind
}

/** Categories that are actually sent (every request or on demand) get a size bar. */
export function isSentKind(kind: string): boolean {
  return kind === 'used' || kind === 'deferred'
}

function oneDecimal(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '')
}

export function fmtTokenCount(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value >= 1_000_000) return `${oneDecimal(value / 1_000_000)}M`
  if (value >= 1_000) return `${oneDecimal(value / 1_000)}k`
  return String(Math.round(value))
}
