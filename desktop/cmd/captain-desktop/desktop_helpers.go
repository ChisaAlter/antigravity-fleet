package main

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"

	"github.com/egoist/mygo"
)

// DesktopShellHelpers provides native MyGo Shell / Dialog operations with safe
// validation, home-directory fallback (never landing in System32), and OS
// fallback when the native event loop is not running (e.g. headless mode).
type DesktopShellHelpers struct {
	window func() *mygo.Window
}

// NewDesktopShellHelpers creates native desktop shell helpers bound to a window getter.
func NewDesktopShellHelpers(windowGetter func() *mygo.Window) *DesktopShellHelpers {
	return &DesktopShellHelpers{window: windowGetter}
}

func (h *DesktopShellHelpers) parentWindow() *mygo.Window {
	if h == nil || h.window == nil {
		return nil
	}
	w := h.window()
	if w == nil || w.IsDestroyed() {
		return nil
	}
	return w
}

// PickFolder opens a native folder picker dialog rooted at a safe directory
// (falling back to os.UserHomeDir() and never landing in System32).
func (h *DesktopShellHelpers) PickFolder(defaultPath, title string) (string, bool, error) {
	if !mygo.App.IsReady() {
		return "", true, nil
	}
	resolvedTitle := strings.TrimSpace(title)
	if resolvedTitle == "" {
		resolvedTitle = "选择本机项目文件夹"
	}
	safeDefault := resolveSafeDefaultFolder(defaultPath)
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:      h.parentWindow(),
		Title:       resolvedTitle,
		DefaultPath: safeDefault,
		Directory:   true,
	})
	if err != nil {
		return "", false, err
	}
	if len(paths) == 0 || strings.TrimSpace(paths[0]) == "" {
		return "", true, nil
	}
	return filepath.Clean(paths[0]), false, nil
}

var defaultImagePickerExtensions = []string{"png", "jpg", "jpeg", "webp", "gif"}

// normalizeFileFilterExtensions sanitizes extension filters and falls back to defaultImagePickerExtensions.
func normalizeFileFilterExtensions(raw []string) []string {
	if len(raw) == 0 {
		return append([]string(nil), defaultImagePickerExtensions...)
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		ext := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(item), "."))
		if ext == "" || !isAlnumASCII(ext) || seen[ext] {
			continue
		}
		seen[ext] = true
		out = append(out, ext)
	}
	if len(out) == 0 {
		return append([]string(nil), defaultImagePickerExtensions...)
	}
	return out
}

func isAlnumASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		b := s[i]
		if !((b >= 'a' && b <= 'z') || (b >= '0' && b <= '9')) {
			return false
		}
	}
	return len(s) > 0
}

// PickFile opens a native single-file picker dialog rooted at a safe directory
// with file extension filters (defaulting to png/jpg/jpeg/webp/gif).
func (h *DesktopShellHelpers) PickFile(defaultPath, title string, extensions []string) (string, bool, error) {
	if !mygo.App.IsReady() {
		return "", true, nil
	}
	resolvedTitle := strings.TrimSpace(title)
	if resolvedTitle == "" {
		resolvedTitle = "选择图片文件"
	}
	safeDefault := resolveSafeDefaultFolder(defaultPath)
	exts := normalizeFileFilterExtensions(extensions)
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Parent:      h.parentWindow(),
		Title:       resolvedTitle,
		DefaultPath: safeDefault,
		Filters: []mygo.FileFilter{
			{Name: "图片文件", Extensions: exts},
		},
		Directory: false,
		Multiple:  false,
	})
	if err != nil {
		return "", false, err
	}
	if len(paths) == 0 || strings.TrimSpace(paths[0]) == "" {
		return "", true, nil
	}
	return filepath.Clean(paths[0]), false, nil
}

// OpenExternal opens an http:// or https:// URL via mygo.Shell.OpenExternal,
// falling back to OS launcher commands when the native loop is inactive or returns an error.
func (h *DesktopShellHelpers) OpenExternal(rawURL string) error {
	normalized, err := validateExternalURL(rawURL)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		if err := mygo.Shell.OpenExternal(normalized); err == nil {
			return nil
		}
	}
	return openExternalFallback(normalized)
}

// OpenPath opens an existing local file or directory via mygo.Shell.OpenPath,
// with safe file:/// decoding and OS fallback.
func (h *DesktopShellHelpers) OpenPath(rawPath string) error {
	abs, info, err := resolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		if err := mygo.Shell.OpenPath(abs); err == nil {
			return nil
		}
	}
	return openPathFallback(abs, info.IsDir())
}

