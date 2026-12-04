package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

func TestEmbeddedAppIconPNG(t *testing.T) {
	data := AppIconPNG()
	if len(data) < 1024 {
		t.Fatalf("expected non-trivial embedded PNG icon, got %d bytes", len(data))
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("failed to decode embedded icon.png: %v", err)
	}
	b := img.Bounds()
	if b.Dx() != 256 || b.Dy() != 256 {
		t.Fatalf("expected 256x256 icon, got %dx%d", b.Dx(), b.Dy())
	}

	// Corner pixel should be transparent (rounded badge corners).
	_, _, _, cornerA := img.At(0, 0).RGBA()
	if cornerA != 0 {
		t.Fatalf("expected transparent corner pixel at (0,0), got alpha=%d", cornerA)
	}

	// Center pixel should be opaque (captain wheel hub core).
	_, _, _, centerA := img.At(128, 128).RGBA()
	if centerA != 0xffff {
		t.Fatalf("expected opaque center pixel at (128,128), got alpha=%d", centerA)
	}
}

func TestResolveSafeDefaultFolder(t *testing.T) {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		t.Skip("os.UserHomeDir unavailable in test environment")
	}
	cleanHome := filepath.Clean(home)

	// Empty path falls back to home.
	if got := resolveSafeDefaultFolder(""); got != cleanHome {
		t.Fatalf("empty defaultPath: want %q, got %q", cleanHome, got)
	}

	// Non-existent path falls back to home.
	missing := filepath.Join(t.TempDir(), "does-not-exist-xyz")
	if got := resolveSafeDefaultFolder(missing); got != cleanHome {
		t.Fatalf("missing defaultPath: want %q, got %q", cleanHome, got)
	}

	// Existing normal directory is preserved.
	tmpDir := filepath.Clean(t.TempDir())
	if got := resolveSafeDefaultFolder(tmpDir); got != tmpDir {
		t.Fatalf("valid dir: want %q, got %q", tmpDir, got)
	}

	// Existing file resolves to its parent directory.
	sampleFile := filepath.Join(tmpDir, "demo.txt")
	if err := os.WriteFile(sampleFile, []byte("ok"), 0o600); err != nil {
		t.Fatalf("write sample file: %v", err)
	}
	if got := resolveSafeDefaultFolder(sampleFile); got != tmpDir {
		t.Fatalf("valid file: want parent %q, got %q", tmpDir, got)
	}

	if runtime.GOOS == "windows" {
		sysRoot := os.Getenv("SystemRoot")
		if sysRoot == "" {
			sysRoot = `C:\Windows`
		}
		for _, bad := range []string{
			filepath.Join(sysRoot, "System32"),
			filepath.Join(sysRoot, "SysWOW64"),
			sysRoot,
		} {
			got := resolveSafeDefaultFolder(bad)
			if isSystemDirectory(got) {
				t.Fatalf("system dir %q must never be returned, got %q", bad, got)
			}
			if got != cleanHome {
				t.Fatalf("system dir %q should fall back to home %q, got %q", bad, cleanHome, got)
			}
		}
	}
}

func TestValidateExternalURL(t *testing.T) {
	if got, err := validateExternalURL("https://example.com/path?a=1"); err != nil || got != "https://example.com/path?a=1" {
		t.Fatalf("valid https URL rejected: got=%q err=%v", got, err)
	}
	for _, bad := range []string{"", "javascript:alert(1)", "file:///C:/Windows/win.ini", "http://", "https://example.com\x00/a"} {
		if _, err := validateExternalURL(bad); err == nil {
			t.Fatalf("expected error for unsafe URL %q", bad)
		}
	}
}

