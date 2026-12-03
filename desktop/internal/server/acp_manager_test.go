package server

import (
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

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/piagent"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

type recordedDelta struct {
	JamID  string
	RunID  string
	Stream string
	Text   string
	Step   *store.DeltaStepPayload
}

type fakeACPBus struct {
	mu           sync.Mutex
	events       []store.EventRecord
	deltas       []recordedDelta
	patches      []store.StatePatch
	driveChanges [][2]string
	taskbarCalls int
	port         int
	token        string
}

func newFakeACPBus() *fakeACPBus {
	return &fakeACPBus{
		port:  18999,
		token: "test-captain-token",
	}
}

func (b *fakeACPBus) BroadcastEvent(ev store.EventRecord) {
	b.mu.Lock()
	b.events = append(b.events, ev)
	b.mu.Unlock()
}

func (b *fakeACPBus) BroadcastDelta(jamID, runID, stream, text string, step *store.DeltaStepPayload) {
	b.mu.Lock()
	var stepCopy *store.DeltaStepPayload
	if step != nil {
		cp := *step
		stepCopy = &cp
	}
	b.deltas = append(b.deltas, recordedDelta{
		JamID:  jamID,
		RunID:  runID,
		Stream: stream,
		Text:   text,
		Step:   stepCopy,
	})
	b.mu.Unlock()
}

func (b *fakeACPBus) BroadcastStatePatch(patch store.StatePatch) {
	b.mu.Lock()
	b.patches = append(b.patches, patch)
	b.mu.Unlock()
}

func (b *fakeACPBus) SyncTaskbar() {
	b.mu.Lock()
	b.taskbarCalls++
	b.mu.Unlock()
}

func (b *fakeACPBus) CaptainMCPEndpoint(captainID string) string {
	return fmt.Sprintf("http://127.0.0.1:%d/api/mcp/captain/%s", b.port, captainID)
}

func (b *fakeACPBus) CrewMCPEndpoint(crewJamID string) string {
	return fmt.Sprintf("http://127.0.0.1:%d/api/mcp/crew/%s", b.port, crewJamID)
}

func (b *fakeACPBus) CrewMCPToken(crewJamID string) string {
	return "crew-tok-" + crewJamID
}

func (b *fakeACPBus) broadcastDriveChanged(captainID, relPath string) {
	b.mu.Lock()
	b.driveChanges = append(b.driveChanges, [2]string{captainID, relPath})
	b.mu.Unlock()
}

func (b *fakeACPBus) Port() int     { return b.port }
func (b *fakeACPBus) Token() string { return b.token }

func (b *fakeACPBus) snapshotDeltas() []recordedDelta {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]recordedDelta, len(b.deltas))
	copy(out, b.deltas)
	return out
}

func (b *fakeACPBus) snapshotPatches() []store.StatePatch {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]store.StatePatch, len(b.patches))
	copy(out, b.patches)
	return out
}

// richMockACPClient implements ACPClient + acpFlushableClient + acpCancelWaitClient + acpLoadSessionClient.
type richMockACPClient struct {
	opts acp.ClientOptions

	mu                 sync.Mutex
	newSessOpts        []acp.SessionOptions
	resumeSessIDs      []string
	resumeSessOpts     []acp.SessionOptions
	setConfigCalls     [][3]string
	promptCalls        []mockPromptCall
	cancelCalls        []string
	cancelAndWaitCalls []string
	flushCalls         int
	closeSessionCalls  []string
	permResponses      []mockPermResp
	closed             bool

	onStart          func(ctx context.Context, c *richMockACPClient) error
	onNewSession     func(ctx context.Context, c *richMockACPClient, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	onResumeSession  func(ctx context.Context, c *richMockACPClient, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	onSetConfig      func(ctx context.Context, c *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error)
	onPrompt         func(ctx context.Context, c *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error)
	onFlushUpdates   func(ctx context.Context, c *richMockACPClient) error
	onCancelAndWait  func(ctx context.Context, c *richMockACPClient, sessionID string) error
	asyncUpdateWG    sync.WaitGroup
	defaultCfgOption []acp.ConfigOption
}

func (c *richMockACPClient) Start(ctx context.Context) error {
	c.mu.Lock()
	fn := c.onStart
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c)
	}
	return nil
}

func (c *richMockACPClient) Initialize(ctx context.Context) (*acp.InitializeResult, error) {
	return &acp.InitializeResult{
		ProtocolVersion: acp.ProtocolVersion,
		AgentInfo:       acp.AgentInfo{Name: "mock-acp", Version: "1.5.17"},
	}, nil
}

func (c *richMockACPClient) NewSession(ctx context.Context, cwd string) (*acp.SessionNewResult, error) {
	return c.NewSessionWithOptions(ctx, acp.SessionOptions{Cwd: cwd})
}

func (c *richMockACPClient) NewSessionWithOptions(ctx context.Context, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	c.mu.Lock()
	c.newSessOpts = append(c.newSessOpts, opts)
	fn := c.onNewSession
	cfg := c.defaultCfgOption
	idx := len(c.newSessOpts)
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c, opts)
	}
	if len(cfg) == 0 {
		cfg = standardTestConfigOptions("default")
	}
	return &acp.SessionNewResult{
		SessionID:     fmt.Sprintf("rich_sess_%d", idx),
		ConfigOptions: cfg,
	}, nil
}

func (c *richMockACPClient) ResumeSession(ctx context.Context, sessionID, cwd string) (*acp.SessionNewResult, error) {
	return c.ResumeSessionWithOptions(ctx, sessionID, acp.SessionOptions{Cwd: cwd})
}

func (c *richMockACPClient) ResumeSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	c.mu.Lock()
	c.resumeSessIDs = append(c.resumeSessIDs, sessionID)
	c.resumeSessOpts = append(c.resumeSessOpts, opts)
	fn := c.onResumeSession
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c, sessionID, opts)
	}
	return &acp.SessionNewResult{
		SessionID:     sessionID,
		ConfigOptions: standardTestConfigOptions("default"),
	}, nil
}

func (c *richMockACPClient) LoadSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
	return c.ResumeSessionWithOptions(ctx, sessionID, opts)
}

func (c *richMockACPClient) FlushUpdates(ctx context.Context) error {
	c.mu.Lock()
	c.flushCalls++
	fn := c.onFlushUpdates
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c)
	}
	done := make(chan struct{})
	go func() {
		c.asyncUpdateWG.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (c *richMockACPClient) CloseSession(ctx context.Context, sessionID string) error {
	c.mu.Lock()
	c.closeSessionCalls = append(c.closeSessionCalls, sessionID)
	c.mu.Unlock()
	return nil
}

func (c *richMockACPClient) Logout(ctx context.Context) error { return nil }

func (c *richMockACPClient) ListSessions(ctx context.Context) (*acp.SessionListResult, error) {
	return &acp.SessionListResult{}, nil
}

func (c *richMockACPClient) SetConfigOption(ctx context.Context, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
	c.mu.Lock()
	c.setConfigCalls = append(c.setConfigCalls, [3]string{sessionID, configID, value})
	fn := c.onSetConfig
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c, sessionID, configID, value)
	}
	return &acp.SetConfigOptionResult{
		ConfigOptions: []acp.ConfigOption{
			{ID: configID, CurrentValue: value},
		},
	}, nil
}

func (c *richMockACPClient) Prompt(ctx context.Context, sessionID, text string) (*acp.PromptResult, error) {
	return c.PromptBlocks(ctx, sessionID, []acp.ContentBlock{{Type: "text", Text: text}})
}

func (c *richMockACPClient) PromptBlocks(ctx context.Context, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
	c.mu.Lock()
	copied := make([]acp.ContentBlock, len(blocks))
	copy(copied, blocks)
	c.promptCalls = append(c.promptCalls, mockPromptCall{SessionID: sessionID, Blocks: copied})
	fn := c.onPrompt
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c, sessionID, copied)
	}
	return &acp.PromptResult{StopReason: "end_turn"}, nil
}

func (c *richMockACPClient) Cancel(sessionID string) error {
	c.mu.Lock()
	c.cancelCalls = append(c.cancelCalls, sessionID)
	c.mu.Unlock()
	return nil
}

func (c *richMockACPClient) CancelAndWait(ctx context.Context, sessionID string) error {
	c.mu.Lock()
	c.cancelAndWaitCalls = append(c.cancelAndWaitCalls, sessionID)
	fn := c.onCancelAndWait
	c.mu.Unlock()
	if fn != nil {
		return fn(ctx, c, sessionID)
	}
	return c.Cancel(sessionID)
}

func (c *richMockACPClient) RespondPermission(rawID json.RawMessage, optionID string, cancelled bool) error {
	c.mu.Lock()
	c.permResponses = append(c.permResponses, mockPermResp{
		rawID:     string(rawID),
		optionID:  optionID,
		cancelled: cancelled,
	})
	c.mu.Unlock()
	return nil
}

func (c *richMockACPClient) Close() error {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	return nil
}

type richMockFactory struct {
	mu      sync.Mutex
	clients []*richMockACPClient
	setup   func(idx int, c *richMockACPClient)
}

func (f *richMockFactory) NewClient(opts acp.ClientOptions) (ACPClient, error) {
	f.mu.Lock()
	idx := len(f.clients)
	c := &richMockACPClient{opts: opts}
	if f.setup != nil {
		f.setup(idx, c)
	}
	f.clients = append(f.clients, c)
	f.mu.Unlock()
	return c, nil
}

func (f *richMockFactory) allClients() []*richMockACPClient {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]*richMockACPClient, len(f.clients))
	copy(out, f.clients)
	return out
}

func standardTestConfigOptions(modeVal string) []acp.ConfigOption {
	return []acp.ConfigOption{
		{
			ID:           "mode",
			Name:         "Mode",
			Category:     "mode",
			CurrentValue: modeVal,
			Options: []acp.ConfigSelectOption{
				{Value: "default", Name: "Default"},
				{Value: "accept-edits", Name: "Accept Edits"},
				{Value: "auto", Name: "Auto"},
				{Value: "plan", Name: "Plan"},
			},
		},
		{
			ID:           "model",
			Name:         "Model",
			Category:     "model",
			CurrentValue: "gemini-4-neon",
			Options: []acp.ConfigSelectOption{
				{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
			},
		},
		{
			ID:           "thought_level",
			Name:         "Thought",
			Category:     "thought_level",
			CurrentValue: "high",
			Options: []acp.ConfigSelectOption{
				{Value: "low", Name: "Low"},
				{Value: "medium", Name: "Medium"},
				{Value: "high", Name: "High"},
				{Value: "xhigh", Name: "XHigh"},
			},
		},
	}
}

func TestModeAutoResistsAsyncConfigUpdateAndSyncRetry(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "防降级船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "auto",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var modeSetAttempts atomic.Int32
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			if idx == 0 {
				// Simulate async delayed config_option_update(mode="default") right after session/new
				// AND first SetConfigOption("mode", "auto") failing transiently, succeeding on retry!
				c.onNewSession = func(ctx context.Context, mc *richMockACPClient, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
					mc.asyncUpdateWG.Add(1)
					go func() {
						defer mc.asyncUpdateWG.Done()
						time.Sleep(25 * time.Millisecond)
						mc.opts.OnUpdate("sess_async_1", acp.SessionUpdate{
							SessionUpdate: "config_option_update",
							ConfigOptions: standardTestConfigOptions("default"),
						})
					}()
					return &acp.SessionNewResult{
						SessionID:     "sess_async_1",
						ConfigOptions: standardTestConfigOptions("default"),
					}, nil
				}
				c.onSetConfig = func(ctx context.Context, mc *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
					if configID == "mode" && modeSetAttempts.Add(1) == 1 {
						return nil, errors.New("transient mode sync error")
					}
					return &acp.SetConfigOptionResult{
						ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
					}, nil
				}
				return
			}
			// Second client: persistent SetConfigOption failure must NOT silently downgrade store!
			c.onSetConfig = func(ctx context.Context, mc *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
				if configID == "mode" {
					return nil, errors.New("hard mode sync rejection")
				}
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// 1. RunPrompt on client #0: async mode=default is flushed while syncingConfig=true, and retry succeeds!
	if err := mgr.RunPrompt(capJam.ID, "测试防异步降级"); err != nil {
		t.Fatalf("RunPrompt client#0 failed: %v", err)
	}
	if modeSetAttempts.Load() != 2 {
		t.Fatalf("expected 2 SetConfigOption(mode, auto) attempts (1 fail + 1 retry), got %d", modeSetAttempts.Load())
	}
	cl0 := factory.allClients()[0]
	cl0.mu.Lock()
	flushes := cl0.flushCalls
	cl0.mu.Unlock()
	if flushes < 2 {
		t.Fatalf("expected FlushUpdates called before and after syncSessionConfigs, got %d", flushes)
	}
	after0, _ := st.GetJam(capJam.ID)
	if after0.AcpMode != "auto" {
		t.Fatalf("expected jam.AcpMode to stay 'auto', got %q", after0.AcpMode)
	}

	// 2. Invalidate session and trigger client #1 where SetConfigOption(mode, auto) fails twice:
	// MUST return error, write warning event, and NEVER overwrite store AcpMode to "default"!
	mgr.InvalidateSession(capJam.ID)
	err = mgr.RunPrompt(capJam.ID, "测试配置同步失败不静默降级")
	if err == nil {
		t.Fatalf("expected RunPrompt to fail when syncSessionConfigs fails after retry")
	}
	after1, _ := st.GetJam(capJam.ID)
	if after1.AcpMode != "auto" {
		t.Fatalf("store AcpMode must NEVER be downgraded to default on sync error, got %q", after1.AcpMode)
	}
	foundWarn := false
	for _, ev := range st.ListEvents(capJam.ID, 20) {
		if ev.Type == "notification" {
			raw, _ := json.Marshal(ev.Payload)
			if strings.Contains(string(raw), "config_sync_warning") {
				foundWarn = true
			}
		}
	}
	if !foundWarn {
		t.Fatalf("expected config_sync_warning notification event on persistent config sync failure")
	}
}

func TestLazySetConfigUpdatesConfigOptionsAndThoughtMaxNormalized(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "惰性配置船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
		Model:                "gemini-4-neon-medium",
		AcpThoughtLevel:      "medium",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	// Pre-populate stale ConfigOptions as after app restart (lazy session, sess == nil).
	_, _ = st.UpdateJam(capJam.ID, func(j *store.Jam) {
		j.ConfigOptions = []store.ConfigOptionSnapshot{
			{ID: "mode", Category: "mode", CurrentValue: "default"},
			{ID: "model", Category: "model", CurrentValue: "gemini-4-neon"},
			{ID: "thought_level", Category: "thought_level", CurrentValue: "medium"},
		}
	})

	factory := &richMockFactory{}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// Update mode & thought_level ("max" -> must normalize to "xhigh") while sess == nil.
	updated, err := mgr.SetConfig(context.Background(), capJam.ID, "mode", "auto")
	if err != nil {
		t.Fatalf("SetConfig mode: %v", err)
	}
	updated, err = mgr.SetConfig(context.Background(), capJam.ID, "thought_level", "max")
	if err != nil {
		t.Fatalf("SetConfig thought_level: %v", err)
	}

	if updated.AcpMode != "auto" || updated.AcpThoughtLevel != "xhigh" || updated.Model != "gemini-4-neon-xhigh" {
		t.Fatalf("unexpected lazy SetConfig fields: mode=%q thought=%q model=%q", updated.AcpMode, updated.AcpThoughtLevel, updated.Model)
	}
	optMap := map[string]string{}
	for _, opt := range updated.ConfigOptions {
		optMap[opt.ID] = opt.CurrentValue
	}
	if optMap["mode"] != "auto" || optMap["thought_level"] != "xhigh" || optMap["model"] != "gemini-4-neon" {
		t.Fatalf("lazy SetConfig MUST sync ConfigOptions[].CurrentValue, got %+v", optMap)
	}
	if len(bus.snapshotPatches()) < 2 {
		t.Fatalf("expected StatePatch broadcast on lazy SetConfig")
	}

	// Start session and verify ACP NEVER receives "max", only "xhigh"!
	if err := mgr.RunPrompt(capJam.ID, "验证思考强度归一"); err != nil {
		t.Fatalf("RunPrompt: %v", err)
	}
	cl := factory.allClients()[0]
	cl.mu.Lock()
	calls := append([][3]string(nil), cl.setConfigCalls...)
	cl.mu.Unlock()
	sawXHigh := false
	for _, call := range calls {
		if call[1] == "thought_level" {
			if call[2] == "max" {
				t.Fatalf("ACP must NEVER receive raw thought_level='max': %+v", calls)
			}
			if call[2] == "xhigh" {
				sawXHigh = true
			}
		}
	}
	if !sawXHigh {
		t.Fatalf("expected ACP SetConfigOption(thought_level, xhigh), got %+v", calls)
	}
}

func TestHonestQueueNoFakeSteerAndPendingQueueControlPlane(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "诚实队列船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	turn1Started := make(chan struct{})
	var promptsMu sync.Mutex
	var prompts []string

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				promptsMu.Lock()
				prompts = append(prompts, txt)
				n := len(prompts)
				promptsMu.Unlock()
				if n == 1 {
					close(turn1Started)
					<-ctx.Done()
					return nil, ctx.Err()
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	if err := mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "TURN-1", Delivery: "queue"}); err != nil {
		t.Fatalf("enqueue turn 1: %v", err)
	}
	<-turn1Started

	// Enqueue 3 items while Turn 1 is running (legacy "steer" must behave as honest "queue", no fake prefix!).
	_ = mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "ITEM-A-LEGACY-STEER", Delivery: "steer"})
	_ = mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "ITEM-B-CANCEL-ME", Delivery: "queue"})
	_ = mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "ITEM-C-PROMOTE", Delivery: "queue"})

	qList := mgr.ListPendingQueue(capJam.ID)
	if len(qList) != 3 {
		t.Fatalf("expected 3 pending queue items, got %d: %+v", len(qList), qList)
	}
	if qList[0].Delivery != "queue" || qList[0].Text != "ITEM-A-LEGACY-STEER" {
		t.Fatalf("legacy steer should normalize to honest queue, got %+v", qList[0])
	}
	storedJam, _ := st.GetJam(capJam.ID)
	if len(storedJam.PendingQueue) != 3 {
		t.Fatalf("expected store.Jam.PendingQueue synced with 3 items, got %+v", storedJam.PendingQueue)
	}

	// Cancel ITEM-B.
	removed, remaining := mgr.CancelPendingQueueItem(capJam.ID, qList[1].ID)
	if !removed || len(remaining) != 2 {
		t.Fatalf("expected CancelPendingQueueItem to remove ITEM-B, got removed=%v remaining=%+v", removed, remaining)
	}

	// Promote ITEM-C to interrupt: cancels Turn 1 immediately, executes ITEM-C first, then ITEM-A!
	promoted, err := mgr.PromotePendingQueueItemToInterrupt(capJam.ID, qList[2].ID)
	if err != nil || !promoted {
		t.Fatalf("PromotePendingQueueItemToInterrupt failed: promoted=%v err=%v", promoted, err)
	}

	waitUntil(t, 4*time.Second, "all remaining prompts executed", func() bool {
		promptsMu.Lock()
		n := len(prompts)
		promptsMu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 3 && j.Status == store.JamStatusIdle && len(j.PendingQueue) == 0
	})

	promptsMu.Lock()
	order := append([]string(nil), prompts...)
	promptsMu.Unlock()
	if len(order) != 3 || order[0] != "TURN-1" || order[1] != "ITEM-C-PROMOTE" || order[2] != "ITEM-A-LEGACY-STEER" {
		t.Fatalf("unexpected execution order: %v", order)
	}
	for _, p := range order {
		if strings.Contains(p, "用户中途转向指令") {
			t.Fatalf("fake steer prefix MUST NOT exist, got: %q", p)
		}
	}
}

