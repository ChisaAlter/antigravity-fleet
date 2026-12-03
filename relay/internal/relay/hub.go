package relay

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const (
	StatusBadRequest   websocket.StatusCode = 4400
	StatusUnauthorized websocket.StatusCode = 4401
	StatusForbidden    websocket.StatusCode = 4403
	StatusHostOffline  websocket.StatusCode = 4404
	StatusAttachTimout websocket.StatusCode = 4408

	DefaultMaxHosts           = 4096
	DefaultMaxConnsPerHost    = 16
	DefaultRateLimitPerMin    = 120
	DefaultMaxFrameBytes      = 16 * 1024 * 1024
	DefaultAuthTimeout        = 5 * time.Second
	DefaultAttachTimeout      = 10 * time.Second
	DefaultPingInterval       = 25 * time.Second
	DefaultPongTimeout        = 10 * time.Second
	DefaultPendingFrameLimit  = 8
	DefaultPendingByteLimit   = 64 * 1024
	DefaultWriteTimeout       = 15 * time.Second
)

var connIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{6,64}$`)

// Config configures the blind relay Hub.
type Config struct {
	MaxHosts         int
	MaxConnsPerHost  int
	RateLimitPerMin  int
	MaxFrameBytes    int64
	AuthTimeout      time.Duration
	AttachTimeout    time.Duration
	PingInterval     time.Duration
	PongTimeout      time.Duration
	WriteTimeout     time.Duration
	MetricsToken     string
	TrustProxyHeader bool
	PushNotifier     PushNotifier
	Now              func() time.Time
}

func (c Config) normalized() Config {
	if c.MaxHosts <= 0 {
		c.MaxHosts = DefaultMaxHosts
	}
	if c.MaxConnsPerHost <= 0 {
		c.MaxConnsPerHost = DefaultMaxConnsPerHost
	}
	if c.RateLimitPerMin <= 0 {
		c.RateLimitPerMin = DefaultRateLimitPerMin
	}
	if c.MaxFrameBytes <= 0 {
		c.MaxFrameBytes = DefaultMaxFrameBytes
	}
	if c.AuthTimeout <= 0 {
		c.AuthTimeout = DefaultAuthTimeout
	}
	if c.AttachTimeout <= 0 {
		c.AttachTimeout = DefaultAttachTimeout
	}
	if c.PingInterval <= 0 {
		c.PingInterval = DefaultPingInterval
	}
	if c.PongTimeout <= 0 {
		c.PongTimeout = DefaultPongTimeout
	}
	if c.WriteTimeout <= 0 {
		c.WriteTimeout = DefaultWriteTimeout
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	return c
}

type hostAuthFrame struct {
	Type      string `json:"type"`
	HostID    string `json:"hostId"`
	PubKey    string `json:"pubKey"`
	Nonce     string `json:"nonce"`
	IssuedAt  int64  `json:"issuedAt"`
	Signature string `json:"signature"`
}

type ctrlInboundFrame struct {
	Type      string `json:"type"`
	TS        int64  `json:"ts,omitempty"`
	DeviceID  string `json:"deviceId,omitempty"`
	PushToken string `json:"pushToken,omitempty"`
	Platform  string `json:"platform,omitempty"`
	Category  string `json:"category,omitempty"`
}

type bufferedFrame struct {
	msgType websocket.MessageType
	data    []byte
}

type hostEntry struct {
	hostID string
	ctrl   *ctrlConn
	slots  map[string]*relaySlot
}

type ctrlConn struct {
	hub    *Hub
	hostID string
	conn   *websocket.Conn
	writeMu sync.Mutex
	closed atomic.Bool
	cancel context.CancelFunc
}

func (c *ctrlConn) sendJSON(v any) error {
	if c == nil || c.closed.Load() {
		return errors.New("ctrl closed")
	}
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if c.closed.Load() {
		return errors.New("ctrl closed")
	}
	ctx, cancel := context.WithTimeout(context.Background(), c.hub.cfg.WriteTimeout)
	defer cancel()
	return c.conn.Write(ctx, websocket.MessageText, data)
}

func (c *ctrlConn) close(code websocket.StatusCode, reason string) {
	if c == nil || !c.closed.CompareAndSwap(false, true) {
		return
	}
	if c.cancel != nil {
		c.cancel()
	}
	_ = c.conn.Close(code, reason)
}

type relaySlot struct {
	hub      *Hub
	hostID   string
	connID   string
	mode     string
	clientWS *websocket.Conn
	hostWS   *websocket.Conn

	mu           sync.Mutex
	attached     bool
	closed       bool
	pending      []bufferedFrame
	pendingBytes int
	attachTimer  *time.Timer
	clientWrite  sync.Mutex
	hostWrite    sync.Mutex
}

func (s *relaySlot) bufferOrForwardToHost(msgType websocket.MessageType, data []byte) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("slot closed")
	}
	if !s.attached {
		if len(s.pending) >= DefaultPendingFrameLimit || s.pendingBytes+len(data) > DefaultPendingByteLimit {
			s.mu.Unlock()
			return errors.New("pending frame buffer exceeded")
		}
		cp := make([]byte, len(data))
		copy(cp, data)
		s.pending = append(s.pending, bufferedFrame{msgType: msgType, data: cp})
		s.pendingBytes += len(cp)
		s.mu.Unlock()
		return nil
	}
	hostWS := s.hostWS
	s.mu.Unlock()

	if hostWS == nil {
		return errors.New("host socket missing")
	}
	s.hostWrite.Lock()
	defer s.hostWrite.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), s.hub.cfg.WriteTimeout)
	defer cancel()
	return hostWS.Write(ctx, msgType, data)
}

func (s *relaySlot) attachHost(ws *websocket.Conn) ([]bufferedFrame, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, errors.New("slot closed")
	}
	if s.attached {
		return nil, errors.New("slot already attached")
	}
	if s.attachTimer != nil {
		s.attachTimer.Stop()
		s.attachTimer = nil
	}
	s.hostWS = ws
	s.attached = true
	pending := s.pending
	s.pending = nil
	s.pendingBytes = 0
	return pending, nil
}

func (s *relaySlot) forwardToClient(msgType websocket.MessageType, data []byte) error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("slot closed")
	}
	clientWS := s.clientWS
	s.mu.Unlock()
	if clientWS == nil {
		return errors.New("client socket missing")
	}
	s.clientWrite.Lock()
	defer s.clientWrite.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), s.hub.cfg.WriteTimeout)
	defer cancel()
	return clientWS.Write(ctx, msgType, data)
}

func (s *relaySlot) closeBoth(clientCode websocket.StatusCode, clientReason string, hostCode websocket.StatusCode, hostReason string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	if s.attachTimer != nil {
		s.attachTimer.Stop()
		s.attachTimer = nil
	}
	s.pending = nil
	cws := s.clientWS
	hws := s.hostWS
	s.mu.Unlock()

	if cws != nil {
		_ = cws.Close(clientCode, clientReason)
	}
	if hws != nil {
		_ = hws.Close(hostCode, hostReason)
	}
}

type ipBucket struct {
	windowStart time.Time
	count       int
}

type rateLimiter struct {
	mu      sync.Mutex
	limit   int
	buckets map[string]*ipBucket
}

func newRateLimiter(limitPerMin int) *rateLimiter {
	return &rateLimiter{
		limit:   limitPerMin,
		buckets: make(map[string]*ipBucket),
	}
}

func (r *rateLimiter) allow(ip string, now time.Time) bool {
	if r == nil || r.limit <= 0 {
		return true
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.buckets) > 8192 {
		cutoff := now.Add(-2 * time.Minute)
		for k, b := range r.buckets {
			if b.windowStart.Before(cutoff) {
				delete(r.buckets, k)
			}
		}
	}
	b, ok := r.buckets[ip]
	if !ok || now.Sub(b.windowStart) >= time.Minute {
		r.buckets[ip] = &ipBucket{windowStart: now, count: 1}
		return true
	}
	if b.count >= r.limit {
		return false
	}
	b.count++
	return true
}

// Hub is a zero-account, zero-storage blind WebSocket relay server.
type Hub struct {
	cfg        Config
	startedAt  time.Time
	nonces     *NonceWindow
	limiter    *rateLimiter
	mu            sync.RWMutex
	hosts         map[string]*hostEntry
	totalConns    atomic.Int64
	totalFrame    atomic.Int64
	totalBytes    atomic.Int64
	authReject    atomic.Int64
	rateLimits    atomic.Int64
	pushReqs      atomic.Int64
	pushDelivered atomic.Int64
	pushFailed    atomic.Int64
	pushSem       chan struct{}
}

// NewHub constructs a new Hub with the provided Config.
func NewHub(cfg Config) *Hub {
	norm := cfg.normalized()
	return &Hub{
		cfg:       norm,
		startedAt: norm.Now(),
		nonces:    NewNonceWindow(MaxTrackedNonces, NonceRetention),
		limiter:   newRateLimiter(norm.RateLimitPerMin),
		hosts:     make(map[string]*hostEntry),
		pushSem:   make(chan struct{}, 32),
	}
}

// Handler returns the HTTP handler serving /ws, /healthz, and /metrics.
func (h *Hub) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", h.handleHealthz)
	mux.HandleFunc("/metrics", h.handleMetrics)
	mux.HandleFunc("/ws", h.handleWS)
	return mux
}

// Shutdown closes all active host control connections and data channels.
func (h *Hub) Shutdown() {
	h.mu.Lock()
	entries := make([]*hostEntry, 0, len(h.hosts))
	for _, entry := range h.hosts {
		entries = append(entries, entry)
	}
	h.hosts = make(map[string]*hostEntry)
	h.mu.Unlock()

	for _, entry := range entries {
		if entry.ctrl != nil {
			entry.ctrl.close(websocket.StatusGoingAway, "relay_shutdown")
		}
		for _, slot := range entry.slots {
			slot.closeBoth(websocket.StatusGoingAway, "relay_shutdown", websocket.StatusGoingAway, "relay_shutdown")
		}
	}
}

func (h *Hub) statsSnapshot() (hosts, activeConns, pendingConns int) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	for _, entry := range h.hosts {
		if entry.ctrl != nil && !entry.ctrl.closed.Load() {
			hosts++
		}
		for _, slot := range entry.slots {
			slot.mu.Lock()
			if !slot.closed {
				if slot.attached {
					activeConns++
				} else {
					pendingConns++
				}
			}
			slot.mu.Unlock()
		}
	}
	return hosts, activeConns, pendingConns
}

func (h *Hub) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	hosts, active, pending := h.statsSnapshot()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"status":  "ok",
		"hosts":   hosts,
		"conns":   active,
		"pending": pending,
	})
}

func (h *Hub) handleMetrics(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if tok := strings.TrimSpace(h.cfg.MetricsToken); tok != "" {
		auth := strings.TrimSpace(r.Header.Get("Authorization"))
		const prefix = "Bearer "
		if !strings.HasPrefix(auth, prefix) ||
			subtle.ConstantTimeCompare([]byte(strings.TrimPrefix(auth, prefix)), []byte(tok)) != 1 {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
	}
	hosts, active, pending := h.statsSnapshot()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"activeHosts":          hosts,
		"activeConns":          active,
		"pendingConns":         pending,
		"totalConnections":     h.totalConns.Load(),
		"totalFramesForwarded": h.totalFrame.Load(),
		"totalBytesForwarded":  h.totalBytes.Load(),
		"rejectedAuth":         h.authReject.Load(),
		"rateLimited":          h.rateLimits.Load(),
		"pushWakeRequests":     h.pushReqs.Load(),
		"pushWakeDelivered":    h.pushDelivered.Load(),
		"pushWakeFailed":       h.pushFailed.Load(),
		"uptimeSec":            int64(h.cfg.Now().Sub(h.startedAt).Seconds()),
	})
}

func (h *Hub) clientIP(r *http.Request) string {
	if h.cfg.TrustProxyHeader {
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if first, _, ok := strings.Cut(xff, ","); ok {
				return strings.TrimSpace(first)
			}
			return xff
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func (h *Hub) handleWS(w http.ResponseWriter, r *http.Request) {
	ip := h.clientIP(r)
	if !h.limiter.allow(ip, h.cfg.Now()) {
		h.rateLimits.Add(1)
		http.Error(w, "rate limit exceeded", http.StatusTooManyRequests)
		return
	}

	q := r.URL.Query()
	v := strings.TrimSpace(q.Get("v"))
	if v != "1" {
		http.Error(w, "unsupported protocol version", http.StatusBadRequest)
		return
	}
	role := strings.TrimSpace(q.Get("role"))
	hostID := strings.TrimSpace(q.Get("hostId"))
	if !IsValidHostID(hostID) {
		http.Error(w, "invalid hostId", http.StatusBadRequest)
		return
	}

	switch role {
	case "host_ctrl":
		conn, err := h.acceptWS(w, r)
		if err != nil {
			return
		}
		h.serveHostCtrl(r.Context(), conn, hostID)
	case "host_data":
		connID := strings.TrimSpace(q.Get("connId"))
		if !connIDPattern.MatchString(connID) {
			http.Error(w, "invalid connId", http.StatusBadRequest)
			return
		}
		conn, err := h.acceptWS(w, r)
		if err != nil {
			return
		}
		h.serveHostData(r.Context(), conn, hostID, connID)
	case "client":
		mode := strings.TrimSpace(q.Get("mode"))
		if mode != "pair" && mode != "connect" {
			http.Error(w, "invalid mode", http.StatusBadRequest)
			return
		}
		conn, err := h.acceptWS(w, r)
		if err != nil {
			return
		}
		h.serveClient(r.Context(), conn, hostID, mode)
	default:
		http.Error(w, "invalid role", http.StatusBadRequest)
	}
}

func (h *Hub) acceptWS(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(h.cfg.MaxFrameBytes)
	return conn, nil
}

func (h *Hub) authenticateHostSocket(ctx context.Context, conn *websocket.Conn, expectedHostID string) error {
	authCtx, cancel := context.WithTimeout(ctx, h.cfg.AuthTimeout)
	defer cancel()

	msgType, raw, err := conn.Read(authCtx)
	if err != nil {
		return fmt.Errorf("read host_auth: %w", err)
	}
	if msgType != websocket.MessageText {
		return errors.New("first frame must be host_auth text")
	}
	var auth hostAuthFrame
	if err := json.Unmarshal(raw, &auth); err != nil {
		return fmt.Errorf("malformed host_auth: %w", err)
	}
	if auth.Type != "host_auth" {
		return errors.New("unexpected initial frame type")
	}
	if auth.HostID != expectedHostID {
		return errors.New("host_auth hostId mismatch")
	}
	return VerifyHostAuth(auth.HostID, auth.PubKey, auth.Nonce, auth.IssuedAt, auth.Signature, h.cfg.Now(), h.nonces)
}

func (h *Hub) serveHostCtrl(parentCtx context.Context, conn *websocket.Conn, hostID string) {
	if err := h.authenticateHostSocket(parentCtx, conn, hostID); err != nil {
		h.authReject.Add(1)
		_ = conn.Close(StatusUnauthorized, "unauthorized")
		return
	}

	ctx, cancel := context.WithCancel(parentCtx)
	ctrl := &ctrlConn{
		hub:    h,
		hostID: hostID,
		conn:   conn,
		cancel: cancel,
	}

	h.mu.Lock()
	entry, exists := h.hosts[hostID]
	if !exists {
		if len(h.hosts) >= h.cfg.MaxHosts {
			h.mu.Unlock()
			cancel()
			_ = conn.Close(StatusForbidden, "relay_host_capacity_reached")
			return
		}
		entry = &hostEntry{
			hostID: hostID,
			slots:  make(map[string]*relaySlot),
		}
		h.hosts[hostID] = entry
	}
	prevCtrl := entry.ctrl
	entry.ctrl = ctrl
	h.mu.Unlock()

	if prevCtrl != nil && prevCtrl != ctrl {
		prevCtrl.close(websocket.StatusNormalClosure, "replaced_by_new_host_ctrl")
	}

	if err := ctrl.sendJSON(map[string]any{
		"type":       "host_auth_ok",
		"hostId":     hostID,
		"serverTime": h.cfg.Now().Unix(),
	}); err != nil {
		h.cleanupHostCtrl(hostID, ctrl)
		ctrl.close(websocket.StatusGoingAway, "write_failed")
		return
	}

	defer func() {
		h.cleanupHostCtrl(hostID, ctrl)
		ctrl.close(websocket.StatusNormalClosure, "host_ctrl_closed")
	}()

	go h.runPingLoop(ctx, conn, func() {
		ctrl.close(websocket.StatusPolicyViolation, "ping_timeout")
	})

	for {
		msgType, raw, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if msgType != websocket.MessageText {
			continue
		}
		var msg ctrlInboundFrame
		if err := json.Unmarshal(raw, &msg); err != nil {
			continue
		}
		switch msg.Type {
		case "ping":
			_ = ctrl.sendJSON(map[string]any{
				"type": "pong",
				"ts":   msg.TS,
			})
		case "host_suspending":
			h.closeHostDataSlots(hostID, StatusHostOffline, "host_suspending")
		case "push_wake":
			h.handlePushWake(ctx, hostID, ctrl, msg)
		}
	}
}

func (h *Hub) handlePushWake(ctx context.Context, hostID string, ctrl *ctrlConn, msg ctrlInboundFrame) {
	h.pushReqs.Add(1)
	if !isValidPushWake(msg) {
		_ = ctrl.sendJSON(map[string]any{
			"type":      "push_ack",
			"deviceId":  msg.DeviceID,
			"delivered": false,
			"reason":    "invalid_push_wake",
		})
		return
	}
	if h.cfg.PushNotifier == nil {
		_ = ctrl.sendJSON(map[string]any{
			"type":      "push_ack",
			"deviceId":  msg.DeviceID,
			"delivered": false,
			"reason":    "push_not_configured",
		})
		return
	}
	select {
	case h.pushSem <- struct{}{}:
	default:
		_ = ctrl.sendJSON(map[string]any{
			"type":      "push_ack",
			"deviceId":  msg.DeviceID,
			"delivered": false,
			"reason":    "push_overloaded",
		})
		return
	}

	req := WakeRequest{
		HostID:    hostID,
		DeviceID:  strings.TrimSpace(msg.DeviceID),
		PushToken: strings.TrimSpace(msg.PushToken),
		Platform:  strings.TrimSpace(msg.Platform),
		Category:  strings.TrimSpace(msg.Category),
	}
	go func() {
		defer func() { <-h.pushSem }()
		wakeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if err := h.cfg.PushNotifier.SendWake(wakeCtx, req); err != nil {
			h.pushFailed.Add(1)
			_ = ctrl.sendJSON(map[string]any{
				"type":      "push_ack",
				"deviceId":  req.DeviceID,
				"delivered": false,
				"reason":    "push_failed",
			})
			return
		}
		h.pushDelivered.Add(1)
		_ = ctrl.sendJSON(map[string]any{
			"type":      "push_ack",
			"deviceId":  req.DeviceID,
			"delivered": true,
			"reason":    "ok",
		})
	}()
}

func isValidPushWake(msg ctrlInboundFrame) bool {
	if strings.TrimSpace(msg.DeviceID) == "" || strings.TrimSpace(msg.PushToken) == "" {
		return false
	}
	switch msg.Platform {
	case "ios", "android":
	default:
		return false
	}
	switch msg.Category {
	case "needs_you", "task_done", "error", "wake":
		return true
	default:
		return false
	}
}

func (h *Hub) cleanupHostCtrl(hostID string, ctrl *ctrlConn) {
	var slotsToClose []*relaySlot
	h.mu.Lock()
	entry, ok := h.hosts[hostID]
	if ok && entry.ctrl == ctrl {
		entry.ctrl = nil
		for id, slot := range entry.slots {
			slotsToClose = append(slotsToClose, slot)
			delete(entry.slots, id)
		}
		delete(h.hosts, hostID)
	}
	h.mu.Unlock()

	for _, slot := range slotsToClose {
		slot.closeBoth(StatusHostOffline, "host_offline", StatusHostOffline, "host_offline")
	}
}

func (h *Hub) closeHostDataSlots(hostID string, code websocket.StatusCode, reason string) {
	h.mu.Lock()
	entry, ok := h.hosts[hostID]
	var slots []*relaySlot
	if ok {
		for id, slot := range entry.slots {
			slots = append(slots, slot)
			delete(entry.slots, id)
		}
	}
	h.mu.Unlock()
	for _, slot := range slots {
		slot.closeBoth(code, reason, code, reason)
	}
}

func (h *Hub) serveClient(parentCtx context.Context, conn *websocket.Conn, hostID, mode string) {
	connID := generateConnID()
	slot := &relaySlot{
		hub:      h,
		hostID:   hostID,
		connID:   connID,
		mode:     mode,
		clientWS: conn,
	}

	h.mu.Lock()
	entry, ok := h.hosts[hostID]
	if !ok || entry.ctrl == nil || entry.ctrl.closed.Load() {
		h.mu.Unlock()
		_ = conn.Close(StatusHostOffline, "host_offline")
		return
	}
	if len(entry.slots) >= h.cfg.MaxConnsPerHost {
		h.mu.Unlock()
		_ = conn.Close(StatusForbidden, "too_many_connections")
		return
	}
	entry.slots[connID] = slot
	ctrl := entry.ctrl
	h.mu.Unlock()

	h.totalConns.Add(1)

	slot.mu.Lock()
	slot.attachTimer = time.AfterFunc(h.cfg.AttachTimeout, func() {
		slot.mu.Lock()
		attached := slot.attached
		slot.mu.Unlock()
		if !attached {
			h.removeSlot(hostID, connID, slot)
			slot.closeBoth(StatusAttachTimout, "host_attach_timeout", StatusAttachTimout, "host_attach_timeout")
			_ = ctrl.sendJSON(map[string]any{
				"type":   "conn_closed",
				"connId": connID,
				"reason": "attach_timeout",
			})
		}
	})
	slot.mu.Unlock()

	if err := ctrl.sendJSON(map[string]any{
		"type":   "open_conn",
		"connId": connID,
		"mode":   mode,
	}); err != nil {
		h.removeSlot(hostID, connID, slot)
		slot.closeBoth(StatusHostOffline, "host_offline", StatusHostOffline, "host_offline")
		return
	}

	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()
	go h.runPingLoop(ctx, conn, func() {
		slot.closeBoth(websocket.StatusPolicyViolation, "ping_timeout", websocket.StatusGoingAway, "client_ping_timeout")
	})

	defer func() {
		h.removeSlot(hostID, connID, slot)
		slot.closeBoth(websocket.StatusNormalClosure, "client_closed", websocket.StatusGoingAway, "client_closed")
		_ = ctrl.sendJSON(map[string]any{
			"type":   "conn_closed",
			"connId": connID,
			"reason": "client_closed",
		})
	}()

	for {
		msgType, raw, err := conn.Read(ctx)
		if err != nil {
			return
		}
		if msgType != websocket.MessageBinary && msgType != websocket.MessageText {
			continue
		}
		if err := slot.bufferOrForwardToHost(msgType, raw); err != nil {
			return
		}
		h.totalFrame.Add(1)
		h.totalBytes.Add(int64(len(raw)))
	}
}

func (h *Hub) serveHostData(parentCtx context.Context, conn *websocket.Conn, hostID, connID string) {
	if err := h.authenticateHostSocket(parentCtx, conn, hostID); err != nil {
		h.authReject.Add(1)
		_ = conn.Close(StatusUnauthorized, "unauthorized")
		return
	}

	h.mu.RLock()
	entry, ok := h.hosts[hostID]
	var slot *relaySlot
	var ctrl *ctrlConn
	if ok {
		slot = entry.slots[connID]
		ctrl = entry.ctrl
	}
	h.mu.RUnlock()

	if slot == nil {
		_ = conn.Close(StatusHostOffline, "unknown_conn_id")
		return
	}

	pending, err := slot.attachHost(conn)
	if err != nil {
		_ = conn.Close(StatusForbidden, err.Error())
		return
	}

	for _, frame := range pending {
		slot.hostWrite.Lock()
		wCtx, wCancel := context.WithTimeout(parentCtx, h.cfg.WriteTimeout)
		wErr := conn.Write(wCtx, frame.msgType, frame.data)
		wCancel()
		slot.hostWrite.Unlock()
		if wErr != nil {
			h.removeSlot(hostID, connID, slot)
			slot.closeBoth(StatusHostOffline, "host_write_failed", websocket.StatusGoingAway, "host_write_failed")
			return
		}
	}

	ctx, cancel := context.WithCancel(parentCtx)
	defer cancel()
	go h.runPingLoop(ctx, conn, func() {
		slot.closeBoth(StatusHostOffline, "host_ping_timeout", websocket.StatusPolicyViolation, "ping_timeout")
	})

	var readErr error
	defer func() {
		clientCode := StatusHostOffline
		clientReason := "host_data_closed"
		var closeErr websocket.CloseError
		if errors.As(readErr, &closeErr) {
			if closeErr.Code == websocket.StatusNormalClosure || (closeErr.Code >= 4000 && closeErr.Code <= 4999) {
				clientCode = closeErr.Code
				if strings.TrimSpace(closeErr.Reason) != "" {
					clientReason = closeErr.Reason
				}
			}
		} else if code := websocket.CloseStatus(readErr); code == websocket.StatusNormalClosure || (code >= 4000 && code <= 4999) {
			clientCode = code
		}
		h.removeSlot(hostID, connID, slot)
		slot.closeBoth(clientCode, clientReason, websocket.StatusNormalClosure, "host_data_closed")
		if ctrl != nil {
			_ = ctrl.sendJSON(map[string]any{
				"type":   "conn_closed",
				"connId": connID,
				"reason": clientReason,
			})
		}
	}()

	for {
		msgType, raw, err := conn.Read(ctx)
		if err != nil {
			readErr = err
			return
		}
		if msgType != websocket.MessageBinary && msgType != websocket.MessageText {
			continue
		}
		if err := slot.forwardToClient(msgType, raw); err != nil {
			return
		}
		h.totalFrame.Add(1)
		h.totalBytes.Add(int64(len(raw)))
	}
}

func (h *Hub) removeSlot(hostID, connID string, target *relaySlot) {
	h.mu.Lock()
	defer h.mu.Unlock()
	entry, ok := h.hosts[hostID]
	if !ok {
		return
	}
	if cur, exists := entry.slots[connID]; exists && cur == target {
		delete(entry.slots, connID)
	}
}

func (h *Hub) runPingLoop(ctx context.Context, conn *websocket.Conn, onTimeout func()) {
	ticker := time.NewTicker(h.cfg.PingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pCtx, cancel := context.WithTimeout(ctx, h.cfg.PongTimeout)
			err := conn.Ping(pCtx)
			cancel()
			if err != nil {
				if ctx.Err() == nil && onTimeout != nil {
					onTimeout()
				}
				return
			}
		}
	}
}

func generateConnID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return "c_" + hex.EncodeToString(b[:])
}
