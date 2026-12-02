package dshrpc

import (
	"encoding/json"
	"fmt"
)

// MuxPath is the WebSocket route for every Typert Remote stream.
const MuxPath = "/api/remote.mux"

// Stream frame discriminators (JSON text messages on the mux socket).
const (
	FrameOpen   = "open"
	FrameItem   = "item"
	FrameEnd    = "end"
	FrameCancel = "cancel"
	FrameError  = "error"
)

// EventsEndpoint is the Gateway-internal stream for Cordis events.
const EventsEndpoint = "$events"

// EventsStreamPayload is the empty open payload for $events.
var EventsStreamPayload = json.RawMessage(`{"args":{}}`)

// ClientFrame is one browser→Host mux message.
type ClientFrame struct {
	Type     string          `json:"type"`
	StreamID string          `json:"streamId"`
	Endpoint string          `json:"endpoint,omitempty"`
	Payload  json.RawMessage `json:"payload,omitempty"`
	Value    json.RawMessage `json:"value,omitempty"`
}

// ServerFrame is one Host→browser mux message.
type ServerFrame struct {
	Type     string          `json:"type"`
	StreamID string          `json:"streamId"`
	Value    json.RawMessage `json:"value,omitempty"`
	Error    *StreamFailure  `json:"error,omitempty"`
}

// StreamFailure is the carrier-safe error on a server error frame.
type StreamFailure struct {
	Code    string          `json:"code"`
	Message string          `json:"message"`
	Details json.RawMessage `json:"details"`
}

func (e *StreamFailure) Error() string {
	if e == nil {
		return "dsh mux: stream failure"
	}
	if e.Code != "" {
		return e.Code + ": " + e.Message
	}
	return e.Message
}

// Validate checks one client frame before it reaches the shared carrier.
func (f ClientFrame) Validate() error {
	switch f.Type {
	case FrameOpen:
		if f.StreamID == "" || f.Endpoint == "" {
			return fmt.Errorf("dsh mux: open requires streamId and endpoint")
		}
		return nil
	case FrameItem:
		if f.StreamID == "" {
			return fmt.Errorf("dsh mux: item requires streamId")
		}
		return nil
	case FrameEnd, FrameCancel:
		if f.StreamID == "" {
			return fmt.Errorf("dsh mux: %s requires streamId", f.Type)
		}
		return nil
	default:
		return fmt.Errorf("dsh mux: unknown client frame type %q", f.Type)
	}
}

// Validate checks one server frame before it is delivered to a logical stream.
func (f ServerFrame) Validate() error {
	switch f.Type {
	case FrameItem, FrameEnd:
		if f.StreamID == "" {
			return fmt.Errorf("dsh mux: %s requires streamId", f.Type)
		}
		return nil
	case FrameError:
		if f.StreamID == "" || f.Error == nil {
			return fmt.Errorf("dsh mux: error requires streamId and error")
		}
		return nil
	default:
		return fmt.Errorf("dsh mux: unknown server frame type %q", f.Type)
	}
}
