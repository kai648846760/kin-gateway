/**
 * kin-gateway — Node control plane.
 * Inference data plane: one long-lived Go slot worker per VM
 * (slot SOCKS5 + OAuth owner + SSE terminal validation).
 * The gateway converts protocols, schedules the account pool with bounded
 * failover, and never talks to Anthropic on the inference path. OAuth imports
 * are handled by the open-source worker without launching Claude Code.
 */
import { spawn, spawnSync } from 'node:child_process'
import {
  CONTROLLER_DRAINING,
  CONTROLLER_STANDBY,
  handoverRole,
  setHandoverRole,
  setOverlap,
  markExclusive,
  deferredKeys,
  deferUntilExclusive,
} from './lib/core/handover.mjs'
import {
  createForeignLoad,
  exportLiveLoad,
  foreignLoadPath,
  startLoadReader,
  startLoadWriter,
} from './lib/pool/foreign-load.mjs'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadConfig, reloadActiveVm, routingConfigFile } from './lib/core/config.mjs'
import {
  extractApiKey,
  timingSafeEqualStr,
  createRateLimiter,
  verifyPanelSession,
  extractPanelToken,
  attachPanelAuth,
  getPanelAdmin,
} from './lib/core/security.mjs'
import { loadModelPolicy } from './lib/protocol/model-policy.mjs'
import { gatewayModelCatalog } from './lib/protocol/models.mjs'
import {
  createCredentialRefreshMonitor,
  normalizeCredentialRefreshConfig,
} from './lib/oauth/credential-refresh-monitor.mjs'
import { createKernelWatchdog, normalizeKernelWatchdogConfig } from './lib/transport/kernel-watchdog.mjs'
import { createSlotCapacityReconciler } from './lib/vm/slot-capacity-reconciler.mjs'
import { configureSlotCapacity } from './lib/vm/slot-capacity.mjs'
import { ensureRemoteOfficialCredentialLink } from './lib/cluster/remote-slot-files.mjs'

import { createSlotBridgeHealer, powerOnSlot, reviveDownSlots } from './lib/vm/slot-recovery.mjs'
import { createUsageProbeMonitor, normalizeUsageProbeConfig } from './lib/oauth/usage-probe-monitor.mjs'
import { createCatalogMonitor, withCatalogSyncOnLogin } from './lib/admin/catalog-monitor.mjs'
import { createAgentQuotaMonitor } from './lib/admin/agent-quota-monitor.mjs'
import { queryOpenaiQuota, resetOpenaiQuota } from './lib/oauth/openai-quota.mjs'
import { refreshAgyModels, refreshAgyQuota } from './lib/vm/agy-quota.mjs'
import { invalidateLiveCredentialCache } from './lib/admin/panel-live-credentials.mjs'
import { normalizeHealthProbeConfig, createHealthProbeMonitor, HEALTH_REAL_HEADER } from './lib/admin/health-probe.mjs'
import { normalizeNotifyConfig, createNotifyMonitor, dispatchNotify, notifyChannelsReady } from './lib/admin/notify.mjs'
import { snapshotVmConnectivity } from './lib/admin/vm-connectivity.mjs'
import { probeModelFor, runVmTestChat } from './lib/admin/vm-test-chat.mjs'
import { VmTestScheduleRunner } from './lib/admin/vm-test-schedule.mjs'
import { StickyRouter } from './lib/pool/sticky-router.mjs'
import { AccountQuota } from './lib/pool/account-quota.mjs'
import { normalizeTiers, vmPlanType } from './lib/pool/quota-tiers.mjs'
import { setActiveVmResolver } from './lib/pool/credential-weight.mjs'
import { ApiKeyStore, makeApiKeyGateError, parseKeyPlanIds } from './lib/admin/api-keys.mjs'
import { KeyPenaltyStore, makeKeyBanError } from './lib/admin/key-penalty.mjs'
import { createKeyLogsHandler, KeyLogsGuard, KEYLOGS_PREFIX } from './lib/admin/key-logs.mjs'
import { getCacheRuntime } from './lib/cache/index.mjs'
import { keyScopeFromRequest, keyTierPolicyFromRecord } from './lib/admin/key-scope.mjs'
import { VM_ORIGIN, ownerScopeFromRequest } from './lib/admin/resource-owner.mjs'
import { filterModelCatalogForKey } from './lib/admin/key-models.mjs'
import { GroupsRepo } from './lib/db/repos/groups-repo.mjs'
import { SettingsRepo } from './lib/db/repos/settings-repo.mjs'
import { ApiEndpointStore } from './lib/admin/api-endpoints.mjs'
import { ApiScheduler } from './lib/pool/api-scheduler.mjs'
import { apiScheduleScope, resolveInferenceBackend } from './lib/pool/api-protocol.mjs'
import { bootApiKernel, apiKernelSnapshot } from './lib/transport/api-kernel-client.mjs'
import { PanelUserStore } from './lib/admin/panel-users.mjs'
import { PlanStore, assertPlanAvailable, makePlanGateErrorBody, planExpiryNotifyMessage, plansForKey } from './lib/admin/plans.mjs'
import { RequestLogStore } from './lib/admin/request-log.mjs'
import {
  bindVmProxy,
  listVms,
  getVm,
  getActiveVmId,
  reconcileProxyScheduleHold,
  isCodexVm,
  syncCodexQuotaSchedule,
  persistVmOwner,
} from './lib/vm/vm-registry.mjs'
import { isAgyVm, isClaudeVm, usesHostCodexKernel } from './lib/vm/vm-kind.mjs'
import { extraIsLiveOpen, parseResetMs } from './lib/pool/quota-window.mjs'
import { makeError, ErrorType, ErrorCode } from './lib/core/errors.mjs'
import * as panel from './lib/admin/panel-api.mjs'
import { ProxyPool } from './lib/vm/proxy-pool.mjs'
import { ensureProxyEgress, proxyEgressReady } from './lib/vm/egress.mjs'
import { syncIpv6ProxyEgress } from './lib/vm/proxy-policy-runtime.mjs'
import { GATEWAY_CAPABILITIES } from './lib/vm/execution-context.mjs'
import { isTelemetryPath, telemetryInterceptResponse } from './lib/identity/telemetry-rewrite.mjs'
import { openDatabaseAsync, closeDatabaseAsync, getDb, getDbEngine, getPgPool } from './lib/db/database.mjs'
import { startDashboardAggregator, stopDashboardAggregator } from './lib/db/pg/dashboard-aggregator.mjs'
import { snapshotCacheMetrics } from './lib/cache/index.mjs'
import { armWriteBehind } from './lib/db/write-behind.mjs'
import { JevUsageRepo } from './lib/db/repos/jev-usage-repo.mjs'
import { installJevUsageRecorder } from './lib/protocol/jev-usage.mjs'
import { runLegacyImport } from './lib/db/legacy-import.mjs'
import { initVmDbSync, stopVmWatch } from './lib/vm/vm-db-sync.mjs'
import { BackupService } from './lib/admin/backup-service.mjs'
import { ClusterNodesRepo } from './lib/db/repos/cluster-nodes-repo.mjs'
import { ClusterManager } from './lib/cluster/cluster-manager.mjs'
import { createHostMemoryPressure, installHostMemoryPressure } from './lib/cluster/host-memory-pressure.mjs'
import { createClusterRoutes } from './lib/cluster/cluster-routes.mjs'
import { bindPlacement, isNativeNodeVm, nodeImageBuildRunning, warmNodeSlotImages } from './lib/cluster/placement.mjs'
import { ClusterError } from './lib/cluster/ssh-link.mjs'
import { nodeEgressProxyUrl, startNodeEgressSocks } from './lib/cluster/node-egress-socks.mjs'
import { createSlotShell } from './lib/vm/slot-shell.mjs'
import { createSlotDesktop } from './lib/vm/slot-desktop.mjs'
import { vmLockBusy } from './lib/vm/vm-file.mjs'
import { slotImageSpec } from './lib/cluster/slot-image.mjs'
import { OS_CATALOG } from './lib/vm/os-catalog.mjs'
import {
  refreshSlotGuestBinDir,
  syncLocalSlotRestartPolicies,
} from './lib/vm/vm-runtime.mjs'

import {
  PROACTIVE_REFRESH_SKEW_MS,
  classifyCredentialRefresh,
  clearUpgradeRequired,
  markVmRefreshError,
  refreshErrorCodeOf,
  mirrorWorkerCredentialsToVm,
  stripWorkerCredentialEmail,
} from './lib/oauth/oauth-credentials.mjs'
import { normalizeCredentialMode } from './lib/oauth/credential-mode.mjs'
import {
  ensureWorkerCredential,
  probeWorkerAttemptGuard,
  repairLocalCredentialLink,
} from './lib/transport/go-worker-client.mjs'
import { stopAllRustKernels } from './lib/transport/rust-kernel-supervisor.mjs'
import { createRespond, parseRequestUrl } from './lib/http/respond.mjs'
import { corsHeadersForRequest } from './lib/http/cors.mjs'
import { isConsoleEntry, tryServeWebDist } from './lib/http/web-dist.mjs'
import { createGracefulShutdown } from './lib/http/graceful-shutdown.mjs'
import { createRoutingRuntime } from './lib/admin/routing-runtime.mjs'
import { createImportCommit } from './lib/oauth/import-commit.mjs'
import { createHandleProtocol } from './lib/protocol/handle-protocol.mjs'
import { createResponsesWsHandler } from './lib/protocol/responses-ws.mjs'
import { countTokensEnabled, handleUserCountTokens, handleUserUsage } from './lib/protocol/user-count-tokens.mjs'
import { createKeySelfHandler, KEY_SELF_PATHS } from './lib/protocol/key-self.mjs'
import { createPanelHandler } from './lib/admin/panel-routes.mjs'
import { IntegrationTokenStore } from './lib/admin/integration-tokens.mjs'
import { createIntegrationHandler } from './lib/admin/integration-routes.mjs'

const FEATURES = [
  'passthrough',
  'stream',
  'verified-stream',
  'protocol-convert',
  'go-slot-worker',
  'account-pool-failover',
  'tools',
  'client-workspace',
  'api-direct-kernel',
  'account_usage',
]
/** FEATURES for a request, which is the only place the count_tokens switch can be read.
 *
 * `pub` below is written to config/gateway-v2.public.json once at startup, so it keeps
 * the static list: a file produced at boot cannot describe a switch the operator flips
 * at runtime, and advertising either answer there would be wrong half the time.
 */
const featuresNow = () => (countTokensEnabled(routingConfig) ? [...FEATURES, 'count_tokens'] : FEATURES)
const LIMITATIONS = {
  client_tools: 'kept in native Messages and executed by the caller',
  images: 'all native Messages image blocks are forwarded by the Go slot worker',
  multi_turn_native: 'full Messages history is preserved for every account attempt',
  claude_session: 'sticky commits only after a terminally verified response',
  kernel: 'one Docker container and one long-lived Go worker per slot; not a KVM guest',
  workspace: 'client only; VM/Claude-CLI inference has been removed',
  forward: 'Open-source Go worker uses slot egress (SOCKS5 or transparent)',
  oauth: 'the Go slot worker Refresher.Ensure is the sole refresh manager and uses the same slot SOCKS5',
  realtime_stream:
    'account failover stops after the first downstream business event; verified mode buffers to message_stop',
}

