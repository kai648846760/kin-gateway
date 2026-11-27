import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { slotHost } from '../vm/slot-host.mjs'
import { resolveSlotOAuthProxy } from '../vm/proxy-resolve.mjs'
import { slotExecArgv } from '../vm/slot-exec.mjs'
import { slotExec, startSlotReady } from '../vm/slot-runtime.mjs'
import { getVm, patchVmRecord } from '../vm/vm-registry.mjs'
import { hasBoundExit } from '../vm/egress.mjs'
import { proxyBlockedReason } from '../vm/proxy-policy.mjs'
import { postWorkerTelemetryEvent, rustKernelHealth, rustKernelPaths } from '../transport/rust-kernel-client.mjs'
import { runSlotProcess } from '../transport/slot-oauth.mjs'
import { OAUTH_REQUEST_TIMEOUT_MS } from './oauth-contract.mjs'

const pendingAttempt = Symbol('guestOAuthAttempt')
// `test` stringifies its argument, so undefined/null match the pattern as "undefined"/"null"
// and were returned as the code. Require a string, like every other code guard in the tree.
const safeCode = (value, fallback) =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value) ? value : fallback

function fail(code, message) {
  return Object.assign(new Error(message), { code })
}

function parseWorkerReply(result, label) {
  if (result?.timed_out) throw fail('oauth_auth_timeout', `${label} timed out`)
  if (result?.output_limit) throw fail('oauth_auth_output_invalid', `${label} exceeded its output limit`)
  let output
  try {
    output = JSON.parse(
      String(result?.stdout || '')
        .trim()
        .split(/\r?\n/)
        .at(-1),
    )
  } catch {}
  if (!output || typeof output !== 'object' || Array.isArray(output)) {
    throw fail('oauth_auth_output_invalid', `${label} returned invalid output`)
  }
  if (output.ok !== true) {
    const detail = output.body?.error || output.error || {}
    throw fail(safeCode(detail.code, 'oauth_auth_failed'), detail.message || `${label} failed`)
  }
  return output
}

function createPkce() {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(24).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  return { verifier, state, challenge }
}

async function runControllerWorker(argv, input, { timeoutMs, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      resolve({ timed_out: true, stdout, stderr })
    }, Math.max(1000, Number(timeoutMs) || OAUTH_REQUEST_TIMEOUT_MS))
    timer.unref?.()
    child.once('error', reject)
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.stdin.end(`${JSON.stringify(input)}\n`)
  })
}

/** Execute the open worker OAuth protocol on a controller/native node. */
export async function runOpenWorkerOAuthService(
  payload,
  { configPath, binary = process.env.KIN_WORKER_BIN || 'kin-worker', timeoutMs = OAUTH_REQUEST_TIMEOUT_MS } = {},
) {
  if (!configPath) throw fail('worker_session_code_config', 'worker config path is required')
  const common = ['oauth', '--config', configPath]
  const invoke = (operation, input) =>
    runControllerWorker([binary, ...common.slice(0, 1), operation, ...common.slice(1)], input, { timeoutMs })
  let exchange = payload
  if (payload?.operation === 'session_key') {
    const pkce = createPkce()
    const sessionReply = parseWorkerReply(
      await invoke('session-code', {
        session_key: payload.session_key,
        scope: payload.scope || 'full',
        state: pkce.state,
        code_challenge: pkce.challenge,
      }),
      'worker session-code',
    )
    const body = sessionReply.body || {}
    exchange = {
      operation: 'exchange_code',
      code: body.code,
      code_verifier: pkce.verifier,
      state: body.state || pkce.state,
      redirect_uri: body.redirect_uri || 'https://platform.claude.com/oauth/code/callback',
      runtime_mode: payload.runtime_mode || 'oauth',
    }
  }
  const reply = parseWorkerReply(await invoke('exchange-code', exchange), 'worker exchange-code')
  if (!reply.credential?.access_token) throw fail('oauth_auth_output_invalid', 'worker did not return a credential')
  return reply.credential
}

