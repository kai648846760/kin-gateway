package driver

// Every new process resumes. When a conversation comes to a process that
// holds none of it — a slot it never ran on, a process that is gone, a
// history that moved on — its history is written into the slot as a Claude
// Code transcript of its own and resumed with --resume, as Claude Code
// resumes any session: the model is sent the conversation as the turns it
// was, tool calls and their results, images and documents, and is told only
// the new turn. Nothing is pasted into a message.
//
// The request is what is written: it holds the whole conversation as the
// caller has it now, whichever slots its turns ran on, so the transcript is
// never behind it. Where a transcript of the slot already holds the
// conversation up to a point (findCut), that much is kept as Claude Code
// wrote it — its own turns, with their thinking — and only what follows is
// written from the request. A transcript of another slot is never carried
// over: it holds that seat's account (the session's owner, the email the CLI
// tells the model), and its thinking is bound to that seat's prompt.
//
// The thinking of the turns written from the request is left out: a thinking
// block's signature is bound to the conversation that produced it (system
// prompt, tools, every message before it), which a process of another slot
// does not send as it was; the API takes a history without it.
//
// A request that goes on from tool results — a slot hop inside a tool loop —
// has the call message and its results written too, and the process is told
// continueTurnInput, Claude Code's own words for going on with an interrupted
// turn. It is not started with CLAUDE_CODE_RESUME_INTERRUPTED_TURN: with it,
// Claude Code goes on at startup, before its MCP servers are connected, so
// the turn is sent with no tools at all (the kin tool server carries every
// one) and the model can only end it — the caller's agent stops mid-task.
// A told input waits for the kin tools to be listed (claudetui; -p waits for
// its MCP servers before reading stdin). Claude Code puts a <synthetic>
// "No response requested." reply between the results and the words, which
// indexTranscript leaves out.

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// continueTurnInput is told to a process that resumes a transcript ending in
// tool results the model has not seen yet: the words Claude Code itself sends
// when it goes on with an interrupted turn.
const continueTurnInput = "Continue from where you left off."

