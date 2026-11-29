/**
 * Keeps model catalogs current without a manual click:
 * - Claude ids from Anthropic `/v1/models` through a live OAuth slot;
 * - GPT ids from the ChatGPT Codex catalog through a Codex OAuth slot;
 * Results land in settings `model_catalog_sync` so the models page can show them.
 */
import path from 'node:path'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'
import { runSlotOauth } from '../transport/slot-oauth.mjs'
import { getVm, listVms, patchVmRecord, vmHasClaudeCredential } from '../vm/vm-registry.mjs'
import { isClaudeVm } from '../vm/vm-kind.mjs'
import { vmHasProxyPath } from '../oauth/credential-refresh-monitor.mjs'
import { seedModelCatalog } from '../protocol/models.mjs'
import { applyClaudeCatalog } from '../protocol/model-policy.mjs'
import { syncCodexCatalog } from './vm-test-chat.mjs'
import { syncPrices } from './price-catalog.mjs'
import './pricing-view.mjs' // registers the supported-model list a price sync keeps

export const CATALOG_SYNC_KEY = 'model_catalog_sync'
const UPSTREAM_EVERY_MS = 6 * 3600_000
const BOOT_DELAY_MS = 5_000
const HARD_DOWN = new Set(['stopped', 'dead', 'error', 'disabled'])

export function readCatalogSync() {
  try {
    const raw = new SettingsRepo().get(CATALOG_SYNC_KEY, null)
    return { claude: null, codex: null, ...(raw && typeof raw === 'object' ? raw : {}) }
  } catch {
    return { claude: null, codex: null }
  }
}

function writeCatalogSync(platform, status, settingsRepo = null) {
  try {
    const repo = settingsRepo || new SettingsRepo()
    const raw = repo.get(CATALOG_SYNC_KEY, null)
    const cur = { claude: null, codex: null, ...(raw && typeof raw === 'object' ? raw : {}) }
    repo.set(CATALOG_SYNC_KEY, { ...cur, [platform]: status })
  } catch {}
  return status
}

function syncStatus(status, { added = [], error = null, ...extra } = {}) {
  return { at: new Date().toISOString(), status, added, error, ...extra }
}

// listVms strips credentials; the exec needs the raw record's OAuth block.
function claudeCatalogTargets(projectRoot) {
  return listVms(projectRoot)
    .filter((vm) => vm?.id && isClaudeVm(vm) && !HARD_DOWN.has(String(vm.status || '').toLowerCase()))
    .map((vm) => getVm(projectRoot, vm.id))
    .filter((vm) => vm && vmHasClaudeCredential(vm) && vmHasProxyPath(vm))
}

/**
 * The models one account can actually use: its own Claude Code catalog, minus
 * models billed to usage credits when the account has no extra usage (Team
 * Standard lists Fable as "Requires usage credits"; Team Premium includes it).
 */
export function accountSupportedModels(body = {}) {
  const list = Array.isArray(body?.models) ? body.models : []
  const extraUsage = body?.extra_usage_enabled === true
  return [
    ...new Set(
      list
        .filter((model) => model?.id && !(model.billing === 'usage_credits' && !extraUsage))
        .map((model) => String(model.id).toLowerCase()),
    ),
  ]
}

/** Remember an account's supported models on its slot (whitelist choices + scheduling). */
export function recordAccountModels(projectRoot, vmId, body) {
  const ids = accountSupportedModels(body)
  if (!ids.length) return null
  patchVmRecord(projectRoot, vmId, { account_models: ids, account_models_at: new Date().toISOString() })
  return ids
}

/**
 * The Claude model list is what the accounts can use today: each account's
 * Claude Code catalog (the worker's `oauth models`, read from the file Claude
 * Code keeps; refreshed through the CLI when stale), unioned. A model billed
 * to usage credits counts only for an account that has extra usage on. When
 * every account answered, models none of them offers are dropped; when some
 * failed, new ones are only added, so one unreachable slot can't empty the list.
 */
