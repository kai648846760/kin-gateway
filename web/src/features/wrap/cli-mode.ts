import type { Vm } from '@/types/panel-vm'
import { vmKindOf } from '@/lib/vm-kind'

/**
 * 槽位里的 Claude Code 怎么运行(推理驱动的两种方式,后端 slot-engine CLI_MODES)。
 * 两种都跑在同一个 kin-worker 上、用同一份 CLI;模式随每个请求下发,切换不用重启槽位。
 */
export type CliMode = 'print' | 'interactive'

export const CLI_MODES: {
  value: CliMode
  title: string
  short: string
  detail: string
}[] = [
  {
    value: 'interactive',
    title: 'Claude Code CLI · TUI 模式',
    short: 'TUI 模式',
    detail:
      '在槽内的伪终端里运行官方交互界面，消息像真人一样粘贴进输入框，官方按 CLI 入口计入额度。新会话启动多几秒。',
  },
  {
    value: 'print',
    title: 'Claude Code CLI · CLI 模式',
    short: 'CLI 模式',
    detail:
      '用官方 claude -p 的 stream-json 接口运行，延迟最低；官方按 SDK 入口计入额度。',
  },
]

export function normalizeCliMode(value: unknown): CliMode | '' {
  return value === 'interactive' || value === 'print' ? value : ''
}

export function cliModeShort(value: unknown): string {
  const mode = normalizeCliMode(value) || 'interactive'
  return CLI_MODES.find((m) => m.value === mode)?.short ?? mode
}

/**
 * 列表 / 标签用的短名：interactive → TUI（交互模式），print → CLI（-p 模式），
 * api → API（Codex 直连接口），其他 → ''。
 */
export function cliModeTag(value: unknown): 'TUI' | 'CLI' | 'API' | '' {
  if (value === 'api') return 'API'
  const mode = normalizeCliMode(value)
  return mode === 'interactive' ? 'TUI' : mode === 'print' ? 'CLI' : ''
}

/** 一个槽位的推理驱动：槽内跑哪个 CLI、用什么模式。 */
export type SlotDriver = {
  /** 槽内的 CLI：Claude Code CLI / Codex CLI / Antigravity CLI；旧版宿主机上的 Codex 是「Codex 内核」。 */
  cli: string
  /** 完整写法，和推理驱动页同名，例如「Codex CLI · TUI 模式」。 */
  title: string
  /** 给 `CliModeTag`：interactive → TUI，print → CLI，api → API；'' 不挂标签。 */
  mode: CliMode | 'api' | ''
  /** 跟随全局。Codex / Antigravity 只有全局一份设置，总是跟随。 */
  inherited: boolean
}

/**
 * 槽位的推理驱动。Claude 槽看 `resolved_cli_mode`；Codex / Antigravity 槽看
 * `agent_driver`（推理驱动页的全局设置，后端对这两类槽的 `resolved_cli_mode` 恒为 interactive）。
 */
export function slotDriverOf(vm: Vm): SlotDriver {
  const kind = vmKindOf(vm)
  if (kind === 'codex' && vm.codex_driver === 'kernel') {
    return {
      cli: 'Codex 内核',
      title: 'Codex 内核（宿主机）',
      mode: '',
      inherited: true,
    }
  }
  if (kind === 'codex') {
    return vm.agent_driver === 'api'
      ? {
          cli: 'Codex CLI',
          title: 'Codex · API 模式',
          mode: 'api',
          inherited: true,
        }
      : {
          cli: 'Codex CLI',
          title: 'Codex CLI · TUI 模式',
          mode: 'interactive',
          inherited: true,
        }
  }
  if (kind === 'agy') {
    return vm.agent_driver === 'print'
      ? {
          cli: 'Antigravity CLI',
          title: 'Antigravity CLI · CLI 模式',
          mode: 'print',
          inherited: true,
        }
      : {
          cli: 'Antigravity CLI',
          title: 'Antigravity CLI · TUI 模式',
          mode: 'interactive',
          inherited: true,
        }
  }
  const mode = normalizeCliMode(vm.resolved_cli_mode)
  return {
    cli: 'Claude Code CLI',
    title: mode ? `Claude Code CLI · ${cliModeShort(mode)}` : 'Claude Code CLI',
    mode,
    inherited: !vm.cli_mode,
  }
}
