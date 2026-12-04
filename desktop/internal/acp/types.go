package acp

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// RPCError represents a JSON-RPC 2.0 error object.
type RPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	if len(e.Data) > 0 {
		return fmt.Sprintf("acp rpc error %d: %s (%s)", e.Code, e.Message, string(e.Data))
	}
	return fmt.Sprintf("acp rpc error %d: %s", e.Code, e.Message)
}

// IsAuthRequiredError reports whether err represents an ACP authentication-required
// failure (such as JSON-RPC -32000 "Authentication required").
func IsAuthRequiredError(err error) bool {
	if err == nil {
		return false
	}
	var rpcErr *RPCError
	if errors.As(err, &rpcErr) && rpcErr != nil {
		msg := strings.ToLower(strings.TrimSpace(rpcErr.Message))
		if strings.Contains(msg, "authentication required") ||
			strings.Contains(msg, "auth required") ||
			strings.Contains(msg, "not authenticated") ||
			strings.Contains(msg, "unauthenticated") {
			return true
		}
		if rpcErr.Code == -32000 && strings.Contains(msg, "unauthorized") {
			return true
		}
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "authentication required")
}

// RPCMessage represents a JSON-RPC 2.0 wire envelope over NDJSON stdio.
// ID is preserved as json.RawMessage so string IDs ("1") and numeric IDs (1)
// never lose quotes or type fidelity on round-trip.
type RPCMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// normalizeRawID returns a canonical JSON key for pending request matching
// while preserving type distinction between string IDs ("1") and numbers (1).
func normalizeRawID(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false
	}
	return string(trimmed), true
}

// ClientInfo identifies this ACP client during initialize.
type ClientInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// InitializeParams is sent by the client in the initialize request.
type InitializeParams struct {
	ProtocolVersion    int            `json:"protocolVersion"`
	ClientCapabilities map[string]any `json:"clientCapabilities"`
	ClientInfo         ClientInfo     `json:"clientInfo"`
}

// AgentInfo identifies the ACP server agent.
type AgentInfo struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// AuthMethod describes an authentication method advertised by the ACP server.
type AuthMethod struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Type        string `json:"type,omitempty"`
}

// InitializeResult is returned by the ACP initialize method.
type InitializeResult struct {
	ProtocolVersion   int            `json:"protocolVersion"`
	AgentInfo         AgentInfo      `json:"agentInfo"`
	AgentCapabilities map[string]any `json:"agentCapabilities,omitempty"`
	AuthMethods       []AuthMethod   `json:"authMethods,omitempty"`
	Meta              map[string]any `json:"_meta,omitempty"`
}

// ExtractAntigravityTier extracts antigravity.tier from an ACP _meta map.
// It supports both flat ("antigravity.tier") and nested ("antigravity": {"tier": ...}) forms,
// and handles both plain string values and nested objects such as
// {"name":"Google AI Ultra","id":"g1-ultra-tier","upgradeUri":""} (preferring "name", then "id").
func ExtractAntigravityTier(meta map[string]any) string {
	if len(meta) == 0 {
		return ""
	}
	if tier := extractTierValue(meta["antigravity.tier"]); tier != "" {
		return tier
	}
	if nested, ok := meta["antigravity"].(map[string]any); ok {
		if tier := extractTierValue(nested["tier"]); tier != "" {
			return tier
		}
	}
	return ""
}

func extractTierValue(raw any) string {
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v)
	case map[string]any:
		if name, ok := v["name"].(string); ok {
			if trimmed := strings.TrimSpace(name); trimmed != "" {
				return trimmed
			}
		}
		if id, ok := v["id"].(string); ok {
			if trimmed := strings.TrimSpace(id); trimmed != "" {
				return trimmed
			}
		}
	case json.RawMessage:
		if len(bytes.TrimSpace(v)) > 0 {
			var decoded any
			if err := json.Unmarshal(v, &decoded); err == nil {
				return extractTierValue(decoded)
			}
		}
	}
	return ""
}

