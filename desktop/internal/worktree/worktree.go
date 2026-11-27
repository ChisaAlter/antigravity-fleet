package worktree

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"agy-captain-desktop/internal/store"
)

const (
	ulidAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

	// MinSystemDriveFreeBytes enforces a 50 GiB minimum free-space guard on the system drive (C:)
	// before creating a new Git worktree.
	MinSystemDriveFreeBytes uint64 = 50 * 1024 * 1024 * 1024

	// maxUntrackedDiffBytes caps untracked file reads during diff generation to prevent OOM.
	maxUntrackedDiffBytes int64 = 512 * 1024

	defaultGitAuthorName  = "Agy Captain"
	defaultGitAuthorEmail = "captain@local"
)

type repoLockEntry struct {
	mu   sync.Mutex
	refs int
}

var (
	repoLocksMu sync.Mutex
	repoLocks   = map[string]*repoLockEntry{}

	// diskFreeSpaceFn is overridable in tests to verify the 50 GiB system-drive guard.
	diskFreeSpaceFn = getDiskFreeSpaceBytes
)

// RepoInfo summarizes Git metadata for a local directory.
type RepoInfo struct {
	IsGit      bool   `json:"isGit"`
	RepoRoot   string `json:"repoRoot,omitempty"`
	Branch     string `json:"branch,omitempty"`
	DirtyCount int    `json:"dirtyCount"`
}

// DirtyStatus reports uncommitted changes and untracked files in a worktree or repository.
type DirtyStatus struct {
	Modified  int      `json:"modified"`
	Untracked int      `json:"untracked"`
	Total     int      `json:"total"`
	Files     []string `json:"files"`
}

// RepoDiff describes uncommitted changes (staged + unstaged + untracked) in any local Git repo,
// even when no worktree is attached.
type RepoDiff struct {
	RepoRoot         string                   `json:"repoRoot"`
	Branch           string                   `json:"branch"`
	BaseRef          string                   `json:"baseRef"`
	IgnoreWhitespace bool                     `json:"ignoreWhitespace"`
	Files            []store.WorktreeDiffFile `json:"files"`
	TotalAdditions   int                      `json:"totalAdditions"`
	TotalDeletions   int                      `json:"totalDeletions"`
	UnifiedDiff      string                   `json:"unifiedDiff"`
	GeneratedAt      string                   `json:"generatedAt"`
}

// MergeOptions configures worktree merge execution.
type MergeOptions struct {
	Strategy      string // "merge" (git merge --no-ff, default) or "squash" (git merge --squash)
	CommitMessage string
}

// MergeResult summarizes a completed worktree merge.
type MergeResult struct {
	CommitSHA     string   `json:"commitSha"`
	Strategy      string   `json:"strategy"`
	ConflictFiles []string `json:"conflictFiles,omitempty"`
}

// MergeConflictError is returned when a worktree merge hits conflicts and has been cleanly
// rolled back with `git reset --merge`.
type MergeConflictError struct {
	Branch        string   `json:"branch"`
	Strategy      string   `json:"strategy"`
	ConflictFiles []string `json:"conflictFiles"`
	Detail        string   `json:"detail,omitempty"`
}

func (e *MergeConflictError) Error() string {
	if e == nil {
		return ""
	}
	label := e.Branch
	if strings.EqualFold(e.Strategy, "squash") {
		label = "squash " + e.Branch
	}
	if len(e.ConflictFiles) > 0 {
		return fmt.Sprintf("合并冲突（%s），已执行 git reset --merge 恢复主仓库洁净；冲突文件：%s", label, strings.Join(e.ConflictFiles, ", "))
	}
	if e.Detail != "" {
		return fmt.Sprintf("合并冲突（%s），已执行 git reset --merge 恢复主仓库洁净：%s", label, e.Detail)
	}
	return fmt.Sprintf("合并冲突（%s），已执行 git reset --merge 恢复主仓库洁净", label)
}

func lockRepo(repoRoot string) func() {
	key := strings.ToLower(filepath.Clean(repoRoot))
	repoLocksMu.Lock()
	entry, ok := repoLocks[key]
	if !ok {
		entry = &repoLockEntry{}
		repoLocks[key] = entry
	}
	entry.refs++
	repoLocksMu.Unlock()

	entry.mu.Lock()
	var once sync.Once
	return func() {
		once.Do(func() {
			entry.mu.Unlock()
			repoLocksMu.Lock()
			entry.refs--
			if entry.refs <= 0 && repoLocks[key] == entry {
				delete(repoLocks, key)
			}
			repoLocksMu.Unlock()
		})
	}
}

type gitResult struct {
	code   int
	stdout string
	stderr string
}

func runGit(dir string, args ...string) gitResult {
	return runGitCtx(context.Background(), dir, args...)
}

func runGitCtx(ctx context.Context, dir string, args ...string) gitResult {
	return runGitWithEnvCtx(ctx, dir, nil, args...)
}

func runGitWithEnvCtx(ctx context.Context, dir string, extraEnv []string, args ...string) gitResult {
	if ctx == nil {
		ctx = context.Background()
	}
	fullArgs := append([]string{"-c", "core.longpaths=true", "-c", "core.quotepath=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	cmd.Dir = dir
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	applyHideWindow(cmd)

	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	err := cmd.Run()
	if err != nil {
		code := 1
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		}
		errStr := strings.TrimSpace(stderr.String())
		if errStr == "" {
			errStr = err.Error()
		}
		return gitResult{
			code:   code,
			stdout: stdout.String(),
			stderr: errStr,
		}
	}
	return gitResult{
		code:   0,
		stdout: stdout.String(),
		stderr: stderr.String(),
	}
}

// gitIdentityArgs returns fallback -c user.name / -c user.email flags when the
// repository has no effective Git author identity configured, preventing
// "Author identity unknown" failures during automated commits and merges.
func gitIdentityArgs(ctx context.Context, dir string) []string {
	var args []string
	nameRes := runGitCtx(ctx, dir, "config", "--get", "user.name")
	if nameRes.code != 0 || strings.TrimSpace(nameRes.stdout) == "" {
		args = append(args, "-c", "user.name="+defaultGitAuthorName)
	}
	emailRes := runGitCtx(ctx, dir, "config", "--get", "user.email")
	if emailRes.code != 0 || strings.TrimSpace(emailRes.stdout) == "" {
		args = append(args, "-c", "user.email="+defaultGitAuthorEmail)
	}
	return args
}

func checkDiskFreeGuard(targetPath string) error {
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		absTarget = filepath.Clean(targetPath)
	}
	vol := strings.ToUpper(strings.TrimSpace(filepath.VolumeName(absTarget)))
	sysDrive := strings.ToUpper(strings.TrimSpace(os.Getenv("SystemDrive")))
	if sysDrive == "" {
		sysDrive = "C:"
	}
	if vol != sysDrive && vol != "C:" {
		return nil
	}
	freeBytes, err := diskFreeSpaceFn(absTarget)
	if err != nil {
		// Do not hard-block if the OS query itself fails on an exotic filesystem.
		return nil
	}
	if freeBytes < MinSystemDriveFreeBytes {
		freeGiB := float64(freeBytes) / (1024 * 1024 * 1024)
		minGiB := float64(MinSystemDriveFreeBytes) / (1024 * 1024 * 1024)
		return fmt.Errorf("目标卷 %s 剩余空间仅 %.2f GiB，低于安全下限 %.0f GiB，已阻止创建 worktree（请释放空间或将 worktreeBaseDir 指向其他卷）",
			vol, freeGiB, minGiB)
	}
	return nil
}

