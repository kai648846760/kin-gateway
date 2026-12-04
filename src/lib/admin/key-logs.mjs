/**
 * 公开的「Key 用量查询」页（/console#/apikeylogs）：不登录面板，凭 API Key 看这个 Key 自己的
 * 统计和日志。
 *
 * - POST /api/keylogs/session（Authorization: Bearer <API Key>）：Key 存在就换一张 12 小时的
 *   查询凭证。只有这一步认 Key，也只有这一步算「输错」：同一个 IP（IPv6 按 /64 算一个）
 *   24 小时内输错 3 次，这个 IP 封 24 小时，查询页的所有接口都拒绝它。只封查询页，
 *   不影响这个 IP 调用 API。
 * - GET /api/keylogs/me、/statistics、/logs、/filters（Authorization: Bearer <凭证>）：凭证是 HMAC 签名的
 *   (key_id, 到期时间, Key 指纹)，每次都按 id 重新取 Key：删了、停用了、换了密钥立即失效。
 *   凭证猜不出来，这些接口不计输错（页面自动刷新时 Key 刚被删，也不会把用户自己的 IP 封掉）。
 * - 数据只按这个 Key 的 api_key_id 取（db/repos/key-usage.mjs），只出页面上那几列。
 * - 只认托管 Key；主密钥、面板会话都不行。已停用的 Key 不能查；额度用完、过期、
 *   被「惩罚」封禁的 Key 仍能查（好让持有人看到原因）。
 *
 * 客户端 IP：只有直连的对端是本机或内网（cloudflared、反向代理）时才信 CF-Connecting-IP /
 * X-Forwarded-For；从公网直连网关端口的请求一律用对端地址，伪造请求头没用。
 */
import crypto from 'node:crypto'
import net from 'node:net'
import { getDb } from '../db/database.mjs'
import { KeyLogsIpGuardRepo } from '../db/repos/keylogs-ip-guard-repo.mjs'
import { parseKeyLogFilters } from '../db/repos/key-usage.mjs'
import { usagePoolEnabled, usageRead } from '../db/sqlite-pool.mjs'
import { createRateLimiter } from '../core/security.mjs'
import { reportTimezone } from '../core/timezone.mjs'
import { STATS_RANGES } from '../db/repos/statistics-repo.mjs'
import { banActive } from './key-penalty.mjs'

export const KEYLOGS_PREFIX = '/api/keylogs/'
/** 输错几次封 IP（第 3 次输错就封）。 */
export const KEYLOGS_MAX_FAILS = 3
/** 计数期：从第一次输错起算。 */
export const KEYLOGS_FAIL_WINDOW_MS = 24 * 3600_000
export const KEYLOGS_BAN_MS = 24 * 3600_000
export const KEYLOGS_SESSION_TTL_MS = 12 * 3600_000
const TOKEN_PREFIX = 'kl1'
const PRUNE_EVERY_MS = 3600_000
const MAX_TOKEN_LENGTH = 512

// ---------- 客户端 IP ----------

function stripIp(value) {
  let s = String(value ?? '').trim()
  if (!s) return ''
  // [v6]:port、v4:port
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(s)
  if (bracket) s = bracket[1]
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(s)) s = s.slice(0, s.lastIndexOf(':'))
  const zone = s.indexOf('%')
  if (zone > 0) s = s.slice(0, zone)
  if (/^::ffff:\d{1,3}(?:\.\d{1,3}){3}$/i.test(s)) s = s.slice(7)
  return net.isIP(s) ? s.toLowerCase() : ''
}

function v4Parts(ip) {
  return ip.split('.').map((x) => Number(x))
}

/** IPv6 展开成 8 段（每段 4 位十六进制）；不是合法 IPv6 返回 null。 */
function expandV6(ip) {
  if (net.isIP(ip) !== 6) return null
  let text = ip
  // 末尾内嵌 IPv4（::ffff:1.2.3.4 以外的写法）
  const tailV4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text)
  if (tailV4) {
    const [a, b, c, d] = v4Parts(tailV4[1])
    text = text.slice(0, -tailV4[1].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16)
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null]
  const h = head ? head.split(':') : []
  const t = tail ? tail.split(':') : []
  const fill = tail == null ? [] : Array(8 - h.length - t.length).fill('0')
  const groups = [...h, ...fill, ...t]
  if (groups.length !== 8) return null
  return groups.map((g) => g.padStart(4, '0'))
}

