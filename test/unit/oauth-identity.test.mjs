import test from 'node:test'
import assert from 'node:assert/strict'
import {
  accountPlanDetailFromOauth,
  accountPlanFromOauth,
  applyOauthIdentity,
  flattenOauthIdentity,
} from '../../src/lib/oauth/oauth-identity.mjs'

test('native Claude profile keeps the complete email and account identifiers', () => {
  const identity = flattenOauthIdentity({
    oauthAccount: {
      emailAddress: 'person.with.a.long.address@example.co.uk',
      accountUuid: 'acct-123',
      organizationUuid: 'org-456',
      subscriptionType: 'claude_max_20x',
    },
  })
  assert.deepEqual(identity, {
    email: 'person.with.a.long.address@example.co.uk',
    account_uuid: 'acct-123',
    org_uuid: 'org-456',
    seat_tier: null,
    organization_type: null,
    organization_role: null,
    organization_name: null,
    rate_limit_tier: null,
    billing_type: null,
    account_tier: 'max',
    account_tier_source: 'profile',
  })
})

test('package aliases from profile and rate-limit metadata normalize for display', () => {
  for (const [value, expected] of [
    ['max_5x', 'max'],
    ['rate_limit_tier_claude_pro', 'pro'],
    ['self_serve_business_usage_based', 'team'],
    ['enterprise_cbp_usage_based', 'enterprise'],
  ]) {
    assert.equal(accountPlanFromOauth({ profile: { rateLimitTier: value } }).account_tier, expected)
  }
})

// Captured `kin-worker oauth profile` body (Claude Code 2.1.330 `.claude.json` oauthAccount).
const teamSeatProfile = {
  oauthAccount: {
    accountType: 'max',
    accountUuid: '11111111-2222-4333-8444-555555555555',
    billingType: 'stripe_subscription',
    emailAddress: 'owner@example.com',
    organizationRateLimitTier: 'default_raven',
    organizationType: 'claude_team',
    organizationUuid: '66666666-7777-4888-8999-aaaaaaaaaaaa',
    seatTier: 'team_standard',
    userRateLimitTier: 'default_raven',
  },
}

test('native CLI profile without subscriptionType still resolves the plan', () => {
  assert.deepEqual(accountPlanFromOauth(teamSeatProfile), { account_tier: 'team', account_tier_source: 'profile' })
  const flat = flattenOauthIdentity(teamSeatProfile)
  assert.equal(flat.email, 'owner@example.com')
  assert.equal(flat.account_tier, 'team')
  const personalMax = { oauthAccount: { accountType: 'max', organizationType: 'claude_max', emailAddress: 'a@b.cc' } }
  assert.equal(accountPlanFromOauth(personalMax).account_tier, 'max')
  assert.equal(accountPlanFromOauth({ oauthAccount: { accountType: 'pro' } }).account_tier, 'pro')
})

test('Team seat, role, organization and rate-limit tier flow from the native profile', () => {
  const profile = {
    oauthAccount: {
      ...teamSeatProfile.oauthAccount,
      organizationName: 'Example Team',
      organizationRole: 'member',
    },
  }
  assert.deepEqual(accountPlanDetailFromOauth(profile), {
    seat_tier: 'team_standard',
    organization_type: 'claude_team',
    organization_role: 'member',
    organization_name: 'Example Team',
    rate_limit_tier: 'default_raven',
    billing_type: 'stripe_subscription',
  })
  const stored = applyOauthIdentity({ email: 'old@x.y' }, flattenOauthIdentity(profile))
  assert.equal(stored.seat_tier, 'team_standard')
  assert.equal(stored.organization_name, 'Example Team')
  assert.equal(stored.account_tier, 'team')
  // Personal Max keeps its multiplier in the user rate-limit tier.
  const max = { oauthAccount: { accountType: 'max', organizationType: 'claude_max', userRateLimitTier: 'default_claude_max_20x' } }
  assert.equal(accountPlanDetailFromOauth(max).rate_limit_tier, 'default_claude_max_20x')
})