// ResolveRepoRoot resolves the Git repository top-level root for dir.
func ResolveRepoRoot(dir string) (string, error) {
	return ResolveRepoRootCtx(context.Background(), dir)
}

// ResolveRepoRootCtx resolves the Git repository top-level root for dir with context cancellation.
func ResolveRepoRootCtx(ctx context.Context, dir string) (string, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return "", errors.New("工作区路径不能为空")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("解析工作区路径失败: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return "", fmt.Errorf("工作区目录不存在: %s", abs)
	}

	res := runGitCtx(ctx, abs, "rev-parse", "--show-toplevel")
	if res.code != 0 || strings.TrimSpace(res.stdout) == "" {
		return "", fmt.Errorf("当前目录不是有效的 Git 仓库: %s (%s)", abs, res.stderr)
	}
	root := filepath.FromSlash(strings.TrimSpace(res.stdout))
	resolved, err := filepath.Abs(root)
	if err != nil {
		return filepath.Clean(root), nil
	}
	return filepath.Clean(resolved), nil
}

// GetRepoInfo inspects any local directory and returns whether it is a Git repository,
// along with its root path, current branch, and dirty file count.
func GetRepoInfo(ctx context.Context, dir string) (*RepoInfo, error) {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return nil, errors.New("目录路径不能为空")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return nil, fmt.Errorf("解析目录路径失败: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("目录不存在: %s", abs)
	}

	rootRes := runGitCtx(ctx, abs, "rev-parse", "--show-toplevel")
	if rootRes.code != 0 || strings.TrimSpace(rootRes.stdout) == "" {
		return &RepoInfo{IsGit: false}, nil
	}
	repoRoot := filepath.FromSlash(strings.TrimSpace(rootRes.stdout))
	if absRoot, err := filepath.Abs(repoRoot); err == nil {
		repoRoot = filepath.Clean(absRoot)
	} else {
		repoRoot = filepath.Clean(repoRoot)
	}

	branch := ""
	branchRes := runGitCtx(ctx, repoRoot, "rev-parse", "--abbrev-ref", "HEAD")
	if branchRes.code == 0 && strings.TrimSpace(branchRes.stdout) != "" {
		branch = strings.TrimSpace(branchRes.stdout)
	} else {
		// Unborn repository (no commits yet): fall back to symbolic-ref HEAD.
		symRes := runGitCtx(ctx, repoRoot, "symbolic-ref", "--short", "HEAD")
		if symRes.code == 0 && strings.TrimSpace(symRes.stdout) != "" {
			branch = strings.TrimSpace(symRes.stdout)
		}
	}

	dirty, err := CheckDirty(ctx, repoRoot)
	dirtyCount := 0
	if err == nil && dirty != nil {
		dirtyCount = dirty.Total
	}

	return &RepoInfo{
		IsGit:      true,
		RepoRoot:   repoRoot,
		Branch:     branch,
		DirtyCount: dirtyCount,
	}, nil
}

// CheckDirty inspects wtPath (any Git worktree or repository directory) for uncommitted
// modifications (staged/unstaged) and untracked files, useful for pre-archive/pre-merge guards.
func CheckDirty(ctx context.Context, wtPath string) (*DirtyStatus, error) {
	trimmed := strings.TrimSpace(wtPath)
	if trimmed == "" {
		return nil, errors.New("路径不能为空")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return nil, fmt.Errorf("解析路径失败: %w", err)
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return nil, fmt.Errorf("目录不存在: %s", abs)
	}

	res := runGitCtx(ctx, abs, "status", "--porcelain", "-uall")
	if res.code != 0 {
		return nil, fmt.Errorf("检查 Git 脏状态失败: %s", res.stderr)
	}

	status := &DirtyStatus{
		Files: []string{},
	}
	for _, rawLine := range splitLines(res.stdout) {
		if len(rawLine) < 4 {
			continue
		}
		if strings.HasPrefix(rawLine, "?? ") {
			p := unquoteGitPath(strings.TrimSpace(rawLine[3:]))
			if p == "" {
				continue
			}
			status.Untracked++
			status.Files = append(status.Files, filepath.ToSlash(p))
			continue
		}
		if strings.HasPrefix(rawLine, "!! ") {
			continue
		}
		rawPath := strings.TrimSpace(rawLine[3:])
		if idx := strings.LastIndex(rawPath, " -> "); idx >= 0 {
			rawPath = strings.TrimSpace(rawPath[idx+4:])
		}
		p := unquoteGitPath(rawPath)
		if p == "" {
			continue
		}
		status.Modified++
		status.Files = append(status.Files, filepath.ToSlash(p))
	}
	status.Total = status.Modified + status.Untracked
	return status, nil
}

