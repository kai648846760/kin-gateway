package claudetui

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// callsStub stands in for Bun's FetchSession: each request gets an SSE
// reply whose message_start carries the usage the test named for it.
const callsStub = `if (!globalThis.Bun) globalThis.Bun = {};
const reply = (usage) => new Response(
  new ReadableStream({ start(c) {
    const enc = new TextEncoder();
    c.enqueue(enc.encode('event: message_start\ndata: ' + JSON.stringify({ type: "message_start", message: { id: "m", usage } }) + '\n\n'));
    c.enqueue(enc.encode('event: message_delta\ndata: ' + JSON.stringify({ type: "message_delta", usage: { output_tokens: 3 } }) + '\n\n'));
    c.enqueue(enc.encode('event: message_stop\ndata: ' + JSON.stringify({ type: "message_stop" }) + '\n\n'));
    c.close();
  } }),
  { headers: { "content-type": "text/event-stream" } });
// callsStub: a side request answered whole (a title, a classifier) gets
// JSON; the turn's own gets SSE
Bun.FetchSession = class {
  async fetch(input, init) {
    const url0 = String((input && input.url) || input);
    const cls0 = (new Headers((init && init.headers) || undefined)).get("x-claude-code-request-class") || "";
    if (cls0 !== "" && cls0 !== "main")
      return new Response(JSON.stringify({ type: "message", usage: { input_tokens: 700, output_tokens: 7 } }), { headers: { "content-type": "application/json" } });
    const url = String((input && input.url) || input);
    // the turn's own is /v1/messages; a cache touch names its endpoint
    return reply({ input_tokens: /\/v1\/messages\/./.test(url) || (new Headers((init && init.headers) || undefined)).get("x-claude-code-request-class") !== "main" ? 1000 : 10, output_tokens: 3 });
  }
};
`

// callsMain makes the requests a -p run does: the turn's own, a title
// beside it, and a cache touch (which keeps the class main).
const callsMain = `(async () => {
  const s = new Bun.FetchSession();
  const ask = (cls, path) => s.fetch("https://api.anthropic.com" + path + "?beta=true", {
    method: "POST",
    headers: { "x-claude-code-request-class": cls },
    body: JSON.stringify({ model: "m", stream: true }),
  });
  await ask("main", "/v1/messages");
  await ask("summary-extraction", "/v1/messages");
  await ask("main", "/v1/messages/cache_touch");
  console.log("done");
})();
`

// A calls-only tap (a -p run: no KIN_CLAUDE_TAP) copies the requests
// Claude Code makes beside the turn, and nothing of the turn's own: their
// usage is what the gateway would never see. The turn's own stream is the
// bridge's already, and copying it here would only cost.
func TestCallTapReportsTheCallsBesideTheTurn(t *testing.T) {
	ran := false
	for _, rt := range []string{"bun", "node"} {
		path, err := exec.LookPath(rt)
		if err != nil {
			continue
		}
		ran = true
		t.Run(rt, func(t *testing.T) {
			dir := t.TempDir()
			for name, js := range map[string]string{"stub.js": callsStub, "main.js": callsMain, "tap.js": string(tapJS)} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(js), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			pre := "--preload"
			if rt == "node" {
				pre = "-r"
			}
			calls := filepath.Join(dir, "calls.jsonl")
			cmd := exec.Command(path, pre, filepath.Join(dir, "stub.js"), pre, filepath.Join(dir, "tap.js"), filepath.Join(dir, "main.js"))
			// the calls-only tap: KIN_CLAUDE_CALLS, and no KIN_CLAUDE_TAP
			cmd.Env = append(os.Environ(), CallsEnv+"="+calls)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			data, err := os.ReadFile(calls)
			if err != nil {
				t.Fatalf("the tap wrote no calls: %v", err)
			}
			var got []SideCall
			for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
				if strings.TrimSpace(line) == "" {
					continue
				}
				var c SideCall
				if err := json.Unmarshal([]byte(line), &c); err != nil {
					t.Fatalf("not a call: %q", line)
				}
				got = append(got, c)
			}
			if len(got) != 2 {
				t.Fatalf("reported %d calls, want the summary and the cache touch: %v", len(got), got)
			}
			if got[0].Class != "summary-extraction" || got[0].Path != "/v1/messages" {
				t.Fatalf("first call is %+v", got[0])
			}
			if got[1].Class != "main" || got[1].Path != "/v1/messages/cache_touch" {
				t.Fatalf("second call is %+v", got[1])
			}
			// the summary was answered whole (JSON); the cache touch
			// streamed. Each reports its own usage.
			if got[0].Usage.InputTokens != 700 || got[0].Usage.OutputTokens != 7 {
				t.Fatalf("the summary's usage is %+v", got[0].Usage)
			}
			if got[1].Usage.InputTokens != 1000 || got[1].Usage.OutputTokens != 3 {
				t.Fatalf("the cache touch's usage is %+v", got[1].Usage)
			}
		})
	}
	if !ran {
		t.Skip("neither Bun nor Node is here to run tap.js")
	}
}

