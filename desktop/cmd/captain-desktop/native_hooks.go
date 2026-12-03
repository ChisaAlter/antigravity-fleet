package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

const (
	captainTitleBarHeight    = 38
	captainWindowBackground  = "light-dark(#f3f3f5, #161618)"
	captainReadyShowFallback = 2500 * time.Millisecond
	captainEvalTimeout       = 2 * time.Second
)

// WindowShortcutSpec describes one application-owned shortcut forwarded to the WebView.
type WindowShortcutSpec struct {
	Key    string
	Ctrl   bool
	Alt    bool
	Shift  bool
	Action string
}

// DefaultWindowShortcuts defines the Captain native keyboard shortcuts intercepted
// via MyGo's WebApplicationShortcuts and dispatched as `captain-shortcut` CustomEvents.
//
// Note: UI-handled shortcuts such as Ctrl+Shift+N, Ctrl+L, Ctrl+1..9, Alt+[, and Alt+]
// are intentionally NOT listed here; MyGo's webShortcutScript does not preventDefault()
// unmatched combos, so WebView2 forwards them directly to DOM `keydown` in App.tsx.
var DefaultWindowShortcuts = []WindowShortcutSpec{
	{Key: "K", Ctrl: true, Action: "command-palette"},
	{Key: "N", Ctrl: true, Action: "new-thread"},
	{Key: "B", Ctrl: true, Action: "toggle-sidebar"},
	{Key: ",", Ctrl: true, Action: "open-settings"},
	{Key: "/", Ctrl: true, Action: "toggle-shortcuts"},
}

// DefaultWindowsCaptionButtons returns the compact inset rounded Windows caption
// button geometry vertically centered inside the 38px hidden title bar (3px top + 32px button + 3px bottom).
func DefaultWindowsCaptionButtons() *mygo.WindowsCaptionButtonOptions {
	return &mygo.WindowsCaptionButtonOptions{
		Width:        32,
		Height:       32,
		Top:          3,
		Right:        8,
		CornerRadius: 8,
		GlyphSize:    12,
	}
}

// DefaultMacTrafficLightPosition centers the 12px macOS traffic light buttons vertically inside
// the 38px hidden title bar (13px top + 12px glyph + 13px bottom = 38px) with 14px left margin.
func DefaultMacTrafficLightPosition() *mygo.Point {
	return &mygo.Point{X: 14, Y: 13}
}

// ShouldEnableDevTools enables DevTools only when explicitly launched with -console
// or CAPTAIN_DEVTOOLS=1 (or true/yes). Production builds default to DevToolsDisabled.
func ShouldEnableDevTools(consoleMode bool) bool {
	if consoleMode {
		return true
	}
	v := strings.TrimSpace(strings.ToLower(os.Getenv("CAPTAIN_DEVTOOLS")))
	return v == "1" || v == "true" || v == "yes"
}

// ParseThemeSource normalizes a persisted UI theme preference into a mygo.ThemeSource.
func ParseThemeSource(pref string) mygo.ThemeSource {
	switch strings.ToLower(strings.TrimSpace(pref)) {
	case "light":
		return mygo.ThemeLight
	case "dark":
		return mygo.ThemeDark
	default:
		return mygo.ThemeSystem
	}
}

// ServerCallbacks exposes the native desktop shell callbacks in a clean struct
// so Wave 2 server wiring can attach them to server.Options in one step.
type ServerCallbacks struct {
	PickFolder       func(defaultPath, title string) (string, bool, error)
	PickFile         func(defaultPath, title string, extensions []string) (string, bool, error)
	OpenExternal     func(rawURL string) error
	OpenPath         func(rawPath string) error
	ShowItemInFolder func(rawPath string) error
	ApplyTheme       func(pref string)
	ApplyTaskbar     func(running bool, needsAttention bool)
}

// NativeShell encapsulates MyGo native window lifecycle, icon, theme, taskbar,
// shortcut, and file-drop adapters.
type NativeShell struct {
	mu                sync.RWMutex
	win               *mygo.Window
	helpers           *DesktopShellHelpers
	consoleMode       bool
	iconPNG           []byte
	lastRunning       bool
	lastAttended      bool
	shouldHideOnClose func() bool
}

