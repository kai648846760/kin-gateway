package codexapi

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func fakeJWT(claims map[string]any) string {
	b, _ := json.Marshal(claims)
	return "e30." + base64.RawURLEncoding.EncodeToString(b) + ".sig"
}

func writeAuth(t *testing.T, home string, access, refresh string) {
	t.Helper()
	body := fmt.Sprintf(`{"auth_mode":"chatgpt","OPENAI_API_KEY":null,"tokens":{"id_token":"idt","access_token":%q,"refresh_token":%q,"account_id":"acct-1"},"last_refresh":"2026-01-01T00:00:00Z"}`, access, refresh)
	if err := os.WriteFile(filepath.Join(home, "auth.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestAnExpiredSignInIsRefreshedAndWrittenBackInTheCLIsShape(t *testing.T) {
	home := t.TempDir()
	expired := fakeJWT(map[string]any{"exp": time.Now().Add(-time.Hour).Unix()})
	writeAuth(t, home, expired, "rt-old")
	fresh := fakeJWT(map[string]any{"exp": time.Now().Add(time.Hour).Unix()})
	var got map[string]string
	tok := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&got)
		fmt.Fprintf(w, `{"access_token":%q,"refresh_token":"rt-new","id_token":"idt2"}`, fresh)
	}))
	defer tok.Close()
	defer func(old string) { TokenURL = old }(TokenURL)
	TokenURL = tok.URL
	c := &Client{Home: home, HTTP: tok.Client()}
	a, err := c.Auth(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	if a.AccessToken != fresh || a.AccountID != "acct-1" || got["refresh_token"] != "rt-old" || got["client_id"] != ClientID {
		t.Fatalf("auth %+v, request %v", a, got)
	}
	raw, _ := os.ReadFile(filepath.Join(home, "auth.json"))
	var file map[string]any
	_ = json.Unmarshal(raw, &file)
	tokens := file["tokens"].(map[string]any)
	if file["auth_mode"] != "chatgpt" || tokens["refresh_token"] != "rt-new" || tokens["account_id"] != "acct-1" || file["last_refresh"] == "2026-01-01T00:00:00Z" {
		t.Fatalf("written %s", raw)
	}
	// still fresh: no second refresh
	got = nil
	if _, err := c.Auth(context.Background(), ""); err != nil || got != nil {
		t.Fatalf("refreshed again: %v %v", got, err)
	}
}

func TestAResponsesStreamIsRelayedWithItsRateHeaders(t *testing.T) {
	home := t.TempDir()
	writeAuth(t, home, fakeJWT(map[string]any{"exp": time.Now().Add(time.Hour).Unix()}), "rt")
	var seen *http.Request
	var body map[string]any
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		w.Header().Set("x-codex-primary-used-percent", "12")
		w.Header().Set("Content-Type", "text/event-stream")
		fmt.Fprint(w, "event: response.completed\ndata: {\"type\":\"response.completed\"}\n\n")
	}))
	defer up.Close()
	defer func(old string) { ResponsesURL = old }(ResponsesURL)
	ResponsesURL = up.URL
	c := &Client{Home: home, HTTP: up.Client(), Version: "0.172.0"}
	rec := httptest.NewRecorder()
	res := c.Forward(context.Background(), Envelope{Body: json.RawMessage(`{"model":"gpt-6-luna","input":[]}`)}, rec)
	if res.Status != 200 || rec.Code != 200 {
		t.Fatalf("status %d %d %s", res.Status, rec.Code, rec.Body.String())
	}
	out := rec.Body.String()
	if !strings.Contains(out, `"x-codex-primary-used-percent":"12"`) || !strings.Contains(out, "response.completed") {
		t.Fatalf("relayed %s", out)
	}
	if seen.Header.Get("chatgpt-account-id") != "acct-1" || seen.Header.Get("originator") != Originator || !strings.HasPrefix(seen.Header.Get("User-Agent"), "codex_cli_rs/0.172.0 (") {
		t.Fatalf("headers %v", seen.Header)
	}
	if body["stream"] != true || body["store"] != false {
		t.Fatalf("body %v", body)
	}
}

func TestASignedOutSlotSaysSo(t *testing.T) {
	c := &Client{Home: t.TempDir(), HTTP: http.DefaultClient}
	rec := httptest.NewRecorder()
	if res := c.Forward(context.Background(), Envelope{Body: json.RawMessage(`{"model":"m"}`)}, rec); res.Status != 401 || !strings.Contains(rec.Body.String(), "codex_signed_out") {
		t.Fatalf("%d %s", res.Status, rec.Body.String())
	}
}

func TestTheBodyCarriesTheModelsInstructionsAndTheCallersAsDeveloper(t *testing.T) {
	home := t.TempDir()
	_ = os.WriteFile(filepath.Join(home, "models_cache.json"), []byte(`{"models":[{"slug":"gpt-6-luna","model_messages":{"instructions_template":"You are Codex.\nMore."},"supported_reasoning_levels":[{"effort":"low"},{"effort":"max"}]}]}`), 0o600)
	c := &Client{Home: home}
	raw, key, err := c.upstreamBody(Envelope{Body: json.RawMessage(`{"model":"gpt-6-luna","instructions":"Be brief.","input":"hi","max_output_tokens":9,"reasoning":{"effort":"ultra"}}`), Session: struct {
		SessionID          string `json:"session_id"`
		PreviousResponseID string `json:"previous_response_id"`
	}{SessionID: "sess-1"}})
	if err != nil {
		t.Fatal(err)
	}
	var b map[string]any
	_ = json.Unmarshal(raw, &b)
	input := b["input"].([]any)
	dev := input[0].(map[string]any)
	if b["instructions"] != "You are Codex.\nMore." || dev["role"] != "developer" || len(input) != 2 || key != "sess-1" || b["prompt_cache_key"] != "sess-1" {
		t.Fatalf("%s", raw)
	}
	if _, has := b["max_output_tokens"]; has || b["reasoning"].(map[string]any)["effort"] != "max" || b["include"].([]any)[0] != "reasoning.encrypted_content" {
		t.Fatalf("%s", raw)
	}
}
