package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	defaultOAuthTokenURL = "https://platform.claude.com/v1/oauth/token"
	// DefaultFirstByteSecs allows 600s for Anthropic HTTP headers / first SSE event.
	// The overall request timeout defaults to zero: IdleTimeout bounds the
	// stream's idle time, not a wall-clock deadline on Do().
	DefaultFirstByteSecs      = 600
	DefaultIdleTimeoutSecs    = 180
	DefaultRequestTimeoutSecs = 0
)

type Config struct {
	VMID              string        `json:"vm_id"`
	SocketPath        string        `json:"socket_path"`
	CredentialPath    string        `json:"credential_path"`
	ClaudeExecutable  string        `json:"claude_executable"`
	ClaudeConfigDir   string        `json:"claude_config_dir"`
	ProxyURL          string        `json:"proxy_url"`
	ProxyRequired     bool          `json:"proxy_required"`
	EgressMode        string        `json:"egress_mode"`
	OAuthTokenURL     string        `json:"oauth_token_url"`
	InternalToken     string        `json:"internal_token"`
	RefreshSkew       time.Duration `json:"-"`
	RefreshSkewSecs   int           `json:"refresh_skew_seconds"`
	RequestTimeout    time.Duration `json:"-"`
	RequestTimeoutSec int           `json:"request_timeout_seconds"`
	FirstByteTimeout  time.Duration `json:"-"`
	FirstByteSecs     int           `json:"first_byte_timeout_seconds"`
	IdleTimeout       time.Duration `json:"-"`
	IdleTimeoutSecs   int           `json:"idle_timeout_seconds"`
	MaxRequestBytes   int64         `json:"max_request_bytes"`
	MaxResponseBytes  int64         `json:"max_response_bytes"`
	MaxEventBytes     int           `json:"max_event_bytes"`
	DeliveryMode      string        `json:"delivery_mode"`
	TestEndpoints     bool          `json:"test_endpoints"`
	RuntimeKind       string        `json:"runtime_kind"`
	OAuthUserAgent    string        `json:"oauth_user_agent"`
	CLIVersion        string        `json:"cli_version"`
	// Session policy, re-read while the worker runs (driver hot-reload): the
	// control plane rewrites worker.json when these settings change.
	DefaultCacheTTL    string `json:"default_cache_ttl"`        // "5m" | "1h"
	ThinkingDisplay    string `json:"thinking_display"`         // "summarized" | "passthrough"
	SessionIdleTTLSecs int    `json:"session_idle_ttl_seconds"` // stop idle CLI processes after this long
	LiveSessionsMax    int    `json:"live_sessions_max"`        // Claude Code processes one slot keeps
	// Models is an optional operator-provided catalog for the native CLI.
	// Claude Code does not expose a public model-list HTTP endpoint; keeping
	// the catalog in the worker config lets the control plane query the same
	// isolated slot without inventing an Anthropic HTTP hop.
	Models     []string `json:"models"`
	ConfigPath string   `json:"-"`
}

func Load(path string) (Config, error) {
	var cfg Config
	if strings.TrimSpace(path) == "" {
		return cfg, errors.New("worker config path is required")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return cfg, fmt.Errorf("read worker config: %w", err)
	}
	if err = json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("decode worker config: %w", err)
	}
	cfg.applyDefaults()
	if err = cfg.Validate(); err != nil {
		return cfg, err
	}
	cfg.ConfigPath = path
	return cfg, nil
}