// GetRepoDiff computes live uncommitted changes (staged + unstaged + untracked)
// for any local Git repository, without requiring an isolated worktree.
func GetRepoDiff(ctx context.Context, repoPath string, ignoreWhitespace bool) (*RepoDiff, error) {
	repoRoot, err := ResolveRepoRootCtx(ctx, repoPath)
	if err != nil {
		return nil, err
	}

	branch := ""
	hasHead := false
	if headRes := runGitCtx(ctx, repoRoot, "rev-parse", "--verify", "HEAD"); headRes.code == 0 {
		hasHead = true
		if brRes := runGitCtx(ctx, repoRoot, "rev-parse", "--abbrev-ref", "HEAD"); brRes.code == 0 {
			branch = strings.TrimSpace(brRes.stdout)
		}
	} else if symRes := runGitCtx(ctx, repoRoot, "symbolic-ref", "--short", "HEAD"); symRes.code == 0 {
		branch = strings.TrimSpace(symRes.stdout)
	}

	baseRef := "HEAD"
	var trackedChunks []string
	var files []store.WorktreeDiffFile

	if hasHead {
		diffArgs := []string{"diff", "--no-color", "--find-renames"}
		if ignoreWhitespace {
			diffArgs = append(diffArgs, "-w")
		}
		diffArgs = append(diffArgs, "HEAD")
		diffRes := runGitCtx(ctx, repoRoot, diffArgs...)
		if diffRes.code != 0 {
			return nil, fmt.Errorf("计算仓库 diff 失败: %s", diffRes.stderr)
		}
		if strings.TrimSpace(diffRes.stdout) != "" {
			trackedChunks = append(trackedChunks, strings.TrimRight(diffRes.stdout, "\r\n"))
			files = append(files, parseUnifiedDiff(diffRes.stdout)...)
		}
	} else {
		baseRef = ""
		cachedArgs := []string{"diff", "--cached", "--no-color", "--find-renames"}
		if ignoreWhitespace {
			cachedArgs = append(cachedArgs, "-w")
		}
		cachedRes := runGitCtx(ctx, repoRoot, cachedArgs...)
		if cachedRes.code == 0 && strings.TrimSpace(cachedRes.stdout) != "" {
			trackedChunks = append(trackedChunks, strings.TrimRight(cachedRes.stdout, "\r\n"))
			files = append(files, parseUnifiedDiff(cachedRes.stdout)...)
		}
		workArgs := []string{"diff", "--no-color", "--find-renames"}
		if ignoreWhitespace {
			workArgs = append(workArgs, "-w")
		}
		workRes := runGitCtx(ctx, repoRoot, workArgs...)
		if workRes.code == 0 && strings.TrimSpace(workRes.stdout) != "" {
			trackedChunks = append(trackedChunks, strings.TrimRight(workRes.stdout, "\r\n"))
			files = append(files, parseUnifiedDiff(workRes.stdout)...)
		}
	}

	if files == nil {
		files = []store.WorktreeDiffFile{}
	}

	statusRes := runGitCtx(ctx, repoRoot, "status", "--porcelain", "-uall")
	var untrackedPatches []string
	if statusRes.code == 0 && statusRes.stdout != "" {
		for _, rawLine := range splitLines(statusRes.stdout) {
			if !strings.HasPrefix(rawLine, "?? ") {
				continue
			}
			relPath := unquoteGitPath(strings.TrimSpace(rawLine[3:]))
			if relPath == "" {
				continue
			}
			absFile := filepath.Join(repoRoot, filepath.FromSlash(relPath))
			info, statErr := os.Stat(absFile)
			if statErr != nil || info.IsDir() {
				continue
			}
			fileDiff, buildErr := buildUntrackedFileDiff(filepath.ToSlash(relPath), absFile)
			if buildErr != nil {
				continue
			}
			files = append(files, fileDiff)
			untrackedPatches = append(untrackedPatches, fileDiff.Patch)
		}
	}

	totalAdditions := 0
	totalDeletions := 0
	for _, f := range files {
		totalAdditions += f.Additions
		totalDeletions += f.Deletions
	}

	var unifiedParts []string
	unifiedParts = append(unifiedParts, trackedChunks...)
	for _, p := range untrackedPatches {
		if trimmed := strings.TrimRight(p, "\r\n"); trimmed != "" {
			unifiedParts = append(unifiedParts, trimmed)
		}
	}
	unifiedDiff := strings.Join(unifiedParts, "\n")
	if unifiedDiff != "" {
		unifiedDiff += "\n"
	}

	return &RepoDiff{
		RepoRoot:         repoRoot,
		Branch:           branch,
		BaseRef:          baseRef,
		IgnoreWhitespace: ignoreWhitespace,
		Files:            files,
		TotalAdditions:   totalAdditions,
		TotalDeletions:   totalDeletions,
		UnifiedDiff:      unifiedDiff,
		GeneratedAt:      time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// Create creates an isolated Git worktree and branch based on current HEAD.
func Create(repoRoot, jamID, baseDir string) (*store.WorktreeRecord, error) {
	resolvedRoot, err := ResolveRepoRoot(repoRoot)
	if err != nil {
		return nil, err
	}

	unlock := lockRepo(resolvedRoot)
	defer unlock()

	headRes := runGit(resolvedRoot, "rev-parse", "--verify", "HEAD")
	if headRes.code != 0 {
		return nil, fmt.Errorf("仓库尚无初始提交（HEAD 不存在），无法创建隔离 Worktree: %s", resolvedRoot)
	}
	baseCommit := strings.TrimSpace(headRes.stdout)

	branchRes := runGit(resolvedRoot, "rev-parse", "--abbrev-ref", "HEAD")
	baseBranch := "HEAD"
	if branchRes.code == 0 && strings.TrimSpace(branchRes.stdout) != "" {
		baseBranch = strings.TrimSpace(branchRes.stdout)
	}

	id := newWorktreeID()
	sid := deriveShortID(jamID, 12)
	branchSuffix := sid

	resolveWtPath := func(suffix string) (string, error) {
		if trimmedBase := strings.TrimSpace(baseDir); trimmedBase != "" {
			absBase, err := filepath.Abs(trimmedBase)
			if err != nil {
				return "", fmt.Errorf("解析 worktree 基目录失败: %w", err)
			}
			return filepath.Join(absBase, suffix), nil
		}
		return filepath.Join(resolvedRoot, ".worktrees", "captain-"+suffix), nil
	}

	_ = runGit(resolvedRoot, "worktree", "prune")

	// Never blindly delete an existing branch via `branch -D`; if the branch name
	// or target directory already exists, append a unique random suffix instead.
	branch := "captain/" + branchSuffix
	wtPath, err := resolveWtPath(branchSuffix)
	if err != nil {
		return nil, err
	}
	for attempt := 0; attempt < 8; attempt++ {
		refExists := runGit(resolvedRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+branch).code == 0
		_, pathErr := os.Stat(wtPath)
		pathExists := pathErr == nil
		if !refExists && !pathExists {
			break
		}
		var randTag string
		if attempt == 0 {
			randTag = deriveShortID(id, 4)
		} else {
			randTag = randomHex(4)
		}
		branchSuffix = sid + "-" + randTag
		branch = "captain/" + branchSuffix
		wtPath, err = resolveWtPath(branchSuffix)
		if err != nil {
			return nil, err
		}
	}

	if strings.TrimSpace(baseDir) == "" {
		_ = ensureGitExclude(resolvedRoot, ".worktrees/")
	}

	if err := checkDiskFreeGuard(wtPath); err != nil {
		return nil, err
	}

	if err := os.MkdirAll(filepath.Dir(wtPath), 0o755); err != nil {
		return nil, fmt.Errorf("创建 worktree 父目录失败: %w", err)
	}

	addRes := runGit(resolvedRoot, "worktree", "add", "-b", branch, wtPath, "HEAD")
	if addRes.code != 0 {
		msg := strings.TrimSpace(addRes.stderr)
		if msg == "" {
			msg = strings.TrimSpace(addRes.stdout)
		}
		return nil, fmt.Errorf("创建 Git worktree 失败: %s", msg)
	}

	return &store.WorktreeRecord{
		ID:         id,
		JamID:      jamID,
		RepoRoot:   resolvedRoot,
		WtPath:     wtPath,
		Branch:     branch,
		BaseBranch: baseBranch,
		BaseCommit: baseCommit,
		Status:     "active",
		CreatedAt:  time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// Diff computes all tracked and untracked changes in the worktree relative to BaseCommit.
func Diff(wt *store.WorktreeRecord, ignoreWhitespace bool) (*store.WorktreeDiff, error) {
	if wt == nil {
		return nil, errors.New("worktree 记录为空")
	}

	baseRef := strings.TrimSpace(wt.BaseCommit)
	if baseRef == "" {
		baseRef = "HEAD"
	}

	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	if _, err := os.Stat(wt.WtPath); err != nil {
		return &store.WorktreeDiff{
			WorktreeID:       wt.ID,
			JamID:            wt.JamID,
			Branch:           wt.Branch,
			BaseRef:          baseRef,
			IgnoreWhitespace: ignoreWhitespace,
			Files:            []store.WorktreeDiffFile{},
			GeneratedAt:      now,
		}, nil
	}

	diffArgs := []string{"diff", "--no-color", "--find-renames"}
	if ignoreWhitespace {
		diffArgs = append(diffArgs, "-w")
	}
	diffArgs = append(diffArgs, baseRef)

	diffRes := runGit(wt.WtPath, diffArgs...)
	if diffRes.code != 0 {
		return nil, fmt.Errorf("计算 worktree diff 失败: %s", diffRes.stderr)
	}
	trackedUnified := diffRes.stdout
	files := parseUnifiedDiff(trackedUnified)

	// Include untracked new files inside the worktree.
	statusRes := runGit(wt.WtPath, "status", "--porcelain", "-uall")
	var untrackedPatches []string
	if statusRes.code == 0 && statusRes.stdout != "" {
		for _, rawLine := range splitLines(statusRes.stdout) {
			if !strings.HasPrefix(rawLine, "?? ") {
				continue
			}
			relPath := unquoteGitPath(strings.TrimSpace(rawLine[3:]))
			if relPath == "" {
				continue
			}
			absFile := filepath.Join(wt.WtPath, filepath.FromSlash(relPath))
			info, err := os.Stat(absFile)
			if err != nil || info.IsDir() {
				continue
			}
			fileDiff, err := buildUntrackedFileDiff(filepath.ToSlash(relPath), absFile)
			if err != nil {
				continue
			}
			files = append(files, fileDiff)
			untrackedPatches = append(untrackedPatches, fileDiff.Patch)
		}
	}

	totalAdditions := 0
	totalDeletions := 0
	for _, f := range files {
		totalAdditions += f.Additions
		totalDeletions += f.Deletions
	}

	var unifiedParts []string
	if trimmed := strings.TrimRight(trackedUnified, "\r\n"); trimmed != "" {
		unifiedParts = append(unifiedParts, trimmed)
	}
	for _, p := range untrackedPatches {
		if trimmed := strings.TrimRight(p, "\r\n"); trimmed != "" {
			unifiedParts = append(unifiedParts, trimmed)
		}
	}
	unifiedDiff := strings.Join(unifiedParts, "\n")
	if unifiedDiff != "" {
		unifiedDiff += "\n"
	}

	hasConflicts, conflictFiles := detectMergeConflicts(context.Background(), wt, statusRes.stdout)

	return &store.WorktreeDiff{
		WorktreeID:       wt.ID,
		JamID:            wt.JamID,
		Branch:           wt.Branch,
		BaseRef:          baseRef,
		IgnoreWhitespace: ignoreWhitespace,
		Files:            files,
		TotalAdditions:   totalAdditions,
		TotalDeletions:   totalDeletions,
		UnifiedDiff:      unifiedDiff,
		HasConflicts:     hasConflicts,
		ConflictFiles:    conflictFiles,
		GeneratedAt:      now,
	}, nil
}

// detectMergeConflicts performs a real, non-destructive in-memory 3-way merge precheck
// between the main repository's current HEAD (or BaseBranch fallback) and the worktree's
// latest state (including uncommitted/untracked changes via a temporary GIT_INDEX_FILE).
func detectMergeConflicts(ctx context.Context, wt *store.WorktreeRecord, wtStatusStdout string) (bool, []string) {
	if wt == nil || strings.TrimSpace(wt.RepoRoot) == "" {
		return false, nil
	}
	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return false, nil
	}

	targetRef := ""
	if headRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "HEAD"); headRes.code == 0 {
		targetRef = strings.TrimSpace(headRes.stdout)
	} else if base := strings.TrimSpace(wt.BaseBranch); base != "" {
		if baseRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", base); baseRes.code == 0 {
			targetRef = strings.TrimSpace(baseRes.stdout)
		}
	}
	if targetRef == "" {
		return false, nil
	}

	theirRef := ""
	if strings.TrimSpace(wtStatusStdout) != "" && wt.WtPath != "" {
		if snapRef := createEphemeralWorktreeCommit(ctx, wt.WtPath); snapRef != "" {
			theirRef = snapRef
		}
	}
	if theirRef == "" {
		if br := strings.TrimSpace(wt.Branch); br != "" {
			if brRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", br); brRes.code == 0 {
				theirRef = strings.TrimSpace(brRes.stdout)
			}
		}
		if theirRef == "" && wt.WtPath != "" {
			if wtHead := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD"); wtHead.code == 0 {
				theirRef = strings.TrimSpace(wtHead.stdout)
			}
		}
	}
	if theirRef == "" || theirRef == targetRef {
		return false, nil
	}

	// Primary path (Git 2.38+): `git merge-tree --write-tree --no-messages --name-only`
	mtRes := runGitCtx(ctx, wt.RepoRoot, "merge-tree", "--write-tree", "--no-messages", "--name-only", targetRef, theirRef)
	if mtRes.code == 0 {
		return false, nil
	}
	if mtRes.code == 1 {
		conflicts := parseMergeTreeNameOnlyConflicts(mtRes.stdout)
		if len(conflicts) == 0 {
			// Fallback to default --write-tree format to extract stage lines.
			mtDetail := runGitCtx(ctx, wt.RepoRoot, "merge-tree", "--write-tree", "--no-messages", targetRef, theirRef)
			if mtDetail.code == 1 {
				conflicts = parseMergeTreeDetailedConflicts(mtDetail.stdout)
			}
		}
		return true, conflicts
	}

	// Legacy Git (< 2.38) fallback: 3-argument `git merge-tree <base> <target> <their>`.
	return detectMergeConflictsLegacy(ctx, wt.RepoRoot, targetRef, theirRef)
}

