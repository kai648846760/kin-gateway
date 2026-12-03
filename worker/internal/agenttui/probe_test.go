//go:build darwin || linux

package agenttui

import (
	"os"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/tuidrive"
)

// TestProbeAgyScreens starts agy in KIN_PROBE_AGY_HOME (an agy slot's home),
// types KIN_PROBE_KEYS (comma-separated, Go escapes: \r, \x1b[B …) one per
// KIN_PROBE_STEP, and prints the screen before each key and at the end. It
// sends no message: a debugging aid for agy's first-run screens.
func TestProbeAgyScreens(t *testing.T) {
	home := os.Getenv("KIN_PROBE_AGY_HOME")
	if home == "" {
		t.Skip("KIN_PROBE_AGY_HOME not set")
	}
	bin := os.Getenv("KIN_PROBE_AGY_BIN")
	if bin == "" {
		bin = "/opt/kin-agents/bin/agy"
	}
	step := 3 * time.Second
	if d, err := time.ParseDuration(os.Getenv("KIN_PROBE_STEP")); err == nil {
		step = d
	}
	ws := home + "/.kin-agent/probe"
	_ = os.MkdirAll(ws, 0o700)
	t.Chdir(ws)
	a := &agy{home: home}
	spec := Spec{Agent: AgentAgy, Bin: bin, Home: home, Workdir: ws}
	term := tuidrive.New()
	term.Replies = a.replies()
	env := append(os.Environ(), a.env(spec)...)
	if err := term.Start(bin, a.args(spec), env); err != nil {
		t.Fatal(err)
	}
	defer term.Stop()
	show := func(label string) {
		lines := []string{}
		for _, l := range strings.Split(term.Now(), "\n") {
			if strings.TrimSpace(l) != "" {
				lines = append(lines, l)
			}
		}
		if len(lines) > 40 {
			lines = lines[len(lines)-40:]
		}
		t.Logf("=== %s\n%s", label, strings.Join(lines, "\n"))
	}
	time.Sleep(step)
	for i, k := range strings.Split(os.Getenv("KIN_PROBE_KEYS"), ",") {
		if k == "" {
			continue
		}
		show("before key " + string(rune('0'+i)) + " " + strings.ReplaceAll(k, "\x1b", "ESC"))
		key := strings.NewReplacer(`\r`, "\r", `\x1b`, "\x1b", `\t`, "\t", `SP`, " ").Replace(k)
		_, _ = term.Write([]byte(key))
		time.Sleep(step)
	}
	show("end")
}

// TestProbeCodexScreens starts Codex with KIN_PROBE_CODEX_HOME as its slot
// home, sends KIN_PROBE_TEXT on KIN_PROBE_MODEL, and prints the screen's
// bottom rows every KIN_PROBE_STEP for KIN_PROBE_FOR: a debugging aid for
// what Codex shows while it waits on the model (its retries, their reasons).
func TestProbeCodexScreens(t *testing.T) {
	home := os.Getenv("KIN_PROBE_CODEX_HOME")
	if home == "" {
		t.Skip("KIN_PROBE_CODEX_HOME not set")
	}
	bin := os.Getenv("KIN_PROBE_CODEX_BIN")
	step, total := 10*time.Second, 2*time.Minute
	if d, err := time.ParseDuration(os.Getenv("KIN_PROBE_STEP")); err == nil {
		step = d
	}
	if d, err := time.ParseDuration(os.Getenv("KIN_PROBE_FOR")); err == nil {
		total = d
	}
	ws := home + "/.kin-agent/probe-codex"
	_ = os.MkdirAll(ws, 0o700)
	defer os.RemoveAll(ws)
	t.Chdir(ws)
	c := &codex{home: home + "/.codex"}
	spec := Spec{Agent: AgentCodex, Bin: bin, Home: home + "/.codex", Workdir: ws, Model: os.Getenv("KIN_PROBE_MODEL")}
	if err := c.prepare(spec); err != nil {
		t.Fatal(err)
	}
	term := tuidrive.New()
	if err := term.Start(bin, c.args(spec), append(os.Environ(), c.env(spec)...)); err != nil {
		t.Fatal(err)
	}
	defer term.Stop()
	for end := time.Now().Add(30 * time.Second); !c.ready(term.Now()) && time.Now().Before(end); {
		if keys, _ := c.startup(term.Now()); keys != "" {
			_, _ = term.Write([]byte(keys))
		}
		time.Sleep(500 * time.Millisecond)
	}
	_, _ = term.Write([]byte(os.Getenv("KIN_PROBE_TEXT")))
	time.Sleep(500 * time.Millisecond)
	_, _ = term.Write([]byte("\r"))
	started := time.Now()
	for time.Since(started) < total {
		time.Sleep(step)
		screen := term.Now()
		var lines []string
		for _, l := range strings.Split(screen, "\n") {
			if strings.TrimSpace(l) != "" {
				lines = append(lines, l)
			}
		}
		if len(lines) > 14 {
			lines = lines[len(lines)-14:]
		}
		t.Logf("=== +%s guard=%v\n%s", time.Since(started).Round(time.Second), c.guard(screen), strings.Join(lines, "\n"))
	}
}

// TestProbeCodexLog reads a slot's Codex log database for a thread's retries
// (KIN_PROBE_CODEX_HOME: CODEX_HOME; KIN_PROBE_THREAD) as a turn's guard
// would, from the start of the log.
func TestProbeCodexLog(t *testing.T) {
	home, thread := os.Getenv("KIN_PROBE_CODEX_HOME"), os.Getenv("KIN_PROBE_THREAD")
	if home == "" || thread == "" {
		t.Skip("KIN_PROBE_CODEX_HOME and KIN_PROBE_THREAD")
	}
	l := codexLog{home: home}
	defer l.close()
	l.begin()
	t.Logf("log %s: rows up to id %d", l.path, l.from)
	l.from, l.since, l.at = 0, 0, time.Time{}
	started := time.Now()
	for _, r := range l.retries(thread) {
		t.Logf("retry %s/%s in %s: %q -> %v", r.n, r.max, r.delay, r.why, r.verdict())
	}
	t.Logf("read in %s", time.Since(started))
}
