package worktree

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"agy-captain-desktop/internal/store"
)

func initTestRepo(t *testing.T) string {
	t.Helper()
	repo := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	mustGit(t, repo, "init")
	mustGit(t, repo, "config", "user.name", "Captain Tester")
	mustGit(t, repo, "config", "user.email", "captain@example.com")

	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("line1\nline2\n"), 0o644); err != nil {
		t.Fatalf("write initial file: %v", err)
	}
	mustGit(t, repo, "add", "app.txt")
	mustGit(t, repo, "commit", "-m", "initial commit")
	return repo
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	res := runGit(dir, args...)
	if res.code != 0 {
		t.Fatalf("git %v failed in %s: code=%d stderr=%s stdout=%s", args, dir, res.code, res.stderr, res.stdout)
	}
	return strings.TrimSpace(res.stdout)
}

func TestWorktreeLifecycleDiffAndMerge(t *testing.T) {
	repo := initTestRepo(t)
	subDir := filepath.Join(repo, "nested", "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}

	resolvedRoot, err := ResolveRepoRoot(subDir)
	if err != nil {
		t.Fatalf("ResolveRepoRoot failed: %v", err)
	}
	if !strings.EqualFold(filepath.Clean(resolvedRoot), filepath.Clean(repo)) {
		t.Fatalf("expected repo root %s, got %s", repo, resolvedRoot)
	}

	worktreesDir := filepath.Join(t.TempDir(), "worktrees")
	wt, err := Create(resolvedRoot, "jam_01TESTJAM0001", worktreesDir)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if wt.Status != "active" || wt.BaseCommit == "" || wt.BaseBranch == "" {
		t.Fatalf("unexpected worktree metadata: %+v", wt)
	}
	if !strings.HasPrefix(wt.Branch, "captain/") {
		t.Fatalf("expected captain/ branch, got %s", wt.Branch)
	}

	// Modify tracked file AND create a new untracked file inside the worktree.
	if err := os.WriteFile(filepath.Join(wt.WtPath, "app.txt"), []byte("line1\nline2-edited\nline3\n"), 0o644); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wt.WtPath, "new_feature.go"), []byte("package main\n\nfunc Hello() string { return \"hi\" }\n"), 0o644); err != nil {
		t.Fatalf("create new_feature.go: %v", err)
	}

	diff, err := Diff(wt, false)
	if err != nil {
		t.Fatalf("Diff failed: %v", err)
	}
	if len(diff.Files) != 2 {
		t.Fatalf("expected 2 diff files (modified + untracked), got %d: %+v", len(diff.Files), diff.Files)
	}
	if diff.TotalAdditions != 5 || diff.TotalDeletions != 1 {
		t.Fatalf("expected additions=5 deletions=1, got additions=%d deletions=%d", diff.TotalAdditions, diff.TotalDeletions)
	}
	if !strings.Contains(diff.UnifiedDiff, "new_feature.go") || !strings.Contains(diff.UnifiedDiff, "line2-edited") {
		t.Fatalf("unifiedDiff missing expected changes:\n%s", diff.UnifiedDiff)
	}

	// Merge back to main repository.
	sha, err := Merge(wt, "merge", "feat: add new feature")
	if err != nil {
		t.Fatalf("Merge failed: %v", err)
	}
	if sha == "" {
		t.Fatalf("expected non-empty merge commit SHA")
	}
	if wt.Status != "merged" || wt.CleanedAt == "" {
		t.Fatalf("expected merged status & cleanedAt, got %+v", wt)
	}

	headSha := mustGit(t, repo, "rev-parse", "HEAD")
	if headSha != sha {
		t.Fatalf("expected main repo HEAD %s to equal merge SHA %s", headSha, sha)
	}
	mergedApp, err := os.ReadFile(filepath.Join(repo, "app.txt"))
	if err != nil || strings.ReplaceAll(string(mergedApp), "\r\n", "\n") != "line1\nline2-edited\nline3\n" {
		t.Fatalf("unexpected merged app.txt: %q err=%v", string(mergedApp), err)
	}
	mergedNew, err := os.ReadFile(filepath.Join(repo, "new_feature.go"))
	if err != nil || !strings.Contains(string(mergedNew), "func Hello()") {
		t.Fatalf("unexpected merged new_feature.go: %q err=%v", string(mergedNew), err)
	}
	if _, err := os.Stat(wt.WtPath); !os.IsNotExist(err) {
		t.Fatalf("expected worktree dir %s to be removed after merge", wt.WtPath)
	}
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("expected clean main repo after merge, got %q", st)
	}
}

func TestWorktreeMergeConflictRollbackAndDiscard(t *testing.T) {
	repo := initTestRepo(t)

	// 1. Test default .worktrees placement doesn't pollute git status + conflict rollback.
	wtConflict, err := Create(repo, "jam_01CONFLICT1", "")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("expected .worktrees excluded from git status, got %q", st)
	}

	// Edit same line differently in main repo and worktree to force conflict.
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("main-change\nline2\n"), 0o644); err != nil {
		t.Fatalf("write main repo conflict: %v", err)
	}
	mustGit(t, repo, "add", "app.txt")
	mustGit(t, repo, "commit", "-m", "main edit")

	if err := os.WriteFile(filepath.Join(wtConflict.WtPath, "app.txt"), []byte("wt-change\nline2\n"), 0o644); err != nil {
		t.Fatalf("write wt conflict: %v", err)
	}

	sha, err := Merge(wtConflict, "merge", "")
	if err == nil {
		t.Fatalf("expected conflict error, got nil (sha=%s)", sha)
	}
	if !strings.Contains(err.Error(), "冲突") {
		t.Fatalf("expected Chinese conflict error message, got: %v", err)
	}

	// Main repository MUST be clean after rollback.
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("main repo not clean after conflict rollback: %q", st)
	}
	if res := runGit(repo, "rev-parse", "--verify", "MERGE_HEAD"); res.code == 0 {
		t.Fatalf("MERGE_HEAD still exists after conflict rollback")
	}
	mainContent, err := os.ReadFile(filepath.Join(repo, "app.txt"))
	if err != nil || strings.ReplaceAll(string(mainContent), "\r\n", "\n") != "main-change\nline2\n" {
		t.Fatalf("main repo file corrupted after rollback: %q err=%v", string(mainContent), err)
	}

	// 2. Test Discard cleans worktree directory and branch completely.
	if err := Discard(wtConflict); err != nil {
		t.Fatalf("Discard failed: %v", err)
	}
	if wtConflict.Status != "discarded" || wtConflict.CleanedAt == "" {
		t.Fatalf("expected discarded status & cleanedAt, got %+v", wtConflict)
	}
	if _, err := os.Stat(wtConflict.WtPath); !os.IsNotExist(err) {
		t.Fatalf("expected discarded worktree path %s removed", wtConflict.WtPath)
	}
	if branchRes := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+wtConflict.Branch); branchRes.code == 0 {
		t.Fatalf("expected branch %s deleted after Discard", wtConflict.Branch)
	}

	// 3. Test squash merge strategy.
	wtSquash, err := Create(repo, "jam_01SQUASH001", "")
	if err != nil {
		t.Fatalf("Create squash worktree failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtSquash.WtPath, "squash.txt"), []byte("squash-ok\n"), 0o644); err != nil {
		t.Fatalf("write squash.txt: %v", err)
	}
	squashSha, err := Merge(wtSquash, "squash", "feat: squash commit")
	if err != nil {
		t.Fatalf("Merge squash failed: %v", err)
	}
	if squashSha == "" || wtSquash.Status != "merged" {
		t.Fatalf("unexpected squash merge result: sha=%s status=%s", squashSha, wtSquash.Status)
	}
	squashBody, err := os.ReadFile(filepath.Join(repo, "squash.txt"))
	if err != nil || strings.ReplaceAll(string(squashBody), "\r\n", "\n") != "squash-ok\n" {
		t.Fatalf("unexpected squash.txt content: %q err=%v", string(squashBody), err)
	}
}

