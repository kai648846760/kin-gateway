//go:build darwin || linux

// Package agenttui is `kin-worker agent-tui`: another agent's interactive
// mode (OpenAI's Codex CLI, Google's Antigravity CLI `agy`) run in a
// terminal of its own, as claudetui runs Claude Code's, speaking `claude -p`'s
// stream-json on stdio so the driver's sessions, history replay and streaming
// work for it unchanged.
//
// What a person would do, it does: the message is pasted into the agent's
// prompt and Enter pressed; the answer and its usage are read from the
// transcript the agent writes (Codex's rollout, agy's brain), never from the
// screen. The screen only says when the agent waits for a message and why a
// turn failed.
//
// The agent's own tools are off: the caller's arrive nowhere yet (a request's
// tools are not given to the model) and a session answers in text. Codex runs
// with its tool features disabled, a read-only sandbox and no approvals; agy
// with a PreToolUse hook that denies every call (GateCommand), as the agy-tui
// agy's community plugins run it.
//
// stdin: `{"type":"user","message":{"content":…}}` a line, one turn each.
// stdout: per turn, stream_event lines (message_start … message_stop) and a
// `result` line; `is_error` with `api_error_status` when the turn failed.
package agenttui

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/tuidrive"
)

// Command is the hidden subcommand that runs it.
const Command = "agent-tui"

// GateCommand is the hidden subcommand agy's PreToolUse hook runs: it denies
// every tool call (gate.go).
const GateCommand = "agy-tool-gate"

// Agents this package drives.
const (
	AgentCodex = "codex"
	AgentAgy   = "agy"
)

// Spec is how the driver starts a session, given as the subcommand's one
// argument (JSON).
type Spec struct {
	Agent string `json:"agent"`
	// Bin is the agent's executable.
	Bin string `json:"bin"`
	// Model and Effort are the session's; "" leaves the agent's default.
	Model  string `json:"model,omitempty"`
	Effort string `json:"effort,omitempty"`
	// System is the caller's system prompt, given to the agent as its
	// instructions beside the package's own.
	System string `json:"system,omitempty"`
	// Home is where the agent keeps its sign-in and transcripts: CODEX_HOME
	// for Codex, HOME for agy.
	Home string `json:"home"`
	// Workdir is the folder the session runs in; created, and removed as the
	// session ends.
	Workdir string `json:"workdir"`
	// Gate is the command agy's PreToolUse hook runs (kin-worker
	// agy-tool-gate), as argv.
	Gate []string `json:"gate,omitempty"`
	// Extra arguments and environment for the agent (tests point it at a
	// fake API this way).
	Extra []string `json:"extra,omitempty"`
	Env   []string `json:"env,omitempty"`
	// Settings are added to agy's --settings (its session-only settings).
	Settings map[string]any `json:"settings,omitempty"`
	// Mode "print" runs agy's print mode (agyprint.go); "" the interactive screen.
	Mode string `json:"mode,omitempty"`
	// MCPSpec is the session's MCP bridge spec (the caller's tools), print mode.
	MCPSpec string `json:"mcp_spec,omitempty"`
	// Helper is kin-worker itself: agy's MCP config starts `Helper mcp-helper`.
	Helper string `json:"helper,omitempty"`
}

var (
	// settleWait: the prompt must stay up this long with no dialog before a
	// message is pasted (Codex draws its "new model" offer a second after its
	// prompt).
	settleWait   = 2 * time.Second
	failWait     = 3 * time.Second
	readyWait    = 90 * time.Second
	submitWait   = 45 * time.Second
	turnWait     = 30 * time.Minute
	idleWait     = 25 * time.Second
	pasteSettle  = 400 * time.Millisecond
	pollInterval = 200 * time.Millisecond
)

