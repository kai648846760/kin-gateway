/**
 * Account probe — VM UID only (official oauth/usage).
 * Gateway process never calls Anthropic.
 */
import { probeVmUsage } from './crs-usage-probe.mjs'

export async function probeAccount(opts = {}) {
  if (opts && typeof opts === 'object' && (opts.exec || opts.homeDir || opts.vm)) {
    const exec = opts.exec || {
      vmId: opts.vm?.id,
      homeDir: opts.homeDir,
      oauth: opts.vm?.claude || { access_token: opts.accessToken },
      vm: opts.vm,
    }
    const result = await (opts.probeUsage || probeVmUsage)({
      exec,
      timeoutMs: opts.timeoutMs,
      identity: opts.identity || null,
      cacheMaxAgeMs: opts.cacheMaxAgeMs || 0,
    })
    if (result.usage_scope_missing) return result
    return result
  }
  return {
    ok: false,
    source: 'vm-oauth-usage',
    error: 'probe_requires_vm_exec',
    probed_at: new Date().toISOString(),
  }
}
