package oauthcmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
	"github.com/kai648846760/kin-gateway/worker/internal/credential"
	kinoauth "github.com/kai648846760/kin-gateway/worker/internal/oauth"
	"github.com/kai648846760/kin-gateway/worker/internal/oauthtransport"
)

// guardProbeOp lets the control plane ask a node's worker whether it keeps the
// refresh-attempt journal without reading config, credentials or the network.
const guardProbeOp = "guard-probe"

const (
	requestTimeout      = 30 * time.Second
	maxBodyBytes        = 4 << 20
	maxTokenResponse    = 1 << 20
	defaultRedirectURI  = "https://platform.claude.com/oauth/code/callback"
	defaultTokenUA      = "axios/1.15.2"
	unsupportedHTTPCode = http.StatusNotImplemented
)

var resetOrgPattern = regexp.MustCompile(`(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// responseEnvelope is the line-oriented worker protocol. Credential is used
// only by the PKCE exchange operation; it is never written to the credential
// store by this command.
type responseEnvelope struct {
	OK         bool              `json:"ok"`
	Status     int               `json:"status"`
	Body       any               `json:"body"`
	Headers    map[string]string `json:"headers"`
	Credential map[string]any    `json:"credential,omitempty"`
}

type exchangeCodeInput struct {
	Operation    string `json:"operation"`
	Code         string `json:"code"`
	CodeVerifier string `json:"code_verifier"`
	State        string `json:"state"`
	RedirectURI  string `json:"redirect_uri"`
	RuntimeMode  string `json:"runtime_mode"`
}

// Run executes one open-worker OAuth control-plane operation. Inference is
// deliberately absent: the native driver starts the official Claude Code CLI
// in the slot, while this command only performs OAuth control-plane hops.
func Run(args []string, stdin io.Reader, stdout io.Writer) int {
	op, configPath, force, ok := parseArgs(args)
	if !ok {
		return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid oauth arguments"), 2)
	}
	if err := validateOperation(op); err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", err.Error()), 2)
	}

	if op == guardProbeOp {
		return writeAndReturn(stdout, responseEnvelope{
			OK:      true,
			Status:  http.StatusOK,
			Body:    map[string]any{"attempt_guard": true},
			Headers: map[string]string{},
		}, 0)
	}
	// These operations used to proxy Anthropic APIs from the worker. They are
	// intentionally retained as protocol names so old callers receive a clear
	// capability error rather than accidentally making a direct API request.
	if isUnsupportedOperation(op) {
		return writeAndReturn(stdout, unsupportedOperation(op), 0)
	}

	cfg, err := config.Load(configPath)
	if err != nil {
		code := "config_failed"
		if strings.Contains(strings.ToLower(err.Error()), "proxy_required") {
			code = "proxy_required"
		}
		return writeAndReturn(stdout, errorEnvelope(0, code, errorMessage(code)), 0)
	}

	// Cookie import's browser stage uses the OAuth-only Chrome transport. It
	// never creates a credential-authenticated Anthropic client.
	if op == "session-code" {
		return runSessionCode(cfg, stdin, stdout)
	}
	if op == "exchange-code" {
		return runExchangeCode(cfg, stdin, stdout)
	}
	// Usage and profile are deliberately local-only. The official Claude Code
	// executable owns the authenticated transport; this command merely asks it
	// for its own /usage report or reads the identity it persisted. It must never
	// turn an OAuth token into an Anthropic HTTP request.
	if op == "usage" {
		return runNativeUsage(cfg, stdout)
	}
	if op == "context" {
		return runNativeContext(cfg, stdin, stdout)
	}
	if op == "models" {
		return runNativeModels(cfg, force, stdout)
	}
	if op == "profile" {
		return runNativeProfile(cfg, stdout)
	}

	httpClient, err := oauthHTTPClient(cfg)
	if err != nil {
		code := classifyError(err)
		return writeAndReturn(stdout, errorEnvelope(0, code, errorMessage(code)), 0)
	}
	store := credential.NewStore(cfg.CredentialPath)
	refresher := &kinoauth.Refresher{
		Store:    store,
		Client:   httpClient,
		TokenURL: cfg.OAuthTokenURL,
		Skew:     cfg.RefreshSkew,
		OnAttempt: func(attempt kinoauth.Attempt) {
			_ = json.NewEncoder(stdout).Encode(attempt)
		},
	}
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	result, err := refresher.Ensure(ctx, force)
	if err != nil {
		code := classifyError(err)
		return writeAndReturn(stdout, errorEnvelope(refreshErrorStatus(err), code, refreshErrorMessage(code, err)), 0)
	}
	return writeAndReturn(stdout, responseEnvelope{
		OK:     true,
		Status: http.StatusOK,
		Body: map[string]any{
			"refreshed":   result.Refreshed,
			"expires_at":  result.Credential.ExpiresAt,
			"has_access":  result.Credential.Valid(),
			"has_refresh": strings.TrimSpace(result.Credential.RefreshToken) != "",
		},
		Headers: map[string]string{},
	}, 0)
}

func parseArgs(args []string) (string, string, bool, bool) {
	if len(args) == 0 {
		return "", "", false, false
	}
	fs := flag.NewFlagSet("oauth", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	configPath := fs.String("config", "", "path to worker JSON config")
	force := fs.Bool("force", false, "force OAuth refresh")
	// A handshake only. The attempt journal is always consulted by Refresher;
	// this flag merely lets the control plane detect an older worker.
	_ = fs.Bool("attempt-guard", false, "handshake: this worker keeps the refresh attempt journal")
	if err := fs.Parse(args[1:]); err != nil {
		return "", "", false, false
	}
	if fs.NArg() != 0 || strings.TrimSpace(*configPath) == "" {
		return "", "", false, false
	}
	return args[0], *configPath, *force, true
}

func validateOperation(op string) error {
	switch op {
	case "refresh", "session-code", "exchange-code", "usage", "context", "profile", "models", "count-tokens", guardProbeOp:
		return nil
	default:
		return fmt.Errorf("unknown oauth operation %q", op)
	}
}

func isUnsupportedOperation(op string) bool {
	switch op {
	case "count-tokens":
		return true
	default:
		return false
	}
}

func unsupportedOperation(op string) responseEnvelope {
	return responseEnvelope{
		OK:     false,
		Status: unsupportedHTTPCode,
		Body: map[string]any{
			"error": map[string]string{
				"code":    "unsupported_capability",
				"message": fmt.Sprintf("oauth operation %q is not supported; inference is driven by the native Claude Code CLI", op),
			},
		},
		Headers: map[string]string{},
	}
}

const nativeReportOutputLimit = 8 << 20

// runNativeCLIReport runs one official Claude Code local slash command headlessly
// and returns its JSON report. /usage and /context are both answered by the CLI
// itself from its isolated credentials and egress: no OAuth token is attached by
// this Go command and no Anthropic API URL is constructed here.
func runNativeCLIReport(cfg config.Config, args []string, failCode, command string) (any, *responseEnvelope) {
	fail := func(status int, code, message string) (any, *responseEnvelope) {
		envelope := errorEnvelope(status, code, message)
		return nil, &envelope
	}
	executable := strings.TrimSpace(cfg.ClaudeExecutable)
	if executable == "" {
		return fail(0, "config_failed", "claude executable is not configured")
	}
	if !filepath.IsAbs(executable) {
		found, err := exec.LookPath(executable)
		if err != nil {
			return fail(0, "config_failed", "claude executable is unavailable")
		}
		executable = found
	}
	if err := os.MkdirAll(cfg.ClaudeConfigDir, 0o700); err != nil {
		return fail(0, "config_failed", "Claude config directory is unavailable")
	}
	if err := ensureOfficialCredentialAlias(cfg); err != nil {
		return fail(0, "credential_required", "Claude Code credentials are unavailable")
	}
	cmd := exec.Command(executable, args...)
	cmd.Dir = filepath.Dir(cfg.ClaudeConfigDir)
	cmd.Env = nativeCLIEnvironment(cfg)
	var body, diagnostics bytes.Buffer
	cmd.Stdout = &body
	cmd.Stderr = &diagnostics
	if err := cmd.Run(); err != nil {
		message := strings.TrimSpace(diagnostics.String())
		if message == "" {
			message = strings.TrimSpace(body.String())
		}
		if len(message) > 300 {
			message = message[len(message)-300:]
		}
		if message == "" {
			message = "Claude Code " + command + " failed"
		}
		return fail(http.StatusBadGateway, failCode, message)
	}
	if body.Len() == 0 || body.Len() > nativeReportOutputLimit {
		return fail(http.StatusBadGateway, failCode, "Claude Code returned an invalid "+command+" report")
	}
	var report any
	if err := json.Unmarshal(body.Bytes(), &report); err != nil {
		return fail(http.StatusBadGateway, failCode, "Claude Code returned non-JSON "+command+" output")
	}
	return report, nil
}

func cliReportEnvelope(report any) responseEnvelope {
	return responseEnvelope{
		OK:      true,
		Status:  http.StatusOK,
		Body:    map[string]any{"cli": report},
		Headers: map[string]string{},
	}
}

// runNativeUsage executes the official Claude Code CLI's local /usage command.
func runNativeUsage(cfg config.Config, stdout io.Writer) int {
	report, failure := runNativeCLIReport(cfg, []string{
		"-p", "/usage",
		"--output-format", "json",
		"--verbose",
		"--tools", "",
		"--strict-mcp-config",
		"--setting-sources", "",
		"--no-session-persistence",
	}, "native_cli_usage_failed", "/usage")
	if failure != nil {
		return writeAndReturn(stdout, *failure, 0)
	}
	return writeAndReturn(stdout, cliReportEnvelope(report), 0)
}

const maxContextInputBytes = 256 << 10

// A model id is passed as an argv value; requiring an alphanumeric first byte
// keeps it from ever being read as a flag.
var contextModelPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$`)

