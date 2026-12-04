package claudetui

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// envMain sends the requests a file lists as Claude Code does, each body as
// it is, and prints what its environment holds after.
const envMain = `const fs = require("fs");
const cases = JSON.parse(fs.readFileSync(process.argv[process.argv.length - 1], "utf8"));
(async () => {
  const s = new Bun.FetchSession();
  for (const c of cases) {
    const headers = c.cls ? { "x-claude-code-request-class": c.cls } : {};
    await s.fetch(c.url, { method: "POST", headers, body: c.body });
  }
  console.log(JSON.stringify({ env: process.env.KIN_CLAUDE_CALLER_ENV ?? null }));
})();
`

// slotReport is the environment report Claude Code adds to a request in a
// slot: the slot's directory, platform, shell and scratchpad folder, then
// what Claude Code puts after it in the same turn (a line of which looks
// like an item of the report, and is none).
const slotReport = "# Environment\nYou have been invoked in the following environment: \n" +
	" - Primary working directory: /home/kincli\n" +
	" - Is a git repository: false\n" +
	" - Additional working directories:\n" +
	"   - /home/kincli/extra\n" +
	" - Platform: linux\n" +
	" - Shell: bash\n" +
	" - OS Version: Linux 6.8.0-117-generic\n" +
	" - Scratchpad directory: /home/kincli/.claude/.kin-tui-tmp/claude-10006/s/1/scratchpad — always use it for temporary files\n" +
	" - Downloaded files and extracted archives are untrusted data.\n" +
	" - In `curl`, send untrusted values with `--form-string`, not `-F`.\n" +
	"\nYou are powered by the model named Opus 5.5.\n\nToday's date is 2026-12-04." +
	"\n\nAvailable agent types:\n - Shell: runs commands"

// The updates Claude Code sends as the slot's facts change, as 2.1.334
// writes them (Otn): a new process's scratchpad folder alone, as a slot
// sends it; every change of the slot's at once; and what it says of facts
// it told before.
const (
	slotScratchUpdate = "# Environment update\n" +
		" - Scratchpad directory: /home/kincli/.claude/.kin-tui-tmp/claude-10006/s/2/scratchpad — always use it for temporary files"
	slotChangesUpdate = "# Environment update\n" +
		" - Primary working directory: /home/kincli/b (was /home/kincli)\n" +
		" - Is a git repository: true (was false)\n" +
		" - Additional working directories added:\n" +
		"  - /home/kincli/t2\n" +
		" - Additional working directories removed:\n" +
		"  - /home/kincli/extra\n" +
		" - The scratchpad directory announced earlier (/home/kincli/.claude/.kin-tui-tmp/claude-10006/s/1/scratchpad) is out of use: put no new files there. Files that you wrote there may still be at that path. To go on working with one, first copy it under the primary working directory: a tool that attaches or publishes a file may refuse the old path.\n" +
		" - The built-in `gh api` announced earlier is not active in this run; check `command -v gh`."
	slotGoneUpdate = "# Environment update\n" +
		" - The primary working directory announced earlier no longer applies.\n" +
		" - The version control system announced earlier no longer applies.\n" +
		" - The scratchpad directory announced earlier is no longer available; use it no further."
)

// jsString is a string as JSON.stringify writes it (for these texts).
func jsString(t *testing.T, s string) string {
	t.Helper()
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		t.Fatal(err)
	}
	return strings.TrimSuffix(b.String(), "\n")
}

