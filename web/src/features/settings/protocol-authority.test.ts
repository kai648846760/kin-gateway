import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  claudeCodeOnlyFromCompat,
  detectProxiedOfficialCcFromCompat,
} from './protocol-authority'

describe('入站准入 switches', () => {
  it('shows 仅允许 Claude Code 家族请求 on unless routing sets it false', () => {
    expect(claudeCodeOnlyFromCompat(undefined)).toBe(true)
    expect(claudeCodeOnlyFromCompat({})).toBe(true)
    expect(claudeCodeOnlyFromCompat({ claude_code_only: true })).toBe(true)
    expect(claudeCodeOnlyFromCompat({ claude_code_only: false })).toBe(false)
  })

  it('keeps 识别代理转发的官方 CC off unless routing sets it true', () => {
    expect(detectProxiedOfficialCcFromCompat(undefined)).toBe(false)
    expect(detectProxiedOfficialCcFromCompat({})).toBe(false)
    expect(
      detectProxiedOfficialCcFromCompat({ detect_proxied_official_cc: true })
    ).toBe(true)
  })

  it('describes the default and drops the stale relocation wording', () => {
    const source = readFileSync(
      new URL('./protocol-pane.tsx', import.meta.url),
      'utf8'
    )
    expect(source).toContain(
      '开（默认）：只放行官方 Claude Code 和 Claude Desktop。'
    )
    expect(source).toContain('自动模式权限判定')
    expect(source).toContain('关：不拦任何请求，第三方客户端也照常放行。')
    expect(source).not.toContain('搬到首条用户消息')
    expect(source).not.toContain('可以先看一段时间再打开')
  })
})
