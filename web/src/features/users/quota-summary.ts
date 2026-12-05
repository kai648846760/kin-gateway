import type { PanelUser } from '@/types/panel-users'
import type { PlanWindowStatus } from '@/types/plans'

export type QuotaWindowKey = '5h' | '7d'

export type QuotaWindowTotal = {
  /** 所需额度:计入的套餐在这个窗口的美元上限合计。 */
  limit: number
  /** 这些套餐在当前窗口已用的美元合计。 */
  used: number
  /** 当前窗口还能用的美元合计(每个套餐单独封底 0)。 */
  remaining: number
  /** 计入合计的套餐数。 */
  plans: number
  /** 总额还不确定(校准中、对齐账号已失效、未配置)没计入的套餐数。 */
  unknown: number
}

export type UsersQuotaSummary = Record<QuotaWindowKey, QuotaWindowTotal> & {
  /** 计入的用户数:启用、名下至少一个未到期套餐。 */
  users: number
  /** 计入的套餐数(未到期)。 */
  plans: number
}

function emptyTotal(): QuotaWindowTotal {
  return { limit: 0, used: 0, remaining: 0, plans: 0, unknown: 0 }
}

function finite(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0
}

function addWindow(total: QuotaWindowTotal, st?: PlanWindowStatus | null) {
  const limit = finite(st?.limit_usd)
  // 只有拿到正的美元上限才算得出所需额度;校准中(0)、未配置/全新且没总额(null)都不计入。
  if (!st || st.mode === 'off' || !(limit > 0)) {
    total.unknown += 1
    return
  }
  const used = Math.max(0, finite(st.used_usd))
  total.limit += limit
  total.used += used
  total.remaining +=
    st.remaining_usd != null && Number.isFinite(st.remaining_usd)
      ? Math.max(0, st.remaining_usd)
      : Math.max(0, limit - used)
  total.plans += 1
}

/**
 * 用户页顶部的「所有用户 5H / 7D 所需额度」:启用用户名下**未过期**套餐的窗口上限合计。
 * 一个用户绑多个套餐时排队用完一个再用下一个,能用到的总量是各套餐之和,所以逐个累加。
 * 已停用用户的请求会被拒、已过期套餐不再放行,都不算需要的额度。
 */
export function usersQuotaSummary(
  users: readonly PanelUser[] | null | undefined
): UsersQuotaSummary {
  const out: UsersQuotaSummary = {
    '5h': emptyTotal(),
    '7d': emptyTotal(),
    users: 0,
    plans: 0,
  }
  for (const u of users || []) {
    if (u.enabled === false) continue
    const running = (u.plans || []).filter((p) => !p.expired)
    if (!running.length) continue
    out.users += 1
    for (const p of running) {
      out.plans += 1
      addWindow(out['5h'], p.windows?.['5h'])
      addWindow(out['7d'], p.windows?.['7d'])
    }
  }
  return out
}

/** 合计金额:带千分位,和套餐页一样用 US$ 前缀。 */
export function usdTotal(n: number): string {
  const v = Number.isFinite(n) ? n : 0
  return `US$${v.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}
