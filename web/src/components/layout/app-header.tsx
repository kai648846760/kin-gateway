import type { ReactNode } from 'react'
import { useAuthStore } from '@/stores/auth-store'
import { SidebarTrigger } from '@/components/ui/sidebar'
import { ConfigDrawer } from '@/components/config-drawer'
import { ProfileDropdown } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { ThemeSwitch } from '@/components/theme-switch'
import { HeaderBrand } from './app-title'

type AppHeaderProps = {
  actions?: ReactNode
}

/** Full-width console top bar above the sidebar and the page. */
export function AppHeader({ actions }: AppHeaderProps) {
  const version = useAuthStore((s) => s.me?.version)
  return (
    <header className='sticky top-0 z-40 h-(--header-height) w-full shrink-0 border-b bg-background'>
      <div className='flex h-full items-center gap-2 px-3'>
        <SidebarTrigger
          variant='ghost'
          className='size-8 text-muted-foreground'
        />
        <HeaderBrand version={version} />
        <div className='ms-auto flex min-w-0 items-center justify-end gap-1.5'>
          <Search
            placeholder='搜索页面…'
            className='hidden h-8 md:inline-flex md:w-44 lg:w-56'
          />
          {actions ? (
            <div className='hidden items-center gap-1.5 lg:flex'>{actions}</div>
          ) : null}
          <ConfigDrawer />
          <ThemeSwitch />
          <ProfileDropdown />
        </div>
      </div>
    </header>
  )
}
