/**
 * Antigravity quota: what `agy /usage` reports for the slot's account, read through
 * agy itself, never with agy's token against Google's quota endpoints. `agy -p=/usage
 * --output-format json` spends no tokens; its command.data.groups are model
 * groups ("Gemini Models", "Claude and GPT models") each with a weekly bucket
 * { remaining_fraction, reset_time }.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execCapture } from '../cluster/docker-remote.mjs'
import { slotHost } from './slot-host.mjs'
import { slotExecCmd, slotExecContainer } from './slot-exec.mjs'
import { atomicWriteJson } from './vm-file.mjs'
import { normalizeVmKind } from './vm-kind.mjs'
import { AGENT_HOME_IN_SLOT, AGY_MODELS_CMD, parseAgyModels, persistAgyModels } from './agent-slot.mjs'

export const AGY_USAGE_CMD = Object.freeze([
  '/usr/bin/env',
  `HOME=${AGENT_HOME_IN_SLOT}`,
  'SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0',
  'AGY_CLI_DISABLE_AUTO_UPDATE=true',
  '/opt/kin-agents/bin/agy',
  '--output-format',
  'json',
  '--settings',
  JSON.stringify({ trustedWorkspaces: [AGENT_HOME_IN_SLOT] }),
  '-p=/usage',
])

const WINDOW_MINUTES = { weekly: 7 * 24 * 60, '7d': 7 * 24 * 60, daily: 24 * 60, '5h': 5 * 60 }

/** A short group label: "Gemini Models" → "Gemini", "Claude and GPT models" → "Claude & GPT". */
export function agyGroupLabel(name) {
  return String(name || '')
    .replace(/\s+models?$/i, '')
    .replace(/\s+and\s+/i, ' & ')
    .trim()
}

/** `agy -p=/usage --output-format json` stdout → { groups: [...] }, or null. */
export function parseAgyUsage(stdout) {
  const text = String(stdout || '')
  const candidates = text.split('\n').filter((l) => l.trim().startsWith('{'))
  candidates.unshift(text.slice(text.indexOf('{')))
  for (const raw of candidates) {
    let doc
    try {
      doc = JSON.parse(raw.trim())
    } catch {
      continue
    }
    const groups = doc?.command?.data?.groups
    if (!Array.isArray(groups)) continue
    const out = []
    for (const g of groups) {
      for (const b of Array.isArray(g?.buckets) ? g.buckets : [g]) {
        const remaining = Number(b?.remaining_fraction)
        const window = String(b?.window || '')
        out.push({
          id: String(b?.id || g?.name || ''),
          label: agyGroupLabel(g?.name) || String(b?.name || ''),
          name: String(g?.name || ''),
          description: String(g?.description || ''),
          window,
          window_minutes: WINDOW_MINUTES[window] || null,
          // a bucket without a remaining fraction is used up
          used_percent: Number.isFinite(remaining) ? Math.max(0, Math.min(100, (1 - remaining) * 100)) : 100,
          reset_at: b?.reset_time ? new Date(b.reset_time).toISOString() : null,
        })
      }
    }
    return { groups: out, description: String(doc?.command?.data?.description || '') }
  }
  return null
}

function vmFile(projectRoot, vmId) {
  return path.join(projectRoot, 'vms', `${vmId}.json`)
}

export function persistAgyQuota(projectRoot, vmId, quota) {
  const file = vmFile(projectRoot, vmId)
  let vm
  try {
    vm = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (normalizeVmKind(vm).kind !== 'agy') return null
  const prev = vm.agy?.quota || {}
  vm.agy = {
    ...(vm.agy || {}),
    quota: quota.error
      ? { ...prev, error: quota.error, checked_at: quota.checked_at }
      : { groups: quota.groups, checked_at: quota.checked_at, error: null },
  }
  atomicWriteJson(file, vm, { mode: 0o600 })
  return vm.agy.quota
}

/** The plan agy's welcome screen names (e.g. "Antigravity Starter Quota"), saved on the VM. */
export function persistAgyPlan(projectRoot, vmId, plan) {
  const name = String(plan || '').trim().slice(0, 80)
  if (!name) return null
  const file = vmFile(projectRoot, vmId)
  let vm
  try {
    vm = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  if (normalizeVmKind(vm).kind !== 'agy' || vm.agy?.plan === name) return vm.agy?.plan || null
  vm.agy = { ...(vm.agy || {}), plan: name, plan_at: new Date().toISOString() }
  atomicWriteJson(file, vm, { mode: 0o600 })
  return name
}

const AGY_INELIGIBLE = /eligibility check failed|not eligible for antigravity/i

/** The error agy's -p reply carries (`{"status":"ERROR","error":"…"}`), else the whole reply. */
function agyReplyError(output) {
  const text = String(output || '').trim()
  try {
    const said = JSON.parse(text)?.error
    if (said) return String(said)
  } catch {}
  const quoted = text.match(/"error"\s*:\s*"((?:[^"\\]|\\.)*)"/)
  if (quoted) {
    try {
      return JSON.parse(`"${quoted[1]}"`)
    } catch {
      return quoted[1]
    }
  }
  return text
}

