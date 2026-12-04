package driver

import (
	"bufio"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// fakeTranscriptCLI stands in for Claude Code the way a branch needs it: it
// keeps its transcript under projects/ as Claude Code does (one line per
// content block, compact JSON with the session id), resumes one with
// --resume (found in any project directory, as a written one may be), and
// records each run — with the shape of the transcript it resumed — and each
// input it is told. Resumed at tool results and told Claude Code's own
// "Continue from where you left off.", it goes on with that turn ("continued: "
// the results) after a <synthetic> "No response requested." row, as Claude Code
// writes one. Started with CLAUDE_CODE_RESUME_INTERRUPTED_TURN it does what
// Claude Code did: goes on at once, before its MCP tools are listed, and ends
// the turn without them ("auto").
// "read both" asks for two tools, called one by one; "hidden" makes a tool
// call its stream never shows; a side ask gets a short answer; anything else
// is echoed.
const fakeTranscriptCLI = `#!/usr/bin/env python3
import glob, json, os, subprocess, sys, uuid
args = sys.argv[1:]
conf = os.environ["CLAUDE_CONFIG_DIR"]
resumed = "--resume" in args
sid = args[args.index("--resume" if resumed else "--session-id") + 1]
proj = os.path.join(conf, "projects", "-work")
os.makedirs(proj, exist_ok=True)
path = os.path.join(proj, sid + ".jsonl")
if resumed:
    path = (glob.glob(os.path.join(conf, "projects", "*", sid + ".jsonl")) or [path])[0]
before = open(path).read() if resumed else ""
rows = [json.loads(l) for l in before.splitlines() if l.strip()]
def blocks_of(row):
    c = row["message"]["content"]
    return [{"type": "text", "text": c}] if isinstance(c, str) else c
def result_text(b):
    c = b.get("content")
    return c if isinstance(c, str) else " ".join(x.get("text", "") for x in c if x.get("type") == "text")
shape, linked, chained = [], True, True
calls = {}
prev = None
for row in rows:
    if row.get("type") not in ("user", "assistant"):
        continue
    if "parentUuid" in row and prev is not None and row["parentUuid"] != prev:
        chained = False
    prev = row.get("uuid")
    for b in blocks_of(row):
        t = b.get("type")
        if row["type"] == "assistant":
            if t == "tool_use":
                calls[b["id"]] = row.get("uuid")
                shape.append("a:tool:%s:%s" % (b["id"], b["name"]))
            else:
                shape.append("a:%s:%s" % (t, b.get("text", "")))
        elif t == "tool_result":
            shape.append("u:result:%s:%s" % (b["tool_use_id"], result_text(b)))
            if "sourceToolAssistantUUID" in row and row["sourceToolAssistantUUID"] not in [calls.get(x.get("tool_use_id")) for x in blocks_of(row)]:
                linked = False
        elif t == "text":
            shape.append("u:text:" + b["text"])
        else:
            shape.append("u:" + t)
last = next((r for r in reversed(rows) if r.get("type") in ("user", "assistant")), None)
pending = [b for b in blocks_of(last) if b.get("type") == "tool_result"] if last and last["type"] == "user" else []
cont = resumed and len(pending) > 0
auto = cont and os.environ.get("CLAUDE_CODE_RESUME_INTERRUPTED_TURN") == "1"
with open(conf + "/test-runs", "a") as f:
    f.write(json.dumps({"sid": sid, "resumed": resumed, "lines": before.count("\n"), "sessions": before.count('"sessionId":"' + sid + '"'), "shape": shape, "continued": cont, "auto": auto, "linked": linked, "chained": chained, "written": sum(1 for r in rows if "entrypoint" in r)}) + "\n")
cfg = json.loads(args[args.index("--mcp-config") + 1])
helper = None
rid = [0]
if "kin" in cfg.get("mcpServers", {}):
    spec = cfg["mcpServers"]["kin"]
    helper = subprocess.Popen([spec["command"]] + spec["args"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
def rpc(method, params):
    rid[0] += 1
    helper.stdin.write(json.dumps({"jsonrpc": "2.0", "id": rid[0], "method": method, "params": params}) + "\n")
    helper.stdin.flush()
    return json.loads(helper.stdout.readline())
if helper is not None:
    rpc("initialize", {}); rpc("tools/list", {})
def out(obj): sys.stdout.write(json.dumps(obj) + "\n"); sys.stdout.flush()
def ev(e): out({"type": "stream_event", "event": e})
def write(row):
    row["sessionId"] = sid
    row["uuid"] = str(uuid.uuid4())
    with open(path, "a") as f:
        f.write(json.dumps(row, separators=(",", ":")) + "\n")
def start(mid): ev({"type": "message_start", "message": {"id": mid, "type": "message", "role": "assistant", "model": "claude-test", "content": [], "usage": {"input_tokens": 1, "output_tokens": 0}}})
def finish(mid, reply):
    ev({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
    ev({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})
    ev({"type": "content_block_stop", "index": 0})
    write({"type": "assistant", "message": {"id": mid, "role": "assistant", "content": [{"type": "text", "text": reply}]}})
    ev({"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 3}})
    ev({"type": "message_stop"})
    out({"type": "result", "is_error": False, "result": reply})
if auto:
    mid = "msg_%s_c" % sid[:8]
    start(mid)
    finish(mid, "ended without tools")
n = 0
for line in sys.stdin:
    msg = json.loads(line)
    n += 1
    content = msg["message"]["content"]
    text = content if isinstance(content, str) else "\n".join(b.get("text", "") for b in content if b.get("type") == "text")
    with open(conf + "/test-inputs", "a") as f:
        f.write(json.dumps({"sid": sid, "text": text}) + "\n")
    going_on = cont and not auto and n == 1 and text.strip() == "Continue from where you left off."
    if cont and not auto and n == 1:
        write({"type": "assistant", "message": {"id": str(uuid.uuid4()), "model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": "No response requested."}]}})
    write({"type": "user", "message": {"role": "user", "content": content}})
    mid = "msg_%s_%d" % (sid[:8], n)
    start(mid)
    if going_on:
        finish(mid, "continued: " + " + ".join(result_text(b) for b in pending))
        continue
    if helper is not None and text.strip() == "read both":
        ids = ["toolu_%s_%d_a" % (sid[:6], n), "toolu_%s_%d_b" % (sid[:6], n)]
        for i, (tid, f) in enumerate(zip(ids, ["a.txt", "b.txt"])):
            ev({"type": "content_block_start", "index": i, "content_block": {"type": "tool_use", "id": tid, "name": "mcp__kin__Read", "input": {}}})
            ev({"type": "content_block_delta", "index": i, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"file_path": f})}})
            ev({"type": "content_block_stop", "index": i})
            write({"type": "assistant", "message": {"id": mid, "role": "assistant", "content": [{"type": "tool_use", "id": tid, "name": "mcp__kin__Read", "input": {"file_path": f}}]}})
        ev({"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 9}})
        ev({"type": "message_stop"})
        got = []
        for tid, f in zip(ids, ["a.txt", "b.txt"]):
            res = rpc("tools/call", {"name": "Read", "arguments": {"file_path": f}, "_meta": {"claudecode/toolUseId": tid}})
            got.append(res["result"]["content"][0]["text"])
            write({"type": "user", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": got[-1]}]}})
        reply = " + ".join(got)
        mid = mid + "b"
        start(mid)
    elif helper is not None and text.strip() == "hidden":
        res = rpc("tools/call", {"name": "Read", "arguments": {"file_path": "h.txt"}, "_meta": {"claudecode/toolUseId": "toolu_hidden"}})
        reply = "got: " + res["result"]["content"][0]["text"]
        mid = mid + "b"
        start(mid)
    elif "3-5 words" in text:
        reply = "Reading two files"
    elif "SUGGESTION MODE" in text:
        reply = "run the tests"
    else:
        reply = "echo: " + text
    finish(mid, reply)
`

type fakeRun struct {
	SID       string   `json:"sid"`
	Resumed   bool     `json:"resumed"`
	Lines     int      `json:"lines"`
	Sessions  int      `json:"sessions"`
	Shape     []string `json:"shape"`
	Continued bool     `json:"continued"`
	Auto      bool     `json:"auto"`
	Linked    bool     `json:"linked"`
	Chained   bool     `json:"chained"`
	// Written: lines the worker wrote (Claude Code's fields), not the fake
	Written int `json:"written"`
}

type fakeInput struct {
	SID  string `json:"sid"`
	Text string `json:"text"`
}

func readJSONLines[T any](t *testing.T, path string) []T {
	t.Helper()
	file, err := os.Open(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	var out []T
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 4<<20)
	for scanner.Scan() {
		var value T
		if err := json.Unmarshal(scanner.Bytes(), &value); err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		out = append(out, value)
	}
	return out
}

func branchTestServer(t *testing.T) (*Server, string) {
	t.Helper()
	server, configDir, cleanup := toolTestServer(t, fakeTranscriptCLI)
	t.Cleanup(cleanup)
	worker := buildWorker(t, filepath.Dir(configDir))
	restore := workerExecutable
	workerExecutable = func() (string, error) { return worker, nil }
	t.Cleanup(func() { workerExecutable = restore })
	serveSocket(t, server)
	return server, configDir
}

var readTools = []any{map[string]any{"name": "Read", "input_schema": map[string]any{"type": "object"}}}

func ask(t *testing.T, server *Server, conversation, request string, messages ...any) (string, map[string]any) {
	t.Helper()
	response := callMessages(t, server, map[string]any{
		"body":       map[string]any{"model": "claude-test", "max_tokens": 100, "tools": readTools, "messages": messages},
		"request_id": request, "session_id": conversation, "stream": false,
	})
	if response.Code != http.StatusOK {
		t.Fatalf("%s: status=%d body=%s", request, response.Code, response.Body.String())
	}
	var reply map[string]any
	if err := json.Unmarshal(response.Body.Bytes(), &reply); err != nil {
		t.Fatal(err)
	}
	text, _ := replyText(t, response.Body.Bytes())
	return text, reply
}

func user(content any) map[string]any { return map[string]any{"role": "user", "content": content} }
func assistant(content any) map[string]any {
	return map[string]any{"role": "assistant", "content": content}
}
func textBlock(text string) map[string]any { return map[string]any{"type": "text", "text": text} }
func toolResult(id, text string) map[string]any {
	return map[string]any{"type": "tool_result", "tool_use_id": id, "content": text}
}

func liveProcesses(server *Server) int {
	server.mu.Lock()
	defer server.mu.Unlock()
	return len(server.sessions)
}

// The progress summary Claude Code asks of a running agent carries the
// results of the calls that finished so far beside its ask. It must neither
// hand them to the turn parked at those calls nor wait on the others: it is
// answered by a process resuming a copy of the transcript cut before the
// calls, and the turn goes on in place when the caller's own results come.
func TestASideAskBesideAParkedTurnLeavesItAlone(t *testing.T) {
	server, configDir := branchTestServer(t)
	first := user("read both")
	_, parked := ask(t, server, "conv-side", "s1", first)
	blocks, _ := parked["content"].([]any)
	if parked["stop_reason"] != "tool_use" || len(blocks) != 2 {
		t.Fatalf("the turn should park at both calls: %v", parked)
	}
	a := blocks[0].(map[string]any)["id"].(string)
	b := blocks[1].(map[string]any)["id"].(string)

	started := time.Now()
	side, _ := ask(t, server, "conv-side", "s2", first, assistant(blocks),
		user([]any{toolResult(a, "A-TEXT"), textBlock("Describe your most recent action in 3-5 words")}))
	if side != "Reading two files" || time.Since(started) > 10*time.Second {
		t.Fatalf("side ask: %q after %s", side, time.Since(started))
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 2 || !runs[1].Resumed || runs[1].Lines != 1 || runs[1].Sessions != 1 || runs[1].SID == runs[0].SID {
		t.Fatalf("the side ask should resume a copy cut before the calls: %+v", runs)
	}
	inputs := readJSONLines[fakeInput](t, filepath.Join(configDir, "test-inputs"))
	told := inputs[len(inputs)-1].Text
	if !strings.Contains(told, "The conversation went on as follows") || strings.Contains(told, "prior conversation context") || !strings.Contains(told, "[tool use: Read]") {
		t.Fatalf("the side ask should be told only what follows the cut: %q", told)
	}

	done, _ := ask(t, server, "conv-side", "s3", first, assistant(blocks),
		user([]any{toolResult(a, "A-TEXT"), toolResult(b, "B-TEXT")}))
	if done != "A-TEXT + B-TEXT" {
		t.Fatalf("the parked turn should go on in place: %q", done)
	}
	if runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs")); len(runs) != 2 {
		t.Fatalf("no process should have started for the turn's results: %+v", runs)
	}
	if n := liveProcesses(server); n != 1 {
		t.Fatalf("the side ask's process should be let go, %d live", n)
	}
	copyPath := filepath.Join(configDir, "projects", "-work", runs[1].SID+".jsonl")
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		if _, err := os.Stat(copyPath); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the side ask's transcript copy should be removed")
		}
	}
}

