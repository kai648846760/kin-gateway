import type { UsageLogRow } from '@/types/panel-usage-logs'
import { describe, expect, it } from 'vitest'
import { logColumnWidths } from './log-column-widths'

const row = (over: Partial<UsageLogRow>) =>
  ({ id: 'r', providerChain: [], ...over }) as unknown as UsageLogRow

describe('adaptive log column widths', () => {
  it('sizes the VM column to short labels and the model column to long ids', () => {
    const w = logColumnWidths([
      row({ vmName: '02', model: 'claude-haiku-4-5-20251001' }),
      row({ vmName: '01', model: 'claude-fable-5-2' }),
    ])
    expect(w.provider.basis).toBeLessThan(80)
    expect(w.model.basis).toBeGreaterThan(200)
    expect(w.model.grow).toBeGreaterThan(w.provider.grow)
  })

  it('tolerates rows without a provider chain', () => {
    const w = logColumnWidths([
      { id: 'x', model: 'm' } as unknown as UsageLogRow,
    ])
    expect(w.provider.basis).toBeGreaterThan(0)
  })
})
