import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { cliModeTag } from '@/features/wrap/cli-mode'

const STYLES = {
  Tui: 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/30 dark:text-violet-300',
  Cli: 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-300',
} as const

const TITLES = {
  Tui: '交互模式：伪终端里运行官方交互界面（CLI 入口）',
  Cli: '-p 模式：claude -p stream-json（SDK 入口）',
} as const

/**
 * 推理驱动标签：Tui = 交互模式，Cli = -p 模式。不认识的值不渲染（返回 fallback）。
 * 日志列、虚拟机页、推理驱动页共用。
 */
export function CliModeTag({
  mode,
  inherited = false,
  className,
  fallback = null,
}: {
  mode: unknown
  /** 跟随全局得到的：虚线边框区分「单独设置」。 */
  inherited?: boolean
  className?: string
  fallback?: ReactNode
}) {
  const tag = cliModeTag(mode)
  if (!tag) return <>{fallback}</>
  return (
    <span
      data-cli-mode={tag}
      title={inherited ? `${TITLES[tag]} · 跟随全局` : TITLES[tag]}
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded border px-1 font-mono text-[10px] leading-none font-medium',
        STYLES[tag],
        inherited && 'border-dashed',
        className
      )}
    >
      {tag}
    </span>
  )
}
