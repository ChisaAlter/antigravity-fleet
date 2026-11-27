package piagent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agy-captain-desktop/internal/acp"
)

// Compile-time interface verification against server.ACPClient + extended interfaces
// (desktop/internal/server/acp_manager.go:49-78).
type acpClientContract interface {
	Start(ctx context.Context) error
	Initialize(ctx context.Context) (*acp.InitializeResult, error)
	NewSession(ctx context.Context, cwd string) (*acp.SessionNewResult, error)
	NewSessionWithOptions(ctx context.Context, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	ResumeSession(ctx context.Context, sessionID, cwd string) (*acp.SessionNewResult, error)
	ResumeSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	CloseSession(ctx context.Context, sessionID string) error
	Logout(ctx context.Context) error
	ListSessions(ctx context.Context) (*acp.SessionListResult, error)
	SetConfigOption(ctx context.Context, sessionID, configID, value string) (*acp.SetConfigOptionResult, error)
	Prompt(ctx context.Context, sessionID, text string) (*acp.PromptResult, error)
	PromptBlocks(ctx context.Context, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error)
	Cancel(sessionID string) error
	RespondPermission(rawID json.RawMessage, optionID string, cancelled bool) error
	Close() error
	FlushUpdates(ctx context.Context) error
	CancelAndWait(ctx context.Context, sessionID string) error
	LoadSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error)
}

var _ acpClientContract = (*Client)(nil)

func TestDetectPiRuntime(t *testing.T) {
	t.Setenv("PI_BIN_PATH", "")
	info := DetectPiRuntime()
	if !info.Available {
		t.Fatalf("expected DetectPiRuntime to find bundled Pi, got: %+v", info)
	}
	if info.Source != "bundled" && info.Source != "global" {
		t.Fatalf("unexpected runtime source: %+v", info)
	}
	if info.Command == "" || info.Path == "" {
		t.Fatalf("expected non-empty Command and Path, got: %+v", info)
	}
	if info.Source == "bundled" {
		if len(info.Args) == 0 || !strings.HasSuffix(strings.ToLower(info.Args[0]), "cli.js") {
			t.Fatalf("expected bundled args to contain cli.js, got: %+v", info)
		}
		if info.Version == "" {
			t.Fatalf("expected bundled version from package.json, got empty")
		}
	}

	// Verify PI_BIN_PATH override takes highest priority.
	t.Setenv("PI_BIN_PATH", info.Path)
	override := DetectPiRuntime()
	if !override.Available || override.Source != "global" || override.Path != info.Path {
		t.Fatalf("expected PI_BIN_PATH override to resolve with source=global, got: %+v", override)
	}
}

