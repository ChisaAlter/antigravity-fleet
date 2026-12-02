package dshrpc

import (
	"context"
	"encoding/json"
	"fmt"
	"sync"
)

// Event downlink item discriminators inside $events stream values.
const (
	EventReady     = "ready"
	EventEmit      = "emit"
	EventWaterfall = "waterfall"
	EventCancel    = "cancel"
)

// EventsReady is the first $events item for one client generation.
type EventsReady struct {
	Type     string `json:"type"`
	ClientID string `json:"clientId"`
	Host     struct {
		Home string `json:"home"`
	} `json:"host"`
}

// EventsEmit is a Host notification.
type EventsEmit struct {
	Type  string            `json:"type"`
	Event string            `json:"event"`
	Args  []json.RawMessage `json:"args"`
}

// EventsWaterfall is a pending agent-scoped Host request.
type EventsWaterfall struct {
	Type    string          `json:"type"`
	Event   string          `json:"event"`
	EventID string          `json:"eventId"`
	AgentID string          `json:"agentId"`
	Request json.RawMessage `json:"request"`
}

// EventsCancel cancels a previously delivered waterfall.
type EventsCancel struct {
	Type    string `json:"type"`
	EventID string `json:"eventId"`
}

// EventResult is POST /api/$events/result.
type EventResult struct {
	ClientID string             `json:"clientId"`
	EventID  string             `json:"eventId"`
	Outcome  EventResultOutcome `json:"outcome"`
}

// EventResultOutcome is one of next / result / rejected.
type EventResultOutcome struct {
	Kind  string          `json:"kind"`
	Value json.RawMessage `json:"value,omitempty"`
	Error *EventRejection `json:"error,omitempty"`
}

// EventRejection is a client listener failure.
type EventRejection struct {
	Name    string          `json:"name"`
	Message string          `json:"message"`
	Code    string          `json:"code,omitempty"`
	Details json.RawMessage `json:"details,omitempty"`
}

// EventResultNext builds an unhandled-waterfall continuation.
func EventResultNext(clientID, eventID string) EventResult {
	return EventResult{
		ClientID: clientID,
		EventID:  eventID,
		Outcome:  EventResultOutcome{Kind: "next"},
	}
}

// EventsHandler receives $events downlink frames. Waterfall handlers that
// return (nil, nil) cause an automatic "next" reply.
type EventsHandler interface {
	OnReady(ready EventsReady)
	OnEmit(emit EventsEmit)
	OnWaterfall(wf EventsWaterfall) (outcome *EventResultOutcome, err error)
	OnCancel(cancel EventsCancel)
}

// EventsFuncs adapts functions to EventsHandler; nil funcs are no-ops / next.
type EventsFuncs struct {
	Ready     func(EventsReady)
	Emit      func(EventsEmit)
	Waterfall func(EventsWaterfall) (*EventResultOutcome, error)
	Cancel    func(EventsCancel)
}

func (f EventsFuncs) OnReady(ready EventsReady) {
	if f.Ready != nil {
		f.Ready(ready)
	}
}

func (f EventsFuncs) OnEmit(emit EventsEmit) {
	if f.Emit != nil {
		f.Emit(emit)
	}
}

func (f EventsFuncs) OnWaterfall(wf EventsWaterfall) (*EventResultOutcome, error) {
	if f.Waterfall != nil {
		return f.Waterfall(wf)
	}
	return nil, nil
}

func (f EventsFuncs) OnCancel(cancel EventsCancel) {
	if f.Cancel != nil {
		f.Cancel(cancel)
	}
}

// EventsSession owns one $events logical stream generation.
type EventsSession struct {
	ClientID string
	Home     string

	client *Client
	mu     sync.Mutex
}

