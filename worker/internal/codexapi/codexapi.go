package codexapi

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
)

var versionRe = regexp.MustCompile(`\d+\.\d+\.\d+`)

// headersEvent is the side event carrying the upstream rate headers
// (the control plane reads x-codex-* usage from it).
var headersEvent = "response" + "_" + "head" + "ers"

// ResponsesURL is the Codex Responses endpoint (a variable for tests).
var ResponsesURL = "https://chatgpt.com/backend-api/codex/responses"

const (
	Originator = "codex_cli_rs"
	// DefaultVersion is used when the slot image does not say which Codex CLI it has.
	DefaultVersion = "0.172.0"
)

// Envelope is what the control plane posts to /internal/v1/codex/responses
// (handle-codex.mjs): an upstream Responses body, the Codex client headers
// it allows through, and the conversation's session.
type Envelope struct {
	Body    json.RawMessage   `json:"body"`
	Headers map[string]string `json:"headers"`
	Stream  bool              `json:"stream"`
	Session struct {
		SessionID          string `json:"session_id"`
		PreviousResponseID string `json:"previous_response_id"`
	} `json:"session"`
	RequestID string `json:"request_id"`
}

// Client sends Codex requests for one slot.
type Client struct {
	Home    string // CODEX_HOME (holds auth.json)
	HTTP    *http.Client
	Version string
	Now     func() time.Time

	mu sync.Mutex
}

func (c *Client) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now()
}

func (c *Client) authPath() string { return filepath.Join(c.Home, "auth.json") }

// Auth returns a usable sign-in, refreshing it (and writing auth.json back)
// when it is about to expire or `stale` is the access token upstream refused.
func (c *Client) Auth(ctx context.Context, stale string) (Auth, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	f, err := readAuthFile(c.authPath())
	if err != nil {
		return Auth{}, err
	}
	a := f.auth()
	if a.AccessToken == "" && a.RefreshToken == "" {
		return Auth{}, ErrSignedOut
	}
	// The file may already hold a newer token than the refused one (the CLI refreshed).
	if a.fresh(c.now()) && (stale == "" || a.AccessToken != stale) {
		return a, nil
	}
	if a.RefreshToken == "" {
		return Auth{}, ErrSignedOut
	}
	access, newRefresh, idToken, err := refresh(ctx, c.HTTP, a.RefreshToken)
	if err != nil {
		// the slot's Codex CLI may have spent the same refresh token first:
		// its newer sign-in is in the file
		if f2, rerr := readAuthFile(c.authPath()); rerr == nil {
			if b := f2.auth(); b.RefreshToken != a.RefreshToken && b.fresh(c.now()) {
				return b, nil
			}
		}
		return Auth{}, err
	}
	// write back only if nobody changed the sign-in meanwhile
	if f2, rerr := readAuthFile(c.authPath()); rerr == nil && f2.auth().RefreshToken != a.RefreshToken {
		return Auth{AccessToken: access, RefreshToken: newRefresh, IDToken: idToken, AccountID: a.AccountID, Expires: jwtExpiry(access)}, nil
	}
	f.set("access_token", access)
	if newRefresh != "" {
		f.set("refresh_token", newRefresh)
	}
	if idToken != "" {
		f.set("id_token", idToken)
	}
	if err := f.write(c.authPath(), c.now()); err != nil {
		return Auth{}, fmt.Errorf("save refreshed Codex sign-in: %w", err)
	}
	return f.auth(), nil
}

// UserAgent is the Codex CLI's: codex_cli_rs/<version> (<OS> <version>; <arch>) <terminal>.
func (c *Client) UserAgent() string {
	return fmt.Sprintf("%s/%s (%s; %s) %s", Originator, c.version(), osInfo(), archName(), terminalName())
}

func (c *Client) version() string {
	if v := strings.TrimSpace(c.Version); v != "" {
		return v
	}
	return DefaultVersion
}

