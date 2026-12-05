import { useQuery } from '@tanstack/react-query'
import { CalendarClock } from 'lucide-react'
import { useAuthStore } from '@/stores/auth-store'
import { cn } from '@/lib/utils'
import { meQueryOptions } from '@/features/auth/queries'
import { planDaysLeft, planExpiryDate } from '@/features/users/plan-expiry'

/** 租户顶栏的套餐到期徽标。只读套餐名与到期时间,不显示金额。 */
export function PlanExpiryBadge({ className }: { className?: string }) {
  const me = useAuthStore((s) => s.me)
  const q = useQuery(meQueryOptions(!me))
  const data = me ?? q.data
  if (!data || data.role !== 'user') return null
  const expiry = data.plan_expiry
  if (!expiry) return null
  const tone = expiry.expired
    ? 'border-destructive/40 bg-destructive/10 text-destructive'
    : expiry.next_expiry && (expiry.next_expiry.days_left ?? 99) <= 3
      ? 'border-[color:var(--status-warn)]/40 bg-[color:var(--status-warn)]/10 text-[color:var(--status-warn)]'
      : 'border-border bg-muted/40 text-muted-foreground'
  const label = expiry.expired
    ? '套餐已过期'
    : !expiry.next_expiry
      ? '套餐永久有效'
      : (() => {
          const days = expiry.next_expiry.days_left
          const day = planExpiryDate(expiry.next_expiry.expires_at)
          const soon =
            days == null
              ? `${day} 到期`
              : days <= 0
                ? `今天到期 · ${day}`
                : `剩 ${days} 天 · ${day} 到期`
          return expiry.items.length > 1
            ? `${expiry.items.length} 个套餐 · ${soon}`
            : soon
        })()
  const allPlans = expiry.items
    .map((p) =>
      p.expired
        ? `${p.name}:已过期(${planExpiryDate(p.expires_at)})`
        : `${p.name}:${p.expires_at ? `${planExpiryDate(p.expires_at)} 到期` : '永久'}`
    )
    .join('\n')
  const title = expiry.expired
    ? `套餐已过期,所有 API Key 暂不可用,请联系管理员续期。\n${allPlans}`
    : expiry.next_expiry
      ? `${expiry.items.length > 1 ? `共 ${expiry.items.length} 个套餐,最早到期的是「${expiry.next_expiry.name}」` : `套餐「${expiry.next_expiry.name}」`}将于 ${planExpiryDate(expiry.next_expiry.expires_at)} 到期(北京时间)。\n${allPlans}`
      : '名下套餐没有到期时间。\n' + allPlans
  return (
    <span
      role='status'
      title={title}
      className={cn(
        'inline-flex h-8 items-center gap-1.5 rounded-md border px-2 text-xs whitespace-nowrap',
        tone,
        className
      )}
    >
      <CalendarClock className='size-3.5 shrink-0' aria-hidden='true' />
      {label}
    </span>
  )
}

/**
 * 套餐卡片上的一行到期时间(多套餐时每张卡片各自显示自己的到期日,
 * 而不是在外面再列一份汇总)。永久套餐不显示这行。
 */
export function PlanExpiryLine({
  expiresAt,
  expired,
  daysLeft: days,
  className,
}: {
  expiresAt?: string | null
  expired?: boolean
  daysLeft?: number | null
  className?: string
}) {
  if (!expiresAt) return null
  const day = planExpiryDate(expiresAt)
  const left = days ?? planDaysLeft(expiresAt)
  const text = expired
    ? `已过期(${day}),不再使用`
    : left <= 0
      ? `今天到期(${day})`
      : `${day} 到期 · 还剩 ${left} 天`
  return (
    <p
      className={cn(
        'flex items-center gap-1 text-[11px] tabular-nums',
        expired
          ? 'text-destructive'
          : left <= 3
            ? 'text-[color:var(--status-warn)]'
            : 'text-muted-foreground',
        className
      )}
    >
      <CalendarClock className='size-3 shrink-0' aria-hidden='true' />
      {text}
    </p>
  )
}
