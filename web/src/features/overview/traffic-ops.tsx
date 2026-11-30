import type { OpsWindow } from '@/types/panel-overview'
import type { Vm } from '@/types/panel-vm'
import type { VmKind } from '@/lib/vm-kind'
import { fmtMs, fmtNum, fmtRate } from '@/lib/format'
import { cacheHitPct, fmtHitPct } from '@/lib/vm-usage'
import { ModelFamilies } from '@/features/overview/model-families'
import { PanelCard, StatCell } from '@/features/overview/panel-card'

type OpsTone = 'ok' | 'warn' | 'bad' | 'neutral'

function slaTone(sla: number | undefined): OpsTone {
  if (sla == null) return 'neutral'
  const p = sla * 100
  if (p < 90) return 'bad'
  if (p < 99) return 'warn'
  return 'ok'
}

function errTone(rate: number | undefined): OpsTone {
  if (rate == null) return 'neutral'
  const p = rate * 100
  if (p >= 10) return 'bad'
  if (p >= 5) return 'warn'
  return 'ok'
}

function ttftTone(p95: number | null | undefined): OpsTone {
  if (p95 == null) return 'neutral'
  if (p95 >= 8000) return 'bad'
  if (p95 >= 4000) return 'warn'
  return 'neutral'
}

const TONE_TEXT: Record<OpsTone, string> = {
  ok: 'text-[color:var(--status-ok)]',
  warn: 'text-[color:var(--status-warn)]',
  bad: 'text-[color:var(--status-bad)]',
  neutral: '',
}

/** 流量 · 首字延迟 + 模型分布。对齐 index.html 的 `renderTrafficOps(ops, {showModels})`. */
export function TrafficOps({
  ops,
  showModels = false,
  kinds = [],
  vms = [],
}: {
  ops: OpsWindow | undefined
  showModels?: boolean
  /** 现有槽位的类型：决定「模型家族」出哪几页。 */
  kinds?: VmKind[]
  /** 槽位列表：「模型家族」在没有请求时列出账号自己的模型。 */
  vms?: Vm[]
}) {
  const o = ops && !ops.error ? ops : {}
  const sla = o.sla != null ? o.sla * 100 : null
  const err = o.error_rate != null ? o.error_rate * 100 : null
  const ttft = o.ttft || {}
  const dur = o.duration || {}
  const streamPct = o.requests
    ? (((o.stream_requests || 0) / o.requests) * 100).toFixed(0)
    : null
  const hitPct =
    o.cache_hit_rate != null
      ? o.cache_hit_rate * 100
      : cacheHitPct(
          o.input_tokens,
          o.cache_read_tokens,
          o.cache_creation_tokens
        )
  const sticky = o.sticky || {}
  const stickyPct = sticky.rate != null ? sticky.rate * 100 : null

  if (ops?.error) {
    return (
      <p className='rounded-lg border border-dashed p-6 text-center text-sm text-muted-foreground'>
        统计加载失败：{ops.error}
      </p>
    )
  }

  const hasRequests = o.requests != null && o.requests > 0
  const noRequests = o.requests === 0
  const cells: {
    label: string
    value: string
    hint?: string
    tone?: OpsTone
  }[] = [
    {
      label: '成功率',
      value: !hasRequests || sla == null ? '—' : `${sla.toFixed(1)}%`,
      hint: hasRequests
        ? `${fmtNum(o.success || 0)} / ${fmtNum(o.requests || 0)} · 错 ${fmtNum(o.errors || 0)}`
        : noRequests
          ? '所选时段无请求'
          : undefined,
      tone: hasRequests ? slaTone(o.sla) : undefined,
    },
    {
      label: '错误率',
      value: !hasRequests || err == null ? '—' : `${err.toFixed(1)}%`,
      hint: hasRequests
        ? `429 ${fmtNum(o.status_429 || 0)} · 503 ${fmtNum(o.status_503 || 0)} · 529 ${fmtNum(o.status_529 || 0)}`
        : noRequests
          ? '所选时段无请求'
          : undefined,
      tone: hasRequests ? errTone(o.error_rate) : undefined,
    },
    {
      label: '首字 p50',
      value: fmtMs(ttft.p50_ms),
      hint: `avg ${fmtMs(ttft.avg_ms)} · ${fmtNum(ttft.samples || 0)} 样本`,
      tone: ttftTone(ttft.p95_ms),
    },
    {
      label: '首字 p95',
      value: fmtMs(ttft.p95_ms),
      hint: `p99 ${fmtMs(ttft.p99_ms)} · 最大 ${fmtMs(ttft.max_ms)}`,
      tone: ttftTone(ttft.p95_ms),
    },
    {
      label: '耗时 p50',
      value: fmtMs(dur.p50_ms),
      hint: `p95 ${fmtMs(dur.p95_ms)} · avg ${fmtMs(dur.avg_ms)}`,
    },
    {
      label: '平均 QPS',
      value: fmtRate(o.qps?.avg),
      hint: `最近有请求的分钟 ${fmtRate(o.qps?.current)} · 分钟峰值 ${fmtRate(o.qps?.peak)}`,
    },
    {
      label: '平均 TPS',
      value: fmtRate(o.tps?.avg, 1),
      hint: `入 ${fmtNum(o.input_tokens || 0)} / 出 ${fmtNum(o.output_tokens || 0)} · TPS 另计缓存读写`,
    },
    {
      label: '流式占比',
      value: streamPct == null ? '—' : `${streamPct}%`,
      hint: `流式 ${fmtNum(o.stream_requests || 0)}`,
    },
    {
      label: '缓存命中',
      value: hitPct == null ? '—' : fmtHitPct(hitPct),
      hint: `读 ${fmtNum(o.cache_read_tokens || 0)} · 写 ${fmtNum(o.cache_creation_tokens || 0)}`,
    },
    {
      label: '粘性调度',
      value: stickyPct == null ? '—' : fmtHitPct(stickyPct),
      hint: `sticky ${fmtNum(sticky.hits || 0)} / ${fmtNum(sticky.selections || 0)} 次选号`,
    },
  ]

  return (
    <div className='space-y-3'>
      <PanelCard title='服务质量' meta='近 1 小时'>
        {/* 10 格：2 列与 5 列都整除，避免 gap-px 网格尾行漏底色。 */}
        <div className='grid grid-cols-2 gap-px bg-border/60 xl:grid-cols-5'>
          {cells.map((c) => (
            <StatCell
              key={c.label}
              label={c.label}
              value={c.value}
              hint={c.hint}
              valueClassName={TONE_TEXT[c.tone || 'neutral']}
            />
          ))}
        </div>
      </PanelCard>
      {showModels ? (
        <ModelFamilies byModel={o.by_model || []} kinds={kinds} vms={vms} />
      ) : null}
    </div>
  )
}
