import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { API_CHANNEL_ONLY_NOTE } from '@/features/settings/api-channel-note'
import { ModelRow } from './model-row'

vi.mock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>()
  const Pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>
  return {
    ...actual,
    Dialog: actual.Dialog,
    DialogContent: Pass,
    DialogFooter: Pass,
    DialogClose: Pass,
  }
})

describe('model context window wording', () => {
  it('renders the configured window and 1M capability from the production row', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={{
          id: 'claude',
          capabilities: { context_window: 200000, supports_1m: true },
        }}
        live={false}
        pol={{ defaults: {} }}
        pricing={null}
        open
        platform='anthropic'
        onToggleOpen={() => {}}
        onToggleEnabled={() => {}}
        onModel={() => {}}
        onParam={() => {}}
        onPass1m={() => {}}
      />
    )
    expect(html).toContain('配置的上下文窗口')
    expect(html).toMatch(/配置的上下文窗口[\s\S]*value="200000"/)
    expect(html).toContain('1M 能力')
  })
})

describe('model params scope note', () => {
  it('marks max_tokens and thinking params as API-channel only, not effort', () => {
    const html = renderToStaticMarkup(
      <ModelRow
        model={{ id: 'claude', capabilities: { supports_effort: true } }}
        live={false}
        pol={{ defaults: {} }}
        pricing={null}
        open
        platform='anthropic'
        onToggleOpen={() => {}}
        onToggleEnabled={() => {}}
        onModel={() => {}}
        onParam={() => {}}
        onPass1m={() => {}}
      />
    )
    const note = html.indexOf(API_CHANNEL_ONLY_NOTE)
    expect(note).toBeGreaterThan(-1)
    const label = (text: string) => html.indexOf(`>${text}</span>`)
    expect(label('默认 max_tokens')).toBeGreaterThan(note)
    // The noted group ends with the thinking `enabled` row; effort sits after it.
    expect(label('enabled')).toBeGreaterThan(note)
    expect(label('缺省 effort')).toBeGreaterThan(label('enabled'))
    expect(html.indexOf(API_CHANNEL_ONLY_NOTE, note + 1)).toBe(-1)
  })
})