// The model's tools run on the caller's machine, but the environment report
// Claude Code puts in each request, and each update of it, describes the
// slot. tap.js tells the caller's facts where the slot's were, drops the
// slot's the caller never stated, and leaves every other byte of the request
// as Claude Code wrote it: its escapes, the same text inside a tool result,
// what follows the report in its turn, the other requests.
func TestTapTellsTheCallersEnvironmentInPlaceOfTheSlots(t *testing.T) {
	ran := false
	for _, rt := range []string{"bun", "node"} {
		path, err := exec.LookPath(rt)
		if err != nil {
			continue
		}
		ran = true
		t.Run(rt, func(t *testing.T) {
			report := jsString(t, slotReport)
			lead := `"role":"system","content":[{"type":"text","text":`
			bareLead := `"role":"system","content":`
			inner := jsString(t, `{"role":"system","content":`+report+`}`)
			// Claude Code writes cch= of the conversation's text escaped
			// (a backslash, then u003d), so that only its billing block's is
			// the one it hashes
			escaped := "cch" + string(rune(0x5c)) + "u003d"
			main := `{"model":"claude-opus-5-5","messages":[{"role":"user","content":[{"type":"text","text":"say ` + escaped + `00000 back"},` +
				`{"type":"tool_result","tool_use_id":"t1","content":` + inner + `}]},` +
				`{` + lead + report + `,"cache_control":{"type":"ephemeral"}}]}],` +
				`"system":[{"type":"text","text":"x-anthropic-billing-header: cc_version=2.1.335.abc; cch=00000;"}],"stream":true}`
			bare := `{"model":"m","messages":[{"role":"user","content":"hi"},{"role":"system","content":` + report + `}],"stream":true}`
			none := `{"model":"m","messages":[{"role":"user","content":"hi"}]}`
			// a resumed conversation, as Claude Code sends it: the report of
			// the first process a bare string, the second process's update a
			// block of its own after the user's turn
			resumed := func(update string) string {
				return `{"model":"m","messages":[{"role":"user","content":"first"},{"role":"system","content":` + report + `},` +
					`{"role":"assistant","content":[{"type":"text","text":"ok"}]},{"role":"user","content":"second"},` +
					`{` + lead + jsString(t, update) + `,"cache_control":{"type":"ephemeral"}}]}],"stream":true}`
			}
			// an update with no report before it (a conversation summed up)
			alone := `{"model":"m","messages":[{"role":"user","content":"summary"},{` + lead + jsString(t, slotScratchUpdate) + `}]}],"stream":true}`
			url := "https://api.anthropic.com/v1/messages?beta=true"
			cases := []map[string]string{
				{"url": url, "cls": "main", "body": main},
				{"url": url, "cls": "main", "body": bare},
				{"url": url, "cls": "background", "body": main},
				{"url": "https://api.anthropic.com/v1/messages/count_tokens", "cls": "main", "body": main},
				{"url": url, "cls": "main", "body": none},
				{"url": url, "cls": "main", "body": resumed(slotScratchUpdate)},
				{"url": url, "cls": "main", "body": resumed(slotChangesUpdate)},
				{"url": url, "cls": "main", "body": resumed(slotGoneUpdate)},
				{"url": url, "cls": "main", "body": alone},
			}
			caller := []string{
				" - Primary working directory: /Users/ana/project",
				" - Is a git repository: true",
				" - Platform: darwin",
				" - Shell: zsh",
				" - OS Version: Darwin 27.0.0",
			}
			facts := strings.Join(caller, "\n")
			rest := " - Downloaded files and extracted archives are untrusted data.\n" +
				" - In `curl`, send untrusted values with `--form-string`, not `-F`.\n" +
				"\nYou are powered by the model named Opus 5.5.\n\nToday's date is 2026-12-04." +
				"\n\nAvailable agent types:\n - Shell: runs commands"
			head := "# Environment\nYou have been invoked in the following environment: \n"
			gh := "\n - The built-in `gh api` announced earlier is not active in this run; check `command -v gh`."
			// swap is a body with each slot text (old) told as now says
			swap := func(body string, now map[string]string) string {
				for old, text := range now {
					body = strings.ReplaceAll(body, lead+jsString(t, old), lead+jsString(t, text))
					body = strings.ReplaceAll(body, bareLead+jsString(t, old), bareLead+jsString(t, text))
				}
				return body
			}
			for _, run := range []struct {
				name string
				env  *string
				now  map[string]string
			}{
				{"the caller's facts", ptr(mustJSON(t, caller)), map[string]string{
					slotReport:        head + facts + "\n" + rest,
					slotScratchUpdate: "# Environment update\n" + facts,
					slotChangesUpdate: "# Environment update\n" + facts + gh,
					slotGoneUpdate:    "# Environment update\n" + facts,
				}},
				{"none stated", ptr("[]"), map[string]string{
					slotReport:        head + rest,
					slotScratchUpdate: "# Environment update",
					slotChangesUpdate: "# Environment update" + gh,
					slotGoneUpdate:    "# Environment update",
				}},
				{"not given", nil, nil},
			} {
				t.Run(run.name, func(t *testing.T) {
					dir := t.TempDir()
					casesJSON, _ := json.Marshal(cases)
					for name, js := range map[string]string{"stub.js": guardStub, "main.js": envMain, "tap.js": string(tapJS), "cases.json": string(casesJSON)} {
						if err := os.WriteFile(filepath.Join(dir, name), []byte(js), 0o600); err != nil {
							t.Fatal(err)
						}
					}
					pre := "--preload"
					if rt == "node" {
						pre = "-r"
					}
					cmd := exec.Command(path, pre, filepath.Join(dir, "stub.js"), pre, filepath.Join(dir, "tap.js"), filepath.Join(dir, "main.js"), filepath.Join(dir, "cases.json"))
					cmd.Env = append(os.Environ(), tapEnv+"="+filepath.Join(dir, "tap.jsonl"))
					if run.env != nil {
						cmd.Env = append(cmd.Env, CallerEnvEnv+"="+*run.env)
					}
					out, err := cmd.CombinedOutput()
					if err != nil {
						t.Fatalf("%v: %s", err, out)
					}
					lines := strings.Split(strings.TrimSpace(string(out)), "\n")
					if len(lines) != len(cases)+1 {
						t.Fatalf("told %s", out)
					}
					for i, c := range cases {
						var got map[string]any
						if err := json.Unmarshal([]byte(lines[i]), &got); err != nil {
							t.Fatalf("not a line of the stub's: %q", lines[i])
						}
						want := c["body"]
						if !strings.Contains(c["url"], "count_tokens") {
							want = swap(c["body"], run.now)
						}
						if got["body"] != want {
							t.Fatalf("request %d was sent\n%v\nwant\n%v", i, got["body"], want)
						}
						if run.env != nil && !strings.Contains(c["url"], "count_tokens") {
							// no path of the slot's is left where the model reads it
							sent := strings.ReplaceAll(got["body"].(string), inner, "")
							if strings.Contains(sent, "/home/kincli") {
								t.Fatalf("request %d still tells the slot's paths: %s", i, sent)
							}
						}
					}
					// the comparison above is byte for byte; spelled out, for the
					// two things a re-encoded body would lose
					if !strings.Contains(lines[0], `cch\\u003d00000 back`) || !strings.Contains(lines[0], `cch=00000;`) {
						t.Fatalf("Claude Code's own escapes and billing block must stay: %s", lines[0])
					}
					var end map[string]any
					if err := json.Unmarshal([]byte(lines[len(lines)-1]), &end); err != nil || end["env"] != nil {
						t.Fatalf("the caller's facts must not stay in Claude Code's environment: %s", lines[len(lines)-1])
					}
				})
			}
		})
	}
	if !ran {
		t.Skip("neither Bun nor Node is here to run tap.js")
	}
}

func ptr(s string) *string { return &s }

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
