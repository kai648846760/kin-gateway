import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '@/lib/api'
import { TooltipProvider } from '@/components/ui/tooltip'
import {
  endsSession,
  fetchLogs,
  loadSession,
  openSession,
  retryKeyLogs,
  saveSession,
  type KeyLogRow,
  type KeyLogsSession,
} from './api'
import { filtersToQuery, hasActiveFilters, sameFilters } from './filter-state'
import { KeyLogsPage } from './index'
import { KeyLogsFilterBar } from './key-logs-filters'
import { KeyLogsPagination, KeyLogsTable } from './key-logs-table'
import { keyLogsSearch } from './search'

const ROW: KeyLogRow = {
  id: 'log_1',
  createdAt: '2026-12-04T11:59:00.000Z',
  model: 'claude-opus-5-5',
  reasoningEffort: 'high',
  inputTokens: 1200,
  outputTokens: 300,
  cacheCreationInputTokens: 800,
  cacheReadInputTokens: 5000,
  cacheCreation5mInputTokens: 0,
  cacheCreation1hInputTokens: 800,
  cacheTtlApplied: '1h',
  costUsd: 0.4,
  durationMs: 4200,
  ttftMs: 900,
  generationMs: 3000,
  statusCode: 200,
}

function memoryStorage() {
  const data = new Map<string, string>()
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, String(v)),
    removeItem: (k: string) => void data.delete(k),
  }
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

