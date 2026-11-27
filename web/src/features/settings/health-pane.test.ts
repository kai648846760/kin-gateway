import { createElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { API_CHANNEL_ONLY_NOTE } from './api-channel-note'
import { HealthPane } from './health-pane'

function renderHealthPane({
  compatibility = {},
  healthProbe,
}: {
  compatibility?: Record<string, unknown>
  healthProbe?: Record<string, unknown>
} = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  try {
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(HealthPane, {
          title: 'Health',
          healthProbe,
          compatibility,
          onHealthProbeChange() {},
          onCompatibilityChange() {},
        })
      )
    )
  } finally {
    client.clear()
  }
}

function renderMinTokens(config: Record<string, unknown>) {
  return renderHealthPane({ compatibility: { min_max_tokens: config } })
}

describe('max_tokens mode display', () => {
  it.each([
    [{ mode: 'preserve' }, true],
    [{ mode: 'unchanged' }, true],
    [{ mode: '不改' }, true],
    [{ tier: 'preserve' }, true],
    [{ mode: ' preserve ' }, true],
    [{ no_raise: true }, true],
    [{ raise: false }, true],
    [{ mode: 'floor', no_raise: true }, false],
    [{ mode: 'default', raise: false }, false],
    [{ mode: 'raise', no_raise: true }, false],
    [{ mode: 'unknown', no_raise: true }, true],
    [{}, false],
  ] as const)('matches backend mode precedence for %j', (config, preserve) => {
    const html = renderMinTokens(config)
    expect(html).not.toContain('aria-label="不抬升"')
    const raiseBtn = html.match(
      /<button[^>]*>(?:(?!<\/button>)[\s\S])*?默认抬升(?:(?!<\/button>)[\s\S])*?<\/button>/
    )?.[0]
    const preserveBtn = html.match(
      /<button[^>]*>(?:(?!<\/button>)[\s\S])*?不改(?:(?!<\/button>)[\s\S])*?<\/button>/
    )?.[0]
    expect(raiseBtn).toBeDefined()
    expect(preserveBtn).toBeDefined()
    expect(raiseBtn).toContain(`aria-pressed="${!preserve}"`)
    expect(preserveBtn).toContain(`aria-pressed="${preserve}"`)
    expect(html).toContain('启用默认抬升与间隔补齐')
  })

  it('marks the thinking interval as API-channel only', () => {
    const html = renderMinTokens({})
    const start = html.indexOf('>thinking 合法间隔<')
    const end = html.indexOf('aria-label="thinking 合法间隔"')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    expect(html.slice(start, end)).toContain(API_CHANNEL_ONLY_NOTE)
  })
})

describe('controls the native slot path does not use', () => {
  it('omits the signature repair card and the GPT probe', () => {
    const html = renderHealthPane({
      healthProbe: { real: { openai_model: 'gpt-5.4' } },
    })
    expect(html).not.toContain('签名修复')
    expect(html).not.toContain('GPT 探测模型')
    expect(html).not.toContain('gpt-5.4')
    expect(html).toContain('Claude 探测模型')
  })
})
