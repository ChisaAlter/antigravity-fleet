package dshrpc

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestMuxOpenRecvAndStreamEnd(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != MuxPath {
			http.NotFound(w, r)
			return
		}
		if got := r.Header.Get("Cookie"); got != "dsh-auth-test=abc" {
			t.Errorf("cookie = %q", got)
		}
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			t.Errorf("accept: %v", err)
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "test done")

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var open ClientFrame
		if err := wsjson.Read(ctx, conn, &open); err != nil {
			t.Errorf("read open: %v", err)
			return
		}
		if open.Type != FrameOpen || open.Endpoint != "fixture/stream" || open.StreamID == "" {
			t.Errorf("open = %#v", open)
			return
		}
		value := json.RawMessage(`{"ok":true}`)
		if err := wsjson.Write(ctx, conn, ServerFrame{Type: FrameItem, StreamID: open.StreamID, Value: value}); err != nil {
			t.Errorf("write item: %v", err)
			return
		}
		if err := wsjson.Write(ctx, conn, ServerFrame{Type: FrameEnd, StreamID: open.StreamID}); err != nil {
			t.Errorf("write end: %v", err)
		}
	}))
	defer server.Close()

	mux := &Mux{
		Endpoint:     Endpoint{Origin: server.URL, Cookie: "dsh-auth-test=abc"},
		PingInterval: -1,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := mux.Dial(ctx); err != nil {
		t.Fatalf("Dial: %v", err)
	}
	stream, err := mux.Open(ctx, "fixture/stream", map[string]any{"args": map[string]any{}})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	raw, err := stream.Recv(ctx)
	if err != nil {
		t.Fatalf("Recv item: %v", err)
	}
	var item struct {
		OK bool `json:"ok"`
	}
	if err := json.Unmarshal(raw, &item); err != nil || !item.OK {
		t.Fatalf("item raw=%s err=%v", raw, err)
	}
	if _, err := stream.Recv(ctx); !errors.Is(err, ErrStreamEnd) {
		t.Fatalf("second Recv error = %v, want ErrStreamEnd", err)
	}
	if err := mux.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}

func TestFollowEventsDispatchesReady(t *testing.T) {
	t.Parallel()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer conn.Close(websocket.StatusNormalClosure, "test done")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		var open ClientFrame
		if err := wsjson.Read(ctx, conn, &open); err != nil {
			return
		}
		if open.Endpoint != EventsEndpoint {
			t.Errorf("endpoint = %q", open.Endpoint)
			return
		}
		var payload struct {
			Args map[string]any `json:"args"`
		}
		if err := json.Unmarshal(open.Payload, &payload); err != nil || payload.Args == nil {
			t.Errorf("$events payload = %s err=%v", open.Payload, err)
			return
		}
		value := json.RawMessage(`{"type":"ready","clientId":"client-1","host":{"home":"/fixture-home"}}`)
		_ = wsjson.Write(ctx, conn, ServerFrame{Type: FrameItem, StreamID: open.StreamID, Value: value})
		// The client cancellation path sends one logical cancel frame; reading it
		// keeps the fixture open exactly as long as the behavior under test.
		var cancelFrame ClientFrame
		_ = wsjson.Read(ctx, conn, &cancelFrame)
	}))
	defer server.Close()

	mux := &Mux{
		Endpoint:     Endpoint{Origin: server.URL},
		PingInterval: -1,
	}
	ctx, cancel := context.WithCancel(context.Background())
	readyCh := make(chan EventsReady, 1)
	errCh := make(chan error, 1)
	client := &Client{Endpoint: Endpoint{Origin: server.URL}}
	go func() {
		errCh <- client.FollowEvents(ctx, mux, EventsFuncs{Ready: func(ready EventsReady) {
			readyCh <- ready
		}})
	}()

	select {
	case ready := <-readyCh:
		if ready.ClientID != "client-1" || ready.Host.Home != "/fixture-home" {
			t.Fatalf("ready = %#v", ready)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for $events ready")
	}
	cancel()
	select {
	case err := <-errCh:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("FollowEvents error = %v, want context.Canceled", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("FollowEvents did not stop after cancellation")
	}
	_ = mux.Close()
}
