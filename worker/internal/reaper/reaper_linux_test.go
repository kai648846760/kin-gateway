//go:build linux

package reaper

import (
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"
)

func TestParseStatReadsACommWithSpacesAndParens(t *testing.T) {
	state, ppid, ok := parseStat("4188 (codex (code) mode) Z 1 4188 4188 0 -1 4194560")
	if !ok || state != "Z" || ppid != 1 {
		t.Fatalf("state=%q ppid=%d ok=%v", state, ppid, ok)
	}
	if _, _, ok := parseStat("garbage"); ok {
		t.Fatal("no comm, no stat")
	}
}

// A child nobody waits for is reaped at the second sweep that finds it a
// zombie, never at the first (its starter may be about to wait for it).
func TestAZombieLeftOverAnIntervalIsReaped(t *testing.T) {
	cmd := exec.Command("/bin/sh", "-c", "exit 0")
	if err := cmd.Start(); err != nil {
		t.Skip(err)
	}
	pid := cmd.Process.Pid
	stat := "/proc/" + strconv.Itoa(pid) + "/stat"
	for end := time.Now().Add(5 * time.Second); ; {
		raw, err := os.ReadFile(stat)
		if err != nil {
			t.Fatal(err)
		}
		if state, _, _ := parseStat(string(raw)); state == "Z" {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the child did not exit")
		}
		time.Sleep(20 * time.Millisecond)
	}
	seen := Sweep(os.Getpid(), nil)
	if !seen[pid] {
		t.Fatalf("the zombie is noted: %v", seen)
	}
	if _, err := os.Stat(stat); err != nil {
		t.Fatal("the first sweep only notes it")
	}
	if left := Sweep(os.Getpid(), seen); left[pid] {
		t.Fatal("the second sweep waits for it")
	}
	if _, err := os.Stat(stat); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}
}
