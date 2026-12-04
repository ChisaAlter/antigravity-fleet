package store

import "strings"

const (
	// SchemaVersion is the current on-disk schema version for state.json.
	SchemaVersion = 3

	// Jam roles (captain, crew, and standalone session).
	RoleCaptain = "captain"
	RoleCrew    = "crew"
	RoleSession = "session"

	// JamRole* aliases for callers referencing roles with explicit JamRole prefix.
	JamRoleCaptain = RoleCaptain
	JamRoleCrew    = RoleCrew
	JamRoleSession = RoleSession

	// Jam title sources.
	TitleSourceDefault       = "default"
	TitleSourcePromptPreview = "prompt_preview"
	TitleSourceAcpAuto       = "acp_auto"
	TitleSourceManual        = "manual"

	// Jam lifecycle statuses.
	JamStatusIdle     = "idle"
	JamStatusWorking  = "working"
	JamStatusWaiting  = "waiting"
	JamStatusDone     = "done"
	JamStatusError    = "error"
	JamStatusArchived = "archived"

	// CaptainTask lifecycle statuses.
	TaskStatusTodo       = "todo"
	TaskStatusInProgress = "in_progress"
	TaskStatusWaiting    = "waiting"
	TaskStatusNeedsYou   = "needs_you"
	TaskStatusInReview   = "in_review"
	TaskStatusDone       = "done"
	TaskStatusCanceled   = "canceled"

	// CaptainTask priorities.
	TaskPriorityUrgent = "urgent"
	TaskPriorityHigh   = "high"
	TaskPriorityNormal = "normal"
	TaskPriorityLow    = "low"

	// PendingAsk kinds.
	AskKindPermission      = "permission"
	AskKindDispatchConfirm = "dispatch_confirm"
	AskKindClarify         = "clarify"

	// PendingAsk statuses.
	AskStatusLive      = "live"
	AskStatusAnswered  = "answered"
	AskStatusDismissed = "dismissed"

	// Settings defaults.
	DefaultModel            = "gemini-4-neon-high"
	DefaultCrewModel        = "gemini-4-hydrogen-high"
	DefaultComplexCrewModel = "gemini-4-neon-high"
	DefaultThoughtLevel     = "high"
	DefaultMode             = "accept-edits"
	DefaultDispatchMode     = "auto_async"
	DefaultTheme            = "system"
	DefaultMaxCrew          = 3
	MaxConcurrentCrewLimit  = 12
	DefaultCompactAt        = 400000

	// Crew difficulty routing tiers.
	CrewTierStandard = "standard"
	CrewTierComplex  = "complex"

	// Custom model identifier prefix and supported protocols.
	CustomModelPrefix       = "custom:"
	CustomProtocolOpenAI    = "openai"
	CustomProtocolAnthropic = "anthropic"

	// Pi runtime detection sources.
	PiSourceGlobal  = "global"
	PiSourceBundled = "bundled"
	PiSourceNone    = "none"

	// CrewRole values for specialized crew dispatches.
	CrewRoleCoder     = "coder"
	CrewRoleExplorer  = "explorer"
	CrewRoleReviewer  = "reviewer"
	CrewRoleArchitect = "architect"

	// CrewExecutionTarget values for crew execution placement.
	ExecTargetLocal       = "local"
	ExecTargetLightweight = "lightweight"
	ExecTargetRemoteSSH   = "remote_ssh"

	// WorkflowPolicy review gate modes.
	ReviewGateOff       = "off"
	ReviewGateRecommend = "recommend"
	ReviewGateStrict    = "strict"

	// WorktreeRecord independent review gate statuses.
	WorktreeReviewNone    = "none"
	WorktreeReviewRunning = "running"
	WorktreeReviewPassed  = "passed"
	WorktreeReviewIssues  = "issues"

	// SkillCatalogItem sources.
	SkillSourceDrive  = "drive"
	SkillSourcePstack = "pstack"
	SkillSourceGlobal = "global"

	// SkillCatalogItem categories.
	SkillCategoryWorkflow  = "workflow"
	SkillCategoryReview    = "review"
	SkillCategoryResearch  = "research"
	SkillCategoryPrinciple = "principle"
	SkillCategoryCustom    = "custom"

	// AvatarAssetPrefix identifies locally uploaded captain avatar files stored under <dataDir>/avatars/.
	AvatarAssetPrefix = "asset:"

	// SidebarViewPrefs mode, density, sort, and grouping values.
	SidebarModeList = "list"
	SidebarModeGrid = "grid"
	SidebarModeRail = "rail"

	SidebarDensityComfortable = "comfortable"
	SidebarDensityCompact     = "compact"

	CaptainSortManual = "manual"
	CaptainSortRecent = "recent"
	CaptainSortStatus = "status"
	CaptainSortName   = "name"

	CaptainGroupNone      = "none"
	CaptainGroupWorkspace = "workspace"
	CaptainGroupStatus    = "status"
)

// IsValidCrewRole reports whether role is one of the 4 supported crew roles.
func IsValidCrewRole(role string) bool {
	switch role {
	case CrewRoleCoder, CrewRoleExplorer, CrewRoleReviewer, CrewRoleArchitect:
		return true
	default:
		return false
	}
}