type contextInput struct {
	Model  string `json:"model"`
	System string `json:"system"`
}

func decodeContextInput(reader io.Reader) (contextInput, error) {
	var input contextInput
	if reader == nil {
		return input, nil
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxContextInputBytes+1))
	if err != nil || len(raw) > maxContextInputBytes {
		return input, errors.New("context input is invalid")
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return input, nil
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return input, errors.New("context input is invalid")
	}
	input.Model = strings.TrimSpace(input.Model)
	if input.Model != "" && !contextModelPattern.MatchString(input.Model) {
		return input, errors.New("context model is invalid")
	}
	return input, nil
}

// runNativeContext executes the official CLI's local /context command with the
// same launch settings the inference driver uses (permission mode, setting
// sources, model, appended caller system), so the report shows what a real
// request carries: the official system prompt, tools, skills and caller system.
func runNativeContext(cfg config.Config, stdin io.Reader, stdout io.Writer) int {
	input, err := decodeContextInput(stdin)
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(http.StatusBadRequest, "invalid_arguments", err.Error()), 0)
	}
	// The inference driver's launch (driver.startSession): none of Claude Code's
	// own tools, no MCP servers, no settings, hooks or CLAUDE.md.
	args := []string{
		"-p", "/context",
		"--output-format", "json",
		"--verbose",
		"--tools", "",
		"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`,
		"--setting-sources", "",
		"--permission-mode", "dontAsk",
		"--no-session-persistence",
	}
	if input.Model != "" {
		args = append(args, "--model", input.Model)
	}
	if input.System != "" {
		args = append(args, "--append-system-prompt", input.System)
	}
	report, failure := runNativeCLIReport(cfg, args, "native_cli_context_failed", "/context")
	if failure != nil {
		return writeAndReturn(stdout, *failure, 0)
	}
	return writeAndReturn(stdout, cliReportEnvelope(report), 0)
}

