package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/egoist/mygo"

	"agy-captain-desktop/internal/server"
	"agy-captain-desktop/internal/store"
)

const captainShutdownTimeout = 7 * time.Second

type endpointInfo struct {
	Port  int    `json:"port"`
	Token string `json:"token"`
	URL   string `json:"url"`
}

func main() {
	headlessServer := flag.Bool("headless-server", false, "run HTTP/WebSocket server without native MyGo GUI window")
	mcpBridge := flag.Bool("mcp-bridge", false, "run stdio NDJSON to HTTP MCP JSON-RPC 2.0 bridge without GUI")
	mcpEndpoint := flag.String("endpoint", "", "target HTTP MCP endpoint URL for --mcp-bridge")
	consoleMode := flag.Bool("console", false, "enable console diagnostics and WebView DevTools")
	port := flag.Int("port", 0, "TCP port to bind on 127.0.0.1 (0 for random)")
	dataDirFlag := flag.String("data-dir", "", "override desktop store data directory")
	tokenFlag := flag.String("token", "", "override auth token (server WebSocket or --mcp-bridge)")
	endpointFile := flag.String("endpoint-file", "", "atomically write server endpoint JSON to this path")
	printEndpoint := flag.Bool("print-endpoint", false, "print server endpoint JSON to stdout")
	flag.Parse()

	if *mcpBridge {
		os.Exit(runMCPBridgeCLI(*mcpEndpoint, *tokenFlag))
	}

	ensureRuntimePath()

	dataDir := store.ResolveDataDir(*dataDirFlag)
	st, err := store.New(dataDir)
	if err != nil {
		log.Fatalf("初始化本地存储失败 (%s): %v", dataDir, err)
	}
	defer func() {
		_ = st.Close()
	}()

	uiFS, err := EmbeddedUI()
	if err != nil {
		log.Fatalf("加载嵌入式前端资源失败: %v", err)
	}

	if *headlessServer {
		runHeadless(st, uiFS, *port, *tokenFlag, *endpointFile, *printEndpoint)
		return
	}

	mygo.App.SetName("Whitehole")
	if !mygo.App.RequestSingleInstanceLock() {
		return
	}

	shell := NewNativeShell(*consoleMode)
	initialTheme := st.GetSettings().ThemePreference
	if envTheme := strings.TrimSpace(os.Getenv("CAPTAIN_THEME")); envTheme != "" {
		initialTheme = envTheme
	}
	if initialTheme != "" {
		shell.ApplyTheme(initialTheme)
	}

	hostRuntime := newDesktopHost(dataDir)
	cb := shell.Callbacks()
	lifecycle := NewDesktopLifecycleController()
	var srv *server.Server
	shell.SetCloseInterceptor(func() bool {
		if srv == nil {
			return false
		}
		return lifecycle.ShouldHideOnClose(srv.ShouldCloseToTray())
	})
	srv, err = server.New(server.Options{
		Store:            st,
		Host:             "127.0.0.1",
		Port:             *port,
		Token:            *tokenFlag,
		UIFS:             uiFS,
		DSHHost:          hostRuntime.Bridge(),
		PickFolder:       cb.PickFolder,
		PickFile:         cb.PickFile,
		OpenExternal:     cb.OpenExternal,
		OpenPath:         cb.OpenPath,
		ShowItemInFolder: cb.ShowItemInFolder,
		ApplyTheme:       cb.ApplyTheme,
		ApplyTaskbar:     cb.ApplyTaskbar,
		OnActiveWorkChanged: func(active bool) {
			lifecycle.HandleActiveWorkChanged(srv, active)
		},
	})
	if err != nil {
		log.Fatalf("初始化桌面端服务端失败: %v", err)
	}
	if err := srv.Start(); err != nil {
		log.Fatalf("启动桌面端服务端失败: %v", err)
	}
	hostRuntime.Start()

	writeEndpointOutputs(srv, *endpointFile, *printEndpoint)

	shutdownServer := newBoundedShutdown(srv.Shutdown, captainShutdownTimeout)
	shutdownHost := newLabeledBoundedShutdown("DSH Host", hostRuntime.Stop, captainShutdownTimeout)

	// OnBeforeQuit runs synchronously on the main UI thread before windows close.
	// Hide the window immediately and never block the Win32 message pump here.
	mygo.App.OnBeforeQuit(func(e *mygo.QuitEvent) {
		lifecycle.BeginQuit()
		shell.HideForQuit()
	})
	// OnQuit runs after all windows have closed and the native event loop has exited.
	// Perform bounded synchronous teardown here so ACP children and ports are cleanly
	// released before the process exits without freezing the UI during close.
	mygo.App.OnQuit(func() {
		lifecycle.Cleanup()
		shutdownServer()
		shutdownHost()
		_ = st.Close()
	})

	mygo.App.OnSecondInstance(func(args []string, workingDir string) {
		shell.RevealExisting()
	})
	mygo.App.OnActivate(func(hasVisibleWindows bool) {
		shell.RevealExisting()
	})

	mygo.App.WhenReady(func() {
		lifecycle.InitTray(shell, srv)
		lifecycle.InitPower(srv)
		origin := fmt.Sprintf("http://127.0.0.1:%d", srv.Port())
		loadURL := fmt.Sprintf("%s/?port=%d&token=%s", origin, srv.Port(), srv.Token())
		w := mygo.NewWindow(shell.BuildMainWindowOptions(origin, loadURL))
		shell.AttachWindow(w)
	})

	if err := mygo.App.Run(); err != nil {
		shutdownServer()
		shutdownHost()
		_ = st.Close()
		log.Fatalf("运行桌面主循环失败: %v", err)
	}
}

