import { useEffect, useId, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type {
  KeyPenaltyCode,
  KeyPenaltyConfig,
  KeyPenaltyRecord,
  KeyPenaltyRule,
  KeyPenaltySnapshot,
} from '@/types/panel-key-penalty'
import type {
  UsageLogRow,
  UsageLogsBatchResult,
} from '@/types/panel-usage-logs'
import { Check, ChevronsUpDown, Plus, Trash2, X } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { fmtAgo, fmtExpiresAt } from '@/lib/format'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { Switch } from '@/components/ui/switch'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { StatusMark } from '@/components/status-mark'
import { Group, Panel, Segmented } from './blocks'
import {
  PENALTY_WINDOWS,
  STEP_DURATIONS,
  codeLabel,
  newPenaltyRule,
  penaltyRuleProblems,
  ruleSummary,
} from './key-penalty-model'
import { keyPenaltiesQueryOptions } from './queries'
import { PresetNumber, RemoveButton } from './risk-policy-form'

/** 风险审计「惩罚」页：规则编辑 + 有记录的 Key（解封）。只有管理员能进风险审计。 */
export function KeyPenaltyPage({
  onOpenSource,
  onDirtyChange,
}: {
  onOpenSource: (row: UsageLogRow) => void
  onDirtyChange: (dirty: boolean) => void
}) {
  const q = useQuery(keyPenaltiesQueryOptions())
  if (q.error)
    return (
      <p className='p-4 text-sm text-destructive' role='alert'>
        {q.error.message}
      </p>
    )
  if (!q.data)
    return (
      <div
        className='h-40 animate-pulse rounded-xl bg-muted/40 motion-reduce:animate-none'
        aria-busy='true'
      />
    )
  return (
    <>
      <PenaltyRules
        key={JSON.stringify(q.data.config)}
        value={q.data.config}
        codes={q.data.codes}
        onDirtyChange={onDirtyChange}
      />
      <PenaltyKeys data={q.data} onOpenSource={onOpenSource} />
    </>
  )
}

function PenaltyRules({
  value,
  codes,
  onDirtyChange,
}: {
  value: KeyPenaltyConfig
  codes: KeyPenaltyCode[]
  onDirtyChange: (dirty: boolean) => void
}) {
  const qc = useQueryClient()
  const [draft, setDraft] = useState(value)
  const dirty = JSON.stringify(draft) !== JSON.stringify(value)
  useEffect(() => onDirtyChange(dirty), [dirty, onDirtyChange])
  const problems = draft.rules.flatMap((rule, index) =>
    penaltyRuleProblems(rule).map((text) => `第 ${index + 1} 条规则：${text}`)
  )
  const enabled = value.rules.filter((rule) => rule.enabled).length

  const save = useMutation({
    mutationFn: (config: KeyPenaltyConfig) =>
      api<KeyPenaltySnapshot>('/api/panel/key-penalties', {
        method: 'PUT',
        body: JSON.stringify(config),
      }),
    onSuccess: (data) => {
      toast.success('已保存惩罚规则，立即生效')
      onDirtyChange(false)
      qc.setQueryData(keyPenaltiesQueryOptions().queryKey, data)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const change = (index: number, next: KeyPenaltyRule) =>
    setDraft((current) => ({
      rules: current.rules.map((rule, at) => (at === index ? next : rule)),
    }))

  return (
    <Panel
      title='惩罚规则'
      hint='同一个 Key 在统计时间窗内累计命中所选错误码达到次数，就封禁这个 Key：之后它的请求直接返回 403 api_key_banned，不选号、不发往上游。再犯按阶梯封得更久。'
      action={
        <StatusMark
          tone={
            enabled
              ? { key: 'on', text: `${enabled} 条启用`, cls: 'ok' }
              : { key: 'off', text: '未启用', cls: 'off' }
          }
        />
      }
    >
      <div className='space-y-4 p-4'>
        {draft.rules.length ? (
          draft.rules.map((rule, index) => (
            <RuleEditor
              key={rule.id}
              index={index}
              rule={rule}
              codes={codes}
              onChange={(next) => change(index, next)}
              onRemove={() =>
                setDraft((current) => ({
                  rules: current.rules.filter((_, at) => at !== index),
                }))
              }
            />
          ))
        ) : (
          <p className='rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground'>
            还没有规则。添加一条，例如「非官方客户端」累计 3 次就封禁。
          </p>
        )}
        {problems.length > 0 && (
          <ul className='space-y-1 text-xs text-destructive' role='alert'>
            {problems.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        )}
        <div className='flex flex-wrap items-center justify-between gap-2'>
          <Button
            type='button'
            variant='outline'
            size='sm'
            className='cursor-pointer'
            disabled={draft.rules.length >= 20}
            onClick={() =>
              setDraft((current) => ({
                rules: [...current.rules, newPenaltyRule(current.rules)],
              }))
            }
          >
            <Plus /> 添加规则
          </Button>
          <div className='flex gap-2'>
            <Button
              type='button'
              variant='ghost'
              size='sm'
              className='cursor-pointer'
              disabled={!dirty || save.isPending}
              onClick={() => setDraft(value)}
            >
              放弃修改
            </Button>
            <Button
              type='button'
              size='sm'
              className='cursor-pointer'
              disabled={!dirty || problems.length > 0 || save.isPending}
              onClick={() => save.mutate(draft)}
            >
              {save.isPending ? '保存中…' : '保存规则'}
            </Button>
          </div>
        </div>
      </div>
    </Panel>
  )
}

function RuleEditor({
  index,
  rule,
  codes,
  onChange,
  onRemove,
}: {
  index: number
  rule: KeyPenaltyRule
  codes: KeyPenaltyCode[]
  onChange: (rule: KeyPenaltyRule) => void
  onRemove: () => void
}) {
  const nameId = useId()
  const thresholdId = useId()
  const set = <K extends keyof KeyPenaltyRule>(
    key: K,
    next: KeyPenaltyRule[K]
  ) => onChange({ ...rule, [key]: next })
  const steps = rule.ban_steps
  const permanentLast = steps[steps.length - 1] === 0
  return (
    <section
      aria-label={`第 ${index + 1} 条规则`}
      className='space-y-4 rounded-xl border p-4'
    >
      <div className='flex flex-wrap items-center justify-between gap-3'>
        <div className='flex min-w-0 items-center gap-3'>
          <Switch
            checked={rule.enabled}
            aria-label={`启用第 ${index + 1} 条规则`}
            onCheckedChange={(enabled) => set('enabled', enabled)}
          />
          <p className='min-w-0 text-sm'>
            <span className='font-medium'>第 {index + 1} 条</span>
            <span className='ms-2 text-xs text-muted-foreground'>
              {ruleSummary(rule, codes)}
            </span>
          </p>
        </div>
        <Button
          type='button'
          variant='ghost'
          size='sm'
          className='cursor-pointer text-muted-foreground hover:text-destructive'
          onClick={onRemove}
        >
          <Trash2 aria-hidden='true' /> 删除
        </Button>
      </div>

      <div className='grid items-start gap-4 md:grid-cols-2'>
        <div className='min-w-0 space-y-2'>
          <Label htmlFor={nameId}>名称（选填）</Label>
          <Input
            id={nameId}
            value={rule.name}
            maxLength={40}
            placeholder={
              codeLabel(rule.codes[0] ?? '', codes) || '例如：非官方客户端'
            }
            onChange={(event) => set('name', event.target.value)}
          />
        </div>
        <CodePicker
          codes={codes}
          selected={rule.codes}
          onChange={(next) => set('codes', next)}
        />
        <div className='min-w-0 space-y-2'>
          <Label htmlFor={thresholdId}>累计次数</Label>
          <Input
            id={thresholdId}
            type='number'
            min={1}
            max={1000}
            step={1}
            value={Number.isFinite(rule.threshold) ? rule.threshold : ''}
            onChange={(event) => set('threshold', event.target.valueAsNumber)}
          />
        </div>
        <PresetNumber
          label='统计时间窗'
          value={rule.window_minutes}
          options={PENALTY_WINDOWS}
          min={0}
          max={525600}
          step={1}
          onChange={(next) => set('window_minutes', next)}
        />
      </div>

      <Group
        title='封禁阶梯（分级加重）'
        hint='这个 Key 第 1 次被封用第 1 级，第 2 次用第 2 级……超过阶梯后一直用最后一级。时长以分钟计，自定义填分钟数。'
      >
        <div className='grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3'>
          {steps.map((minutes, at) => {
            const last = at === steps.length - 1
            return (
              <div key={at} className='flex min-w-0 items-end gap-1'>
                <PresetNumber
                  label={`第 ${at + 1} 次封禁`}
                  value={minutes}
                  options={
                    last ? [...STEP_DURATIONS, [0, '永久']] : STEP_DURATIONS
                  }
                  min={last ? 0 : 1}
                  max={525600}
                  step={1}
                  onChange={(next) =>
                    set(
                      'ban_steps',
                      steps.map((previous, position) =>
                        position === at ? next : previous
                      )
                    )
                  }
                />
                {steps.length > 1 && (
                  <RemoveButton
                    label={`删除第 ${at + 1} 级封禁`}
                    onClick={() =>
                      set(
                        'ban_steps',
                        steps.filter((_, position) => position !== at)
                      )
                    }
                  />
                )}
              </div>
            )
          })}
        </div>
        <Button
          type='button'
          size='sm'
          variant='outline'
          className='cursor-pointer'
          disabled={steps.length >= 10}
          onClick={() => {
            const timed = steps.filter((v) => v > 0)
            const longest = timed[timed.length - 1] ?? 0
            const next =
              STEP_DURATIONS.find(([m]) => m > longest)?.[0] ??
              Math.min(525600, Math.max(1, longest * 2))
            // 永久留在最后：新的一级插在它前面
            set(
              'ban_steps',
              permanentLast
                ? [...steps.slice(0, -1), next, 0]
                : [...steps, next]
            )
          }}
        >
          <Plus /> 添加一级
        </Button>
      </Group>
    </section>
  )
}

function CodePicker({
  codes,
  selected,
  onChange,
}: {
  codes: KeyPenaltyCode[]
  selected: string[]
  onChange: (next: string[]) => void
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const custom = search.trim().toLowerCase()
  const canAddCustom =
    /^[a-z0-9][a-z0-9_.:-]{1,63}$/.test(custom) &&
    custom !== 'api_key_banned' &&
    !codes.some((item) => item.code === custom) &&
    !selected.includes(custom)
  const toggle = (code: string) =>
    onChange(
      selected.includes(code)
        ? selected.filter((item) => item !== code)
        : [...selected, code]
    )
  return (
    <div className='min-w-0 space-y-2'>
      <Label htmlFor={id}>命中这些错误码就计一次</Label>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type='button'
            variant='outline'
            className='w-full min-w-0 cursor-pointer justify-between px-3 font-normal'
          >
            <span className='truncate'>
              {selected.length
                ? `已选 ${selected.length} 个：${selected.map((code) => codeLabel(code, codes)).join('、')}`
                : '选择错误码'}
            </span>
            <ChevronsUpDown className='opacity-50' aria-hidden='true' />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align='start'
          className='w-(--radix-popover-trigger-width) max-w-[calc(100vw-2rem)] min-w-72 p-0'
        >
          <Command>
            <CommandInput
              aria-label='搜索错误码'
              placeholder='搜索，或输入其他错误码…'
              value={search}
              onValueChange={setSearch}
            />
            <CommandList>
              <CommandEmpty>没有匹配的常用错误码</CommandEmpty>
              {canAddCustom && (
                <CommandItem
                  value={`custom:${custom}`}
                  className='cursor-pointer'
                  onSelect={() => {
                    onChange([...selected, custom])
                    setSearch('')
                  }}
                >
                  <Plus aria-hidden='true' /> 添加其他错误码{' '}
                  <code>{custom}</code>
                </CommandItem>
              )}
              {codes.map((item) => {
                const on = selected.includes(item.code)
                return (
                  <CommandItem
                    key={item.code}
                    value={item.code}
                    keywords={[item.label, item.hint]}
                    className='cursor-pointer items-start'
                    onSelect={() => toggle(item.code)}
                  >
                    <Check
                      aria-hidden='true'
                      className={on ? 'mt-0.5 opacity-100' : 'mt-0.5 opacity-0'}
                    />
                    <div className='min-w-0 flex-1'>
                      <span className='block'>
                        {item.label}{' '}
                        <code className='text-xs text-muted-foreground'>
                          {item.code}
                        </code>
                      </span>
                      <span className='block text-xs text-muted-foreground'>
                        {item.hint}
                      </span>
                    </div>
                  </CommandItem>
                )
              })}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {selected.length > 0 && (
        <ul className='flex flex-wrap gap-1.5' aria-label='已选错误码'>
          {selected.map((code) => (
            <li key={code}>
              <Badge variant='secondary' className='gap-1 pe-1 font-normal'>
                {codeLabel(code, codes)}
                {codeLabel(code, codes) !== code && (
                  <code className='text-[10px] text-muted-foreground'>
                    {code}
                  </code>
                )}
                <button
                  type='button'
                  className='cursor-pointer rounded-sm p-0.5 hover:bg-muted'
                  aria-label={`移除 ${code}`}
                  onClick={() => toggle(code)}
                >
                  <X className='size-3' aria-hidden='true' />
                </button>
              </Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

const STATE_VIEW = {
  banned: { key: 'banned', text: '封禁中', cls: 'bad' },
  watching: { key: 'watching', text: '计数中', cls: 'caution' },
  expired: { key: 'expired', text: '已到期', cls: 'none' },
} as const

function PenaltyKeys({
  data,
  onOpenSource,
}: {
  data: KeyPenaltySnapshot
  onOpenSource: (row: UsageLogRow) => void
}) {
  const qc = useQueryClient()
  const [filter, setFilter] = useState<'banned' | 'all'>(
    data.banned_count ? 'banned' : 'all'
  )
  const [pending, setPending] = useState<KeyPenaltyRecord | null>(null)
  const [resetOffenses, setResetOffenses] = useState(false)
  const rules = new Map(data.config.rules.map((rule) => [rule.id, rule]))
  const rows =
    filter === 'banned'
      ? data.keys.filter((row) => row.state === 'banned')
      : data.keys

  const source = useMutation({
    mutationFn: async (requestId: string) => {
      const params = new URLSearchParams({
        request_id: requestId,
        include_muted: '1',
        limit: '1',
      })
      const result = await api<UsageLogsBatchResult>(
        `/api/panel/usage-logs?${params}`
      )
      if (!result.logs[0]) throw new Error('这条请求的日志已过保留期或未保存。')
      return result.logs[0]
    },
    onSuccess: onOpenSource,
    onError: (error: Error) => toast.error(error.message),
  })

  const unban = useMutation({
    mutationFn: ({ keyId, reset }: { keyId: string; reset: boolean }) =>
      api<KeyPenaltySnapshot>(
        `/api/panel/key-penalties/${encodeURIComponent(keyId)}`,
        { method: 'DELETE', body: JSON.stringify({ reset_offenses: reset }) }
      ),
    onSuccess: (snapshot, { reset }) => {
      toast.success(reset ? '已解封并清零记录' : '已解封')
      setPending(null)
      qc.setQueryData(keyPenaltiesQueryOptions().queryKey, snapshot)
    },
    onError: (error: Error) => toast.error(error.message),
  })

  const ask = (row: KeyPenaltyRecord) => {
    setResetOffenses(row.state !== 'banned')
    setPending(row)
  }

  return (
    <Panel
      title='Key 记录'
      hint='封禁中的在前。解封后这个 Key 立即可用；违规次数默认保留，下次再犯接着往上一级封。'
      action={
        <div className='w-44'>
          <Segmented
            value={filter}
            options={[
              { value: 'banned', label: `封禁中 ${data.banned_count}` },
              { value: 'all', label: `全部 ${data.keys.length}` },
            ]}
            onChange={setFilter}
          />
        </div>
      }
    >
      {rows.length ? (
        <ul className='divide-y'>
          {rows.map((row) => (
            <li
              key={row.key_id}
              className='flex flex-wrap items-start justify-between gap-3 px-4 py-3'
            >
              <div className='min-w-0 flex-1 space-y-1'>
                <div className='flex flex-wrap items-center gap-2'>
                  <StatusMark tone={STATE_VIEW[row.state]} />
                  <span className='text-sm font-medium break-all'>
                    {row.key_deleted
                      ? 'Key 已删除'
                      : row.key_name || '未命名 Key'}
                  </span>
                  {row.key_masked && (
                    <code className='text-xs text-muted-foreground'>
                      {row.key_masked}
                    </code>
                  )}
                  {row.user_name && (
                    <span className='text-xs text-muted-foreground'>
                      · 用户 {row.user_name}
                    </span>
                  )}
                </div>
                {row.state !== 'watching' && (
                  <p className='text-xs text-muted-foreground tabular-nums'>
                    {row.state === 'banned'
                      ? row.banned_until
                        ? `封禁至 ${fmtExpiresAt(row.banned_until)}`
                        : '永久封禁'
                      : `上次封禁已于 ${fmtExpiresAt(row.banned_until)} 到期`}
                    {row.ban_reason ? ` · ${row.ban_reason}` : ''}
                  </p>
                )}
                <p className='text-xs text-muted-foreground tabular-nums'>
                  已被封 {row.offenses} 次
                  {row.hits.map((hit) => (
                    <span key={hit.rule_id}>
                      {' '}
                      ·{' '}
                      {rules.get(hit.rule_id)?.name ||
                        codeLabel(
                          rules.get(hit.rule_id)?.codes[0] ?? '',
                          data.codes
                        ) ||
                        hit.rule_id}{' '}
                      已计 {hit.count}/{hit.threshold}
                    </span>
                  ))}
                  {row.last_hit_at
                    ? ` · 最近命中 ${fmtAgo(row.last_hit_at)}（${codeLabel(row.last_hit_code ?? '', data.codes)}）`
                    : ''}
                </p>
              </div>
              <div className='flex shrink-0 flex-wrap gap-2'>
                {(row.ban_request_id || row.last_hit_request_id) && (
                  <Button
                    type='button'
                    size='sm'
                    variant='outline'
                    className='cursor-pointer'
                    disabled={source.isPending}
                    onClick={() =>
                      source.mutate(
                        (row.state === 'banned' && row.ban_request_id) ||
                          row.last_hit_request_id ||
                          row.ban_request_id ||
                          ''
                      )
                    }
                  >
                    {row.state === 'banned' ? '查看触发请求' : '查看最近命中'}
                  </Button>
                )}
                <Button
                  type='button'
                  size='sm'
                  variant={row.state === 'banned' ? 'default' : 'ghost'}
                  className='cursor-pointer'
                  onClick={() => ask(row)}
                >
                  {row.state === 'banned' ? '解封' : '清除记录'}
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className='px-4 py-6 text-center text-sm text-muted-foreground'>
          {filter === 'banned'
            ? '没有正在封禁的 Key。'
            : '还没有 Key 命中过惩罚规则。'}
        </p>
      )}
      <ConfirmDialog
        open={!!pending}
        onOpenChange={(open) => {
          if (!open) setPending(null)
        }}
        title={
          pending?.state === 'banned' ? '解封这个 Key' : '清除这个 Key 的记录'
        }
        desc={
          pending?.state === 'banned'
            ? `解封后「${pending.key_name || pending.key_id}」的请求立即恢复，命中计数从 0 开始。`
            : `清除「${pending?.key_name || pending?.key_id || ''}」的命中计数${resetOffenses ? '和违规次数' : ''}。`
        }
        confirmText={pending?.state === 'banned' ? '解封' : '清除'}
        cancelBtnText='取消'
        isLoading={unban.isPending}
        handleConfirm={() => {
          if (pending)
            unban.mutate({ keyId: pending.key_id, reset: resetOffenses })
        }}
      >
        {pending && pending.offenses > 0 && (
          <label className='flex cursor-pointer items-start gap-2 text-sm'>
            <Checkbox
              checked={resetOffenses}
              onCheckedChange={(checked) => setResetOffenses(checked === true)}
              className='mt-0.5'
            />
            <span>
              同时清零违规次数（已被封 {pending.offenses} 次）
              <span className='block text-xs text-muted-foreground'>
                不清零：下次再犯按第 {pending.offenses + 1} 级封禁；清零：从第 1
                级重新开始。
              </span>
            </span>
          </label>
        )}
      </ConfirmDialog>
    </Panel>
  )
}
