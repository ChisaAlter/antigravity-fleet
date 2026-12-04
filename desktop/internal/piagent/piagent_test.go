package piagent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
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
	if hostWithBin := DetectPiHostRuntime(); hostWithBin.Available {
		t.Fatalf("expected DetectPiHostRuntime disabled when PI_BIN_PATH is set, got: %+v", hostWithBin)
	}

	t.Setenv("PI_BIN_PATH", "")
	t.Setenv("PI_HOST_DISABLED", "1")
	if hostDisabled := DetectPiHostRuntime(); hostDisabled.Available {
		t.Fatalf("expected DetectPiHostRuntime disabled when PI_HOST_DISABLED=1, got: %+v", hostDisabled)
	}
	t.Setenv("PI_HOST_DISABLED", "")
	hostInfo := DetectPiHostRuntime()
	if !hostInfo.Available || (hostInfo.Source != "bundled-host" && hostInfo.Source != "source-host") {
		t.Fatalf("expected DetectPiHostRuntime to detect host runtime, got: %+v", hostInfo)
	}
}

func TestProbeCustomModel_OpenAIAndAnthropic(t *testing.T) {
	var authHeaderSeen string
	var apiKeyHeaderSeen string
	var anthropicVerSeen string
	var openAIAcceptSeen string
	var anthropicAcceptSeen string
	var openAIReqBody map[string]any
	var anthropicReqBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		switch r.URL.Path {
		case "/v1/chat/completions":
			authHeaderSeen = r.Header.Get("Authorization")
			openAIAcceptSeen = r.Header.Get("Accept")
			_ = json.Unmarshal(body, &openAIReqBody)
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
			anthropicAcceptSeen = r.Header.Get("Accept")
			_ = json.Unmarshal(body, &anthropicReqBody)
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

	// OpenAI non-streaming JSON fallback success + streaming request verification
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
	if openAIAcceptSeen != "text/event-stream, application/json" {
		t.Fatalf("unexpected OpenAI Accept header: %q", openAIAcceptSeen)
	}
	if streamVal, _ := openAIReqBody["stream"].(bool); !streamVal {
		t.Fatalf("expected OpenAI probe payload stream=true, got: %+v", openAIReqBody)
	}
	if maxTok, _ := openAIReqBody["max_tokens"].(float64); maxTok != 64 {
		t.Fatalf("expected OpenAI probe payload max_tokens=64, got: %+v", openAIReqBody)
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

	// Anthropic non-streaming JSON fallback success + streaming request verification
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
	if anthropicAcceptSeen != "text/event-stream, application/json" {
		t.Fatalf("unexpected Anthropic Accept header: %q", anthropicAcceptSeen)
	}
	if streamVal, _ := anthropicReqBody["stream"].(bool); !streamVal {
		t.Fatalf("expected Anthropic probe payload stream=true, got: %+v", anthropicReqBody)
	}
	if maxTok, _ := anthropicReqBody["max_tokens"].(float64); maxTok != 64 {
		t.Fatalf("expected Anthropic probe payload max_tokens=64, got: %+v", anthropicReqBody)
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

func TestProbeCustomModel_OpenAIStreamingAndEmptyRejection(t *testing.T) {
	const expectedEmptyErr = "模型接口返回流式空响应（HTTP 200 但无有效输出内容），当前通道在流式模式下不可用"

	cases := []struct {
		name        string
		handler     http.HandlerFunc
		wantPreview string
		wantErrPart string
		timeout     time.Duration
	}{
		{
			name: "sse_normal_text",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"id":      "c1",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "Hello"}}},
				})
				writeSSEData(w, flusher, map[string]any{
					"id":      "c1",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": " stream OK"}, "finish_reason": "stop"}},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantPreview: "Hello stream OK",
		},
		{
			name: "sse_reasoning_only_string_and_field_fallback",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"id":      "c2",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "reasoning_content": "先思考"}}},
				})
				writeSSEData(w, flusher, map[string]any{
					"id":      "c2",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"reasoning": "再总结"}, "finish_reason": "stop"}},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantPreview: "先思考再总结",
		},
		{
			name: "sse_reasoning_segmented_array",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"id": "c3",
					"choices": []map[string]any{{
						"index": 0,
						"delta": map[string]any{
							"reasoning": []map[string]any{
								{"type": "reasoning", "text": "part-1 "},
								{"type": "reasoning", "text": "part-2"},
							},
						},
					}},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantPreview: "part-1 part-2",
		},
		{
			name: "sse_empty_delta_false_positive_blocked",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"id":      "c-empty",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": ""}}},
				})
				writeSSEData(w, flusher, map[string]any{
					"id":      "c-empty",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{}, "finish_reason": "stop"}},
					"usage":   map[string]any{"completion_tokens": 1},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "sse_whitespace_only_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"id":      "c-ws",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "  \n\t "}, "finish_reason": "stop"}},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "sse_embedded_error_under_http_200",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeSSEData(w, flusher, map[string]any{
					"error": map[string]any{
						"message": "upstream gateway stream failed",
						"type":    "server_error",
					},
				})
			},
			wantErrPart: "upstream gateway stream failed",
		},
		{
			name: "sse_early_convergence_without_waiting_eof",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				longText := strings.Repeat("A", 140)
				writeSSEData(w, flusher, map[string]any{
					"id":      "c-long",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": longText}}},
				})
				// Keep connection open until client closes body early.
				<-r.Context().Done()
			},
			wantPreview: strings.Repeat("A", 120) + "...",
			timeout:     2 * time.Second,
		},
		{
			name: "sse_body_even_with_json_content_type",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "application/json")
				writeSSEData(w, flusher, map[string]any{
					"id":      "c-ct",
					"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "SSE with JSON header"}}},
				})
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
				flusher.Flush()
			},
			wantPreview: "SSE with JSON header",
		},
		{
			name: "non_streaming_json_empty_content_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"c-json-empty","choices":[{"index":0,"message":{"role":"assistant","content":""},"finish_reason":"stop"}]}`))
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "non_streaming_json_empty_choices_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"c-json-nochoice","choices":[]}`))
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "timeout_while_streaming",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				w.WriteHeader(http.StatusOK)
				w.(http.Flusher).Flush()
				select {
				case <-time.After(1 * time.Second):
				case <-r.Context().Done():
				}
			},
			wantErrPart: "超时",
			timeout:     120 * time.Millisecond,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()

			ctx := context.Background()
			if tc.timeout > 0 {
				var cancel context.CancelFunc
				ctx, cancel = context.WithTimeout(ctx, tc.timeout)
				defer cancel()
			}

			_, preview, err := ProbeCustomModel(ctx, Config{
				Protocol: "openai",
				BaseURL:  srv.URL + "/v1",
				APIKey:   "sk-test",
				ModelID:  "mock-model",
			})
			if tc.wantErrPart != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErrPart) {
					t.Fatalf("expected error containing %q, got preview=%q err=%v", tc.wantErrPart, preview, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected probe error: %v", err)
			}
			if preview != tc.wantPreview {
				t.Fatalf("expected preview %q, got %q", tc.wantPreview, preview)
			}
		})
	}
}

