package driver

// Caller tools and several live conversations per slot.
//
// A caller's tools are offered to the genuine Claude Code as an MCP server (the
// kin-worker mcp-helper subcommand, internal/mcpbridge). When the model calls
// one, the helper's tools/call parks on this worker; the turn ends here with the
// tool_use as stop_reason "tool_use", and the caller's next request carries the
// tool_result, which answers the parked call so the same Claude Code turn goes
// on. This is the design of a Claude Subscription bridge
// (MIT-licensed upstream), and of the CRAG print worker's "caller tools as MCP".

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// defaultMaxLiveSessions bounds the Claude Code processes one slot keeps when
// worker.json does not say (live_sessions_max, sized by the control plane to
// the slot's memory). A real client runs its main conversation beside short
// side requests (titles, summaries, sub-agents); with one process they kept
// killing each other.
const defaultMaxLiveSessions = 4

// parkedCall is one tools/call the helper is holding open for the caller.
type parkedCall struct {
	run      string
	id       string
	name     string // the caller's own tool name
	args     json.RawMessage
	answer   chan mcpbridge.Result
	answered bool
	since    time.Time // when it parked
}

// toolBridge is the per-session state of the caller's tools.
type toolBridge struct {
	run       string            // opaque id the helper names its calls with
	dir       string            // 0700 directory holding the helper's spec
	mcpConfig string            // --mcp-config JSON
	signature string            // what the helper lists; a change restarts the session
	names     map[string]string // MCP tool name → caller tool name
	choice    string            // "", "none", "any", "tool:<name>"

	mu      sync.Mutex
	pending map[string]*parkedCall // by tool_use id, in arrival order below
	order   []string
	notify  chan struct{} // one value per newly parked call
	// prefilled holds results the caller returned for calls Claude Code has
	// not made yet: it runs MCP tools one at a time, so of a message's
	// parallel tool_use blocks only the first is parked when the turn goes
	// back to the caller. The next tools/call is answered from here at once.
	prefilled map[string]mcpbridge.Result
}

var bridgeToolNameOK = regexp.MustCompile(`^[A-Za-z0-9_-]{1,56}$`)

// bridgeToolName is the name a caller tool is offered under. MCP names allow
// fewer characters than the API does; anything else is shortened and hashed.
func bridgeToolName(name string) string {
	if bridgeToolNameOK.MatchString(name) {
		return name
	}
	clean := regexp.MustCompile(`[^A-Za-z0-9_-]`).ReplaceAllString(name, "_")
	if len(clean) > 40 {
		clean = clean[:40]
	}
	sum := sha256Hex(name)
	return clean + "_" + sum[:12]
}

// bridgedTools turns the request's tools into MCP tools. Server tools (web
// search and the like, which carry a `type` and no schema) are left out: the
// CLI has its own.
func bridgedTools(payload map[string]any) ([]mcpbridge.Tool, map[string]string, error) {
	raw, _ := payload["tools"].([]any)
	tools := make([]mcpbridge.Tool, 0, len(raw))
	names := make(map[string]string, len(raw))
	for index, item := range raw {
		record, ok := item.(map[string]any)
		if !ok {
			return nil, nil, &requestError{message: fmt.Sprintf("tools[%d] is not an object", index)}
		}
		name := strings.TrimSpace(stringValue(record["name"]))
		if name == "" {
			return nil, nil, &requestError{message: fmt.Sprintf("tools[%d] has no name", index)}
		}
		kind := stringValue(record["type"])
		if kind != "" && kind != "custom" {
			continue
		}
		schema, _ := json.Marshal(record["input_schema"])
		if record["input_schema"] == nil {
			schema = []byte(`{"type":"object","properties":{}}`)
		}
		bridged := bridgeToolName(name)
		if prior, taken := names[bridged]; taken && prior != name {
			return nil, nil, &requestError{message: fmt.Sprintf("tools %q and %q collide", prior, name)}
		}
		names[bridged] = name
		tools = append(tools, mcpbridge.Tool{Name: bridged, Description: stringValue(record["description"]), InputSchema: schema})
	}
	return tools, names, nil
}

func toolChoice(payload map[string]any) string {
	choice, ok := payload["tool_choice"].(map[string]any)
	if !ok {
		return ""
	}
	switch stringValue(choice["type"]) {
	case "none":
		return "none"
	case "any":
		return "any"
	case "tool":
		return "tool:" + stringValue(choice["name"])
	}
	return ""
}