// NameValue represents a key-value entry in ACP MCP server headers or environment variables.
type NameValue struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// MCPServerConfig represents an ACP MCP server entry passed to session/new, session/resume,
// or session/load.
//
// Verified against antigravity.exe v1.5.17 (`acp --stdio`):
//   - HTTP/SSE: {"type":"http"|"sse","name":"...","url":"http://...","headers":[{"name":"K","value":"V"}]}
//   - Stdio:    {"name":"...","command":"...","args":[...],"env":[{"name":"K","value":"V"}]}
type MCPServerConfig struct {
	Type    string      `json:"type,omitempty"`
	Name    string      `json:"name"`
	URL     string      `json:"url,omitempty"`
	Headers []NameValue `json:"headers,omitempty"`
	Command string      `json:"command,omitempty"`
	Args    []string    `json:"args,omitempty"`
	Env     []NameValue `json:"env,omitempty"`
}

// MarshalJSON encodes MCPServerConfig in the exact wire format accepted by ACP servers,
// ensuring required array fields (headers for http/sse; args and env for stdio) are never null.
func (m MCPServerConfig) MarshalJSON() ([]byte, error) {
	transport := strings.ToLower(strings.TrimSpace(m.Type))
	if transport == "" && strings.TrimSpace(m.URL) != "" && strings.TrimSpace(m.Command) == "" {
		transport = "http"
	}

	if transport == "http" || transport == "sse" {
		headers := m.Headers
		if headers == nil {
			headers = []NameValue{}
		}
		return json.Marshal(struct {
			Type    string      `json:"type"`
			Name    string      `json:"name"`
			URL     string      `json:"url"`
			Headers []NameValue `json:"headers"`
		}{
			Type:    transport,
			Name:    m.Name,
			URL:     m.URL,
			Headers: headers,
		})
	}

	args := m.Args
	if args == nil {
		args = []string{}
	}
	env := m.Env
	if env == nil {
		env = []NameValue{}
	}
	return json.Marshal(struct {
		Type    string      `json:"type,omitempty"`
		Name    string      `json:"name"`
		Command string      `json:"command"`
		Args    []string    `json:"args"`
		Env     []NameValue `json:"env"`
	}{
		Type:    strings.TrimSpace(m.Type),
		Name:    m.Name,
		Command: m.Command,
		Args:    args,
		Env:     env,
	})
}

// SessionOptions configures session/new, session/resume, and session/load calls.
type SessionOptions struct {
	Cwd                   string            `json:"cwd"`
	AdditionalDirectories []string          `json:"additionalDirectories,omitempty"`
	MCPServers            []MCPServerConfig `json:"mcpServers,omitempty"`
	SystemPromptAppend    string            `json:"systemPromptAppend,omitempty"`
}

