package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// ProtocolVersion is the ACP JSON-RPC protocol version supported by this client.
	ProtocolVersion = 1

	readBufferInitialSize       = 64 * 1024
	defaultCloseGraceTimeout    = 2 * time.Second
	defaultCloseKillWaitTimeout = 3 * time.Second
	defaultCancelSettleTimeout  = 2500 * time.Millisecond
)

// ErrPromptNotDispatched indicates PromptBlocks failed before writing session/prompt onto the wire.
var ErrPromptNotDispatched = errors.New("prompt not dispatched before cancellation")

// ClientOptions configures an ACP stdio client.
type ClientOptions struct {
	BinPath string

	// Sandbox passes the official `--sandbox` flag to restrict terminal commands.
	Sandbox bool
	// DisableTelemetry passes the official `--disable-telemetry` flag to the ACP server.
	DisableTelemetry bool

	// RemoteSSH, when non-nil with a non-empty Host, launches an official remote
	// `<remoteBin> acp --stdio` session over local `ssh` instead of a local binary.
	RemoteSSH *RemoteSSHConfig

	// OnUpdate is called in arrival order for each session/update notification.
	OnUpdate func(sessionID string, update SessionUpdate)
	// OnPermissionRequest is called for server-initiated session/request_permission requests.
	// Implementations must call RespondPermission(rawID, optionID, cancelled) unless nil.
	OnPermissionRequest func(rawID json.RawMessage, req PermissionRequest)
	// OnStderr receives lines written to the subprocess stderr (optional).
	OnStderr func(line string)
	// OnExit is called once when the stdout reader exits (optional).
	OnExit func(err error)
}

type queuedUpdate struct {
	sessionID string
	update    SessionUpdate
	barrier   chan struct{}
}

// Client is a persistent NDJSON stdio client for `antigravity.exe acp --stdio`.
type Client struct {
	opts ClientOptions

	mu           sync.Mutex
	cmd          *exec.Cmd
	stdin        io.WriteCloser
	stdout       io.ReadCloser
	stderr       io.ReadCloser
	started      bool
	loopsStarted bool
	closed                  bool
	closeOnce               sync.Once
	exitErr                 error
	doneCh                  chan struct{}
	supportsStdSystemPrompt bool

	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu sync.Mutex
	pending   map[string]chan RPCMessage

	activePromptsMu sync.Mutex
	activePrompts   map[string]chan struct{}

	updateMu     sync.Mutex
	updateCond   *sync.Cond
	updateQ      []queuedUpdate
	updateStop   bool
	updateExited bool

	// Overridable timeouts and process hooks (package-internal for deterministic unit tests).
	closeGraceTimeout    time.Duration
	closeKillWaitTimeout time.Duration
	cancelSettleTimeout  time.Duration
	waitCmdFn            func(cmd *exec.Cmd) error
	killProcessTreeFn    func(cmd *exec.Cmd)

	wg sync.WaitGroup
}

// NewClient creates a new ACP client bound to the specified Antigravity CLI binary.
func NewClient(opts ClientOptions) *Client {
	c := &Client{
		opts:                 opts,
		pending:              make(map[string]chan RPCMessage),
		activePrompts:        make(map[string]chan struct{}),
		doneCh:               make(chan struct{}),
		closeGraceTimeout:    defaultCloseGraceTimeout,
		closeKillWaitTimeout: defaultCloseKillWaitTimeout,
		cancelSettleTimeout:  defaultCancelSettleTimeout,
		waitCmdFn:            func(cmd *exec.Cmd) error { return cmd.Wait() },
		killProcessTreeFn:    killProcessTree,
	}
	c.updateCond = sync.NewCond(&c.updateMu)
	return c
}

// BuildLocalACPArgs returns the strictly allowlisted argument vector for launching
// the unmodified Antigravity CLI in ACP stdio mode.
// Never pass -p/--print, permission-bypass flags, or identity/endpoint overrides.
func BuildLocalACPArgs(opts ClientOptions) []string {
	args := []string{"acp", "--stdio"}
	if opts.Sandbox {
		args = append(args, "--sandbox")
	}
	if opts.DisableTelemetry {
		args = append(args, "--disable-telemetry")
	}
	return args
}