// SlotCLIVersion is the version of the Codex CLI the slot runs (one updated
// from the panel sits in /usr/local/bin, ahead of the image's), else what the
// slot image records in /etc/kin-agents.
func SlotCLIVersion() string {
	if bin, err := exec.LookPath("codex"); err == nil {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		out, err := exec.CommandContext(ctx, bin, "--version").Output()
		cancel()
		if err == nil {
			if v := versionRe.FindString(string(out)); v != "" {
				return v
			}
		}
	}
	raw, err := os.ReadFile("/etc/kin-agents")
	if err != nil {
		return DefaultVersion
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if v, ok := strings.CutPrefix(strings.TrimSpace(line), "codex="); ok && v != "" {
			return v
		}
	}
	return DefaultVersion
}

func osInfo() string {
	raw, _ := os.ReadFile("/etc/os-release")
	name, version := "Linux", ""
	for _, line := range strings.Split(string(raw), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		v = strings.Trim(v, `"`)
		switch k {
		case "NAME":
			name = strings.TrimSuffix(strings.TrimSuffix(v, " GNU/Linux"), " Linux")
		case "VERSION_ID":
			version = semver(v)
		}
	}
	if version == "" {
		return name
	}
	return name + " " + version
}

// semver writes "24.04" as 24.4.0, the way the CLI's os_info reports it.
func semver(v string) string {
	parts := strings.Split(v, ".")
	out := make([]string, 0, 3)
	for _, p := range parts {
		n, err := strconv.Atoi(p)
		if err != nil {
			return v
		}
		out = append(out, strconv.Itoa(n))
	}
	for len(out) < 3 {
		out = append(out, "0")
	}
	return strings.Join(out[:3], ".")
}

func archName() string {
	switch runtime.GOARCH {
	case "amd64":
		return "x86_64"
	case "arm64":
		return "aarch64"
	}
	return runtime.GOARCH
}

func terminalName() string {
	if t := strings.TrimSpace(os.Getenv("TERM")); t != "" && t != "dumb" {
		return t
	}
	return "xterm-256color"
}

// passHeaders are the Codex client headers a caller's own Codex may set.
var passHeaders = map[string]bool{
	"openai-beta": true, "session-id": true, "thread-id": true, "x-client-request-id": true,
	"x-codex-beta-features": true, "x-codex-installation-id": true, "x-codex-parent-thread-id": true,
	"x-codex-turn-metadata": true, "x-codex-turn-state": true, "x-codex-window-id": true,
	"x-openai-internal-codex-responses-lite": true, "x-openai-memgen-request": true, "x-openai-subagent": true,
}

func (c *Client) newRequest(ctx context.Context, env Envelope, auth Auth, body []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, ResponsesURL, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	h := req.Header
	for k, v := range env.Headers {
		if passHeaders[strings.ToLower(k)] && strings.TrimSpace(v) != "" {
			h.Set(k, v)
		}
	}
	h.Set("Authorization", "Bearer "+auth.AccessToken)
	if auth.AccountID != "" {
		h.Set("chatgpt-account-id", auth.AccountID)
	}
	h.Set("originator", Originator)
	h.Set("version", c.version())
	h.Set("User-Agent", c.UserAgent())
	h.Set("Content-Type", "application/json")
	h.Set("Accept", "text/event-stream")
	if h.Get("OpenAI-Beta") == "" {
		h.Set("OpenAI-Beta", "responses=experimental")
	}
	// the Codex CLI names the conversation in session-id and thread-id (prompt caching)
	if sid := strings.TrimSpace(env.Session.SessionID); sid != "" {
		h.Set("session-id", sid)
		if h.Get("thread-id") == "" {
			h.Set("thread-id", sid)
		}
	}
	h.Del("session_id")
	h.Del("conversation_id")
	return req, nil
}

// dropFields are Responses fields the ChatGPT backend refuses (as the Codex CLI sends them).
var dropFields = []string{"max_output_tokens", "max_completion_tokens", "temperature", "top_p",
	"previous_response_id", "user", "safety_identifier", "prompt_cache_options"}

// modelInfo is what the Codex CLI's model cache ($CODEX_HOME/models_cache.json)
// says about one model.
type modelInfo struct {
	instructions string
	efforts      map[string]bool
}

