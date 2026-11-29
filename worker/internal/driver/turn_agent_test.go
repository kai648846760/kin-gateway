package driver

import (
	"encoding/json"
	"testing"
)

func TestAnAgentScreensParkedCallBecomesToolUse(t *testing.T) {
	var events []string
	state := newTurnState(true, func(e map[string]any) error {
		events = append(events, stringValue(e["type"]))
		return nil
	}, nil)
	state.model = "gpt-6-luna"
	calls := []*parkedCall{{id: "toolu_kin1", name: "get_weather", args: json.RawMessage(`{"city":"Paris"}`)}}
	if err := state.parkedToolUse(calls); err != nil {
		t.Fatal(err)
	}
	out, err := state.finish("tool_use")
	if err != nil {
		t.Fatal(err)
	}
	want := "message_start,content_block_start,content_block_delta,content_block_stop,message_delta,message_stop"
	if got := joinTypes(events); got != want {
		t.Fatalf("events %s", got)
	}
	block := out["content"].([]any)[0].(map[string]any)
	if block["id"] != "toolu_kin1" || block["name"] != "get_weather" || block["input"].(map[string]any)["city"] != "Paris" || out["model"] != "gpt-6-luna" {
		t.Fatalf("%v", out)
	}
}

func TestAReplyGoingOnWithoutMessageStartGetsOne(t *testing.T) {
	var events []string
	state := newTurnState(true, func(e map[string]any) error {
		events = append(events, stringValue(e["type"]))
		return nil
	}, nil)
	_ = state.observe(map[string]any{"type": "content_block_start", "index": 0, "content_block": map[string]any{"type": "text", "text": ""}})
	if len(events) != 2 || events[0] != "message_start" {
		t.Fatalf("%v", events)
	}
}

func joinTypes(v []string) string {
	out := ""
	for i, s := range v {
		if i > 0 {
			out += ","
		}
		out += s
	}
	return out
}
