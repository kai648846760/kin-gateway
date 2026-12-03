//go:build linux

package reaper

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const supported = true

// Sweep waits for every zombie child of parent that was a zombie at the last
// sweep too (seen), and returns the zombie children it left for the next one.
func Sweep(parent int, seen map[int]bool) map[int]bool {
	next := map[int]bool{}
	for _, pid := range zombieChildren("/proc", parent) {
		if !seen[pid] {
			next[pid] = true
			continue
		}
		var status syscall.WaitStatus
		if got, err := syscall.Wait4(pid, &status, syscall.WNOHANG, nil); err != nil || got != pid {
			// not ours to wait for after all, or not yet
			if err == nil {
				next[pid] = true
			}
		}
	}
	return next
}

// zombieChildren lists the processes under proc whose parent is parent and
// whose state is Z.
func zombieChildren(proc string, parent int) []int {
	entries, err := os.ReadDir(proc)
	if err != nil {
		return nil
	}
	var out []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(proc, e.Name(), "stat"))
		if err != nil {
			continue
		}
		state, ppid, ok := parseStat(string(raw))
		if ok && state == "Z" && ppid == parent {
			out = append(out, pid)
		}
	}
	return out
}

// parseStat reads the state and parent of /proc/<pid>/stat: "pid (comm) S
// ppid …", where comm may hold spaces and parentheses.
func parseStat(stat string) (string, int, bool) {
	end := strings.LastIndexByte(stat, ')')
	if end < 0 {
		return "", 0, false
	}
	fields := strings.Fields(stat[end+1:])
	if len(fields) < 2 {
		return "", 0, false
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return "", 0, false
	}
	return fields[0], ppid, true
}