func TestGetRepoInfoAndCheckDirty(t *testing.T) {
	ctx := context.Background()

	// 1. Non-git directory
	nonGit := t.TempDir()
	info, err := GetRepoInfo(ctx, nonGit)
	if err != nil {
		t.Fatalf("GetRepoInfo(nonGit) failed: %v", err)
	}
	if info.IsGit || info.RepoRoot != "" || info.Branch != "" || info.DirtyCount != 0 {
		t.Fatalf("unexpected non-git RepoInfo: %+v", info)
	}

	// 2. Real git repo with clean state, then modified + staged + untracked files
	repo := initTestRepo(t)
	subDir := filepath.Join(repo, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir sub: %v", err)
	}

	cleanInfo, err := GetRepoInfo(ctx, subDir)
	if err != nil {
		t.Fatalf("GetRepoInfo(clean) failed: %v", err)
	}
	if !cleanInfo.IsGit || !strings.EqualFold(filepath.Clean(cleanInfo.RepoRoot), filepath.Clean(repo)) || cleanInfo.Branch == "" || cleanInfo.DirtyCount != 0 {
		t.Fatalf("unexpected clean RepoInfo: %+v", cleanInfo)
	}

	// Modify tracked file, stage another file, and create an untracked file.
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("line1\nline2-dirty\n"), 0o644); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "staged.txt"), []byte("staged\n"), 0o644); err != nil {
		t.Fatalf("write staged.txt: %v", err)
	}
	mustGit(t, repo, "add", "staged.txt")
	if err := os.WriteFile(filepath.Join(repo, "untracked.txt"), []byte("new-file\n"), 0o644); err != nil {
		t.Fatalf("write untracked.txt: %v", err)
	}

	dirtyInfo, err := GetRepoInfo(ctx, repo)
	if err != nil {
		t.Fatalf("GetRepoInfo(dirty) failed: %v", err)
	}
	if dirtyInfo.DirtyCount != 3 {
		t.Fatalf("expected DirtyCount=3, got %d (%+v)", dirtyInfo.DirtyCount, dirtyInfo)
	}

	dirty, err := CheckDirty(ctx, repo)
	if err != nil {
		t.Fatalf("CheckDirty failed: %v", err)
	}
	if dirty.Modified != 2 || dirty.Untracked != 1 || dirty.Total != 3 || len(dirty.Files) != 3 {
		t.Fatalf("unexpected DirtyStatus: %+v", dirty)
	}
}

func TestGetRepoDiffWithoutWorktree(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)

	// Staged new file + unstaged tracked edit + untracked file
	if err := os.WriteFile(filepath.Join(repo, "staged.go"), []byte("package demo\n\nconst X = 1\n"), 0o644); err != nil {
		t.Fatalf("write staged.go: %v", err)
	}
	mustGit(t, repo, "add", "staged.go")

	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("line1   \nline2-mod\n"), 0o644); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "untracked.md"), []byte("# Notes\nhello\n"), 0o644); err != nil {
		t.Fatalf("write untracked.md: %v", err)
	}

	diff, err := GetRepoDiff(ctx, repo, false)
	if err != nil {
		t.Fatalf("GetRepoDiff failed: %v", err)
	}
	if !strings.EqualFold(filepath.Clean(diff.RepoRoot), filepath.Clean(repo)) {
		t.Fatalf("unexpected RepoRoot: %s", diff.RepoRoot)
	}
	if diff.Branch == "" || diff.BaseRef != "HEAD" {
		t.Fatalf("unexpected branch/baseRef: %+v", diff)
	}
	if len(diff.Files) != 3 {
		t.Fatalf("expected 3 changed files (staged + unstaged + untracked), got %d: %+v", len(diff.Files), diff.Files)
	}
	if diff.TotalAdditions != 7 || diff.TotalDeletions != 2 {
		t.Fatalf("expected additions=7 deletions=2, got additions=%d deletions=%d", diff.TotalAdditions, diff.TotalDeletions)
	}
	if !strings.Contains(diff.UnifiedDiff, "staged.go") || !strings.Contains(diff.UnifiedDiff, "line2-mod") || !strings.Contains(diff.UnifiedDiff, "untracked.md") {
		t.Fatalf("UnifiedDiff missing expected files:\n%s", diff.UnifiedDiff)
	}

	// Ignore whitespace should ignore the trailing spaces added on line1 of app.txt.
	diffNoWS, err := GetRepoDiff(ctx, repo, true)
	if err != nil {
		t.Fatalf("GetRepoDiff(ignoreWhitespace=true) failed: %v", err)
	}
	if diffNoWS.TotalAdditions != 6 || diffNoWS.TotalDeletions != 1 {
		t.Fatalf("expected ignoreWhitespace additions=6 deletions=1, got additions=%d deletions=%d", diffNoWS.TotalAdditions, diffNoWS.TotalDeletions)
	}
}

func TestMergeStrategyAndStructuredConflictError(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)

	// 1. Invalid strategy rejected cleanly
	wtInvalid, err := Create(repo, "jam_01INVALID", "")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	defer func() { _ = Discard(wtInvalid) }()
	if _, err := MergeWithOptions(ctx, wtInvalid, MergeOptions{Strategy: "rebase"}); err == nil {
		t.Fatalf("expected error for unsupported merge strategy")
	}

	// 2. Conflict returns structured *MergeConflictError with conflicted files
	wtConf, err := Create(repo, "jam_01CONFLICT2", "")
	if err != nil {
		t.Fatalf("Create conflict wt failed: %v", err)
	}
	defer func() { _ = Discard(wtConf) }()

	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("main-v2\nline2\n"), 0o644); err != nil {
		t.Fatalf("write main app.txt: %v", err)
	}
	mustGit(t, repo, "add", "app.txt")
	mustGit(t, repo, "commit", "-m", "main v2")

	if err := os.WriteFile(filepath.Join(wtConf.WtPath, "app.txt"), []byte("wt-v2\nline2\n"), 0o644); err != nil {
		t.Fatalf("write wt app.txt: %v", err)
	}

	_, err = Merge(wtConf, "squash", "custom squash msg")
	if err == nil {
		t.Fatalf("expected conflict error")
	}
	var conflictErr *MergeConflictError
	if !errors.As(err, &conflictErr) {
		t.Fatalf("expected *MergeConflictError, got %T: %v", err, err)
	}
	if len(conflictErr.ConflictFiles) == 0 || conflictErr.ConflictFiles[0] != "app.txt" {
		t.Fatalf("expected ConflictFiles=[app.txt], got %+v", conflictErr.ConflictFiles)
	}
	if conflictErr.Strategy != "squash" {
		t.Fatalf("expected strategy=squash, got %q", conflictErr.Strategy)
	}
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("expected clean main repo after conflict rollback, got %q", st)
	}

	// 3. Explicit "merge" (--no-ff) creates a 2-parent merge commit with custom message
	wtNoFF, err := Create(repo, "jam_01NOFF001", "")
	if err != nil {
		t.Fatalf("Create no-ff wt failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtNoFF.WtPath, "noff.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write noff.txt: %v", err)
	}
	res, err := MergeWithOptions(ctx, wtNoFF, MergeOptions{Strategy: "merge", CommitMessage: "merge: custom no-ff"})
	if err != nil {
		t.Fatalf("MergeWithOptions(merge) failed: %v", err)
	}
	if res.CommitSHA == "" || res.Strategy != "merge" {
		t.Fatalf("unexpected MergeResult: %+v", res)
	}
	parents := strings.Fields(mustGit(t, repo, "rev-list", "--parents", "-n", "1", res.CommitSHA))
	if len(parents) != 3 {
		t.Fatalf("expected --no-ff merge commit with 2 parents (3 hashes total), got %v", parents)
	}
	msg := mustGit(t, repo, "log", "-1", "--pretty=%s", res.CommitSHA)
	if msg != "merge: custom no-ff" {
		t.Fatalf("expected custom merge message, got %q", msg)
	}
}

