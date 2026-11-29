/**
 * Host-side slot lifecycle. Docker and KVM share slotHost(vm); guest identity,
 * SOCKS and TLS stay inside the open Messages worker and must not branch here.
 */
import fs from 'node:fs'
import path from 'node:path'
import {
  ensureRustKernel,
} from '../transport/rust-kernel-supervisor.mjs'
import {
  ensureCodexKernel,
  stopCodexKernel,
  stopCodexKernelAndWait,
  writeCodexKernelConfig,
} from '../transport/codex-kernel-supervisor.mjs'
import { runtimeKind, isKvmRuntime } from './runtime-kind.mjs'
import { getVm, listVms, persistVmRuntime } from './vm-registry.mjs'
import { isClaudeVm, slotAgent, usesHostCodexKernel } from './vm-kind.mjs'
import { resolveInferenceEngine } from './slot-engine.mjs'
import {
  containerName,
  inspectContainer,
  startVmRuntime,
  reloadSlotWorker,
  resolveSlotRouting,
} from './vm-runtime.mjs'
import { isLocalEgressProxy } from './egress.mjs'
import { vmNodeId } from '../cluster/placement.mjs'
import { hostProxyUrlForVm, slotHost } from './slot-host.mjs'
import { destroySlotDesktop, followSlotDesktop, stopSlotDesktop } from './slot-desktop.mjs'

export { runtimeKind }

function unsupportedOnHost(action) {
  return { ok: false, code: 'remote_unsupported', error: `集群节点上的槽位不支持：${action}` }
}

export function startSlot(vm, projectRoot, opts = {}) {
  return slotHost(vm).start(vm, projectRoot, opts)
}

/**
 * A node slot's sockets are relay paths that the local vms/<id>/run fallback cannot
 * rebuild, so the record must carry them. Callers that only patch status after
 * start (create, import, recreate) would otherwise leave runtime as {type}.
 */
function persistNodeRuntime(vm, projectRoot, boot) {
  if (vmNodeId(vm) && boot?.runtime) persistVmRuntime(projectRoot, vm.id, boot.runtime)
}

export async function startSlotReady(vm, projectRoot, opts = {}) {
  const routing = resolveSlotRouting(projectRoot, opts.routing)
  return startSlotReadyAdmitted(vm, projectRoot, { ...opts, routing })
}

async function startSlotReadyAdmitted(vm, projectRoot, opts) {
  const codex = usesHostCodexKernel(vm)
  if (codex && !slotHost(vm).supports('codex')) return unsupportedOnHost('codex')
  const boot = await (opts.ops?.startSlot || startSlot)(vm, projectRoot, opts)
  if (!boot?.ok) return boot
  persistNodeRuntime(vm, projectRoot, boot)
  followSlotDesktop(getVm(projectRoot, vm.id) || vm)
  if (codex) {
    const kernel = await ensureSlotInferenceRuntime(vm, projectRoot, opts)
    if (!kernel.ok) return kernel
    return { ok: true, engine: 'codex', docker: boot, kernel }
  }
  return attachInferenceRuntime(boot, vm, projectRoot, opts)
}

export async function stopSlot(vm) {
  if (usesHostCodexKernel(vm)) stopCodexKernel(vm.id)
  if (vm?.desktop?.enabled === true) await quietDesktop(vm, stopSlotDesktop)
  return slotHost(vm).stop(vm)
}

/** Destroy the slot container. Used only by explicit reset / delete. */
export async function destroySlot(vm, opts) {
  // Any slot that ever had a desktop may still own its browser-profile volume.
  if (vm?.desktop) await quietDesktop(vm, destroySlotDesktop)
  return slotHost(vm).destroy(vm, opts)
}

/** The desktop companion is best-effort: its cleanup never blocks a slot stop / destroy. */
async function quietDesktop(vm, fn) {
  try {
    await fn(vm)
  } catch (e) {
    console.warn('[slot-desktop]', vm?.id, e?.message || e)
  }
}

/** Reload guest worker so a new bind-mounted / virtiofs binary is picked up. Recreate only when the bound egress network moved; otherwise never docker rm. */
export async function reloadSlot(vm, projectRoot, opts = {}) {
  return slotHost(vm).reload(vm, projectRoot, opts)
}

export async function reloadSlotReady(vm, projectRoot, opts = {}) {
  const routing = resolveSlotRouting(projectRoot, opts.routing)
  return reloadSlotReadyAdmitted(vm, projectRoot, { ...opts, routing })
}

