/**
 * /admin and /api/panel routes. Login / logout / me and { ok, data }
 * envelopes are unchanged; slot start/reload go through startSlotReady.
 */
import { setSlotDesktopEnabled, slotDesktopStatus } from '../vm/slot-desktop.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {
  verifyPanelLogin,
  createPanelSession,
  extractPanelToken,
  panelSessionCookie,
  panelCookieSecure,
  clearPanelSessionCookie,
  revokePanelSession,
  revokePanelSessionsForUser,
  getPanelAdmin,
} from '../core/security.mjs'
import {
  TwoFactorError,
  beginTwoFactorSetup,
  confirmTwoFactorSetup,
  consumeTwoFactorChallenge,
  disableTwoFactor,
  isTwoFactorEnabled,
  issueTwoFactorChallenge,
  regenerateRecoveryCodes,
  twoFactorEnabledFor,
  twoFactorStatus,
  verifyTwoFactorCode,
} from '../core/panel-2fa.mjs'
import { loadDistillRules, saveDistillRules, validateDistillPatch } from '../core/distill-detect.mjs'
import { applyRefusalGuardPatch, refusalGuardPolicy } from '../core/refusal-guard.mjs'
import {
  applyJevPatch,
  buildScopeInventory,
  listPolicyModels as listDecisionModels,
  probePolicyBaseline,
  probePolicyQuota,
  publicJevConfig,
  publicJevKeys,
  readJevConfig,
} from '../protocol/jev-intercept.mjs'
import { JevUsageRepo } from '../db/repos/jev-usage-repo.mjs'
import { RefusalGuardsRepo } from '../db/repos/refusal-guards-repo.mjs'
import { RefusalDeviceBlocksRepo } from '../db/repos/refusal-device-blocks-repo.mjs'
import { requestDashboardBackfill } from '../db/pg/dashboard-aggregator.mjs'
import { RefusalSessionBlocksRepo } from '../db/repos/refusal-session-blocks-repo.mjs'
import { applyUnban, planRequestUnban, planUnban } from '../core/refusal-unban.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { parseCodexImportPayload, upsertCodexAccount, readCodexAccounts, writeCodexAccounts } from '../vm/codex-slot.mjs'
import { agentModels, writeCodexCliAuth } from '../vm/agent-slot.mjs'
import { generateAuthUrl, exchangeAuthCode, normalizeOauthFlavor } from '../oauth/oauth-auth-url.mjs'
import { sessionKeyToOAuth, panelImportErrorPayload } from '../oauth/cookie-auth.mjs'
import { enrichOauthIdentity } from '../oauth/oauth-identity.mjs'
import { generateCodexAuthUrl, exchangeCodexAuthCode } from '../oauth/codex-oauth.mjs'
import {
  completeClaudeSetupToken,
  readSetupTokenSession,
  looksLikeOfficialSetupToken,
  startClaudeSetupTokenSession,
  SETUP_TOKEN_FLAVOR,
} from '../oauth/claude-setup-token.mjs'
import { AUTH_LOGIN_FLAVOR } from '../oauth/claude-auth-login.mjs'
import {
  isApiKeyMode,
  isAnySetupTokenMode,
  isOfficialSetupTokenMode,
  isSetupTokenMode,
  looksLikeConsoleApiKey,
  credentialModeOfVm,
  liveOauthToSetupToken,
} from '../oauth/credential-mode.mjs'
import { markVmRefreshError, needsRefresh, persistSlotAuthScheme, readWorkerCredentialFile } from '../oauth/oauth-credentials.mjs'
import {
  isSub2apiAccountExport,
  sub2apiAccountToOauth,
  oauthToSub2apiExport,
  parseCredentialEdit,
} from '../oauth/sub2api-account.mjs'
import { invalidateLiveCredentialCache } from './panel-live-credentials.mjs'
import { ensureCodexKernel, stopCodexKernel } from '../transport/codex-kernel-supervisor.mjs'
import { listOfficialModels, seedModelCatalog } from '../protocol/models.mjs'
import { jevUsageStorageErrors } from '../protocol/jev-usage.mjs'
import { getModelPolicy, saveModelPolicy, resetModelPolicy, listPolicyModels } from '../protocol/model-policy.mjs'
import {
  getGptModelPolicy,
  listGptPolicyModels,
  listImageToolModels,
  saveGptModelPolicy,
  resetGptModelPolicy,
} from '../protocol/gpt-model-policy.mjs'
import { refreshCodexAccessToken } from '../protocol/codex-models.mjs'
import {
  agyPolicyView,
  agyPublicId,
  isAgyModelEnabled,
  listAgyPolicyModels,
  resetAgyModelPolicy,
  saveAgyModelPolicy,
} from '../protocol/agy-model-policy.mjs'
import {
  defaultSeedPolicy,
  isTelemetryEnabled,
  seedTelemetryContract,
  standardSeedPolicy,
} from '../protocol/seed-policy.mjs'

import { runVmTestChat, resolveTestModels, syncCodexCatalog } from './vm-test-chat.mjs'
import { VmTestScheduleError } from './vm-test-schedule.mjs'
import { readCatalogSync, syncClaudeCatalog, syncGptCatalog } from './catalog-monitor.mjs'
import {
  getModelsDevStatus,
  listPriceOverrides,
  setPriceOverride,
  setPriceSyncSource,
  syncPrices,
} from './price-catalog.mjs'
import { buildPricing } from './pricing-view.mjs'
import { normalizeKeyPlanIds, parseKeyPlanIds, publicKeyView } from './api-keys.mjs'
import { PENALTY_CODES, banActive } from './key-penalty.mjs'
import {
  assertKeyResourceOwnership,
  assertVmScope,
  keyTierPolicyFromRecord,
  normalizeKeyScope,
  normalizeMultiTierKeyConfig,
} from './key-scope.mjs'
import {
  assertVmPoolExists,
  createVmPool,
  deleteVmPool,
  updateVmPool,
  vmPoolHttpStatus,
  vmPoolsFor,
} from './vm-pools.mjs'
import { publicEndpointView, fetchUpstreamModels, API_ENDPOINT_PRESETS } from './api-endpoints.mjs'
import { runAnthropicConsole, resolveConsoleProxyUrl, savedEndpointKey } from './anthropic-console.mjs'
import { publicUserView } from './panel-users.mjs'
import { authorizePanelRoute, mePayload, panelIdentity } from './panel-acl.mjs'
import { INTEGRATION_DELEGATED, handleIntegrationAdminRoute } from './integration-routes.mjs'
import { IntegrationTokenStore } from './integration-tokens.mjs'
import {
  denyIfUserCannotDeleteVm,
  denyIfUserMissesKey,
  panelOwnsKey,
  denyIfUserMissesProxy,
  denyIfUserMissesVm,
  userMissesVmId,
} from './panel-tenant.mjs'
import {
  VM_ORIGIN,
  canBindProxyToVm,
  endpointOwnerId,
  filterVmsForPanel,
  normalizeOwnerId,
  ownerScopeFromApiKey,
  vmOwnerId,
} from './resource-owner.mjs'
import {
  accountWindowEstimate,
  alignTargetOf,
  keyPlanCopyId,
  parseKeyPlanEntry,
  parsePlanBindingKey,
  planExpirySummary,
  planTypeLabel,
  planWindowStatus,
  typeWindowEstimate,
} from './plans.mjs'
import { servePoolSeatStream } from './pool-seat-stream.mjs'
import { logsToCsv, logsToJsonl } from './request-log.mjs'
import {
  listVms,
  getVm,
  summarizeVm,
  getActiveVmId,
  setActiveVm,
  clearActiveVm,
  setScheduleOff,
  setScheduleHold,
  markUnschedulable,
  clearUnschedulable,
  clearScheduleHold,
  isMaintenanceHold,
  holdSchedulableSlots,
  resumeSchedulableSlots,
  waitForSlotDrain,
  KERNEL_UPDATE_HOLD,
  markKernelRestartPending,
  clearKernelRestartPending,
  bindVmProxy,
  adoptVmProxyBinding,
  patchVmRecord,
  parseVmDisplayName,
  vmHasClaudeCredential,
  vmHasSchedulableCredential,
  persistAllowedModels,
  persistSlotEnginePolicy,
  persistVmActiveHours,
  persistVmScheduleLevel,
  persistVmOwner,
  persistVmTimezone,
} from '../vm/vm-registry.mjs'
import {
  HOLD_MAINTENANCE,
  HOLD_PROXY,
  applyScheduleOff,
  applyUnschedulable,
  migrateScheduleRecord,
} from '../pool/schedule-state.mjs'
import { fillVmTimezoneFromExit, syncVmTimezoneFromProxy } from '../vm/proxy-timezone.mjs'
import { proxyScheme } from '../vm/proxy-pool.mjs'
import { validTimezone } from '../core/timezone.mjs'
import { codexDriver, stampVmKind, isAgyVm, isClaudeVm, isCodexVm, slotAgent, usesHostCodexKernel } from '../vm/vm-kind.mjs'
import { refreshAgyQuota } from '../vm/agy-quota.mjs'
import { readCodexCliTokens } from '../vm/agent-slot.mjs'
import { workerJson } from '../transport/go-worker-client.mjs'
import { recordCodexReset, saveCodexAutoReset } from './agent-quota-monitor.mjs'
import { parseAllowedModelsPatch } from '../pool/slot-model-gate.mjs'
import { parseScheduleLevelInput, manualScheduleLevelOf } from '../pool/credential-weight.mjs'
import { parseActiveHoursInput } from '../pool/active-hours.mjs'
import { parseVmQuotaOverride } from '../pool/vm-quota-override.mjs'
import { validateOpenAIQuotaPatch, normalizeOpenAIQuotaPolicy } from '../pool/openai-quota-policy.mjs'
import { validateInferenceWebsocketPatch } from '../protocol/codex-route.mjs'
import {
  normalizeInferenceConfig,
  normalizeSessionSlots,
  parseSlotEnginePolicyPatch,
  parseSlotPolicyTargets,
  resolveInferenceEngine,
  resolveCliMode,
  resolveKernelDataplane,
  SESSION_SLOT_MAX,
  SESSION_SLOT_MIN,
  validateInferenceRoutingPatch,
} from '../vm/slot-engine.mjs'
import {
  telemetryDefaultEnabled,
  telemetryDisableNonessentialTraffic,
  validateTelemetryRoutingPatch,
} from '../vm/native-telemetry.mjs'
import { makeError, ErrorType, ErrorCode } from '../core/errors.mjs'
import * as panel from './panel-api.mjs'
import { GATEWAY_CAPABILITIES } from '../vm/execution-context.mjs'
import { withVmLock, atomicWriteJson, isValidVmId, invalidateVmSlotReadCache } from '../vm/vm-file.mjs'
import { snapshotDatabaseMetricsAsync } from '../db/database-metrics.mjs'
import { queryActiveUsage } from '../oauth/active-usage-query.mjs'
import { queryNativeContext } from '../oauth/native-context.mjs'
import { getUsageCache } from '../oauth/usage-cache.mjs'
import { getDb, getDbPath, getPgPool } from '../db/database.mjs'
import { usagePoolEnabled, usageRead } from '../db/sqlite-pool.mjs'
import { getCacheRuntime } from '../cache/index.mjs'
import {
  readLocalVersion,
  loadChangelog,
  buildUpdateStatus,
  readHostUpgradeStatus,
  startHostUpgrade,
} from './release.mjs'
import { withSlotMaintenance } from '../vm/slot-maintenance.mjs'
import { clearActiveVmFromDb, removeVmFromDb } from '../vm/vm-db-sync.mjs'
import { renameVmId } from '../vm/vm-rename.mjs'
import { normalizeCredentialMode } from '../oauth/credential-mode.mjs'
import { reloadActiveVm } from '../core/config.mjs'
import {
  OS_CATALOG,
  kernelForIndex,
  normalizeTimezone,
  nextNumericIndex,
  padVm,
  discardSlotContainer,
  STANDARD_LOCALE,
  refreshSlotGuestBinDir,
} from '../vm/vm-runtime.mjs'
import {
  startSlotReady,
  reloadSlotReady,
  stopSlot,
  destroySlot,
  switchSlotInferenceEngine,
  switchInheritedInferenceEngines,
  slotExec,
} from '../vm/slot-runtime.mjs'
import { recreateVmFiles, seedFreshCliHome } from '../vm/vm-recreate.mjs'
import { diagnoseSlotServices, powerOnSlot, recoverSlot, redactSecrets } from '../vm/slot-recovery.mjs'
import { commitVmPackage, exportVmPackage, parseVmPackage } from '../vm/vm-package.mjs'
import { slotMigrationBusy, slotMigrationJob, startSlotMigration } from '../cluster/slot-migration.mjs'
import { preflightNode, vmNodeId } from '../cluster/placement.mjs'
import { normalizeAutoPlacement, pickPlacement, readLocalHost, requestedPlacement } from '../cluster/auto-placement.mjs'
import { probeLocalKvm } from '../vm/kvm-host.mjs'
import { normalizeVmConfig, resolveMachineSpec, validateVmConfigPatch } from '../vm/machine-spec.mjs'
import { raiseDockerSlotMemory } from '../vm/docker-slot-memory.mjs'
import { isKvmRuntime, RUNTIME_KVM } from '../vm/runtime-kind.mjs'
import { hostProxyUrlForVm, slotHost } from '../vm/slot-host.mjs'
import { syncIpv6ProxyEgress } from '../vm/proxy-policy-runtime.mjs'
import { proxyBlockedReason } from '../vm/proxy-policy.mjs'
import { writeSlotSeedFiles } from '../vm/slot-seed.mjs'
import {
  egressEnabled,
  ensureProxyEgress,
  stopProxyEgress,
  hasBoundExit,
  isLocalEgressId,
  isLocalEgressProxy,
  localEgressIdForNode,
  boundProxyUrl,
  dnsUpstreamChain,
} from '../vm/egress.mjs'
import { collectSlotIdentity } from '../vm/guest-identity.mjs'
import { applyOfficialFingerprintToVm, reconcileOfficialFingerprints } from '../identity/official-fingerprint.mjs'
import { canonicalPersonaCompat } from '../identity/persona-template.mjs'
import { buildOutboundProfile } from './outbound-profile.mjs'
import {
  applyGeneratedFingerprint,
  SLOT_LOCALES,
  takenFingerprintKeys,
  writeGuestMachineIdFile,
} from '../identity/workstation-fingerprint.mjs'
import { assignComputerFingerprint } from '../identity/slot-computer.mjs'
import { runFleetUpdate, fleetStatus } from '../vm/fleet-update.mjs'
import { claudeCliStatus, resetClaudeCli, startClaudeCliUpdate } from '../vm/claude-cli.mjs'
import { agentCliStatus, resetAgentCli, startAgentCliUpdate } from '../vm/agent-cli.mjs'
import { corsHeadersForRequest } from '../http/cors.mjs'
import { restartRustKernel, syncClaudeKernelConfigs, writeKernelConfig } from '../transport/rust-kernel-supervisor.mjs'

import { countTokensViaWorker, syncClaudeClientCredentials } from '../transport/go-worker-client.mjs'
import { apiKeyBetaHeader, setupTokenBetaHeader } from '../protocol/claude-code-betas.mjs'
import { countTokensEnabled } from '../protocol/user-count-tokens.mjs'
import { rustKernelHealth, toPublicKernelHealth } from '../transport/rust-kernel-client.mjs'
import { applyNativeTelemetry } from '../vm/fleet-update.mjs'
import { loginWaitMs, recordLoginFailure, recordLoginSuccess } from './login-throttle.mjs'
import { KEYLOGS_BAN_MS, KEYLOGS_FAIL_WINDOW_MS, KEYLOGS_MAX_FAILS } from './key-logs.mjs'
import {
  redactTenantFilterOptions,
  redactTenantLogBatch,
  redactTenantLogRecord,
  redactTenantSessions,
} from './tenant-redact.mjs'
import { codexKernelHealth } from '../transport/codex-kernel-client.mjs'
import { normalizeHealthProbeConfig } from './health-probe.mjs'
import { normalizeUsageProbeConfig } from '../oauth/usage-probe-monitor.mjs'
import {
  isNotifyChannel,
  mergeNotifyConfig,
  publicNotifyConfig,
  publicRoutingNotify,
  sendNotifyTest,
  validateNotifyRoutingPatch,
} from './notify.mjs'
import { UsageLogsView, liveUsageLogRows, overlayLiveSessions } from '../db/repos/usage-logs-view.mjs'
import {
  applyOnboardingAction,
  buildOnboardingPayload,
  loadOnboardingState,
  onboardingRoleOf,
  onboardingUserOf,
  recordOf,
  saveOnboardingState,
  setOnboardingProfile,
  vmStepFacts,
} from './onboarding.mjs'
import { applyUsageProfile } from './usage-profile.mjs'
import {
  StatisticsRepo,
  USER_ROLE_DIMENSIONS,
  normalizeDimension,
  normalizeRange,
} from '../db/repos/statistics-repo.mjs'

/** Tenants always see their own rows; other roles may narrow by `user_id`. */
function logsOwner(req, u) {
  return panelIdentity(req).role === 'user' ? req.panelUserId : u.searchParams.get('user_id') || null
}

const LOCAL_PROXY_MISMATCH_MESSAGE = '本地代理只能绑定到它所在 VPS 上的槽位'
// Room for a full allowed_models list (200 names) next to the other key fields.
const API_KEY_BODY_MAX = 32 * 1024