// NewNativeShell creates a NativeShell adapter ready to attach to the primary window.
func NewNativeShell(consoleMode bool) *NativeShell {
	s := &NativeShell{
		consoleMode: consoleMode,
		iconPNG:     AppIconPNG(),
	}
	s.helpers = NewDesktopShellHelpers(s.Window)
	return s
}

// Window returns the currently attached primary window, or nil if unavailable/destroyed.
func (s *NativeShell) Window() *mygo.Window {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	w := s.win
	s.mu.RUnlock()
	if w == nil || w.IsDestroyed() {
		return nil
	}
	return w
}

// Helpers returns the MyGo-backed Shell/Dialog helper bundle.
func (s *NativeShell) Helpers() *DesktopShellHelpers {
	return s.helpers
}

// Callbacks returns the full native callback surface for Wave 2 server integration.
func (s *NativeShell) Callbacks() ServerCallbacks {
	return ServerCallbacks{
		PickFolder:       s.helpers.PickFolder,
		PickFile:         s.helpers.PickFile,
		OpenExternal:     s.helpers.OpenExternal,
		OpenPath:         s.helpers.OpenPath,
		ShowItemInFolder: s.helpers.ShowItemInFolder,
		ApplyTheme:       s.ApplyTheme,
		ApplyTaskbar:     s.ApplyTaskbarState,
	}
}

// BuildMainWindowOptions constructs the primary MyGo WindowOptions with hidden title bar,
// compact rounded Windows caption controls, anti-white-flash Hidden startup, adaptive
// light/dark background, and gated DevTools.
func (s *NativeShell) BuildMainWindowOptions(origin, loadURL string) mygo.WindowOptions {
	devTools := mygo.DevToolsDisabled
	if ShouldEnableDevTools(s.consoleMode) {
		devTools = mygo.DevToolsEnabled
	}
	return mygo.WindowOptions{
		URL:                   loadURL,
		Title:                 "白洞 · Whitehole",
		Width:                 1360,
		Height:                860,
		MinWidth:              960,
		MinHeight:             640,
		Hidden:                true,
		TitleBarStyle:         mygo.TitleBarHidden,
		TrafficLightPosition:  DefaultMacTrafficLightPosition(),
		TitleBarHeight:        captainTitleBarHeight,
		WindowsCaptionButtons: DefaultWindowsCaptionButtons(),
		BackgroundColor:       captainWindowBackground,
		StateKey:              "main",
		Page: mygo.PageOptions{
			TrustedOrigins: []string{origin},
			DevTools:       devTools,
		},
	}
}

// SetCloseInterceptor configures a predicate invoked on window close; returning true hides the window to tray.
func (s *NativeShell) SetCloseInterceptor(fn func() bool) {
	s.mu.Lock()
	s.shouldHideOnClose = fn
	s.mu.Unlock()
}

// AttachWindow wires native icon injection, anti-flash ReadyToShow reveal,
// keyboard shortcuts, file drop forwarding, close-to-tray, and focus-triggered flash clearing.
func (s *NativeShell) AttachWindow(win *mygo.Window) {
	if win == nil {
		return
	}
	s.mu.Lock()
	s.win = win
	s.mu.Unlock()

	s.applyIcons(win)
	BindWindowShortcuts(win)
	BindFileDrop(win)

	win.OnClose(func(e *mygo.CloseEvent) {
		s.mu.RLock()
		hideFn := s.shouldHideOnClose
		s.mu.RUnlock()
		if hideFn != nil && hideFn() {
			e.PreventDefault()
			win.Hide()
		}
	})

	var showOnce sync.Once
	reveal := func() {
		showOnce.Do(func() {
			if !win.IsDestroyed() {
				win.Show()
			}
		})
	}

	win.OnReadyToShow(reveal)
	// Safety fallback in case the initial load fails or ReadyToShow is delayed.
	time.AfterFunc(captainReadyShowFallback, reveal)

	// Automatically stop flashing once the user focuses the window.
	win.OnFocus(func() {
		s.mu.Lock()
		needsClear := s.lastAttended
		s.lastAttended = false
		s.mu.Unlock()
		if needsClear && !win.IsDestroyed() {
			win.FlashFrame(false)
		}
	})

	// Clear reference once the window has been closed so quit-time hooks never touch a stale handle.
	win.OnClosed(func() {
		s.mu.Lock()
		if s.win == win {
			s.win = nil
		}
		s.mu.Unlock()
	})
}

