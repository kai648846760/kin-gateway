package oauthcmd

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"

	"github.com/kai648846760/kin-gateway/worker/internal/config"
	"github.com/kai648846760/kin-gateway/worker/internal/credential"
)

// Claude limit-reset credits (重置卡), ported from vm2api.
//
// These two operations are the deliberate exception to this package's rule that
// usage and profile stay local to the official CLI: the CLI hides /limit-reset
// behind GrowthBook flags that are off for the pooled accounts, so the control
// plane asks the same endpoints the CLI would, through the slot's own egress and
// Chrome-TLS transport, with the slot's current access token. The token is read
// as-is (never refreshed here); a 401 goes back to the control plane, which owns
// refresh. reset-redeem runs only on an explicit operator action.
const (
	opResetStatus        = "reset-status"
	opResetRedeem        = "reset-redeem"
	claudeResetUsagePath = "/api/oauth/usage?cedar_ember=1&skip_spend=1"
	resetResponseLimit   = 1 << 20
)

// claudeAPIBase is a variable so tests can point it at a local server.
var claudeAPIBase = "https://api.anthropic.com"

var (
	resetGrantPattern   = regexp.MustCompile(`^[a-z0-9_-]{1,40}$`)
	resetRequestPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

type resetRedeemInput struct {
	OrganizationUUID string `json:"organization_uuid"`
	GrantID          string `json:"grant_id"`
	RequestID        string `json:"request_id"`
}

func isResetOperation(op string) bool {
	return op == opResetStatus || op == opResetRedeem
}

func runClaudeReset(cfg config.Config, op string, stdin io.Reader, stdout io.Writer) int {
	method := http.MethodGet
	target := claudeResetUsagePath
	var payload []byte
	if op == opResetRedeem {
		var input resetRedeemInput
		if err := decodeResetRedeem(stdin, &input); err != nil {
			return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid reset redeem request"), 2)
		}
		path, err := resetRedeemPath(input.OrganizationUUID)
		if err != nil {
			return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid reset redeem request"), 2)
		}
		payload, err = json.Marshal(map[string]string{
			"program":    "cedar_ember",
			"grant_id":   input.GrantID,
			"request_id": input.RequestID,
		})
		if err != nil {
			return writeAndReturn(stdout, errorEnvelope(0, "invalid_arguments", "invalid reset redeem request"), 2)
		}
		method = http.MethodPost
		target = path
	}

	current, err := credential.NewStore(cfg.CredentialPath).Status()
	if err != nil || !current.Valid() {
		return writeAndReturn(stdout, errorEnvelope(0, "credential_required", errorMessage("credential_required")), 0)
	}
	if current.IsAPIKey() || current.ResolvedAuthScheme() != credential.AuthSchemeBearer {
		return writeAndReturn(stdout, errorEnvelope(0, "credential_required", "limit resets need a Claude OAuth credential"), 0)
	}
	client, err := oauthHTTPClient(cfg)
	if err != nil {
		code := classifyError(err)
		return writeAndReturn(stdout, errorEnvelope(0, code, errorMessage(code)), 0)
	}

	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	var body io.Reader
	if payload != nil {
		body = bytes.NewReader(payload)
	}
	request, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(claudeAPIBase, "/")+target, body)
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "config_failed", errorMessage("config_failed")), 0)
	}
	request.Header.Set("Authorization", "Bearer "+current.Token())
	request.Header.Set("Anthropic-Beta", "oauth-2025-04-20")
	request.Header.Set("Anthropic-Version", "2023-06-01")
	request.Header.Set("Accept", "application/json")
	// cedar_ember hides grants unless the caller is the external CLI surface.
	request.Header.Set("User-Agent", claudeResetUserAgent(cfg))
	request.Header.Set("X-App", "cli")
	if payload != nil {
		request.Header.Set("Content-Type", "application/json")
	}
	response, err := client.Do(request)
	if err != nil {
		return writeAndReturn(stdout, errorEnvelope(0, "upstream_transport_error", errorMessage("upstream_transport_error")), 0)
	}
	defer response.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(response.Body, resetResponseLimit+1))
	if err != nil || len(raw) > resetResponseLimit {
		return writeAndReturn(stdout, errorEnvelope(response.StatusCode, "upstream_transport_error", errorMessage("upstream_transport_error")), 0)
	}
	var parsed any = map[string]any{}
	if len(bytes.TrimSpace(raw)) > 0 {
		if json.Unmarshal(raw, &parsed) != nil {
			text := string(raw)
			if len(text) > 300 {
				text = text[:300]
			}
			parsed = map[string]any{"raw": text}
		}
	}
	return writeAndReturn(stdout, responseEnvelope{
		OK:      response.StatusCode >= 200 && response.StatusCode < 300,
		Status:  response.StatusCode,
		Body:    parsed,
		Headers: safeHeaders(response.Header),
	}, 0)
}

var cliVersionPattern = regexp.MustCompile(`\b(\d+\.\d+\.\d+)\b`)

// resetFallbackCLIVersion is used only when neither the config nor the
// installed executable reports a version.
const resetFallbackCLIVersion = "2.1.332"

// claudeResetUserAgent matches the installed CLI's own UA. The worker config
// usually carries a placeholder ("native-claude-cli"), so ask the executable.
func claudeResetUserAgent(cfg config.Config) string {
	return "claude-cli/" + resetCLIVersion(cfg) + " (external, cli)"
}

func resetCLIVersion(cfg config.Config) string {
	if match := cliVersionPattern.FindString(strings.TrimSpace(cfg.CLIVersion)); match != "" {
		return match
	}
	if executable := strings.TrimSpace(cfg.ClaudeExecutable); executable != "" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		out, err := exec.CommandContext(ctx, executable, "--version").Output()
		if err == nil {
			if match := cliVersionPattern.FindString(string(out)); match != "" {
				return match
			}
		}
	}
	return resetFallbackCLIVersion
}

func decodeResetRedeem(reader io.Reader, input *resetRedeemInput) error {
	if reader == nil {
		return errors.New("reset redeem input is required")
	}
	raw, err := io.ReadAll(io.LimitReader(reader, maxBodyBytes+1))
	if err != nil {
		return err
	}
	if len(raw) == 0 || len(raw) > maxBodyBytes {
		return errors.New("reset redeem input is invalid")
	}
	if err := json.Unmarshal(raw, input); err != nil {
		return err
	}
	if !resetGrantPattern.MatchString(input.GrantID) || !resetRequestPattern.MatchString(input.RequestID) {
		return errors.New("reset redeem input is invalid")
	}
	return nil
}

func resetRedeemPath(org string) (string, error) {
	if !resetOrgPattern.MatchString(org) || strings.EqualFold(org, "00000000-0000-0000-0000-000000000000") {
		return "", errors.New("invalid organization")
	}
	return "/api/organizations/" + strings.ToLower(org) + "/reset_rate_limits", nil
}
