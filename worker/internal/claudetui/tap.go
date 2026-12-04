package claudetui

import (
	"bufio"
	_ "embed"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The transcript has a message only once it ends, so on its own the
// helper tells a reply a whole message at a time. Claude Code is a Bun
// program, and Bun loads a script before it that BUN_OPTIONS names
// (--preload): tap.js copies the main turn's replies, as Anthropic streams
// them, to a file of the helper's, and the helper tells them on as -p's
// stream_event lines. The requests, and what Claude Code reads and
// writes, are its own: the tap reads a copy of each reply's body. A Claude
// Code that isn't Bun, or doesn't load it, writes nothing there, and its
// replies are told whole as before.
//
//go:embed tap.js
var tapJS []byte

// tapPrefix names the folders a tap is written to, the helper's pid after
// it; tap.js knows itself by it, to take itself out of what Claude Code
// hands on.
const tapPrefix = "kin-claude-tap-"

// tapEnv names the file tap.js writes to.
const tapEnv = "KIN_CLAUDE_TAP"

// GuardEnv names, to the helper, a file of the bridge's that holds the
// extra body (CLAUDE_CODE_EXTRA_BODY) of the client's latest turn: tap.js
// puts its safeguards in each request Claude Code makes, which reads that
// variable only from an environment nothing outside it can change, and
// the effort the run was told since it started, which tap.js asks each
// main request at. The bridge rewrites the file as a turn brings new
// ones, and tap.js writes <file>.live once it has seen a request it puts
// them in.
const GuardEnv = "KIN_CLAUDE_GUARD"

// DisplayEnv tells tap.js the thinking display the run was started at
// (-p's --thinking-display, which the interactive mode doesn't take), to
// ask in each request that thinks: the interactive mode asks "omitted"
// on its own, and the caller would get thinking blocks with no summary.
const DisplayEnv = "KIN_CLAUDE_THINKING_DISPLAY"

// CallerEnvEnv gives tap.js the caller's machine facts, a JSON list of
// items of Claude Code's environment report (" - Platform: darwin"): the
// report Claude Code adds to each request describes the slot it runs in,
// and tap.js tells these in place of its directory, platform, shell, OS,
// git state and scratchpad folder, dropping any the caller never stated;
// in each "# Environment update" too, with what it says of the slot's
// earlier ones ("The scratchpad directory announced earlier (<path>) is
// out of use …"). The rest of the report, and of the request, is Claude
// Code's.
const CallerEnvEnv = "KIN_CLAUDE_CALLER_ENV"

// CallsEnv tells tap.js the file to write the side requests' usage to:
// every reply of Claude Code's own beside the turn (titles, summaries,
// suggestions, cache warms) has a cost the gateway never sees otherwise.
const CallsEnv = "KIN_CLAUDE_CALLS"

// SideCall is one request Claude Code made beside the turn, with the
// usage its reply reported: reported to the control plane as the CLI's
// own call (driver's cli_usage).
type SideCall struct {
	// Class is Claude Code's x-claude-code-request-class ("main" for a
	// cache touch, "" when it names none), Path the endpoint past
	// /v1/messages ("" or "/cache_touch").
	Class string `json:"class"`
	Path  string `json:"path"`
	Usage struct {
		InputTokens              int64 `json:"input_tokens"`
		OutputTokens             int64 `json:"output_tokens"`
		CacheCreationInputTokens int64 `json:"cache_creation_input_tokens"`
		CacheReadInputTokens     int64 `json:"cache_read_input_tokens"`
		// how much of the cache write is 1h (the rest is 5m), when the
		// reply says
		CacheCreation struct {
			Ephemeral1hInputTokens int64 `json:"ephemeral_1h_input_tokens"`
		} `json:"cache_creation"`
	} `json:"usage"`
}

// calls reads what tap.js wrote of the side requests' usage so far.
func (t *tap) calls() []SideCall {
	if t == nil || t.callsFile == "" {
		return nil
	}
	t.callsMu.Lock()
	defer t.callsMu.Unlock()
	// the file is taken away whole before it is read: tap.js appends to
	// the path, so a line it writes from here on makes a new one, and none
	// is lost between the read and the removal
	taken := t.callsFile + ".read"
	if os.Rename(t.callsFile, taken) != nil {
		return nil
	}
	defer os.Remove(taken)
	data, err := os.ReadFile(taken)
	if err != nil || len(data) == 0 {
		return nil
	}
	var out []SideCall
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == "" {
			continue
		}
		var c SideCall
		if json.Unmarshal([]byte(line), &c) != nil {
			continue
		}
		if c.Usage.InputTokens+c.Usage.OutputTokens+c.Usage.CacheCreationInputTokens+c.Usage.CacheReadInputTokens > 0 {
			out = append(out, c)
		}
	}
	return out
}

