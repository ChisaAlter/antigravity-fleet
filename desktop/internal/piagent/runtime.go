package piagent

import (
	"bufio"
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
	"strings"
	"time"
	"unicode/utf8"
)

const (
	bundledPiRelCLI     = "node_modules/@mariozechner/pi-coding-agent/dist/cli.js"
	bundledPiRelPkg     = "node_modules/@mariozechner/pi-coding-agent/package.json"
	bundledPiHostRel    = "dist/pi-host/pi-host.bundle.mjs"
	bundledPiHostAltRel = "pi-host/pi-host.bundle.mjs"
	sourcePiHostRel     = "scripts/pi-host/entry.mjs"
)

// DetectPiHostRuntime discovers the persistent multi-session Pi Runtime Host
// (single-file esbuild bundle preferred, falling back to scripts/pi-host/entry.mjs).
// Returns Available=false when PI_BIN_PATH or PI_HOST_DISABLED=1 is set so explicit
// external CLI overrides continue using the standalone subprocess path.
func DetectPiHostRuntime() PiHostRuntimeInfo {
	if strings.TrimSpace(os.Getenv("PI_BIN_PATH")) != "" {
		return PiHostRuntimeInfo{Available: false, Source: "none"}
	}
	if rawDisabled := strings.ToLower(strings.TrimSpace(os.Getenv("PI_HOST_DISABLED"))); rawDisabled == "1" || rawDisabled == "true" || rawDisabled == "yes" {
		return PiHostRuntimeInfo{Available: false, Source: "none"}
	}

	nodePath, err := exec.LookPath("node")
	if err != nil || strings.TrimSpace(nodePath) == "" {
		return PiHostRuntimeInfo{Available: false, Source: "none"}
	}
	if absNode, absErr := filepath.Abs(nodePath); absErr == nil {
		nodePath = absNode
	}

	roots := candidateBundledRoots()
	// Priority 1: pre-bundled single-file pi-host (zero 1,300-file startup amplification).
	for _, root := range roots {
		for _, rel := range []string{bundledPiHostRel, bundledPiHostAltRel} {
			scriptPath := filepath.Join(root, filepath.FromSlash(rel))
			if st, statErr := os.Stat(scriptPath); statErr == nil && !st.IsDir() {
				version := readNearestPackageVersion(filepath.Dir(scriptPath))
				return PiHostRuntimeInfo{
					Available: true,
					Source:    "bundled-host",
					Command:   nodePath,
					Script:    scriptPath,
					Version:   version,
				}
			}
		}
	}

	// Priority 2: source host entry in development workspace.
	for _, root := range roots {
		scriptPath := filepath.Join(root, filepath.FromSlash(sourcePiHostRel))
		pkgPath := filepath.Join(root, filepath.FromSlash(bundledPiRelPkg))
		if st, statErr := os.Stat(scriptPath); statErr == nil && !st.IsDir() {
			if pst, pErr := os.Stat(pkgPath); pErr == nil && !pst.IsDir() {
				return PiHostRuntimeInfo{
					Available: true,
					Source:    "source-host",
					Command:   nodePath,
					Script:    scriptPath,
					Version:   readPackageJSONVersion(pkgPath),
				}
			}
		}
	}

	return PiHostRuntimeInfo{Available: false, Source: "none"}
}

