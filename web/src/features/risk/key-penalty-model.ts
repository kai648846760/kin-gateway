import type { KeyPenaltyCode, KeyPenaltyRule } from '@/types/panel-key-penalty'

/** 封禁阶梯里每一级可选的时长（分钟）；最后一级另有「永久」(0)。 */
export const STEP_DURATIONS: ReadonlyArray<readonly [number, string]> = [
  [10, '10 分钟'],
  [30, '30 分钟'],
  [60, '1 小时'],
  [360, '6 小时'],
  [1440, '1 天'],
  [4320, '3 天'],
  [10080, '7 天'],
  [43200, '30 天'],
]

/** 统计时间窗（分钟），0 = 不限：一直累计，直到这个 Key 被封或被解封。 */
export const PENALTY_WINDOWS: ReadonlyArray<readonly [number, string]> = [
  [0, '不限（一直累计）'],
  [10, '10 分钟内'],
  [60, '1 小时内'],
  [1440, '24 小时内'],
  [10080, '7 天内'],
]

const CODE_RE = /^[a-z0-9][a-z0-9_.:-]{1,63}$/

export function codeLabel(code: string, codes: KeyPenaltyCode[]) {
  return codes.find((item) => item.code === code)?.label ?? code
}

export function stepLabel(minutes: number) {
  if (minutes === 0) return '永久'
  const preset = STEP_DURATIONS.find(([m]) => m === minutes)
  if (preset) return preset[1]
  if (minutes % 1440 === 0) return `${minutes / 1440} 天`
  if (minutes % 60 === 0) return `${minutes / 60} 小时`
  return `${minutes} 分钟`
}

function windowLabel(minutes: number) {
  if (!minutes) return ''
  return `${stepLabel(minutes)}内`
}

/** 一行说明：`1 小时内累计 3 次「非官方客户端」→ 1 小时 → 1 天 → 永久`。 */
export function ruleSummary(rule: KeyPenaltyRule, codes: KeyPenaltyCode[]) {
  const what =
    rule.name.trim() ||
    rule.codes.map((code) => codeLabel(code, codes)).join('／') ||
    '未选错误码'
  const ladder = rule.ban_steps.map(stepLabel).join(' → ')
  return `${windowLabel(rule.window_minutes)}累计 ${Number.isFinite(rule.threshold) ? rule.threshold : '?'} 次「${what}」→ 封 ${ladder}`
}

/** 和后端 normalizeKeyPenaltyConfig 同样的检查，保存前就提示。 */
export function penaltyRuleProblems(rule: KeyPenaltyRule): string[] {
  const out: string[] = []
  if (!rule.codes.length) out.push('至少选一个错误码')
  if (rule.codes.some((code) => !CODE_RE.test(code)))
    out.push('错误码只能用小写字母、数字、下划线')
  if (rule.codes.includes('api_key_banned'))
    out.push('不能用 api_key_banned（被封禁拒绝的请求本身不计数）')
  if (
    !Number.isInteger(rule.threshold) ||
    rule.threshold < 1 ||
    rule.threshold > 1000
  )
    out.push('累计次数要在 1–1000 之间')
  if (
    !Number.isInteger(rule.window_minutes) ||
    rule.window_minutes < 0 ||
    rule.window_minutes > 525600
  )
    out.push('统计时间窗要在 0–525600 分钟之间')
  const steps = rule.ban_steps
  if (!steps.length || steps.length > 10) out.push('封禁阶梯要有 1–10 级')
  if (steps.some((v) => !Number.isInteger(v) || v < 0 || v > 525600))
    out.push('封禁时长要在 1–525600 分钟之间')
  else {
    if (steps.slice(0, -1).includes(0)) out.push('永久封禁只能放在最后一级')
    const timed = steps.filter((v) => v > 0)
    if (timed.some((v, i) => i > 0 && v < timed[i - 1]))
      out.push('封禁时长要逐级不减')
  }
  return out
}

/** 新规则：第一条默认「非官方客户端」累计 3 次，之后的留空让人选。 */
export function newPenaltyRule(existing: KeyPenaltyRule[]): KeyPenaltyRule {
  const used = new Set(existing.map((rule) => rule.id))
  let id = ''
  do {
    id = `r_${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`
  } while (used.has(id))
  const ccTaken = existing.some((rule) =>
    rule.codes.includes('claude_code_only')
  )
  return {
    id,
    name: '',
    enabled: true,
    codes: ccTaken ? [] : ['claude_code_only'],
    threshold: 3,
    window_minutes: 0,
    ban_steps: [60, 1440, 0],
  }
}