// runNativeProfile reads the account metadata Claude Code stores in its
// isolated `.claude.json`. It is intentionally a filesystem read: profile
// lookup must not become a second OAuth HTTP client.
func runNativeProfile(cfg config.Config, stdout io.Writer) int {
	configDir := strings.TrimSpace(cfg.ClaudeConfigDir)
	if configDir == "" {
		configDir = filepath.Dir(cfg.CredentialPath)
	}
	home := filepath.Dir(configDir)
	account := map[string]any{}
	found := false
	invalid := false
	for _, profilePath := range []string{filepath.Join(configDir, ".claude.json"), filepath.Join(home, ".claude.json")} {
		data, err := os.ReadFile(profilePath)
		if err != nil {
			continue
		}
		var profile map[string]any
		if json.Unmarshal(data, &profile) != nil {
			invalid = true
			continue
		}
		candidate, _ := profile["oauthAccount"].(map[string]any)
		if candidate == nil {
			continue
		}
		found = true
		for key, value := range candidate {
			if strings.TrimSpace(fmt.Sprint(value)) != "" {
				account[key] = value
			}
		}
	}
	if !found {
		if invalid {
			return writeAndReturn(stdout, errorEnvelope(http.StatusBadGateway, "profile_invalid", "Claude Code profile is invalid"), 0)
		}
		return writeAndReturn(stdout, errorEnvelope(http.StatusNotFound, "profile_unavailable", "Claude Code profile is not available"), 0)
	}
	return writeAndReturn(stdout, responseEnvelope{
		OK:      true,
		Status:  http.StatusOK,
		Body:    map[string]any{"oauthAccount": account},
		Headers: map[string]string{},
	}, 0)
}

