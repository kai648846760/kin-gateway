package driver

// The turn loop for one Claude Code conversation, with parked tool calls.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/mcpbridge"
)

// turnState follows one API turn through the CLI's stream so it can stop at a
// tool call and later go on from it.
type turnState struct {
	stream bool
	emit   func(map[string]any) error

	// What the caller has been shown of the current Anthropic message.
	started       bool
	message       map[string]any // the message_start message, for the non-stream reply
	blocks        []any          // finished content blocks, in index order
	openBlocks    map[int]map[string]any
	toolInputs    map[int]*strings.Builder
	toolOrder     []string // tool_use ids the model asked for, in order
	stopReason    string
	usage         map[string]any
	lastAssistant map[string]any
	names         map[string]string // MCP tool name → the caller's tool name
	// model names the message when the CLI's own message_start is missing
	// (an agent's reply going on after a tool result).
	model string
}

// ensureStarted opens the caller's message when the CLI's output reaches
// content without a message_start of its own.
func (t *turnState) ensureStarted() error {
	if t.started {
		return nil
	}
	t.started = true
	t.message = map[string]any{"id": "msg_kin_" + randomHex(12), "type": "message", "role": "assistant", "content": []any{}, "model": t.model,
		"usage": map[string]any{"input_tokens": 0, "output_tokens": 0}}
	return t.send(map[string]any{"type": "message_start", "message": t.message})
}

// parkedToolUse writes calls parked on the MCP bridge as tool_use blocks. An
// agent's interactive screen shows its tool calls to the driver only as the
// MCP calls it makes: their ids are the bridge's.
func (t *turnState) parkedToolUse(calls []*parkedCall) error {
	if err := t.ensureStarted(); err != nil {
		return err
	}
	for _, call := range calls {
		index := len(t.blocks) + len(t.openBlocks)
		args := strings.TrimSpace(string(call.args))
		if args == "" || args == "null" {
			args = "{}"
		}
		block := map[string]any{"type": "tool_use", "id": call.id, "name": call.name, "input": map[string]any{}}
		if err := t.send(map[string]any{"type": "content_block_start", "index": index, "content_block": cloneMap(block)}); err != nil {
			return err
		}
		if err := t.send(map[string]any{"type": "content_block_delta", "index": index, "delta": map[string]any{"type": "input_json_delta", "partial_json": args}}); err != nil {
			return err
		}
		input := map[string]any{}
		_ = json.Unmarshal([]byte(args), &input)
		block["input"] = input
		t.blocks = append(t.blocks, block)
		t.toolOrder = append(t.toolOrder, call.id)
		if err := t.send(map[string]any{"type": "content_block_stop", "index": index}); err != nil {
			return err
		}
	}
	t.stopReason = "tool_use"
	return nil
}

func newTurnState(stream bool, emit func(map[string]any) error, names map[string]string) *turnState {
	return &turnState{stream: stream, emit: emit, openBlocks: map[int]map[string]any{}, toolInputs: map[int]*strings.Builder{}, names: names}
}

// callerToolName maps Claude Code's mcp__kin__<name> back to the name the
// caller declared.
func (t *turnState) callerToolName(name string) string {
	bare := strings.TrimPrefix(name, mcpbridge.ToolPrefix)
	if original := t.names[bare]; original != "" {
		return original
	}
	return bare
}

func (t *turnState) send(event map[string]any) error {
	if t.stream && t.emit != nil {
		return t.emit(event)
	}
	return nil
}

