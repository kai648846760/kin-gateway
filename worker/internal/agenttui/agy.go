//go:build darwin || linux

package agenttui

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
	"github.com/kai648846760/kin-gateway/worker/internal/tuidrive"
)

// agy drives Google's Antigravity CLI (tried with agy 1.5.20), as the agy-tui
// agy's community plugins do: HOME is the slot's, the sign-in kept
// in a file there (SSH_CONNECTION set, never a keyring); the folder is
// trusted for the session only (--settings); AGENTS.md holds the
// instructions, .agents/skills.json leaves agy's bundled skills out and a
// PreToolUse hook (.agents/hooks.json) denies every tool call. The footer
// says "? for shortcuts" while agy waits and "esc to cancel" in a turn. A
// conversation's transcript is
// ~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl:
// a USER_INPUT row per message, PLANNER_RESPONSE rows with the model's words
// and the step's tokens.
//
// Which conversation is the session's is read, never guessed: agy writes
// its log to a file of the session's own (--log-file), which says "Created
// conversation <id>"; agy's cache/last_conversations.json maps the workdir
// to it too. (Its default log is named to the second, so sessions started
// together shared one, and the newest transcript holding the message's
// first words was another conversation's as often as not.)
type agy struct {
	home string
	file string
	// workdir is the session's; logFile is agy's log for this process alone,
	// read as far as logOffset.
	workdir   string
	logFile   string
	logOffset int64
	// convID is the session's conversation, from the log (or the cache).
	convID string
	// model is the one asked for; agy says in its log whether it resolved it
	// (modelSet, the label it went with) or fell back (modelMissing).
	model        string
	modelSet     string
	modelMissing bool
	modelWaited  bool
	// ineligible is why Google refused the account, from the log: agy then
	// sends nothing and waits at its prompt. warned is agy's own warning that
	// the account is ineligible: when its check ends before the message is
	// typed, agy takes no input and logs nothing else (prod vm-15, the first
	// session after a restart: a 502 after 25 s).
	ineligible string
	warned     string
}

// agyCapacityTries is how many "no capacity" errors in a row end a turn with
// 529 (agy keeps retrying the model on its own).
const agyCapacityTries = 3

// agyLine is the head of a line of agy's log ("W1203 23:17:53.140797 391
// server_oauth.go:133] "): what follows it is agy's own words, never the
// caller's message (which agy logs quoted, after "HandleUserInput called
// with text:").
const agyLine = `^[IWEF]\d{4} [\d:.]+\s+\d+ \S+:\d+\] `

var (
	agyCreated      = regexp.MustCompile(agyLine + `Created conversation ([0-9a-fA-F-]{36})`)
	agyModelMissing = regexp.MustCompile(agyLine + `Failed to resolve model flag `)
	agyModelSet     = regexp.MustCompile(agyLine + `Propagating selected model override to backend: label="([^"]*)"`)
	// agy logs, as it holds the message back: "Not sending user message:
	// Eligibility check failed: Your current account is not eligible …"
	agyNotSent = regexp.MustCompile(agyLine + `(?:Not sending user message|SendUserMessage failed)[^:]*: (?:send failed; already reported to the user: )?((?i:eligibility check failed).*)`)
	// and as its account check comes back: "Account ineligible: Your current
	// account is not eligible for Antigravity, because …"
	agyWarned = regexp.MustCompile(agyLine + `(Account ineligible: .*)`)
)

// agyBundledSkills are agy's own skills, kept out of a session (the plugin's
// list); the ones under builtin/skills are added as found.
var agyBundledSkills = []string{
	"agy-customizations", "antigravity-guide", "antigravity_guide", "automation", "conversations",
	"generative_ui", "mcp-app-development", "migrate-agent-settings", "migrate-workflows",
	"native_swarm", "permissioned-github", "plugin", "run-workflow", "swarm", "swarm_monitor",
	"swarm_narrator", "swarm_pane", "ui-plugin-navigation",
}

func (a *agy) name() string { return "agy" }

func (a *agy) dir() string { return filepath.Join(a.home, ".gemini", "antigravity-cli") }

