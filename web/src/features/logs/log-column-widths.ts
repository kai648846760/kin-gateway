import type { UsageLogRow } from '@/types/panel-usage-logs'
import { finalProviderName, resolveModelAuditDisplay } from './log-display'

/**
 * 日志表列宽按已加载内容自适应：每列取「最长内容的估算宽度」，夹在 [min, max] 之间；
 * 只有放不下也有意义的文本列（模型、Session、用户…）分到剩余空间。
 * 这样短内容的列（虚拟机「02」）不再被固定比例撑出大片留白，长模型名也不会被截断。
 */
export type LogColumnKey =
  | 'time'
  | 'user'
  | 'key'
  | 'sessionId'
  | 'ip'
  | 'provider'
  | 'cliMode'
  | 'model'
  | 'reasoningEffort'
  | 'tokens'
  | 'cache'
  | 'cost'
  | 'performance'
  | 'status'

/** basis = 内容宽度；grow = 分剩余空间的权重；min = 空间不够时能压到的最窄（0 = 不压缩）。 */
export type ColumnWidth = { basis: number; grow: number; min?: number }

/** 等宽 12px（text-xs font-mono）每字符宽度。 */
const MONO_CH = 7.3
/** 无衬线 14px（text-sm）：ASCII / CJK 的字宽。 */
const SANS_ASCII = 7.6
const SANS_CJK = 14
/** 单元格左右内边距（px-1.5 ×2）+ 一点余量。 */
const PAD = 16

function sansWidth(text: string): number {
  let w = 0
  for (const ch of text) w += ch.charCodeAt(0) > 0x2e80 ? SANS_CJK : SANS_ASCII
  return w
}

function monoWidth(text: string): number {
  let w = 0
  for (const ch of text)
    w += ch.charCodeAt(0) > 0x2e80 ? MONO_CH * 1.9 : MONO_CH
  return w
}

const clamp = (n: number, lo: number, hi: number) =>
  Math.round(Math.min(hi, Math.max(lo, n)))

/** 只看前这么多行：首屏足够代表，也不随无限滚动反复抖动列宽。 */
const SAMPLE = 200

export function logColumnWidths(
  rows: readonly UsageLogRow[]
): Record<LogColumnKey, ColumnWidth> {
  const sample = rows.slice(0, SAMPLE)
  let user = 0
  let key = 0
  let session = 0
  let ip = 0
  let provider = 0
  let model = 0
  let costBadge = false
  let cacheTtl = false
  let live = false
  for (const row of sample) {
    user = Math.max(user, sansWidth(row.userName || '-'))
    key = Math.max(key, monoWidth(row.keyName || '-'))
    if (row.sessionId) session = Math.max(session, monoWidth(row.sessionId))
    if (row.clientIp) ip = Math.max(ip, monoWidth(row.clientIp))
    // 被拦截是带圆点的徽标；倍率徽标另加 44px。
    const name = row.blockedBy
      ? '被拦截..'
      : finalProviderName({ ...row, providerChain: row.providerChain ?? [] }) ||
        '-'
    provider = Math.max(
      provider,
      sansWidth(name) + (row.groupCostMultiplier != null ? 44 : 0) + 18
    )
    let audit: ReturnType<typeof resolveModelAuditDisplay>
    try {
      audit = resolveModelAuditDisplay(row)
    } catch {
      audit = {
        primaryBillingModel: row.model || row.originalModel || null,
        secondaryActualModel: null,
        hasRedirect: false,
      } as ReturnType<typeof resolveModelAuditDisplay>
    }
    const primary = monoWidth(audit.primaryBillingModel || '-') + 22
    const secondary = audit.secondaryActualModel
      ? monoWidth(`↳ ${audit.secondaryActualModel}`)
      : 0
    model = Math.max(model, primary + (audit.hasRedirect ? 28 : 0), secondary)
    if (row.serviceTier === 'ultrafast' || row.context1mApplied)
      costBadge = true
    if (row.cacheTtlApplied) cacheTtl = true
    if (row.inFlight) live = true
  }
  return {
    time: { basis: 64, grow: 0 },
    user: { basis: clamp(user + PAD, 52, 150), grow: 0.4, min: 52 },
    key: { basis: clamp(key + PAD, 48, 140), grow: 0.4, min: 48 },
    // uuid 很长，只给到能认出前缀的宽度，悬停 / 点击看全。
    sessionId: { basis: clamp(session + PAD, 72, 124), grow: 0.6, min: 72 },
    ip: { basis: clamp(ip + PAD, 64, 136), grow: 0.2, min: 64 },
    provider: { basis: clamp(provider + PAD, 64, 180), grow: 0.3, min: 60 },
    cliMode: { basis: 62, grow: 0 },
    model: { basis: clamp(model + PAD, 120, 320), grow: 1, min: 140 },
    reasoningEffort: { basis: 66, grow: 0 },
    tokens: { basis: 66, grow: 0 },
    cache: { basis: cacheTtl ? 86 : 66, grow: 0 },
    cost: { basis: costBadge ? 120 : 84, grow: 0 },
    performance: { basis: 82, grow: 0 },
    // 进行中的徽标是转圈 + 「调度中 / 进行中」，比状态码宽。
    status: { basis: live ? 88 : 64, grow: 0 },
  }
}

/** 单元格 / 表头共用的 flex 样式。 */
export function colStyle(w: ColumnWidth) {
  // 文本列空间不够时先压缩（截断，悬停看全），数字 / 状态列始终保持完整。
  const shrink = w.min != null && w.min < w.basis ? 1 : 0
  return {
    flex: `${w.grow} ${shrink} ${w.basis}px`,
    minWidth: w.min ?? w.basis,
  } as const
}

/** 表格最小宽度：可压缩列按最窄算，其余按内容宽度。 */
export function minTableWidth(widths: ColumnWidth[]): number {
  return widths.reduce((n, w) => n + (w.min ?? w.basis), 0)
}