func TestCreateSystemDriveFreeSpaceGuard(t *testing.T) {
	repo := initTestRepo(t)

	origFn := diskFreeSpaceFn
	diskFreeSpaceFn = func(path string) (uint64, error) {
		return 10 * 1024 * 1024 * 1024, nil // Simulate 10 GiB free (< 50 GiB)
	}
	defer func() {
		diskFreeSpaceFn = origFn
	}()

	// Target a path on C: (TempDir on Windows is under C:\Users\...)
	wtBase := filepath.Join(t.TempDir(), "wt-guard")
	if !strings.EqualFold(filepath.VolumeName(wtBase), "C:") {
		t.Skipf("temp dir not on C: (%s), skipping C: guard check", wtBase)
	}
	_, err := Create(repo, "jam_01DISKGUARD", wtBase)
	if err == nil {
		t.Fatalf("expected Create to fail when C: free space is below 50 GiB")
	}
	if !strings.Contains(err.Error(), "50 GiB") {
		t.Fatalf("expected error to mention 50 GiB guard, got: %v", err)
	}
}

func TestDiffRealConflictPrecheck(t *testing.T) {
	repo := initTestRepo(t)

	wt, err := Create(repo, "jam_01CONFLICTPRECHECK", "")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	defer func() { _ = Discard(wt) }()

	// 1. Clean edit on a different file => no conflicts.
	if err := os.WriteFile(filepath.Join(wt.WtPath, "unrelated.txt"), []byte("ok\n"), 0o644); err != nil {
		t.Fatalf("write unrelated.txt: %v", err)
	}
	diffClean, err := Diff(wt, false)
	if err != nil {
		t.Fatalf("Diff (clean) failed: %v", err)
	}
	if diffClean.HasConflicts || len(diffClean.ConflictFiles) != 0 {
		t.Fatalf("expected no conflicts, got HasConflicts=%v ConflictFiles=%v", diffClean.HasConflicts, diffClean.ConflictFiles)
	}

	// 2. Main repo advances on app.txt and adds both.txt; worktree has uncommitted conflicting edit + untracked both.txt.
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("main-line1\nline2\n"), 0o644); err != nil {
		t.Fatalf("write main app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "both.txt"), []byte("from-main\n"), 0o644); err != nil {
		t.Fatalf("write main both.txt: %v", err)
	}
	mustGit(t, repo, "add", "app.txt", "both.txt")
	mustGit(t, repo, "commit", "-m", "main conflicting changes")

	if err := os.WriteFile(filepath.Join(wt.WtPath, "app.txt"), []byte("wt-line1\nline2\n"), 0o644); err != nil {
		t.Fatalf("write wt app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wt.WtPath, "both.txt"), []byte("from-wt\n"), 0o644); err != nil {
		t.Fatalf("write wt both.txt: %v", err)
	}

	wtHeadBefore := mustGit(t, wt.WtPath, "rev-parse", "HEAD")
	diffUncommitted, err := Diff(wt, false)
	if err != nil {
		t.Fatalf("Diff (uncommitted conflict) failed: %v", err)
	}
	if !diffUncommitted.HasConflicts {
		t.Fatalf("expected HasConflicts=true for uncommitted worktree conflicts")
	}
	if !slices.Contains(diffUncommitted.ConflictFiles, "app.txt") || !slices.Contains(diffUncommitted.ConflictFiles, "both.txt") {
		t.Fatalf("expected ConflictFiles to contain app.txt and both.txt, got %v", diffUncommitted.ConflictFiles)
	}
	// Precheck must NOT mutate worktree HEAD or main repo status.
	if wtHeadAfter := mustGit(t, wt.WtPath, "rev-parse", "HEAD"); wtHeadAfter != wtHeadBefore {
		t.Fatalf("Diff conflict precheck mutated worktree HEAD: %s -> %s", wtHeadBefore, wtHeadAfter)
	}
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("Diff conflict precheck dirtied main repo: %q", st)
	}

	// 3. Committed branch-to-branch conflict detection.
	mustGit(t, wt.WtPath, "add", "-A")
	mustGit(t, wt.WtPath, "commit", "-m", "wt conflicting commit")
	diffCommitted, err := Diff(wt, false)
	if err != nil {
		t.Fatalf("Diff (committed conflict) failed: %v", err)
	}
	if !diffCommitted.HasConflicts {
		t.Fatalf("expected HasConflicts=true for committed branch conflict")
	}
	if !slices.Contains(diffCommitted.ConflictFiles, "app.txt") || !slices.Contains(diffCommitted.ConflictFiles, "both.txt") {
		t.Fatalf("expected ConflictFiles to contain app.txt and both.txt, got %v", diffCommitted.ConflictFiles)
	}
}

func TestMergeWithoutGitIdentityAndConflictRollbackCleanliness(t *testing.T) {
	// Isolate from host global/system git config so user.name and user.email are genuinely unset.
	emptyCfg := filepath.Join(t.TempDir(), "empty.gitconfig")
	if err := os.WriteFile(emptyCfg, []byte(""), 0o644); err != nil {
		t.Fatalf("write empty gitconfig: %v", err)
	}
	t.Setenv("GIT_CONFIG_GLOBAL", emptyCfg)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")

	repo := filepath.Join(t.TempDir(), "repo-no-id")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatalf("mkdir repo: %v", err)
	}
	mustGit(t, repo, "init")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatalf("write app.txt: %v", err)
	}
	mustGit(t, repo, "add", "app.txt")
	mustGit(t, repo, "-c", "user.name=Init", "-c", "user.email=init@local", "commit", "-m", "init")

	// Confirm user.name / user.email are unset in this repo.
	if res := runGit(repo, "config", "--get", "user.name"); res.code == 0 && strings.TrimSpace(res.stdout) != "" {
		t.Fatalf("expected unset user.name in isolated test env, got %q", res.stdout)
	}

	// 1. Clean merge (--no-ff) must succeed with fallback identity.
	wtMerge, err := Create(repo, "jam_01NOIDMERGE", "")
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtMerge.WtPath, "feature.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatalf("write feature.txt: %v", err)
	}
	resMerge, err := MergeWithOptions(context.Background(), wtMerge, MergeOptions{Strategy: "merge", CommitMessage: "feat: fallback id"})
	if err != nil {
		t.Fatalf("MergeWithOptions(merge) without git identity failed: %v", err)
	}
	author := mustGit(t, repo, "log", "-1", "--pretty=%an <%ae>", resMerge.CommitSHA)
	if author != "Agy Captain <captain@local>" {
		t.Fatalf("unexpected fallback author: %q", author)
	}

	// 2. Clean squash merge must also succeed with fallback identity.
	wtSquash, err := Create(repo, "jam_01NOIDSQUASH", "")
	if err != nil {
		t.Fatalf("Create squash wt failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(wtSquash.WtPath, "squash.txt"), []byte("sq\n"), 0o644); err != nil {
		t.Fatalf("write squash.txt: %v", err)
	}
	if _, err := MergeWithOptions(context.Background(), wtSquash, MergeOptions{Strategy: "squash", CommitMessage: "feat: squash fallback id"}); err != nil {
		t.Fatalf("MergeWithOptions(squash) without git identity failed: %v", err)
	}

	// 3. Conflict rollback must soft-reset the auto-commit in the worktree so worktree history stays clean.
	wtConflict, err := Create(repo, "jam_01ROLLBACKCLEAN", "")
	if err != nil {
		t.Fatalf("Create conflict wt failed: %v", err)
	}
	defer func() { _ = Discard(wtConflict) }()

	wtHeadBefore := mustGit(t, wtConflict.WtPath, "rev-parse", "HEAD")

	// Conflicting edit on main repo
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("main-conflict\n"), 0o644); err != nil {
		t.Fatalf("write main app.txt: %v", err)
	}
	mustGit(t, repo, "add", "app.txt")
	mustGit(t, repo, "-c", "user.name=Init", "-c", "user.email=init@local", "commit", "-m", "main conflict")

	// Uncommitted conflicting edit in worktree
	if err := os.WriteFile(filepath.Join(wtConflict.WtPath, "app.txt"), []byte("wt-conflict\n"), 0o644); err != nil {
		t.Fatalf("write wt app.txt: %v", err)
	}

	_, err = MergeWithOptions(context.Background(), wtConflict, MergeOptions{Strategy: "merge"})
	var conflictErr *MergeConflictError
	if !errors.As(err, &conflictErr) {
		t.Fatalf("expected *MergeConflictError, got %v", err)
	}

	// Worktree HEAD MUST be restored to wtHeadBefore (no lingering auto-commit!).
	wtHeadAfter := mustGit(t, wtConflict.WtPath, "rev-parse", "HEAD")
	if wtHeadAfter != wtHeadBefore {
		t.Fatalf("worktree history polluted after conflict rollback: HEAD before=%s after=%s", wtHeadBefore, wtHeadAfter)
	}
	// Worktree changes MUST still be preserved on disk.
	wtBody, err := os.ReadFile(filepath.Join(wtConflict.WtPath, "app.txt"))
	if err != nil || strings.ReplaceAll(string(wtBody), "\r\n", "\n") != "wt-conflict\n" {
		t.Fatalf("worktree changes lost after rollback: body=%q err=%v", string(wtBody), err)
	}
	// Main repo must remain completely clean.
	if st := mustGit(t, repo, "status", "--porcelain"); st != "" {
		t.Fatalf("main repo not clean after conflict rollback: %q", st)
	}
}

