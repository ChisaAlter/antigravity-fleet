package piagent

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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agy-captain-desktop/internal/acp"
)

const (
	hostHandshakeTimeout  = 25 * time.Second
	hostCloseGraceTimeout = 900 * time.Millisecond
	hostKillWaitTimeout   = 1500 * time.Millisecond
)

type hostSessionHandler interface {
	handleLine(line []byte)
	handleHostCrash(err error)
}

// Host manages a single persistent multi-session Pi Node runtime process.
// Multiple Client instances multiplex their commands, permissions, and streaming
// events over the shared stdin/stdout NDJSON stream, eliminating per-session cold starts.
type Host struct {
	ensureMu sync.Mutex
	mu       sync.Mutex
	closed   bool
	running  bool
	runtime  PiHostRuntimeInfo
	cmd      *exec.Cmd
	pid      int
	stdin    io.WriteCloser

	procDoneCh chan struct{}
	procWG     sync.WaitGroup

	writeMu sync.Mutex
	nextID  atomic.Int64

	pendingMu sync.Mutex
	pending   map[string]chan piRPCResponse

	sessionsMu sync.RWMutex
	sessions   map[string]hostSessionHandler

	onStderr func(string)
}

var (
	sharedHostMu       sync.Mutex
	sharedHostInstance *Host
)

// NewHost constructs an unstarted multi-session Pi Runtime Host.
func NewHost() *Host {
	return &Host{
		pending:  make(map[string]chan piRPCResponse),
		sessions: make(map[string]hostSessionHandler),
	}
}

// SharedHost returns the package-level persistent Host reused by NewClient callers.
func SharedHost() *Host {
	sharedHostMu.Lock()
	defer sharedHostMu.Unlock()
	if sharedHostInstance == nil {
		sharedHostInstance = NewHost()
	}
	return sharedHostInstance
}

// ShutdownSharedHost cleanly closes the package-level shared Host (used on shutdown and tests).
func ShutdownSharedHost() error {
	sharedHostMu.Lock()
	h := sharedHostInstance
	sharedHostInstance = nil
	sharedHostMu.Unlock()
	if h == nil {
		return nil
	}
	return h.Close()
}

// PID returns the OS process ID of the active Host process, or 0 if not running.
func (h *Host) PID() int {
	if h == nil {
		return 0
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if !h.running {
		return 0
	}
	return h.pid
}

// RuntimeInfo returns the runtime metadata discovered when the Host was started.
func (h *Host) RuntimeInfo() PiHostRuntimeInfo {
	if h == nil {
		return PiHostRuntimeInfo{}
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.runtime
}

// RegisterSession associates a sessionID with a Client handler for incoming event routing.
func (h *Host) RegisterSession(sessionID string, handler hostSessionHandler) {
	if h == nil || sessionID == "" || handler == nil {
		return
	}
	h.sessionsMu.Lock()
	h.sessions[sessionID] = handler
	h.sessionsMu.Unlock()
}

// UnregisterSession removes a session handler (only if it matches the supplied handler or nil).
func (h *Host) UnregisterSession(sessionID string, expected hostSessionHandler) {
	if h == nil || sessionID == "" {
		return
	}
	h.sessionsMu.Lock()
	if cur, ok := h.sessions[sessionID]; ok && (expected == nil || cur == expected) {
		delete(h.sessions, sessionID)
	}
	h.sessionsMu.Unlock()
}

// EnsureRunning guarantees the persistent Node Host process is alive and responsive.
func (h *Host) EnsureRunning(ctx context.Context) error {
	if h == nil {
		return errors.New("pi host is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errors.New("pi host already closed")
	}
	if h.running && h.cmd != nil && h.stdin != nil {
		h.mu.Unlock()
		return nil
	}
	h.mu.Unlock()

	h.ensureMu.Lock()
	defer h.ensureMu.Unlock()

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return errors.New("pi host already closed")
	}
	if h.running && h.cmd != nil && h.stdin != nil {
		h.mu.Unlock()
		return nil
	}
	h.mu.Unlock()

	rt := DetectPiHostRuntime()
	if !rt.Available {
		return errors.New("未检测到可用的 Pi Runtime Host（请先构建 dist/pi-host/pi-host.bundle.mjs 或确认 node 与 pi 依赖完整）")
	}

	cmd := exec.Command(rt.Command, rt.Script)
	applyHideWindow(cmd)
	// Never lock any repository or worktree directory from the long-lived Host process.
	if tmp := strings.TrimSpace(os.TempDir()); tmp != "" {
		if st, err := os.Stat(tmp); err == nil && st.IsDir() {
			cmd.Dir = tmp
		}
	}
	cmd.Env = mergeEnv(os.Environ(), map[string]string{
		"PI_CODING_AGENT":       "true",
		"PI_OFFLINE":            "1",
		"PI_SKIP_VERSION_CHECK": "1",
	})

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("打开 Pi Host stdin 管道失败：%w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return fmt.Errorf("打开 Pi Host stdout 管道失败：%w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return fmt.Errorf("打开 Pi Host stderr 管道失败：%w", err)
	}

	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return fmt.Errorf("启动 Pi Host 进程失败：%w", err)
	}

	pid := 0
	if cmd.Process != nil {
		pid = cmd.Process.Pid
	}
	procDone := make(chan struct{})

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		_ = stdin.Close()
		killProcessTree(cmd)
		_ = cmd.Wait()
		return errors.New("pi host already closed")
	}
	h.runtime = rt
	h.cmd = cmd
	h.pid = pid
	h.stdin = stdin
	h.procDoneCh = procDone
	h.running = true
	h.mu.Unlock()

	h.procWG.Add(2)
	go h.readStdoutLoop(cmd, stdout, procDone)
	go h.readStderrLoop(stderr)

	hsCtx := ctx
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		hsCtx, cancel = context.WithTimeout(ctx, hostHandshakeTimeout)
		defer cancel()
	}

	if _, err := h.SendCommand(hsCtx, map[string]any{"type": "ping"}); err != nil {
		h.teardownProcess(cmd)
		return fmt.Errorf("Pi Host 初始化握手失败：%w", err)
	}
	return nil
}

