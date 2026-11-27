package driver

import (
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

// fakeToolCLI is a stand-in for Claude Code that does what the real CLI does
// with --mcp-config: it starts the MCP server, and for a user turn asks the
// model's tool through tools/call, waits for the answer, then replies with the
// tool's text. It records its argv for the launch-flag assertions.
const fakeToolCLI = `#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
open(os.environ["CLAUDE_CONFIG_DIR"] + "/test-args", "w").write("\n".join(args))
cfg = json.loads(args[args.index("--mcp-config") + 1])
servers = cfg.get("mcpServers", {})
helper = None
if "kin" in servers:
    spec = servers["kin"]
    helper = subprocess.Popen([spec["command"]] + spec["args"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    def rpc(method, params, rid):
        helper.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n")
        helper.stdin.flush()
        return json.loads(helper.stdout.readline())
    rpc("initialize", {}, 1)
    listed = rpc("tools/list", {}, 2)["result"]["tools"]
    open(os.environ["CLAUDE_CONFIG_DIR"] + "/test-tools", "w").write(json.dumps(listed))
def out(obj):
    sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
def ev(e): out({"type": "stream_event", "event": e})
turn = 0
for line in sys.stdin:
    msg = json.loads(line)
    turn += 1
    ev({"type": "message_start", "message": {"id": "msg-%d" % turn, "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
    if helper is not None and turn == 1:
        tid = "toolu_test_1"
        ev({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": tid, "name": "mcp__kin__get_weather", "input": {}, "caller": {"type": "direct"}}})
        ev({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{\"city\": \"Par"}})
        ev({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "is\"}"}})
        ev({"type": "content_block_stop", "index": 0})
        ev({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}})
        ev({"type": "message_stop"})
        helper.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_weather", "arguments": {"city": "Paris"}, "_meta": {"claudecode/toolUseId": tid}}}) + "\n")
        helper.stdin.flush()
        answer = json.loads(helper.stdout.readline())["result"]
        text = answer["content"][0]["text"]
        ev({"type": "message_start", "message": {"id": "msg-1b", "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
        reply = "weather says: " + text
    else:
        content = msg["message"]["content"]
        reply = "echo: " + (content if isinstance(content, str) else json.dumps(content))
    ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})
    ev({"type": "content_block_stop", "index": 0})
    ev({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 7}})
    ev({"type": "message_stop"})
    out({"type": "result", "is_error": False, "result": reply, "model": "claude-test"})
`

// buildWorker compiles kin-worker so the bridge starts the real mcp-helper.
func buildWorker(t *testing.T, dir string) string {
	t.Helper()
	binary := filepath.Join(dir, "kin-worker")
	cmd := exec.Command("go", "build", "-o", binary, "github.com/kai648846760/kin-gateway/worker/cmd/kin-worker")
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build kin-worker: %v\n%s", err, output)
	}
	return binary
}

// toolTestServer serves the driver on a real Unix socket, as the helper needs.
func toolTestServer(t *testing.T, cli string) (*Server, string, func()) {
	t.Helper()
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is required for the fake Claude Code")
	}
	dir, err := os.MkdirTemp("", "kdrv")
	if err != nil {
		t.Fatal(err)
	}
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
	return server, configDir, func() { stopTestSessions(server); _ = os.RemoveAll(dir) }
}

