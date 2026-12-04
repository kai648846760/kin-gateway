/**
 * 查询页打开 Key 之后的外壳：和控制台同一套布局——顶栏通栏，左边侧边栏（总览 / 日志），
 * 右边是页面。侧边栏底部是当前 Key 和「换一个 Key」。
 */
import type { ReactNode } from 'react'
import { KeyRound, LayoutDashboard, LogOut, ScrollText } from 'lucide-react'
import { Logo } from '@/assets/logo'
import { getCookie } from '@/lib/cookies'
import { cn } from '@/lib/utils'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from '@/components/ui/sidebar'
import { ThemeSwitch } from '@/components/theme-switch'
import type { KeyLogsKey } from './api'
import { KEY_STATUS_VIEW } from './key-status'
import type { KeyLogsTab } from './search'

const NAV: { tab: KeyLogsTab; title: string; icon: typeof LayoutDashboard }[] =
  [
    { tab: 'overview', title: '总览', icon: LayoutDashboard },
    { tab: 'logs', title: '日志', icon: ScrollText },
  ]

export function KeyLogsShell({
  title,
  info,
  tab,
  onTabChange,
  onExit,
  children,
}: {
  title: string
  info: KeyLogsKey
  tab: KeyLogsTab
  onTabChange: (tab: KeyLogsTab) => void
  onExit: () => void
  children: ReactNode
}) {
  // 和控制台共用侧边栏展开状态（同一个 cookie）
  const defaultOpen = getCookie('sidebar_state') !== 'false'
  return (
    <SidebarProvider defaultOpen={defaultOpen} className='flex-col'>
      <header className='sticky top-0 z-40 h-(--header-height) w-full shrink-0 border-b bg-background'>
        <div className='flex h-full items-center gap-2 px-3'>
          <SidebarTrigger
            variant='ghost'
            className='size-8 text-muted-foreground'
          />
          <div className='flex min-w-0 items-center gap-2 px-1'>
            <Logo aria-hidden className='size-7 shrink-0' />
            <span className='truncate text-[15px] font-semibold tracking-tight'>
              Kin Gateway
            </span>
            <span className='hidden truncate text-sm text-muted-foreground sm:inline'>
              · {title}
            </span>
          </div>
          <div className='ms-auto flex items-center gap-1.5'>
            <ThemeSwitch />
          </div>
        </div>
      </header>
      <div className='flex min-h-0 w-full flex-1'>
        <Sidebar
          collapsible='icon'
          variant='sidebar'
          className='top-(--header-height) h-[calc(100svh-var(--header-height))]'
        >
          <SidebarContent className='gap-0 py-2'>
            <SidebarGroup className='px-2 py-1.5'>
              <SidebarGroupLabel className='h-7 px-2 text-[11px] font-medium tracking-wider text-muted-foreground/75 uppercase'>
                用量查询
              </SidebarGroupLabel>
              <SidebarMenu className='gap-0.5' aria-label='查询内容'>
                {NAV.map((item) => (
                  <NavButton
                    key={item.tab}
                    title={item.title}
                    icon={item.icon}
                    active={tab === item.tab}
                    onClick={() => onTabChange(item.tab)}
                  />
                ))}
              </SidebarMenu>
            </SidebarGroup>
          </SidebarContent>
          <SidebarFooter className='border-t border-sidebar-border'>
            <SidebarMenu>
              <SidebarMenuItem>
                <KeyCard info={info} />
              </SidebarMenuItem>
              <NavButton title='换一个 Key' icon={LogOut} onClick={onExit} />
            </SidebarMenu>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>
        <SidebarInset className='@container/content min-h-[calc(100svh-var(--header-height))] min-w-0'>
          {children}
        </SidebarInset>
      </div>
    </SidebarProvider>
  )
}

function NavButton({
  title,
  icon: Icon,
  active = false,
  onClick,
}: {
  title: string
  icon: typeof LayoutDashboard
  active?: boolean
  onClick: () => void
}) {
  const { setOpenMobile } = useSidebar()
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        aria-current={active ? 'page' : undefined}
        tooltip={title}
        className='cursor-pointer'
        onClick={() => {
          setOpenMobile(false)
          onClick()
        }}
      >
        <Icon />
        <span>{title}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}

/** 侧边栏底部的当前 Key：名字、打码的 Key、状态点。收起时只剩图标。 */
function KeyCard({ info }: { info: KeyLogsKey }) {
  const status = KEY_STATUS_VIEW[info.status] ?? KEY_STATUS_VIEW.active
  return (
    <div
      className='flex h-12 items-center gap-2 rounded-md px-2 text-sm group-data-[collapsible=icon]:size-8! group-data-[collapsible=icon]:p-0!'
      title={`${info.name || '未命名 Key'} · ${info.masked} · ${status.label}`}
    >
      <span className='relative flex size-8 shrink-0 items-center justify-center rounded-lg bg-sidebar-accent text-sidebar-accent-foreground'>
        <KeyRound aria-hidden className='size-4' />
        <span
          aria-hidden
          className={cn(
            'absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-sidebar',
            status.dot
          )}
        />
      </span>
      <div className='grid min-w-0 flex-1 leading-tight group-data-[collapsible=icon]:hidden'>
        <span className='truncate font-semibold'>
          {info.name || '未命名 Key'}
        </span>
        <span className='truncate font-mono text-xs text-muted-foreground'>
          {info.masked}
        </span>
      </div>
    </div>
  )
}
