//go:build darwin || linux

package agenttui

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// A turn as codex-cli 0.172.0 writes it in its rollout (trimmed).
const codexTurn = `{"timestamp":"t","type":"event_msg","payload":{"type":"task_started"}}
{"timestamp":"t","type":"turn_context","payload":{"model":"gpt-test","cwd":"/w"}}
{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}}
{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"working on it"}]}}
{"timestamp":"t","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":120,"cached_input_tokens":100,"output_tokens":7,"reasoning_output_tokens":2}},"rate_limits":{"primary":{"used_percent":12.5,"window_minutes":300,"resets_at":4102444800},"secondary":{"used_percent":40,"window_minutes":10080,"resets_in_seconds":3600}}}}
{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"pong"}]}}
{"timestamp":"t","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":130,"cached_input_tokens":120,"output_tokens":3}}}}
{"timestamp":"t","type":"event_msg","payload":{"type":"task_complete","last_agent_message":"pong"}}
`

func TestReadsACodexTurnFromItsRollout(t *testing.T) {
	// not over until task_complete: a line not yet ended is not read
	half := codexTurn[:strings.Index(codexTurn, `{"timestamp":"t","type":"event_msg","payload":{"type":"task_complete"`)]
	if res := readCodexTurn(strings.NewReader(half), time.Hour); res != nil {
		t.Fatalf("a turn without task_complete is not over: %+v", res)
	}
	res := readCodexTurn(strings.NewReader(codexTurn), 0)
	if res == nil || res.errStatus != 0 {
		t.Fatalf("res=%+v", res)
	}
	if res.text != "pong" || res.model != "gpt-test" {
		t.Fatalf("the answer is task_complete's last message: %+v", res)
	}
	// OpenAI counts cached tokens inside input_tokens; Anthropic's usage does not
	if res.input != 30 || res.cacheRead != 220 || res.output != 10 {
		t.Fatalf("usage in=%d cache=%d out=%d", res.input, res.cacheRead, res.output)
	}
	if res.headers["x-codex-primary-used-percent"] != "12.5" || res.headers["x-codex-primary-window-minutes"] != "300" ||
		res.headers["x-codex-primary-reset-at"] != "4102444800" || res.headers["x-codex-secondary-reset-after-seconds"] != "3600" {
		t.Fatalf("rate-limit headers %v", res.headers)
	}
}

func TestACodexErrorEndsTheTurnOnceTheScreenSettles(t *testing.T) {
	lines := `{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"event_msg","payload":{"type":"error","message":"You've hit your usage limit. Try again later."}}
`
	if res := readCodexTurn(strings.NewReader(lines), 0); res != nil {
		t.Fatalf("an error is final once Codex is back at its prompt: %+v", res)
	}
	res := readCodexTurn(strings.NewReader(lines), 2*time.Second)
	if res == nil || res.errStatus != 429 || !strings.Contains(res.errText, "usage limit") {
		t.Fatalf("res=%+v", res)
	}
	if codexErrStatus("401 Unauthorized: token expired") != 401 || codexErrStatus("stream disconnected") != 502 {
		t.Fatal("error statuses")
	}
}

func TestReadsAnAgyTurnFromItsTranscript(t *testing.T) {
	rows := []agyRow{
		{Type: "USER_INPUT", Content: "<USER_REQUEST>\nhi\n</USER_REQUEST>"},
		{Type: "PLANNER_RESPONSE", Content: "", Input: "50", Output: "2", Model: "gemini-3.1-pro-low"},
		{Type: "PLANNER_RESPONSE", Content: "hello there", Input: "200", CacheRead: "800", Output: "12"},
	}
	if res := agyTurn(rows, 0); res != nil {
		t.Fatalf("not over while agy is in its turn: %+v", res)
	}
	res := agyTurn(rows, 2*time.Second)
	if res == nil || res.text != "hello there" || res.input != 250 || res.cacheRead != 800 || res.output != 14 || res.model != "gemini-3.1-pro-low" {
		t.Fatalf("res=%+v", res)
	}
}

func TestTextOnlyMessages(t *testing.T) {
	if s, err := textOf(json.RawMessage(`"plain"`)); err != nil || s != "plain" {
		t.Fatal(s, err)
	}
	if s, err := textOf(json.RawMessage(`[{"type":"text","text":"a"},{"type":"text","text":"b"}]`)); err != nil || s != "a\n\nb" {
		t.Fatal(s, err)
	}
	if _, err := textOf(json.RawMessage(`[{"type":"image","source":{}}]`)); err == nil {
		t.Fatal("an image is refused, not dropped")
	}
	if got := cleanPaste("a\r\nb\x1b[201~c\x07"); got != "a\nb[201~c" {
		t.Fatalf("%q", got)
	}
}

func TestTheGateDeniesEveryCall(t *testing.T) {
	var out bytes.Buffer
	if err := Gate(strings.NewReader(`{"toolCall":{"name":"run_command","args":{}}}`), &out); err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	if err := json.Unmarshal(out.Bytes(), &got); err != nil || got["decision"] != "deny" || !strings.Contains(got["reason"], "run_command") {
		t.Fatalf("%s %v", out.String(), err)
	}
}

func TestCodexRunsWithItsOwnToolsOff(t *testing.T) {
	c := &codex{}
	args := strings.Join(c.args(Spec{Workdir: "/w/x", System: "be brief", Effort: "max", Model: "gpt-x"}), " ")
	for _, want := range []string{`sandbox_mode="read-only"`, `approval_policy="never"`, "--disable shell_tool", "--disable unified_exec",
		`projects."/w/x".trust_level="trusted"`, `model_reasoning_effort="xhigh"`, "-m gpt-x", "be brief"} {
		if !strings.Contains(args, want) {
			t.Errorf("codex args lack %q: %s", want, args)
		}
	}
}
