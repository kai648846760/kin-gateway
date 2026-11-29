package driver

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/codexapi"
)

var (
	codexOnce   sync.Mutex
	codexClient *codexapi.Client
)

// codexAPI is the slot's Codex API client: the sign-in in <home>/.codex
// (the same auth.json the slot's Codex CLI uses) and the slot's egress.
func (s *Server) codexAPI() (*codexapi.Client, error) {
	codexOnce.Lock()
	defer codexOnce.Unlock()
	if codexClient != nil {
		return codexClient, nil
	}
	httpClient, err := codexapi.NewHTTPClient(s.cfg.ProxyURL, s.cfg.EgressMode)
	if err != nil {
		return nil, err
	}
	codexClient = &codexapi.Client{
		Home:    filepath.Join(agentHome(s.cfg), ".codex"),
		HTTP:    httpClient,
		Version: codexapi.SlotCLIVersion(),
	}
	return codexClient, nil
}

// codexResponses answers POST /internal/v1/codex/responses (handle-codex.mjs):
// the Codex API driver. The reply is the upstream Responses SSE stream.
func (s *Server) codexResponses(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request", "read request: "+err.Error())
		return
	}
	var env codexapi.Envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_request", "request envelope is not JSON")
		return
	}
	client, err := s.codexAPI()
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream_transport", "slot egress: "+err.Error())
		return
	}
	client.Forward(r.Context(), env, w)
}

// codexToken answers POST /internal/v1/codex/token: a usable access token for
// the control plane's own ChatGPT calls (usage, reset cards). Refreshing
// happens here only, under the same lock as requests, so the single-use
// refresh token is never spent twice. Body: {"stale": "<token upstream refused>"}.
func (s *Server) codexToken(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Stale string `json:"stale"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&in)
	client, err := s.codexAPI()
	if err != nil {
		writeJSONError(w, http.StatusBadGateway, "upstream_transport", "slot egress: "+err.Error())
		return
	}
	auth, err := client.Auth(r.Context(), in.Stale)
	if err != nil {
		if errors.Is(err, codexapi.ErrSignedOut) {
			writeJSONError(w, http.StatusUnauthorized, "codex_signed_out", err.Error())
			return
		}
		writeJSONError(w, http.StatusBadGateway, "codex_auth_refresh", err.Error())
		return
	}
	out := map[string]any{"access_token": auth.AccessToken, "account_id": auth.AccountID}
	if !auth.Expires.IsZero() {
		out["expires_at"] = auth.Expires.UTC().Format(time.RFC3339)
	}
	writeJSON(w, http.StatusOK, out)
}
