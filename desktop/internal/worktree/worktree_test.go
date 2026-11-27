package worktree

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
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
