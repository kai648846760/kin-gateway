import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { RELEASES_API_URL, REPO_URL } from '@/config/repo'
import { Sparkles, X } from 'lucide-react'
import { Logo } from '@/assets/logo'
import {
  RELEASE_CHECK_INTERVAL_MS,
  fetchLatestRelease,
  hasNewerRelease,
  readDismissedRelease,
  writeDismissedRelease,
} from '@/lib/release-check'
import { cn } from '@/lib/utils'

/** Top-bar brand: logo, name and version, the way New API heads its console. */
export function HeaderBrand({ version }: { version?: string }) {
  const v = version?.replace(/^v/i, '')
  return (
    <div className='flex min-w-0 items-center gap-2'>
      <Link
        to='/overview'
        aria-label='Kin Gateway 概览'
        className='flex min-w-0 items-center gap-2 rounded-lg px-1 py-0.5 outline-hidden focus-visible:ring-2 focus-visible:ring-ring'
      >
        <Logo aria-hidden className='size-7 shrink-0' />
        <span className='truncate text-[15px] font-semibold tracking-tight'>
          Kin Gateway
        </span>
      </Link>
      {v ? <VersionTag version={v} /> : null}
      <UpdateNotice version={v} />
    </div>
  )
}

const TAG_CLASS =
  'hidden h-5 shrink-0 items-center rounded-full border px-2 font-mono text-[11px] font-medium text-muted-foreground tabular-nums sm:inline-flex'

function VersionTag({ version }: { version: string }) {
  if (!REPO_URL) return <span className={TAG_CLASS}>v{version}</span>
  return (
    <a
      href={`${REPO_URL}/releases/tag/v${version}`}
      target='_blank'
      rel='noreferrer'
      title={`v${version} 发布说明`}
      className={cn(TAG_CLASS, 'hover:border-primary/40 hover:text-primary')}
    >
      v{version}
    </a>
  )
}

function UpdateNotice({ version }: { version?: string }) {
  const [dismissed, setDismissed] = useState(readDismissedRelease)
  const { data: latest } = useQuery({
    queryKey: ['github-latest-release'],
    queryFn: () => fetchLatestRelease(RELEASES_API_URL),
    enabled: Boolean(version && RELEASES_API_URL),
    staleTime: RELEASE_CHECK_INTERVAL_MS,
    refetchInterval: RELEASE_CHECK_INTERVAL_MS,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: false,
    retry: false,
  })
  if (!latest || !hasNewerRelease(version, latest, dismissed)) return null
  return (
    <div
      role='status'
      className='hidden h-6 items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/10 ps-2 pe-0.5 text-xs text-amber-700 md:inline-flex dark:text-amber-300'
    >
      <a
        href={latest.url}
        target='_blank'
        rel='noreferrer'
        className='inline-flex items-center gap-1 hover:underline'
      >
        <Sparkles aria-hidden className='size-3.5' />
        有更新 v{latest.version}
      </a>
      <button
        type='button'
        aria-label='关闭更新提示'
        className='grid size-5 place-items-center rounded-full opacity-70 hover:bg-amber-500/15 hover:opacity-100'
        onClick={() => {
          writeDismissedRelease(latest.version)
          setDismissed(latest.version)
        }}
      >
        <X aria-hidden className='size-3' />
      </button>
    </div>
  )
}
