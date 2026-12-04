package driver

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
)

// lockedBuffer collects the log of a test; the worker logs from many
// goroutines.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureLog(t *testing.T) *lockedBuffer {
	t.Helper()
	logs := &lockedBuffer{}
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	return logs
}

func systemTurn(text string) map[string]any { return map[string]any{"role": "system", "content": text} }

func toolUse(id, name string, input map[string]any) map[string]any {
	return map[string]any{"type": "tool_use", "id": id, "name": name, "input": input}
}

func list(items ...any) []any { return items }

// A conversation that comes to a slot holding none of it is resumed as a
// transcript of the slot written from the request: its turns as they were
// (an image stays an image), no thinking of another seat, and the process is
// told only the new turn with the note beside it.
func TestAHistoryNewToTheSlotIsResumedAsItsOwnTranscript(t *testing.T) {
	server, configDir := branchTestServer(t)
	logs := captureLog(t)
	png := map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}
	reply, _ := ask(t, server, "conv-native", "n1",
		user("one"),
		assistant(list(map[string]any{"type": "thinking", "thinking": "hm", "signature": "c2ln"}, textBlock("first"))),
		user(list(textBlock("look"), png)),
		assistant("seen"),
		systemTurn("Today's date is 2026-12-04."),
		user("now"))
	if reply != "echo: System:\nToday's date is 2026-12-04.\n\nnow" {
		t.Fatalf("only the new turn and its note should be told: %q", reply)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 1 || !runs[0].Resumed || runs[0].Continued || !runs[0].Chained || runs[0].Sessions != runs[0].Lines || runs[0].Written != runs[0].Lines {
		t.Fatalf("a transcript written for the slot should be resumed: %+v", runs)
	}
	want := []string{"u:text:one", "a:text:first", "u:text:look", "u:image", "a:text:seen"}
	if !reflect.DeepEqual(runs[0].Shape, want) {
		t.Fatalf("the history as turns:\n%q\nwant\n%q", runs[0].Shape, want)
	}
	if !strings.Contains(logs.String(), "the history written from the request (4 message(s))") || strings.Contains(logs.String(), "pastes the whole history") {
		t.Fatalf("the log should say the history was written: %s", logs.String())
	}
}

// A hop inside a tool loop: the call and its results are written, and the
// process is told Claude Code's own words to go on with the turn, once its
// tools are there — never started to go on by itself, which it did before
// its MCP tools were connected and so ended the turn with none. The
// conversation then goes on in place, and from that transcript once its
// process is gone.
func TestAToolLoopHopGoesOnFromItsResults(t *testing.T) {
	server, configDir := branchTestServer(t)
	call := toolUse("toolu_hop1", "Read", map[string]any{"file_path": "a.txt"})
	got, _ := ask(t, server, "conv-hop", "t1",
		user("read it"), assistant(list(textBlock("reading"), call)), user(list(toolResult("toolu_hop1", "A-TEXT"))))
	if got != "continued: A-TEXT" {
		t.Fatalf("the turn should go on from its results: %q", got)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	want := []string{"u:text:read it", "a:text:reading", "a:tool:toolu_hop1:mcp__kin__Read", "u:result:toolu_hop1:A-TEXT"}
	if len(runs) != 1 || !runs[0].Continued || runs[0].Auto || !runs[0].Linked || !runs[0].Chained || !reflect.DeepEqual(runs[0].Shape, want) {
		t.Fatalf("the call and its results should be written and gone on with: %+v", runs)
	}
	if inputs := readJSONLines[fakeInput](t, filepath.Join(configDir, "test-inputs")); len(inputs) != 1 || inputs[0].Text != continueTurnInput {
		t.Fatalf("only Claude Code's own continue should be told: %+v", inputs)
	}

	next, _ := ask(t, server, "conv-hop", "t2",
		user("read it"), assistant(list(textBlock("reading"), call)), user(list(toolResult("toolu_hop1", "A-TEXT"))),
		assistant(list(textBlock(got))), user("thanks"))
	if next != "echo: thanks" || len(readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))) != 1 {
		t.Fatalf("the next turn should go on in place: %q", next)
	}

	stopTestSessions(server)
	more, _ := ask(t, server, "conv-hop", "t3",
		user("read it"), assistant(list(textBlock("reading"), call)), user(list(toolResult("toolu_hop1", "A-TEXT"))),
		assistant(list(textBlock(got))), user("thanks"), assistant("echo: thanks"), user("more"))
	runs = readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if more != "echo: more" || len(runs) != 2 || runs[1].SID != runs[0].SID || runs[1].Continued {
		t.Fatalf("the written transcript should be resumed as it is: %q %+v", more, runs)
	}
}

