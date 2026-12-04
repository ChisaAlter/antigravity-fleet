package store

import (
	"bytes"
	"container/list"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	stateFileName  = "state.json"
	avatarsDirName = "avatars"
	ulidAlphabet   = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
	gitCacheTTL    = 5 * time.Second
)

var (
	// ErrTaskCycle indicates a task dependency update would introduce a self-loop or cycle.
	ErrTaskCycle = errors.New("task dependency cycle detected")
	// ErrAskNotLive indicates an ask cannot be resolved or dismissed because it is no longer live.
	ErrAskNotLive = errors.New("pending ask is not live")
	// ErrInvalidTaskField indicates an invalid task status or priority value.
	ErrInvalidTaskField = errors.New("invalid task field")
	// ErrStaleConfigVersion indicates an expected jam ConfigVersion was superseded.
	ErrStaleConfigVersion = errors.New("stale config version")
)

// JamVersionCheck asserts expected ConfigVersion and/or WorkspaceVersion on a specific Jam inside an atomic store operation.
type JamVersionCheck struct {
	JamID                    string
	ExpectedConfigVersion    uint64
	CheckConfigVersion       bool
	ExpectedWorkspaceVersion uint64
	CheckWorkspaceVersion    bool
}

// persistedState is the lightweight v3 index stored atomically in state.json.
// Per-session timeline events live in append-only sessions/<jamId>.jsonl files.
type persistedState struct {
	SchemaVersion      int                      `json:"schemaVersion"`
	CrewDirsNormalized bool                     `json:"crewDirsNormalized,omitempty"`
	LatestSeq          int64                    `json:"latestSeq"`
	CaptainSeq       int64                    `json:"captainSeq"`
	CrewSeq          int64                    `json:"crewSeq"`
	NextSessionSeq   int                      `json:"nextSessionSeq"`
	TaskSeq          int64                    `json:"taskSeq"`
	Captains         []CaptainMeta            `json:"captains"`
	Jams             []Jam                    `json:"jams"`
	Tasks            []CaptainTask            `json:"tasks"`
	Asks             []PendingAsk             `json:"asks"`
	Worktrees        []WorktreeRecord         `json:"worktrees"`
	Settings         AppSettings              `json:"settings"`
	RuntimeStatus    RuntimeEnvironmentStatus `json:"runtimeStatus"`
	DiscoveredModels []AntigravityModelInfo   `json:"discoveredModels"`
}

// CreateCaptainParams defines inputs for CreateCaptain.
type CreateCaptainParams struct {
	Alias                string
	Avatar               string
	AccentColor          string
	Pinned               bool
	SortOrder            int
	GroupTag             string
	Archived             bool
	Description          string
	DefaultWorkspacePath string
	AdditionalDirs       []string
	Model                string
	AcpThoughtLevel      string
	AcpMode              string
	CrewOverrides        *CrewDefaultsConfig
	WorkflowPolicy       *WorkflowPolicy
}

// CreateCrewParams defines inputs for CreateCrew.
type CreateCrewParams struct {
	CaptainID              string
	Title                  string
	TitleSource            string
	WorkspacePath          string
	AdditionalDirs         []string
	WorktreeID             string
	Model                  string
	AcpThoughtLevel        string
	AcpMode                string
	AcpSessionID           string
	TaskID                 string
	CrewRole               string
	CrewTier               string
	CrewTierReason         string
	ExecutionTarget        string
	AssignedSkills         []string
	ReviewTargetWorktreeID string
}

// CreateSessionParams defines inputs for CreateSession.
type CreateSessionParams struct {
	Title           string
	WorkspacePath   string
	AdditionalDirs  []string
	Model           string
	AcpThoughtLevel string
	AcpMode         string
}

// CreateTaskParams defines inputs for CreateTask.
type CreateTaskParams struct {
	CaptainID      string
	ParentID       string
	OwnerJamID     string
	Title          string
	Description    string
	Status         string
	Priority       string
	AssigneeCrewID string
	AssigneeHuman  bool
	BlockedBy      []string
}

// UpdateTaskInput defines structured partial updates for UpdateTaskWithInput.
// ClearParentID / ClearAssigneeCrewID / ClearOwnerJamID allow explicitly clearing nullable fields.
type UpdateTaskInput struct {
	Title               *string
	Description         *string
	Status              *string
	Priority            *string
	ParentID            *string
	ClearParentID       bool
	AssigneeCrewID      *string
	ClearAssigneeCrewID bool
	OwnerJamID          *string
	ClearOwnerJamID     bool
	AssigneeHuman       *bool
	BlockedBy           *[]string
}

// DeleteJamResult reports everything removed or unbound by DeleteJamDetailed so callers
// can construct accurate StatePatch broadcasts (including RemovedWorktreeIDs, UpdatedWorktrees, and UpdatedTasks).
type DeleteJamResult struct {
	Found              bool
	DeletedJam         Jam
	RemovedJamIDs      []string
	RemovedCaptainIDs  []string
	RemovedTaskIDs     []string
	RemovedWorktreeIDs []string
	UpdatedWorktrees   []WorktreeRecord
	UpdatedTasks       []CaptainTask
}

type gitProbeEntry struct {
	isGit     bool
	branch    string
	checkedAt time.Time
}

// Store provides thread-safe v3 storage, JSONL event sharding, Captain Drive management,
// and atomic JSON index persistence for the desktop app.
type Store struct {
	mu                 sync.RWMutex
	dataDir            string
	statePath          string
	state              persistedState
	stateDirty         bool
	sessionsDirReady   bool
	interruptedNotices []InterruptedNotice
	lastSaveErr        error
	saveErrorHook      func(op string, err error)

	gitCacheMu sync.RWMutex
	gitCache   map[string]gitProbeEntry

	driveMu    sync.Mutex
	driveLocks map[string]*sync.Mutex

	eventCacheMu   sync.Mutex
	eventCacheList *list.List
	eventCacheMap  map[string]*list.Element

	sessionLocksMu sync.Mutex
	sessionLocks   map[string]*sync.Mutex
}

// ResolveDataDir resolves the desktop data directory in priority order:
// 1) explicit override, 2) CAPTAIN_DESKTOP_DATA_DIR, 3) %APPDATA%\WhiteholeDesktop.
func ResolveDataDir(override string) string {
	if p := strings.TrimSpace(override); p != "" {
		if abs, err := filepath.Abs(p); err == nil {
			return abs
		}
		return filepath.Clean(p)
	}
	if env := strings.TrimSpace(os.Getenv("CAPTAIN_DESKTOP_DATA_DIR")); env != "" {
		if abs, err := filepath.Abs(env); err == nil {
			return abs
		}
		return filepath.Clean(env)
	}
	if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
		return filepath.Join(appData, "WhiteholeDesktop")
	}
	if cfgDir, err := os.UserConfigDir(); err == nil && strings.TrimSpace(cfgDir) != "" {
		return filepath.Join(cfgDir, "WhiteholeDesktop")
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		switch runtime.GOOS {
		case "darwin":
			return filepath.Join(home, "Library", "Application Support", "WhiteholeDesktop")
		case "linux":
			return filepath.Join(home, ".config", "WhiteholeDesktop")
		default:
			return filepath.Join(home, "AppData", "Roaming", "WhiteholeDesktop")
		}
	}
	return filepath.Join(".", "WhiteholeDesktop")
}

// DefaultAntigravityModels returns the built-in Antigravity model catalog.
func DefaultAntigravityModels() []AntigravityModelInfo {
	return []AntigravityModelInfo{
		// Orchestrator
		{
			ID:          "gemini-pro-orchestrator-neon",
			DisplayName: "Orchestrator (Neon)",
			Group:       "Orchestrator",
			Reasoning:   "high",
			Description: "Antigravity 旗舰船长编排模型（Neon）",
		},
		{
			ID:          "gemini-pro-orchestrator-argon",
			DisplayName: "Orchestrator (Argon)",
			Group:       "Orchestrator",
			Reasoning:   "medium",
			Description: "Antigravity 均衡编排模型（Argon）",
		},
		{
			ID:          "gemini-pro-orchestrator",
			DisplayName: "Orchestrator (Carbon)",
			Group:       "Orchestrator",
			Reasoning:   "medium",
			Description: "Antigravity 标准编排模型（Carbon）",
		},
		// Gemini 4
		{ID: "gemini-4-neon-xhigh", DisplayName: "Gemini 4 Neon (XHigh)", Group: "Gemini 4", Reasoning: "max"},
		{ID: "gemini-4-neon-high", DisplayName: "Gemini 4 Neon (High)", Group: "Gemini 4", Reasoning: "high"},
		{ID: "gemini-4-neon-medium", DisplayName: "Gemini 4 Neon (Medium)", Group: "Gemini 4", Reasoning: "medium"},
		{ID: "gemini-4-neon-low", DisplayName: "Gemini 4 Neon (Low)", Group: "Gemini 4", Reasoning: "low"},
		{ID: "gemini-4-hydrogen-xhigh", DisplayName: "Gemini 4 Hydrogen (XHigh)", Group: "Gemini 4", Reasoning: "max"},
		{ID: "gemini-4-hydrogen-high", DisplayName: "Gemini 4 Hydrogen (High)", Group: "Gemini 4", Reasoning: "high"},
		{ID: "gemini-4-hydrogen-medium", DisplayName: "Gemini 4 Hydrogen (Medium)", Group: "Gemini 4", Reasoning: "medium"},
		{ID: "gemini-4-hydrogen-low", DisplayName: "Gemini 4 Hydrogen (Low)", Group: "Gemini 4", Reasoning: "low"},
		{ID: "gemini-4-carbon-high", DisplayName: "Gemini 4 Carbon (High)", Group: "Gemini 4", Reasoning: "high"},
		{ID: "gemini-4-carbon-medium", DisplayName: "Gemini 4 Carbon (Medium)", Group: "Gemini 4", Reasoning: "medium"},
		{ID: "gemini-4-carbon-low", DisplayName: "Gemini 4 Carbon (Low)", Group: "Gemini 4", Reasoning: "low"},
	}
}

func defaultAppSettings() AppSettings {
	pstackDetected, _, _ := DetectPstackPlugin()
	policy := DefaultWorkflowPolicy(pstackDetected)
	return AppSettings{
		ThemePreference:     DefaultTheme,
		DefaultModel:        DefaultModel,
		DefaultThoughtLevel: DefaultThoughtLevel,
		DefaultMode:         DefaultMode,
		DispatchMode:        DefaultDispatchMode,
		AutoWakeCaptain:     true,
		MaxConcurrentCrew:   DefaultMaxCrew,
		AutoCompactAt:       DefaultCompactAt,
		KnownProjects:       []WorkspaceOption{},
		WorkflowPolicy:      &policy,
	}
}

func freshV3State() persistedState {
	return persistedState{
		SchemaVersion:      SchemaVersion,
		CrewDirsNormalized: true,
		Captains:           []CaptainMeta{},
		Jams:               []Jam{},
		Tasks:              []CaptainTask{},
		Asks:               []PendingAsk{},
		Worktrees:          []WorktreeRecord{},
		Settings:           defaultAppSettings(),
		DiscoveredModels:   []AntigravityModelInfo{},
	}
}

// New opens or cleanly initializes a v3 Store at dataDir (or ResolveDataDir("") if empty).
// If state.json is missing, corrupt, or has schemaVersion < 3, it cleanly initializes an empty v3 state
// without creating .bak files or running legacy migrations.
func New(dataDir string) (*Store, error) {
	resolvedDir := ResolveDataDir(dataDir)
	if err := os.MkdirAll(resolvedDir, 0o755); err != nil {
		return nil, fmt.Errorf("create store dataDir %s: %w", resolvedDir, err)
	}

	s := &Store{
		dataDir:            resolvedDir,
		statePath:          filepath.Join(resolvedDir, stateFileName),
		state:              freshV3State(),
		interruptedNotices: []InterruptedNotice{},
		gitCache:           make(map[string]gitProbeEntry),
		driveLocks:         make(map[string]*sync.Mutex),
		eventCacheList:     list.New(),
		eventCacheMap:      make(map[string]*list.Element),
		sessionLocks:       make(map[string]*sync.Mutex),
	}

	s.sweepTempFilesLocked()
	if err := s.loadAndHealLocked(); err != nil {
		return nil, err
	}
	return s, nil
}

// DataDir returns the resolved store directory.
func (s *Store) DataDir() string {
	return s.dataDir
}

// AvatarsDir returns the directory storing locally uploaded captain avatar assets.
func (s *Store) AvatarsDir() string {
	return filepath.Join(s.dataDir, avatarsDirName)
}

func (s *Store) sweepTempFilesLocked() {
	for _, d := range []string{s.dataDir, s.sessionsDir(), s.AvatarsDir()} {
		entries, err := os.ReadDir(d)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if entry.IsDir() {
				continue
			}
			if strings.Contains(entry.Name(), ".tmp.") {
				_ = os.Remove(filepath.Join(d, entry.Name()))
			}
		}
	}
	drivesRoot := s.drivesRoot()
	if info, err := os.Lstat(drivesRoot); err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0 {
		_ = filepath.WalkDir(drivesRoot, func(path string, d os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if !d.IsDir() && strings.Contains(d.Name(), ".tmp.") {
				_ = os.Remove(path)
			}
			return nil
		})
	}
}

func (s *Store) loadAndHealLocked() error {
	raw, err := os.ReadFile(s.statePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			s.state = freshV3State()
			return nil
		}
		return fmt.Errorf("read state file %s: %w", s.statePath, err)
	}

	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		s.state = freshV3State()
		return s.saveLocked()
	}

	// Probe schemaVersion first so corrupt or < 3 state cleanly resets without .bak files.
	var probe struct {
		SchemaVersion int `json:"schemaVersion"`
	}
	if err := json.Unmarshal(trimmed, &probe); err != nil || probe.SchemaVersion < SchemaVersion {
		s.state = freshV3State()
		return s.saveLocked()
	}

	var loaded persistedState
	if err := json.Unmarshal(trimmed, &loaded); err != nil {
		s.state = freshV3State()
		return s.saveLocked()
	}

	s.normalizeStateLocked(&loaded)
	healed := s.healOnStartupLocked(&loaded)
	s.state = loaded

	if maxSeq := s.scanMaxSessionSeqLocked(); maxSeq > s.state.LatestSeq {
		s.state.LatestSeq = maxSeq
		healed = true
	}

	if healed {
		return s.saveLocked()
	}
	return nil
}

func normalizeDirCompareKey(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	clean := filepath.Clean(trimmed)
	if abs, err := filepath.Abs(clean); err == nil {
		clean = filepath.Clean(abs)
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(clean)
	}
	return clean
}

func (s *Store) healOnStartupLocked(st *persistedState) bool {
	now := nowISO()
	changed := false
	notices := make([]InterruptedNotice, 0)

	for i := range st.Jams {
		if st.Jams[i].Role == RoleCrew && !st.Jams[i].ExplicitAdditionalDirs && len(st.Jams[i].AdditionalDirs) > 0 {
			st.Jams[i].AdditionalDirs = nil
			st.Jams[i].WorkspaceVersion++
			st.Jams[i].AcpSessionID = ""
			changed = true
		}
	}
	if !st.CrewDirsNormalized {
		st.CrewDirsNormalized = true
		changed = true
	}

	for i := range st.Asks {
		if st.Asks[i].Status == AskStatusLive {
			st.Asks[i].Status = AskStatusDismissed
			if st.Asks[i].ResolvedAt == "" {
				st.Asks[i].ResolvedAt = now
			}
			changed = true
		}
	}
	for i := range st.Jams {
		prevStatus := st.Jams[i].Status
		if prevStatus == JamStatusWorking || prevStatus == "running" || prevStatus == JamStatusWaiting {
			st.Jams[i].Status = JamStatusIdle
			st.Jams[i].FinalState = "interrupted"
			st.Jams[i].ActiveRunStartedAt = ""
			st.Jams[i].UpdatedAt = now
			capID := st.Jams[i].CaptainID
			if st.Jams[i].Role == RoleCaptain {
				capID = st.Jams[i].ID
			}
			notices = append(notices, InterruptedNotice{
				JamID:          st.Jams[i].ID,
				CaptainID:      capID,
				Code:           st.Jams[i].Code,
				Title:          st.Jams[i].Title,
				PreviousStatus: prevStatus,
			})
			changed = true
		}
	}
	for i := range st.Worktrees {
		if st.Worktrees[i].ReviewStatus == WorktreeReviewRunning {
			st.Worktrees[i].ReviewStatus = WorktreeReviewNone
			st.Worktrees[i].ReviewCrewID = ""
			st.Worktrees[i].ReviewSummary = "应用重启时检测到上次独立审查中断，请重新发起审查"
			st.Worktrees[i].ReviewUpdatedAt = now
			changed = true
		}
	}
	cleanedProjects := normalizeKnownProjects(st.Settings.KnownProjects)
	if len(cleanedProjects) != len(st.Settings.KnownProjects) {
		st.Settings.KnownProjects = cleanedProjects
		changed = true
	}
	s.interruptedNotices = notices
	return changed
}

// InterruptedNotices returns a copy of startup-healed interrupted notices.
func (s *Store) InterruptedNotices() []InterruptedNotice {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]InterruptedNotice, len(s.interruptedNotices))
	copy(out, s.interruptedNotices)
	return out
}

// ClearInterruptedNotices dismisses startup-healed interrupted notices after the user acknowledges them.
func (s *Store) ClearInterruptedNotices() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.interruptedNotices = []InterruptedNotice{}
}

func (s *Store) normalizeStateLocked(st *persistedState) {
	st.SchemaVersion = SchemaVersion
	if st.NextSessionSeq < 0 {
		st.NextSessionSeq = 0
	}
	if st.Captains == nil {
		st.Captains = []CaptainMeta{}
	}
	driveByCapID := make(map[string]string, len(st.Captains))
	for i := range st.Captains {
		normalizeCaptain(&st.Captains[i])
		drive := strings.TrimSpace(st.Captains[i].DriveDir)
		if drive != "" {
			driveByCapID[st.Captains[i].JamID] = filepath.Clean(drive)
			if strings.TrimSpace(st.Captains[i].DefaultWorkspacePath) != "" &&
				strings.EqualFold(filepath.Clean(st.Captains[i].DefaultWorkspacePath), driveByCapID[st.Captains[i].JamID]) {
				st.Captains[i].DefaultWorkspacePath = ""
			}
		}
	}
	if st.Jams == nil {
		st.Jams = []Jam{}
	}
	for i := range st.Jams {
		normalizeJam(&st.Jams[i])
		if st.Jams[i].Role == RoleCaptain && strings.TrimSpace(st.Jams[i].WorkspacePath) != "" {
			capID := st.Jams[i].CaptainID
			if capID == "" {
				capID = st.Jams[i].ID
			}
			if drive, ok := driveByCapID[capID]; ok &&
				strings.EqualFold(filepath.Clean(st.Jams[i].WorkspacePath), drive) {
				st.Jams[i].WorkspacePath = ""
			}
		}
	}
	if st.Tasks == nil {
		st.Tasks = []CaptainTask{}
	}
	for i := range st.Tasks {
		normalizeTask(&st.Tasks[i])
	}
	if st.Asks == nil {
		st.Asks = []PendingAsk{}
	}
	for i := range st.Asks {
		normalizeAsk(&st.Asks[i])
	}
	if st.Worktrees == nil {
		st.Worktrees = []WorktreeRecord{}
	}
	if st.DiscoveredModels == nil {
		st.DiscoveredModels = []AntigravityModelInfo{}
	}
	st.Settings = mergeMissingSettingDefaults(st.Settings)
}

func normalizeCaptain(c *CaptainMeta) {
	c.AccentColor = strings.TrimSpace(c.AccentColor)
	c.GroupTag = strings.TrimSpace(c.GroupTag)
	if c.AdditionalDirs == nil {
		c.AdditionalDirs = []string{}
	}
	if c.CrewIDs == nil {
		c.CrewIDs = []string{}
	}
	c.CrewOverrides = normalizeCrewDefaultsConfig(c.CrewOverrides)
	c.WorkflowPolicy = normalizeWorkflowPolicy(c.WorkflowPolicy)
}

func normalizeJam(j *Jam) {
	if j.Role != RoleCaptain && j.Role != RoleCrew && j.Role != RoleSession {
		if j.CaptainID == "" {
			j.Role = RoleCaptain
		} else {
			j.Role = RoleCrew
		}
	}
	if j.TitleSource == "" {
		j.TitleSource = TitleSourceDefault
	}
	if j.Status == "" {
		j.Status = JamStatusIdle
	}
	j.CrewTier = strings.ToLower(strings.TrimSpace(j.CrewTier))
	if !IsValidCrewTier(j.CrewTier) {
		j.CrewTier = ""
	}
	if j.CrewTier == "" {
		j.CrewTierReason = ""
	} else {
		j.CrewTierReason = strings.TrimSpace(j.CrewTierReason)
	}
	if j.AdditionalDirs == nil {
		j.AdditionalDirs = []string{}
	}
	if j.AvailableCommands == nil {
		j.AvailableCommands = []AcpCommand{}
	}
	if j.ConfigOptions == nil {
		j.ConfigOptions = []ConfigOptionSnapshot{}
	}
	for i := range j.ConfigOptions {
		if j.ConfigOptions[i].Options == nil {
			j.ConfigOptions[i].Options = []ConfigOptionChoice{}
		}
	}
}