beforeEach(() => {
  // 测试环境没有浏览器的 location / localStorage（apiBase 要读）
  vi.stubGlobal('location', {
    hostname: 'localhost',
    origin: 'http://localhost',
  })
  vi.stubGlobal('localStorage', memoryStorage())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('key logs table', () => {
  function render(rows: KeyLogRow[], filtered = false) {
    return renderToStaticMarkup(
      <TooltipProvider>
        <KeyLogsTable
          rows={rows}
          loading={false}
          error={null}
          filtered={filtered}
          toolbar={<div>TOOLBAR</div>}
          pagination={{
            page: 1,
            pages: 1,
            total: rows.length,
            pageSize: 50,
            onPageChange: () => {},
            onPageSizeChange: () => {},
          }}
        />
      </TooltipProvider>
    )
  }

  it('shows exactly the eight columns, in order', () => {
    const html = render([ROW])
    const heads = [...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((m) => m[1])
    expect(heads).toEqual([
      '时间',
      '计费模型',
      '思考强度',
      'Tokens',
      '缓存',
      '成本',
      '性能',
      '状态',
    ])
    expect(html).toContain('claude-opus-5-5')
    expect(html).toContain('high')
    expect(html).toContain('1h')
    expect(html).toContain('200')
  })

  it('shows a dash for an unbilled request and an empty state', () => {
    expect(render([{ ...ROW, costUsd: null }])).toMatch(/>-<\/td>/)
    expect(render([])).toContain('这个 Key 还没有请求记录')
    expect(render([], true)).toContain('没有符合筛选条件的请求')
  })

  it('puts the filters above the table and pages below it, never a load-more button', () => {
    const html = render([ROW])
    expect(html.indexOf('TOOLBAR')).toBeLessThan(html.indexOf('<table'))
    expect(html.indexOf('</table>')).toBeLessThan(
      html.indexOf('aria-label="翻页"')
    )
    expect(html).not.toContain('加载更多')
  })
})

describe('key logs pagination', () => {
  /** 按 aria-label 取出整个 <button …> 开始标签（属性顺序不固定）。 */
  function buttonTag(html: string, label: string) {
    const tag = html
      .match(/<button[^>]*>/g)
      ?.find((t) => t.includes(`aria-label="${label}"`))
    expect(tag, label).toBeTruthy()
    return tag!
  }

  function pager(page: number, pages: number, total: number, pageSize = 50) {
    return renderToStaticMarkup(
      <KeyLogsPagination
        page={page}
        pages={pages}
        total={total}
        pageSize={pageSize}
        onPageChange={() => {}}
        onPageSizeChange={() => {}}
      />
    )
  }

  it('shows the row range, the current page and page buttons', () => {
    const html = pager(3, 10, 480)
    expect(html).toContain('显示第 101–150 条，共 480 条')
    expect(buttonTag(html, '第 3 页')).toContain('aria-current="page"')
    expect(buttonTag(html, '第 4 页')).not.toContain('aria-current')
    for (const n of [1, 2, 4, 10])
      expect(html).toContain(`aria-label="第 ${n} 页"`)
    expect(html).toContain('跳至')
  })

  it('disables the way back on the first page and the way on at the last', () => {
    const first = pager(1, 4, 160)
    expect(buttonTag(first, '上一页')).toContain('disabled=""')
    expect(buttonTag(first, '第一页')).toContain('disabled=""')
    expect(buttonTag(first, '下一页')).not.toContain('disabled=""')
    const last = pager(4, 4, 160)
    expect(buttonTag(last, '下一页')).toContain('disabled=""')
    expect(buttonTag(last, '最后一页')).toContain('disabled=""')
    expect(buttonTag(last, '上一页')).not.toContain('disabled=""')
    expect(last).toContain('显示第 151–160 条，共 160 条')
    expect(last).not.toContain('跳至')
  })
})

describe('key logs filters', () => {
  it('turns local days into a half-open ISO window and keeps the other fields', () => {
    const q = filtersToQuery({
      startDate: '2026-12-01',
      endDate: '2026-12-03',
      model: 'claude-opus-5-5',
      effort: 'none',
      status: 'error',
    })
    expect(q.model).toBe('claude-opus-5-5')
    expect(q.effort).toBe('none')
    expect(q.status).toBe('error')
    expect(new Date(q.since!).getTime()).toBe(
      new Date(2026, 11, 1, 0, 0, 0).getTime()
    )
    expect(new Date(q.until!).getTime()).toBe(
      new Date(2026, 11, 4, 0, 0, 0).getTime()
    )
    expect(filtersToQuery({ startDate: '2026-12-01' })).toEqual({})
    expect(hasActiveFilters({})).toBe(false)
    expect(hasActiveFilters({ status: 'success' })).toBe(true)
    expect(sameFilters({ model: '' }, {})).toBe(true)
    expect(sameFilters({ model: 'a' }, {})).toBe(false)
  })

  it('renders a query / reset form and flags edits that are not applied yet', () => {
    const html = (draft: object, applied: object) =>
      renderToStaticMarkup(
        <KeyLogsFilterBar
          filters={draft}
          applied={applied}
          facets={{
            models: [{ value: 'claude-opus-5-5', count: 3 }],
            efforts: [{ value: 'none', count: 1 }],
            statuses: [{ value: 200, count: 3 }],
          }}
          onChange={() => {}}
          onApply={() => {}}
          onReset={() => {}}
        />
      )
    const clean = html({}, {})
    for (const label of [
      '时间范围',
      '计费模型',
      '思考强度',
      '状态',
      '查询',
      '重置',
    ])
      expect(clean).toContain(label)
    expect(clean).not.toContain('条件已修改')
    const edited = html({ status: 'error' }, {})
    expect(edited).toContain('条件已修改')
    expect(edited).toContain('失败')
  })
})

describe('key logs views', () => {
  it('reads the tab from the URL, defaulting to the overview', () => {
    expect(keyLogsSearch({ tab: 'logs' })).toEqual({ tab: 'logs' })
    expect(keyLogsSearch({ tab: 'overview' })).toEqual({})
    expect(keyLogsSearch({ tab: 'admin' })).toEqual({})
    expect(keyLogsSearch({})).toEqual({})
  })

  it('switches overview / logs from the sidebar once a key is open', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    saveSession({
      token: 'kl1.t',
      expires_at: '2099-01-01T00:00:00.000Z',
      key: {
        name: 'demo',
        masked: 'sk-vm-ab…1234',
        status: 'active',
        expires_at: null,
        banned_until: null,
        ban_reason: null,
        created_at: null,
        last_used_at: null,
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {}))
    )
    const html = (tab: 'overview' | 'logs') =>
      renderToStaticMarkup(
        <QueryClientProvider client={new QueryClient()}>
          <TooltipProvider>
            <KeyLogsPage tab={tab} onTabChange={() => {}} />
          </TooltipProvider>
        </QueryClientProvider>
      )
    /** 侧边栏里当前那一项的文字 */
    const current = (markup: string) =>
      [
        ...markup.matchAll(
          /<button[^>]*aria-current="page"[^>]*>(.*?)<\/button>/g
        ),
      ].map((m) => m[1].replace(/<[^>]+>/g, ''))
    const overview = html('overview')
    expect(overview).toContain('data-slot="sidebar"')
    expect(overview).not.toContain('role="tab"')
    expect(current(overview)).toEqual(['总览'])
    expect(overview).toContain('换一个 Key')
    expect(overview).toContain('sk-vm-ab…1234')
    expect(overview).toContain('请求数')
    expect(overview).not.toContain('请求日志')
    const logs = html('logs')
    expect(current(logs)).toEqual(['日志'])
    expect(logs).toContain('请求日志')
    expect(logs).toContain('筛选请求日志')
    expect(logs).not.toContain('平均响应时间')
  })
})

describe('key logs page', () => {
  it('starts at the key input when there is no session', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <KeyLogsPage />
      </QueryClientProvider>
    )
    expect(html).toContain('API Key 用量查询')
    expect(html).toContain('type="password"')
    expect(html).toContain('同一 IP 输错 3 次')
  })
})

