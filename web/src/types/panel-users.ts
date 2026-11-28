import type { PanelRole } from './panel-auth'
import type { PlanLapse, PlanWindowStatus } from './plans'

export type PanelUserPlan = {
  id: string
  name: string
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
  /** 套餐已全部到期被自动回收,请求按「套餐已到期」拦截;null = 没有。 */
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
