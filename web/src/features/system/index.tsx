import { VIEW_TITLES } from '@/config/nav'
import { PageHeader } from '@/components/page-header'
import { LiveContextCard } from './live-context'
import { PromptSourcesCard } from './prompt-sources'

/**
 * The native driver hands the system prompt to the official Claude Code CLI, so there is no
 * gateway template left to edit or preview. This page explains what a request carries and
 * measures it live with the slot CLI's own /context.
 */
export function SystemPromptPage() {
  return (
    <PageHeader
      title={VIEW_TITLES.system}
      description='槽内官方 Claude Code 自己生成 system 提示词，网关只追加客户端 system。'
    >
      <div className='grid items-start gap-4 xl:grid-cols-[minmax(0,5fr)_minmax(0,7fr)]'>
        <PromptSourcesCard />
        <LiveContextCard />
      </div>
    </PageHeader>
  )
}
