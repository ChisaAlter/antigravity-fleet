package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/piagent"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

// OptionalString represents a JSON string field that distinguishes omitted vs explicit null vs string value.
type OptionalString struct {
	Set   bool
	Null  bool
	Value string
}

func (o *OptionalString) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		o.Value = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err != nil {
		return err
	}
	o.Value = s
	return nil
}

// OptionalBool represents a JSON boolean field that distinguishes omitted vs explicit null vs bool value.
type OptionalBool struct {
	Set   bool
	Null  bool
	Value bool
}

func (o *OptionalBool) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		o.Value = false
		return nil
	}
	var b bool
	if err := json.Unmarshal(trimmed, &b); err != nil {
		return err
	}
	o.Value = b
	return nil
}

// OptionalInt represents a JSON integer field that distinguishes omitted vs explicit null vs int value.
type OptionalInt struct {
	Set   bool
	Null  bool
	Value int
}

func (o *OptionalInt) UnmarshalJSON(data []byte) error {
	o.Set = true
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		o.Null = true
		o.Value = 0
		return nil
	}
	var n int
	if err := json.Unmarshal(trimmed, &n); err != nil {
		return err
	}
	o.Value = n
	return nil
}

func validateAvatarSpec(raw string) *RPCError {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, store.AvatarAssetPrefix) {
		name, ok := store.ParseAvatarAssetFilename(trimmed)
		if !ok || !isValidAvatarFilename(name) {
			return &RPCError{Code: "INVALID_PARAMS", Message: "非法的本地头像资产标识"}
		}
	}
	return nil
}

func normalizeCrewDefaultsThoughtLevels(cfg *store.CrewDefaultsConfig) {
	if cfg == nil {
		return
	}
	cfg.DefaultProfile.ThoughtLevel = normalizeThoughtLevel(cfg.DefaultProfile.ThoughtLevel)
	for role, prof := range cfg.RoleProfiles {
		prof.ThoughtLevel = normalizeThoughtLevel(prof.ThoughtLevel)
		cfg.RoleProfiles[role] = prof
	}
	if cfg.DifficultyRouting != nil {
		cfg.DifficultyRouting.Standard.ThoughtLevel = normalizeThoughtLevel(cfg.DifficultyRouting.Standard.ThoughtLevel)
		cfg.DifficultyRouting.Complex.ThoughtLevel = normalizeThoughtLevel(cfg.DifficultyRouting.Complex.ThoughtLevel)
	}
}

func (s *Server) handleRPC(ctx context.Context, method string, rawParams json.RawMessage) (any, *RPCError) {
	switch method {
	// System & Runtime
	case "state.snapshot":
		return s.rpcStateSnapshot(ctx, rawParams)
	case "runtime.status":
		return s.rpcRuntimeStatus()
	case "runtime.probe":
		return s.rpcRuntimeProbe(ctx, rawParams)
	case "runtime.testRemoteSSH":
		return s.rpcRuntimeTestRemoteSSH(ctx, rawParams)
	case "runtime.clearInterruptedNotices":
		return s.rpcRuntimeClearInterruptedNotices()
	case "acp.logout":
		return s.rpcACPLogout(ctx)

	// Captain Lifecycle
	case "captain.create":
		return s.rpcCaptainCreate(rawParams)
	case "captain.update":
		return s.rpcCaptainUpdate(rawParams)
	case "captain.updateConfig":
		return s.rpcCaptainUpdateConfig(rawParams)
	case "captain.reorder":
		return s.rpcCaptainReorder(rawParams)
	case "captain.resetContext":
		return s.rpcCaptainResetContext(rawParams)
	case "captain.delete":
		return s.rpcCaptainDelete(rawParams)

	// Crew Lifecycle
	case "crew.dispatch":
		return s.rpcCrewDispatch(rawParams)
	case "crew.archive":
		return s.rpcCrewArchive(rawParams)
	case "crew.unarchive":
		return s.rpcCrewUnarchive(rawParams)
	case "crew.releasePerson":
		return s.rpcCrewReleasePerson(rawParams)
	case "crew.delete":
		return s.rpcCrewDelete(rawParams)

	// Standalone Session Lifecycle
	case "session.create":
		return s.rpcSessionCreate(rawParams)
	case "session.update":
		return s.rpcSessionUpdate(rawParams)
	case "session.promoteToCaptain":
		return s.rpcSessionPromoteToCaptain(rawParams)
	case "session.archive":
		return s.rpcSessionArchive(rawParams)
	case "session.unarchive":
		return s.rpcSessionUnarchive(rawParams)
	case "session.delete":
		return s.rpcSessionDelete(rawParams)

	// Custom Models
	case "models.testCustom":
		return s.rpcModelsTestCustom(ctx, rawParams)

	// Chat & Session Controls
	case "chat.send":
		return s.rpcChatSend(ctx, rawParams)
	case "chat.stop":
		return s.rpcChatStop(rawParams)
	case "chat.compact":
		return s.rpcChatCompact(rawParams)
	case "chat.queue.list":
		return s.rpcChatQueueList(rawParams)
	case "chat.queue.cancel":
		return s.rpcChatQueueCancel(rawParams)
	case "chat.queue.promoteInterrupt":
		return s.rpcChatQueuePromoteInterrupt(rawParams)
	case "chat.setConfig":
		return s.rpcChatSetConfig(ctx, rawParams)
	case "chat.setWorkspace":
		return s.rpcChatSetWorkspace(rawParams)
	case "chat.markRead":
		return s.rpcChatMarkRead(rawParams)
	case "chat.events":
		return s.rpcChatEvents(rawParams)
	case "chat.eventsSince":
		return s.rpcChatEventsSince(rawParams)

	// Task Board
	case "task.list":
		return s.rpcTaskList(rawParams)
	case "task.create":
		return s.rpcTaskCreate(rawParams)
	case "task.update":
		return s.rpcTaskUpdate(rawParams)
	case "task.comment":
		return s.rpcTaskComment(rawParams)
	case "task.delete":
		return s.rpcTaskDelete(rawParams)

	// Captain Drive & Skills Catalog
	case "drive.list":
		return s.rpcDriveList(rawParams)
	case "drive.read":
		return s.rpcDriveRead(rawParams)
	case "drive.write":
		return s.rpcDriveWrite(rawParams)
	case "skills.list":
		return s.rpcSkillsList(rawParams)
	case "skills.read":
		return s.rpcSkillsRead(rawParams)

	// Pending Asks & Approvals
	case "ask.respond":
		return s.rpcAskRespond(rawParams)
	case "ask.dismiss":
		return s.rpcAskDismiss(rawParams)

	// Git, Worktree & Workspace Files
	case "git.info":
		return s.rpcGitInfo(ctx, rawParams)
	case "git.diff":
		return s.rpcGitDiff(ctx, rawParams)
	case "worktree.checkDirty":
		return s.rpcWorktreeCheckDirty(ctx, rawParams)
	case "worktree.review":
		return s.rpcWorktreeReview(ctx, rawParams)
	case "worktree.merge":
		return s.rpcWorktreeMerge(ctx, rawParams)
	case "worktree.rebase":
		return s.rpcWorktreeRebase(ctx, rawParams)
	case "worktree.discard":
		return s.rpcWorktreeDiscard(rawParams)
	case "workspace.listFiles":
		return s.rpcWorkspaceListFiles(ctx, rawParams)

	// Settings & Desktop Native Shell
	case "settings.update":
		return s.rpcSettingsUpdate(ctx, rawParams)
	case "desktop.setTheme":
		return s.rpcDesktopSetTheme(rawParams)
	case "desktop.pickFolder":
		return s.rpcDesktopPickFolder(ctx, rawParams)
	case "desktop.pickFile":
		return s.rpcDesktopPickFile(ctx, rawParams)
	case "desktop.saveAvatar":
		return s.rpcDesktopSaveAvatar(rawParams)
	case "desktop.openExternal":
		return s.rpcDesktopOpenExternal(ctx, rawParams)
	case "desktop.openPath":
		return s.rpcDesktopOpenPath(ctx, rawParams)
	case "desktop.showInFolder":
		return s.rpcDesktopShowInFolder(ctx, rawParams)
	case "desktop.readFilePreview":
		return s.rpcDesktopReadFilePreview(ctx, rawParams)
	case "desktop.inspectPaths":
		return s.rpcDesktopInspectPaths(ctx, rawParams)

	// Remote Relay, Pairing, Assets & Directory Browsing
	case "remote.status":
		return s.rpcRemoteStatus(ctx)
	case "remote.updateConfig":
		return s.rpcRemoteUpdateConfig(ctx, rawParams)
	case "remote.startPairing":
		return s.rpcRemoteStartPairing(ctx, rawParams)
	case "remote.cancelPairing":
		return s.rpcRemoteCancelPairing(ctx)
	case "remote.approvePairing":
		return s.rpcRemoteApprovePairing(ctx, rawParams)
	case "remote.rejectPairing":
		return s.rpcRemoteRejectPairing(ctx, rawParams)
	case "remote.listDevices":
		return s.rpcRemoteListDevices()
	case "remote.revokeDevice":
		return s.rpcRemoteRevokeDevice(rawParams)
	case "asset.getAvatar":
		return s.rpcAssetGetAvatar(rawParams)
	case "host.browseDir":
		return s.rpcHostBrowseDir(rawParams)

	default:
		return nil, &RPCError{
			Code:    "METHOD_NOT_FOUND",
			Message: fmt.Sprintf("未知的 RPC 方法: %s", method),
		}
	}
}

func decodeParams(raw json.RawMessage, dst any) *RPCError {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return &RPCError{
			Code:    "INVALID_PARAMS",
			Message: fmt.Sprintf("参数解析失败: %v", err),
		}
	}
	return nil
}

func validateWorkspacePathInput(rawPath string) (string, *RPCError) {
	ws := strings.TrimSpace(rawPath)
	if ws == "" {
		return "", nil
	}
	abs, err := filepath.Abs(ws)
	if err != nil {
		return "", &RPCError{Code: "INVALID_WORKSPACE", Message: "无效的工作区目录路径"}
	}
	abs = filepath.Clean(abs)
	if err := store.ValidateWorkspaceDir(abs); err != nil {
		return "", &RPCError{Code: "FORBIDDEN", Message: err.Error()}
	}
	if info, err := os.Stat(abs); err != nil || !info.IsDir() {
		return "", &RPCError{Code: "INVALID_WORKSPACE", Message: fmt.Sprintf("工作区目录不存在: %s", abs)}
	}
	return abs, nil
}

func validateAdditionalDirsInput(dirs []string) *RPCError {
	for _, d := range dirs {
		if strings.TrimSpace(d) != "" {
			if err := store.ValidateWorkspaceDir(d); err != nil {
				return &RPCError{Code: "FORBIDDEN", Message: fmt.Sprintf("附加目录无效: %s", err.Error())}
			}
		}
	}
	return nil
}

func normalizeModelIDInput(raw string) string {
	model := strings.TrimSpace(raw)
	if store.IsCustomModelID(model) {
		return store.FormatCustomModelID(model)
	}
	return model
}

// ---------------------------------------------------------------------------
// System & Runtime
// ---------------------------------------------------------------------------

func (s *Server) rpcStateSnapshot(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID  string `json:"captainId"`
		RootJamID  string `json:"rootJamId"`
		EventLimit int    `json:"eventLimit"`
		OmitEvents bool   `json:"omitEvents"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	limit := p.EventLimit
	if !p.OmitEvents && limit <= 0 {
		limit = 300
	}
	scope := firstNonEmptyString(p.CaptainID, p.RootJamID)
	snap := s.store.SnapshotWithOptions(store.SnapshotOptions{
		CaptainID:  scope,
		EventLimit: limit,
		OmitEvents: p.OmitEvents,
	})
	if isRemoteSession(ctx) {
		snap = store.SanitizeSnapshotForRemote(snap)
	}
	return snap, nil
}

func (s *Server) rpcRuntimeStatus() (any, *RPCError) {
	return map[string]any{
		"runtimeStatus": s.acpMgr.CurrentRuntimeStatus(),
		"models":        s.store.Models(),
	}, nil
}

func (s *Server) rpcRuntimeProbe(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Refresh *bool `json:"refresh"`
		FullACP *bool `json:"fullAcp"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	fullACP := true
	if p.FullACP != nil {
		fullACP = *p.FullACP
	} else if p.Refresh != nil {
		fullACP = *p.Refresh
	}

	rtStatus, _ := s.acpMgr.ProbeRuntime(ctx, fullACP)
	s.skillsCache.invalidateAll()
	models := s.store.Models()
	s.BroadcastStatePatch(store.StatePatch{
		RuntimeStatus: &rtStatus,
		Models:        models,
	})
	return map[string]any{
		"runtimeStatus": rtStatus,
		"models":        models,
	}, nil
}

func (s *Server) rpcRuntimeTestRemoteSSH(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Host         string `json:"host"`
		Port         int    `json:"port"`
		IdentityFile string `json:"identityFile"`
		RemoteBin    string `json:"remoteBin"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	version, err := acp.ProbeRemoteSSH(probeCtx, acp.RemoteSSHConfig{
		Host:         p.Host,
		Port:         p.Port,
		IdentityFile: p.IdentityFile,
		RemoteBin:    p.RemoteBin,
	})
	if err != nil {
		return map[string]any{
			"ok":    false,
			"error": err.Error(),
		}, nil
	}
	return map[string]any{
		"ok":      true,
		"version": version,
	}, nil
}

func (s *Server) rpcRuntimeClearInterruptedNotices() (any, *RPCError) {
	s.store.ClearInterruptedNotices()
	return map[string]any{
		"cleared": true,
	}, nil
}

func (s *Server) rpcACPLogout(ctx context.Context) (any, *RPCError) {
	rtStatus, err := s.acpMgr.Logout(ctx)
	if err != nil {
		return nil, &RPCError{
			Code:    "ACP_LOGOUT_ERROR",
			Message: fmt.Sprintf("退出登录失败: %v", err),
			Data:    map[string]any{"runtimeStatus": rtStatus},
		}
	}
	return map[string]any{
		"ok":            true,
		"runtimeStatus": rtStatus,
	}, nil
}

// ---------------------------------------------------------------------------
// Captain Lifecycle
// ---------------------------------------------------------------------------

func (s *Server) rpcCaptainCreate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Alias                string                    `json:"alias"`
		Avatar               string                    `json:"avatar"`
		AccentColor          string                    `json:"accentColor"`
		Pinned               bool                      `json:"pinned"`
		SortOrder            int                       `json:"sortOrder"`
		GroupTag             string                    `json:"groupTag"`
		Archived             bool                      `json:"archived"`
		Description          string                    `json:"description"`
		DefaultWorkspacePath string                    `json:"defaultWorkspacePath"`
		WorkspacePath        string                    `json:"workspacePath"`
		AdditionalDirs       []string                  `json:"additionalDirs"`
		Model                string                    `json:"model"`
		AcpThoughtLevel      string                    `json:"acpThoughtLevel"`
		AcpMode              string                    `json:"acpMode"`
		CrewOverrides        *store.CrewDefaultsConfig `json:"crewOverrides"`
		WorkflowPolicy       *store.WorkflowPolicy     `json:"workflowPolicy"`
		InitialPrompt        string                    `json:"initialPrompt"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	if rpcErr := validateAvatarSpec(p.Avatar); rpcErr != nil {
		return nil, rpcErr
	}
	normalizeCrewDefaultsThoughtLevels(p.CrewOverrides)
	if p.WorkflowPolicy != nil && strings.TrimSpace(p.WorkflowPolicy.ReviewGateMode) != "" {
		mode := strings.ToLower(strings.TrimSpace(p.WorkflowPolicy.ReviewGateMode))
		if !store.IsValidReviewGateMode(mode) {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的审查门禁模式: %q（可选值：off, recommend, strict）", p.WorkflowPolicy.ReviewGateMode)}
		}
		p.WorkflowPolicy.ReviewGateMode = mode
	}
	alias := strings.TrimSpace(p.Alias)
	if alias == "" || len([]rune(alias)) > 48 {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "船长名称长度必须为 1..48 个字符"}
	}

	wsPath, rpcErr := validateWorkspacePathInput(firstNonEmptyString(p.DefaultWorkspacePath, p.WorkspacePath))
	if rpcErr != nil {
		return nil, rpcErr
	}

	capModel := normalizeModelIDInput(p.Model)

	jam, meta, err := s.store.CreateCaptain(store.CreateCaptainParams{
		Alias:                alias,
		Avatar:               strings.TrimSpace(p.Avatar),
		AccentColor:          strings.TrimSpace(p.AccentColor),
		Pinned:               p.Pinned,
		SortOrder:            p.SortOrder,
		GroupTag:             strings.TrimSpace(p.GroupTag),
		Archived:             p.Archived,
		Description:          strings.TrimSpace(p.Description),
		DefaultWorkspacePath: wsPath,
		AdditionalDirs:       p.AdditionalDirs,
		Model:                capModel,
		AcpThoughtLevel:      normalizeThoughtLevel(p.AcpThoughtLevel),
		AcpMode:              strings.TrimSpace(p.AcpMode),
		CrewOverrides:        p.CrewOverrides,
		WorkflowPolicy:       p.WorkflowPolicy,
	})
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	card, _ := s.store.BuildThreadCard(jam.ID)
	s.BroadcastStatePatch(store.StatePatch{
		Captains:         []store.CaptainMeta{meta},
		Jams:             []store.Jam{jam},
		Cards:            []store.ThreadCard{card},
		RecentWorkspaces: s.store.ListRecentWorkspaces(),
	})

	if prompt := strings.TrimSpace(p.InitialPrompt); prompt != "" {
		ev, evErr := s.store.AppendEvent(jam.ID, "message", map[string]any{
			"actor":    map[string]any{"type": "user"},
			"text":     prompt,
			"delivery": "queue",
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}
		_ = s.acpMgr.EnqueuePrompt(jam.ID, PromptRequest{
			Text:     prompt,
			Delivery: "queue",
		})
	}

	return map[string]any{
		"captain": meta,
		"jam":     jam,
		"card":    card,
	}, nil
}

