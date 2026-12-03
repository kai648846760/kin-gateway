package driver

import (
	"strings"
	"testing"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// A caller that adds a system turn at each tool call (the context left, a new
// date) keeps the same system prompt: the turns are told where it put them,
// and the conversation's process goes on.
func TestSystemTurnsMidConversationAreNotTheSystemPrompt(t *testing.T) {
	messages := []any{
		map[string]any{"role": "system", "content": "Answer briefly."},
		map[string]any{"role": "user", "content": "list the files"},
		map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "tool_use", "id": "toolu_1", "name": "ls", "input": map[string]any{}}}},
		map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": "toolu_1", "content": "a.go"}}},
		map[string]any{"role": "system", "content": "<total_tokens>900000 tokens left</total_tokens>"},
	}
	first := requestSystem(map[string]any{"system": "You are a helper.", "messages": messages[:4]}, "")
	later := requestSystem(map[string]any{"system": "You are a helper.", "messages": messages}, "")
	if first != later {
		t.Fatalf("a system turn after the conversation began moved the system prompt:\n%q\n%q", first, later)
	}
	if !strings.Contains(first, "Answer briefly.") || !strings.Contains(first, "You are a helper.") {
		t.Fatalf("the system field and the opening system turn are the system prompt: %q", first)
	}
	if strings.Contains(later, "total_tokens") {
		t.Fatalf("a note mid-conversation is no instruction of the prompt: %q", later)
	}
}

// A system turn told with the turn it came with: after the user turn, before
// the next one, and in the history where it sits.
func TestSystemTurnsAreToldWhereTheCallerPutThem(t *testing.T) {
	payload := map[string]any{"messages": []any{
		map[string]any{"role": "system", "content": "Answer briefly."},
		map[string]any{"role": "user", "content": "first"},
		map[string]any{"role": "system", "content": "# Environment\n - Primary working directory: /tmp"},
		map[string]any{"role": "assistant", "content": "done"},
		map[string]any{"role": "system", "content": "Today's date is 2026-12-04."},
		map[string]any{"role": "user", "content": "second"},
		map[string]any{"role": "system", "content": "<total_tokens>5 tokens left</total_tokens>"},
		map[string]any{"role": "system", "content": []any{}, "output_config": map[string]any{"effort": "high"}},
	}}
	// in place after the reply: the turn and the notes beside it
	input, err := cliInputFrom(payload, "Claude Code", 5)
	if err != nil {
		t.Fatal(err)
	}
	want := "System:\nToday's date is 2026-12-04.\n\nsecond\n\nSystem:\n<total_tokens>5 tokens left</total_tokens>"
	if input != want {
		t.Fatalf("the next turn carries its notes:\n%q\nwant\n%q", input, want)
	}
	// a new process told the whole history: each note where it sits; the
	// opening system turn and the environment report are no turn of it
	input, err = cliInputFrom(payload, "Claude Code", 0)
	if err != nil {
		t.Fatal(err)
	}
	text, _ := input.(string)
	if !strings.Contains(text, "User:\nfirst\n\nAssistant:\ndone\n\nSystem:\nToday's date is 2026-12-04.\n</conversation_history>") {
		t.Fatalf("the history holds the note where the caller put it: %q", text)
	}
	if strings.Count(text, "Today's date") != 1 || strings.Contains(text, "Answer briefly.") || strings.Contains(text, "Primary working directory") {
		t.Fatalf("each note is told once, the system prompt and the report never: %q", text)
	}
	if !strings.HasSuffix(text, "second\n\nSystem:\n<total_tokens>5 tokens left</total_tokens>") {
		t.Fatalf("the note after the turn follows it: %q", text)
	}
	// blocks: notes are text blocks around the turn's own
	payload["messages"].([]any)[5] = map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "second"}}}
	input, err = cliInputFrom(payload, "Claude Code", 5)
	if err != nil {
		t.Fatal(err)
	}
	blocks, _ := input.([]any)
	if len(blocks) != 3 || blocks[1].(map[string]any)["text"] != "second" {
		t.Fatalf("notes around the turn's blocks: %#v", input)
	}
}

// The results of a parked turn carry the system turns the caller sent with
// them, after the last result the process waits on; the caller's own map is
// left as it was.
func TestToolResultsCarryTheSystemTurnsBesideThem(t *testing.T) {
	results := map[string]mcpbridge.Result{
		"toolu_a": {Content: []map[string]any{{"type": "text", "text": "a"}}},
		"toolu_b": {Content: []map[string]any{{"type": "text", "text": "b"}}},
	}
	out := resultsWithSystemNotes(results, []string{"toolu_a", "toolu_b"}, []string{"System:\n<total_tokens>7 tokens left</total_tokens>"})
	if len(out["toolu_b"].Content) != 2 || out["toolu_b"].Content[1]["text"] != "System:\n<total_tokens>7 tokens left</total_tokens>" {
		t.Fatalf("the note follows the last result: %#v", out["toolu_b"])
	}
	if len(out["toolu_a"].Content) != 1 || len(results["toolu_b"].Content) != 1 {
		t.Fatal("other results, and the caller's map, are unchanged")
	}
	if got := resultsWithSystemNotes(results, []string{"toolu_a"}, nil); len(got["toolu_a"].Content) != 1 {
		t.Fatal("no notes, no change")
	}
}

// A parked turn takes its results though the caller's system prompt moved
// (a tool it loaded mid-turn): the turn keeps the prompt it started with. Its
// next turn, idle, is the new prompt's, and the log says what differed.
func TestAParkedTurnKeepsTheSystemPromptItStartedWith(t *testing.T) {
	session := &cliSession{model: "claude-test", system: "You are a helper.\nTools: a, b", effort: "high", awaitingTools: true, shown: []string{"toolu_a"}}
	moved := sessionOptions{model: "claude-test", system: "You are a helper.\nTools: a", effort: "high"}
	results := map[string]mcpbridge.Result{"toolu_a": {}}
	if ok, why := session.takes(moved, nil, results); !ok {
		t.Fatalf("the parked turn takes its results: %s", why)
	}
	if ok, why := session.takes(sessionOptions{model: "claude-test", system: moved.system, effort: "high", thinkOff: true}, nil, results); ok || !strings.Contains(why, "thinking off false -> true") {
		t.Fatalf("thinking turned off is not the turn's, and the reason says so: %v %q", ok, why)
	}
	session.awaitingTools, session.shown, session.replied = false, nil, "done"
	ok, why := session.takes(moved, assistant("done"), nil)
	if ok {
		t.Fatal("the next turn starts at the new prompt, in a new process")
	}
	if !strings.Contains(why, "system 29 chars #") || !strings.Contains(why, "first differs at 26") {
		t.Fatalf("the reason names the system prompt by length and where it differs: %q", why)
	}
	if strings.Contains(why, "helper") {
		t.Fatalf("the reason never quotes the prompt: %q", why)
	}
}
