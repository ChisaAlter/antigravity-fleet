package store

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestResolveDataDir(t *testing.T) {
	t.Setenv("CAPTAIN_DESKTOP_DATA_DIR", filepath.Join(t.TempDir(), "env-dir"))
	t.Setenv("APPDATA", filepath.Join(t.TempDir(), "appdata-dir"))

	overrideDir := filepath.Join(t.TempDir(), "override-dir")
	if got := ResolveDataDir(overrideDir); got != overrideDir {
		t.Fatalf("expected override %q, got %q", overrideDir, got)
	}

	envExpected := os.Getenv("CAPTAIN_DESKTOP_DATA_DIR")
	if got := ResolveDataDir(""); got != envExpected {
		t.Fatalf("expected env dir %q, got %q", envExpected, got)
	}

	t.Setenv("CAPTAIN_DESKTOP_DATA_DIR", "")
	appExpected := filepath.Join(os.Getenv("APPDATA"), "WhiteholeDesktop")
	if got := ResolveDataDir(""); got != appExpected {
		t.Fatalf("expected APPDATA dir %q, got %q", appExpected, got)
	}
}

func TestV3CleanInitNoBakOnMissingCorruptAndLegacySchema(t *testing.T) {
	t.Run("missing_and_defaults", func(t *testing.T) {
		dir := t.TempDir()
		st, err := New(dir)
		if err != nil {
			t.Fatalf("New on empty dir failed: %v", err)
		}
		snap := st.Snapshot()
		if snap.SchemaVersion != SchemaVersion {
			t.Fatalf("expected schemaVersion %d, got %d", SchemaVersion, snap.SchemaVersion)
		}
		if DefaultMode != "accept-edits" {
			t.Fatalf("expected DefaultMode to be %q, got %q", "accept-edits", DefaultMode)
		}
		if snap.Settings.DefaultModel != DefaultModel ||
			snap.Settings.DefaultMode != "accept-edits" ||
			snap.Settings.DispatchMode != DefaultDispatchMode ||
			!snap.Settings.AutoWakeCaptain ||
			snap.Settings.MaxConcurrentCrew != DefaultMaxCrew ||
			snap.Settings.AutoCompactAt != DefaultCompactAt ||
			snap.Settings.ThemePreference != DefaultTheme {
			t.Fatalf("unexpected v3 default settings: %+v", snap.Settings)
		}

		raw, err := json.Marshal(snap)
		if err != nil {
			t.Fatalf("marshal snapshot: %v", err)
		}
		text := string(raw)
		for _, needle := range []string{
			`"schemaVersion":3`,
			`"captains":[]`,
			`"jams":[]`,
			`"cards":[]`,
			`"tasks":[]`,
			`"asks":[]`,
			`"worktrees":[]`,
			`"knownProjects":[]`,
			`"defaultMode":"accept-edits"`,
			`"dispatchMode":"auto_async"`,
			`"autoWakeCaptain":true`,
			`"maxConcurrentCrew":3`,
		} {
			if !strings.Contains(text, needle) {
				t.Fatalf("snapshot JSON missing %s in: %s", needle, text)
			}
		}

		// Clearing DefaultMode via UpdateSettings falls back to DefaultMode ("accept-edits").
		healedSettings, err := st.UpdateSettings(func(s *AppSettings) {
			s.DefaultMode = "   "
		})
		if err != nil {
			t.Fatalf("UpdateSettings clear DefaultMode failed: %v", err)
		}
		if healedSettings.DefaultMode != DefaultMode {
			t.Fatalf("expected cleared DefaultMode to fall back to %q, got %q", DefaultMode, healedSettings.DefaultMode)
		}

		// New captain and crew without explicit AcpMode inherit DefaultMode ("accept-edits").
		capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "默认全自动船长"})
		if err != nil {
			t.Fatalf("CreateCaptain default mode failed: %v", err)
		}
		if capJam.AcpMode != DefaultMode {
			t.Fatalf("expected new captain AcpMode=%q, got %q", DefaultMode, capJam.AcpMode)
		}
		crewJam, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "默认全自动船员"})
		if err != nil {
			t.Fatalf("CreateCrew default mode failed: %v", err)
		}
		if crewJam.AcpMode != DefaultMode {
			t.Fatalf("expected new crew AcpMode=%q, got %q", DefaultMode, crewJam.AcpMode)
		}
	})

	t.Run("corrupt_state_resets_without_bak", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, stateFileName), []byte("{corrupt json!!!"), 0o600); err != nil {
			t.Fatalf("write corrupt state.json: %v", err)
		}
		st, err := New(dir)
		if err != nil {
			t.Fatalf("New on corrupt state.json failed: %v", err)
		}
		if len(st.ListJams()) != 0 || len(st.ListCaptains()) != 0 {
			t.Fatalf("expected empty clean state after corrupt reset")
		}
		assertNoBakOrTmpFiles(t, dir)
		raw, err := os.ReadFile(filepath.Join(dir, stateFileName))
		if err != nil {
			t.Fatalf("read reset state.json: %v", err)
		}
		var probe struct {
			SchemaVersion int `json:"schemaVersion"`
		}
		if err := json.Unmarshal(raw, &probe); err != nil || probe.SchemaVersion != SchemaVersion {
			t.Fatalf("expected state.json rewritten to v3, got: %s (err=%v)", string(raw), err)
		}
	})

	t.Run("legacy_schema_v1_and_v2_reset_without_bak", func(t *testing.T) {
		for _, legacyJSON := range []string{
			`{"version":1,"jams":[{"id":"jam_old","title":"legacy"}]}`,
			`{"schemaVersion":2,"jams":[{"id":"jam_v2","title":"v2"}]}`,
		} {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, stateFileName), []byte(legacyJSON), 0o600); err != nil {
				t.Fatalf("write legacy state.json: %v", err)
			}
			st, err := New(dir)
			if err != nil {
				t.Fatalf("New on legacy schema failed: %v", err)
			}
			if len(st.ListJams()) != 0 {
				t.Fatalf("expected legacy jams discarded cleanly, got %d", len(st.ListJams()))
			}
			assertNoBakOrTmpFiles(t, dir)
		}
	})
}

func TestStartupSelfHealAndTempSweep(t *testing.T) {
	dir := t.TempDir()
	sessionsDir := filepath.Join(dir, sessionsDirName)
	drivesDir := filepath.Join(dir, drivesDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		t.Fatalf("mkdir sessions: %v", err)
	}
	if err := os.MkdirAll(drivesDir, 0o755); err != nil {
		t.Fatalf("mkdir drives: %v", err)
	}

	// Plant leftover .tmp.* files across dataDir, sessions/, drives/.
	tmpFiles := []string{
		filepath.Join(dir, "state.json.tmp.abcdef"),
		filepath.Join(sessionsDir, "cap_1.jsonl.tmp.123456"),
		filepath.Join(drivesDir, "AGENTS.md.tmp.999999"),
	}
	for _, tf := range tmpFiles {
		if err := os.WriteFile(tf, []byte("stale"), 0o600); err != nil {
			t.Fatalf("plant tmp file %s: %v", tf, err)
		}
	}

	seed := persistedState{
		SchemaVersion: SchemaVersion,
		LatestSeq:     10,
		Jams: []Jam{
			{ID: "cap_1", Code: "CAP-1", Role: RoleCaptain, Title: "C1", Status: JamStatusWorking, ActiveRunStartedAt: "2026-11-26T00:00:00.000Z"},
			{ID: "crew_1", Code: "CREW-1", Role: RoleCrew, CaptainID: "cap_1", Title: "W1", Status: "running", ActiveRunStartedAt: "2026-11-26T00:00:00.000Z"},
			{ID: "crew_wait", Code: "CREW-WAIT", Role: RoleCrew, CaptainID: "cap_1", Title: "W-Wait", Status: JamStatusWaiting, FinalState: "pending_user", ActiveRunStartedAt: "2026-11-26T00:00:00.000Z"},
			{ID: "crew_2", Code: "CREW-2", Role: RoleCrew, CaptainID: "cap_1", Title: "W2", Status: JamStatusDone},
		},
		Asks: []PendingAsk{
			{ID: "ask_live", JamID: "crew_1", CaptainID: "cap_1", Kind: AskKindPermission, Status: AskStatusLive, Title: "Allow"},
			{ID: "ask_ans", JamID: "crew_2", CaptainID: "cap_1", Kind: AskKindClarify, Status: AskStatusAnswered, Title: "Done", ResolvedAt: "2026-11-26T00:01:00.000Z"},
		},
		Settings: defaultAppSettings(),
	}
	raw, _ := json.MarshalIndent(seed, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, stateFileName), raw, 0o600); err != nil {
		t.Fatalf("write seed state: %v", err)
	}

	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// Verify temp files were swept.
	for _, tf := range tmpFiles {
		if _, err := os.Stat(tf); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected temp file %s to be swept, stat err=%v", tf, err)
		}
	}

	// Verify jams healed (working, running, and waiting -> idle + finalState=interrupted).
	j1, ok := st.GetJam("cap_1")
	if !ok || j1.Status != JamStatusIdle || j1.FinalState != "interrupted" || j1.ActiveRunStartedAt != "" {
		t.Fatalf("expected cap_1 healed to idle/interrupted without activeRunStartedAt, got %+v", j1)
	}
	j2, ok := st.GetJam("crew_1")
	if !ok || j2.Status != JamStatusIdle || j2.FinalState != "interrupted" || j2.ActiveRunStartedAt != "" {
		t.Fatalf("expected crew_1 (running) healed to idle/interrupted, got %+v", j2)
	}
	jw, ok := st.GetJam("crew_wait")
	if !ok || jw.Status != JamStatusIdle || jw.FinalState != "interrupted" || jw.ActiveRunStartedAt != "" {
		t.Fatalf("expected crew_wait (waiting) healed to idle/interrupted, got %+v", jw)
	}
	j3, ok := st.GetJam("crew_2")
	if !ok || j3.Status != JamStatusDone {
		t.Fatalf("expected crew_2 to remain done, got %+v", j3)
	}

	// Verify interruptedNotices populated in store & snapshot, and ClearInterruptedNotices works.
	notices := st.InterruptedNotices()
	if len(notices) != 3 {
		t.Fatalf("expected 3 interruptedNotices, got %d: %+v", len(notices), notices)
	}
	snap := st.Snapshot()
	if len(snap.InterruptedNotices) != 3 {
		t.Fatalf("expected 3 interruptedNotices in snapshot, got %d", len(snap.InterruptedNotices))
	}
	foundWaitNotice := false
	for _, n := range snap.InterruptedNotices {
		if n.JamID == "crew_wait" && n.PreviousStatus == JamStatusWaiting && n.CaptainID == "cap_1" && n.Code == "CREW-WAIT" {
			foundWaitNotice = true
		}
	}
	if !foundWaitNotice {
		t.Fatalf("expected crew_wait interrupted notice with previousStatus=waiting, got %+v", snap.InterruptedNotices)
	}
	st.ClearInterruptedNotices()
	if len(st.InterruptedNotices()) != 0 || len(st.Snapshot().InterruptedNotices) != 0 {
		t.Fatalf("expected interruptedNotices cleared")
	}

	// Verify asks healed.
	a1, ok := st.GetAsk("ask_live")
	if !ok || a1.Status != AskStatusDismissed || a1.ResolvedAt == "" {
		t.Fatalf("expected ask_live healed to dismissed with ResolvedAt, got %+v", a1)
	}
	a2, ok := st.GetAsk("ask_ans")
	if !ok || a2.Status != AskStatusAnswered {
		t.Fatalf("expected ask_ans to remain answered, got %+v", a2)
	}
}

func TestJSONLEventShardingAndReload(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "日志船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	crewJam, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "流式船员"})
	if err != nil {
		t.Fatalf("CreateCrew failed: %v", err)
	}

	statePath := filepath.Join(dir, stateFileName)
	beforeInfo, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("stat state.json: %v", err)
	}
	beforeRaw, _ := os.ReadFile(statePath)
	if strings.Contains(string(beforeRaw), "eventsByJam") {
		t.Fatalf("state.json must not contain eventsByJam")
	}

	// Append 40 events including a >128KB payload to verify bufio.Reader handles large lines.
	bigText := strings.Repeat("A", 140*1024)
	var lastSeq int64
	for i := 1; i <= 40; i++ {
		text := fmt.Sprintf("msg-%d", i)
		if i == 20 {
			text = bigText
		}
		ev, err := st.AppendEvent(crewJam.ID, "message", map[string]any{
			"actor": Actor{Type: "user"},
			"text":  text,
			"index": i,
		})
		if err != nil {
			t.Fatalf("AppendEvent #%d failed: %v", i, err)
		}
		if ev.Seq <= lastSeq {
			t.Fatalf("seq not monotonic: prev=%d cur=%d", lastSeq, ev.Seq)
		}
		lastSeq = ev.Seq
	}

	// Verify state.json was NOT rewritten during AppendEvent calls.
	afterInfo, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("stat state.json after append: %v", err)
	}
	if afterInfo.Size() != beforeInfo.Size() || !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatalf("state.json should not be rewritten by AppendEvent (before=%d/%v, after=%d/%v)",
			beforeInfo.Size(), beforeInfo.ModTime(), afterInfo.Size(), afterInfo.ModTime())
	}

	// Verify sessions/<jamId>.jsonl exists and GetEvents works with and without limit.
	logPath := filepath.Join(dir, sessionsDirName, crewJam.ID+".jsonl")
	if _, err := os.Stat(logPath); err != nil {
		t.Fatalf("expected session jsonl file %s: %v", logPath, err)
	}

	allEvts, err := st.GetEvents(crewJam.ID, 0)
	if err != nil || len(allEvts) != 40 {
		t.Fatalf("expected 40 events, got len=%d err=%v", len(allEvts), err)
	}
	tailEvts, err := st.GetEvents(crewJam.ID, 5)
	if err != nil || len(tailEvts) != 5 || tailEvts[0].Seq != 36 || tailEvts[4].Seq != 40 {
		t.Fatalf("unexpected tail events: len=%d err=%v first=%+v", len(tailEvts), err, tailEvts)
	}

	since := st.EventsSince(35, capJam.ID)
	if len(since) != 5 || since[0].Seq != 36 {
		t.Fatalf("unexpected EventsSince(35): len=%d", len(since))
	}

	// Reload from disk and verify LatestSeq recovers from JSONL and continues monotonically.
	reloaded, err := New(dir)
	if err != nil {
		t.Fatalf("reload New failed: %v", err)
	}
	if reloaded.LatestSeq() != 40 {
		t.Fatalf("expected recovered LatestSeq=40, got %d", reloaded.LatestSeq())
	}
	ev41, err := reloaded.AppendEvent(crewJam.ID, "assistant", map[string]any{"text": "post-reload"})
	if err != nil || ev41.Seq != 41 {
		t.Fatalf("expected seq=41 after reload, got seq=%d err=%v", ev41.Seq, err)
	}

	// DeleteEvents removes the file cleanly.
	if err := reloaded.DeleteEvents(crewJam.ID); err != nil {
		t.Fatalf("DeleteEvents failed: %v", err)
	}
	if _, err := os.Stat(logPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected jsonl removed after DeleteEvents, err=%v", err)
	}
	emptyEvts, err := reloaded.GetEvents(crewJam.ID, 0)
	if err != nil || len(emptyEvts) != 0 {
		t.Fatalf("expected empty events after delete, got len=%d err=%v", len(emptyEvts), err)
	}
}

func TestConcurrentUpdateJamCaptainAndTask(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "并发船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	task, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "并发任务"})
	if err != nil {
		t.Fatalf("CreateTask failed: %v", err)
	}

	const workers = 24
	var wg sync.WaitGroup
	wg.Add(workers * 3)

	for i := 0; i < workers; i++ {
		idx := i
		go func() {
			defer wg.Done()
			_, ok := st.UpdateJam(capJam.ID, func(j *Jam) {
				if j.Usage == nil {
					j.Usage = &TokenUsage{}
				}
				j.Usage.InputTokens += 10
				j.AdditionalDirs = append(j.AdditionalDirs, fmt.Sprintf("dir-%d", idx))
			})
			if !ok {
				t.Errorf("UpdateJam returned false for worker %d", idx)
			}
		}()

		go func() {
			defer wg.Done()
			_, ok := st.UpdateCaptain(capJam.ID, func(c *CaptainMeta) {
				c.CrewIDs = append(c.CrewIDs, fmt.Sprintf("crew_%d", idx))
			})
			if !ok {
				t.Errorf("UpdateCaptain returned false for worker %d", idx)
			}
		}()

		go func() {
			defer wg.Done()
			_, ok := st.UpdateTask(task.ID, func(tk *CaptainTask) {
				tk.BlockedBy = append(tk.BlockedBy, fmt.Sprintf("dep_%d", idx))
			})
			if !ok {
				t.Errorf("UpdateTask returned false for worker %d", idx)
			}
		}()
	}
	wg.Wait()

	gotJam, ok := st.GetJam(capJam.ID)
	if !ok || gotJam.Usage == nil || gotJam.Usage.InputTokens != workers*10 || len(gotJam.AdditionalDirs) != workers {
		t.Fatalf("lost UpdateJam updates: usage=%+v dirs=%d", gotJam.Usage, len(gotJam.AdditionalDirs))
	}
	gotCap, ok := st.GetCaptain(capJam.ID)
	if !ok || len(gotCap.CrewIDs) != workers {
		t.Fatalf("lost UpdateCaptain updates: crewIds=%d", len(gotCap.CrewIDs))
	}
	gotTask, ok := st.GetTask(task.ID)
	if !ok || len(gotTask.BlockedBy) != workers {
		t.Fatalf("lost UpdateTask updates: blockedBy=%d", len(gotTask.BlockedBy))
	}

	// Reload from disk to ensure persisted JSON matches without corruption.
	reloaded, err := New(dir)
	if err != nil {
		t.Fatalf("reload after concurrent updates failed: %v", err)
	}
	reJam, _ := reloaded.GetJam(capJam.ID)
	if reJam.Usage == nil || reJam.Usage.InputTokens != workers*10 {
		t.Fatalf("reloaded jam usage mismatch: %+v", reJam.Usage)
	}
}

