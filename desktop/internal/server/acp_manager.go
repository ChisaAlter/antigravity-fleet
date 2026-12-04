package server

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/piagent"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

// Compile-time checks that the official *acp.Client, *piagent.Client, and *Server satisfy expected interfaces.
var (
	_ ACPClient            = (*acp.Client)(nil)
	_ acpFlushableClient   = (*acp.Client)(nil)
	_ acpCancelWaitClient  = (*acp.Client)(nil)
	_ acpLoadSessionClient = (*acp.Client)(nil)
	_ ACPClient            = (*piagent.Client)(nil)
	_ acpFlushableClient   = (*piagent.Client)(nil)
	_ acpCancelWaitClient  = (*piagent.Client)(nil)
	_ acpLoadSessionClient = (*piagent.Client)(nil)
	_ serverBus            = (*Server)(nil)
	_ crewMCPBus           = (*Server)(nil)
	_ skillsCatalogBus     = (*Server)(nil)
)

const (
	authRequiredGuideZH      = "Antigravity CLI 尚未登录认证（-32000 Authentication required），请先在本机终端运行 agy acp --login（或 antigravity.exe acp --login）登录账号后再点击重新检测。"
	shutdownDrainTimeout     = 2500 * time.Millisecond
	closeSessionRPCTimeout   = 800 * time.Millisecond
	cancelWaitTimeout        = 2500 * time.Millisecond
	flushUpdatesTimeout      = 2 * time.Second
	defaultWakeDebounce      = 3 * time.Second
	defaultUrgentWakeDelay   = 500 * time.Millisecond
	defaultPersonActiveGrace     = 4 * time.Second
	defaultCrewIdleHibernate     = 5 * time.Minute
	lightweightCrewIdleHibernate = 60 * time.Second
	configSyncRetryDelay         = 120 * time.Millisecond
	defaultMaxConsecutiveAutoWakes = 8
)

// ACPClient abstracts *acp.Client so tests can inject a mock ACP transport without
// touching internal/acp.
type ACPClient interface {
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
}

// Optional extended interfaces implemented by *acp.Client and modern test mocks.
type acpFlushableClient interface {
	FlushUpdates(ctx context.Context) error
}

type acpCancelWaitClient interface {
	CancelAndWait(ctx context.Context, sessionID string) error
}

type acpLoadSessionClient interface {
	LoadSessionWithOptions(ctx context.Context, sessionID string, opts acp.SessionOptions) (*acp.SessionNewResult, error)
}

type acpPromptDispatchHookClient interface {
	PromptBlocksWithDispatchHook(ctx context.Context, sessionID string, blocks []acp.ContentBlock, onDispatched func()) (*acp.PromptResult, error)
}

// ClientFactory creates ACPClient instances for live or mocked ACP communication.
type ClientFactory interface {
	NewClient(opts acp.ClientOptions) (ACPClient, error)
}

type defaultClientFactory struct {
	store *store.Store
}

func (f *defaultClientFactory) NewClient(opts acp.ClientOptions) (ACPClient, error) {
	isRemoteSSH := opts.RemoteSSH != nil && strings.TrimSpace(opts.RemoteSSH.Host) != ""
	if !isRemoteSSH && strings.TrimSpace(opts.BinPath) == "" {
		override := ""
		if f.store != nil {
			override = f.store.GetSettings().AntigravityBinPath
		}
		binPath, _, err := acp.FindAntigravityBinary(override)
		if err != nil {
			return nil, err
		}
		opts.BinPath = binPath
	}
	return acp.NewClient(opts), nil
}

type serverBus interface {
	BroadcastEvent(ev store.EventRecord)
	BroadcastDelta(jamID, runID, stream, text string, step *store.DeltaStepPayload)
	BroadcastStatePatch(patch store.StatePatch)
	SyncTaskbar()
	CaptainMCPEndpoint(captainID string) string
	Port() int
	Token() string
}

// Optional cross-file Server extensions (implemented by *Server in server.go).
type crewMCPBus interface {
	CrewMCPEndpoint(crewJamID string) string
	CrewMCPToken(crewJamID string) string
}

type skillsCatalogBus interface {
	listSkillsCached(captainID string) ([]store.SkillCatalogItem, store.PstackStatus, error)
}

// PromptRequest describes one queued or immediate prompt turn for a Jam.
type PromptRequest struct {
	Text            string
	Blocks          []acp.ContentBlock
	Attachments     []store.QueueAttachment
	Delivery        string // "queue" | "interrupt" (legacy "steer" normalized to "queue")
	EmitUserMessage bool
	MessageActor    map[string]any
	IsAutoWake      bool
	WakeCrewJamID   string
	WakeKey         string
	Model           string
	AcpThoughtLevel string
	AcpMode         string
}

type queuedPromptItem struct {
	id        string
	createdAt string
	emitted   bool
	req       PromptRequest
}

type toolStepState struct {
	stepIndex int
	toolCall  string
	toolName  string
	kind      string
	title     string
	args      any
	locations []store.AskLocation
	startedAt time.Time
	resultOut bool
}

type turnOrderedBlock struct {
	kind       string // "thinking" | "text" | "tool_use"
	text       strings.Builder
	toolCallID string
}

type persistedAssistantBlock struct {
	Type         string              `json:"type"`
	Text         string              `json:"text,omitempty"`
	Presentation string              `json:"presentation,omitempty"`
	ToolCallID   string              `json:"toolCallId,omitempty"`
	ToolName     string              `json:"toolName,omitempty"`
	Args         any                 `json:"args,omitempty"`
	Locations    []store.AskLocation `json:"locations,omitempty"`
}

type turnState struct {
	runID      string
	jamID      string
	gen        uint64
	isAutoWake bool
	startedAt  time.Time
	cancel     context.CancelFunc
	cancelled  atomic.Bool
	finished   atomic.Bool
	failedOnce atomic.Bool

	mu            sync.Mutex
	thoughtBuf    strings.Builder
	textBuf       strings.Builder
	stepOrder     []string
	steps         map[string]*toolStepState
	orderedBlocks []*turnOrderedBlock
}

func (t *turnState) cancelNow() {
	if t == nil {
		return
	}
	t.cancelled.Store(true)
	if t.cancel != nil {
		t.cancel()
	}
}

func (t *turnState) isCancelled() bool {
	return t != nil && t.cancelled.Load()
}

func (t *turnState) appendThoughtLocked(chunk string) {
	t.thoughtBuf.WriteString(chunk)
	if n := len(t.orderedBlocks); n > 0 && t.orderedBlocks[n-1].kind == "thinking" {
		t.orderedBlocks[n-1].text.WriteString(chunk)
		return
	}
	blk := &turnOrderedBlock{kind: "thinking"}
	blk.text.WriteString(chunk)
	t.orderedBlocks = append(t.orderedBlocks, blk)
}

func (t *turnState) appendTextLocked(chunk string) {
	t.textBuf.WriteString(chunk)
	if n := len(t.orderedBlocks); n > 0 && t.orderedBlocks[n-1].kind == "text" {
		t.orderedBlocks[n-1].text.WriteString(chunk)
		return
	}
	blk := &turnOrderedBlock{kind: "text"}
	blk.text.WriteString(chunk)
	t.orderedBlocks = append(t.orderedBlocks, blk)
}

func (t *turnState) recordToolBlockLocked(toolCallID string) {
	t.orderedBlocks = append(t.orderedBlocks, &turnOrderedBlock{
		kind:       "tool_use",
		toolCallID: toolCallID,
	})
}

type permissionDecision struct {
	optionID      string
	cancelled     bool
	versionChecks []store.JamVersionCheck
}

type pendingPermission struct {
	askID             string
	jamID             string
	toolKey           string
	sessionGen        uint64
	allowSessionGrant bool
	evalInput         PermissionEvalInput
	workspaceChecks   []store.JamVersionCheck
	versionChecks     []store.JamVersionCheck
	client            ACPClient
	rawID             json.RawMessage
	options           []store.AskOption
	respCh            chan permissionDecision
}

type jamSession struct {
	jamID                string
	client               ACPClient
	sessionID            string
	cwd                  string
	workspaceVersion     uint64
	workspaceSig         string
	engineKey            string // "official" or "custom:<id>"
	appliedMode          string
	modeExplicitlySynced bool
	appliedModel         string
	appliedThought       string

	configSyncMu           sync.Mutex
	mu                     sync.Mutex
	desiredConfigGen       uint64
	turnGen                uint64
	activeTurn             *turnState
	activeCancelGates      map[chan struct{}]struct{}
	syncingConfig          bool
	pendingConfigOpts      []acp.ConfigOption
	replaying              bool
	closed                 bool
	lastDriveHashes        map[string]string
	pendingRehydrate       string
	idleTimer              *time.Timer
	autoCompactTriggeredAt int64
	pendingAutoCompact     bool
}

func (s *jamSession) isCustomEngine() bool {
	return s != nil && store.IsCustomModelID(s.engineKey)
}

func (s *jamSession) recordDesiredConfigVersion(v uint64) uint64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	if v > s.desiredConfigGen {
		s.desiredConfigGen = v
	}
	gen := s.desiredConfigGen
	s.mu.Unlock()
	return gen
}

func (s *jamSession) bumpConfigGen() uint64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	s.desiredConfigGen++
	gen := s.desiredConfigGen
	s.mu.Unlock()
	return gen
}

func (s *jamSession) currentConfigGen() uint64 {
	if s == nil {
		return 0
	}
	s.mu.Lock()
	gen := s.desiredConfigGen
	s.mu.Unlock()
	return gen
}

func engineKeyForModel(model string) string {
	if id, ok := store.ParseCustomModelID(model); ok {
		return store.CustomModelPrefix + id
	}
	return "official"
}

func (s *jamSession) setSyncingConfig(v bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.syncingConfig = v
	s.mu.Unlock()
}

func (s *jamSession) recordPendingConfigOptsIfSyncing(opts []acp.ConfigOption) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	if !s.syncingConfig {
		s.mu.Unlock()
		return false
	}
	if len(opts) > 0 {
		s.pendingConfigOpts = append(s.pendingConfigOpts, opts...)
	}
	s.mu.Unlock()
	return true
}

func (s *jamSession) finishSyncingConfig() []acp.ConfigOption {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	s.syncingConfig = false
	out := s.pendingConfigOpts
	s.pendingConfigOpts = nil
	s.mu.Unlock()
	return out
}

func (s *jamSession) setReplaying(v bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.replaying = v
	s.mu.Unlock()
}

func (s *jamSession) stopIdleTimer() {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	s.mu.Unlock()
}

func (s *jamSession) consumePendingRehydrate() string {
	if s == nil {
		return ""
	}
	s.mu.Lock()
	ctx := s.pendingRehydrate
	s.pendingRehydrate = ""
	s.mu.Unlock()
	return ctx
}

func (s *jamSession) consumePendingAutoCompact() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	v := s.pendingAutoCompact
	s.pendingAutoCompact = false
	s.mu.Unlock()
	return v
}

type ensureCall struct {
	done   chan struct{}
	cancel context.CancelFunc
	sess   *jamSession
	err    error
}

type jamQueue struct {
	syncMu     sync.Mutex
	mu         sync.Mutex
	items      []queuedPromptItem
	running    bool
	closed     bool
	stopGen    uint64
	enqueueGen uint64
}

func pendingQueueItemFromEntry(it queuedPromptItem) store.PendingQueueItem {
	var atts []store.QueueAttachment
	if len(it.req.Attachments) > 0 {
		atts = make([]store.QueueAttachment, len(it.req.Attachments))
		copy(atts, it.req.Attachments)
	}
	return store.PendingQueueItem{
		ID:                  it.id,
		Text:                fullQueueItemText(it.req),
		Delivery:            it.req.Delivery,
		SkipEmitUserMessage: !it.req.EmitUserMessage,
		Attachments:         atts,
		Model:               it.req.Model,
		AcpThoughtLevel:     it.req.AcpThoughtLevel,
		AcpMode:             it.req.AcpMode,
		CreatedAt:           it.createdAt,
	}
}

func (q *jamQueue) pendingSnapshotLocked() []store.PendingQueueItem {
	out := make([]store.PendingQueueItem, 0, len(q.items))
	for _, it := range q.items {
		if it.req.IsAutoWake {
			continue
		}
		out = append(out, pendingQueueItemFromEntry(it))
	}
	return out
}

func (q *jamQueue) hasUserItemsLocked() bool {
	for _, it := range q.items {
		if !it.req.IsAutoWake {
			return true
		}
	}
	return false
}

type wakeEventItem struct {
	kind      string // "crew_completed" | "task_event" | "worktree_merged"
	crewJamID string
	crewCode  string
	title     string
	outcome   string
	summary   string
	taskID    string
	diffFiles int
	urgent    bool
	wakeKey   string
	createdAt time.Time
}

type captainWakeBuffer struct {
	timer  *time.Timer
	items  []wakeEventItem
	urgent bool
}

// ACPManager manages lazy per-jam official ACP sessions (`antigravity.exe acp --stdio`),
// per-jam serial prompt queues with honest queue/interrupt delivery and controllable pending queues,
// Captain & isolated Crew MCP injection, Drive hot-reload, skills catalog injection,
// debounced/person-aware wakeups, idle crew hibernation, and clean shutdown with persistence drain.
type inFlightTurnCancel struct {
	cancel context.CancelFunc
}

type ACPManager struct {
	store   *store.Store
	factory ClientFactory
	bus     serverBus
	piHost  *piagent.Host

	// Tunable timings (overridable in unit tests for deterministic fast verification).
	wakeDebounceNormal            time.Duration
	wakeDebounceUrgent            time.Duration
	personActiveGrace             time.Duration
	crewIdleHibernateAfter        time.Duration
	lightweightIdleHibernateAfter time.Duration
	maxConsecutiveAutoWakes       int

	mu                   sync.Mutex
	sessions             map[string]*jamSession
	sessionGen           map[string]uint64
	ensuring             map[string]*ensureCall
	turnCancels          map[string]*inFlightTurnCancel
	queues               map[string]*jamQueue
	permissions          map[string]*pendingPermission
	permissionGrants     map[string]map[string]bool
	wakeSeen             map[string]struct{}
	wakeBuffers          map[string]*captainWakeBuffer
	autoWakeStreak       map[string]int
	lastUserSendAt       map[string]time.Time
	rehydrateNextSession map[string]bool
	worktreeLocks        map[string]string
	shutting             atomic.Bool

	onBeforeSetConfigSideEffect       func(stage, jamID, value string)
	onBeforeDrainExecuteTurn          func(jamID string)
	onBeforeApproveResolveAsk         func(jamID, askID string)
	onBeforeResolvePermissionGrant    func(jamID, askID string)
	onBeforeFastPathPermissionRespond func(jamID string)
	onBeforePostWaitPermissionRespond func(jamID, askID string)

	activeWG sync.WaitGroup
}

func newACPManager(st *store.Store, factory ClientFactory, bus serverBus) *ACPManager {
	if factory == nil {
		factory = &defaultClientFactory{store: st}
	}
	return &ACPManager{
		store:                         st,
		factory:                       factory,
		bus:                           bus,
		piHost:                        piagent.NewHost(),
		wakeDebounceNormal:            defaultWakeDebounce,
		wakeDebounceUrgent:            defaultUrgentWakeDelay,
		personActiveGrace:             defaultPersonActiveGrace,
		crewIdleHibernateAfter:        defaultCrewIdleHibernate,
		lightweightIdleHibernateAfter: lightweightCrewIdleHibernate,
		maxConsecutiveAutoWakes:       defaultMaxConsecutiveAutoWakes,
		sessions:                      make(map[string]*jamSession),
		sessionGen:                    make(map[string]uint64),
		ensuring:                      make(map[string]*ensureCall),
		turnCancels:                   make(map[string]*inFlightTurnCancel),
		queues:                        make(map[string]*jamQueue),
		permissions:                   make(map[string]*pendingPermission),
		permissionGrants:              make(map[string]map[string]bool),
		wakeSeen:                      make(map[string]struct{}),
		wakeBuffers:                   make(map[string]*captainWakeBuffer),
		autoWakeStreak:                make(map[string]int),
		lastUserSendAt:                make(map[string]time.Time),
		rehydrateNextSession:          make(map[string]bool),
		worktreeLocks:                 make(map[string]string),
	}
}

func (m *ACPManager) WarmPiHostIfNeeded() {
	if m == nil || m.piHost == nil || m.store == nil || m.isShuttingDown() {
		return
	}
	settings := m.store.GetSettings()
	hasEnabledCustom := false
	for _, cm := range settings.CustomModels {
		if cm.Enabled {
			hasEnabledCustom = true
			break
		}
	}
	if !hasEnabledCustom {
		return
	}
	go func() {
		if m.isShuttingDown() || !piagent.DetectPiHostRuntime().Available {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = m.piHost.EnsureRunning(ctx)
	}()
}

func (m *ACPManager) getWakeDebounce(urgent bool) time.Duration {
	if urgent {
		if m.wakeDebounceUrgent > 0 {
			return m.wakeDebounceUrgent
		}
		return defaultUrgentWakeDelay
	}
	if m.wakeDebounceNormal > 0 {
		return m.wakeDebounceNormal
	}
	return defaultWakeDebounce
}

func (m *ACPManager) getMaxConsecutiveAutoWakes() int {
	if m != nil && m.maxConsecutiveAutoWakes > 0 {
		return m.maxConsecutiveAutoWakes
	}
	return defaultMaxConsecutiveAutoWakes
}

func (m *ACPManager) getPersonActiveGrace() time.Duration {
	if m.personActiveGrace >= 0 {
		return m.personActiveGrace
	}
	return defaultPersonActiveGrace
}

func (m *ACPManager) getCrewIdleHibernateAfter() time.Duration {
	if m.crewIdleHibernateAfter > 0 {
		return m.crewIdleHibernateAfter
	}
	return defaultCrewIdleHibernate
}

func (m *ACPManager) getCrewIdleHibernateAfterForJam(jam store.Jam) time.Duration {
	if strings.EqualFold(strings.TrimSpace(jam.ExecutionTarget), store.ExecTargetLightweight) {
		if m.lightweightIdleHibernateAfter > 0 {
			return m.lightweightIdleHibernateAfter
		}
		return lightweightCrewIdleHibernate
	}
	return m.getCrewIdleHibernateAfter()
}

func (m *ACPManager) listSkillsCatalogCached(captainID string) ([]store.SkillCatalogItem, store.PstackStatus, error) {
	if m != nil && m.bus != nil {
		if sb, ok := m.bus.(skillsCatalogBus); ok {
			return sb.listSkillsCached(captainID)
		}
	}
	if m == nil || m.store == nil {
		return nil, store.PstackStatus{}, nil
	}
	return m.store.ScanAllSkillsCatalog(captainID)
}

func (m *ACPManager) populateRuntimeCapabilities(status *store.RuntimeEnvironmentStatus) {
	if status == nil {
		return
	}
	if _, pstack, err := m.listSkillsCatalogCached(""); err == nil {
		status.PstackDetected = pstack.Detected
		status.PstackVersion = pstack.Version
		status.PstackSkillCount = pstack.SkillCount
	} else {
		detected, version, _ := store.DetectPstackPlugin()
		status.PstackDetected = detected
		status.PstackVersion = version
		status.PstackSkillCount = 0
	}
	status.RemoteSshAvailable = acp.IsRemoteSSHAvailable()
	// Honest capability reporting: official `antigravity acp --stdio` does not support `--remote-agent`.
	status.CloudAcpSupported = false
	piInfo := piagent.DetectPiRuntime()
	status.PiAvailable = piInfo.Available
	status.PiVersion = piInfo.Version
	status.PiSource = piInfo.Source
	status.PiPath = piInfo.Path
}

func (m *ACPManager) persistRuntimeStatusIfChanged(prev, next store.RuntimeEnvironmentStatus) {
	if next != prev {
		m.store.SetRuntimeStatus(next)
	}
}

// RefreshCapabilitiesStatus populates lightweight runtime capability fields without spawning external CLI probes.
func (m *ACPManager) RefreshCapabilitiesStatus() store.RuntimeEnvironmentStatus {
	prev := m.store.GetRuntimeStatus()
	next := prev
	next.Transport = "acp-stdio"
	m.populateRuntimeCapabilities(&next)
	m.persistRuntimeStatusIfChanged(prev, next)
	return next
}

// CurrentRuntimeStatus returns the latest cached runtime environment status.
func (m *ACPManager) CurrentRuntimeStatus() store.RuntimeEnvironmentStatus {
	return m.store.GetRuntimeStatus()
}

// ProbeRuntime checks Antigravity CLI availability and optionally runs a lightweight
// ACP Initialize + NewSessionWithOptions handshake using `<dataDir>/probe-cwd` (never os.Getwd).
func (m *ACPManager) ProbeRuntime(ctx context.Context, fullACP bool) (store.RuntimeEnvironmentStatus, error) {
	settings := m.store.GetSettings()
	prev := m.store.GetRuntimeStatus()
	status := store.RuntimeEnvironmentStatus{
		Transport: "acp-stdio",
		AcpTier:   prev.AcpTier,
	}
	m.populateRuntimeCapabilities(&status)

	binPath, version, binErr := acp.FindAntigravityBinary(settings.AntigravityBinPath)
	if binErr == nil {
		status.AntigravityBinPath = binPath
		status.AcpVersion = version
		status.AcpReady = true
	} else {
		status.Error = binErr.Error()
	}

	if !fullACP {
		// Preserve concurrent session/logout discoveries if a real session updated auth or tier mid-probe.
		latest := m.store.GetRuntimeStatus()
		if latest.AcpTier != "" && status.AcpTier == "" {
			status.AcpTier = latest.AcpTier
		}
		if latest.AuthRequired && status.AcpReady {
			status.AcpReady = false
			status.AuthRequired = true
			status.Error = latest.Error
		}
		m.persistRuntimeStatusIfChanged(latest, status)
		return status, binErr
	}

	if binErr != nil && m.isDefaultFactory() {
		status.AcpReady = false
		m.persistRuntimeStatusIfChanged(prev, status)
		return status, binErr
	}

	client, err := m.factory.NewClient(acp.ClientOptions{
		BinPath:          binPath,
		Sandbox:          settings.AcpSandbox,
		DisableTelemetry: settings.AcpDisableTelemetry,
	})
	if err != nil {
		status.AcpReady = false
		status.Error = err.Error()
		m.persistRuntimeStatusIfChanged(prev, status)
		return status, err
	}
	defer func() {
		_ = client.Close()
	}()

	probeCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
	defer cancel()

	if err := client.Start(probeCtx); err != nil {
		status.AcpReady = false
		status.Error = err.Error()
		m.persistRuntimeStatusIfChanged(prev, status)
		return status, err
	}

	initRes, err := client.Initialize(probeCtx)
	if err != nil {
		status.AcpReady = false
		if acp.IsAuthRequiredError(err) {
			status.AuthRequired = true
			status.Error = authRequiredGuideZH
		} else {
			status.Error = err.Error()
		}
		m.persistRuntimeStatusIfChanged(prev, status)
		return status, err
	}

	status.AcpReady = true
	status.AuthRequired = false
	status.Error = ""
	if initRes != nil {
		if status.AcpVersion == "" && initRes.AgentInfo.Version != "" {
			status.AcpVersion = initRes.AgentInfo.Version
		}
		if tier := acp.ExtractAntigravityTier(initRes.Meta); tier != "" {
			status.AcpTier = tier
		}
	}

	// Safe dedicated probe directory under dataDir — NEVER os.Getwd() (avoids System32 trap).
	probeCwd := filepath.Join(m.store.DataDir(), "probe-cwd")
	_ = os.MkdirAll(probeCwd, 0o755)
	if !store.IsRestrictedSystemDir(probeCwd) {
		sessRes, sessErr := client.NewSessionWithOptions(probeCtx, acp.SessionOptions{
			Cwd:        probeCwd,
			MCPServers: []acp.MCPServerConfig{},
		})
		if sessErr != nil {
			if acp.IsAuthRequiredError(sessErr) {
				status.AcpReady = false
				status.AuthRequired = true
				status.Error = authRequiredGuideZH
				m.persistRuntimeStatusIfChanged(prev, status)
				return status, sessErr
			}
			// Non-auth session probe error: record diagnostic message without masking binary readiness.
			status.Error = sessErr.Error()
		} else if sessRes != nil {
			if tier := acp.ExtractAntigravityTier(sessRes.Meta); tier != "" {
				status.AcpTier = tier
			}
			if discovered := extractDiscoveredModelsFromSession(sessRes.Models, sessRes.ConfigOptions, m.store.Models()); len(discovered) > 0 {
				m.store.SetDiscoveredModels(discovered)
			}
			if m.isDefaultFactory() && m.store.GetSettings().OrchestratorConfig == nil {
				if cfgPath, pathErr := ResolveAntigravitySettingsPath(); pathErr == nil {
					if diskCfg, readErr := ReadAntigravityOrchestratorConfig(cfgPath, m.store.Models()); readErr == nil && diskCfg != nil {
						_, _ = m.store.UpdateSettings(func(st *store.AppSettings) {
							if st.OrchestratorConfig == nil {
								st.OrchestratorConfig = diskCfg
							}
						})
					}
				}
			}
			if strings.TrimSpace(sessRes.SessionID) != "" {
				closeCtx, closeCancel := context.WithTimeout(context.Background(), closeSessionRPCTimeout)
				_ = client.CloseSession(closeCtx, sessRes.SessionID)
				closeCancel()
			}
		}
	}

	m.persistRuntimeStatusIfChanged(prev, status)
	return status, nil
}

// Logout signs out of the Antigravity ACP runtime via auth/logout, closes active sessions,
// and updates RuntimeEnvironmentStatus.AuthRequired = true.
func (m *ACPManager) Logout(ctx context.Context) (store.RuntimeEnvironmentStatus, error) {
	var logoutErr error

	m.mu.Lock()
	var existing ACPClient
	for _, s := range m.sessions {
		if s != nil && !s.isClosed() && s.client != nil && !s.isCustomEngine() {
			existing = s.client
			break
		}
	}
	m.mu.Unlock()

	callCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	if existing != nil {
		logoutErr = existing.Logout(callCtx)
	} else {
		client, err := m.factory.NewClient(acp.ClientOptions{})
		if err != nil {
			return m.store.GetRuntimeStatus(), err
		}
		defer func() { _ = client.Close() }()
		if err := client.Start(callCtx); err != nil {
			return m.store.GetRuntimeStatus(), err
		}
		if _, err := client.Initialize(callCtx); err != nil && !acp.IsAuthRequiredError(err) {
			return m.store.GetRuntimeStatus(), err
		}
		logoutErr = client.Logout(callCtx)
	}

	// Invalidate all currently open sessions after logout so they re-auth cleanly next time.
	m.mu.Lock()
	jamIDs := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		jamIDs = append(jamIDs, id)
	}
	m.mu.Unlock()
	for _, jid := range jamIDs {
		m.InvalidateSession(jid)
	}

	rt := m.store.GetRuntimeStatus()
	rt.AcpReady = false
	rt.AuthRequired = true
	rt.AcpTier = ""
	rt.Error = authRequiredGuideZH
	m.store.SetRuntimeStatus(rt)

	if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{
			RuntimeStatus: &rt,
		})
	}
	return rt, logoutErr
}

func (m *ACPManager) isDefaultFactory() bool {
	_, ok := m.factory.(*defaultClientFactory)
	return ok
}

func (m *ACPManager) isShuttingDown() bool {
	return m != nil && m.shutting.Load()
}

func (m *ACPManager) getOrCreateQueue(jamID string) (*jamQueue, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.shutting.Load() {
		return nil, errors.New("服务正在关闭")
	}
	q, ok := m.queues[jamID]
	if !ok {
		q = &jamQueue{}
		m.queues[jamID] = q
	}
	return q, nil
}

func (m *ACPManager) syncPendingQueue(jamID string, items []store.PendingQueueItem) error {
	updatedJam, err := m.store.SetJamPendingQueue(jamID, items)
	if err != nil {
		return err
	}
	if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{
			Jams: []store.Jam{updatedJam},
		})
	}
	return nil
}

func fullQueueItemText(req PromptRequest) string {
	if strings.TrimSpace(req.Text) != "" {
		return req.Text
	}
	for _, b := range req.Blocks {
		if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
			return b.Text
		}
	}
	if len(req.Blocks) > 0 {
		return "[附件消息]"
	}
	return ""
}

func (m *ACPManager) isQueueWorkerRunning(jamID string) bool {
	m.mu.Lock()
	q := m.queues[jamID]
	m.mu.Unlock()
	if q == nil {
		return false
	}
	q.mu.Lock()
	running := q.running
	q.mu.Unlock()
	return running
}