// apiIDPattern is what the API takes as a tool call id.
var apiIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,256}$`)

// nativeTurn is one message of the conversation as the transcript holds it.
type nativeTurn struct {
	role    string
	content any
}

// nativeTurns are the caller's messages[from:to] as Claude Code's transcript
// holds them. A system turn of the caller is told with the user turn beside
// it, as the API reads it (systemNotes): after the user turn it follows,
// else before the next one; one left after the last assistant turn is the
// current turn's (cliInputFrom). Thinking is left out (see above).
func nativeTurns(messages []any, from, to int) ([]nativeTurn, []string, error) {
	var turns []nativeTurn
	var pending []string
	if from < 0 {
		from = 0
	}
	if to > len(messages) {
		to = len(messages)
	}
	for index := from; index < to; index++ {
		message, ok := messages[index].(map[string]any)
		if !ok {
			return nil, nil, fmt.Errorf("messages[%d] is not an object", index)
		}
		if isSystemTurn(message) {
			notes := systemNotes(messages, index, index+1)
			if len(notes) == 0 {
				continue
			}
			if last := len(turns) - 1; last >= 0 && turns[last].role == "user" {
				turns[last].content = withNotesAfter(turns[last].content, notes)
			} else {
				pending = append(pending, notes...)
			}
			continue
		}
		switch role := strings.TrimSpace(stringValue(message["role"])); role {
		case "user":
			content, err := nativeUserContent(message["content"])
			if err != nil {
				return nil, nil, fmt.Errorf("messages[%d]: %w", index, err)
			}
			if len(pending) > 0 {
				if hasToolResults(content) {
					content = withNotesAfter(content, pending)
				} else {
					content = withSystemNotes(content, pending, nil)
				}
				pending = nil
			}
			if emptyContent(content) {
				continue
			}
			turns = append(turns, nativeTurn{role: "user", content: content})
		case "assistant":
			content, err := nativeAssistantContent(message["content"])
			if err != nil {
				return nil, nil, fmt.Errorf("messages[%d]: %w", index, err)
			}
			if len(content) == 0 {
				continue
			}
			turns = append(turns, nativeTurn{role: "assistant", content: content})
		default:
			return nil, nil, fmt.Errorf("messages[%d] has role %q", index, role)
		}
	}
	return turns, pending, nil
}

// withNotesAfter is content with system notes after it: a message holding
// tool results must open with them, so nothing goes before.
func withNotesAfter(content any, notes []string) any {
	return withSystemNotes(content, nil, notes)
}

func hasToolResults(content any) bool {
	blocks, _ := content.([]any)
	for _, block := range blocks {
		if record, ok := block.(map[string]any); ok && stringValue(record["type"]) == "tool_result" {
			return true
		}
	}
	return false
}

func emptyContent(content any) bool {
	switch value := content.(type) {
	case nil:
		return true
	case string:
		return strings.TrimSpace(value) == ""
	case []any:
		return len(value) == 0
	}
	return false
}

// nativeUserContent is a user message's content as Claude Code writes it:
// words, images, documents and tool results as the API takes them; a block
// of another kind is told in words.
func nativeUserContent(content any) (any, error) {
	if text, ok := content.(string); ok {
		return text, nil
	}
	blocks, ok := content.([]any)
	if !ok {
		return nil, errors.New("unsupported user content")
	}
	out := make([]any, 0, len(blocks))
	for _, block := range blocks {
		if text, ok := block.(string); ok {
			if text != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
			continue
		}
		record, ok := block.(map[string]any)
		if !ok {
			return nil, errors.New("unsupported content block")
		}
		switch kind := stringValue(record["type"]); kind {
		case "text":
			if text := stringValue(record["text"]); text != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
		case "image", "document":
			converted, err := nativeMedia(record)
			if err != nil {
				return nil, err
			}
			out = append(out, converted)
		case "tool_result":
			id := stringValue(record["tool_use_id"])
			if !apiIDPattern.MatchString(id) {
				return nil, errors.New("a tool result names a call id the API would not take")
			}
			result := map[string]any{"type": "tool_result", "tool_use_id": id, "content": nativeResultContent(record["content"])}
			if boolValue(record["is_error"]) {
				result["is_error"] = true
			}
			out = append(out, result)
		case "thinking", "redacted_thinking":
			continue
		default:
			text, err := renderHistoryContent([]any{record}, "Claude Code")
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(text) != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
		}
	}
	// a message holding tool results opens with them
	sorted := make([]any, 0, len(out))
	for _, block := range out {
		if stringValue(block.(map[string]any)["type"]) == "tool_result" {
			sorted = append(sorted, block)
		}
	}
	for _, block := range out {
		if stringValue(block.(map[string]any)["type"]) != "tool_result" {
			sorted = append(sorted, block)
		}
	}
	return sorted, nil
}

// nativeMedia is an image or document block with what the API reads of it.
func nativeMedia(record map[string]any) (map[string]any, error) {
	kind := stringValue(record["type"])
	source, ok := record["source"].(map[string]any)
	if !ok {
		return nil, fmt.Errorf("a %s block without a source", kind)
	}
	out := map[string]any{"type": kind, "source": source}
	if kind == "document" {
		for _, field := range []string{"title", "context", "citations"} {
			if value, ok := record[field]; ok && value != nil {
				out[field] = value
			}
		}
	}
	return out, nil
}

// nativeResultContent is a tool result's content: words, images and
// documents as they are, anything else in words.
func nativeResultContent(content any) any {
	switch value := content.(type) {
	case nil:
		return ""
	case string:
		return value
	case []any:
		out := make([]any, 0, len(value))
		for _, block := range value {
			if text, ok := block.(string); ok {
				out = append(out, map[string]any{"type": "text", "text": text})
				continue
			}
			record, ok := block.(map[string]any)
			if !ok {
				continue
			}
			switch kind := stringValue(record["type"]); kind {
			case "text":
				if text := stringValue(record["text"]); text != "" {
					out = append(out, map[string]any{"type": "text", "text": text})
				}
			case "image", "document":
				if converted, err := nativeMedia(record); err == nil {
					out = append(out, converted)
				}
			default:
				if text, err := renderHistoryContent([]any{record}, "Claude Code"); err == nil && strings.TrimSpace(text) != "" {
					out = append(out, map[string]any{"type": "text", "text": text})
				}
			}
		}
		if len(out) == 0 {
			return ""
		}
		return out
	}
	encoded, _ := json.Marshal(content)
	return string(encoded)
}

// nativeAssistantContent is an assistant message's blocks as Claude Code
// writes them: words, and the caller's tool calls under the names the slot's
// process knows them by (mcp__kin__…) with the caller's ids, so a later
// request finds them (findCut). Thinking is left out; a block the API would
// only take with its own server tool is told in words.
func nativeAssistantContent(content any) ([]any, error) {
	if text, ok := content.(string); ok {
		if strings.TrimSpace(text) == "" {
			return nil, nil
		}
		return []any{map[string]any{"type": "text", "text": text}}, nil
	}
	blocks, ok := content.([]any)
	if !ok {
		if content == nil {
			return nil, nil
		}
		return nil, errors.New("unsupported assistant content")
	}
	out := make([]any, 0, len(blocks))
	for _, block := range blocks {
		if text, ok := block.(string); ok {
			if text != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
			continue
		}
		record, ok := block.(map[string]any)
		if !ok {
			return nil, errors.New("unsupported content block")
		}
		switch kind := stringValue(record["type"]); kind {
		case "text":
			if text := stringValue(record["text"]); text != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
		case "tool_use":
			id, name := stringValue(record["id"]), strings.TrimSpace(stringValue(record["name"]))
			if !apiIDPattern.MatchString(id) {
				return nil, errors.New("a tool call has an id the API would not take")
			}
			if name == "" {
				return nil, errors.New("a tool call has no name")
			}
			input := record["input"]
			if _, ok := input.(map[string]any); !ok {
				input = map[string]any{}
			}
			out = append(out, map[string]any{"type": "tool_use", "id": id, "name": mcpbridge.ToolPrefix + bridgeToolName(name), "input": input})
		case "thinking", "redacted_thinking":
			continue
		default:
			text, err := renderHistoryContent([]any{record}, "Claude Code")
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(text) != "" {
				out = append(out, map[string]any{"type": "text", "text": text})
			}
		}
	}
	return out, nil
}

// transcriptWriter writes transcript lines the way Claude Code does: one
// line per content block of an assistant message, all with its id, each
// line's parentUuid the line before.
type transcriptWriter struct {
	sid, cwd, version, model string
	parent                   string
	clock                    time.Time
	buf                      bytes.Buffer
	// callLine is the line of the assistant message that made each call
	callLine map[string]string
}

func (w *transcriptWriter) line(kind string, fields map[string]any) (string, error) {
	id := newNativeSessionID()
	w.clock = w.clock.Add(time.Millisecond)
	row := map[string]any{
		"parentUuid": nil, "isSidechain": false, "type": kind, "uuid": id,
		"timestamp": w.clock.UTC().Format("2006-01-02T15:04:05.000Z"),
		"userType":  "external", "entrypoint": "cli", "cwd": w.cwd, "sessionId": w.sid,
	}
	if w.parent != "" {
		row["parentUuid"] = w.parent
	}
	if w.version != "" {
		row["version"] = w.version
	}
	for key, value := range fields {
		row[key] = value
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		return "", err
	}
	w.buf.Write(encoded)
	w.buf.WriteByte('\n')
	w.parent = id
	return id, nil
}

func (w *transcriptWriter) write(turn nativeTurn) error {
	if turn.role == "user" {
		fields := map[string]any{"message": map[string]any{"role": "user", "content": turn.content}}
		results := 0
		var source string
		if blocks, ok := turn.content.([]any); ok {
			for _, block := range blocks {
				record := block.(map[string]any)
				if stringValue(record["type"]) != "tool_result" {
					continue
				}
				results++
				if line := w.callLine[stringValue(record["tool_use_id"])]; line != "" {
					source = line
				}
				if results == 1 {
					fields["toolUseResult"] = record["content"]
				}
			}
		}
		if results == 0 {
			fields["promptId"] = newNativeSessionID()
		} else {
			if results > 1 {
				delete(fields, "toolUseResult")
			}
			if source != "" {
				fields["sourceToolAssistantUUID"] = source
			}
		}
		_, err := w.line("user", fields)
		return err
	}
	blocks, _ := turn.content.([]any)
	stop := "end_turn"
	for _, block := range blocks {
		if stringValue(block.(map[string]any)["type"]) == "tool_use" {
			stop = "tool_use"
		}
	}
	var mid [12]byte
	_, _ = rand.Read(mid[:])
	messageID := "msg_" + hex.EncodeToString(mid[:])
	for _, block := range blocks {
		message := map[string]any{
			"model": w.model, "id": messageID, "type": "message", "role": "assistant",
			"content": []any{block}, "stop_reason": stop, "stop_sequence": nil,
			"usage": map[string]any{"input_tokens": 0, "output_tokens": 0},
		}
		line, err := w.line("assistant", map[string]any{"message": message})
		if err != nil {
			return err
		}
		if record := block.(map[string]any); stringValue(record["type"]) == "tool_use" {
			w.callLine[stringValue(record["id"])] = line
		}
	}
	return nil
}

// transcriptChainEnd is the last line of a transcript's conversation (a
// message or attachment): its uuid is the parent of what follows, its cwd
// and version are the ones it was written with.
func transcriptChainEnd(data []byte) (uuid, cwd, version string) {
	end := len(data)
	for end > 0 {
		start := bytes.LastIndexByte(data[:end-1], '\n') + 1
		line := data[start:end]
		end = start
		if !bytes.Contains(line, []byte(`"uuid"`)) {
			continue
		}
		var row struct {
			Type    string `json:"type"`
			UUID    string `json:"uuid"`
			Cwd     string `json:"cwd"`
			Version string `json:"version"`
		}
		if json.Unmarshal(line, &row) != nil || row.UUID == "" {
			continue
		}
		switch row.Type {
		case "user", "assistant", "attachment", "system":
			return row.UUID, row.Cwd, row.Version
		}
	}
	return "", "", ""
}

// claudeProjectDir is the directory of configDir/projects Claude Code keeps
// the sessions of a working directory in, "" when its name would be one
// Claude Code shortens (not written here: the process would not find it).
func claudeProjectDir(configDir, cwd string) string {
	if resolved, err := filepath.EvalSymlinks(cwd); err == nil {
		cwd = resolved
	}
	name := regexp.MustCompile(`[^A-Za-z0-9]`).ReplaceAllString(cwd, "-")
	if name == "" || len(name) > 200 {
		return ""
	}
	return filepath.Join(configDir, "projects", name)
}

// nativeTranscript is a transcript written for a new process to resume.
type nativeTranscript struct {
	sid     string
	written int // messages written from the request
}

// writeNativeTranscript writes prefix (a cut of one of the slot's own
// transcripts, "" for none) and then turns as a new session of the slot.
func writeNativeTranscript(dir string, prefix *transcriptIndex, at int, turns []nativeTurn, cwd, version, model string) (nativeTranscript, error) {
	sid := newNativeSessionID()
	w := &transcriptWriter{sid: sid, cwd: cwd, version: version, model: model, clock: time.Now().Add(-time.Duration(len(turns)*4+4) * time.Millisecond), callLine: map[string]string{}}
	if model == "" {
		w.model = "claude"
	}
	if prefix != nil {
		head := prefix.data[:at]
		w.buf.Write(bytes.ReplaceAll(head, []byte(`"sessionId":"`+prefix.sid+`"`), []byte(`"sessionId":"`+sid+`"`)))
		prefixCalls(head, w.callLine)
		parent, prefixCwd, prefixVersion := transcriptChainEnd(head)
		w.parent = parent
		if prefixCwd != "" {
			w.cwd = prefixCwd
		}
		if prefixVersion != "" {
			w.version = prefixVersion
		}
		dir = filepath.Dir(prefix.path)
	}
	for _, turn := range turns {
		if err := w.write(turn); err != nil {
			return nativeTranscript{}, err
		}
	}
	if dir == "" {
		return nativeTranscript{}, errors.New("no project directory for the working directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nativeTranscript{}, err
	}
	path := filepath.Join(dir, sid+".jsonl")
	if err := os.WriteFile(path, w.buf.Bytes(), 0o600); err != nil {
		_ = os.Remove(path)
		return nativeTranscript{}, err
	}
	return nativeTranscript{sid: sid, written: len(turns)}, nil
}

// prefixCalls notes the line of each tool call a kept transcript holds: a
// result written after it names the line of its call, as Claude Code's do.
func prefixCalls(data []byte, into map[string]string) {
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		if !bytes.Contains(line, []byte(`"tool_use"`)) {
			continue
		}
		var row struct {
			Type    string `json:"type"`
			UUID    string `json:"uuid"`
			Message struct {
				Content []struct {
					Type string `json:"type"`
					ID   string `json:"id"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &row) != nil || row.Type != "assistant" || row.UUID == "" {
			continue
		}
		for _, block := range row.Message.Content {
			if block.Type == "tool_use" && block.ID != "" {
				into[block.ID] = row.UUID
			}
		}
	}
}

