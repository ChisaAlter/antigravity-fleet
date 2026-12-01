package dshrpc

import (
	"context"
	"encoding/json"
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
// invoke a model; execution begins only when a session control/submit RPC is made.
func (c *Client) CreateSession(ctx context.Context, request SessionCreateRequest) (*SessionCreateValue, error) {
	var result SessionCreateValue
	if err := c.Call(ctx, "session/create", map[string]any{"request": request}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}