// SendCommand sends an NDJSON command to the Host and waits for its matching response.
func (h *Host) SendCommand(ctx context.Context, cmd map[string]any) (piRPCResponse, error) {
	return h.SendCommandWithDispatchHook(ctx, cmd, nil)
}

// SendCommandWithDispatchHook sends an NDJSON command and invokes onDispatched right after
// writing the command to Host stdin (outside writeMu) before awaiting the response.
func (h *Host) SendCommandWithDispatchHook(ctx context.Context, cmd map[string]any, onDispatched func()) (piRPCResponse, error) {
	if h == nil {
		return piRPCResponse{}, errors.New("pi host is nil")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	reqID := "hreq-" + strconv.FormatInt(h.nextID.Add(1), 10)
	cmd["id"] = reqID

	respCh := make(chan piRPCResponse, 1)
	h.pendingMu.Lock()
	h.pending[reqID] = respCh
	h.pendingMu.Unlock()

	if err := h.WriteRawContext(ctx, cmd); err != nil {
		h.pendingMu.Lock()
		delete(h.pending, reqID)
		h.pendingMu.Unlock()
		return piRPCResponse{}, err
	}
	if onDispatched != nil {
		onDispatched()
	}

	select {
	case resp, ok := <-respCh:
		if !ok {
			return piRPCResponse{}, errors.New("pi host connection closed")
		}
		if !resp.Success {
			msg := strings.TrimSpace(resp.Error)
			if msg == "" {
				msg = fmt.Sprintf("pi host command %s failed", resp.Command)
			}
			return resp, errors.New(msg)
		}
		return resp, nil
	case <-ctx.Done():
		h.pendingMu.Lock()
		delete(h.pending, reqID)
		h.pendingMu.Unlock()
		return piRPCResponse{}, ctx.Err()
	}
}

// WriteRaw marshals v as a single NDJSON line and writes it thread-safely to the Host stdin.
func (h *Host) WriteRaw(v any) error {
	return h.WriteRawContext(nil, v)
}

// WriteRawContext writes v as an NDJSON line under writeMu, failing with acp.ErrPromptNotDispatched
// if ctx is cancelled before any bytes are written to stdin.
func (h *Host) WriteRawContext(ctx context.Context, v any) error {
	if h == nil {
		return errors.New("pi host is nil")
	}
	payload, err := json.Marshal(v)
	if err != nil {
		return fmt.Errorf("marshal pi host command: %w", err)
	}
	payload = append(payload, '\n')

	h.writeMu.Lock()
	defer h.writeMu.Unlock()

	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return fmt.Errorf("%w: %w", acp.ErrPromptNotDispatched, err)
		}
	}

	h.mu.Lock()
	stdin := h.stdin
	closed := h.closed
	running := h.running
	h.mu.Unlock()

	if closed || !running || stdin == nil {
		return errors.New("pi host process is not running")
	}
	if _, err := stdin.Write(payload); err != nil {
		return fmt.Errorf("write pi host stdin: %w", err)
	}
	return nil
}

// Close gracefully asks the Host process to shut down, falling back to killProcessTree on timeout.
func (h *Host) Close() error {
	if h == nil {
		return nil
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return nil
	}
	cmd := h.cmd
	stdin := h.stdin
	procDone := h.procDoneCh
	wasRunning := h.running
	h.closed = true
	h.mu.Unlock()

	if wasRunning && stdin != nil {
		// Best-effort graceful shutdown notification before closing stdin.
		h.writeMu.Lock()
		_, _ = stdin.Write([]byte(`{"id":"shutdown-0","type":"shutdown"}` + "\n"))
		h.writeMu.Unlock()
	}

	h.mu.Lock()
	h.running = false
	h.cmd = nil
	h.pid = 0
	h.stdin = nil
	h.procDoneCh = nil
	h.mu.Unlock()

	if stdin != nil {
		_ = stdin.Close()
	}

	waitCmdProcess(cmd, procDone, hostCloseGraceTimeout, hostKillWaitTimeout)
	h.procWG.Wait()

	closeErr := errors.New("pi host closed")
	h.failAllPending(closeErr)
	h.clearAllSessions()
	return nil
}

