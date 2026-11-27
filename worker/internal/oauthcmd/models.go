package oauthcmd

// The account's model list, as Claude Code itself was told it.
//
// Claude Code asks Anthropic which models an account may use and keeps the
// answer beside its config: <config>/cache/model-catalog/
// <organizationUuid>-<first 12 hex of sha256(accountUuid)>-cc.json (version 2,
// catalog.config.models, with fetchedAt/staleAt). magpie reads the same file
// (yetone/magpie, internal/provider/claude_code_catalog.go, MIT). Nothing is
// asked of Anthropic here: when the file is missing or stale, the official CLI
// is run once on its local /usage command, which makes it fetch the catalog.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
)

type catalogModel struct {
	ID           string   `json:"id"`
	Name         string   `json:"name,omitempty"`
	Section      string   `json:"section,omitempty"`
	Billing      string   `json:"billing,omitempty"`
	MaxInput     int      `json:"max_input_tokens,omitempty"`
	MaxOutput    int      `json:"max_output_tokens,omitempty"`
	Efforts      []string `json:"effort_levels,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
}

type catalogFile struct {
	FetchedAt float64 `json:"fetchedAt"`
	StaleAt   float64 `json:"staleAt"`
	Catalog   *struct {
		Config *struct {
			Models []struct {
				ID      string `json:"id"`
				Name    string `json:"name"`
				Section string `json:"section"`
				Billing any    `json:"billing"`
				Runtime struct {
					MaxInput     int      `json:"max_input_tokens"`
					MaxOutput    int      `json:"max_output_tokens"`
					Efforts      []string `json:"effort_levels"`
					Capabilities []string `json:"capabilities"`
				} `json:"runtime"`
			} `json:"models"`
		} `json:"config"`
	} `json:"catalog"`
}

// profileAccount is the oauthAccount Claude Code keeps in .claude.json.
func profileAccount(configDir string) map[string]any {
	for _, path := range []string{filepath.Join(configDir, ".claude.json"), filepath.Join(filepath.Dir(configDir), ".claude.json")} {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		var profile map[string]any
		if json.Unmarshal(data, &profile) != nil {
			continue
		}
		if account, ok := profile["oauthAccount"].(map[string]any); ok {
			return account
		}
	}
	return nil
}

// catalogPath finds the account's catalog file: by its exact name when the
// profile names the account, else the newest one in the folder.
func catalogPath(configDir string, account map[string]any) string {
	dir := filepath.Join(configDir, "cache", "model-catalog")
	org := strings.TrimSpace(stringOf(account["organizationUuid"]))
	acct := strings.TrimSpace(stringOf(account["accountUuid"]))
	if org != "" && acct != "" {
		sum := sha256.Sum256([]byte(acct))
		exact := filepath.Join(dir, org+"-"+hex.EncodeToString(sum[:])[:12]+"-cc.json")
		if _, err := os.Stat(exact); err == nil {
			return exact
		}
	}
	matches, _ := filepath.Glob(filepath.Join(dir, "*-cc.json"))
	if org != "" {
		filtered := matches[:0]
		for _, match := range matches {
			if strings.HasPrefix(filepath.Base(match), org+"-") {
				filtered = append(filtered, match)
			}
		}
		matches = filtered
	}
	newest, newestAt := "", time.Time{}
	for _, match := range matches {
		if info, err := os.Stat(match); err == nil && info.ModTime().After(newestAt) {
			newest, newestAt = match, info.ModTime()
		}
	}
	return newest
}

func readCatalog(path string) (catalogFile, []catalogModel, bool) {
	var file catalogFile
	if path == "" {
		return file, nil, false
	}
	data, err := os.ReadFile(path)
	if err != nil || json.Unmarshal(data, &file) != nil || file.Catalog == nil || file.Catalog.Config == nil {
		return file, nil, false
	}
	models := make([]catalogModel, 0, len(file.Catalog.Config.Models))
	for _, m := range file.Catalog.Config.Models {
		id := strings.ToLower(strings.TrimSpace(m.ID))
		if !strings.HasPrefix(id, "claude-") {
			continue
		}
		models = append(models, catalogModel{
			ID: id, Name: strings.TrimSpace(m.Name), Section: m.Section, Billing: stringOf(m.Billing),
			MaxInput: m.Runtime.MaxInput, MaxOutput: m.Runtime.MaxOutput,
			Efforts: m.Runtime.Efforts, Capabilities: m.Runtime.Capabilities,
		})
	}
	return file, models, len(models) > 0
}

func stringOf(value any) string {
	if text, ok := value.(string); ok {
		return text
	}
	return ""
}

// runNativeModels answers the account's model list. force refreshes the
// catalog through the CLI even when it is still fresh.
func runNativeModels(cfg config.Config, force bool, stdout io.Writer) int {
	configDir := strings.TrimSpace(cfg.ClaudeConfigDir)
	if configDir == "" {
		configDir = filepath.Dir(cfg.CredentialPath)
	}
	account := profileAccount(configDir)
	file, models, ok := readCatalog(catalogPath(configDir, account))
	nowMs := float64(time.Now().UnixMilli())
	refreshed := false
	if force || !ok || (file.StaleAt > 0 && nowMs >= file.StaleAt) {
		// The official CLI fetches the catalog for the account as it starts;
		// /usage is its cheapest local command (no model request).
		if _, failure := runNativeCLIReport(cfg, []string{
			"-p", "/usage", "--output-format", "json", "--verbose", "--tools", "",
			"--strict-mcp-config", "--setting-sources", "", "--no-session-persistence",
		}, "native_cli_models_failed", "/usage"); failure != nil && !ok {
			return writeAndReturn(stdout, *failure, 0)
		}
		account = profileAccount(configDir)
		if next, nextModels, nextOK := readCatalog(catalogPath(configDir, account)); nextOK {
			file, models, ok, refreshed = next, nextModels, true, true
		}
	}
	if !ok {
		return writeAndReturn(stdout, errorEnvelope(http.StatusNotFound, "model_catalog_missing", "Claude Code has no model catalog for this account yet"), 0)
	}
	sort.SliceStable(models, func(i, j int) bool {
		// main (the /model picker's first page) before overflow
		return models[i].Section == "main" && models[j].Section != "main"
	})
	extraUsage, _ := account["hasExtraUsageEnabled"].(bool)
	return writeAndReturn(stdout, responseEnvelope{
		OK:     true,
		Status: http.StatusOK,
		Body: map[string]any{
			"models":              models,
			"fetched_at":          int64(file.FetchedAt),
			"stale_at":            int64(file.StaleAt),
			"refreshed":           refreshed,
			"extra_usage_enabled": extraUsage,
			"organization_uuid":   stringOf(account["organizationUuid"]),
			"account_uuid":        stringOf(account["accountUuid"]),
		},
		Headers: map[string]string{},
	}, 0)
}