// Start spawns `antigravity.exe acp --stdio` (or `agy acp --stdio`) and starts the stdio reader and dispatch loops.
func (c *Client) Start(ctx context.Context) error {
	c.mu.Lock()
	if c.started {
		c.mu.Unlock()
		return errors.New("acp client already started")
	}
	if c.closed {
		c.mu.Unlock()
		return errors.New("acp client already closed")
	}

	var cmd *exec.Cmd
	var launchLabel string
	if c.opts.RemoteSSH != nil && strings.TrimSpace(c.opts.RemoteSSH.Host) != "" {
		sshArgs, err := BuildRemoteSSHACPArgs(*c.opts.RemoteSSH)
		if err != nil {
			c.mu.Unlock()
			return err
		}
		sshBin, err := sshLookPathFn("ssh")
		if err != nil {
			c.mu.Unlock()
			return fmt.Errorf("local ssh binary not found in PATH: %w", err)
		}
		cmd = exec.Command(sshBin, sshArgs...)
		launchLabel = fmt.Sprintf("ssh %s acp --stdio", strings.TrimSpace(c.opts.RemoteSSH.Host))
	} else {
		binPath, err := ValidateAntigravityBinary(c.opts.BinPath)
		if err != nil {
			c.mu.Unlock()
			return err
		}

		acpArgs := BuildLocalACPArgs(c.opts)
		cmd = exec.Command(binPath, acpArgs...)
		launchLabel = fmt.Sprintf("%s %s", binPath, strings.Join(acpArgs, " "))
	}
	applyHideWindow(cmd)

	stdin, err := cmd.StdinPipe()
	if err != nil {
		c.mu.Unlock()
		return fmt.Errorf("open acp stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		c.mu.Unlock()
		return fmt.Errorf("open acp stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		c.mu.Unlock()
		return fmt.Errorf("open acp stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		c.mu.Unlock()
		return fmt.Errorf("start %s: %w", launchLabel, err)
	}

	c.cmd = cmd
	c.stdin = stdin
	c.stdout = stdout
	c.stderr = stderr
	c.started = true
	if err := ctx.Err(); err != nil {
		c.mu.Unlock()
		_ = c.Close()
		return err
	}
	c.loopsStarted = true
	c.mu.Unlock()

	c.startLoops()
	return nil
}

// StartWithIO attaches the client to pre-created stdio pipes (useful for testing).
func (c *Client) StartWithIO(stdin io.WriteCloser, stdout io.ReadCloser, stderr io.ReadCloser) error {
	c.mu.Lock()
	if c.started {
		c.mu.Unlock()
		return errors.New("acp client already started")
	}
	if c.closed {
		c.mu.Unlock()
		return errors.New("acp client already closed")
	}
	if stdin == nil || stdout == nil {
		c.mu.Unlock()
		return errors.New("stdin and stdout must not be nil")
	}
	c.stdin = stdin
	c.stdout = stdout
	c.stderr = stderr
	c.started = true
	c.loopsStarted = true
	c.mu.Unlock()

	c.startLoops()
	return nil
}

func (c *Client) startLoops() {
	c.wg.Add(2)
	go c.dispatchUpdatesLoop()
	go c.readStdoutLoop()
	if c.stderr != nil {
		c.wg.Add(1)
		go c.readStderrLoop()
	}
}

func (c *Client) readStderrLoop() {
	defer c.wg.Done()
	reader := bufio.NewReaderSize(c.stderr, readBufferInitialSize)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed != "" && c.opts.OnStderr != nil {
			c.opts.OnStderr(trimmed)
		}
		if err != nil {
			return
		}
	}
}

func (c *Client) readStdoutLoop() {
	defer c.wg.Done()
	reader := bufio.NewReaderSize(c.stdout, readBufferInitialSize)

	var loopErr error
	for {
		line, err := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			c.handleLine(trimmed)
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				loopErr = err
			}
			break
		}
	}

	c.finishReader(loopErr)
}

func (c *Client) finishReader(readErr error) {
	wakeErr := readErr
	if wakeErr == nil {
		wakeErr = errors.New("acp stdout stream closed")
	}

	c.failAllPending(wakeErr)

	c.updateMu.Lock()
	c.updateStop = true
	c.updateCond.Broadcast()
	c.updateMu.Unlock()

	c.mu.Lock()
	c.exitErr = readErr
	doneCh := c.doneCh
	c.mu.Unlock()

	select {
	case <-doneCh:
	default:
		close(doneCh)
	}

	if c.opts.OnExit != nil {
		c.opts.OnExit(readErr)
	}
}