func TestBuildUntrackedFileDiffSizeCap(t *testing.T) {
	dir := t.TempDir()

	// Large text file (> 512 KiB) must be truncated instead of loaded into diff patch.
	largeTextPath := filepath.Join(dir, "huge.log")
	largePayload := bytes.Repeat([]byte("A"), int(maxUntrackedDiffBytes)+64*1024)
	if err := os.WriteFile(largeTextPath, largePayload, 0o644); err != nil {
		t.Fatalf("write huge.log: %v", err)
	}
	largeDiff, err := buildUntrackedFileDiff("huge.log", largeTextPath)
	if err != nil {
		t.Fatalf("buildUntrackedFileDiff(large) failed: %v", err)
	}
	if !largeDiff.Binary {
		t.Fatalf("expected Binary=true for oversized untracked file")
	}
	if !strings.Contains(largeDiff.Patch, "Diff truncated") || !strings.Contains(largeDiff.Patch, "512 KiB") {
		t.Fatalf("expected truncation marker in patch, got: %s", largeDiff.Patch)
	}
	if len(largeDiff.Patch) > 4096 {
		t.Fatalf("expected compact truncated patch, got len=%d", len(largeDiff.Patch))
	}

	// Small text file remains expanded normally.
	smallPath := filepath.Join(dir, "small.txt")
	if err := os.WriteFile(smallPath, []byte("hello\nworld\n"), 0o644); err != nil {
		t.Fatalf("write small.txt: %v", err)
	}
	smallDiff, err := buildUntrackedFileDiff("small.txt", smallPath)
	if err != nil {
		t.Fatalf("buildUntrackedFileDiff(small) failed: %v", err)
	}
	if smallDiff.Binary || smallDiff.Additions != 2 {
		t.Fatalf("unexpected small diff: %+v", smallDiff)
	}
}

func TestCreateUniqueBranchDoesNotDeleteExistingBranch(t *testing.T) {
	repo := initTestRepo(t)
	jamID := "jam_01COLLISIONTEST123456"
	expectedBaseBranch := "captain/" + deriveShortID(jamID, 12)

	// Pre-create a branch with the exact same name and a unique commit on it.
	mustGit(t, repo, "branch", expectedBaseBranch)
	existingSHA := mustGit(t, repo, "rev-parse", expectedBaseBranch)

	wt, err := Create(repo, jamID, "")
	if err != nil {
		t.Fatalf("Create failed on colliding branch name: %v", err)
	}
	defer func() { _ = Discard(wt) }()

	if wt.Branch == expectedBaseBranch {
		t.Fatalf("expected Create to pick a unique branch suffix instead of overwriting %s", expectedBaseBranch)
	}
	if !strings.HasPrefix(wt.Branch, expectedBaseBranch+"-") {
		t.Fatalf("expected branch %q to start with %q-", wt.Branch, expectedBaseBranch)
	}

	// Verify the pre-existing branch was NOT deleted.
	afterSHA := mustGit(t, repo, "rev-parse", "--verify", "refs/heads/"+expectedBaseBranch)
	if afterSHA != existingSHA {
		t.Fatalf("existing branch %s was altered or deleted: before=%s after=%s", expectedBaseBranch, existingSHA, afterSHA)
	}
}

func TestParseDiffHeaderPathsWithSpacesAndRepoLocksCleanup(t *testing.T) {
	cases := []struct {
		line    string
		wantOld string
		wantNew string
	}{
		{
			line:    `diff --git a/docs/my file.txt b/docs/my file.txt`,
			wantOld: "docs/my file.txt",
			wantNew: "docs/my file.txt",
		},
		{
			line:    `diff --git a/dir/a b/nested file.go b/dir/a b/nested file.go`,
			wantOld: "dir/a b/nested file.go",
			wantNew: "dir/a b/nested file.go",
		},
		{
			line:    `diff --git "a/dir/my \"quoted\" file.txt" "b/dir/my \"quoted\" file.txt"`,
			wantOld: `dir/my "quoted" file.txt`,
			wantNew: `dir/my "quoted" file.txt`,
		},
	}
	for _, tc := range cases {
		gotOld, gotNew := parseDiffHeaderPaths(tc.line)
		if gotOld != tc.wantOld || gotNew != tc.wantNew {
			t.Errorf("parseDiffHeaderPaths(%q) = (%q, %q), want (%q, %q)", tc.line, gotOld, gotNew, tc.wantOld, tc.wantNew)
		}
	}

	// End-to-end parseUnifiedDiff with spaced path + embedded " b/".
	diffSample := strings.Join([]string{
		`diff --git a/dir/a b/my file.txt b/dir/a b/my file.txt`,
		`index 1111111..2222222 100644`,
		`--- a/dir/a b/my file.txt`,
		`+++ b/dir/a b/my file.txt`,
		`@@ -1 +1 @@`,
		`-old`,
		`+new`,
	}, "\n")
	parsed := parseUnifiedDiff(diffSample)
	if len(parsed) != 1 || parsed[0].Path != "dir/a b/my file.txt" {
		t.Fatalf("parseUnifiedDiff failed on spaced path: %+v", parsed)
	}

	// Verify repoLocks entries are reclaimed when all lockers release.
	testKey := filepath.Join(t.TempDir(), "lock-cleanup-repo")
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			unlock := lockRepo(testKey)
			unlock()
			unlock() // idempotent double unlock must be safe
		}()
	}
	wg.Wait()

	normKey := strings.ToLower(filepath.Clean(testKey))
	repoLocksMu.Lock()
	_, stillPresent := repoLocks[normKey]
	repoLocksMu.Unlock()
	if stillPresent {
		t.Fatalf("expected repoLocks entry for %s to be reclaimed after all unlocks", normKey)
	}
}

