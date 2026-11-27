/**
 * Claude Code family gating is intentionally disabled for the native connector.
 * The slot launches the official CLI directly, so the gateway must not inspect
 * or spoof client identity headers and system prompts.
 */
import { makeError, ErrorType, ErrorCode } from '../core/errors.mjs'

export function claudeCodeOnlyFromRouting() {
  return false
}

export function hasClaudeCodeClientHeaders() {
  return false
}

export function isClaudeDesktopConnectionProbe() {
  return false
}

export function isClaudeCodeFamilyRequest() {
  return false
}

export function claudeCodeOnlyError() {
  return makeError({
    type: ErrorType.PERMISSION,
    code: ErrorCode.CLAUDE_CODE_ONLY,
    message: 'Claude Code identity gating is not available on the native connector.',
    status: 403,
  })
}
