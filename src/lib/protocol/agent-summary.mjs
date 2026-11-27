/**
 * Legacy compatibility hook for agent-summary requests.
 *
 * Summary detection previously inspected Claude Code prompt text and used a
 * forged client identity to select a separate session. Native CLI sessions
 * are now explicit slot state, so the gateway does not infer this mode.
 */
export function agentSummarySession() {
  return null
}