func (a *agy) glob() string {
	return filepath.Join(a.dir(), "brain", "*", ".system_generated", "logs", "transcript_full.jsonl")
}

func writeJSON(path string, v any) error {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, append(b, '\n'), 0o600)
}

// agyLogFile is the session's agy log, beside its workdir (agy may look
// through the workdir; the log is not the conversation's).
func agyLogFile(workdir string) string { return filepath.Clean(workdir) + ".agy.log" }

func (a *agy) prepare(spec Spec) error {
	a.workdir, a.logFile, a.model = spec.Workdir, agyLogFile(spec.Workdir), strings.TrimSpace(spec.Model)
	// onboarding done: agy asks nothing before its prompt
	onboarding := filepath.Join(a.dir(), "cache", "onboarding.json")
	if _, err := os.Stat(onboarding); err != nil {
		if err := writeJSON(onboarding, map[string]any{"consumerOnboardingComplete": true, "onboardingComplete": true}); err != nil {
			return err
		}
	}
	tools := spec.MCPSpec != ""
	if err := os.WriteFile(filepath.Join(spec.Workdir, "AGENTS.md"), []byte(agentInstructions(AgentAgy, spec.System, tools)+"\n"), 0o600); err != nil {
		return err
	}
	// the slot's agy MCP config lists the kin bridge (each session's agy finds
	// its own caller tools through KIN_MCP_SPEC)
	if spec.Helper != "" {
		if err := agyMCPEntry(spec.Home, spec.Helper); err != nil {
			return err
		}
	}
	skills := append([]string(nil), agyBundledSkills...)
	if entries, err := os.ReadDir(filepath.Join(a.dir(), "builtin", "skills")); err == nil {
		for _, e := range entries {
			if e.IsDir() {
				skills = append(skills, e.Name())
			}
		}
	}
	agents := filepath.Join(spec.Workdir, ".agents")
	if err := writeJSON(filepath.Join(agents, "skills.json"), map[string]any{"exclude": skills}); err != nil {
		return err
	}
	if len(spec.Gate) > 0 {
		// the gate lets through the caller's tools, reads of their schema
		// files, and reads of the files the caller sent
		gate := append([]string(nil), spec.Gate...)
		if tools {
			gate = append(gate, "--allow-mcp", mcpbridge.ServerName, "--allow-read", agyMCPSchemaDir(spec.Home))
		}
		gate = append(gate, "--allow-read", filesDir(spec))
		quoted := make([]string, len(gate))
		for i, p := range gate {
			quoted[i] = "'" + strings.ReplaceAll(p, "'", `'\''`) + "'"
		}
		hooks := map[string]any{"kin-tool-gate": map[string]any{
			"PreToolUse": []any{map[string]any{"matcher": "*", "hooks": []any{
				map[string]any{"type": "command", "command": strings.Join(quoted, " "), "timeout": 10},
			}}},
		}}
		if err := writeJSON(filepath.Join(agents, "hooks.json"), hooks); err != nil {
			return err
		}
	}
	return nil
}

func agyEffort(e string) string {
	switch strings.ToLower(strings.TrimSpace(e)) {
	case "low", "medium", "high", "xhigh", "max":
		return strings.ToLower(strings.TrimSpace(e))
	case "minimal", "none":
		return "low"
	case "ultra":
		// Codex's level above max; agy's levels stop at max
		return "max"
	}
	return ""
}

// agySettings are the session's --settings: the workspace trusted, and the
// caller's MCP tools allowed (agy asks before an MCP call otherwise).
func agySettings(spec Spec) map[string]any {
	merged := map[string]any{}
	for k, v := range spec.Settings {
		merged[k] = v
	}
	merged["trustedWorkspaces"] = []string{spec.Workdir}
	if spec.MCPSpec != "" {
		merged["permissions"] = map[string]any{"allow": []string{"mcp(" + mcpbridge.ServerName + "/*)", "mcp(" + mcpbridge.ServerName + ")"}}
	}
	return merged
}

