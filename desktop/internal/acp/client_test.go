package acp

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestExtractAntigravityTier(t *testing.T) {
	cases := []struct {
		name string
		meta map[string]any
		want string
	}{
		{"nil meta", nil, ""},
		{"empty meta", map[string]any{}, ""},
		{"flat string", map[string]any{"antigravity.tier": "  Pro  "}, "Pro"},
		{"nested string", map[string]any{"antigravity": map[string]any{"tier": "Ultra"}}, "Ultra"},
		{
			"nested object prefers name",
			map[string]any{
				"antigravity": map[string]any{
					"tier": map[string]any{
						"name":       "Google AI Ultra",
						"id":         "g1-ultra-tier",
						"upgradeUri": "",
					},
				},
			},
			"Google AI Ultra",
		},
		{
			"nested object falls back to id when name empty",
			map[string]any{
				"antigravity": map[string]any{
					"tier": map[string]any{
						"name": "   ",
						"id":   "g1-pro-tier",
					},
				},
			},
			"g1-pro-tier",
		},
		{
			"flat object",
			map[string]any{
				"antigravity.tier": map[string]any{
					"name": "Google AI Pro",
					"id":   "g1-pro-tier",
				},
			},
			"Google AI Pro",
		},
		{
			"nested raw json object",
			map[string]any{
				"antigravity": map[string]any{
					"tier": json.RawMessage(`{"id":"g1-ultra-tier","name":"Google AI Ultra","upgradeUri":""}`),
				},
			},
			"Google AI Ultra",
		},
	}

	for _, tc := range cases {
		if got := ExtractAntigravityTier(tc.meta); got != tc.want {
			t.Errorf("%s: ExtractAntigravityTier = %q, want %q", tc.name, got, tc.want)
		}
	}
}

func TestIsAuthRequiredError(t *testing.T) {
	authRPC := &RPCError{Code: -32000, Message: "Authentication required"}
	if !IsAuthRequiredError(authRPC) {
		t.Fatalf("expected true for -32000 Authentication required")
	}
	if !IsAuthRequiredError(fmt.Errorf("wrapped: %w", authRPC)) {
		t.Fatalf("expected true for wrapped auth RPCError")
	}
	if !IsAuthRequiredError(errors.New("acp rpc error -32000: Authentication required")) {
		t.Fatalf("expected true for plain string authentication required error")
	}
	// Connection closed uses -32000 internally and must NOT be misclassified as auth required.
	if IsAuthRequiredError(&RPCError{Code: -32000, Message: "acp stdout stream closed"}) {
		t.Fatalf("expected false for stream closed -32000 error")
	}
	if IsAuthRequiredError(&RPCError{Code: -32601, Message: "Method not found"}) {
		t.Fatalf("expected false for -32601")
	}
	if IsAuthRequiredError(nil) {
		t.Fatalf("expected false for nil error")
	}
}

func TestMCPServerConfigWireFormat(t *testing.T) {
	httpCfg := MCPServerConfig{
		Type: "http",
		Name: "captain-bridge",
		URL:  "http://127.0.0.1:41234/mcp",
	}
	rawHTTP, err := json.Marshal(httpCfg)
	if err != nil {
		t.Fatalf("marshal http config: %v", err)
	}
	var mHTTP map[string]any
	if err := json.Unmarshal(rawHTTP, &mHTTP); err != nil {
		t.Fatalf("unmarshal http config: %v", err)
	}
	if mHTTP["type"] != "http" || mHTTP["name"] != "captain-bridge" || mHTTP["url"] != "http://127.0.0.1:41234/mcp" {
		t.Fatalf("unexpected http wire json: %s", string(rawHTTP))
	}
	if hdrs, ok := mHTTP["headers"].([]any); !ok || len(hdrs) != 0 {
		t.Fatalf("expected empty headers array [], got %s", string(rawHTTP))
	}
	if _, hasCmd := mHTTP["command"]; hasCmd {
		t.Fatalf("http wire json should omit command: %s", string(rawHTTP))
	}

	stdioCfg := MCPServerConfig{
		Name:    "local-tool",
		Command: "node",
		Args:    []string{"server.js"},
		Env:     []NameValue{{Name: "TOKEN", Value: "abc"}},
	}
	rawStdio, err := json.Marshal(stdioCfg)
	if err != nil {
		t.Fatalf("marshal stdio config: %v", err)
	}
	var mStdio map[string]any
	if err := json.Unmarshal(rawStdio, &mStdio); err != nil {
		t.Fatalf("unmarshal stdio config: %v", err)
	}
	if mStdio["name"] != "local-tool" || mStdio["command"] != "node" {
		t.Fatalf("unexpected stdio wire json: %s", string(rawStdio))
	}
	if _, hasURL := mStdio["url"]; hasURL {
		t.Fatalf("stdio wire json should omit url: %s", string(rawStdio))
	}
	envSlice, ok := mStdio["env"].([]any)
	if !ok || len(envSlice) != 1 {
		t.Fatalf("expected 1 env entry, got %s", string(rawStdio))
	}
}

