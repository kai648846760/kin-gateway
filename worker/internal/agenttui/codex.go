//go:build darwin || linux

package agenttui

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
	"github.com/kai648846760/kin-gateway/worker/internal/tuidrive"
)

// codex drives OpenAI's Codex CLI (tried with codex-cli 0.172.0). Its TUI
// waits for a message with "? for shortcuts" in its footer and shows "esc to
// interrupt" while a turn runs. Each session writes a rollout,
// CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl, created at the
// first turn: event_msg task_started … task_complete bound a turn, the
// assistant's words are response_item messages, token_count carries the
// usage and the account's rate-limit windows.
type codex struct {
	home string
	file string
	// atStart are the rollouts there before the session's first turn.
	atStart map[string]bool
	// workdirs are the session's workdir as written and as resolved: its
	// rollout's session_meta names it as cwd. Every session on the slot
	// writes its rollout to the same sessions folder, and two conversations
	// can open with the same words; the workdir is the session's own.
	workdirs map[string]bool
	// callerInstructions: the caller's system prompt did not fit in one argv
	// element and was written to AGENTS.md in the session's workdir instead.
	callerInstructions bool
	// reconnecting is when the screen started saying Codex reconnects (its
	// own retries of a failed model request); zero while it does not.
	reconnecting time.Time
	// log is Codex's log database, where its retries show from the first
	// (the screen hides that one); thread is the session's Codex thread, its
	// rows' thread_id, read off the rollout.
	log    codexLog
	thread string
}

// codexReconnectGrace is how long Codex may say it is reconnecting, the
// reason not shown as capacity or a limit, before the turn ends with 502.
// Its own retries wait minutes when the model has no capacity; a dropped
// stream comes back within seconds.
var codexReconnectGrace = 30 * time.Second

// codexInlineLimit is the largest developer-instruction argument Codex is
// started with: execve caps one argv element at 128 KiB (MAX_ARG_STRLEN),
// and the TOML escaping of the value adds to its size. Past this the caller's
// system prompt is written to AGENTS.md in the session's workdir, which Codex
// reads as its project instructions; the base instruction (an API turn, its
// own tools off) stays a developer instruction in argv.
const codexInlineLimit = 120 << 10

// codexOff are Codex's own tools, turned off: an API turn runs nothing in the
// slot.
var codexOff = []string{
	"shell_tool", "unified_exec", "view_image", "goals", "apps", "plugins", "multi_agent",
	"image_generation", "sleep_tool", "tool_suggest", "skill_search", "shell_snapshot",
}

func (c *codex) name() string { return "Codex" }

func (c *codex) glob() string {
	return filepath.Join(c.home, "sessions", "*", "*", "*", "rollout-*.jsonl")
}

func (c *codex) prepare(spec Spec) error {
	c.atStart = setOf(c.glob())
	c.log.home = c.home
	c.workdirs = map[string]bool{filepath.Clean(spec.Workdir): true}
	if abs, err := filepath.Abs(spec.Workdir); err == nil {
		c.workdirs[abs] = true
	}
	if real, err := filepath.EvalSymlinks(spec.Workdir); err == nil {
		c.workdirs[real] = true
	}
	instructions := agentInstructions(AgentCodex, spec.System, spec.MCPSpec != "")
	if len(tomlString(instructions)) <= codexInlineLimit {
		return nil
	}
	if err := os.MkdirAll(spec.Workdir, 0o700); err != nil {
		return err
	}
	// Codex reads the workdir's AGENTS.md as its project instructions (the
	// workdir is the session's own, trusted in args); project_doc_max_bytes
	// in args is raised to take it.
	if err := os.WriteFile(filepath.Join(spec.Workdir, "AGENTS.md"), []byte(spec.System+"\n"), 0o600); err != nil {
		return err
	}
	c.callerInstructions = true
	return nil
}