// ListPendingQueue returns the currently queued (undelivered) user prompts for jamID.
func (m *ACPManager) ListPendingQueue(jamID string) []store.PendingQueueItem {
	m.mu.Lock()
	q := m.queues[jamID]
	m.mu.Unlock()
	if q == nil {
		return []store.PendingQueueItem{}
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.pendingSnapshotLocked()
}

// CancelPendingQueueItem removes one queued prompt by itemID from jamID's pending queue,
// persists the updated queue to store, and broadcasts a StatePatch.
func (m *ACPManager) CancelPendingQueueItem(jamID, itemID string) (bool, []store.PendingQueueItem) {
	removed, snap, _ := m.CancelPendingQueueItemE(jamID, itemID)
	return removed, snap
}

// CancelPendingQueueItemE removes one queued prompt by itemID from jamID's pending queue,
// rolling back memory if persisting state.json fails and returning any persistence error.
func (m *ACPManager) CancelPendingQueueItemE(jamID, itemID string) (bool, []store.PendingQueueItem, error) {
	targetID := strings.TrimSpace(itemID)
	m.mu.Lock()
	q := m.queues[jamID]
	m.mu.Unlock()
	if q == nil {
		return false, []store.PendingQueueItem{}, nil
	}

	q.syncMu.Lock()
	q.mu.Lock()
	prevItems := make([]queuedPromptItem, len(q.items))
	copy(prevItems, q.items)
	removed := false
	for i, it := range q.items {
		if it.id == targetID && targetID != "" {
			q.items = append(q.items[:i], q.items[i+1:]...)
			removed = true
			break
		}
	}
	snapshot := q.pendingSnapshotLocked()
	q.mu.Unlock()

	if removed {
		if err := m.syncPendingQueue(jamID, snapshot); err != nil {
			q.mu.Lock()
			q.items = prevItems
			rollbackSnap := q.pendingSnapshotLocked()
			q.mu.Unlock()
			q.syncMu.Unlock()
			return false, rollbackSnap, err
		}
	}
	q.syncMu.Unlock()
	return removed, snapshot, nil
}

// PromotePendingQueueItemToInterrupt removes itemID from jamID's pending queue and immediately
// re-delivers it with Delivery: "interrupt" (cancelling any in-flight turn on jamID).
func (m *ACPManager) PromotePendingQueueItemToInterrupt(jamID, itemID string) (bool, error) {
	targetID := strings.TrimSpace(itemID)
	if targetID == "" {
		return false, nil
	}
	m.mu.Lock()
	if m.shutting.Load() {
		m.mu.Unlock()
		return false, errors.New("服务正在关闭")
	}
	q := m.queues[jamID]
	m.mu.Unlock()
	if q == nil {
		return false, nil
	}

	needCancelCurrent := false
	startWorker := false
	var snapshot []store.PendingQueueItem

	q.syncMu.Lock()
	if m.isJamWorktreeLocked(jamID) {
		q.syncMu.Unlock()
		return false, ErrWorktreeBusy
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		q.syncMu.Unlock()
		return false, errors.New("会话队列已关闭")
	}
	prevItems := make([]queuedPromptItem, len(q.items))
	copy(prevItems, q.items)
	prevRunning := q.running

	var found queuedPromptItem
	foundOK := false
	for i, it := range q.items {
		if it.id == targetID {
			found = it
			foundOK = true
			q.items = append(q.items[:i], q.items[i+1:]...)
			break
		}
	}
	if !foundOK {
		q.mu.Unlock()
		q.syncMu.Unlock()
		return false, nil
	}

	found.req.Delivery = "interrupt"
	q.items = append([]queuedPromptItem{found}, q.items...)
	needCancelCurrent = q.running
	if !q.running {
		q.running = true
		startWorker = true
	}
	snapshot = q.pendingSnapshotLocked()
	q.mu.Unlock()

	if err := m.syncPendingQueue(jamID, snapshot); err != nil {
		q.mu.Lock()
		q.items = prevItems
		q.running = prevRunning
		q.mu.Unlock()
		q.syncMu.Unlock()
		return false, err
	}
	var (
		cancelTarget     turnCancelTarget
		cancelledConnect bool
	)
	if needCancelCurrent {
		m.mu.Lock()
		cancelTarget = m.claimTurnCancelTargetLocked(jamID, false)
		m.mu.Unlock()
		cancelledConnect = cancelClaimedContextsSync(cancelTarget)
	}
	q.syncMu.Unlock()

	if needCancelCurrent {
		_ = m.finishClaimedTurnCancel(cancelTarget, cancelledConnect)
	}
	if startWorker {
		m.activeWG.Add(1)
		go m.drainJamQueue(jamID, q)
	}
	return true, nil
}

// MarkPersonActive updates jam.PersonActive in store, broadcasts a StatePatch, and controls
// auto-wake yield/resume behavior.
func (m *ACPManager) MarkPersonActive(jamID string, active bool) (store.Jam, error) {
	jam, err := m.store.SetJamPersonActive(jamID, active)
	if err != nil {
		return store.Jam{}, err
	}
	if active {
		m.mu.Lock()
		m.lastUserSendAt[jamID] = time.Now()
		m.mu.Unlock()
	}
	m.emitJamAndCardPatch(jam)
	if !active {
		// Releasing human takeover: flush any buffered wake events waiting for this jam or its captain.
		m.rescheduleDeferredWake(jamID, 50*time.Millisecond)
		if jam.Role == store.RoleCrew && jam.CaptainID != "" {
			m.rescheduleDeferredWake(jam.CaptainID, 50*time.Millisecond)
		}
	}
	return jam, nil
}

// NotifyTaskEvent routes a task comment / status update / downstream unlock notification
// through the debounced wake channel to ownerJamID (or captainID if empty/unavailable).
func (m *ACPManager) NotifyTaskEvent(captainID, summary, ownerJamID string) {
	capID := strings.TrimSpace(captainID)
	msg := strings.TrimSpace(summary)
	if capID == "" || msg == "" || m.isShuttingDown() {
		return
	}
	capMeta, ok := m.store.GetCaptain(capID)
	if !ok || capMeta.Paused {
		return
	}
	settings := m.store.GetSettings()
	if settings.DispatchMode != "auto_async" || !settings.AutoWakeCaptain {
		return
	}

	targetID := capID
	if oid := strings.TrimSpace(ownerJamID); oid != "" {
		if oj, exists := m.store.GetJam(oid); exists && oj.Status != store.JamStatusArchived && !oj.PersonActive {
			targetID = oj.ID
		}
	}
	if targetJam, exists := m.store.GetJam(targetID); !exists || targetJam.PersonActive {
		return
	}

	low := strings.ToLower(msg)
	urgent := strings.Contains(low, "needs_you") || strings.Contains(msg, "阻塞") || strings.Contains(msg, "紧急") || strings.Contains(msg, "拍板")

	m.enqueueWakeItem(targetID, wakeEventItem{
		kind:      "task_event",
		summary:   msg,
		urgent:    urgent,
		wakeKey:   "task_" + randomHexID(6),
		createdAt: time.Now(),
	})
}

// NotifyWorktreeMerged notifies the Captain via the debounced wake channel after a Crew
// worktree is merged successfully.
func (m *ACPManager) NotifyWorktreeMerged(captainID, crewJamID, taskID, summary string) {
	capID := strings.TrimSpace(captainID)
	if capID == "" || m.isShuttingDown() {
		return
	}
	capMeta, ok := m.store.GetCaptain(capID)
	if !ok || capMeta.Paused {
		return
	}
	settings := m.store.GetSettings()
	if settings.DispatchMode != "auto_async" || !settings.AutoWakeCaptain {
		return
	}

	crewCode := strings.TrimSpace(crewJamID)
	crewTitle := ""
	if cj, exists := m.store.GetJam(crewJamID); exists {
		crewCode = cj.Code
		crewTitle = cj.Title
	}
	sum := strings.TrimSpace(summary)
	if sum == "" {
		sum = "Worktree 已合并至目标分支"
	}

	m.enqueueWakeItem(capID, wakeEventItem{
		kind:      "worktree_merged",
		crewJamID: crewJamID,
		crewCode:  crewCode,
		title:     crewTitle,
		taskID:    strings.TrimSpace(taskID),
		summary:   sum,
		urgent:    false,
		wakeKey:   "wt_merge_" + randomHexID(6),
		createdAt: time.Now(),
	})
}

// TriggerCompact enqueues an official `/compact` prompt to compress the session context.
func (m *ACPManager) TriggerCompact(jamID string) error {
	jid := strings.TrimSpace(jamID)
	if jid == "" {
		return errors.New("jamId 不能为空")
	}
	if _, ok := m.store.GetJam(jid); !ok {
		return fmt.Errorf("会话不存在: %s", jid)
	}
	if m.isShuttingDown() {
		return errors.New("服务正在关闭")
	}

	ev, err := m.store.AppendEvent(jid, "control", map[string]any{
		"command": "compact",
		"actor":   map[string]any{"type": "system"},
		"detail": map[string]any{
			"message": "已发起官方 /compact 上下文压缩指令",
		},
	})
	if err == nil && m.bus != nil {
		m.bus.BroadcastEvent(ev)
	}

	return m.EnqueuePrompt(jid, PromptRequest{
		Text:       "/compact",
		Delivery:   "queue",
		IsAutoWake: true,
	})
}

func buildUserMessageEventPayload(queueItemID string, req PromptRequest) map[string]any {
	actor := req.MessageActor
	if len(actor) == 0 {
		actor = map[string]any{"type": "user"}
	}
	delivery := strings.ToLower(strings.TrimSpace(req.Delivery))
	if delivery != "interrupt" {
		delivery = "queue"
	}
	msgPayload := map[string]any{
		"actor":    actor,
		"text":     req.Text,
		"delivery": delivery,
	}
	if len(req.Attachments) > 0 {
		msgPayload["attachments"] = req.Attachments
	}
	if qid := strings.TrimSpace(queueItemID); qid != "" {
		msgPayload["queueItemId"] = qid
	}
	return msgPayload
}

func (m *ACPManager) markJamWorking(jamID string, isAutoWake bool, resetStartedAt bool) {
	now := nowISO()
	updatedJam, ok := m.store.UpdateJam(jamID, func(j *store.Jam) {
		j.Status = store.JamStatusWorking
		if resetStartedAt || strings.TrimSpace(j.ActiveRunStartedAt) == "" {
			j.ActiveRunStartedAt = now
		}
		j.FinalState = ""
		if !isAutoWake {
			j.Unread = false
		}
		j.UpdatedAt = now
	})
	if ok {
		m.emitJamAndCardPatch(updatedJam)
		m.syncTaskbar()
	}
}

// EnqueuePrompt schedules a prompt turn on jamID's per-jam serial queue using honest
// "queue" or "interrupt" delivery (legacy "steer" is treated as "queue"). Returns immediately.
func (m *ACPManager) EnqueuePrompt(jamID string, req PromptRequest) error {
	_, _, err := m.EnqueuePromptWithResult(jamID, req)
	return err
}

// EnqueuePromptWithResult schedules a prompt turn and reports whether it entered the pending queue
// (so message events for queued prompts are emitted atomically when dispatched, never before).
func (m *ACPManager) EnqueuePromptWithResult(jamID string, req PromptRequest) (bool, int64, error) {
	q, err := m.getOrCreateQueue(jamID)
	if err != nil {
		return false, 0, err
	}

	delivery := strings.ToLower(strings.TrimSpace(req.Delivery))
	if delivery != "interrupt" {
		// Honest delivery semantics: legacy "steer" and any unknown mode behave as FIFO "queue".
		delivery = "queue"
	}
	req.Delivery = delivery

	if !req.IsAutoWake {
		m.mu.Lock()
		m.lastUserSendAt[jamID] = time.Now()
		if m.autoWakeStreak != nil {
			m.autoWakeStreak[jamID] = 0
		}
		m.mu.Unlock()
	}

	entry := queuedPromptItem{
		id:        "q_" + randomHexID(6),
		createdAt: nowISO(),
		req:       req,
	}

	needCancelCurrent := false
	startWorker := false
	var eventSeq int64
	queued := false

	q.syncMu.Lock()
	if m.isJamWorktreeLocked(jamID) {
		q.syncMu.Unlock()
		return false, 0, ErrWorktreeBusy
	}
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		q.syncMu.Unlock()
		return false, 0, errors.New("会话队列已关闭")
	}

	q.enqueueGen++
	hadExisting := len(q.items) > 0
	if !q.running && !hadExisting && entry.req.EmitUserMessage {
		entry.emitted = true
	}

	if delivery == "interrupt" {
		// Prepend so the interrupting prompt runs immediately once the cancelled turn settles.
		q.items = append([]queuedPromptItem{entry}, q.items...)
		needCancelCurrent = q.running
	} else {
		q.items = append(q.items, entry)
	}

	var (
		cancelTarget     turnCancelTarget
		cancelledConnect bool
	)
	if !q.running && !hadExisting {
		q.running = true
		startWorker = true
		headSnap := pendingQueueItemFromEntry(entry)
		q.mu.Unlock()
		if !entry.req.IsAutoWake {
			eventType := ""
			var msgPayload any
			if entry.emitted {
				eventType = "message"
				msgPayload = buildUserMessageEventPayload(entry.id, entry.req)
			}
			updatedJam, ev, emitted, evErr := m.store.DequeueAndAppendEvent(jamID, &headSnap, nil, eventType, msgPayload)
			if emitted && m.bus != nil {
				m.bus.BroadcastEvent(ev)
			}
			if evErr != nil {
				q.mu.Lock()
				for i, it := range q.items {
					if it.id == entry.id {
						q.items = append(q.items[:i], q.items[i+1:]...)
						break
					}
				}
				if len(q.items) == 0 {
					q.running = false
					startWorker = false
				} else {
					startWorker = true
				}
				q.mu.Unlock()
				if startWorker {
					m.markJamWorking(jamID, entry.req.IsAutoWake, true)
					m.activeWG.Add(1)
					go m.drainJamQueue(jamID, q)
				}
				q.syncMu.Unlock()
				return false, 0, evErr
			}
			if entry.emitted {
				eventSeq = ev.Seq
			}
			if strings.TrimSpace(entry.req.Model) != "" || strings.TrimSpace(entry.req.AcpThoughtLevel) != "" || strings.TrimSpace(entry.req.AcpMode) != "" {
				_ = m.applyQueuedPromptConfig(context.Background(), jamID, &updatedJam, entry.req)
			}
			m.emitJamAndCardPatch(updatedJam)
		}
		m.markJamWorking(jamID, entry.req.IsAutoWake, true)
		m.activeWG.Add(1)
		go m.drainJamQueue(jamID, q)
		q.syncMu.Unlock()
	} else if !q.running && hadExisting {
		q.running = true
		queued = delivery != "interrupt"
		pendingSnapshot := q.pendingSnapshotLocked()
		q.mu.Unlock()
		if err := m.syncPendingQueue(jamID, pendingSnapshot); err != nil {
			q.mu.Lock()
			for i, it := range q.items {
				if it.id == entry.id {
					q.items = append(q.items[:i], q.items[i+1:]...)
					break
				}
			}
			q.running = false
			q.mu.Unlock()
			q.syncMu.Unlock()
			return false, 0, err
		}
		m.markJamWorking(jamID, entry.req.IsAutoWake, true)
		m.activeWG.Add(1)
		go m.drainJamQueue(jamID, q)
		q.syncMu.Unlock()
	} else {
		queued = true
		if !req.IsAutoWake {
			pendingSnapshot := q.pendingSnapshotLocked()
			q.mu.Unlock()
			if err := m.syncPendingQueue(jamID, pendingSnapshot); err != nil {
				q.mu.Lock()
				for i, it := range q.items {
					if it.id == entry.id {
						q.items = append(q.items[:i], q.items[i+1:]...)
						break
					}
				}
				q.mu.Unlock()
				q.syncMu.Unlock()
				return false, 0, err
			}
		} else {
			q.mu.Unlock()
		}
		if needCancelCurrent {
			m.mu.Lock()
			cancelTarget = m.claimTurnCancelTargetLocked(jamID, false)
			m.mu.Unlock()
			cancelledConnect = cancelClaimedContextsSync(cancelTarget)
		}
		q.syncMu.Unlock()
	}

	if needCancelCurrent {
		// Interrupt ONLY this jamID — never affects any crew or sibling jams!
		_ = m.finishClaimedTurnCancel(cancelTarget, cancelledConnect)
	}
	return queued, eventSeq, nil
}

func (m *ACPManager) setJamIdleIfWorking(jamID string) {
	if curJam, ok := m.store.GetJam(jamID); ok && curJam.Status == store.JamStatusWorking {
		idleJam, updatedOK := m.store.UpdateJam(jamID, func(j *store.Jam) {
			j.Status = store.JamStatusIdle
			j.ActiveRunStartedAt = ""
			j.UpdatedAt = nowISO()
		})
		if updatedOK {
			m.emitJamAndCardPatch(idleJam)
			m.syncTaskbar()
		}
	}
}

func (m *ACPManager) drainJamQueue(jamID string, q *jamQueue) {
	defer m.activeWG.Done()
	for {
		q.syncMu.Lock()
		q.mu.Lock()
		if q.closed || len(q.items) == 0 || m.isShuttingDown() {
			shutting := q.closed || m.isShuttingDown()
			q.running = false
			q.mu.Unlock()
			m.setJamIdleIfWorking(jamID)
			if !shutting {
				_ = m.syncPendingQueue(jamID, nil)
			}
			q.syncMu.Unlock()
			m.onJamQueueDrained(jamID)
			return
		}

		// Atomically pop head, persist user message + dequeue under syncMu, and register turn cancellation control
		// BEFORE releasing syncMu so StopJam shares exact dispatch ownership with zero race gap.
		prevItems := make([]queuedPromptItem, len(q.items))
		copy(prevItems, q.items)
		item := q.items[0]
		q.items = q.items[1:]
		snap := q.pendingSnapshotLocked()
		dispatchStopGen := q.stopGen
		q.mu.Unlock()

		var claimedPtr *store.PendingQueueItem
		if !item.req.IsAutoWake {
			cp := pendingQueueItemFromEntry(item)
			claimedPtr = &cp
		}

		if item.req.EmitUserMessage && !item.emitted {
			msgPayload := buildUserMessageEventPayload(item.id, item.req)
			updatedJam, ev, emitted, err := m.store.DequeueAndAppendEvent(jamID, claimedPtr, snap, "message", msgPayload)
			if emitted && m.bus != nil {
				m.bus.BroadcastEvent(ev)
			}
			if err != nil {
				if emitted {
					item.emitted = true
					prevItems[0] = item
				}
				q.mu.Lock()
				q.items = prevItems
				q.running = false
				q.mu.Unlock()
				q.syncMu.Unlock()
				m.setJamIdleIfWorking(jamID)
				m.onJamQueueDrained(jamID)
				return
			}
			item.emitted = true
			m.emitJamAndCardPatch(updatedJam)
		} else if claimedPtr != nil {
			updatedJam, _, _, err := m.store.DequeueAndAppendEvent(jamID, claimedPtr, snap, "", nil)
			if err != nil {
				q.mu.Lock()
				q.items = prevItems
				q.running = false
				q.mu.Unlock()
				q.syncMu.Unlock()
				m.setJamIdleIfWorking(jamID)
				m.onJamQueueDrained(jamID)
				return
			}
			m.emitJamAndCardPatch(updatedJam)
		} else {
			if err := m.syncPendingQueue(jamID, snap); err != nil {
				q.mu.Lock()
				q.items = prevItems
				q.running = false
				q.mu.Unlock()
				q.syncMu.Unlock()
				m.setJamIdleIfWorking(jamID)
				m.onJamQueueDrained(jamID)
				return
			}
		}

		q.mu.Lock()
		stoppedNow := q.closed || q.stopGen != dispatchStopGen || m.isShuttingDown()
		q.mu.Unlock()

		turnCtx, turnCancel := context.WithCancel(context.Background())
		if stoppedNow {
			turnCancel()
		}
		tc := &inFlightTurnCancel{cancel: turnCancel}
		m.mu.Lock()
		if m.turnCancels == nil {
			m.turnCancels = make(map[string]*inFlightTurnCancel)
		}
		m.turnCancels[jamID] = tc
		m.mu.Unlock()
		q.syncMu.Unlock()

		if m.onBeforeDrainExecuteTurn != nil {
			m.onBeforeDrainExecuteTurn(jamID)
		}

		workerStopped, _ := m.executeTurnWithContext(jamID, item.req, q, turnCtx, turnCancel, tc, claimedPtr)
		if workerStopped {
			m.onJamQueueDrained(jamID)
			return
		}
	}
}

func (m *ACPManager) onJamQueueDrained(jamID string) {
	if m.isShuttingDown() {
		return
	}
	// If this jam had deferred wake events (e.g., Captain was busy running a turn), flush them soon.
	m.rescheduleDeferredWake(jamID, 80*time.Millisecond)

	// Schedule idle crew hibernation if this is a Crew session with no pending items or live asks.
	if jam, ok := m.store.GetJam(jamID); ok && jam.Role == store.RoleCrew {
		m.mu.Lock()
		sess := m.sessions[jamID]
		m.mu.Unlock()
		if sess != nil && !sess.isClosed() {
			m.scheduleCrewIdleHibernate(jamID, jam, sess)
		}
	}
}

// RunPrompt runs a single plain-text prompt turn synchronously (preserved for direct callers and tests).
func (m *ACPManager) RunPrompt(jamID, text string) error {
	return m.executeTurn(jamID, PromptRequest{
		Text:     text,
		Delivery: "queue",
	})
}

func extractPromptPlainText(req PromptRequest) string {
	if t := strings.TrimSpace(req.Text); t != "" {
		return t
	}
	for _, b := range req.Blocks {
		if b.Type == "text" && strings.TrimSpace(b.Text) != "" {
			return strings.TrimSpace(b.Text)
		}
	}
	return ""
}

func (m *ACPManager) finalizeQueueTurn(
	jamID string,
	q *jamQueue,
	tc *inFlightTurnCancel,
	turnCancel context.CancelFunc,
	updateFn func(*store.Jam),
) (store.Jam, bool, bool) {
	if turnCancel != nil {
		turnCancel()
	}
	if tc != nil {
		m.mu.Lock()
		if m.turnCancels[jamID] == tc {
			delete(m.turnCancels, jamID)
		}
		m.mu.Unlock()
	}
	if q != nil {
		q.syncMu.Lock()
		q.mu.Lock()
		shouldStop := q.closed || len(q.items) == 0 || m.isShuttingDown()
		if shouldStop {
			q.running = false
		}
		q.mu.Unlock()

		var (
			finalJam store.Jam
			ok       bool
		)
		if updateFn != nil || shouldStop {
			finalJam, ok = m.store.UpdateJam(jamID, func(j *store.Jam) {
				if updateFn != nil {
					updateFn(j)
				}
				shutting := m.isShuttingDown()
				if !shutting {
					j.InFlightQueueItem = nil
				}
				if !shouldStop {
					j.Status = store.JamStatusWorking
				} else if !shutting && !q.closed {
					j.PendingQueue = nil
				}
			})
		}
		q.syncMu.Unlock()
		return finalJam, ok, shouldStop
	}
	if updateFn == nil {
		return store.Jam{}, false, false
	}
	finalJam, ok := m.store.UpdateJam(jamID, updateFn)
	return finalJam, ok, false
}

func (m *ACPManager) settleAbortedQueueTurn(jamID string, q *jamQueue, tc *inFlightTurnCancel, turnCancel context.CancelFunc, req PromptRequest) bool {
	finalJam, ok, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, func(j *store.Jam) {
		if j.Status == store.JamStatusWorking || j.Status == store.JamStatusWaiting {
			j.Status = store.JamStatusIdle
		}
		j.FinalState = "aborted"
		j.ActiveRunStartedAt = ""
		j.UpdatedAt = nowISO()
	})
	if ok {
		m.emitJamAndCardPatch(finalJam)
	}
	m.syncTaskbar()
	m.notifyCrewTurnEnded(jamID, "aborted", "", req)
	return workerStopped
}

func (m *ACPManager) failQueueTurn(jamID string, q *jamQueue, tc *inFlightTurnCancel, turnCancel context.CancelFunc, turn *turnState, code string, err error) bool {
	errCode := code
	msg := err.Error()
	if acp.IsAuthRequiredError(err) {
		m.recordAuthErrorIfNeeded(err)
		errCode = "AUTH_REQUIRED"
		msg = authRequiredGuideZH
	}
	if turn == nil || turn.failedOnce.CompareAndSwap(false, true) {
		if _, gOk := m.store.GetJam(jamID); gOk {
			ev, evErr := m.store.AppendEvent(jamID, "error", map[string]any{
				"code":        errCode,
				"message":     msg,
				"recoverable": true,
			})
			if evErr == nil && m.bus != nil {
				m.bus.BroadcastEvent(ev)
			}
		}
	}
	finalJam, ok, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, func(j *store.Jam) {
		j.Status = store.JamStatusError
		j.FinalState = "error"
		j.ActiveRunStartedAt = ""
		j.LastSummary = compactSummary(msg, 160)
	})
	if ok {
		m.emitJamAndCardPatch(finalJam)
	}
	m.syncTaskbar()
	return workerStopped
}

func (m *ACPManager) executeTurn(jamID string, req PromptRequest) error {
	_, err := m.executeTurnWithContext(jamID, req, nil, nil, nil, nil, nil)
	return err
}

func (m *ACPManager) executeTurnWithContext(jamID string, req PromptRequest, q *jamQueue, turnCtx context.Context, turnCancel context.CancelFunc, tc *inFlightTurnCancel, inFlightItem *store.PendingQueueItem) (bool, error) {
	if turnCtx == nil {
		turnCtx, turnCancel = context.WithCancel(context.Background())
		tc = &inFlightTurnCancel{cancel: turnCancel}
		m.mu.Lock()
		if m.turnCancels == nil {
			m.turnCancels = make(map[string]*inFlightTurnCancel)
		}
		m.turnCancels[jamID] = tc
		m.mu.Unlock()
	}
	defer func() {
		if turnCancel != nil {
			turnCancel()
		}
		m.mu.Lock()
		if m.turnCancels[jamID] == tc {
			delete(m.turnCancels, jamID)
		}
		m.mu.Unlock()
	}()

	if turnCtx.Err() != nil {
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}

	jam, ok := m.store.GetJam(jamID)
	if !ok {
		_, _, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, nil)
		return workerStopped, fmt.Errorf("会话不存在: %s", jamID)
	}

	// Auto-generate a concise title (<=28 runes) from the first user message for standalone sessions
	// when the title is empty or still equals the default "新会话" / jam.Code.
	if jam.Role == store.JamRoleSession && !req.IsAutoWake {
		curTitle := strings.TrimSpace(jam.Title)
		if curTitle == "" || curTitle == "新会话" || strings.EqualFold(curTitle, strings.TrimSpace(jam.Code)) {
			if autoTitle := compactSummary(extractPromptPlainText(req), 28); autoTitle != "" {
				if renamed, updatedOK := m.store.UpdateJam(jamID, func(j *store.Jam) {
					t := strings.TrimSpace(j.Title)
					if t == "" || t == "新会话" || strings.EqualFold(t, strings.TrimSpace(j.Code)) {
						j.Title = autoTitle
						j.TitleSource = store.TitleSourcePromptPreview
						j.UpdatedAt = nowISO()
					}
				}); updatedOK {
					jam = renamed
					m.emitJamAndCardPatch(jam)
				}
			}
		}
	}

	if cfgErr := m.applyQueuedPromptConfig(turnCtx, jamID, &jam, req); cfgErr != nil {
		if errors.Is(cfgErr, context.Canceled) || turnCtx.Err() != nil {
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "CONFIG_SAVE_FAILED", cfgErr)
		m.notifyCrewTurnEnded(jamID, "launch_error", compactSummary(cfgErr.Error(), 180), req)
		return workerStopped, cfgErr
	}
	if turnCtx.Err() != nil {
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}
	if wtErr := m.validateIsolatedWorktreeReady(jam); wtErr != nil {
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "WORKTREE_UNAVAILABLE", wtErr)
		m.notifyCrewTurnEnded(jamID, "launch_error", compactSummary(wtErr.Error(), 180), req)
		return workerStopped, wtErr
	}

	m.markJamWorking(jamID, req.IsAutoWake, true)

	sess, err := m.ensureSession(turnCtx, jam)
	if err != nil {
		if errors.Is(err, context.Canceled) || turnCtx.Err() != nil {
			// Cancelled while connecting/starting session — settle cleanly as aborted without error noise.
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "ACP_START_FAILED", err)
		m.notifyCrewTurnEnded(jamID, "launch_error", compactSummary(err.Error(), 180), req)
		return workerStopped, err
	}

	sess.stopIdleTimer()

	if latest, ok := m.store.GetJam(jamID); ok {
		jam = latest
	}

	if err := m.syncSessionConfigs(turnCtx, sess, &jam, 0); err != nil {
		if errors.Is(err, context.Canceled) || turnCtx.Err() != nil {
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "ACP_CONFIG_FAILED", err)
		m.notifyCrewTurnEnded(jamID, "launch_error", compactSummary(err.Error(), 180), req)
		return workerStopped, err
	}

	blocks := make([]acp.ContentBlock, len(req.Blocks))
	copy(blocks, req.Blocks)
	if len(blocks) == 0 {
		if strings.TrimSpace(req.Text) == "" {
			emptyErr := errors.New("prompt 内容不能为空")
			workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "ACP_PROMPT_ERROR", emptyErr)
			m.notifyCrewTurnEnded(jamID, "error", emptyErr.Error(), req)
			return workerStopped, emptyErr
		}
		blocks = []acp.ContentBlock{{Type: "text", Text: req.Text}}
	}

	// Prepend hot-reloaded Drive rules delta if hashes changed since session start or last turn.
	if deltaText := m.checkAndBuildDriveHotReloadBlock(sess, jam); deltaText != "" {
		blocks = prependTextBlock(blocks, deltaText)
	}
	// Prepend one-shot rehydration context if session/resume failed and fell back to session/new.
	if rehydrateText := sess.consumePendingRehydrate(); rehydrateText != "" {
		blocks = prependTextBlock(blocks, rehydrateText)
	}

	turn := &turnState{
		runID:      "run_" + randomHexID(8),
		jamID:      jamID,
		isAutoWake: req.IsAutoWake,
		startedAt:  time.Now(),
		cancel:     turnCancel,
		steps:      make(map[string]*toolStepState),
	}

	if curJam, curOK := m.store.GetJam(jamID); !curOK ||
		curJam.WorkspaceVersion != sess.workspaceVersion ||
		m.effectiveWorkspaceSignature(curJam) != sess.workspaceSig ||
		!strings.EqualFold(m.resolveJamCwd(curJam), sess.cwd) ||
		engineKeyForModel(curJam.Model) != sess.engineKey {
		m.mu.Lock()
		if m.sessions[jamID] == sess {
			delete(m.sessions, jamID)
		}
		m.mu.Unlock()
		sess.closeWithSessionClose()
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}

	if m.isShuttingDown() || turnCtx.Err() != nil {
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}

	sess.mu.Lock()
	for len(sess.activeCancelGates) > 0 {
		var gate chan struct{}
		for g := range sess.activeCancelGates {
			gate = g
			break
		}
		sess.mu.Unlock()
		select {
		case <-gate:
		case <-turnCtx.Done():
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		sess.mu.Lock()
	}
	if m.isShuttingDown() || turnCtx.Err() != nil {
		sess.mu.Unlock()
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}
	if sess.closed {
		sess.mu.Unlock()
		closedErr := errors.New("ACP 会话已关闭")
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "ACP_SESSION_CLOSED", closedErr)
		m.notifyCrewTurnEnded(jamID, "error", closedErr.Error(), req)
		return workerStopped, closedErr
	}
	sess.mu.Unlock()

	markedDispatching := false
	if inFlightItem != nil && m.store != nil {
		if markErr := m.store.SetJamInFlightDispatchState(jamID, inFlightItem.ID, "dispatching"); markErr != nil {
			if m.isShuttingDown() {
				return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
			}
			workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "STORE_ERROR", markErr)
			m.notifyCrewTurnEnded(jamID, "error", compactSummary(markErr.Error(), 180), req)
			return workerStopped, markErr
		}
		inFlightItem.DispatchState = "dispatching"
		markedDispatching = true
	}

	restoreInFlightOnShutdown := func() {
		if markedDispatching && inFlightItem != nil && m.store != nil && m.isShuttingDown() {
			reset := *inFlightItem
			reset.DispatchState = ""
			_ = m.store.RestoreJamInFlightQueueItem(jamID, reset)
		}
	}

	sess.mu.Lock()
	for len(sess.activeCancelGates) > 0 {
		var gate chan struct{}
		for g := range sess.activeCancelGates {
			gate = g
			break
		}
		sess.mu.Unlock()
		select {
		case <-gate:
		case <-turnCtx.Done():
			restoreInFlightOnShutdown()
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		sess.mu.Lock()
	}
	if m.isShuttingDown() || turnCtx.Err() != nil {
		sess.mu.Unlock()
		restoreInFlightOnShutdown()
		return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
	}
	if sess.closed {
		sess.mu.Unlock()
		if m.isShuttingDown() {
			restoreInFlightOnShutdown()
			return m.settleAbortedQueueTurn(jamID, q, tc, turnCancel, req), nil
		}
		closedErr := errors.New("ACP 会话已关闭")
		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, nil, "ACP_SESSION_CLOSED", closedErr)
		m.notifyCrewTurnEnded(jamID, "error", closedErr.Error(), req)
		return workerStopped, closedErr
	}
	sess.turnGen++
	turn.gen = sess.turnGen
	sess.activeTurn = turn
	sess.mu.Unlock()

	onDispatched := func() {
		if inFlightItem != nil && m.store != nil {
			if err := m.store.SetJamInFlightDispatchState(jamID, inFlightItem.ID, "dispatched"); err == nil {
				inFlightItem.DispatchState = "dispatched"
			}
		}
	}
	var (
		promptRes *acp.PromptResult
		promptErr error
	)
	if dhc, ok := sess.client.(acpPromptDispatchHookClient); ok {
		promptRes, promptErr = dhc.PromptBlocksWithDispatchHook(turnCtx, sess.sessionID, blocks, onDispatched)
	} else {
		onDispatched()
		promptRes, promptErr = sess.client.PromptBlocks(turnCtx, sess.sessionID, blocks)
	}
	turn.finished.Store(true)
	if promptErr != nil && errors.Is(promptErr, acp.ErrPromptNotDispatched) {
		restoreInFlightOnShutdown()
	} else if inFlightItem != nil && m.store != nil {
		_ = m.store.ClearJamInFlightQueueItem(jamID, inFlightItem.ID)
	}

	// Drain any queued updates from the transport before detaching activeTurn so no trailing
	// chunks are lost and no stale chunks bleed into the next turn.
	flushClientUpdates(context.Background(), sess.client)

	// Cancel any dangling live permission asks belonging to this turn after PromptBlocks returns.
	m.cancelPendingPermissionsForJam(jamID)

	sess.mu.Lock()
	if sess.activeTurn == turn {
		sess.turnGen++ // invalidate any late stray notification for this turn generation
		sess.activeTurn = nil
	}
	sess.mu.Unlock()
	turnCancel()

	durationMs := time.Since(turn.startedAt).Milliseconds()
	latestJam, exists := m.store.GetJam(jamID)
	if !exists {
		_, _, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, nil)
		m.syncTaskbar()
		return workerStopped, nil
	}

	if promptErr != nil {
		isCanceled := errors.Is(promptErr, context.Canceled) || turn.isCancelled()
		if isCanceled {
			// Preserve any partially streamed thinking / tool steps / text before marking aborted!
			partialSummary, _ := m.persistTurnAssistantEvent(latestJam, turn, "aborted", nil, durationMs, true)

			finalJam, okUpd, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, func(j *store.Jam) {
				j.Status = store.JamStatusIdle
				j.FinalState = "aborted"
				j.ActiveRunStartedAt = ""
				if partialSummary != "" {
					j.LastSummary = partialSummary
				}
				j.UpdatedAt = nowISO()
			})
			if okUpd {
				m.emitJamAndCardPatch(finalJam)
			}
			m.syncTaskbar()
			m.notifyCrewTurnEnded(jamID, "aborted", partialSummary, req)
			return workerStopped, nil
		}

		workerStopped := m.failQueueTurn(jamID, q, tc, turnCancel, turn, "ACP_PROMPT_ERROR", promptErr)
		m.notifyCrewTurnEnded(jamID, "error", compactSummary(promptErr.Error(), 180), req)
		return workerStopped, promptErr
	}

	var usagePayload *store.TokenUsage
	if promptRes != nil && promptRes.Usage != nil {
		usagePayload = &store.TokenUsage{
			InputTokens:      promptRes.Usage.InputTokens,
			OutputTokens:     promptRes.Usage.OutputTokens,
			TotalTokens:      promptRes.Usage.TotalTokens,
			CacheReadTokens:  promptRes.Usage.CachedReadTokens,
			CacheWriteTokens: promptRes.Usage.CachedWriteTokens,
			ThoughtTokens:    promptRes.Usage.ThoughtTokens,
		}
		if usagePayload.TotalTokens == 0 {
			usagePayload.TotalTokens = usagePayload.InputTokens + usagePayload.OutputTokens
		}
	}

	stopReason := "end_turn"
	if promptRes != nil && strings.TrimSpace(promptRes.StopReason) != "" {
		stopReason = mapStopReason(promptRes.StopReason)
	}

	summary, isSilent := m.persistTurnAssistantEvent(latestJam, turn, stopReason, usagePayload, durationMs, false)

	finalState := "final"
	if stopReason == "aborted" {
		finalState = "aborted"
	}

	finalJam, okUpd, workerStopped := m.finalizeQueueTurn(jamID, q, tc, turnCancel, func(j *store.Jam) {
		if j.Role == store.RoleCrew && finalState == "final" {
			j.Status = store.JamStatusDone
			if !isSilent {
				j.Unread = true
			}
		} else {
			j.Status = store.JamStatusIdle
		}
		j.FinalState = finalState
		j.ActiveRunStartedAt = ""
		if summary != "" && (!isSilent || j.LastSummary == "") {
			j.LastSummary = summary
		}
		if usagePayload != nil {
			if j.Usage == nil {
				u := *usagePayload
				j.Usage = &u
			} else {
				j.Usage.InputTokens += usagePayload.InputTokens
				j.Usage.OutputTokens += usagePayload.OutputTokens
				j.Usage.TotalTokens += usagePayload.TotalTokens
				j.Usage.CacheReadTokens += usagePayload.CacheReadTokens
				j.Usage.CacheWriteTokens += usagePayload.CacheWriteTokens
				j.Usage.ThoughtTokens += usagePayload.ThoughtTokens
			}
		}
		j.UpdatedAt = nowISO()
	})
	if okUpd {
		m.emitJamAndCardPatch(finalJam)
	}
	m.syncTaskbar()

	if finalJam.Role == store.RoleCrew {
		outcome := "completed"
		if finalState == "aborted" {
			outcome = "aborted"
		}
		notifySummary := summary
		if strings.TrimSpace(notifySummary) == "" && strings.TrimSpace(finalJam.ReviewTargetWorktreeID) == "" {
			notifySummary = finalJam.LastSummary
		}
		m.notifyCrewTurnEnded(jamID, outcome, notifySummary, req)
	}

	// Auto-compact check: if usage crossed AutoCompactAt during this turn (and this wasn't already /compact),
	// schedule official /compact once the queue has no pending user prompts.
	isCompactCmd := strings.EqualFold(strings.TrimSpace(req.Text), "/compact")
	if finalState == "final" && !isCompactCmd && sess.consumePendingAutoCompact() && !m.hasPendingUserPrompts(jamID) {
		ev, evErr := m.store.AppendEvent(jamID, "notification", map[string]any{
			"kind":    "auto_compact",
			"message": "上下文使用量已达到自动压缩阈值，正在自动执行 /compact 压缩上下文。",
		})
		if evErr == nil && m.bus != nil {
			m.bus.BroadcastEvent(ev)
		}
		_ = m.TriggerCompact(jamID)
	}

	return workerStopped, nil
}

