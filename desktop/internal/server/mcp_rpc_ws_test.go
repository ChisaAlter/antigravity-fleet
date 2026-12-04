package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/piagent"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

// minimalValidPNG is a 1x1 transparent PNG byte slice for image preview/attachment tests.
var minimalValidPNG, _ = base64.StdEncoding.DecodeString(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
)

func initTestGitRepo(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	run := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v failed: %v (%s)", args, err, string(out))
		}
	}
	run("init")
	run("config", "user.email", "test@example.com")
	run("config", "user.name", "Test")
	for rel, content := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir file parent: %v", err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatalf("write file %s: %v", rel, err)
		}
	}
	run("add", ".")
	run("commit", "-m", "init")
}

func postCrewMCP(t *testing.T, srv *Server, crewJamID, token string, body any) (*http.Response, []byte) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal crew mcp body: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.CrewMCPEndpoint(crewJamID), bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new crew mcp req: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do crew mcp req: %v", err)
	}
	respBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, respBody
}

func callCrewMCPTool(t *testing.T, srv *Server, crewJamID, toolName string, args any) (map[string]any, bool) {
	t.Helper()
	resp, raw := postCrewMCP(t, srv, crewJamID, srv.CrewMCPToken(crewJamID), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      toolName,
			"arguments": args,
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("crew mcp tool %s HTTP %d: %s", toolName, resp.StatusCode, string(raw))
	}
	var rpcResp struct {
		Result mcpCallToolResult `json:"result"`
		Error  *mcpRPCError      `json:"error"`
	}
	if err := json.Unmarshal(raw, &rpcResp); err != nil {
		t.Fatalf("unmarshal crew mcp resp: %v (%s)", err, string(raw))
	}
	if rpcResp.Error != nil {
		t.Fatalf("crew mcp tool %s jsonrpc error: %+v", toolName, rpcResp.Error)
	}
	if len(rpcResp.Result.Content) == 0 {
		t.Fatalf("crew mcp tool %s returned empty content", toolName)
	}
	if rpcResp.Result.IsError {
		return map[string]any{"errorText": rpcResp.Result.Content[0].Text}, true
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(rpcResp.Result.Content[0].Text), &parsed); err != nil {
		t.Fatalf("parse crew tool %s JSON text: %v (%s)", toolName, err, rpcResp.Result.Content[0].Text)
	}
	return parsed, false
}

