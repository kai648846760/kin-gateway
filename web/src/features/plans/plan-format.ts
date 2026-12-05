import type {
  MyPlanWindow,
  PlanLapse,
  PlanModelFamily,
  PlanModelWeights,
  PlanWindowKey,
  PlanWindowStatus,
} from '@/types/plans'

export function usd(n: number): string {
  const v = Number(n)
  // 微型额度(低于 1 美分)不能显示成 US$0.00,否则与 0 无法区分。
  return `US$${v > 0 && v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`
}

export function pct(ratio: number | null | undefined): string {
  if (ratio == null || !Number.isFinite(ratio)) return '--'
  return `${Math.round(ratio * 100)}%`
}

type AnyWindow = Pick<
  PlanWindowStatus,
  'mode' | 'state' | 'remaining' | 'used_ratio'
> &
  Partial<
    Pick<
      PlanWindowStatus,
      | 'unset'
      | 'missing'
      | 'fable_disabled'
      | 'none'
      | 'sampled'
      | 'utilization'
    >
  >

/** 兼容旧响应(没有 state 字段)推出窗口状态。 */
export function windowState(
  st?: AnyWindow | MyPlanWindow | null
): NonNullable<PlanWindowStatus['state']> {
  if (!st) return 'unset'
  if (st.state) return st.state
  const s = st as AnyWindow
  if (st.mode === 'off' || s.unset) return 'unset'
  if (s.missing) return 'missing'
  if (s.fable_disabled) return 'fable_disabled'
  if (s.none) return 'none'
  if (st.mode === 'auto' && !s.sampled)
    return (s.utilization ?? 0) > 0 ? 'pending' : 'fresh'
  return 'ok'
}

/** 用户已用比例(0..1):全新窗口算 0;未知为 null。 */
export function usedRatio(st?: AnyWindow | MyPlanWindow | null): number | null {
  if (!st) return null
  const state = windowState(st)
  if (state === 'fresh') return 0
  if (state !== 'ok') return null
  if (st.used_ratio != null) return Math.min(1, Math.max(0, st.used_ratio))
  return st.remaining != null
    ? Math.min(1, Math.max(0, 1 - st.remaining))
    : null
}

/** 套餐不含这项额度(Fable 固定 0)时的展示。 */
export const NO_QUOTA_TEXT = '--'

/** 窗口不可用时给用户看的一句话;可用时为 null。 */
export function windowNote(
  st?: AnyWindow | MyPlanWindow | null
): string | null {
  switch (windowState(st)) {
    case 'none':
      return NO_QUOTA_TEXT
    case 'unset':
      return '未配置'
    case 'pending':
      return '额度校准中'
    case 'missing':
    case 'fable_disabled':
      return '暂不可用'
    default:
      return null
  }
}

/** 用户表 / 统计卡里的「剩余 N%」。 */
export function remainingPctText(st?: AnyWindow | MyPlanWindow | null): string {
  const note = windowNote(st)
  if (note) return note
  const used = usedRatio(st)
  return used == null ? '--' : `剩 ${pct(1 - used)}`
}

/**
 * 管理员套餐列表的窗口单元格。
 * fixed=固定美元上限;auto=对齐账号 + 校准出的窗口总额(及其依据)+ 账号当前已用比例。
 */
export function windowSummary(st?: PlanWindowStatus | null): string {
  if (!st) return '--'
  const state = windowState(st)
  if (state === 'unset') return '未配置'
  if (state === 'none') return '不含 Fable 额度(Fable 请求不走这个套餐)'
  if (state === 'fable_disabled')
    return st.align_type
      ? `${st.label} 没有 Fable 周额度(按无额度)`
      : '账号未开通 Fable 额度(按无额度)'
  if (st.mode === 'auto') {
    if (state === 'missing')
      return st.align_type
        ? `对齐的 ${st.label} 账号已经没有了(按无额度)`
        : '对齐账号已失效(按无额度)'
    const base = alignedWho(st)
    if (state === 'pending')
      return `${base} · 总额校准中,暂按无额度 · 账号已用 ${pct(st.utilization)}`
    if (state === 'fresh') return `${base} · 账号窗口未开始使用,按满额放行`
    const basis = st.calibration
      ? `(${st.calibration.quality === 'provisional' ? '初步推算,' : ''}依据:${basisText(st.calibration)})`
      : ''
    return `${base} · 推算总额 ${usd(st.limit ?? 0)}${basis} · ${usedWord(st)} ${pct(st.utilization)}`
  }
  return `固定 ${usd(st.limit ?? 0)}`
}