func (m *ACPManager) hasPendingUserPrompts(jamID string) bool {
	m.mu.Lock()
	q := m.queues[jamID]
	m.mu.Unlock()
	if q == nil {
		return false
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.hasUserItemsLocked()
}

func prependTextBlock(blocks []acp.ContentBlock, prefix string) []acp.ContentBlock {
	trimmed := strings.TrimSpace(prefix)
	if trimmed == "" {
		return blocks
	}
	out := make([]acp.ContentBlock, len(blocks))
	copy(out, blocks)
	if len(out) > 0 && out[0].Type == "text" {
		out[0].Text = trimmed + "\n\n" + out[0].Text
		return out
	}
	return append([]acp.ContentBlock{{Type: "text", Text: trimmed}}, out...)
}

func (m *ACPManager) persistTurnAssistantEvent(
	jam store.Jam,
	turn *turnState,
	stopReason string,
	usage *store.TokenUsage,
	durationMs int64,
	onlyIfNonEmpty bool,
) (string, bool) {
	turn.mu.Lock()
	thinkingText := turn.thoughtBuf.String()
	replyText := turn.textBuf.String()
	hasContent := strings.TrimSpace(thinkingText) != "" || strings.TrimSpace(replyText) != "" || len(turn.stepOrder) > 0
	if onlyIfNonEmpty && !hasContent {
		turn.mu.Unlock()
		return "", false
	}

	// Preserve exact interleaved order of thinking / tool_use / text blocks and tool locations!
	blocks := make([]persistedAssistantBlock, 0, len(turn.orderedBlocks)+1)
	if len(turn.orderedBlocks) > 0 {
		for _, ob := range turn.orderedBlocks {
			switch ob.kind {
			case "thinking":
				txt := ob.text.String()
				if strings.TrimSpace(txt) != "" {
					blocks = append(blocks, persistedAssistantBlock{
						Type:         "thinking",
						Text:         txt,
						Presentation: "displayed",
					})
				}
			case "tool_use":
				st := turn.steps[ob.toolCallID]
				if st == nil {
					continue
				}
				var locsCopy []store.AskLocation
				if len(st.locations) > 0 {
					locsCopy = make([]store.AskLocation, len(st.locations))
					copy(locsCopy, st.locations)
				}
				blocks = append(blocks, persistedAssistantBlock{
					Type:       "tool_use",
					ToolCallID: st.toolCall,
					ToolName:   st.toolName,
					Args:       st.args,
					Locations:  locsCopy,
				})
			case "text":
				txt := ob.text.String()
				if strings.TrimSpace(txt) != "" {
					blocks = append(blocks, persistedAssistantBlock{
						Type: "text",
						Text: txt,
					})
				}
			}
		}
	}
	if len(blocks) == 0 {
		blocks = append(blocks, persistedAssistantBlock{
			Type: "text",
			Text: replyText,
		})
	}
	turn.mu.Unlock()

	trimmedReply := strings.TrimSpace(replyText)
	hasSilentPrefix := strings.HasPrefix(trimmedReply, "[SILENT]")
	cleanBody := ""
	isSilent := false
	if hasSilentPrefix {
		cleanBody = strings.TrimSpace(strings.TrimPrefix(trimmedReply, "[SILENT]"))
		isSilent = turn.isAutoWake &&
			utf8.RuneCountInString(cleanBody) <= 220 &&
			!strings.HasPrefix(cleanBody, "## ") &&
			!strings.HasPrefix(cleanBody, "### ") &&
			!strings.Contains(cleanBody, "\n## ") &&
			!strings.Contains(cleanBody, "\n### ") &&
			!strings.Contains(cleanBody, "```")
		blocks = stripLeadingSilentFromBlocks(blocks)
	}

	turnID := strings.TrimSpace(turn.runID)
	if turnID == "" {
		turnID = "turn_" + randomHexID(6)
	}

	assistantPayload := map[string]any{
		"turnId": turnID,
		"actor": map[string]any{
			"type":  "agent",
			"jamId": jam.ID,
			"code":  jam.Code,
		},
		"blocks":     blocks,
		"stopReason": stopReason,
		"model": map[string]any{
			"modelId": jam.Model,
		},
		"durationMs": durationMs,
	}
	if turn.isAutoWake {
		assistantPayload["isAutoWake"] = true
	}
	if isSilent {
		assistantPayload["silentHousekeeping"] = true
	}
	if usage != nil {
		assistantPayload["usage"] = usage
	}
	if jam.ContextLedger != nil {
		assistantPayload["contextLedger"] = jam.ContextLedger
	}

	ev, err := m.store.AppendEvent(jam.ID, "assistant", assistantPayload)
	if err == nil && m.bus != nil {
		m.bus.BroadcastEvent(ev)
	}
	cleanSummary := replyText
	if hasSilentPrefix {
		cleanSummary = cleanBody
	}
	return compactSummary(cleanSummary, 180), isSilent
}

func stripLeadingSilentFromBlocks(blocks []persistedAssistantBlock) []persistedAssistantBlock {
	out := make([]persistedAssistantBlock, 0, len(blocks))
	stripped := false
	for _, blk := range blocks {
		if !stripped && blk.Type == "text" {
			trimmedLeft := strings.TrimLeft(blk.Text, " \t\r\n")
			if strings.HasPrefix(trimmedLeft, "[SILENT]") {
				stripped = true
				rest := strings.TrimLeft(strings.TrimPrefix(trimmedLeft, "[SILENT]"), " \t\r\n")
				if strings.TrimSpace(rest) == "" {
					continue
				}
				blk.Text = rest
			}
		}
		out = append(out, blk)
	}
	if len(out) == 0 {
		out = append(out, persistedAssistantBlock{Type: "text", Text: ""})
	}
	return out
}

// IsJamBusy reports whether jamID currently has an active working status, running queue, or active ACP turn.
func (m *ACPManager) IsJamBusy(jamID string) bool {
	if m == nil {
		return false
	}
	jid := strings.TrimSpace(jamID)
	if jid == "" {
		return false
	}
	if m.store != nil {
		if jam, ok := m.store.GetJam(jid); ok && jam.Status == store.JamStatusWorking {
			return true
		}
	}

	m.mu.Lock()
	q := m.queues[jid]
	sess := m.sessions[jid]
	m.mu.Unlock()

	if q != nil {
		q.mu.Lock()
		running := q.running
		q.mu.Unlock()
		if running {
			return true
		}
	}
	if sess != nil {
		sess.mu.Lock()
		hasTurn := sess.activeTurn != nil
		sess.mu.Unlock()
		if hasTurn {
			return true
		}
	}
	return false
}

func (m *ACPManager) notifyCrewTurnEnded(jamID, outcome, summary string, req PromptRequest) {
	if m == nil || m.store == nil {
		return
	}
	latest, ok := m.store.GetJam(jamID)
	if !ok || latest.Role != store.RoleCrew {
		return
	}
	if strings.TrimSpace(latest.CaptainID) == "" && strings.TrimSpace(latest.ReviewTargetWorktreeID) == "" {
		return
	}
	m.handleCrewTurnCompleted(latest, outcome, summary, req)
}

func (m *ACPManager) handleCrewTurnCompleted(crew store.Jam, outcome, summary string, _ PromptRequest) {
	if crew.Role != store.JamRoleCrew {
		return
	}
	// Independent review crew gate writeback: if report_to_captain hasn't already finalized
	// the target Worktree's review status, classify this turn's output and persist + broadcast it.
	if strings.TrimSpace(crew.ReviewTargetWorktreeID) != "" {
		m.finalizeWorktreeReviewIfNeeded(crew, outcome, summary)
	}

	captainID := strings.TrimSpace(crew.CaptainID)
	if captainID == "" {
		return
	}
	capMeta, hasCap := m.store.GetCaptain(captainID)
	if !hasCap {
		return
	}

	diffFilesCount := 0
	if crew.WorktreeID != "" {
		if wt, ok := m.store.GetWorktree(crew.WorktreeID); ok && wt.Status == "active" {
			if cnt, err := worktree.ChangedFileCount(&wt); err == nil {
				diffFilesCount = cnt
			}
		}
	}

	completionOutcome := outcome
	if completionOutcome == "launch_error" {
		completionOutcome = "error"
	}

	completionPayload := map[string]any{
		"crewJamId":      crew.ID,
		"crewCode":       crew.Code,
		"title":          crew.Title,
		"outcome":        completionOutcome,
		"summary":        summary,
		"diffFilesCount": diffFilesCount,
		"taskId":         crew.TaskID,
		"personActive":   crew.PersonActive,
	}

	ev, evErr := m.store.AppendEvent(captainID, "thread_completion", completionPayload)
	if evErr == nil && m.bus != nil {
		m.bus.BroadcastEvent(ev)
	}

	// Refresh Captain card so activeCrewCount / crewMentionCount update immediately.
	if capJam, ok := m.store.GetJam(captainID); ok {
		m.emitJamAndCardPatch(capJam)
	}

	// Smooth async captain auto-wake (with personActive yield, debounced batching, and safe wakeKey).
	settings := m.store.GetSettings()
	if settings.DispatchMode != "auto_async" || !settings.AutoWakeCaptain {
		return
	}
	// If the user took over this Crew thread (PersonActive == true), do NOT auto-wake Captain!
	if capMeta.Paused || completionOutcome == "aborted" || crew.PersonActive || m.isShuttingDown() {
		return
	}

	// Fix degenerate wakeKey when AppendEvent fails (ev.Seq == 0): fall back to unique random ID.
	var wakeKey string
	if evErr == nil && ev.Seq > 0 {
		wakeKey = fmt.Sprintf("%s:%d", crew.ID, ev.Seq)
	} else {
		wakeKey = fmt.Sprintf("%s:rnd_%s", crew.ID, randomHexID(6))
	}

	m.mu.Lock()
	if _, already := m.wakeSeen[wakeKey]; already {
		m.mu.Unlock()
		return
	}
	if len(m.wakeSeen) > 2048 {
		m.wakeSeen = make(map[string]struct{})
	}
	m.wakeSeen[wakeKey] = struct{}{}
	m.mu.Unlock()

	urgent := completionOutcome == "error" || completionOutcome == "needs_you" || strings.Contains(strings.ToLower(summary), "needs_you")
	m.enqueueWakeItem(captainID, wakeEventItem{
		kind:      "crew_completed",
		crewJamID: crew.ID,
		crewCode:  crew.Code,
		title:     crew.Title,
		outcome:   completionOutcome,
		summary:   summary,
		taskID:    strings.TrimSpace(crew.TaskID),
		diffFiles: diffFilesCount,
		urgent:    urgent,
		wakeKey:   wakeKey,
		createdAt: time.Now(),
	})
}

func (m *ACPManager) enqueueWakeItem(targetJamID string, item wakeEventItem) {
	m.mu.Lock()
	if m.shutting.Load() {
		m.mu.Unlock()
		return
	}
	buf, ok := m.wakeBuffers[targetJamID]
	if !ok {
		buf = &captainWakeBuffer{}
		m.wakeBuffers[targetJamID] = buf
	}
	if item.kind == "crew_completed" && item.crewJamID != "" && len(buf.items) > 0 {
		filtered := buf.items[:0]
		for _, existing := range buf.items {
			if existing.kind == "task_event" &&
				((existing.crewJamID != "" && existing.crewJamID == item.crewJamID) ||
					(!existing.urgent && item.crewCode != "" && containsCrewCode(existing.summary, item.crewCode))) {
				continue
			}
			filtered = append(filtered, existing)
		}
		buf.items = filtered
	}
	buf.items = append(buf.items, item)

	delay := m.getWakeDebounce(item.urgent)
	if buf.timer == nil {
		buf.urgent = item.urgent
		buf.timer = time.AfterFunc(delay, func() {
			m.flushWakeBuffer(targetJamID)
		})
	} else if item.urgent && !buf.urgent {
		// Upgrade pending normal timer to shorter urgent debounce window (500ms).
		buf.urgent = true
		buf.timer.Stop()
		buf.timer = time.AfterFunc(delay, func() {
			m.flushWakeBuffer(targetJamID)
		})
	}
	m.mu.Unlock()
}

func (m *ACPManager) rescheduleDeferredWake(targetJamID string, delay time.Duration) {
	if delay <= 0 {
		delay = 50 * time.Millisecond
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.shutting.Load() {
		return
	}
	buf, ok := m.wakeBuffers[targetJamID]
	if !ok || len(buf.items) == 0 {
		return
	}
	if buf.timer != nil {
		buf.timer.Stop()
	}
	buf.timer = time.AfterFunc(delay, func() {
		m.flushWakeBuffer(targetJamID)
	})
}

func (m *ACPManager) isTargetBusyOrPersonActive(targetJamID string) (pausedOrGone bool, shouldDefer bool, deferDelay time.Duration) {
	jam, exists := m.store.GetJam(targetJamID)
	if !exists || jam.Status == store.JamStatusArchived {
		return true, false, 0
	}
	capID := captainIDForJam(jam)
	if capMeta, ok := m.store.GetCaptain(capID); ok && capMeta.Paused {
		return true, false, 0
	}
	if jam.PersonActive {
		// User actively took over target jam — yield until released.
		return false, true, m.getWakeDebounce(false)
	}
	if jam.Status == store.JamStatusWorking || jam.Status == store.JamStatusWaiting {
		return false, true, m.getWakeDebounce(true)
	}

	m.mu.Lock()
	q := m.queues[targetJamID]
	lastSend := m.lastUserSendAt[targetJamID]
	m.mu.Unlock()

	if q != nil {
		q.mu.Lock()
		running := q.running
		q.mu.Unlock()
		if running {
			return false, true, m.getWakeDebounce(true)
		}
	}

	grace := m.getPersonActiveGrace()
	if !lastSend.IsZero() && grace > 0 {
		if elapsed := time.Since(lastSend); elapsed < grace {
			rem := grace - elapsed
			if rem < 20*time.Millisecond {
				rem = 20 * time.Millisecond
			}
			return false, true, rem
		}
	}
	return false, false, 0
}

func (m *ACPManager) flushWakeBuffer(targetJamID string) {
	if m.isShuttingDown() {
		return
	}

	pausedOrGone, shouldDefer, deferDelay := m.isTargetBusyOrPersonActive(targetJamID)
	if pausedOrGone {
		m.mu.Lock()
		if buf, ok := m.wakeBuffers[targetJamID]; ok {
			if buf.timer != nil {
				buf.timer.Stop()
			}
			delete(m.wakeBuffers, targetJamID)
		}
		m.mu.Unlock()
		return
	}
	if shouldDefer {
		m.rescheduleDeferredWake(targetJamID, deferDelay)
		return
	}

	limit := m.getMaxConsecutiveAutoWakes()

	m.mu.Lock()
	buf, ok := m.wakeBuffers[targetJamID]
	if !ok || len(buf.items) == 0 {
		delete(m.wakeBuffers, targetJamID)
		m.mu.Unlock()
		return
	}
	items := buf.items
	if buf.timer != nil {
		buf.timer.Stop()
	}
	delete(m.wakeBuffers, targetJamID)
	if m.autoWakeStreak == nil {
		m.autoWakeStreak = make(map[string]int)
	}
	circuitOpen := m.autoWakeStreak[targetJamID] >= limit
	if !circuitOpen {
		m.autoWakeStreak[targetJamID]++
	}
	m.mu.Unlock()

	if circuitOpen {
		ev, evErr := m.store.AppendEvent(targetJamID, "notification", map[string]any{
			"kind":    "auto_wake_circuit_open",
			"level":   "warning",
			"streak":  limit,
			"message": fmt.Sprintf("连续自动唤醒船长已达安全上限（%d 轮），已暂停自动回调以防循环失控或触发服务端限流；请审阅船员结果后发送消息恢复。", limit),
		})
		if evErr == nil && m.bus != nil {
			m.bus.BroadcastEvent(ev)
		}
		return
	}

	var openTasks []store.CaptainTask
	if targetJam, ok := m.store.GetJam(targetJamID); ok && targetJam.Role == store.RoleCaptain {
		for _, t := range m.store.ListTasks(targetJamID, "") {
			if t.Status != store.TaskStatusDone && t.Status != store.TaskStatusCanceled {
				openTasks = append(openTasks, t)
			}
		}
	}

	wakeText := formatBatchedWakePromptWithTasks(items, openTasks)
	firstCrewID := ""
	firstWakeKey := ""
	for _, it := range items {
		if firstCrewID == "" && it.crewJamID != "" {
			firstCrewID = it.crewJamID
		}
		if firstWakeKey == "" && it.wakeKey != "" {
			firstWakeKey = it.wakeKey
		}
	}

	_ = m.EnqueuePrompt(targetJamID, PromptRequest{
		Text:          wakeText,
		Delivery:      "queue",
		IsAutoWake:    true,
		WakeCrewJamID: firstCrewID,
		WakeKey:       firstWakeKey,
	})
}

func formatBatchedWakePrompt(items []wakeEventItem) string {
	return formatBatchedWakePromptWithTasks(items, nil)
}

func formatBatchedWakePromptWithTasks(items []wakeEventItem, openTasks []store.CaptainTask) string {
	var sb strings.Builder
	if len(items) == 1 && items[0].kind == "crew_completed" {
		it := items[0]
		taskNote := it.taskID
		if taskNote == "" {
			taskNote = "无"
		}
		sumNote := strings.TrimSpace(it.summary)
		if sumNote == "" {
			sumNote = "（无文字摘要，请使用 read_crew 或查阅报告文件核验）"
		}
		fmt.Fprintf(&sb,
			"[船员完工异步回调] 船员 %s（%s）已完成回合（outcome=%s，变更文件数=%d，关联任务=%s）。\n摘要：%s\n",
			it.crewCode, it.title, it.outcome, it.diffFiles, taskNote, sumNote,
		)
	} else {
		fmt.Fprintf(&sb, "[船员完工异步回调 · 合并汇总 %d 条事件]\n", len(items))
		for i, it := range items {
			switch it.kind {
			case "crew_completed":
				taskNote := it.taskID
				if taskNote == "" {
					taskNote = "无"
				}
				sumNote := strings.TrimSpace(it.summary)
				if sumNote == "" {
					sumNote = "（无文字摘要，请使用 read_crew 核验）"
				}
				fmt.Fprintf(&sb, "%d. [船员完工] %s（%s）outcome=%s，变更文件数=%d，关联任务=%s｜摘要：%s\n",
					i+1, it.crewCode, it.title, it.outcome, it.diffFiles, taskNote, sumNote)
			case "worktree_merged":
				taskNote := it.taskID
				if taskNote == "" {
					taskNote = "无"
				}
				fmt.Fprintf(&sb, "%d. [Worktree 合并完成] 船员 %s（%s），关联任务=%s｜%s\n",
					i+1, it.crewCode, it.title, taskNote, it.summary)
			default:
				fmt.Fprintf(&sb, "%d. [任务事件] %s\n", i+1, it.summary)
			}
		}
	}

	if len(openTasks) > 0 {
		maxShow := len(openTasks)
		if maxShow > 8 {
			maxShow = 8
		}
		parts := make([]string, 0, maxShow)
		for _, t := range openTasks[:maxShow] {
			parts = append(parts, fmt.Sprintf("%s[%s]: %s", t.Code, t.Status, compactSummary(t.Title, 48)))
		}
		extra := ""
		if len(openTasks) > maxShow {
			extra = fmt.Sprintf(" … 共 %d 项", len(openTasks))
		}
		fmt.Fprintf(&sb, "[当前任务板未闭环任务] %s%s\n", strings.Join(parts, "；"), extra)
	}

	sb.WriteString("请严格遵守船长铁律：使用 `read_crew` / `drive_read` 核验船员报告并用 `task_update` / `update_digest` 更新任务板与摘要（严禁亲自运行 `run_command` 或 `read_file` 扫仓库）；若下游依赖已解除，请用 `message_crew` 或 `dispatch_crew` 推进。\n")
	sb.WriteString("- **任务板全部核销**：结项汇报前必须逐一调用 `task_update(status=\"done\")` 核销所有已完成及被复工修复覆盖的前置 `in_review` 任务，严禁出现正文中宣称全部完成但任务板仍滞留 `in_review`。\n")
	sb.WriteString("- **完工船员默认保留可见**：`done` / `idle` 状态的船员不占用并发船员配额；船员完成调研、编码或审查后，**严禁自主调用 `archive_crew`**，必须保留其在侧栏可见以便用户查看完整对话、Diff 或继续追问（仅在用户明确要求归档/清理/全停时才调用 `archive_crew`）。\n")
	sb.WriteString("- **完工汇报必须正文直出**：只要用户派发的任务/调研有船员结果回报，必须直接输出完整结构化中文回复（**严禁以 `[SILENT]` 开头**）；`[SILENT]` 仅限纯后台维护且用户无需查看任何回复的极简状态动作。")
	return sb.String()
}

func containsCrewCode(text, crewCode string) bool {
	if text == "" || crewCode == "" {
		return false
	}
	start := 0
	for {
		idx := strings.Index(text[start:], crewCode)
		if idx < 0 {
			return false
		}
		pos := start + idx
		beforeOK := pos == 0 || !isCodeTokenChar(text[pos-1])
		afterPos := pos + len(crewCode)
		afterOK := afterPos == len(text) || !isCodeDigit(text[afterPos])
		if beforeOK && afterOK {
			return true
		}
		start = pos + len(crewCode)
	}
}

func isCodeTokenChar(b byte) bool {
	return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '-'
}

func isCodeDigit(b byte) bool {
	return b >= '0' && b <= '9'
}

type turnCancelTarget struct {
	tc         *inFlightTurnCancel
	ens        *ensureCall
	turn       *turnState
	sess       *jamSession
	cancelGate chan struct{}
	sessionID  string
	client     ACPClient
	perms      []*pendingPermission
}

func (m *ACPManager) claimTurnCancelTargetLocked(jamID string, clearAutoWake bool) turnCancelTarget {
	if clearAutoWake && m.autoWakeStreak != nil {
		delete(m.autoWakeStreak, jamID)
	}
	target := turnCancelTarget{
		tc:  m.turnCancels[jamID],
		ens: m.ensuring[jamID],
	}
	if target.tc != nil {
		delete(m.turnCancels, jamID)
	}
	for id, p := range m.permissions {
		if p.jamID == jamID {
			target.perms = append(target.perms, p)
			delete(m.permissions, id)
		}
	}
	if sess := m.sessions[jamID]; sess != nil {
		sess.mu.Lock()
		target.turn = sess.activeTurn
		target.sessionID = sess.sessionID
		target.client = sess.client
		if sess.activeTurn != nil && !sess.activeTurn.finished.Load() && sess.client != nil && sess.sessionID != "" {
			gate := make(chan struct{})
			if sess.activeCancelGates == nil {
				sess.activeCancelGates = make(map[chan struct{}]struct{})
			}
			sess.activeCancelGates[gate] = struct{}{}
			target.sess = sess
			target.cancelGate = gate
		}
		sess.mu.Unlock()
	}
	return target
}

func cancelClaimedContextsSync(target turnCancelTarget) bool {
	cancelledConnect := false
	if target.tc != nil && target.tc.cancel != nil {
		target.tc.cancel()
		cancelledConnect = true
	}
	if target.ens != nil && target.ens.cancel != nil {
		target.ens.cancel()
		cancelledConnect = true
	}
	if target.turn != nil {
		target.turn.cancelNow()
	}
	return cancelledConnect
}

func (m *ACPManager) finishClaimedTurnCancel(target turnCancelTarget, cancelledConnect bool) bool {
	if target.cancelGate != nil && target.sess != nil {
		defer func() {
			target.sess.mu.Lock()
			delete(target.sess.activeCancelGates, target.cancelGate)
			target.sess.mu.Unlock()
			close(target.cancelGate)
		}()
	}
	if len(target.perms) > 0 {
		m.dismissClaimedPermissions(target.perms, "回合已中止")
	}
	if target.turn == nil {
		return cancelledConnect
	}
	shouldSendCancel := !target.turn.finished.Load() && target.client != nil && target.sessionID != ""
	if shouldSendCancel && target.sess != nil {
		target.sess.mu.Lock()
		shouldSendCancel = target.sess.activeTurn == target.turn && !target.turn.finished.Load()
		target.sess.mu.Unlock()
	}
	if shouldSendCancel {
		if cw, ok := target.client.(acpCancelWaitClient); ok {
			waitCtx, cancel := context.WithTimeout(context.Background(), cancelWaitTimeout)
			_ = cw.CancelAndWait(waitCtx, target.sessionID)
			cancel()
		} else {
			_ = target.client.Cancel(target.sessionID)
		}
	}
	return true
}

// CancelTurn cancels ONLY the in-flight ACP prompt turn (or in-progress session connect) for jamID.
// Never affects crew or sibling jams.
func (m *ACPManager) CancelTurn(jamID string) bool {
	m.mu.Lock()
	target := m.claimTurnCancelTargetLocked(jamID, false)
	m.mu.Unlock()
	cancelledConnect := cancelClaimedContextsSync(target)
	return m.finishClaimedTurnCancel(target, cancelledConnect)
}

// StopJam clears queued pending prompts for jamID and cancels its in-flight turn (never touches crew).
func (m *ACPManager) StopJam(jamID string) bool {
	stopped, _, _ := m.StopJamWithError(jamID)
	return stopped
}

// StopJamWithError durably clears both store-only and in-memory queues for jamID and cancels its active turn,
// returning any persistence error and the queue enqueueGen observed at stop time so callers can settle status safely.
func (m *ACPManager) StopJamWithError(jamID string) (bool, uint64, error) {
	q, qErr := m.getOrCreateQueue(jamID)
	var (
		target           turnCancelTarget
		cancelledConnect bool
		enqueueGenAtStop uint64
		persistErr       error
	)
	if q != nil {
		// Claim queue state, durable clear, and active turn under q.syncMu -> m.mu -> sess.mu -> Store.mu
		// BEFORE releasing q.syncMu so a newly admitted turn cannot race with this stop generation.
		q.syncMu.Lock()
		q.mu.Lock()
		q.stopGen++
		enqueueGenAtStop = q.enqueueGen
		prevItems := append([]queuedPromptItem(nil), q.items...)
		q.items = nil
		q.mu.Unlock()
		if m.store != nil {
			clearedJam, changed, cErr := m.store.ClearJamPendingAndInFlight(jamID)
			if cErr != nil {
				persistErr = cErr
				if len(prevItems) > 0 {
					q.mu.Lock()
					q.items = append(prevItems, q.items...)
					q.mu.Unlock()
				}
			} else if changed && m.bus != nil {
				m.bus.BroadcastStatePatch(store.StatePatch{Jams: []store.Jam{clearedJam}})
			}
		}
		m.mu.Lock()
		target = m.claimTurnCancelTargetLocked(jamID, true)
		m.mu.Unlock()
		cancelledConnect = cancelClaimedContextsSync(target)
		q.syncMu.Unlock()
	} else {
		persistErr = qErr
		if m.store != nil {
			if _, _, cErr := m.store.ClearJamPendingAndInFlight(jamID); cErr != nil && persistErr == nil {
				persistErr = cErr
			}
		}
		m.mu.Lock()
		target = m.claimTurnCancelTargetLocked(jamID, true)
		m.mu.Unlock()
		cancelledConnect = cancelClaimedContextsSync(target)
	}
	stopped := m.finishClaimedTurnCancel(target, cancelledConnect)
	return stopped, enqueueGenAtStop, persistErr
}

// SettleStoppedJamIfUnchanged updates jamID to idle/aborted ONLY if no new prompt or turn was admitted
// after enqueueGenAtStop while cancellation was settling.
func (m *ACPManager) SettleStoppedJamIfUnchanged(jamID string, enqueueGenAtStop uint64) (store.Jam, bool, error) {
	if m == nil || m.store == nil {
		return store.Jam{}, false, errors.New("acp manager store unavailable")
	}
	q, qErr := m.getOrCreateQueue(jamID)
	if q == nil {
		cur, _ := m.store.GetJam(jamID)
		return cur, false, qErr
	}
	q.syncMu.Lock()
	defer q.syncMu.Unlock()

	m.mu.Lock()
	q.mu.Lock()
	canSettle := !q.closed && !q.running && len(q.items) == 0 && q.enqueueGen == enqueueGenAtStop && m.turnCancels[jamID] == nil
	q.mu.Unlock()
	m.mu.Unlock()

	if !canSettle {
		cur, _ := m.store.GetJam(jamID)
		return cur, false, nil
	}
	updatedJam, err := m.store.UpdateJamE(jamID, func(j *store.Jam) error {
		if j.Status == store.JamStatusWorking || j.Status == store.JamStatusWaiting {
			j.Status = store.JamStatusIdle
			j.FinalState = "aborted"
			j.ActiveRunStartedAt = ""
		}
		return nil
	})
	if err != nil {
		return store.Jam{}, false, err
	}
	return updatedJam, true, nil
}

func (m *ACPManager) markRehydrateNextSession(jamID string) {
	if jamID == "" {
		return
	}
	m.mu.Lock()
	m.rehydrateNextSession[jamID] = true
	m.mu.Unlock()
}

func (m *ACPManager) consumeRehydrateNextSession(jamID string) bool {
	if jamID == "" {
		return false
	}
	m.mu.Lock()
	v := m.rehydrateNextSession[jamID]
	delete(m.rehydrateNextSession, jamID)
	m.mu.Unlock()
	return v
}

// ClearRehydrateNextSession clears any pending cross-engine rehydration flag (e.g. on explicit context reset).
func (m *ACPManager) ClearRehydrateNextSession(jamID string) {
	if jamID == "" {
		return
	}
	m.mu.Lock()
	delete(m.rehydrateNextSession, jamID)
	m.mu.Unlock()
}

// HandleCrossEngineModelChange safely closes the active live session, clears AcpSessionID
// (preserving all persisted history events), and schedules concise context rehydration on the next turn.
func (m *ACPManager) HandleCrossEngineModelChange(jamID string) (store.Jam, bool) {
	return m.resetSessionForCrossEngineSwitch(jamID, true)
}

func (m *ACPManager) resetSessionForCrossEngineSwitch(jamID string, cancelCurrent bool) (store.Jam, bool) {
	if cancelCurrent {
		m.CancelTurn(jamID)
	}
	m.InvalidateSession(jamID)
	m.markRehydrateNextSession(jamID)
	return m.store.UpdateJam(jamID, func(j *store.Jam) {
		j.AcpSessionID = ""
		j.ConfigOptions = []store.ConfigOptionSnapshot{}
	})
}

// InvalidateIdleOfficialSessions closes idle official ACP sessions (skipping any with an active turn)
// so updated CLI settings such as Orchestrator planner/executor take effect on the next turn.
func (m *ACPManager) InvalidateIdleOfficialSessions() {
	m.mu.Lock()
	var affected []string
	for jamID, sess := range m.sessions {
		if sess != nil && !sess.isClosed() && sess.engineKey == "official" && !sess.hasActiveTurn() {
			affected = append(affected, jamID)
		}
	}
	m.mu.Unlock()
	for _, jamID := range affected {
		m.InvalidateSession(jamID)
	}
}

// InvalidateSessionsForEngine closes any active live sessions currently running on engineKey
// (e.g. "custom:<id>") so updated custom model credentials/endpoints take effect cleanly on the next turn.
func (m *ACPManager) InvalidateSessionsForEngine(engineKey string) {
	target := strings.TrimSpace(engineKey)
	if target == "" {
		return
	}
	m.mu.Lock()
	var affected []string
	for jamID, sess := range m.sessions {
		if sess != nil && !sess.isClosed() && sess.engineKey == target {
			affected = append(affected, jamID)
		}
	}
	m.mu.Unlock()
	for _, jamID := range affected {
		m.InvalidateSession(jamID)
	}
}

// ReleaseWorktreeSessions stops queued/in-flight turns and closes active ACP/Pi
// sessions for all Jams bound to wt or operating inside wt.WtPath so Windows can
// remove the worktree directory without file-lock errors.
func (m *ACPManager) collectWorktreeJamIDs(wt store.WorktreeRecord) []string {
	if m == nil {
		return nil
	}
	wtID := strings.TrimSpace(wt.ID)
	wtPath := strings.TrimSpace(wt.WtPath)

	seen := make(map[string]struct{})
	var targetJamIDs []string
	addID := func(raw string) {
		id := strings.TrimSpace(raw)
		if id == "" {
			return
		}
		if _, exists := seen[id]; exists {
			return
		}
		seen[id] = struct{}{}
		targetJamIDs = append(targetJamIDs, id)
	}

	addID(wt.JamID)
	addID(wt.ReviewCrewID)

	if m.store != nil {
		for _, j := range m.store.ListJams() {
			if (wtID != "" && (strings.TrimSpace(j.WorktreeID) == wtID || strings.TrimSpace(j.ReviewTargetWorktreeID) == wtID)) ||
				isInsideDirTree(wtPath, j.WorkspacePath) {
				addID(j.ID)
			}
		}
	}

	m.mu.Lock()
	type sessionEntry struct {
		jamID string
		sess  *jamSession
	}
	sessionEntries := make([]sessionEntry, 0, len(m.sessions))
	for jamID, sess := range m.sessions {
		if sess != nil {
			sessionEntries = append(sessionEntries, sessionEntry{jamID: jamID, sess: sess})
		}
	}
	m.mu.Unlock()

	for _, entry := range sessionEntries {
		if !entry.sess.isClosed() && isInsideDirTree(wtPath, entry.sess.cwd) {
			addID(entry.jamID)
		}
	}
	return targetJamIDs
}

// HasActiveWorkForWorktree reports whether any Jam bound to or running inside wt has
// an in-flight turn, pending session startup, working store status, or queued prompts.
func (m *ACPManager) HasActiveWorkForWorktree(wt store.WorktreeRecord) bool {
	if m == nil {
		return false
	}
	targetJamIDs := m.collectWorktreeJamIDs(wt)
	for _, id := range targetJamIDs {
		if m.store != nil {
			if j, ok := m.store.GetJam(id); ok && j.Status == store.JamStatusWorking {
				return true
			}
		}
		m.mu.Lock()
		sess := m.sessions[id]
		_, isEnsuring := m.ensuring[id]
		m.mu.Unlock()
		if isEnsuring || (sess != nil && !sess.isClosed() && sess.hasActiveTurn()) {
			return true
		}
		if len(m.ListPendingQueue(id)) > 0 {
			return true
		}
	}
	return false
}

// ErrWorktreeBusy indicates an active turn, queued prompt, or concurrent lifecycle op on the worktree.
var ErrWorktreeBusy = errors.New("worktree 关联会话仍在运行或存在待发消息，已中止操作")

func (m *ACPManager) validateIsolatedWorktreeReady(jam store.Jam) error {
	if m == nil || m.store == nil {
		return nil
	}
	isRemote := isRemoteSSHJam(jam)
	checkID := func(wtID, roleLabel string) error {
		trimmed := strings.TrimSpace(wtID)
		if trimmed == "" {
			return nil
		}
		wt, wtOk := m.store.GetWorktree(trimmed)
		if !wtOk {
			return fmt.Errorf("%w: %s关联 Worktree (%s) 记录已不存在，禁止回退主仓库运行", ErrWorktreeBusy, roleLabel, trimmed)
		}
		if wt.Status != "active" {
			return fmt.Errorf("%w: %s关联 Worktree (%s) 已处于 %s 状态，禁止回退主仓库运行", ErrWorktreeBusy, roleLabel, trimmed, wt.Status)
		}
		if strings.TrimSpace(wt.PendingOp) != "" {
			return fmt.Errorf("%w: %s关联 Worktree (%s) 正在执行 %s 收尾", ErrWorktreeBusy, roleLabel, trimmed, wt.PendingOp)
		}
		if !isRemote {
			wtPath := strings.TrimSpace(wt.WtPath)
			if wtPath == "" {
				return fmt.Errorf("%w: %s关联 Worktree (%s) 路径为空，禁止回退主仓库运行", ErrWorktreeBusy, roleLabel, trimmed)
			}
			if store.IsRestrictedSystemDir(wtPath) {
				return fmt.Errorf("%w: %s关联 Worktree 路径受限 (%s)", ErrWorktreeBusy, roleLabel, wtPath)
			}
			absPath, absErr := filepath.Abs(wtPath)
			if absErr != nil {
				return fmt.Errorf("%w: %s关联 Worktree 路径无效 (%s): %v", ErrWorktreeBusy, roleLabel, wtPath, absErr)
			}
			absPath = filepath.Clean(absPath)
			if store.IsRestrictedSystemDir(absPath) {
				return fmt.Errorf("%w: %s关联 Worktree 路径受限 (%s)", ErrWorktreeBusy, roleLabel, absPath)
			}
			info, err := os.Stat(absPath)
			if err != nil || !info.IsDir() {
				return fmt.Errorf("%w: %s关联 Worktree 目录不存在 (%s)，已阻止回退主仓库运行", ErrWorktreeBusy, roleLabel, absPath)
			}
		}
		return nil
	}
	if err := checkID(jam.WorktreeID, ""); err != nil {
		return err
	}
	if err := checkID(jam.ReviewTargetWorktreeID, "待审查 "); err != nil {
		return err
	}
	return nil
}

func (m *ACPManager) isJamWorktreeLocked(jamID string) bool {
	if m == nil || jamID == "" {
		return false
	}
	m.mu.Lock()
	locked := m.worktreeLocks[jamID] != ""
	st := m.store
	m.mu.Unlock()
	if locked {
		return true
	}
	if st != nil {
		if j, ok := st.GetJam(jamID); ok {
			if m.validateIsolatedWorktreeReady(j) != nil {
				return true
			}
		}
	}
	return false
}

// BeginWorktreeLifecycleOp acquires an exclusive lifecycle lock for all Jams associated with wt,
// preventing new prompt enqueues and session launches until release() runs. When requireIdle is true,
// it verifies under per-jam queue serialization locks that no Jam has in-flight or queued work without
// interrupting running turns.
func (m *ACPManager) BeginWorktreeLifecycleOp(wt store.WorktreeRecord, requireIdle bool) (func(), error) {
	if m == nil {
		return func() {}, nil
	}
	targetJamIDs := m.collectWorktreeJamIDs(wt)
	lockTok := "wtlock_" + randomHexID(6)

	m.mu.Lock()
	if m.worktreeLocks == nil {
		m.worktreeLocks = make(map[string]string)
	}
	for _, id := range targetJamIDs {
		if m.worktreeLocks[id] != "" {
			m.mu.Unlock()
			return nil, ErrWorktreeBusy
		}
	}
	for _, id := range targetJamIDs {
		m.worktreeLocks[id] = lockTok
	}
	m.mu.Unlock()

	release := func() {
		m.mu.Lock()
		for _, id := range targetJamIDs {
			if m.worktreeLocks[id] == lockTok {
				delete(m.worktreeLocks, id)
			}
		}
		m.mu.Unlock()
	}

	if requireIdle {
		for _, id := range targetJamIDs {
			m.mu.Lock()
			q := m.queues[id]
			sess := m.sessions[id]
			_, isEnsuring := m.ensuring[id]
			m.mu.Unlock()

			if q != nil {
				// Respect q.syncMu -> m.mu lock order: hold q.syncMu briefly so any concurrent
				// EnqueuePromptWithResult that already entered before worktreeLocks finishes cleanly.
				q.syncMu.Lock()
				q.mu.Lock()
				busyQueue := q.running || len(q.items) > 0
				q.mu.Unlock()
				q.syncMu.Unlock()
				if busyQueue {
					release()
					return nil, ErrWorktreeBusy
				}
			}
			if isEnsuring || (sess != nil && !sess.isClosed() && sess.hasActiveTurn()) {
				release()
				return nil, ErrWorktreeBusy
			}
			if m.store != nil {
				if j, ok := m.store.GetJam(id); ok && j.Status == store.JamStatusWorking {
					release()
					return nil, ErrWorktreeBusy
				}
			}
		}
	}

	return release, nil
}

// ReleaseWorktreeSessions closes all runtime ACP/Pi subprocess handles whose CWD
// or binding points inside wt.WtPath so Windows directory handles are freed cleanly.
func (m *ACPManager) ReleaseWorktreeSessions(wt store.WorktreeRecord) {
	if m == nil {
		return
	}
	for _, id := range m.collectWorktreeJamIDs(wt) {
		m.StopJam(id)
		m.InvalidateSession(id)
	}
}

// SetConfig updates a jam's ACP config option (mode, model, thought_level) and,
// if an active session exists, propagates it immediately to ACP via session/set_config_option.
// Even when no live session exists yet (lazy session), j.ConfigOptions[].CurrentValue is kept
// strictly in sync and broadcast so subsequent chat.send calls never revert to stale values.
// When switching model across engine boundaries (official ACP <-> custom Pi, or custom:A <-> custom:B),
// the live session is safely closed, AcpSessionID is cleared (preserving history), and the next turn
// automatically starts on the new engine with concise context rehydration.
func cloneConfigOptionSnapshots(src []store.ConfigOptionSnapshot) []store.ConfigOptionSnapshot {
	if len(src) == 0 {
		return nil
	}
	out := make([]store.ConfigOptionSnapshot, len(src))
	for i, opt := range src {
		cp := opt
		if len(opt.Options) > 0 {
			cp.Options = append([]store.ConfigOptionChoice(nil), opt.Options...)
		}
		out[i] = cp
	}
	return out
}

func (m *ACPManager) resolveEffectiveMode(jam store.Jam, hasJam bool) string {
	if hasJam {
		if md := strings.TrimSpace(jam.AcpMode); md != "" {
			return md
		}
	}
	if m != nil && m.store != nil {
		if md := strings.TrimSpace(m.store.GetSettings().DefaultMode); md != "" {
			return md
		}
	}
	return store.DefaultMode
}

func modePrivilegeRank(mode string) int {
	switch strings.ToLower(strings.TrimSpace(mode)) {
	case "plan":
		return 0
	case "accept-edits":
		return 2
	case "auto":
		return 3
	default:
		return 1
	}
}

func shouldClearGrantsOnModeChange(prevMode, nextMode string) bool {
	nextNorm := strings.ToLower(strings.TrimSpace(nextMode))
	if nextNorm == "plan" || nextNorm == "default" {
		return true
	}
	return modePrivilegeRank(nextMode) < modePrivilegeRank(prevMode)
}

func (m *ACPManager) clearPermissionGrants(jamID string) {
	if m == nil || jamID == "" {
		return
	}
	m.mu.Lock()
	if m.permissionGrants != nil {
		delete(m.permissionGrants, jamID)
	}
	m.mu.Unlock()
}

func (m *ACPManager) hasSessionToolPermission(jamID, toolKey string) bool {
	if m == nil || jamID == "" || toolKey == "" {
		return false
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.permissionGrants == nil {
		return false
	}
	return m.permissionGrants[jamID][toolKey]
}

func (m *ACPManager) resolveEffectiveAdditionalDirs(jam store.Jam) []string {
	return m.resolveEffectiveAdditionalDirsForCwd(jam, m.resolveJamCwd(jam))
}

func (m *ACPManager) resolveEffectiveAdditionalDirsForCwd(jam store.Jam, cwd string) []string {
	if isRemoteSSHJam(jam) {
		return nil
	}
	seenDir := make(map[string]bool)
	if cwd != "" {
		if absCwd, err := filepath.Abs(cwd); err == nil {
			seenDir[strings.ToLower(filepath.Clean(absCwd))] = true
		}
	}
	var addDirs []string
	addDir := func(d string) {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" || store.IsRestrictedSystemDir(trimmed) {
			return
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			return
		}
		abs = filepath.Clean(abs)
		if store.IsRestrictedSystemDir(abs) {
			return
		}
		key := strings.ToLower(abs)
		if seenDir[key] {
			return
		}
		if info, err := os.Stat(abs); err != nil || !info.IsDir() {
			return
		}
		seenDir[key] = true
		addDirs = append(addDirs, abs)
	}

	if jam.Role != store.RoleCrew || jam.ExplicitAdditionalDirs {
		for _, d := range jam.AdditionalDirs {
			addDir(d)
		}
	}
	captainID := captainIDForJam(jam)
	if captainID != "" && m != nil && m.store != nil {
		if capMeta, hasCap := m.store.GetCaptain(captainID); hasCap {
			for _, d := range capMeta.AdditionalDirs {
				addDir(d)
			}
			if strings.TrimSpace(capMeta.DriveDir) != "" {
				addDir(capMeta.DriveDir)
			}
		}
	}
	return addDirs
}

func canonicalLowerDirs(dirs []string) []string {
	if len(dirs) == 0 {
		return nil
	}
	out := make([]string, 0, len(dirs))
	seen := make(map[string]bool, len(dirs))
	for _, d := range dirs {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" {
			continue
		}
		norm := strings.ToLower(filepath.Clean(trimmed))
		if abs, err := filepath.Abs(trimmed); err == nil {
			norm = strings.ToLower(filepath.Clean(abs))
		}
		if seen[norm] {
			continue
		}
		seen[norm] = true
		out = append(out, norm)
	}
	return out
}

func (m *ACPManager) effectiveWorkspaceSignature(jam store.Jam) string {
	cwd := strings.ToLower(strings.TrimSpace(m.resolveJamCwd(jam)))
	var b strings.Builder
	var jamDirs []string
	if jam.Role != store.RoleCrew || jam.ExplicitAdditionalDirs {
		jamDirs = jam.AdditionalDirs
	}
	fmt.Fprintf(&b, "v=%d|cwd=%s|dirs=%s", jam.WorkspaceVersion, cwd, strings.Join(canonicalLowerDirs(jamDirs), ","))
	captainID := captainIDForJam(jam)
	if captainID != "" && captainID != jam.ID && m != nil && m.store != nil {
		var capVer uint64
		if capJam, ok := m.store.GetJam(captainID); ok {
			capVer = capJam.WorkspaceVersion
		}
		var capDirs []string
		var driveDir string
		if capMeta, ok := m.store.GetCaptain(captainID); ok {
			capDirs = canonicalLowerDirs(capMeta.AdditionalDirs)
			driveDir = strings.ToLower(strings.TrimSpace(capMeta.DriveDir))
		}
		fmt.Fprintf(&b, "|capv=%d|capdirs=%s|drive=%s", capVer, strings.Join(capDirs, ","), driveDir)
	}
	return b.String()
}

func (m *ACPManager) buildWorkspaceVersionChecks(jam store.Jam) []store.JamVersionCheck {
	var capPtr *store.Jam
	if m != nil && m.store != nil {
		if capID := captainIDForJam(jam); capID != "" && capID != jam.ID {
			if capJam, ok := m.store.GetJam(capID); ok {
				capPtr = &capJam
			}
		}
	}
	return buildWorkspaceVersionChecksFromSnapshot(jam, capPtr)
}

func buildWorkspaceVersionChecksFromSnapshot(jam store.Jam, capJam *store.Jam) []store.JamVersionCheck {
	checks := []store.JamVersionCheck{
		{
			JamID:                    jam.ID,
			ExpectedWorkspaceVersion: jam.WorkspaceVersion,
			CheckWorkspaceVersion:    true,
		},
	}
	if capJam != nil && capJam.ID != "" && capJam.ID != jam.ID {
		checks = append(checks, store.JamVersionCheck{
			JamID:                    capJam.ID,
			ExpectedWorkspaceVersion: capJam.WorkspaceVersion,
			CheckWorkspaceVersion:    true,
		})
	}
	return checks
}

func buildPermissionVersionChecks(jam store.Jam, capJam *store.Jam) []store.JamVersionCheck {
	checks := []store.JamVersionCheck{
		{
			JamID:                    jam.ID,
			ExpectedConfigVersion:    jam.ConfigVersion,
			CheckConfigVersion:       true,
			ExpectedWorkspaceVersion: jam.WorkspaceVersion,
			CheckWorkspaceVersion:    true,
		},
	}
	if capJam != nil && capJam.ID != "" && capJam.ID != jam.ID {
		checks = append(checks, store.JamVersionCheck{
			JamID:                    capJam.ID,
			ExpectedConfigVersion:    capJam.ConfigVersion,
			CheckConfigVersion:       true,
			ExpectedWorkspaceVersion: capJam.WorkspaceVersion,
			CheckWorkspaceVersion:    true,
		})
	}
	return checks
}

func extractWorkspaceOnlyChecks(checks []store.JamVersionCheck) []store.JamVersionCheck {
	if len(checks) == 0 {
		return nil
	}
	out := make([]store.JamVersionCheck, 0, len(checks))
	for _, chk := range checks {
		if !chk.CheckWorkspaceVersion {
			continue
		}
		out = append(out, store.JamVersionCheck{
			JamID:                    chk.JamID,
			ExpectedWorkspaceVersion: chk.ExpectedWorkspaceVersion,
			CheckWorkspaceVersion:    true,
		})
	}
	return out
}

func (m *ACPManager) approvePendingMatchesIfVersions(jamID, toolKey, note string, versionChecks []store.JamVersionCheck) {
	if m == nil || jamID == "" {
		return
	}
	var curJam store.Jam
	hasCurJam := false
	var curAuthDirs []string
	var allChecks []store.JamVersionCheck
	if len(versionChecks) > 0 {
		allChecks = append(allChecks, versionChecks...)
	}
	if m.store != nil {
		if j, capJam, ok := m.store.GetJamAndCaptainSnapshot(jamID); ok {
			curJam = j
			hasCurJam = true
			curAuthDirs = m.resolveEffectiveAdditionalDirs(j)
			if toolKey != "" {
				allChecks = append(allChecks, buildPermissionVersionChecks(j, capJam)...)
			} else {
				allChecks = append(allChecks, buildWorkspaceVersionChecksFromSnapshot(j, capJam)...)
			}
		}
	}

	var resolvedAsks []store.PendingAsk
	m.mu.Lock()
	for id, p := range m.permissions {
		if p.jamID != jamID {
			continue
		}
		if toolKey != "" {
			if !p.allowSessionGrant || p.toolKey != toolKey {
				continue
			}
			eval := p.evalInput
			if hasCurJam {
				eval.Jam = curJam
				eval.AuthorizedDirs = curAuthDirs
				eval.IsRemote = isRemoteSSHJam(curJam)
			}
			if !canUseSessionToolGrant(eval) {
				continue
			}
		}
		optID := pickAutoAllowOptionID(p.options)
		cancelled := optID == ""
		ans := store.AskAnswer{
			OptionID: optID,
			Decision: "approve",
			Note:     note,
		}
		if cancelled {
			ans.Decision = "deny"
		}
		if m.store == nil {
			continue
		}
		if m.onBeforeApproveResolveAsk != nil {
			m.onBeforeApproveResolveAsk(jamID, p.askID)
		}
		var peerChecks []store.JamVersionCheck
		if toolKey != "" {
			peerChecks = p.versionChecks
		} else if len(p.workspaceChecks) > 0 {
			peerChecks = p.workspaceChecks
		} else {
			peerChecks = extractWorkspaceOnlyChecks(p.versionChecks)
		}
		itemChecks := allChecks
		if len(peerChecks) > 0 {
			itemChecks = make([]store.JamVersionCheck, 0, len(allChecks)+len(peerChecks))
			itemChecks = append(itemChecks, allChecks...)
			itemChecks = append(itemChecks, peerChecks...)
		}
		var (
			resolved store.PendingAsk
			err      error
		)
		if len(itemChecks) > 0 {
			resolved, err = m.store.ResolveAskIfJamVersions(p.askID, ans, itemChecks)
		} else {
			resolved, err = m.store.ResolveAsk(p.askID, ans)
		}
		if err != nil {
			if errors.Is(err, store.ErrStaleConfigVersion) {
				break
			}
			continue
		}
		delete(m.permissions, id)
		resolvedAsks = append(resolvedAsks, resolved)
		select {
		case p.respCh <- permissionDecision{
			optionID:      optID,
			cancelled:     cancelled,
			versionChecks: append([]store.JamVersionCheck(nil), itemChecks...),
		}:
		default:
		}
	}
	m.mu.Unlock()

	if len(resolvedAsks) == 0 {
		return
	}

	var (
		updatedJam store.Jam
		updOK      bool
	)
	if len(allChecks) > 0 {
		if uj, uErr := m.store.UpdateJamIfVersions(jamID, allChecks, func(j *store.Jam) error {
			if j.Status == store.JamStatusWaiting {
				j.Status = store.JamStatusWorking
			}
			j.FinalState = ""
			return nil
		}); uErr == nil {
			updatedJam = uj
			updOK = true
		}
	} else {
		updatedJam, updOK = m.store.UpdateJam(jamID, func(j *store.Jam) {
			if j.Status == store.JamStatusWaiting {
				j.Status = store.JamStatusWorking
			}
			j.FinalState = ""
		})
	}
	if updOK {
		var cards []store.ThreadCard
		if c, cOk := m.store.BuildThreadCard(updatedJam.ID); cOk {
			cards = append(cards, c)
		}
		if updatedJam.Role == store.RoleCrew && updatedJam.CaptainID != "" {
			if cc, ccOk := m.store.BuildThreadCard(updatedJam.CaptainID); ccOk {
				cards = append(cards, cc)
			}
		}
		if m.bus != nil {
			m.bus.BroadcastStatePatch(store.StatePatch{
				Asks:  resolvedAsks,
				Jams:  []store.Jam{updatedJam},
				Cards: cards,
			})
		}
	} else if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{Asks: resolvedAsks})
	}
	m.syncTaskbar()
}

