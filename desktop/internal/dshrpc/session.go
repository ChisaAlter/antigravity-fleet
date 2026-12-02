package dshrpc

import (
	"context"
	"encoding/json"
	"fmt"
)

// SessionCreatePresentation carries optional UI presentation metadata.
type SessionCreatePresentation struct {
	Owner            string `json:"owner"`
	Title            string `json:"title"`
	WorkingDirectory string `json:"workingDirectory,omitempty"`
	Composer         string `json:"composer,omitempty"`
}

// SessionCreateRequest is the request payload of session/create.
type SessionCreateRequest struct {
	WorkspaceID  string                     `json:"workspaceId,omitempty"`
	Cwd          string                     `json:"cwd,omitempty"`
	SessionID    string                     `json:"sessionId,omitempty"`
	AgentPreset  string                     `json:"agentPreset,omitempty"`
	Presentation *SessionCreatePresentation `json:"presentation,omitempty"`
}

// SessionCreateValue is the result payload of session/create.
type SessionCreateValue struct {
	SessionID   string `json:"sessionId"`
	AgentPreset string `json:"agentPreset,omitempty"`
}

// SessionListItem is the stable scalar face of one session/list item. Complex
// projection state remains available as raw JSON for later projection consumers.
type SessionListItem struct {
	AgentAvailable  bool            `json:"agentAvailable"`
	FormatStatus    string          `json:"formatStatus,omitempty"`
	SessionID       string          `json:"sessionId"`
	UpdatedAt       float64         `json:"updatedAt"`
	Running         bool            `json:"running"`
	Blank           bool            `json:"blank"`
	ParentSessionID string          `json:"parentSessionId,omitempty"`
	Origin          string          `json:"origin,omitempty"`
	Cwd             string          `json:"cwd,omitempty"`
	Projections     json.RawMessage `json:"projections,omitempty"`
}

// SessionListValue is the result payload of session/list.
type SessionListValue struct {
	Items []SessionListItem `json:"items"`
}

// ListSessions lists sessions known to the Host. It does not start an agent.
func (c *Client) ListSessions(ctx context.Context) (*SessionListValue, error) {
	var result SessionListValue
	if err := c.Call(ctx, "session/list", map[string]any{"_request": map[string]any{}}, &result); err != nil {
		return nil, err
	}
	if result.Items == nil {
		result.Items = []SessionListItem{}
	}
	return &result, nil
}

// CreateSession creates a Host session object. It does not submit a prompt or
// invoke a model; execution begins only when session/prompt is made.
func (c *Client) CreateSession(ctx context.Context, request SessionCreateRequest) (*SessionCreateValue, error) {
	var result SessionCreateValue
	if err := c.Call(ctx, "session/create", map[string]any{"request": request}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

// PromptContentPart is the text-only prompt content form used by hostprobe.
type PromptContentPart struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
}

// SessionPromptRequest is the request payload of session/prompt.
type SessionPromptRequest struct {
	RequestID string              `json:"requestId"`
	SessionID string              `json:"sessionId"`
	Mode      string              `json:"mode"`
	Content   []PromptContentPart `json:"content"`
}

// SessionPromptValue is the acknowledgement payload of session/prompt.
type SessionPromptValue struct {
	Accepted bool `json:"accepted"`
}

// PromptSession admits one user prompt to an existing session.
func (c *Client) PromptSession(ctx context.Context, request SessionPromptRequest) error {
	var result SessionPromptValue
	if err := c.Call(ctx, "session/prompt", map[string]any{"request": request}, &result); err != nil {
		return err
	}
	if !result.Accepted {
		return fmt.Errorf("session/prompt did not acknowledge acceptance")
	}
	return nil
}

// SessionState is the passive state payload of session/state.
type SessionState struct {
	Cursor       int             `json:"cursor"`
	Active       bool            `json:"active"`
	Running      bool            `json:"running"`
	Queue        json.RawMessage `json:"queue"`
	PendingInput []string        `json:"pendingInput"`
}

// SessionWireEvent is one raw durable session event on the Remote wire.
type SessionWireEvent struct {
	Type string          `json:"type"`
	Seq  int             `json:"seq"`
	Time float64         `json:"time"`
	Data json.RawMessage `json:"data"`
}

// SessionHistoryRecord is the type:event wrapper used by events and wait output.
type SessionHistoryRecord struct {
	Type  string           `json:"type"`
	Event SessionWireEvent `json:"event"`
}

// SessionWaitRequest is the request payload of session/wait.
type SessionWaitRequest struct {
	SessionID   string `json:"sessionId"`
	TimeoutMs   int    `json:"timeoutMs,omitempty"`
	AfterSeq    int    `json:"afterSeq,omitempty"`
	MaxMessages int    `json:"maxMessages,omitempty"`
}

// SessionWaitValue is the bounded result payload of session/wait.
type SessionWaitValue struct {
	Reason string       `json:"reason"`
	State  SessionState `json:"state"`
	Output struct {
		Records   []SessionHistoryRecord `json:"records"`
		Truncated bool                   `json:"truncated"`
	} `json:"output"`
}

// WaitSession waits for session quiescence or pending input with bounded output.
func (c *Client) WaitSession(ctx context.Context, request SessionWaitRequest) (*SessionWaitValue, error) {
	var result SessionWaitValue
	if err := c.Call(ctx, "session/wait", map[string]any{"request": request}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

// SessionAddress selects an ordinary session or direct subagent history address.
type SessionAddress struct {
	Kind            string `json:"kind"`
	SessionID       string `json:"sessionId,omitempty"`
	ParentSessionID string `json:"parentSessionId,omitempty"`
	ChildSessionID  string `json:"childSessionId,omitempty"`
	Mode            string `json:"mode,omitempty"`
}

// SessionPageRequest is the request payload of session/events.
type SessionPageRequest struct {
	Address     SessionAddress `json:"address"`
	BeforeSeq   int            `json:"beforeSeq,omitempty"`
	MaxMessages int            `json:"maxMessages,omitempty"`
}

// SessionEventsPage is one message-aligned backwards history page.
type SessionEventsPage struct {
	Cursor  int                    `json:"cursor"`
	Records []SessionHistoryRecord `json:"records"`
	HasMore bool                   `json:"hasMore"`
}

// SessionEvents reads one cold-safe message-aligned history page.
func (c *Client) SessionEvents(ctx context.Context, request SessionPageRequest) (*SessionEventsPage, error) {
	var result SessionEventsPage
	if err := c.Call(ctx, "session/events", map[string]any{"request": request}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

// ModelCatalogModel is the scalar face of one routable model.
type ModelCatalogModel struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// ModelProviderGroup is one provider group in session/modelCatalog.
type ModelProviderGroup struct {
	ID     string              `json:"id"`
	Name   string              `json:"name"`
	Models []ModelCatalogModel `json:"models"`
}

// ModelCatalog is the deployment default and currently routable provider groups.
type ModelCatalog struct {
	Default struct {
		Provider string `json:"provider"`
		Model    string `json:"model"`
	} `json:"default"`
	RoutableProviders []string             `json:"routableProviders"`
	Groups            []ModelProviderGroup `json:"groups"`
	Failures          []map[string]any     `json:"failures"`
}

// SessionModelCatalog reads the currently routable model catalog.
func (c *Client) SessionModelCatalog(ctx context.Context) (*ModelCatalog, error) {
	var result ModelCatalog
	if err := c.Call(ctx, "session/modelCatalog", map[string]any{}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}