func TestNativeHooksPureConfig(t *testing.T) {
	btns := DefaultWindowsCaptionButtons()
	if btns == nil || btns.Width != 32 || btns.Height != 32 || btns.Top != 3 || btns.Right != 8 || btns.CornerRadius != 8 || btns.GlyphSize != 12 {
		t.Fatalf("unexpected WindowsCaptionButtons config: %+v", btns)
	}

	if ParseThemeSource("dark") != mygo.ThemeDark {
		t.Fatal("dark theme failed")
	}
	if ParseThemeSource("LIGHT") != mygo.ThemeLight {
		t.Fatal("light theme failed")
	}
	if ParseThemeSource("system") != mygo.ThemeSystem || ParseThemeSource("") != mygo.ThemeSystem {
		t.Fatal("system/default theme failed")
	}

	t.Setenv("CAPTAIN_DEVTOOLS", "")
	if ShouldEnableDevTools(false) {
		t.Fatal("DevTools should be disabled by default")
	}
	if !ShouldEnableDevTools(true) {
		t.Fatal("DevTools should be enabled when -console is set")
	}
	t.Setenv("CAPTAIN_DEVTOOLS", "1")
	if !ShouldEnableDevTools(false) {
		t.Fatal("DevTools should be enabled when CAPTAIN_DEVTOOLS=1")
	}

	t.Setenv("CAPTAIN_DEVTOOLS", "")
	shell := NewNativeShell(false)
	opts := shell.BuildMainWindowOptions("http://127.0.0.1:4321", "http://127.0.0.1:4321/?port=4321&token=abc")
	if opts.Title != "Whitehole" {
		t.Fatalf("expected Title \"Whitehole\", got %q", opts.Title)
	}
	if opts.Width != 1240 || opts.Height != 780 {
		t.Fatalf("expected 1240x780 default size, got %dx%d", opts.Width, opts.Height)
	}
	if !opts.Hidden {
		t.Fatal("expected Hidden: true for anti-white-flash startup")
	}
	if opts.TitleBarStyle != mygo.TitleBarHidden || opts.TitleBarHeight != 38 {
		t.Fatalf("unexpected title bar config: style=%q height=%d", opts.TitleBarStyle, opts.TitleBarHeight)
	}
	if opts.TrafficLightPosition == nil || opts.TrafficLightPosition.X != 14 || opts.TrafficLightPosition.Y != 13 {
		t.Fatalf("unexpected TrafficLightPosition: %+v, want {X:14 Y:13}", opts.TrafficLightPosition)
	}
	if opts.WindowsCaptionButtons == nil || opts.WindowsCaptionButtons.Top*2+opts.WindowsCaptionButtons.Height != opts.TitleBarHeight {
		t.Fatalf("caption buttons must be vertically centered in %dpx title bar, got %+v", opts.TitleBarHeight, opts.WindowsCaptionButtons)
	}
	if opts.BackgroundColor != "light-dark(#f3f3f5, #161618)" {
		t.Fatalf("unexpected BackgroundColor: %q", opts.BackgroundColor)
	}
	if opts.Page.DevTools != mygo.DevToolsDisabled {
		t.Fatalf("expected DevToolsDisabled, got %v", opts.Page.DevTools)
	}

	// Verify shortcut list covers all 5 required shortcuts with unique actions.
	wantActions := map[string]string{
		"K": "command-palette",
		"N": "new-thread",
		"B": "toggle-sidebar",
		",": "open-settings",
		"/": "toggle-shortcuts",
	}
	seenKeys := map[string]bool{}
	for _, sc := range DefaultWindowShortcuts {
		wantAction, ok := wantActions[sc.Key]
		if !ok {
			t.Fatalf("unexpected shortcut key %q", sc.Key)
		}
		if !sc.Ctrl || sc.Alt || sc.Shift || sc.Action != wantAction {
			t.Fatalf("unexpected shortcut spec %+v, want Ctrl+%s -> %q", sc, sc.Key, wantAction)
		}
		seenKeys[sc.Key] = true
	}
	for k := range wantActions {
		if !seenKeys[k] {
			t.Fatalf("missing required Ctrl+%s shortcut", k)
		}
	}

	// Verify event script escaping handles quotes, backslashes, and Unicode line separators cleanly.
	script, err := buildCustomEventDispatchScript("captain-file-drop", map[string]any{
		"paths":  []string{`C:\Users\Alice\it's "quoted"\中文 报告` + "\u2028" + `.md`},
		"x":      12,
		"y":      34,
		"source": "mygo-native",
	})
	if err != nil {
		t.Fatalf("buildCustomEventDispatchScript error: %v", err)
	}
	if !strings.Contains(script, `CustomEvent("captain-file-drop"`) || !strings.Contains(script, `\"quoted\"`) || strings.Contains(script, "\u2028") || !strings.Contains(script, `\u2028`) {
		t.Fatalf("unexpected script output: %s", script)
	}
}