func (c *Client) dispatchUpdatesLoop() {
	defer func() {
		c.updateMu.Lock()
		c.updateExited = true
		remaining := c.updateQ
		c.updateQ = nil
		c.updateMu.Unlock()
		for _, item := range remaining {
			if item.barrier != nil {
				close(item.barrier)
			}
		}
		c.wg.Done()
	}()
	for {
		c.updateMu.Lock()
		for len(c.updateQ) == 0 && !c.updateStop {
			c.updateCond.Wait()
		}
		if len(c.updateQ) == 0 && c.updateStop {
			c.updateMu.Unlock()
			return
		}
		batch := c.updateQ
		c.updateQ = nil
		c.updateMu.Unlock()

		for _, item := range batch {
			if item.barrier != nil {
				close(item.barrier)
				continue
			}
			if c.opts.OnUpdate != nil {
				c.opts.OnUpdate(item.sessionID, item.update)
			}
		}
	}
}

func (c *Client) enqueueUpdate(sessionID string, update SessionUpdate) {
	c.updateMu.Lock()
	if !c.updateStop {
		c.updateQ = append(c.updateQ, queuedUpdate{sessionID: sessionID, update: update})
		c.updateCond.Signal()
	}
	c.updateMu.Unlock()
}

// FlushUpdates enqueues a synchronization barrier into the update dispatch queue
// and blocks until dispatchUpdatesLoop has processed every session/update queued
// prior to the call (or until ctx is cancelled / the dispatch loop exits).
func (c *Client) FlushUpdates(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	c.mu.Lock()
	loopsStarted := c.loopsStarted
	c.mu.Unlock()
	if !loopsStarted {
		return nil
	}

	c.updateMu.Lock()
	if c.updateExited {
		c.updateMu.Unlock()
		return nil
	}
	barrier := make(chan struct{})
	c.updateQ = append(c.updateQ, queuedUpdate{barrier: barrier})
	c.updateCond.Broadcast()
	c.updateMu.Unlock()

	select {
	case <-barrier:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *Client) flushUpdatesBestEffort(timeout time.Duration) error {
	if timeout <= 0 {
		timeout = defaultCancelSettleTimeout
	}
	flushCtx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	return c.FlushUpdates(flushCtx)
}

func extractDirectSessionID(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return ""
	}
	for _, key := range []string{"sessionId", "session_id"} {
		if v, ok := m[key].(string); ok {
			if s := strings.TrimSpace(v); s != "" {
				return s
			}
		}
	}
	if sess, ok := m["session"]; ok {
		switch sv := sess.(type) {
		case string:
			if s := strings.TrimSpace(sv); s != "" {
				return s
			}
		case map[string]any:
			for _, key := range []string{"sessionId", "session_id", "id"} {
				if v, ok := sv[key].(string); ok {
					if s := strings.TrimSpace(v); s != "" {
						return s
					}
				}
			}
		}
	}
	if meta, ok := m["_meta"].(map[string]any); ok {
		for _, key := range []string{"sessionId", "session_id"} {
			if v, ok := meta[key].(string); ok {
				if s := strings.TrimSpace(v); s != "" {
					return s
				}
			}
		}
	}
	return ""
}

