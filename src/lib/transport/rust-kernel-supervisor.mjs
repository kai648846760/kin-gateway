/**
 * Rust gateway-worker lifecycle. kin-kernel is container PID 1.
 * Host writes credentials; slot kernel only reads AT for inference.
 */

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  rustKernelHealth,
  rustKernelPaths,
  rustKernelProcessUp,
  rustKernelReachable,
  rustKernelBusy,
} from './rust-kernel-client.mjs'
import { maxRequestBytes, readRoutingConfigFile, streamIdleTimeoutMs } from '../core/config.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { cacheTtlFromRouting, normalizeCacheTtl } from '../protocol/cache-ttl.mjs'
import { thinkingDisplayMode } from '../protocol/thinking.mjs'
import { getModelPolicy } from '../protocol/model-policy.mjs'
import { setVmSchedulable, listVms, getVm } from '../vm/vm-registry.mjs'
import { isClaudeVm, isCodexVm } from '../vm/vm-kind.mjs'
import { isKvmRuntime, runtimeKind } from '../vm/runtime-kind.mjs'
import { slotExecArgv } from '../vm/slot-exec.mjs'
import {
  normalizeSessionIdleTtlSeconds,
} from '../vm/slot-engine.mjs'
import { effectiveSlotCount } from '../vm/slot-capacity.mjs'
import {
  ensureOfficialCredentialLink,
  slotUidGidFromHomeDir,
  chownSlotRuntimeFile,
  replaceSlotOwnedFile,
  runtimeFileOwner,
} from '../oauth/oauth-credentials.mjs'
import { slotHost } from '../vm/slot-host.mjs'
import { boundProxyUrl, isLocalEgressProxy } from '../vm/egress.mjs'
import { repairClaudeConfigFromBackup } from '../vm/claude-config-repair.mjs'
import { usesKernelCpuLimit } from '../vm/kernel-cpu.mjs'
import { workerPaths } from './go-worker-client.mjs'
import { slotContainerName as namedSlotContainer } from '../vm/slot-names.mjs'

/**
 * The native host is authenticated separately from account scheduling readiness.
 * The open worker owns one authenticated Messages endpoint per slot.
 */
function runtimeReady(health, allowMissingCredential) {
  if (!allowMissingCredential) return rustKernelReachable(health)
  if (!rustKernelProcessUp(health) || health?.healthy === false) return false
  return true
}

function normalizeAutoCompactWindow(value) {
  const windowTokens = Number(value)
  return Number.isInteger(windowTokens) && windowTokens >= 100_000 && windowTokens <= 1_000_000 ? windowTokens : null
}

const PANEL_EFFORTS = ['off', 'low', 'medium', 'high', 'xhigh', 'max']

function modelEffortTable(routing, previous) {
  if (routing == null) return previous && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
  const models = getModelPolicy()?.models || {}
  const out = {}
  for (const [id, row] of Object.entries(models)) {
    const effort = row?.params?.default_effort
    if (PANEL_EFFORTS.includes(effort)) out[String(id).toLowerCase()] = effort
  }
  return out
}

const starts = new Map()
const KVM_HEALTH_MS = { kvm: 120_000, tcg: 480_000 }

function execArgv(exec, argv, opts) {
  return slotExecArgv(exec?.vm || { id: exec?.vmId }, argv, opts)
}

function kvmBootBudget(vm, timeoutMs) {
  const accel = vm?.runtime?.accel === 'kvm' ? 'kvm' : 'tcg'
  return Math.max(Number(timeoutMs) || 0, KVM_HEALTH_MS[accel])
}

/** Bind the VM's docker daemon into an injectable runner. */
function slotRunner(exec, run) {
  const host = slotHost(exec?.vm)
  // A macOS node has no container to exec into; its kernel is a launchd job (see startRustKernel).
  if (host.native) return async () => ({ ok: false, code: null, stdout: '', error: 'native_node_unsupported' })
  const env = host.dockerEnv()
  if (!env) return run
  return (args, opts = {}) => run(args, { ...opts, env })
}
const CONTAINER_KERNEL_BIN = '/usr/local/bin/kin-worker'
const CONTAINER_KERNEL_CONFIG = '/run/kin/worker.json'
export const OPEN_WORKER_SLOT_COUNT = 1
export const WEDGED_READY_WAIT_MS = 3000

/**
 * The open worker intentionally owns one isolated request slot per VM.  The
 * control plane still keeps the historical capacity hooks for scheduling.
 */
export function workerSlotCount(vm = {}, routing) {
  return 1
}

