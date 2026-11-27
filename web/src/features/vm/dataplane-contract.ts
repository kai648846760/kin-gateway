export type KernelDataplane = 'open'

export function kernelRouteLabel(
  _dataplane?: unknown,
  _legacyVersion?: unknown
): string {
  return 'claude code cli'
}

export function kernelRouteHint(
  _dataplane?: unknown,
  _legacyVersion?: unknown
): string {
  return '原生claude code 驱动方式'
}
