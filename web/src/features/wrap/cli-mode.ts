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
    title: 'Claude Code CLI · 交互模式',
    short: '交互模式',
    detail:
      '在槽内的伪终端里运行官方交互界面，消息像真人一样粘贴进输入框，官方按 CLI 入口计入额度。新会话启动多几秒。',
  },
  {
    value: 'print',
    title: 'Claude Code CLI · -p 模式',
    short: '-p 模式',
    detail:
      '用官方 claude -p 的 stream-json 接口运行，延迟最低；官方按 SDK 入口计入额度。',
  },
]

export function normalizeCliMode(value: unknown): CliMode | '' {
  return value === 'interactive' || value === 'print' ? value : ''
}

export function cliModeShort(value: unknown): string {
  const mode = normalizeCliMode(value) || 'print'
  return CLI_MODES.find((m) => m.value === mode)?.short ?? mode
}

/** 列表 / 标签用的短名：interactive → Tui，print → Cli，其他 → ''。 */
export function cliModeTag(value: unknown): 'Tui' | 'Cli' | '' {
  const mode = normalizeCliMode(value)
  return mode === 'interactive' ? 'Tui' : mode === 'print' ? 'Cli' : ''
}
