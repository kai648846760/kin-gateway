import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import type { Vm } from '@/types/panel-vm'
import { SquareTerminal } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { formatSlotEmail, slotRawEmail } from '@/lib/vm-kind'
import { vmRunning } from '@/lib/vm-status'
import { ChoiceTiles, Segmented } from '@/components/choice-tiles'
import { PlatformChip } from '@/components/platform-chip'
import { routingQueryOptions } from '@/features/settings/queries'
import { agentLoginMethodLabel } from '@/features/vm/agent-account-card'
import { AgentCliUpdateButton } from '@/features/wrap/claude-cli-update'
import { CliModeTag } from '@/features/wrap/cli-mode-tag'

export type AgentKind = 'codex' | 'agy'

type Driver = {
  value: string
  /** 和日志、虚拟机页的标签同名：interactive → TUI，print → CLI，api → API。 */
  tag: string
  title: string
  detail: string
}

const AGENT_INFO: Record<
  AgentKind,
  {
    title: string
    about: string
    efforts: string[]
    models: string
    login: string
    /** 驱动方式，第一个是默认。 */
    drivers: Driver[]
  }
> = {
  codex: {
    title: 'Codex CLI',
    about:
      '槽内运行官方 Codex CLI。这里是 Codex 槽位的全局设置，所有 Codex 槽位都跟随它。',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    models:
      'gpt-*：这个 ChatGPT 账号在 Codex 里能用的模型（槽位「账号」页列出）',
    login:
      '槽位「账号」页的登录终端（codex login --device-auth），或导入 auth.json',
    drivers: [
      {
        value: 'tui',
        tag: 'interactive',
        title: 'Codex CLI · TUI 模式',
        detail:
          '在槽内伪终端里运行官方 Codex 交互界面，消息粘贴进输入框；调用方的工具经 MCP 交给 Codex，图片作为附件贴入。新会话启动多几秒。',
      },
      {
        value: 'api',
        tag: 'api',
        title: 'Codex · API 模式',
        detail:
          '用槽内 Codex CLI 自己的登录，按 Codex CLI 的方式直接调用 Codex 接口，延迟最低；工具、图片、联网搜索都可用。',
      },
    ],
  },
  agy: {
    title: 'Antigravity CLI',
    about:
      '槽内运行 Google 官方 Antigravity CLI（agy）。这里是 Antigravity 槽位的全局设置，所有 Antigravity 槽位都跟随它。',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models:
      'gemini-*；账号里的其他模型（如 Claude）写成 agy/<模型名>',
    login: '槽位「账号」页的登录终端（Google 账号）',
    drivers: [
      {
        value: 'tui',
        tag: 'interactive',
        title: 'Antigravity CLI · TUI 模式',
        detail:
          '在槽内伪终端里运行 agy 交互界面，消息粘贴进输入框；调用方的工具经 MCP 交给 agy，图片存到会话目录让它查看。新会话启动多几秒。',
      },
      {
        value: 'print',
        tag: 'print',
        title: 'Antigravity CLI · CLI 模式',
        detail:
          '用 agy -p 的 stream-json 接口运行，流式输出、延迟更低；工具和图片同样可用。每个请求都由 agy 自己发出。',
      },
    ],
  },
}

/**
 * 推理驱动页的 Codex / Antigravity 分页，版式和 Claude Code 分页一致：
 * CLI 卡片（右上角「更新 CLI」）+ 驱动方式 + 默认推理强度，下面是槽位列表。
 */