func (s *Server) rpcCaptainUpdate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID            string         `json:"captainId"`
		JamID                string         `json:"jamId"`
		Alias                *string        `json:"alias"`
		Avatar               *string        `json:"avatar"`
		AccentColor          OptionalString `json:"accentColor"`
		Pinned               OptionalBool   `json:"pinned"`
		SortOrder            OptionalInt    `json:"sortOrder"`
		GroupTag             OptionalString `json:"groupTag"`
		Archived             OptionalBool   `json:"archived"`
		Description          *string        `json:"description"`
		DefaultWorkspacePath *string        `json:"defaultWorkspacePath"`
		WorkspacePath        *string        `json:"workspacePath"`
		ClearWorkspace       bool           `json:"clearWorkspace"`
		AdditionalDirs       *[]string      `json:"additionalDirs"`
		Paused               *bool          `json:"paused"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	captainID := firstNonEmptyString(p.CaptainID, p.JamID)
	existingCap, ok := s.store.GetCaptain(captainID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("船长不存在: %s", captainID)}
	}

	if p.Alias != nil {
		alias := strings.TrimSpace(*p.Alias)
		if alias == "" || len([]rune(alias)) > 48 {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: "船长名称长度必须为 1..48 个字符"}
		}
	}
	if p.Avatar != nil {
		if rpcErr := validateAvatarSpec(*p.Avatar); rpcErr != nil {
			return nil, rpcErr
		}
	}

	wsPtr := p.DefaultWorkspacePath
	if wsPtr == nil {
		wsPtr = p.WorkspacePath
	}
	var resolvedWS string
	wsChanged := false
	wsClearRequested := p.ClearWorkspace || (wsPtr != nil && strings.TrimSpace(*wsPtr) == "")
	if wsClearRequested {
		if capJam, jOk := s.store.GetJam(captainID); jOk && capJam.WorktreeID != "" {
			if wt, wtOk := s.store.GetWorktree(capJam.WorktreeID); wtOk && wt.Status == "active" {
				return nil, &RPCError{Code: "WORKTREE_ACTIVE", Message: "该船长当前绑定隔离工作树，无法解绑工作区目录"}
			}
		}
		resolvedWS = ""
		wsChanged = true
	} else if wsPtr != nil {
		abs, rpcErr := validateWorkspacePathInput(*wsPtr)
		if rpcErr != nil {
			return nil, rpcErr
		}
		resolvedWS = abs
		wsChanged = true
	}

	if p.AdditionalDirs != nil {
		if rpcErr := validateAdditionalDirsInput(*p.AdditionalDirs); rpcErr != nil {
			return nil, rpcErr
		}
	}

	oldAvatar := existingCap.Avatar
	needInvalidate := false
	updatedCap, updatedJam, bumpedCrewJams, hasJam, err := s.store.UpdateCaptainAndJamWithCrewWorkspaceBump(
		captainID,
		p.AdditionalDirs != nil,
		func(c *store.CaptainMeta) {
			if p.Alias != nil {
				c.Alias = strings.TrimSpace(*p.Alias)
			}
			if p.Avatar != nil && strings.TrimSpace(*p.Avatar) != "" {
				c.Avatar = strings.TrimSpace(*p.Avatar)
			}
			if p.AccentColor.Set {
				c.AccentColor = strings.TrimSpace(p.AccentColor.Value)
			}
			if p.Pinned.Set {
				c.Pinned = p.Pinned.Value
			}
			if p.SortOrder.Set {
				c.SortOrder = p.SortOrder.Value
			}
			if p.GroupTag.Set {
				c.GroupTag = strings.TrimSpace(p.GroupTag.Value)
			}
			if p.Archived.Set {
				c.Archived = p.Archived.Value
			}
			if p.Description != nil {
				c.Description = strings.TrimSpace(*p.Description)
			}
			if wsChanged && !strings.EqualFold(c.DefaultWorkspacePath, resolvedWS) {
				c.DefaultWorkspacePath = resolvedWS
				needInvalidate = true
			}
			if p.AdditionalDirs != nil {
				c.AdditionalDirs = append([]string(nil), (*p.AdditionalDirs)...)
				needInvalidate = true
			}
			if p.Paused != nil {
				c.Paused = *p.Paused
			}
		},
		func(j *store.Jam) {
			if p.Alias != nil {
				j.Title = strings.TrimSpace(*p.Alias)
				j.TitleSource = store.TitleSourceManual
			}
			if wsChanged && j.WorktreeID == "" {
				j.WorkspacePath = resolvedWS
				j.AcpSessionID = ""
				j.WorkspaceVersion++
				needInvalidate = true
			}
			if p.AdditionalDirs != nil {
				j.AdditionalDirs = append([]string(nil), (*p.AdditionalDirs)...)
				j.ExplicitAdditionalDirs = len(j.AdditionalDirs) > 0
				j.AcpSessionID = ""
				if !(wsChanged && j.WorktreeID == "") {
					j.WorkspaceVersion++
				}
			}
			if p.Paused != nil && *p.Paused && j.Status == store.JamStatusWorking {
				j.Status = store.JamStatusIdle
				j.ActiveRunStartedAt = ""
			}
		},
	)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	if oldAvatar != updatedCap.Avatar {
		s.cleanupOrphanAvatarAsset(oldAvatar)
	}

	if p.Paused != nil && *p.Paused {
		s.acpMgr.StopJam(captainID)
	}
	if needInvalidate {
		s.acpMgr.CancelTurn(captainID)
		s.acpMgr.InvalidateSession(captainID)
	}
	for _, cj := range bumpedCrewJams {
		s.acpMgr.CancelTurn(cj.ID)
		s.acpMgr.InvalidateSession(cj.ID)
	}

	patch := store.StatePatch{
		Captains:         []store.CaptainMeta{updatedCap},
		RecentWorkspaces: s.store.ListRecentWorkspaces(),
	}
	if hasJam {
		patch.Jams = append(patch.Jams, updatedJam)
		if card, ok := s.store.BuildThreadCard(updatedJam.ID); ok {
			patch.Cards = append(patch.Cards, card)
		}
	}
	for _, cj := range bumpedCrewJams {
		patch.Jams = append(patch.Jams, cj)
		if card, ok := s.store.BuildThreadCard(cj.ID); ok {
			patch.Cards = append(patch.Cards, card)
		}
	}
	s.BroadcastStatePatch(patch)
	s.SyncTaskbar()

	res := map[string]any{"captain": updatedCap}
	if hasJam {
		res["jam"] = updatedJam
	}
	return res, nil
}

func (s *Server) rpcCaptainUpdateConfig(rawParams json.RawMessage) (any, *RPCError) {
	var rawMap map[string]json.RawMessage
	if err := decodeParams(rawParams, &rawMap); err != nil {
		return nil, err
	}
	var base struct {
		CaptainID string `json:"captainId"`
		JamID     string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &base); err != nil {
		return nil, err
	}

	captainID := firstNonEmptyString(base.CaptainID, base.JamID)
	if captainID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "captainId 不能为空"}
	}
	existingCap, ok := s.store.GetCaptain(captainID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("船长不存在: %s", captainID)}
	}

	nextCrewOverrides := existingCap.CrewOverrides
	if rawOverrides, present := rawMap["crewOverrides"]; present {
		trimmed := bytes.TrimSpace(rawOverrides)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			nextCrewOverrides = nil
		} else {
			var cfg store.CrewDefaultsConfig
			if err := json.Unmarshal(trimmed, &cfg); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("crewOverrides 解析失败: %v", err)}
			}
			normalizeCrewDefaultsThoughtLevels(&cfg)
			nextCrewOverrides = &cfg
		}
	}

	nextWorkflowPolicy := existingCap.WorkflowPolicy
	if rawPolicy, present := rawMap["workflowPolicy"]; present {
		trimmed := bytes.TrimSpace(rawPolicy)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			nextWorkflowPolicy = nil
		} else {
			var wp store.WorkflowPolicy
			if err := json.Unmarshal(trimmed, &wp); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("workflowPolicy 解析失败: %v", err)}
			}
			if mode := strings.ToLower(strings.TrimSpace(wp.ReviewGateMode)); mode != "" {
				if !store.IsValidReviewGateMode(mode) {
					return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的审查门禁模式: %q（可选值：off, recommend, strict）", wp.ReviewGateMode)}
				}
				wp.ReviewGateMode = mode
			}
			nextWorkflowPolicy = &wp
		}
	}

	updatedCap, err := s.store.UpdateCaptainConfig(captainID, nextCrewOverrides, nextWorkflowPolicy)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	patch := store.StatePatch{
		Captains: []store.CaptainMeta{updatedCap},
	}
	if card, ok := s.store.BuildThreadCard(captainID); ok {
		patch.Cards = []store.ThreadCard{card}
	}
	s.BroadcastStatePatch(patch)

	return map[string]any{
		"captain": updatedCap,
	}, nil
}

func (s *Server) rpcCaptainReorder(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainIDs []string `json:"captainIds"`
		IDs        []string `json:"ids"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	ids := p.CaptainIDs
	if len(ids) == 0 {
		ids = p.IDs
	}
	if len(ids) == 0 {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "captainIds 不能为空"}
	}

	captains, err := s.store.ReorderCaptains(ids)
	if err != nil {
		code := "INVALID_PARAMS"
		if strings.Contains(err.Error(), "not found") {
			code = "NOT_FOUND"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}

	cards := make([]store.ThreadCard, 0, len(captains))
	for _, c := range captains {
		if card, ok := s.store.BuildThreadCard(c.JamID); ok {
			cards = append(cards, card)
		}
	}
	s.BroadcastStatePatch(store.StatePatch{
		Captains: captains,
		Cards:    cards,
	})

	return map[string]any{
		"captains": captains,
	}, nil
}

func (s *Server) rpcCaptainResetContext(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		JamID     string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := firstNonEmptyString(p.CaptainID, p.JamID)
	if _, ok := s.store.GetCaptain(captainID); !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("船长不存在: %s", captainID)}
	}

	// Only stop and reset the Captain session — never disturb background Crew!
	s.acpMgr.StopJam(captainID)
	s.acpMgr.InvalidateSession(captainID)
	s.acpMgr.ClearRehydrateNextSession(captainID)

	updatedJam, err := s.store.ResetCaptainContext(captainID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	ev, evErr := s.store.AppendEvent(captainID, "control", map[string]any{
		"command": "reset_context",
		"actor":   map[string]any{"type": "user"},
	})
	if evErr == nil {
		s.BroadcastEvent(ev)
	}
	s.acpMgr.emitJamAndCardPatch(updatedJam)
	s.SyncTaskbar()

	return map[string]any{
		"jam":   updatedJam,
		"reset": true,
	}, nil
}

func (s *Server) rpcCaptainDelete(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		JamID     string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := firstNonEmptyString(p.CaptainID, p.JamID)
	s.dispatchMu.Lock()
	defer s.dispatchMu.Unlock()

	existingCap, ok := s.store.GetCaptain(captainID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("船长不存在: %s", captainID)}
	}
	oldAvatar := existingCap.Avatar

	crewList := s.store.ListCrewByCaptain(captainID)
	var crewWorktrees []store.WorktreeRecord
	seenWT := make(map[string]bool)
	var nonWorktreeCrews []store.Jam
	for _, c := range crewList {
		s.setCachedJamCaptain(c.ID, captainID)
		if c.WorktreeID != "" {
			if wtSnap, wtOk := s.store.GetWorktree(c.WorktreeID); wtOk && wtSnap.Status == "active" {
				if !seenWT[wtSnap.ID] {
					seenWT[wtSnap.ID] = true
					crewWorktrees = append(crewWorktrees, wtSnap)
				}
				continue
			}
		}
		nonWorktreeCrews = append(nonWorktreeCrews, c)
	}
	for _, wtSnap := range s.store.ListWorktrees() {
		if wtSnap.CaptainID == captainID && wtSnap.Status == "active" && !seenWT[wtSnap.ID] {
			seenWT[wtSnap.ID] = true
			crewWorktrees = append(crewWorktrees, wtSnap)
		}
	}
	sort.Slice(crewWorktrees, func(i, j int) bool {
		return crewWorktrees[i].ID < crewWorktrees[j].ID
	})
	var releaseFns []func()
	defer func() {
		for i := len(releaseFns) - 1; i >= 0; i-- {
			releaseFns[i]()
		}
	}()
	// Phase 0: Lock EVERY active worktree under Captain before inspecting PendingOp or removing any worktree.
	for _, wtSnap := range crewWorktrees {
		releaseOp, lockErr := s.acpMgr.BeginWorktreeLifecycleOp(wtSnap, false)
		if lockErr != nil {
			return nil, &RPCError{Code: "WORKTREE_BUSY", Message: lockErr.Error()}
		}
		releaseFns = append(releaseFns, releaseOp)
	}
	// Phase 0.5: Re-read locked snapshots and precheck PendingOp across all worktrees before destructive cleanup.
	activeLockedWTs := make([]store.WorktreeRecord, 0, len(crewWorktrees))
	for _, wtSnap := range crewWorktrees {
		wtLatest, wtFound := s.store.GetWorktree(wtSnap.ID)
		if !wtFound || wtLatest.Status != "active" {
			continue
		}
		if wtLatest.PendingOp != "" && wtLatest.PendingOp != "discard" {
			return nil, &RPCError{
				Code:    "WORKTREE_BUSY",
				Message: fmt.Sprintf("worktree %s 正在执行 %s 收尾，请先完成对应恢复操作", wtLatest.ID, wtLatest.PendingOp),
			}
		}
		activeLockedWTs = append(activeLockedWTs, wtLatest)
	}
	// Phase 1: Discard all locked active worktrees sequentially only after full lock+precheck acquisition.
	for _, wtLatest := range activeLockedWTs {
		if _, _, rpcErr := s.discardWorktreePhase1(wtLatest, true, false); rpcErr != nil {
			return nil, rpcErr
		}
	}
	for _, c := range nonWorktreeCrews {
		s.acpMgr.StopJam(c.ID)
		s.acpMgr.InvalidateSession(c.ID)
	}

	s.setCachedJamCaptain(captainID, captainID)
	s.acpMgr.StopJam(captainID)
	s.acpMgr.InvalidateSession(captainID)

	delRes, err := s.store.DeleteJamDetailed(captainID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	s.cleanupOrphanAvatarAsset(oldAvatar)

	s.BroadcastStatePatch(store.StatePatch{
		RemovedCaptainIDs:  delRes.RemovedCaptainIDs,
		RemovedJamIDs:      delRes.RemovedJamIDs,
		RemovedTaskIDs:     delRes.RemovedTaskIDs,
		RemovedWorktreeIDs: delRes.RemovedWorktreeIDs,
		RecentWorkspaces:   s.store.ListRecentWorkspaces(),
	})
	s.SyncTaskbar()

	return map[string]any{
		"deleted":   delRes.Found,
		"captainId": captainID,
	}, nil
}

// ---------------------------------------------------------------------------
// Crew Lifecycle
// ---------------------------------------------------------------------------

func (s *Server) rpcCrewDispatch(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID              string             `json:"captainId"`
		Tasks                  []dispatchTaskSpec `json:"tasks"`
		Title                  string             `json:"title"`
		Brief                  string             `json:"brief"`
		Model                  string             `json:"model"`
		Role                   string             `json:"role"`
		Tier                   string             `json:"tier"`
		TierReason             string             `json:"tierReason"`
		ThoughtLevel           string             `json:"thoughtLevel"`
		Mode                   string             `json:"mode"`
		ExecutionTarget        string             `json:"executionTarget"`
		Skills                 []string           `json:"skills"`
		ReviewTargetWorktreeID string             `json:"reviewTargetWorktreeId"`
		WorkspacePath          string             `json:"workspacePath"`
		AdditionalDirs         []string           `json:"additionalDirs"`
		UseWorktree            *bool              `json:"useWorktree"`
		TaskID                 string             `json:"taskId"`
		Reason                 string             `json:"reason"`
		BypassConfirm          bool               `json:"bypassConfirm"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := strings.TrimSpace(p.CaptainID)
	if captainID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "captainId 不能为空"}
	}

	tasks := p.Tasks
	if len(tasks) == 0 {
		tasks = []dispatchTaskSpec{{
			Title:                  p.Title,
			Brief:                  p.Brief,
			Model:                  p.Model,
			Role:                   p.Role,
			Tier:                   p.Tier,
			TierReason:             p.TierReason,
			ThoughtLevel:           p.ThoughtLevel,
			Mode:                   p.Mode,
			ExecutionTarget:        p.ExecutionTarget,
			Skills:                 p.Skills,
			ReviewTargetWorktreeID: p.ReviewTargetWorktreeID,
			WorkspacePath:          p.WorkspacePath,
			AdditionalDirs:         p.AdditionalDirs,
			UseWorktree:            p.UseWorktree,
			TaskID:                 p.TaskID,
		}}
	}

	outcome, err := s.dispatchCrewTasks(captainID, tasks, p.Reason, p.BypassConfirm)
	if err != nil {
		return nil, &RPCError{Code: "DISPATCH_ERROR", Message: err.Error()}
	}

	res := map[string]any{
		"status":         outcome.Status,
		"dispatched":     outcome.Dispatched,
		"pendingConfirm": outcome.Status == "awaiting_confirmation",
	}
	if outcome.Ask != nil {
		res["ask"] = outcome.Ask
	}
	if len(outcome.Dispatched) > 0 {
		first := outcome.Dispatched[0]
		if jam, ok := s.store.GetJam(first.JamID); ok {
			res["jam"] = jam
		}
		if card, ok := s.store.BuildThreadCard(first.JamID); ok {
			res["card"] = card
		}
		if first.WorktreeID != "" {
			if wt, ok := s.store.GetWorktree(first.WorktreeID); ok {
				res["worktree"] = wt
			}
		}
	}
	return res, nil
}

func (s *Server) rpcCrewArchive(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID           string `json:"jamId"`
		CrewID          string `json:"crewId"`
		Force           bool   `json:"force"`
		DiscardWorktree bool   `json:"discardWorktree"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := firstNonEmptyString(p.JamID, p.CrewID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}

	jam, settledAt, err := s.archiveCrewJam(jamID, p.DiscardWorktree, p.Force)
	if err != nil {
		code := "ARCHIVE_ERROR"
		if errors.Is(err, errArchiveWorktreeDirty) {
			code = "WORKTREE_DIRTY"
		} else if strings.Contains(err.Error(), "会话不存在") {
			code = "NOT_FOUND"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}
	return map[string]any{
		"jam":       jam,
		"settledAt": settledAt,
	}, nil
}

func (s *Server) rpcCrewUnarchive(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID  string `json:"jamId"`
		CrewID string `json:"crewId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := firstNonEmptyString(p.JamID, p.CrewID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}

	jam, err := s.store.UnarchiveCrew(jamID)
	if err != nil {
		code := "UNARCHIVE_ERROR"
		if strings.Contains(err.Error(), "not found") {
			code = "NOT_FOUND"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}

	var cards []store.ThreadCard
	if c, ok := s.store.BuildThreadCard(jam.ID); ok {
		cards = append(cards, c)
	}
	var caps []store.CaptainMeta
	if jam.CaptainID != "" {
		if cm, ok := s.store.GetCaptain(jam.CaptainID); ok {
			caps = append(caps, cm)
		}
		if cc, ok := s.store.BuildThreadCard(jam.CaptainID); ok {
			cards = append(cards, cc)
		}
	}
	s.BroadcastStatePatch(store.StatePatch{
		Captains: caps,
		Jams:     []store.Jam{jam},
		Cards:    cards,
	})
	s.SyncTaskbar()

	return map[string]any{
		"jam":        jam,
		"unarchived": true,
	}, nil
}

func (s *Server) rpcCrewReleasePerson(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID  string `json:"jamId"`
		CrewID string `json:"crewId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := firstNonEmptyString(p.JamID, p.CrewID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}
	if _, ok := s.store.GetJam(jamID); !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "船员会话不存在"}
	}

	jam, err := s.acpMgr.MarkPersonActive(jamID, false)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	return map[string]any{
		"jam":          jam,
		"personActive": false,
	}, nil
}