func TestMergeReturnsErrNothingToMergeWhenClean(t *testing.T) {
	repo := initTestRepo(t)
	wtRoot := filepath.Join(t.TempDir(), "worktrees")
	wt, err := Create(repo, "jam_CLEAN_WT_01", wtRoot)
	if err != nil {
		t.Fatalf("Create failed: %v", err)
	}
	_, err = MergeWithOptions(context.Background(), wt, MergeOptions{Strategy: "merge"})
	if !errors.Is(err, ErrNothingToMerge) {
		t.Fatalf("expected ErrNothingToMerge for clean worktree with 0 ahead commits, got %v", err)
	}
}

func TestDiscardIfCleanAndRejectBaseDirInsideRepo(t *testing.T) {
	repo := initTestRepo(t)
	insideBase := filepath.Join(repo, "nested-wt")
	if _, err := Create(repo, "jam_INSIDE_BASE", insideBase); err == nil {
		t.Fatalf("expected Create inside repo to be rejected")
	}

	outsideBase := filepath.Join(t.TempDir(), "worktrees")
	wtClean, err := Create(repo, "jam_CLEAN_DISCARD", outsideBase)
	if err != nil {
		t.Fatalf("Create outside repo failed: %v", err)
	}
	if err := DiscardIfClean(wtClean); err != nil {
		t.Fatalf("expected DiscardIfClean on untouched worktree to succeed, got %v", err)
	}
	if _, err := os.Stat(wtClean.WtPath); !os.IsNotExist(err) {
		t.Fatalf("expected clean worktree dir to be removed, stat err=%v", err)
	}

	wtDirty, err := Create(repo, "jam_DIRTY_DISCARD", outsideBase)
	if err != nil {
		t.Fatalf("Create dirty failed: %v", err)
	}
	newFile := filepath.Join(wtDirty.WtPath, "late-edit.txt")
	if err := os.WriteFile(newFile, []byte("unmerged"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := DiscardIfClean(wtDirty); !errors.Is(err, ErrWorktreeNotClean) {
		t.Fatalf("expected ErrWorktreeNotClean when worktree has new file, got %v", err)
	}
	if _, err := os.Stat(newFile); err != nil {
		t.Fatalf("expected late-edit.txt to remain preserved after ErrWorktreeNotClean, err=%v", err)
	}

	// Detached HEAD clean worktree with ahead commit must ALSO be detected as ErrWorktreeNotClean.
	wtDetached, err := Create(repo, "jam_DETACHED_HEAD_COMMIT", outsideBase)
	if err != nil {
		t.Fatalf("Create detached test wt failed: %v", err)
	}
	if detRes := runGit(wtDetached.WtPath, "checkout", "--detach", "HEAD"); detRes.code != 0 {
		t.Fatalf("checkout --detach HEAD failed: %s", detRes.stderr)
	}
	detFile := filepath.Join(wtDetached.WtPath, "detached.txt")
	if err := os.WriteFile(detFile, []byte("detached commit"), 0o644); err != nil {
		t.Fatalf("WriteFile detached: %v", err)
	}
	if addRes := runGit(wtDetached.WtPath, "add", "detached.txt"); addRes.code != 0 {
		t.Fatalf("add detached.txt failed: %s", addRes.stderr)
	}
	if cRes := runGit(wtDetached.WtPath, "commit", "-m", "detached commit"); cRes.code != 0 {
		t.Fatalf("commit detached failed: %s", cRes.stderr)
	}
	if err := CheckClean(wtDetached); !errors.Is(err, ErrWorktreeNotClean) {
		t.Fatalf("expected CheckClean on detached HEAD ahead commit to return ErrWorktreeNotClean, got %v", err)
	}
	if err := DiscardIfClean(wtDetached); !errors.Is(err, ErrWorktreeNotClean) {
		t.Fatalf("expected DiscardIfClean on detached HEAD ahead commit to return ErrWorktreeNotClean, got %v", err)
	}
	if _, err := os.Stat(detFile); err != nil {
		t.Fatalf("expected detached commit file to remain preserved, err=%v", err)
	}
}

func TestMergeConditionalBranchDeleteRefusesMovedBranchWhenDirMissing(t *testing.T) {
	// Does NOT call worktree.Create so it runs deterministically even when host C: < 50 GiB.
	repo := initTestRepo(t)
	if strat, err := ValidateMergeStrategy(""); err != nil || strat != "merge" {
		t.Fatalf("expected default strategy=merge, got %q err=%v", strat, err)
	}
	if _, err := ValidateMergeStrategy("rebase"); err == nil {
		t.Fatalf("expected invalid strategy rebase to error")
	}

	wtBase := t.TempDir()
	wtPath := filepath.Join(wtBase, "wt-moved")
	branch := "crew/test-moved-branch"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	if err := os.WriteFile(filepath.Join(wtPath, "feat.txt"), []byte("commit-1\n"), 0o644); err != nil {
		t.Fatalf("WriteFile commit-1: %v", err)
	}
	mustGit(t, wtPath, "add", "feat.txt")
	mustGit(t, wtPath, "commit", "-m", "commit 1")
	oldSHA := mustGit(t, repo, "rev-parse", "--verify", "refs/heads/"+branch)

	// Simulate branch advancing to a newer commit, while worktree directory is already gone.
	if err := os.WriteFile(filepath.Join(wtPath, "feat2.txt"), []byte("unmerged-commit-2\n"), 0o644); err != nil {
		t.Fatalf("WriteFile commit-2: %v", err)
	}
	mustGit(t, wtPath, "add", "feat2.txt")
	mustGit(t, wtPath, "commit", "-m", "commit 2")
	newSHA := mustGit(t, repo, "rev-parse", "--verify", "refs/heads/"+branch)
	if oldSHA == newSHA {
		t.Fatalf("expected commit 2 SHA to advance beyond oldSHA")
	}
	mustGit(t, repo, "worktree", "remove", "--force", wtPath)

	wtRec := &store.WorktreeRecord{
		ID:       "wt_moved_test",
		RepoRoot: repo,
		WtPath:   wtPath,
		Branch:   branch,
		Status:   "active",
	}

	// Conditional branch delete pinned to oldSHA MUST refuse to delete moved refs/heads/<branch>!
	if err := removeWorktreeAndConditionalBranch(wtRec, oldSHA); err == nil {
		t.Fatalf("expected removeWorktreeAndConditionalBranch(oldSHA) to fail when branch moved to %s", newSHA)
	}
	gotSHA := mustGit(t, repo, "rev-parse", "--verify", "refs/heads/"+branch)
	if gotSHA != newSHA {
		t.Fatalf("expected branch ref preserved at %s, got %s", newSHA, gotSHA)
	}

	// Clean conditional delete matching newSHA after merging MUST succeed.
	if _, err := MergeWithOptions(context.Background(), wtRec, MergeOptions{Strategy: "invalid-strat"}); err == nil {
		t.Fatalf("expected MergeWithOptions invalid strategy to fail")
	}
	res, err := MergeWithOptions(context.Background(), wtRec, MergeOptions{Strategy: "merge"})
	if err != nil {
		t.Fatalf("MergeWithOptions failed: %v", err)
	}
	if res.CommitSHA == "" || wtRec.Status != "merged" {
		t.Fatalf("unexpected MergeResult: %+v wt=%+v", res, wtRec)
	}
	if brRes := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); brRes.code == 0 {
		t.Fatalf("expected branch %s deleted only after verified merge", branch)
	}

	// Verify DiscardIfClean also removes clean worktree & branch via conditional update-ref -d.
	wtCleanPath := filepath.Join(wtBase, "wt-clean")
	cleanBranch := "crew/test-clean-discard"
	mustGit(t, repo, "worktree", "add", "-b", cleanBranch, wtCleanPath)
	cleanWt := &store.WorktreeRecord{
		ID:       "wt_clean_test",
		RepoRoot: repo,
		WtPath:   wtCleanPath,
		Branch:   cleanBranch,
		Status:   "active",
	}
	if err := DiscardIfClean(cleanWt); err != nil {
		t.Fatalf("DiscardIfClean failed: %v", err)
	}
	if cleanWt.Status != "discarded" {
		t.Fatalf("expected discarded status, got %q", cleanWt.Status)
	}
	if brRes := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+cleanBranch); brRes.code == 0 {
		t.Fatalf("expected clean branch %s removed", cleanBranch)
	}
}