/** 「对齐 Team 高级(6 个号)」;旧套餐按单个账号对齐时是账号名。 */
function alignedWho(st: PlanWindowStatus): string {
  return st.align_type
    ? `对齐 ${st.label}(${st.members ?? 0} 个号)`
    : `对齐 ${st.label || st.account_id || '--'}`
}

function usedWord(st: PlanWindowStatus): string {
  return st.align_type ? '平均已用' : '账号已用'
}

/** 推算依据:「3 个号 · 7 个窗口,累计 +41% 期间网关花 US$52.10」。 */
export function basisText(c: {
  basis_util: number
  basis_usd: number
  series?: number
  accounts?: number
}): string {
  const scope =
    c.accounts && c.series ? `${c.accounts} 个号 · ${c.series} 个窗口,` : ''
  return `${scope}累计 +${pct(c.basis_util)} 期间网关花 ${usd(c.basis_usd)}`
}

/** 管理员表格单元格的分行展示:主数字 / 对齐账号与当前用量 / 推算依据。 */
export type WindowCellParts = {
  main: string
  sub?: string
  hint?: string
  muted?: boolean
  warn?: boolean
}

export function windowCellParts(st?: PlanWindowStatus | null): WindowCellParts {
  const state = windowState(st)
  if (!st || state === 'unset') return { main: '未配置', muted: true }
  if (state === 'none')
    return { main: NO_QUOTA_TEXT, sub: '不含 Fable 额度', muted: true }
  if (state === 'fable_disabled')
    return {
      main: '无额度',
      sub: st.align_type
        ? `${st.label} 没有 Fable 周额度`
        : '账号未开通 Fable 额度',
      warn: true,
    }
  if (state === 'missing')
    return {
      main: '无额度',
      sub: st.align_type ? `${st.label} 账号已经没有了` : '对齐账号已失效',
      warn: true,
    }
  if (st.mode !== 'auto') return { main: usd(st.limit ?? 0), sub: '固定额度' }
  const sub = `${alignedWho(st)} · ${usedWord(st)} ${pct(st.utilization)}`
  if (state === 'pending')
    return { main: '校准中', sub, hint: '推算出来前按无额度', warn: true }
  if (state === 'fresh')
    return { main: '满额放行', sub, hint: '账号窗口还没开始用' }
  const c = st.calibration
  if (st.floored) {
    return {
      main: `${usd(st.limit ?? 5)}(下限)`,
      sub,
      hint: c ? '推算不足 $5,按下限 $5' : '尚未推算出总额,按下限 $5',
    }
  }
  const basis = c ? basisText(c) : undefined
  if (c?.quality === 'provisional')
    return {
      main: `${usd(st.limit ?? 0)}(初步)`,
      sub,
      hint: `初步推算:${basis},用量再涨会更准`,
    }
  return {
    main: usd(st.limit ?? 0),
    sub,
    hint: basis ? `依据:${basis}` : undefined,
  }
}

/** 「基础版、Team 版 已于 2026-12-01 过期」。 */
export function planLapseText(lapse: PlanLapse | null | undefined): string {
  if (!lapse) return ''
  const names = lapse.plans.map((p) => p.name).filter(Boolean)
  const last = lapse.plans
    .map((p) => Date.parse(p.expires_at))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0]
  const day = last
    ? new Date(last).toLocaleDateString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      })
    : ''
  return `${names.length ? names.join('、') : '套餐'}${day ? ` 已于 ${day} 过期` : ' 已过期'}`
}

/** 套餐没设时的默认倍数(和后端 DEFAULT_FABLE_7D_WEIGHT 一致)。 */
export const DEFAULT_FABLE_7D_WEIGHT = 3
export const PLAN_WEIGHT_MAX = 100

