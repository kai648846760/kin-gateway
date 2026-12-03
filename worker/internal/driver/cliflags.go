package driver

import (
	"context"
	"os/exec"
	"strings"
	"sync"
	"time"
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

// cliVersions remembers each executable's version (cliVersion).
var cliVersions sync.Map // executable -> string

// cliVersion is the version an executable reports ("2.1.335"), "" when it
// reports none. A transcript written for it carries it as Claude Code's own
// lines do.
func cliVersion(executable string) string {
	executable = strings.TrimSpace(executable)
	if executable == "" {
		return ""
	}
	if cached, ok := cliVersions.Load(executable); ok {
		return cached.(string)
	}
	version := ""
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if out, err := exec.CommandContext(ctx, executable, "--version").Output(); err == nil {
		if fields := strings.Fields(string(out)); len(fields) > 0 && strings.Count(fields[0], ".") >= 2 {
			version = fields[0]
		}
	}
	cliVersions.Store(executable, version)
	return version
}