// Claude Code reads the official dot-prefixed credential name.  The control
// plane keeps the worker-owned credentials.json as the single source of truth;
// create the relative alias when a native login has not already left a regular
// official file in place.  This is filesystem-only and never sends a token.
func ensureOfficialCredentialAlias(cfg config.Config) error {
	configDir := strings.TrimSpace(cfg.ClaudeConfigDir)
	credentialPath := strings.TrimSpace(cfg.CredentialPath)
	if configDir == "" || credentialPath == "" {
		return errors.New("credential paths are not configured")
	}
	official := filepath.Join(configDir, ".credentials.json")
	if _, err := os.Lstat(official); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	target, err := filepath.Rel(configDir, credentialPath)
	if err != nil {
		target = credentialPath
	}
	if err := os.Symlink(target, official); err != nil && !os.IsExist(err) {
		return err
	}
	return nil
}

// nativeCLIEnvironment gives the official executable the same isolated home,
// config directory and configured SOCKS5 egress as inference. It deliberately
// strips token/provider overrides inherited from the control plane.
func nativeCLIEnvironment(cfg config.Config) []string {
	configDir := strings.TrimSpace(cfg.ClaudeConfigDir)
	if configDir == "" {
		configDir = filepath.Dir(cfg.CredentialPath)
	}
	home := filepath.Dir(configDir)
	values := make([]string, 0, len(os.Environ())+8)
	for _, entry := range os.Environ() {
		key := entry
		if index := strings.IndexByte(entry, '='); index >= 0 {
			key = entry[:index]
		}
		upper := strings.ToUpper(key)
		safe := upper == "PATH" || upper == "LANG" || strings.HasPrefix(upper, "LC_") || upper == "TZ" || upper == "TERM" || upper == "TMPDIR"
		if safe {
			values = append(values, entry)
		}
	}
	values = append(values, "HOME="+home, "CLAUDE_CONFIG_DIR="+configDir)
	// The same quiet run the inference driver starts: no auto memory or git
	// status in the prompt, no claude.ai MCP servers, no updater.
	values = append(values,
		"DISABLE_AUTO_COMPACT=1", "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1", "CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1",
		"ENABLE_CLAUDEAI_MCP_SERVERS=0", "DISABLE_AUTOUPDATER=1", "DISABLE_ERROR_REPORTING=1",
	)
	// Console/API-key credentials are an official Claude Code authentication
	// mode as well.  Usage is still executed by the CLI, so expose the key to
	// that child exactly as the inference driver does; never put it on an OAuth
	// HTTP request or in the worker response.
	if credential, err := credential.NewStore(cfg.CredentialPath).Status(); err == nil && credential.IsAPIKey() {
		if apiKey := strings.TrimSpace(credential.Token()); apiKey != "" {
			values = append(values, "ANTHROPIC_API_KEY="+apiKey)
		}
	}
	if strings.TrimSpace(cfg.ProxyURL) != "" && !strings.EqualFold(strings.TrimSpace(cfg.EgressMode), "transparent") {
		values = append(values, "HTTP_PROXY="+cfg.ProxyURL, "HTTPS_PROXY="+cfg.ProxyURL, "ALL_PROXY="+cfg.ProxyURL)
	}
	return values
}