const cfg = loadConfig()
if (!getPanelAdmin().password) {
  throw new Error('KIN_ADMIN_PASSWORD must be set; insecure default panel credentials are disabled')
}
// Egress state lives under the project root even when SQLite uses KIN_DATA_DIR.
const stateDir = path.join(cfg.paths.project, 'data')
const inheritedLockFd = process.env.KIN_BOOTSTRAP_LOCK_FD
// Blue/green deploys: KIN_STANDBY=1 boots the HTTP server, DB and api-kernel but defers every
// background job that mutates shared state (credential refresh, watchdogs, cluster links,
// restart-policy sync ...) until SIGUSR2. Two live controllers would otherwise race on token
// rotation. The old controller stops its jobs in beforeDrain, so activate the new one after SIGTERM.
// KIN_STANDBY_ACTIVE_FILE: written by the deploy script once this controller was activated, so a
// container restart after cutover boots straight into the active role instead of waiting for SIGUSR2.
const STANDBY =
  process.env.KIN_STANDBY === '1' &&
  !(process.env.KIN_STANDBY_ACTIVE_FILE && fs.existsSync(process.env.KIN_STANDBY_ACTIVE_FILE))
const BLUEGREEN = process.env.KIN_STANDBY === '1'
const standbyTasks = []
let standbyActive = !STANDBY
if (STANDBY) setHandoverRole('standby')
function runAtActivation(name, fn) {
  if (!STANDBY || standbyActive) return fn()
  standbyTasks.push({ name, fn })
  return undefined
}
let activating = false
let foreignLoadReader = null
let foreignLoadWriter = null
async function activateStandby(reason = 'signal') {
  if (standbyActive || activating) return false
  activating = true
  // The leader released the lock on SIGUSR1; wait briefly in case its release is still in flight.
  const lock = await controlPlaneFlock(['-w', String(Number(process.env.KIN_STANDBY_LOCK_WAIT_SEC) || 30), '-E', '75'])
  activating = false
  if (lock.status !== 0) {
    console.error(
      JSON.stringify({ event: 'standby-activate-failed', reason: lock.status === 75 ? 'lock_busy' : lock.stderr }),
    )
    return false
  }
  standbyActive = true
  setHandoverRole('leader')
  // The old controller is still finishing its streams: hold back anything that would cut them,
  // and count its live requests and seats against capacity until it has gone.
  setOverlap(true)
  try {
    foreignLoadReader = startLoadReader({
      file: foreignLoadPath(dataDir),
      foreign: createForeignLoad({ scheduler: poolScheduler, accountQuota, apiKeys: apiKeyStore }),
      // Ends the overlap on its own if the deploy script never sends SIGHUP (watcher killed, host reboot).
      onGone: () => {
        console.log(JSON.stringify({ event: 'handover-peer-gone' }))
        void runExclusivePass()
      },
    })
  } catch (e) {
    console.warn('[handover] foreign load reader failed', e?.message || e)
  }
  console.log(JSON.stringify({ event: 'standby-activate', reason, tasks: standbyTasks.map((t) => t.name) }))
  for (const { name, fn } of standbyTasks.splice(0)) {
    try {
      const out = fn()
      if (out && typeof out.catch === 'function')
        out.catch((e) => console.warn(`[standby] ${name} failed`, e?.message || e))
    } catch (e) {
      console.warn(`[standby] ${name} failed`, e?.message || e)
    }
  }
  console.log(JSON.stringify({ event: 'standby-activated' }))
  return true
}
delete process.env.KIN_BOOTSTRAP_LOCK_FD
delete process.env.KIN_BOOTSTRAP_WRAP_CHANGED
fs.mkdirSync(stateDir, { recursive: true })
// Bootstrap passes the same open file description through exec, without releasing the lock.
// Node marks inherited fds close-on-exec, so helpers do not extend the owner's lifetime.
const controlPlaneFd =
  inheritedLockFd === undefined
    ? fs.openSync(stateDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY)
    : Number(inheritedLockFd)
if (inheritedLockFd !== undefined) {
  const actual = fs.fstatSync(controlPlaneFd, { bigint: true })
  const expected = fs.statSync(stateDir, { bigint: true })
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error('kin_control_plane_lock_failed: bootstrap fd does not identify project data')
  }
}
const flockAvailable = spawnSync('sh', ['-c', 'command -v flock >/dev/null 2>&1'], { stdio: 'ignore' }).status === 0
// A standby boots next to the leader and takes the lock only at activation (after the leader's SIGUSR1).
if (!STANDBY && flockAvailable) {
  const lock = spawnSync('flock', ['-n', '-E', '75', '3'], {
    stdio: ['ignore', 'ignore', 'pipe', controlPlaneFd],
    encoding: 'utf8',
  })
  if (lock.status !== 0) {
    fs.closeSync(controlPlaneFd)
    if (lock.status === 75) throw new Error('kin_control_plane_already_running: stop the other controller first')
    throw new Error(`kin_control_plane_lock_failed: ${lock.error?.message || lock.stderr?.trim() || lock.signal}`)
  }
} else if (!STANDBY && !flockAvailable) {
  console.warn('[control-plane] flock unavailable; running without cross-process lock')
}
// flock(1) on fd 3 acts on our open file description, so the lock stays with this process.
function controlPlaneFlock(args) {
  return new Promise((resolve) => {
    if (!flockAvailable) {
      resolve({ status: 0, stderr: '' })
      return
    }
    const child = spawn('flock', [...args, '3'], { stdio: ['ignore', 'ignore', 'pipe', controlPlaneFd] })
    let stderr = ''
    child.stderr.on('data', (d) => {
      stderr += d
    })
    child.on('error', (e) => resolve({ status: -1, stderr: e.message }))
    child.on('exit', (status) => resolve({ status, stderr: stderr.trim() }))
  })
}
fs.mkdirSync(cfg.paths.captures, { recursive: true })

const allowRate = createRateLimiter({
  capacity: cfg.limits.rate_capacity,
  refillPerSec: cfg.limits.rate_refill,
})
// The panel is a single-page app: one page load fires a dozen requests and
// several views poll. Sharing the inference bucket (60 burst, 1/s) made the
// panel randomly 429 after a minute of use, so sessions get their own bucket.
const allowPanelRate = createRateLimiter({
  capacity: cfg.limits.panel_rate_capacity,
  refillPerSec: cfg.limits.panel_rate_refill,
})

// --- Persistent store (PostgreSQL or SQLite) ---
const dataDir = cfg.paths.data || path.join(cfg.paths.root, 'data')
await openDatabaseAsync({ dataDir, pooled: true, enableAggregator: false })
armWriteBehind(getDb())
const jevUsageRepo = new JevUsageRepo()
installJevUsageRecorder((event) => jevUsageRepo.record(event))
try {
  loadModelPolicy()
} catch (e) {
  console.warn('[model-policy] boot load failed', e?.message || e)
}
// one-time migration of legacy JSON files (data/*.json + request-logs) into the DB
const legacyImport = runLegacyImport({ dataDir, projectRoot: cfg.paths.project })
if (legacyImport?.imported) {
  console.log('[db] legacy JSON import done:', JSON.stringify(legacyImport.counts || {}))
}
// VM/credential mirror: write-through hook + startup reconcile + fs.watch
const vmSync = initVmDbSync(cfg.paths.project)
if (vmSync.upserted || vmSync.rebuilt) {
  console.log(`[db] vm mirror reconciled: upserted=${vmSync.upserted} rebuilt=${vmSync.rebuilt}`)
}
if (vmSync.proxy_cli_repaired) {
  console.log(`[vm] repaired proxy_cli_enabled on ${vmSync.proxy_cli_repaired} slot(s)`)
}
if (vmSync.reclaimed_vm_ids.length) {
  console.log(`[vm] reclaimed ${vmSync.reclaimed_vm_ids.length} slot(s) assigned to deleted users`)
}

// --- P3 sticky + quota ---

const routingConfigPath = routingConfigFile(cfg.paths.project)
let healthMonitor = null
let credentialRefreshMonitor = null
let kernelWatchdog = null
let usageProbeMonitor = null
let catalogMonitor = null
let agentQuotaMonitor = null
let notifyMonitor = null

let routingConfig = {}

let stickyRouter
let accountQuota
let requestLog
let proxyPool
let runtimeRepo
let attemptsRepo
let poolScheduler
let failoverRunner
let groupsRepo

const routingRt = createRoutingRuntime({
  get routingConfig() {
    return routingConfig
  },
  set routingConfig(v) {
    routingConfig = v
  },
  getRoutingConfig: () => routingConfig,
  setRoutingConfig: (v) => {
    routingConfig = v
  },
  cfg,
  routingConfigPath,
  get requestLog() {
    return requestLog
  },
  get stickyRouter() {
    return stickyRouter
  },
  get accountQuota() {
    return accountQuota
  },
  get poolScheduler() {
    return poolScheduler
  },
  setPoolScheduler: (v) => {
    poolScheduler = v
  },
  get healthMonitor() {
    return healthMonitor
  },
  setHealthMonitor: (v) => {
    healthMonitor = v
  },
  get credentialRefreshMonitor() {
    return credentialRefreshMonitor
  },
  get kernelWatchdog() {
    return kernelWatchdog
  },
  get usageProbeMonitor() {
    return usageProbeMonitor
  },

  get notifyMonitor() {
    return notifyMonitor
  },
  get failoverRunner() {
    return failoverRunner
  },
  setFailoverRunner: (v) => {
    failoverRunner = v
  },
  get runtimeRepo() {
    return runtimeRepo
  },
  setRuntimeRepo: (v) => {
    runtimeRepo = v
  },
  get attemptsRepo() {
    return attemptsRepo
  },
  setAttemptsRepo: (v) => {
    attemptsRepo = v
  },
  get proxyPool() {
    return proxyPool
  },
  // Lazy: the monitor is built after the runtime. An unknown 429 asks for one
  // /usage hop through the same single-flight, bounded queue as the timer.
  probeUsageOne: (vmId) => usageProbeMonitor?.probeNow?.(vmId, 'rate_limited_unknown'),
})

const {
  persistRoutingPatch,
  loadRoutingConfig,
  syncTierDefaultsIntoRouting,
  initPoolRuntime,
  poolSchedulerConfig,
  applyRoutingTierConcurrency,
  applyVmConcurrency,
  applyVmRpm,
  applyVmSessionSlots,
  applyVmMaxSessions,
  inheritVmScheduling,
  applyVmQuotaOverride,
  migrateLegacyOpenAIPolicies,
} = routingRt

routingConfig = loadRoutingConfig()
migrateLegacyOpenAIPolicies(routingConfig)
routingConfig.health_probe = normalizeHealthProbeConfig(routingConfig.health_probe)
routingConfig.usage_probe = normalizeUsageProbeConfig(routingConfig.usage_probe)
routingConfig.notify = normalizeNotifyConfig(routingConfig.notify)
routingConfig.tiers = normalizeTiers(routingConfig.tiers, routingConfig.quota, routingConfig.concurrency)
syncTierDefaultsIntoRouting()
stickyRouter = new StickyRouter({ dataDir, config: routingConfig })
accountQuota = new AccountQuota({
  dataDir,
  config: routingConfig,
  accounts: listVms(cfg.paths.project).map((v) => ({
    account_id: v.account_uuid || v.id,
    vm_id: v.id,
    email: v.email,
    type: normalizeCredentialMode(v.credential_mode),
    max_concurrency: v.policy?.maxConcurrency ?? routingConfig?.concurrency?.default_max_per_account ?? 2,
    max_rpm: v.policy?.maxRpm ?? routingConfig?.concurrency?.default_max_rpm ?? 0,
  })),
})
accountQuota.loadVmQuotaOverrides(listVms(cfg.paths.project))
// Gate policy per plan (Pro / Max / default) reads the slot's profile fields.
accountQuota.setVmLookup((vmId) => getVm(cfg.paths.project, vmId))
// 「设为活跃」的槽位在调度时排在所有优先级之前。
setActiveVmResolver(() => getActiveVmId(cfg.paths.project))