func TestTurnGenIsolationAndConnectCancel(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	cap1, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "世代隔离船长", DefaultWorkspacePath: wsDir})
	cap2, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "建连打断船长", DefaultWorkspacePath: wsDir})

	turn1Started := make(chan struct{})
	turn2Started := make(chan struct{})
	sendStaleFromTurn1 := make(chan struct{})
	staleSent := make(chan struct{})
	connectBlocked := make(chan struct{})

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
					txt := firstPromptText(blocks)
					if txt == "GEN-1" {
						mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
							SessionUpdate: "agent_message_chunk",
							Content:       json.RawMessage(`{"type":"text","text":"TURN1-PARTIAL"}`),
						})
						close(turn1Started)
						<-ctx.Done()
						// Simulate a stray late chunk emitted by old turn after Turn 2 has already started!
						go func() {
							<-sendStaleFromTurn1
							// Even if Turn 1 tries to send updates now, Turn 2 is active, so wait for it:
							// Actually emit while activeTurn==nil or after cancel; let's test direct cancelled guard too.
							close(staleSent)
						}()
						return nil, ctx.Err()
					}
					close(turn2Started)
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"TURN2-CLEAN"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				return
			}
			// Client #1 for cap2 blocks in NewSessionWithOptions until connectCtx is cancelled!
			c.onNewSession = func(ctx context.Context, mc *richMockACPClient, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
				close(connectBlocked)
				<-ctx.Done()
				return nil, ctx.Err()
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// 1. Verify TurnGen isolation & CancelAndWait usage on interrupt.
	_ = mgr.EnqueuePrompt(cap1.ID, PromptRequest{Text: "GEN-1", Delivery: "queue"})
	<-turn1Started
	_ = mgr.EnqueuePrompt(cap1.ID, PromptRequest{Text: "GEN-2", Delivery: "interrupt"})
	<-turn2Started
	close(sendStaleFromTurn1)
	<-staleSent

	waitUntil(t, 4*time.Second, "cap1 turn2 finished", func() bool {
		j, _ := st.GetJam(cap1.ID)
		return j.Status == store.JamStatusIdle && strings.Contains(j.LastSummary, "TURN2-CLEAN")
	})

	cl0 := factory.allClients()[0]
	cl0.mu.Lock()
	cwCalls := len(cl0.cancelAndWaitCalls)
	cl0.mu.Unlock()
	if cwCalls == 0 {
		t.Fatalf("expected CancelTurn to invoke CancelAndWait on client")
	}

	// Explicitly inject a stray chunk when activeTurn == nil -> must be ignored (no delta broadcast).
	deltasBefore := len(bus.snapshotDeltas())
	cl0.opts.OnUpdate("rich_sess_1", acp.SessionUpdate{
		SessionUpdate: "agent_message_chunk",
		Content:       json.RawMessage(`{"type":"text","text":"STRAY-GHOST-CHUNK"}`),
	})
	if len(bus.snapshotDeltas()) != deltasBefore {
		t.Fatalf("expected stray chunk after turn end to be dropped by turnGen guard")
	}

	// 2. Verify CancelTurn works during session connect phase (connectCancel)!
	_ = mgr.EnqueuePrompt(cap2.ID, PromptRequest{Text: "CONNECT-CANCEL-TEST", Delivery: "queue"})
	<-connectBlocked
	if !mgr.CancelTurn(cap2.ID) {
		t.Fatalf("expected CancelTurn to return true when cancelling in-flight startSession connect")
	}
	waitUntil(t, 3*time.Second, "cap2 settled cleanly as aborted after connect cancel", func() bool {
		j, _ := st.GetJam(cap2.ID)
		return j.Status == store.JamStatusIdle && j.FinalState == "aborted"
	})
	for _, ev := range st.ListEvents(cap2.ID, 20) {
		if ev.Type == "error" {
			t.Fatalf("connect cancellation must NOT write ACP_START_FAILED error event, got %+v", ev)
		}
	}
}

func TestCrewMCPMountStrictAllowlistDriveHotReloadAndSkillsCatalog(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "技能与热更新船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "隔离船员",
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	// Create a skill under Captain Drive skills/deploy-check/SKILL.md.
	_, err = st.WriteDriveFile(capJam.ID, "skills/deploy-check/SKILL.md", "---\nname: deploy-check\ndescription: 发布前检查清单与回滚规范\n---\n# Body\n")
	if err != nil {
		t.Fatalf("WriteDriveFile skill: %v", err)
	}

	// 1. Strict prefix-only allowlist verification (bare names MUST be rejected!).
	for _, bare := range []acp.PermissionToolCall{
		{Name: "dispatch_crew"},
		{Name: "task_update"},
		{Name: "drive_write"},
		{Name: "clarify_questions"},
		{Name: "report_to_captain"},
		{Name: "worktree_diff"},
		{Name: "git_inspect"},
		{Name: "mcp_external_dispatch_crew"},
	} {
		if isBuiltInCaptainMCPTool(bare) {
			t.Fatalf("bare or external tool MUST NOT match captain allowlist: %+v", bare)
		}
		if isBuiltInCrewMCPTool(bare) {
			t.Fatalf("bare or external tool MUST NOT match crew allowlist: %+v", bare)
		}
	}
	for _, validCap := range []acp.PermissionToolCall{
		{Name: "mcp_captain_dispatch_crew"},
		{Name: "captain__clarify_questions"},
		{Name: "mcp__captain__update_digest"},
	} {
		if !isBuiltInCaptainMCPTool(validCap) {
			t.Fatalf("expected valid prefixed captain tool to match: %+v", validCap)
		}
	}
	for _, validCrew := range []acp.PermissionToolCall{
		{Name: "mcp_crew_report_to_captain"},
		{Name: "crew__issue_update"},
		{Name: "mcp__crew__issue_read"},
		{Name: "mcp_crew_clarify_questions"},
		{Name: "mcp_crew_worktree_diff"},
		{Name: "mcp_crew_git_inspect"},
		{Name: "crew__worktree_diff"},
		{Name: "mcp__crew__git_inspect"},
	} {
		if !isBuiltInCrewMCPTool(validCrew) {
			t.Fatalf("expected valid prefixed crew tool to match: %+v", validCrew)
		}
	}

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				if strings.Contains(firstPromptText(blocks), "CREW-PERM-CHECK") {
					// Built-in crew MCP tool must auto-approve without creating PendingAsk.
					mc.opts.OnPermissionRequest(json.RawMessage(`501`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall:  acp.PermissionToolCall{ToolCallID: "tc-crew-ok", Name: "mcp_crew_report_to_captain"},
						Options: []acp.PermissionOption{
							{OptionID: "allow_once", Name: "Allow", Kind: "allow_once"},
							{OptionID: "reject_once", Name: "Deny", Kind: "reject_once"},
						},
					})
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// 2. Run Turn 1 on Captain & Crew -> check MCP mount & skills catalog injection.
	if err := mgr.RunPrompt(capJam.ID, "CAP-TURN-1"); err != nil {
		t.Fatalf("cap turn 1: %v", err)
	}
	if err := mgr.RunPrompt(crewJam.ID, "CREW-PERM-CHECK"); err != nil {
		t.Fatalf("crew turn 1: %v", err)
	}

	clients := factory.allClients()
	if len(clients) != 2 {
		t.Fatalf("expected 2 clients (captain + crew), got %d", len(clients))
	}
	capClient, crewClient := clients[0], clients[1]

	capOpt := capClient.newSessOpts[0]
	if len(capOpt.MCPServers) != 1 || capOpt.MCPServers[0].Name != "captain" || !strings.Contains(capOpt.MCPServers[0].URL, "/api/mcp/captain/"+capJam.ID) {
		t.Fatalf("unexpected captain MCPServers: %+v", capOpt.MCPServers)
	}
	if !strings.Contains(capOpt.SystemPromptAppend, "deploy-check") || !strings.Contains(capOpt.SystemPromptAppend, "skills/deploy-check/SKILL.md") {
		t.Fatalf("captain system prompt missing skills catalog injection")
	}
	if !strings.Contains(capOpt.SystemPromptAppend, "[SILENT]") || !strings.Contains(capOpt.SystemPromptAppend, "clarify_questions") {
		t.Fatalf("captain system prompt missing [SILENT] or clarify_questions instructions")
	}

	crewOpt := crewClient.newSessOpts[0]
	if len(crewOpt.MCPServers) != 1 || crewOpt.MCPServers[0].Name != "crew" || !strings.Contains(crewOpt.MCPServers[0].URL, "/api/mcp/crew/"+crewJam.ID) {
		t.Fatalf("expected isolated crew MCP mount, got %+v", crewOpt.MCPServers)
	}
	hasCrewBearer := false
	for _, h := range crewOpt.MCPServers[0].Headers {
		if strings.EqualFold(h.Name, "Authorization") && h.Value == "Bearer crew-tok-"+crewJam.ID {
			hasCrewBearer = true
		}
	}
	if !hasCrewBearer {
		t.Fatalf("crew MCP missing isolated Bearer token: %+v", crewOpt.MCPServers[0].Headers)
	}
	if !strings.Contains(crewOpt.SystemPromptAppend, "deploy-check") || !strings.Contains(crewOpt.SystemPromptAppend, "report_to_captain") {
		t.Fatalf("crew system prompt missing skills catalog or crew MCP instructions")
	}
	crewClient.mu.Lock()
	if len(crewClient.permResponses) != 1 || crewClient.permResponses[0].optionID != "allow_once" || crewClient.permResponses[0].cancelled {
		crewClient.mu.Unlock()
		t.Fatalf("expected mcp_crew_report_to_captain auto-approved, got %+v", crewClient.permResponses)
	}
	crewClient.mu.Unlock()

	// 3. Drive sha256 hot-reload: edit AGENTS.md & CREW.md -> Turn 2 MUST include <drive_rules_updated>, Turn 3 MUST NOT!
	_, _ = st.WriteDriveFile(capJam.ID, "AGENTS.md", "# Updated Captain Rule\nCANARY_CAP_HOT_999\n")
	_, _ = st.WriteDriveFile(capJam.ID, "CREW.md", "# Updated Crew Rule\nCANARY_CREW_HOT_888\n")

	_ = mgr.RunPrompt(capJam.ID, "CAP-TURN-2")
	_ = mgr.RunPrompt(capJam.ID, "CAP-TURN-3")
	_ = mgr.RunPrompt(crewJam.ID, "CREW-TURN-2")
	_ = mgr.RunPrompt(crewJam.ID, "CREW-TURN-3")

	capTurn2Text := firstPromptText(capClient.promptCalls[1].Blocks)
	capTurn3Text := firstPromptText(capClient.promptCalls[2].Blocks)
	if !strings.Contains(capTurn2Text, "<drive_rules_updated>") || !strings.Contains(capTurn2Text, "CANARY_CAP_HOT_999") {
		t.Fatalf("expected captain Turn 2 to inject <drive_rules_updated>, got: %s", capTurn2Text)
	}
	if strings.Contains(capTurn3Text, "<drive_rules_updated>") {
		t.Fatalf("captain Turn 3 without further edits must NOT re-inject hot-reload block, got: %s", capTurn3Text)
	}

	crewTurn2Text := firstPromptText(crewClient.promptCalls[1].Blocks)
	crewTurn3Text := firstPromptText(crewClient.promptCalls[2].Blocks)
	if !strings.Contains(crewTurn2Text, "<drive_rules_updated>") || !strings.Contains(crewTurn2Text, "CANARY_CREW_HOT_888") {
		t.Fatalf("expected crew Turn 2 to inject <drive_rules_updated>, got: %s", crewTurn2Text)
	}
	if strings.Contains(crewTurn3Text, "<drive_rules_updated>") {
		t.Fatalf("crew Turn 3 without further edits must NOT re-inject hot-reload block, got: %s", crewTurn3Text)
	}
}

func TestSessionLoadReplayNoDuplicateAndResumeFallbackRehydrate(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	cap1, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "回放防重船长", DefaultWorkspacePath: wsDir})
	cap2, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "重水合船长", DefaultWorkspacePath: wsDir})

	// Seed existing acpSessionIDs for both captains.
	_, _ = st.UpdateJam(cap1.ID, func(j *store.Jam) { j.AcpSessionID = "prev_sess_load" })
	_, _ = st.UpdateJam(cap2.ID, func(j *store.Jam) { j.AcpSessionID = "expired_sess_id" })

	// Seed history, unfinished task, active crew, and DIGEST.md for cap2 rehydration.
	_, _ = st.AppendEvent(cap2.ID, "message", map[string]any{"text": "请重构后端认证模块"})
	_, _ = st.AppendEvent(cap2.ID, "assistant", map[string]any{
		"blocks": []map[string]any{{"type": "text", "text": "已派发 CREW-1 负责认证重构"}},
	})
	_, _ = st.CreateTask(store.CreateTaskParams{
		CaptainID: cap2.ID,
		Title:     "实现 HMAC 鉴权",
		Status:    store.TaskStatusInProgress,
		Priority:  store.TaskPriorityHigh,
	})
	_, _, _ = st.CreateCrew(store.CreateCrewParams{
		CaptainID:     cap2.ID,
		Title:         "认证船员",
		WorkspacePath: wsDir,
	})
	_, _ = st.WriteDriveFile(cap2.ID, "DIGEST.md", "# 当前态势\n正在等待认证单测验收\n")

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			if idx == 0 {
				// Simulate session/load replaying old tool_call_update during ResumeSessionWithOptions!
				c.onResumeSession = func(ctx context.Context, mc *richMockACPClient, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "tool_call_update",
						ToolCallID:    "tc-replayed-1",
						Name:          "read_file",
						Status:        "completed",
						RawOutput:     json.RawMessage(`"old output"`),
					})
					return &acp.SessionNewResult{
						SessionID:     sessionID,
						ConfigOptions: standardTestConfigOptions("auto"),
					}, nil
				}
				return
			}
			// Client #1 for cap2: ResumeSessionWithOptions fails with non-auth error -> fallback NewSession + rehydrate!
			c.onResumeSession = func(ctx context.Context, mc *richMockACPClient, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
				return nil, &acp.RPCError{Code: -32002, Message: "session expired"}
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// 1. cap1 resumes with replayed tool_call_update -> MUST NOT persist duplicate tool_result!
	if err := mgr.RunPrompt(cap1.ID, "继续聊"); err != nil {
		t.Fatalf("cap1 RunPrompt: %v", err)
	}
	for _, ev := range st.ListEvents(cap1.ID, 50) {
		if ev.Type == "tool_result" {
			t.Fatalf("replayed tool_call_update during session/load MUST NOT persist tool_result: %+v", ev)
		}
	}

	// 2. cap2 resume fails -> falls back to NewSession & injects <session_rehydration> on Turn 1 only!
	if err := mgr.RunPrompt(cap2.ID, "继续昨天的重构"); err != nil {
		t.Fatalf("cap2 Turn 1: %v", err)
	}
	if err := mgr.RunPrompt(cap2.ID, "第二轮消息"); err != nil {
		t.Fatalf("cap2 Turn 2: %v", err)
	}

	cl2 := factory.allClients()[1]
	turn1Text := firstPromptText(cl2.promptCalls[0].Blocks)
	turn2Text := firstPromptText(cl2.promptCalls[1].Blocks)
	for _, want := range []string{"<session_rehydration>", "请重构后端认证模块", "TSK-1", "实现 HMAC 鉴权", "认证船员", "正在等待认证单测验收"} {
		if !strings.Contains(turn1Text, want) {
			t.Fatalf("rehydration prompt missing %q:\n%s", want, turn1Text)
		}
	}
	if strings.Contains(turn2Text, "<session_rehydration>") {
		t.Fatalf("rehydration must be one-shot only, leaked into Turn 2: %s", turn2Text)
	}
}

