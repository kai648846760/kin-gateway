/**
 * Session policy written into a slot's worker.json. Two writers produce that
 * file — the slot start (vm-runtime) and the settings sync (kernel supervisor)
 * — so both take these fields from here, or the one that ran last would drop
 * the others' settings. The Go worker re-reads them while running.
 */
import { cacheTtlFromRouting } from '../protocol/cache-ttl.mjs'
import { thinkingDisplayMode } from '../protocol/thinking.mjs'
import { normalizeSessionIdleTtlSeconds } from './slot-engine.mjs'
import { effectiveSlotCount } from './slot-capacity.mjs'

export function workerSessionPolicy(vm, routing) {
  return {
    default_cache_ttl: cacheTtlFromRouting(routing || {}),
    thinking_display: thinkingDisplayMode(routing || {}),
    session_idle_ttl_seconds: normalizeSessionIdleTtlSeconds(routing?.inference?.session_idle_ttl_seconds),
    live_sessions_max: effectiveSlotCount(vm, routing || undefined),
  }
}