/**
 * Slot count for a kernel start, from the current VM record. A request or a
 * pending idle reload carries a VM snapshot that a live capacity raise can
 * outdate; sizing from it would shrink the kernel back to the old limits.
 */
function kernelVm(exec) {
  const root = projectRootFromExec(exec)
  const id = exec?.vmId || exec?.vm?.id
  let vm = exec?.vm
  if (root && id) {
    try {
      vm = getVm(root, id) || vm
    } catch {}
  }
  return vm || {}
}

export function expectedKernelSlots(exec = {}) {
  return workerSlotCount(kernelVm(exec))
}

function startCurrent(control) {
  return control.cancelled !== true
}

export function kernelBinPath() {
  return String(process.env.KIN_KERNEL_BIN || '').trim()
}

export function slotContainerName(exec = {}) {
  const configured = String(exec?.vm?.runtime?.container || '').trim()
  if (configured) return configured
  const vmId = exec?.vmId || exec?.vm?.id || ''
  return namedSlotContainer(vmId)
}

export function syncKernelSlotCount(configPath, expected = OPEN_WORKER_SLOT_COUNT, requested) {
  const prev = readExistingKernelConfig(configPath)
  if (!prev || typeof prev !== 'object') return false
  const sameCount = Number(prev.slots_per_worker) === expected
  const sessionSlots = prev.session_slots
  if (sameCount && prev.session_slots === sessionSlots) return false
  prev.slots_per_worker = expected
  if (sessionSlots !== undefined) prev.session_slots = sessionSlots
  try {
    fs.writeFileSync(configPath, JSON.stringify(prev, null, 2) + '\n', { mode: 0o600 })
    return true
  } catch {
    return false
  }
}
export function readExistingKernelConfig(configPath) {
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * Does the open worker's slot count differ from `expected`?
 */
export function kernelSlotsDiffer(configPath, health, expected) {
  const live = Number(health?.capacity ?? health?.memory?.native_host?.slots)
  if (Number.isInteger(live) && live > 0 && rustKernelProcessUp(health)) return live !== expected
  const n = Number(readExistingKernelConfig(configPath).slots_per_worker)
  return Number.isFinite(n) && n !== expected
}

/**
 * Watchdog convergence: true when the running kernel needs a reload for its
 * slot count. When it already runs `expected` but the file holds another
 * count (an older release or a hand edit), only the file is rewritten so a
 * later crash restart reads the right count; that needs no reload.
 */
export function kernelSlotsConverge(configPath, health, expected, requested) {
  if (kernelSlotsDiffer(configPath, health, expected)) return true
  syncKernelSlotCount(configPath, expected, requested)
  return false
}

function projectRootFromExec(exec = {}) {
  if (exec?.projectRoot) return exec.projectRoot
  const home = String(exec?.homeDir || '')
  const marker = `${path.sep}vms${path.sep}`
  const at = home.indexOf(marker)
  if (at > 0) return home.slice(0, at)
  return ''
}

function admitKernelLaunch(exec, start, _options = {}) {
  return start()
}

/** Reconcile an already-running worker and clear a stale paused marker. */
export async function reconcileCliHopRuntime(exec, { runDockerExec = runDocker } = {}) {
  const container = slotContainerName(exec)
  if (!container) return { ok: false, reason: 'missing' }
  const actions = []
  await runDockerExec(execArgv(exec, ['kill', '-CHLD', '1']), { timeoutMs: 2000 })
  actions.push('reap_zombies')
  const root = projectRootFromExec(exec)
  const vmId = exec?.vmId || exec?.vm?.id
  if (root && vmId && exec?.vm?.schedulable !== false && String(exec?.vm?.status || '').toLowerCase() === 'paused') {
    setVmSchedulable(root, vmId, true)
    actions.push('status_running')
  }
  return { ok: true, actions, reason: 'transparent_egress' }
}

export function stopRustKernel(exec = {}) {
  const container = slotContainerName(exec)
  if (!container) return { ok: false, reason: 'container_missing' }
  if (slotHost(exec?.vm).native) return { ok: false, reason: 'native_node' }
  const env = slotHost(exec?.vm).dockerEnv()
  const result = spawnSync(
    process.env.KIN_DOCKER_BIN || 'docker',
    execArgv(exec, [
      'sh',
      '-lc',
      [
        'kill $(pidof kin-worker) >/dev/null 2>&1 || true',
        'true',
      ].join('\n'),
    ]),
    { encoding: 'utf8', timeout: 5000, ...(env ? { env } : {}) },
  )
  return { ok: result.status === 0, code: result.status }
}

function runDocker(args, { timeoutMs = 5000, env, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.env.KIN_DOCKER_BIN || 'docker', args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(env ? { env } : {}),
    })
    const stdout = []
    const stderr = []
    const keep = (chunks, value) => {
      chunks.push(String(value))
      if (chunks.length > 20) chunks.shift()
    }
    child.stdout?.on?.('data', (value) => keep(stdout, value))
    child.stderr?.on?.('data', (value) => keep(stderr, value))
    child.stdin?.on?.('error', () => {})
    if (input !== undefined) child.stdin?.end(input)
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(
      () => {
        try {
          child.kill('SIGKILL')
        } catch {}
        finish({ ok: false, error: `docker exec timeout after ${timeoutMs}ms` })
      },
      Math.max(200, Number(timeoutMs) || 5000),
    )
    timer.unref?.()
    child.once('error', (error) => finish({ ok: false, error: String(error?.message || error).slice(0, 300) }))
    child.once('close', (code) =>
      finish({
        ok: code === 0,
        code,
        stdout: stdout.join('').trim(),
        error: stderr.join('').trim().slice(0, 300),
      }),
    )
  })
}

