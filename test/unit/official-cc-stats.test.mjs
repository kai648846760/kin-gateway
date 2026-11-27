import test from 'node:test'
import assert from 'node:assert/strict'
import { parseOfficialCcStats, usageFromLimits, usageFromText } from '../../src/lib/oauth/official-cc-stats.mjs'

test('parses official stream-json usage report with percentage values', () => {
  const raw = JSON.stringify([
    {
      type: 'system',
      usage_report: {
        rate_limits: {
          limits: [
            { kind: 'session', percent: 12, reset_at: '2026-11-27T00:00:00Z' },
            { kind: 'weekly_all', percent: 34, reset_at: '2026-12-01T00:00:00Z' },
          ],
        },
      },
    },
    { type: 'result', result: 'ok' },
  ])
  const parsed = parseOfficialCcStats(raw)
  assert.equal(parsed.limits_present, true)
  assert.equal(parsed.five_hour.utilization, 0.12)
  assert.equal(parsed.seven_day.utilization, 0.34)
  assert.equal(parsed.five_hour.resets_at, '2026-11-27T00:00:00Z')
})

test('parses current Claude Code human-readable usage table', () => {
  const parsed = usageFromText(
    'Current session (5 hour limit)\n12% used\n\nCurrent week (all models)\n34% used\n\nCurrent week (sonnet only)\n56% used',
  )
  assert.equal(parsed.limits_present, true)
  assert.equal(parsed.five_hour.used_percent, 12)
  assert.equal(parsed.seven_day.used_percent, 34)
  assert.equal(parsed.seven_day_sonnet.used_percent, 56)
  const windows = parseOfficialCcStats(parsed)
  assert.equal(windows.five_hour.utilization, 0.12)
  assert.equal(windows.seven_day.utilization, 0.34)
  assert.equal(windows.seven_day_sonnet.utilization, 0.56)
})

test('accepts direct structured rate-limit windows', () => {
  const parsed = usageFromLimits({
    five_hour: { used_percent: 1, resetAt: '2026-11-27T00:00:00Z' },
    seven_day: { utilization: 0.2, reset: '2026-12-01T00:00:00Z' },
  })
  assert.equal(parsed.limits_present, true)
  assert.equal(parsed.five_hour.utilization, 0.01)
  assert.equal(parsed.seven_day.utilization, 0.2)
})

// Captured from Claude Code 2.1.330 `claude -p /usage --output-format json --verbose`.
// percent: 1 means 1%; it used to be read as a 1.0 ratio, marked the session window
// rejected and pulled a healthy account out of the pool.
test('low single-digit percentages stay percentages, never a full window', () => {
  const report = {
    rate_limits: {
      extra_usage: { is_enabled: false },
      limits: [
        { group: 'session', is_active: true, kind: 'session', percent: 1, resets_at: '2026-11-26T23:00:00.475551+00:00', severity: 'normal' },
        { group: 'weekly', is_active: false, kind: 'weekly_all', percent: 0, resets_at: '2026-12-03T05:00:00.475581+00:00', severity: 'normal' },
      ],
    },
  }
  const text =
    'You are currently using your subscription to power your Claude Code usage\n\n' +
    'Current session: 1% used · resets Nov 27, 3am (Asia/Dubai)\n' +
    'Current week (all models): 0% used · resets Dec 3, 9am (Asia/Dubai)'
  const raw = JSON.stringify([
    { type: 'system', subtype: 'init' },
    { type: 'assistant', usage_report: report },
    { type: 'result', subtype: 'success', result: text },
  ])
  const parsed = parseOfficialCcStats(raw)
  assert.equal(parsed.five_hour.utilization, 0.01)
  assert.equal(parsed.five_hour.status, 'allowed')
  assert.equal(parsed.five_hour.resets_at, '2026-11-26T23:00:00.475551+00:00')
  assert.equal(parsed.seven_day.utilization, 0)

  const fromText = parseOfficialCcStats(text)
  assert.equal(fromText.five_hour.utilization, 0.01)
  assert.equal(fromText.five_hour.status, 'allowed')
  assert.equal(usageFromText('Current session: 1.5% used').five_hour.used_percent, 1.5)
  assert.equal(parseOfficialCcStats('5-hour limit: 1% used').five_hour.utilization, 0.01)
})
