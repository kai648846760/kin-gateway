import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { RefusalGuardConfig } from '@/types/panel-routing'
import { RefusalRecords } from './refusal-settings'

const SESSION = '15abe675-ca2d-4efb-a69c-ad1f93d55b8c'

const base: RefusalGuardConfig = {
  enabled: true,
  similarity_enabled: true,
  similarity: 90,
  device_block_enabled: true,
  risk_audit: {
    ban_steps: [10, 1440, 0],
    blocked_tools: [],
    block_system_prompt_rewrite: true,
    upstream_policy_phrases: [],
    downgrade_pool: '',
    downgrade_endpoint: '',
    downgrade_model: '',
    route_margin: 0.15,
    model_margin: 0.05,
  },
  session_block_enabled: true,
  count: 0,
  items: [],
  device_count: 0,
  devices: [],
  session_count: 0,
  sessions: [],
}

const state = { data: base }

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>()
  return {
    ...actual,
    useQuery: () => ({ data: state.data, isLoading: false, isError: false }),
  }
})

function renderRecords() {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <RefusalRecords onOpen={() => {}} />
    </QueryClientProvider>
  )
}

describe('refused session blocks on the risk page', () => {
  it('lists a permanently blocked session and offers an unblock action', () => {
    state.data = {
      ...base,
      session_count: 1,
      sessions: [
        {
          session_id: SESSION,
          first_seen_at: '2026-12-01T04:58:49.713Z',
          last_seen_at: '2026-12-01T07:21:14.897Z',
          hit_count: 248,
          source_request_id: 'req-fixture',
          account_id: 'acct-fixture',
          model: 'claude-opus-5-5',
          preview: '一个此前被上游拒答的请求',
          reason: 'upstream_refusal',
        },
      ],
    }
    const html = renderRecords()
    expect(html).toContain('拒答会话封锁')
    expect(html).toContain(SESSION)
    expect(html).toContain('一个此前被上游拒答的请求')
    expect(html).toContain('全部解除')
    expect(html).toContain('解除')
  })

  it('names the reason a session was blocked', () => {
    const row = {
      first_seen_at: '2026-12-03T21:23:37.000Z',
      last_seen_at: '2026-12-03T21:29:55.000Z',
      hit_count: 0,
      source_request_id: 'req-fixture',
      account_id: 'acct-fixture',
      model: 'claude-opus-5-5',
      preview: null,
    }
    state.data = {
      ...base,
      session_count: 2,
      sessions: [
        { ...row, session_id: SESSION, reason: 'third_party_client' },
        { ...row, session_id: `${SESSION.slice(0, -1)}d`, reason: 'upstream_refusal' },
      ],
    }
    const html = renderRecords()
    expect(html).toContain('第三方客户端（额外用量）')
    expect(html).toContain('上游拒答')
    expect(html).not.toContain('third_party_client')
  })

  it('says so when no session is blocked', () => {
    state.data = base
    const html = renderRecords()
    expect(html).toContain('还没有被封锁的会话。')
  })
})
