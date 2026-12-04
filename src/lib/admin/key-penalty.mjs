/**
 * 风险审计「惩罚」：同一个托管 Key 在时间窗内累计命中规则里的错误码达到次数，就封禁
 * 这个 Key。被封过的 Key 再犯，按规则的阶梯封得更久（分级加重）。
 *
 * - 规则存在 settings（KEY_PENALTY_SETTING），面板保存后立即生效。
 * - 计数来自每条请求日志的结果（RequestLogStore.finish 之前，日志关着也计）：
 *   错误码或最终状态在规则里就算一次。被封禁拒绝的请求（api_key_banned）不算。
 * - 封禁在鉴权时生效：403 api_key_banned，不选号、不发往上游；日志标「被拦截」。
 * - 一个 Key 达到阈值后，它所有规则的计数清零，下一次从头计。
 * - 解封清掉封禁和计数；违规次数默认保留（下次接着加重），也可以一并清零。
 */
import crypto from 'node:crypto'
import { ErrorCode, ErrorType, makeError } from '../core/errors.mjs'
import { getDb } from '../db/database.mjs'
import { ApiKeyPenaltiesRepo } from '../db/repos/api-key-penalties-repo.mjs'
import { SettingsRepo } from '../db/repos/settings-repo.mjs'

export const KEY_PENALTY_SETTING = 'key_penalty'
export const KEY_BANNED_CODE = 'api_key_banned'

/** 阶梯里的 0 = 永久；时长以分钟计，最长一年。 */
export const PENALTY_MAX_MINUTES = 525600
const MAX_RULES = 20
const MAX_CODES = 20
const MAX_STEPS = 10
const MAX_THRESHOLD = 1000
const CODE_RE = /^[a-z0-9][a-z0-9_.:-]{1,63}$/
/** 规则命中时间只留够阈值的条数；阈值最多 1000，这里另设上限防止行过大。 */
const MAX_KEPT_HITS = 1000
/** 封禁缓存的刷新间隔（多节点时别的节点封的 Key 最晚这么久后生效）。 */
const BAN_CACHE_TTL_MS = 15_000

/**
 * 下拉里的常用错误码：调用方自己造成的拒绝（客户端、策略、额度、并发、请求格式）。
 * 不在这里的错误码也可以手填。
 */
export const PENALTY_CODES = Object.freeze([
  { code: 'claude_code_only', label: '非官方客户端', hint: '403：当前仅允许官方 Claude Code / Claude Desktop 客户端调用 Claude 模型' },
  { code: 'refusal_guard', label: '拒答拦截', hint: '400：上游拒答，或命中拒答指纹、设备／会话封禁' },
  { code: 'third_party_client', label: '上游判定第三方客户端', hint: '400：上游按第三方客户端计费拒绝' },
  { code: 'policy_blocked', label: '策略拦截', hint: '403：硬规则、Jev 审核或禁用工具' },
  { code: 'distill_blocked', label: '蒸馏拦截', hint: '403：收割模板、结构特征或题目指纹' },
  { code: 'request_quarantined', label: '请求被隔离', hint: '400：同样的请求反复失败，已隔离' },
  { code: 'upstream_invalid_request', label: '上游判定请求无效', hint: '400／404：上游拒绝了请求内容' },
  { code: 'invalid_request_error', label: '请求格式错误', hint: '400：请求体不符合协议' },
  { code: 'api_key_model_not_allowed', label: '模型不在 Key 允许范围', hint: '403：请求了这个 Key 不能用的模型' },
  { code: 'key_group_mismatch', label: 'Key 分组不匹配', hint: '403：请求的模型不在 Key 的分组里' },
  { code: 'user_concurrency_limit', label: '用户并发超限', hint: '429：用户名下并发请求超过上限' },
  { code: 'api_key_concurrency_limit', label: 'Key 并发超限', hint: '429：这个 Key 的并发请求超过上限' },
  { code: 'api_key_rate_limit', label: 'Key 每分钟请求超限', hint: '429：超过 Key 的 RPM' },
  { code: 'plan_quota_exhausted', label: '套餐额度用尽', hint: '402：套餐窗口额度已用完' },
  { code: 'api_key_quota_exhausted', label: 'Key 额度用尽', hint: '402／429：Key 的金额或次数额度已用完' },
  { code: 'quota_guard_request_too_large', label: '单次请求过大（额度保护）', hint: '429：这次请求会超出账号剩余额度' },
  { code: 'request_too_large_for_slot', label: '请求超出槽位上限', hint: '400：请求体太大' },
])

