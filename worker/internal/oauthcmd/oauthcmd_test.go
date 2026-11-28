package oauthcmd

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/credential"
	kinoauth "github.com/kai648846760/kin-gateway/worker/internal/oauth"
)

func TestExpiredCredentialRefreshesAndPersists(t *testing.T) {
	var refreshCalls int
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/oauth/token" {
			t.Fatalf("unexpected path %s", request.URL.Path)
		}
		if request.Header.Get("Authorization") != "" || request.Header.Get("X-Api-Key") != "" {
			t.Fatalf("refresh must not send inference credentials: authorization=%q api-key=%q", request.Header.Get("Authorization"), request.Header.Get("X-Api-Key"))
		}
		refreshCalls++
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"access_token":"access-new","refresh_token":"refresh-new","expires_in":28800}`))
	}))
	defer server.Close()

	configPath, credPath := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	saveCredential(t, credPath, credential.Credential{
		AccessToken:  "access-old",
		RefreshToken: "refresh-old",
		ExpiresAt:    time.Now().Add(-time.Minute).UnixMilli(),
	})

	var output bytes.Buffer
	if code := Run([]string{"refresh", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, ok := envelope.Body.(map[string]any)
	if !envelope.OK || !ok || body["refreshed"] != true || refreshCalls != 1 {
		t.Fatalf("envelope=%+v refresh_calls=%d", envelope, refreshCalls)
	}
	current, err := credential.NewStore(credPath).Status()
	if err != nil {
		t.Fatal(err)
	}
	if current.AccessToken != "access-new" || current.RefreshToken != "refresh-new" {
		t.Fatalf("credential = %+v", current)
	}
}

func TestExchangeCodeUsesOnlyOAuthTokenEndpoint(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.Method != http.MethodPost || request.URL.Path != "/oauth/token" {
			t.Fatalf("unexpected request %s %s", request.Method, request.URL.Path)
		}
		if request.Header.Get("Authorization") != "" || request.Header.Get("X-Api-Key") != "" {
			t.Fatalf("exchange must not send inference credentials")
		}
		var payload map[string]string
		if err := json.NewDecoder(request.Body).Decode(&payload); err != nil {
			t.Fatalf("decode exchange payload: %v", err)
		}
		if payload["grant_type"] != "authorization_code" || payload["code"] != "code-1" || payload["code_verifier"] != "verifier-1" {
			t.Fatalf("exchange payload = %#v", payload)
		}
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"access_token":"access-1","refresh_token":"refresh-1","expires_in":3600}`))
	}))
	defer server.Close()

	configPath, _ := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	input := `{"code":"code-1","code_verifier":"verifier-1","state":"state-1"}`
	var output bytes.Buffer
	if code := Run([]string{"exchange-code", "--config", configPath}, strings.NewReader(input), &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if !envelope.OK || envelope.Credential["access_token"] != "access-1" {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestMissingCredentialReturnsCredentialRequired(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		t.Fatal("upstream should not be called without credentials")
	}))
	defer server.Close()

	configPath, _ := testConfig(t, server.URL, server.URL+"/oauth/token", nil)
	var output bytes.Buffer
	if code := Run([]string{"refresh", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if envelope.OK || envelope.Status != 0 {
		t.Fatalf("envelope = %+v", envelope)
	}
	body, ok := envelope.Body.(map[string]any)
	if !ok {
		t.Fatalf("body = %#v", envelope.Body)
	}
	errBody, ok := body["error"].(map[string]any)
	if !ok || errBody["code"] != "credential_required" {
		t.Fatalf("error body = %#v", body["error"])
	}
}

func TestRefreshOutputNeverContainsTokens(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "application/json")
		_, _ = writer.Write([]byte(`{"access_token":"secret-access","refresh_token":"secret-refresh","expires_in":3600}`))
	}))
	defer server.Close()

	configPath, _ := testConfig(t, server.URL, server.URL, nil)
	credPath := filepath.Join(filepath.Dir(configPath), "credentials.json")
	saveCredential(t, credPath, credential.Credential{
		AccessToken:  "old-access",
		RefreshToken: "old-refresh",
		ExpiresAt:    time.Now().Add(-time.Minute).UnixMilli(),
	})

	var output bytes.Buffer
	if code := Run([]string{"refresh", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	if strings.Contains(output.String(), "secret-access") || strings.Contains(output.String(), "secret-refresh") {
		t.Fatalf("refresh output leaked token: %s", output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if !envelope.OK || envelope.Status != http.StatusOK {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestUnknownOperationReturnsTwo(t *testing.T) {
	var output bytes.Buffer
	if code := Run([]string{"unknown", "--config", "/tmp/unused"}, nil, &output); code != 2 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if envelope.OK || envelope.Body == nil {
		t.Fatalf("envelope = %+v", envelope)
	}
}

func TestRemovedAPIOperationsReturnUnsupportedWithoutConfig(t *testing.T) {
	for _, operation := range []string{"count-tokens"} {
		var output bytes.Buffer
		if code := Run([]string{operation, "--config", "/does/not/exist"}, nil, &output); code != 0 {
			t.Fatalf("%s exit code = %d, output = %s", operation, code, output.String())
		}
		var envelope responseEnvelope
		decodeOutput(t, &output, &envelope)
		if envelope.OK || envelope.Status != http.StatusNotImplemented {
			t.Fatalf("%s envelope = %+v", operation, envelope)
		}
		body, _ := envelope.Body.(map[string]any)
		errBody, _ := body["error"].(map[string]any)
		if errBody["code"] != "unsupported_capability" {
			t.Fatalf("%s error = %#v", operation, errBody)
		}
	}
}

func TestUsageRunsTheIsolatedClaudeCLI(t *testing.T) {
	dir := t.TempDir()
	configPath, _ := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	cliPath := filepath.Join(dir, "claude")
	if err := os.WriteFile(cliPath, []byte("#!/bin/sh\nprintf '%s' '{\"five_hour\":{\"utilization\":0.12}}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{
		"claude_executable": cliPath,
		"claude_config_dir": filepath.Join(dir, "claude-home", ".claude"),
	})

	var output bytes.Buffer
	if code := Run([]string{"usage", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if !envelope.OK || envelope.Status != http.StatusOK {
		t.Fatalf("envelope = %+v", envelope)
	}
	body, ok := envelope.Body.(map[string]any)
	if !ok {
		t.Fatalf("body = %#v", envelope.Body)
	}
	cli, ok := body["cli"].(map[string]any)
	if !ok || cli["five_hour"].(map[string]any)["utilization"] != 0.12 {
		t.Fatalf("cli report = %#v", body["cli"])
	}
}

func TestUsagePassesConsoleAPIKeyOnlyToNativeCLI(t *testing.T) {
	dir := t.TempDir()
	configPath, credPath := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	cliPath := filepath.Join(dir, "claude")
	envPath := filepath.Join(dir, "api-key-env")
	if err := os.WriteFile(cliPath, []byte("#!/bin/sh\nprintf '%s' \"${ANTHROPIC_API_KEY-}\" > \""+envPath+"\"\nprintf '%s' '{\"five_hour\":{\"utilization\":0.12}}'\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{
		"claude_executable": cliPath,
		"claude_config_dir": filepath.Join(dir, "claude-home", ".claude"),
	})
	if _, err := credential.NewStore(credPath).Save(credential.Credential{Type: credential.TypeAPIKey, APIKey: "console-secret"}, nil); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	if code := Run([]string{"usage", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	env, err := os.ReadFile(envPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(env) != "console-secret" {
		t.Fatalf("native CLI did not receive the API key: %q", env)
	}
	if strings.Contains(output.String(), "console-secret") {
		t.Fatalf("usage output leaked the API key: %s", output.String())
	}
}

func TestProfileReadsClaudeConfigWithoutOAuthRequest(t *testing.T) {
	dir := t.TempDir()
	configPath, _ := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	configDir := filepath.Join(dir, "claude-home", ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{"claude_config_dir": configDir})
	profile := []byte(`{"oauthAccount":{"emailAddress":"person@example.com","accountUuid":"acct-1","organizationUuid":"org-1"}}`)
	if err := os.WriteFile(filepath.Join(configDir, ".claude.json"), profile, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(configDir), ".claude.json"), []byte(`{"oauthAccount":{"accountTier":"max"}}`), 0o600); err != nil {
		t.Fatal(err)
	}

	var output bytes.Buffer
	if code := Run([]string{"profile", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if !envelope.OK || envelope.Status != http.StatusOK {
		t.Fatalf("envelope = %+v", envelope)
	}
	body, ok := envelope.Body.(map[string]any)
	if !ok {
		t.Fatalf("body = %#v", envelope.Body)
	}
	account, ok := body["oauthAccount"].(map[string]any)
	if !ok || account["emailAddress"] != "person@example.com" || account["accountUuid"] != "acct-1" {
		t.Fatalf("profile = %#v", body["oauthAccount"])
	}
	if account["accountTier"] != "max" {
		t.Fatalf("merged profile = %#v", account)
	}
}

func testConfig(t *testing.T, anthropicURL, tokenURL string, headers map[string]string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	configPath := filepath.Join(dir, "worker.json")
	credentialPath := filepath.Join(dir, "credentials.json")
	raw := map[string]any{
		"vm_id":           "vm-test",
		"socket_path":     filepath.Join(dir, "worker.sock"),
		"credential_path": credentialPath,
		"proxy_required":  true,
		"egress_mode":     "transparent",
		"test_endpoints":  true,
		"oauth_token_url": tokenURL,
	}
	for key, value := range headers {
		if strings.EqualFold(strings.TrimSpace(key), "user-agent") {
			raw["oauth_user_agent"] = value
		}
	}
	data, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configPath, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return configPath, credentialPath
}

func updateConfig(t *testing.T, path string, updates map[string]any) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatal(err)
	}
	for key, value := range updates {
		raw[key] = value
	}
	data, err = json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func saveCredential(t *testing.T, path string, value credential.Credential) {
	t.Helper()
	if _, err := credential.NewStore(path).Save(value, nil); err != nil {
		t.Fatal(err)
	}
}

func decodeOutput(t *testing.T, output *bytes.Buffer, envelope *responseEnvelope) {
	t.Helper()
	lines := bytes.Split(bytes.TrimSpace(output.Bytes()), []byte("\n"))
	if err := json.Unmarshal(lines[len(lines)-1], envelope); err != nil {
		t.Fatalf("decode output: %v; output=%s", err, output.String())
	}
}

func TestAttemptGuardFlagAndUnknownOutcome(t *testing.T) {
	op, configPath, force, ok := parseArgs([]string{"refresh", "--config", "/run/kin/worker.json", "--attempt-guard"})
	if !ok || op != "refresh" || configPath != "/run/kin/worker.json" || force {
		t.Fatalf("--attempt-guard must be accepted: %q %q %v %v", op, configPath, force, ok)
	}
	unknown := &kinoauth.RefreshError{Code: kinoauth.CodeOutcomeUnknown, Message: "lost"}
	if got := classifyError(unknown); got != kinoauth.CodeOutcomeUnknown {
		t.Fatalf("unknown outcome must reach the control plane as itself, got %q", got)
	}
	if got := classifyError(&kinoauth.RefreshError{Status: 400, Code: "invalid_grant"}); got != "refresh_failed" {
		t.Fatalf("an upstream rejection keeps its existing code, got %q", got)
	}
}

// The control plane uses this to learn, without touching any token or the network, whether a
// node's worker keeps the refresh-attempt journal. An older worker has no such operation (and
// rejects --attempt-guard) so it answers invalid_arguments instead.
func TestGuardProbeReportsJournalSupportWithoutConfigOrNetwork(t *testing.T) {
	var out bytes.Buffer
	code := Run([]string{"guard-probe", "--config", "/definitely/not/there.json"}, strings.NewReader(""), &out)
	if code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	var response struct {
		OK     bool           `json:"ok"`
		Status int            `json:"status"`
		Body   map[string]any `json:"body"`
	}
	if err := json.Unmarshal(out.Bytes(), &response); err != nil {
		t.Fatalf("decode %q: %v", out.String(), err)
	}
	if !response.OK || response.Status != 200 || response.Body["attempt_guard"] != true {
		t.Fatalf("unexpected probe answer: %s", out.String())
	}
}

func TestContextRunsTheCLIWithTheInferenceLaunchSettings(t *testing.T) {
	dir := t.TempDir()
	configPath, _ := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	cliPath := filepath.Join(dir, "claude")
	argsPath := filepath.Join(dir, "args")
	script := "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\"; done > \"" + argsPath + "\"\n" +
		"printf '%s' '[{\"type\":\"system\",\"subtype\":\"init\",\"claude_code_version\":\"2.1.330\"},{\"type\":\"result\",\"result\":\"## Context Usage\"}]'\n"
	if err := os.WriteFile(cliPath, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{
		"claude_executable": cliPath,
		"claude_config_dir": filepath.Join(dir, "claude-home", ".claude"),
	})

	input := strings.NewReader(`{"model":"claude-sonnet-5-5","system":"You are a pirate."}`)
	var output bytes.Buffer
	if code := Run([]string{"context", "--config", configPath}, input, &output); code != 0 {
		t.Fatalf("exit code = %d, output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if !envelope.OK || envelope.Status != http.StatusOK {
		t.Fatalf("envelope = %+v", envelope)
	}
	events, ok := envelope.Body.(map[string]any)["cli"].([]any)
	if !ok || len(events) != 2 {
		t.Fatalf("cli report = %#v", envelope.Body)
	}
	raw, err := os.ReadFile(argsPath)
	if err != nil {
		t.Fatal(err)
	}
	args := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	want := []string{
		"-p", "/context", "--output-format", "json", "--verbose",
		"--tools", "", "--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`,
		"--setting-sources", "", "--permission-mode", "dontAsk",
		"--no-session-persistence", "--model", "claude-sonnet-5-5",
		"--append-system-prompt", "You are a pirate.",
	}
	if strings.Join(args, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("args = %q, want %q", args, want)
	}
}

func TestContextRejectsFlagShapedModel(t *testing.T) {
	dir := t.TempDir()
	configPath, _ := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	cliPath := filepath.Join(dir, "claude")
	if err := os.WriteFile(cliPath, []byte("#!/bin/sh\nexit 99\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{"claude_executable": cliPath})

	var output bytes.Buffer
	Run([]string{"context", "--config", configPath}, strings.NewReader(`{"model":"--dangerously-skip-permissions"}`), &output)
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	if envelope.OK || envelope.Status != http.StatusBadRequest {
		t.Fatalf("envelope = %+v", envelope)
	}
}

// The control plane classifies a refresh from the final envelope only, so a
// dead refresh token has to be named there for the slot to leave the pool.
func TestRefreshErrorMessageNamesDeadGrant(t *testing.T) {
	dead := &kinoauth.RefreshError{Status: 400, Code: "invalid_grant"}
	if got := refreshErrorMessage(classifyError(dead), dead); got != "OAuth refresh failed (invalid_grant)" {
		t.Fatalf("invalid_grant must reach the control plane, got %q", got)
	}
	busy := &kinoauth.RefreshError{Status: 503, Code: "overloaded", Retryable: true}
	if got := refreshErrorMessage(classifyError(busy), busy); got != "OAuth refresh failed" {
		t.Fatalf("other upstream codes keep the plain message, got %q", got)
	}
}