describe('key logs api', () => {
  it('exchanges the key for a session token with a bearer header', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          token: 'kl1.a.b.c',
          expires_at: '2099-01-01T00:00:00.000Z',
          key: { name: 'k', masked: 'sk-vm-ab…1234', status: 'active' },
        },
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    const session = await openSession('sk-vm-secret')
    expect(session.token).toBe('kl1.a.b.c')
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('/api/keylogs/session')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ Authorization: 'Bearer sk-vm-secret' })
  })

  it('turns error bodies into ApiError with the server message and code', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse(401, {
          ok: false,
          error: {
            code: 'invalid_api_key',
            message: 'API Key 不存在。再输错 2 次，这个 IP 将被封禁 24 小时。',
            details: { remaining: 2 },
          },
        })
      )
    )
    const err = await openSession('nope').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).status).toBe(401)
    expect((err as ApiError).code).toBe('invalid_api_key')
    expect((err as ApiError).message).toMatch(/再输错 2 次/)
    // 输错 Key 不算「凭证失效」，留在输入框
    expect(endsSession(err)).toBe(false)
  })

  it('asks for a numbered page with only the filters that are set', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        ok: true,
        data: {
          items: [],
          total: 0,
          page: 1,
          page_size: 20,
          pages: 1,
          summary: { cost: 0, tokens: 0 },
        },
      })
    )
    vi.stubGlobal('fetch', fetchMock)
    await fetchLogs('kl1.t', {
      page: 3,
      pageSize: 20,
      model: 'claude-opus-5-5',
      status: 'error',
      effort: '',
      since: '2026-12-01T00:00:00.000Z',
    })
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe(
      '/api/keylogs/logs?page=3&page_size=20&model=claude-opus-5-5&status=error&since=2026-12-01T00%3A00%3A00.000Z'
    )
    expect(init.headers).toEqual({ Authorization: 'Bearer kl1.t' })
  })

  it('knows which errors end the session and never retries a 4xx', () => {
    for (const code of [
      'keylogs_session_invalid',
      'api_key_disabled',
      'keylogs_ip_banned',
    ]) {
      expect(endsSession(new ApiError('x', 401, code))).toBe(true)
    }
    expect(endsSession(new ApiError('x', 429, 'keylogs_rate_limited'))).toBe(
      false
    )
    expect(retryKeyLogs(0, new ApiError('x', 429, 'keylogs_ip_banned'))).toBe(
      false
    )
    expect(retryKeyLogs(0, new ApiError('x', 0))).toBe(true)
    expect(retryKeyLogs(1, new ApiError('x', 0))).toBe(false)
  })

  it('keeps the token for this tab only and drops it once expired', () => {
    vi.stubGlobal('sessionStorage', memoryStorage())
    const session: KeyLogsSession = {
      token: 'kl1.t',
      expires_at: '2026-12-04T12:00:00.000Z',
      key: {
        name: 'k',
        masked: 'sk-vm-ab…1234',
        status: 'active',
        expires_at: null,
        banned_until: null,
        ban_reason: null,
        created_at: null,
        last_used_at: null,
      },
    }
    saveSession(session)
    expect(loadSession(Date.parse('2026-12-04T11:00:00.000Z'))?.token).toBe(
      'kl1.t'
    )
    expect(loadSession(Date.parse('2026-12-04T12:00:01.000Z'))).toBeNull()
    expect(loadSession(Date.parse('2026-12-04T11:00:00.000Z'))).toBeNull()
  })
})
