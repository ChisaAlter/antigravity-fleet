// Package dshrpc is the Go client for a running dsh web process:
// JSON-RPC over HTTP, the WebSocket mux, and the $events stream.
package dshrpc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Endpoint is an authenticated dsh web origin.
type Endpoint struct {
	// Origin is scheme://host:port, without a path.
	Origin string
	// Cookie is the `name=value` pair sent with every request.
	Cookie string
}

// Error is a dsh RPC failure (`result.ok == false`).
type Error struct {
	Code    string
	Message string
	Details json.RawMessage
}

func (e *Error) Error() string {
	if e.Code != "" {
		return e.Code + ": " + e.Message
	}
	return e.Message
}

// Client talks to one dsh web origin.
type Client struct {
	Endpoint Endpoint
	HTTP     *http.Client
}

var (
	defaultCallTimeout = 60 * time.Second
	defaultHTTPClient  = &http.Client{Transport: NewHostTransport()}
)

func (c *Client) http() *http.Client {
	if c.HTTP != nil {
		return c.HTTP
	}
	return defaultHTTPClient
}

// Call posts a Typert Remote client-request and unmarshals result.value into out.
// args must be a JSON object (map or struct); nil becomes {}.
func (c *Client) Call(ctx context.Context, method string, args any, out any) error {
	if err := checkMethod(method); err != nil {
		return err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultCallTimeout)
		defer cancel()
	}
	if args == nil {
		args = map[string]any{}
	}
	rpcID := newID()
	body, err := json.Marshal(map[string]any{
		"type":    "client-request",
		"rpcId":   rpcID,
		"method":  method,
		"payload": map[string]any{"args": args},
	})
	if err != nil {
		return err
	}
	endpoint := strings.TrimRight(c.Endpoint.Origin, "/") + "/api/" + method
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if c.Endpoint.Cookie != "" {
		req.Header.Set("Cookie", c.Endpoint.Cookie)
	}
	res, err := c.http().Do(req)
	if err != nil {
		return &TransportError{Op: method, Err: err}
	}
	defer res.Body.Close()

	limit := int64(32 << 20)
	if method == "session/list" || method == "session/projections" || method == "session/page" || method == "session/events" || method == "session/wait" {
		limit = 128 << 20
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return &TransportError{Op: method, Err: err}
	}
	if int64(len(raw)) > limit {
		return fmt.Errorf("dsh %s: response exceeds bounded wire limit", method)
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return &HTTPError{Op: method, Status: res.StatusCode, Body: clip(raw, 240)}
	}

	var parsed struct {
		Type   string `json:"type"`
		RPCID  string `json:"rpcId"`
		Result struct {
			OK    bool            `json:"ok"`
			Value json.RawMessage `json:"value"`
			Error *struct {
				Code    string          `json:"code"`
				Message string          `json:"message"`
				Details json.RawMessage `json:"details"`
			} `json:"error"`
		} `json:"result"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return fmt.Errorf("dsh %s: non-JSON HTTP %d: %s", method, res.StatusCode, clip(raw, 240))
	}
	if parsed.Type != "server-response" || parsed.RPCID != rpcID {
		return fmt.Errorf("dsh %s: invalid response envelope", method)
	}
	if !parsed.Result.OK {
		message := method + " failed"
		code := ""
		var details json.RawMessage
		if parsed.Result.Error != nil {
			if parsed.Result.Error.Message != "" {
				message = parsed.Result.Error.Message
			}
			code = parsed.Result.Error.Code
			details = parsed.Result.Error.Details
		}
		return &Error{Code: code, Message: message, Details: details}
	}
	value := parsed.Result.Value
	if out == nil || len(value) == 0 || string(value) == "null" {
		return nil
	}
	if err := json.Unmarshal(value, out); err != nil {
		return fmt.Errorf("dsh %s: decode value: %w", method, err)
	}
	return nil
}

func checkMethod(method string) error {
	ns, verb, ok := strings.Cut(method, "/")
	if !ok || ns == "" || verb == "" || strings.Contains(verb, "/") || strings.HasPrefix(method, "/") {
		return fmt.Errorf("dsh: method is not namespace/verb: %s", method)
	}
	return nil
}

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func clip(b []byte, n int) string {
	s := strings.TrimSpace(string(b))
	if len(s) <= n {
		return s
	}
	return s[:n]
}