// observe takes one CLI stream_event. Each Anthropic message the CLI makes
// inside the turn (the reply, or the reply after a tool returned) arrives as
// its own message_start … message_stop; to the caller the turn is one message,
// so only the first message_start and the last message_stop are passed on, and
// block indexes are renumbered to stay increasing.
func (t *turnState) observe(event map[string]any) error {
	kind := stringValue(event["type"])
	switch kind {
	case "message_start":
		message, _ := event["message"].(map[string]any)
		if !t.started {
			t.started = true
			t.message = message
			return t.send(event)
		}
		return nil
	case "content_block_start":
		if err := t.ensureStarted(); err != nil {
			return err
		}
		block, _ := event["content_block"].(map[string]any)
		index := len(t.blocks) + len(t.openBlocks)
		copied := cloneMap(block)
		if stringValue(copied["type"]) == "tool_use" {
			copied["name"] = t.callerToolName(stringValue(copied["name"]))
			delete(copied, "caller")
			t.toolInputs[index] = &strings.Builder{}
		}
		t.openBlocks[index] = copied
		event = cloneMap(event)
		event["index"] = index
		event["content_block"] = copied
		return t.send(event)
	case "content_block_delta":
		index := t.currentIndex()
		delta, _ := event["delta"].(map[string]any)
		block := t.openBlocks[index]
		if block != nil {
			switch stringValue(delta["type"]) {
			case "text_delta":
				block["text"] = stringValue(block["text"]) + stringValue(delta["text"])
			case "thinking_delta":
				block["thinking"] = stringValue(block["thinking"]) + stringValue(delta["thinking"])
			case "signature_delta":
				block["signature"] = stringValue(delta["signature"])
			case "input_json_delta":
				if builder := t.toolInputs[index]; builder != nil {
					builder.WriteString(stringValue(delta["partial_json"]))
				}
			}
		}
		event = cloneMap(event)
		event["index"] = index
		return t.send(event)
	case "content_block_stop":
		index := t.currentIndex()
		block := t.openBlocks[index]
		delete(t.openBlocks, index)
		if block != nil {
			if builder := t.toolInputs[index]; builder != nil {
				input := map[string]any{}
				if text := strings.TrimSpace(builder.String()); text != "" {
					_ = json.Unmarshal([]byte(text), &input)
				}
				block["input"] = input
				t.toolOrder = append(t.toolOrder, stringValue(block["id"]))
			}
			t.blocks = append(t.blocks, block)
		}
		event = cloneMap(event)
		event["index"] = index
		return t.send(event)
	case "message_delta":
		if delta, ok := event["delta"].(map[string]any); ok {
			if reason := stringValue(delta["stop_reason"]); reason != "" {
				t.stopReason = reason
			}
		}
		if usage, ok := event["usage"].(map[string]any); ok {
			t.usage = usage
		}
		return nil
	case "message_stop":
		return nil
	}
	return nil
}

// currentIndex is the block a delta or stop refers to: the CLI emits one block
// at a time, so it is the one open.
func (t *turnState) currentIndex() int {
	for index := range t.openBlocks {
		return index
	}
	return len(t.blocks) - 1
}

// finish ends the turn for the caller with stopReason.
func (t *turnState) finish(stopReason string) (map[string]any, error) {
	if err := t.ensureStarted(); err != nil {
		return nil, err
	}
	usage := t.usage
	if usage == nil {
		usage = map[string]any{"output_tokens": 0}
	}
	if err := t.send(map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": stopReason, "stop_sequence": nil}, "usage": usage}); err != nil {
		return nil, err
	}
	if err := t.send(map[string]any{"type": "message_stop"}); err != nil {
		return nil, err
	}
	out := cloneMap(t.message)
	out["type"] = "message"
	out["role"] = "assistant"
	out["content"] = append([]any{}, t.blocks...)
	out["stop_reason"] = stopReason
	out["stop_sequence"] = nil
	if t.usage != nil {
		merged := map[string]any{}
		if base, ok := out["usage"].(map[string]any); ok {
			for key, value := range base {
				merged[key] = value
			}
		}
		for key, value := range t.usage {
			merged[key] = value
		}
		out["usage"] = merged
	}
	return out, nil
}

// unshownWait is how long a Claude Code tool call parked on the bridge may
// go without its tool_use in the turn's stream before it is handed back as
// one (turn).
var unshownWait = time.Second

