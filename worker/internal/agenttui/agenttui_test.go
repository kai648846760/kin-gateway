//go:build darwin || linux

package agenttui

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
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

func TestMessagesBecomeTextAttachmentsAndReplayedTools(t *testing.T) {
	dir := t.TempDir()
	n := 0
	if s, _, err := turnInput(json.RawMessage(`"plain"`), dir, &n, viewFileRef); err != nil || s != "plain" {
		t.Fatal(s, err)
	}
	if s, _, err := turnInput(json.RawMessage(`[{"type":"text","text":"a"},{"type":"text","text":"b"}]`), dir, &n, viewFileRef); err != nil || s != "a\n\nb" {
		t.Fatal(s, err)
	}
	if _, _, err := turnInput(json.RawMessage(`[{"type":"image","source":{"type":"url","url":"https://x"}}]`), dir, &n, viewFileRef); err == nil {
		t.Fatal("an image by URL is refused, not dropped")
	}
	// Codex: an image is pasted as a path, not written into the text
	c := &codex{}
	png := `{"type":"image","source":{"type":"base64","media_type":"image/png","data":"iVBORw=="}}`
	s, files, err := turnInput(json.RawMessage(`[`+png+`,{"type":"text","text":"what is it"}]`), dir, &n, c.fileRef)
	if err != nil || s != "what is it" || len(c.pastes(files)) != 1 || !strings.HasSuffix(c.pastes(files)[0], ".png") {
		t.Fatalf("%q %v %v", s, files, err)
	}
	// a replayed history's tool call and result read as text
	s, _, err = turnInput(json.RawMessage(`[{"type":"tool_use","id":"t1","name":"mcp__kin__get_weather","input":{"city":"Paris"}},{"type":"tool_result","tool_use_id":"t1","content":"Sunny"}]`), dir, &n, viewFileRef)
	if err != nil || !strings.Contains(s, `get_weather {"city":"Paris"}`) || !strings.Contains(s, "Sunny") {
		t.Fatalf("%q %v", s, err)
	}
	if got := cleanPaste("a\r\nb\x1b[201~c\x07"); got != "a\nb[201~c" {
		t.Fatalf("%q", got)
	}
}

func TestTheGateDeniesEveryCall(t *testing.T) {
	var out bytes.Buffer
	if err := Gate(nil, strings.NewReader(`{"toolCall":{"name":"run_command","args":{}}}`), &out); err != nil {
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
		`projects."/w/x".trust_level="trusted"`, `model_reasoning_effort="max"`, "-m gpt-x", "be brief"} {
		if !strings.Contains(args, want) {
			t.Errorf("codex args lack %q: %s", want, args)
		}
	}
}

// A caller's system prompt can be larger than one argv element: execve caps
// one at 128 KiB, and Codex takes its instructions in argv. Past the limit they
// go to the workdir's AGENTS.md, which Codex reads as project instructions;
// the base instruction stays in argv.
func TestCodexKeepsALargeSystemPromptOutOfArgv(t *testing.T) {
	dir := t.TempDir()
	large := strings.Repeat("the caller's instructions. ", 8000) // ~210 KB
	workdir := filepath.Join(dir, "work")
	c := &codex{home: dir}
	if err := c.prepare(Spec{Workdir: workdir, System: large}); err != nil {
		t.Fatal(err)
	}
	if !c.callerInstructions {
		t.Fatal("a system prompt past the argv limit goes to AGENTS.md")
	}
	written, err := os.ReadFile(filepath.Join(workdir, "AGENTS.md"))
	if err != nil || string(written) != large+"\n" {
		t.Fatalf("AGENTS.md = %d bytes, err %v", len(written), err)
	}
	args := c.args(Spec{Workdir: workdir, System: large})
	for _, arg := range args {
		if len(arg) > codexInlineLimit {
			t.Fatalf("argv element of %d bytes: %.80s…", len(arg), arg)
		}
		if strings.Contains(arg, large[:200]) {
			t.Fatal("the system prompt must not be in argv")
		}
	}
	joined := strings.Join(args, " ")
	if !strings.Contains(joined, "project_doc_max_bytes=") || strings.Contains(joined, "project_doc_max_bytes=0") {
		t.Fatalf("Codex must be allowed to read the AGENTS.md: %s", joined)
	}
	if !strings.Contains(joined, "You are answering through an API") {
		t.Fatal("the base instruction stays a developer instruction")
	}

	// A system prompt that fits stays in argv, and no AGENTS.md is written.
	small := &codex{home: dir}
	xdir := filepath.Join(dir, "small")
	if err := small.prepare(Spec{Workdir: xdir, System: "be brief"}); err != nil {
		t.Fatal(err)
	}
	if small.callerInstructions {
		t.Fatal("a small system prompt needs no file")
	}
	if _, err := os.Stat(filepath.Join(xdir, "AGENTS.md")); err == nil {
		t.Fatal("no AGENTS.md for a small system prompt")
	}
	if !strings.Contains(strings.Join(small.args(Spec{Workdir: xdir, System: "be brief"}), " "), "be brief") {
		t.Fatal("a small system prompt is a developer instruction in argv")
	}
}

