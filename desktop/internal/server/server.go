package server

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"net"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/remote"
	"agy-captain-desktop/internal/store"
)

const (
	defaultServerVersion = "0.2.0-desktop"
	defaultAuthTimeout   = 5 * time.Second
	maxWSMessageBytes    = 16 * 1024 * 1024
	wsAuthCloseCode      = websocket.StatusCode(4001)
	wsOutboundQueueCap   = 512
	wsResyncThreshold    = 400
	startupAuthTimeout   = 12 * time.Second
)

// PickFileFunc opens a native single-file picker dialog filtered by extensions.
type PickFileFunc func(defaultPath, title string, extensions []string) (path string, canceled bool, err error)

// Options configures the local HTTP + WebSocket + Captain/Crew MCP desktop server.
type Options struct {
	Store            *store.Store
	Host             string
	Port             int
	Token            string
	UIFS             fs.FS
	ClientFactory    ClientFactory
	DSHHost          DSHHostBridge
	PickFolder       PickFolderFunc
	PickFile         PickFileFunc
	OpenExternal     OpenExternalFunc
	OpenPath         OpenPathFunc
	ShowItemInFolder ShowItemInFolderFunc
	ApplyTheme          ApplyThemeFunc
	ApplyTaskbar        ApplyTaskbarFunc
	OnActiveWorkChanged func(active bool)
	ServerVersion       string
	AuthTimeout         time.Duration
}

// RPCError matches the frontend RpcError contract in src/shared/protocol.ts.
type RPCError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return ""
	}
	return fmt.Sprintf("%s: %s", e.Code, e.Message)
}

// Server hosts the local HTTP static UI endpoint, WebSocket RPC/streaming bus,
// built-in Captain/Crew HTTP MCP servers, and official ACP async Captain-Crew scheduler.
type Server struct {
	store            *store.Store
	host             string
	requestedPort    int
	port             int
	token            string
	uiFS             fs.FS
	pickFolder       PickFolderFunc
	pickFile         PickFileFunc
	openExternal     OpenExternalFunc
	openPath         OpenPathFunc
	showItemInFolder ShowItemInFolderFunc
	applyTheme          ApplyThemeFunc
	applyTaskbar        ApplyTaskbarFunc
	onActiveWorkChanged func(active bool)
	serverVersion       string
	authTimeout         time.Duration
	hasCustomFactory    bool
	dshHost             DSHHostBridge

	acpMgr    *ACPManager
	remoteMgr *remote.Manager

	mu            sync.RWMutex
	avatarMu      sync.Mutex
	listener      net.Listener
	httpSrv       *http.Server
	clients       map[*wsClient]struct{}
	closed        bool
	bgProbeCancel context.CancelFunc

	dispatchMu      sync.Mutex
	shutdownOnce    sync.Once
	captainCacheMu  sync.RWMutex
	jamCaptainCache map[string]string
	gitCache        *gitProbeCache
	skillsCache     *skillsCache
}

// New creates a new local desktop Server.
func New(opts Options) (*Server, error) {
	if opts.Store == nil {
		return nil, errors.New("server requires a non-nil store")
	}

	host := strings.TrimSpace(opts.Host)
	if host == "" {
		host = "127.0.0.1"
	}

	token := strings.TrimSpace(opts.Token)
	if token == "" {
		token = generateTokenHex(32)
	}

	version := strings.TrimSpace(opts.ServerVersion)
	if version == "" {
		version = defaultServerVersion
	}

	authTimeout := opts.AuthTimeout
	if authTimeout <= 0 {
		authTimeout = defaultAuthTimeout
	}

	s := &Server{
		store:            opts.Store,
		host:             host,
		requestedPort:    opts.Port,
		token:            token,
		uiFS:             opts.UIFS,
		pickFolder:       opts.PickFolder,
		pickFile:         opts.PickFile,
		openExternal:     opts.OpenExternal,
		openPath:         opts.OpenPath,
		showItemInFolder: opts.ShowItemInFolder,
		applyTheme:          opts.ApplyTheme,
		applyTaskbar:        opts.ApplyTaskbar,
		onActiveWorkChanged: opts.OnActiveWorkChanged,
		serverVersion:       version,
		authTimeout:         authTimeout,
		hasCustomFactory:    opts.ClientFactory != nil,
		dshHost:             opts.DSHHost,
		clients:             make(map[*wsClient]struct{}),
		jamCaptainCache:     make(map[string]string),
		gitCache:            newGitProbeCache(),
		skillsCache:         newSkillsCache(),
	}

	remoteStore, err := remote.LoadOrInit(opts.Store.DataDir())
	if err != nil {
		return nil, fmt.Errorf("init remote store: %w", err)
	}
	s.remoteMgr = remote.NewManager(remoteStore, remote.ManagerCallbacks{
		ServerVersion:   version,
		AttachSession:   s.AttachRemoteSession,
		OnStateChanged:  s.BroadcastRemoteState,
		RevokeConnClose: s.RevokeRemoteDeviceConnections,
	})

	// Pre-populate jam->captain routing cache from persisted store state so scoped WS
	// subscribers never miss RemovedJamIDs even right after a restart.
	for _, j := range opts.Store.ListJams() {
		if key := wsScopeKeyForJam(j); key != "" {
			s.jamCaptainCache[j.ID] = key
		}
	}

	s.acpMgr = newACPManager(opts.Store, opts.ClientFactory, s)
	return s, nil
}