// onlyAssistantLines: the lines hold the blocks of an assistant message and
// nothing of another turn (a result Claude Code wrote while the message was
// still streaming), so a cut after them writes nothing twice.
func onlyAssistantLines(data []byte) bool {
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var row struct {
			Type string `json:"type"`
		}
		if json.Unmarshal(line, &row) != nil {
			return false
		}
		if row.Type == "user" {
			return false
		}
	}
	return true
}

// sameIDs: two messages made the same tool calls.
func sameIDs(a, b []string) bool {
	if len(a) != len(b) || len(a) == 0 {
		return false
	}
	seen := make(map[string]bool, len(a))
	for _, id := range a {
		seen[id] = true
	}
	for _, id := range b {
		if !seen[id] {
			return false
		}
	}
	return true
}

// answersEvery: the tool results answer every call of the message, and
// nothing else.
func answersEvery(ids []string, results map[string]mcpbridge.Result) bool {
	if len(ids) == 0 || len(ids) != len(results) {
		return false
	}
	for _, id := range ids {
		if _, ok := results[id]; !ok {
			return false
		}
	}
	return true
}

// answeredIndex is the index of the assistant message the user turn at
// lastUser goes on from, -1 when none (answeredMessage).
func answeredIndex(messages []any, lastUser int) int {
	for index := lastUser - 1; index >= 0; index-- {
		message, _ := messages[index].(map[string]any)
		switch stringValue(message["role"]) {
		case "system", "developer":
			continue
		case "assistant":
			return index
		}
		return -1
	}
	return -1
}