type eventEnvelope struct {
	Type     string `json:"type"`
	ClientID string `json:"clientId"`
	Host     struct {
		Home string `json:"home"`
	} `json:"host"`
	Event   string            `json:"event"`
	Args    []json.RawMessage `json:"args"`
	EventID string            `json:"eventId"`
	AgentID string            `json:"agentId"`
	Request json.RawMessage   `json:"request"`
}

func (e eventEnvelope) ready() EventsReady {
	out := EventsReady{Type: e.Type, ClientID: e.ClientID}
	out.Host.Home = e.Host.Home
	return out
}

func (e eventEnvelope) emit() EventsEmit {
	return EventsEmit{Type: e.Type, Event: e.Event, Args: e.Args}
}

func (e eventEnvelope) waterfall() EventsWaterfall {
	return EventsWaterfall{Type: e.Type, Event: e.Event, EventID: e.EventID, AgentID: e.AgentID, Request: e.Request}
}

func (e eventEnvelope) cancel() EventsCancel {
	return EventsCancel{Type: e.Type, EventID: e.EventID}
}

// FollowEvents dials the mux if needed, opens $events, and dispatches until ctx
// ends or the stream ends. Unhandled waterfalls are answered with outcome next.
func (c *Client) FollowEvents(ctx context.Context, mux *Mux, handler EventsHandler) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if mux == nil {
		return fmt.Errorf("dsh events: nil mux")
	}
	if handler == nil {
		handler = EventsFuncs{}
	}
	if err := mux.Dial(ctx); err != nil {
		return err
	}
	stream, err := mux.Open(ctx, EventsEndpoint, EventsStreamPayload)
	if err != nil {
		return err
	}
	defer stream.Cancel()

	session := &EventsSession{client: c}
	for {
		raw, err := stream.Recv(ctx)
		if err != nil {
			if err == ErrStreamEnd {
				return nil
			}
			return err
		}
		var envelope eventEnvelope
		if err := json.Unmarshal(raw, &envelope); err != nil {
			return fmt.Errorf("dsh events: item: %w", err)
		}
		if err := session.dispatchEnvelope(ctx, handler, envelope); err != nil {
			return err
		}
	}
}

func (s *EventsSession) dispatchEnvelope(ctx context.Context, handler EventsHandler, envelope eventEnvelope) error {
	switch envelope.Type {
	case EventReady:
		ready := envelope.ready()
		s.mu.Lock()
		s.ClientID = ready.ClientID
		s.Home = ready.Host.Home
		s.mu.Unlock()
		handler.OnReady(ready)
		return nil
	case EventEmit:
		handler.OnEmit(envelope.emit())
		return nil
	case EventWaterfall:
		return s.answerWaterfall(ctx, handler, envelope.waterfall())
	case EventCancel:
		handler.OnCancel(envelope.cancel())
		return nil
	default:
		return fmt.Errorf("dsh events: unknown item type %q", envelope.Type)
	}
}

func (s *EventsSession) answerWaterfall(ctx context.Context, handler EventsHandler, wf EventsWaterfall) error {
	s.mu.Lock()
	clientID := s.ClientID
	s.mu.Unlock()
	if clientID == "" {
		return fmt.Errorf("dsh events: waterfall before ready")
	}
	outcome, err := handler.OnWaterfall(wf)
	result := EventResult{ClientID: clientID, EventID: wf.EventID}
	if err != nil {
		result.Outcome = EventResultOutcome{Kind: "rejected", Error: &EventRejection{Name: "Error", Message: err.Error()}}
	} else if outcome == nil {
		result = EventResultNext(clientID, wf.EventID)
	} else {
		result.Outcome = *outcome
	}
	return s.client.PostEventResult(ctx, result)
}

// PostEventResult answers one Host waterfall through the authenticated RPC envelope.
func (c *Client) PostEventResult(ctx context.Context, result EventResult) error {
	if result.ClientID == "" || result.EventID == "" || result.Outcome.Kind == "" {
		return fmt.Errorf("dsh events: incomplete result")
	}
	return c.Call(ctx, "$events/result", result, nil)
}