const CODE_LABELS = new Map(PENALTY_CODES.map((item) => [item.code, item.label]))

export function penaltyCodeLabel(code) {
  return CODE_LABELS.get(code) || code
}

export const DEFAULT_KEY_PENALTY = Object.freeze({
  rules: [
    {
      id: 'claude-code-only',
      name: '非官方客户端',
      enabled: false,
      codes: ['claude_code_only'],
      threshold: 3,
      window_minutes: 0,
      ban_steps: [60, 1440, 0],
    },
  ],
})

function intIn(value, min, max) {
  const n = Number(value)
  return Number.isInteger(n) && n >= min && n <= max ? n : null
}

function newRuleId() {
  return 'r_' + crypto.randomBytes(4).toString('hex')
}

/**
 * 校验并规范化一份规则配置。返回 { config, problems }；problems 非空时不能保存。
 */
export function normalizeKeyPenaltyConfig(raw) {
  const problems = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config: null, problems: ['配置必须是对象'] }
  }
  const list = raw.rules
  if (!Array.isArray(list)) return { config: null, problems: ['rules 必须是数组'] }
  if (list.length > MAX_RULES) problems.push(`最多 ${MAX_RULES} 条规则`)
  const ids = new Set()
  const rules = []
  list.slice(0, MAX_RULES).forEach((item, index) => {
    const at = `第 ${index + 1} 条规则`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      problems.push(`${at}必须是对象`)
      return
    }
    let id = String(item.id || '').trim()
    if (!id) id = newRuleId()
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) problems.push(`${at}的 id 只能用字母、数字、下划线和短横线`)
    if (ids.has(id)) problems.push(`${at}的 id 重复`)
    ids.add(id)
    const name = String(item.name ?? '').trim().slice(0, 40)
    const codes = Array.isArray(item.codes)
      ? [...new Set(item.codes.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean))]
      : []
    if (!codes.length) problems.push(`${at}至少选一个错误码`)
    if (codes.length > MAX_CODES) problems.push(`${at}最多 ${MAX_CODES} 个错误码`)
    for (const code of codes) {
      if (!CODE_RE.test(code)) problems.push(`${at}的错误码「${code}」格式不对（小写字母、数字、下划线）`)
      if (code === KEY_BANNED_CODE) problems.push(`${at}不能用 ${KEY_BANNED_CODE}（被封禁拒绝的请求本身不计数）`)
    }
    const threshold = intIn(item.threshold, 1, MAX_THRESHOLD)
    if (threshold == null) problems.push(`${at}的累计次数要在 1–${MAX_THRESHOLD} 之间`)
    const window = intIn(item.window_minutes ?? 0, 0, PENALTY_MAX_MINUTES)
    if (window == null) problems.push(`${at}的统计时间窗要在 0–${PENALTY_MAX_MINUTES} 分钟之间（0 = 不限）`)
    const steps = Array.isArray(item.ban_steps) ? item.ban_steps.map((v) => intIn(v, 0, PENALTY_MAX_MINUTES)) : []
    if (!steps.length || steps.length > MAX_STEPS) problems.push(`${at}的封禁阶梯要有 1–${MAX_STEPS} 级`)
    if (steps.some((v) => v == null)) problems.push(`${at}的封禁时长要在 1–${PENALTY_MAX_MINUTES} 分钟之间，0 表示永久`)
    else {
      if (steps.slice(0, -1).includes(0)) problems.push(`${at}的永久封禁只能放在最后一级`)
      const timed = steps.filter((v) => v > 0)
      if (timed.some((v, i) => i > 0 && v < timed[i - 1])) problems.push(`${at}的封禁时长要逐级不减`)
    }
    rules.push({
      id,
      name,
      enabled: item.enabled === true,
      codes: codes.slice(0, MAX_CODES),
      threshold: threshold ?? 1,
      window_minutes: window ?? 0,
      ban_steps: steps.filter((v) => v != null).slice(0, MAX_STEPS),
    })
  })
  return { config: problems.length ? null : { rules }, problems }
}

