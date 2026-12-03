import { type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { VmTable } from './vm-list-table'
import { VmSchedulingBlock, VmSchedulingEditor } from './vm-scheduling'

vi.mock('./vm-actions-context', () => ({ useVmActions: () => ({}) }))
vi.mock('./vm-action-menu', () => ({ VmActionMenu: () => null }))
vi.mock('./vm-perms', () => ({ useVmPerms: () => ({ admin: false }) }))
vi.mock('./use-vm-column-order', () => ({
  useVmColumnOrder: () => ({
    order: ['vm', 'sched', 'status'],
    isDefault: true,
  }),
}))
vi.mock('@/components/ui/dialog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/components/ui/dialog')>()),
  DialogContent: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

function render(over: Partial<Vm> = {}) {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <VmTable vms={[{ id: 'vm-01', email: 'account@example.com', ...over }]} />
    </QueryClientProvider>,
  )
}

describe('VM scheduling priority', () => {
  it('groups the three Claude seat PATCH fields under one VM type check', () => {
    const source = readFileSync(new URL('./vm-scheduling.tsx', import.meta.url), 'utf8')
    const guards = [...source.matchAll(/if \(!isCodexVm\(vm\)\) \{([^}]+)\}/g)]
    const fields = ['session_slots', 'max_primary_sessions', 'max_subagents_per_session']
    expect(guards.some(([, block]) => fields.every((field) => block.includes(`knob('${field}',`)))).toBe(true)
  })

  it.each(['anthropic', 'openai'] as const)('shows and edits the same %s priority throughout the panel', (platform) => {
    const vm: Vm = {
      id: 'vm-01',
      platform,
      schedule_level: 8,
      schedule_level_mode: 'manual',
      weight: 42,
    }
    const list = render(vm)
    expect(list).toContain('>调度 · 优先级</div>')
    expect(list).toMatch(/text-blue-800[^\"]*shadow-\[inset_0_0_0_1px_currentColor\][^\"]*\"[^>]*>P8</)
    expect(list).not.toMatch(/等级|权重/)

    const detail = renderToStaticMarkup(<VmSchedulingBlock vm={vm} />)
    expect(detail).toContain('>调度优先级</span>')
    expect(detail).toContain('>8 · 手动</span>')

    const editor = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <VmSchedulingEditor vm={vm} />
      </QueryClientProvider>,
    )
    expect(editor).toContain('role="radiogroup" aria-label="调度优先级"')
    expect(editor).toMatch(/role="radio" aria-checked="true"[^>]*>8</)
  })

  it('does not substitute legacy weight when priority is missing', () => {
    expect(render({ weight: 4 })).toMatch(/>P—</)
  })
})

describe('VM row interaction and health', () => {
  it('shows family limits and the waiting children on a Claude root seat', () => {
    const vm: Vm = {
      id: 'vm-01',
      session_slots: 6,
      seats_max: 2,
      max_primary_sessions: 2,
      max_primary_sessions_override: true,
      max_subagents_per_session: 0,
      max_subagents_per_session_override: true,
      seat_sessions: [
        {
          index: 0,
          session_id: 'root',
          state: 'idle',
          inflight: 0,
          subagents_running: 0,
          subagents_queued: 2,
          subagents_max: 0,
        },
      ],
    }
    const block = renderToStaticMarkup(<VmSchedulingBlock vm={vm} />)
    expect(block).toContain('主会话上限')
    expect(block).toContain('子代理 0/0 · 排队 2')
    expect(block).toContain('本槽钉住；全局 关闭')
    expect(renderToStaticMarkup(<VmSchedulingBlock vm={{ id: 'legacy' }} />)).toContain(
      '关闭(子代理各占一个席位)',
    )
    const editor = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <VmSchedulingEditor vm={vm} />
      </QueryClientProvider>,
    )
    expect(editor).toContain('默认控制同时占用的客户端会话席位数')
    expect(editor).toContain('跟随 · 6')
    expect(editor).toMatch(/<select[^>]*aria-label="每会话子代理上限"/)
    expect(editor).toContain('<option value="20">20</option>')
  })

  it('opens detail from a left button and exposes a separate expand control', () => {
    const html = render()
    expect(html).toContain('aria-label="打开 vm-01 详情页"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('aria-controls="vm-row-detail-vm-01"')
    expect(html).not.toContain('role="button"')
  })

  it('shows request success rate and never infers health without requests', () => {
    const buckets = Array.from({ length: 48 }, (_, i): [number, number] => (i === 47 ? [99, 1] : [0, 0]))
    const html = render({ health_24h: buckets })
    expect(html).toContain('>99.0%</b>')
    expect(html).toContain('>99/100</span>')
    expect(render({ health_24h: null })).toContain('无请求')
    expect(render({ health_24h: null })).not.toContain('主机内存紧张')
  })
})

