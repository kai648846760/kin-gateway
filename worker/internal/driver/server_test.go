package driver

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

func TestNativeDriverUsesOfficialCLIForMessages(t *testing.T) {
	dir := t.TempDir()
	configDir := filepath.Join(dir, ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	credentialPath := filepath.Join(configDir, "credentials.json")
	if err := os.WriteFile(credentialPath, []byte(`{"type":"oauth","claudeAiOauth":{"accessToken":"access","refreshToken":"refresh","expiresAt":4102444800000}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	argsPath := filepath.Join(configDir, "test-args")
	envPath := filepath.Join(configDir, "test-env")
	inputPath := filepath.Join(configDir, "test-input")
	cliPath := filepath.Join(dir, "claude")
	cli := `#!/bin/sh
: > "$CLAUDE_CONFIG_DIR/test-args"
for arg in "$@"; do printf '%s\n' "$arg" >> "$CLAUDE_CONFIG_DIR/test-args"; done
printf '%s\n' "${CLAUDE_CODE_MAX_OUTPUT_TOKENS-}" > "$CLAUDE_CONFIG_DIR/test-env"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$CLAUDE_CONFIG_DIR/test-input"
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"native hello"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}}'
  printf '%s\n' '{"type":"assistant","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[{"type":"text","text":"native hello"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":2}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"native hello","model":"claude-sonnet-4-5-20250929"}'
done
`
	if err := os.WriteFile(cliPath, []byte(cli), 0o700); err != nil {
		t.Fatal(err)
	}

	server, err := New(config.Config{
		VMID:             "vm-01",
		SocketPath:       filepath.Join(dir, "worker.sock"),
		CredentialPath:   credentialPath,
		ClaudeExecutable: cliPath,
		ClaudeConfigDir:  configDir,
		InternalToken:    "driver-token",
		EgressMode:       "transparent",
		OAuthTokenURL:    "https://platform.claude.com/v1/oauth/token",
		Models:           []string{"claude-sonnet-4-5-20250929", "claude-haiku-4-5-20251001"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer stopTestSessions(server)
	first := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model":      "claude-sonnet-4-5-20250929",
			"max_tokens": 123,
			"system":     "Always answer with precision.",
			"messages": []any{
				map[string]any{"role": "user", "content": "first turn"},
			},
		},
		"request_id": "request-1",
		"session_id": "conversation-1",
		"stream":     false,
	})
	if first.Code != http.StatusOK {
		t.Fatalf("first status=%d body=%s", first.Code, first.Body.String())
	}
	var firstBody map[string]any
	if err := json.Unmarshal(first.Body.Bytes(), &firstBody); err != nil {
		t.Fatal(err)
	}
	if firstBody["role"] != "assistant" {
		t.Fatalf("first response=%s", first.Body.String())
	}
	content, _ := firstBody["content"].([]any)
	if len(content) != 1 || content[0].(map[string]any)["text"] != "native hello" {
		t.Fatalf("first content=%v", firstBody["content"])
	}

	second := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model":      "claude-sonnet-4-5-20250929",
			"max_tokens": 123,
			"system":     "Always answer with precision.",
			"messages": []any{
				map[string]any{"role": "user", "content": "first turn"},
				map[string]any{"role": "assistant", "content": "native hello"},
				map[string]any{"role": "user", "content": "second turn"},
			},
		},
		"request_id": "request-2",
		"session_id": "conversation-1",
		"stream":     false,
	})
	if second.Code != http.StatusOK {
		t.Fatalf("second status=%d body=%s", second.Code, second.Body.String())
	}
	inputs, err := os.ReadFile(inputPath)
	if err != nil {
		t.Fatal(err)
	}
	if lines := strings.Count(strings.TrimSpace(string(inputs)), "\n") + 1; lines != 2 {
		t.Fatalf("native CLI received %d turns, input=%q", lines, inputs)
	}
	args, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	argText := string(args)
	if !strings.Contains(argText, "--append-system-prompt") || !strings.Contains(argText, "Always answer with precision.") {
		t.Fatalf("system prompt was not passed to Claude CLI: %q", argText)
	}
	if !strings.Contains(argText, "--model") || !strings.Contains(argText, "claude-sonnet-4-5-20250929") {
		t.Fatalf("model was not passed to Claude CLI: %q", argText)
	}
	if env, err := os.ReadFile(envPath); err != nil || strings.TrimSpace(string(env)) != "" {
		t.Fatalf("max_tokens must not cap Claude Code's own output (a subscription bridge passes none): %q (err=%v)", env, err)
	}

	streamed := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model": "claude-haiku-4-5-20251001",
			"messages": []any{
				map[string]any{"role": "user", "content": "stream this"},
			},
		},
		"request_id": "request-3",
		"session_id": "conversation-2",
		"stream":     true,
	})
	if streamed.Code != http.StatusOK {
		t.Fatalf("stream status=%d body=%s", streamed.Code, streamed.Body.String())
	}
	if !strings.Contains(streamed.Body.String(), "event: content_block_delta") || !strings.Contains(streamed.Body.String(), "native hello") {
		t.Fatalf("native stream missing content: %s", streamed.Body.String())
	}
}

func TestNativeDriverModelsEndpointUsesConfiguredCatalog(t *testing.T) {
	dir := t.TempDir()
	credentialPath := filepath.Join(dir, "credentials.json")
	if err := os.WriteFile(credentialPath, []byte(`{"type":"oauth","claudeAiOauth":{"accessToken":"access"}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	server, err := New(config.Config{
		VMID:             "vm-01",
		SocketPath:       filepath.Join(dir, "worker.sock"),
		CredentialPath:   credentialPath,
		ClaudeExecutable: "/bin/sh",
		ClaudeConfigDir:  dir,
		InternalToken:    "driver-token",
		EgressMode:       "transparent",
		OAuthTokenURL:    "https://platform.claude.com/v1/oauth/token",
		Models:           []string{"claude-sonnet-4-5-20250929", "", "claude-sonnet-4-5-20250929", "claude-haiku-4-5-20251001"},
	})
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "http://worker/internal/v1/models", nil)
	req.Header.Set("X-Kin-Internal-Token", "driver-token")
	recorder := httptest.NewRecorder()
	server.handle(recorder, req)
	if recorder.Code != http.StatusOK {
		t.Fatalf("models status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var payload struct {
		Data []map[string]any `json:"data"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &payload); err != nil {
		t.Fatal(err)
	}
	if len(payload.Data) != 2 || payload.Data[0]["id"] != "claude-sonnet-4-5-20250929" || payload.Data[1]["id"] != "claude-haiku-4-5-20251001" {
		t.Fatalf("models=%v", payload.Data)
	}
}

func callMessages(t *testing.T, server *Server, envelope map[string]any) *httptest.ResponseRecorder {
	t.Helper()
	body, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, "http://worker/internal/v1/messages", bytes.NewReader(body))
	req.Header.Set("X-Kin-Internal-Token", "driver-token")
	recorder := httptest.NewRecorder()
	server.handle(recorder, req)
	return recorder
}

func stopTestSessions(server *Server) {
	server.mu.Lock()
	sessions := make([]*cliSession, 0, len(server.sessions))
	for key, session := range server.sessions {
		delete(server.sessions, key)
		sessions = append(sessions, session)
	}
	server.mu.Unlock()
	for _, session := range sessions {
		session.stopAndWait(time.Second)
	}
}