function iso(ms) {
  return new Date(ms).toISOString()
}

/** 运行中的封禁：banned_at 有值，且永久或还没到期。 */
export function banActive(rec, now = Date.now()) {
  if (!rec?.banned_at) return false
  if (!rec.banned_until) return true
  const until = Date.parse(rec.banned_until)
  return Number.isFinite(until) && until > now
}

function windowText(minutes) {
  if (!minutes) return ''
  if (minutes % 1440 === 0) return `${minutes / 1440} 天内`
  if (minutes % 60 === 0) return `${minutes / 60} 小时内`
  return `${minutes} 分钟内`
}

/** 第 n 次被封（从 1 起）用哪一级：超过阶梯长度就一直用最后一级。 */
export function banMinutesFor(rule, offense) {
  const steps = rule?.ban_steps?.length ? rule.ban_steps : [0]
  return steps[Math.min(Math.max(1, offense), steps.length) - 1]
}

export function banReason(rule, code) {
  const what = rule.name || penaltyCodeLabel(code)
  return `${windowText(rule.window_minutes)}累计 ${rule.threshold} 次「${what}」（${code}）`
}

/** 给调用方看的封禁说明。 */
export function keyBanMessage(rec) {
  const until = rec?.banned_until
    ? `解封时间 ${rec.banned_until.replace('T', ' ').replace(/\.\d+Z$/, ' UTC').replace(/Z$/, ' UTC')}`
    : '永久封禁'
  const reason = rec?.ban_reason ? `原因：${rec.ban_reason}，` : ''
  return `该 API Key 已被封禁（${reason}${until}）。如有疑问请联系管理员。`
}

/** 鉴权时拒绝被封 Key 的错误：403 api_key_banned，带解封时间和原因。 */
export function makeKeyBanError(rec) {
  return makeError({
    type: ErrorType.PERMISSION,
    code: ErrorCode.API_KEY_BANNED,
    message: keyBanMessage(rec),
    status: 403,
    details: { banned_until: rec?.banned_until || null, reason: rec?.ban_reason || null },
  })
}

export class KeyPenaltyStore {
  /**
   * @param {{ db?: object, settings?: { get: Function, set: Function }, now?: () => number }} opts
   *   db 不给时每次按当前全局数据库取（备份恢复后自动换到新连接）。
   */
  constructor({ db = null, settings = null, now = () => Date.now() } = {}) {
    this._fixedDb = db
    this._settingsOverride = settings
    this._now = now
    this._db = null
    this._repo = null
    this._settings = null
    this._config = null
    this._bans = null
    this._bansAt = 0
  }

  _bind() {
    const db = this._fixedDb || getDb()
    if (db !== this._db) {
      this._db = db
      this._repo = new ApiKeyPenaltiesRepo(db)
      this._settings = this._settingsOverride || new SettingsRepo(db)
      this._config = null
      this._bans = null
    }
    return this._repo
  }

  get repo() {
    return this._bind()
  }

  config() {
    this._bind()
    if (this._config) return this._config
    const stored = this._settings.get(KEY_PENALTY_SETTING, null)
    const { config } = stored ? normalizeKeyPenaltyConfig(stored) : { config: null }
    this._config = config || structuredClone(DEFAULT_KEY_PENALTY)
    return this._config
  }

  /** 保存规则；返回 { ok, config } 或 { ok: false, problems }。 */
  saveConfig(raw) {
    const { config, problems } = normalizeKeyPenaltyConfig(raw)
    if (!config) return { ok: false, problems }
    this._bind()
    this._settings.set(KEY_PENALTY_SETTING, config)
    this._config = config
    return { ok: true, config }
  }

  _banMap(now = this._now()) {
    this._bind()
    if (!this._bans || now - this._bansAt > BAN_CACHE_TTL_MS) {
      const map = new Map()
      try {
        for (const rec of this._repo.banned()) map.set(rec.key_id, rec)
      } catch {
        // 表还没建好（迁移前）：当作没有封禁，不挡请求
      }
      this._bans = map
      this._bansAt = now
    }
    return this._bans
  }

  /** 这个 Key 现在被封着就返回那一行，否则 null。鉴权时每个请求调用，走内存缓存。 */
  activeBan(keyId, now = this._now()) {
    const id = String(keyId || '').trim()
    if (!id) return null
    const rec = this._banMap(now).get(id)
    return rec && banActive(rec, now) ? rec : null
  }

