export type PlanMode = 'fixed' | 'auto'
/** fable 窗口的模式;off = 未配置,fable 模型只看 7d(按套餐的 fable_7d_weight 倍扣)。 */
export type PlanWindowMode = 'off' | 'fixed' | 'auto'

export type PlanWindowKey = '5h' | '7d' | 'fable'

/**
 * 窗口状态:ok 正常 | fresh 对齐账号窗口还没开始用(按满额放行) | pending 总额还在校准(按无额度)
 * | unset 未配置 | missing 对齐账号已失效 | fable_disabled 账号没开通 Fable 额度
 * | none 套餐不含该额度(Fable 固定额度 0,Fable 请求不走这个套餐;展示为「--」)。
 */
export type PlanWindowState =
  'ok' | 'fresh' | 'pending' | 'unset' | 'missing' | 'fable_disabled' | 'none'

export type PlanCalibrationBasis = {
  /** solid = 账号用量增长 ≥5 个百分点的正式推算;provisional = 1–4 个百分点的初步推算。 */
  quality?: 'solid' | 'provisional'
  /** 校准样本里账号已用比例的增量(0..1)。 */
  basis_util: number
  /** 同一阶段内网关在该账号上的花费(美元)。 */
  basis_usd: number
  /** 参与推算的窗口数 / 账号数(按套餐类型对齐时是同类所有账号)。 */
  series?: number
  accounts?: number
  updated_at: string
}

export type PlanWindowStatus = {
  mode: PlanWindowMode
  state?: PlanWindowState
  /** 用户已用比例(0..1);未知为 null。 */
  used_ratio?: number | null
  /** 用户在这个窗口还没开始计时(首次使用后开始),已用按 0。 */
  idle?: boolean
  /** 对齐账号自己的窗口重置时间(仅管理员视图参考;用户的重置看 reset_at)。 */
  account_reset_at?: string | null
  calibration?: PlanCalibrationBasis | null
  /** 对齐账号的推算不足 $5(或尚未推算),总额按下限 $5。 */
  floored?: boolean
  used: number | null
  limit: number | null
  remaining: number | null
  used_usd?: number | null
  limit_usd?: number | null
  remaining_usd?: number | null
  sampled?: boolean
  utilization?: number | null
  /** fable 窗口未配置(mode=off)。 */
  unset?: boolean
  /** auto 对齐的账号没开通官方 extra usage。 */
  fable_disabled?: boolean
  /** 套餐不含该额度(Fable 固定 0)。 */
  none?: boolean
  reset_at: string | null
  label: string
  missing?: boolean
  account_id?: string
  /** 对齐的套餐类型(team_premium …);旧套餐按单个账号对齐时没有。 */
  align_type?: string
  /** 这一类当前有几个账号。 */
  members?: number
}

export type PlanEstimate = {
  utilization: number
  reset_at: string | null
  /** 校准出的窗口总额(美元);未校准为 null。 */
  estimate: number | null
  /** 实际生效的总额:推算与下限 $5 取大。 */
  effective?: number
  min_usd?: number
  quality?: 'solid' | 'provisional' | null
  basis_util?: number | null
  basis_usd?: number | null
  calibrated_at?: string | null
  enabled?: boolean
  /** 套餐类型:同类账号数、参与推算的窗口数 / 账号数。 */
  members?: number
  series?: number
  accounts?: number
}

/** 模型家族(和后端 planModelFamily 同口径:claude-fable* / haiku / sonnet / opus / 其他)。 */
export type PlanModelFamily = 'opus' | 'sonnet' | 'haiku' | 'fable' | 'other'

/**
 * 套餐的模型系数:请求花费 × 系数 = 扣掉的套餐额度(0–100,两位小数,0 = 不扣)。
 * Opus / Sonnet / Haiku / 其他扣 5 小时 + 7 天;Fable 扣 Fable 额度(原价)+ 7 天(× 系数)。
 */
export type PlanModelWeights = Record<PlanModelFamily, number>

export type Plan = {
  id: string
  name: string
  notes: string
  mode_5h: PlanMode
  limit_5h: number
  account_id_5h: string
  mode_7d: PlanMode
  limit_7d: number
  account_id_7d: string
  mode_fable?: PlanWindowMode
  limit_fable?: number
  account_id_fable?: string
  /** Fable 花费在 7 天额度里按几倍扣(0–100,0 = 不扣 7 天);老数据没有按 3。等于 model_weights.fable。 */
  fable_7d_weight?: number
  /** 模型系数(2.1.65 起;老响应没有,按默认)。 */
  model_weights?: PlanModelWeights
  created_at?: string
  updated_at?: string
  windows?: Record<PlanWindowKey, PlanWindowStatus>
  estimates?: Partial<Record<PlanWindowKey, PlanEstimate | null>>
  assigned_users?: number
}

export type PlansPayload = { items?: Plan[] }

/** 租户视角的窗口:只有百分比,不含美元金额与对齐账号信息。 */
export type MyPlanWindow = {
  mode: PlanWindowMode
  state?: PlanWindowState
  used_ratio: number | null
  remaining: number | null
  /** 用户自己的窗口重置时间。 */
  reset_at: string | null
  /** 还没开始计时:首次使用后开始倒计时。 */
  idle?: boolean
}

/** 租户视角的 GET /api/panel/plans:只有套餐名与用量百分比。 */
export type MyPlan = {
  /** 这一份的归属键:第 1 份 = 套餐 id,同一个套餐的第 n 份 = 「套餐 id#n」。 */
  id: string
  /** 套餐 id(Key 按它绑定,同一个套餐的几份都算)。 */
  plan_id?: string
  slot?: number
  /** 第 2 份起带「· 第 n 份」;base_name 是套餐本名。 */
  name: string
  base_name?: string
  /** 到期时间(ISO);null = 永久。 */
  expires_at?: string | null
  expired?: boolean
  days_left?: number | null
  windows: Record<PlanWindowKey, MyPlanWindow>
}

/** 套餐全部过期被自动回收:请求按「套餐已过期」拦截,直到管理员重新分配。 */
export type PlanLapse = {
  reclaimed_at: string
  plans: { plan_id?: string; name: string; expires_at: string }[]
}

export type MyPlansPayload = { items?: MyPlan[]; lapse?: PlanLapse | null }

export type PlanAccountOption = {
  account_id: string
  label: string
  vm_id: string
  windows?: Partial<Record<PlanWindowKey, PlanEstimate | null>>
}

/** 套餐对齐的单位:账号套餐类型(同类账号的官方额度相同,读数一起推算)。 */
export type PlanTypeOption = {
  type: string
  /** 写进 account_id_* 的值:'tier:<type>'。 */
  value: string
  label: string
  members: { vm_id: string; label: string }[]
  windows?: Partial<Record<PlanWindowKey, PlanEstimate | null>>
}

export type PlanAccountsPayload = {
  items?: PlanAccountOption[]
  types?: PlanTypeOption[]
}
