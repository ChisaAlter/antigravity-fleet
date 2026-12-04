package server

import (
	"bytes"
	"compress/gzip"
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
	"strconv"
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
	wsResyncThreshold      = 400
	startupAuthTimeout     = 12 * time.Second
	startupProbeYieldDelay = 1500 * time.Millisecond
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
	startupYieldDelay   time.Duration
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
	staticCache     *staticAssetCache

	onAfterSubscribeSnapshot      func(watermarkSeq int64)
	onBeforeCompleteWorktreeSave  func(op string, wtID string) error
	onAfterMergeCommitBeforeClean func(wt store.WorktreeRecord) error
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
		startupYieldDelay:   startupProbeYieldDelay,
		hasCustomFactory:    opts.ClientFactory != nil,
		dshHost:             opts.DSHHost,
		clients:             make(map[*wsClient]struct{}),
		jamCaptainCache:     make(map[string]string),
		gitCache:            newGitProbeCache(),
		skillsCache:         newSkillsCache(),
		staticCache:         newStaticAssetCache(),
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

	go func() {
		if err := httpSrv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			// Server loop terminated unexpectedly; clients will reconnect or process will exit.
		}
	}()

	if s.hasCustomFactory {
		_ = s.acpMgr.RefreshCapabilitiesStatus()
	} else {
		s.scheduleDeferredStartupProbes()
	}
	if s.remoteMgr != nil {
		s.remoteMgr.Start()
	}
	s.acpMgr.RecoverPendingQueues()

	return nil
}

func (s *Server) scheduleDeferredStartupProbes() {
	yieldDelay := s.startupYieldDelay
	if yieldDelay <= 0 {
		yieldDelay = startupProbeYieldDelay
	}
	yieldCtx, cancel := context.WithCancel(context.Background())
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
		timer := time.NewTimer(yieldDelay)
		defer timer.Stop()
		select {
		case <-yieldCtx.Done():
			return
		case <-timer.C:
		}
		s.mu.RLock()
		closed := s.closed
		s.mu.RUnlock()
		if closed || yieldCtx.Err() != nil {
			return
		}
		s.acpMgr.WarmPiHostIfNeeded()
		s.startBackgroundStartupProbe()
	}()
}

func (s *Server) startBackgroundStartupProbe() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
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
		prevStatus := s.store.GetRuntimeStatus()
		initStatus, _ := s.acpMgr.ProbeRuntime(ctx, false)
		s.mu.RLock()
		closed := s.closed
		s.mu.RUnlock()
		if closed || ctx.Err() != nil {
			return
		}
		if initStatus != prevStatus {
			s.BroadcastStatePatch(store.StatePatch{
				RuntimeStatus: &initStatus,
				Models:        s.store.Models(),
			})
		}
		if initStatus.AcpReady {
			s.startBackgroundAuthProbe()
		}
	}()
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