func (c *Client) model(slug string) (modelInfo, bool) {
	raw, err := os.ReadFile(filepath.Join(c.Home, "models_cache.json"))
	if err != nil {
		return modelInfo{}, false
	}
	var cache struct {
		Models []struct {
			Slug             string `json:"slug"`
			BaseInstructions string `json:"base_instructions"`
			Messages         struct {
				Template string `json:"instructions_template"`
			} `json:"model_messages"`
			Levels []struct {
				Effort string `json:"effort"`
			} `json:"supported_reasoning_levels"`
		} `json:"models"`
	}
	if json.Unmarshal(raw, &cache) != nil {
		return modelInfo{}, false
	}
	for _, m := range cache.Models {
		if m.Slug != slug {
			continue
		}
		info := modelInfo{instructions: m.Messages.Template, efforts: map[string]bool{}}
		if info.instructions == "" {
			info.instructions = m.BaseInstructions
		}
		for _, l := range m.Levels {
			info.efforts[l.Effort] = true
		}
		return info, true
	}
	return modelInfo{}, false
}

func firstLine(s string) string {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s = s[:i]
	}
	return strings.TrimSpace(s)
}

// upstreamBody makes the body what the ChatGPT backend takes, as the Codex CLI
// sends it: always streamed and never stored; the
// model's own Codex instructions on top and the caller's as the first
// developer message; encrypted reasoning kept for the next turn; a prompt
// cache key for the conversation. Returns the body and its cache key.
func (c *Client) upstreamBody(env Envelope) ([]byte, string, error) {
	body := map[string]any{}
	dec := json.NewDecoder(bytes.NewReader(env.Body))
	dec.UseNumber()
	if len(env.Body) == 0 || dec.Decode(&body) != nil {
		return nil, "", errors.New("request body is not a Responses object")
	}
	for _, k := range dropFields {
		delete(body, k)
	}
	body["stream"] = true
	body["store"] = false
	if _, ok := body["tool_choice"]; !ok {
		body["tool_choice"] = "auto"
	}
	if _, ok := body["parallel_tool_calls"]; !ok {
		body["parallel_tool_calls"] = true
	}
	var input []any
	switch v := body["input"].(type) {
	case []any:
		input = v
	case string:
		input = []any{map[string]any{"type": "message", "role": "user", "content": []any{map[string]any{"type": "input_text", "text": v}}}}
	}
	for _, item := range input {
		if m, ok := item.(map[string]any); ok && m["role"] == "system" {
			m["role"] = "developer"
		}
	}
	slug, _ := body["model"].(string)
	info, known := c.model(slug)
	if known && info.instructions != "" {
		caller, _ := body["instructions"].(string)
		if strings.TrimSpace(caller) != "" && firstLine(caller) != firstLine(info.instructions) {
			dev := map[string]any{"type": "message", "role": "developer", "content": []any{map[string]any{"type": "input_text", "text": caller}}}
			input = append([]any{dev}, input...)
		}
		body["instructions"] = info.instructions
	}
	body["input"] = input
	reasoning, _ := body["reasoning"].(map[string]any)
	if reasoning == nil {
		reasoning = map[string]any{}
	}
	effort, _ := reasoning["effort"].(string)
	if effort == "ultra" && known && !info.efforts["ultra"] {
		reasoning["effort"] = "max"
	}
	if _, ok := reasoning["summary"]; !ok {
		reasoning["summary"] = "auto"
	}
	body["reasoning"] = reasoning
	if effort != "none" {
		include, _ := body["include"].([]any)
		has := false
		for _, v := range include {
			if v == "reasoning.encrypted_content" {
				has = true
			}
		}
		if !has {
			body["include"] = append(include, "reasoning.encrypted_content")
		}
	}
	key, _ := body["prompt_cache_key"].(string)
	if strings.TrimSpace(key) == "" {
		key = strings.TrimSpace(env.Session.SessionID)
		if key != "" {
			body["prompt_cache_key"] = key
		}
	}
	out, err := json.Marshal(body)
	return out, key, err
}

// Result of one forwarded request, for the caller's logs.
type Result struct {
	Status int
}