// thinkingDisplay is the --thinking-display of the bridge's -p arguments,
// "" for none or one tap.js doesn't ask.
func thinkingDisplay(pargs []string) string {
	for i := 0; i+1 < len(pargs); i++ {
		if pargs[i] == "--thinking-display" {
			switch d := pargs[i+1]; d {
			case "summarized", "omitted":
				return d
			}
			return ""
		}
	}
	return ""
}

// StartValueMax bounds a value of a request's on a Claude Code run's
// command line or in its environment: Linux refuses to start a program
// with one over 128KiB (MAX_ARG_STRLEN), Windows a variable over 32K
// characters, and a long conversation's safeguards grew past that, so
// every try to resume or replay it failed "argument list too long"
// (#6848). A larger one goes in a file or on standard input. tap.js
// holds its CLAUDE_CODE_EXTRA_BODY to it (envValueMax), as what Claude
// Code runs inherits it.
const StartValueMax = 16 << 10

// how long a message of the transcript waits for its stream, and a turn's
// end for its streams to end; and how often the tap is read while one
// goes on
var (
	tapWait = time.Second
	tapPoll = 10 * time.Millisecond
)

// Tap is a tap as the driver uses one: read what tap.js wrote, take the
// side requests' usage it kept.
type Tap struct{ t *tap }

// TapFromEnv makes a calls-only tap for a -p run, and the environment that
// has Claude Code load it: nil, with nothing, where that can't be done.
// path maps a path of the worker's to Claude Code's (shim.path).
func TapFromEnv(path func(string) string) (*Tap, []string) {
	t, env := newCallTap(path)
	if t == nil {
		return nil, nil
	}
	return &Tap{t: t}, env
}

// Read takes what tap.js wrote since the last read.
func (t *Tap) Read() { t.t.read() }

// Calls are the side requests' usage written so far.
func (t *Tap) Calls() []SideCall { return t.t.calls() }

// Drop removes the tap's folder.
func (t *Tap) Drop() { t.t.drop() }

// tap reads what tap.js writes.
type tap struct {
	dir string
	f   *os.File
	rd  *bufio.Reader
	// callsFile is where tap.js writes the side requests' usage (CallsEnv)
	callsFile string
	callsMu   sync.Mutex
	// part is a line not yet ended
	part []byte
	// on: tap.js was loaded and taps Claude Code's requests
	on bool
	// open are the streams going, by tap.js's number: the id of the
	// message each is, once its message_start comes
	open    map[int]*tapStream
	ended   map[int]bool
	started map[string]bool
	// dropped are the messages told whole, as their stream came late:
	// their stream says nothing
	dropped map[string]bool
	out     emitter
	sid     string
	// limits is the allowance a reply told whose message was told whole
	// or never began, of stream limitsOf: told before the turn's end
	limits   json.RawMessage
	limitsOf int
	// toldOf is the latest stream whose allowance was told with it: an
	// older one's is never told after it
	toldOf int
}

type tapStream struct {
	id      string
	stopped bool
	// side: a request beside the turn (not class main, or not
	// /v1/messages itself): its events are the helper's to keep, never
	// told to the bridge as the turn's
	side bool
	// limits is the rate_limit_info its reply's headers tell, until told
	limits json.RawMessage
}

// newTap writes tap.js and the file it writes to in a folder of the
// helper's, and returns the environment that has Claude Code load it:
// nil, with no tap, where that can't be done. path maps a path of the
// helper's to Claude Code's (shim.path).
func newTap(path func(string) string) (*tap, []string) {
	dir, err := os.MkdirTemp("", tapPrefix+strconv.Itoa(os.Getpid())+"-")
	if err != nil {
		return nil, nil
	}
	t := &tap{dir: dir, open: map[int]*tapStream{}, ended: map[int]bool{}, started: map[string]bool{}, dropped: map[string]bool{}}
	js, out := filepath.Join(dir, "tap.js"), filepath.Join(dir, "tap.jsonl")
	if os.WriteFile(js, tapJS, 0o600) != nil || os.WriteFile(out, nil, 0o600) != nil {
		t.drop()
		return nil, nil
	}
	if t.f, err = os.Open(out); err != nil {
		t.drop()
		return nil, nil
	}
	t.rd = bufio.NewReaderSize(t.f, 1<<20)
	// BUN_OPTIONS is split at whitespace, with no quoting: a path with a
	// space in it takes its short name, or there is no tap
	preload := path(shortPath(js))
	if runtime.GOOS == "windows" && !strings.HasPrefix(preload, "/") {
		preload = filepath.ToSlash(preload)
	}
	if strings.ContainsAny(preload, " \t\r\n") {
		t.drop()
		return nil, nil
	}
	opts := "--preload " + preload
	// the user's own, but not a Windows one's for a Claude Code in WSL
	if v := strings.TrimSpace(os.Getenv("BUN_OPTIONS")); v != "" {
		opts = v + " " + opts
	}
	env := []string{"BUN_OPTIONS=" + opts, tapEnv + "=" + path(out)}
	calls := filepath.Join(dir, "calls.jsonl")
	if os.WriteFile(calls, nil, 0o600) == nil {
		t.callsFile = calls
		env = append(env, CallsEnv+"="+path(calls))
	}
	if g := os.Getenv(GuardEnv); g != "" {
		env = append(env, GuardEnv+"="+path(g))
	}
	return t, env
}

