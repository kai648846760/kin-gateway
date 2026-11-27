/** Identity fields copied from an imported OAuth credential document. */

function firstText(...values) {
  for (const value of values) {
    const text = String(value || '').trim()
    if (text) return text
  }
  return null
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function nestedAccount(value) {
  const source = asObject(value)
  return asObject(source.oauthAccount || source.oauth_account || source.account)
}

const PLAN_ALIASES = new Map([
  ['free', 'free'],
  ['free_workspace', 'free'],
  ['guest', 'free'],
  ['pro', 'pro'],
  ['prolite', 'pro'],
  ['claude_pro', 'pro'],
  ['max', 'max'],
  ['claude_max', 'max'],
  ['team', 'team'],
  ['business', 'team'],
  ['self_serve_business_prolite', 'team'],
  ['self_serve_business_usage_based', 'team'],
  ['enterprise', 'enterprise'],
  ['enterprise_cbp_automation', 'enterprise'],
  ['enterprise_cbp_usage_based', 'enterprise'],
])

function planFromValue(value) {
  const raw = String(value || '').trim().toLowerCase()
  if (!raw) return null
  const direct = PLAN_ALIASES.get(raw)
  if (direct) return direct
  if (
    /(?:^|[_-])claude[_-]?max(?:[_-]|$)/.test(raw) ||
    /(?:^|[_-])max(?:[_-]?(?:5|20)x?|[_-]|$)/.test(raw) ||
    /\bmax\s*(?:5x|20x)\b/.test(raw)
  )
    return 'max'
  if (/(?:^|[_-])claude[_-]?pro(?:[_-]|$)/.test(raw)) return 'pro'
  if (/enterprise/.test(raw)) return 'enterprise'
  if (/business|team/.test(raw)) return 'team'
  if (/\bpro\b/.test(raw)) return 'pro'
  if (/\bfree\b|guest/.test(raw)) return 'free'
  return null
}

/**
 * Read the account package only for display. It never participates in
 * scheduling, quota gates, billing or feature authorization.
 */
export function accountPlanFromOauth(raw = {}) {
  const value = asObject(raw)
  const account = asObject(value.account)
  const organization = asObject(value.organization)
  const profile = asObject(value.profile)
  const oauthAccount = nestedAccount(value)
  const subscription = asObject(value.subscription || value.entitlement || value.entitlements)
  const candidates = [
    [value.account_tier, 'profile'],
    [value.accountTier, 'profile'],
    [value.subscription_type, 'profile'],
    [value.subscriptionType, 'profile'],
    [value.plan_type, 'profile'],
    [value.plan, 'profile'],
    [account.plan, 'profile'],
    [account.plan_type, 'profile'],
    [account.subscription_type, 'profile'],
    [organization.plan, 'profile'],
    [organization.plan_type, 'profile'],
    [organization.organization_type, 'profile'],
    [profile.plan, 'profile'],
    [profile.plan_type, 'profile'],
    [profile.subscription_type, 'profile'],
    [profile.accountTier, 'profile'],
    [profile.subscriptionType, 'profile'],
    [profile.rateLimitTier, 'profile'],
    [oauthAccount.plan, 'profile'],
    [oauthAccount.plan_type, 'profile'],
    [oauthAccount.planType, 'profile'],
    [oauthAccount.accountTier, 'profile'],
    [oauthAccount.account_tier, 'profile'],
    [oauthAccount.subscriptionType, 'profile'],
    [oauthAccount.subscription_type, 'profile'],
    // Claude Code's `.claude.json` has no subscriptionType. A Team seat reports accountType "max"
    // next to organizationType "claude_team", so the organization decides before accountType.
    [oauthAccount.organizationType, 'profile'],
    [oauthAccount.organization_type, 'profile'],
    [oauthAccount.seatTier, 'profile'],
    [oauthAccount.seat_tier, 'profile'],
    [oauthAccount.accountType, 'profile'],
    [oauthAccount.account_type, 'profile'],
    [oauthAccount.rateLimitTier, 'profile'],
    [oauthAccount.rate_limit_tier, 'profile'],
    [subscription.type, 'profile'],
    [subscription.plan, 'profile'],
    [subscription.tier, 'profile'],
    [value.rate_limit_tier, 'profile'],
    [value.rateLimitTier, 'profile'],
    [organization.rate_limit_tier, 'profile'],
    [profile.rate_limit_tier, 'profile'],
  ]
  for (const [candidate, source] of candidates) {
    const plan = planFromValue(candidate)
    if (plan) return { account_tier: plan, account_tier_source: source }
  }
  return { account_tier: null, account_tier_source: null }
}

/**
 * Plan details the official CLI keeps next to the plan: Team/Enterprise seat, the caller's role in
 * the organization, and the rate-limit tier (Max 5x / 20x). Display only, like the plan itself.
 */
export function accountPlanDetailFromOauth(raw = {}) {
  const value = asObject(raw)
  const oauthAccount = nestedAccount(value)
  const pick = (...keys) => firstText(...keys.flatMap((key) => [value[key], oauthAccount[key]]))
  return {
    seat_tier: pick('seat_tier', 'seatTier'),
    organization_type: pick('organization_type', 'organizationType'),
    organization_role: pick('organization_role', 'organizationRole'),
    organization_name: pick('organization_name', 'organizationName'),
    rate_limit_tier: pick('rate_limit_tier', 'userRateLimitTier', 'rateLimitTier', 'organizationRateLimitTier'),
    billing_type: pick('billing_type', 'billingType'),
  }
}

export const PLAN_DETAIL_FIELDS = Object.freeze([
  'seat_tier',
  'organization_type',
  'organization_role',
  'organization_name',
  'rate_limit_tier',
  'billing_type',
])

export function flattenOauthIdentity(raw = {}) {
  const value = asObject(raw)
  const account = asObject(value.account)
  const organization = asObject(value.organization)
  const oauthAccount = nestedAccount(value)
  const profile = asObject(value.profile)
  const plan = accountPlanFromOauth(value)
  return {
    email: firstText(
      value.email,
      value.email_address,
      value.emailAddress,
      account.email_address,
      account.email,
      account.emailAddress,
      oauthAccount.account_email,
      oauthAccount.email,
      oauthAccount.emailAddress,
      oauthAccount.email_address,
      profile.emailAddress,
      profile.email_address,
      profile.email,
    ),
    account_uuid: firstText(
      value.account_uuid,
      value.accountUuid,
      account.uuid,
      account.account_uuid,
      account.accountUuid,
      oauthAccount.uuid,
      oauthAccount.account_uuid,
      oauthAccount.accountUuid,
      oauthAccount.account_uuid,
      profile.account_uuid,
      profile.accountUuid,
    ),
    org_uuid: firstText(
      value.org_uuid,
      value.orgUuid,
      value.organization_uuid,
      organization.uuid,
      organization.org_uuid,
      organization.organization_uuid,
      organization.organizationUuid,
      oauthAccount.organizationUuid,
      oauthAccount.orgUuid,
      oauthAccount.organization_uuid,
      profile.organization_uuid,
      profile.organizationUuid,
      profile.orgUuid,
    ),
    ...accountPlanDetailFromOauth(value),
    account_tier: plan.account_tier,
    account_tier_source: plan.account_tier_source,
  }
}

export function oauthIdentityComplete(identity = {}) {
  return !!(identity.email && identity.account_uuid && identity.org_uuid)
}

/** Copy only stable identity fields; account or billing metadata is ignored. */
export function applyOauthIdentity(credential = {}, identity = {}) {
  const next = { ...credential }
  if (identity.email) {
    next.email = identity.email
    next.email_address = identity.email
  }
  if (identity.account_uuid) next.account_uuid = identity.account_uuid
  if (identity.org_uuid) next.org_uuid = identity.org_uuid
  for (const key of PLAN_DETAIL_FIELDS) {
    if (identity[key]) next[key] = identity[key]
  }
  if (identity.account_tier) next.account_tier = identity.account_tier
  if (identity.account_tier_source) next.account_tier_source = identity.account_tier_source
  return next
}

/** Enrich only from fields already present in the imported credential. */
export function enrichOauthIdentity(credential) {
  return applyOauthIdentity(credential, flattenOauthIdentity(credential))
}