func (a *agy) args(spec Spec) []string {
	merged := agySettings(spec)
	settings, _ := json.Marshal(merged)
	args := []string{"--settings", string(settings), "--log-file", agyLogFile(spec.Workdir)}
	if spec.Model != "" {
		args = append(args, "--model", spec.Model)
	}
	if e := agyEffort(spec.Effort); e != "" {
		args = append(args, "--effort", e)
	}
	return args
}

func (a *agy) cleanup() {
	if a.logFile != "" {
		_ = os.Remove(a.logFile)
	}
}

// readLog reads what agy logged since the last read: the conversation it
// created, and whether it took the model asked for.
func (a *agy) readLog() {
	if a.logFile == "" {
		return
	}
	f, err := os.Open(a.logFile)
	if err != nil {
		return
	}
	defer f.Close()
	if _, err := f.Seek(a.logOffset, io.SeekStart); err != nil {
		return
	}
	br := bufio.NewReaderSize(f, 1<<16)
	for {
		line, err := br.ReadString('\n')
		if err != nil {
			// a line not yet ended is read whole next time
			return
		}
		a.logOffset += int64(len(line))
		if m := agyNotSent.FindStringSubmatch(line); m != nil && a.ineligible == "" {
			a.ineligible = strings.TrimSpace(m[1])
		}
		if m := agyWarned.FindStringSubmatch(line); m != nil && a.warned == "" {
			a.warned = strings.TrimSpace(m[1])
		}
		if m := agyCreated.FindStringSubmatch(line); m != nil && a.convID == "" {
			a.convID = strings.ToLower(m[1])
		}
		if a.model != "" && a.modelSet == "" && !a.modelMissing {
			if agyModelMissing.MatchString(line) {
				a.modelMissing = true
			} else if m := agyModelSet.FindStringSubmatch(line); m != nil {
				a.modelSet = m[1]
			}
		}
		// agy also logs, as the fallback took place, the label it went with
		if a.modelMissing && a.modelSet == "" {
			if m := agyModelSet.FindStringSubmatch(line); m != nil {
				a.modelSet = m[1]
			}
		}
	}
}

// conversation is the session's conversation id: from its log, else from
// agy's map of workdirs to their last conversation.
func (a *agy) conversation() string {
	a.readLog()
	if a.convID != "" {
		return a.convID
	}
	raw, err := os.ReadFile(filepath.Join(a.dir(), "cache", "last_conversations.json"))
	if err != nil {
		return ""
	}
	var byDir map[string]any
	if json.Unmarshal(raw, &byDir) != nil {
		return ""
	}
	for _, dir := range []string{a.workdir, filepath.Clean(a.workdir)} {
		if id, ok := byDir[dir].(string); ok && id != "" {
			return id
		}
	}
	return ""
}

// guard ends the session's first turn before it is sent when agy did not
// take the model asked for: agy falls back to its default model on a name
// its account does not list (logging "Failed to resolve model flag"), and
// the answer would be billed as the model asked for.
func (a *agy) guard(string) error {
	a.readLog()
	if a.ineligible != "" {
		return &statusError{status: 403, msg: agyIneligibleMessage(a.ineligible), code: CodeAccountIneligible}
	}
	if a.model == "" {
		return nil
	}
	if !a.modelWaited {
		// agy resolves the flag a moment after its prompt is up
		a.modelWaited = true
		for end := time.Now().Add(3 * time.Second); a.modelSet == "" && !a.modelMissing && time.Now().Before(end); {
			time.Sleep(pollInterval)
			a.readLog()
		}
	}
	if !a.modelMissing {
		return nil
	}
	msg := fmt.Sprintf("Antigravity: this account has no model %q", a.model)
	if a.modelSet != "" {
		msg += fmt.Sprintf(" (agy would answer with %s instead)", a.modelSet)
	}
	return &statusError{status: 400, msg: msg, code: CodeModelNotSupported}
}

// stalled says why a turn that got no answer, or whose message agy did not
// take, failed: agy refused the account. Its warning alone does not end a
// turn while one may still run; once nothing came of the message, it is
// the reason.
func (a *agy) stalled() error {
	a.readLog()
	why := a.ineligible
	if why == "" {
		why = a.warned
	}
	if why == "" {
		return nil
	}
	return &statusError{status: 403, msg: agyIneligibleMessage(why), code: CodeAccountIneligible}
}