/** OS/CLI readiness is not account readiness and never reopens scheduling. */
export async function prepareSlotOAuth({
  exec,
  projectRoot = exec?.projectRoot,
  routing = {},
  timeoutMs,
  proxyPool,
  startReady = startSlotReady,
  readHealth = rustKernelHealth,
} = {}) {
  if (!projectRoot || !exec?.vmId || (exec.vm?.id && exec.vm.id !== exec.vmId)) {
    throw fail('oauth_vm_required', 'OAuth requires a target VM execution context')
  }
  const vm = getVm(projectRoot, exec.vmId)
  if (!vm?.id) throw fail('oauth_vm_required', 'OAuth target VM is missing')
  const host = slotHost(vm)
  // A native node has no container: the helper runs on the controller, through
  // this VM's exit as it is now. The caller's payload value is never the exit.
  if (host.native) {
    return { exec: { ...exec, vm }, host, controlPlane: true, proxyUrl: resolveSlotOAuthProxy(vm, proxyPool) }
  }
  const blocked = proxyBlockedReason(vm.proxy)
  if (blocked || !hasBoundExit(vm.proxy)) {
    throw fail(blocked || 'proxy_required', 'OAuth requires the target VM bound egress')
  }
  Object.assign(exec, slotExec(projectRoot, vm))
  const health = await readHealth(exec, { timeoutMs: 1000 })
  // Legacy kernels cannot gain telemetry by restarting. Exchange through the
  // same bound exit on the controller before entering the slot startup path.
  if (health?.vm_telemetry !== true || health?.telemetry_ready !== true) {
    return { exec, host, controlPlane: true, proxyUrl: resolveSlotOAuthProxy(vm, proxyPool) }
  }
  const boot = await startReady(vm, projectRoot, { routing, allowMissingCredential: true, timeoutMs })
  if (!boot?.ok || boot.rust_ok === false || !boot.rust?.ok || boot.rust.skipped) {
    // One sanitized code feeds both err.code and the message, so they cannot disagree.
    // The default inside keeps a missing code from being stringified to "undefined" by safeCode.
    const code = safeCode(boot?.rust?.code || boot?.code || 'oauth_runtime_not_ready', 'oauth_runtime_not_ready')
    throw fail(code, `Target VM native CLI is not ready (${code})`)
  }
  const patch = { ...(boot.runtime ? { runtime: boot.runtime } : {}), status: 'running' }
  const stored = patchVmRecord(projectRoot, vm.id, patch)
  Object.assign(vm, stored || patch)
  Object.assign(exec, slotExec(projectRoot, vm))
  const configPath = rustKernelPaths(exec).configPath
  let config
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch {
    throw fail('oauth_config_missing', 'Target VM kernel config is unavailable')
  }
  const configDir = path.posix.dirname(String(config.credential_path || ''))
  if (!path.posix.isAbsolute(configDir) || configDir === '/') {
    throw fail('oauth_config_invalid', 'Target VM credential HOME is unavailable')
  }
  return { exec, host, configDir, home: path.posix.dirname(configDir) }
}

/** Keep operation context in memory only, never in credentials or JSON responses. */
export function carryOAuthAttempt(source, target) {
  if (source?.[pendingAttempt]) target[pendingAttempt] = source[pendingAttempt]
  return target
}

/** Terminal success follows the authoritative credential import, not helper stdout. */
export async function finishOAuthImport(oauth, ok) {
  const attempt = oauth?.[pendingAttempt]
  if (!attempt || attempt.finished) return null
  attempt.finished = true
  return attempt.record(ok ? 'success' : 'failure', ok ? undefined : 'credential_import_failed')
}

/**
 * A controller-side exchange has no env of its own: hand the helper the slot's
 * **worker** config (`worker.json`), which is what carries `vm_id`, `proxy_url`
 * and `egress_mode`. `kernel.json` lacks `egress_mode`, and an empty proxy there
 * made the worker refuse every dial ("upstream transport failed").
 */
function workerConfig(exec) {
  try {
    const runDir = rustKernelPaths(exec).runDir
    const configPath = runDir ? path.join(runDir, 'worker.json') : null
    return configPath && fs.existsSync(configPath) ? { worker_config_path: configPath } : {}
  } catch {
    return {}
  }
}