/** 合法的系数:0–100 的有限数,两位小数;否则 null(和后端 planWeightValue 一致)。 */
export function weightValue(value: unknown): number | null {
  if (value === null || value === undefined || typeof value === 'boolean')
    return null
  if (typeof value === 'string' && value.trim() === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0 || n > PLAN_WEIGHT_MAX) return null
  return Math.round(n * 100) / 100
}

/** 套餐的 Fable 扣 7 天倍数;缺省 / 非法按 3。 */
export function fableWeight(
  plan?: {
    fable_7d_weight?: number
    model_weights?: Partial<PlanModelWeights> | null
  } | null
): number {
  return (
    weightValue(plan?.model_weights?.fable) ??
    weightValue(plan?.fable_7d_weight) ??
    DEFAULT_FABLE_7D_WEIGHT
  )
}

/** 默认系数(和后端 DEFAULT_PLAN_WEIGHTS 一致):按官方单价折成 Opus 等价金额。 */
export const DEFAULT_PLAN_WEIGHTS: PlanModelWeights = {
  opus: 1,
  sonnet: 2,
  haiku: 40,
  fable: 3,
  other: 1,
}

/**
 * 展示顺序:先是扣 5 小时 + 7 天的四类,最后是 Fable(扣 Fable 额度 + 7 天)。
 * windows 是这一类扣哪些额度;fable 额度按原价扣,不乘系数。
 */
export const PLAN_WEIGHT_ROWS: {
  family: PlanModelFamily
  label: string
  windows: PlanWindowKey[]
}[] = [
  { family: 'opus', label: 'Opus', windows: ['5h', '7d'] },
  { family: 'sonnet', label: 'Sonnet', windows: ['5h', '7d'] },
  { family: 'haiku', label: 'Haiku', windows: ['5h', '7d'] },
  { family: 'other', label: '其他模型', windows: ['5h', '7d'] },
  { family: 'fable', label: 'Fable', windows: ['fable', '7d'] },
]

/** 套餐的系数表(五类齐全):缺的、不合法的按默认;Fable 一格兼容只有 fable_7d_weight 的老响应。 */
export function planWeights(
  plan?: {
    fable_7d_weight?: number
    model_weights?: Partial<PlanModelWeights> | null
  } | null
): PlanModelWeights {
  const src = plan?.model_weights || {}
  const out = { ...DEFAULT_PLAN_WEIGHTS }
  for (const { family } of PLAN_WEIGHT_ROWS)
    out[family] = weightValue(src[family]) ?? DEFAULT_PLAN_WEIGHTS[family]
  out.fable = fableWeight(plan)
  return out
}

/** 系数的显示:去掉多余的 0(1.50 → 1.5)。 */
export function weightText(n: number): string {
  return String(Math.round(n * 100) / 100)
}

/** 和默认值不同的系数。 */
export function isDefaultWeight(family: PlanModelFamily, n: number): boolean {
  return DEFAULT_PLAN_WEIGHTS[family] === n
}

/**
 * 额度折成这一类模型的原价花费:$100 额度、Haiku 系数 40 → US$2.50。
 * 系数 0 = 不扣(null)。
 */
export function equivalentSpend(limit: number, weight: number): number | null {
  if (!(weight > 0) || !Number.isFinite(limit)) return null
  return limit / weight
}

/** 一行话说清这一类扣什么:「每 $1 花费扣 5 小时、7 天各 $40」。 */
export function weightRuleText(
  family: PlanModelFamily,
  weight: number
): string {
  const w = weightText(weight)
  if (family === 'fable')
    return weight === 0
      ? '扣 Fable 额度(原价),不扣 7 天,不扣 5 小时'
      : `扣 Fable 额度(原价)+ 7 天 × ${w},不扣 5 小时`
  return weight === 0 ? '不扣额度' : `扣 5 小时、7 天各 × ${w}`
}

/** 「按 Fable 花费的 3 倍扣 7 天」;倍数 0 时「不扣 7 天」。 */
export function fableWeightText(weight: number): string {
  return weight === 0 ? '不扣 7 天' : `按 Fable 花费的 ${weight} 倍扣 7 天`
}