// DetectPiRuntime discovers the available Pi CLI runtime in strict priority order:
//  1. PI_BIN_PATH environment variable
//  2. Global `pi` executable in PATH
//  3. Bundled `node` + `node_modules/@mariozechner/pi-coding-agent/dist/cli.js`
//     (searching CAPTAIN_PI_ROOT, executable dir / runtime & parents, and cwd & parents)
func DetectPiRuntime() PiRuntimeInfo {
	// 1. Explicit PI_BIN_PATH override
	if envBin := strings.TrimSpace(os.Getenv("PI_BIN_PATH")); envBin != "" {
		if info, ok := resolveExplicitPiPath(envBin); ok {
			return info
		}
	}

	// 2. Global `pi` in PATH
	if piPath, err := exec.LookPath("pi"); err == nil && strings.TrimSpace(piPath) != "" {
		absPath, absErr := filepath.Abs(piPath)
		if absErr == nil {
			piPath = absPath
		}
		version := readPiVersionForBinary(piPath)
		return PiRuntimeInfo{
			Available: true,
			Source:    "global",
			Command:   piPath,
			Args:      nil,
			Path:      piPath,
			Version:   version,
		}
	}

	// 3. Bundled node + node_modules/@mariozechner/pi-coding-agent/dist/cli.js
	if nodePath, err := exec.LookPath("node"); err == nil && strings.TrimSpace(nodePath) != "" {
		if absNode, absErr := filepath.Abs(nodePath); absErr == nil {
			nodePath = absNode
		}
		for _, root := range candidateBundledRoots() {
			cliPath := filepath.Join(root, filepath.FromSlash(bundledPiRelCLI))
			if st, statErr := os.Stat(cliPath); statErr == nil && !st.IsDir() {
				pkgPath := filepath.Join(root, filepath.FromSlash(bundledPiRelPkg))
				return PiRuntimeInfo{
					Available: true,
					Source:    "bundled",
					Command:   nodePath,
					Args:      []string{cliPath},
					Path:      cliPath,
					Version:   readPackageJSONVersion(pkgPath),
				}
			}
		}
	}

	return PiRuntimeInfo{
		Available: false,
		Source:    "none",
	}
}

func resolveExplicitPiPath(raw string) (PiRuntimeInfo, bool) {
	cleaned := filepath.Clean(raw)
	st, err := os.Stat(cleaned)
	if err != nil || st.IsDir() {
		return PiRuntimeInfo{}, false
	}
	absPath, absErr := filepath.Abs(cleaned)
	if absErr == nil {
		cleaned = absPath
	}

	ext := strings.ToLower(filepath.Ext(cleaned))
	if ext == ".js" || ext == ".mjs" || ext == ".cjs" {
		nodePath, lookErr := exec.LookPath("node")
		if lookErr != nil {
			return PiRuntimeInfo{}, false
		}
		if absNode, absErr := filepath.Abs(nodePath); absErr == nil {
			nodePath = absNode
		}
		version := readNearestPackageVersion(filepath.Dir(cleaned))
		if version == "" {
			version = runCommandVersion(nodePath, cleaned, "--version")
		}
		return PiRuntimeInfo{
			Available: true,
			Source:    "global",
			Command:   nodePath,
			Args:      []string{cleaned},
			Path:      cleaned,
			Version:   version,
		}, true
	}

	version := readPiVersionForBinary(cleaned)
	return PiRuntimeInfo{
		Available: true,
		Source:    "global",
		Command:   cleaned,
		Args:      nil,
		Path:      cleaned,
		Version:   version,
	}, true
}

