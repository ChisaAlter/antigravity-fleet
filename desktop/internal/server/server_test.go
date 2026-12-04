package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

type mockPromptCall struct {
	SessionID string
	Blocks    []acp.ContentBlock
}

type mockPermResp struct {
	rawID     string
	optionID  string
	cancelled bool
}

type mockACPClient struct {
	opts acp.ClientOptions

	mu                sync.Mutex
	started           bool
	closed            bool
	initCount         int
	newSessOpts       []acp.SessionOptions
	resumeOpts        []acp.SessionOptions
	closeSessionCalls []string
	logoutCount       int
	setConfigCalls    [][3]string
	promptCalls       []mockPromptCall
	cancelCalls       []string
	permResponses     []mockPermResp

	initErr    error
	newSessErr error
	onPrompt   func(ctx context.Context, c *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error)
	configOpts []acp.ConfigOption
	sessions   []acp.SessionSummary
	tier       string
}

func (m *mockACPClient) Start(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.started = true
	return nil
}

func (m *mockACPClient) Initialize(ctx context.Context) (*acp.InitializeResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.initCount++
	if m.initErr != nil {
		return nil, m.initErr
	}
	meta := map[string]any{}
	if m.tier != "" {
		meta["antigravity"] = map[string]any{
			"tier": map[string]any{
				"id":   "g1-ultra-tier",
				"name": m.tier,
			},
		}
	}
	return &acp.InitializeResult{
		ProtocolVersion: acp.ProtocolVersion,
		AgentInfo:       acp.AgentInfo{Name: "antigravity-mock", Version: "1.5.17-mock"},
		Meta:            meta,
	}, nil
}

func (m *mockACPClient) NewSession(ctx context.Context, cwd string) (*acp.SessionNewResult, error) {
	return m.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: cwd})
}

func (m *mockACPClient) NewSessionWithOptions(ctx context.Context, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.newSessOpts = append(m.newSessOpts, opts)
	if m.newSessErr != nil {
		return nil, m.newSessErr
	}
	cfgOpts := m.configOpts
	if len(cfgOpts) == 0 {
		cfgOpts = []acp.ConfigOption{
			{ID: "mode", Name: "Mode", CurrentValue: "accept-edits", Options: []acp.ConfigSelectOption{
				{Value: "default", Name: "Default"},
				{Value: "accept-edits", Name: "Accept Edits"},
				{Value: "auto", Name: "Auto"},
				{Value: "plan", Name: "Plan"},
			}},
			{ID: "model", Name: "Model", CurrentValue: "gemini-4-neon", Options: []acp.ConfigSelectOption{
				{Value: "gemini-pro-orchestrator-neon", Name: "Orchestrator (Neon)"},
				{Value: "gemini-pro-orchestrator-argon", Name: "Orchestrator (Argon)"},
				{Value: "gemini-pro-orchestrator", Name: "Orchestrator (Carbon)"},
				{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
				{Value: "gemini-4-hydrogen", Name: "Gemini 4 Hydrogen"},
				{Value: "gemini-4-carbon", Name: "Gemini 4 Carbon"},
			}},
			{ID: "thought_level", Name: "Thought", CurrentValue: "high", Options: []acp.ConfigSelectOption{
				{Value: "low", Name: "Low"},
				{Value: "medium", Name: "Medium"},
				{Value: "high", Name: "High"},
				{Value: "xhigh", Name: "Extra"},
			}},
		}
	}
	return &acp.SessionNewResult{
		SessionID:     fmt.Sprintf("sess_%d", len(m.newSessOpts)),
		ConfigOptions: cfgOpts,
	}, nil
}

func (m *mockACPClient) ResumeSession(ctx context.Context, sessionID, cwd string) (*acp.SessionNewResult, error) {
	return m.ResumeSessionWithOptions(ctx, sessionID, acp.SessionOptions{Cwd: cwd})
}

func (m *mockACPClient) ResumeSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.resumeOpts = append(m.resumeOpts, opts)
	return &acp.SessionNewResult{
		SessionID: sessionID,
	}, nil
}

func (m *mockACPClient) CloseSession(ctx context.Context, sessionID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closeSessionCalls = append(m.closeSessionCalls, sessionID)
	return nil
}

func (m *mockACPClient) Logout(ctx context.Context) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.logoutCount++
	return nil
}

func (m *mockACPClient) ListSessions(ctx context.Context) (*acp.SessionListResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return &acp.SessionListResult{Sessions: m.sessions}, nil
}

func (m *mockACPClient) SetConfigOption(ctx context.Context, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.setConfigCalls = append(m.setConfigCalls, [3]string{sessionID, configID, value})
	return &acp.SetConfigOptionResult{
		ConfigOptions: []acp.ConfigOption{
			{ID: configID, CurrentValue: value},
		},
	}, nil
}

func (m *mockACPClient) Prompt(ctx context.Context, sessionID, text string) (*acp.PromptResult, error) {
	return m.PromptBlocks(ctx, sessionID, []acp.ContentBlock{{Type: "text", Text: text}})
}

func (m *mockACPClient) PromptBlocks(ctx context.Context, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
	m.mu.Lock()
	copied := make([]acp.ContentBlock, len(blocks))
	copy(copied, blocks)
	m.promptCalls = append(m.promptCalls, mockPromptCall{SessionID: sessionID, Blocks: copied})
	fn := m.onPrompt
	m.mu.Unlock()
	if fn != nil {
		return fn(ctx, m, sessionID, copied)
	}
	return &acp.PromptResult{StopReason: "end_turn"}, nil
}

func (m *mockACPClient) Cancel(sessionID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cancelCalls = append(m.cancelCalls, sessionID)
	return nil
}

func (m *mockACPClient) RespondPermission(rawID json.RawMessage, optionID string, cancelled bool) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.permResponses = append(m.permResponses, mockPermResp{
		rawID:     string(rawID),
		optionID:  optionID,
		cancelled: cancelled,
	})
	return nil
}

func (m *mockACPClient) Close() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = true
	return nil
}

type mockClientFactory struct {
	mu      sync.Mutex
	clients []*mockACPClient
	setup   func(idx int, c *mockACPClient)
}

func (f *mockClientFactory) NewClient(opts acp.ClientOptions) (ACPClient, error) {
	f.mu.Lock()
	idx := len(f.clients)
	c := &mockACPClient{opts: opts, tier: "Google AI Ultra"}
	if f.setup != nil {
		f.setup(idx, c)
	}
	f.clients = append(f.clients, c)
	f.mu.Unlock()
	return c, nil
}

func (f *mockClientFactory) allClients() []*mockACPClient {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*mockACPClient, len(f.clients))
	copy(out, f.clients)
	return out
}

func firstPromptText(blocks []acp.ContentBlock) string {
	for _, b := range blocks {
		if b.Type == "text" {
			return b.Text
		}
	}
	return ""
}

func dialWSAndAuth(t *testing.T, srv *Server, token string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := fmt.Sprintf("ws://127.0.0.1:%d/", srv.Port())
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial %s: %v", wsURL, err)
	}
	conn.SetReadLimit(16 * 1024 * 1024)

	authBytes, _ := json.Marshal(map[string]any{"type": "auth", "token": token})
	if err := conn.Write(ctx, websocket.MessageText, authBytes); err != nil {
		t.Fatalf("write auth: %v", err)
	}
	return conn
}

func readFrame(t *testing.T, conn *websocket.Conn, timeout time.Duration) serverFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	_, raw, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read ws frame: %v", err)
	}
	var f serverFrame
	if err := json.Unmarshal(raw, &f); err != nil {
		t.Fatalf("unmarshal ws frame (%s): %v", string(raw), err)
	}
	return f
}

func subscribeWS(t *testing.T, srv *Server) *websocket.Conn {
	t.Helper()
	conn := dialWSAndAuth(t, srv, srv.Token())
	authOK := readFrame(t, conn, 3*time.Second)
	if authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok, got %+v", authOK)
	}
	subBytes, _ := json.Marshal(map[string]any{"type": "subscribe", "sinceSeq": 0})
	if err := conn.Write(context.Background(), websocket.MessageText, subBytes); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}
	snap := readFrame(t, conn, 3*time.Second)
	if snap.Type != "snapshot" || snap.Snapshot == nil {
		t.Fatalf("expected snapshot, got %+v", snap)
	}
	return conn
}

func callRPC(t *testing.T, conn *websocket.Conn, id, method string, params any) (serverFrame, []serverFrame) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()

	reqBytes, err := json.Marshal(map[string]any{
		"type":   "rpc",
		"id":     id,
		"method": method,
		"params": params,
	})
	if err != nil {
		t.Fatalf("marshal rpc %s: %v", method, err)
	}
	if err := conn.Write(ctx, websocket.MessageText, reqBytes); err != nil {
		t.Fatalf("write rpc %s: %v", method, err)
	}

	var pushed []serverFrame
	for {
		f := readFrame(t, conn, 8*time.Second)
		if f.Type == "rpc_result" && f.ID == id {
			return f, pushed
		}
		pushed = append(pushed, f)
	}
}

func postMCP(t *testing.T, srv *Server, captainID, token string, body any) (*http.Response, []byte) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal mcp body: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.CaptainMCPEndpoint(captainID), bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new mcp req: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("X-Captain-Token", token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do mcp req: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, respBody
}

func callMCPTool(t *testing.T, srv *Server, captainID, toolName string, args any) (map[string]any, bool) {
	t.Helper()
	resp, raw := postMCP(t, srv, captainID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("mcp tool %s HTTP %d: %s", toolName, resp.StatusCode, string(raw))
	}
	var rpcResp struct {
		Result mcpCallToolResult `json:"result"`
		Error  *mcpRPCError      `json:"error"`
	}
	if err := json.Unmarshal(raw, &rpcResp); err != nil {
		t.Fatalf("unmarshal mcp resp: %v (%s)", err, string(raw))
	}
	if rpcResp.Error != nil {
		t.Fatalf("mcp tool %s jsonrpc error: %+v", toolName, rpcResp.Error)
	}
	if len(rpcResp.Result.Content) == 0 {
		t.Fatalf("mcp tool %s returned empty content", toolName)
	}
	if rpcResp.Result.IsError {
		return map[string]any{"errorText": rpcResp.Result.Content[0].Text}, true
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(rpcResp.Result.Content[0].Text), &parsed); err != nil {
		t.Fatalf("parse tool %s JSON text: %v (%s)", toolName, err, rpcResp.Result.Content[0].Text)
	}
	return parsed, false
}

