//go:build darwin || linux

package agenttui

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// These drive the real CLIs (KIN_TEST_CODEX_BIN, KIN_TEST_AGY_BIN) against a
// fake API on loopback, in a sandbox home: every other host goes to a proxy
// that isn't there, so no account is used and nothing leaves the machine.

var deadProxy = []string{
	"HTTPS_PROXY=http://127.0.0.1:9", "HTTP_PROXY=http://127.0.0.1:9", "https_proxy=http://127.0.0.1:9", "http_proxy=http://127.0.0.1:9",
	"NO_PROXY=127.0.0.1,localhost", "no_proxy=127.0.0.1,localhost",
}

type heard struct {
	mu   sync.Mutex
	said [][]string // each request's user texts, in order
}

func (h *heard) add(texts []string) {
	h.mu.Lock()
	h.said = append(h.said, texts)
	h.mu.Unlock()
}

func (h *heard) any(f func([]string) bool) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, s := range h.said {
		if f(s) {
			return true
		}
	}
	return false
}

// session runs spec with two pipes and returns a function sending a message
// and reading its turn's records up to the result. Output is read as it
// comes (a session that fails at start writes its result before any input).
func session(t *testing.T, spec Spec) func(text string) []map[string]any {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	done := make(chan error, 1)
	go func() { done <- run(spec, inR, outW, false); outW.Close() }()
	records := make(chan map[string]any, 256)
	go func() {
		lines := bufio.NewScanner(outR)
		lines.Buffer(make([]byte, 1<<20), 16<<20)
		for lines.Scan() {
			var v map[string]any
			if json.Unmarshal(lines.Bytes(), &v) == nil {
				records <- v
			}
		}
		close(records)
	}()
	t.Cleanup(func() {
		inW.Close()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("the session did not end with its input")
		}
	})
	return func(text string) []map[string]any {
		t.Helper()
		b, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": text}})
		go func() { _, _ = inW.Write(append(b, '\n')) }()
		var got []map[string]any
		deadline := time.After(120 * time.Second)
		for {
			select {
			case v, ok := <-records:
				if !ok {
					t.Fatalf("the session ended without a result (got %v)", got)
				}
				got = append(got, v)
				if v["type"] == "result" {
					return got
				}
			case <-deadline:
				t.Fatalf("no result in 120s (got %v)", got)
			}
		}
	}
}

func resultOf(t *testing.T, records []map[string]any) map[string]any {
	t.Helper()
	r := records[len(records)-1]
	if r["is_error"] == true {
		t.Fatalf("the turn failed: %v", r["result"])
	}
	return r
}

// codexTestModel: gpt-5.5 makes codex-cli 0.172 offer a newer model first
// (its "Meet …" dialog), which the driver must answer.
func codexTestModel() string {
	if m := os.Getenv("KIN_TEST_CODEX_MODEL"); m != "" {
		return m
	}
	return "gpt-test"
}

func TestDrivesCodex(t *testing.T) {
	bin := os.Getenv("KIN_TEST_CODEX_BIN")
	if bin == "" {
		t.Skip("KIN_TEST_CODEX_BIN names no codex")
	}
	var h heard
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || !strings.HasSuffix(r.URL.Path, "/responses") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[],"models":[]}`)
			return
		}
		var body struct {
			Input []struct {
				Role    string `json:"role"`
				Content []struct {
					Text string `json:"text"`
				} `json:"content"`
			} `json:"input"`
			Text struct {
				Format any `json:"format"`
			} `json:"text"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var users []string
		for _, it := range body.Input {
			if it.Role == "user" {
				for _, c := range it.Content {
					if !strings.HasPrefix(c.Text, "<environment_context>") {
						users = append(users, c.Text)
					}
				}
			}
		}
		h.add(users)
		answer := "a title"
		// the title request asks for a JSON schema (text.format); a gpt-5.x turn
		// sends text.verbosity too, so only the format tells them apart
		if body.Text.Format == nil && len(users) > 0 {
			answer = fmt.Sprintf("pong %d: %s", len(users), users[len(users)-1])
		}
		w.Header().Set("Content-Type", "text/event-stream")
		fl, _ := w.(http.Flusher)
		ev := func(kind string, data map[string]any) {
			data["type"] = kind
			b, _ := json.Marshal(data)
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", kind, b)
			if fl != nil {
				fl.Flush()
			}
		}
		ev("response.created", map[string]any{"response": map[string]any{"id": "resp_1", "status": "in_progress", "output": []any{}}})
		item := map[string]any{"id": "msg_1", "type": "message", "role": "assistant", "status": "in_progress", "content": []any{}}
		ev("response.output_item.added", map[string]any{"output_index": 0, "item": item})
		for _, piece := range strings.SplitAfter(answer, " ") {
			time.Sleep(300 * time.Millisecond)
			ev("response.output_text.delta", map[string]any{"output_index": 0, "item_id": "msg_1", "content_index": 0, "delta": piece})
		}
		doneItem := map[string]any{"id": "msg_1", "type": "message", "role": "assistant", "status": "completed",
			"content": []any{map[string]any{"type": "output_text", "text": answer, "annotations": []any{}}}}
		ev("response.output_item.done", map[string]any{"output_index": 0, "item": doneItem})
		ev("response.completed", map[string]any{"response": map[string]any{"id": "resp_1", "status": "completed", "output": []any{doneItem},
			"usage": map[string]any{"input_tokens": 120, "input_tokens_details": map[string]any{"cached_tokens": 100}, "output_tokens": 7, "total_tokens": 127}}})
	}))
	defer fake.Close()
	home := t.TempDir()
	send := session(t, Spec{
		Agent: AgentCodex, Bin: bin, Model: codexTestModel(), System: "Reply tersely.",
		Home: filepath.Join(home, ".codex"), Workdir: filepath.Join(home, "ws"),
		Extra: []string{"-c", `model_provider="fake"`, "-c", `model_providers.fake.name="fake"`,
			"-c", `model_providers.fake.base_url="` + fake.URL + `/v1"`, "-c", `model_providers.fake.wire_api="responses"`,
			"-c", `model_providers.fake.env_key="KIN_FAKE_KEY"`},
		Env: append([]string{"KIN_FAKE_KEY=x", "HOME=" + home}, deadProxy...),
	})
	first := resultOf(t, send("hello codex\nsecond line"))
	if first["result"] != "pong 1: hello codex\nsecond line" {
		t.Fatalf("first answer %q", first["result"])
	}
	if u, _ := first["usage"].(map[string]any); u["input_tokens"] != float64(20) || u["cache_read_input_tokens"] != float64(100) || u["output_tokens"] != float64(7) {
		t.Fatalf("usage %v", first["usage"])
	}
	// the same process goes on with the conversation
	second := resultOf(t, send("and again"))
	if second["result"] != "pong 2: and again" {
		t.Fatalf("second answer %q", second["result"])
	}
	if !h.any(func(s []string) bool {
		return len(s) == 2 && s[0] == "hello codex\nsecond line" && s[1] == "and again"
	}) {
		t.Fatalf("the second turn's request lacks the first: %v", h.said)
	}
}

