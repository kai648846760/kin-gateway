//go:build darwin || linux

package agenttui

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func rolloutOf(cwd, text string) string {
	return `{"timestamp":"t","type":"session_meta","payload":{"id":"x","cwd":"` + cwd + `","originator":"codex-tui","source":"cli"}}
{"timestamp":"t","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"` + text + `"}]}}
`
}

// Two Codex sessions on a slot opening with the same words: each finds the
// rollout written in its own workdir, never the other's (newer) one.
func TestACodexSessionFindsTheRolloutOfItsOwnWorkdir(t *testing.T) {
	home := t.TempDir()
	mine, theirs := filepath.Join(home, "w", "codex-aaaa"), filepath.Join(home, "w", "codex-bbbb")
	for _, d := range []string{mine, theirs} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	c := &codex{home: home}
	if err := c.prepare(Spec{Workdir: mine}); err != nil {
		t.Fatal(err)
	}
	m := c.mark("hello\nmore")
	day := filepath.Join(home, "sessions", "2026", "12", "03")
	own := filepath.Join(day, "rollout-1-own.jsonl")
	other := filepath.Join(day, "rollout-2-other.jsonl")
	writeFile(t, own, rolloutOf(mine, "hello"))
	writeFile(t, other, rolloutOf(theirs, "hello"))
	later := time.Now().Add(time.Minute)
	if err := os.Chtimes(other, later, later); err != nil {
		t.Fatal(err)
	}
	if got := c.fileFor(m); got != own {
		t.Fatalf("found %q, want the session's own %q", got, own)
	}
}

func TestACodexRolloutWithoutACwdIsTakenByItsWords(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "r.jsonl")
	writeFile(t, path, `{"type":"session_meta","payload":{"id":"x"}}`+"\n")
	if !rolloutIn(path, map[string]bool{"/w": true}) {
		t.Fatal("a rollout naming no cwd is matched by the message alone")
	}
	writeFile(t, path, `{"type":"session_meta","payload":{"id":"x","cwd":"/elsewhere"}}`+"\n")
	if rolloutIn(path, map[string]bool{"/w": true}) {
		t.Fatal("another workdir's rollout is not the session's")
	}
	writeFile(t, path, `{"type":"session_meta","payload":{"id":"x","cwd":"/w"`)
	if rolloutIn(path, map[string]bool{"/w": true}) {
		t.Fatal("a first line not written whole is not known yet")
	}
}

func codexScreen(status string, below ...string) string {
	return strings.Join(append([]string{"› earlier message", "", "• " + status}, below...), "\n") + "\n\n› \n  ? for shortcuts"
}

func TestCodexRetryingAModelAtCapacityEndsTheTurnWith529(t *testing.T) {
	c := &codex{}
	working := codexScreen("Working (3s • esc to interrupt)")
	if err := c.guard(working); err != nil {
		t.Fatalf("a turn at work goes on: %v", err)
	}
	capacity := codexScreen("Reconnecting... 1/5 (12s • esc to interrupt)",
		"  └ stream disconnected - retrying sampling request (1/5 in 310.99s)...: Selected model is at capacity. Please",
		"    try a different model.")
	err := c.guard(capacity)
	if statusOf(err) != 529 || codeOf(err) != "overloaded_error" || !strings.Contains(err.Error(), "capacity") {
		t.Fatalf("err=%v status=%d", err, statusOf(err))
	}
	limit := codexScreen("Reconnecting... 2/5 (40s • esc to interrupt)",
		"  └ stream disconnected - retrying sampling request (2/5 in 31.99s)...: exceeded retry limit, last status: 429 Too",
		"    Many Requests")
	if err := (&codex{}).guard(limit); statusOf(err) != 429 {
		t.Fatalf("a limit Codex waits out is 429: %v", err)
	}
	// a limit Codex retries in a moment is left to it
	soon := codexScreen("Reconnecting... 2/5 (4s • esc to interrupt)",
		"  └ stream disconnected - retrying sampling request (2/5 in 3s)...: exceeded retry limit, last status: 429 Too Many Requests")
	if err := (&codex{}).guard(soon); err != nil {
		t.Fatalf("a short wait is Codex's: %v", err)
	}
	// the retry's own delay is not a 429
	slow := codexScreen("Reconnecting... 2/5 (40s • esc to interrupt)", "  └ stream disconnected - retrying sampling request (2/5 in 429.5s)...")
	if err := (&codex{}).guard(slow); statusOf(err) != 502 {
		t.Fatalf("a dropped stream Codex retries in minutes is 502: %v", err)
	}
}

