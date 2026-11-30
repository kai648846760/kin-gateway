package driver

import (
	"errors"
	"strings"
	"testing"

	"github.com/kai648846760/kin-gateway/worker/internal/agenttui"
)

// An error a slot returns must name the CLI actually behind it: a Codex or
// agy slot must never report that Claude Code failed.
func TestSlotErrorsNameTheirOwnCLI(t *testing.T) {
	cases := []struct{ agent, want string }{
		{"", "Claude Code"},
		{agenttui.AgentCodex, "Codex"},
		{agenttui.AgentAgy, "agy"},
	}
	for _, c := range cases {
		payload := map[string]any{"messages": []any{map[string]any{
			"role":    "user",
			"content": []any{map[string]any{"type": "search_result"}},
		}}}
		if _, err := cliInput(payload, cliName(c.agent)); err == nil || !strings.Contains(err.Error(), c.want+" does not support content block type") {
			t.Fatalf("%q: content error = %v", c.agent, err)
		}
		s := &cliSession{agent: c.agent}
		if got := s.cliName(); got != c.want {
			t.Fatalf("%q: cliName = %q", c.agent, got)
		}
		if got := s.cliResultError(map[string]any{}).Error(); got != c.want+" reported an error" {
			t.Fatalf("%q: result error = %q", c.agent, got)
		}
		s.setErr(errors.New("boom"))
		if got := s.processError().Error(); !strings.HasPrefix(got, c.want+" exited") {
			t.Fatalf("%q: process error = %q", c.agent, got)
		}
		stale := &staleTurnError{cli: s.cliName()}
		if !strings.HasPrefix(stale.Error(), c.want+" is answering") || !errors.Is(stale, errStaleTurn) {
			t.Fatalf("%q: stale turn = %v", c.agent, stale)
		}
	}
}