// replyEnd is where the written part of messages[from:end] ends: after its
// last reply. User turns no reply followed (a raw API caller's request that
// failed, sent again with the next) would end the transcript in a prompt
// Claude Code takes for one it was interrupted at; they are told with the
// new turn instead, as the API reads them: one user message. (Claude Code
// merges such turns itself before it sends them.)
func replyEnd(messages []any, from, end int) int {
	for index := end - 1; index >= from; index-- {
		message, _ := messages[index].(map[string]any)
		if stringValue(message["role"]) != "assistant" {
			continue
		}
		if content, err := nativeAssistantContent(message["content"]); err != nil || len(content) > 0 {
			return index + 1
		}
	}
	return from
}

// toolResultsIn: a user turn of messages[from:to] holds tool results.
func toolResultsIn(messages []any, from, to int) bool {
	for index := from; index < to && index < len(messages); index++ {
		message, _ := messages[index].(map[string]any)
		if stringValue(message["role"]) == "user" && hasToolResults(message["content"]) {
			return true
		}
	}
	return false
}

// userTurnsIn counts the user turns of messages[from:to].
func userTurnsIn(messages []any, from, to int) int {
	count := 0
	for index := from; index < to && index < len(messages); index++ {
		message, _ := messages[index].(map[string]any)
		if stringValue(message["role"]) == "user" {
			count++
		}
	}
	return count
}

