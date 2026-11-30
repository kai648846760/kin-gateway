package driver

import (
	"os"
	"path/filepath"
	"strings"
)

// The inference process runs in a slot sandbox; the caller's tools run on the
// caller's own machine. Claude Code always describes the machine it runs on
// (its working directory, platform, shell), which is the slot, not the caller.
// Left alone, the model answers "my working directory is /home/kincli" and
// reasons about a filesystem it cannot see.
//
// Two things keep the caller's own environment in front of the model:
//   - a note appended to the caller's system prompt, saying the sandbox is not
//     the caller's machine and naming the caller's working directory;
//   - the CLI itself running in the caller's directory, when the slot has that
//     path, so the environment Claude Code renders is the caller's.

const callerEnvironmentNote = "\n\n# Where this session runs\n" +
	"The tools in this session run on the caller's machine, not on the machine this assistant process runs in. " +
	"The process is a sandbox slot with no access to the caller's filesystem: a file path only means something as an argument to a caller tool. " +
	"Any working directory, operating system or shell reported below or elsewhere in this prompt describes that sandbox and is not the caller's. "

// systemWithCallerEnvironment is the caller's system text with the session's
// environment described: which directory the caller is working in, and that
// the sandbox is not it.
func systemWithCallerEnvironment(system, callerCwd string) string {
	cwd := strings.TrimSpace(callerCwd)
	if cwd == "" {
		return system
	}
	return system + callerEnvironmentNote +
		"The caller's working directory is " + quoteCallerCwd(cwd) + "."
}

// quoteCallerCwd renders the caller's path as one inert sentence fragment: no
// control characters, nothing a model could read as markup.
func quoteCallerCwd(cwd string) string {
	clean := strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, cwd)
	clean = strings.TrimSpace(clean)
	if clean == "" {
		return "(unknown)"
	}
	if len(clean) > 512 {
		clean = clean[:512]
	}
	return clean
}

// callerWorkdir is the directory the CLI runs in: the caller's own when the
// slot has that path (a caller tool's output is then found where it says), the
// slot home otherwise. It never creates the caller's directory.
func callerWorkdir(callerCwd, fallback string) string {
	cwd := strings.TrimSpace(callerCwd)
	if cwd == "" || !filepath.IsAbs(cwd) {
		return fallback
	}
	info, err := os.Stat(cwd)
	if err != nil || !info.IsDir() {
		return fallback
	}
	return cwd
}

// renderSystemTurn is the text of a system turn, without tool controls.
func renderSystemTurn(content any) string {
	switch value := content.(type) {
	case string:
		return value
	case []any:
		parts := make([]string, 0, len(value))
		for _, block := range value {
			record, ok := block.(map[string]any)
			if !ok {
				if text, ok := block.(string); ok {
					parts = append(parts, text)
				}
				continue
			}
			if stringValue(record["type"]) == "text" {
				parts = append(parts, stringValue(record["text"]))
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

// callerEnvironmentUpdate is the environment text a caller repeats on every
// turn of a conversation (Claude Code's own environment turn, and its
// "# Environment update" on resume). It is not the caller's instructions: the
// request's own system field is. When the conversation already holds that text
// from an earlier turn, repeating it would change the prompt on every turn and
// restart the session; the session is started from the request's system field
// instead.
func callerEnvironmentUpdate(system string) bool {
	text := strings.TrimSpace(system)
	return strings.HasPrefix(text, "# Environment") ||
		strings.HasPrefix(text, "# Environment update")
}

// isCallerEnvironmentTurn reports whether a message is that environment turn
// and not a turn of the conversation (Claude Code sends it after the user's
// turn; a tool-control system turn carries only controls).
func isCallerEnvironmentTurn(message map[string]any) bool {
	role := strings.TrimSpace(stringValue(message["role"]))
	if role != "system" && role != "developer" {
		return false
	}
	return callerEnvironmentUpdate(renderSystemTurn(message["content"]))
}