func oauthHTTPClient(cfg config.Config) (*http.Client, error) {
	if cfg.EgressMode == "transparent" {
		return oauthtransport.NewTransparentOAuthHTTPClient(requestTimeout)
	}
	return oauthtransport.NewOAuthHTTPClient(cfg.ProxyURL, cfg.ProxyRequired, requestTimeout)
}

func runExchangeCode(cfg config.Config, stdin io.Reader, stdout io.Writer) int {
	input, err := decodeExchangeCode(stdin)
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid exchange-code input"), 2)
	}
	client, err := oauthHTTPClient(cfg)
	if err != nil {
		code := classifyError(err)
		return writeAndReturn(stdout, errorEnvelope(0, code, errorMessage(code)), 0)
	}
	payload := map[string]string{
		"grant_type":    "authorization_code",
		"code":          input.Code,
		"client_id":     kinoauth.DefaultClientID,
		"code_verifier": input.CodeVerifier,
		"redirect_uri":  input.RedirectURI,
	}
	if input.State != "" {
		payload["state"] = input.State
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid exchange-code input"), 2)
	}
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.OAuthTokenURL, bytes.NewReader(body))
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "config_failed", errorMessage("config_failed")), 0)
	}
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", defaultTokenUA)
	response, err := client.Do(request)
	if err != nil {
		code := classifyError(fmt.Errorf("oauth refresh transport: %w", err))
		return writeAndReturn(stdout, errorEnvelope(0, code, errorMessage(code)), 0)
	}
	defer response.Body.Close()
	raw, readErr := io.ReadAll(io.LimitReader(response.Body, maxTokenResponse+1))
	if readErr != nil || len(raw) > maxTokenResponse {
		return writeAndReturn(stdout, errorEnvelope(response.StatusCode, "upstream_transport_error", errorMessage("upstream_transport_error")), 0)
	}
	var token map[string]any
	if err := json.Unmarshal(raw, &token); err != nil {
		return writeAndReturn(stdout, errorEnvelope(response.StatusCode, "oauth_exchange_failed", "OAuth token endpoint returned non-JSON"), 0)
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return writeAndReturn(stdout, responseEnvelope{
			OK:      false,
			Status:  response.StatusCode,
			Body:    token,
			Headers: safeHeaders(response.Header),
		}, 0)
	}
	accessToken, _ := token["access_token"].(string)
	if strings.TrimSpace(accessToken) == "" {
		return writeAndReturn(stdout, errorEnvelope(response.StatusCode, "oauth_exchange_failed", "OAuth token endpoint returned no access token"), 0)
	}
	credentialValue := normalizeExchangedCredential(token, input.RuntimeMode)
	return writeAndReturn(stdout, responseEnvelope{
		OK:         true,
		Status:     response.StatusCode,
		Body:       map[string]any{},
		Headers:    safeHeaders(response.Header),
		Credential: credentialValue,
	}, 0)
}

func decodeExchangeCode(reader io.Reader) (exchangeCodeInput, error) {
	var input exchangeCodeInput
	if reader == nil {
		return input, errors.New("exchange-code input is required")
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxBodyBytes+1))
	if err != nil || len(raw) == 0 || len(raw) > maxBodyBytes {
		return input, errors.New("exchange-code input is invalid")
	}
	if err := json.Unmarshal(raw, &input); err != nil {
		return input, err
	}
	input.Code = strings.TrimSpace(input.Code)
	input.CodeVerifier = strings.TrimSpace(input.CodeVerifier)
	input.State = strings.TrimSpace(input.State)
	input.RedirectURI = strings.TrimSpace(input.RedirectURI)
	input.RuntimeMode = strings.TrimSpace(input.RuntimeMode)
	if input.RedirectURI == "" {
		input.RedirectURI = defaultRedirectURI
	}
	if input.Code == "" || input.CodeVerifier == "" {
		return input, errors.New("exchange-code code and code_verifier are required")
	}
	return input, nil
}