func (h *Host) teardownProcess(target *exec.Cmd) {
	h.mu.Lock()
	if h.cmd != target {
		h.mu.Unlock()
		return
	}
	stdin := h.stdin
	procDone := h.procDoneCh
	h.running = false
	h.cmd = nil
	h.pid = 0
	h.stdin = nil
	h.procDoneCh = nil
	h.mu.Unlock()

	if stdin != nil {
		_ = stdin.Close()
	}
	waitCmdProcess(target, procDone, hostCloseGraceTimeout, hostKillWaitTimeout)
	h.procWG.Wait()
}

func waitCmdProcess(cmd *exec.Cmd, procDone chan struct{}, graceTimeout, killTimeout time.Duration) {
	if cmd != nil {
		waitCh := make(chan error, 1)
		go func() {
			waitCh <- cmd.Wait()
		}()

		select {
		case <-waitCh:
		case <-time.After(graceTimeout):
			killProcessTree(cmd)
			select {
			case <-waitCh:
			case <-time.After(killTimeout):
			}
		}
	}
	if procDone != nil {
		select {
		case <-procDone:
		case <-time.After(killTimeout):
		}
	}
}

func (h *Host) readStderrLoop(stderr io.ReadCloser) {
	defer h.procWG.Done()
	reader := bufio.NewReaderSize(stderr, readBufferInitialSize)
	for {
		line, err := reader.ReadString('\n')
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed != "" && h.onStderr != nil {
			h.onStderr(trimmed)
		}
		if err != nil {
			return
		}
	}
}

func (h *Host) readStdoutLoop(cmd *exec.Cmd, stdout io.ReadCloser, procDone chan struct{}) {
	defer h.procWG.Done()
	defer close(procDone)

	reader := bufio.NewReaderSize(stdout, readBufferInitialSize)
	var loopErr error
	for {
		line, err := reader.ReadBytes('\n')
		line = bytes.TrimSuffix(line, []byte("\n"))
		line = bytes.TrimSuffix(line, []byte("\r"))
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			h.handleStdoutLine(trimmed)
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
		wakeErr = errors.New("pi host stdout stream closed")
	}

	h.mu.Lock()
	closed := h.closed
	if h.cmd == cmd {
		h.running = false
		h.cmd = nil
		h.pid = 0
		h.stdin = nil
		h.procDoneCh = nil
	}
	h.mu.Unlock()

	h.failAllPending(wakeErr)
	if !closed {
		h.notifyAllSessionsCrashed(wakeErr)
	}
}

func (h *Host) handleStdoutLine(line []byte) {
	var envelope struct {
		Type      string `json:"type"`
		SessionID string `json:"sessionId"`
	}
	if err := json.Unmarshal(line, &envelope); err != nil {
		return
	}

	if envelope.Type == "response" {
		var resp piRPCResponse
		if err := json.Unmarshal(line, &resp); err != nil {
			return
		}
		if resp.ID != "" {
			h.pendingMu.Lock()
			ch, ok := h.pending[resp.ID]
			if ok {
				delete(h.pending, resp.ID)
			}
			h.pendingMu.Unlock()
			if ok {
				ch <- resp
				close(ch)
			}
		}
		return
	}

	if sid := strings.TrimSpace(envelope.SessionID); sid != "" {
		h.sessionsMu.RLock()
		handler := h.sessions[sid]
		h.sessionsMu.RUnlock()
		if handler != nil {
			handler.handleLine(line)
		}
	}
}

func (h *Host) failAllPending(err error) {
	h.pendingMu.Lock()
	defer h.pendingMu.Unlock()
	for id, ch := range h.pending {
		delete(h.pending, id)
		ch <- piRPCResponse{
			ID:      id,
			Type:    "response",
			Success: false,
			Error:   err.Error(),
		}
		close(ch)
	}
}

func (h *Host) notifyAllSessionsCrashed(err error) {
	h.sessionsMu.Lock()
	handlers := make([]hostSessionHandler, 0, len(h.sessions))
	for sid, handler := range h.sessions {
		delete(h.sessions, sid)
		if handler != nil {
			handlers = append(handlers, handler)
		}
	}
	h.sessionsMu.Unlock()

	for _, handler := range handlers {
		handler.handleHostCrash(err)
	}
}

func (h *Host) clearAllSessions() {
	h.sessionsMu.Lock()
	for sid := range h.sessions {
		delete(h.sessions, sid)
	}
	h.sessionsMu.Unlock()
}
