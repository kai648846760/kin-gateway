import { useAuthStore } from '@/stores/auth-store'
import { useLayout } from '@/context/layout-provider'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarRail,
} from '@/components/ui/sidebar'
import { navGroupsFor, sidebarData } from './data/sidebar-data'
import { NavGroup } from './nav-group'
import { NavUser } from './nav-user'

export function AppSidebar() {
  const { collapsible, variant } = useLayout()
  const me = useAuthStore((s) => s.me)
  const userName = useAuthStore((s) => s.user) || me?.user || 'admin'
  const groups = navGroupsFor(me?.views)
  return (
    <Sidebar
      collapsible={collapsible}
      variant={variant}
      // Sits under the full-width top bar instead of from the window top.
      className='top-(--header-height) h-[calc(100svh-var(--header-height))]'
    >
      <SidebarContent className='gap-0 py-2'>
        {groups.map((group) => (
          <NavGroup key={group.title} {...group} />
        ))}
      </SidebarContent>
      <SidebarFooter className='border-t border-sidebar-border'>
        <NavUser
          user={{
            name: userName,
            email: me?.role || sidebarData.user.email,
            avatar: '',
          }}
          views={me?.views}
        />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}
