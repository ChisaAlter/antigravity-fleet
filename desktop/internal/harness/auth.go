package harness

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"syscall"
	"time"
)

const authCookiePrefix = "dsh-auth-"

// Endpoint is an authenticated dsh web origin.
type Endpoint struct {
	// Origin is scheme://host:port, without a path.
	Origin string
	// Cookie is the `name=value` pair sent with every request.
	Cookie string
}

// Redeem trades the one-shot launch token in readyURL for the session cookie.
// A URL without a token is an open server and needs no cookie.
func Redeem(ctx context.Context, client *http.Client, readyURL string) (Endpoint, error) {
	parsed, err := url.Parse(readyURL)
	if err != nil {
		return Endpoint{}, err
	}
	endpoint := Endpoint{Origin: parsed.Scheme + "://" + parsed.Host}
	if parsed.Query().Get("token") == "" {
		return endpoint, nil
	}
	if client == nil {
		client = http.DefaultClient
	}
	noRedirect := *client
	noRedirect.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, readyURL, nil)
	if err != nil {
		return Endpoint{}, err
	}
	res, err := noRedirect.Do(req)
	if err != nil {
		return Endpoint{}, err
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	for _, cookie := range res.Cookies() {
		if strings.HasPrefix(cookie.Name, authCookiePrefix) {
			endpoint.Cookie = cookie.Name + "=" + cookie.Value
			return endpoint, nil
		}
	}
	return Endpoint{}, &redeemStatusError{status: res.StatusCode}
}

type redeemStatusError struct{ status int }

func (e *redeemStatusError) Error() string {
	return fmt.Sprintf("dsh web answered %d without a session cookie", e.status)
}

var redeemBackoff = []time.Duration{250 * time.Millisecond, 500 * time.Millisecond, time.Second}

// redeemWithRetry repeats transient exchange failures while the Host routes settle.
func redeemWithRetry(ctx context.Context, client *http.Client, readyURL string) (Endpoint, error) {
	endpoint, err := Redeem(ctx, client, readyURL)
	for attempt := 0; err != nil && attempt < len(redeemBackoff) && redeemRetryable(err) && ctx.Err() == nil; attempt++ {
		timer := time.NewTimer(redeemBackoff[attempt])
		select {
		case <-ctx.Done():
			timer.Stop()
			return endpoint, err
		case <-timer.C:
		}
		endpoint, err = Redeem(ctx, client, readyURL)
	}
	return endpoint, err
}

func redeemRetryable(err error) bool {
	var status *redeemStatusError
	if errors.As(err, &status) {
		return status.status == http.StatusTooManyRequests || status.status >= 500
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	for _, errno := range []syscall.Errno{
		syscall.ECONNRESET,
		syscall.ECONNREFUSED,
		syscall.ECONNABORTED,
		syscall.ETIMEDOUT,
		syscall.EPIPE,
		syscall.EHOSTUNREACH,
		syscall.ENETUNREACH,
	} {
		if errors.Is(err, errno) {
			return true
		}
	}
	text := strings.ToLower(err.Error())
	return strings.Contains(text, "actively refused") ||
		strings.Contains(text, "forcibly closed") ||
		strings.Contains(text, "connection refused") ||
		strings.Contains(text, "connection reset") ||
		strings.Contains(text, "timeout") ||
		strings.Contains(text, "timed out")
}