// newCallTap is the tap of a -p run: it copies no stream (the bridge's own
// -p stream already says the turn), only the usage of the requests Claude
// Code makes beside it, which the gateway would never see. Nil when that
// can't be done, and the run goes on without it.
func newCallTap(path func(string) string) (*tap, []string) {
	dir, err := os.MkdirTemp("", tapPrefix+strconv.Itoa(os.Getpid())+"-")
	if err != nil {
		return nil, nil
	}
	t := &tap{dir: dir, open: map[int]*tapStream{}, ended: map[int]bool{}, started: map[string]bool{}, dropped: map[string]bool{}}
	js, calls := filepath.Join(dir, "tap.js"), filepath.Join(dir, "calls.jsonl")
	if os.WriteFile(js, tapJS, 0o600) != nil || os.WriteFile(calls, nil, 0o600) != nil {
		t.drop()
		return nil, nil
	}
	// the calls-only tap has no file for the turn's streams (t.f stays
	// nil): tap.js copies the side requests alone
	t.callsFile = calls
	preload := path(shortPath(js))
	if runtime.GOOS == "windows" && !strings.HasPrefix(preload, "/") {
		preload = filepath.ToSlash(preload)
	}
	if strings.ContainsAny(preload, " \t\r\n") {
		t.drop()
		return nil, nil
	}
	opts := "--preload " + preload
	if v := strings.TrimSpace(os.Getenv("BUN_OPTIONS")); v != "" {
		opts = v + " " + opts
	}
	return t, []string{"BUN_OPTIONS=" + opts, CallsEnv + "=" + path(calls)}
}

// drop removes the tap's folder.
func (t *tap) drop() {
	if t == nil {
		return
	}
	if t.f != nil {
		_ = t.f.Close()
	}
	_ = os.RemoveAll(t.dir)
}

// read tells what tap.js wrote since it was last read.
func (t *tap) read() {
	if t == nil || t.rd == nil {
		// a calls-only tap copies no stream
		return
	}
	for {
		line, err := t.rd.ReadBytes('\n')
		t.part = append(t.part, line...)
		if err != nil {
			return
		}
		t.line(t.part)
		t.part = nil
	}
}

func (t *tap) line(b []byte) {
	var l struct {
		Tap   string          `json:"tap"`
		S     int             `json:"s"`
		Open  bool            `json:"open"`
		End   string          `json:"end"`
		Event json.RawMessage `json:"e"`
		// the reply's anthropic-ratelimit-unified-* headers
		Headers map[string]string `json:"h"`
		// the request's class, and its path past /v1/messages
		Class string `json:"cls"`
		Path  string `json:"path"`
	}
	if json.Unmarshal(b, &l) != nil || t.ended[l.S] {
		return
	}
	switch {
	case l.Tap != "":
		t.on = l.Tap == "on"
	case l.Open:
		// the class and path are told on the opening; a test's bare one
		// (no class) is the turn's own stream
		t.open[l.S] = &tapStream{limits: rateLimitInfo(l.Headers), side: l.Class != "" && isSideCall(l.Class, l.Path)}
	case len(l.Event) > 0:
		var e struct {
			Type    string `json:"type"`
			Message struct {
				ID string `json:"id"`
			} `json:"message"`
		}
		if json.Unmarshal(l.Event, &e) != nil {
			return
		}
		st := t.open[l.S]
		if e.Type == "message_start" {
			var limits json.RawMessage
			side := false
			if st != nil {
				limits, side = st.limits, st.side
			}
			st = &tapStream{id: e.Message.ID, limits: limits, side: side}
			t.open[l.S] = st
			if t.dropped[st.id] {
				t.keepLimits(l.S, st)
				return
			}
			if side {
				// its usage is tap.js's to report; nothing of it is the
				// turn's, and its allowance says nothing of the account
				return
			}
			t.started[st.id] = true
			// as -p tells it, before the reply: the bridge says it on
			// the reply's headers (limitHeaders)
			if st.limits != nil && l.S > t.toldOf {
				t.out.emit(map[string]any{"type": "rate_limit_event", "rate_limit_info": st.limits})
				t.toldOf = l.S
				if t.limitsOf < l.S {
					t.limits, t.limitsOf = nil, 0
				}
			}
			st.limits = nil
		}
		if st == nil || st.id == "" || st.side || t.dropped[st.id] {
			return
		}
		if e.Type == "message_stop" {
			st.stopped = true
		}
		t.event(l.Event)
	case l.End != "":
		t.end(l.S)
	}
}

