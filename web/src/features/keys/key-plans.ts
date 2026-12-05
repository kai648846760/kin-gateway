import type { MyPlan } from '@/types/plans'

/**
 * 密钥绑定套餐(api_keys.plan_ids 的每一项,和后端 keyBindsPlan 一致):
 *   「套餐 id」   —— 这个套餐的每一份(老密钥的写法,以后再加的份也自动算进来);
 *   「套餐 id#n」 —— 只用第 n 份,第 1 份写「套餐 id#1」。
 * 选择框里同一个套餐的几份分开列出,勾哪份就只用哪份;新勾的一律按份记。
 */
export type KeyPlanOption = {
  /** 这一份在密钥里的写法:「套餐 id#n」。 */
  id: string
  planId: string
  slot: number
  /** 第 2 份起带「· 第 n 份」。 */
  name: string
  baseName: string
  expired: boolean
}

/** 租户自己的套餐(GET /api/panel/plans,每一份一项)→ 密钥的可选项。 */
export function keyPlanOptions(
  plans: readonly MyPlan[] | undefined
): KeyPlanOption[] {
  return (plans || []).map((p) => {
    const planId = p.plan_id || p.id.replace(/#\d+$/, '')
    const slot = Math.trunc(Number(p.slot)) || 1
    return {
      id: `${planId}#${slot}`,
      planId,
      slot,
      name: p.name,
      baseName: p.base_name || p.name,
      expired: !!p.expired,
    }
  })
}

/** 密钥的一项绑定 → { planId, slot };slot = null 表示这个套餐的每一份。 */
export function parseKeyPlanEntry(entry: string): {
  planId: string
  slot: number | null
} {
  const m = /^(.+?)#(\d{1,3})$/.exec(entry)
  return m
    ? { planId: m[1], slot: Number(m[2]) }
    : { planId: entry, slot: null }
}

/** 这一份是否被密钥用到:按份勾了它,或者绑的是整个套餐。 */
export function isKeyPlanChecked(
  ids: readonly string[],
  option: KeyPlanOption
): boolean {
  return ids.includes(option.id) || ids.includes(option.planId)
}

/**
 * 勾上 / 取消一份。取消的那份如果是通过「整个套餐」算进来的,就把整个套餐
 * 原地换成同一个套餐的其余几份(顺序不变),只去掉这一份。
 */
export function toggleKeyPlan(
  ids: readonly string[],
  options: readonly KeyPlanOption[],
  option: KeyPlanOption,
  on: boolean
): string[] {
  if (on) return isKeyPlanChecked(ids, option) ? [...ids] : [...ids, option.id]
  const out: string[] = []
  for (const id of ids) {
    if (id === option.id) continue
    if (id === option.planId) {
      for (const o of options) {
        if (
          o.planId === option.planId &&
          o.id !== option.id &&
          !ids.includes(o.id)
        )
          out.push(o.id)
      }
      continue
    }
    out.push(id)
  }
  return [...new Set(out)]
}

/** 选择框里要列出的:还在用的每一份,加上已经勾着的过期份(好让人取消)。 */
export function visibleKeyPlanOptions(
  ids: readonly string[],
  options: readonly KeyPlanOption[]
): KeyPlanOption[] {
  return options.filter((o) => !o.expired || isKeyPlanChecked(ids, o))
}

/** 密钥列表里的「套餐：…」:按份绑的显示那一份,整个套餐的显示套餐名(几份时注明全部)。 */
export function keyPlansLabel(
  ids: readonly string[],
  options: readonly KeyPlanOption[]
): string {
  const names = ids.map((id) => {
    const exact = options.find((o) => o.id === id)
    if (exact) return exact.name
    const { planId, slot } = parseKeyPlanEntry(id)
    const copies = options.filter((o) => o.planId === planId)
    if (slot != null || !copies.length) return '已移除的套餐'
    return copies.length > 1
      ? `${copies[0].baseName}（全部 ${copies.length} 份）`
      : copies[0].baseName
  })
  return [...new Set(names)].join('、')
}
