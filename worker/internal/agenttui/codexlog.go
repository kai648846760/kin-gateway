//go:build darwin || linux

package agenttui

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// Codex logs each retry of a failed model request to its log database,
// CODEX_HOME/logs_2.sqlite (table logs; codex-cli 0.172), as a WARN of
// codex_core::responses_retry:
//
//	stream disconnected - retrying sampling request (1/5 in 346.99s)...
//	turn_id=… retries=1 max_retries=5 sampling_error=Selected model is at
//	capacity. Please try a different model.
//
// with the session's thread id in a column of its own. Its screen does not
// show the first retry over WebSocket (Codex hides it as noise) and its
// rollout none: a model at capacity was a silent wait of several minutes
// before the second retry put "Reconnecting... 2/5" on the screen.
type codexLog struct {
	// home is CODEX_HOME; path the log database found there
	home, path string
	db         *sql.DB
	// from: rows up to this id were there when the turn began; since is
	// when it began (unix seconds), for a log not read then
	from  int64
	since int64
	at    time.Time
	// off: the log could not be read; the screen alone tells
	off bool
}

// codexLogEvery is how often a turn's retries are read from the log.
var codexLogEvery = time.Second

const codexRetryTarget = "codex_core::responses_retry"

var (
	codexRetryDelay = regexp.MustCompile(`retrying sampling request \((\d+)/(\d+) in ([0-9.]+(?:ns|µs|us|ms|s))\)`)
	codexRetryWhy   = regexp.MustCompile(`(?s)\bsampling_error=(.*)$`)
)

// codexLogFile is Codex's log database in home: logs_2.sqlite, else the
// newest logs_<n>.sqlite (the number is its schema's).
func codexLogFile(home string) string {
	path := filepath.Join(home, "logs_2.sqlite")
	if fileExists(path) {
		return path
	}
	found, _ := filepath.Glob(filepath.Join(home, "logs_*.sqlite"))
	sort.Slice(found, func(i, j int) bool { return found[i] > found[j] })
	if len(found) > 0 {
		return found[0]
	}
	return path
}

func (l *codexLog) open() *sql.DB {
	if l.db != nil || l.off {
		return l.db
	}
	if l.path == "" || !fileExists(l.path) {
		// Codex makes it on its first start in the home
		if l.path = codexLogFile(l.home); !fileExists(l.path) {
			return nil
		}
	}
	// read-only; Codex holds the database in WAL mode, and a reader waits a
	// moment at most for its lock
	u := url.URL{Scheme: "file", Path: l.path, RawQuery: "mode=ro&_pragma=busy_timeout(500)"}
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		l.off = true
		return nil
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	l.db = db
	return db
}

// begin marks a turn's start: rows written from now on are the turn's.
func (l *codexLog) begin() {
	l.at, l.from, l.since = time.Time{}, 0, time.Now().Unix()
	db := l.open()
	if db == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	var last sql.NullInt64
	if err := db.QueryRowContext(ctx, `SELECT max(id) FROM logs`).Scan(&last); err == nil {
		l.from = last.Int64
	}
}

// codexRetry is one retry Codex logged: its count, the wait before it, and
// the reason.
type codexRetry struct {
	n, max string
	delay  time.Duration
	why    string
}

// retries are the retries the session's thread logged since the turn
// began and since the last read; none until codexLogEvery has passed.
func (l *codexLog) retries(thread string) []codexRetry {
	if thread == "" || time.Since(l.at) < codexLogEvery {
		return nil
	}
	l.at = time.Now()
	db := l.open()
	if db == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	rows, err := db.QueryContext(ctx, `SELECT id, feedback_log_body FROM logs
		WHERE thread_id = ? AND id > ? AND ts >= ? AND target = ? ORDER BY id`,
		thread, l.from, l.since, codexRetryTarget)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []codexRetry
	for rows.Next() {
		var id int64
		var body sql.NullString
		if rows.Scan(&id, &body) != nil {
			continue
		}
		l.from = max(l.from, id)
		m := codexRetryDelay.FindStringSubmatch(body.String)
		if m == nil {
			continue
		}
		r := codexRetry{n: m[1], max: m[2]}
		r.delay, _ = time.ParseDuration(strings.Replace(m[3], "µs", "us", 1))
		if w := codexRetryWhy.FindStringSubmatch(body.String); w != nil {
			r.why = strings.Join(strings.Fields(w[1]), " ")
		}
		out = append(out, r)
	}
	return out
}

func (l *codexLog) close() {
	if l.db != nil {
		_ = l.db.Close()
		l.db = nil
	}
}

func (r codexRetry) verdict() error { return codexVerdict(r.why, r.delay, 0) }

// codexVerdict is how a turn ends whose model request Codex retries, for
// the reason why: Codex waits out its own backoff, and a short one is left
// to it (a 429 it retries in 3 s mostly goes through). Once it would wait
// past codexReconnectGrace before trying again, or has been retrying that
// long, the turn ends now: 529 for a model at capacity, 429 for a limit, 502
// for any other reason.
func codexVerdict(why string, delay, waited time.Duration) error {
	if delay <= codexReconnectGrace && waited <= codexReconnectGrace {
		return nil
	}
	why = strings.Join(strings.Fields(why), " ")
	if len(why) > 400 {
		why = why[:400]
	}
	after := ""
	if delay > 0 {
		after = fmt.Sprintf("; Codex would retry in %s", delay.Round(time.Second))
	}
	switch {
	case capacityRe.MatchString(why):
		return &statusError{status: 529, msg: "Codex: the model has no capacity upstream right now (" + why + after + ")", code: "overloaded_error"}
	case codexRetryLimit.MatchString(why):
		return &statusError{status: 429, msg: "Codex: " + why + " (" + strings.TrimPrefix(after, "; ") + ")"}
	case delay > codexReconnectGrace:
		return &statusError{status: 502, msg: fmt.Sprintf("Codex could not reach the model (%s): %s", strings.TrimPrefix(after, "; "), why)}
	}
	return &statusError{status: 502, msg: fmt.Sprintf("Codex could not reach the model for %s: %s", codexReconnectGrace, why)}
}

// rolloutThread is the Codex thread a rollout is of: its session_meta's id
// (the thread_id of the session's log rows).
func rolloutThread(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	line, err := bufio.NewReaderSize(f, 1<<20).ReadBytes('\n')
	if err != nil {
		return ""
	}
	var meta struct {
		Type    string `json:"type"`
		Payload struct {
			ID string `json:"id"`
		} `json:"payload"`
	}
	if json.Unmarshal(line, &meta) != nil || meta.Type != "session_meta" {
		return ""
	}
	return meta.Payload.ID
}