func candidateBundledRoots() []string {
	seen := make(map[string]struct{})
	var roots []string
	addWithParents := func(start string, maxLevels int) {
		dir := strings.TrimSpace(start)
		if dir == "" {
			return
		}
		if abs, err := filepath.Abs(dir); err == nil {
			dir = abs
		}
		for i := 0; i <= maxLevels; i++ {
			norm := strings.ToLower(filepath.Clean(dir))
			if _, ok := seen[norm]; !ok {
				seen[norm] = struct{}{}
				roots = append(roots, filepath.Clean(dir))
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}

	if customRoot := strings.TrimSpace(os.Getenv("CAPTAIN_PI_ROOT")); customRoot != "" {
		addWithParents(customRoot, 0)
	}
	if exe, err := os.Executable(); err == nil && strings.TrimSpace(exe) != "" {
		exeDir := filepath.Dir(exe)
		addWithParents(exeDir, 5)
		addWithParents(filepath.Join(exeDir, "runtime"), 0)
	}
	if cwd, err := os.Getwd(); err == nil && strings.TrimSpace(cwd) != "" {
		addWithParents(cwd, 5)
	}
	return roots
}

func readNearestPackageVersion(dir string) string {
	cur := dir
	for i := 0; i < 4; i++ {
		if v := readPackageJSONVersion(filepath.Join(cur, "package.json")); v != "" {
			return v
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		cur = parent
	}
	return ""
}

func readPackageJSONVersion(pkgPath string) string {
	data, err := os.ReadFile(pkgPath)
	if err != nil {
		return ""
	}
	var pkg struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &pkg); err != nil {
		return ""
	}
	if pkg.Name != "" && !strings.Contains(strings.ToLower(pkg.Name), "pi-coding-agent") {
		return ""
	}
	return strings.TrimSpace(pkg.Version)
}

func readPiVersionForBinary(binPath string) string {
	if v := readNearestPackageVersion(filepath.Dir(binPath)); v != "" {
		return v
	}
	return runCommandVersion(binPath, "--version")
}

func runCommandVersion(command string, args ...string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, command, args...)
	applyHideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	line := strings.TrimSpace(string(out))
	if idx := strings.IndexAny(line, "\r\n"); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	return line
}

const (
	errEmptyStreamProbeMsg = "模型接口返回流式空响应（HTTP 200 但无有效输出内容），当前通道在流式模式下不可用"
	maxProbePreviewRunes   = 120
	maxProbeErrorBodyBytes = 256 * 1024
	maxProbeStreamBytes    = 2 * 1024 * 1024
)

// ProbeCustomModel sends a lightweight 1-turn streaming request directly to the configured OpenAI
// (/chat/completions) or Anthropic (/messages) endpoint to verify reachability, auth,
// model validity, and real streaming output.
func ProbeCustomModel(ctx context.Context, cfg Config) (latencyMs int64, preview string, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
	}

	baseURL := strings.TrimSpace(cfg.BaseURL)
	if baseURL == "" {
		return 0, "", errors.New("未配置模型接口地址（BaseURL 不能为空）")
	}
	modelID := strings.TrimSpace(cfg.ModelID)
	if modelID == "" {
		return 0, "", errors.New("未配置模型标识（ModelID 不能为空）")
	}
	protocol := normalizeProtocol(cfg.Protocol)
	if protocol == "" {
		return 0, "", fmt.Errorf("不支持的协议类型 %q（仅支持 openai 或 anthropic）", cfg.Protocol)
	}

	var endpoint string
	var payload any
	headers := map[string]string{
		"Content-Type": "application/json",
		"Accept":       "text/event-stream, application/json",
	}

	switch protocol {
	case "openai":
		endpoint = buildOpenAIChatEndpoint(baseURL)
		if key := strings.TrimSpace(cfg.APIKey); key != "" {
			headers["Authorization"] = "Bearer " + key
		}
		payload = map[string]any{
			"model": modelID,
			"messages": []map[string]any{
				{"role": "user", "content": "Reply with OK."},
			},
			"max_tokens": 64,
			"stream":     true,
		}
	case "anthropic":
		endpoint = buildAnthropicMessagesEndpoint(baseURL)
		if key := strings.TrimSpace(cfg.APIKey); key != "" {
			headers["x-api-key"] = key
		}
		headers["anthropic-version"] = "2023-06-01"
		payload = map[string]any{
			"model":      modelID,
			"max_tokens": 64,
			"stream":     true,
			"messages": []map[string]any{
				{"role": "user", "content": "Reply with OK."},
			},
		}
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return 0, "", fmt.Errorf("构造探测请求失败：%w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return 0, "", fmt.Errorf("模型接口地址无效（%s）：%w", endpoint, err)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	httpClient := &http.Client{}
	start := time.Now()
	resp, err := httpClient.Do(req)
	latencyMs = time.Since(start).Milliseconds()
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return latencyMs, "", fmt.Errorf("连接模型接口超时（%s）", endpoint)
		}
		return latencyMs, "", fmt.Errorf("无法连接模型接口（%s）：%v", endpoint, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, maxProbeErrorBodyBytes))
		if readErr != nil && len(respBytes) == 0 {
			return latencyMs, "", formatProbeReadError(ctx, endpoint, readErr)
		}
		detail := extractAPIErrorDetail(respBytes)
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return latencyMs, "", fmt.Errorf("鉴权失败（HTTP %d）：请检查 API Key 是否正确（%s）", resp.StatusCode, detail)
		case http.StatusNotFound:
			return latencyMs, "", fmt.Errorf("接口或模型不存在（HTTP 404）：请检查 BaseURL 与 ModelID（%s）", detail)
		default:
			return latencyMs, "", fmt.Errorf("模型接口返回错误（HTTP %d）：%s", resp.StatusCode, detail)
		}
	}

	preview, err = readProbeResponse(ctx, protocol, endpoint, resp)
	if err != nil {
		return latencyMs, "", err
	}
	return latencyMs, truncatePreview(preview, maxProbePreviewRunes), nil
}