// newBoundedShutdown wraps fn with sync.Once and a hard wall-clock upper bound so
// process teardown never duplicates shutdown work and never hangs indefinitely.
func newBoundedShutdown(fn func() error, timeout time.Duration) func() {
	return newLabeledBoundedShutdown("桌面端服务端", fn, timeout)
}

func newLabeledBoundedShutdown(label string, fn func() error, timeout time.Duration) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			if fn == nil {
				return
			}
			done := make(chan error, 1)
			go func() {
				done <- fn()
			}()
			if timeout <= 0 {
				if err := <-done; err != nil {
					log.Printf("关闭%s失败: %v", label, err)
				}
				return
			}
			timer := time.NewTimer(timeout)
			defer timer.Stop()
			select {
			case err := <-done:
				if err != nil {
					log.Printf("关闭%s失败: %v", label, err)
				}
			case <-timer.C:
				log.Printf("关闭%s超过 %s 上限，继续退出进程", label, timeout)
			}
		})
	}
}

func runHeadless(st *store.Store, uiFS fs.FS, port int, token, endpointFile string, printEndpoint bool) {
	hostRuntime := newDesktopHost(st.DataDir())
	srv, err := server.New(server.Options{
		Store:   st,
		Host:    "127.0.0.1",
		Port:    port,
		Token:   token,
		UIFS:    uiFS,
		DSHHost: hostRuntime.Bridge(),
	})
	if err != nil {
		log.Fatalf("初始化无头服务端失败: %v", err)
	}
	if err := srv.Start(); err != nil {
		log.Fatalf("启动无头服务端失败: %v", err)
	}
	hostRuntime.Start()

	writeEndpointOutputs(srv, endpointFile, printEndpoint || true)

	shutdownServer := newBoundedShutdown(srv.Shutdown, captainShutdownTimeout)
	shutdownHost := newLabeledBoundedShutdown("DSH Host", hostRuntime.Stop, captainShutdownTimeout)
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	<-sigCh
	shutdownServer()
	shutdownHost()
	if err := st.Close(); err != nil {
		log.Printf("关闭本地存储失败: %v", err)
	}
}

func writeEndpointOutputs(srv *server.Server, endpointFile string, printStdout bool) {
	info := endpointInfo{
		Port:  srv.Port(),
		Token: srv.Token(),
		URL:   fmt.Sprintf("http://127.0.0.1:%d/?port=%d&token=%s", srv.Port(), srv.Port(), srv.Token()),
	}
	data, err := json.Marshal(info)
	if err != nil {
		return
	}

	if trimmed := strings.TrimSpace(endpointFile); trimmed != "" {
		if err := writeFileAtomic(trimmed, append(append([]byte(nil), data...), '\n')); err != nil {
			log.Printf("写入 endpoint 文件失败 (%s): %v", trimmed, err)
		}
	}
	if printStdout {
		fmt.Println(string(data))
	}
}

func writeFileAtomic(targetPath string, content []byte) error {
	abs, err := filepath.Abs(targetPath)
	if err != nil {
		abs = filepath.Clean(targetPath)
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return err
	}
	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.tmp.%s", abs, hex.EncodeToString(rnd[:]))
	if err := os.WriteFile(tmpPath, content, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, abs); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
