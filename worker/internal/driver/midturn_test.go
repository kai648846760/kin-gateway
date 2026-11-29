package driver

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeQueueCLI acts out how Claude Code takes a message that comes while a tool
// runs: the message is queued (slowly, as a paste into the interactive mode
// is), and Claude Code gives it to the model with the tool's result only when
// it is queued before the result arrives. One queued later is answered as a
// turn of its own once the reply has ended ("late: …").
const fakeQueueCLI = `#!/usr/bin/env python3
import json, os, queue, subprocess, sys, threading, time
args = sys.argv[1:]
cfg = json.loads(args[args.index("--mcp-config") + 1])
spec = cfg["mcpServers"]["kin"]
helper = subprocess.Popen([spec["command"]] + spec["args"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def rpc(method, params, rid):
    helper.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params}) + "\n")
    helper.stdin.flush()
    return json.loads(helper.stdout.readline())
rpc("initialize", {}, 1)
rpc("tools/list", {}, 2)
lock = threading.Lock()
def out(obj):
    with lock:
        sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
def ev(e): out({"type": "stream_event", "event": e})
def text_of(content):
    if isinstance(content, str): return content
    return " ".join(b.get("text", "") for b in content if b.get("type") == "text")
inbox = queue.Queue()
words = []
words_lock = threading.Lock()
def take_words():
    with words_lock:
        got = words[:]; words.clear(); return got
def reader():
    for line in sys.stdin:
        msg = json.loads(line)
        if msg.get("type") != "user": continue
        if msg.get("uuid"):
            time.sleep(0.4)  # the paste takes a while
            with words_lock: words.append(text_of(msg["message"]["content"]))
            out({"type": "command_lifecycle", "command_uuid": msg["uuid"], "state": "queued"})
        else:
            inbox.put(msg)
    inbox.put(None)
threading.Thread(target=reader, daemon=True).start()
turns = 0
def reply(text):
    global turns
    turns += 1
    ev({"type": "message_start", "message": {"id": "msg-%d" % turns, "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
    ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})
    ev({"type": "content_block_stop", "index": 0})
    ev({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}})
    ev({"type": "message_stop"})
    out({"type": "result", "is_error": False, "result": text, "model": "claude-test"})
while True:
    try:
        msg = inbox.get(timeout=0.05)
    except queue.Empty:
        late = take_words()
        if late: reply("late: " + " | ".join(late))
        continue
    if msg is None: break
    content = msg["message"]["content"]
    if content == "weather in Paris?":
        tid = "toolu_q_1"
        ev({"type": "message_start", "message": {"id": "msg-tool", "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
        ev({"type": "content_block_start", "index": 0, "content_block": {"type": "tool_use", "id": tid, "name": "mcp__kin__get_weather", "input": {}}})
        ev({"type": "content_block_delta", "index": 0, "delta": {"type": "input_json_delta", "partial_json": "{\"city\": \"Paris\"}"}})
        ev({"type": "content_block_stop", "index": 0})
        ev({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}})
        ev({"type": "message_stop"})
        answer = rpc("tools/call", {"name": "get_weather", "arguments": {"city": "Paris"}, "_meta": {"claudecode/toolUseId": tid}}, 3)["result"]
        heard = take_words()  # the next API call takes what is queued now
        text = "weather says: " + answer["content"][0]["text"]
        if heard: text += "; heard: " + " | ".join(heard)
        reply(text)
    else:
        reply("echo: " + text_of(content))
`

var weatherTools = []any{map[string]any{
	"name": "get_weather", "description": "Current weather for a city.",
	"input_schema": map[string]any{"type": "object", "properties": map[string]any{"city": map[string]any{"type": "string"}}},
}}

func queueTestServer(t *testing.T) *Server {
	t.Helper()
	server, configDir, cleanup := toolTestServer(t, fakeQueueCLI)
	t.Cleanup(cleanup)
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	t.Cleanup(func() { workerExecutable = restore })
	serveSocket(t, server)
	return server
}