func formatProbeReadError(ctx context.Context, endpoint string, err error) error {
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("连接模型接口超时（%s）", endpoint)
	}
	return fmt.Errorf("读取模型响应失败：%v", err)
}

func readProbeResponse(ctx context.Context, protocol, endpoint string, resp *http.Response) (string, error) {
	br := bufio.NewReaderSize(io.LimitReader(resp.Body, maxProbeStreamBytes), 16*1024)

	var firstRawLine string
	var firstReadErr error
	for {
		line, err := br.ReadString('\n')
		if strings.TrimSpace(line) != "" {
			firstRawLine = line
			firstReadErr = err
			break
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				return "", errors.New(errEmptyStreamProbeMsg)
			}
			return "", formatProbeReadError(ctx, endpoint, err)
		}
	}
	if firstReadErr != nil && !errors.Is(firstReadErr, io.EOF) {
		return "", formatProbeReadError(ctx, endpoint, firstReadErr)
	}

	firstTrimmed := strings.TrimSpace(firstRawLine)
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	isJSONBody := strings.HasPrefix(firstTrimmed, "{") || strings.HasPrefix(firstTrimmed, "[")
	isSSE := !isJSONBody && (strings.Contains(contentType, "text/event-stream") || looksLikeSSELine(firstTrimmed))

	if isSSE {
		switch protocol {
		case "openai":
			return extractOpenAISSEPreview(ctx, br, firstRawLine, endpoint)
		case "anthropic":
			return extractAnthropicSSEPreview(ctx, br, firstRawLine, endpoint)
		default:
			return "", fmt.Errorf("不支持的协议类型 %q（仅支持 openai 或 anthropic）", protocol)
		}
	}

	var respBytes []byte
	if errors.Is(firstReadErr, io.EOF) {
		respBytes = []byte(firstRawLine)
	} else {
		rest, err := io.ReadAll(br)
		if err != nil {
			return "", formatProbeReadError(ctx, endpoint, err)
		}
		respBytes = make([]byte, 0, len(firstRawLine)+len(rest))
		respBytes = append(respBytes, firstRawLine...)
		respBytes = append(respBytes, rest...)
	}

	switch protocol {
	case "openai":
		return extractOpenAIProbePreview(respBytes)
	case "anthropic":
		return extractAnthropicProbePreview(respBytes)
	default:
		return "", fmt.Errorf("不支持的协议类型 %q（仅支持 openai 或 anthropic）", protocol)
	}
}

func looksLikeSSELine(trimmedLine string) bool {
	return strings.HasPrefix(trimmedLine, "data:") ||
		strings.HasPrefix(trimmedLine, "event:") ||
		strings.HasPrefix(trimmedLine, ":") ||
		strings.HasPrefix(trimmedLine, "id:") ||
		strings.HasPrefix(trimmedLine, "retry:")
}

func looksLikeJSON(data []byte) bool {
	trimmed := bytes.TrimSpace(data)
	return len(trimmed) > 0 && (trimmed[0] == '{' || trimmed[0] == '[')
}