func TestDebouncedMultiCrewWakePersonActiveYieldAndSilentHousekeeping(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "汇聚船长", DefaultWorkspacePath: wsDir})
	crew1, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员一", WorkspacePath: wsDir})
	crew2, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员二", WorkspacePath: wsDir})
	crew3, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "人工接管船员", WorkspacePath: wsDir})

	var capWakePromptsMu sync.Mutex
	var capWakePrompts []string

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.Contains(txt, "[船员完工异步回调") {
					capWakePromptsMu.Lock()
					capWakePrompts = append(capWakePrompts, txt)
					capWakePromptsMu.Unlock()
					// Captain responds with [SILENT] housekeeping protocol!
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"[SILENT] 已更新任务板与 DIGEST.md，无需打扰用户。"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"船员交付完成"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	mgr.wakeDebounceNormal = 600 * time.Millisecond
	mgr.wakeDebounceUrgent = 50 * time.Millisecond
	mgr.personActiveGrace = 0
	defer mgr.Shutdown()

	// 1. Two crews complete concurrently + NotifyTaskEvent + NotifyWorktreeMerged -> MUST batch into 1 Captain wake!
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_ = mgr.RunPrompt(crew1.ID, "任务1")
	}()
	go func() {
		defer wg.Done()
		_ = mgr.RunPrompt(crew2.ID, "任务2")
	}()
	wg.Wait()
	mgr.NotifyTaskEvent(capJam.ID, "TSK-1 收到用户评论：注意边界", "")
	mgr.NotifyWorktreeMerged(capJam.ID, crew1.ID, "TSK-1", "合并成功")

	waitUntil(t, 4*time.Second, "batched captain wake completed", func() bool {
		capWakePromptsMu.Lock()
		n := len(capWakePrompts)
		capWakePromptsMu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 1 && j.Status == store.JamStatusIdle
	})
	// Wait slightly past debounce window to ensure NO duplicate 2nd wake fires.
	time.Sleep(700 * time.Millisecond)

	capWakePromptsMu.Lock()
	wakeCount := len(capWakePrompts)
	batchedText := capWakePrompts[0]
	capWakePromptsMu.Unlock()
	if wakeCount != 1 {
		t.Fatalf("expected 4 near-simultaneous events to coalesce into 1 captain wake, got %d", wakeCount)
	}
	for _, want := range []string{crew1.Code, crew2.Code, "TSK-1 收到用户评论", "Worktree 合并完成"} {
		if !strings.Contains(batchedText, want) {
			t.Fatalf("batched wake prompt missing %q:\n%s", want, batchedText)
		}
	}

	// Verify [SILENT] housekeeping persisted with silentHousekeeping=true and capJam.Unread == false!
	capAfter, _ := st.GetJam(capJam.ID)
	if capAfter.Unread {
		t.Fatalf("expected [SILENT] housekeeping turn to keep captain Unread=false")
	}
	foundSilent := false
	for _, ev := range st.ListEvents(capJam.ID, 30) {
		if ev.Type == "assistant" {
			raw, _ := json.Marshal(ev.Payload)
			if strings.Contains(string(raw), `"silentHousekeeping":true`) {
				foundSilent = true
			}
		}
	}
	if !foundSilent {
		t.Fatalf("expected persisted assistant event to carry silentHousekeeping=true")
	}

	// 2. MarkPersonActive on crew3 -> crew3 completion MUST NOT auto-wake Captain!
	markedCrew, err := mgr.MarkPersonActive(crew3.ID, true)
	if err != nil || !markedCrew.PersonActive {
		t.Fatalf("MarkPersonActive(true) failed: jam=%+v err=%v", markedCrew, err)
	}
	_ = mgr.RunPrompt(crew3.ID, "人工接管对话")
	time.Sleep(700 * time.Millisecond)

	capWakePromptsMu.Lock()
	afterPersonActiveWakes := len(capWakePrompts)
	capWakePromptsMu.Unlock()
	if afterPersonActiveWakes != 1 {
		t.Fatalf("crew with PersonActive=true MUST NOT wake Captain, got wakeCount=%d", afterPersonActiveWakes)
	}
}

func TestToolErrorStateExtractOutputFallbackInterleavedOrderAndSingleCrashError(t *testing.T) {
	// 1. Unit check extractToolOutput with "{}" / "null" / "" falling back to content diff & text!
	diffContent := json.RawMessage(`[{"type":"diff","path":"main.go","oldText":"a := 1","newText":"a := 2"}]`)
	for _, emptyRaw := range []json.RawMessage{
		json.RawMessage(`{}`),
		json.RawMessage(`null`),
		json.RawMessage(``),
		json.RawMessage(`[]`),
	} {
		got := extractToolOutput(emptyRaw, diffContent)
		if got == "{}" || !strings.Contains(got, "+a := 2") || !strings.Contains(got, "--- a/main.go") {
			t.Fatalf("extractToolOutput(%s) failed to fallback to content diff, got %q", string(emptyRaw), got)
		}
	}

	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	cap1, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "工具与交错测试船长", DefaultWorkspacePath: wsDir})
	cap2, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "崩溃单错测试船长", DefaultWorkspacePath: wsDir})

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
					// Interleaved: thinking -> tool_call(write_file with {} rawOutput + diff + locations) -> text1 -> tool_call(failed) -> text2
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_thought_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"先写文件"}`),
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "tool_call",
						ToolCallID:    "tc-write",
						Name:          "write_file",
						Title:         "写入 app.go",
						Locations:     []acp.ToolLocation{{Path: "app.go", Line: 10}},
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "tool_call_update",
						ToolCallID:    "tc-write",
						Status:        "completed",
						RawOutput:     json.RawMessage(`{}`),
						Content:       diffContent,
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"第一段正文"}`),
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "tool_call",
						ToolCallID:    "tc-fail",
						Name:          "run_command",
						Title:         "运行失败命令",
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "tool_call_update",
						ToolCallID:    "tc-fail",
						Status:        "failed",
						RawOutput:     json.RawMessage(`"exit status 1"`),
					})
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"第二段正文"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				return
			}
			// Client #1 for cap2: simulate simultaneous OnExit(non-EOF err) AND PromptBlocks returning err!
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				crashErr := errors.New("broken pipe: read stdout failed")
				mc.opts.OnExit(crashErr)
				return nil, crashErr
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	if err := mgr.RunPrompt(cap1.ID, "测试工具状态与交错块"); err != nil {
		t.Fatalf("cap1 RunPrompt: %v", err)
	}

	// Verify streaming deltas: tc-fail MUST emit State=="ERROR", tc-write MUST have diff output (not "{}").
	sawFailErrorState := false
	sawWriteDiffOutput := false
	for _, d := range bus.snapshotDeltas() {
		if d.Step == nil {
			continue
		}
		if d.Step.ToolCallID == "tc-fail" && d.Step.State == "ERROR" {
			sawFailErrorState = true
		}
		if d.Step.ToolCallID == "tc-write" && d.Step.State == "DONE" && strings.Contains(d.Step.Output, "+a := 2") {
			sawWriteDiffOutput = true
		}
	}
	if !sawFailErrorState {
		t.Fatalf("expected failed tool_call_update to broadcast State=='ERROR'")
	}
	if !sawWriteDiffOutput {
		t.Fatalf("expected write_file with rawOutput='{}' to fallback to diff output")
	}

	// Verify persisted assistant event preserves exact interleaved block order AND locations!
	var assistantEv *store.EventRecord
	for _, ev := range st.ListEvents(cap1.ID, 30) {
		if ev.Type == "assistant" {
			e := ev
			assistantEv = &e
		}
	}
	if assistantEv == nil {
		t.Fatalf("missing assistant event")
	}
	rawP, _ := json.Marshal(assistantEv.Payload)
	var decoded struct {
		Blocks []persistedAssistantBlock `json:"blocks"`
	}
	if err := json.Unmarshal(rawP, &decoded); err != nil {
		t.Fatalf("unmarshal assistant blocks: %v", err)
	}
	wantTypes := []string{"thinking", "tool_use", "text", "tool_use", "text"}
	if len(decoded.Blocks) != len(wantTypes) {
		t.Fatalf("expected interleaved blocks %v, got %+v", wantTypes, decoded.Blocks)
	}
	for i, wt := range wantTypes {
		if decoded.Blocks[i].Type != wt {
			t.Fatalf("block[%d] expected type=%s, got %+v", i, wt, decoded.Blocks[i])
		}
	}
	if len(decoded.Blocks[1].Locations) != 1 || decoded.Blocks[1].Locations[0].Path != "app.go" || decoded.Blocks[1].Locations[0].Line != 10 {
		t.Fatalf("expected tool_use block to preserve locations, got %+v", decoded.Blocks[1].Locations)
	}

	// 2. Verify non-EOF crash emits AT MOST 1 error event!
	_ = mgr.RunPrompt(cap2.ID, "触发非EOF崩溃")
	errCount := 0
	for _, ev := range st.ListEvents(cap2.ID, 30) {
		if ev.Type == "error" {
			errCount++
		}
	}
	if errCount != 1 {
		t.Fatalf("expected exactly 1 error event on dual-path non-EOF crash, got %d", errCount)
	}
}

func TestIdleCrewHibernationAndAutoCompactTrigger(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
		s.AutoCompactAt = 1000
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "压缩与休眠船长", DefaultWorkspacePath: wsDir})
	crewJam, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "可休眠船员", WorkspacePath: wsDir})

	var compactTriggered atomic.Bool
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if txt == "/compact" {
					compactTriggered.Store(true)
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				if txt == "TRIGGER-USAGE-OVER-LIMIT" {
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "usage_update",
						Used:          1200,
						Size:          2000,
					})
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	mgr.crewIdleHibernateAfter = 80 * time.Millisecond
	defer mgr.Shutdown()

	// 1. Run crew turn via queue -> after draining & idle 80ms, crew subprocess hibernates (CloseSession + Close),
	//    preserving jam.AcpSessionID so the next turn seamlessly calls ResumeSessionWithOptions!
	if err := mgr.EnqueuePrompt(crewJam.ID, PromptRequest{Text: "CREW-WORK-1", Delivery: "queue"}); err != nil {
		t.Fatalf("enqueue crew: %v", err)
	}
	waitUntil(t, 3*time.Second, "crew hibernated cleanly", func() bool {
		clients := factory.allClients()
		if len(clients) == 0 {
			return false
		}
		clients[0].mu.Lock()
		closed := clients[0].closed && len(clients[0].closeSessionCalls) > 0
		clients[0].mu.Unlock()
		return closed
	})

	hibernatedCrew, _ := st.GetJam(crewJam.ID)
	if strings.TrimSpace(hibernatedCrew.AcpSessionID) == "" {
		t.Fatalf("hibernation MUST preserve jam.AcpSessionID for seamless resume")
	}
	prevSessID := hibernatedCrew.AcpSessionID

	// Wake hibernated crew with a new prompt -> must resume prevSessID on a brand new client!
	if err := mgr.RunPrompt(crewJam.ID, "CREW-WAKE-2"); err != nil {
		t.Fatalf("crew wake after hibernation: %v", err)
	}
	clients := factory.allClients()
	if len(clients) < 2 {
		t.Fatalf("expected new client spawned after hibernation, got %d", len(clients))
	}
	clients[1].mu.Lock()
	resumedIDs := append([]string(nil), clients[1].resumeSessIDs...)
	clients[1].mu.Unlock()
	if len(resumedIDs) != 1 || resumedIDs[0] != prevSessID {
		t.Fatalf("expected hibernated crew to resume %q, got %v", prevSessID, resumedIDs)
	}

	// 2. AutoCompactAt: Captain crosses 1000 tokens -> automatically triggers official /compact!
	if err := mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "TRIGGER-USAGE-OVER-LIMIT", Delivery: "queue"}); err != nil {
		t.Fatalf("enqueue captain usage turn: %v", err)
	}
	waitUntil(t, 4*time.Second, "auto /compact triggered", func() bool {
		return compactTriggered.Load()
	})
}

func TestWorkflowPolicyCaptainMappingAndCrewSkillsInjection(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	// Captain 1: Poteto WorkflowPolicy fully enabled (strict gate + decision trail + deslop).
	capOn, capOnMeta, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "工作流开启船长",
		DefaultWorkspacePath: wsDir,
		WorkflowPolicy: &store.WorkflowPolicy{
			Enabled:                       true,
			DesignBeforeComplexCode:       true,
			BlastRadiusBeforeCriticalEdit: true,
			AutoDeslopBeforeReport:        true,
			ReviewGateMode:                store.ReviewGateStrict,
			EnableDecisionTrail:           true,
		},
	})
	if err != nil {
		t.Fatalf("CreateCaptain capOn: %v", err)
	}
	_, err = st.WriteDriveFile(capOn.ID, "skills/deploy-check/SKILL.md", "---\nname: deploy-check\ndescription: 发布前检查清单\n---\n# Body\n")
	if err != nil {
		t.Fatalf("WriteDriveFile deploy-check: %v", err)
	}

	// Captain 2: Poteto WorkflowPolicy explicitly disabled.
	capOff, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "工作流关闭船长",
		DefaultWorkspacePath: wsDir,
		WorkflowPolicy: &store.WorkflowPolicy{
			Enabled:                       false,
			DesignBeforeComplexCode:       false,
			BlastRadiusBeforeCriticalEdit: false,
			AutoDeslopBeforeReport:        false,
			ReviewGateMode:                store.ReviewGateOff,
			EnableDecisionTrail:           false,
		},
	})
	if err != nil {
		t.Fatalf("CreateCaptain capOff: %v", err)
	}

	// Coder crew with assigned skills under capOn.
	coderCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:      capOn.ID,
		Title:          "编码船员",
		WorkspacePath:  wsDir,
		CrewRole:       store.CrewRoleCoder,
		AssignedSkills: []string{"deploy-check", "/boost"},
	})
	if err != nil {
		t.Fatalf("CreateCrew coder: %v", err)
	}

	// Target worktree + independent reviewer crew under capOn.
	wtDir := filepath.Join(t.TempDir(), "wt-review-target")
	_ = os.MkdirAll(wtDir, 0o755)
	wt := store.WorktreeRecord{
		ID:           "wt_review_prompt_1",
		JamID:        coderCrew.ID,
		CaptainID:    capOn.ID,
		RepoRoot:     wsDir,
		WtPath:       wtDir,
		Branch:       "crew/coder-1",
		BaseBranch:   "main",
		Status:       "active",
		ReviewStatus: store.WorktreeReviewRunning,
	}
	if err := st.SaveWorktree(wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	reviewerCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:              capOn.ID,
		Title:                  "独立审查船员",
		WorkspacePath:          wtDir,
		CrewRole:               store.CrewRoleReviewer,
		AssignedSkills:         []string{"thermos"},
		ReviewTargetWorktreeID: wt.ID,
	})
	if err != nil {
		t.Fatalf("CreateCrew reviewer: %v", err)
	}

	factory := &richMockFactory{}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	if err := mgr.RunPrompt(capOn.ID, "启动船长1"); err != nil {
		t.Fatalf("capOn RunPrompt: %v", err)
	}
	if err := mgr.RunPrompt(capOff.ID, "启动船长2"); err != nil {
		t.Fatalf("capOff RunPrompt: %v", err)
	}
	if err := mgr.RunPrompt(coderCrew.ID, "启动编码船员"); err != nil {
		t.Fatalf("coderCrew RunPrompt: %v", err)
	}
	if err := mgr.RunPrompt(reviewerCrew.ID, "启动审查船员"); err != nil {
		t.Fatalf("reviewerCrew RunPrompt: %v", err)
	}

	clients := factory.allClients()
	if len(clients) != 4 {
		t.Fatalf("expected 4 clients, got %d", len(clients))
	}

	capOnPrompt := clients[0].newSessOpts[0].SystemPromptAppend
	for _, want := range []string{
		"session-start-agy.md",
		"invoke_subagent",
		"dispatch_crew(role=...)",
		"AskUserQuestion",
		"clarify_questions",
		"todo.md",
		`drive_write(path="decisions.tsv", append=true)`,
		"/how",
		"/architect",
		"/blast-radius",
		"严格门禁",
		"/thermos",
		"[VERDICT: PASSED]",
		"deploy-check",
		"核心 Poteto (`pstack`) 技能映射速查",
	} {
		if !strings.Contains(capOnPrompt, want) {
			t.Fatalf("capOn SystemPromptAppend missing %q:\n%s", want, capOnPrompt)
		}
	}
	// Ensure 67 pstack skills are NOT dumped verbatim into Captain prompt.
	if strings.Contains(capOnPrompt, "principle-laziness-protocol") || strings.Contains(capOnPrompt, "thermo-nuclear-code-quality-review") {
		t.Fatalf("captain prompt must NOT dump full 67 pstack skills catalog")
	}

	capOffPrompt := clients[1].newSessOpts[0].SystemPromptAppend
	if strings.Contains(capOffPrompt, "覆盖 `session-start-agy.md`") || strings.Contains(capOffPrompt, "核心 Poteto (`pstack`) 技能映射速查") {
		t.Fatalf("capOff with WorkflowPolicy.Enabled=false should NOT inject Poteto mapping override block:\n%s", capOffPrompt)
	}

	coderPrompt := clients[2].newSessOpts[0].SystemPromptAppend
	expectedDriveSkillAbs := filepath.Clean(filepath.Join(capOnMeta.DriveDir, "skills", "deploy-check", "SKILL.md"))
	for _, want := range []string{
		"/boost",
		"/swarm",
		"read_file",
		expectedDriveSkillAbs,
		"prove-it-works",
		"fix-root-causes",
		"/deslop",
		"/no-comments",
	} {
		if !strings.Contains(coderPrompt, want) {
			t.Fatalf("coderCrew SystemPromptAppend missing %q:\n%s", want, coderPrompt)
		}
	}

	reviewerPrompt := clients[3].newSessOpts[0].SystemPromptAppend
	for _, want := range []string{
		wt.ID,
		wtDir,
		"crew/coder-1",
		"worktree_diff",
		"mcp_crew_worktree_diff",
		"git_inspect",
		"mcp_crew_git_inspect",
		"report_to_captain",
		"[VERDICT: PASSED]",
		"[VERDICT: ISSUES]",
		"thermos",
	} {
		if !strings.Contains(reviewerPrompt, want) {
			t.Fatalf("reviewerCrew SystemPromptAppend missing %q:\n%s", want, reviewerPrompt)
		}
	}
	if strings.Contains(reviewerPrompt, "完工前编码自检要求") {
		t.Fatalf("reviewer crew should NOT receive coder-only AutoDeslopBeforeReport block")
	}
	// If local pstack is installed on the test machine, thermos must resolve to an absolute SKILL.md path!
	if detected, _, _ := store.DetectPstackPlugin(); detected {
		if !strings.Contains(reviewerPrompt, "SKILL.md") || !strings.Contains(reviewerPrompt, "read_file") {
			t.Fatalf("when pstack is detected, reviewer prompt must include resolved thermos SKILL.md path:\n%s", reviewerPrompt)
		}
	}
}