function clusterNodesOf(ctx) {
  try {
    const list = ctx.clusterManager?.list?.()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function collectOnboardingFacts(req, ctx) {
  const ident = panelIdentity(req)
  const ownerUserId = ident.role === 'user' ? req.panelUserId : null
  const vms = listVms(ctx.cfg.paths.project, ctx.routingConfig)
  const snap = ctx.proxyPool.panelSnapshot({
    role: ident.role,
    ownerUserId: ident.role === 'user' ? req.panelUserId : undefined,
    vms,
    nodes: clusterNodesOf(ctx),
  })
  const visible = filterVmsForPanel(vms, { role: ident.role, userId: ownerUserId })
  const keys = ctx.apiKeyStore.snapshot().keys || []
  const mine =
    ident.role === 'user' ? keys.filter((k) => normalizeOwnerId(k.user_id) === normalizeOwnerId(req.panelUserId)) : keys
  const admin = getPanelAdmin()
  return {
    envPassword: admin.password,
    envAdmin: ctx.panelUsers.getByUsername(admin.username),
    proxyCount: (snap.proxies || []).length,
    ...vmStepFacts(visible),
    activeKeyCount: mine.filter((k) => k.status === 'active').length,
    hasFirstRequest: ctx.requestLog.hasSuccessfulRequest({ owner_user_id: ownerUserId }),
    ...(ident.role === 'user' ? tenantPlanFacts(ctx, req.panelUserId) : {}),
  }
}

function tenantPlanFacts(ctx, userId) {
  const count = (ctx.plansStore?.listUserPlans?.(userId) || []).length
  return { planCount: count, planUnlimited: count === 0 }
}

function onboardingPayloadFor(req, ctx) {
  const user = onboardingUserOf(req)
  const role = onboardingRoleOf(req)
  const rec = recordOf(loadOnboardingState(new SettingsRepo()), user)
  return buildOnboardingPayload({
    user,
    role,
    status: rec.status,
    profile: rec.profile,
    guide_used: rec.guide_used,
    // Onboarding matches /health: base_url only when PUBLIC_* is configured; else null → browser origin.
    base_url: process.env.PUBLIC_BASE_URL || null,
    facts: collectOnboardingFacts(req, ctx),
  })
}

/** Scrolling-log query string → `UsageLogsView` filters. Empty strings are dropped. */
function usageLogFilters(req, u) {
  const get = (k) => {
    const v = u.searchParams.get(k)
    return v == null || v === '' ? null : v
  }
  const isUser = panelIdentity(req).role === 'user'
  return {
    limit: get('limit'),
    cursor_created_at: get('cursor_created_at'),
    cursor_id: get('cursor_id'),
    user_id: isUser ? null : get('user_id'),
    key_id: get('key_id'),
    // Slots and pool accounts are not a tenant's to filter by.
    vm_id: isUser ? null : get('vm_id'),
    account_id: isUser ? null : get('account_id'),
    session_id: get('session_id'),
    model: get('model'),
    endpoint: get('endpoint'),
    protocol: get('protocol'),
    status_code: get('status_code'),
    upstream_400: get('upstream_400') === '1',
    request_id: get('request_id'),
    exclude_status_200: get('exclude_status_200') === '1',
    failed_only: get('failed_only') === '1',
    model_mismatch: get('model_mismatch') === '1',
    min_attempt_count: get('min_attempt_count'),
    error_class: get('error_class'),
    exclude_error_class: get('exclude_error_class'),
    include_muted: get('include_muted') === '1',
    debug_only: get('log_mode') === 'debug',
    start_time: get('start_time'),
    end_time: get('end_time'),
    q: get('q'),
    owner_user_id: isUser ? req.panelUserId : null,
  }
}

/**
 * Validated statistics params. A tenant may group by key, model, or their own
 * VMs. Grouping by user would name other tenants.
 */
function statsParams(req, u, dimensionKey) {
  const isUser = panelIdentity(req).role === 'user'
  const rawRange = u.searchParams.get('range')
  const rawDim = u.searchParams.get(dimensionKey)
  const range = rawRange ? normalizeRange(rawRange) : 'today'
  if (!range) return { error: `invalid range: ${rawRange}` }
  const dimension = rawDim ? normalizeDimension(rawDim) : 'model'
  if (!dimension) return { error: `invalid ${dimensionKey}: ${rawDim}` }
  if (isUser && !USER_ROLE_DIMENSIONS.includes(dimension)) return { error: `${dimensionKey} not allowed: ${dimension}` }
  return { range, dimension, tz: u.searchParams.get('tz') || 'UTC', owner_user_id: logsOwner(req, u) }
}

async function commitImportedCodexVm({
  cfg,
  vmPath,
  existing,
  account,
  catalogClientVersion = 'auto',
  routingConfig = {},
}) {
  const wasCodex = isCodexVm(existing)
  const previousPolicy = existing.policy && typeof existing.policy === 'object' ? existing.policy : {}
  // On the Codex CLI driver the grant goes into the slot's ~/.codex/auth.json, which the CLI
  // refreshes itself. It must not also sit in codex-credentials.json: the control plane would
  // refresh the same refresh token and leave the CLI's copy dead.
  const cliDriver = codexDriver() !== 'kernel'
  let saved
  if (cliDriver) {
    stampVmKind(existing, { platform: 'openai', family: 'codex' })
    const auth = writeCodexCliAuth(cfg.paths.project, existing, {
      access_token: account.access_token,
      refresh_token: account.refresh_token,
      id_token: account.id_token,
      account_id: account.chatgpt_account_id,
      api_key: account.api_key,
    })
    writeCodexAccounts(cfg.paths.project, existing.id, [])
    saved = {
      ...account,
      email: auth?.email || account.email || null,
      chatgpt_account_id: auth?.chatgpt_account_id || account.chatgpt_account_id || null,
      expires_at: auth?.expires_at || account.expires_at || null,
    }
  } else {
    saved = upsertCodexAccount(cfg.paths.project, existing.id, account, { replaceCredentials: true })
  }
  existing.platform = 'openai'
  existing.family = 'codex'
  existing.codex_kernel = true
  existing.codex = {
    ...(existing.codex && typeof existing.codex === 'object' ? existing.codex : {}),
    has_access: !!saved.access_token,
    has_refresh: !!saved.refresh_token,
    chatgpt_account_id: saved.chatgpt_account_id || null,
    email: saved.email || null,
    expires_at: saved.expires_at || null,
  }
  const global = normalizeOpenAIQuotaPolicy(routingConfig.codex?.quota || {})
  const preservePin = (value, override) =>
    previousPolicy[override] === true &&
    typeof previousPolicy[value] === 'number' &&
    Number.isInteger(previousPolicy[value]) &&
    previousPolicy[value] >= 0
  existing.policy = {
    ...previousPolicy,
    maxConcurrency:
      wasCodex && preservePin('maxConcurrency', 'concurrencyOverride')
        ? previousPolicy.maxConcurrency
        : global.max_concurrency,
    concurrencyOverride: wasCodex && preservePin('maxConcurrency', 'concurrencyOverride'),
    maxRpm: wasCodex && preservePin('maxRpm', 'rpmOverride') ? previousPolicy.maxRpm : global.max_rpm,
    rpmOverride: wasCodex && preservePin('maxRpm', 'rpmOverride'),
    maxSessions:
      wasCodex && preservePin('maxSessions', 'sessionsOverride') ? previousPolicy.maxSessions : global.max_sessions,
    sessionsOverride: wasCodex && preservePin('maxSessions', 'sessionsOverride'),
  }
  stampVmKind(existing)
  const writtenCodex = patchVmRecord(cfg.paths.project, existing.id, (vm) => {
    vm.platform = existing.platform
    vm.family = existing.family
    vm.codex_kernel = existing.codex_kernel
    vm.codex = existing.codex
    vm.policy = existing.policy
    stampVmKind(vm)
  })
  if (writtenCodex) Object.assign(existing, writtenCodex)
  // Importing a GPT credential is an operator action: it reopens 不可调度.
  if (saved.access_token || saved.refresh_token) {
    const reopened = clearUnschedulable(cfg.paths.project, existing.id, { by: 'credential_import' })
    if (reopened) Object.assign(existing, getVm(cfg.paths.project, existing.id) || {})
  }
  let catalog = null
  try {
    if (cliDriver) throw new Error('the Codex CLI keeps its own catalog')
    catalog = await syncCodexCatalog({
      projectRoot: cfg.paths.project,
      vmId: existing.id,
      rotate: true,
      catalogClientVersion,
    })
  } catch {
    catalog = null
  }
  return {
    vm: summarizeVm(existing, cfg.paths.project, routingConfig),
    platform: 'openai',
    catalog: catalog && catalog.ok ? { synced: catalog.synced, ids: catalog.ids } : catalog,
  }
}

function mergeKernelReports(local, cluster) {
  const items = [...(local?.items || []), ...(cluster?.items || [])]
  const failed = items.filter((item) => !item.ok)
  const changed = items.filter((item) => item.kernel_changed === true)
  return {
    ...(local || {}),
    ok: failed.length === 0,
    changed: changed.length > 0,
    total: items.length,
    ok_count: items.length - failed.length,
    failed_count: failed.length,
    changed_count: changed.length,
    items,
    cluster: cluster
      ? { total: cluster.total, ok_count: cluster.ok_count, failed_count: cluster.failed_count }
      : { total: 0, ok_count: 0, failed_count: 0 },
  }
}

async function teardownSlot(vm, destroy = (requireConfirmation) => destroySlot(vm, { requireConfirmation })) {
  try {
    return await destroy(false)
  } catch {
    return { ok: false, code: 'vm_teardown_unconfirmed', error: 'Could not safely finish VM teardown' }
  }
}

/**
 * Force delete of a slot whose node is gone: the manager must confirm the node is
 * unreachable. Only local relays are dropped; the node container is never touched,
 * and any held scheduler state is released as if the node had confirmed the teardown.
 */
async function forgetNodeSlot(vm, manager) {
  const nodeId = vmNodeId(vm)
  if (!nodeId) {
    return { ok: false, httpStatus: 400, code: 'force_delete_local_slot', error: '本机槽位不能强制删除' }
  }
  if (!manager?.confirmNodeUnreachable) {
    return { ok: false, httpStatus: 503, code: 'cluster_unavailable', error: '集群未初始化' }
  }
  let node
  try {
    node = await manager.confirmNodeUnreachable(nodeId)
  } catch (err) {
    return { ok: false, httpStatus: err.status || 500, code: err.code || 'node_check_failed', error: err.message }
  }
  const gone = await teardownSlot(vm, async () => {
    // Local relay sockets only; a leftover one must not block forgetting the slot.
    try {
      await manager.dropSlotRelays?.(vm.id)
    } catch { }
    return { ok: true, action: 'skipped', teardownConfirmed: true }
  })
  return gone.ok ? { ...gone, node } : gone
}

/** Auth-link hint for the slot's proxy: `name · host:port`, or bare host:port when unnamed. */
function slotProxyHint(px = {}, label = null) {
  if (!px.host) return null
  const endpoint = `${px.host}${px.port ? ':' + px.port : ''}`
  return label ? `${label} · ${endpoint}` : endpoint
}

export function createPanelHandler(ctx) {
  const json = (res, ...args) => (res?._integrationJson || ctx.json)(res, ...args)
  const readBody = (req, ...args) => (req?._integrationReadBody || ctx.readBody)(req, ...args)
  const integrationTokenStore = ctx.integrationTokenStore || new IntegrationTokenStore()
  // A checkout can change under a live Node process; report its boot version.
  const runningVersion = readLocalVersion(ctx.cfg?.paths?.project)
  const hostUnsupported = (res, vm, cap) => {
    if (slotHost(vm).supports(cap)) return false
    json(res, 409, {
      ok: false,
      error: { code: 'remote_unsupported', message: '集群节点上的虚拟机暂不支持此操作' },
    })
    return true
  }
  const requireAuth = (...args) => ctx.requireAuth(...args)
  const cfg = ctx.cfg
  const stickyRouter = ctx.stickyRouter
  const accountQuota = ctx.accountQuota
  const proxyPool = ctx.proxyPool
  const apiKeyStore = ctx.apiKeyStore
  const keyPenalties = ctx.keyPenalties
  const keyLogsGuard = ctx.keyLogsGuard
  const apiEndpointStore = ctx.apiEndpointStore
  const apiScheduler = ctx.apiScheduler
  const panelUsers = ctx.panelUsers
  const plansStore = ctx.plansStore
  const requestLog = ctx.requestLog
  const vmTestSchedule = ctx.vmTestSchedule
  const backupService = ctx.backupService
  const stats = ctx.stats
  const persistRoutingPatch = (...args) => ctx.persistRoutingPatch(...args)
  const applyVmConcurrency = (...args) => ctx.applyVmConcurrency(...args)
  const applyVmRpm = (...args) => ctx.applyVmRpm(...args)
  const applyVmSessionSlots = (...args) => ctx.applyVmSessionSlots(...args)
  const inheritVmScheduling = (...args) => ctx.inheritVmScheduling(...args)
  const applyVmQuotaOverride = (...args) => ctx.applyVmQuotaOverride(...args)
  const initPoolRuntime = (...args) => ctx.initPoolRuntime(...args)
  const poolSchedulerConfig = (...args) => ctx.poolSchedulerConfig(...args)
  const commitImportedOauth = (...args) => ctx.commitImportedOauth(...args)
  const requireSlotProxy = (...args) => ctx.requireSlotProxy(...args)
  const refreshWorkerCredentialForVm = (...args) => ctx.refreshWorkerCredentialForVm(...args)
  const fetchWorkerModels = (...args) => ctx.fetchWorkerModels(...args)
  /**
   * A worker reload finished: lift its maintenance hold. `by` names the operator
   * action that caused the reload; only that may also clear 不可调度.
   */
  function restoreSchedulableIfReady(vmId, { by = null } = {}) {
    clearScheduleHold(cfg.paths.project, vmId, HOLD_MAINTENANCE)
    const vm = getVm(cfg.paths.project, vmId)
    if (!vmHasSchedulableCredential(vm, cfg.paths.project)) {
      markUnschedulable(cfg.paths.project, vmId, 'no_credential')
      return
    }
    if (by) clearUnschedulable(cfg.paths.project, vmId, { by })
  }

  function fillTimezoneFromExit(id) {
    return fillVmTimezoneFromExit(cfg.paths.project, proxyPool, id)
  }

  /**
   * Geo-probe through the slot's real exit: its bound SOCKS5, or the local row
   * of the VPS that runs it (control plane, or the node's own route). A local
   * probe refreshes that row's geo, so the pool page shows the same answer.
   */
  async function probeVmExitGeo(vm) {
    const proxy = vm?.proxy || null
    if (!hasBoundExit(proxy)) return { ok: false, code: 'proxy_required', error: '槽位未绑定出口' }
    const blocked = proxyBlockedReason(proxy)
    if (blocked) return { ok: false, code: blocked, error: blocked }
    if (!isLocalEgressProxy(proxy)) {
      const url = boundProxyUrl(proxy)
      if (!url) return { ok: false, code: 'proxy_url_missing', error: 'bound proxy has no URL' }
      const r = await proxyPool.geoLookup(url, { timeoutMs: proxyPool.state?.config?.geo_timeout_ms })
      if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
      return { ok: true, via: 'socks5', proxy_id: proxy.id || null, geo: r.geo }
    }
    const host = slotHost(vm)
    const via = host.nodeId ? 'node' : 'local'
    if (!host.nodeId) {
      // A control-plane Codex slot leaves through the deployment proxy, not the host route.
      let hostUrl = ''
      try {
        hostUrl = host.localExitProxyUrl(vm) || ''
      } catch { }
      if (hostUrl) {
        const r = await proxyPool.geoLookup(hostUrl, { timeoutMs: proxyPool.state?.config?.geo_timeout_ms })
        if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
        return { ok: true, via: 'deploy_proxy', node_id: null, proxy_id: proxy.id || null, geo: r.geo }
      }
    }
    const rowId = localEgressIdForNode(host.nodeId)
    if (proxyPool.getProxyByIdWithAuth(rowId)) {
      const r = await proxyPool.detectGeo(rowId, { force: true })
      if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
      return { ok: true, via, node_id: host.nodeId || null, proxy_id: rowId, geo: r.geo }
    }
    // Local egress never seeded as a row: look up over the host's route directly.
    let url
    try {
      url = host.localExitProxyUrl(vm)
    } catch (err) {
      return { ok: false, code: err?.code || 'node_egress_unavailable', error: String(err?.message || err) }
    }
    const r = await proxyPool.exitGeo(host.nodeId ? `node:${host.nodeId}` : 'local', url, { detect: true, force: true })
    if (!r?.ok) return { ok: false, code: 'geo_lookup_failed', error: String(r?.error || 'geo lookup failed') }
    return { ok: true, via, node_id: host.nodeId || null, proxy_id: proxy.id || null, geo: r.geo }
  }

  async function bringUpImportedVm(id) {
    let vm = getVm(cfg.paths.project, id)
    let startError = null
    if (!vm) return { start_error: 'vm not found', probe: null }
    if (!hasBoundExit(vm.proxy)) {
      startError = 'no_exit'
    } else {
      const boot = await startSlotReady(vm, cfg.paths.project, { routing: ctx.routingConfig })
      vm = getVm(cfg.paths.project, id) || vm
      if (!boot?.ok) {
        startError = boot?.error || boot?.reason || 'runtime start failed'
        vm =
          (patchVmRecord(cfg.paths.project, id, { status: 'error' }),
            markUnschedulable(cfg.paths.project, id, 'runtime_start_failed', {
              message: String(startError).slice(0, 240),
            }),
            getVm(cfg.paths.project, id)) || vm
      } else {
        vm = patchVmRecord(cfg.paths.project, id, { status: 'running' }) || vm
      }
    }
    vm = getVm(cfg.paths.project, id) || vm
    // A package can carry an access token that already expired (exported hours
    // ago). Refresh it now, before the first /usage probe makes the CLI try its
    // own refresh, and say plainly when the refresh token is no longer valid.
    let credentialWarning = null
    if (!startError && isClaudeVm(vm) && vm?.claude?.has_refresh && needsRefresh(vm?.claude?.expires_at)) {
      const refreshed = await refreshWorkerCredentialForVm({
        vmId: id,
        vmPath: path.join(cfg.paths.project, 'vms', `${id}.json`),
        homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
        vm,
        force: false,
      }).catch((e) => ({ ok: false, error: { code: 'refresh_failed', message: String(e?.message || e) } }))
      if (!refreshed?.ok) {
        const detail = `${refreshed?.error?.code || ''} ${refreshed?.error?.message || ''}`
        // refresh_class 'fatal' = the upstream rejected the refresh token itself (invalid_grant).
        credentialWarning = refreshed?.refresh_class === 'fatal' || /invalid_grant|invalid_refresh_token|revoked/i.test(detail)
          ? '凭证已失效：包里的 access token 已过期，refresh token 也被官方拒绝（invalid_grant）。' +
            '通常是这个账号仍在导出它的地方运行并已刷新过 token（refresh token 只能用一次）。' +
            '请从当前在用的地方重新导出（并停用那边的这个号），或在本槽重新登录。'
          : `包里的 access token 已过期，刷新没有成功（${detail.trim() || 'refresh_failed'}），稍后会自动重试。`
      }
      vm = getVm(cfg.paths.project, id) || vm
    }
    const probed = await panel.buildProbeOne({ cfg, accountQuota, id, routingConfig: ctx.routingConfig })
    const probe = probed?.status
      ? { ok: false, error: probed.body?.error?.message || probed.body?.error?.code || 'probe_failed' }
      : { ok: probed?.data?.ok !== false, source: probed?.data?.source || null }
    return { start_error: startError, probe, credential_warning: credentialWarning }
  }

  async function handleVmTestSchedule(req, res, id) {
    if (!isValidVmId(id)) {
      return json(res, 400, { ok: false, error: { code: 'invalid_vm_id', message: 'invalid vm id' } })
    }
    if (!getVm(cfg.paths.project, id)) {
      return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
    }
    if (req.method === 'GET') {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.get(id) }))
    }
    if (req.method === 'DELETE') {
      vmTestSchedule.remove(id)
      return json(res, 200, panel.ok({ schedule: null }))
    }
    let body
    try {
      body = await readBody(req, 64 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    try {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.save(id, body) }))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_save_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  async function handleVmTestScheduleDefault(req, res) {
    if (req.method === 'GET') {
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.getDefaultTemplate() }))
    }
    let body
    try {
      body = await readBody(req, 16 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    try {
      if (body == null || body.schedule == null) {
        vmTestSchedule.clearDefaultTemplate()
        return json(res, 200, panel.ok({ schedule: null }))
      }
      return json(res, 200, panel.ok({ schedule: vmTestSchedule.saveDefaultTemplate(body.schedule) }))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_default_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  async function handleVmTestScheduleSync(req, res) {
    let body
    try {
      body = await readBody(req, 256 * 1024)
    } catch (error) {
      return json(res, 400, {
        ok: false,
        error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
      })
    }
    const ident = panelIdentity(req)
    let vmIds = body?.vm_ids
    if (body?.scope === 'all' && ident.role === 'user') {
      const ownerId = normalizeOwnerId(req.panelUserId)
      vmIds = listVms(cfg.paths.project)
        .filter((vm) => vmOwnerId(vm) === ownerId)
        .map((vm) => vm.id)
      body = { ...body, scope: 'ids', vm_ids: vmIds }
    } else if (body?.scope === 'ids' && ident.role === 'user') {
      const ownerId = normalizeOwnerId(req.panelUserId)
      vmIds = (Array.isArray(body.vm_ids) ? body.vm_ids : [])
        .map((id) => String(id || '').trim())
        .filter((id) => {
          const vm = getVm(cfg.paths.project, id)
          return vm && vmOwnerId(vm) === ownerId
        })
      body = { ...body, vm_ids: vmIds }
    }
    try {
      const result = vmTestSchedule.syncSchedules({
        scope: body?.scope,
        vmIds: body?.vm_ids,
        schedule: body?.schedule,
        test: body?.test ?? null,
      })
      return json(res, 200, panel.ok(result))
    } catch (error) {
      const typed = error instanceof VmTestScheduleError
      return json(res, typed ? error.status : 500, {
        ok: false,
        error: {
          code: error?.code || 'test_schedule_sync_failed',
          message: String(error?.message || error),
        },
      })
    }
  }

  /** A key may only bind plans its owner has; empty = all of the owner's plans. */
  /**
   * Key 能绑的:用户名下还在用的套餐(套餐 id = 每一份)或其中某一份(「套餐 id#n」)。
   * Key 上原来就有的绑定可以原样留着(那一份过期了也一样),把原来的「整个套餐」
   * 拆成其中几份也可以 —— 只是不能新绑用户没有的套餐。
   */
  function validKeyPlanIds(value, ownerUserId, current = []) {
    const ids = normalizeKeyPlanIds(value)
    if (!ids.length) return []
    const owned = new Set()
    for (const plan of plansStore?.listUserPlans(ownerUserId) || []) {
      owned.add(plan.id)
      owned.add(keyPlanCopyId(plan.id, plan.slot))
    }
    const kept = new Set(normalizeKeyPlanIds(current))
    const allowed = (id) => {
      const entry = parseKeyPlanEntry(id)
      if (!entry) return false
      return owned.has(id) || kept.has(id) || (entry.slot != null && kept.has(entry.plan_id))
    }
    if (ids.some((id) => !allowed(id))) {
      throw Object.assign(new Error('只能绑定该用户已有的套餐'), { status: 400, code: 'plan_not_owned' })
    }
    return ids
  }

  function normalizePanelApiKeyInput(body = {}, req) {
    const normalized = { ...body }
    normalized.user_id = req.apiKeyKind === 'master' ? null : normalizeOwnerId(req.panelUserId)
    if (panelIdentity(req).role !== 'admin') {
      delete normalized.group_id
      delete normalized.vm_pool_id
      delete normalized.api_endpoint_id
      delete normalized.permission_tier
      delete normalized.owner_id
      delete normalized.allowed_endpoints
    }
    const hasRequestQuota = Object.prototype.hasOwnProperty.call(body, 'quota_requests')
    const hasLegacyQuota = Object.prototype.hasOwnProperty.call(body, 'quota')
    const hasUsdQuota = Object.prototype.hasOwnProperty.call(body, 'quota_usd')
    delete normalized.quota
    delete normalized.quota_usd
    if (hasRequestQuota || hasLegacyQuota) {
      normalized.quota_requests = hasRequestQuota ? body.quota_requests : body.quota
    }
    if (hasUsdQuota) normalized.quota = body.quota_usd
    return normalized
  }

  function isApiCategory(value) {
    return (
      String(value || '')
        .trim()
        .toLowerCase() === 'api'
    )
  }

  function isMixedOrApiCategory(value) {
    const v = String(value || '')
      .trim()
      .toLowerCase()
    return v === 'api' || v === 'all'
  }

  function validateKeyEndpoint(value, allowsEndpoint, previous = null) {
    if (value == null) return null
    if (typeof value !== 'string' || !value.trim() || !allowsEndpoint) {
      throw Object.assign(new Error('请选择有效的 API 渠道'), { code: 'invalid_api_endpoint_id' })
    }
    const id = value.trim()
    if (id !== previous) {
      const endpoint = apiEndpointStore.getRaw(id)
      if (!endpoint || endpoint.disabled) {
        throw Object.assign(new Error('所选 API 渠道不存在或已停用'), { code: 'api_endpoint_unavailable' })
      }
    }
    return id
  }

  /** Slots a key may be scoped to. VM 是平台资源:所有角色的密钥都能绑定任意在线 VM。 */
  function keyScopeVms(req) {
    return listVms(cfg.paths.project)
  }

  function rulesFile() {
    return path.join(cfg.paths.root, 'config', 'intercept-rules.json')
  }

  function reloadRules() {
    try {
      const data = JSON.parse(fs.readFileSync(rulesFile(), 'utf8'))
      cfg.intercept.rules = Array.isArray(data) ? data : data.rules || []
    } catch {
      cfg.intercept.rules = []
    }
    return cfg.intercept.rules
  }

  function distillFile() {
    return path.join(cfg.paths.root, 'config', 'distill-rules.json')
  }

  function reloadDistill() {
    cfg.distill = loadDistillRules(distillFile())
    return cfg.distill
  }

  function refusalUnbanRepos(devices = new RefusalDeviceBlocksRepo()) {
    return { devices, sessions: new RefusalSessionBlocksRepo(), guards: new RefusalGuardsRepo(), keys: keyPenalties }
  }

  function refusalGuardSnapshot() {
    const settings = new SettingsRepo()
    const repo = new RefusalGuardsRepo()
    const devices = new RefusalDeviceBlocksRepo()
    const sessions = new RefusalSessionBlocksRepo()
    const read = (key, fallback) => settings.get(key, fallback)
    return {
      ...refusalGuardPolicy(read),
      count: repo.count(),
      items: repo.list(),
      device_count: devices.count(),
      devices: devices.list(),
      session_count: sessions.count(),
      sessions: sessions.list(),
    }
  }

  /** 风险审计「惩罚」页：规则、下拉里的常用错误码、有记录的 Key（封禁中的在前）。 */
  function keyPenaltySnapshot() {
    const now = Date.now()
    const config = keyPenalties.config()
    const rules = new Map(config.rules.map((rule) => [rule.id, rule]))
    const userNames = new Map()
    const userName = (id) => {
      if (id == null || id === '') return null
      if (!userNames.has(id)) {
        let name = null
        try {
          name = panelUsers.getById(id)?.username || null
        } catch {}
        userNames.set(id, name)
      }
      return userNames.get(id)
    }
    const keys = keyPenalties.list().map((rec) => {
      const key = apiKeyStore.getById(rec.key_id)
      const view = key && !key.deleted_at ? publicKeyView(key) : null
      const active = banActive(rec, now)
      const hits = []
      for (const [ruleId, list] of Object.entries(rec.hits || {})) {
        const rule = rules.get(ruleId)
        if (!rule) continue
        const windowMs = rule.window_minutes * 60_000
        const count = list.filter((t) => !windowMs || now - Date.parse(t) < windowMs).length
        if (count) hits.push({ rule_id: ruleId, count, threshold: rule.threshold })
      }
      return {
        key_id: rec.key_id,
        key_name: view?.name ?? null,
        key_masked: view?.key ?? null,
        key_status: view?.status ?? null,
        key_deleted: !view,
        user_id: view?.user_id ?? null,
        user_name: userName(view?.user_id),
        state: active ? 'banned' : rec.banned_at ? 'expired' : 'watching',
        offenses: rec.offenses,
        banned_at: rec.banned_at,
        banned_until: rec.banned_until,
        ban_rule_id: rec.ban_rule_id,
        ban_reason: rec.ban_reason,
        ban_request_id: rec.ban_request_id,
        last_hit_at: rec.last_hit_at,
        last_hit_code: rec.last_hit_code,
        last_hit_request_id: rec.last_hit_request_id,
        updated_at: rec.updated_at,
        hits,
      }
    })
    const order = { banned: 0, watching: 1, expired: 2 }
    keys.sort((a, b) => order[a.state] - order[b.state] || String(b.updated_at).localeCompare(String(a.updated_at)))
    return {
      config,
      codes: PENALTY_CODES,
      keys,
      banned_count: keys.filter((k) => k.state === 'banned').length,
    }
  }

  /**
   * Account scope chips for the risk page: one entry per live platform+plan,
   * plus any selected pair that currently has no slot.
   */
  function jevScopeInventory(selectedKeys = []) {
    let vms = []
    try {
      vms = listVms(cfg.paths.project)
    } catch {
      vms = []
    }
    // One snapshot for every slot in the inventory: the risk page only reads each
    // slot's quota, and resolving them one at a time re-read the account table
    // once per slot (#1043).
    const accountSnap = panel.readAccountSnapshot(accountQuota)
    const inventory = buildScopeInventory(
      vms.map((vm) => ({ ...vm, quota: panel.findAccount(accountQuota, vm, accountSnap)?.unified || null })),
      selectedKeys,
    )
    return {
      ...inventory,
      account_type_options: [],
      account_plan_type_options: [],
    }
  }

  function withJevEndpointStatus(config) {
    const keys = (config.endpoints || []).flatMap((endpoint) => endpoint.keys || [])
    if (!keys.length) return config
    try {
      const rows = new JevUsageRepo().configuredKeyStatuses(keys)
      const byFp = new Map(rows.map((row) => [row.key_fingerprint, row]))
      return {
        ...config,
        endpoints: config.endpoints.map((endpoint) => ({
          ...endpoint,
          keys: endpoint.keys.map((key) => {
            const row = byFp.get(key.key_fingerprint)
            return {
              ...key,
              status: key.retired ? 'paused' : row?.status || key.status,
              last_http_status: row?.last_http_status ?? key.last_http_status ?? null,
            }
          }),
        })),
      }
    } catch {
      return config
    }
  }

  function jevInterceptSnapshot() {
    let config
    try {
      const settings = new SettingsRepo()
      config = publicJevConfig(readJevConfig((key, fallback) => settings.get(key, fallback)))
    } catch {
      config = publicJevConfig(null)
    }
    return {
      ...withJevEndpointStatus(config),
      account_scope: jevScopeInventory(config.account_platform_plans),
    }
  }

  function deactivateVmSlot(id) {
    if (getActiveVmId(cfg.paths.project) === id) {
      clearActiveVmFromDb()
      clearActiveVm(cfg.paths.project)
      reloadActiveVm(cfg)
    }
    return { ok: true, active_vm: getActiveVmId(cfg.paths.project) }
  }

  function activateVmSlot(id) {
    setActiveVm(cfg.paths.project, id)
    reloadActiveVm(cfg)
    const vm = getVm(cfg.paths.project, id)
    accountQuota.ensure({
      account_id: vm?.account_uuid || vm?.claude?.account_uuid || id,
      vm_id: id,
      email: vm?.email || vm?.codex?.email || vm?.claude?.email || null,
      type: normalizeCredentialMode(vm?.claude?.mode),
      max_concurrency: vm?.policy?.maxConcurrency || 2,
      max_rpm: vm?.policy?.maxRpm ?? 0,
    })
    return {
      ok: true,
      active_vm: id,
      runtime: GATEWAY_CAPABILITIES.runtime,
      kernel: GATEWAY_CAPABILITIES.kernel,
    }
  }

  function workerExecForVm(id) {
    const vm = getVm(cfg.paths.project, id)
    if (!vm) return null
    return {
      vmId: id,
      accountId: vm.claude?.account_uuid || id,
      vm,
      homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
      vmPath: path.join(cfg.paths.project, 'vms', `${id}.json`),
    }
  }

  async function panelKernelHealth({ id }) {
    const exec = workerExecForVm(id)
    const vm = exec?.vm || getVm(cfg.paths.project, id)
    if (!exec || !vm) {
      const missing = { reachable: false, status: null, error_code: 'vm_not_found' }
      return { go: missing, rust: missing }
    }
    // only Codex on the old host kernel has its own health; on the Codex CLI the
    // slot runs kin-worker like every other slot
    if (usesHostCodexKernel(vm)) {
      const health = await codexKernelHealth(exec, { timeoutMs: 600 })
      return {
        codex: {
          ...toPublicKernelHealth(health, 'codex'),
          proxy_ok: health?.proxy_ok ?? null,
          accounts: health?.accounts ?? null,
          vm_id: health?.vm_id || id,
        },
      }
    }
    const rust = await rustKernelHealth(exec, { timeoutMs: 600 })
    return {
      rust: toPublicKernelHealth(rust, 'rust'),
    }
  }

  function vmWithSlotPolicyPatch(vm, patch) {
    const desired = structuredClone(vm)
    if (Object.prototype.hasOwnProperty.call(patch, 'inference_engine')) {
      if (patch.inference_engine) desired.inference_engine = patch.inference_engine
      else delete desired.inference_engine
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'persona_preset')) {
      if (patch.persona_preset) desired.persona_preset = patch.persona_preset
      else delete desired.persona_preset
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'dataplane')) {
      if (patch.dataplane) desired.dataplane = patch.dataplane
      else delete desired.dataplane
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'cli_mode')) {
      if (patch.cli_mode) desired.cli_mode = patch.cli_mode
      else delete desired.cli_mode
    }
    return desired
  }

  function applySlotPolicyWithRuntime(id, patch, options = {}) {
    return withVmLock(path.join(cfg.paths.project, 'vms', `${id}.json`), () =>
      applySlotPolicyWithRuntimeLocked(id, patch, options),
    )
  }

  // PATCH already owns the full record lock, including its other metadata/config writes.
  async function applySlotPolicyWithRuntimeLocked(
    id,
    patch,
    {
      maintenance = false,
      previousRouting = structuredClone(ctx.routingConfig),
    } = {},
  ) {
    const current = getVm(cfg.paths.project, id)
    if (!current) return { ok: false, id, code: 'vm_not_found', error: 'vm not found' }
    const desired = vmWithSlotPolicyPatch(current, patch)
    const previousEngine = resolveInferenceEngine(current, previousRouting)
    const targetEngine = resolveInferenceEngine(desired, ctx.routingConfig)
    const workerConfigChanged = Object.hasOwn(patch, 'persona_preset') || Object.hasOwn(patch, 'dataplane')
    const engineChanged = previousEngine !== targetEngine
    if ((engineChanged || workerConfigChanged) && current.status === 'running' && !maintenance) {
      return withSlotMaintenance({
        projectRoot: cfg.paths.project,
        id,
        watchdog: ctx.kernelWatchdog,
        poolScheduler: ctx.poolScheduler,
        operation: () =>
          applySlotPolicyWithRuntimeLocked(id, patch, {
            maintenance: true,
            previousRouting,
          }),
      })
    }
    let switched = null
    if (Object.hasOwn(patch, 'inference_engine') && engineChanged) {
      switched = await switchSlotInferenceEngine(desired, cfg.paths.project, targetEngine, {
        ops: { routing: ctx.routingConfig, ...(ctx.kernelPolicyOps || {}) },
      })
      if (!switched.ok) {
        return { ok: false, id, code: switched.code || 'engine_switch_failed', error: switched.error, switch: switched }
      }
    }
    try {
      const saved = persistSlotEnginePolicy(cfg.paths.project, id, patch)
      if (!saved) return { ok: false, id, code: 'vm_not_found', error: 'vm not found' }
      if (!usesHostCodexKernel(saved) && workerConfigChanged) {
        const write = ctx.kernelPolicyOps?.writeKernelConfig || writeKernelConfig
        write(cfg.paths.project, saved, { routing: ctx.routingConfig, timezone: saved.timezone })
      }
      if (!usesHostCodexKernel(saved) && workerConfigChanged && current.status === 'running' && !switched) {
        const restarted = await (ctx.kernelPolicyOps?.restartRustKernel || restartRustKernel)(slotExec(cfg.paths.project, saved)).catch(
          (error) => ({ ok: false, error: String(error?.message || error).slice(0, 200) }),
        )
        if (!restarted?.ok) {
          markUnschedulable(cfg.paths.project, id, 'runtime_start_failed', {
            code: restarted?.code || 'worker_restart_failed',
          })
          return {
            ok: false,
            id,
            code: restarted?.code || 'worker_restart_failed',
            error: restarted?.error || 'worker restart failed',
          }
        }
      }
      panel.resetVmCircuit({ cfg, poolScheduler: ctx.poolScheduler, id })
      clearUnschedulable(cfg.paths.project, id, { by: 'operator' })
      return {
        ok: true,
        id,
        vm: saved,
        configured_engine: saved.inference_engine || null,
        resolved_engine: resolveInferenceEngine(saved, ctx.routingConfig),
        cli_mode: saved.cli_mode || null,
        resolved_cli_mode: resolveCliMode(saved, ctx.routingConfig),
        dataplane: saved.dataplane || null,
        resolved_dataplane: resolveKernelDataplane(saved, ctx.routingConfig),
        active_engine: switched?.active_engine || targetEngine,
        runtime: switched?.runtime || null,
      }
    } catch (error) {
      let rollback = null
      if (switched) rollback = await switchSlotInferenceEngine(current, cfg.paths.project, previousEngine)
      return {
        ok: false,
        id,
        code: rollback && !rollback.ok ? 'engine_switch_rollback_failed' : 'engine_persist_failed',
        error: String(error?.message || error),
        rollback,
      }
    }
  }

  function projectSlotKernelConfig(vm) {
    if (!vm?.id || isCodexVm(vm)) return null
    const full = getVm(cfg.paths.project, vm.id) || vm
    return writeKernelConfig(cfg.paths.project, full, {
      routing: ctx.routingConfig,
      timezone: full.timezone,
    })
  }

  function restoreRoutingRuntime(previous) {
    ctx.routingConfig = previous
    ctx.healthMonitor?.setConfig(ctx.routingConfig.health_probe)
    ctx.usageProbeMonitor?.setConfig(ctx.routingConfig.usage_probe)
    ctx.notifyMonitor?.setConfig(ctx.routingConfig.notify)
    if (ctx.routingConfig.logging) {
      requestLog.setConfig({
        mode: ctx.routingConfig.logging.mode,
        retainDays: ctx.routingConfig.logging.retain_days,
        debugRetainDays: ctx.routingConfig.logging.debug_retain_days,
        maxMb: ctx.routingConfig.logging.max_mb,
        mutedErrorClasses: ctx.routingConfig.logging.muted_error_classes,
      })
    }
    stickyRouter.reloadConfig(ctx.routingConfig)
    accountQuota.reloadConfig(ctx.routingConfig)
    ctx.poolScheduler?.reloadConfig?.(poolSchedulerConfig())
  }

  async function prepareInheritedInferenceEngine(body) {
    if (!body?.inference) return { ok: true, changed: false, items: [] }
    const previous = normalizeInferenceConfig(ctx.routingConfig.inference || {}).engine
    const target = normalizeInferenceConfig({ ...(ctx.routingConfig.inference || {}), ...body.inference }).engine
    if (previous === target) return { ok: true, changed: false, items: [] }
    const previousRoutingConfig = structuredClone(ctx.routingConfig)
    return switchInheritedInferenceEngines({
      projectRoot: cfg.paths.project,
      previousEngine: previous,
      targetEngine: target,
      commit: async () => {
        try {
          return await persistRoutingPatch(body)
        } catch (error) {
          restoreRoutingRuntime(previousRoutingConfig)
          if (body.pool || body.failover) initPoolRuntime()
          throw error
        }
      },
    })
  }

  async function oauthStatusWithWorker(id = null) {
    const vmId = id || getActiveVmId(cfg.paths.project)
    const exec = workerExecForVm(vmId)
    if (!exec) return { ok: false, vm_id: vmId, error: 'vm_not_found' }
    const health = await rustKernelHealth(exec)
    return {
      ok: !!health.ok,
      vm_id: vmId,
      refresh_owner: 'go-slot-worker',
      proxy_required: true,
      worker: health,
      credential: health.credential || null,
    }
  }

  async function readUsage(kind, method, args) {
    if (!usagePoolEnabled()) return null
    try {
      return await usageRead({
        kind,
        method,
        args,
        mutedErrorClasses: requestLog?.mutedErrorClasses || [],
      })
    } catch (err) {
      console.warn(`[sqlite-pool] ${kind}.${method}: ${err?.message || err}`)
      return null
    }
  }

  return async function handlePanel(req, res, url) {
    const p = url.pathname
    if (!p.startsWith('/admin') && !p.startsWith('/api/panel')) return false

    // Removed commercial surfaces are not part of the panel API.
    if (
      /\/api\/panel\/(?:crag-shop|subscription)(?:$|\/)/i.test(p) ||
      /\/crag-license$|\/crag-kernel$|\/crag-update$|\/api\/panel\/billing(?:$|\/)/.test(p) ||
      /(?:^|[\/-])gemini(?:$|[\/-])/i.test(p) ||
      p.startsWith('/api/panel/kernels') ||
      p.startsWith('/api/panel/wrap-cli') ||
      p.includes('/wrap-cli/') ||
      p === '/api/panel/dataplane'
    ) {
      return json(res, 404, { ok: false, error: { code: 'not_found', message: 'not found' } })
    }

    if (p.startsWith('/admin')) {
      if (!requireAuth(req, res)) return true
      if (panelIdentity(req).role !== 'admin') {
        json(
          res,
          403,
          makeError({
            type: ErrorType.PERMISSION,
            code: 'forbidden',
            message: 'Admin routes require an administrator',
            status: 403,
          }).body,
        )
        return true
      }
    }
    if (p === '/admin/models/refresh') return false

    if (p === '/admin/routing' && req.method === 'GET') {
      if (!requireAuth(req, res)) return
      return json(res, 200, {
        routing: publicRoutingNotify(ctx.routingConfig),
        sticky: stickyRouter.stats(),
        pool: ctx.poolScheduler.snapshot(),
        account_runtime: ctx.runtimeRepo.list(),
      })
    }
    if (p === '/admin/routing' && (req.method === 'PUT' || req.method === 'POST')) {
      if (!requireAuth(req, res)) return
      const body = await readBody(req, cfg.limits.max_body_bytes)
      let applied
      try {
        applied = await persistRoutingPatch(body)
      } catch (error) {
        if (error instanceof TypeError || error instanceof RangeError) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: error.code || 'invalid_openai_quota',
              message: error.message,
            },
          })
        }
        throw error
      }
      return json(res, 200, {
        ok: true,
        routing: publicRoutingNotify(ctx.routingConfig),
        applied_concurrency: applied.concurrency,
        applied_rpm: applied.rpm,
      })
    }
    if (p === '/admin/quota' && req.method === 'GET') {
      if (!requireAuth(req, res)) return
      return json(res, 200, accountQuota.snapshot())
    }

    // ---- Multi-VM + usage management ----
    if (req.method === 'GET' && p === '/admin/vms') {
      if (!requireAuth(req, res)) return
      const active = getActiveVmId(cfg.paths.project)
      const vms = listVms(cfg.paths.project, ctx.routingConfig).map((v) => ({ ...v, active: v.id === active }))
      return json(res, 200, { vms, active_vm: active, total: vms.length })
    }
    if (req.method === 'GET' && p.startsWith('/admin/vms/') && !p.includes('/probe') && !p.endsWith('/activate')) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      const vm = getVm(cfg.paths.project, id)
      if (!vm) return json(res, 404, { error: { message: 'vm not found' } })
      return json(res, 200, {
        vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
        active: getActiveVmId(cfg.paths.project) === id,
      })
    }
    if (req.method === 'POST' && /^\/admin\/vms\/[^/]+\/activate$/.test(p)) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      if (!getVm(cfg.paths.project, id)) return json(res, 404, { error: { message: 'vm not found' } })
      return json(res, 200, activateVmSlot(id))
    }
    if (req.method === 'POST' && /^\/admin\/vms\/[^/]+\/deactivate$/.test(p)) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      if (!getVm(cfg.paths.project, id)) return json(res, 404, { error: { message: 'vm not found' } })
      return json(res, 200, deactivateVmSlot(id))
    }
    if (req.method === 'POST' && /^\/admin\/vms\/[^/]+\/probe$/.test(p)) {
      if (!requireAuth(req, res)) return
      const id = p.split('/')[3]
      const hop = (await readBody(req, 4096).catch(() => ({})))?.hop !== false
      const result = await panel.buildProbeOne({ cfg, accountQuota, id, hop, routingConfig: ctx.routingConfig })
      if (result.status) return json(res, result.status, result.body)
      return json(res, 200, { vm_id: id, account_uuid: result.data?.account_uuid, probe: result.data })
    }
    if (req.method === 'POST' && p === '/admin/vms/probe-all') {
      if (!requireAuth(req, res)) return
      const hop = (await readBody(req, 4096).catch(() => ({})))?.hop === true
      const result = await panel.buildProbeAll({ cfg, accountQuota, hop, routingConfig: ctx.routingConfig })
      return json(res, 200, result)
    }
    if (req.method === 'GET' && p === '/admin/usage/summary') {
      if (!requireAuth(req, res)) return
      const snap = accountQuota.snapshot()
      const vms = listVms(cfg.paths.project, ctx.routingConfig)
      const accounts = snap.accounts || []
      const max5 = Math.max(0, ...accounts.map((a) => Number(a.unified?.['5h']?.utilization || 0)))
      const max7 = Math.max(0, ...accounts.map((a) => Number(a.unified?.['7d']?.utilization || 0)))
      const sumTokensIn = accounts.reduce((s, a) => s + (a.tokens_in || 0), 0)
      const sumTokensOut = accounts.reduce((s, a) => s + (a.tokens_out || 0), 0)
      const sumReq = accounts.reduce((s, a) => s + (a.requests || 0), 0)
      const nearLimit = accounts.filter(
        (a) =>
          Number(a.unified?.['5h']?.utilization || 0) >= snap.safety_ratio ||
          Number(a.unified?.['7d']?.utilization || 0) >= snap.safety_ratio,
      )
      return json(res, 200, {
        safety_ratio: snap.safety_ratio,
        vm_count: vms.length,
        account_count: accounts.length,
        totals: {
          requests: sumReq,
          tokens_in: sumTokensIn,
          tokens_out: sumTokensOut,
          peak_5h_utilization: max5,
          peak_7d_utilization: max7,
          near_limit_count: nearLimit.length,
        },
        accounts,
        vms,
      })
    }

    // ========== Panel login (public) ==========
    // Hands out the session cookie. Shared by the password-only path and by the
    // second step of two-factor sign-in, which has no password to replay.
    const grantPanelSession = (authed, { password = '' } = {}) => {
      let buyerId = authed?.id
      if (authed.source === 'env' && password) {
        try {
          buyerId = panelUsers.bootstrapFromEnv({ username: authed.username, password })?.id
        } catch { }
      }
      const buyer = buyerId ? { id: buyerId } : authed.source === 'env' ? { configuredAdmin: true } : undefined
      const token = createPanelSession(authed.username, { role: authed.role, buyer })
      const secure = panelCookieSecure(req)
      res.setHeader('Set-Cookie', panelSessionCookie(token, { secure }))
      const me = { user: authed.username, role: authed.role }
      return json(res, 200, {
        ok: true,
        token,
        user: me.user,
        role: me.role,
        views: mePayload({ panelUser: me.user, panelRole: me.role }).views,
        capabilities: mePayload({ panelUser: me.user, panelRole: me.role }).capabilities,
        expires_in: 7 * 24 * 3600,
      })
    }
    const twoFactorFailure = (err) =>
      json(res, err instanceof TwoFactorError ? err.status : 400, {
        ok: false,
        error: {
          message: String(err?.message || '验证失败'),
          code: err instanceof TwoFactorError ? err.code : 'totp_failed',
          type: 'auth',
        },
      })

    if (req.method === 'POST' && p === '/api/panel/login') {
      const body = await readBody(req, 4096)
      const username = body.username || body.user || body.u || ''
      const password = body.password || body.pass || body.p || ''
      const waitMs = loginWaitMs(username)
      if (waitMs > 0) {
        const sec = Math.ceil(waitMs / 1000)
        res.setHeader?.('retry-after', String(sec))
        return json(res, 429, {
          ok: false,
          error: { message: `登录失败次数过多，请 ${sec} 秒后再试`, code: 'login_throttled', type: 'auth', retry_after: sec },
        })
      }
      const authed = verifyPanelLogin(username, password)
      if (!authed) {
        recordLoginFailure(username)
        return json(res, 401, { ok: false, error: { message: '用户名或密码错误', type: 'auth' } })
      }
      recordLoginSuccess(username)
      let needsCode = false
      try {
        needsCode = isTwoFactorEnabled(authed.username)
      } catch (e) {
        return twoFactorFailure(e)
      }
      if (needsCode) {
        // A client may post the code up front; otherwise it gets a challenge
        // and posts it to /api/panel/login/totp. No session until a code lands.
        const code = body.code || body.totp || body.otp || ''
        if (!code) {
          const challenge = issueTwoFactorChallenge(authed.username, {
            claims: { role: authed.role, id: authed.id || null, source: authed.source || 'db' },
          })
          return json(res, 401, {
            ok: false,
            totp_required: true,
            challenge: challenge.challenge,
            expires_in: challenge.expires_in,
            error: { message: '请输入两步验证码', code: 'totp_required', type: 'auth' },
          })
        }
        try {
          verifyTwoFactorCode(authed.username, code)
        } catch (e) {
          return twoFactorFailure(e)
        }
      }
      return grantPanelSession(authed, { password })
    }
    if (req.method === 'POST' && p === '/api/panel/login/totp') {
      const body = await readBody(req, 4096)
      let name = ''
      let claims = {}
      try {
        const opened = consumeTwoFactorChallenge(body.challenge || body.token || '')
        name = opened.username
        claims = opened.claims
      } catch (e) {
        return twoFactorFailure(e)
      }
      // Re-read the account: a role change or a disable since the password step wins.
      const fresh = panelUsers.getByUsername(name)
      if (fresh && fresh.enabled === false) {
        return json(res, 403, { ok: false, error: { message: '账号已停用', code: 'user_disabled', type: 'auth' } })
      }
      try {
        verifyTwoFactorCode(name, body.code || body.totp || body.otp || '')
      } catch (e) {
        return twoFactorFailure(e)
      }
      return grantPanelSession({
        username: fresh?.username || name,
        role: fresh?.role || claims.role || 'admin',
        id: fresh?.id || claims.id || null,
        source: fresh ? 'db' : claims.source === 'env' ? 'env' : 'db',
      })
    }
    if (req.method === 'POST' && p === '/api/panel/logout') {
      const tok = extractPanelToken(req)
      if (tok) revokePanelSession(tok)
      const secure = panelCookieSecure(req)
      res.setHeader('Set-Cookie', clearPanelSessionCookie({ secure }))
      return json(res, 200, { ok: true })
    }

    if (p.startsWith('/api/panel')) {
      const delegated = req[INTEGRATION_DELEGATED] === true
      if (delegated) {
        req.apiKeyKind = 'master'
        req.panelRole = 'admin'
        req.panelUser = 'integration'
      } else {
        if (!requireAuth(req, res)) return
        // Managed client keys may only call protocol endpoints — never panel/admin.
        // Only panel session or master KIN_API_KEY may administer.
        const isPanelOperator = !!req.panelUser || req.apiKeyKind === 'master'
        if (!isPanelOperator) {
          return json(
            res,
            403,
            makeError({
              type: ErrorType.PERMISSION,
              code: 'forbidden',
              message: 'Panel requires admin login or master API key',
              status: 403,
            }).body,
          )
        }
      }
      if (req.method === 'GET' && p === '/api/panel/me') {
        const me = mePayload(req)
        const version = runningVersion
        // 租户顶栏要显示套餐还有多久到期:只给套餐名与到期时间,金额仍然只在套餐页按百分比给。
        const planExpiry =
          me.role === 'user' && req.panelUserId ? planExpirySummary(plansStore, req.panelUserId) : null
        const payload = { ...me, version, plan_expiry: planExpiry }
        return json(res, 200, { ok: true, ...payload, data: payload })
      }
      // Every role changes its own password here (before the RBAC gate). The
      // current password is required so a hijacked session cannot take over.
      if (req.method === 'POST' && p === '/api/panel/me/password') {
        const self = String(req.panelUser || '')
        const rec = self ? panelUsers.getByUsername(self) : null
        if (!rec) {
          return json(res, 403, {
            ok: false,
            error: { code: 'panel_session_required', message: '请使用面板账号登录后再修改密码' },
          })
        }
        const body = await readBody(req, 4096).catch(() => ({}))
        const current = String(body?.current_password || '')
        const next = String(body?.new_password || '')
        if (!current) return json(res, 400, { ok: false, error: { code: 'password_required', message: '请输入当前密码' } })
        if (!verifyPanelLogin(self, current)) {
          return json(res, 403, { ok: false, error: { code: 'password_invalid', message: '当前密码不正确' } })
        }
        if (next === current) {
          return json(res, 400, { ok: false, error: { code: 'password_unchanged', message: '新密码不能和当前密码相同' } })
        }
        try {
          panelUsers.update(rec.id, { password: next }, { actorId: rec.id })
        } catch (e) {
          return json(res, 400, { ok: false, error: { code: e.code || 'invalid_password', message: String(e.message || e) } })
        }
        revokePanelSessionsForUser(self, { exceptToken: extractPanelToken(req) })
        return json(res, 200, panel.ok({ changed: true }))
      }
      // ========== Two-factor for the signed-in account ==========
      // Before the RBAC gate on purpose: every role manages its own 2FA. A
      // master API key is not an account, so it has nothing to manage here.
      if (p === '/api/panel/2fa' || p.startsWith('/api/panel/2fa/')) {
        const self = String(req.panelUser || '')
        if (!self) {
          return json(res, 403, {
            ok: false,
            error: { code: 'panel_session_required', message: '请使用面板账号登录后再管理两步验证' },
          })
        }
        // Changing a second factor must prove the first one again, so a
        // hijacked session cannot silently rebind or remove it.
        const reauth = (body) => {
          const password = body?.password || body?.pass || ''
          if (!password) throw new TwoFactorError('请输入当前密码', 'password_required', 400)
          if (!verifyPanelLogin(self, password)) throw new TwoFactorError('当前密码不正确', 'password_invalid', 403)
        }
        try {
          if (req.method === 'GET' && p === '/api/panel/2fa') {
            return json(res, 200, panel.ok(twoFactorStatus(self)))
          }
          if (req.method === 'POST' && p === '/api/panel/2fa/setup') {
            const body = await readBody(req, 4096).catch(() => ({}))
            reauth(body)
            return json(res, 200, panel.ok(beginTwoFactorSetup(self, { issuer: 'kin-gateway', account: self })))
          }
          if (req.method === 'POST' && p === '/api/panel/2fa/enable') {
            const body = await readBody(req, 4096).catch(() => ({}))
            const result = confirmTwoFactorSetup(self, body?.code || body?.totp || body?.otp || '')
            // Other sessions were opened without a second factor; make them re-authenticate.
            revokePanelSessionsForUser(self, { exceptToken: extractPanelToken(req) })
            return json(res, 200, panel.ok({ ...twoFactorStatus(self), ...result }))
          }
          if (req.method === 'POST' && p === '/api/panel/2fa/disable') {
            const body = await readBody(req, 4096).catch(() => ({}))
            reauth(body)
            verifyTwoFactorCode(self, body?.code || body?.totp || body?.otp || '')
            disableTwoFactor(self)
            return json(res, 200, panel.ok({ ...twoFactorStatus(self), disabled: true }))
          }
          if (req.method === 'POST' && p === '/api/panel/2fa/recovery') {
            const body = await readBody(req, 4096).catch(() => ({}))
            reauth(body)
            const result = regenerateRecoveryCodes(self)
            return json(res, 200, panel.ok({ ...twoFactorStatus(self), ...result }))
          }
        } catch (e) {
          return twoFactorFailure(e)
        }
        return json(res, 404, { ok: false, error: { code: 'not_found', message: 'Not found' } })
      }
      const gate = authorizePanelRoute(req.method, p, panelIdentity(req).role)
      if (!gate.ok) {
        return json(
          res,
          403,
          makeError({
            type: ErrorType.PERMISSION,
            code: gate.code || 'forbidden',
            message: gate.message || '当前权限无法执行此操作',
            status: 403,
          }).body,
        )
      }
      if (!delegated && p.startsWith('/api/panel/integration')) {
        const handled = await handleIntegrationAdminRoute(req, res, p, {
          tokenStore: integrationTokenStore,
          json,
          readBody,
        })
        if (handled !== false) return
      }
      if (
        denyIfUserMissesVm(req, res, {
          projectRoot: cfg.paths.project,
          json,
          path: p,
        }) ||
        denyIfUserMissesProxy(req, res, { proxyPool, json, path: p })
      ) {
        return true
      }
      // Cold slot moves are administrator-only (not a tenant placement edit).
      const migrationRoute = /^\/api\/panel\/vms\/([^/]+)\/migration$/.exec(p)
      if (migrationRoute && ['GET', 'POST'].includes(req.method)) {
        const id = migrationRoute[1]
        if (!isValidVmId(id))
          return json(res, 400, { ok: false, error: { code: 'invalid_vm_id', message: '非法槽位 ID' } })
        if (!getVm(cfg.paths.project, id))
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: '槽位不存在' } })
        if (req.method === 'GET') return json(res, 200, panel.ok(slotMigrationJob(cfg.paths.project, id)))
        try {
          const body = await readBody(req, 8192)
          const { job } = startSlotMigration({
            projectRoot: cfg.paths.project,
            id,
            body,
            routing: ctx.routingConfig,
            proxyPool,
            watchdog: ctx.kernelWatchdog,
            poolScheduler: ctx.poolScheduler,
            ops: ctx.slotMigrationOps,
          })
          return json(res, 202, panel.ok(job))
        } catch (err) {
          return json(res, err.status || 500, {
            ok: false,
            error: { code: err.code || 'migration_failed', message: redactSecrets(err.message) },
          })
        }
      }
      const movingVm = /^\/api\/panel\/vms\/([^/]+)(?:\/|$)/.exec(p)?.[1]
      if (req.method !== 'GET' && movingVm && isValidVmId(movingVm) && slotMigrationBusy(cfg.paths.project, movingVm)) {
        return json(res, 409, {
          ok: false,
          error: { code: 'migration_busy', message: '槽位迁移中或待人工恢复，暂不能修改' },
        })
      }
      const kernelSwitchRoute = /^\/api\/panel\/vms\/([^/]+)\/kernel-switch$/.exec(p)
      if (kernelSwitchRoute && ['GET', 'POST'].includes(req.method)) {
        return json(res, 410, {
          ok: false,
          error: { code: 'commercial_features_removed', message: 'Vendor kernel switching is removed; the open worker is always used.' },
        })
      }
      if ((req.method === 'GET' || req.method === 'PUT') && p === '/api/panel/onboarding') {
        if (req.method === 'PUT') {
          const body = await readBody(req, 4096).catch(() => ({}))
          if (body?.action === 'profile' && panelIdentity(req).role !== 'admin') {
            return json(res, 403, {
              ok: false,
              error: { code: 'forbidden', message: '当前权限无法执行此操作' },
            })
          }
          try {
            const settings = new SettingsRepo()
            const user = onboardingUserOf(req)
            const state = loadOnboardingState(settings)
            let next
            if (body?.action === 'profile') {
              await applyUsageProfile({
                mode: body?.mode,
                persistRouting: (patch) => persistRoutingPatch(patch),
                settings,
                distillFile: distillFile(),
                setDistill: (rules) => {
                  cfg.distill = rules
                },
              })
              next = setOnboardingProfile(state, user, body?.mode)
            } else {
              next = applyOnboardingAction(state, user, body?.action)
            }
            saveOnboardingState(settings, next)
          } catch (e) {
            if (e.code === 'invalid_action' || e.code === 'invalid_profile') {
              return json(res, 400, {
                ok: false,
                error: { message: String(e.message || e), code: e.code },
              })
            }
            throw e
          }
        }
        return json(res, 200, panel.ok(onboardingPayloadFor(req, ctx)))
      }
      if (p.startsWith('/api/panel/cluster/')) return ctx.clusterRoutes.handle(req, res, url)
      if (req.method === 'GET' && p === '/api/panel/database/metrics') {
        const snapshot = await snapshotDatabaseMetricsAsync({
          db: getDb(),
          dbPath: getDbPath(),
          pgPool: getPgPool(),
          usageCache: getUsageCache(),
          cacheRuntime: getCacheRuntime(),
        })
        return json(res, 200, panel.ok(snapshot))
      }
      if (req.method === 'GET' && p === '/api/panel/version') {
        const status = await buildUpdateStatus({
          projectRoot: cfg?.paths?.project,
          currentVersion: runningVersion,
          upgrade: await readHostUpgradeStatus(),
        })
        return json(res, 200, panel.ok(status))
      }
      if (req.method === 'GET' && p === '/api/panel/changelog') {
        const current = runningVersion
        const entries = loadChangelog(cfg?.paths?.project)
        return json(res, 200, panel.ok({ current, current_tag: `v${current}`, entries }))
      }
      if (req.method === 'POST' && p === '/api/panel/update') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await startHostUpgrade({
          projectRoot: cfg?.paths?.project,
          currentVersion: runningVersion,
          confirm: body?.confirm === true,
          version: body?.version,
        })
        if (result.error) {
          return json(res, result.status, {
            ok: false,
            error: result.error,
            data: result.data || null,
          })
        }
        return json(res, result.status, panel.ok(result.data))
      }
      // 套餐(plans):Claude 订阅额度套餐。fixed = 美元上限(滚动窗口);auto = 对齐账号窗口;
      // 第三窗口 fable = usage-credits 模型独立额度(off = 未配置,回退 5h/7d)。
      if (p === '/api/panel/plans' || p === '/api/panel/plans/accounts' || /^\/api\/panel\/plans\/[^/]+$/.test(p)) {
        const planDeps = { usageRepo: requestLog?.repo ?? null, accountsRepo: accountQuota?.repo ?? null, plansRepo: plansStore ?? null }
        // 租户只看自己的套餐与用量,不暴露对齐账号等信息。
        if (panelIdentity(req).role !== 'admin') {
          if (req.method === 'GET' && p === '/api/panel/plans') {
            // 租户只拿百分比:不暴露美元总额/金额,也不暴露对齐账号的用量。
            const strip = (st) => ({
              mode: st.mode,
              state: st.state,
              used_ratio: st.used_ratio,
              remaining: st.remaining,
              // 用户自己的窗口重置时间;idle = 还没开始计时(首次使用后开始)。
              reset_at: st.reset_at,
              idle: !!st.idle,
            })
            const mine = (
              plansStore?.listUserPlans(req.panelUserId, { includeStatus: true, includeExpired: true, ...planDeps }) || []
            ).map((plan) => ({
              // 每一份一个 id(同一个套餐绑多份时「套餐 id#n」),名字第 2 份起带「· 第 n 份」。
              id: plan.binding || plan.id,
              plan_id: plan.id,
              slot: plan.slot ?? 1,
              name: plan.name,
              base_name: plan.base_name || plan.name,
              expires_at: plan.expires_at || null,
              expired: !!plan.expired,
              days_left: plan.days_left ?? null,
              windows: Object.fromEntries(Object.entries(plan.windows).map(([k, st]) => [k, strip(st)])),
            }))
            // 套餐全部到期被回收:告诉租户为什么请求被拦截(只给套餐名与到期时间)。
            const lapse = !mine.length && plansStore?.isPlanLapsed?.(req.panelUserId) ? plansStore.planLapse(req.panelUserId) : null
            return json(
              res,
              200,
              panel.ok({
                items: mine,
                lapse: lapse
                  ? { reclaimed_at: lapse.reclaimed_at, plans: lapse.plans.map((x) => ({ name: x.name, expires_at: x.expires_at })) }
                  : null,
              }),
            )
          }
          return json(res, 403, { ok: false, error: { code: 'forbidden', message: '仅管理员可管理套餐' } })
        }
        const planView = (plan) => ({
          ...plan,
          windows: {
            '5h': planWindowStatus(plan, '5h', planDeps),
            '7d': planWindowStatus(plan, '7d', planDeps),
            fable: planWindowStatus(plan, 'fable', planDeps),
          },
          estimates: Object.fromEntries(
            ['5h', '7d', 'fable'].map((k) => {
              const mode = k === 'fable' ? plan.mode_fable : plan[`mode_${k}`]
              const target = mode === 'auto' ? alignTargetOf(plan[`account_id_${k}`]) : null
              if (!target) return [k, null]
              return [
                k,
                target.type
                  ? typeWindowEstimate(target.type, k, planDeps)
                  : accountWindowEstimate(accountQuota.repo.get(target.account), k, planDeps),
              ]
            }),
          ),
          assigned_users: (plansStore?.assignedUserIds(plan.id) || []).length,
        })
        if (req.method === 'GET' && p === '/api/panel/plans') {
          return json(res, 200, panel.ok({ items: (plansStore?.list() || []).map(planView) }))
        }
        if (req.method === 'GET' && p === '/api/panel/plans/accounts') {
          const items = (accountQuota?.repo?.list?.() || [])
            .filter((a) => a.vm_id)
            .map((a) => ({
              account_id: a.account_id,
              label: a.name || a.email || a.account_id,
              vm_id: a.vm_id,
              windows: {
                '5h': accountWindowEstimate(a, '5h', planDeps),
                '7d': accountWindowEstimate(a, '7d', planDeps),
                fable: accountWindowEstimate(a, 'fable', planDeps),
              },
            }))
          // 套餐对齐的单位:账号套餐类型(同类账号的官方额度相同,读数一起推算)。
          const types = [...(plansStore?.planTypes?.(accountQuota?.repo) || new Map()).entries()]
            .map(([type, members]) => ({
              type,
              value: `tier:${type}`,
              label: planTypeLabel(type),
              members: members
                .map((a) => ({ vm_id: a.vm_id, label: a.name || a.email || a.account_id }))
                .sort((x, y) => String(x.vm_id).localeCompare(String(y.vm_id), undefined, { numeric: true })),
              windows: {
                '5h': typeWindowEstimate(type, '5h', planDeps),
                '7d': typeWindowEstimate(type, '7d', planDeps),
                fable: typeWindowEstimate(type, 'fable', planDeps),
              },
            }))
            .sort((x, y) => y.members.length - x.members.length || x.label.localeCompare(y.label))
          return json(res, 200, panel.ok({ items, types }))
        }
        // 重新校准。按类型对齐:用已存读数立即重算(不丢数据);按账号对齐(旧套餐):
        // 清掉该账号的总额校准与读数,从下一次读数重新累计。
        if (req.method === 'POST' && p === '/api/panel/plans/recalibrate') {
          const body = await readBody(req, 4096).catch(() => ({}))
          const type = String(body?.type || '').trim()
          if (type) {
            if (!plansStore.typeMembers(type, accountQuota?.repo).length) {
              return json(res, 404, { ok: false, error: { message: '这一类账号已经没有了', code: 'plan_type_empty' } })
            }
            const any = plansStore.rebuildTypeCalibration(type, { accountsRepo: accountQuota?.repo, usageRepo: requestLog?.repo ?? null })
            return json(res, 200, panel.ok({ type, estimated: !!any }))
          }
          const accountId = String(body?.account_id || '').trim()
          const account = accountId ? accountQuota?.repo?.get?.(accountId) : null
          if (!account) return json(res, 404, { ok: false, error: { message: '账号不存在', code: 'account_not_found' } })
          plansStore.resetCalibration(accountId)
          try {
            plansStore.observeAccount(account, { usageRepo: requestLog?.repo ?? null })
          } catch {}
          return json(res, 200, panel.ok({ account_id: accountId }))
        }
        if (req.method === 'POST' && p === '/api/panel/plans') {
          const body = await readBody(req, 16384).catch(() => ({}))
          try {
            const rec = plansStore.create(body || {})
            return json(res, 201, panel.ok({ item: planView(rec) }))
          } catch (e) {
            const status = e.code === 'plan_name_exists' ? 409 : 400
            return json(res, status, {
              ok: false,
              error: { message: String(e.message || e), code: e.code || 'plan_create_failed' },
            })
          }
        }
        const planId = p.split('/')[4]
        if (req.method === 'DELETE' && planId) {
          if (!plansStore.remove(planId)) return json(res, 404, { ok: false, error: { message: '套餐不存在' } })
          return json(res, 200, panel.ok({}))
        }
        if (req.method === 'PATCH' && planId) {
          const body = await readBody(req, 16384).catch(() => ({}))
          try {
            const rec = plansStore.update(planId, body || {})
            if (!rec) return json(res, 404, { ok: false, error: { message: '套餐不存在' } })
            return json(res, 200, panel.ok({ item: planView(rec) }))
          } catch (e) {
            const status = e.code === 'plan_name_exists' ? 409 : 400
            return json(res, status, {
              ok: false,
              error: { message: String(e.message || e), code: e.code || 'plan_update_failed' },
            })
          }
        }
      }
      if (req.method === 'GET' && p === '/api/panel/users') {
        const items = panelUsers.list()
        const twoFactor = twoFactorEnabledFor(items.map((item) => item.username))
        const planDeps = { usageRepo: requestLog?.repo ?? null, accountsRepo: accountQuota?.repo ?? null, plansRepo: plansStore ?? null }
        return json(
          res,
          200,
          panel.ok({
            items: items.map((item) => {
              // 多套餐:每个套餐带该用户视角的三窗口用量(预算只计归属该套餐的花费)。
              const plans = plansStore?.listUserPlans(item.id, { includeStatus: true, includeExpired: true, ...planDeps }) || []
              return {
                ...item,
                two_factor: !!twoFactor.get(item.username),
                // 归属键:第 1 份 = 套餐 id,同一个套餐的第 n 份 = 「套餐 id#n」。
                plan_ids: plans.map((p) => p.binding || p.id),
                plan_expires: Object.fromEntries(plans.map((p) => [p.binding || p.id, p.expires_at || null])),
                plan_name: plans.length ? plans.map((p) => p.name).join('、') : null,
                plans: plans.map((p) => ({
                  id: p.binding || p.id,
                  plan_id: p.id,
                  slot: p.slot ?? 1,
                  name: p.name,
                  base_name: p.base_name || p.name,
                  expires_at: p.expires_at || null,
                  expired: !!p.expired,
                  days_left: p.days_left ?? null,
                  windows: p.windows,
                })),
                // 套餐已全部到期回收、请求被拦截;重新分配套餐或 plan_lapse_clear 解除。
                plan_lapse: !plans.length && plansStore?.isPlanLapsed?.(item.id) ? plansStore.planLapse(item.id) : null,
              }
            }),
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/users') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const planIds = Array.isArray(body.plan_ids) ? body.plan_ids : body.plan_id ? [body.plan_id] : []
        for (const id of planIds) {
          if (!plansStore?.get(parsePlanBindingKey(id)?.plan_id)) {
            return json(res, 400, { ok: false, error: { message: '套餐不存在', code: 'plan_not_found' } })
          }
        }
        try {
          const rec = panelUsers.create({
            username: body.username || body.user,
            password: body.password || body.pass,
            role: body.role || 'user',
            enabled: body.enabled !== false,
            concurrency: body.concurrency,
          })
          plansStore?.setUserPlans(rec.id, planIds, { expires: body.plan_expires })
          return json(res, 201, panel.ok({ item: publicUserView(rec) }))
        } catch (e) {
          const status = e.code === 'username_exists' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/users\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const body = await readBody(req, 8192).catch(() => ({}))
        const patchPlans = Array.isArray(body.plan_ids) ? body.plan_ids : body.plan_id !== undefined ? [body.plan_id].filter(Boolean) : null
        for (const pid of patchPlans || []) {
          if (!plansStore?.get(parsePlanBindingKey(pid)?.plan_id)) {
            return json(res, 400, { ok: false, error: { message: '套餐不存在', code: 'plan_not_found' } })
          }
        }
        try {
          const before = panelUsers.getById(id)
          const rec = panelUsers.update(id, body || {}, { actorId: req.panelUserId })
          if (patchPlans) {
            plansStore?.setUserPlans(id, patchPlans, { expires: body.plan_expires, clearLapse: body.plan_lapse_clear === true })
          } else if (body.plan_lapse_clear === true) {
            plansStore?.clearPlanLapse?.(id)
          }
          if (!rec) return json(res, 404, { ok: false, error: { message: 'user not found' } })
          // Sessions cache the role from login time, so a role or enable change must log them out.
          if (before && (before.role !== rec.role || !!before.enabled !== !!rec.enabled)) {
            revokePanelSessionsForUser(rec.username)
          } else if (body?.password) {
            revokePanelSessionsForUser(rec.username, { exceptToken: extractPanelToken(req) })
          }
          return json(res, 200, panel.ok({ item: publicUserView(rec) }))
        } catch (e) {
          const status = e.code === 'last_admin' || e.code === 'self_disable' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'update_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/users\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const existing = panelUsers.getById(id)
        try {
          const ok = panelUsers.remove(id, { actorId: req.panelUserId })
          if (!ok) return json(res, 404, { ok: false, error: { message: 'user not found' } })
          plansStore?.clearUserPlans?.(id)
          if (existing?.username) revokePanelSessionsForUser(existing.username)
          return json(res, 200, { ok: true, deleted: id })
        } catch (e) {
          const status = e.code === 'last_admin' || e.code === 'self_delete' ? 409 : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'delete_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/users\/[^/]+\/2fa$/.test(p)) {
        // Admin unlock for a user who lost both the authenticator and the
        // recovery codes. 2FA is cleared, so the next sign-in is password-only.
        const id = p.split('/')[4]
        const target = panelUsers.getById(id)
        if (!target) return json(res, 404, { ok: false, error: { message: 'user not found', code: 'not_found' } })
        const reset = disableTwoFactor(target.username)
        // Sessions predating the reset keep a second factor the account no
        // longer has; make the user sign in again.
        revokePanelSessionsForUser(target.username)
        return json(res, 200, panel.ok({ username: target.username, reset }))
      }
      if (req.method === 'GET' && p === '/api/panel/vm-pools') {
        return json(res, 200, panel.ok({ pools: vmPoolsFor(apiKeyStore.db).list() }))
      }
      if (req.method === 'POST' && p === '/api/panel/vm-pools') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        try {
          const pool = createVmPool(vmPoolsFor(apiKeyStore.db), body || {}, listVms(cfg.paths.project))
          return json(res, 201, panel.ok({ pool }))
        } catch (e) {
          return json(res, vmPoolHttpStatus(e.code), {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/vm-pools\/[^/]+$/.test(p)) {
        const id = decodeURIComponent(p.split('/').pop())
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        try {
          const pool = updateVmPool(vmPoolsFor(apiKeyStore.db), id, body || {}, listVms(cfg.paths.project))
          if (!pool) return json(res, 404, { ok: false, error: { message: '账号池不存在', code: 'vm_pool_not_found' } })
          return json(res, 200, panel.ok({ pool }))
        } catch (e) {
          return json(res, vmPoolHttpStatus(e.code), {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'update_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/vm-pools\/[^/]+$/.test(p)) {
        const id = decodeURIComponent(p.split('/').pop())
        const result = deleteVmPool(vmPoolsFor(apiKeyStore.db), id)
        if (!result.ok) {
          return json(res, vmPoolHttpStatus(result.error), {
            ok: false,
            error: {
              message: result.error === 'vm_pool_in_use' ? '仍有密钥绑定该账号池' : '账号池不存在',
              code: result.error,
              keys: result.keys,
            },
          })
        }
        return json(res, 200, { ok: true, deleted: id })
      }
      if (req.method === 'GET' && p === '/api/panel/api-keys') {
        const snap = apiKeyStore.snapshot()
        const ident = panelIdentity(req)
        const filterOwner = ident.role === 'admin' ? normalizeOwnerId(url.searchParams.get('owner_id')) : null
        const mine = (snap.keys || []).filter(
          (key) => panelOwnsKey(req, key) && (!filterOwner || normalizeOwnerId(key.owner_id) === filterOwner),
        )
        return json(res, 200, {
          ok: true,
          total: mine.length,
          active: mine.filter((k) => k.status === 'active').length,
          keys: mine,
        })
      }
      if (req.method === 'GET' && /^\/api\/panel\/api-keys\/[^/]+\/stats$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const rec = apiKeyStore.getById(id)
        if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        const stats = requestLog?.keyUsageStats?.({ apiKeyId: id, days: 30 }) || null
        // Tenants have no slots: no per-slot breakdown for them.
        const usage_stats =
          stats && panelIdentity(req).role === 'user' ? (({ vms: _vms, ...rest }) => rest)(stats) : stats
        return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }), usage_stats })
      }
      if (req.method === 'POST' && p === '/api/panel/api-keys') {
        const body = await readBody(req, API_KEY_BODY_MAX).catch(() => ({}))
        const ident = panelIdentity(req)
        if (String(body?.group_type || '').trim().toLowerCase() === 'gemini' || Object.hasOwn(body || {}, 'allowed_gemini_envs')) {
          return json(res, 410, {
            ok: false,
            error: { code: 'commercial_features_removed', message: 'Gemini keys are removed.' },
          })
        }
        if (ident.role !== 'admin' && body?.vm_pool_id != null && String(body.vm_pool_id).trim() !== '') {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_pool_forbidden', message: '只有管理员可以设置账号池' },
          })
        }
        if (ident.role !== 'admin' && isMixedOrApiCategory(body?.category)) {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_category_forbidden', message: '只有管理员可以创建 API 直连密钥' },
          })
        }
        const input = normalizePanelApiKeyInput(body, req)
        if (!input.user_id && req.apiKeyKind !== 'master') {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_owner_required', message: 'API key owner is required' },
          })
        }
        try {
          const tierCfg =
            ident.role === 'admin'
              ? normalizeMultiTierKeyConfig({ ...body, user_id: input.user_id }, { partial: false })
              : {
                permission_tier: 'platform',
                owner_id: null,
                category: 'oauth',
                allowed_endpoints: [],
              }
          const isApi = isApiCategory(tierCfg.category)
          const allowsEndpoint = isMixedOrApiCategory(tierCfg.category)
          // Tenants have no slots: their keys are always global (metered by plan).
          const tenantScope = ident.role !== 'admin'
          const scopeInput = {
            group_type: tenantScope ? 'all' : body?.group_type,
            allowed_vms: tenantScope ? [] : body?.allowed_vms,
            category: tierCfg.category,
            permission_tier: tierCfg.permission_tier,
            owner_id: tierCfg.owner_id,
          }
          if (ident.role === 'admin' && Object.prototype.hasOwnProperty.call(body || {}, 'vm_pool_id')) {
            scopeInput.vm_pool_id = body.vm_pool_id
          }
          const scope = normalizeKeyScope(scopeInput, { isApi })
          const pools = vmPoolsFor(apiKeyStore.db)
          const validEndpointId = validateKeyEndpoint(input.api_endpoint_id, allowsEndpoint)
          if (!isApi) {
            if (scope.vm_pool_id) assertVmPoolExists(pools, scope.vm_pool_id)
            else assertVmScope(keyScopeVms(req), scope)
          }
          const enforceMultiTierOwnership =
            req[INTEGRATION_DELEGATED] === true ||
            Object.hasOwn(body || {}, 'permission_tier') ||
            Object.hasOwn(body || {}, 'owner_id') ||
            tierCfg.allowed_endpoints.length > 0 ||
            Boolean(validEndpointId)
          if (ident.role === 'admin' && enforceMultiTierOwnership) {
            const policy = keyTierPolicyFromRecord({
              permission_tier: tierCfg.permission_tier,
              owner_id: tierCfg.owner_id,
              category: tierCfg.category,
              group_type: scope.group_type,
              allowed_vms: scope.allowed_vms,
              vm_pool_id: scope.vm_pool_id,
              api_endpoint_id: validEndpointId,
              allowed_endpoints: tierCfg.allowed_endpoints,
            })
            const keyOwnerScope = ownerScopeFromApiKey(
              { owner_id: policy.owner_id, user_id: input.user_id, permission_tier: policy.permission_tier },
              { ownerRole: ident.role },
            )
            assertKeyResourceOwnership({
              vms: listVms(cfg.paths.project),
              endpoints: apiEndpointStore?.listRaw?.() || [],
              policy,
              ownerScope: keyOwnerScope,
            })
          }
          const defaultConc = Number(
            ctx.routingConfig?.concurrency?.default_key_concurrency ??
            ctx.routingConfig?.concurrency?.default_max_per_account ??
            20,
          )
          const rec = apiKeyStore.create({
            name: body?.name,
            key: body?.key || body?.custom_key || undefined,
            category: tierCfg.category,
            permission_tier: tierCfg.permission_tier,
            owner_id: tierCfg.owner_id,
            api_endpoint_id: validEndpointId,
            allowed_endpoints: tierCfg.allowed_endpoints,
            user_id: input.user_id,
            group_id: input.group_id,
            group_type: scope.group_type,
            allowed_vms: scope.allowed_vms,
            vm_pool_id: scope.vm_pool_id,
            allowed_models: body?.allowed_models,
            plan_ids: validKeyPlanIds(body?.plan_ids, input.user_id),
            max_concurrency: body?.max_concurrency ?? defaultConc,
            default_concurrency: defaultConc,
            quota_requests: input.quota_requests,
            quota: input.quota,
            rate_limit_5h: body?.rate_limit_5h,
            rate_limit_1d: body?.rate_limit_1d,
            rate_limit_7d: body?.rate_limit_7d,
            rpm: body?.rpm ?? body?.rate_limit_rpm,
            expires_at:
              body?.expires_at ||
              (body?.expires_in_days
                ? new Date(Date.now() + Number(body.expires_in_days) * 86400_000).toISOString()
                : null),
          })
          return json(res, 201, {
            ok: true,
            item: publicKeyView(rec, { reveal: true }),
            note: 'plaintext stays recoverable via POST /api/panel/api-keys/:id/reveal',
          })
        } catch (e) {
          const status = Number.isInteger(e.status) ? e.status : vmPoolHttpStatus(e.code)
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/api-keys\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const body = await readBody(req, API_KEY_BODY_MAX).catch(() => ({}))
        const ident = panelIdentity(req)
        const currentRec = apiKeyStore.getById(id)
        if (
          String(body?.group_type || '').trim().toLowerCase() === 'gemini' ||
          currentRec?.group_type === 'gemini' ||
          Object.hasOwn(body || {}, 'allowed_gemini_envs')
        ) {
          return json(res, 410, {
            ok: false,
            error: { code: 'commercial_features_removed', message: 'Gemini keys are removed.' },
          })
        }
        if (ident.role !== 'admin' && body?.vm_pool_id != null && String(body.vm_pool_id).trim() !== '') {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_pool_forbidden', message: '只有管理员可以设置账号池' },
          })
        }
        if (ident.role !== 'admin' && isMixedOrApiCategory(body?.category)) {
          return json(res, 403, {
            ok: false,
            error: { code: 'key_category_forbidden', message: '只有管理员可以创建 API 直连密钥' },
          })
        }
        try {
          const input = normalizePanelApiKeyInput(body || {}, req)
          const tierCfg =
            ident.role === 'admin'
              ? normalizeMultiTierKeyConfig(
                { ...body, user_id: currentRec?.user_id },
                { partial: true, current: currentRec },
              )
              : null
          const effectiveCategory = tierCfg ? tierCfg.category : (body?.category ?? currentRec?.category)
          const isApi = isApiCategory(effectiveCategory)
          const allowsEndpoint = isMixedOrApiCategory(effectiveCategory)
          if (Object.hasOwn(input, 'api_endpoint_id')) {
            input.api_endpoint_id = validateKeyEndpoint(
              input.api_endpoint_id,
              allowsEndpoint,
              currentRec?.api_endpoint_id,
            )
          }
          const tenantScope = ident.role !== 'admin'
          const scopeInput = {
            group_type: tenantScope ? 'all' : body?.group_type,
            allowed_vms: tenantScope ? [] : body?.allowed_vms,
            category: effectiveCategory || 'oauth',
            ...(tierCfg ? { permission_tier: tierCfg.permission_tier, owner_id: tierCfg.owner_id } : {}),
          }
          if (ident.role === 'admin' && Object.prototype.hasOwnProperty.call(body || {}, 'vm_pool_id')) {
            scopeInput.vm_pool_id = body.vm_pool_id
          }
          const scope = normalizeKeyScope(scopeInput, { partial: true, current: currentRec, isApi })
          if (scope) {
            if (ident.role !== 'admin' && currentRec?.vm_pool_id) {
              scope.vm_pool_id = currentRec.vm_pool_id
            }
            const pools = vmPoolsFor(apiKeyStore.db)
            if (!isApi) {
              if (scope.vm_pool_id) assertVmPoolExists(pools, scope.vm_pool_id)
              else assertVmScope(keyScopeVms(req), scope)
            }
            input.group_type = scope.group_type
            input.allowed_vms = scope.allowed_vms
            input.vm_pool_id = scope.vm_pool_id
          }
          if (tierCfg) {
            input.permission_tier = tierCfg.permission_tier
            input.owner_id = tierCfg.owner_id
            input.category = tierCfg.category
            input.allowed_endpoints = tierCfg.allowed_endpoints
            const enforceMultiTierOwnership =
              req[INTEGRATION_DELEGATED] === true ||
              Object.hasOwn(body || {}, 'permission_tier') ||
              Object.hasOwn(body || {}, 'owner_id') ||
              Object.hasOwn(body || {}, 'allowed_endpoints') ||
              Object.hasOwn(body || {}, 'api_endpoint_id') ||
              Boolean(currentRec?.owner_id) ||
              (currentRec?.permission_tier && currentRec.permission_tier !== 'platform')
            if (enforceMultiTierOwnership) {
              const policy = keyTierPolicyFromRecord({
                ...currentRec,
                ...input,
                group_type: input.group_type ?? currentRec?.group_type,
                allowed_vms: input.allowed_vms ?? currentRec?.allowed_vms,
                vm_pool_id: Object.hasOwn(input, 'vm_pool_id') ? input.vm_pool_id : currentRec?.vm_pool_id,
                api_endpoint_id: Object.hasOwn(input, 'api_endpoint_id')
                  ? input.api_endpoint_id
                  : currentRec?.api_endpoint_id,
              })
              const keyOwnerScope = ownerScopeFromApiKey(
                { owner_id: policy.owner_id, user_id: currentRec?.user_id, permission_tier: policy.permission_tier },
                { ownerRole: ident.role },
              )
              assertKeyResourceOwnership({
                vms: listVms(cfg.paths.project),
                endpoints: apiEndpointStore?.listRaw?.() || [],
                policy,
                ownerScope: keyOwnerScope,
              })
            }
          }
          if (Object.hasOwn(body || {}, 'plan_ids')) {
            input.plan_ids = validKeyPlanIds(body.plan_ids, currentRec?.user_id, parseKeyPlanIds(currentRec?.plan_ids))
          }
          const rec = apiKeyStore.update(id, input)
          if (!rec) {
            return json(res, 404, { ok: false, error: { message: 'api key not found' } })
          }
          return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }) })
        } catch (e) {
          const status = Number.isInteger(e.status) ? e.status : vmPoolHttpStatus(e.code)
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code },
          })
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/reveal$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const out = apiKeyStore.reveal(id)
        if (!out) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        if (!out.ok) {
          return json(res, 409, {
            ok: false,
            error: { message: '该密钥只留了哈希，无法还原明文；请换新', code: out.code },
          })
        }
        return json(res, 200, { ok: true, id: out.id, name: out.name, key: out.key })
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/rotate$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        try {
          const rec = apiKeyStore.rotate(id)
          if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
          return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: true }) })
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'rotate_failed' },
          })
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-keys\/[^/]+\/reset-quota$/.test(p)) {
        const id = p.split('/')[4]
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const rec = apiKeyStore.update(id, { reset_quota: true })
        if (!rec) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        return json(res, 200, { ok: true, item: publicKeyView(rec, { reveal: false }) })
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/api-keys\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (denyIfUserMissesKey(req, res, { apiKeyStore, json, keyId: id })) return true
        const ok = apiKeyStore.remove(id)
        if (!ok) return json(res, 404, { ok: false, error: { message: 'api key not found' } })
        return json(res, 200, { ok: true, deleted: id })
      }

      if (req.method === 'GET' && p === '/api/panel/api-endpoints') {
        const filterOwner = normalizeOwnerId(url.searchParams.get('owner_user_id'))
        const allItems = apiEndpointStore.list({ reveal: false })
        const items = filterOwner ? allItems.filter((ep) => endpointOwnerId(ep) === filterOwner) : allItems
        return json(res, 200, {
          ok: true,
          items,
          presets: API_ENDPOINT_PRESETS,
        })
      }
      if (req.method === 'POST' && p === '/api/panel/api-endpoints/fetch-models') {
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const saved = savedEndpointKey(apiEndpointStore, body?.key_id)
          const proxyUrl = Object.prototype.hasOwnProperty.call(body || {}, 'proxy_id')
            ? resolveConsoleProxyUrl(proxyPool, body.proxy_id)
            : saved?.proxy_url || body?.proxy_url
          const result = await fetchUpstreamModels({
            cfg,
            kind: body?.kind,
            protocol: body?.protocol || saved?.protocol,
            base_url: body?.base_url || saved?.base_url,
            api_key: body?.api_key || saved?.api_key,
            proxy_url: proxyUrl,
            headers: body?.headers ?? saved?.headers,
            auth_scheme: body?.auth_scheme || body?.authScheme || saved?.auth_scheme,
            forward: ctx.forwardApi,
          })
          return json(res, 200, { ok: true, ...result })
        } catch (e) {
          return json(res, e.status && e.status < 600 ? e.status : 400, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'fetch_models_failed' },
          })
        }
      }
      if (req.method === 'POST' && p === '/api/panel/api-endpoints') {
        const body = await readBody(req, 1 << 20).catch(() => ({}))
        try {
          const proxyUrl = body?.proxy_id ? resolveConsoleProxyUrl(proxyPool, body.proxy_id) : ''
          if (Array.isArray(body?.api_key_entries)) {
            for (const entry of body.api_key_entries) {
              if (!entry.proxy_url) entry.proxy_url = proxyUrl
              if (body?.proxy_id != null) entry.proxy_id = String(body.proxy_id || '').trim()
            }
          }
          const rec = apiEndpointStore.create(body || {})
          apiScheduler.reload(apiEndpointStore.listRaw())
          return json(res, 201, {
            ok: true,
            item: publicEndpointView(rec, { reveal: req[INTEGRATION_DELEGATED] !== true }),
          })
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'create_failed' },
          })
        }
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/api-endpoints\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const body = await readBody(req, 1 << 20).catch(() => ({}))
        try {
          const proxyUrl = body?.proxy_id ? resolveConsoleProxyUrl(proxyPool, body.proxy_id) : ''
          const rec = apiEndpointStore.update(id, body || {})
          if (!rec) return json(res, 404, { ok: false, error: { message: 'endpoint not found' } })
          if (Array.isArray(body?.fetched_models)) apiEndpointStore.mergeFetchedModels(id, body.fetched_models)
          const keyId = String(body?.key_id || '').trim()
          const apiKey = String(body?.api_key || '').trim()
          if (keyId) {
            apiEndpointStore.updateKey(keyId, {
              ...(apiKey ? { api_key: apiKey } : {}),
              ...(body?.proxy_id != null ? { proxy_url: proxyUrl, proxy_id: String(body.proxy_id || '').trim() } : {}),
            })
          } else if (apiKey) {
            apiEndpointStore.addKey(id, {
              api_key: apiKey,
              proxy_url: proxyUrl,
              proxy_id: String(body?.proxy_id || '').trim(),
            })
          }
          apiScheduler.reload(apiEndpointStore.listRaw())
          const saved = apiEndpointStore.getRaw(id) || rec
          return json(res, 200, { ok: true, item: publicEndpointView(saved) })
        } catch (e) {
          return json(res, 400, { ok: false, error: { message: String(e.message || e), code: e.code } })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/api-endpoints\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const ok = apiEndpointStore.remove(id)
        if (!ok) return json(res, 404, { ok: false, error: { message: 'endpoint not found' } })
        apiScheduler.reload(apiEndpointStore.listRaw())
        return json(res, 200, { ok: true, deleted: id })
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-endpoints\/[^/]+\/fetch-models$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 8192).catch(() => ({}))
        const ep = apiEndpointStore.getRaw(id)
        if (!ep) return json(res, 404, { ok: false, error: { message: 'endpoint not found' } })
        const key = (ep.api_key_entries || []).find((k) => !k.disabled && (body?.key_id ? k.id === body.key_id : true))
        if (!key)
          return json(res, 400, { ok: false, error: { message: '需要上游 key 才能获取模型', code: 'key_required' } })
        try {
          const result = await fetchUpstreamModels({
            cfg,
            kind: ep.kind,
            protocol: ep.protocol,
            base_url: ep.base_url,
            api_key: key.api_key,
            proxy_url: key.proxy_url,
            headers: ep.headers,
            forward: ctx.forwardApi,
          })
          const apply = body?.apply !== false
          if (apply) {
            const current = apiEndpointStore.getRaw(id)
            if (!current) return json(res, 404, { ok: false, error: { message: 'endpoint not found' } })
            const currentKey = current.api_key_entries.find((item) => item.id === key.id && !item.disabled)
            if (
              current.base_url !== ep.base_url ||
              current.kind !== ep.kind ||
              current.protocol !== ep.protocol ||
              JSON.stringify(current.headers) !== JSON.stringify(ep.headers) ||
              currentKey?.api_key !== key.api_key ||
              currentKey.proxy_url !== key.proxy_url
            ) {
              return json(res, 409, {
                ok: false,
                error: { message: '渠道配置已变更，请重新获取模型', code: 'endpoint_changed' },
              })
            }
          }
          const rec = apply ? apiEndpointStore.mergeFetchedModels(id, result.models) : ep
          if (apply) apiScheduler.reload(apiEndpointStore.listRaw())
          return json(res, 200, {
            ok: true,
            fetched: result.models.length,
            item: publicEndpointView(rec),
            models: result.models,
          })
        } catch (e) {
          return json(res, e.status && e.status < 600 ? e.status : 400, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'fetch_models_failed' },
          })
        }
      }
      if (req.method === 'POST' && /^\/api\/panel\/api-endpoints\/[^/]+\/keys$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const key = apiEndpointStore.addKey(id, body || {})
          apiScheduler.reload(apiEndpointStore.listRaw())
          const view = publicEndpointView(apiEndpointStore.getRaw(id), {
            reveal: req[INTEGRATION_DELEGATED] !== true,
          })
          return json(res, 201, { ok: true, item: view?.api_key_entries?.find((k) => k.id === key.id) || key })
        } catch (e) {
          const status = e.code === 'endpoint_not_found' ? 404 : 400
          return json(res, status, { ok: false, error: { message: String(e.message || e), code: e.code } })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/api-endpoints\/[^/]+\/keys\/[^/]+$/.test(p)) {
        const kid = p.split('/').pop()
        const ok = apiEndpointStore.removeKey(kid)
        if (!ok) return json(res, 404, { ok: false, error: { message: 'key not found' } })
        apiScheduler.reload(apiEndpointStore.listRaw())
        return json(res, 200, { ok: true, deleted: kid })
      }
      if (req.method === 'PATCH' && /^\/api\/panel\/api-endpoints\/[^/]+\/keys\/[^/]+$/.test(p)) {
        const kid = p.split('/').pop()
        const body = await readBody(req, 8192).catch(() => ({}))
        const rec = apiEndpointStore.updateKey(kid, body || {})
        if (!rec) return json(res, 404, { ok: false, error: { message: 'key not found' } })
        apiScheduler.reload(apiEndpointStore.listRaw())
        const ep = apiEndpointStore.getRaw(rec.endpoint_id)
        const item = publicEndpointView(ep)?.api_key_entries?.find((k) => k.id === kid)
        return json(res, 200, { ok: true, item })
      }
      if (req.method === 'POST' && /^\/api\/panel\/(?:api|anthropic)\/messages$/.test(p)) {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        try {
          const result = await runAnthropicConsole({
            cfg,
            scheduler: apiScheduler,
            proxyPool,
            store: apiEndpointStore,
            input: body || {},
            forward: ctx.forwardApi,
          })
          return json(res, 200, { ok: true, data: result })
        } catch (e) {
          const status = e.status && e.status < 600 ? e.status : 400
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'anthropic_console_failed' },
          })
        }
      }

      // ---- Request logs (normal summary + debug full; DB-backed filters/pagination) ----
      if (req.method === 'GET' && p === '/api/panel/request-logs') {
        const u = new URL(req.url, 'http://x')
        const mode = (u.searchParams.get('mode') || 'normal').toLowerCase()
        const limit = Number(u.searchParams.get('limit') || 50)
        if (mode === 'debug') {
          return json(res, 200, {
            ok: true,
            mode: 'debug',
            config: requestLog.snapshot(),
            items: (() => {
              const tenant = panelIdentity(req).role === 'user'
              const rows = requestLog.listDebug({
                limit,
                error_class: u.searchParams.get('error_class') || null,
                exclude_error_class: u.searchParams.get('exclude_error_class') || null,
                include_muted: u.searchParams.get('include_muted') === '1',
                owner_user_id: tenant ? req.panelUserId : u.searchParams.get('user_id') || null,
              })
              return tenant ? rows.map(redactTenantLogRecord) : rows
            })(),
          })
        }
        const filters = {
          limit,
          offset: Number(u.searchParams.get('offset') || 0),
          api_key_id: u.searchParams.get('api_key_id') || null,
          vm_id: u.searchParams.get('vm_id') || null,
          account_id: u.searchParams.get('account_id') || null,
          model: u.searchParams.get('model') || null,
          protocol: u.searchParams.get('protocol') || null,
          status: u.searchParams.get('status') || null,
          error_class: u.searchParams.get('error_class') || null,
          exclude_error_class: u.searchParams.get('exclude_error_class') || null,
          include_muted: u.searchParams.get('include_muted') === '1',
          since: u.searchParams.get('since') || null,
          until: u.searchParams.get('until') || null,
          q: u.searchParams.get('q') || null,
          owner_user_id: panelIdentity(req).role === 'user' ? req.panelUserId : u.searchParams.get('user_id') || null,
        }
        if (panelIdentity(req).role === 'user') {
          filters.vm_id = null
          filters.account_id = null
        }
        const { items: rawItems, total } = requestLog.queryNormal(filters)
        const items = panelIdentity(req).role === 'user' ? rawItems.map(redactTenantLogRecord) : rawItems
        return json(res, 200, {
          ok: true,
          mode: 'normal',
          config: requestLog.snapshot(),
          items,
          total,
          limit: filters.limit,
          offset: filters.offset,
        })
      }
      if (req.method === 'GET' && p === '/api/panel/request-logs/export') {
        const u = new URL(req.url, 'http://x')
        const format = (u.searchParams.get('format') || 'jsonl').toLowerCase() === 'csv' ? 'csv' : 'jsonl'
        // Same filter parsing as the scrolling list, so "export current view" matches the page.
        // Older `/request-logs` keys stay accepted as fallbacks.
        const legacy = (k) => u.searchParams.get(k) || null
        const listed = usageLogFilters(req, u)
        const legacyStatus = legacy('status')
        const filters = {
          ...listed,
          limit: legacy('limit') || 2000,
          key_id: listed.key_id || legacy('api_key_id'),
          start_time: listed.start_time || legacy('since'),
          end_time: listed.end_time || legacy('until'),
          status_code: listed.status_code || (/^\d+$/.test(legacyStatus || '') ? legacyStatus : null),
          errors_only: legacyStatus === 'error',
        }
        const exported =
          (await readUsage('view', 'exportRows', [filters])) ||
          new UsageLogsView(getDb(), { mutedErrorClasses: requestLog?.mutedErrorClasses }).exportRows(filters)
        const { total, capped } = exported
        const items = panelIdentity(req).role === 'user' ? exported.items.map(redactTenantLogRecord) : exported.items
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')
        const omit = panelIdentity(req).role === 'user' ? ['vm_id'] : undefined
        const body = format === 'csv' ? logsToCsv(items, { omit }) : logsToJsonl(items, { omit })
        const filename = `kin-gateway-logs-${stamp}.${format}`
        res.writeHead(
          200,
          corsHeadersForRequest(req, {
            'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson; charset=utf-8',
            'content-disposition': `attachment; filename="${filename}"`,
            'x-kin-export-count': String(items.length),
            'x-kin-export-total': String(total),
            'x-kin-export-truncated': items.length < total || capped ? '1' : '0',
            'access-control-expose-headers':
              'content-disposition, x-kin-export-count, x-kin-export-total, x-kin-export-truncated',
          }),
        )
        res.end(body)
        return
      }
      // ---- Aggregated usage stats from request_logs (charts) ----
      if (req.method === 'GET' && p === '/api/panel/request-logs/stats') {
        const u = new URL(req.url, 'http://x')
        const bucket = (u.searchParams.get('bucket') || 'day').toLowerCase() === 'hour' ? 'hour' : 'day'
        const since = u.searchParams.get('since') || new Date(Date.now() - 7 * 86400_000).toISOString()
        const until = u.searchParams.get('until') || null
        const tenant = panelIdentity(req).role === 'user'
        const owner_user_id = tenant ? req.panelUserId : u.searchParams.get('user_id') || null
        let totals
        let buckets
        let window
        if (usagePoolEnabled()) {
          try {
            const jobs = [
              usageRead({ kind: 'repo', method: 'aggregate', args: [{ since, until, bucket, owner_user_id }] }),
              usageRead({ kind: 'repo', method: 'windowStats', args: [{ since, until, owner_user_id }] }),
            ]
            if (!tenant) jobs.unshift(usageRead({ kind: 'repo', method: 'totals' }))
            const out = await Promise.all(jobs)
            if (tenant) [buckets, window] = out
            else[totals, buckets, window] = out
          } catch (err) {
            console.warn(`[sqlite-pool] repo.stats: ${err?.message || err}`)
          }
        }
        if (buckets === undefined) {
          totals = tenant ? null : requestLog.totals()
          buckets = requestLog.aggregate({ since, until, bucket, owner_user_id })
          window = requestLog.windowStats({ since, until, owner_user_id })
        }
        return json(res, 200, {
          ok: true,
          bucket,
          since,
          until,
          totals: totals ?? null,
          buckets,
          window,
          muted_error_classes: requestLog.snapshot().muted_error_classes,
          config: tenant ? null : requestLog.snapshot(),
        })
      }
      if (req.method === 'GET' && /^\/api\/panel\/request-logs\/[^/]+\/attempts$/.test(p)) {
        const requestId = p.split('/')[4]
        // The attempt chain is slot routing (which slot / account, why): operator-only.
        if (panelIdentity(req).role === 'user') {
          return json(res, 403, { ok: false, error: { code: 'forbidden', message: '无权查看调度明细' } })
        }
        return json(
          res,
          200,
          panel.ok({
            request_id: requestId,
            attempts:
              (typeof ctx.getAttemptsRepo === 'function' ? ctx.getAttemptsRepo() : ctx.attemptsRepo)?.list?.(
                requestId,
              ) || [],
          }),
        )
      }
      if (req.method === 'GET' && /^\/api\/panel\/request-logs\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const owner_user_id = panelIdentity(req).role === 'user' ? req.panelUserId : null
        const rec = requestLog.getDebug(id, { owner_user_id })
        if (!rec) return json(res, 404, { ok: false, error: { message: 'debug log not found' } })
        return json(res, 200, { ok: true, item: owner_user_id ? redactTenantLogRecord(rec) : rec })
      }

      // ---- Scrolling usage logs (keyset cursor, camelCase rows) ----
      // Lives beside /request-logs (offset + snake_case, still used by error
      // collection and export); this surface never COUNTs the table.
      const usageLogsView = () => new UsageLogsView(getDb(), { mutedErrorClasses: requestLog?.mutedErrorClasses })
      const readView = async (method, ...args) =>
        (await readUsage('view', method, args)) ?? usageLogsView()[method](...args)
      const tenantId = () => (panelIdentity(req).role === 'user' ? req.panelUserId : null)
      if (req.method === 'GET' && p === '/api/panel/usage-logs') {
        const u = new URL(req.url, 'http://x')
        const filters = usageLogFilters(req, u)
        const batch = await readView('listBatch', filters)
        // 第一页顶部加上进行中的请求(本进程内存里的,完成后变成正常的日志行)。
        if (batch && Array.isArray(batch.logs) && !filters.cursor_created_at) {
          try {
            const live = liveUsageLogRows(
              getDb(),
              requestLog.liveRows?.({ ownerUserId: filters.owner_user_id }) || [],
              filters,
            )
            if (live.length) batch.logs = [...live, ...batch.logs]
            batch.inFlight = live.length
          } catch {}
        }
        return json(res, 200, panel.ok(tenantId() ? redactTenantLogBatch(batch) : batch))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/summary') {
        const u = new URL(req.url, 'http://x')
        return json(res, 200, panel.ok(await readView('summary', usageLogFilters(req, u))))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/filter-options') {
        const options = await readView('filterOptions', { owner_user_id: tenantId() })
        return json(res, 200, panel.ok(tenantId() ? redactTenantFilterOptions(options) : options))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/session-suggestions') {
        const u = new URL(req.url, 'http://x')
        const q = u.searchParams.get('q') || ''
        const limit = u.searchParams.get('limit')
        return json(res, 200, panel.ok(await readView('sessionSuggestions', { q, limit, owner_user_id: tenantId() })))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/active-sessions') {
        const u = new URL(req.url, 'http://x')
        const minutes = u.searchParams.get('minutes')
        const limit = u.searchParams.get('limit')
        let sessions = await readView('activeSessions', { minutes, limit, owner_user_id: tenantId() })
        // 叠加本进程里进行中的请求：会话标「进行中 ×N」，还没完成过请求的会话也列出来。
        try {
          const live = requestLog.liveRows?.({ ownerUserId: tenantId() }) || []
          if (sessions) sessions = overlayLiveSessions(getDb(), sessions, live, { limit })
        } catch {}
        return json(res, 200, panel.ok(tenantId() ? redactTenantSessions(sessions) : sessions))
      }
      if (req.method === 'GET' && p === '/api/panel/usage-logs/overview') {
        const u = new URL(req.url, 'http://x')
        const tz = u.searchParams.get('tz') || 'UTC'
        const owner = tenantId()
        const bypass = u.searchParams.get('refresh') === '1'
        const data = await getCacheRuntime().dashboard.getOrLoad(
          'usage-overview',
          { tz, owner },
          () => readView('overview', { tz, owner_user_id: owner }),
          { bypass },
        )
        return json(res, 200, panel.ok(data))
      }

      // ---- Statistics page ----
      if (req.method === 'GET' && p === '/api/panel/statistics') {
        const u = new URL(req.url, 'http://x')
        const q = statsParams(req, u, 'dimension')
        if (q.error) return json(res, 400, { ok: false, error: { message: q.error } })
        const { range, dimension, tz, owner_user_id } = q
        const bypass = u.searchParams.get('refresh') === '1'
        const data = await getCacheRuntime().dashboard.getOrLoad(
          'statistics',
          { range, dimension, tz, owner_user_id },
          async () =>
            (await readUsage('stats', 'statistics', [{ range, dimension, tz, owner_user_id }])) ??
            new StatisticsRepo(getDb()).statistics({ range, dimension, tz, owner_user_id }),
          { bypass },
        )
        return json(res, 200, panel.ok(data))
      }
      if (req.method === 'GET' && p === '/api/panel/statistics/leaderboard') {
        const u = new URL(req.url, 'http://x')
        const q = statsParams(req, u, 'scope')
        if (q.error) return json(res, 400, { ok: false, error: { message: q.error } })
        const { range, dimension: scope, tz, owner_user_id } = q
        const limit = u.searchParams.get('limit')
        const bypass = u.searchParams.get('refresh') === '1'
        const data = await getCacheRuntime().dashboard.getOrLoad(
          'statistics-leaderboard',
          { range, scope, limit, tz, owner_user_id },
          async () =>
            (await readUsage('stats', 'leaderboard', [{ range, scope, limit, tz, owner_user_id }])) ??
            new StatisticsRepo(getDb()).leaderboard({ range, scope, limit, tz, owner_user_id }),
          { bypass },
        )
        return json(res, 200, panel.ok(data))
      }

      // ---- Backups (local auto/manual, download, restore) ----
      if (req.method === 'GET' && p === '/api/panel/backups') {
        return json(res, 200, {
          ok: true,
          items: backupService.list(),
          config: backupService.getSchedule(),
          next_auto_at: backupService.nextAutoAt(),
          restoring: backupService.isRestoring,
        })
      }
      if (req.method === 'POST' && p === '/api/panel/backups') {
        try {
          const rec = await backupService.createBackup({ kind: 'manual' })
          return json(res, 201, { ok: true, item: rec })
        } catch (e) {
          const status = e.code === 'backup_in_progress' ? 409 : 500
          return json(res, status, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'backup_failed' },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/backups/config') {
        return json(res, 200, {
          ok: true,
          config: backupService.getSchedule(),
          next_auto_at: backupService.nextAutoAt(),
        })
      }
      if (req.method === 'PUT' && p === '/api/panel/backups/config') {
        const body = await readBody(req, 8192).catch(() => ({}))
        try {
          const config = backupService.updateSchedule(body || {})
          return json(res, 200, { ok: true, config, next_auto_at: backupService.nextAutoAt() })
        } catch (e) {
          return json(res, 400, { ok: false, error: { message: String(e.message || e), code: e.code } })
        }
      }
      if (req.method === 'GET' && /^\/api\/panel\/backups\/[^/]+\/download$/.test(p)) {
        const id = p.split('/')[4]
        const rec = backupService.get(id)
        if (!rec || !rec.file_path || !fs.existsSync(rec.file_path)) {
          return json(res, 404, { ok: false, error: { message: 'backup file not found' } })
        }
        res.writeHead(
          200,
          corsHeadersForRequest(req, {
            'content-type': 'application/gzip',
            'content-length': fs.statSync(rec.file_path).size,
            'content-disposition': `attachment; filename="${rec.file_name}"`,
            'x-kin-backup-sha256': rec.sha256 || '',
            'access-control-expose-headers': 'content-disposition, x-kin-backup-sha256',
          }),
        )
        fs.createReadStream(rec.file_path).pipe(res)
        return
      }
      if (req.method === 'POST' && /^\/api\/panel\/backups\/[^/]+\/restore$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 4096).catch(() => ({}))
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: { message: 'restore requires {"confirm": true}', code: 'confirm_required' },
          })
        }
        try {
          const out = await backupService.restoreBackup(id)
          return json(res, 200, { ok: true, ...out })
        } catch (e) {
          const map = {
            backup_not_found: 404,
            backup_file_missing: 404,
            restore_in_progress: 409,
            backup_corrupt: 422,
            backup_not_ok: 422,
          }
          return json(res, map[e.code] || 500, {
            ok: false,
            error: { message: String(e.message || e), code: e.code || 'restore_failed' },
          })
        }
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/backups\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        if (!backupService.remove(id)) return json(res, 404, { ok: false, error: { message: 'backup not found' } })
        return json(res, 200, { ok: true, deleted: id })
      }

      // GET /api/panel/dashboard
      if (req.method === 'GET' && p === '/api/panel/dashboard') {
        return json(
          res,
          200,
          await panel.buildDashboard({
            cfg,
            accountQuota,
            stickyRouter,
            routingConfig: ctx.routingConfig,
            stats,
            requestLog,
            poolScheduler: ctx.poolScheduler,
            proxyPool,
            clusterNodes: clusterNodesOf(ctx),
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/vms') {
        const ident = panelIdentity(req)
        const filterOwner = ident.role === 'admin' ? normalizeOwnerId(url.searchParams.get('owner_user_id')) : null
        const built = await panel.buildVmList({
          cfg,
          accountQuota,
          routingConfig: ctx.routingConfig,
          poolScheduler: ctx.poolScheduler,
          proxyPool,
          requestLog,
          role: ident.role,
          ownerUserId: ident.role === 'user' ? req.panelUserId : null,
          clusterNodes: clusterNodesOf(ctx),
        })
        if (filterOwner && built?.data) {
          if (Array.isArray(built.data.items)) {
            built.data.items = built.data.items.filter((v) => vmOwnerId(v) === filterOwner)
          }
          if (Array.isArray(built.data.vms)) {
            built.data.vms = built.data.vms.filter((v) => vmOwnerId(v) === filterOwner)
          }
        }
        return json(res, 200, built)
      }
      // GET /api/panel/pool/stream — live seat / queue snapshots (SSE over fetch).
      if (req.method === 'GET' && p === '/api/panel/pool/stream') {
        const ident = panelIdentity(req)
        const ownerUserId = ident.role === 'user' ? req.panelUserId : null
        return servePoolSeatStream({
          req,
          res,
          getScheduler: () => ctx.poolScheduler,
          proxyPool,
          writeSSEHeaders: ctx.writeSSEHeaders,
          visibleVmIds:
            ident.role === 'user'
              ? () =>
                new Set(
                  filterVmsForPanel(listVms(cfg.paths.project, ctx.routingConfig), {
                    role: ident.role,
                    userId: ownerUserId,
                  }).map((vm) => vm.id),
                )
              : null,
        })
      }
      // GET /api/panel/vms/fleet-status — must be before /vms/:id
      if (req.method === 'GET' && p === '/api/panel/vms/fleet-status') {
        return json(res, 200, panel.ok({ items: fleetStatus(cfg.paths.project) }))
      }
      // GET /api/panel/vms/create-options — same ACL as POST /vms/create; tenants cannot read cluster/local
      if (req.method === 'GET' && p === '/api/panel/vms/create-options') {
        const probe = typeof ctx.probeLocalKvm === 'function' ? ctx.probeLocalKvm : probeLocalKvm
        const kvm = await probe({ routing: ctx.routingConfig })
        return json(
          res,
          200,
          panel.ok({
            vm: normalizeVmConfig(ctx.routingConfig?.vm),
            kvm,
          }),
        )
      }
      // POST /api/panel/vms/fleet-update
      if (req.method === 'POST' && p === '/api/panel/vms/reconcile-fingerprints') {
        return json(res, 200, panel.ok(reconcileOfficialFingerprints(cfg.paths.project)))
      }
      // GET /api/panel/claude-cli — 槽位内 Claude Code CLI 版本（在用 / 内置 / npm 最新 / 安装任务）。
      // ?latest=0 只看本地与任务进度（前端轮询用，不打 registry）。
      if (req.method === 'GET' && p === '/api/panel/claude-cli') {
        const withLatest = url.searchParams.get('latest') !== '0'
        return json(res, 200, panel.ok(await claudeCliStatus(cfg.paths.project, { withLatest })))
      }
      // POST /api/panel/claude-cli/update {version?: 'latest'|'x.y.z', action?: 'reset'}
      // 后台 npm 安装到 data/cli/claude-code，校验后切换并重新暂存 slot-guest-bin；
      // action=reset 恢复镜像内置版本。正在跑的 CLI 进程不受影响，新请求用新版本。
      if (req.method === 'POST' && p === '/api/panel/claude-cli/update') {
        const body = await readBody(req, 4 * 1024).catch(() => ({}))
        const restage = () => refreshSlotGuestBinDir(cfg.paths.project)
        try {
          const started =
            body.action === 'reset'
              ? await resetClaudeCli(cfg.paths.project, { onInstalled: restage })
              : startClaudeCliUpdate(cfg.paths.project, { version: body.version || 'latest', onInstalled: restage })
          if (!started) {
            return json(res, 409, { ok: false, error: { code: 'cli_update_running', message: '已有一个 CLI 更新任务在进行' } })
          }
        } catch (err) {
          return json(res, 400, { ok: false, error: { code: 'invalid_version', message: String(err?.message || err) } })
        }
        return json(res, 202, panel.ok(await claudeCliStatus(cfg.paths.project, { withLatest: false })))
      }
      // GET /api/panel/agent-cli/:agent (codex | agy) — the Codex / Antigravity CLI in the slots.
      // POST /api/panel/agent-cli/:agent/update {version?, action?: 'reset'} — same flow as claude-cli.
      {
        const m = p.match(/^\/api\/panel\/agent-cli\/(codex|agy)(\/update)?$/)
        if (m && req.method === 'GET' && !m[2]) {
          const withLatest = url.searchParams.get('latest') !== '0'
          return json(res, 200, panel.ok(await agentCliStatus(cfg.paths.project, m[1], { withLatest })))
        }
        if (m && req.method === 'POST' && m[2]) {
          const body = await readBody(req, 4 * 1024).catch(() => ({}))
          const restage = () => refreshSlotGuestBinDir(cfg.paths.project)
          try {
            const started =
              body.action === 'reset'
                ? await resetAgentCli(cfg.paths.project, m[1], { onInstalled: restage })
                : startAgentCliUpdate(cfg.paths.project, m[1], { version: body.version || 'latest', onInstalled: restage })
            if (!started) {
              return json(res, 409, { ok: false, error: { code: 'cli_update_running', message: '已有一个 CLI 更新任务在进行' } })
            }
          } catch (err) {
            return json(res, 400, { ok: false, error: { code: 'invalid_version', message: String(err?.message || err) } })
          }
          return json(res, 202, panel.ok(await agentCliStatus(cfg.paths.project, m[1], { withLatest: false })))
        }
      }
      if (req.method === 'POST' && p === '/api/panel/vms/fleet-update') {
        const body = await readBody(req, 32 * 1024).catch(() => ({}))
        const report = await runFleetUpdate(cfg.paths.project, {
          action: body.action || 'roll',
          ids: Array.isArray(body.ids) ? body.ids : null,
          concurrency: body.concurrency,
          routing: ctx.routingConfig,
          telemetryLifecycle: { watchdog: ctx.kernelWatchdog, poolScheduler: ctx.poolScheduler },
        })
        return json(res, 200, panel.ok(report))
      }
      if (req.method === 'POST' && p === '/api/panel/vms/slot-policy') {
        const body = await readBody(req, 32 * 1024).catch(() => ({}))
        const parsed = parseSlotEnginePolicyPatch(body)
        if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
        const targets = parseSlotPolicyTargets(body)
        if (!targets.ok) return json(res, 400, { ok: false, error: { message: targets.error } })
        const ids = targets.all ? listVms(cfg.paths.project).map((vm) => vm.id) : targets.ids
        const results = []
        for (const id of ids) results.push(await applySlotPolicyWithRuntime(id, parsed.patch))
        const failed = results.filter((item) => !item.ok)
        const report = {
          updated: results.length - failed.length,
          missing: failed.filter((item) => item.code === 'vm_not_found').map((item) => item.id),
          failed: failed.map(({ id, code, error }) => ({ id, code, error })),
          items: results
            .filter((item) => item.ok)
            .map((item) => ({
              ...summarizeVm(item.vm, cfg.paths.project, ctx.routingConfig),
              ...(item.reclaim_pending && { reclaim_pending: true }),
            })),
        }
        return json(res, 200, panel.ok(report))
      }
      // POST /api/panel/vms/pool-policy — batch slot policy
      // ({ ids: [...] } or { all: true }, plus any of weight / schedule_level /
      //  max_concurrency / max_rpm / max_sessions). Same pins and inherit
      //  semantics as the single-slot PATCH, but it only writes the records:
      //  the PATCH rebuilds a full slot detail (~4s each on a busy host), so
      //  fanning that out over 100+ slots starves the control plane.
      if (req.method === 'POST' && p === '/api/panel/vms/pool-policy') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const targets = parseSlotPolicyTargets(body)
        if (!targets.ok) return json(res, 400, { ok: false, error: { message: targets.error } })
        const has = (key) => Object.prototype.hasOwnProperty.call(body, key)
        const hasWeight = has('weight')
        const hasLevel = has('schedule_level')
        const hasConc = has('max_concurrency')
        const hasRpm = has('max_rpm')
        const hasSessions = has('max_sessions')
        if (!hasWeight && !hasLevel && !hasConc && !hasRpm && !hasSessions) {
          return json(res, 400, {
            ok: false,
            error: { message: 'weight, schedule_level, max_concurrency, max_rpm or max_sessions required' },
          })
        }
        // null (or '') unpins a slot: weight goes back to the default 1,
        // schedule_level to auto, and the runtime caps to their tier / global
        // default — exactly what the single-slot PATCH does.
        const readIntOrNull = (value, min, max, label) => {
          if (value === null || value === '') return { ok: true, value: null }
          if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
            return { ok: false, error: `${label} must be an integer from ${min} to ${max}, or null` }
          }
          return { ok: true, value }
        }
        let nextWeight = null
        if (hasWeight) {
          const parsed = readIntOrNull(body.weight, 1, 100, 'weight')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_weight', message: parsed.error } })
          }
          nextWeight = parsed.value === null ? 1 : parsed.value
        }
        let nextLevel = null
        if (hasLevel) {
          const parsed = parseScheduleLevelInput(body.schedule_level)
          if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
          nextLevel = parsed.value
        }
        let nextConc = null
        if (hasConc) {
          const parsed = readIntOrNull(body.max_concurrency, 1, 256, 'max_concurrency')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_concurrency', message: parsed.error } })
          }
          nextConc = parsed.value
        }
        let nextRpm = null
        if (hasRpm) {
          const parsed = readIntOrNull(body.max_rpm, 0, 1_000_000, 'max_rpm')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_rpm', message: parsed.error } })
          }
          nextRpm = parsed.value
        }
        let nextSessions = null
        if (hasSessions) {
          const parsed = readIntOrNull(body.max_sessions, 0, 256, 'max_sessions')
          if (!parsed.ok) {
            return json(res, 400, { ok: false, error: { code: 'invalid_sessions', message: parsed.error } })
          }
          nextSessions = parsed.value
        }
        const ids = targets.all ? listVms(cfg.paths.project).map((vm) => vm.id) : targets.ids
        const missing = []
        const failed = []
        const items = []
        for (const id of ids) {
          try {
            let record = null
            if (hasWeight || hasLevel) {
              record = patchVmRecord(cfg.paths.project, id, (current) => {
                const policy = { ...(current.policy || {}) }
                if (hasWeight) policy.weight = nextWeight
                if (hasLevel) {
                  if (nextLevel == null) delete policy.priority
                  else policy.priority = nextLevel
                }
                return { policy }
              })
            } else {
              record = getVm(cfg.paths.project, id)
            }
            if (!record) {
              missing.push(id)
              continue
            }
            if (hasConc && nextConc !== null) applyVmConcurrency(id, nextConc, { override: true })
            if (hasRpm && nextRpm !== null) applyVmRpm(id, nextRpm, { override: true })
            if (hasSessions && nextSessions !== null) ctx.applyVmMaxSessions(id, nextSessions, { override: true })
            const inherit = {}
            if (hasConc && nextConc === null) inherit.concurrency = true
            if (hasRpm && nextRpm === null) inherit.rpm = true
            if (hasSessions && nextSessions === null) inherit.maxSessions = true
            if (Object.keys(inherit).length) inheritVmScheduling(id, inherit)
            const fresh = getVm(cfg.paths.project, id) || record
            const policy = fresh.policy || {}
            items.push({
              id,
              weight: Number(policy.weight ?? 1),
              schedule_level: manualScheduleLevelOf(fresh) ?? 'auto',
              max_concurrency: policy.maxConcurrency ?? null,
              concurrency_override: !!policy.concurrencyOverride,
              max_rpm: policy.maxRpm ?? null,
              max_sessions: policy.maxSessions ?? null,
            })
          } catch (error) {
            failed.push({ id, error: (error && error.message) || String(error) })
          }
        }
        return json(res, 200, panel.ok({ updated: items.length, missing, failed, items }))
      }
      // POST /api/panel/vms/:id/reload
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reload$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const reloaded = await reloadSlotReady(vm, cfg.paths.project, { routing: ctx.routingConfig })
        if (!reloaded.ok) {
          return json(res, 500, {
            ok: false,
            error: { message: reloaded.error || 'reload failed', code: reloaded.code },
          })
        }
        return json(res, 200, panel.ok({ id, reload: reloaded }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/credentials\/sync$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        if (isCodexVm(vm))
          return json(res, 409, {
            ok: false,
            error: { code: 'credential_kind_mismatch', message: '此同步仅用于 Claude 客户端' },
          })
        const result = await syncClaudeClientCredentials(slotExec(cfg.paths.project, vm))
        if (!result.ok) return json(res, result.status, result)
        return json(res, 200, panel.ok({ synced: true }))
      }
      // GET /api/panel/vms/:id/desktop — browser desktop companion status
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/desktop$/.test(p)) {
        const vm = getVm(cfg.paths.project, p.split('/')[4])
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        try {
          return json(res, 200, panel.ok(await slotDesktopStatus(vm)))
        } catch (e) {
          return json(res, 502, {
            ok: false,
            error: { code: 'desktop_status_failed', message: String(e?.message || e) },
          })
        }
      }
      // POST /api/panel/vms/:id/desktop {enabled} — enable / disable the browser desktop companion
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/desktop$/.test(p)) {
        const body = await readBody(req, 1024).catch(() => ({}))
        if (typeof body?.enabled !== 'boolean') {
          return json(res, 400, { ok: false, error: { code: 'bad_request', message: 'enabled (boolean) required' } })
        }
        let result
        try {
          result = await setSlotDesktopEnabled(cfg.paths.project, p.split('/')[4], body.enabled)
        } catch (e) {
          result = { ok: false, status: 502, code: 'desktop_start_failed', message: String(e?.message || e) }
        }
        if (!result.ok) {
          return json(res, result.status || 409, {
            ok: false,
            error: { code: result.code, message: String(result.message || '').slice(0, 240) },
          })
        }
        return json(res, 200, panel.ok({ enabled: result.enabled, state: result.state }))
      }
      // POST /api/panel/vms/:id/desktop-ticket — single-use ticket for the desktop RFB WebSocket
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/desktop-ticket$/.test(p)) {
        const issued = await ctx.slotDesktop.issueTicket(p.split('/')[4])
        if (!issued.ok) return json(res, issued.status, { ok: false, error: issued.error })
        return json(res, 200, panel.ok({ ticket: issued.ticket, expires_in: issued.expires_in }))
      }
      // POST /api/panel/vms/:id/shell-ticket — single-use ticket for the slot terminal WebSocket
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/shell-ticket$/.test(p)) {
        const body = await readBody(req, 1024).catch(() => ({}))
        const issued = await ctx.slotShell.issueTicket(p.split('/')[4], {
          login: body.login === true,
        })
        if (!issued.ok) return json(res, issued.status, { ok: false, error: issued.error })
        return json(
          res,
          200,
          panel.ok({
            ticket: issued.ticket,
            expires_in: issued.expires_in,
            ...(issued.cli_bin ? { cli_bin: issued.cli_bin } : {}),
          }),
        )
      }
      // POST /api/panel/vms/:id/collect-identity
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/collect-identity$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const collected = await collectSlotIdentity(cfg.paths.project, vm)
        if (!collected.ok) {
          return json(res, 502, {
            ok: false,
            error: { message: collected.error || 'collect failed', code: collected.code },
          })
        }
        return json(res, 200, panel.ok(collected))
      }
      // GET /api/panel/vms/:id
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const ident = panelIdentity(req)
        const result = await panel.buildVmDetail({
          cfg,
          accountQuota,
          id,
          routingConfig: ctx.routingConfig,
          poolScheduler: ctx.poolScheduler,
          requestLog,
          proxyPool,
          kernelHealth: panelKernelHealth,
          clusterNodes: clusterNodesOf(ctx),
          role: ident.role,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // PATCH /api/panel/vms/:id — hot concurrency / allowed models (no VM restart)
      if (req.method === 'PATCH' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const body = await readBody(req, 8192).catch(() => ({}))
        return await withVmLock(path.join(cfg.paths.project, 'vms', `${id}.json`), async () => {
          const currentVm = getVm(cfg.paths.project, id)
          if (!currentVm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const requestedId =
            body && Object.prototype.hasOwnProperty.call(body, 'id') ? String(body.id ?? '').trim() : ''
          if (requestedId && requestedId !== id) {
            const renamed = renameVmId(cfg.paths.project, id, requestedId, {
              discardContainer: discardSlotContainer,
            })
            if (!renamed.ok) {
              return json(res, renamed.status || 400, {
                ok: false,
                error: { code: renamed.code || 'vm_rename_failed', message: renamed.message || '改编号失败' },
              })
            }
            const detail = await panel.buildVmDetail({
              cfg,
              accountQuota,
              id: renamed.id,
              routingConfig: ctx.routingConfig,
              poolScheduler: ctx.poolScheduler,
              requestLog,
              proxyPool,
              kernelHealth: panelKernelHealth,
              clusterNodes: clusterNodesOf(ctx),
              role: panelIdentity(req).role,
            })
            return json(res, 200, detail)
          }
          const strictInteger = (value, min, max, label, { nullable = false } = {}) => {
            if (nullable && value === null) return null
            if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
              throw new TypeError(`${label} must be an integer`)
            }
            if (value < min || value > max) throw new RangeError(`${label} must be between ${min} and ${max}`)
            return value
          }
          const hasConcurrency =
            Object.prototype.hasOwnProperty.call(body || {}, 'max_concurrency') ||
            Object.prototype.hasOwnProperty.call(body || {}, 'maxConcurrency')
          const hasRpm =
            Object.prototype.hasOwnProperty.call(body || {}, 'max_rpm') ||
            Object.prototype.hasOwnProperty.call(body || {}, 'maxRpm')
          const next = Object.prototype.hasOwnProperty.call(body || {}, 'max_concurrency')
            ? body.max_concurrency
            : body.maxConcurrency
          const nextRpm = Object.prototype.hasOwnProperty.call(body || {}, 'max_rpm') ? body.max_rpm : body.maxRpm
          const hasMaxSessions = body && Object.prototype.hasOwnProperty.call(body, 'max_sessions')
          const hasMaxPrimarySessions = body && Object.prototype.hasOwnProperty.call(body, 'max_primary_sessions')
          const hasMaxSubagents = body && Object.prototype.hasOwnProperty.call(body, 'max_subagents_per_session')
          // Explicit null = drop the slot's pin and follow its tier / global default again.
          const inheritConc = body?.max_concurrency === null
          const inheritRpm = body?.max_rpm === null
          const hasSessionSlots = body && Object.prototype.hasOwnProperty.call(body, 'session_slots')
          const hasQuotaOverride = body && Object.prototype.hasOwnProperty.call(body, 'quota_override')
          const hasModels = body && Object.prototype.hasOwnProperty.call(body, 'allowed_models')
          const hasAuthScheme = body && (body.auth_scheme != null || body.authScheme != null)
          const hasScheduleLevel = body && Object.prototype.hasOwnProperty.call(body, 'schedule_level')
          const hasActiveHours = body && Object.prototype.hasOwnProperty.call(body, 'active_hours')
          const hasTimezone = body && Object.prototype.hasOwnProperty.call(body, 'timezone')
          const hasWeight = body && Object.prototype.hasOwnProperty.call(body, 'weight')
          const hasName = body && Object.prototype.hasOwnProperty.call(body, 'name')
          const hasMemory =
            body &&
            (Object.prototype.hasOwnProperty.call(body, 'memory') ||
              (body.machine &&
                typeof body.machine === 'object' &&
                !Array.isArray(body.machine) &&
                Object.prototype.hasOwnProperty.call(body.machine, 'memory')))
          // `timezone_follow_proxy: true` re-attaches the slot to its exit node's
          // zone, undoing an earlier hand-pinned value.
          const followProxyTz = body?.timezone_follow_proxy === true || body?.timezoneFollowProxy === true
          const hasSlotPolicy =
            body &&
            (Object.prototype.hasOwnProperty.call(body, 'inference_engine') ||
              Object.prototype.hasOwnProperty.call(body, 'persona_preset') ||
              Object.prototype.hasOwnProperty.call(body, 'dataplane') ||
              Object.prototype.hasOwnProperty.call(body, 'cli_mode'))
          if (
            !hasConcurrency &&
            !hasRpm &&
            !inheritConc &&
            !inheritRpm &&
            !hasSessionSlots &&
            !hasMaxSessions &&
            !hasMaxPrimarySessions &&
            !hasMaxSubagents &&
            !hasQuotaOverride &&
            !hasModels &&
            !hasAuthScheme &&
            !hasSlotPolicy &&
            !hasScheduleLevel &&
            !hasActiveHours &&
            !hasTimezone &&
            !hasWeight &&
            !hasName &&
            !hasMemory &&
            !followProxyTz
          ) {
            return json(res, 400, {
              ok: false,
              error: {
                message:
                  'max_concurrency, max_rpm, max_sessions, session_slots, quota_override, allowed_models, auth_scheme, inference_engine, persona_preset, dataplane, cli_mode, schedule_level, active_hours, timezone, weight, name, machine.memory or timezone_follow_proxy required',
              },
            })
          }
          let nextName = null
          if (hasName) {
            const parsedName = parseVmDisplayName(body.name)
            if (!parsedName.ok) {
              return json(res, 400, {
                ok: false,
                error: {
                  type: 'invalid_request_error',
                  code: 'invalid_name',
                  message: parsedName.error,
                  param: 'name',
                },
              })
            }
            nextName = parsedName.value
          }
          try {
            if (hasConcurrency && next !== null) strictInteger(next, 1, 256, 'max_concurrency')
            if (hasRpm && nextRpm !== null) strictInteger(nextRpm, 0, 1_000_000, 'max_rpm')
            if (hasSessionSlots && body.session_slots !== null)
              strictInteger(body.session_slots, SESSION_SLOT_MIN, SESSION_SLOT_MAX, 'session_slots')
            if (hasMaxSessions && body.max_sessions !== null) strictInteger(body.max_sessions, 0, 256, 'max_sessions')
            if (hasMaxPrimarySessions && body.max_primary_sessions !== null)
              strictInteger(body.max_primary_sessions, 1, 20, 'max_primary_sessions')
            if (hasMaxSubagents && body.max_subagents_per_session !== null)
              strictInteger(body.max_subagents_per_session, 0, 20, 'max_subagents_per_session')
            // null puts the slot back on the default weight of 1
            if (hasWeight && body.weight !== null) strictInteger(body.weight, 1, 100, 'weight')
          } catch (error) {
            return json(res, 400, {
              ok: false,
              error: { code: 'invalid_scheduling_value', message: error.message },
            })
          }
          const parsedScheduleLevel = hasScheduleLevel ? parseScheduleLevelInput(body.schedule_level) : null
          if (parsedScheduleLevel && !parsedScheduleLevel.ok) {
            return json(res, 400, { ok: false, error: { message: parsedScheduleLevel.error } })
          }
          const parsedActiveHours = hasActiveHours ? parseActiveHoursInput(body.active_hours) : null
          if (parsedActiveHours && !parsedActiveHours.ok) {
            return json(res, 400, { ok: false, error: { message: parsedActiveHours.error } })
          }
          const parsedQuotaOverride = hasQuotaOverride ? parseVmQuotaOverride(body.quota_override) : null
          if (parsedQuotaOverride && !parsedQuotaOverride.ok) {
            return json(res, 400, { ok: false, error: { message: parsedQuotaOverride.error } })
          }
          if (parsedQuotaOverride) {
            if (isCodexVm(currentVm)) {
              return json(res, 400, {
                ok: false,
                error: { code: 'gpt_quota_override_forbidden', message: 'GPT slots do not use Claude quota tiers' },
              })
            }
          }
          if (hasSessionSlots && isCodexVm(currentVm)) {
            return json(res, 400, {
              ok: false,
              error: { code: 'gpt_session_slots_forbidden', message: 'GPT slots do not use native session slots' },
            })
          }
          if (hasMaxSessions && !isCodexVm(currentVm)) {
            return json(res, 400, {
              ok: false,
              error: { code: 'claude_max_sessions_forbidden', message: 'Claude 槽不使用 OpenAI 会话容量上限' },
            })
          }
          if ((hasMaxPrimarySessions || hasMaxSubagents) && isCodexVm(currentVm)) {
            return json(res, 400, {
              ok: false,
              error: { code: 'gpt_family_limits_forbidden', message: 'GPT slots do not use Claude family limits' },
            })
          }
          if (hasAuthScheme && hostUnsupported(res, currentVm, 'auth_scheme')) return
          if (
            hasSlotPolicy &&
            Object.prototype.hasOwnProperty.call(body, 'inference_engine') &&
            (isCodexVm(currentVm) || hostUnsupported(res, currentVm, 'engine_switch'))
          ) {
            if (isCodexVm(currentVm)) {
              return json(res, 400, {
                ok: false,
                error: { code: 'gpt_engine_forbidden', message: 'GPT slots do not use go or rust inference engines' },
              })
            }
            return
          }
          if (hasModels) {
            const parsed = parseAllowedModelsPatch(body.allowed_models, {
              vm: currentVm,
              agentModels: slotAgent(currentVm)
                ? agentModels(cfg.paths.project, currentVm).map((m) => m.id)
                : undefined,
            })
            if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
          }
          if (hasSlotPolicy) {
            const parsed = parseSlotEnginePolicyPatch(body)
            if (!parsed.ok) return json(res, 400, { ok: false, error: { message: parsed.error } })
          }
          let timezoneSync = null
          if (hasTimezone) {
            // Any IANA zone is allowed — the US presets are UI defaults, not a
            // whitelist. Reject only what Intl (and therefore the container TZ)
            // cannot resolve, so a typo never reaches `docker run -e TZ=`.
            const zone = validTimezone(body.timezone)
            if (!zone) {
              return json(res, 400, {
                ok: false,
                error: {
                  type: 'invalid_request_error',
                  code: 'invalid_timezone',
                  message: '时区必须是有效的 IANA 名称，如 Asia/Tokyo',
                  param: 'timezone',
                },
              })
            }
            timezoneSync = { timezone: zone, source: 'manual' }
          } else if (followProxyTz) {
            const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id, {
              force: true,
              persist: false,
            })
            if (!synced.ok) {
              return json(res, 400, {
                ok: false,
                error: {
                  type: 'invalid_request_error',
                  code: synced.reason || 'proxy_timezone_unknown',
                  message: '未能从代理节点取到时区，请先检测代理地理位置',
                },
              })
            }
            timezoneSync = { applied: false, timezone: synced.timezone, source: 'proxy_geo' }
          }
          if (hasConcurrency && next !== null) {
            const vm = applyVmConcurrency(id, next, { override: true })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasRpm && nextRpm !== null) {
            const vm = applyVmRpm(id, nextRpm, { override: true })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if ((hasConcurrency && next === null) || (hasRpm && nextRpm === null)) {
            const vm = inheritVmScheduling(id, {
              concurrency: hasConcurrency && next === null,
              rpm: hasRpm && nextRpm === null,
            })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasSessionSlots) {
            if (body.session_slots === null) {
              inheritVmScheduling(id, { sessionSlots: true })
            } else {
              const vm = applyVmSessionSlots(id, normalizeSessionSlots(body.session_slots), { override: true })
              if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            }
          }
          if (hasMaxSessions) {
            if (body.max_sessions === null) {
              const vm = inheritVmScheduling(id, { maxSessions: true })
              if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            } else {
              const vm = ctx.applyVmMaxSessions(id, body.max_sessions, { override: true })
              if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            }
          }
          if (hasMaxPrimarySessions || hasMaxSubagents) {
            const vm = patchVmRecord(cfg.paths.project, id, (record) => ({
              policy: {
                ...record.policy,
                ...(hasMaxPrimarySessions && {
                  maxPrimarySessions: body.max_primary_sessions,
                  maxPrimarySessionsOverride: body.max_primary_sessions !== null,
                }),
                ...(hasMaxSubagents && {
                  maxSubagentsPerSession: body.max_subagents_per_session,
                  maxSubagentsPerSessionOverride: body.max_subagents_per_session !== null,
                }),
              },
            }))
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            ctx.poolScheduler?.notifyCapacity?.()
            ctx.poolScheduler?.signalChange?.()
          }
          if (parsedQuotaOverride) {
            const vm = applyVmQuotaOverride(id, parsedQuotaOverride.value)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasModels) {
            const parsed = parseAllowedModelsPatch(body.allowed_models, {
              vm: currentVm,
              agentModels: slotAgent(currentVm)
                ? agentModels(cfg.paths.project, currentVm).map((m) => m.id)
                : undefined,
            })
            const vm = persistAllowedModels(cfg.paths.project, id, parsed.value)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasAuthScheme) {
            const vm = persistSlotAuthScheme(cfg.paths.project, id, body.auth_scheme || body.authScheme)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          let slotPolicyResult = null
          if (hasSlotPolicy) {
            const parsed = parseSlotEnginePolicyPatch(body)
            slotPolicyResult = await applySlotPolicyWithRuntimeLocked(id, parsed.patch)
            if (!slotPolicyResult.ok) {
              const status =
                slotPolicyResult.code === 'vm_not_found'
                  ? 404
                  : slotPolicyResult.code === 'gpt_engine_forbidden'
                    ? 400
                    : 503
              return json(res, status, {
                ok: false,
                error: {
                  code: slotPolicyResult.code,
                  message: slotPolicyResult.error || 'inference engine switch failed',
                },
              })
            }
          }
          if (parsedScheduleLevel) {
            const vm = persistVmScheduleLevel(cfg.paths.project, id, parsedScheduleLevel.value)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (parsedActiveHours) {
            const vm = persistVmActiveHours(cfg.paths.project, id, parsedActiveHours.value)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasTimezone) {
            const vm = persistVmTimezone(cfg.paths.project, id, timezoneSync.timezone, { source: 'manual' })
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            const kernel = projectSlotKernelConfig(vm)
            timezoneSync.applied = true
            timezoneSync.kernel_hot = kernel?.changed === true
          } else if (followProxyTz) {
            const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id, { force: true })
            timezoneSync = { applied: synced.applied, timezone: synced.timezone, source: 'proxy_geo' }
            if (synced.applied) {
              const kernel = projectSlotKernelConfig({ id })
              timezoneSync.kernel_hot = kernel?.changed === true
            }
          }
          if (nextName != null && nextName !== String(currentVm.name || '')) {
            const renamed = patchVmRecord(cfg.paths.project, id, { name: nextName })
            if (!renamed) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          if (hasWeight) {
            const nextWeight = body.weight === null ? 1 : body.weight
            const vm = patchVmRecord(cfg.paths.project, id, (record) => ({
              policy: { ...(record.policy || {}), weight: nextWeight },
            }))
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          }
          let memoryRaiseResult = null
          if (hasMemory) {
            const requestedMemory =
              body.machine && typeof body.machine === 'object' && !Array.isArray(body.machine)
                ? body.machine.memory
                : body.memory
            const liveVm = getVm(cfg.paths.project, id) || currentVm
            const raiseMemory = ctx.raiseDockerSlotMemory || raiseDockerSlotMemory
            const raised = await raiseMemory(cfg.paths.project, liveVm, requestedMemory, {
              routing: ctx.routingConfig,
            })
            if (!raised.ok) {
              const status =
                raised.code === 'vm_not_found'
                  ? 404
                  : raised.code === 'invalid_memory' ||
                    raised.code === 'memory_not_increased' ||
                    raised.code === 'kvm_memory_raise_forbidden'
                    ? 400
                    : 502
              return json(res, status, {
                ok: false,
                error: {
                  code: raised.code,
                  message: raised.message,
                  requested: raised.requested ?? requestedMemory ?? null,
                  container_memory: raised.container_memory ?? null,
                  current: raised.current ?? null,
                  application_state: raised.application_state ?? null,
                  config_unchanged: raised.config_unchanged ?? null,
                  rollback_attempted: raised.rollback_attempted ?? false,
                  rollback_succeeded: raised.rollback_succeeded ?? false,
                  before_memory: raised.before_memory ?? null,
                  before_swap_bytes: raised.before_swap_bytes ?? null,
                  observed_memory_swap: raised.observed_memory_swap ?? null,
                },
              })
            }
            memoryRaiseResult = {
              previous: raised.previous,
              memory: raised.memory,
              container_memory: raised.container_memory,
              // The container was already above the request: its live limit was synced into the record.
              ...(raised.adopted ? { adopted: true } : {}),
            }
          }
          const detail = await panel.buildVmDetail({
            cfg,
            accountQuota,
            id,
            routingConfig: ctx.routingConfig,
            poolScheduler: ctx.poolScheduler,
            requestLog,
            proxyPool,
            kernelHealth: panelKernelHealth,
            clusterNodes: clusterNodesOf(ctx),
            role: panelIdentity(req).role,
          })
          if (slotPolicyResult && detail?.data) {
            if (slotPolicyResult.reclaim_pending) detail.data.reclaim_pending = true
            if (slotPolicyResult.deferred_start) {
              detail.data.deferred_start = true
              detail.data.deferred_reason = slotPolicyResult.deferred_reason || null
              detail.data.start_error = slotPolicyResult.start_error || null
            }
            detail.data.engine_switch = {
              configured_engine: slotPolicyResult.configured_engine,
              resolved_engine: slotPolicyResult.resolved_engine,
              active_engine: slotPolicyResult.active_engine,
              runtime: slotPolicyResult.runtime,
            }
          }
          if (timezoneSync && detail?.data) detail.data.timezone_sync = timezoneSync
          if (memoryRaiseResult && detail?.data) detail.data.memory_raise = memoryRaiseResult
          return json(res, 200, detail)
        })
      }
      // Explicit quota refresh: no inference request or cached-success response.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/usage\/query$/.test(p)) {
        const id = p.split('/')[4]
        let payload = {}
        try {
          const incoming = await readBody(req)
          if (incoming != null) payload = incoming
        } catch (error) {
          return json(res, Number(error?.status) || 400, {
            ok: false,
            error: { code: error?.code || 'invalid_request', message: error?.message || '请求体无效' },
          })
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return json(res, 400, { ok: false, error: { code: 'invalid_request', message: '请求体必须是对象' } })
        }
        const result = await queryActiveUsage({
          projectRoot: cfg.paths.project,
          vm: getVm(cfg.paths.project, id),
          accountQuota,
          forceReconcile: payload.force_reconcile === true,
          reconcileHeaders: payload.reconcile_headers === true,
        })
        return json(res, result.status, result.body)
      }
      // POST /api/panel/vms/:id/probe
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/probe$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildProbeOne({
          cfg,
          accountQuota,
          id,
          hop: true,
          force: true,
          routingConfig: ctx.routingConfig,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/exit-probe — geo probe through the slot's real exit.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/exit-probe$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const result = await probeVmExitGeo(vm)
        if (!result.ok)
          return json(res, 502, {
            ok: false,
            error: { code: result.code || 'exit_probe_failed', message: result.error },
          })
        return json(res, 200, panel.ok({ vm_id: id, ...result }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/openai-quota\/refresh$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildOpenaiQuotaRefresh({ cfg, id, routingConfig: ctx.routingConfig })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/openai-quota\/reset$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildOpenaiQuotaReset({ cfg, id, routingConfig: ctx.routingConfig })
        if (result.status) return json(res, result.status, result.body)
        if (result.ok !== false) {
          try {
            recordCodexReset(cfg.paths.project, id, { why: 'hand', ok: true, code: result.data?.code || result.code || null })
          } catch {}
        }
        return json(res, 200, result)
      }
      // Codex slot: auto-use of reset cards: { week, expiring, lead_minutes }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/codex-auto-reset$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 16 * 1024).catch(() => ({}))
        try {
          return json(res, 200, panel.ok({ vm_id: id, codex_auto_reset: saveCodexAutoReset(cfg.paths.project, id, body) }))
        } catch (err) {
          const status = err?.status || (err?.code === 'ENOENT' ? 404 : 500)
          return json(res, status, { ok: false, error: { code: err?.code || 'save_failed', message: String(err?.message || err) } })
        }
      }
      // Antigravity slot: re-read its quota (`agy /usage`)
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/agy-quota\/refresh$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm || !isAgyVm(vm)) {
          return json(res, 404, { ok: false, error: { code: 'not_agy_slot', message: '不是 Antigravity 槽位' } })
        }
        const result = await refreshAgyQuota(cfg.paths.project, vm)
        if (!result.ok) {
          return json(res, 502, { ok: false, error: { code: 'agy_usage_failed', message: result.quota?.error || '读取额度失败' } })
        }
        return json(res, 200, panel.ok({ vm_id: id, agy_quota: result.quota }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/claude-reset\/query$/.test(p)) {
        const id = p.split('/')[4]
        const result = await panel.buildClaudeResetQuery({ cfg, id })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/claude-reset\/redeem$/.test(p)) {
        const id = p.split('/')[4]
        // A body that cannot be read must not fall back to the server's next grant.
        let body
        try {
          body = (await readBody(req, 4096)) || {}
        } catch (error) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_request', message: String(error?.message || 'invalid JSON body') },
          })
        }
        const result = await panel.buildClaudeResetRedeem({
          cfg,
          accountQuota,
          id,
          idempotencyKey: req.headers['idempotency-key'],
          card: body.card,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/vms\/[^/]+\/test-schedule$/.test(p)) {
        return await handleVmTestSchedule(req, res, p.split('/')[4])
      }

      if (req.method === 'GET' && p === '/api/panel/test-schedule/default') {
        return await handleVmTestScheduleDefault(req, res)
      }
      if (req.method === 'PUT' && p === '/api/panel/test-schedule/default') {
        return await handleVmTestScheduleDefault(req, res)
      }
      if (req.method === 'POST' && p === '/api/panel/test-schedule/sync') {
        return await handleVmTestScheduleSync(req, res)
      }

      // POST /api/panel/vms/:id/test-chat — test model connectivity through this VM
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/test-chat$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const result = await runVmTestChat({
          projectRoot: cfg.paths.project,
          vmId: id,
          model: body.model || body.model_id || '',
          prompt: body.prompt || body.message || '',
          max_tokens: body.max_tokens,
          reasoning_effort: body.reasoning_effort || body.effort,
          timeoutMs: body.timeout_ms || body.timeoutMs,
          baseUrl: `http://127.0.0.1:${cfg.port}`,
          apiKey: cfg.api_key,
          accountQuota,
        })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/count-tokens$/.test(p)) {
        // Same switch as the public entry. `ctx.routingConfig` is a getter on the live
        // object, so flipping it in the panel takes effect without a restart.
        if (!countTokensEnabled(ctx.routingConfig))
          return json(res, 404, { ok: false, error: { code: 'not_found', message: 'not found' } })
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        const mode = credentialModeOfVm(vm)
        if (!isAnySetupTokenMode(mode) && !isApiKeyMode(mode)) {
          return json(res, 400, {
            ok: false,
            error: {
              code: 'count_tokens_unsupported',
              message: 'count_tokens 只支持 Setup Token / Console API Key，完整 OAuth 走 Claude Code Messages usage',
            },
          })
        }
        const exec = workerExecForVm(id)
        if (!exec) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        const reqBody = await readBody(req, 256 * 1024).catch(() => ({}))
        const model = String(reqBody.model || reqBody.model_id || '').trim()
        const messages = Array.isArray(reqBody.messages) ? reqBody.messages : null
        if (!model || !messages?.length) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_request', message: 'model 与 messages 必填' },
          })
        }
        const anthropicBody = { model, messages }
        if (reqBody.system != null) anthropicBody.system = reqBody.system
        if (Array.isArray(reqBody.tools)) anthropicBody.tools = reqBody.tools
        const hop = await countTokensViaWorker(exec, {
          body: anthropicBody,
          headers: {
            'user-agent': 'kin-inference/1.0',
            'anthropic-version': '2023-06-01',
            'anthropic-beta': isApiKeyMode(mode) ? apiKeyBetaHeader('') : setupTokenBetaHeader(model),
          },
          timeoutMs: Math.min(Math.max(Number(reqBody.timeout_ms || reqBody.timeoutMs) || 45000, 5000), 120000),
        })
        if (!hop.ok) {
          const err = hop.body?.error || {}
          return json(res, hop.status || 502, {
            ok: false,
            error: {
              code: err.code || 'count_tokens_failed',
              message: err.message || 'count_tokens 失败',
              type: err.type || undefined,
            },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            vm_id: id,
            model,
            credential_mode: mode,
            input_tokens: Number(hop.body?.input_tokens) || 0,
            usage: hop.body || null,
            via: hop.via,
          }),
        )
      }
      // GET /api/panel/test-models — models available for test dropdown
      if (req.method === 'GET' && p === '/api/panel/test-models') {
        const platform = url.searchParams.get('platform') || url.searchParams.get('kind') || ''
        const vmId = url.searchParams.get('vm_id') || url.searchParams.get('vm') || ''
        if (vmId && userMissesVmId(req, cfg.paths.project, vmId)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        // A live refresh rewrites the shared Codex catalog; only admins may trigger it.
        const refresh =
          panelIdentity(req).role === 'admin' &&
          (url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true')
        const payload = await resolveTestModels({
          projectRoot: cfg.paths.project,
          vmId,
          platform,
          refresh,
        })
        return json(res, 200, panel.ok(payload))
      }

      if (req.method === 'POST' && p === '/api/panel/vms/schedule/hold') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const reason = String(body?.reason || KERNEL_UPDATE_HOLD).slice(0, 64)
        const ids = holdSchedulableSlots(cfg.paths.project, reason)
        const drain = await waitForSlotDrain(ctx.poolScheduler, ids)
        if (!drain.ok) {
          const restored = resumeSchedulableSlots(cfg.paths.project, ids, reason)
          return json(res, 409, {
            ok: false,
            error: { code: 'slots_busy', message: '在途请求未结束，已恢复调度' },
            data: { paused: ids.length, restored: restored.length, inflight: drain.inflight, drained: false },
          })
        }
        return json(res, 200, panel.ok({ paused: ids.length, inflight: 0, drained: true }))
      }
      if (req.method === 'POST' && p === '/api/panel/vms/schedule/resume') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const reason = String(body?.reason || KERNEL_UPDATE_HOLD).slice(0, 64)
        const ids = (listVms(cfg.paths.project) || []).filter((vm) => isMaintenanceHold(vm, reason)).map((vm) => vm.id)
        const restored = resumeSchedulableSlots(cfg.paths.project, ids, reason)
        return json(res, 200, panel.ok({ restored: restored.length }))
      }

      // POST /api/panel/vms/:id/schedulable — enable or disable scheduling for this VM
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/schedulable$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) {
          const e = makeError({
            type: ErrorType.NOT_FOUND,
            code: ErrorCode.VM_NOT_FOUND,
            message: 'vm not found',
            status: 404,
          })
          return json(res, e.status, { ok: false, error: e.body.error })
        }
        const body = await readBody(req, 8192).catch(() => ({}))
        if (typeof body?.schedulable !== 'boolean') {
          return json(res, 400, { ok: false, error: { message: 'schedulable required' } })
        }
        const currentVm = getVm(cfg.paths.project, id)
        const credentialFailure =
          /oauth_revoked|oauth_invalid_grant|invalid_grant|refresh_token_missing|token has been revoked/i.test(
            `${currentVm?.claude?.refresh_error || ''} ${currentVm?.schedule_disabled_reason || ''}`,
          )
        if (body.schedulable && credentialFailure) {
          return json(res, 409, {
            ok: false,
            error: { code: 'credential_unavailable', message: '凭证已失效或吊销，请重新导入凭证后再开启调度' },
          })
        }
        const reason = body.schedulable ? null : body.reason || 'disabled'
        const summary = setScheduleOff(cfg.paths.project, id, !body.schedulable, { reason, preserveStatus: true })
        return json(
          res,
          200,
          panel.ok({
            id,
            schedulable: summary?.schedulable !== false,
            schedule_manual: summary?.schedule_manual === true,
            schedule_disabled_reason: summary?.schedule_disabled_reason || null,
            status: summary?.status || null,
          }),
        )
      }
      // POST /api/panel/vms/:id/cooldown/clear — drop 401/quota leftover so the slot re-enters
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/cooldown\/clear$/.test(p)) {
        const id = p.split('/')[4]
        const result = panel.clearVmCooldown({
          cfg,
          accountQuota,
          stickyRouter,
          poolScheduler: ctx.poolScheduler,
          id,
        })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/circuit/reset — close a tripped Claude unit circuit
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/circuit\/reset$/.test(p)) {
        const id = decodeURIComponent(p.split('/')[4])
        const result = panel.resetVmCircuit({ cfg, poolScheduler: ctx.poolScheduler, id })
        if (result.status) return json(res, result.status, result.body)
        return json(res, 200, result)
      }
      // POST /api/panel/vms/:id/activate
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/activate$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) {
          const e = makeError({
            type: ErrorType.NOT_FOUND,
            code: ErrorCode.VM_NOT_FOUND,
            message: 'vm not found',
            status: 404,
          })
          return json(res, e.status, { ok: false, error: e.body.error })
        }
        return json(res, 200, panel.ok(activateVmSlot(id)))
      }

      // POST /api/panel/vms/:id/deactivate
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/deactivate$/.test(p)) {
        const id = p.split('/')[4]
        if (!getVm(cfg.paths.project, id)) {
          const e = makeError({
            type: ErrorType.NOT_FOUND,
            code: ErrorCode.VM_NOT_FOUND,
            message: 'vm not found',
            status: 404,
          })
          return json(res, e.status, { ok: false, error: e.body.error })
        }
        return json(res, 200, panel.ok(deactivateVmSlot(id)))
      }

      // POST /api/panel/vms/:id/update-claude-code — Claude CLI runtime was removed
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/update-claude-code$/.test(p)) {
        return json(res, 410, {
          ok: false,
          error: {
            code: 'claude_cli_removed',
            message: 'Claude CLI runtime was replaced by the Go slot worker; build and roll out the worker instead',
          },
        })
      }

      // DELETE /api/panel/vms/:id — remove VM record, cli-home, unbind proxy.
      // ?force=1: the slot's node is gone; skip the node teardown, still clean up here.
      if (req.method === 'DELETE' && /^\/api\/panel\/vms\/[^/]+$/.test(p)) {
        const id = p.split('/')[4]
        if (!isValidVmId(id)) {
          return json(res, 400, { ok: false, error: { message: 'invalid vm id' } })
        }
        const force = url.searchParams.get('force') === '1'
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        return await withVmLock(vmPath, async () => {
          const vm = getVm(cfg.paths.project, id)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const active = getActiveVmId(cfg.paths.project)
          if (active === id && listVms(cfg.paths.project).some((slot) => slot.id !== id)) {
            return json(res, 409, { ok: false, error: { message: 'cannot delete active VM, switch active first' } })
          }
          if (denyIfUserCannotDeleteVm(req, res, vm, json)) return true
          const gone = force
            ? await forgetNodeSlot(vm, ctx.clusterManager)
            : await teardownSlot(vm)
          if (!gone.ok) {
            return json(res, gone.httpStatus || 409, {
              ok: false,
              error: { code: gone.code || 'vm_destroy_failed', message: gone.error || 'VM teardown failed' },
            })
          }
          // Detach this VM only — do not unbind other slots sharing the SOCKS5.
          try {
            proxyPool.unbindVm(id)
          } catch { }
          try {
            fs.rmSync(path.join(cfg.paths.project, 'vms', id), { recursive: true, force: true })
          } catch { }
          fs.unlinkSync(vmPath)
          invalidateVmSlotReadCache(cfg.paths.project, id)
          try {
            vmTestSchedule.remove(id)
          } catch { }
          if (active === id) {
            clearActiveVm(cfg.paths.project)
            try {
              clearActiveVmFromDb()
            } catch { }
            try {
              reloadActiveVm(cfg)
            } catch { }
          }
          try {
            removeVmFromDb(id)
          } catch { }
          try {
            const chat = path.join(cfg.paths.project, 'vms', `${id}-chat.json`)
            if (fs.existsSync(chat)) fs.unlinkSync(chat)
          } catch { }
          return json(
            res,
            200,
            panel.ok({
              deleted: id,
              ...(gone.reclaim_pending && { reclaim_pending: true }),
              ...(gone.node && { remote_teardown: 'skipped', node_state: gone.node.state }),
            }),
          )
        })
      }
      // POST /api/panel/vms/:id/reset — destroy container + home, recreate same slot
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reset$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const body = await readBody(req, 32 * 1024).catch(() => ({}))
        const mode = body.mode === 'keep' ? 'keep' : 'traits'
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const prev = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          const gone = await teardownSlot(prev)
          if (!gone.ok) {
            return json(res, 500, { ok: false, error: { message: gone.error || 'destroy failed', code: gone.code } })
          }
          let { vm } = recreateVmFiles(cfg.paths.project, prev, { mode })
          try {
            invalidateLiveCredentialCache()
          } catch { }
          if (!hasBoundExit(vm.proxy)) {
            try {
              const allocated = proxyPool.allocateForVm(id)
              if (allocated) {
                bindVmProxy(cfg.paths.project, id, proxyPool.getProxyForVm(id))
                adoptVmProxyBinding(vm, getVm(cfg.paths.project, id))
              }
            } catch { }
          }
          if (!hasBoundExit(vm.proxy)) {
            vm =
              (patchVmRecord(cfg.paths.project, id, { status: 'stopped' }),
                markUnschedulable(cfg.paths.project, id, 'proxy_required'),
                getVm(cfg.paths.project, id)) || vm
            return json(res, 409, {
              ok: false,
              error: { code: 'proxy_required', message: 'No healthy SOCKS5 is available for this VM' },
              vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
              destroyed: gone.action,
            })
          }
          const boot = await startSlotReady(vm, cfg.paths.project, { recreate: true, routing: ctx.routingConfig })
          if (!boot.ok) {
            vm =
              (patchVmRecord(cfg.paths.project, id, { status: 'stopped' }),
                markUnschedulable(cfg.paths.project, id, 'runtime_start_failed', {
                  message: String(boot.error || 'runtime start failed').slice(0, 240),
                }),
                getVm(cfg.paths.project, id)) || vm
            if (gone.action !== 'absent') {
              return json(res, 500, {
                ok: false,
                error: { message: boot.error || 'runtime start failed', code: boot.code },
                vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
                destroyed: gone.action,
              })
            }
            return json(
              res,
              200,
              panel.ok({
                vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
                destroyed: gone.action,
                recreated: true,
                mode,
                runtime: panel.publicSlotBoot(boot),
              }),
            )
          }
          vm =
            (patchVmRecord(cfg.paths.project, id, { status: 'running' }),
              mode === 'keep' ? null : markUnschedulable(cfg.paths.project, id, 'no_credential'),
              getVm(cfg.paths.project, id)) || vm
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(getVm(cfg.paths.project, id) || vm),
              destroyed: gone.action,
              recreated: true,
              mode,
              boot: panel.publicSlotBoot(boot),
            }),
          )
        })
      }

      // POST /api/panel/vms/:id/credential/clear - drop the account, keep the slot.
      // local patch (patches/clear-credential): clear the credential only; the slot
      // and its container stay exactly as they are, so a new account can be
      // imported into the same slot afterwards.
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/credential\/clear$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        await readBody(req, 32 * 1024).catch(() => ({}))
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) {
            return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
          }
          const prev = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          prev.id = prev.id || id
          const slotDir = path.join(cfg.paths.project, 'vms', id)
          const removed = []
          for (const file of [
            path.join(slotDir, 'codex-credentials.json'),
            path.join(slotDir, 'cli-home', '.codex', 'auth.json'),
            path.join(slotDir, 'cli-home', '.claude', 'credentials.json'),
            path.join(slotDir, 'cli-home', '.claude', '.credentials.json'),
          ]) {
            try {
              if (fs.existsSync(file)) {
                fs.rmSync(file, { force: true })
                removed.push(path.relative(cfg.paths.project, file))
              }
            } catch { }
          }
          const vm =
            patchVmRecord(cfg.paths.project, id, (record) => {
              record.email = null
              record.account_uuid = null
              record.org_uuid = null
              record.expires_at = null
              record.codex = {}
              record.claude = {}
              record.worker_credential = null
              record.refresh_status = null
              record.refresh_error = null
              record.restriction_reason = null
              record.restriction_until = null
              migrateScheduleRecord(record)
              applyUnschedulable(record, 'no_credential')
              return record
            }) || prev
          try {
            invalidateLiveCredentialCache()
          } catch { }
          // The kernel still holds the old token in memory: stop it, then bring a
          // credential-less kernel back so the slot matches an empty slot.
          const kernel = { stopped: false, restarted: false, error: null }
          try {
            kernel.stopped = !!stopCodexKernel(id)
            if (isCodexVm(vm)) {
              const started = await ensureCodexKernel(slotExec(cfg.paths.project, getVm(cfg.paths.project, id) || vm), {
                timeoutMs: 8000,
              })
              kernel.restarted = !!started?.ok
              if (!started?.ok) kernel.error = started?.reason || 'codex_kernel_start_failed'
            }
          } catch (e) {
            kernel.error = String(e?.message || e).slice(0, 160)
          }
          try {
            const repo = ctx.accountQuota?.repo
            const row = repo && typeof repo.get === 'function' ? repo.get(id) : null
            if (row && typeof repo.save === 'function') repo.save({ ...row, email: null, name: id })
          } catch { }
          const saved = getVm(cfg.paths.project, id) || vm
          return json(
            res,
            200,
            panel.ok({
              cleared: { vm_id: id, files: removed, kernel },
              vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            }),
          )
        })
      }
      // POST /api/panel/vms/:id/reset-fingerprint
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reset-fingerprint$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        let vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        const generated = assignComputerFingerprint(cfg.paths.project, vm, {
          taken: takenFingerprintKeys(listVms(cfg.paths.project), { exceptId: id }),
        })
        vm.timezone = generated.timezone
        vm.locale = generated.locale
        vm.fingerprint = applyGeneratedFingerprint({}, generated)
        vm.updated_at = generated.reset_at
        atomicWriteJson(vmPath, vm, { mode: 0o600 })
        writeGuestMachineIdFile(cfg.paths.project, id, generated.guest_machine_id)
        applyOfficialFingerprintToVm(vmPath, path.join(cfg.paths.project, 'vms', id, 'cli-home'))
        try {
          vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        } catch { }
        return json(res, 200, panel.ok({ id, fingerprint: vm.fingerprint }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/reconcile-fingerprint$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        const result = applyOfficialFingerprintToVm(vmPath, path.join(cfg.paths.project, 'vms', id, 'cli-home'))
        const vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        return json(
          res,
          200,
          panel.ok({
            vm_id: id,
            ...result,
            identity_source: vm.fingerprint?.identity_source || null,
            has_official_user: !!vm.fingerprint?.official_user_id,
            has_official_machine: !!vm.fingerprint?.official_machine_id,
          }),
        )
      }

      // GET /api/panel/vms/:id/health?range=24h|7d — request success / error buckets for the row detail.
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/health$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        if (!requestLog?.healthBuckets)
          return json(res, 503, { ok: false, error: { message: 'request log unavailable' } })
        const range = new URL(req.url || '/', 'http://localhost').searchParams.get('range') === '7d' ? '7d' : '24h'
        const shape = range === '7d' ? { slots: 84, slotMin: 120 } : { slots: 48, slotMin: 30 }
        const now = Date.now()
        const start = new Date(now - shape.slots * shape.slotMin * 60_000).toISOString()
        const buckets = requestLog.healthBuckets({ now, vmId: id, ...shape }).get(id) || null
        return json(res, 200, {
          range,
          slot_min: shape.slotMin,
          start,
          buckets,
          top_errors: requestLog.topErrors({ vmId: id, since: start }),
        })
      }

      // GET /api/panel/vms/:id/seed-settings
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/seed-settings$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const observed = await readSeedSettings(cfg.paths.project, vm)
        const seed_policy = defaultSeedPolicy(vm.seed_policy || {})
        const debug = new URL(req.url || '/', 'http://localhost').searchParams.get('debug') === '1'
        const payload = {
          vm_id: id,
          seed_policy,
          ...seedTelemetryContract(seed_policy, {
            disableNonessentialTraffic: telemetryDisableNonessentialTraffic(ctx.routingConfig),
          }),
          ...observed,
        }
        if (debug) {
          try {
            payload.telemetry_log = await readTelemetryUploadLog(cfg.paths.project, vm)
          } catch {
            payload.telemetry_log = []
            payload.telemetry_log_error = 'telemetry_log_unavailable'
          }
        }
        return json(res, 200, panel.ok(payload))
      }
      // PUT /api/panel/vms/:id/seed-settings
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/seed-settings$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        const body = await readBody(req, 256 * 1024)
        return await withVmLock(`seed-settings:${vmPath}`, async () => {
          let vm = getVm(cfg.paths.project, id)
          if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const patch = { ...(body.seed_policy || {}) }
          for (const key of [
            'telemetry_disabled',
            'reject_client_settings',
            'reject_client_metadata_identity',
            'theme',
            'extra_env',
            'settings_json_override',
            'claude_setting',
          ]) {
            if (Object.hasOwn(body, key)) patch[key] = body[key]
          }
          if (Object.hasOwn(body, 'claude.setting')) patch.claude_setting = body['claude.setting']
          if (
            isCodexVm(vm) ||
            (slotHost(vm).native && isTelemetryEnabled(defaultSeedPolicy({ ...(vm.seed_policy || {}), ...patch })))
          ) {
            return json(res, 409, {
              ok: false,
              error: { code: 'telemetry_unsupported', message: '此槽不支持 VM 原生遥测' },
            })
          }
          const followProxyTz = body.timezone_follow_proxy === true || body.timezoneFollowProxy === true
          const hasTimezone = Object.hasOwn(body, 'timezone')
          const hasLocale = Object.hasOwn(body, 'locale')
          let timezone = null
          let locale = null
          if (hasLocale) {
            locale = body.locale == null || body.locale === '' ? STANDARD_LOCALE : String(body.locale)
            if (!SLOT_LOCALES.includes(locale)) {
              return json(res, 400, {
                ok: false,
                error: { code: 'invalid_locale', message: `语言必须是 ${SLOT_LOCALES.join('、')}` },
              })
            }
          }
          if (hasTimezone) {
            timezone = validTimezone(body.timezone)
            if (!timezone) {
              return json(res, 400, {
                ok: false,
                error: {
                  type: 'invalid_request_error',
                  code: 'invalid_timezone',
                  message: '时区必须是有效的 IANA 名称，如 Asia/Tokyo',
                  param: 'timezone',
                },
              })
            }
          } else if (followProxyTz) {
            const route = JSON.stringify({ node_id: vm.node_id, proxy: vm.proxy })
            const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, id, {
              force: true,
              persist: false,
            })
            if (!synced.ok) {
              return json(res, 400, {
                ok: false,
                error: {
                  type: 'invalid_request_error',
                  code: synced.reason || 'proxy_timezone_unknown',
                  message: '未能从代理节点取到时区，请先检测代理地理位置',
                },
              })
            }
            vm = getVm(cfg.paths.project, id)
            if (!vm) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
            if (route !== JSON.stringify({ node_id: vm.node_id, proxy: vm.proxy })) {
              return json(res, 409, {
                ok: false,
                error: { code: 'proxy_binding_changed', message: '代理绑定已变化，请重新保存时区设置' },
              })
            }
            timezone = synced.timezone
          }
          // Only patch owned fields on the latest record, never an object held across geo/publication awaits.
          vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          const next = defaultSeedPolicy({ ...(vm.seed_policy || {}), ...patch })
          const unsupported = slotHost(vm).native || isCodexVm(vm)
          if (isCodexVm(vm) || (unsupported && isTelemetryEnabled(next))) {
            return json(res, 409, {
              ok: false,
              error: { code: 'telemetry_unsupported', message: '此槽不支持 VM 原生遥测' },
            })
          }
          if (timezone) {
            vm.timezone = timezone
            vm.timezone_source = hasTimezone ? 'manual' : 'proxy_geo'
            if (vm.fingerprint && typeof vm.fingerprint === 'object') vm.fingerprint.timezone = timezone
          }
          if (locale) vm.locale = locale
          vm.seed_policy = next
          vm.updated_at = new Date().toISOString()
          atomicWriteJson(vmPath, vm, { mode: 0o600 })
          let service
          if (unsupported) {
            service = await withVmLock(`seed-publication:${vmPath}`, async () => {
              const outcome = {
                ok: false,
                wrote: false,
                supported: false,
                state: 'unsupported',
                published: false,
                applied: false,
              }
              const revision = (record) =>
                JSON.stringify([record.node_id, record.runtime, record.seed_policy, record.timezone, record.locale])
              try {
                const host = slotHost(vm)
                const existing = await host.seedFiles(vm, path.join(cfg.paths.project, 'vms', id))
                const fresh = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
                if (revision(fresh) !== revision(vm)) throw new Error('seed_publication_superseded')
                outcome.seed = writeSlotSeedFiles(cfg.paths.project, fresh, null, {
                  existingSettings:
                    existing.files['settings.json'] === null ? {} : JSON.parse(existing.files['settings.json']),
                  replaceEnv: Object.hasOwn(body, 'extra_env') || Object.hasOwn(body, 'settings_json_override'),
                  routing: ctx.routingConfig,
                })
                outcome.wrote = outcome.seed.wrote === true
                const result = await host.syncSeed(fresh, path.join(cfg.paths.project, 'vms', id))
                outcome.published = result.published === true
                if (revision(JSON.parse(fs.readFileSync(vmPath, 'utf8'))) !== revision(fresh))
                  throw new Error('seed_publication_superseded')
                outcome.ok = outcome.published
              } catch {
                outcome.code = 'seed_publish_failed'
                outcome.error = '槽位种子配置尚未确认发布'
              }
              return outcome
            })
          } else {
            service = await applyNativeTelemetry({
              projectRoot: cfg.paths.project,
              vm,
              routing: ctx.routingConfig,
              lifecycle: { watchdog: ctx.kernelWatchdog, poolScheduler: ctx.poolScheduler },
              replaceEnv: Object.hasOwn(body, 'extra_env') || Object.hasOwn(body, 'settings_json_override'),
              ...(ctx.telemetryOps ? { ops: ctx.telemetryOps } : {}),
            })
          }
          const { seed: written, ...publicService } = service
          const data = {
            vm_id: id,
            seed_policy: next,
            ...seedTelemetryContract(next, {
              disableNonessentialTraffic: telemetryDisableNonessentialTraffic(ctx.routingConfig),
            }),
            saved: true,
            published: service.published === true,
            applied: service.applied === true,
            settings_json: written?.settings || null,
            claude_setting: written?.claude_setting ?? null,
            kin_seed: written?.kin_seed || null,
            service: publicService,
          }
          if (!service.ok) {
            return json(res, 502, {
              ok: false,
              error: {
                code: service.code || 'telemetry_not_applied',
                message: service.error || 'VM 原生配置尚未生效',
                ...(service.reason ? { reason: service.reason } : {}),
                ...(service.upstream_message ? { upstream_message: service.upstream_message } : {}),
              },
              data,
            })
          }
          return json(res, 200, panel.ok(data))
        })
      }

      // The models this account can use (its own Claude Code catalog, minus
      // usage-credit models without extra usage). Reads the catalog Claude Code
      // keeps; the CLI is only run when that file is stale. Records it on the slot.
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/account-models$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        if (isCodexVm(vm)) return json(res, 200, panel.ok({ models: null, source: 'codex' }))
        const exec = workerExecForVm(id)
        const { runSlotOauth } = await import('../transport/slot-oauth.mjs')
        const { recordAccountModels } = await import('./catalog-monitor.mjs')
        const reply = await runSlotOauth(exec, 'models', { timeoutMs: 90_000 }).catch(() => null)
        if (reply?.ok && Array.isArray(reply.body?.models)) {
          const models = recordAccountModels(cfg.paths.project, id, reply.body)
          return json(res, 200, panel.ok({ models, extra_usage_enabled: reply.body.extra_usage_enabled === true, source: 'catalog' }))
        }
        // Slot down / not signed in: fall back to the last recorded list.
        const saved = Array.isArray(vm.account_models) ? vm.account_models : null
        return json(res, 200, panel.ok({ models: saved, source: saved ? 'recorded' : 'unknown' }))
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/package$/.test(p)) {
        const id = p.split('/')[4]
        const result = exportVmPackage(cfg.paths.project, id, proxyPool)
        if (!result.ok) return json(res, result.status || 404, { ok: false, error: result.error })
        return json(res, 200, panel.ok(result.package))
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/package$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 256 * 1024).catch(() => null)
        const result = await commitVmPackage({
          projectRoot: cfg.paths.project,
          parsed: parseVmPackage(body),
          mode: 'update',
          targetId: id,
          owner: { role: panelIdentity(req).role, userId: req.panelUserId },
          proxyPool,
        })
        if (!result.ok) return json(res, result.status, { ok: false, error: result.error })
        await fillTimezoneFromExit(id)
        let worker = null
        // The package may swap credentials or exit; a running worker keeps the old ones until reloaded.
        if (ctx.packageImportBringUp !== false && result.vm.status === 'running') {
          setScheduleHold(cfg.paths.project, id, HOLD_MAINTENANCE, { tag: 'package_update_worker_reload' })
          worker = await reloadSlotReady(getVm(cfg.paths.project, id), cfg.paths.project, {
            routing: ctx.routingConfig,
          })
          if (worker.ok) restoreSchedulableIfReady(id, { by: 'credential_import' })
        }
        const saved = getVm(cfg.paths.project, id) || result.vm
        return json(
          res,
          200,
          panel.ok({
            vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            worker_reload: worker ? { ok: !!worker.ok, error: worker.ok ? null : worker.error || null } : null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/vms/package') {
        const body = await readBody(req, 256 * 1024).catch(() => null)
        const parsed = parseVmPackage(body)
        const ident = panelIdentity(req)
        if (parsed.ok && ident.role === 'user') {
          return json(res, 403, { ok: false, error: { code: 'admin_only', message: '虚拟机仅管理员可创建' } })
        }
        const historic = (accountQuota?.snapshot?.().accounts || []).flatMap((a) => [
          { id: a.vm_id },
          { id: a.account_id },
        ])
        const result = await commitVmPackage({
          projectRoot: cfg.paths.project,
          parsed,
          mode: 'create',
          owner: { role: ident.role, userId: req.panelUserId },
          proxyPool,
          occupied: historic,
          telemetryDefaultEnabled: telemetryDefaultEnabled(ctx.routingConfig),
        })
        if (!result.ok) return json(res, result.status, { ok: false, error: result.error })
        await fillTimezoneFromExit(result.vm.id)
        const brought =
          ctx.packageImportBringUp === false
            ? { start_error: null, probe: null }
            : await bringUpImportedVm(result.vm.id)
        const saved = getVm(cfg.paths.project, result.vm.id) || result.vm
        return json(
          res,
          result.status,
          panel.ok({
            vm: summarizeVm(saved, cfg.paths.project, ctx.routingConfig),
            renamed_from: result.renamed_from,
            start_error: brought.start_error,
            probe: brought.probe,
            ...(brought.credential_warning ? { credential_warning: brought.credential_warning } : {}),
          }),
        )
      }

      // POST /api/panel/vms/create — configurable seed VM + pure Claude Code home
      if (req.method === 'POST' && p === '/api/panel/vms/create') {
        const body = await readBody(req, 32 * 1024)
        const existing = listVms(cfg.paths.project)
        // Usage, billing and account rows stay keyed by a deleted VM's id; handing that
        // id to a new slot makes it show the old account and spend. Auto-numbering skips them.
        const historic = (accountQuota?.snapshot?.().accounts || []).flatMap((a) => [
          { id: a.vm_id },
          { id: a.account_id },
        ])
        const idx = nextNumericIndex([...existing, ...historic])
        const rawId = body.id || 'vm-' + padVm(idx)
        const id = String(rawId).replace(/[^a-zA-Z0-9_-]/g, '')
        if (!isValidVmId(id)) return json(res, 400, { ok: false, error: { message: 'invalid id' } })
        const vmsDir = path.join(cfg.paths.project, 'vms')
        fs.mkdirSync(vmsDir, { recursive: true })
        const vmPath = path.join(vmsDir, id + '.json')
        if (fs.existsSync(vmPath)) {
          return json(res, 409, { ok: false, error: { message: 'vm id exists' } })
        }
        const ident = panelIdentity(req)
        if (ident.role === 'user') {
          return json(res, 403, { ok: false, error: { code: 'admin_only', message: '虚拟机仅管理员可创建' } })
        }
        const startNow = body.start !== false && body.status !== 'stopped'
        const wantKernel = body.kernel && OS_CATALOG[body.kernel] ? body.kernel : kernelForIndex(idx)
        let nodeId = body.node_id ? String(body.node_id) : null
        const kindProbe = {}
        stampVmKind(kindProbe, body)
        const codexCreate = isCodexVm(kindProbe)
        if (Object.hasOwn(body, 'dataplane') && String(body.dataplane).trim().toLowerCase() === 'crag') {
          return json(res, 400, {
            ok: false,
            error: { code: 'commercial_features_removed', message: 'CRAG 推理内核已移除，请使用 open worker' },
          })
        }
        if (Object.hasOwn(body, 'dataplane') && codexCreate) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_create_dataplane', message: 'Codex 槽位不支持 Claude 数据面配置' },
          })
        }
        const vmDefaults = normalizeVmConfig(ctx.routingConfig?.vm)
        const requestedRuntime = body.runtime_type
        let runtime
        if (requestedRuntime == null || requestedRuntime === '') {
          runtime = vmDefaults.default_runtime
        } else {
          const kind = String(requestedRuntime).trim().toLowerCase()
          if (kind !== 'docker' && kind !== 'kvm') {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: 'invalid_runtime_type',
                message: 'runtime_type 必须是 docker 或 kvm',
              },
            })
          }
          runtime = kind
        }
        let machine
        try {
          machine = resolveMachineSpec({ config: vmDefaults, overrides: body.machine, runtime })
        } catch (error) {
          if (error?.status === 400 || error?.code === 'invalid_machine') {
            return json(res, 400, {
              ok: false,
              error: { type: 'invalid_request_error', code: 'invalid_machine', message: error.message },
            })
          }
          throw error
        }
        // No node named: auto placement may still pick one by memory/load headroom.
        // Only for admin Docker creates whose exit is not pinned to this host.
        let placement = null
        let releasePlacement = () => { }
        const placementPolicy = normalizeAutoPlacement(ctx.routingConfig?.cluster?.auto_placement)
        const wanted = requestedPlacement(body, placementPolicy)
        const exitPinsHost = typeof body.proxy_id === 'string' && isLocalEgressId(body.proxy_id.trim())
        if (wanted.mode === 'auto' && ident.role === 'admin' && runtime !== RUNTIME_KVM && !exitPinsHost) {
          const picked = await (ctx.pickPlacement || pickPlacement)({
            vm: { ...kindProbe, machine },
            vms: existing,
            routing: ctx.routingConfig,
            policy: placementPolicy,
            nodes: clusterNodesOf(ctx),
            localHost: (ctx.readLocalHost || readLocalHost)(),
            preflight: async (id) => preflightNode(id, { kernel: wantKernel, runtime }),
          })
          if (picked.error) {
            return json(res, picked.error.status, {
              ok: false,
              error: { code: picked.error.code, message: picked.error.message, placement: picked.error.report },
            })
          }
          placement = picked.report
          releasePlacement = picked.release || releasePlacement
          nodeId = picked.node_id || null
        }
        if (nodeId && !placement) {
          if (ident.role !== 'admin') {
            return json(res, 403, {
              ok: false,
              error: { code: 'placement_forbidden', message: '只有管理员可以把虚拟机放到集群节点' },
            })
          }
          if (codexCreate && !slotHost({ ...kindProbe, node_id: nodeId }).supports('codex')) {
            return json(res, 400, {
              ok: false,
              error: { code: 'remote_unsupported', message: '集群节点上的虚拟机暂不支持此操作' },
            })
          }
          let preflight
          try {
            preflight = await preflightNode(nodeId, { kernel: wantKernel, runtime })
          } catch (e) {
            return json(res, e?.status || 500, {
              ok: false,
              error: { code: e?.code || 'placement_failed', message: String(e?.message || e) },
            })
          }
          if (!preflight.ok) {
            return json(res, 409, {
              ok: false,
              error: {
                code: 'placement_preflight_failed',
                message: '目标节点预检未通过',
                checks: preflight.checks,
              },
            })
          }
        }
        const preinstallBoth = false
        // An explicit exit (e.g. local egress for a node: that VPS's own route) replaces auto-allocation.
        let pickedProxyId = typeof body.proxy_id === 'string' ? body.proxy_id.trim() : ''
        if (pickedProxyId && isLocalEgressId(pickedProxyId)) {
          // Local egress is per VPS: a generic pick resolves to the target machine's own row.
          const resolved = proxyPool.resolveLocalTarget(pickedProxyId, nodeId || null)
          if (!resolved.ok) {
            return json(res, 409, {
              ok: false,
              error: { code: resolved.error, message: LOCAL_PROXY_MISMATCH_MESSAGE },
            })
          }
          pickedProxyId = resolved.id
        }
        if (pickedProxyId) {
          const row = proxyPool.snapshot().proxies.find((proxy) => proxy.id === pickedProxyId)
          const owner = ident.role === 'user' ? normalizeOwnerId(req.panelUserId) : null
          if (!row || !canBindProxyToVm(row, { owner_user_id: owner }, { role: ident.role })) {
            return json(res, 404, {
              ok: false,
              error: { code: 'proxy_not_found', message: '所选出口不存在或不能绑到此槽位' },
            })
          }
          const used = Array.isArray(row.bound_vm_ids) ? row.bound_vm_ids.length : 0
          if (!row.enabled || row.status === 'dead' || row.blocked_reason || used >= (row.bind_limit || 5)) {
            return json(res, 409, {
              ok: false,
              error: { code: 'proxy_unavailable', message: '所选出口已失效或已绑满' },
            })
          }
        }
        if (runtime === RUNTIME_KVM && !nodeId) {
          const probe = typeof ctx.probeLocalKvm === 'function' ? ctx.probeLocalKvm : probeLocalKvm
          const kvm = await probe({ routing: ctx.routingConfig })
          if (!kvm?.ok) {
            return json(res, 409, {
              ok: false,
              error: { code: 'kvm_unavailable', message: kvm?.error || '本机 KVM 不可用' },
            })
          }
        }
        const requestedTimezone = validTimezone(body.timezone)
        const requestedLocale = body.locale == null || body.locale === '' ? STANDARD_LOCALE : String(body.locale)
        if (!SLOT_LOCALES.includes(requestedLocale)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_locale', message: `语言必须是 ${SLOT_LOCALES.join('、')}` },
          })
        }
        let displayLabel = padVm(idx)
        if (body.name != null && String(body.name).trim() !== '') {
          const parsedName = parseVmDisplayName(body.name)
          if (!parsedName.ok) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: 'invalid_name',
                message: parsedName.error,
                param: 'name',
              },
            })
          }
          displayLabel = parsedName.value
        }
        let generated
        try {
          generated = assignComputerFingerprint(
            cfg.paths.project,
            {
              id,
              kernel: wantKernel,
              timezone: requestedTimezone,
              locale: requestedLocale,
              runtime: { type: runtime },
            },
            { taken: takenFingerprintKeys(existing) },
          )
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: {
              code: e.code || 'computer_create_failed',
              message: String(e.message || e),
            },
          })
        }
        const vm = {
          id,
          name: displayLabel,
          status: startNow ? 'running' : body.status || 'stopped',
          kernel: wantKernel,
          timezone: requestedTimezone || null,
          // Only an explicit zone is a pin. An empty zone stays unset so the
          // next SOCKS5 bind can write the exit node's detected timezone.
          timezone_source: requestedTimezone ? 'manual' : 'auto',
          locale: generated.locale || STANDARD_LOCALE,
          region: body.region || body.zone || null,
          note: body.note || `${(OS_CATALOG[wantKernel] || {}).pretty || wantKernel} · Go slot worker`,
          proxy: null,
          policy: {
            maxConcurrency: 0,
            concurrencyOverride: false,
            maxRpm: 0,
            rpmOverride: false,
            maxSessions: 0,
            sessionsOverride: false,
            weight: Math.max(1, Math.min(100, Number(body.weight ?? 1))),
            inflight: 0,
          },
          claude: {},
          fingerprint: applyGeneratedFingerprint({}, generated),
          stats: {},
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          schedulable: false,
          schedule_disabled_reason: 'no_credential',
          unschedulable: { reason: 'no_credential', detail: null, at: new Date().toISOString() },
          proxy_cli_enabled: body.proxy_cli_enabled === true,
          // Desktop companion: admin-only (the toggle routes are admin-only too) and docker-only.
          ...(!codexCreate && runtime !== RUNTIME_KVM && ident.role === 'admin' && body.desktop === true
            ? { desktop: { enabled: true } }
            : {}),
          proxy_required: false,
          seed_policy: standardSeedPolicy({}, { defaultEnabled: telemetryDefaultEnabled(ctx.routingConfig) }),
          runtime: { type: runtime },
          machine,
        }
        vm.owner_user_id = null
        vm.origin = VM_ORIGIN.platform
        if (nodeId) vm.node_id = nodeId
        stampVmKind(vm, body)
        if (!codexCreate) vm.dataplane = 'open'
        // Codex / agy CLIs ship in the local container images only.
        if (slotAgent(vm) && (nodeId || runtime === RUNTIME_KVM)) {
          releasePlacement()
          return json(res, 400, {
            ok: false,
            error: {
              code: 'agent_slot_local_docker_only',
              message: 'Codex / agy 槽目前只支持本机容器形态（不支持集群节点和 KVM）',
            },
          })
        }
        const openaiPolicy = normalizeOpenAIQuotaPolicy(ctx.routingConfig?.codex?.quota)
        const explicitConcurrency =
          Object.prototype.hasOwnProperty.call(body, 'max_concurrency') ||
          Object.prototype.hasOwnProperty.call(body, 'maxConcurrency')
        const explicitRpm =
          Object.prototype.hasOwnProperty.call(body, 'max_rpm') || Object.prototype.hasOwnProperty.call(body, 'maxRpm')
        const explicitSessions = Object.prototype.hasOwnProperty.call(body, 'max_sessions')
        const readField = (snake, camel) =>
          Object.prototype.hasOwnProperty.call(body, snake) ? body[snake] : body[camel]
        const hasField = (snake, camel) =>
          Object.prototype.hasOwnProperty.call(body, snake) || Object.prototype.hasOwnProperty.call(body, camel)
        const rawConcurrency = readField('max_concurrency', 'maxConcurrency')
        const rawRpm = readField('max_rpm', 'maxRpm')
        const rawSessions = body.max_sessions
        const validInteger = (value, min, max) =>
          typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= min && value <= max
        const invalidCreate = (value, min, max) => value !== null && !validInteger(value, min, max)
        if (isCodexVm(vm)) {
          if (
            (explicitConcurrency && invalidCreate(rawConcurrency, 1, 256)) ||
            (explicitRpm && invalidCreate(rawRpm, 0, 1e6)) ||
            (explicitSessions && invalidCreate(rawSessions, 0, 256))
          ) {
            return json(res, 400, {
              ok: false,
              error: {
                code: 'invalid_create_schedule',
                message: 'OpenAI scheduling values must be finite integers in range',
              },
            })
          }
          vm.policy.maxConcurrency =
            explicitConcurrency && rawConcurrency !== null ? rawConcurrency : openaiPolicy.max_concurrency
          vm.policy.concurrencyOverride = explicitConcurrency && rawConcurrency !== null
          vm.policy.maxRpm = explicitRpm && rawRpm !== null ? rawRpm : openaiPolicy.max_rpm
          vm.policy.rpmOverride = explicitRpm && rawRpm !== null
          vm.policy.maxSessions = explicitSessions && rawSessions !== null ? rawSessions : openaiPolicy.max_sessions
          vm.policy.sessionsOverride = explicitSessions && rawSessions !== null
        } else {
          if (
            (explicitConcurrency && invalidCreate(rawConcurrency, 0, 256)) ||
            (explicitRpm && invalidCreate(rawRpm, 0, 1e6)) ||
            explicitSessions
          ) {
            return json(res, 400, {
              ok: false,
              error: {
                code: 'invalid_create_schedule',
                message: 'Claude scheduling values are invalid or unsupported',
              },
            })
          }
          vm.policy.maxConcurrency = explicitConcurrency
            ? rawConcurrency
            : Number(ctx.routingConfig?.concurrency?.default_max_per_account ?? 2)
          vm.policy.concurrencyOverride = explicitConcurrency
          vm.policy.maxRpm = explicitRpm ? rawRpm : Number(ctx.routingConfig?.concurrency?.default_max_rpm ?? 0)
          vm.policy.rpmOverride = explicitRpm
        }
        atomicWriteJson(vmPath, vm, { mode: 0o600 })
        // The record now books this slot's memory itself.
        releasePlacement()
        writeGuestMachineIdFile(cfg.paths.project, id, generated.guest_machine_id)
        let allocated = null
        let proxyError = null
        const wantProxy = body.auto_allocate_proxy === true || startNow || !!pickedProxyId
        // px-local 没有 SOCKS URL，但它是合法出口；不要把它当成"未绑定"。
        const hasExit = (v) => !!(v?.proxy?.url || isLocalEgressProxy(v?.proxy))
        if (wantProxy && !hasExit(vm)) {
          if (pickedProxyId) {
            const bound = proxyPool.bind(pickedProxyId, id)
            if (bound.ok) allocated = bound.proxy
            else proxyError = bound.error || 'proxy_bind_failed'
          } else {
            try {
              allocated = proxyPool.allocateForVm(id, {
                ownerUserId: vm.owner_user_id || null,
                role: ident.role,
              })
            } catch (e) { }
          }
          if (allocated) {
            bindVmProxy(cfg.paths.project, id, proxyPool.getProxyForVm(id))
            adoptVmProxyBinding(vm, getVm(cfg.paths.project, id))
          }
        }
        // vm is written again below; carry the exit's zone so that write keeps it.
        const zoned = await fillTimezoneFromExit(id)
        if (zoned?.applied) {
          vm.timezone = zoned.timezone
          vm.timezone_source = 'proxy_geo'
          if (vm.fingerprint && typeof vm.fingerprint === 'object') vm.fingerprint.timezone = zoned.timezone
        }
        let startError = null
        try {
          seedFreshCliHome(cfg.paths.project, vm, { routing: ctx.routingConfig })
        } catch (error) {
          const code = /^[a-z0-9_]+$/i.test(error.code || '') ? error.code : 'vm_init_failed'
          startError = `虚拟机初始化失败（${code}）`
          patchVmRecord(cfg.paths.project, id, { status: 'error' })
          markUnschedulable(cfg.paths.project, id, 'runtime_start_failed', { message: startError })
        }
        if (!startError && body.activate === true) {
          try {
            activateVmSlot(id)
          } catch (e) { }
        }
        if (!startError && startNow && hasExit(vm)) {
          let boot
          try {
            boot = await startSlotReady(vm, cfg.paths.project, {
              routing: ctx.routingConfig,
            })
          } catch (e) {
            boot = { ok: false, error: String(e?.message || e) }
          }
          if (!boot.ok) {
            // Slot JSON is already on disk. 500 here makes the console treat
            // create as a no-op, so the new row never refetches into the list.
            patchVmRecord(cfg.paths.project, id, { status: 'error' })
            markUnschedulable(cfg.paths.project, id, 'runtime_start_failed', {
              message: String(boot.error || 'runtime start failed').slice(0, 240),
            })
            startError = boot.error || 'runtime start failed'
          } else {
            patchVmRecord(cfg.paths.project, id, { status: 'running' })
          }
        } else if (!startError && startNow) {
          patchVmRecord(cfg.paths.project, id, { status: 'stopped' })
        }
        const saved = getVm(cfg.paths.project, id) || vm
        return json(
          res,
          200,
          panel.ok({
            vm: panel.publicVmBootView(summarizeVm(saved, cfg.paths.project, ctx.routingConfig)),
            allocated_proxy: panel.publicAllocatedProxy(proxyPool, allocated, {
              nodeId: saved.node_id || nodeId || null,
              role: ident.role,
              nodes: clusterNodesOf(ctx),
            }),
            ...(placement ? { placement } : {}),
            ...(startError ? { start_error: startError } : {}),
            ...(proxyError ? { proxy_error: proxyError } : {}),
          }),
        )
      }
      // POST /api/panel/vms/:id/start
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/start$/.test(p)) {
        const id = p.split('/')[4]
        const started = await withVmLock(path.join(cfg.paths.project, 'vms', `${id}.json`), async () => {
          const result = await powerOnSlot({
            projectRoot: cfg.paths.project,
            id,
            proxyPool,
            routing: ctx.routingConfig,
            fillTimezone: fillTimezoneFromExit,
            by: 'start',
          })
          return result
        })
        if (!started.ok) {
          return json(res, started.status, { ok: false, error: { code: started.code, message: started.error } })
        }
        const { vm, bound, boot } = started
        return json(
          res,
          200,
          panel.ok({
            vm: panel.publicVmBootView(summarizeVm(vm, cfg.paths.project, ctx.routingConfig)),
            allocated_proxy: panel.publicAllocatedProxy(proxyPool, bound, {
              nodeId: vm.node_id || null,
              role: panelIdentity(req).role,
              nodes: clusterNodesOf(ctx),
            }),
            runtime: panel.publicRuntimeView(vm.runtime) || GATEWAY_CAPABILITIES.runtime,
            kernel: GATEWAY_CAPABILITIES.kernel,
            boot: panel.publicSlotBoot(boot),
          }),
        )
      }
      // GET /api/panel/vms/:id/diagnose — read-only check of every service the slot hop needs
      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/diagnose$/.test(p)) {
        const vm = getVm(cfg.paths.project, p.split('/')[4])
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found' } })
        const diagnosis = await diagnoseSlotServices(vm, {
          projectRoot: cfg.paths.project,
          routing: ctx.routingConfig,
          watchdog: ctx.kernelWatchdog,
          internal: panelIdentity(req).role === 'admin',
        })
        return json(res, 200, panel.ok(diagnosis))
      }
      // POST /api/panel/vms/:id/recover — power cycle (stop → start) plus a fresh diagnosis
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/recover$/.test(p)) {
        const id = p.split('/')[4]
        const recovered = await withVmLock(path.join(cfg.paths.project, 'vms', `${id}.json`), async () => {
          const result = await recoverSlot({
            projectRoot: cfg.paths.project,
            id,
            proxyPool,
            routing: ctx.routingConfig,
            fillTimezone: fillTimezoneFromExit,
            watchdog: ctx.kernelWatchdog,
            poolScheduler: ctx.poolScheduler,
            internal: panelIdentity(req).role === 'admin',
            ops: ctx.kernelRecoveryOps,
          })
          // Recovery returns outer ok even when a boot/readiness/diagnosis step failed.
          if (result.ok && result.report?.ok === true) {
            panel.resetVmCircuit({ cfg, poolScheduler: ctx.poolScheduler, id })
          }
          return result
        })
        if (!recovered.ok) {
          return json(res, recovered.status, { ok: false, error: { code: recovered.code, message: recovered.error } })
        }
        return json(res, 200, panel.ok(recovered.report))
      }
      // POST /api/panel/vms/:id/stop
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/stop$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        return await withVmLock(vmPath, async () => {
          if (!fs.existsSync(vmPath)) return json(res, 404, { ok: false, error: { message: 'vm not found' } })
          const vm = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          const halt = await stopSlot(vm)
          if (!halt.ok) return json(res, 500, { ok: false, error: { message: halt.error || 'runtime stop failed' } })
          vm.status = 'stopped'
          migrateScheduleRecord(vm)
          applyScheduleOff(vm, true, { reason: 'stopped' })
          atomicWriteJson(vmPath, vm, { mode: 0o600 })
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
              runtime: panel.publicRuntimeView(vm.runtime) || GATEWAY_CAPABILITIES.runtime,
              kernel: GATEWAY_CAPABILITIES.kernel,
              halt: panel.publicSlotBoot(halt),
            }),
          )
        })
      }

      // POST /api/panel/vms/import
      // workflow: create VM → allocate proxy → start guest/CLI → exchange in guest → import
      if (req.method === 'POST' && p === '/api/panel/vms/import') {
        const body = await readBody(req, 1024 * 1024)
        const sessionKey = body.sessionKey || body.session_key || body.sid || ''
        const accessToken = body.access_token || body.token || ''
        const apiKeyRaw = body.api_key || body.apiKey || ''
        const requestedType = body.type || body.credential_mode || body.scope || ''
        const vmId = body.vm_id || body.id || null
        const exportDoc = body.sub2api || body.account || body
        try {
          if (!vmId) {
            return json(res, 400, { ok: false, error: { message: 'vm_id required (先创建虚拟机)' } })
          }
          const vmPath = path.join(cfg.paths.project, 'vms', `${vmId}.json`)
          if (!fs.existsSync(vmPath) || userMissesVmId(req, cfg.paths.project, vmId)) {
            return json(res, 404, { ok: false, error: { message: 'vm not found, 请先创建种子虚拟机' } })
          }
          const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
          existing.id = existing.id || vmId
          if (isCodexVm(existing)) {
            const parsed = parseCodexImportPayload(body)
            if (!parsed.ok) {
              return json(res, 400, {
                ok: false,
                error: { code: parsed.error || 'invalid_codex_credential', message: parsed.message },
              })
            }
            const account = { ...parsed.account }
            if (!account.access_token && account.refresh_token) {
              const slotProxy = requireSlotProxy(existing, body)
              if (!slotProxy.ok) {
                return json(res, slotProxy.status, {
                  ok: false,
                  error: { code: 'proxy_required', message: slotProxy.message },
                })
              }
              const tok = await refreshCodexAccessToken({
                refreshToken: account.refresh_token,
                proxyUrl: slotProxy.proxyUrl,
              })
              if (!tok.ok) {
                return json(res, 502, {
                  ok: false,
                  error: {
                    code: tok.error || 'refresh_failed',
                    message: 'Refresh Token 换票失败，请检查 RT 或改用 OAuth / 账号文件。',
                  },
                })
              }
              account.access_token = tok.access_token
              account.refresh_token = tok.refresh_token || account.refresh_token
              account.id_token = tok.id_token || account.id_token
              account.expires_at = tok.expires_at || account.expires_at
            }
            const committed = await commitImportedCodexVm({
              cfg,
              vmPath,
              existing,
              account,
              catalogClientVersion: ctx.routingConfig.codex?.catalog_client_version,
              routingConfig: ctx.routingConfig,
            })
            return json(res, 200, panel.ok(committed))
          }

          const slotProxy = requireSlotProxy(existing, body)
          const wantsApiKey =
            looksLikeConsoleApiKey(apiKeyRaw || sessionKey || accessToken) ||
            String(requestedType).toLowerCase() === 'apikey' ||
            String(requestedType).toLowerCase() === 'console'
          if ((sessionKey || wantsApiKey) && !slotProxy.ok) {
            return json(res, slotProxy.status, { ok: false, error: { message: slotProxy.message } })
          }
          const proxyUrl = slotProxy.proxyUrl
          let oauth = null
          let oauthFromVm = false
          if (wantsApiKey) {
            const apiKey = String(apiKeyRaw || sessionKey || accessToken).trim()
            if (!looksLikeConsoleApiKey(apiKey)) {
              return json(res, 400, { ok: false, error: { message: '需要 sk-ant-api03-… Console API Key' } })
            }
            oauth = {
              type: 'apikey',
              mode: 'apikey',
              api_key: apiKey,
              access_token: apiKey,
              base_url: body.base_url || body.baseUrl || 'https://api.anthropic.com',
              source: 'console-api-key',
              auth_scheme: body.auth_scheme || body.authScheme,
            }
          } else if (sessionKey) {
            const inference =
              String(requestedType).toLowerCase() === 'inference' ||
              String(requestedType).toLowerCase() === 'setup-token' ||
              String(requestedType).toLowerCase() === 'setup_token' ||
              String(body.scope || '').toLowerCase() === 'inference'
            oauth = await sessionKeyToOAuth(String(sessionKey).trim(), {
              scope: inference ? 'inference' : 'full',
              exec: slotExec(cfg.paths.project, existing),
              projectRoot: cfg.paths.project,
              routing: ctx.routingConfig,
              proxyPool,
            })
            oauthFromVm = true
            if (inference) {
              oauth.type = 'setup-token'
              oauth.mode = 'setup-token'
              oauth.oauth_registration = 'console'
            }
          } else if (isSub2apiAccountExport(exportDoc)) {
            oauth = sub2apiAccountToOauth(exportDoc, existing)
          } else if (accessToken) {
            const inference =
              String(requestedType).toLowerCase() === 'inference' ||
              String(requestedType).toLowerCase() === 'setup-token' ||
              String(requestedType).toLowerCase() === 'setup_token' ||
              String(body.scope || '').toLowerCase() === 'inference'
            oauth = {
              access_token: String(accessToken).trim(),
              refresh_token: body.refresh_token || null,
              expires_at: body.expires_at || null,
              email: body.email || null,
              account_uuid: body.account_uuid || null,
              org_uuid: body.org_uuid || null,
              scope: body.scope || (inference ? 'user:inference' : null),
              source: body.source || (inference ? 'claude-setup-token' : 'access-token'),
            }
            if (looksLikeOfficialSetupToken(accessToken) || (inference && !String(body.refresh_token || '').trim())) {
              oauth.type = 'official-setup-token'
              oauth.mode = 'official-setup-token'
              oauth.refresh_token = ''
              oauth.scope = 'user:inference'
              oauth.source = body.source || 'claude-setup-token'
              if (!oauth.expires_at) oauth.expires_at = Date.now() + 365 * 24 * 60 * 60 * 1000
            } else if (inference) {
              oauth.type = 'setup-token'
              oauth.mode = 'setup-token'
            }
          } else {
            return json(res, 400, { ok: false, error: { message: 'sessionKey or access_token required' } })
          }
          if (body.auth_scheme || body.authScheme) oauth.auth_scheme = body.auth_scheme || body.authScheme
          if (oauth.access_token && !wantsApiKey && !oauthFromVm) {
            oauth = enrichOauthIdentity(oauth)
          }
          const committed = await commitImportedOauth({
            vmId,
            vmPath,
            existing,
            oauth,
            source: oauth.source || 'sessionKey-cookie-auth',
            name: body.name,
          })
          if (!committed.ok) {
            return json(res, committed.status || 502, { ok: false, error: committed.error })
          }
          // A pasted token / API key is stored as-is, so a typo or a dead token used to
          // "import fine" and leave a schedulable slot that 401s every request. Send one
          // tiny test message through the slot; an auth rejection undoes the import.
          // (OAuth link / cookie / terminal logins are verified by the official exchange.)
          let verifyWarning = null
          if (wantsApiKey || (accessToken && !sessionKey)) {
            const check = await runVmTestChat({
              projectRoot: cfg.paths.project,
              vmId,
              prompt: 'Reply with: ok',
              timeoutMs: 90_000,
              baseUrl: `http://127.0.0.1:${cfg.port}`,
              apiKey: cfg.api_key,
              accountQuota,
            }).catch((e) => ({ ok: false, status: 0, error: { message: String(e?.message || e) } }))
            const status = Number(check?.status || check?.error?.status || 0)
            const code = String(check?.error?.code || '')
            if (!check?.ok && (status === 401 || status === 403 || /auth|unauthorized|invalid_api_key|revoked/i.test(code))) {
              const detail = check?.error?.upstream_message || check?.error?.message || `HTTP ${status}`
              markVmRefreshError(vmPath, { status, error: { code: 'oauth_revoked', message: detail } })
              return json(res, 400, {
                ok: false,
                error: {
                  code: 'credential_rejected',
                  message: `凭据无效：官方拒绝了这个${wantsApiKey ? ' API Key' : ' token'}（${detail}）。请检查是否完整、是否已失效后重新导入`,
                },
              })
            }
            if (!check?.ok) verifyWarning = check?.error?.message || '测试请求未完成'
          }
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(existing, cfg.paths.project, ctx.routingConfig),
              ...(verifyWarning ? { verify_warning: `已导入，但测试请求没有成功：${verifyWarning}` } : {}),
              proxy_used: !!proxyUrl,
              oauth_email: existing.claude.email,
              has_refresh: existing.claude.has_refresh,
              ...(committed.telemetry_error ? { telemetry_error: committed.telemetry_error } : {}),
            }),
          )
        } catch (e) {
          const fail = panelImportErrorPayload(e)
          return json(res, fail.status, { ok: false, error: fail.error })
        }
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/generate-auth-url$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found, 请先创建种子虚拟机' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id
        const body = await readBody(req, 8 * 1024)
        const slotProxy = requireSlotProxy(existing, body)
        if (!slotProxy.ok) {
          return json(res, slotProxy.status, {
            ok: false,
            error: { code: 'proxy_required', message: slotProxy.message },
          })
        }
        try {
          if (isCodexVm(existing)) {
            const generated = generateCodexAuthUrl({
              vmId: id,
              proxyUrl: slotProxy.proxyUrl,
              installationId: existing.device_id || existing.codex?.installation_id,
            })
            const px = existing.proxy || {}
            return json(
              res,
              200,
              panel.ok({
                ...generated,
                proxy_hint: slotProxyHint(px, proxyPool?.labelOf(px.id)),
              }),
            )
          }
          const flavor = body.flavor || body.type || 'cai'
          if (normalizeOauthFlavor(flavor) === AUTH_LOGIN_FLAVOR) {
            return json(res, 409, {
              ok: false,
              error: { code: 'native_login_required', message: '请使用 Claude Code 授权终端生成链接' },
            })
          }
          const generated = generateAuthUrl({ vmId: id, proxyUrl: slotProxy.proxyUrl, flavor })
          const px = existing.proxy || {}
          return json(
            res,
            200,
            panel.ok({
              ...generated,
              proxy_hint: slotProxyHint(px, proxyPool?.labelOf(px.id)),
            }),
          )
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: { code: e.code || 'generate_auth_url_failed', message: String(e.message || e).slice(0, 240) },
          })
        }
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/oauth\/setup-token-session$/.test(p)) {
        const id = p.split('/')[4]
        const session = readSetupTokenSession(cfg.paths.project, id)
        if (!session?.auth_url || session.expired || !session.alive) {
          return json(res, 200, panel.ok({ active: false, vm_id: id }))
        }
        return json(
          res,
          200,
          panel.ok({
            active: true,
            session_id: session.session_id,
            auth_url: session.auth_url,
            expires_at: session.expires_at,
            vm_id: id,
            flavor: SETUP_TOKEN_FLAVOR,
            source: session.source,
            status: session.status,
            error: session.error || null,
            retryable: true,
          }),
        )
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/setup-token-session$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'vm not found, 请先创建种子虚拟机' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id
        const body = await readBody(req, 8 * 1024)
        const slotProxy = requireSlotProxy(existing, body)
        if (!slotProxy.ok) {
          return json(res, slotProxy.status, {
            ok: false,
            error: { code: 'proxy_required', message: slotProxy.message },
          })
        }
        try {
          const session = await startClaudeSetupTokenSession({
            vm: existing,
            projectRoot: cfg.paths.project,
            force: body.force === true,
          })
          const px = existing.proxy || {}
          return json(
            res,
            200,
            panel.ok({
              ...session,
              proxy_hint: slotProxyHint(px, proxyPool?.labelOf(px.id)),
            }),
          )
        } catch (e) {
          return json(res, e.code === 'setup_token_native_unsupported' ? 409 : 502, {
            ok: false,
            error: { code: e.code || 'setup_token_session_failed', message: String(e.message || e).slice(0, 240) },
          })
        }
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/exchange-code$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found, 请先创建种子虚拟机' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id
        const body = await readBody(req, 16 * 1024)
        const slotProxy = requireSlotProxy(existing, body)
        if (!slotProxy.ok) {
          return json(res, slotProxy.status, {
            ok: false,
            error: { code: 'proxy_required', message: slotProxy.message },
          })
        }
        try {
          if (isCodexVm(existing)) {
            const oauth = await exchangeCodexAuthCode({
              sessionId: body.session_id || body.sessionId,
              code: body.code || body.auth_code || body.callback || body.callback_url,
              vm: existing,
              proxyPool,
              vmId: id,
            })
            const committed = await commitImportedCodexVm({
              cfg,
              vmPath,
              existing,
              catalogClientVersion: ctx.routingConfig.codex?.catalog_client_version,
              routingConfig: ctx.routingConfig,
              account: {
                access_token: oauth.access_token,
                refresh_token: oauth.refresh_token,
                id_token: oauth.id_token,
                expires_at: oauth.expires_at,
              },
            })
            return json(res, 200, panel.ok({ ...committed, source: oauth.source, flavor: 'codex' }))
          }
          const code = body.code || body.auth_code || ''
          const flavor = body.flavor || body.type || ''
          const sessionKey = String(body.session_id || body.sessionId || '')
          let oauth
          let oauthFromVm = false
          if (normalizeOauthFlavor(flavor) === AUTH_LOGIN_FLAVOR || /^native-[a-f0-9]{32}$/.test(sessionKey)) {
            return json(res, 409, {
              ok: false,
              error: { code: 'native_login_required', message: '请在 Claude Code 授权终端提交回调' },
            })
          }
          if (looksLikeOfficialSetupToken(code)) {
            oauth = await completeClaudeSetupToken({
              projectRoot: cfg.paths.project,
              vmId: id,
              sessionId: sessionKey,
              code,
            })
          } else if (normalizeOauthFlavor(flavor) === 'setup_token' && readSetupTokenSession(cfg.paths.project, id)?.session_id) {
            oauth = await completeClaudeSetupToken({
              projectRoot: cfg.paths.project,
              vmId: id,
              sessionId: sessionKey,
              code,
            })
          } else {
            oauthFromVm = true
            oauth = await exchangeAuthCode({
              sessionId: sessionKey,
              code,
              vmId: id,
              exec: slotExec(cfg.paths.project, existing),
              projectRoot: cfg.paths.project,
              routing: ctx.routingConfig,
              proxyPool,
            })
          }
          // The paste-code mint is the CLI's own setup token: inference-only,
          // one year, no refresh. That is `official-setup-token`; the converted
          // setup-token mode is the one that still carries a refresh token.
          const mintedSetupToken =
            (normalizeOauthFlavor(flavor) === 'setup_token' ||
              oauth.flavor === 'setup_token' ||
              oauth.flavor === 'setup-token') &&
            !String(oauth.refresh_token || '').trim()
          if (looksLikeOfficialSetupToken(code) || oauth.flavor === SETUP_TOKEN_FLAVOR || mintedSetupToken) {
            oauth.type = 'official-setup-token'
            oauth.mode = 'official-setup-token'
          } else if (
            normalizeOauthFlavor(flavor) === 'setup_token' ||
            oauth.flavor === 'setup_token' ||
            oauth.flavor === 'setup-token'
          ) {
            oauth.type = 'setup-token'
            oauth.mode = 'setup-token'
          }
          if (body.auth_scheme || body.authScheme) oauth.auth_scheme = body.auth_scheme || body.authScheme
          if (oauth.access_token && !oauthFromVm) {
            oauth = enrichOauthIdentity(oauth)
          }
          const committed = await commitImportedOauth({
            vmId: id,
            vmPath,
            existing,
            oauth,
            source: oauth.source || 'oauth-auth-url',
            name: body.name,
          })
          if (!committed.ok) {
            return json(res, committed.status || 502, { ok: false, error: committed.error })
          }
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(existing, cfg.paths.project, ctx.routingConfig),
              proxy_used: !!slotProxy.proxyUrl,
              oauth_email: existing.claude?.email,
              has_refresh: existing.claude?.has_refresh,
              ...(committed.telemetry_error ? { telemetry_error: committed.telemetry_error } : {}),
              source: oauth.source || 'oauth-auth-url',
              flavor: oauth.flavor || null,
            }),
          )
        } catch (e) {
          if (e.code === 'session_expired' || e.code === 'session_vm_mismatch' || e.code === 'code_required') {
            return json(res, 400, {
              ok: false,
              error: { code: e.code, message: String(e.message || e).slice(0, 240) },
            })
          }
          // An exchange failure carries an upstream class — throttled (429),
          // blocked exit, refused origin — so report it like the cookie import
          // does instead of flattening every one of them into a 502.
          const failure = panelImportErrorPayload(e)
          return json(res, failure.status === 500 ? 502 : failure.status, { ok: false, error: failure.error })
        }
      }

      if (req.method === 'GET' && /^\/api\/panel\/vms\/[^/]+\/oauth\/credential$/.test(p)) {
        const id = p.split('/')[4]
        const vm = getVm(cfg.paths.project, id)
        if (!vm) return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        const homeDir = path.join(cfg.paths.project, 'vms', id, 'cli-home')
        const cred = readWorkerCredentialFile(homeDir)
        return json(
          res,
          200,
          panel.ok({
            vm_id: id,
            has_token: !!(cred?.access_token || cred?.refresh_token || cred?.api_key),
            source: cred ? 'slot-credentials.json' : null,
            export: oauthToSub2apiExport(
              {
                ...vm,
                email: vm.email || vm.claude?.email,
                account_uuid: vm.account_uuid || vm.claude?.account_uuid,
                org_uuid: vm.org_uuid || vm.claude?.org_uuid,
                max_concurrency: vm.max_concurrency ?? vm.policy?.maxConcurrency,
              },
              cred || {},
            ),
          }),
        )
      }
      if (req.method === 'PUT' && /^\/api\/panel\/vms\/[^/]+\/oauth\/credential$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id
        const body = await readBody(req, 256 * 1024)
        const oauth = parseCredentialEdit(body)
        if (!oauth?.access_token && !oauth?.refresh_token && !oauth?.api_key) {
          return json(res, 400, {
            ok: false,
            error: { code: 'credential_required', message: '账号 JSON 需要 access_token、refresh_token 或 api_key' },
          })
        }
        const committed = await commitImportedOauth({
          vmId: id,
          vmPath,
          existing,
          oauth,
          source: oauth.source || 'sub2api-account-export',
        })
        if (!committed.ok) {
          return json(res, committed.status || 502, { ok: false, error: committed.error })
        }
        try {
          invalidateLiveCredentialCache()
        } catch { }
        return json(
          res,
          200,
          panel.ok({
            vm: summarizeVm(existing, cfg.paths.project, ctx.routingConfig),
            oauth_email: existing.claude?.email || null,
            has_refresh: existing.claude?.has_refresh,
            ...(committed.telemetry_error ? { telemetry_error: committed.telemetry_error } : {}),
          }),
        )
      }
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/to-setup-token$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        const existing = JSON.parse(fs.readFileSync(vmPath, 'utf8'))
        existing.id = existing.id || id
        if (isCodexVm(existing)) {
          return json(res, 409, {
            ok: false,
            error: {
              code: 'credential_kind_mismatch',
              message: 'Codex 槽不能转为 Claude Setup Token',
            },
          })
        }
        const homeDir = path.join(cfg.paths.project, 'vms', id, 'cli-home')
        const cred = readWorkerCredentialFile(homeDir)
        if (isApiKeyMode(existing.claude?.mode) || isApiKeyMode(cred?.type || cred?.mode)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'credential_kind_mismatch', message: 'Console API Key 不能转为 Setup Token' },
          })
        }
        if (isOfficialSetupTokenMode(existing.claude?.mode) || isOfficialSetupTokenMode(cred?.type || cred?.mode)) {
          return json(res, 400, {
            ok: false,
            error: {
              code: 'credential_kind_mismatch',
              message: '官方 Setup Token 只有 inference，不能转为完整 Setup Token',
            },
          })
        }
        if (isSetupTokenMode(existing.claude?.mode) || isSetupTokenMode(cred?.type || cred?.mode)) {
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(existing, cfg.paths.project, ctx.routingConfig),
              oauth_email: existing.claude?.email || null,
              has_refresh: existing.claude?.has_refresh,
            }),
          )
        }
        let oauth
        try {
          oauth = liveOauthToSetupToken(cred || {})
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: { code: e.code || 'credential_required', message: String(e.message || e).slice(0, 240) },
          })
        }
        const committed = await commitImportedOauth({
          vmId: id,
          vmPath,
          existing,
          oauth,
          source: 'oauth-to-setup-token',
        })
        if (!committed.ok) {
          return json(res, committed.status || 502, { ok: false, error: committed.error })
        }
        try {
          invalidateLiveCredentialCache()
        } catch { }
        return json(
          res,
          200,
          panel.ok({
            vm: summarizeVm(existing, cfg.paths.project, ctx.routingConfig),
            oauth_email: existing.claude?.email || null,
            has_refresh: existing.claude?.has_refresh,
            ...(committed.telemetry_error ? { telemetry_error: committed.telemetry_error } : {}),
          }),
        )
      }

      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/oauth\/refresh$/.test(p)) {
        const id = p.split('/')[4]
        const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
        if (!fs.existsSync(vmPath)) {
          return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
        }
        const vm = getVm(cfg.paths.project, id)
        // Codex / Antigravity on their own CLI: the CLI renews its sign-in itself;
        // refreshing it from here would leave the CLI's copy dead.
        const cliAgent = slotAgent(vm)
        // Codex: the slot worker renews the CLI's own sign-in (and writes it
        // back to auth.json), the only safe place: its refresh token is single use
        if (cliAgent === 'codex' && !readCodexAccounts(cfg.paths.project, id).length) {
          const tokens = readCodexCliTokens(cfg.paths.project, id)
          if (!tokens) {
            return json(res, 400, { ok: false, error: { code: 'no_credential', message: 'Codex 槽还没有登录' } })
          }
          try {
            const r = await workerJson(slotExec(cfg.paths.project, vm), {
              requestPath: '/internal/v1/codex/token',
              body: { stale: tokens.access_token || '' },
            })
            if (r.status !== 200) {
              return json(res, r.status === 401 ? 401 : 502, {
                ok: false,
                error: { code: r.body?.error?.code || 'refresh_failed', message: r.body?.error?.message || 'Codex 登录续期失败' },
              })
            }
            return json(res, 200, panel.ok({ vm: summarizeVm(getVm(cfg.paths.project, id), cfg.paths.project, ctx.routingConfig), refreshed: true, message: 'Codex 登录已续期（写回槽内 CLI 的 auth.json）' }))
          } catch (err) {
            return json(res, 503, { ok: false, error: { code: 'slot_worker_down', message: `槽位 worker 不可达：${err?.message || err}` } })
          }
        }
        if (cliAgent && !(cliAgent === 'codex' && readCodexAccounts(cfg.paths.project, id).length)) {
          const name = cliAgent === 'agy' ? 'Antigravity' : 'Codex'
          return json(
            res,
            200,
            panel.ok({
              vm: summarizeVm(vm, cfg.paths.project, ctx.routingConfig),
              refreshed: false,
              message: `${name} 的登录由槽内 CLI 自己续期，无需刷新`,
            }),
          )
        }
        if (isCodexVm(vm)) {
          const first = readCodexAccounts(cfg.paths.project, id)[0] || {}
          const refreshToken = String(first.refresh_token || '').trim()
          if (!refreshToken) {
            return json(res, 400, {
              ok: false,
              error: { code: 'credential_mode_unsupported', message: 'GPT 槽没有 refresh_token，请重新导入 OAuth' },
            })
          }
          const tok = await refreshCodexAccessToken({
            refreshToken,
            proxyUrl: hostProxyUrlForVm(vm),
          })
          if (!tok.ok) {
            return json(res, 502, {
              ok: false,
              error: { code: tok.error || 'refresh_failed', message: 'GPT OAuth 刷新失败，请重新导入' },
            })
          }
          upsertCodexAccount(cfg.paths.project, id, {
            access_token: tok.access_token,
            refresh_token: tok.refresh_token,
            id_token: tok.id_token || first.id_token,
            expires_at: tok.expires_at || first.expires_at,
          })
          return json(res, 200, panel.ok({ ok: true, refreshed: true, platform: 'openai' }))
        }
        if (isApiKeyMode(vm?.claude?.mode)) {
          return json(res, 400, {
            ok: false,
            error: { code: 'credential_mode_unsupported', message: 'Console API Key 不能刷新' },
          })
        }
        if (
          isOfficialSetupTokenMode(vm?.claude?.mode) ||
          (isSetupTokenMode(vm?.claude?.mode) && !vm?.claude?.has_refresh)
        ) {
          return json(res, 400, {
            ok: false,
            error: { code: 'credential_mode_unsupported', message: '官方 Setup Token（无 refresh）不能刷新' },
          })
        }
        const data = await refreshWorkerCredentialForVm({
          vmId: id,
          vmPath,
          homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
          vm,
          force: true,
        })
        if (!data.ok) return json(res, 502, { ok: false, error: data.error, data })
        return json(res, 200, panel.ok(data))
      }
      if (req.method === 'GET' && p === '/api/panel/oauth') {
        return json(res, 200, panel.ok(await oauthStatusWithWorker()))
      }

      // POST /api/panel/probe
      if (req.method === 'POST' && p === '/api/panel/probe') {
        const body = await readBody(req, 4096).catch(() => ({}))
        const hop = body?.hop ?? true
        const force = body?.force ?? true
        const result = await panel.buildProbeAll({ cfg, accountQuota, hop, force })
        return json(res, 200, result)
      }
      if (req.method === 'GET' && p === '/api/panel/health-probe') {
        return json(
          res,
          200,
          panel.ok({
            config: ctx.healthMonitor?.getConfig?.() || ctx.routingConfig.health_probe,
            snapshot: ctx.healthMonitor?.getSnapshot?.() || null,
            snapshots: ctx.healthMonitor?.getSnapshots?.() || null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/health-probe') {
        const body = await readBody(req, 4096).catch(() => ({}))
        const platform =
          typeof body?.platform === 'string' && body.platform.trim() ? body.platform.trim().toLowerCase() : 'all'
        const snapshot = await ctx.healthMonitor.runRealProbe({ platform })
        return json(
          res,
          200,
          panel.ok({
            config: ctx.healthMonitor.getConfig(),
            snapshot,
            snapshots: ctx.healthMonitor.getSnapshots?.() || null,
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/usage-probe') {
        return json(
          res,
          200,
          panel.ok({
            config: ctx.usageProbeMonitor?.getConfig?.() || ctx.routingConfig.usage_probe,
            snapshot: ctx.usageProbeMonitor?.getSnapshot?.() || null,
          }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/usage-probe') {
        const snapshot = await ctx.usageProbeMonitor.runOnce()
        return json(
          res,
          200,
          panel.ok({
            config: ctx.usageProbeMonitor.getConfig(),
            snapshot,
          }),
        )
      }
      // GET /api/panel/usage
      if (req.method === 'GET' && p === '/api/panel/usage') {
        return json(res, 200, panel.buildUsage({ accountQuota, cfg, requestLog }))
      }
      // An agy slot's model list is its account's (`agy models` inside the slot);
      // the policy store only keeps the admin's switches for those ids.
      const agyLiveModels = () => {
        const ids = new Map()
        for (const vm of listVms(cfg.paths.project)) {
          if (!isAgyVm(vm) || !vm.has_token) continue
          for (const model of vm.agent_models || []) {
            if (model?.id && !ids.has(model.id)) ids.set(model.id, model)
          }
        }
        return [...ids.values()]
      }
      const agyPayload = () => {
        const live = agyLiveModels()
        const names = new Map(live.map((m) => [agyPublicId(m.id), m.name]))
        const models = live.length
          ? listAgyPolicyModels(live.map((m) => m.id)).map((m) => ({
              ...m,
              display_name: names.get(m.id) || m.display_name || m.id,
            }))
          : listAgyPolicyModels()
        return { policy: agyPolicyView(live), models, effective: models.filter((m) => isAgyModelEnabled(m.id)), platform: 'agy' }
      }

      // GET /api/panel/models
      if (req.method === 'GET' && p === '/api/panel/models') {
        return json(res, 200, panel.ok(await fetchWorkerModels()))
      }

      if (req.method === 'GET' && p === '/api/panel/model-policy') {
        const platform = String(url.searchParams.get('platform') || '').toLowerCase()
        if (platform === 'openai' || platform === 'gpt' || platform === 'codex') {
          const pol = getGptModelPolicy()
          const models = listGptPolicyModels()
          return json(
            res,
            200,
            panel.ok({
              policy: pol,
              models,
              effective: models,
              image_tools: listImageToolModels(),
              platform: 'openai',
            }),
          )
        }
        if (platform === 'agy' || platform === 'google' || platform === 'antigravity' || platform === 'gemini') {
          return json(res, 200, panel.ok(agyPayload()))
        }
        const pol = getModelPolicy()
        return json(
          res,
          200,
          panel.ok({
            policy: pol,
            models: listPolicyModels(),
            effective: listOfficialModels(),
            platform: 'anthropic',
          }),
        )
      }
      if (req.method === 'PUT' && p === '/api/panel/model-policy') {
        const body = await readBody(req, 2 * 1024 * 1024)
        const platform = String(body.platform || url.searchParams.get('platform') || '').toLowerCase()
        if (platform === 'openai' || platform === 'gpt' || platform === 'codex') {
          const saved = saveGptModelPolicy(body.policy || body)
          const models = listGptPolicyModels()
          return json(
            res,
            200,
            panel.ok({
              policy: saved,
              models,
              effective: models,
              image_tools: listImageToolModels(),
              platform: 'openai',
            }),
          )
        }
        if (platform === 'agy' || platform === 'google' || platform === 'antigravity' || platform === 'gemini') {
          saveAgyModelPolicy(body.policy || body)
          return json(res, 200, panel.ok(agyPayload()))
        }
        const saved = saveModelPolicy(body.policy || body)
        seedModelCatalog()
        syncClaudeKernelConfigs(cfg.paths.project, ctx.routingConfig)
        return json(
          res,
          200,
          panel.ok({
            policy: saved,
            models: listPolicyModels(),
            effective: listOfficialModels(),
            platform: 'anthropic',
          }),
        )
      }
      // POST /api/panel/model-policy/reset
      if (req.method === 'POST' && p === '/api/panel/model-policy/reset') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const platform = String(body.platform || url.searchParams.get('platform') || '').toLowerCase()
        if (platform === 'openai' || platform === 'gpt' || platform === 'codex') {
          const saved = resetGptModelPolicy()
          const models = listGptPolicyModels()
          return json(
            res,
            200,
            panel.ok({
              policy: saved,
              models,
              effective: models,
              image_tools: listImageToolModels(),
              platform: 'openai',
            }),
          )
        }
        if (platform === 'agy' || platform === 'google' || platform === 'antigravity' || platform === 'gemini') {
          resetAgyModelPolicy()
          return json(res, 200, panel.ok(agyPayload()))
        }
        const saved = resetModelPolicy()
        seedModelCatalog()
        syncClaudeKernelConfigs(cfg.paths.project, ctx.routingConfig)
        return json(
          res,
          200,
          panel.ok({
            policy: saved,
            models: listPolicyModels(),
            effective: listOfficialModels(),
            platform: 'anthropic',
          }),
        )
      }
      // POST /api/panel/model-policy/sync-worker — live Anthropic /v1/models through a Claude OAuth slot
      if (req.method === 'POST' && p === '/api/panel/model-policy/sync-worker') {
        const status = await syncClaudeCatalog({ projectRoot: cfg.paths.project })
        if (status.status !== 'ok') {
          const message =
            status.error === 'no_claude_slot'
              ? '没有可用的 Claude 槽位，请先登录一个 Claude 账号'
              : status.status === 'skipped'
                ? '本次同步被跳过，请稍后再试'
                : `同步 Claude 模型目录失败：${status.error || '未知错误'}`
          return json(res, status.status === 'skipped' ? 400 : 502, {
            ok: false,
            error: { code: status.error, message },
            data: { synced: 0, catalog_sync: readCatalogSync() },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            policy: getModelPolicy(),
            models: listPolicyModels(),
            effective: listOfficialModels(),
            synced: status.added.length,
            added: status.added,
            catalog_sync: readCatalogSync(),
          }),
        )
      }
      // POST /api/panel/model-policy/sync-codex — ChatGPT GPT catalog via a Codex OAuth slot
      // GET /api/panel/pricing — effective price catalog for the pricing tab
      if (req.method === 'GET' && p === '/api/panel/pricing') {
        // agy 模型来自账号，不在 Claude / GPT 策略里：把它们的 id 带上才能定价
        const agyIds = listVms(cfg.paths.project)
          .filter((vm) => isAgyVm(vm))
          .flatMap((vm) => (vm.agent_models || []).map((m) => m.id))
        return json(res, 200, panel.ok(buildPricing({ requestLog, agyIds })))
      }
      // PUT /api/panel/pricing/overrides { key, price|null }
      if (req.method === 'PUT' && p === '/api/panel/pricing/overrides') {
        const body = await readBody(req, 256 * 1024)
        const saved = setPriceOverride(String(body?.key || ''), body?.price ?? null)
        if (!saved.ok) {
          return json(res, 400, { ok: false, error: { code: 'invalid_price', message: saved.error } })
        }
        return json(res, 200, panel.ok({ ok: true, overrides: listPriceOverrides() }))
      }
      // PUT /api/panel/pricing/source { source: 'basellm' | 'models.dev' } — which public source to sync from
      if (req.method === 'PUT' && p === '/api/panel/pricing/source') {
        const body = await readBody(req, 4096)
        const saved = setPriceSyncSource(String(body?.source || ''))
        if (!saved.ok) {
          return json(res, 400, { ok: false, error: { code: 'invalid_source', message: saved.error } })
        }
        return json(res, 200, panel.ok({ source: saved.source, models_dev: getModelsDevStatus() }))
      }
      // POST /api/panel/pricing/sync { source? } — pull the supported models' prices now
      if (req.method === 'POST' && p === '/api/panel/pricing/sync') {
        const body = await readBody(req, 4096).catch(() => ({}))
        return json(res, 200, panel.ok({ models_dev: await syncPrices({ source: body?.source }) }))
      }
      // POST /api/panel/pricing/reprice { since, until } — recompute stored costs with current prices
      if (req.method === 'POST' && p === '/api/panel/pricing/reprice') {
        const body = await readBody(req, 8192)
        const since = Date.parse(body?.since || '')
        const until = Date.parse(body?.until || '')
        if (!Number.isFinite(since) || !Number.isFinite(until) || since >= until) {
          return json(res, 400, {
            ok: false,
            error: { code: 'invalid_range', message: 'since/until must be ISO times with since < until' },
          })
        }
        const result = requestLog.repo.repriceRange({
          since: new Date(since).toISOString(),
          until: new Date(until).toISOString(),
        })
        // Repriced rows can be older than the aggregator's incremental window.
        requestDashboardBackfill()
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && p === '/api/panel/model-policy/sync-codex') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await syncGptCatalog({
          projectRoot: cfg.paths.project,
          vmId: body?.vm_id || body?.vmId || url.searchParams.get('vm_id') || '',
          rotate: true,
          catalogClientVersion:
            body?.catalog_client_version ||
            body?.catalogClientVersion ||
            ctx.routingConfig.codex?.catalog_client_version ||
            'auto',
        })
        if (!result.ok) {
          const status =
            result.error === 'no_codex_slot' ||
              result.error === 'proxy_required' ||
              result.error === 'invalid_request' ||
              result.error === 'invalid_catalog_version'
              ? 400
              : 502
          return json(res, status, {
            ok: false,
            error: { code: result.error, message: result.message || result.error },
            data: {
              vm_id: result.vm_id || null,
              catalog_version: result.catalog_version || null,
              synced: 0,
            },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            policy: getGptModelPolicy(),
            models: listGptPolicyModels(),
            effective: listGptPolicyModels(),
            image_tools: listImageToolModels(),
            platform: 'openai',
            synced: result.synced,
            source: result.source,
            vm_id: result.vm_id,
            catalog_version: result.catalog_version,
            ids: result.ids,
            added: result.added || [],
            catalog_sync: readCatalogSync(),
          }),
        )
      }
      // GET /api/panel/routing
      if (req.method === 'GET' && p === '/api/panel/routing') {
        const routingConfig = {
          ...ctx.routingConfig,
          compatibility: canonicalPersonaCompat(ctx.routingConfig?.compatibility),
        }
        return json(res, 200, panel.buildRouting({ routingConfig, stickyRouter }))
      }
      // GET /api/panel/outbound-profile — read-only outbound reference for the global preset
      if (req.method === 'GET' && p === '/api/panel/outbound-profile') {
        return json(res, 200, panel.ok({ profile: buildOutboundProfile(ctx.routingConfig || {}) }))
      }
      // POST /api/panel/system/context — run the slot CLI's local /context: what a request really carries.
      // Admin only (other roles have an allowlist that does not include it). No model call, no quota.
      if (req.method === 'POST' && p === '/api/panel/system/context') {
        let payload = {}
        try {
          const incoming = await readBody(req)
          if (incoming != null) payload = incoming
        } catch (error) {
          return json(res, Number(error?.status) || 400, {
            ok: false,
            error: { code: error?.code || 'invalid_request', message: error?.message || '请求体无效' },
          })
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return json(res, 400, { ok: false, error: { code: 'invalid_request', message: '请求体必须是对象' } })
        }
        // listVms rows are summaries (no raw `claude` block): pick by summary, then load the record.
        const requested =
          String(payload.vm_id || '').trim() ||
          listVms(cfg.paths.project).find((item) => isClaudeVm(item) && item.has_token && item.status === 'running')
            ?.id ||
          ''
        const vm = requested ? getVm(cfg.paths.project, requested) : null
        const result = await queryNativeContext({
          projectRoot: cfg.paths.project,
          vm,
          model: payload.model || '',
          system: payload.system == null ? '' : payload.system,
        })
        return json(res, result.status, result.body)
      }
      // PUT /api/panel/routing
      if (req.method === 'PUT' && p === '/api/panel/routing') {
        const body = await readBody(req, cfg.limits.max_body_bytes)
        if (body?.compatibility) body.compatibility = canonicalPersonaCompat(body.compatibility)
        const previousRoutingConfig = structuredClone(ctx.routingConfig)
        try {
          validateNotifyRoutingPatch(body)
          if (body?.codex && Object.prototype.hasOwnProperty.call(body.codex, 'quota')) {
            validateOpenAIQuotaPatch(body.codex.quota)
          }
          validateInferenceWebsocketPatch(body)
        } catch (error) {
          if (error instanceof TypeError || error instanceof RangeError) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: error.code || 'invalid_openai_quota',
                message: error.message,
              },
            })
          }
          throw error
        }
        if (body && Object.prototype.hasOwnProperty.call(body, 'vm')) {
          const checked = validateVmConfigPatch(body.vm)
          if (!checked.ok) {
            return json(res, 400, {
              ok: false,
              error: { type: 'invalid_request_error', code: 'invalid_vm_config', message: checked.error },
            })
          }
        }
        const personaProblems = [
          ...panel.validatePersonaRoutingPatch(body),
          ...validateInferenceRoutingPatch(body),
          ...validateTelemetryRoutingPatch(body),
        ]
        if (personaProblems.length) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_persona_template',
              message: personaProblems.join('；'),
              problems: personaProblems,
            },
          })
        }
        const engineRuntime = await prepareInheritedInferenceEngine(body)
        if (!engineRuntime.ok) {
          return json(res, 503, {
            ok: false,
            error: {
              code: engineRuntime.code,
              message: engineRuntime.error,
              failed_vm: engineRuntime.failed_vm,
            },
          })
        }
        const { applied: appliedDuringSwitch, ...publicEngineRuntime } = engineRuntime
        let applied
        try {
          applied = appliedDuringSwitch ?? (await persistRoutingPatch(body))
        } catch (error) {
          restoreRoutingRuntime(previousRoutingConfig)
          return json(res, 503, {
            ok: false,
            error: { code: 'routing_persist_failed', message: String(error?.message || error) },
          })
        }
        return json(
          res,
          200,
          panel.ok({
            ...publicRoutingNotify(ctx.routingConfig),
            applied_concurrency: applied.concurrency,
            applied_rpm: applied.rpm,
            applied_session_slots: applied.session_slots,
            kernel_persona: applied.kernel_persona || null,
            telemetry_sync: applied.telemetry_sync || null,
            inference_runtime: publicEngineRuntime,
          }),
        )
      }
      if (req.method === 'GET' && p === '/api/panel/distill') {
        return json(res, 200, panel.ok(reloadDistill()))
      }
      if (req.method === 'PUT' && p === '/api/panel/distill') {
        const body = await readBody(req, 256 * 1024)
        const problems = validateDistillPatch(body)
        if (problems.length) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_distill_rules',
              message: problems.join('；'),
              problems,
            },
          })
        }
        cfg.distill = saveDistillRules(distillFile(), body)
        return json(res, 200, panel.ok(cfg.distill))
      }
      if (req.method === 'GET' && p === '/api/panel/refusal-guards') {
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'PUT' && p === '/api/panel/refusal-guards') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const patched = applyRefusalGuardPatch(new SettingsRepo(), body || {})
        if (!patched.ok) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_refusal_guard',
              message: patched.problems.join('；'),
            },
          })
        }
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/refusal-guards\/[0-9a-f]{64}$/i.test(p)) {
        const fp = p.split('/').pop()
        const removed = new RefusalGuardsRepo().remove(fp)
        if (!removed) {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'refusal_guard_not_found', message: '指纹不存在' },
          })
        }
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'DELETE' && p === '/api/panel/refusal-guards') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'confirm_required',
              message: '清空拒答缓存须 confirm: true',
            },
          })
        }
        new RefusalGuardsRepo().clear()
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      // ========== 风险审计「惩罚」：按规则封禁 Key（只给管理员，panel-acl 默认拒绝其他角色） ==========
      if (p === '/api/panel/key-penalties' && (req.method === 'GET' || req.method === 'PUT')) {
        if (!keyPenalties) {
          return json(res, 503, {
            ok: false,
            error: { type: 'api_error', code: 'key_penalty_unavailable', message: '惩罚功能未启用' },
          })
        }
        if (req.method === 'PUT') {
          const body = await readBody(req, 64 * 1024).catch(() => null)
          const saved = keyPenalties.saveConfig(body)
          if (!saved.ok) {
            return json(res, 400, {
              ok: false,
              error: {
                type: 'invalid_request_error',
                code: 'invalid_key_penalty_rules',
                message: saved.problems.join('；'),
                problems: saved.problems,
              },
            })
          }
        }
        return json(res, 200, panel.ok(keyPenaltySnapshot()))
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/key-penalties\/[^/]+$/.test(p)) {
        if (!keyPenalties) {
          return json(res, 503, {
            ok: false,
            error: { type: 'api_error', code: 'key_penalty_unavailable', message: '惩罚功能未启用' },
          })
        }
        const keyId = decodeURIComponent(p.split('/')[4] || '')
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const result = keyPenalties.unban(keyId, { resetOffenses: body?.reset_offenses === true })
        if (result === false) {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'key_penalty_not_found', message: '这个 Key 没有惩罚记录' },
          })
        }
        return json(res, 200, panel.ok(keyPenaltySnapshot()))
      }
      // ========== 「Key 用量查询」页的 IP 封禁（输错 Key 计数；只给管理员） ==========
      if (p === '/api/panel/keylogs-ip-guard' && (req.method === 'GET' || req.method === 'DELETE')) {
        if (!keyLogsGuard) {
          return json(res, 503, {
            ok: false,
            error: { type: 'api_error', code: 'keylogs_guard_unavailable', message: 'Key 用量查询页未启用' },
          })
        }
        if (req.method === 'DELETE') {
          const body = await readBody(req, 8 * 1024).catch(() => ({}))
          const ip = String(body?.ip || '').trim()
          if (!ip || !keyLogsGuard.unban(ip)) {
            return json(res, 404, {
              ok: false,
              error: { type: 'not_found_error', code: 'keylogs_ip_not_found', message: '这个 IP 没有记录' },
            })
          }
        }
        return json(
          res,
          200,
          panel.ok({
            items: keyLogsGuard.list(),
            max_fails: KEYLOGS_MAX_FAILS,
            ban_hours: KEYLOGS_BAN_MS / 3600_000,
            window_hours: KEYLOGS_FAIL_WINDOW_MS / 3600_000,
          }),
        )
      }
      if (req.method === 'DELETE' && p === '/api/panel/refusal-session-blocks') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const repo = new RefusalSessionBlocksRepo()
        const sessionId = String(body?.session_id || '').trim()
        if (sessionId) {
          if (!repo.remove(sessionId)) {
            return json(res, 404, {
              ok: false,
              error: { type: 'not_found_error', code: 'refusal_session_not_found', message: '会话不存在' },
            })
          }
          return json(res, 200, panel.ok(refusalGuardSnapshot()))
        }
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'confirm_required',
              message: '清空会话封锁须 confirm: true，或传 session_id',
            },
          })
        }
        repo.clear()
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if ((req.method === 'GET' || req.method === 'DELETE') && /^\/api\/panel\/usage-logs\/[^/]+\/bans$/.test(p)) {
        const requestId = decodeURIComponent(p.split('/')[4] || '')
        const log = requestLog?.repo?.getByRequestId?.(requestId)
        if (!log) {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'request_log_not_found', message: '请求日志不存在' },
          })
        }
        const repos = refusalUnbanRepos()
        const items = planRequestUnban(log, repos)
        const subject = {
          request_id: requestId,
          session_id: log.session_id || null,
          device_id: log.inbound_device_id || null,
          api_key_id: log.api_key_id || null,
        }
        if (req.method === 'GET') return json(res, 200, panel.ok({ ...subject, items }))
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: 'confirm_required', message: '解禁须 confirm: true' },
          })
        }
        const lifted = applyUnban(items, repos)
        return json(res, 200, panel.ok({ ...subject, lifted, items: planRequestUnban(log, repos) }))
      }
      if (req.method === 'DELETE' && p === '/api/panel/refusal-device-blocks') {
        const body = await readBody(req, 8 * 1024).catch(() => ({}))
        const repo = new RefusalDeviceBlocksRepo()
        const deviceId = String(body?.device_id || '').trim()
        if (deviceId) {
          // A device takes along the session strikes it was punished for, and
          // those sessions' permanent blocks: otherwise the caller it was
          // meant to forgive stays stopped by a row the operator never saw.
          const repos = refusalUnbanRepos(repo)
          const lifted = applyUnban(planUnban({ banKeys: [deviceId] }, repos), repos)
          if (!lifted.length) {
            return json(res, 404, {
              ok: false,
              error: { type: 'not_found_error', code: 'refusal_device_not_found', message: 'device 不存在' },
            })
          }
          return json(res, 200, panel.ok({ ...refusalGuardSnapshot(), lifted }))
        }
        if (body?.confirm !== true) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'confirm_required',
              message: '清空 device 封禁须 confirm: true，或传 device_id',
            },
          })
        }
        repo.clear()
        return json(res, 200, panel.ok(refusalGuardSnapshot()))
      }
      if (req.method === 'GET' && p === '/api/panel/protocol-entry') {
        return json(res, 200, panel.ok(requestLog.protocolEntryStats()))
      }
      if (req.method === 'GET' && p === '/api/panel/jev-usage') {
        if (panelIdentity(req).role !== 'admin')
          return json(res, 403, { ok: false, error: { code: 'forbidden', message: '仅管理员可查看审核用量' } })
        try {
          const repo = new JevUsageRepo()
          const page = repo.list(Object.fromEntries(url.searchParams))
          const settings = new SettingsRepo()
          const keys = repo.configuredKeys(publicJevKeys(readJevConfig((key, fallback) => settings.get(key, fallback))))
          return json(
            res,
            200,
            panel.ok({ ...repo.overview(), ...page, keys, storage_errors_since_start: jevUsageStorageErrors() }),
          )
        } catch (error) {
          if (error instanceof TypeError)
            return json(res, 400, {
              ok: false,
              error: { code: 'invalid_jev_usage_query', message: '用量查询参数不正确' },
            })
          throw error
        }
      }
      if (req.method === 'GET' && p === '/api/panel/jev-intercept') {
        return json(res, 200, panel.ok(jevInterceptSnapshot()))
      }
      if (req.method === 'PUT' && p === '/api/panel/jev-intercept') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const patched = applyJevPatch(new SettingsRepo(), body || {})
        if (!patched.ok) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_jev_intercept',
              message: patched.problems.join('；'),
            },
          })
        }
        return json(
          res,
          200,
          panel.ok({ ...patched.config, account_scope: jevScopeInventory(patched.config.account_platform_plans) }),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/jev-intercept/models') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const current = jevInterceptSnapshot()
        const baseUrl = String(body?.base_url || current.base_url || '').trim()
        const typedKey = String(body?.api_key || '').trim()
        const stored = readJevConfig((key, fallback) => new SettingsRepo().get(key, fallback))
        const apiKey = typedKey || stored.api_keys[0] || ''
        try {
          const listed = await listDecisionModels(baseUrl, apiKey, Number(body?.timeout_ms) || current.timeout_ms)
          return json(res, 200, panel.ok({ models: listed.models, url: listed.url }))
        } catch (error) {
          return json(res, 502, {
            ok: false,
            error: {
              type: 'api_error',
              code: error?.code || 'fetch_models_failed',
              message: error?.message || '获取模型失败',
            },
          })
        }
      }
      if (req.method === 'POST' && (p === '/api/panel/jev-intercept/probe' || p === '/api/panel/jev-intercept/quota')) {
        const body = await readBody(req, 16 * 1024).catch(() => ({}))
        const stored = readJevConfig((key, fallback) => new SettingsRepo().get(key, fallback))
        const run = p.endsWith('/quota') ? probePolicyQuota : probePolicyBaseline
        try {
          const result = await run({
            config: stored,
            baseUrl: body?.base_url,
            apiKey: body?.api_key,
            apiKeys: body?.api_keys,
            model: Object.hasOwn(body || {}, 'model') ? body.model : undefined,
            timeoutMs: Number(body?.timeout_ms) || stored.timeout_ms,
          })
          return json(res, 200, panel.ok(result))
        } catch (error) {
          const code = error?.code || (p.endsWith('/quota') ? 'quota_failed' : 'probe_failed')
          return json(res, code === 'base_url_required' ? 400 : 502, {
            ok: false,
            error: {
              type: 'api_error',
              code,
              message: error?.message || '测试失败',
            },
          })
        }
      }
      if (req.method === 'GET' && p === '/api/panel/notify') {
        return json(
          res,
          200,
          panel.ok(
            ctx.notifyMonitor?.getStatus?.() || {
              config: publicNotifyConfig(ctx.routingConfig.notify),
              snapshot: null,
            },
          ),
        )
      }
      if (req.method === 'POST' && p === '/api/panel/notify/check') {
        const body = await readBody(req, 64 * 1024).catch(() => ({}))
        const digest = body?.digest === true
        const result = await ctx.notifyMonitor.runOnce({ send: true, force: false, digest })
        return json(
          res,
          200,
          panel.ok({
            ...(ctx.notifyMonitor.getStatus() || {}),
            events: result?.events || [],
            dispatched: result?.dispatched || [],
          }),
        )
      }
      // 立即发送一次每日套餐到期报告(不影响当天的定时推送)。
      if (req.method === 'POST' && p === '/api/panel/notify/plan-expiry') {
        if (typeof ctx.sendPlanExpiryReport !== 'function') {
          return json(res, 501, { ok: false, error: { code: 'unavailable', message: '到期报告不可用' } })
        }
        const out = await ctx.sendPlanExpiryReport({ force: true })
        if (out.skipped === 'no_channel') {
          return json(res, 400, { ok: false, error: { code: 'no_channel', message: '还没有可用的通知渠道' } })
        }
        if (!out.ok) {
          const detail = (out.results || []).map((r) => `${r.channel}: ${r.error || 'failed'}`).join('; ')
          return json(res, 502, { ok: false, error: { code: 'notify_failed', message: detail || '发送失败' } })
        }
        return json(res, 200, panel.ok(out))
      }
      if (req.method === 'POST' && p === '/api/panel/notify/test') {
        const body = await readBody(req, 64 * 1024)
        const channel = String(body.channel || '').toLowerCase()
        if (!isNotifyChannel(channel)) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'missing_field',
              message: '请选择有效的通知渠道',
              param: 'channel',
            },
          })
        }
        const trial = mergeNotifyConfig(ctx.routingConfig.notify, { [channel]: body[channel] })
        try {
          const result = await sendNotifyTest(trial, channel, {
            baseUrl: cfg.base_url,
            snapshot:
              ctx.notifyMonitor?.getSnapshot?.() ||
              (await panel.snapshotAccountPool({
                cfg,
                accountQuota,
                routingConfig: ctx.routingConfig,
                poolScheduler: ctx.poolScheduler,
                proxyPool,
                requestLog,
              })),
          })
          return json(res, 200, panel.ok(result))
        } catch (e) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'notify_test_failed',
              message: String(e?.message || e).slice(0, 180),
            },
          })
        }
      }
      // ---- Proxy Pool ----
      if (req.method === 'GET' && p === '/api/panel/proxies') {
        const ident = panelIdentity(req)
        const snap = proxyPool.panelSnapshot({
          role: ident.role,
          ownerUserId: ident.role === 'user' ? req.panelUserId : undefined,
          vms: listVms(cfg.paths.project, ctx.routingConfig),
          nodes: clusterNodesOf(ctx),
        })
        if (ident.role !== 'admin') delete snap.config.dns_primary
        return json(res, 200, panel.ok(snap))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/local') {
        const result = proxyPool.ensureLocal()
        if (result.created) await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(result.proxy.id))
        // Enabling local egress on a cluster that already has nodes: each VPS gets its row now.
        proxyPool.syncLocalNodes(clusterNodesOf(ctx).map((node) => node.id))
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/import') {
        const body = await readBody(req, 2 * 1024 * 1024)
        const text = body.text || body.lines || (Array.isArray(body) ? body.join('\n') : '')
        const ident = panelIdentity(req)
        const bindVmId = String(body.bind_vm_id || body.vm_id || '').trim()
        if (bindVmId && userMissesVmId(req, cfg.paths.project, bindVmId)) {
          return json(res, 404, { ok: false, error: { message: 'vm not found' } })
        }
        // Protocol for lines without their own scheme:// prefix. Reject unknown
        // values rather than silently importing them as SOCKS5.
        const defaultScheme =
          body.default_scheme == null || body.default_scheme === '' ? 'socks5' : proxyScheme(body.default_scheme)
        if (!defaultScheme) {
          return json(res, 400, {
            ok: false,
            error: {
              type: 'invalid_request_error',
              code: 'invalid_scheme',
              message: 'default_scheme must be socks5 or http',
            },
          })
        }
        const result = proxyPool.importLines(text, {
          defaultScheme,
          fields: body.proxies || body.entries || null,
          host: body.host,
          port: body.port,
          username: body.username ?? body.user,
          password: body.password ?? body.pass,
          ownerUserId: ident.role === 'user' ? req.panelUserId : normalizeOwnerId(body.owner_user_id),
        })
        let bound = null
        let worker = null
        let timezone = null
        if (bindVmId && result.items?.[0]?.id) {
          const bind = proxyPool.bind(result.items[0].id, bindVmId)
          if (bind.ok) {
            bindVmProxy(cfg.paths.project, bindVmId, proxyPool.getProxyForVm(bindVmId))
            bound = bind.proxy
            // Before the reload: the worker reads vm.timezone when it starts.
            timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, bindVmId, {
              proxyId: result.items[0].id,
            })
            const vm = getVm(cfg.paths.project, bindVmId)
            if (vm?.status === 'running') {
              setScheduleHold(cfg.paths.project, bindVmId, HOLD_MAINTENANCE, { tag: 'proxy_rebind_worker_reload' })
              worker = await reloadSlotReady(getVm(cfg.paths.project, bindVmId), cfg.paths.project, {
                routing: ctx.routingConfig,
              })
              if (worker.ok) restoreSchedulableIfReady(bindVmId, { by: 'proxy_rebind' })
            }
          }
        }
        return json(res, 200, panel.ok({ ...result, bound, worker, timezone }))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/geo') {
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await proxyPool.detectGeoAll({
          onlyEnabled: body?.only_enabled !== false,
          force: body?.force === true,
        })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && p === '/api/panel/proxies/probe') {
        const result = await proxyPool.probeAll({ onlyEnabled: true })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'GET' && p === '/api/panel/proxies/config') {
        const config = proxyPool.snapshot().config
        if (panelIdentity(req).role !== 'admin') delete config.dns_primary
        return json(res, 200, panel.ok(config))
      }
      if (req.method === 'PUT' && p === '/api/panel/proxies/config') {
        const body = await readBody(req, 64 * 1024)
        const previousConfig = proxyPool.snapshot().config
        const result = proxyPool.updateConfig(body)
        if (!result.ok)
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: result.error, message: result.error, details: result },
          })
        // DNS changes must reach running egress helpers; slots stay intact.
        const egress = []
        const upstreamChanged = body.dns_primary != null && body.dns_primary !== previousConfig.dns_primary
        // The pool-level SVCB/HTTPS switch is a bulk write over the proxy rows,
        // so only the outlets it actually flipped need a new helper config —
        // reloading the whole pool for a no-op would cut exits for nothing.
        const flipped = new Set(result.dns_disable_svcb_https_changed || [])
        if ((upstreamChanged || flipped.size) && egressEnabled()) {
          const dnsUpstream = dnsUpstreamChain(result.config.dns_primary)
          for (const proxy of proxyPool.snapshot().proxies) {
            if (isLocalEgressProxy(proxy) || !proxy.bound_vm_ids?.length) continue
            if (!upstreamChanged && !flipped.has(proxy.id)) continue
            // dnsEmptyTypes is deliberately NOT passed: startProxyEgress reads
            // it off each proxy, so changing the shared upstream cannot flatten
            // every outlet onto one override.
            const r = await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(proxy.id), {
              dnsUpstream,
            })
            egress.push({ proxy_id: proxy.id, ok: r.ok, error: r.ok ? null : r.error })
          }
        }
        if (body.ipv6_enabled != null) {
          egress.push(...(await syncIpv6ProxyEgress(cfg.paths.project, proxyPool)))
        }
        return json(res, 200, panel.ok({ ...result.config, egress }))
      }
      // Must stay BELOW /proxies/config: `[^/]+` matches "config" too, and this
      // route shares its method, so ordering alone decides the winner. The
      // negative lookahead makes that dependency explicit rather than positional.
      if (req.method === 'PUT' && /^\/api\/panel\/proxies\/(?!config$)[^/]+$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        // Forward only the keys the caller actually sent — update() reads
        // presence, not value, to tell "leave alone" from "clear".
        const patch = {}
        for (const key of [
          'scheme',
          'host',
          'port',
          'username',
          'password',
          'label',
          'domain_forward',
          'dns_disable_svcb_https',
        ]) {
          if (Object.prototype.hasOwnProperty.call(body, key)) patch[key] = body[key]
        }
        const result = proxyPool.update(id, patch)
        if (!result.ok) {
          const status = result.error === 'proxy_not_found' ? 404 : 400
          const type = status === 404 ? 'not_found_error' : 'invalid_request_error'
          return json(res, status, { ok: false, error: { type, code: result.error, message: result.error } })
        }
        // Hostname mode, SOCKS upstream and the SVCB/HTTPS DNS override all
        // live inside kin-egress.
        // Domain-forward-only: restart the helper; slots keep the same bridge.
        // Same-id connection change: network name is unchanged so reload would
        // only docker restart — the helper must pick up the new proxy_url or
        // transparent traffic keeps the old exit.
        // DNS-override-only: the helper's egress.json changes, but worker.json
        // does not carry the field, so the bound slots below stay untouched.
        let egress = null
        if (
          (result.domain_forward_changed || result.dns_disable_svcb_https_changed || result.connection_changed) &&
          egressEnabled() &&
          (result.proxy.bound_vm_ids || []).length
        ) {
          const restarted = await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyByIdWithAuth(id))
          egress = { ok: !!restarted.ok, error: restarted.ok ? null : restarted.error || 'egress_restart_failed' }
        }
        // A label is display-only; reloading every bound worker for it would
        // pull live slots out of scheduling for nothing.
        if (!result.connection_changed) return json(res, 200, panel.ok({ proxy: result.proxy, workers: [], egress }))
        // The pool store is only one of three places the credentials live
        // (pool -> vms/<id>.json -> worker.json). Without this the edit looks
        // like it worked while every bound slot keeps dialing the old proxy.
        const workers = []
        for (const vmId of result.proxy.bound_vm_ids || []) {
          bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyByIdWithAuth(id))
          const vm = getVm(cfg.paths.project, vmId)
          if (vm?.status === 'running') {
            setScheduleHold(cfg.paths.project, vmId, HOLD_MAINTENANCE, { tag: 'proxy_edit_worker_reload' })
            const reloaded = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
              routing: ctx.routingConfig,
            })
            if (reloaded.ok) restoreSchedulableIfReady(vmId, { by: 'proxy_rebind' })
            // A slot that fails to reload does not fail the request: the store
            // is already updated, so report per-slot and let ops retry.
            workers.push({ vm_id: vmId, ok: !!reloaded.ok, error: reloaded.ok ? null : reloaded.error || null })
          } else {
            workers.push({ vm_id: vmId, ok: true, error: null })
          }
        }
        return json(res, 200, panel.ok({ proxy: result.proxy, workers, egress }))
      }
      // The one endpoint allowed to return proxy credentials. Mirrors
      // POST /api/panel/api-keys/:id/reveal: POST so it never lands in browser
      // history or a cache, no body, no confirmation step.
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/reveal$/.test(p)) {
        const id = p.split('/')[4]
        // Deliberately not getProxyForVm(): that one filters out disabled and
        // dead rows, which are the ones an operator most needs to read back.
        const full = proxyPool.getProxyByIdWithAuth(id)
        if (!full)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: 'proxy_not_found', message: 'proxy not found' },
          })
        // URI only — no split username/password fields, so there is nothing for
        // a caller to render into the DOM piecemeal.
        return json(res, 200, { ok: true, id: full.id, uri: full.url })
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/probe$/.test(p)) {
        const id = p.split('/')[4]
        const result = await proxyPool.probeById(id)
        if (result.probe?.scope === 'policy') {
          return json(res, 409, {
            ok: false,
            error: {
              code: result.probe.error,
              message: 'IPv6 已关闭，请在设置 → SOCKS5 开启 IPv6 代理出口',
            },
          })
        }
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        return json(res, 200, panel.ok(result))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/geo$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 8192).catch(() => ({}))
        const result = await proxyPool.detectGeo(id, { force: body?.force !== false })
        if (result.error === 'ipv6_disabled') {
          return json(res, 409, {
            ok: false,
            error: {
              code: result.error,
              message: 'IPv6 已关闭，请在设置 → SOCKS5 开启 IPv6 代理出口',
            },
          })
        }
        if (!result.ok && result.error === 'proxy_not_found') {
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        }
        if (!result.ok) {
          return json(res, 502, {
            ok: false,
            error: {
              type: 'upstream_error',
              code: 'geo_lookup_failed',
              message: String(result.error || 'geo lookup failed').slice(0, 200),
              details: { proxy: result.proxy || null },
            },
          })
        }
        // A slot already bound to this proxy adopts the freshly learned zone.
        const timezones = []
        for (const vmId of result.proxy?.bound_vm_ids || []) {
          const synced = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, {
            proxyId: id,
            detect: false,
          })
          timezones.push({ vm_id: vmId, applied: synced.applied, timezone: synced.timezone, reason: synced.reason })
        }
        return json(res, 200, panel.ok({ ...result, timezones }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/enable$/.test(p)) {
        const id = p.split('/')[4]
        const result = proxyPool.setEnabled(id, true)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        // re-enable bound VM scheduling if any
        for (const vmId of result.proxy?.bound_vm_ids ||
          (result.proxy?.bound_vm_id ? [result.proxy.bound_vm_id] : [])) {
          // Only the hold this proxy put on the slot; 调度关 / 不可调度 stay.
          clearScheduleHold(cfg.paths.project, vmId, HOLD_PROXY, { tag: id })
        }
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/disable$/.test(p)) {
        const id = p.split('/')[4]
        const result = proxyPool.setEnabled(id, false)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/bind$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        const vmId = body.vm_id
        if (!vmId)
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: 'missing_field', message: 'vm_id required', param: 'vm_id' },
          })
        const result = proxyPool.bind(id, vmId)
        if (!result.ok) {
          const message =
            result.error === 'proxy_bind_limit'
              ? `SOCKS5 最多绑定 ${result.max || 5} 台虚拟机`
              : result.error === 'local_proxy_node_mismatch'
                ? LOCAL_PROXY_MISMATCH_MESSAGE
                : result.error
          return json(res, 400, {
            ok: false,
            error: { type: 'invalid_request_error', code: result.error, message, details: result },
          })
        }
        bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyForVm(vmId))
        if (egressEnabled()) {
          await ensureProxyEgress(
            cfg.paths.project,
            proxyPool.getProxyForVm(vmId) || proxyPool.getProxyByIdWithAuth(id),
          )
        }
        let worker = null
        // Runs before the reload so the worker starts with the exit node's zone.
        const timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, { proxyId: id })
        const vm = getVm(cfg.paths.project, vmId)
        if (vm?.status === 'running') {
          setScheduleHold(cfg.paths.project, vmId, HOLD_MAINTENANCE, { tag: 'proxy_rebind_worker_reload' })
          worker = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
            routing: ctx.routingConfig,
          })
          if (worker.ok) restoreSchedulableIfReady(vmId, { by: 'proxy_rebind' })
        }
        return json(res, 200, panel.ok({ proxy: result.proxy, worker, timezone }))
      }
      if (req.method === 'POST' && /^\/api\/panel\/proxies\/[^/]+\/unbind$/.test(p)) {
        const id = p.split('/')[4]
        const body = await readBody(req, 64 * 1024)
        const vmId = String(body.vm_id || '').trim()
        const snap = proxyPool.snapshot().proxies.find((proxy) => proxy.id === id)
        const targets = vmId
          ? [vmId]
          : snap?.bound_vm_ids?.length
            ? snap.bound_vm_ids
            : snap?.bound_vm_id
              ? [snap.bound_vm_id]
              : []
        const result = proxyPool.unbind(id, vmId || null)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        for (const unboundId of result.unbound_vm_ids || targets) {
          bindVmProxy(cfg.paths.project, unboundId, null)
          markUnschedulable(cfg.paths.project, unboundId, 'proxy_required')
        }
        if (egressEnabled() && !(result.proxy?.bound_vm_ids || []).length) {
          stopProxyEgress(cfg.paths.project, id)
        }
        return json(res, 200, panel.ok(result.proxy))
      }
      if (req.method === 'DELETE' && /^\/api\/panel\/proxies\/[^/]+$/.test(p)) {
        const id = p.split('/').pop()
        const snap = proxyPool.snapshot().proxies.find((proxy) => proxy.id === id)
        const targets = snap?.bound_vm_ids?.length ? snap.bound_vm_ids : snap?.bound_vm_id ? [snap.bound_vm_id] : []
        const result = proxyPool.remove(id)
        if (!result.ok)
          return json(res, 404, {
            ok: false,
            error: { type: 'not_found_error', code: result.error, message: result.error },
          })
        for (const unboundId of targets) {
          bindVmProxy(cfg.paths.project, unboundId, null)
          markUnschedulable(cfg.paths.project, unboundId, 'proxy_required')
        }
        if (egressEnabled()) stopProxyEgress(cfg.paths.project, id)
        return json(res, 200, panel.ok(result.removed))
      }
      // Auto-allocate proxy for a VM
      if (req.method === 'POST' && /^\/api\/panel\/vms\/[^/]+\/allocate-proxy$/.test(p)) {
        const vmId = p.split('/')[4]
        const allocated = proxyPool.allocateForVm(vmId)
        if (!allocated)
          return json(res, 409, {
            ok: false,
            error: { type: 'api_error', code: 'no_free_proxy', message: 'No free SOCKS5 in pool' },
          })
        bindVmProxy(cfg.paths.project, vmId, proxyPool.getProxyForVm(vmId))
        if (egressEnabled()) await ensureProxyEgress(cfg.paths.project, proxyPool.getProxyForVm(vmId))
        let worker = null
        const timezone = await syncVmTimezoneFromProxy(cfg.paths.project, proxyPool, vmId, {
          proxyId: allocated?.id || null,
        })
        const vm = getVm(cfg.paths.project, vmId)
        if (vm?.status === 'running') {
          setScheduleHold(cfg.paths.project, vmId, HOLD_MAINTENANCE, { tag: 'proxy_rebind_worker_reload' })
          worker = await reloadSlotReady(getVm(cfg.paths.project, vmId), cfg.paths.project, {
            routing: ctx.routingConfig,
          })
          if (worker.ok) restoreSchedulableIfReady(vmId, { by: 'proxy_rebind' })
        }
        return json(res, 200, panel.ok({ proxy: allocated, worker, timezone }))
      }

      return json(res, 404, {
        ok: false,
        error: { type: 'not_found_error', code: 'not_found', message: 'panel route not found' },
      })
    }

    // ---- intercept rules admin ----
    if (p === '/admin/intercept/rules') {
      if (!requireAuth(req, res)) return
      if (req.method === 'GET') {
        return json(res, 200, { rules: reloadRules() })
      }
      if (req.method === 'PUT') {
        const body = await readBody(req, 256 * 1024)
        const rules = Array.isArray(body) ? body : body.rules
        if (!Array.isArray(rules)) {
          return json(res, 400, { error: { message: 'rules must be array' } })
        }
        fs.writeFileSync(rulesFile(), JSON.stringify(rules, null, 2))
        cfg.intercept.rules = rules
        return json(res, 200, { ok: true, count: rules.length, rules })
      }
      if (req.method === 'DELETE') {
        fs.writeFileSync(rulesFile(), '[]')
        cfg.intercept.rules = []
        return json(res, 200, { ok: true, count: 0, rules: [] })
      }
    }

    if (req.method === 'GET' && p === '/admin/vm/oauth') {
      if (!requireAuth(req, res)) return
      return json(res, 200, await oauthStatusWithWorker())
    }
    if (req.method === 'POST' && p === '/admin/vm/oauth/refresh') {
      if (!requireAuth(req, res)) return
      const body = await readBody(req, 4096).catch(() => ({}))
      const id = String(body.vm_id || getActiveVmId(cfg.paths.project) || '').trim()
      const vmPath = path.join(cfg.paths.project, 'vms', `${id}.json`)
      if (!id || !fs.existsSync(vmPath)) {
        return json(res, 404, { ok: false, error: { code: 'vm_not_found', message: 'VM not found' } })
      }
      const data = await refreshWorkerCredentialForVm({
        vmId: id,
        vmPath,
        homeDir: path.join(cfg.paths.project, 'vms', id, 'cli-home'),
        vm: getVm(cfg.paths.project, id),
        force: true,
      })
      return json(res, data.ok ? 200 : 502, data)
    }

    // Claude CLI inference/update was removed; workers are built and deployed separately.
    if (req.method === 'GET' && p === '/admin/vm/claude-code/version') {
      if (!requireAuth(req, res)) return
      return json(res, 410, {
        error: { code: 'claude_cli_removed', message: 'Claude CLI runtime was replaced by the Go slot worker' },
      })
    }
    if (req.method === 'POST' && p === '/admin/vm/claude-code/update') {
      if (!requireAuth(req, res)) return
      return json(res, 410, {
        error: { code: 'claude_cli_removed', message: 'Build and roll out the Go slot worker instead' },
      })
    }

    return false
  }
}

