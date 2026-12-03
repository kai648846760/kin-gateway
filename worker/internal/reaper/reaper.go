// Package reaper waits for the orphans a slot's worker inherits as its
// container's first process. A slot container runs `kin-worker serve` as PID
// 1 with no init: a process whose parent exits first (Codex's code-mode
// helper, the MCP helper of a CLI that was stopped, a Claude Code child) is
// handed to PID 1, and nobody waited for it. Each such zombie keeps a PID of
// the container's pids limit (256 on a 1 GiB Codex slot) until the slot
// restarts.
package reaper

import (
	"context"
	"os"
	"time"
)

// Interval is how often the worker looks for zombies. A zombie is waited for
// once it has been one for a whole interval: the worker's own children are
// waited for by whoever started them (os/exec) the moment they exit, and
// waiting for one of those here would take its exit status from them.
const Interval = 30 * time.Second

// Start reaps the process's long-lived zombie children until ctx ends, when
// the process is its PID namespace's first one (it does nothing otherwise).
func Start(ctx context.Context) {
	if os.Getpid() != 1 || !supported {
		return
	}
	go func() {
		t := time.NewTicker(Interval)
		defer t.Stop()
		var seen map[int]bool
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				seen = Sweep(os.Getpid(), seen)
			}
		}
	}()
}
