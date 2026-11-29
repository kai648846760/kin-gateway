/**
 * Real VM runtime: one Docker container per kin VM.
 * Mixed guest OS: Ubuntu 24.04 / Debian 12 / Arch / Fedora 41.
 * The slot joins the bound SOCKS5's transparent network; the worker
 * dials origin directly. Missing bound proxy refuses start.
 */
import { workerSessionPolicy } from './worker-policy.mjs'
import { resolveClaudeBin } from './claude-cli.mjs'
import { AGENT_CLIS, managedAgentBin } from './agent-cli.mjs'
import { execFile, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { slotHost } from './slot-host.mjs'
import { maxRequestBytes, readRoutingConfigFile, streamIdleTimeoutMs } from '../core/config.mjs'
import { US_TIMEZONES, validTimezone } from '../core/timezone.mjs'
import { runtimeKind, isKvmRuntime, RUNTIME_KVM } from './runtime-kind.mjs'
import { isCodexVm, usesHostCodexKernel } from './vm-kind.mjs'
import { workerPaths as transportWorkerPaths } from '../transport/go-worker-client.mjs'
import { ensureSlotClaudeOwnership, chownSlotRuntimeFile, replaceSlotOwnedFile } from '../oauth/oauth-credentials.mjs'
import { ensureGuestMachineIdFile } from '../identity/workstation-fingerprint.mjs'
import { ensureSlotComputer, rememberComputer } from '../identity/slot-computer.mjs'
import { coerceRfc4122Uuid } from '../identity/rfc4122-uuid.mjs'
import {
  boundProxyUrl,
  ensureProxyEgress,
  ensureSharedEgressForVm,
  isLocalEgressProxy,
  releaseSharedIp,
  slotNetworkArgs,
  slotNetworkForVm,
} from './egress.mjs'
import { isSharedModeVm, sharedNodeIdForVm } from './shared-egress.mjs'
import { socksProxyEndpoint } from './socks-address.mjs'
import { assertProxyAllowed } from './proxy-policy.mjs'
import { toHostPath } from './host-path.mjs'
import { fileURLToPath } from 'node:url'
import {
  OS_CATALOG,
  OS_ORDER,
  imageForKernel,
  buildDirForKernel,
  kvmImageForKernel,
  KVM_BUILD_DIR,
  isLocalImage,
} from './os-catalog.mjs'
import { slotMemory, slotDockerCpus, memoryMiB } from './machine-spec.mjs'
import { slotCreationLimits } from './slot-capacity.mjs'
import { ensureKvmMachineRecord, kvmContainerEnvIncomplete, kvmMachineFields } from './kvm-machine.mjs'
import { probeLocalKvm } from './kvm-host.mjs'
import { slotExecArgv } from './slot-exec.mjs'
import { isDockerInspectNotFound } from './docker-container.mjs'
import { kernelCpuCommand, usesKernelCpuLimit } from './kernel-cpu.mjs'
import { EGRESS_NETWORK_PREFIX, slotLabel, slotContainerName } from './slot-names.mjs'

export const RUNTIME = 'docker'
const WORKER_BIN = process.env.KIN_WORKER_BIN || '/opt/kin-gateway/bin/kin-worker'

/** 槽位挂进去的 claude：面板更新过就是 data/cli 里那份，否则镜像自带的；文件不在返回 null。 */
function slotClaudeBin(projectRoot) {
  const bin = resolveClaudeBin(projectRoot)
  return fs.existsSync(bin) ? bin : null
}
const GID = String(process.env.KIN_VM_GID || 987)
const UID_BASE = Number(process.env.KIN_VM_UID_BASE || 10000)
const KVM_MEMORY_OVERHEAD_MIB = 512
const NET = process.env.KIN_VM_NETWORK || 'bridge'
const PUBLIC_IP = process.env.PUBLIC_HOST || '166.88.96.199'
const MODULE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
function apparmorUserNamespaceRestricted() {
  try {
    return fs.readFileSync('/proc/sys/kernel/apparmor_restrict_unprivileged_userns', 'utf8').trim() === '1'
  } catch {
    return false
  }
}

function hostAppArmorEnabled() {
  try {
    return fs.readFileSync('/sys/module/apparmor/parameters/enabled', 'utf8').trim() === 'Y'
  } catch {
    return false
  }
}

// Root in the runner must write into the slot-uid 0700 dirs and drop qemu to the slot uid.
export const KVM_CAPS = ['SETUID', 'SETGID', 'SETPCAP', 'CHOWN', 'FOWNER', 'DAC_OVERRIDE']

function kvmContainerMemory(mem) {
  return `${memoryMiB(mem) + KVM_MEMORY_OVERHEAD_MIB}m`
}

export { OS_REGISTRY, OS_CATALOG, OS_ORDER, imageForKernel } from './os-catalog.mjs'
export { normalizeTimezone, normalizeTimezone as normalizeUsTimezone, US_TIMEZONES } from '../core/timezone.mjs'
export const STANDARD_LOCALE = 'en_US.UTF-8'

export function kernelForIndex(i) {
  return OS_ORDER[(Number(i) - 1) % OS_ORDER.length]
}

export function timezoneForIndex(i) {
  return US_TIMEZONES[(Number(i) - 1) % US_TIMEZONES.length]
}

/**
 * Runner tags are mutable: re-pull before creating a container so runner fixes reach
 * hosts that cached an older tag. Unreachable registry falls back to the local image,
 * then to the in-repo Dockerfile.
 */
export async function ensureSlotImage(kernel, { run = shAsync, projectRoot, runtime } = {}) {
  const kvm = runtime === 'kvm' || runtime === RUNTIME_KVM
  const image = kvm ? kvmImageForKernel(kernel) : imageForKernel(kernel)
  if (!isLocalImage(image) && (await run(['docker', 'pull', image], { timeout: 300_000 })).ok)
    return { ok: true, action: 'pulled', image }
  if ((await run(['docker', 'image', 'inspect', image], { timeout: 10_000 })).ok)
    return { ok: true, action: 'present', image }
  if (kvm) {
    const dir = path.join(projectRoot || MODULE_ROOT, KVM_BUILD_DIR)
    if (!fs.existsSync(path.join(dir, 'Dockerfile'))) {
      return { ok: false, error: `guest image ${image} not available and no build context at ${dir}` }
    }
    const cloud = (OS_CATALOG[kernel] || OS_CATALOG['ubuntu-24.04']).kvm?.cloud_image || ''
    const built = await run(['docker', 'build', '-t', image, '--build-arg', `CLOUD_IMAGE_URL=${cloud}`, dir], {
      timeout: 900_000,
    })
    if (!built.ok) return { ok: false, error: built.stderr || `docker build ${image} failed` }
    return { ok: true, action: 'built', image }
  }
  const dir = path.join(projectRoot || MODULE_ROOT, 'docker', 'kin-os', buildDirForKernel(kernel))
  if (!fs.existsSync(path.join(dir, 'Dockerfile'))) {
    return { ok: false, error: `guest image ${image} not available and no build context at ${dir}` }
  }
  const built = await run(['docker', 'build', '-t', image, dir], { timeout: 900_000 })
  if (!built.ok) return { ok: false, error: built.stderr || `docker build ${image} failed` }
  return { ok: true, action: 'built', image }
}

export function parseVmIndex(value) {
  const s = String(value || '')
  const m = s.match(/^vm-(\d+)$/i) || s.match(/^0*(\d+)$/)
  return m ? Number(m[1]) : null
}

export function padVm(n) {
  return String(n).padStart(2, '0')
}

export function nextNumericIndex(vms) {
  const used = new Set()
  for (const v of vms || []) {
    const n = parseVmIndex(v?.name) ?? parseVmIndex(v?.id)
    if (n) used.add(n)
  }
  let n = 1
  while (used.has(n)) n++
  return n
}

function shAsync(argv, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      argv[0],
      argv.slice(1),
      {
        encoding: 'utf8',
        timeout: opts.timeout ?? 90_000,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || error?.message || '').trim(),
          ...(error ? { code: error.code } : {}),
        })
      },
    )
  })
}

