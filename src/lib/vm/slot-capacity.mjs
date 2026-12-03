/**
 * Account-neutral slot capacity.
 *
 * The crag-v2 kernel keeps one native Claude process per resident session until
 * `session_idle_ttl_seconds`, and never evicts an idle one to admit a new one
 * (a full kernel answers `503 runtime queue is full`). So the resident process
 * count is bounded by the kernel's `slots_per_worker`, not by gateway seats, and
 * the container must hold that many processes:
 *
 *   memory ≥ base_mib  + slots × per_session_mib
 *   pids   ≥ base_pids + slots × per_session_pids
 *
 * Historical plan keys remain accepted while reading routing files, but they
 * no longer select a capacity or infer a paid subscription. Every Claude slot
 * uses the same open target, optionally overridden per VM by an operator.
 *
 * Config: routing.slot_capacity (all keys optional).
 */
import { KERNEL_NATIVE_SLOT_COUNT, resolveSessionSlots } from './slot-engine.mjs'
import { memoryMiB, slotMemory, VM_MEMORY_OPTIONS } from './machine-spec.mjs'
import { isAgyVm, isCodexVm } from './vm-kind.mjs'

export const SLOT_PLAN_KEYS = Object.freeze(['pro', 'max_5x', 'max_20x', 'default'])
/** Docker's default for slot containers before this module existed. */
export const LEGACY_PIDS_LIMIT = 256
export const MAX_PIDS_LIMIT = 8192

export const SLOT_CAPACITY_DEFAULTS = Object.freeze({
  enabled: true,
  // Measured on crag 3.0.7 / Claude Code 2.1.321: a real conversation peaks at
  // 230–260 MiB and 22–28 tasks per process; an idle kernel uses ~20 MiB / ~80 tasks.
  per_session_mib: 320,
  base_mib: 256,
  per_session_pids: 64,
  base_pids: 128,
  // Sum of slot memory limits on one host may not exceed this share of the
  // RAM left after everything that is not a slot (databases, other services).
  // Above 1 overcommits: limits are ceilings, not reservations, and slots on
  // different accounts are rarely busy together. Pair it with
  // routing.host_memory_pressure so new conversations leave a host whose
  // real free memory runs low.
  host_memory_ratio: 0.9,
  // Keep the legacy object shape so existing routing files remain readable;
  // only `default` is used for Claude slots.
  plans: Object.freeze({ pro: 5, max_5x: 12, max_20x: 20, default: 5 }),
})

/**
 * Codex and Antigravity slots run the vendor's CLI once per live session
 * (kin-worker agent-tui), not Claude Code. Measured on dev 2026-12-03: Codex
 * 0.172 started as its native binary ≈ 216 MiB and 18 tasks, its shim and MCP
 * helper ≈ 30 MiB and ~20 tasks; agy 1.5.20 ≈ 265 MiB. The slot's own worker
 * is ~15 MiB. A 1 GiB Codex slot holds 3 sessions, a 512 MiB one 1.
 */
export const AGENT_SLOT_CAPACITY = Object.freeze({
  codex: Object.freeze({ per_session_mib: 260, base_mib: 128, per_session_pids: 56, base_pids: 64 }),
  agy: Object.freeze({ per_session_mib: 280, base_mib: 128, per_session_pids: 56, base_pids: 64 }),
})

function agentOf(vm) {
  return isCodexVm(vm) ? 'codex' : isAgyVm(vm) ? 'agy' : ''
}

function intIn(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export const HOST_MEMORY_RATIO_MAX = 3

function ratioIn(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(HOST_MEMORY_RATIO_MAX, Math.max(0.3, n))
}

export function normalizeSlotCapacityConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const d = SLOT_CAPACITY_DEFAULTS
  const plansSrc = src.plans && typeof src.plans === 'object' ? src.plans : {}
  const plans = {}
  for (const key of SLOT_PLAN_KEYS) plans[key] = intIn(plansSrc[key], 1, KERNEL_NATIVE_SLOT_COUNT, d.plans[key])
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    per_session_mib: intIn(src.per_session_mib, 64, 4096, d.per_session_mib),
    base_mib: intIn(src.base_mib, 64, 4096, d.base_mib),
    per_session_pids: intIn(src.per_session_pids, 8, 512, d.per_session_pids),
    base_pids: intIn(src.base_pids, 32, 2048, d.base_pids),
    host_memory_ratio: ratioIn(src.host_memory_ratio, d.host_memory_ratio),
    plans,
  }
}

