/**
 * Shared public OAuth protocol constants. OAuth exchange and refresh run in
 * the open worker attached to each slot; this module only describes the
 * login/refresh contract.
 *
 * This module stays a leaf to avoid the vm-identity cycle (oauth-contract →
 * vm-identity → oauth-credentials → oauth-identity → oauth-contract). Login
 * transport headers are defined by the native CLI/auth flow, not synthesized
 * by the gateway.
 */
export const CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
export const REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'
export const CAI_AUTHORIZE_URL = 'https://claude.com/cai/oauth/authorize'
export const PLATFORM = 'https://platform.claude.com'
export const TOKEN_URL = `${PLATFORM}/v1/oauth/token`
export const FULL_OAUTH_SCOPE =
  'user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload'
/**
 * `claude setup-token` authorizes with `inferenceOnly: true`, so the mint asks
 * for this one scope — not the full login set (see the CLI's `buildAuthUrl`).
 */
export const INFERENCE_ONLY_SCOPE = 'user:inference'
/** `expiresIn: 365 * 24 * 60 * 60` in the CLI's setup-token mode: a one-year inference token. */
export const SETUP_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60
/** Per-request ceiling for every exchange hop; one slow hop must not time out the flow. */
export const OAUTH_REQUEST_TIMEOUT_MS = 60_000
