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
	"runtime"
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

	// ErrNothingToMerge indicates the worktree branch has neither uncommitted edits nor ahead commits.
	ErrNothingToMerge = errors.New("当前隔离分支相比主分支没有新增代码变更，无需合并，可直接放弃并回收工作树")

	// ErrWorktreeNotClean indicates a clean-only discard was aborted because new edits or commits appeared.
	ErrWorktreeNotClean = errors.New("worktree 存在新增改动或未合并提交，已中止无变更回收")
)

// RepoInfo summarizes Git metadata for a local directory.
type RepoInfo struct {
	IsGit      bool   `json:"isGit"`
	RepoRoot   string `json:"repoRoot,omitempty"`
	Branch     string `json:"branch,omitempty"`
	DirtyCount int    `json:"dirtyCount"`
}

// DirtyStatus reports uncommitted changes, untracked files, and optional unmerged commits.
type DirtyStatus struct {
	Modified               int      `json:"modified"`
	Untracked              int      `json:"untracked"`
	Total                  int      `json:"total"`
	Files                  []string `json:"files"`
	UnmergedCommits        int      `json:"unmergedCommits,omitempty"`
	UnmergedCommitsUnknown bool     `json:"unmergedCommitsUnknown,omitempty"`
	UnmergedCommitsError   string   `json:"unmergedCommitsError,omitempty"`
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
	Strategy       string // "merge" (git merge --no-ff, default) or "squash" (git merge --squash)
	CommitMessage  string
	OnMergedCommit func(commitSHA, mergedBranchSHA string) error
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
	code      int
	stdout    string
	stderr    string
	rawStderr string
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
		rawStderr := stderr.String()
		errStr := strings.TrimSpace(rawStderr)
		if errStr == "" {
			errStr = err.Error()
		}
		return gitResult{
			code:      code,
			stdout:    stdout.String(),
			stderr:    errStr,
			rawStderr: rawStderr,
		}
	}
	return gitResult{
		code:      0,
		stdout:    stdout.String(),
		stderr:    stderr.String(),
		rawStderr: stderr.String(),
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

// CountUnmergedCommits counts commits on wt.Branch or actual worktree HEAD that are not yet reachable from RepoRoot HEAD.
func CountUnmergedCommits(ctx context.Context, wt *store.WorktreeRecord) (int, error) {
	if wt == nil || strings.TrimSpace(wt.RepoRoot) == "" {
		return 0, nil
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return 0, err
	}

	maxAhead := 0
	br := strings.TrimSpace(wt.Branch)
	if br != "" {
		brExists, err := branchRefExists(ctx, wt.RepoRoot, br)
		if err != nil {
			return 0, err
		}
		if brExists {
			res := runGitCtx(ctx, wt.RepoRoot, "rev-list", "--count", "HEAD..refs/heads/"+br)
			if res.code != 0 {
				return 0, fmt.Errorf("统计分支 %s 未合入提交失败: %s", br, firstNonEmpty(res.stderr, res.stdout))
			}
			n, convErr := strconv.Atoi(strings.TrimSpace(res.stdout))
			if convErr != nil {
				return 0, fmt.Errorf("解析未合入提交数失败: %w", convErr)
			}
			if n > maxAhead {
				maxAhead = n
			}
		}
	}

	if wtPath := strings.TrimSpace(wt.WtPath); wtPath != "" {
		if info, statErr := os.Stat(wtPath); statErr == nil && info.IsDir() {
			headRes := runGitCtx(ctx, wtPath, "rev-parse", "--verify", "HEAD")
			if headRes.code != 0 {
				return 0, fmt.Errorf("解析 worktree HEAD 失败: %s", firstNonEmpty(headRes.stderr, headRes.stdout))
			}
			headSHA := strings.TrimSpace(headRes.stdout)
			if headSHA != "" {
				aheadRes := runGitCtx(ctx, wt.RepoRoot, "rev-list", "--count", "HEAD.."+headSHA)
				if aheadRes.code != 0 {
					return 0, fmt.Errorf("统计 worktree HEAD (%s) 未合入提交失败: %s", headSHA, firstNonEmpty(aheadRes.stderr, aheadRes.stdout))
				}
				nHead, convErr := strconv.Atoi(strings.TrimSpace(aheadRes.stdout))
				if convErr != nil {
					return 0, fmt.Errorf("解析 worktree HEAD 未合入提交数失败: %w", convErr)
				}
				if nHead > maxAhead {
					maxAhead = nHead
				}
			}
		} else if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			return 0, statErr
		}
	}
	return maxAhead, nil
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

	if trimmedBase := strings.TrimSpace(baseDir); trimmedBase != "" {
		absBase, err := filepath.Abs(trimmedBase)
		if err != nil {
			return nil, fmt.Errorf("解析 worktree 基目录失败: %w", err)
		}
		if isSameOrSubpath(resolvedRoot, absBase) {
			return nil, errors.New("自定义 Worktree 存储目录不能位于主仓库目录内，请选择仓库外部路径")
		}
	}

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
	if strings.TrimSpace(wt.RepoRoot) != "" {
		unlock := lockRepo(wt.RepoRoot)
		defer unlock()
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

// ChangedFileCount returns the count of modified, added, deleted, renamed, and untracked
// files in wt relative to BaseCommit using lightweight git queries without building diffs,
// temporary commits, or running merge-tree conflict checks.
func ChangedFileCount(wt *store.WorktreeRecord) (int, error) {
	if wt == nil {
		return 0, errors.New("worktree 记录为空")
	}
	if strings.TrimSpace(wt.RepoRoot) != "" {
		unlock := lockRepo(wt.RepoRoot)
		defer unlock()
	}
	if _, err := os.Stat(wt.WtPath); err != nil {
		return 0, nil
	}

	baseRef := strings.TrimSpace(wt.BaseCommit)
	if baseRef == "" {
		baseRef = "HEAD"
	}

	seen := make(map[string]struct{})
	diffRes := runGit(wt.WtPath, "diff", "--name-only", "--find-renames", baseRef)
	if diffRes.code != 0 {
		return 0, fmt.Errorf("统计 worktree 变更文件数失败: %s", diffRes.stderr)
	}
	for _, rawLine := range splitLines(diffRes.stdout) {
		p := filepath.ToSlash(unquoteGitPath(strings.TrimSpace(rawLine)))
		if p != "" {
			seen[p] = struct{}{}
		}
	}

	statusRes := runGit(wt.WtPath, "status", "--porcelain", "-uall")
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
			seen[filepath.ToSlash(relPath)] = struct{}{}
		}
	}
	return len(seen), nil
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

func resolveGitCommonDir(ctx context.Context, dir string) (string, error) {
	res := runGitCtx(ctx, dir, "rev-parse", "--git-common-dir")
	if res.code != 0 || strings.TrimSpace(res.stdout) == "" {
		return "", fmt.Errorf("解析 git common dir 失败 (%s): %s", dir, firstNonEmpty(res.stderr, res.stdout))
	}
	raw := filepath.FromSlash(strings.TrimSpace(res.stdout))
	if !filepath.IsAbs(raw) {
		raw = filepath.Join(dir, raw)
	}
	return resolvePathWithExistingParent(raw), nil
}

func branchRefExists(ctx context.Context, repoRoot, branch string) (bool, error) {
	trimmed := strings.TrimSpace(branch)
	if trimmed == "" {
		return false, nil
	}
	refRes := runGitCtx(ctx, repoRoot, "show-ref", "--verify", "--quiet", "refs/heads/"+trimmed)
	if refRes.code == 0 {
		return true, nil
	}
	if refRes.code == 1 && strings.TrimSpace(refRes.rawStderr) == "" {
		return false, nil
	}
	return false, fmt.Errorf("检查分支 %s 引用失败: %s", trimmed, firstNonEmpty(refRes.stderr, refRes.stdout))
}

func verifyWorktreeRegistered(ctx context.Context, wt *store.WorktreeRecord) (bool, error) {
	trimmedWt := strings.TrimSpace(wt.WtPath)
	if trimmedWt == "" {
		return false, nil
	}
	info, err := os.Stat(trimmedWt)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("检查 worktree 目录失败: %w", err)
	}
	if !info.IsDir() {
		return false, fmt.Errorf("worktree 路径不是有效目录: %s", wt.WtPath)
	}
	repoCommon, err := resolveGitCommonDir(ctx, wt.RepoRoot)
	if err != nil {
		return true, err
	}
	wtCommon, err := resolveGitCommonDir(ctx, wt.WtPath)
	if err != nil {
		return true, err
	}
	same := repoCommon == wtCommon
	if runtime.GOOS == "windows" {
		same = strings.EqualFold(repoCommon, wtCommon)
	}
	if !same {
		return true, fmt.Errorf("worktree 目录不属于目标仓库登记（commonDir 不一致）: %s", wt.WtPath)
	}
	return true, nil
}