func (c *Client) handleLine(line []byte) {
	var msg RPCMessage
	if err := json.Unmarshal(line, &msg); err != nil {
		if c.opts.OnStderr != nil {
			c.opts.OnStderr(fmt.Sprintf("acp invalid json line: %v", err))
		}
		return
	}

	idKey, hasID := normalizeRawID(msg.ID)

	// Response to a client-initiated request.
	if hasID && msg.Method == "" {
		c.pendingMu.Lock()
		ch, ok := c.pending[idKey]
		if ok {
			delete(c.pending, idKey)
		}
		c.pendingMu.Unlock()
		if ok {
			ch <- msg
			close(ch)
		}
		return
	}

	// Server-initiated request (has both id and method).
	if hasID && msg.Method != "" {
		rawIDCopy := append(json.RawMessage(nil), msg.ID...)
		switch msg.Method {
		case "session/request_permission":
			var req PermissionRequest
			if err := json.Unmarshal(msg.Params, &req); err != nil {
				_ = c.writeErrorResponse(rawIDCopy, -32602, fmt.Sprintf("invalid permission params: %v", err))
				return
			}
			if c.opts.OnPermissionRequest == nil {
				_ = c.RespondPermission(rawIDCopy, "", true)
				return
			}
			go c.opts.OnPermissionRequest(rawIDCopy, req)
		default:
			_ = c.writeErrorResponse(rawIDCopy, -32601, fmt.Sprintf("method not supported by client: %s", msg.Method))
		}
		return
	}

	// Server notification (no id, has method).
	if msg.Method == "session/update" {
		var notif SessionUpdateNotification
		if err := json.Unmarshal(msg.Params, &notif); err == nil && notif.Update.SessionUpdate != "" {
			sid := strings.TrimSpace(notif.SessionID)
			if sid == "" {
				sid = extractDirectSessionID(msg.Params)
			}
			c.enqueueUpdate(sid, notif.Update)
			return
		}
		var direct SessionUpdate
		if err := json.Unmarshal(msg.Params, &direct); err == nil && direct.SessionUpdate != "" {
			sid := strings.TrimSpace(notif.SessionID)
			if sid == "" {
				sid = extractDirectSessionID(msg.Params)
			}
			c.enqueueUpdate(sid, direct)
		}
	}
}

func (c *Client) failAllPending(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for idKey, ch := range c.pending {
		delete(c.pending, idKey)
		ch <- RPCMessage{
			JSONRPC: "2.0",
			Error: &RPCError{
				Code:    -32000,
				Message: err.Error(),
			},
		}
		close(ch)
	}
}

func (c *Client) writeMessage(msg RPCMessage) error {
	return c.writeMessageContext(nil, msg)
}

func (c *Client) writeMessageContext(ctx context.Context, msg RPCMessage) error {
	if msg.JSONRPC == "" {
		msg.JSONRPC = "2.0"
	}
	payload, err := json.Marshal(msg)
	if err != nil {
		return fmt.Errorf("marshal acp message: %w", err)
	}
	payload = append(payload, '\n')

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("%w: %w", ErrPromptNotDispatched, err)
		}
	}

	c.mu.Lock()
	stdin := c.stdin
	started := c.started
	closed := c.closed
	c.mu.Unlock()

	if !started || closed || stdin == nil {
		return errors.New("acp client is not running")
	}

	if _, err := stdin.Write(payload); err != nil {
		return fmt.Errorf("write acp stdin: %w", err)
	}
	return nil
}

func (c *Client) writeErrorResponse(rawID json.RawMessage, code int, message string) error {
	return c.writeMessage(RPCMessage{
		JSONRPC: "2.0",
		ID:      rawID,
		Error: &RPCError{
			Code:    code,
			Message: message,
		},
	})
}

func (c *Client) sendRequest(method string, params any) (string, chan RPCMessage, error) {
	return c.sendRequestContext(nil, method, params)
}

func (c *Client) sendRequestContext(ctx context.Context, method string, params any) (string, chan RPCMessage, error) {
	id := c.nextID.Add(1)
	rawID := json.RawMessage(strconv.FormatInt(id, 10))
	idKey := string(rawID)

	var rawParams json.RawMessage
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return "", nil, fmt.Errorf("marshal %s params: %w", method, err)
		}
		rawParams = encoded
	} else {
		rawParams = json.RawMessage(`{}`)
	}

	respCh := make(chan RPCMessage, 1)
	c.pendingMu.Lock()
	c.pending[idKey] = respCh
	c.pendingMu.Unlock()

	if err := c.writeMessageContext(ctx, RPCMessage{
		JSONRPC: "2.0",
		ID:      rawID,
		Method:  method,
		Params:  rawParams,
	}); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, idKey)
		c.pendingMu.Unlock()
		return "", nil, err
	}
	return idKey, respCh, nil
}

func (c *Client) call(ctx context.Context, method string, params any, out any) error {
	if ctx == nil {
		ctx = context.Background()
	}
	idKey, respCh, err := c.sendRequest(method, params)
	if err != nil {
		return err
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return fmt.Errorf("acp %s aborted: connection closed", method)
		}
		if resp.Error != nil {
			return resp.Error
		}
		if out != nil && len(bytes.TrimSpace(resp.Result)) > 0 {
			if err := json.Unmarshal(resp.Result, out); err != nil {
				return fmt.Errorf("unmarshal %s result: %w", method, err)
			}
		}
		return nil
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, idKey)
		c.pendingMu.Unlock()
		return ctx.Err()
	}
}