func normalizeExchangedCredential(token map[string]any, runtimeMode string) map[string]any {
	credentialValue := make(map[string]any, len(token)+6)
	for key, value := range token {
		credentialValue[key] = value
	}
	if _, ok := credentialValue["token_type"]; !ok {
		credentialValue["token_type"] = "Bearer"
	}
	if _, ok := credentialValue["refresh_token"]; !ok {
		credentialValue["refresh_token"] = ""
	}
	if expires, ok := numberValue(token["expires_in"]); ok && expires > 0 {
		if _, exists := credentialValue["expires_at"]; !exists {
			credentialValue["expires_at"] = time.Now().Unix() + int64(expires)
		}
	}
	mode := strings.ToLower(strings.TrimSpace(runtimeMode))
	if mode == "setup-token" || mode == "setup_token" {
		credentialValue["type"] = credential.TypeSetupToken
		credentialValue["mode"] = "setup-token"
	} else {
		credentialValue["type"] = credential.TypeOAuth
		credentialValue["mode"] = "oauth"
	}
	return credentialValue
}

func numberValue(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case json.Number:
		parsed, err := typed.Float64()
		return parsed, err == nil
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	default:
		return 0, false
	}
}

func safeHeaders(headers http.Header) map[string]string {
	result := make(map[string]string)
	for key, values := range headers {
		lower := strings.ToLower(strings.TrimSpace(key))
		switch lower {
		case "set-cookie", "authorization", "x-api-key":
			continue
		}
		if len(values) > 0 {
			result[lower] = strings.Join(values, ", ")
		}
	}
	return result
}

func errorEnvelope(status int, code, message string) responseEnvelope {
	return responseEnvelope{
		OK:     false,
		Status: status,
		Body: map[string]any{
			"error": map[string]string{
				"code":    code,
				"message": message,
			},
		},
		Headers: map[string]string{},
	}
}

func classifyError(err error) string {
	if err == nil {
		return ""
	}
	var refreshErr *kinoauth.RefreshError
	if errors.As(err, &refreshErr) {
		switch refreshErr.Code {
		case "api_key_missing":
			return "credential_required"
		case kinoauth.CodeOutcomeUnknown:
			return kinoauth.CodeOutcomeUnknown
		}
		return "refresh_failed"
	}
	lower := strings.ToLower(err.Error())
	switch {
	case strings.Contains(lower, "proxy required"),
		strings.Contains(lower, "proxy is required"),
		strings.Contains(lower, "socks"):
		return "proxy_required"
	case strings.Contains(lower, "upstream transport"),
		strings.Contains(lower, "oauth refresh transport"):
		return "upstream_transport_error"
	case strings.Contains(lower, "credential"),
		strings.Contains(lower, "read credentials"),
		strings.Contains(lower, "decode credentials"),
		strings.Contains(lower, "access token"):
		return "credential_required"
	default:
		return "upstream_transport_error"
	}
}

// refreshErrorMessage keeps the upstream's verdict in the answer: a dead
// refresh token (invalid_grant) needs re-authorization, and the control plane
// only sees this envelope, not the attempt event that carried the code.
func refreshErrorMessage(code string, err error) string {
	message := errorMessage(code)
	var refreshErr *kinoauth.RefreshError
	if code == "refresh_failed" && errors.As(err, &refreshErr) {
		switch refreshErr.Code {
		case "invalid_grant", "invalid_refresh_token":
			return message + " (" + refreshErr.Code + ")"
		}
	}
	return message
}

func refreshErrorStatus(err error) int {
	var refreshErr *kinoauth.RefreshError
	if errors.As(err, &refreshErr) && refreshErr.Status >= 100 && refreshErr.Status <= 599 {
		return refreshErr.Status
	}
	return 0
}

func errorMessage(code string) string {
	switch code {
	case "config_failed":
		return "worker config failed"
	case "proxy_required":
		return "slot SOCKS5 is required"
	case "refresh_failed":
		return "OAuth refresh failed"
	case kinoauth.CodeOutcomeUnknown:
		return "an earlier OAuth refresh has no recorded result; re-authorize the slot"
	case "credential_required":
		return "credential is required"
	case "upstream_transport_error":
		return "upstream transport failed"
	default:
		return code
	}
}

func writeAndReturn(stdout io.Writer, response responseEnvelope, code int) int {
	if err := json.NewEncoder(stdout).Encode(response); err != nil {
		return 1
	}
	return code
}