export async function syncClaudeCatalog({ projectRoot, runOauth = runSlotOauth, force = false } = {}) {
  const targets = claudeCatalogTargets(projectRoot)
  if (!targets.length) return writeCatalogSync('claude', syncStatus('skipped', { error: 'no_claude_slot' }))
  const models = new Map()
  let successes = 0
  let lastError = null
  for (const vm of targets) {
    const exec = { vmId: vm.id, homeDir: path.join(projectRoot, 'vms', vm.id, 'cli-home'), oauth: vm.claude, vm }
    let res
    try {
      res = await runOauth(exec, 'models', { force, timeoutMs: 90_000 })
    } catch (error) {
      lastError = String(error?.message || error)
      continue
    }
    const list = Array.isArray(res?.body?.models) ? res.body.models : null
    if (!res?.ok || !list) {
      lastError = res?.body?.error?.code || res?.error?.code || `http_${res?.status || 0}`
      continue
    }
    successes++
    try {
      recordAccountModels(projectRoot, vm.id, res.body)
    } catch {}
    const extraUsage = res.body.extra_usage_enabled === true
    for (const model of list) {
      const id = String(model?.id || '').toLowerCase()
      if (!id || models.has(id)) continue
      if (model.billing === 'usage_credits' && !extraUsage) continue
      models.set(id, model)
    }
  }
  if (!successes) return writeCatalogSync('claude', syncStatus('error', { error: lastError || 'models_failed' }))
  const complete = successes === targets.length
  const { added, removed } = applyClaudeCatalog([...models.values()], { prune: complete })
  seedModelCatalog()
  // A model just added has no synced price yet: pull the selected source's
  // prices for the supported models now, not at the next periodic run.
  if (added.length) await syncPrices().catch(() => null)
  return writeCatalogSync(
    'claude',
    syncStatus(complete ? 'ok' : 'partial', { added, error: complete ? null : lastError, removed, accounts: successes, of: targets.length }),
  )
}

/**
 * Wrap an account commit (login, setup-token, credential import) so a newly
 * signed-in account brings its model list right away.
 */
export function withCatalogSyncOnLogin(commit, { projectRoot, schedule = scheduleClaudeCatalogSync, log } = {}) {
  return async (options) => {
    const result = await commit(options)
    if (result?.ok) void schedule({ projectRoot, log })
    return result
  }
}

// Login and import call this; several in a row (a batch import) share one run.
let pendingSync = null
export function scheduleClaudeCatalogSync({ projectRoot, delayMs = 3_000, log = () => {} } = {}) {
  if (pendingSync) return pendingSync
  pendingSync = new Promise((resolve) => setTimeout(resolve, delayMs).unref?.())
    .then(() => syncClaudeCatalog({ projectRoot }))
    .then((status) => {
      log({ event: 'catalog-sync', job: 'account-login', status: status?.status })
      return status
    })
    .catch((error) => log({ event: 'catalog-sync', job: 'account-login', status: 'error', error: String(error?.message || error) }))
    .finally(() => {
      pendingSync = null
    })
  return pendingSync
}

/** Live ChatGPT Codex catalog → gpt_model_policy. Timers never rotate OAuth; the panel button may. */
export async function syncGptCatalog({ projectRoot, vmId = '', catalogClientVersion = 'auto', rotate = false } = {}) {
  const result = await syncCodexCatalog({ projectRoot, vmId, rotate, catalogClientVersion })
  if (!result.ok) {
    const skipped = result.error === 'no_codex_slot' || result.error === 'proxy_required'
    writeCatalogSync('codex', syncStatus(skipped ? 'skipped' : 'error', { error: result.error }))
    return result
  }
  writeCatalogSync('codex', syncStatus('ok', { added: result.added || [] }))
  return result
}

/**
 * @param {{ projectRoot: string, codexCatalogVersion?: () => string, log?: (event: object) => void }} opts
 */
export function createCatalogMonitor({
  projectRoot,
  codexCatalogVersion = () => 'auto',
  log = () => {},
} = {}) {
  const timers = []
  let running = false
  const guard = (name, fn) => async () => {
    try {
      const out = await fn()
      log({ event: 'catalog-sync', job: name, status: out?.status ?? (out?.ok === false ? 'error' : 'ok') })
    } catch (error) {
      log({ event: 'catalog-sync', job: name, status: 'error', error: String(error?.message || error) })
    }
  }
  const upstream = guard('upstream', async () => {
    const claude = await syncClaudeCatalog({ projectRoot })
    await syncGptCatalog({ projectRoot, catalogClientVersion: codexCatalogVersion() })
    // Prices follow the model lists: the selected source, supported models only.
    await syncPrices().catch(() => null)
    return claude
  })

  return {
    start() {
      if (running) return
      running = true
      const boot = setTimeout(() => {
        void upstream()
      }, BOOT_DELAY_MS)
      boot.unref?.()
      timers.push(boot)
      for (const [fn, ms] of [[upstream, UPSTREAM_EVERY_MS]]) {
        const t = setInterval(() => void fn(), ms)
        t.unref?.()
        timers.push(t)
      }
    },
    stop() {
      running = false
      for (const t of timers.splice(0)) {
        clearTimeout(t)
        clearInterval(t)
      }
    },
  }
}
