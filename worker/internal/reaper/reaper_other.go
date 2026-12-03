//go:build !linux

package reaper

const supported = false

// Sweep does nothing where there is no /proc.
func Sweep(int, map[int]bool) map[int]bool { return nil }