// agy's view_file is how an attached file reaches the model; the instructions
// must not tell it that no tools at all are left.
func TestAgyKeepsViewFileForAttachments(t *testing.T) {
	plain := agentInstructions(AgentAgy, "", false)
	if !strings.Contains(plain, "view_file") || !strings.Contains(plain, "no caller tools") {
		t.Fatalf("agy's instructions: %s", plain)
	}
	if withTools := agentInstructions(AgentAgy, "", true); !strings.Contains(withTools, "view_file") {
		t.Fatalf("agy with tools: %s", withTools)
	}
	codex := agentInstructions(AgentCodex, "", false)
	if strings.Contains(codex, "view_file") {
		t.Fatalf("Codex cannot open attachments and must not be told it can: %s", codex)
	}
}

func TestACodexTurnThatEndsWithAnErrorSaysWhy(t *testing.T) {
	lines := `{"type":"event_msg","payload":{"type":"task_started"}}
{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hi"}]}}
{"type":"event_msg","payload":{"type":"task_complete","last_agent_message":null,"error":{"message":"The 'gpt-5.5' model is not supported when using Codex with a ChatGPT account.","codex_error_info":"model_not_found"}}}
`
	res := readCodexTurn(strings.NewReader(lines), 0)
	if res == nil || res.errStatus != 400 || res.errCode != CodeModelNotSupported || !strings.Contains(res.errText, "not supported") {
		t.Fatalf("res=%+v", res)
	}
}

func TestAgyFirstRunScreensAreStepped(t *testing.T) {
	a := &agy{}
	theme := "  > terminal\n    [Next]\n  ↑/↓ Navigate · enter Confirm"
	terms := func(row, buttons string) string {
		return "Terms of Service & Data Use\n" + row + " Yes, I agree to help improve Antigravity CLI by allowing\n" + buttons + "\n   Toggle"
	}
	cases := []struct{ screen, keys string }{
		{theme, "\r"},
		{terms("  > [x]", "    [Previous]      [Done]"), "\r"},
		{terms("  > [ ]", "    [Previous]      [Done]"), "\x1b[B"},
		{terms("    [ ]", "  >  Previous       [Done]"), "\x1b[C"},
		{terms("    [ ]", "    [Previous]    >  Done"), "\r"},
	}
	for i, c := range cases {
		keys, err := a.startup(c.screen)
		if err != nil || keys != c.keys {
			t.Errorf("case %d: keys %q err %v, want %q", i, keys, err, c.keys)
		}
	}
	if _, err := a.startup("Welcome to the Antigravity CLI. You are currently not signed in."); err == nil {
		t.Error("not signed in must be an error")
	}
}

func TestACodexMessageWithImagesIsStillFound(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rollout-x.jsonl")
	line := `{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<image name=[Image #1]>"},{"type":"input_text","text":"[Image #1] What color is it?"}]}}` + "\n"
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	if !rolloutHasUserText(path, snip("What color is it?")) {
		t.Fatal("the message after its image marks is the conversation's")
	}
}