// IsValidCrewTier reports whether tier is a supported crew difficulty routing tier.
func IsValidCrewTier(tier string) bool {
	switch strings.ToLower(strings.TrimSpace(tier)) {
	case CrewTierStandard, CrewTierComplex:
		return true
	default:
		return false
	}
}

// IsValidExecutionTarget reports whether target is a supported crew execution target.
func IsValidExecutionTarget(target string) bool {
	switch target {
	case ExecTargetLocal, ExecTargetLightweight, ExecTargetRemoteSSH:
		return true
	default:
		return false
	}
}

// IsValidReviewGateMode reports whether mode is a supported WorkflowPolicy review gate mode.
func IsValidReviewGateMode(mode string) bool {
	switch mode {
	case ReviewGateOff, ReviewGateRecommend, ReviewGateStrict:
		return true
	default:
		return false
	}
}

// IsValidWorktreeReviewStatus reports whether status is a supported WorktreeRecord review status.
func IsValidWorktreeReviewStatus(status string) bool {
	switch status {
	case WorktreeReviewNone, WorktreeReviewRunning, WorktreeReviewPassed, WorktreeReviewIssues:
		return true
	default:
		return false
	}
}

// IsValidSidebarViewMode reports whether mode is a supported SidebarViewPrefs view mode.
func IsValidSidebarViewMode(mode string) bool {
	switch mode {
	case SidebarModeList, SidebarModeGrid, SidebarModeRail:
		return true
	default:
		return false
	}
}

// IsValidSidebarDensity reports whether density is a supported SidebarViewPrefs density.
func IsValidSidebarDensity(density string) bool {
	switch density {
	case SidebarDensityComfortable, SidebarDensityCompact:
		return true
	default:
		return false
	}
}

// IsValidCaptainSortBy reports whether sortBy is a supported SidebarViewPrefs sort key.
func IsValidCaptainSortBy(sortBy string) bool {
	switch sortBy {
	case CaptainSortManual, CaptainSortRecent, CaptainSortStatus, CaptainSortName:
		return true
	default:
		return false
	}
}

// IsValidCaptainGroupBy reports whether groupBy is a supported SidebarViewPrefs group key.
func IsValidCaptainGroupBy(groupBy string) bool {
	switch groupBy {
	case CaptainGroupNone, CaptainGroupWorkspace, CaptainGroupStatus:
		return true
	default:
		return false
	}
}

// ParseAvatarAssetFilename extracts the filename from an "asset:<filename>" avatar spec.
func ParseAvatarAssetFilename(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, AvatarAssetPrefix) {
		return "", false
	}
	name := strings.TrimSpace(strings.TrimPrefix(trimmed, AvatarAssetPrefix))
	if name == "" {
		return "", false
	}
	return name, true
}

// CustomModelConfig defines a user-configured OpenAI-compatible or Anthropic-compatible LLM endpoint.
type CustomModelConfig struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Protocol         string `json:"protocol"` // "openai" | "anthropic"
	BaseURL          string `json:"baseUrl"`
	APIKey           string `json:"apiKey"`
	HasAPIKey        bool   `json:"hasApiKey,omitempty"`
	APIKeyHint       string `json:"apiKeyHint,omitempty"`
	ModelID          string `json:"modelId"`
	ContextWindow    int    `json:"contextWindow,omitempty"`
	SupportsThinking bool   `json:"supportsThinking,omitempty"`
	Enabled          bool   `json:"enabled"`
}

// IsValidCustomProtocol reports whether p is a supported custom model wire protocol ("openai" or "anthropic").
func IsValidCustomProtocol(p string) bool {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case CustomProtocolOpenAI, CustomProtocolAnthropic:
		return true
	default:
		return false
	}
}

// FormatCustomModelID returns the canonical "custom:<id>" identifier for a CustomModelConfig ID.
func FormatCustomModelID(id string) string {
	trimmed := strings.TrimSpace(id)
	if trimmed == "" {
		return ""
	}
	if strings.HasPrefix(trimmed, CustomModelPrefix) {
		raw := strings.TrimSpace(strings.TrimPrefix(trimmed, CustomModelPrefix))
		if raw == "" {
			return ""
		}
		return CustomModelPrefix + raw
	}
	return CustomModelPrefix + trimmed
}

// ParseCustomModelID extracts the underlying custom model config ID from a "custom:<id>" string.
func ParseCustomModelID(model string) (string, bool) {
	trimmed := strings.TrimSpace(model)
	if !strings.HasPrefix(trimmed, CustomModelPrefix) {
		return "", false
	}
	id := strings.TrimSpace(strings.TrimPrefix(trimmed, CustomModelPrefix))
	if id == "" {
		return "", false
	}
	return id, true
}

// IsCustomModelID reports whether model is a valid "custom:<id>" custom model reference.
func IsCustomModelID(model string) bool {
	_, ok := ParseCustomModelID(model)
	return ok
}