func waitUntil(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func TestHTTPStaticHealthzAndWSAuth(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	uiFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><title>Captain v3</title></html>")},
	}
	srv, err := New(Options{
		Store:         st,
		UIFS:          uiFS,
		ClientFactory: &mockClientFactory{},
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", srv.Port()))
	if err != nil {
		t.Fatalf("GET /: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), "Captain v3") {
		t.Fatalf("GET / got status=%d body=%s", resp.StatusCode, string(body))
	}

	hResp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/healthz", srv.Port()))
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	var hJSON map[string]any
	_ = json.NewDecoder(hResp.Body).Decode(&hJSON)
	_ = hResp.Body.Close()
	if hResp.StatusCode != 200 || hJSON["ok"] != true {
		t.Fatalf("GET /healthz got status=%d json=%v", hResp.StatusCode, hJSON)
	}

	badConn := dialWSAndAuth(t, srv, "wrong-token")
	badFrame := readFrame(t, badConn, 3*time.Second)
	if badFrame.Type != "auth_error" || badFrame.Error == nil || badFrame.Error.Code != "UNAUTHORIZED" {
		t.Fatalf("expected auth_error, got %+v", badFrame)
	}
	_, _, readErr := badConn.Read(context.Background())
	var closeErr websocket.CloseError
	if !errors.As(readErr, &closeErr) || closeErr.Code != wsAuthCloseCode {
		t.Fatalf("expected WS close 4001, got %v", readErr)
	}

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// Verify legacy removed RPCs return METHOD_NOT_FOUND.
	for _, legacy := range []string{"bot.create", "captain.promote", "group.list", "thread.list", "automation.list"} {
		res, _ := callRPC(t, conn, "legacy-"+legacy, legacy, map[string]any{})
		if res.Error == nil || res.Error.Code != "METHOD_NOT_FOUND" {
			t.Fatalf("legacy RPC %s should return METHOD_NOT_FOUND, got %+v", legacy, res)
		}
	}
}

func TestMCPHTTPServerAuthToolsTaskAndDrive(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "架构船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Unauthorized rejected with 401
	unauthResp, _ := postMCP(t, srv, capJam.ID, "bad-token", map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"})
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad token, got %d", unauthResp.StatusCode)
	}

	// 2. initialize
	initResp, initRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2024-11-05"},
	})
	if initResp.StatusCode != http.StatusOK {
		t.Fatalf("initialize HTTP %d: %s", initResp.StatusCode, string(initRaw))
	}
	if initResp.Header.Get("Mcp-Session-Id") == "" {
		t.Fatalf("expected Mcp-Session-Id header")
	}
	if !strings.Contains(string(initRaw), `"2024-11-05"`) {
		t.Fatalf("unexpected initialize payload: %s", string(initRaw))
	}

	// 3. notifications/initialized -> 202 Accepted
	notifResp, _ := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"method":  "notifications/initialized",
	})
	if notifResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 for notification, got %d", notifResp.StatusCode)
	}

	// 4. server/discover & tools/list return exact 10 tools
	listResp, listRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
	})
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("tools/list HTTP %d: %s", listResp.StatusCode, string(listRaw))
	}
	var listDecoded struct {
		Result struct {
			Tools []mcpToolDef `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRaw, &listDecoded); err != nil {
		t.Fatalf("unmarshal tools/list: %v", err)
	}
	wantTools := map[string]bool{
		"dispatch_crew": true, "list_crew": true, "read_crew": true,
		"message_crew": true, "archive_crew": true,
		"task_list": true, "task_create": true, "task_update": true,
		"drive_read": true, "drive_write": true,
		"clarify_questions": true, "update_digest": true,
	}
	if len(listDecoded.Result.Tools) != len(wantTools) {
		t.Fatalf("expected %d MCP tools, got %d", len(wantTools), len(listDecoded.Result.Tools))
	}
	for _, td := range listDecoded.Result.Tools {
		if !wantTools[td.Name] {
			t.Fatalf("unexpected MCP tool: %s", td.Name)
		}
	}

	// 5. task_create, task_update (waiting + blockedBy + comment), task_list
	t1Res, isErr := callMCPTool(t, srv, capJam.ID, "task_create", map[string]any{
		"title":    "上游接口定义",
		"priority": "high",
	})
	if isErr {
		t.Fatalf("task_create t1 failed: %v", t1Res)
	}
	t1Map := t1Res["task"].(map[string]any)
	t1Code := t1Map["code"].(string)

	t2Res, isErr := callMCPTool(t, srv, capJam.ID, "task_create", map[string]any{
		"title":     "下游实现",
		"status":    "waiting",
		"blockedBy": []string{t1Code},
	})
	if isErr {
		t.Fatalf("task_create t2 failed: %v", t2Res)
	}
	t2Map := t2Res["task"].(map[string]any)
	t2Code := t2Map["code"].(string)

	updRes, isErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{
		"taskId":  t2Code,
		"status":  "in_progress",
		"comment": "上游已完成，解锁下游",
	})
	if isErr {
		t.Fatalf("task_update failed: %v", updRes)
	}
	updTask := updRes["task"].(map[string]any)
	if updTask["status"] != "in_progress" {
		t.Fatalf("expected status=in_progress, got %v", updTask["status"])
	}
	if comments, ok := updTask["comments"].([]any); !ok || len(comments) != 1 {
		t.Fatalf("expected 1 comment, got %v", updTask["comments"])
	}

	listTaskRes, isErr := callMCPTool(t, srv, capJam.ID, "task_list", map[string]any{})
	if isErr || int(listTaskRes["count"].(float64)) != 2 {
		t.Fatalf("expected 2 tasks, got %v (isErr=%v)", listTaskRes, isErr)
	}

	// 6. drive_write & drive_read & path traversal protection
	wRes, isErr := callMCPTool(t, srv, capJam.ID, "drive_write", map[string]any{
		"path":    "NOTES.md",
		"content": "# 架构备忘\n- 参考 TSK-1\n",
	})
	if isErr {
		t.Fatalf("drive_write failed: %v", wRes)
	}
	rRes, isErr := callMCPTool(t, srv, capJam.ID, "drive_read", map[string]any{
		"path": "NOTES.md",
	})
	if isErr || !strings.Contains(rRes["content"].(string), "参考 TSK-1") {
		t.Fatalf("drive_read mismatch: %v", rRes)
	}
	_, isErr = callMCPTool(t, srv, capJam.ID, "drive_read", map[string]any{
		"path": "../../etc/passwd",
	})
	if !isErr {
		t.Fatalf("expected drive_read path traversal to fail")
	}
}

func TestMCPDispatchCrewAutoAsyncWakeAndConfirmMode(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "proj")
	if err := os.MkdirAll(wsDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
		s.MaxConcurrentCrew = 2
	})
	capJam, capMeta, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "主控船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var crewGate sync.Mutex
	releaseCrew := make(chan struct{})
	var captainWakes atomic.Int32
	var crewRunCount atomic.Int32

	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				// Detect if this is captain auto-wake vs crew execution (single or aggregated callback).
				if strings.Contains(txt, "[船员完工异步回调") {
					captainWakes.Add(1)
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"已收到船员完工回报并完成核验。"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				crewRunCount.Add(1)
				select {
				case <-releaseCrew:
				case <-ctx.Done():
					return nil, ctx.Err()
				}
				crewGate.Lock()
				crewGate.Unlock()
				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"船员模块实现已完成并单测全绿。"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	var taskbarMu sync.Mutex
	var taskbarEvents [][2]bool

	srv, err := New(Options{
		Store:         st,
		ClientFactory: factory,
		ApplyTaskbar: func(running, needsAttention bool) {
			taskbarMu.Lock()
			taskbarEvents = append(taskbarEvents, [2]bool{running, needsAttention})
			taskbarMu.Unlock()
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Batch dispatch 2 crew in auto_async mode — returns immediately!
	start := time.Now()
	dispRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{"title": "后端模块", "brief": "实现后端模块 A"},
			{"title": "前端模块", "brief": "实现前端模块 B"},
		},
	})
	if isErr {
		t.Fatalf("dispatch_crew failed: %v", dispRes)
	}
	if time.Since(start) > 2*time.Second {
		t.Fatalf("dispatch_crew should return asynchronously, took %v", time.Since(start))
	}
	if dispRes["status"] != "dispatched" {
		t.Fatalf("expected status=dispatched, got %v", dispRes["status"])
	}

	// 2. Exceeding MaxConcurrentCrew (2) must be rejected while both are working.
	overRes, overErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "第3个船员",
		"brief": "应被并发上限拦截",
	})
	if !overErr || !strings.Contains(overRes["errorText"].(string), "上限") {
		t.Fatalf("expected MaxConcurrentCrew error, got err=%v res=%v", overErr, overRes)
	}

	// Wait until both crew start, verify crew NEVER mount Captain MCP (only isolated crew MCP) and DO receive CREW.md!
	waitUntil(t, 4*time.Second, "2 crew turns started", func() bool {
		return crewRunCount.Load() >= 2
	})
	for _, cl := range factory.allClients() {
		cl.mu.Lock()
		for _, opt := range cl.newSessOpts {
			if strings.Contains(opt.SystemPromptAppend, "Antigravity Crew") {
				for _, m := range opt.MCPServers {
					if strings.Contains(m.URL, "/api/mcp/captain/") || m.Name == "captain" {
						cl.mu.Unlock()
						t.Fatalf("crew session must NOT mount captain MCP, got %+v", opt.MCPServers)
					}
				}
				if len(opt.MCPServers) != 1 || opt.MCPServers[0].Name != "crew" || !strings.Contains(opt.MCPServers[0].URL, "/api/mcp/crew/") {
					cl.mu.Unlock()
					t.Fatalf("crew session must mount isolated crew MCP, got %+v", opt.MCPServers)
				}
				if !strings.Contains(opt.SystemPromptAppend, "CREW.md") {
					cl.mu.Unlock()
					t.Fatalf("crew session missing CREW.md injection")
				}
			}
		}
		cl.mu.Unlock()
	}

	// 3. Release crew -> verify 2 thread_completion events written to Captain JSONL AND Captain auto-woken (aggregated)!
	close(releaseCrew)

	waitUntil(t, 8*time.Second, "captain received 2 thread_completion events and auto-woke", func() bool {
		evts := st.ListEvents(capJam.ID, 50)
		completions := 0
		for _, e := range evts {
			if e.Type == "thread_completion" {
				completions++
			}
		}
		return completions == 2 && captainWakes.Load() >= 1
	})

	// Verify Captain session DID mount HTTP MCP with X-Captain-Token, Delegation-First charter, and AGENTS.md!
	foundCaptainMCP := false
	for _, cl := range factory.allClients() {
		cl.mu.Lock()
		for _, opt := range cl.newSessOpts {
			if strings.Contains(opt.SystemPromptAppend, "Delegation-First 铁律") {
				if len(opt.MCPServers) == 1 && opt.MCPServers[0].Type == "http" &&
					strings.Contains(opt.MCPServers[0].URL, "/api/mcp/captain/"+capJam.ID) &&
					strings.Contains(opt.SystemPromptAppend, "AGENTS.md") &&
					strings.Contains(opt.SystemPromptAppend, "mcp_captain_dispatch_crew") &&
					strings.Contains(opt.SystemPromptAppend, "最高优先级铁律重申") {
					foundCaptainMCP = true
				}
			}
		}
		cl.mu.Unlock()
	}
	if !foundCaptainMCP {
		t.Fatalf("expected captain session to mount HTTP MCP server, Delegation-First charter, and AGENTS.md")
	}

	// 4. Test list_crew, read_crew (with report), archive_crew
	crewList := st.ListCrewByCaptain(capJam.ID)
	if len(crewList) != 2 {
		t.Fatalf("expected 2 crew jams, got %d", len(crewList))
	}
	reportRel := filepath.Join("reports", crewList[0].Code+".md")
	if _, err := st.WriteDriveFile(capJam.ID, reportRel, "# 报告\n全部完成"); err != nil {
		t.Fatalf("write crew report: %v", err)
	}
	readRes, isErr := callMCPTool(t, srv, capJam.ID, "read_crew", map[string]any{"crewId": crewList[0].Code})
	if isErr || !strings.Contains(readRes["report"].(string), "全部完成") {
		t.Fatalf("read_crew failed to return report: %v", readRes)
	}
	archRes, isErr := callMCPTool(t, srv, capJam.ID, "archive_crew", map[string]any{"crewId": crewList[0].Code})
	if isErr || archRes["archived"] != true {
		t.Fatalf("archive_crew failed: %v", archRes)
	}
	_ = capMeta

	// 5. Switch to confirm mode -> dispatch_crew creates PendingAsk -> ask.respond approves & dispatches!
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "confirm"
	})
	confirmRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title":  "需确认任务",
		"brief":  "确认后派发执行",
		"reason": "涉及架构调整",
	})
	if isErr || confirmRes["status"] != "awaiting_confirmation" {
		t.Fatalf("expected awaiting_confirmation, got %v (isErr=%v)", confirmRes, isErr)
	}
	askID := confirmRes["askId"].(string)

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	respFrame, _ := callRPC(t, conn, "approve-dispatch", "ask.respond", map[string]any{
		"askId": askID,
		"answer": map[string]any{
			"optionId": "approve",
			"decision": "approve",
		},
	})
	if respFrame.Error != nil {
		t.Fatalf("ask.respond dispatch_confirm error: %+v", respFrame.Error)
	}
	resMap := respFrame.Result.(map[string]any)
	dispatchedIDs, ok := resMap["dispatchedJamIds"].([]any)
	if !ok || len(dispatchedIDs) != 1 {
		t.Fatalf("expected 1 dispatchedJamId after confirm approval, got %+v", resMap)
	}
}

func TestConcurrentChatSendQueueInterruptAndCrewIsolation(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false // keep captain timeline deterministic for this test
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "指挥官",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "后台长任务船员",
		TitleSource:   store.TitleSourceDefault,
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	capTurn1Started := make(chan struct{})
	crewStarted := make(chan struct{})
	releaseCrew := make(chan struct{})
	var crewCancelled atomic.Bool
	var capPromptsMu sync.Mutex
	var capPrompts []string

	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.HasPrefix(txt, "CREW:") {
					close(crewStarted)
					// Also test session_info_update smart title overwrite for default/prompt_preview crew
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "session_info_update",
						Title:         "ACP 自动标题",
					})
					select {
					case <-releaseCrew:
						mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
							SessionUpdate: "agent_message_chunk",
							Content:       json.RawMessage(`{"type":"text","text":"船员不受船长中止影响，顺利完工"}`),
						})
						return &acp.PromptResult{StopReason: "end_turn"}, nil
					case <-ctx.Done():
						crewCancelled.Store(true)
						return nil, ctx.Err()
					}
				}

				capPromptsMu.Lock()
				capPrompts = append(capPrompts, txt)
				n := len(capPrompts)
				capPromptsMu.Unlock()

				// Manual captain title must NEVER be overwritten by session_info_update
				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "session_info_update",
					Title:         "不应覆盖手动标题",
				})

				if n == 1 {
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_thought_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"半截思考内容"}`),
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"半截正文内容"}`),
					})
					close(capTurn1Started)
					<-ctx.Done()
					return nil, ctx.Err()
				}

				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"收到新指令: ` + txt + `"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Start background crew task
	rCrew, _ := callRPC(t, conn, "send-crew", "chat.send", map[string]any{
		"jamId": crewJam.ID,
		"text":  "CREW: 执行长任务",
	})
	if rCrew.Error != nil {
		t.Fatalf("chat.send crew failed: %+v", rCrew.Error)
	}
	<-crewStarted

	// 2. Start Captain turn 1
	rCap1, _ := callRPC(t, conn, "send-cap-1", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "CAP-TURN-1",
	})
	if rCap1.Error != nil {
		t.Fatalf("chat.send cap 1 failed: %+v", rCap1.Error)
	}
	<-capTurn1Started

	// 3. Queue Turn 3 (queue) then send Turn 2 (interrupt)!
	// Interrupt must cancel ONLY Captain Turn 1 (preserving partial output!), run Turn 2, then Turn 3,
	// and NEVER cancel the background Crew!
	_, _ = callRPC(t, conn, "send-cap-3", "chat.send", map[string]any{
		"jamId":    capJam.ID,
		"text":     "CAP-TURN-3-QUEUED",
		"delivery": "queue",
	})
	_, _ = callRPC(t, conn, "send-cap-2", "chat.send", map[string]any{
		"jamId":    capJam.ID,
		"text":     "CAP-TURN-2-INTERRUPT",
		"delivery": "interrupt",
	})

	waitUntil(t, 5*time.Second, "captain finished all 3 turns", func() bool {
		capPromptsMu.Lock()
		n := len(capPrompts)
		capPromptsMu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 3 && j.Status == store.JamStatusIdle
	})

	// Check order: Turn 1 -> Interrupt Turn 2 -> Queued Turn 3
	capPromptsMu.Lock()
	order := append([]string(nil), capPrompts...)
	capPromptsMu.Unlock()
	if len(order) != 3 || order[0] != "CAP-TURN-1" || order[1] != "CAP-TURN-2-INTERRUPT" || order[2] != "CAP-TURN-3-QUEUED" {
		t.Fatalf("unexpected captain execution order: %v", order)
	}

	// Verify partial output from aborted Turn 1 was preserved in Captain JSONL!
	capEvents := st.ListEvents(capJam.ID, 50)
	foundAbortedPartial := false
	for _, ev := range capEvents {
		if ev.Type != "assistant" {
			continue
		}
		raw, _ := json.Marshal(ev.Payload)
		s := string(raw)
		if strings.Contains(s, `"aborted"`) && strings.Contains(s, "半截思考内容") && strings.Contains(s, "半截正文内容") {
			foundAbortedPartial = true
		}
	}
	if !foundAbortedPartial {
		t.Fatalf("expected aborted Turn 1 partial thinking+text to be persisted")
	}

	// Verify background Crew was NOT cancelled by Captain interrupt!
	if crewCancelled.Load() {
		t.Fatalf("interrupting captain must NEVER cancel background crew!")
	}
	close(releaseCrew)
	waitUntil(t, 4*time.Second, "crew finished cleanly", func() bool {
		j, _ := st.GetJam(crewJam.ID)
		return j.Status == store.JamStatusDone
	})

	// Verify smart title protection:
	finalCap, _ := st.GetJam(capJam.ID)
	if finalCap.Title != "指挥官" || finalCap.TitleSource != store.TitleSourceManual {
		t.Fatalf("manual captain title was overwritten: %q (%s)", finalCap.Title, finalCap.TitleSource)
	}
	finalCrew, _ := st.GetJam(crewJam.ID)
	if finalCrew.Title != "ACP 自动标题" || finalCrew.TitleSource != store.TitleSourceAcpAuto {
		t.Fatalf("expected crew prompt_preview title to update to acp_auto, got %q (%s)", finalCrew.Title, finalCrew.TitleSource)
	}
}

func TestPermissionDiffPreviewMultimodalAndCleanShutdown(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	sampleFile := filepath.Join(wsDir, "notes.txt")
	_ = os.WriteFile(sampleFile, []byte("hello attachment content"), 0o644)

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "审批测试船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	turn2Started := make(chan struct{})
	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				if strings.Contains(firstPromptText(blocks), "HANG-UNTIL-SHUTDOWN") {
					close(turn2Started)
					<-ctx.Done()
					return nil, ctx.Err()
				}
				permDone := make(chan struct{})
				go func() {
					mc.opts.OnPermissionRequest(json.RawMessage(`42`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-diff-1",
							Name:       "edit_file",
							Title:      "编辑 main.go",
							Locations:  []acp.ToolLocation{{Path: "main.go", Line: 12}},
							Content: []acp.ToolCallContent{
								{Type: "diff", Path: "main.go", OldText: "oldLine()", NewText: "newLine()"},
							},
						},
						Options: []acp.PermissionOption{
							{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
							{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
						},
					})
					close(permDone)
				}()
				<-permDone
				return &acp.PromptResult{
					StopReason: "end_turn",
					Usage:      &acp.PromptUsage{InputTokens: 100, OutputTokens: 50, TotalTokens: 150},
				}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}

	conn := subscribeWS(t, srv)

	// Send multimodal chat with image data URL + local file attachment
	sendRes, _ := callRPC(t, conn, "send-mm", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "请审查图片与附件",
		"attachments": []map[string]any{
			{"kind": "image", "name": "shot.png", "mimeType": "image/png", "data": "data:image/png;base64,iVBORw0KGgo="},
			{"kind": "file", "name": "notes.txt", "path": sampleFile},
		},
	})
	if sendRes.Error != nil {
		t.Fatalf("multimodal chat.send failed: %+v", sendRes.Error)
	}

	// Wait for live permission ask and verify Locations + DiffPreview
	var liveAsk store.PendingAsk
	waitUntil(t, 4*time.Second, "live permission ask created", func() bool {
		asks := st.ListAsks(capJam.ID, store.AskStatusLive)
		if len(asks) == 1 {
			liveAsk = asks[0]
			return true
		}
		return false
	})
	if len(liveAsk.Locations) != 1 || liveAsk.Locations[0].Path != "main.go" || liveAsk.Locations[0].Line != 12 {
		t.Fatalf("expected Locations propagated, got %+v", liveAsk.Locations)
	}
	if liveAsk.DiffPreview == nil || liveAsk.DiffPreview.OldText != "oldLine()" || liveAsk.DiffPreview.NewText != "newLine()" {
		t.Fatalf("expected DiffPreview propagated, got %+v", liveAsk.DiffPreview)
	}

	// Respond to permission ask
	respFrame, _ := callRPC(t, conn, "perm-ok", "ask.respond", map[string]any{
		"askId":  liveAsk.ID,
		"answer": map[string]any{"optionId": "allow_once", "decision": "approve"},
	})
	if respFrame.Error != nil {
		t.Fatalf("ask.respond failed: %+v", respFrame.Error)
	}

	waitUntil(t, 4*time.Second, "turn 1 completed with usage", func() bool {
		j, _ := st.GetJam(capJam.ID)
		return j.Status == store.JamStatusIdle && j.Usage != nil && j.Usage.TotalTokens == 150
	})

	// Verify multimodal blocks sent to PromptBlocks
	clients := factory.allClients()
	if len(clients) == 0 {
		t.Fatalf("expected mock client")
	}
	cl := clients[0]
	cl.mu.Lock()
	if len(cl.promptCalls) == 0 || len(cl.promptCalls[0].Blocks) != 3 {
		cl.mu.Unlock()
		t.Fatalf("expected 3 multimodal blocks (text+image+resource), got %+v", cl.promptCalls)
	}
	b := cl.promptCalls[0].Blocks
	cl.mu.Unlock()
	if b[0].Type != "text" || b[1].Type != "image" || b[1].Data != "iVBORw0KGgo=" || b[2].Type != "resource" || b[2].Resource == nil || !strings.Contains(b[2].Resource.Text, "hello attachment content") {
		t.Fatalf("unexpected PromptBlocks: %+v", b)
	}

	// Start an in-flight turn and call Shutdown(): verify CloseSession called and jam reset to idle!
	_, _ = callRPC(t, conn, "send-hang", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "HANG-UNTIL-SHUTDOWN",
	})
	<-turn2Started

	_ = conn.Close(websocket.StatusNormalClosure, "bye")
	if err := srv.Shutdown(); err != nil {
		t.Fatalf("Shutdown error: %v", err)
	}

	cl.mu.Lock()
	closedSessionCount := len(cl.closeSessionCalls)
	clientClosed := cl.closed
	cl.mu.Unlock()
	if closedSessionCount == 0 || !clientClosed {
		t.Fatalf("expected Shutdown to call CloseSession and Close, got closeSessionCalls=%d closed=%v", closedSessionCount, clientClosed)
	}

	afterJam, _ := st.GetJam(capJam.ID)
	if afterJam.Status == store.JamStatusWorking {
		t.Fatalf("expected zero zombie working jam after Shutdown, got status=%s", afterJam.Status)
	}
}

func TestCWDSystem32InterceptionProbeAuthAndDesktopGitRPCs(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.New(dataDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	// 1. ProbeRuntime auth required (-32000) sets AuthRequired=true and uses <dataDir>/probe-cwd!
	authFailFactory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			if idx == 0 {
				c.newSessErr = &acp.RPCError{Code: -32000, Message: "Authentication required"}
			}
		},
	}

	var appliedThemes []string
	var openedURL string
	var shownPath string

	srv, err := New(Options{
		Store:         st,
		ClientFactory: authFailFactory,
		ApplyTheme:    func(pref string) { appliedThemes = append(appliedThemes, pref) },
		OpenExternal:  func(rawURL string) error { openedURL = rawURL; return nil },
		ShowItemInFolder: func(rawPath string) error {
			shownPath = rawPath
			return nil
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	rt, probeErr := srv.acpMgr.ProbeRuntime(context.Background(), true)
	if probeErr == nil || !rt.AuthRequired || !strings.Contains(rt.Error, "acp --login") {
		t.Fatalf("expected AuthRequired=true with Chinese guidance, got rt=%+v err=%v", rt, probeErr)
	}
	// Verify probe used <dataDir>/probe-cwd (never System32 or os.Getwd).
	probeClient := authFailFactory.allClients()[0]
	probeClient.mu.Lock()
	if len(probeClient.newSessOpts) != 1 || !strings.EqualFold(filepath.Clean(probeClient.newSessOpts[0].Cwd), filepath.Join(dataDir, "probe-cwd")) {
		probeClient.mu.Unlock()
		t.Fatalf("expected probe cwd=%s, got %+v", filepath.Join(dataDir, "probe-cwd"), probeClient.newSessOpts)
	}
	probeClient.mu.Unlock()

	// 2. Second probe succeeds with Google AI Ultra tier & closes probe session.
	rt2, probeErr2 := srv.acpMgr.ProbeRuntime(context.Background(), true)
	if probeErr2 != nil || !rt2.AcpReady || rt2.AuthRequired || rt2.AcpTier != "Google AI Ultra" {
		t.Fatalf("expected healthy Ultra probe, got rt=%+v err=%v", rt2, probeErr2)
	}

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 3. captain.create blocks C:\Windows\System32!
	sysResp, _ := callRPC(t, conn, "cap-sys32", "captain.create", map[string]any{
		"alias":                "非法船长",
		"defaultWorkspacePath": `C:\Windows\System32`,
	})
	if sysResp.Error == nil || sysResp.Error.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN for System32 workspace, got %+v", sysResp)
	}

	// 4. resolveJamCwd also intercepts restricted system dir and falls back to Captain Drive!
	capJam, capMeta, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "安全船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	badJam := capJam
	badJam.WorkspacePath = `C:\Windows\System32`
	resolved := srv.acpMgr.resolveJamCwd(badJam)
	if store.IsRestrictedSystemDir(resolved) || !strings.EqualFold(filepath.Clean(resolved), filepath.Clean(capMeta.DriveDir)) {
		t.Fatalf("expected resolveJamCwd fallback to driveDir %s, got %s", capMeta.DriveDir, resolved)
	}

	// 5. settings.update & desktop.setTheme invoke ApplyTheme; desktop.* callbacks work
	_, _ = callRPC(t, conn, "set-theme", "desktop.setTheme", map[string]any{"theme": "dark"})
	_, _ = callRPC(t, conn, "upd-settings", "settings.update", map[string]any{
		"settings": map[string]any{"themePreference": "light"},
	})
	if len(appliedThemes) != 2 || appliedThemes[0] != "dark" || appliedThemes[1] != "light" {
		t.Fatalf("expected ApplyTheme([dark light]), got %v", appliedThemes)
	}

	_, _ = callRPC(t, conn, "open-ext", "desktop.openExternal", map[string]any{"url": "https://example.com"})
	if openedURL != "https://example.com" {
		t.Fatalf("expected OpenExternal callback, got %q", openedURL)
	}

	// 6. Real Git repo + git.info / git.diff / workspace.listFiles / desktop.readFilePreview
	repoDir := filepath.Join(t.TempDir(), "repo")
	_ = os.MkdirAll(repoDir, 0o755)
	runCmd := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	runCmd("init")
	runCmd("config", "user.email", "test@example.com")
	runCmd("config", "user.name", "Test")
	readmePath := filepath.Join(repoDir, "README.md")
	_ = os.WriteFile(readmePath, []byte("# Hello\n"), 0o644)
	runCmd("add", ".")
	runCmd("commit", "-m", "init")
	_ = os.WriteFile(readmePath, []byte("# Hello\nWorld\n"), 0o644)

	wsRes, _ := callRPC(t, conn, "set-ws", "chat.setWorkspace", map[string]any{
		"jamId":         capJam.ID,
		"workspacePath": repoDir,
	})
	if wsRes.Error != nil {
		t.Fatalf("chat.setWorkspace failed: %+v", wsRes.Error)
	}

	gitInfoRes, _ := callRPC(t, conn, "git-info", "git.info", map[string]any{"jamId": capJam.ID})
	if gitInfoRes.Error != nil {
		t.Fatalf("git.info failed: %+v", gitInfoRes.Error)
	}
	giMap := gitInfoRes.Result.(map[string]any)
	if giMap["isGit"] != true || int(giMap["dirtyCount"].(float64)) != 1 {
		t.Fatalf("unexpected git.info: %+v", giMap)
	}

	gitDiffRes, _ := callRPC(t, conn, "git-diff", "git.diff", map[string]any{"jamId": capJam.ID})
	if gitDiffRes.Error != nil {
		t.Fatalf("git.diff failed: %+v", gitDiffRes.Error)
	}
	gdMap := gitDiffRes.Result.(map[string]any)
	if int(gdMap["totalAdditions"].(float64)) != 1 {
		t.Fatalf("unexpected git.diff: %+v", gdMap)
	}

	listFilesRes, _ := callRPC(t, conn, "list-files", "workspace.listFiles", map[string]any{"jamId": capJam.ID})
	if listFilesRes.Error != nil {
		t.Fatalf("workspace.listFiles failed: %+v", listFilesRes.Error)
	}
	if files := listFilesRes.Result.(map[string]any)["files"].([]any); len(files) != 1 {
		t.Fatalf("expected 1 file in repo, got %v", files)
	}

	prevRes, _ := callRPC(t, conn, "preview", "desktop.readFilePreview", map[string]any{"path": readmePath})
	if prevRes.Error != nil {
		t.Fatalf("desktop.readFilePreview failed: %+v", prevRes.Error)
	}
	if !strings.Contains(prevRes.Result.(map[string]any)["text"].(string), "World") {
		t.Fatalf("unexpected preview: %+v", prevRes.Result)
	}

	_, _ = callRPC(t, conn, "show-in-folder", "desktop.showInFolder", map[string]any{"path": readmePath})
	if shownPath != readmePath {
		t.Fatalf("expected ShowItemInFolder callback with %s, got %q", readmePath, shownPath)
	}

	// 7. acp.logout updates AuthRequired=true
	logoutRes, _ := callRPC(t, conn, "logout", "acp.logout", map[string]any{})
	if logoutRes.Error != nil {
		t.Fatalf("acp.logout failed: %+v", logoutRes.Error)
	}
	if !st.GetRuntimeStatus().AuthRequired {
		t.Fatalf("expected AuthRequired=true after acp.logout")
	}
}

func TestAutoAsyncCaptainMCPAutoApprovalAndExternalToolGuard(t *testing.T) {
	// Unit-level allowlist boundary checks.
	shouldAllow := []acp.PermissionToolCall{
		{Name: "mcp_captain_dispatch_crew"},
		{Name: "mcp__captain__task_create"},
		{Name: "mcp_captain-bridge_drive_write"},
		{Name: "captain:list_crew"},
		{Name: "mcp_captain_clarify_questions"},
		{Name: "mcp_captain_update_digest"},
		{Title: "mcp_captain_read_crew"},
	}
	for _, tc := range shouldAllow {
		if !isBuiltInCaptainMCPTool(tc) {
			t.Fatalf("expected built-in captain MCP tool to match: %+v", tc)
		}
	}
	shouldReject := []acp.PermissionToolCall{
		{Name: "run_command"},
		{Name: "write_file"},
		{Name: "edit_file"},
		{Name: "task_update"},
		{Name: "dispatch_crew"},
		{Name: "run_command", Title: "dispatch_crew"},
		{Name: "mcp_other_dispatch_crew"},
		{Name: "mcp_captain_unknown_tool"},
		{Name: "dispatch_crew", Kind: "execute"},
		{Name: "drive_write", Kind: "write"},
	}
	for _, tc := range shouldReject {
		if isBuiltInCaptainMCPTool(tc) {
			t.Fatalf("expected non-built-in / dangerous tool to be rejected: %+v", tc)
		}
	}

	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
	})
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "丝滑船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "受控船员",
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	opts := []acp.PermissionOption{
		{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
		{OptionID: "allow_always", Name: "始终允许", Kind: "allow_always"},
		{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
	}

	runCmdBlocked := make(chan struct{})
	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				switch txt {
				case "CAP-MCP-AND-RUNCMD":
					// 1. Built-in captain MCP tool -> must auto-approve synchronously with allow_once & zero PendingAsk!
					mc.opts.OnPermissionRequest(json.RawMessage(`101`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-mcp-1",
							Name:       "mcp_captain_dispatch_crew",
							Title:      "mcp_captain_dispatch_crew",
						},
						Options: opts,
					})
					// 2. run_command -> must NOT auto-approve; must block on PendingAsk!
					done := make(chan struct{})
					go func() {
						mc.opts.OnPermissionRequest(json.RawMessage(`102`), acp.PermissionRequest{
							SessionID: sessionID,
							ToolCall: acp.PermissionToolCall{
								ToolCallID: "tc-cmd-1",
								Name:       "run_command",
								Title:      "Run rm -rf",
								Kind:       "execute",
								RawInput:   json.RawMessage(`{"command":"echo danger"}`),
							},
							Options: opts,
						})
						close(done)
					}()
					close(runCmdBlocked)
					<-done
					return &acp.PromptResult{StopReason: "end_turn"}, nil

				case "CREW-NEVER-AUTO":
					// Even if a crew somehow received a tool named dispatch_crew, Role != captain -> NEVER auto-approve!
					mc.opts.OnPermissionRequest(json.RawMessage(`201`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-crew-1",
							Name:       "mcp_captain_dispatch_crew",
						},
						Options: opts,
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// Trigger captain turn with both mcp_captain_dispatch_crew and run_command.
	_, _ = callRPC(t, conn, "cap-go", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "CAP-MCP-AND-RUNCMD",
	})
	<-runCmdBlocked

	// Wait for run_command PendingAsk to be created.
	var cmdAsk store.PendingAsk
	waitUntil(t, 4*time.Second, "run_command created live PendingAsk", func() bool {
		asks := st.ListAsks(capJam.ID, store.AskStatusLive)
		if len(asks) == 1 {
			cmdAsk = asks[0]
			return true
		}
		return false
	})
	if cmdAsk.ToolName != "run_command" {
		t.Fatalf("expected live ask for run_command only, got %+v", cmdAsk)
	}
	// Verify mcp_captain_dispatch_crew was NEVER persisted as a PendingAsk and ALREADY got allow_once!
	allCapAsks := st.ListAsks(capJam.ID, "")
	if len(allCapAsks) != 1 {
		t.Fatalf("expected only 1 ask (run_command), got %d: %+v", len(allCapAsks), allCapAsks)
	}
	capClient := factory.allClients()[0]
	capClient.mu.Lock()
	if len(capClient.permResponses) != 1 || capClient.permResponses[0].rawID != "101" || capClient.permResponses[0].optionID != "allow_once" || capClient.permResponses[0].cancelled {
		capClient.mu.Unlock()
		t.Fatalf("expected auto allow_once for rawID 101, got %+v", capClient.permResponses)
	}
	capClient.mu.Unlock()

	// Reject run_command so captain turn finishes cleanly.
	_, _ = callRPC(t, conn, "cmd-deny", "ask.respond", map[string]any{
		"askId":  cmdAsk.ID,
		"answer": map[string]any{"optionId": "reject_once", "decision": "deny"},
	})
	waitUntil(t, 4*time.Second, "captain finished after rejecting run_command", func() bool {
		j, _ := st.GetJam(capJam.ID)
		return j.Status == store.JamStatusIdle
	})

	// Verify Crew is NEVER auto-approved even in auto_async mode.
	_, _ = callRPC(t, conn, "crew-go", "chat.send", map[string]any{
		"jamId": crewJam.ID,
		"text":  "CREW-NEVER-AUTO",
	})
	var crewAsk store.PendingAsk
	waitUntil(t, 4*time.Second, "crew permission blocked on PendingAsk", func() bool {
		asks := st.ListAsks(crewJam.ID, store.AskStatusLive)
		if len(asks) == 1 {
			crewAsk = asks[0]
			return true
		}
		return false
	})
	_, _ = callRPC(t, conn, "crew-deny", "ask.respond", map[string]any{
		"askId":  crewAsk.ID,
		"answer": map[string]any{"optionId": "reject_once", "decision": "deny"},
	})
	waitUntil(t, 4*time.Second, "crew turn settled", func() bool {
		j, _ := st.GetJam(crewJam.ID)
		return j.Status == store.JamStatusDone || j.Status == store.JamStatusIdle
	})
}

func TestMCPProtocolNegotiationAndUnboundDispatchFallback(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	// Unbound captain (empty DefaultWorkspacePath)
	capJam, capMeta, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "未绑定项目船长",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. GET with Accept: text/event-stream returns 405 per Streamable HTTP spec.
	sseReq, _ := http.NewRequest(http.MethodGet, srv.CaptainMCPEndpoint(capJam.ID), nil)
	sseReq.Header.Set("X-Captain-Token", srv.Token())
	sseReq.Header.Set("Accept", "text/event-stream")
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("GET sse probe: %v", err)
	}
	_ = sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("expected 405 for GET Accept: text/event-stream, got %d", sseResp.StatusCode)
	}

	// 2. initialize negotiates 2025-03-26 cleanly.
	initResp, initRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2025-03-26"},
	})
	if initResp.StatusCode != http.StatusOK || !strings.Contains(string(initRaw), `"2025-03-26"`) {
		t.Fatalf("expected negotiated protocolVersion 2025-03-26, got status=%d body=%s", initResp.StatusCode, string(initRaw))
	}

	// 3. dispatch_crew with empty workspacePath and non-existent guessed workspacePath both fall back to safe existing dir.
	resEmpty, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "定位并调研目标项目",
		"brief": "自行定位目标项目并汇报结构",
	})
	if isErr || resEmpty["status"] != "dispatched" {
		t.Fatalf("dispatch_crew with empty workspacePath failed: err=%v res=%v", isErr, resEmpty)
	}
	dispatched1 := resEmpty["dispatched"].([]any)[0].(map[string]any)
	ws1 := dispatched1["workspacePath"].(string)
	if !strings.EqualFold(filepath.Clean(ws1), filepath.Clean(capMeta.DriveDir)) {
		t.Fatalf("expected empty workspacePath fallback to DriveDir %s, got %s", capMeta.DriveDir, ws1)
	}

	resGuessed, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title":         "容错不存在路径",
		"brief":         "目标路径不存在时自动回落",
		"workspacePath": filepath.Join(t.TempDir(), "does-not-exist-yet"),
	})
	if isErr || resGuessed["status"] != "dispatched" {
		t.Fatalf("dispatch_crew with non-existent workspacePath failed: err=%v res=%v", isErr, resGuessed)
	}
	dispatched2 := resGuessed["dispatched"].([]any)[0].(map[string]any)
	ws2 := dispatched2["workspacePath"].(string)
	if info, statErr := os.Stat(ws2); statErr != nil || !info.IsDir() {
		t.Fatalf("expected fallback workspacePath to be an existing dir, got %s (err=%v)", ws2, statErr)
	}

	// 4. Restricted system directory is still strictly rejected.
	_, isErr = callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title":         "非法系统目录",
		"brief":         "应被拒绝",
		"workspacePath": `C:\Windows\System32`,
	})
	if !isErr {
		t.Fatalf("expected dispatch_crew in System32 to be rejected")
	}
}

type liveClientFactory struct {
	store       *store.Store
	mu          sync.Mutex
	permLog     []string
	updateLog   []string
	stderrLog   []string
	clientCount int
}

func (f *liveClientFactory) NewClient(opts acp.ClientOptions) (ACPClient, error) {
	binPath, _, err := acp.FindAntigravityBinary(f.store.GetSettings().AntigravityBinPath)
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	idx := f.clientCount
	f.clientCount++
	f.mu.Unlock()

	origUpdate := opts.OnUpdate
	origPerm := opts.OnPermissionRequest
	opts.BinPath = binPath
	opts.OnUpdate = func(sessionID string, update acp.SessionUpdate) {
		if update.SessionUpdate == "tool_call" || update.SessionUpdate == "tool_call_update" {
			f.mu.Lock()
			f.updateLog = append(f.updateLog, fmt.Sprintf("client#%d %s id=%s name=%q title=%q kind=%q status=%q", idx, update.SessionUpdate, update.ToolCallID, update.Name, update.Title, update.Kind, update.Status))
			f.mu.Unlock()
		}
		if origUpdate != nil {
			origUpdate(sessionID, update)
		}
	}
	opts.OnPermissionRequest = func(rawID json.RawMessage, req acp.PermissionRequest) {
		f.mu.Lock()
		f.permLog = append(f.permLog, fmt.Sprintf("client#%d perm name=%q title=%q kind=%q id=%s opts=%+v", idx, req.ToolCall.Name, req.ToolCall.Title, req.ToolCall.Kind, req.ToolCall.ToolCallID, req.Options))
		f.mu.Unlock()
		if origPerm != nil {
			origPerm(rawID, req)
		}
	}
	opts.OnStderr = func(line string) {
		f.mu.Lock()
		f.stderrLog = append(f.stderrLog, fmt.Sprintf("client#%d stderr: %s", idx, line))
		f.mu.Unlock()
	}
	return acp.NewClient(opts), nil
}

func TestLiveCaptainDispatchProjectOverview(t *testing.T) {
	if os.Getenv("CAPTAIN_LIVE_ACP_TEST") != "1" {
		t.Skip("set CAPTAIN_LIVE_ACP_TEST=1 to run live antigravity.exe acp --stdio dispatch verification")
	}

	tempRoot, err := os.MkdirTemp("", "agy-captain-live-dispatch-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer func() {
		_ = os.RemoveAll(tempRoot)
	}()

	st, err := store.New(tempRoot)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
		s.DefaultMode = "accept-edits"
		s.DefaultModel = "gemini-4-neon-high"
	})

	// Create an UNBOUND blank captain (no DefaultWorkspacePath).
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "实机验收船长",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	factory := &liveClientFactory{store: st}
	srv, err := New(Options{
		Store:         st,
		ClientFactory: factory,
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("srv.Start: %v", err)
	}
	defer func() {
		_ = srv.Shutdown()
	}()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// Auto-approve any permission ask ONLY for Crew (so background crew can finish reading repo),
	// while asserting ZERO permission asks are ever created for Captain!
	stopAskWatcher := make(chan struct{})
	defer close(stopAskWatcher)
	var capAsksMu sync.Mutex
	var capAsks []store.PendingAsk
	go func() {
		approved := map[string]bool{}
		for {
			select {
			case <-stopAskWatcher:
				return
			case <-time.After(150 * time.Millisecond):
				for _, ask := range st.ListAsks("", store.AskStatusLive) {
					if ask.JamID == capJam.ID {
						capAsksMu.Lock()
						capAsks = append(capAsks, ask)
						capAsksMu.Unlock()
						// Deny or log captain ask? Reject so test fails clearly instead of hanging.
						if !approved[ask.ID] {
							approved[ask.ID] = true
							srv.acpMgr.ResolvePermission(ask.ID, store.AskAnswer{Decision: "deny"})
						}
						continue
					}
					if !approved[ask.ID] {
						approved[ask.ID] = true
						srv.acpMgr.ResolvePermission(ask.ID, store.AskAnswer{Decision: "approve"})
					}
				}
			}
		}
	}()

	// Send exact user-like prompt to the unbound captain!
	turnStart := time.Now()
	sendRes, _ := callRPC(t, conn, "live-send-1", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  `看看 C:\Ai\agy-captain 这个项目大概是干什么的`,
	})
	if sendRes.Error != nil {
		t.Fatalf("chat.send failed: %+v", sendRes.Error)
	}

	// 1. Wait for Captain Turn 1 to finish (first assistant event on Captain).
	var firstAssistant *store.EventRecord
	waitUntil(t, 90*time.Second, "captain turn 1 assistant event", func() bool {
		for _, ev := range st.ListEvents(capJam.ID, 50) {
			if ev.Type == "assistant" {
				e := ev
				firstAssistant = &e
				return true
			}
		}
		return false
	})
	turn1Elapsed := time.Since(turnStart)

	// Inspect Captain Turn 1 tool calls & reply text!
	var capToolNames []string
	var capReplyText string
	var assistantPayload struct {
		Blocks []store.AssistantBlock `json:"blocks"`
	}
	rawP, _ := json.Marshal(firstAssistant.Payload)
	_ = json.Unmarshal(rawP, &assistantPayload)
	for _, b := range assistantPayload.Blocks {
		if b.Type == "tool_use" {
			capToolNames = append(capToolNames, b.ToolName)
		}
		if b.Type == "text" {
			capReplyText += b.Text
		}
	}

	t.Logf("Captain Turn 1 elapsed: %v", turn1Elapsed)
	t.Logf("Captain Turn 1 tools: %v", capToolNames)
	t.Logf("Captain Turn 1 reply: %s", capReplyText)

	factory.mu.Lock()
	t.Logf("Permission wire logs (%d):\n%s", len(factory.permLog), strings.Join(factory.permLog, "\n"))
	t.Logf("Tool update wire logs (first 25 of %d):\n%s", len(factory.updateLog), strings.Join(factory.updateLog[:min(25, len(factory.updateLog))], "\n"))
	factory.mu.Unlock()

	capAsksMu.Lock()
	capAskCount := len(capAsks)
	capAskCopy := append([]store.PendingAsk(nil), capAsks...)
	capAsksMu.Unlock()
	if capAskCount > 0 {
		t.Fatalf("expected ZERO permission asks on Captain, got %d: %+v", capAskCount, capAskCopy)
	}

	dispatchedCrew := false
	for _, tn := range capToolNames {
		low := strings.ToLower(tn)
		if strings.Contains(low, "dispatch_crew") {
			dispatchedCrew = true
		}
		for _, forbidden := range []string{"run_command", "read_file", "list_dir", "find_by_name", "grep_search", "write_file", "edit_file"} {
			if low == forbidden {
				t.Fatalf("Captain MUST NOT call %s in Turn 1! tools=%v", tn, capToolNames)
			}
		}
	}
	if !dispatchedCrew {
		t.Fatalf("expected Captain to call dispatch_crew in Turn 1, got tools=%v", capToolNames)
	}
	if strings.TrimSpace(capReplyText) == "" {
		t.Fatalf("expected non-empty Chinese reply from Captain in Turn 1")
	}

	crewList := st.ListCrewByCaptain(capJam.ID)
	if len(crewList) == 0 {
		t.Fatalf("expected at least 1 crew created by dispatch_crew")
	}
	t.Logf("Dispatched crew count=%d first=%s (%s) ws=%s", len(crewList), crewList[0].Code, crewList[0].Title, crewList[0].WorkspacePath)

	// 2. Wait for background crew to complete and emit thread_completion to Captain!
	var completionEv *store.EventRecord
	waitUntil(t, 180*time.Second, "background crew wrote thread_completion to captain", func() bool {
		for _, ev := range st.ListEvents(capJam.ID, 100) {
			if ev.Type == "thread_completion" {
				e := ev
				completionEv = &e
				return true
			}
		}
		return false
	})
	compRaw, _ := json.Marshal(completionEv.Payload)
	t.Logf("thread_completion event: %s", string(compRaw))
}

func TestEnsureSessionPreservesUserModeAndCrewInheritsCaptainMode(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DefaultMode = "accept-edits"
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "全自动船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// Simulate real antigravity.exe: session/new always reports initial mode="default" AND
	// pushes an unsolicited config_option_update(mode="default") right on startup!
	defaultOpts := []acp.ConfigOption{
		{ID: "mode", Name: "Mode", CurrentValue: "default", Options: []acp.ConfigSelectOption{
			{Value: "default", Name: "Default"},
			{Value: "accept-edits", Name: "Accept Edits"},
			{Value: "auto", Name: "Auto"},
			{Value: "plan", Name: "Plan"},
		}},
		{ID: "model", Name: "Model", CurrentValue: "gemini-4-neon", Options: []acp.ConfigSelectOption{
			{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
		}},
		{ID: "thought_level", Name: "Thought", CurrentValue: "high", Options: []acp.ConfigSelectOption{
			{Value: "low", Name: "Low"},
			{Value: "high", Name: "High"},
		}},
	}

	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.configOpts = defaultOpts
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"OK"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. User selects "auto" BEFORE sending the first message (no live ACP session yet).
	cfgRes, _ := callRPC(t, conn, "set-auto", "chat.setConfig", map[string]any{
		"jamId":    capJam.ID,
		"configId": "mode",
		"value":    "auto",
	})
	if cfgRes.Error != nil {
		t.Fatalf("chat.setConfig auto failed: %+v", cfgRes.Error)
	}

	// 2. Send first message -> ensureSession calls session/new (returns "default") -> MUST preserve & apply "auto"!
	sendRes, _ := callRPC(t, conn, "send-1", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "测试全自动不回退",
	})
	if sendRes.Error != nil {
		t.Fatalf("chat.send failed: %+v", sendRes.Error)
	}

	waitUntil(t, 5*time.Second, "captain turn 1 idle", func() bool {
		j, _ := st.GetJam(capJam.ID)
		return j.Status == store.JamStatusIdle && len(st.ListEvents(capJam.ID, 20)) >= 2
	})

	latestCap, _ := st.GetJam(capJam.ID)
	if latestCap.AcpMode != "auto" {
		t.Fatalf("expected captain AcpMode to remain 'auto', got %q", latestCap.AcpMode)
	}
	clients := factory.allClients()
	if len(clients) == 0 {
		t.Fatalf("expected at least 1 ACP client")
	}
	capClient := clients[0]
	capClient.mu.Lock()
	capSetModeAuto := false
	for _, call := range capClient.setConfigCalls {
		if call[1] == "mode" && call[2] == "auto" {
			capSetModeAuto = true
		}
	}
	capClient.mu.Unlock()
	if !capSetModeAuto {
		t.Fatalf("expected captain ACP client to receive SetConfigOption(mode, auto), got %+v", capClient.setConfigCalls)
	}

	// 3. Captain dispatches Crew -> Crew MUST inherit Captain's "auto" mode (NOT settings.DefaultMode or "default")!
	dispRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "自动模式船员",
		"brief": "验证继承全自动模式",
	})
	if isErr || dispRes["status"] != "dispatched" {
		t.Fatalf("dispatch_crew failed: %v (isErr=%v)", dispRes, isErr)
	}

	var crewJam store.Jam
	waitUntil(t, 5*time.Second, "crew finishes in auto mode", func() bool {
		list := st.ListCrewByCaptain(capJam.ID)
		if len(list) == 0 {
			return false
		}
		crewJam = list[0]
		return (crewJam.Status == store.JamStatusIdle || crewJam.Status == store.JamStatusDone) && len(st.ListEvents(crewJam.ID, 20)) >= 2
	})
	if crewJam.AcpMode != "auto" {
		t.Fatalf("expected dispatched crew to inherit AcpMode='auto', got %q", crewJam.AcpMode)
	}

	allClients := factory.allClients()
	if len(allClients) < 2 {
		t.Fatalf("expected crew ACP client to be created")
	}
	crewClient := allClients[1]
	crewClient.mu.Lock()
	crewSetModeAuto := false
	for _, call := range crewClient.setConfigCalls {
		if call[1] == "mode" && call[2] == "auto" {
			crewSetModeAuto = true
		}
	}
	crewClient.mu.Unlock()
	if !crewSetModeAuto {
		t.Fatalf("expected crew ACP client to receive SetConfigOption(mode, auto), got %+v", crewClient.setConfigCalls)
	}

	// 4. Changing Captain's mode to "accept-edits" propagates to active Crew too!
	cfgRes2, _ := callRPC(t, conn, "set-accept", "chat.setConfig", map[string]any{
		"jamId":    capJam.ID,
		"configId": "mode",
		"value":    "accept-edits",
	})
	if cfgRes2.Error != nil {
		t.Fatalf("chat.setConfig accept-edits failed: %+v", cfgRes2.Error)
	}
	updatedCrew, _ := st.GetJam(crewJam.ID)
	if updatedCrew.AcpMode != "accept-edits" {
		t.Fatalf("expected active crew AcpMode to sync to 'accept-edits', got %q", updatedCrew.AcpMode)
	}
}

func TestSettingsUpdateComplianceFlagsAndInvalidateOfficialSessions(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	ws := t.TempDir()

	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, cli *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				if cli.opts.OnUpdate != nil {
					txt := "ok-default"
					if cli.opts.Sandbox && cli.opts.DisableTelemetry {
						txt = "ok-hardened"
					}
					cli.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(fmt.Sprintf(`{"type":"text","text":%q}`, txt)),
					})
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{
		Store:         st,
		ClientFactory: factory,
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Create a standalone official session and run one turn with default flags (false/false).
	sessRes, _ := callRPC(t, conn, "sess-new", "session.create", map[string]any{
		"title":         "合规开关测试会话",
		"workspacePath": ws,
		"model":         "gemini-4-neon-high",
	})
	if sessRes.Error != nil {
		t.Fatalf("session.create failed: %+v", sessRes.Error)
	}
	rawSess, err := json.Marshal(sessRes.Result)
	if err != nil {
		t.Fatalf("marshal session.create result: %v", err)
	}
	var sessPayload struct {
		Jam store.Jam `json:"jam"`
	}
	if err := json.Unmarshal(rawSess, &sessPayload); err != nil {
		t.Fatalf("unmarshal session jam: %v", err)
	}
	sessJam := sessPayload.Jam

	send1, _ := callRPC(t, conn, "send-1", "chat.send", map[string]any{
		"jamId": sessJam.ID,
		"text":  "first turn",
	})
	if send1.Error != nil {
		t.Fatalf("chat.send 1 failed: %+v", send1.Error)
	}
	waitUntil(t, 5*time.Second, "session turn 1 idle", func() bool {
		j, _ := st.GetJam(sessJam.ID)
		return j.Status == store.JamStatusIdle && len(st.ListEvents(sessJam.ID, 20)) >= 2
	})

	clientsBefore := factory.allClients()
	if len(clientsBefore) != 1 {
		t.Fatalf("expected 1 official client before settings.update, got %d", len(clientsBefore))
	}
	if clientsBefore[0].opts.Sandbox || clientsBefore[0].opts.DisableTelemetry {
		t.Fatalf("expected initial Sandbox=false DisableTelemetry=false, got %+v", clientsBefore[0].opts)
	}

	// 2. Enable acpSandbox & acpDisableTelemetry via settings.update -> persists and invalidates live official session.
	updRes, _ := callRPC(t, conn, "upd-settings", "settings.update", map[string]any{
		"acpSandbox":          true,
		"acpDisableTelemetry": true,
	})
	if updRes.Error != nil {
		t.Fatalf("settings.update failed: %+v", updRes.Error)
	}
	rawUpd, err := json.Marshal(updRes.Result)
	if err != nil {
		t.Fatalf("marshal settings.update result: %v", err)
	}
	var updatedSettings store.AppSettings
	if err := json.Unmarshal(rawUpd, &updatedSettings); err != nil {
		t.Fatalf("unmarshal updated settings: %v", err)
	}
	if !updatedSettings.AcpSandbox || !updatedSettings.AcpDisableTelemetry {
		t.Fatalf("expected AcpSandbox=true & AcpDisableTelemetry=true, got %+v", updatedSettings)
	}
	persisted := st.GetSettings()
	if !persisted.AcpSandbox || !persisted.AcpDisableTelemetry {
		t.Fatalf("expected persisted settings flags true, got %+v", persisted)
	}

	clientsBefore[0].mu.Lock()
	firstClosed := clientsBefore[0].closed
	clientsBefore[0].mu.Unlock()
	if !firstClosed {
		t.Fatalf("expected existing official ACP client to be closed/invalidated after compliance flag update")
	}

	// 3. Subsequent chat.send & runtime.probe spawn fresh official clients with Sandbox=true & DisableTelemetry=true.
	send2, _ := callRPC(t, conn, "send-2", "chat.send", map[string]any{
		"jamId": sessJam.ID,
		"text":  "second turn",
	})
	if send2.Error != nil {
		t.Fatalf("chat.send 2 failed: %+v", send2.Error)
	}
	waitUntil(t, 5*time.Second, "session turn 2 idle", func() bool {
		j, _ := st.GetJam(sessJam.ID)
		return j.Status == store.JamStatusIdle && len(st.ListEvents(sessJam.ID, 20)) >= 4
	})

	probeRes, _ := callRPC(t, conn, "probe-1", "runtime.probe", map[string]any{
		"fullAcp": true,
	})
	if probeRes.Error != nil {
		t.Fatalf("runtime.probe failed: %+v", probeRes.Error)
	}

	clientsAfter := factory.allClients()
	if len(clientsAfter) < 3 {
		t.Fatalf("expected fresh official clients for turn 2 and runtime.probe, got total %d", len(clientsAfter))
	}
	if !clientsAfter[1].opts.Sandbox || !clientsAfter[1].opts.DisableTelemetry {
		t.Fatalf("expected turn 2 client to receive Sandbox=true & DisableTelemetry=true, got %+v", clientsAfter[1].opts)
	}
	if !clientsAfter[2].opts.Sandbox || !clientsAfter[2].opts.DisableTelemetry {
		t.Fatalf("expected runtime.probe client to receive Sandbox=true & DisableTelemetry=true, got %+v", clientsAfter[2].opts)
	}
}

func TestListWorkspaceFilesBFSAndUnboundRPC(t *testing.T) {
	ws := t.TempDir()
	deepDir := filepath.Join(ws, "a", "b", "c", "d", "e")
	if err := os.MkdirAll(deepDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "src"), 0o755); err != nil {
		t.Fatalf("MkdirAll src: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(ws, "node_modules", "pkg"), 0o755); err != nil {
		t.Fatalf("MkdirAll node_modules: %v", err)
	}
	_ = os.WriteFile(filepath.Join(deepDir, "deep.txt"), []byte("deep"), 0o644)
	_ = os.WriteFile(filepath.Join(ws, "README.md"), []byte("root"), 0o644)
	_ = os.WriteFile(filepath.Join(ws, "src", "main.go"), []byte("package main"), 0o644)
	_ = os.WriteFile(filepath.Join(ws, "node_modules", "pkg", "ignored.js"), []byte("x"), 0o644)

	root, files, truncated, rpcErr := listWorkspaceFiles(ws, "", 50)
	if rpcErr != nil {
		t.Fatalf("listWorkspaceFiles: %+v", rpcErr)
	}
	if truncated {
		t.Fatalf("expected truncated=false on small workspace")
	}
	if root == "" || len(files) < 2 {
		t.Fatalf("expected shallow files, got root=%q files=%+v", root, files)
	}
	if files[0].Path != "README.md" {
		t.Fatalf("expected root file README.md before nested entries, got first=%+v", files[0])
	}
	for _, f := range files {
		if strings.Contains(f.Path, "node_modules") {
			t.Fatalf("expected node_modules excluded, got %+v", f)
		}
	}

	// Verify depth >= 9 file is still discoverable via non-empty query.
	nineDir := filepath.Join(ws, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9")
	if err := os.MkdirAll(nineDir, 0o755); err != nil {
		t.Fatalf("MkdirAll nineDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nineDir, "ninth-target.go"), []byte("package deep"), 0o644); err != nil {
		t.Fatalf("WriteFile ninth-target.go: %v", err)
	}
	_, qFiles, _, qErr := listWorkspaceFiles(ws, "ninth-target.go", 20)
	if qErr != nil {
		t.Fatalf("listWorkspaceFiles deep query: %+v", qErr)
	}
	if len(qFiles) == 0 || !strings.Contains(qFiles[0].Path, "ninth-target.go") {
		t.Fatalf("expected 9th-depth file in query results, got %+v", qFiles)
	}

	_, limited, limTruncated, limErr := listWorkspaceFiles(ws, "", 1)
	if limErr != nil || len(limited) != 1 || !limTruncated {
		t.Fatalf("expected truncated=true when limit=1 cuts results, got len=%d truncated=%v err=%+v", len(limited), limTruncated, limErr)
	}

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	unboundCap, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "未绑定船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	srv, err := New(Options{Store: st})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	raw, _ := json.Marshal(map[string]any{"jamId": unboundCap.ID})
	res, listErr := srv.rpcWorkspaceListFiles(context.Background(), raw)
	if listErr != nil {
		t.Fatalf("rpcWorkspaceListFiles unbound returned error: %+v", listErr)
	}
	resMap := res.(map[string]any)
	if resMap["root"] != "" {
		t.Fatalf("expected empty root for unbound captain, got %+v", resMap)
	}
	entries := resMap["files"].([]WorkspaceFileEntry)
	if len(entries) != 0 {
		t.Fatalf("expected 0 files for unbound captain, got %+v", entries)
	}
}

func TestWorktreeDiscardOnlyIfCleanPreservesSessionWhenDirty(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	repoDir := filepath.Join(t.TempDir(), "repo")
	initTestGitRepo(t, repoDir, map[string]string{"README.md": "hello\n"})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "工作树保护船长",
		DefaultWorkspacePath: repoDir,
	})
	wtRoot := filepath.Join(t.TempDir(), "worktrees")
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "脏目录船员",
		WorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}
	wt, err := worktree.Create(repoDir, crewJam.ID, wtRoot)
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}
	if err := st.SaveWorktree(*wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	crewJam, _ = st.UpdateJam(crewJam.ID, func(j *store.Jam) {
		j.WorktreeID = wt.ID
		j.WorkspacePath = wt.WtPath
	})

	turnEntered := make(chan struct{})
	releaseTurn := make(chan struct{})
	var canceled atomic.Bool
	factory := &mockClientFactory{
		setup: func(_ int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, _ *mockACPClient, _ string, _ []acp.ContentBlock) (*acp.PromptResult, error) {
				select {
				case <-turnEntered:
				default:
					close(turnEntered)
				}
				select {
				case <-releaseTurn:
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case <-ctx.Done():
					canceled.Store(true)
					return nil, ctx.Err()
				}
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		close(releaseTurn)
		_ = srv.Shutdown()
	}()

	if err := srv.acpMgr.EnqueuePrompt(crewJam.ID, PromptRequest{Text: "working on wt", Delivery: "queue"}); err != nil {
		t.Fatalf("EnqueuePrompt: %v", err)
	}
	<-turnEntered

	dirtyFile := filepath.Join(wt.WtPath, "uncommitted.txt")
	if err := os.WriteFile(dirtyFile, []byte("keep me"), 0o644); err != nil {
		t.Fatalf("WriteFile dirtyFile: %v", err)
	}

	params, _ := json.Marshal(map[string]any{
		"worktreeId":  wt.ID,
		"archiveCrew": true,
		"onlyIfClean": true,
	})
	_, rpcErr := srv.rpcWorktreeDiscard(params)
	if rpcErr == nil || rpcErr.Code != "WORKTREE_DIRTY" {
		t.Fatalf("expected WORKTREE_DIRTY error on dirty worktree, got %+v", rpcErr)
	}
	if canceled.Load() {
		t.Fatalf("expected active crew session NOT to be stopped or canceled when onlyIfClean check fails")
	}
	if _, err := os.Stat(dirtyFile); err != nil {
		t.Fatalf("expected dirtyFile preserved after WORKTREE_DIRTY, err=%v", err)
	}
}

func TestGitProbeCacheInvalidateKeyIsolation(t *testing.T) {
	c := newGitProbeCache()
	repoA := filepath.Join(t.TempDir(), "repo-a")
	repoASub := filepath.Join(repoA, "nested", "pkg")
	repoB := filepath.Join(t.TempDir(), "repo-b")
	future := time.Now().Add(time.Minute)

	keyA := normalizeGitCacheKey(repoA)
	keyASub := normalizeGitCacheKey(repoASub)
	keyB := normalizeGitCacheKey(repoB)

	c.mu.Lock()
	c.repoEntries[keyA] = cachedRepoInfoEntry{info: &worktree.RepoInfo{IsGit: true, RepoRoot: repoA}, expiresAt: future}
	c.repoEntries[keyASub] = cachedRepoInfoEntry{info: &worktree.RepoInfo{IsGit: true, RepoRoot: repoA}, expiresAt: future}
	c.repoEntries[keyB] = cachedRepoInfoEntry{info: &worktree.RepoInfo{IsGit: true, RepoRoot: repoB}, expiresAt: future}
	c.dirtyEntries[keyA] = cachedDirtyEntry{dirty: &worktree.DirtyStatus{Total: 1}, expiresAt: future}
	c.dirtyEntries[keyASub] = cachedDirtyEntry{dirty: &worktree.DirtyStatus{Total: 1}, expiresAt: future}
	c.dirtyEntries[keyB] = cachedDirtyEntry{dirty: &worktree.DirtyStatus{Total: 0}, expiresAt: future}
	c.mu.Unlock()

	c.invalidateKey(repoA)

	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.repoEntries[keyA]; ok {
		t.Fatalf("expected repoA repoEntry cleared")
	}
	if _, ok := c.repoEntries[keyASub]; ok {
		t.Fatalf("expected repoA subdir repoEntry cleared via RepoRoot match")
	}
	if _, ok := c.dirtyEntries[keyA]; ok || c.dirtyEntries[keyASub].dirty != nil {
		t.Fatalf("expected repoA & subdir dirtyEntries cleared")
	}
	if _, ok := c.repoEntries[keyB]; !ok {
		t.Fatalf("expected repoB repoEntry preserved")
	}
	if _, ok := c.dirtyEntries[keyB]; !ok {
		t.Fatalf("expected repoB dirtyEntry preserved")
	}
}

func TestCollectAllowedPreviewRootsCacheAndStateInvalidation(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	defer func() { _ = st.Close() }()

	dirA := filepath.Join(t.TempDir(), "ws-a")
	dirB := filepath.Join(t.TempDir(), "ws-b")
	if err := os.MkdirAll(dirA, 0o755); err != nil {
		t.Fatalf("MkdirAll dirA: %v", err)
	}
	if err := os.MkdirAll(dirB, 0o755); err != nil {
		t.Fatalf("MkdirAll dirB: %v", err)
	}

	if _, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "预览船长A",
		DefaultWorkspacePath: dirA,
	}); err != nil {
		t.Fatalf("CreateCaptain A: %v", err)
	}

	roots1, _ := collectAllowedPreviewRoots(st)
	if !slices.Contains(roots1, filepath.Clean(dirA)) {
		t.Fatalf("expected dirA %q in roots %v", dirA, roots1)
	}

	// Mutating store state must invalidate cache even within the 5s TTL.
	if _, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "预览船长B",
		DefaultWorkspacePath: dirB,
	}); err != nil {
		t.Fatalf("CreateCaptain B: %v", err)
	}

	roots2, _ := collectAllowedPreviewRoots(st)
	if !slices.Contains(roots2, filepath.Clean(dirA)) || !slices.Contains(roots2, filepath.Clean(dirB)) {
		t.Fatalf("expected both dirA and dirB in refreshed roots, got %v", roots2)
	}
}

func TestBroadcastStatePatchScopedPayloadAndRemoteRedaction(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	defer func() { _ = st.Close() }()

	cap1, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "广播船长1"})
	if err != nil {
		t.Fatalf("CreateCaptain cap1: %v", err)
	}
	cap2, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "广播船长2"})
	if err != nil {
		t.Fatalf("CreateCaptain cap2: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	newClient := func(id, scope string, kind SessionKind) *wsClient {
		return &wsClient{
			srv:           srv,
			connectionID:  id,
			session:       SessionContext{Kind: kind},
			sendCh:        make(chan []byte, 8),
			doneCh:        make(chan struct{}),
			authenticated: true,
			subscribed:    true,
			captainScope:  scope,
		}
	}

	cLocalScoped := newClient("local_cap1", cap1.ID, SessionLocal)
	cRemoteScoped1 := newClient("remote_cap1_a", cap1.ID, SessionRemote)
	cRemoteScoped2 := newClient("remote_cap1_b", cap1.ID, SessionRemote)
	cLocalUnscoped := newClient("local_all", "", SessionLocal)
	cRemoteUnscoped := newClient("remote_all", "", SessionRemote)

	srv.mu.Lock()
	for _, c := range []*wsClient{cLocalScoped, cRemoteScoped1, cRemoteScoped2, cLocalUnscoped, cRemoteUnscoped} {
		srv.clients[c] = struct{}{}
	}
	srv.mu.Unlock()

	srv.BroadcastStatePatch(store.StatePatch{
		Jams: []store.Jam{cap1},
		Settings: &store.AppSettings{
			CustomModels: []store.CustomModelConfig{{ID: "m1", APIKey: "secret-key-xyz"}},
		},
	})

	readMsg := func(c *wsClient) string {
		t.Helper()
		select {
		case msg := <-c.sendCh:
			return string(msg)
		default:
			t.Fatalf("expected message for client %s", c.connectionID)
			return ""
		}
	}

	if msg := readMsg(cLocalScoped); !strings.Contains(msg, "secret-key-xyz") {
		t.Fatalf("local scoped client should preserve settings key: %s", msg)
	}
	if msg := readMsg(cLocalUnscoped); !strings.Contains(msg, "secret-key-xyz") {
		t.Fatalf("local unscoped client should preserve settings key: %s", msg)
	}
	for _, rc := range []*wsClient{cRemoteScoped1, cRemoteScoped2, cRemoteUnscoped} {
		if msg := readMsg(rc); strings.Contains(msg, "secret-key-xyz") {
			t.Fatalf("remote client %s leaked secret key: %s", rc.connectionID, msg)
		}
	}

	// Broadcast targeting cap2 only must NOT be sent to cap1-scoped clients.
	srv.BroadcastStatePatch(store.StatePatch{Jams: []store.Jam{cap2}})
	for _, scoped := range []*wsClient{cLocalScoped, cRemoteScoped1, cRemoteScoped2} {
		select {
		case unexpected := <-scoped.sendCh:
			t.Fatalf("cap1 client %s received unrelated cap2 patch: %s", scoped.connectionID, string(unexpected))
		default:
		}
	}
	_ = readMsg(cLocalUnscoped)
	_ = readMsg(cRemoteUnscoped)
}

func TestStartUnblocksWithoutCustomFactoryAndHealthzResponds(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	// Put an explicit non-existent path to prevent long PATH lookups while still exercising !hasCustomFactory.
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AntigravityBinPath = filepath.Join(t.TempDir(), "missing-antigravity-bin.exe")
	})
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "启动探针船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	for i := 0; i < 3; i++ {
		if _, err := st.AppendEvent(capJam.ID, "message", map[string]any{"role": "assistant", "text": fmt.Sprintf("msg-%d", i)}); err != nil {
			t.Fatalf("AppendEvent: %v", err)
		}
	}

	srv, err := New(Options{Store: st})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	startAt := time.Now()
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if elapsed := time.Since(startAt); elapsed > 2*time.Second {
		_ = srv.Shutdown()
		t.Fatalf("Start blocked too long (%v); expected immediate HTTP readiness", elapsed)
	}
	resp, err := http.Get(fmt.Sprintf("http://%s:%d/healthz", srv.Host(), srv.Port()))
	if err != nil {
		_ = srv.Shutdown()
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		_ = srv.Shutdown()
		t.Fatalf("/healthz status=%d, want 200", resp.StatusCode)
	}

	// Verify startup background probing never blocks remote.status or initial chat.events RPCs.
	conn := subscribeWS(t, srv)

	remoteRes, _ := callRPC(t, conn, "startup_remote_status", "remote.status", nil)
	if remoteRes.Error != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "bye")
		_ = srv.Shutdown()
		t.Fatalf("remote.status during startup probe failed: %+v", remoteRes.Error)
	}
	eventsRes, _ := callRPC(t, conn, "startup_chat_events", "chat.events", map[string]any{
		"jamId": capJam.ID,
		"limit": 50,
	})
	_ = conn.Close(websocket.StatusNormalClosure, "bye")
	if eventsRes.Error != nil {
		_ = srv.Shutdown()
		t.Fatalf("chat.events during startup probe failed: %+v", eventsRes.Error)
	}
	rawEvents, _ := json.Marshal(eventsRes.Result)
	var evOut struct {
		Events []store.EventRecord `json:"events"`
	}
	if err := json.Unmarshal(rawEvents, &evOut); err != nil || len(evOut.Events) != 3 {
		_ = srv.Shutdown()
		t.Fatalf("expected 3 initial events, got %d (err=%v, raw=%s)", len(evOut.Events), err, string(rawEvents))
	}

	if srv.startupYieldDelay != startupProbeYieldDelay {
		_ = srv.Shutdown()
		t.Fatalf("default startupYieldDelay=%v, want %v", srv.startupYieldDelay, startupProbeYieldDelay)
	}
	shutAt := time.Now()
	if err := srv.Shutdown(); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if shutElapsed := time.Since(shutAt); shutElapsed > 250*time.Millisecond {
		t.Fatalf("Shutdown waited too long (%v); expected immediate bgProbeCancel of startup yield window", shutElapsed)
	}
}

func TestDeferredStartupProbeFiresAfterYieldWindow(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AntigravityBinPath = filepath.Join(t.TempDir(), "missing-antigravity-bin.exe")
	})

	srv, err := New(Options{Store: st})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	srv.startupYieldDelay = 25 * time.Millisecond
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rt := st.GetRuntimeStatus()
		if rt.Error != "" || rt.AcpReady || rt.Transport != "" {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("expected deferred ProbeRuntime to populate runtime status after yield delay, still empty: %+v", st.GetRuntimeStatus())
}
