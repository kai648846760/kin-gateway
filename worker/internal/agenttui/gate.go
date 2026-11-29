package agenttui

import (
	"encoding/json"
	"io"
	"os"
)

// Gate is agy's PreToolUse hook (`kin-worker agy-tool-gate`): agy runs it
// before every tool call with the call as JSON on stdin, and fails the call
// without running it on a "deny". Every call is denied: a session's own tools
// are off.
func Gate(stdin io.Reader, stdout io.Writer) error {
	name := ""
	var in struct {
		ToolCall struct {
			Name string `json:"name"`
		} `json:"toolCall"`
	}
	if b, err := io.ReadAll(io.LimitReader(stdin, 1<<20)); err == nil && json.Unmarshal(b, &in) == nil {
		name = in.ToolCall.Name
	}
	if name == "" {
		name = "This tool"
	}
	return json.NewEncoder(stdout).Encode(map[string]string{
		"decision": "deny",
		"reason":   name + " is turned off in this session. Answer in text.",
	})
}

// RunGate is the subcommand.
func RunGate() error { return Gate(os.Stdin, os.Stdout) }