// unshownCalls are the parked calls not among the tool_use ids shown.
func unshownCalls(waiting []*parkedCall, shown []string) []*parkedCall {
	var out []*parkedCall
	for _, call := range waiting {
		seen := false
		for _, id := range shown {
			if id == call.id {
				seen = true
				break
			}
		}
		if !seen {
			out = append(out, call)
		}
	}
	return out
}

// parkedSince says every call has been parked for at least wait.
func parkedSince(calls []*parkedCall, wait time.Duration) bool {
	for _, call := range calls {
		if time.Since(call.since) < wait {
			return false
		}
	}
	return len(calls) > 0
}

// queuedWait is how long a turn going on from tool results waits for Claude
// Code to say it queued the user's words sent beside the results before it
// hands the results over. One that never says still has the words on its
// input, ahead of the results.
var queuedWait = 2 * time.Second

// errStaleTurn: the slot's CLI is putting out a turn no caller asked for —
// words a caller sent beside tool results went in as a turn of their own after
// the reply ended. Read by the next turn, that output would answer the wrong
// request, and every reply after it one behind. The caller's request starts
// over in a new process from its whole history instead.
var errStaleTurn = errors.New("stale turn")

// staleTurnError names the CLI in the error a caller sees; errors.Is still
// finds errStaleTurn.
type staleTurnError struct{ cli string }

func (e *staleTurnError) Error() string {
	return e.cli + " is answering a message of an earlier request"
}

func (e *staleTurnError) Is(target error) bool { return target == errStaleTurn }

// turnTalk is the part of a turn's stream that belongs to a turn's answer.
func turnTalk(kind string) bool {
	return kind == "stream_event" || kind == "assistant" || kind == "result"
}

// stale reads what the CLI already printed while no turn was reading. Output
// of a turn is a turn no caller is reading (errStaleTurn); the account's
// rate-limit report is kept, anything else let go.
func (s *cliSession) stale() error {
	for {
		select {
		case record, ok := <-s.events:
			if !ok {
				return s.processError()
			}
			kind := stringValue(record.value["type"])
			if turnTalk(kind) {
				return &staleTurnError{cli: s.cliName()}
			}
			if kind == "rate_limit_event" {
				if headers := rateLimitHeaders(record.value["rate_limit_info"]); len(headers) > 0 {
					s.setRateHeaders(headers)
				}
			}
		default:
			return nil
		}
	}
}

