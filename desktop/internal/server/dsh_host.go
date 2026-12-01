package server

import (
	"errors"
	"fmt"

	"agy-captain-desktop/internal/dshrpc"
)

var errDSHHostNotConfigured = errors.New("dsh host bridge is not configured")

// DSHHostBridge is the server-layer handle to the desktop-owned DSH Host.
// Implementations must be safe for concurrent use and must not expose the Host
// auth cookie through diagnostics.
type DSHHostBridge interface {
	Endpoint() (dshrpc.Endpoint, error)
	Snapshot() DSHHostSnapshot
}

// DSHHostSnapshot is the redacted diagnostic face of the desktop-owned Host.
type DSHHostSnapshot struct {
	State          string `json:"state"`
	Origin         string `json:"origin,omitempty"`
	Port           int    `json:"port,omitempty"`
	Generation     int    `json:"generation,omitempty"`
	Attempt        int    `json:"attempt,omitempty"`
	RuntimeFailure bool   `json:"runtimeFailure,omitempty"`
	Error          string `json:"error,omitempty"`
	RPCValidated   bool   `json:"rpcValidated"`
	RPCError       string `json:"rpcError,omitempty"`
	MuxValidated   bool   `json:"muxValidated"`
	MuxError       string `json:"muxError,omitempty"`
}

// DSHHostEndpoint returns the authenticated Host endpoint for future DSH RPC
// consumers inside the server layer. Startup is asynchronous; callers receive
// an explicit state error instead of blocking when the Host is unavailable.
func (s *Server) DSHHostEndpoint() (dshrpc.Endpoint, error) {
	if s == nil || s.dshHost == nil {
		return dshrpc.Endpoint{}, errDSHHostNotConfigured
	}
	endpoint, err := s.dshHost.Endpoint()
	if err != nil {
		return dshrpc.Endpoint{}, fmt.Errorf("dsh host endpoint unavailable: %w", err)
	}
	return endpoint, nil
}

// DSHHostSnapshot returns the redacted Host diagnostics surfaced by healthz.
func (s *Server) DSHHostSnapshot() DSHHostSnapshot {
	if s == nil || s.dshHost == nil {
		return DSHHostSnapshot{
			State: "unconfigured",
			Error: errDSHHostNotConfigured.Error(),
		}
	}
	return s.dshHost.Snapshot()
}