// A suggestion asked right after a reply is answered beside the
// conversation; the user's next turn still goes on in place.
func TestTheNextTurnAfterASideAskGoesOnInPlace(t *testing.T) {
	server, configDir := branchTestServer(t)
	hello := user("hello")
	reply, _ := ask(t, server, "conv-suggest", "g1", hello)
	if reply != "echo: hello" {
		t.Fatalf("first: %q", reply)
	}
	suggestion, _ := ask(t, server, "conv-suggest", "g2", hello, assistant([]any{textBlock(reply)}),
		user("[SUGGESTION MODE: Suggest what the user might naturally type next.]"))
	if suggestion != "run the tests" {
		t.Fatalf("suggestion: %q", suggestion)
	}
	next, _ := ask(t, server, "conv-suggest", "g3", hello, assistant([]any{textBlock(reply)}), user("next"))
	if next != "echo: next" {
		t.Fatalf("the next turn should be told only its own words in place: %q", next)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	inputs := readJSONLines[fakeInput](t, filepath.Join(configDir, "test-inputs"))
	if len(runs) != 2 || !runs[1].Resumed || runs[1].Lines != 2 || inputs[len(inputs)-1].SID != runs[0].SID {
		t.Fatalf("runs=%+v inputs=%+v", runs, inputs)
	}
}

// A conversation whose process is gone (the idle reaper, a worker restart)
// goes on from its transcript, told only its new turn.
func TestALostProcessGoesOnFromItsTranscript(t *testing.T) {
	server, configDir := branchTestServer(t)
	hello := user("hello")
	reply, _ := ask(t, server, "conv-lost", "l1", hello)
	stopTestSessions(server)
	again, _ := ask(t, server, "conv-lost", "l2", hello, assistant(reply), user("again"))
	if again != "echo: again" {
		t.Fatalf("the conversation should go on from its transcript: %q", again)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 2 || !runs[1].Resumed || runs[1].SID != runs[0].SID {
		t.Fatalf("its own transcript should be resumed as it is: %+v", runs)
	}
}

// A history that moved on from where the process left it (a turn taken
// back and asked again) goes on from the reply both still share.
func TestAHistoryThatMovedOnGoesOnFromWhereItSplit(t *testing.T) {
	server, configDir := branchTestServer(t)
	one := user("one")
	r1, _ := ask(t, server, "conv-split", "x1", one)
	if r2, _ := ask(t, server, "conv-split", "x2", one, assistant(r1), user("two")); r2 != "echo: two" {
		t.Fatalf("second turn: %q", r2)
	}
	r3, _ := ask(t, server, "conv-split", "x3", one, assistant(r1), user("three"))
	if r3 != "echo: three" {
		t.Fatalf("the split turn should be told only its own words: %q", r3)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 2 || !runs[1].Resumed || runs[1].Lines != 2 || runs[1].SID == runs[0].SID {
		t.Fatalf("a copy cut after the shared reply should be resumed: %+v", runs)
	}
	if n := liveProcesses(server); n != 1 {
		t.Fatalf("the process the conversation left should be let go, %d live", n)
	}
}

// A tool call Claude Code makes without its tool_use in the stream is handed
// back as one instead of the turn waiting until the caller gives up.
func TestATurnNeverWaitsOnACallItsStreamDidNotShow(t *testing.T) {
	server, _ := branchTestServer(t)
	started := time.Now()
	_, reply := ask(t, server, "conv-hidden", "h1", user("hidden"))
	blocks, _ := reply["content"].([]any)
	if reply["stop_reason"] != "tool_use" || len(blocks) != 1 || blocks[0].(map[string]any)["id"] != "toolu_hidden" || time.Since(started) > 5*time.Second {
		t.Fatalf("the hidden call should be handed back: %v after %s", reply, time.Since(started))
	}
	got, _ := ask(t, server, "conv-hidden", "h2", user("hidden"), assistant(blocks), user([]any{toolResult("toolu_hidden", "H")}))
	if got != "got: H" {
		t.Fatalf("its result should go on in place: %q", got)
	}
}

// Words two replies of the transcript share don't say which one the
// request goes on from: the cut is made at an earlier message that does.
func TestACutSkipsRepliesTheTranscriptHoldsTwice(t *testing.T) {
	sid := "11111111-2222-4333-8444-555555555555"
	line := func(kind, id string, content any) string {
		row := map[string]any{"type": kind, "sessionId": sid, "message": map[string]any{"id": id, "role": kind, "content": content}}
		encoded, _ := json.Marshal(row)
		return string(encoded) + "\n"
	}
	data := line("user", "", "one") +
		line("assistant", "m1", []any{map[string]any{"type": "thinking", "thinking": "hm"}}) +
		line("assistant", "m1", []any{textBlock("first")}) +
		line("user", "", "two") +
		line("assistant", "m2", []any{textBlock("ok")}) +
		line("user", "", "three") +
		line("assistant", "m3", []any{textBlock("ok")})
	index := indexTranscript(sid, "/x/"+sid+".jsonl", []byte(data))
	messages := []any{user("one"), assistant("first"), user("two"), assistant("ok"), user("four")}
	cut := cutFor([]*transcriptIndex{index}, messages, 4)
	if cut == nil || cut.from != 2 || cut.before || cut.whole {
		t.Fatalf("cut=%+v", cut)
	}
	if kept := strings.Split(strings.TrimSuffix(data[:cut.at], "\n"), "\n"); len(kept) != 3 || !strings.Contains(kept[2], `"first"`) {
		t.Fatalf("the copy should end with the reply both share: %q", kept)
	}
	if cut := cutFor([]*transcriptIndex{index}, []any{user("x"), assistant("nowhere"), user("y")}, 2); cut != nil {
		t.Fatalf("no cut was expected: %+v", cut)
	}
}

func TestSideAsksAreTheOnesClaudeCodeMakes(t *testing.T) {
	for text, want := range map[string]bool{
		"[SUGGESTION MODE: Suggest what the user might naturally type next.]": true,
		"Describe your most recent action in 3-5 words.":                      true,
		"The user stepped away and is coming back. Recap.":                    true,
		"describe the weather in 3-5 words":                                   false,
		"please fix the tests":                                                false,
	} {
		payload := map[string]any{"messages": []any{user("hi"), assistant("hello"), user([]any{textBlock(text)})}}
		if got := sideAsk(payload); got != want {
			t.Errorf("sideAsk(%q)=%v", text, got)
		}
	}
}

func TestSystemPromptsCompareWithoutTheBillingHeader(t *testing.T) {
	a := "x-anthropic-billing-header: cc_version=1; cch=aaaa\nYou are a helper."
	b := "x-anthropic-billing-header: cc_version=1; cch=bbbb\nYou are a helper."
	if !sameSystem(a, b) || sameSystem(a, "You are another helper.") {
		t.Fatal("billing header lines must not tell conversations apart, and nothing else may be ignored")
	}
}

// A turn carrying a document runs as claude -p in a conversation of the
// interactive mode; the request with the results of the calls it parked at
// carries no document and asks for the interactive mode again. The process
// that made the calls still takes them. Its next turn, idle, does not: the
// conversation goes back to the interactive mode.
func TestAParkedDocumentTurnTakesItsResultsBackFromTheInteractiveMode(t *testing.T) {
	session := &cliSession{model: "claude-test", effort: "high", awaitingTools: true, shown: []string{"toolu_a", "toolu_b"}}
	interactive := sessionOptions{model: "claude-test", interactive: true, effort: "high"}
	both := map[string]mcpbridge.Result{"toolu_a": {}, "toolu_b": {}}
	if ok, why := session.takes(interactive, nil, both); !ok {
		t.Fatalf("the parked -p turn should take its results: %s", why)
	}
	if ok, _ := session.takes(interactive, nil, map[string]mcpbridge.Result{"toolu_a": {}}); ok {
		t.Fatal("a request that answers one of the two calls is not the turn's")
	}
	if ok, _ := session.takes(sessionOptions{model: "claude-other", interactive: true, effort: "high"}, nil, both); ok {
		t.Fatal("another model is not the parked turn's")
	}
	session.awaitingTools, session.shown, session.replied = false, nil, "done"
	if ok, _ := session.takes(sessionOptions{model: "claude-test", interactive: true, effort: "high"}, assistant("done"), nil); ok {
		t.Fatal("the next turn goes back to the interactive mode, not on in the -p process")
	}
	if ok, why := session.takes(sessionOptions{model: "claude-test", effort: "high"}, assistant("done"), nil); !ok {
		t.Fatalf("a -p next turn after its reply goes on in place: %s", why)
	}
}