const apiKeyStore = new ApiKeyStore({ dataDir: cfg.paths.data })
// 风险审计「惩罚」：按规则累计命中的 Key 被封禁，鉴权时拒绝（key-penalty.mjs）
const keyPenalties = new KeyPenaltyStore()
try {
  const health = apiKeyStore.secretHealth()
  if (health.unreadable > 0) {
    console.error(
      JSON.stringify({
        event: 'api-key-secret-mismatch',
        unreadable: health.unreadable,
        checked: health.checked,
        message:
          'Stored API keys were created under a different KIN_DB_SECRET and will all return 401. Pin KIN_DB_SECRET in .env (or keep data/.generated-secrets) and recreate the affected keys.',
      }),
    )
  }
} catch (e) {
  console.warn('[api-keys] secret health check failed', e?.message || e)
}
groupsRepo = new GroupsRepo()
const apiEndpointStore = new ApiEndpointStore({ dataDir: cfg.paths.data })
const apiScheduler = new ApiScheduler()
apiScheduler.reload(apiEndpointStore.listRaw())
const panelUsers = new PanelUserStore({ dataDir: cfg.paths.data, projectRoot: cfg.paths.project })
const plansStore = new PlanStore({ dataDir: cfg.paths.data })
// 套餐按账号套餐类型对齐:类型来自槽位 profile(Team 高级 / Team 标准 / Max 5x …)。
plansStore.setPlanTypeResolver((vmId) => vmPlanType(getVm(cfg.paths.project, vmId)))
try {
  panelUsers.bootstrapFromEnv(getPanelAdmin())
} catch (e) {
  console.warn('[panel-users] bootstrap failed', e?.message || e)
}
attachPanelAuth({
  authenticate: (username, password) => panelUsers.authenticate(username, password),
  lookupRole: (username) => panelUsers.getByUsername(username)?.role || null,
})
requestLog = new RequestLogStore({
  dataDir: cfg.paths.data,
  mode: process.env.KIN_REQUEST_LOG_MODE || routingConfig?.logging?.mode || 'normal',
})
if (routingConfig?.logging) {
  requestLog.setConfig({
    // Env wins at boot so e2e / ops can force off|debug. Panel PUT still hot-updates.
    mode: process.env.KIN_REQUEST_LOG_MODE || routingConfig.logging.mode,
    retainDays: routingConfig.logging.retain_days,
    debugRetainDays: routingConfig.logging.debug_retain_days,
    maxMb: routingConfig.logging.max_mb,
    mutedErrorClasses: routingConfig.logging.muted_error_classes,
  })
}
requestLog.onFinish((ev) => {
  const result = keyPenalties.observe(ev)
  if (result?.banned) {
    console.log(
      JSON.stringify({
        event: 'api-key-penalty-ban',
        key_id: result.rec.key_id,
        offenses: result.rec.offenses,
        banned_until: result.rec.banned_until,
        reason: result.rec.ban_reason,
        request_id: ev.request_id,
      }),
    )
  }
})
runAtActivation('request-log-cleanup', () => {
  try {
    requestLog.cleanup()
  } catch {}
  requestLog.startCleanupScheduler()
})

// Set once the cluster manager exists; node local rows probe through it.
let localEgressCluster = null
proxyPool = new ProxyPool({
  dataDir,
  // null = control plane; undefined = no such slot.
  vmNodeOf: (vmId) => {
    const vm = getVm(cfg.paths.project, vmId)
    return vm ? vm.node_id || null : undefined
  },
  localExitUrl: (nodeId) => nodeEgressProxyUrl(nodeId),
  localExitHealth: (nodeId) => {
    // Boot order: the first probe may run before the cluster is up. Unknown, not down.
    if (!localEgressCluster) return { ok: true, latency_ms: null }
    const node = localEgressCluster.get(nodeId)
    const state = node.link?.state || 'idle'
    if (state === 'ready') return { ok: true, latency_ms: node.health?.latency_ms ?? null }
    // Still dialling (boot, reconnect): no verdict; the link-state hook re-probes once it settles.
    if (state === 'idle' || state === 'connecting') return { pending: true, error: `node_link_${state}` }
    return { ok: false, error: `node_link_${state}` }
  },
  usesHostEgress: (vmId, proxyId) => {
    const vm = getVm(cfg.paths.project, vmId)
    return vm?.proxy?.id === proxyId && !vm.node_id && !usesHostCodexKernel(vm) && ['running', 'paused'].includes(vm.status)
  },
  onDisableVm: (vmId, reason, proxyId) => reconcileProxyScheduleHold(cfg.paths.project, vmId, proxyId, reason),
  onEnableVm: (vmId, _reason, proxyId) => reconcileProxyScheduleHold(cfg.paths.project, vmId, proxyId),
  egressCheck: (proxy) => proxyEgressReady(proxy, cfg.paths.project),
  repairEgress: (proxy, shouldStart) => ensureProxyEgress(cfg.paths.project, proxy, { shouldStart }),
})
// An upgrade replaces bin/ files; slots mounting data/run/slot-guest-bin must see the new ones.
// A blue/green standby has not refreshed bin/ yet: the exclusive pass does this after the sync.
function refreshGuestBin() {
  try {
    refreshSlotGuestBinDir(cfg.paths.project)
  } catch (err) {
    console.warn('[bootstrap] slot-guest-bin refresh failed:', err?.message || err)
  }
}
if (!STANDBY) refreshGuestBin()
runAtActivation('proxy-pool', () => proxyPool.startScheduler())

// 首次安装的出口池是空的，槽没有可绑出口就起不来。本机出口永远成立，先补上。
try {
  if (!proxyPool.snapshot().proxies?.length) {
    const seeded = proxyPool.ensureLocal()
    if (seeded.created) {
      void ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(seeded.proxy.id))
      console.log('[bootstrap] seeded local egress px-local')
    }
  }
} catch (e) {
  console.warn('[bootstrap] local egress seed failed', e?.message || e)
}

initPoolRuntime()
try {
  applyRoutingTierConcurrency(routingConfig.tiers, { preserveExisting: true })
} catch (e) {
  console.warn('[quota] apply tier concurrency failed', e?.message || e)
}

function accountForUsageProbe(vm) {
  const keys = [vm?.claude?.account_uuid, vm?.account_uuid, vm?.id].filter(Boolean)
  for (const key of keys) {
    try {
      const acc = accountQuota.repo.get(key)
      if (acc) return acc
    } catch {}
  }
  try {
    return accountQuota.repo.list().find((a) => a.vm_id === vm.id) || null
  } catch {
    return null
  }
}

const USAGE_ACTIVE_WINDOW_MS = 5 * 3600_000

/** Serving traffic within one 5h window, or still holding pinned conversations (#163). */
function usageProbeActive(vm, account) {
  if (!isClaudeVm(vm)) return false
  const id = account?.account_id || vm?.claude?.account_uuid || vm?.account_uuid || vm?.id
  const lastUsed = Number(poolScheduler?.lastUsed?.get?.(id) || runtimeRepo?.get?.(id)?.last_used_at || 0)
  if (lastUsed && Date.now() - lastUsed < USAGE_ACTIVE_WINDOW_MS) return true
  return (stickyRouter?.boundKeys?.({ accountId: id, vmId: vm?.id }) || []).length > 0
}

function attachSlotRuntime(vm) {
  const acc = accountForUsageProbe(vm)
  const keys = [acc?.account_id, vm?.claude?.account_uuid, vm?.account_uuid, vm?.id].filter(Boolean)
  for (const key of keys) {
    try {
      const rt = accountQuota.runtimeRepo?.get?.(key)
      if (rt) {
        return {
          ...vm,
          cooldown_until: rt.cooldown_until || 0,
          cooldown_reason: rt.cooldown_reason || null,
        }
      }
    } catch {}
  }
  return vm
}

healthMonitor = createHealthProbeMonitor({
  config: routingConfig.health_probe,
  listTargets: () => listVms(cfg.paths.project).map(attachSlotRuntime),
  runChat: (vm, real) =>
    runVmTestChat({
      projectRoot: cfg.paths.project,
      vmId: vm.id,
      // 槽位有白名单时，探针改问它允许的模型：白名单收窄槽位，探针跟着槽位走。
      model: probeModelFor(vm, real.model),
      prompt: real.prompt,
      max_tokens: real.max_tokens,
      timeoutMs: real.timeout_ms,
      personaMode: 'overwrite',
      baseUrl: `http://127.0.0.1:${cfg.port}`,
      apiKey: cfg.api_key,
      unofficial: false,
      extraHeaders: { [HEALTH_REAL_HEADER]: '1' },
    }),
})
const vmTestSchedule = new VmTestScheduleRunner({
  projectRoot: cfg.paths.project,
  settings: () => new SettingsRepo(),
  list: () => listVms(cfg.paths.project),
  runTest: (vmId, params) =>
    runVmTestChat({
      projectRoot: cfg.paths.project,
      vmId,
      ...params,
      baseUrl: `http://127.0.0.1:${cfg.port}`,
      apiKey: cfg.api_key,
      accountQuota,
    }),
  // #979 preheat gates: read the same Extra/official windows the scheduler
  // gates on, so a preheat never fires into a live window and never retries
  // a slot the pool already parked.
  windowState: (vmId) => {
    try {
      const vm = getVm(cfg.paths.project, vmId)
      if (!vm) return { hasCredential: false, schedulable: false, windowLive: false }
      const hasCredential = !!(vm.has_token || vm.claude?.has_access || vm.codex?.has_access)
      const schedulable = vm.schedulable !== false
      const acc = accountQuota
        ?.snapshot?.()
        .accounts?.find((row) => row.vm_id === vmId || row.account_id === (vm.claude?.account_uuid || vm.account_uuid))
      if (!acc) return { hasCredential, schedulable, windowLive: false }
      const w5 = acc.unified?.headers?.['5h'] || acc.unified?.['5h'] || {}
      const resetMs = parseResetMs(w5.reset)
      const windowLive =
        extraIsLiveOpen(w5) || (Number.isFinite(resetMs) && resetMs > Date.now() && Number(w5.utilization) > 0)
      return { hasCredential, schedulable, windowLive }
    } catch {
      return null
    }
  },
  nextWindowEnd: (vmId) => {
    try {
      const vm = getVm(cfg.paths.project, vmId)
      if (!vm) return null
      const acc = accountQuota
        ?.snapshot?.()
        .accounts?.find((row) => row.vm_id === vmId || row.account_id === (vm.claude?.account_uuid || vm.account_uuid))
      const w5 = acc?.unified?.headers?.['5h'] || acc?.unified?.['5h'] || {}
      const resetMs = parseResetMs(w5.reset)
      return Number.isFinite(resetMs) ? resetMs : null
    } catch {
      return null
    }
  },
})
credentialRefreshMonitor = createCredentialRefreshMonitor({
  config: normalizeCredentialRefreshConfig(routingConfig.credential_refresh),
  ensureLink: (vm) => ensureRemoteOfficialCredentialLink(vm),
  ensureLocalLink: (vm) => repairLocalCredentialLink(path.join(cfg.paths.project, 'vms', vm.id, 'cli-home')),
  listTargets: () =>
    listVms(cfg.paths.project).map((vm) => {
      let lastProbe = vm.last_probe || null
      try {
        const acc = accountQuota?.repo?.get?.(vm.account_uuid || vm.id)
        lastProbe = acc?.unified?.last_probe || acc?.last_probe || lastProbe
      } catch {}
      return { ...vm, last_probe: lastProbe }
    }),
  reviveOne: async (vm) => {
    const vmPath = path.join(cfg.paths.project, 'vms', `${vm.id}.json`)
    const homeDir = path.join(cfg.paths.project, 'vms', vm.id, 'cli-home')
    const exec = { vmId: vm.id, vmPath, homeDir, vm: getVm(cfg.paths.project, vm.id) || vm }
    if (!(await probeWorkerAttemptGuard(exec))) return { revived: false }
    const cleared = clearUpgradeRequired(vmPath)
    if (cleared) invalidateLiveCredentialCache()
    return { revived: cleared }
  },
  refreshOne: (vm) =>
    refreshWorkerCredentialForVm({
      vmId: vm.id,
      vmPath: path.join(cfg.paths.project, 'vms', `${vm.id}.json`),
      homeDir: path.join(cfg.paths.project, 'vms', vm.id, 'cli-home'),
      vm: getVm(cfg.paths.project, vm.id) || vm,
      force: false,
      skewMs: PROACTIVE_REFRESH_SKEW_MS,
    }),
})
function bootSlot(id) {
  return powerOnSlot({ projectRoot: cfg.paths.project, id, proxyPool, routing: routingConfig })
}
kernelWatchdog = createKernelWatchdog({
  config: routingConfig.kernel_watchdog,
  listTargets: () => listVms(cfg.paths.project),
  getRouting: () => routingConfig,
  homeDirFor: (vm) => path.join(cfg.paths.project, 'vms', vm.id, 'cli-home'),
  revive: (vm) => bootSlot(vm.id),
  healBridges: createSlotBridgeHealer({ projectRoot: cfg.paths.project }),
})