// A process lost while parked at its calls: the request with every result
// keeps the call message as the slot wrote it, writes the results after it,
// and the process is told to go on with the turn.
func TestALostParkedTurnGoesOnFromItsResults(t *testing.T) {
	server, configDir := branchTestServer(t)
	first := user("read both")
	_, parked := ask(t, server, "conv-park", "p1", first)
	blocks, _ := parked["content"].([]any)
	if parked["stop_reason"] != "tool_use" || len(blocks) != 2 {
		t.Fatalf("the turn should park at both calls: %v", parked)
	}
	a := blocks[0].(map[string]any)["id"].(string)
	b := blocks[1].(map[string]any)["id"].(string)
	stopTestSessions(server)

	done, _ := ask(t, server, "conv-park", "p2", first, assistant(blocks), user(list(toolResult(a, "A-TEXT"), toolResult(b, "B-TEXT"))))
	if done != "continued: A-TEXT + B-TEXT" {
		t.Fatalf("the turn should go on from its results: %q", done)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	want := []string{"u:text:read both", "a:tool:" + a + ":mcp__kin__Read", "a:tool:" + b + ":mcp__kin__Read", "u:result:" + a + ":A-TEXT", "u:result:" + b + ":B-TEXT"}
	if len(runs) != 2 || runs[1].SID == runs[0].SID || !runs[1].Continued || runs[1].Auto || !runs[1].Linked || runs[1].Written != 1 || runs[1].Sessions != runs[1].Lines || !reflect.DeepEqual(runs[1].Shape, want) {
		t.Fatalf("the slot's call message should be kept and only the results written: %+v", runs)
	}
}

// A side ask carrying every result is answered beside the turn, not taken
// for the turn going on: its step is told, as for some of the results.
func TestASideAskWithEveryResultIsNotTheTurnGoneOn(t *testing.T) {
	server, configDir := branchTestServer(t)
	first := user("read both")
	_, parked := ask(t, server, "conv-side-all", "q1", first)
	blocks, _ := parked["content"].([]any)
	a := blocks[0].(map[string]any)["id"].(string)
	b := blocks[1].(map[string]any)["id"].(string)
	side, _ := ask(t, server, "conv-side-all", "q2", first, assistant(blocks),
		user(list(toolResult(a, "A-TEXT"), toolResult(b, "B-TEXT"), textBlock("Describe your most recent action in 3-5 words"))))
	if side != "Reading two files" {
		t.Fatalf("side ask: %q", side)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 2 || runs[1].Continued || runs[1].Lines != 1 {
		t.Fatalf("the side ask should resume a copy cut before the calls and be told the step: %+v", runs)
	}
}

// A history that cannot be written as a transcript (an id the API would not
// take) is pasted as before, and the log says why.
func TestAHistoryItCannotWriteIsPastedAndTheLogSaysWhy(t *testing.T) {
	server, _ := branchTestServer(t)
	logs := captureLog(t)
	reply, _ := ask(t, server, "conv-paste", "w1",
		user("go"), assistant(list(toolUse("call.1", "Read", map[string]any{}))), user(list(toolResult("call.1", "X"))),
		assistant("done"), user("next"))
	if !strings.Contains(reply, "prior conversation context") {
		t.Fatalf("the history should be pasted: %q", reply)
	}
	if !strings.Contains(logs.String(), "pastes the whole history (5 message(s)); could not write it as a transcript of the slot: ") {
		t.Fatalf("the log should say why it pasted: %s", logs.String())
	}
}

// System turns are written with the user turn beside them: after the one
// they follow, after tool results, and one after the last reply is the
// current turn's.
func TestNativeTurnsKeepTheSystemNotesWhereTheCallerPutThem(t *testing.T) {
	messages := []any{
		systemTurn("Answer briefly."),
		user("first"),
		systemTurn("Today's date is 2026-12-04."),
		assistant(list(toolUse("toolu_1", "ls", nil))),
		user(list(toolResult("toolu_1", "a.go"))),
		systemTurn("<total_tokens>9 tokens left</total_tokens>"),
		assistant("ok"),
		systemTurn("late note"),
		user("next"),
	}
	turns, pending, err := nativeTurns(messages, 0, 8)
	if err != nil {
		t.Fatal(err)
	}
	if len(turns) != 4 || turns[0].content != "first\n\nSystem:\nToday's date is 2026-12-04." {
		t.Fatalf("turns: %#v", turns)
	}
	if call := turns[1].content.([]any)[0].(map[string]any); call["name"] != "mcp__kin__ls" || call["id"] != "toolu_1" {
		t.Fatalf("the call should keep its id under the bridged name: %#v", call)
	}
	results := turns[2].content.([]any)
	last := results[len(results)-1].(map[string]any)
	if results[0].(map[string]any)["type"] != "tool_result" || !strings.Contains(stringValue(last["text"]), "total_tokens") {
		t.Fatalf("the note should follow the results: %#v", results)
	}
	if !reflect.DeepEqual(pending, []string{"System:\nlate note"}) {
		t.Fatalf("the note after the last reply is the current turn's: %q", pending)
	}
}

func TestNativeContentIsWhatTheAPITakes(t *testing.T) {
	content, err := nativeUserContent(list(textBlock("see"), map[string]any{"type": "thinking", "thinking": "x"}, toolResult("toolu_a", "r")))
	if err != nil {
		t.Fatal(err)
	}
	blocks := content.([]any)
	if len(blocks) != 2 || blocks[0].(map[string]any)["type"] != "tool_result" || blocks[1].(map[string]any)["text"] != "see" {
		t.Fatalf("results first, thinking left out: %#v", blocks)
	}
	if _, err := nativeUserContent(list(toolResult("call.1", "r"))); err == nil {
		t.Fatal("an id the API would not take cannot be written")
	}
	out, err := nativeAssistantContent(list(
		map[string]any{"type": "thinking", "thinking": "x", "signature": "s"},
		textBlock("x"),
		map[string]any{"type": "tool_use", "id": "toolu_b", "name": "my tool.v2", "input": "not an object"},
	))
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 {
		t.Fatalf("thinking should be left out: %#v", out)
	}
	call := out[1].(map[string]any)
	if call["name"] != "mcp__kin__"+bridgeToolName("my tool.v2") || !reflect.DeepEqual(call["input"], map[string]any{}) {
		t.Fatalf("the call as the slot's process knows it: %#v", call)
	}
}

func readTranscriptRows(t *testing.T, path string) []map[string]any {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("%q: %v", line, err)
		}
		rows = append(rows, row)
	}
	return rows
}