// userTurnsInput is the user turns of messages[from:lastUser+1] — no reply
// among them — as one user message, each system turn where the caller put
// it, and those after the last turn after it.
func userTurnsInput(payload map[string]any, cli string, from, lastUser int) (any, error) {
	messages, _ := payload["messages"].([]any)
	if from < 0 || from > lastUser || lastUser >= len(messages) {
		return nil, errors.New("no user turns to tell")
	}
	var blocks []any
	notes := func(from, to int) {
		for _, note := range systemNotes(messages, from, to) {
			blocks = append(blocks, map[string]any{"type": "text", "text": note})
		}
	}
	for index := from; index <= lastUser; index++ {
		message, ok := messages[index].(map[string]any)
		if !ok {
			return nil, &capabilityError{message: fmt.Sprintf("messages[%d] is not an object", index)}
		}
		if isSystemTurn(message) {
			notes(index, index+1)
			continue
		}
		content, err := normalizeContent(message["content"], cli)
		if err != nil {
			return nil, err
		}
		switch value := content.(type) {
		case string:
			if strings.TrimSpace(value) != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": value})
			}
		case []any:
			blocks = append(blocks, value...)
		}
	}
	notes(lastUser+1, len(messages))
	if len(blocks) == 0 {
		return nil, errors.New("the user turns hold nothing to tell")
	}
	return blocks, nil
}

// historyBefore: the request has turns of the conversation before index.
func historyBefore(messages []any, index int) bool {
	for i := 0; i < index && i < len(messages); i++ {
		if message, ok := messages[i].(map[string]any); ok && !isSystemTurn(message) {
			return true
		}
	}
	return false
}