async function reloadSlotReadyAdmitted(vm, projectRoot, opts) {
  const boot = await (opts.ops?.reloadSlot || reloadSlot)(vm, projectRoot, opts)
  if (!boot?.ok) return boot
  persistVmRuntime(projectRoot, vm.id, boot.runtime)
  followSlotDesktop(getVm(projectRoot, vm.id) || vm)
  if (usesHostCodexKernel(vm)) {
    // The GPT container holds identity/egress; the actual inference process is
    // in the control plane. Reusing its health would keep the old proxy/client.
    const stop = opts.ops?.stopCodexKernelAndWait || stopCodexKernelAndWait
    const stopped = await stop(slotExec(projectRoot, vm))
    if (!stopped.ok) {
      return {
        ok: false,
        code: 'codex_kernel_reload_failed',
        error: `Codex kernel reload failed (${stopped.reason || 'stop_failed'})`,
      }
    }
  }
  const attached = await attachInferenceRuntime(boot, vm, projectRoot, opts)
  if (usesHostCodexKernel(vm) && attached.rust?.ok === false) {
    return { ...attached, ok: false, code: attached.rust.code, error: attached.rust.error }
  }
  return attached
}

/**
 * After Docker start/reload: if this slot resolves to the open worker and
 * eager_start is on, launch the worker inside the container.
 */
function slotHasCredential(vm, projectRoot) {
  if (vm?.has_token || vm?.claude?.has_access) return true
  if (!projectRoot || !vm?.id) return false
  const cred = path.join(projectRoot, 'vms', vm.id, 'cli-home', '.claude', 'credentials.json')
  try {
    return fs.statSync(cred).size > 8
  } catch {
    return false
  }
}

export async function ensureSlotInferenceRuntime(vm, projectRoot, opts = {}) {
  const routing = resolveSlotRouting(projectRoot, opts.routing)
  return ensureSlotInferenceRuntimeAdmitted(vm, projectRoot, { ...opts, routing })
}

async function ensureSlotInferenceRuntimeAdmitted(vm, projectRoot, opts) {
  const { routing } = opts
  const eager = routing?.inference?.eager_start !== false
  if (usesHostCodexKernel(vm)) {
    if (!eager) return { ok: true, skipped: true, reason: 'eager_start_off', engine: 'codex' }
    const write = opts.ops?.writeCodexKernelConfig || writeCodexKernelConfig
    const start = opts.ops?.ensureCodexKernel || ensureCodexKernel
    const localExit = isLocalEgressProxy(vm?.proxy)
    // Local egress on this host is the deployment proxy (empty URL). A node
    // slot's local egress is the node's own route, reached through the
    // control-plane forwarder; an empty URL would leave from here instead.
    const proxyUrl = localExit && !vmNodeId(vm) ? '' : hostProxyUrlForVm(vm)
    write(projectRoot, vm, {
      proxyUrl,
      proxyRequired: !localExit || !!proxyUrl,
      routing,
    })
    const kernel = await start(slotExec(projectRoot, vm), { timeoutMs: opts.timeoutMs })
    if (!kernel?.ok) {
      return {
        ok: false,
        code: kernel?.reason || 'codex_kernel_start_failed',
        error: kernel?.error || kernel?.reason || 'Codex kernel failed to start',
        engine: 'codex',
        kernel,
      }
    }
    return { ok: true, engine: 'codex', kernel }
  }
  // An agent slot's worker runs without a Claude credential: its CLI signs in
  // inside the slot (the panel terminal), and the worker must be up to serve it.
  const agent = slotAgent(vm)
  if (agent) opts = { ...opts, allowMissingCredential: true }
  if (!eager && opts.allowMissingCredential !== true) return { ok: true, skipped: true, reason: 'eager_start_off' }
  const engine = resolveInferenceEngine(vm, routing)
  if (engine !== 'open') return { ok: true, skipped: true, reason: 'engine_not_open', engine }
  if (opts.allowMissingCredential !== true && !slotHasCredential(vm, projectRoot)) {
    return { ok: true, skipped: true, reason: 'no_credential', engine: 'open' }
  }
  // The open driver is part of the public Go worker binary mounted into every
  // slot.  No proprietary CLI/kernel payload is materialized or required.

  const exec = slotExec(projectRoot, vm)
  const start = opts.ops?.ensureRustKernel || ensureRustKernel
  const rust = await start(exec, {
    timeoutMs: opts.timeoutMs,
    allowMissingCredential: opts.allowMissingCredential === true,
  })
  if (!rust?.ok) {
    return {
      ok: false,
      code: rust?.reason === 'health_timeout' ? 'kernel_health_timeout' : 'kernel_start_failed',
      error: rust?.error || rust?.reason || 'Open Messages worker failed to start',
      rust,
    }
  }
  return { ok: true, engine: 'open', rust }
}

async function attachInferenceRuntime(boot, vm, projectRoot, opts = {}) {
  const rust = await ensureSlotInferenceRuntime(vm, projectRoot, opts)
  const engine = resolveInferenceEngine(vm, opts.routing || {})
  if (vm.runtime && typeof vm.runtime === 'object') vm.runtime.worker = engine
  return {
    ...boot,
    rust,
    rust_ok: rust?.ok !== false || rust?.skipped === true,
  }
}