// The lines are Claude Code's: a parent chain, one line per block of an
// assistant message under one id, results naming the line of their call.
func TestAWrittenTranscriptIsClaudeCodesShape(t *testing.T) {
	dir := t.TempDir()
	turns := []nativeTurn{
		{role: "user", content: "hi"},
		{role: "assistant", content: list(textBlock("let me look"), toolUse("toolu_w", "mcp__kin__Read", map[string]any{}))},
		{role: "user", content: list(toolResult("toolu_w", "r"))},
	}
	written, err := writeNativeTranscript(dir, nil, 0, turns, "/w", "2.1.335", "claude-test")
	if err != nil {
		t.Fatal(err)
	}
	rows := readTranscriptRows(t, filepath.Join(dir, written.sid+".jsonl"))
	if len(rows) != 4 || written.written != 3 {
		t.Fatalf("rows=%d written=%d", len(rows), written.written)
	}
	for i, row := range rows {
		if row["sessionId"] != written.sid || row["version"] != "2.1.335" || row["cwd"] != "/w" || row["userType"] != "external" || row["isSidechain"] != false {
			t.Fatalf("row %d: %v", i, row)
		}
		if i == 0 && row["parentUuid"] != nil || i > 0 && row["parentUuid"] != rows[i-1]["uuid"] {
			t.Fatalf("row %d breaks the chain: %v", i, row)
		}
	}
	if rows[0]["promptId"] == nil || rows[3]["promptId"] != nil {
		t.Fatal("a prompt has a promptId, a result does not")
	}
	m1, m2 := rows[1]["message"].(map[string]any), rows[2]["message"].(map[string]any)
	if m1["id"] != m2["id"] || m1["stop_reason"] != "tool_use" || m1["model"] != "claude-test" {
		t.Fatalf("one assistant message, one line per block: %v %v", m1, m2)
	}
	if rows[3]["sourceToolAssistantUUID"] != rows[2]["uuid"] || rows[3]["toolUseResult"] != "r" {
		t.Fatalf("the result should name its call's line: %v", rows[3])
	}

	// after a kept prefix: its session id becomes the new one, and the
	// written lines go on from its last line, its cwd and version
	old := "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
	prefix := `{"type":"user","uuid":"u-1","parentUuid":null,"cwd":"/p","version":"2.1.300","sessionId":"` + old + `","message":{"role":"user","content":"read"}}` + "\n" +
		`{"type":"assistant","uuid":"a-1","parentUuid":"u-1","cwd":"/p","version":"2.1.300","sessionId":"` + old + `","message":{"id":"msg_1","role":"assistant","content":[{"type":"tool_use","id":"toolu_p","name":"mcp__kin__Read","input":{}}]}}` + "\n"
	index := indexTranscript(old, filepath.Join(dir, old+".jsonl"), []byte(prefix))
	written, err = writeNativeTranscript("", index, len(prefix), []nativeTurn{{role: "user", content: list(toolResult("toolu_p", "r2"))}}, "/w", "2.1.335", "claude-test")
	if err != nil {
		t.Fatal(err)
	}
	rows = readTranscriptRows(t, filepath.Join(dir, written.sid+".jsonl"))
	if len(rows) != 3 || rows[0]["sessionId"] != written.sid || rows[1]["sessionId"] != written.sid {
		t.Fatalf("the prefix should be the new session's: %v", rows)
	}
	if rows[2]["parentUuid"] != "a-1" || rows[2]["sourceToolAssistantUUID"] != "a-1" || rows[2]["cwd"] != "/p" || rows[2]["version"] != "2.1.300" {
		t.Fatalf("the result should go on from the kept call: %v", rows[2])
	}
}