func (a *agy) env(spec Spec) []string {
	env := []string{
		"HOME=" + spec.Home,
		// the sign-in in a file under HOME, never the system keyring
		"SSH_CONNECTION=127.0.0.1 0 127.0.0.1 0",
		"AGY_CLI_DISABLE_AUTO_UPDATE=true",
		"TERM=xterm-256color",
	}
	if spec.MCPSpec != "" {
		env = append(env, mcpbridge.SpecEnv+"="+spec.MCPSpec)
	}
	return env
}

// agy opens the caller's files itself (view_file).
func (a *agy) fileRef(f attachment) string { return viewFileRef(f) }

func (a *agy) pastes([]attachment) []string { return nil }

// agyPlan is the plan agy's welcome banner names beside the account, e.g.
// "(Antigravity Starter Quota)" or "(Google AI Pro)".
var agyPlan = regexp.MustCompile(`\(((?:Antigravity|Google|Gemini)[A-Za-z0-9 .+&-]{1,60})\)`)

func (a *agy) account(screen string) map[string]string {
	if m := agyPlan.FindStringSubmatch(screen); m != nil {
		return map[string]string{"x-agy-plan": strings.TrimSpace(m[1])}
	}
	return nil
}

// What agy 1.5 asks the terminal before it draws, answered as xterm does.
func (a *agy) replies() []tuidrive.Reply {
	return []tuidrive.Reply{
		{Ask: "\x1b[>c", Answer: "\x1b[>1;10;0c"},
		{Ask: "\x1b]11;?\x07", Answer: "\x1b]11;rgb:0000/0000/0000\x1b\\"},
		{Ask: "\x1b]10;?\x07", Answer: "\x1b]10;rgb:ffff/ffff/ffff\x1b\\"},
	}
}

func (a *agy) ready(screen string) bool {
	return strings.Contains(screen, "? for shortcuts") && !a.busy(screen)
}

func (a *agy) busy(screen string) bool { return strings.Contains(screen, "esc to cancel") }

var agySignIn = regexp.MustCompile(`(?i)sign in with google|not signed in|log ?in with google|sign in to (use )?antigravity|agy acp --login|please (sign|log) ?in`)

// agy's first run after a Google sign-in (agy 1.5.20): a theme picker
// ("[Next]"), then "Terms of Service & Data Use" with a pre-ticked box that
// lets Google collect the account's interactions data. The driver takes the
// default theme, unticks the data sharing (it can be turned on later in agy's
// settings), and presses Done.
var (
	agyTerms     = regexp.MustCompile(`Terms of Service & Data Use`)
	agyShareOn   = regexp.MustCompile(`>\s*\[x\]\s*Yes, I agree`)
	agyShareOff  = regexp.MustCompile(`>\s*\[ \]\s*Yes, I agree`)
	agyOnPrev    = regexp.MustCompile(`>\s*\[?Previous`)
	agyOnDone    = regexp.MustCompile(`>\s*\[?Done`)
	agyThemeNext = regexp.MustCompile(`\[Next\]`)
)

func (a *agy) startup(screen string) (string, error) {
	// agy draws inline: the first-run screens' words stay on the screen
	// above its prompt once they are done. A prompt waiting is the answer.
	if a.ready(screen) {
		return "", nil
	}
	if agyTerms.MatchString(screen) {
		switch {
		case agyShareOn.MatchString(screen):
			return "\r", nil // untick the data sharing
		case agyShareOff.MatchString(screen):
			return "\x1b[B", nil // down to the buttons
		case agyOnDone.MatchString(screen):
			return "\r", nil
		case agyOnPrev.MatchString(screen):
			return "\x1b[C", nil // over to Done
		}
		return "\x1b[B", nil
	}
	if agySignIn.MatchString(screen) {
		return "", &statusError{status: 401, msg: "Antigravity 未登录：在面板该槽位的「账号」页打开登录终端登录"}
	}
	if agyThemeNext.MatchString(screen) && strings.Contains(screen, "Navigate") {
		return "\r", nil // the theme picker: keep the default
	}
	low := strings.ToLower(screen)
	if strings.Contains(low, "press enter to continue") {
		return "\r", nil
	}
	return "", nil
}

