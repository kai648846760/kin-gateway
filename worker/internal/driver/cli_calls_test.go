package driver

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

// callsCLI is a CLI that answers a turn and reports the side calls beside
// it, as the interactive helper does (cli_usage), the turn's reply after.
func callsCLI(t *testing.T, dir, configDir string, failed bool) string {
	t.Helper()
	cliPath := filepath.Join(dir, "claude")
	last := `{"type":"result","is_error":false,"result":"hello","model":"claude-sonnet-4-5-20250929"}`
	if failed {
		last = `{"type":"result","is_error":true,"result":"the CLI gave up","model":"claude-sonnet-4-5-20250929"}`
	}
	cli := `#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' '{"type":"cli_usage","calls":[{"class":"summary-extraction","path":"/v1/messages","usage":{"input_tokens":1200,"output_tokens":30}},{"class":"main","path":"/v1/messages/cache_touch","usage":{"input_tokens":2,"output_tokens":0,"cache_read_input_tokens":900000}}]}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hello"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}}'
  printf '%s\n' '{"type":"assistant","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-sonnet-4-5-20250929","content":[{"type":"text","text":"hello"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":2}}}'
  printf '%s\n' '` + last + `'
done
`
	if err := os.WriteFile(cliPath, []byte(cli), 0o700); err != nil {
		t.Fatal(err)
	}
	return cliPath
}

func callsServer(t *testing.T, failed bool) *Server {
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
	server, err := New(config.Config{
		VMID:             "vm-01",
		SocketPath:       filepath.Join(dir, "worker.sock"),
		CredentialPath:   credentialPath,
		ClaudeExecutable: callsCLI(t, dir, configDir, failed),
		ClaudeConfigDir:  configDir,
		InternalToken:    "driver-token",
		EgressMode:       "transparent",
		OAuthTokenURL:    "https://platform.claude.com/v1/oauth/token",
		Models:           []string{"claude-sonnet-4-5-20250929"},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stopTestSessions(server) })
	return server
}

func callsTurn(stream bool) map[string]any {
	return map[string]any{
		"body": map[string]any{
			"model": "claude-sonnet-4-5-20250929",
			"messages": []any{
				map[string]any{"role": "user", "content": "hi"},
			},
		},
		"request_id": "request-calls",
		"session_id": "conversation-calls",
		"stream":     stream,
	}
}

func parsedCalls(t *testing.T, raw string) []map[string]any {
	t.Helper()
	if raw == "" {
		return nil
	}
	var calls []map[string]any
	if err := json.Unmarshal([]byte(raw), &calls); err != nil {
		t.Fatalf("not calls: %q", raw)
	}
	return calls
}

// The calls the slot's CLI made beside the turn go with the turn's reply:
// a header of a JSON reply. Each carries its class, path and usage.
func TestCliCallsGoOnAJSONReply(t *testing.T) {
	server := callsServer(t, false)
	rec := callMessages(t, server, callsTurn(false))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	calls := parsedCalls(t, rec.Header().Get("X-Kin-Cli-Calls"))
	if len(calls) != 2 {
		t.Fatalf("the reply carries %d calls: %q", len(calls), rec.Header().Get("X-Kin-Cli-Calls"))
	}
	if calls[0]["class"] != "summary-extraction" || calls[1]["path"] != "/v1/messages/cache_touch" {
		t.Fatalf("calls are %v", calls)
	}
	usage, _ := calls[1]["usage"].(map[string]any)
	if usage["cache_read_input_tokens"] != float64(900000) {
		t.Fatalf("the cache touch's usage is %v", usage)
	}
}

// A stream carries them as a trailer, announced before it starts: the
// control plane reads them once the stream ends.
func TestCliCallsGoOnAStreamsTrailer(t *testing.T) {
	server := callsServer(t, false)
	rec := callMessages(t, server, callsTurn(true))
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Header().Get("Trailer"), "X-Kin-Cli-Calls") {
		t.Fatalf("the stream announces no calls trailer: %q", rec.Header().Get("Trailer"))
	}
	if !strings.Contains(rec.Body.String(), "event: content_block_delta") {
		t.Fatalf("the stream lost its events: %s", rec.Body.String())
	}
}

// A turn that failed keeps its calls too: they ran, and their cost is
// real whatever the turn ended with.
func TestCliCallsSurviveAFailedTurn(t *testing.T) {
	server := callsServer(t, true)
	rec := callMessages(t, server, callsTurn(false))
	calls := parsedCalls(t, rec.Header().Get("X-Kin-Cli-Calls"))
	if len(calls) != 2 {
		t.Fatalf("a failed turn carries %d calls: %q", len(calls), rec.Header().Get("X-Kin-Cli-Calls"))
	}
}