describe('VM list summary and toggles', () => {
  it('renders the fleet summary and both list toggles', () => {
    const buckets = Array.from({ length: 48 }, (_, i): [number, number] => (i === 47 ? [9, 1] : [0, 0]))
    const html = render({ health_24h: buckets, seats_used: 1, seats_max: 4 })
    expect(html).toContain('aria-label="全局汇总"')
    expect(html).toContain('>在池</div>')
    expect(html).toContain('>今日请求数</button>')
    expect(html).toContain('>近 24h 请求</div>')
    expect(html).not.toContain('>24h 请求')
    expect(html).toContain('北京时间今日 0')
    expect(html).toContain('>7 天窗口花费</button>')
    expect(html).toContain('>7 天窗口花费</div>')
    expect(html.match(/7 天窗口花费/g)).toHaveLength(2)
    expect(html).not.toContain('7D 花费')
    expect(html).not.toContain('>今日</div>')
    expect(html).toContain('>90.0%</b>')
    expect(html).toContain('失败 1')
    expect(html).toMatch(/aria-pressed="false"[^>]*>.*按状态分组/)
    expect(html).toMatch(/aria-pressed="false"[^>]*>.*次要信息常显/)
    expect(html).toContain('data-pin="false"')
  })
})

describe('quota columns per slot kind', () => {
  const table = (vms: Vm[]) =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <VmTable vms={vms} />
      </QueryClientProvider>,
    )

  it('drops the 5H column when no Claude slot is listed and tags the agent driver', () => {
    const html = table([
      {
        id: 'vm-02',
        platform: 'openai',
        family: 'codex',
        agent: 'codex',
        agent_driver: 'api',
        resolved_cli_mode: 'interactive',
        has_token: true,
        codex_usage: {
          windows: [
            { id: '5h', used_percent: 80, window_minutes: 300 },
            { id: '7d', used_percent: 30, window_minutes: 10080 },
          ],
        },
      },
    ])
    expect(html).not.toContain('>5H<')
    expect(html).toContain('>7D<')
    expect(html).toContain('7D 用量 30%')
    expect(html).not.toContain('80%')
    expect(html).toContain('data-cli-mode="API"')
    expect(html).not.toContain('data-cli-mode="TUI"')
  })

  it('shows the busiest weekly Antigravity model group in the 7D column', () => {
    const html = table([
      {
        id: 'vm-03',
        platform: 'google',
        family: 'agy',
        agent: 'agy',
        has_token: true,
        agy_quota: {
          groups: [
            { id: 'g1', label: 'Gemini', used_percent: 70, window_minutes: 10080 },
            { id: 'g2', label: 'Other', used_percent: 40, window_minutes: 10080 },
          ],
        },
      },
    ])
    expect(html).not.toContain('>5H<')
    expect(html).toContain('Gemini 用量 70%')
    expect(html).not.toContain('不适用')
  })

  it('keeps the 5H column for Claude and leaves Codex rows blank there', () => {
    const html = table([
      { id: 'vm-01', platform: 'anthropic', has_token: true },
      { id: 'vm-02', platform: 'openai', family: 'codex', has_token: true },
    ])
    expect(html).toContain('>5H<')
    // Claude: 5H + 7D unprobed; Codex: 7D only
    expect(html.match(/未探测/g)).toHaveLength(3)
  })
})