func TestLightweightCrewIdleHibernation60sPolicy(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "轻量休眠船长", DefaultWorkspacePath: wsDir})
	lightCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:       capJam.ID,
		Title:           "轻量船员",
		WorkspacePath:   wsDir,
		ExecutionTarget: store.ExecTargetLightweight,
	})
	if err != nil {
		t.Fatalf("CreateCrew light: %v", err)
	}
	localCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:       capJam.ID,
		Title:           "常规船员",
		WorkspacePath:   wsDir,
		ExecutionTarget: store.ExecTargetLocal,
	})
	if err != nil {
		t.Fatalf("CreateCrew local: %v", err)
	}

	factory := &richMockFactory{}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// Verify production defaults: lightweight = 60s, local = 5m.
	if got := mgr.getCrewIdleHibernateAfterForJam(lightCrew); got != 60*time.Second {
		t.Fatalf("expected lightweight idle hibernate default 60s, got %v", got)
	}
	if got := mgr.getCrewIdleHibernateAfterForJam(localCrew); got != 5*time.Minute {
		t.Fatalf("expected local idle hibernate default 5m, got %v", got)
	}

	// Speed up ONLY lightweight timeout to verify independent timer selection and hot-resume.
	mgr.lightweightIdleHibernateAfter = 70 * time.Millisecond
	mgr.crewIdleHibernateAfter = 10 * time.Second

	if err := mgr.EnqueuePrompt(lightCrew.ID, PromptRequest{Text: "LIGHT-1", Delivery: "queue"}); err != nil {
		t.Fatalf("enqueue lightCrew: %v", err)
	}
	if err := mgr.EnqueuePrompt(localCrew.ID, PromptRequest{Text: "LOCAL-1", Delivery: "queue"}); err != nil {
		t.Fatalf("enqueue localCrew: %v", err)
	}

	waitUntil(t, 3*time.Second, "lightweight crew hibernated quickly while local stays alive", func() bool {
		clients := factory.allClients()
		if len(clients) < 2 {
			return false
		}
		var closedCount int
		for _, c := range clients {
			c.mu.Lock()
			if c.closed && len(c.closeSessionCalls) > 0 {
				closedCount++
			}
			c.mu.Unlock()
		}
		return closedCount == 1
	})

	hibernatedLight, _ := st.GetJam(lightCrew.ID)
	if strings.TrimSpace(hibernatedLight.AcpSessionID) == "" {
		t.Fatalf("lightweight hibernation MUST preserve AcpSessionID for hot wake")
	}
	prevLightSessID := hibernatedLight.AcpSessionID

	// Local crew must still have an active open session in mgr.sessions.
	mgr.mu.Lock()
	_, lightStillInMem := mgr.sessions[lightCrew.ID]
	_, localStillInMem := mgr.sessions[localCrew.ID]
	mgr.mu.Unlock()
	if lightStillInMem {
		t.Fatalf("expected lightweight crew session evicted after hibernation")
	}
	if !localStillInMem {
		t.Fatalf("expected local crew session to remain alive during lightweight 60s window")
	}

	// Hot wake lightweight crew -> must call ResumeSessionWithOptions with preserved session ID.
	if err := mgr.RunPrompt(lightCrew.ID, "LIGHT-WAKE-2"); err != nil {
		t.Fatalf("lightCrew hot wake failed: %v", err)
	}
	allClients := factory.allClients()
	if len(allClients) < 3 {
		t.Fatalf("expected 3rd client spawned for lightweight hot wake, got %d", len(allClients))
	}
	resumedClient := allClients[len(allClients)-1]
	resumedClient.mu.Lock()
	resumedIDs := append([]string(nil), resumedClient.resumeSessIDs...)
	resumedClient.mu.Unlock()
	if len(resumedIDs) != 1 || resumedIDs[0] != prevLightSessID {
		t.Fatalf("expected lightweight crew hot wake to resume %q, got %v", prevLightSessID, resumedIDs)
	}
}

func TestRemoteSSHCrewValidationAndConfigPassthrough(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "云端船长", DefaultWorkspacePath: wsDir})
	remoteCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:       capJam.ID,
		Title:           "云端 SSH 船员",
		WorkspacePath:   wsDir,
		ExecutionTarget: store.ExecTargetRemoteSSH,
	})
	if err != nil {
		t.Fatalf("CreateCrew remote_ssh: %v", err)
	}

	factory := &richMockFactory{}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	// 1. RemoteSSH disabled / unconfigured -> clear Chinese error and 0 clients spawned!
	err = mgr.RunPrompt(remoteCrew.ID, "远端未启用测试")
	if err == nil {
		t.Fatalf("expected error when RemoteSSH is not enabled")
	}
	if !strings.Contains(err.Error(), "云端 SSH") || !strings.Contains(err.Error(), "设置") {
		t.Fatalf("expected clear Chinese guidance error, got: %v", err)
	}
	if len(factory.allClients()) != 0 {
		t.Fatalf("expected 0 ACP clients created when RemoteSSH disabled, got %d", len(factory.allClients()))
	}

	// 2. Enable RemoteSSH in settings -> passthrough RemoteSSHConfig, use RemoteWorkspace as cwd,
	//    and omit local 127.0.0.1 loopback MCPServers!
	_, err = st.UpdateSettings(func(s *store.AppSettings) {
		s.RemoteSSH = &store.RemoteSSHNodeConfig{
			Enabled:         true,
			Label:           "云端开发机",
			Host:            "dev@cloud-box.example.com",
			Port:            2222,
			IdentityFile:    "C:/keys/id_ed25519",
			RemoteBin:       "/usr/local/bin/antigravity",
			RemoteWorkspace: "/home/dev/agy-remote-repo",
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings RemoteSSH: %v", err)
	}

	if err := mgr.RunPrompt(remoteCrew.ID, "在远端运行构建"); err != nil {
		t.Fatalf("remote_ssh RunPrompt failed: %v", err)
	}
	clients := factory.allClients()
	if len(clients) != 1 {
		t.Fatalf("expected 1 remote client spawned, got %d", len(clients))
	}
	cl := clients[0]
	if cl.opts.RemoteSSH == nil {
		t.Fatalf("expected ClientOptions.RemoteSSH to be populated")
	}
	if cl.opts.RemoteSSH.Host != "dev@cloud-box.example.com" ||
		cl.opts.RemoteSSH.Port != 2222 ||
		cl.opts.RemoteSSH.IdentityFile != "C:/keys/id_ed25519" ||
		cl.opts.RemoteSSH.RemoteBin != "/usr/local/bin/antigravity" {
		t.Fatalf("unexpected ClientOptions.RemoteSSH: %+v", *cl.opts.RemoteSSH)
	}
	sessOpt := cl.newSessOpts[0]
	if sessOpt.Cwd != "/home/dev/agy-remote-repo" {
		t.Fatalf("expected remote cwd '/home/dev/agy-remote-repo', got %q", sessOpt.Cwd)
	}
	if len(sessOpt.MCPServers) != 0 {
		t.Fatalf("remote_ssh crew MUST NOT mount local 127.0.0.1 loopback MCPServers, got %+v", sessOpt.MCPServers)
	}
	if len(sessOpt.AdditionalDirectories) != 0 {
		t.Fatalf("remote_ssh crew MUST NOT pass local Windows AdditionalDirectories, got %+v", sessOpt.AdditionalDirectories)
	}
	if !strings.Contains(sessOpt.SystemPromptAppend, "远程 SSH 云端执行模式") || strings.Contains(sessOpt.SystemPromptAppend, "mcp_crew_report_to_captain") {
		t.Fatalf("remote_ssh crew prompt should explain remote execution without loopback MCP:\n%s", sessOpt.SystemPromptAppend)
	}
}

func TestIndependentReviewCrewAutoWritebackWorktreeStatus(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "审查回写船长", DefaultWorkspacePath: wsDir})
	coder, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "被审编码船员", WorkspacePath: wsDir})

	mkWT := func(id, branch string) store.WorktreeRecord {
		wt := store.WorktreeRecord{
			ID:           id,
			JamID:        coder.ID,
			CaptainID:    capJam.ID,
			RepoRoot:     wsDir,
			WtPath:       wsDir,
			Branch:       branch,
			BaseBranch:   "main",
			Status:       "active",
			ReviewStatus: store.WorktreeReviewRunning,
		}
		if err := st.SaveWorktree(wt); err != nil {
			t.Fatalf("SaveWorktree %s: %v", id, err)
		}
		return wt
	}

	wtPass := mkWT("wt_auto_pass", "crew/pass")
	wtIssues := mkWT("wt_auto_issues", "crew/issues")
	wtPreserved := mkWT("wt_already_final", "crew/preserved")
	wtErr := mkWT("wt_auto_err", "crew/err")
	wtEmpty := mkWT("wt_auto_empty", "crew/empty")
	wtWhitespace := mkWT("wt_auto_whitespace", "crew/whitespace")
	wtPreservedEmpty := mkWT("wt_preserved_empty", "crew/preserved-empty")
	wtStaleThenEmpty := mkWT("wt_stale_then_empty", "crew/stale-empty")

	revPass, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "通过审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtPass.ID,
	})
	revIssues, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "问题审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtIssues.ID,
	})
	revPreserved, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "已标定审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtPreserved.ID,
	})
	revErr, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "异常审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtErr.ID,
	})
	revEmpty, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "空响应审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtEmpty.ID,
	})
	revWhitespace, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "空白响应审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtWhitespace.ID,
	})
	revPreservedEmpty, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "提前写回但空正文审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtPreservedEmpty.ID,
	})
	revStaleThenEmpty, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID: capJam.ID, Title: "首轮通过次轮空响应审查员", WorkspacePath: wsDir,
		CrewRole: store.CrewRoleReviewer, ReviewTargetWorktreeID: wtStaleThenEmpty.ID,
	})

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				switch txt {
				case "RUN-PASS":
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"[VERDICT: PASSED] 代码逻辑清晰，单测全部通过，无阻塞问题。"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case "RUN-ISSUES":
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"[VERDICT: ISSUES] acp_manager.go:120 存在潜在并发竞态，必须修复。"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case "RUN-PRESERVED":
					// Simulate report_to_captain already marking the worktree as passed before turn completion.
					_, _ = st.UpdateWorktreeReview(wtPreserved.ID, store.WorktreeReviewPassed, revPreserved.ID, "已由 report_to_captain 确认通过")
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"[VERDICT: ISSUES] 这段后续文本不应覆盖 report_to_captain 既定结论"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case "RUN-ERR":
					return nil, errors.New("remote review timeout")
				case "RUN-EMPTY":
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case "RUN-WHITESPACE":
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"   \n\t  "}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				case "RUN-PRESERVED-EMPTY":
					_, _ = st.UpdateWorktreeReview(wtPreservedEmpty.ID, store.WorktreeReviewPassed, revPreservedEmpty.ID, "已由 report_to_captain 显式通过")
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				default:
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	if err := mgr.RunPrompt(revPass.ID, "RUN-PASS"); err != nil {
		t.Fatalf("revPass: %v", err)
	}
	if err := mgr.RunPrompt(revIssues.ID, "RUN-ISSUES"); err != nil {
		t.Fatalf("revIssues: %v", err)
	}
	if err := mgr.RunPrompt(revPreserved.ID, "RUN-PRESERVED"); err != nil {
		t.Fatalf("revPreserved: %v", err)
	}
	if err := mgr.RunPrompt(revErr.ID, "RUN-ERR"); err == nil {
		t.Fatalf("expected revErr to return error")
	}
	if err := mgr.RunPrompt(revEmpty.ID, "RUN-EMPTY"); err != nil {
		t.Fatalf("revEmpty: %v", err)
	}
	if err := mgr.RunPrompt(revWhitespace.ID, "RUN-WHITESPACE"); err != nil {
		t.Fatalf("revWhitespace: %v", err)
	}
	if err := mgr.RunPrompt(revPreservedEmpty.ID, "RUN-PRESERVED-EMPTY"); err != nil {
		t.Fatalf("revPreservedEmpty: %v", err)
	}
	if err := mgr.RunPrompt(revStaleThenEmpty.ID, "RUN-PASS"); err != nil {
		t.Fatalf("revStaleThenEmpty turn 1: %v", err)
	}
	if _, err := st.UpdateWorktreeReview(wtStaleThenEmpty.ID, store.WorktreeReviewRunning, revStaleThenEmpty.ID, "re-running"); err != nil {
		t.Fatalf("reset wtStaleThenEmpty running: %v", err)
	}
	if err := mgr.RunPrompt(revStaleThenEmpty.ID, "RUN-EMPTY"); err != nil {
		t.Fatalf("revStaleThenEmpty turn 2: %v", err)
	}

	gotPass, _ := st.GetWorktree(wtPass.ID)
	if gotPass.ReviewStatus != store.WorktreeReviewPassed || gotPass.ReviewCrewID != revPass.ID {
		t.Fatalf("expected wtPass status=passed crew=%s, got %+v", revPass.ID, gotPass)
	}

	gotIssues, _ := st.GetWorktree(wtIssues.ID)
	if gotIssues.ReviewStatus != store.WorktreeReviewIssues || gotIssues.ReviewCrewID != revIssues.ID {
		t.Fatalf("expected wtIssues status=issues crew=%s, got %+v", revIssues.ID, gotIssues)
	}

	gotPreserved, _ := st.GetWorktree(wtPreserved.ID)
	if gotPreserved.ReviewStatus != store.WorktreeReviewPassed || gotPreserved.ReviewSummary != "已由 report_to_captain 确认通过" {
		t.Fatalf("already-finalized review status from report_to_captain MUST NOT be overwritten, got %+v", gotPreserved)
	}

	gotErr, _ := st.GetWorktree(wtErr.ID)
	if gotErr.ReviewStatus != store.WorktreeReviewIssues || !strings.Contains(gotErr.ReviewSummary, "remote review timeout") {
		t.Fatalf("expected errored review crew to mark worktree issues, got %+v", gotErr)
	}

	for _, emptyCheck := range []struct {
		name string
		wtID string
		crew string
	}{
		{"empty", wtEmpty.ID, revEmpty.ID},
		{"whitespace", wtWhitespace.ID, revWhitespace.ID},
		{"stale-then-empty", wtStaleThenEmpty.ID, revStaleThenEmpty.ID},
	} {
		got, _ := st.GetWorktree(emptyCheck.wtID)
		if got.ReviewStatus != store.WorktreeReviewIssues || got.ReviewCrewID != emptyCheck.crew {
			t.Fatalf("%s empty review MUST mark issues (never auto-pass), got %+v", emptyCheck.name, got)
		}
		if !strings.Contains(got.ReviewSummary, "空响应") || !strings.Contains(got.ReviewSummary, "阻断自动放行") {
			t.Fatalf("%s expected explicit empty-response block summary, got %q", emptyCheck.name, got.ReviewSummary)
		}
	}

	gotPreservedEmpty, _ := st.GetWorktree(wtPreservedEmpty.ID)
	if gotPreservedEmpty.ReviewStatus != store.WorktreeReviewPassed || gotPreservedEmpty.ReviewSummary != "已由 report_to_captain 显式通过" {
		t.Fatalf("explicit report_to_captain passed verdict MUST be preserved even when final turn text is empty, got %+v", gotPreservedEmpty)
	}

	if v := inferReviewVerdict("", ""); v != store.WorktreeReviewIssues {
		t.Fatalf("inferReviewVerdict(\"\", \"\") MUST return issues, got %q", v)
	}
	if v := inferReviewVerdict("  \r\n\t ", "   "); v != store.WorktreeReviewIssues {
		t.Fatalf("inferReviewVerdict whitespace MUST return issues, got %q", v)
	}

	// Verify Worktrees StatePatch broadcast occurred for auto-updated worktrees.
	patchedWTs := map[string]string{}
	for _, p := range bus.snapshotPatches() {
		for _, w := range p.Worktrees {
			patchedWTs[w.ID] = w.ReviewStatus
		}
	}
	if patchedWTs[wtPass.ID] != store.WorktreeReviewPassed ||
		patchedWTs[wtIssues.ID] != store.WorktreeReviewIssues ||
		patchedWTs[wtErr.ID] != store.WorktreeReviewIssues ||
		patchedWTs[wtEmpty.ID] != store.WorktreeReviewIssues ||
		patchedWTs[wtWhitespace.ID] != store.WorktreeReviewIssues ||
		patchedWTs[wtStaleThenEmpty.ID] != store.WorktreeReviewIssues {
		t.Fatalf("expected StatePatch{Worktrees} broadcast for auto-updated worktrees, got %+v", patchedWTs)
	}
}

func TestProbeRuntimePopulatesPstackAndRemoteSSHCapabilities(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	factory := &richMockFactory{}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	_, wantPstack, err := st.ScanAllSkillsCatalog("")
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog: %v", err)
	}
	wantSSH := acp.IsRemoteSSHAvailable()

	// 1. Lightweight probe (fullACP=false) must populate capability fields too.
	rtLight, _ := mgr.ProbeRuntime(context.Background(), false)
	if rtLight.CloudAcpSupported {
		t.Fatalf("CloudAcpSupported MUST be false")
	}
	if rtLight.RemoteSshAvailable != wantSSH {
		t.Fatalf("expected RemoteSshAvailable=%v, got %v", wantSSH, rtLight.RemoteSshAvailable)
	}
	if rtLight.PstackDetected != wantPstack.Detected || rtLight.PstackVersion != wantPstack.Version || rtLight.PstackSkillCount != wantPstack.SkillCount {
		t.Fatalf("light probe pstack mismatch: got (%v, %q, %d) want (%v, %q, %d)",
			rtLight.PstackDetected, rtLight.PstackVersion, rtLight.PstackSkillCount,
			wantPstack.Detected, wantPstack.Version, wantPstack.SkillCount)
	}

	// 2. Full ACP probe (fullACP=true) must populate and persist capability fields alongside ACP readiness.
	rtFull, err := mgr.ProbeRuntime(context.Background(), true)
	if err != nil {
		t.Fatalf("ProbeRuntime(fullACP=true): %v", err)
	}
	if !rtFull.AcpReady || rtFull.CloudAcpSupported {
		t.Fatalf("unexpected full probe status: %+v", rtFull)
	}
	if rtFull.RemoteSshAvailable != wantSSH ||
		rtFull.PstackDetected != wantPstack.Detected ||
		rtFull.PstackVersion != wantPstack.Version ||
		rtFull.PstackSkillCount != wantPstack.SkillCount {
		t.Fatalf("full probe capability mismatch: got %+v want pstack=%+v ssh=%v", rtFull, wantPstack, wantSSH)
	}

	persisted := st.GetRuntimeStatus()
	if persisted.CloudAcpSupported ||
		persisted.RemoteSshAvailable != wantSSH ||
		persisted.PstackDetected != wantPstack.Detected ||
		persisted.PstackVersion != wantPstack.Version ||
		persisted.PstackSkillCount != wantPstack.SkillCount {
		t.Fatalf("persisted RuntimeStatus capability mismatch: %+v", persisted)
	}

	wantPi := piagent.DetectPiRuntime()
	if rtLight.PiAvailable != wantPi.Available || rtLight.PiSource != wantPi.Source || rtLight.PiVersion != wantPi.Version || rtLight.PiPath != wantPi.Path {
		t.Fatalf("light probe Pi mismatch: got (%v,%q,%q,%q) want (%v,%q,%q,%q)",
			rtLight.PiAvailable, rtLight.PiSource, rtLight.PiVersion, rtLight.PiPath,
			wantPi.Available, wantPi.Source, wantPi.Version, wantPi.Path)
	}
	if persisted.PiAvailable != wantPi.Available || persisted.PiSource != wantPi.Source || persisted.PiVersion != wantPi.Version || persisted.PiPath != wantPi.Path {
		t.Fatalf("persisted RuntimeStatus Pi mismatch: %+v want %+v", persisted, wantPi)
	}
}