// createEphemeralWorktreeCommit builds a dangling commit object representing the current
// working tree (including modified, deleted, and untracked files) using an isolated
// temporary GIT_INDEX_FILE so neither the worktree index nor any branch ref is touched.
func createEphemeralWorktreeCommit(ctx context.Context, wtPath string) string {
	headRes := runGitCtx(ctx, wtPath, "rev-parse", "--verify", "HEAD")
	if headRes.code != 0 || strings.TrimSpace(headRes.stdout) == "" {
		return ""
	}
	wtHead := strings.TrimSpace(headRes.stdout)

	tmpFile, err := os.CreateTemp("", "agy-wt-idx-*")
	if err != nil {
		return ""
	}
	tmpIdx := tmpFile.Name()
	_ = tmpFile.Close()
	// Remove the empty placeholder file so git read-tree creates a valid index from scratch.
	_ = os.Remove(tmpIdx)
	defer func() {
		_ = os.Remove(tmpIdx)
		_ = os.Remove(tmpIdx + ".lock")
	}()

	idxEnv := []string{"GIT_INDEX_FILE=" + tmpIdx}
	if res := runGitWithEnvCtx(ctx, wtPath, idxEnv, "read-tree", wtHead); res.code != 0 {
		return ""
	}
	if res := runGitWithEnvCtx(ctx, wtPath, idxEnv, "add", "-A"); res.code != 0 {
		return ""
	}
	treeRes := runGitWithEnvCtx(ctx, wtPath, idxEnv, "write-tree")
	if treeRes.code != 0 || strings.TrimSpace(treeRes.stdout) == "" {
		return ""
	}
	treeSHA := strings.TrimSpace(treeRes.stdout)

	commitEnv := []string{
		"GIT_AUTHOR_NAME=" + defaultGitAuthorName,
		"GIT_AUTHOR_EMAIL=" + defaultGitAuthorEmail,
		"GIT_COMMITTER_NAME=" + defaultGitAuthorName,
		"GIT_COMMITTER_EMAIL=" + defaultGitAuthorEmail,
	}
	ciRes := runGitWithEnvCtx(ctx, wtPath, commitEnv, "commit-tree", treeSHA, "-p", wtHead, "-m", "agy-conflict-precheck")
	if ciRes.code != 0 || strings.TrimSpace(ciRes.stdout) == "" {
		return ""
	}
	return strings.TrimSpace(ciRes.stdout)
}