func verifyCheckedOutBranch(ctx context.Context, wtPath, expectedBranch string) error {
	expected := strings.TrimSpace(expectedBranch)
	if expected == "" {
		return errors.New("worktree 记录缺少目标分支名")
	}
	sym := runGitCtx(ctx, wtPath, "symbolic-ref", "--quiet", "HEAD")
	if sym.code != 0 {
		return fmt.Errorf("worktree 当前处于游离 HEAD（detached HEAD）状态，拒绝合入并清理未绑定分支的提交")
	}
	actualRef := strings.TrimSpace(sym.stdout)
	if actualRef != "refs/heads/"+expected {
		return fmt.Errorf("worktree 当前检出分支为 %q（预期 %q），拒绝在分支漂移时合入并清理", actualRef, "refs/heads/"+expected)
	}
	return nil
}

func checkMergeableLocked(ctx context.Context, wt *store.WorktreeRecord) (wtExists bool, hasDirty bool, targetSHA string, aheadCount int, err error) {
	if wt == nil {
		return false, false, "", 0, errors.New("worktree 记录为空")
	}
	if wt.Status != "active" {
		return false, false, "", 0, fmt.Errorf("worktree %s 当前状态不可合并（status=%s）", wt.ID, wt.Status)
	}
	if _, statErr := os.Stat(wt.RepoRoot); statErr != nil {
		return false, false, "", 0, fmt.Errorf("主仓库目录不可用: %w", statErr)
	}

	mainStatus := runGitCtx(ctx, wt.RepoRoot, "status", "--porcelain", "-uall")
	if mainStatus.code != 0 {
		return false, false, "", 0, fmt.Errorf("合并前检查主仓库状态失败: %s", firstNonEmpty(mainStatus.stderr, mainStatus.stdout))
	}
	if strings.TrimSpace(mainStatus.stdout) != "" {
		return false, false, "", 0, fmt.Errorf("无法合并分支 %s：主仓库（%s）存在未提交改动，请先提交或暂存后再合并", wt.Branch, wt.RepoRoot)
	}

	brExists, brErr := branchRefExists(ctx, wt.RepoRoot, wt.Branch)
	if brErr != nil {
		return false, false, "", 0, brErr
	}
	if !brExists {
		return false, false, "", 0, fmt.Errorf("worktree 目标分支不存在: %s", wt.Branch)
	}

	shaRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "refs/heads/"+wt.Branch)
	if shaRes.code != 0 {
		return false, false, "", 0, fmt.Errorf("解析分支 %s 提交失败: %s", wt.Branch, firstNonEmpty(shaRes.stderr, shaRes.stdout))
	}
	targetSHA = strings.TrimSpace(shaRes.stdout)

	wtExists, err = verifyWorktreeRegistered(ctx, wt)
	if err != nil {
		return false, false, "", 0, err
	}
	if wtExists {
		if err := verifyCheckedOutBranch(ctx, wt.WtPath, wt.Branch); err != nil {
			return false, false, "", 0, err
		}
		wtStatus := runGitCtx(ctx, wt.WtPath, "status", "--porcelain", "-uall")
		if wtStatus.code != 0 {
			return false, false, "", 0, fmt.Errorf("检查 worktree 状态失败: %s", firstNonEmpty(wtStatus.stderr, wtStatus.stdout))
		}
		hasDirty = strings.TrimSpace(wtStatus.stdout) != ""
	}

	if !hasDirty {
		aheadRes := runGitCtx(ctx, wt.RepoRoot, "rev-list", "--count", "HEAD.."+targetSHA)
		if aheadRes.code != 0 {
			return false, false, "", 0, fmt.Errorf("检查分支 %s 领先提交数失败: %s", wt.Branch, firstNonEmpty(aheadRes.stderr, aheadRes.stdout))
		}
		count, convErr := strconv.Atoi(strings.TrimSpace(aheadRes.stdout))
		if convErr != nil {
			return false, false, "", 0, fmt.Errorf("解析分支提交计数失败: %w", convErr)
		}
		aheadCount = count
		if aheadCount == 0 {
			return wtExists, false, targetSHA, 0, ErrNothingToMerge
		}
	}
	return wtExists, hasDirty, targetSHA, aheadCount, nil
}