configureSlotCapacity(routingConfig.slot_capacity)
const slotCapacityReconciler = createSlotCapacityReconciler({
  projectRoot: cfg.paths.project,
  listTargets: () => listVms(cfg.paths.project),
  getRouting: () => routingConfig,
  // Every cluster node gets a host budget from its 30s health probe (MemTotal / MemAvailable).
  nodeMemory: (id) => {
    try {
      const health = clusterManager.get(id)?.health
      const total = Number(health?.host?.mem_total)
      const used = Number(health?.host?.mem_used)
      if (!(total > 0) || !Number.isFinite(used)) return null
      return { totalBytes: total, availableBytes: Math.max(0, total - used), at: Date.parse(health.checked_at) || 0 }
    } catch {
      return null
    }
  },
})

usageProbeMonitor = createUsageProbeMonitor({
  config: routingConfig.usage_probe,
  listTargets: () => listVms(cfg.paths.project),
  accountForVm: accountForUsageProbe,
  isActive: usageProbeActive,
  reconcile: (vm, account) => {
    const id = account?.account_id || vm?.claude?.account_uuid || vm?.account_uuid || vm?.id
    if (isCodexVm(vm)) {
      try {
        syncCodexQuotaSchedule(cfg.paths.project, getVm(cfg.paths.project, vm.id) || vm, {
          policy: routingConfig.codex?.quota,
        })
      } catch {}
      return
    }
    try {
      accountQuota.persistEffectiveWindows(id)
    } catch {}
    try {
      poolScheduler.syncQuotaSchedule(vm, account)
    } catch {}
  },
  probeOne: (vm) => panel.buildProbeOne({ cfg, accountQuota, id: vm.id, routingConfig }),
})
catalogMonitor = createCatalogMonitor({
  projectRoot: cfg.paths.project,
  codexCatalogVersion: () => routingConfig.codex?.catalog_client_version || 'auto',
  getApiEndpointStore: () => apiEndpointStore,
  cfg,
  log: (event) => console.log(JSON.stringify(event)),
})
// Codex / Antigravity slots: usage readings and the Codex reset-card auto-use
agentQuotaMonitor = createAgentQuotaMonitor({
  projectRoot: cfg.paths.project,
  listVms: () => listVms(cfg.paths.project),
  readVm: (id) => getVm(cfg.paths.project, id),
  queryOpenaiQuota,
  resetOpenaiQuota,
  refreshAgyQuota,
  refreshAgyModels,
  log: (event) => console.log(JSON.stringify(event)),
})
notifyMonitor = createNotifyMonitor({
  vmSnapshot: () => snapshotVmConnectivity(listVms(cfg.paths.project)),
  config: routingConfig.notify,
  baseUrl: cfg.base_url,
  snapshot: () =>
    panel.snapshotAccountPool({
      cfg,
      accountQuota,
      routingConfig,
      poolScheduler,
      proxyPool,
      requestLog,
    }),
})

// --- Daily plan-expiry report (notify channels; once per local day at the set hour) ---
const PLAN_EXPIRY_SENT_KEY = 'plan_expiry_report_sent_on'
function localClock(timeZone, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  )
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) }
}
async function sendPlanExpiryReport({ force = false } = {}) {
  const notify = normalizeNotifyConfig(routingConfig.notify)
  const cfgExpiry = notify.plan_expiry
  if (!force && !(notify.enabled && cfgExpiry.enabled)) return { ok: false, skipped: 'disabled' }
  if (!notifyChannelsReady(notify).any) return { ok: false, skipped: 'no_channel' }
  const report = plansStore.planExpiryReport({ usernameOf: (id) => panelUsers.getById(id)?.username || null })
  if (!report.length && !force) return { ok: true, skipped: 'no_plans' }
  const message = planExpiryNotifyMessage(report, { timeZone: cfgExpiry.timezone })
  const result = await dispatchNotify(notify, message)
  return { ok: result.ok, users: report.length, results: result.results }
}
/** 到期套餐自动回收(60s,随校准循环);回收后用户名下没有套餐的,请求按「套餐已到期」拦截。 */
function reclaimExpiredPlansTick() {
  try {
    const out = plansStore.reclaimExpiredPlans()
    for (const r of out) {
      console.log(
        JSON.stringify({
          event: 'plan-reclaimed',
          user_id: r.user_id,
          plans: r.plans.map((p) => p.name),
          blocked: r.blocked,
        }),
      )
    }
  } catch (e) {
    console.warn('[plan-expiry] reclaim failed', e?.message || e)
  }
}
async function planExpiryTick() {
  try {
    const notify = normalizeNotifyConfig(routingConfig.notify)
    if (!notify.enabled || !notify.plan_expiry.enabled) return
    const { day, hour } = localClock(notify.plan_expiry.timezone)
    if (hour < notify.plan_expiry.hour) return
    const settings = new SettingsRepo()
    if (settings.get(PLAN_EXPIRY_SENT_KEY, '') === day) return
    settings.set(PLAN_EXPIRY_SENT_KEY, day)
    const out = await sendPlanExpiryReport()
    console.log(JSON.stringify({ event: 'plan-expiry-report', day, ...out, results: undefined }))
  } catch (e) {
    console.warn('[plan-expiry] report failed', e?.message || e)
  }
}

// --- Local backup service (auto schedule default ON; no S3 by design) ---
const backupService = new BackupService({
  dataDir,
  projectRoot: cfg.paths.project,
  configDir: path.dirname(routingConfigPath),
})
backupService.onRestored((db) => {
  // A restore swaps the DatabaseSync instance and routing files. Rebuild every
  // holder before reporting success; otherwise requests keep stale snapshots
  // or silently write through statements owned by the closed connection.
  for (const store of [apiKeyStore, apiEndpointStore, panelUsers, plansStore, accountQuota, stickyRouter, proxyPool, requestLog]) {
    store.rebind(db)
  }
  groupsRepo = new GroupsRepo(db)
  apiScheduler.reload(apiEndpointStore.listRaw())

  routingConfig = loadRoutingConfig()
  migrateLegacyOpenAIPolicies(routingConfig)
  routingConfig.health_probe = normalizeHealthProbeConfig(routingConfig.health_probe)
  routingConfig.usage_probe = normalizeUsageProbeConfig(routingConfig.usage_probe)
  routingConfig.notify = normalizeNotifyConfig(routingConfig.notify)
  routingConfig.tiers = normalizeTiers(routingConfig.tiers, routingConfig.quota, routingConfig.concurrency)
  syncTierDefaultsIntoRouting()

  stickyRouter.reloadConfig(routingConfig)
  accountQuota.reloadConfig(routingConfig)
  accountQuota.loadVmQuotaOverrides(listVms(cfg.paths.project))
  requestLog.setConfig({
    mode: process.env.KIN_REQUEST_LOG_MODE || routingConfig.logging?.mode,
    retainDays: routingConfig.logging?.retain_days,
    debugRetainDays: routingConfig.logging?.debug_retain_days,
    maxMb: routingConfig.logging?.max_mb,
    mutedErrorClasses: routingConfig.logging?.muted_error_classes,
  })
  healthMonitor?.setConfig(routingConfig.health_probe)
  credentialRefreshMonitor?.setConfig(normalizeCredentialRefreshConfig(routingConfig.credential_refresh))
  kernelWatchdog?.setConfig(normalizeKernelWatchdogConfig(routingConfig.kernel_watchdog))
  configureSlotCapacity(routingConfig.slot_capacity)
  usageProbeMonitor?.setConfig(routingConfig.usage_probe)
  notifyMonitor?.setConfig(routingConfig.notify)

  initPoolRuntime()
  reloadActiveVm(cfg)
  vmTestSchedule.reload()
})
// A just-activated leader waits for the draining controller to exit before its catch-up backup:
// that one may still be mid-run, and two full snapshots of a large DB would run side by side.
runAtActivation('backup', () =>
  deferUntilExclusive('backup', () => {
    void backupService.cleanStaging()
    backupService.startScheduler()
  }),
)

const stats = {
  requests: 0,
  passthrough: 0,
  convert: 0,
  rewrite: 0,
  stream: 0,
  errors: 0,
  by_route: {},
}

function credentialRefreshClass(result) {
  return classifyCredentialRefresh(result)
}

function publicCredentialRefreshResult(vmId, result, { force = false } = {}) {
  const refreshClass = credentialRefreshClass(result)
  const credential = result?.credential || {}
  const out = {
    ok: !!result?.ok,
    vm_id: vmId,
    refresh_owner: 'go-slot-worker',
    proxy_required: true,
    force: !!force,
    refreshed: !!result?.refreshed,
    shared: !!result?.shared,
    refresh_class: refreshClass,
    credential: {
      has_access: !!credential.has_access,
      has_refresh: !!credential.has_refresh,
      needs_refresh: !!credential.needs_refresh,
      expires_at: credential.expires_at ?? null,
      ttl_seconds: credential.ttl_seconds ?? null,
      generation: credential.generation ?? null,
    },
  }
  if (!result?.ok) {
    const derived = refreshErrorCodeOf(result)
    const code = derived === 'worker_upgrade_required' ? derived : result?.error?.code || 'credential_refresh_failed'
    out.error = {
      code,
      message:
        code === 'refresh_outcome_unknown'
          ? 'An earlier refresh with this credential has no recorded result; re-authorize the slot'
          : code === 'worker_upgrade_required'
            ? 'The slot worker cannot guard refresh retries; update kin-worker on this node'
            : refreshClass === 'fatal'
              ? 'OAuth credential was rejected'
              : refreshClass === 'retryable'
                ? 'OAuth credential refresh is temporarily unavailable'
                : 'OAuth credential refresh failed',
    }
  }
  return out
}