export function AgentDriverPanel({
  agent,
  vms,
  inference,
  canEdit,
}: {
  agent: AgentKind
  vms: Vm[]
  inference: Record<string, unknown>
  canEdit: boolean
}) {
  const qc = useQueryClient()
  const info = AGENT_INFO[agent]
  const agents = (inference.agents || {}) as Record<
    string,
    { default_effort?: string; driver?: string } | undefined
  >
  const current = String(agents[agent]?.default_effort || '')
  const driver =
    info.drivers.find((d) => d.value === String(agents[agent]?.driver || '')) ||
    info.drivers[0]
  const signedIn = vms.filter((vm) => vm.has_token).length

  const save = useMutation({
    mutationFn: (patch: { default_effort?: string; driver?: string }) =>
      api('/api/panel/routing', {
        method: 'PUT',
        body: JSON.stringify({ inference: { agents: { [agent]: patch } } }),
      }),
    onSuccess: async (_d, patch) => {
      toast.success(
        patch.driver
          ? `${info.title} 已改为「${info.drivers.find((d) => d.value === patch.driver)?.title.split(' · ')[1]}」；新请求立即生效`
          : `${info.title} 默认推理强度已改为${patch.default_effort || '跟随 CLI 默认'}；新请求立即生效`
      )
      await qc.invalidateQueries({ queryKey: routingQueryOptions().queryKey })
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const options = [
    { value: '', label: '跟随 CLI' },
    ...info.efforts.map((e) => ({ value: e, label: e })),
  ]

  return (
    <div className='space-y-5'>
      <section className='space-y-4 rounded-2xl border bg-card p-5 shadow-xs'>
        <div className='flex items-center gap-4'>
          <div className='grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary'>
            <SquareTerminal aria-hidden className='size-5' />
          </div>
          <div className='min-w-0 flex-1'>
            <div className='font-semibold'>{info.title}</div>
            <p className='mt-0.5 text-sm text-muted-foreground'>{info.about}</p>
          </div>
          {canEdit ? (
            <div className='shrink-0'>
              <AgentCliUpdateButton agent={agent} title={info.title} />
            </div>
          ) : null}
        </div>
        <ChoiceTiles
          label={`${info.title} 推理驱动`}
          value={driver.value}
          onChange={(next) => {
            if (!canEdit || next === driver.value || save.isPending) return
            save.mutate({ driver: next })
          }}
          choices={info.drivers.map((d, i) => ({
            value: d.value,
            title: d.title,
            detail: d.detail,
            aside:
              d.value === driver.value
                ? `${vms.length} 个槽在用`
                : i === 0
                  ? '默认'
                  : undefined,
            disabled: !canEdit || save.isPending,
          }))}
        />
        <div className='grid gap-3 text-sm md:grid-cols-[8rem_1fr]'>
          <div className='pt-1 text-muted-foreground'>默认推理强度</div>
          <div className='space-y-1.5'>
            <Segmented
              label={`${info.title} 默认推理强度`}
              value={current}
              onChange={(next) => {
                if (!canEdit || next === current || save.isPending) return
                save.mutate({ default_effort: next })
              }}
              options={options}
            />
            <p className='text-xs text-muted-foreground'>
              请求自己没指定推理强度时用这个；指定了的照请求来。
            </p>
          </div>
          <div className='text-muted-foreground'>模型</div>
          <div>{info.models}</div>
          <div className='text-muted-foreground'>登录</div>
          <div>{info.login}；登录信息留在槽内，由 CLI 自己续期。</div>
        </div>
      </section>

      <section className='space-y-3'>
        <div className='flex flex-wrap items-center gap-3'>
          <h3 className='font-semibold'>槽位</h3>
          <span className='text-sm text-muted-foreground'>
            {vms.length} 个 · 已登录 {signedIn}
          </span>
        </div>
        <div
          role='table'
          aria-label={`${info.title} 槽位`}
          className='overflow-hidden rounded-xl border bg-card'
        >
          <div
            role='row'
            className='hidden items-center gap-4 border-b bg-muted/40 px-5 py-2.5 text-xs text-muted-foreground md:grid md:grid-cols-[minmax(160px,1fr)_90px_100px_minmax(200px,1.2fr)_minmax(140px,0.8fr)_70px_90px]'
          >
            <div role='columnheader'>虚拟机</div>
            <div role='columnheader'>推理驱动</div>
            <div role='columnheader'>运行</div>
            <div role='columnheader'>账号</div>
            <div role='columnheader'>登录方式</div>
            <div role='columnheader'>模型</div>
            <div role='columnheader' />
          </div>
          <div role='rowgroup' className='divide-y'>
            {vms.map((vm) => {
              const email = slotRawEmail(vm)
              return (
                <div
                  key={vm.id}
                  role='row'
                  className='grid items-center gap-x-4 gap-y-1 px-5 py-3 text-sm md:grid-cols-[minmax(160px,1fr)_90px_100px_minmax(200px,1.2fr)_minmax(140px,0.8fr)_70px_90px]'
                >
                  <div role='cell' className='flex min-w-0 items-center gap-2'>
                    <PlatformChip vm={vm} />
                    <span className='truncate font-medium'>
                      {vm.name || vm.id}
                    </span>
                    <span className='font-mono text-xs text-muted-foreground'>
                      {vm.id}
                    </span>
                  </div>
                  <div role='cell'>
                    <CliModeTag mode={driver.tag} inherited />
                  </div>
                  <div role='cell' className='text-muted-foreground'>
                    {vmRunning(vm) ? '运行中' : vm.status || '—'}
                  </div>
                  <div role='cell' className='min-w-0 truncate'>
                    {vm.has_token ? (
                      email ? (
                        formatSlotEmail(email)
                      ) : (
                        '已登录'
                      )
                    ) : (
                      <span className='text-muted-foreground'>未登录</span>
                    )}
                  </div>
                  <div role='cell' className='text-muted-foreground'>
                    {agentLoginMethodLabel(vm)}
                  </div>
                  <div role='cell' className='tabular-nums'>
                    {vm.agent_models?.length ? vm.agent_models.length : '—'}
                  </div>
                  <div role='cell'>
                    <Link
                      to='/vm/$id'
                      params={{ id: vm.id }}
                      className='text-sm underline underline-offset-4'
                    >
                      {vm.has_token ? '查看账号' : '去登录'}
                    </Link>
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        <p className='text-xs leading-relaxed text-muted-foreground'>
          TUI = TUI 模式（伪终端里运行官方交互界面）；
          {agent === 'codex'
            ? 'API = API 模式（用槽内 CLI 的登录直连 Codex 接口）'
            : 'CLI = CLI 模式（agy -p stream-json）'}
          。虚线框的标签表示跟随全局。
        </p>
      </section>
    </div>
  )
}
