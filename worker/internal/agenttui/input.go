package agenttui

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// attachment is an image or document the caller sent, saved in the session's
// folder for the agent to see.
type attachment struct {
	path  string
	media string
}

func (a attachment) image() bool { return strings.HasPrefix(a.media, "image/") }

// filesDir is the session's folder for the caller's attachments (the agy gate
// lets reads under it through).
func filesDir(spec Spec) string { return filepath.Join(spec.Workdir, ".kin-files") }

// viewFileRef is how an agent that opens files itself (agy's view_file) is
// told about an attachment.
func viewFileRef(a attachment) string {
	return fmt.Sprintf("[The user attached a file: %s — open it with view_file to see it.]", a.path)
}

// turnInput renders a user message for an agent: its text; images and
// documents saved under dir (returned as attachments, with ref(a) written in
// their place); and the tool calls and results of a replayed history as text.
func turnInput(raw json.RawMessage, dir string, n *int, ref func(attachment) string) (string, []attachment, error) {
	var str string
	if json.Unmarshal(raw, &str) == nil {
		return str, nil, nil
	}
	var blocks []map[string]any
	if err := json.Unmarshal(raw, &blocks); err != nil {
		return "", nil, errors.New("the message content is neither text nor blocks")
	}
	var parts []string
	var files []attachment
	for _, b := range blocks {
		switch kind, _ := b["type"].(string); kind {
		case "text":
			if t, _ := b["text"].(string); t != "" {
				parts = append(parts, t)
			}
		case "image", "document":
			a, err := saveAttachment(b, dir, n)
			if err != nil {
				return "", nil, err
			}
			files = append(files, a)
			if r := ref(a); r != "" {
				parts = append(parts, r)
			}
		case "tool_use":
			input, _ := json.Marshal(b["input"])
			name, _ := b["name"].(string)
			parts = append(parts, fmt.Sprintf("[Earlier tool call %v: %s %s]", b["id"], strings.TrimPrefix(name, mcpbridge.ToolPrefix), input))
		case "tool_result":
			parts = append(parts, fmt.Sprintf("[Result of tool call %v]: %s", b["tool_use_id"], resultText(b["content"])))
		case "thinking", "redacted_thinking":
		default:
			return "", nil, fmt.Errorf("this slot's agent does not take %q content", kind)
		}
	}
	return strings.Join(parts, "\n\n"), files, nil
}

func resultText(content any) string {
	switch c := content.(type) {
	case string:
		return c
	case []any:
		var out []string
		for _, item := range c {
			if m, ok := item.(map[string]any); ok {
				if t, _ := m["text"].(string); t != "" {
					out = append(out, t)
				} else if m["type"] != nil {
					out = append(out, fmt.Sprintf("[%v]", m["type"]))
				}
			}
		}
		return strings.Join(out, "\n")
	}
	b, _ := json.Marshal(content)
	return string(b)
}

var mediaExt = map[string]string{
	"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp",
	"application/pdf": ".pdf", "text/plain": ".txt",
}

// saveAttachment writes a base64 image / document block under dir.
func saveAttachment(b map[string]any, dir string, n *int) (attachment, error) {
	src, _ := b["source"].(map[string]any)
	if src == nil || src["type"] != "base64" {
		return attachment{}, errors.New("only inline (base64) images and documents reach this slot's agent")
	}
	data, _ := src["data"].(string)
	raw, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		return attachment{}, fmt.Errorf("attachment is not valid base64: %w", err)
	}
	media := strings.ToLower(strings.TrimSpace(fmt.Sprint(src["media_type"])))
	ext := mediaExt[media]
	if ext == "" {
		ext = ".bin"
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return attachment{}, err
	}
	*n++
	path := filepath.Join(dir, fmt.Sprintf("attachment-%d%s", *n, ext))
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		return attachment{}, err
	}
	return attachment{path: path, media: media}, nil
}

// agentInstructions are the instructions every session gets ahead of the
// caller's: it is an API turn, not a coding session in the slot; the agent's
// own tools are off and the caller's (when any) are on the kin MCP server.
func agentInstructions(agent, system string, tools bool) string {
	base := "You are answering through an API. Answer the user's message directly. " +
		"Your own tools are turned off in this session: do not run commands, edit files, browse or search the web."
	if agent == AgentAgy {
		// agy's view_file is not one of the tools this session turns off: its
		// gate lets it read the files the caller attached (images, documents),
		// which is how a message's attachment reaches the model at all.
		base += " The one exception is view_file: a file the user attached is readable with it, so open the attachment when the message names one."
	}
	if tools {
		switch agent {
		case AgentAgy:
			base += " The caller's tools are on the MCP server \"" + mcpbridge.ServerName + "\": use them through call_mcp_tool " +
				"(ServerName \"" + mcpbridge.ServerName + "\") when the request needs them; read a tool's schema file first when you need its parameters."
		default:
			base += " The caller's tools are available to you as the tools of the MCP server \"" + mcpbridge.ServerName + "\": call them when the request needs them."
		}
		base += " A tool runs on the caller's side and its result comes back to you."
	} else if agent == AgentAgy {
		base += " There are no caller tools in this session: open an attachment with view_file, then answer in text."
	} else {
		base += " There are no tools in this session: answer in text."
	}
	if strings.TrimSpace(system) == "" {
		return base
	}
	return base + "\n\n" + system
}