func (s *Server) rpcCrewDelete(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID  string `json:"jamId"`
		CrewID string `json:"crewId"`
		Force  bool   `json:"force"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := firstNonEmptyString(p.JamID, p.CrewID)
	jam, ok := s.store.GetJam(jamID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "船员会话不存在"}
	}
	if jam.Role == store.RoleCaptain {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "请使用 captain.delete 删除船长工作区"}
	}

	if !p.Force && (jam.Status == store.JamStatusWorking || jam.Status == store.JamStatusWaiting) && jam.WorktreeID == "" {
		return nil, &RPCError{
			Code:    "CREW_ACTIVE",
			Message: "该船员仍在运行或等待审批中，请先停止/归档，或传入 force=true 强制删除",
		}
	}

	captainID := jam.CaptainID
	if captainID != "" {
		s.setCachedJamCaptain(jam.ID, captainID)
	}

	var activeWT *store.WorktreeRecord
	var releaseWT func()
	if jam.WorktreeID != "" {
		if wtSnapshot, wtOk := s.store.GetWorktree(jam.WorktreeID); wtOk && wtSnapshot.Status == "active" {
			var lockErr error
			releaseWT, lockErr = s.acpMgr.BeginWorktreeLifecycleOp(wtSnapshot, !p.Force)
			if lockErr != nil {
				return nil, &RPCError{Code: "WORKTREE_BUSY", Message: lockErr.Error()}
			}
			defer releaseWT()

			jamLatest, jamFound := s.store.GetJam(jam.ID)
			if !jamFound {
				return nil, &RPCError{Code: "NOT_FOUND", Message: "船员会话不存在"}
			}
			jam = jamLatest
			if wtLatest, okLatest := s.store.GetWorktree(wtSnapshot.ID); okLatest && wtLatest.Status == "active" {
				if wtLatest.PendingOp != "" && wtLatest.PendingOp != "discard" {
					return nil, &RPCError{Code: "WORKTREE_BUSY", Message: fmt.Sprintf("worktree %s 正在执行 %s 收尾，请先完成恢复", wtLatest.ID, wtLatest.PendingOp)}
				}
				if !p.Force {
					if jam.Status == store.JamStatusWorking || jam.Status == store.JamStatusWaiting {
						return nil, &RPCError{
							Code:    "CREW_ACTIVE",
							Message: "该船员仍在运行或等待审批中，请先停止/归档，或传入 force=true 强制删除",
						}
					}
				}
				wtCopy := wtLatest
				activeWT = &wtCopy
			}
		}
	}

	if activeWT != nil {
		if _, _, rpcErr := s.discardWorktreePhase1(*activeWT, p.Force, true); rpcErr != nil {
			return nil, rpcErr
		}
	} else {
		s.acpMgr.StopJam(jam.ID)
		s.acpMgr.InvalidateSession(jam.ID)
	}

	delRes, err := s.store.DeleteJamDetailed(jam.ID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	patch := store.StatePatch{
		RemovedJamIDs:      delRes.RemovedJamIDs,
		RemovedWorktreeIDs: delRes.RemovedWorktreeIDs,
		Worktrees:          delRes.UpdatedWorktrees,
		Tasks:              delRes.UpdatedTasks,
	}
	if captainID != "" {
		if capMeta, ok := s.store.GetCaptain(captainID); ok {
			patch.Captains = []store.CaptainMeta{capMeta}
		}
		if capCard, ok := s.store.BuildThreadCard(captainID); ok {
			patch.Cards = []store.ThreadCard{capCard}
		}
	}
	s.BroadcastStatePatch(patch)
	s.SyncTaskbar()

	return map[string]any{
		"deleted":            delRes.Found,
		"jamId":              jam.ID,
		"removedWorktreeIds": delRes.RemovedWorktreeIDs,
	}, nil
}

// ---------------------------------------------------------------------------
// Standalone Session Lifecycle & Custom Model Probe
// ---------------------------------------------------------------------------

func (s *Server) rpcSessionCreate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Title           string   `json:"title"`
		WorkspacePath   string   `json:"workspacePath"`
		AdditionalDirs  []string `json:"additionalDirs"`
		Model           string   `json:"model"`
		AcpThoughtLevel string   `json:"acpThoughtLevel"`
		AcpMode         string   `json:"acpMode"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	wsPath, rpcErr := validateWorkspacePathInput(p.WorkspacePath)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if rpcErr := validateAdditionalDirsInput(p.AdditionalDirs); rpcErr != nil {
		return nil, rpcErr
	}

	model := normalizeModelIDInput(p.Model)

	jam, err := s.store.CreateSession(store.CreateSessionParams{
		Title:           strings.TrimSpace(p.Title),
		WorkspacePath:   wsPath,
		AdditionalDirs:  p.AdditionalDirs,
		Model:           model,
		AcpThoughtLevel: normalizeThoughtLevel(p.AcpThoughtLevel),
		AcpMode:         strings.TrimSpace(p.AcpMode),
	})
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	card, _ := s.store.BuildThreadCard(jam.ID)
	s.BroadcastStatePatch(store.StatePatch{
		Jams:             []store.Jam{jam},
		Cards:            []store.ThreadCard{card},
		RecentWorkspaces: s.store.ListRecentWorkspaces(),
	})

	return map[string]any{
		"jam":  jam,
		"card": card,
	}, nil
}

func (s *Server) rpcSessionUpdate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		SessionID       string    `json:"sessionId"`
		JamID           string    `json:"jamId"`
		Title           *string   `json:"title"`
		WorkspacePath   *string   `json:"workspacePath"`
		AdditionalDirs  *[]string `json:"additionalDirs"`
		Model           *string   `json:"model"`
		AcpThoughtLevel *string   `json:"acpThoughtLevel"`
		AcpMode         *string   `json:"acpMode"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	sessionID := firstNonEmptyString(p.SessionID, p.JamID)
	if sessionID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "sessionId 不能为空"}
	}
	existing, ok := s.store.GetJam(sessionID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("会话不存在: %s", sessionID)}
	}
	if existing.Role != store.JamRoleSession {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "仅独立会话支持 session.update"}
	}

	if p.Title != nil {
		t := strings.TrimSpace(*p.Title)
		if t == "" || len([]rune(t)) > 120 {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: "会话标题长度必须为 1..120 个字符"}
		}
	}

	wsChanged := false
	resolvedWS := ""
	if p.WorkspacePath != nil {
		ws := strings.TrimSpace(*p.WorkspacePath)
		if ws == "" {
			if existing.WorkspacePath != "" {
				wsChanged = true
				resolvedWS = ""
			}
		} else {
			abs, rpcErr := validateWorkspacePathInput(ws)
			if rpcErr != nil {
				return nil, rpcErr
			}
			if !strings.EqualFold(existing.WorkspacePath, abs) {
				wsChanged = true
			}
			resolvedWS = abs
		}
	}

	if p.AdditionalDirs != nil {
		if rpcErr := validateAdditionalDirsInput(*p.AdditionalDirs); rpcErr != nil {
			return nil, rpcErr
		}
	}

	oldModel := existing.Model
	needInvalidate := wsChanged || p.AdditionalDirs != nil

	if wsChanged && resolvedWS != "" {
		var addDirs []string
		if p.AdditionalDirs != nil {
			addDirs = make([]string, 0, len(*p.AdditionalDirs))
			addDirs = append(addDirs, (*p.AdditionalDirs)...)
		}
		if _, err := s.store.SetJamWorkspace(sessionID, resolvedWS, addDirs); err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}
	}

	configChanged := false
	updatedJam, ok := s.store.UpdateJam(sessionID, func(j *store.Jam) {
		beforeModel := j.Model
		beforeThought := j.AcpThoughtLevel
		beforeMode := j.AcpMode
		if p.Title != nil {
			j.Title = strings.TrimSpace(*p.Title)
			j.TitleSource = store.TitleSourceManual
		}
		if wsChanged {
			j.WorkspacePath = resolvedWS
			j.AcpSessionID = ""
			j.WorkspaceVersion++
		}
		if p.AdditionalDirs != nil {
			j.AdditionalDirs = append([]string(nil), (*p.AdditionalDirs)...)
			j.ExplicitAdditionalDirs = len(j.AdditionalDirs) > 0
			j.AcpSessionID = ""
			if !wsChanged {
				j.WorkspaceVersion++
			}
		}
		if p.Model != nil {
			m := normalizeModelIDInput(*p.Model)
			if m != "" {
				j.Model = m
				if !store.IsCustomModelID(m) {
					_, tl := acp.SplitModelAndThought(m)
					if tl != "" {
						j.AcpThoughtLevel = normalizeThoughtLevel(tl)
					}
				}
			}
		}
		if p.AcpThoughtLevel != nil {
			tl := normalizeThoughtLevel(*p.AcpThoughtLevel)
			if tl != "" {
				j.AcpThoughtLevel = tl
				if !store.IsCustomModelID(j.Model) {
					if fam, _ := splitAndNormalizeModelThought(j.Model, ""); fam != "" {
						j.Model = acp.JoinModelAndThought(fam, tl)
					}
				}
			}
		}
		if p.AcpMode != nil {
			if mode := strings.TrimSpace(*p.AcpMode); mode != "" {
				j.AcpMode = mode
			}
		}
		if j.Model != beforeModel || j.AcpThoughtLevel != beforeThought || j.AcpMode != beforeMode {
			j.ConfigVersion++
			configChanged = true
		}
		syncConfigOptionsSnapshotValues(j)
		j.UpdatedAt = nowISO()
	})
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	if configChanged {
		s.acpMgr.RecordDesiredConfigVersion(sessionID, updatedJam.ConfigVersion)
	}

	crossedEngine := p.Model != nil && engineKeyForModel(oldModel) != engineKeyForModel(updatedJam.Model)
	if crossedEngine {
		if cleared, clearedOK := s.acpMgr.HandleCrossEngineModelChange(sessionID); clearedOK {
			updatedJam = cleared
		}
	} else if needInvalidate {
		s.acpMgr.CancelTurn(sessionID)
		s.acpMgr.InvalidateSession(sessionID)
	}

	card, _ := s.store.BuildThreadCard(updatedJam.ID)
	s.BroadcastStatePatch(store.StatePatch{
		Jams:             []store.Jam{updatedJam},
		Cards:            []store.ThreadCard{card},
		RecentWorkspaces: s.store.ListRecentWorkspaces(),
	})

	return map[string]any{
		"jam":  updatedJam,
		"card": card,
	}, nil
}

func (s *Server) rpcSessionPromoteToCaptain(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		SessionID   string `json:"sessionId"`
		JamID       string `json:"jamId"`
		Alias       string `json:"alias"`
		Description string `json:"description"`
		Avatar      string `json:"avatar"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	sessionID := firstNonEmptyString(p.SessionID, p.JamID)
	if sessionID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "sessionId 不能为空"}
	}
	existing, ok := s.store.GetJam(sessionID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("会话不存在: %s", sessionID)}
	}
	if existing.Role != store.JamRoleSession {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("会话 %s 不是独立会话（role=%s）", sessionID, existing.Role)}
	}
	if alias := strings.TrimSpace(p.Alias); alias != "" && len([]rune(alias)) > 48 {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "船长名称长度必须为 1..48 个字符"}
	}

	// Reset/close any active liveSession first so the next turn attaches Captain MCP + AGENTS.md cleanly.
	s.acpMgr.StopJam(sessionID)
	s.acpMgr.InvalidateSession(sessionID)

	capMeta, promotedJam, err := s.store.PromoteSessionToCaptain(
		sessionID,
		strings.TrimSpace(p.Alias),
		strings.TrimSpace(p.Description),
		strings.TrimSpace(p.Avatar),
	)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	s.setCachedJamCaptain(promotedJam.ID, wsScopeKeyForJam(promotedJam))
	card, _ := s.store.BuildThreadCard(promotedJam.ID)
	s.BroadcastStatePatch(store.StatePatch{
		Captains:         []store.CaptainMeta{capMeta},
		Jams:             []store.Jam{promotedJam},
		Cards:            []store.ThreadCard{card},
		RecentWorkspaces: s.store.ListRecentWorkspaces(),
	})
	s.SyncTaskbar()

	return map[string]any{
		"captain": capMeta,
		"jam":     promotedJam,
		"card":    card,
	}, nil
}

func (s *Server) resolveSessionTarget(rawParams json.RawMessage, method string) (store.Jam, *RPCError) {
	var p struct {
		SessionID string `json:"sessionId"`
		JamID     string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return store.Jam{}, err
	}
	sessionID := firstNonEmptyString(p.SessionID, p.JamID)
	if sessionID == "" {
		return store.Jam{}, &RPCError{Code: "INVALID_PARAMS", Message: "sessionId 不能为空"}
	}
	existing, ok := s.store.GetJam(sessionID)
	if !ok {
		return store.Jam{}, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("会话不存在: %s", sessionID)}
	}
	if existing.Role != store.JamRoleSession {
		return store.Jam{}, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("仅独立会话支持 %s", method)}
	}
	return existing, nil
}

func (s *Server) broadcastSingleJamUpdate(jam store.Jam) store.ThreadCard {
	card, _ := s.store.BuildThreadCard(jam.ID)
	s.BroadcastStatePatch(store.StatePatch{
		Jams:  []store.Jam{jam},
		Cards: []store.ThreadCard{card},
	})
	s.SyncTaskbar()
	return card
}

func (s *Server) rpcSessionArchive(rawParams json.RawMessage) (any, *RPCError) {
	existing, rpcErr := s.resolveSessionTarget(rawParams, "session.archive")
	if rpcErr != nil {
		return nil, rpcErr
	}

	// Clean up any active live session before archiving.
	s.acpMgr.StopJam(existing.ID)
	s.acpMgr.InvalidateSession(existing.ID)
	if existing.Status == store.JamStatusWorking || existing.Status == store.JamStatusWaiting {
		_, _ = s.store.UpdateJam(existing.ID, func(j *store.Jam) {
			j.Status = store.JamStatusIdle
			j.ActiveRunStartedAt = ""
		})
	}

	archivedJam, err := s.store.ArchiveSession(existing.ID)
	if err != nil {
		return nil, &RPCError{Code: "ARCHIVE_ERROR", Message: err.Error()}
	}

	card := s.broadcastSingleJamUpdate(archivedJam)
	return map[string]any{
		"jam":  archivedJam,
		"card": card,
	}, nil
}

func (s *Server) rpcSessionUnarchive(rawParams json.RawMessage) (any, *RPCError) {
	existing, rpcErr := s.resolveSessionTarget(rawParams, "session.unarchive")
	if rpcErr != nil {
		return nil, rpcErr
	}

	restoredJam, err := s.store.UnarchiveSession(existing.ID)
	if err != nil {
		return nil, &RPCError{Code: "UNARCHIVE_ERROR", Message: err.Error()}
	}

	card := s.broadcastSingleJamUpdate(restoredJam)
	return map[string]any{
		"jam":        restoredJam,
		"card":       card,
		"unarchived": true,
	}, nil
}

func (s *Server) rpcSessionDelete(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		SessionID string `json:"sessionId"`
		JamID     string `json:"jamId"`
		Force     bool   `json:"force"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	sessionID := firstNonEmptyString(p.SessionID, p.JamID)
	if sessionID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "sessionId 不能为空"}
	}
	jam, ok := s.store.GetJam(sessionID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("会话不存在: %s", sessionID)}
	}
	if jam.Role != store.JamRoleSession {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "仅独立会话支持 session.delete（船长请使用 captain.delete，船员请使用 crew.delete）"}
	}

	if !p.Force && (jam.Status == store.JamStatusWorking || jam.Status == store.JamStatusWaiting) && jam.WorktreeID == "" {
		return nil, &RPCError{Code: "WORKTREE_BUSY", Message: "独立会话仍在运行中，请先停止或传入 force=true 删除"}
	}

	s.setCachedJamCaptain(jam.ID, standaloneSessionScope)
	if jam.WorktreeID != "" {
		if wtSnap, wtOk := s.store.GetWorktree(jam.WorktreeID); wtOk && wtSnap.Status == "active" {
			releaseOp, lockErr := s.acpMgr.BeginWorktreeLifecycleOp(wtSnap, !p.Force)
			if lockErr != nil {
				return nil, &RPCError{Code: "WORKTREE_BUSY", Message: lockErr.Error()}
			}
			defer releaseOp()
			if !p.Force {
				if jamLatest, jamFound := s.store.GetJam(jam.ID); jamFound && (jamLatest.Status == store.JamStatusWorking || jamLatest.Status == store.JamStatusWaiting) {
					return nil, &RPCError{Code: "WORKTREE_BUSY", Message: "独立会话仍在运行中，请先停止或传入 force=true 删除"}
				}
			}
			if wtLatest, okLatest := s.store.GetWorktree(wtSnap.ID); okLatest && wtLatest.Status == "active" {
				if _, _, rpcErr := s.discardWorktreePhase1(wtLatest, p.Force, true); rpcErr != nil {
					return nil, rpcErr
				}
			}
		}
	}
	s.acpMgr.StopJam(jam.ID)
	s.acpMgr.InvalidateSession(jam.ID)
	s.acpMgr.ClearRehydrateNextSession(jam.ID)

	delRes, err := s.store.DeleteJamDetailed(jam.ID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	s.BroadcastStatePatch(store.StatePatch{
		RemovedJamIDs:      delRes.RemovedJamIDs,
		RemovedWorktreeIDs: delRes.RemovedWorktreeIDs,
		RecentWorkspaces:   s.store.ListRecentWorkspaces(),
	})
	s.SyncTaskbar()

	return map[string]any{
		"deleted":            delRes.Found,
		"sessionId":          jam.ID,
		"jamId":              jam.ID,
		"removedJamIds":      delRes.RemovedJamIDs,
		"removedWorktreeIds": delRes.RemovedWorktreeIDs,
	}, nil
}

// discardWorktreePhase1 executes the shared Phase-1 durability & Git cleanup contract under an
// already-held BeginWorktreeLifecycleOp lock. Callers MUST NOT delete store records or release
// the lifecycle lock if this function returns an error.
func (s *Server) discardWorktreePhase1(wtLatest store.WorktreeRecord, force bool, cleanErrAsDirty bool) (store.WorktreeRecord, bool, *RPCError) {
	if wtLatest.PendingOp != "" && wtLatest.PendingOp != "discard" {
		return wtLatest, false, &RPCError{
			Code:    "WORKTREE_BUSY",
			Message: fmt.Sprintf("worktree %s 正在执行 %s 收尾，请先完成对应恢复", wtLatest.ID, wtLatest.PendingOp),
		}
	}

	alreadyRemoved := false
	if wtLatest.PendingOp == "discard" {
		completed, recErr := worktree.VerifyPendingDiscardCompleted(context.Background(), &wtLatest)
		if recErr != nil {
			return wtLatest, false, &RPCError{
				Code:    "WORKTREE_ERROR",
				Message: fmt.Sprintf("校验待恢复 Worktree 清理状态失败: %v", recErr),
			}
		}
		if completed {
			alreadyRemoved = true
		}
	}

	if !alreadyRemoved && !force {
		if _, statErr := os.Stat(wtLatest.WtPath); statErr == nil {
			if dirty, dErr := worktree.CheckDirty(context.Background(), wtLatest.WtPath); dErr == nil && dirty != nil && dirty.Total > 0 {
				if cleanErrAsDirty {
					return wtLatest, false, &RPCError{
						Code:    "WORKTREE_DIRTY",
						Message: fmt.Sprintf("隔离 Worktree (%s) 存在 %d 个未提交改动（%s），请先合并或显式强制删除", wtLatest.Branch, dirty.Total, strings.Join(dirty.Files, ", ")),
						Data:    dirty,
					}
				}
			}
		}
		if cleanErr := worktree.CheckClean(&wtLatest); cleanErr != nil {
			if cleanErrAsDirty && errors.Is(cleanErr, worktree.ErrWorktreeNotClean) {
				return wtLatest, false, &RPCError{
					Code:    "WORKTREE_DIRTY",
					Message: cleanErr.Error(),
				}
			}
			return wtLatest, false, &RPCError{
				Code:    "WORKTREE_ERROR",
				Message: cleanErr.Error(),
			}
		}
	}

	if !alreadyRemoved {
		wtLatest.PendingOp = "discard"
		wtLatest.PendingStrategy = ""
		wtLatest.PendingBaseHead = ""
		wtLatest.PendingBranchHead = ""
		wtLatest.PendingCommitSHA = ""
		if p1Err := s.store.SaveWorktree(wtLatest); p1Err != nil {
			return wtLatest, false, &RPCError{
				Code:    "INTERNAL_ERROR",
				Message: fmt.Sprintf("持久化待丢弃状态失败，已阻止删除 Worktree: %v", p1Err),
			}
		}
	}

	s.acpMgr.ReleaseWorktreeSessions(wtLatest)

	if !alreadyRemoved {
		var discardErr error
		if !force {
			discardErr = worktree.DiscardIfClean(&wtLatest)
		} else {
			discardErr = worktree.Discard(&wtLatest)
		}
		if discardErr != nil {
			completedAfterErr, _ := worktree.VerifyPendingDiscardCompleted(context.Background(), &wtLatest)
			if completedAfterErr {
				alreadyRemoved = true
			} else {
				if !worktree.IsWorktreePartiallyRemoved(context.Background(), &wtLatest) {
					wtLatest.PendingOp = ""
					_ = s.store.SaveWorktree(wtLatest)
				}
				if !force && cleanErrAsDirty && errors.Is(discardErr, worktree.ErrWorktreeNotClean) {
					return wtLatest, false, &RPCError{
						Code:    "WORKTREE_DIRTY",
						Message: discardErr.Error(),
					}
				}
				return wtLatest, false, &RPCError{
					Code:    "WORKTREE_ERROR",
					Message: fmt.Sprintf("清理隔离 Worktree (%s) 失败: %v", wtLatest.Branch, discardErr),
				}
			}
		}
	}

	if alreadyRemoved {
		wtLatest.Status = "discarded"
		wtLatest.PID = 0
		wtLatest.CleanedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	}
	s.gitCache.invalidateAll()
	return wtLatest, alreadyRemoved, nil
}

func (s *Server) rpcModelsTestCustom(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		ModelConfigID    string `json:"modelConfigId"`
		Protocol         string `json:"protocol"`
		BaseURL          string `json:"baseUrl"`
		APIKey           string `json:"apiKey"`
		ModelID          string `json:"modelId"`
		SupportsThinking bool   `json:"supportsThinking"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	apiKey := strings.TrimSpace(p.APIKey)
	if apiKey == "" && strings.TrimSpace(p.ModelConfigID) != "" {
		if existing, ok := store.FindCustomModel(s.store.GetSettings(), p.ModelConfigID); ok {
			apiKey = strings.TrimSpace(existing.APIKey)
		}
	}

	probeCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()

	latencyMs, preview, err := piagent.ProbeCustomModel(probeCtx, piagent.Config{
		Protocol:         strings.TrimSpace(p.Protocol),
		BaseURL:          strings.TrimSpace(p.BaseURL),
		APIKey:           apiKey,
		ModelID:          strings.TrimSpace(p.ModelID),
		SupportsThinking: p.SupportsThinking,
	})
	if err != nil {
		res := map[string]any{
			"ok":    false,
			"error": err.Error(),
		}
		if latencyMs > 0 {
			res["latencyMs"] = latencyMs
		}
		return res, nil
	}
	return map[string]any{
		"ok":        true,
		"latencyMs": latencyMs,
		"preview":   preview,
	}, nil
}

