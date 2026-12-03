/**
 * Background readings for Codex / Antigravity slots, and the auto-use of Codex
 * reset cards (per slot):
 * - Antigravity: `agy /usage` (agy-quota.mjs) every few minutes, and the
 *   account's model list (`agy models`) every few hours: Google changes it, and
 *   agy answers a model its account no longer lists with its default one.
 * - Codex: ChatGPT's wham/usage (openai-quota.mjs, with the slot CLI's sign-in)
 *   every few minutes, then the reset-card rules:
 *   · week: the weekly window is used up (≥ 100 %) and renews in the future →
 *     spend a card, at most once per week;
 *   · expiring: a card expires within `lead_minutes` and the account has used
 *     some of a window → spend it rather than lose it.
 */
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson } from '../vm/vm-file.mjs'
import { normalizeVmKind, usesHostCodexKernel } from '../vm/vm-kind.mjs'
import { agyIneligibleMessage } from '../vm/agy-quota.mjs'
import { markUnschedulable as markVmUnschedulable, normalizeCodexAutoReset } from '../vm/vm-registry.mjs'

const DAY_MIN = 24 * 60

/** Records a spent reset card on the slot (last 20 kept). */
export function recordCodexReset(projectRoot, vmId, entry) {
  const file = path.join(projectRoot, 'vms', `${vmId}.json`)
  let vm
  try {
    vm = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const list = Array.isArray(vm.codex_resets_used) ? vm.codex_resets_used : []
  vm.codex_resets_used = [...list, { at: new Date().toISOString(), ...entry }].slice(-20)
  atomicWriteJson(file, vm, { mode: 0o600 })
  return vm.codex_resets_used
}

/** Saves a slot's auto-use settings. */
export function saveCodexAutoReset(projectRoot, vmId, raw) {
  const file = path.join(projectRoot, 'vms', `${vmId}.json`)
  const vm = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (normalizeVmKind(vm).kind !== 'codex') {
    throw Object.assign(new Error('只有 Codex 槽有重置卡'), { status: 400, code: 'not_codex_slot' })
  }
  vm.codex_auto_reset = normalizeCodexAutoReset({ ...normalizeCodexAutoReset(vm.codex_auto_reset), ...(raw || {}) })
  vm.updated_at = new Date().toISOString()
  atomicWriteJson(file, vm, { mode: 0o600 })
  return vm.codex_auto_reset
}

function windowsOf(vm) {
  const w = vm?.codex?.usage?.windows || vm?.codex_usage?.windows
  return Array.isArray(w) ? w : []
}

/**
 * What the reset-card rules say for a slot now: { why, week_end? } to spend a
 * card, or null. `vm` is the raw slot record.
 */
export function codexAutoResetDecision(vm, now = Date.now()) {
  const cfg = normalizeCodexAutoReset(vm?.codex_auto_reset)
  if (!cfg.week && !cfg.expiring) return null
  const cards = vm?.codex?.reset_credits || vm?.reset_credits || {}
  if (!(Number(cards.available_count) > 0)) return null
  const windows = windowsOf(vm)
  const used = Array.isArray(vm?.codex_resets_used) ? vm.codex_resets_used : []
  if (cfg.week) {
    const week = windows.find((w) => Number(w.window_minutes) >= DAY_MIN || w.id === '7d')
    const resetAt = Date.parse(week?.reset_at || '') || 0
    if (week && Number(week.used_percent) >= 100 && resetAt > now) {
      const weekEnd = new Date(resetAt).toISOString()
      if (!used.some((r) => r.why === 'week' && r.week_end === weekEnd)) return { why: 'week', week_end: weekEnd }
    }
  }
  if (cfg.expiring) {
    const soonest = (Array.isArray(cards.credits) ? cards.credits : [])
      .map((c) => Date.parse(c?.expires_at || '') || 0)
      .filter((t) => t > now)
      .sort((a, b) => a - b)[0]
    if (soonest && soonest - cfg.lead_minutes * 60_000 <= now && windows.some((w) => Number(w.used_percent) > 0)) {
      return { why: 'expiring', card_expires_at: new Date(soonest).toISOString() }
    }
  }
  return null
}

export function createAgentQuotaMonitor({
  projectRoot,
  listVms,
  readVm,
  queryOpenaiQuota,
  resetOpenaiQuota,
  refreshAgyQuota,
  refreshAgyModels = null,
  markUnschedulable = markVmUnschedulable,
  modelsStaleMs = 6 * 60 * 60_000,
  intervalMs = 5 * 60_000,
  staleMs = 10 * 60_000,
  firstDelayMs = 60_000,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const last = new Map()
  let timer = null
  let first = null
  let running = false

  const due = (id) => now() - (last.get(id) || 0) >= staleMs
  // when each agy slot's model list was last asked for (a failed read waits
  // its turn too)
  const modelsAsked = new Map()

  async function agyModels(vm) {
    if (typeof refreshAgyModels !== 'function') return
    const raw = readVm(vm.id)
    const at = Math.max(Date.parse(raw?.agy?.models_at || '') || 0, modelsAsked.get(vm.id) || 0)
    if (now() - at < modelsStaleMs) return
    modelsAsked.set(vm.id, now())
    const models = await refreshAgyModels(projectRoot, vm)
    if (!models) log({ event: 'agy_models_failed', vm_id: vm.id })
  }

  async function codexOne(vm) {
    if (due(vm.id)) {
      last.set(vm.id, now())
      const q = await queryOpenaiQuota({ projectRoot, vmId: vm.id })
      if (!q?.ok) log({ event: 'codex_usage_failed', vm_id: vm.id, error: q?.error || 'failed' })
    }
    const raw = readVm(vm.id)
    const decision = codexAutoResetDecision(raw, now())
    if (!decision) return
    const res = await resetOpenaiQuota({ projectRoot, vmId: vm.id })
    recordCodexReset(projectRoot, vm.id, {
      ...decision,
      ok: res?.ok === true,
      code: res?.code || res?.error || null,
      windows_reset: res?.windows_reset ?? null,
    })
    log({ event: 'codex_auto_reset', vm_id: vm.id, why: decision.why, ok: res?.ok === true, code: res?.code || res?.error })
  }

  async function runOnce() {
    if (running) return
    running = true
    try {
      for (const vm of listVms() || []) {
        if (!vm?.id || !vm.has_token || String(vm.status || '') !== 'running') continue
        const kind = normalizeVmKind(vm).kind
        try {
          if (kind === 'agy' && due(vm.id)) {
            last.set(vm.id, now())
            const q = await refreshAgyQuota(projectRoot, vm)
            // Google refused the account (its exit's region, most often): no
            // request is sent to fail first. A proxy rebind or the operator
            // lets it back; a later reading does not.
            const parked = readVm(vm.id)?.unschedulable
            const message = q?.ineligible ? agyIneligibleMessage(q.ineligible).slice(0, 500) : ''
            // written once; again only when the note differs (one from an older
            // worker was cut off mid-character)
            if (message && (parked?.reason !== 'account_ineligible' || parked?.detail?.message !== message)) {
              markUnschedulable(projectRoot, vm.id, 'account_ineligible', { message })
              log({ event: 'agy_account_ineligible', vm_id: vm.id })
            }
          }
          if (kind === 'agy') {
            await agyModels(vm)
          } else if (kind === 'codex' && !usesHostCodexKernel(vm)) {
            await codexOne(vm)
          }
        } catch (err) {
          log({ event: 'agent_quota_error', vm_id: vm.id, error: String(err?.message || err) })
        }
      }
    } finally {
      running = false
    }
  }

  return {
    runOnce,
    start() {
      if (timer || first) return
      first = setTimeout(() => {
        first = null
        void runOnce()
        timer = setInterval(() => void runOnce(), intervalMs)
        timer.unref?.()
      }, firstDelayMs)
      first.unref?.()
    },
    stop() {
      if (first) clearTimeout(first)
      if (timer) clearInterval(timer)
      first = timer = null
    },
  }
}