// CheckMergeable validates under the repo lock without mutating git/session state whether
// wt is ready to merge into the main repository.
func CheckMergeable(ctx context.Context, wt *store.WorktreeRecord) error {
	if wt == nil {
		return errors.New("worktree 记录为空")
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	_, _, _, _, err := checkMergeableLocked(ctx, wt)
	return err
}

// CheckMergeableWithHeads validates readiness to merge and returns the current main HEAD
// and branch HEAD commit SHAs for two-phase persistence and crash recovery.
func CheckMergeableWithHeads(ctx context.Context, wt *store.WorktreeRecord) (baseHead, branchHead string, err error) {
	if wt == nil {
		return "", "", errors.New("worktree 记录为空")
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	_, _, targetSHA, _, err := checkMergeableLocked(ctx, wt)
	if err != nil {
		return "", "", err
	}
	headRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "HEAD")
	if headRes.code != 0 || strings.TrimSpace(headRes.stdout) == "" {
		return "", "", fmt.Errorf("解析主仓 HEAD 失败: %s", firstNonEmpty(headRes.stderr, headRes.stdout))
	}
	return strings.TrimSpace(headRes.stdout), strings.TrimSpace(targetSHA), nil
}

// VerifyPendingMergeCompleted inspects Git state under the repo lock when recovering from a
// prior merge attempt whose Phase 1 pending marker remained active.
// If the merge commit already landed in main HEAD, any safely matching remnant branch/worktree
// is cleaned up (conditional on expected SHA) and (true, commitSHA, nil) is returned.
// If main HEAD never advanced and the branch still exists, (false, "", nil) is returned so
// normal merge execution can proceed.
func VerifyPendingMergeCompleted(ctx context.Context, wt *store.WorktreeRecord) (completed bool, commitSHA string, err error) {
	if wt == nil {
		return false, "", errors.New("worktree 记录为空")
	}
	if wt.PendingOp != "merge" {
		return false, "", fmt.Errorf("worktree %s 未处于待恢复合并状态", wt.ID)
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()

	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return false, "", fmt.Errorf("主仓库目录不可用: %w", err)
	}
	headRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "HEAD")
	if headRes.code != 0 || strings.TrimSpace(headRes.stdout) == "" {
		return false, "", fmt.Errorf("检查主仓 HEAD 失败: %s", firstNonEmpty(headRes.stderr, headRes.stdout))
	}
	curHead := strings.TrimSpace(headRes.stdout)

	branch := strings.TrimSpace(wt.Branch)
	brExists, brErr := branchRefExists(ctx, wt.RepoRoot, branch)
	if brErr != nil {
		return false, "", brErr
	}
	curBrSHA := ""
	if brExists {
		shaRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "refs/heads/"+branch)
		if shaRes.code != 0 || strings.TrimSpace(shaRes.stdout) == "" {
			return false, "", fmt.Errorf("解析分支 %s 提交失败: %s", branch, firstNonEmpty(shaRes.stderr, shaRes.stdout))
		}
		curBrSHA = strings.TrimSpace(shaRes.stdout)
	}

	wtReg, wtErr := verifyWorktreeRegistered(ctx, wt)
	if wtErr != nil {
		return false, "", wtErr
	}
	wtDirExists := false
	if strings.TrimSpace(wt.WtPath) != "" {
		if _, statErr := os.Stat(wt.WtPath); statErr == nil {
			wtDirExists = true
		}
	}
	wtPresent := wtReg || wtDirExists

	baseHead := strings.TrimSpace(wt.PendingBaseHead)
	expectedBranchHead := strings.TrimSpace(wt.PendingBranchHead)
	expectedCommitSHA := strings.TrimSpace(wt.PendingCommitSHA)
	strategy := strings.ToLower(strings.TrimSpace(wt.PendingStrategy))

	if expectedCommitSHA == "" && baseHead == "" {
		return false, "", errors.New("缺少基准提交信息，无法确认待恢复合并是否已完成")
	}
	if expectedCommitSHA == "" && baseHead != "" && curHead == baseHead {
		if !brExists {
			return false, "", fmt.Errorf("分支 %s 已不存在但主仓 HEAD 仍停留在 %s，无法确认合并结果", branch, baseHead)
		}
		if strategy == "squash" {
			if _, resetErr := tryResetExactPreparedSquash(ctx, wt, baseHead, curBrSHA, expectedBranchHead); resetErr != nil {
				return false, "", resetErr
			}
		}
		return false, "", nil
	}

	matchedBranchSHA := ""
	if expectedCommitSHA == "" && strategy == "squash" && baseHead != "" && curHead != baseHead {
		if matched, brSHA := findCompletedSquashCommit(ctx, wt.RepoRoot, baseHead, curBrSHA, expectedBranchHead); matched != "" {
			expectedCommitSHA = matched
			matchedBranchSHA = brSHA
			wt.PendingCommitSHA = matched
		}
	}
	if strategy == "squash" && expectedCommitSHA == "" {
		if !brExists {
			return false, "", fmt.Errorf("分支 %s 已不存在且主仓 HEAD (%s) 未匹配到已合入的 squash 提交，无法确认合并结果", branch, curHead)
		}
		return false, "", nil
	}

	if expectedCommitSHA != "" {
		ancCommit := runGitCtx(ctx, wt.RepoRoot, "merge-base", "--is-ancestor", expectedCommitSHA, "HEAD")
		if ancCommit.code != 0 {
			return false, "", fmt.Errorf("主仓 HEAD (%s) 未包含已记录的合并提交 %s，无法自动恢复合并状态", curHead, expectedCommitSHA)
		}
	}
	if strategy != "squash" && expectedBranchHead != "" {
		ancBranch := runGitCtx(ctx, wt.RepoRoot, "merge-base", "--is-ancestor", expectedBranchHead, "HEAD")
		if ancBranch.code != 0 {
			return false, "", fmt.Errorf("主仓 HEAD (%s) 未包含分支预期提交 %s，无法确认合并结果", curHead, expectedBranchHead)
		}
	}
	if !brExists && !wtPresent {
		return true, firstNonEmpty(expectedCommitSHA, curHead), nil
	}

	// Main repo has merged or recorded PendingCommitSHA, while worktree/branch remnants still exist.
	if brExists {
		safeToDeleteBranch := false
		if expectedBranchHead != "" && curBrSHA == expectedBranchHead {
			if strategy != "squash" || expectedCommitSHA != "" {
				safeToDeleteBranch = true
			}
		} else if strategy == "squash" && expectedCommitSHA != "" && matchedBranchSHA != "" && curBrSHA == matchedBranchSHA {
			safeToDeleteBranch = true
		} else if strategy != "squash" && curBrSHA != "" {
			// If an auto-commit happened right before merge, verify curBrSHA itself is already an ancestor of HEAD.
			ancCur := runGitCtx(ctx, wt.RepoRoot, "merge-base", "--is-ancestor", curBrSHA, "HEAD")
			if ancCur.code == 0 {
				safeToDeleteBranch = true
			}
		}
		if !safeToDeleteBranch {
			return false, "", fmt.Errorf("分支 %s (%s) 与预期已合入状态不一致，已阻止自动删除引用", branch, curBrSHA)
		}
	}

	if wtPresent {
		if wtDirExists != wtReg {
			return false, "", fmt.Errorf("worktree 目录与 Git 注册状态不一致（dir=%v reg=%v），已阻止自动强制清理", wtDirExists, wtReg)
		}
		if err := verifyCheckedOutBranch(ctx, wt.WtPath, branch); err != nil {
			return false, "", fmt.Errorf("待清理 worktree 分支校验失败，已阻止强制清理: %w", err)
		}
		wtStatus := runGitCtx(ctx, wt.WtPath, "status", "--porcelain", "-uall")
		if wtStatus.code != 0 || strings.TrimSpace(wtStatus.stdout) != "" {
			return false, "", fmt.Errorf("worktree 仍存在未提交改动或状态异常，已拒绝重试强制清理: %s", firstNonEmpty(wtStatus.stderr, wtStatus.stdout))
		}
		wtHeadRes := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD")
		if wtHeadRes.code != 0 || strings.TrimSpace(wtHeadRes.stdout) == "" {
			return false, "", fmt.Errorf("检查 worktree HEAD 失败，已拒绝自动清理: %s", firstNonEmpty(wtHeadRes.stderr, wtHeadRes.stdout))
		}
		wtHeadSHA := strings.TrimSpace(wtHeadRes.stdout)
		if brExists {
			if wtHeadSHA != curBrSHA {
				return false, "", fmt.Errorf("worktree HEAD (%s) 与待删除分支 %s (%s) 不一致，已阻止清理", wtHeadSHA, branch, curBrSHA)
			}
		} else if strategy == "squash" {
			if expectedBranchHead == "" || wtHeadSHA != expectedBranchHead {
				return false, "", fmt.Errorf("squash 恢复校验 worktree HEAD (%s != 预期 %s) 不一致，已阻止清理", wtHeadSHA, expectedBranchHead)
			}
		} else {
			ancWtHead := runGitCtx(ctx, wt.RepoRoot, "merge-base", "--is-ancestor", wtHeadSHA, "HEAD")
			if ancWtHead.code != 0 {
				return false, "", fmt.Errorf("worktree HEAD (%s) 尚未合入主仓，已阻止清理", wtHeadSHA)
			}
		}

		// Non-forced worktree & conditional branch cleanup ONLY after clean & HEAD verification.
		if rmErr := removeWorktreeSafelyNonForced(ctx, wt, true, brExists, curBrSHA); rmErr != nil {
			return false, "", rmErr
		}
		return true, firstNonEmpty(expectedCommitSHA, curHead), nil
	}
	if rmErr := removeWorktreeSafelyNonForced(ctx, wt, false, brExists, curBrSHA); rmErr != nil {
		return false, "", rmErr
	}
	return true, firstNonEmpty(expectedCommitSHA, curHead), nil
}

