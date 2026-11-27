package driver

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
	"github.com/kai648846760/kin-gateway/worker/internal/credential"
)

func TestCacheTTLReachesClaudeCode(t *testing.T) {
	cfg := config.Config{ClaudeConfigDir: t.TempDir()}
	has := func(env []string, want string) bool {
		for _, entry := range env {
			if entry == want {
				return true
			}
		}
		return false
	}
	if env := cliEnvironment(cfg, credential.Credential{}, "5m"); !has(env, "CLAUDE_CODE_PROMPT_CACHE_TTL=5m") {
		t.Fatalf("5m not passed: %v", env)
	}
	if env := cliEnvironment(cfg, credential.Credential{}, "1h"); !has(env, "CLAUDE_CODE_PROMPT_CACHE_TTL=1h") {
		t.Fatalf("1h not passed")
	}
	for _, entry := range cliEnvironment(cfg, credential.Credential{}, "") {
		if strings.HasPrefix(entry, "CLAUDE_CODE_PROMPT_CACHE_TTL=") {
			t.Fatalf("no TTL set must leave Claude Code's default, got %s", entry)
		}
	}
}

func TestPolicyHotReloadsFromWorkerJSON(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "worker.json")
	write := func(body map[string]any) {
		data, _ := json.Marshal(body)
		if err := os.WriteFile(path, data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	base := map[string]any{"vm_id": "vm-1", "claude_executable": "/bin/true", "credential_path": filepath.Join(dir, "c.json"), "socket_path": filepath.Join(dir, "w.sock")}
	write(base)
	cfg, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if got := s.maxLive(); got != defaultMaxLiveSessions {
		t.Fatalf("default cap %d", got)
	}
	next := map[string]any{}
	for k, v := range base {
		next[k] = v
	}
	next["default_cache_ttl"] = "5m"
	next["live_sessions_max"] = 7
	next["session_idle_ttl_seconds"] = 60
	next["thinking_display"] = "passthrough"
	write(next)
	later := time.Now().Add(2 * time.Second)
	_ = os.Chtimes(path, later, later)
	s.reloadPolicy()
	p := s.currentPolicy()
	if p.cacheTTL != "5m" || p.maxLive != 7 || p.idleTTL != time.Minute || p.thinkingDisplay != "passthrough" {
		t.Fatalf("policy not reloaded: %+v", p)
	}
	// A broken file keeps the last good policy.
	if err := os.WriteFile(path, []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	evenLater := time.Now().Add(4 * time.Second)
	_ = os.Chtimes(path, evenLater, evenLater)
	s.reloadPolicy()
	if s.maxLive() != 7 {
		t.Fatalf("broken worker.json must keep the last policy")
	}
}

func TestReapIdleStopsOnlyIdleSessions(t *testing.T) {
	s := &Server{sessions: map[string]*cliSession{}, policy: workerPolicy{idleTTL: time.Minute, maxLive: 4}}
	now := time.Now()
	mk := func(last time.Time, awaiting bool) *cliSession {
		done := make(chan struct{})
		close(done)
		return &cliSession{lastUsed: last, awaitingTools: awaiting, done: done, stopSignal: make(chan struct{})}
	}
	s.sessions["old"] = mk(now.Add(-2*time.Minute), false)
	s.sessions["fresh"] = mk(now.Add(-10*time.Second), false)
	s.sessions["parked"] = mk(now.Add(-2*time.Minute), true)
	s.reapIdle(now)
	if _, ok := s.sessions["old"]; ok {
		t.Fatal("idle session not reaped")
	}
	if _, ok := s.sessions["fresh"]; !ok {
		t.Fatal("recent session reaped")
	}
	if _, ok := s.sessions["parked"]; !ok {
		t.Fatal("a session waiting on caller tools must never be reaped")
	}
}

func TestRateLimitEventBecomesAnthropicHeaders(t *testing.T) {
	info := map[string]any{
		"status": "allowed", "resetsAt": float64(1795825200), "rateLimitType": "five_hour",
		"overageStatus": "rejected", "overageDisabledReason": "org_level_disabled",
		"unifiedWindows": map[string]any{
			"five_hour": map[string]any{"utilization": 0.04, "resetsAt": float64(1795825200), "status": "allowed"},
			"seven_day": map[string]any{"utilization": 0.37, "resetsAt": float64(1796274000), "status": "allowed"},
		},
	}
	h := rateLimitHeaders(info)
	want := map[string]string{
		"anthropic-ratelimit-unified-5h-utilization": "0.04",
		"anthropic-ratelimit-unified-5h-reset":       "1795825200",
		"anthropic-ratelimit-unified-5h-status":      "allowed",
		"anthropic-ratelimit-unified-7d-utilization": "0.37",
		"anthropic-ratelimit-unified-7d-reset":       "1796274000",
		"anthropic-ratelimit-unified-status":         "allowed",
		"anthropic-ratelimit-unified-overage-status": "rejected",
	}
	for k, v := range want {
		if h[k] != v {
			t.Fatalf("%s=%q want %q (all=%v)", k, h[k], v, h)
		}
	}
	if rateLimitHeaders(nil) != nil {
		t.Fatal("no info must give no headers")
	}
}
