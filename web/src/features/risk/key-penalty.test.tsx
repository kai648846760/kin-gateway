import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type {
  KeyPenaltyRule,
  KeyPenaltySnapshot,
} from '@/types/panel-key-penalty'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { KeyPenaltyPage } from './key-penalty'
import {
  newPenaltyRule,
  penaltyRuleProblems,
  ruleSummary,
} from './key-penalty-model'
import { riskSearch } from './model'

const CODES = [
  {
    code: 'claude_code_only',
    label: '非官方客户端',
    hint: '403：当前仅允许官方 Claude Code / Claude Desktop 客户端调用 Claude 模型',
  },
  { code: 'refusal_guard', label: '拒答拦截', hint: '400' },
]

const RULE: KeyPenaltyRule = {
  id: 'cc',
  name: '',
  enabled: true,
  codes: ['claude_code_only'],
  threshold: 3,
  window_minutes: 0,
  ban_steps: [60, 1440, 0],
}

const snapshot: KeyPenaltySnapshot = {
  config: { rules: [RULE] },
  codes: CODES,
  banned_count: 1,
  keys: [
    {
      key_id: 'key-1',
      key_name: 'team-a',
      key_masked: 'sk-vm-ab…wxyz',
      key_status: 'active',
      key_deleted: false,
      user_id: 7,
      user_name: 'alice',
      state: 'banned',
      offenses: 1,
      banned_at: '2026-12-04T12:00:00.000Z',
      banned_until: '2026-12-04T13:00:00.000Z',
      ban_rule_id: 'cc',
      ban_reason: '累计 3 次「非官方客户端」（claude_code_only）',
      ban_request_id: 'req-3',
      last_hit_at: '2026-12-04T12:00:00.000Z',
      last_hit_code: 'claude_code_only',
      last_hit_request_id: 'req-3',
      updated_at: '2026-12-04T12:00:00.000Z',
      hits: [],
    },
    {
      key_id: 'key-2',
      key_name: 'team-b',
      key_masked: 'sk-vm-cd…1234',
      key_status: 'active',
      key_deleted: false,
      user_id: null,
      user_name: null,
      state: 'watching',
      offenses: 0,
      banned_at: null,
      banned_until: null,
      ban_rule_id: null,
      ban_reason: null,
      ban_request_id: null,
      last_hit_at: '2026-12-04T12:00:00.000Z',
      last_hit_code: 'claude_code_only',
      last_hit_request_id: 'req-9',
      updated_at: '2026-12-04T11:00:00.000Z',
      hits: [{ rule_id: 'cc', count: 2, threshold: 3 }],
    },
  ],
}

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>()
  return {
    ...actual,
    useQuery: () => ({ data: snapshot, isLoading: false, error: null }),
  }
})

function render() {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <KeyPenaltyPage onOpenSource={() => {}} onDirtyChange={() => {}} />
    </QueryClientProvider>
  )
}

describe('risk audit 惩罚 tab', () => {
  it('is its own page of the risk audit', () => {
    expect(riskSearch({ view: 'penalty' })).toEqual({ view: 'penalty' })
    expect(riskSearch({ view: 'nope' })).toEqual({ view: 'status' })
  })

  it('shows the rule, the banned key first, and an unban action', () => {
    const html = render()
    expect(html).toContain('惩罚规则')
    expect(html).toContain('累计 3 次「非官方客户端」→ 封 1 小时 → 1 天 → 永久')
    expect(html).toContain('1 条启用')
    // the default filter is the banned keys
    expect(html).toContain('team-a')
    expect(html).toContain('sk-vm-ab…wxyz')
    expect(html).toContain('用户 alice')
    expect(html).toContain('封禁中')
    expect(html).toContain('已被封 1 次')
    expect(html).toContain('查看触发请求')
    expect(html).toContain('解封')
    expect(html).not.toContain('team-b')
  })
})

describe('penalty rule model', () => {
  it('summarizes a windowed rule', () => {
    expect(
      ruleSummary(
        {
          ...RULE,
          name: '',
          codes: ['claude_code_only', 'refusal_guard'],
          window_minutes: 60,
          ban_steps: [10, 4320],
        },
        CODES
      )
    ).toBe('1 小时内累计 3 次「非官方客户端／拒答拦截」→ 封 10 分钟 → 3 天')
    expect(ruleSummary({ ...RULE, name: '刷接口' }, CODES)).toContain(
      '「刷接口」'
    )
  })

  it('checks what the server checks', () => {
    expect(penaltyRuleProblems(RULE)).toEqual([])
    expect(penaltyRuleProblems({ ...RULE, codes: [] })).toContain(
      '至少选一个错误码'
    )
    expect(
      penaltyRuleProblems({ ...RULE, codes: ['api_key_banned'] })
    ).toContain('不能用 api_key_banned（被封禁拒绝的请求本身不计数）')
    expect(penaltyRuleProblems({ ...RULE, threshold: 0 })).toContain(
      '累计次数要在 1–1000 之间'
    )
    expect(penaltyRuleProblems({ ...RULE, ban_steps: [0, 60] })).toContain(
      '永久封禁只能放在最后一级'
    )
    expect(penaltyRuleProblems({ ...RULE, ban_steps: [1440, 60] })).toContain(
      '封禁时长要逐级不减'
    )
    expect(penaltyRuleProblems({ ...RULE, ban_steps: [] })).toContain(
      '封禁阶梯要有 1–10 级'
    )
  })

  it('starts a new rule from 非官方客户端 ×3 once, blank after', () => {
    const first = newPenaltyRule([])
    expect(first.codes).toEqual(['claude_code_only'])
    expect(first.threshold).toBe(3)
    expect(first.ban_steps).toEqual([60, 1440, 0])
    expect(first.id).toMatch(/^r_[0-9a-f]{8}$/)
    expect(newPenaltyRule([first]).codes).toEqual([])
  })
})