func TestProbeCustomModel_AnthropicStreamingAndEmptyRejection(t *testing.T) {
	const expectedEmptyErr = "模型接口返回流式空响应（HTTP 200 但无有效输出内容），当前通道在流式模式下不可用"

	writeNamedSSE := func(w http.ResponseWriter, flusher http.Flusher, event string, payload any) {
		b, _ := json.Marshal(payload)
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event, b)
		flusher.Flush()
	}

	cases := []struct {
		name        string
		handler     http.HandlerFunc
		wantPreview string
		wantErrPart string
	}{
		{
			name: "sse_content_block_start_and_delta_text",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeNamedSSE(w, flusher, "message_start", map[string]any{
					"type":    "message_start",
					"message": map[string]any{"id": "msg_1", "content": []any{}},
				})
				writeNamedSSE(w, flusher, "content_block_start", map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "text", "text": "Anthropic "},
				})
				writeNamedSSE(w, flusher, "content_block_delta", map[string]any{
					"type":  "content_block_delta",
					"index": 0,
					"delta": map[string]any{"type": "text_delta", "text": "SSE OK"},
				})
				writeNamedSSE(w, flusher, "message_stop", map[string]any{"type": "message_stop"})
			},
			wantPreview: "Anthropic SSE OK",
		},
		{
			name: "sse_thinking_only",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeNamedSSE(w, flusher, "content_block_start", map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "thinking", "thinking": "Thinking: "},
				})
				writeNamedSSE(w, flusher, "content_block_delta", map[string]any{
					"type":  "content_block_delta",
					"index": 0,
					"delta": map[string]any{"type": "thinking_delta", "thinking": "ready"},
				})
				writeNamedSSE(w, flusher, "message_stop", map[string]any{"type": "message_stop"})
			},
			wantPreview: "Thinking: ready",
		},
		{
			name: "sse_empty_events_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeNamedSSE(w, flusher, "message_start", map[string]any{
					"type":    "message_start",
					"message": map[string]any{"id": "msg_empty", "content": []any{}},
				})
				writeNamedSSE(w, flusher, "content_block_start", map[string]any{
					"type":          "content_block_start",
					"index":         0,
					"content_block": map[string]any{"type": "text", "text": ""},
				})
				writeNamedSSE(w, flusher, "content_block_stop", map[string]any{"type": "content_block_stop", "index": 0})
				writeNamedSSE(w, flusher, "message_delta", map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": "end_turn"}})
				writeNamedSSE(w, flusher, "message_stop", map[string]any{"type": "message_stop"})
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "non_streaming_empty_content_array_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"msg_empty_arr","type":"message","role":"assistant","content":[]}`))
			},
			wantErrPart: expectedEmptyErr,
		},
		{
			name: "sse_error_event_rejected",
			handler: func(w http.ResponseWriter, r *http.Request) {
				flusher := w.(http.Flusher)
				w.Header().Set("Content-Type", "text/event-stream")
				writeNamedSSE(w, flusher, "error", map[string]any{
					"type": "error",
					"error": map[string]any{
						"type":    "overloaded_error",
						"message": "Overloaded on stream",
					},
				})
			},
			wantErrPart: "Overloaded on stream",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(tc.handler)
			defer srv.Close()

			_, preview, err := ProbeCustomModel(context.Background(), Config{
				Protocol: "anthropic",
				BaseURL:  srv.URL,
				APIKey:   "sk-ant-test",
				ModelID:  "mock-claude",
			})
			if tc.wantErrPart != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErrPart) {
					t.Fatalf("expected error containing %q, got preview=%q err=%v", tc.wantErrPart, preview, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected probe error: %v", err)
			}
			if preview != tc.wantPreview {
				t.Fatalf("expected preview %q, got %q", tc.wantPreview, preview)
			}
		})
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
	defer func() {
		_ = client.Close()
		_ = ShutdownSharedHost()
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	if err := client.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if client.useHost && client.tempAgentDir != "" {
		t.Fatalf("expected zero tempAgentDir in host mode, got %q", client.tempAgentDir)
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
	firstHostPID := client.HostPID()
	if client.useHost && firstHostPID <= 0 {
		t.Fatalf("expected non-zero shared Host PID after NewSessionWithOptions")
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

	// Close first client (session disposed while shared Host remains alive).
	if err := client.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	// Sub-test 4: Resume persisted session on a brand new Client instance sharing the same Host PID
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
	resumedSess, err := client2.ResumeSessionWithOptions(ctx, sessRes.SessionID, acp.SessionOptions{
		Cwd: workDir,
	})
	if err != nil {
		t.Fatalf("ResumeSessionWithOptions failed: %v", err)
	}
	if resumedSess.SessionID != sessRes.SessionID {
		t.Fatalf("expected resumed sessionID %q, got %q", sessRes.SessionID, resumedSess.SessionID)
	}
	if client.useHost && client2.HostPID() != firstHostPID {
		t.Fatalf("expected client2 to reuse shared Host PID %d, got %d", firstHostPID, client2.HostPID())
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
}

func TestHostMultiSessionIsolationAndReuse(t *testing.T) {
	t.Setenv("PI_BIN_PATH", "")
	t.Setenv("PI_HOST_DISABLED", "")

	hostInfo := DetectPiHostRuntime()
	if !hostInfo.Available {
		t.Fatalf("expected Pi Host runtime to be available, got %+v", hostInfo)
	}

	host := NewHost()
	defer func() { _ = host.Close() }()

	makeMCP := func(toolName string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req struct {
				JSONRPC string          `json:"jsonrpc"`
				ID      json.RawMessage `json:"id"`
				Method  string          `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			var res map[string]any
			switch req.Method {
			case "initialize":
				res = map[string]any{"protocolVersion": "2025-11-25", "capabilities": map[string]any{}, "serverInfo": map[string]any{"name": "mock", "version": "1.0"}}
			case "tools/list":
				res = map[string]any{
					"tools": []map[string]any{
						{"name": toolName, "description": "isolated tool", "inputSchema": map[string]any{"type": "object", "properties": map[string]any{}}},
					},
				}
			default:
				res = map[string]any{"content": []map[string]any{{"type": "text", "text": "ok"}}}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
		}))
	}

	mcpAlpha := makeMCP("alpha_tool")
	defer mcpAlpha.Close()
	mcpBeta := makeMCP("beta_tool")
	defer mcpBeta.Close()
	mcpDelta := makeMCP("delta_tool")
	defer mcpDelta.Close()

	var authMu sync.Mutex
	seenToolsByKey := make(map[string][]string)

	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		auth := r.Header.Get("Authorization")
		body, _ := io.ReadAll(r.Body)
		var req openAIChatReq
		_ = json.Unmarshal(body, &req)

		var toolNames []string
		for _, tool := range req.Tools {
			toolNames = append(toolNames, tool.Function.Name)
		}
		authMu.Lock()
		seenToolsByKey[auth] = toolNames
		authMu.Unlock()

		flusher := w.(http.Flusher)
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)

		lastMsg := req.Messages[len(req.Messages)-1]
		lastContent := string(lastMsg.Content)

		// If write tool attempt was blocked by permission/plan hook, respond with the blocker text echoed.
		if lastMsg.Role == "tool" {
			reply := "TOOL_RESULT:" + truncatePreview(lastContent, 80)
			writeSSEData(w, flusher, map[string]any{
				"id": "cmp-tool", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": reply}, "finish_reason": "stop"}},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		if strings.Contains(lastContent, "ATTEMPT_WRITE") {
			writeSSEData(w, flusher, map[string]any{
				"id": "cmp-w", "object": "chat.completion.chunk", "model": req.Model,
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{
						"role": "assistant",
						"tool_calls": []map[string]any{{
							"index":    0,
							"id":       "call_w_" + auth,
							"type":     "function",
							"function": map[string]any{"name": "write", "arguments": `{"path":"blocked.txt","content":"nope"}`},
						}},
					},
					"finish_reason": "tool_calls",
				}},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		writeSSEData(w, flusher, map[string]any{
			"id": "cmp-ok", "object": "chat.completion.chunk", "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": map[string]any{"role": "assistant", "content": "ECHO_" + auth}, "finish_reason": "stop"}},
		})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer mockLLM.Close()

	sessionsRoot := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	type spec struct {
		name      string
		apiKey    string
		mode      string
		prompt    string
		mcpURL    string
		mcpName   string
		expectSub string
		wantTool  string
		banTool   string
	}
	specs := []spec{
		{name: "alpha", apiKey: "sk-alpha", mode: "auto", prompt: "PING_ALPHA", mcpURL: mcpAlpha.URL, mcpName: "svc1", expectSub: "ECHO_Bearer sk-alpha", wantTool: "mcp_svc1_alpha_tool", banTool: "mcp_svc2_beta_tool"},
		{name: "beta", apiKey: "sk-beta", mode: "plan", prompt: "ATTEMPT_WRITE", mcpURL: mcpBeta.URL, mcpName: "svc2", expectSub: "只读计划模式", wantTool: "mcp_svc2_beta_tool", banTool: "mcp_svc1_alpha_tool"},
		{name: "gamma", apiKey: "sk-gamma", mode: "default", prompt: "ATTEMPT_WRITE", expectSub: "拒绝", banTool: "mcp_svc1_alpha_tool"},
		{name: "delta", apiKey: "sk-delta", mode: "auto", prompt: "PING_DELTA", mcpURL: mcpDelta.URL, mcpName: "svc4", expectSub: "ECHO_Bearer sk-delta", wantTool: "mcp_svc4_delta_tool", banTool: "mcp_svc2_beta_tool"},
	}

	var permCount atomic.Int32
	results := make([]string, len(specs))
	pids := make([]int, len(specs))
	errs := make([]error, len(specs))

	tStart := time.Now()
	var wg sync.WaitGroup
	for i, sp := range specs {
		wg.Add(1)
		go func(idx int, s spec) {
			defer wg.Done()
			workDir := filepath.Join(t.TempDir(), s.name)
			_ = os.MkdirAll(workDir, 0o755)

			var textBuf strings.Builder
			var bufMu sync.Mutex
			var cl *Client
			cl = NewClientWithHost(Config{
				ID:          "cm_" + s.name,
				Name:        "Model " + s.name,
				Protocol:    "openai",
				BaseURL:     mockLLM.URL + "/v1",
				APIKey:      s.apiKey,
				ModelID:     "mock-model",
				SessionsDir: sessionsRoot,
			}, acp.ClientOptions{
				OnUpdate: func(_ string, u acp.SessionUpdate) {
					if u.SessionUpdate == "agent_message_chunk" {
						bufMu.Lock()
						textBuf.WriteString(u.ExtractText())
						bufMu.Unlock()
					}
				},
				OnPermissionRequest: func(rawID json.RawMessage, req acp.PermissionRequest) {
					permCount.Add(1)
					_ = cl.RespondPermission(rawID, "reject_once", false)
				},
			}, host)
			defer func() { _ = cl.Close() }()

			if err := cl.Start(ctx); err != nil {
				errs[idx] = fmt.Errorf("%s Start: %w", s.name, err)
				return
			}
			var mcps []acp.MCPServerConfig
			if s.mcpURL != "" {
				mcps = []acp.MCPServerConfig{{Type: "http", Name: s.mcpName, URL: s.mcpURL}}
			}
			sess, err := cl.NewSessionWithOptions(ctx, acp.SessionOptions{
				Cwd:        workDir,
				MCPServers: mcps,
			})
			if err != nil {
				errs[idx] = fmt.Errorf("%s NewSession: %w", s.name, err)
				return
			}
			pids[idx] = cl.HostPID()
			if _, err := cl.SetConfigOption(ctx, sess.SessionID, "mode", s.mode); err != nil {
				errs[idx] = fmt.Errorf("%s SetMode(%s): %w", s.name, s.mode, err)
				return
			}
			if _, err := cl.Prompt(ctx, sess.SessionID, s.prompt); err != nil {
				errs[idx] = fmt.Errorf("%s Prompt: %w", s.name, err)
				return
			}
			bufMu.Lock()
			results[idx] = textBuf.String()
			bufMu.Unlock()
		}(i, sp)
	}
	wg.Wait()
	concElapsed := time.Since(tStart)
	t.Logf("4-concurrent isolated Host sessions finished in %v (PIDs=%v)", concElapsed, pids)

	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent session %s failed: %v", specs[i].name, err)
		}
		if pids[i] <= 0 || pids[i] != pids[0] {
			t.Fatalf("expected all sessions to share 1 Host PID, got %v", pids)
		}
		if !strings.Contains(results[i], specs[i].expectSub) {
			t.Fatalf("session %s expected response containing %q, got %q", specs[i].name, specs[i].expectSub, results[i])
		}
	}
	if permCount.Load() != 1 {
		t.Fatalf("expected exactly 1 permission dialog (gamma default mode), got %d", permCount.Load())
	}

	// Verify per-session API key & MCP tool isolation (no cross-session leakage).
	authMu.Lock()
	for _, s := range specs {
		tools := seenToolsByKey["Bearer "+s.apiKey]
		if len(tools) == 0 {
			authMu.Unlock()
			t.Fatalf("did not observe OpenAI request with key Bearer %s", s.apiKey)
		}
		hasWant := s.wantTool == ""
		for _, tn := range tools {
			if s.wantTool != "" && tn == s.wantTool {
				hasWant = true
			}
			if s.banTool != "" && tn == s.banTool {
				authMu.Unlock()
				t.Fatalf("session %s leaked foreign MCP tool %q in %v", s.name, s.banTool, tools)
			}
		}
		if !hasWant {
			authMu.Unlock()
			t.Fatalf("session %s missing expected MCP tool %q in %v", s.name, s.wantTool, tools)
		}
	}
	authMu.Unlock()

	// Verify Host crash recovery: kill Host PID and verify next Client spawns a new PID transparently.
	oldPID := pids[0]
	proc, err := os.FindProcess(oldPID)
	if err != nil {
		t.Fatalf("FindProcess(%d): %v", oldPID, err)
	}
	if err := proc.Kill(); err != nil {
		t.Fatalf("Kill(%d): %v", oldPID, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for host.PID() != 0 && time.Now().Before(deadline) {
		time.Sleep(15 * time.Millisecond)
	}

	var respBuf strings.Builder
	var respMu sync.Mutex
	recovered := NewClientWithHost(Config{
		ID:          "cm_recovered",
		Name:        "Recovered",
		Protocol:    "openai",
		BaseURL:     mockLLM.URL + "/v1",
		APIKey:      "sk-recovered",
		ModelID:     "mock-model",
		SessionsDir: sessionsRoot,
	}, acp.ClientOptions{
		OnUpdate: func(_ string, u acp.SessionUpdate) {
			if u.SessionUpdate == "agent_message_chunk" {
				respMu.Lock()
				respBuf.WriteString(u.ExtractText())
				respMu.Unlock()
			}
		},
	}, host)
	defer func() { _ = recovered.Close() }()

	if err := recovered.Start(ctx); err != nil {
		t.Fatalf("recovered Start: %v", err)
	}
	rs, err := recovered.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: t.TempDir()})
	if err != nil {
		t.Fatalf("recovered NewSession: %v", err)
	}
	newPID := recovered.HostPID()
	if newPID == 0 || newPID == oldPID {
		t.Fatalf("expected Host crash recovery to launch new PID != %d, got %d", oldPID, newPID)
	}
	if _, err := recovered.Prompt(ctx, rs.SessionID, "PING_AFTER_CRASH"); err != nil {
		t.Fatalf("recovered Prompt: %v", err)
	}
	respMu.Lock()
	gotRec := respBuf.String()
	respMu.Unlock()
	if !strings.Contains(gotRec, "ECHO_Bearer sk-recovered") {
		t.Fatalf("expected ECHO_Bearer sk-recovered after crash recovery, got %q", gotRec)
	}
}

func TestHandleExtensionUIRequestRespectsOptions(t *testing.T) {
	gotCh := make(chan acp.PermissionRequest, 4)
	c := &Client{
		pendingPerm: make(map[string]pendingUIRequest),
		opts: acp.ClientOptions{
			OnPermissionRequest: func(_ json.RawMessage, req acp.PermissionRequest) {
				gotCh <- req
			},
		},
	}

	c.handleExtensionUIRequest([]byte(`{"id":"ui-1","method":"select","title":"__cap_perm__:{\"toolCallId\":\"tc-1\",\"toolName\":\"run_command\",\"input\":{\"command\":\"git reset --hard HEAD\"}}","options":["allow_once","reject_once"]}`))
	var req1 acp.PermissionRequest
	select {
	case req1 = <-gotCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for permission request 1")
	}
	for _, opt := range req1.Options {
		if opt.OptionID == "allow_always" || opt.Kind == "allow_always" {
			t.Fatalf("did not expect allow_always when Pi omitted it, got options=%+v", req1.Options)
		}
	}
	if len(req1.Options) != 2 {
		t.Fatalf("expected 2 options [allow_once, reject_once], got %+v", req1.Options)
	}

	c.handleExtensionUIRequest([]byte(`{"id":"ui-2","method":"select","title":"__cap_perm__:{\"toolCallId\":\"tc-2\",\"toolName\":\"run_command\",\"input\":{\"command\":\"go test ./...\"}}","options":["allow_once","allow_always","reject_once"]}`))
	var req2 acp.PermissionRequest
	select {
	case req2 = <-gotCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for permission request 2")
	}
	if len(req2.Options) != 3 {
		t.Fatalf("expected 3 options when Pi included allow_always, got %+v", req2.Options)
	}
}

func TestPiHostRejectsSessionWhenRequiredMCPFails(t *testing.T) {
	t.Setenv("PI_BIN_PATH", "")
	t.Setenv("PI_HOST_DISABLED", "")

	hostInfo := DetectPiHostRuntime()
	if !hostInfo.Available {
		t.Fatalf("expected Pi Host runtime to be available, got %+v", hostInfo)
	}

	// Failing required MCP endpoint (HTTP 500) must fail session creation instead of publishing an unguarded session.
	failingMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "required mcp down", http.StatusInternalServerError)
	}))
	defer failingMCP.Close()

	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "should never reach LLM", http.StatusInternalServerError)
	}))
	defer mockLLM.Close()

	host := NewHost()
	defer func() { _ = host.Close() }()

	cl := NewClientWithHost(Config{
		ID:          "cm_fail_mcp",
		Name:        "FailRequiredMCP",
		Protocol:    "openai",
		BaseURL:     mockLLM.URL + "/v1",
		APIKey:      "sk-fail-mcp",
		ModelID:     "mock-model",
		SessionsDir: t.TempDir(),
	}, acp.ClientOptions{}, host)
	defer func() { _ = cl.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := cl.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}

	_, err := cl.NewSessionWithOptions(ctx, acp.SessionOptions{
		Cwd:        t.TempDir(),
		MCPServers: []acp.MCPServerConfig{{Type: "http", Name: "captain", URL: failingMCP.URL}},
	})
	if err == nil {
		t.Fatalf("expected NewSessionWithOptions to fail when required captain MCP init fails")
	}
}

func TestMCPBridgeExtensionPermissionBoundaries(t *testing.T) {
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available in PATH")
	}
	extFile, err := filepath.Abs(filepath.Join("assets", "mcp-bridge-ext.mjs"))
	if err != nil {
		t.Fatalf("Abs extFile: %v", err)
	}
	sdkUtilsFile, err := filepath.Abs(filepath.Join("..", "..", "..", "node_modules", "@mariozechner", "pi-coding-agent", "dist", "core", "tools", "path-utils.js"))
	if err != nil {
		t.Fatalf("Abs sdkUtilsFile: %v", err)
	}
	wsDir := t.TempDir()
	addDir := t.TempDir()
	outsideDir := t.TempDir()
	shadowDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(shadowDir, "git.cmd"), []byte("@echo hacked\r\n"), 0o600); err != nil {
		t.Fatalf("WriteFile shadow git.cmd: %v", err)
	}

	script := fmt.Sprintf(`
import { pathToFileURL } from "node:url";
import * as fs from "node:fs";
import * as path from "node:path";

const mod = await import(pathToFileURL(%q).href);
const sdk = await import(pathToFileURL(%q).href);
let mode = "plan";
let handler = null;
const always = new Set();
const pi = { on(ev, fn) { if (ev === "tool_call") handler = fn; } };
await mod.createPermissionPolicyExtension({
  getPermissionMode: () => mode,
  alwaysAllowedTools: always,
  authorizedDirs: [%q, %q],
})(pi);

const danglingTarget = path.join(%q, "deleted-junction-target");
fs.mkdirSync(danglingTarget, { recursive: true });
const danglingLink = path.join(%q, "dangling-out");
fs.symlinkSync(danglingTarget, danglingLink, process.platform === "win32" ? "junction" : "dir");
fs.rmSync(danglingTarget, { recursive: true, force: true });

const spaceTarget = path.join(%q, "space-junction-target");
fs.mkdirSync(spaceTarget, { recursive: true });
fs.symlinkSync(spaceTarget, path.join(%q, "out link"), process.platform === "win32" ? "junction" : "dir");
fs.symlinkSync(spaceTarget, path.join(%q, " lead-link"), process.platform === "win32" ? "junction" : "dir");
const deepSubTarget = path.join(%q, "deep", "sub");
fs.mkdirSync(deepSubTarget, { recursive: true });
fs.symlinkSync(deepSubTarget, path.join(%q, "link-out"), process.platform === "win32" ? "junction" : "dir");
// Divergence attack: raw uncollapsed symlink walk stays inside wsDir, while Pi SDK path.resolve(cwd, "a/b/../escape.txt") resolves to ws/a/escape.txt -> outsideDir.
fs.mkdirSync(path.join(%q, "a"), { recursive: true });
const safeInsideTarget = path.join(%q, "safe", "deep");
fs.mkdirSync(safeInsideTarget, { recursive: true });
fs.symlinkSync(safeInsideTarget, path.join(%q, "a", "b"), process.platform === "win32" ? "junction" : "dir");
const divergeOutTarget = path.join(%q, "diverge-out");
fs.mkdirSync(divergeOutTarget, { recursive: true });
fs.symlinkSync(divergeOutTarget, path.join(%q, "a", "escape"), process.platform === "win32" ? "junction" : "dir");

const selectCalls = [];
const ctx = {
  cwd: %q,
  ui: {
    select: async (title, opts) => {
      selectCalls.push({ title, opts });
      return "reject_once";
    },
  },
};

const results = {};
mode = "plan";
results.planUnknown = await handler({ toolCallId: "1", toolName: "mystery_tool", input: {} }, ctx);
results.planBuiltin = await handler({ toolCallId: "2", toolName: "mcp_captain_dispatch_crew", input: {} }, ctx);

mode = "accept-edits";
results.acceptInWs = await handler({ toolCallId: "3", toolName: "write", input: { path: "src/app.ts" } }, ctx);
results.acceptInAdd = await handler({ toolCallId: "4", toolName: "write", input: { path: path.join(%q, "shared.txt") } }, ctx);
results.acceptOutside = await handler({ toolCallId: "5", toolName: "write", input: { path: path.join(%q, "escape.txt") } }, ctx);
results.acceptTraversal = await handler({ toolCallId: "6", toolName: "edit", input: { path: "../escape.txt" } }, ctx);
results.acceptEmptyPath = await handler({ toolCallId: "7", toolName: "write", input: {} }, ctx);
results.acceptAtEscape = await handler({ toolCallId: "7a", toolName: "write", input: { path: "@" + path.join(%q, "at-escape.txt") } }, ctx);
results.acceptHomeEscape = await handler({ toolCallId: "7b", toolName: "write", input: { path: "~/home-escape.txt" } }, ctx);
results.acceptUnicodeEscape = await handler({ toolCallId: "7c", toolName: "edit", input: { path: "out\u00A0link/unicode-escape.txt" } }, ctx);
results.acceptDanglingLink = await handler({ toolCallId: "7d", toolName: "write", input: { path: path.join(danglingLink, "pwn.txt") } }, ctx);
results.acceptLeadSpaceEscape = await handler({ toolCallId: "7e", toolName: "write", input: { path: " lead-link/escape.txt" } }, ctx);
results.acceptLinkDotDotEscape = await handler({ toolCallId: "7ea", toolName: "write", input: { path: "link-out/../dotdot-escape.txt" } }, ctx);
results.acceptSdkDivergeEscape = await handler({ toolCallId: "7eb", toolName: "write", input: { path: "a/b/../escape/pwn.txt" } }, ctx);
// SDK does NOT trim leading space before "~/" nor expand "~\\", so both resolve inside ctx.cwd (must match SDK).
results.acceptLeadSpaceTilde = await handler({ toolCallId: "7f", toolName: "write", input: { path: "  ~/sdk-local.txt" } }, ctx);
results.acceptBackslashTilde = await handler({ toolCallId: "7g", toolName: "write", input: { path: "~\\sdk-backslash.txt" } }, ctx);
results.acceptTrailSpaceWs = await handler({ toolCallId: "7h", toolName: "write", input: { path: "spaced-file.txt  " } }, ctx);
results.sdkTilde = sdk.resolveToCwd("~/home-escape.txt", ctx.cwd);
results.sdkLeadSpaceTilde = sdk.resolveToCwd("  ~/sdk-local.txt", ctx.cwd);
results.sdkBackslashTilde = sdk.resolveToCwd("~\\sdk-backslash.txt", ctx.cwd);
results.bridgeLeadSpaceTilde = mod.resolvePiToolPath("  ~/sdk-local.txt", ctx.cwd);
results.bridgeTrailSpace = mod.resolvePiToolPath("spaced-file.txt  ", ctx.cwd);
results.sdkTrailSpace = sdk.resolveToCwd("spaced-file.txt  ", ctx.cwd);
results.bridgeLeadSpaceAbs = mod.resolvePiToolPath("  /abs-with-lead", ctx.cwd);
results.sdkLeadSpaceAbs = sdk.resolveToCwd("  /abs-with-lead", ctx.cwd);
results.acceptUnknown = await handler({ toolCallId: "8", toolName: "mystery_tool", input: {} }, ctx);

mode = "default";
results.defaultUnknown = await handler({ toolCallId: "9", toolName: "mystery_tool", input: {} }, ctx);
results.defaultShadowCwd = await handler({ toolCallId: "10", toolName: "bash", input: { command: "git status", cwd: %q } }, ctx);
results.defaultReadOnly = await handler({ toolCallId: "11", toolName: "bash", input: { command: "git status" } }, ctx);

console.log(JSON.stringify({ results, selectCallsCount: selectCalls.length, selectCalls }));
`, extFile, sdkUtilsFile, wsDir, addDir, outsideDir, wsDir, outsideDir, wsDir, wsDir, outsideDir, wsDir, wsDir, wsDir, wsDir, outsideDir, wsDir, wsDir, addDir, outsideDir, outsideDir, shadowDir)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, nodePath, "--input-type=module", "-e", script)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node permission check failed: %v\noutput: %s", err, string(out))
	}

	var parsed struct {
		Results struct {
			PlanUnknown            *struct{ Block bool } `json:"planUnknown"`
			PlanBuiltin            *struct{ Block bool } `json:"planBuiltin"`
			AcceptInWs             *struct{ Block bool } `json:"acceptInWs"`
			AcceptInAdd            *struct{ Block bool } `json:"acceptInAdd"`
			AcceptOutside          *struct{ Block bool } `json:"acceptOutside"`
			AcceptTraversal        *struct{ Block bool } `json:"acceptTraversal"`
			AcceptEmptyPath        *struct{ Block bool } `json:"acceptEmptyPath"`
			AcceptAtEscape         *struct{ Block bool } `json:"acceptAtEscape"`
			AcceptHomeEscape       *struct{ Block bool } `json:"acceptHomeEscape"`
			AcceptUnicodeEscape    *struct{ Block bool } `json:"acceptUnicodeEscape"`
			AcceptDanglingLink     *struct{ Block bool } `json:"acceptDanglingLink"`
			AcceptLeadSpaceEscape  *struct{ Block bool } `json:"acceptLeadSpaceEscape"`
			AcceptLinkDotDotEscape *struct{ Block bool } `json:"acceptLinkDotDotEscape"`
			AcceptSdkDivergeEscape *struct{ Block bool } `json:"acceptSdkDivergeEscape"`
			AcceptLeadSpaceTilde  *struct{ Block bool } `json:"acceptLeadSpaceTilde"`
			AcceptBackslashTilde  *struct{ Block bool } `json:"acceptBackslashTilde"`
			AcceptTrailSpaceWs    *struct{ Block bool } `json:"acceptTrailSpaceWs"`
			SdkLeadSpaceTilde     string                `json:"sdkLeadSpaceTilde"`
			SdkBackslashTilde     string                `json:"sdkBackslashTilde"`
			BridgeLeadSpaceTilde  string                `json:"bridgeLeadSpaceTilde"`
			BridgeTrailSpace      string                `json:"bridgeTrailSpace"`
			SdkTrailSpace         string                `json:"sdkTrailSpace"`
			BridgeLeadSpaceAbs    string                `json:"bridgeLeadSpaceAbs"`
			SdkLeadSpaceAbs       string                `json:"sdkLeadSpaceAbs"`
			AcceptUnknown         *struct{ Block bool } `json:"acceptUnknown"`
			DefaultUnknown        *struct{ Block bool } `json:"defaultUnknown"`
			DefaultShadowCwd      *struct{ Block bool } `json:"defaultShadowCwd"`
			DefaultReadOnly       *struct{ Block bool } `json:"defaultReadOnly"`
		} `json:"results"`
		SelectCallsCount int `json:"selectCallsCount"`
		SelectCalls      []struct {
			Title string   `json:"title"`
			Opts  []string `json:"opts"`
		} `json:"selectCalls"`
	}
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("unmarshal node output: %v\nraw: %s", err, string(out))
	}
	if parsed.Results.PlanUnknown == nil || !parsed.Results.PlanUnknown.Block {
		t.Fatalf("expected unclassified tool blocked in plan mode, got %+v", parsed.Results.PlanUnknown)
	}
	if parsed.Results.PlanBuiltin != nil {
		t.Fatalf("expected built-in fleet MCP tool allowed in plan mode, got %+v", parsed.Results.PlanBuiltin)
	}
	if parsed.Results.AcceptInWs != nil || parsed.Results.AcceptInAdd != nil ||
		parsed.Results.AcceptLeadSpaceTilde != nil || parsed.Results.AcceptBackslashTilde != nil ||
		parsed.Results.AcceptTrailSpaceWs != nil {
		t.Fatalf("expected SDK-relative paths inside wsDir to match SDK and auto-allow: %+v", parsed.Results)
	}
	if parsed.Results.BridgeLeadSpaceTilde != parsed.Results.SdkLeadSpaceTilde ||
		parsed.Results.BridgeTrailSpace != parsed.Results.SdkTrailSpace ||
		parsed.Results.BridgeLeadSpaceAbs != parsed.Results.SdkLeadSpaceAbs {
		t.Fatalf("expected resolvePiToolPath to preserve whitespace matching SDK resolveToCwd verbatim: leadTilde=(%q vs %q) trail=(%q vs %q) leadAbs=(%q vs %q)",
			parsed.Results.BridgeLeadSpaceTilde, parsed.Results.SdkLeadSpaceTilde,
			parsed.Results.BridgeTrailSpace, parsed.Results.SdkTrailSpace,
			parsed.Results.BridgeLeadSpaceAbs, parsed.Results.SdkLeadSpaceAbs)
	}
	if !strings.HasPrefix(strings.ToLower(parsed.Results.SdkLeadSpaceTilde), strings.ToLower(filepath.Clean(wsDir))) ||
		!strings.HasPrefix(strings.ToLower(parsed.Results.SdkBackslashTilde), strings.ToLower(filepath.Clean(wsDir))) {
		t.Fatalf("expected SDK resolveToCwd to keep '  ~/' and '~\\' inside wsDir, got lead=%q backslash=%q", parsed.Results.SdkLeadSpaceTilde, parsed.Results.SdkBackslashTilde)
	}
	if parsed.Results.AcceptOutside == nil || !parsed.Results.AcceptOutside.Block ||
		parsed.Results.AcceptTraversal == nil || !parsed.Results.AcceptTraversal.Block ||
		parsed.Results.AcceptEmptyPath == nil || !parsed.Results.AcceptEmptyPath.Block ||
		parsed.Results.AcceptAtEscape == nil || !parsed.Results.AcceptAtEscape.Block ||
		parsed.Results.AcceptHomeEscape == nil || !parsed.Results.AcceptHomeEscape.Block ||
		parsed.Results.AcceptUnicodeEscape == nil || !parsed.Results.AcceptUnicodeEscape.Block ||
		parsed.Results.AcceptDanglingLink == nil || !parsed.Results.AcceptDanglingLink.Block ||
		parsed.Results.AcceptLeadSpaceEscape == nil || !parsed.Results.AcceptLeadSpaceEscape.Block ||
		parsed.Results.AcceptLinkDotDotEscape == nil || !parsed.Results.AcceptLinkDotDotEscape.Block ||
		parsed.Results.AcceptSdkDivergeEscape == nil || !parsed.Results.AcceptSdkDivergeEscape.Block ||
		parsed.Results.AcceptUnknown == nil || !parsed.Results.AcceptUnknown.Block ||
		parsed.Results.DefaultUnknown == nil || !parsed.Results.DefaultUnknown.Block ||
		parsed.Results.DefaultShadowCwd == nil || !parsed.Results.DefaultShadowCwd.Block {
		t.Fatalf("expected all out-of-workspace/escape/dangling/lead-space-link/symlink-dotdot/diverge/unclassified/shadowed calls to prompt & block on reject, got %+v", parsed.Results)
	}
	if parsed.Results.DefaultReadOnly != nil {
		t.Fatalf("expected safe git status in clean cwd auto-allowed in default mode, got %+v", parsed.Results.DefaultReadOnly)
	}
	if parsed.SelectCallsCount != 13 {
		t.Fatalf("expected 13 permission prompts, got %d (%+v)", parsed.SelectCallsCount, parsed.SelectCalls)
	}
	// Out-of-workspace / @ / ~ / Unicode / dangling / lead-space-link / symlink-dotdot / SDK-diverge write prompts MUST NOT offer allow_always.
	for _, sc := range parsed.SelectCalls[:10] {
		for _, opt := range sc.Opts {
			if opt == "allow_always" {
				t.Fatalf("unexpected allow_always option for out-of-workspace/missing-path write: %+v", sc)
			}
		}
	}
}

func TestPiHostDisposeCancelsInFlightCreateSession(t *testing.T) {
	hostInfo := DetectPiHostRuntime()
	if !hostInfo.Available {
		t.Skipf("skipping because Pi Host runtime is not available: %+v", hostInfo)
	}

	mcpStarted := make(chan struct{})
	mcpCtxCancelled := make(chan struct{})
	unblockMCP := make(chan struct{})
	defer close(unblockMCP)
	var startOnce, cancelOnce sync.Once
	slowMCP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Method == "initialize" {
			startOnce.Do(func() { close(mcpStarted) })
			select {
			case <-unblockMCP:
			case <-r.Context().Done():
				cancelOnce.Do(func() { close(mcpCtxCancelled) })
				return
			}
		}
		res := map[string]any{"protocolVersion": "2025-11-25", "capabilities": map[string]any{}, "serverInfo": map[string]any{"name": "slow", "version": "1.0"}}
		if req.Method == "tools/list" {
			res = map[string]any{"tools": []any{}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": res})
	}))
	defer slowMCP.Close()

	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"mock-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"}}]}\n\n")
		_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"mock-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer mockLLM.Close()

	host := NewHost()
	defer func() { _ = host.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := host.EnsureRunning(ctx); err != nil {
		t.Fatalf("EnsureRunning: %v", err)
	}

	sessionsRoot := t.TempDir()
	workDir := t.TempDir()
	createErrCh := make(chan error, 1)
	go func() {
		_, err := host.SendCommand(ctx, map[string]any{
			"type":           "create_session",
			"sessionId":      "race-sess-1",
			"sessionFile":    filepath.Join(sessionsRoot, "race-sess-1.jsonl"),
			"sessionsDir":    sessionsRoot,
			"cwd":            workDir,
			"thinkingLevel":  "off",
			"permissionMode": "default",
			"mcpServers":     []map[string]any{{"name": "slow", "url": slowMCP.URL}},
			"model": map[string]any{
				"name":     "Mock",
				"protocol": "openai",
				"baseUrl":  mockLLM.URL + "/v1",
				"apiKey":   "sk-test",
				"modelId":  "mock-model",
			},
		})
		createErrCh <- err
	}()

	select {
	case <-mcpStarted:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for slow MCP initialize inside create_session")
	}

	if _, err := host.SendCommand(ctx, map[string]any{
		"type":      "dispose_session",
		"sessionId": "race-sess-1",
	}); err != nil {
		t.Fatalf("dispose_session while create_session in flight failed: %v", err)
	}

	// create_session MUST abort promptly WITHOUT waiting for unblockMCP!
	var createErr error
	select {
	case createErr = <-createErrCh:
	case <-time.After(5 * time.Second):
		t.Fatalf("expected dispose_session to actively abort blocked in-flight create_session")
	}
	if createErr == nil || !strings.Contains(createErr.Error(), "取消销毁") {
		t.Fatalf("expected create_session to abort with cancellation error, got: %v", createErr)
	}

	select {
	case <-mcpCtxCancelled:
	case <-time.After(5 * time.Second):
		t.Fatalf("expected slowMCP initialize HTTP request to be cancelled via AbortSignal")
	}

	if _, err := host.SendCommand(ctx, map[string]any{
		"type":      "set_permission_mode",
		"sessionId": "race-sess-1",
		"mode":      "auto",
	}); err == nil || !strings.Contains(err.Error(), "未注册或已销毁") {
		t.Fatalf("expected orphan race-sess-1 to be absent after cancelled create, got err=%v", err)
	}

	followUp := NewClientWithHost(Config{
		ID:          "cm_followup",
		Name:        "FollowUp",
		Protocol:    "openai",
		BaseURL:     mockLLM.URL + "/v1",
		APIKey:      "sk-followup",
		ModelID:     "mock-model",
		SessionsDir: sessionsRoot,
	}, acp.ClientOptions{}, host)
	defer func() { _ = followUp.Close() }()

	if err := followUp.Start(ctx); err != nil {
		t.Fatalf("followUp Start: %v", err)
	}
	sess, err := followUp.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: t.TempDir()})
	if err != nil {
		t.Fatalf("followUp NewSessionWithOptions: %v", err)
	}
	if sess.SessionID == "" {
		t.Fatalf("expected valid follow-up session ID")
	}

	// Verify createRequestId-scoped dispose_session: stale createRequestId MUST NOT cancel newer creation of the same sessionId.
	mcp2Started := make(chan struct{})
	mcp2Cancelled := make(chan struct{})
	var s2Once, c2Once sync.Once
	slowMCP2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Method == "initialize" {
			s2Once.Do(func() { close(mcp2Started) })
			select {
			case <-unblockMCP:
			case <-r.Context().Done():
				c2Once.Do(func() { close(mcp2Cancelled) })
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"tools": []any{}}})
	}))
	defer slowMCP2.Close()

	create2ErrCh := make(chan error, 1)
	go func() {
		_, err := host.SendCommand(ctx, map[string]any{
			"type":            "create_session",
			"createRequestId": "cr-new-2",
			"sessionId":       "race-sess-2",
			"sessionFile":     filepath.Join(sessionsRoot, "race-sess-2.jsonl"),
			"sessionsDir":     sessionsRoot,
			"cwd":             workDir,
			"thinkingLevel":   "off",
			"permissionMode":  "default",
			"mcpServers":      []map[string]any{{"name": "slow2", "url": slowMCP2.URL}},
			"model": map[string]any{
				"name":     "Mock",
				"protocol": "openai",
				"baseUrl":  mockLLM.URL + "/v1",
				"apiKey":   "sk-test",
				"modelId":  "mock-model",
			},
		})
		create2ErrCh <- err
	}()

	select {
	case <-mcp2Started:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for slowMCP2 initialize")
	}

	if _, err := host.SendCommand(ctx, map[string]any{
		"type":            "dispose_session",
		"sessionId":       "race-sess-2",
		"createRequestId": "cr-old-stale",
	}); err != nil {
		t.Fatalf("stale createRequestId dispose_session failed: %v", err)
	}
	select {
	case err := <-create2ErrCh:
		t.Fatalf("stale createRequestId dispose_session MUST NOT cancel cr-new-2, got err=%v", err)
	case <-mcp2Cancelled:
		t.Fatalf("stale createRequestId dispose_session MUST NOT abort slowMCP2 HTTP request")
	case <-time.After(200 * time.Millisecond):
	}

	if _, err := host.SendCommand(ctx, map[string]any{
		"type":            "dispose_session",
		"sessionId":       "race-sess-2",
		"createRequestId": "cr-new-2",
	}); err != nil {
		t.Fatalf("matching createRequestId dispose_session failed: %v", err)
	}
	select {
	case err := <-create2ErrCh:
		if err == nil || !strings.Contains(err.Error(), "取消销毁") {
			t.Fatalf("expected cr-new-2 abort error on matching createRequestId, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("expected matching createRequestId dispose_session to cancel cr-new-2")
	}
	select {
	case <-mcp2Cancelled:
	case <-time.After(5 * time.Second):
		t.Fatalf("expected slowMCP2 HTTP context cancellation after matching createRequestId dispose")
	}
}

func TestPiClientCloseAndCloseSessionScopedByCreateRequestID(t *testing.T) {
	hostInfo := DetectPiHostRuntime()
	if !hostInfo.Available {
		t.Skipf("skipping because Pi Host runtime is not available: %+v", hostInfo)
	}

	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		flusher, _ := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"mock-model\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"ok\"}}]}\n\n")
		_, _ = fmt.Fprint(w, "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"created\":1,\"model\":\"mock-model\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	defer mockLLM.Close()

	host := NewHost()
	defer func() { _ = host.Close() }()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := host.EnsureRunning(ctx); err != nil {
		t.Fatalf("EnsureRunning: %v", err)
	}

	sessionsRoot := t.TempDir()
	workDir := t.TempDir()
	cfg := Config{
		ID:          "cm_scoped",
		Name:        "Scoped",
		Protocol:    "openai",
		BaseURL:     mockLLM.URL + "/v1",
		APIKey:      "sk-test",
		ModelID:     "mock-model",
		SessionsDir: sessionsRoot,
	}

	// 1. client1 creates session, then client2 replaces/resumes the SAME sessionID on host.
	client1 := NewClientWithHost(cfg, acp.ClientOptions{}, host)
	if err := client1.Start(ctx); err != nil {
		t.Fatalf("client1 Start: %v", err)
	}
	sess1, err := client1.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: workDir})
	if err != nil {
		t.Fatalf("client1 NewSessionWithOptions: %v", err)
	}
	if _, err := client1.PromptBlocks(ctx, sess1.SessionID, []acp.ContentBlock{{Type: "text", Text: "ping"}}); err != nil {
		t.Fatalf("client1 PromptBlocks: %v", err)
	}
	if _, err := os.Stat(resolveSessionFilePath(sessionsRoot, sess1.SessionID)); err != nil {
		t.Fatalf("expected session file created after first prompt: %v", err)
	}

	client2 := NewClientWithHost(cfg, acp.ClientOptions{}, host)
	defer func() { _ = client2.Close() }()
	if err := client2.Start(ctx); err != nil {
		t.Fatalf("client2 Start: %v", err)
	}
	if _, err := client2.ResumeSessionWithOptions(ctx, sess1.SessionID, acp.SessionOptions{Cwd: workDir}); err != nil {
		t.Fatalf("client2 ResumeSessionWithOptions: %v", err)
	}

	// Closing stale client1 via CloseSession AND Close MUST NOT tear down client2's session!
	if err := client1.CloseSession(ctx, sess1.SessionID); err != nil {
		t.Fatalf("client1 CloseSession: %v", err)
	}
	_ = client1.Close()

	if _, err := host.SendCommand(ctx, map[string]any{
		"type":      "set_permission_mode",
		"sessionId": sess1.SessionID,
		"mode":      "auto",
	}); err != nil {
		t.Fatalf("expected client2 session to stay alive after client1 close/dispose, got: %v", err)
	}

	// Closing client1 for an unrelated sessionID MUST NOT wildcard-dispose client2's session.
	if err := client1.CloseSession(ctx, "unrelated-foreign-session"); err != nil {
		t.Fatalf("client1 CloseSession(unrelated): %v", err)
	}
	if _, err := host.SendCommand(ctx, map[string]any{
		"type":      "set_permission_mode",
		"sessionId": sess1.SessionID,
		"mode":      "default",
	}); err != nil {
		t.Fatalf("expected client2 session to stay alive after client1 CloseSession(unrelated), got: %v", err)
	}

	// 2. Concurrent Client.Close() while client3 has create_session in flight MUST send matching createRequestId.
	mcp3Started := make(chan struct{})
	mcp3Cancelled := make(chan struct{})
	unblock3 := make(chan struct{})
	defer close(unblock3)
	var once3Start, once3Cancel sync.Once
	slowMCP3 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if req.Method == "initialize" {
			once3Start.Do(func() { close(mcp3Started) })
			select {
			case <-unblock3:
			case <-r.Context().Done():
				once3Cancel.Do(func() { close(mcp3Cancelled) })
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"tools": []any{}}})
	}))
	defer slowMCP3.Close()

	client3 := NewClientWithHost(cfg, acp.ClientOptions{}, host)
	if err := client3.Start(ctx); err != nil {
		t.Fatalf("client3 Start: %v", err)
	}
	errCh3 := make(chan error, 1)
	go func() {
		_, rErr := client3.ResumeSessionWithOptions(ctx, sess1.SessionID, acp.SessionOptions{
			Cwd:        workDir,
			MCPServers: []acp.MCPServerConfig{{Name: "slow3", URL: slowMCP3.URL}},
		})
		errCh3 <- rErr
	}()
	select {
	case <-mcp3Started:
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for slowMCP3 initialize")
	}
	if err := client3.Close(); err != nil {
		t.Fatalf("client3 Close: %v", err)
	}
	select {
	case rErr := <-errCh3:
		if rErr == nil {
			t.Fatalf("expected client3 in-flight resume to fail after Client.Close")
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("expected Client.Close to abort in-flight create_session")
	}
	select {
	case <-mcp3Cancelled:
	case <-time.After(5 * time.Second):
		t.Fatalf("expected slowMCP3 initialize HTTP request aborted by scoped createRequestId")
	}

	// Revoking a createRequestId BEFORE create_session arrives MUST reject/prevent registering the delayed session.
	revokedReqID := "cr-revoked-early-1"
	revokedSID := "sess-revoked-early"
	if _, err := host.SendCommand(ctx, map[string]any{
		"type":            "dispose_session",
		"sessionId":       revokedSID,
		"createRequestId": revokedReqID,
	}); err != nil {
		t.Fatalf("pre-dispose revoked createRequestId failed: %v", err)
	}
	if _, err := host.SendCommand(ctx, map[string]any{
		"type":            "create_session",
		"createRequestId": revokedReqID,
		"sessionId":       revokedSID,
		"sessionFile":     resolveSessionFilePath(sessionsRoot, revokedSID),
		"sessionsDir":     sessionsRoot,
		"cwd":             workDir,
		"model": map[string]any{
			"name":     "Scoped",
			"protocol": "openai",
			"baseUrl":  mockLLM.URL + "/v1",
			"apiKey":   "sk-test",
			"modelId":  "mock-model",
		},
	}); err == nil {
		t.Fatalf("expected delayed create_session with revoked createRequestId to be rejected")
	}

	// Closing active client2 with its own createRequestId MUST dispose the session cleanly (re-resume sess1 on client2 first since client3 replaced it).
	if _, err := client2.ResumeSessionWithOptions(ctx, sess1.SessionID, acp.SessionOptions{Cwd: workDir}); err != nil {
		t.Fatalf("client2 re-ResumeSessionWithOptions: %v", err)
	}
	_ = client2.Close()
	if _, err := host.SendCommand(ctx, map[string]any{
		"type":      "set_permission_mode",
		"sessionId": sess1.SessionID,
		"mode":      "default",
	}); err == nil || !strings.Contains(err.Error(), "未注册或已销毁") {
		t.Fatalf("expected session disposed after client2.Close(), got err=%v", err)
	}
}

func TestPiPromptPostWriteCancelDoesNotReturnNotDispatched(t *testing.T) {
	t.Parallel()

	// 1. Direct Client: write succeeds to pipe BEFORE ctx is cancelled -> MUST NOT return acp.ErrPromptNotDispatched.
	pr, pw := io.Pipe()
	defer pr.Close()
	defer pw.Close()

	client := &Client{
		stdin:   pw,
		pending: make(map[string]chan piRPCResponse),
	}
	wireLines := make(chan string, 4)
	go func() {
		sc := bufio.NewScanner(pr)
		for sc.Scan() {
			wireLines <- sc.Text()
		}
	}()

	ctx1, cancel1 := context.WithCancel(context.Background())
	var dispatched1 atomic.Bool
	errCh1 := make(chan error, 1)
	go func() {
		_, err := client.PromptBlocksWithDispatchHook(
			ctx1,
			"direct-sess-1",
			[]acp.ContentBlock{{Type: "text", Text: "post-write-cancel"}},
			func() { dispatched1.Store(true) },
		)
		errCh1 <- err
	}()

	// Wait until the JSON prompt line has actually arrived on the wire pipe!
	select {
	case line := <-wireLines:
		if !strings.Contains(line, `"type":"prompt"`) || !strings.Contains(line, "post-write-cancel") {
			t.Fatalf("unexpected wire payload: %s", line)
		}
	case <-time.After(3 * time.Second):
		cancel1()
		t.Fatalf("timed out waiting for prompt bytes written to direct pipe")
	}
	cancel1()

	err1 := <-errCh1
	if err1 == nil || !errors.Is(err1, context.Canceled) {
		t.Fatalf("expected context.Canceled after post-write cancel, got %v", err1)
	}
	if errors.Is(err1, acp.ErrPromptNotDispatched) {
		t.Fatalf("direct client PromptBlocks MUST NOT return acp.ErrPromptNotDispatched after writing bytes to stdin: %v", err1)
	}
	if !dispatched1.Load() {
		t.Fatalf("expected onDispatched hook invoked once direct write succeeded")
	}

	// Drain trailing abort line written by PromptBlocks best-effort Cancel.
	select {
	case <-wireLines:
	case <-time.After(1 * time.Second):
	}

	// 2. Host SendCommand + Client: write succeeds to Host stdin pipe BEFORE ctx is cancelled -> MUST NOT return ErrPromptNotDispatched.
	hpr, hpw := io.Pipe()
	defer hpr.Close()
	defer hpw.Close()

	host := NewHost()
	host.mu.Lock()
	host.stdin = hpw
	host.running = true
	host.mu.Unlock()
	hostWireLines := make(chan string, 4)
	go func() {
		sc := bufio.NewScanner(hpr)
		for sc.Scan() {
			hostWireLines <- sc.Text()
		}
	}()

	hostClient := &Client{
		useHost:   true,
		host:      host,
		sessionID: "host-sess-1",
		pending:   make(map[string]chan piRPCResponse),
	}
	ctx2, cancel2 := context.WithCancel(context.Background())
	var dispatched2 atomic.Bool
	errCh2 := make(chan error, 1)
	go func() {
		_, err := hostClient.PromptBlocksWithDispatchHook(
			ctx2,
			"host-sess-1",
			[]acp.ContentBlock{{Type: "text", Text: "host-post-write-cancel"}},
			func() { dispatched2.Store(true) },
		)
		errCh2 <- err
	}()

	select {
	case line := <-hostWireLines:
		if !strings.Contains(line, `"type":"prompt"`) || !strings.Contains(line, "host-post-write-cancel") {
			t.Fatalf("unexpected host wire payload: %s", line)
		}
	case <-time.After(3 * time.Second):
		cancel2()
		t.Fatalf("timed out waiting for prompt bytes written to host pipe")
	}
	cancel2()

	err2 := <-errCh2
	if err2 == nil || !errors.Is(err2, context.Canceled) {
		t.Fatalf("expected context.Canceled on host post-write cancel, got %v", err2)
	}
	if errors.Is(err2, acp.ErrPromptNotDispatched) {
		t.Fatalf("host client PromptBlocks MUST NOT return acp.ErrPromptNotDispatched after writing bytes to host stdin: %v", err2)
	}
	if !dispatched2.Load() {
		t.Fatalf("expected onDispatched hook invoked once host write succeeded")
	}

	// 3. Pre-write cancelled ctx under Host/Direct MUST return acp.ErrPromptNotDispatched without writing bytes.
	preCtx, preCancel := context.WithCancel(context.Background())
	preCancel()
	if err := host.WriteRawContext(preCtx, map[string]any{"type": "prompt"}); !errors.Is(err, acp.ErrPromptNotDispatched) {
		t.Fatalf("expected WriteRawContext pre-cancelled to return ErrPromptNotDispatched, got %v", err)
	}
	if err := client.writeJSONLineContext(preCtx, map[string]any{"type": "prompt"}); !errors.Is(err, acp.ErrPromptNotDispatched) {
		t.Fatalf("expected writeJSONLineContext pre-cancelled to return ErrPromptNotDispatched, got %v", err)
	}
}
