package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	mcpBridgeMaxLineBytes     = 16 * 1024 * 1024 // 16 MiB per NDJSON frame
	mcpBridgeDefaultTimeout   = 120 * time.Second
	mcpSessionIDHeader        = "Mcp-Session-Id"
	mcpBridgeTokenHeader      = "X-Captain-Token"
	mcpProtocolVersionDefault = "2025-03-26"
)

// mcpBridgeConfig configures the stdio NDJSON <-> HTTP MCP JSON-RPC 2.0 bridge.
type mcpBridgeConfig struct {
	Endpoint string
	Token    string
	Timeout  time.Duration
}

type jsonRPCEnvelope struct {
	JSONRPC string          `json:"jsonrpc,omitempty"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
}

func (e jsonRPCEnvelope) hasID() bool {
	trimmed := bytes.TrimSpace(e.ID)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

// runMCPBridgeCLI executes the `--mcp-bridge` subcommand without launching any GUI window.
func runMCPBridgeCLI(endpoint, token string) int {
	ep := strings.TrimSpace(endpoint)
	if ep == "" {
		ep = strings.TrimSpace(os.Getenv("CAPTAIN_MCP_ENDPOINT"))
	}
	tok := strings.TrimSpace(token)
	if tok == "" {
		tok = strings.TrimSpace(os.Getenv("CAPTAIN_MCP_TOKEN"))
	}
	if err := validateMCPBridgeEndpoint(ep); err != nil {
		fmt.Fprintf(os.Stderr, "captain-desktop --mcp-bridge: %v\n", err)
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	cfg := mcpBridgeConfig{
		Endpoint: ep,
		Token:    tok,
		Timeout:  mcpBridgeDefaultTimeout,
	}
	client := &http.Client{Timeout: cfg.Timeout}
	if err := runMCPBridge(ctx, cfg, os.Stdin, os.Stdout, client); err != nil && !errors.Is(err, context.Canceled) {
		fmt.Fprintf(os.Stderr, "captain-desktop --mcp-bridge: %v\n", err)
		return 1
	}
	return 0
}

func validateMCPBridgeEndpoint(raw string) error {
	if strings.TrimSpace(raw) == "" {
		return errors.New("缺少 --endpoint 参数（或 CAPTAIN_MCP_ENDPOINT 环境变量）")
	}
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return fmt.Errorf("无效的 --endpoint URL: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("--endpoint 仅支持 http/https 协议（当前：%s）", u.Scheme)
	}
	if u.Host == "" {
		return errors.New("--endpoint 缺少主机地址")
	}
	return nil
}

// runMCPBridge reads NDJSON JSON-RPC 2.0 lines from r, forwards each request over HTTP
// POST to cfg.Endpoint, and writes compacted NDJSON responses to w.
func runMCPBridge(ctx context.Context, cfg mcpBridgeConfig, r io.Reader, w io.Writer, client *http.Client) error {
	if err := validateMCPBridgeEndpoint(cfg.Endpoint); err != nil {
		return err
	}
	if client == nil {
		timeout := cfg.Timeout
		if timeout <= 0 {
			timeout = mcpBridgeDefaultTimeout
		}
		client = &http.Client{Timeout: timeout}
	}

	reader := bufio.NewReaderSize(r, 64*1024)
	var writeMu sync.Mutex
	writer := bufio.NewWriterSize(w, 64*1024)

	writeLine := func(payload []byte) error {
		trimmed := bytes.TrimSpace(payload)
		if len(trimmed) == 0 {
			return nil
		}
		var compacted bytes.Buffer
		if err := json.Compact(&compacted, trimmed); err == nil {
			trimmed = compacted.Bytes()
		}
		writeMu.Lock()
		defer writeMu.Unlock()
		if _, err := writer.Write(trimmed); err != nil {
			return err
		}
		if err := writer.WriteByte('\n'); err != nil {
			return err
		}
		return writer.Flush()
	}

	var sessionID string

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line, err := readNDJSONLine(reader, mcpBridgeMaxLineBytes)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) == 0 {
			continue
		}

		var env jsonRPCEnvelope
		if err := json.Unmarshal(trimmed, &env); err != nil {
			if writeErr := writeLine(makeJSONRPCError(nil, -32700, fmt.Sprintf("Parse error: %v", err))); writeErr != nil {
				return writeErr
			}
			continue
		}

		respPayloads, nextSessionID, forwardErr := forwardMCPRequest(ctx, client, cfg, sessionID, trimmed)
		if nextSessionID != "" {
			sessionID = nextSessionID
		}
		if forwardErr != nil {
			if env.hasID() {
				if writeErr := writeLine(makeJSONRPCError(env.ID, -32000, forwardErr.Error())); writeErr != nil {
					return writeErr
				}
			}
			continue
		}

		for _, payload := range respPayloads {
			if err := writeLine(payload); err != nil {
				return err
			}
		}
	}
}

func readNDJSONLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf []byte
	for {
		chunk, isPrefix, err := r.ReadLine()
		if len(chunk) > 0 {
			if len(buf)+len(chunk) > maxBytes {
				return nil, fmt.Errorf("JSON-RPC 输入行超过最大限制 (%d bytes)", maxBytes)
			}
			buf = append(buf, chunk...)
		}
		if err != nil {
			if errors.Is(err, io.EOF) && len(buf) > 0 {
				return buf, nil
			}
			return nil, err
		}
		if !isPrefix {
			return buf, nil
		}
	}
}

func forwardMCPRequest(
	ctx context.Context,
	client *http.Client,
	cfg mcpBridgeConfig,
	sessionID string,
	payload []byte,
) ([][]byte, string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.Endpoint, bytes.NewReader(payload))
	if err != nil {
		return nil, "", fmt.Errorf("构造 MCP HTTP 请求失败: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("MCP-Protocol-Version", mcpProtocolVersionDefault)
	if cfg.Token != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.Token)
		req.Header.Set(mcpBridgeTokenHeader, cfg.Token)
	}
	if sessionID != "" {
		req.Header.Set(mcpSessionIDHeader, sessionID)
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, "", fmt.Errorf("请求本机 MCP 端点失败: %w", err)
	}
	defer resp.Body.Close()

	newSessionID := strings.TrimSpace(resp.Header.Get(mcpSessionIDHeader))

	if resp.StatusCode == http.StatusAccepted || resp.StatusCode == http.StatusNoContent {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, newSessionID, nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, mcpBridgeMaxLineBytes+1))
	if err != nil {
		return nil, newSessionID, fmt.Errorf("读取 MCP 响应失败: %w", err)
	}
	if len(body) > mcpBridgeMaxLineBytes {
		return nil, newSessionID, fmt.Errorf("MCP 响应体超过限制 (%d bytes)", mcpBridgeMaxLineBytes)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		trimmed := bytes.TrimSpace(body)
		// If the upstream already returned a structured JSON-RPC error object, pass it through.
		if len(trimmed) > 0 && json.Valid(trimmed) {
			var probe struct {
				JSONRPC string `json:"jsonrpc"`
				Error   any    `json:"error"`
			}
			if json.Unmarshal(trimmed, &probe) == nil && probe.JSONRPC == "2.0" && probe.Error != nil {
				return [][]byte{trimmed}, newSessionID, nil
			}
		}
		snippet := string(trimmed)
		if len(snippet) > 300 {
			snippet = snippet[:300] + "..."
		}
		if snippet == "" {
			return nil, newSessionID, fmt.Errorf("MCP HTTP %d", resp.StatusCode)
		}
		return nil, newSessionID, fmt.Errorf("MCP HTTP %d: %s", resp.StatusCode, snippet)
	}

	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	if strings.Contains(contentType, "text/event-stream") {
		return parseSSEJSONPayloads(body), newSessionID, nil
	}

	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, newSessionID, nil
	}
	return [][]byte{trimmed}, newSessionID, nil
}

// parseSSEJSONPayloads extracts JSON data frames from an MCP Streamable HTTP SSE body.
func parseSSEJSONPayloads(body []byte) [][]byte {
	var out [][]byte
	var current []string
	flush := func() {
		if len(current) == 0 {
			return
		}
		joined := strings.TrimSpace(strings.Join(current, "\n"))
		current = current[:0]
		if joined != "" && json.Valid([]byte(joined)) {
			out = append(out, []byte(joined))
		}
	}

	scanner := bufio.NewScanner(bytes.NewReader(body))
	scanner.Buffer(make([]byte, 64*1024), mcpBridgeMaxLineBytes)
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		if data, ok := strings.CutPrefix(line, "data:"); ok {
			current = append(current, strings.TrimSpace(data))
		}
	}
	flush()
	return out
}

func makeJSONRPCError(id json.RawMessage, code int, message string) []byte {
	type rpcErrObj struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	}
	type rpcErrResp struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Error   rpcErrObj       `json:"error"`
	}
	encodedID := json.RawMessage("null")
	if trimmed := bytes.TrimSpace(id); len(trimmed) > 0 {
		encodedID = trimmed
	}
	b, _ := json.Marshal(rpcErrResp{
		JSONRPC: "2.0",
		ID:      encodedID,
		Error: rpcErrObj{
			Code:    code,
			Message: message,
		},
	})
	return b
}
