// Package oauthtransport contains the network transport used only by OAuth
// login, authorization-code exchange and refresh. Inference never uses this
// package: the native driver starts the official Claude Code executable inside
// each slot and owns that process's network path.
package oauthtransport

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	kinproxy "github.com/kai648846760/kin-gateway/worker/internal/proxy"
	"github.com/imroc/req/v3"
)

// NewOAuthHTTPClient creates the browser-compatible transport used for OAuth
// authorization, authorization-code exchange and refresh. It does not attach
// an OAuth credential or send Messages API requests.
func NewOAuthHTTPClient(proxyURL string, proxyRequired bool, timeout time.Duration) (*http.Client, error) {
	if strings.TrimSpace(proxyURL) == "" {
		if proxyRequired {
			return nil, errors.New("slot proxy is required for OAuth refresh")
		}
		return refuseHTTPClient(timeout), nil
	}
	dialContext, _, err := slotDialers(proxyURL, proxyRequired)
	if err != nil {
		if strings.Contains(err.Error(), "slot proxy is required") {
			return nil, errors.New("slot proxy is required for OAuth refresh")
		}
		return nil, err
	}
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	client := req.C().
		SetTimeout(timeout).
		ImpersonateChrome().
		SetCookieJar(nil).
		SetProxy(noProxy).
		SetDial(dialContext)
	client.GetClient().CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return errors.New("OAuth redirects are disabled")
	}
	return client.GetClient(), nil
}

// NewTransparentOAuthHTTPClient is the local-egress variant of the OAuth
// transport. The native Claude process, not this client, performs inference.
func NewTransparentOAuthHTTPClient(timeout time.Duration) (*http.Client, error) {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	dial := (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	client := req.C().
		SetTimeout(timeout).
		ImpersonateChrome().
		SetCookieJar(nil).
		SetProxy(noProxy).
		SetDial(dial)
	client.GetClient().CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return errors.New("OAuth redirects are disabled")
	}
	return client.GetClient(), nil
}

func noProxy(*http.Request) (*url.URL, error) {
	return nil, nil
}

func slotDialers(proxyURL string, proxyRequired bool) (dial, dialTLS func(context.Context, string, string) (net.Conn, error), err error) {
	if strings.TrimSpace(proxyURL) != "" {
		socks, socksErr := kinproxy.New(proxyURL, 15*time.Second)
		if socksErr != nil {
			return nil, nil, socksErr
		}
		tlsCfg := &tls.Config{MinVersion: tls.VersionTLS12}
		return socks.DialContext, func(ctx context.Context, network, addr string) (net.Conn, error) {
			raw, dialErr := socks.DialContext(ctx, network, addr)
			if dialErr != nil {
				return nil, dialErr
			}
			host, _, splitErr := net.SplitHostPort(addr)
			if splitErr != nil {
				_ = raw.Close()
				return nil, splitErr
			}
			cfg := tlsCfg.Clone()
			cfg.ServerName = host
			conn := tls.Client(raw, cfg)
			if hsErr := conn.HandshakeContext(ctx); hsErr != nil {
				_ = raw.Close()
				return nil, hsErr
			}
			return conn, nil
		}, nil
	}
	if proxyRequired {
		return nil, nil, errors.New("slot proxy is required")
	}
	refuse := func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("slot proxy is required")
	}
	return refuse, refuse, nil
}

func refuseHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	refuse := func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("slot proxy is required")
	}
	client := req.C().
		SetTimeout(timeout).
		SetCookieJar(nil).
		SetProxy(noProxy).
		SetDial(refuse)
	httpClient := client.GetClient()
	httpClient.CheckRedirect = func(_ *http.Request, _ []*http.Request) error {
		return errors.New("OAuth redirects are disabled")
	}
	return httpClient
}
