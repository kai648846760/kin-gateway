import { describe, expect, it } from 'vitest'
import {
  buildModelResolver,
  listCoversModels,
  matchesAllowedModel,
  toggleAllowedModel,
} from './allowed-models'

const policy = {
  aliases: {
    sonnet: 'claude-sonnet-5-5',
    haiku: 'claude-haiku-4-5-20251001',
    'claude-opus-5.5': 'claude-opus-5-5',
  },
  models: {
    auto: { aliases: [] },
    'claude-sonnet-5': { aliases: [] },
    'claude-sonnet-5-5': { aliases: ['sonnet'] },
    'claude-opus-5': { aliases: ['opus'] },
    'claude-opus-5-5': { aliases: [] },
    'claude-fable-5': { aliases: [] },
    'claude-fable-5-1': { aliases: [] },
    'claude-fable-5-2': { aliases: [] },
    'claude-haiku-4-5-20251001': { aliases: ['haiku', 'claude-haiku-4-5'] },
  },
}
const resolve = buildModelResolver(policy)
const items = [
  'auto',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-fable-5-2',
  'claude-haiku-4-5-20251001',
]

describe('model whitelist matching', () => {
  it('never treats a sibling release as the same model', () => {
    const pairs = [
      ['claude-sonnet-5-5', 'claude-sonnet-5'],
      ['claude-fable-5-1', 'claude-fable-5'],
      ['claude-fable-5-2', 'claude-fable-5'],
      ['claude-fable-5-2', 'claude-fable-5-1'],
      ['claude-opus-5-5', 'claude-opus-5'],
    ]
    for (const [a, b] of pairs) {
      expect(matchesAllowedModel(a, b, resolve), `${a} vs ${b}`).toBe(false)
      expect(matchesAllowedModel(b, a, resolve), `${b} vs ${a}`).toBe(false)
    }
  })

  it('matches true aliases and dated snapshots', () => {
    expect(
      matchesAllowedModel(
        'claude-haiku-4-5',
        'claude-haiku-4-5-20251001',
        resolve
      )
    ).toBe(true)
    expect(
      matchesAllowedModel('claude-opus-5.5', 'claude-opus-5-5', resolve)
    ).toBe(true)
    expect(matchesAllowedModel('sonnet', 'claude-sonnet-5-5', resolve)).toBe(
      true
    )
    expect(
      matchesAllowedModel(
        'claude-sonnet-5-5-20260101',
        'claude-sonnet-5-5',
        resolve
      )
    ).toBe(true)
  })

  it('unchecking removes the model even when it is stored under an alias', () => {
    const next = toggleAllowedModel(
      ['claude-haiku-4-5', 'claude-sonnet-5-5'],
      'claude-haiku-4-5-20251001',
      false,
      resolve
    )
    expect(next).toEqual(['claude-sonnet-5-5'])
  })

  it('unchecking one sibling leaves the other one listed', () => {
    const next = toggleAllowedModel(
      ['claude-sonnet-5', 'claude-sonnet-5-5'],
      'claude-sonnet-5-5',
      false,
      resolve
    )
    expect(next).toEqual(['claude-sonnet-5'])
  })

  it('checking an aliased model does not duplicate its catalog id', () => {
    expect(
      toggleAllowedModel(['claude-haiku-4-5-20251001'], 'haiku', true, resolve)
    ).toEqual(['claude-haiku-4-5-20251001'])
  })

  it('a partial selection is never collapsed back to inherit', () => {
    // From inherit, unchecking Sonnet 5.5 must store the rest, not null.
    const withoutSonnet55 = items.filter((id) => id !== 'claude-sonnet-5-5')
    expect(listCoversModels(withoutSonnet55, items, resolve)).toBe(false)
    // Same for each sibling that used to be swallowed by prefix matching.
    expect(
      listCoversModels(
        items.filter((id) => id !== 'claude-sonnet-5'),
        items,
        resolve
      )
    ).toBe(false)
    expect(
      listCoversModels(
        items.filter((id) => id !== 'claude-fable-5-2'),
        items,
        resolve
      )
    ).toBe(false)
    expect(
      listCoversModels(
        items.filter((id) => id !== 'auto'),
        items,
        resolve
      )
    ).toBe(false)
    expect(listCoversModels([...items], items, resolve)).toBe(true)
  })
})
