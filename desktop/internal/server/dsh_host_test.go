package server

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"agy-captain-desktop/internal/dshrpc"
)

type fakeDSHHostBridge struct {
	endpoint dshrpc.Endpoint
	err      error
	snapshot DSHHostSnapshot
}

func (f fakeDSHHostBridge) Endpoint() (dshrpc.Endpoint, error) {
	return f.endpoint, f.err
}

func (f fakeDSHHostBridge) Snapshot() DSHHostSnapshot {
	return f.snapshot
}

func TestDSHHostEndpointUsesInjectedBridge(t *testing.T) {
	want := dshrpc.Endpoint{Origin: "http://127.0.0.1:3180", Cookie: "dsh-auth-test=secret"}
	s := &Server{dshHost: fakeDSHHostBridge{endpoint: want}}

	got, err := s.DSHHostEndpoint()
	if err != nil {
		t.Fatalf("DSHHostEndpoint: %v", err)
	}
	if got != want {
		t.Fatalf("DSHHostEndpoint = %#v, want %#v", got, want)
	}
}

func TestDSHHostEndpointReturnsExplicitUnavailableErrors(t *testing.T) {
	t.Run("not configured", func(t *testing.T) {
		s := &Server{}
		_, err := s.DSHHostEndpoint()
		if err == nil || !strings.Contains(err.Error(), "not configured") {
			t.Fatalf("DSHHostEndpoint error = %v, want not-configured error", err)
		}
	})

	t.Run("bridge state", func(t *testing.T) {
		s := &Server{dshHost: fakeDSHHostBridge{err: errors.New("host is starting")}}
		_, err := s.DSHHostEndpoint()
		if err == nil || !strings.Contains(err.Error(), "host is starting") {
			t.Fatalf("DSHHostEndpoint error = %v, want host state error", err)
		}
	})
}

func TestDSHHostSnapshotHasNoCookieField(t *testing.T) {
	s := &Server{dshHost: fakeDSHHostBridge{snapshot: DSHHostSnapshot{
		State:        "ready",
		Origin:       "http://127.0.0.1:3180",
		RPCValidated: true,
		MuxValidated: true,
	}}}
	snapshot := s.DSHHostSnapshot()
	if snapshot.State != "ready" || snapshot.Origin == "" || !snapshot.RPCValidated || !snapshot.MuxValidated {
		t.Fatalf("unexpected snapshot: %#v", snapshot)
	}
	raw, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatalf("marshal snapshot: %v", err)
	}
	if strings.Contains(strings.ToLower(string(raw)), "cookie") {
		t.Fatalf("snapshot diagnostics expose cookie material: %s", raw)
	}
}
