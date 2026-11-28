package oauthcmd

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

// Usage query, cheapest source first:
//
//  1. The CLI's own cache (`cachedUsageUtilization` in .claude.json). Claude Code
//     writes it whenever it fetches usage itself; it is used only when it is fresh
//     enough for the caller and was fetched for the account the CLI is logged into.
//  2. `claude auth status` (local, ~0.3 s) to confirm who the CLI is logged in as,
//     then the official `/usage` local command, as before.
//
// Both paths stay local to the official CLI: this command never puts an OAuth
// token on an HTTP request for usage. The control plane compares the identity
// with the slot's record and checks that the /usage run used no model turn.

const (
	usageInputLimit   = 4 << 10
	authStatusLimit   = 64 << 10
	authStatusTimeout = 20 * time.Second
	// A cache stamped further in the future than this is ignored (clock skew).
	usageCacheFutureSkewMs = 60_000
)

type usageInput struct {
	// 0 = never answer from the CLI's cache (explicit user queries want a fresh read).
	CacheMaxAgeMs int64 `json:"cache_max_age_ms"`
	CheckIdentity bool  `json:"check_identity"`
}

type localAccount struct {
	AccountUUID      string
	Email            string
	OrgUUID          string
	Cache            map[string]any
	CacheAccountUUID string
	CacheFetchedAtMs int64
}

func decodeUsageInput(reader io.Reader) usageInput {
	var input usageInput
	if reader == nil {
		return input
	}
	raw, err := io.ReadAll(io.LimitReader(reader, usageInputLimit+1))
	if err != nil || len(raw) > usageInputLimit || len(bytes.TrimSpace(raw)) == 0 {
		return input
	}
	if json.Unmarshal(raw, &input) != nil {
		return usageInput{}
	}
	if input.CacheMaxAgeMs < 0 {
		input.CacheMaxAgeMs = 0
	}
	return input
}

func profilePaths(cfg config.Config) []string {
	configDir := strings.TrimSpace(cfg.ClaudeConfigDir)
	if configDir == "" {
		configDir = filepath.Dir(cfg.CredentialPath)
	}
	return []string{filepath.Join(configDir, ".claude.json"), filepath.Join(filepath.Dir(configDir), ".claude.json")}
}

// readLocalAccount reads the identity and usage cache Claude Code persisted.
func readLocalAccount(cfg config.Config) localAccount {
	var out localAccount
	for _, path := range profilePaths(cfg) {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var profile map[string]any
		if json.Unmarshal(data, &profile) != nil {
			continue
		}
		if account, ok := profile["oauthAccount"].(map[string]any); ok && out.AccountUUID == "" {
			out.AccountUUID = stringField(account, "accountUuid")
			out.Email = stringField(account, "emailAddress")
			out.OrgUUID = stringField(account, "organizationUuid")
		}
		if cached, ok := profile["cachedUsageUtilization"].(map[string]any); ok && out.Cache == nil {
			if utilization, ok := cached["utilization"].(map[string]any); ok {
				out.Cache = utilization
				out.CacheAccountUUID = stringField(cached, "accountUuid")
				if at, ok := numberValue(cached["fetchedAtMs"]); ok {
					out.CacheFetchedAtMs = int64(at)
				}
			}
		}
	}
	return out
}

func stringField(values map[string]any, key string) string {
	value, _ := values[key].(string)
	return strings.TrimSpace(value)
}

// cacheUsable: fresh for the caller and fetched for the logged-in account.
func (a localAccount) cacheUsable(now, maxAgeMs int64) bool {
	if maxAgeMs <= 0 || a.Cache == nil || a.CacheFetchedAtMs <= 0 {
		return false
	}
	if a.AccountUUID == "" || !strings.EqualFold(a.AccountUUID, a.CacheAccountUUID) {
		return false
	}
	age := now - a.CacheFetchedAtMs
	return age <= maxAgeMs && age >= -usageCacheFutureSkewMs
}

func (a localAccount) identity() map[string]any {
	out := map[string]any{}
	if a.AccountUUID != "" {
		out["account_uuid"] = a.AccountUUID
	}
	if a.Email != "" {
		out["email"] = a.Email
	}
	if a.OrgUUID != "" {
		out["org_uuid"] = a.OrgUUID
	}
	return out
}

// runAuthStatus asks the CLI who it is logged in as (`claude auth status`, local).
func runAuthStatus(cfg config.Config) (map[string]any, error) {
	executable := strings.TrimSpace(cfg.ClaudeExecutable)
	if executable == "" {
		return nil, fmt.Errorf("claude executable is not configured")
	}
	if err := ensureOfficialCredentialAlias(cfg); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), authStatusTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, executable, "auth", "status", "--json")
	cmd.Dir = filepath.Dir(cfg.ClaudeConfigDir)
	cmd.Env = nativeCLIEnvironment(cfg)
	var body bytes.Buffer
	cmd.Stdout = &body
	cmd.Stderr = io.Discard
	// `auth status` exits non-zero when logged out but still prints the JSON.
	runErr := cmd.Run()
	if body.Len() == 0 || body.Len() > authStatusLimit {
		if runErr != nil {
			return nil, runErr
		}
		return nil, fmt.Errorf("claude auth status returned no report")
	}
	var report map[string]any
	if err := json.Unmarshal(body.Bytes(), &report); err != nil {
		return nil, fmt.Errorf("claude auth status returned non-JSON output")
	}
	out := map[string]any{"logged_in": report["loggedIn"] == true}
	for from, to := range map[string]string{"email": "email", "orgId": "org_uuid", "authMethod": "auth_method", "orgName": "org_name"} {
		if value := stringField(report, from); value != "" {
			out[to] = value
		}
	}
	return out, nil
}

func runNativeUsage(cfg config.Config, stdin io.Reader, stdout io.Writer) int {
	input := decodeUsageInput(stdin)
	local := readLocalAccount(cfg)
	if local.cacheUsable(time.Now().UnixMilli(), input.CacheMaxAgeMs) {
		return writeAndReturn(stdout, responseEnvelope{
			OK:     true,
			Status: http.StatusOK,
			Body: map[string]any{
				"cli":           local.Cache,
				"source":        "local_cache",
				"fetched_at_ms": local.CacheFetchedAtMs,
				"identity":      local.identity(),
			},
			Headers: map[string]string{},
		}, 0)
	}

	var auth map[string]any
	authError := ""
	if input.CheckIdentity {
		status, err := runAuthStatus(cfg)
		switch {
		case err != nil:
			// Best effort: an older CLI without `auth status` still gets its /usage.
			authError = "auth_status_unavailable"
		case status["logged_in"] != true:
			// `auth status` does not refresh: an idle slot whose access token has
			// expired reads as logged out, while /usage refreshes it the way it
			// always has. Fall back to the original path instead of failing.
			authError = "not_logged_in"
		default:
			auth = status
		}
	}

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
	// Re-read after the run: /usage refreshes the cache for the account it used.
	after := readLocalAccount(cfg)
	identity := after.identity()
	if after.CacheAccountUUID != "" {
		identity["usage_account_uuid"] = after.CacheAccountUUID
	}
	body := map[string]any{"cli": report, "source": "cli_usage", "identity": identity}
	if auth != nil {
		body["auth"] = auth
	}
	if authError != "" {
		body["auth_error"] = authError
	}
	return writeAndReturn(stdout, responseEnvelope{OK: true, Status: http.StatusOK, Body: body, Headers: map[string]string{}}, 0)
}
