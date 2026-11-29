import type { Vm } from '@/types/panel-vm'
import { fmtExpiresAt } from '@/lib/format'
import { formatSlotEmail, slotRawEmail, vmKindOf } from '@/lib/vm-kind'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { PlatformChip } from '@/components/platform-chip'
import { Field } from '@/features/vm/detail-section-primitives'
import { OpenaiPlanBadge } from '@/features/vm/openai-plan-badge'
import { VmPackageButton } from '@/features/vm/vm-package-dialog'

/** How the agent CLI signed in, in words. */
export function agentLoginMethodLabel(vm: Vm): string {
  const method = String(vm.agent_login_method || '').trim()
  if (vmKindOf(vm) === 'agy') {
    if (!vm.has_token) return '—'
    if (method === 'oauth-personal' || method === 'consumer')
      return 'Google 个人账号'
    if (/enterprise|workspace/i.test(method)) return 'Google 企业账号'
    if (/cloud|project|vertex/i.test(method)) return 'Google Cloud 项目'
    return method || 'Google 账号'
  }
  if (!vm.has_token) return '—'
  return method === 'codex-cli'
    ? 'ChatGPT 账号（Codex CLI 登录）'
    : 'ChatGPT 账号（面板导入）'
}

/**
 * Codex / Antigravity 槽：登录信息属于槽内 CLI（它自己续期），这里只读展示——
 * 账号、套餐、登录方式、令牌到期和这个账号能用的模型。
 */
export function AgentAccountCard({ vm }: { vm: Vm }) {
  const kind = vmKindOf(vm)
  const models = vm.agent_models || []
  const email = slotRawEmail(vm)
  return (
    <Card>
      <CardHeader className='pb-2'>
        <CardTitle className='flex items-center gap-2 text-sm'>
          账号 <PlatformChip vm={vm} />
        </CardTitle>
      </CardHeader>
      <CardContent className='divide-y pt-0'>
        <Field label='状态' compact>
          {vm.has_token ? (
            <span className='text-primary'>已登录</span>
          ) : (
            <span className='text-muted-foreground'>
              未登录（在左侧打开登录终端）
            </span>
          )}
        </Field>
        <Field label='账号' compact>
          <span className='text-sm break-all' title={email || undefined}>
            {email ? formatSlotEmail(email) : '—'}
          </span>
        </Field>
        {kind === 'codex' ? (
          <>
            <Field label='套餐' compact>
              {vm.has_token ? <OpenaiPlanBadge vm={vm} /> : '—'}
            </Field>
            <Field label='订阅到期' compact>
              {fmtExpiresAt(vm.chatgpt_subscription_active_until)}
            </Field>
          </>
        ) : null}
        <Field label='登录方式' compact>
          {agentLoginMethodLabel(vm)}
        </Field>
        <Field label='令牌到期' compact>
          <span>
            {fmtExpiresAt(vm.expires_at)}
            {vm.has_token ? (
              <span className='ms-1 text-xs text-muted-foreground'>
                · CLI 自动续期
              </span>
            ) : null}
          </span>
        </Field>
        <Field label='可用模型' compact>
          {models.length ? (
            <div className='flex flex-wrap gap-1'>
              {models.map((m) => (
                <span
                  key={m.id}
                  title={m.name || m.id}
                  className='rounded border px-1.5 py-0.5 font-mono text-[11px]'
                >
                  {m.id}
                </span>
              ))}
            </div>
          ) : (
            <span className='text-xs text-muted-foreground'>
              {vm.has_token
                ? kind === 'codex'
                  ? '第一次请求后从 Codex 读取'
                  : '登录后读取'
                : '—'}
            </span>
          )}
        </Field>
        <div className='flex flex-wrap items-center gap-2 pt-2'>
          <VmPackageButton vmId={vm.id} />
        </div>
      </CardContent>
    </Card>
  )
}

export { AgentUsageCard } from '@/features/vm/agent-usage-card'
