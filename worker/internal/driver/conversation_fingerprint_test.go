package driver

// Pins the worker's conversation fingerprint to the gateway's copy
// (src/lib/pool/conversation-key.mjs). The gateway queues turns per
// conversation, so both sides must agree on what a conversation is.
//
// The worker is the source of truth: regenerate the fixture file with
//   KIN_GEN_FINGERPRINT_FIXTURES=1 go test ./internal/driver -run ConversationFingerprint
// after changing conversationFingerprint, then run the JS test
// (test/unit/conversation-key.test.mjs) and fix the JS copy until it matches.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type fingerprintFixture struct {
	Name        string         `json:"name"`
	Body        map[string]any `json:"body"`
	Fingerprint string         `json:"fingerprint"`
}

func fingerprintFixtureCases() []fingerprintFixture {
	billing := "You are Claude Code, Anthropic's official CLI for Claude.\n" +
		"x-anthropic-billing-header: cc_version=2.1.333; cch=aaaa"
	billingOther := "You are Claude Code, Anthropic's official CLI for Claude.\n" +
		"x-anthropic-billing-header: cc_version=2.1.333; cch=bbbb"
	mainSystem := "You are Claude Code, Anthropic's official CLI for Claude.\n\nYou are a helpful assistant."
	return []fingerprintFixture{
		{
			Name: "string system and first user text",
			Body: map[string]any{
				"system":   billing,
				"messages": []any{map[string]any{"role": "user", "content": "Fix the failing test"}},
			},
		},
		{
			Name: "billing header line does not change the conversation",
			Body: map[string]any{
				"system":   billingOther,
				"messages": []any{map[string]any{"role": "user", "content": "Fix the failing test"}},
			},
		},
		{
			Name: "another first message is another conversation",
			Body: map[string]any{
				"system":   billing,
				"messages": []any{map[string]any{"role": "user", "content": "Write the release notes"}},
			},
		},
		{
			Name: "system block array joins with a blank line",
			Body: map[string]any{
				"system": []any{
					map[string]any{"type": "text", "text": "You are Claude Code."},
					map[string]any{"type": "text", "text": "Be brief."},
				},
				"messages": []any{map[string]any{"role": "user", "content": "Hello"}},
			},
		},
		{
			Name: "first user content blocks render like the worker",
			Body: map[string]any{
				"system": mainSystem,
				"messages": []any{
					map[string]any{"role": "user", "content": []any{
						map[string]any{"type": "text", "text": "Look at this"},
						map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": "AAAA"}},
						map[string]any{"type": "tool_result", "tool_use_id": "t1", "content": []any{
							map[string]any{"type": "text", "text": "output"},
						}},
					}},
					map[string]any{"role": "assistant", "content": "ok"},
				},
			},
		},
		{
			Name: "no messages",
			Body: map[string]any{"system": mainSystem},
		},
	}
}

func TestConversationFingerprintFixtures(t *testing.T) {
	path := filepath.Join("..", "..", "..", "test", "fixtures", "conversation-fingerprint.json")
	cases := fingerprintFixtureCases()
	for i := range cases {
		cases[i].Fingerprint = conversationFingerprint(cases[i].Body)
	}
	if os.Getenv("KIN_GEN_FINGERPRINT_FIXTURES") == "1" {
		encoded, err := json.MarshalIndent(cases, "", "  ")
		if err != nil {
			t.Fatalf("encode fixtures: %v", err)
		}
		if err := os.WriteFile(path, append(encoded, '\n'), 0o644); err != nil {
			t.Fatalf("write fixtures: %v", err)
		}
		t.Logf("wrote %d fixtures to %s", len(cases), path)
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read fixtures: %v", err)
	}
	var stored []fingerprintFixture
	if err := json.Unmarshal(data, &stored); err != nil {
		t.Fatalf("parse fixtures: %v", err)
	}
	if len(stored) != len(cases) {
		t.Fatalf("%d fixtures on disk, %d in the test", len(stored), len(cases))
	}
	for i, fixture := range stored {
		if got := conversationFingerprint(fixture.Body); got != fixture.Fingerprint {
			t.Errorf("%s: fingerprint %s, want %s", fixture.Name, got, fixture.Fingerprint)
		}
		if cases[i].Fingerprint != fixture.Fingerprint {
			t.Errorf("%s: fixture is stale; regenerate with KIN_GEN_FINGERPRINT_FIXTURES=1", fixture.Name)
		}
	}
}