// startPlan is how a new process starts on a conversation: the transcript it
// resumes ("" none), whether that is one this worker wrote (dropCopy), and
// what it is told.
type startPlan struct {
	resume string
	copied bool
	// written: the transcript this plan wrote, removed if the start fails
	written string
	input   any
	how     string
}

// nativeStart writes the request's history as a transcript of the slot for a
// new process to resume: after the cut when one of the slot's transcripts
// holds the conversation up to a point, else all of it. A request going on
// from the results of every call its last message made has them written
// too, and the process is told to go on with that turn. Results that don't
// answer every call (a side ask beside a running turn) leave that step to
// be told, as before.
func (s *Server) nativeStart(options sessionOptions, payload map[string]any, messages []any, lastUser int, results map[string]mcpbridge.Result, cut *transcriptCut, live bool, found string) (startPlan, error) {
	cli := cliName("")
	answeredAt := answeredIndex(messages, lastUser)
	var calls []string
	if answeredAt >= 0 {
		message, _ := messages[answeredAt].(map[string]any)
		calls = messageToolIDs(message["content"])
	}
	// a side ask beside the step is answered, not the step gone on with
	continues := len(results) > 0 && answersEvery(calls, results) && !sideAsk(payload)
	// messages[from:end] are written; the request is told from tell on
	end, tell := lastUser, lastUser
	if continues {
		end = lastUser + 1
	} else if len(results) > 0 && len(calls) > 0 {
		end, tell = answeredAt, answeredAt
	}

	var prefix *transcriptIndex
	at, from, kind := 0, 0, ""
	if cut != nil {
		at, from, kind = cut.at, cut.from, "after its reply"
		if cut.before {
			kind = "before the message with its tool calls"
			message, _ := messages[cut.from].(map[string]any)
			if sameIDs(cut.tools, messageToolIDs(message["content"])) && cut.from+1 <= end && onlyAssistantLines(cut.source.data[cut.at:cut.end]) {
				at, from, kind = cut.end, cut.from+1, "after the message with its tool calls"
			}
		}
		if from <= end {
			prefix = cut.source
		} else {
			at, from = 0, 0
		}
	}
	dangling := 0
	if !continues && tell == lastUser {
		// user turns no reply followed end no transcript (replyEnd)
		if trimmed := replyEnd(messages, from, end); trimmed < end && userTurnsIn(messages, trimmed, end) > 0 {
			if toolResultsIn(messages, trimmed, end) {
				return startPlan{}, errors.New("the history ends in tool results no reply followed")
			}
			dangling = userTurnsIn(messages, trimmed, end)
			end, tell = trimmed, trimmed
		}
	}
	told := func() (any, error) {
		if dangling > 0 {
			return userTurnsInput(payload, cli, tell, lastUser)
		}
		return cliInputFrom(payload, cli, tell)
	}
	if prefix != nil && cut.whole && !live && at == cut.at && from == end && !continues {
		// the transcript itself ends where the request goes on
		input, err := told()
		if err != nil {
			return startPlan{}, err
		}
		plan := startPlan{resume: prefix.sid, copied: s.isCopy(prefix.sid), input: input, how: fmt.Sprintf("resumes %s, which ends %s%s", shortID(prefix.sid), kind, found)}
		if dangling > 0 {
			plan.how += fmt.Sprintf("; tells the new turn with the %d user turn(s) before it no reply followed", dangling)
		} else if tell < lastUser {
			plan.how += fmt.Sprintf("; tells the %d message(s) of the step whose calls the results don't all answer", lastUser-tell)
		}
		return plan, nil
	}

	turns, _, err := nativeTurns(messages, from, end)
	if err != nil {
		return startPlan{}, err
	}
	if continues {
		last := len(turns) - 1
		if last < 0 || turns[last].role != "user" || !hasToolResults(turns[last].content) {
			return startPlan{}, errors.New("the tool results are not the last turn written")
		}
		turns[last].content = withNotesAfter(turns[last].content, systemNotes(messages, lastUser+1, len(messages)))
	}
	if prefix == nil && len(turns) == 0 {
		if continues || dangling == 0 {
			return startPlan{}, errors.New("no turn of the conversation to write")
		}
		// no reply yet: the user turns are the first turn
		input, err := told()
		if err != nil {
			return startPlan{}, err
		}
		return startPlan{input: input, how: fmt.Sprintf("tells its first turn with the %d user turn(s) before it no reply followed", dangling)}, nil
	}
	cwd := callerWorkdir(options.callerCwd, filepath.Dir(s.cfg.ClaudeConfigDir))
	dir := ""
	if prefix == nil {
		if dir = claudeProjectDir(s.cfg.ClaudeConfigDir, cwd); dir == "" {
			return startPlan{}, errors.New("Claude Code shortens the project directory name of the working directory")
		}
		if resolved, err := filepath.EvalSymlinks(cwd); err == nil {
			cwd = resolved
		}
	}
	transcript, err := writeNativeTranscript(dir, prefix, at, turns, cwd, cliVersion(s.cfg.ClaudeExecutable), options.model)
	if err != nil {
		return startPlan{}, err
	}
	s.noteCopy(transcript.sid)
	plan := startPlan{resume: transcript.sid, copied: true, written: transcript.sid}
	if prefix != nil {
		plan.how = fmt.Sprintf("resumes %s, a copy of %s cut %s%s", shortID(transcript.sid), shortID(prefix.sid), kind, found)
		if transcript.written > 0 {
			plan.how += fmt.Sprintf(" with the %d message(s) after it written from the request", transcript.written)
		}
	} else {
		plan.how = fmt.Sprintf("resumes %s, the history written from the request (%d message(s))", shortID(transcript.sid), transcript.written)
	}
	if continues {
		plan.how += "; tells it to go on with the turn from its tool results"
		plan.input = continueTurnInput
		return plan, nil
	}
	if dangling > 0 {
		plan.how += fmt.Sprintf("; tells the new turn with the %d user turn(s) before it no reply followed", dangling)
	} else if tell < lastUser {
		plan.how += fmt.Sprintf("; tells the %d message(s) of the step whose calls the results don't all answer", lastUser-tell)
	}
	input, err := told()
	if err != nil {
		removeTranscript(s.cfg.ClaudeConfigDir, transcript.sid)
		var capability *capabilityError
		if errors.As(err, &capability) {
			return startPlan{}, err
		}
		return startPlan{}, &capabilityError{message: err.Error()}
	}
	plan.input = input
	return plan, nil
}