func (c *Client) notify(method string, params any) error {
	var rawParams json.RawMessage
	if params != nil {
		encoded, err := json.Marshal(params)
		if err != nil {
			return fmt.Errorf("marshal %s notification: %w", method, err)
		}
		rawParams = encoded
	}
	return c.writeMessage(RPCMessage{
		JSONRPC: "2.0",
		Method:  method,
		Params:  rawParams,
	})
}

// Initialize performs the ACP initialize handshake.
func (c *Client) Initialize(ctx context.Context) (*InitializeResult, error) {
	params := InitializeParams{
		ProtocolVersion:    ProtocolVersion,
		ClientCapabilities: map[string]any{},
		ClientInfo: ClientInfo{
			Name:    "whitehole-desktop",
			Version: "0.2.0",
		},
	}
	var res InitializeResult
	if err := c.call(ctx, "initialize", params, &res); err != nil {
		return nil, err
	}
	stdSupported := supportsStandardSystemPrompt(res.AgentCapabilities)
	c.mu.Lock()
	c.supportsStdSystemPrompt = stdSupported
	c.mu.Unlock()
	return &res, nil
}

func supportsStandardSystemPrompt(caps map[string]any) bool {
	if len(caps) == 0 {
		return false
	}
	if sessCaps, ok := caps["sessionCapabilities"].(map[string]any); ok {
		if sp, exists := sessCaps["systemPrompt"]; exists && isCapabilityEnabled(sp) {
			return true
		}
	}
	if sp, exists := caps["systemPrompt"]; exists && isCapabilityEnabled(sp) {
		return true
	}
	return false
}

func isCapabilityEnabled(v any) bool {
	switch val := v.(type) {
	case bool:
		return val
	case map[string]any:
		if enabled, ok := val["enabled"].(bool); ok && !enabled {
			return false
		}
		if appendAllowed, ok := val["append"].(bool); ok && !appendAllowed {
			return false
		}
		return true
	default:
		return false
	}
}

func (c *Client) usesStandardSystemPrompt() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.supportsStdSystemPrompt
}

func buildSessionParams(sessionID string, opts SessionOptions, useStandardSystemPrompt bool) map[string]any {
	mcpServers := opts.MCPServers
	if mcpServers == nil {
		mcpServers = []MCPServerConfig{}
	}
	params := map[string]any{
		"cwd":        opts.Cwd,
		"mcpServers": mcpServers,
	}
	if trimmedID := strings.TrimSpace(sessionID); trimmedID != "" {
		params["sessionId"] = trimmedID
	}
	if len(opts.AdditionalDirectories) > 0 {
		dirs := make([]string, 0, len(opts.AdditionalDirectories))
		for _, d := range opts.AdditionalDirectories {
			if trimmed := strings.TrimSpace(d); trimmed != "" {
				dirs = append(dirs, trimmed)
			}
		}
		if len(dirs) > 0 {
			params["additionalDirectories"] = dirs
		}
	}
	if appendPrompt := strings.TrimSpace(opts.SystemPromptAppend); appendPrompt != "" {
		if useStandardSystemPrompt {
			params["systemPrompt"] = map[string]any{
				"mode": "append",
				"content": []ContentBlock{
					{Type: "text", Text: opts.SystemPromptAppend},
				},
			}
		} else {
			params["_meta"] = map[string]any{
				"antigravity": map[string]any{
					"systemPrompt": map[string]any{
						"append": opts.SystemPromptAppend,
					},
				},
			}
		}
	}
	return params
}

// NewSession starts a new ACP session rooted at cwd.
func (c *Client) NewSession(ctx context.Context, cwd string) (*SessionNewResult, error) {
	return c.NewSessionWithOptions(ctx, SessionOptions{Cwd: cwd})
}

// NewSessionWithOptions starts a new ACP session with full options (cwd, additionalDirectories,
// mcpServers, and standard ACP systemPrompt or _meta.antigravity.systemPrompt.append fallback).
func (c *Client) NewSessionWithOptions(ctx context.Context, opts SessionOptions) (*SessionNewResult, error) {
	params := buildSessionParams("", opts, c.usesStandardSystemPrompt())
	var res SessionNewResult
	if err := c.call(ctx, "session/new", params, &res); err != nil {
		return nil, err
	}
	if err := c.FlushUpdates(ctx); err != nil {
		return nil, err
	}
	return &res, nil
}