// profile is what differs between agents: their arguments, screens and
// transcripts.
type profile interface {
	name() string
	prepare(spec Spec) error
	args(spec Spec) []string
	env(spec Spec) []string
	replies() []tuidrive.Reply
	// ready: the agent waits for a message; busy: a turn runs.
	ready(screen string) bool
	busy(screen string) bool
	// startup looks at a screen before the prompt: keys to type to get past
	// a question (trust, a notice), or an error that ends the session (not
	// signed in).
	startup(screen string) (keys string, err error)
	// mark notes where the transcript stands before text is sent.
	mark(text string) turnMark
	// started: the transcript has moved since m (the agent took the message).
	started(m turnMark) bool
	// outcome reads the transcript from m: the turn's result once it is over.
	outcome(m turnMark, text string, readyFor time.Duration) (*turnResult, error)
	// fileRef is what the message says in place of an attachment ("" when
	// it goes in another way); pastes are paths pasted into the prompt on
	// their own before the message (Codex attaches a pasted image path).
	fileRef(f attachment) string
	pastes(files []attachment) []string
	// account reads what the ready screen says about the signed-in account
	// (agy's plan), reported to the control plane with the first answer.
	account(screen string) map[string]string
	// guard is looked at before a message is sent and while its turn runs:
	// an error ends the turn at once (Codex retrying a model at capacity for
	// minutes, agy on another model than the one asked for).
	guard(screen string) error
	// cleanup removes what the session kept beside its workdir.
	cleanup()
}

// staller is a profile that can say why a turn came to nothing (agy: the
// account was refused) in place of the generic 502.
type staller interface{ stalled() error }

func stalledError(p profile) error {
	if st, ok := p.(staller); ok {
		return st.stalled()
	}
	return nil
}

type turnMark struct {
	file   string
	offset int64
	seen   map[string]bool
	rows   int
	// snip is the first line of the message: Codex's rollout of the session
	// is the new one in its workdir holding it (not Codex's title thread,
	// which quotes the message after its own prompt).
	snip string
	// codexTotal is the session's token total when the turn began (Codex's
	// last token_count before offset): a token_count of the turn that still
	// carries it is a rate-limit reading repeating the last call's usage.
	codexTotal *codexTokens
}

type turnResult struct {
	text      string
	model     string
	input     int64
	cacheRead int64
	output    int64
	// calls are the turn's model calls one by one (input is the uncached
	// part): a long-context price applies to a call whose own prompt is
	// long, never to the turn's sum.
	calls []callUsage
	// errStatus and errText make the turn an error (is_error); errCode is
	// its error code when the status alone does not say it.
	errStatus int
	errText   string
	errCode   string
	// headers are rate-limit readings to pass on (Codex's windows).
	headers map[string]string
}

// callUsage is one model call's tokens.
type callUsage struct{ input, cacheRead, output int64 }

// addCall counts one model call of the turn.
func (r *turnResult) addCall(input, cacheRead, output int64) {
	if input < 0 {
		input = 0
	}
	r.input += input
	r.cacheRead += cacheRead
	r.output += output
	r.calls = append(r.calls, callUsage{input, cacheRead, output})
}

// usageCalls is the turn's calls for the usage's kin_calls ([uncached input,
// cache read, output] each), nil for a turn of one call (its usage says it).
func (r *turnResult) usageCalls() [][3]int64 {
	if len(r.calls) < 2 {
		return nil
	}
	out := make([][3]int64, len(r.calls))
	for i, c := range r.calls {
		out[i] = [3]int64{c.input, c.cacheRead, c.output}
	}
	return out
}

type shim struct {
	*tuidrive.Term
	spec Spec
	p    profile
	out  io.Writer
	mu   sync.Mutex
	turn int
	// begun: the turn's message_start is out (sent as the agent starts
	// working, so the caller's timings see the turn's real length)
	begun  bool
	nFiles int
	// listed: the caller's tools are listed to the agent (or there are none)
	listed bool
	// accountInfo: headers about the account, sent once with an answer
	accountInfo map[string]string
}

// Run is the subcommand. Its one argument is the spec as JSON, or as @path to
// a file holding it: a caller's system prompt can make the JSON far larger
// than one argv element may be (Linux MAX_ARG_STRLEN is 128 KiB).
func Run(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: kin-worker " + Command + " <spec json>")
	}
	raw := args[0]
	if path, ok := strings.CutPrefix(raw, "@"); ok && path != "" {
		data, err := os.ReadFile(path)
		if err != nil {
			return fmt.Errorf("agent-tui spec: %w", err)
		}
		raw = string(data)
	}
	var spec Spec
	if err := json.Unmarshal([]byte(raw), &spec); err != nil {
		return fmt.Errorf("agent-tui spec: %w", err)
	}
	return run(spec, os.Stdin, os.Stdout, true)
}