/** 本机、内网、CGNAT（Tailscale）地址：从这里来的请求才信转发头。 */
export function isTrustedProxyIp(ip) {
  const s = stripIp(ip)
  if (!s) return false
  if (net.isIP(s) === 4) {
    const [a, b] = v4Parts(s)
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254)
    )
  }
  const g = expandV6(s)
  if (!g) return false
  if (g.join(':') === '0000:0000:0000:0000:0000:0000:0000:0001') return true
  const first = parseInt(g[0], 16)
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80
}

function header(req, name) {
  const v = req?.headers?.[name]
  return Array.isArray(v) ? v[0] : v
}

/** 发起请求的客户端 IP（见文件头的信任规则）。拿不到时为 ''。 */
export function clientIp(req) {
  const peer = stripIp(req?.socket?.remoteAddress)
  if (peer && !isTrustedProxyIp(peer)) return peer
  const cf = stripIp(header(req, 'cf-connecting-ip'))
  if (cf) return cf
  const chain = String(header(req, 'x-forwarded-for') || '')
    .split(',')
    .map(stripIp)
    .filter(Boolean)
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!isTrustedProxyIp(chain[i])) return chain[i]
  }
  const real = stripIp(header(req, 'x-real-ip'))
  if (real) return real
  return chain[0] || peer || ''
}

/** 计数和封禁按这个算：IPv4 原样，IPv6 取 /64（一个用户手里通常就是一整段 /64）。 */
export function ipGuardKey(ip) {
  const s = stripIp(ip)
  if (!s) return 'unknown'
  if (net.isIP(s) === 4) return s
  const g = expandV6(s)
  if (!g) return s
  return `${g
    .slice(0, 4)
    .map((x) => x.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`
}

// ---------- 输错计数与 IP 封禁 ----------

function iso(ms) {
  return new Date(ms).toISOString()
}

function ipBanActive(rec, now) {
  if (!rec?.banned_until) return false
  const until = Date.parse(rec.banned_until)
  return Number.isFinite(until) && until > now
}

function inWindow(rec, now) {
  const first = Date.parse(rec?.first_fail_at || '')
  return Number.isFinite(first) && now - first < KEYLOGS_FAIL_WINDOW_MS
}

export class KeyLogsGuard {
  /** @param {{ db?: object, now?: () => number }} opts db 不给时每次按当前全局数据库取。 */
  constructor({ db = null, now = () => Date.now() } = {}) {
    this._fixedDb = db
    this._now = now
    this._db = null
    this._repo = null
    this._prunedAt = 0
  }

  get repo() {
    const db = this._fixedDb || getDb()
    if (db !== this._db) {
      this._db = db
      this._repo = new KeyLogsIpGuardRepo(db)
    }
    return this._repo
  }

  /** 这个 IP 现在被封着就返回那一行，否则 null。 */
  activeBan(ipKey, now = this._now()) {
    const rec = this.repo.get(ipKey)
    return ipBanActive(rec, now) ? rec : null
  }

  /** 记一次输错。返回 { fails, remaining, banned, banned_until }。 */
  fail(ipKey, { userAgent = null } = {}, now = this._now()) {
    const repo = this.repo
    this._prune(now)
    const prev = repo.get(ipKey)
    if (prev && ipBanActive(prev, now)) {
      return { fails: prev.fails, remaining: 0, banned: true, banned_until: prev.banned_until }
    }
    const fresh = !prev || !inWindow(prev, now)
    const fails = (fresh ? 0 : prev.fails) + 1
    const banned = fails >= KEYLOGS_MAX_FAILS
    const rec = repo.put({
      ip: ipKey,
      fails,
      first_fail_at: fresh ? iso(now) : prev.first_fail_at,
      last_fail_at: iso(now),
      banned_at: banned ? iso(now) : null,
      banned_until: banned ? iso(now + KEYLOGS_BAN_MS) : null,
      user_agent: userAgent,
      updated_at: iso(now),
    })
    return {
      fails,
      remaining: Math.max(0, KEYLOGS_MAX_FAILS - fails),
      banned,
      banned_until: rec?.banned_until || null,
    }
  }