// FindCustomModel looks up a CustomModelConfig in settings by its formatted "custom:<id>" reference
// or raw config ID.
func FindCustomModel(settings AppSettings, model string) (CustomModelConfig, bool) {
	trimmed := strings.TrimSpace(model)
	if trimmed == "" {
		return CustomModelConfig{}, false
	}
	target := trimmed
	if strings.HasPrefix(trimmed, CustomModelPrefix) {
		id, ok := ParseCustomModelID(trimmed)
		if !ok {
			return CustomModelConfig{}, false
		}
		target = id
	}
	for _, cm := range settings.CustomModels {
		if strings.TrimSpace(cm.ID) == target {
			return cm, true
		}
	}
	return CustomModelConfig{}, false
}

// RemoteSSHNodeConfig stores user configuration for an optional remote SSH ACP node.
type RemoteSSHNodeConfig struct {
	Enabled         bool   `json:"enabled"`
	Label           string `json:"label,omitempty"`
	Host            string `json:"host,omitempty"`
	Port            int    `json:"port,omitempty"`
	IdentityFile    string `json:"identityFile,omitempty"`
	RemoteBin       string `json:"remoteBin,omitempty"`
	RemoteWorkspace string `json:"remoteWorkspace,omitempty"`
}

// CrewModelProfile configures model, reasoning effort, permission mode, and execution target for a crew.
type CrewModelProfile struct {
	Model           string `json:"model,omitempty"`
	ThoughtLevel    string `json:"thoughtLevel,omitempty"`
	Mode            string `json:"mode,omitempty"`
	ExecutionTarget string `json:"executionTarget,omitempty"`
}

// CrewDifficultyRouting configures dynamic standard vs. complex tier model routing for crews.
type CrewDifficultyRouting struct {
	Enabled  bool             `json:"enabled"`
	Standard CrewModelProfile `json:"standard,omitempty"`
	Complex  CrewModelProfile `json:"complex,omitempty"`
}

// ResolvedDifficultyRouting holds effective tier profiles and role-pinned models for a Captain.
type ResolvedDifficultyRouting struct {
	Enabled     bool
	Standard    CrewModelProfile
	Complex     CrewModelProfile
	LockedRoles map[string]CrewModelProfile
}

// DefaultCrewDifficultyRouting returns the default difficulty routing settings (4H standard / 4N complex).
func DefaultCrewDifficultyRouting() CrewDifficultyRouting {
	return CrewDifficultyRouting{
		Enabled:  true,
		Standard: CrewModelProfile{},
		Complex: CrewModelProfile{
			Model:        DefaultComplexCrewModel,
			ThoughtLevel: DefaultThoughtLevel,
		},
	}
}

// CrewDefaultsConfig stores a default crew profile, optional per-role overrides, and difficulty routing.
type CrewDefaultsConfig struct {
	DefaultProfile    CrewModelProfile            `json:"defaultProfile,omitempty"`
	RoleProfiles      map[string]CrewModelProfile `json:"roleProfiles,omitempty"`
	DifficultyRouting *CrewDifficultyRouting      `json:"difficultyRouting,omitempty"`
}

// WorkflowPolicy controls Poteto-aligned engineering workflow orchestration and review gates.
type WorkflowPolicy struct {
	Enabled                       bool   `json:"enabled"`
	DesignBeforeComplexCode       bool   `json:"designBeforeComplexCode"`
	BlastRadiusBeforeCriticalEdit bool   `json:"blastRadiusBeforeCriticalEdit"`
	AutoDeslopBeforeReport        bool   `json:"autoDeslopBeforeReport"`
	ReviewGateMode                string `json:"reviewGateMode"` // "off" | "recommend" | "strict"
	EnableDecisionTrail           bool   `json:"enableDecisionTrail"`
}

// DefaultWorkflowPolicy returns the recommended default WorkflowPolicy based on whether
// the local pstack plugin is detected.
func DefaultWorkflowPolicy(pstackDetected bool) WorkflowPolicy {
	if pstackDetected {
		return WorkflowPolicy{
			Enabled:                       true,
			DesignBeforeComplexCode:       true,
			BlastRadiusBeforeCriticalEdit: true,
			AutoDeslopBeforeReport:        true,
			ReviewGateMode:                ReviewGateRecommend,
			EnableDecisionTrail:           false,
		}
	}
	return WorkflowPolicy{
		Enabled:                       false,
		DesignBeforeComplexCode:       false,
		BlastRadiusBeforeCriticalEdit: false,
		AutoDeslopBeforeReport:        false,
		ReviewGateMode:                ReviewGateOff,
		EnableDecisionTrail:           false,
	}
}

// PstackStatus reports detection metadata for the local pstack plugin.
type PstackStatus struct {
	Detected   bool   `json:"detected"`
	Version    string `json:"version,omitempty"`
	SkillsDir  string `json:"skillsDir,omitempty"`
	SkillCount int    `json:"skillCount"`
}