// VerifyPendingDiscardCompleted checks under the repo lock whether a previously interrupted
// discard operation has already removed both the worktree registration/directory and branch ref.
func VerifyPendingDiscardCompleted(ctx context.Context, wt *store.WorktreeRecord) (bool, error) {
	if wt == nil {
		return false, errors.New("worktree 记录为空")
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return false, fmt.Errorf("主仓库目录不可用: %w", err)
	}
	brExists, brErr := branchRefExists(ctx, wt.RepoRoot, wt.Branch)
	if brErr != nil {
		return false, brErr
	}
	wtReg, wtErr := verifyWorktreeRegistered(ctx, wt)
	if wtErr != nil {
		return false, wtErr
	}
	wtDirExists := false
	if strings.TrimSpace(wt.WtPath) != "" {
		if _, statErr := os.Stat(wt.WtPath); statErr == nil {
			wtDirExists = true
		}
	}
	return !brExists && !wtReg && !wtDirExists, nil
}

// IsWorktreePartiallyRemoved reports whether a discarded worktree has already lost its directory
// or Git registration while cleanup remained incomplete (for example, branch deletion failed).
func IsWorktreePartiallyRemoved(ctx context.Context, wt *store.WorktreeRecord) bool {
	if wt == nil || strings.TrimSpace(wt.RepoRoot) == "" {
		return false
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	if strings.TrimSpace(wt.WtPath) != "" {
		if _, err := os.Stat(wt.WtPath); errors.Is(err, os.ErrNotExist) {
			return true
		}
		if reg, err := verifyWorktreeRegistered(ctx, wt); err == nil && !reg {
			return true
		}
		if porReg, err := isWorktreeRegisteredPorcelain(ctx, wt.RepoRoot, wt.WtPath); err == nil && !porReg {
			return true
		}
	}
	return false
}

func isWorktreeRegisteredPorcelain(ctx context.Context, repoRoot, wtPath string) (bool, error) {
	trimmedPath := strings.TrimSpace(wtPath)
	if trimmedPath == "" {
		return false, nil
	}
	res := runGitCtx(ctx, repoRoot, "worktree", "list", "--porcelain")
	if res.code != 0 {
		return false, fmt.Errorf("检查 worktree 列表失败: %s", firstNonEmpty(res.stderr, res.stdout))
	}
	wantAbs := resolvePathWithExistingParent(trimmedPath)
	for _, line := range splitLines(res.stdout) {
		if !strings.HasPrefix(line, "worktree ") {
			continue
		}
		listed := strings.TrimSpace(strings.TrimPrefix(line, "worktree "))
		if listed == "" {
			continue
		}
		listedAbs := resolvePathWithExistingParent(listed)
		if (runtime.GOOS == "windows" && strings.EqualFold(wantAbs, listedAbs)) || wantAbs == listedAbs {
			return true, nil
		}
	}
	return false, nil
}

func findCompletedSquashCommit(ctx context.Context, repoRoot, baseHead string, candidateBranchSHAs ...string) (string, string) {
	base := strings.TrimSpace(baseHead)
	if base == "" || strings.TrimSpace(repoRoot) == "" {
		return "", ""
	}
	type treeCandidate struct {
		branchSHA string
		treeSHA   string
	}
	var expectedTrees []treeCandidate
	seenBranch := make(map[string]bool)
	for _, rawSHA := range candidateBranchSHAs {
		brSHA := strings.TrimSpace(rawSHA)
		if brSHA == "" || seenBranch[brSHA] {
			continue
		}
		seenBranch[brSHA] = true
		mt := runGitCtx(ctx, repoRoot, "merge-tree", "--write-tree", base, brSHA)
		if mt.code != 0 {
			continue
		}
		lines := splitLines(mt.stdout)
		if len(lines) == 0 {
			continue
		}
		treeSHA := strings.TrimSpace(lines[0])
		if len(treeSHA) >= 40 {
			expectedTrees = append(expectedTrees, treeCandidate{branchSHA: brSHA, treeSHA: treeSHA})
		}
	}
	if len(expectedTrees) == 0 {
		return "", ""
	}
	revList := runGitCtx(ctx, repoRoot, "rev-list", "--first-parent", base+"..HEAD")
	if revList.code != 0 {
		return "", ""
	}
	for _, commitSHA := range splitLines(revList.stdout) {
		commitSHA = strings.TrimSpace(commitSHA)
		if commitSHA == "" {
			continue
		}
		parentRes := runGitCtx(ctx, repoRoot, "rev-parse", "--verify", commitSHA+"^1")
		if parentRes.code != 0 || strings.TrimSpace(parentRes.stdout) != base {
			continue
		}
		treeRes := runGitCtx(ctx, repoRoot, "rev-parse", "--verify", commitSHA+"^{tree}")
		if treeRes.code != 0 {
			continue
		}
		commitTree := strings.TrimSpace(treeRes.stdout)
		for _, want := range expectedTrees {
			if commitTree == want.treeSHA {
				return commitSHA, want.branchSHA
			}
		}
	}
	return "", ""
}

// tryResetExactPreparedSquash cleans up a crash-interrupted `git merge --squash` staging state ONLY when
// `.git/SQUASH_MSG` is present, there are no untracked/conflicted/unstaged edits, and the staged index tree
// matches `git merge-tree --write-tree baseHead branchSHA` byte-for-byte. Any unrelated edits are left untouched.
func tryResetExactPreparedSquash(ctx context.Context, wt *store.WorktreeRecord, baseHead string, candidateBranchSHAs ...string) (bool, error) {
	if wt == nil || strings.TrimSpace(wt.RepoRoot) == "" || strings.TrimSpace(baseHead) == "" {
		return false, nil
	}
	squashMsgPath := filepath.Join(wt.RepoRoot, ".git", "SQUASH_MSG")
	if gpRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--git-path", "SQUASH_MSG"); gpRes.code == 0 {
		if gp := strings.TrimSpace(gpRes.stdout); gp != "" {
			if !filepath.IsAbs(gp) {
				gp = filepath.Join(wt.RepoRoot, filepath.FromSlash(gp))
			}
			squashMsgPath = gp
		}
	}
	if _, err := os.Stat(squashMsgPath); err != nil {
		return false, nil
	}

	stRes := runGitCtx(ctx, wt.RepoRoot, "status", "--porcelain", "--untracked-files=all")
	if stRes.code != 0 {
		return false, fmt.Errorf("检查主仓库待恢复 squash 状态失败: %s", firstNonEmpty(stRes.stderr, stRes.stdout))
	}
	if strings.TrimSpace(stRes.stdout) == "" {
		return false, nil
	}
	for _, line := range strings.Split(strings.ReplaceAll(stRes.stdout, "\r\n", "\n"), "\n") {
		if len(line) < 2 {
			continue
		}
		x, y := line[0], line[1]
		if x == '?' || y == '?' || x == 'U' || y == 'U' || (x == 'D' && y == 'D') || (x == 'A' && y == 'A') || y != ' ' {
			return false, nil
		}
	}

	wtTreeRes := runGitCtx(ctx, wt.RepoRoot, "write-tree")
	if wtTreeRes.code != 0 || strings.TrimSpace(wtTreeRes.stdout) == "" {
		return false, nil
	}
	stagedTree := strings.TrimSpace(wtTreeRes.stdout)

	seen := make(map[string]struct{})
	matched := false
	for _, rawSHA := range candidateBranchSHAs {
		brSHA := strings.TrimSpace(rawSHA)
		if brSHA == "" {
			continue
		}
		if _, dup := seen[brSHA]; dup {
			continue
		}
		seen[brSHA] = struct{}{}
		mtRes := runGitCtx(ctx, wt.RepoRoot, "merge-tree", "--write-tree", baseHead, brSHA)
		if mtRes.code == 0 && strings.TrimSpace(mtRes.stdout) == stagedTree {
			matched = true
			break
		}
	}
	if !matched {
		return false, nil
	}

	rstRes := runGitCtx(ctx, wt.RepoRoot, "reset", "--merge")
	if rstRes.code != 0 {
		return false, fmt.Errorf("清理中断的 squash 暂存区失败: %s", firstNonEmpty(rstRes.stderr, rstRes.stdout))
	}
	_ = os.Remove(squashMsgPath)
	return true, nil
}