  /** 管理员解封：整行删掉（计数也清零）。没有记录返回 false。 */
  unban(ipKey) {
    return this.repo.remove(ipKey)
  }

  /** 面板列表：封禁中在前，其余按最近输错时间。 */
  list(now = this._now()) {
    const order = { banned: 0, watching: 1, expired: 2 }
    return this.repo
      .list(500)
      .map((rec) => ({
        ...rec,
        state: ipBanActive(rec, now) ? 'banned' : inWindow(rec, now) && !rec.banned_at ? 'watching' : 'expired',
      }))
      .sort((a, b) => order[a.state] - order[b.state] || String(b.updated_at).localeCompare(String(a.updated_at)))
  }

  _prune(now) {
    if (now - this._prunedAt < PRUNE_EVERY_MS) return
    this._prunedAt = now
    try {
      this.repo.prune(iso(now - 2 * KEYLOGS_FAIL_WINDOW_MS), iso(now))
    } catch {}
  }
}

// ---------- 查询凭证 ----------

function b64u(buf) {
  return Buffer.from(buf).toString('base64url')
}

function keyFingerprint(rec) {
  return String(rec?.key_hash || rec?.key || '')
}

export function createSessionSigner(secret) {
  const base = String(secret || '') || crypto.randomBytes(32).toString('hex')
  const signKey = crypto.createHmac('sha256', base).update('kin-keylogs-session-v1').digest()
  const mac = (keyId, exp, rec) =>
    crypto
      .createHmac('sha256', signKey)
      .update(`${keyId}\n${exp}\n${keyFingerprint(rec)}`)
      .digest('base64url')
  return {
    issue(rec, now = Date.now()) {
      const exp = now + KEYLOGS_SESSION_TTL_MS
      return {
        token: `${TOKEN_PREFIX}.${b64u(rec.id)}.${exp.toString(36)}.${mac(rec.id, exp, rec)}`,
        expires_at: iso(exp),
      }
    },
    /** 凭证里的 key_id；格式不对或过期返回 null。Key 本身另外取，取到后用 check() 核签名。 */
    parse(token, now = Date.now()) {
      const text = String(token || '')
      if (!text || text.length > MAX_TOKEN_LENGTH) return null
      const parts = text.split('.')
      if (parts.length !== 4 || parts[0] !== TOKEN_PREFIX) return null
      let keyId = ''
      try {
        keyId = Buffer.from(parts[1], 'base64url').toString('utf8')
      } catch {
        return null
      }
      const exp = parseInt(parts[2], 36)
      if (!keyId || !Number.isFinite(exp) || exp <= now) return null
      return { keyId, exp, sig: parts[3] }
    },
    check(parsed, rec) {
      if (!parsed || !rec) return false
      const want = Buffer.from(mac(parsed.keyId, parsed.exp, rec))
      const got = Buffer.from(String(parsed.sig))
      return want.length === got.length && crypto.timingSafeEqual(want, got)
    },
  }
}

// ---------- 接口 ----------

function bearer(req) {
  const auth = String(header(req, 'authorization') || '')
  return /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : ''
}

function utcText(isoText) {
  return String(isoText || '')
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC')
    .replace(/Z$/, ' UTC')
}

