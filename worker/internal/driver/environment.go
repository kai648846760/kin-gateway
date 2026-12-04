package driver

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// The inference process runs in a slot sandbox; the caller's tools run on the
// caller's own machine. Claude Code always describes the machine it runs on
// (its working directory, platform, shell), which is the slot, not the caller.
// Left alone, the model answers "my working directory is /home/kincli" and
// reasons about a filesystem it cannot see.
//
// Three things keep the caller's own environment in front of the model:
//   - a note appended to the caller's system prompt, saying the sandbox is not
//     the caller's machine and naming the caller's working directory;
//   - the environment report Claude Code adds to each request (a system turn
//     after the user's) told with the caller's facts in place of the slot's:
//     tap.js puts callerEnvironmentItems where the slot's directory, platform,
//     shell, OS, git state and scratchpad folder were, and drops those the
//     caller never stated. Each "# Environment update" the slot's CLI sends as
//     its own facts change (a new process's scratchpad folder) is told the
//     same way, with what it says of the slot's earlier ones ("announced
//     earlier … no longer applies"). The rest of the report, and every other
//     byte of the request, stays Claude Code's;
//   - the CLI itself running in the caller's directory, when the slot has that
//     path.

const callerEnvironmentNote = "\n\n# Where this session runs\n" +
	"The tools in this session run on the caller's machine, not on the machine this assistant process runs in. " +
	"The process is a sandbox slot with no access to the caller's filesystem: a file path only means something as an argument to a caller tool. "

// systemWithCallerEnvironment is the caller's system text with the session's
// environment described: which directory the caller is working in, and that
// the sandbox is not it.
func systemWithCallerEnvironment(system, callerCwd string) string {
	cwd := strings.TrimSpace(callerCwd)
	if cwd == "" {
		return system
	}
	return system + callerEnvironmentNote +
		"The caller's working directory is " + quoteCallerCwd(cwd) + ". " +
		"An environment report that names another working directory describes that sandbox, not the caller's machine."
}

// callerEnvironmentMarker opens the list of facts in Claude Code's
// environment report ("# Environment\nYou have been invoked in …").
const callerEnvironmentMarker = "You have been invoked in the following environment:"

// callerMachineKeys are the report's items that describe the machine it was
// made on: the ones tap.js takes out of the slot's report.
var callerMachineKeys = []string{
	"Primary working directory", "Is a git repository", "Version control system",
	"Additional working directories", "Platform", "Shell", "OS Version", "Scratchpad directory",
}

// callerEnvironmentLimit bounds what the CLI is started with (tap.js reads it
// from its environment, which a single value of over 128 KiB cannot be in).
const (
	callerEnvironmentItemMax = 4096
	callerEnvironmentMax     = 16384
)

func callerMachineItem(line string) bool {
	rest, ok := strings.CutPrefix(line, " - ")
	if !ok {
		return false
	}
	for _, key := range callerMachineKeys {
		if strings.HasPrefix(rest, key+":") {
			return true
		}
	}
	return false
}

// callerEnvironmentItems are the caller's own machine facts as items of
// Claude Code's environment report (" - Platform: darwin"), for tap.js to
// tell in place of the slot's: the working directory the conversation runs
// in, then the rest as the caller's latest report states them. A caller with
// no report (an API client) has only its directory, or nothing: the slot's
// facts are dropped all the same. Never nil.
func callerEnvironmentItems(payload map[string]any, callerCwd string) []string {
	items := []string{}
	size := 2
	add := func(line string) {
		line = strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f || r == 0x2028 || r == 0x2029 {
				return -1
			}
			return r
		}, line)
		if strings.TrimSpace(line) == "" || len(line) > callerEnvironmentItemMax {
			return
		}
		encoded, _ := json.Marshal(line)
		if size+len(encoded)+1 > callerEnvironmentMax {
			return
		}
		size += len(encoded) + 1
		items = append(items, line)
	}
	if cwd := strings.TrimSpace(callerCwd); cwd != "" {
		add(" - Primary working directory: " + quoteCallerCwd(cwd))
	}
	report := callerEnvironmentReport(payload)
	if report == "" {
		return items
	}
	nested := false
	for _, line := range strings.Split(report, "\n") {
		line = strings.TrimRight(line, "\r")
		if nested {
			if strings.HasPrefix(line, "  ") && strings.HasPrefix(strings.TrimLeft(line, " "), "- ") {
				add(line)
				continue
			}
			nested = false
		}
		if !callerMachineItem(line) {
			continue
		}
		// the directory is the conversation's (callerCwd), as the note says it
		if strings.HasPrefix(line, " - Primary working directory:") {
			continue
		}
		add(line)
		nested = strings.HasPrefix(line, " - Additional working directories:")
	}
	return items
}