// ValidateMergeStrategy normalizes and validates a requested merge strategy ("merge" or "squash").
func ValidateMergeStrategy(raw string) (string, error) {
	strategy := strings.ToLower(strings.TrimSpace(raw))
	if strategy == "" {
		strategy = "merge"
	}
	if strategy != "merge" && strategy != "squash" {
		return "", fmt.Errorf("不支持的合并策略 %q（仅支持 \"merge\" 或 \"squash\"）", raw)
	}
	return strategy, nil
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

	strategy, err := ValidateMergeStrategy(opts.Strategy)
	if err != nil {
		return nil, err
	}

	unlock := lockRepo(wt.RepoRoot)
	defer unlock()

	wtExists, hasDirty, targetSHA, aheadCount, err := checkMergeableLocked(ctx, wt)
	if err != nil {
		return nil, err
	}

	// Auto-commit uncommitted or untracked changes inside the verified worktree first.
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

	if wtExists && hasDirty {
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

		// Pin the exact committed SHA on refs/heads/<wt.Branch> and confirm wt.WtPath HEAD matches it.
		shaRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "refs/heads/"+wt.Branch)
		if shaRes.code != 0 {
			rollbackAutoCommit()
			return nil, fmt.Errorf("自动提交后解析分支 %s 提交失败: %s", wt.Branch, firstNonEmpty(shaRes.stderr, shaRes.stdout))
		}
		targetSHA = strings.TrimSpace(shaRes.stdout)
		wtHeadAfterRes := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD")
		if wtHeadAfterRes.code != 0 || strings.TrimSpace(wtHeadAfterRes.stdout) != targetSHA {
			rollbackAutoCommit()
			return nil, fmt.Errorf("自动提交后 worktree HEAD 与分支 %s 不一致，已回滚自动提交", wt.Branch)
		}

		aheadRes := runGitCtx(ctx, wt.RepoRoot, "rev-list", "--count", "HEAD.."+targetSHA)
		if aheadRes.code != 0 {
			rollbackAutoCommit()
			return nil, fmt.Errorf("检查分支 %s 领先提交数失败: %s", wt.Branch, aheadRes.stderr)
		}
		aheadCount, err = strconv.Atoi(strings.TrimSpace(aheadRes.stdout))
		if err != nil {
			rollbackAutoCommit()
			return nil, fmt.Errorf("解析分支提交计数失败: %w", err)
		}
	}

	if aheadCount == 0 {
		rollbackAutoCommit()
		return nil, ErrNothingToMerge
	}

	mergeMsg := strings.TrimSpace(opts.CommitMessage)
	if mergeMsg == "" {
		mergeMsg = fmt.Sprintf("Merge %s into workspace", wt.Branch)
	}
	repoIDArgs := gitIdentityArgs(ctx, wt.RepoRoot)

	if strategy == "squash" {
		sqArgs := append(append([]string(nil), repoIDArgs...), "merge", "--squash", targetSHA)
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
		mgArgs := append(append([]string(nil), repoIDArgs...), "merge", "--no-ff", "-m", mergeMsg, targetSHA)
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
		anc := runGitCtx(ctx, wt.RepoRoot, "merge-base", "--is-ancestor", targetSHA, "HEAD")
		if anc.code != 0 {
			return nil, fmt.Errorf("合并后祖先校验失败，targetSHA %s 未进入主仓 HEAD，已停止清理", targetSHA)
		}
	}

	var commitSha string
	shaRes := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "HEAD")
	if shaRes.code == 0 {
		commitSha = strings.TrimSpace(shaRes.stdout)
	}
	if commitSha != "" {
		wt.PendingCommitSHA = commitSha
	}
	wt.PendingBranchHead = targetSHA
	if opts.OnMergedCommit != nil {
		if cbErr := opts.OnMergedCommit(commitSha, targetSHA); cbErr != nil {
			return nil, cbErr
		}
	}

	// Final safety check before destructive cleanup: ensure branch ref did not advance beyond targetSHA
	// even if worktree dir is missing, and when worktree dir exists ensure clean + HEAD==targetSHA.
	curRefSHA := runGitCtx(ctx, wt.RepoRoot, "rev-parse", "--verify", "refs/heads/"+wt.Branch)
	if curRefSHA.code != 0 || strings.TrimSpace(curRefSHA.stdout) != targetSHA {
		return nil, fmt.Errorf("合并已完成（%s），但分支 %s 在合并期间被移动（当前 %q != 预期 %q），已停止删除引用", commitSha, wt.Branch, strings.TrimSpace(curRefSHA.stdout), targetSHA)
	}
	if wtExists {
		if brErr := verifyCheckedOutBranch(ctx, wt.WtPath, wt.Branch); brErr != nil {
			return nil, fmt.Errorf("合并已完成（%s），但 worktree 分支在清理前发生偏离，已跳过自动清理: %w", commitSha, brErr)
		}
		curWtStatus := runGitCtx(ctx, wt.WtPath, "status", "--porcelain", "-uall")
		curWtHead := runGitCtx(ctx, wt.WtPath, "rev-parse", "--verify", "HEAD")
		if curWtStatus.code != 0 || strings.TrimSpace(curWtStatus.stdout) != "" ||
			curWtHead.code != 0 || strings.TrimSpace(curWtHead.stdout) != targetSHA {
			return nil, fmt.Errorf("合并已完成（%s），但检测到 worktree 在合并期间发生并发变动，已跳过自动清理", commitSha)
		}
	}

	if err := removeWorktreeSafelyNonForced(ctx, wt, wtExists, true, targetSHA); err != nil {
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

func checkCleanLocked(wt *store.WorktreeRecord) (wtExists bool, branchExists bool, branchSHA string, err error) {
	if wt == nil {
		return false, false, "", errors.New("worktree 记录为空")
	}
	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return false, false, "", fmt.Errorf("主仓库目录不可用: %w", err)
	}

	ctx := context.Background()
	wtExists, err = verifyWorktreeRegistered(ctx, wt)
	if err != nil {
		return false, false, "", err
	}
	if wtExists {
		st := runGit(wt.WtPath, "status", "--porcelain", "-uall")
		if st.code != 0 {
			return false, false, "", fmt.Errorf("检查 worktree 状态失败: %s", firstNonEmpty(st.stderr, st.stdout))
		}
		if strings.TrimSpace(st.stdout) != "" {
			return false, false, "", ErrWorktreeNotClean
		}
		headRes := runGit(wt.WtPath, "rev-parse", "--verify", "HEAD")
		if headRes.code != 0 {
			return false, false, "", fmt.Errorf("检查 worktree HEAD 失败: %s", firstNonEmpty(headRes.stderr, headRes.stdout))
		}
		headSHA := strings.TrimSpace(headRes.stdout)
		aheadHeadRes := runGit(wt.RepoRoot, "rev-list", "--count", "HEAD.."+headSHA)
		if aheadHeadRes.code != 0 {
			return false, false, "", fmt.Errorf("检查 worktree HEAD 超前提交失败: %s", firstNonEmpty(aheadHeadRes.stderr, aheadHeadRes.stdout))
		}
		aheadHeadCount, convErr := strconv.Atoi(strings.TrimSpace(aheadHeadRes.stdout))
		if convErr != nil {
			return false, false, "", fmt.Errorf("解析 worktree HEAD 提交数量失败: %w", convErr)
		}
		if aheadHeadCount > 0 {
			return false, false, "", ErrWorktreeNotClean
		}
	}

	brExists, brErr := branchRefExists(ctx, wt.RepoRoot, wt.Branch)
	if brErr != nil {
		return false, false, "", brErr
	}
	if brExists {
		branchExists = true
		brRef := "refs/heads/" + strings.TrimSpace(wt.Branch)
		shaRes := runGit(wt.RepoRoot, "rev-parse", "--verify", brRef)
		if shaRes.code != 0 {
			return false, false, "", fmt.Errorf("解析分支提交失败: %s", firstNonEmpty(shaRes.stderr, shaRes.stdout))
		}
		branchSHA = strings.TrimSpace(shaRes.stdout)
		aheadRes := runGit(wt.RepoRoot, "rev-list", "--count", "HEAD.."+branchSHA)
		if aheadRes.code != 0 {
			return false, false, "", fmt.Errorf("检查分支超前提交失败: %s", firstNonEmpty(aheadRes.stderr, aheadRes.stdout))
		}
		aheadCount, convErr := strconv.Atoi(strings.TrimSpace(aheadRes.stdout))
		if convErr != nil {
			return false, false, "", fmt.Errorf("解析分支提交数量失败: %w", convErr)
		}
		if aheadCount > 0 {
			return false, false, "", ErrWorktreeNotClean
		}
		ancRes := runGit(wt.RepoRoot, "merge-base", "--is-ancestor", branchSHA, "HEAD")
		if ancRes.code != 0 {
			return false, false, "", fmt.Errorf("检查分支可安全回收失败 (%s): %s", wt.Branch, firstNonEmpty(ancRes.stderr, ancRes.stdout))
		}
	}
	return wtExists, branchExists, branchSHA, nil
}

