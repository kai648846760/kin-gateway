import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { cliModeTag } from '@/features/wrap/cli-mode'

const STYLES = {
  TUI: 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950/30 dark:text-violet-300',
  CLI: 'border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-700 dark:bg-slate-900/40 dark:text-slate-300',
  API: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950/30 dark:text-sky-300',
} as const

const TITLES = {
  TUI: 'TUI 模式：伪终端里运行官方 CLI 的交互界面',
  CLI: 'CLI 模式：官方 CLI 的 -p（stream-json）接口',
  API: 'API 模式：用槽内 CLI 的登录直接调用厂商接口',
} as const

/**
 * 推理驱动标签：TUI = 交互模式，CLI = -p 模式，API = 直连接口。不认识的值不渲染（返回 fallback）。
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