// run is a session on spec, its turns read from in and written to out.
// exitOnSignal: the process ends with the agent on SIGTERM (the subcommand;
// a test leaves its own signals alone).
func run(spec Spec, in io.Reader, out io.Writer, exitOnSignal bool) error {
	if spec.Agent == AgentAgy && spec.Mode == ModePrint {
		return runAgyPrint(spec, in, out, exitOnSignal)
	}
	p, err := profileFor(spec)
	if err != nil {
		return err
	}
	if spec.Bin == "" || spec.Home == "" || spec.Workdir == "" {
		return errors.New("agent-tui spec needs bin, home and workdir")
	}
	if err := os.MkdirAll(spec.Workdir, 0o700); err != nil {
		return fmt.Errorf("agent-tui workdir: %w", err)
	}
	defer os.RemoveAll(spec.Workdir)
	defer p.cleanup()
	if err := os.MkdirAll(spec.Home, 0o700); err != nil {
		return fmt.Errorf("agent-tui home: %w", err)
	}
	if err := p.prepare(spec); err != nil {
		return err
	}
	if err := os.Chdir(spec.Workdir); err != nil {
		return err
	}
	s := &shim{Term: tuidrive.New(), spec: spec, p: p, out: out}
	s.Replies = p.replies()
	env := append(append(os.Environ(), p.env(spec)...), spec.Env...)
	if err := s.Start(spec.Bin, append(p.args(spec), spec.Extra...), env); err != nil {
		return fmt.Errorf("%s could not start: %w", p.name(), err)
	}
	defer s.Stop()
	if exitOnSignal {
		sigs := make(chan os.Signal, 1)
		signal.Notify(sigs, tuidrive.EndSignals...)
		go func() {
			<-sigs
			s.Stop()
			os.RemoveAll(spec.Workdir)
			p.cleanup()
			os.Exit(1)
		}()
	}
	if err := s.waitReady(); err != nil {
		// the driver reads a failed start as the first turn's error
		s.failErr(err)
		return err
	}
	s.accountInfo = p.account(s.Now())
	return s.loop(in)
}

func profileFor(spec Spec) (profile, error) {
	switch spec.Agent {
	case AgentCodex:
		return &codex{home: spec.Home}, nil
	case AgentAgy:
		return &agy{home: spec.Home}, nil
	}
	return nil, fmt.Errorf("agent-tui: unknown agent %q", spec.Agent)
}

// statusError is an error with the HTTP status the turn reports, and its
// error code when the status alone does not say it.
type statusError struct {
	status int
	msg    string
	code   string
}

func (e *statusError) Error() string { return e.msg }

func statusOf(err error) int {
	var se *statusError
	if errors.As(err, &se) && se.status > 0 {
		return se.status
	}
	return 502
}

func codeOf(err error) string {
	var se *statusError
	if errors.As(err, &se) {
		return se.code
	}
	return ""
}

// CodeModelNotSupported is the error code of a turn on a model the agent's
// account does not have: the control plane reads its slot's model list again
// and tries a slot that has it.
const CodeModelNotSupported = "model_not_supported"

// capacityRe: the provider has no room for the model right now (Codex's
// "Selected model is at capacity", agy's "No capacity available for model").
// Every account asking for the model gets the same, so the turn ends with 529
// instead of waiting minutes on the CLI's own retries.
var capacityRe = regexp.MustCompile(`(?i)at capacity|no capacity|capacity available|model is overloaded|server is overloaded|overloaded_error`)