func writeTestOpenAISSE(w http.ResponseWriter, flusher http.Flusher, payload any) {
	b, _ := json.Marshal(payload)
	_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
	flusher.Flush()
}

func TestV6CustomModelPiEngineEndToEndWithCaptainMCP(t *testing.T) {
	piInfo := piagent.DetectPiRuntime()
	if !piInfo.Available {
		t.Skip("Pi runtime not available on this host")
	}

	// Mock OpenAI SSE server that triggers real Captain HTTP MCP tools (`task_create` & `dispatch_crew`)
	// through the embedded Pi (--mode rpc) engine.
	var turnCount atomic.Int32
	mockOpenAI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-v6-e2e" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"error":{"message":"bad api key"}}`))
			return
		}
		rawBody, _ := io.ReadAll(r.Body)
		var req struct {
			Model    string `json:"model"`
			Messages []struct {
				Role       string          `json:"role"`
				Content    json.RawMessage `json:"content"`
				ToolCallID string          `json:"tool_call_id,omitempty"`
			} `json:"messages"`
			Tools []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		_ = json.Unmarshal(rawBody, &req)

		hasCaptainTools := false
		for _, tl := range req.Tools {
			if tl.Function.Name == "mcp_captain_task_create" {
				hasCaptainTools = true
				break
			}
		}
		hasToolResult := false
		for _, m := range req.Messages {
			if m.Role == "tool" {
				hasToolResult = true
				break
			}
		}

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		flusher, ok := w.(http.Flusher)
		if !ok {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}

		n := turnCount.Add(1)
		if hasCaptainTools && !hasToolResult {
			// Step 1: Call real Captain HTTP MCP tools `mcp_captain_task_create` and `mcp_captain_dispatch_crew`.
			writeTestOpenAISSE(w, flusher, map[string]any{
				"id":      fmt.Sprintf("chatcmpl-%d", n),
				"object":  "chat.completion.chunk",
				"created": time.Now().Unix(),
				"model":   req.Model,
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{
						"role": "assistant",
						"tool_calls": []map[string]any{
							{
								"index": 0,
								"id":    "call_v6_task_1",
								"type":  "function",
								"function": map[string]any{
									"name":      "mcp_captain_task_create",
									"arguments": `{"title":"验证 Pi 船长任务板","priority":"high"}`,
								},
							},
							{
								"index": 1,
								"id":    "call_v6_crew_1",
								"type":  "function",
								"function": map[string]any{
									"name":      "mcp_captain_dispatch_crew",
									"arguments": `{"title":"Pi 自定义模型船员","brief":"执行一次快速核验","role":"explorer","model":"custom:ds-e2e"}`,
								},
							},
						},
					},
					"finish_reason": nil,
				}},
			})
			writeTestOpenAISSE(w, flusher, map[string]any{
				"id":      fmt.Sprintf("chatcmpl-%d", n),
				"object":  "chat.completion.chunk",
				"created": time.Now().Unix(),
				"model":   req.Model,
				"choices": []map[string]any{{
					"index":         0,
					"delta":         map[string]any{},
					"finish_reason": "tool_calls",
				}},
				"usage": map[string]any{"prompt_tokens": 120, "completion_tokens": 30, "total_tokens": 150},
			})
			_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			flusher.Flush()
			return
		}

		// Step 2: Final assistant reply after MCP tool results.
		writeTestOpenAISSE(w, flusher, map[string]any{
			"id":      fmt.Sprintf("chatcmpl-%d", n),
			"object":  "chat.completion.chunk",
			"created": time.Now().Unix(),
			"model":   req.Model,
			"choices": []map[string]any{{
				"index": 0,
				"delta": map[string]any{
					"role":    "assistant",
					"content": "已通过 Pi 引擎成功建单并派发自定义模型船员。",
				},
				"finish_reason": nil,
			}},
		})
		writeTestOpenAISSE(w, flusher, map[string]any{
			"id":      fmt.Sprintf("chatcmpl-%d", n),
			"object":  "chat.completion.chunk",
			"created": time.Now().Unix(),
			"model":   req.Model,
			"choices": []map[string]any{{
				"index":         0,
				"delta":         map[string]any{},
				"finish_reason": "stop",
			}},
			"usage": map[string]any{"prompt_tokens": 200, "completion_tokens": 25, "total_tokens": 225},
		})
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	defer mockOpenAI.Close()

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	st.SetDiscoveredModels([]store.AntigravityModelInfo{
		{ID: "gemini-4-neon-high", DisplayName: "Gemini 4 Neon (High)", Group: "Gemini 4"},
	})
	_, err = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
		s.DispatchMode = "auto_async"
		s.CustomModels = []store.CustomModelConfig{
			{
				ID:               "ds-e2e",
				Name:             "DeepSeek Mock E2E",
				Protocol:         store.CustomProtocolOpenAI,
				BaseURL:          mockOpenAI.URL + "/v1",
				APIKey:           "sk-v6-e2e",
				ModelID:          "deepseek-chat",
				ContextWindow:    64000,
				SupportsThinking: false,
				Enabled:          true,
			},
			{
				ID:       "ds-disabled",
				Name:     "已禁用模型",
				Protocol: store.CustomProtocolOpenAI,
				BaseURL:  mockOpenAI.URL + "/v1",
				APIKey:   "sk-v6-e2e",
				ModelID:  "deepseek-disabled",
				Enabled:  false,
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	// Start real Server (with mock factory for official models, while custom:* routes to real piagent.NewClient!).
	srv, err := New(Options{
		Store:         st,
		ClientFactory: &richMockFactory{},
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("server.Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Disabled / missing custom models must return clear Chinese guidance errors.
	disabledCap, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "禁用模型测试船长",
		Model: "custom:ds-disabled",
	})
	if err != nil {
		t.Fatalf("CreateCaptain disabled: %v", err)
	}
	if err := srv.acpMgr.RunPrompt(disabledCap.ID, "hello"); err == nil || !strings.Contains(err.Error(), "尚未启用") {
		t.Fatalf("expected clear Chinese error for disabled custom model, got: %v", err)
	}

	missingCap, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "缺失模型测试船长",
		Model: "custom:not-exists",
	})
	if err != nil {
		t.Fatalf("CreateCaptain missing: %v", err)
	}
	if err := srv.acpMgr.RunPrompt(missingCap.ID, "hello"); err == nil || !strings.Contains(err.Error(), "未找到自定义模型") {
		t.Fatalf("expected clear Chinese error for missing custom model, got: %v", err)
	}

	// 2. Enabled custom model routes through real piagent.Client + real Captain HTTP MCP!
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:   "Pi 引擎船长",
		Model:   "custom:ds-e2e",
		AcpMode: "auto",
	})
	if err != nil {
		t.Fatalf("CreateCaptain e2e: %v", err)
	}

	if err := srv.acpMgr.RunPrompt(capJam.ID, "请建一个任务并派一位船员做快速核验"); err != nil {
		t.Fatalf("RunPrompt via Pi engine failed: %v", err)
	}

	// Verify Captain jam kept exact "custom:ds-e2e" model (never mangled with -high or raw ModelID).
	gotCap, _ := st.GetJam(capJam.ID)
	if gotCap.Model != "custom:ds-e2e" {
		t.Fatalf("expected captain model to stay custom:ds-e2e, got %q", gotCap.Model)
	}
	if !strings.Contains(gotCap.LastSummary, "已通过 Pi 引擎成功建单") {
		t.Fatalf("expected assistant summary from Pi engine, got %q", gotCap.LastSummary)
	}

	// Verify real Captain MCP `task_create` created TSK-1.
	tasks := st.ListTasks(capJam.ID, "")
	if len(tasks) != 1 || tasks[0].Title != "验证 Pi 船长任务板" {
		t.Fatalf("expected 1 task created by Pi via Captain HTTP MCP, got %+v", tasks)
	}

	// Verify real Captain MCP `dispatch_crew` created Crew with exact custom model ID (no -high suffix!).
	crews := st.ListCrewByCaptain(capJam.ID)
	if len(crews) != 1 || crews[0].Model != "custom:ds-e2e" {
		t.Fatalf("expected 1 crew dispatched with model=custom:ds-e2e, got %+v", crews)
	}

	// Verify official discovered models list was NOT clobbered by Pi's custom model ConfigOptions.
	models := st.Models()
	foundOfficial := false
	for _, m := range models {
		if m.ID == "gemini-4-neon-high" {
			foundOfficial = true
			break
		}
	}
	if !foundOfficial {
		t.Fatalf("official discovered models should not be overwritten by Pi engine, got %+v", models)
	}
}

func TestV6CrossEngineModelSwitchAndRehydration(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.CustomModels = []store.CustomModelConfig{
			{
				ID:               "model-a",
				Name:             "Custom A",
				Protocol:         store.CustomProtocolOpenAI,
				BaseURL:          "http://127.0.0.1:1/v1",
				APIKey:           "sk-a",
				ModelID:          "gpt-a",
				SupportsThinking: true,
				Enabled:          true,
			},
			{
				ID:       "model-b",
				Name:     "Custom B",
				Protocol: store.CustomProtocolAnthropic,
				BaseURL:  "http://127.0.0.1:1",
				APIKey:   "sk-b",
				ModelID:  "claude-b",
				Enabled:  true,
			},
		}
	})

	var mu sync.Mutex
	var promptsByClient [][]string
	factory := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, cl *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				var texts []string
				for _, b := range blocks {
					if b.Type == "text" {
						texts = append(texts, b.Text)
					}
				}
				mu.Lock()
				promptsByClient = append(promptsByClient, texts)
				mu.Unlock()
				cl.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"收到上下文并继续处理"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "跨引擎切换船长",
		Model: "gemini-4-neon-high",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// Turn 1 on official ACP engine
	_, _ = st.AppendEvent(capJam.ID, "message", map[string]any{"actor": map[string]any{"type": "user"}, "text": "先梳理支付网关代码"})
	if err := mgr.RunPrompt(capJam.ID, "先梳理支付网关代码"); err != nil {
		t.Fatalf("Turn 1 official ACP failed: %v", err)
	}
	afterT1, _ := st.GetJam(capJam.ID)
	if afterT1.AcpSessionID == "" {
		t.Fatalf("expected AcpSessionID populated after Turn 1")
	}
	client1 := factory.clients[0]

	// Switch official -> custom:model-a: MUST close old liveSession, clear AcpSessionID, keep history, preserve exact custom:model-a!
	switchedA, err := mgr.SetConfig(context.Background(), capJam.ID, "model", "custom:model-a")
	if err != nil {
		t.Fatalf("SetConfig -> custom:model-a failed: %v", err)
	}
	if switchedA.Model != "custom:model-a" {
		t.Fatalf("expected model=custom:model-a without thought suffix, got %q", switchedA.Model)
	}
	if switchedA.AcpSessionID != "" {
		t.Fatalf("expected AcpSessionID cleared on cross-engine switch, got %q", switchedA.AcpSessionID)
	}
	client1.mu.Lock()
	c1Closed := client1.closed
	c1CloseCalls := len(client1.closeSessionCalls)
	client1.mu.Unlock()
	if !c1Closed || c1CloseCalls == 0 {
		t.Fatalf("expected old official ACP session to be closed cleanly, closed=%v closeSessionCalls=%d", c1Closed, c1CloseCalls)
	}

	// Changing thought_level while on custom model MUST NOT append -high to custom:model-a!
	afterThought, err := mgr.SetConfig(context.Background(), capJam.ID, "thought_level", "high")
	if err != nil {
		t.Fatalf("SetConfig thought_level on custom model failed: %v", err)
	}
	if afterThought.Model != "custom:model-a" || afterThought.AcpThoughtLevel != "high" {
		t.Fatalf("expected custom:model-a preserved with thought_level=high, got model=%q thought=%q", afterThought.Model, afterThought.AcpThoughtLevel)
	}

	// Switch custom:model-a -> custom:model-b (also crosses custom engine boundary)
	switchedB, err := mgr.SetConfig(context.Background(), capJam.ID, "model", "custom:model-b")
	if err != nil {
		t.Fatalf("SetConfig -> custom:model-b failed: %v", err)
	}
	if switchedB.Model != "custom:model-b" || switchedB.AcpSessionID != "" {
		t.Fatalf("expected model=custom:model-b with empty AcpSessionID, got model=%q sid=%q", switchedB.Model, switchedB.AcpSessionID)
	}

	// Switch back custom:model-b -> official ACP model
	switchedOfficial, err := mgr.SetConfig(context.Background(), capJam.ID, "model", "gemini-4-neon-medium")
	if err != nil {
		t.Fatalf("SetConfig -> official failed: %v", err)
	}
	if switchedOfficial.Model != "gemini-4-neon-medium" || switchedOfficial.AcpSessionID != "" {
		t.Fatalf("expected official model with empty AcpSessionID, got model=%q sid=%q", switchedOfficial.Model, switchedOfficial.AcpSessionID)
	}

	// History events MUST still be preserved in store!
	eventsBeforeT2 := st.ListEvents(capJam.ID, 50)
	if len(eventsBeforeT2) < 2 {
		t.Fatalf("expected historical events preserved across engine switches, got %d", len(eventsBeforeT2))
	}

	// Next turn on official engine MUST start fresh (no ResumeSession) AND inject <session_rehydration> once!
	if err := mgr.RunPrompt(capJam.ID, "继续推进支付网关重构"); err != nil {
		t.Fatalf("Turn 2 after switching back to official failed: %v", err)
	}
	if err := mgr.RunPrompt(capJam.ID, "第三轮普通追问"); err != nil {
		t.Fatalf("Turn 3 failed: %v", err)
	}

	if len(factory.clients) != 2 {
		t.Fatalf("expected 2 official clients (before and after cross-engine switch), got %d", len(factory.clients))
	}
	client2 := factory.clients[1]
	client2.mu.Lock()
	c2ResumeCount := len(client2.resumeSessIDs)
	client2.mu.Unlock()
	if c2ResumeCount != 0 {
		t.Fatalf("new session after cross-engine switch MUST NOT call ResumeSession with stale ID, got %d calls", c2ResumeCount)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(promptsByClient) != 3 {
		t.Fatalf("expected 3 prompt turns recorded, got %d", len(promptsByClient))
	}
	turn2Combined := strings.Join(promptsByClient[1], "\n")
	if !strings.Contains(turn2Combined, "<session_rehydration>") || !strings.Contains(turn2Combined, "先梳理支付网关代码") {
		t.Fatalf("expected Turn 2 after cross-engine switch to include concise rehydration context, got: %q", turn2Combined)
	}
	turn3Combined := strings.Join(promptsByClient[2], "\n")
	if strings.Contains(turn3Combined, "<session_rehydration>") {
		t.Fatalf("Turn 3 MUST NOT re-inject one-shot <session_rehydration>, got: %q", turn3Combined)
	}
}

func TestV6StandaloneSessionExecutionAutoTitleAndNoCaptainWake(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	sessJam, err := st.CreateSession(store.CreateSessionParams{})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if sessJam.Role != store.JamRoleSession || sessJam.Title != "新会话" || sessJam.CaptainID != "" {
		t.Fatalf("unexpected initial session jam: %+v", sessJam)
	}

	factory := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, cl *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				cl.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"独立会话执行完毕"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	longFirstMsg := "帮我排查 Go 并发连接池泄漏并给出完整的基准测试方案以及内存优化建议"
	if err := mgr.RunPrompt(sessJam.ID, longFirstMsg); err != nil {
		t.Fatalf("RunPrompt on standalone session failed: %v", err)
	}

	// 1. Verify NewSessionWithOptions had ZERO MCP servers (no Captain MCP, no Crew MCP), safe cwd, and standalone prompt.
	if len(factory.clients) != 1 || len(factory.clients[0].newSessOpts) != 1 {
		t.Fatalf("expected 1 NewSessionWithOptions call, got clients=%d", len(factory.clients))
	}
	opts := factory.clients[0].newSessOpts[0]
	if len(opts.MCPServers) != 0 {
		t.Fatalf("standalone session MUST NOT mount Captain or Crew MCP, got %+v", opts.MCPServers)
	}
	if opts.Cwd == "" || store.IsRestrictedSystemDir(opts.Cwd) || !strings.HasPrefix(strings.ToLower(opts.Cwd), strings.ToLower(st.DataDir())) {
		t.Fatalf("expected safe default workspace under dataDir for unbound session, got %q", opts.Cwd)
	}
	if !strings.Contains(opts.SystemPromptAppend, "/boost") || !strings.Contains(opts.SystemPromptAppend, "/swarm") || !strings.Contains(opts.SystemPromptAppend, "pstack") {
		t.Fatalf("expected standalone session prompt to preserve /boost, /swarm, and pstack skills, got %q", opts.SystemPromptAppend)
	}

	// 2. Verify auto-generated title <= 28 runes persisted & broadcast via StatePatch{Jams}.
	updated, _ := st.GetJam(sessJam.ID)
	if updated.Title == "新会话" || updated.Title == "" || len([]rune(updated.Title)) > 28 {
		t.Fatalf("expected auto-generated title <= 28 runes, got %q (len=%d)", updated.Title, len([]rune(updated.Title)))
	}
	sawTitlePatch := false
	for _, p := range bus.snapshotPatches() {
		for _, j := range p.Jams {
			if j.ID == sessJam.ID && j.Title == updated.Title {
				sawTitlePatch = true
			}
		}
	}
	if !sawTitlePatch {
		t.Fatalf("expected StatePatch{Jams} broadcast with auto-generated title %q", updated.Title)
	}

	// 3. Direct call to handleCrewTurnCompleted on a session jam MUST be a complete no-op.
	mgr.handleCrewTurnCompleted(updated, "completed", "done", PromptRequest{})
	for _, ev := range st.ListEvents(sessJam.ID, 50) {
		if ev.Type == "thread_completion" {
			t.Fatalf("standalone session MUST NEVER trigger thread_completion / captain wake")
		}
	}
}

