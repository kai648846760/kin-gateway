import { useMemo } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { Vm } from '@/types/panel-vm'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import {
  catalogForVm,
  isAgentCliVm,
  isCodexVm,
  platformLabel,
} from '@/lib/vm-kind'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { meQueryOptions } from '@/features/auth/queries'
import { modelPolicyQueryOptions } from '@/features/models/queries'
import { dashboardQueryOptions } from '@/features/overview/queries'
import { vmQueryOptions } from '@/features/vm/queries'
import {
  buildModelResolver,
  listCoversModels,
  matchesAllowedModel,
  toggleAllowedModel,
} from './allowed-models'

type CatalogItem = { id: string; label: string; family?: string }

type PolicyPayload = {
  policy?: {
    aliases?: Record<string, string>
    models?: Record<
      string,
      {
        enabled?: boolean
        display_name?: string
        family?: string
        sort?: number
        aliases?: string[]
      }
    >
  }
  models?: { id: string; label?: string; display_name?: string }[]
  image_tools?: { id: string; display_name: string; enabled: boolean }[]
}

function catalogFrom(data: PolicyPayload | undefined): CatalogItem[] {
  const pol = data?.policy?.models
  if (pol && Object.keys(pol).length) {
    return Object.entries(pol)
      .filter(([, cfg]) => cfg && cfg.enabled !== false)
      .map(([id, cfg]) => ({
        id,
        label: cfg.display_name || id,
        family: cfg.family || '',
        sort: Number(cfg.sort) || 100,
      }))
      .sort((a, b) => a.sort - b.sort || a.id.localeCompare(b.id))
      .map(({ id, label, family }) => ({ id, label, family }))
  }
  return (data?.models || []).map((m) => ({
    id: m.id,
    label: m.label || m.display_name || m.id,
    family: '',
  }))
}

function allowedListOf(vm: Vm): string[] | null {
  const a = vm.allowed_models
  return Array.isArray(a) && a.length ? a : null
}

function isChecked(vm: Vm, id: string, resolve: (id: string) => string) {
  const allowed = allowedListOf(vm)
  if (!allowed) return true
  return allowed.some((a) => matchesAllowedModel(id, a, resolve))
}

