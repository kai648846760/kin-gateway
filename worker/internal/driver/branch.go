package driver

// Where a request goes on. A live Claude Code process takes a request in
// place only when the request goes on exactly from where that process left
// its caller: the results of every tool call it handed back, or the next
// user turn after the reply it gave. Anything else — a side ask Claude Code
// makes beside the conversation, a request whose process is gone or in a
// turn, a history that moved on — runs in a new process that resumes a copy
// of the slot's own transcript cut at the point the request goes on from.
// Its earlier turns are then read from the prompt cache, and what came after
// the cut is written from the request (native.go); a history no transcript
// of the slot holds is written whole.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// messageToolIDs are the tool_use ids of an assistant message as the caller
// holds it.
func messageToolIDs(content any) []string {
	blocks, ok := content.([]any)
	if !ok {
		return nil
	}
	var ids []string
	for _, block := range blocks {
		record, _ := block.(map[string]any)
		if stringValue(record["type"]) == "tool_use" {
			if id := stringValue(record["id"]); id != "" {
				ids = append(ids, id)
			}
		}
	}
	return ids
}

// messageText is the words of an assistant message, the same whether read
// from the caller's history or from Claude Code's transcript: its text
// blocks with every run of white space as one space, so a caller that joined
// the blocks (an OpenAI-shaped history) still reads the same.
func messageText(content any) string {
	if text, ok := content.(string); ok {
		return words(text)
	}
	blocks, ok := content.([]any)
	if !ok {
		return ""
	}
	parts := make([]string, 0, len(blocks))
	for _, block := range blocks {
		record, _ := block.(map[string]any)
		if stringValue(record["type"]) != "text" {
			continue
		}
		parts = append(parts, stringValue(record["text"]))
	}
	return words(strings.Join(parts, " "))
}

// words is text with every run of white space as one space.
func words(text string) string {
	return strings.Join(strings.Fields(text), " ")
}

// answeredMessage is the assistant message the user turn at lastUser goes on
// from, nil when the turn follows no assistant message.
func answeredMessage(messages []any, lastUser int) map[string]any {
	for index := lastUser - 1; index >= 0; index-- {
		message, _ := messages[index].(map[string]any)
		switch stringValue(message["role"]) {
		case "system", "developer":
			continue
		case "assistant":
			return message
		}
		return nil
	}
	return nil
}

// sideAsks open the asks Claude Code makes of a conversation beside its
// turns — the next-prompt suggestion, a running agent's few-word progress
// summary, the recap for a user who comes back. Each is sent as the
// conversation's history plus the ask, and answered, the caller drops it:
// the conversation's own next request goes on from before it.
func sideAsk(payload map[string]any) bool {
	messages, _ := payload["messages"].([]any)
	lastUser := lastUserIndex(messages)
	if lastUser < 0 {
		return false
	}
	message, _ := messages[lastUser].(map[string]any)
	var texts []string
	switch content := message["content"].(type) {
	case string:
		texts = append(texts, content)
	case []any:
		for _, block := range content {
			record, _ := block.(map[string]any)
			if stringValue(record["type"]) == "text" {
				texts = append(texts, stringValue(record["text"]))
			}
		}
	}
	for _, text := range texts {
		text = strings.TrimSpace(text)
		switch {
		case strings.HasPrefix(text, "[SUGGESTION MODE:"):
			return true
		case strings.HasPrefix(text, "Describe your ") && strings.Contains(text, " in 3-5 words"):
			return true
		case strings.HasPrefix(text, "The user stepped away"):
			return true
		}
	}
	return false
}

// transcriptMessage is one model message of a Claude Code transcript. Claude
// Code writes each content block of a message as a line of its own, all with
// the message's id.
type transcriptMessage struct {
	start, end int // where its first line starts and its last line ends
	tools      []string
	texts      []string
}

func (m *transcriptMessage) text() string {
	return words(strings.Join(m.texts, " "))
}

// transcriptIndex is what a transcript holds that a caller's history can be
// matched against.
type transcriptIndex struct {
	sid, path string
	data      []byte
	messages  []*transcriptMessage
	byTool    map[string]*transcriptMessage
	byText    map[string][]*transcriptMessage
}