func TestCaptainTasksDependenciesAndComments(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "任务船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	crewJam, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "开发船员"})
	if err != nil {
		t.Fatalf("CreateCrew failed: %v", err)
	}

	t1, err := st.CreateTask(CreateTaskParams{
		CaptainID:   capJam.ID,
		Title:       "定义核心接口",
		Description: "设计 store v3",
		Priority:    TaskPriorityUrgent,
	})
	if err != nil {
		t.Fatalf("CreateTask t1 failed: %v", err)
	}
	if t1.Code != "TSK-1" || t1.Status != TaskStatusTodo || t1.Priority != TaskPriorityUrgent {
		t.Fatalf("unexpected t1: %+v", t1)
	}

	t2, err := st.CreateTask(CreateTaskParams{
		CaptainID:      capJam.ID,
		ParentID:       t1.ID,
		Title:          "接入调度器",
		Status:         TaskStatusWaiting,
		Priority:       TaskPriorityHigh,
		AssigneeCrewID: crewJam.ID,
		BlockedBy:      []string{t1.ID},
	})
	if err != nil {
		t.Fatalf("CreateTask t2 failed: %v", err)
	}
	if t2.Code != "TSK-2" || len(t2.BlockedBy) != 1 || t2.BlockedBy[0] != t1.ID {
		t.Fatalf("unexpected t2: %+v", t2)
	}

	t2, err = st.AddTaskComment(t2.ID, TaskComment{
		AuthorType: "captain",
		AuthorID:   capJam.ID,
		AuthorName: "任务船长",
		Body:       "等待 TSK-1 落盘后再启动",
	})
	if err != nil {
		t.Fatalf("AddTaskComment failed: %v", err)
	}
	if len(t2.Comments) != 1 || t2.Comments[0].ID == "" {
		t.Fatalf("expected 1 comment with generated ID, got %+v", t2.Comments)
	}

	t2, ok := st.UpdateTask(t2.ID, func(tk *CaptainTask) {
		tk.Status = TaskStatusInReview
		tk.AssigneeHuman = true
	})
	if !ok || t2.Status != TaskStatusInReview || !t2.AssigneeHuman {
		t.Fatalf("UpdateTask failed: %+v", t2)
	}

	if found, ok := st.GetTaskByCode(capJam.ID, "tsk-2"); !ok || found.ID != t2.ID {
		t.Fatalf("GetTaskByCode failed: ok=%v found=%+v", ok, found)
	}
	if list := st.ListTasks(capJam.ID, TaskStatusInReview); len(list) != 1 {
		t.Fatalf("ListTasks filtered expected 1, got %d", len(list))
	}

	// Deleting t1 clears BlockedBy reference from t2.
	deleted, err := st.DeleteTask(t1.ID)
	if err != nil || !deleted {
		t.Fatalf("DeleteTask t1 failed: deleted=%v err=%v", deleted, err)
	}
	t2After, ok := st.GetTask(t2.ID)
	if !ok || len(t2After.BlockedBy) != 0 {
		t.Fatalf("expected t2 BlockedBy cleaned after t1 delete, got %+v", t2After.BlockedBy)
	}
}

func TestPendingAskAndCardProjection(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "审批船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	crewJam, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "修改配置"})
	if err != nil {
		t.Fatalf("CreateCrew failed: %v", err)
	}
	st.UpdateJam(crewJam.ID, func(j *Jam) {
		j.Status = JamStatusWorking
	})

	ask, err := st.UpsertAsk(PendingAsk{
		JamID:       crewJam.ID,
		Kind:        AskKindPermission,
		Title:       "允许编辑 main.go？",
		Description: "修改启动参数",
		ToolName:    "replace_file_content",
		Locations:   []AskLocation{{Path: "desktop/cmd/main.go", Line: 42}},
		DiffPreview: &AskDiffPreview{Path: "desktop/cmd/main.go", OldText: "a", NewText: "b"},
		Options: []AskOption{
			{OptionID: "allow_once", Name: "允许一次", Kind: "allow_once"},
			{OptionID: "reject", Name: "拒绝", Kind: "reject_once"},
		},
	})
	if err != nil {
		t.Fatalf("UpsertAsk failed: %v", err)
	}
	if ask.CaptainID != capJam.ID || ask.Status != AskStatusLive {
		t.Fatalf("unexpected ask: %+v", ask)
	}

	crewCard, ok := st.BuildThreadCard(crewJam.ID)
	if !ok || !crewCard.Ask || !crewCard.NeedsYou {
		t.Fatalf("expected crew card Ask=true NeedsYou=true, got %+v", crewCard)
	}
	capCard, ok := st.BuildThreadCard(capJam.ID)
	if !ok || !capCard.CrewNeedsYou || capCard.CrewCount != 1 || capCard.ActiveCrewCount != 1 {
		t.Fatalf("unexpected captain card projection: %+v", capCard)
	}

	resolved, err := st.ResolveAsk(ask.ID, AskAnswer{OptionID: "allow_once", Decision: "approve"})
	if err != nil {
		t.Fatalf("ResolveAsk failed: %v", err)
	}
	if resolved.Status != AskStatusAnswered || resolved.ResolvedAt == "" || resolved.Answer == nil {
		t.Fatalf("unexpected resolved ask: %+v", resolved)
	}

	// Dispatch confirm ask + DismissAsk
	dispAsk, err := st.UpsertAsk(PendingAsk{
		JamID: capJam.ID,
		Kind:  AskKindDispatchConfirm,
		Title: "确认派发 2 名船员",
		DispatchPayload: &DispatchConfirmPayload{
			Reason: "并行实现",
			Tasks: []DispatchConfirmTask{
				{Title: "模块A", Brief: "实现A", UseWorktree: true},
				{Title: "模块B", Brief: "实现B"},
			},
		},
	})
	if err != nil {
		t.Fatalf("UpsertAsk dispatch_confirm failed: %v", err)
	}
	dismissed, err := st.DismissAsk(dispAsk.ID, "用户取消")
	if err != nil || dismissed.Status != AskStatusDismissed || dismissed.Answer == nil || dismissed.Answer.Note != "用户取消" {
		t.Fatalf("DismissAsk mismatch: %+v err=%v", dismissed, err)
	}
}

func TestCaptainDriveSixCategoriesAndSecurity(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	capJam, capMeta, err := st.CreateCaptain(CreateCaptainParams{Alias: "领航船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	if capMeta.DriveDir == "" || capJam.WorkspacePath != "" || capMeta.DefaultWorkspacePath != "" {
		t.Fatalf("expected unbound captain to keep empty WorkspacePath/DefaultWorkspacePath while initializing DriveDir, jam=%q defaultWs=%q drive=%q", capJam.WorkspacePath, capMeta.DefaultWorkspacePath, capMeta.DriveDir)
	}

	// 1. Verify all 6 categories initialized.
	files, err := st.ListDriveFiles(capJam.ID)
	if err != nil {
		t.Fatalf("ListDriveFiles failed: %v", err)
	}
	found := map[string]bool{}
	for _, f := range files {
		found[f.Path] = true
	}
	for _, want := range []string{"AGENTS.md", "CREW.md", "NOTES.md", "DIGEST.md", "skills", "reports"} {
		if !found[want] {
			t.Fatalf("captain drive missing %s (files=%+v)", want, files)
		}
	}

	agentsText, err := st.ReadDriveFile(capJam.ID, "AGENTS.md")
	if err != nil || !strings.Contains(agentsText, "领航船长") {
		t.Fatalf("unexpected AGENTS.md: err=%v text=%q", err, agentsText)
	}

	// 2. Write nested skill & report files, verify idempotent EnsureCaptainDrive does not overwrite edits.
	if _, err := st.WriteDriveFile(capJam.ID, "NOTES.md", "自定义笔记内容"); err != nil {
		t.Fatalf("WriteDriveFile NOTES.md failed: %v", err)
	}
	if info, err := st.WriteDriveFile(capJam.ID, "skills/release-sop.md", "# 发布流程\n"); err != nil || info.Category != "skills" {
		t.Fatalf("WriteDriveFile skill failed: info=%+v err=%v", info, err)
	}
	if info, err := st.WriteDriveFile(capJam.ID, "reports/crew-1.md", "# 验收报告\n"); err != nil || info.Category != "reports" {
		t.Fatalf("WriteDriveFile report failed: info=%+v err=%v", info, err)
	}

	if _, err := st.EnsureCaptainDrive(capJam.ID, "领航船长"); err != nil {
		t.Fatalf("idempotent EnsureCaptainDrive failed: %v", err)
	}
	notesAfter, err := st.ReadDriveFile(capJam.ID, "NOTES.md")
	if err != nil || notesAfter != "自定义笔记内容" {
		t.Fatalf("EnsureCaptainDrive overwrote existing NOTES.md: got %q", notesAfter)
	}

	// 3. Path traversal & escape attempts MUST be rejected.
	badPaths := []string{
		"",
		".",
		"..",
		"../state.json",
		`..\..\Windows\win.ini`,
		"skills/../../state.json",
		"/etc/passwd",
		`\Windows\System32\drivers\etc\hosts`,
		`C:\Windows\win.ini`,
		"C:relative.txt",
		"notes\x00.md",
	}
	for _, bp := range badPaths {
		if _, err := st.ReadDriveFile(capJam.ID, bp); err == nil {
			t.Fatalf("ReadDriveFile should reject %q", bp)
		}
		if _, err := st.WriteDriveFile(capJam.ID, bp, "pwn"); err == nil {
			t.Fatalf("WriteDriveFile should reject %q", bp)
		}
	}
	if _, err := st.ReadDriveFile("../evil", "AGENTS.md"); err == nil {
		t.Fatalf("ReadDriveFile should reject traversal captainID")
	}

	// 4. Symlink escape attempt (if OS permits creating symlinks without admin).
	outsideFile := filepath.Join(dir, "secret.txt")
	_ = os.WriteFile(outsideFile, []byte("top-secret"), 0o600)
	linkPath := filepath.Join(capMeta.DriveDir, "escape-link.txt")
	if err := os.Symlink(outsideFile, linkPath); err == nil {
		if _, rErr := st.ReadDriveFile(capJam.ID, "escape-link.txt"); rErr == nil {
			t.Fatalf("ReadDriveFile must reject symlink escaping drive root")
		}
		if _, wErr := st.WriteDriveFile(capJam.ID, "escape-link.txt", "overwrite"); wErr == nil {
			t.Fatalf("WriteDriveFile must reject symlink escaping drive root")
		}
		// ListDriveFiles must not expose escaping symlink.
		listed, lErr := st.ListDriveFiles(capJam.ID)
		if lErr != nil {
			t.Fatalf("ListDriveFiles failed: %v", lErr)
		}
		for _, item := range listed {
			if item.Path == "escape-link.txt" {
				t.Fatalf("ListDriveFiles leaked escaping symlink")
			}
		}
	}

	// 5. Deleting Captain cascades to crew, tasks, events, and drive dir.
	crewJam, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "随行船员"})
	if err != nil {
		t.Fatalf("CreateCrew failed: %v", err)
	}
	_, _ = st.AppendEvent(crewJam.ID, "message", map[string]any{"text": "hi"})
	_, _ = st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "关联任务"})

	deleted, err := st.DeleteJam(capJam.ID)
	if err != nil || !deleted {
		t.Fatalf("DeleteJam captain failed: deleted=%v err=%v", deleted, err)
	}
	if _, err := os.Stat(capMeta.DriveDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected captain drive removed on captain delete, err=%v", err)
	}
	if len(st.ListJams()) != 0 || len(st.ListTasks(capJam.ID, "")) != 0 {
		t.Fatalf("expected cascade cleanup of crew and tasks")
	}
}