function sh(argv, opts = {}) {
  try {
    const out = execFileSync(argv[0], argv.slice(1), {
      encoding: 'utf8',
      timeout: opts.timeout ?? 90_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { ok: true, stdout: out.trim(), stderr: '' }
  } catch (e) {
    return {
      ok: false,
      stdout: String(e.stdout || '').trim(),
      stderr: String(e.stderr || e.message || '').trim(),
      code: e.status,
    }
  }
}

export function containerName(vmId) {
  return slotContainerName(vmId)
}

/** Remove a stopped slot container so the next boot is created under a new id. */
export function discardSlotContainer(vmId, { run = sh } = {}) {
  const name = containerName(vmId)
  const outcome = inspectContainerOutcome(name, { run })
  if (outcome.status !== 'found') return { ok: true, removed: false }
  if (outcome.container.running || outcome.container.restarting) {
    return { ok: false, code: 'vm_running', error: '容器仍在运行，不能改编号' }
  }
  const removed = run(['docker', 'rm', name])
  if (!removed.ok && !isDockerInspectNotFound(removed)) {
    return { ok: false, code: 'container_remove_failed', error: removed.stderr || '移除旧容器失败' }
  }
  return { ok: true, removed: true }
}

export function officialCcUidGid(vmId) {
  const n = parseVmIndex(vmId) || 1
  return { uid: UID_BASE + n, gid: Number(process.env.KIN_VM_GID || GID) }
}

export function displayName(vmId) {
  return String(vmId || '').replace(/^vm-/, '')
}

function parseInspectStdout(name, stdout) {
  const [
    running,
    pid,
    networkMode,
    startedAt,
    image,
    hostname,
    runtime,
    role,
    restarting,
    restartPolicy,
    securityOpts,
    init,
  ] = stdout.split('|')
  // Docker reports Running=true during a restart-policy backoff; nothing can be exec'd there.
  const crashLooping = restarting === 'true'
  return {
    name,
    running: running === 'true' && !crashLooping,
    restarting: crashLooping,
    pid: Number(pid) || 0,
    ip: networkMode === 'host' ? PUBLIC_IP : null,
    networkMode: networkMode || null,
    startedAt: startedAt || null,
    image: image || null,
    hostname: hostname || null,
    runtime: String(runtime || '').trim() || null,
    role: String(role || '').trim() || null,
    restartPolicy: restartPolicy || null,
    securityOpts: securityOpts ? JSON.parse(securityOpts) : [],
    init: init === 'true',
  }
}

const INSPECT_FORMAT =
  `{{.State.Running}}|{{.State.Pid}}|{{.HostConfig.NetworkMode}}|{{.State.StartedAt}}|{{.Config.Image}}|{{.Config.Hostname}}|{{index .Config.Labels "${slotLabel('vm.runtime')}"}}|{{index .Config.Labels "${slotLabel('vm.role')}"}}|{{.State.Restarting}}|{{.HostConfig.RestartPolicy.Name}}|{{json .HostConfig.SecurityOpt}}|{{.HostConfig.Init}}`

/**
 * @returns {{ status: 'found', container: object } | { status: 'missing' } | { status: 'error', error: string, code?: number }}
 */
export function inspectContainerOutcome(name, { run = sh } = {}) {
  const r = run(['docker', 'inspect', '--format', INSPECT_FORMAT, name])
  if (r.ok) return { status: 'found', container: parseInspectStdout(name, r.stdout) }
  if (isDockerInspectNotFound(r)) return { status: 'missing' }
  return {
    status: 'error',
    error: (r.stderr || r.stdout || 'docker inspect failed').trim(),
    code: r.code,
  }
}

export function inspectContainer(name, opts) {
  const outcome = inspectContainerOutcome(name, opts)
  return outcome.status === 'found' ? outcome.container : null
}

/** Every slot uses the open worker and is kept alive by the container policy. */
export function slotRestartPolicy(vm, routing) {
  return !isLocalEgressProxy(vm?.proxy) ? 'no' : 'unless-stopped'
}

function updateSlotRestartPolicy(existing, policy, run) {
  if (!existing || existing.restartPolicy === policy) return { ok: true, changed: false }
  const result = run(['docker', 'update', '--restart', policy, existing.name])
  return { ...result, changed: result.ok === true }
}

/** A stopped installation must not be revived by Docker policy before a manual start. */
export function suspendVmRuntimeRestart(vm, { run = sh } = {}) {
  const outcome = inspectContainerOutcome(containerName(vm.id), { run })
  if (outcome.status === 'error') return { ok: false, code: 'kernel_restart_policy_failed', error: outcome.error }
  if (outcome.status === 'missing' || outcome.container.restartPolicy === 'no') return { ok: true }
  const result = run(['docker', 'update', '--restart', 'no', outcome.container.name])
  return { ok: result.ok === true, code: result.ok ? undefined : 'kernel_restart_policy_failed', error: result.stderr }
}

/** Docker cannot change seccomp or AppArmor on restart. */
export function nativeSlotSandboxNeedsRecreate(existing, vm, routing = {}, options = {}) {
  return false
}

/** Migrate existing local slots in place, including paused ones; never start or recreate them. */
export function syncLocalSlotRestartPolicies(vms, { routing, run = sh } = {}) {
  const changed = []
  for (const vm of vms) {
    if (!vm?.id || vm.node_id || slotRestartPolicy(vm, routing) !== 'no') continue
    const inspected = inspectContainerOutcome(containerName(vm.id), { run })
    if (inspected.status === 'missing') continue
    if (inspected.status === 'error') throw new Error(`slot restart policy ${vm.id}: ${inspected.error}`)
    const result = updateSlotRestartPolicy(inspected.container, 'no', run)
    if (!result.ok) throw new Error(`slot restart policy ${vm.id}: ${result.stderr || 'docker update failed'}`)
    if (result.changed) changed.push(vm.id)
  }
  return changed
}

/** Label on GPT slot containers: their PID 1 idles; the Codex kernel runs on the host. */
export const CODEX_SLOT_ROLE = 'codex'

/**
 * PID 1 of a docker slot. Claude slots run the open-source kin-worker driver. A GPT slot's Codex
 * kernel runs on the host (codex-kernel-supervisor), so its container only
 * holds identity, network and the ops shell: running kin-kernel there boots a
 * Claude local_cli with no Claude credential, which times out and exits every
 * few minutes under `--restart unless-stopped`.
 */
export function slotContainerCommand(vm) {
  // GPT slots on the Codex CLI (the default driver) run kin-worker like Claude slots.
  if (usesHostCodexKernel(vm)) return ['sleep', 'infinity']
  return ['/usr/local/bin/kin-worker', 'serve', '--config', '/run/kin/worker.json']
}

/** A GPT slot container created before CODEX_SLOT_ROLE still runs kin-kernel as PID 1. */
function codexContainerStale(existing, vm) {
  if (!existing || !isCodexVm(vm)) return false
  // The container's PID 1 must match the driver: idle for the host kernel, kin-worker for the CLI.
  return usesHostCodexKernel(vm) ? existing.role !== CODEX_SLOT_ROLE : existing.role === CODEX_SLOT_ROLE
}

export function containerHasKernelMount(name) {
  const r = sh(['docker', 'inspect', '--format', '{{range .Mounts}}{{println .Destination}}{{end}}', name])
  if (!r.ok) return false
  const dests = r.stdout.split(/\s+/)
  return dests.includes('/usr/local/bin/kin-worker') || dests.includes('/usr/local/bin')
}

function vmWantsOuterSocks(vm) {
  if (isLocalEgressProxy(vm?.proxy)) return false
  return !!(vm?.proxy_cli_enabled && vm?.proxy && (vm.proxy.host || vm.proxy.url))
}

export function socksUidFor(vm) {
  const n = parseVmIndex(vm?.id) || parseVmIndex(vm?.name) || 1
  return String(UID_BASE + n)
}

export function ensureOuterSocks(vm) {
  if (isLocalEgressProxy(vm?.proxy)) {
    return { ok: true, uid: socksUidFor(vm), transport: 'direct', direct: true }
  }
  if (vm?.proxy_required === false && !vmWantsOuterSocks(vm)) {
    return { ok: true, uid: socksUidFor(vm), transport: 'go-explicit-socks5', proxy_optional: true }
  }
  if (!vmWantsOuterSocks(vm)) return { ok: false, error: 'slot SOCKS5 proxy is required' }
  return { ok: true, uid: socksUidFor(vm), transport: 'go-explicit-socks5' }
}

function runtimeUser(vm) {
  return `${socksUidFor(vm)}:${GID}`
}

function runtimeUidNum(vm) {
  return Number(runtimeUser(vm).split(':')[0])
}

/**
 * The runner is root, so files it creates in run/ and home/ are root-owned; the guest's
 * kincli needs them as the slot uid. Same ownership contract as docker slots (root panel).
 */
export function kvmBindChownArgv(name, vm) {
  return ['docker', 'exec', name, 'chown', '-R', `${runtimeUidNum(vm)}:${GID}`, '/slot/run', '/slot/home']
}

function chownKvmBindMounts(name, vm) {
  const r = sh(kvmBindChownArgv(name, vm), { timeout: 15_000 })
  if (!r.ok) throw new Error(`kvm bind chown: ${(r.stderr || r.stdout || '').trim() || 'failed'}`)
}

function applyKvmBindChown(name, vm) {
  if (!isKvmRuntime(vm)) return null
  try {
    chownKvmBindMounts(name, vm)
    return null
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
}

export function runtimePatch(vm, info, extra = {}) {
  const kernel = vm.kernel || 'ubuntu-24.04'
  const meta = OS_CATALOG[kernel] || OS_CATALOG['ubuntu-24.04']
  const { routing, memory, ...rest } = extra
  vm.runtime = {
    type: runtimeKind(vm) === 'kvm' ? 'kvm' : RUNTIME,
    container: info?.name || containerName(vm.id),
    pid: info?.pid || null,
    stopped: info?.running !== true,
    ip: info?.ip || PUBLIC_IP,
    network: NET,
    network_mode: info?.networkMode || NET,
    started_at: info?.startedAt || rest.started_at || null,
    image: info?.image || (runtimeKind(vm) === 'kvm' ? meta.kvm?.image : meta.image),
    hostname: info?.hostname || displayName(vm.id),
    os: meta.pretty,
    memory: memory || slotMemory(vm, routing),
    user: runtimeUser(vm),
    worker: rest.worker || vm.runtime?.worker || 'open',
    worker_socket: rest.worker_socket || vm.runtime?.worker_socket || null,
    worker_run_dir: rest.worker_run_dir || vm.runtime?.worker_run_dir || null,
    worker_token_file: rest.worker_token_file || vm.runtime?.worker_token_file || null,
    kernel_socket: rest.kernel_socket || vm.runtime?.kernel_socket || null,
    egress: rest.egress || (isLocalEgressProxy(vm.proxy) ? 'local' : 'explicit-socks5'),
    // Carried across refreshes like the worker paths above: this object is
    // rebuilt from scratch each time, and these two decide which network the
    // slot is attached to and at which address. Losing them would leave a VM
    // sitting on the shared bridge while the control plane looked for a per-VM
    // one that was never created for it.
    egress_mode: rest.egress_mode || vm.runtime?.egress_mode || null,
    shared_ip: rest.shared_ip || vm.runtime?.shared_ip || null,
    ...rest,
    ...(rest.kernel_socket ? { kernel_socket: rest.kernel_socket } : {}),
  }
  return vm
}

function workerPaths(projectRoot, vmId, vm = { id: vmId }) {
  const slotRoot = path.join(projectRoot, 'vms', vmId)
  const runDir = transportWorkerPaths({
    vm,
    homeDir: path.join(slotRoot, 'cli-home'),
    runRoot: String(process.env.KIN_SLOT_RUN_ROOT || '').trim(),
  }).runDir
  return {
    slotRoot,
    runDir,
    socket: path.join(runDir, 'worker.sock'),
    // The open driver is the single inference and control endpoint.
    kernelSocket: path.join(runDir, 'worker.sock'),
    token: path.join(runDir, 'internal.token'),
    config: path.join(runDir, 'worker.json'),
  }
}

function workerRuntimeExtra(worker) {
  return {
    worker_socket: worker.socket,
    worker_run_dir: worker.runDir,
    worker_token_file: worker.token,
    kernel_socket: worker.kernelSocket,
  }
}

function workerProxyUrl(vm) {
  if (!vmWantsOuterSocks(vm)) return null
  return boundProxyUrl(vm.proxy) || null
}

/** host:port only — never include userinfo. */
export function proxyEndpointFromUrl(raw) {
  return socksProxyEndpoint({ url: raw })
}

export function proxyEndpointFromVm(vm) {
  return socksProxyEndpoint(vm?.proxy)
}

export function readWorkerProxyEndpoint(projectRoot, vmId) {
  try {
    const file = workerPaths(projectRoot, vmId).config
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    return proxyEndpointFromUrl(doc.proxy_url) || null
  } catch {
    return undefined
  }
}

export function readWorkerEgressMode(projectRoot, vmId) {
  try {
    const file = workerPaths(projectRoot, vmId).config
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    return String(doc.egress_mode || '').trim()
  } catch {
    return ''
  }
}

/** Worker still dials a different SOCKS5 than vm.json — hop would refresh through the old exit. */
export function isSlotProxyDesynced(vm, projectRoot) {
  if (readWorkerEgressMode(projectRoot, vm?.id) === 'transparent') return false
  const want = proxyEndpointFromVm(vm)
  if (!want) return false
  const have = readWorkerProxyEndpoint(projectRoot, vm?.id)
  if (have === undefined) return false
  if (!have) return true
  return want !== have
}

/** Publish native kernel telemetry routing. kin-seed remains the sole policy authority. */
export function syncNativeTelemetry(vm, projectRoot, routing = null, { publish = true } = {}) {
  if (!vm?.id || !projectRoot) return { wrote: false, supported: false, enabled: false }
  const supported = false
  const enabled = false
  return { wrote: false, supported, enabled, error: 'telemetry_removed' }
}

/** Running container is still attached to a different kin-eg-* than vm.proxy.id. */
export function slotContainerNetworkMismatch(existing, vm) {
  const want = slotNetworkForVm(vm)
  if (!want) return false
  return (existing?.networkMode || '') !== want
}

/** Reload must recreate (not restart) when the kernel is dead, the container crash-loops, egress network moved, or a GPT slot still runs kin-kernel. */
export function slotWorkerNeedsRecreate(existing, vm, paths) {
  if (!existing) return false
  if (existing.restarting) return true
  if (codexContainerStale(existing, vm)) return true
  if (!slotKernelAlive(existing, paths, vm)) return true
  return slotContainerNetworkMismatch(existing, vm)
}

/**
 * Rewrite worker.json from the current vm proxy and bounce the process.
 * Recreate when the worker is dead, NetworkMode != slotNetworkForVm(vm),
 * or the container's runtime sandbox has changed.
 * Otherwise never docker rm — killing a live worker mid-refresh can invalidate the grant.
 * KVM without a relay sock is still live and must not be recreated for that reason.
 * KVM restarts the guest kin-kernel unit; docker restart would reboot the VM.
 */
export async function reloadSlotWorker(vm, projectRoot, { routing } = {}) {
  const resolvedRouting = resolveSlotRouting(projectRoot, routing)
  return reloadSlotWorkerAdmitted(vm, projectRoot, { routing: resolvedRouting })
}

async function reloadSlotWorkerAdmitted(vm, projectRoot, { routing }) {
  if (!vm?.id) return { ok: false, error: 'vm required' }
  // Outside the cached-config fallback: invalid quotas must never reach restart.
  if (!isKvmRuntime(vm)) slotDockerCpus(vm)
  const paths = workerPaths(projectRoot, vm.id, vm)
  const name = containerName(vm.id)
  let worker
  try {
    if (!isLocalEgressProxy(vm.proxy) && vm.proxy_required !== false && !workerProxyUrl(vm))
      throw new Error('slot SOCKS5 proxy is required')
    worker = writeWorkerFiles(vm, projectRoot, { routing })
  } catch (error) {
    if (!fs.existsSync(paths.config) || !fs.existsSync(paths.token)) {
      return { ok: false, error: String(error.message || error) }
    }
    worker = paths
  }
  const existing = inspectContainer(name)
  if (!existing) return startVmRuntimeAdmitted(vm, projectRoot, { recreate: false, routing })
  // Before the KVM branch so a runner on the wrong kin-eg-* is recreated too.
  if (slotWorkerNeedsRecreate(existing, vm, paths) || nativeSlotSandboxNeedsRecreate(existing, vm, routing)) {
    return startVmRuntimeAdmitted(vm, projectRoot, { recreate: true, routing })
  }
  const restartPolicy = updateSlotRestartPolicy(existing, slotRestartPolicy(vm, routing), sh)
  if (!restartPolicy.ok) return { ok: false, error: restartPolicy.stderr || 'slot restart policy update failed' }
  if (isKvmRuntime(vm)) {
    if (!existing.running) {
      restageGuestBin(projectRoot)
      const r = sh(['docker', 'start', name], { timeout: 60_000 })
      if (!r.ok) return { ok: false, error: r.stderr || 'docker start failed' }
      const chownErr = applyKvmBindChown(name, vm)
      if (chownErr) return chownErr
      runtimePatch(vm, inspectContainer(name), {
        ...workerRuntimeExtra(worker),
        memory: slotMemory(vm, routing),
        routing,
      })
      return { ok: true, action: 'started', runtime: vm.runtime }
    }
    const chownErr = applyKvmBindChown(name, vm)
    if (chownErr) return chownErr
    const r = sh(
      [
        'docker',
        ...slotExecArgv(
          { ...vm, runtime: { ...vm.runtime, container: name } },
          ['systemctl', 'restart', 'kin-kernel.service'],
          { user: '0', interactive: true },
        ),
      ],
      { timeout: 60_000 },
    )
    if (!r.ok) return { ok: false, error: r.stderr || 'guest kernel restart failed' }
    runtimePatch(vm, inspectContainer(name), {
      ...workerRuntimeExtra(worker),
      memory: slotMemory(vm, routing),
      routing,
    })
    return { ok: true, action: 'reloaded', runtime: vm.runtime }
  }
  const cmd = existing.running ? ['docker', 'restart', name] : ['docker', 'start', name]
  restageGuestBin(projectRoot)
  const r = sh(cmd, { timeout: 60_000 })
  if (!r.ok) return { ok: false, error: r.stderr || `${cmd.join(' ')} failed` }
  runtimePatch(vm, inspectContainer(name), { ...workerRuntimeExtra(worker), memory: slotMemory(vm, routing), routing })
  return { ok: true, action: existing.running ? 'reloaded' : 'started', runtime: vm.runtime }
}

/**
 * A running docker slot is live when its PID1 open driver has bound worker.sock.
 * KVM's relay socket appears only after guest boot (minutes under TCG); a
 * running runner is enough — missing sock must not docker rm the VM.
 */
export function slotKernelAlive(existing, paths, vm) {
  if (isKvmRuntime(vm) || existing?.runtime === 'kvm') return true
  if (usesHostCodexKernel(vm) && existing?.role === CODEX_SLOT_ROLE) return true
  return fs.existsSync(paths.socket)
}

function readProjectRouting(projectRoot) {
  try {
    return readRoutingConfigFile(projectRoot)
  } catch {
    return null
  }
}

export function resolveSlotRouting(projectRoot, routing) {
  if (routing != null) return routing
  return readProjectRouting(projectRoot) || {}
}

export function writeWorkerFiles(vm, projectRoot, { transparent, routing } = {}) {
  assertProxyAllowed(vm.proxy)
  const paths = workerPaths(projectRoot, vm.id, vm)
  const uid = runtimeUidNum(vm)
  const gid = Number(GID)
  const root = typeof process.getuid === 'function' && process.getuid() === 0
  const dirMode = root ? 0o700 : 0o2770
  const fileMode = root ? 0o600 : 0o640
  fs.mkdirSync(paths.runDir, { recursive: true, mode: dirMode })
  fs.chmodSync(paths.runDir, dirMode)
  try {
    fs.chownSync(paths.runDir, root ? uid : -1, root ? gid : process.getgid())
  } catch {}
  const shareRuntimeFile = (file) => {
    try {
      fs.chmodSync(file, fileMode)
    } catch {}
  }
  let token = ''
  try {
    token = fs.readFileSync(paths.token, 'utf8').trim()
  } catch {}
  if (!token) token = crypto.randomBytes(32).toString('hex')
  replaceSlotOwnedFile(paths.token, token + '\n', vm)
  shareRuntimeFile(paths.token)
  const wantNet = String(slotNetworkForVm(vm) || '')
  const liveNet = String(inspectContainer(containerName(vm.id))?.networkMode || '')
  const onEgress =
    transparent === true || (transparent !== false && (wantNet.startsWith(EGRESS_NETWORK_PREFIX) || liveNet.startsWith(EGRESS_NETWORK_PREFIX)))
  const local = isLocalEgressProxy(vm.proxy)
  const proxyUrl = onEgress || local ? '' : workerProxyUrl(vm) || ''
  if (!onEgress && !local && vm.proxy_required !== false && !proxyUrl) throw new Error('slot SOCKS5 proxy is required')
  const testEndpoints = process.env.KIN_WORKER_TEST_ENDPOINTS === '1'
  const resolvedRouting = resolveSlotRouting(projectRoot, routing)
  const nodePaths = slotHost(vm).slotPaths?.(vm) || null
  const workerConfig = {
    vm_id: vm.id,
    // KVM keeps the driver socket in the guest-owned runtime directory; the
    // runner relays it to the host's `<slot>/run/worker.sock`. Docker and
    // native slots can bind their socket directly in the shared run mount.
    socket_path: nodePaths
      ? `${nodePaths.run}/worker.sock`
      : runtimeKind(vm) === 'kvm'
        ? '/run/kin-guest/worker.sock'
        : '/run/kin/worker.sock',
    credential_path: nodePaths ? `${nodePaths.claude}/credentials.json` : '/home/kincli/.claude/credentials.json',
    claude_config_dir: nodePaths ? nodePaths.claude : '/home/kincli/.claude',
    claude_executable: slotHost(vm).bins?.claude || '/usr/local/bin/claude',
    proxy_url: proxyUrl,
    proxy_required: onEgress || local ? false : vm.proxy_required !== false,
    internal_token: token,
    delivery_mode: 'realtime',
    refresh_skew_seconds: 300,
    request_timeout_seconds: 0,
    first_byte_timeout_seconds: 600,
    idle_timeout_seconds: Math.ceil(streamIdleTimeoutMs(resolvedRouting) / 1000),
    max_request_bytes: maxRequestBytes(resolvedRouting),
    max_response_bytes: 64 * 1024 * 1024,
    max_event_bytes: 64 * 1024 * 1024,
    test_endpoints: testEndpoints,
    runtime_kind: runtimeKind(vm),
    provider: 'native_claude_cli',
    dataplane: 'open',
    slots_per_worker: 1,
    cli_version: 'native-claude-cli',
    ...workerSessionPolicy(vm, resolvedRouting),
  }
  if (onEgress || local) workerConfig.egress_mode = 'transparent'
  if (testEndpoints) {
    const oauthTokenUrl = String(process.env.KIN_OAUTH_TOKEN_URL || '').trim()
    if (oauthTokenUrl) workerConfig.oauth_token_url = oauthTokenUrl
  }
  const workerBody = JSON.stringify(workerConfig, null, 2) + '\n'
  let workerSame = false
  try {
    workerSame = fs.readFileSync(paths.config, 'utf8') === workerBody
  } catch {}
  if (workerSame) chownSlotRuntimeFile(paths.config, vm)
  else replaceSlotOwnedFile(paths.config, workerBody, vm)
  shareRuntimeFile(paths.config)
  // Slot uid is added via --group-add. These files stay in the control-plane
  // group; chownSlotRuntimeFile would move a successful chown back to KIN_VM_GID.
  try {
    fs.chmodSync(paths.token, 0o600)
  } catch {}
  shareRuntimeFile(paths.config)
  ensureSlotClaudeOwnership(path.join(projectRoot, 'vms', vm.id, 'cli-home'), uid, gid)
  return paths
}

/** Running slots survive Node deploy. Only an explicit recreate or a crash-looping container may docker rm -f. */
export function shouldReplaceSlotContainer({ existing, recreate = false, network, image, runtime } = {}) {
  if (!existing) return false
  if (recreate === true) return true
  if (existing.restarting) return true
  if (existing.running) return false
  const wrongNet = network != null && existing.networkMode && existing.networkMode !== network
  const wrongImg = image != null && existing.image && existing.image !== image
  const haveRuntime = existing.runtime || 'docker'
  const wrongRuntime = runtime != null && haveRuntime !== runtime
  return !!(wrongNet || wrongImg || wrongRuntime)
}

function kvmEnvPairs(vm, { uid, gid, memMb, accel, hostName, machineId, shares, smbios, routing }) {
  const m = kvmMachineFields(vm)
  // Current kin-kvm-entry requires these vars, then uses qemu-smbios.args for -smbios.
  // A missing fingerprint field stays "-", never the OptiPlex default. smc_version and
  // rom_hex have no device property, so they are not environment variables.
  const s = smbios || m.smbios
  const slotName = displayName(vm.id)
  return [
    `KIN_VM_ID=${vm.id}`,
    `KIN_VM_NAME=${slotName}`,
    `KIN_VM_OS=${vm.kernel}`,
    `TZ=${vm.timezone || 'UTC'}`,
    `LANG=${vm.locale || STANDARD_LOCALE}`,
    `KIN_KVM_UID=${uid}`,
    `KIN_KVM_GID=${gid}`,
    `KIN_KVM_MEMORY_MB=${memMb}`,
    `KIN_KVM_VCPUS=${m.vcpus}`,
    `KIN_KVM_DISK_GB=${m.disk_gb}`,
    `KIN_KVM_CPU_MODEL=${m.cpu_model}`,
    `KIN_KVM_MAC=${m.mac}`,
    `KIN_KVM_SMBIOS_MANUFACTURER=${s.manufacturer}`,
    `KIN_KVM_SMBIOS_PRODUCT=${s.product}`,
    `KIN_KVM_SMBIOS_VERSION=${s.version}`,
    `KIN_KVM_SMBIOS_FAMILY=${s.family}`,
    `KIN_KVM_SMBIOS_SERIAL=${s.serial}`,
    `KIN_KVM_SMBIOS_UUID=${coerceRfc4122Uuid(s.uuid)}`,
    `KIN_KVM_DISK_SERIAL=${m.disk_serial}`,
    `KIN_KVM_HOSTNAME=${hostName}`,
    `KIN_KVM_MACHINE_ID=${machineId}`,
    `KIN_KVM_ACCEL=${accel}`,
    `KIN_KVM_SHARES=${shares}`,
    ...(usesKernelCpuLimit(vm, routing) ? ['KIN_KVM_KERNEL_CPU_LIMIT=1'] : []),
  ]
}

/** An existing container keeps the hostname and mounts it was created with. */
export function shouldPublishComputer(existing) {
  return !existing
}

function splitSmbios(body) {
  const parts = []
  let cur = ''
  for (let i = 0; i < body.length; i++) {
    if (body[i] === ',' && body[i + 1] === ',') {
      cur += ','
      i++
      continue
    }
    if (body[i] === ',') {
      parts.push(cur)
      cur = ''
      continue
    }
    cur += body[i]
  }
  parts.push(cur)
  return parts
}

function readFingerprintSmbios(kvmDir) {
  let text
  try {
    text = fs.readFileSync(path.join(kvmDir, 'fingerprint', 'qemu-smbios.args'), 'utf8')
  } catch {
    return null
  }
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  let uuid = ''
  let type1 = ''
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === '-uuid' && lines[i + 1] && !lines[i + 1].startsWith('-')) uuid = lines[++i]
    else if (lines[i] === '-smbios' && lines[i + 1]?.startsWith('type=1,')) type1 = lines[++i]
  }
  if (!type1 && !uuid) return null
  const fields = {}
  for (const part of splitSmbios(type1)) {
    const eq = part.indexOf('=')
    if (eq > 0) fields[part.slice(0, eq)] = part.slice(eq + 1)
  }
  const pick = (key) => {
    const value = String(fields[key] || '').trim()
    return value || '-'
  }
  return {
    manufacturer: pick('manufacturer'),
    product: pick('product'),
    version: pick('version'),
    family: pick('family'),
    serial: pick('serial'),
    uuid: coerceRfc4122Uuid(String(fields.uuid || uuid || '').trim()),
  }
}

/**
 * Host directory bind-mounted into slots: only kin-worker,
 * never the full deploy bin/ (which also holds kin-egress, kin-api-kernel, etc.). It sits under data/: the control
 * container bind-mounts only bin/, data/, share/, vms/ and src/config, so a dir elsewhere would
 * exist only inside it and the host would mount an empty one into the slot. Entries are hard
 * links (copies across mounts): a symlink to the host path dangles inside the slot.
 */
function fileDigest(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

export function slotGuestBinDir(projectRoot) {
  return path.join(projectRoot, 'data', 'run', 'slot-guest-bin')
}

export function oauthAuthBinPath(projectRoot) {
  return String(process.env.KIN_WORKER_BIN || '').trim() || path.join(projectRoot, 'bin', 'kin-worker')
}

export function ensureSlotGuestBinDir(projectRoot, { workerBin, claudeBin, kernelBin, agentBins } = {}) {
  if (!projectRoot) throw new Error('projectRoot required')
  const dir = slotGuestBinDir(projectRoot)
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 })
  const link = (name, binPath) => {
    // The dir is shared by every slot: a slot that does not mount a binary must not remove it.
    if (!binPath) return
    const dest = path.join(dir, name)
    const src = fs.statSync(binPath, { throwIfNoEntry: false })
    if (!src?.isFile()) {
      try {
        fs.unlinkSync(dest)
      } catch {}
      return
    }
    // link(2) does not follow symlinks, and a symlink to a host path dangles inside the slot.
    const target = fs.realpathSync(binPath)
    try {
      const cur = fs.lstatSync(dest)
      if (cur.isFile() && cur.dev === src.dev && cur.ino === src.ino) return
      // bin/ and data/ are separate bind mounts in the control container, so this is usually a copy.
      if (cur.isFile() && cur.size === src.size && fileDigest(dest) === fileDigest(target)) return
    } catch {}
    const tmp = `${dest}.${process.pid}.tmp`
    fs.rmSync(tmp, { force: true })
    try {
      try {
        fs.linkSync(target, tmp)
      } catch {
        // EXDEV across mounts, or EPERM under fs.protected_hardlinks: a copy works for both.
        fs.copyFileSync(target, tmp)
        fs.chmodSync(tmp, src.mode & 0o777)
      }
      // rename swaps the entry inside the mounted dir, so running slots see the new file.
      fs.renameSync(tmp, dest)
    } finally {
      try {
        fs.unlinkSync(tmp)
      } catch {}
    }
  }
  link('kin-worker', workerBin)
  link('claude', claudeBin)
  // Codex / Antigravity CLIs updated from the panel (agent-cli.mjs); null =
  // the image's own in /opt/kin-agents/bin, so a staged copy is removed
  for (const [name, bin] of Object.entries(agentBins || {})) {
    if (bin) link(name, bin)
    else {
      try {
        fs.unlinkSync(path.join(dir, name))
      } catch {}
    }
  }
  // `kernelBin` is accepted for callers from older deployments but is never
  // mounted: closed vendor kernels are not part of the free runtime.
  try {
    fs.unlinkSync(path.join(dir, 'kin-kernel'))
  } catch {}
  return dir
}

