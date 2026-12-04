/**
 * 公开「Key 用量查询」页（/console#/apikeylogs）的数据：只按一个托管 Key 取。
 *
 * - 每条 SQL 都带 `api_key_id = ?`，没有 Key 就不查（返回空）；不按用户、槽、账号取数。
 * - 只出调用方自己能看的列：不带槽、账号、出口、用户、会话、IP、错误详情。
 * - 费用一律用 actual_cost（分组倍率后的实际扣费，Key 额度按它扣；和 /v1/me/usage 同口径）。
 *
 * 由 UsageLogsRepo.keyStatistics / keyLogPage 调用，读池里也能跑。
 */
import { reportTimezone, zonedDayStartMs } from '../../core/timezone.mjs'
import { bucketIndex, normalizeRange, resolveWindow, SLOT_SQL } from './statistics-repo.mjs'
import { ERROR_PRED, PROMPT_TOKENS_SQL, SUCCESS_PRED, TOTAL_TOKENS_SQL } from './usage-log-preds.mjs'

/** 计费模型：生效模型，没有就退回客户端写的、上游回的（和 /v1/me/usage 一样）。 */
const MODEL_SQL = "COALESCE(NULLIF(model, ''), NULLIF(requested_model, ''), NULLIF(upstream_model, ''))"
const MAX_SERIES = 8
const OTHERS_ID = '__others__'
const OTHERS_NAME = '其他'
const NONE_ID = '__none__'
const NONE_NAME = '未知'
/** 不计费的端点：成本显示「-」（面板日志同样处理）。 */
const NON_BILLING_PATHS = new Set(['/v1/messages/count_tokens', '/v1/responses/compact'])
export const KEY_LOG_PAGE_DEFAULT = 50
export const KEY_LOG_PAGE_MAX = 100