// CheckClean verifies under the repo lock without modifying session/worktree state that
// wt has no uncommitted files, no ahead commits on actual HEAD (including detached HEAD),
// and no ahead commits on wt.Branch.
func CheckClean(wt *store.WorktreeRecord) error {
	if wt == nil {
		return errors.New("worktree 记录为空")
	}
	unlock := lockRepo(wt.RepoRoot)
	defer unlock()
	_, _, _, err := checkCleanLocked(wt)
	return err
}

// DiscardIfClean verifies under the repo lock that the worktree has neither uncommitted files
// nor commits ahead of main HEAD (on actual HEAD or recorded branch), then performs a non-forced
// worktree removal and conditional branch ref deletion without recursive directory deletion.
func DiscardIfClean(wt *store.WorktreeRecord) error {
	if wt == nil {
		return errors.New("worktree 记录为空")
	}

	unlock := lockRepo(wt.RepoRoot)
	defer unlock()

	wtExists, branchExists, branchSHA, err := checkCleanLocked(wt)
	if err != nil {
		return err
	}

	if rmErr := removeWorktreeSafelyNonForced(context.Background(), wt, wtExists, branchExists, branchSHA); rmErr != nil {
		return rmErr
	}

	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	wt.Status = "discarded"
	wt.PID = 0
	wt.CleanedAt = now
	return nil
}