async function refreshWorkerCredentialForVm({ vmId, vmPath, homeDir, vm, force = false, skewMs }) {
  // Host RefreshIfNeeded is the credential writer. Slot workers only read AT.
  const result = await ensureWorkerCredential({ vmId, vm, homeDir }, { force: !!force, ...(skewMs ? { skewMs } : {}) })

  const published = publicCredentialRefreshResult(vmId, result, { force })
  if (result.ok) {
    try {
      mirrorWorkerCredentialsToVm(vmPath, homeDir, { acceptLiveGrant: true })
    } catch {}
    try {
      invalidateLiveCredentialCache()
    } catch {}
    try {
      const accountId = vm?.claude?.account_uuid || vmId
      accountQuota.clearGrantRevokeLeftover(accountId)
      poolScheduler?.clearAuthCooldownFor?.(vmId, accountId)
      poolScheduler?.clearGrantRevokeCooldownFor?.(vmId, accountId)
    } catch {}
  } else if (published.refresh_class !== 'retryable') {
    try {
      markVmRefreshError(vmPath, result)
    } catch {}
    try {
      invalidateLiveCredentialCache()
    } catch {}
  }
  return published
}

const { json, writeSSEHeaders, readBody, readRawBody } = createRespond(cfg, {
  tcpNodelay: () => routingConfig?.inference?.tcp_nodelay !== false,
})

function rejectAuth(req, res, error) {
  req.authError = {
    code: error?.body?.error?.code || ErrorCode.INVALID_API_KEY,
    message: error?.body?.error?.message || 'Invalid credentials',
    status: error?.status || 401,
  }
  if (error?.headers) {
    for (const [header, value] of Object.entries(error.headers)) {
      if (value != null) res.setHeader?.(header, value)
    }
  }
  json(res, error.status, error.body)
  return false
}

/** `keyGate: false` (key self-service) skips the managed key's quota / RPM / concurrency gate. */
function requireAuth(req, res, { keyGate = true } = {}) {
  req.presentedApiKey = extractApiKey(req)
  const token = extractPanelToken(req) || req.presentedApiKey
  if (!token) {
    return rejectAuth(
      req,
      res,
      makeError({
        type: ErrorType.AUTH,
        code: ErrorCode.MISSING_API_KEY,
        message: 'Missing credentials. Login at /api/panel/login or provide Authorization Bearer token.',
        status: 401,
      }),
    )
  }
  // Panel session
  const session = verifyPanelSession(token)
  if (session) {
    if (!allowPanelRate('panel:' + session.user)) {
      return rejectAuth(
        req,
        res,
        makeError({
          type: ErrorType.RATE_LIMIT,
          code: ErrorCode.GATEWAY_RATE_LIMIT,
          message: 'Gateway rate limit exceeded. Retry later.',
          status: 429,
        }),
      )
    }
    req.panelUser = session.user
    req.panelRole = session.role || panelUsers.getByUsername(session.user)?.role || 'user'
    const rec = panelUsers.getByUsername(session.user)
    req.panelUserId = rec?.id || null
    return true
  }
  // Master env API key — unlimited admin unless KIN_RATE_CAP is explicitly configured
  if (timingSafeEqualStr(token, cfg.api_key)) {
    if (cfg.limits.rate_capacity_explicit && !allowRate(token)) {
      return rejectAuth(
        req,
        res,
        makeError({
          type: ErrorType.RATE_LIMIT,
          code: ErrorCode.GATEWAY_RATE_LIMIT,
          message: 'Gateway rate limit exceeded. Retry later.',
          status: 429,
        }),
      )
    }
    req.apiKeyKind = 'master'
    req.panelRole = 'admin'
    req.panelUser = 'master'
    return true
  }

  // Authenticate with the managed key store when the master key did not match.
  const managed = apiKeyStore.authenticate(token)
  if (!managed.ok) {
    return rejectAuth(
      req,
      res,
      makeError({
        type: ErrorType.AUTH,
        code: ErrorCode.INVALID_API_KEY,
        message: 'Invalid credentials',
        status: 401,
      }),
    )
  }
  // The key is on the request before its gate runs: a request the gate turns
  // away (quota, RPM, concurrency) is still the key's, and its usage log row
  // must name the key and its owner, not look like anonymous traffic.
  req.apiKeyKind = 'managed'
  req.apiKeyRecord = managed.record
  // 风险审计「惩罚」封禁的 Key：先于额度和并发，不选号、不发往上游
  const ban = keyGate ? keyPenalties.activeBan(managed.record.id) : null
  if (ban) {
    return rejectAuth(req, res, makeKeyBanError(ban))
  }
  const gate = keyGate ? apiKeyStore.canAccept(managed.record) : { ok: true }
  if (!gate.ok) {
    return rejectAuth(req, res, makeApiKeyGateError(gate))
  }
  return true
}

function fetchWorkerModels(opts = {}) {
  const mappingKeys = Object.keys(routingConfig?.codex?.model_mappings || {})
  const signedIn = listVms(cfg.paths.project).filter((vm) => vm?.has_token)
  const available = {
    claude: signedIn.some((vm) => isClaudeVm(vm)),
    gpt: signedIn.some((vm) => isCodexVm(vm)),
    google: signedIn.some((vm) => isAgyVm(vm)),
  }
  const agyModels = [...new Set(signedIn.filter((vm) => isAgyVm(vm)).flatMap((vm) => vm.agy_models || []))]
  const codexModels = [
    ...new Set(
      signedIn
        .filter((vm) => isCodexVm(vm) && vm.agent === 'codex')
        .flatMap((vm) => (vm.agent_models || []).map((m) => m.id)),
    ),
  ]
  return gatewayModelCatalog({ ...opts, mappingKeys, available, agyModels, codexModels })
}

const importCommit = createImportCommit({
  cfg,
  routingConfigPath,
  getRoutingConfig: () => routingConfig,
  get routingConfig() {
    return routingConfig
  },
  get accountQuota() {
    return accountQuota
  },
  get poolScheduler() {
    return poolScheduler
  },
  get proxyPool() {
    return proxyPool
  },
  applyVmConcurrency,
})

const { requireSlotProxy } = importCommit
// A newly signed-in or imported account brings its own model list: load it
// right away instead of waiting for the periodic sync.
const commitImportedOauth = withCatalogSyncOnLogin(importCommit.commitImportedOauth, {
  projectRoot: cfg.paths.project,
  log: (event) => console.log(JSON.stringify(event)),
})

const handleKeySelf = createKeySelfHandler({
  json,
  requireAuth,
  apiKeyStore,
  getUsageLogs: () => requestLog.repo,
  plansStore,
})

// 公开的「Key 用量查询」页（/console#/apikeylogs）：凭 Key 看这个 Key 自己的统计和日志；
// 同一 IP 输错 3 次封这个页面 24 小时（key-logs.mjs）。
const keyLogsGuard = new KeyLogsGuard()
const handleKeyLogs = createKeyLogsHandler({
  json,
  apiKeyStore,
  keyPenalties,
  guard: keyLogsGuard,
  isMasterKey: (token) => Boolean(cfg.api_key) && timingSafeEqualStr(token, cfg.api_key),
  secret: process.env.KIN_DB_SECRET || cfg.api_key,
  getUsageLogs: () => requestLog.repo,
  dashboard: { getOrLoad: (...args) => getCacheRuntime().dashboard.getOrLoad(...args) },
  log: (event) => console.log(JSON.stringify(event)),
})

/**
 * 套餐门控(计费端点专用,鉴权后、拿到 model 时调用):用户名下多套餐按绑定
 * 顺序排队,第一个适用窗口有剩余的套餐归属本次请求;全部打满返回 402 错误体。
 */
function planQuotaGate(userId, model, keyRecord = null) {
  const all = plansStore.listUserPlans(userId, { includeExpired: true })
  let plans = all.filter((plan) => !plan.expired)
  const bound = parseKeyPlanIds(keyRecord?.plan_ids)
  // Plans were assigned but every one has expired (or was already reclaimed by the
  // expiry sweep): no quota, not unlimited.
  if ((all.length && !plans.length) || (!all.length && plansStore.isPlanLapsed(userId))) {
    const gate = makePlanGateErrorBody({ message: '套餐已到期', limit_type: 'plan_expired', mode: null, remaining: 0 })
    return { ok: false, status: gate.status, body: gate.body, message: '套餐已到期', limit_type: 'plan_expired' }
  }
  // No plans = unlimited, but only for a key that is not tied to plans: a key
  // bound to plans the user no longer has must not gain access when the last
  // plan is taken away (it already gets plan_unbound while any other plan remains).
  if (!plans.length && !bound.length) return { ok: true, plan: null }
  // A key bound to some of the user's plans draws only on those, still in the
  // user's order (one plan per request, so nothing is charged twice).
  plans = plansForKey(plans, bound)
  if (!plans.length) {
    const gate = makePlanGateErrorBody({ message: '当前额度不足', limit_type: 'plan_unbound', mode: null, remaining: 0 })
    return { ok: false, status: gate.status, body: gate.body, message: '当前额度不足', limit_type: 'plan_unbound' }
  }
  const decision = assertPlanAvailable(plans, userId, {
    model,
    usageRepo: requestLog.repo,
    accountsRepo: accountQuota.repo,
    plansRepo: plansStore,
  })
  if (decision.ok) return decision
  const gate = makePlanGateErrorBody(decision)
  return { ok: false, status: gate.status, body: gate.body, message: decision.message, limit_type: decision.limit_type }
}
/**
 * 套餐 auto 窗口校准循环(60s):记录被对齐账号的官方用量读数并重算总额。2.0 下
 * 官方用量只在按需探测时刷新,所以账号有网关新请求、读数又超过 4 分钟时,后台
 * 补一次官方用量探测(单飞),让「分阶段增量反推」有足够密的读数。
 */