func TestSessionOptionsLifecycleAndPromptBlocksMock(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	var mu sync.Mutex
	var gotUpdates []SessionUpdate
	var gotPerm PermissionRequest

	var client *Client
	client = NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			mu.Lock()
			gotUpdates = append(gotUpdates, update)
			mu.Unlock()
		},
		OnPermissionRequest: func(rawID json.RawMessage, req PermissionRequest) {
			mu.Lock()
			gotPerm = req
			mu.Unlock()
			_ = client.RespondPermission(rawID, "allow_once", false)
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	type capturedCall struct {
		Method string
		Params map[string]any
	}
	var callsMu sync.Mutex
	var calls []capturedCall

	serverErrCh := make(chan error, 1)
	go func() {
		defer close(serverErrCh)
		br := bufio.NewReader(serverReader)
		reply := func(id json.RawMessage, result string, rpcErr *RPCError) error {
			msg := RPCMessage{JSONRPC: "2.0", ID: id}
			if rpcErr != nil {
				msg.Error = rpcErr
			} else {
				msg.Result = json.RawMessage(result)
			}
			b, err := json.Marshal(msg)
			if err != nil {
				return err
			}
			_, err = serverWriter.Write(append(b, '\n'))
			return err
		}

		for {
			line, err := br.ReadBytes('\n')
			if err != nil {
				if errors.Is(err, io.EOF) {
					return
				}
				serverErrCh <- err
				return
			}
			trimmed := bytes.TrimSpace(line)
			if len(trimmed) == 0 {
				continue
			}
			var msg RPCMessage
			if err := json.Unmarshal(trimmed, &msg); err != nil {
				serverErrCh <- err
				return
			}
			// Ignore client responses to server-initiated permission request.
			if msg.Method == "" {
				continue
			}
			var paramsMap map[string]any
			_ = json.Unmarshal(msg.Params, &paramsMap)
			callsMu.Lock()
			calls = append(calls, capturedCall{Method: msg.Method, Params: paramsMap})
			callsMu.Unlock()

			switch msg.Method {
			case "session/new":
				_ = reply(msg.ID, `{"sessionId":"sess-new-1","_meta":{"antigravity":{"tier":{"name":"Google AI Ultra","id":"g1-ultra-tier","upgradeUri":""}}}}`, nil)
			case "session/resume":
				// Force fallback to session/load with -32601
				_ = reply(msg.ID, "", &RPCError{Code: -32601, Message: "Method not found"})
			case "session/load":
				_ = reply(msg.ID, `{"sessionId":"sess-loaded-1"}`, nil)
			case "session/prompt":
				// Emit tool_call with Locations + diff & text Content, then permission request with diff & Locations
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-new-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-diff-1","name":"edit_file","title":"Edit main.go","kind":"edit","status":"in_progress","locations":[{"path":"C:\\repo\\main.go","line":42}],"content":[{"type":"diff","path":"C:\\repo\\main.go","oldText":"oldVal","newText":"newVal"},{"type":"text","text":"applied diff"},{"type":"content","content":{"type":"text","text":" extra"}}]}}}`+"\n")
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","id":99,"method":"session/request_permission","params":{"sessionId":"sess-new-1","toolCall":{"toolCallId":"tc-diff-1","name":"edit_file","title":"Edit main.go","kind":"edit","locations":[{"path":"C:\\repo\\main.go","line":42}],"content":[{"type":"diff","path":"C:\\repo\\main.go","oldText":"oldVal","newText":"newVal"},{"type":"text","text":"confirm write"}]},"options":[{"optionId":"allow_once","name":"Allow","kind":"allow_once"}]}}`+"\n")
				// Read permission response before completing prompt
				_, _ = br.ReadBytes('\n')
				_ = reply(msg.ID, `{"stopReason":"end_turn"}`, nil)
			case "session/close":
				_ = reply(msg.ID, `{}`, nil)
			case "auth/logout":
				_ = reply(msg.ID, `{}`, nil)
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	opts := SessionOptions{
		Cwd:                   `C:\repo`,
		AdditionalDirectories: []string{`C:\shared-lib`, " "},
		MCPServers: []MCPServerConfig{
			{
				Type:    "http",
				Name:    "bridge",
				URL:     "http://127.0.0.1:19999/mcp",
				Headers: []NameValue{{Name: "Authorization", Value: "Bearer tok"}},
			},
			{
				Name:    "stdio-helper",
				Command: "helper.exe",
				Args:    []string{"--stdio"},
			},
		},
		SystemPromptAppend: "Stay concise.",
	}

	newRes, err := client.NewSessionWithOptions(ctx, opts)
	if err != nil {
		t.Fatalf("NewSessionWithOptions: %v", err)
	}
	if newRes.SessionID != "sess-new-1" {
		t.Fatalf("unexpected SessionID: %q", newRes.SessionID)
	}
	if tier := ExtractAntigravityTier(newRes.Meta); tier != "Google AI Ultra" {
		t.Fatalf("ExtractAntigravityTier = %q, want Google AI Ultra", tier)
	}

	// Resume falls back to session/load on -32601
	resumed, err := client.ResumeSessionWithOptions(ctx, "sess-old", opts)
	if err != nil {
		t.Fatalf("ResumeSessionWithOptions: %v", err)
	}
	if resumed.SessionID != "sess-loaded-1" {
		t.Fatalf("unexpected resumed SessionID: %q", resumed.SessionID)
	}

	// Explicit LoadSessionWithOptions
	loaded, err := client.LoadSessionWithOptions(ctx, "sess-explicit", opts)
	if err != nil {
		t.Fatalf("LoadSessionWithOptions: %v", err)
	}
	if loaded.SessionID != "sess-loaded-1" {
		t.Fatalf("unexpected loaded SessionID: %q", loaded.SessionID)
	}

	// Multi-block PromptBlocks (text + image + resource + resource_link)
	blocks := []ContentBlock{
		{Type: "text", Text: "Inspect this"},
		{Type: "image", MimeType: "image/png", Data: "iVBORw0KGgo="},
		{Type: "resource", Resource: &EmbeddedResource{URI: "file:///C:/repo/a.txt", MimeType: "text/plain", Text: "inline content"}},
		{Type: "resource_link", URI: "file:///C:/repo/b.go", Name: "b.go", MimeType: "text/x-go"},
	}
	pRes, err := client.PromptBlocks(ctx, "sess-new-1", blocks)
	if err != nil {
		t.Fatalf("PromptBlocks: %v", err)
	}
	if pRes.StopReason != "end_turn" {
		t.Fatalf("unexpected StopReason: %q", pRes.StopReason)
	}

	if err := client.CloseSession(ctx, "sess-new-1"); err != nil {
		t.Fatalf("CloseSession: %v", err)
	}
	if err := client.Logout(ctx); err != nil {
		t.Fatalf("Logout: %v", err)
	}

	// Wait briefly for queued update dispatch
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(gotUpdates)
		mu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	mu.Lock()
	if len(gotUpdates) != 1 {
		mu.Unlock()
		t.Fatalf("expected 1 update, got %d", len(gotUpdates))
	}
	upd := gotUpdates[0]
	perm := gotPerm
	mu.Unlock()

	if len(upd.Locations) != 1 || upd.Locations[0].Path != `C:\repo\main.go` || upd.Locations[0].Line != 42 {
		t.Fatalf("unexpected SessionUpdate.Locations: %+v", upd.Locations)
	}
	diffs := upd.ExtractDiffs()
	if len(diffs) != 1 || diffs[0].OldText != "oldVal" || diffs[0].NewText != "newVal" || diffs[0].Path != `C:\repo\main.go` {
		t.Fatalf("unexpected SessionUpdate diffs: %+v", diffs)
	}
	if txt := upd.ExtractText(); txt != "applied diff extra" {
		t.Fatalf("unexpected SessionUpdate ExtractText: %q", txt)
	}
	if len(perm.ToolCall.Locations) != 1 || perm.ToolCall.Locations[0].Line != 42 {
		t.Fatalf("unexpected PermissionToolCall.Locations: %+v", perm.ToolCall.Locations)
	}
	permDiffs := perm.ToolCall.ExtractDiffs()
	if len(permDiffs) != 1 || permDiffs[0].OldText != "oldVal" || permDiffs[0].NewText != "newVal" {
		t.Fatalf("unexpected PermissionToolCall diffs: %+v", permDiffs)
	}
	if perm.ToolCall.ExtractText() != "confirm write" {
		t.Fatalf("unexpected PermissionToolCall text: %q", perm.ToolCall.ExtractText())
	}

	// Verify wire parameters recorded by mock server
	callsMu.Lock()
	defer callsMu.Unlock()
	if len(calls) != 7 {
		t.Fatalf("expected 7 RPC calls (new, resume, load, load, prompt, close, logout), got %d", len(calls))
	}
	newParams := calls[0].Params
	addDirs, _ := newParams["additionalDirectories"].([]any)
	if len(addDirs) != 1 || addDirs[0] != `C:\shared-lib` {
		t.Fatalf("unexpected additionalDirectories: %#v", newParams["additionalDirectories"])
	}
	meta, _ := newParams["_meta"].(map[string]any)
	agMeta, _ := meta["antigravity"].(map[string]any)
	spMeta, _ := agMeta["systemPrompt"].(map[string]any)
	if spMeta["append"] != "Stay concise." {
		t.Fatalf("unexpected _meta.antigravity.systemPrompt: %#v", meta)
	}
	mcpList, _ := newParams["mcpServers"].([]any)
	if len(mcpList) != 2 {
		t.Fatalf("expected 2 mcpServers, got %#v", newParams["mcpServers"])
	}
	promptList, _ := calls[4].Params["prompt"].([]any)
	if len(promptList) != 4 {
		t.Fatalf("expected 4 prompt blocks, got %#v", calls[4].Params["prompt"])
	}
	if calls[5].Method != "session/close" || calls[6].Method != "auth/logout" {
		t.Fatalf("expected session/close then auth/logout, got %s, %s", calls[5].Method, calls[6].Method)
	}
}

func TestSplitJoinModelAndThought(t *testing.T) {
	cases := []struct {
		modelID     string
		wantFamily  string
		wantThought string
		wantJoined  string
	}{
		// Orchestrator (fixed, no thought_level split)
		{"gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-neon", "", "gemini-pro-orchestrator-neon"},
		{"gemini-pro-orchestrator-argon", "gemini-pro-orchestrator-argon", "", "gemini-pro-orchestrator-argon"},
		{"gemini-pro-orchestrator", "gemini-pro-orchestrator", "", "gemini-pro-orchestrator"},

		// Gemini 4
		{"gemini-4-neon-xhigh", "gemini-4-neon", "xhigh", "gemini-4-neon-xhigh"},
		{"gemini-4-neon-high", "gemini-4-neon", "high", "gemini-4-neon-high"},
		{"gemini-4-neon-medium", "gemini-4-neon", "medium", "gemini-4-neon-medium"},
		{"gemini-4-neon-low", "gemini-4-neon", "low", "gemini-4-neon-low"},
		{"gemini-4-hydrogen-xhigh", "gemini-4-hydrogen", "xhigh", "gemini-4-hydrogen-xhigh"},
		{"gemini-4-hydrogen-high", "gemini-4-hydrogen", "high", "gemini-4-hydrogen-high"},
		{"gemini-4-hydrogen-medium", "gemini-4-hydrogen", "medium", "gemini-4-hydrogen-medium"},
		{"gemini-4-hydrogen-low", "gemini-4-hydrogen", "low", "gemini-4-hydrogen-low"},
		{"gemini-4-argon-high", "gemini-4-argon", "high", "gemini-4-argon-high"},
		{"gemini-4-argon-medium", "gemini-4-argon", "medium", "gemini-4-argon-medium"},
		{"gemini-4-argon-low", "gemini-4-argon", "low", "gemini-4-argon-low"},
		{"gemini-4-carbon-high", "gemini-4-carbon", "high", "gemini-4-carbon-high"},
		{"gemini-4-carbon-medium", "gemini-4-carbon", "medium", "gemini-4-carbon-medium"},
		{"gemini-4-carbon-low", "gemini-4-carbon", "low", "gemini-4-carbon-low"},

		// Gemini 3.8
		{"gemini-3.8-flash-high", "gemini-3.8-flash", "high", "gemini-3.8-flash-high"},
		{"gemini-3.8-flash-medium", "gemini-3.8-flash", "medium", "gemini-3.8-flash-medium"},
		{"gemini-3.8-flash-low", "gemini-3.8-flash", "low", "gemini-3.8-flash-low"},

		// Partner
		{"claude-opus-5-5-high", "claude-opus-5-5", "high", "claude-opus-5-5-high"},
		{"claude-opus-5-5-medium", "claude-opus-5-5", "medium", "claude-opus-5-5-medium"},
		{"claude-opus-5-5-low", "claude-opus-5-5", "low", "claude-opus-5-5-low"},
		{"claude-sonnet-5-5-high", "claude-sonnet-5-5", "high", "claude-sonnet-5-5-high"},
		{"claude-sonnet-5-5-medium", "claude-sonnet-5-5", "medium", "claude-sonnet-5-5-medium"},
		{"claude-sonnet-5-5-low", "claude-sonnet-5-5", "low", "claude-sonnet-5-5-low"},

		// GPT-OSS 120B Medium must stay intact without splitting "-medium"
		{"gpt-oss-120b-medium", "gpt-oss-120b-medium", "", "gpt-oss-120b-medium"},
	}

	for _, tc := range cases {
		family, thought := SplitModelAndThought(tc.modelID)
		if family != tc.wantFamily || thought != tc.wantThought {
			t.Errorf("SplitModelAndThought(%q) = (%q, %q), want (%q, %q)",
				tc.modelID, family, thought, tc.wantFamily, tc.wantThought)
		}
		joined := JoinModelAndThought(family, thought)
		if joined != tc.wantJoined {
			t.Errorf("JoinModelAndThought(%q, %q) = %q, want %q",
				family, thought, joined, tc.wantJoined)
		}
	}

	// Ensure fixed models never get an appended suffix even if a thought level is passed.
	if got := JoinModelAndThought("gpt-oss-120b-medium", "medium"); got != "gpt-oss-120b-medium" {
		t.Fatalf("JoinModelAndThought(gpt-oss-120b-medium, medium) = %q, want gpt-oss-120b-medium", got)
	}
	if got := JoinModelAndThought("gemini-pro-orchestrator-neon", "high"); got != "gemini-pro-orchestrator-neon" {
		t.Fatalf("JoinModelAndThought(gemini-pro-orchestrator-neon, high) = %q, want gemini-pro-orchestrator-neon", got)
	}
}

func TestRPCMessageRawID(t *testing.T) {
	strLine := `{"jsonrpc":"2.0","id":"1","method":"session/request_permission","params":{}}`
	var msgStr RPCMessage
	if err := json.Unmarshal([]byte(strLine), &msgStr); err != nil {
		t.Fatalf("unmarshal string id message: %v", err)
	}
	if string(bytes.TrimSpace(msgStr.ID)) != `"1"` {
		t.Fatalf("expected raw string ID \"1\", got %s", string(msgStr.ID))
	}
	outStr, err := json.Marshal(msgStr)
	if err != nil {
		t.Fatalf("marshal string id message: %v", err)
	}
	if !strings.Contains(string(outStr), `"id":"1"`) {
		t.Fatalf("expected marshaled JSON to keep quotes around string id, got %s", string(outStr))
	}

	intLine := `{"jsonrpc":"2.0","id":4,"method":"session/request_permission","params":{}}`
	var msgInt RPCMessage
	if err := json.Unmarshal([]byte(intLine), &msgInt); err != nil {
		t.Fatalf("unmarshal int id message: %v", err)
	}
	if string(bytes.TrimSpace(msgInt.ID)) != `4` {
		t.Fatalf("expected raw integer ID 4, got %s", string(msgInt.ID))
	}
	outInt, err := json.Marshal(msgInt)
	if err != nil {
		t.Fatalf("marshal int id message: %v", err)
	}
	if !strings.Contains(string(outInt), `"id":4`) {
		t.Fatalf("expected marshaled JSON to keep integer id 4, got %s", string(outInt))
	}

	kStr, okStr := normalizeRawID(msgStr.ID)
	kInt, okInt := normalizeRawID(msgInt.ID)
	if !okStr || !okInt || kStr == kInt {
		t.Fatalf("expected distinct normalized keys for \"1\" (%q) and 4 (%q)", kStr, kInt)
	}
}

func TestFindAntigravityBinaryRejectsGUI(t *testing.T) {
	tmpDir := t.TempDir()
	fakeExe := filepath.Join(tmpDir, "antigravity.exe")
	if err := os.WriteFile(fakeExe, []byte("MZ-fake-electron"), 0o755); err != nil {
		t.Fatalf("write fake antigravity.exe: %v", err)
	}
	resourcesPak := filepath.Join(tmpDir, "resources.pak")
	if err := os.WriteFile(resourcesPak, []byte("electron-pak"), 0o644); err != nil {
		t.Fatalf("write resources.pak: %v", err)
	}

	if !isElectronDesktopGUI(fakeExe) {
		t.Fatalf("expected isElectronDesktopGUI(%q) to return true", fakeExe)
	}

	binPath, version, err := FindAntigravityBinary(fakeExe)
	if err == nil {
		t.Fatalf("expected FindAntigravityBinary(%q) to reject Electron GUI binary, got bin=%q ver=%q", fakeExe, binPath, version)
	}
	if !strings.Contains(err.Error(), "Electron") && !strings.Contains(err.Error(), "resources.pak") {
		t.Fatalf("expected rejection error to mention Electron/resources.pak, got: %v", err)
	}
}

func TestMockACPPermissionRoundTrip(t *testing.T) {
	// client -> server pipe
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	// server -> client pipe
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	var mu sync.Mutex
	var updates []SessionUpdate
	var permSeen PermissionRequest
	var permRawID json.RawMessage
	permResponded := make(chan struct{})

	var client *Client
	client = NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			mu.Lock()
			updates = append(updates, update)
			mu.Unlock()
		},
		OnPermissionRequest: func(rawID json.RawMessage, req PermissionRequest) {
			mu.Lock()
			permSeen = req
			permRawID = append(json.RawMessage(nil), rawID...)
			mu.Unlock()
			if err := client.RespondPermission(rawID, "allow", false); err != nil {
				t.Errorf("RespondPermission error: %v", err)
			}
			close(permResponded)
		},
	})

	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	serverDone := make(chan error, 1)
	var permResponseRaw string
	go func() {
		defer close(serverDone)
		br := bufio.NewReader(serverReader)

		// 1. Read prompt request from client
		line, err := br.ReadBytes('\n')
		if err != nil {
			serverDone <- err
			return
		}
		var promptReq RPCMessage
		if err := json.Unmarshal(bytes.TrimSpace(line), &promptReq); err != nil {
			serverDone <- err
			return
		}

		// 2. Send session/update tool_call notification
		_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"tool_call","toolCallId":"tc-1","name":"run_command","title":"Run pwd","kind":"execute","status":"pending","rawInput":{"command":"pwd"}}}}`+"\n")

		// 3. Send session/request_permission with string ID "perm-1"
		_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","id":"perm-1","method":"session/request_permission","params":{"sessionId":"sess-1","toolCall":{"toolCallId":"tc-1","name":"run_command","title":"Run pwd","kind":"execute","status":"pending"},"options":[{"optionId":"allow","name":"Allow once","kind":"allow_once"},{"optionId":"reject","name":"Reject","kind":"reject_once"}]}}`+"\n")

		// 4. Read permission response from client
		permLine, err := br.ReadBytes('\n')
		if err != nil {
			serverDone <- err
			return
		}
		permResponseRaw = strings.TrimSpace(string(permLine))

		// 5. Send agent_message_chunk and prompt completion response
		_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"DONE"}}}}`+"\n")
		respBytes, _ := json.Marshal(RPCMessage{
			JSONRPC: "2.0",
			ID:      promptReq.ID,
			Result:  json.RawMessage(`{"stopReason":"end_turn","usage":{"inputTokens":12,"outputTokens":4,"totalTokens":16}}`),
		})
		_, _ = serverWriter.Write(append(respBytes, '\n'))
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	res, err := client.Prompt(ctx, "sess-1", "run pwd")
	if err != nil {
		t.Fatalf("Prompt failed: %v", err)
	}
	<-permResponded
	if err := <-serverDone; err != nil {
		t.Fatalf("mock server error: %v", err)
	}

	if res.StopReason != "end_turn" {
		t.Fatalf("StopReason = %q, want end_turn", res.StopReason)
	}
	if res.Usage == nil || res.Usage.TotalTokens != 16 {
		t.Fatalf("unexpected usage: %+v", res.Usage)
	}

	mu.Lock()
	defer mu.Unlock()
	if string(permRawID) != `"perm-1"` {
		t.Fatalf("expected rawID \"perm-1\", got %s", string(permRawID))
	}
	if permSeen.ToolCall.ToolCallID != "tc-1" || len(permSeen.Options) != 2 {
		t.Fatalf("unexpected PermissionRequest: %+v", permSeen)
	}
	if len(updates) != 2 {
		t.Fatalf("expected 2 session updates, got %d", len(updates))
	}
	if updates[1].ExtractText() != "DONE" {
		t.Fatalf("expected chunk text DONE, got %q", updates[1].ExtractText())
	}

	var permRespMsg RPCMessage
	if err := json.Unmarshal([]byte(permResponseRaw), &permRespMsg); err != nil {
		t.Fatalf("unmarshal permission response: %v (raw=%s)", err, permResponseRaw)
	}
	if string(permRespMsg.ID) != `"perm-1"` {
		t.Fatalf("permission response did not preserve string ID \"perm-1\": %s", permResponseRaw)
	}
	compactResult := strings.ReplaceAll(string(permRespMsg.Result), " ", "")
	if compactResult != `{"outcome":{"outcome":"selected","optionId":"allow"}}` {
		t.Fatalf("unexpected permission response result: %s", compactResult)
	}
}

func TestLiveACPHandshakeAndPrompt(t *testing.T) {
	binPath, version, err := FindAntigravityBinary("")
	if err != nil {
		t.Skipf("official Antigravity CLI not installed on this machine: %v", err)
	}
	t.Logf("found Antigravity CLI: path=%s version=%s", binPath, version)

	client := NewClient(ClientOptions{
		BinPath: binPath,
	})

	var mu sync.Mutex
	var replyText strings.Builder
	var sawThought bool
	var sawUsage bool
	var sawCommands bool
	client.opts.OnUpdate = func(sessionID string, update SessionUpdate) {
		mu.Lock()
		defer mu.Unlock()
		switch update.SessionUpdate {
		case "agent_message_chunk":
			replyText.WriteString(update.ExtractText())
		case "agent_thought_chunk":
			sawThought = true
		case "usage_update":
			sawUsage = true
		case "available_commands_update":
			sawCommands = true
		}
	}
	client.opts.OnPermissionRequest = func(rawID json.RawMessage, req PermissionRequest) {
		optionID := ""
		for _, opt := range req.Options {
			if strings.Contains(strings.ToLower(opt.Kind), "allow") || strings.Contains(strings.ToLower(opt.OptionID), "allow") {
				optionID = opt.OptionID
				break
			}
		}
		if optionID == "" && len(req.Options) > 0 {
			optionID = req.Options[0].OptionID
		}
		_ = client.RespondPermission(rawID, optionID, optionID == "")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	if err := client.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() {
		if err := client.Close(); err != nil {
			t.Logf("Close returned: %v", err)
		}
	}()

	initRes, err := client.Initialize(ctx)
	if err != nil {
		t.Fatalf("Initialize: %v", err)
	}
	tier := ExtractAntigravityTier(initRes.Meta)
	t.Logf("Initialize ok: protocol=%d agent=%s/%s tier=%q",
		initRes.ProtocolVersion, initRes.AgentInfo.Name, initRes.AgentInfo.Version, tier)

	sessionCwd := t.TempDir()
	sessRes, err := client.NewSession(ctx, sessionCwd)
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	if sessRes.SessionID == "" {
		t.Fatalf("NewSession returned empty sessionId")
	}
	if sessTier := ExtractAntigravityTier(sessRes.Meta); sessTier != "" {
		tier = sessTier
	}
	t.Logf("NewSession ok: sessionId=%s configOptions=%d tier=%q",
		sessRes.SessionID, len(sessRes.ConfigOptions), tier)

	if _, err := client.SetConfigOption(ctx, sessRes.SessionID, "mode", "auto"); err != nil {
		t.Fatalf("SetConfigOption(mode=auto): %v", err)
	}

	promptRes, err := client.Prompt(ctx, sessRes.SessionID, "Reply with ONLY the word PONG")
	if err != nil {
		t.Fatalf("Prompt: %v", err)
	}

	mu.Lock()
	gotText := strings.TrimSpace(replyText.String())
	mu.Unlock()

	t.Logf("Prompt ok: stopReason=%s usage=%+v reply=%q sawThought=%v sawUsage=%v sawCommands=%v",
		promptRes.StopReason, promptRes.Usage, gotText, sawThought, sawUsage, sawCommands)

	if !strings.Contains(strings.ToUpper(gotText), "PONG") {
		t.Fatalf("expected reply to contain PONG, got %q", gotText)
	}
}

func TestFlushUpdatesBarrierNoTrailingLoss(t *testing.T) {
	// Unstarted client must never block on FlushUpdates.
	unstarted := NewClient(ClientOptions{})
	if err := unstarted.FlushUpdates(context.Background()); err != nil {
		t.Fatalf("FlushUpdates on unstarted client failed: %v", err)
	}

	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	var mu sync.Mutex
	var events []string
	var lastMode string

	client := NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			// Deliberately slow consumer to expose any race if FlushUpdates barrier is missing.
			time.Sleep(12 * time.Millisecond)
			mu.Lock()
			defer mu.Unlock()
			switch update.SessionUpdate {
			case "config_option_update":
				for _, opt := range update.ConfigOptions {
					if opt.ID == "mode" {
						lastMode = opt.CurrentValue
						events = append(events, "mode:"+opt.CurrentValue)
					}
				}
			case "agent_message_chunk":
				events = append(events, "chunk:"+update.ExtractText())
			case "tool_call_update":
				events = append(events, "tool:"+update.ToolCallID+":"+update.Status)
			}
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	go func() {
		br := bufio.NewReader(serverReader)
		reply := func(id json.RawMessage, result string) {
			b, _ := json.Marshal(RPCMessage{JSONRPC: "2.0", ID: id, Result: json.RawMessage(result)})
			_, _ = serverWriter.Write(append(b, '\n'))
		}
		for {
			line, err := br.ReadBytes('\n')
			if err != nil {
				return
			}
			var msg RPCMessage
			if err := json.Unmarshal(bytes.TrimSpace(line), &msg); err != nil || msg.Method == "" {
				continue
			}
			switch msg.Method {
			case "session/new":
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"mode","currentValue":"default"}]}}}`+"\n")
				reply(msg.ID, `{"sessionId":"s-1"}`)
			case "session/set_config_option":
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"config_option_update","configOptions":[{"id":"mode","currentValue":"auto"}]}}}`+"\n")
				reply(msg.ID, `{"configOptions":[{"id":"mode","currentValue":"auto"}]}`)
			case "session/prompt":
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"part1"}}}}`+"\n")
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"part2"}}}}`+"\n")
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"tool_call_update","toolCallId":"tc-final","status":"completed"}}}`+"\n")
				reply(msg.ID, `{"stopReason":"end_turn"}`)
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// 1. NewSessionWithOptions must flush initial mode=default before returning.
	if _, err := client.NewSessionWithOptions(ctx, SessionOptions{Cwd: `C:\repo`}); err != nil {
		t.Fatalf("NewSessionWithOptions: %v", err)
	}
	mu.Lock()
	modeAfterNew := lastMode
	mu.Unlock()
	if modeAfterNew != "default" {
		t.Fatalf("expected initial mode=default flushed before NewSessionWithOptions returned, got %q", modeAfterNew)
	}

	// 2. SetConfigOption must flush mode=auto before returning.
	if _, err := client.SetConfigOption(ctx, "s-1", "mode", "auto"); err != nil {
		t.Fatalf("SetConfigOption: %v", err)
	}
	mu.Lock()
	modeAfterSet := lastMode
	mu.Unlock()
	if modeAfterSet != "auto" {
		t.Fatalf("expected mode=auto flushed before SetConfigOption returned, got %q", modeAfterSet)
	}

	// 3. PromptBlocks must flush every trailing chunk & tool_call_update before returning (zero sleep).
	if _, err := client.Prompt(ctx, "s-1", "go"); err != nil {
		t.Fatalf("Prompt: %v", err)
	}
	mu.Lock()
	gotEvents := append([]string(nil), events...)
	mu.Unlock()
	want := []string{"mode:default", "mode:auto", "chunk:part1", "chunk:part2", "tool:tc-final:completed"}
	if strings.Join(gotEvents, ",") != strings.Join(want, ",") {
		t.Fatalf("flushed events mismatch:\n got=%v\nwant=%v", gotEvents, want)
	}

	// 4. FlushUpdates after client Close must return nil immediately without deadlock.
	_ = serverWriter.Close()
	_ = client.Close()
	if err := client.FlushUpdates(ctx); err != nil {
		t.Fatalf("FlushUpdates after Close returned error: %v", err)
	}
}