func (s *Server) listSkillsCached(captainID string) ([]store.SkillCatalogItem, store.PstackStatus, error) {
	return s.skillsCache.list(strings.TrimSpace(captainID), s.store.ScanAllSkillsCatalog)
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

		if s.store != nil {
			if err := s.store.Close(); err != nil && retErr == nil {
				retErr = err
			}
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

const staticGzipMinBytes = 1024

type cachedStaticAsset struct {
	raw          []byte
	gz           []byte
	etag         string
	contentType  string
	cacheControl string
}

type staticAssetFlight struct {
	done  chan struct{}
	asset *cachedStaticAsset
	err   error
}

type staticAssetCache struct {
	mu      sync.RWMutex
	entries map[string]*cachedStaticAsset
	flights map[string]*staticAssetFlight
}

func newStaticAssetCache() *staticAssetCache {
	return &staticAssetCache{
		entries: make(map[string]*cachedStaticAsset),
		flights: make(map[string]*staticAssetFlight),
	}
}

func (c *staticAssetCache) get(target string) (*cachedStaticAsset, bool) {
	if c == nil {
		return nil, false
	}
	c.mu.RLock()
	entry, ok := c.entries[target]
	c.mu.RUnlock()
	return entry, ok
}

func (c *staticAssetCache) load(uiFS fs.FS, target string) (*cachedStaticAsset, error) {
	if c == nil {
		return buildStaticAssetEntry(uiFS, target)
	}
	c.mu.RLock()
	if entry, ok := c.entries[target]; ok {
		c.mu.RUnlock()
		return entry, nil
	}
	c.mu.RUnlock()

	c.mu.Lock()
	if entry, ok := c.entries[target]; ok {
		c.mu.Unlock()
		return entry, nil
	}
	if flight, ok := c.flights[target]; ok {
		c.mu.Unlock()
		<-flight.done
		return flight.asset, flight.err
	}
	flight := &staticAssetFlight{done: make(chan struct{})}
	c.flights[target] = flight
	c.mu.Unlock()

	entry, err := buildStaticAssetEntry(uiFS, target)

	c.mu.Lock()
	delete(c.flights, target)
	if err == nil && entry != nil {
		c.entries[target] = entry
	}
	flight.asset = entry
	flight.err = err
	close(flight.done)
	c.mu.Unlock()
	return entry, err
}

func buildStaticAssetEntry(uiFS fs.FS, target string) (*cachedStaticAsset, error) {
	raw, err := fs.ReadFile(uiFS, target)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(raw)
	etag := `"` + hex.EncodeToString(sum[:16]) + `"`

	var cacheControl string
	if target == "index.html" {
		cacheControl = "no-store"
	} else if strings.HasPrefix(target, "assets/") {
		cacheControl = "public, max-age=31536000, immutable"
	}

	var gz []byte
	if isCompressibleStaticAsset(target) && len(raw) >= staticGzipMinBytes {
		var buf bytes.Buffer
		if zw, zwErr := gzip.NewWriterLevel(&buf, gzip.BestSpeed); zwErr == nil {
			if _, wErr := zw.Write(raw); wErr == nil {
				if cErr := zw.Close(); cErr == nil && buf.Len() < len(raw) {
					gz = buf.Bytes()
				}
			}
		}
	}

	return &cachedStaticAsset{
		raw:          raw,
		gz:           gz,
		etag:         etag,
		contentType:  staticUIMimeType(target, raw),
		cacheControl: cacheControl,
	}, nil
}

func isCompressibleStaticAsset(target string) bool {
	switch strings.ToLower(path.Ext(target)) {
	case ".js", ".mjs", ".css", ".html", ".svg", ".json":
		return true
	default:
		return false
	}
}

func acceptsGzip(r *http.Request) bool {
	for _, hdr := range r.Header.Values("Accept-Encoding") {
		for _, part := range strings.Split(hdr, ",") {
			enc, params, _ := strings.Cut(strings.TrimSpace(part), ";")
			if !strings.EqualFold(strings.TrimSpace(enc), "gzip") {
				continue
			}
			rejected := false
			for _, param := range strings.Split(params, ";") {
				k, v, ok := strings.Cut(strings.TrimSpace(param), "=")
				if ok && strings.EqualFold(strings.TrimSpace(k), "q") {
					switch strings.TrimSpace(v) {
					case "0", "0.0", "0.00", "0.000":
						rejected = true
					}
				}
			}
			if !rejected {
				return true
			}
		}
	}
	return false
}

func matchesIfNoneMatch(headerVal, etag string) bool {
	if strings.TrimSpace(headerVal) == "" || etag == "" {
		return false
	}
	for _, part := range strings.Split(headerVal, ",") {
		tag := strings.TrimSpace(part)
		if tag == "*" || tag == etag {
			return true
		}
		if strings.HasPrefix(tag, "W/") && strings.TrimSpace(tag[2:]) == etag {
			return true
		}
	}
	return false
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
	asset, ok := s.staticCache.get(target)
	if !ok {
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
		var loadErr error
		asset, loadErr = s.staticCache.load(s.uiFS, target)
		if loadErr != nil {
			http.Error(w, "Failed to read UI asset", http.StatusInternalServerError)
			return
		}
	}

	if asset.cacheControl != "" {
		w.Header().Set("Cache-Control", asset.cacheControl)
	}
	w.Header().Set("ETag", asset.etag)
	if len(asset.gz) > 0 {
		w.Header().Add("Vary", "Accept-Encoding")
	}
	if matchesIfNoneMatch(r.Header.Get("If-None-Match"), asset.etag) {
		w.WriteHeader(http.StatusNotModified)
		return
	}

	w.Header().Set("Content-Type", asset.contentType)
	body := asset.raw
	if len(asset.gz) > 0 && acceptsGzip(r) {
		w.Header().Set("Content-Encoding", "gzip")
		body = asset.gz
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write(body)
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