// ResumeSession resumes or loads an existing ACP session by ID rooted at cwd.
// It tries session/resume first and falls back to session/load if unsupported (-32601).
func (c *Client) ResumeSession(ctx context.Context, sessionID, cwd string) (*SessionNewResult, error) {
	return c.ResumeSessionWithOptions(ctx, sessionID, SessionOptions{Cwd: cwd})
}

// ResumeSessionWithOptions resumes an existing ACP session with full options.
// It tries session/resume first and falls back to session/load if unsupported (-32601).
func (c *Client) ResumeSessionWithOptions(ctx context.Context, sessionID string, opts SessionOptions) (*SessionNewResult, error) {
	params := buildSessionParams(sessionID, opts, c.usesStandardSystemPrompt())
	var res SessionNewResult
	err := c.call(ctx, "session/resume", params, &res)
	if err != nil {
		var rpcErr *RPCError
		if errors.As(err, &rpcErr) && rpcErr.Code == -32601 {
			return c.LoadSessionWithOptions(ctx, sessionID, opts)
		}
		return nil, err
	}
	if res.SessionID == "" {
		res.SessionID = sessionID
	}
	if err := c.FlushUpdates(ctx); err != nil {
		return nil, err
	}
	return &res, nil
}

// LoadSessionWithOptions explicitly calls session/load to load and replay an existing ACP session.
func (c *Client) LoadSessionWithOptions(ctx context.Context, sessionID string, opts SessionOptions) (*SessionNewResult, error) {
	params := buildSessionParams(sessionID, opts, c.usesStandardSystemPrompt())
	var res SessionNewResult
	if err := c.call(ctx, "session/load", params, &res); err != nil {
		return nil, err
	}
	if res.SessionID == "" {
		res.SessionID = sessionID
	}
	if err := c.FlushUpdates(ctx); err != nil {
		return nil, err
	}
	return &res, nil
}

// CloseSession closes an active ACP session on the server via session/close.
func (c *Client) CloseSession(ctx context.Context, sessionID string) error {
	trimmed := strings.TrimSpace(sessionID)
	if trimmed == "" {
		return errors.New("sessionId must not be empty")
	}
	params := struct {
		SessionID string `json:"sessionId"`
	}{
		SessionID: trimmed,
	}
	if err := c.call(ctx, "session/close", params, nil); err != nil {
		return err
	}
	return c.FlushUpdates(ctx)
}

// Logout signs out of the current ACP authentication state via auth/logout.
func (c *Client) Logout(ctx context.Context) error {
	return c.call(ctx, "auth/logout", map[string]any{}, nil)
}

// ListSessions lists sessions known to the ACP server.
func (c *Client) ListSessions(ctx context.Context) (*SessionListResult, error) {
	var res SessionListResult
	if err := c.call(ctx, "session/list", map[string]any{}, &res); err != nil {
		return nil, err
	}
	if res.Sessions == nil {
		res.Sessions = []SessionSummary{}
	}
	return &res, nil
}

// SetConfigOption updates a session configuration option (e.g. mode, model, thought_level).
func (c *Client) SetConfigOption(ctx context.Context, sessionID, configID, value string) (*SetConfigOptionResult, error) {
	params := struct {
		SessionID string `json:"sessionId"`
		ConfigID  string `json:"configId"`
		Value     string `json:"value"`
	}{
		SessionID: sessionID,
		ConfigID:  configID,
		Value:     value,
	}
	var res SetConfigOptionResult
	if err := c.call(ctx, "session/set_config_option", params, &res); err != nil {
		return nil, err
	}
	if err := c.FlushUpdates(ctx); err != nil {
		return nil, err
	}
	return &res, nil
}

// Prompt sends a plain-text user prompt turn to sessionID and blocks until session/prompt returns
// its PromptResult (stopReason and usage). Streaming updates are delivered via OnUpdate.
func (c *Client) Prompt(ctx context.Context, sessionID, text string) (*PromptResult, error) {
	return c.PromptBlocks(ctx, sessionID, []ContentBlock{
		{Type: "text", Text: text},
	})
}

func (c *Client) getCancelSettleTimeout() time.Duration {
	if c.cancelSettleTimeout > 0 {
		return c.cancelSettleTimeout
	}
	return defaultCancelSettleTimeout
}