// ---------------------------------------------------------------------------
// Chat & Session Controls
// ---------------------------------------------------------------------------

func (s *Server) rpcChatSend(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID           string           `json:"jamId"`
		Text            string           `json:"text"`
		Delivery        string           `json:"delivery"`
		Attachments     []ChatAttachment `json:"attachments"`
		Model           string           `json:"model"`
		AcpThoughtLevel string           `json:"acpThoughtLevel"`
		AcpMode         string           `json:"acpMode"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	jamID := strings.TrimSpace(p.JamID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}
	if strings.TrimSpace(p.Text) == "" && len(p.Attachments) == 0 {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "消息内容与附件不能同时为空"}
	}

	existingJam, ok := s.store.GetJam(jamID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("会话不存在: %s", jamID)}
	}

	// Refuse sending messages to a paused Captain so UI/state never contradict each other.
	if existingJam.Role == store.RoleCaptain {
		if capMeta, capOk := s.store.GetCaptain(existingJam.ID); capOk && capMeta.Paused {
			return nil, &RPCError{
				Code:    "CAPTAIN_PAUSED",
				Message: "当前船长已暂停，请先点击恢复船长后再发送消息",
			}
		}
	}

	blocks, err := buildPromptBlocksWithPolicy(ctx, s.store, p.Text, p.Attachments)
	if err != nil {
		return nil, &RPCError{Code: "INVALID_ATTACHMENT", Message: err.Error()}
	}

	delivery := strings.ToLower(strings.TrimSpace(p.Delivery))
	if delivery != "interrupt" {
		delivery = "queue"
	}

	isWorkerRunning := s.acpMgr.isQueueWorkerRunning(jamID)
	updatedJam, okUpdate := s.store.UpdateJam(jamID, func(j *store.Jam) {
		if !isWorkerRunning && (j.Status == store.JamStatusArchived || j.Status == store.JamStatusDone || j.Status == store.JamStatusError) {
			j.Status = store.JamStatusIdle
			j.SettledAt = ""
		}
		j.Unread = false
		if j.TitleSource == store.TitleSourceDefault && strings.TrimSpace(p.Text) != "" {
			if preview := compactSummary(p.Text, 28); preview != "" {
				j.Title = preview
				j.TitleSource = store.TitleSourcePromptPreview
			}
		}
	})
	if !okUpdate {
		if saveErr := s.store.LastSaveError(); saveErr != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: saveErr.Error()}
		}
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	s.acpMgr.emitJamAndCardPatch(updatedJam)

	// When the human directly messages a Crew thread, mark personActive=true so Captain auto-wake steps back.
	if existingJam.Role == store.RoleCrew {
		if paJam, paErr := s.acpMgr.MarkPersonActive(jamID, true); paErr == nil {
			updatedJam = paJam
		}
	}

	explicitModel := strings.TrimSpace(p.Model)
	if explicitModel != "" && store.IsCustomModelID(explicitModel) {
		explicitModel = store.FormatCustomModelID(explicitModel)
	}
	storeAtts := toStoreQueueAttachments(p.Attachments)
	queued, evSeq, err := s.acpMgr.EnqueuePromptWithResult(jamID, PromptRequest{
		Text:            p.Text,
		Blocks:          blocks,
		Attachments:     storeAtts,
		Delivery:        delivery,
		EmitUserMessage: true,
		Model:           explicitModel,
		AcpThoughtLevel: normalizeThoughtLevel(p.AcpThoughtLevel),
		AcpMode:         strings.TrimSpace(p.AcpMode),
	})
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	latestJam, _ := s.store.GetJam(jamID)
	return map[string]any{
		"accepted": true,
		"queued":   queued,
		"eventSeq": evSeq,
		"jam":      latestJam,
	}, nil
}

func toStoreQueueAttachments(atts []ChatAttachment) []store.QueueAttachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]store.QueueAttachment, len(atts))
	for i, a := range atts {
		out[i] = store.QueueAttachment{
			ID:       a.ID,
			Kind:     a.Kind,
			Type:     a.Type,
			Name:     a.Name,
			Path:     a.Path,
			MimeType: a.MimeType,
			Data:     a.Data,
			Size:     a.Size,
		}
	}
	return out
}

func fromStoreQueueAttachments(atts []store.QueueAttachment) []ChatAttachment {
	if len(atts) == 0 {
		return nil
	}
	out := make([]ChatAttachment, len(atts))
	for i, a := range atts {
		out[i] = ChatAttachment{
			ID:       a.ID,
			Kind:     a.Kind,
			Type:     a.Type,
			Name:     a.Name,
			Path:     a.Path,
			MimeType: a.MimeType,
			Data:     a.Data,
			Size:     a.Size,
		}
	}
	return out
}

func applyJamConfigSelectionLocked(j *store.Jam, model, thought, mode string) bool {
	if j == nil {
		return false
	}
	beforeModel := j.Model
	beforeThought := j.AcpThoughtLevel
	beforeMode := j.AcpMode
	if m := strings.TrimSpace(model); m != "" && m != j.Model {
		if store.IsCustomModelID(m) {
			j.Model = store.FormatCustomModelID(m)
		} else {
			j.Model = m
			_, tl := acp.SplitModelAndThought(m)
			if tl != "" {
				j.AcpThoughtLevel = normalizeThoughtLevel(tl)
			}
		}
	}
	if normalizedThought := normalizeThoughtLevel(thought); normalizedThought != "" {
		j.AcpThoughtLevel = normalizedThought
	}
	if trimmedMode := strings.TrimSpace(mode); trimmedMode != "" {
		j.AcpMode = trimmedMode
	}
	changed := j.Model != beforeModel || j.AcpThoughtLevel != beforeThought || j.AcpMode != beforeMode
	if changed {
		j.ConfigVersion++
	}
	syncConfigOptionsSnapshotValues(j)
	return changed
}

func (s *Server) rpcChatStop(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	if _, ok := s.store.GetJam(jamID); !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}

	// Stop ONLY this jam — never touches background crew jams!
	stopped, enqueueGenAtStop, stopErr := s.acpMgr.StopJamWithError(jamID)
	if stopErr != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("停止会话并清理持久化队列失败: %v", stopErr)}
	}
	updatedJam, settled, updErr := s.acpMgr.SettleStoppedJamIfUnchanged(jamID, enqueueGenAtStop)
	if updErr != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("更新已停止会话状态失败: %v", updErr)}
	}

	ev, err := s.store.AppendEvent(jamID, "control", map[string]any{
		"command": "stop",
		"actor":   map[string]any{"type": "user"},
	})
	if err == nil {
		s.BroadcastEvent(ev)
	}
	if settled {
		s.acpMgr.emitJamAndCardPatch(updatedJam)
		if strings.TrimSpace(updatedJam.ReviewTargetWorktreeID) != "" {
			if resetWT, reset := s.acpMgr.resetRunningWorktreeReview(updatedJam.ReviewTargetWorktreeID, updatedJam.ID, "独立审查已手动中止，请重新发起审查"); reset {
				s.BroadcastStatePatch(store.StatePatch{
					Worktrees: []store.WorktreeRecord{resetWT},
				})
			}
		}
	}
	s.SyncTaskbar()

	return map[string]any{
		"stopped": stopped,
		"jam":     updatedJam,
	}, nil
}

func (s *Server) rpcChatCompact(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}
	if _, ok := s.store.GetJam(jamID); !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	if err := s.acpMgr.TriggerCompact(jamID); err != nil {
		return nil, &RPCError{Code: "COMPACT_ERROR", Message: err.Error()}
	}
	return map[string]any{
		"jamId":      jamID,
		"compacting": true,
	}, nil
}

func (s *Server) rpcChatQueueList(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}
	if _, ok := s.store.GetJam(jamID); !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	items := s.acpMgr.ListPendingQueue(jamID)
	if items == nil {
		items = []store.PendingQueueItem{}
	}
	return map[string]any{
		"jamId": jamID,
		"items": items,
	}, nil
}

func (s *Server) rpcChatQueueCancel(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID  string `json:"jamId"`
		ItemID string `json:"itemId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	itemID := strings.TrimSpace(p.ItemID)
	if jamID == "" || itemID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 与 itemId 不能为空"}
	}
	removed, remaining, err := s.acpMgr.CancelPendingQueueItemE(jamID, itemID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	if remaining == nil {
		remaining = []store.PendingQueueItem{}
	}
	return map[string]any{
		"jamId":   jamID,
		"itemId":  itemID,
		"removed": removed,
		"items":   remaining,
	}, nil
}

func (s *Server) rpcChatQueuePromoteInterrupt(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID  string `json:"jamId"`
		ItemID string `json:"itemId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	itemID := strings.TrimSpace(p.ItemID)
	if jamID == "" || itemID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 与 itemId 不能为空"}
	}
	promoted, err := s.acpMgr.PromotePendingQueueItemToInterrupt(jamID, itemID)
	if err != nil {
		return nil, &RPCError{Code: "QUEUE_ERROR", Message: err.Error()}
	}
	remaining := s.acpMgr.ListPendingQueue(jamID)
	if remaining == nil {
		remaining = []store.PendingQueueItem{}
	}
	return map[string]any{
		"jamId":    jamID,
		"itemId":   itemID,
		"promoted": promoted,
		"items":    remaining,
	}, nil
}

func (s *Server) rpcChatSetConfig(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID    string `json:"jamId"`
		ConfigID string `json:"configId"`
		Value    string `json:"value"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	cfgID := strings.TrimSpace(p.ConfigID)
	val := p.Value
	if strings.EqualFold(cfgID, "thought_level") || strings.EqualFold(cfgID, "thoughtlevel") {
		val = normalizeThoughtLevel(val)
	}
	jam, err := s.acpMgr.SetConfig(ctx, strings.TrimSpace(p.JamID), cfgID, val)
	if err != nil {
		return nil, &RPCError{Code: "ACP_CONFIG_ERROR", Message: err.Error()}
	}
	return map[string]any{
		"jam":           jam,
		"configOptions": jam.ConfigOptions,
	}, nil
}

func (s *Server) rpcChatSetWorkspace(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID          string    `json:"jamId"`
		WorkspacePath  string    `json:"workspacePath"`
		AdditionalDirs *[]string `json:"additionalDirs"`
		Clear          bool      `json:"clear"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	jamID := strings.TrimSpace(p.JamID)
	jam, ok := s.store.GetJam(jamID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	if strings.TrimSpace(jam.WorktreeID) != "" {
		return nil, &RPCError{Code: "WORKTREE_ACTIVE", Message: "该会话已绑定隔离工作树，无法原地切换仓库目录"}
	}
	if strings.TrimSpace(jam.ReviewTargetWorktreeID) != "" {
		return nil, &RPCError{Code: "WORKTREE_ACTIVE", Message: "该独立审查会话已绑定目标工作树，无法原地切换仓库目录"}
	}

	rawPath := strings.TrimSpace(p.WorkspacePath)
	var updatedJam store.Jam
	var err error

	if p.Clear || rawPath == "" {
		if !p.Clear {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: "工作区目录不能为空"}
		}
		updatedJam, err = s.store.ClearJamWorkspace(jam.ID)
		if err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}
	} else {
		absPath, rpcErr := validateWorkspacePathInput(rawPath)
		if rpcErr != nil {
			return nil, rpcErr
		}

		var addDirs []string
		if p.AdditionalDirs != nil {
			if rpcErr := validateAdditionalDirsInput(*p.AdditionalDirs); rpcErr != nil {
				return nil, rpcErr
			}
			addDirs = make([]string, 0, len(*p.AdditionalDirs))
			addDirs = append(addDirs, (*p.AdditionalDirs)...)
		}

		updatedJam, err = s.store.SetJamWorkspace(jam.ID, absPath, addDirs)
		if err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}
	}

	s.acpMgr.CancelTurn(jam.ID)
	s.acpMgr.InvalidateSession(jam.ID)
	var extraJams []store.Jam
	var extraCards []store.ThreadCard
	if updatedJam.Role == store.RoleCaptain && p.AdditionalDirs != nil {
		for _, cj := range s.store.ListCrewByCaptain(updatedJam.ID) {
			if cj.Status == store.JamStatusArchived || cj.SettledAt != "" {
				continue
			}
			s.acpMgr.CancelTurn(cj.ID)
			s.acpMgr.InvalidateSession(cj.ID)
			extraJams = append(extraJams, cj)
			if cc, ok := s.store.BuildThreadCard(cj.ID); ok {
				extraCards = append(extraCards, cc)
			}
		}
	}
	s.gitCache.invalidateAll()

	var updatedCaps []store.CaptainMeta
	if updatedJam.Role == store.RoleCaptain {
		if capMeta, capOk := s.store.GetCaptain(updatedJam.ID); capOk {
			updatedCaps = append(updatedCaps, capMeta)
		}
	}

	settings := s.store.GetSettings()
	recent := s.store.ListRecentWorkspaces()
	card, _ := s.store.BuildThreadCard(updatedJam.ID)
	jamsPatch := append([]store.Jam{updatedJam}, extraJams...)
	cardsPatch := append([]store.ThreadCard{card}, extraCards...)
	s.BroadcastStatePatch(store.StatePatch{
		Captains:         updatedCaps,
		Jams:             jamsPatch,
		Cards:            cardsPatch,
		Settings:         &settings,
		RecentWorkspaces: recent,
	})

	return map[string]any{
		"jam":              updatedJam,
		"recentWorkspaces": recent,
	}, nil
}

func (s *Server) rpcChatMarkRead(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	if cur, ok := s.store.GetJam(jamID); ok && !cur.Unread {
		return map[string]any{"jam": cur}, nil
	}
	updatedJam, ok := s.store.UpdateJam(jamID, func(j *store.Jam) {
		j.Unread = false
	})
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
	}
	s.acpMgr.emitJamAndCardPatch(updatedJam)
	return map[string]any{"jam": updatedJam}, nil
}

func (s *Server) rpcChatEvents(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		JamID     string `json:"jamId"`
		Limit     int    `json:"limit"`
		BeforeSeq int64  `json:"beforeSeq"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	jamID := strings.TrimSpace(p.JamID)
	if jamID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "jamId 不能为空"}
	}

	limit := p.Limit
	if limit <= 0 {
		limit = 300
	}

	var (
		filtered []store.EventRecord
		hasMore  bool
		err      error
	)
	if p.BeforeSeq <= 0 {
		filtered, err = s.store.GetEvents(jamID, limit+1)
		if err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}
		if len(filtered) > limit {
			hasMore = true
			filtered = filtered[len(filtered)-limit:]
		}
	} else {
		filtered, hasMore, err = s.store.GetEventsBefore(jamID, p.BeforeSeq, limit)
		if err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}
	}
	if filtered == nil {
		filtered = []store.EventRecord{}
	}

	return map[string]any{
		"jamId":   jamID,
		"events":  filtered,
		"hasMore": hasMore,
	}, nil
}

func (s *Server) rpcChatEventsSince(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		SinceSeq  int64  `json:"sinceSeq"`
		Limit     int    `json:"limit"`
		CaptainID string `json:"captainId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	if p.SinceSeq < 0 {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "sinceSeq 不能为负数"}
	}
	events, hasMore, latestSeq := s.store.EventsSincePage(p.SinceSeq, strings.TrimSpace(p.CaptainID), p.Limit)
	if events == nil {
		events = []store.EventRecord{}
	}
	nextSinceSeq := p.SinceSeq
	if hasMore && len(events) > 0 {
		nextSinceSeq = events[len(events)-1].Seq
	} else {
		if latestSeq > nextSinceSeq {
			nextSinceSeq = latestSeq
		}
		if len(events) > 0 && events[len(events)-1].Seq > nextSinceSeq {
			nextSinceSeq = events[len(events)-1].Seq
		}
	}
	return map[string]any{
		"events":       events,
		"hasMore":      hasMore,
		"nextSinceSeq": nextSinceSeq,
		"latestSeq":    latestSeq,
	}, nil
}

// ---------------------------------------------------------------------------
// Task Board
// ---------------------------------------------------------------------------

func (s *Server) rpcTaskList(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		Status    string `json:"status"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	status := strings.TrimSpace(p.Status)
	if status != "" && !store.IsValidTaskStatus(status) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的任务状态筛选值: %q", status)}
	}
	tasks := s.store.ListTasks(strings.TrimSpace(p.CaptainID), status)
	return map[string]any{"tasks": tasks}, nil
}

