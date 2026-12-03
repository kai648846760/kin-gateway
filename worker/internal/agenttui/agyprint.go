package agenttui

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// ModePrint runs agy in its print mode (`agy -p --input-format stream-json
// --output-format stream-json`) instead of its interactive screen: a turn per
// message line, streamed text, the token counts, and the caller's tools over
// MCP. Spec.Mode "" is the interactive screen.
const ModePrint = "print"

// agyMCPEntry makes the slot's agy MCP config (~/.gemini/config/mcp_config.json,
// one file for every agy in the slot) list the kin bridge: kin-worker
// mcp-helper, which finds its session's caller tools through KIN_MCP_SPEC.
// Other servers in the file are left as they are.
func agyMCPEntry(home, helper string) error {
	path := filepath.Join(home, ".gemini", "config", "mcp_config.json")
	cfg := map[string]any{}
	if raw, err := os.ReadFile(path); err == nil && len(strings.TrimSpace(string(raw))) > 0 {
		if err := json.Unmarshal(raw, &cfg); err != nil {
			return fmt.Errorf("agy MCP config %s: %w", path, err)
		}
	}
	servers, _ := cfg["mcpServers"].(map[string]any)
	if servers == nil {
		servers = map[string]any{}
	}
	want := map[string]any{"command": helper, "args": []any{"mcp-helper", mcpbridge.FromEnv}, "disabled": false}
	if cur, ok := servers[mcpbridge.ServerName].(map[string]any); ok {
		a, _ := json.Marshal(cur)
		b, _ := json.Marshal(want)
		if string(a) == string(b) {
			return nil
		}
	}
	servers[mcpbridge.ServerName] = want
	cfg["mcpServers"] = servers
	return writeJSON(path, cfg)
}

// agyMCPSchemaDir is where agy writes the schema files of the kin server's tools.
func agyMCPSchemaDir(home string) string {
	return filepath.Join(home, ".gemini", "antigravity-cli", "mcp", mcpbridge.ServerName)
}

type printShim struct {
	spec   Spec
	out    io.Writer
	mu     sync.Mutex
	run    string // the MCP bridge run (tool_use ids)
	ids    *mcpbridge.CallIDs
	files  string // folder the caller's attachments are saved in
	nFiles int

	// the message being written to the driver
	open      bool
	textOpen  bool
	index     int
	toolSteps map[int]bool
	usage     agyUsage // since the last message_delta
	text      strings.Builder
	model     string
	turn      int
}

type agyUsage struct {
	Input     int64 `json:"input_tokens"`
	Output    int64 `json:"output_tokens"`
	Thinking  int64 `json:"thinking_tokens"`
	CacheRead int64 `json:"cache_read_tokens"`
}

func (u *agyUsage) add(o agyUsage) {
	u.Input += o.Input
	u.Output += o.Output
	u.Thinking += o.Thinking
	u.CacheRead += o.CacheRead
}

// runAgyPrint is a session of agy's print mode on spec.
func runAgyPrint(spec Spec, in io.Reader, out io.Writer, exitOnSignal bool) error {
	if spec.Bin == "" || spec.Home == "" || spec.Workdir == "" {
		return errors.New("agent-tui spec needs bin, home and workdir")
	}
	if err := os.MkdirAll(spec.Workdir, 0o700); err != nil {
		return fmt.Errorf("agy workdir: %w", err)
	}
	defer os.RemoveAll(spec.Workdir)
	s := &printShim{spec: spec, out: out, ids: mcpbridge.NewCallIDs(), toolSteps: map[int]bool{}, model: spec.Model,
		files: filesDir(spec)}
	tools := spec.MCPSpec != ""
	if tools {
		raw, err := os.ReadFile(spec.MCPSpec)
		if err != nil {
			return fmt.Errorf("agy MCP spec: %w", err)
		}
		var ms mcpbridge.Spec
		if err := json.Unmarshal(raw, &ms); err != nil {
			return fmt.Errorf("agy MCP spec: %w", err)
		}
		s.run = ms.Run
	}
	a := &agy{home: spec.Home}
	if err := a.prepare(spec); err != nil {
		return err
	}
	settings := agySettings(spec)
	encoded, _ := json.Marshal(settings)
	args := []string{"--input-format", "stream-json", "--output-format", "stream-json", "--settings", string(encoded)}
	if spec.Model != "" {
		args = append(args, "--model", spec.Model)
	}
	if e := agyEffort(spec.Effort); e != "" {
		args = append(args, "--effort", e)
	}
	args = append(append(args, spec.Extra...), "-p=")
	cmd := exec.Command(spec.Bin, args...)
	cmd.Dir = spec.Workdir
	cmd.Env = append(append(os.Environ(), a.env(spec)...), spec.Env...)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("agy could not start: %w", err)
	}
	stop := func() {
		if cmd.Process != nil {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		}
	}
	defer stop()
	if exitOnSignal {
		sigs := make(chan os.Signal, 1)
		signal.Notify(sigs, syscall.SIGTERM, syscall.SIGINT, syscall.SIGHUP)
		go func() {
			<-sigs
			stop()
			os.RemoveAll(spec.Workdir)
			os.Exit(1)
		}()
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		sc := bufio.NewScanner(stdout)
		sc.Buffer(make([]byte, 64*1024), 64<<20)
		for sc.Scan() {
			s.event(sc.Bytes())
		}
	}()
	sc := bufio.NewScanner(in)
	sc.Buffer(make([]byte, 64*1024), 256<<20)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" {
			continue
		}
		var msg struct {
			Type    string `json:"type"`
			Message struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal([]byte(line), &msg) != nil || msg.Type != "user" {
			continue
		}
		text, _, err := turnInput(msg.Message.Content, s.files, &s.nFiles, viewFileRef)
		if err != nil {
			s.fail(400, err.Error())
			continue
		}
		if strings.TrimSpace(text) == "" {
			s.fail(400, "the message has no content")
			continue
		}
		b, _ := json.Marshal(map[string]any{"event": "user", "message": map[string]any{"content": text}})
		if _, err := stdin.Write(append(b, '\n')); err != nil {
			s.fail(502, "agy stopped: "+err.Error())
			return err
		}
	}
	_ = stdin.Close()
	<-done
	_ = cmd.Wait()
	return sc.Err()
}

