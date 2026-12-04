package server

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/remote"
	"agy-captain-desktop/internal/store"
)

const (
	defaultPreviewMaxBytes = 512 * 1024
	hardPreviewMaxBytes    = 1024 * 1024
	maxImageAttachBytes    = 10 * 1024 * 1024
	maxTextAttachBytes     = 512 * 1024
)

// Native desktop shell callback types injected via server.Options from MyGo.
type (
	PickFolderFunc       func(defaultPath, title string) (path string, canceled bool, err error)
	OpenExternalFunc     func(rawURL string) error
	OpenPathFunc         func(rawPath string) error
	ShowItemInFolderFunc func(rawPath string) error
	ApplyThemeFunc       func(pref string)
	ApplyTaskbarFunc     func(running bool, needsAttention bool)
)

// ChatAttachment represents an image or local text file attached to chat.send.
// Accepts both `kind` (v3 frontend protocol) and `type` aliases.
type ChatAttachment struct {
	ID       string `json:"id,omitempty"`
	Kind     string `json:"kind,omitempty"` // "image" | "file"
	Type     string `json:"type,omitempty"` // alias for Kind
	Name     string `json:"name,omitempty"`
	Path     string `json:"path,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
	Data     string `json:"data,omitempty"` // optional base64 or data URL
	Size     int64  `json:"size,omitempty"`
}

func (a ChatAttachment) resolvedKind() string {
	if k := strings.ToLower(strings.TrimSpace(a.Kind)); k != "" {
		return k
	}
	return strings.ToLower(strings.TrimSpace(a.Type))
}

// FilePreviewResult is returned by desktop.readFilePreview (aligned 1:1 with protocol.ts).
type FilePreviewResult struct {
	Path      string `json:"path"`
	Name      string `json:"name"`
	MimeType  string `json:"mimeType"`
	IsImage   bool   `json:"isImage"`
	Size      int64  `json:"size"`
	Data      string `json:"data,omitempty"`
	Text      string `json:"text,omitempty"`
	Truncated bool   `json:"truncated,omitempty"`
}

// WorkspaceFileEntry describes one entry returned by workspace.listFiles.
type WorkspaceFileEntry struct {
	Path  string `json:"path"`
	Name  string `json:"name"`
	IsDir bool   `json:"isDir"`
	Size  int64  `json:"size"`
}

// ValidateExternalURL validates and normalizes an http:// or https:// URL.
func ValidateExternalURL(rawURL string) (string, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return "", errors.New("url 不能为空")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("无效的 URL: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return "", fmt.Errorf("出于安全限制，仅允许打开 http/https 链接（当前协议：%s）", parsed.Scheme)
	}
	if parsed.Host == "" {
		return "", errors.New("URL 缺少有效主机名")
	}
	return parsed.String(), nil
}

// OpenExternalURLNormalized opens an already-validated http/https URL using the OS default browser.
func OpenExternalURLNormalized(normalizedURL string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", normalizedURL)
	case "darwin":
		cmd = exec.Command("open", normalizedURL)
	default:
		cmd = exec.Command("xdg-open", normalizedURL)
	}
	applyHideWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开外部链接失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// OpenExternalURL validates and opens an http:// or https:// URL using the OS default browser.
func OpenExternalURL(rawURL string) error {
	normalized, err := ValidateExternalURL(rawURL)
	if err != nil {
		return err
	}
	return OpenExternalURLNormalized(normalized)
}

// OpenLocalPathResolved opens a pre-resolved existing local file or directory in the OS default app.
func OpenLocalPathResolved(abs string, isDir bool) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		if isDir {
			cmd = exec.Command("explorer.exe", abs)
		} else {
			cmd = exec.Command("rundll32.exe", "shell32.dll,ShellExec_RunDLL", abs)
		}
	case "darwin":
		cmd = exec.Command("open", abs)
	default:
		cmd = exec.Command("xdg-open", abs)
	}
	applyHideWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开本地路径失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// OpenLocalPath opens an existing local file or directory in the OS file manager / default app.
func OpenLocalPath(rawPath string) error {
	abs, info, err := ResolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	return OpenLocalPathResolved(abs, info.IsDir())
}

// ShowItemInFolderResolved reveals a pre-resolved local file or opens a directory in the OS file explorer.
func ShowItemInFolderResolved(abs string, isDir bool) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		if isDir {
			cmd = exec.Command("explorer.exe", abs)
		} else {
			cmd = exec.Command("explorer.exe", "/select,"+abs)
		}
	case "darwin":
		cmd = exec.Command("open", "-R", abs)
	default:
		targetDir := abs
		if !isDir {
			targetDir = filepath.Dir(abs)
		}
		cmd = exec.Command("xdg-open", targetDir)
	}
	applyHideWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("在文件管理器中定位失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

// ShowItemInFolder reveals a local file or directory in the OS file explorer.
func ShowItemInFolder(rawPath string) error {
	abs, info, err := ResolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	return ShowItemInFolderResolved(abs, info.IsDir())
}

// ResolveExistingLocalPath decodes an optional file:/// URI and checks that the local path exists.
func ResolveExistingLocalPath(rawPath string) (string, os.FileInfo, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return "", nil, errors.New("路径不能为空")
	}

	resolved := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		p, err := DecodeFileURIToPath(trimmed)
		if err != nil {
			return "", nil, err
		}
		resolved = p
	}

	abs, err := filepath.Abs(resolved)
	if err != nil {
		return "", nil, fmt.Errorf("解析本地路径失败: %w", err)
	}
	abs = filepath.Clean(abs)
	info, err := os.Stat(abs)
	if err != nil {
		return "", nil, fmt.Errorf("目标路径不存在: %s", abs)
	}
	return abs, info, nil
}

// DecodeFileURIToPath safely decodes a local file:/// URI into a cleaned OS file path.
func DecodeFileURIToPath(rawURI string) (string, error) {
	u, err := url.Parse(rawURI)
	if err != nil {
		return "", fmt.Errorf("无效的 file:/// URI: %w", err)
	}
	if !strings.EqualFold(u.Scheme, "file") {
		return "", errors.New("仅支持 file:/// 本地文件 URI")
	}
	if u.Host != "" && !strings.EqualFold(u.Host, "localhost") {
		return "", errors.New("不支持远程主机 file URI")
	}

	decodedPath, err := url.PathUnescape(u.Path)
	if err != nil {
		return "", fmt.Errorf("无法解码 file:/// 路径: %w", err)
	}
	if runtime.GOOS == "windows" {
		if len(decodedPath) >= 3 && decodedPath[0] == '/' && isASCIIAlpha(decodedPath[1]) && decodedPath[2] == ':' {
			decodedPath = decodedPath[1:]
		}
		decodedPath = filepath.FromSlash(decodedPath)
	}
	if strings.TrimSpace(decodedPath) == "" {
		return "", errors.New("file:/// 路径为空")
	}
	return filepath.Clean(decodedPath), nil
}

func localPathToFileURI(absPath string) string {
	slash := filepath.ToSlash(filepath.Clean(absPath))
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	u := url.URL{Scheme: "file", Path: slash}
	return u.String()
}

func isASCIIAlpha(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func isPathInside(root, target string) bool {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	absTarget, err := filepath.Abs(target)
	if err != nil {
		return false
	}
	absRoot = filepath.Clean(absRoot)
	absTarget = filepath.Clean(absTarget)

	if runtime.GOOS == "windows" {
		lowRoot := strings.ToLower(absRoot)
		lowTarget := strings.ToLower(absTarget)
		if lowTarget == lowRoot {
			return true
		}
		sep := string(filepath.Separator)
		if !strings.HasSuffix(lowRoot, sep) {
			lowRoot += sep
		}
		return strings.HasPrefix(lowTarget, lowRoot)
	}

	rel, err := filepath.Rel(absRoot, absTarget)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return false
	}
	return true
}

func isInsideDirTree(dirPath, rawTarget string) bool {
	trimmedDir := strings.TrimSpace(dirPath)
	trimmedTarget := strings.TrimSpace(rawTarget)
	if trimmedDir == "" || trimmedTarget == "" {
		return false
	}
	absDir, err := filepath.Abs(trimmedDir)
	if err != nil {
		absDir = filepath.Clean(trimmedDir)
	} else {
		absDir = filepath.Clean(absDir)
	}
	absTarget, err := filepath.Abs(trimmedTarget)
	if err != nil {
		absTarget = filepath.Clean(trimmedTarget)
	} else {
		absTarget = filepath.Clean(absTarget)
	}
	if isPathInside(absDir, absTarget) {
		return true
	}

	realDir := absDir
	if r, rErr := filepath.EvalSymlinks(absDir); rErr == nil {
		realDir = filepath.Clean(r)
	}
	if realTarget, rErr := filepath.EvalSymlinks(absTarget); rErr == nil {
		if isPathInside(realDir, filepath.Clean(realTarget)) || isPathInside(absDir, filepath.Clean(realTarget)) {
			return true
		}
	} else if parentReal, pErr := filepath.EvalSymlinks(filepath.Dir(absTarget)); pErr == nil {
		candidate := filepath.Join(filepath.Clean(parentReal), filepath.Base(absTarget))
		if isPathInside(realDir, candidate) || isPathInside(absDir, candidate) {
			return true
		}
	}
	return false
}

func isInsideRemoteSecretsDir(st *store.Store, rawTarget string) bool {
	if st == nil {
		return false
	}
	return isInsideDirTree(remote.SecretsDir(st.DataDir()), rawTarget)
}

func isInsideStoreDataDir(st *store.Store, rawTarget string) bool {
	if st == nil {
		return false
	}
	return isInsideDirTree(st.DataDir(), rawTarget)
}

func isPathInAnyRoot(roots []string, target string) bool {
	for _, root := range roots {
		if isPathInside(root, target) {
			return true
		}
	}
	return false
}

const previewRootsCacheTTL = 5 * time.Second

type cachedPreviewRootsEntry struct {
	candidates []string
	normalized []string
	realRoots  []string
	expiresAt  time.Time
}

var (
	previewRootsMu    sync.Mutex
	previewRootsCache = make(map[*store.Store]cachedPreviewRootsEntry)
)

func collectAllowedPreviewRoots(st *store.Store) ([]string, []string) {
	var candidates []string
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		candidates = append(candidates, filepath.Join(home, ".gemini", "antigravity", "brain"))
	}
	if st != nil {
		settings := st.GetSettings()
		for _, kp := range settings.KnownProjects {
			if strings.TrimSpace(kp.Path) != "" {
				candidates = append(candidates, kp.Path)
			}
		}
		for _, c := range st.ListCaptains() {
			if strings.TrimSpace(c.DriveDir) != "" {
				candidates = append(candidates, c.DriveDir)
			}
			if strings.TrimSpace(c.DefaultWorkspacePath) != "" {
				candidates = append(candidates, c.DefaultWorkspacePath)
			}
			candidates = append(candidates, c.AdditionalDirs...)
		}
		for _, j := range st.ListJams() {
			if strings.TrimSpace(j.WorkspacePath) != "" {
				candidates = append(candidates, j.WorkspacePath)
			}
			candidates = append(candidates, j.AdditionalDirs...)
		}
		for _, w := range st.ListWorktrees() {
			if strings.TrimSpace(w.WtPath) != "" {
				candidates = append(candidates, w.WtPath)
			}
			if strings.TrimSpace(w.RepoRoot) != "" {
				candidates = append(candidates, w.RepoRoot)
			}
		}
	}

	now := time.Now()
	previewRootsMu.Lock()
	if entry, ok := previewRootsCache[st]; ok && now.Before(entry.expiresAt) && slices.Equal(entry.candidates, candidates) {
		normCopy := slices.Clone(entry.normalized)
		realCopy := slices.Clone(entry.realRoots)
		previewRootsMu.Unlock()
		return normCopy, realCopy
	}
	previewRootsMu.Unlock()

	seen := make(map[string]bool, len(candidates))
	normalized := make([]string, 0, len(candidates))
	realRoots := make([]string, 0, len(candidates))
	for _, r := range candidates {
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			continue
		}
		absRoot, err := filepath.Abs(trimmed)
		if err != nil {
			continue
		}
		absRoot = filepath.Clean(absRoot)
		if store.IsRestrictedSystemDir(absRoot) {
			continue
		}
		key := strings.ToLower(absRoot)
		if seen[key] {
			continue
		}
		seen[key] = true
		normalized = append(normalized, absRoot)
		if realRoot, err := filepath.EvalSymlinks(absRoot); err == nil {
			realRoots = append(realRoots, filepath.Clean(realRoot))
		}
	}

	previewRootsMu.Lock()
	if len(previewRootsCache) > 64 {
		clear(previewRootsCache)
	}
	previewRootsCache[st] = cachedPreviewRootsEntry{
		candidates: candidates,
		normalized: slices.Clone(normalized),
		realRoots:  slices.Clone(realRoots),
		expiresAt:  time.Now().Add(previewRootsCacheTTL),
	}
	previewRootsMu.Unlock()

	return normalized, realRoots
}

func isImageExt(ext string) bool {
	switch strings.ToLower(strings.TrimSpace(ext)) {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg":
		return true
	default:
		return false
	}
}

// isSafeExternalImageExt allows only standard raster image formats dragged by the user
// from outside the workspace (e.g. Desktop/Downloads), excluding scriptable XML like SVG.
func isSafeExternalImageExt(ext string) bool {
	switch strings.ToLower(strings.TrimSpace(ext)) {
	case ".png", ".jpg", ".jpeg", ".webp", ".gif":
		return true
	default:
		return false
	}
}

func isSafeRasterImageContent(data []byte) bool {
	if len(data) == 0 {
		return false
	}
	detected := strings.ToLower(strings.TrimSpace(http.DetectContentType(data)))
	switch detected {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}

func detectMimeForPath(path string, data []byte) string {
	ext := strings.ToLower(filepath.Ext(path))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".ts", ".tsx":
		return "text/typescript; charset=utf-8"
	case ".js", ".jsx", ".mjs", ".cjs":
		return "text/javascript; charset=utf-8"
	case ".go":
		return "text/x-go; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".yaml", ".yml":
		return "text/yaml; charset=utf-8"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	}
	if ext != "" {
		if mt := mime.TypeByExtension(ext); mt != "" {
			return mt
		}
	}
	if len(data) > 0 {
		return http.DetectContentType(data)
	}
	return "application/octet-stream"
}

// readFilePreview safely reads a local text or image file inside allowed workspace/drive/brain roots,
// and for local sessions also allows user-dropped raster images (png/jpg/jpeg/webp/gif <= 10 MiB) outside
// the workspace while strictly blocking restricted system directories, remote secrets, and non-image escapes.
func readFilePreview(st *store.Store, rawPath string, maxBytes int) (*FilePreviewResult, *RPCError) {
	return readFilePreviewWithOptions(st, rawPath, maxBytes, true)
}

func readFilePreviewForSession(ctx context.Context, st *store.Store, rawPath string, maxBytes int) (*FilePreviewResult, *RPCError) {
	return readFilePreviewWithOptions(st, rawPath, maxBytes, !isRemoteSession(ctx))
}

func readFilePreviewWithOptions(st *store.Store, rawPath string, maxBytes int, allowExternal bool) (*FilePreviewResult, *RPCError) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "文件路径不能为空"}
	}

	localPath := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		decoded, err := DecodeFileURIToPath(trimmed)
		if err != nil {
			return nil, &RPCError{Code: "INVALID_PARAMS", Message: err.Error()}
		}
		localPath = decoded
	}

	absLocal, err := filepath.Abs(localPath)
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "无法解析目标文件路径"}
	}
	absLocal = filepath.Clean(absLocal)

	if store.IsRestrictedSystemDir(absLocal) || store.IsRestrictedSystemDir(filepath.Dir(absLocal)) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "拒绝读取受限系统目录中的文件"}
	}
	if isInsideRemoteSecretsDir(st, absLocal) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "拒绝访问远程密钥与设备凭证目录"}
	}

	allowedRoots, realRoots := collectAllowedPreviewRoots(st)
	inside := isPathInAnyRoot(allowedRoots, absLocal)

	allowExternalImage := allowExternal && !inside && isSafeExternalImageExt(filepath.Ext(absLocal))
	if !inside && !allowExternalImage {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "目标文件不在允许的工作区或船长 Drive 目录内"}
	}

	if _, err := os.Stat(absLocal); err != nil {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("目标文件不存在: %s", absLocal)}
	}

	realTarget, err := filepath.EvalSymlinks(absLocal)
	if err != nil {
		return nil, &RPCError{Code: "NOT_FOUND", Message: "无法解析目标文件真实路径"}
	}
	realTarget = filepath.Clean(realTarget)

	if store.IsRestrictedSystemDir(realTarget) || store.IsRestrictedSystemDir(filepath.Dir(realTarget)) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "拒绝读取指向受限系统目录的文件"}
	}
	if isInsideRemoteSecretsDir(st, realTarget) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "符号链接逃逸：拒绝访问远程密钥目录"}
	}

	if allowExternalImage {
		if !isSafeExternalImageExt(filepath.Ext(realTarget)) {
			return nil, &RPCError{Code: "FORBIDDEN", Message: "符号链接逃逸：工作区外仅允许读取受支持的 raster 图片文件"}
		}
	} else if !isPathInAnyRoot(realRoots, realTarget) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "符号链接逃逸：目标文件真实路径不在允许的目录内"}
	}

	info, err := os.Stat(realTarget)
	if err != nil || info.IsDir() {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "目标路径不是有效文件"}
	}

	ext := strings.ToLower(filepath.Ext(realTarget))
	if isImageExt(ext) {
		if info.Size() > maxImageAttachBytes {
			return nil, &RPCError{Code: "PAYLOAD_TOO_LARGE", Message: "图片体积超过 10 MiB 预览限制"}
		}
		buf, err := os.ReadFile(realTarget)
		if err != nil {
			return nil, &RPCError{Code: "READ_ERROR", Message: fmt.Sprintf("读取图片失败: %v", err)}
		}
		if allowExternalImage && !isSafeRasterImageContent(buf) {
			return nil, &RPCError{Code: "FORBIDDEN", Message: "文件内容不是有效的 PNG/JPEG/WebP/GIF 图片"}
		}
		mt := detectMimeForPath(realTarget, buf)
		res := &FilePreviewResult{
			Path:     realTarget,
			Name:     filepath.Base(realTarget),
			MimeType: mt,
			IsImage:  true,
			Size:     info.Size(),
			Data:     fmt.Sprintf("data:%s;base64,%s", mt, base64.StdEncoding.EncodeToString(buf)),
		}
		if ext == ".svg" && utf8.Valid(buf) {
			res.Text = string(buf)
		}
		return res, nil
	}

	if maxBytes <= 0 {
		maxBytes = defaultPreviewMaxBytes
	}
	if maxBytes > hardPreviewMaxBytes {
		maxBytes = hardPreviewMaxBytes
	}

	f, err := os.Open(realTarget)
	if err != nil {
		return nil, &RPCError{Code: "READ_ERROR", Message: fmt.Sprintf("打开文件失败: %v", err)}
	}
	defer f.Close()

	buf := make([]byte, maxBytes+1)
	n, readErr := f.Read(buf)
	if readErr != nil && n == 0 && !errors.Is(readErr, os.ErrClosed) {
		if !strings.Contains(readErr.Error(), "EOF") {
			return nil, &RPCError{Code: "READ_ERROR", Message: fmt.Sprintf("读取文件失败: %v", readErr)}
		}
	}
	truncated := false
	if n > maxBytes {
		n = maxBytes
		truncated = true
	}
	data := buf[:n]

	isBinary := false
	for _, b := range data {
		if b == 0 {
			isBinary = true
			break
		}
	}
	if !isBinary && !utf8.Valid(data) {
		isBinary = true
	}

	mt := detectMimeForPath(realTarget, data)
	res := &FilePreviewResult{
		Path:      realTarget,
		Name:      filepath.Base(realTarget),
		MimeType:  mt,
		IsImage:   false,
		Size:      info.Size(),
		Truncated: truncated,
	}
	if !isBinary {
		res.Text = string(data)
	}
	return res, nil
}

// listWorkspaceFiles lists relative paths inside dir via bounded breadth-first search
// so top-level and shallow source files surface ahead of deep dot/vendor trees.
func listWorkspaceFiles(rawDir, query string, limit int) (string, []WorkspaceFileEntry, bool, *RPCError) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" {
		return "", nil, false, &RPCError{Code: "INVALID_PARAMS", Message: "工作区路径不能为空"}
	}
	absDir, err := filepath.Abs(trimmed)
	if err != nil {
		return "", nil, false, &RPCError{Code: "INVALID_WORKSPACE", Message: "无效的工作区路径"}
	}
	absDir = filepath.Clean(absDir)
	if store.IsRestrictedSystemDir(absDir) {
		return "", nil, false, &RPCError{Code: "FORBIDDEN", Message: fmt.Sprintf("拒绝遍历受限系统目录: %s", absDir)}
	}
	info, err := os.Stat(absDir)
	if err != nil || !info.IsDir() {
		return "", nil, false, &RPCError{Code: "INVALID_WORKSPACE", Message: fmt.Sprintf("目录不存在或不是有效目录: %s", absDir)}
	}

	if limit <= 0 {
		limit = 200
	}
	if limit > 1000 {
		limit = 1000
	}

	realRoot, err := filepath.EvalSymlinks(absDir)
	if err != nil {
		realRoot = absDir
	}

	q := strings.ToLower(strings.TrimSpace(query))
	skipDirs := map[string]bool{
		".git":         true,
		"node_modules": true,
		".worktrees":   true,
		"dist":         true,
		"build":        true,
		"target":       true,
		"__pycache__":  true,
		".venv":        true,
		"venv":         true,
		".next":        true,
		".cache":       true,
		".idea":        true,
		".vscode":      true,
	}

	maxBFSDepth := 8
	maxBFSScanned := 6000
	var deadline time.Time
	if q != "" {
		maxBFSDepth = 16
		maxBFSScanned = 25000
		deadline = time.Now().Add(2 * time.Second)
	}
	type bfsDir struct {
		abs   string
		rel   string
		depth int
	}
	type scoredEntry struct {
		entry WorkspaceFileEntry
		depth int
		score int
	}

	scoreMatch := func(entry WorkspaceFileEntry, depth int) int {
		if q == "" {
			// When unfiltered, prefer shallow non-hidden files/dirs over deep or dot-prefixed entries.
			s := depth * 100
			if strings.HasPrefix(entry.Path, ".") {
				s += 500
			}
			if entry.IsDir {
				s += 5
			}
			return s
		}
		nameLow := strings.ToLower(entry.Name)
		pathLow := strings.ToLower(entry.Path)
		if nameLow == q {
			return depth
		}
		if strings.HasPrefix(nameLow, q) {
			return 100 + depth
		}
		if strings.Contains(nameLow, q) {
			return 200 + depth
		}
		if strings.HasPrefix(pathLow, q) {
			return 300 + depth
		}
		return 400 + depth
	}

	queue := []bfsDir{{abs: absDir, rel: "", depth: 0}}
	var candidates []scoredEntry
	scanned := 0
	truncated := false
	stopScan := false

	scanDirectory := func(cur bfsDir) {
		f, openErr := os.Open(cur.abs)
		if openErr != nil {
			return
		}
		defer f.Close()

		for {
			if !deadline.IsZero() && time.Now().After(deadline) {
				truncated = true
				stopScan = true
				return
			}
			batch, readErr := f.ReadDir(256)
			if len(batch) == 0 {
				if readErr != nil && !errors.Is(readErr, io.EOF) {
					return
				}
				return
			}
			for _, d := range batch {
				if scanned >= maxBFSScanned {
					truncated = true
					stopScan = true
					return
				}
				name := d.Name()
				if name == "" || name == "." || name == ".." {
					continue
				}
				fullPath := filepath.Join(cur.abs, name)
				isDir := d.IsDir()
				if d.Type()&fs.ModeSymlink != 0 {
					resolved, rErr := filepath.EvalSymlinks(fullPath)
					if rErr != nil || !isPathInside(realRoot, resolved) {
						continue
					}
					if targetInfo, sErr := os.Stat(resolved); sErr == nil {
						isDir = targetInfo.IsDir()
					}
				}
				if isDir && skipDirs[strings.ToLower(name)] {
					continue
				}
				relPath := name
				if cur.rel != "" {
					relPath = cur.rel + "/" + name
				}
				scanned++

				if isDir {
					if cur.depth+1 < maxBFSDepth {
						queue = append(queue, bfsDir{abs: fullPath, rel: relPath, depth: cur.depth + 1})
					} else {
						truncated = true
					}
				}

				if q != "" && !strings.Contains(strings.ToLower(relPath), q) {
					continue
				}
				var size int64
				if !isDir {
					if fi, fErr := d.Info(); fErr == nil {
						size = fi.Size()
					}
				}
				entry := WorkspaceFileEntry{
					Path:  relPath,
					Name:  name,
					IsDir: isDir,
					Size:  size,
				}
				candidates = append(candidates, scoredEntry{
					entry: entry,
					depth: cur.depth + 1,
					score: scoreMatch(entry, cur.depth+1),
				})
				if q == "" && cur.depth >= 2 && len(candidates) >= limit*4 {
					truncated = true
					stopScan = true
					return
				}
			}
			if errors.Is(readErr, io.EOF) {
				return
			}
		}
	}

	for len(queue) > 0 && !stopScan {
		if scanned >= maxBFSScanned || (!deadline.IsZero() && time.Now().After(deadline)) {
			truncated = true
			break
		}
		cur := queue[0]
		queue = queue[1:]
		scanDirectory(cur)
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].score != candidates[j].score {
			return candidates[i].score < candidates[j].score
		}
		if candidates[i].entry.IsDir != candidates[j].entry.IsDir {
			return candidates[i].entry.IsDir
		}
		return candidates[i].entry.Path < candidates[j].entry.Path
	})

	if len(candidates) > limit {
		candidates = candidates[:limit]
		truncated = true
	}
	entries := make([]WorkspaceFileEntry, len(candidates))
	for i, c := range candidates {
		entries[i] = c.entry
	}
	return absDir, entries, truncated, nil
}

// buildPromptBlocks converts user text and multimodal attachments into ACP ContentBlocks (local policy).
func buildPromptBlocks(text string, attachments []ChatAttachment) ([]acp.ContentBlock, error) {
	return buildPromptBlocksWithPolicy(context.Background(), nil, text, attachments)
}

func buildPromptBlocksWithPolicy(ctx context.Context, st *store.Store, text string, attachments []ChatAttachment) ([]acp.ContentBlock, error) {
	isRemote := isRemoteSession(ctx)
	blocks := make([]acp.ContentBlock, 0, len(attachments)+1)
	if strings.TrimSpace(text) != "" {
		blocks = append(blocks, acp.ContentBlock{
			Type: "text",
			Text: text,
		})
	}

	buildImageBlockFromPath := func(rawPath, explicitMime string) (acp.ContentBlock, error) {
		absPath, info, err := resolveSafeAttachmentPathWithPolicy(st, isRemote, rawPath)
		if err != nil {
			return acp.ContentBlock{}, err
		}
		if info.IsDir() {
			return acp.ContentBlock{}, fmt.Errorf("图片附件不能是目录: %s", absPath)
		}
		if info.Size() > maxImageAttachBytes {
			return acp.ContentBlock{}, fmt.Errorf("图片附件超过 10 MiB 上限: %s", filepath.Base(absPath))
		}
		raw, err := os.ReadFile(absPath)
		if err != nil {
			return acp.ContentBlock{}, fmt.Errorf("读取图片附件失败 (%s): %w", filepath.Base(absPath), err)
		}
		if !isSafeRasterImageContent(raw) && strings.ToLower(filepath.Ext(absPath)) != ".svg" {
			return acp.ContentBlock{}, fmt.Errorf("图片附件内容无效 (%s)", filepath.Base(absPath))
		}
		mimeType := strings.TrimSpace(explicitMime)
		if mimeType == "" {
			mimeType = detectMimeForPath(absPath, raw)
		}
		return acp.ContentBlock{
			Type:     "image",
			MimeType: mimeType,
			Data:     base64.StdEncoding.EncodeToString(raw),
		}, nil
	}

	for _, att := range attachments {
		kind := att.resolvedKind()
		if (kind == "file" || kind == "resource") && strings.TrimSpace(att.Data) == "" && strings.TrimSpace(att.Path) != "" && isSafeExternalImageExt(filepath.Ext(att.Path)) {
			// Safely promote dropped raster image paths to image blocks instead of failing UTF-8 check.
			kind = "image"
		}

		switch kind {
		case "image":
			mimeType := strings.TrimSpace(att.MimeType)
			b64Data := strings.TrimSpace(att.Data)

			if b64Data != "" {
				// Strip optional data URL prefix: data:image/png;base64,XXXX
				if strings.HasPrefix(strings.ToLower(b64Data), "data:") {
					if commaIdx := strings.IndexByte(b64Data, ','); commaIdx > 0 {
						meta := b64Data[5:commaIdx]
						if semiIdx := strings.IndexByte(meta, ';'); semiIdx > 0 && mimeType == "" {
							mimeType = strings.TrimSpace(meta[:semiIdx])
						} else if mimeType == "" {
							mimeType = strings.TrimSpace(meta)
						}
						b64Data = strings.TrimSpace(b64Data[commaIdx+1:])
					}
				}
				if mimeType == "" {
					mimeType = "image/png"
				}
				blocks = append(blocks, acp.ContentBlock{
					Type:     "image",
					MimeType: mimeType,
					Data:     b64Data,
				})
				continue
			}

			if strings.TrimSpace(att.Path) == "" {
				continue
			}
			imgBlock, err := buildImageBlockFromPath(att.Path, mimeType)
			if err != nil {
				return nil, err
			}
			blocks = append(blocks, imgBlock)

		case "file", "resource":
			if strings.TrimSpace(att.Path) == "" && strings.TrimSpace(att.Data) == "" {
				continue
			}
			if strings.TrimSpace(att.Path) != "" {
				absPath, info, err := resolveSafeAttachmentPathWithPolicy(st, isRemote, att.Path)
				if err != nil {
					return nil, err
				}
				if info.IsDir() {
					return nil, fmt.Errorf("文件附件不能是目录: %s", absPath)
				}
				if info.Size() > maxTextAttachBytes {
					return nil, fmt.Errorf("文本附件超过 512 KiB 上限: %s", filepath.Base(absPath))
				}
				raw, err := os.ReadFile(absPath)
				if err != nil {
					return nil, fmt.Errorf("读取文本附件失败 (%s): %w", filepath.Base(absPath), err)
				}
				if !utf8.Valid(raw) {
					return nil, fmt.Errorf("附件不是有效的 UTF-8 文本文件: %s", filepath.Base(absPath))
				}
				mimeType := strings.TrimSpace(att.MimeType)
				if mimeType == "" {
					mimeType = detectMimeForPath(absPath, raw)
				}
				blocks = append(blocks, acp.ContentBlock{
					Type: "resource",
					Resource: &acp.EmbeddedResource{
						URI:      localPathToFileURI(absPath),
						MimeType: mimeType,
						Text:     string(raw),
					},
				})
				continue
			}

			name := strings.TrimSpace(att.Name)
			if name == "" {
				name = "attachment.txt"
			}
			mimeType := strings.TrimSpace(att.MimeType)
			if mimeType == "" {
				mimeType = "text/plain; charset=utf-8"
			}
			blocks = append(blocks, acp.ContentBlock{
				Type: "resource",
				Resource: &acp.EmbeddedResource{
					URI:      "inline://" + url.PathEscape(name),
					MimeType: mimeType,
					Text:     att.Data,
				},
			})
		}
	}

	if len(blocks) == 0 {
		return nil, errors.New("消息内容与有效附件不能同时为空")
	}
	return blocks, nil
}

func resolveSafeAttachmentPathWithPolicy(st *store.Store, isRemote bool, rawPath string) (string, os.FileInfo, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return "", nil, errors.New("附件路径不能为空")
	}
	if strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		decoded, err := DecodeFileURIToPath(trimmed)
		if err != nil {
			return "", nil, err
		}
		trimmed = decoded
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", nil, fmt.Errorf("无效的附件路径: %w", err)
	}
	abs = filepath.Clean(abs)
	if store.IsRestrictedSystemDir(abs) || store.IsRestrictedSystemDir(filepath.Dir(abs)) {
		return "", nil, fmt.Errorf("出于安全限制，拒绝读取受限系统目录附件: %s", abs)
	}
	if isInsideRemoteSecretsDir(st, abs) || (isRemote && isInsideStoreDataDir(st, abs)) {
		return "", nil, errors.New("出于安全限制，拒绝将本机配置或密钥目录作为附件读取")
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", nil, fmt.Errorf("附件文件不存在: %s", abs)
	}
	realPath, err := filepath.EvalSymlinks(abs)
	if err == nil {
		realPath = filepath.Clean(realPath)
		if store.IsRestrictedSystemDir(realPath) || store.IsRestrictedSystemDir(filepath.Dir(realPath)) {
			return "", nil, fmt.Errorf("出于安全限制，拒绝读取指向系统目录的附件: %s", realPath)
		}
		if isInsideRemoteSecretsDir(st, realPath) || (isRemote && isInsideStoreDataDir(st, realPath)) {
			return "", nil, errors.New("出于安全限制，拒绝读取指向配置或密钥目录的附件")
		}
		abs = realPath
	}
	if isRemote {
		allowedRoots, realRoots := collectAllowedPreviewRoots(st)
		if !isPathInAnyRoot(allowedRoots, abs) && !isPathInAnyRoot(realRoots, abs) {
			return "", nil, errors.New("远程附件路径必须在已注册的工作区或船长 Drive 目录内，其他文件请内联发送内容")
		}
	}
	return abs, info, nil
}

func isPathAllowedForRemoteWorkspaceList(st *store.Store, rawDir string) bool {
	if isInsideRemoteSecretsDir(st, rawDir) || isInsideStoreDataDir(st, rawDir) {
		return false
	}
	abs, err := filepath.Abs(strings.TrimSpace(rawDir))
	if err != nil {
		return false
	}
	abs = filepath.Clean(abs)
	realDir := abs
	if r, rErr := filepath.EvalSymlinks(abs); rErr == nil {
		realDir = filepath.Clean(r)
	}
	allowedRoots, realRoots := collectAllowedPreviewRoots(st)
	return isPathInAnyRoot(allowedRoots, abs) || isPathInAnyRoot(realRoots, realDir)
}

// HostBrowseRoot describes a quick-jump root directory for remote directory browsing.
type HostBrowseRoot struct {
	Label string `json:"label"`
	Path  string `json:"path"`
	Kind  string `json:"kind"` // "home" | "project" | "drive"
}

// HostBrowseEntry describes a subdirectory in host.browseDir.
type HostBrowseEntry struct {
	Name       string `json:"name"`
	Path       string `json:"path"`
	IsDir      bool   `json:"isDir"`
	IsGit      bool   `json:"isGit"`
	Selectable bool   `json:"selectable"`
}

// HostBrowseResult is returned by host.browseDir.
type HostBrowseResult struct {
	Path       string            `json:"path"`
	ParentPath string            `json:"parentPath,omitempty"`
	Selectable bool              `json:"selectable"`
	Roots      []HostBrowseRoot  `json:"roots"`
	Entries    []HostBrowseEntry `json:"entries"`
}

func collectHostBrowseRoots(st *store.Store) []HostBrowseRoot {
	var roots []HostBrowseRoot
	seen := make(map[string]bool)
	add := func(label, p, kind string) {
		abs, err := filepath.Abs(strings.TrimSpace(p))
		if err != nil {
			return
		}
		abs = filepath.Clean(abs)
		if isInsideRemoteSecretsDir(st, abs) || isInsideStoreDataDir(st, abs) {
			return
		}
		key := strings.ToLower(abs)
		if seen[key] {
			return
		}
		if info, err := os.Stat(abs); err != nil || !info.IsDir() {
			return
		}
		seen[key] = true
		roots = append(roots, HostBrowseRoot{Label: label, Path: abs, Kind: kind})
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		add("主目录", home, "home")
	}
	if st != nil {
		for _, kp := range st.GetSettings().KnownProjects {
			if strings.TrimSpace(kp.Path) != "" {
				name := strings.TrimSpace(kp.Name)
				if name == "" {
					name = filepath.Base(kp.Path)
				}
				add(name, kp.Path, "project")
			}
		}
	}
	if runtime.GOOS == "windows" {
		for c := 'C'; c <= 'Z'; c++ {
			drv := fmt.Sprintf("%c:\\", c)
			if info, err := os.Stat(drv); err == nil && info.IsDir() {
				add(fmt.Sprintf("%c:", c), drv, "drive")
			}
		}
	} else {
		add("/", "/", "drive")
	}
	return roots
}

func isBrowseContainerRoot(cleaned string) bool {
	slash := strings.ToLower(strings.TrimRight(strings.ReplaceAll(cleaned, `\`, "/"), "/"))
	if slash == "" || slash == "/users" || slash == "/volumes" {
		return true
	}
	return len(slash) == 2 && slash[0] >= 'a' && slash[0] <= 'z' && slash[1] == ':'
}

func browseHostDirectories(st *store.Store, rawPath string) (*HostBrowseResult, *RPCError) {
	roots := collectHostBrowseRoots(st)
	target := strings.TrimSpace(rawPath)
	if target == "" {
		if len(roots) > 0 {
			target = roots[0].Path
		} else if home, err := os.UserHomeDir(); err == nil {
			target = home
		}
	}
	if target == "" {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "无法确定可浏览的起始目录"}
	}
	abs, err := filepath.Abs(target)
	if err != nil {
		return nil, &RPCError{Code: "INVALID_PARAMS", Message: "无效目录路径"}
	}
	abs = filepath.Clean(abs)
	if isInsideRemoteSecretsDir(st, abs) || isInsideStoreDataDir(st, abs) {
		return nil, &RPCError{Code: "FORBIDDEN", Message: "禁止浏览应用内部数据与远程密钥目录"}
	}
	containerRoot := isBrowseContainerRoot(abs)
	if store.IsRestrictedSystemDir(abs) && !containerRoot {
		return nil, &RPCError{Code: "FORBIDDEN", Message: fmt.Sprintf("禁止浏览受限系统目录: %s", abs)}
	}
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return nil, &RPCError{Code: "NOT_FOUND", Message: fmt.Sprintf("目录不存在: %s", abs)}
	}
	if realAbs, rErr := filepath.EvalSymlinks(abs); rErr == nil {
		realAbs = filepath.Clean(realAbs)
		if isInsideRemoteSecretsDir(st, realAbs) || isInsideStoreDataDir(st, realAbs) {
			return nil, &RPCError{Code: "FORBIDDEN", Message: "禁止浏览指向内部数据目录的符号链接"}
		}
		if store.IsRestrictedSystemDir(realAbs) && !isBrowseContainerRoot(realAbs) {
			return nil, &RPCError{Code: "FORBIDDEN", Message: "禁止浏览指向受限系统目录的符号链接"}
		}
	}

	dirEntries, err := os.ReadDir(abs)
	if err != nil {
		return nil, &RPCError{Code: "READ_ERROR", Message: fmt.Sprintf("读取目录失败: %v", err)}
	}

	entries := make([]HostBrowseEntry, 0, len(dirEntries))
	for _, de := range dirEntries {
		name := de.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if !de.IsDir() {
			if de.Type()&os.ModeSymlink != 0 {
				if fi, sErr := os.Stat(filepath.Join(abs, name)); sErr != nil || !fi.IsDir() {
					continue
				}
			} else {
				continue
			}
		}
		childPath := filepath.Join(abs, name)
		if isInsideRemoteSecretsDir(st, childPath) || isInsideStoreDataDir(st, childPath) {
			continue
		}
		if store.IsRestrictedSystemDir(childPath) && !isBrowseContainerRoot(childPath) {
			continue
		}
		_, gitErr := os.Stat(filepath.Join(childPath, ".git"))
		entries = append(entries, HostBrowseEntry{
			Name:       name,
			Path:       childPath,
			IsDir:      true,
			IsGit:      gitErr == nil,
			Selectable: store.ValidateWorkspaceDir(childPath) == nil,
		})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].IsGit != entries[j].IsGit {
			return entries[i].IsGit
		}
		return strings.ToLower(entries[i].Name) < strings.ToLower(entries[j].Name)
	})

	parent := filepath.Dir(abs)
	if strings.EqualFold(filepath.Clean(parent), abs) {
		parent = ""
	}
	return &HostBrowseResult{
		Path:       abs,
		ParentPath: parent,
		Selectable: store.ValidateWorkspaceDir(abs) == nil,
		Roots:      roots,
		Entries:    entries,
	}, nil
}