func TestMergeNormalNonForcedRefusesUntrackedFileCreatedAfterCommit(t *testing.T) {
	repo := initTestRepo(t)
	wtBase := t.TempDir()
	wtPath := filepath.Join(wtBase, "wt-late-write")
	branch := "crew/test-late-write"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	if err := os.WriteFile(filepath.Join(wtPath, "feat.txt"), []byte("committed-change\n"), 0o644); err != nil {
		t.Fatalf("WriteFile feat.txt: %v", err)
	}
	mustGit(t, wtPath, "add", "feat.txt")
	mustGit(t, wtPath, "commit", "-m", "feat commit")

	wtRec := &store.WorktreeRecord{
		ID:       "wt_late_write",
		RepoRoot: repo,
		WtPath:   wtPath,
		Branch:   branch,
		Status:   "active",
	}

	lateFile := filepath.Join(wtPath, "external-editor-unsaved.txt")
	_, err := MergeWithOptions(context.Background(), wtRec, MergeOptions{
		Strategy: "squash",
		OnMergedCommit: func(commitSHA, branchHead string) error {
			// Simulate external editor writing an uncommitted file between commit creation and cleanup.
			return os.WriteFile(lateFile, []byte("keep-me\n"), 0o644)
		},
	})
	if err == nil {
		t.Fatalf("expected MergeWithOptions non-forced cleanup to fail when untracked file appeared after commit")
	}
	data, readErr := os.ReadFile(lateFile)
	if readErr != nil || string(data) != "keep-me\n" {
		t.Fatalf("expected late external file preserved intact, got data=%q err=%v", string(data), readErr)
	}
	if brRes := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); brRes.code != 0 {
		t.Fatalf("expected branch %s preserved when worktree cleanup was refused", branch)
	}
}

func TestDiscardRefusesLockedWorktreeAndRefLockError(t *testing.T) {
	repo := initTestRepo(t)
	wtBase := t.TempDir()
	wtPath := filepath.Join(wtBase, "wt-locked")
	branch := "crew/test-locked-discard"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	wtRec := &store.WorktreeRecord{
		ID:       "wt_locked_test",
		RepoRoot: repo,
		WtPath:   wtPath,
		Branch:   branch,
		Status:   "active",
	}

	// 1. Git locked worktree MUST cause Discard to fail WITHOUT deleting wtPath!
	mustGit(t, repo, "worktree", "lock", "--reason", "in-use-external", wtPath)
	if err := Discard(wtRec); err == nil {
		t.Fatalf("expected Discard to refuse locked Git worktree")
	}
	if _, statErr := os.Stat(wtPath); statErr != nil {
		t.Fatalf("expected locked worktree directory preserved when Git refused removal, err=%v", statErr)
	}
	if wtRec.Status != "active" {
		t.Fatalf("expected worktree status still active after failed Discard, got %q", wtRec.Status)
	}

	// 2. Unlock worktree, then lock refs/heads/<branch>.lock -> directory removed, branch delete fails, Discard MUST return error!
	mustGit(t, repo, "worktree", "unlock", wtPath)
	refLockPath := filepath.Join(repo, ".git", "refs", "heads", filepath.FromSlash(branch)+".lock")
	if err := os.MkdirAll(filepath.Dir(refLockPath), 0o755); err != nil {
		t.Fatalf("MkdirAll refLock: %v", err)
	}
	if err := os.WriteFile(refLockPath, []byte("locked"), 0o600); err != nil {
		t.Fatalf("WriteFile refLock: %v", err)
	}
	defer func() { _ = os.Remove(refLockPath) }()

	if err := Discard(wtRec); err == nil {
		t.Fatalf("expected Discard to fail when branch deletion fails on ref lock")
	}
	if !IsWorktreePartiallyRemoved(context.Background(), wtRec) {
		t.Fatalf("expected IsWorktreePartiallyRemoved=true when dir removed but branch remains")
	}
	if brRes := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); brRes.code != 0 {
		t.Fatalf("expected locked branch %s still present", branch)
	}
}

func TestVerifyPendingMergeCompletedRecoversSquashCommitWithoutPendingCommitSHA(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	baseRes := runGit(repo, "rev-parse", "--verify", "HEAD")
	if baseRes.code != 0 {
		t.Fatalf("rev-parse HEAD: %s", baseRes.stderr)
	}
	baseHead := strings.TrimSpace(baseRes.stdout)

	wtBase := t.TempDir()
	wtPath := filepath.Join(wtBase, "wt-squash-crash")
	branch := "crew/test-squash-crash"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	if err := os.WriteFile(filepath.Join(wtPath, "squash_feature.txt"), []byte("squash content\n"), 0o644); err != nil {
		t.Fatalf("write feature: %v", err)
	}
	mustGit(t, wtPath, "add", "squash_feature.txt")
	mustGit(t, wtPath, "commit", "-m", "squash branch commit")
	brRes := runGit(wtPath, "rev-parse", "--verify", "HEAD")
	if brRes.code != 0 {
		t.Fatalf("rev-parse branch: %s", brRes.stderr)
	}
	branchHead := strings.TrimSpace(brRes.stdout)

	// Unrelated branch commit on main MUST NOT satisfy VerifyPendingMergeCompleted.
	unrelatedRepo := initTestRepo(t)
	if err := os.WriteFile(filepath.Join(unrelatedRepo, "other.txt"), []byte("unrelated\n"), 0o644); err != nil {
		t.Fatalf("write unrelated: %v", err)
	}
	mustGit(t, unrelatedRepo, "add", "other.txt")
	mustGit(t, unrelatedRepo, "commit", "-m", "unrelated main advance")
	unrelatedHead := strings.TrimSpace(runGit(unrelatedRepo, "rev-parse", "--verify", "HEAD").stdout)
	_ = unrelatedHead

	// Perform squash merge commit on repo main WITHOUT recording PendingCommitSHA (crash before SaveWorktree).
	mustGit(t, repo, "merge", "--squash", branchHead)
	mustGit(t, repo, "commit", "-m", "Squashed feature")
	commitSHA := strings.TrimSpace(runGit(repo, "rev-parse", "--verify", "HEAD").stdout)

	wtRec := &store.WorktreeRecord{
		ID:                "wt_squash_crash",
		RepoRoot:          repo,
		WtPath:            wtPath,
		Branch:            branch,
		Status:            "active",
		PendingOp:         "merge",
		PendingStrategy:   "squash",
		PendingBaseHead:   baseHead,
		PendingBranchHead: branchHead,
		PendingCommitSHA:  "", // Intentionally missing!
	}

	completed, recoveredSHA, err := VerifyPendingMergeCompleted(ctx, wtRec)
	if err != nil || !completed {
		t.Fatalf("expected VerifyPendingMergeCompleted to recover squash commit without PendingCommitSHA, completed=%v sha=%q err=%v", completed, recoveredSHA, err)
	}
	if recoveredSHA != commitSHA {
		t.Fatalf("expected recovered commit SHA %s, got %s", commitSHA, recoveredSHA)
	}
	if _, statErr := os.Stat(wtPath); statErr == nil {
		t.Fatalf("expected worktree directory cleaned after squash recovery")
	}
	if brChk := runGit(repo, "show-ref", "--verify", "--quiet", "refs/heads/"+branch); brChk.code == 0 {
		t.Fatalf("expected branch %s deleted after squash recovery", branch)
	}

	// Negative check: unrelated commit on main MUST NOT falsely recover a squash without PendingCommitSHA.
	repoNeg := initTestRepo(t)
	negBase := strings.TrimSpace(runGit(repoNeg, "rev-parse", "--verify", "HEAD").stdout)
	wtNegPath := filepath.Join(t.TempDir(), "wt-squash-neg")
	negBranch := "crew/test-squash-neg"
	mustGit(t, repoNeg, "worktree", "add", "-b", negBranch, wtNegPath)
	if err := os.WriteFile(filepath.Join(wtNegPath, "feat.txt"), []byte("real feat\n"), 0o644); err != nil {
		t.Fatalf("write feat: %v", err)
	}
	mustGit(t, wtNegPath, "add", "feat.txt")
	mustGit(t, wtNegPath, "commit", "-m", "neg branch commit")
	negBrHead := strings.TrimSpace(runGit(wtNegPath, "rev-parse", "--verify", "HEAD").stdout)

	if err := os.WriteFile(filepath.Join(repoNeg, "unrelated.txt"), []byte("noise\n"), 0o644); err != nil {
		t.Fatalf("write unrelated: %v", err)
	}
	mustGit(t, repoNeg, "add", "unrelated.txt")
	mustGit(t, repoNeg, "commit", "-m", "unrelated advance")

	wtNeg := &store.WorktreeRecord{
		ID:                "wt_squash_neg",
		RepoRoot:          repoNeg,
		WtPath:            wtNegPath,
		Branch:            negBranch,
		Status:            "active",
		PendingOp:         "merge",
		PendingStrategy:   "squash",
		PendingBaseHead:   negBase,
		PendingBranchHead: negBrHead,
	}
	compNeg, _, errNeg := VerifyPendingMergeCompleted(ctx, wtNeg)
	if compNeg || errNeg != nil {
		t.Fatalf("expected unrelated commit NOT to match squash recovery, got completed=%v err=%v", compNeg, errNeg)
	}
}

