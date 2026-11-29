import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeCliMode,
  normalizeInferenceConfig,
  parseSlotEnginePolicyPatch,
  resolveCliMode,
  validateInferenceRoutingPatch,
} from '../../src/lib/vm/slot-engine.mjs'

test('推理驱动运行方式:默认 TUI 模式,槽位设置优先于全局', () => {
  assert.equal(normalizeCliMode(undefined), 'interactive')
  assert.equal(normalizeCliMode('tui'), 'interactive')
  assert.equal(normalizeCliMode('cli'), 'print')
  assert.equal(normalizeCliMode('', { inherit: true }), '')
  assert.equal(normalizeInferenceConfig({}).cli_mode, 'interactive')
  assert.equal(normalizeInferenceConfig({ cli_mode: 'interactive' }).cli_mode, 'interactive')
  const routing = { inference: { cli_mode: 'interactive' } }
  assert.equal(resolveCliMode({ id: 'vm-01' }, routing), 'interactive')
  assert.equal(resolveCliMode({ id: 'vm-01', cli_mode: 'print' }, routing), 'print')
  assert.equal(resolveCliMode({ id: 'vm-01' }, {}), 'interactive')
  assert.equal(resolveCliMode({ id: 'vm-01' }, { inference: { cli_mode: 'print' } }), 'print')
})

test('槽位 PATCH 与全局设置校验 cli_mode', () => {
  assert.deepEqual(parseSlotEnginePolicyPatch({ cli_mode: 'interactive' }), { ok: true, patch: { cli_mode: 'interactive' } })
  assert.deepEqual(parseSlotEnginePolicyPatch({ cli_mode: '' }), { ok: true, patch: { cli_mode: '' } })
  assert.equal(parseSlotEnginePolicyPatch({ cli_mode: 'bogus' }).ok, false)
  assert.deepEqual(validateInferenceRoutingPatch({ inference: { cli_mode: 'interactive' } }), [])
  assert.equal(validateInferenceRoutingPatch({ inference: { cli_mode: 'bogus' } }).length, 1)
})