/** 页面顶部的 Key 信息：名字、打码后的 Key、状态。不带额度、分组、所属用户。 */
export function keyLogsKeyView(rec, { penalty = null, now = Date.now() } = {}) {
  // 同面板的打码格式（前 8 位…后 4 位），不解密明文
  const masked = `${String(rec.key_prefix || '').slice(0, 8)}…${rec.key_suffix || ''}`
  const expired = rec.expires_at && Date.parse(rec.expires_at) <= now
  const banned = penalty && banActive(penalty, now) ? penalty : null
  let status = 'active'
  if (banned) status = 'banned'
  else if (expired) status = 'expired'
  else if (rec.status === 'quota_exhausted') status = 'quota_exhausted'
  return {
    name: rec.name || '',
    masked,
    status,
    expires_at: rec.expires_at || null,
    banned_until: banned ? banned.banned_until || null : null,
    ban_reason: banned ? banned.ban_reason || null : null,
    created_at: rec.created_at || null,
    last_used_at: rec.last_used_at || null,
  }
}

/**
 * @param {{
 *   json: Function,
 *   apiKeyStore: { authenticate: Function, getById: Function, isOwnerActive?: Function },
 *   keyPenalties?: { activeBan: Function } | null,
 *   guard: KeyLogsGuard,
 *   isMasterKey?: (token: string) => boolean,
 *   secret?: string,
 *   getUsageLogs: () => object,
 *   dashboard?: { getOrLoad: Function } | null,
 *   log?: (event: object) => void,
 *   now?: () => number,
 * }} ctx
 */
