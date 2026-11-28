package driver

import "testing"

// Claude Code's interactive mode takes no apply_flag_settings: a conversation
// moving to another effort level, or between -p and the interactive mode, gets
// a new process on the same transcript instead of an in-place change.
func TestInteractiveSessionsRestartOnEffortOrModeChange(t *testing.T) {
	live := &cliSession{effort: "high", interactive: true}
	if !live.matches(sessionOptions{effort: "high", interactive: true}) {
		t.Fatal("same mode and level must reuse the process")
	}
	if live.matches(sessionOptions{effort: "low", interactive: true}) {
		t.Fatal("an interactive process cannot move its effort in place")
	}
	if live.matches(sessionOptions{effort: "high"}) {
		t.Fatal("a -p request must not reuse an interactive process")
	}
	print := &cliSession{effort: "high"}
	if !print.matches(sessionOptions{effort: "low"}) {
		t.Fatal("-p moves the level in place (apply_flag_settings)")
	}
	if print.matches(sessionOptions{effort: "high", interactive: true}) {
		t.Fatal("an interactive request must not reuse a -p process")
	}
}