// indexTranscript reads the model messages of a transcript. A line still
// being written (no newline yet) is no line.
func indexTranscript(sid, path string, data []byte) *transcriptIndex {
	index := &transcriptIndex{sid: sid, path: path, data: data, byTool: map[string]*transcriptMessage{}, byText: map[string][]*transcriptMessage{}}
	byID := map[string]*transcriptMessage{}
	assistant := []byte(`"assistant"`)
	for at := 0; at < len(data); {
		nl := bytes.IndexByte(data[at:], '\n')
		if nl < 0 {
			break
		}
		start, line := at, data[at:at+nl]
		at += nl + 1
		if !bytes.Contains(line, assistant) {
			continue
		}
		var row struct {
			Type    string `json:"type"`
			Message struct {
				ID      string          `json:"id"`
				Model   string          `json:"model"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		// a <synthetic> row is Claude Code's, not the model's: the "No
		// response requested." it puts before words told after tool
		// results, an API error. No caller holds it.
		if json.Unmarshal(line, &row) != nil || row.Type != "assistant" || row.Message.ID == "" || row.Message.Model == "<synthetic>" {
			continue
		}
		message := byID[row.Message.ID]
		if message == nil {
			message = &transcriptMessage{start: start}
			byID[row.Message.ID] = message
			index.messages = append(index.messages, message)
		}
		message.end = at
		var blocks []struct {
			Type string `json:"type"`
			ID   string `json:"id"`
			Text string `json:"text"`
		}
		if json.Unmarshal(row.Message.Content, &blocks) != nil {
			var text string
			if json.Unmarshal(row.Message.Content, &text) == nil {
				message.texts = append(message.texts, text)
			}
			continue
		}
		for _, block := range blocks {
			switch block.Type {
			case "tool_use":
				if block.ID != "" {
					message.tools = append(message.tools, block.ID)
					index.byTool[block.ID] = message
				}
			case "text":
				message.texts = append(message.texts, block.Text)
			}
		}
	}
	for _, message := range index.messages {
		if len(message.tools) == 0 {
			if text := message.text(); text != "" {
				index.byText[text] = append(index.byText[text], message)
			}
		}
	}
	return index
}

// transcriptCut is where a request goes on in a transcript of the slot.
type transcriptCut struct {
	source *transcriptIndex
	at     int  // bytes of the transcript the new process starts from
	from   int  // the first message of the request the cut transcript lacks
	before bool // cut before the message that asked for the caller's tools
	// whole: nothing of the conversation follows the cut, so the transcript
	// itself can be resumed when no process has it
	whole bool
	// end and tools, for a cut before a message that asked for tools: where
	// that message ends in the transcript and the calls it made there. When
	// they are the request's, the message is kept as Claude Code wrote it and
	// the cut goes after it (native.go).
	end   int
	tools []string
}

// anchorWalk bounds how far back a request's history is searched for a
// message the slot's transcript holds.
const anchorWalk = 64

// cutFor finds the latest message of the request's history one of the
// transcripts holds. A message that asked for tools is found by their ids
// and cut before (a new process cannot take results of calls it never made:
// the message and its results are told as text); a reply in words is cut
// after, when only one message of the transcript has those words.
func cutFor(indexes []*transcriptIndex, messages []any, lastUser int) *transcriptCut {
	walked := 0
	for i := lastUser - 1; i >= 0 && walked < anchorWalk; i-- {
		message, _ := messages[i].(map[string]any)
		if stringValue(message["role"]) != "assistant" {
			continue
		}
		walked++
		ids := messageToolIDs(message["content"])
		text := ""
		if len(ids) == 0 {
			if text = messageText(message["content"]); text == "" {
				continue
			}
		}
		for _, index := range indexes {
			if len(ids) > 0 {
				if found := index.byTool[ids[0]]; found != nil && found.start > 0 {
					return &transcriptCut{source: index, at: found.start, from: i, before: true, end: found.end, tools: found.tools}
				}
				continue
			}
			if found := index.byText[text]; len(found) == 1 {
				last := index.messages[len(index.messages)-1] == found[0]
				whole := last && !bytes.Contains(index.data[found[0].end:], []byte(`"type":"user"`))
				return &transcriptCut{source: index, at: found[0].end, from: i + 1, whole: whole}
			}
		}
	}
	return nil
}

// transcriptPath is where Claude Code keeps a session's transcript in the
// slot, "" when it has none.
func transcriptPath(configDir, sid string) string {
	if strings.TrimSpace(sid) == "" || strings.ContainsAny(sid, `/\`) || strings.Contains(sid, "..") {
		return ""
	}
	matches, _ := filepath.Glob(filepath.Join(configDir, "projects", "*", sid+".jsonl"))
	for _, match := range matches {
		if info, err := os.Stat(match); err == nil && !info.IsDir() {
			return match
		}
	}
	return ""
}

// readTranscripts indexes the transcripts named, skipping missing ones.
func readTranscripts(configDir string, sids []string) []*transcriptIndex {
	var out []*transcriptIndex
	seen := map[string]bool{}
	for _, sid := range sids {
		if sid == "" || seen[sid] {
			continue
		}
		seen[sid] = true
		path := transcriptPath(configDir, sid)
		if path == "" {
			continue
		}
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		out = append(out, indexTranscript(sid, path, data))
	}
	return out
}

// cutWait is how long a cut waits for a reply the slot just gave to reach
// its transcript: Claude Code writes the file as it goes, not before the
// reply reaches the caller.
var cutWait = 2 * time.Second

// findCut searches the transcripts for where the request goes on; expected
// says a live process gave the reply the request goes on from, so it is
// waited for while it reaches the file.
func findCut(configDir string, sids []string, messages []any, lastUser int, expected bool) *transcriptCut {
	deadline := time.Now().Add(cutWait)
	for {
		if cut := cutFor(readTranscripts(configDir, sids), messages, lastUser); cut != nil || !expected || time.Now().After(deadline) {
			return cut
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// copyCut writes the cut transcript as a new session of the slot, in the
// same project directory, and returns its id.
func copyCut(cut *transcriptCut) (string, error) {
	sid := newNativeSessionID()
	lines := bytes.ReplaceAll(cut.source.data[:cut.at], []byte(`"sessionId":"`+cut.source.sid+`"`), []byte(`"sessionId":"`+sid+`"`))
	path := filepath.Join(filepath.Dir(cut.source.path), sid+".jsonl")
	if err := os.WriteFile(path, lines, 0o600); err != nil {
		_ = os.Remove(path)
		return "", err
	}
	return sid, nil
}

// removeTranscript deletes a session's transcript from the slot.
func removeTranscript(configDir, sid string) {
	if path := transcriptPath(configDir, sid); path != "" {
		_ = os.Remove(path)
	}
}

// shortID is the head of a session id, enough to follow it in the log.
func shortID(sid string) string {
	if len(sid) > 8 {
		return sid[:8]
	}
	return sid
}
