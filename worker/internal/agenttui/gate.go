package agenttui

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// Gate is agy's PreToolUse hook (`kin-worker agy-tool-gate [--allow-mcp
// SERVER] [--allow-read DIR]…`): agy runs it before every tool call with the
// call as JSON on stdin, and fails the call without running it on a "deny".
// A session's own tools are off: every call is denied except calls of the
// caller's tools (agy's call_mcp_tool on the kin MCP server) and reads under
// the allowed folders (agy keeps an MCP tool's schema in a file the model
// reads first; images the caller sent are saved for view_file).
func Gate(args []string, stdin io.Reader, stdout io.Writer) error {
	var mcpServers, readDirs []string
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--allow-mcp":
			mcpServers = append(mcpServers, args[i+1])
			i++
		case "--allow-read":
			readDirs = append(readDirs, filepath.Clean(args[i+1]))
			i++
		}
	}
	var in struct {
		ToolCall struct {
			Name       string         `json:"name"`
			Parameters map[string]any `json:"parameters"`
			Args       map[string]any `json:"args"`
			Arguments  map[string]any `json:"arguments"`
			Input      map[string]any `json:"input"`
		} `json:"toolCall"`
	}
	if b, err := io.ReadAll(io.LimitReader(stdin, 1<<20)); err == nil {
		_ = json.Unmarshal(b, &in)
	}
	name := in.ToolCall.Name
	params := in.ToolCall.Parameters
	for _, alt := range []map[string]any{in.ToolCall.Args, in.ToolCall.Arguments, in.ToolCall.Input} {
		if params == nil {
			params = alt
		}
	}
	if allowed(name, params, mcpServers, readDirs) {
		return json.NewEncoder(stdout).Encode(map[string]string{"decision": "allow"})
	}
	if name == "" {
		name = "This tool"
	}
	reason := name + " is turned off in this session. Answer in text."
	if len(mcpServers) > 0 {
		reason = name + " is turned off in this session: use only the caller's tools on the MCP server \"" + mcpServers[0] + "\" (call_mcp_tool), or answer in text."
	}
	return json.NewEncoder(stdout).Encode(map[string]string{"decision": "deny", "reason": reason})
}

func allowed(name string, params map[string]any, mcpServers, readDirs []string) bool {
	str := func(keys ...string) string {
		for _, k := range keys {
			for pk, v := range params {
				if strings.EqualFold(pk, k) {
					if s, ok := v.(string); ok {
						return s
					}
				}
			}
		}
		return ""
	}
	switch name {
	case "call_mcp_tool":
		server := str("ServerName", "server_name", "server")
		for _, s := range mcpServers {
			if server == s {
				return true
			}
		}
	case "read_file", "view_file":
		p := str("Path", "AbsolutePath", "file_path", "path")
		if p == "" || !filepath.IsAbs(p) {
			return false
		}
		p = filepath.Clean(p)
		for _, d := range readDirs {
			if p == d || strings.HasPrefix(p, d+string(filepath.Separator)) {
				return true
			}
		}
	}
	return false
}

// RunGate is the subcommand.
func RunGate(args []string) error { return Gate(args, os.Stdin, os.Stdout) }
