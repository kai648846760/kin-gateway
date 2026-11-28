import test from 'node:test'
import assert from 'node:assert/strict'
import { getPolicyCatalogIds, isModelEnabled, loadModelPolicy, getModelPolicy } from '../../src/lib/protocol/model-policy.mjs'

test('an id that is also an alias of another model is listed only when requests for it are accepted', () => {
  loadModelPolicy()
  const policy = getModelPolicy()
  const dated = 'claude-haiku-4-5-20251001'
  if (!policy.models[dated] || !policy.models['claude-haiku-4-5']) return
  const before = policy.models[dated].enabled
  try {
    policy.models[dated].enabled = false
    assert.equal(isModelEnabled('claude-haiku-4-5'), false)
    assert.equal(getPolicyCatalogIds({ enabledOnly: true }).includes('claude-haiku-4-5'), false)
    policy.models[dated].enabled = true
    assert.equal(getPolicyCatalogIds({ enabledOnly: true }).includes('claude-haiku-4-5'), true)
  } finally {
    policy.models[dated].enabled = before
  }
})