func TestFlushUpdatesRespectsContextCancel(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	blockUpdate := make(chan struct{})
	inCallback := make(chan struct{})
	client := NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			close(inCallback)
			<-blockUpdate
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		close(blockUpdate)
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"blocking"}}}}`+"\n")
	<-inCallback

	flushCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if err := client.FlushUpdates(flushCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded when OnUpdate is blocked, got %v", err)
	}
}

func TestDirectFormatSessionUpdateFallback(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	type seenUpdate struct {
		sid  string
		text string
	}
	var mu sync.Mutex
	var seen []seenUpdate

	client := NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			mu.Lock()
			seen = append(seen, seenUpdate{sid: sessionID, text: update.ExtractText()})
			mu.Unlock()
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	// Case 1: flat params with camelCase sessionId and non-object update field forcing direct fallback.
	_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-camel","update":"ignored","sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"A"}}}`+"\n")
	// Case 2: flat params with snake_case session_id.
	_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"session_id":"sess-snake","sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"B"}}}`+"\n")

	// Send a session/close or FlushUpdates after mock server echoes an RPC so reader has processed both lines.
	go func() {
		br := bufio.NewReader(serverReader)
		line, err := br.ReadBytes('\n')
		if err != nil {
			return
		}
		var msg RPCMessage
		_ = json.Unmarshal(bytes.TrimSpace(line), &msg)
		b, _ := json.Marshal(RPCMessage{JSONRPC: "2.0", ID: msg.ID, Result: json.RawMessage(`{}`)})
		_, _ = serverWriter.Write(append(b, '\n'))
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := client.CloseSession(ctx, "sess-camel"); err != nil {
		t.Fatalf("CloseSession: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seen) != 2 {
		t.Fatalf("expected 2 direct-format updates, got %d: %+v", len(seen), seen)
	}
	if seen[0].sid != "sess-camel" || seen[0].text != "A" {
		t.Fatalf("unexpected first direct update: %+v", seen[0])
	}
	if seen[1].sid != "sess-snake" || seen[1].text != "B" {
		t.Fatalf("unexpected second direct update: %+v", seen[1])
	}
}

func TestPromptCancelSettlesTrailingUpdatesNoCrossTurnBleed(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	var mu sync.Mutex
	currentTurn := 1
	turnChunks := map[int][]string{}
	firstChunkSeen := make(chan struct{})

	client := NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			if update.SessionUpdate != "agent_message_chunk" {
				return
			}
			txt := update.ExtractText()
			mu.Lock()
			turn := currentTurn
			turnChunks[turn] = append(turnChunks[turn], txt)
			mu.Unlock()
			if txt == "T1-START" {
				close(firstChunkSeen)
			}
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	go func() {
		br := bufio.NewReader(serverReader)
		var turn1ID json.RawMessage
		for {
			line, err := br.ReadBytes('\n')
			if err != nil {
				return
			}
			var msg RPCMessage
			if err := json.Unmarshal(bytes.TrimSpace(line), &msg); err != nil || msg.Method == "" {
				continue
			}
			switch msg.Method {
			case "session/prompt":
				if len(turn1ID) == 0 {
					turn1ID = append(json.RawMessage(nil), msg.ID...)
					_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"T1-START"}}}}`+"\n")
				} else {
					_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"T2-ONLY"}}}}`+"\n")
					b, _ := json.Marshal(RPCMessage{JSONRPC: "2.0", ID: msg.ID, Result: json.RawMessage(`{"stopReason":"end_turn"}`)})
					_, _ = serverWriter.Write(append(b, '\n'))
				}
			case "session/cancel":
				// Simulate delayed trailing chunks arriving after session/cancel before final cancelled response.
				time.Sleep(50 * time.Millisecond)
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"T1-TAIL-1"}}}}`+"\n")
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-cancel","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"T1-TAIL-2"}}}}`+"\n")
				b, _ := json.Marshal(RPCMessage{JSONRPC: "2.0", ID: turn1ID, Result: json.RawMessage(`{"stopReason":"cancelled"}`)})
				_, _ = serverWriter.Write(append(b, '\n'))
			}
		}
	}()

	turn1Ctx, turn1Cancel := context.WithCancel(context.Background())
	prompt1ErrCh := make(chan error, 1)
	go func() {
		_, err := client.Prompt(turn1Ctx, "sess-cancel", "long turn 1")
		prompt1ErrCh <- err
	}()

	<-firstChunkSeen
	turn1Cancel()

	err1 := <-prompt1ErrCh
	if !errors.Is(err1, context.Canceled) {
		t.Fatalf("expected context.Canceled from cancelled Turn 1, got %v", err1)
	}

	// Immediately switch to Turn 2 right after Prompt returns — zero trailing bleed allowed.
	mu.Lock()
	currentTurn = 2
	mu.Unlock()

	turn2Ctx, turn2Cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer turn2Cancel()
	res2, err2 := client.Prompt(turn2Ctx, "sess-cancel", "turn 2")
	if err2 != nil {
		t.Fatalf("Turn 2 Prompt failed: %v", err2)
	}
	if res2.StopReason != "end_turn" {
		t.Fatalf("Turn 2 StopReason = %q, want end_turn", res2.StopReason)
	}

	mu.Lock()
	t1 := append([]string(nil), turnChunks[1]...)
	t2 := append([]string(nil), turnChunks[2]...)
	mu.Unlock()

	if strings.Join(t1, ",") != "T1-START,T1-TAIL-1,T1-TAIL-2" {
		t.Fatalf("Turn 1 did not drain all trailing chunks before returning: got %v", t1)
	}
	if strings.Join(t2, ",") != "T2-ONLY" {
		t.Fatalf("Turn 2 suffered cross-turn chunk bleed: got %v", t2)
	}
}