func TestMacOSPathHelpers(t *testing.T) {
	noisy := "Welcome to zsh!\nLast login: Mon Dec 1\n" +
		darwinPathStartMarker + "/opt/homebrew/bin:/Users/dev/.local/bin:/usr/bin" + darwinPathEndMarker + "\nmotd done\n"
	got := extractMarkedPath(noisy, darwinPathStartMarker, darwinPathEndMarker)
	if got != "/opt/homebrew/bin:/Users/dev/.local/bin:/usr/bin" {
		t.Fatalf("extractMarkedPath = %q, want clean PATH", got)
	}
	if empty := extractMarkedPath("no markers here", darwinPathStartMarker, darwinPathEndMarker); empty != "" {
		t.Fatalf("expected empty string when markers missing, got %q", empty)
	}

	merged := mergePathEntries(
		"/usr/bin:/bin",
		"/opt/homebrew/bin:/usr/bin:/Users/dev/.local/bin/",
		[]string{"/opt/homebrew/bin", "/usr/local/bin", "/does/not/exist"},
		':',
		func(dir string) bool {
			return dir == "/opt/homebrew/bin" || dir == "/usr/local/bin"
		},
	)
	want := "/usr/bin:/bin:/opt/homebrew/bin:/Users/dev/.local/bin/:/usr/local/bin"
	if merged != want {
		t.Fatalf("mergePathEntries = %q, want %q", merged, want)
	}
}

func TestNormalizeDroppedPaths(t *testing.T) {
	if got := normalizeDroppedPaths(nil); len(got) != 0 {
		t.Fatalf("expected empty result for nil input, got %v", got)
	}

	if runtime.GOOS == "windows" {
		raw := []string{
			"",
			"   ",
			"bad\x00path",
			`C:\Users\Alice\proj\..\proj\设计 稿.png`,
			`c:\users\alice\proj\设计 稿.png`, // duplicate differing only in case on Windows
			"file:///C:/Users/Alice/My%20Docs/%E6%B5%8B%E8%AF%95.md",
			"file://remote-host/share/file.txt", // rejected by decodeFileURIToPath
		}
		got := normalizeDroppedPaths(raw)
		want := []string{
			`C:\Users\Alice\proj\设计 稿.png`,
			`C:\Users\Alice\My Docs\测试.md`,
		}
		if len(got) != len(want) {
			t.Fatalf("normalizeDroppedPaths: want %v, got %v", want, got)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("normalizeDroppedPaths[%d]: want %q, got %q", i, want[i], got[i])
			}
		}
	} else {
		raw := []string{"", "  ", "/tmp/a/../a/test file.txt", "file:///tmp/a/test%20file.txt", "/tmp/b/中文.md"}
		got := normalizeDroppedPaths(raw)
		want := []string{"/tmp/a/test file.txt", "/tmp/b/中文.md"}
		if len(got) != len(want) {
			t.Fatalf("normalizeDroppedPaths: want %v, got %v", want, got)
		}
		for i := range want {
			if got[i] != want[i] {
				t.Fatalf("normalizeDroppedPaths[%d]: want %q, got %q", i, want[i], got[i])
			}
		}
	}
}

func TestBoundedShutdownOnce(t *testing.T) {
	t.Run("executes once and returns promptly", func(t *testing.T) {
		var calls atomic.Int32
		shutdown := newBoundedShutdown(func() error {
			calls.Add(1)
			return nil
		}, time.Second)

		shutdown()
		shutdown()
		shutdown()
		if got := calls.Load(); got != 1 {
			t.Fatalf("expected shutdown fn to run exactly once, ran %d times", got)
		}
	})

	t.Run("enforces upper bound timeout", func(t *testing.T) {
		release := make(chan struct{})
		defer close(release)
		var calls atomic.Int32
		shutdown := newBoundedShutdown(func() error {
			calls.Add(1)
			<-release
			return nil
		}, 60*time.Millisecond)

		start := time.Now()
		shutdown()
		elapsed := time.Since(start)
		if elapsed > 500*time.Millisecond {
			t.Fatalf("bounded shutdown took too long: %v", elapsed)
		}
		shutdown()
		if got := calls.Load(); got != 1 {
			t.Fatalf("expected single invocation even after timeout, got %d", got)
		}
	})
}