func TestDiscardRefusesUnregisteredReplacementDir(t *testing.T) {
	repo := initTestRepo(t)
	wtBase := t.TempDir()
	wtPath := filepath.Join(wtBase, "wt-replaced")
	branch := "crew/test-replaced"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	// Remove real worktree cleanly via git so registration is gone, then create an unrelated user folder at WtPath.
	mustGit(t, repo, "worktree", "remove", "--force", wtPath)
	mustGit(t, repo, "worktree", "prune")
	if err := os.MkdirAll(wtPath, 0o755); err != nil {
		t.Fatalf("mkdir replacement: %v", err)
	}
	keepFile := filepath.Join(wtPath, "keep.txt")
	if err := os.WriteFile(keepFile, []byte("precious user file\n"), 0o644); err != nil {
		t.Fatalf("write keep.txt: %v", err)
	}

	wtRec := &store.WorktreeRecord{
		ID:       "wt_replaced",
		RepoRoot: repo,
		WtPath:   wtPath,
		Branch:   branch,
		Status:   "active",
	}
	if err := Discard(wtRec); err == nil {
		t.Fatalf("expected Discard to refuse deleting unregistered replacement dir at %s", wtPath)
	}
	data, err := os.ReadFile(keepFile)
	if err != nil || string(data) != "precious user file\n" {
		t.Fatalf("expected replacement dir and keep.txt completely preserved, err=%v data=%q", err, string(data))
	}

	// Verify orphaned worktree dir whose .git file genuinely points into <repo>/.git/worktrees/* CAN still be cleaned after prune.
	orphanPath := filepath.Join(wtBase, "wt-orphan")
	orphanBranch := "crew/test-orphan"
	mustGit(t, repo, "worktree", "add", "-b", orphanBranch, orphanPath)
	mustGit(t, repo, "worktree", "remove", "--force", orphanPath)
	mustGit(t, repo, "worktree", "prune")
	if err := os.MkdirAll(orphanPath, 0o755); err != nil {
		t.Fatalf("mkdir orphan: %v", err)
	}
	fakeGitDir := filepath.ToSlash(filepath.Join(repo, ".git", "worktrees", "wt-orphan"))
	if err := os.WriteFile(filepath.Join(orphanPath, ".git"), []byte("gitdir: "+fakeGitDir+"\n"), 0o644); err != nil {
		t.Fatalf("write orphan .git file: %v", err)
	}
	orphanRec := &store.WorktreeRecord{
		ID:       "wt_orphan",
		RepoRoot: repo,
		WtPath:   orphanPath,
		Branch:   orphanBranch,
		Status:   "active",
	}
	if err := Discard(orphanRec); err != nil {
		t.Fatalf("expected owned pruned worktree dir cleanup to succeed, got %v", err)
	}
	if _, err := os.Stat(orphanPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected owned pruned dir deleted, statErr=%v", err)
	}
}

func TestCountUnmergedCommitsDetachedHeadAhead(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	wtPath := filepath.Join(t.TempDir(), "wt-detached")
	branch := "crew/detached-head"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	// Switch worktree to detached HEAD and create 2 commits while recorded branch stays even with main HEAD!
	mustGit(t, wtPath, "checkout", "--detach", "HEAD")
	for i := 1; i <= 2; i++ {
		fname := fmt.Sprintf("det_%d.txt", i)
		if err := os.WriteFile(filepath.Join(wtPath, fname), []byte("detached commit\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", fname, err)
		}
		mustGit(t, wtPath, "add", fname)
		mustGit(t, wtPath, "commit", "-m", fmt.Sprintf("detached %d", i))
	}

	wtRec := &store.WorktreeRecord{
		ID:       "wt_detached",
		RepoRoot: repo,
		WtPath:   wtPath,
		Branch:   branch,
		Status:   "active",
	}
	cnt, err := CountUnmergedCommits(ctx, wtRec)
	if err != nil {
		t.Fatalf("CountUnmergedCommits failed: %v", err)
	}
	if cnt != 2 {
		t.Fatalf("expected CountUnmergedCommits=2 for detached HEAD ahead of main, got %d", cnt)
	}
}