// consumeSSEStream parses SSE events line-by-line from br (starting with firstLine) and invokes
// onEvent for each event payload. Returning stop=true terminates reading early.
func consumeSSEStream(
	ctx context.Context,
	br *bufio.Reader,
	firstLine string,
	endpoint string,
	onEvent func(eventName string, data []byte) (stop bool, err error),
) error {
	var eventName string
	var dataLines []string

	dispatchEvent := func(ev string, payload []byte) (bool, error) {
		if strings.EqualFold(ev, "error") {
			return false, fmt.Errorf("模型接口返回流式错误：%s", extractAPIErrorDetail(payload))
		}
		if detail := extractEmbeddedError(payload); detail != "" {
			return false, fmt.Errorf("模型接口返回流式错误：%s", detail)
		}
		return onEvent(ev, payload)
	}

	flushEvent := func() (bool, error) {
		curEvent := eventName
		eventName = ""
		if len(dataLines) == 0 {
			if strings.EqualFold(curEvent, "message_stop") {
				return true, nil
			}
			return false, nil
		}
		joined := strings.TrimSpace(strings.Join(dataLines, "\n"))
		dataLines = dataLines[:0]
		if joined == "" {
			return false, nil
		}
		if joined == "[DONE]" {
			return true, nil
		}
		return dispatchEvent(curEvent, []byte(joined))
	}

	processLine := func(rawLine string) (bool, error) {
		line := strings.TrimRight(rawLine, "\r\n")
		if line == "" {
			return flushEvent()
		}
		if strings.HasPrefix(line, ":") {
			return false, nil
		}
		field, value, hasColon := strings.Cut(line, ":")
		if !hasColon {
			return false, nil
		}
		if strings.HasPrefix(value, " ") {
			value = value[1:]
		}
		switch field {
		case "event":
			if len(dataLines) > 0 {
				if stop, err := flushEvent(); err != nil || stop {
					return stop, err
				}
			}
			eventName = strings.TrimSpace(value)
		case "data":
			trimmedVal := strings.TrimSpace(value)
			if trimmedVal == "[DONE]" {
				if len(dataLines) > 0 {
					if stop, err := flushEvent(); err != nil || stop {
						return stop, err
					}
				}
				return true, nil
			}
			dataLines = append(dataLines, value)
			// Dispatch single-line JSON chunks immediately without requiring a trailing blank line.
			if len(dataLines) == 1 && looksLikeJSON([]byte(trimmedVal)) && json.Valid([]byte(trimmedVal)) {
				curEvent := eventName
				dataLines = dataLines[:0]
				eventName = ""
				return dispatchEvent(curEvent, []byte(trimmedVal))
			}
		}
		return false, nil
	}

	if firstLine != "" {
		stop, err := processLine(firstLine)
		if err != nil {
			return err
		}
		if stop {
			return nil
		}
	}

	for {
		line, readErr := br.ReadString('\n')
		if len(line) > 0 {
			stop, err := processLine(line)
			if err != nil {
				return err
			}
			if stop {
				return nil
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				_, err := flushEvent()
				return err
			}
			return formatProbeReadError(ctx, endpoint, readErr)
		}
	}
}

func normalizeProtocol(protocol string) string {
	switch strings.ToLower(strings.TrimSpace(protocol)) {
	case "", "openai", "openai-completions":
		return "openai"
	case "anthropic", "anthropic-messages":
		return "anthropic"
	default:
		return ""
	}
}

func buildOpenAIChatEndpoint(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	low := strings.ToLower(trimmed)
	if strings.HasSuffix(low, "/chat/completions") {
		return trimmed
	}
	return trimmed + "/chat/completions"
}

func buildAnthropicMessagesEndpoint(baseURL string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	low := strings.ToLower(trimmed)
	if strings.HasSuffix(low, "/messages") {
		return trimmed
	}
	if strings.HasSuffix(low, "/v1") {
		return trimmed + "/messages"
	}
	return trimmed + "/v1/messages"
}