func (c *Config) applyDefaults() {
	if c.SocketPath == "" {
		c.SocketPath = "/run/kin/worker.sock"
	}
	if c.CredentialPath == "" {
		c.CredentialPath = "/home/kincli/.claude/credentials.json"
	}
	if c.ClaudeConfigDir == "" {
		c.ClaudeConfigDir = filepath.Dir(c.CredentialPath)
	}
	if c.ClaudeExecutable == "" {
		c.ClaudeExecutable = strings.TrimSpace(os.Getenv("KIN_CLAUDE_EXECUTABLE"))
	}
	if c.ClaudeExecutable == "" {
		c.ClaudeExecutable = strings.TrimSpace(os.Getenv("CLAUDE_CODE_EXECUTABLE"))
	}
	if c.ClaudeExecutable == "" {
		c.ClaudeExecutable = "/usr/local/bin/claude"
	}
	if c.OAuthTokenURL == "" {
		c.OAuthTokenURL = defaultOAuthTokenURL
	}
	if c.RefreshSkewSecs <= 0 {
		c.RefreshSkewSecs = 300
	}
	if c.RequestTimeoutSec < 0 {
		c.RequestTimeoutSec = DefaultRequestTimeoutSecs
	}
	if c.FirstByteSecs <= 0 {
		c.FirstByteSecs = DefaultFirstByteSecs
	}
	if c.IdleTimeoutSecs <= 0 {
		c.IdleTimeoutSecs = DefaultIdleTimeoutSecs
	}
	if c.MaxRequestBytes <= 0 {
		c.MaxRequestBytes = 32 << 20
	}
	if c.MaxResponseBytes <= 0 {
		c.MaxResponseBytes = 64 << 20
	}
	if c.MaxEventBytes <= 0 {
		c.MaxEventBytes = 64 << 20
	}
	if c.DeliveryMode == "" {
		c.DeliveryMode = "realtime"
	}
	if strings.TrimSpace(c.RuntimeKind) == "" {
		c.RuntimeKind = "docker"
	}
	if len(c.Models) == 0 {
		if raw := strings.TrimSpace(os.Getenv("KIN_CLAUDE_MODELS")); raw != "" {
			for _, value := range strings.Split(raw, ",") {
				if value = strings.TrimSpace(value); value != "" {
					c.Models = append(c.Models, value)
				}
			}
		}
	}
	if len(c.Models) == 0 {
		c.Models = append([]string(nil), defaultModels...)
	}
	// Keep the worker response deterministic and free of duplicate ids.
	seen := make(map[string]struct{}, len(c.Models))
	models := c.Models[:0]
	for _, value := range c.Models {
		value = strings.TrimSpace(value)
		if value == "" {
			continue
		}
		if _, ok := seen[strings.ToLower(value)]; ok {
			continue
		}
		seen[strings.ToLower(value)] = struct{}{}
		models = append(models, value)
	}
	c.Models = models
	c.RefreshSkew = time.Duration(c.RefreshSkewSecs) * time.Second
	c.RequestTimeout = time.Duration(c.RequestTimeoutSec) * time.Second
	c.FirstByteTimeout = time.Duration(c.FirstByteSecs) * time.Second
	c.IdleTimeout = time.Duration(c.IdleTimeoutSecs) * time.Second
}

// Keep this list aligned with the public model policy. Operators can replace
// it with KIN_CLAUDE_MODELS or the JSON config when Claude Code gains a new
// model; the inference process still validates the selected id itself.
var defaultModels = []string{
	"claude-haiku-4-5-20251001",
	"claude-haiku-4-5",
	"claude-haiku-5-5",
	"claude-sonnet-4-5-20250929",
	"claude-sonnet-4-6",
	"claude-opus-4-6",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"claude-sonnet-5",
	"claude-sonnet-5-5",
	"claude-opus-5",
	"claude-opus-5-5",
	"auto",
}