// removeWorktreeSafelyNonForced performs strictly non-forced Git worktree removal (never --force
// and never os.RemoveAll) followed by conditional branch deletion. Git itself rejects removal if
// any file was created or modified between pre-checks and actual deletion.
func removeWorktreeSafelyNonForced(ctx context.Context, wt *store.WorktreeRecord, wtExists, branchExists bool, expectedBranchSHA string) error {
	if wtExists && strings.TrimSpace(wt.WtPath) != "" {
		rmRes := runGitCtx(ctx, wt.RepoRoot, "worktree", "remove", wt.WtPath)
		if rmRes.code != 0 {
			return fmt.Errorf("非强制移除 worktree 失败: %s", firstNonEmpty(rmRes.stderr, rmRes.stdout))
		}
		if _, err := os.Stat(wt.WtPath); err == nil {
			return fmt.Errorf("移除 worktree 后目录仍存在: %s", wt.WtPath)
		}
	}
	_ = runGitCtx(ctx, wt.RepoRoot, "worktree", "prune")
	if branchExists {
		branch := strings.TrimSpace(wt.Branch)
		if branch != "" {
			brRef := "refs/heads/" + branch
			if expectedSHA := strings.TrimSpace(expectedBranchSHA); expectedSHA != "" {
				delRes := runGitCtx(ctx, wt.RepoRoot, "update-ref", "-d", brRef, expectedSHA)
				if delRes.code != 0 {
					return fmt.Errorf("分支 %s 已偏离预期提交 %s，拒绝删除引用: %s", brRef, expectedSHA, firstNonEmpty(delRes.stderr, delRes.stdout))
				}
			} else {
				brRes := runGitCtx(ctx, wt.RepoRoot, "branch", "-d", branch)
				if brRes.code != 0 {
					return fmt.Errorf("非强制删除分支 %s 失败: %s", brRef, firstNonEmpty(brRes.stderr, brRes.stdout))
				}
			}
		}
	}
	return nil
}

func resolvePathWithExistingParent(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return filepath.Clean(p)
	}
	abs = filepath.Clean(abs)
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(resolved)
	}
	var tail []string
	cur := abs
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs
		}
		tail = append([]string{filepath.Base(cur)}, tail...)
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := append([]string{resolved}, tail...)
			return filepath.Clean(filepath.Join(parts...))
		}
	}
}