func (s *printShim) emit(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, _ = s.out.Write(append(b, '\n'))
}

func (s *printShim) ev(e map[string]any) { s.emit(map[string]any{"type": "stream_event", "event": e}) }

func (s *printShim) fail(status int, why string, code ...string) {
	line := map[string]any{"type": "result", "subtype": "error_during_execution", "is_error": true, "result": why, "api_error_status": status}
	if len(code) > 0 && code[0] != "" {
		line["api_error_code"] = code[0]
	}
	s.emit(line)
}

func (s *printShim) ensureMessage() {
	if s.open {
		return
	}
	s.open, s.index = true, 0
	s.turn++
	s.ev(map[string]any{"type": "message_start", "message": map[string]any{
		"id": fmt.Sprintf("msg_agy_%d_%d", os.Getpid(), s.turn), "type": "message", "role": "assistant", "model": s.model,
		"content": []any{}, "stop_reason": nil, "stop_sequence": nil,
		"usage": map[string]any{"input_tokens": 0, "output_tokens": 0, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
	}})
}

func (s *printShim) closeText() {
	if s.textOpen {
		s.ev(map[string]any{"type": "content_block_stop", "index": s.index})
		s.textOpen = false
		s.index++
	}
}

func (s *printShim) usageMap(u agyUsage) map[string]any {
	return map[string]any{
		"input_tokens": u.Input, "output_tokens": u.Output + u.Thinking,
		"cache_read_input_tokens": u.CacheRead, "cache_creation_input_tokens": 0,
	}
}

// endMessage closes the message with stop and the tokens since the last one.
func (s *printShim) endMessage(stop string) map[string]any {
	s.closeText()
	usage := s.usageMap(s.usage)
	s.usage = agyUsage{}
	if s.open {
		s.ev(map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": stop, "stop_sequence": nil}, "usage": usage})
		s.ev(map[string]any{"type": "message_stop"})
		s.open = false
	}
	return usage
}

type agyEvent struct {
	Event string `json:"event"`
	Init  struct {
		Model string `json:"model"`
	} `json:"init"`
	Step struct {
		Index     int      `json:"step_index"`
		State     string   `json:"state"`
		Type      string   `json:"step_type"`
		TextDelta string   `json:"text_delta"`
		Thinking  string   `json:"thinking_delta"`
		Tool      string   `json:"tool_name"`
		Usage     agyUsage `json:"usage"`
		ToolInfo  struct {
			Parameters map[string]json.RawMessage `json:"parameters"`
		} `json:"tool_info"`
	} `json:"step_update"`
	Result struct {
		Status   string   `json:"status"`
		Response string   `json:"response"`
		Error    string   `json:"error"`
		Usage    agyUsage `json:"usage"`
	} `json:"result"`
}

// event takes one line of agy's stream-json.
func (s *printShim) event(line []byte) {
	var e agyEvent
	if json.Unmarshal(line, &e) != nil {
		return
	}
	switch e.Event {
	case "init":
		if e.Init.Model != "" && s.model == "" {
			s.model = e.Init.Model
		}
	case "step_update":
		st := e.Step
		switch st.Type {
		case "agent_response":
			if st.TextDelta != "" {
				s.ensureMessage()
				if !s.textOpen {
					s.ev(map[string]any{"type": "content_block_start", "index": s.index, "content_block": map[string]any{"type": "text", "text": ""}})
					s.textOpen = true
				}
				s.ev(map[string]any{"type": "content_block_delta", "index": s.index, "delta": map[string]any{"type": "text_delta", "text": st.TextDelta}})
				s.text.WriteString(st.TextDelta)
			}
			if st.State == "DONE" {
				s.usage.add(st.Usage)
			}
		case "tool":
			if st.Tool != "call_mcp_tool" || st.State != "ACTIVE" || s.toolSteps[st.Index] || s.run == "" {
				return
			}
			var server, tool string
			_ = json.Unmarshal(st.ToolInfo.Parameters["ServerName"], &server)
			_ = json.Unmarshal(st.ToolInfo.Parameters["ToolName"], &tool)
			if server != mcpbridge.ServerName || tool == "" {
				return
			}
			s.toolSteps[st.Index] = true
			arguments := st.ToolInfo.Parameters["Arguments"]
			if len(arguments) == 0 || string(arguments) == "null" {
				arguments = json.RawMessage(`{}`)
			}
			// agy may give the arguments as a JSON string
			var asString string
			if json.Unmarshal(arguments, &asString) == nil && strings.HasPrefix(strings.TrimSpace(asString), "{") {
				arguments = json.RawMessage(asString)
			}
			id := s.ids.Next(s.run, tool, arguments)
			s.closeText()
			s.ensureMessage()
			s.ev(map[string]any{"type": "content_block_start", "index": s.index, "content_block": map[string]any{
				"type": "tool_use", "id": id, "name": mcpbridge.ToolPrefix + tool, "input": map[string]any{}}})
			s.ev(map[string]any{"type": "content_block_delta", "index": s.index, "delta": map[string]any{"type": "input_json_delta", "partial_json": string(arguments)}})
			s.ev(map[string]any{"type": "content_block_stop", "index": s.index})
			s.index++
			s.endMessage("tool_use")
		}
	case "result":
		r := e.Result
		if r.Status == "ERROR" && s.text.Len() == 0 && !s.open {
			why := strings.TrimSpace(r.Error)
			if why == "" {
				why = "agy ended the turn with an error"
			}
			status, code := agyErrorStatus(why), agyErrorCode(why)
			if code == CodeAccountIneligible {
				why = agyIneligibleMessage(why)
			}
			s.fail(status, why, code)
			s.text.Reset()
			return
		}
		if !s.open && s.text.Len() == 0 && strings.TrimSpace(r.Response) != "" {
			// nothing streamed: the reply arrives whole
			s.ensureMessage()
			s.ev(map[string]any{"type": "content_block_start", "index": s.index, "content_block": map[string]any{"type": "text", "text": ""}})
			s.ev(map[string]any{"type": "content_block_delta", "index": s.index, "delta": map[string]any{"type": "text_delta", "text": r.Response}})
			s.textOpen = true
		}
		s.ensureMessage()
		usage := s.endMessage("end_turn")
		text := s.text.String()
		if text == "" {
			text = r.Response
		}
		s.text.Reset()
		s.emit(map[string]any{"type": "result", "subtype": "success", "is_error": false, "result": text, "model": s.model, "usage": usage})
	}
}

// agyModelUnknown: agy refused the --model it was given ("invalid model
// selection … is not recognized as a known model"), a model the account does
// not list (any more).
var agyModelUnknown = regexp.MustCompile(`(?i)invalid model selection|not recognized as a known model`)

// agyIneligible: Google refused the account before the message went out
// (agy 1.5.20: "Eligibility check failed: Your current account is not
// eligible for Antigravity, because it is not currently available in your
// location"), which is the slot's egress country as often as the account's.
var agyIneligible = regexp.MustCompile(`(?i)eligibility check failed|not eligible for antigravity|account ineligible`)

// CodeAccountIneligible is the error code of a turn Google refused the
// account for.
const CodeAccountIneligible = "account_ineligible"

// agyIneligibleMessage is the error a caller and the panel read for it.
// Google refuses the account itself, "location" included: on prod vm-15 the
// same account was refused from a UAE and a German exit, and another account
// answered from the German one. So the advice is another account.
func agyIneligibleMessage(why string) string {
	msg := "Antigravity 拒绝了该槽位的账号（" + strings.TrimSpace(why) + "）："
	if strings.Contains(strings.ToLower(why), "location") {
		msg += "提示里的地区是按账号判断的，换出口 IP 没用；"
	}
	return msg + "请在「账号」页给该槽位换一个能用 Antigravity 的 Google 账号"
}

// agyErrorCode is the error code an agy turn error reads as, "" for the one
// its status implies.
func agyErrorCode(why string) string {
	switch {
	case agyIneligible.MatchString(why):
		return CodeAccountIneligible
	case agyModelUnknown.MatchString(why):
		return CodeModelNotSupported
	case capacityRe.MatchString(why):
		return "overloaded_error"
	}
	return ""
}

// agyErrorStatus is the HTTP status an agy turn error reads as.
func agyErrorStatus(why string) int {
	l := strings.ToLower(why)
	switch {
	case agyIneligible.MatchString(why):
		return 403
	case agyModelUnknown.MatchString(why):
		return 400
	case capacityRe.MatchString(why):
		return 529
	case strings.Contains(l, "not authenticated") || strings.Contains(l, "sign in") || strings.Contains(l, "unauthenticated"):
		return 401
	case strings.Contains(l, "quota") || strings.Contains(l, "rate limit") || strings.Contains(l, "resource_exhausted") || strings.Contains(l, "limit reached"):
		return 429
	case strings.Contains(l, "model") && (strings.Contains(l, "not found") || strings.Contains(l, "unknown") || strings.Contains(l, "not available")):
		return 400
	}
	return 502
}