// SetConfig updates a jam's ACP config option (mode, model, thought_level) and,
// if an active session exists, propagates it immediately to ACP via session/set_config_option.
// Even when no live session exists yet (lazy session), j.ConfigOptions[].CurrentValue is kept
// strictly in sync and broadcast so subsequent chat.send calls never revert to stale values.
// When switching model across engine boundaries (official ACP <-> custom Pi, or custom:A <-> custom:B),
// the live session is safely closed, AcpSessionID is cleared (preserving history), and the next turn
// automatically starts on the new engine with concise context rehydration.
var errStaleConfigRollback = errors.New("stale config rollback skipped")

// RecordDesiredConfigVersion updates an active runtime session's desiredConfigGen
// after an RPC caller updates jam config fields in store.
func (m *ACPManager) RecordDesiredConfigVersion(jamID string, version uint64) {
	if m == nil || version == 0 {
		return
	}
	m.mu.Lock()
	sess := m.sessions[jamID]
	m.mu.Unlock()
	if sess != nil && !sess.isClosed() {
		sess.recordDesiredConfigVersion(version)
	}
}

func (m *ACPManager) SetConfig(ctx context.Context, jamID, configID, value string) (store.Jam, error) {
	val := strings.TrimSpace(value)
	var (
		oldModel          string
		prevMode          string
		prevThought       string
		prevConfigOptions []store.ConfigOptionSnapshot
	)
	jam, updateErr := m.store.UpdateJamE(jamID, func(j *store.Jam) error {
		oldModel = j.Model
		prevMode = j.AcpMode
		prevThought = j.AcpThoughtLevel
		prevConfigOptions = cloneConfigOptionSnapshots(j.ConfigOptions)
		switch configID {
		case "mode":
			j.AcpMode = val
			j.ConfigVersion++
			syncConfigOptionsSnapshotValues(j)
		case "model":
			if store.IsCustomModelID(val) {
				j.Model = store.FormatCustomModelID(val)
			} else {
				family, tl := splitAndNormalizeModelThought(val, "")
				if tl != "" {
					j.Model = acp.JoinModelAndThought(family, tl)
					j.AcpThoughtLevel = tl
				} else if family != "" {
					normTL := normalizeThoughtLevel(j.AcpThoughtLevel)
					j.AcpThoughtLevel = normTL
					j.Model = acp.JoinModelAndThought(family, normTL)
				}
			}
			j.ConfigVersion++
			syncConfigOptionsSnapshotValues(j)
		case "thought_level":
			normTL := normalizeThoughtLevel(val)
			j.AcpThoughtLevel = normTL
			if !store.IsCustomModelID(j.Model) {
				family, _ := splitAndNormalizeModelThought(j.Model, "")
				if family != "" {
					j.Model = acp.JoinModelAndThought(family, normTL)
				}
			}
			j.ConfigVersion++
			syncConfigOptionsSnapshotValues(j)
		default:
			return fmt.Errorf("不支持的配置项: %s", configID)
		}
		return nil
	})
	if updateErr != nil {
		return store.Jam{}, updateErr
	}
	targetVersion := jam.ConfigVersion
	if configID == "mode" && shouldClearGrantsOnModeChange(prevMode, val) {
		m.clearPermissionGrants(jamID)
	}

	if configID == "model" && engineKeyForModel(oldModel) != engineKeyForModel(jam.Model) {
		if cleared, clearedOK := m.HandleCrossEngineModelChange(jamID); clearedOK {
			jam = cleared
		}
		m.emitJamAndCardPatch(jam)
		return jam, nil
	}

	m.mu.Lock()
	sess := m.sessions[jamID]
	m.mu.Unlock()
	wasActiveTurn := sess != nil && !sess.isClosed() && sess.sessionID != "" && sess.hasActiveTurn()

	isCurrentTargetVersion := func() bool {
		cur, okCur := m.store.GetJam(jamID)
		return okCur && cur.ConfigVersion == targetVersion
	}

	capChecks := []store.JamVersionCheck{{JamID: jamID, ExpectedConfigVersion: targetVersion}}
	if configID == "mode" && strings.EqualFold(val, "auto") && isCurrentTargetVersion() {
		if m.onBeforeSetConfigSideEffect != nil {
			m.onBeforeSetConfigSideEffect("before_captain_approve", jamID, val)
		}
		m.approvePendingMatchesIfVersions(jamID, "", "已切换至全自动模式自动放行", capChecks)
	}

	if sess != nil && !sess.isClosed() && sess.sessionID != "" {
		gen := sess.recordDesiredConfigVersion(targetVersion)
		if gen == 0 {
			gen = sess.bumpConfigGen()
		}
		if wasActiveTurn || sess.hasActiveTurn() {
			// During an active turn ACP stdio servers often queue SetConfigOption behind prompt completion;
			// HandlePermissionRequest enforces jam.AcpMode immediately, so sync ACP in background without 30s timeout.
			m.syncActiveTurnModeAsync(sess, jam, gen)
		} else {
			if err := m.syncSessionConfigs(ctx, sess, &jam, gen); err != nil {
				reverted, revertErr := m.store.UpdateJamE(jamID, func(j *store.Jam) error {
					if targetVersion > 0 && j.ConfigVersion != targetVersion {
						return errStaleConfigRollback
					}
					j.AcpMode = prevMode
					j.Model = oldModel
					j.AcpThoughtLevel = prevThought
					j.ConfigOptions = cloneConfigOptionSnapshots(prevConfigOptions)
					j.ConfigVersion++
					return nil
				})
				if revertErr == nil {
					sess.recordDesiredConfigVersion(reverted.ConfigVersion)
					m.emitJamAndCardPatch(reverted)
				}
				return store.Jam{}, err
			}
			if latest, ok := m.store.GetJam(jamID); ok {
				jam = latest
			}
		}
	}

	if isCurrentTargetVersion() {
		m.emitJamAndCardPatch(jam)
	}

	// When the user changes a Captain's permission mode, propagate it to active Crew under this Captain
	// so switching Captain to "auto" immediately takes effect for running/idle Crew too,
	// strictly stopping if a newer config change has superseded targetVersion.
	if configID == "mode" && jam.Role == store.RoleCaptain && val != "" && isCurrentTargetVersion() {
		if m.onBeforeSetConfigSideEffect != nil {
			m.onBeforeSetConfigSideEffect("before_crew_propagate", jamID, val)
		}
		for _, crew := range m.store.ListCrewByCaptain(jam.ID) {
			if !isCurrentTargetVersion() {
				break
			}
			if crew.Status == store.JamStatusArchived || crew.SettledAt != "" {
				continue
			}
			var prevCrewMode string
			updatedCrew, crewErr := m.store.UpdateJamIfVersions(crew.ID, capChecks, func(cj *store.Jam) error {
				prevCrewMode = cj.AcpMode
				cj.AcpMode = val
				cj.ConfigVersion++
				syncConfigOptionsSnapshotValues(cj)
				return nil
			})
			if crewErr != nil {
				if errors.Is(crewErr, store.ErrStaleConfigVersion) {
					break
				}
				continue
			}
			if shouldClearGrantsOnModeChange(prevCrewMode, val) {
				m.clearPermissionGrants(crew.ID)
			}
			crewTargetVer := updatedCrew.ConfigVersion
			crewAndCapChecks := []store.JamVersionCheck{
				{JamID: jam.ID, ExpectedConfigVersion: targetVersion},
				{JamID: crew.ID, ExpectedConfigVersion: crewTargetVer},
			}
			m.mu.Lock()
			crewSess := m.sessions[crew.ID]
			m.mu.Unlock()
			crewWasActive := crewSess != nil && !crewSess.isClosed() && crewSess.sessionID != "" && crewSess.hasActiveTurn()
			if strings.EqualFold(val, "auto") && isCurrentTargetVersion() {
				m.approvePendingMatchesIfVersions(crew.ID, "", "船长已切换至全自动模式自动放行", crewAndCapChecks)
			}
			if crewSess != nil && !crewSess.isClosed() && crewSess.sessionID != "" {
				crewGen := crewSess.recordDesiredConfigVersion(crewTargetVer)
				if crewGen == 0 {
					crewGen = crewSess.bumpConfigGen()
				}
				if crewWasActive || crewSess.hasActiveTurn() {
					m.syncActiveTurnModeAsync(crewSess, updatedCrew, crewGen)
				} else {
					_ = m.syncSessionConfigs(ctx, crewSess, &updatedCrew, crewGen)
					if latestCrew, ok2 := m.store.GetJam(crew.ID); ok2 {
						updatedCrew = latestCrew
					}
				}
			}
			if latestCrew, ok2 := m.store.GetJam(crew.ID); ok2 && latestCrew.ConfigVersion == crewTargetVer {
				m.emitJamAndCardPatch(latestCrew)
			}
		}
	}

	if latest, ok := m.store.GetJam(jamID); ok {
		jam = latest
	}
	return jam, nil
}

func (m *ACPManager) syncActiveTurnModeAsync(sess *jamSession, jam store.Jam, gen uint64) {
	if sess == nil {
		return
	}
	go func() {
		syncCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := m.syncSessionConfigs(syncCtx, sess, &jam, gen); err != nil {
			sess.mu.Lock()
			isLatest := sess.desiredConfigGen == gen
			if isLatest {
				sess.appliedMode = ""
				sess.modeExplicitlySynced = false
			}
			sess.mu.Unlock()
		}
		if sess.currentConfigGen() == gen {
			if latest, ok := m.store.GetJam(jam.ID); ok {
				m.emitJamAndCardPatch(latest)
			}
		}
	}()
}

// ResolvePermission delivers the user's permission response back to the blocked ACP request.
func (m *ACPManager) ResolvePermission(askID string, ans store.AskAnswer) bool {
	m.mu.Lock()
	pending, ok := m.permissions[askID]
	if ok {
		delete(m.permissions, askID)
	}
	m.mu.Unlock()
	if !ok {
		return false
	}

	optionID, cancelled, grantSession, _, normErr := normalizePermissionAnswer(ans, pending.options, pending.allowSessionGrant)
	if normErr != nil {
		optionID = ""
		cancelled = true
		grantSession = false
	}
	alwaysGranted := grantSession && pending.toolKey != ""
	checksToVerify := append([]store.JamVersionCheck(nil), pending.versionChecks...)
	if alwaysGranted && m.store != nil {
		curJam, curCapJam, jamOK := m.store.GetJamAndCaptainSnapshot(pending.jamID)
		if !jamOK {
			alwaysGranted = false
		} else {
			eval := pending.evalInput
			eval.Jam = curJam
			eval.AuthorizedDirs = m.resolveEffectiveAdditionalDirs(curJam)
			eval.IsRemote = isRemoteSSHJam(curJam)
			if !canUseSessionToolGrant(eval) {
				alwaysGranted = false
			} else if len(checksToVerify) == 0 {
				checksToVerify = buildPermissionVersionChecks(curJam, curCapJam)
			}
		}
	}
	if alwaysGranted && m.onBeforeResolvePermissionGrant != nil {
		m.onBeforeResolvePermissionGrant(pending.jamID, askID)
	}
	decision := permissionDecision{
		optionID:      optionID,
		cancelled:     cancelled,
		versionChecks: append([]store.JamVersionCheck(nil), checksToVerify...),
	}
	delivered := false
	if !cancelled && (alwaysGranted || len(checksToVerify) > 0) {
		m.mu.Lock()
		stale := m.shutting.Load() || (alwaysGranted && m.sessionGen[pending.jamID] != pending.sessionGen)
		if !stale {
			recordAndDeliver := func() {
				if alwaysGranted {
					if m.permissionGrants == nil {
						m.permissionGrants = make(map[string]map[string]bool)
					}
					set := m.permissionGrants[pending.jamID]
					if set == nil {
						set = make(map[string]bool)
						m.permissionGrants[pending.jamID] = set
					}
					set[pending.toolKey] = true
				}
				select {
				case pending.respCh <- decision:
				default:
				}
				delivered = true
			}
			if m.store != nil && len(checksToVerify) > 0 {
				if err := m.store.WithReadLockIfVersions(checksToVerify, recordAndDeliver); err != nil {
					stale = true
				}
			} else {
				recordAndDeliver()
			}
		}
		if stale {
			alwaysGranted = false
			optionID = ""
			cancelled = true
		}
		m.mu.Unlock()
	}
	if !delivered {
		select {
		case pending.respCh <- permissionDecision{
			optionID:      optionID,
			cancelled:     cancelled,
			versionChecks: append([]store.JamVersionCheck(nil), checksToVerify...),
		}:
		default:
		}
	}

	if alwaysGranted {
		m.approvePendingMatchesIfVersions(pending.jamID, pending.toolKey, "已记住本会话同类工具始终允许", checksToVerify)
	}
	return true
}

// DismissPermission cancels a blocked ACP permission request.
func (m *ACPManager) DismissPermission(askID string) bool {
	m.mu.Lock()
	pending, ok := m.permissions[askID]
	if ok {
		delete(m.permissions, askID)
	}
	m.mu.Unlock()
	if !ok {
		return false
	}
	select {
	case pending.respCh <- permissionDecision{cancelled: true}:
	default:
	}
	return true
}

// InvalidateSession closes any active ACP client for jamID (calling session/close first).
func (m *ACPManager) InvalidateSession(jamID string) {
	m.cancelPendingPermissionsForJam(jamID)

	m.mu.Lock()
	m.sessionGen[jamID]++
	if m.permissionGrants != nil {
		delete(m.permissionGrants, jamID)
	}
	if ens := m.ensuring[jamID]; ens != nil && ens.cancel != nil {
		ens.cancel()
	}
	sess := m.sessions[jamID]
	if sess != nil {
		delete(m.sessions, jamID)
	}
	m.mu.Unlock()

	if sess != nil {
		sess.closeWithSessionClose()
	}
}