export function AllowedModelsCard({ vm }: { vm: Vm }) {
  const qc = useQueryClient()
  const me = useQuery(meQueryOptions())
  const canEdit = me.data?.role === 'admin'
  const inherit = !allowedListOf(vm)
  // Codex / Antigravity 槽：列表就是这个账号自己的 CLI 能用的模型
  const agentCli = isAgentCliVm(vm)
  const gpt = isCodexVm(vm) && !agentCli

  // model-policy 只有管理员能读；其他角色只看本槽已存的白名单。
  const policy = useQuery({
    ...modelPolicyQueryOptions(gpt ? 'openai' : 'anthropic'),
    enabled: canEdit && !agentCli,
  })
  // 白名单里的模型按目录别名归一后比较：只有同一个模型的别名/日期快照算命中，
  // 兄弟型号（sonnet-5 与 sonnet-5-5、fable-5 与 fable-5-1/-5-2）各算各的。
  const resolveModel = useMemo(
    () => buildModelResolver(policy.data?.policy),
    [policy.data?.policy]
  )
  // 本账号自己的 Claude Code 目录：账号用不了的模型（如 Team 标准席位上需要
  // usage credits 的 Fable）不出现在白名单里。读不到时退回全局矩阵。
  const accountModels = useQuery({
    queryKey: ['panel', 'vm', vm.id, 'account-models'],
    queryFn: () =>
      api<{ models: string[] | null; source: string }>(
        `/api/panel/vms/${encodeURIComponent(vm.id)}/account-models`
      ),
    enabled: canEdit && !gpt && !agentCli,
    staleTime: 5 * 60_000,
  })
  const supported =
    accountModels.data?.models ??
    (Array.isArray(vm.account_models) ? vm.account_models : null)
  const items = agentCli
    ? (vm.agent_models || []).map((m) => ({
        id: m.id,
        label: m.name || m.id,
        family: vm.agent || '',
      }))
    : [
        ...catalogForVm(catalogFrom(policy.data), vm).filter(
          (m) =>
            gpt ||
            !supported?.length ||
            m.id === 'auto' ||
            supported.some((id) => matchesAllowedModel(m.id, id, resolveModel))
        ),
        ...(gpt
          ? (policy.data?.image_tools || [])
              .filter((model) => model.enabled)
              .map((model) => ({
                id: model.id,
                label: model.display_name,
                family: 'gpt-image',
              }))
          : []),
      ]
  const save = useMutation({
    mutationFn: (next: string[] | null) =>
      api(`/api/panel/vms/${encodeURIComponent(vm.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ allowed_models: next }),
      }),
    onSuccess: (_r, next) => {
      toast.success(next?.length ? '已限制模型' : '已恢复全部模型')
      qc.invalidateQueries({ queryKey: vmQueryOptions(vm.id).queryKey })
      qc.invalidateQueries({ queryKey: dashboardQueryOptions().queryKey })
    },
    onError: (e: Error) => toast.error(e.message || '保存模型白名单失败'),
  })

  const toggle = (id: string, checked: boolean) => {
    const current = allowedListOf(vm)
    let next: string[]
    if (!current) {
      next = items
        .map((m) => m.id)
        .filter((mid) => {
          if (mid === id) return checked
          return true
        })
    } else {
      next = toggleAllowedModel(current, id, checked, resolveModel)
    }
    // selecting everything is the same as inheriting — store null, not a full list
    const expected = items.map((m) => m.id)
    save.mutate(listCoversModels(next, expected, resolveModel) ? null : next)
  }

  return (
    <Card>
      <CardHeader className='pb-2'>
        <CardTitle className='text-sm'>模型白名单</CardTitle>
      </CardHeader>
      <CardContent className='space-y-3'>
        <p className='text-xs text-muted-foreground'>
          {inherit
            ? agentCli
              ? `未限制：可用这个 ${platformLabel(vm)} 账号的全部模型`
              : gpt
                ? '未限制，继承 GPT 模型矩阵'
                : supported?.length
                  ? '未限制：可用本账号支持的全部模型'
                  : '未限制，继承全局模型矩阵'
            : '仅下列模型可打入此凭证'}
          {agentCli
            ? ` · 列出的是槽内 ${platformLabel(vm)} CLI 给这个账号的模型`
            : !gpt && supported?.length
              ? ' · 只列出本账号 Claude Code 目录里能用的模型'
              : ''}
        </p>
        {!canEdit ? (
          inherit ? null : (
            <p className='font-mono text-xs break-all'>
              {allowedListOf(vm)?.join(' · ')}
            </p>
          )
        ) : policy.isLoading || accountModels.isLoading ? (
          <p className='text-xs text-muted-foreground'>矩阵加载中…</p>
        ) : items.length ? (
          <div className='flex flex-wrap gap-x-4 gap-y-2'>
            {items.map((m) => {
              const id = `slot-model-${m.id}`
              return (
                <div key={m.id} className='flex items-center gap-2'>
                  <Checkbox
                    id={id}
                    checked={isChecked(vm, m.id, resolveModel)}
                    disabled={!canEdit || save.isPending}
                    onCheckedChange={(v) => toggle(m.id, v === true)}
                  />
                  <Label
                    htmlFor={id}
                    className='text-xs font-normal data-[disabled]:opacity-60'
                  >
                    {m.label}
                  </Label>
                </div>
              )
            })}
          </div>
        ) : (
          <p className='text-xs text-muted-foreground'>
            {agentCli
              ? vm.has_token
                ? '还没有读到这个账号的模型列表（Codex 在第一次请求后读取）。'
                : '登录后列出这个账号能用的模型。'
              : '模型矩阵未加载。先到「模型」页同步一次矩阵。'}
          </p>
        )}
        {canEdit ? (
          <Button
            size='sm'
            variant='ghost'
            disabled={inherit || save.isPending}
            onClick={() => save.mutate(null)}
          >
            {save.isPending ? '保存中…' : '全选（继承）'}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  )
}
