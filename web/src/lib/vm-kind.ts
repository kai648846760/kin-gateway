import type { Vm } from '@/types/panel-vm'

export type VmKind = 'claude' | 'codex' | 'agy'

function labelOf(vm: Vm | undefined, key: 'platform' | 'family' | 'kind') {
  return String(vm?.[key] || '')
    .trim()
    .toLowerCase()
}

export function vmKindOf(vm: Vm | undefined): VmKind {
  if (!vm) return 'claude'
  const platform = labelOf(vm, 'platform')
  const family = labelOf(vm, 'family')
  const kind = labelOf(vm, 'kind')
  if (
    platform === 'openai' ||
    family === 'codex' ||
    kind === 'codex' ||
    kind === 'gpt'
  ) {
    return 'codex'
  }
  if (
    platform === 'google' ||
    family === 'agy' ||
    kind === 'agy' ||
    family === 'antigravity'
  ) {
    return 'agy'
  }
  if (platform === 'anthropic' || family === 'claude' || kind === 'claude') {
    return 'claude'
  }
  if (vm.codex_kernel === true) return 'codex'
  if (String(vm.inference_engine || '').trim() === 'codex') return 'codex'
  if (String(vm.runtime?.codex_kernel || '').trim() === '1') return 'codex'
  return 'claude'
}

export function isCodexVm(vm: Vm | undefined): boolean {
  return vmKindOf(vm) === 'codex'
}

/** Google Antigravity CLI (agy) slot: Gemini models through the slot's own agy. */
export function isAgyVm(vm: Vm | undefined): boolean {
  return vmKindOf(vm) === 'agy'
}

/** Codex / agy slot: the vendor's own CLI signs in inside the slot (terminal login). */
export function isAgentCliVm(vm: Vm | undefined): boolean {
  const kind = vmKindOf(vm)
  return kind === 'agy' || (kind === 'codex' && vm?.codex_driver !== 'kernel')
}

/**
 * 只有 Claude 账号有 5 小时额度窗口。Codex 只看 7 天窗口；
 * Antigravity 按模型组（多为每周）计额度。
 */
export function hasFiveHourWindow(vm: Vm | undefined): boolean {
  return vmKindOf(vm) === 'claude'
}

export type PlatformLabel = 'Claude' | 'Codex' | 'Antigravity'

export function platformLabel(vm: Vm | undefined): PlatformLabel {
  return platformLabelOf(vmKindOf(vm))
}

/** 槽位类型名：Claude / Codex（GPT 账号，官方 Codex CLI）/ Antigravity（Google，agy CLI）。 */
export function platformLabelOf(kind: VmKind): PlatformLabel {
  return kind === 'codex' ? 'Codex' : kind === 'agy' ? 'Antigravity' : 'Claude'
}

export function indexVms(vms: Vm[] | undefined | null): Map<string, Vm> {
  const map = new Map<string, Vm>()
  for (const vm of vms || []) {
    if (vm?.id) map.set(vm.id, vm)
  }
  return map
}

/** 没有槽位对象时，用模型名 / 协议猜平台。 */
export function kindFromModel(
  model?: string | null,
  protocol?: string | null
): VmKind {
  const proto = String(protocol || '')
    .trim()
    .toLowerCase()
  if (
    proto === 'openai' ||
    proto === 'codex' ||
    proto === 'gpt' ||
    proto.includes('openai')
  ) {
    return 'codex'
  }
  if (isGptCatalogId(String(model || ''), proto)) return 'codex'
  return 'claude'
}

/** Account line on rack cards: credential presence is independent of the email. */
export function slotCredentialLabel(
  vm?: Pick<Vm, 'email' | 'has_token' | 'has_refresh'>,
  compact = false
): string {
  const email = String(vm?.email || '').trim()
  if (email) return compact ? email.split('@')[0] : email
  return vm?.has_token || vm?.has_refresh ? '已导入账号 · 邮箱未知' : '空槽'
}

