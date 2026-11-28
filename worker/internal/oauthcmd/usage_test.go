package oauthcmd

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const usageTestAccount = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"

// usageFixture: a fake claude that answers `auth status` and `/usage`, and a
// .claude.json with the given cache. calls collects each invocation's argv.
func usageFixture(t *testing.T, cache map[string]any, loggedIn bool) (configPath, callsPath string) {
	t.Helper()
	dir := t.TempDir()
	configPath, _ = testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	configDir := filepath.Join(dir, "home", ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	profile := map[string]any{
		"oauthAccount": map[string]any{
			"accountUuid":      usageTestAccount,
			"emailAddress":     "slot@example.com",
			"organizationUuid": "11111111-2222-4333-8444-555555555555",
		},
	}
	if cache != nil {
		profile["cachedUsageUtilization"] = cache
	}
	data, _ := json.Marshal(profile)
	if err := os.WriteFile(filepath.Join(configDir, ".claude.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	callsPath = filepath.Join(dir, "calls")
	logged := "false"
	if loggedIn {
		logged = "true"
	}
	script := "#!/bin/sh\necho \"$*\" >> " + callsPath + "\n" +
		"if [ \"$1\" = auth ]; then printf '%s' '{\"loggedIn\":" + logged + ",\"authMethod\":\"claude.ai\",\"email\":\"slot@example.com\",\"orgId\":\"11111111-2222-4333-8444-555555555555\"}'; exit 0; fi\n" +
		"printf '%s' '{\"type\":\"result\",\"num_turns\":0,\"total_cost_usd\":0,\"result\":\"ok\"}'\n"
	cli := filepath.Join(dir, "claude")
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{"claude_executable": cli, "claude_config_dir": configDir})
	return configPath, callsPath
}

func runUsage(t *testing.T, configPath, input string) (responseEnvelope, map[string]any) {
	t.Helper()
	var output bytes.Buffer
	if code := Run([]string{"usage", "--config", configPath}, strings.NewReader(input), &output); code != 0 {
		t.Fatalf("exit = %d output = %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	return envelope, body
}

func readCalls(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(data)), "\n")
}

func freshCache(ageMs int64, account string) map[string]any {
	return map[string]any{
		"fetchedAtMs": time.Now().UnixMilli() - ageMs,
		"accountUuid": account,
		"utilization": map[string]any{"five_hour": map[string]any{"utilization": 12}},
	}
}

func TestUsageAnswersFromAFreshCacheOfTheLoggedInAccount(t *testing.T) {
	configPath, calls := usageFixture(t, freshCache(30_000, usageTestAccount), true)
	envelope, body := runUsage(t, configPath, `{"cache_max_age_ms":90000,"check_identity":true}`)
	if !envelope.OK || body["source"] != "local_cache" {
		t.Fatalf("envelope = %+v", envelope)
	}
	identity, _ := body["identity"].(map[string]any)
	if identity["account_uuid"] != usageTestAccount || body["fetched_at_ms"] == nil {
		t.Fatalf("body = %+v", body)
	}
	if got := readCalls(t, calls); len(got) != 0 {
		t.Fatalf("cache hit must not start the CLI, calls = %v", got)
	}
}

func TestUsageIgnoresStaleOrForeignCache(t *testing.T) {
	for name, cache := range map[string]map[string]any{
		"stale":   freshCache(10*60_000, usageTestAccount),
		"foreign": freshCache(1_000, "99999999-bbbb-4ccc-8ddd-eeeeeeeeeeee"),
		"future":  freshCache(-10*60_000, usageTestAccount),
	} {
		t.Run(name, func(t *testing.T) {
			configPath, calls := usageFixture(t, cache, true)
			_, body := runUsage(t, configPath, `{"cache_max_age_ms":90000,"check_identity":true}`)
			if body["source"] != "cli_usage" {
				t.Fatalf("body = %+v", body)
			}
			got := readCalls(t, calls)
			if len(got) != 2 || !strings.HasPrefix(got[0], "auth status") || !strings.HasPrefix(got[1], "-p /usage") {
				t.Fatalf("calls = %v", got)
			}
			auth, _ := body["auth"].(map[string]any)
			if auth["email"] != "slot@example.com" || auth["logged_in"] != true {
				t.Fatalf("auth = %+v", auth)
			}
		})
	}
}

func TestUsageWithoutInputKeepsTheOldPath(t *testing.T) {
	configPath, calls := usageFixture(t, freshCache(1_000, usageTestAccount), true)
	var output bytes.Buffer
	if code := Run([]string{"usage", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit = %d", code)
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	if body["source"] != "cli_usage" || body["auth"] != nil {
		t.Fatalf("body = %+v", body)
	}
	if got := readCalls(t, calls); len(got) != 1 || !strings.HasPrefix(got[0], "-p /usage") {
		t.Fatalf("calls = %v", got)
	}
}

func TestUsageFallsBackToUsageWhenAuthStatusSaysLoggedOut(t *testing.T) {
	// An expired access token reads as logged out; /usage refreshes it itself.
	configPath, calls := usageFixture(t, nil, false)
	envelope, body := runUsage(t, configPath, `{"check_identity":true}`)
	if !envelope.OK || body["source"] != "cli_usage" || body["auth_error"] != "not_logged_in" || body["auth"] != nil {
		t.Fatalf("envelope = %+v", envelope)
	}
	got := readCalls(t, calls)
	if len(got) != 2 || !strings.HasPrefix(got[1], "-p /usage") {
		t.Fatalf("calls = %v", got)
	}
}
