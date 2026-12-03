package driver

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestThinkingOptionsFollowTheUpstreamRules(t *testing.T) {
	msgs := []any{map[string]any{"role": "user", "content": "hi"}}
	cases := []struct {
		name     string
		payload  map[string]any
		effort   string
		thinkOff bool
	}{
		{"no thinking, no effort", map[string]any{"messages": msgs}, "", false},
		{"thinking disabled", map[string]any{"thinking": map[string]any{"type": "disabled"}, "messages": msgs}, "", true},
		{"sonnet 5.5 between_tools is off", map[string]any{"thinking": map[string]any{"type": "between_tools"}, "messages": msgs}, "", true},
		{"disabled ignores output_config", map[string]any{"thinking": map[string]any{"type": "disabled"}, "output_config": map[string]any{"effort": "high"}, "messages": msgs}, "", true},
		{"budget low", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 2048}, "messages": msgs}, "low", false},
		{"budget medium", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 10000}, "messages": msgs}, "medium", false},
		{"budget high", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 20000}, "messages": msgs}, "high", false},
		{"budget xhigh", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 31999}, "messages": msgs}, "xhigh", false},
		{"adaptive with output_config", map[string]any{"thinking": map[string]any{"type": "adaptive"}, "output_config": map[string]any{"effort": "max"}, "messages": msgs}, "max", false},
		{"output_config beats budget", map[string]any{"thinking": map[string]any{"type": "enabled", "budget_tokens": 31999}, "output_config": map[string]any{"effort": "high"}, "messages": msgs}, "high", false},
		{"turn effort in a system message", map[string]any{"thinking": map[string]any{"type": "adaptive"}, "messages": append(append([]any{}, msgs...), map[string]any{"role": "system", "content": []any{}, "output_config": map[string]any{"effort": "low"}})}, "low", false},
		{"effort without thinking (title request)", map[string]any{"output_config": map[string]any{"effort": "medium"}, "messages": msgs}, "medium", false},
		{"minimal maps to low", map[string]any{"output_config": map[string]any{"effort": "minimal"}, "messages": msgs}, "low", false},
		{"ultra maps to max", map[string]any{"output_config": map[string]any{"effort": "ultra"}, "messages": msgs}, "max", false},
		{"unknown level ignored", map[string]any{"output_config": map[string]any{"effort": "turbo"}, "messages": msgs}, "", false},
		{"auto mode classifier asked at low", map[string]any{
			"system":        "Classify the action. <block>rules</block>",
			"output_config": map[string]any{"effort": "high"},
			"messages":      []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "<transcript>ls</transcript>"}}}},
		}, "low", false},
	}
	for _, c := range cases {
		effort, thinkOff := thinkingOptions(c.payload)
		if effort != c.effort || thinkOff != c.thinkOff {
			t.Errorf("%s: effort=%q thinkOff=%v, want %q %v", c.name, effort, thinkOff, c.effort, c.thinkOff)
		}
	}
	if got := strings.Join(thinkingArgs("high", false, "summarized"), " "); got != "--effort high --thinking-display summarized" {
		t.Fatalf("args=%q", got)
	}
	if got := strings.Join(thinkingArgs("", true, "summarized"), " "); got != "--thinking disabled" {
		t.Fatalf("thinking off takes no display: args=%q", got)
	}
	// The display policy applies without an effort level too.
	if got := strings.Join(thinkingArgs("", false, "summarized"), " "); got != "--thinking-display summarized" {
		t.Fatalf("args=%q", got)
	}
	if got := strings.Join(thinkingArgs("low", false, ""), " "); got != "--effort low" {
		t.Fatalf("passthrough without a caller display leaves the CLI default: args=%q", got)
	}
}

// Codex's levels go on past max to ultra: a Codex or Antigravity session is
// asked for ultra as the caller named it (each agent clamps it to what the
// model offers); Claude Code's sessions still take max.
func TestAgentSessionsKeepUltra(t *testing.T) {
	msgs := []any{map[string]any{"role": "user", "content": "hi"}}
	for _, c := range []struct {
		level, want string
	}{{"ultra", "ultra"}, {" ULTRA ", "ultra"}, {"max", ""}, {"high", ""}, {"", ""}} {
		payload := map[string]any{"thinking": map[string]any{"type": "adaptive"}, "output_config": map[string]any{"effort": c.level}, "messages": msgs}
		if got := agentEffort(payload); got != c.want {
			t.Errorf("%q: agentEffort=%q, want %q", c.level, got, c.want)
		}
	}
	if agentEffort(map[string]any{"messages": msgs}) != "" {
		t.Fatal("no output_config: thinkingOptions' level")
	}
}