func TestCallerToolsRoundTripThroughTheMCPBridge(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeToolCLI)
	defer cleanup()
	// The helper is kin-worker itself; point the bridge at a fresh build.
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	defer func() { workerExecutable = restore }()
	serveSocket(t, server)

	tools := []any{map[string]any{
		"name": "get_weather", "description": "Current weather for a city.",
		"input_schema": map[string]any{"type": "object", "properties": map[string]any{"city": map[string]any{"type": "string"}}, "required": []any{"city"}},
	}}
	first := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model": "claude-test", "max_tokens": 200, "tools": tools,
			"messages": []any{map[string]any{"role": "user", "content": "weather in Paris?"}},
		},
		"request_id": "r1", "session_id": "conv-tools", "stream": false,
	})
	if first.Code != http.StatusOK {
		t.Fatalf("first status=%d body=%s", first.Code, first.Body.String())
	}
	var reply map[string]any
	_ = json.Unmarshal(first.Body.Bytes(), &reply)
	if reply["stop_reason"] != "tool_use" {
		t.Fatalf("first reply should stop at the tool call: %s", first.Body.String())
	}
	blocks, _ := reply["content"].([]any)
	if len(blocks) != 1 {
		t.Fatalf("content=%v", reply["content"])
	}
	call := blocks[0].(map[string]any)
	if call["type"] != "tool_use" || call["name"] != "get_weather" || call["id"] != "toolu_test_1" {
		t.Fatalf("tool_use block=%v", call)
	}
	if input, _ := call["input"].(map[string]any); input["city"] != "Paris" {
		t.Fatalf("tool input=%v", call["input"])
	}
	listed, _ := os.ReadFile(filepath.Join(configDir, "test-tools"))
	if !strings.Contains(string(listed), `"get_weather"`) || !strings.Contains(string(listed), `"city"`) {
		t.Fatalf("MCP helper listed %s", listed)
	}
	args, _ := os.ReadFile(filepath.Join(configDir, "test-args"))
	for _, want := range []string{"--tools\n\n", "--strict-mcp-config", "--setting-sources\n\n", "--allowedTools\nmcp__kin"} {
		if !strings.Contains(string(args)+"\n", want) {
			t.Fatalf("launch args missing %q: %q", want, args)
		}
	}

	second := callMessages(t, server, map[string]any{
		"body": map[string]any{
			"model": "claude-test", "max_tokens": 200, "tools": tools,
			"messages": []any{
				map[string]any{"role": "user", "content": "weather in Paris?"},
				map[string]any{"role": "assistant", "content": []any{call}},
				map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": "toolu_test_1", "content": "Sunny, 21C"}}},
			},
		},
		"request_id": "r2", "session_id": "conv-tools", "stream": false,
	})
	if second.Code != http.StatusOK {
		t.Fatalf("second status=%d body=%s", second.Code, second.Body.String())
	}
	_ = json.Unmarshal(second.Body.Bytes(), &reply)
	text := reply["content"].([]any)[0].(map[string]any)["text"]
	if reply["stop_reason"] != "end_turn" || text != "weather says: Sunny, 21C" {
		t.Fatalf("second reply=%s", second.Body.String())
	}
}

func TestCallerToolCallStreamsAsOneMessage(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeToolCLI)
	defer cleanup()
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	defer func() { workerExecutable = restore }()
	serveSocket(t, server)
	tools := []any{map[string]any{"name": "get_weather", "input_schema": map[string]any{"type": "object"}}}
	streamed := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "tools": tools, "messages": []any{map[string]any{"role": "user", "content": "go"}}},
		"request_id": "s1", "session_id": "conv-stream", "stream": true,
	})
	body := streamed.Body.String()
	if streamed.Code != http.StatusOK || strings.Count(body, "event: message_start") != 1 || strings.Count(body, "event: message_stop") != 1 {
		t.Fatalf("stream should be one message: %s", body)
	}
	if !strings.Contains(body, `"stop_reason":"tool_use"`) || !strings.Contains(body, `"name":"get_weather"`) || strings.Contains(body, "mcp__kin__") {
		t.Fatalf("stream tool_use: %s", body)
	}
}

func TestConversationsRunSideBySide(t *testing.T) {
	slow := `#!/bin/sh
while IFS= read -r line; do
  case "$line" in *slow*) sleep 2 ;; esac
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"ok"}'
done
`
	server, _, cleanup := toolTestServer(t, slow)
	defer cleanup()
	var wg sync.WaitGroup
	start := time.Now()
	var slowCode, fastCode int
	var fastAt time.Duration
	wg.Add(2)
	go func() {
		defer wg.Done()
		slowCode = callMessages(t, server, map[string]any{"body": map[string]any{"model": "claude-opus-5-5", "messages": []any{map[string]any{"role": "user", "content": "slow main turn"}}}, "request_id": "a", "session_id": "main"}).Code
	}()
	time.Sleep(200 * time.Millisecond)
	go func() {
		defer wg.Done()
		fastCode = callMessages(t, server, map[string]any{"body": map[string]any{"model": "claude-haiku-5-5", "messages": []any{map[string]any{"role": "user", "content": "title please"}}}, "request_id": "b", "session_id": "side"}).Code
		fastAt = time.Since(start)
	}()
	wg.Wait()
	if slowCode != http.StatusOK || fastCode != http.StatusOK {
		t.Fatalf("codes slow=%d fast=%d", slowCode, fastCode)
	}
	if fastAt > 1500*time.Millisecond {
		t.Fatalf("side request waited for the main turn (%s)", fastAt)
	}
	server.mu.Lock()
	live := len(server.sessions)
	server.mu.Unlock()
	if live != 2 {
		t.Fatalf("live sessions=%d, the side request must not kill the main conversation", live)
	}
}