func TestCLIVersionIsReadOnce(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "claude")
	count := filepath.Join(dir, "count")
	if err := os.WriteFile(script, []byte("#!/bin/sh\necho x >> "+count+"\necho '2.1.335 (Claude Code)'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if v := cliVersion(script); v != "2.1.335" {
		t.Fatalf("version %q", v)
	}
	if v := cliVersion(script); v != "2.1.335" {
		t.Fatalf("version %q", v)
	}
	if data, _ := os.ReadFile(count); strings.Count(string(data), "x") != 1 {
		t.Fatalf("the executable should be asked once: %q", data)
	}
	if v := cliVersion(filepath.Join(dir, "missing")); v != "" {
		t.Fatalf("no executable, no version: %q", v)
	}
}

// User turns no reply followed (a raw API caller's failed request, sent
// again with the next) end no transcript: they are told with the new turn,
// as one user message, as the API reads them.
func TestUserTurnsNoReplyFollowedAreToldWithTheNewOne(t *testing.T) {
	server, configDir := branchTestServer(t)
	logs := captureLog(t)
	reply, _ := ask(t, server, "conv-dangling", "d1", user("one"), assistant("first"), user("lost"), user("now"))
	if reply != "echo: lost\nnow" {
		t.Fatalf("the turn no reply followed should be told with the new one: %q", reply)
	}
	runs := readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if len(runs) != 1 || !runs[0].Resumed || !reflect.DeepEqual(runs[0].Shape, []string{"u:text:one", "a:text:first"}) {
		t.Fatalf("the transcript should end at the reply: %+v", runs)
	}
	if !strings.Contains(logs.String(), "tells the new turn with the 1 user turn(s) before it no reply followed") {
		t.Fatalf("log: %s", logs.String())
	}

	first, _ := ask(t, server, "conv-dangling-first", "d2", user("a"), user("b"))
	runs = readJSONLines[fakeRun](t, filepath.Join(configDir, "test-runs"))
	if first != "echo: a\nb" || len(runs) != 2 || runs[1].Resumed {
		t.Fatalf("with no reply yet the user turns are the first turn: %q %+v", first, runs)
	}

	// tool results no reply followed cannot be told as words beside calls
	// the transcript holds: the history is pasted, and the log says why
	pasted, _ := ask(t, server, "conv-dangling-results", "d3",
		user("go"), assistant(list(toolUse("toolu_d1", "Read", map[string]any{}))), user(list(toolResult("toolu_d1", "X"))), user("now"))
	if !strings.Contains(pasted, "prior conversation context") || !strings.Contains(logs.String(), "the history ends in tool results no reply followed") {
		t.Fatalf("pasted=%q log=%s", pasted, logs.String())
	}
}