func (c *Client) getCloseGraceTimeout() time.Duration {
	if c.closeGraceTimeout > 0 {
		return c.closeGraceTimeout
	}
	return defaultCloseGraceTimeout
}

func (c *Client) getCloseKillWaitTimeout() time.Duration {
	if c.closeKillWaitTimeout > 0 {
		return c.closeKillWaitTimeout
	}
	return defaultCloseKillWaitTimeout
}

func (c *Client) registerActivePrompt(sessionID string) chan struct{} {
	settled := make(chan struct{})
	c.activePromptsMu.Lock()
	c.activePrompts[sessionID] = settled
	c.activePromptsMu.Unlock()
	return settled
}

func (c *Client) finishActivePrompt(sessionID string, settled chan struct{}) {
	c.activePromptsMu.Lock()
	if c.activePrompts[sessionID] == settled {
		delete(c.activePrompts, sessionID)
	}
	c.activePromptsMu.Unlock()
	close(settled)
}

func (c *Client) settleCancelledPrompt(idKey string, respCh <-chan RPCMessage, timeout time.Duration) {
	if timeout <= 0 {
		timeout = defaultCancelSettleTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	select {
	case <-respCh:
		// Original session/prompt RPC settled; all trailing updates before the response
		// have already been enqueued onto updateQ by readStdoutLoop.
	case <-c.doneCh:
	case <-timer.C:
		c.pendingMu.Lock()
		delete(c.pending, idKey)
		c.pendingMu.Unlock()
	}

	_ = c.flushUpdatesBestEffort(timeout)
}

// PromptBlocks sends a multi-block prompt turn (text, image base64, inline resource, resource_link)
// to sessionID and blocks until session/prompt returns its PromptResult and all preceding
// session/update notifications have been dispatched through OnUpdate.
//
// If ctx is cancelled or expires while the turn is in flight, PromptBlocks sends session/cancel,
// briefly waits (up to cancelSettleTimeout, default 2.5s) for the server's session/prompt response,
// and flushes all trailing updates before returning ctx.Err() so stale chunks cannot bleed into
// the next turn.
func (c *Client) PromptBlocks(ctx context.Context, sessionID string, blocks []ContentBlock) (*PromptResult, error) {
	return c.PromptBlocksWithDispatchHook(ctx, sessionID, blocks, nil)
}

// PromptBlocksWithDispatchHook sends session/prompt and invokes onDispatched right after
// the JSON-RPC frame has been written onto stdin (after releasing writeMu).
func (c *Client) PromptBlocksWithDispatchHook(ctx context.Context, sessionID string, blocks []ContentBlock, onDispatched func()) (*PromptResult, error) {
	if len(blocks) == 0 {
		return nil, errors.New("prompt blocks must not be empty")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrPromptNotDispatched, err)
	}
	params := struct {
		SessionID string         `json:"sessionId"`
		Prompt    []ContentBlock `json:"prompt"`
	}{
		SessionID: sessionID,
		Prompt:    blocks,
	}

	settled := c.registerActivePrompt(sessionID)
	defer c.finishActivePrompt(sessionID, settled)

	idKey, respCh, err := c.sendRequestContext(ctx, "session/prompt", params)
	if err != nil {
		return nil, err
	}
	if onDispatched != nil {
		onDispatched()
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			_ = c.flushUpdatesBestEffort(c.getCancelSettleTimeout())
			return nil, errors.New("acp session/prompt aborted: connection closed")
		}
		if resp.Error != nil {
			_ = c.flushUpdatesBestEffort(c.getCancelSettleTimeout())
			return nil, resp.Error
		}
		var res PromptResult
		if len(bytes.TrimSpace(resp.Result)) > 0 {
			if err := json.Unmarshal(resp.Result, &res); err != nil {
				return nil, fmt.Errorf("unmarshal session/prompt result: %w", err)
			}
		}
		if err := c.FlushUpdates(ctx); err != nil {
			return nil, err
		}
		return &res, nil

	case <-ctx.Done():
		ctxErr := ctx.Err()
		_ = c.Cancel(sessionID)
		c.settleCancelledPrompt(idKey, respCh, c.getCancelSettleTimeout())
		return nil, ctxErr
	}
}

// Cancel sends a session/cancel notification to interrupt an in-flight turn.
func (c *Client) Cancel(sessionID string) error {
	return c.notify("session/cancel", struct {
		SessionID string `json:"sessionId"`
	}{
		SessionID: sessionID,
	})
}