func normalizeTask(t *CaptainTask) {
	if !isValidTaskStatus(t.Status) {
		t.Status = TaskStatusTodo
	}
	if !isValidTaskPriority(t.Priority) {
		t.Priority = TaskPriorityNormal
	}
	if t.BlockedBy == nil {
		t.BlockedBy = []string{}
	}
	if t.Comments == nil {
		t.Comments = []TaskComment{}
	}
}

func normalizeAsk(a *PendingAsk) {
	if a.Kind == "" {
		a.Kind = AskKindPermission
	}
	if a.Status == "" {
		a.Status = AskStatusLive
	}
	if a.Locations == nil {
		a.Locations = []AskLocation{}
	}
	if a.Options == nil {
		a.Options = []AskOption{}
	}
	if a.DispatchPayload != nil && a.DispatchPayload.Tasks == nil {
		a.DispatchPayload.Tasks = []DispatchConfirmTask{}
	}
}

func mergeMissingSettingDefaults(cur AppSettings) AppSettings {
	def := defaultAppSettings()
	switch cur.ThemePreference {
	case "system", "light", "dark":
	default:
		cur.ThemePreference = def.ThemePreference
	}
	if strings.TrimSpace(cur.DefaultModel) == "" {
		cur.DefaultModel = def.DefaultModel
	}
	if strings.TrimSpace(cur.DefaultThoughtLevel) == "" {
		cur.DefaultThoughtLevel = def.DefaultThoughtLevel
	}
	if strings.TrimSpace(cur.DefaultMode) == "" {
		cur.DefaultMode = def.DefaultMode
	}
	switch cur.DispatchMode {
	case "auto_async", "confirm":
	default:
		cur.DispatchMode = def.DispatchMode
	}
	if cur.MaxConcurrentCrew <= 0 {
		cur.MaxConcurrentCrew = def.MaxConcurrentCrew
	} else if cur.MaxConcurrentCrew > MaxConcurrentCrewLimit {
		cur.MaxConcurrentCrew = MaxConcurrentCrewLimit
	}
	if cur.AutoCompactAt <= 0 {
		cur.AutoCompactAt = def.AutoCompactAt
	}
	cur.KnownProjects = normalizeKnownProjects(cur.KnownProjects)
	cur.CrewDefaults = normalizeCrewDefaultsConfig(cur.CrewDefaults)
	cur.RemoteSSH = normalizeRemoteSSHNodeConfig(cur.RemoteSSH)
	cur.CustomModels = normalizeCustomModels(cur.CustomModels)
	cur.SidebarPrefs = normalizeSidebarViewPrefs(cur.SidebarPrefs)
	if cur.WorkflowPolicy == nil {
		cur.WorkflowPolicy = cloneWorkflowPolicy(def.WorkflowPolicy)
	} else {
		cur.WorkflowPolicy = normalizeWorkflowPolicy(cur.WorkflowPolicy)
	}
	return cur
}

func (s *Store) saveLocked() error {
	if err := os.MkdirAll(s.dataDir, 0o755); err != nil {
		err = fmt.Errorf("ensure dataDir %s: %w", s.dataDir, err)
		s.lastSaveErr = err
		return err
	}
	s.state.SchemaVersion = SchemaVersion
	data, err := json.Marshal(s.state)
	if err != nil {
		err = fmt.Errorf("marshal state: %w", err)
		s.lastSaveErr = err
		return err
	}
	data = append(data, '\n')
	if err := writeFileAtomic(s.statePath, data, 0o600); err != nil {
		s.lastSaveErr = err
		return err
	}
	s.lastSaveErr = nil
	s.stateDirty = false
	return nil
}

// Close flushes any pending volatile state changes to state.json.
// Close is idempotent and safe to call multiple times.
func (s *Store) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.stateDirty {
		return s.saveLocked()
	}
	return nil
}

// LastSaveError returns the most recent persistence error encountered by saveLocked, or nil if the last save succeeded.
func (s *Store) LastSaveError() error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.lastSaveErr
}

// SetSaveErrorHook registers an optional callback invoked whenever a non-error-returning Store mutator fails to persist state.json.
func (s *Store) SetSaveErrorHook(fn func(op string, err error)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.saveErrorHook = fn
}

func notifySaveError(hook func(op string, err error), op string, err error) {
	log.Printf("[store] ERROR %s: saveLocked failed (in-memory change rolled back): %v", op, err)
	if hook != nil {
		hook(op, err)
	}
}

func writeFileAtomic(destPath string, data []byte, perm os.FileMode) error {
	tmpPath := fmt.Sprintf("%s.tmp.%s", destPath, randomHex(6))
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, perm)
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("write temp file: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close temp file: %w", err)
	}
	var renameErr error
	backoffs := []time.Duration{0, 10 * time.Millisecond, 25 * time.Millisecond, 50 * time.Millisecond}
	for _, d := range backoffs {
		if d > 0 {
			time.Sleep(d)
		}
		renameErr = os.Rename(tmpPath, destPath)
		if renameErr == nil {
			return nil
		}
	}
	_ = os.Remove(tmpPath)
	return fmt.Errorf("atomic rename file: %w", renameErr)
}

// NextSeq increments and persists the global event sequence counter.
// On persistence failure it rolls back LatestSeq, logs an error, and notifies the save error hook.
func (s *Store) NextSeq() int64 {
	seq, err := s.NextSeqE()
	if err != nil {
		s.mu.RLock()
		hook := s.saveErrorHook
		s.mu.RUnlock()
		notifySaveError(hook, "NextSeq", err)
		return 0
	}
	return seq
}

// NextSeqE increments and persists the global event sequence counter, returning any persistence error.
func (s *Store) NextSeqE() (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.state.LatestSeq
	s.state.LatestSeq++
	if err := s.saveLocked(); err != nil {
		s.state.LatestSeq = prev
		return 0, err
	}
	return s.state.LatestSeq, nil
}

// LatestSeq returns the current highest sequence number without incrementing it.
func (s *Store) LatestSeq() int64 {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.state.LatestSeq
}

// SetDiscoveredModels dynamically merges ACP-reported models into the model catalog and persists.
// On persistence failure it rolls back in-memory state, logs an error, and notifies the save error hook.
func (s *Store) SetDiscoveredModels(models []AntigravityModelInfo) {
	if err := s.SetDiscoveredModelsE(models); err != nil {
		s.mu.RLock()
		hook := s.saveErrorHook
		s.mu.RUnlock()
		notifySaveError(hook, "SetDiscoveredModels", err)
	}
}

// SetDiscoveredModelsE dynamically merges ACP-reported models into the model catalog and persists, returning any error.
func (s *Store) SetDiscoveredModelsE(models []AntigravityModelInfo) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	copied := make([]AntigravityModelInfo, 0, len(models))
	for _, m := range models {
		if strings.TrimSpace(m.ID) == "" {
			continue
		}
		copied = append(copied, m)
	}
	if slices.Equal(s.state.DiscoveredModels, copied) {
		return nil
	}
	prev := s.state.DiscoveredModels
	s.state.DiscoveredModels = copied
	if err := s.saveLocked(); err != nil {
		s.state.DiscoveredModels = prev
		return err
	}
	return nil
}

// Models returns the merged catalog of built-in and ACP-discovered models.
func (s *Store) Models() []AntigravityModelInfo {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.mergedModelsLocked()
}

func (s *Store) mergedModelsLocked() []AntigravityModelInfo {
	base := DefaultAntigravityModels()
	if len(s.state.DiscoveredModels) == 0 {
		return base
	}
	defaultsByID := make(map[string]AntigravityModelInfo, len(base))
	for _, m := range base {
		defaultsByID[m.ID] = m
	}
	out := make([]AntigravityModelInfo, 0, len(s.state.DiscoveredModels))
	seen := make(map[string]bool, len(s.state.DiscoveredModels))
	for _, dm := range s.state.DiscoveredModels {
		id := strings.TrimSpace(dm.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		dm.ID = id
		if def, ok := defaultsByID[id]; ok {
			if strings.TrimSpace(dm.DisplayName) == "" {
				dm.DisplayName = def.DisplayName
			}
			if strings.TrimSpace(dm.Group) == "" {
				dm.Group = def.Group
			}
			if strings.TrimSpace(dm.Reasoning) == "" {
				dm.Reasoning = def.Reasoning
			}
			if strings.TrimSpace(dm.Description) == "" {
				dm.Description = def.Description
			}
		}
		if strings.TrimSpace(dm.DisplayName) == "" {
			dm.DisplayName = id
		}
		if strings.TrimSpace(dm.Group) == "" {
			dm.Group = "Antigravity"
		}
		out = append(out, dm)
	}
	if len(out) == 0 {
		return base
	}
	return out
}

// SetRuntimeStatus updates and persists the runtime environment status.
// On persistence failure it rolls back in-memory state, logs an error, and notifies the save error hook.
func (s *Store) SetRuntimeStatus(status RuntimeEnvironmentStatus) {
	if err := s.SetRuntimeStatusE(status); err != nil {
		s.mu.RLock()
		hook := s.saveErrorHook
		s.mu.RUnlock()
		notifySaveError(hook, "SetRuntimeStatus", err)
	}
}

// SetRuntimeStatusE updates and persists the runtime environment status, returning any error.
func (s *Store) SetRuntimeStatusE(status RuntimeEnvironmentStatus) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	status.CloudAcpSupported = false
	if s.state.RuntimeStatus == status {
		return nil
	}
	prev := s.state.RuntimeStatus
	s.state.RuntimeStatus = status
	if err := s.saveLocked(); err != nil {
		s.state.RuntimeStatus = prev
		return err
	}
	return nil
}

// GetRuntimeStatus returns the current runtime environment status.
func (s *Store) GetRuntimeStatus() RuntimeEnvironmentStatus {
	s.mu.RLock()
	defer s.mu.RUnlock()
	st := s.state.RuntimeStatus
	st.CloudAcpSupported = false
	return st
}

// CreateCaptain creates a Captain Jam, its CaptainMeta record, and initializes its Captain Drive.
// If params.Description is non-empty, it is written into the "职责定位" section of AGENTS.md.
func (s *Store) CreateCaptain(params CreateCaptainParams) (Jam, CaptainMeta, error) {
	wsPath := strings.TrimSpace(params.DefaultWorkspacePath)
	if wsPath != "" {
		if err := ValidateWorkspaceDir(wsPath); err != nil {
			return Jam{}, CaptainMeta{}, err
		}
	}
	additionalDirs := normalizeStringList(params.AdditionalDirs)
	for _, d := range additionalDirs {
		if err := ValidateWorkspaceDir(d); err != nil {
			return Jam{}, CaptainMeta{}, fmt.Errorf("additional directory invalid: %w", err)
		}
	}

	// Probe git metadata outside s.mu.Lock() so no filesystem/git probing blocks the global lock.
	var wsIsGit bool
	var wsBranch string
	if wsPath != "" && !s.isInternalPath(wsPath) {
		wsIsGit, wsBranch = s.probeGitWorkspace(wsPath)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	alias := strings.TrimSpace(params.Alias)
	if alias == "" {
		alias = "船长工作区"
	}
	avatar := strings.TrimSpace(params.Avatar)
	if avatar == "" {
		avatar = "helm"
	}
	model := strings.TrimSpace(params.Model)
	if model == "" {
		model = s.state.Settings.DefaultModel
	}
	thoughtLevel := strings.TrimSpace(params.AcpThoughtLevel)
	if thoughtLevel == "" {
		thoughtLevel = s.state.Settings.DefaultThoughtLevel
	}
	acpMode := strings.TrimSpace(params.AcpMode)
	if acpMode == "" {
		acpMode = strings.TrimSpace(s.state.Settings.DefaultMode)
	}
	if acpMode == "" {
		acpMode = DefaultMode
	}

	id := newPrefixedID("cap")
	description := strings.TrimSpace(params.Description)
	driveDir, err := s.EnsureCaptainDriveWithDesc(id, alias, description)
	if err != nil {
		return Jam{}, CaptainMeta{}, fmt.Errorf("init captain drive: %w", err)
	}

	prevCapSeq := s.state.CaptainSeq
	prevJamsLen := len(s.state.Jams)
	prevCapsLen := len(s.state.Captains)
	prevKnown := cloneWorkspaceOptions(s.state.Settings.KnownProjects)

	s.state.CaptainSeq++
	now := nowISO()

	jam := Jam{
		ID:                id,
		Code:              fmt.Sprintf("CAP-%d", s.state.CaptainSeq),
		Role:              RoleCaptain,
		Title:             alias,
		TitleSource:       TitleSourceManual,
		WorkspacePath:     wsPath,
		AdditionalDirs:    cloneStringSlice(additionalDirs),
		Model:             model,
		AcpThoughtLevel:   thoughtLevel,
		AcpMode:           acpMode,
		AvailableCommands: []AcpCommand{},
		ConfigOptions:     []ConfigOptionSnapshot{},
		Status:            JamStatusIdle,
		CreatedAt:         now,
		UpdatedAt:         now,
	}

	meta := CaptainMeta{
		JamID:                id,
		Alias:                alias,
		Avatar:               avatar,
		AccentColor:          strings.TrimSpace(params.AccentColor),
		Pinned:               params.Pinned,
		SortOrder:            params.SortOrder,
		GroupTag:             strings.TrimSpace(params.GroupTag),
		Archived:             params.Archived,
		Description:          description,
		DefaultWorkspacePath: wsPath,
		AdditionalDirs:       cloneStringSlice(additionalDirs),
		DriveDir:             driveDir,
		Paused:               false,
		CrewIDs:              []string{},
		CrewOverrides:        normalizeCrewDefaultsConfig(cloneCrewDefaultsConfig(params.CrewOverrides)),
		WorkflowPolicy:       normalizeWorkflowPolicy(cloneWorkflowPolicy(params.WorkflowPolicy)),
		CreatedAt:            now,
		UpdatedAt:            now,
	}

	s.state.Jams = append(s.state.Jams, jam)
	s.state.Captains = append(s.state.Captains, meta)
	if wsPath != "" && wsPath != driveDir {
		s.addKnownProjectLocked(wsPath, wsIsGit, wsBranch)
	}

	if err := s.saveLocked(); err != nil {
		s.state.CaptainSeq = prevCapSeq
		s.state.Jams = s.state.Jams[:prevJamsLen]
		s.state.Captains = s.state.Captains[:prevCapsLen]
		s.state.Settings.KnownProjects = prevKnown
		_ = s.DeleteCaptainDrive(id)
		return Jam{}, CaptainMeta{}, err
	}
	return cloneJam(jam), cloneCaptain(meta), nil
}

// CreateCrew creates a Crew Jam under an existing Captain and links it to CaptainMeta.CrewIDs.
func (s *Store) CreateCrew(params CreateCrewParams) (Jam, ThreadCard, error) {
	rawWsPath := strings.TrimSpace(params.WorkspacePath)
	if rawWsPath != "" && IsRestrictedSystemDir(rawWsPath) {
		return Jam{}, ThreadCard{}, fmt.Errorf("workspace path is a restricted system directory: %s", rawWsPath)
	}
	rawAdditional := normalizeStringList(params.AdditionalDirs)
	for _, d := range rawAdditional {
		if IsRestrictedSystemDir(d) {
			return Jam{}, ThreadCard{}, fmt.Errorf("additional directory is a restricted system directory: %s", d)
		}
	}

	var preProbed bool
	var wsIsGit bool
	var wsBranch string
	if rawWsPath != "" && strings.TrimSpace(params.WorktreeID) == "" && !s.isInternalPath(rawWsPath) {
		wsIsGit, wsBranch = s.probeGitWorkspace(rawWsPath)
		preProbed = true
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	captainID := strings.TrimSpace(params.CaptainID)
	if captainID == "" {
		return Jam{}, ThreadCard{}, errors.New("captainId is required for crew jam")
	}

	var capJam *Jam
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == captainID && s.state.Jams[i].Role == RoleCaptain {
			capJam = &s.state.Jams[i]
			break
		}
	}
	if capJam == nil {
		return Jam{}, ThreadCard{}, fmt.Errorf("captain jam not found: %s", captainID)
	}

	wsPath := rawWsPath
	if wsPath == "" {
		wsPath = capJam.WorkspacePath
	}
	if wsPath != "" && IsRestrictedSystemDir(wsPath) {
		return Jam{}, ThreadCard{}, fmt.Errorf("workspace path is a restricted system directory: %s", wsPath)
	}

	additionalDirs := rawAdditional
	for _, d := range additionalDirs {
		if IsRestrictedSystemDir(d) {
			return Jam{}, ThreadCard{}, fmt.Errorf("additional directory is a restricted system directory: %s", d)
		}
	}

	title := strings.TrimSpace(params.Title)
	titleSource := strings.TrimSpace(params.TitleSource)
	if title == "" {
		title = "船员任务"
		if titleSource == "" {
			titleSource = TitleSourceDefault
		}
	} else if titleSource == "" {
		titleSource = TitleSourceManual
	}

	crewRole := strings.ToLower(strings.TrimSpace(params.CrewRole))
	crewTier := strings.ToLower(strings.TrimSpace(params.CrewTier))
	if !IsValidCrewTier(crewTier) {
		crewTier = ""
	}
	crewTierReason := ""
	if crewTier != "" {
		crewTierReason = strings.TrimSpace(params.CrewTierReason)
	}
	execTarget := strings.ToLower(strings.TrimSpace(params.ExecutionTarget))
	assignedSkills := normalizeStringList(params.AssignedSkills)
	if len(assignedSkills) == 0 {
		assignedSkills = nil
	}
	reviewTargetWtID := strings.TrimSpace(params.ReviewTargetWorktreeID)

	model := strings.TrimSpace(params.Model)
	thoughtLevel := strings.TrimSpace(params.AcpThoughtLevel)
	acpMode := strings.TrimSpace(params.AcpMode)

	hasCrewConfig := crewRole != "" || crewTier != "" || s.state.Settings.CrewDefaults != nil
	if !hasCrewConfig {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == captainID && s.state.Captains[i].CrewOverrides != nil {
				hasCrewConfig = true
				break
			}
		}
	}
	explicitCustomModel := IsCustomModelID(model)
	if hasCrewConfig {
		resolved, _ := s.resolveCrewProfileLocked(captainID, crewRole, crewTier)
		if model == "" {
			model = resolved.Model
		}
		if thoughtLevel == "" && !explicitCustomModel {
			thoughtLevel = resolved.ThoughtLevel
		}
		if acpMode == "" {
			acpMode = resolved.Mode
		}
		if execTarget == "" && resolved.ExecutionTarget != "" {
			execTarget = resolved.ExecutionTarget
		}
	}
	if model == "" {
		model = s.state.Settings.DefaultModel
	}
	if thoughtLevel == "" && !IsCustomModelID(model) {
		thoughtLevel = s.state.Settings.DefaultThoughtLevel
	}
	if acpMode == "" {
		acpMode = strings.TrimSpace(s.state.Settings.DefaultMode)
	}
	if acpMode == "" {
		acpMode = DefaultMode
	}

	prevCrewSeq := s.state.CrewSeq
	prevJamsLen := len(s.state.Jams)
	prevKnown := cloneWorkspaceOptions(s.state.Settings.KnownProjects)
	capIdx := -1
	var prevCap CaptainMeta
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == captainID {
			capIdx = i
			prevCap = cloneCaptain(s.state.Captains[i])
			break
		}
	}

	s.state.CrewSeq++
	id := newPrefixedID("crew")
	now := nowISO()

	jam := Jam{
		ID:                     id,
		Code:                   fmt.Sprintf("CREW-%d", s.state.CrewSeq),
		Role:                   RoleCrew,
		CaptainID:              captainID,
		Title:                  title,
		TitleSource:            titleSource,
		AcpSessionID:           strings.TrimSpace(params.AcpSessionID),
		WorkspacePath:          wsPath,
		AdditionalDirs:         additionalDirs,
		ExplicitAdditionalDirs: len(additionalDirs) > 0,
		WorktreeID:             strings.TrimSpace(params.WorktreeID),
		Model:                  model,
		AcpThoughtLevel:        thoughtLevel,
		AcpMode:                acpMode,
		CrewRole:               crewRole,
		CrewTier:               crewTier,
		CrewTierReason:         crewTierReason,
		ExecutionTarget:        execTarget,
		AssignedSkills:         assignedSkills,
		ReviewTargetWorktreeID: reviewTargetWtID,
		AvailableCommands:      []AcpCommand{},
		ConfigOptions:          []ConfigOptionSnapshot{},
		Status:                 JamStatusIdle,
		TaskID:                 strings.TrimSpace(params.TaskID),
		CreatedAt:              now,
		UpdatedAt:              now,
	}

	s.state.Jams = append(s.state.Jams, jam)
	if capIdx >= 0 {
		if !containsString(s.state.Captains[capIdx].CrewIDs, id) {
			s.state.Captains[capIdx].CrewIDs = append(s.state.Captains[capIdx].CrewIDs, id)
		}
		s.state.Captains[capIdx].UpdatedAt = now
	}

	if wsPath != "" && jam.WorktreeID == "" && !s.isInternalPath(wsPath) {
		if !preProbed {
			wsIsGit, wsBranch = s.cachedGitWorkspace(wsPath)
		}
		s.addKnownProjectLocked(wsPath, wsIsGit, wsBranch)
	}

	if err := s.saveLocked(); err != nil {
		s.state.CrewSeq = prevCrewSeq
		s.state.Jams = s.state.Jams[:prevJamsLen]
		if capIdx >= 0 {
			s.state.Captains[capIdx] = prevCap
		}
		s.state.Settings.KnownProjects = prevKnown
		return Jam{}, ThreadCard{}, err
	}
	card := s.buildThreadCardLocked(jam)
	return cloneJam(jam), card, nil
}