function keyIdOf(apiKeyId) {
  const id = String(apiKeyId ?? '').trim()
  return id || null
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

function nullableNum(v) {
  if (v == null || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function avgOrNull(v) {
  return v == null ? null : Math.round(Number(v))
}

function delta(cur, prev) {
  return prev > 0 ? (cur - prev) / prev : null
}

function emptyTotals() {
  return {
    requests: 0,
    errors: 0,
    cost: 0,
    actualCost: 0,
    tokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    cacheCreation5mTokens: 0,
    cacheCreation1hTokens: 0,
    cacheHitRate: 0,
    avgDurationMs: null,
    avgTtftMs: null,
  }
}

function keyTotals(db, keyId, sinceMs, untilMs) {
  const row = db
    .prepare(`
    SELECT COUNT(*) AS requests,
           COALESCE(SUM(CASE WHEN ${ERROR_PRED} THEN 1 ELSE 0 END), 0) AS errors,
           COALESCE(SUM(actual_cost), 0) AS cost,
           COALESCE(SUM(input_tokens), 0) AS input_tokens,
           COALESCE(SUM(output_tokens), 0) AS output_tokens,
           COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
           COALESCE(SUM(cache_creation_tokens), 0) AS cache_creation_tokens,
           COALESCE(SUM(cache_creation_5m_tokens), 0) AS cache_creation_5m_tokens,
           COALESCE(SUM(cache_creation_1h_tokens), 0) AS cache_creation_1h_tokens,
           COALESCE(SUM(${PROMPT_TOKENS_SQL}), 0) AS prompt_tokens,
           AVG(duration_ms) AS avg_duration_ms,
           AVG(first_token_ms) AS avg_ttft_ms
    FROM usage_logs
    WHERE api_key_id = ? AND created_at >= ? AND created_at < ?
  `)
    .get(keyId, new Date(sinceMs).toISOString(), new Date(untilMs).toISOString())
  if (!row) return emptyTotals()
  const input = num(row.input_tokens)
  const output = num(row.output_tokens)
  const cacheRead = num(row.cache_read_tokens)
  const cacheCreation = num(row.cache_creation_tokens)
  const prompt = num(row.prompt_tokens)
  const cost = num(row.cost)
  return {
    requests: num(row.requests),
    errors: num(row.errors),
    cost,
    actualCost: cost,
    tokens: input + output + cacheRead + cacheCreation,
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheCreation,
    cacheCreation5mTokens: num(row.cache_creation_5m_tokens),
    cacheCreation1hTokens: num(row.cache_creation_1h_tokens),
    cacheHitRate: prompt > 0 ? Math.min(1, cacheRead / prompt) : 0,
    avgDurationMs: avgOrNull(row.avg_duration_ms),
    avgTtftMs: avgOrNull(row.avg_ttft_ms),
  }
}

/** 对比窗口：今天比「昨天同一时段」，其它区间比紧挨着的上一段等长时间。 */
function previousWindow(range, since, until, zone, now) {
  if (range === 'today') {
    const yesterday = zonedDayStartMs(now, zone, -1)
    return [yesterday, yesterday + (until - since)]
  }
  return [since - (until - since), since]
}

/**
 * 一个 Key 在所选区间的统计，形状同面板 `/api/panel/statistics`（维度固定为模型），
 * 另带 `models`（每个模型的合计）。没有 Key 返回 null。
 */
export function keyStatistics(db, { apiKeyId, range = 'today', tz = 'UTC', now = Date.now() } = {}) {
  const keyId = keyIdOf(apiKeyId)
  if (!keyId) return null
  const r = normalizeRange(range) || 'today'
  const zone = reportTimezone(tz)
  const { since, until, resolution, buckets } = resolveWindow(r, zone, now)
  const rows = db
    .prepare(`
    SELECT ${MODEL_SQL} AS sid, ${SLOT_SQL} AS slot,
           COUNT(*) AS requests,
           COALESCE(SUM(actual_cost), 0) AS cost,
           COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS tokens
    FROM usage_logs
    WHERE api_key_id = ? AND created_at >= ? AND created_at < ?
    GROUP BY sid, slot
  `)
    .all(keyId, new Date(since).toISOString(), new Date(until).toISOString())

  const volume = new Map()
  for (const row of rows) {
    const id = row.sid == null || row.sid === '' ? NONE_ID : String(row.sid)
    row.id = id
    const cur = volume.get(id) || { id, cost: 0, requests: 0, tokens: 0 }
    cur.cost += num(row.cost)
    cur.requests += num(row.requests)
    cur.tokens += num(row.tokens)
    volume.set(id, cur)
  }
  const ranked = [...volume.values()].sort(
    (a, b) => b.cost - a.cost || b.requests - a.requests || a.id.localeCompare(b.id),
  )
  const nameOf = (id) => (id === NONE_ID ? NONE_NAME : id)
  const series = ranked.slice(0, MAX_SERIES).map((s, i) => ({ id: s.id, name: nameOf(s.id), dataKey: `s${i}` }))
  if (ranked.length > MAX_SERIES) series.push({ id: OTHERS_ID, name: OTHERS_NAME, dataKey: `s${series.length}` })
  const keyOf = new Map(series.map((s) => [s.id, s.dataKey]))
  const othersKey = keyOf.get(OTHERS_ID) || null

  const metricNames = ['cost', 'requests', 'tokens']
  const metrics = {}
  for (const m of metricNames) {
    metrics[m] = buckets.map((t) => {
      const point = { date: new Date(t).toISOString() }
      for (const s of series) point[s.dataKey] = 0
      return point
    })
  }
  const seriesTotals = {}
  for (const s of series) seriesTotals[s.dataKey] = { cost: 0, requests: 0, tokens: 0 }
  for (const row of rows) {
    const dataKey = keyOf.get(row.id) || othersKey
    if (!dataKey) continue
    const idx = bucketIndex(buckets, Date.parse(`${row.slot}:00.000Z`))
    for (const m of metricNames) {
      const v = num(row[m])
      metrics[m][idx][dataKey] += v
      seriesTotals[dataKey][m] += v
    }
  }

  const totals = keyTotals(db, keyId, since, until)
  const [prevSince, prevUntil] = previousWindow(r, since, until, zone, now)
  const prev = keyTotals(db, keyId, prevSince, prevUntil)
  return {
    range: r,
    resolution,
    dimension: 'model',
    tz: zone,
    since: new Date(since).toISOString(),
    until: new Date(until).toISOString(),
    series,
    metrics,
    seriesTotals,
    totals,
    previous: { requests: prev.requests, cost: prev.cost, tokens: prev.tokens, avgDurationMs: prev.avgDurationMs },
    deltas: {
      requests: delta(totals.requests, prev.requests),
      cost: delta(totals.cost, prev.cost),
      tokens: delta(totals.tokens, prev.tokens),
    },
    models: ranked.map((s) => ({
      model: nameOf(s.id),
      requests: s.requests,
      tokens: s.tokens,
      cost: s.cost,
    })),
  }
}

function cacheTtlApplied(row) {
  const short = num(row.cache_creation_5m_tokens)
  const long = num(row.cache_creation_1h_tokens)
  if (short > 0 && long > 0) return 'mixed'
  if (long > 0) return '1h'
  if (short > 0) return '5m'
  return null
}

function nonBilling(path) {
  const p = String(path || '')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '')
  return NON_BILLING_PATHS.has(p)
}

/**
 * 查询页日志的一行：只有页面上那几列（时间、计费模型、思考强度、Tokens、缓存、成本、性能、状态）。
 * 白名单逐个字段写出，日志表以后加列也不会带出来。
 */
export function publicKeyLogRow(row) {
  return {
    id: String(row.id),
    createdAt: row.created_at,
    model: row.model ?? null,
    reasoningEffort: row.reasoning_effort || null,
    inputTokens: num(row.input_tokens),
    outputTokens: num(row.output_tokens),
    cacheCreationInputTokens: num(row.cache_creation_tokens),
    cacheReadInputTokens: num(row.cache_read_tokens),
    cacheCreation5mInputTokens: num(row.cache_creation_5m_tokens),
    cacheCreation1hInputTokens: num(row.cache_creation_1h_tokens),
    cacheTtlApplied: cacheTtlApplied(row),
    costUsd: nonBilling(row.path) ? null : nullableNum(row.actual_cost),
    durationMs: nullableNum(row.duration_ms),
    ttftMs: nullableNum(row.first_token_ms),
    generationMs: nullableNum(row.generation_ms),
    statusCode: nullableNum(row.status),
  }
}

/** 思考强度筛选里的「无」：没有记录思考强度的请求。 */
export const KEY_LOG_NO_EFFORT = 'none'
const STATUS_CLASSES = new Set(['success', 'error'])
const MAX_FILTER_TEXT = 200

/**
 * 查询页日志的筛选条件（来自 URL 参数）。全部可选：
 * - model：计费模型，精确匹配；
 * - effort：思考强度，`none` = 没有思考强度；
 * - status：`success`（成功）/ `error`（失败，和统计里的「失败」同口径）/ 三位状态码；
 * - since / until：ISO 时间，左闭右开。
 * 返回 { ok: true, filters } 或 { ok: false, field }（哪个参数不合法）。
 */
export function parseKeyLogFilters(params) {
  const get = (name) => {
    const v = typeof params?.get === 'function' ? params.get(name) : params?.[name]
    return v == null ? '' : String(v).trim()
  }
  const filters = {}
  const model = get('model')
  if (model) {
    if (model.length > MAX_FILTER_TEXT) return { ok: false, field: 'model' }
    filters.model = model
  }
  const effort = get('effort')
  if (effort) {
    if (effort.length > 40) return { ok: false, field: 'effort' }
    filters.effort = effort
  }
  const status = get('status')
  if (status) {
    if (!STATUS_CLASSES.has(status) && !/^[1-5]\d\d$/.test(status)) return { ok: false, field: 'status' }
    filters.status = status
  }
  for (const name of ['since', 'until']) {
    const raw = get(name)
    if (!raw) continue
    const ms = Date.parse(raw)
    if (!Number.isFinite(ms)) return { ok: false, field: name }
    filters[name] = new Date(ms).toISOString()
  }
  if (filters.since && filters.until && filters.since >= filters.until) return { ok: false, field: 'until' }
  return { ok: true, filters }
}

/** 筛选条件 → WHERE 片段（第一条永远是 api_key_id = ?）。 */
function keyLogWhere(keyId, filters = {}) {
  const where = ['api_key_id = ?']
  const params = [keyId]
  if (filters.since) {
    where.push('created_at >= ?')
    params.push(filters.since)
  }
  if (filters.until) {
    where.push('created_at < ?')
    params.push(filters.until)
  }
  if (filters.model) {
    where.push(`${MODEL_SQL} = ?`)
    params.push(filters.model)
  }
  if (filters.effort === KEY_LOG_NO_EFFORT) {
    where.push("(reasoning_effort IS NULL OR reasoning_effort = '')")
  } else if (filters.effort) {
    where.push('reasoning_effort = ?')
    params.push(filters.effort)
  }
  if (filters.status === 'success') where.push(SUCCESS_PRED)
  else if (filters.status === 'error') where.push(ERROR_PRED)
  else if (filters.status) {
    where.push('status = ?')
    params.push(Number(filters.status))
  }
  return { where: where.join(' AND '), params }
}

function pageSizeOf(v) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n > 0 ? Math.min(KEY_LOG_PAGE_MAX, n) : KEY_LOG_PAGE_DEFAULT
}

/**
 * 一个 Key 的日志，新到旧，按页码翻页（page 从 1 起）。超过最后一页时给最后一页。
 * 返回 { items（已是 publicKeyLogRow）, total, page, page_size, pages, summary }；
 * summary 是筛选结果的合计（消费按 actual_cost，Tokens 同统计口径）。
 */
export function keyLogPage(db, { apiKeyId, page = 1, pageSize = KEY_LOG_PAGE_DEFAULT, filters = {} } = {}) {
  const size = pageSizeOf(pageSize)
  const keyId = keyIdOf(apiKeyId)
  if (!keyId) return { items: [], total: 0, page: 1, page_size: size, pages: 1, summary: { cost: 0, tokens: 0 } }
  const { where, params } = keyLogWhere(keyId, filters)
  const agg = db
    .prepare(`
    SELECT COUNT(*) AS n, COALESCE(SUM(actual_cost), 0) AS cost, COALESCE(SUM(${TOTAL_TOKENS_SQL}), 0) AS tokens
    FROM usage_logs
    WHERE ${where}
  `)
    .get(...params)
  const total = num(agg?.n)
  const pages = Math.max(1, Math.ceil(total / size))
  const wanted = Math.floor(Number(page))
  const p = Math.min(pages, Number.isFinite(wanted) && wanted > 0 ? wanted : 1)
  const rows = total
    ? db
        .prepare(`
    SELECT id, created_at, ${MODEL_SQL} AS model, reasoning_effort, path, status,
           input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens,
           cache_creation_5m_tokens, cache_creation_1h_tokens, actual_cost,
           duration_ms, first_token_ms, generation_ms
    FROM usage_logs
    WHERE ${where}
    ORDER BY created_at DESC, id DESC
    LIMIT ? OFFSET ?
  `)
        .all(...params, size, (p - 1) * size)
    : []
  return {
    items: rows.map(publicKeyLogRow),
    total,
    page: p,
    page_size: size,
    pages,
    summary: { cost: num(agg?.cost), tokens: num(agg?.tokens) },
  }
}

/**
 * 筛选下拉的选项：这个 Key 用过的计费模型、思考强度、状态码（各带次数）。
 * 模型、思考强度按次数从多到少；状态码从小到大。没有思考强度的记成 `none`。
 */
export function keyLogFacets(db, { apiKeyId } = {}) {
  const keyId = keyIdOf(apiKeyId)
  const empty = { models: [], efforts: [], statuses: [] }
  if (!keyId) return empty
  const rows = db
    .prepare(`
    SELECT ${MODEL_SQL} AS fm, reasoning_effort AS fe, status AS fs, COUNT(*) AS n
    FROM usage_logs
    WHERE api_key_id = ?
    GROUP BY fm, fe, fs
  `)
    .all(keyId)
  const tally = (map, key, n) => map.set(key, (map.get(key) || 0) + n)
  const models = new Map()
  const efforts = new Map()
  const statuses = new Map()
  for (const row of rows) {
    const n = num(row.n)
    if (row.fm) tally(models, String(row.fm), n)
    tally(efforts, row.fe ? String(row.fe) : KEY_LOG_NO_EFFORT, n)
    const code = nullableNum(row.fs)
    if (code != null) tally(statuses, code, n)
  }
  const byCount = (map) =>
    [...map.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort((a, b) => b.count - a.count || String(a.value).localeCompare(String(b.value)))
  return {
    models: byCount(models),
    efforts: byCount(efforts),
    statuses: [...statuses.entries()].map(([value, count]) => ({ value, count })).sort((a, b) => a.value - b.value),
  }
}
