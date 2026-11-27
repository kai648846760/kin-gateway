import type { ReactNode } from 'react'
import { Main } from '@/components/layout/main'

type PageHeaderProps = {
  title: string
  description?: string
  children?: ReactNode
  extra?: ReactNode
  fluid?: boolean
}

export function PageHeader({
  title,
  description,
  children,
  extra,
  fluid,
}: PageHeaderProps) {
  return (
    <Main fluid={fluid}>
      <div className='mb-5 flex flex-wrap items-end justify-between gap-x-3 gap-y-2'>
        <div className='max-w-full min-w-0'>
          <h2
            className='truncate text-xl font-semibold tracking-tight'
            title={title}
          >
            {title}
          </h2>
          {description ? (
            <p className='mt-0.5 text-[13px] text-muted-foreground'>
              {description}
            </p>
          ) : null}
        </div>
        {extra}
      </div>
      {children}
    </Main>
  )
}
