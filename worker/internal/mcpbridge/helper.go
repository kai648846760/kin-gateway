// Package mcpbridge is the stdio MCP server the native Claude Code CLI starts for
// a caller's own tools. It lists the tools the API caller offered and, when the
// model calls one, blocks on the slot worker's Unix socket until the caller's
// next request supplies the tool_result. Execution happens in the caller, never
// in the slot.
//
// The design follows an MIT-licensed Claude Subscription bridge: caller tools as an MCP server whose tools/call
// parks the genuine Claude Code turn until the client answers.
package mcpbridge

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ServerName is the MCP server name; Claude Code exposes its tools to the model
// as mcp__<ServerName>__<tool>.
const ServerName = "kin"

// ToolPrefix is the name prefix Claude Code gives the bridged tools.
const ToolPrefix = "mcp__" + ServerName + "__"

// CallbackPath is the worker route a parked tools/call posts to.
const CallbackPath = "/internal/v1/mcp/call"

// Tool is one caller tool as MCP lists it.
type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"inputSchema"`
}

// Spec is the per-run file the helper is pointed at. It lives in the run's own
// 0700 directory so the callback token never appears on a command line.
type Spec struct {
	Socket string `json:"socket"`
	Token  string `json:"token"`
	Run    string `json:"run"`
	Tools  []Tool `json:"tools"`
	// Listed is a file the helper creates once Claude Code has listed the
	// tools. Claude Code's interactive mode (internal/claudetui) waits for it
	// before the first message, which would otherwise go without the tools.
	Listed string `json:"listed,omitempty"`
}

// Call is what the helper sends the worker for one tools/call.
type Call struct {
	Run       string          `json:"run"`
	ToolUseID string          `json:"tool_use_id"`
	Name      string          `json:"name"`
	Arguments json.RawMessage `json:"arguments"`
}

// Result is the worker's answer: MCP content blocks and whether the tool failed.
type Result struct {
	Content []map[string]any `json:"content"`
	IsError bool             `json:"is_error,omitempty"`
}

type rpcRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

// Run serves MCP over stdin/stdout for the spec file at specPath.
func Run(specPath string, stdin io.Reader, stdout io.Writer) error {
	var spec Spec
	if specPath == FromEnv {
		// agy starts its MCP servers from one config for every session in the
		// slot: the session's spec is named in the agent's environment.
		specPath = specFromEnvironment()
		if specPath == "" {
			// a session without caller tools: an empty server
			return serve(spec, nil, stdin, stdout)
		}
	}
	raw, err := os.ReadFile(specPath)
	if err != nil {
		return fmt.Errorf("read MCP spec: %w", err)
	}
	if err := json.Unmarshal(raw, &spec); err != nil {
		return fmt.Errorf("parse MCP spec: %w", err)
	}
	if spec.Socket == "" || spec.Token == "" || spec.Run == "" {
		return errors.New("MCP spec is incomplete")
	}
	if spec.Tools == nil {
		spec.Tools = []Tool{}
	}
	// A parked call waits as long as the caller takes to run its tool, so the
	// socket client has no overall timeout; the worker ends the wait instead.
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var dialer net.Dialer
			return dialer.DialContext(ctx, "unix", spec.Socket)
		},
		DisableKeepAlives: true,
	}}
	return serve(spec, client, stdin, stdout)
}

func serve(spec Spec, client *http.Client, stdin io.Reader, stdout io.Writer) error {
	if spec.Tools == nil {
		spec.Tools = []Tool{}
	}
	ids := &callIDs{seen: map[string]int{}}
	in := bufio.NewScanner(stdin)
	in.Buffer(make([]byte, 64<<10), 32<<20)
	enc := json.NewEncoder(stdout)
	var outMu sync.Mutex
	respond := func(value any) {
		outMu.Lock()
		_ = enc.Encode(value)
		outMu.Unlock()
	}
	var calls sync.WaitGroup
	for in.Scan() {
		var req rpcRequest
		if json.Unmarshal(in.Bytes(), &req) != nil || len(req.ID) == 0 {
			// notifications carry no id and get no answer
			continue
		}
		answer := func(result any, rpcErr any) {
			response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
			if rpcErr != nil {
				response["error"] = rpcErr
			} else {
				response["result"] = result
			}
			respond(response)
		}
		switch req.Method {
		case "initialize":
			answer(map[string]any{
				"protocolVersion": "2025-06-18",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": ServerName, "version": "1"},
			}, nil)
		case "tools/list":
			answer(map[string]any{"tools": spec.Tools}, nil)
			if spec.Listed != "" {
				_ = os.WriteFile(spec.Listed, nil, 0o600)
			}
		case "ping":
			answer(map[string]any{}, nil)
		case "tools/call":
			// Claude Code may run several tools of one turn in parallel; each call
			// parks on its own request.
			calls.Add(1)
			go func(req rpcRequest) {
				defer calls.Done()
				if client == nil {
					respond(map[string]any{"jsonrpc": "2.0", "id": req.ID, "error": map[string]any{"code": -32601, "message": "this session has no caller tools"}})
					return
				}
				result, rpcErr := forward(client, spec, ids, req.Params)
				response := map[string]any{"jsonrpc": "2.0", "id": req.ID}
				if rpcErr != nil {
					response["error"] = rpcErr
				} else {
					response["result"] = result
				}
				respond(response)
			}(req)
		default:
			answer(nil, map[string]any{"code": -32601, "message": "method not found"})
		}
	}
	calls.Wait()
	return in.Err()
}

func forward(client *http.Client, spec Spec, ids *callIDs, params json.RawMessage) (any, any) {
	var p struct {
		Name      string          `json:"name"`
		Arguments json.RawMessage `json:"arguments"`
		Meta      map[string]any  `json:"_meta"`
	}
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, map[string]any{"code": -32602, "message": err.Error()}
	}
	// Claude Code names the tool_use it is answering; that id is what the
	// caller sees and returns with its tool_result.
	id, _ := p.Meta["claudecode/toolUseId"].(string)
	if len(p.Arguments) == 0 {
		p.Arguments = json.RawMessage(`{}`)
	}
	if id == "" {
		// agy names no tool_use: the id is derived from the call itself, the
		// same way its print adapter derives it from agy's event (CallID).
		id = ids.next(spec.Run, strings.TrimPrefix(p.Name, ToolPrefix), p.Arguments)
	}
	body, _ := json.Marshal(Call{Run: spec.Run, ToolUseID: id, Name: strings.TrimPrefix(p.Name, ToolPrefix), Arguments: p.Arguments})
	req, _ := http.NewRequest(http.MethodPost, "http://worker"+CallbackPath, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Kin-Internal-Token", spec.Token)
	res, err := client.Do(req)
	if err != nil {
		return nil, map[string]any{"code": -32000, "message": "slot worker unreachable: " + err.Error()}
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(res.Body, 64<<20))
	if res.StatusCode != http.StatusOK {
		return nil, map[string]any{"code": -32000, "message": strings.TrimSpace(string(data))}
	}
	var result Result
	if err := json.Unmarshal(data, &result); err != nil {
		return nil, map[string]any{"code": -32000, "message": err.Error()}
	}
	if result.Content == nil {
		result.Content = []map[string]any{}
	}
	return map[string]any{"content": result.Content, "isError": result.IsError}, nil
}

// WaitTimeout bounds how long a parked call waits for the caller before the
// worker gives the model an error result instead.
const WaitTimeout = 30 * time.Minute

// FromEnv in place of a spec path: the spec is the one KIN_MCP_SPEC names.
const FromEnv = "--from-env"

// SpecEnv is the environment variable naming a session's spec file.
const SpecEnv = "KIN_MCP_SPEC"

// specFromEnvironment is KIN_MCP_SPEC from this process's environment, else
// from its parent's (an MCP client may start servers with an environment of
// its own).
func specFromEnvironment() string {
	if v := strings.TrimSpace(os.Getenv(SpecEnv)); v != "" {
		return v
	}
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", os.Getppid()))
	if err != nil {
		return ""
	}
	for _, kv := range bytes.Split(raw, []byte{0}) {
		if v, ok := strings.CutPrefix(string(kv), SpecEnv+"="); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// CallID is the tool_use id of the n-th (from 0) call of tool name with these
// arguments in run: both the helper and an agent's adapter can work it out
// from the call alone, when the agent passes no id of its own.
func CallID(run, name string, arguments json.RawMessage, n int) string {
	sum := sha256.Sum256([]byte(run + "\x00" + name + "\x00" + canonicalJSON(arguments) + "\x00" + strconv.Itoa(n)))
	return "toolu_kin" + hex.EncodeToString(sum[:])[:24]
}

// canonicalJSON re-encodes a JSON value with sorted keys.
func canonicalJSON(raw json.RawMessage) string {
	var v any
	if len(raw) == 0 || json.Unmarshal(raw, &v) != nil {
		return strings.TrimSpace(string(raw))
	}
	if m, ok := v.(map[string]any); ok && len(m) == 0 {
		return "{}"
	}
	b, _ := json.Marshal(v)
	return string(b)
}

// CallIDs counts calls per (name, arguments) so repeats get their own ids.
type CallIDs = callIDs

type callIDs struct {
	mu   sync.Mutex
	seen map[string]int
}

// NewCallIDs is an empty counter.
func NewCallIDs() *CallIDs { return &callIDs{seen: map[string]int{}} }

// Next is the id of the next call of name with these arguments.
func (c *callIDs) Next(run, name string, arguments json.RawMessage) string {
	return c.next(run, name, arguments)
}

func (c *callIDs) next(run, name string, arguments json.RawMessage) string {
	key := name + "\x00" + canonicalJSON(arguments)
	c.mu.Lock()
	n := c.seen[key]
	c.seen[key] = n + 1
	c.mu.Unlock()
	return CallID(run, name, arguments, n)
}