/**
 * Cluster slots reach their container over one SSH relay hop, so a probe that
 * fits the local docker-exec budget (400ms) times out on the wire long before
 * the kernel is down. Keep the local budget for local slots and floor cluster
 * probes at 3s. The same applies to process checks inside the container.
 */
export function clusterProbeMs(exec, baseMs) {
  return vmNodeId(exec?.vm) ? Math.max(Number(baseMs) || 0, 3000) : baseMs
}

async function waitForHealth(exec, timeoutMs, allowMissingCredential = false) {
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 8000)
  let last = { ok: false, reason: 'not_ready' }
  while (Date.now() < deadline) {
    last = await rustKernelHealth(exec, { timeoutMs: clusterProbeMs(exec, 400) })
    if (runtimeReady(last, allowMissingCredential)) return { ok: true, reason: 'started_in_vm', health: last }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  return { ok: false, reason: 'health_timeout', health: last, error: last?.error || 'rust kernel health timeout' }
}

async function kernelProcessAlive(exec, runDockerExec) {
  const container = slotContainerName(exec)
  if (!container) return false
  const probe = 'pgrep -f "/usr/local/bin/kin-worker.*serve" >/dev/null || pgrep -f "kin-worker serve" >/dev/null || pidof kin-worker >/dev/null'
  const result = await runDockerExec(execArgv(exec, ['sh', '-c', probe]), { timeoutMs: clusterProbeMs(exec, 1500) })
  return result?.ok === true
}