func extractAPIErrorDetail(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return "空响应"
	}
	if detail := extractEmbeddedError(trimmed); detail != "" {
		return detail
	}
	var parsed map[string]any
	if err := json.Unmarshal(trimmed, &parsed); err == nil {
		if detail := extractErrorValueMessage(parsed); detail != "" {
			return detail
		}
	}
	return truncatePreview(string(trimmed), 200)
}

func extractEmbeddedError(raw []byte) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var parsed map[string]any
	if err := json.Unmarshal(trimmed, &parsed); err != nil {
		return ""
	}
	if errVal, ok := parsed["error"]; ok && errVal != nil {
		if msg := extractErrorValueMessage(errVal); msg != "" {
			return msg
		}
	}
	typ, _ := parsed["type"].(string)
	obj, _ := parsed["object"].(string)
	if strings.EqualFold(strings.TrimSpace(typ), "error") || strings.EqualFold(strings.TrimSpace(obj), "error") {
		if msg := extractErrorValueMessage(parsed); msg != "" {
			return msg
		}
		return truncatePreview(string(trimmed), 200)
	}
	return ""
}

func extractErrorValueMessage(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return truncatePreview(strings.TrimSpace(val), 200)
	case map[string]any:
		if len(val) == 0 {
			return ""
		}
		for _, key := range []string{"message", "msg", "detail"} {
			if s, ok := val[key].(string); ok && strings.TrimSpace(s) != "" {
				return truncatePreview(strings.TrimSpace(s), 200)
			}
		}
		if nested, ok := val["error"]; ok && nested != nil {
			if msg := extractErrorValueMessage(nested); msg != "" {
				return msg
			}
		}
		if b, err := json.Marshal(val); err == nil {
			return truncatePreview(string(b), 200)
		}
	default:
		if b, err := json.Marshal(val); err == nil {
			s := strings.TrimSpace(string(b))
			if s != "" && s != "null" {
				return truncatePreview(s, 200)
			}
		}
	}
	return ""
}

type openAIMessagePayload struct {
	Content          json.RawMessage `json:"content"`
	ReasoningContent json.RawMessage `json:"reasoning_content"`
	Reasoning        json.RawMessage `json:"reasoning"`
}

type openAIChoice struct {
	Delta   openAIMessagePayload `json:"delta"`
	Message openAIMessagePayload `json:"message"`
	Text    string               `json:"text"`
	Error   any                  `json:"error"`
}

func collectOpenAIChoicesPreview(choices []openAIChoice, textBuf, reasoningBuf *strings.Builder, joinPartsWithSpace bool) error {
	for _, c := range choices {
		if c.Error != nil {
			if detail := extractErrorValueMessage(c.Error); detail != "" {
				return fmt.Errorf("模型接口返回流式错误：%s", detail)
			}
		}
		textPart := firstNonEmpty(
			extractTextFromJSONRaw(c.Delta.Content, joinPartsWithSpace),
			extractTextFromJSONRaw(c.Message.Content, joinPartsWithSpace),
			c.Text,
		)
		if textPart != "" {
			if joinPartsWithSpace {
				appendPreviewPart(textBuf, textPart)
			} else {
				textBuf.WriteString(textPart)
			}
		}
		reasoningPart := firstNonEmpty(
			extractTextFromJSONRaw(c.Delta.ReasoningContent, joinPartsWithSpace),
			extractTextFromJSONRaw(c.Delta.Reasoning, joinPartsWithSpace),
			extractTextFromJSONRaw(c.Message.ReasoningContent, joinPartsWithSpace),
			extractTextFromJSONRaw(c.Message.Reasoning, joinPartsWithSpace),
		)
		if reasoningPart != "" {
			if joinPartsWithSpace {
				appendPreviewPart(reasoningBuf, reasoningPart)
			} else {
				reasoningBuf.WriteString(reasoningPart)
			}
		}
	}
	return nil
}