// CreateSession creates a standalone Capy-style session Jam ("session" role, THR-N code,
// thr_ ID prefix) without requiring a parent Captain. WorkspacePath may be left empty and bound later.
func (s *Store) CreateSession(params CreateSessionParams) (Jam, error) {
	wsPath := strings.TrimSpace(params.WorkspacePath)
	if wsPath != "" {
		if err := ValidateWorkspaceDir(wsPath); err != nil {
			return Jam{}, err
		}
	}
	additionalDirs := normalizeStringList(params.AdditionalDirs)
	for _, d := range additionalDirs {
		if err := ValidateWorkspaceDir(d); err != nil {
			return Jam{}, fmt.Errorf("additional directory invalid: %w", err)
		}
	}

	var wsIsGit bool
	var wsBranch string
	if wsPath != "" && !s.isInternalPath(wsPath) {
		wsIsGit, wsBranch = s.probeGitWorkspace(wsPath)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	title := strings.TrimSpace(params.Title)
	titleSource := TitleSourceManual
	if title == "" {
		title = "新会话"
		titleSource = TitleSourceDefault
	}

	model := strings.TrimSpace(params.Model)
	if model == "" {
		model = strings.TrimSpace(s.state.Settings.DefaultModel)
	}
	if model == "" {
		model = DefaultModel
	}
	thoughtLevel := strings.TrimSpace(params.AcpThoughtLevel)
	if thoughtLevel == "" {
		thoughtLevel = strings.TrimSpace(s.state.Settings.DefaultThoughtLevel)
	}
	if thoughtLevel == "" {
		thoughtLevel = DefaultThoughtLevel
	}
	acpMode := strings.TrimSpace(params.AcpMode)
	if acpMode == "" {
		acpMode = strings.TrimSpace(s.state.Settings.DefaultMode)
	}
	if acpMode == "" {
		acpMode = DefaultMode
	}

	prevSessionSeq := s.state.NextSessionSeq
	prevJamsLen := len(s.state.Jams)
	prevKnown := cloneWorkspaceOptions(s.state.Settings.KnownProjects)

	s.state.NextSessionSeq++
	id := newPrefixedID("thr")
	now := nowISO()

	jam := Jam{
		ID:                id,
		Code:              fmt.Sprintf("THR-%d", s.state.NextSessionSeq),
		Role:              RoleSession,
		CaptainID:         "",
		Title:             title,
		TitleSource:       titleSource,
		WorkspacePath:     wsPath,
		AdditionalDirs:    cloneStringSlice(additionalDirs),
		Model:             model,
		AcpThoughtLevel:   thoughtLevel,
		AcpMode:           acpMode,
		AvailableCommands: []AcpCommand{},
		ConfigOptions:     []ConfigOptionSnapshot{},
		Status:            JamStatusIdle,
		CreatedAt:         now,
		UpdatedAt:         now,
	}

	s.state.Jams = append(s.state.Jams, jam)
	if wsPath != "" && !s.isInternalPath(wsPath) {
		s.addKnownProjectLocked(wsPath, wsIsGit, wsBranch)
	}

	if err := s.saveLocked(); err != nil {
		s.state.NextSessionSeq = prevSessionSeq
		s.state.Jams = s.state.Jams[:prevJamsLen]
		s.state.Settings.KnownProjects = prevKnown
		return Jam{}, err
	}
	return cloneJam(jam), nil
}

// ListSessions returns all standalone Session Jams ordered by UpdatedAt descending.
func (s *Store) ListSessions() []Jam {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []Jam{}
	for _, j := range s.state.Jams {
		if j.Role == RoleSession {
			out = append(out, cloneJam(j))
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

// ArchiveSession marks an idle/settled standalone Session Jam as archived and persists atomically.
func (s *Store) ArchiveSession(sessionJamID string) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == sessionJamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, fmt.Errorf("session jam not found: %s", sessionJamID)
	}
	j := &s.state.Jams[jamIdx]
	if j.Role != RoleSession {
		return Jam{}, fmt.Errorf("jam %s is not a session jam", sessionJamID)
	}
	if j.Status == JamStatusWorking || j.Status == JamStatusWaiting {
		return Jam{}, fmt.Errorf("session jam %s is currently active (%s)", sessionJamID, j.Status)
	}

	prevJam := cloneJam(*j)
	now := nowISO()
	j.Status = JamStatusArchived
	j.FinalState = "archived"
	if j.SettledAt == "" {
		j.SettledAt = now
	}
	j.ActiveRunStartedAt = ""
	j.UpdatedAt = now

	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prevJam
		return Jam{}, err
	}
	return cloneJam(*j), nil
}

// UnarchiveSession restores an archived/settled standalone Session Jam back to active idle status.
func (s *Store) UnarchiveSession(sessionJamID string) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == sessionJamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, fmt.Errorf("session jam not found: %s", sessionJamID)
	}
	j := &s.state.Jams[jamIdx]
	if j.Role != RoleSession {
		return Jam{}, fmt.Errorf("jam %s is not a session jam", sessionJamID)
	}
	if j.Status == JamStatusWorking || j.Status == JamStatusWaiting {
		return Jam{}, fmt.Errorf("session jam %s is already active (%s)", sessionJamID, j.Status)
	}

	prevJam := cloneJam(*j)
	now := nowISO()
	j.Status = JamStatusIdle
	j.FinalState = ""
	j.SettledAt = ""
	j.ActiveRunStartedAt = ""
	j.UpdatedAt = now

	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prevJam
		return Jam{}, err
	}
	return cloneJam(*j), nil
}

// PromoteSessionToCaptain promotes an existing standalone Session Jam in-place into a Captain Jam,
// creating its CaptainMeta and initializing its Captain Drive (writing description into AGENTS.md)
// while preserving the Jam ID, all JSONL timeline events, and AcpSessionID intact.
func (s *Store) PromoteSessionToCaptain(sessionJamID, alias, description, avatar string) (CaptainMeta, Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	targetID := strings.TrimSpace(sessionJamID)
	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == targetID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return CaptainMeta{}, Jam{}, fmt.Errorf("session jam not found: %s", sessionJamID)
	}
	if s.state.Jams[jamIdx].Role != RoleSession {
		return CaptainMeta{}, Jam{}, fmt.Errorf("jam %s is not a standalone session (role=%s)", targetID, s.state.Jams[jamIdx].Role)
	}
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == targetID {
			return CaptainMeta{}, Jam{}, fmt.Errorf("captain meta already exists for jam: %s", targetID)
		}
	}

	cur := cloneJam(s.state.Jams[jamIdx])
	cleanAlias := strings.TrimSpace(alias)
	if cleanAlias == "" {
		if t := strings.TrimSpace(cur.Title); t != "" && t != "新会话" {
			cleanAlias = t
		} else {
			cleanAlias = "船长工作区"
		}
	}
	cleanAvatar := strings.TrimSpace(avatar)
	if cleanAvatar == "" {
		cleanAvatar = "helm"
	}
	cleanDesc := strings.TrimSpace(description)

	driveDir, err := s.EnsureCaptainDriveWithDesc(cur.ID, cleanAlias, cleanDesc)
	if err != nil {
		return CaptainMeta{}, Jam{}, fmt.Errorf("init captain drive: %w", err)
	}

	wsPath := strings.TrimSpace(cur.WorkspacePath)

	prevCapSeq := s.state.CaptainSeq
	prevJam := cloneJam(s.state.Jams[jamIdx])
	prevCapsLen := len(s.state.Captains)
	prevAsks := make([]PendingAsk, len(s.state.Asks))
	for i, a := range s.state.Asks {
		prevAsks[i] = cloneAsk(a)
	}
	prevWorktrees := make([]WorktreeRecord, len(s.state.Worktrees))
	for i, w := range s.state.Worktrees {
		prevWorktrees[i] = cloneWorktree(w)
	}
	prevNotices := make([]InterruptedNotice, len(s.interruptedNotices))
	copy(prevNotices, s.interruptedNotices)

	s.state.CaptainSeq++
	now := nowISO()

	cur.Role = RoleCaptain
	cur.CaptainID = ""
	cur.Code = fmt.Sprintf("CAP-%d", s.state.CaptainSeq)
	cur.Title = cleanAlias
	cur.TitleSource = TitleSourceManual
	cur.WorkspacePath = wsPath
	if cur.Status == JamStatusArchived {
		cur.Status = JamStatusIdle
		cur.FinalState = ""
		cur.SettledAt = ""
	}
	cur.UpdatedAt = now
	normalizeJam(&cur)

	meta := CaptainMeta{
		JamID:                cur.ID,
		Alias:                cleanAlias,
		Avatar:               cleanAvatar,
		Description:          cleanDesc,
		DefaultWorkspacePath: wsPath,
		AdditionalDirs:       cloneStringSlice(cur.AdditionalDirs),
		DriveDir:             driveDir,
		Paused:               false,
		CrewIDs:              []string{},
		CreatedAt:            now,
		UpdatedAt:            now,
	}

	s.state.Jams[jamIdx] = cloneJam(cur)
	s.state.Captains = append(s.state.Captains, cloneCaptain(meta))

	for i := range s.state.Asks {
		if s.state.Asks[i].JamID == cur.ID && s.state.Asks[i].CaptainID == "" {
			s.state.Asks[i].CaptainID = cur.ID
		}
	}
	for i := range s.state.Worktrees {
		if s.state.Worktrees[i].JamID == cur.ID && s.state.Worktrees[i].CaptainID == "" {
			s.state.Worktrees[i].CaptainID = cur.ID
		}
	}
	for i := range s.interruptedNotices {
		if s.interruptedNotices[i].JamID == cur.ID && s.interruptedNotices[i].CaptainID == "" {
			s.interruptedNotices[i].CaptainID = cur.ID
		}
	}

	if err := s.saveLocked(); err != nil {
		s.state.CaptainSeq = prevCapSeq
		s.state.Jams[jamIdx] = prevJam
		s.state.Captains = s.state.Captains[:prevCapsLen]
		s.state.Asks = prevAsks
		s.state.Worktrees = prevWorktrees
		s.interruptedNotices = prevNotices
		_ = s.DeleteCaptainDrive(cur.ID)
		return CaptainMeta{}, Jam{}, err
	}
	return cloneCaptain(meta), cloneJam(cur), nil
}

// GetJam retrieves a Jam by ID.
func (s *Store) GetJam(id string) (Jam, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, j := range s.state.Jams {
		if j.ID == id {
			return cloneJam(j), true
		}
	}
	return Jam{}, false
}

// GetJamByCode retrieves a Jam by case-insensitive code (e.g. CAP-1, CREW-2).
func (s *Store) GetJamByCode(code string) (Jam, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	target := strings.TrimSpace(code)
	if target == "" {
		return Jam{}, false
	}
	for _, j := range s.state.Jams {
		if strings.EqualFold(j.Code, target) {
			return cloneJam(j), true
		}
	}
	return Jam{}, false
}

// ListJams returns all Jams ordered by UpdatedAt descending.
func (s *Store) ListJams() []Jam {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]Jam, len(s.state.Jams))
	for i, j := range s.state.Jams {
		out[i] = cloneJam(j)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

// ListCrewByCaptain returns all Crew Jams belonging to captainID ordered by UpdatedAt descending.
func (s *Store) ListCrewByCaptain(captainID string) []Jam {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []Jam{}
	for _, j := range s.state.Jams {
		if j.Role == RoleCrew && j.CaptainID == captainID {
			out = append(out, cloneJam(j))
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		return out[i].UpdatedAt > out[j].UpdatedAt
	})
	return out
}

func (s *Store) applyJamMutationLocked(id string, fn func(*Jam) error) (prev Jam, cur Jam, idx int, changed bool, found bool, err error) {
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == id {
			prev = cloneJam(s.state.Jams[i])
			cur = cloneJam(s.state.Jams[i])
			prevUpdated := cur.UpdatedAt
			if fn != nil {
				if err = fn(&cur); err != nil {
					return Jam{}, Jam{}, i, false, true, err
				}
			}
			cur.ID = id
			normalizeJam(&cur)
			if jamsEqual(prev, cur) {
				return prev, prev, i, false, true, nil
			}
			if cur.UpdatedAt == "" || cur.UpdatedAt == prevUpdated {
				cur.UpdatedAt = nowISO()
			}
			return prev, cur, i, true, true, nil
		}
	}
	return Jam{}, Jam{}, -1, false, false, nil
}

// UpdateJam atomically applies fn to the Jam with the given id and persists state.json.
// If fn makes no effective changes, it returns the current Jam without writing state.json.
// If persistence fails, it rolls back the in-memory change, logs an error, notifies the save error hook, and returns (Jam{}, false).
func (s *Store) UpdateJam(id string, fn func(*Jam)) (Jam, bool) {
	var saveErr error
	var hook func(string, error)
	var result Jam
	var found bool

	s.mu.Lock()
	var errFn func(*Jam) error
	if fn != nil {
		errFn = func(j *Jam) error {
			fn(j)
			return nil
		}
	}
	prev, cur, idx, changed, isFound, _ := s.applyJamMutationLocked(id, errFn)
	found = isFound
	if found {
		if !changed {
			result = prev
		} else {
			s.state.Jams[idx] = cloneJam(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Jams[idx] = prev
				saveErr = err
				hook = s.saveErrorHook
			} else {
				result = cur
			}
		}
	}
	s.mu.Unlock()

	if saveErr != nil {
		notifySaveError(hook, "UpdateJam("+id+")", saveErr)
		return Jam{}, false
	}
	if !found {
		return Jam{}, false
	}
	return result, true
}

// UpdateJamVolatile applies fn to the Jam in memory only and marks stateDirty = true
// without immediately calling saveLocked() (used to throttle high-frequency updates such as usage_update).
// Subsequent saveLocked() calls or Close() will flush the pending state to disk.
// If fn makes no effective changes, stateDirty is not set.
func (s *Store) UpdateJamVolatile(jamID string, fn func(*Jam)) (Jam, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var errFn func(*Jam) error
	if fn != nil {
		errFn = func(j *Jam) error {
			fn(j)
			return nil
		}
	}
	prev, cur, idx, changed, found, _ := s.applyJamMutationLocked(jamID, errFn)
	if !found {
		return Jam{}, false
	}
	if !changed {
		return prev, true
	}
	s.state.Jams[idx] = cloneJam(cur)
	s.stateDirty = true
	return cur, true
}

// GetJamAndCaptainSnapshot returns a cloned Jam and (when RoleCrew) its parent Captain Jam
// captured atomically under a single read lock.
func (s *Store) GetJamAndCaptainSnapshot(jamID string) (Jam, *Jam, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			jam := cloneJam(s.state.Jams[i])
			var capPtr *Jam
			if jam.Role == RoleCrew && jam.CaptainID != "" && jam.CaptainID != jam.ID {
				for k := range s.state.Jams {
					if s.state.Jams[k].ID == jam.CaptainID {
						c := cloneJam(s.state.Jams[k])
						capPtr = &c
						break
					}
				}
			}
			return jam, capPtr, true
		}
	}
	return Jam{}, nil, false
}

// UpdateJamE atomically applies fn to the Jam with the given id and persists state.json, returning any error.
func (s *Store) UpdateJamE(id string, fn func(*Jam) error) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev, cur, idx, changed, found, err := s.applyJamMutationLocked(id, fn)
	if err != nil {
		return Jam{}, err
	}
	if !found {
		return Jam{}, fmt.Errorf("jam not found: %s", id)
	}
	if !changed {
		return prev, nil
	}
	s.state.Jams[idx] = cloneJam(cur)
	if err := s.saveLocked(); err != nil {
		s.state.Jams[idx] = prev
		return Jam{}, err
	}
	return cur, nil
}

func (s *Store) checkJamVersionsLocked(checks []JamVersionCheck) error {
	for _, chk := range checks {
		found := false
		for i := range s.state.Jams {
			if s.state.Jams[i].ID == chk.JamID {
				if (chk.CheckConfigVersion || chk.ExpectedConfigVersion > 0) && s.state.Jams[i].ConfigVersion != chk.ExpectedConfigVersion {
					return fmt.Errorf("%w: jam %s version=%d want=%d", ErrStaleConfigVersion, chk.JamID, s.state.Jams[i].ConfigVersion, chk.ExpectedConfigVersion)
				}
				if chk.CheckWorkspaceVersion && s.state.Jams[i].WorkspaceVersion != chk.ExpectedWorkspaceVersion {
					return fmt.Errorf("%w: jam %s workspaceVersion=%d want=%d", ErrStaleConfigVersion, chk.JamID, s.state.Jams[i].WorkspaceVersion, chk.ExpectedWorkspaceVersion)
				}
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("%w: jam %s not found", ErrStaleConfigVersion, chk.JamID)
		}
	}
	return nil
}

// CheckJamVersions verifies that every JamVersionCheck still matches current store state under RLock.
func (s *Store) CheckJamVersions(checks []JamVersionCheck) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.checkJamVersionsLocked(checks)
}

// WithReadLockIfVersions verifies checks and executes fn atomically while holding s.mu.RLock.
// Callers MUST NOT acquire ACPManager.mu inside fn to keep lock order strictly ACPManager.mu -> Store.mu.
func (s *Store) WithReadLockIfVersions(checks []JamVersionCheck, fn func()) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	if err := s.checkJamVersionsLocked(checks); err != nil {
		return err
	}
	if fn != nil {
		fn()
	}
	return nil
}

// UpdateJamIfVersions atomically verifies all version preconditions under s.mu before updating targetJamID and persisting.
func (s *Store) UpdateJamIfVersions(targetJamID string, checks []JamVersionCheck, fn func(*Jam) error) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkJamVersionsLocked(checks); err != nil {
		return Jam{}, err
	}
	prev, cur, idx, changed, found, err := s.applyJamMutationLocked(targetJamID, fn)
	if err != nil {
		return Jam{}, err
	}
	if !found {
		return Jam{}, fmt.Errorf("jam not found: %s", targetJamID)
	}
	if !changed {
		return prev, nil
	}
	s.state.Jams[idx] = cloneJam(cur)
	if err := s.saveLocked(); err != nil {
		s.state.Jams[idx] = prev
		return Jam{}, err
	}
	return cur, nil
}

func (s *Store) bumpCaptainCrewWorkspaceLocked(captainID, now string) (map[int]Jam, []Jam) {
	prevCrew := make(map[int]Jam)
	var updatedCrew []Jam
	for i := range s.state.Jams {
		j := &s.state.Jams[i]
		if j.Role != RoleCrew || j.CaptainID != captainID || j.Status == JamStatusArchived || j.SettledAt != "" {
			continue
		}
		prevCrew[i] = cloneJam(*j)
		j.WorkspaceVersion++
		j.AcpSessionID = ""
		j.UpdatedAt = now
		updatedCrew = append(updatedCrew, cloneJam(*j))
	}
	return prevCrew, updatedCrew
}

