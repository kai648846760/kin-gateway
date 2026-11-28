/**
 * What a tenant (role `user`) may see of its own request logs.
 *
 * Tenants buy plans, not slots: which slot / pool account served a request,
 * the account's e-mail, the routing chain and the slot-side headers are the
 * operator's business (and the e-mail is someone's account). Every log
 * surface a tenant can reach goes through these helpers.
 */

// camelCase rows (usage-logs list, active sessions)
const ROW_FIELDS = ['providerName', 'accountId', 'vmId', 'vmName', 'via', 'jevState', 'cliMode']
// Arrays the panel iterates: emptied, not removed, so the row keeps its shape.
const ROW_EMPTY_ARRAYS = ['providerChain', 'specialSettings']

// snake_case records (request-logs list / detail / export)
const RECORD_FIELDS = [
  'vm_id',
  'vm_name',
  'account_id',
  'final_account_id',
  'usage_account_id',
  'vm_owner_user_id',
  'provider_name',
  'group_id',
  'via',
  'jev_state',
  'intercept',
  'workspace',
  'cli_mode',
  // slot-side debug capture
  'worker_envelope_headers',
  'outbound_headers',
  'outbound_headers_source',
  'hop_meta',
  'classifier',
  'cache_prefix',
  'cache_continuity',
  'attempts',
]

function strip(obj, fields) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj
  const out = { ...obj }
  for (const key of fields) delete out[key]
  return out
}

export function redactTenantLogRow(row) {
  const out = strip(row, ROW_FIELDS)
  if (!out || typeof out !== 'object' || Array.isArray(out)) return out
  for (const key of ROW_EMPTY_ARRAYS) if (Object.hasOwn(out, key)) out[key] = []
  return out
}

export function redactTenantLogRecord(rec) {
  return strip(rec, RECORD_FIELDS)
}

/** `{ logs: [...] }` from UsageLogsView.listBatch. */
export function redactTenantLogBatch(batch) {
  if (!batch || !Array.isArray(batch.logs)) return batch
  return { ...batch, logs: batch.logs.map(redactTenantLogRow) }
}

/** `{ sessions: [...] }` from UsageLogsView.activeSessions. */
export function redactTenantSessions(data) {
  if (!data || !Array.isArray(data.sessions)) return data
  return { ...data, sessions: data.sessions.map(redactTenantLogRow) }
}

/** Filter options: tenants filter by key / model only; slots and pool accounts are not theirs. */
export function redactTenantFilterOptions(options) {
  if (!options || typeof options !== 'object') return options
  const { vms: _vms, accounts: _accounts, ...rest } = options
  return rest
}
