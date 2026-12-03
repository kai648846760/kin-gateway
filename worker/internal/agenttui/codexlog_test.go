//go:build darwin || linux

package agenttui

import (
	"database/sql"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const (
	codexThread      = "00000000-0000-7000-8000-00000000c0de"
	codexOtherThread = "00000000-0000-7000-8000-0000000000aa"
)

// codexLogDB is a Codex log database as codex-cli 0.172 keeps it (WAL mode,
// held open by its writer).
func codexLogDB(t *testing.T, home string) func(thread, body string, ts int64) {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(home, "logs_2.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	db.SetMaxOpenConns(1)
	for _, q := range []string{
		`PRAGMA journal_mode=WAL`,
		`CREATE TABLE logs (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ts_nanos INTEGER NOT NULL,
			level TEXT NOT NULL, target TEXT NOT NULL, feedback_log_body TEXT, module_path TEXT, file TEXT, line INTEGER,
			thread_id TEXT, process_uuid TEXT, estimated_bytes INTEGER NOT NULL DEFAULT 0)`,
		`CREATE INDEX idx_logs_thread_id ON logs(thread_id)`,
	} {
		if _, err := db.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	return func(thread, body string, ts int64) {
		t.Helper()
		target := codexRetryTarget
		if !strings.Contains(body, "retrying sampling request") {
			target = "codex_core::session"
		}
		if _, err := db.Exec(`INSERT INTO logs (ts, ts_nanos, level, target, feedback_log_body, thread_id) VALUES (?, 0, 'WARN', ?, ?, ?)`,
			ts, target, body, thread); err != nil {
			t.Fatal(err)
		}
	}
}

func retryRow(thread, delay, why string) string {
	return "session_loop{thread_id=" + thread + "}:run_sampling_request{turn_id=t model=gpt-x cwd=/w}:handle_response_stream_error{request=Sampling}: " +
		"stream disconnected - retrying sampling request (1/5 in " + delay + ")... turn_id=t retries=1 max_retries=5 sampling_error=" + why
}

// codexAt is a Codex session in a workdir whose rollout names thread.
func codexAt(t *testing.T, home, thread string) (*codex, turnMark) {
	t.Helper()
	work := filepath.Join(home, "w", "codex-aaaa")
	c := &codex{home: home}
	if err := c.prepare(Spec{Workdir: work}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.cleanup)
	m := c.mark("hello")
	writeFile(t, filepath.Join(home, "sessions", "2026", "12", "03", "rollout-1-"+thread+".jsonl"),
		`{"type":"session_meta","payload":{"id":"`+thread+`","cwd":"`+work+`"}}`+"\n"+
			`{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"hello"}]}}`+"\n")
	if c.fileFor(m) == "" {
		t.Fatal("the session's rollout")
	}
	return c, m
}

// Codex hides its first retry over WebSocket from the screen and waits out
// the model's capacity for minutes: the turn ends with 529 as soon as the
// retry is in Codex's log.
func TestCodexsFirstRetryAtCapacityEndsTheTurnWith529(t *testing.T) {
	old := codexLogEvery
	codexLogEvery = 0
	defer func() { codexLogEvery = old }()
	home := t.TempDir()
	logRow := codexLogDB(t, home)
	now := time.Now().Unix()
	capacity := "Selected model is at capacity. Please try a different model."
	// an earlier turn of the session
	logRow(codexThread, retryRow(codexThread, "346.99030072s", capacity), now-90)
	c, _ := codexAt(t, home, codexThread)
	working := codexScreen("Working (12s • esc to interrupt)")
	if err := c.guard(working); err != nil {
		t.Fatalf("an earlier turn's retry is not this one's: %v", err)
	}
	// another session's, and other words of this one's
	logRow(codexOtherThread, retryRow(codexOtherThread, "346.99030072s", capacity), now)
	logRow(codexThread, "session_loop{thread_id="+codexThread+"}: model at capacity, said in passing", now)
	// a dropped stream Codex retries at once
	logRow(codexThread, retryRow(codexThread, "199ms", "stream disconnected before completion: WebSocket protocol error: Connection reset without closing handshake"), now)
	if err := c.guard(working); err != nil {
		t.Fatalf("not this session's, or a quick retry: %v", err)
	}
	logRow(codexThread, retryRow(codexThread, "346.99030072s", capacity), now)
	err := c.guard(working)
	if statusOf(err) != 529 || codeOf(err) != "overloaded_error" || !strings.Contains(err.Error(), "capacity") || !strings.Contains(err.Error(), "5m47s") {
		t.Fatalf("err=%v status=%d", err, statusOf(err))
	}
}

func TestCodexsLoggedRetryForALimitOrALongWait(t *testing.T) {
	old := codexLogEvery
	codexLogEvery = 0
	defer func() { codexLogEvery = old }()
	cases := []struct {
		delay, why string
		status     int
	}{
		{"31.999144796s", "exceeded retry limit, last status: 429 Too Many Requests", 429},
		{"95s", "unexpected status 500 Internal Server Error", 502},
		// waits Codex takes in its stride are left to it (dev: a 429 retried
		// in 3 s went through)
		{"2.5s", "unexpected status 500 Internal Server Error", 0},
		{"3s", "exceeded retry limit, last status: 429 Too Many Requests", 0},
		{"2s", "Selected model is at capacity. Please try a different model.", 0},
	}
	for _, tc := range cases {
		home := t.TempDir()
		logRow := codexLogDB(t, home)
		c, _ := codexAt(t, home, codexThread)
		logRow(codexThread, retryRow(codexThread, tc.delay, tc.why), time.Now().Unix())
		if err := c.guard(codexScreen("Working (40s • esc to interrupt)")); statusOf(err) != tc.status && !(tc.status == 0 && err == nil) {
			t.Fatalf("%s in %s: err=%v", tc.why, tc.delay, err)
		}
	}
	// no log database: the screen alone tells
	c, _ := codexAt(t, t.TempDir(), codexThread)
	if err := c.guard(codexScreen("Working (3s • esc to interrupt)")); err != nil {
		t.Fatal(err)
	}
}