// SetJamWorkspace validates workspacePath and additionalDirs, probes git metadata outside s.mu,
// updates the Jam (and CaptainMeta if Captain), records KnownProjects without blocking the lock, and persists.
func (s *Store) SetJamWorkspace(jamID, workspacePath string, additionalDirs []string) (Jam, error) {
	wsPath := strings.TrimSpace(workspacePath)
	if wsPath == "" {
		return Jam{}, errors.New("workspace path cannot be empty")
	}
	if !s.isInternalPath(wsPath) {
		if err := ValidateWorkspaceDir(wsPath); err != nil {
			return Jam{}, err
		}
	} else if IsRestrictedSystemDir(wsPath) {
		return Jam{}, fmt.Errorf("workspace path is a restricted system directory: %s", wsPath)
	}
	cleanedDirs := normalizeStringList(additionalDirs)
	for _, d := range cleanedDirs {
		if !s.isInternalPath(d) {
			if err := ValidateWorkspaceDir(d); err != nil {
				return Jam{}, fmt.Errorf("additional directory invalid: %w", err)
			}
		} else if IsRestrictedSystemDir(d) {
			return Jam{}, fmt.Errorf("additional directory is a restricted system directory: %s", d)
		}
	}

	var wsIsGit bool
	var wsBranch string
	if !s.isInternalPath(wsPath) {
		wsIsGit, wsBranch = s.probeGitWorkspace(wsPath)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, fmt.Errorf("jam not found: %s", jamID)
	}

	prevJam := cloneJam(s.state.Jams[jamIdx])
	prevKnown := cloneWorkspaceOptions(s.state.Settings.KnownProjects)
	capIdx := -1
	var prevCap CaptainMeta
	if s.state.Jams[jamIdx].Role == RoleCaptain {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == jamID {
				capIdx = i
				prevCap = cloneCaptain(s.state.Captains[i])
				break
			}
		}
	}

	now := nowISO()
	s.state.Jams[jamIdx].WorkspacePath = wsPath
	s.state.Jams[jamIdx].AcpSessionID = ""
	s.state.Jams[jamIdx].WorkspaceVersion++
	if additionalDirs != nil {
		s.state.Jams[jamIdx].AdditionalDirs = cloneStringSlice(cleanedDirs)
		s.state.Jams[jamIdx].ExplicitAdditionalDirs = len(cleanedDirs) > 0
	}
	s.state.Jams[jamIdx].UpdatedAt = now

	var prevCrew map[int]Jam
	if capIdx >= 0 {
		s.state.Captains[capIdx].DefaultWorkspacePath = wsPath
		if additionalDirs != nil {
			s.state.Captains[capIdx].AdditionalDirs = cloneStringSlice(cleanedDirs)
			prevCrew, _ = s.bumpCaptainCrewWorkspaceLocked(jamID, now)
		}
		s.state.Captains[capIdx].UpdatedAt = now
	}

	if s.state.Jams[jamIdx].WorktreeID == "" && !s.isInternalPath(wsPath) {
		s.addKnownProjectLocked(wsPath, wsIsGit, wsBranch)
	}

	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prevJam
		if capIdx >= 0 {
			s.state.Captains[capIdx] = prevCap
		}
		for idx, pj := range prevCrew {
			s.state.Jams[idx] = pj
		}
		s.state.Settings.KnownProjects = prevKnown
		return Jam{}, err
	}
	return cloneJam(s.state.Jams[jamIdx]), nil
}

// ClearJamWorkspace unbinds a Captain's or standalone Session's bound project directory,
// reverting Captains back to their isolated DriveDir and clearing AcpSessionID atomically.
func (s *Store) ClearJamWorkspace(jamID string) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, fmt.Errorf("jam not found: %s", jamID)
	}
	if s.state.Jams[jamIdx].WorktreeID != "" {
		for _, wt := range s.state.Worktrees {
			if wt.ID == s.state.Jams[jamIdx].WorktreeID && wt.Status == "active" {
				return Jam{}, errors.New("该会话已绑定隔离工作树，无法解绑工作区目录")
			}
		}
	}

	prevJam := cloneJam(s.state.Jams[jamIdx])
	capIdx := -1
	var prevCap CaptainMeta
	nextWs := ""
	if s.state.Jams[jamIdx].Role == RoleCaptain {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == jamID {
				capIdx = i
				prevCap = cloneCaptain(s.state.Captains[i])
				break
			}
		}
	}

	now := nowISO()
	s.state.Jams[jamIdx].WorkspacePath = nextWs
	s.state.Jams[jamIdx].AcpSessionID = ""
	s.state.Jams[jamIdx].WorkspaceVersion++
	s.state.Jams[jamIdx].UpdatedAt = now
	if capIdx >= 0 {
		s.state.Captains[capIdx].DefaultWorkspacePath = nextWs
		s.state.Captains[capIdx].UpdatedAt = now
	}

	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prevJam
		if capIdx >= 0 {
			s.state.Captains[capIdx] = prevCap
		}
		return Jam{}, err
	}
	return cloneJam(s.state.Jams[jamIdx]), nil
}

// SetJamPersonActive updates the PersonActive flag on a Jam and persists atomically.
func (s *Store) SetJamPersonActive(jamID string, active bool) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			if s.state.Jams[i].PersonActive == active {
				return cloneJam(s.state.Jams[i]), nil
			}
			prev := cloneJam(s.state.Jams[i])
			s.state.Jams[i].PersonActive = active
			if err := s.saveLocked(); err != nil {
				s.state.Jams[i] = prev
				return Jam{}, err
			}
			return cloneJam(s.state.Jams[i]), nil
		}
	}
	return Jam{}, fmt.Errorf("jam not found: %s", jamID)
}

// SetJamPendingQueue replaces a Jam's pending prompt queue and persists atomically.
func (s *Store) SetJamPendingQueue(jamID string, queue []PendingQueueItem) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			prev := cloneJam(s.state.Jams[i])
			if len(queue) == 0 {
				s.state.Jams[i].PendingQueue = nil
			} else {
				copied := make([]PendingQueueItem, len(queue))
				copy(copied, queue)
				s.state.Jams[i].PendingQueue = copied
			}
			if err := s.saveLocked(); err != nil {
				s.state.Jams[i] = prev
				return Jam{}, err
			}
			return cloneJam(s.state.Jams[i]), nil
		}
	}
	return Jam{}, fmt.Errorf("jam not found: %s", jamID)
}

// UnarchiveCrew restores a settled/archived Crew Jam back to active idle status.
func (s *Store) UnarchiveCrew(jamID string) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, fmt.Errorf("crew jam not found: %s", jamID)
	}
	j := &s.state.Jams[jamIdx]
	if j.Role != RoleCrew {
		return Jam{}, fmt.Errorf("jam %s is not a crew jam", jamID)
	}
	if j.Status == JamStatusWorking || j.Status == JamStatusWaiting {
		return Jam{}, fmt.Errorf("crew jam %s is already active (%s)", jamID, j.Status)
	}

	prevJam := cloneJam(*j)
	capIdx := -1
	var prevCap CaptainMeta
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == j.CaptainID {
			capIdx = i
			prevCap = cloneCaptain(s.state.Captains[i])
			break
		}
	}

	now := nowISO()
	j.Status = JamStatusIdle
	j.FinalState = ""
	j.SettledAt = ""
	j.ActiveRunStartedAt = ""
	j.UpdatedAt = now
	if capIdx >= 0 && !containsString(s.state.Captains[capIdx].CrewIDs, jamID) {
		s.state.Captains[capIdx].CrewIDs = append(s.state.Captains[capIdx].CrewIDs, jamID)
		s.state.Captains[capIdx].UpdatedAt = now
	}

	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prevJam
		if capIdx >= 0 {
			s.state.Captains[capIdx] = prevCap
		}
		return Jam{}, err
	}
	return cloneJam(s.state.Jams[jamIdx]), nil
}

// ResetCaptainContext clears a Captain's ACP session binding, usage stats, context ledger,
// and lastSummary, resetting it to clean idle state.
func (s *Store) ResetCaptainContext(captainID string) (Jam, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == captainID {
			if s.state.Jams[i].Role != RoleCaptain {
				return Jam{}, fmt.Errorf("jam %s is not a captain jam", captainID)
			}
			prev := cloneJam(s.state.Jams[i])
			j := &s.state.Jams[i]
			j.AcpSessionID = ""
			j.Usage = nil
			j.ContextLedger = nil
			j.LastSummary = ""
			j.ActiveRunStartedAt = ""
			j.FinalState = ""
			j.Status = JamStatusIdle
			j.PendingQueue = nil
			j.InFlightQueueItem = nil
			j.UpdatedAt = nowISO()

			if err := s.saveLocked(); err != nil {
				s.state.Jams[i] = prev
				return Jam{}, err
			}
			return cloneJam(*j), nil
		}
	}
	return Jam{}, fmt.Errorf("captain jam not found: %s", captainID)
}

// SaveJam inserts or replaces a Jam record and persists atomically.
func (s *Store) SaveJam(jam Jam) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if jam.UpdatedAt == "" {
		jam.UpdatedAt = nowISO()
	}
	if jam.CreatedAt == "" {
		jam.CreatedAt = jam.UpdatedAt
	}
	normalizeJam(&jam)
	replaced := false
	prevIdx := -1
	var prevJam Jam
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jam.ID {
			prevIdx = i
			prevJam = cloneJam(s.state.Jams[i])
			s.state.Jams[i] = cloneJam(jam)
			replaced = true
			break
		}
	}
	if !replaced {
		s.state.Jams = append(s.state.Jams, cloneJam(jam))
	}
	if err := s.saveLocked(); err != nil {
		if replaced {
			s.state.Jams[prevIdx] = prevJam
		} else {
			s.state.Jams = s.state.Jams[:len(s.state.Jams)-1]
		}
		return err
	}
	return nil
}

// DeleteJam deletes a Jam and cleans up its session JSONL, asks, worktrees, and links.
// When deleting a Captain Jam, it also cascades deletion to its Crew Jams, Tasks, CaptainMeta, and Drive.
func (s *Store) DeleteJam(jamID string) (bool, error) {
	res, err := s.DeleteJamDetailed(jamID)
	if err != nil {
		return false, err
	}
	return res.Found, nil
}

// DeleteJamDetailed deletes a Jam and returns detailed lists of removed IDs (including
// RemovedWorktreeIDs) and unbound UpdatedTasks so callers can broadcast accurate StatePatches.
func (s *Store) DeleteJamDetailed(jamID string) (DeleteJamResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	var target *Jam
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			j := cloneJam(s.state.Jams[i])
			target = &j
			break
		}
	}
	if target == nil {
		return DeleteJamResult{Found: false}, nil
	}

	removeIDs := map[string]bool{jamID: true}
	removedJamIDs := []string{jamID}
	if target.Role == RoleCaptain {
		for _, j := range s.state.Jams {
			if j.CaptainID == jamID && !removeIDs[j.ID] {
				removeIDs[j.ID] = true
				removedJamIDs = append(removedJamIDs, j.ID)
			}
		}
	}

	prevJams := s.state.Jams
	prevCaptains := s.state.Captains
	prevTasks := s.state.Tasks
	prevAsks := s.state.Asks
	prevWorktrees := s.state.Worktrees
	prevNotices := s.interruptedNotices

	now := nowISO()
	jams := make([]Jam, 0, len(s.state.Jams))
	for _, j := range s.state.Jams {
		if !removeIDs[j.ID] {
			jams = append(jams, j)
		}
	}

	removedCaptainIDs := []string{}
	captains := make([]CaptainMeta, 0, len(s.state.Captains))
	for _, c := range s.state.Captains {
		if removeIDs[c.JamID] {
			removedCaptainIDs = append(removedCaptainIDs, c.JamID)
			continue
		}
		cc := cloneCaptain(c)
		for rid := range removeIDs {
			cc.CrewIDs = removeString(cc.CrewIDs, rid)
		}
		captains = append(captains, cc)
	}

	removedTaskIDs := []string{}
	updatedTasks := []CaptainTask{}
	var tasks []CaptainTask
	if target.Role == RoleCaptain {
		tasks = make([]CaptainTask, 0, len(s.state.Tasks))
		for _, t := range s.state.Tasks {
			if t.CaptainID == jamID {
				removedTaskIDs = append(removedTaskIDs, t.ID)
				continue
			}
			tasks = append(tasks, t)
		}
	} else {
		tasks = make([]CaptainTask, len(s.state.Tasks))
		for i, t := range s.state.Tasks {
			ct := cloneTask(t)
			modified := false
			if ct.AssigneeCrewID == jamID {
				ct.AssigneeCrewID = ""
				modified = true
			}
			if ct.OwnerJamID == jamID {
				ct.OwnerJamID = ""
				modified = true
			}
			if modified {
				ct.UpdatedAt = now
				updatedTasks = append(updatedTasks, cloneTask(ct))
			}
			tasks[i] = ct
		}
	}

	asks := make([]PendingAsk, 0, len(s.state.Asks))
	for _, a := range s.state.Asks {
		if !removeIDs[a.JamID] && !(target.Role == RoleCaptain && a.CaptainID == jamID) {
			asks = append(asks, a)
		}
	}

	removedWorktreeIDs := []string{}
	updatedWorktrees := []WorktreeRecord{}
	worktrees := make([]WorktreeRecord, 0, len(s.state.Worktrees))
	for _, w := range s.state.Worktrees {
		if removeIDs[w.JamID] || (target.Role == RoleCaptain && w.CaptainID == jamID) {
			removedWorktreeIDs = append(removedWorktreeIDs, w.ID)
			continue
		}
		if removeIDs[w.ReviewCrewID] {
			cur := cloneWorktree(w)
			cur.ReviewCrewID = ""
			if cur.ReviewStatus == WorktreeReviewRunning {
				cur.ReviewStatus = WorktreeReviewNone
				cur.ReviewSummary = "独立审查船员已删除，请重新发起审查"
				cur.ReviewUpdatedAt = now
			}
			worktrees = append(worktrees, cur)
			updatedWorktrees = append(updatedWorktrees, cloneWorktree(cur))
			continue
		}
		worktrees = append(worktrees, w)
	}

	notices := make([]InterruptedNotice, 0, len(s.interruptedNotices))
	for _, n := range s.interruptedNotices {
		if removeIDs[n.JamID] || (target.Role == RoleCaptain && n.CaptainID == jamID) {
			continue
		}
		notices = append(notices, n)
	}

	s.state.Jams = jams
	s.state.Captains = captains
	s.state.Tasks = tasks
	s.state.Asks = asks
	s.state.Worktrees = worktrees
	s.interruptedNotices = notices

	if err := s.saveLocked(); err != nil {
		s.state.Jams = prevJams
		s.state.Captains = prevCaptains
		s.state.Tasks = prevTasks
		s.state.Asks = prevAsks
		s.state.Worktrees = prevWorktrees
		s.interruptedNotices = prevNotices
		return DeleteJamResult{}, err
	}

	// Clean up disk artifacts only after state.json commit succeeds.
	for rid := range removeIDs {
		if err := s.deleteEventsLocked(rid); err != nil {
			log.Printf("[store] WARN DeleteJamDetailed(%s): deleteEventsLocked(%s) failed: %v", jamID, rid, err)
		}
	}
	if target.Role == RoleCaptain {
		if err := s.DeleteCaptainDrive(jamID); err != nil {
			log.Printf("[store] WARN DeleteJamDetailed(%s): DeleteCaptainDrive failed: %v", jamID, err)
		}
	}

	return DeleteJamResult{
		Found:              true,
		DeletedJam:         *target,
		RemovedJamIDs:      removedJamIDs,
		RemovedCaptainIDs:  removedCaptainIDs,
		RemovedTaskIDs:     removedTaskIDs,
		RemovedWorktreeIDs: removedWorktreeIDs,
		UpdatedWorktrees:   updatedWorktrees,
		UpdatedTasks:       updatedTasks,
	}, nil
}

// GetCaptain retrieves CaptainMeta by Captain JamID.
func (s *Store) GetCaptain(jamID string) (CaptainMeta, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.state.Captains {
		if c.JamID == jamID {
			return cloneCaptain(c), true
		}
	}
	return CaptainMeta{}, false
}

// ListCaptains returns all CaptainMeta records ordered by CreatedAt ascending.
func (s *Store) ListCaptains() []CaptainMeta {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]CaptainMeta, len(s.state.Captains))
	for i, c := range s.state.Captains {
		out[i] = cloneCaptain(c)
	}
	return out
}

// UpdateCaptain atomically applies fn to the CaptainMeta with the given id and persists state.json.
// On persistence failure it rolls back in-memory state, logs an error, notifies the save error hook, and returns (CaptainMeta{}, false).
func (s *Store) UpdateCaptain(id string, fn func(*CaptainMeta)) (CaptainMeta, bool) {
	var saveErr error
	var hook func(string, error)
	var result CaptainMeta
	var found bool

	s.mu.Lock()
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == id {
			found = true
			prev := cloneCaptain(s.state.Captains[i])
			cur := cloneCaptain(s.state.Captains[i])
			prevUpdated := cur.UpdatedAt
			if fn != nil {
				fn(&cur)
			}
			cur.JamID = id
			normalizeCaptain(&cur)
			if cur.UpdatedAt == "" || cur.UpdatedAt == prevUpdated {
				cur.UpdatedAt = nowISO()
			}
			s.state.Captains[i] = cloneCaptain(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Captains[i] = prev
				saveErr = err
				hook = s.saveErrorHook
			} else {
				result = cloneCaptain(cur)
			}
			break
		}
	}
	s.mu.Unlock()

	if saveErr != nil {
		notifySaveError(hook, "UpdateCaptain("+id+")", saveErr)
		return CaptainMeta{}, false
	}
	if !found {
		return CaptainMeta{}, false
	}
	return result, true
}

// UpdateCaptainAndJam atomically updates a CaptainMeta and its matching Jam under a single lock and saveLocked call.
func (s *Store) UpdateCaptainAndJam(id string, capFn func(*CaptainMeta), jamFn func(*Jam)) (CaptainMeta, Jam, bool, error) {
	capRes, jamRes, _, jamFound, err := s.UpdateCaptainAndJamWithCrewWorkspaceBump(id, false, capFn, jamFn)
	return capRes, jamRes, jamFound, err
}

// UpdateCaptainAndJamWithCrewWorkspaceBump atomically updates a CaptainMeta, its Captain Jam,
// and optionally bumps WorkspaceVersion across all active Crew Jams under the same Store lock.
func (s *Store) UpdateCaptainAndJamWithCrewWorkspaceBump(id string, bumpCrewWorkspace bool, capFn func(*CaptainMeta), jamFn func(*Jam)) (CaptainMeta, Jam, []Jam, bool, error) {
	var saveErr error
	var hook func(string, error)
	var capResult CaptainMeta
	var jamResult Jam
	var updatedCrew []Jam
	var capFound bool
	var jamFound bool

	s.mu.Lock()
	capIdx := -1
	jamIdx := -1
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == id {
			capFound = true
			capIdx = i
			break
		}
	}
	if capFound {
		now := nowISO()
		prevCap := cloneCaptain(s.state.Captains[capIdx])
		curCap := cloneCaptain(prevCap)
		prevCapUpdated := curCap.UpdatedAt
		if capFn != nil {
			capFn(&curCap)
		}
		curCap.JamID = id
		normalizeCaptain(&curCap)
		if curCap.UpdatedAt == "" || curCap.UpdatedAt == prevCapUpdated {
			curCap.UpdatedAt = now
		}
		s.state.Captains[capIdx] = cloneCaptain(curCap)

		var prevJam Jam
		if jamFn != nil {
			for j := range s.state.Jams {
				if s.state.Jams[j].ID == id {
					jamFound = true
					jamIdx = j
					prevJam = cloneJam(s.state.Jams[j])
					curJam := cloneJam(prevJam)
					prevJamUpdated := curJam.UpdatedAt
					jamFn(&curJam)
					curJam.ID = id
					normalizeJam(&curJam)
					if curJam.UpdatedAt == "" || curJam.UpdatedAt == prevJamUpdated {
						curJam.UpdatedAt = now
					}
					s.state.Jams[jamIdx] = cloneJam(curJam)
					jamResult = cloneJam(curJam)
					break
				}
			}
		}

		var prevCrew map[int]Jam
		if bumpCrewWorkspace {
			prevCrew, updatedCrew = s.bumpCaptainCrewWorkspaceLocked(id, now)
		}

		if err := s.saveLocked(); err != nil {
			s.state.Captains[capIdx] = prevCap
			if jamFound {
				s.state.Jams[jamIdx] = prevJam
			}
			for idx, pj := range prevCrew {
				s.state.Jams[idx] = pj
			}
			saveErr = err
			hook = s.saveErrorHook
		} else {
			capResult = cloneCaptain(curCap)
		}
	}
	s.mu.Unlock()

	if saveErr != nil {
		notifySaveError(hook, "UpdateCaptainAndJam("+id+")", saveErr)
		return CaptainMeta{}, Jam{}, nil, false, saveErr
	}
	if !capFound {
		return CaptainMeta{}, Jam{}, nil, false, fmt.Errorf("船长不存在: %s", id)
	}
	return capResult, jamResult, updatedCrew, jamFound, nil
}

// UpdateCaptainE atomically applies fn to the CaptainMeta with the given id and persists state.json, returning any error.
func (s *Store) UpdateCaptainE(id string, fn func(*CaptainMeta) error) (CaptainMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == id {
			prev := cloneCaptain(s.state.Captains[i])
			cur := cloneCaptain(s.state.Captains[i])
			prevUpdated := cur.UpdatedAt
			if fn != nil {
				if err := fn(&cur); err != nil {
					return CaptainMeta{}, err
				}
			}
			cur.JamID = id
			normalizeCaptain(&cur)
			if cur.UpdatedAt == "" || cur.UpdatedAt == prevUpdated {
				cur.UpdatedAt = nowISO()
			}
			s.state.Captains[i] = cloneCaptain(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Captains[i] = prev
				return CaptainMeta{}, err
			}
			return cloneCaptain(cur), nil
		}
	}
	return CaptainMeta{}, fmt.Errorf("captain not found: %s", id)
}

