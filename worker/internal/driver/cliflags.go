package driver

import (
	"os/exec"
	"strings"
	"sync"
)

// cliFlagSupport remembers which optional Claude Code start flags an
// executable accepts, so a flag added in a newer CLI is passed only where it
// exists: an unknown flag makes the CLI exit instead of answering.
var cliFlagSupport sync.Map // executable -> map[string]bool

func cliAccepts(executable string, flag string) bool {
	if cached, ok := cliFlagSupport.Load(executable); ok {
		return cached.(map[string]bool)[flag]
	}
	flags := map[string]bool{}
	if out, err := exec.Command(executable, "--help").Output(); err == nil {
		help := string(out)
		for _, candidate := range []string{
			"--system-prompt-snapshot",
			"--exclude-dynamic-system-prompt-sections",
			"--system-prompt",
			"--append-system-prompt-file",
		} {
			flags[candidate] = strings.Contains(help, candidate)
		}
	}
	cliFlagSupport.Store(executable, flags)
	return flags[flag]
}