func (s *Server) rpcTaskCreate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID      string   `json:"captainId"`
		ParentID       string   `json:"parentId"`
		OwnerJamID     string   `json:"ownerJamId"`
		Title          string   `json:"title"`
		Description    string   `json:"description"`
		Status         string   `json:"status"`
		Priority       string   `json:"priority"`
		AssigneeCrewID string   `json:"assigneeCrewId"`
		AssigneeHuman  bool     `json:"assigneeHuman"`
		BlockedBy      []string `json:"blockedBy"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := strings.TrimSpace(p.CaptainID)
	status := strings.TrimSpace(p.Status)
	if status != "" && !store.IsValidTaskStatus(status) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的任务状态: %q", status)}
	}
	priority := strings.TrimSpace(p.Priority)
	if priority != "" && !store.IsValidTaskPriority(priority) {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的任务优先级: %q", priority)}
	}

	parentID := strings.TrimSpace(p.ParentID)
	if parentID != "" {
		if pt, ok := s.resolveTaskForCaptain(captainID, parentID); ok {
			parentID = pt.ID
		}
	}
	assigneeCrewID := strings.TrimSpace(p.AssigneeCrewID)
	if assigneeCrewID != "" {
		if c, ok := s.resolveCrewForCaptain(captainID, assigneeCrewID); ok {
			assigneeCrewID = c.ID
		}
	}
	blockedBy := make([]string, 0, len(p.BlockedBy))
	for _, b := range p.BlockedBy {
		if bt, ok := s.resolveTaskForCaptain(captainID, b); ok {
			blockedBy = append(blockedBy, bt.ID)
		} else if trimmed := strings.TrimSpace(b); trimmed != "" {
			blockedBy = append(blockedBy, trimmed)
		}
	}

	ownerJamID := firstNonEmptyString(p.OwnerJamID, captainID)
	task, err := s.store.CreateTask(store.CreateTaskParams{
		CaptainID:      captainID,
		ParentID:       parentID,
		OwnerJamID:     ownerJamID,
		Title:          strings.TrimSpace(p.Title),
		Description:    strings.TrimSpace(p.Description),
		Status:         status,
		Priority:       priority,
		AssigneeCrewID: assigneeCrewID,
		AssigneeHuman:  p.AssigneeHuman,
		BlockedBy:      blockedBy,
	})
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
	}
	s.BroadcastStatePatch(store.StatePatch{
		Tasks: []store.CaptainTask{task},
	})

	if task.CaptainID != "" {
		s.acpMgr.NotifyTaskEvent(
			task.CaptainID,
			fmt.Sprintf("用户在任务板新建任务 %s（%s，优先级：%s，状态：%s）", task.Code, task.Title, task.Priority, task.Status),
			task.OwnerJamID,
		)
	}
	return map[string]any{"task": task}, nil
}

func (s *Server) rpcTaskUpdate(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		TaskID         string         `json:"taskId"`
		ID             string         `json:"id"`
		Title          *string        `json:"title"`
		Description    *string        `json:"description"`
		Status         *string        `json:"status"`
		Priority       *string        `json:"priority"`
		ParentID       OptionalString `json:"parentId"`
		AssigneeCrewID OptionalString `json:"assigneeCrewId"`
		OwnerJamID     OptionalString `json:"ownerJamId"`
		AssigneeHuman  *bool          `json:"assigneeHuman"`
		BlockedBy      *[]string      `json:"blockedBy"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	taskRef := firstNonEmptyString(p.TaskID, p.ID)
	if taskRef == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "taskId 不能为空"}
	}
	existing, ok := s.resolveTaskForCaptain("", taskRef)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("任务不存在: %s", taskRef)}
	}

	var input store.UpdateTaskInput
	if p.Title != nil {
		trimmed := strings.TrimSpace(*p.Title)
		if trimmed == "" {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: "任务标题不能为空"}
		}
		input.Title = &trimmed
	}
	if p.Description != nil {
		desc := strings.TrimSpace(*p.Description)
		input.Description = &desc
	}
	if p.Status != nil {
		st := strings.TrimSpace(*p.Status)
		if !store.IsValidTaskStatus(st) {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的任务状态: %q", st)}
		}
		input.Status = &st
	}
	if p.Priority != nil {
		pr := strings.TrimSpace(*p.Priority)
		if !store.IsValidTaskPriority(pr) {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的任务优先级: %q", pr)}
		}
		input.Priority = &pr
	}
	if p.ParentID.Set {
		pid := strings.TrimSpace(p.ParentID.Value)
		if p.ParentID.Null || pid == "" {
			input.ClearParentID = true
		} else {
			if pt, ok := s.resolveTaskForCaptain(existing.CaptainID, pid); ok {
				pid = pt.ID
			}
			input.ParentID = &pid
		}
	}
	if p.AssigneeCrewID.Set {
		cid := strings.TrimSpace(p.AssigneeCrewID.Value)
		if p.AssigneeCrewID.Null || cid == "" {
			input.ClearAssigneeCrewID = true
		} else {
			if c, ok := s.resolveCrewForCaptain(existing.CaptainID, cid); ok {
				cid = c.ID
			}
			input.AssigneeCrewID = &cid
		}
	}
	if p.OwnerJamID.Set {
		oid := strings.TrimSpace(p.OwnerJamID.Value)
		if p.OwnerJamID.Null || oid == "" {
			input.ClearOwnerJamID = true
		} else {
			input.OwnerJamID = &oid
		}
	}
	if p.AssigneeHuman != nil {
		input.AssigneeHuman = p.AssigneeHuman
	}
	if p.BlockedBy != nil {
		resolved := make([]string, 0, len(*p.BlockedBy))
		for _, b := range *p.BlockedBy {
			if bt, ok := s.resolveTaskForCaptain(existing.CaptainID, b); ok {
				resolved = append(resolved, bt.ID)
			} else if trimmed := strings.TrimSpace(b); trimmed != "" {
				resolved = append(resolved, trimmed)
			}
		}
		if err := s.store.ValidateTaskDAG(existing.ID, resolved); err != nil {
			return nil, &RPCError{Code: "TASK_CYCLE", Message: fmt.Sprintf("任务依赖存在环路，拒绝更新: %v", err)}
		}
		input.BlockedBy = &resolved
	}

	updated, err := s.store.UpdateTaskWithInput(existing.ID, input)
	if err != nil {
		code := "INVALID_PARAMS"
		if errors.Is(err, store.ErrTaskCycle) {
			code = "TASK_CYCLE"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}

	s.BroadcastStatePatch(store.StatePatch{
		Tasks: []store.CaptainTask{updated},
	})

	var unlocked []store.TaskItem
	if updated.Status == store.TaskStatusDone && existing.Status != store.TaskStatusDone {
		unlocked = s.store.FindUnlockedTasksByDone(updated.CaptainID, updated.ID)
	}

	if updated.CaptainID != "" && (updated.Status != existing.Status || updated.Priority != existing.Priority || updated.AssigneeCrewID != existing.AssigneeCrewID) {
		summary := fmt.Sprintf("用户更新任务 %s（%s）：状态 %s -> %s", updated.Code, updated.Title, existing.Status, updated.Status)
		if len(unlocked) > 0 {
			codes := make([]string, 0, len(unlocked))
			for _, u := range unlocked {
				codes = append(codes, u.Code)
			}
			summary += fmt.Sprintf("；已解锁下游任务：%s", strings.Join(codes, ", "))
		}
		s.acpMgr.NotifyTaskEvent(updated.CaptainID, summary, updated.OwnerJamID)
	}

	res := map[string]any{"task": updated}
	if len(unlocked) > 0 {
		res["unlockedTasks"] = unlocked
	}
	return res, nil
}

func (s *Server) rpcTaskComment(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		TaskID     string `json:"taskId"`
		ID         string `json:"id"`
		AuthorType string `json:"authorType"`
		AuthorID   string `json:"authorId"`
		AuthorName string `json:"authorName"`
		Body       string `json:"body"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	taskRef := firstNonEmptyString(p.TaskID, p.ID)
	existing, ok := s.resolveTaskForCaptain("", taskRef)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("任务不存在: %s", taskRef)}
	}
	authorType := strings.TrimSpace(p.AuthorType)
	if authorType == "" {
		authorType = "user"
	}

	task, err := s.store.AddTaskComment(existing.ID, store.TaskComment{
		AuthorType: authorType,
		AuthorID:   strings.TrimSpace(p.AuthorID),
		AuthorName: strings.TrimSpace(p.AuthorName),
		Body:       strings.TrimSpace(p.Body),
	})
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
	}
	var addedComment *store.TaskComment
	if len(task.Comments) > 0 {
		c := task.Comments[len(task.Comments)-1]
		addedComment = &c
	}
	s.BroadcastStatePatch(store.StatePatch{
		Tasks: []store.CaptainTask{task},
	})

	if authorType == "user" && task.CaptainID != "" {
		s.acpMgr.NotifyTaskEvent(
			task.CaptainID,
			fmt.Sprintf("用户在任务 %s（%s）发表评论：%s", task.Code, task.Title, compactSummary(p.Body, 180)),
			task.OwnerJamID,
		)
	}

	return map[string]any{
		"task":    task,
		"comment": addedComment,
	}, nil
}

func (s *Server) rpcTaskDelete(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		TaskID string `json:"taskId"`
		ID     string `json:"id"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	taskRef := firstNonEmptyString(p.TaskID, p.ID)
	taskID := taskRef
	if existing, ok := s.resolveTaskForCaptain("", taskRef); ok {
		taskID = existing.ID
	}
	deleted, updatedTasks, err := s.store.DeleteTaskDetailed(taskID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	if !deleted {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("任务不存在: %s", taskRef)}
	}
	s.BroadcastStatePatch(store.StatePatch{
		RemovedTaskIDs: []string{taskID},
		Tasks:          updatedTasks,
	})
	return map[string]any{
		"deleted":      true,
		"taskId":       taskID,
		"updatedTasks": updatedTasks,
	}, nil
}

// ---------------------------------------------------------------------------
// Captain Drive
// ---------------------------------------------------------------------------

func (s *Server) rpcDriveList(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := strings.TrimSpace(p.CaptainID)
	driveDir, err := s.store.CaptainDriveDir(captainID)
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
	}
	files, err := s.store.ListDriveFiles(captainID)
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}
	return map[string]any{
		"captainId": captainID,
		"driveDir":  driveDir,
		"files":     files,
	}, nil
}

func (s *Server) rpcDriveRead(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		Path      string `json:"path"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	content, err := s.store.ReadDriveFile(strings.TrimSpace(p.CaptainID), p.Path)
	if err != nil {
		code := "READ_ERROR"
		if errors.Is(err, store.ErrPathEscape) {
			code = "FORBIDDEN"
		} else if errors.Is(err, os.ErrNotExist) {
			code = "NOT_FOUND"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}
	return map[string]any{
		"captainId": strings.TrimSpace(p.CaptainID),
		"path":      normalizeDriveRelPath(p.Path),
		"content":   content,
	}, nil
}

func (s *Server) rpcDriveWrite(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		Path      string `json:"path"`
		Content   string `json:"content"`
		Append    bool   `json:"append"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	captainID := strings.TrimSpace(p.CaptainID)
	info, err := s.store.WriteDriveFileWithOptions(captainID, p.Path, p.Content, p.Append)
	if err != nil {
		code := "WRITE_ERROR"
		if errors.Is(err, store.ErrPathEscape) {
			code = "FORBIDDEN"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}
	s.broadcastDriveChanged(captainID, info.Path)
	return map[string]any{
		"captainId": captainID,
		"file":      info,
	}, nil
}

func (s *Server) rpcSkillsList(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	skills, pstack, err := s.listSkillsCached(p.CaptainID)
	if err != nil {
		code := "INTERNAL_ERROR"
		if errors.Is(err, store.ErrPathEscape) {
			code = "FORBIDDEN"
		} else if errors.Is(err, store.ErrInvalidPath) {
			code = "INVALID_PARAMS"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}
	if skills == nil {
		skills = []store.SkillCatalogItem{}
	}
	return map[string]any{
		"skills": skills,
		"pstack": pstack,
	}, nil
}

func (s *Server) rpcSkillsRead(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		CaptainID string `json:"captainId"`
		Source    string `json:"source"`
		Name      string `json:"name"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	if strings.TrimSpace(p.Source) == "" || strings.TrimSpace(p.Name) == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "source 与 name 不能为空"}
	}
	skill, content, err := s.store.ReadSkillContent(strings.TrimSpace(p.CaptainID), p.Source, p.Name)
	if err != nil {
		code := "READ_ERROR"
		if errors.Is(err, store.ErrPathEscape) {
			code = "FORBIDDEN"
		} else if errors.Is(err, store.ErrInvalidPath) {
			code = "INVALID_PARAMS"
		} else if errors.Is(err, os.ErrNotExist) {
			code = "NOT_FOUND"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}
	return map[string]any{
		"skill":   skill,
		"content": content,
	}, nil
}

// ---------------------------------------------------------------------------
// Pending Asks & Approvals (permission / dispatch_confirm / clarify)
// ---------------------------------------------------------------------------

func resolveClarifyReplyText(existing store.PendingAsk, answer store.AskAnswer) string {
	optID := strings.TrimSpace(answer.OptionID)
	freeText := strings.TrimSpace(firstNonEmptyString(answer.Text, answer.Note))

	optLabel := ""
	if optID != "" {
		for _, opt := range existing.Options {
			if strings.EqualFold(strings.TrimSpace(opt.OptionID), optID) {
				optLabel = firstNonEmptyString(opt.Name, opt.OptionID)
				break
			}
		}
		if optLabel == "" {
			optLabel = optID
		}
	}

	if optLabel != "" && freeText != "" {
		return fmt.Sprintf("选择：%s\n补充说明：%s", optLabel, freeText)
	}
	if optLabel != "" {
		return optLabel
	}
	return freeText
}

func (s *Server) rpcAskRespond(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		AskID  string          `json:"askId"`
		Answer store.AskAnswer `json:"answer"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	askID := strings.TrimSpace(p.AskID)
	existing, ok := s.store.GetAsk(askID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("Ask 不存在: %s", askID)}
	}
	if existing.Status != store.AskStatusLive {
		return nil, &RPCError{Code: "INVALID_STATE", Message: fmt.Sprintf("Ask %s 已处理 (%s)", askID, existing.Status)}
	}

	// Validate clarify reply BEFORE resolving so empty clicks never silently deadlock a clarify ask!
	var clarifyReplyText string
	if existing.Kind == store.AskKindClarify {
		clarifyReplyText = resolveClarifyReplyText(existing, p.Answer)
		if clarifyReplyText == "" {
			return nil, &RPCError{
				Code:    "INVALID_PARAMS",
				Message: "澄清回复不能为空，请选择预设选项或输入回复文本",
			}
		}
	}

	answer := p.Answer
	if existing.Kind == store.AskKindPermission {
		allowGrant := existing.AllowSessionGrant == nil || *existing.AllowSessionGrant
		var normErr error
		_, _, _, answer, normErr = normalizePermissionAnswer(p.Answer, existing.Options, allowGrant)
		if normErr != nil {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: normErr.Error()}
		}
	}

	resolved, err := s.store.ResolveAsk(askID, answer)
	if err != nil {
		code := "INTERNAL_ERROR"
		if errors.Is(err, store.ErrAskNotLive) {
			code = "INVALID_STATE"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}

	resumed := false
	var dispatchedJamIDs []string

	switch existing.Kind {
	case store.AskKindPermission:
		resumed = s.acpMgr.ResolvePermission(askID, answer)
		noRemainingLive := len(s.store.ListAsks(resolved.JamID, store.AskStatusLive)) == 0
		if updatedJam, jamOk := s.store.UpdateJam(resolved.JamID, func(j *store.Jam) {
			if noRemainingLive {
				if resumed {
					j.Status = store.JamStatusWorking
				} else {
					j.Status = store.JamStatusIdle
				}
				j.FinalState = ""
			}
			j.Unread = false
		}); jamOk {
			decision := firstNonEmptyString(answer.Decision, "approve")
			ev, evErr := s.store.AppendEvent(updatedJam.ID, "control", map[string]any{
				"command": "permission_decision",
				"actor":   map[string]any{"type": "user"},
				"detail": map[string]any{
					"askId":    resolved.ID,
					"decision": decision,
					"optionId": answer.OptionID,
					"note":     answer.Note,
				},
			})
			if evErr == nil {
				s.BroadcastEvent(ev)
			}
			card, _ := s.store.BuildThreadCard(updatedJam.ID)
			patch := store.StatePatch{
				Asks:  []store.PendingAsk{resolved},
				Jams:  []store.Jam{updatedJam},
				Cards: []store.ThreadCard{card},
			}
			if noRemainingLive && updatedJam.Role == store.RoleCrew && updatedJam.TaskID != "" {
				if updatedTask, tOk := s.store.UpdateTask(updatedJam.TaskID, func(tk *store.CaptainTask) {
					if tk.Status == store.TaskStatusNeedsYou {
						tk.Status = store.TaskStatusInProgress
					}
				}); tOk {
					patch.Tasks = []store.CaptainTask{updatedTask}
				}
			}
			if updatedJam.Role == store.RoleCrew && updatedJam.CaptainID != "" {
				if cc, cOk := s.store.BuildThreadCard(updatedJam.CaptainID); cOk {
					patch.Cards = append(patch.Cards, cc)
				}
			}
			s.BroadcastStatePatch(patch)
		} else {
			s.BroadcastStatePatch(store.StatePatch{Asks: []store.PendingAsk{resolved}})
		}

	case store.AskKindDispatchConfirm:
		dec := strings.ToLower(strings.TrimSpace(p.Answer.Decision))
		optID := strings.ToLower(strings.TrimSpace(p.Answer.OptionID))
		approved := dec != "deny" && dec != "reject" && optID != "reject" && optID != "deny"

		var cards []store.ThreadCard
		if c, cOk := s.store.BuildThreadCard(resolved.JamID); cOk {
			cards = append(cards, c)
		}
		s.BroadcastStatePatch(store.StatePatch{
			Asks:  []store.PendingAsk{resolved},
			Cards: cards,
		})

		if approved && existing.DispatchPayload != nil && len(existing.DispatchPayload.Tasks) > 0 {
			specs := make([]dispatchTaskSpec, 0, len(existing.DispatchPayload.Tasks))
			for _, t := range existing.DispatchPayload.Tasks {
				specs = append(specs, dispatchTaskSpec{
					Title:           t.Title,
					Brief:           t.Brief,
					Model:           t.Model,
					Role:            t.Role,
					Tier:            t.Tier,
					TierReason:      t.TierReason,
					ThoughtLevel:    t.ThoughtLevel,
					Mode:            t.Mode,
					ExecutionTarget: t.ExecutionTarget,
					Skills:          append([]string(nil), t.Skills...),
					WorkspacePath:   t.WorkspacePath,
					AdditionalDirs:  append([]string(nil), t.AdditionalDirs...),
					UseWorktree:     boolPtr(t.UseWorktree),
					TaskID:          t.TaskID,
				})
			}
			outcome, dispErr := s.dispatchCrewTasks(existing.CaptainID, specs, existing.DispatchPayload.Reason, true)
			if dispErr != nil {
				if errEv, evErr2 := s.store.AppendEvent(resolved.JamID, "error", map[string]any{
					"code":        "DISPATCH_ERROR",
					"message":     "派发确认通过但启动船员失败：" + dispErr.Error(),
					"recoverable": true,
				}); evErr2 == nil {
					s.BroadcastEvent(errEv)
				}
				s.SyncTaskbar()
				return nil, &RPCError{Code: "DISPATCH_ERROR", Message: dispErr.Error()}
			}
			for _, d := range outcome.Dispatched {
				dispatchedJamIDs = append(dispatchedJamIDs, d.JamID)
			}
			resumed = true
		}

		ev, evErr := s.store.AppendEvent(resolved.JamID, "control", map[string]any{
			"command": "dispatch_confirm",
			"actor":   map[string]any{"type": "user"},
			"detail": map[string]any{
				"askId":            resolved.ID,
				"approved":         approved,
				"dispatchedJamIds": dispatchedJamIDs,
				"note":             p.Answer.Note,
			},
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}

	case store.AskKindClarify:
		noRemainingLive := len(s.store.ListAsks(resolved.JamID, store.AskStatusLive)) == 0
		if updatedJam, jamOk := s.store.UpdateJam(resolved.JamID, func(j *store.Jam) {
			if noRemainingLive {
				if j.Status == store.JamStatusWaiting || j.Status == store.JamStatusDone {
					j.Status = store.JamStatusIdle
				}
				if j.FinalState == "pending_user" {
					j.FinalState = ""
				}
			}
			j.Unread = false
		}); jamOk {
			card, _ := s.store.BuildThreadCard(updatedJam.ID)
			patch := store.StatePatch{
				Asks:  []store.PendingAsk{resolved},
				Jams:  []store.Jam{updatedJam},
				Cards: []store.ThreadCard{card},
			}
			if noRemainingLive && updatedJam.Role == store.RoleCrew && updatedJam.TaskID != "" {
				if updatedTask, tOk := s.store.UpdateTask(updatedJam.TaskID, func(tk *store.CaptainTask) {
					if tk.Status == store.TaskStatusNeedsYou {
						tk.Status = store.TaskStatusInProgress
					}
				}); tOk {
					patch.Tasks = []store.CaptainTask{updatedTask}
				}
			}
			// Also rebuild and push parent Captain ThreadCard so CrewNeedsYou clears immediately!
			if updatedJam.Role == store.RoleCrew && updatedJam.CaptainID != "" {
				if cc, cOk := s.store.BuildThreadCard(updatedJam.CaptainID); cOk {
					patch.Cards = append(patch.Cards, cc)
				}
			}
			s.BroadcastStatePatch(patch)
		} else {
			s.BroadcastStatePatch(store.StatePatch{Asks: []store.PendingAsk{resolved}})
		}

		ev, evErr := s.store.AppendEvent(resolved.JamID, "message", map[string]any{
			"actor": map[string]any{"type": "user"},
			"text":  clarifyReplyText,
			"askId": resolved.ID,
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}
		if err := s.acpMgr.EnqueuePrompt(resolved.JamID, PromptRequest{
			Text:     clarifyReplyText,
			Delivery: "queue",
		}); err == nil {
			resumed = true
		}
	}

	s.SyncTaskbar()
	res := map[string]any{
		"ask":     resolved,
		"resumed": resumed,
	}
	if len(dispatchedJamIDs) > 0 {
		res["dispatchedJamIds"] = dispatchedJamIDs
	}
	return res, nil
}

func (s *Server) rpcAskDismiss(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		AskID  string `json:"askId"`
		Reason string `json:"reason"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	askID := strings.TrimSpace(p.AskID)
	dismissed, err := s.store.DismissAsk(askID, p.Reason)
	if err != nil {
		code := "NOT_FOUND"
		if errors.Is(err, store.ErrAskNotLive) {
			code = "INVALID_STATE"
		}
		return nil, &RPCError{Code: code, Message: err.Error()}
	}

	_ = s.acpMgr.DismissPermission(askID)

	noRemainingLive := len(s.store.ListAsks(dismissed.JamID, store.AskStatusLive)) == 0
	if updatedJam, ok := s.store.UpdateJam(dismissed.JamID, func(j *store.Jam) {
		if noRemainingLive {
			if j.Status == store.JamStatusWaiting {
				j.Status = store.JamStatusIdle
				j.FinalState = ""
			} else if j.FinalState == "pending_user" {
				j.FinalState = ""
			}
		}
	}); ok {
		card, _ := s.store.BuildThreadCard(updatedJam.ID)
		patch := store.StatePatch{
			Asks:  []store.PendingAsk{dismissed},
			Jams:  []store.Jam{updatedJam},
			Cards: []store.ThreadCard{card},
		}
		if noRemainingLive && updatedJam.Role == store.RoleCrew && updatedJam.TaskID != "" {
			if updatedTask, tOk := s.store.UpdateTask(updatedJam.TaskID, func(tk *store.CaptainTask) {
				if tk.Status == store.TaskStatusNeedsYou {
					tk.Status = store.TaskStatusInProgress
				}
			}); tOk {
				patch.Tasks = []store.CaptainTask{updatedTask}
			}
		}
		if updatedJam.Role == store.RoleCrew && updatedJam.CaptainID != "" {
			if cc, cOk := s.store.BuildThreadCard(updatedJam.CaptainID); cOk {
				patch.Cards = append(patch.Cards, cc)
			}
		}
		s.BroadcastStatePatch(patch)
	} else {
		s.BroadcastStatePatch(store.StatePatch{
			Asks: []store.PendingAsk{dismissed},
		})
	}
	s.SyncTaskbar()

	return map[string]any{"ask": dismissed}, nil
}

// ---------------------------------------------------------------------------
// Git, Worktree & Workspace Files
// ---------------------------------------------------------------------------

func (s *Server) rpcGitInfo(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path          string `json:"path"`
		Dir           string `json:"dir"`
		WorkspacePath string `json:"workspacePath"`
		JamID         string `json:"jamId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	target := firstNonEmptyString(p.Path, p.Dir, p.WorkspacePath)
	if target == "" && strings.TrimSpace(p.JamID) != "" {
		if jam, ok := s.store.GetJam(strings.TrimSpace(p.JamID)); ok {
			target = jam.WorkspacePath
		}
	}
	if target == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "path 或 jamId 不能为空"}
	}
	info, err := s.gitCache.getRepoInfo(ctx, target)
	if err != nil {
		return nil, &RPCError{Code: "GIT_ERROR", Message: err.Error()}
	}
	return info, nil
}

func (s *Server) rpcGitDiff(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		WorktreeID       string `json:"worktreeId"`
		JamID            string `json:"jamId"`
		Path             string `json:"path"`
		RepoPath         string `json:"repoPath"`
		Dir              string `json:"dir"`
		IgnoreWhitespace bool   `json:"ignoreWhitespace"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	if wtID := strings.TrimSpace(p.WorktreeID); wtID != "" {
		wt, ok := s.store.GetWorktree(wtID)
		if !ok {
			return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
		}
		s.gitCache.invalidateKey(wt.WtPath, wt.RepoRoot)
		diff, err := worktree.Diff(&wt, p.IgnoreWhitespace)
		if err != nil {
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: err.Error()}
		}
		return diff, nil
	}

	targetPath := firstNonEmptyString(p.Path, p.RepoPath, p.Dir)
	if targetPath == "" && strings.TrimSpace(p.JamID) != "" {
		jam, ok := s.store.GetJam(strings.TrimSpace(p.JamID))
		if !ok {
			return nil, &RPCError{Code: "NOT_FOUND", Message: "会话不存在"}
		}
		if jam.WorktreeID != "" {
			if wt, ok := s.store.GetWorktree(jam.WorktreeID); ok && wt.Status == "active" {
				s.gitCache.invalidateKey(wt.WtPath, wt.RepoRoot, jam.WorkspacePath)
				diff, err := worktree.Diff(&wt, p.IgnoreWhitespace)
				if err != nil {
					return nil, &RPCError{Code: "WORKTREE_ERROR", Message: err.Error()}
				}
				return diff, nil
			}
		}
		targetPath = jam.WorkspacePath
	}
	if targetPath == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "必须提供 worktreeId、jamId 或 path"}
	}

	s.gitCache.invalidateKey(targetPath)
	diff, err := worktree.GetRepoDiff(ctx, targetPath, p.IgnoreWhitespace)
	if err != nil {
		return nil, &RPCError{Code: "GIT_ERROR", Message: err.Error()}
	}
	if diff != nil && diff.RepoRoot != "" {
		s.gitCache.invalidateKey(diff.RepoRoot)
	}
	return diff, nil
}

func (s *Server) rpcWorktreeCheckDirty(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		WorktreeID string `json:"worktreeId"`
		JamID      string `json:"jamId"`
		Path       string `json:"path"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}

	target := strings.TrimSpace(p.Path)
	var resolvedWT *store.WorktreeRecord
	if strings.TrimSpace(p.WorktreeID) != "" {
		wt, ok := s.store.GetWorktree(strings.TrimSpace(p.WorktreeID))
		if !ok {
			return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
		}
		wtCopy := wt
		resolvedWT = &wtCopy
		if target == "" {
			target = wt.WtPath
		}
	}
	if strings.TrimSpace(p.JamID) != "" {
		if jam, ok := s.store.GetJam(strings.TrimSpace(p.JamID)); ok {
			if resolvedWT == nil && jam.WorktreeID != "" {
				if wt, wtOk := s.store.GetWorktree(jam.WorktreeID); wtOk {
					wtCopy := wt
					resolvedWT = &wtCopy
					if target == "" {
						target = wt.WtPath
					}
				}
			}
			if target == "" {
				target = jam.WorkspacePath
			}
		}
	}
	if target == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "必须提供 worktreeId、jamId 或 path"}
	}

	dirty, err := s.gitCache.checkDirty(ctx, target)
	if err != nil {
		return nil, &RPCError{Code: "GIT_ERROR", Message: err.Error()}
	}
	if dirty != nil && resolvedWT != nil && resolvedWT.Status == "active" {
		if cnt, cErr := worktree.CountUnmergedCommits(ctx, resolvedWT); cErr != nil {
			dirty.UnmergedCommitsUnknown = true
			dirty.UnmergedCommitsError = cErr.Error()
		} else {
			dirty.UnmergedCommits = cnt
		}
	}
	return dirty, nil
}