// SaveCaptain inserts or replaces a CaptainMeta record.
func (s *Store) SaveCaptain(cap CaptainMeta) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	normalizeCaptain(&cap)
	if cap.UpdatedAt == "" {
		cap.UpdatedAt = nowISO()
	}
	if cap.CreatedAt == "" {
		cap.CreatedAt = cap.UpdatedAt
	}
	replaced := false
	prevIdx := -1
	var prevCap CaptainMeta
	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == cap.JamID {
			prevIdx = i
			prevCap = cloneCaptain(s.state.Captains[i])
			s.state.Captains[i] = cloneCaptain(cap)
			replaced = true
			break
		}
	}
	if !replaced {
		s.state.Captains = append(s.state.Captains, cloneCaptain(cap))
	}
	if err := s.saveLocked(); err != nil {
		if replaced {
			s.state.Captains[prevIdx] = prevCap
		} else {
			s.state.Captains = s.state.Captains[:len(s.state.Captains)-1]
		}
		return err
	}
	return nil
}

// UpdateCaptainConfig updates a Captain's optional CrewOverrides and WorkflowPolicy
// and persists atomically. Passing nil clears the respective Captain-level override
// so resolution falls back to global AppSettings.
func (s *Store) UpdateCaptainConfig(captainID string, crewOverrides *CrewDefaultsConfig, workflowPolicy *WorkflowPolicy) (CaptainMeta, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Captains {
		if s.state.Captains[i].JamID == captainID {
			prev := cloneCaptain(s.state.Captains[i])
			cur := cloneCaptain(s.state.Captains[i])
			cur.CrewOverrides = normalizeCrewDefaultsConfig(cloneCrewDefaultsConfig(crewOverrides))
			cur.WorkflowPolicy = normalizeWorkflowPolicy(cloneWorkflowPolicy(workflowPolicy))
			cur.UpdatedAt = nowISO()
			s.state.Captains[i] = cloneCaptain(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Captains[i] = prev
				return CaptainMeta{}, err
			}
			return cloneCaptain(cur), nil
		}
	}
	return CaptainMeta{}, fmt.Errorf("captain not found: %s", captainID)
}

// ReorderCaptains atomically updates SortOrder across Captains according to ids
// (any remaining captains preserve their relative order after ids) and persists state.json.
func (s *Store) ReorderCaptains(ids []string) ([]CaptainMeta, error) {
	cleanIDs := normalizeStringList(ids)
	if len(cleanIDs) == 0 {
		return nil, errors.New("captainIds cannot be empty")
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	idxByID := make(map[string]int, len(s.state.Captains))
	for i, c := range s.state.Captains {
		idxByID[c.JamID] = i
	}
	for _, id := range cleanIDs {
		if _, ok := idxByID[id]; !ok {
			return nil, fmt.Errorf("captain not found: %s", id)
		}
	}

	prevCaptains := make([]CaptainMeta, len(s.state.Captains))
	for i, c := range s.state.Captains {
		prevCaptains[i] = cloneCaptain(c)
	}

	now := nowISO()
	reordered := make([]CaptainMeta, 0, len(s.state.Captains))
	seen := make(map[string]bool, len(cleanIDs))

	appendWithOrder := func(c CaptainMeta) {
		order := len(reordered) + 1
		cp := cloneCaptain(c)
		if cp.SortOrder != order {
			cp.SortOrder = order
			cp.UpdatedAt = now
		}
		reordered = append(reordered, cp)
	}

	for _, id := range cleanIDs {
		seen[id] = true
		appendWithOrder(s.state.Captains[idxByID[id]])
	}
	for _, c := range s.state.Captains {
		if !seen[c.JamID] {
			appendWithOrder(c)
		}
	}

	s.state.Captains = reordered
	if err := s.saveLocked(); err != nil {
		s.state.Captains = prevCaptains
		return nil, err
	}

	out := make([]CaptainMeta, len(reordered))
	for i, c := range reordered {
		out[i] = cloneCaptain(c)
	}
	return out, nil
}

// IsAvatarAssetReferenced reports whether any CaptainMeta currently references
// the given local avatar asset filename (accepting "<filename>" or "asset:<filename>").
func (s *Store) IsAvatarAssetReferenced(filename string) bool {
	target := strings.TrimSpace(filename)
	if parsed, ok := ParseAvatarAssetFilename(target); ok {
		target = parsed
	}
	if target == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, c := range s.state.Captains {
		if assetName, ok := ParseAvatarAssetFilename(c.Avatar); ok && strings.EqualFold(assetName, target) {
			return true
		}
	}
	return false
}

func inferThoughtLevelFromModelID(modelID string) string {
	trimmed := strings.TrimSpace(modelID)
	if trimmed == "" || IsCustomModelID(trimmed) {
		return ""
	}
	if isFixedCrewModelID(trimmed) {
		return ""
	}
	low := strings.ToLower(trimmed)
	for _, suffix := range []struct {
		suf   string
		level string
	}{
		{"-xhigh", "xhigh"},
		{"-max", "xhigh"},
		{"-high", "high"},
		{"-medium", "medium"},
		{"-low", "low"},
	} {
		if strings.HasSuffix(low, suffix.suf) && len(trimmed) > len(suffix.suf) {
			return suffix.level
		}
	}
	return ""
}

func isFixedCrewModelID(modelID string) bool {
	low := strings.ToLower(strings.TrimSpace(modelID))
	return strings.HasPrefix(low, "gemini-pro-orchestrator") || strings.HasPrefix(low, "gpt-oss-")
}

func findRoleProfileInConfig(cfg *CrewDefaultsConfig, normRole string) (CrewModelProfile, bool) {
	if cfg == nil || normRole == "" || len(cfg.RoleProfiles) == 0 {
		return CrewModelProfile{}, false
	}
	if rp, ok := cfg.RoleProfiles[normRole]; ok {
		return rp, true
	}
	for k, rp := range cfg.RoleProfiles {
		if strings.EqualFold(strings.TrimSpace(k), normRole) {
			return rp, true
		}
	}
	return CrewModelProfile{}, false
}

func resolveConcreteTierProfile(candidates []CrewModelProfile, fallbackModel string) CrewModelProfile {
	var out CrewModelProfile
	for _, c := range candidates {
		if out.Model == "" {
			if m := strings.TrimSpace(c.Model); m != "" {
				out.Model = m
			}
		}
		if out.ThoughtLevel == "" {
			if tl := strings.TrimSpace(c.ThoughtLevel); tl != "" {
				out.ThoughtLevel = tl
			}
		}
		if out.Model != "" && out.ThoughtLevel == "" && !IsCustomModelID(out.Model) {
			if inferred := inferThoughtLevelFromModelID(out.Model); inferred != "" {
				out.ThoughtLevel = inferred
			}
		}
		if out.Model != "" && (IsCustomModelID(out.Model) || isFixedCrewModelID(out.Model) || out.ThoughtLevel != "") {
			break
		}
	}
	if out.Model == "" {
		out.Model = fallbackModel
	}
	if out.ThoughtLevel == "" && !IsCustomModelID(out.Model) {
		if inferred := inferThoughtLevelFromModelID(out.Model); inferred != "" {
			out.ThoughtLevel = inferred
		} else if !isFixedCrewModelID(out.Model) {
			out.ThoughtLevel = DefaultThoughtLevel
		}
	}
	return out
}

// ResolveCrewDifficultyRouting returns the raw CrewDifficultyRouting for captainID,
// preferring Captain CrewOverrides > Global Settings.CrewDefaults > DefaultCrewDifficultyRouting().
func (s *Store) ResolveCrewDifficultyRouting(captainID string) CrewDifficultyRouting {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.resolveCrewDifficultyRoutingLocked(captainID)
}

func (s *Store) resolveCrewDifficultyRoutingLocked(captainID string) CrewDifficultyRouting {
	capID := strings.TrimSpace(captainID)
	if capID != "" {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == capID && s.state.Captains[i].CrewOverrides != nil && s.state.Captains[i].CrewOverrides.DifficultyRouting != nil {
				return *normalizeCrewDifficultyRouting(s.state.Captains[i].CrewOverrides.DifficultyRouting)
			}
		}
	}
	if s.state.Settings.CrewDefaults != nil && s.state.Settings.CrewDefaults.DifficultyRouting != nil {
		return *normalizeCrewDifficultyRouting(s.state.Settings.CrewDefaults.DifficultyRouting)
	}
	return DefaultCrewDifficultyRouting()
}

// ResolveEffectiveDifficultyRouting resolves concrete Standard/Complex tier profiles and any role-pinned models for captainID.
func (s *Store) ResolveEffectiveDifficultyRouting(captainID string) ResolvedDifficultyRouting {
	s.mu.RLock()
	defer s.mu.RUnlock()

	capID := strings.TrimSpace(captainID)
	var capOverrides *CrewDefaultsConfig
	if capID != "" {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == capID {
				capOverrides = s.state.Captains[i].CrewOverrides
				break
			}
		}
	}
	globalCfg := s.state.Settings.CrewDefaults
	routing := s.resolveCrewDifficultyRoutingLocked(capID)

	var capDefault, globalDefault CrewModelProfile
	if capOverrides != nil {
		capDefault = capOverrides.DefaultProfile
	}
	if globalCfg != nil {
		globalDefault = globalCfg.DefaultProfile
	}

	std := resolveConcreteTierProfile([]CrewModelProfile{routing.Standard, capDefault, globalDefault}, DefaultCrewModel)
	comp := resolveConcreteTierProfile([]CrewModelProfile{routing.Complex}, DefaultComplexCrewModel)

	var capJam *Jam
	if capID != "" {
		for i := range s.state.Jams {
			if s.state.Jams[i].ID == capID && s.state.Jams[i].Role == RoleCaptain {
				capJam = &s.state.Jams[i]
				break
			}
		}
	}

	locked := make(map[string]CrewModelProfile)
	for _, role := range []string{CrewRoleCoder, CrewRoleExplorer, CrewRoleReviewer, CrewRoleArchitect} {
		if mt, isLocked := s.resolveRoleLockedModelThoughtLocked(capID, role, capOverrides, globalCfg, capJam); isLocked {
			locked[role] = mt
		}
	}

	return ResolvedDifficultyRouting{
		Enabled:     routing.Enabled,
		Standard:    std,
		Complex:     comp,
		LockedRoles: locked,
	}
}

func applyModelThoughtProfile(dst *CrewModelProfile, src CrewModelProfile) {
	if dst.Model == "" {
		if m := strings.TrimSpace(src.Model); m != "" {
			dst.Model = m
		}
	}
	if dst.ThoughtLevel == "" {
		if tl := strings.TrimSpace(src.ThoughtLevel); tl != "" {
			dst.ThoughtLevel = tl
		}
	}
}

func (s *Store) resolveRoleLockedModelThoughtLocked(capID, normRole string, capOverrides, globalCfg *CrewDefaultsConfig, capJam *Jam) (CrewModelProfile, bool) {
	var mt CrewModelProfile
	roleLocked := false
	if rp, ok := findRoleProfileInConfig(capOverrides, normRole); ok {
		if strings.TrimSpace(rp.Model) != "" {
			roleLocked = true
		}
		applyModelThoughtProfile(&mt, rp)
	}
	if rp, ok := findRoleProfileInConfig(globalCfg, normRole); ok {
		if strings.TrimSpace(rp.Model) != "" {
			roleLocked = true
		}
		applyModelThoughtProfile(&mt, rp)
	}
	if !roleLocked {
		return mt, false
	}
	if mt.ThoughtLevel == "" && !IsCustomModelID(mt.Model) {
		if inferred := inferThoughtLevelFromModelID(mt.Model); inferred != "" {
			mt.ThoughtLevel = inferred
		}
	}
	if !IsCustomModelID(mt.Model) {
		if capOverrides != nil {
			applyModelThoughtProfile(&mt, capOverrides.DefaultProfile)
		}
		if globalCfg != nil {
			applyModelThoughtProfile(&mt, globalCfg.DefaultProfile)
		}
		if capJam != nil {
			applyModelThoughtProfile(&mt, CrewModelProfile{Model: capJam.Model, ThoughtLevel: capJam.AcpThoughtLevel})
		}
		applyModelThoughtProfile(&mt, CrewModelProfile{
			Model:        s.state.Settings.DefaultModel,
			ThoughtLevel: s.state.Settings.DefaultThoughtLevel,
		})
		applyModelThoughtProfile(&mt, CrewModelProfile{
			Model:        DefaultModel,
			ThoughtLevel: DefaultThoughtLevel,
		})
	}
	return mt, true
}

// ResolveCrewProfile deterministically resolves a crew's model, thoughtLevel, mode,
// and executionTarget across 3 levels:
//  1. Captain-level CrewOverrides (roleProfiles[role] > defaultProfile)
//  2. Global AppSettings.CrewDefaults (roleProfiles[role] > defaultProfile)
//  3. Captain Jam config > Global AppSettings defaults > package defaults.
func (s *Store) ResolveCrewProfile(captainID, role string) CrewModelProfile {
	s.mu.RLock()
	defer s.mu.RUnlock()
	prof, _ := s.resolveCrewProfileLocked(captainID, role, "")
	return prof
}

// ResolveCrewProfileWithTier resolves a crew's effective profile while applying difficulty tier routing
// when enabled and the target role is not pinned by a role profile. It returns the resolved profile and
// the applied tier ("standard", "complex", or "" when bypassed/disabled/locked).
func (s *Store) ResolveCrewProfileWithTier(captainID, role, tier string) (CrewModelProfile, string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.resolveCrewProfileLocked(captainID, role, tier)
}

func (s *Store) resolveCrewProfileLocked(captainID, role, tier string) (CrewModelProfile, string) {
	normRole := strings.ToLower(strings.TrimSpace(role))
	capID := strings.TrimSpace(captainID)
	normTier := strings.ToLower(strings.TrimSpace(tier))
	if !IsValidCrewTier(normTier) {
		normTier = ""
	}

	var capOverrides *CrewDefaultsConfig
	if capID != "" {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == capID {
				capOverrides = s.state.Captains[i].CrewOverrides
				break
			}
		}
	}
	globalCfg := s.state.Settings.CrewDefaults

	var capJam *Jam
	if capID != "" {
		for i := range s.state.Jams {
			if s.state.Jams[i].ID == capID && s.state.Jams[i].Role == RoleCaptain {
				capJam = &s.state.Jams[i]
				break
			}
		}
	}

	// Mode & ExecutionTarget ALWAYS follow the exact 3-level resolution chain and are never overwritten by tier.
	var modeExec CrewModelProfile
	applyMode := func(mode string) {
		if modeExec.Mode == "" {
			if md := strings.TrimSpace(mode); md != "" {
				modeExec.Mode = md
			}
		}
	}
	applyExec := func(target string) {
		if modeExec.ExecutionTarget == "" {
			if et := strings.ToLower(strings.TrimSpace(target)); IsValidExecutionTarget(et) {
				modeExec.ExecutionTarget = et
			}
		}
	}
	if capOverrides != nil {
		if rp, ok := findRoleProfileInConfig(capOverrides, normRole); ok {
			applyMode(rp.Mode)
			applyExec(rp.ExecutionTarget)
		}
		applyMode(capOverrides.DefaultProfile.Mode)
		applyExec(capOverrides.DefaultProfile.ExecutionTarget)
	}
	if globalCfg != nil {
		if rp, ok := findRoleProfileInConfig(globalCfg, normRole); ok {
			applyMode(rp.Mode)
			applyExec(rp.ExecutionTarget)
		}
	}
	// When a Captain explicitly diverges from settings.DefaultMode (e.g. switched to "auto"),
	// newly dispatched Crew inherit that Captain mode ahead of global DefaultProfile.Mode.
	if capJam != nil {
		capMode := strings.TrimSpace(capJam.AcpMode)
		defSettingMode := strings.TrimSpace(s.state.Settings.DefaultMode)
		if defSettingMode == "" {
			defSettingMode = DefaultMode
		}
		if capMode != "" && !strings.EqualFold(capMode, defSettingMode) {
			applyMode(capMode)
		}
	}
	if globalCfg != nil {
		applyMode(globalCfg.DefaultProfile.Mode)
		applyExec(globalCfg.DefaultProfile.ExecutionTarget)
	}
	if capJam != nil {
		applyMode(capJam.AcpMode)
	}
	applyMode(s.state.Settings.DefaultMode)
	applyMode(DefaultMode)
	applyExec(ExecTargetLocal)

	var mt CrewModelProfile
	appliedTier := ""
	routing := s.resolveCrewDifficultyRoutingLocked(capID)
	if normTier != "" && routing.Enabled {
		var roleLocked bool
		mt, roleLocked = s.resolveRoleLockedModelThoughtLocked(capID, normRole, capOverrides, globalCfg, capJam)
		if !roleLocked {
			var tierProf CrewModelProfile
			if normTier == CrewTierComplex {
				tierProf = resolveConcreteTierProfile([]CrewModelProfile{routing.Complex}, DefaultComplexCrewModel)
				appliedTier = CrewTierComplex
			} else {
				var capDef, globalDef CrewModelProfile
				if capOverrides != nil {
					capDef = capOverrides.DefaultProfile
				}
				if globalCfg != nil {
					globalDef = globalCfg.DefaultProfile
				}
				tierProf = resolveConcreteTierProfile([]CrewModelProfile{routing.Standard, capDef, globalDef}, DefaultCrewModel)
				appliedTier = CrewTierStandard
			}
			applyModelThoughtProfile(&mt, tierProf)
		}
	} else {
		// Preserve exact existing 3-level chain when tier is empty or difficulty routing is disabled.
		applyMTConfig := func(cfg *CrewDefaultsConfig) {
			if cfg == nil {
				return
			}
			if rp, ok := findRoleProfileInConfig(cfg, normRole); ok {
				applyModelThoughtProfile(&mt, rp)
			}
			applyModelThoughtProfile(&mt, cfg.DefaultProfile)
		}
		applyMTConfig(capOverrides)
		applyMTConfig(globalCfg)
		if !IsCustomModelID(mt.Model) {
			if capJam != nil {
				applyModelThoughtProfile(&mt, CrewModelProfile{Model: capJam.Model, ThoughtLevel: capJam.AcpThoughtLevel})
			}
			applyModelThoughtProfile(&mt, CrewModelProfile{
				Model:        s.state.Settings.DefaultModel,
				ThoughtLevel: s.state.Settings.DefaultThoughtLevel,
			})
			applyModelThoughtProfile(&mt, CrewModelProfile{
				Model:        DefaultModel,
				ThoughtLevel: DefaultThoughtLevel,
			})
		}
	}

	return CrewModelProfile{
		Model:           mt.Model,
		ThoughtLevel:    mt.ThoughtLevel,
		Mode:            modeExec.Mode,
		ExecutionTarget: modeExec.ExecutionTarget,
	}, appliedTier
}

// ResolveWorkflowPolicy returns the effective WorkflowPolicy for captainID,
// preferring CaptainMeta.WorkflowPolicy over AppSettings.WorkflowPolicy.
func (s *Store) ResolveWorkflowPolicy(captainID string) WorkflowPolicy {
	s.mu.RLock()
	defer s.mu.RUnlock()

	capID := strings.TrimSpace(captainID)
	if capID != "" {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == capID && s.state.Captains[i].WorkflowPolicy != nil {
				return *normalizeWorkflowPolicy(cloneWorkflowPolicy(s.state.Captains[i].WorkflowPolicy))
			}
		}
	}
	if s.state.Settings.WorkflowPolicy != nil {
		return *normalizeWorkflowPolicy(cloneWorkflowPolicy(s.state.Settings.WorkflowPolicy))
	}
	detected, _, _ := DetectPstackPlugin()
	return DefaultWorkflowPolicy(detected)
}

// ValidateTaskDAG validates that setting taskID's BlockedBy dependencies will not create
// a self-loop or cycle in the task dependency graph.
func (s *Store) ValidateTaskDAG(taskID string, blockedBy []string) error {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.ValidateTaskDAGLocked(taskID, blockedBy)
}

// ValidateTaskDAGLocked performs DFS cycle detection assuming the caller holds s.mu (read or write).
// It rejects self-dependencies (taskID in blockedBy) and any cyclic dependency chains.
func (s *Store) ValidateTaskDAGLocked(taskID string, blockedBy []string) error {
	targetID := strings.TrimSpace(taskID)
	deps := normalizeStringList(blockedBy)
	if targetID == "" || len(deps) == 0 {
		return nil
	}
	for _, dep := range deps {
		if dep == targetID {
			return fmt.Errorf("%w: task %s cannot depend on itself", ErrTaskCycle, targetID)
		}
	}

	graph := make(map[string][]string, len(s.state.Tasks)+1)
	for _, t := range s.state.Tasks {
		graph[t.ID] = t.BlockedBy
	}
	graph[targetID] = deps

	visited := make(map[string]bool, len(graph))
	onStack := make(map[string]bool, len(graph))
	onStack[targetID] = true

	var dfs func(curr string) error
	dfs = func(curr string) error {
		if curr == targetID {
			return fmt.Errorf("%w: dependency cycle involving task %s", ErrTaskCycle, targetID)
		}
		if onStack[curr] {
			return fmt.Errorf("%w: dependency cycle detected at task %s", ErrTaskCycle, curr)
		}
		if visited[curr] {
			return nil
		}
		onStack[curr] = true
		for _, next := range graph[curr] {
			if err := dfs(next); err != nil {
				return err
			}
		}
		delete(onStack, curr)
		visited[curr] = true
		return nil
	}

	for _, dep := range deps {
		if err := dfs(dep); err != nil {
			return err
		}
	}
	return nil
}