// AcpCommand represents a slash command advertised by the ACP runtime.
type AcpCommand struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ConfigOptionChoice represents one selectable choice inside an ACP config option.
type ConfigOptionChoice struct {
	Value       string `json:"value"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// ConfigOptionSnapshot stores a synchronized ACP session config option (model, thought_level, mode).
type ConfigOptionSnapshot struct {
	ID           string               `json:"id"`
	Name         string               `json:"name"`
	Category     string               `json:"category,omitempty"`
	Type         string               `json:"type,omitempty"`
	CurrentValue string               `json:"currentValue"`
	Options      []ConfigOptionChoice `json:"options"`
}

// AntigravityModelInfo describes an Antigravity model exposed to the UI.
type AntigravityModelInfo struct {
	ID          string `json:"id"`
	DisplayName string `json:"displayName"`
	Group       string `json:"group"`
	Reasoning   string `json:"reasoning,omitempty"`
	Description string `json:"description,omitempty"`
}

// RuntimeEnvironmentStatus reports local official ACP, pstack, remote SSH, and Pi runtime availability.
type RuntimeEnvironmentStatus struct {
	AcpReady           bool   `json:"acpReady"`
	AcpVersion         string `json:"acpVersion,omitempty"`
	AcpTier            string `json:"acpTier,omitempty"`
	Transport          string `json:"transport,omitempty"`
	AntigravityBinPath string `json:"antigravityBinPath,omitempty"`
	AuthRequired       bool   `json:"authRequired,omitempty"`
	Error              string `json:"error,omitempty"`
	PstackDetected     bool   `json:"pstackDetected"`
	PstackVersion      string `json:"pstackVersion,omitempty"`
	PstackSkillCount   int    `json:"pstackSkillCount,omitempty"`
	RemoteSshAvailable bool   `json:"remoteSshAvailable"`
	CloudAcpSupported  bool   `json:"cloudAcpSupported"`
	PiAvailable        bool   `json:"piAvailable"`
	PiVersion          string `json:"piVersion,omitempty"`
	PiSource           string `json:"piSource,omitempty"` // "global" | "bundled" | "none"
	PiPath             string `json:"piPath,omitempty"`
}

// ContextSegmentStats represents one segment of the context ledger.
type ContextSegmentStats struct {
	Key    string  `json:"key"`
	Bytes  int64   `json:"bytes"`
	Tokens int64   `json:"tokens"`
	Ratio  float64 `json:"ratio"`
}

// ContextLedger tracks context usage for a Jam thread.
type ContextLedger struct {
	JamID               string                         `json:"jamId"`
	TotalBytes          int64                          `json:"totalBytes"`
	TotalTokens         int64                          `json:"totalTokens"`
	CompactAtTokens     int64                          `json:"compactAtTokens"`
	ContextWindowTokens int64                          `json:"contextWindowTokens,omitempty"`
	Utilization         float64                        `json:"utilization"`
	Segments            map[string]ContextSegmentStats `json:"segments"`
	UpdatedAt           string                         `json:"updatedAt"`
}

// TokenUsage records cumulative token metrics for a Jam or turn.
type TokenUsage struct {
	InputTokens      int64 `json:"inputTokens"`
	OutputTokens     int64 `json:"outputTokens"`
	TotalTokens      int64 `json:"totalTokens,omitempty"`
	CacheReadTokens  int64 `json:"cacheReadTokens,omitempty"`
	CacheWriteTokens int64 `json:"cacheWriteTokens,omitempty"`
	ThoughtTokens    int64 `json:"thoughtTokens,omitempty"`
}

// CaptainMeta holds workspace-level metadata for a Captain.
type CaptainMeta struct {
	JamID                string              `json:"jamId"`
	Alias                string              `json:"alias"`
	Avatar               string              `json:"avatar"`
	AccentColor          string              `json:"accentColor,omitempty"`
	Pinned               bool                `json:"pinned,omitempty"`
	SortOrder            int                 `json:"sortOrder,omitempty"`
	GroupTag             string              `json:"groupTag,omitempty"`
	Archived             bool                `json:"archived,omitempty"`
	Description          string              `json:"description"`
	DefaultWorkspacePath string              `json:"defaultWorkspacePath"`
	AdditionalDirs       []string            `json:"additionalDirs"`
	DriveDir             string              `json:"driveDir"`
	Paused               bool                `json:"paused"`
	CrewIDs              []string            `json:"crewIds"`
	CrewOverrides        *CrewDefaultsConfig `json:"crewOverrides,omitempty"`
	WorkflowPolicy       *WorkflowPolicy     `json:"workflowPolicy,omitempty"`
	CreatedAt            string              `json:"createdAt"`
	UpdatedAt            string              `json:"updatedAt"`
}

// QueueAttachment stores attachment metadata carried inside PendingQueueItem so edited
// or promoted queued prompts preserve their file/image attachments intact.
type QueueAttachment struct {
	ID       string `json:"id,omitempty"`
	Kind     string `json:"kind,omitempty"`
	Type     string `json:"type,omitempty"`
	Name     string `json:"name,omitempty"`
	Path     string `json:"path,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"`
	Size     int64  `json:"size,omitempty"`
}

// PendingQueueItem represents a queued or steered prompt awaiting delivery on a Jam.
type PendingQueueItem struct {
	ID                  string            `json:"id"`
	Text                string            `json:"text"`
	Delivery            string            `json:"delivery"`
	SkipEmitUserMessage bool              `json:"skipEmitUserMessage,omitempty"`
	Attachments         []QueueAttachment `json:"attachments,omitempty"`
	Model               string            `json:"model,omitempty"`
	AcpThoughtLevel     string            `json:"acpThoughtLevel,omitempty"`
	AcpMode             string            `json:"acpMode,omitempty"`
	DispatchState       string            `json:"dispatchState,omitempty"`
	CreatedAt           string            `json:"createdAt"`
}

// Jam represents either a persistent Captain conversation or an asynchronously dispatched Crew thread.
type Jam struct {
	ID                     string                 `json:"id"`
	Code                   string                 `json:"code"`
	Role                   string                 `json:"role"`
	CaptainID              string                 `json:"captainId,omitempty"`
	Title                  string                 `json:"title"`
	TitleSource            string                 `json:"titleSource"`
	AcpSessionID           string                 `json:"acpSessionId,omitempty"`
	WorkspacePath          string                 `json:"workspacePath"`
	AdditionalDirs         []string               `json:"additionalDirs"`
	ExplicitAdditionalDirs bool                   `json:"explicitAdditionalDirs,omitempty"`
	WorktreeID             string                 `json:"worktreeId,omitempty"`
	Model                  string                 `json:"model"`
	AcpThoughtLevel        string                 `json:"acpThoughtLevel,omitempty"`
	AcpMode                string                 `json:"acpMode,omitempty"`
	CrewRole               string                 `json:"crewRole,omitempty"`
	CrewTier               string                 `json:"crewTier,omitempty"`
	CrewTierReason         string                 `json:"crewTierReason,omitempty"`
	ExecutionTarget        string                 `json:"executionTarget,omitempty"`
	AssignedSkills         []string               `json:"assignedSkills,omitempty"`
	ReviewTargetWorktreeID string                 `json:"reviewTargetWorktreeId,omitempty"`
	AvailableCommands      []AcpCommand           `json:"availableCommands"`
	ConfigOptions          []ConfigOptionSnapshot `json:"configOptions"`
	Status                 string                 `json:"status"`
	FinalState             string                 `json:"finalState,omitempty"`
	SettledAt              string                 `json:"settledAt,omitempty"`
	ActiveRunStartedAt     string                 `json:"activeRunStartedAt,omitempty"`
	LastSummary            string                 `json:"lastSummary,omitempty"`
	Unread                 bool                   `json:"unread"`
	PersonActive           bool                   `json:"personActive,omitempty"`
	PendingQueue           []PendingQueueItem     `json:"pendingQueue,omitempty"`
	InFlightQueueItem      *PendingQueueItem      `json:"inFlightQueueItem,omitempty"`
	ConfigVersion          uint64                 `json:"configVersion,omitempty"`
	WorkspaceVersion       uint64                 `json:"workspaceVersion,omitempty"`
	TaskID                 string                 `json:"taskId,omitempty"`
	Usage                  *TokenUsage            `json:"usage,omitempty"`
	ContextLedger          *ContextLedger         `json:"contextLedger,omitempty"`
	CreatedAt              string                 `json:"createdAt"`
	UpdatedAt              string                 `json:"updatedAt"`
}

// TaskComment represents a discussion/status entry on a CaptainTask.
type TaskComment struct {
	ID         string `json:"id"`
	AuthorType string `json:"authorType"`
	AuthorID   string `json:"authorId,omitempty"`
	AuthorName string `json:"authorName,omitempty"`
	Body       string `json:"body"`
	CreatedAt  string `json:"createdAt"`
}

// CaptainTask is a Capy-style built-in issue with dependency tracking and crew assignment.
type CaptainTask struct {
	ID             string        `json:"id"`
	Code           string        `json:"code"`
	CaptainID      string        `json:"captainId"`
	ParentID       string        `json:"parentId,omitempty"`
	OwnerJamID     string        `json:"ownerJamId,omitempty"`
	Title          string        `json:"title"`
	Description    string        `json:"description"`
	Status         string        `json:"status"`
	Priority       string        `json:"priority"`
	AssigneeCrewID string        `json:"assigneeCrewId,omitempty"`
	AssigneeHuman  bool          `json:"assigneeHuman"`
	BlockedBy      []string      `json:"blockedBy"`
	Comments       []TaskComment `json:"comments"`
	CreatedAt      string        `json:"createdAt"`
	UpdatedAt      string        `json:"updatedAt"`
}

// TaskItem is an alias of CaptainTask for callers referencing the task model by TaskItem.
type TaskItem = CaptainTask

// AskLocation points to a source file/line affected by a tool call awaiting approval.
type AskLocation struct {
	Path string `json:"path"`
	Line int    `json:"line,omitempty"`
}

// AskDiffPreview carries inline file diff preview data for permission approval cards.
type AskDiffPreview struct {
	Path    string `json:"path"`
	OldText string `json:"oldText,omitempty"`
	NewText string `json:"newText,omitempty"`
	Diff    string `json:"diff,omitempty"`
}

// AskOption represents one actionable choice on a PendingAsk card.
type AskOption struct {
	OptionID    string `json:"optionId"`
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	Description string `json:"description,omitempty"`
}

// DispatchConfirmTask describes one crew task inside a dispatch_confirm approval payload.
type DispatchConfirmTask struct {
	Title           string   `json:"title"`
	Brief           string   `json:"brief"`
	Model           string   `json:"model,omitempty"`
	Role            string   `json:"role,omitempty"`
	Tier            string   `json:"tier,omitempty"`
	TierReason      string   `json:"tierReason,omitempty"`
	ThoughtLevel    string   `json:"thoughtLevel,omitempty"`
	Mode            string   `json:"mode,omitempty"`
	ExecutionTarget string   `json:"executionTarget,omitempty"`
	Skills          []string `json:"skills,omitempty"`
	WorkspacePath   string   `json:"workspacePath,omitempty"`
	AdditionalDirs  []string `json:"additionalDirs,omitempty"`
	UseWorktree     bool     `json:"useWorktree,omitempty"`
	TaskID          string   `json:"taskId,omitempty"`
}

// DispatchConfirmPayload describes a batch of crew dispatches awaiting user confirmation.
type DispatchConfirmPayload struct {
	Tasks  []DispatchConfirmTask `json:"tasks"`
	Reason string                `json:"reason,omitempty"`
}

// AskAnswer stores the user's decision on a PendingAsk.
type AskAnswer struct {
	OptionID      string `json:"optionId,omitempty"`
	Decision      string `json:"decision,omitempty"`
	Text          string `json:"text,omitempty"`
	Note          string `json:"note,omitempty"`
	RememberScope string `json:"rememberScope,omitempty"`
}

// PendingAsk represents an interactive permission, dispatch confirmation, or clarification request.
type PendingAsk struct {
	ID              string                  `json:"id"`
	JamID           string                  `json:"jamId"`
	CaptainID       string                  `json:"captainId"`
	Kind            string                  `json:"kind"`
	Status          string                  `json:"status"`
	Title           string                  `json:"title"`
	Description     string                  `json:"description,omitempty"`
	ToolCallID        string                  `json:"toolCallId,omitempty"`
	ToolName          string                  `json:"toolName,omitempty"`
	Command           string                  `json:"command,omitempty"`
	AllowSessionGrant *bool                   `json:"allowSessionGrant,omitempty"`
	Locations         []AskLocation           `json:"locations"`
	DiffPreview     *AskDiffPreview         `json:"diffPreview,omitempty"`
	Options         []AskOption             `json:"options"`
	DispatchPayload *DispatchConfirmPayload `json:"dispatchPayload,omitempty"`
	Answer          *AskAnswer              `json:"answer,omitempty"`
	CreatedAt       string                  `json:"createdAt"`
	ResolvedAt      string                  `json:"resolvedAt,omitempty"`
}

// PullSummary summarizes an active worktree diff attached to a ThreadCard.
type PullSummary struct {
	ID           string `json:"id"`
	WorktreeID   string `json:"worktreeId"`
	Branch       string `json:"branch"`
	Status       string `json:"status"`
	Title        string `json:"title,omitempty"`
	FilesChanged int    `json:"filesChanged"`
	Additions    int    `json:"additions"`
	Deletions    int    `json:"deletions"`
}

// ThreadCard is the sidebar summary projection for a Captain or Crew Jam.
type ThreadCard struct {
	JamID              string        `json:"jamId"`
	Code               string        `json:"code"`
	Role               string        `json:"role"`
	CaptainID          string        `json:"captainId,omitempty"`
	Title              string        `json:"title"`
	Status             string        `json:"status"`
	FinalState         string        `json:"finalState,omitempty"`
	Model              string        `json:"model"`
	TaskID             string        `json:"taskId,omitempty"`
	NeedsYou           bool          `json:"needsYou"`
	Ask                bool          `json:"ask"`
	CrewNeedsYou       bool          `json:"crewNeedsYou"`
	CrewCount          int           `json:"crewCount"`
	ActiveCrewCount    int           `json:"activeCrewCount"`
	CrewMentionCount   int           `json:"crewMentionCount"`
	Captain            *CaptainMeta  `json:"captain,omitempty"`
	Pulls              []PullSummary `json:"pulls"`
	SettledAt          string        `json:"settledAt,omitempty"`
	UpdatedAt          string        `json:"updatedAt"`
	ActiveRunStartedAt string        `json:"activeRunStartedAt,omitempty"`
	Unread             bool          `json:"unread"`
	WorktreeID         string        `json:"worktreeId,omitempty"`
	LastSummary        string        `json:"lastSummary,omitempty"`
}

// Actor identifies who generated a timeline event.
type Actor struct {
	Type    string `json:"type"`
	JamID   string `json:"jamId,omitempty"`
	Code    string `json:"code,omitempty"`
	Service string `json:"service,omitempty"`
}

// AssistantBlock represents a structured content block within an assistant event payload.
type AssistantBlock struct {
	Type         string `json:"type"`
	Text         string `json:"text,omitempty"`
	Presentation string `json:"presentation,omitempty"`
	ToolCallID   string `json:"toolCallId,omitempty"`
	ToolName     string `json:"toolName,omitempty"`
	Args         any    `json:"args,omitempty"`
}

// ToolResultBlock represents a block within a tool_result event payload.
type ToolResultBlock struct {
	Type string `json:"type"`
	Text string `json:"text,omitempty"`
	Data any    `json:"data,omitempty"`
}

// EventRecord is an append-only timeline record persisted to sessions/<jamId>.jsonl.
type EventRecord struct {
	Seq     int64  `json:"seq"`
	ID      string `json:"id,omitempty"`
	JamID   string `json:"jamId"`
	Ts      string `json:"ts"`
	Type    string `json:"type"`
	Payload any    `json:"payload"`
}

// WorktreeRecord tracks an isolated Git worktree attached to a Jam.
type WorktreeRecord struct {
	ID                string `json:"id"`
	JamID             string `json:"jamId"`
	CaptainID         string `json:"captainId,omitempty"`
	RepoRoot          string `json:"repoRoot"`
	WtPath            string `json:"wtPath"`
	Branch            string `json:"branch"`
	BaseBranch        string `json:"baseBranch,omitempty"`
	BaseCommit        string `json:"baseCommit,omitempty"`
	PID               int    `json:"pid,omitempty"`
	Status            string `json:"status"`
	PendingOp         string `json:"pendingOp,omitempty"`
	PendingStrategy   string `json:"pendingStrategy,omitempty"`
	PendingBaseHead   string `json:"pendingBaseHead,omitempty"`
	PendingBranchHead string `json:"pendingBranchHead,omitempty"`
	PendingCommitSHA  string `json:"pendingCommitSha,omitempty"`
	ReviewStatus      string `json:"reviewStatus,omitempty"`
	ReviewCrewID      string `json:"reviewCrewId,omitempty"`
	ReviewSummary     string `json:"reviewSummary,omitempty"`
	ReviewUpdatedAt   string `json:"reviewUpdatedAt,omitempty"`
	CreatedAt         string `json:"createdAt"`
	CleanedAt         string `json:"cleanedAt,omitempty"`
}

// WorktreeDiffFile describes per-file changes within a WorktreeDiff.
type WorktreeDiffFile struct {
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Status    string `json:"status"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary,omitempty"`
	Patch     string `json:"patch"`
}

