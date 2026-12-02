import test from 'node:test'
import assert from 'node:assert/strict'
import { modelMatchesAllowlist, slotAllowsModel } from '../../src/lib/pool/slot-model-gate.mjs'
import { probeModelFor } from '../../src/lib/admin/vm-test-chat.mjs'

test('a whitelist matches one model, never its sibling releases', () => {
  // Each pair below is two different models that share a name prefix; the old
  // prefix rule treated them as one and made unchecked boxes come back checked.
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5', ['claude-sonnet-5']), false)
  assert.equal(modelMatchesAllowlist('claude-sonnet-5', ['claude-sonnet-5-5']), false)
  assert.equal(modelMatchesAllowlist('claude-opus-5-5', ['claude-opus-5']), false)
  assert.equal(modelMatchesAllowlist('claude-opus-5', ['claude-opus-5-5']), false)
  assert.equal(modelMatchesAllowlist('claude-fable-5-1', ['claude-fable-5']), false)
  assert.equal(modelMatchesAllowlist('claude-fable-5-2', ['claude-fable-5']), false)
  assert.equal(modelMatchesAllowlist('claude-fable-5-2', ['claude-fable-5-1']), false)
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5', ['claude-opus-5-5']), false)
  // Same rule for GPT slots: a variant is not the model it is named after.
  assert.equal(modelMatchesAllowlist('gpt-5.5-mini', ['gpt-5.5']), false)
  assert.equal(modelMatchesAllowlist('gpt-5.5', ['gpt-5.5-mini']), false)
  // `-fast` is the same GPT model at the priority tier.
  assert.equal(modelMatchesAllowlist('gpt-5.5-fast', ['gpt-5.5']), true)
})

test('true aliases and dated snapshots still match', () => {
  assert.equal(modelMatchesAllowlist('claude-haiku-4-5', ['claude-haiku-4-5-20251001']), true)
  assert.equal(modelMatchesAllowlist('claude-haiku-4-5-20251001', ['claude-haiku-4-5']), true)
  assert.equal(modelMatchesAllowlist('claude-sonnet-4-5', ['claude-sonnet-4-5-20250929']), true)
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5-20260101', ['claude-sonnet-5-5']), true)
  assert.equal(modelMatchesAllowlist('claude-opus-5.5', ['claude-opus-5-5']), true)
  assert.equal(modelMatchesAllowlist('claude-opus-5-5[1m]', ['claude-opus-5-5']), true)
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5', ['auto', 'claude-sonnet-5-5']), true)
  // `auto` is its own entry, not a wildcard.
  assert.equal(modelMatchesAllowlist('auto', ['claude-sonnet-5-5']), false)
})

test('no list means inherit everything', () => {
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5', null), true)
  assert.equal(modelMatchesAllowlist('claude-sonnet-5-5', []), true)
})

test('every slot answers from its own whitelist', () => {
  const a = { id: 'vm-a', policy: { allowed_models: ['claude-sonnet-5'] } }
  const b = { id: 'vm-b', policy: { allowed_models: ['claude-sonnet-5-5'] } }
  assert.deepEqual(slotAllowsModel({ vm: a, model: 'claude-sonnet-5-5' }), {
    ok: false,
    reason: 'model_not_allowed',
  })
  assert.equal(slotAllowsModel({ vm: b, model: 'claude-sonnet-5-5' }).ok, true)
  assert.equal(slotAllowsModel({ vm: a, model: 'claude-sonnet-5' }).ok, true)
  assert.deepEqual(slotAllowsModel({ vm: b, model: 'claude-sonnet-5' }), {
    ok: false,
    reason: 'model_not_allowed',
  })
  // Summaries carry the list at the top level (what the panel and worker run on).
  assert.equal(
    slotAllowsModel({ vm: { id: 'vm-a', allowed_models: ['claude-sonnet-5'] }, model: 'claude-sonnet-5-5' }).ok,
    false,
  )
  // An empty list is inherit, not deny-all.
  assert.equal(slotAllowsModel({ vm: { id: 'vm-c', allowed_models: [] }, model: 'claude-sonnet-5-5' }).ok, true)
})

test('a slot probe asks for a model that slot serves', () => {
  const restricted = { id: 'vm-x', platform: 'anthropic', allowed_models: ['claude-sonnet-5-5'] }
  assert.equal(probeModelFor(restricted, 'claude-haiku-4-5'), 'claude-sonnet-5-5')
  assert.equal(probeModelFor(restricted, 'claude-sonnet-5-5'), 'claude-sonnet-5-5')
  // No whitelist: the configured probe model is kept.
  assert.equal(probeModelFor({ id: 'vm-y', platform: 'anthropic' }, 'claude-haiku-4-5'), 'claude-haiku-4-5')
  // The account's own catalog narrows the probe the same way.
  const account = { id: 'vm-z', platform: 'anthropic', account_models: ['claude-sonnet-5'] }
  assert.equal(probeModelFor(account, 'claude-haiku-4-5'), 'claude-sonnet-5')
})

test("the account's own catalog draws the same distinction", () => {
  const vm = { id: 'vm-01', account_models: ['claude-sonnet-5', 'claude-haiku-4-5-20251001'] }
  assert.deepEqual(slotAllowsModel({ vm, model: 'claude-sonnet-5-5' }), {
    ok: false,
    reason: 'model_not_supported',
  })
  assert.equal(slotAllowsModel({ vm, model: 'claude-sonnet-5' }).ok, true)
  // Alias still resolves to the dated id the catalog lists.
  assert.equal(slotAllowsModel({ vm, model: 'claude-haiku-4-5' }).ok, true)
})
