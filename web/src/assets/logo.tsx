import { useId, type SVGProps } from 'react'
import { cn } from '@/lib/utils'

/**
 * kin-gateway mark: several account lanes merging into one outbound arrow —
 * many Claude Code accounts behind one API. Self-contained tile (its own
 * gradient), so it needs no backdrop.
 */
export function Logo({ className, ...props }: SVGProps<SVGSVGElement>) {
  const id = useId().replace(/:/g, '')
  return (
    <svg
      viewBox='0 0 48 48'
      xmlns='http://www.w3.org/2000/svg'
      fill='none'
      className={cn('size-6', className)}
      {...props}
    >
      <title>Kin Gateway</title>
      <defs>
        <linearGradient
          id={`${id}-tile`}
          x1='6'
          y1='4'
          x2='42'
          y2='46'
          gradientUnits='userSpaceOnUse'
        >
          <stop offset='0' stopColor='#38BDF8' />
          <stop offset='0.55' stopColor='#2563EB' />
          <stop offset='1' stopColor='#4F46E5' />
        </linearGradient>
        <linearGradient
          id={`${id}-sheen`}
          x1='24'
          y1='2'
          x2='24'
          y2='24'
          gradientUnits='userSpaceOnUse'
        >
          <stop offset='0' stopColor='#fff' stopOpacity='0.28' />
          <stop offset='1' stopColor='#fff' stopOpacity='0' />
        </linearGradient>
      </defs>
      <rect
        x='2'
        y='2'
        width='44'
        height='44'
        rx='12'
        fill={`url(#${id}-tile)`}
      />
      <rect
        x='2'
        y='2'
        width='44'
        height='22'
        rx='12'
        fill={`url(#${id}-sheen)`}
      />
      <path
        d='M12 14.5 C19.5 14.5 20.5 24 27 24'
        stroke='#fff'
        strokeOpacity='0.7'
        strokeWidth='3.8'
        strokeLinecap='round'
      />
      <path
        d='M12 33.5 C19.5 33.5 20.5 24 27 24'
        stroke='#fff'
        strokeOpacity='0.7'
        strokeWidth='3.8'
        strokeLinecap='round'
      />
      <path
        d='M12 24 H34.5'
        stroke='#fff'
        strokeWidth='4.2'
        strokeLinecap='round'
      />
      <path
        d='M28.8 17.8 L35 24 L28.8 30.2'
        stroke='#fff'
        strokeWidth='4.2'
        strokeLinecap='round'
        strokeLinejoin='round'
      />
    </svg>
  )
}