func TestCancelAndWaitDrainsActiveTurn(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}

	var mu sync.Mutex
	var got []string
	startedCh := make(chan struct{})

	client := NewClient(ClientOptions{
		OnUpdate: func(sessionID string, update SessionUpdate) {
			mu.Lock()
			got = append(got, update.ExtractText())
			mu.Unlock()
			if update.ExtractText() == "BEGIN" {
				close(startedCh)
			}
		},
	})
	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
		_ = client.Close()
	}()

	go func() {
		br := bufio.NewReader(serverReader)
		var promptID json.RawMessage
		for {
			line, err := br.ReadBytes('\n')
			if err != nil {
				return
			}
			var msg RPCMessage
			if err := json.Unmarshal(bytes.TrimSpace(line), &msg); err != nil || msg.Method == "" {
				continue
			}
			switch msg.Method {
			case "session/prompt":
				promptID = append(json.RawMessage(nil), msg.ID...)
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-cw","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"BEGIN"}}}}`+"\n")
			case "session/cancel":
				time.Sleep(40 * time.Millisecond)
				_, _ = io.WriteString(serverWriter, `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-cw","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"TAIL"}}}}`+"\n")
				b, _ := json.Marshal(RPCMessage{JSONRPC: "2.0", ID: promptID, Result: json.RawMessage(`{"stopReason":"cancelled"}`)})
				_, _ = serverWriter.Write(append(b, '\n'))
			}
		}
	}()

	promptDone := make(chan *PromptResult, 1)
	go func() {
		res, _ := client.Prompt(context.Background(), "s-cw", "run")
		promptDone <- res
	}()

	<-startedCh
	if err := client.CancelAndWait(context.Background(), "s-cw"); err != nil {
		t.Fatalf("CancelAndWait failed: %v", err)
	}

	mu.Lock()
	chunks := append([]string(nil), got...)
	mu.Unlock()
	if strings.Join(chunks, ",") != "BEGIN,TAIL" {
		t.Fatalf("CancelAndWait returned before trailing updates drained: got %v", chunks)
	}
	res := <-promptDone
	if res == nil || res.StopReason != "cancelled" {
		t.Fatalf("expected Prompt to receive cancelled result, got %+v", res)
	}
}

func TestCloseBoundedTimeoutOnZombieWait(t *testing.T) {
	serverReader, clientWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe c->s: %v", err)
	}
	clientReader, serverWriter, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe s->c: %v", err)
	}
	defer func() {
		_ = serverWriter.Close()
		_ = serverReader.Close()
	}()

	releaseZombie := make(chan struct{})
	defer close(releaseZombie)

	var killed atomic.Int32
	client := NewClient(ClientOptions{})
	client.closeGraceTimeout = 40 * time.Millisecond
	client.closeKillWaitTimeout = 80 * time.Millisecond
	client.waitCmdFn = func(cmd *exec.Cmd) error {
		// Simulate an unkillable zombie handle whose cmd.Wait() never returns during Close.
		<-releaseZombie
		return nil
	}
	client.killProcessTreeFn = func(cmd *exec.Cmd) {
		killed.Add(1)
	}

	if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
		t.Fatalf("StartWithIO: %v", err)
	}
	// Attach a dummy cmd with non-nil Process so Close enters the subprocess wait/kill path.
	client.mu.Lock()
	client.cmd = &exec.Cmd{Process: &os.Process{Pid: 999999}}
	client.mu.Unlock()

	start := time.Now()
	closeErr := client.Close()
	elapsed := time.Since(start)

	if killed.Load() != 1 {
		t.Fatalf("expected killProcessTreeFn to be called once, got %d", killed.Load())
	}
	if closeErr == nil || !strings.Contains(closeErr.Error(), "did not exit") {
		t.Fatalf("expected bounded post-kill timeout error, got %v", closeErr)
	}
	if elapsed > 1*time.Second {
		t.Fatalf("Close hung for %v despite bounded timeout", elapsed)
	}
}

func TestBuildRemoteSSHArgsAndSecurity(t *testing.T) {
	t.Run("default_remote_bin_and_standard_flags", func(t *testing.T) {
		args, err := BuildRemoteSSHACPArgs(RemoteSSHConfig{
			Host: "user@cloud-dev.example.com",
		})
		if err != nil {
			t.Fatalf("BuildRemoteSSHACPArgs failed: %v", err)
		}
		want := []string{
			"-o", "BatchMode=yes",
			"-o", "ConnectTimeout=10",
			"-o", "ServerAliveInterval=30",
			"--", "user@cloud-dev.example.com", "'antigravity' acp --stdio",
		}
		if len(args) != len(want) {
			t.Fatalf("args len=%d (%v), want %d (%v)", len(args), args, len(want), want)
		}
		for i := range want {
			if args[i] != want[i] {
				t.Fatalf("args[%d] = %q, want %q (full=%v)", i, args[i], want[i], args)
			}
		}
	})

	t.Run("custom_port_identity_remote_bin_and_extra_args", func(t *testing.T) {
		args, err := BuildRemoteSSHACPArgs(RemoteSSHConfig{
			Host:         "dev-box-01",
			Port:         2222,
			IdentityFile: `C:\Users\dev\.ssh\id_ed25519`,
			RemoteBin:    "/opt/antigravity/bin/antigravity",
			ExtraArgs:    []string{"-J", "bastion.example.com"},
		})
		if err != nil {
			t.Fatalf("BuildRemoteSSHACPArgs failed: %v", err)
		}
		want := []string{
			"-o", "BatchMode=yes",
			"-o", "ConnectTimeout=10",
			"-o", "ServerAliveInterval=30",
			"-p", "2222",
			"-i", `C:\Users\dev\.ssh\id_ed25519`,
			"-J", "bastion.example.com",
			"--", "dev-box-01", "'/opt/antigravity/bin/antigravity' acp --stdio",
		}
		if len(args) != len(want) {
			t.Fatalf("args len=%d (%v), want %d (%v)", len(args), args, len(want), want)
		}
		for i := range want {
			if args[i] != want[i] {
				t.Fatalf("args[%d] = %q, want %q", i, args[i], want[i])
			}
		}

		probeArgs, err := BuildRemoteSSHProbeArgs(RemoteSSHConfig{
			Host:      "dev-box-01",
			Port:      2200,
			RemoteBin: "/usr/local/bin/antigravity",
		})
		if err != nil {
			t.Fatalf("BuildRemoteSSHProbeArgs failed: %v", err)
		}
		last := probeArgs[len(probeArgs)-1]
		if last != "'/usr/local/bin/antigravity' --version" {
			t.Fatalf("unexpected probe remote command: %q", last)
		}
	})

	t.Run("with_sandbox_and_disable_telemetry", func(t *testing.T) {
		args, err := BuildRemoteSSHACPArgs(RemoteSSHConfig{
			Host:             "dev-box-01",
			RemoteBin:        "agy",
			Sandbox:          true,
			DisableTelemetry: true,
		})
		if err != nil {
			t.Fatalf("BuildRemoteSSHACPArgs with flags failed: %v", err)
		}
		last := args[len(args)-1]
		want := "'agy' acp --stdio --sandbox --disable-telemetry"
		if last != want {
			t.Fatalf("remote command = %q, want %q", last, want)
		}
	})

	t.Run("rejects_injection_and_invalid_inputs", func(t *testing.T) {
		badCases := []struct {
			name string
			cfg  RemoteSSHConfig
		}{
			{"empty_host", RemoteSSHConfig{Host: "   "}},
			{"host_leading_dash", RemoteSSHConfig{Host: "-oProxyCommand=calc"}},
			{"host_semicolon", RemoteSSHConfig{Host: "user@host;id"}},
			{"host_backtick", RemoteSSHConfig{Host: "user@`whoami`"}},
			{"host_pipe", RemoteSSHConfig{Host: "user@host|sh"}},
			{"host_newline", RemoteSSHConfig{Host: "user@host\necho pwn"}},
			{"host_space", RemoteSSHConfig{Host: "user@host extra"}},
			{"host_dollar", RemoteSSHConfig{Host: "user@$(id)"}},
			{"port_negative", RemoteSSHConfig{Host: "box", Port: -1}},
			{"port_too_high", RemoteSSHConfig{Host: "box", Port: 70000}},
			{"bin_semicolon", RemoteSSHConfig{Host: "box", RemoteBin: "antigravity;rm -rf /"}},
			{"bin_backtick", RemoteSSHConfig{Host: "box", RemoteBin: "`id`"}},
			{"bin_pipe", RemoteSSHConfig{Host: "box", RemoteBin: "antigravity|cat"}},
			{"bin_newline", RemoteSSHConfig{Host: "box", RemoteBin: "antigravity\nid"}},
			{"bin_leading_dash", RemoteSSHConfig{Host: "box", RemoteBin: "--evil"}},
			{"identity_leading_dash", RemoteSSHConfig{Host: "box", IdentityFile: "-oProxyCommand=x"}},
			{"identity_semicolon", RemoteSSHConfig{Host: "box", IdentityFile: "id_rsa;id"}},
			{"extra_proxy_command", RemoteSSHConfig{Host: "box", ExtraArgs: []string{"-o", "ProxyCommand=sh -c id"}}},
			{"extra_local_command", RemoteSSHConfig{Host: "box", ExtraArgs: []string{"-oLocalCommand=id"}}},
			{"extra_semicolon", RemoteSSHConfig{Host: "box", ExtraArgs: []string{"-J", "jump;id"}}},
		}
		for _, tc := range badCases {
			if args, err := BuildRemoteSSHACPArgs(tc.cfg); err == nil {
				t.Errorf("%s: expected error, got args=%v", tc.name, args)
			}
		}
	})
}

func TestProbeRemoteSSHMocked(t *testing.T) {
	origLookPath := sshLookPathFn
	origExecCmd := sshExecCmdFn
	t.Cleanup(func() {
		sshLookPathFn = origLookPath
		sshExecCmdFn = origExecCmd
	})

	var capturedBin string
	var capturedArgs []string
	sshLookPathFn = func(file string) (string, error) {
		return "mock-ssh", nil
	}
	sshExecCmdFn = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		capturedBin = name
		capturedArgs = append([]string(nil), args...)
		// Run a benign local Go test helper or platform echo command.
		if runtime.GOOS == "windows" {
			return exec.CommandContext(ctx, "cmd", "/C", "echo antigravity 1.5.17")
		}
		return exec.CommandContext(ctx, "sh", "-c", "echo antigravity 1.5.17")
	}

	ver, err := ProbeRemoteSSH(context.Background(), RemoteSSHConfig{
		Host: "dev@cloud.internal",
		Port: 2222,
	})
	if err != nil {
		t.Fatalf("ProbeRemoteSSH failed: %v", err)
	}
	if ver != "antigravity 1.5.17" {
		t.Fatalf("ProbeRemoteSSH version = %q, want %q", ver, "antigravity 1.5.17")
	}
	if capturedBin != "mock-ssh" {
		t.Fatalf("captured ssh bin = %q, want mock-ssh", capturedBin)
	}
	if len(capturedArgs) == 0 || capturedArgs[len(capturedArgs)-1] != "'antigravity' --version" {
		t.Fatalf("unexpected captured ssh args: %v", capturedArgs)
	}

	// Missing ssh binary returns descriptive error.
	sshLookPathFn = func(file string) (string, error) {
		return "", errors.New("not found")
	}
	if _, err := ProbeRemoteSSH(context.Background(), RemoteSSHConfig{Host: "dev@cloud.internal"}); err == nil {
		t.Fatalf("expected error when ssh binary is missing")
	}
}

func TestBuildLocalACPArgsCompliance(t *testing.T) {
	base := BuildLocalACPArgs(ClientOptions{})
	if len(base) != 2 || base[0] != "acp" || base[1] != "--stdio" {
		t.Fatalf("default BuildLocalACPArgs = %v, want [acp --stdio]", base)
	}

	both := BuildLocalACPArgs(ClientOptions{
		Sandbox:          true,
		DisableTelemetry: true,
	})
	wantBoth := []string{"acp", "--stdio", "--sandbox", "--disable-telemetry"}
	if len(both) != len(wantBoth) {
		t.Fatalf("BuildLocalACPArgs(both) = %v, want %v", both, wantBoth)
	}
	for i := range wantBoth {
		if both[i] != wantBoth[i] {
			t.Fatalf("BuildLocalACPArgs(both)[%d] = %q, want %q", i, both[i], wantBoth[i])
		}
	}

	forbiddenPrefixes := []string{
		"--dangerously-skip-permissions",
		"--override_user_agent_name",
		"--cloud_code_endpoint",
		"-p",
		"--print",
		"--use_stubby_auth",
	}
	for _, arg := range both {
		for _, bad := range forbiddenPrefixes {
			if arg == bad || strings.HasPrefix(arg, bad+"=") {
				t.Fatalf("forbidden compliance flag emitted in BuildLocalACPArgs: %q", arg)
			}
		}
	}
}

func TestFindAntigravityBinaryDiscoveryOrder(t *testing.T) {
	origLookPath := lookPathFn
	origProbe := probeVersionFn
	t.Cleanup(func() {
		lookPathFn = origLookPath
		probeVersionFn = origProbe
	})

	tmpDir := t.TempDir()
	if runtime.GOOS == "windows" {
		localAppData := filepath.Join(tmpDir, "localappdata")
		envBin := filepath.Join(tmpDir, "env", "agy.exe")
		pathAgy := filepath.Join(tmpDir, "path", "agy.exe")
		pathLegacy := filepath.Join(tmpDir, "path", "antigravity.exe")
		localAgy := filepath.Join(localAppData, "Programs", "antigravity-cli", "agy.exe")

		for _, p := range []string{envBin, pathAgy, pathLegacy, localAgy} {
			if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
				t.Fatalf("mkdir %s: %v", p, err)
			}
			if err := os.WriteFile(p, []byte("MZ"), 0o755); err != nil {
				t.Fatalf("write %s: %v", p, err)
			}
		}

		t.Setenv("LOCALAPPDATA", localAppData)
		t.Setenv("AGY_CLI_PATH", envBin)

		lookPathFn = func(name string) (string, error) {
			switch name {
			case "agy.exe":
				return pathAgy, nil
			case "antigravity.exe":
				return pathLegacy, nil
			default:
				return "", errors.New("not found")
			}
		}
		probeVersionFn = func(binPath string) (string, error) {
			return "1.5.17-test", nil
		}

		candidates := collectAntigravityCandidates()
		idxOf := func(target string) int {
			for i, c := range candidates {
				if strings.EqualFold(filepath.Clean(c), filepath.Clean(target)) {
					return i
				}
			}
			return -1
		}

		iEnv := idxOf(envBin)
		iPathAgy := idxOf(pathAgy)
		iPathLegacy := idxOf(pathLegacy)
		iLocalAgy := idxOf(localAgy)
		iFallback := idxOf(legacyAntigravityCLIPath)
		if iEnv < 0 || iPathAgy < 0 || iPathLegacy < 0 || iLocalAgy < 0 || iFallback < 0 {
			t.Fatalf("missing expected candidates in %v", candidates)
		}
		if !(iEnv < iPathAgy && iPathAgy < iPathLegacy && iPathLegacy < iLocalAgy && iLocalAgy < iFallback) {
			t.Fatalf("unexpected candidate priority order: env=%d pathAgy=%d pathAntigravity=%d localAgy=%d legacy=%d (%v)",
				iEnv, iPathAgy, iPathLegacy, iLocalAgy, iFallback, candidates)
		}

		// Verify FindAntigravityBinary picks agy.exe in PATH before antigravity.exe when AGY_CLI_PATH is unset.
		t.Setenv("AGY_CLI_PATH", "")
		foundPath, foundVer, err := FindAntigravityBinary("")
		if err != nil {
			t.Fatalf("FindAntigravityBinary failed: %v", err)
		}
		if !strings.EqualFold(filepath.Clean(foundPath), filepath.Clean(pathAgy)) {
			t.Fatalf("FindAntigravityBinary chose %q, want %q", foundPath, pathAgy)
		}
		if foundVer != "1.5.17-test" {
			t.Fatalf("FindAntigravityBinary version = %q, want 1.5.17-test", foundVer)
		}
		return
	}

	homeDir := filepath.Join(tmpDir, "home")
	envBin := filepath.Join(tmpDir, "env", "agy")
	pathAgy := filepath.Join(tmpDir, "path", "agy")
	pathLegacy := filepath.Join(tmpDir, "path", "antigravity")
	for _, p := range []string{envBin, pathAgy, pathLegacy} {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", p, err)
		}
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"), 0o755); err != nil {
			t.Fatalf("write %s: %v", p, err)
		}
	}

	t.Setenv("HOME", homeDir)
	t.Setenv("AGY_CLI_PATH", envBin)

	lookPathFn = func(name string) (string, error) {
		switch name {
		case "agy":
			return pathAgy, nil
		case "antigravity":
			return pathLegacy, nil
		default:
			return "", errors.New("not found")
		}
	}
	probeVersionFn = func(binPath string) (string, error) {
		return "1.5.17-test", nil
	}

	candidates := collectAntigravityCandidates()
	idxOf := func(target string) int {
		for i, c := range candidates {
			if filepath.Clean(c) == filepath.Clean(target) {
				return i
			}
		}
		return -1
	}

	iEnv := idxOf(envBin)
	iPathAgy := idxOf(pathAgy)
	iPathLegacy := idxOf(pathLegacy)
	iHomebrewAgy := idxOf("/opt/homebrew/bin/agy")
	iLocalBinAgy := idxOf(filepath.Join(homeDir, ".local", "bin", "agy"))
	if iEnv < 0 || iPathAgy < 0 || iPathLegacy < 0 || iHomebrewAgy < 0 || iLocalBinAgy < 0 {
		t.Fatalf("missing expected POSIX candidates in %v", candidates)
	}
	if !(iEnv < iPathAgy && iPathAgy < iPathLegacy && iPathLegacy < iHomebrewAgy && iHomebrewAgy < iLocalBinAgy) {
		t.Fatalf("unexpected POSIX candidate priority order: env=%d pathAgy=%d pathAntigravity=%d homebrew=%d localBin=%d (%v)",
			iEnv, iPathAgy, iPathLegacy, iHomebrewAgy, iLocalBinAgy, candidates)
	}

	t.Setenv("AGY_CLI_PATH", "")
	foundPath, foundVer, err := FindAntigravityBinary("")
	if err != nil {
		t.Fatalf("FindAntigravityBinary failed: %v", err)
	}
	if filepath.Clean(foundPath) != filepath.Clean(pathAgy) {
		t.Fatalf("FindAntigravityBinary chose %q, want %q", foundPath, pathAgy)
	}
	if foundVer != "1.5.17-test" {
		t.Fatalf("FindAntigravityBinary version = %q, want 1.5.17-test", foundVer)
	}
}

func TestValidateAntigravityBinaryRejectsMacOSElectronApp(t *testing.T) {
	tmpDir := t.TempDir()
	macOSBin := filepath.Join(tmpDir, "Antigravity.app", "Contents", "MacOS", "Antigravity")
	appAsar := filepath.Join(tmpDir, "Antigravity.app", "Contents", "Resources", "app.asar")
	if err := os.MkdirAll(filepath.Dir(macOSBin), 0o755); err != nil {
		t.Fatalf("mkdir Contents/MacOS: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(appAsar), 0o755); err != nil {
		t.Fatalf("mkdir Contents/Resources: %v", err)
	}
	if err := os.WriteFile(macOSBin, []byte("macho"), 0o755); err != nil {
		t.Fatalf("write fake macOS binary: %v", err)
	}
	if err := os.WriteFile(appAsar, []byte("asar"), 0o644); err != nil {
		t.Fatalf("write fake app.asar: %v", err)
	}

	if _, err := ValidateAntigravityBinary(macOSBin); err == nil {
		t.Fatalf("expected ValidateAntigravityBinary to reject Electron .app binary %s", macOSBin)
	}
}

func TestInitializeClientInfoAndStandardSystemPromptNegotiation(t *testing.T) {
	runCase := func(t *testing.T, agentCaps map[string]any, expectStandard bool) {
		t.Helper()
		serverReader, clientWriter, err := os.Pipe()
		if err != nil {
			t.Fatalf("pipe c->s: %v", err)
		}
		clientReader, serverWriter, err := os.Pipe()
		if err != nil {
			t.Fatalf("pipe s->c: %v", err)
		}

		client := NewClient(ClientOptions{})
		if err := client.StartWithIO(clientWriter, clientReader, nil); err != nil {
			t.Fatalf("StartWithIO: %v", err)
		}
		defer func() {
			_ = serverWriter.Close()
			_ = serverReader.Close()
			_ = client.Close()
		}()

		var callsMu sync.Mutex
		var initParams map[string]any
		var newParams map[string]any

		go func() {
			br := bufio.NewReader(serverReader)
			for {
				line, err := br.ReadBytes('\n')
				if err != nil {
					return
				}
				trimmed := bytes.TrimSpace(line)
				if len(trimmed) == 0 {
					continue
				}
				var msg RPCMessage
				if err := json.Unmarshal(trimmed, &msg); err != nil || msg.Method == "" {
					continue
				}
				var p map[string]any
				_ = json.Unmarshal(msg.Params, &p)

				var resBytes []byte
				switch msg.Method {
				case "initialize":
					callsMu.Lock()
					initParams = p
					callsMu.Unlock()
					resBytes, _ = json.Marshal(InitializeResult{
						ProtocolVersion:   ProtocolVersion,
						AgentInfo:         AgentInfo{Name: "mock-agy", Version: "1.6.0"},
						AgentCapabilities: agentCaps,
					})
				case "session/new":
					callsMu.Lock()
					newParams = p
					callsMu.Unlock()
					resBytes = []byte(`{"sessionId":"sess-negotiated"}`)
				default:
					resBytes = []byte(`{}`)
				}
				respBytes, _ := json.Marshal(RPCMessage{
					JSONRPC: "2.0",
					ID:      msg.ID,
					Result:  resBytes,
				})
				_, _ = serverWriter.Write(append(respBytes, '\n'))
			}
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		if _, err := client.Initialize(ctx); err != nil {
			t.Fatalf("Initialize failed: %v", err)
		}
		if _, err := client.NewSessionWithOptions(ctx, SessionOptions{
			Cwd:                t.TempDir(),
			SystemPromptAppend: "Whitehole standing instructions",
		}); err != nil {
			t.Fatalf("NewSessionWithOptions failed: %v", err)
		}

		callsMu.Lock()
		defer callsMu.Unlock()

		ci, _ := initParams["clientInfo"].(map[string]any)
		if ci["name"] != "whitehole-desktop" {
			t.Fatalf("expected clientInfo.name == %q, got %#v", "whitehole-desktop", ci)
		}

		if expectStandard {
			sp, ok := newParams["systemPrompt"].(map[string]any)
			if !ok {
				t.Fatalf("expected standard top-level systemPrompt in session/new, got %#v", newParams)
			}
			if sp["mode"] != "append" {
				t.Fatalf("expected systemPrompt.mode == %q, got %#v", "append", sp)
			}
			content, _ := sp["content"].([]any)
			if len(content) != 1 {
				t.Fatalf("expected 1 content block in systemPrompt, got %#v", sp["content"])
			}
			blk, _ := content[0].(map[string]any)
			if blk["type"] != "text" || blk["text"] != "Whitehole standing instructions" {
				t.Fatalf("unexpected systemPrompt content block: %#v", blk)
			}
			if _, hasMeta := newParams["_meta"]; hasMeta {
				t.Fatalf("did not expect _meta.antigravity.systemPrompt when standard capability negotiated: %#v", newParams["_meta"])
			}
		} else {
			if _, hasStd := newParams["systemPrompt"]; hasStd {
				t.Fatalf("did not expect standard systemPrompt when capability absent: %#v", newParams["systemPrompt"])
			}
			meta, _ := newParams["_meta"].(map[string]any)
			agMeta, _ := meta["antigravity"].(map[string]any)
			spMeta, _ := agMeta["systemPrompt"].(map[string]any)
			if spMeta["append"] != "Whitehole standing instructions" {
				t.Fatalf("expected fallback _meta.antigravity.systemPrompt.append, got %#v", newParams)
			}
		}
	}

	t.Run("negotiates_standard_sessionCapabilities_systemPrompt", func(t *testing.T) {
		runCase(t, map[string]any{
			"sessionCapabilities": map[string]any{
				"systemPrompt": true,
			},
		}, true)
	})

	t.Run("falls_back_to_meta_when_capability_absent", func(t *testing.T) {
		runCase(t, map[string]any{}, false)
	})
}