// turn writes input and reads the CLI until the turn ends or the model is
// waiting on caller tools. effort, when set and not the session's, is applied
// before the input.
//
// deliver, when set, hands over the caller's tool results the parked turn
// goes on with; input is then the user's words the caller sent beside them
// (nil for none). As a subscription bridge does (continueWith), the words go first, as a
// user message of their own, and the results once Claude Code says it queued
// them: Claude Code then gives the model the words with the results ("The
// user sent a new message while you were working") in this turn. Results
// first, the model could end its reply before the words were in — slow to
// paste in the interactive mode — and Claude Code then answered them as a
// turn of their own after the caller had its reply.
func (s *cliSession) turn(ctx context.Context, input any, deliver func(), effort string, stream bool, emit func(map[string]any) error) (map[string]any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	select {
	case <-s.done:
		return nil, s.processError()
	default:
	}
	if deliver == nil && input != nil {
		if err := s.stale(); err != nil {
			return nil, err
		}
	}
	if deliver == nil && input != nil && effort != "" && effort != s.effort && !s.interactive {
		if err := s.setEffort(effort); err != nil {
			return nil, err
		}
	}
	queuedID := ""
	var queuedBy <-chan time.Time
	if input != nil {
		message := map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": input}, "parent_tool_use_id": nil, "session_id": s.nativeID}
		if deliver != nil {
			queuedID = newNativeSessionID()
			message["uuid"] = queuedID
		}
		line, err := json.Marshal(message)
		if err != nil {
			return nil, err
		}
		if _, err = s.stdin.Write(append(line, '\n')); err != nil {
			return nil, fmt.Errorf("write %s input: %w", s.cliName(), err)
		}
	}
	handOver := func() {
		if deliver != nil {
			deliver()
			deliver = nil
		}
	}
	if queuedID != "" {
		queuedBy = time.After(queuedWait)
	} else {
		handOver()
	}
	var names map[string]string
	if s.tools != nil {
		names = s.tools.names
	}
	state := newTurnState(stream, emit, names)
	state.model = s.model
	// An agent's screen goes on from tool results without a message_start of
	// its own and shows its reply only when the turn ends: open the message as
	// the results go in, so the caller's timings see how long it took.
	if s.agent != "" && s.agentMode == "" && deliver != nil {
		if err := state.ensureStarted(); err != nil {
			return nil, err
		}
	}
	var notify chan struct{}
	if s.tools != nil {
		notify = s.tools.notify
	}
	// settle gives the model's other parallel tool calls a moment to park too,
	// so the caller gets them in one turn.
	var settle <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			s.stop()
			return nil, ctx.Err()
		case <-queuedBy:
			log.Printf("%s did not say it queued the words sent beside tool results within %s; the results go on", s.cliName(), queuedWait)
			queuedBy = nil
			handOver()
		case <-notify:
			if settle == nil {
				settle = time.After(150 * time.Millisecond)
			}
		case <-settle:
			waiting := s.tools.waiting()
			hidden := unshownCalls(waiting, state.toolOrder)
			// The message stopped at its tool calls and Claude Code is running
			// them: hand every tool_use of the message to the caller. Claude
			// Code calls MCP tools one at a time, so waiting for all of them to
			// park would wait forever (deliver answers the rest later).
			if len(waiting) > 0 && len(hidden) == 0 && state.stopReason == "tool_use" && len(state.openBlocks) == 0 && len(state.toolOrder) > 0 {
				s.parkWaiting()
				return state.finish("tool_use")
			}
			// A call this turn's stream never showed is handed back as
			// tool_use, never waited on: no request of the caller would ever
			// answer it, and the turn would sit until the caller gave up. An
			// agent's interactive screen streams no tool_use at all — its
			// calls are the ones parked on the bridge; Claude Code's are let
			// a moment to show up in its stream first.
			agentScreen := s.agent != "" && s.agentMode == ""
			if len(hidden) > 0 && len(state.openBlocks) == 0 && ((agentScreen && len(state.toolOrder) == 0) || parkedSince(hidden, unshownWait)) {
				if !agentScreen {
					log.Printf("%s made %d tool call(s) its turn's stream never showed; handing them back as tool_use", s.cliName(), len(hidden))
				}
				if err := state.parkedToolUse(hidden); err != nil {
					return nil, err
				}
				s.parkWaiting()
				return state.finish("tool_use")
			}
			settle = time.After(150 * time.Millisecond)
		case record, ok := <-s.events:
			if !ok {
				return nil, s.processError()
			}
			value := record.value
			switch stringValue(value["type"]) {
			case "command_lifecycle":
				if queuedID != "" && stringValue(value["command_uuid"]) == queuedID {
					queuedID, queuedBy = "", nil
					handOver()
				}
			case "stream_event":
				event, ok := value["event"].(map[string]any)
				if !ok {
					continue
				}
				if err := state.observe(event); err != nil {
					return nil, err
				}
			case "assistant":
				if message, ok := value["message"].(map[string]any); ok {
					state.lastAssistant = message
				}
			case "agent_rate_limits":
				// an agent's (Codex's) rate-limit windows as the headers its
				// own API reply carries (agenttui)
				if raw, ok := value["headers"].(map[string]any); ok && len(raw) > 0 {
					headers := make(map[string]string, len(raw))
					for k, v := range raw {
						headers[k] = stringValue(v)
					}
					s.setRateHeaders(headers)
					if err := state.send(map[string]any{"type": "response_headers", "headers": headers}); err != nil {
						return nil, err
					}
				}
			case "rate_limit_event":
				// Claude Code reports the account's live 5h / 7d usage after a
				// request; hand it to the control plane as the Anthropic
				// rate-limit headers it reads (a stream gets a response_headers
				// event the control plane strips before the caller sees it).
				if headers := rateLimitHeaders(value["rate_limit_info"]); len(headers) > 0 {
					s.setRateHeaders(headers)
					if err := state.send(map[string]any{"type": "response_headers", "headers": headers}); err != nil {
						return nil, err
					}
				}
			case "cli_usage":
				// the usage of Claude Code's own side requests, which the
				// gateway would never see as the turn's: kept with the
				// turn's reply, which carries them to the control plane
				// (messages: the X-Kin-Cli-Calls trailer)
				s.reportCalls(value["calls"])
				continue
			case "result":
				if boolValue(value["is_error"]) {
					return nil, s.cliResultError(value)
				}
				s.markReady()
				s.resumeTurn()
				if len(state.blocks) == 0 && state.lastAssistant != nil {
					// The CLI printed the reply without partial events (an old
					// binary): fall back to the whole message.
					return normalizeMessage(state.lastAssistant, value), nil
				}
				if len(state.blocks) == 0 {
					if message := messageFromResult(value); message != nil {
						return message, nil
					}
					return nil, fmt.Errorf("%s returned no assistant message", s.cliName())
				}
				reason := state.stopReason
				if reason == "" || reason == "tool_use" {
					reason = "end_turn"
				}
				return state.finish(reason)
			}
		}
	}
}