func replyText(t *testing.T, body []byte) (string, string) {
	t.Helper()
	var reply map[string]any
	if err := json.Unmarshal(body, &reply); err != nil {
		t.Fatalf("reply %s: %v", body, err)
	}
	blocks, _ := reply["content"].([]any)
	parts := []string{}
	for _, block := range blocks {
		if b, _ := block.(map[string]any); b["type"] == "text" {
			parts = append(parts, stringValue(b["text"]))
		}
	}
	return strings.Join(parts, " "), stringValue(reply["stop_reason"])
}

// midTurn runs the three requests of a user writing while a tool runs: the
// call, its result with the user's words beside it, then the next question.
func midTurn(t *testing.T, server *Server, session string, pause time.Duration) (string, string) {
	t.Helper()
	ask := map[string]any{"role": "user", "content": "weather in Paris?"}
	first := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "max_tokens": 100, "tools": weatherTools, "messages": []any{ask}},
		"request_id": session + "-1", "session_id": session, "stream": false,
	})
	if first.Code != http.StatusOK {
		t.Fatalf("first status=%d body=%s", first.Code, first.Body.String())
	}
	var reply map[string]any
	_ = json.Unmarshal(first.Body.Bytes(), &reply)
	call := reply["content"].([]any)[0].(map[string]any)
	if reply["stop_reason"] != "tool_use" || call["id"] != "toolu_q_1" {
		t.Fatalf("first reply should stop at the tool call: %s", first.Body.String())
	}
	answered := map[string]any{"role": "user", "content": []any{
		map[string]any{"type": "tool_result", "tool_use_id": "toolu_q_1", "content": "Sunny"},
		map[string]any{"type": "text", "text": "also say BANANA"},
	}}
	second := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "max_tokens": 100, "tools": weatherTools, "messages": []any{ask, map[string]any{"role": "assistant", "content": []any{call}}, answered}},
		"request_id": session + "-2", "session_id": session, "stream": false,
	})
	if second.Code != http.StatusOK {
		t.Fatalf("second status=%d body=%s", second.Code, second.Body.String())
	}
	secondText, _ := replyText(t, second.Body.Bytes())
	time.Sleep(pause)
	third := callMessages(t, server, map[string]any{
		"body": map[string]any{"model": "claude-test", "max_tokens": 100, "tools": weatherTools, "messages": []any{
			ask, map[string]any{"role": "assistant", "content": []any{call}}, answered,
			map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "text", "text": secondText}}},
			map[string]any{"role": "user", "content": "what next?"},
		}},
		"request_id": session + "-3", "session_id": session, "stream": false,
	})
	if third.Code != http.StatusOK {
		t.Fatalf("third status=%d body=%s", third.Code, third.Body.String())
	}
	thirdText, _ := replyText(t, third.Body.Bytes())
	return secondText, thirdText
}

func TestWordsSentBesideToolResultsReachTheModelInTheSameTurn(t *testing.T) {
	server := queueTestServer(t)
	second, third := midTurn(t, server, "conv-midturn", 0)
	if second != "weather says: Sunny; heard: also say BANANA" {
		t.Fatalf("the user's words must reach the model with the tool result, got %q", second)
	}
	if third != "echo: what next?" {
		t.Fatalf("the next request must get its own answer, got %q", third)
	}
}

func TestATurnNoCallerAskedForIsNotHandedToTheNextRequest(t *testing.T) {
	// Claude Code never says it queued the words in time: the results go on
	// first and the words become a turn of their own after the reply.
	restore := queuedWait
	queuedWait = time.Millisecond
	defer func() { queuedWait = restore }()
	server := queueTestServer(t)
	second, third := midTurn(t, server, "conv-stale", 1500*time.Millisecond)
	if second != "weather says: Sunny" {
		t.Fatalf("second=%q", second)
	}
	if strings.Contains(third, "late:") || !strings.HasPrefix(third, "echo: ") || !strings.Contains(third, "what next?") {
		t.Fatalf("the next request must not get the leftover turn's answer, got %q", third)
	}
}
