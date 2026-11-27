import { Checkbox } from '@/components/ui/checkbox'
import type { Plan } from '@/types/plans'

/** 套餐多选:一个用户可绑多个套餐,请求花费按勾选顺序排队扣减,全部打满才拒绝。 */
export function PlanMultiPicker({
  plans,
  value,
  onChange,
  id,
  describedBy,
}: {
  plans: Plan[]
  value: string[]
  onChange: (ids: string[]) => void
  id?: string
  describedBy?: string
}) {
  const toggle = (planId: string, on: boolean) => {
    if (on) onChange([...value.filter((v) => v !== planId), planId])
    else onChange(value.filter((v) => v !== planId))
  }
  return (
    <div id={id} className='max-h-40 space-y-1.5 overflow-y-auto rounded-md border p-2'>
      {plans.length === 0 ? (
        <p className='text-xs text-muted-foreground'>还没有套餐,先到「套餐」页创建。</p>
      ) : null}
      {plans.map((p) => (
        <label key={p.id} className='flex items-center gap-2 text-sm'>
          <Checkbox
            checked={value.includes(p.id)}
            onCheckedChange={(v) => toggle(p.id, v === true)}
            aria-describedby={describedBy}
          />
          {p.name}
        </label>
      ))}
      {value.length === 0 ? (
        <p className='text-xs text-muted-foreground'>全不勾 = 不限额。</p>
      ) : null}
    </div>
  )
}