func extractOpenAISSEPreview(ctx context.Context, br *bufio.Reader, firstLine, endpoint string) (string, error) {
	var textBuf, reasoningBuf strings.Builder
	err := consumeSSEStream(ctx, br, firstLine, endpoint, func(_ string, data []byte) (bool, error) {
		var chunk struct {
			Choices []openAIChoice `json:"choices"`
		}
		if err := json.Unmarshal(data, &chunk); err != nil {
			if looksLikeJSON(data) {
				return false, fmt.Errorf("解析 OpenAI 流式响应 JSON 失败：%v", err)
			}
			return false, nil
		}
		if err := collectOpenAIChoicesPreview(chunk.Choices, &textBuf, &reasoningBuf, false); err != nil {
			return false, err
		}
		return hasEnoughPreview(textBuf.String(), reasoningBuf.String()), nil
	})
	if err != nil {
		return "", err
	}
	return pickProbePreview(textBuf.String(), reasoningBuf.String())
}

func extractOpenAIProbePreview(body []byte) (string, error) {
	if detail := extractEmbeddedError(body); detail != "" {
		return "", fmt.Errorf("模型接口返回错误：%s", detail)
	}
	var rawKeys map[string]json.RawMessage
	if err := json.Unmarshal(body, &rawKeys); err != nil {
		return "", fmt.Errorf("解析 OpenAI 响应 JSON 失败：%v", err)
	}
	if _, hasChoices := rawKeys["choices"]; !hasChoices {
		return "", errors.New("OpenAI 响应中缺少 choices 字段，请确认接口兼容 /chat/completions")
	}

	var parsed struct {
		Choices []openAIChoice `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("解析 OpenAI 响应 JSON 失败：%v", err)
	}

	var textBuf, reasoningBuf strings.Builder
	if err := collectOpenAIChoicesPreview(parsed.Choices, &textBuf, &reasoningBuf, true); err != nil {
		return "", err
	}
	return pickProbePreview(textBuf.String(), reasoningBuf.String())
}

func extractAnthropicSSEPreview(ctx context.Context, br *bufio.Reader, firstLine, endpoint string) (string, error) {
	var textBuf, thinkingBuf strings.Builder
	err := consumeSSEStream(ctx, br, firstLine, endpoint, func(eventName string, data []byte) (bool, error) {
		var chunk struct {
			Type         string `json:"type"`
			ContentBlock struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"content_block"`
			Delta struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				Thinking string `json:"thinking"`
			} `json:"delta"`
		}
		if err := json.Unmarshal(data, &chunk); err != nil {
			if looksLikeJSON(data) {
				return false, fmt.Errorf("解析 Anthropic 流式响应 JSON 失败：%v", err)
			}
			return false, nil
		}

		evtType := strings.TrimSpace(chunk.Type)
		if evtType == "" {
			evtType = strings.TrimSpace(eventName)
		}
		switch evtType {
		case "message_stop":
			return true, nil
		case "content_block_start":
			if chunk.ContentBlock.Text != "" {
				textBuf.WriteString(chunk.ContentBlock.Text)
			}
			if chunk.ContentBlock.Thinking != "" {
				thinkingBuf.WriteString(chunk.ContentBlock.Thinking)
			}
		case "content_block_delta", "":
			if chunk.Delta.Text != "" {
				textBuf.WriteString(chunk.Delta.Text)
			}
			if chunk.Delta.Thinking != "" {
				thinkingBuf.WriteString(chunk.Delta.Thinking)
			}
		}
		return hasEnoughPreview(textBuf.String(), thinkingBuf.String()), nil
	})
	if err != nil {
		return "", err
	}
	return pickProbePreview(textBuf.String(), thinkingBuf.String())
}