func (s *Server) rpcWorktreeReview(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		WorktreeID   string `json:"worktreeId"`
		ReviewKind   string `json:"reviewKind"`
		Model        string `json:"model"`
		ThoughtLevel string `json:"thoughtLevel"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	wtID := strings.TrimSpace(p.WorktreeID)
	if wtID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "worktreeId 不能为空"}
	}
	wt, ok := s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}
	if wt.Status != "active" {
		return nil, &RPCError{Code: "INVALID_STATE", Message: fmt.Sprintf("Worktree %s 当前状态为 %s，无法发起审查", wt.ID, wt.Status)}
	}

	reviewKind := strings.ToLower(strings.TrimSpace(p.ReviewKind))
	switch reviewKind {
	case "thermos", "interrogate", "deslop":
	default:
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的 reviewKind: %q（仅支持 thermos, interrogate, deslop）", p.ReviewKind)}
	}

	origCrew, hasOrigCrew := s.store.GetJam(wt.JamID)
	captainID := strings.TrimSpace(wt.CaptainID)
	if captainID == "" && hasOrigCrew {
		captainID = strings.TrimSpace(origCrew.CaptainID)
	}

	if reviewKind == "deslop" {
		if !hasOrigCrew {
			return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("关联编码船员会话不存在: %s", wt.JamID)}
		}
		if origCrew.Status == store.JamStatusArchived {
			unarchived, uErr := s.store.UnarchiveCrew(origCrew.ID)
			if uErr != nil {
				return nil, &RPCError{Code: "UNARCHIVE_ERROR", Message: fmt.Sprintf("恢复已归档船员失败: %v", uErr)}
			}
			origCrew = unarchived
		} else if origCrew.Status == store.JamStatusDone || origCrew.Status == store.JamStatusError {
			if refreshed, rOk := s.store.UpdateJam(origCrew.ID, func(j *store.Jam) {
				j.Status = store.JamStatusIdle
				j.SettledAt = ""
				j.Unread = false
			}); rOk {
				origCrew = refreshed
			}
		}

		deslopPrompt := fmt.Sprintf(
			"[Worktree 去噪整理 /deslop + /no-comments]\n"+
				"请针对当前隔离 Worktree 分支 `%s`（目录：`%s`）的改动执行一轮去噪整理：\n"+
				"1. 按 `/deslop` 原则清理冗余防御代码、AI 套话、死代码与不必要抽象，保持原有行为 100%% 一致；\n"+
				"2. 按 `/no-comments` 原则移除废话注释（仅保留解释非显而易见设计意图或约束的注释）；\n"+
				"3. 重新运行受影响的编译与单元测试，确认全部通过；\n"+
				"4. 完成后汇报清理摘要与验证结果。",
			wt.Branch, wt.WtPath,
		)

		ev, evErr := s.store.AppendEvent(origCrew.ID, "message", map[string]any{
			"actor":    map[string]any{"type": "user"},
			"text":     deslopPrompt,
			"delivery": "queue",
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}

		var cards []store.ThreadCard
		if c, ok := s.store.BuildThreadCard(origCrew.ID); ok {
			cards = append(cards, c)
		}
		if origCrew.CaptainID != "" {
			if cc, ok := s.store.BuildThreadCard(origCrew.CaptainID); ok {
				cards = append(cards, cc)
			}
		}
		s.BroadcastStatePatch(store.StatePatch{
			Jams:  []store.Jam{origCrew},
			Cards: cards,
		})

		if err := s.acpMgr.EnqueuePrompt(origCrew.ID, PromptRequest{
			Text:     deslopPrompt,
			Delivery: "queue",
		}); err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
		}

		latestJam, _ := s.store.GetJam(origCrew.ID)
		return map[string]any{
			"ok":         true,
			"reviewKind": reviewKind,
			"worktreeId": wt.ID,
			"worktree":   wt,
			"jam":        latestJam,
		}, nil
	}

	// thermos / interrogate: spawn an independent reviewer crew in wt.WtPath without creating a new worktree.
	if captainID == "" {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "无法确定 Worktree 所属船长"}
	}
	if _, activeRev, running := s.isWorktreeReviewActivelyRunning(wt.ID); running {
		return nil, &RPCError{
			Code:    "REVIEW_ALREADY_RUNNING",
			Message: fmt.Sprintf("该 Worktree 已有独立审查船员 %s 正在运行，请等待当前审查完成或先停止该审查员", firstNonEmptyString(activeRev.Code, activeRev.ID)),
		}
	}

	revProfile := s.store.ResolveCrewProfile(captainID, store.CrewRoleReviewer)
	explicitModel := strings.TrimSpace(p.Model)
	explicitThought := normalizeThoughtLevel(p.ThoughtLevel)
	effectiveModel := firstNonEmptyString(explicitModel, revProfile.Model)

	targetLabel := wt.Branch
	if hasOrigCrew && origCrew.Code != "" {
		targetLabel = origCrew.Code
	}
	title := fmt.Sprintf("独立审查(%s) %s", reviewKind, targetLabel)
	baseRef := firstNonEmptyString(wt.BaseBranch, "HEAD")

	var brief strings.Builder
	brief.WriteString(fmt.Sprintf("[独立审查任务 · /%s]\n", reviewKind))
	brief.WriteString(fmt.Sprintf("请以严格只读的独立审查员身份（当前处于 `plan` 只读模式，已禁用 `bash`/`write`/`edit`），审查 Worktree 目录 `%s`（分支 `%s`，基于 `%s`）上的全部代码改动。\n", wt.WtPath, wt.Branch, baseRef))
	if hasOrigCrew && origCrew.Model != "" && effectiveModel == origCrew.Model && explicitModel == "" {
		brief.WriteString("注：当前审查模型配置与原编码船员一致，已为你开启全新独立会话隔离上下文，请保持客观批判视角逐项实证核查。\n")
	}
	brief.WriteString(fmt.Sprintf("要求：\n1. 先加载并严格按照 `/%s` 技能流程审查，严禁修改业务源码；\n", reviewKind))
	brief.WriteString("2. 请优先使用内置只读 MCP 工具 `worktree_diff`（`mcp_crew_worktree_diff`）查看完整变更 Diff，并使用 `git_inspect`（`mcp_crew_git_inspect`，如 `action=\"status\"`/`\"log\"`/`\"diff\"`/`\"show\"`）查看 Git 状态与提交历史，再结合 `read`/`grep`/`find`/`ls`（或 `read_file`）只读文件工具审查受影响代码；\n")
	brief.WriteString("3. 对关键风险、边界条件、并发安全、行为回归逐一取证核验；\n")
	brief.WriteString("4. 审查完成后务必调用 `report_to_captain(state=\"final\", reviewVerdict=\"passed\"|\"issues\", summary=..., reportMarkdown=...)` 回传结构化结论，并在最终正文末尾明确标注 `[VERDICT: PASSED]` 或 `[VERDICT: ISSUES]`。")

	outcome, err := s.dispatchCrewTasks(captainID, []dispatchTaskSpec{{
		Title:                  title,
		Brief:                  brief.String(),
		Role:                   store.CrewRoleReviewer,
		Model:                  explicitModel,
		ThoughtLevel:           explicitThought,
		WorkspacePath:          wt.WtPath,
		UseWorktree:            boolPtr(false),
		Skills:                 []string{reviewKind},
		ReviewKind:             reviewKind,
		ReviewTargetWorktreeID: wt.ID,
	}}, "", true)
	if err != nil {
		if errors.Is(err, errReviewAlreadyRunning) {
			return nil, &RPCError{Code: "REVIEW_ALREADY_RUNNING", Message: err.Error()}
		}
		return nil, &RPCError{Code: "DISPATCH_ERROR", Message: err.Error()}
	}
	if len(outcome.Dispatched) == 0 {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: "未能创建独立审查船员"}
	}

	reviewerID := outcome.Dispatched[0].JamID
	updatedWt, _ := s.store.GetWorktree(wt.ID)

	reviewerJam, _ := s.store.GetJam(reviewerID)
	res := map[string]any{
		"ok":         true,
		"reviewKind": reviewKind,
		"worktreeId": wt.ID,
		"worktree":   updatedWt,
		"jam":        reviewerJam,
	}
	if card, ok := s.store.BuildThreadCard(reviewerID); ok {
		res["card"] = card
	}
	return res, nil
}