// WorktreeDiff represents the diff of a worktree or repository against its base.
type WorktreeDiff struct {
	WorktreeID       string             `json:"worktreeId,omitempty"`
	JamID            string             `json:"jamId,omitempty"`
	Branch           string             `json:"branch"`
	BaseRef          string             `json:"baseRef"`
	IgnoreWhitespace bool               `json:"ignoreWhitespace"`
	Files            []WorktreeDiffFile `json:"files"`
	TotalAdditions   int                `json:"totalAdditions"`
	TotalDeletions   int                `json:"totalDeletions"`
	UnifiedDiff      string             `json:"unifiedDiff"`
	HasConflicts     bool               `json:"hasConflicts,omitempty"`
	ConflictFiles    []string           `json:"conflictFiles,omitempty"`
	GeneratedAt      string             `json:"generatedAt"`
}

// WorkspaceOption describes a candidate workspace folder and its Git metadata.
type WorkspaceOption struct {
	Path   string `json:"path"`
	Name   string `json:"name"`
	IsGit  bool   `json:"isGit"`
	Branch string `json:"branch,omitempty"`
}

// SidebarViewPrefs stores persistent sidebar layout, density, sorting, grouping, and collapse preferences.
type SidebarViewPrefs struct {
	Mode                string   `json:"mode"`
	Density             string   `json:"density"`
	SortBy              string   `json:"sortBy"`
	GroupBy             string   `json:"groupBy"`
	WidthPx             int      `json:"widthPx,omitempty"`
	CollapsedCaptainIds []string `json:"collapsedCaptainIds"`
	ArchivedOpen        bool     `json:"archivedOpen"`
}

