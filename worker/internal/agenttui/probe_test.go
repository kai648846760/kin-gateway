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