// HideForQuit immediately hides the primary window when an application quit begins,
// preventing any perceived freeze while the event loop winds down and background services shut down.
func (s *NativeShell) HideForQuit() {
	if w := s.Window(); w != nil {
		w.Hide()
	}
}

// RevealExisting brings an already-open primary window to the foreground (e.g. second instance or Dock click).
func (s *NativeShell) RevealExisting() {
	if mygo.App.IsReady() {
		mygo.App.Show()
	}
	if w := s.Window(); w != nil {
		if w.IsMinimized() {
			w.Restore()
		}
		w.Show()
		w.Focus()
	}
	if mygo.App.IsReady() {
		mygo.App.Focus()
	}
}

func (s *NativeShell) applyIcons(win *mygo.Window) {
	if len(s.iconPNG) == 0 {
		return
	}
	if mygo.App.IsReady() {
		if err := mygo.App.Dock.SetIcon(s.iconPNG); err != nil {
			log.Printf("设置应用 Dock 图标失败: %v", err)
		}
	}
	if win != nil && !win.IsDestroyed() {
		if err := win.SetIcon(s.iconPNG); err != nil {
			log.Printf("设置窗口图标失败: %v", err)
		}
	}
}

// ApplyTheme switches MyGo's native appearance ("light", "dark", or "system"),
// updating both window chrome/caption colors and prefers-color-scheme in WebView2.
func (s *NativeShell) ApplyTheme(pref string) {
	ApplyTheme(pref)
}

// ApplyTheme is a package-level helper calling mygo.Theme.SetSource.
// Safe to call before App.Run as well as from any goroutine after startup.
func ApplyTheme(pref string) {
	mygo.Theme.SetSource(ParseThemeSource(pref))
}

// ApplyTaskbarState updates the Windows taskbar progress indicator and frame flash
// based on whether background runs are active or user attention is required.
func (s *NativeShell) ApplyTaskbarState(running bool, needsAttention bool) {
	w := s.Window()
	if w == nil {
		return
	}
	s.mu.Lock()
	s.lastRunning = running
	s.lastAttended = needsAttention
	s.mu.Unlock()

	ApplyTaskbarState(w, running, needsAttention)
}

// ApplyTaskbarState updates a specific MyGo window's taskbar progress and attention flash.
func ApplyTaskbarState(win *mygo.Window, running bool, needsAttention bool) {
	if win == nil || win.IsDestroyed() {
		return
	}
	switch {
	case needsAttention:
		win.SetProgressBar(mygo.ProgressBar{State: mygo.ProgressPaused, Value: 1})
	case running:
		win.SetProgressBar(mygo.ProgressBar{State: mygo.ProgressIndeterminate})
	default:
		win.SetProgressBar(mygo.ProgressBar{})
	}
	win.FlashFrame(needsAttention && !win.IsFocused())
}

// BindWindowShortcuts registers application-owned keyboard shortcuts on win and
// forwards triggers to the WebView as `captain-shortcut` CustomEvents.
func BindWindowShortcuts(win *mygo.Window) {
	if win == nil || win.IsDestroyed() {
		return
	}
	// Important: UseWebApplicationShortcuts must be called BEFORE SetWebApplicationShortcuts
	// because UseWebApplicationShortcuts initializes win.webShortcuts with parent = win,
	// whereas SetWebApplicationShortcuts preserves parent and installs bindings.
	if page := win.Page(); page != nil {
		page.UseWebApplicationShortcuts(win)
	}

	bindings := make([]mygo.WebApplicationShortcut, 0, len(DefaultWindowShortcuts))
	for _, spec := range DefaultWindowShortcuts {
		sc := spec
		bindings = append(bindings, mygo.WebApplicationShortcut{
			Key:   sc.Key,
			Ctrl:  sc.Ctrl,
			Alt:   sc.Alt,
			Shift: sc.Shift,
			Run: func() {
				dispatchWindowShortcut(win, sc)
			},
		})
	}
	win.SetWebApplicationShortcuts(bindings)
}