func TestMalformedToolsAreTheCallersError(t *testing.T) {
	server, _, cleanup := toolTestServer(t, "#!/bin/sh\nexit 1\n")
	defer cleanup()
	got := callMessages(t, server, map[string]any{"body": map[string]any{"tools": []any{"nope"}, "messages": []any{map[string]any{"role": "user", "content": "x"}}}, "request_id": "m"})
	if got.Code != http.StatusBadRequest || !strings.Contains(got.Body.String(), "invalid_kernel_request") {
		t.Fatalf("status=%d body=%s", got.Code, got.Body.String())
	}
}

func TestBridgeToolNameKeepsMCPSafeNames(t *testing.T) {
	if bridgeToolName("get_weather") != "get_weather" {
		t.Fatal("a safe name must be kept")
	}
	odd := bridgeToolName("browser.click/v2")
	if strings.ContainsAny(odd, "./") || odd == bridgeToolName("browser.click/v3") {
		t.Fatalf("unsafe name mapped to %q", odd)
	}
}

// serveSocket runs the driver's HTTP server on its Unix socket for the helper.
func serveSocket(t *testing.T, server *Server) {
	t.Helper()
	_ = os.Remove(server.cfg.SocketPath)
	listener, err := netListenUnix(server.cfg.SocketPath)
	if err != nil {
		t.Fatal(err)
	}
	httpServer := &http.Server{Handler: http.HandlerFunc(server.handle)}
	go func() { _ = httpServer.Serve(listener) }()
	t.Cleanup(func() { _ = httpServer.Close() })
}

// Claude Code sends title and summary requests with the main conversation's
// session id. They must not land in (or kill) the main conversation.
func TestSideRequestWithTheSameSessionIDIsItsOwnConversation(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeToolCLI)
	defer cleanup()
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	defer func() { workerExecutable = restore }()
	serveSocket(t, server)
	tools := []any{map[string]any{"name": "get_weather", "input_schema": map[string]any{"type": "object"}}}
	system := "You are Claude Code, Anthropic's official CLI for Claude.\nx-anthropic-billing-header: cc_version=2.1.332; cch=aaaa"
	main := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "system": system, "tools": tools, "messages": []any{map[string]any{"role": "user", "content": "weather?"}}},
		"request_id": "m1", "session_id": "shared", "stream": false,
	})
	var reply map[string]any
	_ = json.Unmarshal(main.Body.Bytes(), &reply)
	if reply["stop_reason"] != "tool_use" {
		t.Fatalf("main turn: %s", main.Body.String())
	}
	call := reply["content"].([]any)[0].(map[string]any)

	title := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-haiku", "system": "Generate a concise title.", "messages": []any{map[string]any{"role": "user", "content": "weather?"}}},
		"request_id": "t1", "session_id": "shared", "stream": false,
	})
	if title.Code != http.StatusOK || !strings.Contains(title.Body.String(), "echo: weather?") {
		t.Fatalf("title request: %d %s", title.Code, title.Body.String())
	}

	// The billing header changes every request; the conversation is the same.
	system2 := "You are Claude Code, Anthropic's official CLI for Claude.\nx-anthropic-billing-header: cc_version=2.1.332; cch=bbbb"
	done := callMessages(t, server, map[string]any{
		"body": map[string]any{"model": "claude-test", "system": system2, "tools": tools, "messages": []any{
			map[string]any{"role": "user", "content": "weather?"},
			map[string]any{"role": "assistant", "content": []any{call}},
			map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": call["id"], "content": "Rain"}}},
		}},
		"request_id": "m2", "session_id": "shared", "stream": false,
	})
	if done.Code != http.StatusOK || !strings.Contains(done.Body.String(), "weather says: Rain") {
		t.Fatalf("tool result went to the wrong conversation: %d %s", done.Code, done.Body.String())
	}
}

// A caller that moves on without answering the parked tool calls starts the
// conversation over from its history instead of waiting on them.
func TestMovingOnWithoutToolResultsReplaysTheHistory(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeToolCLI)
	defer cleanup()
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	defer func() { workerExecutable = restore }()
	serveSocket(t, server)
	tools := []any{map[string]any{"name": "get_weather", "input_schema": map[string]any{"type": "object"}}}
	first := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "tools": tools, "messages": []any{map[string]any{"role": "user", "content": "weather?"}}},
		"request_id": "a1", "session_id": "move-on", "stream": false,
	})
	if !strings.Contains(first.Body.String(), `"stop_reason":"tool_use"`) {
		t.Fatalf("first: %s", first.Body.String())
	}
	started := time.Now()
	next := callMessages(t, server, map[string]any{
		"body": map[string]any{"model": "claude-test", "tools": tools, "messages": []any{
			map[string]any{"role": "user", "content": "weather?"},
			map[string]any{"role": "assistant", "content": "never mind"},
			map[string]any{"role": "user", "content": "just say hi"},
		}},
		"request_id": "a2", "session_id": "move-on", "stream": false,
	})
	if next.Code != http.StatusOK || time.Since(started) > 5*time.Second {
		t.Fatalf("moving on hung or failed: %d after %s: %s", next.Code, time.Since(started), next.Body.String())
	}
}

