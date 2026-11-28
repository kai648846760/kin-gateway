export type KernelDataplane = 'open'

export function kernelRouteLabel(
  _dataplane?: unknown,
  _legacyVersion?: unknown
): string {
  return 'Claude Code CLI'
}

export function kernelRouteHint(
  _dataplane?: unknown,
  _legacyVersion?: unknown
): string {
  return '原生claude code 驱动方式'
}
