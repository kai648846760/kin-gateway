import { useEffect, useRef, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { Copy, ExternalLink, Keyboard, SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { agentLoginHints } from '@/lib/agent-login-hints'
import type { AgentKind } from '@/lib/agent-login-hints'
import { copyText } from '@/lib/clipboard'
import { importErrorMessage } from '@/lib/import-errors'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  type LoginTerminalHandle,
  WsTerminal,
} from '@/components/ws-terminal-lazy'
import { prepareLoginTerminal } from './login-terminal-start'

const COPY: Record<
  AgentKind,
  { title: string; command: string; intro: string; codeLabel: string }
> = {
  codex: {
    title: 'Codex 登录',
    command: 'codex login --device-auth',
    intro:
      '在槽内运行官方 Codex CLI 登录（走本槽出口）。终端会给出一个网址和一次性代码：在浏览器打开网址、登录 ChatGPT 账号并输入代码，终端会自己完成。若提示设备代码登录未开启，先在 ChatGPT「设置 → 安全」里开启 Codex 设备代码授权。登录信息只保存在本槽，由 Codex CLI 自己续期。',
    codeLabel: '一次性代码',
  },
  agy: {
    title: 'Antigravity 登录',
    command: 'agy acp --login',
    intro:
      '在槽内运行 Google Antigravity CLI 登录（走本槽出口）。终端会给出 Google 登录链接：在浏览器打开、登录 Google 账号，再把页面显示的授权码粘贴到下面（或直接粘贴进终端）并回车。登录信息只保存在本槽，由 Antigravity CLI 自己续期。',
    codeLabel: '授权码',
  },
}

/**
 * 槽内官方 CLI 登录（codex / agy）。凭证由 CLI 自己写进槽位 home，面板只读取
 * 是否已登录；终端结束且找到凭证后槽位即可调度。
 */
export function AgentLogin({
  vm,
  agent,
  disabled,
  onLogin,
}: {
  vm: Vm
  agent: AgentKind
  disabled?: boolean
  onLogin?: () => void | Promise<void>
}) {
  const copy = COPY[agent]
  const [expanded, setExpanded] = useState(false)
  const [output, setOutput] = useState('')
  const [connected, setConnected] = useState(false)
  const [committed, setCommitted] = useState(false)
  const [code, setCode] = useState('')
  const terminal = useRef<LoginTerminalHandle>(null)
  const qc = useQueryClient()
  const root = `/api/panel/vms/${encodeURIComponent(vm.id)}`

  // 登录成功：刷新槽位数据（账号、模型、可调度），稍后自动收起面板。
  useEffect(() => {
    if (!committed) return
    void qc.invalidateQueries()
    const timer = setTimeout(() => {
      setExpanded(false)
      setOutput('')
      setCode('')
      setConnected(false)
    }, 1500)
    return () => clearTimeout(timer)
  }, [committed, qc])
  const start = useMutation({ mutationFn: () => prepareLoginTerminal(vm) })
  const hints = agentLoginHints(agent, output)

  function expand(next: boolean) {
    setExpanded(next)
    setOutput('')
    setCode('')
    setConnected(false)
    if (next) {
      setCommitted(false)
      start.mutate()
    }
  }

  return (
    <div className='space-y-2'>
      <p className='text-xs text-muted-foreground'>{copy.intro}</p>
      {vm.has_token ? (
        <p className='text-xs text-primary'>
          本槽已登录{vm.email ? `：${vm.email}` : ''}。重新登录会替换当前账号。
        </p>
      ) : null}
      <Button
        type='button'
        size='sm'
        disabled={disabled || start.isPending}
        onClick={() => expand(!expanded)}
      >
        <SquareTerminal className='size-4' aria-hidden='true' />
        {expanded ? '收起登录终端（放弃本次登录）' : '打开登录终端'}
      </Button>
      {expanded ? (
        <section
          aria-label={copy.title}
          className='flex flex-col gap-0 overflow-hidden rounded-lg border'
        >
          <header className='flex shrink-0 flex-col gap-2 border-b px-4 py-3'>
            <div className='flex items-center justify-between gap-2'>
              <h3 className='text-sm font-semibold'>{copy.title}</h3>
              <Button
                type='button'
                size='sm'
                variant='ghost'
                onClick={() => expand(false)}
              >
                {committed ? '完成收起' : '收起'}
              </Button>
            </div>
            {committed ? (
              <p role='status' className='text-sm font-medium text-primary'>
                登录成功，槽位已可调度，可以收起此面板。
              </p>
            ) : null}
          </header>
          <div className='grid min-w-0 shrink-0 gap-4 px-4 py-4 md:grid-cols-2'>
            <div className='min-w-0 space-y-2'>
              <Label htmlFor={`agent-login-url-${vm.id}`}>登录链接</Label>
              <Input
                id={`agent-login-url-${vm.id}`}
                readOnly
                value={committed ? '' : hints.url}
                placeholder={committed ? '登录已完成' : '等待终端输出链接…'}
                className='h-10 min-w-0 font-mono text-base md:text-sm'
              />
              <div className='flex flex-wrap items-center gap-2'>
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  disabled={!hints.url || committed}
                  onClick={async () => {
                    if (await copyText(hints.url)) toast.success('已复制链接')
                    else toast.error('复制失败，请在终端里选中链接手动复制')
                  }}
                >
                  <Copy className='size-4' aria-hidden='true' />
                  复制链接
                </Button>
                {hints.url && !committed ? (
                  <Button asChild size='sm' variant='outline'>
                    <a href={hints.url} target='_blank' rel='noreferrer'>
                      <ExternalLink className='size-4' aria-hidden='true' />
                      打开登录页
                    </a>
                  </Button>
                ) : null}
              </div>
              {agent === 'codex' && hints.code && !committed ? (
                <p className='text-sm'>
                  {copy.codeLabel}：
                  <span className='font-mono font-semibold tracking-wider'>
                    {hints.code}
                  </span>
                </p>
              ) : null}
            </div>
            {agent === 'agy' ? (
              <form
                className='min-w-0 space-y-2'
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!code.trim() || !terminal.current?.paste(code.trim()))
                    return
                  setCode('')
                }}
              >
                <Label htmlFor={`agent-login-code-${vm.id}`}>
                  {copy.codeLabel}
                </Label>
                <Input
                  id={`agent-login-code-${vm.id}`}
                  type='password'
                  value={code}
                  onChange={(event) => setCode(event.target.value)}
                  placeholder='Google 页面显示的授权码'
                  autoComplete='off'
                  spellCheck={false}
                  disabled={!connected || committed}
                  className='h-10 min-w-0 font-mono text-base md:text-sm'
                />
                <Button
                  type='submit'
                  size='sm'
                  disabled={!connected || !code.trim() || committed}
                >
                  提交授权码
                </Button>
              </form>
            ) : (
              <p className='text-xs text-muted-foreground'>
                在浏览器完成后不用回到这里操作，终端会自动结束并保存登录。
              </p>
            )}
          </div>
          <div
            aria-label={`${copy.title}交互终端`}
            className='flex h-[clamp(12rem,32dvh,24rem)] min-h-0 w-full min-w-0 shrink-0 flex-col border-t bg-[#0b0d10] px-3 py-3 text-zinc-100 sm:px-5'
          >
            <div className='mb-2 flex shrink-0 items-center gap-3 text-sm'>
              <p className='min-w-0 flex-1 font-mono'>{copy.command}</p>
              {expanded && start.isSuccess ? (
                <Button
                  type='button'
                  variant='ghost'
                  className='shrink-0 text-zinc-300 hover:bg-zinc-800 hover:text-white'
                  onClick={() => terminal.current?.focus()}
                >
                  <Keyboard className='size-4' aria-hidden='true' />
                  <span className='sr-only sm:not-sr-only'>聚焦终端</span>
                </Button>
              ) : null}
            </div>
            {start.isError ? (
              <div className='space-y-2'>
                <p role='alert' className='text-sm wrap-anywhere'>
                  {importErrorMessage(start.error)}
                </p>
                <Button type='button' size='sm' onClick={() => start.mutate()}>
                  重试准备终端
                </Button>
              </div>
            ) : expanded && start.isSuccess ? (
              <WsTerminal
                ref={terminal}
                ticketPath={`${root}/shell-ticket`}
                socketPath={`${root}/shell`}
                officialLogin
                fontSize={14}
                onOutput={(text) =>
                  setOutput((previous) => (previous + text).slice(-20_000))
                }
                onConnectionChange={setConnected}
                canReconnect={!committed}
                onReconnect={() => {
                  setOutput('')
                  setConnected(false)
                }}
                onLogin={() => {
                  setCommitted(true)
                  setCode('')
                  toast.success(`${copy.title}成功`)
                  void onLogin?.()
                }}
              />
            ) : (
              <p role='status' className='text-sm text-zinc-300'>
                正在准备登录终端…
              </p>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}
