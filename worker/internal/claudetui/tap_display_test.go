package claudetui

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// displayMain makes requests as the interactive mode does: compact JSON,
// thinking configured on its own, earlier thinking blocks in the history.
const displayMain = `const url = "https://api.anthropic.com/v1/messages?beta=true";
const history = [{ role: "user", content: "hi" }, { role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "text", text: "a \"thinking\":{ b" }] }, { role: "user", content: "next" }];
const body = (thinking) => JSON.stringify({ model: "m", messages: history, ...(thinking === undefined ? {} : { thinking }), stream: true });
(async () => {
  const s = new Bun.FetchSession();
  const ask = (u, b, kind) => s.fetch(u, { method: "POST", headers: { "x-claude-code-request-class": kind || "main" }, body: b });
  await ask(url, body({ type: "adaptive", display: "omitted" }));
  await ask(url, body({ type: "adaptive", display: "updates" }), "side");
  await ask(url, body({ type: "adaptive" }));
  await ask(url, body({ type: "enabled", budget_tokens: 2048 }));
  await ask(url, body({ type: "adaptive", display: "summarized" }));
  await ask(url, body({ type: "disabled" }));
  await ask(url, body({ type: "between_tools" }));
  await ask(url, body(undefined));
  await ask("https://api.anthropic.com/v1/messages/count_tokens", body({ type: "adaptive", display: "omitted" }));
  console.log(JSON.stringify({ displayEnv: process.env.KIN_CLAUDE_THINKING_DISPLAY || null }));
})();
`

// The interactive mode takes no --thinking-display and asks "omitted" (or
// "updates") on its own; tap.js asks the run's display in every request
// that thinks, the body otherwise byte for byte Claude Code's, and leaves
// alone one that doesn't think or asks it already. With no display, or one
// it doesn't ask, every request goes as it was.
func TestTapAsksTheRunsThinkingDisplay(t *testing.T) {
	history := `"messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"thinking","thinking":"","signature":"sig"},{"type":"text","text":"a \"thinking\":{ b"}]},{"role":"user","content":"next"}]`
	body := func(thinking string) string {
		if thinking == "" {
			return `{"model":"m",` + history + `,"stream":true}`
		}
		return `{"model":"m",` + history + `,"thinking":` + thinking + `,"stream":true}`
	}
	sent := []string{
		`{"type":"adaptive","display":"omitted"}`,
		`{"type":"adaptive","display":"updates"}`,
		`{"type":"adaptive"}`,
		`{"type":"enabled","budget_tokens":2048}`,
		`{"type":"adaptive","display":"summarized"}`,
		`{"type":"disabled"}`,
		`{"type":"between_tools"}`,
		``,
		`{"type":"adaptive","display":"omitted"}`,
	}
	summarized := []string{
		`{"type":"adaptive","display":"summarized"}`,
		`{"type":"adaptive","display":"summarized"}`,
		`{"type":"adaptive","display":"summarized"}`,
		`{"type":"enabled","budget_tokens":2048,"display":"summarized"}`,
		`{"type":"adaptive","display":"summarized"}`,
		`{"type":"disabled"}`,
		`{"type":"between_tools"}`,
		``,
		`{"type":"adaptive","display":"omitted"}`,
	}
	ran := false
	for _, rt := range []string{"bun", "node"} {
		path, err := exec.LookPath(rt)
		if err != nil {
			continue
		}
		ran = true
		for _, c := range []struct {
			name, display string
			want          []string
		}{
			{"summarized", "summarized", summarized},
			{"none", "", sent},
			{"unknown", "updates", sent},
		} {
			t.Run(rt+"/"+c.name, func(t *testing.T) {
				dir := t.TempDir()
				for name, js := range map[string]string{"stub.js": guardStub, "main.js": displayMain, "tap.js": string(tapJS)} {
					if err := os.WriteFile(filepath.Join(dir, name), []byte(js), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				pre := "--preload"
				if rt == "node" {
					pre = "-r"
				}
				cmd := exec.Command(path, pre, filepath.Join(dir, "stub.js"), pre, filepath.Join(dir, "tap.js"), filepath.Join(dir, "main.js"))
				cmd.Env = append(os.Environ(), tapEnv+"="+filepath.Join(dir, "tap.jsonl"))
				if c.display != "" {
					cmd.Env = append(cmd.Env, DisplayEnv+"="+c.display)
				}
				out, err := cmd.CombinedOutput()
				if err != nil {
					t.Fatalf("%v: %s", err, out)
				}
				lines := strings.Split(strings.TrimSpace(string(out)), "\n")
				if len(lines) != len(c.want)+1 {
					t.Fatalf("told %s", out)
				}
				for i, w := range c.want {
					var got map[string]any
					if json.Unmarshal([]byte(lines[i]), &got) != nil {
						t.Fatalf("not a line of the stub's: %q", lines[i])
					}
					if got["body"] != body(w) {
						t.Fatalf("request %d was sent\n%v\nwant\n%v", i, got["body"], body(w))
					}
				}
				if !strings.Contains(lines[len(lines)-1], `"displayEnv":null`) {
					t.Fatalf("the display must not be handed on to what Claude Code runs: %s", lines[len(lines)-1])
				}
			})
		}
	}
	if !ran {
		t.Skip("neither Bun nor Node is here to run tap.js")
	}
}

func TestThinkingDisplayIsTheBridgesFlag(t *testing.T) {
	for args, want := range map[string]string{
		"-p --effort high --thinking-display summarized --verbose": "summarized",
		"-p --thinking-display omitted":                            "omitted",
		"-p --thinking-display updates":                            "",
		"-p --thinking disabled":                                   "",
		"-p --thinking-display":                                    "",
	} {
		if got := thinkingDisplay(strings.Fields(args)); got != want {
			t.Errorf("thinkingDisplay(%q)=%q, want %q", args, got, want)
		}
	}
}
