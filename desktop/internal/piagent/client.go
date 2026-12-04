package piagent

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agy-captain-desktop/internal/acp"
)

//go:embed assets/mcp-bridge-ext.mjs
var embeddedMCPBridgeExt []byte

const (
	customProviderName       = "agy-custom"
	customAPIKeyEnvVar       = "AGY_PI_CUSTOM_API_KEY"
	permTitlePrefix          = "AGY_PERM::"
	readBufferInitialSize    = 64 * 1024
	defaultContextWindow     = 128000
	defaultMaxTokens         = 16384
	defaultCloseGraceTimeout = 1500 * time.Millisecond
	defaultKillWaitTimeout   = 2500 * time.Millisecond
	defaultRPCInitTimeout    = 20 * time.Second
)

var piCreateRequestSeq atomic.Uint64

type queuedUpdate struct {
	sessionID string
	update    acp.SessionUpdate
	barrier   chan struct{}
}

type piRPCResponse struct {
	ID      string          `json:"id,omitempty"`
	Type    string          `json:"type"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Data    json.RawMessage `json:"data,omitempty"`
	Error   string          `json:"error,omitempty"`
}

type pendingUIRequest struct {
	id      string
	method  string
	options []string
}

type activeTurnState struct {
	sessionID string
	doneCh    chan struct{}

	mu         sync.Mutex
	finished   bool
	cancelled  bool
	stopReason string
	errMsg     string
	usage      *acp.PromptUsage
}

func (t *activeTurnState) finish(stopReason, errMsg string, usage *acp.PromptUsage) {
	t.mu.Lock()
	if t.finished {
		t.mu.Unlock()
		return
	}
	t.finished = true
	if t.cancelled && stopReason != "cancelled" {
		stopReason = "cancelled"
	}
	t.stopReason = stopReason
	t.errMsg = errMsg
	t.usage = usage
	t.mu.Unlock()
	close(t.doneCh)
}

// Client implements the ACPClient, FlushUpdates, CancelAndWait, and LoadSessionWithOptions
// contracts backed by an embedded Pi (`pi --mode rpc`) subprocess.
type Client struct {
	cfg  Config
	opts acp.ClientOptions

	mu           sync.Mutex
	runtime      PiRuntimeInfo
	hostInfo     PiHostRuntimeInfo
	host         *Host
	useHost      bool
	tempAgentDir string
	extPath      string
	permModeFile string
	sessionsDir  string
	ownSessions  bool

	cmd          *exec.Cmd
	stdin        io.WriteCloser
	stdout       io.ReadCloser
	stderr       io.ReadCloser
	procDoneCh   chan struct{}
	procWG       sync.WaitGroup
	started         bool
	closed          bool
	sessionID       string
	hostCreateReqID string
	sessionFile     string
	cwd          string
	mode         string
	thoughtLevel string

	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu sync.Mutex
	pending   map[string]chan piRPCResponse

	permMu      sync.Mutex
	pendingPerm map[string]pendingUIRequest

	turnMu     sync.Mutex
	activeTurn *activeTurnState

	updateMu      sync.Mutex
	updateCond    *sync.Cond
	updateQ       []queuedUpdate
	updateStarted bool
	updateStop    bool
	updateExited  bool
	updateWG      sync.WaitGroup
}

// NewClient constructs a Pi RPC-backed client compatible with ACPManager's ACPClient interface.
func NewClient(cfg Config, opts acp.ClientOptions) *Client {
	return NewClientWithHost(cfg, opts, nil)
}

// NewClientWithHost constructs a Pi client backed by a shared persistent Host process when
// available (or SharedHost() if host is nil), falling back to standalone subprocess mode when
// PI_BIN_PATH or PI_HOST_DISABLED=1 is configured.
func NewClientWithHost(cfg Config, opts acp.ClientOptions, host *Host) *Client {
	if cfg.ContextWindow <= 0 {
		cfg.ContextWindow = defaultContextWindow
	}
	defaultThinking := "off"
	if cfg.SupportsThinking {
		defaultThinking = "medium"
	}
	hostInfo := DetectPiHostRuntime()
	useHost := hostInfo.Available
	if useHost && host == nil {
		host = SharedHost()
	}
	if !useHost {
		host = nil
	}
	c := &Client{
		cfg:          cfg,
		opts:         opts,
		host:         host,
		hostInfo:     hostInfo,
		useHost:      useHost,
		mode:         "default",
		thoughtLevel: defaultThinking,
		pending:      make(map[string]chan piRPCResponse),
		pendingPerm:  make(map[string]pendingUIRequest),
	}
	c.updateCond = sync.NewCond(&c.updateMu)
	return c
}

// HostPID returns the OS PID of the backing persistent Host process, or 0 in subprocess mode.
func (c *Client) HostPID() int {
	if c == nil || !c.useHost || c.host == nil {
		return 0
	}
	return c.host.PID()
}

// Start validates the Pi runtime and initializes the isolated PI_CODING_AGENT_DIR workspace
// (or lightweight session directory binding when backed by the persistent multi-session Host).
func (c *Client) Start(ctx context.Context) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	if c.closed {
		return errors.New("piagent client already closed")
	}
	if c.started {
		return errors.New("piagent client already started")
	}

	if strings.TrimSpace(c.cfg.BaseURL) == "" {
		return errors.New("自定义模型 BaseURL 不能为空")
	}
	if strings.TrimSpace(c.cfg.ModelID) == "" {
		return errors.New("自定义模型 ModelID 不能为空")
	}
	if normalizeProtocol(c.cfg.Protocol) == "" {
		return fmt.Errorf("不支持的模型协议：%s", c.cfg.Protocol)
	}

	if c.useHost && c.host != nil {
		sessionsDir, ownSessions, err := c.resolveOrCreateSessionsDir("")
		if err != nil {
			return err
		}
		c.sessionsDir = sessionsDir
		c.ownSessions = ownSessions
		c.started = true
		c.startUpdateDispatcher()
		return nil
	}

	rt := DetectPiRuntime()
	if !rt.Available {
		return errors.New("未检测到可用的 Pi 运行时（请确认已安装 node 及 @mariozechner/pi-coding-agent，或在 PATH 中提供 pi）")
	}

	tempDir, err := os.MkdirTemp("", "agy-pi-agent-*")
	if err != nil {
		return fmt.Errorf("创建 Pi 隔离配置目录失败：%w", err)
	}

	cleanupOnErr := func() {
		_ = os.RemoveAll(tempDir)
	}

	if err := c.writeModelsJSON(tempDir); err != nil {
		cleanupOnErr()
		return err
	}

	extPath := filepath.Join(tempDir, "mcp-bridge-ext.mjs")
	if err := os.WriteFile(extPath, embeddedMCPBridgeExt, 0o600); err != nil {
		cleanupOnErr()
		return fmt.Errorf("写入 Pi MCP 桥接扩展失败：%w", err)
	}

	permModeFile := filepath.Join(tempDir, "permission-mode.txt")
	if err := os.WriteFile(permModeFile, []byte(c.mode), 0o600); err != nil {
		cleanupOnErr()
		return fmt.Errorf("写入权限模式文件失败：%w", err)
	}

	sessionsDir, ownSessions, err := c.resolveOrCreateSessionsDir(filepath.Join(tempDir, "sessions"))
	if err != nil {
		cleanupOnErr()
		return err
	}

	c.runtime = rt
	c.tempAgentDir = tempDir
	c.extPath = extPath
	c.permModeFile = permModeFile
	c.sessionsDir = sessionsDir
	c.ownSessions = ownSessions
	c.started = true

	c.startUpdateDispatcher()
	return nil
}

func (c *Client) resolveOrCreateSessionsDir(fallback string) (string, bool, error) {
	sessionsDir := strings.TrimSpace(os.Getenv("PI_SESSIONS_DIR"))
	if sessionsDir == "" {
		sessionsDir = strings.TrimSpace(c.cfg.SessionsDir)
	}
	ownSessions := false
	if sessionsDir == "" {
		if fallback != "" {
			sessionsDir = fallback
			ownSessions = true
		} else {
			tmpSess, err := os.MkdirTemp("", "agy-pi-sess-*")
			if err != nil {
				return "", false, fmt.Errorf("创建 Pi 会话目录失败：%w", err)
			}
			sessionsDir = tmpSess
			ownSessions = true
		}
	}
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		if ownSessions && fallback == "" {
			_ = os.RemoveAll(sessionsDir)
		}
		return "", false, fmt.Errorf("创建 Pi 会话目录失败：%w", err)
	}
	return sessionsDir, ownSessions, nil
}

func (c *Client) writeModelsJSON(agentDir string) error {
	protocol := normalizeProtocol(c.cfg.Protocol)
	apiType := "openai-completions"
	baseURL := strings.TrimRight(strings.TrimSpace(c.cfg.BaseURL), "/")
	var compat map[string]any
	if protocol == "anthropic" {
		apiType = "anthropic-messages"
		// Pi's anthropic-messages appends /v1/messages internally unless baseUrl ends without /messages.
		baseURL = strings.TrimSuffix(baseURL, "/messages")
		compat = map[string]any{
			"supportsEagerToolInputStreaming": false,
		}
	} else {
		baseURL = strings.TrimSuffix(baseURL, "/chat/completions")
		compat = map[string]any{
			"supportsDeveloperRole":    false,
			"supportsUsageInStreaming": true,
		}
	}

	displayName := strings.TrimSpace(c.cfg.Name)
	if displayName == "" {
		displayName = strings.TrimSpace(c.cfg.ModelID)
	}
	ctxWindow := c.cfg.ContextWindow
	if ctxWindow <= 0 {
		ctxWindow = defaultContextWindow
	}
	maxTokens := defaultMaxTokens
	if maxTokens > ctxWindow/2 && ctxWindow >= 2048 {
		maxTokens = ctxWindow / 2
	}

	modelEntry := map[string]any{
		"id":            strings.TrimSpace(c.cfg.ModelID),
		"name":          displayName,
		"reasoning":     c.cfg.SupportsThinking,
		"input":         []string{"text", "image"},
		"contextWindow": ctxWindow,
		"maxTokens":     maxTokens,
		"cost": map[string]any{
			"input":      0,
			"output":     0,
			"cacheRead":  0,
			"cacheWrite": 0,
		},
	}

	providerEntry := map[string]any{
		"baseUrl": baseURL,
		"api":     apiType,
		"apiKey":  customAPIKeyEnvVar,
		"compat":  compat,
		"models":  []any{modelEntry},
	}

	doc := map[string]any{
		"providers": map[string]any{
			customProviderName: providerEntry,
		},
	}

	data, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return fmt.Errorf("序列化 Pi models.json 失败：%w", err)
	}
	if err := os.WriteFile(filepath.Join(agentDir, "models.json"), data, 0o600); err != nil {
		return fmt.Errorf("写入 Pi models.json 失败：%w", err)
	}
	return nil
}

// Initialize returns ACP-compatible agent capabilities for the embedded Pi runtime.
func (c *Client) Initialize(ctx context.Context) (*acp.InitializeResult, error) {
	if ctx != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	c.mu.Lock()
	started := c.started
	closed := c.closed
	version := c.runtime.Version
	if c.useHost && c.hostInfo.Version != "" {
		version = c.hostInfo.Version
	}
	c.mu.Unlock()

	if closed {
		return nil, errors.New("piagent client already closed")
	}
	if !started {
		return nil, errors.New("piagent client not started")
	}
	if version == "" {
		version = "0.73.1"
	}

	return &acp.InitializeResult{
		ProtocolVersion: acp.ProtocolVersion,
		AgentInfo: acp.AgentInfo{
			Name:    "pi-coding-agent",
			Version: version,
		},
		AgentCapabilities: map[string]any{
			"loadSession": true,
			"promptCapabilities": map[string]any{
				"image": true,
			},
		},
	}, nil
}

// NewSession starts a new Pi RPC session rooted at cwd.
func (c *Client) NewSession(ctx context.Context, cwd string) (*acp.SessionNewResult, error) {
	return c.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: cwd})
}

// NewSessionWithOptions starts a fresh Pi RPC subprocess with the provided session options.
func (c *Client) NewSessionWithOptions(ctx context.Context, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	sessionID := "pi_" + randomHex(8)
	return c.launchSession(ctx, sessionID, opts, false)
}

// ResumeSession resumes a persisted Pi session by ID rooted at cwd.
func (c *Client) ResumeSession(ctx context.Context, sessionID, cwd string) (*acp.SessionNewResult, error) {
	return c.ResumeSessionWithOptions(ctx, sessionID, acp.SessionOptions{Cwd: cwd})
}

// ResumeSessionWithOptions resumes a persisted Pi session by ID using --session <sessionFile>.
func (c *Client) ResumeSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	return c.launchSession(ctx, sessionID, opts, true)
}

// LoadSessionWithOptions loads a persisted Pi session by ID using --session <sessionFile>.
func (c *Client) LoadSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	return c.launchSession(ctx, sessionID, opts, true)
}

func (c *Client) launchSession(ctx context.Context, sessionID string, opts acp.SessionOptions, mustExist bool) (*acp.SessionNewResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errors.New("piagent client already closed")
	}
	if !c.started {
		c.mu.Unlock()
		return nil, errors.New("piagent client not started")
	}
	useHost := c.useHost && c.host != nil
	sessionsDir := c.sessionsDir
	c.mu.Unlock()

	trimmedID := strings.TrimSpace(sessionID)
	if trimmedID == "" {
		trimmedID = "pi_" + randomHex(8)
	}
	sessionFile := resolveSessionFilePath(sessionsDir, trimmedID)
	if mustExist {
		if st, err := os.Stat(sessionFile); err != nil || st.IsDir() {
			return nil, fmt.Errorf("未找到可恢复的 Pi 会话文件：%s", trimmedID)
		}
	}

	if useHost {
		return c.launchHostSession(ctx, trimmedID, sessionFile, sessionsDir, opts, mustExist)
	}
	return c.launchSubprocessSession(ctx, trimmedID, sessionFile, sessionsDir, opts)
}

func (c *Client) launchHostSession(ctx context.Context, trimmedID, sessionFile, sessionsDir string, opts acp.SessionOptions, mustExist bool) (*acp.SessionNewResult, error) {
	c.mu.Lock()
	prevSID := c.sessionID
	prevCreateReqID := c.hostCreateReqID
	host := c.host
	currentMode := c.mode
	currentThinking := c.thoughtLevel
	c.mu.Unlock()

	if prevSID != "" {
		c.disposeHostSessionWithCreateID(prevSID, prevCreateReqID)
	}

	initCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		initCtx, cancel = context.WithTimeout(ctx, defaultRPCInitTimeout)
		defer cancel()
	}

	if err := host.EnsureRunning(initCtx); err != nil {
		return nil, fmt.Errorf("启动 Pi Host 失败：%w", err)
	}

	host.RegisterSession(trimmedID, c)

	var skillDirs []string
	if pstackSkillsDir := detectPstackSkillsDir(); pstackSkillsDir != "" {
		skillDirs = []string{pstackSkillsDir}
	}

	mcpServers := opts.MCPServers
	if mcpServers == nil {
		mcpServers = []acp.MCPServerConfig{}
	}

	apiKeyVal := strings.TrimSpace(c.cfg.APIKey)
	if apiKeyVal == "" {
		apiKeyVal = "dummy-key"
	}
	ctxWindow := c.cfg.ContextWindow
	if ctxWindow <= 0 {
		ctxWindow = defaultContextWindow
	}

	additionalDirs := make([]string, 0, len(opts.AdditionalDirectories))
	for _, d := range opts.AdditionalDirectories {
		if trimmed := strings.TrimSpace(d); trimmed != "" {
			additionalDirs = append(additionalDirs, trimmed)
		}
	}

	createReqID := fmt.Sprintf("cr_%d", piCreateRequestSeq.Add(1))
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		host.UnregisterSession(trimmedID, c)
		return nil, errors.New("piagent client already closed")
	}
	c.sessionID = trimmedID
	c.hostCreateReqID = createReqID
	c.mu.Unlock()

	cmdPayload := map[string]any{
		"type":               "create_session",
		"createRequestId":    createReqID,
		"sessionId":          trimmedID,
		"sessionFile":        sessionFile,
		"sessionsDir":        sessionsDir,
		"cwd":                strings.TrimSpace(opts.Cwd),
		"additionalDirs":     additionalDirs,
		"mustExist":          mustExist,
		"thinkingLevel":      currentThinking,
		"permissionMode":     currentMode,
		"systemPromptAppend": strings.TrimSpace(opts.SystemPromptAppend),
		"mcpServers":         mcpServers,
		"skillDirs":          skillDirs,
		"model": map[string]any{
			"name":             strings.TrimSpace(c.cfg.Name),
			"protocol":         normalizeProtocol(c.cfg.Protocol),
			"baseUrl":          strings.TrimSpace(c.cfg.BaseURL),
			"apiKey":           apiKeyVal,
			"modelId":          strings.TrimSpace(c.cfg.ModelID),
			"contextWindow":    ctxWindow,
			"supportsThinking": c.cfg.SupportsThinking,
		},
	}

	resp, err := host.SendCommand(initCtx, cmdPayload)
	if err != nil {
		c.mu.Lock()
		if c.hostCreateReqID == createReqID {
			c.hostCreateReqID = ""
			if c.sessionID == trimmedID {
				c.sessionID = ""
			}
		}
		c.mu.Unlock()
		host.UnregisterSession(trimmedID, c)
		if initCtx.Err() != nil {
			go c.disposeHostSessionWithCreateID(trimmedID, createReqID)
		}
		return nil, fmt.Errorf("Pi RPC 初始化握手失败：%w", err)
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		c.disposeHostSessionWithCreateID(trimmedID, createReqID)
		return nil, errors.New("piagent client already closed")
	}
	c.sessionID = trimmedID
	c.sessionFile = sessionFile
	c.cwd = strings.TrimSpace(opts.Cwd)
	c.mu.Unlock()

	if len(bytes.TrimSpace(resp.Data)) > 0 {
		var state struct {
			SessionFile   string `json:"sessionFile"`
			ThinkingLevel string `json:"thinkingLevel"`
		}
		if json.Unmarshal(resp.Data, &state) == nil {
			c.mu.Lock()
			if strings.TrimSpace(state.SessionFile) != "" {
				c.sessionFile = strings.TrimSpace(state.SessionFile)
			}
			if strings.TrimSpace(state.ThinkingLevel) != "" {
				c.thoughtLevel = strings.TrimSpace(state.ThinkingLevel)
			}
			c.mu.Unlock()
		}
	}

	if err := c.FlushUpdates(initCtx); err != nil {
		return nil, err
	}

	return &acp.SessionNewResult{
		SessionID:     trimmedID,
		ConfigOptions: c.buildConfigOptions(),
	}, nil
}

func (c *Client) launchSubprocessSession(ctx context.Context, trimmedID, sessionFile, sessionsDir string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	c.mu.Lock()
	rt := c.runtime
	tempDir := c.tempAgentDir
	extPath := c.extPath
	permModeFile := c.permModeFile
	currentMode := c.mode
	currentThinking := c.thoughtLevel
	c.mu.Unlock()

	// If an older Pi subprocess is already running on this Client, stop it cleanly first.
	c.stopProcess(false)

	args := make([]string, 0, 24)
	args = append(args, rt.Args...)
	args = append(args,
		"--mode", "rpc",
		"--provider", customProviderName,
		"--model", strings.TrimSpace(c.cfg.ModelID),
		"--session", sessionFile,
		"--no-extensions",
		"--no-themes",
		"--no-prompt-templates",
		"-e", extPath,
		"--offline",
	)
	if currentThinking != "" && isValidPiThinkingLevel(currentThinking) {
		args = append(args, "--thinking", currentThinking)
	}

	if promptAppend := strings.TrimSpace(opts.SystemPromptAppend); promptAppend != "" {
		promptFile := filepath.Join(tempDir, "append-system-prompt.md")
		if err := os.WriteFile(promptFile, []byte(promptAppend), 0o600); err != nil {
			return nil, fmt.Errorf("写入追加系统提示词文件失败：%w", err)
		}
		args = append(args, "--append-system-prompt", promptFile)
	}

	if pstackSkillsDir := detectPstackSkillsDir(); pstackSkillsDir != "" {
		args = append(args, "--skill", pstackSkillsDir)
	}

	cmd := exec.Command(rt.Command, args...)
	applyHideWindow(cmd)

	cwd := strings.TrimSpace(opts.Cwd)
	if cwd != "" {
		if st, err := os.Stat(cwd); err == nil && st.IsDir() {
			cmd.Dir = cwd
		}
	}

	mcpServers := opts.MCPServers
	if mcpServers == nil {
		mcpServers = []acp.MCPServerConfig{}
	}
	mcpJSON, err := json.Marshal(mcpServers)
	if err != nil {
		return nil, fmt.Errorf("序列化 MCP 服务器配置失败：%w", err)
	}

	apiKeyVal := strings.TrimSpace(c.cfg.APIKey)
	if apiKeyVal == "" {
		apiKeyVal = "dummy-key"
	}

	addDirs := make([]string, 0, len(opts.AdditionalDirectories))
	for _, d := range opts.AdditionalDirectories {
		if trimmed := strings.TrimSpace(d); trimmed != "" {
			addDirs = append(addDirs, trimmed)
		}
	}
	addDirsJSON, err := json.Marshal(addDirs)
	if err != nil {
		return nil, fmt.Errorf("序列化附加目录配置失败：%w", err)
	}

	cmd.Env = mergeEnv(os.Environ(), map[string]string{
		"PI_CODING_AGENT_DIR":         tempDir,
		"PI_CODING_AGENT_SESSION_DIR": sessionsDir,
		"PI_OFFLINE":                  "1",
		"PI_SKIP_VERSION_CHECK":       "1",
		customAPIKeyEnvVar:            apiKeyVal,
		"AGY_MCP_SERVERS_JSON":        string(mcpJSON),
		"AGY_ADDITIONAL_DIRS_JSON":    string(addDirsJSON),
		"AGY_PERMISSION_MODE":         currentMode,
		"AGY_PERMISSION_MODE_FILE":    permModeFile,
	})

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("打开 Pi stdin 管道失败：%w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("打开 Pi stdout 管道失败：%w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("打开 Pi stderr 管道失败：%w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, fmt.Errorf("启动 Pi RPC 进程失败：%w", err)
	}

	procDone := make(chan struct{})

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		_ = stdin.Close()
		killProcessTree(cmd)
		_ = cmd.Wait()
		return nil, errors.New("piagent client already closed")
	}
	c.cmd = cmd
	c.stdin = stdin
	c.stdout = stdout
	c.stderr = stderr
	c.procDoneCh = procDone
	c.sessionID = trimmedID
	c.sessionFile = sessionFile
	c.cwd = cwd
	c.mu.Unlock()

	c.procWG.Add(2)
	go c.readStdoutLoop(stdout, procDone)
	go c.readStderrLoop(stderr)

	// Handshake with Pi RPC (`get_state`) to confirm startup + async extension MCP registration completed.
	initCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		initCtx, cancel = context.WithTimeout(ctx, defaultRPCInitTimeout)
		defer cancel()
	}

	resp, err := c.sendCommand(initCtx, map[string]any{"type": "get_state"})
	if err != nil {
		c.stopProcess(false)
		return nil, fmt.Errorf("Pi RPC 初始化握手失败：%w", err)
	}

	if len(bytes.TrimSpace(resp.Data)) > 0 {
		var state struct {
			SessionFile   string `json:"sessionFile"`
			ThinkingLevel string `json:"thinkingLevel"`
		}
		if json.Unmarshal(resp.Data, &state) == nil {
			c.mu.Lock()
			if strings.TrimSpace(state.SessionFile) != "" {
				c.sessionFile = strings.TrimSpace(state.SessionFile)
			}
			if strings.TrimSpace(state.ThinkingLevel) != "" {
				c.thoughtLevel = strings.TrimSpace(state.ThinkingLevel)
			}
			c.mu.Unlock()
		}
	}

	if err := c.FlushUpdates(initCtx); err != nil {
		return nil, err
	}

	return &acp.SessionNewResult{
		SessionID:     trimmedID,
		ConfigOptions: c.buildConfigOptions(),
	}, nil
}

// CloseSession terminates the active Pi session while keeping the persisted session file on disk.
func (c *Client) CloseSession(ctx context.Context, sessionID string) error {
	c.mu.Lock()
	useHost := c.useHost && c.host != nil
	activeSID := c.sessionID
	activeCreateReqID := c.hostCreateReqID
	c.mu.Unlock()

	if useHost {
		sid := strings.TrimSpace(sessionID)
		reqID := ""
		if sid == "" {
			sid = strings.TrimSpace(activeSID)
			reqID = strings.TrimSpace(activeCreateReqID)
		} else if sid == strings.TrimSpace(activeSID) {
			reqID = strings.TrimSpace(activeCreateReqID)
		} else {
			if ctx != nil {
				_ = c.FlushUpdates(ctx)
			}
			return nil
		}
		if sid != "" && reqID == "" {
			if ctx != nil {
				_ = c.FlushUpdates(ctx)
			}
			return nil
		}
		if sid != "" || reqID != "" {
			c.disposeHostSessionWithCreateID(sid, reqID)
		}
		if ctx != nil {
			_ = c.FlushUpdates(ctx)
		}
		return nil
	}

	c.stopProcess(false)
	if ctx != nil {
		_ = c.FlushUpdates(ctx)
	}
	return nil
}

// Logout is a no-op for API-key-backed custom Pi models.
func (c *Client) Logout(ctx context.Context) error {
	return nil
}

// ListSessions enumerates persisted Pi JSONL session files in sessionsDir.
func (c *Client) ListSessions(ctx context.Context) (*acp.SessionListResult, error) {
	c.mu.Lock()
	sessionsDir := c.sessionsDir
	cwd := c.cwd
	c.mu.Unlock()

	out := &acp.SessionListResult{Sessions: []acp.SessionSummary{}}
	if sessionsDir == "" {
		return out, nil
	}
	entries, err := os.ReadDir(sessionsDir)
	if err != nil {
		return out, nil
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".jsonl") {
			continue
		}
		info, statErr := entry.Info()
		updatedAt := ""
		if statErr == nil {
			updatedAt = info.ModTime().UTC().Format(time.RFC3339)
		}
		id := strings.TrimSuffix(entry.Name(), ".jsonl")
		out.Sessions = append(out.Sessions, acp.SessionSummary{
			SessionID: id,
			Cwd:       cwd,
			UpdatedAt: updatedAt,
		})
	}
	sort.Slice(out.Sessions, func(i, j int) bool {
		return out.Sessions[i].UpdatedAt > out.Sessions[j].UpdatedAt
	})
	return out, nil
}

// SetConfigOption updates session configuration options (`thought_level`, `mode`, `model`).
func (c *Client) SetConfigOption(ctx context.Context, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	cid := strings.ToLower(strings.TrimSpace(configID))
	val := strings.TrimSpace(value)

	switch cid {
	case "thought_level", "thinking_level":
		level := mapThoughtLevel(val, c.cfg.SupportsThinking)
		c.mu.Lock()
		hasActive := !c.closed && ((c.useHost && c.host != nil && c.sessionID != "") || (!c.useHost && c.stdin != nil))
		sid := c.sessionID
		c.thoughtLevel = level
		c.mu.Unlock()
		if hasActive {
			cmd := map[string]any{
				"type":  "set_thinking_level",
				"level": level,
			}
			if sid != "" {
				cmd["sessionId"] = sid
			}
			if _, err := c.sendSessionCommand(ctx, cmd); err != nil {
				return nil, fmt.Errorf("切换 Pi 思考深度失败：%w", err)
			}
		}

	case "mode":
		normMode := normalizePermissionMode(val)
		c.mu.Lock()
		c.mode = normMode
		useHost := c.useHost && c.host != nil
		hasHostSess := useHost && !c.closed && c.sessionID != ""
		sid := c.sessionID
		modeFile := c.permModeFile
		c.mu.Unlock()
		if hasHostSess {
			if _, err := c.sendSessionCommand(ctx, map[string]any{
				"type":      "set_permission_mode",
				"sessionId": sid,
				"mode":      normMode,
			}); err != nil {
				return nil, fmt.Errorf("同步 Pi 权限模式失败：%w", err)
			}
		} else if !useHost && modeFile != "" {
			if err := writeFileAtomic(modeFile, []byte(normMode)); err != nil {
				return nil, fmt.Errorf("同步 Pi 权限模式失败：%w", err)
			}
		}

	case "model":
		// Custom model instances are bound to cfg.ModelID; accept matching or noop cleanly.
	default:
		// Ignore unknown config keys cleanly for forward compatibility.
	}

	return &acp.SetConfigOptionResult{
		ConfigOptions: c.buildConfigOptions(),
	}, nil
}

// Prompt sends a plain text user prompt to the active Pi session.
func (c *Client) Prompt(ctx context.Context, sessionID, text string) (*acp.PromptResult, error) {
	return c.PromptBlocks(ctx, sessionID, []acp.ContentBlock{{Type: "text", Text: text}})
}

// PromptBlocks sends text and base64 image blocks to Pi via the `prompt` RPC command and
// PromptBlocks sends a prompt (with optional inline image attachments) to the active Pi session and
// streams updates until `agent_end` completes or the turn is cancelled.
func (c *Client) PromptBlocks(ctx context.Context, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
	return c.PromptBlocksWithDispatchHook(ctx, sessionID, blocks, nil)
}

// PromptBlocksWithDispatchHook sends a Pi prompt and invokes onDispatched right after the prompt
// command bytes have been written onto the Host or direct Pi stdin (after releasing writeMu).
func (c *Client) PromptBlocksWithDispatchHook(ctx context.Context, sessionID string, blocks []acp.ContentBlock, onDispatched func()) (*acp.PromptResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("%w: %w", acp.ErrPromptNotDispatched, err)
	}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errors.New("piagent client already closed")
	}
	hasSession := (c.useHost && c.host != nil && c.sessionID != "") || (!c.useHost && c.stdin != nil)
	if !hasSession {
		c.mu.Unlock()
		return nil, errors.New("piagent 会话尚未启动，请先调用 NewSessionWithOptions")
	}
	activeSessionID := c.sessionID
	c.mu.Unlock()

	if strings.TrimSpace(sessionID) != "" {
		activeSessionID = strings.TrimSpace(sessionID)
	}

	message, images := extractPromptPayload(blocks)
	if message == "" && len(images) == 0 {
		return nil, errors.New("prompt 内容不能为空")
	}

	turn := &activeTurnState{
		sessionID: activeSessionID,
		doneCh:    make(chan struct{}),
	}

	c.turnMu.Lock()
	if c.activeTurn != nil {
		c.turnMu.Unlock()
		return nil, errors.New("当前会话已有进行中的对话轮次")
	}
	c.activeTurn = turn
	c.turnMu.Unlock()

	defer func() {
		c.turnMu.Lock()
		if c.activeTurn == turn {
			c.activeTurn = nil
		}
		c.turnMu.Unlock()
	}()

	cmdPayload := map[string]any{
		"type":      "prompt",
		"sessionId": activeSessionID,
		"message":   message,
	}
	if len(images) > 0 {
		cmdPayload["images"] = images
	}
	if err := ctx.Err(); err != nil {
		return nil, fmt.Errorf("%w: %w", acp.ErrPromptNotDispatched, err)
	}

	if _, err := c.sendSessionCommandWithDispatchHook(ctx, cmdPayload, onDispatched); err != nil {
		turn.finish("cancelled", err.Error(), nil)
		if errors.Is(err, acp.ErrPromptNotDispatched) {
			return nil, err
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			_ = c.Cancel(activeSessionID)
		}
		return nil, err
	}

	select {
	case <-turn.doneCh:
	case <-ctx.Done():
		turn.mu.Lock()
		turn.cancelled = true
		turn.mu.Unlock()
		_ = c.Cancel(activeSessionID)
		// Wait briefly for Pi to emit agent_end after abort.
		select {
		case <-turn.doneCh:
		case <-time.After(3 * time.Second):
			turn.finish("cancelled", "", nil)
		}
	}

	// Always drain all queued session updates before returning to caller.
	flushCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	_ = c.FlushUpdates(flushCtx)
	cancel()

	turn.mu.Lock()
	stopReason := turn.stopReason
	errMsg := turn.errMsg
	usage := turn.usage
	wasCancelled := turn.cancelled
	turn.mu.Unlock()

	if wasCancelled || stopReason == "cancelled" {
		return nil, context.Canceled
	}
	if errMsg != "" {
		return nil, errors.New(errMsg)
	}
	if stopReason == "" {
		stopReason = "end_turn"
	}
	return &acp.PromptResult{
		StopReason: stopReason,
		Usage:      usage,
	}, nil
}

// Cancel sends a Pi RPC `abort` command to cancel the active turn and dismisses any pending UI dialogs.
func (c *Client) Cancel(sessionID string) error {
	c.turnMu.Lock()
	if c.activeTurn != nil {
		c.activeTurn.mu.Lock()
		c.activeTurn.cancelled = true
		c.activeTurn.mu.Unlock()
	}
	c.turnMu.Unlock()

	c.cancelAllPendingPermissions()

	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		sid = c.currentSessionID()
	}
	cmd := map[string]any{
		"type": "abort",
	}
	if sid != "" {
		cmd["sessionId"] = sid
	}
	return c.writeSessionJSONLine(cmd)
}

// CancelAndWait cancels the active turn, waits for it to settle, and drains queued updates.
func (c *Client) CancelAndWait(ctx context.Context, sessionID string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	c.turnMu.Lock()
	turn := c.activeTurn
	c.turnMu.Unlock()

	_ = c.Cancel(sessionID)

	if turn != nil {
		select {
		case <-turn.doneCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return c.FlushUpdates(ctx)
}

// RespondPermission answers a pending Pi `extension_ui_request` bridged via OnPermissionRequest.
func (c *Client) RespondPermission(rawID json.RawMessage, optionID string, cancelled bool) error {
	idKey, ok := normalizeRawID(rawID)
	if !ok {
		return errors.New("invalid permission request id")
	}

	c.permMu.Lock()
	req, exists := c.pendingPerm[idKey]
	if exists {
		delete(c.pendingPerm, idKey)
	}
	c.permMu.Unlock()

	uiID := req.id
	method := req.method
	if !exists {
		// Best-effort decode rawID string if caller answered directly.
		var decoded string
		if err := json.Unmarshal(rawID, &decoded); err == nil && decoded != "" {
			uiID = decoded
			method = "select"
		} else {
			return nil
		}
	}

	sid := c.currentSessionID()
	var resp map[string]any
	if cancelled {
		resp = map[string]any{
			"type":      "extension_ui_response",
			"id":        uiID,
			"uiId":      uiID,
			"cancelled": true,
		}
	} else if method == "confirm" {
		confirmed := optionID != "" && optionID != "reject_once" && optionID != "reject_always"
		resp = map[string]any{
			"type":      "extension_ui_response",
			"id":        uiID,
			"uiId":      uiID,
			"confirmed": confirmed,
		}
	} else {
		val := mapOptionIDToPiSelectValue(optionID, req.options)
		resp = map[string]any{
			"type":  "extension_ui_response",
			"id":    uiID,
			"uiId":  uiID,
			"value": val,
		}
	}
	if sid != "" {
		resp["sessionId"] = sid
	}
	return c.writeSessionJSONLine(resp)
}

// FlushUpdates blocks until all session updates queued prior to this call have been delivered to OnUpdate.
func (c *Client) FlushUpdates(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	c.updateMu.Lock()
	if !c.updateStarted || c.updateExited {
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

// Close safely terminates the Pi session (disposing from shared Host or terminating subprocess)
// and removes any client-owned temporary directories.
func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	useHost := c.useHost && c.host != nil
	sid := c.sessionID
	createReqID := c.hostCreateReqID
	tempDir := c.tempAgentDir
	sessionsDir := c.sessionsDir
	ownSessions := c.ownSessions
	c.tempAgentDir = ""
	c.mu.Unlock()

	if useHost {
		c.cancelAllPendingPermissions()
		c.failAllPending(errors.New("piagent client closed"))
		c.failActiveTurn(errors.New("piagent client closed"))
		if sid != "" || createReqID != "" {
			c.disposeHostSessionWithCreateID(sid, createReqID)
		}
	} else {
		c.stopProcess(true)
	}

	c.updateMu.Lock()
	if c.updateStarted {
		c.updateStop = true
		c.updateCond.Broadcast()
	}
	c.updateMu.Unlock()
	c.updateWG.Wait()

	if tempDir != "" {
		_ = os.RemoveAll(tempDir)
	}
	if ownSessions && sessionsDir != "" && (tempDir == "" || !strings.EqualFold(filepath.Dir(sessionsDir), tempDir)) {
		_ = os.RemoveAll(sessionsDir)
	}
	return nil
}

func (c *Client) sendSessionCommand(ctx context.Context, cmd map[string]any) (piRPCResponse, error) {
	return c.sendSessionCommandWithDispatchHook(ctx, cmd, nil)
}

func (c *Client) sendSessionCommandWithDispatchHook(ctx context.Context, cmd map[string]any, onDispatched func()) (piRPCResponse, error) {
	c.mu.Lock()
	useHost := c.useHost && c.host != nil
	host := c.host
	c.mu.Unlock()
	if useHost {
		return host.SendCommandWithDispatchHook(ctx, cmd, onDispatched)
	}
	return c.sendCommandWithDispatchHook(ctx, cmd, onDispatched)
}

func (c *Client) writeSessionJSONLine(v any) error {
	c.mu.Lock()
	useHost := c.useHost && c.host != nil
	host := c.host
	c.mu.Unlock()
	if useHost {
		return host.WriteRaw(v)
	}
	return c.writeJSONLine(v)
}

func (c *Client) disposeHostSession(sessionID string) {
	c.disposeHostSessionWithCreateID(sessionID, "")
}

func (c *Client) disposeHostSessionWithCreateID(sessionID, createReqID string) {
	sid := strings.TrimSpace(sessionID)
	reqID := strings.TrimSpace(createReqID)

	c.mu.Lock()
	host := c.host
	if sid == "" && reqID == "" {
		sid = strings.TrimSpace(c.sessionID)
		reqID = strings.TrimSpace(c.hostCreateReqID)
	}
	if (sid != "" && c.sessionID == sid && (reqID == "" || c.hostCreateReqID == reqID)) ||
		(sid == "" && reqID != "" && c.hostCreateReqID == reqID) {
		c.sessionID = ""
		c.hostCreateReqID = ""
	}
	c.mu.Unlock()

	if host == nil || (sid == "" && reqID == "") {
		return
	}
	cmd := map[string]any{
		"type": "dispose_session",
	}
	if sid != "" {
		cmd["sessionId"] = sid
	}
	if reqID != "" {
		cmd["createRequestId"] = reqID
	}
	ctx, cancel := context.WithTimeout(context.Background(), defaultCloseGraceTimeout)
	_, _ = host.SendCommand(ctx, cmd)
	cancel()
	if sid != "" {
		host.UnregisterSession(sid, c)
	}
}

func (c *Client) handleHostCrash(err error) {
	c.cancelAllPendingPermissions()
	c.failAllPending(err)
	c.failActiveTurn(err)

	c.mu.Lock()
	closed := c.closed
	c.sessionID = ""
	c.mu.Unlock()

	if !closed && c.opts.OnExit != nil {
		c.opts.OnExit(err)
	}
}

func (c *Client) stopProcess(closingClient bool) {
	c.cancelAllPendingPermissions()

	c.mu.Lock()
	cmd := c.cmd
	stdin := c.stdin
	procDone := c.procDoneCh
	c.cmd = nil
	c.stdin = nil
	c.stdout = nil
	c.stderr = nil
	c.procDoneCh = nil
	c.mu.Unlock()

	if stdin != nil {
		_ = stdin.Close()
	}

	waitCmdProcess(cmd, procDone, defaultCloseGraceTimeout, defaultKillWaitTimeout)
	c.procWG.Wait()

	if closingClient {
		c.failAllPending(errors.New("piagent client closed"))
		c.failActiveTurn(errors.New("piagent client closed"))
	}
}

// ---------------------------------------------------------------------------
// Internal I/O & Protocol Translation Loops
// ---------------------------------------------------------------------------

func (c *Client) startUpdateDispatcher() {
	c.updateMu.Lock()
	if c.updateStarted {
		c.updateMu.Unlock()
		return
	}
	c.updateStarted = true
	c.updateWG.Add(1)
	c.updateMu.Unlock()

	go c.dispatchUpdatesLoop()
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
		c.updateWG.Done()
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

func (c *Client) enqueueUpdate(sessionID string, update acp.SessionUpdate) {
	c.updateMu.Lock()
	if c.updateStarted && !c.updateStop && !c.updateExited {
		c.updateQ = append(c.updateQ, queuedUpdate{sessionID: sessionID, update: update})
		c.updateCond.Signal()
	}
	c.updateMu.Unlock()
}

func (c *Client) readStderrLoop(stderr io.ReadCloser) {
	defer c.procWG.Done()
	reader := bufio.NewReaderSize(stderr, readBufferInitialSize)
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

func (c *Client) readStdoutLoop(stdout io.ReadCloser, procDone chan struct{}) {
	defer c.procWG.Done()
	defer close(procDone)

	reader := bufio.NewReaderSize(stdout, readBufferInitialSize)
	var loopErr error
	for {
		// Pi RPC framing: strict LF (\n) record delimiter; strip optional trailing \r.
		line, err := reader.ReadBytes('\n')
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))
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

	wakeErr := loopErr
	if wakeErr == nil {
		wakeErr = errors.New("pi rpc stdout stream closed")
	}
	c.failAllPending(wakeErr)
	c.failActiveTurn(wakeErr)

	c.mu.Lock()
	closed := c.closed
	c.mu.Unlock()
	if !closed && c.opts.OnExit != nil {
		c.opts.OnExit(loopErr)
	}
}

func (c *Client) handleLine(line []byte) {
	var envelope struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(line, &envelope); err != nil {
		if c.opts.OnStderr != nil {
			c.opts.OnStderr(fmt.Sprintf("piagent invalid json line: %v", err))
		}
		return
	}

	switch envelope.Type {
	case "response":
		var resp piRPCResponse
		if err := json.Unmarshal(line, &resp); err != nil {
			return
		}
		if resp.ID != "" {
			c.pendingMu.Lock()
			ch, ok := c.pending[resp.ID]
			if ok {
				delete(c.pending, resp.ID)
			}
			c.pendingMu.Unlock()
			if ok {
				ch <- resp
				close(ch)
			}
		}

	case "message_update":
		c.handleMessageUpdate(line)

	case "tool_execution_start":
		c.handleToolExecutionStart(line)

	case "tool_execution_update":
		c.handleToolExecutionUpdate(line)

	case "tool_execution_end":
		c.handleToolExecutionEnd(line)

	case "agent_end":
		c.handleAgentEnd(line)

	case "extension_ui_request":
		c.handleExtensionUIRequest(line)

	case "extension_error":
		var extErr struct {
			ExtensionPath string `json:"extensionPath"`
			Event         string `json:"event"`
			Error         string `json:"error"`
		}
		if json.Unmarshal(line, &extErr) == nil && c.opts.OnStderr != nil {
			c.opts.OnStderr(fmt.Sprintf("pi extension error (%s): %s", extErr.Event, extErr.Error))
		}
	}
}

func (c *Client) currentSessionID() string {
	c.mu.Lock()
	sid := c.sessionID
	c.mu.Unlock()
	return sid
}

func (c *Client) handleMessageUpdate(line []byte) {
	var ev struct {
		AssistantMessageEvent struct {
			Type   string `json:"type"`
			Delta  string `json:"delta"`
			Reason string `json:"reason"`
			Error  *struct {
				ErrorMessage string `json:"errorMessage"`
			} `json:"error"`
		} `json:"assistantMessageEvent"`
	}
	if err := json.Unmarshal(line, &ev); err != nil {
		return
	}
	ame := ev.AssistantMessageEvent
	sid := c.currentSessionID()

	switch ame.Type {
	case "text_delta":
		if ame.Delta != "" {
			c.enqueueUpdate(sid, makeTextSessionUpdate("agent_message_chunk", ame.Delta))
		}
	case "thinking_delta":
		if ame.Delta != "" {
			c.enqueueUpdate(sid, makeTextSessionUpdate("agent_thought_chunk", ame.Delta))
		}
	case "error":
		c.turnMu.Lock()
		turn := c.activeTurn
		c.turnMu.Unlock()
		if turn != nil {
			turn.mu.Lock()
			if ame.Reason == "aborted" {
				turn.cancelled = true
			} else if ame.Error != nil && strings.TrimSpace(ame.Error.ErrorMessage) != "" {
				turn.errMsg = strings.TrimSpace(ame.Error.ErrorMessage)
			}
			turn.mu.Unlock()
		}
	}
}

func (c *Client) handleToolExecutionStart(line []byte) {
	var ev struct {
		ToolCallID string          `json:"toolCallId"`
		ToolName   string          `json:"toolName"`
		Args       json.RawMessage `json:"args"`
	}
	if err := json.Unmarshal(line, &ev); err != nil {
		return
	}
	sid := c.currentSessionID()
	rawArgs := cloneRawJSON(ev.Args)
	c.enqueueUpdate(sid, acp.SessionUpdate{
		SessionUpdate: "tool_call",
		ToolCallID:    ev.ToolCallID,
		Name:          ev.ToolName,
		Title:         buildToolTitle(ev.ToolName, rawArgs),
		Kind:          classifyToolKind(ev.ToolName),
		Status:        "in_progress",
		Args:          rawArgs,
		RawInput:      rawArgs,
	})
}

func (c *Client) handleToolExecutionUpdate(line []byte) {
	var ev struct {
		ToolCallID    string          `json:"toolCallId"`
		ToolName      string          `json:"toolName"`
		PartialResult json.RawMessage `json:"partialResult"`
	}
	if err := json.Unmarshal(line, &ev); err != nil {
		return
	}
	sid := c.currentSessionID()
	text := extractPiToolResultText(ev.PartialResult)
	items := []acp.ToolCallContent{}
	if text != "" {
		items = append(items, acp.ToolCallContent{Type: "text", Text: text})
	}
	rawContent, _ := json.Marshal(items)
	c.enqueueUpdate(sid, acp.SessionUpdate{
		SessionUpdate: "tool_call_update",
		ToolCallID:    ev.ToolCallID,
		Name:          ev.ToolName,
		Kind:          classifyToolKind(ev.ToolName),
		Status:        "in_progress",
		Content:       rawContent,
		ContentItems:  items,
		RawOutput:     cloneRawJSON(ev.PartialResult),
	})
}

func (c *Client) handleToolExecutionEnd(line []byte) {
	var ev struct {
		ToolCallID string          `json:"toolCallId"`
		ToolName   string          `json:"toolName"`
		Result     json.RawMessage `json:"result"`
		IsError    bool            `json:"isError"`
	}
	if err := json.Unmarshal(line, &ev); err != nil {
		return
	}
	sid := c.currentSessionID()
	status := "completed"
	if ev.IsError {
		status = "failed"
	}
	text := extractPiToolResultText(ev.Result)
	items := []acp.ToolCallContent{}
	if text != "" {
		items = append(items, acp.ToolCallContent{Type: "text", Text: text})
	}
	rawContent, _ := json.Marshal(items)
	c.enqueueUpdate(sid, acp.SessionUpdate{
		SessionUpdate: "tool_call_update",
		ToolCallID:    ev.ToolCallID,
		Name:          ev.ToolName,
		Title:         ev.ToolName,
		Kind:          classifyToolKind(ev.ToolName),
		Status:        status,
		Content:       rawContent,
		ContentItems:  items,
		RawOutput:     cloneRawJSON(ev.Result),
	})
}

func (c *Client) handleAgentEnd(line []byte) {
	var ev struct {
		Messages []struct {
			Role         string `json:"role"`
			StopReason   string `json:"stopReason"`
			ErrorMessage string `json:"errorMessage"`
			Usage        *struct {
				Input       int64 `json:"input"`
				Output      int64 `json:"output"`
				CacheRead   int64 `json:"cacheRead"`
				CacheWrite  int64 `json:"cacheWrite"`
				TotalTokens int64 `json:"totalTokens"`
			} `json:"usage"`
		} `json:"messages"`
	}
	_ = json.Unmarshal(line, &ev)

	var totalUsage acp.PromptUsage
	var hasUsage bool
	var lastContextUsed int64
	var lastStopReason string
	var lastErrorMessage string

	for _, msg := range ev.Messages {
		if msg.Role != "assistant" {
			continue
		}
		if msg.StopReason != "" {
			lastStopReason = msg.StopReason
		}
		if msg.ErrorMessage != "" {
			lastErrorMessage = msg.ErrorMessage
		}
		if msg.Usage != nil {
			u := msg.Usage
			msgTotal := u.TotalTokens
			if msgTotal <= 0 {
				msgTotal = u.Input + u.Output + u.CacheRead + u.CacheWrite
			}
			if msgTotal > 0 || u.Input > 0 || u.Output > 0 {
				hasUsage = true
				totalUsage.InputTokens += u.Input
				totalUsage.OutputTokens += u.Output
				totalUsage.CachedReadTokens += u.CacheRead
				totalUsage.CachedWriteTokens += u.CacheWrite
				totalUsage.TotalTokens += msgTotal
				lastContextUsed = msgTotal
			}
		}
	}

	sid := c.currentSessionID()
	if hasUsage {
		ctxSize := int64(c.cfg.ContextWindow)
		if ctxSize <= 0 {
			ctxSize = defaultContextWindow
		}
		used := lastContextUsed
		if used <= 0 {
			used = totalUsage.TotalTokens
		}
		c.enqueueUpdate(sid, acp.SessionUpdate{
			SessionUpdate: "usage_update",
			Used:          used,
			Size:          ctxSize,
		})
	}

	stopReason := "end_turn"
	errMsg := ""
	switch lastStopReason {
	case "aborted":
		stopReason = "cancelled"
	case "error":
		errMsg = strings.TrimSpace(lastErrorMessage)
		if errMsg == "" {
			errMsg = "模型请求执行失败"
		}
	}

	var usagePtr *acp.PromptUsage
	if hasUsage {
		uCopy := totalUsage
		usagePtr = &uCopy
	}

	c.turnMu.Lock()
	turn := c.activeTurn
	c.turnMu.Unlock()
	if turn != nil {
		turn.mu.Lock()
		if errMsg == "" && turn.errMsg != "" {
			errMsg = turn.errMsg
		}
		turn.mu.Unlock()
		turn.finish(stopReason, errMsg, usagePtr)
	}
}

func (c *Client) handleExtensionUIRequest(line []byte) {
	var req struct {
		ID      string   `json:"id"`
		Method  string   `json:"method"`
		Title   string   `json:"title"`
		Message string   `json:"message"`
		Options []string `json:"options"`
	}
	if err := json.Unmarshal(line, &req); err != nil || strings.TrimSpace(req.ID) == "" {
		return
	}

	// Only dialog methods expect a response; fire-and-forget methods (notify, setStatus, etc.) are ignored.
	switch req.Method {
	case "select", "confirm", "input", "editor":
	default:
		return
	}

	rawID, err := json.Marshal(req.ID)
	if err != nil {
		return
	}
	idKey, _ := normalizeRawID(rawID)

	c.permMu.Lock()
	c.pendingPerm[idKey] = pendingUIRequest{
		id:      req.ID,
		method:  req.Method,
		options: append([]string(nil), req.Options...),
	}
	c.permMu.Unlock()

	if c.opts.OnPermissionRequest == nil {
		_ = c.RespondPermission(rawID, "", true)
		return
	}

	toolCall := acp.PermissionToolCall{
		ToolCallID: req.ID,
		Title:      req.Title,
		Name:       "tool",
	}
	if strings.HasPrefix(req.Title, permTitlePrefix) {
		var meta struct {
			ToolCallID string          `json:"toolCallId"`
			ToolName   string          `json:"toolName"`
			Input      json.RawMessage `json:"input"`
		}
		if json.Unmarshal([]byte(strings.TrimPrefix(req.Title, permTitlePrefix)), &meta) == nil {
			if meta.ToolCallID != "" {
				toolCall.ToolCallID = meta.ToolCallID
			}
			if meta.ToolName != "" {
				toolCall.Name = meta.ToolName
				toolCall.Kind = classifyToolKind(meta.ToolName)
				toolCall.Title = buildToolTitle(meta.ToolName, meta.Input)
			}
			if len(bytes.TrimSpace(meta.Input)) > 0 {
				toolCall.Args = cloneRawJSON(meta.Input)
				toolCall.RawInput = cloneRawJSON(meta.Input)
			}
		}
	} else if req.Message != "" {
		toolCall.Content = []acp.ToolCallContent{{Type: "text", Text: req.Message}}
	}

	permReq := acp.PermissionRequest{
		SessionID: c.currentSessionID(),
		ToolCall:  toolCall,
		Options:   buildPiPermissionOptions(req.Options),
	}

	go c.opts.OnPermissionRequest(rawID, permReq)
}

func buildPiPermissionOptions(raw []string) []acp.PermissionOption {
	if len(raw) == 0 {
		return []acp.PermissionOption{
			{OptionID: "allow_once", Name: "允许本次", Kind: "allow_once"},
			{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
		}
	}
	out := make([]acp.PermissionOption, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, opt := range raw {
		k := strings.ToLower(strings.TrimSpace(opt))
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		switch k {
		case "allow_once":
			out = append(out, acp.PermissionOption{OptionID: "allow_once", Name: "允许本次", Kind: "allow_once"})
		case "allow_always":
			out = append(out, acp.PermissionOption{OptionID: "allow_always", Name: "本会话始终允许", Kind: "allow_always"})
		case "reject_once", "deny", "reject":
			out = append(out, acp.PermissionOption{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"})
		}
	}
	if len(out) == 0 {
		return []acp.PermissionOption{
			{OptionID: "allow_once", Name: "允许本次", Kind: "allow_once"},
			{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
		}
	}
	return out
}

func (c *Client) sendCommand(ctx context.Context, cmd map[string]any) (piRPCResponse, error) {
	return c.sendCommandWithDispatchHook(ctx, cmd, nil)
}

func (c *Client) sendCommandWithDispatchHook(ctx context.Context, cmd map[string]any, onDispatched func()) (piRPCResponse, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	reqID := "req-" + strconv.FormatInt(c.nextID.Add(1), 10)
	cmd["id"] = reqID

	respCh := make(chan piRPCResponse, 1)
	c.pendingMu.Lock()
	c.pending[reqID] = respCh
	c.pendingMu.Unlock()

	if err := c.writeJSONLineContext(ctx, cmd); err != nil {
		c.pendingMu.Lock()
		delete(c.pending, reqID)
		c.pendingMu.Unlock()
		return piRPCResponse{}, err
	}
	if onDispatched != nil {
		onDispatched()
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return piRPCResponse{}, errors.New("pi rpc connection closed")
		}
		if !resp.Success {
			msg := strings.TrimSpace(resp.Error)
			if msg == "" {
				msg = fmt.Sprintf("pi rpc command %s failed", resp.Command)
			}
			return resp, errors.New(msg)
		}
		return resp, nil
	case <-ctx.Done():
		c.pendingMu.Lock()
		delete(c.pending, reqID)
		c.pendingMu.Unlock()
		return piRPCResponse{}, ctx.Err()
	}
}

func (c *Client) writeJSONLine(v any) error {
	return c.writeJSONLineContext(nil, v)
}

func (c *Client) writeJSONLineContext(ctx context.Context, v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal pi rpc command: %w", err)
	}
	payload = append(payload, '\n')

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("%w: %w", acp.ErrPromptNotDispatched, err)
		}
	}

	c.mu.Lock()
	stdin := c.stdin
	closed := c.closed
	c.mu.Unlock()

	if closed || stdin == nil {
		return errors.New("piagent subprocess is not running")
	}
	if _, err := stdin.Write(payload); err != nil {
		return fmt.Errorf("write pi rpc stdin: %w", err)
	}
	return nil
}

func (c *Client) failAllPending(err error) {
	c.pendingMu.Lock()
	defer c.pendingMu.Unlock()
	for id, ch := range c.pending {
		delete(c.pending, id)
		ch <- piRPCResponse{
			ID:      id,
			Type:    "response",
			Success: false,
			Error:   err.Error(),
		}
		close(ch)
	}
}

func (c *Client) failActiveTurn(err error) {
	c.turnMu.Lock()
	turn := c.activeTurn
	c.turnMu.Unlock()
	if turn != nil {
		turn.finish("cancelled", err.Error(), nil)
	}
}

func (c *Client) cancelAllPendingPermissions() {
	c.permMu.Lock()
	items := make([]pendingUIRequest, 0, len(c.pendingPerm))
	for k, v := range c.pendingPerm {
		delete(c.pendingPerm, k)
		items = append(items, v)
	}
	c.permMu.Unlock()

	sid := c.currentSessionID()
	for _, item := range items {
		resp := map[string]any{
			"type":      "extension_ui_response",
			"id":        item.id,
			"uiId":      item.id,
			"cancelled": true,
		}
		if sid != "" {
			resp["sessionId"] = sid
		}
		_ = c.writeSessionJSONLine(resp)
	}
}

func (c *Client) buildConfigOptions() []acp.ConfigOption {
	c.mu.Lock()
	mode := c.mode
	thought := c.thoughtLevel
	c.mu.Unlock()

	modelLabel := strings.TrimSpace(c.cfg.Name)
	if modelLabel == "" {
		modelLabel = strings.TrimSpace(c.cfg.ModelID)
	}
	opts := []acp.ConfigOption{
		{
			ID:           "mode",
			Name:         "权限模式",
			Category:     "mode",
			Type:         "select",
			CurrentValue: mode,
			Options: []acp.ConfigSelectOption{
				{Value: "auto", Name: "自动放行 (auto)"},
				{Value: "accept-edits", Name: "自动允许编辑 (accept-edits)"},
				{Value: "default", Name: "默认确认 (default)"},
				{Value: "plan", Name: "只读计划 (plan)"},
			},
		},
		{
			ID:           "model",
			Name:         "模型",
			Category:     "model",
			Type:         "select",
			CurrentValue: strings.TrimSpace(c.cfg.ModelID),
			Options: []acp.ConfigSelectOption{
				{Value: strings.TrimSpace(c.cfg.ModelID), Name: modelLabel},
			},
		},
	}

	if c.cfg.SupportsThinking {
		opts = append(opts, acp.ConfigOption{
			ID:           "thought_level",
			Name:         "思考深度",
			Category:     "thought_level",
			Type:         "select",
			CurrentValue: thought,
			Options: []acp.ConfigSelectOption{
				{Value: "off", Name: "关闭 (off)"},
				{Value: "low", Name: "低 (low)"},
				{Value: "medium", Name: "中 (medium)"},
				{Value: "high", Name: "高 (high)"},
				{Value: "xhigh", Name: "极高 (xhigh)"},
			},
		})
	}
	return opts
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

func detectPstackSkillsDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	candidate := filepath.Join(home, ".gemini", "config", "plugins", "pstack", "skills")
	if st, statErr := os.Stat(candidate); statErr == nil && st.IsDir() {
		return candidate
	}
	return ""
}

func resolveSessionFilePath(sessionsDir, sessionID string) string {
	if strings.HasSuffix(strings.ToLower(sessionID), ".jsonl") && filepath.IsAbs(sessionID) {
		return sessionID
	}
	safe := sanitizeFilename(sessionID)
	if safe == "" {
		safe = "pi_" + randomHex(8)
	}
	return filepath.Join(sessionsDir, safe+".jsonl")
}

func sanitizeFilename(raw string) string {
	var sb strings.Builder
	for _, r := range raw {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			sb.WriteRune(r)
		} else {
			sb.WriteByte('_')
		}
	}
	return strings.Trim(sb.String(), "._")
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return strconv.FormatInt(time.Now().UnixNano(), 16)
	}
	return hex.EncodeToString(b)
}

func normalizeRawID(raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return "", false
	}
	return string(trimmed), true
}

func cloneRawJSON(raw json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	out := make(json.RawMessage, len(raw))
	copy(out, raw)
	return out
}

func makeTextSessionUpdate(kind, text string) acp.SessionUpdate {
	item := acp.ToolCallContent{Type: "text", Text: text}
	raw, _ := json.Marshal(item)
	return acp.SessionUpdate{
		SessionUpdate: kind,
		Content:       raw,
		ContentItems:  []acp.ToolCallContent{item},
	}
}

func extractPromptPayload(blocks []acp.ContentBlock) (string, []map[string]any) {
	var textParts []string
	var images []map[string]any

	for _, b := range blocks {
		switch strings.ToLower(strings.TrimSpace(b.Type)) {
		case "", "text":
			if b.Text != "" {
				textParts = append(textParts, b.Text)
			}
		case "image":
			if strings.TrimSpace(b.Data) != "" {
				mime := strings.TrimSpace(b.MimeType)
				if mime == "" {
					mime = "image/png"
				}
				images = append(images, map[string]any{
					"type":     "image",
					"data":     strings.TrimSpace(b.Data),
					"mimeType": mime,
				})
			}
		case "resource":
			if b.Resource != nil && b.Resource.Text != "" {
				textParts = append(textParts, b.Resource.Text)
			}
		case "resource_link":
			label := b.Title
			if label == "" {
				label = b.Name
			}
			if label == "" {
				label = b.URI
			}
			if label != "" {
				textParts = append(textParts, fmt.Sprintf("[资源: %s (%s)]", label, b.URI))
			}
		}
	}

	msg := strings.Join(textParts, "\n")
	if msg == "" && len(images) > 0 {
		msg = "请查看附件图片。"
	}
	return msg, images
}

func extractPiToolResultText(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var res struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(trimmed, &res); err == nil && len(res.Content) > 0 {
		var parts []string
		for _, item := range res.Content {
			if item.Text != "" {
				parts = append(parts, item.Text)
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n")
		}
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		return s
	}
	return string(trimmed)
}

func classifyToolKind(toolName string) string {
	low := strings.ToLower(strings.TrimSpace(toolName))
	switch low {
	case "bash":
		return "execute"
	case "read", "grep", "find", "ls":
		return "read"
	case "write", "edit":
		return "edit"
	default:
		if strings.HasPrefix(low, "mcp_") {
			return "mcp"
		}
		return "tool"
	}
}

func buildToolTitle(toolName string, rawArgs json.RawMessage) string {
	if len(bytes.TrimSpace(rawArgs)) > 0 {
		var m map[string]any
		if json.Unmarshal(rawArgs, &m) == nil {
			if cmd, ok := m["command"].(string); ok && strings.TrimSpace(cmd) != "" {
				return fmt.Sprintf("%s: %s", toolName, truncatePreview(cmd, 80))
			}
			if p, ok := m["path"].(string); ok && strings.TrimSpace(p) != "" {
				return fmt.Sprintf("%s: %s", toolName, truncatePreview(p, 80))
			}
		}
	}
	return toolName
}

func normalizePermissionMode(mode string) string {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "auto", "bypass", "bypasspermissions", "yolo":
		return "auto"
	case "accept-edits", "acceptedits":
		return "accept-edits"
	case "plan":
		return "plan"
	default:
		return "default"
	}
}

func isValidPiThinkingLevel(level string) bool {
	switch level {
	case "off", "minimal", "low", "medium", "high", "xhigh":
		return true
	default:
		return false
	}
}

func mapThoughtLevel(raw string, supportsThinking bool) string {
	if !supportsThinking {
		return "off"
	}
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "off", "none", "0":
		return "off"
	case "minimal":
		return "minimal"
	case "low":
		return "low"
	case "medium", "med", "":
		return "medium"
	case "high":
		return "high"
	case "xhigh", "max":
		return "xhigh"
	default:
		return "medium"
	}
}

func mapOptionIDToPiSelectValue(optionID string, options []string) string {
	trimmed := strings.TrimSpace(optionID)
	for _, opt := range options {
		if opt == trimmed {
			return opt
		}
	}
	switch trimmed {
	case "allow_once", "allow", "yes":
		for _, opt := range options {
			if opt == "allow_once" || strings.EqualFold(opt, "Allow") {
				return opt
			}
		}
	case "allow_always":
		for _, opt := range options {
			if opt == "allow_always" {
				return opt
			}
		}
	case "reject_once", "reject", "no":
		for _, opt := range options {
			if opt == "reject_once" || strings.EqualFold(opt, "Block") {
				return opt
			}
		}
	}
	if trimmed != "" {
		return trimmed
	}
	return "reject_once"
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		// Fallback direct write on Windows if target is momentarily open for reading.
		return os.WriteFile(path, data, 0o600)
	}
	return nil
}

func mergeEnv(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	overrideUpper := make(map[string]struct{}, len(overrides))
	for k := range overrides {
		overrideUpper[strings.ToUpper(k)] = struct{}{}
	}
	for _, kv := range base {
		eq := strings.IndexByte(kv, '=')
		if eq > 0 {
			if _, replaced := overrideUpper[strings.ToUpper(kv[:eq])]; replaced {
				continue
			}
		}
		out = append(out, kv)
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}