func TestV7TurnIdSilentGuardWakeDedupeAndNoAutoArchive(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "V7测试船长", DefaultWorkspacePath: wsDir})
	crew1, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "V7船员一", WorkspacePath: wsDir})
	crew10, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "V7船员十", WorkspacePath: wsDir})

	factory := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, cl *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				cl.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"普通回复"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}
	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	mgr.wakeDebounceNormal = 2 * time.Second
	mgr.wakeDebounceUrgent = 2 * time.Second
	defer mgr.Shutdown()

	// 1. Two consecutive RunPrompt turns produce distinct non-empty turnId values.
	if err := mgr.RunPrompt(capJam.ID, "第一轮"); err != nil {
		t.Fatalf("RunPrompt 1: %v", err)
	}
	if err := mgr.RunPrompt(capJam.ID, "第二轮"); err != nil {
		t.Fatalf("RunPrompt 2: %v", err)
	}
	decodePayload := func(p any) map[string]any {
		raw, _ := json.Marshal(p)
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		return m
	}

	var turnIDs []string
	for _, ev := range st.ListEvents(capJam.ID, 50) {
		if ev.Type != "assistant" {
			continue
		}
		pm := decodePayload(ev.Payload)
		tid, _ := pm["turnId"].(string)
		if strings.TrimSpace(tid) == "" {
			t.Fatalf("assistant event missing turnId: %+v", pm)
		}
		turnIDs = append(turnIDs, tid)
	}
	if len(turnIDs) != 2 || turnIDs[0] == turnIDs[1] {
		t.Fatalf("expected 2 distinct turnIds, got %v", turnIDs)
	}

	// 2. Fallback turnId when runID is empty + [SILENT] tightening & block prefix stripping.
	checkPersist := func(runID string, isAutoWake bool, text string) (map[string]any, bool) {
		turn := &turnState{runID: runID, jamID: capJam.ID, isAutoWake: isAutoWake}
		turn.mu.Lock()
		turn.appendTextLocked(text)
		turn.mu.Unlock()
		_, silent := mgr.persistTurnAssistantEvent(capJam, turn, "end_turn", nil, 10, false)
		evs := st.ListEvents(capJam.ID, 1)
		if len(evs) == 0 {
			t.Fatalf("expected persisted assistant event")
		}
		return decodePayload(evs[len(evs)-1].Payload), silent
	}

	// 2a. Fallback turnId + valid short auto-wake [SILENT] -> silentHousekeeping=true & stripped prefix.
	pShort, sShort := checkPersist("", true, "[SILENT]\n已更新 DIGEST.md 与任务板")
	if !sShort || pShort["silentHousekeeping"] != true {
		t.Fatalf("expected short auto-wake [SILENT] to be silent, got silent=%v payload=%+v", sShort, pShort)
	}
	if tid, _ := pShort["turnId"].(string); !strings.HasPrefix(tid, "turn_") {
		t.Fatalf("expected fallback turn_ prefix when runID empty, got %q", tid)
	}
	rawShort, _ := json.Marshal(pShort)
	if strings.Contains(string(rawShort), "[SILENT]") {
		t.Fatalf("expected [SILENT] prefix stripped from persisted blocks: %s", string(rawShort))
	}

	// 2b. Auto-wake with Markdown heading after [SILENT] -> MUST NOT be silent, prefix stripped.
	pHeading, sHeading := checkPersist("run_heading", true, "[SILENT]\n### 调研结论\n已完成全部接口核查。")
	if sHeading || pHeading["silentHousekeeping"] == true {
		t.Fatalf("heading reply with [SILENT] MUST NOT be silent, got payload=%+v", pHeading)
	}
	rawHeading, _ := json.Marshal(pHeading)
	if strings.Contains(string(rawHeading), "[SILENT]") || !strings.Contains(string(rawHeading), "### 调研结论") {
		t.Fatalf("expected [SILENT] stripped while keeping ### heading: %s", string(rawHeading))
	}

	// 2c. Auto-wake with code block after [SILENT] -> MUST NOT be silent, prefix stripped.
	pCode, sCode := checkPersist("run_code", true, "[SILENT] 代码如下：\n```go\nfmt.Println(1)\n```")
	if sCode || pCode["silentHousekeeping"] == true {
		t.Fatalf("code fence reply with [SILENT] MUST NOT be silent, got payload=%+v", pCode)
	}
	rawCode, _ := json.Marshal(pCode)
	if strings.Contains(string(rawCode), "[SILENT]") {
		t.Fatalf("expected [SILENT] stripped from code fence reply: %s", string(rawCode))
	}

	// 2d. Auto-wake > 220 runes -> MUST NOT be silent, prefix stripped.
	longText := "[SILENT] " + strings.Repeat("长汇报内容", 50) // 250 runes
	pLong, sLong := checkPersist("run_long", true, longText)
	if sLong || pLong["silentHousekeeping"] == true {
		t.Fatalf("long (>220 runes) reply with [SILENT] MUST NOT be silent, got payload=%+v", pLong)
	}
	rawLong, _ := json.Marshal(pLong)
	if strings.Contains(string(rawLong), "[SILENT]") {
		t.Fatalf("expected [SILENT] stripped from long reply: %s", string(rawLong))
	}

	// 3. IsJamBusy checks working status / running queue / active turn cleanly.
	if mgr.IsJamBusy(crew1.ID) {
		t.Fatalf("idle crew1 should not be busy")
	}
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) { j.Status = store.JamStatusWorking })
	if !mgr.IsJamBusy(crew1.ID) {
		t.Fatalf("working crew1 must report IsJamBusy=true")
	}
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) { j.Status = store.JamStatusIdle })
	if mgr.IsJamBusy(crew1.ID) {
		t.Fatalf("restored idle crew1 must report IsJamBusy=false")
	}

	// 4. enqueueWakeItem deduplicates redundant non-urgent task_event for same crew,
	// without touching urgent events or similarly-prefixed crew codes (CREW-1 vs CREW-10).
	mgr.enqueueWakeItem(capJam.ID, wakeEventItem{
		kind:    "task_event",
		summary: fmt.Sprintf("船员 %s 将任务 TSK-1 状态推进为 in_review", crew1.Code),
		urgent:  false,
	})
	mgr.enqueueWakeItem(capJam.ID, wakeEventItem{
		kind:    "task_event",
		summary: fmt.Sprintf("船员 %s 将任务 TSK-2 状态推进为 in_review", crew10.Code),
		urgent:  false,
	})
	mgr.enqueueWakeItem(capJam.ID, wakeEventItem{
		kind:      "crew_completed",
		crewJamID: crew1.ID,
		crewCode:  crew1.Code,
		title:     crew1.Title,
		outcome:   "completed",
		summary:   "调研完成",
	})
	mgr.mu.Lock()
	buf := mgr.wakeBuffers[capJam.ID]
	var remaining []wakeEventItem
	if buf != nil {
		remaining = append(remaining, buf.items...)
		if buf.timer != nil {
			buf.timer.Stop()
		}
		delete(mgr.wakeBuffers, capJam.ID)
	}
	mgr.mu.Unlock()
	if len(remaining) != 2 {
		t.Fatalf("expected crew1 task_event deduped leaving crew10 task_event + crew1 crew_completed, got %d: %+v", len(remaining), remaining)
	}

	// 5. Prompt & wake instructions prohibit auto-archiving and forbid [SILENT] on final reports.
	capMeta, hasCap := st.GetCaptain(capJam.ID)
	sysPrompt := mgr.buildCaptainSystemPromptAppend(capJam, capMeta, hasCap)
	for _, want := range []string{"archive_crew", "严禁船长自主调用 `archive_crew`", "严禁以 `[SILENT]` 开头"} {
		if !strings.Contains(sysPrompt, want) {
			t.Fatalf("captain system prompt missing %q", want)
		}
	}
	wakePrompt := formatBatchedWakePrompt([]wakeEventItem{{
		kind:      "crew_completed",
		crewJamID: crew1.ID,
		crewCode:  crew1.Code,
		title:     crew1.Title,
		outcome:   "completed",
		summary:   "完成",
	}})
	for _, want := range []string{"严禁自主调用 `archive_crew`", "严禁以 `[SILENT]` 开头"} {
		if !strings.Contains(wakePrompt, want) {
			t.Fatalf("batched wake prompt missing %q", want)
		}
	}
}

func TestDifficultyRoutingCaptainSystemPrompt(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	capJam, capMeta, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "分档提示词船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	mgr := newACPManager(st, &richMockFactory{}, newFakeACPBus())
	defer mgr.Shutdown()

	// 1. Default enabled state emits 4H standard / 4N complex routing guidance without locked roles.
	promptDefault := mgr.buildCaptainSystemPromptAppend(capJam, capMeta, true)
	for _, want := range []string{
		"### 智能难度分档派发（省额度高效路由）",
		"`tier: \"standard\"`",
		"Gemini 4 Hydrogen（高思考）",
		"`tier: \"complex\"`",
		"Gemini 4 Neon（高思考）",
		"`tierReason`",
		"省略 `model` 参数",
	} {
		if !strings.Contains(promptDefault, want) {
			t.Fatalf("default captain prompt missing %q:\n%s", want, promptDefault)
		}
	}
	if strings.Contains(promptDefault, "已固定模型角色") {
		t.Fatalf("did not expect locked role note when no roles are locked:\n%s", promptDefault)
	}

	// 2. Role locks appear deterministically in coder -> explorer -> reviewer -> architect order.
	_, err = st.UpdateSettings(func(s *store.AppSettings) {
		s.CrewDefaults = &store.CrewDefaultsConfig{
			RoleProfiles: map[string]store.CrewModelProfile{
				store.CrewRoleReviewer: {
					Model:        "gemini-4-argon-high",
					ThoughtLevel: "high",
				},
				store.CrewRoleCoder: {
					Model: "gemini-4-neon-xhigh",
				},
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}
	promptLocked := mgr.buildCaptainSystemPromptAppend(capJam, capMeta, true)
	if !strings.Contains(promptLocked, "已固定模型角色") {
		t.Fatalf("expected locked role note in captain prompt:\n%s", promptLocked)
	}
	coderPos := strings.Index(promptLocked, "`coder` → Gemini 4 Neon（极高思考）")
	reviewerPos := strings.Index(promptLocked, "`reviewer` → Gemini 4 Argon（高思考）")
	if coderPos < 0 || reviewerPos < 0 || coderPos >= reviewerPos {
		t.Fatalf("expected deterministic coder before reviewer locked role order, got coderPos=%d reviewerPos=%d\n%s", coderPos, reviewerPos, promptLocked)
	}

	// 3. Disabling difficultyRouting omits the section completely.
	updatedCap, err := st.UpdateCaptainConfig(capJam.ID, &store.CrewDefaultsConfig{
		DifficultyRouting: &store.CrewDifficultyRouting{Enabled: false},
	}, nil)
	if err != nil {
		t.Fatalf("UpdateCaptainConfig: %v", err)
	}
	promptDisabled := mgr.buildCaptainSystemPromptAppend(capJam, updatedCap, true)
	if strings.Contains(promptDisabled, "智能难度分档派发") {
		t.Fatalf("expected difficulty routing section omitted when enabled=false:\n%s", promptDisabled)
	}
}

func TestReleaseWorktreeSessionsStopsAndClosesAllOccupants(t *testing.T) {
	baseDir := t.TempDir()
	repoRoot := filepath.Join(baseDir, "repo")
	wtDir := filepath.Join(repoRoot, ".worktrees", "wt-rel-1")
	subDir := filepath.Join(wtDir, "apps", "web")
	sessOnlyDir := filepath.Join(wtDir, "nested", "sess")
	siblingDir := filepath.Join(repoRoot, ".worktrees", "wt-rel-10")
	for _, dir := range []string{repoRoot, wtDir, subDir, sessOnlyDir, siblingDir} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
	}

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "Worktree释放船长",
		DefaultWorkspacePath: repoRoot,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	coder, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "编码船员",
		WorkspacePath: wtDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew coder: %v", err)
	}
	wt := store.WorktreeRecord{
		ID:           "wt_release_test_1",
		JamID:        coder.ID,
		CaptainID:    capJam.ID,
		RepoRoot:     repoRoot,
		WtPath:       wtDir,
		Branch:       "crew/rel-1",
		BaseBranch:   "main",
		Status:       "active",
		ReviewStatus: store.WorktreeReviewRunning,
	}
	reviewer, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:              capJam.ID,
		Title:                  "独立审查船员",
		WorkspacePath:          wtDir,
		CrewRole:               store.CrewRoleReviewer,
		ReviewTargetWorktreeID: wt.ID,
	})
	if err != nil {
		t.Fatalf("CreateCrew reviewer: %v", err)
	}
	wt.ReviewCrewID = reviewer.ID
	if err := st.SaveWorktree(wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	_, _ = st.UpdateJam(coder.ID, func(j *store.Jam) {
		j.WorktreeID = wt.ID
	})

	// Crew without WorktreeID whose WorkspacePath is a subdirectory using forward slashes.
	subdirCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "子目录船员",
		WorkspacePath: filepath.ToSlash(subDir) + "/",
	})
	if err != nil {
		t.Fatalf("CreateCrew subdirCrew: %v", err)
	}

	// Crew whose store WorkspacePath is later moved out, leaving only active sess.cwd inside wt.WtPath.
	sessionOnlyCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "仅会话路径占用船员",
		WorkspacePath: sessOnlyDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew sessionOnlyCrew: %v", err)
	}

	// Sibling worktree (.worktrees/wt-rel-10) must NOT match prefix of .worktrees/wt-rel-1.
	siblingCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "兄弟Worktree船员",
		WorkspacePath: siblingDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew siblingCrew: %v", err)
	}

	holdStarted := make(chan string, 4)
	releaseHold := make(chan struct{})
	var closeOnce sync.Once
	defer closeOnce.Do(func() { close(releaseHold) })

	var clientMu sync.Mutex
	clientByCwd := make(map[string]*richMockACPClient)
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onNewSession = func(ctx context.Context, mc *richMockACPClient, opts acp.SessionOptions) (*acp.SessionNewResult, error) {
				clientMu.Lock()
				clientByCwd[filepath.Clean(opts.Cwd)] = mc
				clientMu.Unlock()
				return &acp.SessionNewResult{
					SessionID:     fmt.Sprintf("rel_sess_%d", idx),
					ConfigOptions: standardTestConfigOptions("default"),
				}, nil
			}
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.HasPrefix(txt, "HOLD:") {
					holdStarted <- strings.TrimPrefix(txt, "HOLD:")
					select {
					case <-ctx.Done():
						return &acp.PromptResult{StopReason: "cancelled"}, nil
					case <-releaseHold:
						return &acp.PromptResult{StopReason: "end_turn"}, nil
					}
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	mgr := newACPManager(st, factory, newFakeACPBus())
	defer mgr.Shutdown()

	// Start idle active sessions for captain, subdirCrew, sessionOnlyCrew, and siblingCrew.
	for _, jid := range []string{capJam.ID, subdirCrew.ID, sessionOnlyCrew.ID, siblingCrew.ID} {
		if err := mgr.RunPrompt(jid, "READY"); err != nil {
			t.Fatalf("RunPrompt %s: %v", jid, err)
		}
	}
	// Clear sessionOnlyCrew's store WorkspacePath so only m.sessions[id].cwd remains inside wtDir.
	_, _ = st.UpdateJam(sessionOnlyCrew.ID, func(j *store.Jam) {
		j.WorkspacePath = repoRoot
	})

	// Launch concurrent in-flight turns for coder and reviewer.
	coderErrCh := make(chan error, 1)
	reviewerErrCh := make(chan error, 1)
	go func() {
		coderErrCh <- mgr.RunPrompt(coder.ID, "HOLD:coder")
	}()
	go func() {
		reviewerErrCh <- mgr.RunPrompt(reviewer.ID, "HOLD:reviewer")
	}()

	seenHold := map[string]bool{}
	deadline := time.After(5 * time.Second)
	for len(seenHold) < 2 {
		select {
		case tag := <-holdStarted:
			seenHold[tag] = true
		case <-deadline:
			t.Fatalf("timed out waiting for coder/reviewer turns to start, got %+v", seenHold)
		}
	}

	mgr.mu.Lock()
	coderSess := mgr.sessions[coder.ID]
	reviewerSess := mgr.sessions[reviewer.ID]
	subdirSess := mgr.sessions[subdirCrew.ID]
	sessOnlySess := mgr.sessions[sessionOnlyCrew.ID]
	capSess := mgr.sessions[capJam.ID]
	siblingSess := mgr.sessions[siblingCrew.ID]
	mgr.mu.Unlock()

	for name, s := range map[string]*jamSession{
		"coder":       coderSess,
		"reviewer":    reviewerSess,
		"subdir":      subdirSess,
		"sessionOnly": sessOnlySess,
		"captain":     capSess,
		"sibling":     siblingSess,
	} {
		if s == nil {
			t.Fatalf("expected active session for %s before ReleaseWorktreeSessions", name)
		}
	}

	mgr.ReleaseWorktreeSessions(wt)

	for _, ch := range []chan error{coderErrCh, reviewerErrCh} {
		select {
		case <-ch:
		case <-time.After(5 * time.Second):
			t.Fatalf("expected cancelled coder/reviewer RunPrompt to finish promptly after ReleaseWorktreeSessions")
		}
	}

	mgr.mu.Lock()
	for _, shouldBeGone := range []string{coder.ID, reviewer.ID, subdirCrew.ID, sessionOnlyCrew.ID} {
		if _, exists := mgr.sessions[shouldBeGone]; exists {
			mgr.mu.Unlock()
			t.Fatalf("expected session %s to be removed from m.sessions after ReleaseWorktreeSessions", shouldBeGone)
		}
	}
	if _, exists := mgr.sessions[capJam.ID]; !exists {
		mgr.mu.Unlock()
		t.Fatalf("expected captain session on repoRoot to remain active")
	}
	if _, exists := mgr.sessions[siblingCrew.ID]; !exists {
		mgr.mu.Unlock()
		t.Fatalf("expected sibling worktree session on wt-rel-10 to remain active")
	}
	mgr.mu.Unlock()

	for name, sess := range map[string]*jamSession{
		"coder":       coderSess,
		"reviewer":    reviewerSess,
		"subdir":      subdirSess,
		"sessionOnly": sessOnlySess,
	} {
		mc := sess.client.(*richMockACPClient)
		mc.mu.Lock()
		closed := mc.closed
		closeSessCount := len(mc.closeSessionCalls)
		mc.mu.Unlock()
		if !closed || closeSessCount != 1 {
			t.Fatalf("expected %s client closed with CloseSession called, got closed=%v closeSessionCalls=%d", name, closed, closeSessCount)
		}
	}

	for name, sess := range map[string]*jamSession{
		"captain": capSess,
		"sibling": siblingSess,
	} {
		mc := sess.client.(*richMockACPClient)
		mc.mu.Lock()
		closed := mc.closed
		mc.mu.Unlock()
		if closed {
			t.Fatalf("expected %s client NOT to be closed by ReleaseWorktreeSessions", name)
		}
	}
}

