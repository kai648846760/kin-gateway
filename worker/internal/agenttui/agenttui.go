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
// plugin of magpie-community runs it.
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
}

// Base instructions every session gets ahead of the caller's: it is an API
// turn, not a coding session in the slot.
const baseInstructions = "You are answering through an API. Answer the user's message directly in text. " +
	"Every tool is turned off in this session: do not try to run commands, read or write files, search the web or call any tool."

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
}

type turnMark struct {
	file   string
	offset int64
	seen   map[string]bool
	rows   int
	// snip is the first line of the message: a session's transcript is the
	// new one holding it (not another session's on the slot, nor Codex's
	// title thread, which quotes the message after its own prompt).
	snip string
}

type turnResult struct {
	text      string
	model     string
	input     int64
	cacheRead int64
	output    int64
	// errStatus and errText make the turn an error (is_error).
	errStatus int
	errText   string
	// headers are rate-limit readings to pass on (Codex's windows).
	headers map[string]string
}

type shim struct {
	*tuidrive.Term
	spec Spec
	p    profile
	out  io.Writer
	mu   sync.Mutex
	turn int
}

// Run is the subcommand.
func Run(args []string) error {
	if len(args) != 1 {
		return errors.New("usage: kin-worker " + Command + " <spec json>")
	}
	var spec Spec
	if err := json.Unmarshal([]byte(args[0]), &spec); err != nil {
		return fmt.Errorf("agent-tui spec: %w", err)
	}
	return run(spec, os.Stdin, os.Stdout, true)
}

// run is a session on spec, its turns read from in and written to out.
// exitOnSignal: the process ends with the agent on SIGTERM (the subcommand;
// a test leaves its own signals alone).
func run(spec Spec, in io.Reader, out io.Writer, exitOnSignal bool) error {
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
			os.Exit(1)
		}()
	}
	if err := s.waitReady(); err != nil {
		// the driver reads a failed start as the first turn's error
		s.fail(statusOf(err), err.Error())
		return err
	}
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

// statusError is an error with the HTTP status the turn reports.
type statusError struct {
	status int
	msg    string
}

func (e *statusError) Error() string { return e.msg }

func statusOf(err error) int {
	var se *statusError
	if errors.As(err, &se) && se.status > 0 {
		return se.status
	}
	return 502
}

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
				return &statusError{se.status, se.msg + "（" + tailOf(screen) + "）"}
			}
			return err
		}
		failSince = time.Time{}
		if keys != "" && answered[keys] < 3 {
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
			return &statusError{502, fmt.Sprintf("%s showed no prompt in %s: %s", s.p.name(), readyWait, tailOf(screen))}
		}
		select {
		case <-s.Exited():
			return &statusError{502, fmt.Sprintf("%s ended before it showed its prompt (%v): %s", s.p.name(), s.Exit(), tailOf(s.LastScreen()))}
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
		text, err := textOf(msg.Message.Content)
		if err != nil {
			s.fail(400, err.Error())
			continue
		}
		if strings.TrimSpace(text) == "" {
			s.fail(400, "the message has no text")
			continue
		}
		res, err := s.run(text)
		if err != nil {
			s.fail(statusOf(err), err.Error())
			select {
			case <-s.Exited():
				return err
			default:
			}
			continue
		}
		if res.errStatus > 0 {
			s.fail(res.errStatus, res.errText)
			continue
		}
		s.answer(res)
	}
	return sc.Err()
}

// textOf is a user message's text: a string, or its text blocks. Anything
// else (images, documents, tool results) is not something this session
// takes yet.
func textOf(raw json.RawMessage) (string, error) {
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str, nil
	}
	var blocks []map[string]any
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return "", errors.New("the message content is neither text nor blocks")
	}
	var parts []string
	for _, b := range blocks {
		kind, _ := b["type"].(string)
		switch kind {
		case "text":
			if t, _ := b["text"].(string); t != "" {
				parts = append(parts, t)
			}
		default:
			return "", fmt.Errorf("this slot's agent takes text only, not %q content", kind)
		}
	}
	return strings.Join(parts, "\n\n"), nil
}

// run sends one message and waits for its turn to end.
func (s *shim) run(text string) (*turnResult, error) {
	s.mu.Lock()
	s.turn++
	s.mu.Unlock()
	m := s.p.mark(text)
	// a dialog drawn since the last turn (or since start) is answered first
	if keys, _ := s.p.startup(s.Now()); keys != "" {
		if err := s.waitReady(); err != nil {
			return nil, err
		}
	}
	if err := s.paste(text); err != nil {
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
			if err := s.paste(text); err != nil {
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
			return nil, &statusError{502, fmt.Sprintf("%s answered nothing: %s", s.p.name(), tailOf(screen))}
		}
		if time.Since(submitted) > submitWait && !s.p.started(m) && !busy {
			return nil, &statusError{502, fmt.Sprintf("%s did not take the message: %s", s.p.name(), tailOf(screen))}
		}
		if time.Now().After(deadline) {
			return nil, &statusError{504, fmt.Sprintf("%s did not finish its turn in %s", s.p.name(), turnWait)}
		}
		select {
		case <-s.Exited():
			// one last read: the agent may have written the answer and ended
			if res, _ := s.p.outcome(m, text, time.Hour); res != nil {
				return res, nil
			}
			return nil, &statusError{502, fmt.Sprintf("%s ended (%v): %s", s.p.name(), s.Exit(), tailOf(s.LastScreen()))}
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
	if len(r.headers) > 0 {
		s.emit(map[string]any{"type": "agent_rate_limits", "headers": r.headers})
	}
	ev := func(e map[string]any) { s.emit(map[string]any{"type": "stream_event", "event": e}) }
	ev(map[string]any{"type": "message_start", "message": map[string]any{
		"id": s.msgID(), "type": "message", "role": "assistant", "model": model, "content": []any{},
		"stop_reason": nil, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": r.input, "output_tokens": 0, "cache_read_input_tokens": r.cacheRead, "cache_creation_input_tokens": 0},
	}})
	ev(map[string]any{"type": "content_block_start", "index": 0, "content_block": map[string]any{"type": "text", "text": ""}})
	ev(map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "text_delta", "text": r.text}})
	ev(map[string]any{"type": "content_block_stop", "index": 0})
	ev(map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn", "stop_sequence": nil}, "usage": usage})
	ev(map[string]any{"type": "message_stop"})
	s.emit(map[string]any{"type": "result", "subtype": "success", "is_error": false, "result": r.text, "model": model, "usage": usage})
}

func (s *shim) fail(status int, why string) {
	s.emit(map[string]any{"type": "result", "subtype": "error_during_execution", "is_error": true, "result": why, "api_error_status": status})
}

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