export async function runGuestOAuthAuthService(
  payload,
  {
    exec,
    projectRoot = exec?.projectRoot,
    routing,
    timeoutMs = OAUTH_REQUEST_TIMEOUT_MS,
    proxyPool,
    prepare = prepareSlotOAuth,
    runDocker = runSlotProcess,
    postTelemetry = postWorkerTelemetryEvent,
    runNative,
  } = {},
) {
  const context = await prepare({ exec, projectRoot, routing, timeoutMs, proxyPool })
  const { host, configDir, home } = context
  exec = context.exec
  // Native nodes and legacy kernels both exchange on the controller, through the
  // exit prepare resolved for this VM. Guest execution is below.
  if (context.controlPlane) {
    if (typeof runNative !== 'function') throw fail('oauth_auth_bin_missing', 'open worker OAuth helper is not configured')
    return runNative({ ...payload, proxy_url: context.proxyUrl, ...workerConfig(exec) })
  }
  const bin = host.bins.worker || host.bins.oauthAuth
  if (!bin) throw fail('oauth_auth_bin_missing', 'Target VM open worker is not installed')
  const workerConfigPath = '/run/kin/worker.json'
  const argvFor = (operation) =>
    slotExecArgv(exec.vm, [bin, 'oauth', operation, '--config', workerConfigPath], {
    interactive: true,
    user: host.execUser(exec.vm),
    workdir: home,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: configDir,
      // The worker config (`worker.json`) carries vm_id/proxy_url/egress_mode and
      // is what `kin-worker oauth session-code` needs; the kernel config does not.
      KIN_WORKER_CONFIG: '/run/kin/worker.json',
      // 'local' retries the browser stage on the local egress when the bound
      // proxy is invalid; anything else reports proxy_invalid to the panel.
      KIN_OAUTH_PROXY_FALLBACK: String(process.env.KIN_OAUTH_PROXY_FALLBACK || ''),
      KERNEL_CONFIG: '/run/kin/kernel.json',
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      NO_PROXY: '',
      http_proxy: '',
      https_proxy: '',
      all_proxy: '',
      no_proxy: '',
    },
    })
  const attempt_id = randomUUID()
  const operation = payload.operation === 'session_key' ? 'session_key' : 'authorization_code'
  const record = async (phase, error_code) => {
    try {
      const result = await postTelemetry(
        exec,
        {
          event_id: randomUUID(),
          kind: 'oauth',
          attempt_id,
          operation,
          phase,
          ...(error_code ? { error_code: safeCode(error_code, 'oauth_auth_failed') } : {}),
        },
        { timeoutMs: 20000 },
      )
      return result?.ok ? null : 'oauth_telemetry_unavailable'
    } catch {
      return 'oauth_telemetry_unavailable'
    }
  }
  await record('start')
  try {
    const invoke = async (operation, input) => {
      const result = await runDocker(argvFor(operation), {
      env: host.dockerEnv(),
      timeoutMs: Math.max(timeoutMs * 9, 120_000),
        stdin: JSON.stringify(input) + '\n',
      })
      return parseWorkerReply(result, `worker ${operation}`)
    }
    let exchange = payload
    if (payload.operation === 'session_key') {
      const pkce = createPkce()
      const sessionReply = await invoke('session-code', {
        session_key: payload.session_key,
        scope: payload.scope || 'full',
        state: pkce.state,
        code_challenge: pkce.challenge,
      })
      const body = sessionReply.body || {}
      exchange = {
        operation: 'exchange_code',
        code: body.code,
        code_verifier: pkce.verifier,
        state: body.state || pkce.state,
        redirect_uri: body.redirect_uri || 'https://platform.claude.com/oauth/code/callback',
        runtime_mode: payload.runtime_mode || 'oauth',
      }
    }
    const output = await invoke('exchange-code', exchange)
    if (!output.credential?.access_token) {
      throw fail('oauth_auth_output_invalid', 'open worker did not return a credential')
    }
    output.credential[pendingAttempt] = { record, finished: false }
    return output.credential
  } catch (error) {
    await record('failure', error?.code)
    throw error
  }
}
