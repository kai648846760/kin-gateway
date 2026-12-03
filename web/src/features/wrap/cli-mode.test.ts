import type { Vm } from '@/types/panel-vm'
import { describe, expect, it } from 'vitest'
import { slotDriverOf } from './cli-mode'

const vm = (over: Partial<Vm>): Vm => ({ id: 'vm-1', ...over })

describe('slotDriverOf', () => {
  it('names Claude Code CLI and its own mode for Claude slots', () => {
    expect(
      slotDriverOf(vm({ resolved_cli_mode: 'print', cli_mode: 'print' }))
    ).toEqual({
      cli: 'Claude Code CLI',
      title: 'Claude Code CLI · CLI 模式',
      mode: 'print',
      inherited: false,
    })
  })

  it('names the agent CLI and the global agent driver, not the Claude mode', () => {
    // the server reports interactive for every agent slot; the driver is the real mode
    const codex = slotDriverOf(
      vm({
        platform: 'openai',
        agent: 'codex',
        agent_driver: 'api',
        resolved_cli_mode: 'interactive',
      })
    )
    expect(codex).toMatchObject({
      cli: 'Codex CLI',
      title: 'Codex · API 模式',
      mode: 'api',
      inherited: true,
    })
    expect(
      slotDriverOf(vm({ platform: 'openai', agent: 'codex' })).title
    ).toBe('Codex CLI · TUI 模式')

    const agy = slotDriverOf(
      vm({ family: 'agy', agent: 'agy', agent_driver: 'print' })
    )
    expect(agy).toMatchObject({
      cli: 'Antigravity CLI',
      title: 'Antigravity CLI · CLI 模式',
      mode: 'print',
    })
    expect(slotDriverOf(vm({ family: 'agy' })).title).toBe(
      'Antigravity CLI · TUI 模式'
    )
  })

  it('does not call a host-kernel Codex slot a CLI', () => {
    expect(
      slotDriverOf(vm({ platform: 'openai', codex_driver: 'kernel' }))
    ).toMatchObject({ cli: 'Codex 内核', mode: '' })
  })
})