// callerEnvironmentReport is the list of facts of the caller's latest
// environment report: in its environment turn, else in its system prompt.
// "" when it sent none.
func callerEnvironmentReport(payload map[string]any) string {
	texts := []string{systemPrompt(payload["system"])}
	messages, _ := payload["messages"].([]any)
	for _, item := range messages {
		if message, ok := item.(map[string]any); ok && isSystemTurn(message) {
			texts = append(texts, renderSystemTurn(message["content"]))
		}
	}
	for i := len(texts) - 1; i >= 0; i-- {
		at := strings.LastIndex(texts[i], callerEnvironmentMarker)
		if at < 0 {
			continue
		}
		rest := texts[i][at+len(callerEnvironmentMarker):]
		// the facts are the item lines straight after the marker's line
		_, rest, _ = strings.Cut(rest, "\n")
		lines := strings.Split(rest, "\n")
		end := 0
		for end < len(lines) && (strings.HasPrefix(lines[end], " - ") || strings.HasPrefix(lines[end], "  ")) {
			end++
		}
		return strings.Join(lines[:end], "\n")
	}
	return ""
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

// isSystemTurn says whether a message is one of the caller's system (or
// developer) turns rather than a turn of the conversation.
func isSystemTurn(message map[string]any) bool {
	role := strings.TrimSpace(stringValue(message["role"]))
	return role == "system" || role == "developer"
}

// openingSystemTurns is how many messages open the conversation as system
// turns, before its first user or assistant turn: an OpenAI-shaped caller's
// system prompt, which requestSystem reads. Every later system turn is told
// where it is in the conversation (systemNotes).
func openingSystemTurns(messages []any) int {
	for index, item := range messages {
		message, ok := item.(map[string]any)
		if !ok || !isSystemTurn(message) {
			return index
		}
	}
	return len(messages)
}

// systemNotes are the words of the caller's system turns in messages[from:to]
// past the opening ones, each as the model is told it in the turn it came
// with: not the environment report, nor a turn with no words (only the
// turn's controls).
func systemNotes(messages []any, from, to int) []string {
	if open := openingSystemTurns(messages); from < open {
		from = open
	}
	if to > len(messages) {
		to = len(messages)
	}
	var notes []string
	for index := from; index < to; index++ {
		message, ok := messages[index].(map[string]any)
		if !ok || !isSystemTurn(message) || isCallerEnvironmentTurn(message) {
			continue
		}
		if text := strings.TrimSpace(renderSystemTurn(message["content"])); text != "" {
			notes = append(notes, systemMark+text)
		}
	}
	return notes
}

// systemMark opens a system turn's words where they are told with a turn of
// the conversation, as the history marks each turn by its role.
const systemMark = "System:\n"

// withSystemNotes is a turn's content with the system turns that came before
// and after it: words before and after a string, text blocks around blocks.
func withSystemNotes(content any, before, after []string) any {
	if len(before) == 0 && len(after) == 0 {
		return content
	}
	if text, ok := content.(string); ok {
		parts := append(append(append([]string{}, before...), text), after...)
		kept := parts[:0]
		for _, part := range parts {
			if strings.TrimSpace(part) != "" {
				kept = append(kept, part)
			}
		}
		return strings.Join(kept, "\n\n")
	}
	blocks, ok := content.([]any)
	if !ok {
		return content
	}
	out := make([]any, 0, len(blocks)+2)
	if len(before) > 0 {
		out = append(out, map[string]any{"type": "text", "text": strings.Join(before, "\n\n")})
	}
	out = append(out, blocks...)
	if len(after) > 0 {
		out = append(out, map[string]any{"type": "text", "text": strings.Join(after, "\n\n")})
	}
	return out
}

// previousTurn is the index of the last user or assistant turn before index,
// -1 when none is.
func previousTurn(messages []any, index int) int {
	for i := index - 1; i >= 0; i-- {
		message, ok := messages[i].(map[string]any)
		if ok && !isSystemTurn(message) {
			return i
		}
	}
	return -1
}

// resultsWithSystemNotes are a parked turn's tool results with the system
// turns that came with them, told after the last result the process waits
// on, where the caller put them: after the results. The caller's map is not
// changed.
func resultsWithSystemNotes(results map[string]mcpbridge.Result, shown []string, notes []string) map[string]mcpbridge.Result {
	if len(notes) == 0 || len(results) == 0 {
		return results
	}
	last := ""
	for _, id := range shown {
		if _, ok := results[id]; ok {
			last = id
		}
	}
	if last == "" {
		return results
	}
	out := make(map[string]mcpbridge.Result, len(results))
	for id, result := range results {
		out[id] = result
	}
	result := out[last]
	result.Content = append(append([]map[string]any(nil), result.Content...), map[string]any{"type": "text", "text": strings.Join(notes, "\n\n")})
	out[last] = result
	return out
}
