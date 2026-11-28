import test from 'node:test'
import assert from 'node:assert/strict'
import {
  probeVmUsage,
  usageIdentityMismatch,
  usageRunConsumption,
  USAGE_CACHE_MAX_AGE_MS,
} from '../../src/lib/oauth/crs-usage-probe.mjs'
import { officialUsageEvents } from '../../src/lib/oauth/official-cc-stats.mjs'

const ACCOUNT = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const OTHER = '99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const ORG = '11111111-2222-4333-8444-555555555555'

// The usage API object Claude Code keeps in `cachedUsageUtilization.utilization`.
const CACHED = {
  five_hour: { utilization: 87, resets_at: '2026-11-28T20:49:59.981359+00:00' },
  seven_day: { utilization: 91, resets_at: '2026-11-30T17:59:59.981379+00:00' },
  extra_usage: null,
  limits: [
    { kind: 'session', group: 'session', percent: 87, resets_at: '2026-11-28T20:49:59.981359+00:00', scope: null },
    { kind: 'weekly_all', group: 'weekly', percent: 91, resets_at: '2026-11-30T17:59:59.981379+00:00', scope: null },
    {
      kind: 'weekly_scoped',
      group: 'weekly',
      percent: 28,
      resets_at: '2026-11-30T17:59:59.981542+00:00',
      scope: { model: { id: null, display_name: 'Fable' }, surface: null },
    },
  ],
}

function exec(account = ACCOUNT) {
  return { vmId: 'vm-1', vm: { id: 'vm-1', claude: { account_uuid: account, email: 'slot@example.com' } } }
}

function transportWith(usageReply, calls = []) {
  return async (_exec, op, opts = {}) => {
    calls.push({ op, body: opts.body })
    if (op === 'usage') return usageReply
    if (op === 'profile')
      return {
        ok: true,
        status: 200,
        body: { oauthAccount: { accountUuid: ACCOUNT, emailAddress: 'slot@example.com', organizationUuid: ORG } },
      }
    throw new Error(`unexpected ${op}`)
  }
}

test('a cache answer keeps the Fable sub-limit and is dated when the CLI fetched it', async () => {
  const fetchedAt = Date.parse('2026-11-28T19:00:00Z')
  const calls = []
  const result = await probeVmUsage({
    exec: exec(),
    cacheMaxAgeMs: USAGE_CACHE_MAX_AGE_MS,
    transport: transportWith(
      {
        ok: true,
        status: 200,
        body: { cli: CACHED, source: 'local_cache', fetched_at_ms: fetchedAt, identity: { account_uuid: ACCOUNT } },
      },
      calls,
    ),
  })
  assert.equal(result.ok, true)
  assert.equal(result.usage_source, 'local_cache')
  assert.equal(result.limits_present, true)
  assert.equal(result.five_hour.utilization, 0.87)
  assert.equal(result.seven_day.utilization, 0.91)
  assert.equal(result.seven_day_fable.utilization, 0.28)
  assert.equal(result.probed_at, new Date(fetchedAt).toISOString())
  assert.equal(result.started_at, new Date(fetchedAt).toISOString())
  assert.deepEqual(calls[0].body, { cache_max_age_ms: USAGE_CACHE_MAX_AGE_MS, check_identity: true })
})

test('explicit probes ask for a fresh read', async () => {
  const calls = []
  await probeVmUsage({
    exec: exec(),
    transport: transportWith({ ok: true, status: 200, body: { cli: CACHED, source: 'cli_usage' } }, calls),
  })
  assert.equal(calls[0].body.cache_max_age_ms, 0)
})

test('numbers from another account are not reported for the recorded one', async () => {
  const result = await probeVmUsage({
    exec: exec(OTHER),
    transport: transportWith({
      ok: true,
      status: 200,
      body: {
        cli: CACHED,
        source: 'cli_usage',
        identity: { account_uuid: ACCOUNT, usage_account_uuid: ACCOUNT },
        auth: { logged_in: true, email: 'slot@example.com', org_uuid: ORG },
      },
    }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.error, 'identity_mismatch')
  assert.equal(result.five_hour, undefined)
  assert.equal(result.seven_day, undefined)
  // The observed identity rides along so the slot record follows the CLI.
  assert.equal(result.account_uuid, ACCOUNT)
  assert.equal(result.email, 'slot@example.com')
  assert.equal(result.org_uuid, ORG)
})

test('identity check and run consumption helpers', () => {
  assert.equal(usageIdentityMismatch({ account_uuid: ACCOUNT }, { account_uuid: ACCOUNT.toUpperCase() }), null)
  assert.equal(usageIdentityMismatch({ account_uuid: ACCOUNT }, { usage_account_uuid: OTHER }), 'account_uuid')
  // Nothing recorded yet, or nothing observed: no verdict.
  assert.equal(usageIdentityMismatch({}, { account_uuid: OTHER }), null)
  assert.equal(usageIdentityMismatch({ account_uuid: ACCOUNT }, {}), null)

  const clean = [{ type: 'system' }, { type: 'result', num_turns: 0, total_cost_usd: 0 }]
  assert.equal(usageRunConsumption(clean, officialUsageEvents), null)
  const spent = [{ type: 'system' }, { type: 'result', num_turns: 1, total_cost_usd: 0.0123 }]
  assert.deepEqual(usageRunConsumption(spent, officialUsageEvents), { num_turns: 1, total_cost_usd: 0.0123 })
  assert.deepEqual(usageRunConsumption({ type: 'result', num_turns: 2, total_cost_usd: 0 }, officialUsageEvents), {
    num_turns: 2,
    total_cost_usd: 0,
  })
})

test('a /usage run that spent a turn is flagged, data still used', async () => {
  const report = [
    { type: 'system', usage_report: { rate_limits: { limits: CACHED.limits } } },
    { type: 'result', num_turns: 1, total_cost_usd: 0.01, result: '' },
  ]
  const result = await probeVmUsage({
    exec: exec(),
    transport: transportWith({
      ok: true,
      status: 200,
      body: { cli: report, source: 'cli_usage', identity: { account_uuid: ACCOUNT } },
    }),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.usage_consumed, { num_turns: 1, total_cost_usd: 0.01 })
  assert.equal(result.seven_day_fable.utilization, 0.28)
})

test('a worker failure is a failed probe that does not look like a revoked token', async () => {
  const result = await probeVmUsage({
    exec: exec(),
    transport: transportWith({
      ok: false,
      status: 502,
      body: { error: { code: 'native_cli_usage_failed', message: 'Claude Code /usage failed' } },
    }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.usage_status, 502)
  assert.match(result.usage_error, /usage failed/)
})