const PLAN_CALIBRATION_TICK_MS = 60_000
const PLAN_CALIBRATION_PROBE_GAP_MS = 4 * 60_000
const planCalibrationProbing = new Set()
function accountReadingMs(account) {
  const u = account?.unified || {}
  const ts = [u.headers?.sampled_at, u.official?.updated_at, u.last_probe?.at].map((v) => Date.parse(v || '')).filter(Number.isFinite)
  return ts.length ? Math.max(...ts) : 0
}
// Estimator rule revisions: rebuild every total from stored readings once per
// revision (v2: no 0% window-start anchor for an account first seen mid-window;
// v3: crossing-point weighted Theil–Sen + upper quartile, plans align to account
// plan types instead of single accounts; v4: per-account median, then the lowest
// account of the type — not every account reaches the high totals; v5: the
// window start counts as 0% when the slot's logs cover it, readings before the
// first log are dropped; v6: segments overlapped by a failed unbilled request,
// or rising ≥2pp while the gateway ran nothing, are cut out before the fit,
// windows with a contradictory reset are skipped, and the type total is the
// median account instead of the lowest).
const PLAN_CALIBRATION_RULE = 6
const PLAN_CALIBRATION_RULE_KEY = 'plan_calibration_rule'
let planCalibrationRuleChecked = false
function rebuildPlanCalibrationsOnce() {
  if (planCalibrationRuleChecked) return
  planCalibrationRuleChecked = true
  try {
    const settings = new SettingsRepo()
    if (Number(settings.get(PLAN_CALIBRATION_RULE_KEY, 0)) >= PLAN_CALIBRATION_RULE) return
    const migrated = plansStore.migrateAlignToTypes(accountQuota.repo)
    let rebuilt = 0
    for (const account of accountQuota.repo.list?.() || []) {
      if (!account?.vm_id) continue
      plansStore.rebuildCalibration(account, { usageRepo: requestLog.repo })
      rebuilt += 1
    }
    const types = [...plansStore.planTypes(accountQuota.repo).keys()]
    for (const type of types) {
      plansStore.rebuildTypeCalibration(type, { accountsRepo: accountQuota.repo, usageRepo: requestLog.repo })
    }
    settings.set(PLAN_CALIBRATION_RULE_KEY, PLAN_CALIBRATION_RULE)
    console.log(
      JSON.stringify({ event: 'plan-calibration-rebuilt', rule: PLAN_CALIBRATION_RULE, accounts: rebuilt, types, migrated_windows: migrated }),
    )
  } catch (e) {
    planCalibrationRuleChecked = false
    console.warn('[plan-calibration] rebuild failed', e?.message || e)
  }
}
/** 套餐类型推算的全量重算间隔(账号换了类型、新增 / 删除账号也会跟上)。 */
const PLAN_TYPE_REBUILD_MS = 10 * 60_000
let planTypesRebuiltAt = 0
function rebuildPlanType(type) {
  try {
    plansStore.rebuildTypeCalibration(type, { accountsRepo: accountQuota.repo, usageRepo: requestLog.repo })
  } catch (e) {
    console.warn('[plan-calibration] type rebuild failed', type, e?.message || e)
  }
}
function planCalibrationTick(now = Date.now()) {
  rebuildPlanCalibrationsOnce()
  const alignedTypes = plansStore.alignedTypes()
  const legacy = plansStore.alignedAccountIds()
  const dirty = new Set()
  // 记录所有账号的读数(同类账号的读数一起推算套餐类型的总额)。
  for (const account of accountQuota.repo.list?.() || []) {
    if (!account?.vm_id) continue
    const type = plansStore.planTypeOfAccount(account)
    try {
      if (plansStore.observeAccount(account, { usageRepo: requestLog.repo, now }) && type) dirty.add(type)
    } catch (e) {
      console.warn('[plan-calibration] observe failed', account.account_id, e?.message || e)
    }
    // 只给套餐依赖的账号补官方用量探测(不耗 token,但仍是一次 CLI 运行)。
    if (!(type && alignedTypes.has(type)) && !legacy.has(account.account_id)) continue
    const readAt = accountReadingMs(account)
    const activeAt = requestLog.repo?.lastVmActivityMs?.(account.vm_id) || 0
    if (activeAt <= readAt || now - readAt < PLAN_CALIBRATION_PROBE_GAP_MS) continue
    if (planCalibrationProbing.has(account.vm_id)) continue
    planCalibrationProbing.add(account.vm_id)
    const accountId = account.account_id
    Promise.resolve(panel.buildProbeOne({ cfg, accountQuota, id: account.vm_id, routingConfig }))
      .then(() => {
        const fresh = accountQuota.repo.get(accountId)
        if (fresh && plansStore.observeAccount(fresh, { usageRepo: requestLog.repo }) && type) rebuildPlanType(type)
      })
      .catch((e) => console.warn('[plan-calibration] usage probe failed', account.vm_id, e?.message || e))
      .finally(() => planCalibrationProbing.delete(account.vm_id))
  }
  const full = now - planTypesRebuiltAt >= PLAN_TYPE_REBUILD_MS
  if (full) planTypesRebuiltAt = now
  for (const type of full ? plansStore.planTypes(accountQuota.repo).keys() : dirty) rebuildPlanType(type)
}
const { handleProtocol, handleSearch, handleImages } = createHandleProtocol({
  checkPlanQuota: planQuotaGate,
  json,
  writeSSEHeaders,
  readBody,
  requireAuth,
  cfg,
  requestLog,
  stickyRouter,
  accountQuota,
  apiKeyStore,
  apiScheduler,
  apiEndpointStore,
  stats,
  routingConfigPath,
  getRoutingConfig: () => routingConfig,
  get routingConfig() {
    return routingConfig
  },
  getHealthMonitor: () => healthMonitor,
  get healthMonitor() {
    return healthMonitor
  },
  getFailoverRunner: () => failoverRunner,
  get failoverRunner() {
    return failoverRunner
  },
  getPoolScheduler: () => poolScheduler,
  get poolScheduler() {
    return poolScheduler
  },
  get groupsRepo() {
    return groupsRepo
  },
})

const responsesWs = createResponsesWsHandler({
  handleProtocol,
  requireAuth,
  json,
  getRouting: () => routingConfig,
  maxBodyBytes: cfg.limits.max_body_bytes,
})

/**
 * One local egress row per VPS: rows for current nodes, and slots still on
 * another machine's row (the shared px-local before per-node rows) move onto
 * their own node's row, with the slot's recorded proxy rewritten to match.
 */
function syncNodeLocalEgress() {
  try {
    proxyPool.syncLocalNodes(clusterManager.list().map((node) => node.id))
    for (const move of proxyPool.adoptNodeLocalBindings()) {
      bindVmProxy(cfg.paths.project, move.vm_id, proxyPool.getProxyByIdWithAuth(move.to))
      console.log(`[local-egress] ${move.vm_id}: ${move.from} -> ${move.to}`)
    }
  } catch (e) {
    console.warn('[local-egress] node sync failed', e?.message || e)
  }
}

const clusterManager = new ClusterManager({
  repo: new ClusterNodesRepo(),
  dataDir,
  gateBin: process.env.KIN_CLUSTER_GATE_BIN || path.join(cfg.paths.project, 'bin', 'kin-slot-gate'),
  listen: { host: cfg.host, port: cfg.port },
  vmsOnNode: (nodeId) => listVms(cfg.paths.project).filter((vm) => vm.node_id === nodeId),
  assertNodeEditable: (nodeId) => {
    const busy = listVms(cfg.paths.project).some(
      (vm) =>
        vm.node_id === nodeId &&
        (Number(poolScheduler?.vmInflight?.get(vm.id) || 0) > 0 ||
          vmLockBusy(path.join(cfg.paths.project, 'vms', `${vm.id}.json`))),
    )
    if (busy || nodeImageBuildRunning(nodeId)) {
      throw new ClusterError(409, 'node_in_use', '节点仍有进行中的请求、虚拟机操作或镜像构建，请完成后重试')
    }
  },
  onNodesChanged: () => syncNodeLocalEgress(),
  // A node's local row follows its link: re-probe as soon as the link settles.
  onLinkState: (nodeId, state) => {
    if (state === 'ready' || state === 'error' || state === 'backoff') {
      proxyPool.probeLocalNode(nodeId).catch(() => {})
    }
    // Slot image tags change with every control-plane upgrade: rebuild what is missing now,
    // not when the first slot lands there.
    if (state === 'ready') warmNodeSlotImages(nodeId)
  },
})
localEgressCluster = clusterManager
bindPlacement({ manager: clusterManager, projectRoot: cfg.paths.project })
await startNodeEgressSocks({ clientFor: (nodeId) => clusterManager.client(nodeId) })
if (STANDBY) {
  clusterManager.prewarmLinks()
  // Hash the slot image payloads now (read-only CPU). Otherwise the new leader does it on the event loop
  // as each node link comes up after activation (warmNodeSlotImages), stalling requests for seconds.
  // `standby-warm` tells the deploy that activating now costs the first requests nothing.
  setImmediate(async () => {
    const startedAt = Date.now()
    for (const kernel of Object.keys(OS_CATALOG)) {
      try {
        slotImageSpec(cfg.paths.project, kernel)
      } catch {}
      await new Promise((resolve) => setImmediate(resolve))
    }
    const links = await clusterManager.prewarmReady({ timeoutMs: 20_000 })
    console.log(JSON.stringify({ event: 'standby-warm', ms: Date.now() - startedAt, links }))
  })
}
runAtActivation('cluster', () => {
  clusterManager.start()
  return clusterManager.restoreSlotRelays()
})
// Live memory pressure per machine: new conversations avoid hosts low on MemAvailable (overcommit guard).
const hostMemoryPressure = installHostMemoryPressure(
  createHostMemoryPressure({
    getConfig: () => routingConfig.host_memory_pressure,
    listNodes: () => clusterManager.list().map((node) => node.id),
    readNode: (id) => clusterManager.nodeHostMemory(id),
  }),
)
runAtActivation('host-memory', () => hostMemoryPressure.start())
async function syncBootEgress() {
  syncNodeLocalEgress()
  if (proxyPool.snapshot().config.ipv6_enabled !== true) {
    const exits = await syncIpv6ProxyEgress(cfg.paths.project, proxyPool)
    for (const exit of exits.filter((item) => !item.ok)) {
      console.warn('[ipv6-policy] exit not blocked', exit.vm_id || exit.proxy_id, exit.error)
    }
  }
}
if (STANDBY) runAtActivation('egress-sync', syncBootEgress)
else await syncBootEgress()
const clusterRoutes = createClusterRoutes({ manager: clusterManager, json, readBody, ok: panel.ok })
const slotShell = createSlotShell({
  projectRoot: cfg.paths.project,
  importOauth: commitImportedOauth,
})
const slotDesktop = createSlotDesktop({ projectRoot: cfg.paths.project })
for (const vm of listVms(cfg.paths.project)) {
  if (!isClaudeVm(vm)) continue
  try {
    stripWorkerCredentialEmail(path.join(cfg.paths.project, 'vms', vm.id, 'cli-home'))
  } catch (error) {
    console.warn('[credential-email-strip]', vm.id, error?.message || error)
  }
}

const integrationTokenStore = new IntegrationTokenStore()
const handlePanel = createPanelHandler({
  sendPlanExpiryReport: (opts) => sendPlanExpiryReport(opts),
  getDb,
  integrationTokenStore,
  json,
  writeSSEHeaders,
  readBody,
  readRawBody,
  requireAuth,
  cfg,
  routingConfigPath,
  get routingConfig() {
    return routingConfig
  },
  set routingConfig(v) {
    routingConfig = v
  },
  stickyRouter,
  accountQuota,
  get poolScheduler() {
    return poolScheduler
  },
  get healthMonitor() {
    return healthMonitor
  },
  get usageProbeMonitor() {
    return usageProbeMonitor
  },
  get notifyMonitor() {
    return notifyMonitor
  },
  get kernelWatchdog() {
    return kernelWatchdog
  },
  get runtimeRepo() {
    return runtimeRepo
  },
  get groupsRepo() {
    return groupsRepo
  },
  getAttemptsRepo: () => attemptsRepo,
  get attemptsRepo() {
    return attemptsRepo
  },
  get proxyPool() {
    return proxyPool
  },
  apiKeyStore,
  keyPenalties,
  keyLogsGuard,
  apiEndpointStore,
  apiScheduler,
  panelUsers,
  plansStore,
  requestLog,
  vmTestSchedule,
  backupService,
  stats,
  persistRoutingPatch,
  applyVmConcurrency,
  applyVmRpm,
  applyVmSessionSlots,
  applyVmMaxSessions,
  inheritVmScheduling,
  applyVmQuotaOverride,
  initPoolRuntime,
  poolSchedulerConfig,
  commitImportedOauth,
  requireSlotProxy,
  refreshWorkerCredentialForVm,
  fetchWorkerModels,
  clusterRoutes,
  clusterManager,
  slotShell,
  slotDesktop,
})
const handleIntegration = createIntegrationHandler({
  tokenStore: integrationTokenStore,
  handlePanel,
  json,
  readBody,
})

