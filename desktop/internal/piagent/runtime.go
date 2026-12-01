package piagent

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
	"strings"
	"time"
)

const (
	bundledPiRelCLI = "node_modules/@mariozechner/pi-coding-agent/dist/cli.js"
	bundledPiRelPkg = "node_modules/@mariozechner/pi-coding-agent/package.json"
)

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

// ProbeCustomModel sends a lightweight 1-turn request directly to the configured OpenAI
// (/chat/completions) or Anthropic (/messages) endpoint to verify reachability, auth,
// and model validity.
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
		"Accept":       "application/json",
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
			"max_tokens": 16,
			"stream":     false,
		}
	case "anthropic":
		endpoint = buildAnthropicMessagesEndpoint(baseURL)
		if key := strings.TrimSpace(cfg.APIKey); key != "" {
			headers["x-api-key"] = key
		}
		headers["anthropic-version"] = "2023-06-01"
		payload = map[string]any{
			"model":      modelID,
			"max_tokens": 16,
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

	respBytes, readErr := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if readErr != nil {
		return latencyMs, "", fmt.Errorf("读取模型响应失败：%v", readErr)
	}

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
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

	switch protocol {
	case "openai":
		preview, err = extractOpenAIProbePreview(respBytes)
	case "anthropic":
		preview, err = extractAnthropicProbePreview(respBytes)
	}
	if err != nil {
		return latencyMs, "", err
	}
	return latencyMs, truncatePreview(preview, 120), nil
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
	var parsed map[string]any
	if err := json.Unmarshal(trimmed, &parsed); err == nil {
		if errObj, ok := parsed["error"].(map[string]any); ok {
			if msg, ok := errObj["message"].(string); ok && strings.TrimSpace(msg) != "" {
				return truncatePreview(strings.TrimSpace(msg), 200)
			}
		}
		if msg, ok := parsed["message"].(string); ok && strings.TrimSpace(msg) != "" {
			return truncatePreview(strings.TrimSpace(msg), 200)
		}
		if msg, ok := parsed["error"].(string); ok && strings.TrimSpace(msg) != "" {
			return truncatePreview(strings.TrimSpace(msg), 200)
		}
	}
	return truncatePreview(string(trimmed), 200)
}

func extractOpenAIProbePreview(body []byte) (string, error) {
	var parsed struct {
		Choices []struct {
			Message struct {
				Content          json.RawMessage `json:"content"`
				ReasoningContent string          `json:"reasoning_content"`
			} `json:"message"`
			Text string `json:"text"`
		} `json:"choices"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return "", fmt.Errorf("解析 OpenAI 响应 JSON 失败：%v", err)
	}
	if len(parsed.Choices) == 0 {
		return "", errors.New("OpenAI 响应中缺少 choices 字段，请确认接口兼容 /chat/completions")
	}
	c := parsed.Choices[0]
	if text := extractFlexibleContentText(c.Message.Content); text != "" {
		return text, nil
	}
	if strings.TrimSpace(c.Message.ReasoningContent) != "" {
		return strings.TrimSpace(c.Message.ReasoningContent), nil
	}
	if strings.TrimSpace(c.Text) != "" {
		return strings.TrimSpace(c.Text), nil
	}
	return "OK", nil
}

func extractAnthropicProbePreview(body []byte) (string, error) {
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
	if len(parsed.Content) == 0 {
		return "", errors.New("Anthropic 响应中缺少 content 字段，请确认接口兼容 /v1/messages")
	}
	var sb strings.Builder
	for _, block := range parsed.Content {
		if strings.TrimSpace(block.Text) != "" {
			if sb.Len() > 0 {
				sb.WriteString(" ")
			}
			sb.WriteString(strings.TrimSpace(block.Text))
		}
	}
	if sb.Len() > 0 {
		return sb.String(), nil
	}
	for _, block := range parsed.Content {
		if strings.TrimSpace(block.Thinking) != "" {
			return strings.TrimSpace(block.Thinking), nil
		}
	}
	return "OK", nil
}

func extractFlexibleContentText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return strings.TrimSpace(s)
	}
	var parts []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if err := json.Unmarshal(trimmed, &parts); err == nil {
		var sb strings.Builder
		for _, p := range parts {
			if strings.TrimSpace(p.Text) != "" {
				if sb.Len() > 0 {
					sb.WriteString(" ")
				}
				sb.WriteString(strings.TrimSpace(p.Text))
			}
		}
		return sb.String()
	}
	return ""
}

func truncatePreview(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "..."
}