func TestIsRestrictedSystemDir(t *testing.T) {
	restricted := []string{
		"",
		"   ",
		`C:\`,
		`C:`,
		`D:\`,
		`c:/`,
		`C:\Windows`,
		`C:\Windows\System32`,
		`C:\Windows\SysWOW64\drivers`,
		`C:\Program Files`,
		`C:\Program Files\Git`,
		`C:\Program Files (x86)`,
		`C:\ProgramData`,
		`C:\Users`,
		`/`,
		`/etc`,
		`/usr/local/bin`,
		`/System/Library`,
		`/Library/Preferences`,
		`/Applications`,
		`/private/etc`,
		`/Volumes`,
	}
	for _, p := range restricted {
		if !IsRestrictedSystemDir(p) {
			t.Errorf("expected IsRestrictedSystemDir(%q) == true", p)
		}
	}

	allowed := []string{
		t.TempDir(),
		`C:\Ai\agy-captain`,
		`C:\Users\alice\projects\demo`,
		`/Users/alice/projects/repo`,
		`/private/var/folders/ab/temp-ws`,
		`/tmp/my-repo`,
	}
	for _, p := range allowed {
		if IsRestrictedSystemDir(p) {
			t.Errorf("expected IsRestrictedSystemDir(%q) == false", p)
		}
	}

	// CreateCaptain must reject restricted system directory.
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	if _, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "非法目录船长",
		DefaultWorkspacePath: `C:\Windows\System32`,
	}); err == nil {
		t.Fatalf("CreateCaptain should reject restricted system dir")
	}
}

func TestSettingsAutoWakeFalseAndRecentWorkspaces(t *testing.T) {
	dir := t.TempDir()
	repoDir := filepath.Join(dir, "sample-repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitCmd(t, repoDir, "init")
	runGitCmd(t, repoDir, "config", "user.name", "Tester")
	runGitCmd(t, repoDir, "config", "user.email", "tester@example.com")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write readme: %v", err)
	}
	runGitCmd(t, repoDir, "add", "README.md")
	runGitCmd(t, repoDir, "commit", "-m", "init")

	dataDir := filepath.Join(dir, "data")
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	if _, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "项目船长",
		DefaultWorkspacePath: repoDir,
	}); err != nil {
		t.Fatalf("CreateCaptain with repo failed: %v", err)
	}

	updated, err := st.UpdateSettings(func(s *AppSettings) {
		s.ThemePreference = "dark"
		s.DispatchMode = "confirm"
		s.AutoWakeCaptain = false
		s.MaxConcurrentCrew = 5
	})
	if err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}
	if updated.AutoWakeCaptain || updated.DispatchMode != "confirm" || updated.ThemePreference != "dark" || updated.MaxConcurrentCrew != 5 {
		t.Fatalf("unexpected settings after update: %+v", updated)
	}

	for _, m := range st.Models() {
		if strings.HasPrefix(m.ID, "gemini-3.8-flash") || strings.HasPrefix(m.ID, "gemini-4-argon") {
			t.Fatalf("unexpected deprecated model in DefaultAntigravityModels: %+v", m)
		}
	}

	st.SetRuntimeStatus(RuntimeEnvironmentStatus{
		AcpReady:   true,
		AcpVersion: "1.5.17",
		AcpTier:    "Google AI Ultra",
		Transport:  "acp-stdio",
	})
	st.SetDiscoveredModels([]AntigravityModelInfo{
		{ID: "gemini-custom-acp", DisplayName: "Gemini Custom ACP", Group: "Partner", Reasoning: "high"},
	})

	reloaded, err := New(dataDir)
	if err != nil {
		t.Fatalf("reload New failed: %v", err)
	}
	reSettings := reloaded.GetSettings()
	if reSettings.AutoWakeCaptain {
		t.Fatalf("AutoWakeCaptain=false should persist across reload")
	}
	if reSettings.DispatchMode != "confirm" || reSettings.ThemePreference != "dark" {
		t.Fatalf("reloaded settings mismatch: %+v", reSettings)
	}
	if rt := reloaded.GetRuntimeStatus(); !rt.AcpReady || rt.AcpVersion != "1.5.17" || rt.AcpTier != "Google AI Ultra" {
		t.Fatalf("reloaded runtimeStatus mismatch: %+v", rt)
	}
	reloadedModels := reloaded.Models()
	if len(reloadedModels) != 1 || reloadedModels[0].ID != "gemini-custom-acp" {
		t.Fatalf("expected authoritative discovered models after reload, got %+v", reloadedModels)
	}

	recent := reloaded.ListRecentWorkspaces()
	if len(recent) != 1 || !recent[0].IsGit || recent[0].Branch == "" {
		t.Fatalf("expected 1 git workspace with branch, got %+v", recent)
	}
	assertNoBakOrTmpFiles(t, dataDir)
}

func assertNoBakOrTmpFiles(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir %s: %v", dir, err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if strings.Contains(name, ".bak") || strings.Contains(name, ".tmp.") {
			t.Fatalf("unexpected leftover file in %s: %s", dir, name)
		}
	}
}

func runGitCmd(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	hideTestCmdWindow(cmd)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
}

func TestCreateCaptainWritesDescriptionToAgentsMDAndRemovesContradiction(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	desc := "负责前端组件体系重构、视觉回归验收与性能优化拆单。"
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:       "前端领航船长",
		Description: desc,
	})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	agentsMD, err := st.ReadDriveFile(capJam.ID, "AGENTS.md")
	if err != nil {
		t.Fatalf("ReadDriveFile AGENTS.md failed: %v", err)
	}
	if !strings.Contains(agentsMD, "## 职责定位") {
		t.Fatalf("expected AGENTS.md to contain ## 职责定位, got:\n%s", agentsMD)
	}
	if !strings.Contains(agentsMD, desc) {
		t.Fatalf("expected AGENTS.md to contain description %q, got:\n%s", desc, agentsMD)
	}
	if strings.Contains(agentsMD, "秒级只读摸底") {
		t.Fatalf("AGENTS.md must not contain old contradictory clause 秒级只读摸底:\n%s", agentsMD)
	}
}

func TestTaskDAGCycleDetectionAndUnlockByDone(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "DAG船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	tA, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "Task A", Status: TaskStatusInProgress})
	if err != nil {
		t.Fatalf("CreateTask A: %v", err)
	}
	tB, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "Task B", Status: TaskStatusWaiting, BlockedBy: []string{tA.ID}})
	if err != nil {
		t.Fatalf("CreateTask B: %v", err)
	}
	tC, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "Task C", Status: TaskStatusWaiting, BlockedBy: []string{tB.ID}})
	if err != nil {
		t.Fatalf("CreateTask C: %v", err)
	}
	tD, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "Task D", Status: TaskStatusTodo, BlockedBy: []string{tA.ID, tB.ID}})
	if err != nil {
		t.Fatalf("CreateTask D: %v", err)
	}

	// Self-loop rejected.
	if err := st.ValidateTaskDAG(tA.ID, []string{tA.ID}); !errors.Is(err, ErrTaskCycle) {
		t.Fatalf("expected ErrTaskCycle for self-loop, got %v", err)
	}
	// 2-node cycle A -> B -> A rejected via UpdateTaskWithInput.
	if _, err := st.UpdateTaskWithInput(tA.ID, UpdateTaskInput{BlockedBy: &[]string{tB.ID}}); !errors.Is(err, ErrTaskCycle) {
		t.Fatalf("expected ErrTaskCycle for 2-node cycle, got %v", err)
	}
	// 3-node cycle A -> C -> B -> A rejected via UpdateTaskWithInput and UpdateTask.
	if _, err := st.UpdateTaskWithInput(tA.ID, UpdateTaskInput{BlockedBy: &[]string{tC.ID}}); !errors.Is(err, ErrTaskCycle) {
		t.Fatalf("expected ErrTaskCycle for 3-node cycle, got %v", err)
	}
	if _, ok := st.UpdateTask(tA.ID, func(tk *CaptainTask) {
		tk.BlockedBy = []string{tC.ID}
	}); ok {
		t.Fatalf("expected UpdateTask to reject cycle")
	}

	// Mark A done -> B unlocks, D still blocked by B, C still blocked by B.
	doneStatus := TaskStatusDone
	if _, err := st.UpdateTaskWithInput(tA.ID, UpdateTaskInput{Status: &doneStatus}); err != nil {
		t.Fatalf("mark A done: %v", err)
	}
	unlockedAfterA := st.FindUnlockedTasksByDone(capJam.ID, tA.ID)
	if len(unlockedAfterA) != 1 || unlockedAfterA[0].ID != tB.ID {
		t.Fatalf("expected only B unlocked after A done, got %+v", unlockedAfterA)
	}

	// Mark B done -> C (waiting) and D (todo) both unlock!
	if _, err := st.UpdateTaskWithInput(tB.ID, UpdateTaskInput{Status: &doneStatus}); err != nil {
		t.Fatalf("mark B done: %v", err)
	}
	unlockedAfterB := st.FindUnlockedTasksByDone(capJam.ID, tB.ID)
	if len(unlockedAfterB) != 2 {
		t.Fatalf("expected C and D unlocked after B done, got %+v", unlockedAfterB)
	}
	gotIDs := map[string]bool{}
	for _, u := range unlockedAfterB {
		gotIDs[u.ID] = true
	}
	if !gotIDs[tC.ID] || !gotIDs[tD.ID] {
		t.Fatalf("expected unlocked set {C, D}, got %+v", unlockedAfterB)
	}
}

func TestUpdateTaskExplicitClearAndValidation(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, _ := st.CreateCaptain(CreateCaptainParams{Alias: "清空字段船长"})
	crewJam, _, _ := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "船员"})
	parent, _ := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "父任务"})
	child, err := st.CreateTask(CreateTaskParams{
		CaptainID:      capJam.ID,
		ParentID:       parent.ID,
		OwnerJamID:     capJam.ID,
		AssigneeCrewID: crewJam.ID,
		Title:          "子任务",
	})
	if err != nil {
		t.Fatalf("CreateTask child: %v", err)
	}
	if child.OwnerJamID != capJam.ID || child.ParentID != parent.ID || child.AssigneeCrewID != crewJam.ID {
		t.Fatalf("unexpected child fields: %+v", child)
	}

	// Reject invalid status/priority.
	badStatus := "completed"
	if _, err := st.UpdateTaskWithInput(child.ID, UpdateTaskInput{Status: &badStatus}); !errors.Is(err, ErrInvalidTaskField) {
		t.Fatalf("expected ErrInvalidTaskField for bad status, got %v", err)
	}
	badPrio := "super_urgent"
	if _, err := st.UpdateTaskWithInput(child.ID, UpdateTaskInput{Priority: &badPrio}); !errors.Is(err, ErrInvalidTaskField) {
		t.Fatalf("expected ErrInvalidTaskField for bad priority, got %v", err)
	}

	// Explicitly clear ParentID, AssigneeCrewID, OwnerJamID.
	updated, err := st.UpdateTaskWithInput(child.ID, UpdateTaskInput{
		ClearParentID:       true,
		ClearAssigneeCrewID: true,
		ClearOwnerJamID:     true,
	})
	if err != nil {
		t.Fatalf("UpdateTaskWithInput clear failed: %v", err)
	}
	if updated.ParentID != "" || updated.AssigneeCrewID != "" || updated.OwnerJamID != "" {
		t.Fatalf("expected ParentID/AssigneeCrewID/OwnerJamID cleared, got %+v", updated)
	}
}

func TestUnarchiveCrewResetContextPersonActiveAndCardWaitingConsistency(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, _ := st.CreateCaptain(CreateCaptainParams{Alias: "状态船长"})
	crewJam, _, _ := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "归档船员"})

	// Waiting crew without live ask must still set both crewCard.NeedsYou and capCard.CrewNeedsYou!
	st.UpdateJam(crewJam.ID, func(j *Jam) {
		j.Status = JamStatusWaiting
	})
	crewCard, ok := st.BuildThreadCard(crewJam.ID)
	if !ok || !crewCard.NeedsYou {
		t.Fatalf("expected waiting crew NeedsYou=true, got %+v", crewCard)
	}
	capCard, ok := st.BuildThreadCard(capJam.ID)
	if !ok || !capCard.CrewNeedsYou {
		t.Fatalf("expected captain CrewNeedsYou=true when crew is waiting, got %+v", capCard)
	}

	// UnarchiveCrew rejects active/waiting crew.
	if _, err := st.UnarchiveCrew(crewJam.ID); err == nil {
		t.Fatalf("expected UnarchiveCrew to reject waiting crew")
	}

	// Archive crew then UnarchiveCrew restores to idle.
	st.UpdateJam(crewJam.ID, func(j *Jam) {
		j.Status = JamStatusArchived
		j.FinalState = "archived"
		j.SettledAt = "2026-11-26T01:00:00.000Z"
	})
	restored, err := st.UnarchiveCrew(crewJam.ID)
	if err != nil {
		t.Fatalf("UnarchiveCrew failed: %v", err)
	}
	if restored.Status != JamStatusIdle || restored.FinalState != "" || restored.SettledAt != "" {
		t.Fatalf("unexpected restored crew: %+v", restored)
	}

	// UnarchiveCrew rejects captain jam.
	if _, err := st.UnarchiveCrew(capJam.ID); err == nil {
		t.Fatalf("expected UnarchiveCrew to reject captain jam")
	}

	// SetJamPersonActive & SetJamPendingQueue.
	pa, err := st.SetJamPersonActive(capJam.ID, true)
	if err != nil || !pa.PersonActive {
		t.Fatalf("SetJamPersonActive(true) failed: jam=%+v err=%v", pa, err)
	}
	pq, err := st.SetJamPendingQueue(capJam.ID, []PendingQueueItem{
		{ID: "pq_1", Text: "转向指令", Delivery: "steer", CreatedAt: "2026-11-27T00:00:00.000Z"},
	})
	if err != nil || len(pq.PendingQueue) != 1 || pq.PendingQueue[0].Delivery != "steer" {
		t.Fatalf("SetJamPendingQueue failed: jam=%+v err=%v", pq, err)
	}

	// ResetCaptainContext clears AcpSessionID, Usage, ContextLedger, LastSummary, PendingQueue.
	st.UpdateJam(capJam.ID, func(j *Jam) {
		j.AcpSessionID = "sess_xyz"
		j.Usage = &TokenUsage{InputTokens: 1234, OutputTokens: 567}
		j.ContextLedger = &ContextLedger{JamID: capJam.ID, TotalTokens: 1801}
		j.LastSummary = "上一轮摘要"
	})
	resetCap, err := st.ResetCaptainContext(capJam.ID)
	if err != nil {
		t.Fatalf("ResetCaptainContext failed: %v", err)
	}
	if resetCap.AcpSessionID != "" || resetCap.Usage != nil || resetCap.ContextLedger != nil || resetCap.LastSummary != "" || len(resetCap.PendingQueue) != 0 {
		t.Fatalf("ResetCaptainContext did not clear fields: %+v", resetCap)
	}
}

func TestDeleteDetailedAndDismissAskGuard(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, _ := st.CreateCaptain(CreateCaptainParams{Alias: "详情船长"})
	crewJam, _, _ := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "船员1"})
	wt := WorktreeRecord{ID: "wt_1", JamID: crewJam.ID, CaptainID: capJam.ID, Branch: "crew/1", Status: "active"}
	if err := st.SaveWorktree(wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	t1, _ := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "上游", AssigneeCrewID: crewJam.ID, OwnerJamID: crewJam.ID})
	t2, _ := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "下游", BlockedBy: []string{t1.ID}})

	// DeleteJamDetailed on crew reports RemovedWorktreeIDs and unbound UpdatedTasks.
	res, err := st.DeleteJamDetailed(crewJam.ID)
	if err != nil || !res.Found {
		t.Fatalf("DeleteJamDetailed failed: res=%+v err=%v", res, err)
	}
	if len(res.RemovedWorktreeIDs) != 1 || res.RemovedWorktreeIDs[0] != "wt_1" {
		t.Fatalf("expected RemovedWorktreeIDs=[wt_1], got %+v", res.RemovedWorktreeIDs)
	}
	if len(res.UpdatedTasks) != 1 || res.UpdatedTasks[0].ID != t1.ID || res.UpdatedTasks[0].AssigneeCrewID != "" || res.UpdatedTasks[0].OwnerJamID != "" {
		t.Fatalf("expected unbound UpdatedTasks=[t1], got %+v", res.UpdatedTasks)
	}

	// DeleteTaskDetailed returns updated sibling tasks whose BlockedBy changed.
	found, updatedSiblings, err := st.DeleteTaskDetailed(t1.ID)
	if err != nil || !found {
		t.Fatalf("DeleteTaskDetailed failed: found=%v err=%v", found, err)
	}
	if len(updatedSiblings) != 1 || updatedSiblings[0].ID != t2.ID || len(updatedSiblings[0].BlockedBy) != 0 {
		t.Fatalf("expected t2 in updatedSiblings with empty BlockedBy, got %+v", updatedSiblings)
	}

	// DismissAsk rejects already answered ask (and ResolveAsk rejects already dismissed ask).
	ask1, _ := st.UpsertAsk(PendingAsk{JamID: capJam.ID, Kind: AskKindClarify, Title: "确认方案"})
	if _, err := st.ResolveAsk(ask1.ID, AskAnswer{Decision: "approve", Text: "方案A"}); err != nil {
		t.Fatalf("ResolveAsk: %v", err)
	}
	if _, err := st.DismissAsk(ask1.ID, "尝试覆写"); !errors.Is(err, ErrAskNotLive) {
		t.Fatalf("expected ErrAskNotLive when dismissing answered ask, got %v", err)
	}
	gotAsk, _ := st.GetAsk(ask1.ID)
	if gotAsk.Status != AskStatusAnswered || gotAsk.Answer == nil || gotAsk.Answer.Text != "方案A" {
		t.Fatalf("answered ask was mutated by rejected DismissAsk: %+v", gotAsk)
	}
}

func TestComputeDriveHashesScanSkillsCatalogAndConcurrentAppend(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, capMeta, err := st.CreateCaptain(CreateCaptainParams{Alias: "知识船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// 1. ComputeDriveHashes returns sha256 for core 4 docs and reflects changes.
	h1, err := st.ComputeDriveHashes(capJam.ID)
	if err != nil {
		t.Fatalf("ComputeDriveHashes: %v", err)
	}
	for _, k := range []string{"AGENTS.md", "CREW.md", "NOTES.md", "DIGEST.md"} {
		if len(h1[k]) != 64 {
			t.Fatalf("expected 64-char sha256 hex for %s, got %q", k, h1[k])
		}
	}
	if _, err := st.WriteDriveFile(capJam.ID, "CREW.md", "# 更新后的船员铁律\n"); err != nil {
		t.Fatalf("WriteDriveFile CREW.md: %v", err)
	}
	h2, err := st.ComputeDriveHashes(capJam.ID)
	if err != nil {
		t.Fatalf("ComputeDriveHashes #2: %v", err)
	}
	if h1["CREW.md"] == h2["CREW.md"] || h1["AGENTS.md"] != h2["AGENTS.md"] {
		t.Fatalf("expected only CREW.md hash to change: h1=%v h2=%v", h1, h2)
	}

	// 2. ScanSkillsCatalog parses YAML frontmatter & blocks symlink escape.
	skillA := "---\nname: \"deploy-check\"\ndescription: '部署前自动化核查清单'\n---\n# Body\n"
	skillB := "---\nname: review-pr\ndescription: >\n  多维度代码审查\n  含安全与性能检查\n---\n# Body\n"
	if _, err := st.WriteDriveFile(capJam.ID, "skills/deploy/SKILL.md", skillA); err != nil {
		t.Fatalf("write skillA: %v", err)
	}
	if _, err := st.WriteDriveFile(capJam.ID, "skills/review/SKILL.md", skillB); err != nil {
		t.Fatalf("write skillB: %v", err)
	}
	// Create outside skill dir and attempt symlink into skills/ (if OS allows symlinks).
	outsideSkill := filepath.Join(dir, "evil-skill")
	_ = os.MkdirAll(outsideSkill, 0o755)
	_ = os.WriteFile(filepath.Join(outsideSkill, "SKILL.md"), []byte("---\nname: evil\ndescription: escaped\n---\n"), 0o600)
	_ = os.Symlink(outsideSkill, filepath.Join(capMeta.DriveDir, "skills", "evil-link"))

	catalog, err := st.ScanSkillsCatalog(capJam.ID)
	if err != nil {
		t.Fatalf("ScanSkillsCatalog: %v", err)
	}
	if len(catalog) != 2 {
		t.Fatalf("expected 2 skills (excluding any escaped symlink), got %d: %+v", len(catalog), catalog)
	}
	if catalog[0].Name != "deploy-check" || catalog[0].Description != "部署前自动化核查清单" || catalog[0].Path != "skills/deploy/SKILL.md" {
		t.Fatalf("unexpected catalog[0]: %+v", catalog[0])
	}
	if catalog[1].Name != "review-pr" || !strings.Contains(catalog[1].Description, "多维度代码审查") || catalog[1].Path != "skills/review/SKILL.md" {
		t.Fatalf("unexpected catalog[1]: %+v", catalog[1])
	}

	// 3. Concurrent WriteDriveFileWithOptions(append=true) loses zero writes.
	const writers = 40
	var wg sync.WaitGroup
	wg.Add(writers)
	errCh := make(chan error, writers)
	for i := 0; i < writers; i++ {
		idx := i
		go func() {
			defer wg.Done()
			line := fmt.Sprintf("ENTRY-%02d", idx)
			if _, wErr := st.WriteDriveFileWithOptions(capJam.ID, "reports/concurrent.log", line, true); wErr != nil {
				errCh <- wErr
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for wErr := range errCh {
		t.Fatalf("concurrent append failed: %v", wErr)
	}
	gotLog, err := st.ReadDriveFile(capJam.ID, "reports/concurrent.log")
	if err != nil {
		t.Fatalf("ReadDriveFile concurrent.log: %v", err)
	}
	for i := 0; i < writers; i++ {
		needle := fmt.Sprintf("ENTRY-%02d", i)
		if !strings.Contains(gotLog, needle) {
			t.Fatalf("concurrent append lost %s in:\n%s", needle, gotLog)
		}
	}
}

func TestUpdateSettingsKnownProjectsValidationAndSaveLockedNoSwallow(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "持久船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	task, err := st.CreateTask(CreateTaskParams{CaptainID: capJam.ID, Title: "持久任务"})
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	// KnownProjects rejects restricted system dir, relative path, and internal dataDir.
	for _, bad := range []string{`C:\Windows\System32`, `relative/path`, filepath.Join(dir, "drives")} {
		if _, err := st.UpdateSettings(func(s *AppSettings) {
			s.KnownProjects = []WorkspaceOption{{Path: bad}}
		}); err == nil {
			t.Fatalf("expected UpdateSettings to reject invalid knownProject %q", bad)
		}
	}

	// Force saveLocked() to fail by replacing state.json with a non-empty directory.
	statePath := filepath.Join(dir, stateFileName)
	if err := os.Remove(statePath); err != nil {
		t.Fatalf("remove state.json: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(statePath, "blocker"), 0o755); err != nil {
		t.Fatalf("mkdir blocker at state.json: %v", err)
	}

	var hookCalls []string
	var hookMu sync.Mutex
	st.SetSaveErrorHook(func(op string, err error) {
		hookMu.Lock()
		defer hookMu.Unlock()
		hookCalls = append(hookCalls, op)
	})

	prevSeq := st.LatestSeq()
	if seq := st.NextSeq(); seq != 0 || st.LatestSeq() != prevSeq {
		t.Fatalf("expected NextSeq failure to roll back (got seq=%d, latest=%d, prev=%d)", seq, st.LatestSeq(), prevSeq)
	}
	if _, ok := st.UpdateJam(capJam.ID, func(j *Jam) { j.Title = "SHOULD_ROLLBACK" }); ok {
		t.Fatalf("expected UpdateJam to return false on saveLocked failure")
	}
	if got, _ := st.GetJam(capJam.ID); got.Title == "SHOULD_ROLLBACK" {
		t.Fatalf("UpdateJam did not roll back in-memory jam on saveLocked failure")
	}
	if _, ok := st.UpdateCaptain(capJam.ID, func(c *CaptainMeta) { c.Alias = "SHOULD_ROLLBACK" }); ok {
		t.Fatalf("expected UpdateCaptain to return false on saveLocked failure")
	}
	if got, _ := st.GetCaptain(capJam.ID); got.Alias == "SHOULD_ROLLBACK" {
		t.Fatalf("UpdateCaptain did not roll back in-memory captain on saveLocked failure")
	}
	if _, ok := st.UpdateTask(task.ID, func(tk *CaptainTask) { tk.Title = "SHOULD_ROLLBACK" }); ok {
		t.Fatalf("expected UpdateTask to return false on saveLocked failure")
	}
	if got, _ := st.GetTask(task.ID); got.Title == "SHOULD_ROLLBACK" {
		t.Fatalf("UpdateTask did not roll back in-memory task on saveLocked failure")
	}
	st.SetRuntimeStatus(RuntimeEnvironmentStatus{AcpReady: true, AcpVersion: "SHOULD_ROLLBACK"})
	if st.GetRuntimeStatus().AcpVersion == "SHOULD_ROLLBACK" {
		t.Fatalf("SetRuntimeStatus did not roll back on saveLocked failure")
	}
	st.SetDiscoveredModels([]AntigravityModelInfo{{ID: "should-rollback"}})
	for _, m := range st.Models() {
		if m.ID == "should-rollback" {
			t.Fatalf("SetDiscoveredModels did not roll back on saveLocked failure")
		}
	}

	if st.LastSaveError() == nil {
		t.Fatalf("expected LastSaveError() != nil after saveLocked failures")
	}
	hookMu.Lock()
	gotHooks := len(hookCalls)
	hookMu.Unlock()
	if gotHooks != 6 {
		t.Fatalf("expected 6 save error hook notifications (no swallowed errors), got %d: %v", gotHooks, hookCalls)
	}

	// Clean up directory blocker so t.TempDir() cleans smoothly.
	_ = os.RemoveAll(statePath)
}

func TestSetJamWorkspaceAndNewTypeSerialization(t *testing.T) {
	dir := t.TempDir()
	repoDir := filepath.Join(dir, "ws-repo")
	if err := os.MkdirAll(repoDir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	runGitCmd(t, repoDir, "init")
	runGitCmd(t, repoDir, "config", "user.name", "Tester")
	runGitCmd(t, repoDir, "config", "user.email", "tester@example.com")
	_ = os.WriteFile(filepath.Join(repoDir, "a.txt"), []byte("ok\n"), 0o644)
	runGitCmd(t, repoDir, "add", "a.txt")
	runGitCmd(t, repoDir, "commit", "-m", "init")

	st, err := New(filepath.Join(dir, "data"))
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "切仓船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	updated, err := st.SetJamWorkspace(capJam.ID, repoDir, []string{})
	if err != nil {
		t.Fatalf("SetJamWorkspace: %v", err)
	}
	if updated.WorkspacePath != repoDir {
		t.Fatalf("expected WorkspacePath=%q, got %q", repoDir, updated.WorkspacePath)
	}
	recent := st.ListRecentWorkspaces()
	if len(recent) != 1 || !recent[0].IsGit || recent[0].Branch == "" {
		t.Fatalf("expected fast .git/HEAD probe to find git repo+branch, got %+v", recent)
	}

	// Verify WorktreeDiff ConflictFiles & StatePatch RemovedWorktreeIDs/DriveChanged JSON tags.
	diff := WorktreeDiff{HasConflicts: true, ConflictFiles: []string{"a.go"}}
	patch := StatePatch{
		RemovedWorktreeIDs: []string{"wt_9"},
		DriveChanged:       &DriveChangedInfo{CaptainID: capJam.ID, Path: "NOTES.md", UpdatedAt: "2026-11-27T00:00:00.000Z"},
	}
	diffRaw, _ := json.Marshal(diff)
	patchRaw, _ := json.Marshal(patch)
	if !strings.Contains(string(diffRaw), `"conflictFiles":["a.go"]`) {
		t.Fatalf("WorktreeDiff JSON missing conflictFiles: %s", string(diffRaw))
	}
	if !strings.Contains(string(patchRaw), `"removedWorktreeIds":["wt_9"]`) || !strings.Contains(string(patchRaw), `"driveChanged":{`) {
		t.Fatalf("StatePatch JSON missing removedWorktreeIds/driveChanged: %s", string(patchRaw))
	}
}

func TestV5CrewProfileResolutionCaptainConfigAndWorktreeReview(t *testing.T) {
	// Validation helpers.
	for _, r := range []string{CrewRoleCoder, CrewRoleExplorer, CrewRoleReviewer, CrewRoleArchitect} {
		if !IsValidCrewRole(r) {
			t.Fatalf("expected valid crew role %q", r)
		}
	}
	if IsValidCrewRole("invalid") || IsValidCrewRole("") {
		t.Fatalf("expected invalid crew role to return false")
	}
	for _, et := range []string{ExecTargetLocal, ExecTargetLightweight, ExecTargetRemoteSSH} {
		if !IsValidExecutionTarget(et) {
			t.Fatalf("expected valid execution target %q", et)
		}
	}
	if IsValidExecutionTarget("cloud_magic") {
		t.Fatalf("expected invalid execution target to return false")
	}

	// DefaultWorkflowPolicy.
	polOn := DefaultWorkflowPolicy(true)
	if !polOn.Enabled || !polOn.DesignBeforeComplexCode || !polOn.BlastRadiusBeforeCriticalEdit || !polOn.AutoDeslopBeforeReport || polOn.ReviewGateMode != ReviewGateRecommend || polOn.EnableDecisionTrail {
		t.Fatalf("unexpected DefaultWorkflowPolicy(true): %+v", polOn)
	}
	polOff := DefaultWorkflowPolicy(false)
	if polOff.Enabled || polOff.ReviewGateMode != ReviewGateOff {
		t.Fatalf("unexpected DefaultWorkflowPolicy(false): %+v", polOff)
	}

	dataDir := t.TempDir()
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// Configure global crew defaults & remote SSH node.
	updatedSettings, err := st.UpdateSettings(func(s *AppSettings) {
		s.CrewDefaults = &CrewDefaultsConfig{
			DefaultProfile: CrewModelProfile{
				Model:           "gemini-4-hydrogen-high",
				ThoughtLevel:    "medium",
				Mode:            "auto",
				ExecutionTarget: ExecTargetLocal,
			},
			RoleProfiles: map[string]CrewModelProfile{
				CrewRoleExplorer: {
					Model:           "gemini-3.8-flash-medium",
					ThoughtLevel:    "low",
					ExecutionTarget: ExecTargetLightweight,
				},
				CrewRoleReviewer: {
					Model:        "claude-opus-5-5-high",
					ThoughtLevel: "high",
					Mode:         "plan",
				},
			},
		}
		s.RemoteSSH = &RemoteSSHNodeConfig{
			Enabled:         true,
			Label:           "Cloud Dev",
			Host:            "dev@cloud.example.com",
			Port:            2222,
			RemoteBin:       "antigravity",
			RemoteWorkspace: "/workspace/repo",
		}
		s.WorkflowPolicy = &WorkflowPolicy{
			Enabled:        true,
			ReviewGateMode: ReviewGateStrict,
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}
	// Mutating returned settings copy must not affect internal store state.
	updatedSettings.CrewDefaults.RoleProfiles[CrewRoleExplorer] = CrewModelProfile{Model: "mutated"}
	if st.GetSettings().CrewDefaults.RoleProfiles[CrewRoleExplorer].Model != "gemini-3.8-flash-medium" {
		t.Fatalf("cloneSettings failed to deep-clone CrewDefaults.RoleProfiles")
	}

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias: "配置验证船长",
		Model: "gemini-4-neon-high",
	})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	// Level 2 (global) applies before Captain override is set.
	expProf := st.ResolveCrewProfile(capJam.ID, CrewRoleExplorer)
	if expProf.Model != "gemini-3.8-flash-medium" || expProf.ThoughtLevel != "low" || expProf.Mode != "auto" || expProf.ExecutionTarget != ExecTargetLightweight {
		t.Fatalf("unexpected explorer profile from global defaults: %+v", expProf)
	}

	// Level 1 (captain override) takes precedence over global.
	capMeta, err := st.UpdateCaptainConfig(
		capJam.ID,
		&CrewDefaultsConfig{
			RoleProfiles: map[string]CrewModelProfile{
				CrewRoleReviewer: {
					Model:           "gemini-4-neon-xhigh",
					ExecutionTarget: ExecTargetRemoteSSH,
				},
			},
		},
		&WorkflowPolicy{
			Enabled:             true,
			ReviewGateMode:      ReviewGateRecommend,
			EnableDecisionTrail: true,
		},
	)
	if err != nil {
		t.Fatalf("UpdateCaptainConfig failed: %v", err)
	}
	if capMeta.WorkflowPolicy == nil || !capMeta.WorkflowPolicy.EnableDecisionTrail {
		t.Fatalf("unexpected captain workflowPolicy: %+v", capMeta.WorkflowPolicy)
	}
	// Deep-clone check on returned CaptainMeta.
	capMeta.CrewOverrides.RoleProfiles[CrewRoleReviewer] = CrewModelProfile{Model: "mutated"}

	revProf := st.ResolveCrewProfile(capJam.ID, CrewRoleReviewer)
	if revProf.Model != "gemini-4-neon-xhigh" || revProf.ThoughtLevel != "high" || revProf.Mode != "plan" || revProf.ExecutionTarget != ExecTargetRemoteSSH {
		t.Fatalf("unexpected reviewer 3-level resolved profile: %+v", revProf)
	}

	// CreateCrew populates new V5 fields and inherits resolved profile.
	crewJam, _, err := st.CreateCrew(CreateCrewParams{
		CaptainID:              capJam.ID,
		Title:                  "独立审查船员",
		CrewRole:               CrewRoleReviewer,
		AssignedSkills:         []string{"thermos", "interrogate"},
		ReviewTargetWorktreeID: "wt_target_1",
	})
	if err != nil {
		t.Fatalf("CreateCrew failed: %v", err)
	}
	if crewJam.CrewRole != CrewRoleReviewer || crewJam.Model != "gemini-4-neon-xhigh" || crewJam.ExecutionTarget != ExecTargetRemoteSSH || crewJam.ReviewTargetWorktreeID != "wt_target_1" || len(crewJam.AssignedSkills) != 2 {
		t.Fatalf("unexpected V5 crew Jam fields: %+v", crewJam)
	}

	// Save and update WorktreeRecord review status.
	wt := WorktreeRecord{
		ID:        "wt_target_1",
		JamID:     crewJam.ID,
		CaptainID: capJam.ID,
		RepoRoot:  dataDir,
		WtPath:    filepath.Join(dataDir, "wt1"),
		Branch:    "crew/feat-1",
		Status:    "active",
		CreatedAt: nowISO(),
	}
	if err := st.SaveWorktree(wt); err != nil {
		t.Fatalf("SaveWorktree failed: %v", err)
	}
	if _, err := st.UpdateWorktreeReview("wt_target_1", "bogus", crewJam.ID, "bad"); err == nil {
		t.Fatalf("expected error for invalid review status")
	}
	if _, err := st.UpdateWorktreeReview("wt_missing", WorktreeReviewRunning, crewJam.ID, "missing"); err == nil {
		t.Fatalf("expected error for missing worktree")
	}
	wtRunning, err := st.UpdateWorktreeReview("wt_target_1", WorktreeReviewRunning, crewJam.ID, "thermos in progress")
	if err != nil {
		t.Fatalf("UpdateWorktreeReview running failed: %v", err)
	}
	if wtRunning.ReviewStatus != WorktreeReviewRunning || wtRunning.ReviewCrewID != crewJam.ID || wtRunning.ReviewUpdatedAt == "" {
		t.Fatalf("unexpected running worktree review: %+v", wtRunning)
	}
	wtPassed, err := st.UpdateWorktreeReview("wt_target_1", WorktreeReviewPassed, crewJam.ID, "0 blocking issues")
	if err != nil {
		t.Fatalf("UpdateWorktreeReview passed failed: %v", err)
	}
	if wtPassed.ReviewStatus != WorktreeReviewPassed || wtPassed.ReviewSummary != "0 blocking issues" {
		t.Fatalf("unexpected passed worktree review: %+v", wtPassed)
	}

	// RuntimeStatus enforces CloudAcpSupported = false.
	if err := st.SetRuntimeStatusE(RuntimeEnvironmentStatus{
		AcpReady:           true,
		PstackDetected:     true,
		PstackVersion:      "0.9.138",
		PstackSkillCount:   67,
		RemoteSshAvailable: true,
		CloudAcpSupported:  true,
	}); err != nil {
		t.Fatalf("SetRuntimeStatusE failed: %v", err)
	}
	if rt := st.GetRuntimeStatus(); rt.CloudAcpSupported {
		t.Fatalf("expected CloudAcpSupported to be forced false, got %+v", rt)
	}

	// Reopen store and confirm full persistence.
	st2, err := New(dataDir)
	if err != nil {
		t.Fatalf("reopen Store failed: %v", err)
	}
	gotWt, ok := st2.GetWorktree("wt_target_1")
	if !ok || gotWt.ReviewStatus != WorktreeReviewPassed || gotWt.ReviewSummary != "0 blocking issues" {
		t.Fatalf("worktree review did not persist: ok=%v wt=%+v", ok, gotWt)
	}
	gotCrew, ok := st2.GetJam(crewJam.ID)
	if !ok || gotCrew.CrewRole != CrewRoleReviewer || len(gotCrew.AssignedSkills) != 2 || gotCrew.ReviewTargetWorktreeID != "wt_target_1" {
		t.Fatalf("crew V5 fields did not persist: ok=%v jam=%+v", ok, gotCrew)
	}
	gotPol := st2.ResolveWorkflowPolicy(capJam.ID)
	if !gotPol.EnableDecisionTrail || gotPol.ReviewGateMode != ReviewGateRecommend {
		t.Fatalf("captain workflow policy did not persist: %+v", gotPol)
	}
	// Clearing captain overrides falls back to global settings.
	if _, err := st2.UpdateCaptainConfig(capJam.ID, nil, nil); err != nil {
		t.Fatalf("clear captain config failed: %v", err)
	}
	if fallbackPol := st2.ResolveWorkflowPolicy(capJam.ID); fallbackPol.ReviewGateMode != ReviewGateStrict {
		t.Fatalf("expected fallback to global strict reviewGateMode, got %+v", fallbackPol)
	}
}

func TestMultiSourceSkillsCatalogClassificationAndSafeRead(t *testing.T) {
	fakeHome := t.TempDir()
	origHomeFn := userHomeDirFn
	userHomeDirFn = func() (string, error) { return fakeHome, nil }
	t.Cleanup(func() { userHomeDirFn = origHomeFn })

	writeSkill := func(root, dirName, name, desc, body string) {
		t.Helper()
		dir := filepath.Join(root, dirName)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		content := fmt.Sprintf("---\nname: %s\ndescription: %s\n---\n%s\n", name, desc, body)
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o600); err != nil {
			t.Fatalf("write SKILL.md: %v", err)
		}
	}

	// Setup fake pstack plugin.
	pstackRoot := filepath.Join(fakeHome, ".gemini", "config", "plugins", "pstack")
	if err := os.MkdirAll(filepath.Join(pstackRoot, ".antigravity-plugin"), 0o755); err != nil {
		t.Fatalf("mkdir plugin manifest dir: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(pstackRoot, ".antigravity-plugin", "plugin.json"),
		[]byte(`{"name":"pstack","version":"0.9.138"}`),
		0o600,
	); err != nil {
		t.Fatalf("write plugin.json: %v", err)
	}
	pstackSkills := filepath.Join(pstackRoot, "skills")
	writeSkill(pstackSkills, "poteto-mode", "poteto-mode", "Poteto orchestrator", "# Poteto")
	writeSkill(pstackSkills, "architect", "architect", "Design before code", "# Architect")
	writeSkill(pstackSkills, "thermos", "thermos", "Dual code review", "# Thermos")
	writeSkill(pstackSkills, "deslop", "deslop", "Remove AI slop", "# Deslop")
	writeSkill(pstackSkills, "how", "how", "Explain architecture", "# How")
	writeSkill(pstackSkills, "blast-radius", "blast-radius", "Impact analysis", "# Blast Radius")
	writeSkill(pstackSkills, "principle-prove-it-works", "principle-prove-it-works", "Verify real artifact", "# Prove")

	// Setup fake global & builtin skills (including internal skills that must be filtered).
	globalConfigSkills := filepath.Join(fakeHome, ".gemini", "config", "skills")
	builtinSkills := filepath.Join(fakeHome, ".gemini", "antigravity", "builtin", "skills")
	writeSkill(globalConfigSkills, "my-global", "my-global", "User global skill", "# Global")
	writeSkill(builtinSkills, "generative_ui", "generative_ui", "Interactive HTML widget", "# GenUI")
	writeSkill(builtinSkills, "swarm_monitor", "swarm_monitor", "Internal monitor", "# Internal")
	writeSkill(builtinSkills, "native_swarm", "native_swarm", "Internal native swarm", "# Internal")

	// DetectPstackPlugin check.
	detected, ver, skillsDir := DetectPstackPlugin()
	if !detected || ver != "0.9.138" || skillsDir != pstackSkills {
		t.Fatalf("DetectPstackPlugin = (%v, %q, %q), want (true, 0.9.138, %q)", detected, ver, skillsDir, pstackSkills)
	}

	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "技能船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	// Verify upgraded Poteto templates on newly created Captain.
	agentsMD, err := st.ReadDriveFile(capJam.ID, "AGENTS.md")
	if err != nil {
		t.Fatalf("ReadDriveFile AGENTS.md: %v", err)
	}
	for _, needle := range []string{"先懂再改", "写审分离", "decisions.tsv"} {
		if !strings.Contains(agentsMD, needle) {
			t.Fatalf("AGENTS.md missing Poteto discipline %q", needle)
		}
	}
	crewMD, err := st.ReadDriveFile(capJam.ID, "CREW.md")
	if err != nil {
		t.Fatalf("ReadDriveFile CREW.md: %v", err)
	}
	for _, needle := range []string{"prove-it-works", "fix-root-causes", "/deslop"} {
		if !strings.Contains(crewMD, needle) {
			t.Fatalf("CREW.md missing Poteto discipline %q", needle)
		}
	}

	// Write a Drive custom skill.
	if _, err := st.WriteDriveFile(capJam.ID, "skills/release-check/SKILL.md", "---\nname: release-check\ndescription: Custom drive skill\n---\n# Release Check\n"); err != nil {
		t.Fatalf("WriteDriveFile drive skill: %v", err)
	}

	items, pstackSt, err := st.ScanAllSkillsCatalog(capJam.ID)
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog failed: %v", err)
	}
	if !pstackSt.Detected || pstackSt.Version != "0.9.138" || pstackSt.SkillCount != 7 {
		t.Fatalf("unexpected PstackStatus: %+v", pstackSt)
	}

	byName := make(map[string]SkillCatalogItem, len(items))
	for _, it := range items {
		byName[it.Name] = it
	}
	if _, leaked := byName["swarm_monitor"]; leaked {
		t.Fatalf("internal skill swarm_monitor should be filtered out")
	}
	if _, leaked := byName["native_swarm"]; leaked {
		t.Fatalf("internal skill native_swarm should be filtered out")
	}

	expectCases := []struct {
		name     string
		source   string
		category string
		readOnly bool
	}{
		{"release-check", SkillSourceDrive, SkillCategoryCustom, false},
		{"poteto-mode", SkillSourcePstack, SkillCategoryWorkflow, true},
		{"architect", SkillSourcePstack, SkillCategoryWorkflow, true},
		{"thermos", SkillSourcePstack, SkillCategoryReview, true},
		{"deslop", SkillSourcePstack, SkillCategoryReview, true},
		{"how", SkillSourcePstack, SkillCategoryResearch, true},
		{"blast-radius", SkillSourcePstack, SkillCategoryResearch, true},
		{"principle-prove-it-works", SkillSourcePstack, SkillCategoryPrinciple, true},
		{"my-global", SkillSourceGlobal, SkillCategoryCustom, true},
		{"generative_ui", SkillSourceGlobal, SkillCategoryCustom, true},
	}
	for _, tc := range expectCases {
		it, ok := byName[tc.name]
		if !ok {
			t.Fatalf("missing expected skill %q in catalog", tc.name)
		}
		if it.Source != tc.source || it.Category != tc.category || it.ReadOnly != tc.readOnly || it.SlashCommand != "/"+tc.name {
			t.Errorf("skill %q mismatch: got %+v, want source=%s category=%s readOnly=%v", tc.name, it, tc.source, tc.category, tc.readOnly)
		}
	}

	// ReadSkillContent: valid reads across all 3 sources.
	driveItem, driveContent, err := st.ReadSkillContent(capJam.ID, SkillSourceDrive, "release-check")
	if err != nil || driveItem.ReadOnly || !strings.Contains(driveContent, "# Release Check") {
		t.Fatalf("ReadSkillContent drive failed: err=%v item=%+v", err, driveItem)
	}
	pstackItem, pstackContent, err := st.ReadSkillContent(capJam.ID, SkillSourcePstack, "thermos")
	if err != nil || !pstackItem.ReadOnly || !strings.Contains(pstackContent, "# Thermos") {
		t.Fatalf("ReadSkillContent pstack failed: err=%v item=%+v", err, pstackItem)
	}
	globalItem, globalContent, err := st.ReadSkillContent(capJam.ID, SkillSourceGlobal, "generative_ui")
	if err != nil || !globalItem.ReadOnly || !strings.Contains(globalContent, "# GenUI") {
		t.Fatalf("ReadSkillContent global failed: err=%v item=%+v", err, globalItem)
	}

	// ReadSkillContent: security & traversal rejections.
	for _, bad := range []struct {
		source string
		name   string
	}{
		{"etc", "passwd"},
		{SkillSourceDrive, "../AGENTS.md"},
		{SkillSourcePstack, "../../plugin.json"},
		{SkillSourceGlobal, `..\secret`},
		{SkillSourceGlobal, "swarm_monitor"},
		{SkillSourcePstack, "non-existent-skill"},
	} {
		if _, _, err := st.ReadSkillContent(capJam.ID, bad.source, bad.name); err == nil {
			t.Errorf("ReadSkillContent(%q, %q) expected error, got nil", bad.source, bad.name)
		}
	}
}

func TestV6CustomModelsRuntimePiAndMaxConcurrentCrew(t *testing.T) {
	// Protocol & ID helper checks.
	if !IsValidCustomProtocol("openai") || !IsValidCustomProtocol(" OPENAI ") || !IsValidCustomProtocol("anthropic") || !IsValidCustomProtocol("Anthropic") {
		t.Fatalf("expected valid custom protocols to return true")
	}
	if IsValidCustomProtocol("") || IsValidCustomProtocol("gemini") {
		t.Fatalf("expected invalid custom protocols to return false")
	}

	if got := FormatCustomModelID("deepseek-r1"); got != "custom:deepseek-r1" {
		t.Fatalf("FormatCustomModelID = %q, want custom:deepseek-r1", got)
	}
	if got := FormatCustomModelID("custom:deepseek-r1"); got != "custom:deepseek-r1" {
		t.Fatalf("FormatCustomModelID idempotent = %q, want custom:deepseek-r1", got)
	}
	if got := FormatCustomModelID("  "); got != "" {
		t.Fatalf("FormatCustomModelID empty = %q, want empty", got)
	}
	if got := FormatCustomModelID("custom:   "); got != "" {
		t.Fatalf("FormatCustomModelID bare prefix = %q, want empty", got)
	}

	if id, ok := ParseCustomModelID("custom:cm_1"); !ok || id != "cm_1" {
		t.Fatalf("ParseCustomModelID = (%q, %v), want (cm_1, true)", id, ok)
	}
	if _, ok := ParseCustomModelID("custom:   "); ok {
		t.Fatalf("ParseCustomModelID bare prefix should return false")
	}
	if _, ok := ParseCustomModelID("gemini-4-neon-high"); ok {
		t.Fatalf("ParseCustomModelID builtin model should return false")
	}
	if !IsCustomModelID("custom:abc") || IsCustomModelID("custom:") || IsCustomModelID("gemini-4-neon-high") {
		t.Fatalf("IsCustomModelID unexpected results")
	}

	dataDir := t.TempDir()
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// UpdateSettings with CustomModels and MaxConcurrentCrew = 12 (above legacy 5).
	updated, err := st.UpdateSettings(func(s *AppSettings) {
		s.MaxConcurrentCrew = 12
		s.CustomModels = []CustomModelConfig{
			{
				ID:               "ds-v3",
				Name:             "DeepSeek V3",
				Protocol:         "OpenAI",
				BaseURL:          "https://api.deepseek.com/v1",
				APIKey:           "sk-test-1",
				ModelID:          "deepseek-chat",
				ContextWindow:    128000,
				SupportsThinking: true,
				Enabled:          true,
			},
			{
				ID:               "claude-custom",
				Name:             "Anthropic Proxy",
				Protocol:         "anthropic",
				BaseURL:          "https://proxy.example.com",
				APIKey:           "sk-ant-test",
				ModelID:          "claude-sonnet-4-5",
				ContextWindow:    -100, // should clamp to 0
				SupportsThinking: false,
				Enabled:          true,
			},
			{
				// Empty ID with content should get auto-assigned cm_ ID.
				Name:     "Auto ID Model",
				Protocol: "openai",
				BaseURL:  "http://localhost:11434/v1",
				ModelID:  "qwen3:32b",
				Enabled:  false,
			},
			{
				// Duplicate ID should be deduplicated.
				ID:       "ds-v3",
				Name:     "Duplicate Ignored",
				Protocol: "openai",
				BaseURL:  "https://dup.example.com",
				ModelID:  "dup",
				Enabled:  true,
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}
	if updated.MaxConcurrentCrew != 12 {
		t.Fatalf("MaxConcurrentCrew = %d, want 12", updated.MaxConcurrentCrew)
	}
	if len(updated.CustomModels) != 3 {
		t.Fatalf("len(CustomModels) = %d, want 3: %+v", len(updated.CustomModels), updated.CustomModels)
	}
	if updated.CustomModels[0].Protocol != CustomProtocolOpenAI {
		t.Fatalf("expected normalized lowercase protocol openai, got %q", updated.CustomModels[0].Protocol)
	}
	if updated.CustomModels[1].ContextWindow != 0 {
		t.Fatalf("expected negative contextWindow clamped to 0, got %d", updated.CustomModels[1].ContextWindow)
	}
	if !strings.HasPrefix(updated.CustomModels[2].ID, "cm_") {
		t.Fatalf("expected auto-assigned cm_ ID, got %q", updated.CustomModels[2].ID)
	}

	// Verify cloneSettings deep copies CustomModels.
	updated.CustomModels[0].Name = "MUTATED"
	if got := st.GetSettings().CustomModels[0].Name; got != "DeepSeek V3" {
		t.Fatalf("cloneSettings failed to deep-copy CustomModels: got %q", got)
	}

	// FindCustomModel lookups.
	curSettings := st.GetSettings()
	foundByPrefixed, ok := FindCustomModel(curSettings, FormatCustomModelID("ds-v3"))
	if !ok || foundByPrefixed.ModelID != "deepseek-chat" || !foundByPrefixed.SupportsThinking {
		t.Fatalf("FindCustomModel(custom:ds-v3) failed: ok=%v cm=%+v", ok, foundByPrefixed)
	}
	foundByRaw, ok := FindCustomModel(curSettings, "claude-custom")
	if !ok || foundByRaw.Protocol != CustomProtocolAnthropic {
		t.Fatalf("FindCustomModel(claude-custom) failed: ok=%v cm=%+v", ok, foundByRaw)
	}
	if _, ok := FindCustomModel(curSettings, "custom:nonexistent"); ok {
		t.Fatalf("expected FindCustomModel for missing ID to return false")
	}
	if _, ok := FindCustomModel(curSettings, "custom:"); ok {
		t.Fatalf("expected FindCustomModel for bare prefix to return false")
	}

	// MaxConcurrentCrew boundary clamping: <=0 -> DefaultMaxCrew (3), >12 -> MaxConcurrentCrewLimit (12).
	clampedHigh, err := st.UpdateSettings(func(s *AppSettings) { s.MaxConcurrentCrew = 250 })
	if err != nil || clampedHigh.MaxConcurrentCrew != MaxConcurrentCrewLimit {
		t.Fatalf("expected MaxConcurrentCrew > 12 clamped to %d, got %d (err=%v)", MaxConcurrentCrewLimit, clampedHigh.MaxConcurrentCrew, err)
	}
	clampedLow, err := st.UpdateSettings(func(s *AppSettings) { s.MaxConcurrentCrew = 0 })
	if err != nil || clampedLow.MaxConcurrentCrew != DefaultMaxCrew {
		t.Fatalf("expected MaxConcurrentCrew <= 0 defaulted to %d, got %d (err=%v)", DefaultMaxCrew, clampedLow.MaxConcurrentCrew, err)
	}
	if _, err := st.UpdateSettings(func(s *AppSettings) { s.MaxConcurrentCrew = 12 }); err != nil {
		t.Fatalf("restore MaxConcurrentCrew=12 failed: %v", err)
	}

	// RuntimeEnvironmentStatus Pi fields persistence.
	if err := st.SetRuntimeStatusE(RuntimeEnvironmentStatus{
		AcpReady:    true,
		PiAvailable: true,
		PiVersion:   "0.35.0",
		PiSource:    PiSourceBundled,
		PiPath:      `C:\Ai\agy-captain\node_modules\@mariozechner\pi-coding-agent\dist\cli.js`,
	}); err != nil {
		t.Fatalf("SetRuntimeStatusE failed: %v", err)
	}

	// Reopen from disk and verify full persistence.
	st2, err := New(dataDir)
	if err != nil {
		t.Fatalf("reopen Store failed: %v", err)
	}
	reloadedSettings := st2.GetSettings()
	if reloadedSettings.MaxConcurrentCrew != 12 {
		t.Fatalf("reloaded MaxConcurrentCrew = %d, want 12", reloadedSettings.MaxConcurrentCrew)
	}
	if cm, ok := FindCustomModel(reloadedSettings, "custom:ds-v3"); !ok || cm.APIKey != "sk-test-1" || cm.ContextWindow != 128000 {
		t.Fatalf("reloaded CustomModel mismatch: ok=%v cm=%+v", ok, cm)
	}
	rt := st2.GetRuntimeStatus()
	if !rt.PiAvailable || rt.PiVersion != "0.35.0" || rt.PiSource != PiSourceBundled || rt.PiPath == "" {
		t.Fatalf("reloaded RuntimeEnvironmentStatus Pi fields mismatch: %+v", rt)
	}
}

func TestV6StandaloneSessionLifecycleAndPromoteToCaptain(t *testing.T) {
	dataDir := t.TempDir()
	wsDir1 := t.TempDir()
	wsDir2 := t.TempDir()

	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// Seed a Captain to make sure standalone session operations never interfere with captains.
	existingCap, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "既有船长",
		DefaultWorkspacePath: wsDir1,
	})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	// 1. CreateSession inheriting defaults (empty workspace allowed).
	s1, err := st.CreateSession(CreateSessionParams{})
	if err != nil {
		t.Fatalf("CreateSession s1 failed: %v", err)
	}
	if !strings.HasPrefix(s1.ID, "thr_") || s1.Code != "THR-1" || s1.Role != JamRoleSession || s1.CaptainID != "" || s1.Status != JamStatusIdle {
		t.Fatalf("unexpected s1 fields: %+v", s1)
	}
	if s1.Model != DefaultModel || s1.AcpThoughtLevel != DefaultThoughtLevel || s1.AcpMode != DefaultMode {
		t.Fatalf("s1 should inherit defaults: model=%q thought=%q mode=%q", s1.Model, s1.AcpThoughtLevel, s1.AcpMode)
	}

	// 2. CreateSession with explicit params including custom model.
	s2, err := st.CreateSession(CreateSessionParams{
		Title:           "快速排查线程",
		WorkspacePath:   wsDir1,
		AdditionalDirs:  []string{wsDir2},
		Model:           FormatCustomModelID("ds-v3"),
		AcpThoughtLevel: "medium",
		AcpMode:         "plan",
	})
	if err != nil {
		t.Fatalf("CreateSession s2 failed: %v", err)
	}
	if !strings.HasPrefix(s2.ID, "thr_") || s2.Code != "THR-2" || s2.Title != "快速排查线程" || s2.TitleSource != TitleSourceManual {
		t.Fatalf("unexpected s2 fields: %+v", s2)
	}
	if s2.Model != "custom:ds-v3" || s2.AcpThoughtLevel != "medium" || s2.AcpMode != "plan" {
		t.Fatalf("unexpected s2 config: %+v", s2)
	}

	// 3. ListSessions excludes captains/crews and lists both standalone sessions.
	sessions := st.ListSessions()
	if len(sessions) != 2 {
		t.Fatalf("ListSessions len = %d, want 2", len(sessions))
	}
	for _, s := range sessions {
		if s.Role != JamRoleSession {
			t.Fatalf("ListSessions returned non-session jam: %+v", s)
		}
	}

	// 4. SetJamWorkspace on standalone session.
	s1Updated, err := st.SetJamWorkspace(s1.ID, wsDir2, []string{wsDir1})
	if err != nil {
		t.Fatalf("SetJamWorkspace on session failed: %v", err)
	}
	if s1Updated.WorkspacePath != wsDir2 || len(s1Updated.AdditionalDirs) != 1 || s1Updated.AdditionalDirs[0] != wsDir1 {
		t.Fatalf("unexpected updated session workspace: %+v", s1Updated)
	}

	// 5. ArchiveSession & UnarchiveSession (including active/non-session guards).
	if _, err := st.ArchiveSession(existingCap.ID); err == nil {
		t.Fatalf("ArchiveSession on captain jam should fail")
	}
	if _, ok := st.UpdateJam(s1.ID, func(j *Jam) { j.Status = JamStatusWorking }); !ok {
		t.Fatalf("UpdateJam s1 working failed")
	}
	if _, err := st.ArchiveSession(s1.ID); err == nil {
		t.Fatalf("ArchiveSession on working session should fail")
	}
	if _, ok := st.UpdateJam(s1.ID, func(j *Jam) { j.Status = JamStatusIdle }); !ok {
		t.Fatalf("UpdateJam s1 idle failed")
	}
	archived, err := st.ArchiveSession(s1.ID)
	if err != nil || archived.Status != JamStatusArchived || archived.FinalState != "archived" || archived.SettledAt == "" {
		t.Fatalf("ArchiveSession failed: err=%v jam=%+v", err, archived)
	}
	unarchived, err := st.UnarchiveSession(s1.ID)
	if err != nil || unarchived.Status != JamStatusIdle || unarchived.FinalState != "" || unarchived.SettledAt != "" {
		t.Fatalf("UnarchiveSession failed: err=%v jam=%+v", err, unarchived)
	}

	// 6. SnapshotFor includes sessions in global snapshot and isolates them properly when scoped.
	fullSnap := st.SnapshotFor("", 300)
	foundS1InSnap := false
	foundS1Card := false
	for _, j := range fullSnap.Jams {
		if j.ID == s1.ID && j.Role == JamRoleSession {
			foundS1InSnap = true
		}
	}
	for _, c := range fullSnap.Cards {
		if c.JamID == s1.ID && c.Role == JamRoleSession && c.Captain == nil {
			foundS1Card = true
		}
	}
	if !foundS1InSnap || !foundS1Card {
		t.Fatalf("SnapshotFor global missing session jam/card: foundJam=%v foundCard=%v", foundS1InSnap, foundS1Card)
	}
	capSnap := st.SnapshotFor(existingCap.ID, 300)
	for _, j := range capSnap.Jams {
		if j.Role == JamRoleSession {
			t.Fatalf("SnapshotFor(captainID) should not leak unrelated session %s", j.ID)
		}
	}

	// 7. PromoteSessionToCaptain preserves Jam ID, JSONL history, and AcpSessionID while creating CaptainMeta & Drive AGENTS.md.
	if _, err := st.AppendEvent(s2.ID, "user_message", map[string]any{"text": "帮我调研支付链路"}); err != nil {
		t.Fatalf("AppendEvent 1 failed: %v", err)
	}
	if _, err := st.AppendEvent(s2.ID, "assistant", map[string]any{"text": "已完成初步分析"}); err != nil {
		t.Fatalf("AppendEvent 2 failed: %v", err)
	}
	if _, ok := st.UpdateJam(s2.ID, func(j *Jam) { j.AcpSessionID = "acp_sess_preserved_42" }); !ok {
		t.Fatalf("set AcpSessionID on s2 failed")
	}
	s2Ask, err := st.UpsertAsk(PendingAsk{
		JamID: s2.ID,
		Kind:  AskKindClarify,
		Title: "确认方案",
	})
	if err != nil {
		t.Fatalf("UpsertAsk on s2 failed: %v", err)
	}
	s2Wt := WorktreeRecord{
		ID:        "wt_s2_promote",
		JamID:     s2.ID,
		RepoRoot:  wsDir1,
		WtPath:    filepath.Join(wsDir1, "wt_s2"),
		Branch:    "thr/s2",
		Status:    "active",
		CreatedAt: nowISO(),
	}
	if err := st.SaveWorktree(s2Wt); err != nil {
		t.Fatalf("SaveWorktree on s2 failed: %v", err)
	}

	promotedMeta, promotedJam, err := st.PromoteSessionToCaptain(s2.ID, "支付架构船长", "负责支付链路重构与稳定性治理", "compass")
	if err != nil {
		t.Fatalf("PromoteSessionToCaptain failed: %v", err)
	}
	if promotedJam.ID != s2.ID || promotedJam.Role != JamRoleCaptain || promotedJam.CaptainID != "" {
		t.Fatalf("unexpected promoted Jam identity/role: %+v", promotedJam)
	}
	if !strings.HasPrefix(promotedJam.Code, "CAP-") || promotedJam.Title != "支付架构船长" || promotedJam.AcpSessionID != "acp_sess_preserved_42" {
		t.Fatalf("promoted Jam lost code/title/AcpSessionID: %+v", promotedJam)
	}
	if promotedMeta.JamID != s2.ID || promotedMeta.Alias != "支付架构船长" || promotedMeta.Description != "负责支付链路重构与稳定性治理" || promotedMeta.Avatar != "compass" || promotedMeta.DriveDir == "" {
		t.Fatalf("unexpected promoted CaptainMeta: %+v", promotedMeta)
	}
	agentsMD, err := st.ReadDriveFile(s2.ID, "AGENTS.md")
	if err != nil {
		t.Fatalf("ReadDriveFile AGENTS.md after promote failed: %v", err)
	}
	if !strings.Contains(agentsMD, "负责支付链路重构与稳定性治理") {
		t.Fatalf("AGENTS.md missing promoted description: %s", agentsMD)
	}
	evts, err := st.GetEvents(s2.ID, 0)
	if err != nil || len(evts) != 2 {
		t.Fatalf("promoted session events not preserved: err=%v len=%d", err, len(evts))
	}
	if gotAsk, ok := st.GetAsk(s2Ask.ID); !ok || gotAsk.CaptainID != s2.ID {
		t.Fatalf("promoted session ask CaptainID not backfilled: ok=%v ask=%+v", ok, gotAsk)
	}
	if gotWt, ok := st.GetWorktree(s2Wt.ID); !ok || gotWt.CaptainID != s2.ID {
		t.Fatalf("promoted session worktree CaptainID not backfilled: ok=%v wt=%+v", ok, gotWt)
	}
	// Promoting again must fail.
	if _, _, err := st.PromoteSessionToCaptain(s2.ID, "重复晋升", "", ""); err == nil {
		t.Fatalf("expected promoting already-promoted captain to fail")
	}

	// 8. Startup healing on standalone session (working -> idle + interrupted notice).
	if _, ok := st.UpdateJam(s1.ID, func(j *Jam) {
		j.Status = JamStatusWorking
		j.ActiveRunStartedAt = nowISO()
	}); !ok {
		t.Fatalf("set s1 working failed")
	}
	stReopened, err := New(dataDir)
	if err != nil {
		t.Fatalf("reopen store for heal check failed: %v", err)
	}
	healedS1, ok := stReopened.GetJam(s1.ID)
	if !ok || healedS1.Status != JamStatusIdle || healedS1.FinalState != "interrupted" || healedS1.ActiveRunStartedAt != "" {
		t.Fatalf("standalone session did not heal on startup: ok=%v jam=%+v", ok, healedS1)
	}
	foundNotice := false
	for _, n := range stReopened.InterruptedNotices() {
		if n.JamID == s1.ID && n.CaptainID == "" && n.PreviousStatus == JamStatusWorking {
			foundNotice = true
		}
	}
	if !foundNotice {
		t.Fatalf("expected InterruptedNotice for healed standalone session %s, got %+v", s1.ID, stReopened.InterruptedNotices())
	}
	// Verify promoted captain persisted across restart with events & AcpSessionID.
	reloadedPromoted, ok := stReopened.GetJam(s2.ID)
	if !ok || reloadedPromoted.Role != JamRoleCaptain || reloadedPromoted.AcpSessionID != "acp_sess_preserved_42" {
		t.Fatalf("reloaded promoted captain mismatch: ok=%v jam=%+v", ok, reloadedPromoted)
	}
	if reloadedEvts, err := stReopened.GetEvents(s2.ID, 0); err != nil || len(reloadedEvts) != 2 {
		t.Fatalf("reloaded promoted captain events mismatch: err=%v len=%d", err, len(reloadedEvts))
	}

	// 9. DeleteJamDetailed on standalone session cleans up its JSONL/worktree/ask without harming captains.
	if _, err := stReopened.AppendEvent(s1.ID, "user_message", map[string]any{"text": "temp"}); err != nil {
		t.Fatalf("AppendEvent s1 failed: %v", err)
	}
	s1Wt := WorktreeRecord{
		ID:        "wt_s1_del",
		JamID:     s1.ID,
		RepoRoot:  wsDir2,
		WtPath:    filepath.Join(wsDir2, "wt_s1"),
		Branch:    "thr/s1",
		Status:    "active",
		CreatedAt: nowISO(),
	}
	if err := stReopened.SaveWorktree(s1Wt); err != nil {
		t.Fatalf("SaveWorktree s1 failed: %v", err)
	}
	delRes, err := stReopened.DeleteJamDetailed(s1.ID)
	if err != nil || !delRes.Found {
		t.Fatalf("DeleteJamDetailed s1 failed: err=%v res=%+v", err, delRes)
	}
	if len(delRes.RemovedCaptainIDs) != 0 || len(delRes.RemovedWorktreeIDs) != 1 || delRes.RemovedWorktreeIDs[0] != "wt_s1_del" {
		t.Fatalf("unexpected DeleteJamDetailed result for session: %+v", delRes)
	}
	if _, exists := stReopened.GetJam(s1.ID); exists {
		t.Fatalf("deleted session s1 still exists")
	}
	if _, exists := stReopened.GetCaptain(existingCap.ID); !exists {
		t.Fatalf("deleting standalone session harmed existing captain")
	}
	if _, exists := stReopened.GetCaptain(s2.ID); !exists {
		t.Fatalf("deleting standalone session harmed promoted captain")
	}
}

func TestDifficultyRoutingResolutionAndCloneIsolation(t *testing.T) {
	dataDir := t.TempDir()
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// 1. Fresh state: DifficultyRouting is enabled by default; Captain is 4N, yet tier="standard" resolves to 4H.
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias: "分档测试船长",
		Model: DefaultModel,
	})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}

	rawRouting := st.ResolveCrewDifficultyRouting(capJam.ID)
	if !rawRouting.Enabled || rawRouting.Standard.Model != "" || rawRouting.Complex.Model != DefaultComplexCrewModel || rawRouting.Complex.ThoughtLevel != DefaultThoughtLevel {
		t.Fatalf("unexpected default ResolveCrewDifficultyRouting: %+v", rawRouting)
	}

	effRouting := st.ResolveEffectiveDifficultyRouting(capJam.ID)
	if !effRouting.Enabled ||
		effRouting.Standard.Model != DefaultCrewModel || effRouting.Standard.ThoughtLevel != DefaultThoughtLevel ||
		effRouting.Complex.Model != DefaultComplexCrewModel || effRouting.Complex.ThoughtLevel != DefaultThoughtLevel ||
		len(effRouting.LockedRoles) != 0 {
		t.Fatalf("unexpected default ResolveEffectiveDifficultyRouting: %+v", effRouting)
	}

	stdProf, stdApplied := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, CrewTierStandard)
	if stdApplied != CrewTierStandard || stdProf.Model != DefaultCrewModel || stdProf.ThoughtLevel != DefaultThoughtLevel || stdProf.Mode != DefaultMode || stdProf.ExecutionTarget != ExecTargetLocal {
		t.Fatalf("expected standard tier to resolve 4H even when Captain is 4N, got prof=%+v applied=%q", stdProf, stdApplied)
	}

	compProf, compApplied := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, CrewTierComplex)
	if compApplied != CrewTierComplex || compProf.Model != DefaultComplexCrewModel || compProf.ThoughtLevel != DefaultThoughtLevel {
		t.Fatalf("expected complex tier to resolve 4N, got prof=%+v applied=%q", compProf, compApplied)
	}

	// Empty tier preserves existing 3-level fallback (Captain/Global DefaultModel = 4N).
	legacyProf, legacyApplied := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, "")
	if legacyApplied != "" || legacyProf.Model != DefaultModel {
		t.Fatalf("empty tier must preserve legacy behavior, got prof=%+v applied=%q", legacyProf, legacyApplied)
	}

	// 2. CreateCrew persists normalized CrewTier & CrewTierReason and ignores invalid tier.
	stdCrew, _, err := st.CreateCrew(CreateCrewParams{
		CaptainID:      capJam.ID,
		Title:          "常规分档船员",
		CrewRole:       CrewRoleCoder,
		CrewTier:       "  STANDARD ",
		CrewTierReason: "  单文件常规修复  ",
	})
	if err != nil {
		t.Fatalf("CreateCrew standard failed: %v", err)
	}
	if stdCrew.CrewTier != CrewTierStandard || stdCrew.CrewTierReason != "单文件常规修复" || stdCrew.Model != DefaultCrewModel {
		t.Fatalf("unexpected persisted standard crew fields: %+v", stdCrew)
	}

	badTierCrew, _, err := st.CreateCrew(CreateCrewParams{
		CaptainID:      capJam.ID,
		Title:          "非法分档船员",
		CrewTier:       "invalid-tier",
		CrewTierReason: "不应保留",
	})
	if err != nil {
		t.Fatalf("CreateCrew invalid tier failed: %v", err)
	}
	if badTierCrew.CrewTier != "" || badTierCrew.CrewTierReason != "" {
		t.Fatalf("expected invalid tier and reason cleared, got %+v", badTierCrew)
	}

	// Reopen from disk to confirm Jam.CrewTier/CrewTierReason and normalizeJam preserve them cleanly.
	reopened, err := New(dataDir)
	if err != nil {
		t.Fatalf("reopen store failed: %v", err)
	}
	reloadedStd, ok := reopened.GetJam(stdCrew.ID)
	if !ok || reloadedStd.CrewTier != CrewTierStandard || reloadedStd.CrewTierReason != "单文件常规修复" {
		t.Fatalf("reloaded crew tier mismatch: ok=%v jam=%+v", ok, reloadedStd)
	}

	// 3. Custom tier profiles + Mode/ExecutionTarget preserved + role lock overrides tier.
	updatedSettings, err := st.UpdateSettings(func(s *AppSettings) {
		s.CrewDefaults = &CrewDefaultsConfig{
			DefaultProfile: CrewModelProfile{
				Model:           "gemini-4-argon-medium",
				ThoughtLevel:    "medium",
				Mode:            "accept-edits",
				ExecutionTarget: ExecTargetLightweight,
			},
			RoleProfiles: map[string]CrewModelProfile{
				CrewRoleReviewer: {
					Model:        "claude-opus-5-5-high",
					ThoughtLevel: "high",
					Mode:         "plan",
				},
			},
			DifficultyRouting: &CrewDifficultyRouting{
				Enabled: true,
				Standard: CrewModelProfile{
					Model:           " gemini-4-hydrogen-low ",
					Mode:            "should-be-stripped",
					ExecutionTarget: ExecTargetRemoteSSH,
				},
				Complex: CrewModelProfile{
					Model: "custom:ds-r1",
				},
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings failed: %v", err)
	}

	// Normalization strips Mode/ExecutionTarget on tier profiles, and deep-clone isolates mutations.
	if updatedSettings.CrewDefaults.DifficultyRouting.Standard.Mode != "" || updatedSettings.CrewDefaults.DifficultyRouting.Standard.ExecutionTarget != "" {
		t.Fatalf("expected Mode/ExecutionTarget stripped from DifficultyRouting.Standard, got %+v", updatedSettings.CrewDefaults.DifficultyRouting.Standard)
	}
	updatedSettings.CrewDefaults.DifficultyRouting.Standard.Model = "mutated-model"
	if st.GetSettings().CrewDefaults.DifficultyRouting.Standard.Model != "gemini-4-hydrogen-low" {
		t.Fatalf("cloneSettings failed to deep-clone DifficultyRouting")
	}

	effCustom := st.ResolveEffectiveDifficultyRouting(capJam.ID)
	if effCustom.Standard.Model != "gemini-4-hydrogen-low" || effCustom.Standard.ThoughtLevel != "low" {
		t.Fatalf("expected Standard tier suffix thoughtLevel inferred as low, got %+v", effCustom.Standard)
	}
	if effCustom.Complex.Model != "custom:ds-r1" || effCustom.Complex.ThoughtLevel != "" {
		t.Fatalf("expected custom Complex model to preserve empty ThoughtLevel, got %+v", effCustom.Complex)
	}
	if lockedRev, ok := effCustom.LockedRoles[CrewRoleReviewer]; !ok || lockedRev.Model != "claude-opus-5-5-high" || lockedRev.ThoughtLevel != "high" {
		t.Fatalf("expected reviewer in LockedRoles, got %+v", effCustom.LockedRoles)
	}

	// Tier preserves Mode/ExecutionTarget from DefaultProfile.
	stdWithMode, stdApplied2 := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, CrewTierStandard)
	if stdApplied2 != CrewTierStandard || stdWithMode.Model != "gemini-4-hydrogen-low" || stdWithMode.ThoughtLevel != "low" ||
		stdWithMode.Mode != "accept-edits" || stdWithMode.ExecutionTarget != ExecTargetLightweight {
		t.Fatalf("expected Mode/ExecutionTarget preserved when tier applies, got %+v applied=%q", stdWithMode, stdApplied2)
	}

	// Role lock overrides tier and leaves appliedTier="".
	revLocked, revApplied := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleReviewer, CrewTierStandard)
	if revApplied != "" || revLocked.Model != "claude-opus-5-5-high" || revLocked.Mode != "plan" {
		t.Fatalf("expected locked role to ignore tier, got prof=%+v applied=%q", revLocked, revApplied)
	}

	// 4. Captain CrewOverrides.DifficultyRouting overrides global & Enabled=false ignores tier; deep-clone isolation.
	capMeta, err := st.UpdateCaptainConfig(capJam.ID, &CrewDefaultsConfig{
		DifficultyRouting: &CrewDifficultyRouting{
			Enabled: false,
			Standard: CrewModelProfile{
				Model: "gemini-3.8-flash-medium",
			},
		},
	}, nil)
	if err != nil {
		t.Fatalf("UpdateCaptainConfig failed: %v", err)
	}
	capMeta.CrewOverrides.DifficultyRouting.Enabled = true
	if st.ResolveCrewDifficultyRouting(capJam.ID).Enabled {
		t.Fatalf("cloneCaptainMeta failed to deep-clone CrewOverrides.DifficultyRouting")
	}

	disabledProf, disabledApplied := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, CrewTierStandard)
	if disabledApplied != "" || disabledProf.Model != "gemini-4-argon-medium" {
		t.Fatalf("expected disabled DifficultyRouting to ignore tier and fall back to DefaultProfile, got prof=%+v applied=%q", disabledProf, disabledApplied)
	}
}

func TestCaptainMetaExtensionsSidebarPrefsReorderAndAvatarRefs(t *testing.T) {
	dataDir := t.TempDir()
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	// 1. Create captains with extended fields.
	_, cap1, err := st.CreateCaptain(CreateCaptainParams{
		Alias:       "舰长一",
		Avatar:      "asset:0123456789abcdef.png",
		AccentColor: " #1A73E8 ",
		Pinned:      true,
		SortOrder:   10,
		GroupTag:    " 核心组 ",
		Archived:    false,
	})
	if err != nil {
		t.Fatalf("CreateCaptain 1 failed: %v", err)
	}
	if cap1.AccentColor != "#1A73E8" || !cap1.Pinned || cap1.SortOrder != 10 || cap1.GroupTag != "核心组" || cap1.Archived {
		t.Fatalf("unexpected cap1 meta: %+v", cap1)
	}

	_, cap2, err := st.CreateCaptain(CreateCaptainParams{
		Alias:    "舰长二",
		Avatar:   "asset:0123456789abcdef.png",
		Archived: true,
	})
	if err != nil {
		t.Fatalf("CreateCaptain 2 failed: %v", err)
	}

	_, cap3, err := st.CreateCaptain(CreateCaptainParams{
		Alias:  "舰长三",
		Avatar: "helm",
	})
	if err != nil {
		t.Fatalf("CreateCaptain 3 failed: %v", err)
	}

	// 2. SidebarPrefs persistence, normalization, clone isolation, and camelCase JSON tags.
	updatedSettings, err := st.UpdateSettings(func(s *AppSettings) {
		s.SidebarPrefs = &SidebarViewPrefs{
			Mode:                " GRID ",
			Density:             "COMPACT",
			SortBy:              "RECENT",
			GroupBy:             "WORKSPACE",
			WidthPx:             320,
			CollapsedCaptainIds: []string{cap1.JamID, " ", cap1.JamID},
			ArchivedOpen:        true,
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings SidebarPrefs failed: %v", err)
	}
	if updatedSettings.SidebarPrefs == nil ||
		updatedSettings.SidebarPrefs.Mode != SidebarModeGrid ||
		updatedSettings.SidebarPrefs.Density != SidebarDensityCompact ||
		updatedSettings.SidebarPrefs.SortBy != CaptainSortRecent ||
		updatedSettings.SidebarPrefs.GroupBy != CaptainGroupWorkspace ||
		updatedSettings.SidebarPrefs.WidthPx != 320 ||
		len(updatedSettings.SidebarPrefs.CollapsedCaptainIds) != 1 ||
		updatedSettings.SidebarPrefs.CollapsedCaptainIds[0] != cap1.JamID ||
		!updatedSettings.SidebarPrefs.ArchivedOpen {
		t.Fatalf("unexpected normalized SidebarPrefs: %+v", updatedSettings.SidebarPrefs)
	}
	// Mutating returned slice must not affect store state.
	updatedSettings.SidebarPrefs.Mode = "rail"
	updatedSettings.SidebarPrefs.CollapsedCaptainIds[0] = "tampered"
	if st.GetSettings().SidebarPrefs.Mode != SidebarModeGrid || st.GetSettings().SidebarPrefs.CollapsedCaptainIds[0] != cap1.JamID {
		t.Fatalf("cloneSettings did not deep-clone SidebarPrefs")
	}

	rawSettings, err := json.Marshal(st.GetSettings())
	if err != nil {
		t.Fatalf("marshal settings failed: %v", err)
	}
	for _, needle := range []string{
		`"sidebarPrefs":{`,
		`"mode":"grid"`,
		`"density":"compact"`,
		`"sortBy":"recent"`,
		`"groupBy":"workspace"`,
		`"widthPx":320`,
		`"collapsedCaptainIds":["` + cap1.JamID + `"]`,
		`"archivedOpen":true`,
	} {
		if !strings.Contains(string(rawSettings), needle) {
			t.Fatalf("settings JSON missing %s in: %s", needle, string(rawSettings))
		}
	}

	// 3. ReorderCaptains: partial list, validation error rollback, and full persistence.
	if _, err := st.ReorderCaptains(nil); err == nil {
		t.Fatalf("expected error on empty ReorderCaptains")
	}
	if _, err := st.ReorderCaptains([]string{"cap_missing"}); err == nil {
		t.Fatalf("expected error on missing captain id")
	}
	// Partial reorder [cap3, cap1] -> cap3=1, cap1=2, remaining cap2=3.
	reordered, err := st.ReorderCaptains([]string{cap3.JamID, cap1.JamID, cap3.JamID})
	if err != nil {
		t.Fatalf("ReorderCaptains partial failed: %v", err)
	}
	if len(reordered) != 3 ||
		reordered[0].JamID != cap3.JamID || reordered[0].SortOrder != 1 ||
		reordered[1].JamID != cap1.JamID || reordered[1].SortOrder != 2 ||
		reordered[2].JamID != cap2.JamID || reordered[2].SortOrder != 3 {
		t.Fatalf("unexpected ReorderCaptains order: %+v", reordered)
	}

	// Reopen from disk to confirm all extended CaptainMeta, SidebarPrefs, and SortOrder persisted.
	reopened, err := New(dataDir)
	if err != nil {
		t.Fatalf("reopen store failed: %v", err)
	}
	reloadedCaps := reopened.ListCaptains()
	if len(reloadedCaps) != 3 ||
		reloadedCaps[0].JamID != cap3.JamID || reloadedCaps[0].SortOrder != 1 ||
		reloadedCaps[1].JamID != cap1.JamID || reloadedCaps[1].SortOrder != 2 || !reloadedCaps[1].Pinned || reloadedCaps[1].AccentColor != "#1A73E8" || reloadedCaps[1].GroupTag != "核心组" ||
		reloadedCaps[2].JamID != cap2.JamID || reloadedCaps[2].SortOrder != 3 || !reloadedCaps[2].Archived {
		t.Fatalf("reloaded captains mismatch: %+v", reloadedCaps)
	}
	if sp := reopened.GetSettings().SidebarPrefs; sp == nil || sp.Mode != SidebarModeGrid || !sp.ArchivedOpen {
		t.Fatalf("reloaded SidebarPrefs mismatch: %+v", sp)
	}

	// 4. IsAvatarAssetReferenced checks shared references and removal.
	if !reopened.IsAvatarAssetReferenced("0123456789abcdef.png") {
		t.Fatalf("expected 0123456789abcdef.png referenced")
	}
	if !reopened.IsAvatarAssetReferenced("ASSET:0123456789ABCDEF.PNG") && !reopened.IsAvatarAssetReferenced("asset:0123456789ABCDEF.PNG") {
		t.Fatalf("expected case-insensitive asset: prefix reference match")
	}
	if reopened.IsAvatarAssetReferenced("deadbeef00000000.png") {
		t.Fatalf("unexpected reference for unreferenced asset")
	}

	// Changing cap1's avatar still keeps reference via cap2.
	if _, ok := reopened.UpdateCaptain(cap1.JamID, func(c *CaptainMeta) {
		c.Avatar = "compass"
	}); !ok {
		t.Fatalf("UpdateCaptain cap1 failed")
	}
	if !reopened.IsAvatarAssetReferenced("0123456789abcdef.png") {
		t.Fatalf("expected reference still true while cap2 uses the asset")
	}

	// Deleting cap2 removes the last reference.
	if found, err := reopened.DeleteJam(cap2.JamID); err != nil || !found {
		t.Fatalf("DeleteJam cap2 failed: found=%v err=%v", found, err)
	}
	if reopened.IsAvatarAssetReferenced("0123456789abcdef.png") {
		t.Fatalf("expected reference false after last referencing captain was deleted")
	}
}

func TestWorktreeReviewHealAndDeleteJamCleanup(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "审查恢复船长"})
	if err != nil {
		t.Fatalf("CreateCaptain failed: %v", err)
	}
	coder1, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "编码船员1", CrewRole: CrewRoleCoder})
	if err != nil {
		t.Fatalf("CreateCrew coder1 failed: %v", err)
	}
	coder2, _, err := st.CreateCrew(CreateCrewParams{CaptainID: capJam.ID, Title: "编码船员2", CrewRole: CrewRoleCoder})
	if err != nil {
		t.Fatalf("CreateCrew coder2 failed: %v", err)
	}
	reviewer1, _, err := st.CreateCrew(CreateCrewParams{
		CaptainID: capJam.ID,
		Title:     "独立审查员1",
		CrewRole:  CrewRoleReviewer,
	})
	if err != nil {
		t.Fatalf("CreateCrew reviewer1 failed: %v", err)
	}
	reviewer2, _, err := st.CreateCrew(CreateCrewParams{
		CaptainID: capJam.ID,
		Title:     "独立审查员2",
		CrewRole:  CrewRoleReviewer,
	})
	if err != nil {
		t.Fatalf("CreateCrew reviewer2 failed: %v", err)
	}

	if err := st.SaveWorktree(WorktreeRecord{
		ID:        "wt_running",
		JamID:     coder1.ID,
		CaptainID: capJam.ID,
		RepoRoot:  dir,
		WtPath:    filepath.Join(dir, "wt_running"),
		Branch:    "crew/running",
		Status:    "active",
	}); err != nil {
		t.Fatalf("SaveWorktree wt_running failed: %v", err)
	}
	if err := st.SaveWorktree(WorktreeRecord{
		ID:        "wt_passed",
		JamID:     coder2.ID,
		CaptainID: capJam.ID,
		RepoRoot:  dir,
		WtPath:    filepath.Join(dir, "wt_passed"),
		Branch:    "crew/passed",
		Status:    "active",
	}); err != nil {
		t.Fatalf("SaveWorktree wt_passed failed: %v", err)
	}

	if _, err := st.UpdateWorktreeReview("wt_running", WorktreeReviewRunning, reviewer1.ID, "审查中"); err != nil {
		t.Fatalf("UpdateWorktreeReview wt_running failed: %v", err)
	}
	if _, err := st.UpdateWorktreeReview("wt_passed", WorktreeReviewPassed, reviewer2.ID, "已通过"); err != nil {
		t.Fatalf("UpdateWorktreeReview wt_passed failed: %v", err)
	}

	// Deleting reviewer1 clears ReviewCrewID and resets WorktreeReviewRunning -> WorktreeReviewNone,
	// while leaving unrelated WorktreeReviewPassed untouched.
	delRes, err := st.DeleteJamDetailed(reviewer1.ID)
	if err != nil || !delRes.Found {
		t.Fatalf("DeleteJamDetailed reviewer1 failed: res=%+v err=%v", delRes, err)
	}
	if len(delRes.UpdatedWorktrees) != 1 || delRes.UpdatedWorktrees[0].ID != "wt_running" {
		t.Fatalf("expected UpdatedWorktrees=[wt_running], got %+v", delRes.UpdatedWorktrees)
	}
	wtRunningAfterDel, ok := st.GetWorktree("wt_running")
	if !ok {
		t.Fatalf("expected wt_running to remain present after deleting independent reviewer")
	}
	if wtRunningAfterDel.ReviewStatus != WorktreeReviewNone || wtRunningAfterDel.ReviewCrewID != "" {
		t.Fatalf("expected wt_running reset to none with empty ReviewCrewID, got %+v", wtRunningAfterDel)
	}
	wtPassedAfterDel, ok := st.GetWorktree("wt_passed")
	if !ok || wtPassedAfterDel.ReviewStatus != WorktreeReviewPassed || wtPassedAfterDel.ReviewCrewID != reviewer2.ID {
		t.Fatalf("expected unrelated wt_passed to remain passed with reviewer2, got %+v (ok=%v)", wtPassedAfterDel, ok)
	}

	// Re-mark wt_running as WorktreeReviewRunning before reopening the store to verify healOnStartupLocked.
	if _, err := st.UpdateWorktreeReview("wt_running", WorktreeReviewRunning, reviewer2.ID, "重启前遗留 running"); err != nil {
		t.Fatalf("UpdateWorktreeReview wt_running before reopen failed: %v", err)
	}
	reopened, err := New(dir)
	if err != nil {
		t.Fatalf("reopen New failed: %v", err)
	}
	wtHealed, ok := reopened.GetWorktree("wt_running")
	if !ok {
		t.Fatalf("expected wt_running present after reopen")
	}
	if wtHealed.ReviewStatus != WorktreeReviewNone || wtHealed.ReviewCrewID != "" {
		t.Fatalf("expected healOnStartupLocked to reset running->none and clear ReviewCrewID, got %+v", wtHealed)
	}
	wtPassedHealed, ok := reopened.GetWorktree("wt_passed")
	if !ok || wtPassedHealed.ReviewStatus != WorktreeReviewPassed || wtPassedHealed.ReviewCrewID != reviewer2.ID {
		t.Fatalf("expected wt_passed intact after healOnStartupLocked, got %+v (ok=%v)", wtPassedHealed, ok)
	}
}

func TestDefaultAntigravityModelsExcludeHardcodedPartnerModels(t *testing.T) {
	models := DefaultAntigravityModels()
	if len(models) == 0 {
		t.Fatalf("expected non-empty default official model list")
	}
	for _, m := range models {
		lowID := strings.ToLower(strings.TrimSpace(m.ID))
		if strings.EqualFold(strings.TrimSpace(m.Group), "Partner") ||
			strings.HasPrefix(lowID, "claude-") ||
			strings.HasPrefix(lowID, "gpt-oss-") {
			t.Fatalf("unexpected hardcoded Partner model in DefaultAntigravityModels: %+v", m)
		}
	}
}

func TestRemoteSanitizationAndSnapshotOmitEvents(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	jam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "测试船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	if _, err := st.AppendEvent(jam.ID, "message", map[string]any{"text": "hello"}); err != nil {
		t.Fatalf("AppendEvent: %v", err)
	}
	_, err = st.UpdateSettings(func(s *AppSettings) {
		s.CustomModels = []CustomModelConfig{
			{
				ID:       "cm_1",
				Name:     "DeepSeek",
				Protocol: CustomProtocolOpenAI,
				BaseURL:  "https://api.deepseek.com/v1",
				APIKey:   "sk-1234567890abcdef",
				ModelID:  "deepseek-chat",
				Enabled:  true,
			},
			{
				ID:       "cm_2",
				Name:     "ShortKey",
				Protocol: CustomProtocolAnthropic,
				BaseURL:  "https://api.example.com",
				APIKey:   "short",
				ModelID:  "custom",
				Enabled:  true,
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	omitted := st.SnapshotWithOptions(SnapshotOptions{OmitEvents: true})
	if !omitted.EventsOmitted || omitted.EventsLimit != 0 || len(omitted.EventsByJam) != 0 {
		t.Fatalf("expected EventsOmitted=true with empty eventsByJam, got omitted=%v limit=%d len=%d",
			omitted.EventsOmitted, omitted.EventsLimit, len(omitted.EventsByJam))
	}

	full := st.SnapshotFor("", 300)
	if full.EventsOmitted || full.EventsLimit != 300 || len(full.EventsByJam[jam.ID]) != 1 {
		t.Fatalf("expected full snapshot with 1 event, got omitted=%v limit=%d len=%d",
			full.EventsOmitted, full.EventsLimit, len(full.EventsByJam[jam.ID]))
	}
	if full.Settings.CustomModels[0].APIKey != "sk-1234567890abcdef" {
		t.Fatalf("local full snapshot should preserve APIKey")
	}

	sanitized := SanitizeSnapshotForRemote(full)
	if sanitized.Settings.CustomModels[0].APIKey != "" || !sanitized.Settings.CustomModels[0].HasAPIKey || sanitized.Settings.CustomModels[0].APIKeyHint != "sk-***cdef" {
		t.Fatalf("unexpected sanitized cm_1: %+v", sanitized.Settings.CustomModels[0])
	}
	if sanitized.Settings.CustomModels[1].APIKey != "" || !sanitized.Settings.CustomModels[1].HasAPIKey || sanitized.Settings.CustomModels[1].APIKeyHint != "****" {
		t.Fatalf("unexpected sanitized cm_2: %+v", sanitized.Settings.CustomModels[1])
	}
	// Original store settings must remain intact.
	if st.GetSettings().CustomModels[0].APIKey != "sk-1234567890abcdef" {
		t.Fatalf("SanitizeSnapshotForRemote mutated underlying store settings")
	}
}

func TestResolveCrewProfileCaptainExplicitAutoPropagates(t *testing.T) {
	wsDir := filepath.Join(t.TempDir(), "ws")
	_ = os.MkdirAll(wsDir, 0o755)
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "全自动船长",
		DefaultWorkspacePath: wsDir,
		AcpMode:              "auto",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	// Global crew default has accept-edits, but Captain explicitly diverged to "auto".
	if _, err := st.UpdateSettings(func(s *AppSettings) {
		s.DefaultMode = "accept-edits"
		if s.CrewDefaults == nil {
			s.CrewDefaults = &CrewDefaultsConfig{}
		}
		s.CrewDefaults.DefaultProfile.Mode = "accept-edits"
		s.CrewDefaults.RoleProfiles = map[string]CrewModelProfile{
			string(CrewRoleReviewer): {Mode: "plan"},
		}
	}); err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	coderProf, _ := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleCoder, "")
	if coderProf.Mode != "auto" {
		t.Fatalf("expected Captain explicit auto mode to propagate to coder crew, got %q", coderProf.Mode)
	}
	revProf, _ := st.ResolveCrewProfileWithTier(capJam.ID, CrewRoleReviewer, "")
	if revProf.Mode != "plan" {
		t.Fatalf("expected explicit role profile mode=plan to retain precedence, got %q", revProf.Mode)
	}
}

func TestClearJamWorkspaceAndListRecentWorkspacesSkipsHomeDotDirs(t *testing.T) {
	homeDir := t.TempDir()
	t.Setenv("HOME", homeDir)
	t.Setenv("USERPROFILE", homeDir)

	dotAgents := filepath.Join(homeDir, ".agents")
	dotAgentsSub := filepath.Join(dotAgents, "skills")
	realRepo := filepath.Join(homeDir, "real-repo")
	_ = os.MkdirAll(dotAgentsSub, 0o755)
	_ = os.MkdirAll(realRepo, 0o755)

	dataDir := t.TempDir()
	st, err := New(dataDir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if _, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "DotCap",
		DefaultWorkspacePath: dotAgents,
	}); err == nil {
		t.Fatalf("expected CreateCaptain to reject hidden dot-directory %q", dotAgents)
	}
	if _, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "DotSubCap",
		DefaultWorkspacePath: dotAgentsSub,
	}); err == nil {
		t.Fatalf("expected CreateCaptain to reject nested dot-directory %q", dotAgentsSub)
	}
	if _, _, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "HomeCap",
		DefaultWorkspacePath: homeDir,
	}); err == nil {
		t.Fatalf("expected CreateCaptain to reject bare UserHomeDir %q", homeDir)
	}

	realCap, realMeta, err := st.CreateCaptain(CreateCaptainParams{
		Alias:                "RealCap",
		DefaultWorkspacePath: realRepo,
	})
	if err != nil {
		t.Fatalf("CreateCaptain realRepo: %v", err)
	}
	if err := ValidateWorkspaceDir(filepath.Join(realRepo, ".git")); err == nil {
		t.Fatalf("expected ValidateWorkspaceDir to reject .git directory")
	}
	st.UpdateJam(realCap.ID, func(j *Jam) {
		j.AcpSessionID = "sess-before-clear"
	})

	// Simulate legacy persisted settings containing ~/.agents and homeDir and verify startup healing removes them.
	st.mu.Lock()
	st.state.Settings.KnownProjects = []WorkspaceOption{
		{Path: dotAgents, Name: ".agents"},
		{Path: dotAgentsSub, Name: "skills"},
		{Path: homeDir, Name: "home"},
		{Path: realRepo, Name: "real-repo"},
	}
	if err := st.saveLocked(); err != nil {
		st.mu.Unlock()
		t.Fatalf("saveLocked: %v", err)
	}
	st.mu.Unlock()

	reloaded, err := New(dataDir)
	if err != nil {
		t.Fatalf("reload store: %v", err)
	}
	if known := reloaded.GetSettings().KnownProjects; len(known) != 1 || !strings.EqualFold(filepath.Clean(known[0].Path), filepath.Clean(realRepo)) {
		t.Fatalf("expected startup healing to prune invalid KnownProjects, got %+v", known)
	}

	recent := reloaded.ListRecentWorkspaces()
	for _, ws := range recent {
		if strings.EqualFold(filepath.Clean(ws.Path), filepath.Clean(dotAgents)) ||
			strings.EqualFold(filepath.Clean(ws.Path), filepath.Clean(dotAgentsSub)) ||
			strings.EqualFold(filepath.Clean(ws.Path), filepath.Clean(homeDir)) {
			t.Fatalf("expected disallowed workspace %q to be excluded from ListRecentWorkspaces, got %+v", ws.Path, recent)
		}
	}
	foundReal := false
	for _, ws := range recent {
		if strings.EqualFold(filepath.Clean(ws.Path), filepath.Clean(realRepo)) {
			foundReal = true
		}
	}
	if !foundReal {
		t.Fatalf("expected %q in ListRecentWorkspaces, got %+v", realRepo, recent)
	}

	cleared, err := st.ClearJamWorkspace(realCap.ID)
	if err != nil {
		t.Fatalf("ClearJamWorkspace: %v", err)
	}
	if cleared.WorkspacePath != "" || cleared.AcpSessionID != "" {
		t.Fatalf("expected empty WorkspacePath and empty AcpSessionID after ClearJamWorkspace, got %+v", cleared)
	}
	metaAfter, ok := st.GetCaptain(realCap.ID)
	if !ok || metaAfter.DefaultWorkspacePath != "" {
		t.Fatalf("expected captain DefaultWorkspacePath cleared to empty, got %+v", metaAfter)
	}

	// Verify legacy state migration clears DriveDir falsely stored as WorkspacePath/DefaultWorkspacePath.
	st.mu.Lock()
	for i := range st.state.Captains {
		if st.state.Captains[i].JamID == realCap.ID {
			st.state.Captains[i].DefaultWorkspacePath = realMeta.DriveDir
		}
	}
	for i := range st.state.Jams {
		if st.state.Jams[i].ID == realCap.ID {
			st.state.Jams[i].WorkspacePath = realMeta.DriveDir
		}
	}
	st.normalizeStateLocked(&st.state)
	var migratedCap CaptainMeta
	for _, c := range st.state.Captains {
		if c.JamID == realCap.ID {
			migratedCap = c
		}
	}
	st.mu.Unlock()
	if migratedCap.DefaultWorkspacePath != "" {
		t.Fatalf("expected normalizeStateLocked to clear DriveDir default workspace, got %q", migratedCap.DefaultWorkspacePath)
	}
	if j, ok := st.GetJam(realCap.ID); !ok || j.WorkspacePath != "" {
		t.Fatalf("expected normalizeStateLocked to clear DriveDir jam workspace, got %+v", j)
	}
}

func TestUpdateCaptainAndJamAtomic(t *testing.T) {
	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	wsDir := t.TempDir()
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "原子更新船长", DefaultWorkspacePath: wsDir})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	uCap, uJam, hasJam, uErr := st.UpdateCaptainAndJam(
		capJam.ID,
		func(c *CaptainMeta) { c.DefaultWorkspacePath = "" },
		func(j *Jam) { j.WorkspacePath = "" },
	)
	if uErr != nil || !hasJam {
		t.Fatalf("UpdateCaptainAndJam failed: hasJam=%v err=%v", hasJam, uErr)
	}
	if uCap.DefaultWorkspacePath != "" || uJam.WorkspacePath != "" {
		t.Fatalf("expected both cleared atomically, got cap=%q jam=%q", uCap.DefaultWorkspacePath, uJam.WorkspacePath)
	}
	_, _, _, missingErr := st.UpdateCaptainAndJam("cap_missing", func(c *CaptainMeta) {}, nil)
	if missingErr == nil {
		t.Fatalf("expected error on missing captain")
	}
}

func TestNoOpSkipsSaveLockedAndUpdateJamVolatile(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "防无变更写盘船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	rt := RuntimeEnvironmentStatus{AcpReady: true, AcpVersion: "1.2.3"}
	if err := st.SetRuntimeStatusE(rt); err != nil {
		t.Fatalf("SetRuntimeStatusE: %v", err)
	}
	models := []AntigravityModelInfo{{ID: "m1", DisplayName: "Model 1", Group: "G"}}
	if err := st.SetDiscoveredModelsE(models); err != nil {
		t.Fatalf("SetDiscoveredModelsE: %v", err)
	}

	statePath := filepath.Join(dir, stateFileName)
	savedBytes, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatalf("ReadFile state.json: %v", err)
	}

	// Replace state.json with a non-empty directory so ANY saveLocked() call fails immediately.
	if err := os.Remove(statePath); err != nil {
		t.Fatalf("Remove state.json: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(statePath, "blocker"), 0o755); err != nil {
		t.Fatalf("MkdirAll blocker: %v", err)
	}

	// Zero-change calls MUST skip saveLocked() + fsync and succeed cleanly.
	gotJam, ok := st.UpdateJam(capJam.ID, func(j *Jam) {
		j.Title = capJam.Title
		j.Status = capJam.Status
	})
	if !ok || gotJam.UpdatedAt != capJam.UpdatedAt || st.LastSaveError() != nil {
		t.Fatalf("expected no-op UpdateJam to skip saveLocked: ok=%v err=%v", ok, st.LastSaveError())
	}
	if err := st.SetRuntimeStatusE(rt); err != nil {
		t.Fatalf("expected no-op SetRuntimeStatusE to skip saveLocked, got: %v", err)
	}
	if err := st.SetDiscoveredModelsE(models); err != nil {
		t.Fatalf("expected no-op SetDiscoveredModelsE to skip saveLocked, got: %v", err)
	}
	if _, ok := st.UpdateJamVolatile(capJam.ID, func(j *Jam) {
		j.Title = capJam.Title
	}); !ok {
		t.Fatalf("no-op UpdateJamVolatile returned false")
	}
	// Because no-op UpdateJamVolatile did NOT set stateDirty, Close() must not attempt saveLocked().
	if err := st.Close(); err != nil {
		t.Fatalf("expected Close() with clean stateDirty to skip saveLocked, got: %v", err)
	}

	// Restore state.json and verify UpdateJamVolatile marks dirty without immediate disk write,
	// and Close() flushes it idempotently.
	if err := os.RemoveAll(statePath); err != nil {
		t.Fatalf("RemoveAll blocker: %v", err)
	}
	if err := os.WriteFile(statePath, savedBytes, 0o600); err != nil {
		t.Fatalf("restore state.json: %v", err)
	}
	beforeInfo, err := os.Stat(statePath)
	if err != nil {
		t.Fatalf("Stat state.json: %v", err)
	}

	updated, ok := st.UpdateJamVolatile(capJam.ID, func(j *Jam) {
		j.ContextLedger = &ContextLedger{
			JamID:       capJam.ID,
			TotalTokens: 12345,
			Utilization: 0.42,
			Segments:    map[string]ContextSegmentStats{"total": {Key: "total", Tokens: 12345, Ratio: 1}},
		}
	})
	if !ok || updated.ContextLedger == nil || updated.ContextLedger.TotalTokens != 12345 {
		t.Fatalf("UpdateJamVolatile did not update in-memory state: ok=%v jam=%+v", ok, updated)
	}
	midRaw, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatalf("ReadFile mid state.json: %v", err)
	}
	if bytes.Contains(midRaw, []byte("12345")) || !bytes.Equal(midRaw, savedBytes) {
		t.Fatalf("UpdateJamVolatile should not immediately write state.json (beforeSize=%d)", beforeInfo.Size())
	}

	if err := st.Close(); err != nil {
		t.Fatalf("Close() flush dirty state failed: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("second Close() should be idempotent, got: %v", err)
	}

	reloaded, err := New(dir)
	if err != nil {
		t.Fatalf("reloaded New: %v", err)
	}
	t.Cleanup(func() { _ = reloaded.Close() })
	gotReloaded, ok := reloaded.GetJam(capJam.ID)
	if !ok || gotReloaded.ContextLedger == nil || gotReloaded.ContextLedger.TotalTokens != 12345 {
		t.Fatalf("expected UpdateJamVolatile flushed on Close(), got %+v", gotReloaded.ContextLedger)
	}
}

func TestScanAllSkillsCatalogReadonlyCacheAndIsolation(t *testing.T) {
	writeSkill := func(root, dirName, name, desc, body string) {
		t.Helper()
		dir := filepath.Join(root, dirName)
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", dir, err)
		}
		content := fmt.Sprintf("---\nname: %s\ndescription: %s\n---\n%s\n", name, desc, body)
		if err := os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(content), 0o600); err != nil {
			t.Fatalf("write SKILL.md: %v", err)
		}
	}

	setupHome := func(version string, pstackSkills, globalSkills []string) string {
		t.Helper()
		home := t.TempDir()
		if version != "" {
			pstackRoot := filepath.Join(home, ".gemini", "config", "plugins", "pstack")
			if err := os.MkdirAll(filepath.Join(pstackRoot, ".antigravity-plugin"), 0o755); err != nil {
				t.Fatalf("mkdir pstack manifest: %v", err)
			}
			manifest := fmt.Sprintf(`{"name":"pstack","version":%q}`, version)
			if err := os.WriteFile(filepath.Join(pstackRoot, ".antigravity-plugin", "plugin.json"), []byte(manifest), 0o600); err != nil {
				t.Fatalf("write plugin.json: %v", err)
			}
			pDir := filepath.Join(pstackRoot, "skills")
			if err := os.MkdirAll(pDir, 0o755); err != nil {
				t.Fatalf("mkdir pstack skills: %v", err)
			}
			for _, sName := range pstackSkills {
				writeSkill(pDir, sName, sName, "pstack-"+sName, "# "+sName)
			}
		}
		gDir := filepath.Join(home, ".gemini", "config", "skills")
		for _, gName := range globalSkills {
			writeSkill(gDir, gName, gName, "global-"+gName, "# "+gName)
		}
		return home
	}

	homeA := setupHome("1.0.0", []string{"shared-skill", "pstack-only-a"}, []string{"global-only-a"})
	homeB := setupHome("2.0.0", []string{"pstack-only-b"}, []string{"global-only-b"})
	homeC := setupHome("", nil, []string{"global-only-c"})

	curHome := homeA
	origHomeFn := userHomeDirFn
	userHomeDirFn = func() (string, error) { return curHome, nil }
	t.Cleanup(func() { userHomeDirFn = origHomeFn })

	st, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	cap1, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "缓存船长1"})
	if err != nil {
		t.Fatalf("CreateCaptain 1: %v", err)
	}
	cap2, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "缓存船长2"})
	if err != nil {
		t.Fatalf("CreateCaptain 2: %v", err)
	}

	if _, err := st.WriteDriveFile(cap1.ID, "skills/shared-skill/SKILL.md", "---\nname: shared-skill\ndescription: drive-override\n---\n# Drive Override\n"); err != nil {
		t.Fatalf("WriteDriveFile cap1 shared-skill: %v", err)
	}
	if _, err := st.WriteDriveFile(cap1.ID, "skills/cap1-only/SKILL.md", "---\nname: cap1-only\ndescription: cap1\n---\n# Cap1\n"); err != nil {
		t.Fatalf("WriteDriveFile cap1-only: %v", err)
	}
	if _, err := st.WriteDriveFile(cap2.ID, "skills/cap2-only/SKILL.md", "---\nname: cap2-only\ndescription: cap2\n---\n# Cap2\n"); err != nil {
		t.Fatalf("WriteDriveFile cap2-only: %v", err)
	}

	// 1. First captain scan populates readonly pstack+global cache for homeA while cap1 Drive overrides shared-skill.
	items1, ps1, err := st.ScanAllSkillsCatalog(cap1.ID)
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog cap1: %v", err)
	}
	if !ps1.Detected || ps1.Version != "1.0.0" || ps1.SkillCount != 2 {
		t.Fatalf("unexpected PstackStatus cap1: %+v", ps1)
	}
	byName1 := make(map[string]SkillCatalogItem, len(items1))
	for _, it := range items1 {
		byName1[it.Name] = it
	}
	if byName1["shared-skill"].Source != SkillSourceDrive || byName1["shared-skill"].Description != "drive-override" {
		t.Fatalf("expected cap1 drive override for shared-skill, got %+v", byName1["shared-skill"])
	}
	if byName1["pstack-only-a"].Source != SkillSourcePstack || byName1["global-only-a"].Source != SkillSourceGlobal || byName1["cap1-only"].Source != SkillSourceDrive {
		t.Fatalf("unexpected cap1 catalog sources: %+v", byName1)
	}

	// 2. Delete readonly skills on disk in homeA and scan cap2: cache hit must still serve homeA readonly skills
	//    without leaking cap1's Drive override or cap1-only skill.
	if err := os.RemoveAll(filepath.Join(homeA, ".gemini", "config", "skills")); err != nil {
		t.Fatalf("remove homeA global skills: %v", err)
	}
	if err := os.RemoveAll(filepath.Join(homeA, ".gemini", "config", "plugins", "pstack", "skills")); err != nil {
		t.Fatalf("remove homeA pstack skills: %v", err)
	}

	items2, ps2, err := st.ScanAllSkillsCatalog(cap2.ID)
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog cap2: %v", err)
	}
	if !ps2.Detected || ps2.Version != "1.0.0" || ps2.SkillCount != 2 {
		t.Fatalf("unexpected cached PstackStatus cap2: %+v", ps2)
	}
	byName2 := make(map[string]SkillCatalogItem, len(items2))
	for _, it := range items2 {
		byName2[it.Name] = it
	}
	if byName2["shared-skill"].Source != SkillSourcePstack || byName2["shared-skill"].Description != "pstack-shared-skill" {
		t.Fatalf("expected pstack shared-skill for cap2 (no cap1 drive leak), got %+v", byName2["shared-skill"])
	}
	if byName2["pstack-only-a"].Source != SkillSourcePstack || byName2["global-only-a"].Source != SkillSourceGlobal {
		t.Fatalf("expected homeA readonly skills served from cache for cap2, got %+v", byName2)
	}
	if byName2["cap2-only"].Source != SkillSourceDrive {
		t.Fatalf("expected cap2-only drive skill, got %+v", byName2["cap2-only"])
	}
	if _, leaked := byName2["cap1-only"]; leaked {
		t.Fatalf("cap1-only leaked into cap2 catalog")
	}

	// 3. Switching userHomeDirFn to homeB isolates cache by (home, pstackSkillsDir, detected, version).
	curHome = homeB
	itemsB, psB, err := st.ScanAllSkillsCatalog(cap2.ID)
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog homeB: %v", err)
	}
	if !psB.Detected || psB.Version != "2.0.0" || psB.SkillCount != 1 {
		t.Fatalf("unexpected PstackStatus homeB: %+v", psB)
	}
	byNameB := make(map[string]SkillCatalogItem, len(itemsB))
	for _, it := range itemsB {
		byNameB[it.Name] = it
	}
	if byNameB["pstack-only-b"].Source != SkillSourcePstack || byNameB["global-only-b"].Source != SkillSourceGlobal || byNameB["cap2-only"].Source != SkillSourceDrive {
		t.Fatalf("unexpected homeB catalog: %+v", byNameB)
	}
	if _, stale := byNameB["pstack-only-a"]; stale {
		t.Fatalf("homeA pstack skill leaked into homeB")
	}
	if _, stale := byNameB["global-only-a"]; stale {
		t.Fatalf("homeA global skill leaked into homeB")
	}

	// 4. Switching userHomeDirFn to homeC (no pstack) isolates detected=false case too.
	curHome = homeC
	itemsC, psC, err := st.ScanAllSkillsCatalog(cap2.ID)
	if err != nil {
		t.Fatalf("ScanAllSkillsCatalog homeC: %v", err)
	}
	if psC.Detected || psC.SkillCount != 0 {
		t.Fatalf("unexpected PstackStatus homeC: %+v", psC)
	}
	byNameC := make(map[string]SkillCatalogItem, len(itemsC))
	for _, it := range itemsC {
		byNameC[it.Name] = it
	}
	if byNameC["global-only-c"].Source != SkillSourceGlobal || byNameC["cap2-only"].Source != SkillSourceDrive {
		t.Fatalf("unexpected homeC catalog: %+v", byNameC)
	}
	if _, stale := byNameC["pstack-only-b"]; stale {
		t.Fatalf("homeB pstack skill leaked into homeC")
	}
}