func TestWorktreeRPCReleaseSessionsAndReviewBrief(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGit := func(dir string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	runGit(repoDir, "init")
	runGit(repoDir, "config", "user.email", "test@example.com")
	runGit(repoDir, "config", "user.name", "Test")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	runGit(repoDir, "add", ".")
	runGit(repoDir, "commit", "-m", "init")

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "RPC集成验证船长",
		DefaultWorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var promptMu sync.Mutex
	var reviewBriefs []string
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.Contains(txt, "[独立审查任务") {
					promptMu.Lock()
					reviewBriefs = append(reviewBriefs, txt)
					promptMu.Unlock()
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"[VERDICT: PASSED] 审查完成"}`),
					})
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	defer srv.acpMgr.Shutdown()

	// Helper to spin up a coder crew + real git worktree + active reviewer session, then release via target RPC.
	createWorktreeCrew := func(title string) (store.Jam, store.WorktreeRecord) {
		coder, _, cErr := st.CreateCrew(store.CreateCrewParams{
			CaptainID:     capJam.ID,
			Title:         title,
			WorkspacePath: repoDir,
			CrewRole:      store.CrewRoleCoder,
		})
		if cErr != nil {
			t.Fatalf("CreateCrew %s: %v", title, cErr)
		}
		wt, wtErr := worktree.Create(repoDir, coder.ID, "")
		if wtErr != nil {
			t.Fatalf("worktree.Create %s: %v", title, wtErr)
		}
		updated, _ := st.UpdateJam(coder.ID, func(j *store.Jam) {
			j.WorktreeID = wt.ID
			j.WorkspacePath = wt.WtPath
		})
		if sErr := st.SaveWorktree(*wt); sErr != nil {
			t.Fatalf("SaveWorktree %s: %v", title, sErr)
		}
		if err := os.WriteFile(filepath.Join(wt.WtPath, title+".txt"), []byte(title+"\n"), 0o644); err != nil {
			t.Fatalf("write worktree file: %v", err)
		}
		runGit(wt.WtPath, "add", ".")
		runGit(wt.WtPath, "commit", "-m", title)
		if pErr := srv.acpMgr.RunPrompt(updated.ID, "coder ready"); pErr != nil {
			t.Fatalf("coder RunPrompt: %v", pErr)
		}
		return updated, *wt
	}

	// 1. rpcWorktreeReview -> prompt guides reviewer to use worktree_diff & git_inspect in plan mode;
	//    then rpcWorktreeMerge releases both coder and reviewer sessions cleanly.
	_, wtMerge := createWorktreeCrew("merge-case")
	revParams, _ := json.Marshal(map[string]any{
		"worktreeId": wtMerge.ID,
		"reviewKind": "interrogate",
	})
	revRes, rpcErr := srv.rpcWorktreeReview(context.Background(), revParams)
	if rpcErr != nil {
		t.Fatalf("rpcWorktreeReview failed: %+v", rpcErr)
	}
	revJam := revRes.(map[string]any)["jam"].(store.Jam)

	deadline := time.Now().Add(5 * time.Second)
	for {
		curWt, _ := st.GetWorktree(wtMerge.ID)
		curRev, _ := st.GetJam(revJam.ID)
		if curWt.ReviewStatus == store.WorktreeReviewPassed && curRev.Status != store.JamStatusWorking {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for reviewer completion, wt=%+v jam=%+v", curWt, curRev)
		}
		time.Sleep(20 * time.Millisecond)
	}

	promptMu.Lock()
	if len(reviewBriefs) == 0 {
		promptMu.Unlock()
		t.Fatalf("expected reviewer to receive [独立审查任务] brief")
	}
	brief := reviewBriefs[0]
	promptMu.Unlock()
	for _, want := range []string{"plan", "worktree_diff", "mcp_crew_worktree_diff", "git_inspect", "mcp_crew_git_inspect", "report_to_captain"} {
		if !strings.Contains(brief, want) {
			t.Fatalf("rpcWorktreeReview brief missing %q:\n%s", want, brief)
		}
	}

	mergeParams, _ := json.Marshal(map[string]any{
		"worktreeId": wtMerge.ID,
		"strategy":   "squash",
	})
	mergeRes, rpcErr := srv.rpcWorktreeMerge(context.Background(), mergeParams)
	if rpcErr != nil {
		t.Fatalf("rpcWorktreeMerge failed: %+v", rpcErr)
	}
	if mergeRes.(map[string]any)["merged"] != true {
		t.Fatalf("expected merged=true, got %+v", mergeRes)
	}
	srv.acpMgr.mu.Lock()
	_, coderStillOpen := srv.acpMgr.sessions[wtMerge.JamID]
	_, revStillOpen := srv.acpMgr.sessions[revJam.ID]
	srv.acpMgr.mu.Unlock()
	if coderStillOpen || revStillOpen {
		t.Fatalf("expected both coder and reviewer sessions released after rpcWorktreeMerge (coder=%v rev=%v)", coderStillOpen, revStillOpen)
	}

	// 2. rpcWorktreeDiscard releases reviewer & coder sessions cleanly.
	_, wtDiscard := createWorktreeCrew("discard-case")
	revDiscard, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:              capJam.ID,
		Title:                  "丢弃测试审查员",
		WorkspacePath:          wtDiscard.WtPath,
		CrewRole:               store.CrewRoleReviewer,
		ReviewTargetWorktreeID: wtDiscard.ID,
	})
	_, _ = st.UpdateWorktreeReview(wtDiscard.ID, store.WorktreeReviewIssues, revDiscard.ID, "needs work")
	if err := srv.acpMgr.RunPrompt(revDiscard.ID, "reviewer ready"); err != nil {
		t.Fatalf("revDiscard RunPrompt: %v", err)
	}
	discardParams, _ := json.Marshal(map[string]any{"worktreeId": wtDiscard.ID})
	if _, rpcErr := srv.rpcWorktreeDiscard(discardParams); rpcErr != nil {
		t.Fatalf("rpcWorktreeDiscard failed: %+v", rpcErr)
	}
	srv.acpMgr.mu.Lock()
	_, discardCoderOpen := srv.acpMgr.sessions[wtDiscard.JamID]
	_, discardRevOpen := srv.acpMgr.sessions[revDiscard.ID]
	srv.acpMgr.mu.Unlock()
	if discardCoderOpen || discardRevOpen {
		t.Fatalf("expected both coder and reviewer sessions released after rpcWorktreeDiscard (coder=%v rev=%v)", discardCoderOpen, discardRevOpen)
	}

	// 3. rpcCrewDelete with active worktree also releases reviewer session on that worktree.
	coderDel, wtDel := createWorktreeCrew("delete-case")
	revDel, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:              capJam.ID,
		Title:                  "删船员测试审查员",
		WorkspacePath:          wtDel.WtPath,
		CrewRole:               store.CrewRoleReviewer,
		ReviewTargetWorktreeID: wtDel.ID,
	})
	_, _ = st.UpdateWorktreeReview(wtDel.ID, store.WorktreeReviewRunning, revDel.ID, "running")
	if err := srv.acpMgr.RunPrompt(revDel.ID, "reviewer ready"); err != nil {
		t.Fatalf("revDel RunPrompt: %v", err)
	}
	delParams, _ := json.Marshal(map[string]any{"jamId": coderDel.ID, "force": true})
	if _, rpcErr := srv.rpcCrewDelete(delParams); rpcErr != nil {
		t.Fatalf("rpcCrewDelete failed: %+v", rpcErr)
	}
	srv.acpMgr.mu.Lock()
	_, delCoderOpen := srv.acpMgr.sessions[coderDel.ID]
	_, delRevOpen := srv.acpMgr.sessions[revDel.ID]
	srv.acpMgr.mu.Unlock()
	if delCoderOpen || delRevOpen {
		t.Fatalf("expected both coder and reviewer sessions released after rpcCrewDelete (coder=%v rev=%v)", delCoderOpen, delRevOpen)
	}
}

func TestGenUISystemPromptGuidanceCaptainAndSession(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}

	capJam, capMeta, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "生成式UI提示词船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	sessJam, err := st.CreateSession(store.CreateSessionParams{
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	mgr := newACPManager(st, &richMockFactory{}, newFakeACPBus())
	defer mgr.Shutdown()

	captainPrompt := mgr.buildCaptainSystemPromptAppend(capJam, capMeta, true)
	sessionPrompt := mgr.buildSessionSystemPromptAppend(sessJam, wsDir)

	commonRequirements := []string{
		"生成式 UI 与高信噪比输出契约",
		"严禁为了形式感强行套 UI 卡片",
		"```openui",
		"root = Card([...])",
		"严格位置参数",
		"@ToAssistant",
		"```mermaid",
		`<agent-embed src="`,
		"skills/genui/SKILL.md",
	}
	for _, want := range commonRequirements {
		if !strings.Contains(captainPrompt, want) {
			t.Fatalf("captain SystemPromptAppend missing %q:\n%s", want, captainPrompt)
		}
		if !strings.Contains(sessionPrompt, want) {
			t.Fatalf("session SystemPromptAppend missing %q:\n%s", want, sessionPrompt)
		}
	}

	// Ensure prompt stays compact (no 50KB full openuiChatLibrary prompt dump).
	if len(sessionPrompt) > 4096 {
		t.Fatalf("expected concise session SystemPromptAppend (<= 4096 bytes), got %d bytes", len(sessionPrompt))
	}
	if len(captainPrompt) > 16384 {
		t.Fatalf("expected compact captain SystemPromptAppend (<= 16384 bytes), got %d bytes", len(captainPrompt))
	}

	// Captain prompt must keep Delegation-First reminder at the bottom and never instruct Captain to call read_file itself.
	if !strings.Contains(captainPrompt, "船长自身不直接调 `read_file`") {
		t.Fatalf("captain prompt should route skills/genui/SKILL.md reading to crew")
	}
	genuiIdx := strings.Index(captainPrompt, "### 生成式 UI 与高信噪比输出契约")
	reiterateIdx := strings.Index(captainPrompt, "### 最高优先级铁律重申")
	if genuiIdx < 0 || reiterateIdx < 0 || genuiIdx >= reiterateIdx {
		t.Fatalf("expected GenUI section before final Delegation-First reiteration, got genuiIdx=%d reiterateIdx=%d", genuiIdx, reiterateIdx)
	}
}