// newToolBridge writes the helper's spec for one session. Nil when the caller
// offered no tools.
func newToolBridge(socket, token string, tools []mcpbridge.Tool, names map[string]string, choice string, executable string) (*toolBridge, error) {
	if len(tools) == 0 || choice == "none" {
		return nil, nil
	}
	sort.Slice(tools, func(i, j int) bool { return tools[i].Name < tools[j].Name })
	signatureBytes, _ := json.Marshal(tools)
	run := randomHex(16)
	dir, err := os.MkdirTemp("", "kin-mcp-")
	if err != nil {
		return nil, fmt.Errorf("create MCP bridge directory: %w", err)
	}
	spec, _ := json.Marshal(mcpbridge.Spec{Socket: socket, Token: token, Run: run, Tools: tools, Listed: filepath.Join(dir, "listed")})
	specPath := filepath.Join(dir, "spec.json")
	if err := os.WriteFile(specPath, spec, 0o600); err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("write MCP bridge spec: %w", err)
	}
	config, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{
		mcpbridge.ServerName: map[string]any{"command": executable, "args": []string{"mcp-helper", specPath}},
	}})
	return &toolBridge{
		run: run, dir: dir, mcpConfig: string(config), signature: sha256Hex(string(signatureBytes)) + "|" + choice,
		names: names, choice: choice, pending: map[string]*parkedCall{}, notify: make(chan struct{}, 64),
		prefilled: map[string]mcpbridge.Result{},
	}, nil
}

func (b *toolBridge) close() {
	if b == nil {
		return
	}
	b.mu.Lock()
	for _, call := range b.pending {
		if !call.answered {
			call.answered = true
			call.answer <- mcpbridge.Result{Content: []map[string]any{{"type": "text", "text": "The conversation ended before the tool returned."}}, IsError: true}
		}
	}
	b.pending = map[string]*parkedCall{}
	b.order = nil
	b.prefilled = map[string]mcpbridge.Result{}
	b.mu.Unlock()
	_ = os.RemoveAll(b.dir)
}

// park registers a tools/call and wakes the turn waiting on the session. A
// call whose result the caller already returned is answered at once.
func (b *toolBridge) park(call *parkedCall) {
	b.mu.Lock()
	if result, ok := b.prefilled[call.id]; ok {
		delete(b.prefilled, call.id)
		call.answered = true
		b.mu.Unlock()
		call.answer <- result
		return
	}
	call.since = time.Now()
	b.pending[call.id] = call
	b.order = append(b.order, call.id)
	b.mu.Unlock()
	select {
	case b.notify <- struct{}{}:
	default:
	}
}

// waiting is the parked calls not yet answered, oldest first.
func (b *toolBridge) waiting() []*parkedCall {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]*parkedCall, 0, len(b.order))
	for _, id := range b.order {
		if call := b.pending[id]; call != nil && !call.answered {
			out = append(out, call)
		}
	}
	return out
}

// deliver hands the caller's tool_results to the calls they answer: a parked
// call at once, a call not made yet when Claude Code makes it. A parked call
// the caller returned nothing for gets an error result, so the turn goes on.
func (b *toolBridge) deliver(results map[string]mcpbridge.Result) {
	waiting := b.waiting()
	for _, call := range waiting {
		result, ok := results[call.id]
		if !ok {
			result = mcpbridge.Result{Content: []map[string]any{{"type": "text", "text": "The client returned no result for this tool call."}}, IsError: true}
		}
		b.answer(call.id, result)
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, result := range results {
		answered := false
		for _, call := range waiting {
			if call.id == id {
				answered = true
				break
			}
		}
		if !answered {
			b.prefilled[id] = result
		}
	}
}

// answer hands a caller's tool_result to its parked call.
func (b *toolBridge) answer(id string, result mcpbridge.Result) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	call := b.pending[id]
	if call == nil || call.answered {
		return false
	}
	call.answered = true
	delete(b.pending, id)
	for index, queued := range b.order {
		if queued == id {
			b.order = append(b.order[:index], b.order[index+1:]...)
			break
		}
	}
	call.answer <- result
	return true
}