func (s *Server) rpcWorktreeMerge(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		WorktreeID        string `json:"worktreeId"`
		Strategy          string `json:"strategy"`
		CommitMessage     string `json:"commitMessage"`
		ArchiveCrew       *bool  `json:"archiveCrew"`
		SettleThread      *bool  `json:"settleThread"`
		ForceBypassReview bool   `json:"forceBypassReview"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	strategy, stratErr := worktree.ValidateMergeStrategy(p.Strategy)
	if stratErr != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: stratErr.Error()}
	}

	wtID := strings.TrimSpace(p.WorktreeID)
	wt, ok := s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}

	// Enforce strict independent review gate before locking/stopping crew or touching Git.
	gateCaptainID := strings.TrimSpace(wt.CaptainID)
	if gateCaptainID == "" && wt.JamID != "" {
		if j, jOk := s.store.GetJam(wt.JamID); jOk {
			gateCaptainID = strings.TrimSpace(j.CaptainID)
		}
	}
	policy := s.store.ResolveWorkflowPolicy(gateCaptainID)
	if policy.ReviewGateMode == store.ReviewGateStrict && wt.ReviewStatus != store.WorktreeReviewPassed && !p.ForceBypassReview {
		reviewStatus := firstNonEmptyString(wt.ReviewStatus, store.WorktreeReviewNone)
		const gateMsg = "严格审查门禁已启用：请先完成独立审查（或确认强行合并）"
		return map[string]any{
			"ok":            false,
			"merged":        false,
			"reviewBlocked": true,
			"reviewStatus":  reviewStatus,
			"error":         gateMsg,
			"message":       gateMsg,
			"worktree":      wt,
		}, nil
	}

	archiveCrew := true
	if p.ArchiveCrew != nil {
		archiveCrew = *p.ArchiveCrew
	} else if p.SettleThread != nil {
		archiveCrew = *p.SettleThread
	}

	releaseOp, lockErr := s.acpMgr.BeginWorktreeLifecycleOp(wt, false)
	if lockErr != nil {
		return nil, &RPCError{Code: "WORKTREE_BUSY", Message: lockErr.Error()}
	}
	defer releaseOp()

	wt, ok = s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}
	if wt.Status != "active" {
		return nil, &RPCError{Code: "WORKTREE_ERROR", Message: fmt.Sprintf("worktree %s 当前状态不可合并（status=%s）", wt.ID, wt.Status)}
	}
	if wt.PendingOp != "" && wt.PendingOp != "merge" {
		return nil, &RPCError{Code: "WORKTREE_BUSY", Message: fmt.Sprintf("worktree %s 正在执行其他生命周期操作（pendingOp=%s），请先完成恢复", wt.ID, wt.PendingOp)}
	}

	var mergeRes *worktree.MergeResult
	recoveredFromPending := false
	if wt.PendingOp == "merge" {
		completed, recSHA, recErr := worktree.VerifyPendingMergeCompleted(ctx, &wt)
		if recErr != nil {
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: recErr.Error()}
		}
		if completed {
			recoveredFromPending = true
			now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			wt.Status = "merged"
			wt.PID = 0
			wt.CleanedAt = now
			mergeRes = &worktree.MergeResult{
				CommitSHA: recSHA,
				Strategy:  firstNonEmptyString(wt.PendingStrategy, strategy),
			}
		}
	}

	if !recoveredFromPending {
		baseHead, branchHead, preErr := worktree.CheckMergeableWithHeads(ctx, &wt)
		if preErr != nil {
			if errors.Is(preErr, worktree.ErrNothingToMerge) {
				return nil, &RPCError{Code: "NOTHING_TO_MERGE", Message: preErr.Error()}
			}
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: preErr.Error()}
		}

		wt.PendingOp = "merge"
		wt.PendingStrategy = strategy
		wt.PendingBaseHead = baseHead
		wt.PendingBranchHead = branchHead
		wt.PendingCommitSHA = ""
		if p1Err := s.store.SaveWorktree(wt); p1Err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("持久化待合并状态失败，已阻止修改 Git 工作树: %v", p1Err)}
		}

		s.acpMgr.ReleaseWorktreeSessions(wt)

		var err error
		mergeRes, err = worktree.MergeWithOptions(ctx, &wt, worktree.MergeOptions{
			Strategy:      strategy,
			CommitMessage: p.CommitMessage,
			OnMergedCommit: func(commitSHA, mergedBranchSHA string) error {
				if commitSHA != "" {
					wt.PendingCommitSHA = commitSHA
				}
				if mergedBranchSHA != "" {
					wt.PendingBranchHead = mergedBranchSHA
				}
				if saveErr := s.store.SaveWorktree(wt); saveErr != nil {
					return saveErr
				}
				if s.onAfterMergeCommitBeforeClean != nil {
					return s.onAfterMergeCommitBeforeClean(wt)
				}
				return nil
			},
		})
		s.gitCache.invalidateAll()
		if err != nil {
			if strings.TrimSpace(wt.PendingCommitSHA) != "" {
				_ = s.store.SaveWorktree(wt)
			} else {
				completedAfterErr, recoveredCommitSHA, _ := worktree.VerifyPendingMergeCompleted(ctx, &wt)
				if completedAfterErr {
					if strings.TrimSpace(recoveredCommitSHA) != "" {
						wt.PendingCommitSHA = recoveredCommitSHA
					}
					_ = s.store.SaveWorktree(wt)
				} else if strings.TrimSpace(wt.PendingCommitSHA) != "" {
					_ = s.store.SaveWorktree(wt)
				} else {
					wt.PendingOp = ""
					wt.PendingStrategy = ""
					wt.PendingBaseHead = ""
					wt.PendingBranchHead = ""
					wt.PendingCommitSHA = ""
					_ = s.store.SaveWorktree(wt)
				}
			}
			var conflictErr *worktree.MergeConflictError
			if errors.As(err, &conflictErr) {
				conflictFiles := conflictErr.ConflictFiles
				if conflictFiles == nil {
					conflictFiles = []string{}
				}
				// Return a structured non-error JSON payload so frontend reliably renders conflict files & Rebase action!
				return map[string]any{
					"ok":            false,
					"merged":        false,
					"conflicted":    true,
					"conflictFiles": conflictFiles,
					"error":         conflictErr.Error(),
					"message":       conflictErr.Error(),
					"branch":        conflictErr.Branch,
					"strategy":      conflictErr.Strategy,
					"worktree":      wt,
				}, nil
			}
			if errors.Is(err, worktree.ErrNothingToMerge) {
				return nil, &RPCError{Code: "NOTHING_TO_MERGE", Message: err.Error()}
			}
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: err.Error()}
		}
	} else {
		s.acpMgr.ReleaseWorktreeSessions(wt)
		s.gitCache.invalidateAll()
	}

	if s.onBeforeCompleteWorktreeSave != nil {
		if hookErr := s.onBeforeCompleteWorktreeSave("merge", wt.ID); hookErr != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("Git 已合入主仓库（commit %s），但保存 Worktree 状态失败: %v", mergeRes.CommitSHA, hookErr)}
		}
	}

	updatedJam, jamOk, saveErr := s.store.CompleteWorktreeLifecycle(wt, archiveCrew)
	if saveErr != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("Git 已合入主仓库（commit %s），但保存 Worktree 状态失败: %v", mergeRes.CommitSHA, saveErr)}
	}
	if refreshedWt, wtFound := s.store.GetWorktree(wt.ID); wtFound {
		wt = refreshedWt
	} else {
		wt.PendingOp = ""
		wt.PendingStrategy = ""
		wt.PendingBaseHead = ""
		wt.PendingBranchHead = ""
		wt.PendingCommitSHA = ""
	}

	var updatedJams []store.Jam
	var cards []store.ThreadCard
	var updatedTasks []store.CaptainTask
	var completedTask *store.CaptainTask
	var unlockedTasks []store.TaskItem
	var captainID string
	var linkedTaskID string
	var crewCode string

	if jamOk {
		captainID = firstNonEmptyString(updatedJam.CaptainID, wt.CaptainID)
		linkedTaskID = strings.TrimSpace(updatedJam.TaskID)
		crewCode = updatedJam.Code

		ev, evErr := s.store.AppendEvent(updatedJam.ID, "notification", map[string]any{
			"key":     "worktree.merged",
			"summary": fmt.Sprintf("分支 %s 已合并到主仓库并清理隔离工作树。", wt.Branch),
			"actor":   map[string]any{"type": "user"},
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}

		// Auto-complete linked task (TSK-N), append merge comment, and detect unlocked downstream tasks!
		if linkedTaskID != "" {
			doneStatus := store.TaskStatusDone
			if tk, tkErr := s.store.UpdateTaskWithInput(linkedTaskID, store.UpdateTaskInput{
				Status: &doneStatus,
			}); tkErr == nil {
				shortSHA := mergeRes.CommitSHA
				if len(shortSHA) > 10 {
					shortSHA = shortSHA[:10]
				}
				commentBody := fmt.Sprintf("关联 Worktree 分支 %s 已合并到主仓库（策略：%s，提交：%s），任务自动标记完成。", wt.Branch, mergeRes.Strategy, shortSHA)
				if commented, cErr := s.store.AddTaskComment(tk.ID, store.TaskComment{
					AuthorType: "system",
					AuthorID:   updatedJam.ID,
					AuthorName: "Worktree Merge",
					Body:       commentBody,
				}); cErr == nil {
					tk = commented
				}
				tkCopy := tk
				completedTask = &tkCopy
				updatedTasks = append(updatedTasks, tk)
				unlockedTasks = s.store.FindUnlockedTasksByDone(captainID, tk.ID)
			}
		}

		if card, ok := s.store.BuildThreadCard(updatedJam.ID); ok {
			cards = append(cards, card)
		}
		if captainID != "" {
			if capCard, ok := s.store.BuildThreadCard(captainID); ok {
				cards = append(cards, capCard)
			}
		}
		updatedJams = append(updatedJams, updatedJam)
	}

	s.BroadcastStatePatch(store.StatePatch{
		Worktrees: []store.WorktreeRecord{wt},
		Jams:      updatedJams,
		Cards:     cards,
		Tasks:     updatedTasks,
	})
	s.SyncTaskbar()

	if captainID != "" {
		mergeSummary := fmt.Sprintf("船员 %s 的隔离分支 %s 已成功合并到主仓库（%s）", firstNonEmptyString(crewCode, wt.JamID), wt.Branch, mergeRes.Strategy)
		if completedTask != nil {
			mergeSummary += fmt.Sprintf("，关联任务 %s 已自动结单", completedTask.Code)
		}
		if len(unlockedTasks) > 0 {
			codes := make([]string, 0, len(unlockedTasks))
			for _, u := range unlockedTasks {
				codes = append(codes, u.Code)
			}
			mergeSummary += fmt.Sprintf("，已解锁下游任务：%s", strings.Join(codes, ", "))
		}
		s.acpMgr.NotifyWorktreeMerged(captainID, wt.JamID, linkedTaskID, mergeSummary)
	}

	conflictFiles := mergeRes.ConflictFiles
	if conflictFiles == nil {
		conflictFiles = []string{}
	}
	res := map[string]any{
		"ok":            true,
		"merged":        true,
		"conflicted":    false,
		"commitSha":     mergeRes.CommitSHA,
		"strategy":      mergeRes.Strategy,
		"conflictFiles": conflictFiles,
		"worktree":      wt,
	}
	if completedTask != nil {
		res["completedTask"] = completedTask
	}
	if len(unlockedTasks) > 0 {
		res["unlockedTasks"] = unlockedTasks
	}
	return res, nil
}

func (s *Server) rpcWorktreeRebase(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		WorktreeID    string   `json:"worktreeId"`
		ConflictFiles []string `json:"conflictFiles"`
		Instructions  string   `json:"instructions"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	wtID := strings.TrimSpace(p.WorktreeID)
	if wtID == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "worktreeId 不能为空"}
	}
	wt, ok := s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}
	if wt.Status != "active" {
		return nil, &RPCError{Code: "INVALID_STATE", Message: fmt.Sprintf("Worktree %s 当前状态为 %s，无法发起 Rebase", wt.ID, wt.Status)}
	}

	jam, ok := s.store.GetJam(wt.JamID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("关联船员会话不存在: %s", wt.JamID)}
	}

	conflictFiles := make([]string, 0, len(p.ConflictFiles))
	for _, f := range p.ConflictFiles {
		if t := strings.TrimSpace(f); t != "" {
			conflictFiles = append(conflictFiles, t)
		}
	}
	if len(conflictFiles) == 0 {
		s.gitCache.invalidateAll()
		if diff, dErr := worktree.Diff(&wt, false); dErr == nil && diff != nil && len(diff.ConflictFiles) > 0 {
			conflictFiles = append(conflictFiles, diff.ConflictFiles...)
		}
	} else {
		s.gitCache.invalidateAll()
	}

	// If crew was archived/settled, unarchive it cleanly first before re-enqueuing prompt.
	if jam.Status == store.JamStatusArchived {
		unarchived, uErr := s.store.UnarchiveCrew(jam.ID)
		if uErr != nil {
			return nil, &RPCError{Code: "UNARCHIVE_ERROR", Message: fmt.Sprintf("恢复已归档船员失败: %v", uErr)}
		}
		jam = unarchived
	} else if jam.Status == store.JamStatusDone || jam.Status == store.JamStatusError {
		if refreshed, rOk := s.store.UpdateJam(jam.ID, func(j *store.Jam) {
			j.Status = store.JamStatusIdle
			j.SettledAt = ""
			j.Unread = false
		}); rOk {
			jam = refreshed
		}
	}

	baseBranch := firstNonEmptyString(wt.BaseBranch, "HEAD")
	var sb strings.Builder
	sb.WriteString("[Worktree 合并冲突自动 Rebase 指引]\n")
	sb.WriteString(fmt.Sprintf("当前隔离分支 `%s` 合并到主分支 `%s` 时检测到冲突，请你直接在当前 Worktree 目录内执行 Rebase 并解决全部冲突：\n", wt.Branch, baseBranch))
	if len(conflictFiles) > 0 {
		sb.WriteString("冲突文件清单：\n")
		for _, f := range conflictFiles {
			sb.WriteString("- ")
			sb.WriteString(f)
			sb.WriteByte('\n')
		}
	}
	sb.WriteString(fmt.Sprintf("步骤建议：\n1. 确保当前 Worktree 改动已暂存或提交；\n2. 执行 `git rebase %s` 并逐一妥善合并冲突文件（同时保留主分支最新变更与本任务改动）；\n3. 运行相关单测/编译确认通过；\n4. 完成后汇报解决摘要以便再次合并。", baseBranch))
	if extra := strings.TrimSpace(p.Instructions); extra != "" {
		sb.WriteString("\n补充要求：\n")
		sb.WriteString(extra)
	}
	rebasePrompt := sb.String()

	ev, evErr := s.store.AppendEvent(jam.ID, "message", map[string]any{
		"actor":    map[string]any{"type": "user"},
		"text":     rebasePrompt,
		"delivery": "queue",
	})
	if evErr == nil {
		s.BroadcastEvent(ev)
	}

	var cards []store.ThreadCard
	if c, ok := s.store.BuildThreadCard(jam.ID); ok {
		cards = append(cards, c)
	}
	if jam.CaptainID != "" {
		if cc, ok := s.store.BuildThreadCard(jam.CaptainID); ok {
			cards = append(cards, cc)
		}
	}
	s.BroadcastStatePatch(store.StatePatch{
		Jams:  []store.Jam{jam},
		Cards: cards,
	})

	if err := s.acpMgr.EnqueuePrompt(jam.ID, PromptRequest{
		Text:     rebasePrompt,
		Delivery: "queue",
	}); err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	latestJam, _ := s.store.GetJam(jam.ID)
	return map[string]any{
		"dispatched":    true,
		"jamId":         jam.ID,
		"worktreeId":    wt.ID,
		"conflictFiles": conflictFiles,
		"jam":           latestJam,
	}, nil
}

func (s *Server) rpcWorktreeDiscard(rawParams json.RawMessage) (any, *RPCError) {
	ctx := context.Background()
	var p struct {
		WorktreeID   string `json:"worktreeId"`
		ArchiveCrew  bool   `json:"archiveCrew"`
		SettleThread bool   `json:"settleThread"`
		OnlyIfClean  bool   `json:"onlyIfClean"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	wtID := strings.TrimSpace(p.WorktreeID)
	wt, ok := s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}

	releaseOp, lockErr := s.acpMgr.BeginWorktreeLifecycleOp(wt, p.OnlyIfClean)
	if lockErr != nil {
		code := "WORKTREE_BUSY"
		if p.OnlyIfClean {
			code = "WORKTREE_DIRTY"
		}
		return nil, &RPCError{Code: code, Message: lockErr.Error()}
	}
	defer releaseOp()

	wt, ok = s.store.GetWorktree(wtID)
	if !ok {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "Worktree 记录不存在"}
	}
	if wt.Status != "active" {
		return nil, &RPCError{Code: "WORKTREE_ERROR", Message: fmt.Sprintf("worktree %s 当前状态不可丢弃（status=%s）", wt.ID, wt.Status)}
	}
	if wt.PendingOp != "" && wt.PendingOp != "discard" {
		return nil, &RPCError{Code: "WORKTREE_BUSY", Message: fmt.Sprintf("worktree %s 正在执行其他生命周期操作（pendingOp=%s），请先完成恢复", wt.ID, wt.PendingOp)}
	}

	recoveredFromPending := false
	if wt.PendingOp == "discard" {
		completed, recErr := worktree.VerifyPendingDiscardCompleted(ctx, &wt)
		if recErr != nil {
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: recErr.Error()}
		}
		if completed {
			recoveredFromPending = true
			now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
			wt.Status = "discarded"
			wt.PID = 0
			wt.CleanedAt = now
		}
	}

	if !recoveredFromPending {
		if p.OnlyIfClean {
			if err := worktree.CheckClean(&wt); err != nil {
				if errors.Is(err, worktree.ErrWorktreeNotClean) {
					return nil, &RPCError{Code: "WORKTREE_DIRTY", Message: err.Error()}
				}
				return nil, &RPCError{Code: "WORKTREE_ERROR", Message: err.Error()}
			}
		}

		wt.PendingOp = "discard"
		wt.PendingStrategy = ""
		wt.PendingBaseHead = ""
		wt.PendingBranchHead = ""
		wt.PendingCommitSHA = ""
		if p1Err := s.store.SaveWorktree(wt); p1Err != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("持久化待丢弃状态失败，已阻止修改 Git 工作树: %v", p1Err)}
		}

		s.acpMgr.ReleaseWorktreeSessions(wt)

		var discardErr error
		if p.OnlyIfClean {
			discardErr = worktree.DiscardIfClean(&wt)
		} else {
			discardErr = worktree.Discard(&wt)
		}
		if discardErr != nil {
			completedAfterErr, _ := worktree.VerifyPendingDiscardCompleted(ctx, &wt)
			if !completedAfterErr && !worktree.IsWorktreePartiallyRemoved(ctx, &wt) {
				wt.PendingOp = ""
				_ = s.store.SaveWorktree(wt)
			}
			if errors.Is(discardErr, worktree.ErrWorktreeNotClean) {
				return nil, &RPCError{Code: "WORKTREE_DIRTY", Message: discardErr.Error()}
			}
			return nil, &RPCError{Code: "WORKTREE_ERROR", Message: discardErr.Error()}
		}
		s.gitCache.invalidateAll()
	} else {
		s.acpMgr.ReleaseWorktreeSessions(wt)
		s.gitCache.invalidateAll()
	}

	if s.onBeforeCompleteWorktreeSave != nil {
		if hookErr := s.onBeforeCompleteWorktreeSave("discard", wt.ID); hookErr != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("Git 工作树已移除，但保存 Worktree 状态失败: %v", hookErr)}
		}
	}

	archiveCrew := p.ArchiveCrew || p.SettleThread
	updatedJam, jamOk, saveErr := s.store.CompleteWorktreeLifecycle(wt, archiveCrew)
	if saveErr != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("Git 工作树已移除，但保存 Worktree 状态失败: %v", saveErr)}
	}
	if refreshedWt, wtFound := s.store.GetWorktree(wt.ID); wtFound {
		wt = refreshedWt
	} else {
		wt.PendingOp = ""
	}

	var updatedJams []store.Jam
	var cards []store.ThreadCard
	if jamOk {
		ev, evErr := s.store.AppendEvent(updatedJam.ID, "notification", map[string]any{
			"key":     "worktree.discarded",
			"summary": fmt.Sprintf("已丢弃并清理分支 %s 的隔离工作树。", wt.Branch),
			"actor":   map[string]any{"type": "user"},
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}
		if card, ok := s.store.BuildThreadCard(updatedJam.ID); ok {
			cards = append(cards, card)
		}
		if updatedJam.CaptainID != "" {
			if capCard, ok := s.store.BuildThreadCard(updatedJam.CaptainID); ok {
				cards = append(cards, capCard)
			}
		}
		updatedJams = append(updatedJams, updatedJam)
	}

	s.BroadcastStatePatch(store.StatePatch{
		RemovedWorktreeIDs: []string{wt.ID},
		Jams:               updatedJams,
		Cards:              cards,
	})
	s.SyncTaskbar()

	return map[string]any{
		"discarded": true,
		"worktree":  wt,
	}, nil
}

func (s *Server) rpcWorkspaceListFiles(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path          string `json:"path"`
		Dir           string `json:"dir"`
		WorkspacePath string `json:"workspacePath"`
		JamID         string `json:"jamId"`
		Query         string `json:"query"`
		Limit         int    `json:"limit"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	target := firstNonEmptyString(p.Path, p.Dir, p.WorkspacePath)
	if target == "" && strings.TrimSpace(p.JamID) != "" {
		if jam, ok := s.store.GetJam(strings.TrimSpace(p.JamID)); ok {
			target = jam.WorkspacePath
		}
	}
	if strings.TrimSpace(target) == "" {
		return map[string]any{
			"root":      "",
			"files":     []WorkspaceFileEntry{},
			"truncated": false,
		}, nil
	}
	if isInsideRemoteSecretsDir(s.store, target) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "拒绝遍历远程密钥与设备凭证目录"}
	}
	if isRemoteSession(ctx) && !isPathAllowedForRemoteWorkspaceList(s.store, target) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "远程连接仅允许列出已注册工作区或船长 Drive 内的文件"}
	}
	root, files, truncated, rpcErr := listWorkspaceFiles(target, p.Query, p.Limit)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return map[string]any{
		"root":      root,
		"files":     files,
		"truncated": truncated,
	}, nil
}

// ---------------------------------------------------------------------------
// Settings & Desktop Native Shell
// ---------------------------------------------------------------------------

func stableCustomModelShortID(protocol, baseURL, modelID string) string {
	sum := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(protocol)) + "|" + strings.TrimRight(strings.TrimSpace(baseURL), "/") + "|" + strings.TrimSpace(modelID)))
	return "cm_" + hex.EncodeToString(sum[:4])
}

