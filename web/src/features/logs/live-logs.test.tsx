import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { ActiveSessionsList } from '@/features/logs/active-sessions-list'
import { LOGS_TABLE_COLUMNS } from '@/features/logs/column-visibility'
import { StatusBadge } from '@/features/logs/log-cells'
import { logColumnWidths } from '@/features/logs/log-column-widths'
import {
  formatElapsed,
  isInFlightLog,
  sessionInflightState,
  liveStartedAtMs,
  livePhaseLabel,
} from '@/features/logs/log-display'
import { activeSessionsQueryOptions } from '@/features/logs/queries'
import { sessionDisplay } from '@/features/statistics/stats-format'
import { cliModeTag } from '@/features/wrap/cli-mode'
import { CliModeTag } from '@/features/wrap/cli-mode-tag'

describe('进行中的请求', () => {
  it('只认后端标记的 inFlight', () => {
    expect(isInFlightLog({ inFlight: true })).toBe(true)
    expect(isInFlightLog({ inFlight: false })).toBe(false)
    expect(isInFlightLog({})).toBe(false)
  })

  it('开始时刻优先取 live.startedAt', () => {
    expect(
      liveStartedAtMs({
        createdAt: '2026-11-29T00:00:00.000Z',
        live: {
          phase: 'running',
          startedAt: '2026-11-29T00:00:05.000Z',
          elapsedMs: 0,
        },
      })
    ).toBe(Date.parse('2026-11-29T00:00:05.000Z'))
    expect(liveStartedAtMs({ createdAt: '2026-11-29T00:00:00.000Z' })).toBe(
      Date.parse('2026-11-29T00:00:00.000Z')
    )
    expect(liveStartedAtMs({ createdAt: '' })).toBeNull()
  })

  it('阶段和已耗时文案', () => {
    expect(livePhaseLabel('routing')).toBe('调度中')
    expect(livePhaseLabel('running')).toBe('进行中')
    expect(livePhaseLabel(null)).toBe('进行中')
    expect(formatElapsed(999)).toBe('0s')
    expect(formatElapsed(12_400)).toBe('12s')
    expect(formatElapsed(65_000)).toBe('1m05s')
  })

  it('状态列显示进行中，而不是「未知」', () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <StatusBadge statusCode={null} inFlight livePhase='routing' />
      </TooltipProvider>
    )
    expect(html).toContain('data-in-flight="true"')
    expect(html).toContain('调度中')
    expect(html).not.toContain('未知')
  })
})

describe('推理驱动列', () => {
  it('列可隐藏、有宽度', () => {
    expect(LOGS_TABLE_COLUMNS.find((c) => c.id === 'cliMode')?.label).toBe(
      '推理驱动'
    )
    expect(logColumnWidths([]).cliMode.basis).toBeGreaterThan(0)
    // 进行中的徽标（转圈 + 三个字）放得下。
    const live = { inFlight: true } as Parameters<
      typeof logColumnWidths
    >[0][number]
    expect(logColumnWidths([live]).status.basis).toBeGreaterThanOrEqual(84)
    expect(logColumnWidths([]).status.basis).toBe(64)
  })

  it('TUI = 交互模式，CLI = -p 模式，API = 直连接口', () => {
    expect(cliModeTag('interactive')).toBe('TUI')
    expect(cliModeTag('print')).toBe('CLI')
    expect(cliModeTag('api')).toBe('API')
    expect(cliModeTag(null)).toBe('')
    expect(renderToStaticMarkup(<CliModeTag mode='interactive' />)).toContain(
      '>TUI<'
    )
    expect(renderToStaticMarkup(<CliModeTag mode='api' />)).toContain('>API<')
    expect(
      renderToStaticMarkup(<CliModeTag mode='print' inherited />)
    ).toContain('border-dashed')
    expect(renderToStaticMarkup(<CliModeTag mode={null} fallback='-' />)).toBe(
      '-'
    )
  })
})

describe('活跃 Session 的进行中状态', () => {
  it('解析进行中与并发数', () => {
    expect(sessionInflightState({})).toEqual({
      inProgress: false,
      inflightCount: 0,
    })
    expect(sessionInflightState({ inflightCount: 2 })).toEqual({
      inProgress: true,
      inflightCount: 2,
    })
    expect(sessionInflightState({ inProgress: true }).inProgress).toBe(true)
  })

  it('统计面板：进行中优先于失败 / 刚完成', () => {
    const now = Date.parse('2026-11-29T00:00:30Z')
    const base = { lastStatus: 500, lastAt: '2026-11-29T00:00:00Z' }
    expect(sessionDisplay(base, now).label).toBe('FAIL')
    const run = sessionDisplay(
      { ...base, inProgress: true, inflightCount: 3 },
      now
    )
    expect(run.label).toBe('RUN')
    expect(run.tooltip).toContain('3')
  })

  it('会话列表：转圈、进行中 ×N、标题计数', () => {
    const session = {
      sessionId: 'sess-a',
      oneOff: false,
      clientSessionId: null,
      userName: 'loki',
      keyName: 'k',
      providerName: null,
      vmId: null,
      vmName: null,
      model: 'claude-sonnet-4-5',
      firstAt: '2026-11-29T00:00:00Z',
      lastAt: '2026-11-29T00:00:10Z',
      requests: 1,
      lastStatus: 500,
      lastDurationMs: 100,
      totalTokens: 10,
      totalCost: 0,
    }
    const qc = new QueryClient()
    qc.setQueryData(activeSessionsQueryOptions(false).queryKey, {
      minutes: 5,
      total: 2,
      oneOffTotal: 0,
      inProgressTotal: 1,
      sessions: [
        { ...session, inProgress: true, inflightCount: 2 },
        { ...session, sessionId: 'sess-b' },
      ],
    })
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <ActiveSessionsList
          autoRefreshEnabled={false}
          onSelectSession={() => {}}
        />
      </QueryClientProvider>
    )
    expect(html).toContain('进行中 ×2')
    expect(html).toContain('1 进行中')
    expect(html.match(/data-slot="session-in-progress"/g)?.length).toBe(1)
    expect(html).toContain('animate-spin text-sky-500')
    // sess-a has 10 finished tokens; an in-flight-only session would show '…'.
    expect(html).not.toContain('1 次 · …')
  })
})