// mcpCall is the route the helper's tools/call posts to. It blocks until the
// caller answers, the session ends, or the wait runs out.
func (s *Server) mcpCall(w http.ResponseWriter, r *http.Request) {
	var call mcpbridge.Call
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<20)).Decode(&call); err != nil || call.Run == "" || call.ToolUseID == "" {
		writeJSONError(w, http.StatusBadRequest, "invalid_request", "invalid MCP tool call")
		return
	}
	session := s.sessionByRun(call.Run)
	if session == nil || session.tools == nil {
		writeJSONError(w, http.StatusNotFound, "not_found", "no conversation holds this tool call")
		return
	}
	bridge := session.tools
	name := bridge.names[call.Name]
	if name == "" {
		name = call.Name
	}
	parked := &parkedCall{run: call.Run, id: call.ToolUseID, name: name, args: call.Arguments, answer: make(chan mcpbridge.Result, 1)}
	bridge.park(parked)
	timer := time.NewTimer(mcpbridge.WaitTimeout)
	defer timer.Stop()
	select {
	case result := <-parked.answer:
		writeJSON(w, http.StatusOK, result)
	case <-session.done:
		writeJSON(w, http.StatusOK, mcpbridge.Result{Content: []map[string]any{{"type": "text", "text": "The conversation ended before the tool returned."}}, IsError: true})
	case <-timer.C:
		bridge.answer(parked.id, mcpbridge.Result{})
		writeJSON(w, http.StatusOK, mcpbridge.Result{Content: []map[string]any{{"type": "text", "text": "The client did not return this tool's result in time."}}, IsError: true})
	case <-r.Context().Done():
	}
}

func (s *Server) sessionByRun(run string) *cliSession {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, session := range s.sessions {
		if session.tools != nil && session.tools.run == run {
			return session
		}
	}
	return nil
}

// toolResults pulls the tool_result blocks out of the caller's last user turn.
// rest is whatever else that turn says (text, images), which goes to Claude
// Code as a queued user message once the results are in.
func toolResults(payload map[string]any) (map[string]mcpbridge.Result, []any) {
	messages, _ := payload["messages"].([]any)
	// Claude Code and Claude Desktop end a request with a {role:"system"}
	// message holding the turn's output_config: the caller's turn is before it.
	end := len(messages)
	for end > 0 {
		message, _ := messages[end-1].(map[string]any)
		if stringValue(message["role"]) != "system" {
			break
		}
		end--
	}
	if end == 0 {
		return nil, nil
	}
	last, _ := messages[end-1].(map[string]any)
	if stringValue(last["role"]) != "user" {
		return nil, nil
	}
	blocks, _ := last["content"].([]any)
	results := map[string]mcpbridge.Result{}
	rest := make([]any, 0)
	for _, block := range blocks {
		record, _ := block.(map[string]any)
		if stringValue(record["type"]) != "tool_result" {
			if record != nil {
				rest = append(rest, record)
			}
			continue
		}
		id := stringValue(record["tool_use_id"])
		if id == "" {
			continue
		}
		results[id] = mcpbridge.Result{Content: mcpContent(record["content"]), IsError: boolValue(record["is_error"])}
	}
	return results, rest
}

// mcpContent converts tool_result content to MCP content blocks.
func mcpContent(content any) []map[string]any {
	if text, ok := content.(string); ok {
		return []map[string]any{{"type": "text", "text": text}}
	}
	blocks, _ := content.([]any)
	out := make([]map[string]any, 0, len(blocks))
	for _, block := range blocks {
		record, _ := block.(map[string]any)
		switch stringValue(record["type"]) {
		case "text":
			out = append(out, map[string]any{"type": "text", "text": stringValue(record["text"])})
		case "image":
			source, _ := record["source"].(map[string]any)
			if stringValue(source["type"]) == "base64" {
				out = append(out, map[string]any{"type": "image", "data": stringValue(source["data"]), "mimeType": stringValue(source["media_type"])})
			} else if url := stringValue(source["url"]); url != "" {
				out = append(out, map[string]any{"type": "text", "text": "[image: " + url + "]"})
			}
		default:
			encoded, _ := json.Marshal(record)
			out = append(out, map[string]any{"type": "text", "text": string(encoded)})
		}
	}
	if len(out) == 0 {
		out = append(out, map[string]any{"type": "text", "text": ""})
	}
	return out
}

// requestError is a malformed request: the caller's fault, never the account's.
type requestError struct{ message string }

func (e *requestError) Error() string { return e.message }

func randomHex(size int) string {
	raw := make([]byte, size)
	_, _ = rand.Read(raw)
	return hex.EncodeToString(raw)
}

var errBridgeLost = errors.New("the conversation's tool call is no longer waiting; start the turn again")