// Start binds 127.0.0.1:<port>, probes runtime binary readiness, launches a non-blocking
// background auth probe when using the real CLI, and begins serving HTTP/WS/MCP.
func (s *Server) Start() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("server is already closed")
	}
	if s.listener != nil {
		s.mu.Unlock()
		return nil
	}

	addr := fmt.Sprintf("%s:%d", s.host, s.requestedPort)
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		s.mu.Unlock()
		return fmt.Errorf("listen %s: %w", addr, err)
	}

	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		s.mu.Unlock()
		return errors.New("failed to resolve bound TCP address")
	}

	s.listener = ln
	s.port = tcpAddr.Port
	s.httpSrv = &http.Server{
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	httpSrv := s.httpSrv
	s.mu.Unlock()

	// Lightweight local CLI binary check (no subprocess prompt/session spawn blocking Start).
	probeCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	initStatus, _ := s.acpMgr.ProbeRuntime(probeCtx, false)
	cancel()

	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			// Server loop terminated unexpectedly; clients will reconnect or process will exit.
		}
	}()

	// Non-blocking background auth/readiness probe for real Antigravity CLI so unauthenticated
	// startups surface authRequired on the main workspace and 0-captain screen within 2-3s.
	if !s.hasCustomFactory && initStatus.AcpReady {
		s.startBackgroundAuthProbe()
	}
	if !s.hasCustomFactory {
		s.acpMgr.WarmPiHostIfNeeded()
	}
	if s.remoteMgr != nil {
		s.remoteMgr.Start()
	}

	return nil
}

func (s *Server) startBackgroundAuthProbe() {
	ctx, cancel := context.WithTimeout(context.Background(), startupAuthTimeout)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		return
	}
	if s.bgProbeCancel != nil {
		s.bgProbeCancel()
	}
	s.bgProbeCancel = cancel
	s.mu.Unlock()

	go func() {
		defer cancel()
		rtStatus, _ := s.acpMgr.ProbeRuntime(ctx, true)
		s.mu.RLock()
		closed := s.closed
		s.mu.RUnlock()
		if closed || ctx.Err() != nil {
			return
		}
		s.BroadcastStatePatch(store.StatePatch{
			RuntimeStatus: &rtStatus,
			Models:        s.store.Models(),
		})
	}()
}

// Port returns the bound TCP port.
func (s *Server) Port() int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.port
}

// Host returns the bound listen host (127.0.0.1).
func (s *Server) Host() string {
	return s.host
}

// Token returns the required WebSocket & Captain MCP authentication token.
func (s *Server) Token() string {
	return s.token
}

// URL returns the full local desktop URL including query port and token.
func (s *Server) URL() string {
	return fmt.Sprintf("http://%s:%d/?port=%d&token=%s", s.host, s.Port(), s.Port(), s.token)
}

// CaptainMCPEndpoint returns the local HTTP MCP endpoint URL for captainID.
func (s *Server) CaptainMCPEndpoint(captainID string) string {
	return fmt.Sprintf("http://%s:%d/api/mcp/captain/%s", s.host, s.Port(), captainID)
}

// CrewMCPEndpoint returns the isolated local HTTP MCP endpoint URL for crewJamID.
func (s *Server) CrewMCPEndpoint(crewJamID string) string {
	return fmt.Sprintf("http://%s:%d/api/mcp/crew/%s", s.host, s.Port(), crewJamID)
}