// OrchestratorConfig stores planner and executor model choices synced with
// Antigravity CLI settings.json ("orchestrator").
type OrchestratorConfig struct {
	Planner  string `json:"planner"`
	Executor string `json:"executor"`
}

// AppSettings stores streamlined v3 desktop preferences.
type AppSettings struct {
	ThemePreference     string               `json:"themePreference"`
	DefaultModel        string               `json:"defaultModel"`
	DefaultThoughtLevel string               `json:"defaultThoughtLevel"`
	DefaultMode         string               `json:"defaultMode"`
	DispatchMode        string               `json:"dispatchMode"`
	AutoWakeCaptain     bool                 `json:"autoWakeCaptain"`
	MaxConcurrentCrew   int                  `json:"maxConcurrentCrew"`
	AutoCompactAt       int                  `json:"autoCompactAt"`
	KnownProjects       []WorkspaceOption    `json:"knownProjects"`
	WorktreeBaseDir     string               `json:"worktreeBaseDir,omitempty"`
	AntigravityBinPath  string               `json:"antigravityBinPath,omitempty"`
	AcpSandbox          bool                 `json:"acpSandbox,omitempty"`
	AcpDisableTelemetry bool                 `json:"acpDisableTelemetry,omitempty"`
	OrchestratorConfig  *OrchestratorConfig  `json:"orchestratorConfig,omitempty"`
	CrewDefaults        *CrewDefaultsConfig  `json:"crewDefaults,omitempty"`
	RemoteSSH           *RemoteSSHNodeConfig `json:"remoteSsh,omitempty"`
	WorkflowPolicy      *WorkflowPolicy      `json:"workflowPolicy,omitempty"`
	CustomModels        []CustomModelConfig  `json:"customModels,omitempty"`
	SidebarPrefs        *SidebarViewPrefs    `json:"sidebarPrefs,omitempty"`
}