func TestCodexReconnectingForAnotherReasonEndsAfterItsGrace(t *testing.T) {
	old := codexReconnectGrace
	codexReconnectGrace = 50 * time.Millisecond
	defer func() { codexReconnectGrace = old }()
	c := &codex{}
	screen := codexScreen("Reconnecting... 1/5 (2s • esc to interrupt)", "  └ stream disconnected - retrying sampling request (1/5 in 10ms)...")
	if err := c.guard(screen); err != nil {
		t.Fatalf("within its grace: %v", err)
	}
	// back at work: the clock starts over
	if err := c.guard(codexScreen("Working (4s • esc to interrupt)")); err != nil {
		t.Fatal(err)
	}
	if err := c.guard(screen); err != nil {
		t.Fatalf("a new reconnect has its own grace: %v", err)
	}
	time.Sleep(80 * time.Millisecond)
	if err := c.guard(screen); statusOf(err) != 502 {
		t.Fatalf("err=%v", err)
	}
	// words of an earlier reconnect left in the history are not a status line
	done := "• Reconnecting... 1/5\n  └ Selected model is at capacity.\n\n› \n  ? for shortcuts"
	if err := (&codex{}).guard(done); err != nil {
		t.Fatalf("not busy, not reconnecting: %v", err)
	}
}

func agyAt(t *testing.T, model string) (*agy, Spec) {
	t.Helper()
	home := t.TempDir()
	spec := Spec{Home: home, Workdir: filepath.Join(home, ".kin-agent", "agy-12345678"), Model: model}
	if err := os.MkdirAll(spec.Workdir, 0o700); err != nil {
		t.Fatal(err)
	}
	a := &agy{home: home}
	if err := a.prepare(spec); err != nil {
		t.Fatal(err)
	}
	return a, spec
}

const agyID, agyOtherID = "11111111-2222-4333-8444-555555555555", "66666666-7777-4888-9999-aaaaaaaaaaaa"

// agy's own log of the session names its conversation: sessions opening with
// the same words each read their own transcript.
func TestAgyReadsTheConversationItsLogNames(t *testing.T) {
	a, spec := agyAt(t, "")
	if args := strings.Join(a.args(spec), " "); !strings.Contains(args, "--log-file "+agyLogFile(spec.Workdir)) {
		t.Fatalf("agy is given a log of its own: %s", args)
	}
	turn := `{"type":"USER_INPUT","content":"<USER_REQUEST>\nhello\n</USER_REQUEST>"}` + "\n"
	writeFile(t, a.transcript(agyID), turn)
	writeFile(t, a.transcript(agyOtherID), turn)
	later := time.Now().Add(time.Minute)
	_ = os.Chtimes(a.transcript(agyOtherID), later, later)
	m := a.mark("hello")
	if got := a.fileFor(m); got != "" {
		t.Fatalf("no conversation is the session's before agy names one: %q", got)
	}
	writeFile(t, agyLogFile(spec.Workdir), "I1203 13:44:43.178090 1 common.go:562] Starting CLI program\n"+
		"I1203 13:44:45.778429 786 server.go:1269] Created conversation "+agyID+" (backend=BACKEND_TYPE_UNSPECIFIED)\n")
	if got := a.fileFor(m); got != a.transcript(agyID) {
		t.Fatalf("found %q", got)
	}
	a.cleanup()
	if fileExists(agyLogFile(spec.Workdir)) {
		t.Fatal("the session's log goes with it")
	}
}

func TestAgyFallsBackToItsMapOfWorkdirs(t *testing.T) {
	a, spec := agyAt(t, "")
	writeFile(t, a.transcript(agyOtherID), "{}\n")
	writeFile(t, filepath.Join(a.dir(), "cache", "last_conversations.json"),
		`{"/elsewhere":"`+agyID+`","`+spec.Workdir+`":"`+agyOtherID+`"}`)
	if got := a.fileFor(turnMark{}); got != a.transcript(agyOtherID) {
		t.Fatalf("found %q", got)
	}
}

func TestAgyOnAModelItsAccountLacksAnswersNothing(t *testing.T) {
	a, spec := agyAt(t, "claude-sonnet-4-6")
	writeFile(t, agyLogFile(spec.Workdir), strings.Join([]string{
		// said before agy has its model list: not the answer
		"E1203 13:20:29.311890 1 common.go:384] failed to apply model override: failed to resolve model: model claude-sonnet-4-6 is not recognized as a known model or custom model in settings",
		"I1203 13:20:30.098207 215 model_resolver.go:107] Resolving model claude-sonnet-4-6",
		"W1203 13:20:30.099430 215 model_config_manager.go:97] Failed to resolve model flag claude-sonnet-4-6: model claude-sonnet-4-6 is not recognized as a known model or custom model in settings",
		`I1203 13:20:30.099573 215 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 4 Hydrogen (High)"`,
	}, "\n")+"\n")
	err := a.guard("")
	if statusOf(err) != 400 || codeOf(err) != CodeModelNotSupported || !strings.Contains(err.Error(), "Gemini 4 Hydrogen (High)") {
		t.Fatalf("err=%v", err)
	}

	ok, spec2 := agyAt(t, "gemini-4-hydrogen-low")
	writeFile(t, agyLogFile(spec2.Workdir), strings.Join([]string{
		"E1203 13:44:43.128746 1 common.go:384] failed to apply model override: failed to resolve model: model gemini-4-hydrogen-low is not recognized as a known model or custom model in settings",
		"I1203 13:44:43.675143 268 model_resolver.go:107] Resolving model gemini-4-hydrogen-low",
		`I1203 13:44:43.675361 268 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 4 Hydrogen (Low)"`,
	}, "\n")+"\n")
	if err := ok.guard(""); err != nil {
		t.Fatalf("a model agy took: %v", err)
	}
}