export function slotAccountLabel(
  vm?: Vm,
  fallback?: {
    email?: string | null
    vmId?: string | null
    /** Shown when there is no VM at all, e.g. a request that never got an execution seat. */
    emptyLabel?: string
  }
): string {
  const email = String(vm?.email || fallback?.email || '').trim()
  if (email) return email
  const id = String(fallback?.vmId || vm?.id || '').trim()
  return id || fallback?.emptyLabel || '未绑定账号'
}

/** `vm-01` with only its creation number is unbound. A distinct display name stays visible. */
export function slotNameLabel(vm?: {
  id?: string | null
  name?: string | null
  email?: string | null
}): string {
  const id = String(vm?.id || '').trim()
  const rawName = String(vm?.name || '').trim()
  const email = String(vm?.email || '').trim()
  const nameNum = slotNumber(rawName)
  const idNum = slotNumber(id)
  const sameNumber = nameNum != null && idNum != null && nameNum === idNum
  if (rawName && rawName !== id && !sameNumber) return rawName
  const name = rawName || id
  if (email || (name && !/^vm-\d+$/i.test(id))) return name || '未绑定账号'
  return '未绑定账号'
}

function slotNumber(value: string): number | null {
  const matched = value.match(/^vm-(\d+)$/i) || value.match(/^0*(\d+)$/)
  return matched ? Number(matched[1]) : null
}

/**
 * Return the complete account address. Layout components may apply CSS
 * truncation for narrow cards, but the value and title always remain intact.
 */
export function formatSlotEmail(
  email: string,
  _prefixLen = 5,
  _domainLen = 5
): string {
  return String(email || '').trim()
}

/** 读取任意槽位探测到的原始邮箱。 */
export function slotRawEmail(
  vm?: Pick<Vm, 'email'> | null,
  fallbackEmail?: string | null
): string {
  return String(vm?.email || fallbackEmail || '').trim()
}

/** 槽位展示名：能探测到邮箱则优先显示脱敏邮箱，否则回退名称或 ID。 */
export function slotDisplayTitle(
  vm?: Pick<Vm, 'id' | 'name' | 'email'> | null,
  fallbackEmail?: string | null
): string {
  const raw = slotRawEmail(vm, fallbackEmail)
  if (raw) return formatSlotEmail(raw)
  return String(vm?.name || vm?.id || '').trim() || '未绑定账号'
}

/** 卡片 / 表格用：本地段优先，域名过长只留尾标。完整地址走 title。 */
export function compactEmail(email: string, max = 22): string {
  const value = String(email || '').trim()
  if (!value || value.length <= max) return value
  const at = value.lastIndexOf('@')
  if (at <= 0) return `${value.slice(0, Math.max(1, max - 1))}…`
  const local = value.slice(0, at)
  const domain = value.slice(at + 1)
  const keepDomain = domain.length <= 12 ? domain : domainTail(domain, 12)
  if (local.length + 1 + keepDomain.length <= max) {
    return `${local}@${keepDomain}`
  }
  const localKeep = Math.max(3, max - keepDomain.length - 2)
  return `${local.slice(0, localKeep)}…@${keepDomain}`
}

/** 左侧名称：固定字符数，超出用省略号。完整原文放 title。 */
export const SLOT_LABEL_MAX = 10

export function clipLabel(value: string, max = SLOT_LABEL_MAX): string {
  const text = String(value || '')
  const chars = Array.from(text)
  if (chars.length <= max) return text
  return `${chars.slice(0, max).join('')}…`
}

function domainTail(domain: string, max: number): string {
  const labels = domain.split('.')
  if (labels.length >= 2) {
    const tail = labels.slice(-2).join('.')
    if (tail.length <= max) return tail
  }
  return `${domain.slice(0, Math.max(1, max - 1))}…`
}

export function isGptCatalogId(id: string, family?: string) {
  const fam = String(family || '')
    .trim()
    .toLowerCase()
  if (fam === 'codex') return true
  return /^gpt/i.test(String(id || '')) && !/^gpt-image/i.test(String(id || ''))
}

export function catalogForVm<T extends { id: string; family?: string }>(
  items: T[],
  vm: Vm | undefined
): T[] {
  const gpt = isCodexVm(vm)
  return items.filter((item) =>
    isGptCatalogId(item.id, item.family) ? gpt : !gpt
  )
}
