package dshrpc

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestCallPostsClientRequestEnvelope(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/session/list" {
			t.Errorf("path = %q", r.URL.Path)
		}
		if got := r.Header.Get("Cookie"); got != "dsh-auth-test=abc" {
			t.Errorf("cookie = %q", got)
		}
		var envelope struct {
			Type    string `json:"type"`
			RPCID   string `json:"rpcId"`
			Method  string `json:"method"`
			Payload struct {
				Args map[string]json.RawMessage `json:"args"`
			} `json:"payload"`
		}
		if err := json.NewDecoder(r.Body).Decode(&envelope); err != nil {
			t.Errorf("decode envelope: %v", err)
			return
		}
		if envelope.Type != "client-request" || envelope.Method != "session/list" || envelope.RPCID == "" {
			t.Errorf("envelope = %#v", envelope)
		}
		if _, ok := envelope.Payload.Args["_request"]; !ok {
			t.Errorf("session/list args missing _request: %#v", envelope.Payload.Args)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type":  "server-response",
			"rpcId": envelope.RPCID,
			"result": map[string]any{
				"ok":    true,
				"value": map[string]any{"items": []any{map[string]any{"sessionId": "s1", "updatedAt": 1, "running": false, "blank": true, "agentAvailable": true}}},
			},
		})
	}))
	defer server.Close()

	client := &Client{Endpoint: Endpoint{Origin: server.URL, Cookie: "dsh-auth-test=abc"}}
	sessions, err := client.ListSessions(context.Background())
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}
	if len(sessions.Items) != 1 || sessions.Items[0].SessionID != "s1" {
		t.Fatalf("sessions = %#v", sessions.Items)
	}
}

func TestCallDecodesHostError(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var envelope struct {
			RPCID string `json:"rpcId"`
		}
		_ = json.NewDecoder(r.Body).Decode(&envelope)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"type":  "server-response",
			"rpcId": envelope.RPCID,
			"result": map[string]any{
				"ok": false,
				"error": map[string]any{
					"code":    "gateway/arguments-invalid",
					"message": "bad args",
				},
			},
		})
	}))
	defer server.Close()

	client := &Client{Endpoint: Endpoint{Origin: server.URL}}
	err := client.Call(context.Background(), "session/create", map[string]any{"request": map[string]any{}}, nil)
	var rpcErr *Error
	if !errors.As(err, &rpcErr) {
		t.Fatalf("error = %T %v, want *Error", err, err)
	}
	if rpcErr.Code != "gateway/arguments-invalid" || rpcErr.Message != "bad args" {
		t.Fatalf("rpcErr = %#v", rpcErr)
	}
}