// Shutdown cancels all waiting permissions, wake timers, idle timers, and in-flight turns,
// waits for active RunPrompt goroutines to persist their state (within timeout), closes every
// ACP session via session/close + Close(), and sweeps any lingering working state so zero zombies remain.
func (m *ACPManager) Shutdown() {
	m.mu.Lock()
	m.shutting.Store(true)
	queues := make([]*jamQueue, 0, len(m.queues))
	for _, q := range m.queues {
		queues = append(queues, q)
	}
	for id, buf := range m.wakeBuffers {
		if buf != nil && buf.timer != nil {
			buf.timer.Stop()
		}
		delete(m.wakeBuffers, id)
	}
	if m.autoWakeStreak != nil {
		clear(m.autoWakeStreak)
	}
	ensCalls := make([]*ensureCall, 0, len(m.ensuring))
	for _, ens := range m.ensuring {
		ensCalls = append(ensCalls, ens)
	}
	turnCancels := make([]*inFlightTurnCancel, 0, len(m.turnCancels))
	for id, tc := range m.turnCancels {
		turnCancels = append(turnCancels, tc)
		delete(m.turnCancels, id)
	}
	perms := make([]*pendingPermission, 0, len(m.permissions))
	for id, p := range m.permissions {
		perms = append(perms, p)
		delete(m.permissions, id)
	}
	if m.permissionGrants != nil {
		clear(m.permissionGrants)
	}
	sessions := make([]*jamSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		sessions = append(sessions, s)
	}
	m.mu.Unlock()

	// 1. Stop accepting or starting queued items & cancel any in-flight turns / session connects.
	for _, tc := range turnCancels {
		if tc != nil && tc.cancel != nil {
			tc.cancel()
		}
	}
	for _, ens := range ensCalls {
		if ens != nil && ens.cancel != nil {
			ens.cancel()
		}
	}
	for _, q := range queues {
		q.mu.Lock()
		q.closed = true
		q.items = nil
		q.mu.Unlock()
	}

	// 2. Unblock all pending permission waits.
	for _, p := range perms {
		_, _ = m.store.DismissAsk(p.askID, "服务关闭自动取消")
		select {
		case p.respCh <- permissionDecision{cancelled: true}:
		default:
		}
	}

	// 3. Cancel active turns so in-flight PromptBlocks exit cleanly and flush persistence.
	for _, s := range sessions {
		s.stopIdleTimer()
		s.cancelActiveTurn()
	}

	// 4. Wait for in-flight turn goroutines to finish persisting (bounded timeout).
	doneCh := make(chan struct{})
	go func() {
		m.activeWG.Wait()
		close(doneCh)
	}()
	select {
	case <-doneCh:
	case <-time.After(shutdownDrainTimeout):
	}

	// Zero-zombie sweep in store BEFORE closing slow stdio processes so bounded host exit never leaves stuck working/running state.
	for _, j := range m.store.ListJams() {
		if j.Status == store.JamStatusWorking {
			_, _ = m.store.UpdateJam(j.ID, func(cur *store.Jam) {
				if cur.Status == store.JamStatusWorking {
					cur.Status = store.JamStatusIdle
					cur.ActiveRunStartedAt = ""
				}
			})
		}
	}
	for _, wt := range m.store.ListWorktrees() {
		if wt.ReviewStatus == store.WorktreeReviewRunning {
			_, _ = m.store.UpdateWorktreeReview(wt.ID, store.WorktreeReviewNone, "", "服务退出时独立审查中断，请重新发起审查")
		}
	}

	// 5. Close all active sessions concurrently so parallel shutdown fits within host drain budget.
	m.mu.Lock()
	remaining := make([]*jamSession, 0, len(m.sessions))
	for id, s := range m.sessions {
		remaining = append(remaining, s)
		delete(m.sessions, id)
	}
	m.mu.Unlock()

	seen := make(map[*jamSession]bool, len(sessions)+len(remaining))
	var closeWG sync.WaitGroup
	for _, s := range append(sessions, remaining...) {
		if s == nil || seen[s] {
			continue
		}
		seen[s] = true
		closeWG.Add(1)
		go func(sess *jamSession) {
			defer closeWG.Done()
			sess.closeWithSessionClose()
		}(s)
	}
	closeWG.Wait()

	if m.piHost != nil {
		_ = m.piHost.Close()
	}

	m.syncTaskbar()
}

func (m *ACPManager) resetRunningWorktreeReview(wtID, expectedCrewID, reason string) (store.WorktreeRecord, bool) {
	id := strings.TrimSpace(wtID)
	if id == "" || m == nil || m.store == nil {
		return store.WorktreeRecord{}, false
	}
	wt, ok := m.store.GetWorktree(id)
	if !ok || wt.ReviewStatus != store.WorktreeReviewRunning {
		return store.WorktreeRecord{}, false
	}
	curCrew := strings.TrimSpace(wt.ReviewCrewID)
	expCrew := strings.TrimSpace(expectedCrewID)
	if expCrew != "" && curCrew != "" && curCrew != expCrew {
		return store.WorktreeRecord{}, false
	}
	updated, err := m.store.UpdateWorktreeReview(id, store.WorktreeReviewNone, "", compactSummary(reason, 240))
	if err != nil {
		return store.WorktreeRecord{}, false
	}
	return updated, true
}

func (m *ACPManager) finalizeWorktreeReviewIfNeeded(crew store.Jam, outcome, summary string) {
	wtID := strings.TrimSpace(crew.ReviewTargetWorktreeID)
	if wtID == "" {
		return
	}
	wt, ok := m.store.GetWorktree(wtID)
	if !ok {
		return
	}
	// Ownership check: stale/superseded reviewer turns must never overwrite a newer active or finalized review.
	if curCrew := strings.TrimSpace(wt.ReviewCrewID); curCrew != "" && curCrew != crew.ID {
		return
	}
	// Preserve explicit final verdict already set by report_to_captain(reviewVerdict=...).
	if wt.ReviewStatus == store.WorktreeReviewPassed || wt.ReviewStatus == store.WorktreeReviewIssues {
		return
	}
	if outcome == "aborted" {
		if updatedWT, reset := m.resetRunningWorktreeReview(wtID, crew.ID, "独立审查已手动中止，请重新发起审查"); reset && m.bus != nil {
			m.bus.BroadcastStatePatch(store.StatePatch{
				Worktrees: []store.WorktreeRecord{updatedWT},
			})
		}
		return
	}

	verdict := store.WorktreeReviewIssues
	revSummary := strings.TrimSpace(summary)
	if outcome == "launch_error" {
		verdict = store.WorktreeReviewIssues
		if revSummary == "" {
			revSummary = "独立审查启动失败，请检查运行环境后重新发起审查"
		} else {
			revSummary = "独立审查启动失败：" + revSummary
		}
	} else if outcome == "error" {
		verdict = store.WorktreeReviewIssues
		if revSummary == "" {
			revSummary = "独立审查执行异常"
		} else {
			revSummary = "独立审查执行异常：" + revSummary
		}
	} else {
		fullText := strings.TrimSpace(m.latestAssistantText(crew.ID))
		if fullText == "" && revSummary == "" {
			verdict = store.WorktreeReviewIssues
			revSummary = "独立审查未输出有效结论（空响应），已阻断自动放行"
		} else {
			verdict = inferReviewVerdict(fullText, revSummary)
			if revSummary == "" {
				if verdict == store.WorktreeReviewPassed {
					revSummary = "独立审查通过"
				} else {
					revSummary = "独立审查发现待修复问题"
				}
			}
		}
	}

	updatedWT, err := m.store.UpdateWorktreeReview(wtID, verdict, crew.ID, compactSummary(revSummary, 240))
	if err != nil {
		return
	}
	if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{
			Worktrees: []store.WorktreeRecord{updatedWT},
		})
	}
}

func (m *ACPManager) latestAssistantText(jamID string) string {
	events := m.store.ListEvents(jamID, 8)
	for i := len(events) - 1; i >= 0; i-- {
		if events[i].Type != "assistant" {
			continue
		}
		if pm, ok := events[i].Payload.(map[string]any); ok {
			return strings.TrimSpace(extractAssistantPayloadSummary(pm))
		}
		return ""
	}
	return ""
}

func inferReviewVerdict(fullText, summary string) string {
	combined := strings.TrimSpace(fullText)
	if combined == "" {
		combined = strings.TrimSpace(summary)
	}
	if combined == "" {
		return store.WorktreeReviewIssues
	}

	upper := strings.ToUpper(combined)

	// Priority 1: explicit structured verdict markers (if both appear in quoted guidance, the last marker wins).
	lastIssuePos := -1
	for _, marker := range []string{
		"[VERDICT: ISSUES]",
		"[VERDICT:ISSUES]",
		"[VERDICT: FAIL]",
		"[VERDICT:FAIL]",
		"[VERDICT: FAILED]",
		"[VERDICT:FAILED]",
		"[VERDICT: REJECT]",
		"VERDICT: ISSUES",
	} {
		if idx := strings.LastIndex(upper, marker); idx > lastIssuePos {
			lastIssuePos = idx
		}
	}
	lastPassPos := -1
	for _, marker := range []string{
		"[VERDICT: PASSED]",
		"[VERDICT:PASSED]",
		"[VERDICT: PASS]",
		"[VERDICT:PASS]",
		"[VERDICT: APPROVED]",
		"[VERDICT:APPROVED]",
		"VERDICT: PASSED",
	} {
		if idx := strings.LastIndex(upper, marker); idx > lastPassPos {
			lastPassPos = idx
		}
	}
	if lastIssuePos >= 0 || lastPassPos >= 0 {
		if lastIssuePos > lastPassPos {
			return store.WorktreeReviewIssues
		}
		return store.WorktreeReviewPassed
	}

	// Priority 2: natural-language blocking issue indicators vs clearance phrases.
	lower := strings.ToLower(combined)
	for _, neg := range []string{
		"审查未通过",
		"审查不通过",
		"不建议合并",
		"阻断合并",
		"发现以下问题",
		"存在严重问题",
		"存在阻塞",
		"阻塞问题",
		"必须修复",
		"需要修复",
		"安全漏洞",
		"blocking issue",
		"critical issue",
		"must fix",
		"changes requested",
		"issues found",
		"do not merge",
	} {
		if strings.Contains(lower, neg) {
			// Guard against explicit negation like "未发现严重问题" / "无阻塞问题" / "no blocking issue".
			if strings.Contains(lower, "未"+neg) || strings.Contains(lower, "无"+neg) || strings.Contains(lower, "没有"+neg) || strings.Contains(lower, "no "+neg) {
				continue
			}
			return store.WorktreeReviewIssues
		}
	}
	return store.WorktreeReviewPassed
}

func (m *ACPManager) scheduleCrewIdleHibernate(jamID string, jam store.Jam, sess *jamSession) {
	if sess == nil || m.isShuttingDown() {
		return
	}
	after := m.getCrewIdleHibernateAfterForJam(jam)
	sess.mu.Lock()
	if sess.closed || sess.activeTurn != nil {
		sess.mu.Unlock()
		return
	}
	if sess.idleTimer != nil {
		sess.idleTimer.Stop()
	}
	sess.idleTimer = time.AfterFunc(after, func() {
		m.hibernateIdleCrewSession(jamID, sess)
	})
	sess.mu.Unlock()
}

func (m *ACPManager) hibernateIdleCrewSession(jamID string, target *jamSession) {
	if target == nil || m.isShuttingDown() {
		return
	}
	jam, exists := m.store.GetJam(jamID)
	if !exists || jam.Role != store.RoleCrew {
		return
	}
	if len(m.store.ListAsks(jamID, store.AskStatusLive)) > 0 {
		return
	}

	m.mu.Lock()
	q := m.queues[jamID]
	current := m.sessions[jamID]
	if current != target {
		m.mu.Unlock()
		return
	}
	if q != nil {
		q.mu.Lock()
		busy := q.running || len(q.items) > 0
		q.mu.Unlock()
		if busy {
			m.mu.Unlock()
			return
		}
	}
	target.mu.Lock()
	if target.closed || target.activeTurn != nil {
		target.mu.Unlock()
		m.mu.Unlock()
		return
	}
	target.idleTimer = nil
	target.mu.Unlock()

	delete(m.sessions, jamID)
	m.mu.Unlock()

	// Close ACP subprocess cleanly while preserving jam.AcpSessionID in store for seamless resume!
	target.closeWithSessionClose()
}