func (s *shim) waitReady() error {
	end := time.Now().Add(readyWait)
	answered := map[string]int{}
	var readySince, failSince time.Time
	for {
		screen := s.Now()
		keys, err := s.p.startup(screen)
		if err != nil && s.p.ready(screen) && !s.p.busy(screen) {
			// a prompt waiting for a message is not a sign-in screen (agy's
			// start-up tips can mention signing in)
			err = nil
		}
		if err != nil {
			// A sign-in screen only counts once it stays: agy shows "not signed
			// in" for a moment while it loads the token it has.
			if failSince.IsZero() {
				failSince = time.Now()
			}
			if time.Since(failSince) < failWait {
				readySince = time.Time{}
				select {
				case <-s.Exited():
				case <-s.Changed():
				case <-time.After(pollInterval):
				}
				continue
			}
			var se *statusError
			if errors.As(err, &se) {
				return &statusError{status: se.status, msg: se.msg + "（" + tailOf(screen) + "）", code: se.code}
			}
			return err
		}
		failSince = time.Time{}
		if keys != "" && answered[keys] >= 8 {
			// answered enough times: what is left on the screen is not a dialog
			keys = ""
		}
		if keys != "" {
			answered[keys]++
			readySince = time.Time{}
			_, _ = s.Write([]byte(keys))
			time.Sleep(700 * time.Millisecond)
			continue
		}
		if keys == "" && s.p.ready(screen) && !s.p.busy(screen) {
			if readySince.IsZero() {
				readySince = time.Now()
			}
			if time.Since(readySince) >= settleWait {
				return nil
			}
		} else {
			readySince = time.Time{}
		}
		if time.Now().After(end) {
			return &statusError{status: 502, msg: fmt.Sprintf("%s showed no prompt in %s: %s", s.p.name(), readyWait, tailOf(screen))}
		}
		select {
		case <-s.Exited():
			return &statusError{status: 502, msg: fmt.Sprintf("%s ended before it showed its prompt (%v): %s", s.p.name(), s.Exit(), tailOf(s.LastScreen()))}
		case <-s.Changed():
		case <-time.After(pollInterval):
		}
	}
}

func (s *shim) loop(r io.Reader) error {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 64<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var msg struct {
			Type    string `json:"type"`
			Message struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &msg) != nil || msg.Type != "user" {
			continue
		}
		text, files, err := turnInput(msg.Message.Content, filesDir(s.spec), &s.nFiles, s.p.fileRef)
		if err != nil {
			s.fail(400, err.Error())
			continue
		}
		pastes := s.p.pastes(files)
		if strings.TrimSpace(text) == "" && len(pastes) == 0 {
			s.fail(400, "the message has no content")
			continue
		}
		if strings.TrimSpace(text) == "" {
			text = "(see the attached image)"
		}
		res, err := s.run(text, pastes)
		if err != nil {
			s.failErr(err)
			select {
			case <-s.Exited():
				return err
			default:
			}
			continue
		}
		if res.errStatus > 0 {
			s.fail(res.errStatus, res.errText, res.errCode)
			continue
		}
		s.answer(res)
	}
	return sc.Err()
}

// run sends one message and waits for its turn to end.
func (s *shim) run(text string, pastes []string) (*turnResult, error) {
	s.mu.Lock()
	s.turn++
	s.begun = false
	s.mu.Unlock()
	s.waitListed()
	m := s.p.mark(text)
	// a dialog drawn since the last turn (or since start) is answered first
	if keys, _ := s.p.startup(s.Now()); keys != "" {
		if err := s.waitReady(); err != nil {
			return nil, err
		}
	}
	// a session that cannot answer as asked (agy fell back to another model)
	// is told nothing
	if err := s.p.guard(s.Now()); err != nil {
		return nil, err
	}
	send := func() error {
		for _, p := range pastes {
			if err := s.pasteOnly(p); err != nil {
				return err
			}
		}
		return s.paste(text)
	}
	if err := send(); err != nil {
		return nil, err
	}
	repasted := false
	// The message is in once a turn runs or the transcript moved; a prompt
	// that still holds it after a while gets Enter again (a paste the agent
	// took slowly).
	submitted := time.Now()
	retried := false
	var readySince time.Time
	deadline := time.Now().Add(turnWait)
	for {
		screen := s.Now()
		busy := s.p.busy(screen)
		ready := s.p.ready(screen) && !busy
		if ready {
			if readySince.IsZero() {
				readySince = time.Now()
			}
		} else {
			readySince = time.Time{}
		}
		var readyFor time.Duration
		if !readySince.IsZero() {
			readyFor = time.Since(readySince)
		}
		if !s.begun && (busy || s.p.started(m)) {
			s.begin()
		}
		if err := s.p.guard(screen); err != nil {
			return nil, err
		}
		res, err := s.p.outcome(m, text, readyFor)
		if err != nil {
			return nil, err
		}
		if res != nil {
			return res, nil
		}
		// A dialog came up over the prompt before the agent took the message:
		// answer it, then send the message again (once).
		if keys, kerr := s.p.startup(screen); kerr == nil && keys != "" && !s.p.started(m) && !repasted {
			repasted = true
			if err := s.waitReady(); err != nil {
				return nil, err
			}
			if err := s.clearPrompt(); err != nil {
				return nil, err
			}
			if err := send(); err != nil {
				return nil, err
			}
			submitted, retried, readySince = time.Now(), false, time.Time{}
			continue
		}
		if !retried && ready && time.Since(submitted) > 5*time.Second && readyFor > 4*time.Second && !s.p.started(m) {
			retried = true
			_, _ = s.Write([]byte("\r"))
		}
		if ready && readyFor > idleWait {
			if err := stalledError(s.p); err != nil {
				return nil, err
			}
			return nil, &statusError{status: 502, msg: fmt.Sprintf("%s answered nothing: %s", s.p.name(), tailOf(screen))}
		}
		if time.Since(submitted) > submitWait && !s.p.started(m) && !busy {
			if err := stalledError(s.p); err != nil {
				return nil, err
			}
			return nil, &statusError{status: 502, msg: fmt.Sprintf("%s did not take the message: %s", s.p.name(), tailOf(screen))}
		}
		if time.Now().After(deadline) {
			return nil, &statusError{status: 504, msg: fmt.Sprintf("%s did not finish its turn in %s", s.p.name(), turnWait)}
		}
		select {
		case <-s.Exited():
			// one last read: the agent may have written the answer and ended
			if res, _ := s.p.outcome(m, text, time.Hour); res != nil {
				return res, nil
			}
			return nil, &statusError{status: 502, msg: fmt.Sprintf("%s ended (%v): %s", s.p.name(), s.Exit(), tailOf(s.LastScreen()))}
		case <-s.Changed():
		case <-time.After(pollInterval):
		}
	}
}