// FindUnlockedTasksByDone returns all tasks under captainID (or all captains when captainID == "")
// that are currently waiting or todo, depend on doneTaskID, and now have all BlockedBy dependencies done.
func (s *Store) FindUnlockedTasksByDone(captainID, doneTaskID string) []TaskItem {
	s.mu.RLock()
	defer s.mu.RUnlock()

	doneID := strings.TrimSpace(doneTaskID)
	if doneID == "" {
		return []TaskItem{}
	}
	filterCap := strings.TrimSpace(captainID)

	statusByID := make(map[string]string, len(s.state.Tasks))
	for _, t := range s.state.Tasks {
		statusByID[t.ID] = t.Status
	}
	if st, exists := statusByID[doneID]; exists && st != TaskStatusDone {
		return []TaskItem{}
	}

	out := []TaskItem{}
	for _, t := range s.state.Tasks {
		if filterCap != "" && t.CaptainID != filterCap {
			continue
		}
		if t.ID == doneID {
			continue
		}
		if t.Status != TaskStatusWaiting && t.Status != TaskStatusTodo {
			continue
		}
		if !containsString(t.BlockedBy, doneID) {
			continue
		}
		allDone := true
		for _, depID := range t.BlockedBy {
			if statusByID[depID] != TaskStatusDone {
				allDone = false
				break
			}
		}
		if allDone {
			out = append(out, cloneTask(t))
		}
	}
	return out
}

// CreateTask creates a CaptainTask with an auto-incrementing TSK-<n> code.
func (s *Store) CreateTask(params CreateTaskParams) (CaptainTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	captainID := strings.TrimSpace(params.CaptainID)
	if captainID == "" {
		return CaptainTask{}, errors.New("captainId is required for task")
	}
	title := strings.TrimSpace(params.Title)
	if title == "" {
		return CaptainTask{}, errors.New("task title cannot be empty")
	}

	status := strings.TrimSpace(params.Status)
	if status != "" && !isValidTaskStatus(status) {
		return CaptainTask{}, fmt.Errorf("%w: unsupported task status %q", ErrInvalidTaskField, status)
	}
	priority := strings.TrimSpace(params.Priority)
	if priority != "" && !isValidTaskPriority(priority) {
		return CaptainTask{}, fmt.Errorf("%w: unsupported task priority %q", ErrInvalidTaskField, priority)
	}

	id := newPrefixedID("tsk")
	blockedBy := normalizeStringList(params.BlockedBy)
	if err := s.ValidateTaskDAGLocked(id, blockedBy); err != nil {
		return CaptainTask{}, err
	}

	prevTaskSeq := s.state.TaskSeq
	prevTasksLen := len(s.state.Tasks)

	s.state.TaskSeq++
	now := nowISO()
	task := CaptainTask{
		ID:             id,
		Code:           fmt.Sprintf("TSK-%d", s.state.TaskSeq),
		CaptainID:      captainID,
		ParentID:       strings.TrimSpace(params.ParentID),
		OwnerJamID:     strings.TrimSpace(params.OwnerJamID),
		Title:          title,
		Description:    strings.TrimSpace(params.Description),
		Status:         status,
		Priority:       priority,
		AssigneeCrewID: strings.TrimSpace(params.AssigneeCrewID),
		AssigneeHuman:  params.AssigneeHuman,
		BlockedBy:      blockedBy,
		Comments:       []TaskComment{},
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	normalizeTask(&task)

	s.state.Tasks = append(s.state.Tasks, task)
	if err := s.saveLocked(); err != nil {
		s.state.TaskSeq = prevTaskSeq
		s.state.Tasks = s.state.Tasks[:prevTasksLen]
		return CaptainTask{}, err
	}
	return cloneTask(task), nil
}

// GetTask retrieves a CaptainTask by ID.
func (s *Store) GetTask(id string) (CaptainTask, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, t := range s.state.Tasks {
		if t.ID == id {
			return cloneTask(t), true
		}
	}
	return CaptainTask{}, false
}

// GetTaskByCode retrieves a CaptainTask by case-insensitive code (optionally scoped to captainID).
func (s *Store) GetTaskByCode(captainID, code string) (CaptainTask, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	targetCode := strings.TrimSpace(code)
	if targetCode == "" {
		return CaptainTask{}, false
	}
	for _, t := range s.state.Tasks {
		if captainID != "" && t.CaptainID != captainID {
			continue
		}
		if strings.EqualFold(t.Code, targetCode) {
			return cloneTask(t), true
		}
	}
	return CaptainTask{}, false
}

// ListTasks returns CaptainTasks optionally filtered by captainID and status.
func (s *Store) ListTasks(captainID, status string) []CaptainTask {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []CaptainTask{}
	for _, t := range s.state.Tasks {
		if captainID != "" && t.CaptainID != captainID {
			continue
		}
		if status != "" && t.Status != status {
			continue
		}
		out = append(out, cloneTask(t))
	}
	return out
}

// UpdateTask atomically applies fn to the CaptainTask with the given id, validates DAG acyclicity, and persists state.json.
// On cycle error or persistence failure it rolls back in-memory state, logs an error, notifies the save error hook, and returns (CaptainTask{}, false).
func (s *Store) UpdateTask(id string, fn func(*CaptainTask)) (CaptainTask, bool) {
	var failErr error
	var failOp string
	var hook func(string, error)
	var result CaptainTask
	var found bool

	s.mu.Lock()
	for i := range s.state.Tasks {
		if s.state.Tasks[i].ID == id {
			found = true
			prev := cloneTask(s.state.Tasks[i])
			cur := cloneTask(s.state.Tasks[i])
			prevUpdated := cur.UpdatedAt
			if fn != nil {
				fn(&cur)
			}
			cur.ID = id
			cur.BlockedBy = normalizeStringList(cur.BlockedBy)
			if err := s.ValidateTaskDAGLocked(id, cur.BlockedBy); err != nil {
				failErr = err
				failOp = "UpdateTask(" + id + ")[DAG]"
				break
			}
			normalizeTask(&cur)
			if cur.UpdatedAt == "" || cur.UpdatedAt == prevUpdated {
				cur.UpdatedAt = nowISO()
			}
			s.state.Tasks[i] = cloneTask(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Tasks[i] = prev
				failErr = err
				failOp = "UpdateTask(" + id + ")"
				hook = s.saveErrorHook
			} else {
				result = cloneTask(cur)
			}
			break
		}
	}
	s.mu.Unlock()

	if failErr != nil {
		if hook != nil || !errors.Is(failErr, ErrTaskCycle) {
			notifySaveError(hook, failOp, failErr)
		} else {
			log.Printf("[store] ERROR %s: %v", failOp, failErr)
		}
		return CaptainTask{}, false
	}
	if !found {
		return CaptainTask{}, false
	}
	return result, true
}

// UpdateTaskE atomically applies fn to a CaptainTask with DAG validation and explicit error reporting.
func (s *Store) UpdateTaskE(id string, fn func(*CaptainTask) error) (CaptainTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.state.Tasks {
		if s.state.Tasks[i].ID == id {
			prev := cloneTask(s.state.Tasks[i])
			cur := cloneTask(s.state.Tasks[i])
			prevUpdated := cur.UpdatedAt
			if fn != nil {
				if err := fn(&cur); err != nil {
					return CaptainTask{}, err
				}
			}
			cur.ID = id
			cur.BlockedBy = normalizeStringList(cur.BlockedBy)
			if err := s.ValidateTaskDAGLocked(id, cur.BlockedBy); err != nil {
				return CaptainTask{}, err
			}
			normalizeTask(&cur)
			if cur.UpdatedAt == "" || cur.UpdatedAt == prevUpdated {
				cur.UpdatedAt = nowISO()
			}
			s.state.Tasks[i] = cloneTask(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Tasks[i] = prev
				return CaptainTask{}, err
			}
			return cloneTask(cur), nil
		}
	}
	return CaptainTask{}, fmt.Errorf("task not found: %s", id)
}

// UpdateTaskWithInput applies structured partial updates (including explicit ClearParentID /
// ClearAssigneeCrewID / ClearOwnerJamID), validates status/priority/DAG acyclicity, and persists atomically.
func (s *Store) UpdateTaskWithInput(id string, input UpdateTaskInput) (CaptainTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Tasks {
		if s.state.Tasks[i].ID == id {
			prev := cloneTask(s.state.Tasks[i])
			cur := cloneTask(s.state.Tasks[i])

			if input.Title != nil {
				title := strings.TrimSpace(*input.Title)
				if title == "" {
					return CaptainTask{}, fmt.Errorf("%w: task title cannot be empty", ErrInvalidTaskField)
				}
				cur.Title = title
			}
			if input.Description != nil {
				cur.Description = strings.TrimSpace(*input.Description)
			}
			if input.Status != nil {
				st := strings.TrimSpace(*input.Status)
				if !isValidTaskStatus(st) {
					return CaptainTask{}, fmt.Errorf("%w: unsupported task status %q", ErrInvalidTaskField, st)
				}
				cur.Status = st
			}
			if input.Priority != nil {
				pr := strings.TrimSpace(*input.Priority)
				if !isValidTaskPriority(pr) {
					return CaptainTask{}, fmt.Errorf("%w: unsupported task priority %q", ErrInvalidTaskField, pr)
				}
				cur.Priority = pr
			}
			if input.ClearParentID {
				cur.ParentID = ""
			} else if input.ParentID != nil {
				cur.ParentID = strings.TrimSpace(*input.ParentID)
			}
			if input.ClearAssigneeCrewID {
				cur.AssigneeCrewID = ""
			} else if input.AssigneeCrewID != nil {
				cur.AssigneeCrewID = strings.TrimSpace(*input.AssigneeCrewID)
			}
			if input.ClearOwnerJamID {
				cur.OwnerJamID = ""
			} else if input.OwnerJamID != nil {
				cur.OwnerJamID = strings.TrimSpace(*input.OwnerJamID)
			}
			if input.AssigneeHuman != nil {
				cur.AssigneeHuman = *input.AssigneeHuman
			}
			if input.BlockedBy != nil {
				nextBlockedBy := normalizeStringList(*input.BlockedBy)
				if err := s.ValidateTaskDAGLocked(id, nextBlockedBy); err != nil {
					return CaptainTask{}, err
				}
				cur.BlockedBy = nextBlockedBy
			}

			normalizeTask(&cur)
			cur.UpdatedAt = nowISO()
			s.state.Tasks[i] = cloneTask(cur)
			if err := s.saveLocked(); err != nil {
				s.state.Tasks[i] = prev
				return CaptainTask{}, err
			}
			return cloneTask(cur), nil
		}
	}
	return CaptainTask{}, fmt.Errorf("task not found: %s", id)
}

// AddTaskComment appends a comment to a CaptainTask and persists atomically.
func (s *Store) AddTaskComment(taskID string, comment TaskComment) (CaptainTask, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(comment.Body) == "" {
		return CaptainTask{}, errors.New("comment body cannot be empty")
	}
	for i := range s.state.Tasks {
		if s.state.Tasks[i].ID == taskID {
			prev := cloneTask(s.state.Tasks[i])
			now := nowISO()
			if strings.TrimSpace(comment.ID) == "" {
				comment.ID = newPrefixedID("cmt")
			}
			if strings.TrimSpace(comment.AuthorType) == "" {
				comment.AuthorType = "captain"
			}
			if strings.TrimSpace(comment.CreatedAt) == "" {
				comment.CreatedAt = now
			}
			s.state.Tasks[i].Comments = append(s.state.Tasks[i].Comments, comment)
			s.state.Tasks[i].UpdatedAt = now
			if err := s.saveLocked(); err != nil {
				s.state.Tasks[i] = prev
				return CaptainTask{}, err
			}
			return cloneTask(s.state.Tasks[i]), nil
		}
	}
	return CaptainTask{}, fmt.Errorf("task not found: %s", taskID)
}

// DeleteTask deletes a CaptainTask and cleans any BlockedBy references to it.
func (s *Store) DeleteTask(id string) (bool, error) {
	found, _, err := s.DeleteTaskDetailed(id)
	return found, err
}

// DeleteTaskDetailed deletes a CaptainTask, removes BlockedBy references to it from sibling tasks,
// and returns the list of modified sibling tasks so callers can broadcast them in StatePatch.
func (s *Store) DeleteTaskDetailed(id string) (bool, []TaskItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	found := false
	now := nowISO()
	prevTasks := s.state.Tasks
	next := make([]CaptainTask, 0, len(s.state.Tasks))
	updatedTasks := []TaskItem{}
	for _, t := range s.state.Tasks {
		if t.ID == id {
			found = true
			continue
		}
		ct := cloneTask(t)
		if containsString(ct.BlockedBy, id) {
			ct.BlockedBy = removeString(ct.BlockedBy, id)
			ct.UpdatedAt = now
			updatedTasks = append(updatedTasks, cloneTask(ct))
		}
		next = append(next, ct)
	}
	if !found {
		return false, []TaskItem{}, nil
	}
	s.state.Tasks = next
	if err := s.saveLocked(); err != nil {
		s.state.Tasks = prevTasks
		return false, nil, err
	}
	return true, updatedTasks, nil
}

// UpsertAsk inserts or updates a PendingAsk record and persists atomically.
func (s *Store) UpsertAsk(ask PendingAsk) (PendingAsk, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if strings.TrimSpace(ask.ID) == "" {
		ask.ID = newPrefixedID("ask")
	}
	if strings.TrimSpace(ask.Status) == "" {
		ask.Status = AskStatusLive
	}
	if strings.TrimSpace(ask.CreatedAt) == "" {
		ask.CreatedAt = nowISO()
	}
	if strings.TrimSpace(ask.CaptainID) == "" {
		for _, j := range s.state.Jams {
			if j.ID == ask.JamID {
				if j.Role == RoleCaptain {
					ask.CaptainID = j.ID
				} else {
					ask.CaptainID = j.CaptainID
				}
				break
			}
		}
	}
	normalizeAsk(&ask)

	replaced := false
	prevIdx := -1
	var prevAsk PendingAsk
	for i := range s.state.Asks {
		if s.state.Asks[i].ID == ask.ID {
			prevIdx = i
			prevAsk = cloneAsk(s.state.Asks[i])
			s.state.Asks[i] = cloneAsk(ask)
			replaced = true
			break
		}
	}
	if !replaced {
		s.state.Asks = append(s.state.Asks, cloneAsk(ask))
	}

	if err := s.saveLocked(); err != nil {
		if replaced {
			s.state.Asks[prevIdx] = prevAsk
		} else {
			s.state.Asks = s.state.Asks[:len(s.state.Asks)-1]
		}
		return PendingAsk{}, err
	}
	return cloneAsk(ask), nil
}

// ResolveAsk marks a live PendingAsk as "answered" with the user's AskAnswer.
// Rejects asks that are no longer live to prevent overwriting resolved/dismissed records.
func (s *Store) ResolveAsk(askID string, answer AskAnswer) (PendingAsk, error) {
	return s.ResolveAskIfJamVersions(askID, answer, nil)
}

// ResolveAskIfJamVersions atomically checks JamVersionCheck preconditions and resolves askID
// under a single Store lock so stale config updates cannot claim or approve pending asks.
func (s *Store) ResolveAskIfJamVersions(askID string, answer AskAnswer, checks []JamVersionCheck) (PendingAsk, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if len(checks) > 0 {
		if err := s.checkJamVersionsLocked(checks); err != nil {
			return PendingAsk{}, err
		}
	}

	for i := range s.state.Asks {
		if s.state.Asks[i].ID == askID {
			if s.state.Asks[i].Status != AskStatusLive {
				return PendingAsk{}, fmt.Errorf("%w: ask %s is already %s", ErrAskNotLive, askID, s.state.Asks[i].Status)
			}
			prev := cloneAsk(s.state.Asks[i])
			now := nowISO()
			ansCopy := answer
			s.state.Asks[i].Status = AskStatusAnswered
			s.state.Asks[i].Answer = &ansCopy
			s.state.Asks[i].ResolvedAt = now
			if err := s.saveLocked(); err != nil {
				s.state.Asks[i] = prev
				return PendingAsk{}, err
			}
			return cloneAsk(s.state.Asks[i]), nil
		}
	}
	return PendingAsk{}, fmt.Errorf("pending ask not found: %s", askID)
}

// DismissAsk marks a live PendingAsk as "dismissed".
// Only asks with Status == AskStatusLive can be dismissed (consistent with ResolveAsk).
func (s *Store) DismissAsk(askID string, note string) (PendingAsk, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Asks {
		if s.state.Asks[i].ID == askID {
			if s.state.Asks[i].Status != AskStatusLive {
				return PendingAsk{}, fmt.Errorf("%w: ask %s is already %s", ErrAskNotLive, askID, s.state.Asks[i].Status)
			}
			prev := cloneAsk(s.state.Asks[i])
			now := nowISO()
			s.state.Asks[i].Status = AskStatusDismissed
			if strings.TrimSpace(note) != "" {
				s.state.Asks[i].Answer = &AskAnswer{Note: strings.TrimSpace(note)}
			}
			s.state.Asks[i].ResolvedAt = now
			if err := s.saveLocked(); err != nil {
				s.state.Asks[i] = prev
				return PendingAsk{}, err
			}
			return cloneAsk(s.state.Asks[i]), nil
		}
	}
	return PendingAsk{}, fmt.Errorf("pending ask not found: %s", askID)
}

// GetAsk returns a PendingAsk by ID.
func (s *Store) GetAsk(askID string) (PendingAsk, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, a := range s.state.Asks {
		if a.ID == askID {
			return cloneAsk(a), true
		}
	}
	return PendingAsk{}, false
}

// ListAsks returns asks optionally filtered by jamID and status.
func (s *Store) ListAsks(jamID, status string) []PendingAsk {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []PendingAsk{}
	for _, a := range s.state.Asks {
		if jamID != "" && a.JamID != jamID {
			continue
		}
		if status != "" && a.Status != status {
			continue
		}
		out = append(out, cloneAsk(a))
	}
	return out
}

// CompleteWorktreeLifecycle atomically persists the updated WorktreeRecord (merged/discarded)
// together with clearing wt.JamID's binding (and optional Crew archival) under a single Store lock.
func (s *Store) CompleteWorktreeLifecycle(wt WorktreeRecord, archiveCrew bool) (Jam, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	wtCopy := cloneWorktree(wt)
	wtCopy.PendingOp = ""
	wtCopy.PendingStrategy = ""
	wtCopy.PendingBaseHead = ""
	wtCopy.PendingBranchHead = ""
	wtCopy.PendingCommitSHA = ""
	wtIdx := -1
	var prevWt WorktreeRecord
	for i := range s.state.Worktrees {
		if s.state.Worktrees[i].ID == wtCopy.ID {
			wtIdx = i
			prevWt = cloneWorktree(s.state.Worktrees[i])
			s.state.Worktrees[i] = wtCopy
			break
		}
	}
	if wtIdx < 0 {
		s.state.Worktrees = append(s.state.Worktrees, wtCopy)
	}

	jamIdx := -1
	var prevJam Jam
	var updatedJam Jam
	now := nowISO()
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == wt.JamID {
			jamIdx = i
			prevJam = cloneJam(s.state.Jams[i])
			cur := cloneJam(prevJam)
			cur.WorktreeID = ""
			if archiveCrew {
				cur.Status = JamStatusArchived
				cur.SettledAt = now
				cur.Unread = false
				cur.ActiveRunStartedAt = ""
				cur.PersonActive = false
			}
			cur.UpdatedAt = now
			normalizeJam(&cur)
			s.state.Jams[i] = cur
			updatedJam = cloneJam(cur)
			break
		}
	}

	if err := s.saveLocked(); err != nil {
		if wtIdx >= 0 {
			s.state.Worktrees[wtIdx] = prevWt
		} else {
			s.state.Worktrees = s.state.Worktrees[:len(s.state.Worktrees)-1]
		}
		if jamIdx >= 0 {
			s.state.Jams[jamIdx] = prevJam
		}
		return Jam{}, false, err
	}
	return updatedJam, jamIdx >= 0, nil
}