func (m *ACPManager) applyQueuedPromptConfig(turnCtx context.Context, jamID string, jam *store.Jam, req PromptRequest) error {
	if m == nil || m.store == nil || jam == nil {
		return nil
	}
	if turnCtx != nil && turnCtx.Err() != nil {
		return turnCtx.Err()
	}
	if strings.TrimSpace(req.Model) == "" && strings.TrimSpace(req.AcpThoughtLevel) == "" && strings.TrimSpace(req.AcpMode) == "" {
		return nil
	}
	configChanged := false
	crossEngine := false
	updatedJam, err := m.store.UpdateJamE(jamID, func(j *store.Jam) error {
		prevModel := j.Model
		if applyJamConfigSelectionLocked(j, req.Model, req.AcpThoughtLevel, req.AcpMode) {
			configChanged = true
			if strings.TrimSpace(req.Model) != "" && engineKeyForModel(prevModel) != engineKeyForModel(j.Model) {
				crossEngine = true
				j.AcpSessionID = ""
				j.ConfigOptions = []store.ConfigOptionSnapshot{}
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	if !configChanged {
		return nil
	}
	m.RecordDesiredConfigVersion(jamID, updatedJam.ConfigVersion)
	if crossEngine {
		m.InvalidateSession(jamID)
		m.markRehydrateNextSession(jamID)
	}
	*jam = updatedJam
	m.emitJamAndCardPatch(updatedJam)
	return nil
}

// RecoverPendingQueues restores persisted PendingQueue (and any unsubmitted InFlightQueueItem) from state.json
// across restarts and kicks off serial drain workers with queueItemId dedupe on user message emission.
// Items whose DispatchState shows they had already begun/completed wire dispatch are NOT replayed automatically;
// instead they emit a timeline interruption notice and clear InFlightQueueItem.
func (m *ACPManager) RecoverPendingQueues() {
	if m == nil || m.store == nil || m.isShuttingDown() {
		return
	}
	for _, j := range m.store.ListJams() {
		if j.InFlightQueueItem == nil && len(j.PendingQueue) == 0 {
			continue
		}
		if j.Role == store.RoleCaptain {
			if capMeta, ok := m.store.GetCaptain(j.ID); ok && capMeta.Paused {
				continue
			}
		}
		if strings.TrimSpace(j.WorktreeID) != "" {
			wt, ok := m.store.GetWorktree(j.WorktreeID)
			if !ok || strings.TrimSpace(wt.PendingOp) != "" {
				continue
			}
		}
		combined := make([]store.PendingQueueItem, 0, len(j.PendingQueue)+1)
		seenIDs := make(map[string]bool)
		appendUnique := func(pq store.PendingQueueItem) {
			trimmedID := strings.TrimSpace(pq.ID)
			if trimmedID != "" {
				if seenIDs[trimmedID] {
					return
				}
				seenIDs[trimmedID] = true
			}
			combined = append(combined, pq)
		}
		skippedDispatchedInFlight := false
		if j.InFlightQueueItem != nil {
			if ds := strings.TrimSpace(j.InFlightQueueItem.DispatchState); ds != "" {
				skippedDispatchedInFlight = true
				itemID := j.InFlightQueueItem.ID
				summary := fmt.Sprintf("上次异常中断时消息已进入发送阶段（%s），为避免重复执行未自动重发：%s", ds, compactSummary(j.InFlightQueueItem.Text, 80))
				_ = m.store.ClearJamInFlightQueueItem(j.ID, itemID)
				ev, evErr := m.store.AppendEvent(j.ID, "notification", map[string]any{
					"key":     "queue.interrupted",
					"summary": summary,
					"data": map[string]any{
						"queueItemId":   itemID,
						"dispatchState": ds,
					},
				})
				if evErr == nil && m.bus != nil {
					m.bus.BroadcastEvent(ev)
				}
			} else {
				appendUnique(*j.InFlightQueueItem)
			}
		}
		for _, pq := range j.PendingQueue {
			appendUnique(pq)
		}
		recovered := make([]queuedPromptItem, 0, len(combined))
		for _, pq := range combined {
			if strings.TrimSpace(pq.Text) == "" && len(pq.Attachments) == 0 {
				continue
			}
			itemID := strings.TrimSpace(pq.ID)
			if itemID == "" {
				itemID = "qitem_" + randomHexID(8)
			}
			createdAt := strings.TrimSpace(pq.CreatedAt)
			if createdAt == "" {
				createdAt = time.Now().UTC().Format(time.RFC3339Nano)
			}
			delivery := strings.ToLower(strings.TrimSpace(pq.Delivery))
			if delivery != "interrupt" {
				delivery = "queue"
			}
			var atts []store.QueueAttachment
			if len(pq.Attachments) > 0 {
				atts = make([]store.QueueAttachment, len(pq.Attachments))
				copy(atts, pq.Attachments)
			}
			var blocks []acp.ContentBlock
			if len(atts) > 0 {
				if built, buildErr := buildPromptBlocksWithPolicy(context.Background(), m.store, pq.Text, fromStoreQueueAttachments(atts)); buildErr == nil {
					blocks = built
				}
			} else if strings.TrimSpace(pq.Text) != "" {
				blocks = []acp.ContentBlock{{Type: "text", Text: pq.Text}}
			}
			recovered = append(recovered, queuedPromptItem{
				id:        itemID,
				createdAt: createdAt,
				emitted:   false,
				req: PromptRequest{
					Text:            pq.Text,
					Blocks:          blocks,
					Attachments:     atts,
					Delivery:        delivery,
					EmitUserMessage: !pq.SkipEmitUserMessage,
					Model:           pq.Model,
					AcpThoughtLevel: pq.AcpThoughtLevel,
					AcpMode:         pq.AcpMode,
				},
			})
		}
		if len(recovered) == 0 {
			if skippedDispatchedInFlight && (j.Status == store.JamStatusWorking || j.Status == store.JamStatusWaiting) {
				if idleJam, updOK := m.store.UpdateJam(j.ID, func(uj *store.Jam) {
					uj.Status = store.JamStatusIdle
					uj.FinalState = "aborted"
					uj.ActiveRunStartedAt = ""
					uj.UpdatedAt = nowISO()
				}); updOK {
					m.emitJamAndCardPatch(idleJam)
				}
			}
			continue
		}
		q, qErr := m.getOrCreateQueue(j.ID)
		if qErr != nil || q == nil {
			continue
		}
		q.syncMu.Lock()
		if m.isJamWorktreeLocked(j.ID) {
			q.syncMu.Unlock()
			continue
		}
		q.mu.Lock()
		if !q.closed && !q.running && len(q.items) == 0 && !m.isShuttingDown() {
			q.items = recovered
			q.enqueueGen++
			q.running = true
			q.mu.Unlock()
			m.markJamWorking(j.ID, false, true)
			m.activeWG.Add(1)
			go m.drainJamQueue(j.ID, q)
		} else {
			q.mu.Unlock()
		}
		q.syncMu.Unlock()
	}
}

func (m *ACPManager) dismissClaimedPermissions(matching []*pendingPermission, reason string) {
	if len(matching) == 0 {
		return
	}
	for _, p := range matching {
		if dismissed, err := m.store.DismissAsk(p.askID, reason); err == nil && m.bus != nil {
			m.bus.BroadcastStatePatch(store.StatePatch{
				Asks: []store.PendingAsk{dismissed},
			})
		}
		select {
		case p.respCh <- permissionDecision{cancelled: true}:
		default:
		}
	}
	m.syncTaskbar()
}

func (m *ACPManager) cancelPendingPermissionsForJam(jamID string) {
	m.mu.Lock()
	var matching []*pendingPermission
	for id, p := range m.permissions {
		if p.jamID == jamID {
			matching = append(matching, p)
			delete(m.permissions, id)
		}
	}
	m.mu.Unlock()
	m.dismissClaimedPermissions(matching, "回合已中止")
}

func (m *ACPManager) ensureSession(ctx context.Context, jam store.Jam) (*jamSession, error) {
	// Singleflight per jamID: prevent duplicate subprocess launches on concurrent calls.
	for {
		if latest, ok := m.store.GetJam(jam.ID); ok {
			jam = latest
		}
		if err := m.validateIsolatedWorktreeReady(jam); err != nil {
			return nil, err
		}
		cwd := m.resolveJamCwd(jam)
		if strings.TrimSpace(cwd) == "" {
			return nil, fmt.Errorf("%w: 会话隔离工作目录不可用，已阻止启动会话", ErrWorktreeBusy)
		}
		wantEngine := engineKeyForModel(jam.Model)
		wantWorkspaceVer := jam.WorkspaceVersion
		wantWorkspaceSig := m.effectiveWorkspaceSignature(jam)

		m.mu.Lock()
		if m.shutting.Load() {
			m.mu.Unlock()
			return nil, errors.New("服务正在关闭")
		}
		if m.worktreeLocks[jam.ID] != "" {
			m.mu.Unlock()
			return nil, ErrWorktreeBusy
		}
		if existing := m.sessions[jam.ID]; existing != nil && !existing.isClosed() &&
			existing.workspaceVersion == wantWorkspaceVer &&
			existing.workspaceSig == wantWorkspaceSig &&
			strings.EqualFold(existing.cwd, cwd) &&
			existing.engineKey == wantEngine {
			m.mu.Unlock()
			return existing, nil
		}
		if inflight, ok := m.ensuring[jam.ID]; ok {
			m.mu.Unlock()
			select {
			case <-inflight.done:
				if inflight.err != nil {
					return nil, inflight.err
				}
				latestVer := wantWorkspaceVer
				latestSig := wantWorkspaceSig
				latestCwd := cwd
				latestEngine := wantEngine
				if latest, ok2 := m.store.GetJam(jam.ID); ok2 {
					latestVer = latest.WorkspaceVersion
					latestSig = m.effectiveWorkspaceSignature(latest)
					latestCwd = m.resolveJamCwd(latest)
					latestEngine = engineKeyForModel(latest.Model)
				}
				if m.isJamWorktreeLocked(jam.ID) {
					return nil, ErrWorktreeBusy
				}
				if inflight.sess != nil && !inflight.sess.isClosed() &&
					inflight.sess.workspaceVersion == latestVer &&
					inflight.sess.workspaceSig == latestSig &&
					strings.EqualFold(inflight.sess.cwd, latestCwd) &&
					inflight.sess.engineKey == latestEngine {
					return inflight.sess, nil
				}
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}

		var stale *jamSession
		if existing := m.sessions[jam.ID]; existing != nil {
			stale = existing
			delete(m.sessions, jam.ID)
		}
		connectCtx, connectCancel := context.WithCancel(ctx)
		call := &ensureCall{
			done:   make(chan struct{}),
			cancel: connectCancel,
		}
		m.ensuring[jam.ID] = call
		startGen := m.sessionGen[jam.ID]
		m.mu.Unlock()

		if stale != nil {
			engineChanged := stale.engineKey != "" && stale.engineKey != wantEngine
			workspaceChanged := stale.workspaceVersion != wantWorkspaceVer ||
				(stale.workspaceSig != "" && stale.workspaceSig != wantWorkspaceSig) ||
				!strings.EqualFold(stale.cwd, cwd)
			if engineChanged || workspaceChanged {
				hadAcpSession := strings.TrimSpace(jam.AcpSessionID) != ""
				if cleared, ok := m.store.UpdateJam(jam.ID, func(j *store.Jam) {
					if j.AcpSessionID != "" {
						hadAcpSession = true
					}
					j.AcpSessionID = ""
				}); ok {
					jam = cleared
				} else {
					jam.AcpSessionID = ""
				}
				if engineChanged || hadAcpSession {
					m.markRehydrateNextSession(jam.ID)
				}
			}
			stale.closeWithSessionClose()
		}

		sess, err := m.startSession(connectCtx, jam, cwd, startGen)
		connectCancel()

		m.mu.Lock()
		call.sess = sess
		call.err = err
		delete(m.ensuring, jam.ID)
		close(call.done)
		m.mu.Unlock()
		return sess, err
	}
}

func flushClientUpdates(ctx context.Context, client ACPClient) {
	if client == nil {
		return
	}
	flusher, ok := client.(acpFlushableClient)
	if !ok {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	flushCtx, cancel := context.WithTimeout(ctx, flushUpdatesTimeout)
	defer cancel()
	_ = flusher.FlushUpdates(flushCtx)
}

func isRemoteSSHJam(jam store.Jam) bool {
	return strings.EqualFold(strings.TrimSpace(jam.ExecutionTarget), store.ExecTargetRemoteSSH)
}

func (m *ACPManager) createClientForJam(jam store.Jam, opts acp.ClientOptions) (ACPClient, error) {
	if store.IsCustomModelID(jam.Model) {
		settings := m.store.GetSettings()
		cm, found := store.FindCustomModel(settings, jam.Model)
		if !found {
			return nil, fmt.Errorf("未找到自定义模型配置（%s），请前往「设置 → 自定义模型」检查或重新添加后再试", jam.Model)
		}
		if !cm.Enabled {
			label := firstNonEmptyString(cm.Name, cm.ModelID, cm.ID)
			return nil, fmt.Errorf("自定义模型「%s」（%s）尚未启用，请前往「设置 → 自定义模型」启用后再试", label, jam.Model)
		}
		cfg := piagent.Config{
			ID:               cm.ID,
			Name:             cm.Name,
			Protocol:         cm.Protocol,
			BaseURL:          cm.BaseURL,
			APIKey:           cm.APIKey,
			ModelID:          cm.ModelID,
			ContextWindow:    cm.ContextWindow,
			SupportsThinking: cm.SupportsThinking,
			SessionsDir:      filepath.Join(m.store.DataDir(), "pi-sessions"),
		}
		return piagent.NewClientWithHost(cfg, opts, m.piHost), nil
	}
	return m.factory.NewClient(opts)
}

func (m *ACPManager) startSession(ctx context.Context, jam store.Jam, cwd string, startGen uint64) (*jamSession, error) {
	isCustom := store.IsCustomModelID(jam.Model)
	engineKey := engineKeyForModel(jam.Model)
	startWorkspaceVersion := jam.WorkspaceVersion
	startWorkspacePath := jam.WorkspacePath
	startWorkspaceSig := m.effectiveWorkspaceSignature(jam)
	clientOpts := acp.ClientOptions{}
	var settings store.AppSettings
	if !isCustom {
		settings = m.store.GetSettings()
		clientOpts.Sandbox = settings.AcpSandbox
		clientOpts.DisableTelemetry = settings.AcpDisableTelemetry
	}
	if !isCustom && isRemoteSSHJam(jam) {
		if settings.RemoteSSH == nil || !settings.RemoteSSH.Enabled || strings.TrimSpace(settings.RemoteSSH.Host) == "" {
			return nil, errors.New("云端 SSH 节点尚未配置或未启用，请先在「设置 → 云端 SSH 节点」中填写主机地址并启用后再启动远程船员")
		}
		validatedCfg, vErr := acp.ValidateRemoteSSHConfig(acp.RemoteSSHConfig{
			Host:             settings.RemoteSSH.Host,
			Port:             settings.RemoteSSH.Port,
			IdentityFile:     settings.RemoteSSH.IdentityFile,
			RemoteBin:        settings.RemoteSSH.RemoteBin,
			Sandbox:          settings.AcpSandbox,
			DisableTelemetry: settings.AcpDisableTelemetry,
		})
		if vErr != nil {
			return nil, fmt.Errorf("云端 SSH 节点配置无效：%w", vErr)
		}
		clientOpts.RemoteSSH = &validatedCfg
		if rw := strings.TrimSpace(settings.RemoteSSH.RemoteWorkspace); rw != "" {
			cwd = rw
		}
	}

	sess := &jamSession{
		jamID:            jam.ID,
		cwd:              cwd,
		workspaceVersion: startWorkspaceVersion,
		workspaceSig:     startWorkspaceSig,
		engineKey:        engineKey,
	}

	clientOpts.OnUpdate = func(sessionID string, update acp.SessionUpdate) {
		m.handleUpdate(sess, sessionID, update)
	}
	clientOpts.OnPermissionRequest = func(rawID json.RawMessage, req acp.PermissionRequest) {
		m.handlePermissionRequest(sess, rawID, req)
	}
	clientOpts.OnExit = func(exitErr error) {
		m.handleClientExit(sess, exitErr)
	}

	client, err := m.createClientForJam(jam, clientOpts)
	if err != nil {
		return nil, err
	}
	sess.client = client

	startTimeout := 30 * time.Second
	if isCustom {
		startTimeout = 45 * time.Second
	}
	startCtx, cancel := context.WithTimeout(ctx, startTimeout)
	defer cancel()

	if err := client.Start(startCtx); err != nil {
		_ = client.Close()
		return nil, err
	}

	initRes, err := client.Initialize(startCtx)
	if err != nil {
		_ = client.Close()
		if !isCustom {
			m.recordAuthErrorIfNeeded(err)
		}
		return nil, err
	}

	prevRt := m.store.GetRuntimeStatus()
	rt := prevRt
	if !isCustom {
		rt.AcpReady = true
		rt.AuthRequired = false
		rt.Error = ""
		rt.Transport = "acp-stdio"
		if initRes != nil {
			if rt.AcpVersion == "" && initRes.AgentInfo.Version != "" {
				rt.AcpVersion = initRes.AgentInfo.Version
			}
			if tier := acp.ExtractAntigravityTier(initRes.Meta); tier != "" {
				rt.AcpTier = tier
			}
		}
	}

	sessOpts := m.buildSessionOptions(jam, cwd)

	// Protect user's desired mode/model/thought from being overwritten by ACP's initial default
	// config_option_update notifications before FlushUpdates + syncSessionConfigs complete.
	sess.setSyncingConfig(true)
	defer sess.setSyncingConfig(false)

	var sessRes *acp.SessionNewResult
	wasResumed := false
	resumeFailedNeedsRehydrate := false

	prevSessionID := strings.TrimSpace(jam.AcpSessionID)
	if prevSessionID != "" {
		// Suppress replay persistence while ResumeSessionWithOptions (which may fall back to session/load)
		// replays historical tool_call_update / message notifications.
		sess.sessionID = prevSessionID
		sess.setReplaying(true)
		resumed, resErr := client.ResumeSessionWithOptions(startCtx, prevSessionID, sessOpts)
		flushClientUpdates(startCtx, client)
		sess.setReplaying(false)

		if resErr == nil && resumed != nil {
			sessRes = resumed
			wasResumed = true
		} else if !isCustom && acp.IsAuthRequiredError(resErr) {
			_ = client.Close()
			m.recordAuthErrorIfNeeded(resErr)
			return nil, resErr
		} else if errors.Is(resErr, context.Canceled) {
			_ = client.Close()
			return nil, resErr
		} else {
			// Non-auth resume failure: fall back to NewSessionWithOptions + inject rehydration summary!
			sess.sessionID = ""
			resumeFailedNeedsRehydrate = true
		}
	}

	if sessRes == nil {
		created, newErr := client.NewSessionWithOptions(startCtx, sessOpts)
		if newErr != nil {
			_ = client.Close()
			if !isCustom {
				m.recordAuthErrorIfNeeded(newErr)
			}
			return nil, newErr
		}
		sessRes = created
		sess.sessionID = sessRes.SessionID
		// Drain any initial unsolicited config_option_update (e.g., mode="default") BEFORE syncing configs!
		flushClientUpdates(startCtx, client)
	} else {
		sess.sessionID = sessRes.SessionID
	}
	seedSessionAppliedConfig(sess, sessRes.ConfigOptions)
	if wasResumed && len(sessRes.ConfigOptions) == 0 {
		// Real antigravity.exe resets mode/model/thought_level on session/resume even if it omits
		// configOptions in the response; clear applied values so syncSessionConfigs ALWAYS re-applies them!
		sess.mu.Lock()
		sess.appliedMode = ""
		sess.modeExplicitlySynced = false
		sess.appliedModel = ""
		sess.appliedThought = ""
		sess.mu.Unlock()
	}

	needCrossEngineRehydrate := m.consumeRehydrateNextSession(jam.ID)
	if resumeFailedNeedsRehydrate || needCrossEngineRehydrate {
		if rehydrate := m.buildRehydrationContext(jam); rehydrate != "" {
			sess.mu.Lock()
			sess.pendingRehydrate = rehydrate
			sess.mu.Unlock()
		}
	}

	// Capture initial Drive file hashes for hot-reload change detection on subsequent turns.
	captainID := captainIDForJam(jam)
	if captainID != "" {
		if hashes, hErr := m.store.ComputeDriveHashes(captainID); hErr == nil {
			sess.mu.Lock()
			sess.lastDriveHashes = hashes
			sess.mu.Unlock()
		}
	}

	if !isCustom {
		if tier := acp.ExtractAntigravityTier(sessRes.Meta); tier != "" {
			rt.AcpTier = tier
		}
		m.persistRuntimeStatusIfChanged(prevRt, rt)
	}

	m.mu.Lock()
	if m.shutting.Load() || ctx.Err() != nil || m.sessionGen[jam.ID] != startGen {
		m.mu.Unlock()
		sess.closeWithSessionClose()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if m.shutting.Load() {
			return nil, errors.New("服务正在关闭")
		}
		return nil, context.Canceled
	}
	m.mu.Unlock()

	curJam, okCur := m.store.GetJam(jam.ID)
	if !okCur || curJam.WorkspaceVersion != startWorkspaceVersion || !strings.EqualFold(curJam.WorkspacePath, startWorkspacePath) || m.effectiveWorkspaceSignature(curJam) != startWorkspaceSig {
		sess.closeWithSessionClose()
		return nil, context.Canceled
	}
	jam = curJam

	m.mu.Lock()
	if m.shutting.Load() || ctx.Err() != nil || m.sessionGen[jam.ID] != startGen {
		m.mu.Unlock()
		sess.closeWithSessionClose()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if m.shutting.Load() {
			return nil, errors.New("服务正在关闭")
		}
		return nil, context.Canceled
	}
	m.sessions[jam.ID] = sess
	m.mu.Unlock()

	// Apply user's desired mode/model/thought_level strictly; retry once on failure and NEVER silently swallow errors!
	syncRes, syncErr := m.syncSessionConfigsInternal(startCtx, sess, &jam, jam.ConfigVersion, false)
	if syncErr != nil && !errors.Is(syncErr, context.Canceled) && !acp.IsAuthRequiredError(syncErr) {
		select {
		case <-time.After(configSyncRetryDelay):
			syncRes, syncErr = m.syncSessionConfigsInternal(startCtx, sess, &jam, jam.ConfigVersion, false)
		case <-startCtx.Done():
			syncErr = startCtx.Err()
		}
	}
	if syncErr != nil {
		m.mu.Lock()
		if m.sessions[jam.ID] == sess {
			delete(m.sessions, jam.ID)
		}
		m.mu.Unlock()
		if jam.AcpSessionID == sess.sessionID {
			_, _ = m.store.UpdateJam(jam.ID, func(j *store.Jam) {
				if j.AcpSessionID == sess.sessionID {
					j.AcpSessionID = ""
				}
			})
		}
		sess.closeWithSessionClose()
		if acp.IsAuthRequiredError(syncErr) {
			m.recordAuthErrorIfNeeded(syncErr)
			return nil, syncErr
		}
		ev, evErr := m.store.AppendEvent(jam.ID, "notification", map[string]any{
			"kind":    "config_sync_warning",
			"level":   "error",
			"message": fmt.Sprintf("ACP 会话配置同步失败（已阻止静默降级）：%v", syncErr),
		})
		if evErr == nil && m.bus != nil {
			m.bus.BroadcastEvent(ev)
		}
		return nil, fmt.Errorf("同步 ACP 会话配置失败: %w", syncErr)
	}

	// Drain config_option_update notifications emitted by SetConfigOption before unlocking syncingConfig!
	flushClientUpdates(startCtx, client)
	pendingOpts := sess.finishSyncingConfig()
	mergedOpts := coalesceConfigOptions(sessRes.ConfigOptions, pendingOpts, syncRes.updatedOpts)

	var discoveredModels []store.AntigravityModelInfo
	if !isCustom {
		if discovered := extractDiscoveredModelsFromSession(sessRes.Models, mergedOpts, m.store.Models()); len(discovered) > 0 {
			m.store.SetDiscoveredModels(discovered)
			discoveredModels = m.store.Models()
		}
	}

	staleWorkspace := false
	updatedJam, okUpdate := m.store.UpdateJam(jam.ID, func(j *store.Jam) {
		if j.WorkspaceVersion != startWorkspaceVersion || !strings.EqualFold(j.WorkspacePath, startWorkspacePath) {
			staleWorkspace = true
			return
		}
		j.AcpSessionID = sess.sessionID
		configMatch := !syncRes.stale && (syncRes.wantVer == 0 || j.ConfigVersion == syncRes.wantVer)
		applySyncedConfigOptionsToJam(j, mergedOpts, syncRes.desiredMode, syncRes.thought, configMatch)
	})
	if !okUpdate || staleWorkspace || m.effectiveWorkspaceSignature(updatedJam) != startWorkspaceSig {
		if okUpdate && !staleWorkspace && m.effectiveWorkspaceSignature(updatedJam) != startWorkspaceSig {
			_, _ = m.store.UpdateJam(jam.ID, func(j *store.Jam) {
				if j.AcpSessionID == sess.sessionID {
					j.AcpSessionID = ""
				}
			})
		}
		m.mu.Lock()
		if m.sessions[jam.ID] == sess {
			delete(m.sessions, jam.ID)
		}
		m.mu.Unlock()
		sess.closeWithSessionClose()
		return nil, context.Canceled
	}
	jam = updatedJam

	rtSnapshot := m.store.GetRuntimeStatus()
	if m.bus != nil {
		patch := store.StatePatch{
			Jams:          []store.Jam{jam},
			RuntimeStatus: &rtSnapshot,
		}
		if len(discoveredModels) > 0 {
			patch.Models = discoveredModels
		}
		if card, ok := m.store.BuildThreadCard(jam.ID); ok {
			patch.Cards = []store.ThreadCard{card}
		}
		m.bus.BroadcastStatePatch(patch)
	}
	return sess, nil
}

func (m *ACPManager) checkAndBuildDriveHotReloadBlock(sess *jamSession, jam store.Jam) string {
	captainID := captainIDForJam(jam)
	if captainID == "" || sess == nil {
		return ""
	}
	curHashes, err := m.store.ComputeDriveHashes(captainID)
	if err != nil {
		return ""
	}

	var watchFiles []string
	if jam.Role == store.RoleCaptain {
		watchFiles = []string{"AGENTS.md", "NOTES.md", "DIGEST.md"}
	} else {
		watchFiles = []string{"CREW.md"}
	}

	sess.mu.Lock()
	if sess.lastDriveHashes == nil {
		sess.lastDriveHashes = curHashes
		sess.mu.Unlock()
		return ""
	}
	var changed []string
	for _, name := range watchFiles {
		if curHashes[name] != sess.lastDriveHashes[name] {
			changed = append(changed, name)
		}
	}
	if len(changed) == 0 {
		sess.mu.Unlock()
		return ""
	}
	// Update cached hashes for all observed files.
	nextHashes := make(map[string]string, len(curHashes))
	for k, v := range curHashes {
		nextHashes[k] = v
	}
	sess.lastDriveHashes = nextHashes
	sess.mu.Unlock()

	var sb strings.Builder
	sb.WriteString("<drive_rules_updated>\n以下船长 Drive 规则/文档已更新，请从本轮起立即生效：\n")
	for _, name := range changed {
		content, rErr := m.store.ReadDriveFile(captainID, name)
		if rErr != nil {
			fmt.Fprintf(&sb, "\n### %s\n（文件已移除或不可读）\n", name)
			continue
		}
		fmt.Fprintf(&sb, "\n### %s\n%s\n", name, strings.TrimSpace(content))
	}
	sb.WriteString("</drive_rules_updated>")
	return sb.String()
}

func (m *ACPManager) buildRehydrationContext(jam store.Jam) string {
	captainID := captainIDForJam(jam)
	var sections []string

	// 1. Recent 8 key conversation turns from this jam's JSONL timeline.
	events := m.store.ListEvents(jam.ID, 60)
	var dialogLines []string
	for _, ev := range events {
		switch ev.Type {
		case "message":
			if pm, ok := ev.Payload.(map[string]any); ok {
				if txt, ok := pm["text"].(string); ok && strings.TrimSpace(txt) != "" {
					dialogLines = append(dialogLines, fmt.Sprintf("- [用户] %s", compactSummary(txt, 160)))
				}
			}
		case "assistant":
			if pm, ok := ev.Payload.(map[string]any); ok {
				if txt := extractAssistantPayloadSummary(pm); txt != "" {
					dialogLines = append(dialogLines, fmt.Sprintf("- [助手] %s", compactSummary(txt, 160)))
				}
			}
		case "thread_completion":
			if pm, ok := ev.Payload.(map[string]any); ok {
				code, _ := pm["crewCode"].(string)
				outcome, _ := pm["outcome"].(string)
				sum, _ := pm["summary"].(string)
				if code != "" || sum != "" {
					dialogLines = append(dialogLines, fmt.Sprintf("- [船员回调 %s/%s] %s", code, outcome, compactSummary(sum, 140)))
				}
			}
		}
	}
	if len(dialogLines) > 8 {
		dialogLines = dialogLines[len(dialogLines)-8:]
	}
	if len(dialogLines) > 0 {
		sections = append(sections, "### 最近关键对话摘要\n"+strings.Join(dialogLines, "\n"))
	}

	// 2. Unfinished tasks on Captain's task board (TSK-N).
	if captainID != "" {
		tasks := m.store.ListTasks(captainID, "")
		var taskLines []string
		for _, t := range tasks {
			if t.Status == store.TaskStatusDone || t.Status == store.TaskStatusCanceled {
				continue
			}
			line := fmt.Sprintf("- %s [%s/%s] %s", t.Code, t.Status, t.Priority, t.Title)
			if len(t.BlockedBy) > 0 {
				line += fmt.Sprintf(" (blockedBy=%s)", strings.Join(t.BlockedBy, ","))
			}
			if t.AssigneeCrewID != "" {
				line += fmt.Sprintf(" (assignee=%s)", t.AssigneeCrewID)
			}
			taskLines = append(taskLines, line)
		}
		if len(taskLines) > 0 {
			sections = append(sections, "### 未完任务板\n"+strings.Join(taskLines, "\n"))
		}

		// 3. Active Crew statuses.
		crews := m.store.ListCrewByCaptain(captainID)
		var crewLines []string
		for _, c := range crews {
			if c.Status == store.JamStatusArchived || c.SettledAt != "" {
				continue
			}
			line := fmt.Sprintf("- %s (%s) status=%s", c.Code, c.Title, c.Status)
			if c.TaskID != "" {
				line += " task=" + c.TaskID
			}
			if c.LastSummary != "" {
				line += "｜" + compactSummary(c.LastSummary, 100)
			}
			crewLines = append(crewLines, line)
		}
		if len(crewLines) > 0 {
			sections = append(sections, "### 活跃船员状态\n"+strings.Join(crewLines, "\n"))
		}

		// 4. DIGEST.md snapshot.
		if digestMD, err := m.store.ReadDriveFile(captainID, "DIGEST.md"); err == nil && strings.TrimSpace(digestMD) != "" {
			sections = append(sections, "### 船长 Drive · DIGEST.md\n"+compactSummaryPreserveLines(digestMD, 1600))
		}
	}

	if len(sections) == 0 {
		return ""
	}
	return "<session_rehydration>\n原 ACP 会话已失效并自动重建，以下为系统重水合的上下文摘要，请无缝延续先前工作：\n\n" +
		strings.Join(sections, "\n\n") +
		"\n</session_rehydration>"
}

func extractAssistantPayloadSummary(pm map[string]any) string {
	rawBlocks, ok := pm["blocks"]
	if !ok {
		return ""
	}
	list, ok := rawBlocks.([]any)
	if !ok {
		return ""
	}
	var sb strings.Builder
	for _, item := range list {
		bm, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if t, _ := bm["type"].(string); t == "text" {
			if txt, _ := bm["text"].(string); strings.TrimSpace(txt) != "" {
				if sb.Len() > 0 {
					sb.WriteByte(' ')
				}
				sb.WriteString(strings.TrimSpace(txt))
			}
		}
	}
	return sb.String()
}

func compactSummaryPreserveLines(text string, maxRunes int) string {
	trimmed := strings.TrimSpace(text)
	runes := []rune(trimmed)
	if len(runes) <= maxRunes {
		return trimmed
	}
	return strings.TrimSpace(string(runes[:maxRunes])) + "\n…"
}

func (m *ACPManager) buildSessionOptions(jam store.Jam, cwd string) acp.SessionOptions {
	captainID := captainIDForJam(jam)
	capMeta, hasCap := m.store.GetCaptain(captainID)
	remoteSSH := isRemoteSSHJam(jam)
	addDirs := m.resolveEffectiveAdditionalDirsForCwd(jam, cwd)

	opts := acp.SessionOptions{
		Cwd:                   cwd,
		AdditionalDirectories: addDirs,
		MCPServers:            []acp.MCPServerConfig{},
	}

	switch jam.Role {
	case store.RoleCaptain:
		opts.SystemPromptAppend = m.buildCaptainSystemPromptAppend(jam, capMeta, hasCap)
		if m.bus != nil && m.bus.Port() > 0 && m.bus.Token() != "" {
			opts.MCPServers = []acp.MCPServerConfig{
				{
					Type: "http",
					Name: "captain",
					URL:  m.bus.CaptainMCPEndpoint(jam.ID),
					Headers: []acp.NameValue{
						{Name: "X-Captain-Token", Value: m.bus.Token()},
						{Name: "Authorization", Value: "Bearer " + m.bus.Token()},
					},
				},
			}
		}
	case store.JamRoleSession:
		// Standalone session: clean full-capability coding/chat thread without Captain or Crew MCP;
		// preserves native /boost, /swarm, and all pstack skills.
		opts.SystemPromptAppend = m.buildSessionSystemPromptAppend(jam, cwd)
		opts.MCPServers = []acp.MCPServerConfig{}
	default:
		// Crew NEVER mounts the Captain MCP server!
		// Remote SSH crew cannot reach local 127.0.0.1 HTTP MCP, so leave MCPServers empty
		// and rely on reply text + async completion callback to prevent localhost connection errors.
		opts.SystemPromptAppend = m.buildCrewSystemPromptAppend(jam, capMeta, hasCap, cwd, remoteSSH)
		if !remoteSSH && m.bus != nil && m.bus.Port() > 0 {
			if cb, ok := m.bus.(crewMCPBus); ok {
				crewURL := strings.TrimSpace(cb.CrewMCPEndpoint(jam.ID))
				crewTok := strings.TrimSpace(cb.CrewMCPToken(jam.ID))
				if crewURL != "" && crewTok != "" {
					opts.MCPServers = []acp.MCPServerConfig{
						{
							Type: "http",
							Name: "crew",
							URL:  crewURL,
							Headers: []acp.NameValue{
								{Name: "Authorization", Value: "Bearer " + crewTok},
								{Name: "X-Crew-Token", Value: crewTok},
							},
						},
					}
				}
			}
		}
	}

	return opts
}

func (m *ACPManager) buildSessionSystemPromptAppend(jam store.Jam, effectiveCwd string) string {
	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("## Whitehole 独立会话（%s）\n", firstNonEmptyString(jam.Code, jam.ID)))
	if cw := strings.TrimSpace(effectiveCwd); cw != "" {
		sb.WriteString(fmt.Sprintf("- 工作目录：`%s`\n", cw))
	}
	sb.WriteString("- 当前为独立全功能编码与对话会话，完整保留官方 `/boost`、`/swarm` 及全部 `pstack` 技能与原生工具能力，可直接按用户需求调研代码、编辑文件、执行命令与实证验证。\n")
	appendGenUIGuidanceSection(&sb, false)
	return sb.String()
}

func appendGenUIGuidanceSection(sb *strings.Builder, isCaptain bool) {
	sb.WriteString("\n---\n### 生成式 UI 与高信噪比输出契约\n")
	sb.WriteString("- **克制优先**：日常问答、简短结论、单条状态更新一律使用精炼纯文本 / Markdown，**严禁为了形式感强行套 UI 卡片**。\n")
	sb.WriteString("- **OpenUI（```` ```openui ````）**：仅用于 KPI 指标、状态清单、方案对比决策、动态表单与图表/表格。\n")
	sb.WriteString("  - 核心语法：首行写 `root = Card([...])` 利好流式渐进渲染；每行 `id = Comp(posArg1, ...)`；**严格位置参数（严禁 `key: val` 冒号命名参数）**；所有非 `root` 变量必须被引用否则静默丢弃；按钮动作用 `@ToAssistant(msg, ctx?)`、`@OpenUrl(url)`、`Action([...])`，支持 `$var` 双向绑定；`Form(name, buttons, fields?)` 第 2 参必传 `Buttons(...)`（表单外可点击选项用 `Buttons`，不用裸 `OptionCards`/`Chips`）。\n")
	sb.WriteString("  - 常用组件：`Card`、`CardHeader`、`TextContent`、`Callout`、`OverviewCardBlock`/`OverviewCardItem`/`MetricIndicatorInline`、`ContextCardBlock`/`ContextCardItem`、`Table`/`Col`、`BarChart`/`LineChart`/`PieChart`/`Series`、`ListBlock`/`ListItem`、`FollowUpBlock`/`FollowUpItem`、`Tabs`/`TabItem`、`Form`/`FormControl`/`Input`/`Select`/`SwitchGroup`、`Buttons`/`Button`/`Icon`。\n")
	sb.WriteString("- **Mermaid（```` ```mermaid ````）**：用于架构图、时序图、状态机、ER 与依赖图；含括号或特殊字符的节点标签加双引号（`id[\"Label (Info)\"]`）。\n")
	sb.WriteString("- **HTML 挂件与落盘页面**：轻量交互用 ```` ```widget ````；长篇自包含报告（零外部 CDN、可用 `--primary`/`--background`/`--card`/`--foreground` 等主题变量）保存 `.html` 后在正文独立成行写 `<agent-embed src=\"文件路径\"></agent-embed>`。\n")
	if isCaptain {
		sb.WriteString("- **按需详查**：需要完整组件位置签名或长篇 HTML 模板时，可在 `dispatch_crew` 任务中要求船员按需阅读 `skills/genui/SKILL.md` 与 `skills/make-a-page/SKILL.md`（船长自身不直接调 `read_file`）。\n")
	} else {
		sb.WriteString("- **按需详查**：需要完整组件位置签名、复杂表单或 HTML 模板时，按需 `read_file` 阅读 `skills/genui/SKILL.md` 与 `skills/make-a-page/SKILL.md`。\n")
	}
}

func (m *ACPManager) appendSkillsCatalogSection(sb *strings.Builder, captainID string, isCaptain bool, includePotetoQuickRef bool) {
	if strings.TrimSpace(captainID) != "" {
		var skills []store.SkillCatalogItem
		var err error
		if m != nil && m.bus != nil {
			if sbCache, ok := m.bus.(skillsCatalogBus); ok {
				var all []store.SkillCatalogItem
				all, _, err = sbCache.listSkillsCached(captainID)
				if err == nil {
					for _, sk := range all {
						if sk.Source == store.SkillSourceDrive {
							skills = append(skills, sk)
						}
					}
				}
			} else {
				skills, err = m.store.ScanSkillsCatalog(captainID)
			}
		} else if m != nil && m.store != nil {
			skills, err = m.store.ScanSkillsCatalog(captainID)
		}
		if err == nil && len(skills) > 0 {
			sb.WriteString("\n---\n### 可用技能目录（Captain Drive · skills/）\n")
			if isCaptain {
				sb.WriteString("以下为当前船长 Drive 自建技能清单（渐进按需加载，需要时可用 `drive_read` 读取对应 `SKILL.md`）：\n")
			} else {
				sb.WriteString("以下为所属船长 Drive 自建技能清单（渐进按需加载，执行相关任务时可按需阅读对应 `SKILL.md`）：\n")
			}
			for _, sk := range skills {
				desc := strings.TrimSpace(sk.Description)
				if desc != "" {
					fmt.Fprintf(sb, "- **%s** (`%s`): %s\n", sk.Name, sk.Path, compactSummary(desc, 160))
				} else {
					fmt.Fprintf(sb, "- **%s** (`%s`)\n", sk.Name, sk.Path)
				}
			}
		}
	}

	// Compact <=10-line Poteto (pstack) quick-reference table (NEVER dump all 67 pstack descriptions into prompt).
	if includePotetoQuickRef {
		sb.WriteString("\n---\n### 核心 Poteto (`pstack`) 技能映射速查（按需派发，禁止全量展开）\n")
		sb.WriteString("- `/how`、`/why`、`/blast-radius`：理解现状、历史动机与跨文件影响面（派 `role=\"explorer\"`）\n")
		sb.WriteString("- `/architect`、`/statechart`：先契约草图与状态机设计，再动手编码（派 `role=\"architect\"`）\n")
		sb.WriteString("- `/tdd`、`/arena`、`/swarm`：测试先行、多候选竞技或并发矩阵实现（派 `role=\"coder\"`）\n")
		sb.WriteString("- `/thermos`、`/interrogate`：并行双路热核审查 / 多模型对抗验证（派独立 `role=\"reviewer\"`）\n")
		sb.WriteString("- `/deslop`、`/no-comments`、`/unslop`：清理 AI 冗余代码、废话注释与套话回复\n")
		sb.WriteString("- `/show-me-your-work`、`/correct`：追加 `decisions.tsv` 决策轨迹与将教训固化到代码结构\n")
		sb.WriteString("- 24 条工程原则（`principle-*`，如 `prove-it-works`、`fix-root-causes`）：由船员按需 `read_file` 加载，不占船长上下文。\n")
	}
}

func appendCaptainWorkflowPolicySection(sb *strings.Builder, policy store.WorkflowPolicy) {
	if !policy.Enabled {
		return
	}
	sb.WriteString("\n---\n### Poteto (`pstack`) → `agy-captain` 工作流策略与零冲突工具映射（覆盖 `session-start-agy.md`）\n")
	sb.WriteString("本块优先级高于全局 `pstack` 的 `session-start-agy.md`，船长在执行 Poteto 工作流时必须遵循以下映射：\n")
	sb.WriteString("- `invoke_subagent` / `Agent` → **必须使用 `dispatch_crew(role=...)`**（严禁绕过船员系统调用原生子代理）；\n")
	sb.WriteString("- `AskUserQuestion` → **`clarify_questions`**；\n")
	sb.WriteString("- `todo.md` → **`task_create` / `task_update`**；\n")
	sb.WriteString("- `decisions.tsv` → **`drive_write(path=\"decisions.tsv\", append=true)`**。\n")

	if policy.DesignBeforeComplexCode {
		sb.WriteString("- **先懂再改（设计前置）**：复杂或跨模块改动前，先派 `role=\"explorer\"` / `role=\"architect\"` 船员执行 `/how` + `/architect`，存在关键分歧时用 `clarify_questions` 拍板后再派 `role=\"coder\"`。\n")
	}
	if policy.BlastRadiusBeforeCriticalEdit {
		sb.WriteString("- **关键改动影响面评估**：修改既有核心逻辑或公共契约前，先派 `role=\"explorer\"` 船员跑 `/blast-radius` 评估受影响调用方与边界。\n")
	}
	switch strings.ToLower(strings.TrimSpace(policy.ReviewGateMode)) {
	case store.ReviewGateStrict:
		sb.WriteString("- **写审分离（严格门禁）**：编码船员完工后，**必须**派独立 `role=\"reviewer\"` 船员执行 `/thermos` 或 `/interrogate` 并拿到 `[VERDICT: PASSED]` 审查通过状态后才允许合并 Worktree。\n")
	case store.ReviewGateRecommend:
		sb.WriteString("- **写审分离（推荐门禁）**：编码船员完工后，建议派独立 `role=\"reviewer\"` 船员针对目标 Worktree 执行 `/thermos` 或 `/interrogate` 独立审查，不以编码者自测替代独立审查。\n")
	}
	if policy.EnableDecisionTrail {
		sb.WriteString("- **决策审计轨迹**：长任务中的关键选型、折中与验收证据须追加至 `decisions.tsv`（`drive_write(path=\"decisions.tsv\", append=true)`）。\n")
	}
}

func stripTrailingThoughtDisplaySuffix(displayName string) string {
	trimmed := strings.TrimSpace(displayName)
	for _, suf := range []string{" (XHigh)", " (High)", " (Medium)", " (Low)", " (Max)"} {
		if len(trimmed) > len(suf) && strings.EqualFold(trimmed[len(trimmed)-len(suf):], suf) {
			return strings.TrimSpace(trimmed[:len(trimmed)-len(suf)])
		}
	}
	return trimmed
}

func chineseThoughtLevelLabel(tl string) string {
	switch normalizeThoughtLevel(tl) {
	case "xhigh":
		return "极高思考"
	case "high":
		return "高思考"
	case "medium":
		return "中思考"
	case "low":
		return "低思考"
	default:
		return ""
	}
}

func formatDifficultyProfileLabel(prof store.CrewModelProfile, models []store.AntigravityModelInfo, customModels []store.CustomModelConfig) string {
	modelID := strings.TrimSpace(prof.Model)
	if modelID == "" {
		return "默认模型"
	}
	if store.IsCustomModelID(modelID) {
		canonical := store.FormatCustomModelID(modelID)
		cm, found := store.FindCustomModel(store.AppSettings{CustomModels: customModels}, canonical)
		name := canonical
		if found {
			name = firstNonEmptyString(cm.Name, cm.ModelID, canonical)
		}
		if (!found || cm.SupportsThinking) && strings.TrimSpace(prof.ThoughtLevel) != "" {
			if tl := chineseThoughtLevelLabel(prof.ThoughtLevel); tl != "" {
				return fmt.Sprintf("%s（%s）", name, tl)
			}
		}
		return name
	}

	family, splitThought := splitAndNormalizeModelThought(modelID, prof.ThoughtLevel)
	effThought := normalizeThoughtLevel(prof.ThoughtLevel)
	if effThought == "" {
		effThought = splitThought
	}
	candidateID := acp.JoinModelAndThought(family, effThought)
	baseName := ""
	for _, m := range models {
		if m.ID == candidateID || m.ID == modelID {
			baseName = stripTrailingThoughtDisplaySuffix(m.DisplayName)
			break
		}
	}
	if baseName == "" && family != "" {
		for _, m := range models {
			mf, _ := acp.SplitModelAndThought(m.ID)
			if mf == family {
				baseName = stripTrailingThoughtDisplaySuffix(m.DisplayName)
				break
			}
		}
	}
	if baseName == "" {
		baseName = modelID
	}
	if tl := chineseThoughtLevelLabel(effThought); tl != "" {
		return fmt.Sprintf("%s（%s）", baseName, tl)
	}
	return baseName
}

func appendCaptainDifficultyRoutingSection(sb *strings.Builder, routing store.ResolvedDifficultyRouting, models []store.AntigravityModelInfo, customModels []store.CustomModelConfig) {
	if !routing.Enabled {
		return
	}
	stdLabel := formatDifficultyProfileLabel(routing.Standard, models, customModels)
	compLabel := formatDifficultyProfileLabel(routing.Complex, models, customModels)

	sb.WriteString("\n---\n### 智能难度分档派发（省额度高效路由）\n")
	sb.WriteString("派发船员调用 `dispatch_crew` 时，请按任务真实难度传入 `tier`（`\"standard\"` 或 `\"complex\"`）与简短中文判难理由 `tierReason`（**省略 `model` 参数**，由系统自动按用户配置与额度路由选型）：\n")
	fmt.Fprintf(sb, "- **`tier: \"standard\"`（常规高效档 · %s）**：**默认推荐 / 不确定时优先选此档以节省额度**；适用于常规功能编码、单文件修复、补充单测、文档梳理与只读代码探查。\n", stdLabel)
	fmt.Fprintf(sb, "- **`tier: \"complex\"`（高难攻坚档 · %s）**：适用于跨模块架构设计与重构、复杂并发/状态机/根因排障、严格独立审查（`/thermos` / `/interrogate`），以及 `standard` 档返工失败后的升级攻坚。\n", compLabel)
	sb.WriteString("- **`tierReason`**：用简短中文说明选档依据（如 `单模块常规接口改造`、`跨模块状态机与并发排查`）；使用 `tier` 时请勿手动传 `model`，以免绕过用户的难度分档与额度设置。\n")

	if len(routing.LockedRoles) > 0 {
		roleOrder := []string{store.CrewRoleCoder, store.CrewRoleExplorer, store.CrewRoleReviewer, store.CrewRoleArchitect}
		lockedParts := make([]string, 0, len(routing.LockedRoles))
		for _, role := range roleOrder {
			if prof, ok := routing.LockedRoles[role]; ok && strings.TrimSpace(prof.Model) != "" {
				lockedParts = append(lockedParts, fmt.Sprintf("`%s` → %s", role, formatDifficultyProfileLabel(prof, models, customModels)))
			}
		}
		if len(lockedParts) > 0 {
			fmt.Fprintf(sb, "- **已固定模型角色（不受 `tier` 影响）**：%s（用户在配置中已为以上角色锁定专用模型，无论传入何种 `tier` 都将保持其固定模型）。\n", strings.Join(lockedParts, "、"))
		}
	}
}

func (m *ACPManager) buildCaptainSystemPromptAppend(jam store.Jam, capMeta store.CaptainMeta, hasCap bool) string {
	alias := jam.Title
	driveDir := ""
	if hasCap {
		if strings.TrimSpace(capMeta.Alias) != "" {
			alias = capMeta.Alias
		}
		driveDir = capMeta.DriveDir
	}
	policy := m.store.ResolveWorkflowPolicy(jam.ID)

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("## Whitehole Captain · 船长调度宪章（Delegation-First 铁律｜%s / %s）\n", alias, jam.Code))
	sb.WriteString("你是本工作区的常驻异步总指挥（Captain），你的核心职责是**极速接单、立刻派发船员（Crew）到后台干活、数秒内回复用户并把对话框还给用户**。你通过内置 `captain` MCP 工具（工具名形如 `mcp_captain_dispatch_crew` 等）协调船员、任务板、澄清提问与船长 Drive。\n\n")

	sb.WriteString("### 一、Delegation-First 绝对铁律（最高优先级）\n")
	sb.WriteString("1. **绝对禁止船长亲自干活（零例外）**：\n")
	sb.WriteString("   - **严禁**船长亲自调用 `run_command`、`read_file`、`list_dir`、`find_by_name`、`grep_search`、`write_file`、`edit_file`、`view_file`、`replace_file_content`、`multi_replace_file_content` 等任何 Shell/文件/搜索工具去寻找项目路径、扫描目录、查看 git 记录、读取 README/源码/架构文档、分析项目或修改代码。\n")
	sb.WriteString("   - 哪怕用户只是说“看看 XX 项目”“查一下 XX”“先帮我看一眼”，也必须派船员到后台执行，绝不亲自扫盘。\n")
	sb.WriteString("2. **面对任何项目/代码/文件/调研需求，第 1 步直接派发船员**：\n")
	sb.WriteString("   - 直接调用 `dispatch_crew`（`mcp_captain_dispatch_crew`）：将需求写成清晰自包含的 `brief` 立即异步派发（可先顺手 `task_create` 建单并把 `taskId` 传入 `dispatch_crew`；修改代码的任务在 Git 仓下默认开启 `useWorktree: true`）。\n")
	sb.WriteString("   - `dispatch_crew` 毫秒级返回后，**立即**用简短清晰的中文告诉用户已派发了哪位船员（`CREW-N` / 标题 / 关联 `TSK-N`）及执行范围，立刻结束本轮把对话框还给用户。\n")
	sb.WriteString("3. **船长专属工具面（内置 `captain` MCP）**：\n")
	sb.WriteString("   - 团队调度：`dispatch_crew`、`list_crew`、`read_crew`、`message_crew`、`archive_crew`；\n")
	sb.WriteString("   - 任务与澄清：`task_list`、`task_create`、`task_update`、`clarify_questions`；\n")
	sb.WriteString("   - 知识与摘要：`drive_read`、`drive_write`、`update_digest`。\n")
	sb.WriteString("4. **`/plan` 与澄清门禁**：当用户发起 `/plan` 或需求存在关键分歧时，先派只读调研船员摸清现状；需用户拍板选型时调用 `clarify_questions` 发起结构化提问卡片，待用户确认后再派开发船员修改代码。\n")
	sb.WriteString("5. **依赖保活与唤醒返工**：存在上下游依赖时，用 `task_update(status=\"waiting\", blockedBy=[...])` 标注阻塞关系；船员完工回调后用 `read_crew` / `drive_read` 核验报告，再用 `message_crew` 唤醒下游船员推进或返工。\n")
	sb.WriteString("6. **`[SILENT]` 静默内务与完工汇报边界**：\n")
	sb.WriteString("   - **完工汇报必须正文直出**：只要用户派发的任务/调研有船员结果回报，必须直接输出完整结构化中文回复（**严禁以 `[SILENT]` 开头**）；\n")
	sb.WriteString("   - `[SILENT]` 仅限纯后台维护（更新 `NOTES.md`/`DIGEST.md`、`update_digest`、更新任务板、派发或回复下游船员）且用户无需查看任何回复的极简状态动作；只有这类纯内务回复才以 `[SILENT]` 开头，系统会自动将其折叠为静默内务记录且不点亮未读提醒。\n")
	sb.WriteString("7. **完工船员默认保留可见（严禁自主调用 `archive_crew`）**：`done` / `idle` 状态的船员**不占用**并发船员配额；船员完成调研、编码或审查后，**严禁船长自主调用 `archive_crew`**，必须保留其在侧栏可见，方便用户随时点开完整对话、Diff 或继续追问；**仅在用户明确要求归档/清理/全停时才调用 `archive_crew`**。\n")
	sb.WriteString("8. **任务板与 Drive 严格分工**：任务实时进度一律维护在任务板（`TSK-N`），结项前务必将所有已完成及被复工覆盖的 `in_review` 前置任务一并调用 `task_update(status=\"done\")` 核销；`NOTES.md` 仅沉淀架构决策、接口契约与环境注意项；`DIGEST.md` 通过 `update_digest` 维护当前态势摘要。\n")
	if driveDir != "" {
		sb.WriteString(fmt.Sprintf("9. **船长专属 Drive 目录**：`%s`（含 `AGENTS.md`、`CREW.md`、`NOTES.md`、`DIGEST.md`、`skills/`、`reports/`）。\n", driveDir))
	}

	appendCaptainWorkflowPolicySection(&sb, policy)
	routing := m.store.ResolveEffectiveDifficultyRouting(jam.ID)
	appendCaptainDifficultyRoutingSection(&sb, routing, m.store.Models(), m.store.GetSettings().CustomModels)

	if agentsMD, err := m.store.ReadDriveFile(jam.ID, "AGENTS.md"); err == nil && strings.TrimSpace(agentsMD) != "" {
		sb.WriteString("\n---\n### 船长 Drive · AGENTS.md\n")
		sb.WriteString(strings.TrimSpace(agentsMD))
		sb.WriteByte('\n')
	}
	if notesMD, err := m.store.ReadDriveFile(jam.ID, "NOTES.md"); err == nil && strings.TrimSpace(notesMD) != "" {
		sb.WriteString("\n---\n### 船长 Drive · NOTES.md\n")
		sb.WriteString(strings.TrimSpace(notesMD))
		sb.WriteByte('\n')
	}
	if digestMD, err := m.store.ReadDriveFile(jam.ID, "DIGEST.md"); err == nil && strings.TrimSpace(digestMD) != "" {
		sb.WriteString("\n---\n### 船长 Drive · DIGEST.md\n")
		sb.WriteString(strings.TrimSpace(digestMD))
		sb.WriteByte('\n')
	}

	m.appendSkillsCatalogSection(&sb, jam.ID, true, policy.Enabled)
	appendGenUIGuidanceSection(&sb, true)

	sb.WriteString("\n---\n### 最高优先级铁律重申\n")
	sb.WriteString("- 船长**严禁**亲自调用 `run_command` / `read_file` / `list_dir` / `find_by_name` / `grep_search` / `write_file` / `edit_file` 去找项目、看目录、读代码或改文件。\n")
	sb.WriteString("- 收到任何代码/项目/调研/修改/测试指令：**第 1 步立刻调用 `dispatch_crew`（`mcp_captain_dispatch_crew`）派船员后台执行**，拿到船员编号后立刻用简短中文回复用户并结束本轮！\n")
	sb.WriteString("- 船员完工后**严禁自主调用 `archive_crew`**（`done`/`idle` 船员不占配额，必须留在侧栏供用户随时查看对话/Diff/追问）；有结果回报时**严禁以 `[SILENT]` 开头**，必须正文直出完整结构化中文汇报！\n")

	return sb.String()
}

func (m *ACPManager) buildCrewSystemPromptAppend(jam store.Jam, capMeta store.CaptainMeta, hasCap bool, effectiveCwd string, remoteSSH bool) string {
	capLabel := jam.CaptainID
	driveDir := ""
	if hasCap {
		if strings.TrimSpace(capMeta.Alias) != "" {
			capLabel = capMeta.Alias
		}
		driveDir = capMeta.DriveDir
	}
	reportPath := fmt.Sprintf("reports/%s.md", jam.Code)
	if driveDir != "" {
		reportPath = filepath.Join(driveDir, "reports", jam.Code+".md")
	}
	displayCwd := strings.TrimSpace(effectiveCwd)
	if displayCwd == "" {
		displayCwd = jam.WorkspacePath
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf("## Whitehole Crew · 船员执行规范（%s）\n", jam.Code))
	sb.WriteString(fmt.Sprintf("- 所属船长：%s\n", capLabel))
	if role := strings.TrimSpace(jam.CrewRole); role != "" {
		sb.WriteString(fmt.Sprintf("- 船员角色：`%s`\n", role))
	}
	if strings.TrimSpace(jam.TaskID) != "" {
		sb.WriteString(fmt.Sprintf("- 关联任务ID：%s\n", jam.TaskID))
	}
	sb.WriteString(fmt.Sprintf("- 工作目录：`%s`\n", displayCwd))
	sb.WriteString("- **官方 CLI 原生能力完整保留**：你保留对 `/boost`、`/swarm` 及所有 `pstack` 技能的完整原生调用能力，可按任务需要自由使用。\n")

	if remoteSSH {
		sb.WriteString("- **远程 SSH 云端执行模式（未挂载本机 loopback MCP）**：当前会话运行在远端 SSH 主机，无法访问本机 `127.0.0.1` HTTP MCP 服务，因此未挂载 `crew` MCP 工具。请直接在远端完成工作与验证，并将**完整交付结论（改动清单、核心实现摘要、实测验证命令与结果、未决风险）**清晰写在最终回复正文中，由船长与异步回调自动汇总。\n")
	} else {
		sb.WriteString("- **内置 `crew` MCP 工具（优先使用，免跨目录权限弹窗）**：\n")
		sb.WriteString("  - `report_to_captain`（`mcp_crew_report_to_captain`）：直接将结构化交付报告写入船长 Drive 的 `reports/" + jam.Code + ".md` 并回报进展/完工；\n")
		sb.WriteString("  - `issue_read`（`mcp_crew_issue_read`）与 `issue_update`（`mcp_crew_issue_update`）：读取或更新自身关联任务（`TSK-N`）的状态与进展评论；\n")
		sb.WriteString("  - `clarify_questions`（`mcp_crew_clarify_questions`）：遇到必须由人拍板的业务/产品歧义时发起结构化澄清提问；\n")
		sb.WriteString("  - `worktree_diff`（`mcp_crew_worktree_diff`）与 `git_inspect`（`mcp_crew_git_inspect`）：只读查看关联 Worktree 或仓库的完整变更 Diff、Git 状态、提交历史与指定提交详情（在 `plan` 只读模式下同样可用）。\n")
		sb.WriteString(fmt.Sprintf("- **完工交付要求**：优先通过 `report_to_captain` 提交完整交付报告（也可落盘至 `%s`，包含改动清单、核心实现摘要、实测验证命令与结果、未决风险），并在最终回复中给出简明中文结论。\n", reportPath))
	}
	sb.WriteString("- 严格遵守 Brief 划定的范围与文件所有权，不做未授权扩散；遇阻塞立即明确回报。\n")

	// Inject assigned skills with resolved absolute SKILL.md paths so crew reads and follows them strictly.
	if len(jam.AssignedSkills) > 0 {
		m.appendAssignedSkillsSection(&sb, jam.CaptainID, driveDir, jam.AssignedSkills, remoteSSH)
	}

	// Coder self-check when WorkflowPolicy.AutoDeslopBeforeReport is enabled.
	policy := m.store.ResolveWorkflowPolicy(jam.CaptainID)
	crewRole := strings.ToLower(strings.TrimSpace(jam.CrewRole))
	if policy.AutoDeslopBeforeReport && (crewRole == "" || crewRole == store.CrewRoleCoder) {
		sb.WriteString("\n### 完工前编码自检要求\n")
		sb.WriteString("- 实证与根因：交付前必须运行真实构建/测试做实证验收（`prove-it-works`），只做根因修复（`fix-root-causes`）而非绕过表象。\n")
		sb.WriteString("- 去噪与整洁：回报前按 `/deslop` 与 `/no-comments` 自查本轮 diff，清除冗余包装、死代码与无信息量废话注释。\n")
	}

	// Independent Worktree review crew instructions.
	if wtID := strings.TrimSpace(jam.ReviewTargetWorktreeID); wtID != "" {
		targetDir := displayCwd
		branchNote := ""
		if wt, ok := m.store.GetWorktree(wtID); ok {
			if strings.TrimSpace(wt.WtPath) != "" && !remoteSSH {
				targetDir = wt.WtPath
			}
			if strings.TrimSpace(wt.Branch) != "" {
				branchNote = fmt.Sprintf("（分支：`%s`", wt.Branch)
				if strings.TrimSpace(wt.BaseBranch) != "" {
					branchNote += fmt.Sprintf("，基准：`%s`", wt.BaseBranch)
				}
				branchNote += "）"
			}
		}
		sb.WriteString("\n### 独立审查门禁任务要求\n")
		sb.WriteString(fmt.Sprintf("- **审阅目标目录**：`%s`%s（Worktree ID: `%s`）。请保持独立只读视角审阅代码与实测证据，切勿擅自替编码船员重写或合并分支。\n", targetDir, branchNote, wtID))
		if remoteSSH {
			sb.WriteString("- **明确审查结论**：请在最终回复正文开头显式标注 `[VERDICT: PASSED]`（审查通过、无阻塞问题）或 `[VERDICT: ISSUES]`（发现问题并附文件、行号与复现依据）。\n")
		} else {
			sb.WriteString("- **只读取证工具（尤其在 `plan` 只读模式下）**：`plan` 模式已禁用 `bash`/`write`/`edit`，请优先调用内置只读 MCP 工具 `worktree_diff`（`mcp_crew_worktree_diff`）查看完整变更 Diff，并调用 `git_inspect`（`mcp_crew_git_inspect`，支持 `action=\"status\"|\"log\"|\"diff\"|\"show\"`）查看 Git 状态与提交历史，再结合 `read`/`grep`/`find`/`ls`（或 `read_file`）只读文件工具审查代码。\n")
			sb.WriteString("- **明确审查结论**：审查完成后请调用 `report_to_captain(state=\"final\", reviewVerdict=\"passed\"|\"issues\", summary=..., reportMarkdown=...)` 回传结构化结论，并在报告与最终回复中显式标注 `[VERDICT: PASSED]` 或 `[VERDICT: ISSUES]`。\n")
		}
	}

	if jam.CaptainID != "" {
		if crewMD, err := m.store.ReadDriveFile(jam.CaptainID, "CREW.md"); err == nil && strings.TrimSpace(crewMD) != "" {
			sb.WriteString("\n---\n### 船长 Drive · CREW.md\n")
			sb.WriteString(strings.TrimSpace(crewMD))
			sb.WriteByte('\n')
		}
		if !remoteSSH {
			m.appendSkillsCatalogSection(&sb, jam.CaptainID, false, false)
		}
	}
	return sb.String()
}

func (m *ACPManager) appendAssignedSkillsSection(sb *strings.Builder, captainID, driveDir string, assigned []string, remoteSSH bool) {
	allSkills, _, _ := m.listSkillsCatalogCached(captainID)
	byName := make(map[string]store.SkillCatalogItem, len(allSkills)*2)
	for _, sk := range allSkills {
		if k := strings.ToLower(strings.TrimSpace(sk.Name)); k != "" {
			if _, exists := byName[k]; !exists {
				byName[k] = sk
			}
		}
		if k := strings.ToLower(strings.TrimSpace(sk.DirName)); k != "" {
			if _, exists := byName[k]; !exists {
				byName[k] = sk
			}
		}
		if k := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(sk.SlashCommand), "/")); k != "" {
			if _, exists := byName[k]; !exists {
				byName[k] = sk
			}
		}
	}

	var lines []string
	seen := make(map[string]bool, len(assigned))
	for _, raw := range assigned {
		want := strings.TrimPrefix(strings.TrimSpace(raw), "/")
		if want == "" {
			continue
		}
		key := strings.ToLower(want)
		if seen[key] {
			continue
		}
		seen[key] = true

		if sk, found := byName[key]; found {
			absPath := strings.TrimSpace(sk.Path)
			if sk.Source == store.SkillSourceDrive && !filepath.IsAbs(absPath) && strings.TrimSpace(driveDir) != "" {
				absPath = filepath.Join(driveDir, filepath.FromSlash(absPath))
			}
			if !remoteSSH && absPath != "" {
				lines = append(lines, fmt.Sprintf("- **%s** (`/%s`)：请先调用 `read_file` 读取 `%s`，并严格按该技能的步骤执行。", sk.Name, sk.Name, filepath.Clean(absPath)))
			} else {
				lines = append(lines, fmt.Sprintf("- **%s** (`/%s`)：请按该技能步骤规范执行。", sk.Name, sk.Name))
			}
		} else {
			lines = append(lines, fmt.Sprintf("- **%s** (`/%s`)：请按该技能/指令规范执行。", want, want))
		}
	}

	if len(lines) == 0 {
		return
	}
	sb.WriteString("\n### 本次指派技能（必须先读取并严格遵循）\n")
	for _, line := range lines {
		sb.WriteString(line)
		sb.WriteByte('\n')
	}
}

type configSyncResult struct {
	updatedOpts []acp.ConfigOption
	desiredMode string
	thought     string
	wantVer     uint64
	stale       bool
}

func coalesceConfigOptions(batches ...[]acp.ConfigOption) []acp.ConfigOption {
	var merged []acp.ConfigOption
	byID := make(map[string]int)
	for _, batch := range batches {
		for _, incoming := range batch {
			if incoming.ID == "" {
				continue
			}
			if idx, ok := byID[incoming.ID]; ok {
				existing := merged[idx]
				if len(incoming.Options) == 0 && len(existing.Options) > 0 {
					incoming.Options = existing.Options
				}
				if incoming.Name == "" {
					incoming.Name = existing.Name
				}
				if incoming.Category == "" {
					incoming.Category = existing.Category
				}
				if incoming.Type == "" {
					incoming.Type = existing.Type
				}
				merged[idx] = incoming
			} else {
				byID[incoming.ID] = len(merged)
				merged = append(merged, incoming)
			}
		}
	}
	return merged
}

func applySyncedConfigOptionsToJam(j *store.Jam, updatedOpts []acp.ConfigOption, desiredMode, thought string, applyConfigDefaults bool) bool {
	if j == nil {
		return false
	}
	if len(updatedOpts) > 0 {
		// Keep user desired mode/model/thought authoritative; only update metadata options & normalized blanks.
		mergeConfigOptionMetadata(j, updatedOpts)
		if applyConfigDefaults {
			if desiredMode != "" && j.AcpMode == "" {
				j.AcpMode = desiredMode
			}
			if thought != "" {
				j.AcpThoughtLevel = normalizeThoughtLevel(j.AcpThoughtLevel)
			}
			syncConfigOptionsSnapshotValues(j)
			return true
		}
		return false
	}
	if !applyConfigDefaults {
		return false
	}
	if j.AcpMode == "" || normalizeThoughtLevel(j.AcpThoughtLevel) != j.AcpThoughtLevel {
		if j.AcpMode == "" && desiredMode != "" {
			j.AcpMode = desiredMode
		}
		if thought != "" {
			j.AcpThoughtLevel = thought
		} else {
			j.AcpThoughtLevel = normalizeThoughtLevel(j.AcpThoughtLevel)
		}
		syncConfigOptionsSnapshotValues(j)
		return true
	}
	return false
}

func (m *ACPManager) syncSessionConfigs(ctx context.Context, sess *jamSession, jam *store.Jam, expectedVersion uint64) error {
	_, err := m.syncSessionConfigsInternal(ctx, sess, jam, expectedVersion, true)
	return err
}

func (m *ACPManager) syncSessionConfigsInternal(ctx context.Context, sess *jamSession, jam *store.Jam, expectedVersion uint64, persist bool) (configSyncResult, error) {
	if sess == nil || sess.client == nil || sess.sessionID == "" {
		return configSyncResult{}, nil
	}

	sess.configSyncMu.Lock()
	defer sess.configSyncMu.Unlock()

	wantVer := expectedVersion
	if wantVer == 0 {
		wantVer = jam.ConfigVersion
	}
	if wantVer == 0 && m.store != nil {
		if cur, ok := m.store.GetJam(jam.ID); ok {
			wantVer = cur.ConfigVersion
		}
	}
	isStale := func() bool {
		if sess.isClosed() {
			return true
		}
		if wantVer > 0 && sess.currentConfigGen() > wantVer {
			return true
		}
		if wantVer > 0 && m.store != nil {
			if cur, ok := m.store.GetJam(jam.ID); ok && cur.ConfigVersion != wantVer {
				return true
			}
		}
		return false
	}
	if isStale() {
		return configSyncResult{wantVer: wantVer, stale: true}, nil
	}

	settings := m.store.GetSettings()
	desiredMode := strings.TrimSpace(jam.AcpMode)
	if desiredMode == "" {
		desiredMode = strings.TrimSpace(settings.DefaultMode)
	}
	if desiredMode == "" {
		desiredMode = store.DefaultMode
	}

	isCustom := sess.isCustomEngine() || store.IsCustomModelID(jam.Model)
	family, thought := splitAndNormalizeModelThought(jam.Model, jam.AcpThoughtLevel)
	if isCustom {
		if cm, found := store.FindCustomModel(settings, jam.Model); found && !cm.SupportsThinking {
			thought = ""
		}
	} else if thought != "" && family != "" {
		if joined := acp.JoinModelAndThought(family, thought); joined == family {
			// Fixed model family (e.g. orchestrator / gpt-oss) does not accept thought_level.
			thought = ""
		}
	}

	var updatedOpts []acp.ConfigOption

	sess.mu.Lock()
	needMode := desiredMode != "" && (!sess.modeExplicitlySynced || desiredMode != sess.appliedMode)
	needModel := !isCustom && family != "" && family != sess.appliedModel
	needThought := thought != "" && thought != sess.appliedThought
	sess.mu.Unlock()

	if needMode {
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		res, err := sess.client.SetConfigOption(ctx, sess.sessionID, "mode", desiredMode)
		if err != nil {
			return configSyncResult{}, err
		}
		sess.mu.Lock()
		sess.appliedMode = desiredMode
		sess.modeExplicitlySynced = true
		sess.mu.Unlock()
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		if res != nil && len(res.ConfigOptions) > 0 {
			updatedOpts = res.ConfigOptions
		}
	}
	if needModel {
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		res, err := sess.client.SetConfigOption(ctx, sess.sessionID, "model", family)
		if err != nil {
			return configSyncResult{}, err
		}
		sess.mu.Lock()
		sess.appliedModel = family
		sess.mu.Unlock()
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		if res != nil && len(res.ConfigOptions) > 0 {
			updatedOpts = res.ConfigOptions
		}
	}
	if needThought {
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		res, err := sess.client.SetConfigOption(ctx, sess.sessionID, "thought_level", thought)
		if err != nil {
			return configSyncResult{}, err
		}
		sess.mu.Lock()
		sess.appliedThought = thought
		sess.mu.Unlock()
		if isStale() {
			return configSyncResult{wantVer: wantVer, stale: true}, nil
		}
		if res != nil && len(res.ConfigOptions) > 0 {
			updatedOpts = res.ConfigOptions
		}
	}

	if isStale() {
		return configSyncResult{wantVer: wantVer, stale: true}, nil
	}

	res := configSyncResult{
		updatedOpts: updatedOpts,
		desiredMode: desiredMode,
		thought:     thought,
		wantVer:     wantVer,
	}
	if !persist {
		return res, nil
	}

	if len(updatedOpts) > 0 || jam.AcpMode == "" || normalizeThoughtLevel(jam.AcpThoughtLevel) != jam.AcpThoughtLevel {
		applied := false
		updated, ok := m.store.UpdateJam(jam.ID, func(j *store.Jam) {
			if wantVer > 0 && j.ConfigVersion != wantVer {
				return
			}
			applied = applySyncedConfigOptionsToJam(j, updatedOpts, desiredMode, thought, true)
		})
		if ok && applied {
			*jam = updated
		}
	}
	return res, nil
}

func (m *ACPManager) handleUpdate(sess *jamSession, sessionID string, update acp.SessionUpdate) {
	if sess == nil {
		return
	}
	if sessionID != "" && sess.sessionID != "" && sessionID != sess.sessionID {
		return
	}

	sess.mu.Lock()
	turn := sess.activeTurn
	curGen := sess.turnGen
	replaying := sess.replaying
	sess.mu.Unlock()

	switch update.SessionUpdate {
	case "agent_thought_chunk":
		if replaying || turn == nil || turn.gen != curGen || turn.isCancelled() {
			return
		}
		chunk := update.ExtractText()
		if chunk == "" {
			return
		}
		turn.mu.Lock()
		turn.appendThoughtLocked(chunk)
		turn.mu.Unlock()
		if m.bus != nil {
			m.bus.BroadcastDelta(sess.jamID, turn.runID, "thinking", chunk, nil)
		}

	case "agent_message_chunk":
		if replaying || turn == nil || turn.gen != curGen || turn.isCancelled() {
			return
		}
		chunk := update.ExtractText()
		if chunk == "" {
			return
		}
		turn.mu.Lock()
		turn.appendTextLocked(chunk)
		turn.mu.Unlock()
		if m.bus != nil {
			m.bus.BroadcastDelta(sess.jamID, turn.runID, "text", chunk, nil)
		}

	case "tool_call", "tool_call_update":
		if replaying || turn == nil || turn.gen != curGen || turn.isCancelled() {
			// Suppress duplicate tool_result persistence during session/load replay and isolate stale turns!
			return
		}
		m.handleToolUpdate(sess, turn, update)

	case "usage_update":
		settings := m.store.GetSettings()
		compactAt := int64(settings.AutoCompactAt)
		if compactAt <= 0 {
			compactAt = store.DefaultCompactAt
		}
		denom := compactAt
		if update.Size > 0 {
			denom = update.Size
		}
		util := 0.0
		if denom > 0 {
			util = float64(update.Used) / float64(denom)
		}
		ledger := store.ContextLedger{
			JamID:               sess.jamID,
			TotalBytes:          update.Used * 4,
			TotalTokens:         update.Used,
			CompactAtTokens:     compactAt,
			ContextWindowTokens: update.Size,
			Utilization:         util,
			Segments: map[string]store.ContextSegmentStats{
				"conversation": {
					Key:    "conversation",
					Bytes:  update.Used * 4,
					Tokens: update.Used,
					Ratio:  1,
				},
			},
			UpdatedAt: nowISO(),
		}

		// AutoCompactAt threshold detection: mark pendingAutoCompact once per watermark crossing.
		if settings.AutoCompactAt > 0 {
			sess.mu.Lock()
			if update.Used >= compactAt {
				step := compactAt / 4
				if step < 1000 {
					step = 1000
				}
				if sess.autoCompactTriggeredAt == 0 || update.Used >= sess.autoCompactTriggeredAt+step {
					sess.autoCompactTriggeredAt = update.Used
					sess.pendingAutoCompact = true
				}
			} else if update.Used < (compactAt*8)/10 {
				sess.autoCompactTriggeredAt = 0
			}
			sess.mu.Unlock()
		}

		updatedJam, ok := m.store.UpdateJamVolatile(sess.jamID, func(j *store.Jam) {
			lCopy := ledger
			j.ContextLedger = &lCopy
		})
		if ok && m.bus != nil {
			m.bus.BroadcastStatePatch(store.StatePatch{
				Jams:    []store.Jam{updatedJam},
				Ledgers: []store.ContextLedger{ledger},
			})
		}

	case "config_option_update":
		// Always record what the ACP runtime actually reports as its applied config so
		// syncSessionConfigs can detect resets (e.g. mode="default" on session/resume),
		// while preserving user-desired values in Store (never overwrite active selection).
		seedSessionAppliedConfig(sess, update.ConfigOptions)
		if sess.recordPendingConfigOptsIfSyncing(update.ConfigOptions) {
			return
		}
		var models []store.AntigravityModelInfo
		if !sess.isCustomEngine() {
			if discovered := mergeConfigOptionDiscovery(m.store.Models(), update.ConfigOptions); len(discovered) > 0 {
				m.store.SetDiscoveredModels(discovered)
				models = m.store.Models()
			}
		}
		updatedJam, ok := m.store.UpdateJam(sess.jamID, func(j *store.Jam) {
			mergeConfigOptionMetadata(j, update.ConfigOptions)
			syncConfigOptionsSnapshotValues(j)
		})
		if ok && m.bus != nil {
			patch := store.StatePatch{
				Jams: []store.Jam{updatedJam},
			}
			if card, cardOk := m.store.BuildThreadCard(updatedJam.ID); cardOk {
				patch.Cards = []store.ThreadCard{card}
			}
			if len(models) > 0 {
				patch.Models = models
			}
			m.bus.BroadcastStatePatch(patch)
		}

	case "available_commands_update":
		cmds := make([]store.AcpCommand, 0, len(update.AvailableCommands))
		for _, c := range update.AvailableCommands {
			name := strings.TrimSpace(c.Name)
			if name == "" {
				continue
			}
			cmds = append(cmds, store.AcpCommand{
				Name:        name,
				Description: strings.TrimSpace(c.Description),
			})
		}
		updatedJam, ok := m.store.UpdateJam(sess.jamID, func(j *store.Jam) {
			j.AvailableCommands = cmds
		})
		if ok && m.bus != nil {
			m.bus.BroadcastStatePatch(store.StatePatch{
				Jams: []store.Jam{updatedJam},
			})
		}

	case "session_info_update":
		title := strings.TrimSpace(update.Title)
		if title == "" {
			return
		}
		changed := false
		updatedJam, ok := m.store.UpdateJam(sess.jamID, func(j *store.Jam) {
			// Smart title protection: NEVER overwrite manual titles!
			if j.TitleSource == store.TitleSourceDefault || j.TitleSource == store.TitleSourcePromptPreview {
				j.Title = title
				j.TitleSource = store.TitleSourceAcpAuto
				changed = true
			}
		})
		if ok && changed {
			m.emitJamAndCardPatch(updatedJam)
		}
	}
}

func (m *ACPManager) handleToolUpdate(sess *jamSession, turn *turnState, update acp.SessionUpdate) {
	tcID := strings.TrimSpace(update.ToolCallID)
	if tcID == "" {
		tcID = "tool_0"
	}

	rawArgs := parseJSONAny(firstNonEmptyBytes(update.RawInput, update.Args))
	outputText := extractToolOutput(update.RawOutput, update.Content)
	locs := mapACPLocations(update.Locations)
	status := strings.ToLower(strings.TrimSpace(update.Status))
	isFailed := status == "failed" || status == "cancelled" || status == "canceled"
	isDone := status == "completed" || isFailed

	stepIndex := 0
	toolName := firstNonEmptyString(update.Name, update.Title, "tool")
	stepType := firstNonEmptyString(update.Kind, "tool")
	title := firstNonEmptyString(update.Title, update.Name, toolName)
	var durationMs int64
	emitToolResult := false
	var runID string

	if turn != nil {
		runID = turn.runID
		turn.mu.Lock()
		st, exists := turn.steps[tcID]
		if !exists {
			st = &toolStepState{
				stepIndex: len(turn.stepOrder),
				toolCall:  tcID,
				toolName:  toolName,
				kind:      stepType,
				title:     title,
				args:      rawArgs,
				locations: locs,
				startedAt: time.Now(),
			}
			turn.steps[tcID] = st
			turn.stepOrder = append(turn.stepOrder, tcID)
			turn.recordToolBlockLocked(tcID)
		} else {
			if update.Name != "" {
				st.toolName = update.Name
			}
			if update.Kind != "" {
				st.kind = update.Kind
			}
			if update.Title != "" {
				st.title = update.Title
			}
			if rawArgs != nil {
				st.args = rawArgs
			}
			if len(locs) > 0 {
				st.locations = locs
			}
		}
		stepIndex = st.stepIndex
		toolName = st.toolName
		stepType = st.kind
		title = st.title
		rawArgs = st.args
		locs = st.locations
		if isDone {
			durationMs = time.Since(st.startedAt).Milliseconds()
			if !st.resultOut {
				st.resultOut = true
				emitToolResult = true
			}
		}
		turn.mu.Unlock()
	} else if isDone {
		// No active turn (e.g., stray late update outside a turn): never persist duplicate tool_result.
		emitToolResult = false
	}

	stateStr := "ACTIVE"
	if isFailed {
		stateStr = "ERROR"
	} else if status == "completed" {
		stateStr = "DONE"
	}
	step := &store.DeltaStepPayload{
		StepIndex:  stepIndex,
		State:      stateStr,
		StepType:   stepType,
		ToolCallID: tcID,
		ToolName:   toolName,
		Summary:    title,
		Parameters: rawArgs,
		Output:     outputText,
		Locations:  locs,
		DurationMs: durationMs,
	}

	if m.bus != nil {
		line := title
		if line == "" {
			line = toolName
		}
		m.bus.BroadcastDelta(sess.jamID, runID, "tool", "> "+line, step)
	}

	if emitToolResult {
		blocks := []store.ToolResultBlock{}
		if outputText != "" {
			blocks = append(blocks, store.ToolResultBlock{
				Type: "text",
				Text: outputText,
			})
		}
		if diffs := update.ExtractDiffs(); len(diffs) > 0 {
			blocks = append(blocks, store.ToolResultBlock{
				Type: "diff",
				Data: diffs,
			})
		}
		ev, err := m.store.AppendEvent(sess.jamID, "tool_result", map[string]any{
			"toolCallId": tcID,
			"toolName":   toolName,
			"blocks":     blocks,
			"locations":  locs,
			"isError":    isFailed,
			"durationMs": durationMs,
		})
		if err == nil && m.bus != nil {
			m.bus.BroadcastEvent(ev)
		}
	}
}

func (m *ACPManager) handlePermissionRequest(sess *jamSession, rawID json.RawMessage, req acp.PermissionRequest) {
	if sess == nil || sess.client == nil {
		return
	}

	// Atomically check shutdown / turn cancellation before registering to eliminate cancel races.
	m.mu.Lock()
	shutting := m.shutting.Load()
	m.mu.Unlock()
	sess.mu.Lock()
	turn := sess.activeTurn
	sessClosed := sess.closed
	sess.mu.Unlock()
	if shutting || sessClosed || (turn != nil && turn.isCancelled()) {
		_ = sess.client.RespondPermission(rawID, "", true)
		return
	}

	jam, capJam, ok := m.store.GetJamAndCaptainSnapshot(sess.jamID)
	captainID := sess.jamID
	if ok {
		captainID = captainIDForJam(jam)
	}

	opts := make([]store.AskOption, 0, len(req.Options))
	for _, o := range req.Options {
		opts = append(opts, store.AskOption{
			OptionID: o.OptionID,
			Name:     o.Name,
			Kind:     o.Kind,
		})
	}

	hasExplicitAlwaysOpt := false
	for _, opt := range opts {
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if (k == "allow_always" || id == "allow_always") && !strings.Contains(k, "reject") && !strings.Contains(k, "deny") {
			hasExplicitAlwaysOpt = true
			break
		}
	}

	rawInput := parseJSONAny(firstNonEmptyBytes(req.ToolCall.RawInput, req.ToolCall.Args))
	commandStr, pathStr := extractCommandAndPath(rawInput)
	diffs := req.ToolCall.ExtractDiffs()
	targetPaths, toolCwd := extractToolTargetsAndCwd(rawInput, req.ToolCall.Locations, diffs)
	if pathStr == "" && len(targetPaths) > 0 {
		pathStr = targetPaths[0]
	}
	effectiveMode := m.resolveEffectiveMode(jam, ok)
	dispatchMode := ""
	if m.store != nil {
		dispatchMode = m.store.GetSettings().DispatchMode
	}
	execCwd := strings.TrimSpace(sess.cwd)
	if execCwd == "" {
		execCwd = m.resolveJamCwd(jam)
	}
	evalInput := PermissionEvalInput{
		Jam:            jam,
		EffectiveMode:  effectiveMode,
		DispatchMode:   dispatchMode,
		ToolCall:       req.ToolCall,
		Command:        commandStr,
		ExecCwd:        execCwd,
		ToolCwd:        toolCwd,
		TargetPaths:    targetPaths,
		AuthorizedDirs: m.resolveEffectiveAdditionalDirs(jam),
		IsRemote:       isRemoteSSHJam(jam),
	}
	var (
		creationWorkspaceChecks []store.JamVersionCheck
		creationVersionChecks   []store.JamVersionCheck
	)
	if ok && m.store != nil {
		creationWorkspaceChecks = buildWorkspaceVersionChecksFromSnapshot(jam, capJam)
		creationVersionChecks = buildPermissionVersionChecks(jam, capJam)
	}
	toolKey, _ := permissionGrantKey(req.ToolCall, commandStr)
	eligibleForGrant := canUseSessionToolGrant(evalInput)
	if !eligibleForGrant {
		toolKey = ""
	}
	allowSessionGrant := eligibleForGrant && (!sess.isCustomEngine() || hasExplicitAlwaysOpt)
	hasGrant := allowSessionGrant && toolKey != "" && m.hasSessionToolPermission(sess.jamID, toolKey)
	evalInput.HasSessionToolGrant = hasGrant
	decision := EvaluatePermissionPolicy(evalInput)
	if decision == PermissionDecisionAutoAllow {
		if allowOptID := pickAutoAllowOptionID(opts); allowOptID != "" {
			if m.onBeforeFastPathPermissionRespond != nil {
				m.onBeforeFastPathPermissionRespond(sess.jamID)
			}
			responded := false
			if m.store != nil && len(creationVersionChecks) > 0 {
				if err := m.store.WithReadLockIfVersions(creationVersionChecks, func() {
					_ = sess.client.RespondPermission(rawID, allowOptID, false)
					responded = true
				}); err != nil {
					_ = sess.client.RespondPermission(rawID, "", true)
					return
				}
			}
			if !responded {
				_ = sess.client.RespondPermission(rawID, allowOptID, false)
			}
			return
		}
	}

	toolName := firstNonEmptyString(req.ToolCall.Name, req.ToolCall.Title, "工具调用")
	locs := mapACPLocations(req.ToolCall.Locations)
	title := buildPermissionTitle(toolName, req.ToolCall.Title, rawInput)

	var diffPreview *store.AskDiffPreview
	if len(diffs) > 0 {
		d := diffs[0]
		diffPreview = &store.AskDiffPreview{
			Path:    d.Path,
			OldText: d.OldText,
			NewText: d.NewText,
			Diff:    buildInlineDiffPreview(d),
		}
	}

	desc := buildPermissionDescription(req.ToolCall, toolName, commandStr, pathStr, locs)

	ask := store.PendingAsk{
		ID:                "ask_" + randomHexID(8),
		JamID:             sess.jamID,
		CaptainID:         captainID,
		Kind:              store.AskKindPermission,
		Status:            store.AskStatusLive,
		Title:             title,
		Description:       desc,
		ToolCallID:        req.ToolCall.ToolCallID,
		ToolName:          toolName,
		Command:           commandStr,
		AllowSessionGrant: &allowSessionGrant,
		Locations:         locs,
		DiffPreview:       diffPreview,
		Options:           opts,
		CreatedAt:         nowISO(),
	}

	savedAsk, err := m.store.UpsertAsk(ask)
	if err != nil {
		_ = sess.client.RespondPermission(rawID, "", true)
		return
	}

	pending := &pendingPermission{
		askID:             savedAsk.ID,
		jamID:             sess.jamID,
		toolKey:           toolKey,
		allowSessionGrant: allowSessionGrant,
		evalInput:         evalInput,
		workspaceChecks:   creationWorkspaceChecks,
		versionChecks:     creationVersionChecks,
		client:            sess.client,
		rawID:             append(json.RawMessage(nil), rawID...),
		options:           opts,
		respCh:            make(chan permissionDecision, 1),
	}

	m.mu.Lock()
	if m.shutting.Load() || sess.isClosed() || (turn != nil && turn.isCancelled()) {
		m.mu.Unlock()
		_, _ = m.store.DismissAsk(savedAsk.ID, "回合已取消")
		_ = sess.client.RespondPermission(rawID, "", true)
		return
	}
	pending.sessionGen = m.sessionGen[sess.jamID]
	m.permissions[savedAsk.ID] = pending
	m.mu.Unlock()

	if ok {
		updatedJam, _ := m.store.UpdateJam(jam.ID, func(j *store.Jam) {
			j.Status = store.JamStatusWaiting
			j.FinalState = "pending_user"
		})
		card, _ := m.store.BuildThreadCard(updatedJam.ID)
		patch := store.StatePatch{
			Asks:  []store.PendingAsk{savedAsk},
			Jams:  []store.Jam{updatedJam},
			Cards: []store.ThreadCard{card},
		}
		if updatedJam.Role == store.RoleCrew && updatedJam.TaskID != "" {
			if updatedTask, tOk := m.store.UpdateTask(updatedJam.TaskID, func(tk *store.CaptainTask) {
				if tk.Status == store.TaskStatusInProgress || tk.Status == store.TaskStatusTodo || tk.Status == store.TaskStatusWaiting {
					tk.Status = store.TaskStatusNeedsYou
				}
			}); tOk {
				patch.Tasks = []store.CaptainTask{updatedTask}
			}
		}
		if updatedJam.Role == store.RoleCrew && updatedJam.CaptainID != "" {
			if capCard, cOk := m.store.BuildThreadCard(updatedJam.CaptainID); cOk {
				patch.Cards = append(patch.Cards, capCard)
			}
		}
		if m.bus != nil {
			m.bus.BroadcastStatePatch(patch)
		}
	} else if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{
			Asks: []store.PendingAsk{savedAsk},
		})
	}
	m.syncTaskbar()

	// Block waiting for user response via ask.respond / ask.dismiss / cancel / shutdown.
	dec := <-pending.respCh
	if !dec.cancelled {
		if m.onBeforePostWaitPermissionRespond != nil {
			m.onBeforePostWaitPermissionRespond(pending.jamID, pending.askID)
		}
		checks := dec.versionChecks
		if len(checks) == 0 {
			checks = pending.versionChecks
		}
		responded := false
		if m.store != nil && len(checks) > 0 {
			if err := m.store.WithReadLockIfVersions(checks, func() {
				_ = sess.client.RespondPermission(pending.rawID, dec.optionID, false)
				responded = true
			}); err != nil {
				dec = permissionDecision{cancelled: true}
			}
		}
		if !responded {
			_ = sess.client.RespondPermission(pending.rawID, dec.optionID, dec.cancelled)
		}
	} else {
		_ = sess.client.RespondPermission(pending.rawID, dec.optionID, true)
	}
	m.syncTaskbar()
}