// CrewMCPToken derives a crew-scoped HMAC-SHA256 hex token from the server master token
// and crewJamID so crew agents can never impersonate Captain MCP routes or sibling crews.
func (s *Server) CrewMCPToken(crewJamID string) string {
	id := strings.TrimSpace(crewJamID)
	if id == "" || s.token == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(s.token))
	_, _ = mac.Write([]byte("agy-crew-mcp:"))
	_, _ = mac.Write([]byte(id))
	return hex.EncodeToString(mac.Sum(nil))
}

// broadcastDriveChanged notifies subscribed frontends that a Captain Drive file changed.
func (s *Server) broadcastDriveChanged(captainID, relPath string) {
	cid := strings.TrimSpace(captainID)
	if cid == "" {
		return
	}
	cleaned := normalizeDriveRelPath(relPath)
	if cleaned == "" || strings.HasPrefix(strings.ToLower(cleaned), "skills/") {
		s.skillsCache.invalidateAll()
	}
	s.BroadcastStatePatch(store.StatePatch{
		DriveChanged: &store.DriveChangedInfo{
			CaptainID: cid,
			Path:      cleaned,
			UpdatedAt: nowISO(),
		},
	})
}

// SyncTaskbar computes current running / attention state across all Jams and Asks
// and forwards it to the native taskbar callback and active-work guard when wired.
func (s *Server) SyncTaskbar() {
	anyRunning := false
	for _, j := range s.store.ListJams() {
		if j.Status == store.JamStatusWorking {
			anyRunning = true
			break
		}
	}
	if s.applyTaskbar != nil {
		hasLiveAsk := len(s.store.ListAsks("", store.AskStatusLive)) > 0
		s.applyTaskbar(anyRunning, hasLiveAsk)
	}
	if s.onActiveWorkChanged != nil {
		s.onActiveWorkChanged(anyRunning)
	}
}

// RemoteStatus returns the current remote connectivity, pairing, and device whitelist state.
func (s *Server) RemoteStatus() remote.RemoteStatus {
	if s.remoteMgr == nil {
		return remote.RemoteStatus{RelayState: remote.RelayStateDisabled}
	}
	return s.remoteMgr.Status()
}

// ShouldCloseToTray reports whether closing the main desktop window should minimize to tray.
func (s *Server) ShouldCloseToTray() bool {
	if s.remoteMgr == nil {
		return false
	}
	cfg := s.remoteMgr.Store().Config()
	return cfg.Enabled && cfg.CloseToTray
}

// ShouldKeepAwake reports whether remote active-work keep-awake policy is enabled.
func (s *Server) ShouldKeepAwake() bool {
	if s.remoteMgr == nil {
		return false
	}
	cfg := s.remoteMgr.Store().Config()
	return cfg.Enabled && cfg.KeepAwakeWhileActive
}

// NotifyHostSuspending notifies remote clients and the relay before system sleep.
func (s *Server) NotifyHostSuspending() {
	if s.remoteMgr != nil {
		s.remoteMgr.NotifyHostSuspending()
	}
}

// NotifyHostResumed immediately wakes the outbound relay loop after system sleep.
func (s *Server) NotifyHostResumed() {
	if s.remoteMgr != nil {
		s.remoteMgr.NotifyHostResumed()
	}
}

// Shutdown gracefully stops WS clients, flushes & closes all active ACP sessions,
// and stops the HTTP server.
func (s *Server) Shutdown() error {
	var retErr error
	s.shutdownOnce.Do(func() {
		s.mu.Lock()
		s.closed = true
		bgCancel := s.bgProbeCancel
		s.bgProbeCancel = nil
		httpSrv := s.httpSrv
		ln := s.listener
		clients := make([]*wsClient, 0, len(s.clients))
		for c := range s.clients {
			clients = append(clients, c)
		}
		s.clients = make(map[*wsClient]struct{})
		s.mu.Unlock()

		if bgCancel != nil {
			bgCancel()
		}

		for _, c := range clients {
			c.closeWithStatus(websocket.StatusGoingAway, "server_shutdown")
		}

		if s.remoteMgr != nil {
			s.remoteMgr.Shutdown()
		}

		if s.acpMgr != nil {
			s.acpMgr.Shutdown()
		}

		if s.applyTaskbar != nil {
			s.applyTaskbar(false, false)
		}

		if httpSrv != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			if err := httpSrv.Shutdown(ctx); err != nil && !errors.Is(err, http.ErrServerClosed) {
				retErr = err
			}
			cancel()
		} else if ln != nil {
			_ = ln.Close()
		}
	})
	return retErr
}