// SaveWorktree inserts or updates a WorktreeRecord.
func (s *Store) SaveWorktree(wt WorktreeRecord) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	wtCopy := cloneWorktree(wt)
	replaced := false
	prevIdx := -1
	var prevWt WorktreeRecord
	for i := range s.state.Worktrees {
		if s.state.Worktrees[i].ID == wtCopy.ID {
			prevIdx = i
			prevWt = cloneWorktree(s.state.Worktrees[i])
			s.state.Worktrees[i] = wtCopy
			replaced = true
			break
		}
	}
	if !replaced {
		s.state.Worktrees = append(s.state.Worktrees, wtCopy)
	}
	if err := s.saveLocked(); err != nil {
		if replaced {
			s.state.Worktrees[prevIdx] = prevWt
		} else {
			s.state.Worktrees = s.state.Worktrees[:len(s.state.Worktrees)-1]
		}
		return err
	}
	return nil
}

// GetWorktree finds a WorktreeRecord by ID.
func (s *Store) GetWorktree(id string) (WorktreeRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, w := range s.state.Worktrees {
		if w.ID == id {
			return cloneWorktree(w), true
		}
	}
	return WorktreeRecord{}, false
}

// GetWorktreeByJam returns the most recent WorktreeRecord for a Jam.
func (s *Store) GetWorktreeByJam(jamID string) (WorktreeRecord, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for i := len(s.state.Worktrees) - 1; i >= 0; i-- {
		if s.state.Worktrees[i].JamID == jamID {
			return cloneWorktree(s.state.Worktrees[i]), true
		}
	}
	return WorktreeRecord{}, false
}

// ListWorktrees returns all stored worktrees.
func (s *Store) ListWorktrees() []WorktreeRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]WorktreeRecord, len(s.state.Worktrees))
	for i, w := range s.state.Worktrees {
		out[i] = cloneWorktree(w)
	}
	return out
}

// UpdateWorktreeReview updates the independent review gate metadata on a WorktreeRecord
// and persists atomically.
func (s *Store) UpdateWorktreeReview(worktreeID, status, crewID, summary string) (WorktreeRecord, error) {
	wtID := strings.TrimSpace(worktreeID)
	if wtID == "" {
		return WorktreeRecord{}, errors.New("worktreeId is required")
	}
	st := strings.ToLower(strings.TrimSpace(status))
	if !IsValidWorktreeReviewStatus(st) {
		return WorktreeRecord{}, fmt.Errorf("invalid worktree review status %q (expected none|running|passed|issues)", status)
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Worktrees {
		if s.state.Worktrees[i].ID == wtID {
			prev := cloneWorktree(s.state.Worktrees[i])
			cur := cloneWorktree(s.state.Worktrees[i])
			cur.ReviewStatus = st
			cur.ReviewCrewID = strings.TrimSpace(crewID)
			cur.ReviewSummary = strings.TrimSpace(summary)
			cur.ReviewUpdatedAt = nowISO()
			s.state.Worktrees[i] = cur
			if err := s.saveLocked(); err != nil {
				s.state.Worktrees[i] = prev
				return WorktreeRecord{}, err
			}
			return cloneWorktree(cur), nil
		}
	}
	return WorktreeRecord{}, fmt.Errorf("worktree not found: %s", wtID)
}

// GetSettings returns a copy of current AppSettings.
func (s *Store) GetSettings() AppSettings {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return cloneSettings(s.state.Settings)
}

// UpdateSettings applies a mutator callback to AppSettings, validates KnownProjects paths, and persists atomically.
func (s *Store) UpdateSettings(fn func(*AppSettings)) (AppSettings, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := cloneSettings(s.state.Settings)
	next := cloneSettings(s.state.Settings)
	if fn != nil {
		fn(&next)
	}
	for _, kp := range next.KnownProjects {
		p := strings.TrimSpace(kp.Path)
		if p == "" {
			continue
		}
		if err := s.validateKnownProjectPath(p); err != nil {
			return AppSettings{}, err
		}
	}
	next = mergeMissingSettingDefaults(next)
	s.state.Settings = next
	if err := s.saveLocked(); err != nil {
		s.state.Settings = prev
		return AppSettings{}, err
	}
	return cloneSettings(next), nil
}

func (s *Store) validateKnownProjectPath(p string) error {
	if strings.ContainsRune(p, '\x00') {
		return fmt.Errorf("%w: knownProject path contains null byte", ErrInvalidPath)
	}
	if !filepath.IsAbs(p) {
		return fmt.Errorf("%w: knownProject path must be absolute: %q", ErrInvalidPath, p)
	}
	cleaned := filepath.Clean(p)
	if s.isInternalPath(cleaned) {
		return fmt.Errorf("%w: knownProject path cannot point inside store dataDir: %s", ErrPathEscape, cleaned)
	}
	if err := ValidateWorkspaceDir(cleaned); err != nil {
		return fmt.Errorf("%w: %s", ErrPathEscape, err.Error())
	}
	return nil
}

// ListRecentWorkspaces collects known projects and Captain/Jam workspaces,
// skipping internal store directories, hidden dot-directories, user home root, and restricted system directories,
// and probes Git status using fast lock-free .git/HEAD inspection with a short TTL cache (never spawning git subprocesses).
func (s *Store) ListRecentWorkspaces() []WorkspaceOption {
	s.mu.RLock()
	known := cloneWorkspaceOptions(s.state.Settings.KnownProjects)
	paths := make([]string, 0, len(known)+len(s.state.Captains)+len(s.state.Jams))
	for _, kp := range known {
		if kp.Path != "" {
			paths = append(paths, kp.Path)
		}
	}
	for _, c := range s.state.Captains {
		if c.DefaultWorkspacePath != "" {
			paths = append(paths, c.DefaultWorkspacePath)
		}
	}
	for _, j := range s.state.Jams {
		if j.WorkspacePath != "" && j.WorktreeID == "" {
			paths = append(paths, j.WorkspacePath)
		}
	}
	s.mu.RUnlock()

	seen := make(map[string]bool)
	var gitRepos []WorkspaceOption
	var plainDirs []WorkspaceOption

	for _, raw := range paths {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		abs, err := filepath.Abs(raw)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		key := strings.ToLower(abs)
		if seen[key] || s.isInternalPath(abs) || ValidateWorkspaceDir(abs) != nil {
			continue
		}
		info, err := os.Stat(abs)
		if err != nil || !info.IsDir() {
			continue
		}
		seen[key] = true

		isGit, branch := s.probeGitWorkspace(abs)
		name := filepath.Base(abs)
		if name == "" || name == "." || name == string(filepath.Separator) {
			name = abs
		}
		opt := WorkspaceOption{
			Path:   abs,
			Name:   name,
			IsGit:  isGit,
			Branch: branch,
		}
		if isGit {
			gitRepos = append(gitRepos, opt)
		} else {
			plainDirs = append(plainDirs, opt)
		}
	}

	out := make([]WorkspaceOption, 0, len(gitRepos)+len(plainDirs))
	out = append(out, gitRepos...)
	out = append(out, plainDirs...)
	return out
}

// Snapshot builds a full StateSnapshot for the frontend (default tail 300 events per jam).
func (s *Store) Snapshot() StateSnapshot {
	return s.SnapshotFor("", 300)
}

// SnapshotFor builds a StateSnapshot optionally scoped to captainID and eventLimit.
func (s *Store) SnapshotFor(captainID string, eventLimit int) StateSnapshot {
	return s.SnapshotWithOptions(SnapshotOptions{
		CaptainID:  captainID,
		EventLimit: eventLimit,
	})
}

// SnapshotWithOptions builds a StateSnapshot with optional captain scoping and lazy event omission.
func (s *Store) SnapshotWithOptions(opts SnapshotOptions) StateSnapshot {
	recentWorkspaces := s.ListRecentWorkspaces()

	filterCap := strings.TrimSpace(opts.CaptainID)
	eventLimit := opts.EventLimit
	if !opts.OmitEvents && eventLimit <= 0 {
		eventLimit = 300
	}

	s.mu.RLock()

	jams := make([]Jam, 0, len(s.state.Jams))
	jamIDs := make(map[string]bool, len(s.state.Jams))
	for _, j := range s.state.Jams {
		if filterCap != "" && j.ID != filterCap && j.CaptainID != filterCap {
			continue
		}
		jams = append(jams, cloneJam(j))
		jamIDs[j.ID] = true
	}
	sort.SliceStable(jams, func(i, j int) bool {
		return jams[i].UpdatedAt > jams[j].UpdatedAt
	})

	captains := make([]CaptainMeta, 0, len(s.state.Captains))
	for _, c := range s.state.Captains {
		if filterCap != "" && c.JamID != filterCap {
			continue
		}
		captains = append(captains, cloneCaptain(c))
	}

	tasks := make([]CaptainTask, 0, len(s.state.Tasks))
	for _, t := range s.state.Tasks {
		if filterCap != "" && t.CaptainID != filterCap {
			continue
		}
		tasks = append(tasks, cloneTask(t))
	}

	asks := make([]PendingAsk, 0, len(s.state.Asks))
	for _, a := range s.state.Asks {
		if filterCap != "" && !jamIDs[a.JamID] && a.CaptainID != filterCap {
			continue
		}
		asks = append(asks, cloneAsk(a))
	}

	worktrees := make([]WorktreeRecord, 0, len(s.state.Worktrees))
	for _, w := range s.state.Worktrees {
		if w.Status == "discarded" {
			continue
		}
		if filterCap != "" && !jamIDs[w.JamID] && w.CaptainID != filterCap {
			continue
		}
		worktrees = append(worktrees, cloneWorktree(w))
	}

	// Build O(N) lookup indexes once under RLock to avoid O(J^2) card assembly.
	captainsByJam := make(map[string]int, len(s.state.Captains))
	for i := range s.state.Captains {
		captainsByJam[s.state.Captains[i].JamID] = i
	}
	liveAsksByJam := make(map[string]bool, len(s.state.Asks))
	for i := range s.state.Asks {
		if s.state.Asks[i].Status == AskStatusLive {
			liveAsksByJam[s.state.Asks[i].JamID] = true
		}
	}
	crewByCaptain := make(map[string][]*Jam, len(s.state.Captains))
	for i := range s.state.Jams {
		j := &s.state.Jams[i]
		if j.Role == RoleCrew && j.CaptainID != "" && j.Status != JamStatusArchived {
			crewByCaptain[j.CaptainID] = append(crewByCaptain[j.CaptainID], j)
		}
	}
	activeWorktreesByJam := make(map[string][]PullSummary)
	for i := range s.state.Worktrees {
		w := s.state.Worktrees[i]
		if w.Status != "active" {
			continue
		}
		activeWorktreesByJam[w.JamID] = append(activeWorktreesByJam[w.JamID], PullSummary{
			ID:         w.ID,
			WorktreeID: w.ID,
			Branch:     w.Branch,
			Status:     "open",
		})
	}

	cards := make([]ThreadCard, 0, len(jams))
	for _, j := range jams {
		var capPtr *CaptainMeta
		if j.Role == RoleCaptain {
			if capIdx, ok := captainsByJam[j.ID]; ok {
				c := cloneCaptain(s.state.Captains[capIdx])
				capPtr = &c
			}
		}
		var crew []*Jam
		if j.Role == RoleCaptain {
			crew = crewByCaptain[j.ID]
		}
		cards = append(cards, assembleThreadCard(j, capPtr, liveAsksByJam, crew, activeWorktreesByJam))
	}

	notices := make([]InterruptedNotice, 0, len(s.interruptedNotices))
	for _, n := range s.interruptedNotices {
		if filterCap != "" && n.CaptainID != filterCap && n.JamID != filterCap {
			continue
		}
		notices = append(notices, n)
	}

	var eventsByJam map[string][]EventRecord
	var eventsOmitted bool
	var outEventLimit int
	var uncachedJamIDs []string
	if opts.OmitEvents {
		eventsByJam = map[string][]EventRecord{}
		eventsOmitted = true
		outEventLimit = 0
	} else {
		eventsByJam = make(map[string][]EventRecord, len(jams))
		for _, j := range jams {
			if evts, ok := s.cacheGetTail(j.ID, eventLimit); ok {
				eventsByJam[j.ID] = evts
			} else {
				uncachedJamIDs = append(uncachedJamIDs, j.ID)
			}
		}
		outEventLimit = eventLimit
	}

	rtStatus := s.state.RuntimeStatus
	rtStatus.CloudAcpSupported = false
	latestSeq := s.state.LatestSeq
	settingsCopy := cloneSettings(s.state.Settings)
	modelsCopy := s.mergedModelsLocked()

	s.mu.RUnlock()

	for _, jid := range uncachedJamIDs {
		evts, err := s.readEventsFromDiskAndCache(jid, eventLimit)
		if err != nil || evts == nil {
			eventsByJam[jid] = []EventRecord{}
			continue
		}
		eventsByJam[jid] = evts
	}

	return StateSnapshot{
		SchemaVersion:      SchemaVersion,
		LatestSeq:          latestSeq,
		Captains:           captains,
		Jams:               jams,
		Cards:              cards,
		Tasks:              tasks,
		Asks:               asks,
		Worktrees:          worktrees,
		EventsByJam:        eventsByJam,
		EventsOmitted:      eventsOmitted,
		EventsLimit:        outEventLimit,
		Settings:           settingsCopy,
		RuntimeStatus:      rtStatus,
		Models:             modelsCopy,
		RecentWorkspaces:   recentWorkspaces,
		InterruptedNotices: notices,
	}
}

// BuildThreadCard builds the ThreadCard projection for a given Jam ID.
func (s *Store) BuildThreadCard(jamID string) (ThreadCard, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, j := range s.state.Jams {
		if j.ID == jamID {
			return s.buildThreadCardLocked(j), true
		}
	}
	return ThreadCard{}, false
}

func (s *Store) buildThreadCardLocked(jam Jam) ThreadCard {
	var capPtr *CaptainMeta
	if jam.Role == RoleCaptain {
		for i := range s.state.Captains {
			if s.state.Captains[i].JamID == jam.ID {
				c := cloneCaptain(s.state.Captains[i])
				capPtr = &c
				break
			}
		}
	}

	var crew []*Jam
	var relevantIDs map[string]bool
	if jam.Role == RoleCaptain {
		relevantIDs = map[string]bool{jam.ID: true}
		for i := range s.state.Jams {
			j := &s.state.Jams[i]
			if j.Role == RoleCrew && j.CaptainID == jam.ID && j.Status != JamStatusArchived {
				crew = append(crew, j)
				relevantIDs[j.ID] = true
			}
		}
	}

	liveAsksByJam := make(map[string]bool)
	for i := range s.state.Asks {
		a := &s.state.Asks[i]
		if a.Status != AskStatusLive {
			continue
		}
		if a.JamID == jam.ID || (relevantIDs != nil && relevantIDs[a.JamID]) {
			liveAsksByJam[a.JamID] = true
		}
	}

	activeWorktreesByJam := make(map[string][]PullSummary)
	for i := range s.state.Worktrees {
		w := s.state.Worktrees[i]
		if w.Status != "active" {
			continue
		}
		if w.JamID == jam.ID || (relevantIDs != nil && relevantIDs[w.JamID]) {
			activeWorktreesByJam[w.JamID] = append(activeWorktreesByJam[w.JamID], PullSummary{
				ID:         w.ID,
				WorktreeID: w.ID,
				Branch:     w.Branch,
				Status:     "open",
			})
		}
	}

	return assembleThreadCard(jam, capPtr, liveAsksByJam, crew, activeWorktreesByJam)
}

func assembleThreadCard(
	jam Jam,
	capPtr *CaptainMeta,
	liveAsksByJam map[string]bool,
	crew []*Jam,
	activeWorktreesByJam map[string][]PullSummary,
) ThreadCard {
	ask := liveAsksByJam[jam.ID]
	needsYou := ask || jam.FinalState == "pending_user" || jam.Status == JamStatusWaiting

	activeCrewCount := 0
	crewNeedsYou := false
	crewMentionCount := 0
	for _, c := range crew {
		if c.Status == JamStatusWorking || c.Status == JamStatusWaiting {
			activeCrewCount++
		}
		cNeeds := liveAsksByJam[c.ID] || c.FinalState == "pending_user" || c.Status == JamStatusWaiting
		if cNeeds {
			crewNeedsYou = true
		}
		if c.Unread || cNeeds {
			crewMentionCount++
		}
	}

	pulls := []PullSummary{}
	if ps := activeWorktreesByJam[jam.ID]; len(ps) > 0 {
		pulls = append(pulls, ps...)
	}
	if jam.Role == RoleCaptain {
		for _, c := range crew {
			if ps := activeWorktreesByJam[c.ID]; len(ps) > 0 {
				pulls = append(pulls, ps...)
			}
		}
	}

	return ThreadCard{
		JamID:              jam.ID,
		Code:               jam.Code,
		Role:               jam.Role,
		CaptainID:          jam.CaptainID,
		Title:              jam.Title,
		Status:             jam.Status,
		FinalState:         jam.FinalState,
		Model:              jam.Model,
		TaskID:             jam.TaskID,
		NeedsYou:           needsYou,
		Ask:                ask,
		CrewNeedsYou:       crewNeedsYou,
		CrewCount:          len(crew),
		ActiveCrewCount:    activeCrewCount,
		CrewMentionCount:   crewMentionCount,
		Captain:            capPtr,
		Pulls:              pulls,
		SettledAt:          jam.SettledAt,
		UpdatedAt:          jam.UpdatedAt,
		ActiveRunStartedAt: jam.ActiveRunStartedAt,
		Unread:             jam.Unread,
		WorktreeID:         jam.WorktreeID,
		LastSummary:        jam.LastSummary,
	}
}

// addKnownProjectLocked updates KnownProjects in memory only — never spawns subprocesses or blocks on disk I/O.
func (s *Store) addKnownProjectLocked(rawPath string, isGit bool, branch string) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || s.isInternalPath(trimmed) || ValidateWorkspaceDir(trimmed) != nil {
		return
	}
	abs := trimmed
	if a, err := filepath.Abs(trimmed); err == nil {
		abs = filepath.Clean(a)
	}
	name := filepath.Base(abs)
	if name == "" || name == "." {
		name = abs
	}
	next := append(s.state.Settings.KnownProjects, WorkspaceOption{
		Path:   abs,
		Name:   name,
		IsGit:  isGit,
		Branch: branch,
	})
	s.state.Settings.KnownProjects = normalizeKnownProjects(next)
}

func (s *Store) isInternalPath(p string) bool {
	abs := filepath.Clean(p)
	if a, err := filepath.Abs(abs); err == nil {
		abs = filepath.Clean(a)
	}
	return isWithinDir(s.dataDir, abs)
}

func (s *Store) cachedGitWorkspace(dir string) (bool, string) {
	abs := filepath.Clean(dir)
	if a, err := filepath.Abs(abs); err == nil {
		abs = filepath.Clean(a)
	}
	key := strings.ToLower(abs)
	s.gitCacheMu.RLock()
	entry, ok := s.gitCache[key]
	s.gitCacheMu.RUnlock()
	if ok && time.Since(entry.checkedAt) < gitCacheTTL {
		return entry.isGit, entry.branch
	}
	return false, ""
}

// probeGitWorkspace inspects Git metadata outside s.mu using a short TTL cache and pure
// filesystem .git/HEAD inspection (zero subprocess spawning).
func (s *Store) probeGitWorkspace(dir string) (bool, string) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return false, ""
	}
	abs := trimmed
	if a, err := filepath.Abs(trimmed); err == nil {
		abs = filepath.Clean(a)
	}
	key := strings.ToLower(abs)

	s.gitCacheMu.RLock()
	if s.gitCache != nil {
		if entry, ok := s.gitCache[key]; ok && time.Since(entry.checkedAt) < gitCacheTTL {
			s.gitCacheMu.RUnlock()
			return entry.isGit, entry.branch
		}
	}
	s.gitCacheMu.RUnlock()

	isGit, branch := inspectGitWorkspaceFast(abs)

	s.gitCacheMu.Lock()
	if s.gitCache == nil {
		s.gitCache = make(map[string]gitProbeEntry)
	}
	s.gitCache[key] = gitProbeEntry{
		isGit:     isGit,
		branch:    branch,
		checkedAt: time.Now(),
	}
	s.gitCacheMu.Unlock()
	return isGit, branch
}

