import type { Plan } from '@/types/plans'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { usdTotal } from '@/features/users/quota-summary'
import {
  addMonths,
  bjEndOfDay,
  defaultPlanExpiry,
  PLAN_TZ_LABEL,
  planExpiryDate,
  planExpiryLabel,
} from './plan-expiry'
import {
  bindingKey,
  nextSlot,
  previousSlotKey,
  selectedPlanTotals,
  slotLabel,
  slotsOf,
} from './plan-slots'

/** 套餐到期时间:归属键(套餐 id / 「套餐 id#n」)→ ISO 时间,null = 永久。 */
export type PlanExpiries = Record<string, string | null>

/**
 * 套餐多选 + 每一份的到期时间。同一个套餐可以再加一份(第 2 份起标「第 n 份」),每份各自到期。
 * 勾选 / 加一份时默认 1 个月;可改日期、续 1 个月(从当前到期日起算)、对齐上一份或设为永久。
 * 请求花费按选中的先后排队扣减,过期的那份不再使用。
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
  const setExpiry = (key: string, iso: string | null) =>
    onExpiresChange?.({ ...(expires || {}), [key]: iso })
  const addSlot = (planId: string) => {
    const slot = nextSlot(value, planId)
    if (slot == null) return
    const key = bindingKey(planId, slot)
    onChange([...value.filter((v) => v !== key), key])
    // 新加的一份总是从今天起 1 个月,不沿用这个位置以前留下的到期日。
    if (withExpiry) setExpiry(key, defaultPlanExpiry())
  }
  const toggle = (planId: string, on: boolean) => {
    if (on) {
      if (slotsOf(value, planId).length) return
      const key = bindingKey(planId, 1)
      onChange([...value, key])
      if (withExpiry && !(expires && key in expires))
        setExpiry(key, defaultPlanExpiry())
    } else {
      // 取消勾选 = 这个套餐的每一份都移除。
      const keys = new Set(
        slotsOf(value, planId).map((b) => bindingKey(b.planId, b.slot))
      )
      onChange(value.filter((v) => !keys.has(v)))
    }
  }
  const removeKey = (key: string) => onChange(value.filter((v) => v !== key))
  const totals = withExpiry ? selectedPlanTotals(value, plans, expires) : null
  const unknown = totals
    ? Math.max(totals['5h'].unknown, totals['7d'].unknown)
    : 0

  return (
    <div className='space-y-1.5'>
      {totals && value.length > 0 ? (
        <div
          aria-label='已选套餐合计'
          className='flex flex-wrap items-baseline gap-x-3 gap-y-0.5 rounded-md bg-muted/50 px-2.5 py-1.5 text-xs'
        >
          <span className='text-muted-foreground'>合计 {totals.count} 份</span>
          <span className='font-mono tabular-nums'>
            5H {usdTotal(totals['5h'].limit)}
          </span>
          <span className='font-mono tabular-nums'>
            7D {usdTotal(totals['7d'].limit)}
          </span>
          {totals.expired > 0 || unknown > 0 ? (
            <span className='text-muted-foreground'>
              {[
                totals.expired > 0 ? `${totals.expired} 份已过期不计` : '',
                unknown > 0 ? `${unknown} 份总额校准中未计入` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          ) : null}
        </div>
      ) : null}
      <div
        id={id}
        className='max-h-72 space-y-1.5 overflow-y-auto rounded-md border p-2'
      >
        {plans.length === 0 ? (
          <p className='text-xs text-muted-foreground'>
            还没有套餐,先到「套餐」页创建。
          </p>
        ) : null}
        {plans.map((p) => {
          const slots = slotsOf(value, p.id)
          const on = slots.length > 0
          const canAdd = withExpiry && on && nextSlot(value, p.id) != null
          return (
            <div key={p.id} className='space-y-1'>
              <label className='flex items-center gap-2 text-sm'>
                <Checkbox
                  checked={on}
                  onCheckedChange={(v) => toggle(p.id, v === true)}
                  aria-describedby={describedBy}
                />
                <span className='min-w-0 flex-1 truncate'>{p.name}</span>
                {slots.length > 1 ? (
                  <span className='shrink-0 text-xs text-muted-foreground'>
                    {slots.length} 份
                  </span>
                ) : null}
              </label>
              {on && withExpiry
                ? slots.map((b) => {
                    const key = bindingKey(b.planId, b.slot)
                    const exp = expires?.[key] ?? null
                    const expired = exp != null && Date.parse(exp) <= Date.now()
                    const prevKey = previousSlotKey(value, key)
                    const prevExp = prevKey
                      ? (expires?.[prevKey] ?? null)
                      : null
                    const label = slotLabel(b.slot)
                    const name = label ? `${p.name} · ${label}` : p.name
                    return (
                      <div key={key} className='space-y-1 pl-6'>
                        <div className='flex items-center gap-2 text-xs'>
                          {label ? (
                            <span className='shrink-0 font-medium'>
                              {label}
                            </span>
                          ) : null}
                          <span
                            className={
                              expired
                                ? 'min-w-0 flex-1 truncate text-destructive'
                                : 'min-w-0 flex-1 truncate text-muted-foreground'
                            }
                          >
                            {planExpiryLabel(exp)}
                          </span>
                          {slots.length > 1 ? (
                            <Button
                              type='button'
                              size='sm'
                              variant='ghost'
                              className='h-6 shrink-0 px-1.5 text-xs text-muted-foreground'
                              aria-label={`移除 ${name}`}
                              onClick={() => removeKey(key)}
                            >
                              <X className='size-3.5' />
                              移除
                            </Button>
                          ) : null}
                        </div>
                        <div className='flex flex-wrap items-center gap-1.5'>
                          <Input
                            type='date'
                            className='h-7 w-36 text-xs'
                            aria-label={`${name} 到期日`}
                            value={planExpiryDate(exp)}
                            title={`${PLAN_TZ_LABEL}当天 23:59:59 到期`}
                            onChange={(e) => {
                              const v = e.target.value
                              if (!v) return setExpiry(key, null)
                              const [y, m, d] = v.split('-').map(Number)
                              setExpiry(
                                key,
                                bjEndOfDay({ y, m, d }).toISOString()
                              )
                            }}
                          />
                          <Button
                            type='button'
                            size='sm'
                            variant='outline'
                            className='h-7 px-2 text-xs'
                            title='从今天起 1 个月'
                            onClick={() => setExpiry(key, defaultPlanExpiry())}
                          >
                            1 个月
                          </Button>
                          <Button
                            type='button'
                            size='sm'
                            variant='ghost'
                            className='h-7 px-2 text-xs'
                            title='从当前到期日起再续 1 个月(已过期的从今天起算)'
                            onClick={() => {
                              const base =
                                exp && Date.parse(exp) > Date.now()
                                  ? new Date(exp)
                                  : new Date()
                              setExpiry(key, addMonths(base, 1).toISOString())
                            }}
                          >
                            续 1 个月
                          </Button>
                          {prevKey ? (
                            <Button
                              type='button'
                              size='sm'
                              variant='ghost'
                              className='h-7 px-2 text-xs'
                              title={`和上一份同一天到期(${planExpiryLabel(prevExp)})`}
                              onClick={() => setExpiry(key, prevExp)}
                            >
                              对齐上一份
                            </Button>
                          ) : null}
                          <Button
                            type='button'
                            size='sm'
                            variant='ghost'
                            className='h-7 px-2 text-xs'
                            onClick={() => setExpiry(key, null)}
                          >
                            永久
                          </Button>
                        </div>
                      </div>
                    )
                  })
                : null}
              {canAdd ? (
                <div className='pl-6'>
                  <Button
                    type='button'
                    size='sm'
                    variant='ghost'
                    className='h-7 px-2 text-xs'
                    onClick={() => addSlot(p.id)}
                  >
                    <Plus className='size-3.5' />
                    再加一份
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
    </div>
  )
}