// CancelAndWait sends a session/cancel notification for sessionID and waits for any
// in-flight PromptBlocks call on that session to settle and flush its trailing updates
// (bounded by ctx or default cancelSettleTimeout of 2.5s).
func (c *Client) CancelAndWait(ctx context.Context, sessionID string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.getCancelSettleTimeout())
		defer cancel()
	}

	if err := c.Cancel(sessionID); err != nil {
		return err
	}

	c.activePromptsMu.Lock()
	settled := c.activePrompts[sessionID]
	c.activePromptsMu.Unlock()

	if settled != nil {
		select {
		case <-settled:
		case <-c.doneCh:
		case <-ctx.Done():
			_ = c.flushUpdatesBestEffort(c.getCancelSettleTimeout())
			return ctx.Err()
		}
	}

	return c.FlushUpdates(ctx)
}

// RespondPermission replies to a server-initiated session/request_permission request,
// preserving the exact raw JSON-RPC ID (string or integer).
func (c *Client) RespondPermission(rawID json.RawMessage, optionID string, cancelled bool) error {
	if _, ok := normalizeRawID(rawID); !ok {
		return errors.New("permission response requires non-empty raw JSON-RPC id")
	}

	outcome := PermissionOutcome{Outcome: "selected", OptionID: optionID}
	if cancelled {
		outcome = PermissionOutcome{Outcome: "cancelled"}
	}
	encoded, err := json.Marshal(PermissionResponse{Outcome: outcome})
	if err != nil {
		return fmt.Errorf("marshal permission response: %w", err)
	}

	return c.writeMessage(RPCMessage{
		JSONRPC: "2.0",
		ID:      append(json.RawMessage(nil), rawID...),
		Result:  encoded,
	})
}

// Close closes stdin, gracefully waits for the ACP subprocess to exit, and kills
// the process tree if it fails to exit within the grace period so no orphans remain.
// All post-kill waits are strictly bounded to avoid hanging on zombie handles.
func (c *Client) Close() error {
	var closeErr error
	c.closeOnce.Do(func() {
		graceTimeout := c.getCloseGraceTimeout()
		killWaitTimeout := c.getCloseKillWaitTimeout()

		c.mu.Lock()
		c.closed = true
		stdin := c.stdin
		stdout := c.stdout
		stderr := c.stderr
		cmd := c.cmd
		doneCh := c.doneCh
		loopsStarted := c.loopsStarted
		c.mu.Unlock()

		if stdin != nil {
			_ = stdin.Close()
		}

		c.failAllPending(errors.New("acp client closed"))

		if cmd != nil && cmd.Process != nil {
			waitFn := c.waitCmdFn
			if waitFn == nil {
				waitFn = func(cmd *exec.Cmd) error { return cmd.Wait() }
			}
			killFn := c.killProcessTreeFn
			if killFn == nil {
				killFn = killProcessTree
			}

			waitDone := make(chan error, 1)
			go func() {
				waitDone <- waitFn(cmd)
			}()

			select {
			case err := <-waitDone:
				closeErr = err
			case <-time.After(graceTimeout):
				killFn(cmd)
				select {
				case err := <-waitDone:
					closeErr = err
				case <-time.After(killWaitTimeout):
					closeErr = fmt.Errorf("acp subprocess did not exit within %v after kill", killWaitTimeout)
					if stdout != nil {
						_ = stdout.Close()
					}
					if stderr != nil {
						_ = stderr.Close()
					}
				}
			}
		} else {
			if stdout != nil {
				_ = stdout.Close()
			}
			if stderr != nil {
				_ = stderr.Close()
			}
		}

		c.updateMu.Lock()
		c.updateStop = true
		if !loopsStarted {
			c.updateExited = true
		}
		c.updateCond.Broadcast()
		c.updateMu.Unlock()

		if doneCh != nil {
			select {
			case <-doneCh:
			case <-time.After(graceTimeout):
			}
		}

		wgDone := make(chan struct{})
		go func() {
			c.wg.Wait()
			close(wgDone)
		}()
		select {
		case <-wgDone:
		case <-time.After(killWaitTimeout):
			if closeErr == nil {
				closeErr = fmt.Errorf("acp client loops did not finish within %v", killWaitTimeout)
			}
		}
	})
	return closeErr
}