func TestCrewMCPIsolatedAuthAndFourToolsLifecycle(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "隔离测试船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crew1, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员1"})
	if err != nil {
		t.Fatalf("CreateCrew 1: %v", err)
	}
	crew2, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "船员2"})
	if err != nil {
		t.Fatalf("CreateCrew 2: %v", err)
	}

	task1, err := st.CreateTask(store.CreateTaskParams{
		CaptainID:      capJam.ID,
		Title:          "分配给船员1的任务",
		AssigneeCrewID: crew1.ID,
		Status:         store.TaskStatusInProgress,
	})
	if err != nil {
		t.Fatalf("CreateTask 1: %v", err)
	}
	taskOther, err := st.CreateTask(store.CreateTaskParams{
		CaptainID:      capJam.ID,
		Title:          "船员2的任务",
		AssigneeCrewID: crew2.ID,
	})
	if err != nil {
		t.Fatalf("CreateTask 2: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	tok1 := srv.CrewMCPToken(crew1.ID)
	tok2 := srv.CrewMCPToken(crew2.ID)
	if tok1 == "" || tok2 == "" || tok1 == tok2 || tok1 == srv.Token() {
		t.Fatalf("crew tokens must be distinct HMAC tokens, got tok1=%q tok2=%q", tok1, tok2)
	}

	// 1. Strict isolation: crew token cannot access Captain MCP; captain token & sibling crew token cannot access Crew1 MCP!
	if resp, _ := postMCP(t, srv, capJam.ID, tok1, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("crew token must be rejected on Captain MCP, got %d", resp.StatusCode)
	}
	if resp, _ := postCrewMCP(t, srv, crew1.ID, srv.Token(), map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("captain token must be rejected on Crew MCP, got %d", resp.StatusCode)
	}
	if resp, _ := postCrewMCP(t, srv, crew1.ID, tok2, map[string]any{"jsonrpc": "2.0", "id": 1, "method": "ping"}); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("crew2 token must be rejected on Crew1 MCP, got %d", resp.StatusCode)
	}

	// 2. Protocol version 2025-11-25 negotiation + exact 4 crew tools
	initResp, initRaw := postCrewMCP(t, srv, crew1.ID, tok1, map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2025-11-25"},
	})
	if initResp.StatusCode != http.StatusOK || !strings.Contains(string(initRaw), `"2025-11-25"`) {
		t.Fatalf("expected 2025-11-25 negotiation on Crew MCP, got %d %s", initResp.StatusCode, string(initRaw))
	}

	listResp, listRaw := postCrewMCP(t, srv, crew1.ID, tok1, map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/list",
	})
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("crew tools/list failed: %d", listResp.StatusCode)
	}
	var decoded struct {
		Result struct {
			Tools []mcpToolDef `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(listRaw, &decoded); err != nil {
		t.Fatalf("decode crew tools/list: %v", err)
	}
	wantCrewTools := map[string]bool{
		"report_to_captain": true,
		"issue_read":        true,
		"issue_update":      true,
		"clarify_questions": true,
		"worktree_diff":     true,
		"git_inspect":       true,
	}
	if len(decoded.Result.Tools) != len(wantCrewTools) {
		t.Fatalf("expected %d crew tools, got %d", len(wantCrewTools), len(decoded.Result.Tools))
	}
	for _, td := range decoded.Result.Tools {
		if !wantCrewTools[td.Name] {
			t.Fatalf("unexpected crew tool: %s", td.Name)
		}
	}

	// Subscribe WS to verify driveChanged & clarify patches!
	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 3. report_to_captain writes reports/<CREW-CODE>.md atomically and broadcasts driveChanged
	repRes, isErr := callCrewMCPTool(t, srv, crew1.ID, "report_to_captain", map[string]any{
		"state":          "final",
		"summary":        "接口已重构完成",
		"reportMarkdown": "# 交付报告\n- 全部单测通过\n",
	})
	if isErr || repRes["ok"] != true {
		t.Fatalf("report_to_captain failed: err=%v res=%v", isErr, repRes)
	}
	reportPath := fmt.Sprintf("reports/%s.md", crew1.Code)
	gotReport, err := st.ReadDriveFile(capJam.ID, reportPath)
	if err != nil || !strings.Contains(gotReport, "全部单测通过") {
		t.Fatalf("expected report at %s, got err=%v content=%q", reportPath, err, gotReport)
	}

	// Verify DriveChanged arrived on WS
	gotDriveChanged := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !gotDriveChanged {
		f := readFrame(t, conn, 2*time.Second)
		if f.Type == "state_patch" && f.Patch != nil && f.Patch.DriveChanged != nil &&
			f.Patch.DriveChanged.CaptainID == capJam.ID && f.Patch.DriveChanged.Path == reportPath {
			gotDriveChanged = true
		}
	}
	if !gotDriveChanged {
		t.Fatalf("expected state_patch with DriveChanged for %s", reportPath)
	}

	// 4. issue_read reads own tasks & rejects unrelated tasks
	readAll, isErr := callCrewMCPTool(t, srv, crew1.ID, "issue_read", map[string]any{})
	if isErr || int(readAll["count"].(float64)) != 1 {
		t.Fatalf("issue_read expected 1 assigned task, got err=%v res=%v", isErr, readAll)
	}
	if _, isErr := callCrewMCPTool(t, srv, crew1.ID, "issue_read", map[string]any{"taskId": taskOther.Code}); !isErr {
		t.Fatalf("issue_read should reject unrelated task %s", taskOther.Code)
	}

	// 5. issue_update advances own task to in_review with comment, rejects 'done' and rejects other crew's task
	updRes, isErr := callCrewMCPTool(t, srv, crew1.ID, "issue_update", map[string]any{
		"taskId":  task1.Code,
		"status":  "in_review",
		"comment": "请验收报告与 Diff",
	})
	if isErr {
		t.Fatalf("issue_update failed: %v", updRes)
	}
	updatedTask, _ := st.GetTask(task1.ID)
	if updatedTask.Status != store.TaskStatusInReview || len(updatedTask.Comments) != 1 {
		t.Fatalf("unexpected task after issue_update: %+v", updatedTask)
	}
	if _, isErr := callCrewMCPTool(t, srv, crew1.ID, "issue_update", map[string]any{"taskId": task1.Code, "status": "done"}); !isErr {
		t.Fatalf("crew issue_update must reject status=done")
	}
	if _, isErr := callCrewMCPTool(t, srv, crew1.ID, "issue_update", map[string]any{"taskId": taskOther.Code, "status": "in_progress"}); !isErr {
		t.Fatalf("crew issue_update must reject unassigned task")
	}

	// 6. clarify_questions creates AskKindClarify for crew and flips Captain Card CrewNeedsYou=true
	clarifyRes, isErr := callCrewMCPTool(t, srv, crew1.ID, "clarify_questions", map[string]any{
		"title":    "选择鉴权方案",
		"question": "请确认是否使用 HMAC-SHA256？",
		"options": []map[string]any{
			{"id": "hmac", "label": "使用 HMAC-SHA256"},
			{"id": "jwt", "label": "使用 JWT"},
		},
	})
	if isErr || clarifyRes["status"] != "awaiting_user_answer" {
		t.Fatalf("crew clarify_questions failed: err=%v res=%v", isErr, clarifyRes)
	}
	capCard, _ := st.BuildThreadCard(capJam.ID)
	if !capCard.CrewNeedsYou {
		t.Fatalf("expected captain card CrewNeedsYou=true after crew clarify_questions")
	}
}

func TestClarifyQuestionsUpdateDigestAndAskGuard(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "规划船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var receivedPrompts []string
	var promptsMu sync.Mutex
	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				promptsMu.Lock()
				receivedPrompts = append(receivedPrompts, firstPromptText(blocks))
				promptsMu.Unlock()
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

	// 1. Captain MCP negotiates 2025-11-25 and tolerates empty arguments
	initResp, initRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params":  map[string]any{"protocolVersion": "2025-11-25"},
	})
	if initResp.StatusCode != http.StatusOK || !strings.Contains(string(initRaw), `"2025-11-25"`) {
		t.Fatalf("expected Captain MCP 2025-11-25 negotiation, got %d %s", initResp.StatusCode, string(initRaw))
	}

	// Empty arguments (omitted) on list_crew & task_list must succeed; invalid task_list status must fail!
	emptyResp, emptyRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      2,
		"method":  "tools/call",
		"params":  map[string]any{"name": "list_crew"},
	})
	if emptyResp.StatusCode != http.StatusOK || strings.Contains(string(emptyRaw), `"isError":true`) {
		t.Fatalf("empty arguments on list_crew should succeed, got %s", string(emptyRaw))
	}
	if _, isErr := callMCPTool(t, srv, capJam.ID, "task_list", map[string]any{"status": "bogus_status"}); !isErr {
		t.Fatalf("task_list with invalid status must return error")
	}

	// 2. Captain clarify_questions -> AskKindClarify
	cRes, isErr := callMCPTool(t, srv, capJam.ID, "clarify_questions", map[string]any{
		"title":    "确认发布策略",
		"question": "请选择本次发布策略",
		"options": []map[string]any{
			{"id": "canary", "label": "灰度发布"},
			{"id": "full", "label": "全量发布"},
		},
	})
	if isErr || cRes["status"] != "awaiting_user_answer" {
		t.Fatalf("clarify_questions failed: err=%v res=%v", isErr, cRes)
	}
	askID := cRes["askId"].(string)

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 3. Empty clarify submit (no text, no note, no optionId) must be rejected and keep ask live!
	emptyAns, _ := callRPC(t, conn, "clarify-empty", "ask.respond", map[string]any{
		"askId":  askID,
		"answer": map[string]any{"decision": "approve"},
	})
	if emptyAns.Error == nil || emptyAns.Error.Code != "INVALID_PARAMS" {
		t.Fatalf("expected INVALID_PARAMS for empty clarify answer, got %+v", emptyAns)
	}
	stillLive, _ := st.GetAsk(askID)
	if stillLive.Status != store.AskStatusLive {
		t.Fatalf("ask should remain live after rejected empty reply, got %s", stillLive.Status)
	}

	// 4. Answering with optionId resolves ask, resolves option label, and wakes Captain!
	okAns, _ := callRPC(t, conn, "clarify-ok", "ask.respond", map[string]any{
		"askId":  askID,
		"answer": map[string]any{"optionId": "canary"},
	})
	if okAns.Error != nil {
		t.Fatalf("ask.respond clarify failed: %+v", okAns.Error)
	}
	waitUntil(t, 4*time.Second, "captain woken with resolved clarify option label", func() bool {
		promptsMu.Lock()
		defer promptsMu.Unlock()
		return len(receivedPrompts) == 1 && strings.Contains(receivedPrompts[0], "灰度发布")
	})

	// 5. ask.dismiss on already-answered ask must fail with INVALID_STATE (no overwrite)!
	dismissRes, _ := callRPC(t, conn, "dismiss-answered", "ask.dismiss", map[string]any{
		"askId": askID,
	})
	if dismissRes.Error == nil || dismissRes.Error.Code != "INVALID_STATE" {
		t.Fatalf("expected INVALID_STATE dismissing answered ask, got %+v", dismissRes)
	}

	// 6. update_digest writes DIGEST.md with Needs you items
	digRes, isErr := callMCPTool(t, srv, capJam.ID, "update_digest", map[string]any{
		"content":       "## 当前进度\n- 全部服务运行正常",
		"needsYouItems": []string{"审阅 CREW-1 的合并请求"},
	})
	if isErr || int(digRes["needsYouCount"].(float64)) != 1 {
		t.Fatalf("update_digest failed: err=%v res=%v", isErr, digRes)
	}
	digContent, err := st.ReadDriveFile(capJam.ID, "DIGEST.md")
	if err != nil || !strings.Contains(digContent, "## Needs you") || !strings.Contains(digContent, "审阅 CREW-1") {
		t.Fatalf("unexpected DIGEST.md content: err=%v content=%q", err, digContent)
	}
}

func TestBatchDispatchAtomicRollbackWorktreeAndGuards(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "git-repo")
	initTestGitRepo(t, repoDir, map[string]string{"main.go": "package main\n"})
	plainDir := filepath.Join(t.TempDir(), "non-git")
	_ = os.MkdirAll(plainDir, 0o755)
	extraDir := filepath.Join(t.TempDir(), "extra-ref")
	_ = os.MkdirAll(extraDir, 0o755)

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = false
		s.MaxConcurrentCrew = 4
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "原子派发船长",
		DefaultWorkspacePath: repoDir,
		AcpThoughtLevel:      "max", // verify normalization
		AcpMode:              "auto",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Batch dispatch where Task 1 creates a real worktree and Task 2 fails (useWorktree=true on non-git dir)
	// -> MUST atomically roll back Task 1's crew AND worktree (zero zombie working crew)!
	_, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{"title": "有效代码改动", "brief": "实现新功能", "workspacePath": repoDir, "useWorktree": true},
			{"title": "非法非Git工作树", "brief": "修改文件", "workspacePath": plainDir, "useWorktree": true},
		},
	})
	if !isErr {
		t.Fatalf("expected batch dispatch to fail when task 2 cannot create worktree")
	}
	if crew := st.ListCrewByCaptain(capJam.ID); len(crew) != 0 {
		t.Fatalf("expected 0 leaked crew after batch rollback, got %d: %+v", len(crew), crew)
	}
	if wts := st.ListWorktrees(); len(wts) != 0 {
		t.Fatalf("expected 0 leaked worktrees after batch rollback, got %d: %+v", len(wts), wts)
	}

	// 2. Write task in Git repo with omitted useWorktree defaults to true; explicit false disables it!
	dRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{"title": "实现登录模块", "brief": "编写 auth.go 并添加单元测试", "additionalDirs": []string{extraDir}},
			{"title": "只读关闭工作树", "brief": "修改配置但显式关闭", "useWorktree": false},
		},
	})
	if isErr {
		t.Fatalf("dispatch_crew failed: %v", dRes)
	}
	dispatched := dRes["dispatched"].([]any)
	first := dispatched[0].(map[string]any)
	second := dispatched[1].(map[string]any)
	if first["worktreeId"] == nil || first["worktreeId"].(string) == "" {
		t.Fatalf("expected write task in Git repo to auto-enable worktree, got %+v", first)
	}
	if second["worktreeId"] != nil && second["worktreeId"].(string) != "" {
		t.Fatalf("expected explicit useWorktree=false to skip worktree, got %+v", second)
	}

	crew1ID := first["jamId"].(string)
	crew1, _ := st.GetJam(crew1ID)
	if crew1.AcpThoughtLevel != "xhigh" || crew1.AcpMode != "auto" {
		t.Fatalf("expected normalized thoughtLevel=xhigh & mode=auto, got thought=%q mode=%q", crew1.AcpThoughtLevel, crew1.AcpMode)
	}
	if len(crew1.AdditionalDirs) != 1 || crew1.AdditionalDirs[0] != extraDir {
		t.Fatalf("expected AdditionalDirs preserved, got %+v", crew1.AdditionalDirs)
	}

	// Wait for crew turns to finish before testing archive dirty guard
	waitUntil(t, 4*time.Second, "crew1 done", func() bool {
		j, _ := st.GetJam(crew1ID)
		return j.Status == store.JamStatusDone || j.Status == store.JamStatusIdle
	})

	// 3. Make crew1's worktree dirty -> archive_crew without force=true (even with discardWorktree=true) MUST fail!
	wt1, _ := st.GetWorktree(crew1.WorktreeID)
	if err := os.WriteFile(filepath.Join(wt1.WtPath, "dirty.txt"), []byte("uncommitted"), 0o644); err != nil {
		t.Fatalf("write dirty file: %v", err)
	}
	if _, isErr := callMCPTool(t, srv, capJam.ID, "archive_crew", map[string]any{"crewId": crew1.Code}); !isErr {
		t.Fatalf("archive_crew must reject dirty worktree without force=true")
	}
	if _, isErr := callMCPTool(t, srv, capJam.ID, "archive_crew", map[string]any{
		"crewId":          crew1.Code,
		"discardWorktree": true,
	}); !isErr {
		t.Fatalf("archive_crew with discardWorktree=true alone (force=false) must STILL reject dirty worktree")
	}
	// With explicit force=true (and discardWorktree=true) it succeeds and removes worktree dir + clears WorktreeID!
	archRes, isErr := callMCPTool(t, srv, capJam.ID, "archive_crew", map[string]any{
		"crewId":          crew1.Code,
		"discardWorktree": true,
		"force":           true,
	})
	if isErr || archRes["archived"] != true {
		t.Fatalf("archive_crew force=true failed: err=%v res=%v", isErr, archRes)
	}
	if _, statErr := os.Stat(wt1.WtPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected worktree dir removed after archive, statErr=%v", statErr)
	}
	afterArch, _ := st.GetJam(crew1ID)
	if afterArch.WorktreeID != "" || afterArch.Unread || afterArch.ActiveRunStartedAt != "" {
		t.Fatalf("expected WorktreeID/Unread/ActiveRunStartedAt cleared on archive, got %+v", afterArch)
	}

	// 4. Paused captain rejects both chat.send (CAPTAIN_PAUSED) and message_crew!
	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	_, _ = callRPC(t, conn, "pause-cap", "captain.update", map[string]any{
		"captainId": capJam.ID,
		"paused":    true,
	})
	pausedSend, _ := callRPC(t, conn, "send-paused", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "应该被暂停拦截",
	})
	if pausedSend.Error == nil || pausedSend.Error.Code != "CAPTAIN_PAUSED" {
		t.Fatalf("expected CAPTAIN_PAUSED on chat.send, got %+v", pausedSend)
	}
	crew2Code := second["code"].(string)
	if _, isErr := callMCPTool(t, srv, capJam.ID, "message_crew", map[string]any{
		"code":    crew2Code,
		"message": "暂停时禁止唤醒",
	}); !isErr {
		t.Fatalf("message_crew must fail when captain is paused")
	}
}

func TestTaskNullClearEnumValidationDAGCycleAndUnlock(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "任务板船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crew, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "开发船员"})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Create parent T1 and child T2 blockedBy T1, assigned to crew
	t1Res, isErr := callMCPTool(t, srv, capJam.ID, "task_create", map[string]any{
		"title":  "上游任务 T1",
		"status": "in_progress",
	})
	if isErr {
		t.Fatalf("task_create T1 failed: %v", t1Res)
	}
	t1ID := t1Res["task"].(map[string]any)["id"].(string)
	t1Code := t1Res["task"].(map[string]any)["code"].(string)

	// Invalid status on task_update must FAIL and NOT reset T1 from in_progress to todo!
	if _, isErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{
		"taskId": t1Code,
		"status": "completed",
	}); !isErr {
		t.Fatalf("task_update must reject invalid status 'completed'")
	}
	t1Check, _ := st.GetTask(t1ID)
	if t1Check.Status != store.TaskStatusInProgress {
		t.Fatalf("T1 status must remain in_progress, got %s", t1Check.Status)
	}

	t2Res, isErr := callMCPTool(t, srv, capJam.ID, "task_create", map[string]any{
		"title":          "下游任务 T2",
		"status":         "waiting",
		"parentId":       t1Code,
		"assigneeCrewId": crew.Code,
		"blockedBy":      []string{t1Code},
	})
	if isErr {
		t.Fatalf("task_create T2 failed: %v", t2Res)
	}
	t2ID := t2Res["task"].(map[string]any)["id"].(string)
	t2Code := t2Res["task"].(map[string]any)["code"].(string)

	// 2. DAG cycle rejection (T1 blockedBy T2 while T2 blockedBy T1) via both MCP and RPC!
	if _, isErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{
		"taskId":    t1Code,
		"blockedBy": []string{t2Code},
	}); !isErr {
		t.Fatalf("MCP task_update must reject DAG cycle")
	}
	cycleRPC, _ := callRPC(t, conn, "task-cycle", "task.update", map[string]any{
		"taskId":    t1ID,
		"blockedBy": []string{t2ID},
	})
	if cycleRPC.Error == nil || cycleRPC.Error.Code != "TASK_CYCLE" {
		t.Fatalf("RPC task.update expected TASK_CYCLE, got %+v", cycleRPC)
	}

	// 3. Explicit JSON null clears parentId & assigneeCrewId!
	clearRPC, _ := callRPC(t, conn, "task-clear-null", "task.update", map[string]any{
		"taskId":         t2ID,
		"parentId":       nil,
		"assigneeCrewId": nil,
	})
	if clearRPC.Error != nil {
		t.Fatalf("task.update null clear failed: %+v", clearRPC.Error)
	}
	t2AfterClear, _ := st.GetTask(t2ID)
	if t2AfterClear.ParentID != "" || t2AfterClear.AssigneeCrewID != "" {
		t.Fatalf("expected parentId and assigneeCrewId cleared by JSON null, got %+v", t2AfterClear)
	}

	// 4. Updating T1 -> done returns unlockedTasks containing T2!
	doneRes, isErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{
		"taskId": t1Code,
		"status": "done",
	})
	if isErr {
		t.Fatalf("task_update done failed: %v", doneRes)
	}
	unlocked, ok := doneRes["unlockedTasks"].([]any)
	if !ok || len(unlocked) != 1 || unlocked[0].(map[string]any)["id"] != t2ID {
		t.Fatalf("expected unlockedTasks=[T2], got %+v", doneRes["unlockedTasks"])
	}

	// 5. task.delete pushes updated T2 (with T1 removed from blockedBy) in StatePatch.Tasks
	delRPC, pushed := callRPC(t, conn, "task-del", "task.delete", map[string]any{"taskId": t1ID})
	if delRPC.Error != nil {
		t.Fatalf("task.delete failed: %+v", delRPC.Error)
	}
	foundUpdatedT2 := false
	for _, f := range pushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, tk := range f.Patch.Tasks {
				if tk.ID == t2ID && len(tk.BlockedBy) == 0 {
					foundUpdatedT2 = true
				}
			}
		}
	}
	if !foundUpdatedT2 {
		t.Fatalf("expected task.delete StatePatch to broadcast updated T2 with cleared blockedBy")
	}
}

func TestWorktreeMergeAutoCompleteConflictRebaseAndCrewDelete(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "merge-repo")
	initTestGitRepo(t, repoDir, map[string]string{
		"shared.txt": "line1\n",
		"clean.txt":  "base\n",
	})

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "合并船长",
		DefaultWorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// Create upstream task T1 + downstream T2 blockedBy T1
	t1, _ := st.CreateTask(store.CreateTaskParams{
		CaptainID: capJam.ID,
		Title:     "功能开发 T1",
		Status:    store.TaskStatusInProgress,
	})
	t2, _ := st.CreateTask(store.CreateTaskParams{
		CaptainID: capJam.ID,
		Title:     "下游验收 T2",
		Status:    store.TaskStatusWaiting,
		BlockedBy: []string{t1.ID},
	})

	// Crew A: clean merge with linked task T1
	crewA, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "干净合并船员",
		WorkspacePath: repoDir,
		TaskID:        t1.ID,
	})
	wtA, err := worktree.Create(repoDir, crewA.ID, "")
	if err != nil {
		t.Fatalf("worktree.Create A: %v", err)
	}
	wtA.CaptainID = capJam.ID
	_ = st.SaveWorktree(*wtA)
	crewA, _ = st.UpdateJam(crewA.ID, func(j *store.Jam) {
		j.WorktreeID = wtA.ID
		j.WorkspacePath = wtA.WtPath
	})
	_ = os.WriteFile(filepath.Join(wtA.WtPath, "clean.txt"), []byte("base\nfrom crew A\n"), 0o644)

	// Crew B: conflicted merge
	crewB, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "冲突船员",
		WorkspacePath: repoDir,
	})
	wtB, err := worktree.Create(repoDir, crewB.ID, "")
	if err != nil {
		t.Fatalf("worktree.Create B: %v", err)
	}
	wtB.CaptainID = capJam.ID
	_ = st.SaveWorktree(*wtB)
	crewB, _ = st.UpdateJam(crewB.ID, func(j *store.Jam) {
		j.WorktreeID = wtB.ID
		j.WorkspacePath = wtB.WtPath
		j.Status = store.JamStatusArchived // test rebase auto-unarchive too!
	})
	_ = os.WriteFile(filepath.Join(wtB.WtPath, "shared.txt"), []byte("crew B version\n"), 0o644)

	// Advance main repo on shared.txt to guarantee a real conflict with Crew B!
	_ = os.WriteFile(filepath.Join(repoDir, "shared.txt"), []byte("main branch version\n"), 0o644)
	cmdAdd := exec.Command("git", "add", "shared.txt")
	cmdAdd.Dir = repoDir
	_, _ = cmdAdd.CombinedOutput()
	cmdCi := exec.Command("git", "commit", "-m", "main change shared.txt")
	cmdCi.Dir = repoDir
	if out, ciErr := cmdCi.CombinedOutput(); ciErr != nil {
		t.Fatalf("git commit main conflict setup: %v (%s)", ciErr, string(out))
	}

	var rebasePromptReceived string
	var rebaseMu sync.Mutex
	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.Contains(txt, "Worktree 合并冲突自动 Rebase 指引") {
					rebaseMu.Lock()
					rebasePromptReceived = txt
					rebaseMu.Unlock()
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

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Merge Crew A -> succeeds, auto-completes T1 to done, adds comment, returns unlocked T2!
	mergeARes, _ := callRPC(t, conn, "merge-a", "worktree.merge", map[string]any{
		"worktreeId": wtA.ID,
		"strategy":   "squash",
	})
	if mergeARes.Error != nil {
		t.Fatalf("worktree.merge A failed: %+v", mergeARes.Error)
	}
	mAMap := mergeARes.Result.(map[string]any)
	if mAMap["merged"] != true || mAMap["conflicted"] != false {
		t.Fatalf("unexpected merge A result: %+v", mAMap)
	}
	t1After, _ := st.GetTask(t1.ID)
	if t1After.Status != store.TaskStatusDone || len(t1After.Comments) == 0 {
		t.Fatalf("expected T1 auto-completed with merge comment, got %+v", t1After)
	}
	unlockedList, ok := mAMap["unlockedTasks"].([]any)
	if !ok || len(unlockedList) != 1 || unlockedList[0].(map[string]any)["id"] != t2.ID {
		t.Fatalf("expected T2 in unlockedTasks, got %+v", mAMap["unlockedTasks"])
	}

	// 2. Merge Crew B -> conflict returns STRUCTURED non-error response (merged=false, conflicted=true, conflictFiles=[shared.txt])!
	mergeBRes, _ := callRPC(t, conn, "merge-b", "worktree.merge", map[string]any{
		"worktreeId": wtB.ID,
		"strategy":   "merge",
	})
	if mergeBRes.Error != nil {
		t.Fatalf("conflict merge must return structured result, NOT RPCError: %+v", mergeBRes.Error)
	}
	mBMap := mergeBRes.Result.(map[string]any)
	if mBMap["merged"] != false || mBMap["conflicted"] != true {
		t.Fatalf("expected merged=false conflicted=true, got %+v", mBMap)
	}
	cFiles, ok := mBMap["conflictFiles"].([]any)
	if !ok || len(cFiles) == 0 || cFiles[0].(string) != "shared.txt" {
		t.Fatalf("expected conflictFiles=[shared.txt], got %+v", mBMap["conflictFiles"])
	}

	// 3. worktree.rebase unarchives Crew B and enqueues rebase prompt containing shared.txt!
	rebaseRes, _ := callRPC(t, conn, "rebase-b", "worktree.rebase", map[string]any{
		"worktreeId": wtB.ID,
	})
	if rebaseRes.Error != nil {
		t.Fatalf("worktree.rebase failed: %+v", rebaseRes.Error)
	}
	waitUntil(t, 4*time.Second, "crew B received rebase prompt", func() bool {
		rebaseMu.Lock()
		defer rebaseMu.Unlock()
		return strings.Contains(rebasePromptReceived, "shared.txt")
	})
	waitUntil(t, 4*time.Second, "crew B settled after rebase turn", func() bool {
		j, _ := st.GetJam(crewB.ID)
		return j.Status != store.JamStatusWorking
	})

	// 4. crew.delete with force=false blocks dirty worktree; force=true deletes & pushes RemovedWorktreeIDs (no ghost Worktrees)!
	delBlocked, _ := callRPC(t, conn, "del-b-no-force", "crew.delete", map[string]any{
		"jamId": crewB.ID,
		"force": false,
	})
	if delBlocked.Error == nil || delBlocked.Error.Code != "WORKTREE_DIRTY" {
		t.Fatalf("expected WORKTREE_DIRTY when crew.delete force=false, got %+v", delBlocked)
	}

	delForce, pushed := callRPC(t, conn, "del-b-force", "crew.delete", map[string]any{
		"jamId": crewB.ID,
		"force": true,
	})
	if delForce.Error != nil {
		t.Fatalf("crew.delete force=true failed: %+v", delForce.Error)
	}
	sawRemovedWt := false
	for _, f := range pushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, w := range f.Patch.Worktrees {
				if w.ID == wtB.ID {
					t.Fatalf("crew.delete must NOT broadcast deleted worktree %s in patch.Worktrees", wtB.ID)
				}
			}
			for _, rid := range f.Patch.RemovedWorktreeIDs {
				if rid == wtB.ID {
					sawRemovedWt = true
				}
			}
		}
	}
	if !sawRemovedWt {
		t.Fatalf("expected crew.delete StatePatch to include RemovedWorktreeIDs=[%s]", wtB.ID)
	}

	// 5. Verify new helper RPCs: crew.unarchive, crew.releasePerson, captain.resetContext, runtime.clearInterruptedNotices
	unarchRes, _ := callRPC(t, conn, "unarch-a", "crew.unarchive", map[string]any{"jamId": crewA.ID})
	if unarchRes.Error != nil {
		t.Fatalf("crew.unarchive failed: %+v", unarchRes.Error)
	}
	sendCrewRes, _ := callRPC(t, conn, "msg-crew-a", "chat.send", map[string]any{
		"jamId": crewA.ID,
		"text":  "人工直接接管",
	})
	if sendCrewRes.Error != nil {
		t.Fatalf("chat.send on crew failed: %+v", sendCrewRes.Error)
	}
	crewAAfterSend, _ := st.GetJam(crewA.ID)
	if !crewAAfterSend.PersonActive {
		t.Fatalf("expected chat.send on crew to set PersonActive=true")
	}
	relRes, _ := callRPC(t, conn, "release-a", "crew.releasePerson", map[string]any{"jamId": crewA.ID})
	if relRes.Error != nil {
		t.Fatalf("crew.releasePerson failed: %+v", relRes.Error)
	}
	crewAAfterRel, _ := st.GetJam(crewA.ID)
	if crewAAfterRel.PersonActive {
		t.Fatalf("expected crew.releasePerson to set PersonActive=false")
	}

	// captain.resetContext clears Usage and LastSummary
	_, _ = st.UpdateJam(capJam.ID, func(j *store.Jam) {
		j.LastSummary = "old summary"
		j.Usage = &store.TokenUsage{InputTokens: 500, OutputTokens: 200, TotalTokens: 700}
	})
	resetRes, _ := callRPC(t, conn, "reset-cap", "captain.resetContext", map[string]any{"captainId": capJam.ID})
	if resetRes.Error != nil {
		t.Fatalf("captain.resetContext failed: %+v", resetRes.Error)
	}
	capAfterReset, _ := st.GetJam(capJam.ID)
	if capAfterReset.Usage != nil || capAfterReset.LastSummary != "" {
		t.Fatalf("expected resetContext to clear Usage & LastSummary, got usage=%+v summary=%q", capAfterReset.Usage, capAfterReset.LastSummary)
	}

	clrRes, _ := callRPC(t, conn, "clr-notices", "runtime.clearInterruptedNotices", map[string]any{})
	if clrRes.Error != nil {
		t.Fatalf("runtime.clearInterruptedNotices failed: %+v", clrRes.Error)
	}
}

func TestDesktopExternalImagePreviewAndSecurityGuards(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	// External folder NOT registered in any workspace/drive/knownProjects!
	externalDir := t.TempDir()
	extPNG := filepath.Join(externalDir, "dropped-shot.png")
	if err := os.WriteFile(extPNG, minimalValidPNG, 0o644); err != nil {
		t.Fatalf("write ext png: %v", err)
	}
	fakePNG := filepath.Join(externalDir, "fake-secret.png")
	if err := os.WriteFile(fakePNG, []byte("SECRET_ENV_TOKEN=12345"), 0o644); err != nil {
		t.Fatalf("write fake png: %v", err)
	}
	extTxt := filepath.Join(externalDir, "secret.txt")
	if err := os.WriteFile(extTxt, []byte("private note"), 0o644); err != nil {
		t.Fatalf("write ext txt: %v", err)
	}

	// 1. Valid external PNG succeeds in readFilePreview!
	prev, rpcErr := readFilePreview(st, extPNG, 0)
	if rpcErr != nil {
		t.Fatalf("expected external PNG preview to succeed, got %+v", rpcErr)
	}
	if !prev.IsImage || prev.MimeType != "image/png" || !strings.HasPrefix(prev.Data, "data:image/png;base64,") {
		t.Fatalf("unexpected external PNG preview: %+v", prev)
	}

	// 2. External PNG passed to buildPromptBlocks (even degraded as kind="file") becomes an image block!
	blocks, err := buildPromptBlocks("看图", []ChatAttachment{
		{Kind: "file", Name: "dropped-shot.png", Path: extPNG},
	})
	if err != nil {
		t.Fatalf("buildPromptBlocks external PNG failed: %v", err)
	}
	if len(blocks) != 2 || blocks[1].Type != "image" || blocks[1].MimeType != "image/png" {
		t.Fatalf("expected external PNG promoted to image block, got %+v", blocks)
	}

	// 3. Disguised text file with .png extension outside workspace MUST be rejected FORBIDDEN!
	if _, rpcErr := readFilePreview(st, fakePNG, 0); rpcErr == nil || rpcErr.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN for fake PNG outside workspace, got %+v", rpcErr)
	}

	// 4. Out-of-workspace non-image text file MUST be rejected FORBIDDEN!
	if _, rpcErr := readFilePreview(st, extTxt, 0); rpcErr == nil || rpcErr.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN for external text file, got %+v", rpcErr)
	}

	// 5. Restricted system directory MUST be rejected FORBIDDEN even with .png extension!
	if _, rpcErr := readFilePreview(st, `C:\Windows\System32\drivers\etc\hosts.png`, 0); rpcErr == nil || rpcErr.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN for restricted system dir image, got %+v", rpcErr)
	}
}

func TestWSBacklogResyncNoSlowConsumerLoopAndScopedDelete(t *testing.T) {
	dataDir := t.TempDir()
	st, err := store.New(dataDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "WS压测船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crewJam, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "被删船员"})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}

	// Append 450 events (> wsResyncThreshold = 400) directly to store to simulate long offline backlog.
	for i := 0; i < 450; i++ {
		if _, err := st.AppendEvent(capJam.ID, "notification", map[string]any{
			"key":     "burst",
			"summary": fmt.Sprintf("event #%d", i),
		}); err != nil {
			t.Fatalf("AppendEvent %d: %v", i, err)
		}
	}

	// Start a fresh Server (simulating restart) to verify jamCaptainCache pre-warming too!
	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Subscribe with sinceSeq=1 -> MUST receive resync_required + snapshot WITHOUT slow_consumer disconnect!
	conn := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()
	authOK := readFrame(t, conn, 3*time.Second)
	if authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok, got %+v", authOK)
	}

	subBytes, _ := json.Marshal(map[string]any{
		"type":      "subscribe",
		"sinceSeq":  1,
		"captainId": capJam.ID,
	})
	if err := conn.Write(context.Background(), websocket.MessageText, subBytes); err != nil {
		t.Fatalf("write subscribe: %v", err)
	}

	f1 := readFrame(t, conn, 3*time.Second)
	if f1.Type != "resync_required" {
		t.Fatalf("expected resync_required for 450-event backlog, got %+v", f1)
	}
	f2 := readFrame(t, conn, 3*time.Second)
	if f2.Type != "snapshot" || f2.Snapshot == nil {
		t.Fatalf("expected snapshot after resync_required, got %+v", f2)
	}

	// 2. Connection is STILL alive and healthy; scoped subscriber receives RemovedJamIDs when crewJam is deleted!
	delRes, pushed := callRPC(t, conn, "del-scoped-crew", "crew.delete", map[string]any{
		"jamId": crewJam.ID,
		"force": true,
	})
	if delRes.Error != nil {
		t.Fatalf("crew.delete on healthy WS failed: %+v", delRes.Error)
	}
	sawRemovedJam := false
	for _, f := range pushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, id := range f.Patch.RemovedJamIDs {
				if id == crewJam.ID {
					sawRemovedJam = true
				}
			}
		}
	}
	if !sawRemovedJam {
		t.Fatalf("scoped WS subscriber missed RemovedJamIDs for %s; pushed=%+v", crewJam.ID, pushed)
	}
}

func TestV5SkillsListReadAndPathTraversalGuard(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "技能目录船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	skillMD := "---\nname: custom-deploy\ndescription: 一键部署检查技能\n---\n# Custom Deploy\nStep 1: run tests\n"
	if _, err := st.WriteDriveFile(capJam.ID, "skills/custom-deploy/SKILL.md", skillMD); err != nil {
		t.Fatalf("WriteDriveFile custom skill: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. skills.list returns Drive custom skill + pstack metadata (and categories if pstack is installed)
	listRes, _ := callRPC(t, conn, "skills-list", "skills.list", map[string]any{
		"captainId": capJam.ID,
	})
	if listRes.Error != nil {
		t.Fatalf("skills.list failed: %+v", listRes.Error)
	}
	listMap := listRes.Result.(map[string]any)
	skillsAny, ok := listMap["skills"].([]any)
	if !ok {
		t.Fatalf("expected skills array, got %+v", listMap["skills"])
	}
	foundCustom := false
	foundThermos := false
	foundBlastRadius := false
	for _, raw := range skillsAny {
		item := raw.(map[string]any)
		if item["name"] == "custom-deploy" && item["source"] == store.SkillSourceDrive {
			foundCustom = true
			if item["readOnly"] == true {
				t.Fatalf("drive skill should not be readOnly: %+v", item)
			}
			if item["slashCommand"] != "/custom-deploy" {
				t.Fatalf("unexpected slashCommand: %+v", item)
			}
		}
		if item["name"] == "thermos" && item["source"] == store.SkillSourcePstack {
			foundThermos = true
			if item["category"] != store.SkillCategoryReview {
				t.Fatalf("expected thermos category=review, got %+v", item)
			}
		}
		if item["name"] == "blast-radius" && item["source"] == store.SkillSourcePstack {
			foundBlastRadius = true
			if item["category"] != store.SkillCategoryResearch {
				t.Fatalf("expected blast-radius category=research, got %+v", item)
			}
		}
	}
	if !foundCustom {
		t.Fatalf("expected custom-deploy drive skill in skills.list, got %d items", len(skillsAny))
	}

	pstackMap, ok := listMap["pstack"].(map[string]any)
	if !ok {
		t.Fatalf("expected pstack metadata object, got %+v", listMap["pstack"])
	}
	if pstackMap["detected"] == true {
		if !foundThermos || !foundBlastRadius {
			t.Fatalf("pstack detected on host but expected thermos & blast-radius in skills.list (thermos=%v, blast-radius=%v)", foundThermos, foundBlastRadius)
		}
		// Read a pstack skill content cleanly
		pReadRes, _ := callRPC(t, conn, "skills-read-pstack", "skills.read", map[string]any{
			"captainId": capJam.ID,
			"source":    store.SkillSourcePstack,
			"name":      "thermos",
		})
		if pReadRes.Error != nil {
			t.Fatalf("skills.read pstack/thermos failed: %+v", pReadRes.Error)
		}
		pReadMap := pReadRes.Result.(map[string]any)
		if strings.TrimSpace(pReadMap["content"].(string)) == "" {
			t.Fatalf("expected non-empty thermos SKILL.md content")
		}
	}

	// 2. skills.read reads custom drive skill content
	readRes, _ := callRPC(t, conn, "skills-read-drive", "skills.read", map[string]any{
		"captainId": capJam.ID,
		"source":    store.SkillSourceDrive,
		"name":      "custom-deploy",
	})
	if readRes.Error != nil {
		t.Fatalf("skills.read drive failed: %+v", readRes.Error)
	}
	readMap := readRes.Result.(map[string]any)
	if !strings.Contains(readMap["content"].(string), "Step 1: run tests") {
		t.Fatalf("unexpected custom-deploy content: %+v", readMap)
	}

	// 3. Path traversal & invalid source MUST be rejected!
	for _, tc := range []struct {
		id     string
		source string
		name   string
	}{
		{"trav-dotdot", store.SkillSourceDrive, "../../AGENTS.md"},
		{"trav-pstack", store.SkillSourcePstack, "../plugin.json"},
		{"bad-source", "arbitrary", "thermos"},
	} {
		badRes, _ := callRPC(t, conn, tc.id, "skills.read", map[string]any{
			"captainId": capJam.ID,
			"source":    tc.source,
			"name":      tc.name,
		})
		if badRes.Error == nil || (badRes.Error.Code != "INVALID_PARAMS" && badRes.Error.Code != "FORBIDDEN") {
			t.Fatalf("case %s expected INVALID_PARAMS/FORBIDDEN, got %+v", tc.id, badRes)
		}
	}
}

func TestV5ThreeLevelRoleRoutingRemoteSSHNoWorktreeAndConfirmMode(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "v5-routing-repo")
	initTestGitRepo(t, repoDir, map[string]string{"app.go": "package app\n"})

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = false
		s.MaxConcurrentCrew = 8
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "路由编排船长",
		DefaultWorkspacePath: repoDir,
		Model:                "gemini-pro-orchestrator-neon",
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// Level 2: Global settings.update configures crewDefaults + remoteSsh + workflowPolicy
	setRes, _ := callRPC(t, conn, "set-v5-defaults", "settings.update", map[string]any{
		"crewDefaults": map[string]any{
			"defaultProfile": map[string]any{
				"model":           "gemini-4-hydrogen-medium",
				"thoughtLevel":    "medium",
				"mode":            "auto",
				"executionTarget": "local",
			},
			"roleProfiles": map[string]any{
				"coder": map[string]any{
					"model":           "gemini-4-neon-high",
					"thoughtLevel":    "high",
					"mode":            "accept-edits",
					"executionTarget": "local",
				},
				"explorer": map[string]any{
					"model":           "gemini-4-hydrogen-low",
					"thoughtLevel":    "low",
					"mode":            "plan",
					"executionTarget": "lightweight",
				},
				"reviewer": map[string]any{
					"model":           "gemini-4-carbon-high",
					"thoughtLevel":    "high",
					"mode":            "plan",
					"executionTarget": "local",
				},
			},
		},
		"remoteSsh": map[string]any{
			"enabled":         true,
			"label":           "Cloud Dev",
			"host":            "dev@cloud.example.com",
			"port":            2222,
			"remoteBin":       "antigravity",
			"remoteWorkspace": "/srv/repo",
		},
		"workflowPolicy": map[string]any{
			"enabled":                       true,
			"designBeforeComplexCode":       true,
			"blastRadiusBeforeCriticalEdit": true,
			"autoDeslopBeforeReport":        true,
			"reviewGateMode":                "recommend",
			"enableDecisionTrail":           true,
		},
	})
	if setRes.Error != nil {
		t.Fatalf("settings.update failed: %+v", setRes.Error)
	}
	gotSettings := st.GetSettings()
	if gotSettings.RemoteSSH == nil || !gotSettings.RemoteSSH.Enabled || gotSettings.RemoteSSH.Port != 2222 {
		t.Fatalf("expected persisted remoteSsh, got %+v", gotSettings.RemoteSSH)
	}
	if gotSettings.WorkflowPolicy == nil || !gotSettings.WorkflowPolicy.EnableDecisionTrail {
		t.Fatalf("expected persisted workflowPolicy, got %+v", gotSettings.WorkflowPolicy)
	}

	// Level 1: Captain-level override via captain.updateConfig overrides reviewer model ONLY
	capCfgRes, pushed := callRPC(t, conn, "cap-cfg-1", "captain.updateConfig", map[string]any{
		"captainId": capJam.ID,
		"crewOverrides": map[string]any{
			"roleProfiles": map[string]any{
				"reviewer": map[string]any{
					"model":        "gemini-4-hydrogen-high",
					"thoughtLevel": "max", // verify normalized to xhigh
				},
			},
		},
	})
	if capCfgRes.Error != nil {
		t.Fatalf("captain.updateConfig failed: %+v", capCfgRes.Error)
	}
	sawCapPatch := false
	for _, f := range pushed {
		if f.Type == "state_patch" && f.Patch != nil && len(f.Patch.Captains) > 0 && f.Patch.Captains[0].JamID == capJam.ID {
			sawCapPatch = true
		}
	}
	if !sawCapPatch {
		t.Fatalf("expected captain.updateConfig to broadcast StatePatch.Captains")
	}

	// Partial update of workflowPolicy only MUST preserve existing crewOverrides!
	capCfgRes2, _ := callRPC(t, conn, "cap-cfg-2", "captain.updateConfig", map[string]any{
		"captainId": capJam.ID,
		"workflowPolicy": map[string]any{
			"enabled":        true,
			"reviewGateMode": "recommend",
		},
	})
	if capCfgRes2.Error != nil {
		t.Fatalf("captain.updateConfig partial failed: %+v", capCfgRes2.Error)
	}
	capAfterPartial, _ := st.GetCaptain(capJam.ID)
	if capAfterPartial.CrewOverrides == nil || capAfterPartial.CrewOverrides.RoleProfiles["reviewer"].Model != "gemini-4-hydrogen-high" {
		t.Fatalf("partial captain.updateConfig unexpectedly dropped crewOverrides: %+v", capAfterPartial.CrewOverrides)
	}

	// Dispatch 4 crews in one batch via MCP dispatch_crew:
	// 1. coder -> global coder profile + auto worktree=true
	// 2. explorer -> global explorer profile + lightweight + auto worktree=false + skills=["blast-radius"]
	// 3. reviewer -> captain override model (gemini-4-hydrogen-high, xhigh) + auto worktree=false + skills=["thermos"]
	// 4. remote_ssh coder with explicit useWorktree=true -> explicit model wins AND remote_ssh forces worktree=false!
	dRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{"title": "后端编码任务", "brief": "实现支付核心逻辑", "role": "coder"},
			{"title": "影响面探查", "brief": "分析改动影响面", "role": "explorer", "skills": []string{"/blast-radius"}},
			{"title": "热核审查", "brief": "审阅代码变更", "role": "reviewer", "skills": []string{"thermos"}},
			{
				"title":           "云端编译任务",
				"brief":           "在云端节点运行全量编译",
				"role":            "coder",
				"model":           "gemini-4-hydrogen-medium",
				"thoughtLevel":    "low",
				"executionTarget": "remote_ssh",
				"useWorktree":     true,
			},
		},
	})
	if isErr {
		t.Fatalf("dispatch_crew 4-role batch failed: %v", dRes)
	}
	dispatched := dRes["dispatched"].([]any)
	if len(dispatched) != 4 {
		t.Fatalf("expected 4 dispatched crews, got %d", len(dispatched))
	}

	coderJam, _ := st.GetJam(dispatched[0].(map[string]any)["jamId"].(string))
	explorerJam, _ := st.GetJam(dispatched[1].(map[string]any)["jamId"].(string))
	reviewerJam, _ := st.GetJam(dispatched[2].(map[string]any)["jamId"].(string))
	remoteJam, _ := st.GetJam(dispatched[3].(map[string]any)["jamId"].(string))

	// Assertions for coder
	if coderJam.CrewRole != store.CrewRoleCoder || coderJam.Model != "gemini-4-neon-high" || coderJam.AcpThoughtLevel != "high" || coderJam.AcpMode != "accept-edits" {
		t.Fatalf("unexpected coder profile: %+v", coderJam)
	}
	if coderJam.WorktreeID == "" {
		t.Fatalf("expected coder in Git repo to auto-create worktree")
	}

	// Assertions for explorer
	if explorerJam.CrewRole != store.CrewRoleExplorer || explorerJam.Model != "gemini-4-hydrogen-low" || explorerJam.AcpThoughtLevel != "low" || explorerJam.ExecutionTarget != store.ExecTargetLightweight {
		t.Fatalf("unexpected explorer profile: %+v", explorerJam)
	}
	if explorerJam.WorktreeID != "" {
		t.Fatalf("expected explorer to default to useWorktree=false, got worktreeId=%s", explorerJam.WorktreeID)
	}
	if len(explorerJam.AssignedSkills) != 1 || explorerJam.AssignedSkills[0] != "blast-radius" {
		t.Fatalf("expected normalized assignedSkills=[blast-radius], got %+v", explorerJam.AssignedSkills)
	}

	// Assertions for reviewer (Captain override > Global)
	if reviewerJam.CrewRole != store.CrewRoleReviewer || reviewerJam.Model != "gemini-4-hydrogen-high" || reviewerJam.AcpThoughtLevel != "xhigh" || reviewerJam.AcpMode != "plan" {
		t.Fatalf("unexpected reviewer profile (Captain override should win): %+v", reviewerJam)
	}
	if reviewerJam.WorktreeID != "" {
		t.Fatalf("expected reviewer to default to useWorktree=false, got worktreeId=%s", reviewerJam.WorktreeID)
	}
	if len(reviewerJam.AssignedSkills) != 1 || reviewerJam.AssignedSkills[0] != "thermos" {
		t.Fatalf("expected assignedSkills=[thermos], got %+v", reviewerJam.AssignedSkills)
	}

	// Assertions for remote_ssh single-call override (forces no local worktree even with useWorktree=true)
	if remoteJam.Model != "gemini-4-hydrogen-medium" || remoteJam.AcpThoughtLevel != "low" || remoteJam.ExecutionTarget != store.ExecTargetRemoteSSH {
		t.Fatalf("unexpected remote_ssh single override: %+v", remoteJam)
	}
	if remoteJam.WorktreeID != "" {
		t.Fatalf("remote_ssh MUST force useWorktree=false, got worktreeId=%s", remoteJam.WorktreeID)
	}

	// Unadvertised partner models must be rejected by dispatch_crew unless discovered via ACP.
	rejectedRes, rejectedIsErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{
				"title": "未发现合作伙伴模型校验",
				"brief": "验证默认目录拒绝未由官方宿主广播的模型",
				"role":  "coder",
				"model": "gpt-oss-120b-medium",
			},
		},
	})
	if !rejectedIsErr {
		t.Fatalf("expected unadvertised partner model to be rejected by dispatch_crew, got: %v", rejectedRes)
	}

	// Verify confirm mode preserves Role/ThoughtLevel/Mode/ExecutionTarget/Skills through DispatchConfirmTask -> ask.respond
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "confirm"
	})
	confRes, _ := callRPC(t, conn, "confirm-dispatch", "crew.dispatch", map[string]any{
		"captainId":       capJam.ID,
		"title":           "架构师设计",
		"brief":           "先画模块契约草图",
		"role":            "architect",
		"thoughtLevel":    "xhigh",
		"mode":            "plan",
		"executionTarget": "lightweight",
		"skills":          []string{"architect"},
	})
	if confRes.Error != nil {
		t.Fatalf("confirm crew.dispatch failed: %+v", confRes.Error)
	}
	confMap := confRes.Result.(map[string]any)
	if confMap["status"] != "awaiting_confirmation" {
		t.Fatalf("expected awaiting_confirmation, got %+v", confMap)
	}
	askID := confMap["ask"].(map[string]any)["id"].(string)
	askRec, _ := st.GetAsk(askID)
	if askRec.DispatchPayload == nil || len(askRec.DispatchPayload.Tasks) != 1 {
		t.Fatalf("expected DispatchConfirmPayload with 1 task, got %+v", askRec)
	}
	ct := askRec.DispatchPayload.Tasks[0]
	if ct.Role != store.CrewRoleArchitect || ct.ThoughtLevel != "xhigh" || ct.Mode != "plan" || ct.ExecutionTarget != store.ExecTargetLightweight || len(ct.Skills) != 1 || ct.Skills[0] != "architect" || ct.UseWorktree {
		t.Fatalf("DispatchConfirmTask lost V5 fields: %+v", ct)
	}

	// Approve confirm ask -> spawned crew preserves all V5 fields!
	approveRes, _ := callRPC(t, conn, "approve-confirm", "ask.respond", map[string]any{
		"askId":  askID,
		"answer": map[string]any{"decision": "approve"},
	})
	if approveRes.Error != nil {
		t.Fatalf("ask.respond approve failed: %+v", approveRes.Error)
	}
	dispIDs := approveRes.Result.(map[string]any)["dispatchedJamIds"].([]any)
	archJam, _ := st.GetJam(dispIDs[0].(string))
	if archJam.CrewRole != store.CrewRoleArchitect || archJam.ExecutionTarget != store.ExecTargetLightweight || len(archJam.AssignedSkills) != 1 || archJam.AssignedSkills[0] != "architect" {
		t.Fatalf("approved confirm crew lost V5 fields: %+v", archJam)
	}
}

func TestV5WorktreeReviewVerdictStrictGateAndRemoteSSHValidation(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "v5-review-repo")
	initTestGitRepo(t, repoDir, map[string]string{"svc.go": "package svc\n"})

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
		s.MaxConcurrentCrew = 6
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "严格门禁船长",
		DefaultWorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// Create Crew 1 + active Worktree 1 with real diff
	crew1, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "实现核心接口",
		WorkspacePath: repoDir,
		CrewRole:      store.CrewRoleCoder,
		Model:         "gemini-4-neon-high",
	})
	wt1, err := worktree.Create(repoDir, crew1.ID, "")
	if err != nil {
		t.Fatalf("worktree.Create 1: %v", err)
	}
	wt1.CaptainID = capJam.ID
	_ = st.SaveWorktree(*wt1)
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) {
		j.WorktreeID = wt1.ID
		j.WorkspacePath = wt1.WtPath
	})
	_ = os.WriteFile(filepath.Join(wt1.WtPath, "svc.go"), []byte("package svc\n// feature 1\n"), 0o644)

	// Create Crew 2 + active Worktree 2 for forceBypassReview test
	crew2, _, _ := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "紧急热修",
		WorkspacePath: repoDir,
		CrewRole:      store.CrewRoleCoder,
	})
	wt2, err := worktree.Create(repoDir, crew2.ID, "")
	if err != nil {
		t.Fatalf("worktree.Create 2: %v", err)
	}
	wt2.CaptainID = capJam.ID
	_ = st.SaveWorktree(*wt2)
	_, _ = st.UpdateJam(crew2.ID, func(j *store.Jam) {
		j.WorktreeID = wt2.ID
		j.WorkspacePath = wt2.WtPath
	})
	_ = os.WriteFile(filepath.Join(wt2.WtPath, "hotfix.go"), []byte("package svc\n"), 0o644)

	var deslopPromptReceived string
	var promptMu sync.Mutex
	releaseReviewer := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(releaseReviewer) })

	factory := &mockClientFactory{
		setup: func(idx int, c *mockACPClient) {
			c.onPrompt = func(ctx context.Context, mc *mockACPClient, sessionID string, blocks []acp.ContentBlock) (*acp.PromptResult, error) {
				txt := firstPromptText(blocks)
				if strings.Contains(txt, "/deslop") && strings.Contains(txt, "/no-comments") {
					promptMu.Lock()
					deslopPromptReceived = txt
					promptMu.Unlock()
				}
				if strings.Contains(txt, "[独立审查任务") {
					select {
					case <-releaseReviewer:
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

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// Enable strict review gate on Captain via captain.updateConfig
	cfgRes, _ := callRPC(t, conn, "strict-gate", "captain.updateConfig", map[string]any{
		"captainId": capJam.ID,
		"workflowPolicy": map[string]any{
			"enabled":        true,
			"reviewGateMode": "strict",
		},
		"crewOverrides": map[string]any{
			"roleProfiles": map[string]any{
				"reviewer": map[string]any{
					"model":        "gemini-4-argon-high",
					"thoughtLevel": "high",
				},
			},
		},
	})
	if cfgRes.Error != nil {
		t.Fatalf("captain.updateConfig strict failed: %+v", cfgRes.Error)
	}

	// 1. Strict gate blocks merge when reviewStatus is none
	blockedRes, _ := callRPC(t, conn, "merge-blocked-none", "worktree.merge", map[string]any{
		"worktreeId": wt1.ID,
		"strategy":   "squash",
	})
	if blockedRes.Error != nil {
		t.Fatalf("strict gate block must return structured response, got RPCError: %+v", blockedRes.Error)
	}
	bMap := blockedRes.Result.(map[string]any)
	if bMap["ok"] != false || bMap["merged"] != false || bMap["reviewBlocked"] != true || bMap["reviewStatus"] != store.WorktreeReviewNone {
		t.Fatalf("expected reviewBlocked=true reviewStatus=none, got %+v", bMap)
	}

	// 2. worktree.review(deslop) wakes original coding crew with /deslop + /no-comments prompt
	deslopRes, _ := callRPC(t, conn, "wt-deslop", "worktree.review", map[string]any{
		"worktreeId": wt1.ID,
		"reviewKind": "deslop",
	})
	if deslopRes.Error != nil {
		t.Fatalf("worktree.review deslop failed: %+v", deslopRes.Error)
	}
	waitUntil(t, 4*time.Second, "coding crew received /deslop + /no-comments prompt", func() bool {
		promptMu.Lock()
		defer promptMu.Unlock()
		return strings.Contains(deslopPromptReceived, "/deslop") && strings.Contains(deslopPromptReceived, "/no-comments")
	})

	// 3. worktree.review(thermos) spawns independent reviewer crew bound to wt1 & sets ReviewStatus=running
	revRes, revPushed := callRPC(t, conn, "wt-thermos", "worktree.review", map[string]any{
		"worktreeId": wt1.ID,
		"reviewKind": "thermos",
	})
	if revRes.Error != nil {
		t.Fatalf("worktree.review thermos failed: %+v", revRes.Error)
	}
	revMap := revRes.Result.(map[string]any)
	revJamMap := revMap["jam"].(map[string]any)
	reviewerID := revJamMap["id"].(string)

	reviewerJam, ok := st.GetJam(reviewerID)
	if !ok {
		t.Fatalf("reviewer jam %s not found in store", reviewerID)
	}
	if reviewerJam.CrewRole != store.CrewRoleReviewer || reviewerJam.WorktreeID != "" || reviewerJam.WorkspacePath != wt1.WtPath || reviewerJam.ReviewTargetWorktreeID != wt1.ID {
		t.Fatalf("unexpected independent reviewer jam: %+v", reviewerJam)
	}
	if reviewerJam.Model != "gemini-4-argon-high" || len(reviewerJam.AssignedSkills) != 1 || reviewerJam.AssignedSkills[0] != "thermos" {
		t.Fatalf("unexpected reviewer model/skills: model=%q skills=%+v", reviewerJam.Model, reviewerJam.AssignedSkills)
	}

	wtAfterStart, _ := st.GetWorktree(wt1.ID)
	if wtAfterStart.ReviewStatus != store.WorktreeReviewRunning || wtAfterStart.ReviewCrewID != reviewerID {
		t.Fatalf("expected worktree reviewStatus=running crew=%s, got %+v", reviewerID, wtAfterStart)
	}
	sawRunningPatch := false
	for _, f := range revPushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, w := range f.Patch.Worktrees {
				if w.ID == wt1.ID && w.ReviewStatus == store.WorktreeReviewRunning {
					sawRunningPatch = true
				}
			}
		}
	}
	if !sawRunningPatch {
		t.Fatalf("expected StatePatch.Worktrees with reviewStatus=running")
	}

	// 4. Reviewer calls isolated MCP report_to_captain(reviewVerdict="issues") -> updates Worktree to issues; merge still blocked
	issuesRes, isErr := callCrewMCPTool(t, srv, reviewerID, "report_to_captain", map[string]any{
		"state":         "final",
		"summary":       "发现 1 处边界未校验",
		"reviewVerdict": "issues",
	})
	if isErr || issuesRes["reviewVerdict"] != "issues" {
		t.Fatalf("report_to_captain reviewVerdict=issues failed: err=%v res=%+v", isErr, issuesRes)
	}
	wtIssues, _ := st.GetWorktree(wt1.ID)
	if wtIssues.ReviewStatus != store.WorktreeReviewIssues {
		t.Fatalf("expected reviewStatus=issues, got %+v", wtIssues)
	}
	blockedIssues, _ := callRPC(t, conn, "merge-blocked-issues", "worktree.merge", map[string]any{
		"worktreeId": wt1.ID,
		"strategy":   "squash",
	})
	if blockedIssues.Error != nil || blockedIssues.Result.(map[string]any)["reviewBlocked"] != true {
		t.Fatalf("expected merge still blocked on reviewStatus=issues, got %+v", blockedIssues)
	}

	// 5. Reviewer calls report_to_captain(reviewVerdict="passed") -> updates Worktree to passed & broadcasts StatePatch!
	passRes, isErr := callCrewMCPTool(t, srv, reviewerID, "report_to_captain", map[string]any{
		"state":         "final",
		"summary":       "独立审查全部通过",
		"reviewVerdict": "passed",
	})
	if isErr || passRes["reviewVerdict"] != "passed" {
		t.Fatalf("report_to_captain reviewVerdict=passed failed: err=%v res=%+v", isErr, passRes)
	}
	wtPassed, _ := st.GetWorktree(wt1.ID)
	if wtPassed.ReviewStatus != store.WorktreeReviewPassed {
		t.Fatalf("expected reviewStatus=passed, got %+v", wtPassed)
	}

	// Release the mock reviewer turn now that explicit verdicts were verified.
	releaseOnce.Do(func() { close(releaseReviewer) })

	// Wait for crew turns to settle before merging
	waitUntil(t, 4*time.Second, "reviewer & crew1 settled", func() bool {
		j1, _ := st.GetJam(crew1.ID)
		jr, _ := st.GetJam(reviewerID)
		return j1.Status != store.JamStatusWorking && jr.Status != store.JamStatusWorking
	})

	// 6. Now worktree.merge succeeds WITHOUT forceBypassReview!
	mergeOK, _ := callRPC(t, conn, "merge-passed", "worktree.merge", map[string]any{
		"worktreeId": wt1.ID,
		"strategy":   "squash",
	})
	if mergeOK.Error != nil || mergeOK.Result.(map[string]any)["merged"] != true {
		t.Fatalf("expected merge to succeed after review passed, got %+v", mergeOK)
	}

	// 7. Strict gate bypass with forceBypassReview=true succeeds on unreviewed wt2!
	mergeBypass, _ := callRPC(t, conn, "merge-force-bypass", "worktree.merge", map[string]any{
		"worktreeId":        wt2.ID,
		"strategy":          "squash",
		"forceBypassReview": true,
	})
	if mergeBypass.Error != nil || mergeBypass.Result.(map[string]any)["merged"] != true {
		t.Fatalf("expected merge with forceBypassReview=true to succeed, got %+v", mergeBypass)
	}

	// 8. runtime.testRemoteSSH rejects shell/option injection hosts deterministically with ok=false!
	for _, tc := range []struct {
		id   string
		host string
		port int
	}{
		{"ssh-empty", "", 22},
		{"ssh-flag-inject", "-oProxyCommand=calc", 22},
		{"ssh-shell-inject", "dev@host;rm -rf /", 22},
		{"ssh-bad-port", "dev@valid.example.com", 70000},
	} {
		sshRes, _ := callRPC(t, conn, tc.id, "runtime.testRemoteSSH", map[string]any{
			"host": tc.host,
			"port": tc.port,
		})
		if sshRes.Error != nil {
			t.Fatalf("case %s expected structured {ok:false,error:...}, got RPCError: %+v", tc.id, sshRes.Error)
		}
		sm := sshRes.Result.(map[string]any)
		if sm["ok"] != false || strings.TrimSpace(fmt.Sprintf("%v", sm["error"])) == "" {
			t.Fatalf("case %s expected ok=false with error message, got %+v", tc.id, sm)
		}
	}
}

func TestV6StandaloneSessionFullLifecycleAndScopedWS(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	otherCap, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "已有船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	validWS := t.TempDir()

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &richMockFactory{},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// Verify /healthz exposes piAvailable, piVersion, piSource.
	healthResp, err := http.Get(fmt.Sprintf("http://%s:%d/healthz", srv.Host(), srv.Port()))
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	var health map[string]any
	_ = json.NewDecoder(healthResp.Body).Decode(&health)
	_ = healthResp.Body.Close()
	wantPi := piagent.DetectPiRuntime()
	if health["piAvailable"] != wantPi.Available || health["piSource"] != wantPi.Source || health["piVersion"] != wantPi.Version {
		t.Fatalf("unexpected /healthz Pi fields: got (%v, %v, %v) want (%v, %q, %q)",
			health["piAvailable"], health["piSource"], health["piVersion"],
			wantPi.Available, wantPi.Source, wantPi.Version)
	}

	// Connect both unscoped WS and captain-scoped WS (scoped to otherCap.ID) to ensure JamRoleSession is NEVER swallowed!
	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	scopedConn := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = scopedConn.Close(websocket.StatusNormalClosure, "done") }()
	if f := readFrame(t, scopedConn, 3*time.Second); f.Type != "auth_ok" {
		t.Fatalf("expected auth_ok on scopedConn, got %+v", f)
	}
	subBytes, _ := json.Marshal(map[string]any{"type": "subscribe", "sinceSeq": 0, "captainId": otherCap.ID})
	if err := scopedConn.Write(context.Background(), websocket.MessageText, subBytes); err != nil {
		t.Fatalf("write scoped subscribe: %v", err)
	}
	if f := readFrame(t, scopedConn, 3*time.Second); f.Type != "snapshot" {
		t.Fatalf("expected snapshot on scopedConn, got %+v", f)
	}

	// 1. session.create
	createRes, createPushed := callRPC(t, conn, "sess-create", "session.create", map[string]any{
		"acpMode": "auto",
	})
	if createRes.Error != nil {
		t.Fatalf("session.create failed: %+v", createRes.Error)
	}
	createMap := createRes.Result.(map[string]any)
	jamMap := createMap["jam"].(map[string]any)
	sessionID := jamMap["id"].(string)
	if jamMap["role"] != store.JamRoleSession || !strings.HasPrefix(fmt.Sprintf("%v", jamMap["code"]), "THR-") {
		t.Fatalf("unexpected created session jam: %+v", jamMap)
	}
	sawCreatePatch := false
	for _, f := range createPushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, j := range f.Patch.Jams {
				if j.ID == sessionID && j.Role == store.JamRoleSession {
					sawCreatePatch = true
				}
			}
		}
	}
	if !sawCreatePatch {
		t.Fatalf("expected StatePatch{Jams} on session.create")
	}
	// Verify captain-scoped WS ALSO received the standalone session StatePatch (not swallowed!).
	scopedCreateFrame := readFrame(t, scopedConn, 3*time.Second)
	if scopedCreateFrame.Type != "state_patch" || scopedCreateFrame.Patch == nil || len(scopedCreateFrame.Patch.Jams) == 0 || scopedCreateFrame.Patch.Jams[0].ID != sessionID {
		t.Fatalf("scoped WS subscriber must not swallow JamRoleSession StatePatch, got: %+v", scopedCreateFrame)
	}

	// 2. First turn via chat.send -> auto-generates title <= 28 runes & persists events
	sendRes, _ := callRPC(t, conn, "sess-send-1", "chat.send", map[string]any{
		"jamId": sessionID,
		"text":  "帮我设计一个支持断点续传的 Go HTTP 文件下载器并写出完整单测",
	})
	if sendRes.Error != nil {
		t.Fatalf("chat.send on session failed: %+v", sendRes.Error)
	}
	waitUntil(t, 4*time.Second, "session turn 1 done", func() bool {
		j, ok := st.GetJam(sessionID)
		return ok && j.Status == store.JamStatusIdle && j.Title != "新会话" && len(st.ListEvents(sessionID, 20)) >= 2
	})
	afterTurn1, _ := st.GetJam(sessionID)
	if len([]rune(afterTurn1.Title)) > 28 {
		t.Fatalf("expected auto title <= 28 runes, got %q", afterTurn1.Title)
	}

	// 3. session.update -> title, workspacePath, custom model preserved cleanly
	updRes, _ := callRPC(t, conn, "sess-update", "session.update", map[string]any{
		"sessionId":     sessionID,
		"title":         "文件下载器专题",
		"workspacePath": validWS,
		"model":         "custom:my-custom-1",
	})
	if updRes.Error != nil {
		t.Fatalf("session.update failed: %+v", updRes.Error)
	}
	afterUpd, _ := st.GetJam(sessionID)
	if afterUpd.Title != "文件下载器专题" || !strings.EqualFold(afterUpd.WorkspacePath, validWS) || afterUpd.Model != "custom:my-custom-1" {
		t.Fatalf("unexpected session after update: %+v", afterUpd)
	}

	// 4. session.archive & session.unarchive
	archRes, _ := callRPC(t, conn, "sess-archive", "session.archive", map[string]any{"sessionId": sessionID})
	if archRes.Error != nil {
		t.Fatalf("session.archive failed: %+v", archRes.Error)
	}
	if j, _ := st.GetJam(sessionID); j.Status != store.JamStatusArchived {
		t.Fatalf("expected archived status, got %q", j.Status)
	}

	unarchRes, _ := callRPC(t, conn, "sess-unarchive", "session.unarchive", map[string]any{"sessionId": sessionID})
	if unarchRes.Error != nil {
		t.Fatalf("session.unarchive failed: %+v", unarchRes.Error)
	}
	if j, _ := st.GetJam(sessionID); j.Status != store.JamStatusIdle {
		t.Fatalf("expected idle status after unarchive, got %q", j.Status)
	}

	// 5. session.promoteToCaptain -> preserves ID & history events + creates Captain Drive with AGENTS.md
	eventsBeforePromote := st.ListEvents(sessionID, 50)
	promoRes, promoPushed := callRPC(t, conn, "sess-promote", "session.promoteToCaptain", map[string]any{
		"sessionId":   sessionID,
		"alias":       "下载器专项船长",
		"description": "负责断点续传下载器研发与验收",
		"avatar":      "compass",
	})
	if promoRes.Error != nil {
		t.Fatalf("session.promoteToCaptain failed: %+v", promoRes.Error)
	}
	promoMap := promoRes.Result.(map[string]any)
	if promoMap["captain"] == nil || promoMap["jam"] == nil || promoMap["card"] == nil {
		t.Fatalf("expected captain, jam, card in promoteToCaptain result, got %+v", promoMap)
	}
	promotedJam, _ := st.GetJam(sessionID)
	promotedCap, hasCap := st.GetCaptain(sessionID)
	if !hasCap || promotedJam.Role != store.RoleCaptain || !strings.HasPrefix(promotedJam.Code, "CAP-") || promotedCap.Alias != "下载器专项船长" {
		t.Fatalf("unexpected promoted state: cap=%+v jam=%+v", promotedCap, promotedJam)
	}
	eventsAfterPromote := st.ListEvents(sessionID, 50)
	if len(eventsAfterPromote) != len(eventsBeforePromote) {
		t.Fatalf("promoteToCaptain must preserve all historical events: before=%d after=%d", len(eventsBeforePromote), len(eventsAfterPromote))
	}
	agentsMD, err := st.ReadDriveFile(sessionID, "AGENTS.md")
	if err != nil || !strings.Contains(agentsMD, "负责断点续传下载器研发与验收") {
		t.Fatalf("expected AGENTS.md initialized in Captain Drive, err=%v content=%q", err, agentsMD)
	}
	sawPromotePatch := false
	for _, f := range promoPushed {
		if f.Type == "state_patch" && f.Patch != nil && len(f.Patch.Captains) > 0 && len(f.Patch.Jams) > 0 && len(f.Patch.Cards) > 0 {
			if f.Patch.Captains[0].JamID == sessionID {
				sawPromotePatch = true
			}
		}
	}
	if !sawPromotePatch {
		t.Fatalf("expected StatePatch{Captains, Jams, Cards} on session.promoteToCaptain")
	}

	// 6. Second standalone session -> session.delete pushes RemovedJamIDs cleanly
	create2Res, _ := callRPC(t, conn, "sess-create-2", "session.create", map[string]any{"title": "待删除会话"})
	if create2Res.Error != nil {
		t.Fatalf("session.create 2 failed: %+v", create2Res.Error)
	}
	sess2ID := create2Res.Result.(map[string]any)["jam"].(map[string]any)["id"].(string)

	delRes, delPushed := callRPC(t, conn, "sess-delete-2", "session.delete", map[string]any{"sessionId": sess2ID})
	if delRes.Error != nil {
		t.Fatalf("session.delete failed: %+v", delRes.Error)
	}
	if _, exists := st.GetJam(sess2ID); exists {
		t.Fatalf("expected session %s deleted from store", sess2ID)
	}
	sawRemoved := false
	for _, f := range delPushed {
		if f.Type == "state_patch" && f.Patch != nil {
			for _, rid := range f.Patch.RemovedJamIDs {
				if rid == sess2ID {
					sawRemoved = true
				}
			}
		}
	}
	if !sawRemoved {
		t.Fatalf("expected StatePatch{RemovedJamIDs} containing %s", sess2ID)
	}
}

func TestV6ModelsTestCustomSettingsUpdateAndDispatchCustomModel(t *testing.T) {
	mockProvider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/chat/completions":
			if r.Header.Get("Authorization") != "Bearer sk-valid" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"invalid api key"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"chatcmpl-probe","choices":[{"index":0,"message":{"role":"assistant","content":"OK"}}]}`))
		case "/v1/messages":
			if r.Header.Get("x-api-key") != "sk-ant-valid" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":{"message":"bad anthropic key"}}`))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"msg-probe","type":"message","role":"assistant","content":[{"type":"text","text":"OK anthropic"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer mockProvider.Close()

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "自定义模型派发船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &richMockFactory{},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. models.testCustom: OpenAI success, OpenAI auth error, Anthropic success, invalid protocol
	okOAI, _ := callRPC(t, conn, "probe-oai-ok", "models.testCustom", map[string]any{
		"protocol": "openai",
		"baseUrl":  mockProvider.URL + "/v1",
		"apiKey":   "sk-valid",
		"modelId":  "deepseek-chat",
	})
	if okOAI.Error != nil {
		t.Fatalf("models.testCustom openai unexpected RPCError: %+v", okOAI.Error)
	}
	mOAI := okOAI.Result.(map[string]any)
	if mOAI["ok"] != true || !strings.Contains(fmt.Sprintf("%v", mOAI["preview"]), "OK") {
		t.Fatalf("expected ok=true preview=OK, got %+v", mOAI)
	}

	badOAI, _ := callRPC(t, conn, "probe-oai-bad", "models.testCustom", map[string]any{
		"protocol": "openai",
		"baseUrl":  mockProvider.URL + "/v1",
		"apiKey":   "sk-wrong",
		"modelId":  "deepseek-chat",
	})
	if badOAI.Error != nil {
		t.Fatalf("models.testCustom 401 should return structured {ok:false,error:...}, got RPCError: %+v", badOAI.Error)
	}
	mBad := badOAI.Result.(map[string]any)
	if mBad["ok"] != false || strings.TrimSpace(fmt.Sprintf("%v", mBad["error"])) == "" {
		t.Fatalf("expected ok=false with error message, got %+v", mBad)
	}

	okAnt, _ := callRPC(t, conn, "probe-ant-ok", "models.testCustom", map[string]any{
		"protocol":         "anthropic",
		"baseUrl":          mockProvider.URL,
		"apiKey":           "sk-ant-valid",
		"modelId":          "claude-custom",
		"supportsThinking": true,
	})
	if okAnt.Error != nil || okAnt.Result.(map[string]any)["ok"] != true {
		t.Fatalf("models.testCustom anthropic failed: %+v", okAnt)
	}

	// 2. settings.update: customModels validation + auto short ID + maxConcurrentCrew=12 (NOT capped at 5!)
	invalidCM, _ := callRPC(t, conn, "set-invalid-cm", "settings.update", map[string]any{
		"customModels": []map[string]any{
			{"protocol": "invalid-proto", "baseUrl": mockProvider.URL, "modelId": "x", "enabled": true},
		},
	})
	if invalidCM.Error == nil || invalidCM.Error.Code != "INVALID_PARAMS" {
		t.Fatalf("expected INVALID_PARAMS for bad customModel protocol, got %+v", invalidCM)
	}

	updRes, _ := callRPC(t, conn, "set-valid-cm", "settings.update", map[string]any{
		"maxConcurrentCrew": 12,
		"customModels": []map[string]any{
			{
				"id":               "deepseek-main",
				"name":             "DeepSeek V3",
				"protocol":         "openai",
				"baseUrl":          mockProvider.URL + "/v1",
				"apiKey":           "sk-valid",
				"modelId":          "deepseek-chat",
				"contextWindow":    128000,
				"supportsThinking": true,
				"enabled":          true,
			},
			{
				"name":     "自动ID模型",
				"protocol": "anthropic",
				"baseUrl":  mockProvider.URL,
				"apiKey":   "sk-ant-valid",
				"modelId":  "claude-auto-id",
				"enabled":  true,
			},
		},
		"crewDefaults": map[string]any{
			"roleProfiles": map[string]any{
				"reviewer": map[string]any{
					"model":        "custom:deepseek-main",
					"thoughtLevel": "high",
				},
			},
		},
	})
	if updRes.Error != nil {
		t.Fatalf("settings.update with customModels & maxConcurrentCrew=12 failed: %+v", updRes.Error)
	}

	persisted := st.GetSettings()
	if persisted.MaxConcurrentCrew != 12 {
		t.Fatalf("expected MaxConcurrentCrew=12 (not capped at 5), got %d", persisted.MaxConcurrentCrew)
	}
	if len(persisted.CustomModels) != 2 {
		t.Fatalf("expected 2 customModels persisted, got %+v", persisted.CustomModels)
	}
	if persisted.CustomModels[0].ID != "deepseek-main" || persisted.CustomModels[1].ID == "" {
		t.Fatalf("expected explicit ID and auto-generated short ID, got %+v", persisted.CustomModels)
	}
	autoID := persisted.CustomModels[1].ID
	// Re-submitting missing ID with same protocol/baseUrl/modelId must generate the exact same stable short ID!
	reUpdRes, _ := callRPC(t, conn, "set-stable-id", "settings.update", map[string]any{
		"customModels": []map[string]any{
			{
				"id":       "deepseek-main",
				"name":     "DeepSeek V3",
				"protocol": "openai",
				"baseUrl":  mockProvider.URL + "/v1",
				"apiKey":   "sk-valid",
				"modelId":  "deepseek-chat",
				"enabled":  true,
			},
			{
				"name":     "自动ID模型",
				"protocol": "anthropic",
				"baseUrl":  mockProvider.URL,
				"apiKey":   "sk-ant-valid",
				"modelId":  "claude-auto-id",
				"enabled":  true,
			},
		},
	})
	if reUpdRes.Error != nil {
		t.Fatalf("second settings.update failed: %+v", reUpdRes.Error)
	}
	if st.GetSettings().CustomModels[1].ID != autoID {
		t.Fatalf("expected stable auto-generated ID %q, got %q", autoID, st.GetSettings().CustomModels[1].ID)
	}

	// 3. dispatch_crew via ResolveCrewProfile AND explicit model:"custom:<id>" MUST preserve "custom:<id>" verbatim!
	// Use confirm mode so we inspect prepared Crew tasks cleanly without spawning extra Pi processes.
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "confirm"
	})
	resp, raw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "dispatch_crew",
			"arguments": map[string]any{
				"tasks": []map[string]any{
					{
						"title": "审查员沿用自定义模型配置",
						"brief": "只读审阅代码",
						"role":  "reviewer",
					},
					{
						"title":        "显式指定自定义模型",
						"brief":        "只读分析接口",
						"role":         "explorer",
						"model":        "custom:" + autoID,
						"thoughtLevel": "high",
					},
				},
			},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("dispatch_crew HTTP %d: %s", resp.StatusCode, string(raw))
	}
	asks := st.ListAsks(capJam.ID, store.AskStatusLive)
	if len(asks) != 1 || asks[0].DispatchPayload == nil || len(asks[0].DispatchPayload.Tasks) != 2 {
		t.Fatalf("expected 1 dispatch_confirm ask with 2 tasks, got %+v", asks)
	}
	t0 := asks[0].DispatchPayload.Tasks[0]
	t1 := asks[0].DispatchPayload.Tasks[1]
	if t0.Model != "custom:deepseek-main" {
		t.Fatalf("expected reviewer profile custom model preserved verbatim, got %q", t0.Model)
	}
	if t1.Model != "custom:"+autoID {
		t.Fatalf("expected explicit custom model preserved verbatim (no -high suffix), got %q", t1.Model)
	}
}

