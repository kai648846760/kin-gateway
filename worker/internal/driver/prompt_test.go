package driver

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

// fakePromptFileCLI records its argv so the test can see how a system prompt
// was handed to it.
const fakePromptFileCLI = `#!/bin/sh
: > "$CLAUDE_CONFIG_DIR/test-args"
prev=""
for arg in "$@"; do
  printf '%s\n' "$arg" >> "$CLAUDE_CONFIG_DIR/test-args"
  prev="$arg"
done
while IFS= read -r line; do
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-test","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"ok","model":"claude-test"}'
done
`

func promptTestServer(t *testing.T, cli string) (*Server, string) {
	t.Helper()
	dir := t.TempDir()
	configDir := filepath.Join(dir, ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	credentialPath := filepath.Join(configDir, "credentials.json")
	if err := os.WriteFile(credentialPath, []byte(`{"type":"oauth","claudeAiOauth":{"accessToken":"access","refreshToken":"refresh","expiresAt":4102444800000}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cliPath := filepath.Join(dir, "claude")
	if err := os.WriteFile(cliPath, []byte(cli), 0o700); err != nil {
		t.Fatal(err)
	}
	server, err := New(config.Config{
		VMID: "vm-01", SocketPath: filepath.Join(dir, "w.sock"), CredentialPath: credentialPath,
		ClaudeExecutable: cliPath, ClaudeConfigDir: configDir, InternalToken: "driver-token",
		EgressMode: "transparent", OAuthTokenURL: "https://platform.claude.com/v1/oauth/token",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stopTestSessions(server) })
	return server, configDir
}

func systemMessage(t *testing.T, server *Server, session, system string) *httpResult {
	t.Helper()
	recorder := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model": "claude-test", "system": system,
			"messages": []any{map[string]any{"role": "user", "content": "hello"}},
		},
		"request_id": "r-" + session, "session_id": session, "stream": false,
	})
	return &httpResult{code: recorder.Code, body: recorder.Body.String()}
}

type httpResult struct {
	code int
	body string
}

// A system prompt over Linux's 128 KiB argv limit used to fail the process
// start with E2BIG, which the control plane read as an upstream error and
// retried across the pool. It now goes to --append-system-prompt-file.
func TestLargeSystemPromptGoesToAFile(t *testing.T) {
	server, configDir := promptTestServer(t, fakePromptFileCLI)
	large := "You are a large agent.\n" + strings.Repeat("rule: always answer precisely.\n", 6000)
	if len(large) <= argvLimit {
		t.Fatalf("test prompt of %d bytes must exceed argvLimit %d", len(large), argvLimit)
	}
	result := systemMessage(t, server, "large-prompt", large)
	if result.code != http.StatusOK {
		t.Fatalf("status=%d body=%s", result.code, result.body)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(args), "--append-system-prompt\n") {
		t.Fatalf("a large prompt must not go on argv: %.200s", args)
	}
	if !strings.Contains(string(args), "--append-system-prompt-file\n") {
		t.Fatalf("expected --append-system-prompt-file: %.200s", args)
	}
	// The file is the CLI's while it starts and gone after (the process read
	// it); its argv named it under the slot's config directory.
	named := strings.SplitN(string(args), "--append-system-prompt-file\n", 2)
	if len(named) != 2 {
		t.Fatalf("prompt file not named on argv")
	}
	path := strings.SplitN(named[1], "\n", 2)[0]
	if !strings.HasPrefix(path, configDir+string(os.PathSeparator)) || !strings.HasSuffix(path, "system-prompt.txt") {
		t.Fatalf("prompt file path=%q", path)
	}
}

// A prompt that fits stays on argv, where the CLI has always taken it.
func TestSmallSystemPromptStaysOnArgv(t *testing.T) {
	server, configDir := promptTestServer(t, fakePromptFileCLI)
	result := systemMessage(t, server, "small-prompt", "Always answer with precision.")
	if result.code != http.StatusOK {
		t.Fatalf("status=%d body=%s", result.code, result.body)
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--append-system-prompt\nAlways answer with precision.") {
		t.Fatalf("small prompt missing from argv: %q", args)
	}
}

// A start that still fails with E2BIG is the request's fault, never the
// account's: it must not be retried across the pool.
func TestArgTooLongIsDetectedAndIsARequestError(t *testing.T) {
	if !isArgTooLong(&exec.ExitError{}) && isArgTooLong(nil) {
		t.Fatal("nil is never an arg-too-long failure")
	}
	if !isArgTooLong(errors.New("fork/exec /usr/local/bin/kin-worker: argument list too long")) {
		t.Fatal("the Linux E2BIG message must be recognised")
	}
	if isArgTooLong(errors.New("fork/exec: no such file or directory")) {
		t.Fatal("an unrelated start failure must not be read as E2BIG")
	}
	status, code, _ := driverError(&requestError{message: "start claude CLI: argument list too long"})
	if status != http.StatusBadRequest || code != "invalid_kernel_request" {
		t.Fatalf("status=%d code=%s", status, code)
	}
}

// The CLI reports an over-long prompt as a bare result error. It is the
// caller's request, answered as the API answers it, not a 502 that the control
// plane would retry on every slot.
func TestAPromptTooLongIsTheCallersRequest(t *testing.T) {
	status, code, message := driverError(errors.New("Prompt is too long"))
	if status != http.StatusBadRequest || code != "invalid_request_error" || message != "Prompt is too long" {
		t.Fatalf("status=%d code=%s message=%q", status, code, message)
	}
	status, code, _ = driverError(&cliAPIError{message: "Prompt is too long", status: http.StatusBadRequest})
	if status != http.StatusBadRequest || code != "invalid_request_error" {
		t.Fatalf("with the API status: status=%d code=%s", status, code)
	}
	status, code, _ = driverError(errors.New("Claude CLI exited: exit status 1"))
	if status != http.StatusBadGateway || code != "native_cli_error" {
		t.Fatalf("an unrelated CLI failure: status=%d code=%s", status, code)
	}
}

// A long reason in Chinese is cut whole: the panel showed "请\ufffd\ufffd".
func TestADriverErrorIsCutOnACharacter(t *testing.T) {
	long := strings.Repeat("a", maxErrorMessage-1) + "请检查代理"
	_, _, message := driverError(errors.New(long))
	if !utf8.ValidString(message) || message != strings.Repeat("a", maxErrorMessage-1) {
		t.Fatalf("message=%q", message)
	}
	_, _, message = driverError(errors.New(strings.Repeat("账号", maxErrorMessage)))
	if !utf8.ValidString(message) || len(message) > maxErrorMessage || len(message) < maxErrorMessage-2 {
		t.Fatalf("len=%d", len(message))
	}
	// agy's refusal keeps its advice whole
	why := "Antigravity 拒绝了该槽位的账号（Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.）：Google 按槽位出口 IP 判断地区，这个出口所在的国家/地区不在 Antigravity 开放范围内，请给该槽位换一个开放地区的代理"
	if _, _, message = driverError(errors.New(why)); message != why {
		t.Fatalf("message=%q", message)
	}
	if clipText("短", 300) != "短" || clipText("请", 1) != "" {
		t.Fatal("short text is kept; nothing whole fits in one byte")
	}
}

// Every process of a slot can be parked at a tool call at once; one whose
// caller never returned must not refuse every new request (the 529
// slot_busy outage). It is reclaimed once parkedLimit passes.
func TestParkedSessionsAreReclaimedAfterParkedLimit(t *testing.T) {
	now := time.Now()
	s := &Server{sessions: map[string]*cliSession{}, policy: workerPolicy{idleTTL: time.Minute, maxLive: 1}}
	parked := func(age time.Duration) *cliSession {
		done := make(chan struct{})
		close(done)
		session := &cliSession{lastUsed: now.Add(-age), done: done, stopSignal: make(chan struct{})}
		session.awaitingTools = true
		session.parkedAt = now.Add(-age).UnixNano()
		return session
	}
	// fresh parks stay
	s.sessions["fresh"] = parked(time.Minute)
	s.reapIdle(now)
	if _, ok := s.sessions["fresh"]; !ok {
		t.Fatal("a session parked a minute ago must stay")
	}
	// stale parks go
	s.sessions["stale"] = parked(parkedLimit + time.Minute)
	s.reapIdle(now)
	if _, ok := s.sessions["stale"]; ok {
		t.Fatal("a session parked past parkedLimit must be reaped")
	}
	// a process killed mid-turn leaves awaitingTools with no parked time: it
	// counts from lastUsed, so it cannot sit there forever
	killed := &cliSession{lastUsed: now.Add(-2 * time.Hour), done: make(chan struct{}), stopSignal: make(chan struct{})}
	close(killed.done)
	killed.awaitingTools = true
	s.sessions["killed"] = killed
	s.reapIdle(now)
	if _, ok := s.sessions["killed"]; ok {
		t.Fatal("a parked session with no live process must be reaped")
	}
}

func TestParkedForStartsAtPark(t *testing.T) {
	session := &cliSession{}
	if session.parkedFor(time.Now()) != 0 {
		t.Fatal("an unparked session has no parked time")
	}
	session.parkWaiting()
	time.Sleep(10 * time.Millisecond)
	if got := session.parkedFor(time.Now()); got < 10*time.Millisecond {
		t.Fatalf("parkedFor=%s", got)
	}
	session.resumeTurn()
	if session.awaitingTools || session.parkedFor(time.Now()) != 0 {
		t.Fatal("resumeTurn must clear the parked state")
	}
}

// Every process of a slot parked at a tool call must not refuse a new
// conversation (the 529 slot_busy outage): with no idle process to let go, the
// longest-parked seat is reclaimed and its caller resumes from history.
func TestLaunchReclaimsTheLongestParkedSeat(t *testing.T) {
	server, _ := promptTestServer(t, fakePromptFileCLI)
	now := time.Now()
	server.policyMu.Lock()
	server.policy = workerPolicy{maxLive: 2, idleTTL: time.Minute}
	server.policyMu.Unlock()
	parked := func(age time.Duration) *cliSession {
		session := &cliSession{done: make(chan struct{}), stopSignal: make(chan struct{})}
		close(session.done)
		session.lastUsed = now.Add(-age)
		session.awaitingTools = true
		session.parkedAt = now.Add(-age).UnixNano()
		return session
	}
	oldest, newer := parked(10*time.Minute), parked(time.Minute)
	server.sessions["oldest"] = oldest
	server.sessions["newer"] = newer
	session, err := server.launch(context.Background(), "fresh", sessionOptions{model: "claude-test"}, false)
	if err != nil {
		t.Fatalf("a slot whose processes are all parked must still start a conversation: %v", err)
	}
	session.stopAndWait(time.Second)
	if _, ok := server.sessions["oldest"]; ok {
		t.Fatal("the longest-parked seat should have been reclaimed")
	}
	if _, ok := server.sessions["newer"]; !ok {
		t.Fatal("the newer parked seat should have stayed")
	}
}