// DeltaStepPayload represents a live streaming step update for a Jam.
type DeltaStepPayload struct {
	StepIndex  int           `json:"stepIndex"`
	State      string        `json:"state"`
	StepType   string        `json:"stepType"`
	ToolCallID string        `json:"toolCallId,omitempty"`
	ToolName   string        `json:"toolName,omitempty"`
	Summary    string        `json:"summary,omitempty"`
	Parameters any           `json:"parameters,omitempty"`
	Output     string        `json:"output,omitempty"`
	Locations  []AskLocation `json:"locations,omitempty"`
	DurationMs int64         `json:"durationMs,omitempty"`
}

// DriveFileInfo describes one file or directory entry inside a Captain Drive.
type DriveFileInfo struct {
	Path      string `json:"path"`
	Category  string `json:"category"`
	Size      int64  `json:"size"`
	IsDir     bool   `json:"isDir"`
	UpdatedAt string `json:"updatedAt"`
}

// DriveChangedInfo describes a file modification event inside a Captain Drive.
type DriveChangedInfo struct {
	CaptainID string `json:"captainId"`
	Path      string `json:"path"`
	UpdatedAt string `json:"updatedAt"`
}

// SkillCatalogItem describes a discovered skill from Captain Drive, pstack, or global skills.
type SkillCatalogItem struct {
	Name         string `json:"name"`
	Description  string `json:"description,omitempty"`
	Path         string `json:"path"`
	DirName      string `json:"dirName,omitempty"`
	Source       string `json:"source,omitempty"`       // "drive" | "pstack" | "global"
	Category     string `json:"category,omitempty"`     // "workflow" | "review" | "research" | "principle" | "custom"
	ReadOnly     bool   `json:"readOnly,omitempty"`
	SlashCommand string `json:"slashCommand,omitempty"`
}

