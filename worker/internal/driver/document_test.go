package driver

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeDocumentCLI records its argv and the messages it is sent, and answers
// every one of them.
const fakeDocumentCLI = `#!/bin/sh
: > "$CLAUDE_CONFIG_DIR/test-args"
for arg in "$@"; do
  printf '%s\n' "$arg" >> "$CLAUDE_CONFIG_DIR/test-args"
done
: > "$CLAUDE_CONFIG_DIR/test-input"
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$CLAUDE_CONFIG_DIR/test-input"
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"msg-1","type":"message","role":"assistant","model":"claude-test","content":[],"usage":{"input_tokens":1,"output_tokens":0}}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}}'
  printf '%s\n' '{"type":"stream_event","event":{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}}'
  printf '%s\n' '{"type":"result","is_error":false,"result":"ok","model":"claude-test"}'
done
`

// A document is the one thing Claude Code's interactive mode cannot be handed
// by a paste: the turn carrying one runs as claude -p, which is sent the block
// itself (a PDF the caller's Read tool read arrives as a base64 document).
func TestADocumentTurnRunsAsPrintOnAnInteractiveSlot(t *testing.T) {
	server, configDir := promptTestServer(t, fakeDocumentCLI)
	recorder := callMessages(t, server, map[string]any{
		"cli_mode": "interactive",
		"body": map[string]any{
			"model": "claude-test",
			"messages": []any{map[string]any{"role": "user", "content": []any{
				map[string]any{"type": "text", "text": "what is in this document?"},
				map[string]any{"type": "document", "title": "report.pdf", "source": map[string]any{
					"type": "base64", "media_type": "application/pdf", "data": "JVBERi0xLjQK",
				}},
			}}},
		},
		"request_id": "r-doc", "session_id": "doc", "stream": false,
	})
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	args, err := os.ReadFile(filepath.Join(configDir, "test-args"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(args), "--print") {
		t.Fatalf("a turn carrying a document must run as claude -p, argv %q", args)
	}
	input, err := os.ReadFile(filepath.Join(configDir, "test-input"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(input), `"type":"document"`) || !strings.Contains(string(input), "application/pdf") {
		t.Fatalf("the CLI must be sent the document block itself: %q", input)
	}
}

// A document earlier in the conversation does not move a turn without one off
// the interactive mode: the transcript carries it, and the paste has nothing to
// do with it.
func TestTurnCarriesDocument(t *testing.T) {
	document := map[string]any{"type": "document", "source": map[string]any{"type": "base64"}}
	turn := func(content any) map[string]any {
		return map[string]any{"role": "user", "content": content}
	}
	cases := []struct {
		name     string
		messages []any
		want     bool
	}{
		{"the turn's own document", []any{turn([]any{document})}, true},
		{"after the caller's environment turn", []any{
			turn([]any{document}),
			map[string]any{"role": "system", "content": "# Environment\n - Primary working directory: /tmp"},
		}, true},
		{"in the history only", []any{
			turn([]any{document}),
			map[string]any{"role": "assistant", "content": "read"},
			turn("and now?"),
		}, false},
		{"words", []any{turn("hello")}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := turnCarriesDocument(map[string]any{"messages": c.messages}); got != c.want {
				t.Fatalf("turnCarriesDocument = %v, want %v", got, c.want)
			}
		})
	}
}

// normalizeContent takes a document's source as it takes an image's, and keeps
// the title and context the caller gave it.
func TestNormalizeContentTakesADocument(t *testing.T) {
	source := map[string]any{"type": "text", "media_type": "text/plain", "data": "the file's words"}
	normalized, err := normalizeContent([]any{
		map[string]any{"type": "document", "source": source, "title": "notes.txt", "context": "the caller's notes"},
	}, "Claude Code")
	if err != nil {
		t.Fatal(err)
	}
	blocks, ok := normalized.([]any)
	if !ok || len(blocks) != 1 {
		t.Fatalf("normalized = %#v", normalized)
	}
	document, _ := blocks[0].(map[string]any)
	if document["type"] != "document" || document["title"] != "notes.txt" || document["context"] != "the caller's notes" {
		t.Fatalf("the block must keep its title and context: %#v", document)
	}
	if _, ok := document["source"].(map[string]any); !ok {
		t.Fatalf("the block must keep its source: %#v", document)
	}

	if _, err := normalizeContent([]any{map[string]any{"type": "document"}}, "Claude Code"); err == nil {
		t.Fatal("a document without a source is not one the CLI can take")
	}
}
