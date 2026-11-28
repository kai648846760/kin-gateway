import type { Plan } from '@/types/plans'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  addMonths,
  bjEndOfDay,
  defaultPlanExpiry,
  PLAN_TZ_LABEL,
  planExpiryDate,
  planExpiryLabel,
} from './plan-expiry'

/** 套餐到期时间:planId → ISO 时间,null = 永久。 */
export type PlanExpiries = Record<string, string | null>

/**
 * 套餐多选 + 每个套餐的到期时间。勾选时默认 1 个月;可改日期、续 1 个月或设为永久。
 * 请求花费按勾选顺序排队扣减,到期的套餐不再使用。
 */
export function PlanMultiPicker({
  plans,
  value,
  onChange,
  expires,
  onExpiresChange,
  id,
  describedBy,
}: {
  plans: Plan[]
  value: string[]
  onChange: (ids: string[]) => void
  expires?: PlanExpiries
  onExpiresChange?: (next: PlanExpiries) => void
  id?: string
  describedBy?: string
}) {
  const withExpiry = Boolean(onExpiresChange)
  const setExpiry = (planId: string, iso: string | null) =>
    onExpiresChange?.({ ...(expires || {}), [planId]: iso })
  const toggle = (planId: string, on: boolean) => {
    if (on) {
      onChange([...value.filter((v) => v !== planId), planId])
      if (withExpiry && !(expires && planId in expires))
        setExpiry(planId, defaultPlanExpiry())
    } else onChange(value.filter((v) => v !== planId))
  }
  return (
    <div
      id={id}
      className='max-h-64 space-y-1.5 overflow-y-auto rounded-md border p-2'
    >
      {plans.length === 0 ? (
        <p className='text-xs text-muted-foreground'>
          还没有套餐,先到「套餐」页创建。
        </p>
      ) : null}
      {plans.map((p) => {
        const on = value.includes(p.id)
        const exp = expires?.[p.id] ?? null
        const expired = exp != null && Date.parse(exp) <= Date.now()
        return (
          <div key={p.id} className='space-y-1'>
            <label className='flex items-center gap-2 text-sm'>
              <Checkbox
                checked={on}
                onCheckedChange={(v) => toggle(p.id, v === true)}
                aria-describedby={describedBy}
              />
              <span className='min-w-0 flex-1 truncate'>{p.name}</span>
              {on && withExpiry ? (
                <span
                  className={
                    expired
                      ? 'shrink-0 text-xs text-destructive'
                      : 'shrink-0 text-xs text-muted-foreground'
                  }
                >
                  {planExpiryLabel(exp)}
                </span>
              ) : null}
            </label>
            {on && withExpiry ? (
              <div className='flex flex-wrap items-center gap-1.5 pl-6'>
                <Input
                  type='date'
                  className='h-7 w-36 text-xs'
                  aria-label={`${p.name} 到期日`}
                  value={planExpiryDate(exp)}
                  title={`${PLAN_TZ_LABEL}当天 23:59:59 到期`}
                  onChange={(e) => {
                    const v = e.target.value
                    if (!v) return setExpiry(p.id, null)
                    const [y, m, d] = v.split('-').map(Number)
                    setExpiry(p.id, bjEndOfDay({ y, m, d }).toISOString())
                  }}
                />
                <Button
                  type='button'
                  size='sm'
                  variant='outline'
                  className='h-7 px-2 text-xs'
                  onClick={() => setExpiry(p.id, defaultPlanExpiry())}
                >
                  1 个月
                </Button>
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='h-7 px-2 text-xs'
                  onClick={() => {
                    const base =
                      exp && Date.parse(exp) > Date.now()
                        ? new Date(exp)
                        : new Date()
                    setExpiry(p.id, addMonths(base, 1).toISOString())
                  }}
                >
                  续 1 个月
                </Button>
                <Button
                  type='button'
                  size='sm'
                  variant='ghost'
                  className='h-7 px-2 text-xs'
                  onClick={() => setExpiry(p.id, null)}
                >
                  永久
                </Button>
              </div>
            ) : null}
          </div>
        )
      })}
      {value.length === 0 ? (
        <p className='text-xs text-muted-foreground'>全不勾 = 不限额。</p>
      ) : null}
    </div>
  )
}
