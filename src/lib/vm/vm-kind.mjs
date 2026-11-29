/**
 * One VM holds one credential kind.
 * platform/family is the source of truth; Claude inference is rust-only.
 */

export const VM_KIND_CLAUDE = 'claude'
export const VM_KIND_CODEX = 'codex'
/** Google Antigravity CLI (`agy`) slot: the CLI's own interactive mode, driven by kin-worker agent-tui. */
export const VM_KIND_AGY = 'agy'

/**
 * How a GPT/Codex slot runs inference. Default `tui`: the official Codex CLI in
 * its interactive mode inside the slot (kin-worker agent-tui), like Claude Code's.
 * KIN_CODEX_DRIVER=kernel keeps the old host-side Codex kernel (a binary this
 * repository does not build).
 */
export function codexDriver() {
  return String(process.env.KIN_CODEX_DRIVER || '').trim().toLowerCase() === 'kernel' ? 'kernel' : 'tui'
}

function labelOf(vm, key) {
  return String(vm?.[key] || '')
    .trim()
    .toLowerCase()
}

function isCodexLabel(value) {
  return value === 'openai' || value === 'codex' || value === 'gpt' || value === 'chatgpt'
}

function isClaudeLabel(value) {
  return value === 'anthropic' || value === 'claude'
}

function isAgyLabel(value) {
  return value === 'google' || value === 'agy' || value === 'antigravity' || value === 'gemini'
}

/**
 * Resolve credential kind. Explicit platform/family/kind win.
 * Unmarked VMs fall back to legacy Codex flags, otherwise Claude.
 */
export function normalizeVmKind(vm = {}) {
  const src = vm && typeof vm === 'object' ? vm : {}
  const platform = labelOf(src, 'platform')
  const family = labelOf(src, 'family')
  const kind = labelOf(src, 'kind') || labelOf(src, 'credential_kind')
  if (isCodexLabel(platform) || isCodexLabel(family) || isCodexLabel(kind)) {
    return { platform: 'openai', family: 'codex', kind: VM_KIND_CODEX }
  }
  if (isAgyLabel(platform) || isAgyLabel(family) || isAgyLabel(kind)) {
    return { platform: 'google', family: 'agy', kind: VM_KIND_AGY }
  }
  if (isClaudeLabel(platform) || isClaudeLabel(family) || isClaudeLabel(kind)) {
    return { platform: 'anthropic', family: 'claude', kind: VM_KIND_CLAUDE }
  }
  if (src.codex_kernel === true) return { platform: 'openai', family: 'codex', kind: VM_KIND_CODEX }
  if (labelOf(src, 'inference_engine') === 'codex') {
    return { platform: 'openai', family: 'codex', kind: VM_KIND_CODEX }
  }
  if (String(src.runtime?.codex_kernel || '').trim() === '1') {
    return { platform: 'openai', family: 'codex', kind: VM_KIND_CODEX }
  }
  return { platform: 'anthropic', family: 'claude', kind: VM_KIND_CLAUDE }
}

export function isCodexVm(vm = {}) {
  return normalizeVmKind(vm).kind === VM_KIND_CODEX
}

export function isClaudeVm(vm = {}) {
  return normalizeVmKind(vm).kind === VM_KIND_CLAUDE
}

export function isAgyVm(vm = {}) {
  return normalizeVmKind(vm).kind === VM_KIND_AGY
}

/** A GPT slot served by the host-side Codex kernel (its container idles) rather than its own worker. */
export function usesHostCodexKernel(vm = {}) {
  return codexDriver() === 'kernel' && isCodexVm(vm)
}

/**
 * Which CLI the slot's kin-worker drives: '' for Claude Code, 'codex' / 'agy'
 * for an agent slot (kin-worker agent-tui). null: no worker (host Codex kernel).
 */
export function slotAgent(vm = {}) {
  const kind = normalizeVmKind(vm).kind
  if (kind === VM_KIND_AGY) return 'agy'
  if (kind === VM_KIND_CODEX) return codexDriver() === 'kernel' ? null : 'codex'
  return ''
}

export function stampVmKind(vm, input = vm) {
  const kind = normalizeVmKind(input)
  vm.platform = kind.platform
  vm.family = kind.family
  if (kind.kind === VM_KIND_CODEX) {
    vm.codex_kernel = true
    if (!vm.codex || typeof vm.codex !== 'object') vm.codex = {}
    delete vm.claude
  } else if (kind.kind === VM_KIND_AGY) {
    if (!vm.agy || typeof vm.agy !== 'object') vm.agy = {}
    delete vm.claude
    delete vm.codex
    delete vm.codex_kernel
  } else {
    if (!vm.claude || typeof vm.claude !== 'object') vm.claude = {}
    delete vm.codex
    delete vm.codex_kernel
  }
  return kind
}
