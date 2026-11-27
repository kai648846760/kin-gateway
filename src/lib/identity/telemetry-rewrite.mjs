/**
 * Intercept + rewrite official Claude telemetry bodies.
 * Call chain matches cc-bridge telemetry.rs + rewriter.rs:
 *   is_telemetry_path → fake 200 (auto on) / rewrite (if a body is forwarded)
 * Node never dials Anthropic; rewritten bodies are for the Go sidecar
 * and for stripping caller identity if a client hits these paths.
 */

export function isTelemetryPath() {
  return false
}

export function fakeMetricsEnabledResponse() {
  return { metrics_logging_enabled: false }
}

export function fakeTelemetryResponse() {
  return { accepted: false }
}

export function telemetryInterceptResponse(pathname) {
  const path = String(pathname || '')
  if (path.includes('metrics_enabled')) return fakeMetricsEnabledResponse()
  return fakeTelemetryResponse()
}