// toldStart is a new process told what its transcript lacks in words: an
// agent's (Codex, Antigravity), whose CLI has no transcript to write, or a
// Claude Code history nativeStart could not write (why). It resumes a cut
// copy of one of the slot's transcripts and is told the messages after the
// cut, else is told the whole history.
func (s *Server) toldStart(agent string, payload map[string]any, lastUser int, answered map[string]any, cut *transcriptCut, live bool, found, why string) (startPlan, error) {
	from := 0
	var plan startPlan
	if cut != nil {
		kind := "after its reply"
		if cut.before {
			kind = "before the message with its tool calls"
		}
		if cut.whole && !live {
			plan.resume, plan.copied = cut.source.sid, s.isCopy(cut.source.sid)
			plan.how = fmt.Sprintf("resumes %s, which ends %s", shortID(cut.source.sid), kind)
		} else if sid, err := copyCut(cut); err == nil {
			plan.resume, plan.copied, plan.written = sid, true, sid
			s.noteCopy(sid)
			plan.how = fmt.Sprintf("resumes %s, a copy of %s cut %s", shortID(sid), shortID(cut.source.sid), kind)
		} else {
			log.Printf("could not copy Claude Code transcript %s: %v", shortID(cut.source.sid), err)
			cut = nil
		}
		if cut != nil {
			from = cut.from
			plan.how += fmt.Sprintf("%s; tells the %d message(s) after it", found, lastUser+1-from)
		}
	}
	messages, _ := payload["messages"].([]any)
	if plan.how == "" && !historyBefore(messages, lastUser) {
		plan.how = "tells its first turn"
	} else if plan.how == "" {
		plan.how = fmt.Sprintf("pastes the whole history (%d message(s))", lastUser+1)
		if agent == "" && answered != nil && why == "" {
			plan.how += "; no transcript of the slot holds where it goes on"
		}
	}
	if why != "" {
		plan.how += "; " + why
	}
	input, err := cliInputFrom(payload, cliName(agent), from)
	if err != nil {
		if plan.written != "" {
			removeTranscript(s.cfg.ClaudeConfigDir, plan.written)
		}
		return startPlan{}, err
	}
	plan.input = input
	return plan, nil
}
