/**
 * 公开的「Key 用量查询」页（`/console#/apikeylogs`）的接口。
 *
 * 不用面板会话：先用 API Key 换一张查询凭证（`POST /api/keylogs/session`），之后都带凭证。
 * 凭证只存在本标签页（sessionStorage），API Key 本身不存。
 * 后端见 `src/lib/admin/key-logs.mjs`。
 */
import type {
  StatisticsData,
  StatsDimension,
  StatsRange,
} from '@/types/panel-statistics'
import { ApiError, normalizePanelError } from '@/lib/api'
import { apiBase } from '@/lib/session'

const STORAGE_KEY = 'kin.keylogs.session'

export type KeyLogsKeyStatus =
  'active' | 'expired' | 'quota_exhausted' | 'banned'

/** 页面顶部的 Key 信息（不含额度、分组、所属用户）。 */
export type KeyLogsKey = {
  name: string
  masked: string
  status: KeyLogsKeyStatus
  expires_at: string | null
  banned_until: string | null
  ban_reason: string | null
  created_at: string | null
  last_used_at: string | null
}

export type KeyLogsSession = {
  token: string
  expires_at: string
  key: KeyLogsKey
}

/** 一行日志：只有页面上那几列。 */
export type KeyLogRow = {
  id: string
  createdAt: string
  model: string | null
  reasoningEffort: string | null
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  cacheCreation5mInputTokens: number
  cacheCreation1hInputTokens: number
  cacheTtlApplied: '5m' | '1h' | 'mixed' | null
  costUsd: number | null
  durationMs: number | null
  ttftMs: number | null
  generationMs: number | null
  statusCode: number | null
}

export type KeyLogsPage = {
  items: KeyLogRow[]
  total: number
  page: number
  page_size: number
  pages: number
  /** 筛选结果的合计 */
  summary: { cost: number; tokens: number }
}

/** 思考强度筛选里的「无」。 */
export const NO_EFFORT = 'none'

/** 日志筛选条件（都可不填）。since / until 是 ISO 时间，左闭右开。 */
export type KeyLogQuery = {
  page: number
  pageSize: number
  model?: string
  effort?: string
  /** `success` / `error` / 三位状态码 */
  status?: string
  since?: string
  until?: string
}

type Facet<T> = { value: T; count: number }

/** 筛选下拉的选项：这个 Key 用过的模型、思考强度、状态码。 */
export type KeyLogFacets = {
  models: Facet<string>[]
  efforts: Facet<string>[]
  statuses: Facet<number>[]
}

export type KeyStatistics = StatisticsData & {
  previous: {
    requests: number
    cost: number
    tokens: number
    avgDurationMs: number | null
  }
  models: { model: string; requests: number; tokens: number; cost: number }[]
}

/** 这些错误说明凭证已经不能用了：回到输入框。 */
const SESSION_ENDING = new Set([
  'keylogs_session_invalid',
  'api_key_disabled',
  'keylogs_ip_banned',
])

export function endsSession(error: unknown): error is ApiError {
  return error instanceof ApiError && SESSION_ENDING.has(error.code)
}

/** 4xx 不重试（重试也一样，还会白占限流额度）。 */
export function retryKeyLogs(failureCount: number, error: Error): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500)
    return false
  return failureCount < 1
}

export function loadSession(now = Date.now()): KeyLogsSession | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const session = JSON.parse(raw) as KeyLogsSession
    if (!session?.token || !session.key) return null
    if (Date.parse(session.expires_at) <= now) {
      sessionStorage.removeItem(STORAGE_KEY)
      return null
    }
    return session
  } catch {
    return null
  }
}

export function saveSession(session: KeyLogsSession) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
  } catch {
    // 隐私模式等存不了：本次页面内照样能用，刷新后要重新输入
  }
}

export function clearSession() {
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // ignore
  }
}

async function request<T>(
  method: 'GET' | 'POST',
  path: string,
  bearer: string
): Promise<T> {
  const url = `${apiBase()}${path}`
  let res: Response
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${bearer}` },
      cache: 'no-store',
    })
  } catch {
    throw new ApiError('网络错误，请稍后再试。', 0)
  }
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  const record =
    body && typeof body === 'object' ? (body as Record<string, unknown>) : null
  if (!res.ok || record?.ok === false) {
    const { message, status, ...meta } = normalizePanelError(
      body,
      res.status,
      `查询失败（${res.status}）`
    )
    throw new ApiError(message, status, meta)
  }
  return (record && 'data' in record ? record.data : body) as T
}

export function openSession(apiKey: string) {
  return request<KeyLogsSession>('POST', '/api/keylogs/session', apiKey)
}

export function fetchKey(token: string) {
  return request<{ key: KeyLogsKey }>('GET', '/api/keylogs/me', token)
}

export function fetchStatistics(
  token: string,
  range: StatsRange,
  _dimension: StatsDimension,
  tz: string
) {
  const qs = new URLSearchParams({ range, tz })
  return request<KeyStatistics>(
    'GET',
    `/api/keylogs/statistics?${qs.toString()}`,
    token
  )
}

export function fetchLogs(token: string, query: KeyLogQuery) {
  const qs = new URLSearchParams({
    page: String(query.page),
    page_size: String(query.pageSize),
  })
  for (const name of ['model', 'effort', 'status', 'since', 'until'] as const) {
    const value = query[name]
    if (value) qs.set(name, value)
  }
  return request<KeyLogsPage>(
    'GET',
    `/api/keylogs/logs?${qs.toString()}`,
    token
  )
}

export function fetchFacets(token: string) {
  return request<KeyLogFacets>('GET', '/api/keylogs/filters', token)
}
