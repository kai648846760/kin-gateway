package driver

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func idleSession(key string, used time.Time) *cliSession {
	session := &cliSession{key: key, done: make(chan struct{}), stopSignal: make(chan struct{})}
	close(session.done)
	session.lastUsed = used
	return session
}

// A process placed or launched for a request is that request's until its turn
// ends: another request's launch neither supersedes nor evicts it meanwhile
// (prod: bursts of one conversation on different models stopped each other's
// process, "Codex session stopped").
func TestAReservedProcessIsNeitherSupersededNorEvicted(t *testing.T) {
	server := &Server{sessions: map[string]*cliSession{}, active: map[string]context.CancelFunc{}}
	server.policyMu.Lock()
	server.policy = workerPolicy{maxLive: 1, idleTTL: time.Minute}
	server.policyMu.Unlock()
	placed := idleSession("conv", time.Now().Add(-time.Hour))
	placed.reserve()
	server.sessions["conv\x00a"] = placed
	if !placed.busy() {
		t.Fatal("a reserved process is busy")
	}
	old := agentSeatWait
	agentSeatWait = 0
	defer func() { agentSeatWait = old }()
	_, err := server.launch(context.Background(), "conv", sessionOptions{agent: "codex"}, false)
	var busy *busyError
	if !errors.As(err, &busy) {
		t.Fatalf("the slot's one seat is held: err=%v", err)
	}
	if server.sessions["conv\x00a"] != placed {
		t.Fatal("the reserved process was let go")
	}
	placed.release()
	if placed.busy() {
		t.Fatal("released, it is idle again")
	}
}

func TestAnAgentRequestWaitsForASeat(t *testing.T) {
	server := &Server{sessions: map[string]*cliSession{}, active: map[string]context.CancelFunc{}}
	server.policyMu.Lock()
	server.policy = workerPolicy{maxLive: 1, idleTTL: time.Minute}
	server.policyMu.Unlock()
	old := agentSeatWait
	agentSeatWait = 2 * time.Second
	defer func() { agentSeatWait = old }()
	t.Setenv("KIN_CODEX_BIN", filepath.Join(t.TempDir(), "no-codex"))

	inTurn := idleSession("other", time.Now())
	inTurn.reserve()
	server.sessions["other\x00a"] = inTurn
	go func() {
		time.Sleep(300 * time.Millisecond)
		inTurn.release()
	}()
	started := time.Now()
	_, err := server.launch(context.Background(), "conv", sessionOptions{agent: "codex"}, false)
	var busy *busyError
	if errors.As(err, &busy) {
		t.Fatalf("the seat freed within the wait: %v", err)
	}
	if waited := time.Since(started); waited < 250*time.Millisecond {
		t.Fatalf("launched without waiting (%s)", waited)
	}
	if _, ok := server.sessions["other\x00a"]; ok {
		t.Fatal("the process whose turn ended makes room")
	}

	// a caller gone stops the wait
	held := idleSession("other", time.Now())
	held.reserve()
	server.sessions["other\x00b"] = held
	ctx, cancel := context.WithCancel(context.Background())
	go func() { time.Sleep(100 * time.Millisecond); cancel() }()
	if _, err := server.launch(ctx, "conv", sessionOptions{agent: "codex"}, false); !errors.Is(err, context.Canceled) {
		t.Fatalf("err=%v", err)
	}
	// Claude Code's own requests do not wait: the control plane has seats for them
	started = time.Now()
	if _, err := server.launch(context.Background(), "conv", sessionOptions{}, false); !errors.As(err, &busy) || time.Since(started) > time.Second {
		t.Fatalf("err=%v after %s", err, time.Since(started))
	}
}

func TestCodexRunsAsItsNativeBinary(t *testing.T) {
	pkg, triple := codexPlatform()
	if pkg == "" {
		t.Skip("no Codex build for " + runtime.GOOS + "/" + runtime.GOARCH)
	}
	dir := t.TempDir()
	root := filepath.Join(dir, "lib", "node_modules", "@openai", "codex")
	launcher := filepath.Join(root, "bin", "codex.js")
	native := filepath.Join(root, "node_modules", "@openai", pkg, "vendor", triple, "bin", "codex")
	for _, f := range []string{launcher, native} {
		if err := os.MkdirAll(filepath.Dir(f), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(f, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	bin := filepath.Join(dir, "bin", "codex")
	if err := os.MkdirAll(filepath.Dir(bin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("../lib/node_modules/@openai/codex/bin/codex.js", bin); err != nil {
		t.Fatal(err)
	}
	got, env := codexNative(bin)
	realRoot, _ := filepath.EvalSymlinks(root)
	if want, _ := filepath.EvalSymlinks(native); got != want {
		t.Fatalf("native=%q want %q", got, want)
	}
	if len(env) != 2 || env[0] != "CODEX_MANAGED_PACKAGE_ROOT="+realRoot || env[1] != "CODEX_MANAGED_BY_NPM=1" {
		t.Fatalf("env=%v", env)
	}
	// a native binary given as it is stays as it is
	if got, _ := codexNative(native); got != "" {
		t.Fatalf("got %q", got)
	}
}