// Timers started in the leader-only background block; stopped at handover or on server close.
const leaderStoppers = []
function onLeaderStop(fn) {
  leaderStoppers.push(fn)
}
let leaderJobsStopped = false
function stopLeaderJobs() {
  if (leaderJobsStopped) return
  leaderJobsStopped = true
  for (const fn of leaderStoppers.splice(0)) {
    try {
      fn()
    } catch {}
  }
  try {
    vmTestSchedule.stop()
  } catch {}
  try {
    backupService.stopScheduler()
    void backupService.abortRunning()
  } catch {}
  try {
    proxyPool.stopScheduler()
  } catch {}
  try {
    healthMonitor?.stop?.()
  } catch {}
  try {
    credentialRefreshMonitor?.stop?.()
  } catch {}
  try {
    kernelWatchdog?.stop?.()
    slotCapacityReconciler.stop()
  } catch {}
  try {
    hostMemoryPressure?.stop?.()
  } catch {}
  try {
    usageProbeMonitor?.stop?.()
  } catch {}
  try {
    catalogMonitor?.stop?.()
  } catch {}
  try {
    agentQuotaMonitor?.stop?.()
  } catch {}
  try {
    notifyMonitor?.stop?.()
  } catch {}
}

// Blue/green step 2 (SIGUSR1): stop every leader job and hand the data-dir lock to the standby.
// The listener stays open, so requests arriving before haproxy switches over are still served.
async function handoverLeadership() {
  // Only a blue/green controller has a successor; a plain one would stop its jobs and drop the lock for nobody.
  if (!BLUEGREEN) {
    console.warn('[handover] SIGUSR1 ignored: not started as a blue/green controller (KIN_STANDBY=1)')
    return false
  }
  if (handoverRole() !== 'leader' || !standbyActive) return false
  stopLeaderJobs()
  setHandoverRole('draining')
  // Publish our live load first, so the new leader counts it from its first scheduling decision.
  try {
    foreignLoadWriter = startLoadWriter({
      file: foreignLoadPath(dataDir),
      read: () => exportLiveLoad({ scheduler: poolScheduler, accountQuota, apiKeys: apiKeyStore }),
    })
  } catch (e) {
    console.warn('[handover] foreign load writer failed', e?.message || e)
  }
  const unlocked = await controlPlaneFlock(['-u'])
  endPanelStreams()
  console.log(
    JSON.stringify({
      event: 'handover-released',
      ok: unlocked.status === 0,
      inflight: gracefulShutdown.getActiveCount(),
    }),
  )
  return unlocked.status === 0
}

// Panel live streams (/api/panel/pool/stream) never end on their own. A controller that is handing over or
// shutting down ends them, so an open panel tab does not hold the drain for its whole timeout; the browser
// reconnects (through haproxy, to the leader) and polls meanwhile.
const panelStreams = new Set()
function endPanelStreams() {
  for (const res of panelStreams) {
    try {
      res.end()
    } catch {}
  }
  panelStreams.clear()
}

const gracefulShutdown = createGracefulShutdown({
  // A backup worker stuck in VACUUM INTO keeps process.exit() waiting on its thread; the database is
  // closed by now and the snapshot is a scratch copy, so after a short grace exit hard.
  exit: (code) => {
    const deadline = Date.now() + 5_000
    const tick = () => {
      if (!backupService.busy) return process.exit(code)
      if (Date.now() > deadline) {
        console.warn('[shutdown] backup worker still busy; forcing exit')
        return process.kill(process.pid, 'SIGKILL')
      }
      setTimeout(tick, 100)
    }
    tick()
  },
  beforeDrain: async () => {
    endPanelStreams()
    // A handed-over controller keeps recording usage for the streams it is still finishing.
    if (handoverRole() !== 'draining') installJevUsageRecorder(null)
    stopLeaderJobs()
  },
  afterDrain: async () => {
    foreignLoadWriter?.stop()
    await delay(0, undefined, { ref: false })
    try {
      stopVmWatch()
    } catch {}
    try {
      stopAllRustKernels()
    } catch {}
    try {
      // After a handover the relay socket paths belong to the new leader: close ours, leave the files.
      await clusterManager.stop({ unlink: handoverRole() !== 'draining' })
    } catch {}
    try {
      await closeDatabaseAsync()
    } catch {}
  },
})

const server = http.createServer(async (req, res) => {
  try {
    res.req = req
    const url = parseRequestUrl(req)
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeadersForRequest(req))
      return res.end()
    }

    if (!url) {
      return json(res, 400, { error: { message: 'Invalid URL', type: 'invalid_request' } })
    }
    const p = url.pathname
    const role = handoverRole()
    if (role !== 'leader' && (p === '/health' || p === '/healthz')) {
      // haproxy keeps a standby/draining server out of rotation by state, not by health.
      if (!(role === 'draining' && gracefulShutdown.isShuttingDown())) return json(res, 200, { status: 'ok', role })
    }
    if (
      role === 'standby' ||
      (role === 'draining' &&
        (p.startsWith('/admin') || p.startsWith('/api/panel') || p.startsWith('/api/integration')))
    ) {
      // Admin writes go only to the leader; a standby serves nothing until it holds the lock.
      res.setHeader('Connection', 'close')
      return json(res, 503, {
        error: {
          type: 'overloaded_error',
          code: role === 'standby' ? CONTROLLER_STANDBY : CONTROLLER_DRAINING,
          message: 'Gateway is switching versions; retry shortly',
        },
      })
    }
    if (
      p === '/api/panel/pool/stream' ||
      (p.startsWith('/api/panel/') && String(req.headers.accept || '').includes('text/event-stream'))
    ) {
      panelStreams.add(res)
      res.once('close', () => panelStreams.delete(res))
    }
    if (gracefulShutdown.isShuttingDown()) {
      res.setHeader('Connection', 'close')
      if (p === '/health' || p === '/healthz') {
        return json(res, 503, { status: 'shutting_down' })
      }
      return json(res, 503, {
        error: {
          type: 'overloaded_error',
          code: 'server_shutting_down',
          message: 'Gateway is shutting down; retry shortly',
        },
      })
    }
    gracefulShutdown.trackRequest(req, res)

    if (isTelemetryPath(p)) {
      return json(res, 200, telemetryInterceptResponse(p))
    }

    if (
      backupService.isRestoring &&
      (p.startsWith('/v1/') ||
        p.startsWith('/v1beta/') ||
        p === '/messages' ||
        p === '/chat/completions' ||
        p === '/responses')
    ) {
      return json(
        res,
        503,
        makeError({
          type: ErrorType.OVERLOADED,
          code: 'restore_in_progress',
          message: 'Gateway is restoring from backup; retry shortly',
          status: 503,
        }).body,
      )
    }

    if (p.startsWith(KEYLOGS_PREFIX)) {
      return await handleKeyLogs(req, res, url)
    }

    if (p.startsWith('/api/integration')) {
      const handled = await handleIntegration(req, res, url)
      if (handled !== false) return
    }

    if (p.startsWith('/admin') || p.startsWith('/api/panel')) {
      const handled = await handlePanel(req, res, url)
      if (handled !== false) return
    }

    if (req.method === 'GET' && tryServeWebDist(res, cfg.paths.project, p)) return
    if (req.method === 'GET' && isConsoleEntry(p)) {
      return json(res, 404, { error: { message: 'console not found; run pnpm -C web build' } })
    }

    // Liveness check: no authentication or inference.
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/healthz') {
      if (req.method === 'HEAD') {
        res.writeHead(200)
        return res.end()
      }
      return json(res, 200, { status: 'ok' })
    }

    if (req.method === 'GET' && (p === '/' || p === '/health')) {
      return json(res, 200, {
        status: 'ok',
        service: 'kin-gateway',
        base_url: cfg.base_url,
        rewrite: cfg.rewrite.enabled ? 'on' : 'off',
        intercept_rules: cfg.intercept.rules.length,
        active_vm: getActiveVmId(cfg.paths.project),
        features: featuresNow(),
        capabilities: GATEWAY_CAPABILITIES,
        limitations: LIMITATIONS,
        stats,
        health_probe: healthMonitor?.getSnapshot?.() || null,
        api_kernel: {
          ...apiKernelSnapshot(cfg),
          endpoints: apiEndpointStore.listRaw().filter((ep) => !ep.disabled).length,
        },
      })
    }

    if (req.method === 'GET' && p === '/v1/meta') {
      return json(res, 200, {
        base_url: cfg.base_url,
        rewrite_default: cfg.rewrite.enabled,
        features: featuresNow(),
        capabilities: GATEWAY_CAPABILITIES,
        limitations: LIMITATIONS,
        endpoints: {
          chat_completions: '/v1/chat/completions',
          responses: '/v1/responses',
          messages: '/v1/messages',
          usage: '/v1/usage',
          me_quota: '/v1/me/quota',
          me_usage: '/v1/me/usage',
          models: '/v1/models',
          intercept_rules: '/admin/intercept/rules',
        },
        vm: { id: cfg.vm.id, email: cfg.vm.email },
      })
    }

    const singleModelGet = req.method === 'GET' ? /^\/(?:v1\/)?models\/([^/]+)$/.exec(p)?.[1] || null : null
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models' || Boolean(singleModelGet))) {
      if (!requireAuth(req, res)) return
      const groupType = keyScopeFromRequest(req).group_type
      const backend = resolveInferenceBackend(req)
      const apiScopeForModels = apiScheduleScope(req, groupType, apiKeyStore?.users)
      if (backend === 'api') {
        const filtered = filterModelCatalogForKey(apiScheduler.catalog(apiScopeForModels), req)
        if (singleModelGet) {
          const want = singleModelGet.toLowerCase()
          const hit = (filtered?.data || []).find((m) => String(m?.id || '').toLowerCase() === want)
          if (!hit) {
            return json(res, 404, {
              error: {
                type: 'not_found_error',
                code: 'model_not_found',
                message: `Model not found: ${singleModelGet}`,
              },
            })
          }
          return json(res, 200, hit)
        }
        return json(res, 200, filtered)
      }
      const result = await fetchWorkerModels({ groupType })
      if (backend === 'all') {
        const apiCat = apiScheduler.catalog(apiScopeForModels)
        if (Array.isArray(apiCat?.data) && apiCat.data.length) {
          const existing = Array.isArray(result?.data) ? result.data : []
          const seen = new Set(existing.map((m) => String(m?.id || '').toLowerCase()).filter(Boolean))
          const extra = apiCat.data.filter((m) => m?.id && !seen.has(String(m.id).toLowerCase()))
          if (extra.length) result.data = [...existing, ...extra]
        }
      }
      const filtered = filterModelCatalogForKey(result, req)
      if (singleModelGet) {
        const want = singleModelGet.toLowerCase()
        const hit = (filtered?.data || []).find((m) => String(m?.id || '').toLowerCase() === want)
        if (!hit) {
          return json(res, 404, {
            error: {
              type: 'not_found_error',
              code: 'model_not_found',
              message: `Model not found: ${singleModelGet}`,
            },
          })
        }
        return json(res, 200, hit)
      }
      return json(res, 200, filtered)
    }
    if (req.method === 'POST' && p === '/admin/models/refresh') {
      if (!requireAuth(req, res)) return
      const result = await fetchWorkerModels()
      return json(res, 200, result)
    }
    if (req.method === 'GET' && p === '/v1/usage') {
      return await handleUserUsage(req, res, {
        json,
        requireAuth,
        apiKeyStore,
        stickyRouter,
        accountQuota,
        projectRoot: cfg.paths.project,
        getPoolScheduler: () => poolScheduler,
      })
    }
    if (req.method === 'GET' && KEY_SELF_PATHS.has(p)) {
      return await handleKeySelf(req, res, url)
    }
    if (req.method === 'POST' && (p === '/v1/messages/count_tokens' || p === '/messages/count_tokens')) {
      // Off by default: the handler and its Go-worker hop were kept when 94b6f728
      // stubbed this entry, so the switch only decides whether to reach them.
      if (!countTokensEnabled(routingConfig)) return json(res, 404, { error: { message: 'not found: ' + p } })
      return await handleUserCountTokens(req, res, {
        json,
        readBody,
        requireAuth,
        apiKeyStore,
        cfg,
        stickyRouter,
        accountQuota,
        getPoolScheduler: () => poolScheduler,
        getRoutingConfig: () => routingConfig,
      })
    }

    if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/chat/completions')) {
      return await handleProtocol(req, res, 'openai.chat', p)
    }
    if (req.method === 'POST' && (p === '/v1/completions' || p === '/completions')) {
      return await handleProtocol(req, res, 'openai.completions', p)
    }
    if (req.method === 'POST' && (p === '/v1/responses' || p === '/responses')) {
      return await handleProtocol(req, res, 'openai.responses', p)
    }
    if (req.method === 'GET' && (p === '/v1/responses' || p === '/responses')) {
      return json(res, 426, {
        error: {
          type: 'invalid_request_error',
          code: 'websocket_upgrade_required',
          message: 'WebSocket upgrade required',
        },
      })
    }
    if (req.method === 'POST' && (p === '/v1/messages' || p === '/messages')) {
      return await handleProtocol(req, res, 'anthropic.messages', p)
    }
    if (req.method === 'POST' && (p === '/v1/alpha/search' || p === '/alpha/search')) {
      return await handleSearch(req, res, p)
    }
    if (req.method === 'POST' && (p === '/v1/images/generations' || p === '/images/generations')) {
      return await handleImages(req, res, p, 'generations')
    }
    if (req.method === 'POST' && (p === '/v1/images/edits' || p === '/images/edits')) {
      return await handleImages(req, res, p, 'edits')
    }

    json(res, 404, { error: { message: `not found: ${p}` } })
  } catch (e) {
    stats.errors++
    const status = e.status || 500
    if (!res.headersSent) {
      json(res, status, { error: { message: e.message || String(e), type: 'server_error' } })
    } else {
      try {
        res.end()
      } catch {}
    }
  }
})
server.on('upgrade', (req, socket, head) => {
  if (gracefulShutdown.isShuttingDown()) {
    socket.destroy()
    return
  }
  if (responsesWs.handleUpgrade(req, socket, head)) return
  if (clusterRoutes.handleUpgrade(req, socket, head)) return
  if (slotDesktop.handleUpgrade(req, socket, head)) return
  if (!slotShell.handleUpgrade(req, socket, head)) socket.destroy()
})
gracefulShutdown.setServer(server)

