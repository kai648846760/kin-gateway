package driver

// Thinking and effort, read from the caller's request and handed to Claude
// Code as its own flags. The rules follow an MIT-licensed upstream (
// internal/gateway/anthropic.go, ir.go, decide.go, automode.go and the Claude
// Subscription bridge's claudeCLIArgs):
//
//   - thinking.type "disabled" (or Sonnet 5.5's "between_tools") turns
//     thinking off: --thinking disabled.
//   - thinking "enabled"/"adaptive" takes its level from output_config.effort,
//     else from the last message's own output_config (Claude Code and Claude
//     Desktop put the turn's level in a {role:"system"} message), else from
//     budget_tokens.
//   - with no thinking field, output_config's effort still sets how hard the
//     CLI works (Claude Code's title requests carry an effort and no thinking).
//   - Claude Code's auto mode classifier is asked at low.
//   - a level goes in as --effort <level> --thinking-display summarized; a
//     later turn at another level is told it in place (apply_flag_settings),
//     so the conversation the prompt cache holds is kept.

import "strings"

// effortOf normalizes a requested level to one Claude Code takes.
func effortOf(value string) string {
	switch level := strings.ToLower(strings.TrimSpace(value)); level {
	case "minimal", "none":
		return "low"
	case "low", "medium", "high", "xhigh", "max":
		return level
	case "ultra":
		return "max"
	}
	return ""
}

// agentEffort is the level a Codex or Antigravity session is asked for in
// the request's output_config, as the agent names it: Claude Code's levels
// stop at max, Codex's go on to ultra. "" leaves thinkingOptions' level.
func agentEffort(payload map[string]any) string {
	config, _ := payload["output_config"].(map[string]any)
	if level := strings.ToLower(strings.TrimSpace(stringValue(config["effort"]))); level == "ultra" {
		return level
	}
	return ""
}

// effortOfBudget is the level nearest to a thinking budget.
func effortOfBudget(budget int) string {
	switch {
	case budget <= 0:
		return ""
	case budget <= 4096:
		return "low"
	case budget <= 12000:
		return "medium"
	case budget <= 24000:
		return "high"
	}
	return "xhigh"
}

func outputConfigLevel(value any) string {
	config, _ := value.(map[string]any)
	return effortOf(stringValue(config["effort"]))
}

// turnEffort is the last level a message of the request carries in its own
// output_config.
func turnEffort(payload map[string]any) string {
	messages, _ := payload["messages"].([]any)
	last := ""
	for _, item := range messages {
		message, _ := item.(map[string]any)
		if level := outputConfigLevel(message["output_config"]); level != "" {
			last = level
		}
	}
	return last
}

// autoModeClassifier is Claude Code's auto mode classifier: no tools, a
// system prompt with its <block>/<severity> rules and a <transcript> to judge.
func autoModeClassifier(payload map[string]any) bool {
	if tools, _ := payload["tools"].([]any); len(tools) > 0 {
		return false
	}
	system := systemPrompt(payload["system"])
	if !strings.Contains(system, "<block>") && !strings.Contains(system, "<severity>") {
		return false
	}
	messages, _ := payload["messages"].([]any)
	for _, item := range messages {
		message, _ := item.(map[string]any)
		if stringValue(message["role"]) != "user" {
			continue
		}
		if text, ok := message["content"].(string); ok && strings.HasPrefix(strings.TrimSpace(text), "<transcript>") {
			return true
		}
		blocks, _ := message["content"].([]any)
		for _, block := range blocks {
			record, _ := block.(map[string]any)
			if stringValue(record["type"]) == "text" && strings.HasPrefix(strings.TrimSpace(stringValue(record["text"])), "<transcript>") {
				return true
			}
		}
	}
	return false
}

// thinkingOptions reads the request's thinking and effort.
func thinkingOptions(payload map[string]any) (effort string, thinkOff bool) {
	thinking, hasThinking := payload["thinking"].(map[string]any)
	kind := ""
	if hasThinking {
		kind = strings.ToLower(stringValue(thinking["type"]))
	}
	switch kind {
	case "disabled", "between_tools":
		thinkOff = true
	case "enabled", "adaptive":
		effort = effortOfBudget(numberValue(thinking["budget_tokens"]))
		if level := outputConfigLevel(payload["output_config"]); level != "" {
			effort = level
		} else if level := turnEffort(payload); level != "" {
			effort = level
		}
	}
	classifier := autoModeClassifier(payload)
	if effort == "" && !thinkOff && !classifier {
		if level := outputConfigLevel(payload["output_config"]); level != "" {
			effort = level
		} else if level := turnEffort(payload); level != "" {
			effort = level
		}
	}
	if effort == "" && classifier {
		// a verdict of a few words is wanted within a minute
		effort = "low"
	}
	return effort, thinkOff
}

// thinkingArgs are the CLI flags for a session's thinking and effort.
// display "" leaves Claude Code's own default (omitted on current models).
func thinkingArgs(effort string, thinkOff bool, display string) []string {
	var args []string
	if effort != "" {
		args = append(args, "--effort", effort)
	}
	if thinkOff {
		args = append(args, "--thinking", "disabled")
	} else if display != "" {
		args = append(args, "--thinking-display", display)
	}
	return args
}

// thinkingDisplayFor applies the slot's thinking-display policy: "summarized"
// always returns summaries; "passthrough" keeps what the caller asked for
// (thinking.display), or Claude Code's default when it asked nothing.
func thinkingDisplayFor(policy string, payload map[string]any) string {
	if policy != "passthrough" {
		return "summarized"
	}
	if thinking, ok := payload["thinking"].(map[string]any); ok {
		switch display := strings.ToLower(stringValue(thinking["display"])); display {
		case "summarized", "omitted":
			return display
		}
	}
	return ""
}