let active = normalizeSlotCapacityConfig()

/** Called when routing loads or saves; callers that get no routing read this. */
export function configureSlotCapacity(raw) {
  active = normalizeSlotCapacityConfig(raw)
  return active
}

export function slotCapacityConfig(routing) {
  return routing?.slot_capacity ? normalizeSlotCapacityConfig(routing.slot_capacity) : active
}

/** All Claude slots use the same open capacity target. */
export function slotPlanOf(_vm = {}) {
  return 'default'
}

/**
 * Session target the container is sized for. A seat count set on the VM is the
 * operator's decision; otherwise the account-neutral default applies, never
 * above the global seat setting.
 */
export function planSlots(vm, routing) {
  const cfg = slotCapacityConfig(routing)
  const override = vm?.policy?.sessionSlotsOverride ?? vm?.session_slots_override
  const configured = resolveSessionSlots(override === true ? vm : {}, routing || {})
  return override === true ? configured : Math.min(cfg.plans.default, configured)
}

/** Smallest standard memory option that holds `slots` sessions. */
export function resourcesForSlots(slots, routing) {
  const cfg = slotCapacityConfig(routing)
  const n = intIn(slots, 1, KERNEL_NATIVE_SLOT_COUNT, 1)
  const needMiB = cfg.base_mib + n * cfg.per_session_mib
  const memory = VM_MEMORY_OPTIONS.find((opt) => memoryMiB(opt) >= needMiB) || VM_MEMORY_OPTIONS.at(-1)
  const pids = Math.min(MAX_PIDS_LIMIT, cfg.base_pids + n * cfg.per_session_pids)
  return { slots: n, memory, memoryMiB: memoryMiB(memory), pids }
}

/** Next standard memory option above `memory`, or null at the top. */
export function nextMemoryOption(memory) {
  const mib = memoryMiB(memory)
  return VM_MEMORY_OPTIONS.find((opt) => memoryMiB(opt) > mib) || null
}

export function recordedPidsLimit(vm) {
  const n = Number(vm?.machine?.pids_limit)
  return Number.isInteger(n) && n > 0 ? n : LEGACY_PIDS_LIMIT
}

/** Sessions the recorded container limits can hold (0 when not even one fits). */
export function slotsForLimits({ memoryMiB: mib, pids, agent = '' }, routing) {
  const cfg = AGENT_SLOT_CAPACITY[agent] || slotCapacityConfig(routing)
  const byMemory = Math.floor((Number(mib) - cfg.base_mib) / cfg.per_session_mib)
  const byPids = Math.floor((Number(pids) - cfg.base_pids) / cfg.per_session_pids)
  return Math.max(0, Math.min(byMemory, byPids))
}

/**
 * Slot count the kernel and the seat book use for this VM: the open target,
 * clamped to what the recorded limits hold. Never below 1, never above the
 * kernel maximum. With capacity disabled it is the kernel maximum (legacy).
 */
export function effectiveSlotCount(vm, routing) {
  const cfg = slotCapacityConfig(routing)
  if (!cfg.enabled) return KERNEL_NATIVE_SLOT_COUNT
  const target = planSlots(vm, routing)
  const fits = slotsForLimits(
    { memoryMiB: memoryMiB(slotMemory(vm, routing)), pids: recordedPidsLimit(vm), agent: agentOf(vm) },
    routing,
  )
  return Math.min(KERNEL_NATIVE_SLOT_COUNT, Math.max(1, Math.min(target, fits)))
}

/** What the reconciler should raise this VM's container to. */
export function slotCapacityTarget(vm, routing) {
  const plan = slotPlanOf(vm)
  return { plan, ...resourcesForSlots(planSlots(vm, routing), routing) }
}

/**
 * Limits for a new Docker container: never below the recorded spec, and for a
 * Claude slot never below its open target, so a fresh slot starts able to hold
 * its sessions. The reconciler persists the raise into vm.machine afterwards.
 */
export function slotCreationLimits(vm, routing) {
  const recorded = slotMemory(vm, routing)
  const pids = recordedPidsLimit(vm)
  const cfg = slotCapacityConfig(routing)
  if (!cfg.enabled || isCodexVm(vm)) return { memory: recorded, pids }
  const target = slotCapacityTarget(vm, routing)
  return {
    memory: memoryMiB(target.memory) > memoryMiB(recorded) ? target.memory : recorded,
    pids: Math.max(pids, target.pids),
  }
}
