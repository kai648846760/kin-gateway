import test from 'node:test'
import assert from 'node:assert/strict'
import {
  PLATFORM_SCOPE,
  VM_ORIGIN,
  canBindProxyToVm,
  filterVmsForPanel,
  ownerScopeFromApiKey,
  ownerScopeFromRequest,
  pinnedVmIdFromRequest,
  vmMatchesOwnerScope,
  vmOriginOf,
} from '../../src/lib/admin/resource-owner.mjs'

test('2.0：所有作用域都不再收窄 VM —— 按套餐限额，不按用户分配', () => {
  assert.deepEqual(ownerScopeFromRequest({ panelUser: 'alice', panelRole: 'user', panelUserId: 'u1' }), PLATFORM_SCOPE)
  assert.deepEqual(ownerScopeFromRequest({ panelUser: 'root', panelRole: 'admin', panelUserId: 'a1' }), PLATFORM_SCOPE)
  assert.deepEqual(ownerScopeFromApiKey({ user_id: 'u1' }, { ownerRole: 'user' }), PLATFORM_SCOPE)
  assert.deepEqual(ownerScopeFromApiKey({ user_id: null }, { apiKeyKind: 'managed' }), PLATFORM_SCOPE)
  assert.equal(vmMatchesOwnerScope({ owner_user_id: 'u2' }, ownerScopeFromApiKey({ user_id: 'u1' })), true)
})

test('VM 列表只对管理员/运维可见，租户什么都看不到', () => {
  const vms = [{ id: 'vm-01' }, { id: 'vm-02', owner_user_id: 'u1' }]
  assert.equal(filterVmsForPanel(vms, { role: 'user', userId: 'u1' }).length, 0)
  assert.equal(filterVmsForPanel(vms, { role: 'admin' }).length, 2)
  assert.equal(filterVmsForPanel(vms, { role: 'super' }).length, 2)
  assert.equal(filterVmsForPanel(null, { role: 'admin' }).length, 0)
})

test('origin 只作为历史数据解码', () => {
  assert.equal(vmOriginOf({ origin: VM_ORIGIN.userCreated }), VM_ORIGIN.userCreated)
  assert.equal(vmOriginOf({ owner_user_id: 'u1' }), VM_ORIGIN.adminAssigned)
  assert.equal(vmOriginOf({}), VM_ORIGIN.platform)
  assert.equal(vmOriginOf({ origin: 'bogus', owner_user_id: 'u9' }), VM_ORIGIN.adminAssigned)
})

test('代理绑定：用户代理不进平台池', () => {
  assert.equal(canBindProxyToVm({ owner_user_id: 'u1' }, { owner_user_id: 'u1' }), true)
  assert.equal(canBindProxyToVm({ owner_user_id: 'u1' }, {}), false)
  assert.equal(canBindProxyToVm({}, { owner_user_id: 'u1' }), true)
})

test('x-kin-vm pins a slot for the master key and for an admin-owned key only', () => {
  const users = {
    getById: (id) => ({ a1: { role: 'Admin' }, s1: { role: 'super' }, u1: { role: 'user' } })[id] || null,
  }
  const pin = { 'x-kin-vm': ' cf-0123456789ab ' }
  const managed = (userId, headers = pin) => ({ apiKeyKind: 'managed', apiKeyRecord: { user_id: userId }, headers })
  assert.equal(pinnedVmIdFromRequest({ apiKeyKind: 'master', headers: pin }), 'cf-0123456789ab')
  assert.equal(pinnedVmIdFromRequest(managed('a1'), users), 'cf-0123456789ab')
  assert.equal(pinnedVmIdFromRequest(managed('s1'), users), 'cf-0123456789ab')
  // A tenant's header is ignored, and so is an admin key when the role cannot be read.
  assert.equal(pinnedVmIdFromRequest(managed('u1'), users), null)
  assert.equal(pinnedVmIdFromRequest(managed('gone'), users), null)
  assert.equal(pinnedVmIdFromRequest(managed(null), users), null)
  assert.equal(pinnedVmIdFromRequest(managed('a1')), null)
  const broken = {
    getById() {
      throw new Error('db closed')
    },
  }
  assert.equal(pinnedVmIdFromRequest(managed('a1'), broken), null)
  // No header, or one that is not a slot id, pins nothing for anyone.
  assert.equal(pinnedVmIdFromRequest(managed('a1', {}), users), null)
  assert.equal(pinnedVmIdFromRequest({ apiKeyKind: 'master', headers: { 'x-kin-vm': '../etc' } }), null)
  assert.equal(pinnedVmIdFromRequest({ panelUser: 'root', panelRole: 'admin', headers: pin }, users), null)
})