// The tap the interactive helper uses still copies the turn's own stream
// (KIN_CLAUDE_TAP) and reports the calls beside it.
func TestTapCopiesTheTurnAndReportsTheCalls(t *testing.T) {
	ran := false
	for _, rt := range []string{"bun", "node"} {
		path, err := exec.LookPath(rt)
		if err != nil {
			continue
		}
		ran = true
		t.Run(rt, func(t *testing.T) {
			dir := t.TempDir()
			for name, js := range map[string]string{"stub.js": callsStub, "main.js": callsMain, "tap.js": string(tapJS)} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(js), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			pre := "--preload"
			if rt == "node" {
				pre = "-r"
			}
			stream, calls := filepath.Join(dir, "tap.jsonl"), filepath.Join(dir, "calls.jsonl")
			cmd := exec.Command(path, pre, filepath.Join(dir, "stub.js"), pre, filepath.Join(dir, "tap.js"), filepath.Join(dir, "main.js"))
			cmd.Env = append(os.Environ(), tapEnv+"="+stream, CallsEnv+"="+calls)
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
			// the turn's own stream is copied: an opening and its events
			body, _ := os.ReadFile(stream)
			if !strings.Contains(string(body), `"cls":"main"`) {
				t.Fatalf("the turn's stream isn't copied:\n%s", body)
			}
			// and the calls beside it are reported, the turn's own not
			data, _ := os.ReadFile(calls)
			var got []SideCall
			for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
				if strings.TrimSpace(line) == "" {
					continue
				}
				var c SideCall
				if json.Unmarshal([]byte(line), &c) != nil {
					t.Fatalf("not a call: %q", line)
				}
				got = append(got, c)
			}
			if len(got) != 2 {
				t.Fatalf("reported %d calls, want 2: %v", len(got), got)
			}
		})
	}
	if !ran {
		t.Skip("neither Bun nor Node is here to run tap.js")
	}
}

// A side request's stream is no turn's: the bridge is told nothing of it,
// and a turn waits for none of them.
func TestTapSideStreamIsNotTheTurns(t *testing.T) {
	l := &lines{}
	tp, write := testTap(t, l)
	tr := newTranslator(l)
	tr.tap = tp
	write(`{"tap":"on"}`)
	write(`{"s":1,"open":true,"cls":"summary-extraction","path":"/v1/messages"}`)
	for _, e := range []string{
		`{"type":"message_start","message":{"id":"side_1","usage":{"input_tokens":900,"output_tokens":0}}}`,
		`{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`,
		`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}`,
		`{"type":"message_stop"}`,
	} {
		write(`{"s":1,"e":` + e + `}`)
	}
	write(`{"s":1,"end":"done"}`)
	if got := kinds(l); len(got) != 0 {
		t.Fatalf("the bridge was told %v of a side request", got)
	}
	if tp.going(false) {
		t.Fatal("a side request holds the turn open")
	}
}

// A bare opening (a test's, no class) is the turn's own stream.
func TestTapBareOpeningIsTheTurns(t *testing.T) {
	l := &lines{}
	tp, write := testTap(t, l)
	write(`{"tap":"on"}`, `{"s":1,"open":true}`)
	tp.read()
	if !tp.going(true) {
		t.Fatal("a bare opening is no stream")
	}
}

// The calls the CLI made beside a turn are told before the turn's result:
// the bridge takes the result as the turn's end, so a call told after it
// would land on the next request, or on none.
func TestShimReportsCallsBeforeTheTurnEnds(t *testing.T) {
	out := runShim(t, []string{"FAKE_TAP=1"}, append([]string{fakePath(t)}, pArgs...), []string{"hello"}, 11)
	var kinds []string
	for _, m := range out[1:] {
		if e, ok := m["event"].(map[string]any); ok {
			kinds = append(kinds, e["type"].(string))
			continue
		}
		kinds = append(kinds, m["type"].(string))
	}
	at := func(kind string) int {
		for i, k := range kinds {
			if k == kind {
				return i
			}
		}
		return -1
	}
	calls, result := at("cli_usage"), at("result")
	if calls < 0 {
		t.Fatalf("the shim told no calls: %v", kinds)
	}
	if result < 0 || calls > result {
		t.Fatalf("the calls came at %d, the result at %d: %v", calls, result, kinds)
	}
	raw, _ := json.Marshal(out[calls+1]["calls"])
	if !strings.Contains(string(raw), "summary-extraction") || !strings.Contains(string(raw), "900") {
		t.Fatalf("the calls told are %s", raw)
	}
}