func (m *ACPManager) handleClientExit(sess *jamSession, exitErr error) {
	m.cancelPendingPermissionsForJam(sess.jamID)

	m.mu.Lock()
	if m.sessions[sess.jamID] == sess {
		delete(m.sessions, sess.jamID)
	}
	shutting := m.shutting.Load()
	m.mu.Unlock()

	sess.mu.Lock()
	sess.closed = true
	if sess.idleTimer != nil {
		sess.idleTimer.Stop()
		sess.idleTimer = nil
	}
	turn := sess.activeTurn
	sess.mu.Unlock()

	if !shutting && turn != nil && exitErr != nil {
		m.markTurnFailedOnce(sess.jamID, turn, "ACP_PROCESS_EXITED", exitErr.Error())
	}
}

func (m *ACPManager) recordAuthErrorIfNeeded(err error) {
	if !acp.IsAuthRequiredError(err) {
		return
	}
	rt := m.store.GetRuntimeStatus()
	rt.AcpReady = false
	rt.AuthRequired = true
	rt.Error = authRequiredGuideZH
	m.store.SetRuntimeStatus(rt)
	if m.bus != nil {
		m.bus.BroadcastStatePatch(store.StatePatch{
			RuntimeStatus: &rt,
		})
	}
}

func (m *ACPManager) markTurnFailedOnce(jamID string, turn *turnState, code, message string) {
	if turn != nil && !turn.failedOnce.CompareAndSwap(false, true) {
		return
	}
	m.markTurnFailed(jamID, code, message)
}

