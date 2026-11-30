import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Vm } from '@/types/panel-vm'
import { ModelFamilies, familyRows, rowKind } from './model-families'

const codexVm = {
  id: 'vm-02',
  platform: 'openai',
  family: 'codex',
  agent: 'codex',
  agent_models: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-5.5' }],
} as unknown as Vm

const agyVm = {
  id: 'vm-03',
  platform: 'google',
  family: 'agy',
  agent: 'agy',
  agent_models: [
    { id: 'gemini-4-hydrogen-low' },
    { id: 'claude-opus-4-6-thinking' },
    { id: 'gpt-oss-120b-medium' },
  ],
} as unknown as Vm

const claudeVm = { id: 'vm-01', platform: 'anthropic', family: 'claude' } as unknown as Vm

describe('模型家族 by slot kind', () => {
  it('routes a request row by the platform the server logged, else by model name', () => {
    expect(rowKind({ model: 'x', platform: 'google', requests: 1 })).toBe('agy')
    expect(rowKind({ model: 'x', platform: 'openai', requests: 1 })).toBe('codex')
    expect(rowKind({ model: 'x', platform: 'anthropic', requests: 1 })).toBe('claude')
    expect(rowKind({ model: 'gemini-4-hydrogen-low', platform: '', requests: 1 })).toBe('agy')
    expect(rowKind({ model: 'agy/claude-sonnet-4-6', platform: '', requests: 1 })).toBe('agy')
    expect(rowKind({ model: 'gpt-6.2-sol', platform: '', requests: 1 })).toBe('codex')
    expect(rowKind({ model: 'claude-sonnet-5', platform: '', requests: 1 })).toBe('claude')
  })

  it('lists an Antigravity account’s models one by one, public ids included', () => {
    const rows = familyRows(
      [
        { model: 'gemini-4-hydrogen-low', platform: 'google', requests: 3 },
        { model: 'agy/claude-opus-4-6-thinking', platform: 'google', requests: 1 },
      ],
      'agy'
    )
    expect(rows.map((r) => [r.model, r.requests])).toEqual([
      ['gemini-4-hydrogen-low', 3],
      ['agy/claude-opus-4-6-thinking', 1],
    ])
  })

  it('gives every slot kind a tab when all three exist', () => {
    const html = renderToStaticMarkup(
      <ModelFamilies byModel={[]} kinds={['claude', 'codex', 'agy']} vms={[claudeVm, codexVm, agyVm]} />
    )
    expect(html).toContain('Claude')
    expect(html).toContain('Codex')
    expect(html).toContain('Antigravity')
    // Claude's families are fixed, so its tab keeps its four rows with no traffic.
    expect(html).toContain('Fable')
    expect(html).toContain('Haiku')
  })

  it('falls back to the empty state only when the slot lists no models', () => {
    const html = renderToStaticMarkup(
      <ModelFamilies
        byModel={[]}
        kinds={['codex']}
        vms={[{ id: 'vm-09', platform: 'openai', family: 'codex', agent_models: [] } as unknown as Vm]}
      />
    )
    expect(html).toContain('也没有已登录的槽位能列出账号模型')
  })

  it('keeps the request rows when the window has traffic', () => {
    const html = renderToStaticMarkup(
      <ModelFamilies
        byModel={[{ model: 'gpt-6.2-sol', platform: 'openai', requests: 7, errors: 1 }]}
        kinds={['codex']}
        vms={[codexVm]}
      />
    )
    expect(html).toContain('gpt-6.2-sol')
    expect(html).not.toContain('账号模型')
  })
})