// InterruptedNotice records a Captain or Crew Jam healed on startup from an interrupted run.
type InterruptedNotice struct {
	JamID          string `json:"jamId"`
	CaptainID      string `json:"captainId,omitempty"`
	Code           string `json:"code"`
	Title          string `json:"title"`
	PreviousStatus string `json:"previousStatus"`
}

// SnapshotOptions controls snapshot scoping and event history hydration.
type SnapshotOptions struct {
	CaptainID  string
	EventLimit int
	OmitEvents bool
}

// StateSnapshot is the complete state payload sent to the frontend over WS/RPC.
type StateSnapshot struct {
	SchemaVersion      int                      `json:"schemaVersion"`
	LatestSeq          int64                    `json:"latestSeq"`
	Captains           []CaptainMeta            `json:"captains"`
	Jams               []Jam                    `json:"jams"`
	Cards              []ThreadCard             `json:"cards"`
	Tasks              []CaptainTask            `json:"tasks"`
	Asks               []PendingAsk             `json:"asks"`
	Worktrees          []WorktreeRecord         `json:"worktrees"`
	EventsByJam        map[string][]EventRecord `json:"eventsByJam"`
	EventsOmitted      bool                     `json:"eventsOmitted,omitempty"`
	EventsLimit        int                      `json:"eventsLimit,omitempty"`
	Settings           AppSettings              `json:"settings"`
	RuntimeStatus      RuntimeEnvironmentStatus `json:"runtimeStatus"`
	Models             []AntigravityModelInfo   `json:"models"`
	RecentWorkspaces   []WorkspaceOption        `json:"recentWorkspaces"`
	InterruptedNotices []InterruptedNotice      `json:"interruptedNotices"`
}

// StatePatch carries incremental updates pushed over WebSocket.
type StatePatch struct {
	Captains           []CaptainMeta             `json:"captains,omitempty"`
	RemovedCaptainIDs  []string                  `json:"removedCaptainIds,omitempty"`
	Jams               []Jam                     `json:"jams,omitempty"`
	RemovedJamIDs      []string                  `json:"removedJamIds,omitempty"`
	Cards              []ThreadCard              `json:"cards,omitempty"`
	Tasks              []CaptainTask             `json:"tasks,omitempty"`
	RemovedTaskIDs     []string                  `json:"removedTaskIds,omitempty"`
	Asks               []PendingAsk              `json:"asks,omitempty"`
	Worktrees          []WorktreeRecord          `json:"worktrees,omitempty"`
	RemovedWorktreeIDs []string                  `json:"removedWorktreeIds,omitempty"`
	DriveChanged       *DriveChangedInfo         `json:"driveChanged,omitempty"`
	Ledgers            []ContextLedger           `json:"ledgers,omitempty"`
	Settings           *AppSettings              `json:"settings,omitempty"`
	RuntimeStatus      *RuntimeEnvironmentStatus `json:"runtimeStatus,omitempty"`
	Models             []AntigravityModelInfo    `json:"models,omitempty"`
	RecentWorkspaces   []WorkspaceOption         `json:"recentWorkspaces,omitempty"`
}