// tomlString is s as a TOML basic string (a JSON string is one).
func tomlString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// codexEffort is the caller's effort in Codex's words.
func codexEffort(e string) string {
	// codex-cli 0.172's ChatGPT models take low … max (most also ultra)
	switch v := strings.ToLower(strings.TrimSpace(e)); v {
	case "minimal", "none", "low":
		return "low"
	case "medium", "high", "xhigh", "max", "ultra":
		return v
	}
	return ""
}

// codexLevels are Codex's reasoning levels, least first.
var codexLevels = []string{"low", "medium", "high", "xhigh", "max", "ultra"}

// codexModelEffort is effort as model takes it: a level the account's model
// list (CODEX_HOME/models_cache.json) does not offer for the model becomes
// the highest it offers below it (gpt-6-luna stops at max). Unknown: as is.
func codexModelEffort(home, model, effort string) string {
	rank := slices.Index(codexLevels, effort)
	if rank < 0 || model == "" {
		return effort
	}
	raw, err := os.ReadFile(filepath.Join(home, "models_cache.json"))
	if err != nil {
		return effort
	}
	var cache struct {
		Models []struct {
			Slug   string `json:"slug"`
			Levels []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &cache) != nil {
		return effort
	}
	for _, m := range cache.Models {
		if m.Slug != model || len(m.Levels) == 0 {
			continue
		}
		best, lowest := "", ""
		for _, l := range m.Levels {
			at := slices.Index(codexLevels, l.Effort)
			if at < 0 {
				continue
			}
			if at == rank {
				return effort
			}
			if at < rank && (best == "" || at > slices.Index(codexLevels, best)) {
				best = l.Effort
			}
			if lowest == "" || at < slices.Index(codexLevels, lowest) {
				lowest = l.Effort
			}
		}
		if best != "" {
			return best
		}
		if lowest != "" {
			return lowest
		}
	}
	return effort
}

func (c *codex) args(spec Spec) []string {
	system, projectDocs := spec.System, "project_doc_max_bytes=0"
	if c.callerInstructions {
		system = ""
		projectDocs = fmt.Sprintf("project_doc_max_bytes=%d", len(spec.System)+(64<<10))
	}
	args := []string{
		"-c", `sandbox_mode="read-only"`,
		"-c", `approval_policy="never"`,
		"-c", `web_search="disabled"`,
		"-c", projectDocs,
		"-c", "check_for_update_on_startup=false",
		// the sign-in `codex login` in the slot's terminal wrote: a file, never a keyring
		"-c", `cli_auth_credentials_store="file"`,
		"-c", `history.persistence="none"`,
		"-c", "projects." + tomlString(spec.Workdir) + `.trust_level="trusted"`,
		"-c", "developer_instructions=" + tomlString(agentInstructions(AgentCodex, system, spec.MCPSpec != "")),
		// notices that would sit over the prompt
		"-c", "notice.hide_rate_limit_model_nudge=true",
		"-c", "notice.hide_full_access_warning=true",
		"-c", "notice.hide_world_writable_warning=true",
		"-c", "notice.hide_gpt5_1_migration_prompt=true",
		// no tool that would wait on a question nobody answers, and none of the
		// coding-session context an API turn has no use for
		"-c", "tools.experimental_request_user_input={enabled=false}",
		"-c", "tools.tool_search=false",
		"-c", "include_permissions_instructions=false",
		"-c", "include_apps_instructions=false",
		"-c", "include_skills_usage_instructions=false",
		"-c", "include_collaboration_mode_instructions=false",
		"-c", "include_environment_context=false",
	}
	for _, f := range codexOff {
		args = append(args, "--disable", f)
	}
	// the caller's tools: kin-worker mcp-helper on the session's spec, as the
	// MCP server "kin"; a call waits for the caller as long as it takes
	if spec.MCPSpec != "" && spec.Helper != "" {
		args = append(args,
			"-c", "mcp_servers."+mcpbridge.ServerName+".command="+tomlString(spec.Helper),
			"-c", "mcp_servers."+mcpbridge.ServerName+".args=["+tomlString("mcp-helper")+","+tomlString(spec.MCPSpec)+"]",
			"-c", "mcp_servers."+mcpbridge.ServerName+".startup_timeout_sec=30",
			"-c", "mcp_servers."+mcpbridge.ServerName+".tool_timeout_sec=1800",
			// the caller runs its own tools: Codex asks no one before a call
			// (with approval_policy "never" it would refuse them otherwise)
			"-c", "mcp_servers."+mcpbridge.ServerName+`.default_tools_approval_mode="approve"`,
		)
	}
	if e := codexModelEffort(c.home, spec.Model, codexEffort(spec.Effort)); e != "" {
		args = append(args, "-c", "model_reasoning_effort="+tomlString(e))
	}
	if spec.Model != "" {
		args = append(args, "-m", spec.Model)
	}
	return args
}

func (c *codex) env(spec Spec) []string {
	return []string{"CODEX_HOME=" + spec.Home, "TERM=xterm-256color"}
}

// Codex attaches an image whose path is pasted into its prompt on its own
// ("[Image #1]"): the model sees the image itself. Other files it cannot open
// (its own tools are off), so they are named in the text.
func (c *codex) fileRef(f attachment) string {
	if f.image() {
		return ""
	}
	return fmt.Sprintf("[The user attached a file Codex cannot open here: %s]", filepath.Base(f.path))
}

// Codex's plan comes from ChatGPT's usage reading instead.
func (c *codex) account(string) map[string]string { return nil }

func (c *codex) pastes(files []attachment) []string {
	var out []string
	for _, f := range files {
		if f.image() {
			out = append(out, f.path)
		}
	}
	return out
}

func (c *codex) replies() []tuidrive.Reply { return nil }

func (c *codex) ready(screen string) bool { return strings.Contains(screen, "? for shortcuts") }

func (c *codex) busy(screen string) bool { return strings.Contains(screen, "esc to interrupt") }

var codexSignIn = regexp.MustCompile(`(?i)sign in with chatgpt|provide your own api key|welcome to codex,? openai's command-line|log ?in to (use )?codex`)

func (c *codex) startup(screen string) (string, error) {
	low := strings.ToLower(screen)
	switch {
	case codexSignIn.MatchString(screen):
		return "", &statusError{status: 401, msg: "Codex 未登录：在面板该槽位的「账号」页打开登录终端登录"}
	case strings.Contains(low, "do you trust the contents of this directory"),
		strings.Contains(low, "trust this folder"):
		return "\r", nil
	case strings.Contains(screen, "Use existing model") && strings.Contains(screen, "Try new model"):
		// "Meet <model>": a newer model is offered over the one asked for. Keep
		// the caller's (option 2); Codex records the answer in config.toml.
		return "2", nil
	case strings.Contains(low, "press enter to continue"):
		return "\r", nil
	}
	return "", nil
}

func (c *codex) cleanup() { c.log.close() }

// codexReconnect is Codex's status line while it retries a model request
// that failed ("Reconnecting... 2/5"); the reason is drawn under it
// ("stream disconnected - retrying sampling request (2/5 in 310.99s)...:
// Selected model is at capacity. Please try a different model.").
var (
	// (also "Reconnecting... waiting for network")
	codexReconnect = regexp.MustCompile(`Reconnecting(?:\.\.\.|…)`)
	// codexRetryLimit is a limit named in that reason (the retry's own
	// "in 429.5s" is not one)
	codexRetryLimit = regexp.MustCompile(`(?i)usage limit|rate limit|too many requests|quota|status(?: code)?:? 429\b|\b429 too many`)
)

// guard ends a turn Codex keeps retrying past codexReconnectGrace
// (codexVerdict). Codex backs off 2–6 minutes between its retries at
// capacity and records none of them in its rollout: its log database has
// them all, its screen all but the first.
func (c *codex) guard(screen string) error {
	if c.thread == "" && c.file != "" {
		c.thread = rolloutThread(c.file)
	}
	for _, r := range c.log.retries(c.thread) {
		if err := r.verdict(); err != nil {
			return err
		}
	}
	status, below := statusLine(screen, "esc to interrupt", 4)
	if !codexReconnect.MatchString(status) {
		c.reconnecting = time.Time{}
		return nil
	}
	if c.reconnecting.IsZero() {
		c.reconnecting = time.Now()
	}
	// the reason under the status line names the wait: "(2/5 in 310.99s)"
	why := strings.Join(strings.Fields(below), " ")
	var delay time.Duration
	if m := codexRetryDelay.FindStringSubmatch(why); m != nil {
		delay, _ = time.ParseDuration(strings.Replace(m[3], "µs", "us", 1))
	}
	if why == "" {
		why = strings.Join(strings.Fields(status), " ")
	}
	return codexVerdict(why, delay, time.Since(c.reconnecting))
}

// statusLine is the screen's row holding mark (a busy agent's status line)
// and the n rows under it.
func statusLine(screen, mark string, n int) (string, string) {
	rows := strings.Split(screen, "\n")
	for i := len(rows) - 1; i >= 0; i-- {
		if strings.Contains(rows[i], mark) {
			end := min(len(rows), i+1+n)
			return rows[i], strings.Join(rows[i+1:end], "\n")
		}
	}
	return "", ""
}

func (c *codex) mark(text string) turnMark {
	c.reconnecting = time.Time{}
	c.log.begin()
	if c.file == "" {
		seen := setOf(c.glob())
		for k := range c.atStart {
			seen[k] = true
		}
		return turnMark{seen: seen, snip: snip(text)}
	}
	m := turnMark{file: c.file, snip: snip(text)}
	if fi, err := os.Stat(c.file); err == nil {
		m.offset = fi.Size()
		m.codexTotal = lastCodexTotal(c.file, m.offset)
	}
	return m
}

func (c *codex) fileFor(m turnMark) string {
	if m.file != "" {
		return m.file
	}
	if c.file == "" {
		c.file = newestHolding(c.glob(), m.seen, func(path string) bool {
			return rolloutIn(path, c.workdirs) && rolloutHasUserText(path, m.snip)
		})
	}
	return c.file
}

// rolloutIn: the rollout is of a session run in one of workdirs (its first
// line, session_meta, names the cwd). A rollout whose first line is not
// written whole yet is not known to be the session's; one of a Codex that
// names no cwd is (the message's words then tell).
func rolloutIn(path string, workdirs map[string]bool) bool {
	if len(workdirs) == 0 {
		return true
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	line, err := bufio.NewReaderSize(f, 1<<20).ReadBytes('\n')
	if err != nil {
		return false
	}
	var meta struct {
		Type    string `json:"type"`
		Payload struct {
			Cwd *string `json:"cwd"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &meta) != nil || meta.Type != "session_meta" {
		return false
	}
	if meta.Payload.Cwd == nil {
		return true
	}
	return workdirs[filepath.Clean(*meta.Payload.Cwd)]
}

// rolloutHasUserText: the rollout has a user message that begins with
// snip. Codex's title thread has its own rollout whose user message is its
// prompt with the conversation quoted after it.
var imageMarks = regexp.MustCompile(`^(?:\[Image #\d+\]\s*)+`)

func rolloutHasUserText(path, snip string) bool {
	if snip == "" {
		return true
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	br := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if len(line) > 0 && strings.Contains(string(line), `"role":"user"`) {
			var l rolloutLine
			var p rolloutPayload
			if json.Unmarshal(line, &l) == nil && l.Type == "response_item" && json.Unmarshal(l.Payload, &p) == nil {
				for _, c := range p.Content {
					// a message with images reads "[Image #1] <text>"
					if strings.HasPrefix(imageMarks.ReplaceAllString(strings.TrimSpace(c.Text), ""), snip) {
						return true
					}
				}
			}
		}
		if err != nil {
			return false
		}
	}
}

func (c *codex) started(m turnMark) bool {
	f := c.fileFor(m)
	if f == "" {
		return false
	}
	fi, err := os.Stat(f)
	return err == nil && fi.Size() > m.offset
}

type rolloutLine struct {
	Type    string          `json:"type"`
	Payload json.RawMessage `json:"payload"`
}

type rolloutPayload struct {
	Type    string `json:"type"`
	Role    string `json:"role"`
	Model   string `json:"model"`
	Message string `json:"message"`
	Last    string `json:"last_agent_message"`
	// Error is task_complete's failure (codex-cli 0.172: {message, codex_error_info});
	// raw, as other payloads use the key differently.
	Error   json.RawMessage `json:"error"`
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	Info *struct {
		Last  *codexTokens `json:"last_token_usage"`
		Total *codexTokens `json:"total_token_usage"`
	} `json:"info"`
	RateLimits map[string]json.RawMessage `json:"rate_limits"`
}

// codexTokens is a token_count's usage (input counts the cached part too).
type codexTokens struct {
	Input     int64 `json:"input_tokens"`
	Cached    int64 `json:"cached_input_tokens"`
	Output    int64 `json:"output_tokens"`
	Reasoning int64 `json:"reasoning_output_tokens"`
}

// lastCodexTotal is the session's token total as of the rollout's first upTo
// bytes: the last token_count's total_token_usage there, nil for none.
func lastCodexTotal(path string, upTo int64) *codexTokens {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var total *codexTokens
	br := bufio.NewReaderSize(io.LimitReader(f, upTo), 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			return total
		}
		// a pasted history is one long line: only token_count lines are read
		if !bytes.Contains(line, []byte(`"token_count"`)) {
			continue
		}
		var l rolloutLine
		var p rolloutPayload
		if json.Unmarshal(line, &l) == nil && json.Unmarshal(l.Payload, &p) == nil &&
			p.Type == "token_count" && p.Info != nil && p.Info.Total != nil {
			total = p.Info.Total
		}
	}
}

func (c *codex) outcome(m turnMark, text string, readyFor time.Duration) (*turnResult, error) {
	f := c.fileFor(m)
	if f == "" {
		return nil, nil
	}
	fh, err := os.Open(f)
	if err != nil {
		return nil, nil
	}
	defer fh.Close()
	if _, err := fh.Seek(m.offset, io.SeekStart); err != nil {
		return nil, nil
	}
	return readCodexTurnAfter(fh, readyFor, m.codexTotal), nil
}

// readCodexTurn reads a turn's rollout lines: nil until task_complete (or an
// error the screen has settled on).
func readCodexTurn(r io.Reader, readyFor time.Duration) *turnResult {
	return readCodexTurnAfter(r, readyFor, nil)
}

// readCodexTurnAfter is readCodexTurn for a turn that began at the session's
// token total base. Codex writes a token_count each time its rate-limit
// readings move (an error's response headers, a retry) with the last call's
// usage again: only one whose total moved is a call of its own.
func readCodexTurnAfter(r io.Reader, readyFor time.Duration, base *codexTokens) *turnResult {
	res := &turnResult{}
	seen := base
	var texts []string
	last, done, errText, errInfo := "", false, "", ""
	br := bufio.NewReaderSize(r, 1<<20)
	for {
		line, err := br.ReadBytes('\n')
		if err != nil {
			// a line not yet ended is not yet written
			break
		}
		var l rolloutLine
		if json.Unmarshal(line, &l) != nil {
			continue
		}
		var p rolloutPayload
		if json.Unmarshal(l.Payload, &p) != nil {
			continue
		}
		switch l.Type {
		case "turn_context":
			if p.Model != "" {
				res.model = p.Model
			}
		case "response_item":
			if p.Type == "message" && p.Role == "assistant" {
				var parts []string
				for _, c := range p.Content {
					if c.Type == "output_text" && c.Text != "" {
						parts = append(parts, c.Text)
					}
				}
				if len(parts) > 0 {
					texts = append(texts, strings.Join(parts, ""))
				}
			}
		case "event_msg":
			switch p.Type {
			case "token_count":
				if p.Info != nil && p.Info.Last != nil {
					total := p.Info.Total
					if total == nil || seen == nil || *total != *seen {
						cached := p.Info.Last.Cached
						res.addCall(p.Info.Last.Input-cached, cached, p.Info.Last.Output)
					}
					seen = total
				}
				if h := codexRateHeaders(p.RateLimits); len(h) > 0 {
					res.headers = h
				}
			case "error", "stream_error":
				if p.Message != "" {
					errText = p.Message
				}
			case "turn_aborted":
				if errText == "" {
					errText = "Codex aborted the turn"
				}
			case "task_complete":
				done, last = true, p.Last
				if msg, info := taskError(p.Error); msg != "" {
					errText, errInfo = msg, info
				}
			}
		}
	}
	if res.input < 0 {
		res.input = 0
	}
	switch {
	case done && (last != "" || len(texts) > 0):
		res.text = last
		if res.text == "" {
			res.text = strings.Join(texts, "\n\n")
		}
		return res
	case errText != "" && (done || readyFor > 1500*time.Millisecond):
		res.errStatus, res.errText = codexErrStatus(errText), "Codex: "+errText
		if errInfo == "model_not_found" {
			// the account has no such model: another slot's may
			res.errStatus, res.errCode = 400, CodeModelNotSupported
		}
		return res
	case done:
		res.errStatus, res.errText = 502, "Codex ended the turn without an answer"
		return res
	}
	return nil
}

var (
	codexLimitRe = regexp.MustCompile(`(?i)usage limit|rate limit|too many requests|429|quota`)
	codexAuthRe  = regexp.MustCompile(`(?i)unauthori[sz]ed|401|log ?in|sign ?in|token (has )?expired|refresh token`)
)

// taskError reads task_complete's error: {"message", "codex_error_info"}.
func taskError(raw json.RawMessage) (string, string) {
	if len(raw) == 0 || string(raw) == "null" {
		return "", ""
	}
	var e struct {
		Message string `json:"message"`
		Info    any    `json:"codex_error_info"`
	}
	if json.Unmarshal(raw, &e) != nil {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return s, ""
		}
		return "", ""
	}
	info := ""
	if s, ok := e.Info.(string); ok {
		info = s
	}
	return e.Message, info
}

func codexErrStatus(msg string) int {
	switch {
	case capacityRe.MatchString(msg):
		return 529
	case codexLimitRe.MatchString(msg):
		return 429
	case codexAuthRe.MatchString(msg):
		return 401
	}
	return 502
}

// codexRateHeaders turns a token_count's rate_limits into the x-codex-*
// headers the control plane reads off a Responses reply.
func codexRateHeaders(raw map[string]json.RawMessage) map[string]string {
	if len(raw) == 0 {
		return nil
	}
	out := map[string]string{}
	for _, role := range []string{"primary", "secondary"} {
		var w struct {
			Used     *float64 `json:"used_percent"`
			Minutes  *int64   `json:"window_minutes"`
			ResetsAt *int64   `json:"resets_at"`
			ResetsIn *int64   `json:"resets_in_seconds"`
		}
		if json.Unmarshal(raw[role], &w) != nil {
			continue
		}
		if w.Used != nil {
			out["x-codex-"+role+"-used-percent"] = strconv.FormatFloat(*w.Used, 'f', -1, 64)
		}
		if w.Minutes != nil {
			out["x-codex-"+role+"-window-minutes"] = strconv.FormatInt(*w.Minutes, 10)
		}
		if w.ResetsAt != nil && *w.ResetsAt > 0 {
			out["x-codex-"+role+"-reset-at"] = strconv.FormatInt(*w.ResetsAt, 10)
			if in := *w.ResetsAt - time.Now().Unix(); in >= 0 {
				out["x-codex-"+role+"-reset-after-seconds"] = strconv.FormatInt(in, 10)
			}
		} else if w.ResetsIn != nil {
			out["x-codex-"+role+"-reset-after-seconds"] = strconv.FormatInt(*w.ResetsIn, 10)
		}
	}
	var reached string
	if json.Unmarshal(raw["rate_limit_reached_type"], &reached) == nil && reached != "" {
		out["x-codex-rate-limit-reached-type"] = reached
	}
	if len(out) == 0 {
		return nil
	}
	return out
}