  _remember(rec) {
    if (!this._bans) return
    if (rec?.banned_at) this._bans.set(rec.key_id, rec)
    else if (rec?.key_id) this._bans.delete(rec.key_id)
  }

  /**
   * 一条请求的结果：命中规则就记一次，达到阈值就封。返回 { banned, rec } 或 null（不相关）。
   * @param {{ api_key_kind?: string, api_key_id?: string, error_code?: string, final_state?: string, request_id?: string }} ev
   */
  observe(ev = {}, now = this._now()) {
    if (ev.api_key_kind !== 'managed' || !ev.api_key_id) return null
    const seen = [ev.error_code, ev.final_state].map((v) => String(v || '').trim()).filter(Boolean)
    if (!seen.length || seen.includes(KEY_BANNED_CODE)) return null
    const rules = this.config().rules.filter((rule) => rule.enabled && rule.codes.some((c) => seen.includes(c)))
    if (!rules.length) return null
    const repo = this._bind()
    const keyId = String(ev.api_key_id)
    const prev = repo.get(keyId)
    // 封禁中还在跑的请求（封之前就进来了）不再计数
    if (prev && banActive(prev, now)) return null
    const nowIso = iso(now)
    const code = rules[0].codes.find((c) => seen.includes(c)) || seen[0]
    const hits = {}
    const live = new Set(this.config().rules.map((rule) => rule.id))
    for (const [ruleId, list] of Object.entries(prev?.hits || {})) if (live.has(ruleId)) hits[ruleId] = list
    let trigger = null
    for (const rule of rules) {
      const windowMs = rule.window_minutes * 60_000
      const kept = (hits[rule.id] || []).filter((t) => {
        const at = Date.parse(t)
        return Number.isFinite(at) && (!windowMs || now - at < windowMs)
      })
      kept.push(nowIso)
      hits[rule.id] = kept.slice(-Math.min(MAX_KEPT_HITS, rule.threshold))
      if (!trigger && hits[rule.id].length >= rule.threshold) trigger = rule
    }
    const rec = {
      key_id: keyId,
      hits,
      offenses: prev?.offenses || 0,
      banned_at: prev?.banned_at || null,
      banned_until: prev?.banned_until || null,
      ban_rule_id: prev?.ban_rule_id || null,
      ban_reason: prev?.ban_reason || null,
      ban_request_id: prev?.ban_request_id || null,
      last_hit_at: nowIso,
      last_hit_code: code,
      last_hit_request_id: ev.request_id || null,
      updated_at: nowIso,
    }
    if (trigger) {
      const triggerCode = trigger.codes.find((c) => seen.includes(c)) || code
      rec.offenses += 1
      const minutes = banMinutesFor(trigger, rec.offenses)
      rec.banned_at = nowIso
      rec.banned_until = minutes > 0 ? iso(now + minutes * 60_000) : null
      rec.ban_rule_id = trigger.id
      rec.ban_reason = banReason(trigger, triggerCode)
      rec.ban_request_id = ev.request_id || null
      rec.hits = {}
    }
    const saved = repo.put(rec)
    if (trigger) this._remember(saved)
    return { banned: !!trigger, rec: saved }
  }

  /**
   * 解封：清掉封禁和计数。resetOffenses = 违规次数也清零（下次从第 1 级开始），
   * 这时整行删掉。返回解封后的行（删掉时 null），Key 没有记录时 false。
   */
  unban(keyId, { resetOffenses = false } = {}) {
    const repo = this._bind()
    const id = String(keyId || '').trim()
    const prev = id ? repo.get(id) : null
    if (!prev) return false
    if (resetOffenses) {
      repo.remove(id)
      this._bans?.delete(id)
      return null
    }
    const rec = repo.put({
      ...prev,
      hits: {},
      banned_at: null,
      banned_until: null,
      ban_rule_id: null,
      ban_reason: null,
      ban_request_id: null,
      updated_at: iso(this._now()),
    })
    this._bans?.delete(id)
    return rec
  }

  get(keyId) {
    return this._bind().get(keyId)
  }

  list(limit) {
    return this._bind().list(limit)
  }
}