func parseMergeTreeNameOnlyConflicts(stdout string) []string {
	lines := splitLines(stdout)
	if len(lines) <= 1 {
		return nil
	}
	seen := map[string]struct{}{}
	var out []string
	// Line 0 is the merged tree OID; subsequent non-empty lines are conflicted paths.
	for _, raw := range lines[1:] {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		p := filepath.ToSlash(strings.TrimSpace(unquoteGitPath(line)))
		if p == "" {
			continue
		}
		if _, ok := seen[p]; ok {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func parseMergeTreeDetailedConflicts(stdout string) []string {
	lines := splitLines(stdout)
	if len(lines) <= 1 {
		return nil
	}
	seen := map[string]struct{}{}
	var out []string
	for _, raw := range lines[1:] {
		tabIdx := strings.IndexByte(raw, '\t')
		if tabIdx < 0 {
			continue
		}
		p := filepath.ToSlash(strings.TrimSpace(unquoteGitPath(raw[tabIdx+1:])))
		if p == "" {
			continue
		}
		if _, ok := seen[p]; ok {
			continue
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

func detectMergeConflictsLegacy(ctx context.Context, repoRoot, targetRef, theirRef string) (bool, []string) {
	baseRes := runGitCtx(ctx, repoRoot, "merge-base", targetRef, theirRef)
	if baseRes.code != 0 || strings.TrimSpace(baseRes.stdout) == "" {
		return false, nil
	}
	mergeBase := strings.TrimSpace(baseRes.stdout)
	legacyRes := runGitCtx(ctx, repoRoot, "merge-tree", mergeBase, targetRef, theirRef)
	if legacyRes.code != 0 || strings.TrimSpace(legacyRes.stdout) == "" {
		return false, nil
	}

	seen := map[string]struct{}{}
	var conflicts []string
	hasConflict := false
	var currentPath string
	for _, line := range splitLines(legacyRes.stdout) {
		trimmed := strings.TrimSpace(line)
		switch {
		case strings.HasPrefix(trimmed, "changed in both"),
			strings.HasPrefix(trimmed, "added in both"),
			strings.HasPrefix(trimmed, "removed in local"),
			strings.HasPrefix(trimmed, "removed in remote"):
			currentPath = ""
		case strings.HasPrefix(trimmed, "our ") || strings.HasPrefix(trimmed, "their ") || strings.HasPrefix(trimmed, "base "):
			// Format: "our    100644 <oid> <path>"
			fields := strings.Fields(trimmed)
			if len(fields) >= 4 {
				idx := strings.Index(trimmed, fields[2])
				if idx >= 0 {
					rest := strings.TrimSpace(trimmed[idx+len(fields[2]):])
					if rest != "" {
						currentPath = filepath.ToSlash(unquoteGitPath(rest))
					}
				}
			}
		case strings.HasPrefix(line, "+<<<<<<<") || strings.HasPrefix(line, "<<<<<<<"):
			hasConflict = true
			if currentPath != "" {
				if _, ok := seen[currentPath]; !ok {
					seen[currentPath] = struct{}{}
					conflicts = append(conflicts, currentPath)
				}
			}
		}
	}
	if !hasConflict {
		return false, nil
	}
	sort.Strings(conflicts)
	return true, conflicts
}

// Merge commits pending worktree changes, merges the worktree branch into the main repository
// using "--no-ff" ("merge", default) or "squash", rolls back cleanly with `git reset --merge`
// on conflict (returning *MergeConflictError with conflicted files), and cleans up the worktree
// and branch upon success.
func Merge(wt *store.WorktreeRecord, strategy, commitMessage string) (string, error) {
	res, err := MergeWithOptions(context.Background(), wt, MergeOptions{
		Strategy:      strategy,
		CommitMessage: commitMessage,
	})
	if err != nil {
		return "", err
	}
	return res.CommitSHA, nil
}

// MergeWithOptions performs a worktree merge with explicit strategy ("merge" or "squash"),
// custom commitMessage, and context support.
func MergeWithOptions(ctx context.Context, wt *store.WorktreeRecord, opts MergeOptions) (*MergeResult, error) {
	if wt == nil {
		return nil, errors.New("worktree 记录为空")
	}
	if wt.Status != "active" {
		return nil, fmt.Errorf("worktree %s 当前状态不可合并（status=%s）", wt.ID, wt.Status)
	}

	strategy := strings.ToLower(strings.TrimSpace(opts.Strategy))
	if strategy == "" {
		strategy = "merge"
	}
	if strategy != "merge" && strategy != "squash" {
		return nil, fmt.Errorf("不支持的合并策略 %q（仅支持 \"merge\" 或 \"squash\"）", opts.Strategy)
	}

	unlock := lockRepo(wt.RepoRoot)
	defer unlock()

	mainStatus := runGitCtx(ctx, wt.RepoRoot, "status", "--porcelain", "-uall")
	if mainStatus.code != 0 {
		return nil, fmt.Errorf("合并前检查主仓库状态失败: %s", mainStatus.stderr)
	}
	if strings.TrimSpace(mainStatus.stdout) != "" {
		return nil, fmt.Errorf("无法合并分支 %s：主仓库（%s）存在未提交改动，请先提交或暂存后再合并", wt.Branch, wt.RepoRoot)
	}

	// Auto-commit uncommitted or untracked changes inside the worktree first.
	autoCommitted := false
	wtHeadBefore := ""
	rollbackAutoCommit := func() {
		if !autoCommitted || wtHeadBefore == "" {
			return
		}
		curHead := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD")
		if curHead.code == 0 && strings.TrimSpace(curHead.stdout) != wtHeadBefore {
			_ = runGitCtx(ctx, wt.WtPath, "reset", "--soft", "HEAD~1")
		}
		autoCommitted = false
	}

	if _, err := os.Stat(wt.WtPath); err == nil {
		wtStatus := runGitCtx(ctx, wt.WtPath, "status", "--porcelain", "-uall")
		if wtStatus.code != 0 {
			return nil, fmt.Errorf("检查 worktree 状态失败: %s", wtStatus.stderr)
		}
		if strings.TrimSpace(wtStatus.stdout) != "" {
			if headRes := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD"); headRes.code == 0 {
				wtHeadBefore = strings.TrimSpace(headRes.stdout)
			}
			if addRes := runGitCtx(ctx, wt.WtPath, "add", "-A"); addRes.code != 0 {
				return nil, fmt.Errorf("worktree 暂存改动失败: %s", addRes.stderr)
			}
			msg := strings.TrimSpace(opts.CommitMessage)
			if msg == "" {
				msg = fmt.Sprintf("Captain crew changes (%s)", wt.Branch)
			}
			ciArgs := append(gitIdentityArgs(ctx, wt.WtPath), "commit", "-m", msg)
			if ciRes := runGitCtx(ctx, wt.WtPath, ciArgs...); ciRes.code != 0 {
				detail := strings.TrimSpace(ciRes.stderr)
				if detail == "" {
					detail = strings.TrimSpace(ciRes.stdout)
				}
				return nil, fmt.Errorf("worktree 自动提交失败: %s", detail)
			}
			autoCommitted = true
		}
	}

	aheadRes := runGitCtx(ctx, wt.RepoRoot, "rev-list", "--count", "HEAD.."+wt.Branch)
	if aheadRes.code != 0 {
		rollbackAutoCommit()
		return nil, fmt.Errorf("检查分支 %s 领先提交数失败: %s", wt.Branch, aheadRes.stderr)
	}
	aheadCount, err := strconv.Atoi(strings.TrimSpace(aheadRes.stdout))
	if err != nil {
		rollbackAutoCommit()
		return nil, fmt.Errorf("解析分支提交计数失败: %w", err)
	}

	var commitSha string
	if aheadCount > 0 {
		mergeMsg := strings.TrimSpace(opts.CommitMessage)
		if mergeMsg == "" {
			mergeMsg = fmt.Sprintf("Merge %s into workspace", wt.Branch)
		}
		repoIDArgs := gitIdentityArgs(ctx, wt.RepoRoot)

		if strategy == "squash" {
			sqArgs := append(append([]string(nil), repoIDArgs...), "merge", "--squash", wt.Branch)
			sq := runGitCtx(ctx, wt.RepoRoot, sqArgs...)
			if sq.code != 0 {
				conflicts := listConflictedFilesCtx(ctx, wt.RepoRoot)
				_ = runGitCtx(ctx, wt.RepoRoot, "reset", "--merge")
				rollbackAutoCommit()
				return nil, &MergeConflictError{
					Branch:        wt.Branch,
					Strategy:      strategy,
					ConflictFiles: conflicts,
					Detail:        firstNonEmpty(sq.stderr, sq.stdout),
				}
			}
			ciArgs := append(append([]string(nil), repoIDArgs...), "commit", "-m", mergeMsg)
			ci := runGitCtx(ctx, wt.RepoRoot, ciArgs...)
			if ci.code != 0 {
				_ = runGitCtx(ctx, wt.RepoRoot, "reset", "--merge")
				rollbackAutoCommit()
				return nil, fmt.Errorf("squash 提交失败，已恢复主仓库：%s", firstNonEmpty(ci.stderr, ci.stdout))
			}
		} else {
			mgArgs := append(append([]string(nil), repoIDArgs...), "merge", "--no-ff", "-m", mergeMsg, wt.Branch)
			mg := runGitCtx(ctx, wt.RepoRoot, mgArgs...)
			if mg.code != 0 {
				conflicts := listConflictedFilesCtx(ctx, wt.RepoRoot)
				_ = runGitCtx(ctx, wt.RepoRoot, "reset", "--merge")
				rollbackAutoCommit()
				return nil, &MergeConflictError{
					Branch:        wt.Branch,
					Strategy:      strategy,
					ConflictFiles: conflicts,
					Detail:        firstNonEmpty(mg.stderr, mg.stdout),
				}
			}
		}

		shaRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "HEAD")
		if shaRes.code == 0 {
			commitSha = strings.TrimSpace(shaRes.stdout)
		}
	}

	if err := removeWorktreeAndBranch(wt); err != nil {
		return nil, err
	}

	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	wt.Status = "merged"
	wt.PID = 0
	wt.CleanedAt = now
	return &MergeResult{
		CommitSHA: commitSha,
		Strategy:  strategy,
	}, nil
}

// Discard removes the worktree directory and deletes its temporary branch.
func Discard(wt *store.WorktreeRecord) error {
	if wt == nil {
		return errors.New("worktree 记录为空")
	}

	unlock := lockRepo(wt.RepoRoot)
	defer unlock()

	if err := removeWorktreeAndBranch(wt); err != nil {
		return err
	}

	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	wt.Status = "discarded"
	wt.PID = 0
	wt.CleanedAt = now
	return nil
}

func removeWorktreeAndBranch(wt *store.WorktreeRecord) error {
	if _, err := os.Stat(wt.RepoRoot); err == nil {
		if wt.WtPath != "" {
			_ = runGit(wt.RepoRoot, "worktree", "remove", "--force", wt.WtPath)
			if err := safeRemoveDir(wt.WtPath, wt.RepoRoot); err != nil {
				return err
			}
		}
		_ = runGit(wt.RepoRoot, "worktree", "prune")
		if wt.Branch != "" {
			_ = runGit(wt.RepoRoot, "branch", "-D", wt.Branch)
		}
		return nil
	}
	if wt.WtPath != "" {
		return safeRemoveDir(wt.WtPath, wt.RepoRoot)
	}
	return nil
}

func safeRemoveDir(targetPath, repoRoot string) error {
	absTarget, err := filepath.Abs(targetPath)
	if err != nil {
		return fmt.Errorf("解析删除路径失败: %w", err)
	}
	absTarget = filepath.Clean(absTarget)
	volRoot := filepath.VolumeName(absTarget) + string(filepath.Separator)
	if absTarget == "" || absTarget == volRoot || absTarget == string(filepath.Separator) {
		return fmt.Errorf("拒绝删除文件系统根目录: %s", absTarget)
	}
	if repoRoot != "" {
		if absRepo, err := filepath.Abs(repoRoot); err == nil {
			if strings.EqualFold(absTarget, filepath.Clean(absRepo)) {
				return fmt.Errorf("拒绝删除主仓库根目录: %s", absTarget)
			}
		}
	}
	if linfo, err := os.Lstat(absTarget); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			if err := os.Remove(absTarget); err != nil {
				return fmt.Errorf("清理 worktree 符号链接失败 %s: %w", absTarget, err)
			}
			return nil
		}
		if err := os.RemoveAll(absTarget); err != nil {
			return fmt.Errorf("清理 worktree 目录失败 %s: %w", absTarget, err)
		}
	}
	return nil
}

func ensureGitExclude(repoRoot, pattern string) error {
	gitDirRes := runGit(repoRoot, "rev-parse", "--git-common-dir")
	if gitDirRes.code != 0 || strings.TrimSpace(gitDirRes.stdout) == "" {
		return nil
	}
	gitDir := filepath.FromSlash(strings.TrimSpace(gitDirRes.stdout))
	if !filepath.IsAbs(gitDir) {
		gitDir = filepath.Join(repoRoot, gitDir)
	}
	excludePath := filepath.Join(gitDir, "info", "exclude")
	if err := os.MkdirAll(filepath.Dir(excludePath), 0o755); err != nil {
		return err
	}
	existing, _ := os.ReadFile(excludePath)
	for _, line := range splitLines(string(existing)) {
		if strings.TrimSpace(line) == pattern {
			return nil
		}
	}
	var next string
	if len(existing) > 0 && !bytes.HasSuffix(existing, []byte("\n")) {
		next = string(existing) + "\n" + pattern + "\n"
	} else {
		next = string(existing) + pattern + "\n"
	}
	return os.WriteFile(excludePath, []byte(next), 0o644)
}

func isBranchCheckedOutElsewhere(repoRoot, branch, ignorePath string) bool {
	res := runGit(repoRoot, "worktree", "list", "--porcelain")
	if res.code != 0 {
		return false
	}
	targetRef := "refs/heads/" + branch
	ignoreClean := ""
	if ignorePath != "" {
		if abs, err := filepath.Abs(ignorePath); err == nil {
			ignoreClean = strings.ToLower(filepath.Clean(abs))
		}
	}

	var curPath string
	for _, rawLine := range splitLines(res.stdout) {
		line := strings.TrimSpace(rawLine)
		if strings.HasPrefix(line, "worktree ") {
			curPath = strings.TrimSpace(strings.TrimPrefix(line, "worktree "))
		} else if strings.HasPrefix(line, "branch ") {
			ref := strings.TrimSpace(strings.TrimPrefix(line, "branch "))
			if ref == targetRef && curPath != "" {
				curClean := strings.ToLower(filepath.Clean(curPath))
				if abs, err := filepath.Abs(curPath); err == nil {
					curClean = strings.ToLower(filepath.Clean(abs))
				}
				if curClean != ignoreClean {
					if _, err := os.Stat(curPath); err == nil {
						return true
					}
				}
			}
		} else if line == "" {
			curPath = ""
		}
	}
	return false
}

func listConflictedFiles(repoRoot string) []string {
	return listConflictedFilesCtx(context.Background(), repoRoot)
}

func listConflictedFilesCtx(ctx context.Context, repoRoot string) []string {
	seen := map[string]struct{}{}
	var out []string
	add := func(p string) {
		p = filepath.ToSlash(strings.TrimSpace(unquoteGitPath(p)))
		if p == "" {
			return
		}
		if _, ok := seen[p]; ok {
			return
		}
		seen[p] = struct{}{}
		out = append(out, p)
	}

	if res := runGitCtx(ctx, repoRoot, "diff", "--name-only", "--diff-filter=U"); res.code == 0 {
		for _, line := range splitLines(res.stdout) {
			add(line)
		}
	}
	if st := runGitCtx(ctx, repoRoot, "status", "--porcelain"); st.code == 0 {
		for _, line := range splitLines(st.stdout) {
			if len(line) < 4 {
				continue
			}
			xy := line[:2]
			switch xy {
			case "UU", "AA", "DD", "AU", "UA", "DU", "UD":
				add(line[3:])
			}
		}
	}
	return out
}

func buildUntrackedFileDiff(relPath, absPath string) (store.WorktreeDiffFile, error) {
	f, err := os.Open(absPath)
	if err != nil {
		return store.WorktreeDiffFile{}, err
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return store.WorktreeDiffFile{}, err
	}
	if info.Size() > maxUntrackedDiffBytes {
		return buildTruncatedUntrackedDiff(relPath, f, info.Size()), nil
	}

	buf, err := io.ReadAll(io.LimitReader(f, maxUntrackedDiffBytes+1))
	if err != nil {
		return store.WorktreeDiffFile{}, err
	}
	if int64(len(buf)) > maxUntrackedDiffBytes {
		return buildTruncatedUntrackedDiffFromBytes(relPath, buf[:min(len(buf), 8192)], info.Size()), nil
	}

	if bytes.IndexByte(buf, 0) >= 0 {
		patch := fmt.Sprintf("diff --git a/%s b/%s\nnew file mode 100644\nBinary files /dev/null and b/%s differ\n", relPath, relPath, relPath)
		return store.WorktreeDiffFile{
			Path:   relPath,
			Status: "added",
			Binary: true,
			Patch:  patch,
		}, nil
	}

	text := strings.ReplaceAll(string(buf), "\r\n", "\n")
	rawLines := strings.Split(text, "\n")
	if len(rawLines) > 0 && rawLines[len(rawLines)-1] == "" {
		rawLines = rawLines[:len(rawLines)-1]
	}
	additions := len(rawLines)
	hunkLines := additions
	if hunkLines < 1 {
		hunkLines = 1
	}

	var sb strings.Builder
	fmt.Fprintf(&sb, "diff --git a/%s b/%s\nnew file mode 100644\n--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n",
		relPath, relPath, relPath, hunkLines)
	for _, l := range rawLines {
		sb.WriteByte('+')
		sb.WriteString(l)
		sb.WriteByte('\n')
	}

	return store.WorktreeDiffFile{
		Path:      relPath,
		Status:    "added",
		Additions: additions,
		Deletions: 0,
		Binary:    false,
		Patch:     sb.String(),
	}, nil
}

func buildTruncatedUntrackedDiff(relPath string, r io.Reader, sizeBytes int64) store.WorktreeDiffFile {
	sample, _ := io.ReadAll(io.LimitReader(r, 8192))
	return buildTruncatedUntrackedDiffFromBytes(relPath, sample, sizeBytes)
}

func buildTruncatedUntrackedDiffFromBytes(relPath string, sample []byte, sizeBytes int64) store.WorktreeDiffFile {
	isBin := bytes.IndexByte(sample, 0) >= 0
	kindLabel := "large file"
	if isBin {
		kindLabel = "large binary file"
	}
	patch := fmt.Sprintf(
		"diff --git a/%s b/%s\nnew file mode 100644\nBinary files /dev/null and b/%s differ\n# Diff truncated: %s (%d bytes exceeds %d KiB preview limit)\n",
		relPath, relPath, relPath, kindLabel, sizeBytes, maxUntrackedDiffBytes/1024,
	)
	return store.WorktreeDiffFile{
		Path:   relPath,
		Status: "added",
		Binary: true,
		Patch:  patch,
	}
}

func parseUnifiedDiff(diffText string) []store.WorktreeDiffFile {
	if strings.TrimSpace(diffText) == "" {
		return []store.WorktreeDiffFile{}
	}

	norm := strings.ReplaceAll(diffText, "\r\n", "\n")
	lines := strings.Split(norm, "\n")
	var sections []string
	var cur []string
	for _, line := range lines {
		if strings.HasPrefix(line, "diff --git ") && len(cur) > 0 {
			sections = append(sections, strings.Join(cur, "\n"))
			cur = nil
		}
		cur = append(cur, line)
	}
	if len(cur) > 0 {
		sections = append(sections, strings.Join(cur, "\n"))
	}

	files := make([]store.WorktreeDiffFile, 0, len(sections))
	for _, sec := range sections {
		if strings.TrimSpace(sec) == "" {
			continue
		}
		secLines := strings.Split(sec, "\n")
		oldPath, newPath := parseDiffHeaderPaths(secLines[0])

		status := "modified"
		switch {
		case strings.Contains(sec, "\nnew file mode ") || strings.Contains(sec, "\n--- /dev/null"):
			status = "added"
		case strings.Contains(sec, "\ndeleted file mode ") || strings.Contains(sec, "\n+++ /dev/null"):
			status = "deleted"
		case strings.Contains(sec, "\nrename from "):
			status = "renamed"
		}

		// Prefer explicit header lines (`--- a/...`, `+++ b/...`, `rename from`, `rename to`)
		// because each carries a single unambiguous path even when filenames contain spaces or " b/".
		var minusPath, plusPath, renameFrom, renameTo string
		for _, l := range secLines {
			if strings.HasPrefix(l, "@@ ") {
				break
			}
			switch {
			case strings.HasPrefix(l, "rename from "):
				renameFrom = unquoteGitPath(strings.TrimPrefix(l, "rename from "))
			case strings.HasPrefix(l, "rename to "):
				renameTo = unquoteGitPath(strings.TrimPrefix(l, "rename to "))
			case strings.HasPrefix(l, "--- "):
				if p := parsePatchMarkerPath(strings.TrimPrefix(l, "--- "), "a/"); p != "" {
					minusPath = p
				}
			case strings.HasPrefix(l, "+++ "):
				if p := parsePatchMarkerPath(strings.TrimPrefix(l, "+++ "), "b/"); p != "" {
					plusPath = p
				}
			}
		}
		if minusPath != "" {
			oldPath = minusPath
		}
		if plusPath != "" {
			newPath = plusPath
		}
		if renameFrom != "" {
			oldPath = renameFrom
		}
		if renameTo != "" {
			newPath = renameTo
		}
		if status == "deleted" && oldPath != "" && (newPath == "" || newPath == "unknown") {
			newPath = oldPath
		}

		binary := strings.Contains(sec, "Binary files ") || strings.Contains(sec, "GIT binary patch")
		additions := 0
		deletions := 0
		for _, l := range secLines {
			if strings.HasPrefix(l, "+++") || strings.HasPrefix(l, "---") || strings.HasPrefix(l, "diff --git ") {
				continue
			}
			if strings.HasPrefix(l, "+") {
				additions++
			} else if strings.HasPrefix(l, "-") {
				deletions++
			}
		}

		patch := sec
		if !strings.HasSuffix(patch, "\n") {
			patch += "\n"
		}
		var outOldPath string
		if status == "renamed" {
			outOldPath = oldPath
		}
		files = append(files, store.WorktreeDiffFile{
			Path:      newPath,
			OldPath:   outOldPath,
			Status:    status,
			Additions: additions,
			Deletions: deletions,
			Binary:    binary,
			Patch:     patch,
		})
	}
	return files
}

func parsePatchMarkerPath(raw, prefix string) string {
	// Strip optional trailing tab metadata (e.g., timestamp) while preserving spaces in path.
	if tabIdx := strings.IndexByte(raw, '\t'); tabIdx >= 0 {
		raw = raw[:tabIdx]
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "/dev/null" {
		return ""
	}
	unq := unquoteGitPath(trimmed)
	if strings.HasPrefix(unq, prefix) {
		return unq[len(prefix):]
	}
	return unq
}

func parseDiffHeaderPaths(firstLine string) (string, string) {
	rest := strings.TrimSpace(strings.TrimPrefix(firstLine, "diff --git "))
	if rest == "" {
		return "", "unknown"
	}

	// 1. Handle quoted paths (either or both sides wrapped in double quotes, e.g., paths with tabs/quotes).
	if left, right, ok := splitTwoGitTokens(rest); ok && (strings.HasPrefix(rest, `"`) || strings.HasSuffix(rest, `"`)) {
		return strings.TrimPrefix(unquoteGitPath(left), "a/"), strings.TrimPrefix(unquoteGitPath(right), "b/")
	}

	// 2. Fast exact symmetric split for unmodified path names (handles any spaces and even embedded " b/").
	if strings.HasPrefix(rest, "a/") && len(rest) >= 5 && (len(rest)-1)%2 == 0 {
		mid := len(rest) / 2
		if rest[mid] == ' ' {
			left := rest[:mid]
			right := rest[mid+1:]
			if strings.HasPrefix(left, "a/") && strings.HasPrefix(right, "b/") && left[2:] == right[2:] {
				p := unquoteGitPath(left[2:])
				return p, p
			}
		}
	}

	// 3. Asymmetric (renamed) unquoted paths: scan all " b/" separators, preferring the last valid match
	// when multiple occurrences appear inside directory names.
	if strings.HasPrefix(rest, "a/") {
		if idx := strings.LastIndex(rest, " b/"); idx > 2 {
			oldP := unquoteGitPath(rest[2:idx])
			newP := unquoteGitPath(rest[idx+3:])
			return oldP, newP
		}
	}

	parts := strings.Fields(rest)
	if len(parts) >= 2 {
		oldP := strings.TrimPrefix(unquoteGitPath(parts[0]), "a/")
		newP := strings.TrimPrefix(unquoteGitPath(parts[1]), "b/")
		return oldP, newP
	}
	return "", "unknown"
}

func splitTwoGitTokens(s string) (string, string, bool) {
	readToken := func(input string) (string, string, bool) {
		input = strings.TrimLeft(input, " ")
		if input == "" {
			return "", "", false
		}
		if input[0] == '"' {
			escaped := false
			for i := 1; i < len(input); i++ {
				if escaped {
					escaped = false
					continue
				}
				if input[i] == '\\' {
					escaped = true
					continue
				}
				if input[i] == '"' {
					return input[:i+1], strings.TrimLeft(input[i+1:], " "), true
				}
			}
			return "", "", false
		}
		// Unquoted token followed by a quoted second token.
		if quoteIdx := strings.Index(input, ` "`); quoteIdx > 0 {
			return input[:quoteIdx], strings.TrimLeft(input[quoteIdx+1:], " "), true
		}
		return "", "", false
	}

	first, rem, ok := readToken(s)
	if !ok || rem == "" {
		return "", "", false
	}
	if rem[0] == '"' {
		second, tail, ok2 := readToken(rem)
		if ok2 && strings.TrimSpace(tail) == "" {
			return first, second, true
		}
		return "", "", false
	}
	return first, strings.TrimSpace(rem), true
}

func randomHex(numBytes int) string {
	b := make([]byte, numBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func unquoteGitPath(p string) string {
	if len(p) >= 2 && p[0] == '"' && p[len(p)-1] == '"' {
		if unq, err := strconv.Unquote(p); err == nil {
			return unq
		}
		inner := p[1 : len(p)-1]
		inner = strings.ReplaceAll(inner, `\"`, `"`)
		inner = strings.ReplaceAll(inner, `\\`, `\`)
		return inner
	}
	return p
}

func splitLines(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
}

func firstNonEmpty(a, b string) string {
	if t := strings.TrimSpace(a); t != "" {
		return t
	}
	return strings.TrimSpace(b)
}

func newWorktreeID() string {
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
	return "wt_" + string(timePart[:]) + string(randPart[:])
}

func deriveShortID(id string, length int) string {
	var clean strings.Builder
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			clean.WriteRune(r)
		}
	}
	s := strings.ToLower(clean.String())
	if len(s) >= length {
		return s[len(s)-length:]
	}
	if len(s) > 0 {
		return s
	}
	b := make([]byte, (length+1)/2)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)[:length]
}