func (a *agy) mark(text string) turnMark {
	if a.file == "" {
		// the conversation's transcript starts with this turn
		return turnMark{}
	}
	return turnMark{file: a.file, rows: len(readAgyRows(a.file))}
}

func (a *agy) transcript(id string) string {
	return filepath.Join(a.dir(), "brain", id, ".system_generated", "logs", "transcript_full.jsonl")
}

func (a *agy) fileFor(m turnMark) string {
	if m.file != "" {
		return m.file
	}
	if a.file == "" {
		if id := a.conversation(); id != "" {
			if path := a.transcript(id); fileExists(path) {
				a.file = path
			}
		}
	}
	return a.file
}

func fileExists(path string) bool {
	fi, err := os.Stat(path)
	return err == nil && !fi.IsDir()
}

func (a *agy) started(m turnMark) bool {
	f := a.fileFor(m)
	return f != "" && len(readAgyRows(f)) > m.rows
}

type agyRow struct {
	Type      string `json:"type"`
	Status    string `json:"status"`
	Content   string `json:"content"`
	Model     string `json:"model"`
	Input     any    `json:"input_tokens"`
	CacheRead any    `json:"cache_read_tokens"`
	Output    any    `json:"output_tokens"`
	Error     string `json:"error"`
}

func readAgyRows(path string) []agyRow {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var rows []agyRow
	br := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			break
		}
		var raw map[string]any
		if json.Unmarshal(line, &raw) != nil {
			continue
		}
		// agy has written both cases of the keys (Type / type)
		low := map[string]any{}
		for k, v := range raw {
			low[strings.ToLower(k)] = v
		}
		b, _ := json.Marshal(low)
		var r agyRow
		if json.Unmarshal(b, &r) == nil {
			rows = append(rows, r)
		}
	}
	return rows
}

func count(v any) int64 {
	switch t := v.(type) {
	case float64:
		return int64(t)
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(t), 10, 64)
		return n
	}
	return 0
}

func (a *agy) outcome(m turnMark, text string, readyFor time.Duration) (*turnResult, error) {
	f := a.fileFor(m)
	if f == "" {
		return nil, nil
	}
	rows := readAgyRows(f)
	if len(rows) <= m.rows {
		return nil, nil
	}
	return agyTurn(rows[m.rows:], readyFor), nil
}

// agyTurn reads a turn's rows: its answer is the last PLANNER_RESPONSE, once
// agy is back at its prompt.
func agyTurn(rows []agyRow, readyFor time.Duration) *turnResult {
	res := &turnResult{}
	answer, errText := "", ""
	// noCapacity counts the "no capacity" errors since the model last
	// answered: agy retries a model at capacity on its own for minutes
	noCapacity := 0
	for _, r := range rows {
		switch {
		case r.Type == "PLANNER_RESPONSE":
			if r.Content != "" {
				answer = r.Content
			}
			if r.Model != "" {
				res.model = r.Model
			}
			if in, cached, out := count(r.Input), count(r.CacheRead), count(r.Output); in+cached+out > 0 {
				res.addCall(in, cached, out)
			}
			noCapacity = 0
		case strings.Contains(r.Type, "ERROR") || strings.EqualFold(r.Status, "ERROR"):
			if r.Error != "" {
				errText = r.Error
			} else if r.Content != "" {
				errText = r.Content
			}
			if capacityRe.MatchString(errText) {
				noCapacity++
			}
		}
	}
	if noCapacity >= agyCapacityTries {
		res.errStatus, res.errText, res.errCode = 529, "agy: the model has no capacity upstream right now ("+errText+")", "overloaded_error"
		return res
	}
	if readyFor < 1200*time.Millisecond {
		return nil
	}
	if answer != "" {
		res.text = answer
		return res
	}
	if errText != "" {
		res.errStatus, res.errText = codexErrStatus(errText), "agy: "+errText
		return res
	}
	return nil
}
