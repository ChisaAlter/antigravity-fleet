package server

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
)

func TestEvaluatePermissionPolicyFourModes(t *testing.T) {
	wsDir := t.TempDir()
	addDir := t.TempDir()
	outsideDir := t.TempDir()
	capJam := store.Jam{
		ID:             "jam_cap",
		Role:           store.RoleCaptain,
		WorkspacePath:  wsDir,
		AdditionalDirs: []string{addDir},
	}

	tests := []struct {
		name     string
		input    PermissionEvalInput
		expected PermissionDecisionKind
	}{
		{
			name: "auto_allows_command_and_external_mcp",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "auto",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "accept_edits_allows_read_and_in_workspace_edit_prompts_command",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				TargetPaths:   []string{filepath.Join(wsDir, "src", "main.go")},
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "accept_edits_allows_edit_in_additional_dir",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				TargetPaths:   []string{filepath.Join(addDir, "shared.txt")},
				ToolCall:      acp.PermissionToolCall{Name: "write_file", Kind: "write"},
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "accept_edits_prompts_edit_without_target_path",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "accept_edits_prompts_edit_outside_workspace",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				TargetPaths:   []string{filepath.Join(outsideDir, "secret.txt")},
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "accept_edits_prompts_edit_parent_traversal",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				TargetPaths:   []string{filepath.Join("..", "escape.txt")},
				ToolCall:      acp.PermissionToolCall{Name: "write_file", Kind: "write"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "accept_edits_prompts_remote_edit",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ExecCwd:       wsDir,
				TargetPaths:   []string{"src/main.go"},
				IsRemote:      true,
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "default_prompts_remote_readonly_shell",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				Command:       "git status",
				IsRemote:      true,
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "default_prompts_shell_missing_tool_cwd",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				Command:       "git status",
				ExecCwd:       wsDir,
				ToolCwd:       filepath.Join(outsideDir, "does-not-exist"),
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "accept_edits_prompts_run_command",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "accept_edits_prompts_external_mcp",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "accept-edits",
				ToolCall:      acp.PermissionToolCall{Name: "mcp_github_list_issues"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "default_allows_read_only_tools_and_readonly_shell_commands",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				ToolCall:      acp.PermissionToolCall{Name: "read_file", Kind: "read"},
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "default_allows_git_worktree_list_and_status",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
				Command:       `git -C C:\AI\WhaleIsle-MyGo worktree list`,
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "default_prompts_mutating_edit_and_shell_and_compound",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "default_prompts_shell_pipeline_injection",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
				Command:       `git status && rm -rf /`,
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "default_prompts_git_c_override_and_worktree_add",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "default",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
				Command:       `git worktree add ../wt`,
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "plan_allows_read_only_and_readonly_git_worktree_list",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "plan",
				ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
				Command:       `git -C C:\AI\WhaleIsle-MyGo worktree list`,
			},
			expected: PermissionDecisionAutoAllow,
		},
		{
			name: "plan_prompts_edit_file",
			input: PermissionEvalInput{
				Jam:           capJam,
				EffectiveMode: "plan",
				ToolCall:      acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			expected: PermissionDecisionPrompt,
		},
		{
			name: "session_tool_grant_overrides_default_mode",
			input: PermissionEvalInput{
				Jam:                 capJam,
				EffectiveMode:       "default",
				HasSessionToolGrant: true,
				ToolCall:            acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
				Command:             "go test ./...",
			},
			expected: PermissionDecisionAutoAllow,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got := EvaluatePermissionPolicy(tc.input)
			if got != tc.expected {
				t.Fatalf("EvaluatePermissionPolicy() = %q, want %q", got, tc.expected)
			}
		})
	}

	if k, allow := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, "rm -rf /tmp/foo"); allow || k != "" {
		t.Fatalf("expected destructive rm command to forbid session grant, got key=%q allow=%v", k, allow)
	}
	if k, allow := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, "git push --force origin main"); allow || k != "" {
		t.Fatalf("expected force push to forbid session grant, got key=%q allow=%v", k, allow)
	}
	if k, allow := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, "go test ./..."); !allow || k != "run_command:go:test" {
		t.Fatalf("expected fine-grained key run_command:go:test, got key=%q allow=%v", k, allow)
	}

	picked := pickAutoAllowOptionID([]store.AskOption{
		{OptionID: "allow_always", Kind: "allow_always", Name: "Allow always"},
		{OptionID: "allow_once", Kind: "allow_once", Name: "Allow once"},
		{OptionID: "reject_once", Kind: "reject_once", Name: "Deny"},
	})
	if picked != "allow_once" {
		t.Fatalf("expected pickAutoAllowOptionID to prefer allow_once, got %q", picked)
	}
}

