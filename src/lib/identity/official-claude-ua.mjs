/**
 * Compatibility stubs for legacy callers.
 *
 * The gateway never identifies or impersonates Claude Code. The native
 * Claude CLI running inside each isolated slot owns its own User-Agent and
 * transport headers; API endpoint forwarding uses the caller/provider value.
 */

export const CLAUDE_CLI_UA_RE = /(?!)/

export function isOfficialClaudeUa() {
  return false
}

/** Leftover helper: family-looking UA that failed the official semver prefix. */
export function isUnofficialClaudeEntrypointUa() {
  return false
}
