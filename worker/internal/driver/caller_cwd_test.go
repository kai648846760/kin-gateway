package driver

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeHelpCLI answers --help with a help text that names the optional flags,
// records its argv, and says which directory it was started in.
const fakeHelpCLI = `#!/bin/sh
case "$1" in
  --help)
    echo "  --system-prompt-snapshot <on|off>  Record the system prompt once per conversation"
    echo "  --append-system-prompt-file <path>"
    exit 0
    ;;
esac
: > "$CLAUDE_CONFIG_DIR/test-args"
: > "$CLAUDE_CONFIG_DIR/test-cwd"
pwd >> "$CLAUDE_CONFIG_DIR/test-cwd"
for arg in "$@"; do printf '%s\n' "$arg" >> "$CLAUDE_CONFIG_DIR/test-args"; done
while IFS= read -r line; do
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-test","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"ok","model":"claude-test"}'
done
`

// A caller that changes its system text between turns must be answered with the
// text it just sent: the prompt is rendered per request, never recorded on the
// first one and replayed on --resume.
func TestTheSystemPromptIsNotSnapshotted(t *testing.T) {
	server, configDir := promptTestServer(t, fakeHelpCLI)
	result := systemMessage(t, server, "snapshot", "Answer with precision.")
	if result.code != http.StatusOK {
		t.Fatalf("status=%d body=%s", result.code, result.body)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--system-prompt-snapshot\noff\n") {
		t.Fatalf("the prompt must be rendered per request: %q", args)
	}
}

// A CLI that does not know the flag must not be started with it (an unknown
// flag makes it exit instead of answering).
func TestAnOlderCLIIsNotGivenTheSnapshotFlag(t *testing.T) {
	server, configDir := promptTestServer(t, fakePromptFileCLI)
	result := systemMessage(t, server, "old-cli", "Answer with precision.")
	if result.code != http.StatusOK {
		t.Fatalf("status=%d body=%s", result.code, result.body)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(args), "--system-prompt-snapshot") {
		t.Fatalf("an unsupported flag must not be passed: %q", args)
	}
}

// The CLI runs in the caller's own directory when the slot has that path, and
// its system prompt says which directory is the caller's.
func TestTheCLIRunsInTheCallersDirectory(t *testing.T) {
	server, configDir := promptTestServer(t, fakeHelpCLI)
	callerDir := filepath.Join(filepath.Dir(configDir), "caller-project")
	if err := os.MkdirAll(callerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	recorder := callMessages(t, server, map[string]any{
		"caller_cwd": callerDir,
		"body": map[string]any{
			"model":    "claude-test",
			"system":   "Answer with precision.",
			"messages": []any{map[string]any{"role": "user", "content": "hello"}},
		},
		"request_id": "r-cwd", "session_id": "cwd", "stream": false,
	})
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	cwd, err := os.ReadFile(filepath.Join(configDir, "test-cwd"))
	if err != nil {
		t.Fatal(err)
	}
	// macOS temp dirs are symlinked (/var → /private/var); compare the tail.
	if !strings.HasSuffix(strings.TrimSpace(string(cwd)), filepath.Base(callerDir)) {
		t.Fatalf("the CLI must run in the caller's directory, ran in %q", cwd)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "run on the caller's machine") {
		t.Fatalf("the prompt must say whose machine the tools run on: %q", args)
	}
	if !strings.Contains(string(args), filepath.Base(callerDir)) {
		t.Fatalf("the prompt must name the caller's directory: %q", args)
	}
}

// Claude Code states its directory on the first turn only. A later turn that
// does not repeat it keeps the conversation where it was — the session is not
// restarted with a different system prompt and the CLI does not move home.
func TestALaterTurnKeepsTheDirectoryItWasStartedWith(t *testing.T) {
	server, configDir := promptTestServer(t, fakeHelpCLI)
	callerDir := filepath.Join(filepath.Dir(configDir), "caller-project")
	if err := os.MkdirAll(callerDir, 0o700); err != nil {
		t.Fatal(err)
	}
	first := callMessages(t, server, map[string]any{
		"caller_cwd": callerDir,
		"body": map[string]any{
			"model":    "claude-test",
			"system":   "Answer with precision.",
			"messages": []any{map[string]any{"role": "user", "content": "hello"}},
		},
		"request_id": "r-cwd-1", "session_id": "cwd-memory", "stream": false,
	})
	if first.Code != http.StatusOK {
		t.Fatalf("first turn: status=%d body=%s", first.Code, first.Body.String())
	}
	second := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model":  "claude-test",
			"system": "Answer with precision.",
			"messages": []any{
				map[string]any{"role": "user", "content": "hello"},
				map[string]any{"role": "assistant", "content": "ok"},
				map[string]any{"role": "user", "content": "again"},
			},
		},
		"request_id": "r-cwd-2", "session_id": "cwd-memory", "stream": false,
	})
	if second.Code != http.StatusOK {
		t.Fatalf("second turn: status=%d body=%s", second.Code, second.Body.String())
	}
	cwd, err := os.ReadFile(filepath.Join(configDir, "test-cwd"))
	if err != nil {
		t.Fatal(err)
	}
	if starts := strings.Count(string(cwd), "\n"); starts != 1 {
		t.Fatalf("the conversation must keep its process and directory, starts=%d: %q", starts, cwd)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), filepath.Base(callerDir)) {
		t.Fatalf("the remembered directory must stay in the prompt: %q", args)
	}
}
