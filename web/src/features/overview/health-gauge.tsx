import { cn } from '@/lib/utils'

/**
 * 环形健康度：颜色按分档（≥80 良好 / ≥50 注意 / 其余 异常），环内只放分数，
 * 标签与状态词放在环下方——以前标签也塞在环里，分数一变宽或字体回退时会和数字叠在一起。
 */
export function HealthDonut({
  score,
  label,
  size = 84,
}: {
  score: number
  label: string
  size?: number
}) {
  const p = Math.max(0, Math.min(100, Math.round(Number(score) || 0)))
  const r = 30
  const c = 2 * Math.PI * r
  const tone =
    p >= 80
      ? { color: 'var(--status-ok)', word: '良好' }
      : p >= 50
        ? { color: 'var(--status-caution)', word: '注意' }
        : { color: 'var(--status-bad)', word: '异常' }
  return (
    <div
      className='flex shrink-0 flex-col items-center gap-1.5'
      role='img'
      aria-label={`${label} ${p} 分，${tone.word}`}
    >
      <div className='relative' style={{ width: size, height: size }}>
        <svg viewBox='0 0 72 72' width={size} height={size} aria-hidden>
          <circle
            cx={36}
            cy={36}
            r={r}
            fill='none'
            stroke='var(--border)'
            strokeWidth={5}
          />
          <circle
            cx={36}
            cy={36}
            r={r}
            fill='none'
            stroke={tone.color}
            strokeWidth={5}
            strokeLinecap='round'
            strokeDasharray={c.toFixed(1)}
            strokeDashoffset={(c * (1 - p / 100)).toFixed(1)}
            transform='rotate(-90 36 36)'
          />
        </svg>
        <span className='absolute inset-0 grid place-items-center text-[22px] leading-none font-semibold tracking-[-0.04em] tabular-nums'>
          {p}
        </span>
      </div>
      <span className='text-[11.5px] leading-none whitespace-nowrap text-muted-foreground'>
        {label} ·{' '}
        <b className='font-semibold' style={{ color: tone.color }}>
          {tone.word}
        </b>
      </span>
    </div>
  )
}

export const HEALTH_SEGMENTS = [
  { key: 'ok', label: '可用', color: 'var(--status-ok)' },
  { key: 'caution', label: '警告', color: 'var(--status-caution)' },
  { key: 'warn', label: '限制', color: 'var(--status-warn)' },
  { key: 'bad', label: '无效凭证', color: 'var(--status-bad)' },
  { key: 'none', label: '未使用', color: 'var(--status-none)' },
] as const

export type HealthBuckets = Record<
  (typeof HEALTH_SEGMENTS)[number]['key'],
  number
>

/** 分段健康条。对齐 index.html 的 `healthBar(buckets, total)`。 */
export function HealthBar({
  buckets,
  total,
}: {
  buckets: HealthBuckets
  total: number
}) {
  const segs = HEALTH_SEGMENTS.filter((s) => buckets[s.key] > 0)
  return (
    <div className='flex h-2.5 gap-0.5 overflow-hidden rounded-full bg-muted'>
      {segs.length ? (
        segs.map((s) => (
          <i
            key={s.key}
            title={`${s.label} ${buckets[s.key]}`}
            style={{
              flex: `${buckets[s.key]} 1 0`,
              minWidth: 6,
              background: s.color,
              borderRadius: 2,
            }}
          />
        ))
      ) : (
        <i
          style={{ flex: Math.max(total, 1), background: 'var(--status-none)' }}
          className='rounded-sm'
        />
      )}
    </div>
  )
}

/** 分段图例。对齐 index.html 的 `healthLegend(buckets)`。 */
export function HealthLegend({ buckets }: { buckets: HealthBuckets }) {
  return (
    <div className='flex flex-wrap gap-x-4 gap-y-1.5'>
      {HEALTH_SEGMENTS.map((s) => (
        <span
          key={s.key}
          className={cn(
            'flex items-center gap-1.5 text-[11.5px] text-muted-foreground',
            buckets[s.key] === 0 && 'opacity-40'
          )}
        >
          <span
            className='block size-1.5 shrink-0 rounded-full'
            style={{ background: s.color }}
          />
          <b className='text-[13px] font-semibold text-foreground tabular-nums'>
            {buckets[s.key]}
          </b>
          {s.label}
        </span>
      ))}
    </div>
  )
}