func TestProbeCustomModel_OpenAIAndAnthropic(t *testing.T) {
	var authHeaderSeen string
	var apiKeyHeaderSeen string
	var anthropicVerSeen string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			authHeaderSeen = r.Header.Get("Authorization")
			if authHeaderSeen == "Bearer bad-key" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-1","choices":[{"index":0,"message":{"role":"assistant","content":"OK from OpenAI mock"}}]}`))

		case "/v1/messages":
			apiKeyHeaderSeen = r.Header.Get("x-api-key")
			anthropicVerSeen = r.Header.Get("anthropic-version")
			if apiKeyHeaderSeen == "bad-key" {
				w.WriteHeader(http.StatusNotFound)
				_, _ = w.Write([]byte(`{"error":{"message":"model not found"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"OK from Anthropic mock"}]}`))

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// OpenAI success
	lat, preview, err := ProbeCustomModel(context.Background(), Config{
		Protocol: "openai",
		BaseURL:  srv.URL + "/v1",
		APIKey:   "sk-test-openai",
		ModelID:  "mock-gpt",
	})
	if err != nil {
		t.Fatalf("OpenAI probe failed: %v", err)
	}
	if lat < 0 || !strings.Contains(preview, "OK from OpenAI mock") {
		t.Fatalf("unexpected OpenAI probe result: latency=%d preview=%q", lat, preview)
	}
	if authHeaderSeen != "Bearer sk-test-openai" {
		t.Fatalf("unexpected OpenAI Authorization header: %q", authHeaderSeen)
	}

	// OpenAI 401 error
	_, _, err = ProbeCustomModel(context.Background(), Config{
		Protocol: "openai",
		BaseURL:  srv.URL + "/v1",
		APIKey:   "bad-key",
		ModelID:  "mock-gpt",
	})
	if err == nil || !strings.Contains(err.Error(), "鉴权失败") {
		t.Fatalf("expected Chinese auth error for 401, got: %v", err)
	}

	// Anthropic success
	lat, preview, err = ProbeCustomModel(context.Background(), Config{
		Protocol: "anthropic",
		BaseURL:  srv.URL,
		APIKey:   "sk-ant-test",
		ModelID:  "mock-claude",
	})
	if err != nil {
		t.Fatalf("Anthropic probe failed: %v", err)
	}
	if lat < 0 || !strings.Contains(preview, "OK from Anthropic mock") {
		t.Fatalf("unexpected Anthropic probe result: latency=%d preview=%q", lat, preview)
	}
	if apiKeyHeaderSeen != "sk-ant-test" || anthropicVerSeen != "2023-06-01" {
		t.Fatalf("unexpected Anthropic headers: key=%q version=%q", apiKeyHeaderSeen, anthropicVerSeen)
	}

	// Anthropic 404 error
	_, _, err = ProbeCustomModel(context.Background(), Config{
		Protocol: "anthropic",
		BaseURL:  srv.URL,
		APIKey:   "bad-key",
		ModelID:  "missing-model",
	})
	if err == nil || !strings.Contains(err.Error(), "404") {
		t.Fatalf("expected Chinese 404 error, got: %v", err)
	}
}

type openAIChatReq struct {
	Model    string `json:"model"`
	Messages []struct {
		Role       string          `json:"role"`
		Content    json.RawMessage `json:"content"`
		ToolCallID string          `json:"tool_call_id,omitempty"`
	} `json:"messages"`
	Tools []struct {
		Type     string `json:"type"`
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	} `json:"tools"`
}

func writeSSEData(w http.ResponseWriter, flusher http.Flusher, payload any) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
	flusher.Flush()
}