func TestDrivesAgy(t *testing.T) {
	bin := os.Getenv("KIN_TEST_AGY_BIN")
	if bin == "" {
		t.Skip("KIN_TEST_AGY_BIN names no agy")
	}
	var h heard
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"models":[]}`)
			return
		}
		var body struct {
			Contents []struct {
				Role  string `json:"role"`
				Parts []struct {
					Text string `json:"text"`
				} `json:"parts"`
			} `json:"contents"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		var users []string
		for _, c := range body.Contents {
			for _, p := range c.Parts {
				if c.Role == "user" && p.Text != "" {
					users = append(users, p.Text)
				}
			}
		}
		h.add(users)
		reply := "a title"
		if len(users) > 0 && strings.Contains(users[len(users)-1], "ping") {
			last := users[len(users)-1]
			if i := strings.Index(last, "ping"); i >= 0 {
				last = last[i:]
			}
			if j := strings.Index(last, "\n"); j >= 0 {
				last = last[:j]
			}
			reply = fmt.Sprintf("pong %d: %s", len(users), last)
		}
		chunk := map[string]any{
			"candidates":    []any{map[string]any{"content": map[string]any{"role": "model", "parts": []any{map[string]any{"text": reply}}}, "finishReason": "STOP", "index": 0}},
			"usageMetadata": map[string]any{"promptTokenCount": 1000, "cachedContentTokenCount": 800, "candidatesTokenCount": 9, "totalTokenCount": 1009},
		}
		b, _ := json.Marshal(chunk)
		if strings.Contains(r.URL.Path, "streamGenerateContent") {
			w.Header().Set("Content-Type", "text/event-stream")
			time.Sleep(time.Second)
			fmt.Fprintf(w, "data: %s\r\n\r\n", b)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(b)
	}))
	defer fake.Close()
	home := t.TempDir()
	gate, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	_ = gate
	send := session(t, Spec{
		Agent: AgentAgy, Bin: bin, Model: "gemini-3.1-pro-low",
		Home: home, Workdir: filepath.Join(home, "ws"),
		Settings: map[string]any{"modelProvider": "gemini"},
		Env:      append([]string{"GEMINI_API_KEY=fake", "GOOGLE_GEMINI_BASE_URL=" + fake.URL}, deadProxy...),
	})
	first := resultOf(t, send("ping one"))
	if !strings.HasPrefix(fmt.Sprint(first["result"]), "pong") || !strings.Contains(fmt.Sprint(first["result"]), "ping one") {
		t.Fatalf("first answer %q", first["result"])
	}
	if u, _ := first["usage"].(map[string]any); u["output_tokens"] == float64(0) {
		t.Fatalf("usage %v", first["usage"])
	}
	second := resultOf(t, send("ping two"))
	if !strings.Contains(fmt.Sprint(second["result"]), "ping two") {
		t.Fatalf("second answer %q", second["result"])
	}
	if !h.any(func(s []string) bool {
		joined := strings.Join(s, "\n")
		return strings.Contains(joined, "ping one") && strings.Contains(joined, "ping two")
	}) {
		t.Fatalf("the second turn's request lacks the first: %v", h.said)
	}
}
