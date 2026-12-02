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
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/piagent"
	"agy-captain-desktop/internal/store"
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

	onNewSession     func(ctx context.Context, c *richMockACPClient, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	onResumeSession  func(ctx context.Context, c *richMockACPClient, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error)
	onSetConfig      func(ctx context.Context, c *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error)
	onPrompt         func(ctx context.Context, c *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error)
	onFlushUpdates   func(ctx context.Context, c *richMockACPClient) error
	onCancelAndWait  func(ctx context.Context, c *richMockACPClient, sessionID string) error
	asyncUpdateWG    sync.WaitGroup
	defaultCfgOption []acp.ConfigOption
}

func (c *richMockACPClient) Start(ctx context.Context) error { return nil }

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

	// Verify Worktrees StatePatch broadcast occurred for auto-updated worktrees.
	patchedWTs := map[string]string{}
	for _, p := range bus.snapshotPatches() {
		for _, w := range p.Worktrees {
			patchedWTs[w.ID] = w.ReviewStatus
		}
	}
	if patchedWTs[wtPass.ID] != store.WorktreeReviewPassed || patchedWTs[wtIssues.ID] != store.WorktreeReviewIssues || patchedWTs[wtErr.ID] != store.WorktreeReviewIssues {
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
					Model:        "claude-opus-5-5-high",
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
	reviewerPos := strings.Index(promptLocked, "`reviewer` → Claude Opus 5.5（高思考）")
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
