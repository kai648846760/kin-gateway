import type { PanelRole } from './panel-auth'
import type { PlanLapse, PlanWindowStatus } from './plans'

export type PanelUserPlan = {
  /** 这一份的归属键:第 1 份 = 套餐 id,同一个套餐的第 n 份 = 「套餐 id#n」。 */
  id: string
  /** 套餐 id(同一个套餐的几份相同)。 */
  plan_id?: string
  /** 第几份(1 起)。 */
  slot?: number
  /** 名字:第 2 份起带「· 第 n 份」;base_name 是套餐本名。 */
  name: string
  base_name?: string
  /** 到期时间(ISO);null = 永久。 */
  expires_at?: string | null
  expired?: boolean
  days_left?: number | null
  windows: Record<'5h' | '7d' | 'fable', PlanWindowStatus>
}

export type PanelUser = {
  id: string
  username: string
  role: PanelRole
  enabled: boolean
  /** 分配的 Claude 套餐(多个,按顺序排队计);空 = 不限额。 */
  plan_ids?: string[]
  plan_name?: string | null
  plans?: PanelUserPlan[]
  /** 套餐已全部过期被自动回收,请求按「套餐已过期」拦截;null = 没有。 */
  plan_lapse?: PlanLapse | null
  /** 该用户所有 Key 的在途请求合计上限；管理员不受限。 */
  concurrency?: number
  /** 该账号是否已开启两步验证（只读，管理员可重置）。 */
  two_factor?: boolean
  created_at?: string
  last_login_at?: string
}

export type PanelUsersPayload = {
  items?: PanelUser[]
}