// Production 2026-12-03: an Antigravity slot whose egress is in a country
// Antigravity is not offered in. agy takes the message, logs that it will not
// send it and waits at its prompt; the turn used to end 30 s later as "agy
// answered nothing".
func TestAgyRefusedAccountEndsTheTurnWith403(t *testing.T) {
	const why = "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location."
	a, spec := agyAt(t, "gemini-4-hydrogen-low")
	log := []string{
		`I1203 22:28:09.817001 214 model_config_manager.go:375] Propagating selected model override to backend: label="Gemini 4 Hydrogen (Low)"`,
		`I1203 22:28:10.391359 514 input_loop.go:104] HandleUserInput called with text: "hi"`,
		"W1203 22:28:10.406990 488 server_oauth.go:133] Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
	}
	writeFile(t, agyLogFile(spec.Workdir), strings.Join(log, "\n")+"\n")
	if err := a.guard(""); err != nil {
		t.Fatalf("a warning alone ends nothing: %v", err)
	}
	log = append(log,
		"W1203 22:28:11.521432 516 conversation_manager.go:1042] Not sending user message: "+why,
		"E1203 22:28:11.521567 516 input_loop.go:1247] SendUserMessage failed: send failed; already reported to the user: "+why,
	)
	writeFile(t, agyLogFile(spec.Workdir), strings.Join(log, "\n")+"\n")
	err := a.guard("")
	if statusOf(err) != 403 || codeOf(err) != CodeAccountIneligible || !strings.Contains(err.Error(), "not currently available in your location") || !strings.Contains(err.Error(), "换一个能用 Antigravity 的 Google 账号") || strings.Contains(err.Error(), "代理") {
		t.Fatalf("err=%v", err)
	}
	// -p says it in its result
	if agyErrorStatus(why) != 403 || agyErrorCode(why) != CodeAccountIneligible {
		t.Fatalf("status=%d code=%q", agyErrorStatus(why), agyErrorCode(why))
	}
}

// The first session after a restart: agy's account check came back before
// the message was typed, agy took no input and logged only its warning. The
// turn that comes to nothing then says why, not "answered nothing".
func TestAgyStalledTurnOnARefusedAccountIs403(t *testing.T) {
	a, spec := agyAt(t, "gemini-4-hydrogen-low")
	// the caller's own words, logged quoted, are never taken for agy's
	quoted := []string{
		`I1203 23:15:58.100001 514 input_loop.go:104] HandleUserInput called with text: "Account ineligible: test"`,
		`Account ineligible: a second line of the caller's message`,
	}
	writeFile(t, agyLogFile(spec.Workdir), strings.Join(quoted, "\n")+"\n")
	if err := a.stalled(); err != nil {
		t.Fatalf("the caller's message is not agy's warning: %v", err)
	}
	log := append(quoted,
		"W1203 23:15:58.406990 488 server_oauth.go:133] Account ineligible: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
	)
	writeFile(t, agyLogFile(spec.Workdir), strings.Join(log, "\n")+"\n")
	if err := a.guard(""); err != nil {
		t.Fatalf("while a turn may still run, the warning ends nothing: %v", err)
	}
	err := a.stalled()
	if statusOf(err) != 403 || codeOf(err) != CodeAccountIneligible || !strings.Contains(err.Error(), "not currently available in your location") || !strings.Contains(err.Error(), "换一个能用 Antigravity 的 Google 账号") || strings.Contains(err.Error(), "代理") {
		t.Fatalf("err=%v", err)
	}
	var p profile = a
	if stalledError(p) == nil {
		t.Fatal("the turn loop asks agy why")
	}
	if stalledError(&codex{}) != nil {
		t.Fatal("other agents keep the generic 502")
	}
}

func TestAgyRetryingAModelAtCapacityEndsTheTurnWith529(t *testing.T) {
	busy := func(n int) []agyRow {
		rows := []agyRow{{Type: "USER_INPUT", Content: "hi"}}
		for i := 0; i < n; i++ {
			rows = append(rows, agyRow{Type: "ERROR_MESSAGE", Error: "API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model gemini-4-hydrogen-high"})
		}
		return rows
	}
	if res := agyTurn(busy(2), 0); res != nil {
		t.Fatalf("agy's own retries get a chance: %+v", res)
	}
	res := agyTurn(busy(3), 0)
	if res == nil || res.errStatus != 529 || res.errCode != "overloaded_error" {
		t.Fatalf("res=%+v", res)
	}
	// an answer between them starts the count over
	rows := append(busy(2), agyRow{Type: "PLANNER_RESPONSE", Content: "ok"})
	rows = append(rows, busy(1)[1:]...)
	if res := agyTurn(rows, 0); res != nil {
		t.Fatalf("res=%+v", res)
	}
	if codexErrStatus("No capacity available for model x") != 529 {
		t.Fatal("capacity is 529")
	}
}
