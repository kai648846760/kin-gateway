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
