package codexapi

import (
	"net"
	"net/http"
	"strings"
	"time"

	kinproxy "github.com/kai648846760/kin-gateway/worker/internal/proxy"
)

// NewHTTPClient is the slot's way out: through its proxy, or straight out
// when the slot's egress is transparent (the container's network is the exit).
// No overall timeout: a Responses stream lasts as long as the turn; the
// control plane enforces first-byte and idle limits.
func NewHTTPClient(proxyURL, egressMode string) (*http.Client, error) {
	dial := (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	if p := strings.TrimSpace(proxyURL); p != "" && !strings.EqualFold(strings.TrimSpace(egressMode), "transparent") {
		d, err := kinproxy.New(p, 15*time.Second)
		if err != nil {
			return nil, err
		}
		dial = d.DialContext
	}
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dial,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          8,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 3 * time.Minute,
	}
	return &http.Client{
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}
