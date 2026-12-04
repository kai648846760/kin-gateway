import {
  SESSION_IDLE_TTL_SECONDS_DEFAULT,
  SESSION_IDLE_TTL_SECONDS_MAX,
  SESSION_IDLE_TTL_SECONDS_MIN,
} from '@/types/panel-routing'
import { Brain, Clock3, Database, ShieldCheck } from 'lucide-react'
import { cacheTtlFromCompat } from '@/lib/cache-breakpoints'
import { Switch } from '@/components/ui/switch'
import { SettingRow } from '@/components/setting-row'
import { OutboundReference } from './outbound-reference'
import {
  claudeCodeOnlyFromCompat,
  detectProxiedOfficialCcFromCompat,
  sessionIdleTtlFromInference,
  thinkingDisplayFromCompat,
} from './protocol-authority'
import { ChipGroup, PaneSection, StepperSetting } from './scheduler-controls'

type Block = Record<string, unknown>

/** Settings owned by the open native connector. Claude Code itself owns
 * identity, billing markers and transport headers; no client fingerprint or
 * prompt emulation controls are exposed here. */
export function ProtocolPane({
  compat,
  inference,
  onCompatChange,
  onInferenceChange,
}: {
  compat: Block
  inference: Block
  onCompatChange: (next: Block) => void
  onInferenceChange: (patch: Block) => void
}) {
  return (
    <div className='space-y-4'>
      <PaneSection
        icon={Database}
        title='提示词缓存'
        desc='原生槽：控制槽内 Claude Code 写缓存的时长（5 分钟或 1 小时；1 小时写入按输入价 2 倍计费，5 分钟为 1.25 倍）。新开的会话生效。'
      >
        <SettingRow
          label='默认缓存写入 TTL'
          desc='API 渠道：作为缓存标记的默认 TTL，请求显式 TTL 与会话锁定值优先。官方 CLI 传输不会注入身份或计费文本。'
        >
          <ChipGroup
            label='默认缓存写入 TTL'
            value={cacheTtlFromCompat(compat)}
            options={[
              ['5m', '5 分钟（5m）'],
              ['1h', '1 小时（1h）'],
            ]}
            onChange={(cache_ttl) => onCompatChange({ ...compat, cache_ttl })}
          />
        </SettingRow>
      </PaneSection>
      <PaneSection
        icon={ShieldCheck}
        title='入站准入'
        desc='决定哪些客户端可以直接调用 Claude 模型。每个请求的判定结果都记在请求详情的「客户端家族」里，开关关着时也照样记录，可以拿来核对。'
      >
        <SettingRow
          label='仅允许 Claude Code 家族请求'
          desc={
            claudeCodeOnlyFromCompat(compat)
              ? '开（默认）：只放行官方 Claude Code 和 Claude Desktop。Claude Code 包括终端 CLI、IDE 插件、Agent SDK、Desktop 里的 Claude Code，以及它们的子代理、自动模式权限判定、WebSearch、count_tokens、标题/压缩等辅助请求。其他客户端一律 403 claude_code_only，不选号，也不发往上游。'
              : '关：不拦任何请求，第三方客户端也照常放行。'
          }
        >
          <Switch
            checked={claudeCodeOnlyFromCompat(compat)}
            onCheckedChange={(on) =>
              onCompatChange({ ...compat, claude_code_only: on })
            }
            aria-label='仅允许 Claude Code 家族请求'
          />
        </SettingRow>
        <SettingRow
          label='识别代理转发的官方 CC'
          desc={
            detectProxiedOfficialCcFromCompat(compat)
              ? '开：UA 不是 claude-cli/ 时，按计费头的版本指纹、user_id 和官方 system 前缀判断是不是转发的官方 Claude Code（自家网关转一手的情况）。'
              : '关：只认直连的 claude-cli/ 请求头。'
          }
        >
          <Switch
            checked={detectProxiedOfficialCcFromCompat(compat)}
            onCheckedChange={(on) =>
              onCompatChange({ ...compat, detect_proxied_official_cc: on })
            }
            aria-label='识别代理转发的官方 CC'
          />
        </SettingRow>
      </PaneSection>
      <PaneSection
        icon={Brain}
        title='thinking 显示'
        desc='槽内 Claude Code 返回 thinking 的方式（当前模型默认不返回思考内容）。新开的会话生效。'
      >
        <SettingRow
          label='隐藏的 thinking 改为返回摘要'
          desc={
            thinkingDisplayFromCompat(compat) === 'summarized'
              ? '开：总是返回思考摘要（summarized）。'
              : '关：按调用方请求里的 thinking.display；未声明时按 Claude Code 默认（不返回思考内容）。'
          }
        >
          <Switch
            checked={thinkingDisplayFromCompat(compat) === 'summarized'}
            onCheckedChange={(on) =>
              onCompatChange({
                ...compat,
                thinking_display: on ? 'summarized' : 'passthrough',
              })
            }
            aria-label='隐藏的 thinking 改为返回摘要'
          />
        </SettingRow>
      </PaneSection>
      <PaneSection
        icon={Clock3}
        title='原生会话槽'
        desc='控制官方 Claude Code 进程的空闲回收，不修改 CLI 身份、OAuth 或上游请求。'
      >
        <StepperSetting
          id='inference-session-idle-ttl'
          label='槽空闲超时'
          desc='槽内 Claude Code 进程连续这么多秒没有请求就会停止（从最后一次任务完成开始计时，进行中的请求不受影响）。之后的请求会重新拉起进程，对话上下文从调用方发来的 messages 重放。'
          value={sessionIdleTtlFromInference(inference)}
          min={SESSION_IDLE_TTL_SECONDS_MIN}
          max={SESSION_IDLE_TTL_SECONDS_MAX}
          unit='秒'
          fallback={SESSION_IDLE_TTL_SECONDS_DEFAULT}
          onChange={(value) =>
            onInferenceChange({ session_idle_ttl_seconds: value })
          }
        />
      </PaneSection>
      <OutboundReference />
    </div>
  )
}