func validateAndNormalizeCustomModels(in []store.CustomModelConfig) ([]store.CustomModelConfig, *RPCError) {
	out := make([]store.CustomModelConfig, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, raw := range in {
		protocol := strings.ToLower(strings.TrimSpace(raw.Protocol))
		if !store.IsValidCustomProtocol(protocol) {
			return nil, &RPCError{
				Code:    "INVALID_PARAMS",
				Message: fmt.Sprintf("第 %d 个自定义模型协议无效: %q（仅支持 openai 或 anthropic）", i+1, raw.Protocol),
			}
		}
		baseURL := strings.TrimSpace(raw.BaseURL)
		if baseURL == "" {
			return nil, &RPCError{
				Code:    "INVALID_PARAMS",
				Message: fmt.Sprintf("第 %d 个自定义模型接口地址 baseUrl 不能为空", i+1),
			}
		}
		lowURL := strings.ToLower(baseURL)
		if !strings.HasPrefix(lowURL, "http://") && !strings.HasPrefix(lowURL, "https://") {
			return nil, &RPCError{
				Code:    "INVALID_PARAMS",
				Message: fmt.Sprintf("第 %d 个自定义模型接口地址 baseUrl 必须以 http:// 或 https:// 开头: %s", i+1, baseURL),
			}
		}
		modelID := strings.TrimSpace(raw.ModelID)
		if modelID == "" {
			return nil, &RPCError{
				Code:    "INVALID_PARAMS",
				Message: fmt.Sprintf("第 %d 个自定义模型标识 modelId 不能为空", i+1),
			}
		}

		id := strings.TrimSpace(raw.ID)
		id = strings.TrimSpace(strings.TrimPrefix(id, store.CustomModelPrefix))
		autoGenerated := false
		if id == "" {
			id = stableCustomModelShortID(protocol, baseURL, modelID)
			autoGenerated = true
		}
		if seen[id] {
			if !autoGenerated {
				return nil, &RPCError{
					Code:    "INVALID_PARAMS",
					Message: fmt.Sprintf("自定义模型 ID 重复: %s", id),
				}
			}
			base := id
			for suffix := 2; ; suffix++ {
				cand := fmt.Sprintf("%s_%d", base, suffix)
				if !seen[cand] {
					id = cand
					break
				}
			}
		}
		seen[id] = true

		name := strings.TrimSpace(raw.Name)
		if name == "" {
			name = modelID
		}
		ctxWin := raw.ContextWindow
		if ctxWin < 0 {
			ctxWin = 0
		}

		out = append(out, store.CustomModelConfig{
			ID:               id,
			Name:             name,
			Protocol:         protocol,
			BaseURL:          baseURL,
			APIKey:           strings.TrimSpace(raw.APIKey),
			HasAPIKey:        false,
			APIKeyHint:       "",
			ModelID:          modelID,
			ContextWindow:    ctxWin,
			SupportsThinking: raw.SupportsThinking,
			Enabled:          raw.Enabled,
		})
	}
	return out, nil
}

func (s *Server) rpcSettingsUpdate(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var wrapper struct {
		Settings json.RawMessage `json:"settings"`
	}
	if err := decodeParams(rawParams, &wrapper); err != nil {
		return nil, err
	}

	patchBytes := wrapper.Settings
	if len(strings.TrimSpace(string(patchBytes))) == 0 {
		patchBytes = rawParams
	}

	var patch map[string]json.RawMessage
	if len(strings.TrimSpace(string(patchBytes))) > 0 {
		if err := json.Unmarshal(patchBytes, &patch); err != nil {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("无效设置参数: %v", err)}
		}
	}

	// Pre-validate structured nested settings blocks so invalid payloads fail cleanly before mutating store.
	var parsedCrewDefaults *store.CrewDefaultsConfig
	hasCrewDefaults := false
	if rawCD, ok := patch["crewDefaults"]; ok {
		hasCrewDefaults = true
		trimmed := bytes.TrimSpace(rawCD)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var cfg store.CrewDefaultsConfig
			if err := json.Unmarshal(trimmed, &cfg); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("crewDefaults 参数解析失败: %v", err)}
			}
			normalizeCrewDefaultsThoughtLevels(&cfg)
			parsedCrewDefaults = &cfg
		}
		delete(patch, "crewDefaults")
	}

	var parsedRemoteSSH *store.RemoteSSHNodeConfig
	hasRemoteSSH := false
	if rawSSH, ok := patch["remoteSsh"]; ok {
		hasRemoteSSH = true
		trimmed := bytes.TrimSpace(rawSSH)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var cfg store.RemoteSSHNodeConfig
			if err := json.Unmarshal(trimmed, &cfg); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("remoteSsh 参数解析失败: %v", err)}
			}
			parsedRemoteSSH = &cfg
		}
		delete(patch, "remoteSsh")
	}

	var parsedWorkflowPolicy *store.WorkflowPolicy
	hasWorkflowPolicy := false
	if rawWP, ok := patch["workflowPolicy"]; ok {
		hasWorkflowPolicy = true
		trimmed := bytes.TrimSpace(rawWP)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var wp store.WorkflowPolicy
			if err := json.Unmarshal(trimmed, &wp); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("workflowPolicy 参数解析失败: %v", err)}
			}
			if mode := strings.ToLower(strings.TrimSpace(wp.ReviewGateMode)); mode != "" {
				if !store.IsValidReviewGateMode(mode) {
					return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的审查门禁模式: %q（可选值：off, recommend, strict）", wp.ReviewGateMode)}
				}
				wp.ReviewGateMode = mode
			}
			parsedWorkflowPolicy = &wp
		}
		delete(patch, "workflowPolicy")
	}

	var parsedOrchestratorConfig *store.OrchestratorConfig
	hasOrchestratorConfig := false
	if rawOrch, ok := patch["orchestratorConfig"]; ok {
		hasOrchestratorConfig = true
		trimmed := bytes.TrimSpace(rawOrch)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var cfg store.OrchestratorConfig
			if err := json.Unmarshal(trimmed, &cfg); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("orchestratorConfig 参数解析失败: %v", err)}
			}
			parsedOrchestratorConfig = NormalizeOrchestratorConfig(&cfg, s.store.Models())
		}
		delete(patch, "orchestratorConfig")
	}

	prev := s.store.GetSettings()

	var parsedCustomModels []store.CustomModelConfig
	hasCustomModels := false
	if rawCM, ok := patch["customModels"]; ok {
		hasCustomModels = true
		trimmed := bytes.TrimSpace(rawCM)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			type customModelUpdateInput struct {
				store.CustomModelConfig
				ClearAPIKey bool `json:"clearApiKey"`
			}
			var rawList []customModelUpdateInput
			if err := json.Unmarshal(trimmed, &rawList); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("customModels 参数解析失败: %v", err)}
			}
			prevKeysByID := make(map[string]string, len(prev.CustomModels))
			for _, oldCM := range prev.CustomModels {
				prevKeysByID[strings.TrimSpace(oldCM.ID)] = oldCM.APIKey
			}
			list := make([]store.CustomModelConfig, len(rawList))
			remoteCaller := isRemoteSession(ctx)
			for i, item := range rawList {
				cm := item.CustomModelConfig
				if remoteCaller && strings.TrimSpace(cm.APIKey) == "" && !item.ClearAPIKey {
					lookupID := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(cm.ID), store.CustomModelPrefix))
					if oldKey, exists := prevKeysByID[lookupID]; exists && oldKey != "" {
						cm.APIKey = oldKey
					}
				}
				list[i] = cm
			}
			validated, vErr := validateAndNormalizeCustomModels(list)
			if vErr != nil {
				return nil, vErr
			}
			parsedCustomModels = validated
		} else {
			parsedCustomModels = []store.CustomModelConfig{}
		}
		delete(patch, "customModels")
	}

	var parsedMaxConcurrentCrew *int
	if rawMaxCrew, ok := patch["maxConcurrentCrew"]; ok {
		trimmed := bytes.TrimSpace(rawMaxCrew)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var n int
			if err := json.Unmarshal(trimmed, &n); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("maxConcurrentCrew 参数解析失败: %v", err)}
			}
			if n < 1 || n > store.MaxConcurrentCrewLimit {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("maxConcurrentCrew 必须在 1..%d 之间", store.MaxConcurrentCrewLimit)}
			}
			parsedMaxConcurrentCrew = &n
		}
		delete(patch, "maxConcurrentCrew")
	}

	var parsedSidebarPrefs *store.SidebarViewPrefs
	hasSidebarPrefs := false
	if rawSP, ok := patch["sidebarPrefs"]; ok {
		hasSidebarPrefs = true
		trimmed := bytes.TrimSpace(rawSP)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var cfg store.SidebarViewPrefs
			if prev.SidebarPrefs != nil {
				cfg = *prev.SidebarPrefs
				cfg.CollapsedCaptainIds = append([]string(nil), prev.SidebarPrefs.CollapsedCaptainIds...)
			}
			if err := json.Unmarshal(trimmed, &cfg); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("sidebarPrefs 参数解析失败: %v", err)}
			}
			if cfg.Mode != "" && !store.IsValidSidebarViewMode(strings.ToLower(strings.TrimSpace(cfg.Mode))) {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的 sidebarPrefs.mode: %q", cfg.Mode)}
			}
			if cfg.Density != "" && !store.IsValidSidebarDensity(strings.ToLower(strings.TrimSpace(cfg.Density))) {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的 sidebarPrefs.density: %q", cfg.Density)}
			}
			if cfg.SortBy != "" && !store.IsValidCaptainSortBy(strings.ToLower(strings.TrimSpace(cfg.SortBy))) {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的 sidebarPrefs.sortBy: %q", cfg.SortBy)}
			}
			if cfg.GroupBy != "" && !store.IsValidCaptainGroupBy(strings.ToLower(strings.TrimSpace(cfg.GroupBy))) {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("非法的 sidebarPrefs.groupBy: %q", cfg.GroupBy)}
			}
			if cfg.WidthPx < 0 {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: "sidebarPrefs.widthPx 不能为负数"}
			}
			parsedSidebarPrefs = &cfg
		}
		delete(patch, "sidebarPrefs")
	}

	var hasWorktreeBaseDir bool
	var parsedWorktreeBaseDir string
	if rawWBD, ok := patch["worktreeBaseDir"]; ok {
		hasWorktreeBaseDir = true
		trimmed := bytes.TrimSpace(rawWBD)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var str string
			if err := json.Unmarshal(trimmed, &str); err != nil {
				return nil, &RPCError{Code: "INVALID_PARAMS", Message: fmt.Sprintf("worktreeBaseDir 参数解析失败: %v", err)}
			}
			cleaned := strings.TrimSpace(str)
			if cleaned != "" {
				abs, absErr := filepath.Abs(cleaned)
				if absErr != nil {
					return nil, &RPCError{Code: "INVALID_WORKSPACE", Message: "worktreeBaseDir 路径无效"}
				}
				abs = filepath.Clean(abs)
				if err := store.ValidateWorkspaceDir(abs); err != nil {
					return nil, &RPCError{Code: "FORBIDDEN", Message: err.Error()}
				}
				parsedWorktreeBaseDir = abs
			}
		}
		delete(patch, "worktreeBaseDir")
	}

	if hasOrchestratorConfig {
		settingsPath, pathErr := ResolveAntigravitySettingsPath()
		if pathErr != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("解析 Antigravity CLI 配置路径失败: %v", pathErr)}
		}
		if writeErr := WriteAntigravityOrchestratorConfig(settingsPath, parsedOrchestratorConfig, s.store.Models()); writeErr != nil {
			return nil, &RPCError{Code: "INTERNAL_ERROR", Message: fmt.Sprintf("写入 Antigravity CLI Orchestrator 配置失败: %v", writeErr)}
		}
	}

	updated, err := s.store.UpdateSettings(func(st *store.AppSettings) {
		if len(patch) > 0 {
			if mergedBytes, err := json.Marshal(patch); err == nil {
				_ = json.Unmarshal(mergedBytes, st)
			}
		}
		if hasWorktreeBaseDir {
			st.WorktreeBaseDir = parsedWorktreeBaseDir
		}
		if hasOrchestratorConfig {
			st.OrchestratorConfig = parsedOrchestratorConfig
		}
		if hasCrewDefaults {
			st.CrewDefaults = parsedCrewDefaults
		}
		if hasRemoteSSH {
			st.RemoteSSH = parsedRemoteSSH
		}
		if hasWorkflowPolicy {
			st.WorkflowPolicy = parsedWorkflowPolicy
		}
		if hasCustomModels {
			st.CustomModels = parsedCustomModels
		}
		if parsedMaxConcurrentCrew != nil {
			st.MaxConcurrentCrew = *parsedMaxConcurrentCrew
		}
		if hasSidebarPrefs {
			st.SidebarPrefs = parsedSidebarPrefs
		}
		st.DefaultThoughtLevel = normalizeThoughtLevel(st.DefaultThoughtLevel)
		normalizeCrewDefaultsThoughtLevels(st.CrewDefaults)
	})
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	// If custom model definitions changed (modified/disabled/removed), invalidate affected live Pi sessions.
	if hasCustomModels {
		nextByID := make(map[string]store.CustomModelConfig, len(updated.CustomModels))
		for _, cm := range updated.CustomModels {
			nextByID[cm.ID] = cm
		}
		for _, oldCM := range prev.CustomModels {
			newCM, exists := nextByID[oldCM.ID]
			if !exists || newCM != oldCM {
				s.acpMgr.InvalidateSessionsForEngine(store.FormatCustomModelID(oldCM.ID))
			}
		}
		if !s.hasCustomFactory {
			s.acpMgr.WarmPiHostIfNeeded()
		}
	}

	if updated.AcpSandbox != prev.AcpSandbox || updated.AcpDisableTelemetry != prev.AcpDisableTelemetry {
		s.acpMgr.InvalidateSessionsForEngine("official")
	} else if hasOrchestratorConfig {
		s.acpMgr.InvalidateIdleOfficialSessions()
	}

	// Synchronize native MyGo theme immediately when themePreference changes.
	if updated.ThemePreference != prev.ThemePreference && s.applyTheme != nil {
		s.applyTheme(updated.ThemePreference)
	}

	rtStatus := s.acpMgr.CurrentRuntimeStatus()
	if updated.AntigravityBinPath != prev.AntigravityBinPath {
		rtStatus, _ = s.acpMgr.ProbeRuntime(ctx, false)
	}
	s.skillsCache.invalidateAll()
	recent := s.store.ListRecentWorkspaces()

	s.BroadcastStatePatch(store.StatePatch{
		Settings:         &updated,
		RuntimeStatus:    &rtStatus,
		RecentWorkspaces: recent,
	})
	if isRemoteSession(ctx) {
		return store.SanitizeAppSettingsForRemote(updated), nil
	}
	return updated, nil
}

func (s *Server) rpcDesktopSetTheme(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Theme           string `json:"theme"`
		ThemePreference string `json:"themePreference"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	pref := strings.ToLower(strings.TrimSpace(firstNonEmptyString(p.Theme, p.ThemePreference)))
	switch pref {
	case "light", "dark", "system":
	default:
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "theme 仅支持 light、dark 或 system"}
	}

	updated, err := s.store.UpdateSettings(func(st *store.AppSettings) {
		st.ThemePreference = pref
	})
	if err != nil {
		return nil, &RPCError{Code: "INTERNAL_ERROR", Message: err.Error()}
	}

	applied := false
	if s.applyTheme != nil {
		s.applyTheme(pref)
		applied = true
	}

	s.BroadcastStatePatch(store.StatePatch{
		Settings: &updated,
	})
	return map[string]any{
		"theme":   pref,
		"applied": applied,
	}, nil
}

func resolveSafeDialogDefaultPath(raw string) string {
	defPath := strings.TrimSpace(raw)
	if defPath != "" {
		if info, err := os.Stat(defPath); err != nil || !info.IsDir() || store.ValidateWorkspaceDir(defPath) != nil {
			defPath = ""
		}
	}
	if defPath == "" {
		home, _ := os.UserHomeDir()
		home = strings.TrimSpace(home)
		var candidates []string
		if home != "" {
			if runtime.GOOS == "windows" {
				if sysDrive := strings.TrimSpace(os.Getenv("SystemDrive")); sysDrive != "" {
					candidates = append(candidates, filepath.Join(sysDrive+"\\", "AI"))
				} else {
					candidates = append(candidates, `C:\AI`)
				}
			}
			candidates = append(candidates,
				filepath.Join(home, "Projects"),
				filepath.Join(home, "Code"),
				filepath.Join(home, "Workspace"),
				filepath.Join(home, "Documents"),
				filepath.Join(home, "Desktop"),
			)
		}
		for _, cand := range candidates {
			if store.ValidateWorkspaceDir(cand) == nil {
				if info, err := os.Stat(cand); err == nil && info.IsDir() {
					return filepath.Clean(cand)
				}
			}
		}
		if home != "" && !store.IsRestrictedSystemDir(home) {
			defPath = home
		}
	}
	return defPath
}

func (s *Server) rpcDesktopPickFolder(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if isRemoteSession(ctx) {
		return nil, &RPCError{Code: "REMOTE_UNSUPPORTED", Message: "远程设备不支持打开电脑本机文件夹弹窗，请改用远程目录浏览"}
	}
	var p struct {
		DefaultPath string `json:"defaultPath"`
		Title       string `json:"title"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	if s.pickFolder == nil {
		return nil, &RPCError{Code: "DESKTOP_UNAVAILABLE", Message: "当前环境不支持原生文件夹选择对话框，请直接输入或粘贴本地项目路径"}
	}

	rawDefault := strings.TrimSpace(p.DefaultPath)
	if rawDefault == "" && s.store != nil {
		if recent := s.store.ListRecentWorkspaces(); len(recent) > 0 {
			parent := filepath.Dir(recent[0].Path)
			if parent != "" && store.ValidateWorkspaceDir(parent) == nil {
				if info, err := os.Stat(parent); err == nil && info.IsDir() {
					rawDefault = parent
				}
			}
		}
	}
	defPath := resolveSafeDialogDefaultPath(rawDefault)
	title := strings.TrimSpace(p.Title)
	if title == "" {
		title = "选择本机项目文件夹"
	}

	chosen, canceled, err := s.pickFolder(defPath, title)
	if err != nil {
		return nil, &RPCError{Code: "DESKTOP_DIALOG_ERROR", Message: err.Error()}
	}
	if canceled || strings.TrimSpace(chosen) == "" {
		return map[string]any{"canceled": true}, nil
	}
	if err := store.ValidateWorkspaceDir(chosen); err != nil {
		return nil, &RPCError{Code: "FORBIDDEN", Message: err.Error()}
	}
	return map[string]any{
		"path":     chosen,
		"canceled": false,
	}, nil
}

func (s *Server) rpcDesktopPickFile(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if isRemoteSession(ctx) {
		return nil, &RPCError{Code: "REMOTE_UNSUPPORTED", Message: "远程设备不支持打开电脑本机文件弹窗"}
	}
	var p struct {
		DefaultPath string   `json:"defaultPath"`
		Title       string   `json:"title"`
		Extensions  []string `json:"extensions"`
		Filters     []struct {
			Name       string   `json:"name"`
			Extensions []string `json:"extensions"`
		} `json:"filters"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	if s.pickFile == nil {
		return map[string]any{"canceled": true}, nil
	}

	exts := make([]string, 0, len(p.Extensions))
	exts = append(exts, p.Extensions...)
	for _, f := range p.Filters {
		exts = append(exts, f.Extensions...)
	}

	defPath := resolveSafeDialogDefaultPath(p.DefaultPath)
	title := strings.TrimSpace(p.Title)
	if title == "" {
		title = "选择图片文件"
	}

	chosen, canceled, err := s.pickFile(defPath, title, exts)
	if err != nil {
		return nil, &RPCError{Code: "DESKTOP_DIALOG_ERROR", Message: err.Error()}
	}
	if canceled || strings.TrimSpace(chosen) == "" {
		return map[string]any{"canceled": true}, nil
	}
	if store.IsRestrictedSystemDir(chosen) || store.IsRestrictedSystemDir(filepath.Dir(chosen)) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: fmt.Sprintf("禁止选择受限系统目录中的文件: %s", chosen)}
	}
	return map[string]any{
		"path":     chosen,
		"canceled": false,
	}, nil
}

func (s *Server) rpcDesktopSaveAvatar(rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Data      string `json:"data"`
		DataURL   string `json:"dataUrl"`
		MimeType  string `json:"mimeType"`
		CaptainID string `json:"captainId"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	payload := p.Data
	if strings.TrimSpace(payload) == "" {
		payload = p.DataURL
	}
	res, rpcErr := s.saveAvatarAsset(payload, p.MimeType)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return res, nil
}

func execLocalDesktopOpen(ctx context.Context, target, remoteMsg string, overrideFn, defaultFn func(string) error) (any, *RPCError) {
	if isRemoteSession(ctx) {
		return nil, &RPCError{Code: "REMOTE_UNSUPPORTED", Message: remoteMsg}
	}
	fn := defaultFn
	if overrideFn != nil {
		fn = overrideFn
	}
	if err := fn(target); err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
	}
	return map[string]any{"opened": true}, nil
}

func (s *Server) rpcDesktopOpenExternal(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		URL string `json:"url"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	return execLocalDesktopOpen(ctx, p.URL, "远程设备不支持直接在电脑端打开外部链接", s.openExternal, OpenExternalURL)
}

func (s *Server) rpcDesktopOpenPath(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	return execLocalDesktopOpen(ctx, p.Path, "远程设备不支持在电脑端直接打开本地文件", s.openPath, OpenLocalPath)
}

func (s *Server) rpcDesktopShowInFolder(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path string `json:"path"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	return execLocalDesktopOpen(ctx, p.Path, "远程设备不支持在电脑资源管理器中定位文件", s.showItemInFolder, ShowItemInFolder)
}

func (s *Server) rpcDesktopReadFilePreview(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	var p struct {
		Path     string `json:"path"`
		URI      string `json:"uri"`
		MaxBytes int    `json:"maxBytes"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	target := firstNonEmptyString(p.Path, p.URI)
	res, rpcErr := readFilePreviewForSession(ctx, s.store, target, p.MaxBytes)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return res, nil
}

func (s *Server) rpcDesktopInspectPaths(ctx context.Context, rawParams json.RawMessage) (any, *RPCError) {
	if isRemoteSession(ctx) {
		return nil, &RPCError{Code: "REMOTE_UNSUPPORTED", Message: "远程设备不支持查询本机文件类型"}
	}
	var p struct {
		Paths []string `json:"paths"`
	}
	if err := decodeParams(rawParams, &p); err != nil {
		return nil, err
	}
	type inspectItem struct {
		Path   string `json:"path"`
		Exists bool   `json:"exists"`
		IsDir  bool   `json:"isDir"`
		IsFile bool   `json:"isFile"`
		Size   int64  `json:"size"`
	}
	items := make([]inspectItem, 0, len(p.Paths))
	for _, raw := range p.Paths {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
			items = append(items, inspectItem{Path: raw})
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			items = append(items, inspectItem{Path: trimmed})
			continue
		}
		abs = filepath.Clean(abs)
		info, statErr := os.Stat(abs)
		if statErr != nil {
			items = append(items, inspectItem{Path: abs})
			continue
		}
		items = append(items, inspectItem{
			Path:   abs,
			Exists: true,
			IsDir:  info.IsDir(),
			IsFile: !info.IsDir(),
			Size:   info.Size(),
		})
	}
	return map[string]any{
		"items": items,
	}, nil
}