// inspectGitWorkspaceFast walks upward from dir to locate .git (directory or gitdir file)
// and reads HEAD directly without spawning any git subprocess.
func inspectGitWorkspaceFast(dir string) (bool, string) {
	cur := filepath.Clean(dir)
	for {
		dotGit := filepath.Join(cur, ".git")
		info, err := os.Stat(dotGit)
		if err == nil {
			gitDir := ""
			if info.IsDir() {
				gitDir = dotGit
			} else {
				// Worktree or submodule: .git is a file containing "gitdir: <path>".
				if raw, rErr := os.ReadFile(dotGit); rErr == nil {
					line := strings.TrimSpace(strings.SplitN(string(raw), "\n", 2)[0])
					if strings.HasPrefix(strings.ToLower(line), "gitdir:") {
						target := strings.TrimSpace(line[len("gitdir:"):])
						if target != "" {
							if !filepath.IsAbs(target) {
								target = filepath.Join(cur, target)
							}
							gitDir = filepath.Clean(target)
						}
					}
				}
			}
			if gitDir == "" {
				return true, ""
			}
			headRaw, hErr := os.ReadFile(filepath.Join(gitDir, "HEAD"))
			if hErr != nil {
				return true, ""
			}
			head := strings.TrimSpace(string(headRaw))
			if strings.HasPrefix(head, "ref:") {
				ref := strings.TrimSpace(strings.TrimPrefix(head, "ref:"))
				if strings.HasPrefix(ref, "refs/heads/") {
					return true, strings.TrimPrefix(ref, "refs/heads/")
				}
				return true, ref
			}
			if head != "" {
				return true, "HEAD"
			}
			return true, ""
		}

		parent := filepath.Dir(cur)
		if parent == cur {
			return false, ""
		}
		cur = parent
	}
}

func normalizeKnownProjects(raw []WorkspaceOption) []WorkspaceOption {
	seen := make(map[string]bool, len(raw))
	out := make([]WorkspaceOption, 0, len(raw))
	for _, item := range raw {
		p := strings.TrimSpace(item.Path)
		if p == "" || strings.ContainsRune(p, '\x00') || ValidateWorkspaceDir(p) != nil {
			continue
		}
		cleaned := filepath.Clean(p)
		key := strings.ToLower(cleaned)
		if seen[key] {
			continue
		}
		seen[key] = true
		if strings.TrimSpace(item.Name) == "" {
			item.Name = filepath.Base(cleaned)
		}
		item.Path = cleaned
		out = append(out, item)
	}
	return out
}

func validateSafeID(id, label string) (string, error) {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return "", fmt.Errorf("%s cannot be empty", label)
	}
	if strings.Contains(trimmed, "..") || strings.ContainsAny(trimmed, `/\:*?"<>|`+"\x00") {
		return "", fmt.Errorf("invalid %s: %q", label, id)
	}
	return trimmed, nil
}

// IsValidTaskStatus reports whether st is a supported CaptainTask status.
func IsValidTaskStatus(st string) bool {
	return isValidTaskStatus(st)
}

func isValidTaskStatus(st string) bool {
	switch st {
	case TaskStatusTodo, TaskStatusInProgress, TaskStatusWaiting,
		TaskStatusNeedsYou, TaskStatusInReview, TaskStatusDone, TaskStatusCanceled:
		return true
	default:
		return false
	}
}

// IsValidTaskPriority reports whether p is a supported CaptainTask priority.
func IsValidTaskPriority(p string) bool {
	return isValidTaskPriority(p)
}

func isValidTaskPriority(p string) bool {
	switch p {
	case TaskPriorityUrgent, TaskPriorityHigh, TaskPriorityNormal, TaskPriorityLow:
		return true
	default:
		return false
	}
}

func newPrefixedID(prefix string) string {
	nowMs := time.Now().UnixMilli()
	var timePart [10]byte
	for i := 9; i >= 0; i-- {
		timePart[i] = ulidAlphabet[nowMs%32]
		nowMs /= 32
	}
	var rnd [10]byte
	_, _ = rand.Read(rnd[:])
	var randPart [10]byte
	for i, b := range rnd {
		randPart[i] = ulidAlphabet[b%32]
	}
	return prefix + "_" + string(timePart[:]) + string(randPart[:])
}

func randomHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func nowISO() string {
	return time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func removeString(list []string, target string) []string {
	out := make([]string, 0, len(list))
	for _, item := range list {
		if item != target {
			out = append(out, item)
		}
	}
	return out
}

func normalizeStringList(raw []string) []string {
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, s := range raw {
		trimmed := strings.TrimSpace(s)
		if trimmed == "" || seen[trimmed] {
			continue
		}
		seen[trimmed] = true
		out = append(out, trimmed)
	}
	return out
}

func jamsEqual(a, b Jam) bool {
	if a.ID != b.ID ||
		a.Code != b.Code ||
		a.Role != b.Role ||
		a.CaptainID != b.CaptainID ||
		a.Title != b.Title ||
		a.TitleSource != b.TitleSource ||
		a.AcpSessionID != b.AcpSessionID ||
		a.WorkspacePath != b.WorkspacePath ||
		a.ExplicitAdditionalDirs != b.ExplicitAdditionalDirs ||
		a.WorktreeID != b.WorktreeID ||
		a.Model != b.Model ||
		a.AcpThoughtLevel != b.AcpThoughtLevel ||
		a.AcpMode != b.AcpMode ||
		a.CrewRole != b.CrewRole ||
		a.CrewTier != b.CrewTier ||
		a.CrewTierReason != b.CrewTierReason ||
		a.ExecutionTarget != b.ExecutionTarget ||
		a.ReviewTargetWorktreeID != b.ReviewTargetWorktreeID ||
		a.Status != b.Status ||
		a.FinalState != b.FinalState ||
		a.SettledAt != b.SettledAt ||
		a.ActiveRunStartedAt != b.ActiveRunStartedAt ||
		a.LastSummary != b.LastSummary ||
		a.Unread != b.Unread ||
		a.PersonActive != b.PersonActive ||
		a.ConfigVersion != b.ConfigVersion ||
		a.WorkspaceVersion != b.WorkspaceVersion ||
		a.TaskID != b.TaskID ||
		a.CreatedAt != b.CreatedAt ||
		a.UpdatedAt != b.UpdatedAt {
		return false
	}
	if !slices.Equal(a.AdditionalDirs, b.AdditionalDirs) ||
		!slices.Equal(a.AssignedSkills, b.AssignedSkills) ||
		!slices.Equal(a.AvailableCommands, b.AvailableCommands) {
		return false
	}
	if !configOptionsEqual(a.ConfigOptions, b.ConfigOptions) {
		return false
	}
	if !pendingQueueEqual(a.PendingQueue, b.PendingQueue) {
		return false
	}
	if !pendingQueueItemPtrEqual(a.InFlightQueueItem, b.InFlightQueueItem) {
		return false
	}
	if (a.Usage == nil) != (b.Usage == nil) {
		return false
	}
	if a.Usage != nil && *a.Usage != *b.Usage {
		return false
	}
	return contextLedgerPtrEqual(a.ContextLedger, b.ContextLedger)
}

func configOptionsEqual(a, b []ConfigOptionSnapshot) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].ID != b[i].ID ||
			a[i].Name != b[i].Name ||
			a[i].Category != b[i].Category ||
			a[i].Type != b[i].Type ||
			a[i].CurrentValue != b[i].CurrentValue ||
			!slices.Equal(a[i].Options, b[i].Options) {
			return false
		}
	}
	return true
}

func pendingQueueEqual(a, b []PendingQueueItem) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !pendingQueueItemEqual(a[i], b[i]) {
			return false
		}
	}
	return true
}

func pendingQueueItemPtrEqual(a, b *PendingQueueItem) bool {
	if (a == nil) != (b == nil) {
		return false
	}
	if a == nil {
		return true
	}
	return pendingQueueItemEqual(*a, *b)
}

func pendingQueueItemEqual(a, b PendingQueueItem) bool {
	return a.ID == b.ID &&
		a.Text == b.Text &&
		a.Delivery == b.Delivery &&
		a.SkipEmitUserMessage == b.SkipEmitUserMessage &&
		a.Model == b.Model &&
		a.AcpThoughtLevel == b.AcpThoughtLevel &&
		a.AcpMode == b.AcpMode &&
		a.DispatchState == b.DispatchState &&
		a.CreatedAt == b.CreatedAt &&
		slices.Equal(a.Attachments, b.Attachments)
}

func contextLedgerPtrEqual(a, b *ContextLedger) bool {
	if (a == nil) != (b == nil) {
		return false
	}
	if a == nil {
		return true
	}
	return a.JamID == b.JamID &&
		a.TotalBytes == b.TotalBytes &&
		a.TotalTokens == b.TotalTokens &&
		a.CompactAtTokens == b.CompactAtTokens &&
		a.ContextWindowTokens == b.ContextWindowTokens &&
		a.Utilization == b.Utilization &&
		a.UpdatedAt == b.UpdatedAt &&
		maps.Equal(a.Segments, b.Segments)
}

func cloneStringSlice(in []string) []string {
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneWorkspaceOptions(in []WorkspaceOption) []WorkspaceOption {
	out := make([]WorkspaceOption, len(in))
	copy(out, in)
	return out
}

func cloneJam(j Jam) Jam {
	j.AdditionalDirs = cloneStringSlice(j.AdditionalDirs)
	if len(j.AssignedSkills) > 0 {
		j.AssignedSkills = cloneStringSlice(j.AssignedSkills)
	} else {
		j.AssignedSkills = nil
	}
	cmds := make([]AcpCommand, len(j.AvailableCommands))
	copy(cmds, j.AvailableCommands)
	j.AvailableCommands = cmds

	opts := make([]ConfigOptionSnapshot, len(j.ConfigOptions))
	for i, opt := range j.ConfigOptions {
		choices := make([]ConfigOptionChoice, len(opt.Options))
		copy(choices, opt.Options)
		opt.Options = choices
		opts[i] = opt
	}
	j.ConfigOptions = opts

	if len(j.PendingQueue) > 0 {
		pq := make([]PendingQueueItem, len(j.PendingQueue))
		for i, item := range j.PendingQueue {
			pq[i] = clonePendingQueueItem(item)
		}
		j.PendingQueue = pq
	}
	j.InFlightQueueItem = clonePendingQueueItemPtr(j.InFlightQueueItem)

	if j.Usage != nil {
		u := *j.Usage
		j.Usage = &u
	}
	if j.ContextLedger != nil {
		l := *j.ContextLedger
		if l.Segments != nil {
			segs := make(map[string]ContextSegmentStats, len(l.Segments))
			for k, v := range l.Segments {
				segs[k] = v
			}
			l.Segments = segs
		}
		j.ContextLedger = &l
	}
	return j
}

func clonePendingQueueItem(item PendingQueueItem) PendingQueueItem {
	if len(item.Attachments) > 0 {
		atts := make([]QueueAttachment, len(item.Attachments))
		copy(atts, item.Attachments)
		item.Attachments = atts
	}
	return item
}

func clonePendingQueueItemPtr(item *PendingQueueItem) *PendingQueueItem {
	if item == nil {
		return nil
	}
	cp := clonePendingQueueItem(*item)
	return &cp
}

func cloneCaptain(c CaptainMeta) CaptainMeta {
	return cloneCaptainMeta(c)
}

func cloneCaptainMeta(c CaptainMeta) CaptainMeta {
	c.AdditionalDirs = cloneStringSlice(c.AdditionalDirs)
	c.CrewIDs = cloneStringSlice(c.CrewIDs)
	c.CrewOverrides = cloneCrewDefaultsConfig(c.CrewOverrides)
	c.WorkflowPolicy = cloneWorkflowPolicy(c.WorkflowPolicy)
	return c
}

func cloneWorktree(w WorktreeRecord) WorktreeRecord {
	return w
}

func cloneTask(t CaptainTask) CaptainTask {
	t.BlockedBy = cloneStringSlice(t.BlockedBy)
	comments := make([]TaskComment, len(t.Comments))
	copy(comments, t.Comments)
	t.Comments = comments
	return t
}

func cloneAsk(a PendingAsk) PendingAsk {
	locs := make([]AskLocation, len(a.Locations))
	copy(locs, a.Locations)
	a.Locations = locs

	opts := make([]AskOption, len(a.Options))
	copy(opts, a.Options)
	a.Options = opts

	if a.DiffPreview != nil {
		d := *a.DiffPreview
		a.DiffPreview = &d
	}
	if a.DispatchPayload != nil {
		dp := *a.DispatchPayload
		tasks := make([]DispatchConfirmTask, len(dp.Tasks))
		for i, tk := range dp.Tasks {
			if len(tk.AdditionalDirs) > 0 {
				tk.AdditionalDirs = cloneStringSlice(tk.AdditionalDirs)
			}
			if len(tk.Skills) > 0 {
				tk.Skills = cloneStringSlice(tk.Skills)
			} else {
				tk.Skills = nil
			}
			tasks[i] = tk
		}
		dp.Tasks = tasks
		a.DispatchPayload = &dp
	}
	if a.Answer != nil {
		ans := *a.Answer
		a.Answer = &ans
	}
	return a
}

func cloneOrchestratorConfig(in *OrchestratorConfig) *OrchestratorConfig {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func cloneSettings(st AppSettings) AppSettings {
	st.KnownProjects = cloneWorkspaceOptions(st.KnownProjects)
	st.OrchestratorConfig = cloneOrchestratorConfig(st.OrchestratorConfig)
	st.CrewDefaults = cloneCrewDefaultsConfig(st.CrewDefaults)
	st.RemoteSSH = cloneRemoteSSHNodeConfig(st.RemoteSSH)
	st.WorkflowPolicy = cloneWorkflowPolicy(st.WorkflowPolicy)
	st.CustomModels = cloneCustomModels(st.CustomModels)
	st.SidebarPrefs = cloneSidebarViewPrefs(st.SidebarPrefs)
	return st
}

// MaskAPIKey returns a redacted API key display hint suitable for remote clients.
func MaskAPIKey(key string) string {
	trimmed := strings.TrimSpace(key)
	if trimmed == "" {
		return ""
	}
	r := []rune(trimmed)
	if len(r) <= 8 {
		return "****"
	}
	return string(r[:3]) + "***" + string(r[len(r)-4:])
}

// SanitizeAppSettingsForRemote clones AppSettings and redacts plaintext CustomModels[].APIKey values.
func SanitizeAppSettingsForRemote(in AppSettings) AppSettings {
	out := cloneSettings(in)
	for i := range out.CustomModels {
		rawKey := strings.TrimSpace(out.CustomModels[i].APIKey)
		out.CustomModels[i].HasAPIKey = rawKey != ""
		out.CustomModels[i].APIKeyHint = MaskAPIKey(rawKey)
		out.CustomModels[i].APIKey = ""
	}
	return out
}

// SanitizeSnapshotForRemote returns a shallow-safe copy of snap with remote secrets redacted.
func SanitizeSnapshotForRemote(snap StateSnapshot) StateSnapshot {
	snap.Settings = SanitizeAppSettingsForRemote(snap.Settings)
	return snap
}

func cloneCustomModels(in []CustomModelConfig) []CustomModelConfig {
	if in == nil {
		return nil
	}
	out := make([]CustomModelConfig, len(in))
	copy(out, in)
	return out
}

func normalizeCustomModels(raw []CustomModelConfig) []CustomModelConfig {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(raw))
	out := make([]CustomModelConfig, 0, len(raw))
	for _, cm := range raw {
		cm.ID = strings.TrimSpace(cm.ID)
		cm.Name = strings.TrimSpace(cm.Name)
		cm.Protocol = strings.ToLower(strings.TrimSpace(cm.Protocol))
		cm.BaseURL = strings.TrimSpace(cm.BaseURL)
		cm.APIKey = strings.TrimSpace(cm.APIKey)
		cm.HasAPIKey = false
		cm.APIKeyHint = ""
		cm.ModelID = strings.TrimSpace(cm.ModelID)
		if cm.ContextWindow < 0 {
			cm.ContextWindow = 0
		}
		if cm.ID == "" {
			if cm.Name == "" && cm.ModelID == "" && cm.BaseURL == "" {
				continue
			}
			cm.ID = newPrefixedID("cm")
		}
		if seen[cm.ID] {
			continue
		}
		seen[cm.ID] = true
		out = append(out, cm)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func cloneCrewDifficultyRouting(in *CrewDifficultyRouting) *CrewDifficultyRouting {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func cloneCrewDefaultsConfig(in *CrewDefaultsConfig) *CrewDefaultsConfig {
	if in == nil {
		return nil
	}
	cp := &CrewDefaultsConfig{
		DefaultProfile:    in.DefaultProfile,
		DifficultyRouting: cloneCrewDifficultyRouting(in.DifficultyRouting),
	}
	if in.RoleProfiles != nil {
		rp := make(map[string]CrewModelProfile, len(in.RoleProfiles))
		for k, v := range in.RoleProfiles {
			rp[k] = v
		}
		cp.RoleProfiles = rp
	}
	return cp
}

func cloneWorkflowPolicy(in *WorkflowPolicy) *WorkflowPolicy {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func cloneRemoteSSHNodeConfig(in *RemoteSSHNodeConfig) *RemoteSSHNodeConfig {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func normalizeCrewModelProfile(p CrewModelProfile) CrewModelProfile {
	p.Model = strings.TrimSpace(p.Model)
	p.ThoughtLevel = strings.TrimSpace(p.ThoughtLevel)
	p.Mode = strings.TrimSpace(p.Mode)
	et := strings.ToLower(strings.TrimSpace(p.ExecutionTarget))
	if et != "" && !IsValidExecutionTarget(et) {
		et = ""
	}
	p.ExecutionTarget = et
	return p
}

func normalizeCrewDifficultyRouting(in *CrewDifficultyRouting) *CrewDifficultyRouting {
	if in == nil {
		return nil
	}
	out := *in
	out.Standard = CrewModelProfile{
		Model:        strings.TrimSpace(out.Standard.Model),
		ThoughtLevel: strings.TrimSpace(out.Standard.ThoughtLevel),
	}
	out.Complex = CrewModelProfile{
		Model:        strings.TrimSpace(out.Complex.Model),
		ThoughtLevel: strings.TrimSpace(out.Complex.ThoughtLevel),
	}
	return &out
}

func normalizeCrewDefaultsConfig(in *CrewDefaultsConfig) *CrewDefaultsConfig {
	if in == nil {
		return nil
	}
	out := &CrewDefaultsConfig{
		DefaultProfile:    normalizeCrewModelProfile(in.DefaultProfile),
		DifficultyRouting: normalizeCrewDifficultyRouting(in.DifficultyRouting),
	}
	if len(in.RoleProfiles) > 0 {
		rp := make(map[string]CrewModelProfile, len(in.RoleProfiles))
		for k, v := range in.RoleProfiles {
			nk := strings.ToLower(strings.TrimSpace(k))
			if nk == "" {
				continue
			}
			rp[nk] = normalizeCrewModelProfile(v)
		}
		if len(rp) > 0 {
			out.RoleProfiles = rp
		}
	}
	return out
}

func normalizeWorkflowPolicy(in *WorkflowPolicy) *WorkflowPolicy {
	if in == nil {
		return nil
	}
	out := *in
	mode := strings.ToLower(strings.TrimSpace(out.ReviewGateMode))
	if !IsValidReviewGateMode(mode) {
		if out.Enabled {
			mode = ReviewGateRecommend
		} else {
			mode = ReviewGateOff
		}
	}
	out.ReviewGateMode = mode
	return &out
}

func normalizeRemoteSSHNodeConfig(in *RemoteSSHNodeConfig) *RemoteSSHNodeConfig {
	if in == nil {
		return nil
	}
	out := *in
	out.Label = strings.TrimSpace(out.Label)
	out.Host = strings.TrimSpace(out.Host)
	out.IdentityFile = strings.TrimSpace(out.IdentityFile)
	out.RemoteBin = strings.TrimSpace(out.RemoteBin)
	out.RemoteWorkspace = strings.TrimSpace(out.RemoteWorkspace)
	if out.Port < 0 || out.Port > 65535 {
		out.Port = 22
	}
	return &out
}

func cloneSidebarViewPrefs(in *SidebarViewPrefs) *SidebarViewPrefs {
	if in == nil {
		return nil
	}
	cp := *in
	if in.CollapsedCaptainIds != nil {
		cp.CollapsedCaptainIds = cloneStringSlice(in.CollapsedCaptainIds)
	} else {
		cp.CollapsedCaptainIds = []string{}
	}
	return &cp
}

func normalizeSidebarViewPrefs(in *SidebarViewPrefs) *SidebarViewPrefs {
	if in == nil {
		return nil
	}
	out := *in
	mode := strings.ToLower(strings.TrimSpace(out.Mode))
	if !IsValidSidebarViewMode(mode) {
		mode = SidebarModeList
	}
	out.Mode = mode

	density := strings.ToLower(strings.TrimSpace(out.Density))
	if !IsValidSidebarDensity(density) {
		density = SidebarDensityComfortable
	}
	out.Density = density

	sortBy := strings.ToLower(strings.TrimSpace(out.SortBy))
	if !IsValidCaptainSortBy(sortBy) {
		sortBy = CaptainSortManual
	}
	out.SortBy = sortBy

	groupBy := strings.ToLower(strings.TrimSpace(out.GroupBy))
	if !IsValidCaptainGroupBy(groupBy) {
		groupBy = CaptainGroupNone
	}
	out.GroupBy = groupBy

	if out.WidthPx < 0 {
		out.WidthPx = 0
	}

	collapsed := normalizeStringList(out.CollapsedCaptainIds)
	if collapsed == nil {
		collapsed = []string{}
	}
	out.CollapsedCaptainIds = collapsed
	return &out
}