func extractAnthropicProbePreview(body []byte) (string, error) {
	if detail := extractEmbeddedError(body); detail != "" {
		return "", fmt.Errorf("模型接口返回错误：%s", detail)
	}
	var rawKeys map[string]json.RawMessage
	if err := json.Unmarshal(body, &rawKeys); err != nil {
		return "", fmt.Errorf("解析 Anthropic 响应 JSON 失败：%v", err)
	}
	if _, hasContent := rawKeys["content"]; !hasContent {
		return "", errors.New("Anthropic 响应中缺少 content 字段，请确认接口兼容 /v1/messages")
	}

	var parsed struct {
		Content []struct {
			Type     string `json:"type"`
			Text     string `json:"text"`
			Thinking string `json:"thinking"`
		} `json:"content"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("解析 Anthropic 响应 JSON 失败：%v", err)
	}

	var textBuf, thinkingBuf strings.Builder
	for _, block := range parsed.Content {
		if t := strings.TrimSpace(block.Text); t != "" {
			appendPreviewPart(&textBuf, t)
		}
		if th := strings.TrimSpace(block.Thinking); th != "" {
			appendPreviewPart(&thinkingBuf, th)
		}
	}
	return pickProbePreview(textBuf.String(), thinkingBuf.String())
}

func hasEnoughPreview(text, reasoning string) bool {
	if utf8.RuneCountInString(strings.TrimSpace(text)) >= maxProbePreviewRunes {
		return true
	}
	return strings.TrimSpace(text) == "" && utf8.RuneCountInString(strings.TrimSpace(reasoning)) >= maxProbePreviewRunes*4
}

func pickProbePreview(text, reasoning string) (string, error) {
	if trimmed := strings.TrimSpace(text); trimmed != "" {
		return trimmed, nil
	}
	if trimmed := strings.TrimSpace(reasoning); trimmed != "" {
		return trimmed, nil
	}
	return "", errors.New(errEmptyStreamProbeMsg)
}

func appendPreviewPart(sb *strings.Builder, part string) {
	trimmed := strings.TrimSpace(part)
	if trimmed == "" {
		return
	}
	if sb.Len() > 0 {
		sb.WriteString(" ")
	}
	sb.WriteString(trimmed)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func extractTextFromJSONRaw(raw json.RawMessage, joinPartsWithSpace bool) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return s
	}
	var strList []string
	if err := json.Unmarshal(trimmed, &strList); err == nil {
		return joinTextSegments(strList, joinPartsWithSpace)
	}
	var parts []json.RawMessage
	if err := json.Unmarshal(trimmed, &parts); err == nil {
		segments := make([]string, 0, len(parts))
		for _, p := range parts {
			if seg := extractTextFromJSONObject(p, joinPartsWithSpace); seg != "" {
				segments = append(segments, seg)
			}
		}
		return joinTextSegments(segments, joinPartsWithSpace)
	}
	return extractTextFromJSONObject(trimmed, joinPartsWithSpace)
}

func extractTextFromJSONObject(raw json.RawMessage, joinPartsWithSpace bool) string {
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return s
	}
	var obj struct {
		Text     string          `json:"text"`
		Thinking string          `json:"thinking"`
		Content  json.RawMessage `json:"content"`
		Summary  json.RawMessage `json:"summary"`
	}
	if err := json.Unmarshal(raw, &obj); err != nil {
		return ""
	}
	if obj.Text != "" {
		return obj.Text
	}
	if obj.Thinking != "" {
		return obj.Thinking
	}
	if len(bytes.TrimSpace(obj.Content)) > 0 {
		if c := extractTextFromJSONRaw(obj.Content, joinPartsWithSpace); c != "" {
			return c
		}
	}
	if len(bytes.TrimSpace(obj.Summary)) > 0 {
		if c := extractTextFromJSONRaw(obj.Summary, joinPartsWithSpace); c != "" {
			return c
		}
	}
	return ""
}

func joinTextSegments(segments []string, joinPartsWithSpace bool) string {
	if !joinPartsWithSpace {
		return strings.Join(segments, "")
	}
	var sb strings.Builder
	for _, seg := range segments {
		appendPreviewPart(&sb, seg)
	}
	return sb.String()
}

func truncatePreview(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "..."
}
