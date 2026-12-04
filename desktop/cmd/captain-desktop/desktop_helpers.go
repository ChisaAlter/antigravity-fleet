package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"

	"agy-captain-desktop/internal/server"
	"agy-captain-desktop/internal/store"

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
		return "", false, errors.New("原生桌面对话框尚未就绪，请直接输入或粘贴本地项目路径")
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
	normalized, err := server.ValidateExternalURL(rawURL)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		if err := mygo.Shell.OpenExternal(normalized); err == nil {
			return nil
		}
	}
	return server.OpenExternalURLNormalized(normalized)
}

// OpenPath opens an existing local file or directory via mygo.Shell.OpenPath,
// with safe file:/// decoding and OS fallback.
func (h *DesktopShellHelpers) OpenPath(rawPath string) error {
	abs, info, err := server.ResolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		if err := mygo.Shell.OpenPath(abs); err == nil {
			return nil
		}
	}
	return server.OpenLocalPathResolved(abs, info.IsDir())
}

// ShowItemInFolder reveals a local file or opens a directory directly in the OS file manager via
// mygo.Shell, with safe fallback.
func (h *DesktopShellHelpers) ShowItemInFolder(rawPath string) error {
	abs, info, err := server.ResolveExistingLocalPath(rawPath)
	if err != nil {
		return err
	}
	if mygo.App.IsReady() {
		if info.IsDir() {
			if openErr := mygo.Shell.OpenPath(abs); openErr == nil {
				return nil
			}
		} else {
			mygo.Shell.ShowItemInFolder(abs)
			return nil
		}
	}
	return server.ShowItemInFolderResolved(abs, info.IsDir())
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
	return store.IsRestrictedSystemDir(dir)
}

func validateExternalURL(rawURL string) (string, error) {
	return server.ValidateExternalURL(rawURL)
}

func decodeFileURIToPath(rawURI string) (string, error) {
	return server.DecodeFileURIToPath(rawURI)
}
