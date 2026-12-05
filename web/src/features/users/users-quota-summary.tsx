import type { PanelUser } from '@/types/panel-users'
import {
  type QuotaWindowKey,
  usdTotal,
  usersQuotaSummary,
} from '@/features/users/quota-summary'

const WINDOW_LABEL: Record<QuotaWindowKey, string> = {
  '5h': '5H',
  '7d': '7D',
}

/** 用户页顶部:所有用户 5H / 7D 所需额度(只给管理员看,金额是美元)。 */
export function UsersQuotaSummary({
  users,
}: {
  users: readonly PanelUser[] | null | undefined
}) {
  const s = usersQuotaSummary(users)
  const unknown = Math.max(s['5h'].unknown, s['7d'].unknown)
  return (
    <section aria-label='所有用户所需额度' className='mb-4 space-y-2'>
      <div className='grid gap-3 sm:grid-cols-2'>
        {(['5h', '7d'] as const).map((k) => {
          const t = s[k]
          return (
            <div key={k} className='rounded-md border px-4 py-3'>
              <div className='text-[13px] text-muted-foreground'>
                所有用户 {WINDOW_LABEL[k]} 所需额度
              </div>
              <div className='mt-1 font-mono text-2xl font-semibold tabular-nums'>
                {usdTotal(t.limit)}
              </div>
              <div className='mt-1 text-xs text-muted-foreground tabular-nums'>
                当前窗口已用 {usdTotal(t.used)} · 还剩 {usdTotal(t.remaining)}
                {t.unknown > 0 ? ` · ${t.unknown} 个套餐总额未定未计入` : ''}
              </div>
            </div>
          )
        })}
      </div>
      <p className='text-xs text-muted-foreground'>
        按启用用户名下未过期套餐的额度上限合计，一个用户绑了多个套餐（或同一个套餐多份）就逐份累加；已停用用户和已过期套餐不算。共{' '}
        {s.users} 位用户 · {s.plans} 个套餐
        {unknown > 0 ? '；总额还在校准或对齐账号失效的套餐暂不计入' : ''}。
      </p>
    </section>
  )
}