// BindFileDrop hooks MyGo's native OnFileDrop callback and forwards normalized,
// real local file paths to the WebView as a `captain-file-drop` CustomEvent.
func BindFileDrop(win *mygo.Window) {
	if win == nil || win.IsDestroyed() {
		return
	}
	win.OnFileDrop(func(e *mygo.FileDropEvent) {
		if e == nil || len(e.Paths) == 0 {
			return
		}
		paths := normalizeDroppedPaths(e.Paths)
		if len(paths) == 0 {
			return
		}
		dispatchFileDrop(win, paths, e.X, e.Y)
	})
}

// normalizeDroppedPaths cleans, decodes file:/// URIs, and deduplicates native
// OS file drop paths while preserving original order.
func normalizeDroppedPaths(rawPaths []string) []string {
	if len(rawPaths) == 0 {
		return nil
	}
	out := make([]string, 0, len(rawPaths))
	seen := make(map[string]struct{}, len(rawPaths))
	for _, raw := range rawPaths {
		p := strings.TrimSpace(raw)
		if p == "" || strings.ContainsRune(p, '\x00') {
			continue
		}
		if strings.HasPrefix(strings.ToLower(p), "file://") {
			if decoded, err := decodeFileURIToPath(p); err == nil {
				p = decoded
			} else {
				log.Printf("忽略无法解码的拖拽 file URI (%q): %v", raw, err)
				continue
			}
		}
		p = filepath.Clean(p)
		if p == "" || p == "." {
			continue
		}
		dedupKey := p
		if runtime.GOOS == "windows" {
			dedupKey = strings.ToLower(p)
		}
		if _, dup := seen[dedupKey]; dup {
			continue
		}
		seen[dedupKey] = struct{}{}
		out = append(out, p)
	}
	return out
}

func dispatchWindowShortcut(win *mygo.Window, spec WindowShortcutSpec) {
	script, err := buildCustomEventDispatchScript("captain-shortcut", map[string]any{
		"action": spec.Action,
		"key":    spec.Key,
		"ctrl":   spec.Ctrl,
		"alt":    spec.Alt,
		"shift":  spec.Shift,
		"source": "mygo-native",
	})
	if err != nil {
		log.Printf("构造原生快捷键事件 %q 脚本失败: %v", spec.Action, err)
		return
	}
	evalAsync(win, "captain-shortcut", script)
}

func dispatchFileDrop(win *mygo.Window, paths []string, x, y int) {
	script, err := buildCustomEventDispatchScript("captain-file-drop", map[string]any{
		"paths":  paths,
		"x":      x,
		"y":      y,
		"source": "mygo-native",
	})
	if err != nil {
		log.Printf("构造原生文件拖拽事件脚本失败: %v", err)
		return
	}
	evalAsync(win, "captain-file-drop", script)
}

func buildCustomEventDispatchScript(eventName string, detail any) (string, error) {
	nameJSON, err := json.Marshal(eventName)
	if err != nil {
		return "", err
	}
	detailJSON, err := json.Marshal(detail)
	if err != nil {
		return "", err
	}
	// Escape Unicode line/paragraph separators so the payload is safe in any JS parser.
	safeName := escapeJSLineSeparators(string(nameJSON))
	safeDetail := escapeJSLineSeparators(string(detailJSON))
	return fmt.Sprintf("window.dispatchEvent(new CustomEvent(%s, { detail: %s }))", safeName, safeDetail), nil
}

func escapeJSLineSeparators(s string) string {
	s = strings.ReplaceAll(s, "\u2028", `\u2028`)
	s = strings.ReplaceAll(s, "\u2029", `\u2029`)
	return s
}

// evalAsync evaluates JavaScript off the native callback stack to avoid WebView2
// COM callback re-entrancy deadlocks, logging evaluation failures instead of swallowing them.
func evalAsync(win *mygo.Window, eventName, script string) {
	if win == nil || win.IsDestroyed() {
		return
	}
	page := win.Page()
	if page == nil {
		return
	}
	go func() {
		if win.IsDestroyed() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), captainEvalTimeout)
		defer cancel()
		if _, err := page.EvalContext(ctx, script); err != nil && !win.IsDestroyed() {
			log.Printf("派发原生事件 %s 到前端失败: %v", eventName, err)
		}
	}()
}