async function readSeedSettings(projectRoot, vm) {
  const host = slotHost(vm)
  const result = {
    settings_json: null,
    claude_setting: null,
    kin_seed: null,
    cli_home: null,
    seed_files: {
      ok: false,
      source: host.kind,
      files: { settings_json: 'error', claude_setting: 'error', kin_seed: 'error' },
    },
  }
  try {
    const observed = await host.seedFiles(vm, path.join(projectRoot, 'vms', vm.id))
    result.cli_home = observed.cli_home
    let failed = false
    for (const [key, name] of [
      ['settings_json', 'settings.json'],
      ['claude_setting', 'claude.setting'],
      ['kin_seed', 'kin-seed.json'],
    ]) {
      const text = observed.files[name]
      if (text === null) {
        result.seed_files.files[key] = 'missing'
        continue
      }
      try {
        const value = key === 'claude_setting' ? text.replace(/\r\n?/g, '\n').replace(/\n+$/g, '') : JSON.parse(text)
        if (key !== 'claude_setting' && (!value || typeof value !== 'object' || Array.isArray(value)))
          throw new Error('seed_file_invalid')
        result[key] = value
        result.seed_files.files[key] = 'present'
      } catch {
        failed = true
      }
    }
    result.seed_files.ok = !failed
    if (failed) result.seed_files.error = 'seed_file_invalid'
  } catch {
    result.seed_files.error = 'seed_files_unavailable'
  }
  return result
}

async function readTelemetryUploadLog(projectRoot, vm) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(String(vm?.id || ''))) return []
  const text = await slotHost(vm).telemetryLog(vm, path.join(projectRoot, 'vms', vm.id))
  return String(text)
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-40)
    .flatMap((line) => {
      try {
        const record = JSON.parse(line)
        if (
          typeof record?.at !== 'string' ||
          typeof record?.ok !== 'boolean' ||
          !Number.isSafeInteger(record?.events) ||
          record.events < 0
        )
          return []
        return [
          JSON.stringify({
            at: record.at,
            ok: record.ok,
            events: record.events,
            error:
              typeof record.error === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(record.error) ? record.error : null,
          }),
        ]
      } catch {
        return []
      }
    })
}