/** Re-point an existing staging dir after host binaries were replaced (e.g. on control start). */
export function refreshSlotGuestBinDir(projectRoot) {
  if (!projectRoot) return null
  return ensureSlotGuestBinDir(projectRoot, {
    workerBin: WORKER_BIN,
    claudeBin: resolveClaudeBin(projectRoot),
    agentBins: Object.fromEntries(AGENT_CLIS.map((a) => [a, managedAgentBin(projectRoot, a)])),
  })
}

/**
 * An existing slot container bind-mounts the staging dir as /usr/local/bin.
 * If data/ was moved or emptied, `docker start` would exec a missing
 * kin-worker; restage before every start/restart of an existing container.
 */
function restageGuestBin(projectRoot) {
  try {
    refreshSlotGuestBinDir(projectRoot)
  } catch (err) {
    console.warn('[slot] slot-guest-bin restage failed:', err?.message || err)
  }
}

/**
 * Mount the slot guest bin staging dir so replacing files on the host is visible inside the
 * container without recreate (single-file bind mounts pin the old inode).
 */
export function slotGuestBinMountArgs({
  workerBin,
  claudeBin,
  kernelBin,
  oauthAuthBin,
  guestBinDir,
  hostOf = (p) => p,
  projectRoot,
}) {
  const bins = [workerBin].filter(Boolean)
  if (!bins.length) return []
  if (projectRoot) {
    const stage = ensureSlotGuestBinDir(projectRoot, { workerBin, claudeBin, kernelBin })
    return ['-v', `${hostOf(stage)}:${guestBinDir}:ro`]
  }
  const args = []
  if (workerBin) args.push('-v', `${hostOf(workerBin)}:${guestBinDir}/kin-worker:ro`)
  if (claudeBin) args.push('-v', `${hostOf(claudeBin)}:${guestBinDir}/claude:ro`)
  return args
}