// clearPrompt empties whatever a dialog left in the prompt: Ctrl+E to the
// end, then Ctrl+U to the line's start, a few times for a multi-line draft.
func (s *shim) clearPrompt() error {
	for i := 0; i < 3; i++ {
		if _, err := s.Write([]byte("\x05\x15")); err != nil {
			return err
		}
		time.Sleep(50 * time.Millisecond)
	}
	return nil
}

// waitListed waits (once, up to 30s) for the agent's MCP client to list the
// caller's tools: a first message sent before would go without them.
func (s *shim) waitListed() {
	if s.listed {
		return
	}
	s.listed = true
	if s.spec.MCPSpec == "" {
		return
	}
	raw, err := os.ReadFile(s.spec.MCPSpec)
	var spec struct {
		Listed string `json:"listed"`
	}
	if err != nil || json.Unmarshal(raw, &spec) != nil || spec.Listed == "" {
		return
	}
	for end := time.Now().Add(30 * time.Second); time.Now().Before(end); time.Sleep(pollInterval) {
		if _, err := os.Stat(spec.Listed); err == nil {
			return
		}
	}
}

// begin writes the turn's message_start as the agent starts working.
func (s *shim) begin() {
	s.begun = true
	s.emit(map[string]any{"type": "stream_event", "event": map[string]any{"type": "message_start", "message": map[string]any{
		"id": s.msgID(), "type": "message", "role": "assistant", "model": s.spec.Model, "content": []any{},
		"stop_reason": nil, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
	}}})
}

// pasteOnly pastes text into the prompt (bracketed) without Enter.
func (s *shim) pasteOnly(text string) error {
	if _, err := s.Write([]byte("\x1b[200~" + cleanPaste(text) + "\x1b[201~")); err != nil {
		return err
	}
	time.Sleep(700 * time.Millisecond)
	return nil
}

// paste types text into the prompt as a terminal's paste (bracketed), in
// pieces, then Enter.
func (s *shim) paste(text string) error {
	text = cleanPaste(text)
	if _, err := s.Write([]byte("\x1b[200~")); err != nil {
		return err
	}
	const piece = 4096
	for len(text) > 0 {
		n := piece
		if n > len(text) {
			n = len(text)
		}
		// never cut a UTF-8 sequence
		for n < len(text) && n > 0 && (text[n]&0xC0) == 0x80 {
			n--
		}
		if _, err := s.Write([]byte(text[:n])); err != nil {
			return err
		}
		text = text[n:]
		if len(text) > 0 {
			time.Sleep(10 * time.Millisecond)
		}
	}
	if _, err := s.Write([]byte("\x1b[201~")); err != nil {
		return err
	}
	time.Sleep(pasteSettle)
	_, err := s.Write([]byte("\r"))
	return err
}

