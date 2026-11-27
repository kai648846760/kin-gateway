/**
 * Read-only connection reference for Settings → Protocol.
 *
 * Inference is executed by the native Claude CLI in each isolated slot. The
 * control plane therefore exposes only the connector lifecycle and stream
 * formats; it does not return a synthetic provider User-Agent, billing/CCH
 * headers, beta set, or persona preset.
 */
export function buildOutboundProfile() {
  return {
    connector: 'native-claude-cli',
    transport: 'slot-local-stdio',
    input_format: 'stream-json',
    output_format: 'stream-json',
    credentials: 'slot-local',
    session: 'slot-scoped-resume',
  }
}