// setEffort tells a live Claude Code the level its next turn thinks at, as
// the SDK's apply_flag_settings does: the conversation stays in the process
// and in the prompt cache, where a restart would be told it in one message.
func (s *cliSession) setEffort(effort string) error {
	line, err := json.Marshal(map[string]any{"type": "control_request", "request_id": "effort-" + randomHex(6),
		"request": map[string]any{"subtype": "apply_flag_settings", "settings": map[string]any{"effortLevel": effort}}})
	if err != nil {
		return err
	}
	if _, err := s.stdin.Write(append(line, '\n')); err != nil {
		return fmt.Errorf("tell %s the effort: %w", s.cliName(), err)
	}
	s.effort = effort
	return nil
}

func cloneMap(value map[string]any) map[string]any {
	out := make(map[string]any, len(value))
	for key, item := range value {
		out[key] = item
	}
	return out
}

// rateLimitHeaders turns Claude Code's rate_limit_info into the
// anthropic-ratelimit-unified-* headers the control plane already parses.
func rateLimitHeaders(raw any) map[string]string {
	info, ok := raw.(map[string]any)
	if !ok {
		return nil
	}
	out := map[string]string{}
	put := func(name string, value any) {
		switch v := value.(type) {
		case string:
			if v != "" {
				out[name] = v
			}
		case float64:
			out[name] = strconv.FormatFloat(v, 'f', -1, 64)
		case bool:
			out[name] = strconv.FormatBool(v)
		}
	}
	put("anthropic-ratelimit-unified-status", info["status"])
	put("anthropic-ratelimit-unified-reset", info["resetsAt"])
	put("anthropic-ratelimit-unified-representative-claim", info["rateLimitType"])
	put("anthropic-ratelimit-unified-overage-status", info["overageStatus"])
	put("anthropic-ratelimit-unified-overage-disabled-reason", info["overageDisabledReason"])
	if windows, ok := info["unifiedWindows"].(map[string]any); ok {
		for name, prefix := range map[string]string{"five_hour": "5h", "seven_day": "7d"} {
			window, ok := windows[name].(map[string]any)
			if !ok {
				continue
			}
			put("anthropic-ratelimit-unified-"+prefix+"-utilization", window["utilization"])
			put("anthropic-ratelimit-unified-"+prefix+"-reset", window["resetsAt"])
			put("anthropic-ratelimit-unified-"+prefix+"-status", window["status"])
		}
	}
	return out
}
