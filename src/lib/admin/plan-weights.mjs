/**
 * 套餐的模型系数(运营定,2.1.65):请求花费 × 系数 = 扣掉的套餐额度。
 *
 *   Opus / Sonnet / Haiku / 其他模型 —— 扣 5 小时 + 7 天,两个窗口用同一个系数;
 *   Fable                           —— 扣 Fable 额度(原价,不乘系数)+ 7 天(× 系数),不扣 5 小时。
 *
 * 默认 Opus 1、Sonnet 2、Haiku 40(按官方单价折成 Opus 等价金额)、Fable 3、其他 1。
 * 每个套餐自己设,0–100,两位小数;0 = 这一类模型不扣(Fable 0 = 不扣 7 天)。
 *
 * 系数在请求时定下来:usage_logs.plan_weight 记的是这条请求当时套餐的系数,改系数只影响
 * 之后的请求。plan_weight 为空的旧行按上线前的规则算(非 Fable × 1,Fable × 套餐当前倍数)。
 *
 * 这里不依赖别的模块:套餐 store、请求日志、CLI 旁路行都用它。
 */

export const PLAN_WEIGHT_FAMILIES = ['opus', 'sonnet', 'haiku', 'fable', 'other']
export const DEFAULT_PLAN_WEIGHTS = Object.freeze({ opus: 1, sonnet: 2, haiku: 40, fable: 3, other: 1 })
export const PLAN_WEIGHT_MAX = 100

/** 和 isFableModel / usage_logs 里 `lower(model) LIKE 'claude-fable%'` 同一个口径。 */
export function planModelFamily(model) {
  const s = String(model || '').toLowerCase()
  if (s.startsWith('claude-fable')) return 'fable'
  if (s.includes('haiku')) return 'haiku'
  if (s.includes('sonnet')) return 'sonnet'
  if (s.includes('opus')) return 'opus'
  return 'other'
}

/** 合法的系数:0–100 的有限数,两位小数;否则 null。 */
export function planWeightValue(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > PLAN_WEIGHT_MAX) return null
  return Math.round(n * 100) / 100
}

/** 读库/读请求时用:缺的、不合法的按默认值,得到五类齐全的系数表。 */
export function planWeightsOf(raw, { fable } = {}) {
  let src = raw
  if (typeof src === 'string') {
    try {
      src = JSON.parse(src)
    } catch {
      src = null
    }
  }
  const obj = src && typeof src === 'object' && !Array.isArray(src) ? src : {}
  const out = {}
  for (const family of PLAN_WEIGHT_FAMILIES) {
    const given = family === 'fable' && fable !== undefined ? fable : obj[family]
    out[family] = planWeightValue(given) ?? DEFAULT_PLAN_WEIGHTS[family]
  }
  return out
}

/** 这条请求扣套餐时乘的系数;没有系数表(没走套餐 / 旧调用方)返回 null。 */
export function planWeightForModel(weights, model) {
  if (!weights || typeof weights !== 'object') return null
  const v = planWeightValue(weights[planModelFamily(model)])
  return v
}
