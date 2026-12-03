//go:build darwin || linux

package agenttui

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func tokenCount(last, total string) string {
	return `{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":` + last + `,"total_token_usage":` + total + `},"rate_limits":{"primary":{"used_percent":3}}}}` + "\n"
}

const (
	call1  = `{"input_tokens":9000,"cached_input_tokens":0,"output_tokens":20,"reasoning_output_tokens":0}`
	total1 = `{"input_tokens":9000,"cached_input_tokens":0,"output_tokens":20,"reasoning_output_tokens":0}`
	call2  = `{"input_tokens":9100,"cached_input_tokens":8960,"output_tokens":30,"reasoning_output_tokens":10}`
	total2 = `{"input_tokens":18100,"cached_input_tokens":8960,"output_tokens":50,"reasoning_output_tokens":10}`
	call3  = `{"input_tokens":9200,"cached_input_tokens":9088,"output_tokens":5,"reasoning_output_tokens":0}`
	total3 = `{"input_tokens":27300,"cached_input_tokens":18048,"output_tokens":55,"reasoning_output_tokens":10}`
)

func turnLines(body string) string {
	return `{"type":"event_msg","payload":{"type":"task_started"}}` + "\n" + body +
		`{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"done"}}` + "\n"
}

// Codex writes a token_count each time its rate-limit readings move (an
// error's response headers before a retry) carrying the last call's usage
// again: dev 2026-12-03, a turn retried at capacity read the previous turn's
// 97k tokens a second time.
func TestCodexCountsACallOnceWhenItsRateLimitsMove(t *testing.T) {
	home := t.TempDir()
	c, _ := codexAt(t, home, codexThread)
	file := c.file
	appendTo := func(s string) {
		t.Helper()
		f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err := f.WriteString(s); err != nil {
			t.Fatal(err)
		}
	}
	appendTo(turnLines(tokenCount(call1, total1)))

	// the next turn: a retry's rate-limit reading, then its one call
	m := c.mark("next")
	if m.codexTotal == nil || m.codexTotal.Input != 9000 {
		t.Fatalf("the turn begins at the session's total: %+v", m.codexTotal)
	}
	appendTo(turnLines(tokenCount(call1, total1) + tokenCount(call2, total2)))
	res, err := c.outcome(m, "next", 0)
	if err != nil || res == nil {
		t.Fatalf("res=%+v err=%v", res, err)
	}
	if res.input != 140 || res.cacheRead != 8960 || res.output != 30 || len(res.calls) != 1 || res.usageCalls() != nil {
		t.Fatalf("one call: in=%d cache=%d out=%d calls=%v", res.input, res.cacheRead, res.output, res.calls)
	}

	// a turn of two calls with a retry between them
	m = c.mark("two")
	if m.codexTotal == nil || m.codexTotal.Input != 18100 {
		t.Fatalf("total %+v", m.codexTotal)
	}
	appendTo(turnLines(tokenCount(call2, total2) + tokenCount(call3, total3) + tokenCount(call3, total3)))
	res, _ = c.outcome(m, "two", 0)
	if res == nil || res.input != 112 || res.cacheRead != 9088 || res.output != 5 {
		t.Fatalf("res=%+v", res)
	}
}

func TestCodexTurnOfManyCallsListsThem(t *testing.T) {
	lines := turnLines(tokenCount(call1, total1) + tokenCount(call2, total2) + tokenCount(call3, total3))
	res := readCodexTurnAfter(strings.NewReader(lines), 0, nil)
	if res == nil || res.input != 9000+140+112 || res.cacheRead != 8960+9088 || res.output != 55 {
		t.Fatalf("res=%+v", res)
	}
	got := res.usageCalls()
	want := [][3]int64{{9000, 0, 20}, {140, 8960, 30}, {112, 9088, 5}}
	if len(got) != len(want) {
		t.Fatalf("calls %v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("calls %v", got)
		}
	}
	// a rollout without totals (an older Codex) counts every token_count
	old := `{"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":` + call1 + `}}}` + "\n"
	if res := readCodexTurn(strings.NewReader(turnLines(old+old)), 0); res == nil || res.input != 18000 {
		t.Fatalf("res=%+v", res)
	}
}

func TestAgyTurnListsItsCalls(t *testing.T) {
	rows := []agyRow{
		{Type: "PLANNER_RESPONSE", Input: "150000", CacheRead: "60000", Output: "40"},
		{Type: "PLANNER_RESPONSE", Content: "the answer", Input: "1000", CacheRead: "210000", Output: "300"},
		{Type: "PLANNER_RESPONSE", Content: "the answer"},
	}
	res := agyTurn(rows, 2*time.Second)
	if res == nil || len(res.calls) != 2 || res.usageCalls()[1] != [3]int64{1000, 210000, 300} {
		t.Fatalf("res=%+v", res)
	}
}

func TestCodexEffortForTheModel(t *testing.T) {
	home := t.TempDir()
	writeFile(t, filepath.Join(home, "models_cache.json"), `{"models":[
		{"slug":"gpt-full","supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"},{"effort":"max"},{"effort":"ultra"}]},
		{"slug":"gpt-luna","supported_reasoning_levels":[{"effort":"low"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"},{"effort":"max"}]},
		{"slug":"gpt-mid","supported_reasoning_levels":[{"effort":"medium"},{"effort":"high"}]}]}`)
	for _, tc := range []struct{ model, effort, want string }{
		{"gpt-full", "ultra", "ultra"},
		{"gpt-luna", "ultra", "max"},
		{"gpt-luna", "high", "high"},
		{"gpt-mid", "low", "medium"},
		{"gpt-mid", "max", "high"},
		{"gpt-unlisted", "ultra", "ultra"},
		{"gpt-full", "", ""},
	} {
		if got := codexModelEffort(home, tc.model, tc.effort); got != tc.want {
			t.Fatalf("%s at %q: %q, want %q", tc.model, tc.effort, got, tc.want)
		}
	}
	if got := codexModelEffort(t.TempDir(), "gpt-luna", "ultra"); got != "ultra" {
		t.Fatalf("no model list: as asked, got %q", got)
	}
	if codexEffort("ultra") != "ultra" || codexEffort("max") != "max" || agyEffort("ultra") != "max" {
		t.Fatal("levels above xhigh")
	}
}
