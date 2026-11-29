// Package codexapi answers Codex requests through the ChatGPT backend's
// Responses API with the sign-in the slot's own Codex CLI keeps in
// $CODEX_HOME/auth.json. The CLI and this package share that file: a refresh
// here is written back in the CLI's own shape so `codex` keeps working, and a
// refresh the CLI made is picked up from the file before refreshing again
// (ChatGPT refresh tokens are single use).
package codexapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// TokenURL is the ChatGPT sign-in token endpoint (a variable for tests).
var TokenURL = "https://auth.openai.com/oauth/token"

const (
	ClientID = "app_EMoamEEZ73f0CkXaXp7hrann"
	// refreshAhead refreshes an access token this long before it expires.
	refreshAhead = 5 * time.Minute
)

// ErrSignedOut means the sign-in is gone or can no longer be refreshed: the
// slot has to be signed in again.
var ErrSignedOut = errors.New("codex sign-in is missing or expired")

// Auth is the part of auth.json a request needs.
type Auth struct {
	AccessToken  string
	RefreshToken string
	IDToken      string
	AccountID    string
	Expires      time.Time
}

func (a Auth) fresh(now time.Time) bool {
	return a.AccessToken != "" && (a.Expires.IsZero() || a.Expires.Sub(now) > refreshAhead)
}

// authFile keeps every field auth.json has, so a write-back changes only the tokens.
type authFile struct {
	top    map[string]json.RawMessage
	tokens map[string]json.RawMessage
}

func readAuthFile(path string) (*authFile, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, ErrSignedOut
		}
		return nil, err
	}
	f := &authFile{top: map[string]json.RawMessage{}, tokens: map[string]json.RawMessage{}}
	if err := json.Unmarshal(raw, &f.top); err != nil {
		return nil, fmt.Errorf("auth.json: %w", err)
	}
	if t, ok := f.top["tokens"]; ok && len(t) > 0 && string(t) != "null" {
		if err := json.Unmarshal(t, &f.tokens); err != nil {
			return nil, fmt.Errorf("auth.json tokens: %w", err)
		}
	}
	return f, nil
}

func (f *authFile) str(key string) string {
	var s string
	if v, ok := f.tokens[key]; ok {
		_ = json.Unmarshal(v, &s)
	}
	return strings.TrimSpace(s)
}

func (f *authFile) auth() Auth {
	a := Auth{
		AccessToken:  f.str("access_token"),
		RefreshToken: f.str("refresh_token"),
		IDToken:      f.str("id_token"),
		AccountID:    f.str("account_id"),
	}
	if exp := jwtExpiry(a.AccessToken); !exp.IsZero() {
		a.Expires = exp
	}
	if a.AccountID == "" {
		a.AccountID = accountFromIDToken(a.IDToken)
	}
	return a
}

func (f *authFile) set(key, value string) {
	b, _ := json.Marshal(value)
	f.tokens[key] = b
}

func (f *authFile) write(path string, now time.Time) error {
	tokens, err := json.Marshal(f.tokens)
	if err != nil {
		return err
	}
	f.top["tokens"] = tokens
	stamp, _ := json.Marshal(now.UTC().Format(time.RFC3339Nano))
	f.top["last_refresh"] = stamp
	out, err := json.MarshalIndent(f.top, "", "  ")
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".auth.json.kin-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	if _, err := tmp.Write(out); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

func jwtClaims(token string) map[string]any {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return nil
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return nil
	}
	var claims map[string]any
	if json.Unmarshal(raw, &claims) != nil {
		return nil
	}
	return claims
}

func jwtExpiry(token string) time.Time {
	if exp, ok := jwtClaims(token)["exp"].(float64); ok && exp > 0 {
		return time.Unix(int64(exp), 0)
	}
	return time.Time{}
}

func accountFromIDToken(token string) string {
	auth, _ := jwtClaims(token)["https://api.openai.com/auth"].(map[string]any)
	id, _ := auth["chatgpt_account_id"].(string)
	return strings.TrimSpace(id)
}

// refresh exchanges the refresh token at auth.openai.com, as the Codex CLI does.
func refresh(ctx context.Context, client *http.Client, refreshToken string) (access, newRefresh, idToken string, err error) {
	body, _ := json.Marshal(map[string]string{
		"client_id":     ClientID,
		"grant_type":    "refresh_token",
		"refresh_token": refreshToken,
		"scope":         "openid profile email",
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, TokenURL, bytes.NewReader(body))
	if err != nil {
		return "", "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return "", "", "", err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
	if res.StatusCode == http.StatusBadRequest || res.StatusCode == http.StatusUnauthorized {
		// invalid_grant / refresh_token_reused / refresh_token_expired: sign in again
		return "", "", "", fmt.Errorf("%w (%s)", ErrSignedOut, refreshErrorCode(raw))
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return "", "", "", fmt.Errorf("token refresh: HTTP %d", res.StatusCode)
	}
	var out struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		IDToken      string `json:"id_token"`
	}
	if err := json.Unmarshal(raw, &out); err != nil || out.AccessToken == "" {
		return "", "", "", errors.New("token refresh: no access token in the reply")
	}
	return out.AccessToken, out.RefreshToken, out.IDToken, nil
}

func refreshErrorCode(raw []byte) string {
	var e struct {
		Error any `json:"error"`
	}
	_ = json.Unmarshal(raw, &e)
	switch v := e.Error.(type) {
	case string:
		return v
	case map[string]any:
		if code, _ := v["code"].(string); code != "" {
			return code
		}
	}
	return "rejected"
}