/**
 * Why Google refused the slot's account ("Eligibility check failed: Your
 * current account is not eligible for Antigravity, because it is not
 * currently available in your location."), from agy's reply; null when it
 * did not. agy runs nothing for such an account: chat is refused alike.
 */
export function agyIneligibleReason(output) {
  const said = agyReplyError(output)
  if (!AGY_INELIGIBLE.test(said)) return null
  const line = said.split('\n').find((l) => AGY_INELIGIBLE.test(l)) || said
  return line.trim().slice(0, 300)
}

/**
 * The panel's words for it, as the slot's worker says them on a refused chat.
 * Google refuses the account itself, "location" included (prod vm-15: the same
 * account refused from two countries' exits, another account fine), so the
 * advice is another account.
 */
export function agyIneligibleMessage(why) {
  let msg = `Antigravity 拒绝了该槽位的账号（${String(why || '').trim()}）：`
  if (/location/i.test(why)) msg += '提示里的地区是按账号判断的，换出口 IP 没用；'
  return msg + '请在「账号」页给该槽位换一个能用 Antigravity 的 Google 账号'
}

/** Runs `agy /usage` in the slot and saves the reading on the VM. */
export async function refreshAgyQuota(projectRoot, vm, { timeoutMs = 45_000, ops = {} } = {}) {
  const checkedAt = new Date().toISOString()
  try {
    const host = slotHost(vm)
    const { Cmd, User } = slotExecCmd(vm, [...AGY_USAGE_CMD], { user: host.execUser(vm) })
    const run = ops.execCapture || execCapture
    const res = await run(ops.connect || host.dockerApi(), slotExecContainer(vm), Cmd, {
      user: User,
      timeoutMs,
      maxOutputBytes: 64_000,
    })
    const parsed = parseAgyUsage(res?.stdout)
    if (!parsed) {
      const ineligible = agyIneligibleReason(res?.stdout) || agyIneligibleReason(res?.stderr)
      const why =
        ineligible ||
        String(res?.stdout || res?.stderr || '')
          .trim()
          .slice(0, 200) ||
        'no usage in the reply'
      return {
        ok: false,
        ineligible,
        quota: persistAgyQuota(projectRoot, vm.id, { error: why, checked_at: checkedAt }),
      }
    }
    return { ok: true, quota: persistAgyQuota(projectRoot, vm.id, { groups: parsed.groups, checked_at: checkedAt }) }
  } catch (err) {
    const why = String(err?.message || err).slice(0, 200)
    return { ok: false, quota: persistAgyQuota(projectRoot, vm.id, { error: why, checked_at: checkedAt }) }
  }
}

/**
 * Runs `agy models` in the slot and saves the list on the VM: the models its
 * account has now (Google changes them; a list read at sign-in goes stale and
 * agy answers an unlisted model with its default one). Returns the list, or
 * null when it could not be read (the saved one is kept).
 */
export async function refreshAgyModels(projectRoot, vm, { timeoutMs = 45_000, ops = {} } = {}) {
  try {
    const host = slotHost(vm)
    const { Cmd, User } = slotExecCmd(vm, [...AGY_MODELS_CMD], { user: host.execUser(vm) })
    const run = ops.execCapture || execCapture
    const res = await run(ops.connect || host.dockerApi(), slotExecContainer(vm), Cmd, {
      user: User,
      timeoutMs,
      maxOutputBytes: 64_000,
    })
    const models = parseAgyModels(res?.stdout)
    if (!models.length) return null
    return persistAgyModels(projectRoot, vm.id, models)
  } catch {
    return null
  }
}

const FAMILY = [
  { re: /^gemini/i, words: /gemini/i },
  { re: /^claude/i, words: /claude/i },
  { re: /^(gpt|o\d)/i, words: /gpt/i },
]

/** The quota group a model counts against: the group whose name or description names its family. */
export function agyGroupFor(groups, model) {
  const id = String(model || '').replace(/^agy\//i, '')
  const fam = FAMILY.find((f) => f.re.test(id))
  if (!fam || !Array.isArray(groups)) return null
  return groups.find((g) => fam.words.test(`${g.name || g.label} ${g.description || ''}`)) || null
}

/** Reset time (ms) when the model's group is used up on this slot, else 0. */
export function agyQuotaExhaustedUntil(vm, model, now = Date.now()) {
  const groups = vm?.agy_quota?.groups || vm?.agy?.quota?.groups
  const g = agyGroupFor(groups, model)
  if (!g || Number(g.used_percent) < 100) return 0
  const until = Date.parse(g.reset_at || '') || 0
  return until > now ? until : 0
}
