/**
 * Compatibility surface for the old inbound-gate module name.
 *
 * The gate itself lives in `cc-family.mjs`: it reads the request (headers,
 * body, billing block) and answers one verdict; it never rewrites anything.
 * These exports keep old callers working and point them at that module.
 */
export {
  classifyInboundFamily as isClaudeCodeFamilyRequest,
  claudeCodeOnlyError,
  claudeCodeOnlyFromRouting,
  detectProxiedOfficialCcFromRouting,
  isClaudeDesktopConnectionProbe,
  isClaudeDesktopRequest,
} from './cc-family.mjs'

import { verifyClaudeCodeHeaders } from './cc-family.mjs'

/** The direct Claude Code header bundle, without the body checks. */
export function hasClaudeCodeClientHeaders(headers = {}, { requireCodeBeta = true } = {}) {
  return verifyClaudeCodeHeaders(headers, { requireCodeBeta }).ok
}