async function waitForHealthOrExit(exec, { timeoutMs, container, runDockerExec, control, allowMissingCredential }) {
  const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 8000)
  const started = Date.now()
  let last = { ok: false, reason: 'not_ready' }
  let checkedProcess = false
  while (Date.now() < deadline) {
    if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
    last = await rustKernelHealth(exec, { timeoutMs: clusterProbeMs(exec, 400) })
    if (runtimeReady(last, allowMissingCredential)) return { ok: true, reason: 'started_in_vm', health: last }
    // KVM guest boot is minutes under TCG; a missing process at 1.2s is not failure.
    if (!isKvmRuntime(exec?.vm) && !checkedProcess && Date.now() - started >= 1200 && container) {
      checkedProcess = true
      const alive = await kernelProcessAlive(exec, runDockerExec)
      if (!alive) {
        return {
          ok: false,
          reason: 'start_failed',
          error: last?.error || 'kernel process exited',
          health: last,
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  return { ok: false, reason: 'health_timeout', health: last, error: last?.error || 'rust kernel health timeout' }
}

export async function ensureRustKernel(
  exec,
  {
    timeoutMs = 30000,
    healthTimeoutMs = 800,
    runDockerExec = runDocker,
    force = false,
    allowMissingCredential = false,
  } = {},
) {
  const vmId = exec?.vmId || exec?.vm?.id || 'unknown'
  let pending = starts.get(vmId)
  while (pending && !force) {
    const result = await pending.promise
    if (!allowMissingCredential || runtimeReady(result?.health, true)) return result
    return { ok: false, reason: 'kernel_not_ready', health: result?.health }
  }
  const control = { cancelled: false }
  const run = slotRunner(exec, runDockerExec)
  const promise = startRustKernel(exec, {
    timeoutMs,
    healthTimeoutMs,
    vmId,
    control,
    runDockerExec: run,
    force,
    allowMissingCredential,
  })
  const start = { promise, control }
  starts.set(vmId, start)
  try {
    return await promise
  } finally {
    if (starts.get(vmId) === start) starts.delete(vmId)
  }
}

async function stopWorkerProcess(exec, runDockerExec) {
  const container = slotContainerName(exec)
  if (!container) return
  // Retire only an old worker process. The slot container is otherwise left
  // intact so credentials and isolation survive a control-plane restart.
  await runDockerExec(
    execArgv(exec, [
      'sh',
      '-c',
      [
        'kill $(pidof kin-worker) >/dev/null 2>&1 || true',
        'true',
      ].join('\n'),
    ]),
    { timeoutMs: 3000 },
  )
}

export async function restartRustKernel(
  exec,
  { timeoutMs = 30000, runDockerExec = runDocker } = {},
) {
  return admitKernelLaunch(exec, () => restartAdmittedRustKernel(exec, { timeoutMs, runDockerExec }))
}

async function restartAdmittedRustKernel(exec, { timeoutMs, runDockerExec }) {
  if (isKvmRuntime(exec?.vm)) {
    return ensureRustKernel(exec, { timeoutMs, runDockerExec, force: true })
  }
  const run = slotRunner(exec, runDockerExec)
  await stopWorkerProcess(exec, run)
  const paths = rustKernelPaths(exec)
  // A relay socket path is not the kernel's file: removing it would cut the relay.
  try {
    if (paths.socketPath && slotHost(exec?.vm).ownsSocketFiles) fs.rmSync(paths.socketPath, { force: true })
  } catch {}
  return ensureRustKernel(exec, { timeoutMs, runDockerExec, force: true })
}

const kernelReloadPending = new Map()

export function resetWorkerReloadState() {
  for (const entry of kernelReloadPending.values()) clearTimeout(entry.timer)
  kernelReloadPending.clear()
}

function workerVmId(exec) {
  return String(exec?.vmId || exec?.vm?.id || '').trim()
}

/**
 * Env-only kernel settings (the JOB_IDLE_SECS job watchdog) apply on restart.
 * Restart each kernel once nothing runs on it: a busy kernel retries when its last
 * hop ends, or on the next poll for jobs this process does not track.
 */
export const KERNEL_RELOAD_POLL_MS = 15_000

/** Jobs on the kernel (any caller): configured slots that are neither ready nor closed. */
function kernelJobsRunning(exec, health) {
  if (!rustKernelProcessUp(health)) return 0
  if (health.recovering === true) return 1
  return Math.max(Number(health.active) || 0, Number(health.waiting) || 0) + (Number(health.queued) || 0)
}

export function requestKernelReloadWhenIdle(
  exec,
  {
    restart = restartRustKernel,
    health = rustKernelHealth,
    pollMs = KERNEL_RELOAD_POLL_MS,
    requireLiveKernel = false,
  } = {},
) {
  const id = workerVmId(exec)
  if (!id) return { ok: false, reason: 'missing_vm' }
  const prev = kernelReloadPending.get(id)
  if (prev?.timer) clearTimeout(prev.timer)
  let resolve
  const done = new Promise((r) => {
    resolve = r
  })
  const entry = {
    exec,
    restart,
    health,
    pollMs,
    requireLiveKernel: requireLiveKernel || prev?.requireLiveKernel,
    timer: null,
    running: false,
    resolve,
  }
  kernelReloadPending.set(id, entry)
  // A superseded request settles with the newer one's result.
  if (prev) done.then(prev.resolve)
  void tryKernelReload(id)
  return { ok: true, pending: true, done }
}

async function tryKernelReload(id) {
  const entry = kernelReloadPending.get(id)
  if (!entry || entry.running) return
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
  entry.running = true
  const status = await Promise.resolve()
    .then(() => entry.health(entry.exec, { timeoutMs: 800 }))
    .catch(() => null)
  entry.running = false
  if (kernelReloadPending.get(id) !== entry) return
  if (entry.requireLiveKernel && getVm(projectRootFromExec(entry.exec), id)?.status !== 'running') {
    kernelReloadPending.delete(id)
    entry.resolve({ ok: true, reason: 'deferred_until_start' })
    return
  }
  if ((entry.requireLiveKernel && !status?.ok) || kernelJobsRunning(entry.exec, status) > 0) {
    entry.timer = setTimeout(() => void tryKernelReload(id), entry.pollMs)
    entry.timer.unref?.()
    return
  }
  kernelReloadPending.delete(id)
  const result = await Promise.resolve()
    .then(() => entry.restart(entry.exec))
    .catch((error) => ({ ok: false, error: String(error?.message || error) }))
  entry.resolve(result)
}

async function containerKernelIsPid1(container, runDockerExec, vm) {
  if (isKvmRuntime(vm)) return false
  const info = await runDockerExec(['inspect', '--format', '{{json .Path}}{{printf "\\n"}}{{json .Args}}', container], {
    timeoutMs: 3000,
  })
  try {
    const [path, args] = String(info?.stdout || '')
      .trimEnd()
      .split('\n')
    const executable = JSON.parse(path)
    // Cluster slots boot the worker from the slot image.
    if (/kin-worker/.test(executable)) return true
    return false
  } catch {
    return false
  }
}
function bootWaitMs(timeoutMs, { pid1Kernel, wedged }) {
  if (!pid1Kernel && !wedged) return 0
  const cap = WEDGED_READY_WAIT_MS
  const budget = Number(timeoutMs)
  if (Number.isFinite(budget) && budget > 0) return Math.min(budget, cap)
  return cap
}

async function startKvmGuestKernel(
  exec,
  {
    timeoutMs,
    control,
    runDockerExec,
    force,
    host,
    paths,
    container,
    allowMissingCredential,
  },
) {
  const budget = kvmBootBudget(exec.vm, timeoutMs)
  if (!force) {
    const waited = await waitForHealth(exec, budget, allowMissingCredential)
    if (waited?.ok) {
      waited.reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
      return waited
    }
  }
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  await stopWorkerProcess(exec, runDockerExec)
  const launched = await runDockerExec(
    execArgv(exec, ['systemctl', 'restart', 'kin-kernel.service'], { user: '0', interactive: true }),
    { timeoutMs: Math.min(budget, 30_000) },
  )
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  if (!launched?.ok) {
    const waited = await waitForHealth(exec, budget, allowMissingCredential)
    if (waited?.ok) {
      waited.reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
      return waited
    }
    const error = String(launched?.error || waited?.error || 'guest kernel restart failed')
    return { ok: false, reason: 'health_timeout', error }
  }
  const started = await waitForHealthOrExit(exec, {
    timeoutMs: budget,
    container,
    runDockerExec,
    control,
    allowMissingCredential,
  })
  if (started?.ok) {
    started.reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
  }
  return started
}

/** launchd keeps the job alive; a restart is a kickstart, or a full load when the node lost the job. */
async function startNativeKernel(exec, { timeoutMs, control, host }) {
  const restarted = await host.restartKernel(exec.vm, projectRootFromExec(exec))
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  if (!restarted?.ok) {
    return { ok: false, reason: 'start_failed', error: String(restarted?.error || 'launchd restart failed') }
  }
  return waitForHealth(exec, timeoutMs)
}

async function startRustKernel(
  exec,
  {
    timeoutMs,
    healthTimeoutMs = 800,
    control,
    runDockerExec,
    force = false,
    allowMissingCredential = false,
  },
) {
  if (exec?.homeDir) {
    const ids = slotUidGidFromHomeDir(exec.homeDir)
    ensureOfficialCredentialLink(exec.homeDir, ids || {})
  }
  const paths = rustKernelPaths(exec)
  if (!paths.socketPath) return { ok: false, reason: 'socket_missing' }
  const existing = await rustKernelHealth(exec, { timeoutMs: healthTimeoutMs })
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  const currentVm = kernelVm(exec)
  const expectedSlots = workerSlotCount(currentVm)
  const slotMismatch = !!paths.configPath && kernelSlotsDiffer(paths.configPath, existing, expectedSlots)
  const occupied = rustKernelBusy(existing)
  const host = slotHost(exec?.vm)
  // A slot-count change is config convergence: never kill live sessions for it.
  // Write the file now and let the idle reload pick it up.
  if (slotMismatch && occupied && !force && !allowMissingCredential) {
    syncKernelSlotCount(paths.configPath, expectedSlots)
    requestKernelReloadWhenIdle(exec)
    const reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
    return { ok: true, reason: 'busy', slot_reload: 'pending', health: existing, reconcile }
  }
  // Credential rotation is read by the live kernel/CLI; it is not a lifecycle change.
  if (!allowMissingCredential && !force && occupied && !slotMismatch) {
    const reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
    return { ok: true, reason: 'busy', health: existing, reconcile }
  }
  if (
    !force &&
    runtimeReady(existing, allowMissingCredential) &&
    !slotMismatch
  ) {
    const reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
    return { ok: true, reason: 'already_up', health: existing, reconcile }
  }
  if (!paths.configPath || !fs.existsSync(paths.configPath)) return { ok: false, reason: 'config_missing' }
  return admitKernelLaunch(exec, () =>
    launchRustKernel(exec, {
      paths,
      expectedSlots,
      host,
      timeoutMs,
      control,
      runDockerExec,
      force,
      allowMissingCredential,
      existing,
      occupied,
      slotMismatch,
    }),
  )
}

async function launchRustKernel(
  exec,
  {
    paths,
    expectedSlots,
    host,
    timeoutMs,
    control,
    runDockerExec,
    force,
    allowMissingCredential,
    existing,
    occupied,
    slotMismatch,
  },
) {
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  syncKernelSlotCount(paths.configPath, expectedSlots)
  try {
    await host.syncRun(exec.vm, path.dirname(paths.runDir))
  } catch (error) {
    return { ok: false, reason: 'slot_sync_failed', error: String(error?.message || error) }
  }
  if (host.native) return startNativeKernel(exec, { timeoutMs, control, host })
  const container = slotContainerName(exec)
  if (!container) return { ok: false, reason: 'container_missing' }
  if (isKvmRuntime(exec?.vm)) {
    return startKvmGuestKernel(exec, {
      timeoutMs,
      control,
      runDockerExec,
      force,
      host,
      paths,
      container,
      allowMissingCredential,
    })
  }
  const wedged = rustKernelProcessUp(existing) && !rustKernelReachable(existing) && !occupied
  const pid1Kernel = await containerKernelIsPid1(container, runDockerExec, exec?.vm)
  const waitMs = force || slotMismatch ? 0 : bootWaitMs(timeoutMs, { pid1Kernel, wedged })
  if (waitMs > 0) {
    const waited = await waitForHealth(exec, waitMs, allowMissingCredential)
    if (waited?.ok) {
      waited.reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
      return waited
    }
  }
  try {
    if (host.ownsSocketFiles) fs.rmSync(paths.socketPath, { force: true })
  } catch {}
  if (!pid1Kernel) await stopWorkerProcess(exec, runDockerExec)
  const argv = [CONTAINER_KERNEL_BIN, 'serve', '--config', CONTAINER_KERNEL_CONFIG]
  const cpuLimited = usesKernelCpuLimit({
    ...exec?.vm,
    dataplane: readExistingKernelConfig(paths.configPath).dataplane || exec?.vm?.dataplane,
  })
  const launched = pid1Kernel
    ? await runDockerExec(['restart', container], { timeoutMs: Math.min(timeoutMs, 15000) })
    : await runDockerExec(
        execArgv(exec, cpuLimited ? kernelCpuCommand(argv) : argv, {
          detach: true,
          env: ['KIN_SUBMIT_WAIT_MS=30000', 'KIN_SLOT_MAX_LIFETIME_SECS=604800'],
        }),
        { timeoutMs: Math.min(timeoutMs, 5000) },
      )

  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  if (!launched?.ok) {
    const error = String(launched?.error || 'docker exec failed')
    const reason = /no such container|not running/i.test(error)
      ? 'container_unavailable'
      : /no such file|executable file not found/i.test(error)
        ? 'kernel_mount_missing'
        : 'start_failed'
    return { ok: false, reason, error }
  }
  if (!startCurrent(control)) return { ok: false, reason: 'start_cancelled' }
  const started = await waitForHealthOrExit(exec, {
    timeoutMs,
    container,
    runDockerExec,
    control,
    allowMissingCredential,
  })
  if (started?.ok) {
    started.reconcile = await reconcileCliHopRuntime(exec, { runDockerExec })
  }
  return started
}

/** Container-owned Rust processes survive Node deploys and stop with their slot container. */
export function stopAllRustKernels() {
  for (const pending of starts.values()) pending.control.cancelled = true
  const cancelled = starts.size
  starts.clear()
  return { ok: true, stopped: 0, cancelled }
}

/** Abandon one VM's pending kernel start; its health wait returns `start_cancelled`. */
export function cancelRustKernelStart(vmId) {
  const pending = starts.get(String(vmId || ''))
  if (!pending) return false
  pending.control.cancelled = true
  return true
}
function kernelConfigText(config) {
  return JSON.stringify(config, null, 2) + '\n'
}

function writeKernelJsonAtomically(configPath, config, vm) {
  const body = kernelConfigText(config)
  let same = false
  try {
    same = fs.readFileSync(configPath, 'utf8') === body
  } catch {}
  if (same) {
    chownSlotRuntimeFile(configPath, vm)
    return false
  }
  replaceSlotOwnedFile(configPath, body, vm)
  return true
}

export function writeKernelConfig(
  projectRoot,
  vm,
  { token, proxyUrl, proxyRequired, officialCcInference, timezone, routing, publish = true } = {},
) {
  // Callers pass partial vm snapshots; persisted placement owns the guest run mount.
  const record = getVm(projectRoot, vm.id) || vm
  const homeDir = path.join(projectRoot, 'vms', vm.id, 'cli-home')
  const runDir = workerPaths({
    vm: record,
    homeDir,
    runRoot: String(process.env.KIN_SLOT_RUN_ROOT || '').trim(),
  }).runDir
  const privileged = typeof process.getuid === 'function' && process.getuid() === 0
  const dirMode = privileged ? 0o700 : 0o2770
  fs.mkdirSync(runDir, { recursive: true, mode: dirMode })
  fs.chmodSync(runDir, dirMode)
  try {
    // Same owner as the files inside (runtimeFileOwner). Taking every digit of a named id
    // (account2example -> 10002) disagreed with them, and the 0700 dir locked out the slot kernel (#740).
    const owner = runtimeFileOwner(vm)
    fs.chownSync(runDir, privileged ? owner.uid : -1, privileged ? owner.gid : process.getgid())
  } catch {}
  const socketPath = path.join(runDir, 'worker.sock')
  const configPath = path.join(runDir, 'worker.json')
  const tokenPath = path.join(runDir, 'internal.token')
  const credentialPath = path.join(homeDir, '.claude', 'credentials.json')
  let previous = {}
  try {
    previous = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {}
  let secret = String(token || '').trim()
  if (!secret) {
    try {
      secret = fs.readFileSync(tokenPath, 'utf8').trim()
    } catch {}
  }
  if (!secret) secret = String(previous.internal_token || '').trim()
  if (!secret) secret = crypto.randomBytes(32).toString('hex')
  if (secret) replaceSlotOwnedFile(tokenPath, secret + '\n', vm)
  const testEndpoints = process.env.KIN_KERNEL_TEST_ENDPOINTS === '1'
  const dataplane = 'open'
  const host = slotHost(record)
  // Keep the Claude home initialized for login-compatible credential storage.
  if (host.kind === 'local' && isClaudeVm(record)) {
    try {
      const fixed = repairClaudeConfigFromBackup(homeDir)
      if (fixed.repaired)
        console.warn(`[kernel] ${vm.id}: restored unreadable .claude/.claude.json from ${fixed.backup}`)
    } catch {}
  }
  // A macOS node runs the kernel on the host itself: real node paths instead of the container mounts.
  // Unknown until that node has connected once; the slot's own start writes the config then.
  let nodePaths = null
  try {
    nodePaths = host.slotPaths?.(record) || null
  } catch (err) {
    if (host.native) return null
    throw err
  }
  const tz = String(timezone || vm.timezone || previous.timezone || '').trim()
  const defaultCacheTtl = routing != null ? cacheTtlFromRouting(routing) : normalizeCacheTtl(previous.default_cache_ttl)
  const thinkingDisplay =
    routing != null
      ? thinkingDisplayMode(routing)
      : previous.thinking_display === 'passthrough'
        ? 'passthrough'
        : 'summarized'
  const previousIdleSeconds = Number(previous.idle_timeout_seconds)
  const idleMs = routing == null && previousIdleSeconds > 0 ? previousIdleSeconds * 1000 : streamIdleTimeoutMs(routing)
  const previousMax = Number(previous.max_request_bytes)
  const requestBytes = routing == null && previousMax > 0 ? previousMax : maxRequestBytes(routing)
  const previousWindow = Number(previous.auto_compact_window)
  const autoCompactWindow =
    routing == null
      ? Number.isInteger(previousWindow) && previousWindow >= 100_000 && previousWindow <= 1_000_000
        ? previousWindow
        : null
      : normalizeAutoCompactWindow(routing?.compatibility?.auto_compact_window)
  const sessionIdleTtlSeconds =
    routing == null
      ? normalizeSessionIdleTtlSeconds(previous.session_idle_ttl_seconds)
      : normalizeSessionIdleTtlSeconds(routing?.inference?.session_idle_ttl_seconds)

  const modelEffort = modelEffortTable(routing, previous.model_effort)
  // Claude Code processes the worker keeps: the seat count sized to the slot's
  // memory (the same number the control plane admits conversations up to).
  const previousLive = Number(previous.live_sessions_max)
  const liveSessionsMax =
    routing == null && Number.isInteger(previousLive) && previousLive > 0
      ? previousLive
      : effectiveSlotCount(vm, routing || undefined)
  const kind = runtimeKind(record)
  const config = {
    vm_id: vm.id,
    socket_path: nodePaths
      ? `${nodePaths.run}/worker.sock`
      : kind === 'kvm'
        ? '/run/kin-guest/worker.sock'
        : '/run/kin/worker.sock',
    credential_path: nodePaths ? `${nodePaths.claude}/credentials.json` : '/home/kincli/.claude/credentials.json',
    claude_config_dir: nodePaths ? nodePaths.claude : '/home/kincli/.claude',
    claude_executable: slotHost(record).bins?.claude || '/usr/local/bin/claude',
    proxy_url: previous.proxy_url || boundProxyUrl(record.proxy) || '',
    proxy_required: previous.proxy_required === true || record.proxy_required === true,
    internal_token: secret,
    delivery_mode: 'realtime',
    refresh_skew_seconds: 300,
    request_timeout_seconds: 0,
    first_byte_timeout_seconds: 600,
    idle_timeout_seconds: Math.ceil(idleMs / 1000),
    session_idle_ttl_seconds: sessionIdleTtlSeconds,
    live_sessions_max: liveSessionsMax,
    max_request_bytes: requestBytes,
    max_response_bytes: 64 * 1024 * 1024,
    max_event_bytes: 64 * 1024 * 1024,
    runtime_kind: kind,
    test_endpoints: testEndpoints,
    provider: 'native_claude_cli',
    dataplane,
    slots_per_worker: 1,
    cli_version: 'native-claude-cli',
    default_cache_ttl: defaultCacheTtl,
    thinking_display: thinkingDisplay,
    auto_compact_window: autoCompactWindow,
    model_effort: modelEffort,
  }
  if (tz) config.timezone = tz
  if (previous.egress_mode) config.egress_mode = previous.egress_mode
  else if (isLocalEgressProxy(record.proxy)) config.egress_mode = 'transparent'
  if (testEndpoints) {
    const oauthTokenUrl = String(process.env.KIN_OAUTH_TOKEN_URL || '').trim()
    if (oauthTokenUrl) config.oauth_token_url = oauthTokenUrl
  }
  const changed = writeKernelJsonAtomically(configPath, config, vm)
  try {
    fs.chmodSync(configPath, privileged ? 0o600 : 0o640)
  } catch {}
  if (changed && publish) host.queueSyncRun(record, path.join(projectRoot, 'vms', vm.id))
  return {
    runDir,
    socketPath,
    configPath,
    credentialPath,
    tokenPath,
    provider: config.provider,
    changed,
    sessionPolicyChanged: false,
  }
}

const routingPersonaMtime = new Map()

/** Project the web/routing persona switch onto every Claude kernel.json. Codex slots are left alone. */
export function syncClaudeKernelConfigs(projectRoot, routing, onSessionPolicyChanged) {
  if (!projectRoot) return { updated: 0, skipped: 0 }
  let updated = 0
  let skipped = 0
  for (const { id } of listVms(projectRoot)) {
    const vm = getVm(projectRoot, id)
    if (!vm || isCodexVm(vm)) {
      skipped += 1
      continue
    }
    try {
      const written = writeKernelConfig(projectRoot, vm, { routing })
      if (written?.changed) updated += 1
      if (written?.sessionPolicyChanged) onSessionPolicyChanged?.(vm)
    } catch (error) {
      skipped += 1
      console.error(
        JSON.stringify({
          event: 'kernel_persona_sync_failed',
          vm_id: id,
          error: String(error?.message || error),
        }),
      )
    }
  }
  return { updated, skipped }
}

/**
 * routing.json is the web-managed authority. When its mtime moves (panel PUT or an
 * external edit), rewrite Claude kernel.json so the kernel hot-reload sees the new preset.
 * Unchanged bytes are not rewritten, so a repeat read does not bump mtime.
 */
export function syncClaudeKernelConfigsFromFile(projectRoot, routingFile) {
  if (!projectRoot || !routingFile) return { updated: 0, skipped: true }
  let mtimeMs
  try {
    mtimeMs = fs.statSync(routingFile).mtimeMs
  } catch {
    return { updated: 0, skipped: true }
  }
  if (routingPersonaMtime.get(routingFile) === mtimeMs) return { updated: 0, skipped: true }
  let routing
  try {
    routing = JSON.parse(fs.readFileSync(routingFile, 'utf8'))
  } catch {
    return { updated: 0, skipped: true }
  }
  const result = syncClaudeKernelConfigs(projectRoot, routing)
  routingPersonaMtime.set(routingFile, mtimeMs)
  return result
}