func TestWorktreeReviewStateMachineAndFailureRecovery(t *testing.T) {
	setupEnv := func(t *testing.T, createRealGitWt bool, setup func(idx int, c *richMockACPClient)) (*store.Store, *Server, *websocket.Conn, *richMockFactory, store.Jam, store.Jam, store.WorktreeRecord) {
		t.Helper()
		tmp := t.TempDir()
		dataDir := filepath.Join(tmp, "data")
		repoDir := filepath.Join(tmp, "repo")
		wtDir := filepath.Join(tmp, "wt1")
		branch := "crew/review-sm"
		if createRealGitWt {
			initTestGitRepo(t, repoDir, map[string]string{
				"main.go": "package main\nfunc main() {}\n",
			})
			cmd := exec.Command("git", "worktree", "add", "-b", branch, wtDir)
			cmd.Dir = repoDir
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("git worktree add failed: %v (%s)", err, string(out))
			}
		} else {
			if err := os.MkdirAll(repoDir, 0o755); err != nil {
				t.Fatalf("mkdir repoDir: %v", err)
			}
			if err := os.MkdirAll(wtDir, 0o755); err != nil {
				t.Fatalf("mkdir wtDir: %v", err)
			}
		}

		st, err := store.New(dataDir)
		if err != nil {
			t.Fatalf("store.New: %v", err)
		}
		capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
			Alias:                "审查状态机船长",
			DefaultWorkspacePath: repoDir,
			WorkflowPolicy: &store.WorkflowPolicy{
				Enabled:        true,
				ReviewGateMode: store.ReviewGateStrict,
			},
		})
		if err != nil {
			t.Fatalf("CreateCaptain: %v", err)
		}

		coder, _, err := st.CreateCrew(store.CreateCrewParams{
			CaptainID:     capJam.ID,
			Title:         "编码船员",
			WorkspacePath: wtDir,
			CrewRole:      store.CrewRoleCoder,
		})
		if err != nil {
			t.Fatalf("CreateCrew coder: %v", err)
		}
		wt := store.WorktreeRecord{
			ID:        "wt_sm_1",
			JamID:     coder.ID,
			CaptainID: capJam.ID,
			RepoRoot:  repoDir,
			WtPath:    wtDir,
			Branch:    branch,
			Status:    "active",
		}
		if err := st.SaveWorktree(wt); err != nil {
			t.Fatalf("SaveWorktree: %v", err)
		}
		_, _ = st.UpdateJam(coder.ID, func(j *store.Jam) {
			j.WorktreeID = wt.ID
			j.WorkspacePath = wt.WtPath
		})

		factory := &richMockFactory{setup: setup}
		srv, err := New(Options{Store: st, ClientFactory: factory})
		if err != nil {
			t.Fatalf("New server: %v", err)
		}
		if err := srv.Start(); err != nil {
			t.Fatalf("Start server: %v", err)
		}
		conn := subscribeWS(t, srv)
		t.Cleanup(func() {
			_ = conn.Close(websocket.StatusNormalClosure, "done")
			_ = srv.Shutdown()
		})
		return st, srv, conn, factory, capJam, coder, wt
	}

	countThreadCompletion := func(st *store.Store, capID string) int {
		n := 0
		for _, ev := range st.ListEvents(capID, 100) {
			if ev.Type == "thread_completion" {
				n++
			}
		}
		return n
	}

	t.Run("acp_start_failed_marks_issues_and_notifies_captain", func(t *testing.T) {
		st, _, conn, _, capJam, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onStart = func(ctx context.Context, _ *richMockACPClient) error {
					return errors.New("mock start boom")
				}
			}
		})

		revRes, _ := callRPC(t, conn, "rev-start-fail", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review RPC failed unexpectedly: %+v", revRes.Error)
		}
		reviewerID := revRes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)

		waitUntil(t, 12*time.Second, "start failure marks issues & notifies captain", func() bool {
			gotWt, ok := st.GetWorktree(wt.ID)
			revJam, jOk := st.GetJam(reviewerID)
			return ok && jOk &&
				gotWt.ReviewStatus == store.WorktreeReviewIssues &&
				revJam.Status == store.JamStatusError &&
				countThreadCompletion(st, capJam.ID) >= 1
		})
		// Ensure no async caller write-order race overwrites issues back to running.
		time.Sleep(50 * time.Millisecond)
		if gotWt, _ := st.GetWorktree(wt.ID); gotWt.ReviewStatus != store.WorktreeReviewIssues {
			t.Fatalf("expected ReviewStatus to stay issues (no write-order race), got %+v", gotWt)
		}
	})

	t.Run("acp_config_failed_marks_issues_and_notifies_captain", func(t *testing.T) {
		st, _, conn, _, capJam, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onSetConfig = func(ctx context.Context, _ *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
					return nil, errors.New("mock set_config boom")
				}
			}
		})

		revRes, _ := callRPC(t, conn, "rev-cfg-fail", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review RPC failed: %+v", revRes.Error)
		}
		waitUntil(t, 12*time.Second, "config failure marks issues & emits thread_completion", func() bool {
			gotWt, ok := st.GetWorktree(wt.ID)
			return ok &&
				gotWt.ReviewStatus == store.WorktreeReviewIssues &&
				countThreadCompletion(st, capJam.ID) >= 1
		})
	})

	t.Run("ensure_session_cancel_resets_running_to_none", func(t *testing.T) {
		enteredStart := make(chan struct{})
		var startOnce sync.Once
		st, _, conn, _, _, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onStart = func(ctx context.Context, _ *richMockACPClient) error {
					startOnce.Do(func() { close(enteredStart) })
					<-ctx.Done()
					return ctx.Err()
				}
			}
		})

		revRes, _ := callRPC(t, conn, "rev-ensure-cancel", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review RPC failed: %+v", revRes.Error)
		}
		reviewerID := revRes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)

		select {
		case <-enteredStart:
		case <-time.After(12 * time.Second):
			t.Fatalf("reviewer did not enter Start during ensureSession")
		}
		if gotWt, _ := st.GetWorktree(wt.ID); gotWt.ReviewStatus != store.WorktreeReviewRunning || gotWt.ReviewCrewID != reviewerID {
			t.Fatalf("expected worktree running before cancel, got %+v", gotWt)
		}

		stopRes, _ := callRPC(t, conn, "stop-ensure", "chat.stop", map[string]any{"jamId": reviewerID})
		if stopRes.Error != nil {
			t.Fatalf("chat.stop failed: %+v", stopRes.Error)
		}

		waitUntil(t, 12*time.Second, "cancelled ensureSession resets worktree review to none", func() bool {
			gotWt, ok := st.GetWorktree(wt.ID)
			return ok && gotWt.ReviewStatus == store.WorktreeReviewNone && gotWt.ReviewCrewID == ""
		})
	})

	t.Run("sess_closed_exits_running_cleanly", func(t *testing.T) {
		inConfig := make(chan struct{})
		proceedConfig := make(chan struct{})
		var cfgOnce sync.Once
		st, srv, conn, _, capJam, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onSetConfig = func(ctx context.Context, _ *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
					cfgOnce.Do(func() {
						close(inConfig)
						select {
						case <-proceedConfig:
						case <-ctx.Done():
						}
					})
					return &acp.SetConfigOptionResult{ConfigOptions: standardTestConfigOptions(value)}, nil
				}
			}
		})

		revRes, _ := callRPC(t, conn, "rev-sess-closed", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review RPC failed: %+v", revRes.Error)
		}
		reviewerID := revRes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)

		select {
		case <-inConfig:
		case <-time.After(12 * time.Second):
			t.Fatalf("reviewer did not enter onSetConfig")
		}

		srv.acpMgr.mu.Lock()
		sess := srv.acpMgr.sessions[reviewerID]
		srv.acpMgr.mu.Unlock()
		if sess == nil {
			close(proceedConfig)
			t.Fatalf("expected active jamSession for reviewer %s during SetConfigOption", reviewerID)
		}
		sess.mu.Lock()
		sess.closed = true
		sess.mu.Unlock()
		close(proceedConfig)

		waitUntil(t, 12*time.Second, "sess.closed settles review out of running and emits thread_completion", func() bool {
			gotWt, ok := st.GetWorktree(wt.ID)
			revJam, jOk := st.GetJam(reviewerID)
			return ok && jOk &&
				gotWt.ReviewStatus == store.WorktreeReviewIssues &&
				revJam.Status == store.JamStatusError &&
				countThreadCompletion(st, capJam.ID) >= 1
		})
	})

	t.Run("duplicate_review_guard_and_ownership_protection", func(t *testing.T) {
		inPromptA := make(chan struct{})
		var promptAOnce sync.Once
		st, srv, conn, _, capJam, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 || idx == 1 {
				c.onPrompt = func(ctx context.Context, _ *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
					if idx == 0 {
						promptAOnce.Do(func() { close(inPromptA) })
					}
					<-ctx.Done()
					return nil, ctx.Err()
				}
			}
		})

		revARes, _ := callRPC(t, conn, "rev-a", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revARes.Error != nil {
			t.Fatalf("initial worktree.review failed: %+v", revARes.Error)
		}
		reviewerAID := revARes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)

		select {
		case <-inPromptA:
		case <-time.After(12 * time.Second):
			t.Fatalf("reviewerA did not enter prompt")
		}

		// Duplicate worktree.review while reviewerA is active MUST return REVIEW_ALREADY_RUNNING.
		dupRes, _ := callRPC(t, conn, "rev-dup", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if dupRes.Error == nil || dupRes.Error.Code != "REVIEW_ALREADY_RUNNING" {
			t.Fatalf("expected REVIEW_ALREADY_RUNNING error, got %+v", dupRes)
		}

		// Stop reviewerA via chat.stop -> resets ReviewStatus=none and clears ReviewCrewID.
		stopRes, _ := callRPC(t, conn, "stop-rev-a", "chat.stop", map[string]any{"jamId": reviewerAID})
		if stopRes.Error != nil {
			t.Fatalf("chat.stop reviewerA failed: %+v", stopRes.Error)
		}
		waitUntil(t, 12*time.Second, "chat.stop resets review status to none", func() bool {
			gotWt, ok := st.GetWorktree(wt.ID)
			return ok && gotWt.ReviewStatus == store.WorktreeReviewNone && gotWt.ReviewCrewID == ""
		})

		// Spawn reviewerB as current owner (blocks in onPrompt until released).
		revBRes, _ := callRPC(t, conn, "rev-b", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revBRes.Error != nil {
			t.Fatalf("reviewerB worktree.review failed: %+v", revBRes.Error)
		}
		reviewerBID := revBRes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)
		wtOwnerB, _ := st.GetWorktree(wt.ID)
		if wtOwnerB.ReviewStatus != store.WorktreeReviewRunning || wtOwnerB.ReviewCrewID != reviewerBID {
			t.Fatalf("expected reviewerB to own worktree review, got %+v", wtOwnerB)
		}

		// Stale reviewerA calling report_to_captain or finalizeWorktreeReviewIfNeeded MUST NOT clobber reviewerB.
		_, _ = callCrewMCPTool(t, srv, reviewerAID, "report_to_captain", map[string]any{
			"state":         "final",
			"summary":       "迟到的 A 报告",
			"reviewVerdict": "issues",
		})
		reviewerAJam, _ := st.GetJam(reviewerAID)
		srv.acpMgr.finalizeWorktreeReviewIfNeeded(reviewerAJam, "completed", "迟到的 A 结束回调")
		srv.acpMgr.finalizeWorktreeReviewIfNeeded(reviewerAJam, "aborted", "迟到的 A 中止回调")

		wtCheck, _ := st.GetWorktree(wt.ID)
		if wtCheck.ReviewStatus != store.WorktreeReviewRunning || wtCheck.ReviewCrewID != reviewerBID {
			t.Fatalf("stale reviewerA clobbered reviewerB ownership: %+v (cap=%s)", wtCheck, capJam.ID)
		}

		// Current owner reviewerB CAN transition wt to passed.
		passRes, isErr := callCrewMCPTool(t, srv, reviewerBID, "report_to_captain", map[string]any{
			"state":         "final",
			"summary":       "B 审查通过",
			"reviewVerdict": "passed",
		})
		if isErr || passRes["reviewVerdict"] != "passed" {
			t.Fatalf("reviewerB report_to_captain failed: err=%v res=%+v", isErr, passRes)
		}
		if wtPassed, _ := st.GetWorktree(wt.ID); wtPassed.ReviewStatus != store.WorktreeReviewPassed || wtPassed.ReviewCrewID != reviewerBID {
			t.Fatalf("expected reviewerB passed status, got %+v", wtPassed)
		}
	})

	t.Run("archive_reviewer_and_archive_coder_cleanup", func(t *testing.T) {
		inRevPrompt := make(chan struct{})
		var revOnce sync.Once
		st, srv, conn, _, _, coder, wt := setupEnv(t, true, func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, _ *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				if strings.Contains(firstPromptText(blocks), "[独立审查任务") {
					revOnce.Do(func() { close(inRevPrompt) })
					<-ctx.Done()
					return nil, ctx.Err()
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		})

		// 8a. Archiving an active reviewer resets WorktreeReviewRunning -> WorktreeReviewNone.
		rev1Res, _ := callRPC(t, conn, "rev-arch-1", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if rev1Res.Error != nil {
			t.Fatalf("worktree.review 1 failed: %+v", rev1Res.Error)
		}
		reviewer1ID := rev1Res.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)
		select {
		case <-inRevPrompt:
		case <-time.After(12 * time.Second):
			t.Fatalf("reviewer1 did not enter prompt")
		}

		if _, _, err := srv.archiveCrewJam(reviewer1ID, false, false); err != nil {
			t.Fatalf("archiveCrewJam reviewer1 failed: %v", err)
		}
		if wtAfterRevArch, _ := st.GetWorktree(wt.ID); wtAfterRevArch.ReviewStatus != store.WorktreeReviewNone || wtAfterRevArch.ReviewCrewID != "" {
			t.Fatalf("expected archiveCrewJam reviewer to reset running->none, got %+v", wtAfterRevArch)
		}

		// 8b. Start coder session + second reviewer on same wt, then archive coder -> releases worktree sessions & resets review.
		if err := srv.acpMgr.RunPrompt(coder.ID, "先执行编码任务"); err != nil {
			t.Fatalf("RunPrompt coder failed: %v", err)
		}
		// Setup factory dynamically isn't needed since rev2 also gets idx > 0 and uses default onPrompt above; wait for Running state.
		rev2Res, _ := callRPC(t, conn, "rev-arch-2", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if rev2Res.Error != nil {
			t.Fatalf("worktree.review 2 failed: %+v", rev2Res.Error)
		}
		reviewer2ID := rev2Res.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)
		waitUntil(t, 12*time.Second, "reviewer2 session registered in acpMgr", func() bool {
			srv.acpMgr.mu.Lock()
			defer srv.acpMgr.mu.Unlock()
			return srv.acpMgr.sessions[coder.ID] != nil && srv.acpMgr.sessions[reviewer2ID] != nil
		})

		if _, _, err := srv.archiveCrewJam(coder.ID, true, true); err != nil {
			t.Fatalf("archiveCrewJam coder failed: %v", err)
		}
		srv.acpMgr.mu.Lock()
		coderSessAfter := srv.acpMgr.sessions[coder.ID]
		rev2SessAfter := srv.acpMgr.sessions[reviewer2ID]
		srv.acpMgr.mu.Unlock()
		if coderSessAfter != nil || rev2SessAfter != nil {
			t.Fatalf("expected archiveCrewJam coder to release both coder & reviewer sessions, got coder=%v reviewer2=%v", coderSessAfter != nil, rev2SessAfter != nil)
		}
		if wtAfterCoderArch, _ := st.GetWorktree(wt.ID); wtAfterCoderArch.ReviewStatus != store.WorktreeReviewNone || wtAfterCoderArch.ReviewCrewID != "" {
			t.Fatalf("expected archiveCrewJam coder to reset WorktreeReviewRunning->none, got %+v", wtAfterCoderArch)
		}
	})

	t.Run("crew_delete_resets_worktree_and_broadcasts_patch", func(t *testing.T) {
		inPrompt := make(chan struct{})
		var pOnce sync.Once
		st, _, conn, _, _, _, wt := setupEnv(t, false, func(idx int, c *richMockACPClient) {
			if idx == 0 {
				c.onPrompt = func(ctx context.Context, _ *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
					pOnce.Do(func() { close(inPrompt) })
					<-ctx.Done()
					return nil, ctx.Err()
				}
			}
		})

		revRes, _ := callRPC(t, conn, "rev-del-start", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review failed: %+v", revRes.Error)
		}
		reviewerID := revRes.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)
		select {
		case <-inPrompt:
		case <-time.After(12 * time.Second):
			t.Fatalf("reviewer did not enter prompt")
		}

		delRes, delPushed := callRPC(t, conn, "rev-del", "crew.delete", map[string]any{
			"jamId": reviewerID,
			"force": true,
		})
		if delRes.Error != nil {
			t.Fatalf("crew.delete failed: %+v", delRes.Error)
		}
		gotWt, ok := st.GetWorktree(wt.ID)
		if !ok || gotWt.ReviewStatus != store.WorktreeReviewNone || gotWt.ReviewCrewID != "" {
			t.Fatalf("expected crew.delete to reset worktree review to none, got %+v", gotWt)
		}

		sawResetPatch := false
		for _, f := range delPushed {
			if f.Type == "state_patch" && f.Patch != nil {
				for _, w := range f.Patch.Worktrees {
					if w.ID == wt.ID && w.ReviewStatus == store.WorktreeReviewNone && w.ReviewCrewID == "" {
						sawResetPatch = true
					}
				}
			}
		}
		if !sawResetPatch {
			t.Fatalf("expected WS StatePatch.Worktrees with reset reviewStatus=none after crew.delete")
		}
	})

	t.Run("shutdown_concurrent_close_and_review_sweep", func(t *testing.T) {
		var inFlight atomic.Int32
		var peakInFlight atomic.Int32
		var enteredCount atomic.Int32
		allEntered := make(chan struct{})

		st, srv, conn, factory, capJam, coder, wt := setupEnv(t, false, func(_ int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, _ *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				if enteredCount.Add(1) == 3 {
					close(allEntered)
				}
				<-ctx.Done()
				cur := inFlight.Add(1)
				for {
					prev := peakInFlight.Load()
					if cur <= prev || peakInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(80 * time.Millisecond)
				inFlight.Add(-1)
				return nil, ctx.Err()
			}
		})

		revRes, _ := callRPC(t, conn, "rev-shut", "worktree.review", map[string]any{
			"worktreeId": wt.ID,
			"reviewKind": "interrogate",
		})
		if revRes.Error != nil {
			t.Fatalf("worktree.review failed: %+v", revRes.Error)
		}
		go func() { _ = srv.acpMgr.RunPrompt(capJam.ID, "captain parallel turn") }()
		go func() { _ = srv.acpMgr.RunPrompt(coder.ID, "coder parallel turn") }()

		select {
		case <-allEntered:
		case <-time.After(12 * time.Second):
			t.Fatalf("expected all 3 mock sessions to enter prompt before Shutdown, got %d", enteredCount.Load())
		}
		if gotWt, _ := st.GetWorktree(wt.ID); gotWt.ReviewStatus != store.WorktreeReviewRunning {
			t.Fatalf("expected worktree review running before Shutdown, got %+v", gotWt)
		}

		if err := srv.Shutdown(); err != nil {
			t.Fatalf("srv.Shutdown failed: %v", err)
		}

		if peak := peakInFlight.Load(); peak < 2 {
			t.Fatalf("expected Shutdown to cancel/close active sessions concurrently (peak >= 2), got peak=%d", peak)
		}
		clients := factory.allClients()
		if len(clients) != 3 {
			t.Fatalf("expected 3 mock clients created, got %d", len(clients))
		}
		for i, cl := range clients {
			cl.mu.Lock()
			closed := cl.closed
			cl.mu.Unlock()
			if !closed {
				t.Fatalf("expected mock client[%d] to be closed during Shutdown", i)
			}
		}
		if gotWt, _ := st.GetWorktree(wt.ID); gotWt.ReviewStatus != store.WorktreeReviewNone || gotWt.ReviewCrewID != "" {
			t.Fatalf("expected Shutdown step-6 sweep to reset WorktreeReviewRunning->none, got %+v", gotWt)
		}
	})
}

func TestAutoWakeCircuitBreakerAndHumanReset(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
	})

	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{Alias: "熔断测试船长", DefaultWorkspacePath: wsDir})
	crew1, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员1", WorkspacePath: wsDir})
	crew2, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员2", WorkspacePath: wsDir})
	crew3, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员3", WorkspacePath: wsDir})
	crew4, _, _ := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员4", WorkspacePath: wsDir})

	var mu sync.Mutex
	var wakePrompts []string
	var humanPrompts []string

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.Contains(txt, "[船员完工异步回调") {
					mu.Lock()
					wakePrompts = append(wakePrompts, txt)
					mu.Unlock()
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"收到船员回调"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				if strings.Contains(txt, "人工介入继续") {
					mu.Lock()
					humanPrompts = append(humanPrompts, txt)
					mu.Unlock()
					mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
						SessionUpdate: "agent_message_chunk",
						Content:       json.RawMessage(`{"type":"text","text":"人工回合已处理"}`),
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}
				mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
					SessionUpdate: "agent_message_chunk",
					Content:       json.RawMessage(`{"type":"text","text":"船员完成"}`),
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	mgr.wakeDebounceNormal = 30 * time.Millisecond
	mgr.wakeDebounceUrgent = 20 * time.Millisecond
	mgr.personActiveGrace = 0
	mgr.maxConsecutiveAutoWakes = 2
	defer mgr.Shutdown()

	// 1st and 2nd crew completions should auto-wake Captain normally.
	if err := mgr.RunPrompt(crew1.ID, "任务1"); err != nil {
		t.Fatalf("crew1 RunPrompt: %v", err)
	}
	waitUntil(t, 4*time.Second, "1st auto-wake delivered", func() bool {
		mu.Lock()
		n := len(wakePrompts)
		mu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 1 && j.Status == store.JamStatusIdle
	})

	if err := mgr.RunPrompt(crew2.ID, "任务2"); err != nil {
		t.Fatalf("crew2 RunPrompt: %v", err)
	}
	waitUntil(t, 4*time.Second, "2nd auto-wake delivered", func() bool {
		mu.Lock()
		n := len(wakePrompts)
		mu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 2 && j.Status == store.JamStatusIdle
	})

	// 3rd consecutive auto-wake exceeds maxConsecutiveAutoWakes=2 -> MUST trip circuit breaker!
	if err := mgr.RunPrompt(crew3.ID, "任务3"); err != nil {
		t.Fatalf("crew3 RunPrompt: %v", err)
	}
	waitUntil(t, 4*time.Second, "auto_wake_circuit_open notification emitted", func() bool {
		for _, ev := range st.ListEvents(capJam.ID, 50) {
			if ev.Type == "notification" {
				raw, _ := json.Marshal(ev.Payload)
				if strings.Contains(string(raw), `"kind":"auto_wake_circuit_open"`) {
					return true
				}
			}
		}
		return false
	})
	time.Sleep(100 * time.Millisecond)

	mu.Lock()
	afterTripCount := len(wakePrompts)
	mu.Unlock()
	if afterTripCount != 2 {
		t.Fatalf("expected circuit breaker to block 3rd auto-wake (stay at 2), got %d", afterTripCount)
	}

	// Sending a human (non-IsAutoWake) prompt resets the consecutive streak.
	if err := mgr.EnqueuePrompt(capJam.ID, PromptRequest{
		Text:       "人工介入继续",
		Delivery:   "queue",
		IsAutoWake: false,
	}); err != nil {
		t.Fatalf("EnqueuePrompt human message: %v", err)
	}
	waitUntil(t, 4*time.Second, "human prompt processed", func() bool {
		mu.Lock()
		n := len(humanPrompts)
		mu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 1 && j.Status == store.JamStatusIdle
	})

	// 4th crew completion after human reset should auto-wake Captain again!
	if err := mgr.RunPrompt(crew4.ID, "任务4"); err != nil {
		t.Fatalf("crew4 RunPrompt: %v", err)
	}
	waitUntil(t, 4*time.Second, "auto-wake resumed after human reset", func() bool {
		mu.Lock()
		n := len(wakePrompts)
		mu.Unlock()
		j, _ := st.GetJam(capJam.ID)
		return n == 3 && j.Status == store.JamStatusIdle
	})
}

func TestWakePromptIncludesOpenReviewTasks(t *testing.T) {
	items := []wakeEventItem{{
		kind:      "crew_completed",
		crewJamID: "crew_1",
		crewCode:  "CREW-1",
		title:     "复工船员",
		outcome:   "completed",
		summary:   "修复完成",
	}}
	withoutOpen := formatBatchedWakePromptWithTasks(items, nil)
	if strings.Contains(withoutOpen, "[当前任务板未闭环任务]") {
		t.Fatalf("did not expect open tasks banner when none open:\n%s", withoutOpen)
	}

	openTasks := []store.CaptainTask{
		{Code: "TSK-1", Status: store.TaskStatusInReview, Title: "初始实现与测试"},
		{Code: "TSK-3", Status: store.TaskStatusInProgress, Title: "复工修复"},
	}
	withOpen := formatBatchedWakePromptWithTasks(items, openTasks)
	for _, want := range []string{
		"[当前任务板未闭环任务]",
		"TSK-1[in_review]: 初始实现与测试",
		"TSK-3[in_progress]: 复工修复",
		"任务板全部核销",
		`task_update(status="done")`,
	} {
		if !strings.Contains(withOpen, want) {
			t.Fatalf("expected wake prompt to contain %q:\n%s", want, withOpen)
		}
	}
}
