package oauthcmd

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
	"github.com/kai648846760/kin-gateway/worker/internal/credential"
)

func withResetBase(t *testing.T, url string) {
	t.Helper()
	prev := claudeAPIBase
	claudeAPIBase = url
	t.Cleanup(func() { claudeAPIBase = prev })
}

func TestResetStatusSendsCLISurfaceRequestWithoutRefreshing(t *testing.T) {
	var calls int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method != http.MethodGet || r.URL.Path != "/api/oauth/usage" ||
			r.URL.Query().Get("cedar_ember") != "1" || r.URL.Query().Get("skip_spend") != "1" {
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.String())
		}
		if got := r.Header.Get("Authorization"); got != "Bearer access-live" {
			t.Fatalf("authorization = %q", got)
		}
		if r.Header.Get("X-App") != "cli" || r.Header.Get("Anthropic-Beta") != "oauth-2025-04-20" {
			t.Fatalf("headers = %v", r.Header)
		}
		if ua := r.Header.Get("User-Agent"); ua != "claude-cli/2.1.400 (external, cli)" {
			t.Fatalf("user-agent = %q", ua)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Set-Cookie", "secret=1")
		_, _ = w.Write([]byte(`{"cedar_ember":{"eligible":true,"grants":[]}}`))
	}))
	defer server.Close()
	withResetBase(t, server.URL)

	configPath, credPath := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	updateConfig(t, configPath, map[string]any{"cli_version": "2.1.400"})
	// Expired on purpose: the reset ops never refresh, the control plane does.
	saveCredential(t, credPath, credential.Credential{
		AccessToken:  "access-live",
		RefreshToken: "refresh-live",
		ExpiresAt:    time.Now().Add(-time.Minute).UnixMilli(),
	})

	var output bytes.Buffer
	if code := Run([]string{"reset-status", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit = %d output = %s", code, output.String())
	}
	if strings.Contains(output.String(), "access-live") || strings.Contains(output.String(), "secret=1") {
		t.Fatalf("output leaks secrets: %s", output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	if !envelope.OK || envelope.Status != 200 || body["cedar_ember"] == nil || calls != 1 {
		t.Fatalf("envelope = %+v calls = %d", envelope, calls)
	}
	current, _ := credential.NewStore(credPath).Status()
	if current.RefreshToken != "refresh-live" {
		t.Fatalf("credential changed: %+v", current)
	}
}

func TestResetRedeemPostsTheChosenGrant(t *testing.T) {
	const org = "11111111-2222-3333-4444-555555555555"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/organizations/"+org+"/reset_rate_limits" {
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
		raw, _ := io.ReadAll(r.Body)
		var body map[string]string
		if err := json.Unmarshal(raw, &body); err != nil {
			t.Fatal(err)
		}
		if body["program"] != "cedar_ember" || body["grant_id"] != "grant_a" || body["request_id"] != "op123" {
			t.Fatalf("body = %v", body)
		}
		_, _ = w.Write([]byte(`{"result":"reset","cleared":["five_hour"]}`))
	}))
	defer server.Close()
	withResetBase(t, server.URL)

	configPath, credPath := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	updateConfig(t, configPath, map[string]any{"cli_version": "2.1.400"})
	saveCredential(t, credPath, credential.Credential{AccessToken: "access-live", RefreshToken: "r", ExpiresAt: time.Now().Add(time.Hour).UnixMilli()})

	input := strings.NewReader(`{"organization_uuid":"` + strings.ToUpper(org) + `","grant_id":"grant_a","request_id":"op123"}`)
	var output bytes.Buffer
	if code := Run([]string{"reset-redeem", "--config", configPath}, input, &output); code != 0 {
		t.Fatalf("exit = %d output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	if !envelope.OK || body["result"] != "reset" {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestResetRedeemRejectsBadInputBeforeAnyRequest(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatalf("no request expected, got %s", r.URL.Path)
	}))
	defer server.Close()
	withResetBase(t, server.URL)
	configPath, credPath := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	saveCredential(t, credPath, credential.Credential{AccessToken: "a", RefreshToken: "r", ExpiresAt: time.Now().Add(time.Hour).UnixMilli()})

	for _, raw := range []string{
		``,
		`{"organization_uuid":"00000000-0000-0000-0000-000000000000","grant_id":"g","request_id":"r"}`,
		`{"organization_uuid":"11111111-2222-3333-4444-555555555555","grant_id":"BAD ID","request_id":"r"}`,
		`{"organization_uuid":"../../x","grant_id":"g","request_id":"r"}`,
	} {
		var output bytes.Buffer
		if code := Run([]string{"reset-redeem", "--config", configPath}, strings.NewReader(raw), &output); code != 2 {
			t.Fatalf("input %q: exit = %d output = %s", raw, code, output.String())
		}
	}
}

func TestResetStatusNeedsAnOAuthCredential(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatalf("no request expected")
	}))
	defer server.Close()
	withResetBase(t, server.URL)
	configPath, _ := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	var output bytes.Buffer
	if code := Run([]string{"reset-status", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit = %d", code)
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	errBody, _ := body["error"].(map[string]any)
	if envelope.OK || errBody["code"] != "credential_required" {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestResetCLIVersionIgnoresPlaceholder(t *testing.T) {
	var cfg config.Config
	cfg.CLIVersion = "native-claude-cli"
	cfg.ClaudeExecutable = ""
	if got := resetCLIVersion(cfg); got != resetFallbackCLIVersion {
		t.Fatalf("version = %q", got)
	}
	cfg.CLIVersion = "2.1.500 (Claude Code)"
	if got := resetCLIVersion(cfg); got != "2.1.500" {
		t.Fatalf("version = %q", got)
	}
}
