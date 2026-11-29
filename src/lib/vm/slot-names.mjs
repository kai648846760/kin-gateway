/**
 * Names of everything a slot owns in the host's shared Docker / network namespace:
 * slot containers, egress helper containers and networks, host bridges, iptables
 * chains and Docker labels. All of them start with one prefix so two gateways on
 * one host (or a kin-gateway beside a vm2api, which uses `kin`) never read each
 * other's resources as their own — the egress residue sweep and reprovision tear
 * down what matches.
 *
 * KIN_SLOT_PREFIX picks it: 2–8 lowercase letters / digits, starting with a letter.
 * Unset or invalid → `kin`, the names every install before this setting used, so an
 * existing deployment keeps its containers. New installs write `loki`.
 */

export const DEFAULT_SLOT_PREFIX = 'kin'
const PREFIX_RE = /^[a-z][a-z0-9]{1,7}$/

export function normalizeSlotPrefix(raw) {
  const value = String(raw ?? '')
    .trim()
    .toLowerCase()
  return PREFIX_RE.test(value) ? value : DEFAULT_SLOT_PREFIX
}

export const SLOT_PREFIX = normalizeSlotPrefix(process.env.KIN_SLOT_PREFIX)

/** Docker label key in this install's namespace: slotLabel('vm.id') → `kin.vm.id`. */
export function slotLabel(key) {
  return `${SLOT_PREFIX}.${key}`
}

/** Slot container: vm-02 → `kin-02`. */
export function slotContainerName(vmId) {
  const id = String(vmId || '')
  return id ? `${SLOT_PREFIX}-${id.replace(/^vm-/, '')}` : ''
}

/** Egress networks (`kin-eg-<key>`, shared `kin-eg-shared…`). */
export const EGRESS_NETWORK_PREFIX = `${SLOT_PREFIX}-eg-`
export const SHARED_NETWORK_PREFIX = `${SLOT_PREFIX}-eg-shared`

/** Control-plane egress helper (`kin-cp-egress-<key>`). */
export const CP_EGRESS_PREFIX = `${SLOT_PREFIX}-cp-egress-`
/** Node egress helper keyed by proxy (`kin-egress-<key>`; also pre-1.3.88 node helpers). */
export const NODE_EGRESS_PREFIX = `${SLOT_PREFIX}-egress-`

/**
 * Host bridge / iptables chain prefix. Linux interface names cap at 15 bytes, so
 * the prefix stays short: `keg` for kin (unchanged), otherwise the first two
 * characters + `eg` (`loeg` for loki).
 */
export const BRIDGE_PREFIX = SLOT_PREFIX === DEFAULT_SLOT_PREFIX ? 'keg' : `${SLOT_PREFIX.slice(0, 2)}eg`
export const CHAIN_PREFIX = BRIDGE_PREFIX.toUpperCase()

/** Exact-match patterns for the residue scanner and reprovision. */
export const NETWORK_RE = new RegExp(`^(?:${SLOT_PREFIX}-eg-.+|${SLOT_PREFIX}-.+-net)$`)
export const EGRESS_CONTAINER_RE = new RegExp(
  `^(?:${SLOT_PREFIX}-cp-egress-.+|${SLOT_PREFIX}-.+-egress|${SLOT_PREFIX}-egress-.+)$`,
)
export const CHAIN_RE = new RegExp(`^${CHAIN_PREFIX}[A-Za-z0-9]+$`)
export const BRIDGE_RE = new RegExp(`^${BRIDGE_PREFIX}[A-Za-z0-9]+$`)