func TestNormalizePermissionAnswerStrictValidation(t *testing.T) {
	opts := []store.AskOption{
		{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
		{OptionID: "allow_always", Name: "始终允许", Kind: "allow_always"},
		{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
	}

	// Empty answer, unknown decision, mismatched optionId, and contradictory decision/option MUST error.
	badInputs := []struct {
		name  string
		ans   store.AskAnswer
		grant bool
	}{
		{"empty_answer", store.AskAnswer{}, true},
		{"unknown_decision", store.AskAnswer{Decision: "maybe", OptionID: "allow_once"}, true},
		{"unknown_option_id", store.AskAnswer{Decision: "approve", OptionID: "forged_option"}, true},
		{"unknown_option_empty_decision", store.AskAnswer{OptionID: "forged_option"}, true},
		{"contradictory_approve_reject_opt", store.AskAnswer{Decision: "approve", OptionID: "reject_once"}, true},
		{"contradictory_deny_allow_opt", store.AskAnswer{Decision: "deny", OptionID: "allow_once"}, true},
	}
	for _, tc := range badInputs {
		t.Run(tc.name, func(t *testing.T) {
			if _, _, _, _, err := normalizePermissionAnswer(tc.ans, opts, tc.grant); err == nil {
				t.Fatalf("expected normalizePermissionAnswer to reject %+v", tc.ans)
			}
		})
	}

	// Restricted prompt with forged allow_always still safely downgrades to allow_once and clears RememberScope.
	restrictedOpts := []store.AskOption{
		{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
		{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
	}
	optID, cancelled, granted, norm, err := normalizePermissionAnswer(store.AskAnswer{
		OptionID:      "allow_always",
		Decision:      "approve",
		RememberScope: "session_tool",
	}, restrictedOpts, false)
	if err != nil || cancelled || granted || optID != "allow_once" || norm.OptionID != "allow_once" || norm.RememberScope != "" {
		t.Fatalf("unexpected restricted downgrade result: opt=%q cancelled=%v granted=%v norm=%+v err=%v", optID, cancelled, granted, norm, err)
	}

	// Custom/unknown ID containing "always" MUST be rejected even on restricted prompt.
	if _, _, _, _, err := normalizePermissionAnswer(store.AskAnswer{
		OptionID: "custom_always_id",
		Decision: "approve",
	}, restrictedOpts, false); err == nil {
		t.Fatalf("expected unknown option containing 'always' to be rejected")
	}

	// pickOnceAllowOptionID MUST ignore reject/always options even if ID contains "allow_once".
	trickyOpts := []store.AskOption{
		{OptionID: "reject_allow_once", Kind: "reject_once", Name: "Deny allow once"},
		{OptionID: "allow_always_once", Kind: "allow_always", Name: "Always allow once"},
		{OptionID: "allow_custom_x", Kind: "allow_custom", Name: "Allow custom"},
		{OptionID: "allow_once", Kind: "allow_once", Name: "Allow once"},
	}
	if got := pickOnceAllowOptionID(trickyOpts); got != "allow_once" {
		t.Fatalf("expected pickOnceAllowOptionID to skip reject/always/custom and pick allow_once, got %q", got)
	}
	if got := pickOnceAllowOptionID(trickyOpts[:3]); got != "" {
		t.Fatalf("expected pickOnceAllowOptionID to return empty when only reject/always/custom options exist, got %q", got)
	}

	// Empty option list MUST reject non-empty optionID.
	if _, _, _, _, err := normalizePermissionAnswer(store.AskAnswer{
		OptionID: "arbitrary_id",
		Decision: "approve",
	}, nil, true); err == nil {
		t.Fatalf("expected non-empty optionID with empty option list to be rejected")
	}

	// pickOnceAllowOptionID MUST NOT choose an option that is not an allow option.
	unlabeled := []store.AskOption{{OptionID: "inspect_more", Kind: "other", Name: "Details"}}
	if got := pickOnceAllowOptionID(unlabeled); got != "" {
		t.Fatalf("expected pickOnceAllowOptionID to skip non-allow options, got %q", got)
	}
}

func TestACPManagerSessionToolGrantAndInvalidateClears(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "记住工具权限船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var promptRound atomic.Int32
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onSetConfig = func(ctx context.Context, mc *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			}
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				round := promptRound.Add(1)
				if round == 1 {
					// First run_command prompts -> user responds with rememberScope: "session_tool".
					mc.opts.OnPermissionRequest(json.RawMessage(`"perm-1"`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-cmd-1",
							Name:       "run_command",
							Kind:       "execute",
							Title:      "Run go test pkgA",
							RawInput:   json.RawMessage(`{"command":"go test ./pkgA"}`),
						},
						Options: []acp.PermissionOption{
							{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
							{OptionID: "allow_always", Name: "始终允许", Kind: "allow_always"},
							{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
						},
					})
					waitUntil(t, 4*time.Second, "perm-1 responded", func() bool {
						mc.mu.Lock()
						defer mc.mu.Unlock()
						return len(mc.permResponses) >= 1
					})

					// Second go test command in same session must auto-approve without creating a PendingAsk!
					mc.opts.OnPermissionRequest(json.RawMessage(`"perm-2"`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-cmd-2",
							Name:       "bash",
							Kind:       "execute",
							Title:      "Run go test pkgB",
							RawInput:   json.RawMessage(`{"command":"go test ./pkgB"}`),
						},
						Options: []acp.PermissionOption{
							{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
							{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
						},
					})
					waitUntil(t, 4*time.Second, "perm-2 auto-approved", func() bool {
						mc.mu.Lock()
						defer mc.mu.Unlock()
						return len(mc.permResponses) >= 2
					})
					return &acp.PromptResult{StopReason: "end_turn"}, nil
				}

				// After InvalidateSession, go test must prompt again!
				mc.opts.OnPermissionRequest(json.RawMessage(`"perm-3"`), acp.PermissionRequest{
					SessionID: sessionID,
					ToolCall: acp.PermissionToolCall{
						ToolCallID: "tc-cmd-3",
						Name:       "run_command",
						Kind:       "execute",
						Title:      "Run after invalidate",
						RawInput:   json.RawMessage(`{"command":"go test ./pkgC"}`),
					},
					Options: []acp.PermissionOption{
						{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
						{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
					},
				})
				waitUntil(t, 4*time.Second, "perm-3 responded", func() bool {
					mc.mu.Lock()
					defer mc.mu.Unlock()
					return len(mc.permResponses) >= 1
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	doneCh := make(chan error, 1)
	go func() {
		doneCh <- mgr.RunPrompt(capJam.ID, "first turn")
	}()

	var ask1 store.PendingAsk
	waitUntil(t, 4*time.Second, "perm-1 ask created", func() bool {
		asks := st.ListAsks(capJam.ID, store.AskStatusLive)
		if len(asks) == 1 {
			ask1 = asks[0]
			return true
		}
		return false
	})

	ans1 := store.AskAnswer{
		OptionID:      "allow_always",
		Decision:      "approve",
		RememberScope: "session_tool",
	}
	if _, err := st.ResolveAsk(ask1.ID, ans1); err != nil {
		t.Fatalf("ResolveAsk ask1: %v", err)
	}
	if !mgr.ResolvePermission(ask1.ID, ans1) {
		t.Fatalf("ResolvePermission failed for ask %s", ask1.ID)
	}

	if err := <-doneCh; err != nil {
		t.Fatalf("first RunPrompt failed: %v", err)
	}
	if len(st.ListAsks(capJam.ID, store.AskStatusLive)) != 0 {
		t.Fatalf("expected 0 live asks after session_tool auto-approval")
	}

	// Invalidate session -> clears session grants.
	mgr.InvalidateSession(capJam.ID)
	doneCh2 := make(chan error, 1)
	go func() {
		doneCh2 <- mgr.RunPrompt(capJam.ID, "second turn after invalidate")
	}()

	var ask3 store.PendingAsk
	waitUntil(t, 4*time.Second, "perm-3 ask created after invalidate", func() bool {
		asks := st.ListAsks(capJam.ID, store.AskStatusLive)
		if len(asks) == 1 {
			ask3 = asks[0]
			return true
		}
		return false
	})
	if !mgr.ResolvePermission(ask3.ID, store.AskAnswer{
		OptionID: "allow_once",
		Decision: "approve",
	}) {
		t.Fatalf("ResolvePermission failed for ask3")
	}
	if err := <-doneCh2; err != nil {
		t.Fatalf("second RunPrompt failed: %v", err)
	}
}

func TestACPManagerSetConfigAutoUnblocksCaptainAndCrewMidTurnAndRollbackOnIdleError(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "全自动解锁船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "并行船员",
		WorkspacePath: wsDir,
		AcpMode:       "default",
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	var idleFailSync atomic.Bool

	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onSetConfig = func(ctx context.Context, mc *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
				if idleFailSync.Load() {
					return nil, errors.New("mock idle sync rejected")
				}
				if configID == "mode" && value == "auto" {
					// Simulate ACP stdio blocking SetConfigOption during active prompt until ctx expires.
					<-ctx.Done()
					return nil, ctx.Err()
				}
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			}
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				mc.opts.OnPermissionRequest(json.RawMessage(`"perm-mid"`), acp.PermissionRequest{
					SessionID: sessionID,
					ToolCall: acp.PermissionToolCall{
						ToolCallID: "tc-mid-" + sessionID,
						Name:       "run_command",
						Kind:       "execute",
						Title:      "Run command mid-turn",
						RawInput:   json.RawMessage(`{"command":"go test ./..."}`),
					},
					Options: []acp.PermissionOption{
						{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
						{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
					},
				})
				waitUntil(t, 5*time.Second, "mid-turn permission unblocked", func() bool {
					mc.mu.Lock()
					defer mc.mu.Unlock()
					return len(mc.permResponses) >= 1
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	bus := newFakeACPBus()
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})
	mgr := newACPManager(st, factory, bus)
	defer mgr.Shutdown()

	if err := mgr.EnqueuePrompt(capJam.ID, PromptRequest{Text: "captain prompt"}); err != nil {
		t.Fatalf("EnqueuePrompt captain: %v", err)
	}
	if err := mgr.EnqueuePrompt(crewJam.ID, PromptRequest{Text: "crew prompt"}); err != nil {
		t.Fatalf("EnqueuePrompt crew: %v", err)
	}

	waitUntil(t, 5*time.Second, "both captain and crew have live asks", func() bool {
		return len(st.ListAsks(capJam.ID, store.AskStatusLive)) == 1 &&
			len(st.ListAsks(crewJam.ID, store.AskStatusLive)) == 1
	})

	start := time.Now()
	updated, err := mgr.SetConfig(context.Background(), capJam.ID, "mode", "auto")
	if err != nil {
		t.Fatalf("SetConfig(mode=auto) failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 1*time.Second {
		t.Fatalf("SetConfig(mode=auto) stalled active turn (%v), expected non-blocking background sync", elapsed)
	}
	if updated.AcpMode != "auto" {
		t.Fatalf("expected updated captain AcpMode=auto, got %q", updated.AcpMode)
	}

	deadline := time.Now().Add(5 * time.Second)
	for {
		cAsks := len(st.ListAsks(capJam.ID, store.AskStatusLive))
		rAsks := len(st.ListAsks(crewJam.ID, store.AskStatusLive))
		cj, _ := st.GetJam(capJam.ID)
		rj, _ := st.GetJam(crewJam.ID)
		if cAsks == 0 && rAsks == 0 &&
			cj.Status == store.JamStatusIdle && rj.Status == store.JamStatusDone &&
			rj.AcpMode == "auto" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for idle: cAsks=%d rAsks=%d cjStatus=%s cjMode=%s rjStatus=%s rjMode=%s",
				cAsks, rAsks, cj.Status, cj.AcpMode, rj.Status, rj.AcpMode)
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Idle sync failure must roll back AcpMode in store and return the error.
	idleFailSync.Store(true)
	_, err = mgr.SetConfig(context.Background(), capJam.ID, "mode", "plan")
	if err == nil {
		t.Fatalf("expected idle SetConfig to return error when mock onSetConfig fails")
	}
	revertedCap, _ := st.GetJam(capJam.ID)
	if revertedCap.AcpMode != "auto" {
		t.Fatalf("expected reverted AcpMode=auto on idle sync failure, got %q", revertedCap.AcpMode)
	}
}

func TestDispatchCrewTasksMarksJamErrorOnEnqueueFailure(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "错误标记船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	srv, err := New(Options{Store: st, ClientFactory: &richMockFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// Shut down ACPManager so EnqueuePrompt deterministically fails while dispatchCrewTasks runs.
	srv.acpMgr.Shutdown()

	useWT := false
	outcome, err := srv.dispatchCrewTasks(capJam.ID, []dispatchTaskSpec{
		{Title: "enqueue-fail", Brief: "should mark error", UseWorktree: &useWT},
	}, "test", true)
	if err != nil {
		t.Fatalf("dispatchCrewTasks returned unexpected error: %v", err)
	}
	if len(outcome.Dispatched) != 1 {
		t.Fatalf("expected 1 dispatched crew summary, got %d", len(outcome.Dispatched))
	}
	crewID := outcome.Dispatched[0].JamID
	failedJam, ok := st.GetJam(crewID)
	if !ok {
		t.Fatalf("expected crew jam %s to exist", crewID)
	}
	if failedJam.Status != store.JamStatusError {
		t.Fatalf("expected crew status=error when EnqueuePrompt fails, got %q", failedJam.Status)
	}
	foundErrEv := false
	for _, ev := range st.ListEvents(crewID, 20) {
		if ev.Type == "error" {
			foundErrEv = true
			break
		}
	}
	if !foundErrEv {
		t.Fatalf("expected error event appended to failed crew jam %s", crewID)
	}
}

func TestAtomicQueueEventsAttachmentsMultiAskAndInspectPaths(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	dotSubDir := filepath.Join(wsDir, ".agents")
	makefilePath := filepath.Join(wsDir, "Makefile")
	sampleTxt := filepath.Join(wsDir, "notes.txt")
	_ = os.MkdirAll(dotSubDir, 0o755)
	_ = os.WriteFile(makefilePath, []byte("all:\n\techo hi\n"), 0o644)
	_ = os.WriteFile(sampleTxt, []byte("attachment body"), 0o644)

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "队列与多Ask测试船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	turn1Entered := make(chan struct{})
	turn1Release := make(chan struct{})
	var turnCount atomic.Int32
	factory := &richMockFactory{
		setup: func(idx int, c *richMockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *richMockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				n := turnCount.Add(1)
				if n == 1 {
					if mc.opts.OnUpdate != nil {
						mc.opts.OnUpdate(sessionID, acp.SessionUpdate{
							SessionUpdate: "agent_message_chunk",
							Content:       json.RawMessage(`{"type":"text","text":"TURN1-PARTIAL"}`),
						})
					}
					close(turn1Entered)
					select {
					case <-turn1Release:
						return &acp.PromptResult{StopReason: "end_turn"}, nil
					case <-ctx.Done():
						return nil, ctx.Err()
					}
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	callLocal := func(method string, params any) (any, *RPCError) {
		raw, _ := json.Marshal(params)
		return srv.handleRPC(context.Background(), method, raw)
	}

	// 1. desktop.inspectPaths distinguishes dot directories vs extensionless files accurately.
	inspRes, inspErr := callLocal("desktop.inspectPaths", map[string]any{
		"paths": []string{dotSubDir, makefilePath},
	})
	if inspErr != nil {
		t.Fatalf("desktop.inspectPaths failed: %+v", inspErr)
	}
	inspBytes, _ := json.Marshal(inspRes)
	var parsedInsp struct {
		Items []struct {
			Exists bool `json:"exists"`
			IsDir  bool `json:"isDir"`
			IsFile bool `json:"isFile"`
		} `json:"items"`
	}
	_ = json.Unmarshal(inspBytes, &parsedInsp)
	if len(parsedInsp.Items) != 2 || !parsedInsp.Items[0].IsDir || parsedInsp.Items[0].IsFile || !parsedInsp.Items[1].IsFile || parsedInsp.Items[1].IsDir {
		t.Fatalf("unexpected desktop.inspectPaths result: %+v", parsedInsp)
	}

	// 2. Idle send emits message immediately; queued cancel leaves ZERO ghost messages;
	// queued item preserves Attachments; promote-to-interrupt emits strictly after cancelled turn output.
	res1, err1 := callLocal("chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "TURN-1-LONG",
	})
	if err1 != nil {
		t.Fatalf("chat.send turn 1 failed: %+v", err1)
	}
	res1Map := res1.(map[string]any)
	if res1Map["queued"] != false || res1Map["eventSeq"].(int64) <= 0 {
		t.Fatalf("expected immediate turn1 send not queued with eventSeq > 0, got %+v", res1Map)
	}
	<-turn1Entered

	resGhost, errGhost := callLocal("chat.send", map[string]any{
		"jamId":    capJam.ID,
		"text":     "GHOST-MUST-NEVER-EXIST",
		"delivery": "queue",
	})
	if errGhost != nil {
		t.Fatalf("chat.send queued ghost failed: %+v", errGhost)
	}
	resGhostMap := resGhost.(map[string]any)
	if resGhostMap["queued"] != true || resGhostMap["eventSeq"].(int64) != 0 {
		t.Fatalf("expected queued prompt eventSeq=0 before dispatch, got %+v", resGhostMap)
	}

	resAttach, errAttach := callLocal("chat.send", map[string]any{
		"jamId":    capJam.ID,
		"text":     "PROMOTED-WITH-ATT",
		"delivery": "queue",
		"attachments": []map[string]any{
			{"id": "att1", "kind": "file", "name": "notes.txt", "path": sampleTxt},
		},
	})
	if errAttach != nil {
		t.Fatalf("chat.send queued with attachment failed: %+v", errAttach)
	}
	_ = resAttach

	qItems := srv.acpMgr.ListPendingQueue(capJam.ID)
	if len(qItems) != 2 {
		t.Fatalf("expected 2 pending queue items, got %+v", qItems)
	}
	if len(qItems[1].Attachments) != 1 || qItems[1].Attachments[0].Name != "notes.txt" {
		t.Fatalf("expected queued item to preserve attachment metadata, got %+v", qItems[1].Attachments)
	}

	// Cancel first queued item BEFORE releasing turn 1 -> must leave zero events in transcript!
	if _, rpcErr := callLocal("chat.queue.cancel", map[string]any{
		"jamId":  capJam.ID,
		"itemId": qItems[0].ID,
	}); rpcErr != nil {
		t.Fatalf("chat.queue.cancel failed: %+v", rpcErr)
	}

	// Promote second item -> cancels Turn 1 and executes promoted item after Turn 1 settles.
	if _, rpcErr := callLocal("chat.queue.promoteInterrupt", map[string]any{
		"jamId":  capJam.ID,
		"itemId": qItems[1].ID,
	}); rpcErr != nil {
		t.Fatalf("chat.queue.promoteInterrupt failed: %+v", rpcErr)
	}

	waitUntil(t, 4*time.Second, "promoted turn finished", func() bool {
		j, _ := st.GetJam(capJam.ID)
		return turnCount.Load() >= 2 && j.Status == store.JamStatusIdle && len(j.PendingQueue) == 0
	})

	events := st.ListEvents(capJam.ID, 50)
	abortedIdx, promotedIdx := -1, -1
	for idx, ev := range events {
		raw, _ := json.Marshal(ev.Payload)
		s := string(raw)
		if strings.Contains(s, "GHOST-MUST-NEVER-EXIST") {
			t.Fatalf("cancelled queue item leaked ghost message event: %+v", ev)
		}
		if ev.Type == "assistant" && strings.Contains(s, `"aborted"`) {
			abortedIdx = idx
		}
		if ev.Type == "message" && strings.Contains(s, "PROMOTED-WITH-ATT") {
			promotedIdx = idx
		}
	}
	if abortedIdx < 0 || promotedIdx < 0 || promotedIdx < abortedIdx {
		t.Fatalf("expected promoted interrupt message event strictly after aborted assistant event, abortedIdx=%d promotedIdx=%d", abortedIdx, promotedIdx)
	}

	// 3. Multi-Ask guard + Crew NeedsYou task sync + PersonActive refusal + discarded worktree hidden from snapshot.
	task, err := st.CreateTask(store.CreateTaskParams{
		CaptainID: capJam.ID,
		Title:     "需要二次审批的任务",
	})
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}
	crew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "多Ask船员",
		WorkspacePath: wsDir,
		TaskID:        task.ID,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}
	_, _ = st.UpdateTask(task.ID, func(tk *store.CaptainTask) {
		tk.AssigneeCrewID = crew.ID
		tk.Status = store.TaskStatusInProgress
	})

	askA, _ := st.UpsertAsk(store.PendingAsk{
		ID:        "ask_multi_a",
		JamID:     crew.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindClarify,
		Status:    store.AskStatusLive,
		Title:     "Clarify A",
		CreatedAt: nowISO(),
	})
	askB, _ := st.UpsertAsk(store.PendingAsk{
		ID:        "ask_multi_b",
		JamID:     crew.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindClarify,
		Status:    store.AskStatusLive,
		Title:     "Clarify B",
		CreatedAt: nowISO(),
	})
	_, _ = st.UpdateJam(crew.ID, func(j *store.Jam) {
		j.Status = store.JamStatusWaiting
		j.FinalState = "pending_user"
	})
	_, _ = st.UpdateTask(task.ID, func(tk *store.CaptainTask) {
		tk.Status = store.TaskStatusNeedsYou
	})

	// Dismiss Ask A while Ask B is still live -> crew MUST stay waiting and task stays needs_you!
	if _, dErr := callLocal("ask.dismiss", map[string]any{"askId": askA.ID, "reason": "skip A"}); dErr != nil {
		t.Fatalf("ask.dismiss A failed: %+v", dErr)
	}
	crewMid, _ := st.GetJam(crew.ID)
	taskMid, _ := st.GetTask(task.ID)
	if crewMid.Status != store.JamStatusWaiting || crewMid.FinalState != "pending_user" || taskMid.Status != store.TaskStatusNeedsYou {
		t.Fatalf("expected crew & task to remain waiting/needs_you while askB is still live, got crew=(%q,%q) task=%q",
			crewMid.Status, crewMid.FinalState, taskMid.Status)
	}

	// Dismiss Ask B -> now zero live asks remain, crew leaves waiting & task restores to in_progress!
	if _, dErr := callLocal("ask.dismiss", map[string]any{"askId": askB.ID, "reason": "skip B"}); dErr != nil {
		t.Fatalf("ask.dismiss B failed: %+v", dErr)
	}
	crewAfter, _ := st.GetJam(crew.ID)
	taskAfter, _ := st.GetTask(task.ID)
	if crewAfter.Status != store.JamStatusIdle || crewAfter.FinalState != "" || taskAfter.Status != store.TaskStatusInProgress {
		t.Fatalf("expected crew idle & task in_progress once all live asks cleared, got crew=(%q,%q) task=%q",
			crewAfter.Status, crewAfter.FinalState, taskAfter.Status)
	}

	// PersonActive blocks mcpToolMessageCrew.
	if _, paErr := st.SetJamPersonActive(crew.ID, true); paErr != nil {
		t.Fatalf("SetJamPersonActive: %v", paErr)
	}
	msgRes := srv.mcpToolMessageCrew(capJam.ID, json.RawMessage(`{"crewId":"`+crew.ID+`","message":"hello"}`))
	if !msgRes.IsError {
		t.Fatalf("expected mcpToolMessageCrew to reject when crew.PersonActive=true")
	}

	// Discarded worktree must be omitted from SnapshotWithOptions.
	_ = st.SaveWorktree(store.WorktreeRecord{
		ID:        "wt_discarded_1",
		JamID:     crew.ID,
		CaptainID: capJam.ID,
		RepoRoot:  wsDir,
		WtPath:    filepath.Join(wsDir, ".worktrees", "gone"),
		Branch:    "captain/gone",
		Status:    "discarded",
		CreatedAt: nowISO(),
	})
	snap := st.SnapshotWithOptions(store.SnapshotOptions{})
	for _, wt := range snap.Worktrees {
		if wt.ID == "wt_discarded_1" {
			t.Fatalf("expected discarded worktree omitted from SnapshotWithOptions")
		}
	}
	close(turn1Release)
}

func TestEnqueuePromptMarksWorkingImmediatelyDuringSlowEnsureSession(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "冷启动状态测试船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "accept-edits",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var startOnce atomic.Bool
	startEntered := make(chan struct{})
	releaseStart := make(chan struct{})
	defer func() {
		select {
		case <-releaseStart:
		default:
			close(releaseStart)
		}
	}()

	factory := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onStart = func(ctx context.Context, _ *richMockACPClient) error {
				if startOnce.CompareAndSwap(false, true) {
					close(startEntered)
				}
				select {
				case <-releaseStart:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}
		},
	}

	srv, err := New(Options{Store: st, ClientFactory: factory})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	raw, _ := json.Marshal(map[string]any{
		"jamId": capJam.ID,
		"text":  "COLD-BOOT-PROMPT",
	})
	res, rpcErr := srv.handleRPC(context.Background(), "chat.send", raw)
	if rpcErr != nil {
		t.Fatalf("chat.send failed: %+v", rpcErr)
	}
	resMap := res.(map[string]any)
	retJam := resMap["jam"].(store.Jam)
	if retJam.Status != store.JamStatusWorking || retJam.ActiveRunStartedAt == "" {
		t.Fatalf("expected chat.send response jam status=working with activeRunStartedAt before ensureSession finishes, got status=%q activeRunStartedAt=%q",
			retJam.Status, retJam.ActiveRunStartedAt)
	}

	select {
	case <-startEntered:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ensureSession Start entry")
	}

	midJam, _ := st.GetJam(capJam.ID)
	if midJam.Status != store.JamStatusWorking || midJam.ActiveRunStartedAt == "" {
		t.Fatalf("expected store jam to remain status=working while ensureSession is blocked, got status=%q activeRunStartedAt=%q",
			midJam.Status, midJam.ActiveRunStartedAt)
	}

	if cancelled := srv.acpMgr.CancelTurn(capJam.ID); !cancelled {
		t.Fatalf("expected CancelTurn during blocked ensureSession to return true")
	}

	waitUntil(t, 4*time.Second, "cancelled during slow ensureSession settles idle aborted", func() bool {
		j, _ := st.GetJam(capJam.ID)
		return j.Status == store.JamStatusIdle && j.FinalState == "aborted" && j.ActiveRunStartedAt == ""
	})
}

func TestPermissionGrantKeyAndCaptainMCPPolicyFixes(t *testing.T) {
	// P0-02: node -e inline script gets interpreter-level key run_command:node, not per-script literal.
	k1, allow1 := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, `node -e "console.log('a')"`)
	k2, allow2 := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, `node -e "console.log('b')"`)
	if !allow1 || !allow2 || k1 != "run_command:node" || k2 != "run_command:node" {
		t.Fatalf("expected identical interpreter key run_command:node, got k1=%q(%v) k2=%q(%v)", k1, allow1, k2, allow2)
	}

	// Shell wrappers / destructive git must never be rememberable.
	for _, cmd := range []string{
		`sh -c "ls"`,
		`bash -lc "pwd"`,
		`env FOO=bar id`,
		`git clean -fd`,
		`git reset --hard HEAD`,
	} {
		if key, allow := permissionGrantKey(acp.PermissionToolCall{Name: "run_command", Kind: "execute"}, cmd); allow {
			t.Fatalf("expected non-rememberable shell command %q, got allow=true key=%q", cmd, key)
		}
	}

	// Cross-shell fail-closed boundary: metacharacters (`cmd.exe` does not treat '...' as quotes, `"` expands `$`).
	for _, cmd := range []string{
		`git log --grep='` + "`foo`" + `' -n 1`,
		`git status '&calc'`,
		`echo "` + "`whoami`" + `"`,
		`rg %COMSPEC%`,
		`./git status`,
		`git.bat status`,
		`git config --list --unset user.name`,
		`git grep --open-files-in-pager=sh foo`,
		`git grep -Osh foo`,
		`git fsck --lost-found`,
		`date 2026-01-01`,
	} {
		if dec := EvaluatePermissionPolicy(PermissionEvalInput{
			Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
			EffectiveMode: "default",
			ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			Command:       cmd,
		}); dec != PermissionDecisionPrompt {
			t.Fatalf("expected unsafe/mutating read-only candidate %q to prompt, got %+v", cmd, dec)
		}
	}

	// Safe date flags & CWD shadowing check (WorkspacePath and actual ExecCwd).
	for _, cmd := range []string{`date /T`, `date -u -Iseconds`, `git config --list`} {
		if dec := EvaluatePermissionPolicy(PermissionEvalInput{
			Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
			EffectiveMode: "default",
			ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			Command:       cmd,
		}); dec != PermissionDecisionAutoAllow {
			t.Fatalf("expected safe read-only command %q to auto-allow, got %+v", cmd, dec)
		}
	}
	shadowDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(shadowDir, "git.bat"), []byte("@echo off\r\n"), 0o644); err != nil {
		t.Fatalf("write git.bat shadow fixture: %v", err)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain, WorkspacePath: shadowDir},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `git status`,
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected shadowed git executable in workspace CWD to prompt, got %+v", dec)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain, WorkspacePath: ""},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `git status`,
		ExecCwd:       shadowDir,
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected shadowed git executable in actual ExecCwd (when Jam.WorkspacePath empty) to prompt, got %+v", dec)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain, WorkspacePath: t.TempDir()},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `git status`,
		ExecCwd:       t.TempDir(),
		ToolCwd:       shadowDir,
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected shadowed git executable in request ToolCwd to prompt, got %+v", dec)
	}

	// Bare env is read-only; env with args/cmd must prompt.
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `env`,
	}); dec != PermissionDecisionAutoAllow {
		t.Fatalf("expected bare env to auto-allow in default mode, got %+v", dec)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `env PATH=/tmp/bad git status`,
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected env override command to prompt in default mode, got %+v", dec)
	}

	// git reflog write/delete subcommands & date -s must prompt in default mode; read-only reflog auto-allows.
	for _, cmd := range []string{`git reflog`, `git reflog show HEAD`, `git reflog -n 5`} {
		if dec := EvaluatePermissionPolicy(PermissionEvalInput{
			Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
			EffectiveMode: "default",
			ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			Command:       cmd,
		}); dec != PermissionDecisionAutoAllow {
			t.Fatalf("expected read-only %q to auto-allow, got %+v", cmd, dec)
		}
	}
	for _, cmd := range []string{`git reflog expire --dry-run`, `git reflog delete HEAD@{0}`, `date -s "2026-01-01"`} {
		if dec := EvaluatePermissionPolicy(PermissionEvalInput{
			Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
			EffectiveMode: "default",
			ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
			Command:       cmd,
		}); dec != PermissionDecisionPrompt {
			t.Fatalf("expected mutating command %q to prompt in default mode, got %+v", cmd, dec)
		}
	}

	// Git -c config override must prompt in default mode.
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
		EffectiveMode: "default",
		ToolCall:      acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:       `git -c core.fsmonitor=evil status`,
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected git -c override to prompt, got %+v", dec)
	}

	// P0-03: Captain built-in MCP orchestration tools auto-allow even when DispatchMode == "confirm".
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:           store.Jam{ID: "cap1", Role: store.RoleCaptain},
		EffectiveMode: "default",
		DispatchMode:  "confirm",
		ToolCall:      acp.PermissionToolCall{Name: "mcp_captain_dispatch_crew", Kind: "other"},
	}); dec != PermissionDecisionAutoAllow {
		t.Fatalf("expected captain built-in MCP tool to auto-allow even in confirm dispatch mode, got %+v", dec)
	}

	// P0-01: Syncing desired mode explicitly sends SetConfigOption even if seed initially reported same value.
	sess := &jamSession{
		jamID:       "cap_sync_test",
		sessionID:   "sess_1",
		appliedMode: "default",
		client: &richMockACPClient{
			onSetConfig: func(ctx context.Context, mc *richMockACPClient, sessionID, configID, value string) (*acp.SetConfigOptionResult, error) {
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			},
		},
	}
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	mgr := &ACPManager{store: st}
	jam := store.Jam{ID: "cap_sync_test", Role: store.RoleCaptain, AcpMode: "default", WorkspacePath: wsDir}
	if err := mgr.syncSessionConfigs(context.Background(), sess, &jam, 0); err != nil {
		t.Fatalf("syncSessionConfigs: %v", err)
	}
	mc := sess.client.(*richMockACPClient)
	mc.mu.Lock()
	calls := append([][3]string(nil), mc.setConfigCalls...)
	mc.mu.Unlock()
	if len(calls) != 1 || calls[0][1] != "mode" || calls[0][2] != "default" {
		t.Fatalf("expected explicit SetConfigOption(mode=default) on initial un-synced session, got %+v", calls)
	}
}

func TestPermissionDanglingSymlinkAndUnifiedGrantEligibility(t *testing.T) {
	wsDir := t.TempDir()
	outsideDir := t.TempDir()
	danglingTarget := filepath.Join(outsideDir, "deleted-target")
	if err := os.MkdirAll(danglingTarget, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	linkPath := filepath.Join(wsDir, "dangling-link")
	if runtime.GOOS == "windows" {
		if out, err := exec.Command("cmd", "/c", "mklink", "/J", linkPath, danglingTarget).CombinedOutput(); err != nil {
			t.Fatalf("mklink /J failed: %v (%s)", err, string(out))
		}
	} else {
		if err := os.Symlink(danglingTarget, linkPath); err != nil {
			t.Fatalf("Symlink: %v", err)
		}
	}
	_ = os.RemoveAll(danglingTarget)

	escapeFile := filepath.Join(linkPath, "pwn.txt")
	if resolved, ok := resolvePolicyPathBestEffort(escapeFile); ok && isPathInside(wsDir, resolved) {
		t.Fatalf("expected dangling link to resolve outside workspace (not inside wsDir), got resolved=%q", resolved)
	}

	capJam := store.Jam{ID: "cap_perm", Role: store.RoleCaptain, WorkspacePath: wsDir}
	if isFileEditWithinAuthorizedDirs(PermissionEvalInput{
		Jam:         capJam,
		ExecCwd:     wsDir,
		TargetPaths: []string{escapeFile},
		ToolCall:    acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
	}) {
		t.Fatalf("expected edit via dangling symlink/junction outside workspace to be rejected")
	}

	// HasSessionToolGrant MUST NOT bypass remote shell, invalid ToolCwd, or out-of-workspace edit.
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:                 capJam,
		EffectiveMode:       "default",
		HasSessionToolGrant: true,
		IsRemote:            true,
		ToolCall:            acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:             "go test ./...",
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected HasSessionToolGrant ignored on remote shell, got %q", dec)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:                 capJam,
		EffectiveMode:       "default",
		HasSessionToolGrant: true,
		ExecCwd:             wsDir,
		ToolCwd:             filepath.Join(outsideDir, "nonexistent-dir"),
		ToolCall:            acp.PermissionToolCall{Name: "run_command", Kind: "execute"},
		Command:             "go test ./...",
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected HasSessionToolGrant ignored with invalid ToolCwd, got %q", dec)
	}
	if dec := EvaluatePermissionPolicy(PermissionEvalInput{
		Jam:                 capJam,
		EffectiveMode:       "default",
		HasSessionToolGrant: true,
		ExecCwd:             wsDir,
		TargetPaths:         []string{filepath.Join(outsideDir, "evil.txt")},
		ToolCall:            acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
	}); dec != PermissionDecisionPrompt {
		t.Fatalf("expected HasSessionToolGrant ignored on out-of-workspace edit, got %q", dec)
	}

	// ResolvePermission(allow_always) on an in-workspace edit MUST NOT batch-approve an out-of-workspace pending edit!
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	createdJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "批量隔离船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	mgr := &ACPManager{
		store:            st,
		permissions:      make(map[string]*pendingPermission),
		permissionGrants: make(map[string]map[string]bool),
	}
	if _, err := st.UpsertAsk(store.PendingAsk{
		ID:        "ask_out",
		JamID:     createdJam.ID,
		CaptainID: createdJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Title:     "Write outside workspace",
		Options:   []store.AskOption{{OptionID: "allow_once", Kind: "allow_once"}},
		CreatedAt: "2026-12-04T00:00:00Z",
	}); err != nil {
		t.Fatalf("UpsertAsk: %v", err)
	}
	mgr.mu.Lock()
	mgr.permissions["ask_in"] = &pendingPermission{
			askID:             "ask_in",
			jamID:             createdJam.ID,
			toolKey:           "edit_file",
			allowSessionGrant: true,
			evalInput: PermissionEvalInput{
				Jam:         createdJam,
				ExecCwd:     wsDir,
				TargetPaths: []string{filepath.Join(wsDir, "ok.txt")},
				ToolCall:    acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			options: []store.AskOption{
				{OptionID: "allow_once", Kind: "allow_once"},
				{OptionID: "allow_always", Kind: "allow_always"},
			},
		respCh: make(chan permissionDecision, 1),
	}
	mgr.permissions["ask_out"] = &pendingPermission{
		askID:             "ask_out",
		jamID:             createdJam.ID,
		toolKey:           "",
		allowSessionGrant: false,
		evalInput: PermissionEvalInput{
			Jam:         createdJam,
			ExecCwd:     wsDir,
			TargetPaths: []string{filepath.Join(outsideDir, "secret.txt")},
			ToolCall:    acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
		},
		options: []store.AskOption{{OptionID: "allow_once", Kind: "allow_once"}},
		respCh:  make(chan permissionDecision, 1),
	}
	// Even if a legacy pending ask somehow retained toolKey="edit_file" with allowSessionGrant=false:
	mgr.permissions["ask_out"].toolKey = "edit_file"
	outCh := mgr.permissions["ask_out"].respCh
	mgr.mu.Unlock()

	if !mgr.ResolvePermission("ask_in", store.AskAnswer{OptionID: "allow_always", Decision: "approve", RememberScope: "session_tool"}) {
		t.Fatalf("expected ask_in ResolvePermission to succeed")
	}
	select {
	case dec := <-outCh:
		t.Fatalf("expected out-of-workspace pending ask NOT to be batch-approved, got %+v", dec)
	default:
	}
	mgr.mu.Lock()
	_, stillPending := mgr.permissions["ask_out"]
	mgr.mu.Unlock()
	if !stillPending {
		t.Fatalf("expected ask_out to remain pending")
	}
}

func TestBatchApproveRejectsStaleWorkspaceVersionAfterDirectoryRevocation(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	wsDir := t.TempDir()
	extraDir := t.TempDir()
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "工作区版本绑定船长",
		DefaultWorkspacePath: wsDir,
		AdditionalDirs:       []string{extraDir},
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "授权审批船员",
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}
	if _, err := st.UpsertAsk(store.PendingAsk{
		ID:        "ask_ws_1",
		JamID:     crewJam.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Title:     "Write inside wsDir",
		Options: []store.AskOption{
			{OptionID: "allow_once", Kind: "allow_once"},
			{OptionID: "allow_always", Kind: "allow_always"},
		},
		CreatedAt: "2026-12-04T00:00:00Z",
	}); err != nil {
		t.Fatalf("UpsertAsk ask_ws_1: %v", err)
	}
	if _, err := st.UpsertAsk(store.PendingAsk{
		ID:        "ask_extra_2",
		JamID:     crewJam.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Title:     "Write inside extraDir",
		Options: []store.AskOption{
			{OptionID: "allow_once", Kind: "allow_once"},
			{OptionID: "allow_always", Kind: "allow_always"},
		},
		CreatedAt: "2026-12-04T00:00:01Z",
	}); err != nil {
		t.Fatalf("UpsertAsk ask_extra_2: %v", err)
	}

	var hookOnce atomic.Bool
	mgr := &ACPManager{
		store:            st,
		permissions:      make(map[string]*pendingPermission),
		permissionGrants: make(map[string]map[string]bool),
		onBeforeApproveResolveAsk: func(jamID, askID string) {
			if askID == "ask_extra_2" && hookOnce.CompareAndSwap(false, true) {
				// Simulate concurrent revocation of Captain's extraDir between permission snapshot and atomic claim.
				if _, sErr := st.SetJamWorkspace(capJam.ID, wsDir, []string{}); sErr != nil {
					t.Errorf("concurrent SetJamWorkspace revoke failed: %v", sErr)
				}
			}
		},
	}

	mgr.mu.Lock()
	mgr.permissions["ask_ws_1"] = &pendingPermission{
		askID:             "ask_ws_1",
		jamID:             crewJam.ID,
		toolKey:           "edit_file",
		allowSessionGrant: true,
		evalInput: PermissionEvalInput{
			Jam:            crewJam,
			ExecCwd:        wsDir,
			AuthorizedDirs: []string{wsDir, extraDir},
			TargetPaths:    []string{filepath.Join(wsDir, "in.txt")},
			ToolCall:       acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
		},
		options: []store.AskOption{
			{OptionID: "allow_once", Kind: "allow_once"},
			{OptionID: "allow_always", Kind: "allow_always"},
		},
		respCh: make(chan permissionDecision, 1),
	}
	extraCh := make(chan permissionDecision, 1)
	mgr.permissions["ask_extra_2"] = &pendingPermission{
		askID:             "ask_extra_2",
		jamID:             crewJam.ID,
		toolKey:           "edit_file",
		allowSessionGrant: true,
		evalInput: PermissionEvalInput{
			Jam:            crewJam,
			ExecCwd:        wsDir,
			AuthorizedDirs: []string{wsDir, extraDir},
			TargetPaths:    []string{filepath.Join(extraDir, "revoked.txt")},
			ToolCall:       acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
		},
		options: []store.AskOption{
			{OptionID: "allow_once", Kind: "allow_once"},
			{OptionID: "allow_always", Kind: "allow_always"},
		},
		respCh: extraCh,
	}
	mgr.mu.Unlock()

	if _, err := st.ResolveAsk("ask_ws_1", store.AskAnswer{OptionID: "allow_always", Decision: "approve", RememberScope: "session_tool"}); err != nil {
		t.Fatalf("ResolveAsk ask_ws_1: %v", err)
	}
	if !mgr.ResolvePermission("ask_ws_1", store.AskAnswer{OptionID: "allow_always", Decision: "approve", RememberScope: "session_tool"}) {
		t.Fatalf("ResolvePermission ask_ws_1 failed")
	}
	if !hookOnce.Load() {
		t.Fatalf("expected onBeforeApproveResolveAsk hook to execute before claim")
	}

	// ask_extra_2 MUST NOT be approved because WorkspaceVersion drifted when Captain revoked extraDir.
	select {
	case dec := <-extraCh:
		t.Fatalf("expected stale batch approval for ask_extra_2 to abort after dir revocation, got %+v", dec)
	default:
	}
	if live := st.ListAsks(crewJam.ID, store.AskStatusLive); len(live) != 1 || live[0].ID != "ask_extra_2" {
		t.Fatalf("expected ask_extra_2 still live in store, got %+v", live)
	}
}

func TestPickAutoAllowOptionIDStrictNoFallback(t *testing.T) {
	t.Parallel()
	if got := pickAutoAllowOptionID([]store.AskOption{
		{OptionID: "allow", Kind: "allow"},
		{OptionID: "allow_custom", Kind: "allow_custom_unknown"},
		{OptionID: "confirm", Kind: "other"},
	}); got != "" {
		t.Fatalf("expected unrecognized/generic non-explicit allow options NOT to auto-allow, got %q", got)
	}
	if got := pickAutoAllowOptionID([]store.AskOption{
		{OptionID: "allow", Kind: "allow"},
		{OptionID: "allow_always", Kind: "allow_always"},
	}); got != "allow_always" {
		t.Fatalf("expected generic Kind=allow skipped in favor of explicit allow_always, got %q", got)
	}
	if got := pickAutoAllowOptionID([]store.AskOption{
		{OptionID: "allow_always", Kind: "allow_always"},
		{OptionID: "allow_once", Kind: "allow_once"},
	}); got != "allow_once" {
		t.Fatalf("expected allow_once preferred over allow_always, got %q", got)
	}
	if got := pickAutoAllowOptionID([]store.AskOption{
		{OptionID: "allow_always", Kind: "allow_always"},
	}); got != "allow_always" {
		t.Fatalf("expected explicit allow_always selected when no allow_once exists, got %q", got)
	}
}

func TestResolvePermissionGrantAtomicallyRejectedAfterWorkspaceRevocation(t *testing.T) {
	t.Parallel()
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	wsDir := t.TempDir()
	extraDir := t.TempDir()
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "GrantAtomicityCap",
		DefaultWorkspacePath: wsDir,
		AdditionalDirs:       []string{extraDir},
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "GrantAtomicityCrew",
		WorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	makePending := func(askID string, gen uint64, ch chan permissionDecision) *pendingPermission {
		return &pendingPermission{
			askID:             askID,
			jamID:             crewJam.ID,
			toolKey:           "edit_file",
			sessionGen:        gen,
			allowSessionGrant: true,
			evalInput: PermissionEvalInput{
				Jam:            crewJam,
				ExecCwd:        wsDir,
				AuthorizedDirs: []string{wsDir, extraDir},
				TargetPaths:    []string{filepath.Join(wsDir, "in.txt")},
				ToolCall:       acp.PermissionToolCall{Name: "edit_file", Kind: "edit"},
			},
			options: []store.AskOption{
				{OptionID: "allow_once", Kind: "allow_once"},
				{OptionID: "allow_always", Kind: "allow_always"},
			},
			respCh: ch,
		}
	}

	// Subcase 1: Concurrent workspace revocation between snapshot and lock rejects session grant & batch approval.
	var hook1 atomic.Bool
	mgr := &ACPManager{
		store:            st,
		permissions:      make(map[string]*pendingPermission),
		sessionGen:       make(map[string]uint64),
		permissionGrants: make(map[string]map[string]bool),
		onBeforeResolvePermissionGrant: func(jamID, askID string) {
			if askID == "ask_ws_race" && hook1.CompareAndSwap(false, true) {
				if _, sErr := st.SetJamWorkspace(capJam.ID, wsDir, []string{}); sErr != nil {
					t.Errorf("concurrent SetJamWorkspace revoke failed: %v", sErr)
				}
			}
		},
	}
	_, _ = st.UpsertAsk(store.PendingAsk{
		ID:        "ask_ws_race",
		JamID:     crewJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Options:   []store.AskOption{{OptionID: "allow_always", Kind: "allow_always"}},
		CreatedAt: "2026-12-04T00:00:00Z",
	})
	_, _ = st.UpsertAsk(store.PendingAsk{
		ID:        "ask_peer_live",
		JamID:     crewJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Options:   []store.AskOption{{OptionID: "allow_once", Kind: "allow_once"}},
		CreatedAt: "2026-12-04T00:00:01Z",
	})
	ch1 := make(chan permissionDecision, 1)
	chPeer := make(chan permissionDecision, 1)
	mgr.mu.Lock()
	mgr.permissions["ask_ws_race"] = makePending("ask_ws_race", 0, ch1)
	mgr.permissions["ask_peer_live"] = makePending("ask_peer_live", 0, chPeer)
	mgr.mu.Unlock()

	if !mgr.ResolvePermission("ask_ws_race", store.AskAnswer{OptionID: "allow_always", Decision: "approve", RememberScope: "session_tool"}) {
		t.Fatalf("ResolvePermission ask_ws_race returned false")
	}
	if !hook1.Load() {
		t.Fatalf("expected onBeforeResolvePermissionGrant hook to execute")
	}
	if mgr.hasSessionToolPermission(crewJam.ID, "edit_file") {
		t.Fatalf("session grant MUST NOT be written after concurrent workspace revocation")
	}
	if dec := <-ch1; !dec.cancelled {
		t.Fatalf("expected stale ask_ws_race response cancelled after workspace drift, got %+v", dec)
	}
	select {
	case dec := <-chPeer:
		t.Fatalf("expected peer ask NOT batch-approved after workspace revocation, got %+v", dec)
	default:
	}

	// Subcase 2: Concurrent InvalidateSession bumping sessionGen rejects stale grant even when store version matches.
	if _, sErr := st.SetJamWorkspace(capJam.ID, wsDir, []string{extraDir}); sErr != nil {
		t.Fatalf("restore capJam workspace: %v", sErr)
	}
	crewJam, _ = st.GetJam(crewJam.ID)
	var hook2 atomic.Bool
	mgr.onBeforeResolvePermissionGrant = func(jamID, askID string) {
		if askID == "ask_inv_race" && hook2.CompareAndSwap(false, true) {
			mgr.InvalidateSession(crewJam.ID)
		}
	}
	ch2 := make(chan permissionDecision, 1)
	mgr.mu.Lock()
	curGen := mgr.sessionGen[crewJam.ID]
	mgr.permissions["ask_inv_race"] = makePending("ask_inv_race", curGen, ch2)
	mgr.mu.Unlock()

	if !mgr.ResolvePermission("ask_inv_race", store.AskAnswer{OptionID: "allow_always", Decision: "approve", RememberScope: "session_tool"}) {
		t.Fatalf("ResolvePermission ask_inv_race returned false")
	}
	if !hook2.Load() {
		t.Fatalf("expected second hook execution")
	}
	if mgr.hasSessionToolPermission(crewJam.ID, "edit_file") {
		t.Fatalf("session grant MUST NOT be retained after concurrent InvalidateSession")
	}
	if dec := <-ch2; !dec.cancelled {
		t.Fatalf("expected stale ask_inv_race response cancelled after session invalidation, got %+v", dec)
	}

	// Subcase 3: Even plain allow_once MUST be rejected if creation-time versionChecks drifted after directory revocation.
	crewJam, _ = st.GetJam(crewJam.ID)
	mgr.onBeforeResolvePermissionGrant = nil
	ch3 := make(chan permissionDecision, 1)
	p3 := makePending("ask_once_stale_ws", mgr.sessionGen[crewJam.ID], ch3)
	p3.versionChecks = mgr.buildWorkspaceVersionChecks(crewJam)
	mgr.mu.Lock()
	mgr.permissions["ask_once_stale_ws"] = p3
	mgr.mu.Unlock()
	if _, sErr := st.SetJamWorkspace(capJam.ID, wsDir, []string{}); sErr != nil {
		t.Fatalf("revoke capJam extraDir: %v", sErr)
	}
	if !mgr.ResolvePermission("ask_once_stale_ws", store.AskAnswer{OptionID: "allow_once", Decision: "approve"}) {
		t.Fatalf("ResolvePermission ask_once_stale_ws returned false")
	}
	if dec := <-ch3; !dec.cancelled {
		t.Fatalf("expected allow_once rejected after creation-time workspace version drift, got %+v", dec)
	}
}

func TestPermissionModeDowngradeAtomicallyBlocksFastPathAndApproval(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "降级竞态测试船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "auto",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "降级竞态测试船员",
		WorkspacePath: wsDir,
		AcpMode:       "auto",
	})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	var crewClient *richMockACPClient
	factory := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onSetConfig = func(_ context.Context, _ *richMockACPClient, _ string, configID, value string) (*acp.SetConfigOptionResult, error) {
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			}
			c.onPrompt = func(_ context.Context, mc *richMockACPClient, sessionID string, _ []acp.ContentBlock) (*acp.PromptResult, error) {
				crewClient = mc
				mc.opts.OnPermissionRequest(json.RawMessage(`"perm-fast-race"`), acp.PermissionRequest{
					SessionID: sessionID,
					ToolCall: acp.PermissionToolCall{
						ToolCallID: "tc-fast-race",
						Name:       "run_command",
						Kind:       "execute",
						Title:      "Run command fast race",
						RawInput:   json.RawMessage(`{"command":"go test ./..."}`),
					},
					Options: []acp.PermissionOption{
						{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
						{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
					},
				})
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}
	mgr := newACPManager(st, factory, newFakeACPBus())
	defer mgr.Shutdown()

	// Subcase A: Concurrent Captain mode downgrade (auto -> plan) before fast-path WithReadLockIfVersions cancels fast-path approval.
	var fastHookRan atomic.Bool
	mgr.onBeforeFastPathPermissionRespond = func(jamID string) {
		if jamID == crewJam.ID && fastHookRan.CompareAndSwap(false, true) {
			if _, cfgErr := mgr.SetConfig(context.Background(), capJam.ID, "mode", "plan"); cfgErr != nil {
				t.Errorf("concurrent SetConfig(mode=plan) failed: %v", cfgErr)
			}
		}
	}
	if err := mgr.EnqueuePrompt(crewJam.ID, PromptRequest{Text: "fast path downgrade race"}); err != nil {
		t.Fatalf("EnqueuePrompt crewJam: %v", err)
	}
	waitUntil(t, 5*time.Second, "fast path race turn finishes", func() bool {
		j, _ := st.GetJam(crewJam.ID)
		return fastHookRan.Load() && !mgr.isQueueWorkerRunning(crewJam.ID) && j.AcpMode == "plan"
	})
	if crewClient == nil {
		t.Fatalf("expected crewClient recorded")
	}
	crewClient.mu.Lock()
	fastResps := append([]mockPermResp(nil), crewClient.permResponses...)
	crewClient.mu.Unlock()
	if len(fastResps) != 1 || !fastResps[0].cancelled || fastResps[0].optionID != "" {
		t.Fatalf("expected fast-path auto-allow cancelled after concurrent mode downgrade, got %+v", fastResps)
	}
	mgr.onBeforeFastPathPermissionRespond = nil

	// Subcase B: Post-wait approval cancelled after concurrent mode downgrade AND session grants evicted.
	cap2, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "降级授权回收船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "default",
	})
	if err != nil {
		t.Fatalf("CreateCaptain cap2: %v", err)
	}
	crew2, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     cap2.ID,
		Title:         "降级授权回收船员",
		WorkspacePath: wsDir,
		AcpMode:       "default",
	})
	if err != nil {
		t.Fatalf("CreateCrew crew2: %v", err)
	}

	var postWaitHookRan atomic.Bool
	mgr.mu.Lock()
	mgr.permissionGrants[crew2.ID] = map[string]bool{"run_command:go": true}
	mgr.mu.Unlock()

	var crew2Client *richMockACPClient
	var turnCount atomic.Int32
	factory2 := &richMockFactory{
		setup: func(_ int, c *richMockACPClient) {
			c.onSetConfig = func(_ context.Context, _ *richMockACPClient, _ string, configID, value string) (*acp.SetConfigOptionResult, error) {
				return &acp.SetConfigOptionResult{
					ConfigOptions: []acp.ConfigOption{{ID: configID, CurrentValue: value}},
				}, nil
			}
			c.onPrompt = func(_ context.Context, mc *richMockACPClient, sessionID string, _ []acp.ContentBlock) (*acp.PromptResult, error) {
				crew2Client = mc
				n := turnCount.Add(1)
				if n == 1 {
					mc.opts.OnPermissionRequest(json.RawMessage(`"perm-post-wait"`), acp.PermissionRequest{
						SessionID: sessionID,
						ToolCall: acp.PermissionToolCall{
							ToolCallID: "tc-post-wait",
							Name:       "edit_file",
							Kind:       "edit",
							Title:      "Edit file under default",
							RawInput:   json.RawMessage(`{"path":"` + filepath.ToSlash(filepath.Join(wsDir, "a.go")) + `"}`),
						},
						Options: []acp.PermissionOption{
							{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
							{OptionID: "reject_once", Name: "拒绝", Kind: "reject_once"},
						},
					})
					waitUntil(t, 5*time.Second, "post-wait permission responded", func() bool {
						mc.mu.Lock()
						defer mc.mu.Unlock()
						return len(mc.permResponses) >= 1
					})
				}
				return &acp.PromptResult{StopReason: "end_turn"}, nil
			}
		},
	}
	mgr2 := newACPManager(st, factory2, newFakeACPBus())
	defer mgr2.Shutdown()
	mgr2.mu.Lock()
	mgr2.permissionGrants[crew2.ID] = map[string]bool{"run_command:go": true}
	mgr2.mu.Unlock()
	mgr2.onBeforePostWaitPermissionRespond = func(jamID, _ string) {
		if jamID == crew2.ID && postWaitHookRan.CompareAndSwap(false, true) {
			if _, cfgErr := mgr2.SetConfig(context.Background(), cap2.ID, "mode", "plan"); cfgErr != nil {
				t.Errorf("post-wait concurrent SetConfig(mode=plan) failed: %v", cfgErr)
			}
		}
	}

	if err := mgr2.EnqueuePrompt(crew2.ID, PromptRequest{Text: "post wait downgrade race"}); err != nil {
		t.Fatalf("EnqueuePrompt crew2: %v", err)
	}
	waitUntil(t, 5*time.Second, "live edit_file ask created for crew2", func() bool {
		return len(st.ListAsks(crew2.ID, store.AskStatusLive)) == 1
	})
	liveAsk := st.ListAsks(crew2.ID, store.AskStatusLive)[0]
	_, _ = st.ResolveAsk(liveAsk.ID, store.AskAnswer{OptionID: "allow_once", Decision: "approve"})
	if !mgr2.ResolvePermission(liveAsk.ID, store.AskAnswer{OptionID: "allow_once", Decision: "approve"}) {
		t.Fatalf("expected ResolvePermission for liveAsk=%s to return true", liveAsk.ID)
	}
	waitUntil(t, 5*time.Second, "post wait race turn settles", func() bool {
		return postWaitHookRan.Load() && !mgr2.isQueueWorkerRunning(crew2.ID)
	})
	if crew2Client == nil {
		t.Fatalf("expected crew2Client recorded")
	}
	crew2Client.mu.Lock()
	postResps := append([]mockPermResp(nil), crew2Client.permResponses...)
	crew2Client.mu.Unlock()
	if len(postResps) != 1 || !postResps[0].cancelled || postResps[0].optionID != "" {
		t.Fatalf("expected post-wait approval cancelled after concurrent mode downgrade, got %+v", postResps)
	}
	if mgr2.hasSessionToolPermission(crew2.ID, "run_command:go") {
		t.Fatalf("expected session grant evicted after Captain downgraded Crew mode to plan")
	}
}