server.on('clientError', (err, socket) => {
  try {
    console.error(
      JSON.stringify({
        event: 'http_client_error',
        code: err?.code || null,
        message: String(err?.message || err).slice(0, 200),
      }),
    )
  } catch {}
  if (!socket || !socket.writable) {
    try {
      socket?.destroy()
    } catch {}
    return
  }
  socket.end(
    'HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"error":{"type":"invalid_request_error","message":"malformed request"}}\n',
  )
})

const publicEndpoint = (suffix) => (cfg.base_url ? `${cfg.base_url}${suffix}` : null)

const pub = {
  base_url: cfg.base_url,
  api_key_set: !!cfg.api_key,
  rewrite_default: false,
  vm_id: cfg.vm.id,
  version: '2.1',
  features: FEATURES,
  capabilities: GATEWAY_CAPABILITIES,
  limitations: LIMITATIONS,
  endpoints: {
    health: publicEndpoint('/health'),
    chat: publicEndpoint('/v1/chat/completions'),
    responses: publicEndpoint('/v1/responses'),
    messages: publicEndpoint('/v1/messages'),
    usage: publicEndpoint('/v1/usage'),
    me_quota: publicEndpoint('/v1/me/quota'),
    me_usage: publicEndpoint('/v1/me/usage'),
    intercept_rules: publicEndpoint('/admin/intercept/rules'),
  },
}
// Never persist the raw API key. Public snapshot only.
fs.writeFileSync(path.join(cfg.paths.root, 'config', 'gateway-v2.public.json'), JSON.stringify(pub, null, 2))

process.on('uncaughtException', (e) => console.error('[uncaught]', e))
process.on('unhandledRejection', (e) => console.error('[unhandled]', e))

// Graceful shutdown on termination signals (Issue #376).
process.on('SIGTERM', () => gracefulShutdown.shutdown('SIGTERM'))
process.on('SIGINT', () => gracefulShutdown.shutdown('SIGINT'))
process.on('SIGUSR2', () => void activateStandby('SIGUSR2'))
process.on('SIGUSR1', () => void handoverLeadership())
// Blue/green step 6 (SIGHUP to the new leader): the old controller has exited.
let exclusivePass = null
function runExclusivePass() {
  if (handoverRole() !== 'leader' || exclusivePass) return exclusivePass
  exclusivePass = (async () => {
    const keys = deferredKeys()
    foreignLoadReader?.stop()
    foreignLoadReader = null
    refreshGuestBin()
    const done = await markExclusive()
    // Gates whose recreate was deferred were just ensured by markExclusive; re-check only the others.
    const gatesDone = new Set(done.filter((k) => k.startsWith('gate:')).map((k) => k.slice(5)))
    await clusterManager.refreshGates({ skip: gatesDone }).catch(() => {})
    console.log(JSON.stringify({ event: 'handover-exclusive', deferred: keys, done }))
  })()
  return exclusivePass
}
process.on('SIGHUP', () => void runExclusivePass())

runAtActivation('restart-policies', () =>
  syncLocalSlotRestartPolicies(listVms(cfg.paths.project), { routing: routingConfig }),
)
await bootApiKernel(cfg)
server.keepAliveTimeout = 120_000
server.headersTimeout = 125_000
server.timeout = 0

server.listen(cfg.port, cfg.host, () => {
  runAtActivation('background', () => {
    if (getDbEngine() === 'postgres' && process.env.KIN_DASHBOARD_AGGREGATOR_DISABLED !== '1') {
      startDashboardAggregator(getPgPool())
      onLeaderStop(() => stopDashboardAggregator())
    }
    try {
      vmTestSchedule.start()
    } catch (e) {
      console.warn('[vm-test-schedule] start failed', e?.message || e)
    }
    try {
      healthMonitor?.start?.({ immediate: true })
    } catch (e) {
      console.warn('[health-probe] start failed', e?.message || e)
    }
    try {
      credentialRefreshMonitor?.start?.({ immediate: true })
    } catch (e) {
      console.warn('[credential-refresh] start failed', e?.message || e)
    }
    try {
      // Size slots before the watchdog compares kernel slot counts: otherwise a slot
      // still recorded at its old small limits is reloaded down, then up again.
      slotCapacityReconciler
        .tick()
        .catch(() => {})
        .finally(() => {
          slotCapacityReconciler.start()
          kernelWatchdog?.start?.({ immediate: true })
        })
    } catch (e) {
      console.warn('[kernel-watchdog] start failed', e?.message || e)
    }
    // Proxy slots do not auto-start with Docker: boot restores egress before starting recorded-running slots.
    if (normalizeKernelWatchdogConfig(routingConfig.kernel_watchdog).enabled) {
      reviveDownSlots({ vms: listVms(cfg.paths.project), powerOn: bootSlot, watchdog: kernelWatchdog }).catch((e) =>
        console.warn('[slot-revive] boot pass failed', e?.message || e),
      )
    }
    // 2.0: slots are admin-only and shared. A tenant owner left over from the old
    // VM assignment would make that tenant the "slot owner" again, so drop it.
    try {
      for (const vm of listVms(cfg.paths.project)) {
        if (!vm?.owner_user_id) continue
        persistVmOwner(cfg.paths.project, vm.id, { ownerUserId: null, origin: VM_ORIGIN.platform })
        console.log(JSON.stringify({ event: 'vm-owner-cleared', vm_id: vm.id }))
      }
    } catch (e) {
      console.warn('[vm-owner] clear failed', e?.message || e)
    }
    try {
      usageProbeMonitor?.start?.({ immediate: true })
    } catch (e) {
      console.warn('[usage-probe] start failed', e?.message || e)
    }
    {
      const timer = setInterval(() => {
        try {
          planCalibrationTick()
        } catch (e) {
          console.warn('[plan-calibration] tick failed', e?.message || e)
        }
        reclaimExpiredPlansTick()
        void planExpiryTick()
      }, PLAN_CALIBRATION_TICK_MS)
      timer.unref?.()
      onLeaderStop(() => clearInterval(timer))
    }
    try {
      agentQuotaMonitor?.start?.()
    } catch (e) {
      console.warn('[agent-quota] start failed', e?.message || e)
    }
    try {
      catalogMonitor?.start?.()
    } catch (e) {
      console.warn('[catalog-sync] start failed', e?.message || e)
    }
    try {
      notifyMonitor?.start?.({ immediate: true })
    } catch (e) {
      console.warn('[notify] start failed', e?.message || e)
    }
  })
  const addr = server.address()
  const boundPort = typeof addr === 'object' && addr ? addr.port : cfg.port
  try {
    const catalog = fetchWorkerModels()
    console.log(
      JSON.stringify({
        event: 'go-worker-model-catalog',
        source: catalog.source,
        total: Array.isArray(catalog.data) ? catalog.data.length : 0,
        vm_id: catalog.vm_id || null,
      }),
    )
  } catch (error) {
    console.warn('[worker-models] fetch failed', error.message)
  }
  console.log(
    JSON.stringify({
      event: 'kin-gateway-started',
      port: boundPort,
      base_url: cfg.base_url,
      db_engine: getDbEngine(),
      cache_mode: snapshotCacheMetrics()?.mode || 'l1',
      active_vm: getActiveVmId(cfg.paths.project),
      features: pub.features,
      capabilities: GATEWAY_CAPABILITIES,
      rewrite: cfg.rewrite.enabled,
      standby: STANDBY,
    }),
  )
})