export function slotExec(projectRoot, vm) {
  if (!projectRoot || !vm?.id) return null
  return {
    vmId: vm.id,
    accountId: vm.claude?.account_uuid || vm.id,
    vm,
    vmPath: path.join(projectRoot, 'vms', `${vm.id}.json`),
    projectRoot,
    homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'),
    timezone: vm.timezone || 'UTC',
    locale: vm.locale || 'en_US.UTF-8',
    kernel: vm.kernel || null,
  }
}

/**
 * Reconcile one slot's actual in-container inference runtime. Persistence is
 * deliberately left to the caller so configuration is committed only after
 * the target runtime is healthy.
 */
export async function switchSlotInferenceEngine(vm, projectRoot, engine, { timeoutMs = 8000, ops = {} } = {}) {
  if (!vm?.id || !projectRoot) return { ok: false, code: 'vm_required', error: 'vm required' }
  if (!slotHost(vm).supports('engine_switch')) return unsupportedOnHost('engine_switch')
  if (!isClaudeVm(vm)) {
    return { ok: false, code: 'gpt_engine_forbidden', error: 'GPT / agy slots do not switch the Claude inference engine' }
  }
  if (engine !== 'open') {
    return { ok: false, code: 'invalid_inference_engine', error: 'inference engine must be open' }
  }
  const routing = resolveSlotRouting(projectRoot, ops.routing)
  return switchSlotInferenceEngineAdmitted(vm, projectRoot, 'open', { timeoutMs, ops: { ...ops, routing } })
}

async function switchSlotInferenceEngineAdmitted(vm, projectRoot, engine, { timeoutMs, ops }) {
  const inspect = ops.inspectContainer || inspectContainer
  const start = ops.startVmRuntime || startVmRuntime
  const reload = ops.reloadSlotWorker || reloadSlotWorker
  const ensureRust = ops.ensureRustKernel || ensureRustKernel
  if (engine !== 'open') return { ok: false, code: 'invalid_inference_engine', error: 'inference engine must be open' }

  const name = containerName(vm.id)
  const existing = inspect(name)
  const boot = existing ? await reload(vm, projectRoot, { routing: ops.routing }) : await start(vm, projectRoot, { routing: ops.routing })
  if (!boot?.ok) {
    return {
      ok: false,
      code: 'vm_runtime_failed',
      error: boot?.error || 'slot runtime failed',
    }
  }

  const exec = slotExec(projectRoot, vm)
  const rust = await ensureRust(exec, { timeoutMs })
  if (!rust?.ok) {
    const code = rust?.reason === 'health_timeout' ? 'kernel_health_timeout' : 'kernel_start_failed'
    const rollback = await reload(vm, projectRoot, { routing: ops.routing })
    return {
      ok: false,
      code,
      error: rust?.error || rust?.reason || 'Open Messages worker failed to start',
      rollback,
      runtime: {
        open: { reachable: false, health: rust?.health || null },
      },
    }
  }
  return {
    ok: true,
    active_engine: 'open',
    action: boot.action,
    runtime: {
      open: { reachable: true, health: rust.health || null },
    },
  }
}

async function rollbackInferenceEngines(switched, projectRoot, engine, switchEngine) {
  const rollbacks = []
  for (let i = switched.length - 1; i >= 0; i -= 1) {
    const item = switched[i]
    rollbacks.push({ id: item.vm.id, result: await switchEngine(item.vm, projectRoot, engine) })
  }
  return rollbacks
}

/** Switch only VMs that inherit the global inference engine. */
export async function switchInheritedInferenceEngines({
  projectRoot,
  previousEngine,
  targetEngine,
  switchEngine = switchSlotInferenceEngine,
  commit = null,
}) {
  const inherited = listVms(projectRoot)
    .map(({ id }) => getVm(projectRoot, id))
    .filter(
      (vm) =>
        vm &&
        isClaudeVm(vm) &&
        slotHost(vm).supports('engine_switch') &&
        !Object.prototype.hasOwnProperty.call(vm, 'inference_engine'),
    )
  const switched = []
  for (const vm of inherited) {
    const result = await switchEngine(vm, projectRoot, targetEngine)
    if (result.ok) {
      switched.push({ vm, result })
      continue
    }
    return {
      ok: false,
      changed: true,
      code: result.code || 'default_engine_switch_failed',
      error: result.error || `failed to switch ${vm.id} to ${targetEngine}`,
      failed_vm: vm.id,
      rollbacks: await rollbackInferenceEngines(switched, projectRoot, previousEngine, switchEngine),
    }
  }
  const runtime = {
    ok: true,
    changed: true,
    previous_engine: previousEngine,
    target_engine: targetEngine,
    items: switched.map(({ vm, result }) => ({ id: vm.id, active_engine: result.active_engine })),
  }
  if (!commit) return runtime
  try {
    return { ...runtime, applied: await commit() }
  } catch (error) {
    return {
      ok: false,
      changed: true,
      code: 'routing_persist_failed',
      error: String(error?.message || error),
      rollbacks: await rollbackInferenceEngines(switched, projectRoot, previousEngine, switchEngine),
    }
  }
}
