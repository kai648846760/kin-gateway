import type { Plan } from '@/types/plans'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'

/** 套餐到期时间:planId → ISO 时间,null = 永久。 */
export type PlanExpiries = Record<string, string | null>

/** 某天的 23:59:59(本地时间)。 */
function endOfDay(date: Date): Date {
  const d = new Date(date)
  d.setHours(23, 59, 59, 0)
  return d
}

/** 从 `from` 起加 n 个月(月底溢出时落在下个月最后一天之前)。 */
export function addMonths(from: Date, n: number): Date {
  const d = new Date(from)
  const day = d.getDate()
  d.setDate(1)
  d.setMonth(d.getMonth() + n)
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()
  d.setDate(Math.min(day, last))
  return endOfDay(d)
}

/** 新勾选套餐的默认到期:1 个月后。 */
export function defaultPlanExpiry(now = new Date()): string {
  return addMonths(now, 1).toISOString()
}

function dateInputValue(iso: string | null | undefined): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export function planExpiryLabel(
  iso: string | null | undefined,
  now = Date.now()
): string {
  if (!iso) return '永久'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return '永久'
  if (t <= now) return `已到期(${dateInputValue(iso)})`
  const days = Math.ceil((t - now) / 86_400_000)
  return `剩 ${days} 天 · ${dateInputValue(iso)} 到期`
}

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
                  value={dateInputValue(exp)}
                  onChange={(e) => {
                    const v = e.target.value
                    if (!v) return setExpiry(p.id, null)
                    const [y, m, d] = v.split('-').map(Number)
                    setExpiry(
                      p.id,
                      endOfDay(new Date(y, m - 1, d)).toISOString()
                    )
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