// ConfigSelectOption represents a selectable value in a ConfigOption.
type ConfigSelectOption struct {
	Value       string `json:"value"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ConfigOption represents an ACP session configuration knob (e.g. mode, model, thought_level).
type ConfigOption struct {
	ID           string               `json:"id"`
	Name         string               `json:"name"`
	Category     string               `json:"category,omitempty"`
	Type         string               `json:"type"`
	CurrentValue string               `json:"currentValue"`
	Options      []ConfigSelectOption `json:"options,omitempty"`
}

// SessionAvailableModel describes one model variant advertised inside SessionNewResult.Models.
type SessionAvailableModel struct {
	ModelID     string `json:"modelId"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// SessionModelsState describes the top-level `models` payload returned by session/new.
type SessionModelsState struct {
	CurrentModelID  string                  `json:"currentModelId,omitempty"`
	AvailableModels []SessionAvailableModel `json:"availableModels,omitempty"`
}

// SessionNewResult is returned by session/new and session/resume (or session/load).
type SessionNewResult struct {
	SessionID     string          `json:"sessionId"`
	ConfigOptions []ConfigOption  `json:"configOptions,omitempty"`
	Models        json.RawMessage `json:"models,omitempty"`
	Modes         json.RawMessage `json:"modes,omitempty"`
	Meta          map[string]any  `json:"_meta,omitempty"`
}

// SetConfigOptionResult is returned by session/set_config_option.
type SetConfigOptionResult struct {
	ConfigOptions []ConfigOption `json:"configOptions,omitempty"`
}

// SessionSummary represents an entry returned by session/list.
type SessionSummary struct {
	SessionID string         `json:"sessionId"`
	Cwd       string         `json:"cwd,omitempty"`
	Title     string         `json:"title,omitempty"`
	UpdatedAt string         `json:"updatedAt,omitempty"`
	Meta      map[string]any `json:"_meta,omitempty"`
}

// SessionListResult is returned by session/list.
type SessionListResult struct {
	Sessions   []SessionSummary `json:"sessions"`
	NextCursor string           `json:"nextCursor,omitempty"`
}

// AvailableCommand represents a slash command advertised by the ACP server.
type AvailableCommand struct {
	Name        string         `json:"name"`
	Description string         `json:"description,omitempty"`
	Input       map[string]any `json:"input,omitempty"`
}

// EmbeddedResource represents an inline resource payload inside a "resource" ContentBlock.
type EmbeddedResource struct {
	URI      string `json:"uri"`
	MimeType string `json:"mimeType,omitempty"`
	Text     string `json:"text,omitempty"`
	Blob     string `json:"blob,omitempty"`
}

// ContentBlock represents a structured content item in ACP prompts and session updates.
// Supports "text", "image" (base64 Data + MimeType), "resource" (inline EmbeddedResource),
// and "resource_link" (URI + Name/Title/Description/MimeType/Size).
type ContentBlock struct {
	Type        string            `json:"type"`
	Text        string            `json:"text,omitempty"`
	MimeType    string            `json:"mimeType,omitempty"`
	Data        string            `json:"data,omitempty"`
	URI         string            `json:"uri,omitempty"`
	Name        string            `json:"name,omitempty"`
	Title       string            `json:"title,omitempty"`
	Description string            `json:"description,omitempty"`
	Size        int64             `json:"size,omitempty"`
	Resource    *EmbeddedResource `json:"resource,omitempty"`
}

// ToolLocation identifies a file path (and optional 1-based line number) touched by a tool call.
type ToolLocation struct {
	Path string `json:"path"`
	Line int    `json:"line,omitempty"`
}

// ToolCallContent represents a structured content entry inside tool_call, tool_call_update,
// or session/request_permission payloads.
// Preserves "diff" previews (Path, OldText, NewText), "text" blocks, nested "content" blocks,
// and "terminal" references.
type ToolCallContent struct {
	Type       string        `json:"type"`
	Path       string        `json:"path,omitempty"`
	OldText    string        `json:"oldText,omitempty"`
	NewText    string        `json:"newText,omitempty"`
	Text       string        `json:"text,omitempty"`
	Content    *ContentBlock `json:"content,omitempty"`
	TerminalID string        `json:"terminalId,omitempty"`
}

// ExtractText returns any text payload carried directly or inside a nested ContentBlock.
func (c ToolCallContent) ExtractText() string {
	if c.Text != "" {
		return c.Text
	}
	if c.Content != nil {
		if c.Content.Text != "" {
			return c.Content.Text
		}
		if c.Content.Resource != nil && c.Content.Resource.Text != "" {
			return c.Content.Resource.Text
		}
	}
	return ""
}

func parseToolCallContents(raw json.RawMessage) []ToolCallContent {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '[' {
		var items []ToolCallContent
		if err := json.Unmarshal(trimmed, &items); err == nil {
			return items
		}
		return nil
	}
	if trimmed[0] == '{' {
		var single ToolCallContent
		if err := json.Unmarshal(trimmed, &single); err == nil && (single.Type != "" || single.Text != "" || single.Path != "" || single.Content != nil) {
			return []ToolCallContent{single}
		}
	}
	return nil
}

// SessionUpdateNotification is the params envelope for a session/update notification.
type SessionUpdateNotification struct {
	SessionID string        `json:"sessionId"`
	Update    SessionUpdate `json:"update"`
}

// SessionUpdate represents the inner update payload of session/update notifications.
type SessionUpdate struct {
	SessionUpdate     string             `json:"sessionUpdate"`
	Content           json.RawMessage    `json:"content,omitempty"`
	ContentItems      []ToolCallContent  `json:"-"`
	ToolCallID        string             `json:"toolCallId,omitempty"`
	Name              string             `json:"name,omitempty"`
	Title             string             `json:"title,omitempty"`
	Kind              string             `json:"kind,omitempty"`
	Status            string             `json:"status,omitempty"`
	Args              json.RawMessage    `json:"args,omitempty"`
	RawInput          json.RawMessage    `json:"rawInput,omitempty"`
	RawOutput         json.RawMessage    `json:"rawOutput,omitempty"`
	Locations         []ToolLocation     `json:"locations,omitempty"`
	Used              int64              `json:"used,omitempty"`
	Size              int64              `json:"size,omitempty"`
	UpdatedAt         string             `json:"updatedAt,omitempty"`
	ConfigOptions     []ConfigOption     `json:"configOptions,omitempty"`
	AvailableCommands []AvailableCommand `json:"availableCommands,omitempty"`
	Meta              map[string]any     `json:"_meta,omitempty"`
}

// UnmarshalJSON decodes SessionUpdate while preserving raw Content and populating ContentItems.
func (u *SessionUpdate) UnmarshalJSON(data []byte) error {
	type alias SessionUpdate
	var aux alias
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	*u = SessionUpdate(aux)
	u.ContentItems = parseToolCallContents(u.Content)
	return nil
}

// ParseContent returns structured ToolCallContent items (including diff and text blocks)
// parsed from Content without discarding diff previews.
func (u SessionUpdate) ParseContent() []ToolCallContent {
	if len(u.ContentItems) > 0 {
		out := make([]ToolCallContent, len(u.ContentItems))
		copy(out, u.ContentItems)
		return out
	}
	return parseToolCallContents(u.Content)
}

// ExtractDiffs returns all "diff" content blocks attached to this SessionUpdate.
func (u SessionUpdate) ExtractDiffs() []ToolCallContent {
	items := u.ParseContent()
	var diffs []ToolCallContent
	for _, item := range items {
		if strings.EqualFold(strings.TrimSpace(item.Type), "diff") {
			diffs = append(diffs, item)
		}
	}
	return diffs
}

// ExtractText extracts text from Content whether it is a single ContentBlock
// object, a slice of ContentBlock/ToolCallContent objects, or a wrapper containing nested content.
func (u SessionUpdate) ExtractText() string {
	items := u.ParseContent()
	if len(items) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, item := range items {
		if txt := item.ExtractText(); txt != "" {
			sb.WriteString(txt)
		}
	}
	return sb.String()
}

// PermissionToolCall describes the tool call requiring user permission,
// including file Locations and structured Content (such as diff previews and text blocks).
type PermissionToolCall struct {
	ToolCallID string            `json:"toolCallId"`
	Name       string            `json:"name,omitempty"`
	Title      string            `json:"title,omitempty"`
	Kind       string            `json:"kind,omitempty"`
	Status     string            `json:"status,omitempty"`
	Args       json.RawMessage   `json:"args,omitempty"`
	RawInput   json.RawMessage   `json:"rawInput,omitempty"`
	Locations  []ToolLocation    `json:"locations,omitempty"`
	Content    []ToolCallContent `json:"content,omitempty"`
}

// UnmarshalJSON decodes PermissionToolCall while tolerating both array and single-object content payloads.
func (p *PermissionToolCall) UnmarshalJSON(data []byte) error {
	var aux struct {
		ToolCallID string          `json:"toolCallId"`
		Name       string          `json:"name,omitempty"`
		Title      string          `json:"title,omitempty"`
		Kind       string          `json:"kind,omitempty"`
		Status     string          `json:"status,omitempty"`
		Args       json.RawMessage `json:"args,omitempty"`
		RawInput   json.RawMessage `json:"rawInput,omitempty"`
		Locations  []ToolLocation  `json:"locations,omitempty"`
		Content    json.RawMessage `json:"content,omitempty"`
	}
	if err := json.Unmarshal(data, &aux); err != nil {
		return err
	}
	p.ToolCallID = aux.ToolCallID
	p.Name = aux.Name
	p.Title = aux.Title
	p.Kind = aux.Kind
	p.Status = aux.Status
	p.Args = aux.Args
	p.RawInput = aux.RawInput
	p.Locations = aux.Locations
	p.Content = parseToolCallContents(aux.Content)
	return nil
}

// ExtractDiffs returns all "diff" preview entries attached to this permission tool call.
func (p PermissionToolCall) ExtractDiffs() []ToolCallContent {
	var diffs []ToolCallContent
	for _, item := range p.Content {
		if strings.EqualFold(strings.TrimSpace(item.Type), "diff") {
			diffs = append(diffs, item)
		}
	}
	return diffs
}

// ExtractText concatenates any text content blocks attached to this permission tool call.
func (p PermissionToolCall) ExtractText() string {
	var sb strings.Builder
	for _, item := range p.Content {
		if txt := item.ExtractText(); txt != "" {
			sb.WriteString(txt)
		}
	}
	return sb.String()
}

// PermissionOption describes a permission choice sent by the ACP server.
type PermissionOption struct {
	OptionID string `json:"optionId"`
	Name     string `json:"name"`
	Kind     string `json:"kind"`
}

// PermissionRequest is the params payload for session/request_permission.
type PermissionRequest struct {
	SessionID string             `json:"sessionId"`
	ToolCall  PermissionToolCall `json:"toolCall"`
	Options   []PermissionOption `json:"options"`
}

// PermissionOutcome is the outcome object in a session/request_permission response.
type PermissionOutcome struct {
	Outcome  string `json:"outcome"`
	OptionID string `json:"optionId,omitempty"`
}

// PermissionResponse is the JSON-RPC result sent back to session/request_permission.
type PermissionResponse struct {
	Outcome PermissionOutcome `json:"outcome"`
}

// PromptUsage reports token usage returned at the end of session/prompt.
type PromptUsage struct {
	InputTokens       int64 `json:"inputTokens,omitempty"`
	OutputTokens      int64 `json:"outputTokens,omitempty"`
	TotalTokens       int64 `json:"totalTokens,omitempty"`
	CachedReadTokens  int64 `json:"cachedReadTokens,omitempty"`
	CachedWriteTokens int64 `json:"cachedWriteTokens,omitempty"`
	ThoughtTokens     int64 `json:"thoughtTokens,omitempty"`
}

// PromptResult is returned when session/prompt completes.
type PromptResult struct {
	StopReason string         `json:"stopReason"`
	Usage      *PromptUsage   `json:"usage,omitempty"`
	Meta       map[string]any `json:"_meta,omitempty"`
}

type modelThoughtSplit struct {
	Family       string
	ThoughtLevel string
}

// presetModelMapping maps every frontend composite model ID from protocol.ts / store.go
// to its exact ACP configOption model family and thought_level.
var presetModelMapping = map[string]modelThoughtSplit{
	// Orchestrator series (fixed orchestrator models; no thought_level split)
	"gemini-pro-orchestrator-neon":  {Family: "gemini-pro-orchestrator-neon", ThoughtLevel: ""},
	"gemini-pro-orchestrator-argon": {Family: "gemini-pro-orchestrator-argon", ThoughtLevel: ""},
	"gemini-pro-orchestrator":       {Family: "gemini-pro-orchestrator", ThoughtLevel: ""},

	// Gemini 4 series
	"gemini-4-neon-xhigh":     {Family: "gemini-4-neon", ThoughtLevel: "xhigh"},
	"gemini-4-neon-high":      {Family: "gemini-4-neon", ThoughtLevel: "high"},
	"gemini-4-neon-medium":    {Family: "gemini-4-neon", ThoughtLevel: "medium"},
	"gemini-4-neon-low":       {Family: "gemini-4-neon", ThoughtLevel: "low"},
	"gemini-4-hydrogen-xhigh": {Family: "gemini-4-hydrogen", ThoughtLevel: "xhigh"},
	"gemini-4-hydrogen-high":  {Family: "gemini-4-hydrogen", ThoughtLevel: "high"},
	"gemini-4-hydrogen-medium": {Family: "gemini-4-hydrogen", ThoughtLevel: "medium"},
	"gemini-4-hydrogen-low":   {Family: "gemini-4-hydrogen", ThoughtLevel: "low"},
	"gemini-4-argon-high":     {Family: "gemini-4-argon", ThoughtLevel: "high"},
	"gemini-4-argon-medium":   {Family: "gemini-4-argon", ThoughtLevel: "medium"},
	"gemini-4-argon-low":      {Family: "gemini-4-argon", ThoughtLevel: "low"},
	"gemini-4-carbon-high":    {Family: "gemini-4-carbon", ThoughtLevel: "high"},
	"gemini-4-carbon-medium":  {Family: "gemini-4-carbon", ThoughtLevel: "medium"},
	"gemini-4-carbon-low":     {Family: "gemini-4-carbon", ThoughtLevel: "low"},

	// Gemini 3.8 series
	"gemini-3.8-flash-high":   {Family: "gemini-3.8-flash", ThoughtLevel: "high"},
	"gemini-3.8-flash-medium": {Family: "gemini-3.8-flash", ThoughtLevel: "medium"},
	"gemini-3.8-flash-low":    {Family: "gemini-3.8-flash", ThoughtLevel: "low"},

	// Partner models built into Antigravity
	"claude-opus-5-5-high":     {Family: "claude-opus-5-5", ThoughtLevel: "high"},
	"claude-opus-5-5-medium":   {Family: "claude-opus-5-5", ThoughtLevel: "medium"},
	"claude-opus-5-5-low":      {Family: "claude-opus-5-5", ThoughtLevel: "low"},
	"claude-sonnet-5-5-high":   {Family: "claude-sonnet-5-5", ThoughtLevel: "high"},
	"claude-sonnet-5-5-medium": {Family: "claude-sonnet-5-5", ThoughtLevel: "medium"},
	"claude-sonnet-5-5-low":    {Family: "claude-sonnet-5-5", ThoughtLevel: "low"},

	// GPT-OSS 120B Medium: ACP configOption model value already includes "-medium"; do not split.
	"gpt-oss-120b-medium": {Family: "gpt-oss-120b-medium", ThoughtLevel: ""},
}

var fixedModelFamilies = map[string]bool{
	"gemini-pro-orchestrator-neon":  true,
	"gemini-pro-orchestrator-argon": true,
	"gemini-pro-orchestrator":       true,
	"gpt-oss-120b-medium":           true,
}

var thoughtSuffixes = []string{"-xhigh", "-high", "-medium", "-low"}

// SplitModelAndThought splits a frontend composite model ID into ACP model family
// and thought_level config option values.
func SplitModelAndThought(modelID string) (family string, thoughtLevel string) {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" {
		return "", ""
	}
	if mapped, ok := presetModelMapping[trimmed]; ok {
		return mapped.Family, mapped.ThoughtLevel
	}
	if isFixedModelFamily(trimmed) {
		return trimmed, ""
	}
	for _, suffix := range thoughtSuffixes {
		if strings.HasSuffix(trimmed, suffix) {
			prefix := strings.TrimSuffix(trimmed, suffix)
			if prefix != "" && !isFixedModelFamily(prefix) {
				return prefix, strings.TrimPrefix(suffix, "-")
			}
		}
	}
	return trimmed, ""
}

// JoinModelAndThought combines an ACP model family and thought_level back into a
// frontend display model ID. Fixed models ignore thoughtLevel.
func JoinModelAndThought(family, thoughtLevel string) string {
	f := strings.TrimSpace(family)
	if f == "" {
		return ""
	}
	t := strings.TrimSpace(thoughtLevel)
	if t == "" || isFixedModelFamily(f) {
		return f
	}
	if strings.HasSuffix(f, "-"+t) {
		return f
	}
	return f + "-" + t
}

func isFixedModelFamily(model string) bool {
	if fixedModelFamilies[model] {
		return true
	}
	return strings.HasPrefix(model, "gemini-pro-orchestrator") || strings.HasPrefix(model, "gpt-oss-")
}
