/**
 * Resource ownership shims.
 *
 * 2.0:VM 不再分配给用户,而是按套餐(plan)给用户限额;VM 是管理员专属的共享槽位。
 * `vms.owner_user_id` 启动时清空,不再授予任何可见性(日志/统计只按 user_id 与
 * 该用户自己的 key 归属),请求路径也不再按用户收窄候选 VM —— 密钥级别的
 * vm_pool/allowed_vms 仍然是收窄手段。
 */

import { isValidVmId } from '../vm/vm-file.mjs'

export const VM_ORIGIN = {
  platform: 'platform',
  adminAssigned: 'admin_assigned',
  userCreated: 'user_created',
}

/** 收窄已废除:所有作用域都等于“全部可见”。 */
export const PLATFORM_SCOPE = Object.freeze({ type: 'any' })

export function normalizeOwnerId(id) {
  const s = String(id || '').trim()
  return s || null
}

export function vmOwnerId(vm) {
  return normalizeOwnerId(vm?.owner_user_id)
}

export function vmOriginOf(vm) {
  const origin = String(vm?.origin || '').trim()
  if (origin === VM_ORIGIN.adminAssigned || origin === VM_ORIGIN.userCreated || origin === VM_ORIGIN.platform) {
    return origin
  }
  return vmOwnerId(vm) ? VM_ORIGIN.adminAssigned : VM_ORIGIN.platform
}

export function proxyOwnerId(proxy) {
  return normalizeOwnerId(proxy?.owner_user_id)
}

export function endpointOwnerId(endpoint) {
  return normalizeOwnerId(endpoint?.owner_user_id)
}

export function ownerMatchesScope() {
  return true
}

export function ownerScopeFromApiKey() {
  return PLATFORM_SCOPE
}

export function ownerScopeFromRequest() {
  return PLATFORM_SCOPE
}

/**
 * Slot an operator pinned with `x-kin-vm`. The master key may pin, and so may a managed key
 * whose owner is an admin, so operator test traffic can carry a user in the usage log.
 * Any other caller's header is ignored. The pin never widens what the key can reach.
 */
export function pinnedVmIdFromRequest(req, usersRepo = null) {
  const pin = String(req?.headers?.['x-kin-vm'] || '').trim()
  if (!isValidVmId(pin)) return null
  if (req?.apiKeyKind === 'master') return pin
  const userId = normalizeOwnerId(req?.apiKeyRecord?.user_id)
  if (req?.apiKeyKind !== 'managed' || !userId || !usersRepo?.getById) return null
  try {
    const role = String(usersRepo.getById(userId)?.role || '')
      .trim()
      .toLowerCase()
    return role === 'admin' || role === 'super' ? pin : null
  } catch {
    return null
  }
}

export function vmMatchesOwnerScope() {
  return true
}

export function endpointMatchesOwnerScope() {
  return true
}

/** VM 列表只对管理员/运维开放;其余角色(租户)看不到任何虚拟机。 */
export function filterVmsForPanel(vms, { role } = {}) {
  if (role === 'admin' || role === 'super') return vms || []
  return []
}

export function canBindProxyToVm(proxy, vm) {
  const pOwner = proxyOwnerId(proxy)
  const vOwner = vmOwnerId(vm)
  // user proxies stay off the platform pool
  if (pOwner && !vOwner) return false
  return true
}