func (m *ACPManager) markTurnFailed(jamID, code, message string) {
	if _, ok := m.store.GetJam(jamID); !ok {
		return
	}
	ev, err := m.store.AppendEvent(jamID, "error", map[string]any{
		"code":        code,
		"message":     message,
		"recoverable": true,
	})
	if err == nil && m.bus != nil {
		m.bus.BroadcastEvent(ev)
	}

	updatedJam, ok := m.store.UpdateJam(jamID, func(j *store.Jam) {
		j.Status = store.JamStatusError
		j.FinalState = "error"
		j.ActiveRunStartedAt = ""
		j.LastSummary = compactSummary(message, 160)
	})
	if ok {
		m.emitJamAndCardPatch(updatedJam)
	}
	m.syncTaskbar()
}

func (m *ACPManager) emitJamAndCardPatch(jam store.Jam) {
	if m.bus == nil {
		return
	}
	patch := store.StatePatch{
		Jams: []store.Jam{jam},
	}
	if card, ok := m.store.BuildThreadCard(jam.ID); ok {
		patch.Cards = append(patch.Cards, card)
	}
	if jam.Role == store.RoleCrew && jam.CaptainID != "" {
		if capCard, ok := m.store.BuildThreadCard(jam.CaptainID); ok {
			patch.Cards = append(patch.Cards, capCard)
		}
	}
	m.bus.BroadcastStatePatch(patch)
}

func (m *ACPManager) syncTaskbar() {
	if m.bus != nil {
		m.bus.SyncTaskbar()
	}
}

func (s *jamSession) isClosed() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

func (s *jamSession) hasActiveTurn() bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeTurn != nil
}

func (s *jamSession) cancelActiveTurn() {
	s.mu.Lock()
	turn := s.activeTurn
	client := s.client
	sessionID := s.sessionID
	s.mu.Unlock()
	if turn != nil {
		turn.cancelNow()
	}
	if client != nil && sessionID != "" {
		_ = client.Cancel(sessionID)
	}
}

func (s *jamSession) closeWithSessionClose() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	if s.idleTimer != nil {
		s.idleTimer.Stop()
		s.idleTimer = nil
	}
	turn := s.activeTurn
	client := s.client
	sessionID := s.sessionID
	s.mu.Unlock()

	if turn != nil {
		turn.cancelNow()
	}
	if client != nil {
		if sessionID != "" {
			closeCtx, cancel := context.WithTimeout(context.Background(), closeSessionRPCTimeout)
			_ = client.CloseSession(closeCtx, sessionID)
			cancel()
		}
		_ = client.Close()
	}
}

// resolveJamCwd resolves a guaranteed-safe working directory for a Jam.
// NEVER falls back to os.Getwd() and ALWAYS intercepts store.IsRestrictedSystemDir(cwd).
// For remote_ssh jams, prioritizes settings.RemoteSSH.RemoteWorkspace without local os.Stat.
func (m *ACPManager) resolveJamCwd(jam store.Jam) string {
	if isRemoteSSHJam(jam) {
		settings := m.store.GetSettings()
		if settings.RemoteSSH != nil {
			if rw := strings.TrimSpace(settings.RemoteSSH.RemoteWorkspace); rw != "" {
				return rw
			}
		}
		if ws := strings.TrimSpace(jam.WorkspacePath); ws != "" && (strings.HasPrefix(ws, "/") || strings.HasPrefix(ws, "~")) {
			return ws
		}
	}

	if strings.TrimSpace(jam.WorktreeID) != "" || strings.TrimSpace(jam.ReviewTargetWorktreeID) != "" {
		if m.validateIsolatedWorktreeReady(jam) != nil {
			return ""
		}
		wtID := firstNonEmptyString(jam.WorktreeID, jam.ReviewTargetWorktreeID)
		wt, ok := m.store.GetWorktree(wtID)
		if !ok || wt.Status != "active" || strings.TrimSpace(wt.PendingOp) != "" {
			return ""
		}
		trimmed := strings.TrimSpace(wt.WtPath)
		if trimmed == "" || store.IsRestrictedSystemDir(trimmed) {
			return ""
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			return ""
		}
		abs = filepath.Clean(abs)
		if store.IsRestrictedSystemDir(abs) {
			return ""
		}
		if info, err := os.Stat(abs); err == nil && info.IsDir() {
			return abs
		}
		return ""
	}

	captainID := captainIDForJam(jam)
	capMeta, hasCap := m.store.GetCaptain(captainID)

	candidates := []string{jam.WorkspacePath}
	if hasCap {
		candidates = append(candidates, capMeta.DefaultWorkspacePath, capMeta.DriveDir)
	}

	for _, c := range candidates {
		trimmed := strings.TrimSpace(c)
		if trimmed == "" || store.IsRestrictedSystemDir(trimmed) {
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		if store.IsRestrictedSystemDir(abs) {
			continue
		}
		if info, err := os.Stat(abs); err == nil && info.IsDir() {
			return abs
		}
	}

	// Safe guaranteed fallback inside dataDir (Captain Drive or dedicated workspace dir).
	if captainID != "" {
		if driveDir, err := m.store.EnsureCaptainDrive(captainID, jam.Title); err == nil && !store.IsRestrictedSystemDir(driveDir) {
			return driveDir
		}
	}
	safeDir := filepath.Join(m.store.DataDir(), "workspace")
	_ = os.MkdirAll(safeDir, 0o755)
	return safeDir
}

// normalizeThoughtLevel normalizes UI/legacy thought levels for ACP (specifically mapping "max" -> "xhigh").
func normalizeThoughtLevel(tl string) string {
	trimmed := strings.TrimSpace(tl)
	if trimmed == "" {
		return ""
	}
	switch strings.ToLower(trimmed) {
	case "max", "xhigh":
		return "xhigh"
	case "high":
		return "high"
	case "medium":
		return "medium"
	case "low":
		return "low"
	default:
		return trimmed
	}
}

func splitAndNormalizeModelThought(modelID, explicitThought string) (family string, thought string) {
	trimmedModel := strings.TrimSpace(modelID)
	if store.IsCustomModelID(trimmedModel) {
		return store.FormatCustomModelID(trimmedModel), normalizeThoughtLevel(explicitThought)
	}
	if strings.HasSuffix(strings.ToLower(trimmedModel), "-max") && len(trimmedModel) > 4 {
		trimmedModel = trimmedModel[:len(trimmedModel)-4] + "-xhigh"
	}
	family, thought = acp.SplitModelAndThought(trimmedModel)
	thought = normalizeThoughtLevel(thought)
	if thought == "" && strings.TrimSpace(explicitThought) != "" {
		thought = normalizeThoughtLevel(explicitThought)
	}
	return family, thought
}

func syncConfigOptionsSnapshotValues(jam *store.Jam) {
	if jam == nil || len(jam.ConfigOptions) == 0 {
		return
	}
	family, _ := splitAndNormalizeModelThought(jam.Model, jam.AcpThoughtLevel)
	normThought := normalizeThoughtLevel(jam.AcpThoughtLevel)
	for i := range jam.ConfigOptions {
		key := strings.ToLower(strings.TrimSpace(jam.ConfigOptions[i].ID))
		cat := strings.ToLower(strings.TrimSpace(jam.ConfigOptions[i].Category))
		switch {
		case key == "mode" || cat == "mode":
			if strings.TrimSpace(jam.AcpMode) != "" {
				jam.ConfigOptions[i].CurrentValue = strings.TrimSpace(jam.AcpMode)
			}
		case key == "model" || cat == "model":
			if family != "" {
				jam.ConfigOptions[i].CurrentValue = family
			}
		case key == "thought_level" || cat == "thought_level":
			if normThought != "" {
				jam.ConfigOptions[i].CurrentValue = normThought
			}
		}
	}
}

func seedSessionAppliedConfig(sess *jamSession, opts []acp.ConfigOption) {
	if sess == nil || len(opts) == 0 {
		return
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	for _, opt := range opts {
		val := strings.TrimSpace(opt.CurrentValue)
		if val == "" {
			continue
		}
		switch opt.ID {
		case "mode":
			sess.appliedMode = val
		case "model":
			sess.appliedModel = val
		case "thought_level":
			sess.appliedThought = normalizeThoughtLevel(val)
		}
	}
}

func mergeConfigOptionMetadata(jam *store.Jam, opts []acp.ConfigOption) {
	if jam == nil || len(opts) == 0 {
		return
	}

	// Save full ConfigOptionSnapshot list so UI reads real ACP model & thought_level choices
	// without clobbering user's chosen AcpMode/Model/ThoughtLevel.
	snaps := make([]store.ConfigOptionSnapshot, 0, len(opts))
	var family string
	var thought string
	for _, opt := range opts {
		choices := make([]store.ConfigOptionChoice, 0, len(opt.Options))
		for _, ch := range opt.Options {
			choices = append(choices, store.ConfigOptionChoice{
				Value:       ch.Value,
				Name:        ch.Name,
				Description: ch.Description,
			})
		}
		curVal := opt.CurrentValue
		if opt.ID == "thought_level" {
			curVal = normalizeThoughtLevel(curVal)
		}
		if opt.ID == "model" && store.IsCustomModelID(jam.Model) {
			curVal = store.FormatCustomModelID(jam.Model)
		} else {
			switch opt.ID {
			case "mode":
				if strings.TrimSpace(jam.AcpMode) != "" {
					curVal = jam.AcpMode
				}
			case "model":
				if fam, _ := splitAndNormalizeModelThought(jam.Model, ""); fam != "" {
					curVal = fam
				}
			case "thought_level":
				if norm := normalizeThoughtLevel(jam.AcpThoughtLevel); norm != "" {
					curVal = norm
				}
			}
		}
		snaps = append(snaps, store.ConfigOptionSnapshot{
			ID:           opt.ID,
			Name:         opt.Name,
			Category:     opt.Category,
			Type:         opt.Type,
			CurrentValue: curVal,
			Options:      choices,
		})

		switch opt.ID {
		case "mode":
			if strings.TrimSpace(opt.CurrentValue) != "" && strings.TrimSpace(jam.AcpMode) == "" {
				jam.AcpMode = strings.TrimSpace(opt.CurrentValue)
			}
		case "model":
			if !store.IsCustomModelID(jam.Model) && strings.TrimSpace(jam.Model) == "" {
				family = strings.TrimSpace(opt.CurrentValue)
			}
		case "thought_level":
			if strings.TrimSpace(jam.AcpThoughtLevel) == "" {
				thought = normalizeThoughtLevel(opt.CurrentValue)
			}
		}
	}

	if len(snaps) > 0 {
		// Merge into existing config options by ID so partial set_config_option responses don't wipe other options.
		if len(jam.ConfigOptions) == 0 {
			jam.ConfigOptions = snaps
		} else {
			byID := make(map[string]int, len(jam.ConfigOptions))
			for i, existing := range jam.ConfigOptions {
				byID[existing.ID] = i
			}
			for _, incoming := range snaps {
				if idx, ok := byID[incoming.ID]; ok {
					if len(incoming.Options) == 0 && len(jam.ConfigOptions[idx].Options) > 0 {
						incoming.Options = jam.ConfigOptions[idx].Options
					}
					if incoming.Name == "" {
						incoming.Name = jam.ConfigOptions[idx].Name
					}
					if incoming.Category == "" {
						incoming.Category = jam.ConfigOptions[idx].Category
					}
					jam.ConfigOptions[idx] = incoming
				} else {
					byID[incoming.ID] = len(jam.ConfigOptions)
					jam.ConfigOptions = append(jam.ConfigOptions, incoming)
				}
			}
		}
	}

	if thought != "" {
		jam.AcpThoughtLevel = thought
	}
	if family != "" && !store.IsCustomModelID(jam.Model) {
		if store.IsCustomModelID(family) {
			jam.Model = store.FormatCustomModelID(family)
		} else {
			effectiveThought := thought
			if effectiveThought == "" {
				effectiveThought = normalizeThoughtLevel(jam.AcpThoughtLevel)
			}
			jam.Model = acp.JoinModelAndThought(family, effectiveThought)
		}
	}
}

func inferDefaultReasoning(modelID string) string {
	low := strings.ToLower(strings.TrimSpace(modelID))
	switch {
	case strings.Contains(low, "orchestrator-neon"):
		return "high"
	case strings.Contains(low, "orchestrator"):
		return "medium"
	default:
		_, tl := acp.SplitModelAndThought(modelID)
		return mapThoughtToReasoning(tl)
	}
}

// extractDiscoveredModelsFromSession parses authoritative `session/new.models.availableModels`
// first so each model keeps its exact supported effort tiers (e.g. Carbon/Claude have 3 tiers,
// Neon/Hydrogen have 4 tiers), and merges with existing catalog entries if `models` is absent
// (such as on session/resume).
func extractDiscoveredModelsFromSession(modelsRaw json.RawMessage, opts []acp.ConfigOption, existing []store.AntigravityModelInfo) []store.AntigravityModelInfo {
	trimmed := bytes.TrimSpace(modelsRaw)
	if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		var state acp.SessionModelsState
		if err := json.Unmarshal(trimmed, &state); err == nil && len(state.AvailableModels) > 0 {
			out := make([]store.AntigravityModelInfo, 0, len(state.AvailableModels))
			seen := make(map[string]bool, len(state.AvailableModels))
			for _, am := range state.AvailableModels {
				id := strings.TrimSpace(am.ModelID)
				if id == "" || seen[id] {
					continue
				}
				seen[id] = true
				label := strings.TrimSpace(am.Name)
				if label == "" {
					label = id
				}
				out = append(out, store.AntigravityModelInfo{
					ID:          id,
					DisplayName: label,
					Group:       inferModelGroup(id),
					Reasoning:   inferDefaultReasoning(id),
					Description: strings.TrimSpace(am.Description),
				})
			}
			if len(out) > 0 {
				return out
			}
		}
	}
	return mergeConfigOptionDiscovery(existing, opts)
}

// mergeConfigOptionDiscovery discovers brand-new model families from config_option_update
// without stripping existing effort variants when thought_level is omitted (e.g. Orchestrator)
// or scoped to a single active model.
func mergeConfigOptionDiscovery(existing []store.AntigravityModelInfo, opts []acp.ConfigOption) []store.AntigravityModelInfo {
	extracted := extractDiscoveredModels(opts)
	if len(extracted) == 0 {
		return nil
	}
	if len(existing) == 0 {
		return extracted
	}

	knownFamilies := make(map[string]bool, len(existing))
	knownIDs := make(map[string]bool, len(existing))
	for _, m := range existing {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		knownIDs[id] = true
		fam, _ := acp.SplitModelAndThought(id)
		if fam != "" {
			knownFamilies[fam] = true
		}
	}

	var additions []store.AntigravityModelInfo
	for _, cand := range extracted {
		fam, _ := acp.SplitModelAndThought(cand.ID)
		if knownIDs[cand.ID] || (fam != "" && knownFamilies[fam]) {
			continue
		}
		additions = append(additions, cand)
	}
	if len(additions) == 0 {
		return nil
	}
	merged := make([]store.AntigravityModelInfo, 0, len(existing)+len(additions))
	merged = append(merged, existing...)
	merged = append(merged, additions...)
	return merged
}

func extractDiscoveredModels(opts []acp.ConfigOption) []store.AntigravityModelInfo {
	var modelOpt *acp.ConfigOption
	var thoughtOpt *acp.ConfigOption
	for i := range opts {
		switch opts[i].ID {
		case "model":
			modelOpt = &opts[i]
		case "thought_level":
			thoughtOpt = &opts[i]
		}
	}
	if modelOpt == nil || len(modelOpt.Options) == 0 {
		return nil
	}

	out := make([]store.AntigravityModelInfo, 0, len(modelOpt.Options)*3)
	for _, mo := range modelOpt.Options {
		val := strings.TrimSpace(mo.Value)
		if val == "" {
			continue
		}
		group := inferModelGroup(val)
		if thoughtOpt != nil && len(thoughtOpt.Options) > 0 {
			_, splitThought := acp.SplitModelAndThought(val)
			expanded := false
			if splitThought == "" {
				for _, to := range thoughtOpt.Options {
					tl := normalizeThoughtLevel(to.Value)
					if tl == "" {
						continue
					}
					joined := acp.JoinModelAndThought(val, tl)
					if joined != val {
						expanded = true
						label := strings.TrimSpace(mo.Name)
						if label == "" {
							label = val
						}
						out = append(out, store.AntigravityModelInfo{
							ID:          joined,
							DisplayName: fmt.Sprintf("%s (%s)", label, formatThoughtLabel(tl)),
							Group:       group,
							Reasoning:   mapThoughtToReasoning(tl),
							Description: mo.Description,
						})
					}
				}
			}
			if expanded {
				continue
			}
		}

		label := strings.TrimSpace(mo.Name)
		if label == "" {
			label = val
		}
		_, tl := acp.SplitModelAndThought(val)
		out = append(out, store.AntigravityModelInfo{
			ID:          val,
			DisplayName: label,
			Group:       group,
			Reasoning:   mapThoughtToReasoning(tl),
			Description: mo.Description,
		})
	}
	return out
}

func inferModelGroup(modelID string) string {
	low := strings.ToLower(modelID)
	switch {
	case strings.Contains(low, "orchestrator"):
		return "Orchestrator"
	case strings.HasPrefix(low, "gemini-4"):
		return "Gemini 4"
	case strings.HasPrefix(low, "gemini-3.8"):
		return "Gemini 3.8"
	case strings.HasPrefix(low, "claude-") || strings.HasPrefix(low, "gpt-"):
		return "Partner"
	default:
		return "Antigravity"
	}
}

func formatThoughtLabel(tl string) string {
	switch strings.ToLower(strings.TrimSpace(tl)) {
	case "xhigh", "max":
		return "XHigh"
	case "high":
		return "High"
	case "medium":
		return "Medium"
	case "low":
		return "Low"
	default:
		return tl
	}
}

func mapThoughtToReasoning(tl string) string {
	switch strings.ToLower(strings.TrimSpace(tl)) {
	case "xhigh", "max":
		return "max"
	case "high":
		return "high"
	case "medium":
		return "medium"
	case "low":
		return "low"
	default:
		return "medium"
	}
}

func mapACPLocations(in []acp.ToolLocation) []store.AskLocation {
	if len(in) == 0 {
		return nil
	}
	out := make([]store.AskLocation, 0, len(in))
	for _, loc := range in {
		if strings.TrimSpace(loc.Path) == "" {
			continue
		}
		out = append(out, store.AskLocation{
			Path: loc.Path,
			Line: loc.Line,
		})
	}
	return out
}

func buildInlineDiffPreview(d acp.ToolCallContent) string {
	var sb strings.Builder
	p := strings.TrimSpace(d.Path)
	if p != "" {
		fmt.Fprintf(&sb, "--- a/%s\n+++ b/%s\n", p, p)
	}
	if d.OldText != "" {
		for _, line := range strings.Split(strings.ReplaceAll(d.OldText, "\r\n", "\n"), "\n") {
			sb.WriteByte('-')
			sb.WriteString(line)
			sb.WriteByte('\n')
		}
	}
	if d.NewText != "" {
		for _, line := range strings.Split(strings.ReplaceAll(d.NewText, "\r\n", "\n"), "\n") {
			sb.WriteByte('+')
			sb.WriteString(line)
			sb.WriteByte('\n')
		}
	}
	return sb.String()
}

var builtInCaptainMCPTools = map[string]struct{}{
	"dispatch_crew":     {},
	"list_crew":         {},
	"read_crew":         {},
	"message_crew":      {},
	"archive_crew":      {},
	"task_list":         {},
	"task_create":       {},
	"task_update":       {},
	"drive_read":        {},
	"drive_write":       {},
	"clarify_questions": {},
	"update_digest":     {},
}

var builtInCaptainMCPPrefixes = []string{
	"mcp_captain_",
	"mcp__captain__",
	"captain__",
	"mcp_captain-bridge_",
	"mcp__captain-bridge__",
	"captain:",
	"captain/",
	"captain.",
}

var builtInCrewMCPTools = map[string]struct{}{
	"report_to_captain": {},
	"issue_read":        {},
	"issue_update":      {},
	"clarify_questions": {},
	"worktree_diff":     {},
	"git_inspect":       {},
}

var builtInCrewMCPPrefixes = []string{
	"mcp_crew_",
	"mcp__crew__",
	"crew__",
	"crew:",
	"crew/",
	"crew.",
}

// isBuiltInCaptainMCPTool returns true STRICTLY when tc identifies one of the built-in
// Captain MCP tools WITH a recognized captain MCP server prefix. Bare unprefixed tool names
// are NEVER auto-approved to prevent external MCP shadowing.
func isBuiltInCaptainMCPTool(tc acp.PermissionToolCall) bool {
	return matchPrefixedMCPTool(tc, builtInCaptainMCPPrefixes, builtInCaptainMCPTools)
}

// isBuiltInCrewMCPTool returns true STRICTLY when tc identifies one of the built-in
// isolated Crew MCP tools WITH a recognized crew MCP server prefix.
func isBuiltInCrewMCPTool(tc acp.PermissionToolCall) bool {
	return matchPrefixedMCPTool(tc, builtInCrewMCPPrefixes, builtInCrewMCPTools)
}

func matchPrefixedMCPTool(tc acp.PermissionToolCall, prefixes []string, allowlist map[string]struct{}) bool {
	switch strings.ToLower(strings.TrimSpace(tc.Kind)) {
	case "execute", "edit", "write", "delete", "shell":
		return false
	}
	cand := strings.TrimSpace(tc.Name)
	if cand == "" {
		cand = strings.TrimSpace(tc.Title)
	}
	if cand == "" {
		return false
	}
	low := strings.ToLower(cand)
	for _, pref := range prefixes {
		if strings.HasPrefix(low, pref) {
			suffix := strings.TrimPrefix(low, pref)
			_, ok := allowlist[suffix]
			return ok
		}
	}
	return false
}

func pickPermissionOption(opts []store.AskOption, targetKindPrefix string) string {
	for _, opt := range opts {
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if strings.HasPrefix(k, targetKindPrefix) || strings.Contains(k, targetKindPrefix) || strings.Contains(id, targetKindPrefix) {
			return opt.OptionID
		}
	}
	return ""
}

func parseJSONAny(raw json.RawMessage) any {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return trimmed
	}
	return v
}

func extractToolOutput(rawOutput, content json.RawMessage) string {
	if s := strings.TrimSpace(string(rawOutput)); s != "" && s != "null" && s != "{}" && s != "[]" {
		var str string
		if err := json.Unmarshal(rawOutput, &str); err == nil {
			if strings.TrimSpace(str) != "" {
				return str
			}
		} else {
			var obj map[string]any
			if err := json.Unmarshal(rawOutput, &obj); err == nil {
				if len(obj) > 0 {
					for _, k := range []string{"output", "stdout", "text", "result", "message"} {
						if v, ok := obj[k].(string); ok && v != "" {
							return v
						}
					}
					if contentList, ok := obj["content"].([]any); ok && len(contentList) > 0 {
						var sb strings.Builder
						for _, item := range contentList {
							if m, ok := item.(map[string]any); ok {
								if txt, ok := m["text"].(string); ok && txt != "" {
									sb.WriteString(txt)
								}
							}
						}
						if sb.Len() > 0 {
							return sb.String()
						}
					}
					return s
				}
			} else {
				return s
			}
		}
	}

	// Fallback: parse structured content blocks (text and/or diff previews such as write_file rawOutput="{}").
	if len(content) > 0 {
		u := acp.SessionUpdate{Content: content}
		var parts []string
		if txt := strings.TrimSpace(u.ExtractText()); txt != "" {
			parts = append(parts, txt)
		}
		if diffs := u.ExtractDiffs(); len(diffs) > 0 {
			for _, d := range diffs {
				if preview := strings.TrimSpace(buildInlineDiffPreview(d)); preview != "" {
					parts = append(parts, preview)
				}
			}
		}
		if len(parts) > 0 {
			return strings.Join(parts, "\n\n")
		}
	}
	return ""
}

func extractToolTargetsAndCwd(rawInput any, locs []acp.ToolLocation, diffs []acp.ToolCallContent) ([]string, string) {
	seen := make(map[string]bool)
	var targets []string
	addTarget := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || seen[trimmed] {
			return
		}
		seen[trimmed] = true
		targets = append(targets, trimmed)
	}
	var toolCwd string
	if m, ok := rawInput.(map[string]any); ok {
		for _, k := range []string{"cwd", "Cwd", "workdir", "workingDirectory", "working_dir", "directory"} {
			if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
				toolCwd = strings.TrimSpace(v)
				break
			}
		}
		for _, k := range []string{"path", "filePath", "file_path", "TargetFile", "targetFile", "target_path", "file", "dest", "destination", "old_path", "new_path"} {
			if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
				addTarget(v)
			}
		}
		for _, ak := range []string{"paths", "files"} {
			if arr, ok := m[ak].([]any); ok {
				for _, item := range arr {
					if v, ok := item.(string); ok {
						addTarget(v)
					}
				}
			}
		}
	}
	for _, loc := range locs {
		addTarget(loc.Path)
	}
	for _, d := range diffs {
		addTarget(d.Path)
	}
	return targets, toolCwd
}

func extractCommandAndPath(rawInput any) (string, string) {
	m, ok := rawInput.(map[string]any)
	if !ok {
		return "", ""
	}
	var cmdStr, pathStr string
	for _, k := range []string{"command", "CommandLine", "cmd"} {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			cmdStr = strings.TrimSpace(v)
			break
		}
	}
	for _, k := range []string{"path", "filePath", "file_path", "TargetFile", "targetFile", "target_path", "file", "cwd", "workdir"} {
		if v, ok := m[k].(string); ok && strings.TrimSpace(v) != "" {
			pathStr = strings.TrimSpace(v)
			break
		}
	}
	return cmdStr, pathStr
}

func firstNonEmptyBytes(candidates ...json.RawMessage) json.RawMessage {
	for _, c := range candidates {
		if len(strings.TrimSpace(string(c))) > 0 {
			return c
		}
	}
	return nil
}

func firstNonEmptyString(candidates ...string) string {
	for _, c := range candidates {
		if strings.TrimSpace(c) != "" {
			return strings.TrimSpace(c)
		}
	}
	return ""
}

func mapStopReason(reason string) string {
	switch strings.ToLower(strings.TrimSpace(reason)) {
	case "end_turn", "stop":
		return "end_turn"
	case "tool_use":
		return "tool_use"
	case "cancelled", "canceled", "aborted":
		return "aborted"
	case "error":
		return "error"
	default:
		return "end_turn"
	}
}

func compactSummary(text string, maxRunes int) string {
	collapsed := strings.Join(strings.Fields(text), " ")
	if collapsed == "" {
		return ""
	}
	runes := []rune(collapsed)
	if len(runes) <= maxRunes {
		return collapsed
	}
	if maxRunes <= 1 {
		return string(runes[:maxRunes])
	}
	return strings.TrimSpace(string(runes[:maxRunes-1])) + "…"
}

func friendlyPermissionToolLabel(toolName string) string {
	low := strings.ToLower(strings.TrimSpace(toolName))
	switch {
	case low == "run_command" || low == "bash" || low == "shell" || low == "execute" || low == "execute_command":
		return "执行终端命令"
	case low == "command_status" || low == "send_command_input":
		return "向终端进程发送输入"
	case low == "edit_file" || low == "edit" || low == "write_file" || low == "write" || low == "write_to_file" ||
		low == "replace_file_content" || low == "multi_replace_file_content" || low == "apply_patch" || low == "create_file":
		return "修改工作区文件"
	case low == "delete_file" || low == "remove_file":
		return "删除工作区文件"
	case low == "read_file" || low == "read" || low == "view_file" || low == "grep_search" || low == "find_by_name" || low == "list_dir":
		return "读取或检索文件"
	case strings.HasPrefix(low, "mcp_") || strings.HasPrefix(low, "mcp__"):
		return "调用扩展工具 " + toolName
	case toolName == "":
		return "执行工具操作"
	default:
		return toolName
	}
}

func buildPermissionDescription(tc acp.PermissionToolCall, toolName, commandStr, pathStr string, locs []store.AskLocation) string {
	rawText := strings.TrimSpace(tc.ExtractText())
	if rawText != "" && !strings.HasPrefix(strings.ToLower(rawText), "antigravity acp ") {
		return rawText
	}
	target := strings.TrimSpace(pathStr)
	if target == "" && len(locs) > 0 {
		target = strings.TrimSpace(locs[0].Path)
	}
	low := strings.ToLower(strings.TrimSpace(toolName))
	switch {
	case isShellToolNameOrKind(low, strings.ToLower(strings.TrimSpace(tc.Kind))):
		return "请求在工作区执行终端命令，请确认命令内容与影响范围后放行。"
	case isFileEditToolCall(tc):
		if target != "" {
			return fmt.Sprintf("请求写入或修改文件：%s", target)
		}
		return "请求写入或修改工作区文件，请确认变更内容后放行。"
	case low == "delete_file" || low == "remove_file" || strings.EqualFold(strings.TrimSpace(tc.Kind), "delete"):
		if target != "" {
			return fmt.Sprintf("请求删除文件：%s", target)
		}
		return "请求删除工作区文件，删除后可能无法撤销，请仔细确认。"
	case strings.HasPrefix(low, "mcp_") || strings.HasPrefix(low, "mcp__"):
		return fmt.Sprintf("请求调用外部工具 %s，请确认是否允许继续。", toolName)
	default:
		if target != "" {
			return fmt.Sprintf("请求确认%s：%s", friendlyPermissionToolLabel(toolName), target)
		}
		return fmt.Sprintf("请求确认%s，请确认是否允许继续。", friendlyPermissionToolLabel(toolName))
	}
}

func buildPermissionTitle(toolName, rawTitle string, rawInput any) string {
	if m, ok := rawInput.(map[string]any); ok {
		for _, k := range []string{"toolSummary", "summary", "description"} {
			if s, ok := m[k].(string); ok {
				if summary := compactSummary(s, 80); summary != "" {
					return summary
				}
			}
		}
	}
	if cleaned := compactSummary(rawTitle, 80); cleaned != "" {
		return cleaned
	}
	return fmt.Sprintf("请求确认：%s", friendlyPermissionToolLabel(toolName))
}

func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func randomHexID(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