func (s *Server) routes() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isWebSocketUpgrade(r) {
			s.handleWebSocket(w, r)
			return
		}

		if strings.HasPrefix(r.URL.Path, "/api/mcp/captain/") {
			s.handleCaptainMCP(w, r)
			return
		}

		if strings.HasPrefix(r.URL.Path, "/api/mcp/crew/") {
			s.handleCrewMCP(w, r)
			return
		}

		switch r.Method {
		case http.MethodOptions:
			setCORSHeaders(w)
			w.WriteHeader(http.StatusNoContent)
			return
		case http.MethodGet, http.MethodHead:
		default:
			http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
			return
		}

		if r.URL.Path == "/healthz" || r.URL.Path == "/health" {
			s.handleHealthz(w)
			return
		}

		if r.URL.Path == "/api/avatars" || strings.HasPrefix(r.URL.Path, avatarRoutePrefix) {
			s.handleAvatarAsset(w, r)
			return
		}

		s.handleStaticUI(w, r)
	})
}

func isWebSocketUpgrade(r *http.Request) bool {
	if !strings.EqualFold(strings.TrimSpace(r.Header.Get("Upgrade")), "websocket") {
		return false
	}
	for _, v := range r.Header.Values("Connection") {
		for _, part := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(part), "upgrade") {
				return true
			}
		}
	}
	return true
}

func setCORSHeaders(w http.ResponseWriter) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Captain-Token, X-Crew-Token, Mcp-Session-Id")
	w.Header().Set("Cache-Control", "no-store")
}

func (s *Server) handleHealthz(w http.ResponseWriter) {
	setCORSHeaders(w)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	status := s.acpMgr.CurrentRuntimeStatus()
	payload := map[string]any{
		"ok":                 true,
		"acpReady":           status.AcpReady,
		"version":            status.AcpVersion,
		"acpTier":            status.AcpTier,
		"authRequired":       status.AuthRequired,
		"transport":          status.Transport,
		"serverVersion":      s.serverVersion,
		"pstackDetected":     status.PstackDetected,
		"pstackVersion":      status.PstackVersion,
		"pstackSkillCount":   status.PstackSkillCount,
		"remoteSshAvailable": status.RemoteSshAvailable,
		"cloudAcpSupported":  false,
		"piAvailable":        status.PiAvailable,
		"piVersion":          status.PiVersion,
		"piSource":           status.PiSource,
		"dshHost":            s.DSHHostSnapshot(),
	}
	_ = json.NewEncoder(w).Encode(payload)
}

func (s *Server) handleStaticUI(w http.ResponseWriter, r *http.Request) {
	if s.uiFS == nil {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, "<!doctype html><html><body><h1>UI FS Not Configured</h1></body></html>")
		return
	}

	cleaned := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if cleaned == "" || cleaned == "." {
		cleaned = "index.html"
	}

	target := cleaned
	info, err := fs.Stat(s.uiFS, target)
	if (err != nil || info.IsDir()) && cleaned == "favicon.ico" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if err != nil || info.IsDir() {
		if path.Ext(cleaned) == "" {
			target = "index.html"
			info, err = fs.Stat(s.uiFS, target)
		}
	}
	if err != nil || info.IsDir() {
		http.NotFound(w, r)
		return
	}

	data, err := fs.ReadFile(s.uiFS, target)
	if err != nil {
		http.Error(w, "Failed to read UI asset", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", staticUIMimeType(target, data))
	if target == "index.html" {
		w.Header().Set("Cache-Control", "no-store")
	} else if strings.HasPrefix(target, "assets/") {
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(data)
	}
}

func staticUIMimeType(target string, data []byte) string {
	switch strings.ToLower(path.Ext(target)) {
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	case ".ttf":
		return "font/ttf"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".json":
		return "application/json"
	}
	if ctype := mime.TypeByExtension(filepath.Ext(target)); ctype != "" {
		return ctype
	}
	return http.DetectContentType(data)
}

func safeTokenEqual(provided, expected string) bool {
	if len(provided) == 0 || len(expected) == 0 {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func generateTokenHex(nBytes int) string {
	b := make([]byte, nBytes)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