// isSideCall says whether a request is one Claude Code made beside the
// turn: the classes other than main (titles, summaries, suggestions) and
// a cache touch, which keeps the class main.
func isSideCall(class, path string) bool {
	return class != "main" || (path != "" && path != "/v1/messages")
}

// end ends stream n: one cut short ends as Claude Code ends such a
// stream in -p, with a message_stop and no message_delta, which the
// bridge takes as an attempt it asks again after.
func (t *tap) end(n int) {
	st := t.open[n]
	delete(t.open, n)
	t.ended[n] = true
	if st != nil && st.side {
		// a side request's reply is no turn's: it ends as it ends
		return
	}
	t.keepLimits(n, st)
	if st != nil && st.id != "" && !st.stopped && !t.dropped[st.id] {
		t.event(json.RawMessage(`{"type":"message_stop"}`))
	}
}

func (t *tap) event(e json.RawMessage) {
	t.out.emit(map[string]any{"type": "stream_event", "event": e, "session_id": t.sid, "parent_tool_use_id": nil})
}

// going says whether a stream is open, one with no message yet if bare.
// A side request's stream is no turn's: a turn waits for none of them.
func (t *tap) going(bare bool) bool {
	for _, st := range t.open {
		if st.side {
			continue
		}
		if !bare || st.id == "" {
			return true
		}
	}
	return false
}

// before is called before the transcript's message id is told: a message
// streamed is told after its stream has begun, for the bridge to leave
// its whole rows out; one whose stream hasn't come within tapWait is told
// whole, its stream left out. A message no stream can be (no reply is
// being read: Claude Code asked again without a stream) waits for none.
func (t *tap) before(id string) {
	if t == nil {
		return
	}
	t.read()
	if !t.on || t.started[id] || t.dropped[id] {
		return
	}
	for until := time.Now().Add(tapWait); t.going(true) && time.Now().Before(until); {
		time.Sleep(tapPoll)
		t.read()
		if t.started[id] {
			return
		}
	}
	t.dropped[id] = true
}

// settle is called before a turn's end is told: its streams end first,
// within tapWait, and one still going then ends there.
func (t *tap) settle() {
	if t == nil {
		return
	}
	t.read()
	for until := time.Now().Add(tapWait); t.going(false) && time.Now().Before(until); {
		time.Sleep(tapPoll)
		t.read()
	}
	for n := range t.open {
		t.end(n)
	}
	if t.limits != nil {
		t.out.emit(map[string]any{"type": "rate_limit_event", "rate_limit_info": t.limits})
		t.limits, t.limitsOf = nil, 0
	}
}

// keepLimits keeps what stream n's reply told of the allowance, not
// told with its stream, for the turn's end, as a stream told mid-message
// would end it in the bridge: the latest reply's, and only when no later
// reply's was told already.
func (t *tap) keepLimits(n int, st *tapStream) {
	if st == nil || st.limits == nil {
		return
	}
	if n > t.toldOf && n >= t.limitsOf {
		t.limits, t.limitsOf = st.limits, n
	}
	st.limits = nil
}

// limitWindows are the windows Anthropic tells on a reply, as
// anthropic-ratelimit-unified-<window>-*, by the kind -p names them in
// its rate_limit_event (Claude Code 2.1.291).
var limitWindows = []struct{ kind, window string }{
	{"five_hour", "5h"},
	{"seven_day", "7d"},
	{"seven_day_overage_included", "7d_oi"},
}

// rateLimitInfo is a reply's allowance, from its headers, as -p tells it
// in a rate_limit_event's rate_limit_info: each window that says both its
// share used and when it renews. Nil when none does.
func rateLimitInfo(h map[string]string) json.RawMessage {
	num := func(name string) (float64, bool) {
		v := strings.TrimSpace(h["anthropic-ratelimit-unified-"+name])
		f, err := strconv.ParseFloat(v, 64)
		return f, v != "" && err == nil && !math.IsInf(f, 0) && !math.IsNaN(f)
	}
	ws := map[string]any{}
	for _, w := range limitWindows {
		used, ok := num(w.window + "-utilization")
		reset, ok2 := num(w.window + "-reset")
		if ok && ok2 {
			ws[w.kind] = map[string]any{"utilization": used, "resetsAt": int64(math.Round(reset))}
		}
	}
	if len(ws) == 0 {
		return nil
	}
	info := map[string]any{"unifiedWindows": ws}
	if s := h["anthropic-ratelimit-unified-status"]; s != "" {
		info["status"] = s
	}
	b, _ := json.Marshal(info)
	return b
}