export function createKeyLogsHandler(ctx) {
  const {
    json,
    apiKeyStore,
    keyPenalties = null,
    guard,
    isMasterKey = () => false,
    getUsageLogs,
    dashboard = null,
    log = () => {},
    now: clock = () => Date.now(),
  } = ctx
  const signer = createSessionSigner(ctx.secret)
  const allowSession = createRateLimiter({ capacity: 20, refillPerSec: 0.2 })
  const allowRead = createRateLimiter({ capacity: 90, refillPerSec: 1.5 })

  function send(res, status, body) {
    res.setHeader?.('cache-control', 'no-store')
    return json(res, status, body)
  }
  function fail(res, status, code, message, details) {
    return send(res, status, { ok: false, error: { code, message, ...(details ? { details } : {}) } })
  }
  function bannedReply(res, rec) {
    return fail(
      res,
      429,
      'keylogs_ip_banned',
      `输错 API Key 次数过多，这个 IP 已被封禁，${utcText(rec.banned_until)} 后解封。`,
      { banned_until: rec.banned_until },
    )
  }

  async function read(method, args) {
    if (usagePoolEnabled()) {
      try {
        return await usageRead({ kind: 'repo', method, args: [args] })
      } catch (err) {
        console.warn(`[sqlite-pool] repo.${method}: ${err?.message || err}`)
      }
    }
    return getUsageLogs()[method](args)
  }

  function ownerActive(rec) {
    try {
      return apiKeyStore.isOwnerActive ? apiKeyStore.isOwnerActive(rec) !== false : true
    } catch {
      return false
    }
  }

  function penaltyOf(rec) {
    try {
      return keyPenalties?.activeBan?.(rec.id) || null
    } catch {
      return null
    }
  }

  async function createSession(req, res, ipKey, now) {
    if (!allowSession(ipKey)) {
      res.setHeader?.('retry-after', '5')
      return fail(res, 429, 'keylogs_rate_limited', '查询太频繁，请稍后再试。')
    }
    const token = bearer(req)
    if (!token) return fail(res, 400, 'missing_api_key', '请输入 API Key。')
    if (token.length <= MAX_TOKEN_LENGTH && isMasterKey(token)) {
      return fail(res, 400, 'managed_key_required', '这里只能查询发放给用户的 API Key，主密钥没有单独的用量。')
    }
    const auth = token.length > MAX_TOKEN_LENGTH ? { ok: false, reason: 'invalid' } : apiKeyStore.authenticate(token)
    if (!auth.ok && auth.reason === 'user_disabled') {
      return fail(res, 403, 'api_key_disabled', '这个 API Key 所属的账号已停用，无法查询。')
    }
    if (!auth.ok) {
      const r = guard.fail(ipKey, { userAgent: header(req, 'user-agent') || null }, now)
      log({ event: 'keylogs-wrong-key', ip: ipKey, fails: r.fails, banned: r.banned })
      if (r.banned) return bannedReply(res, { banned_until: r.banned_until })
      return fail(res, 401, 'invalid_api_key', `API Key 不存在。再输错 ${r.remaining} 次，这个 IP 将被封禁 24 小时。`, {
        remaining: r.remaining,
      })
    }
    const rec = auth.record
    if (rec.status === 'disabled') return fail(res, 403, 'api_key_disabled', '这个 API Key 已停用，无法查询。')
    const session = signer.issue(rec, now)
    return send(res, 200, {
      ok: true,
      data: { ...session, key: keyLogsKeyView(rec, { penalty: penaltyOf(rec), now }) },
    })
  }

  /** 凭证 → Key；失败已回复，返回 null。 */
  function sessionKey(req, res, now) {
    const parsed = signer.parse(bearer(req), now)
    const rec = parsed ? apiKeyStore.getById(parsed.keyId) : null
    if (!parsed || !rec || !signer.check(parsed, rec)) {
      fail(res, 401, 'keylogs_session_invalid', '查询已过期，请重新输入 API Key。')
      return null
    }
    if (rec.status === 'disabled' || !ownerActive(rec)) {
      fail(res, 403, 'api_key_disabled', '这个 API Key 已停用，无法查询。')
      return null
    }
    if (!allowRead(rec.id)) {
      res.setHeader?.('retry-after', '2')
      fail(res, 429, 'keylogs_rate_limited', '查询太频繁，请稍后再试。')
      return null
    }
    return rec
  }

  return async function handleKeyLogs(req, res, url) {
    const p = url.pathname
    const now = clock()
    const ipKey = ipGuardKey(clientIp(req))
    let ban = null
    try {
      ban = guard.activeBan(ipKey, now)
    } catch (err) {
      // 表还没建好（迁移前）：查询页先不开放，免得绕过防试 Key
      console.warn('[keylogs] ip guard unavailable', err?.message || err)
      return fail(res, 503, 'keylogs_unavailable', '查询暂不可用，请稍后再试。')
    }
    if (ban) return bannedReply(res, ban)

    if (p === '/api/keylogs/session') {
      if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', 'Method not allowed')
      return createSession(req, res, ipKey, now)
    }
    if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', 'Method not allowed')
    if (!['/api/keylogs/me', '/api/keylogs/statistics', '/api/keylogs/logs', '/api/keylogs/filters'].includes(p)) {
      return fail(res, 404, 'not_found', 'Not found')
    }
    const rec = sessionKey(req, res, now)
    if (!rec) return

    if (p === '/api/keylogs/me') {
      return send(res, 200, { ok: true, data: { key: keyLogsKeyView(rec, { penalty: penaltyOf(rec), now }) } })
    }
    const q = url.searchParams
    if (p === '/api/keylogs/statistics') {
      const range = q.get('range') || 'today'
      if (!STATS_RANGES.includes(range))
        return fail(res, 400, 'invalid_range', `range 只能是 ${STATS_RANGES.join(' / ')}`)
      const tz = reportTimezone(q.get('tz'))
      const load = () => read('keyStatistics', { apiKeyId: rec.id, range, tz, now })
      const data = dashboard
        ? await dashboard.getOrLoad('keylogs-statistics', { key: rec.id, range, tz }, load, { ttlMs: 10_000 })
        : await load()
      return send(res, 200, { ok: true, data })
    }
    if (p === '/api/keylogs/filters') {
      const load = () => read('keyLogFacets', { apiKeyId: rec.id })
      const data = dashboard
        ? await dashboard.getOrLoad('keylogs-filters', { key: rec.id }, load, { ttlMs: 60_000 })
        : await load()
      return send(res, 200, { ok: true, data })
    }
    // /api/keylogs/logs?page=&page_size=&model=&effort=&status=&since=&until=
    const parsed = parseKeyLogFilters(q)
    if (!parsed.ok) return fail(res, 400, 'invalid_filter', `筛选条件 ${parsed.field} 不合法`)
    const page = await read('keyLogPage', {
      apiKeyId: rec.id,
      page: q.get('page'),
      pageSize: q.get('page_size'),
      filters: parsed.filters,
    })
    return send(res, 200, { ok: true, data: page })
  }
}