// Forward sends one Responses request and writes the reply to w: on success
// an SSE stream that event (the x-codex-*
// usage headers) followed by the upstream's own lines; on failure a JSON
// error with the upstream status.
func (c *Client) Forward(ctx context.Context, env Envelope, w http.ResponseWriter) Result {
	body, cacheKey, err := c.upstreamBody(env)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request_error", "invalid_request", err.Error())
		return Result{Status: http.StatusBadRequest}
	}
	auth, err := c.Auth(ctx, "")
	if err != nil {
		return c.authFailure(w, err)
	}
	if cacheKey != "" {
		env.Session.SessionID = cacheKey
	}
	res, err := c.send(ctx, env, auth, body)
	if err == nil && res.StatusCode == http.StatusUnauthorized {
		// The token may have been revoked before its expiry: refresh once and retry.
		res.Body.Close()
		auth, err = c.Auth(ctx, auth.AccessToken)
		if err != nil {
			return c.authFailure(w, err)
		}
		res, err = c.send(ctx, env, auth, body)
	}
	if err != nil {
		if ctx.Err() != nil {
			writeError(w, 499, "cancelled", "client_cancelled", "request cancelled")
			return Result{Status: 499}
		}
		writeError(w, http.StatusBadGateway, "api_error", "upstream_transport", "Codex upstream: "+err.Error())
		return Result{Status: http.StatusBadGateway}
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		relayError(w, res, raw)
		return Result{Status: res.StatusCode}
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	flusher, _ := w.(http.Flusher)
	if hdr := rateHeaders(res.Header); len(hdr) > 0 {
		frame, _ := json.Marshal(map[string]any{"type": headersEvent, "head" + "ers": hdr})
		fmt.Fprintf(w, "event: %s\ndata: %s\n\n", headersEvent, frame)
		if flusher != nil {
			flusher.Flush()
		}
	}
	reader := bufio.NewReaderSize(res.Body, 64<<10)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			if _, werr := w.Write(line); werr != nil {
				return Result{Status: http.StatusOK}
			}
			if flusher != nil && (len(line) == 1 || bytes.Equal(line, []byte("\r\n"))) {
				flusher.Flush()
			}
		}
		if err != nil {
			if flusher != nil {
				flusher.Flush()
			}
			return Result{Status: http.StatusOK}
		}
	}
}

func (c *Client) send(ctx context.Context, env Envelope, auth Auth, body []byte) (*http.Response, error) {
	req, err := c.newRequest(ctx, env, auth, body)
	if err != nil {
		return nil, err
	}
	return c.HTTP.Do(req)
}

func (c *Client) authFailure(w http.ResponseWriter, err error) Result {
	if errors.Is(err, ErrSignedOut) {
		writeError(w, http.StatusUnauthorized, "authentication_error", "codex_signed_out",
			"Codex 登录已失效：在面板该槽位的「账号」页打开登录终端重新登录")
		return Result{Status: http.StatusUnauthorized}
	}
	writeError(w, http.StatusBadGateway, "api_error", "codex_auth_refresh", "Codex 登录续期失败："+err.Error())
	return Result{Status: http.StatusBadGateway}
}

// rateHeaders keeps the headers the control plane reads usage and limits from.
func rateHeaders(h http.Header) map[string]string {
	out := map[string]string{}
	for k, v := range h {
		lk := strings.ToLower(k)
		if strings.HasPrefix(lk, "x-codex-") || strings.HasPrefix(lk, "x-ratelimit-") || lk == "retry-after" ||
			lk == "x-request-id" || lk == "openai-model" || lk == "x-openai-model" {
			if len(v) > 0 {
				out[lk] = v[0]
			}
		}
	}
	return out
}

// relayError passes the upstream error body through with its status, plus the
// rate headers (a 429 carries the reset time the control plane parks on).
func relayError(w http.ResponseWriter, res *http.Response, raw []byte) {
	for k, v := range rateHeaders(res.Header) {
		w.Header().Set(k, v)
	}
	var probe map[string]any
	if json.Unmarshal(raw, &probe) == nil {
		if _, ok := probe["error"]; ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(res.StatusCode)
			_, _ = w.Write(raw)
			return
		}
	}
	msg := strings.TrimSpace(string(raw))
	if len(msg) > 500 {
		msg = msg[:500]
	}
	if msg == "" {
		msg = http.StatusText(res.StatusCode)
	}
	writeError(w, res.StatusCode, "upstream_error", "upstream_http_"+strconv.Itoa(res.StatusCode), msg)
}

func writeError(w http.ResponseWriter, status int, typ, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"type":  "error",
		"error": map[string]any{"type": typ, "code": code, "message": message},
	})
}