func TestMCPBridgeForwarding(t *testing.T) {
	const expectedToken = "secret-token-123"
	var seenSession string

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if got := r.Header.Get("Authorization"); got != "Bearer "+expectedToken {
			http.Error(w, "missing bearer token", http.StatusUnauthorized)
			return
		}
		if got := r.Header.Get(mcpBridgeTokenHeader); got != expectedToken {
			http.Error(w, "missing x-captain-token", http.StatusUnauthorized)
			return
		}

		body, _ := io.ReadAll(r.Body)
		var req struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id"`
			Method  string          `json:"method"`
		}
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}

		switch req.Method {
		case "initialize":
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set(mcpSessionIDHeader, "sess-42")
			_, _ = w.Write([]byte("{\n  \"jsonrpc\": \"2.0\",\n  \"id\": 1,\n  \"result\": {\"protocolVersion\": \"2025-03-26\"}\n}"))
		case "notifications/initialized":
			seenSession = r.Header.Get(mcpSessionIDHeader)
			w.WriteHeader(http.StatusAccepted)
		case "tools/list":
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"tools\":[{\"name\":\"captain_status\"}]}}\n\n"))
		case "boom":
			http.Error(w, "upstream failure", http.StatusInternalServerError)
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":99,"result":{"ok":true}}`))
		}
	}))
	defer ts.Close()

	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}`,
		`   `,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":"err-3","method":"boom"}`,
		`{not-valid-json`,
	}, "\n") + "\n"

	var out bytes.Buffer
	err := runMCPBridge(context.Background(), mcpBridgeConfig{
		Endpoint: ts.URL,
		Token:    expectedToken,
	}, strings.NewReader(input), &out, ts.Client())
	if err != nil {
		t.Fatalf("runMCPBridge failed: %v", err)
	}

	if seenSession != "sess-42" {
		t.Fatalf("expected Mcp-Session-Id to propagate across calls, got %q", seenSession)
	}

	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("expected 4 NDJSON response lines (notification produces none), got %d:\n%s", len(lines), out.String())
	}

	// Line 0: compacted JSON response for id=1
	var r0 struct {
		ID     int            `json:"id"`
		Result map[string]any `json:"result"`
	}
	if err := json.Unmarshal([]byte(lines[0]), &r0); err != nil || r0.ID != 1 || r0.Result["protocolVersion"] != "2025-03-26" {
		t.Fatalf("unexpected line 0: %s (err=%v)", lines[0], err)
	}

	// Line 1: SSE-extracted response for id=2
	var r1 struct {
		ID     int `json:"id"`
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	if err := json.Unmarshal([]byte(lines[1]), &r1); err != nil || r1.ID != 2 || len(r1.Result.Tools) != 1 || r1.Result.Tools[0].Name != "captain_status" {
		t.Fatalf("unexpected line 1: %s (err=%v)", lines[1], err)
	}

	// Line 2: synthesized JSON-RPC error for HTTP 500 preserving string id "err-3"
	var r2 struct {
		ID    string `json:"id"`
		Error struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(lines[2]), &r2); err != nil || r2.ID != "err-3" || r2.Error.Code != -32000 {
		t.Fatalf("unexpected line 2: %s (err=%v)", lines[2], err)
	}

	// Line 3: parse error -32700 for malformed JSON input
	var r3 struct {
		ID    any `json:"id"`
		Error struct {
			Code int `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal([]byte(lines[3]), &r3); err != nil || r3.ID != nil || r3.Error.Code != -32700 {
		t.Fatalf("unexpected line 3: %s (err=%v)", lines[3], err)
	}
}
