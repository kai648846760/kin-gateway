/** 风险审计「惩罚」：按规则封禁 Key（`/api/panel/key-penalties`）。 */
export type KeyPenaltyRule = {
  id: string
  name: string
  enabled: boolean
  /** 错误码或最终状态，命中任一即计一次 */
  codes: string[]
  /** 累计几次就封 */
  threshold: number
  /** 统计时间窗（分钟），0 = 不限，一直累计到下次封禁或解封 */
  window_minutes: number
  /** 第 n 次被封用第 n 级（分钟），0 = 永久；超过阶梯后一直用最后一级 */
  ban_steps: number[]
}

export type KeyPenaltyConfig = { rules: KeyPenaltyRule[] }

export type KeyPenaltyCode = { code: string; label: string; hint: string }

export type KeyPenaltyState = 'banned' | 'watching' | 'expired'

export type KeyPenaltyRecord = {
  key_id: string
  key_name: string | null
  key_masked: string | null
  key_status: string | null
  key_deleted: boolean
  user_id: string | number | null
  user_name: string | null
  state: KeyPenaltyState
  /** 被规则封过几次 */
  offenses: number
  banned_at: string | null
  banned_until: string | null
  ban_rule_id: string | null
  ban_reason: string | null
  ban_request_id: string | null
  last_hit_at: string | null
  last_hit_code: string | null
  last_hit_request_id: string | null
  updated_at: string
  /** 当前计数期内各规则的命中数 */
  hits: { rule_id: string; count: number; threshold: number }[]
}

export type KeyPenaltySnapshot = {
  config: KeyPenaltyConfig
  codes: KeyPenaltyCode[]
  keys: KeyPenaltyRecord[]
  banned_count: number
}
