package agenttui

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

func printLines(t *testing.T, out *bytes.Buffer) []map[string]any {
	t.Helper()
	var recs []map[string]any
	for _, l := range strings.Split(strings.TrimSpace(out.String()), "\n") {
		if l == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("bad line %q: %v", l, err)
		}
		recs = append(recs, m)
	}
	return recs
}

func eventTypes(recs []map[string]any) []string {
	var out []string
	for _, r := range recs {
		if r["type"] == "stream_event" {
			e := r["event"].(map[string]any)
			out = append(out, e["type"].(string))
		} else {
			out = append(out, r["type"].(string))
		}
	}
	return out
}

func TestAgyPrintStreamsTextAndUsage(t *testing.T) {
	var out bytes.Buffer
	s := &printShim{out: &out, ids: mcpbridge.NewCallIDs(), toolSteps: map[int]bool{}, model: "gemini-3.8-flash-low"}
	for _, l := range []string{
		`{"event":"init","init":{"model":"gemini-3.8-flash-low"}}`,
		`{"event":"step_update","step_update":{"step_index":0,"state":"DONE","step_type":"user_input"}}`,
		`{"event":"step_update","step_update":{"step_index":1,"state":"ACTIVE","step_type":"agent_response","text_delta":"O"}}`,
		`{"event":"step_update","step_update":{"step_index":1,"state":"DONE","step_type":"agent_response","text_delta":"K","usage":{"input_tokens":9800,"output_tokens":1,"cache_read_tokens":7}}}`,
		`{"event":"result","result":{"status":"SUCCESS","response":"OK","usage":{"input_tokens":9800,"output_tokens":1}}}`,
	} {
		s.event([]byte(l))
	}
	recs := printLines(t, &out)
	got := strings.Join(eventTypes(recs), ",")
	want := "message_start,content_block_start,content_block_delta,content_block_delta,content_block_stop,message_delta,message_stop,result"
	if got != want {
		t.Fatalf("events %s", got)
	}
	last := recs[len(recs)-1]
	if last["result"] != "OK" || last["is_error"] != false {
		t.Fatalf("result %v", last)
	}
	usage := last["usage"].(map[string]any)
	if usage["input_tokens"].(float64) != 9800 || usage["cache_read_input_tokens"].(float64) != 7 {
		t.Fatalf("usage %v", usage)
	}
}

func TestAgyPrintToolCallStopsWithTheIdTheHelperDerives(t *testing.T) {
	var out bytes.Buffer
	s := &printShim{out: &out, ids: mcpbridge.NewCallIDs(), toolSteps: map[int]bool{}, run: "run1"}
	call := `{"event":"step_update","step_update":{"step_index":4,"state":"ACTIVE","step_type":"tool","tool_name":"call_mcp_tool","tool_info":{"name":"call_mcp_tool","parameters":{"Arguments":{"city":"Paris","units":"c"},"ServerName":"kin","ToolName":"get_weather"}}}}`
	s.event([]byte(`{"event":"step_update","step_update":{"step_index":2,"state":"ACTIVE","step_type":"tool","tool_name":"read_file","tool_info":{"parameters":{"Path":"/h/.gemini/antigravity-cli/mcp/kin/get_weather.json"}}}}`))
	s.event([]byte(call))
	s.event([]byte(call)) // the same step again is not a second call
	recs := printLines(t, &out)
	if got := strings.Join(eventTypes(recs), ","); got != "message_start,content_block_start,content_block_delta,content_block_stop,message_delta,message_stop" {
		t.Fatalf("events %s", got)
	}
	block := recs[1]["event"].(map[string]any)["content_block"].(map[string]any)
	// the helper sees the same call through MCP, keys in any order
	want := mcpbridge.CallID("run1", "get_weather", json.RawMessage(`{"units":"c","city":"Paris"}`), 0)
	if block["id"] != want || block["name"] != mcpbridge.ToolPrefix+"get_weather" {
		t.Fatalf("tool_use %v, want id %s", block, want)
	}
	if stop := recs[4]["event"].(map[string]any)["delta"].(map[string]any)["stop_reason"]; stop != "tool_use" {
		t.Fatalf("stop %v", stop)
	}
	// after the tool returns, the reply is a message of its own
	out.Reset()
	s.event([]byte(`{"event":"step_update","step_update":{"step_index":5,"state":"DONE","step_type":"agent_response","text_delta":"Sunny.","usage":{"input_tokens":5,"output_tokens":2}}}`))
	s.event([]byte(`{"event":"result","result":{"status":"SUCCESS","response":"Sunny."}}`))
	if got := strings.Join(eventTypes(printLines(t, &out)), ","); !strings.HasPrefix(got, "message_start,content_block_start,content_block_delta") || !strings.HasSuffix(got, "message_stop,result") {
		t.Fatalf("after tool %s", got)
	}
}