func isSameOrSubpath(root, target string) bool {
	r := resolvePathWithExistingParent(root)
	t := resolvePathWithExistingParent(target)
	if runtime.GOOS == "windows" {
		r = strings.ToLower(r)
		t = strings.ToLower(t)
	}
	rel, err := filepath.Rel(r, t)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func isVerifiedOwnedWorktreeDir(wtPath, repoRoot string) (bool, error) {
	linfo, err := os.Lstat(wtPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.IsDir() {
		return false, nil
	}
	dotGitPath := filepath.Join(wtPath, ".git")
	dotGitInfo, err := os.Lstat(dotGitPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	if dotGitInfo.Mode()&os.ModeSymlink != 0 || !dotGitInfo.Mode().IsRegular() || dotGitInfo.Size() > 4096 {
		return false, nil
	}
	rawBytes, err := os.ReadFile(dotGitPath)
	if err != nil {
		return false, err
	}
	line := strings.TrimSpace(string(rawBytes))
	if !strings.HasPrefix(line, "gitdir:") {
		return false, nil
	}
	gitDirRef := strings.TrimSpace(strings.TrimPrefix(line, "gitdir:"))
	if gitDirRef == "" {
		return false, nil
	}
	gitDirNative := filepath.FromSlash(gitDirRef)
	if !filepath.IsAbs(gitDirNative) {
		gitDirNative = filepath.Join(wtPath, gitDirNative)
	}
	resolvedGitDir := resolvePathWithExistingParent(gitDirNative)
	expectedWorktreesRoot := resolvePathWithExistingParent(filepath.Join(repoRoot, ".git", "worktrees"))
	if !isSameOrSubpath(expectedWorktreesRoot, resolvedGitDir) {
		return false, nil
	}
	if runtime.GOOS == "windows" {
		if strings.EqualFold(expectedWorktreesRoot, resolvedGitDir) {
			return false, nil
		}
	} else if expectedWorktreesRoot == resolvedGitDir {
		return false, nil
	}
	return true, nil
}

func removeWorktreeAndConditionalBranch(wt *store.WorktreeRecord, expectedBranchSHA string) error {
	ctx := context.Background()
	if strings.TrimSpace(wt.RepoRoot) == "" {
		return errors.New("主仓库路径为空，拒绝清理 worktree")
	}
	if _, err := os.Stat(wt.RepoRoot); err != nil {
		return fmt.Errorf("主仓库目录不可用，拒绝回退删除: %w", err)
	}
	if _, gitMetaErr := os.Stat(filepath.Join(wt.RepoRoot, ".git")); gitMetaErr != nil {
		return fmt.Errorf("主仓库 Git 元数据不可用，拒绝回退删除: %w", gitMetaErr)
	}

	if strings.TrimSpace(wt.WtPath) != "" {
		_, statErr := os.Lstat(wt.WtPath)
		if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			return fmt.Errorf("检查 worktree 目录失败: %w", statErr)
		}
		dirExists := statErr == nil
		wtReg, regErr := isWorktreeRegisteredPorcelain(ctx, wt.RepoRoot, wt.WtPath)
		if regErr != nil {
			return regErr
		}
		if dirExists && wtReg {
			rmRes := runGit(wt.RepoRoot, "worktree", "remove", "--force", wt.WtPath)
			if rmRes.code != 0 {
				return fmt.Errorf("强制移除 Git worktree 失败: %s", firstNonEmpty(rmRes.stderr, rmRes.stdout))
			}
			_, afterErr := os.Lstat(wt.WtPath)
			if afterErr == nil {
				return fmt.Errorf("Git worktree remove 后目录仍存在，拒绝绕过 Git 强制删除: %s", wt.WtPath)
			}
			if !errors.Is(afterErr, os.ErrNotExist) {
				return fmt.Errorf("校验 worktree 目录移除失败: %w", afterErr)
			}
		} else if dirExists {
			owned, ownErr := isVerifiedOwnedWorktreeDir(wt.WtPath, wt.RepoRoot)
			if ownErr != nil {
				return fmt.Errorf("校验未注册 worktree 目录归属失败: %w", ownErr)
			}
			if !owned {
				return fmt.Errorf("目录 %s 已不再属于主仓库受管 worktree，拒绝递归删除", wt.WtPath)
			}
			if err := safeRemoveDir(wt.WtPath, wt.RepoRoot); err != nil {
				return err
			}
		}
		pruneRes := runGit(wt.RepoRoot, "worktree", "prune")
		if pruneRes.code != 0 {
			return fmt.Errorf("清理 Git worktree 元数据失败: %s", firstNonEmpty(pruneRes.stderr, pruneRes.stdout))
		}
		stillReg, regAfterErr := isWorktreeRegisteredPorcelain(ctx, wt.RepoRoot, wt.WtPath)
		if regAfterErr != nil {
			return regAfterErr
		}
		if stillReg {
			return fmt.Errorf("worktree 仍处于 Git 锁定或注册状态，无法移除: %s", wt.WtPath)
		}
	} else {
		pruneRes := runGit(wt.RepoRoot, "worktree", "prune")
		if pruneRes.code != 0 {
			return fmt.Errorf("清理 Git worktree 元数据失败: %s", firstNonEmpty(pruneRes.stderr, pruneRes.stdout))
		}
	}

	branch := strings.TrimSpace(wt.Branch)
	if branch != "" {
		brExists, brErr := branchRefExists(ctx, wt.RepoRoot, branch)
		if brErr != nil {
			return brErr
		}
		if brExists {
			if expectedSHA := strings.TrimSpace(expectedBranchSHA); expectedSHA != "" {
				delRes := runGit(wt.RepoRoot, "update-ref", "-d", "refs/heads/"+branch, expectedSHA)
				if delRes.code != 0 {
					return fmt.Errorf("分支 refs/heads/%s 已偏离预期提交 %s，拒绝删除未合入引用: %s", branch, expectedSHA, firstNonEmpty(delRes.stderr, delRes.stdout))
				}
			} else {
				brRes := runGit(wt.RepoRoot, "branch", "-D", branch)
				if brRes.code != 0 {
					return fmt.Errorf("强制删除分支 %s 失败: %s", branch, firstNonEmpty(brRes.stderr, brRes.stdout))
				}
			}
			brStillExists, afterErr := branchRefExists(ctx, wt.RepoRoot, branch)
			if afterErr != nil {
				return afterErr
			}
			if brStillExists {
				return fmt.Errorf("分支 refs/heads/%s 删除后依然存在", branch)
			}
		}
	}
	return nil
}

func removeWorktreeAndBranch(wt *store.WorktreeRecord) error {
	return removeWorktreeAndConditionalBranch(wt, "")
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
