package oauthcmd

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// writeCatalog writes a Claude Code 2.1.330-shaped model catalog for the
// account named in .claude.json.
func writeCatalog(t *testing.T, configDir string, staleAt int64, ids ...string) string {
	t.Helper()
	org, acct := "66666666-7777-4888-8999-aaaaaaaaaaaa", "11111111-2222-4333-8444-555555555555"
	profile := map[string]any{"oauthAccount": map[string]any{"organizationUuid": org, "accountUuid": acct, "hasExtraUsageEnabled": false}}
	data, _ := json.Marshal(profile)
	if err := os.WriteFile(filepath.Join(configDir, ".claude.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	models := []any{}
	for index, id := range ids {
		section := "overflow"
		if index == 0 {
			section = "main"
		}
		model := map[string]any{"id": id, "name": strings.ToUpper(id[7:8]) + id[8:], "section": section,
			"runtime": map[string]any{"max_input_tokens": 1000000, "max_output_tokens": 128000, "effort_levels": []string{"low", "high"}, "capabilities": []string{"web_search"}}}
		if strings.Contains(id, "fable") {
			model["billing"] = "usage_credits"
		}
		models = append(models, model)
	}
	file, _ := json.Marshal(map[string]any{"version": 2, "fetchedAt": time.Now().UnixMilli(), "staleAt": staleAt,
		"catalog": map[string]any{"surface": "cc", "config": map[string]any{"models": models}}})
	dir := filepath.Join(configDir, "cache", "model-catalog")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(acct))
	path := filepath.Join(dir, org+"-"+hex.EncodeToString(sum[:])[:12]+"-cc.json")
	if err := os.WriteFile(path, file, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func modelsConfig(t *testing.T, cli string) (string, string) {
	t.Helper()
	dir := t.TempDir()
	configPath, _ := testConfig(t, "https://platform.claude.com", "https://platform.claude.com/v1/oauth/token", nil)
	cliPath := filepath.Join(dir, "claude")
	if err := os.WriteFile(cliPath, []byte(cli), 0o700); err != nil {
		t.Fatal(err)
	}
	configDir := filepath.Join(dir, "claude-home", ".claude")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	updateConfig(t, configPath, map[string]any{"claude_executable": cliPath, "claude_config_dir": configDir})
	return configPath, configDir
}

func runModels(t *testing.T, configPath string) (responseEnvelope, map[string]any) {
	t.Helper()
	var output bytes.Buffer
	if code := Run([]string{"models", "--config", configPath}, nil, &output); code != 0 {
		t.Fatalf("exit %d: %s", code, output.String())
	}
	var envelope responseEnvelope
	decodeOutput(t, &output, &envelope)
	body, _ := envelope.Body.(map[string]any)
	return envelope, body
}

func TestModelsReadsTheAccountCatalogWithoutRunningTheCLI(t *testing.T) {
	configPath, configDir := modelsConfig(t, "#!/bin/sh\necho ran >> \"$CLAUDE_CONFIG_DIR/cli-runs\"\nprintf '[]'\n")
	writeCatalog(t, configDir, time.Now().Add(time.Hour).UnixMilli(), "claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2")
	envelope, body := runModels(t, configPath)
	if !envelope.OK || envelope.Status != http.StatusOK {
		t.Fatalf("envelope=%+v", envelope)
	}
	models, _ := body["models"].([]any)
	if len(models) != 3 || models[0].(map[string]any)["id"] != "claude-opus-5-5" || models[0].(map[string]any)["section"] != "main" {
		t.Fatalf("models=%v", body["models"])
	}
	if models[2].(map[string]any)["billing"] != "usage_credits" || body["extra_usage_enabled"] != false || body["refreshed"] != false {
		t.Fatalf("body=%v", body)
	}
	if _, err := os.Stat(filepath.Join(configDir, "cli-runs")); err == nil {
		t.Fatal("a fresh catalog must be read without running Claude Code")
	}
}

func TestModelsRefreshesAStaleCatalogThroughTheCLI(t *testing.T) {
	// The fake CLI stands in for Claude Code fetching the catalog at start.
	cli := `#!/bin/sh
echo ran >> "$CLAUDE_CONFIG_DIR/cli-runs"
f=$(ls "$CLAUDE_CONFIG_DIR"/cache/model-catalog/*-cc.json)
sed -i.bak 's/claude-sonnet-4-6/claude-opus-6/' "$f"
printf '[]'
`
	configPath, configDir := modelsConfig(t, cli)
	writeCatalog(t, configDir, time.Now().Add(-time.Minute).UnixMilli(), "claude-opus-5-5", "claude-sonnet-4-6")
	envelope, body := runModels(t, configPath)
	if !envelope.OK {
		t.Fatalf("envelope=%+v", envelope)
	}
	data, _ := json.Marshal(body["models"])
	if !strings.Contains(string(data), "claude-opus-6") || strings.Contains(string(data), "claude-sonnet-4-6") || body["refreshed"] != true {
		t.Fatalf("stale catalog not refreshed: %s %v", data, body["refreshed"])
	}
}

func TestModelsWithoutAnyCatalogIsNotFound(t *testing.T) {
	configPath, _ := modelsConfig(t, "#!/bin/sh\nprintf '[]'\n")
	envelope, body := runModels(t, configPath)
	if envelope.OK || envelope.Status != http.StatusNotFound {
		t.Fatalf("envelope=%+v body=%v", envelope, body)
	}
}