/** Read-only persona mounts for a non-KVM kin-os container. */
export function computerDockerArgs({ dir, mac, hostOf = (p) => p }) {
  const etc = path.join(dir, 'system', 'etc')
  return [
    '--mac-address',
    mac,
    '-v',
    `${hostOf(dir)}:/var/lib/kin-persona:ro`,
    '-v',
    `${hostOf(path.join(etc, 'hostname'))}:/etc/hostname:ro`,
    '-v',
    `${hostOf(path.join(etc, 'kin-computer'))}:/etc/kin-computer:ro`,
    '-v',
    `${hostOf(path.join(dir, 'system', 'dmi', 'id'))}:/etc/kin-dmi:ro`,
    '-v',
    `${hostOf(path.join(dir, 'system', 'hardware'))}:/etc/kin-hardware:ro`,
  ]
}

/** Test seam: kvm `docker run` argv (including `docker`). */
export function buildKvmRunArgs({
  vm,
  name,
  image,
  hostName,
  network,
  // Set for a shared-network VM: the helper's route table is keyed on this
  // exact address, so it cannot be left to Docker.
  ip = '',
  memory,
  accel,
  uid,
  gid,
  home,
  runDir,
  kvmDir,
  workerBin,
  kernelBin,
  shares = 'home,run',
  hostOf = (p) => p,
  projectRoot,
  routing = {},
}) {
  const slotName = displayName(vm.id)
  const mem = kvmContainerMemory(memory)
  const memMb = memoryMiB(memory)
  const machineId = String(vm.fingerprint?.guest_machine_id || vm.fingerprint?.machine_id || '').trim()
  const smbios = readFingerprintSmbios(kvmDir)
  const env = kvmEnvPairs(vm, { uid, gid, memMb, accel, hostName, machineId, shares, smbios, routing })
  const capAdd = KVM_CAPS.flatMap((cap) => ['--cap-add', cap])
  const device = accel === 'kvm' ? ['--device', '/dev/kvm'] : []
  return [
    'docker',
    'run',
    '-d',
    '--name',
    name,
    '--hostname',
    hostName,
    '--network',
    network,
    ...(ip ? ['--ip', ip] : []),
    '--restart',
    slotRestartPolicy(vm, routing),
    '--stop-timeout',
    '30',
    '--memory',
    mem,
    '--memory-swap',
    mem,
    '--pids-limit',
    String(slotCreationLimits(vm, routing).pids),
    '--security-opt',
    'no-new-privileges',
    '--cap-drop',
    'ALL',
    ...capAdd,
    ...device,
    '--label',
    `${slotLabel('vm')}=1`,
    '--label',
    `${slotLabel('vm.id')}=${vm.id}`,
    '--label',
    `${slotLabel('vm.name')}=${slotName}`,
    '--label',
    `${slotLabel('vm.os')}=${vm.kernel}`,
    '--label',
    `${slotLabel('vm.runtime')}=kvm`,
    '-v',
    `${hostOf(home)}:/slot/home`,
    '-v',
    `${hostOf(runDir)}:/slot/run`,
    '-v',
    `${hostOf(kvmDir)}:/slot/kvm`,
    ...slotGuestBinMountArgs({
      workerBin,
      claudeBin: slotClaudeBin(projectRoot),
      kernelBin,
      guestBinDir: '/opt/kin-guest/usr/local/bin',
      hostOf,
      projectRoot,
    }),
    ...env.flatMap((pair) => ['-e', pair]),
    ...(process.env.KIN_VM_HOST_GATEWAY === '1' ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
    '--dns',
    '8.8.8.8',
    '--dns-opt',
    'use-vc',
    image,
  ]
}

/** Creation-only resources: restarting an existing container does not change its limits. */
export function dockerSlotResourceArgs(vm, routing) {
  const { memory, pids } = slotCreationLimits(vm, routing)
  const cpus = slotDockerCpus(vm)
  return [
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--pids-limit',
    String(pids),
    ...(cpus > 0 ? ['--cpus', String(cpus)] : []),
  ]
}

export async function startVmRuntime(vm, projectRoot, { recreate = false, routing, accel } = {}) {
  const resolvedRouting = resolveSlotRouting(projectRoot, routing)
  return startVmRuntimeAdmitted(vm, projectRoot, { recreate, routing: resolvedRouting, accel })
}

async function startVmRuntimeAdmitted(
  vm,
  projectRoot,
  { recreate, routing: resolvedRouting, accel },
) {
  const kvm = isKvmRuntime(vm)
  if (!kvm) slotDockerCpus(vm) // reject corrupt persisted quotas before any lifecycle changes
  let accelOpt = accel
  if (kvm && accelOpt !== 'kvm' && accelOpt !== 'tcg') {
    accelOpt = vm.runtime?.accel
    if (accelOpt !== 'kvm' && accelOpt !== 'tcg') {
      const probe = await probeLocalKvm({ routing: resolvedRouting })
      if (!probe.ok) return { ok: false, code: 'kvm_unavailable', error: probe.error || '本机不支持 KVM' }
      accelOpt = probe.accel
    }
  }
  const name = containerName(vm.id)
  const slotName = displayName(vm.id)
  let host = String(vm.fingerprint?.hostname || '').trim() || slotName
  const kernel = vm.kernel && OS_CATALOG[vm.kernel] ? vm.kernel : 'ubuntu-24.04'
  vm.kernel = kernel
  const zone = validTimezone(vm.timezone)
  if (zone) vm.timezone = zone
  vm.locale = vm.locale || STANDARD_LOCALE
  const mem = slotMemory(vm, resolvedRouting)
  const image = kvm ? kvmImageForKernel(kernel) : imageForKernel(kernel)
  const home = path.join(projectRoot, 'vms', vm.id, 'cli-home')
  fs.mkdirSync(home, { recursive: true })
  try {
    ensureSlotClaudeOwnership(home, runtimeUidNum(vm), Number(GID))
  } catch (error) {
    if (!kvm) throw error
  }

  const proxy = ensureOuterSocks(vm)
  if (!proxy.ok) return proxy
  // A shared-mode VM is routed through its node's one helper, and comes back
  // with the address it must be attached at. It is written onto the VM before
  // slotNetworkArgs reads it below, and carried across refreshes by
  // runtimePatch; the caller persists the VM as it already does.
  const eg = isSharedModeVm(vm)
    ? await ensureSharedEgressForVm(projectRoot, vm)
    : await ensureProxyEgress(projectRoot, vm.proxy)
  if (!eg.ok) return eg
  if (eg.ip) vm.runtime = { ...vm.runtime, egress_mode: 'shared', shared_ip: eg.ip }
  if (!eg.network && !eg.name) return { ok: false, error: 'egress network missing; refusing host fallback' }

  let existing = inspectContainer(name)
  if (kvm && existing) {
    ensureKvmMachineRecord(vm, { projectRoot, containerName: name, run: sh, persist: true })
  }
  const restartPolicy = updateSlotRestartPolicy(existing, slotRestartPolicy(vm, resolvedRouting), sh)
  if (!restartPolicy.ok) return { ok: false, error: restartPolicy.stderr || 'slot restart policy update failed' }
  const paths = workerPaths(projectRoot, vm.id, vm)
  let replace =
    recreate ||
    existing?.restarting ||
    (existing?.running && !slotKernelAlive(existing, paths, vm)) ||
    codexContainerStale(existing, vm) ||
    nativeSlotSandboxNeedsRecreate(existing, vm, resolvedRouting)
  // Node restart / 开机 must not bounce a live slot with a healthy worker.
  if (existing?.running && !replace) {
    runtimePatch(vm, existing, {
      worker_socket: paths.socket,
      worker_run_dir: paths.runDir,
      worker_token_file: paths.token,
      kernel_socket: paths.kernelSocket,
      memory: mem,
      routing: resolvedRouting,
      ...(kvm ? { accel: accelOpt || vm.runtime?.accel } : {}),
    })
    return { ok: true, action: 'already-running', runtime: vm.runtime }
  }
  const codex = usesHostCodexKernel(vm)
  const wrapKernel = false
  const kernelBin = null
  const mountKernel = false

  let worker
  try {
    worker = writeWorkerFiles(vm, projectRoot, { transparent: true, routing: resolvedRouting })
  } catch (error) {
    return { ok: false, error: String(error.message || error) }
  }
  try {
    fs.chownSync(home, runtimeUidNum(vm), Number(GID))
  } catch {}

  const replaceContainer =
    shouldReplaceSlotContainer({
      existing,
      recreate: replace,
      network: slotNetworkForVm(vm),
      image,
      runtime: runtimeKind(vm),
    }) ||
    (kvm && existing && kvmContainerEnvIncomplete(name, { run: sh }))
  if (replaceContainer) {
    // Container only. Host bind mounts (cli-home, run, kvm/, machine-id) stay.
    sh(['docker', 'rm', '-f', name])
    existing = null
  }
  if (existing?.running) {
    const chownErr = applyKvmBindChown(name, vm)
    if (chownErr) return chownErr
    runtimePatch(vm, existing, { ...workerRuntimeExtra(worker), memory: mem, routing: resolvedRouting })
    return { ok: true, action: 'already-running', runtime: vm.runtime }
  }
  if (existing) {
    restageGuestBin(projectRoot)
    const r = sh(['docker', 'start', name])
    if (!r.ok) return { ok: false, error: r.stderr || 'docker start failed' }
    const chownErr = applyKvmBindChown(name, vm)
    if (chownErr) return chownErr
    runtimePatch(vm, inspectContainer(name), { ...workerRuntimeExtra(worker), memory: mem, routing: resolvedRouting })
    return { ok: true, action: 'started', runtime: vm.runtime }
  }

  if (!shouldPublishComputer(existing)) {
    return { ok: false, error: 'refusing to publish a new computer onto an existing container' }
  }
  let computer
  try {
    computer = ensureSlotComputer(projectRoot, vm)
    rememberComputer(projectRoot, vm, computer)
  } catch (e) {
    return { ok: false, error: e.message || 'computer identity failed' }
  }
  if (!kvm && !computer?.mac) return { ok: false, error: 'computer MAC missing' }
  host = computer.hostname

  const img = await ensureSlotImage(kernel, { projectRoot, runtime: runtimeKind(vm) })
  if (!img.ok) return img

  try {
    fs.rmSync(worker.socket, { force: true })
  } catch {}
  // Creating a new runner: a leftover relay sock would block socat bind.
  try {
    fs.rmSync(worker.kernelSocket, { force: true })
  } catch {}
  const machineIdFile = ensureGuestMachineIdFile(projectRoot, vm)
  const hostOf = (p) => toHostPath(p, { projectRoot })
  const slotNet = slotNetworkArgs(vm)
  if (!slotNet.ok) return slotNet
  const netName = slotNet.network
  if (netName === 'host' || netName === 'bridge') {
    return { ok: false, error: 'bound SOCKS5 network required; refusing host/bridge fallback' }
  }

  let args
  if (kvm) {
    const kvmDir = path.join(projectRoot, 'vms', vm.id, 'kvm')
    fs.mkdirSync(kvmDir, { recursive: true, mode: 0o700 })
    try {
      fs.chownSync(kvmDir, runtimeUidNum(vm), Number(GID))
    } catch {}
    args = buildKvmRunArgs({
      vm,
      name,
      image,
      hostName: host,
      network: netName,
      ip: slotNet.ip || '',
      memory: mem,
      accel: accelOpt,
      uid: runtimeUidNum(vm),
      gid: Number(GID),
      home,
      runDir: worker.runDir,
      kvmDir,
      workerBin: fs.existsSync(WORKER_BIN) ? WORKER_BIN : null,
      kernelBin: null,
      shares: 'home,run',
      hostOf,
      projectRoot,
      routing: resolvedRouting,
    })
  } else {
    const machineMounts = machineIdFile
      ? [
          '-v',
          `${hostOf(machineIdFile)}:/etc/machine-id:ro`,
          '-v',
          `${hostOf(machineIdFile)}:/var/lib/dbus/machine-id:ro`,
        ]
      : []
    args = [
      'docker',
      'run',
      '-d',
      '--name',
      name,
      '--hostname',
      host,
      ...slotNet.args,
      '--restart',
      slotRestartPolicy(vm, resolvedRouting),
      ...dockerSlotResourceArgs(vm, resolvedRouting),
      '--user',
      runtimeUser(vm),
      ...(typeof process.getuid === 'function' && process.getuid() === 0
        ? []
        : ['--group-add', String(process.getgid())]),
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=32m',
      '--security-opt',
      'no-new-privileges',
      '--cap-drop',
      'ALL',
      '--label',
      `${slotLabel('vm')}=1`,
      '--label',
      `${slotLabel('vm.id')}=${vm.id}`,
      '--label',
      `${slotLabel('vm.name')}=${slotName}`,
      '--label',
      `${slotLabel('vm.os')}=${kernel}`,
      '--label',
      `${slotLabel('vm.runtime')}=docker`,
      ...(codex ? ['--label', `${slotLabel('vm.role')}=${CODEX_SLOT_ROLE}`] : []),
      '-v',
      `${hostOf(home)}:/home/kincli`,
      '-v',
      `${hostOf(worker.runDir)}:/run/kin`,
      ...slotGuestBinMountArgs({
        workerBin: fs.existsSync(WORKER_BIN) ? WORKER_BIN : null,
        claudeBin: slotClaudeBin(projectRoot),
        kernelBin: null,
        guestBinDir: '/usr/local/bin',
        hostOf,
        projectRoot,
      }),
      ...machineMounts,
      ...computerDockerArgs({ dir: computer.dir, mac: computer.mac, hostOf }),
      '-e',
      'HOME=/home/kincli',
      '-e',
      'CLAUDE_CONFIG_DIR=/home/kincli/.claude',
      '-e',
      'CLAUDE_CODE_EXECUTABLE=/usr/local/bin/claude',
      '-e',
      `TZ=${zone || 'UTC'}`,
      '-e',
      `LANG=${vm.locale}`,
      '-e',
      `KIN_VM_ID=${vm.id}`,
      '-e',
      `KIN_VM_NAME=${slotName}`,
      '-e',
      `KIN_VM_OS=${kernel}`,
      ...(process.env.KIN_VM_HOST_GATEWAY === '1' ? ['--add-host', 'host.docker.internal:host-gateway'] : []),
      '--dns',
      '8.8.8.8',
      '--dns-opt',
      'use-vc',
      '-w',
      '/home/kincli',
      image,
      ...slotContainerCommand(vm, { routing: resolvedRouting }),
    ]
  }

  const r = sh(args, { timeout: 90_000 })
  if (!r.ok) return { ok: false, error: r.stderr || r.stdout || 'docker run failed' }
  // The container is on the bridge now, so the network can speak for this
  // address and the claim has done its job. Dropping it is tidiness rather
  // than correctness: a claim left behind keeps an address reserved until it
  // expires, which is the safe direction, and readSharedClaims discards
  // expired entries on read.
  if (slotNet.ip) releaseSharedIp(projectRoot, sharedNodeIdForVm(vm), vm.id)
  const chownErr = applyKvmBindChown(name, vm)
  if (chownErr) return chownErr
  runtimePatch(vm, inspectContainer(name), {
    container_id: r.stdout,
    memory: mem,
    routing: resolvedRouting,
    ...(kvm ? { accel: accelOpt } : {}),
    ...workerRuntimeExtra(worker),
  })
  return { ok: true, action: 'created', runtime: vm.runtime }
}

/** Explicit factory reset / delete only. Never call from Node deploy. */
// For reclaim, the distinction between Docker returning 404 and Docker being unreachable is irreversible.
function confirmVmTeardown(vm, run) {
  const name = containerName(vm.id)
  const inspect = () => run(['docker', 'container', 'inspect', '--format', '{{.Id}}', name], { timeout: 3000 })
  const missing = (r) =>
    !r.ok &&
    r.code === 1 &&
    !r.stdout &&
    [
      `Error: No such container: ${name}`,
      `Error: No such object: ${name}`,
      `Error response from daemon: No such container: ${name}`,
    ].includes(r.stderr?.trim())
  const failure = { ok: false, code: 'vm_teardown_unconfirmed', error: 'Could not confirm Docker container teardown' }
  const before = inspect()
  let action = 'absent'
  if (!missing(before)) {
    if (!before.ok || !/^[a-f0-9]{64}$/.test(before.stdout)) return failure
    const removed = run(['docker', 'rm', '-f', before.stdout], { timeout: 60_000 })
    if (!removed.ok || !missing(inspect())) return failure
    action = 'removed'
  }
  if (vm.runtime) vm.runtime = { ...vm.runtime, pid: null, ip: null, stopped: true, removed: true }
  return { ok: true, action, teardownConfirmed: true, runtime: vm.runtime || null }
}

export function destroyVmRuntime(vm, { requireConfirmation = false, run = sh } = {}) {
  if (!vm?.id) return { ok: false, error: 'vm required' }
  if (requireConfirmation) return confirmVmTeardown(vm, run)
  const name = containerName(vm.id)
  const info = inspectContainer(name)
  if (!info) {
    if (vm.runtime) vm.runtime = { ...vm.runtime, pid: null, ip: null, stopped: true, removed: true }
    return { ok: true, action: 'absent', runtime: vm.runtime || null }
  }
  const r = sh(['docker', 'rm', '-f', name], { timeout: 60_000 })
  if (!r.ok && inspectContainer(name)) {
    return { ok: false, error: r.stderr || 'docker rm failed' }
  }
  if (vm.runtime) vm.runtime = { ...vm.runtime, pid: null, ip: null, stopped: true, removed: true }
  return { ok: true, action: 'removed', runtime: vm.runtime || null }
}

export function stopVmRuntime(vm) {
  const name = containerName(vm.id)
  const outcome = inspectContainerOutcome(name)
  if (outcome.status === 'error') return { ok: false, error: outcome.error }
  if (outcome.status === 'missing') {
    if (vm.runtime) vm.runtime = { ...vm.runtime, pid: null, ip: null, stopped: true }
    return { ok: true, action: 'absent', runtime: vm.runtime || null }
  }
  const info = outcome.container
  // Do not leave a legacy restart policy on a stopped slot that may be reclaimed.
  const restartPolicy = updateSlotRestartPolicy(info, 'no', sh)
  if (!restartPolicy.ok) return { ok: false, error: restartPolicy.stderr || 'slot restart policy update failed' }
  if (!info.running && !info.restarting) {
    runtimePatch(vm, info)
    vm.runtime.stopped = true
    return { ok: true, action: 'already-stopped', runtime: vm.runtime }
  }
  const grace = isKvmRuntime(vm) || info.runtime === 'kvm' ? '30' : '3'
  const r = sh(['docker', 'stop', '-t', grace, name])
  if (!r.ok) return { ok: false, error: r.stderr || 'docker stop failed' }
  runtimePatch(vm, inspectContainer(name))
  vm.runtime.stopped = true
  vm.runtime.pid = null
  return { ok: true, action: 'stopped', runtime: vm.runtime }
}

export function listRuntimeVms() {
  const r = sh([
    'docker',
    'ps',
    '-a',
    '--filter',
    `label=${slotLabel('vm')}=1`,
    '--format',
    `{{.Names}}\t{{.Status}}\t{{.Label "${slotLabel('vm.id')}"}}\t{{.Label "${slotLabel('vm.os')}"}}`,
  ])
  if (!r.ok || !r.stdout) return []
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [name, status, id, os] = line.split('\t')
      return { name, status, id, os }
    })
}