func TestV7CrewWakeSuppressionAndArchiveToolDescription(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = true
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "V7防二次唤醒船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crew1, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "V7运行中船员"})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}
	task1, err := st.CreateTask(store.CreateTaskParams{
		CaptainID:      capJam.ID,
		Title:          "验证不提前唤醒",
		AssigneeCrewID: crew1.ID,
		Status:         store.TaskStatusInProgress,
	})
	if err != nil {
		t.Fatalf("CreateTask: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	srv.acpMgr.wakeDebounceNormal = 5 * time.Second
	srv.acpMgr.wakeDebounceUrgent = 5 * time.Second
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. Captain tools/list archive_crew description forbids autonomous archiving on completion.
	capListResp, capListRaw := postMCP(t, srv, capJam.ID, srv.Token(), map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/list",
	})
	if capListResp.StatusCode != http.StatusOK {
		t.Fatalf("captain tools/list HTTP %d", capListResp.StatusCode)
	}
	var capTools struct {
		Result struct {
			Tools []mcpToolDef `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal(capListRaw, &capTools); err != nil {
		t.Fatalf("decode captain tools/list: %v", err)
	}
	archiveDesc := ""
	for _, td := range capTools.Result.Tools {
		if td.Name == "archive_crew" {
			archiveDesc = td.Description
			break
		}
	}
	if !strings.Contains(archiveDesc, "严禁自主调用") || !strings.Contains(archiveDesc, "done/idle") {
		t.Fatalf("archive_crew description missing no-auto-archive guidance, got %q", archiveDesc)
	}

	// Simulate crew1 currently executing a turn (Status == working).
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) {
		j.Status = store.JamStatusWorking
	})

	// 2. report_to_captain(state="working") MUST NOT enqueue a Captain wake.
	_, isErr := callCrewMCPTool(t, srv, crew1.ID, "report_to_captain", map[string]any{
		"state":   "working",
		"summary": "正在分析代码",
	})
	if isErr {
		t.Fatalf("report_to_captain(working) failed")
	}
	srv.acpMgr.mu.Lock()
	bufAfterWorking := srv.acpMgr.wakeBuffers[capJam.ID]
	srv.acpMgr.mu.Unlock()
	if bufAfterWorking != nil && len(bufAfterWorking.items) > 0 {
		t.Fatalf("report_to_captain(state=working) MUST NOT wake captain, got %+v", bufAfterWorking.items)
	}

	// 3. issue_update(status="in_review") while crew is busy MUST NOT enqueue a Captain wake.
	_, isErr = callCrewMCPTool(t, srv, crew1.ID, "issue_update", map[string]any{
		"taskId":  task1.Code,
		"status":  "in_review",
		"comment": "已提交报告，待回合结束统一汇总",
	})
	if isErr {
		t.Fatalf("issue_update(in_review) failed")
	}
	srv.acpMgr.mu.Lock()
	bufAfterReview := srv.acpMgr.wakeBuffers[capJam.ID]
	srv.acpMgr.mu.Unlock()
	if bufAfterReview != nil && len(bufAfterReview.items) > 0 {
		t.Fatalf("issue_update(in_review) while crew busy MUST NOT wake captain, got %+v", bufAfterReview.items)
	}

	// 4. issue_update(status="needs_you") MUST immediately enqueue an urgent wake even while crew is busy.
	_, isErr = callCrewMCPTool(t, srv, crew1.ID, "issue_update", map[string]any{
		"taskId":  task1.Code,
		"status":  "needs_you",
		"comment": "需要用户确认 API 密钥策略",
	})
	if isErr {
		t.Fatalf("issue_update(needs_you) failed")
	}
	srv.acpMgr.mu.Lock()
	bufAfterNeedsYou := srv.acpMgr.wakeBuffers[capJam.ID]
	var items []wakeEventItem
	if bufAfterNeedsYou != nil {
		items = append(items, bufAfterNeedsYou.items...)
		if bufAfterNeedsYou.timer != nil {
			bufAfterNeedsYou.timer.Stop()
		}
		delete(srv.acpMgr.wakeBuffers, capJam.ID)
	}
	srv.acpMgr.mu.Unlock()
	if len(items) != 1 || !items[0].urgent || !strings.Contains(items[0].summary, "needs_you") {
		t.Fatalf("expected 1 urgent needs_you wake item, got %+v", items)
	}
}

func TestDifficultyRoutingMCPDispatchConfirmAndListCrew(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, err = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "auto_async"
		s.AutoWakeCaptain = false
		s.MaxConcurrentCrew = 12
		s.DefaultModel = store.DefaultModel // 4N
		s.CustomModels = []store.CustomModelConfig{
			{
				ID:               "ds-enabled",
				Name:             "DeepSeek Enabled",
				Protocol:         store.CustomProtocolOpenAI,
				BaseURL:          "http://127.0.0.1:1/v1",
				APIKey:           "sk-test",
				ModelID:          "deepseek-chat",
				SupportsThinking: false,
				Enabled:          true,
			},
			{
				ID:       "ds-disabled",
				Name:     "DeepSeek Disabled",
				Protocol: store.CustomProtocolOpenAI,
				BaseURL:  "http://127.0.0.1:1/v1",
				APIKey:   "sk-test",
				ModelID:  "deepseek-off",
				Enabled:  false,
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias: "智能分档船长",
		Model: store.DefaultModel,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Validation rejections: invalid tier, unknown official model, disabled custom model, missing custom model.
	if res, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "非法分档",
		"brief": "测试非法 tier",
		"tier":  "ultra",
	}); !isErr || !strings.Contains(fmt.Sprintf("%v", res["errorText"]), "难度分档") {
		t.Fatalf("expected invalid tier rejection, got isErr=%v res=%+v", isErr, res)
	}

	if res, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "未知官方模型",
		"brief": "测试未知模型拦截",
		"model": "unknown-model-99",
	}); !isErr || !strings.Contains(fmt.Sprintf("%v", res["errorText"]), "不支持的模型") {
		t.Fatalf("expected unknown model rejection, got isErr=%v res=%+v", isErr, res)
	}

	if res, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "禁用自定义模型",
		"brief": "测试禁用 custom 模型拦截",
		"model": "custom:ds-disabled",
	}); !isErr || !strings.Contains(fmt.Sprintf("%v", res["errorText"]), "已禁用") {
		t.Fatalf("expected disabled custom model rejection, got isErr=%v res=%+v", isErr, res)
	}

	if res, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"title": "缺失自定义模型",
		"brief": "测试缺失 custom 模型拦截",
		"model": "custom:not-found",
	}); !isErr || !strings.Contains(fmt.Sprintf("%v", res["errorText"]), "未找到自定义模型") {
		t.Fatalf("expected missing custom model rejection, got isErr=%v res=%+v", isErr, res)
	}

	// 2. Batch dispatch: tier="standard", tier="complex", explicit custom model overriding tier, explicit official -max model overriding tier.
	dRes, isErr := callMCPTool(t, srv, capJam.ID, "dispatch_crew", map[string]any{
		"tasks": []map[string]any{
			{
				"title":      "常规修复任务",
				"brief":      "修复单文件边界条件",
				"role":       "coder",
				"tier":       "standard",
				"tierReason": "单文件常规逻辑修复",
			},
			{
				"title":      "高难架构排障",
				"brief":      "跨模块并发状态机重构",
				"role":       "coder",
				"tier":       "complex",
				"tierReason": "跨模块状态机与并发排障",
			},
			{
				"title":      "显式自定义模型覆写",
				"brief":      "测试自定义模型",
				"role":       "explorer",
				"tier":       "standard",
				"tierReason": "会被显式模型清空",
				"model":      "custom:ds-enabled",
			},
			{
				"title":      "显式官方模型覆写",
				"brief":      "测试 -max 归一化与覆写 tier",
				"role":       "reviewer",
				"tier":       "standard",
				"tierReason": "会被显式模型清空",
				"model":      "gemini-4-neon-MAX",
			},
		},
	})
	if isErr {
		t.Fatalf("dispatch_crew batch failed: %+v", dRes)
	}
	dispatched := dRes["dispatched"].([]any)
	if len(dispatched) != 4 {
		t.Fatalf("expected 4 dispatched crews, got %d", len(dispatched))
	}

	stdJam, _ := st.GetJam(dispatched[0].(map[string]any)["jamId"].(string))
	compJam, _ := st.GetJam(dispatched[1].(map[string]any)["jamId"].(string))
	customJam, _ := st.GetJam(dispatched[2].(map[string]any)["jamId"].(string))
	explicitOfficialJam, _ := st.GetJam(dispatched[3].(map[string]any)["jamId"].(string))

	if stdJam.Model != store.DefaultCrewModel || stdJam.AcpThoughtLevel != "high" || stdJam.CrewTier != store.CrewTierStandard || stdJam.CrewTierReason != "单文件常规逻辑修复" {
		t.Fatalf("unexpected standard tier crew jam: %+v", stdJam)
	}
	if compJam.Model != store.DefaultComplexCrewModel || compJam.AcpThoughtLevel != "high" || compJam.CrewTier != store.CrewTierComplex || compJam.CrewTierReason != "跨模块状态机与并发排障" {
		t.Fatalf("unexpected complex tier crew jam: %+v", compJam)
	}
	if customJam.Model != "custom:ds-enabled" || customJam.AcpThoughtLevel != "" || customJam.CrewTier != "" || customJam.CrewTierReason != "" {
		t.Fatalf("expected explicit custom model to override tier and keep empty thoughtLevel, got %+v", customJam)
	}
	if explicitOfficialJam.Model != "gemini-4-neon-xhigh" || explicitOfficialJam.AcpThoughtLevel != "xhigh" || explicitOfficialJam.CrewTier != "" || explicitOfficialJam.CrewTierReason != "" {
		t.Fatalf("expected explicit official -MAX model normalized to -xhigh and overriding tier, got %+v", explicitOfficialJam)
	}

	// 3. list_crew returns crewTier and crewTierReason.
	listRes, isErr := callMCPTool(t, srv, capJam.ID, "list_crew", map[string]any{})
	if isErr {
		t.Fatalf("list_crew failed: %+v", listRes)
	}
	crewList := listRes["crew"].([]any)
	foundStdInList := false
	for _, rawItem := range crewList {
		item := rawItem.(map[string]any)
		if item["jamId"] == stdJam.ID {
			foundStdInList = true
			if item["crewTier"] != store.CrewTierStandard || item["crewTierReason"] != "单文件常规逻辑修复" {
				t.Fatalf("list_crew missing crewTier/crewTierReason: %+v", item)
			}
		}
	}
	if !foundStdInList {
		t.Fatalf("standard crew %s not found in list_crew", stdJam.ID)
	}

	// 4. Confirm mode preserves tier & tierReason in DispatchConfirmTask and across ask.respond replay.
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.DispatchMode = "confirm"
	})
	confRes, _ := callRPC(t, conn, "confirm-tier-dispatch", "crew.dispatch", map[string]any{
		"captainId":  capJam.ID,
		"title":      "确认分档船员",
		"brief":      "确认模式保留分档信息",
		"role":       "coder",
		"tier":       "standard",
		"tierReason": "确认模式常规派发",
	})
	if confRes.Error != nil {
		t.Fatalf("crew.dispatch confirm failed: %+v", confRes.Error)
	}
	askID := confRes.Result.(map[string]any)["ask"].(map[string]any)["id"].(string)
	askRec, _ := st.GetAsk(askID)
	if askRec.DispatchPayload == nil || len(askRec.DispatchPayload.Tasks) != 1 {
		t.Fatalf("expected 1 DispatchConfirmTask, got %+v", askRec)
	}
	ct := askRec.DispatchPayload.Tasks[0]
	if ct.Tier != store.CrewTierStandard || ct.TierReason != "确认模式常规派发" || ct.Model != store.DefaultCrewModel {
		t.Fatalf("DispatchConfirmTask lost tier fields: %+v", ct)
	}

	approveRes, _ := callRPC(t, conn, "approve-tier-confirm", "ask.respond", map[string]any{
		"askId":  askID,
		"answer": map[string]any{"decision": "approve"},
	})
	if approveRes.Error != nil {
		t.Fatalf("ask.respond approve failed: %+v", approveRes.Error)
	}
	dispIDs := approveRes.Result.(map[string]any)["dispatchedJamIds"].([]any)
	replayedJam, _ := st.GetJam(dispIDs[0].(string))
	if replayedJam.CrewTier != store.CrewTierStandard || replayedJam.CrewTierReason != "确认模式常规派发" || replayedJam.Model != store.DefaultCrewModel {
		t.Fatalf("replayed confirm crew lost tier fields: %+v", replayedJam)
	}

	// 5. settings.update and captain.updateConfig preserve difficultyRouting & normalize "max" -> "xhigh".
	setRes, _ := callRPC(t, conn, "set-tier-rpc", "settings.update", map[string]any{
		"crewDefaults": map[string]any{
			"difficultyRouting": map[string]any{
				"enabled": true,
				"standard": map[string]any{
					"model":        "gemini-4-hydrogen-medium",
					"thoughtLevel": "medium",
				},
				"complex": map[string]any{
					"model":        "gemini-4-neon-xhigh",
					"thoughtLevel": "max",
				},
			},
		},
	})
	if setRes.Error != nil {
		t.Fatalf("settings.update difficultyRouting failed: %+v", setRes.Error)
	}
	gotCD := st.GetSettings().CrewDefaults
	if gotCD == nil || gotCD.DifficultyRouting == nil || !gotCD.DifficultyRouting.Enabled ||
		gotCD.DifficultyRouting.Standard.Model != "gemini-4-hydrogen-medium" ||
		gotCD.DifficultyRouting.Complex.ThoughtLevel != "xhigh" {
		t.Fatalf("expected difficultyRouting persisted and normalized via settings.update, got %+v", gotCD)
	}

	capCfgRes, _ := callRPC(t, conn, "cap-tier-rpc", "captain.updateConfig", map[string]any{
		"captainId": capJam.ID,
		"crewOverrides": map[string]any{
			"difficultyRouting": map[string]any{
				"enabled": false,
				"complex": map[string]any{
					"model":        "gemini-4-neon-xhigh",
					"thoughtLevel": "max",
				},
			},
		},
	})
	if capCfgRes.Error != nil {
		t.Fatalf("captain.updateConfig difficultyRouting failed: %+v", capCfgRes.Error)
	}
	gotCap, _ := st.GetCaptain(capJam.ID)
	if gotCap.CrewOverrides == nil || gotCap.CrewOverrides.DifficultyRouting == nil ||
		gotCap.CrewOverrides.DifficultyRouting.Enabled ||
		gotCap.CrewOverrides.DifficultyRouting.Complex.ThoughtLevel != "xhigh" {
		t.Fatalf("expected captain difficultyRouting persisted and normalized, got %+v", gotCap.CrewOverrides)
	}
}

func TestCrewMCPWorktreeDiffAndGitInspect(t *testing.T) {
	repoDir := filepath.Join(t.TempDir(), "inspect-repo")
	initTestGitRepo(t, repoDir, map[string]string{
		"README.md":  "line one\n",
		"src/app.go": "package main\n\nfunc run() string { return \"v1\" }\n",
	})

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "只读巡检测试船长",
		DefaultWorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	coderCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "编码船员",
		WorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew coder: %v", err)
	}

	wt, err := worktree.Create(repoDir, coderCrew.ID, "")
	if err != nil {
		t.Fatalf("worktree.Create: %v", err)
	}
	defer func() { _ = worktree.Discard(wt) }()
	wt.CaptainID = capJam.ID
	if err := st.SaveWorktree(*wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	coderCrew, _ = st.UpdateJam(coderCrew.ID, func(j *store.Jam) {
		j.WorktreeID = wt.ID
		j.WorkspacePath = wt.WtPath
	})

	// Create a real commit in wt.WtPath with multi-byte UTF-8 lines exceeding 32768 bytes when inspected.
	runWtGit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = wt.WtPath
		if out, gitErr := cmd.CombinedOutput(); gitErr != nil {
			t.Fatalf("wt git %v failed: %v (%s)", args, gitErr, string(out))
		}
	}
	if err := os.WriteFile(filepath.Join(wt.WtPath, "src", "app.go"), []byte("package main\n\nfunc run() string { return \"v2\" }\n"), 0o644); err != nil {
		t.Fatalf("write src/app.go: %v", err)
	}
	largeChunk := strings.Repeat("中文巡检日志记录_abcdefghijklmnopqrstuvwxyz0123456789\n", 900)
	if err := os.WriteFile(filepath.Join(wt.WtPath, "src", "large.txt"), []byte(largeChunk), 0o644); err != nil {
		t.Fatalf("write src/large.txt: %v", err)
	}
	runWtGit("add", "src/app.go", "src/large.txt")
	runWtGit("commit", "-m", "feat: update app and large log")

	// Also add uncommitted modification + untracked file in wt.WtPath.
	if err := os.WriteFile(filepath.Join(wt.WtPath, "README.md"), []byte("line one\n   line two with spaces\n"), 0o644); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wt.WtPath, "notes.txt"), []byte("未跟踪备忘录\n"), 0o644); err != nil {
		t.Fatalf("write notes.txt: %v", err)
	}

	// Independent reviewer points to wt via ReviewTargetWorktreeID while WorkspacePath is repoDir.
	reviewerCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:              capJam.ID,
		Title:                  "独立只读审查员",
		CrewRole:               store.CrewRoleReviewer,
		AcpMode:                "plan",
		WorkspacePath:          repoDir,
		ReviewTargetWorktreeID: wt.ID,
	})
	if err != nil {
		t.Fatalf("CreateCrew reviewer: %v", err)
	}

	// Plain crew with no worktree falls back to repoDir (GetRepoDiff).
	repoCrew, _, err := st.CreateCrew(store.CreateCrewParams{
		CaptainID:     capJam.ID,
		Title:         "主仓只读船员",
		CrewRole:      store.CrewRoleExplorer,
		WorkspacePath: repoDir,
	})
	if err != nil {
		t.Fatalf("CreateCrew repo: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// 1. worktree_diff resolves ReviewTargetWorktreeID first and truncates safely by runes.
	diffRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "worktree_diff", map[string]any{})
	if isErr || diffRes["ok"] != true {
		t.Fatalf("worktree_diff failed: isErr=%v res=%+v", isErr, diffRes)
	}
	if diffRes["worktreeId"] != wt.ID || diffRes["branch"] != wt.Branch || diffRes["baseRef"] != wt.BaseCommit {
		t.Fatalf("unexpected worktree_diff metadata: %+v", diffRes)
	}
	if diffRes["truncated"] != true {
		t.Fatalf("expected default 32000 rune cap to truncate large diff, got truncated=%v", diffRes["truncated"])
	}
	unifiedDiff := diffRes["unifiedDiff"].(string)
	if !utf8.ValidString(unifiedDiff) || utf8.RuneCountInString(unifiedDiff) != defaultWorktreeDiffMaxChars {
		t.Fatalf("expected valid UTF-8 truncated to %d runes, got valid=%v runes=%d",
			defaultWorktreeDiffMaxChars, utf8.ValidString(unifiedDiff), utf8.RuneCountInString(unifiedDiff))
	}

	diffSmall, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "worktree_diff", map[string]any{
		"maxDiffChars":     1000,
		"ignoreWhitespace": true,
	})
	if isErr || diffSmall["ok"] != true || diffSmall["truncated"] != true {
		t.Fatalf("worktree_diff(maxDiffChars=1000) failed: isErr=%v res=%+v", isErr, diffSmall)
	}
	smallText := diffSmall["unifiedDiff"].(string)
	if !utf8.ValidString(smallText) || utf8.RuneCountInString(smallText) != 1000 {
		t.Fatalf("expected 1000 valid UTF-8 runes, got valid=%v runes=%d", utf8.ValidString(smallText), utf8.RuneCountInString(smallText))
	}
	if !strings.Contains(smallText, "src/app.go") {
		t.Fatalf("expected diffSmall to mention src/app.go, got %q", smallText)
	}

	// Clamping maxDiffChars below 1000 should clamp to 1000.
	diffClamped, isErr := callCrewMCPTool(t, srv, coderCrew.ID, "worktree_diff", map[string]any{
		"maxDiffChars": 50,
	})
	if isErr || diffClamped["ok"] != true || diffClamped["worktreeId"] != wt.ID {
		t.Fatalf("coder worktree_diff failed: isErr=%v res=%+v", isErr, diffClamped)
	}
	if gotRunes := utf8.RuneCountInString(diffClamped["unifiedDiff"].(string)); gotRunes != 1000 {
		t.Fatalf("expected maxDiffChars=50 clamped to 1000 runes, got %d", gotRunes)
	}
	diffMaxClamped, isErr := callCrewMCPTool(t, srv, coderCrew.ID, "worktree_diff", map[string]any{
		"maxDiffChars": 500000,
	})
	if isErr || diffMaxClamped["ok"] != true || diffMaxClamped["truncated"] != false {
		t.Fatalf("worktree_diff(maxDiffChars=500000) failed: isErr=%v res=%+v", isErr, diffMaxClamped)
	}

	// 2. worktree_diff fallback to GetRepoDiff when no Worktree is attached.
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("line one\nmain repo uncommitted\n"), 0o644); err != nil {
		t.Fatalf("write main repo README: %v", err)
	}
	repoDiffRes, isErr := callCrewMCPTool(t, srv, repoCrew.ID, "worktree_diff", map[string]any{})
	if isErr || repoDiffRes["ok"] != true {
		t.Fatalf("repo fallback worktree_diff failed: isErr=%v res=%+v", isErr, repoDiffRes)
	}
	if repoDiffRes["worktreeId"] != "" || !strings.Contains(repoDiffRes["unifiedDiff"].(string), "main repo uncommitted") {
		t.Fatalf("unexpected repo fallback diff: %+v", repoDiffRes)
	}

	// 3. git_inspect status / log / diff / show in wt.WtPath.
	cleanWtPath := filepath.Clean(wt.WtPath)

	statusRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action": "status",
	})
	if isErr || statusRes["ok"] != true || statusRes["dir"] != cleanWtPath {
		t.Fatalf("git_inspect status failed: isErr=%v res=%+v", isErr, statusRes)
	}
	statusOut := statusRes["output"].(string)
	if !strings.Contains(statusOut, "README.md") || !strings.Contains(statusOut, "notes.txt") {
		t.Fatalf("expected status output to include README.md and notes.txt, got %q", statusOut)
	}

	logRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action":   "log",
		"rev":      wt.BaseCommit + "..HEAD",
		"maxCount": 5,
	})
	if isErr || logRes["ok"] != true {
		t.Fatalf("git_inspect log failed: isErr=%v res=%+v", isErr, logRes)
	}
	if !strings.Contains(logRes["output"].(string), "feat: update app and large log") {
		t.Fatalf("expected log output to contain commit message, got %q", logRes["output"])
	}

	logClampRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action":   "log",
		"maxCount": 0,
	})
	if isErr || logClampRes["ok"] != true {
		t.Fatalf("git_inspect log maxCount=0 failed: isErr=%v res=%+v", isErr, logClampRes)
	}
	if lines := strings.Split(strings.TrimSpace(logClampRes["output"].(string)), "\n"); len(lines) != 1 {
		t.Fatalf("expected maxCount=0 clamped to 1 commit line, got %d: %q", len(lines), logClampRes["output"])
	}

	diffWorkRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action": "diff",
	})
	if isErr || diffWorkRes["ok"] != true || !strings.Contains(diffWorkRes["output"].(string), "line two with spaces") {
		t.Fatalf("git_inspect working diff failed: isErr=%v res=%+v", isErr, diffWorkRes)
	}

	diffActionRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action": "diff",
		"rev":    wt.BaseCommit,
		"path":   "src/app.go",
	})
	if isErr || diffActionRes["ok"] != true {
		t.Fatalf("git_inspect diff failed: isErr=%v res=%+v", isErr, diffActionRes)
	}
	diffActionOut := diffActionRes["output"].(string)
	if !strings.Contains(diffActionOut, `return "v2"`) || strings.Contains(diffActionOut, "large.txt") {
		t.Fatalf("unexpected git_inspect diff output for src/app.go: %q", diffActionOut)
	}

	showScopedRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action": "show",
		"rev":    "HEAD",
		"path":   "src/app.go",
	})
	if isErr || showScopedRes["ok"] != true {
		t.Fatalf("git_inspect show scoped failed: isErr=%v res=%+v", isErr, showScopedRes)
	}
	if !strings.Contains(showScopedRes["output"].(string), `return "v2"`) {
		t.Fatalf("expected show output for src/app.go, got %q", showScopedRes["output"])
	}

	// Verify git_inspect byte truncation <= 32768 with valid UTF-8 on large commit show.
	showLargeRes, isErr := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", map[string]any{
		"action": "show",
		"rev":    "HEAD",
	})
	if isErr || showLargeRes["ok"] != true || showLargeRes["truncated"] != true {
		t.Fatalf("git_inspect show large commit failed: isErr=%v res=%+v", isErr, showLargeRes)
	}
	largeOut := showLargeRes["output"].(string)
	if len(largeOut) > maxGitInspectOutputBytes || !utf8.ValidString(largeOut) {
		t.Fatalf("expected valid UTF-8 output <= %d bytes, got bytes=%d valid=%v",
			maxGitInspectOutputBytes, len(largeOut), utf8.ValidString(largeOut))
	}

	// 4. Security & parameter validation rejections.
	badCases := []struct {
		name string
		args map[string]any
	}{
		{"empty-action", map[string]any{"action": ""}},
		{"invalid-action-commit", map[string]any{"action": "commit"}},
		{"invalid-action-checkout", map[string]any{"action": "checkout"}},
		{"show-missing-rev", map[string]any{"action": "show"}},
		{"status-with-rev", map[string]any{"action": "status", "rev": "HEAD"}},
		{"rev-flag-output", map[string]any{"action": "show", "rev": "--output=pwn"}},
		{"rev-flag-leading-space", map[string]any{"action": "diff", "rev": " --output=pwn"}},
		{"rev-flag-short", map[string]any{"action": "log", "rev": "-n10"}},
		{"rev-whitespace-inject", map[string]any{"action": "diff", "rev": "HEAD --output=pwn"}},
		{"rev-control-char", map[string]any{"action": "show", "rev": "HEAD\n--stat"}},
		{"rev-dotdot-slash", map[string]any{"action": "diff", "rev": "../HEAD"}},
		{"rev-colon-search", map[string]any{"action": "show", "rev": ":/init"}},
		{"path-traversal-posix", map[string]any{"action": "diff", "path": "../outside.txt"}},
		{"path-traversal-nested", map[string]any{"action": "diff", "path": "src/../../outside.txt"}},
		{"path-traversal-win", map[string]any{"action": "diff", "path": `..\outside.txt`}},
		{"path-abs-posix", map[string]any{"action": "diff", "path": "/etc/passwd"}},
		{"path-abs-win", map[string]any{"action": "diff", "path": `C:\Windows\win.ini`}},
		{"path-flag-prefix", map[string]any{"action": "diff", "path": "--output=pwn"}},
		{"path-clean-flag", map[string]any{"action": "diff", "path": "./-rf"}},
	}
	for _, tc := range badCases {
		res, rejected := callCrewMCPTool(t, srv, reviewerCrew.ID, "git_inspect", tc.args)
		if !rejected {
			t.Fatalf("case %s MUST be rejected with error, got success: %+v", tc.name, res)
		}
	}
}

func TestTaskUpdateDoneReturnsRemainingOpenAndClearsCrewUnread(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	_, _ = st.UpdateSettings(func(s *store.AppSettings) {
		s.AutoWakeCaptain = false
	})

	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "任务核销测试船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	crew1, _, err := st.CreateCrew(store.CreateCrewParams{CaptainID: capJam.ID, Title: "复工船员"})
	if err != nil {
		t.Fatalf("CreateCrew: %v", err)
	}
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) {
		j.Status = store.JamStatusDone
		j.Unread = true
	})

	task1, err := st.CreateTask(store.CreateTaskParams{
		CaptainID:      capJam.ID,
		Title:          "首轮实现",
		AssigneeCrewID: crew1.ID,
		Status:         store.TaskStatusInReview,
	})
	if err != nil {
		t.Fatalf("CreateTask 1: %v", err)
	}
	task2, err := st.CreateTask(store.CreateTaskParams{
		CaptainID:      capJam.ID,
		Title:          "二轮修复",
		AssigneeCrewID: crew1.ID,
		Status:         store.TaskStatusInProgress,
	})
	if err != nil {
		t.Fatalf("CreateTask 2: %v", err)
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := subscribeWS(t, srv)
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	// 1. Closing task2 while task1 stays in_review returns remainingOpenTasks and keeps crew1.Unread=true.
	res1, isErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{
		"taskId": task2.Code,
		"status": "done",
	})
	if isErr {
		t.Fatalf("task_update task2 done failed: %v", res1)
	}
	if got := int(res1["remainingOpenCount"].(float64)); got != 1 {
		t.Fatalf("expected remainingOpenCount=1, got %d (%+v)", got, res1)
	}
	openList := res1["remainingOpenTasks"].([]any)
	if len(openList) != 1 || openList[0].(map[string]any)["code"] != task1.Code {
		t.Fatalf("expected remainingOpenTasks to contain %s, got %+v", task1.Code, openList)
	}
	if hint, _ := res1["hint"].(string); !strings.Contains(hint, "task_update") {
		t.Fatalf("expected task_update hint when open tasks remain, got %q", hint)
	}
	if curCrew, _ := st.GetJam(crew1.ID); !curCrew.Unread {
		t.Fatalf("expected crew1.Unread=true while %s is still open", task1.Code)
	}

	// 2. Active worktree protects crew1.Unread from auto-clearing.
	wt := store.WorktreeRecord{
		ID:        "wt_active_guard",
		JamID:     crew1.ID,
		CaptainID: capJam.ID,
		RepoRoot:  t.TempDir(),
		WtPath:    t.TempDir(),
		Branch:    "crew/guard",
		Status:    "active",
		CreatedAt: nowISO(),
	}
	if err := st.SaveWorktree(wt); err != nil {
		t.Fatalf("SaveWorktree: %v", err)
	}
	_, _ = st.UpdateJam(crew1.ID, func(j *store.Jam) {
		j.WorktreeID = wt.ID
	})
	if resWt, wtErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{"taskId": task1.Code, "status": "done"}); wtErr {
		t.Fatalf("task_update with active worktree failed: %v", resWt)
	}
	if curCrew, _ := st.GetJam(crew1.ID); !curCrew.Unread {
		t.Fatalf("expected crew1.Unread=true while active worktree exists")
	}

	// 3. Reopen task1, settle worktree, and attach live ask: Unread must still remain true.
	wt.Status = "merged"
	_ = st.SaveWorktree(wt)
	liveAsk, err := st.UpsertAsk(store.PendingAsk{
		JamID:     crew1.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindPermission,
		Title:     "审批阻塞测试",
		Status:    store.AskStatusLive,
	})
	if err != nil {
		t.Fatalf("UpsertAsk: %v", err)
	}
	_, _ = callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{"taskId": task1.Code, "status": "in_review"})
	if resAsk, askErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{"taskId": task1.Code, "status": "done"}); askErr {
		t.Fatalf("task_update with live ask failed: %v", resAsk)
	}
	if curCrew, _ := st.GetJam(crew1.ID); !curCrew.Unread {
		t.Fatalf("expected crew1.Unread=true while live ask exists")
	}

	// 4. Dismiss ask, reopen and close final open task1: crew1.Unread clears and broadcasts via StatePatch.
	if _, err := st.DismissAsk(liveAsk.ID, "done"); err != nil {
		t.Fatalf("DismissAsk: %v", err)
	}
	_, _ = callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{"taskId": task1.Code, "status": "in_review"})
	finalRes, finalErr := callMCPTool(t, srv, capJam.ID, "task_update", map[string]any{"taskId": task1.Code, "status": "done"})
	if finalErr {
		t.Fatalf("final task_update done failed: %v", finalRes)
	}
	if got := int(finalRes["remainingOpenCount"].(float64)); got != 0 {
		t.Fatalf("expected remainingOpenCount=0, got %d (%+v)", got, finalRes)
	}
	if curCrew, _ := st.GetJam(crew1.ID); curCrew.Unread {
		t.Fatalf("expected crew1.Unread=false after all tasks closed and no active worktree/ask")
	}

	sawClearedUnreadPatch := false
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !sawClearedUnreadPatch {
		f := readFrame(t, conn, 2*time.Second)
		if f.Type == "state_patch" && f.Patch != nil {
			for _, j := range f.Patch.Jams {
				if j.ID == crew1.ID && !j.Unread {
					sawClearedUnreadPatch = true
				}
			}
		}
	}
	if !sawClearedUnreadPatch {
		t.Fatalf("expected state_patch broadcasting crew1 Unread=false")
	}
}

func TestWSIncrementalReconnectDoesNotMissConcurrentEvents(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "增量重连竞态验证船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	var baselineSeq int64
	for i := 0; i < 5; i++ {
		ev, err := st.AppendEvent(capJam.ID, "notification", map[string]any{
			"key":     "baseline",
			"summary": fmt.Sprintf("init-%d", i),
		})
		if err != nil {
			t.Fatalf("AppendEvent baseline %d: %v", i, err)
		}
		baselineSeq = ev.Seq
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()
	if authOK := readFrame(t, conn, 3*time.Second); authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok, got %+v", authOK)
	}

	const concurrentCount = 40
	expectedSeqs := make(chan int64, concurrentCount)
	writerDone := make(chan struct{})
	go func() {
		defer close(writerDone)
		for i := 0; i < concurrentCount; i++ {
			ev, err := st.AppendEvent(capJam.ID, "notification", map[string]any{
				"key":     "concurrent",
				"summary": fmt.Sprintf("conc-%d", i),
			})
			if err == nil {
				expectedSeqs <- ev.Seq
				srv.BroadcastEvent(ev)
			}
			time.Sleep(100 * time.Microsecond)
		}
	}()

	time.Sleep(2 * time.Millisecond)
	subBytes, _ := json.Marshal(map[string]any{
		"type":        "subscribe",
		"sinceSeq":    baselineSeq,
		"incremental": true,
	})
	if err := conn.Write(context.Background(), websocket.MessageText, subBytes); err != nil {
		t.Fatalf("write incremental subscribe: %v", err)
	}
	<-writerDone
	close(expectedSeqs)

	want := make(map[int64]bool, concurrentCount)
	for seq := range expectedSeqs {
		want[seq] = true
	}
	if len(want) != concurrentCount {
		t.Fatalf("expected %d appended events, recorded %d", concurrentCount, len(want))
	}

	got := make(map[int64]bool, concurrentCount)
	sawSnapshot := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!sawSnapshot || len(got) < len(want)) {
		f := readFrame(t, conn, 2*time.Second)
		if f.Type == "snapshot" {
			sawSnapshot = true
			continue
		}
		if f.Type == "event" && f.Seq > baselineSeq {
			got[f.Seq] = true
		}
	}
	if !sawSnapshot {
		t.Fatalf("expected snapshot frame during incremental subscribe")
	}
	for seq := range want {
		if !got[seq] {
			t.Fatalf("incremental WS reconnect missed event seq=%d (got %d/%d)", seq, len(got), len(want))
		}
	}
}

func TestWSIncrementalReconnectCrossJamDoesNotDropEvents(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capA, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "跨Jam重放船长A"})
	if err != nil {
		t.Fatalf("CreateCaptain A: %v", err)
	}
	capB, _, err := st.CreateCaptain(store.CreateCaptainParams{Alias: "跨Jam重放船长B"})
	if err != nil {
		t.Fatalf("CreateCaptain B: %v", err)
	}

	var baselineSeq int64
	for i := 0; i < 4; i++ {
		evA, _ := st.AppendEvent(capA.ID, "notification", map[string]any{"key": "base", "summary": fmt.Sprintf("a-%d", i)})
		evB, _ := st.AppendEvent(capB.ID, "notification", map[string]any{"key": "base", "summary": fmt.Sprintf("b-%d", i)})
		baselineSeq = evB.Seq
		_ = evA
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	conn := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()
	if authOK := readFrame(t, conn, 3*time.Second); authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok, got %+v", authOK)
	}

	const perJamCount = 40
	expectedSeqs := make(chan int64, perJamCount*2)
	var writersWG sync.WaitGroup
	for _, jid := range []string{capA.ID, capB.ID} {
		jamID := jid
		writersWG.Add(1)
		go func() {
			defer writersWG.Done()
			for i := 0; i < perJamCount; i++ {
				ev, err := st.AppendEvent(jamID, "notification", map[string]any{
					"key":     "cross_jam",
					"summary": fmt.Sprintf("%s-%d", jamID, i),
				})
				if err == nil {
					expectedSeqs <- ev.Seq
					srv.BroadcastEvent(ev)
				}
				time.Sleep(50 * time.Microsecond)
			}
		}()
	}

	time.Sleep(1 * time.Millisecond)
	subBytes, _ := json.Marshal(map[string]any{
		"type":        "subscribe",
		"sinceSeq":    baselineSeq,
		"incremental": true,
	})
	if err := conn.Write(context.Background(), websocket.MessageText, subBytes); err != nil {
		t.Fatalf("write incremental subscribe: %v", err)
	}
	writersWG.Wait()
	close(expectedSeqs)

	want := make(map[int64]bool, perJamCount*2)
	for seq := range expectedSeqs {
		want[seq] = true
	}
	got := make(map[int64]bool, perJamCount*2)
	sawSnapshot := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!sawSnapshot || len(got) < len(want)) {
		f := readFrame(t, conn, 2*time.Second)
		if f.Type == "snapshot" {
			sawSnapshot = true
			continue
		}
		if f.Type == "event" && f.Seq > baselineSeq {
			got[f.Seq] = true
		}
	}
	if !sawSnapshot {
		t.Fatalf("expected snapshot frame during cross-Jam incremental subscribe")
	}
	for seq := range want {
		if !got[seq] {
			t.Fatalf("cross-Jam incremental WS reconnect missed event seq=%d (got %d/%d)", seq, len(got), len(want))
		}
	}
}

func TestWSBacklogResyncFlushesPostSnapshotPendingEventsAndOverflow(t *testing.T) {
	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	wsDir := t.TempDir()
	capJam, _, _ := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "WS超阈值重同步补发测试船长",
		DefaultWorkspacePath: wsDir,
	})

	for i := 0; i < wsResyncThreshold+25; i++ {
		if _, err := st.AppendEvent(capJam.ID, "notification", map[string]any{
			"key":     "backlog_fill",
			"summary": fmt.Sprintf("fill-%d", i),
		}); err != nil {
			t.Fatalf("AppendEvent backlog %d: %v", i, err)
		}
	}

	srv, err := New(Options{Store: st, ClientFactory: &mockClientFactory{}})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = srv.Shutdown() }()

	// Part A: backlogResynced without pendingBuf overflow MUST flush events committed after re-snapshot.
	var postSeq1, postSeq2 int64
	var onceA sync.Once
	srv.onAfterSubscribeSnapshot = func(_ int64) {
		onceA.Do(func() {
			ev1, err1 := st.AppendEvent(capJam.ID, "notification", map[string]any{"key": "post_snap", "summary": "post-1"})
			if err1 == nil {
				postSeq1 = ev1.Seq
				srv.BroadcastEvent(ev1)
			}
			ev2, err2 := st.AppendEvent(capJam.ID, "notification", map[string]any{"key": "post_snap", "summary": "post-2"})
			if err2 == nil {
				postSeq2 = ev2.Seq
				srv.BroadcastEvent(ev2)
			}
		})
	}

	connA := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = connA.Close(websocket.StatusNormalClosure, "doneA") }()
	if authOK := readFrame(t, connA, 3*time.Second); authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok A, got %+v", authOK)
	}
	subBytesA, _ := json.Marshal(map[string]any{"type": "subscribe", "sinceSeq": 1, "incremental": true})
	if err := connA.Write(context.Background(), websocket.MessageText, subBytesA); err != nil {
		t.Fatalf("write subA: %v", err)
	}

	sawBacklogResync := false
	sawSnapshotA := false
	postCounts := map[int64]int{}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && (!sawSnapshotA || postSeq1 == 0 || postCounts[postSeq1] == 0 || postCounts[postSeq2] == 0) {
		f := readFrame(t, connA, 2*time.Second)
		switch f.Type {
		case "resync_required":
			if pm, _ := f.Payload.(map[string]any); pm["reason"] == "backlog_exceeded" {
				sawBacklogResync = true
			}
		case "snapshot":
			sawSnapshotA = true
		case "event":
			if f.Seq == postSeq1 || f.Seq == postSeq2 {
				postCounts[f.Seq]++
			}
		}
	}
	if !sawBacklogResync || !sawSnapshotA {
		t.Fatalf("expected both backlog_exceeded and snapshot on Part A, got resync=%v snap=%v", sawBacklogResync, sawSnapshotA)
	}
	if postCounts[postSeq1] != 1 || postCounts[postSeq2] != 1 {
		t.Fatalf("expected post-snapshot events [%d,%d] delivered exactly once without drop during backlogResynced, got counts=%+v", postSeq1, postSeq2, postCounts)
	}

	// Part B: pendingBuf overflow during backlogResynced MUST emit post-snapshot resync_required(subscribe_buffer_overflow).
	var onceB sync.Once
	srv.onAfterSubscribeSnapshot = func(_ int64) {
		onceB.Do(func() {
			for i := 0; i < wsResyncThreshold+5; i++ {
				if ev, err := st.AppendEvent(capJam.ID, "notification", map[string]any{"key": "overflow", "summary": fmt.Sprintf("ov-%d", i)}); err == nil {
					srv.BroadcastEvent(ev)
				}
			}
		})
	}

	connB := dialWSAndAuth(t, srv, srv.Token())
	defer func() { _ = connB.Close(websocket.StatusNormalClosure, "doneB") }()
	if authOK := readFrame(t, connB, 3*time.Second); authOK.Type != "auth_ok" {
		t.Fatalf("expected auth_ok B, got %+v", authOK)
	}
	if err := connB.Write(context.Background(), websocket.MessageText, subBytesA); err != nil {
		t.Fatalf("write subB: %v", err)
	}

	var snapSeqB int64
	sawSnapB := false
	sawOverflowAfterSnap := false
	deadlineB := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadlineB) && !sawOverflowAfterSnap {
		f := readFrame(t, connB, 10*time.Second)
		if f.Type == "snapshot" {
			sawSnapB = true
			if f.Snapshot != nil {
				snapSeqB = f.Snapshot.LatestSeq
			}
		} else if sawSnapB && f.Type == "resync_required" {
			if pm, _ := f.Payload.(map[string]any); pm["reason"] == "subscribe_buffer_overflow" {
				sawOverflowAfterSnap = true
			}
		}
	}
	if !sawOverflowAfterSnap || snapSeqB <= 0 {
		t.Fatalf("expected subscribe_buffer_overflow after snapshot when pendingBuf overflowed during backlogResynced, snapSeqB=%d overflow=%v", snapSeqB, sawOverflowAfterSnap)
	}

	// Verify paginated chat.eventsSince recovers every event after snapSeqB with zero gaps across pages.
	cursor := snapSeqB
	var caughtUpSeqs []int64
	pages := 0
	for {
		pages++
		resFrame, _ := callRPC(t, connB, fmt.Sprintf("resync-page-%d", pages), "chat.eventsSince", map[string]any{
			"sinceSeq": cursor,
			"limit":    150,
		})
		if resFrame.Error != nil {
			t.Fatalf("chat.eventsSince page %d failed: %+v", pages, resFrame.Error)
		}
		resMap, _ := resFrame.Result.(map[string]any)
		rawEvts, _ := resMap["events"].([]any)
		for _, item := range rawEvts {
			evMap, _ := item.(map[string]any)
			seqF, _ := evMap["seq"].(float64)
			caughtUpSeqs = append(caughtUpSeqs, int64(seqF))
		}
		hasMore, _ := resMap["hasMore"].(bool)
		nextSinceF, _ := resMap["nextSinceSeq"].(float64)
		nextCursor := int64(nextSinceF)
		if !hasMore {
			cursor = nextCursor
			break
		}
		if len(rawEvts) != 150 {
			t.Fatalf("expected full page size 150 while hasMore=true, got %d", len(rawEvts))
		}
		if nextCursor <= cursor {
			t.Fatalf("non-advancing nextSinceSeq=%d from cursor=%d", nextCursor, cursor)
		}
		cursor = nextCursor
		if pages > 10 {
			t.Fatalf("unexpectedly high page count %d", pages)
		}
	}
	if pages < 3 {
		t.Fatalf("expected multi-page cursor pagination (>=3 pages for %d overflow events), got %d", wsResyncThreshold+5, pages)
	}
	if len(caughtUpSeqs) != wsResyncThreshold+5 {
		t.Fatalf("expected %d overflow events recovered cleanly, got %d", wsResyncThreshold+5, len(caughtUpSeqs))
	}
	for i, gotSeq := range caughtUpSeqs {
		wantSeq := snapSeqB + int64(i) + 1
		if gotSeq != wantSeq {
			t.Fatalf("gap/mismatch at overflow index %d: want seq %d, got %d", i, wantSeq, gotSeq)
		}
	}

	metaFrame, _ := callRPC(t, connB, "resync-meta", "state.snapshot", map[string]any{"omitEvents": true})
	if metaFrame.Error != nil {
		t.Fatalf("state.snapshot(omitEvents=true) failed: %+v", metaFrame.Error)
	}
	metaMap, _ := metaFrame.Result.(map[string]any)
	metaLatestF, _ := metaMap["latestSeq"].(float64)
	if int64(metaLatestF) < cursor {
		t.Fatalf("expected omitEvents snapshot latestSeq >= %d, got %v", cursor, metaMap["latestSeq"])
	}
}