func TestThinkingDisplayPolicy(t *testing.T) {
	asked := map[string]any{"thinking": map[string]any{"type": "adaptive", "display": "omitted"}}
	if got := thinkingDisplayFor("summarized", asked); got != "summarized" {
		t.Fatalf("summarized policy overrides the caller: %q", got)
	}
	if got := thinkingDisplayFor("passthrough", asked); got != "omitted" {
		t.Fatalf("passthrough keeps the caller's display: %q", got)
	}
	if got := thinkingDisplayFor("passthrough", map[string]any{}); got != "" {
		t.Fatalf("passthrough without a display: %q", got)
	}
}

// fakeEffortCLI logs each start's argv and every stdin line, answers control
// requests as Claude Code does and replies to user turns.
const fakeEffortCLI = `#!/bin/sh
{ printf 'START'; for a in "$@"; do printf ' %s' "$a"; done; printf '\n'; } >> "$CLAUDE_CONFIG_DIR/starts"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$CLAUDE_CONFIG_DIR/stdin"
  case "$line" in
    *control_request*)
      printf '%s\n' '{"type":"control_response","response":{"subtype":"success","request_id":"x"}}'
      continue ;;
  esac
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
done
`

func TestEffortChangesInPlaceAndThinkingOffRestarts(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeEffortCLI)
	defer cleanup()
	turn := func(id string, extra map[string]any, history ...any) {
		t.Helper()
		messages := append([]any{map[string]any{"role": "user", "content": "first question"}}, history...)
		body := map[string]any{"model": "claude-test", "system": "Be brief.", "messages": messages}
		for key, value := range extra {
			body[key] = value
		}
		got := callMessages(t, server, map[string]any{"body": body, "request_id": id, "session_id": "effort-conv", "stream": false})
		if got.Code != http.StatusOK {
			t.Fatalf("%s: %d %s", id, got.Code, got.Body.String())
		}
	}
	more := func(n int) []any {
		var out []any
		for i := 0; i < n; i++ {
			out = append(out, map[string]any{"role": "assistant", "content": "ok"}, map[string]any{"role": "user", "content": "next"})
		}
		return out
	}
	adaptive := map[string]any{"type": "adaptive"}
	turn("e1", map[string]any{"thinking": adaptive, "output_config": map[string]any{"effort": "high"}})
	turn("e2", map[string]any{"thinking": adaptive, "output_config": map[string]any{"effort": "low"}}, more(1)...)
	turn("e3", map[string]any{"thinking": adaptive, "output_config": map[string]any{"effort": "low"}}, more(2)...)

	starts := readLines(t, filepath.Join(configDir, "starts"))
	if len(starts) != 1 {
		t.Fatalf("an effort change must not restart Claude Code, starts=%q", starts)
	}
	if !strings.Contains(starts[0], "--effort high --thinking-display summarized") || strings.Contains(starts[0], "--thinking disabled") {
		t.Fatalf("start args=%q", starts[0])
	}
	stdin := readLines(t, filepath.Join(configDir, "stdin"))
	controls := 0
	for index, line := range stdin {
		if !strings.Contains(line, "control_request") {
			continue
		}
		controls++
		var request map[string]any
		_ = json.Unmarshal([]byte(line), &request)
		settings := request["request"].(map[string]any)["settings"].(map[string]any)
		if request["request"].(map[string]any)["subtype"] != "apply_flag_settings" || settings["effortLevel"] != "low" {
			t.Fatalf("control request=%s", line)
		}
		if index+1 >= len(stdin) || !strings.Contains(stdin[index+1], `"type":"user"`) {
			t.Fatalf("the level must be set right before the turn it is for: %q", stdin)
		}
	}
	if controls != 1 {
		t.Fatalf("one level change, %d control requests: %q", controls, stdin)
	}

	// Thinking off is a start flag: the conversation resumes in a new process.
	turn("e4", map[string]any{"thinking": map[string]any{"type": "disabled"}}, more(3)...)
	starts = readLines(t, filepath.Join(configDir, "starts"))
	if len(starts) != 2 || !strings.Contains(starts[1], "--thinking disabled") || strings.Contains(starts[1], "--effort") {
		t.Fatalf("thinking off must restart with --thinking disabled: %q", starts)
	}
}

func TestToolResultsBeforeATrailingSystemMessage(t *testing.T) {
	results, _ := toolResults(map[string]any{"messages": []any{
		map[string]any{"role": "user", "content": "go"},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "tool_use", "id": "toolu_1", "name": "Read", "input": map[string]any{}}}},
		map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": "toolu_1", "content": "data"}}},
		map[string]any{"role": "system", "content": []any{}, "output_config": map[string]any{"effort": "high"}},
	}})
	if len(results) != 1 || results["toolu_1"].Content[0]["text"] != "data" {
		t.Fatalf("results=%v", results)
	}
}

func readLines(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimRight(string(data), "\n"), "\n")
}