func TestAgyPrintTurnErrorIsAFailedResult(t *testing.T) {
	var out bytes.Buffer
	s := &printShim{out: &out, ids: mcpbridge.NewCallIDs(), toolSteps: map[int]bool{}}
	s.event([]byte(`{"event":"result","result":{"status":"ERROR","error":"RESOURCE_EXHAUSTED: quota"}}`))
	recs := printLines(t, &out)
	if len(recs) != 1 || recs[0]["is_error"] != true || recs[0]["api_error_status"].(float64) != 429 {
		t.Fatalf("%v", recs)
	}
}

func TestAgyPrintSavesImagesForViewFile(t *testing.T) {
	dir := t.TempDir()
	n := 0
	png := base64.StdEncoding.EncodeToString([]byte("\x89PNG fake"))
	text, _, err := turnInput(json.RawMessage(`[{"type":"text","text":"what is this?"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"`+png+`"}}]`), filepath.Join(dir, ".kin-files"), &n, viewFileRef)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, ".kin-files", "attachment-1.png")
	if !strings.Contains(text, "what is this?") || !strings.Contains(text, path) {
		t.Fatalf("%q", text)
	}
	if b, _ := os.ReadFile(path); string(b) != "\x89PNG fake" {
		t.Fatalf("saved %q", b)
	}
}

func TestTheGateLetsThroughOnlyTheCallersToolsAndTheirFiles(t *testing.T) {
	args := []string{"--allow-mcp", "kin", "--allow-read", "/h/.gemini/antigravity-cli/mcp/kin", "--allow-read", "/w/.kin-files"}
	decide := func(in string) string {
		var out bytes.Buffer
		if err := Gate(args, strings.NewReader(in), &out); err != nil {
			t.Fatal(err)
		}
		var got map[string]string
		_ = json.Unmarshal(out.Bytes(), &got)
		return got["decision"]
	}
	cases := map[string]string{
		`{"toolCall":{"name":"call_mcp_tool","parameters":{"ServerName":"kin","ToolName":"x"}}}`:                   "allow",
		`{"toolCall":{"name":"call_mcp_tool","args":{"ServerName":"other","ToolName":"x"}}}`:                       "deny",
		`{"toolCall":{"name":"read_file","parameters":{"Path":"/h/.gemini/antigravity-cli/mcp/kin/x.json"}}}`:      "allow",
		`{"toolCall":{"name":"view_file","parameters":{"Path":"/w/.kin-files/attachment-1.png"}}}`:                 "allow",
		`{"toolCall":{"name":"read_file","parameters":{"Path":"/h/.gemini/antigravity-cli/mcp/kin/../../oauth"}}}`: "deny",
		`{"toolCall":{"name":"run_command","parameters":{"CommandLine":"ls"}}}`:                                    "deny",
	}
	for in, want := range cases {
		if got := decide(in); got != want {
			t.Errorf("%s: %s, want %s", in, got, want)
		}
	}
}

func TestAgyMCPConfigGetsTheKinEntryAndKeepsOthers(t *testing.T) {
	home := t.TempDir()
	path := filepath.Join(home, ".gemini", "config", "mcp_config.json")
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	_ = os.WriteFile(path, []byte(`{"mcpServers":{"mine":{"command":"x"}}}`), 0o600)
	if err := agyMCPEntry(home, "/usr/local/bin/kin-worker"); err != nil {
		t.Fatal(err)
	}
	var cfg struct {
		MCPServers map[string]map[string]any `json:"mcpServers"`
	}
	raw, _ := os.ReadFile(path)
	_ = json.Unmarshal(raw, &cfg)
	if cfg.MCPServers["mine"] == nil || cfg.MCPServers["kin"]["command"] != "/usr/local/bin/kin-worker" {
		t.Fatalf("%s", raw)
	}
}

func TestAgyPrintErrorsReadAsTheirCause(t *testing.T) {
	unknown := "invalid model selection (--model \"claude-sonnet-4-6\" --effort \"\"): model claude-sonnet-4-6 is not recognized as a known model or custom model in settings\nAvailable models:\n  Gemini 4 Hydrogen (High)"
	if agyErrorStatus(unknown) != 400 || agyErrorCode(unknown) != CodeModelNotSupported {
		t.Fatalf("status=%d code=%q", agyErrorStatus(unknown), agyErrorCode(unknown))
	}
	busy := "API error (attempt 3): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-high"
	if agyErrorStatus(busy) != 529 || agyErrorCode(busy) != "overloaded_error" {
		t.Fatalf("status=%d code=%q", agyErrorStatus(busy), agyErrorCode(busy))
	}
	if agyErrorStatus("quota exhausted") != 429 || agyErrorCode("quota exhausted") != "" {
		t.Fatal("a quota is 429")
	}
}