// cleanPaste keeps a paste from ending early or typing keys: the paste's
// end mark and other escapes are taken out, CRLF made LF.
func cleanPaste(text string) string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	text = strings.ReplaceAll(text, "\x1b", "")
	var b strings.Builder
	for _, r := range text {
		if r < 0x20 && r != '\n' && r != '\t' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func (s *shim) emit(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.out.Write(append(b, '\n'))
}

func (s *shim) msgID() string {
	return fmt.Sprintf("msg_%s_%d_%d", s.p.name(), time.Now().UnixNano(), s.turn)
}

// answer writes a finished turn as Claude Code's -p would: the message as
// stream events, then the result.
func (s *shim) answer(r *turnResult) {
	model := r.model
	if model == "" {
		model = s.spec.Model
	}
	usage := map[string]any{
		"input_tokens":                r.input,
		"output_tokens":               r.output,
		"cache_read_input_tokens":     r.cacheRead,
		"cache_creation_input_tokens": 0,
	}
	if calls := r.usageCalls(); calls != nil {
		usage["kin_calls"] = calls
	}
	headers := map[string]string{}
	for k, v := range s.accountInfo {
		headers[k] = v
	}
	s.accountInfo = nil
	for k, v := range r.headers {
		headers[k] = v
	}
	if len(headers) > 0 {
		s.emit(map[string]any{"type": "agent_rate_limits", "headers": headers})
	}
	ev := func(e map[string]any) { s.emit(map[string]any{"type": "stream_event", "event": e}) }
	if !s.begun {
		ev(map[string]any{"type": "message_start", "message": map[string]any{
			"id": s.msgID(), "type": "message", "role": "assistant", "model": model, "content": []any{},
			"stop_reason": nil, "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": r.input, "output_tokens": 0, "cache_read_input_tokens": r.cacheRead, "cache_creation_input_tokens": 0},
		}})
	}
	ev(map[string]any{"type": "content_block_start", "index": 0, "content_block": map[string]any{"type": "text", "text": ""}})
	ev(map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": r.text}})
	ev(map[string]any{"type": "content_block_stop", "index": 0})
	ev(map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn", "stop_sequence": nil}, "usage": usage})
	ev(map[string]any{"type": "message_stop"})
	s.emit(map[string]any{"type": "result", "subtype": "success", "is_error": false, "result": r.text, "model": model, "usage": usage})
}

func (s *shim) fail(status int, why string, code ...string) {
	line := map[string]any{"type": "result", "subtype": "error_during_execution", "is_error": true, "result": why, "api_error_status": status}
	if len(code) > 0 && code[0] != "" {
		line["api_error_code"] = code[0]
	}
	s.emit(line)
}

func (s *shim) failErr(err error) { s.fail(statusOf(err), err.Error(), codeOf(err)) }

// tailOf is the end of a screen, for an error: its last non-empty lines.
func tailOf(screen string) string {
	var lines []string
	for _, l := range strings.Split(screen, "\n") {
		if t := strings.TrimSpace(l); t != "" && !strings.ContainsAny(t, "⣿⠿⣀⣤") {
			lines = append(lines, t)
		}
	}
	if len(lines) > 8 {
		lines = lines[len(lines)-8:]
	}
	out := strings.Join(lines, " | ")
	if len(out) > 900 {
		out = out[len(out)-900:]
	}
	return out
}

// newestHolding is the newest file matching glob, not in seen, for which
// holds(path) is true.
func newestHolding(glob string, seen map[string]bool, holds func(string) bool) string {
	matches, _ := filepath.Glob(glob)
	best, bestT := "", time.Time{}
	for _, m := range matches {
		if seen[m] {
			continue
		}
		fi, err := os.Stat(m)
		if err != nil || fi.IsDir() {
			continue
		}
		if best != "" && !fi.ModTime().After(bestT) {
			continue
		}
		if holds != nil && !holds(m) {
			continue
		}
		best, bestT = m, fi.ModTime()
	}
	return best
}

func setOf(glob string) map[string]bool {
	out := map[string]bool{}
	matches, _ := filepath.Glob(glob)
	for _, m := range matches {
		out[m] = true
	}
	return out
}

// snip is a line of the message the transcript must hold for the turn to be
// this message's: its first line with words, cut short.
func snip(text string) string {
	for _, l := range strings.Split(text, "\n") {
		if t := strings.TrimSpace(l); t != "" {
			if r := []rune(t); len(r) > 50 {
				t = string(r[:50])
			}
			return t
		}
	}
	return ""
}