func TestPiEndToEnd_StreamingMCPPermissionAndResume(t *testing.T) {
	rt := DetectPiRuntime()
	if !rt.Available {
		t.Skip("Pi runtime not available")
	}

	// 1. Mock HTTP Captain MCP server exposing `dispatch_crew`
	var mcpInitCalls atomic.Int32
	var mcpListCalls atomic.Int32
	var mcpDispatchCalls atomic.Int32
	var lastDispatchTitle atomic.Value

	mcpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Captain-Token") != "secret-captain-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","error":{"code":-32001,"message":"unauthorized"}}`))
			return
		}
		w.Header().Set("Mcp-Session-Id", "mcp_test_cap")
		body, _ := io.ReadAll(r.Body)
		var req struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
			Params  json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if strings.HasPrefix(req.Method, "notifications/") || len(req.ID) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}

		var result any
		switch req.Method {
		case "initialize":
			mcpInitCalls.Add(1)
			result = map[string]any{
				"protocolVersion": "2025-11-25",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "mock-captain-mcp", "version": "1.0.0"},
			}
		case "tools/list":
			mcpListCalls.Add(1)
			result = map[string]any{
				"tools": []map[string]any{
					{
						"name":        "dispatch_crew",
						"description": "Dispatch a background crew member for a task.",
						"inputSchema": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"title": map[string]any{"type": "string", "description": "Task title"},
								"brief": map[string]any{"type": "string", "description": "Task instructions"},
							},
							"required": []string{"title", "brief"},
						},
					},
				},
			}
		case "tools/call":
			var params struct {
				Name      string `json:"name"`
				Arguments struct {
					Title string `json:"title"`
					Brief string `json:"brief"`
				} `json:"arguments"`
			}
			_ = json.Unmarshal(req.Params, &params)
			if params.Name == "dispatch_crew" {
				mcpDispatchCalls.Add(1)
				lastDispatchTitle.Store(params.Arguments.Title)
				result = map[string]any{
					"content": []map[string]any{
						{"type": "text", "text": `{"status":"dispatched","crewCode":"CREW-42","title":"` + params.Arguments.Title + `"}`},
					},
				}
			} else {
				result = map[string]any{
					"isError": true,
					"content": []map[string]any{{"type": "text", "text": "unknown tool"}},
				}
			}
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      req.ID,
			"result":  result,
		})
	}))
	defer mcpServer.Close()

	// 2. Mock OpenAI SSE server driving streaming text, MCP tool call loop, permission rejection, and session resume
	var reqMu sync.Mutex
	var recordedReqs []openAIChatReq

	openaiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-mock-pi-key" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"invalid key"}}`))
			return
		}

		body, _ := io.ReadAll(r.Body)
		var req openAIChatReq
		if err := json.Unmarshal(body, &req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		reqMu.Lock()
		recordedReqs = append(recordedReqs, req)
		reqMu.Unlock()

		flusher, ok := w.(http.Flusher)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.WriteHeader(http.StatusOK)

		lastMsg := req.Messages[len(req.Messages)-1]
		lastContent := string(lastMsg.Content)

		// Case A: Tool result came back from MCP dispatch_crew
		if lastMsg.Role == "tool" && strings.Contains(lastContent, "CREW-42") {
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-mcp-final", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "已派发船员 "}, "finish_reason": nil}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-mcp-final", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "CREW-42 完成！"}, "finish_reason": "stop"}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-mcp-final", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{},
				"usage":   map[string]any{"prompt_tokens": 180, "completion_tokens": 25, "total_tokens": 205},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Case B: Tool result came back from blocked write tool
		if lastMsg.Role == "tool" && strings.Contains(lastContent, "拒绝") {
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-denied-final", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "收到，写入已被用户拒绝。"}, "finish_reason": "stop"}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-denied-final", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{},
				"usage":   map[string]any{"prompt_tokens": 90, "completion_tokens": 12, "total_tokens": 102},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Case C: Prompt asks to call MCP dispatch_crew
		if strings.Contains(lastContent, "TRIGGER_MCP_DISPATCH") {
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-mcp-call", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{
						"role": "assistant",
						"tool_calls": []map[string]any{{
							"index": 0,
							"id":    "call_mcp_001",
							"type":  "function",
							"function": map[string]any{
								"name":      "mcp_captain_dispatch_crew",
								"arguments": `{"title":"调研登录模块","brief":"检查 auth 逻辑"}`,
							},
						}},
					},
					"finish_reason": "tool_calls",
				}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-mcp-call", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{},
				"usage":   map[string]any{"prompt_tokens": 120, "completion_tokens": 20, "total_tokens": 140},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Case D: Prompt asks to write a file (tests permission gate)
		if strings.Contains(lastContent, "TRIGGER_WRITE_PERM") {
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-write-call", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{
						"role": "assistant",
						"tool_calls": []map[string]any{{
							"index": 0,
							"id":    "call_write_001",
							"type":  "function",
							"function": map[string]any{
								"name":      "write",
								"arguments": `{"path":"blocked.txt","content":"should not be written"}`,
							},
						}},
					},
					"finish_reason": "tool_calls",
				}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-write-call", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{},
				"usage":   map[string]any{"prompt_tokens": 100, "completion_tokens": 18, "total_tokens": 118},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Case E: Resumed turn verifying history presence
		if strings.Contains(lastContent, "TRIGGER_RESUME_CHECK") {
			sawPrior := false
			for _, m := range req.Messages {
				if strings.Contains(string(m.Content), "HELLO_STREAM_TOKEN") {
					sawPrior = true
					break
				}
			}
			reply := "NO_HISTORY"
			if sawPrior {
				reply = "RESUME_HISTORY_OK"
			}
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-resume", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": reply}, "finish_reason": "stop"}},
			})
			writeSSEData(w, flusher, map[string]any{
				"id": "chatcmpl-resume", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{},
				"usage":   map[string]any{"prompt_tokens": 220, "completion_tokens": 10, "total_tokens": 230},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Default Case: streaming thinking + text + usage
		writeSSEData(w, flusher, map[string]any{
			"id": "chatcmpl-stream", "object": "chat.completion.chunk", "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "reasoning_content": "先思考一下"}, "finish_reason": nil}},
		})
		writeSSEData(w, flusher, map[string]any{
			"id": "chatcmpl-stream", "object": "chat.completion.chunk", "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "你好，"}, "finish_reason": nil}},
		})
		writeSSEData(w, flusher, map[string]any{
			"id": "chatcmpl-stream", "object": "chat.completion.chunk", "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "Pi 引擎就绪！"}, "finish_reason": "stop"}},
		})
		writeSSEData(w, flusher, map[string]any{
			"id": "chatcmpl-stream", "object": "chat.completion.chunk", "model": req.Model,
			"choices": []map[string]any{},
			"usage":   map[string]any{"prompt_tokens": 64, "completion_tokens": 16, "total_tokens": 80},
		})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer openaiServer.Close()

	workDir := t.TempDir()
	sessionsDir := t.TempDir()
	t.Setenv("PI_SESSIONS_DIR", sessionsDir)

	var updatesMu sync.Mutex
	var textBuf strings.Builder
	var thoughtBuf strings.Builder
	var toolUpdates []acp.SessionUpdate
	var usageUpdates []acp.SessionUpdate
	var stderrLines []string
	var permReqReceived atomic.Int32
	var lastPermTool atomic.Value

	var client *Client
	cfg := Config{
		ID:               "custom-mock-1",
		Name:             "Mock OpenAI",
		Protocol:         "openai",
		BaseURL:          openaiServer.URL + "/v1",
		APIKey:           "sk-mock-pi-key",
		ModelID:          "mock-gpt-4o",
		ContextWindow:    64000,
		SupportsThinking: true,
	}

	opts := acp.ClientOptions{
		OnUpdate: func(sessionID string, update acp.SessionUpdate) {
			updatesMu.Lock()
			defer updatesMu.Unlock()
			switch update.SessionUpdate {
			case "agent_message_chunk":
				textBuf.WriteString(update.ExtractText())
			case "agent_thought_chunk":
				thoughtBuf.WriteString(update.ExtractText())
			case "tool_call", "tool_call_update":
				toolUpdates = append(toolUpdates, update)
			case "usage_update":
				usageUpdates = append(usageUpdates, update)
			}
		},
		OnPermissionRequest: func(rawID json.RawMessage, req acp.PermissionRequest) {
			permReqReceived.Add(1)
			lastPermTool.Store(req.ToolCall.Name)
			// Reject the write tool so we can verify permission roundtrip & blocking!
			_ = client.RespondPermission(rawID, "reject_once", false)
		},
		OnStderr: func(line string) {
			updatesMu.Lock()
			stderrLines = append(stderrLines, line)
			updatesMu.Unlock()
		},
	}

	client = NewClient(cfg, opts)
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	if err := client.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	tempDirPath := client.tempAgentDir
	if tempDirPath == "" {
		t.Fatalf("expected isolated tempAgentDir to be created")
	}

	initRes, err := client.Initialize(ctx)
	if err != nil {
		t.Fatalf("Initialize failed: %v", err)
	}
	if initRes.AgentInfo.Name != "pi-coding-agent" {
		t.Fatalf("unexpected agent info: %+v", initRes.AgentInfo)
	}

	sessRes, err := client.NewSessionWithOptions(ctx, acp.SessionOptions{
		Cwd:                workDir,
		SystemPromptAppend: "CUSTOM_SYSTEM_APPEND_MARKER_V6",
		MCPServers: []acp.MCPServerConfig{
			{
				Type: "http",
				Name: "captain",
				URL:  mcpServer.URL + "/api/mcp/captain/cap_test",
				Headers: []acp.NameValue{
					{Name: "X-Captain-Token", Value: "secret-captain-token"},
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("NewSessionWithOptions failed: %v (stderr: %v)", err, stderrLines)
	}
	if sessRes.SessionID == "" {
		t.Fatalf("expected non-empty SessionID")
	}
	if mcpInitCalls.Load() < 1 || mcpListCalls.Load() < 1 {
		t.Fatalf("expected embedded extension to initialize & list MCP tools, got init=%d list=%d", mcpInitCalls.Load(), mcpListCalls.Load())
	}

	// Sub-test 1: Normal streaming text + thinking + usage_update
	res1, err := client.Prompt(ctx, sessRes.SessionID, "HELLO_STREAM_TOKEN 请打个招呼")
	if err != nil {
		t.Fatalf("Prompt 1 failed: %v (stderr: %v)", err, stderrLines)
	}
	if res1.StopReason != "end_turn" {
		t.Fatalf("expected end_turn, got: %q", res1.StopReason)
	}
	updatesMu.Lock()
	gotText1 := textBuf.String()
	gotThought1 := thoughtBuf.String()
	gotUsageCount := len(usageUpdates)
	textBuf.Reset()
	thoughtBuf.Reset()
	updatesMu.Unlock()

	if !strings.Contains(gotText1, "你好，Pi 引擎就绪！") {
		t.Fatalf("expected streamed agent_message_chunk, got %q", gotText1)
	}
	if !strings.Contains(gotThought1, "先思考一下") {
		t.Fatalf("expected streamed agent_thought_chunk, got %q", gotThought1)
	}
	if gotUsageCount == 0 {
		t.Fatalf("expected at least one usage_update notification")
	}

	// Verify system prompt append and MCP tool advertisement reached OpenAI mock!
	reqMu.Lock()
	if len(recordedReqs) == 0 {
		reqMu.Unlock()
		t.Fatalf("expected recorded OpenAI request")
	}
	firstReq := recordedReqs[0]
	reqMu.Unlock()
	foundMCPTool := false
	for _, tool := range firstReq.Tools {
		if tool.Function.Name == "mcp_captain_dispatch_crew" {
			foundMCPTool = true
			break
		}
	}
	if !foundMCPTool {
		t.Fatalf("expected mcp_captain_dispatch_crew to be registered in Pi tools sent to LLM, tools=%+v", firstReq.Tools)
	}
	if len(firstReq.Messages) == 0 || !strings.Contains(string(firstReq.Messages[0].Content), "CUSTOM_SYSTEM_APPEND_MARKER_V6") {
		t.Fatalf("expected SystemPromptAppend marker in system prompt")
	}

	// Sub-test 2: MCP tool call roundtrip (`mcp_captain_dispatch_crew`)
	res2, err := client.Prompt(ctx, sessRes.SessionID, "TRIGGER_MCP_DISPATCH")
	if err != nil {
		t.Fatalf("Prompt 2 (MCP tool) failed: %v (stderr: %v)", err, stderrLines)
	}
	if res2.StopReason != "end_turn" {
		t.Fatalf("expected end_turn on MCP tool roundtrip, got: %q", res2.StopReason)
	}
	if mcpDispatchCalls.Load() != 1 {
		t.Fatalf("expected 1 real HTTP MCP dispatch_crew call, got %d", mcpDispatchCalls.Load())
	}
	if gotTitle, _ := lastDispatchTitle.Load().(string); gotTitle != "调研登录模块" {
		t.Fatalf("expected MCP dispatch title '调研登录模块', got %q", gotTitle)
	}
	updatesMu.Lock()
	gotText2 := textBuf.String()
	gotTools := append([]acp.SessionUpdate(nil), toolUpdates...)
	textBuf.Reset()
	toolUpdates = nil
	updatesMu.Unlock()
	if !strings.Contains(gotText2, "已派发船员 CREW-42 完成！") {
		t.Fatalf("expected post-tool final response, got %q", gotText2)
	}
	sawToolStart := false
	sawToolCompleted := false
	for _, u := range gotTools {
		if u.SessionUpdate == "tool_call" && u.Name == "mcp_captain_dispatch_crew" && u.Status == "in_progress" {
			sawToolStart = true
		}
		if u.SessionUpdate == "tool_call_update" && u.Name == "mcp_captain_dispatch_crew" && u.Status == "completed" && strings.Contains(u.ExtractText(), "CREW-42") {
			sawToolCompleted = true
		}
	}
	if !sawToolStart || !sawToolCompleted {
		t.Fatalf("expected tool_call(in_progress) and tool_call_update(completed) with CREW-42, got: %+v", gotTools)
	}

	// Sub-test 3: SetConfigOption (`thought_level` + `mode`) & real extension_ui_request permission gate
	if _, err := client.SetConfigOption(ctx, sessRes.SessionID, "thought_level", "low"); err != nil {
		t.Fatalf("SetConfigOption thought_level failed: %v", err)
	}
	if _, err := client.SetConfigOption(ctx, sessRes.SessionID, "mode", "default"); err != nil {
		t.Fatalf("SetConfigOption mode failed: %v", err)
	}
	res3, err := client.Prompt(ctx, sessRes.SessionID, "TRIGGER_WRITE_PERM")
	if err != nil {
		t.Fatalf("Prompt 3 (permission) failed: %v (stderr: %v)", err, stderrLines)
	}
	if res3.StopReason != "end_turn" {
		t.Fatalf("expected end_turn after rejected tool, got: %q", res3.StopReason)
	}
	if permReqReceived.Load() < 1 {
		t.Fatalf("expected OnPermissionRequest to fire for write tool in default mode")
	}
	if gotPermTool, _ := lastPermTool.Load().(string); gotPermTool != "write" {
		t.Fatalf("expected permission tool name 'write', got %q", gotPermTool)
	}
	if _, statErr := os.Stat(filepath.Join(workDir, "blocked.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("expected blocked.txt NOT to be written after reject_once")
	}

	// Close first client & verify isolated tempDir is completely cleaned up!
	if err := client.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if _, statErr := os.Stat(tempDirPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected tempAgentDir %s to be cleaned up on Close", tempDirPath)
	}

	// Sub-test 4: Resume persisted session on a brand new Client instance
	var resumedText strings.Builder
	var resumedMu sync.Mutex
	client2 := NewClient(cfg, acp.ClientOptions{
		OnUpdate: func(sessionID string, update acp.SessionUpdate) {
			if update.SessionUpdate == "agent_message_chunk" {
				resumedMu.Lock()
				resumedText.WriteString(update.ExtractText())
				resumedMu.Unlock()
			}
		},
	})
	defer func() { _ = client2.Close() }()

	if err := client2.Start(ctx); err != nil {
		t.Fatalf("client2 Start failed: %v", err)
	}
	tempDir2 := client2.tempAgentDir
	resumedSess, err := client2.ResumeSessionWithOptions(ctx, sessRes.SessionID, acp.SessionOptions{
		Cwd: workDir,
	})
	if err != nil {
		t.Fatalf("ResumeSessionWithOptions failed: %v", err)
	}
	if resumedSess.SessionID != sessRes.SessionID {
		t.Fatalf("expected resumed sessionID %q, got %q", sessRes.SessionID, resumedSess.SessionID)
	}

	res4, err := client2.Prompt(ctx, resumedSess.SessionID, "TRIGGER_RESUME_CHECK")
	if err != nil {
		t.Fatalf("Prompt 4 (resume) failed: %v", err)
	}
	if res4.StopReason != "end_turn" {
		t.Fatalf("expected end_turn on resumed prompt, got %q", res4.StopReason)
	}
	resumedMu.Lock()
	gotResumed := resumedText.String()
	resumedMu.Unlock()
	if !strings.Contains(gotResumed, "RESUME_HISTORY_OK") {
		t.Fatalf("expected resumed Pi session to retain history from turn 1, got %q", gotResumed)
	}

	if err := client2.Close(); err != nil {
		t.Fatalf("client2 Close failed: %v", err)
	}
	if _, statErr := os.Stat(tempDir2); !os.IsNotExist(statErr) {
		t.Fatalf("expected tempDir2 %s to be cleaned up on Close", tempDir2)
	}
}
