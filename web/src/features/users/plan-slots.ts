import type { Plan, PlanWindowStatus } from '@/types/plans'

/**
 * 同一个套餐可以给同一个用户绑多份(比如两个高级版),每份各自到期、各自的额度。
 * 每一份用归属键标识:第 1 份 = 套餐 id,第 n 份 = 「套餐 id#n」(和后端一致)。
 */
export const PLAN_SLOT_MAX = 10

export type PlanBinding = { planId: string; slot: number }

export function bindingKey(planId: string, slot = 1): string {
  return slot > 1 ? `${planId}#${slot}` : planId
}

export function parseBinding(key: string): PlanBinding {
  const m = /^(.+?)#(\d{1,3})$/.exec(key)
  if (!m) return { planId: key, slot: 1 }
  const slot = Number(m[2])
  return { planId: m[1], slot: slot >= 1 ? slot : 1 }
}

/** 「第 n 份」;第 1 份不标。 */
export function slotLabel(slot: number): string {
  return slot > 1 ? `第 ${slot} 份` : ''
}

/** 这个套餐已选的各份,按份数排。 */
export function slotsOf(
  value: readonly string[],
  planId: string
): PlanBinding[] {
  return value
    .map(parseBinding)
    .filter((b) => b.planId === planId)
    .sort((a, b) => a.slot - b.slot)
}

/** 再加一份用的份数:最小的空位;已满 PLAN_SLOT_MAX 份返回 null。 */
export function nextSlot(
  value: readonly string[],
  planId: string
): number | null {
  const used = new Set(slotsOf(value, planId).map((b) => b.slot))
  for (let n = 1; n <= PLAN_SLOT_MAX; n++) if (!used.has(n)) return n
  return null
}

/** 同一个套餐里排在它前面的那一份(按份数);没有返回 null。 */
export function previousSlotKey(
  value: readonly string[],
  key: string
): string | null {
  const { planId, slot } = parseBinding(key)
  const before = slotsOf(value, planId).filter((b) => b.slot < slot)
  const prev = before[before.length - 1]
  return prev ? bindingKey(prev.planId, prev.slot) : null
}

export type SelectedWindowTotal = {
  /** 计入的各份在这个窗口的美元上限合计。 */
  limit: number
  /** 总额还不确定(校准中、对齐账号失效)没计入的份数。 */
  unknown: number
}

export type SelectedPlanTotals = {
  '5h': SelectedWindowTotal
  '7d': SelectedWindowTotal
  /** 计入合计的份数(未过期)。 */
  count: number
  /** 已过期、不计入的份数。 */
  expired: number
}

function windowLimit(plan: Plan, key: '5h' | '7d'): number | null {
  const st: PlanWindowStatus | undefined = plan.windows?.[key]
  const fromStatus = st?.limit_usd
  if (
    typeof fromStatus === 'number' &&
    Number.isFinite(fromStatus) &&
    fromStatus > 0
  )
    return fromStatus
  // 没带窗口状态的(旧接口/测试数据):固定额度直接用配置的上限。
  const mode = key === '5h' ? plan.mode_5h : plan.mode_7d
  if (!st && mode !== 'auto') {
    const n = Number(key === '5h' ? plan.limit_5h : plan.limit_7d)
    return Number.isFinite(n) && n > 0 ? n : null
  }
  return null
}

/**
 * 用户编辑页套餐列表上方的合计:已选的每一份(未过期)各自的 5H / 7D 上限相加 ——
 * 多份排队用完一份再用下一份,能用到的总量就是各份之和。
 */
export function selectedPlanTotals(
  value: readonly string[],
  plans: readonly Plan[],
  expires: Record<string, string | null> | undefined,
  now = Date.now()
): SelectedPlanTotals {
  const byId = new Map(plans.map((p) => [p.id, p]))
  const out: SelectedPlanTotals = {
    '5h': { limit: 0, unknown: 0 },
    '7d': { limit: 0, unknown: 0 },
    count: 0,
    expired: 0,
  }
  for (const key of value) {
    const plan = byId.get(parseBinding(key).planId)
    if (!plan) continue
    const exp = expires?.[key]
    if (exp != null && Date.parse(exp) <= now) {
      out.expired += 1
      continue
    }
    out.count += 1
    for (const k of ['5h', '7d'] as const) {
      const limit = windowLimit(plan, k)
      if (limit == null) out[k].unknown += 1
      else out[k].limit += limit
    }
  }
  return out
}