func (c Config) Validate() error {
	if strings.TrimSpace(c.VMID) == "" {
		return errors.New("vm_id is required")
	}
	if !filepath.IsAbs(c.SocketPath) {
		return errors.New("socket_path must be absolute")
	}
	if !filepath.IsAbs(c.CredentialPath) {
		return errors.New("credential_path must be absolute")
	}
	if !filepath.IsAbs(c.ClaudeConfigDir) {
		return errors.New("claude_config_dir must be absolute")
	}
	if strings.TrimSpace(c.ClaudeExecutable) == "" {
		return errors.New("claude_executable is required")
	}
	if c.ProxyRequired && strings.TrimSpace(c.ProxyURL) == "" && strings.TrimSpace(c.EgressMode) != "transparent" {
		return errors.New("proxy_required but proxy_url is empty")
	}
	if c.ProxyURL != "" {
		u, err := url.Parse(c.ProxyURL)
		if err != nil {
			return fmt.Errorf("invalid proxy_url: %w", err)
		}
		if u.Scheme != "socks5" && u.Scheme != "socks5h" && u.Scheme != "http" {
			return fmt.Errorf("proxy_url scheme must be socks5, socks5h or http, got %q", u.Scheme)
		}
		if u.Hostname() == "" || (u.Port() == "" && u.Scheme != "http") {
			return errors.New("proxy_url requires host and port")
		}
	}
	if err := validateEndpoint(c.OAuthTokenURL, "platform.claude.com", c.TestEndpoints); err != nil {
		return fmt.Errorf("oauth_token_url: %w", err)
	}
	if c.DeliveryMode != "realtime" && c.DeliveryMode != "verified" {
		return fmt.Errorf("delivery_mode must be realtime or verified, got %q", c.DeliveryMode)
	}
	mode := strings.TrimSpace(c.EgressMode)
	if mode != "" && mode != "transparent" && mode != "socks" {
		return fmt.Errorf("egress_mode must be transparent or socks, got %q", c.EgressMode)
	}
	return nil
}

func validateEndpoint(raw, productionHost string, allowTest bool) error {
	u, err := url.Parse(raw)
	if err != nil {
		return err
	}
	if u.Scheme != "https" && !(allowTest && u.Scheme == "http") {
		return errors.New("endpoint must use https")
	}
	if !allowTest && !strings.EqualFold(u.Hostname(), productionHost) {
		return fmt.Errorf("endpoint host must be %s", productionHost)
	}
	return nil
}

func FromEnv() (Config, error) {
	cfg := Config{
		VMID:           os.Getenv("KIN_VM_ID"),
		SocketPath:     os.Getenv("KIN_WORKER_SOCKET"),
		CredentialPath: os.Getenv("KIN_CREDENTIAL_PATH"),
		ProxyURL:       os.Getenv("KIN_PROXY_URL"),
		ProxyRequired:  envBool("KIN_PROXY_REQUIRED", true),
		OAuthTokenURL:  os.Getenv("KIN_OAUTH_TOKEN_URL"),
		InternalToken:  os.Getenv("KIN_WORKER_INTERNAL_TOKEN"),
		DeliveryMode:   os.Getenv("KIN_STREAM_DELIVERY_MODE"),
		TestEndpoints:  envBool("KIN_WORKER_TEST_ENDPOINTS", false),
		RuntimeKind:    os.Getenv("KIN_RUNTIME_KIND"),
	}
	cfg.RefreshSkewSecs = envInt("KIN_REFRESH_SKEW_SECONDS", 300)
	cfg.RequestTimeoutSec = envInt("KIN_WORKER_REQUEST_TIMEOUT_SECONDS", DefaultRequestTimeoutSecs)
	cfg.FirstByteSecs = envInt("KIN_WORKER_FIRST_BYTE_SECONDS", DefaultFirstByteSecs)
	cfg.IdleTimeoutSecs = envInt("KIN_WORKER_IDLE_SECONDS", DefaultIdleTimeoutSecs)
	cfg.applyDefaults()
	return cfg, cfg.Validate()
}

func envBool(key string, fallback bool) bool {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.ParseBool(raw)
	if err != nil {
		return fallback
	}
	return value
}

func envInt(key string, fallback int) int {
	raw := strings.TrimSpace(os.Getenv(key))
	if raw == "" {
		return fallback
	}
	value, err := strconv.Atoi(raw)
	if err != nil {
		return fallback
	}
	return value
}