// fakeSerialToolCLI asks for two tools in one message and, as Claude Code does
// with MCP tools, calls them one after the other.
const fakeSerialToolCLI = `#!/usr/bin/env python3
import json, os, subprocess, sys
args = sys.argv[1:]
cfg = json.loads(args[args.index("--mcp-config") + 1])
spec = cfg["mcpServers"]["kin"]
helper = subprocess.Popen([spec["command"]] + spec["args"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
rid = [0]
def rpc(method, params):
    rid[0] += 1
    helper.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid[0], "method": method, "params": params}) + "\n")
    helper.stdin.flush()
    return json.loads(helper.stdout.readline())
rpc("initialize", {}); rpc("tools/list", {})
def out(obj): sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
def ev(e): out({"type": "stream_event", "event": e})
for line in sys.stdin:
    ev({"type": "message_start", "message": {"id": "m1", "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
    for i, (tid, f) in enumerate([("toolu_a", "notes.txt"), ("toolu_b", "list.txt")]):
        ev({"type": "content_block_start", "index": i, "content_block": {"type": "tool_use", "id": tid, "name": "mcp__kin__Read", "input": {}}})
        ev({"type": "content_block_delta", "index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"file_path": f})}})
        ev({"type": "content_block_stop", "index": i})
    ev({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 9}})
    ev({"type": "message_stop"})
    got = []
    for tid, f in [("toolu_a", "notes.txt"), ("toolu_b", "list.txt")]:
        res = rpc("tools/call", {"name": "Read", "arguments": {"file_path": f}, "_meta": {"claudecode/toolUseId": tid}})
        got.append(res["result"]["content"][0]["text"])
    reply = " + ".join(got)
    ev({"type": "message_start", "message": {"id": "m2", "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
    ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})
    ev({"type": "content_block_stop", "index": 0})
    ev({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}})
    ev({"type": "message_stop"})
    out({"type": "result", "is_error": False, "result": reply})
`

func TestParallelToolUseIsHandedBackWhileClaudeCodeCallsThemOneByOne(t *testing.T) {
	server, configDir, cleanup := toolTestServer(t, fakeSerialToolCLI)
	defer cleanup()
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	defer func() { workerExecutable = restore }()
	serveSocket(t, server)
	tools := []any{map[string]any{"name": "Read", "input_schema": map[string]any{"type": "object"}}}
	started := time.Now()
	first := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "tools": tools, "messages": []any{map[string]any{"role": "user", "content": "read both"}}},
		"request_id": "p1", "session_id": "serial", "stream": false,
	})
	if time.Since(started) > 5*time.Second {
		t.Fatalf("turn hung waiting for the second tool call (%s)", time.Since(started))
	}
	var reply map[string]any
	_ = json.Unmarshal(first.Body.Bytes(), &reply)
	blocks, _ := reply["content"].([]any)
	if reply["stop_reason"] != "tool_use" || len(blocks) != 2 {
		t.Fatalf("both tool_use blocks must reach the caller: %s", first.Body.String())
	}
	second := callMessages(t, server, map[string]any{
		"body": map[string]any{"model": "claude-test", "tools": tools, "messages": []any{
			map[string]any{"role": "user", "content": "read both"},
			map[string]any{"role": "assistant", "content": blocks},
			map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "tool_result", "tool_use_id": "toolu_a", "content": "A-TEXT"},
				map[string]any{"type": "tool_result", "tool_use_id": "toolu_b", "content": "B-TEXT"},
			}},
		}},
		"request_id": "p2", "session_id": "serial", "stream": false,
	})
	if second.Code != http.StatusOK || !strings.Contains(second.Body.String(), "A-TEXT + B-TEXT") {
		t.Fatalf("second: %d %s", second.Code, second.Body.String())
	}
	if time.Since(started) > 10*time.Second {
		t.Fatalf("round trip too slow: %s", time.Since(started))
	}
}