// ShowItemInFolder reveals a local file or directory in the OS file manager via
// mygo.Shell.ShowItemInFolder, with safe fallback.
func (h *DesktopShellHelpers) ShowItemInFolder(rawPath string) error {
	abs, info, err := resolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		mygo.Shell.ShowItemInFolder(abs)
		return nil
	}
	return showItemInFolderFallback(abs, info.IsDir())
}

// resolveSafeDefaultFolder normalizes defaultPath for native folder pickers,
// ensuring it never defaults to Windows System32/SysWOW64 or a non-existent path.
func resolveSafeDefaultFolder(raw string) string {
	home, _ := os.UserHomeDir()
	home = strings.TrimSpace(home)

	candidate := strings.TrimSpace(raw)
	if candidate != "" {
		if strings.HasPrefix(strings.ToLower(candidate), "file://") {
			if decoded, err := decodeFileURIToPath(candidate); err == nil {
				candidate = decoded
			}
		}
		if abs, err := filepath.Abs(candidate); err == nil {
			abs = filepath.Clean(abs)
			if info, err := os.Stat(abs); err == nil {
				dir := abs
				if !info.IsDir() {
					dir = filepath.Dir(abs)
				}
				if !isSystemDirectory(dir) {
					return dir
				}
			}
		}
	}

	if home != "" {
		if absHome, err := filepath.Abs(home); err == nil {
			absHome = filepath.Clean(absHome)
			if info, err := os.Stat(absHome); err == nil && info.IsDir() && !isSystemDirectory(absHome) {
				return absHome
			}
		}
	}

	if wd, err := os.Getwd(); err == nil {
		wd = filepath.Clean(wd)
		if !isSystemDirectory(wd) {
			return wd
		}
	}
	return home
}

func isSystemDirectory(dir string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	cleaned := strings.ToLower(filepath.Clean(strings.TrimSpace(dir)))
	if cleaned == "" {
		return true
	}
	winDir := strings.ToLower(filepath.Clean(strings.TrimSpace(os.Getenv("SystemRoot"))))
	if winDir == "" {
		winDir = strings.ToLower(filepath.Clean(strings.TrimSpace(os.Getenv("WINDIR"))))
	}
	if winDir == "" {
		winDir = `c:\windows`
	}
	sys32 := filepath.Join(winDir, "system32")
	sysWOW := filepath.Join(winDir, "syswow64")
	return cleaned == winDir ||
		cleaned == sys32 || strings.HasPrefix(cleaned, sys32+`\`) ||
		cleaned == sysWOW || strings.HasPrefix(cleaned, sysWOW+`\`)
}

func validateExternalURL(rawURL string) (string, error) {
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

func resolveExistingLocalPath(rawPath string) (string, os.FileInfo, error) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return "", nil, errors.New("路径不能为空")
	}
	resolved := trimmed
	if strings.HasPrefix(strings.ToLower(trimmed), "file://") {
		p, err := decodeFileURIToPath(trimmed)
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

func decodeFileURIToPath(rawURI string) (string, error) {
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
	decoded, err := url.PathUnescape(u.Path)
	if err != nil {
		return "", fmt.Errorf("无法解码 file:/// 路径: %w", err)
	}
	if runtime.GOOS == "windows" {
		if len(decoded) >= 3 && decoded[0] == '/' && isASCIIAlphaByte(decoded[1]) && decoded[2] == ':' {
			decoded = decoded[1:]
		}
		decoded = filepath.FromSlash(decoded)
	}
	if strings.TrimSpace(decoded) == "" {
		return "", errors.New("file:/// 路径为空")
	}
	return filepath.Clean(decoded), nil
}

func isASCIIAlphaByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func hideCmdWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	if runtime.GOOS == "windows" {
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	}
}

func openExternalFallback(normalizedURL string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "windows":
		cmd = exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", normalizedURL)
	case "darwin":
		cmd = exec.Command("open", normalizedURL)
	default:
		cmd = exec.Command("xdg-open", normalizedURL)
	}
	hideCmdWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开外部链接失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func openPathFallback(abs string, isDir bool) error {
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
	hideCmdWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("打开本地路径失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}

func showItemInFolderFallback(abs string, isDir bool) error {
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
		target := abs
		if !isDir {
			target = filepath.Dir(abs)
		}
		cmd = exec.Command("xdg-open", target)
	}
	hideCmdWindow(cmd)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("在文件管理器中显示失败: %w", err)
	}
	go func() { _ = cmd.Wait() }()
	return nil
}