func TestVerifyPendingMergeCompletedRecoversPreparedSquashStaging(t *testing.T) {
	ctx := context.Background()
	repo := initTestRepo(t)
	baseHead := strings.TrimSpace(runGit(repo, "rev-parse", "--verify", "HEAD").stdout)
	wtPath := filepath.Join(t.TempDir(), "wt-prepared-squash")
	branch := "crew/prepared-squash"
	mustGit(t, repo, "worktree", "add", "-b", branch, wtPath)

	if err := os.WriteFile(filepath.Join(wtPath, "squash_staged.txt"), []byte("staged feature\n"), 0o644); err != nil {
		t.Fatalf("write feature: %v", err)
	}
	mustGit(t, wtPath, "add", "squash_staged.txt")
	mustGit(t, wtPath, "commit", "-m", "squash staged commit")
	branchHead := strings.TrimSpace(runGit(wtPath, "rev-parse", "--verify", "HEAD").stdout)

	// Simulate crash right after `git merge --squash` staged index + SQUASH_MSG, before `git commit` ran!
	mustGit(t, repo, "merge", "--squash", branchHead)
	wtRec := &store.WorktreeRecord{
		ID:                "wt_prep_squash",
		RepoRoot:          repo,
		WtPath:            wtPath,
		Branch:            branch,
		Status:            "active",
		PendingOp:         "merge",
		PendingStrategy:   "squash",
		PendingBaseHead:   baseHead,
		PendingBranchHead: branchHead,
	}

	completed, _, err := VerifyPendingMergeCompleted(ctx, wtRec)
	if err != nil || completed {
		t.Fatalf("expected prepared squash reset to yield completed=false err=nil, got completed=%v err=%v", completed, err)
	}
	if st := strings.TrimSpace(runGit(repo, "status", "--porcelain").stdout); st != "" {
		t.Fatalf("expected main repo index/workdir clean after resetting interrupted squash staging, got %q", st)
	}
	if _, sqErr := os.Stat(filepath.Join(repo, ".git", "SQUASH_MSG")); !errors.Is(sqErr, os.ErrNotExist) {
		t.Fatalf("expected SQUASH_MSG cleaned, err=%v", sqErr)
	}

	// Retry MergeWithOptions MUST now succeed cleanly!
	res, mergeErr := MergeWithOptions(ctx, wtRec, MergeOptions{Strategy: "squash", CommitMessage: "Squash retry ok"})
	if mergeErr != nil || res == nil || res.CommitSHA == "" {
		t.Fatalf("expected MergeWithOptions to succeed after prepared squash cleanup, res=%+v err=%v", res, mergeErr)
	}

	// Negative case: if main ALSO has an unrelated dirty file alongside interrupted squash, MUST NOT wipe user file!
	repoMix := initTestRepo(t)
	mixBase := strings.TrimSpace(runGit(repoMix, "rev-parse", "--verify", "HEAD").stdout)
	wtMixPath := filepath.Join(t.TempDir(), "wt-mix-squash")
	mixBranch := "crew/mix-squash"
	mustGit(t, repoMix, "worktree", "add", "-b", mixBranch, wtMixPath)
	if err := os.WriteFile(filepath.Join(wtMixPath, "mix_feat.txt"), []byte("feat\n"), 0o644); err != nil {
		t.Fatalf("write mix feat: %v", err)
	}
	mustGit(t, wtMixPath, "add", "mix_feat.txt")
	mustGit(t, wtMixPath, "commit", "-m", "mix feat")
	mixBrHead := strings.TrimSpace(runGit(wtMixPath, "rev-parse", "--verify", "HEAD").stdout)
	mustGit(t, repoMix, "merge", "--squash", mixBrHead)
	unrelatedPath := filepath.Join(repoMix, "user_untracked.txt")
	if err := os.WriteFile(unrelatedPath, []byte("do not touch\n"), 0o644); err != nil {
		t.Fatalf("write unrelated: %v", err)
	}
	wtMix := &store.WorktreeRecord{
		ID:                "wt_mix_squash",
		RepoRoot:          repoMix,
		WtPath:            wtMixPath,
		Branch:            mixBranch,
		Status:            "active",
		PendingOp:         "merge",
		PendingStrategy:   "squash",
		PendingBaseHead:   mixBase,
		PendingBranchHead: mixBrHead,
	}
	compMix, _, errMix := VerifyPendingMergeCompleted(ctx, wtMix)
	if errMix != nil || compMix {
		t.Fatalf("expected mixed dirtiness left intact without error, got completed=%v err=%v", compMix, errMix)
	}
	if _, uErr := os.Stat(unrelatedPath); uErr != nil {
		t.Fatalf("expected unrelated user file preserved, err=%v", uErr)
	}
	if st := strings.TrimSpace(runGit(repoMix, "status", "--porcelain").stdout); !strings.Contains(st, "mix_feat.txt") || !strings.Contains(st, "user_untracked.txt") {
		t.Fatalf("expected mixed index/untracked state untouched, got %q", st)
	}
}

func TestDiffAndDiscardSerializedByRepoLock(t *testing.T) {
	repo := initTestRepo(t)
	wt, err := Create(repo, "jam_diff_discard", "")
	if err != nil {
		t.Fatalf("Create worktree: %v", err)
	}
	for i := 0; i < 6; i++ {
		name := fmt.Sprintf("dirty_%d.txt", i)
		if err := os.WriteFile(filepath.Join(wt.WtPath, name), []byte("dirty content\n"), 0o644); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}

	var stop atomic.Bool
	var wg sync.WaitGroup
	firstDiffReady := make(chan struct{})
	var readyOnce sync.Once
	for g := 0; g < 3; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				d, dErr := Diff(wt, false)
				readyOnce.Do(func() { close(firstDiffReady) })
				if dErr != nil {
					t.Errorf("concurrent Diff returned error during Discard race: %v", dErr)
					return
				}
				if d == nil {
					t.Errorf("concurrent Diff returned nil without error")
					return
				}
			}
		}()
	}

	<-firstDiffReady
	discardErr := Discard(wt)
	stop.Store(true)
	wg.Wait()

	if discardErr != nil {
		t.Fatalf("expected Discard serialized with concurrent Diff without Permission denied, got: %v", discardErr)
	}
	if _, statErr := os.Stat(wt.WtPath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("expected wtPath removed after Discard, statErr=%v", statErr)
	}
}

func TestChangedFileCountMatchesDiffWithoutMergeTree(t *testing.T) {
	if _, err := ChangedFileCount(nil); err == nil {
		t.Fatalf("expected error for nil worktree")
	}

	repo := initTestRepo(t)
	if err := os.WriteFile(filepath.Join(repo, "keep_modify.txt"), []byte("v1\n"), 0o644); err != nil {
		t.Fatalf("write keep_modify: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "old_name.txt"), []byte("rename me content line 1\nline 2\nline 3\n"), 0o644); err != nil {
		t.Fatalf("write old_name: %v", err)
	}
	mustGit(t, repo, "add", ".")
	mustGit(t, repo, "commit", "-m", "seed files")

	wt, err := Create(repo, "jam_count_test", "")
	if err != nil {
		t.Fatalf("Create worktree: %v", err)
	}
	defer func() { _ = Discard(wt) }()

	// Clean worktree has 0 changed files.
	cnt0, err := ChangedFileCount(wt)
	if err != nil || cnt0 != 0 {
		t.Fatalf("expected 0 changed files on clean wt, got cnt=%d err=%v", cnt0, err)
	}

	// Modify 1 file, commit a rename, and add 1 untracked file (3 changed files total).
	if err := os.WriteFile(filepath.Join(wt.WtPath, "keep_modify.txt"), []byte("v2\n"), 0o644); err != nil {
		t.Fatalf("modify file: %v", err)
	}
	mustGit(t, wt.WtPath, "mv", "old_name.txt", "new_name.txt")
	mustGit(t, wt.WtPath, "commit", "-m", "rename file")
	if err := os.WriteFile(filepath.Join(wt.WtPath, "untracked_extra.txt"), []byte("new\n"), 0o644); err != nil {
		t.Fatalf("write untracked: %v", err)
	}

	diff, err := Diff(wt, false)
	if err != nil {
		t.Fatalf("Diff: %v", err)
	}
	cnt, err := ChangedFileCount(wt)
	if err != nil {
		t.Fatalf("ChangedFileCount: %v", err)
	}
	if cnt != len(diff.Files) || cnt != 3 {
		t.Fatalf("ChangedFileCount=%d, want len(diff.Files)=%d (expected 3)", cnt, len(diff.Files))
	}

	// Missing WtPath returns (0, nil), matching Diff behavior.
	missing := *wt
	missing.WtPath = filepath.Join(t.TempDir(), "does-not-exist")
	cntMissing, err := ChangedFileCount(&missing)
	if err != nil || cntMissing != 0 {
		t.Fatalf("expected (0, nil) for missing WtPath, got (%d, %v)", cntMissing, err)
	}
}
