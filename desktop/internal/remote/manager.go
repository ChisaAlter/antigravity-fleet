package remote

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/skip2/go-qrcode"
)

const (
	DefaultPairingTTL        = 180 * time.Second
	RelayStateDisabled       = "disabled"
	RelayStateConnecting     = "connecting"
	RelayStateConnected      = "connected"
	RelayStateError          = "error"
	RelayStateSuspended      = "suspended"
	RelayAuthCloseUnauthorized = websocket.StatusCode(4401)
	RelayCloseForbidden        = websocket.StatusCode(4403)
	maxPairFailedAttempts      = 3
)

// ActivePairingInfo describes an ongoing 180-second QR pairing session exposed to the desktop UI.
type ActivePairingInfo struct {
	PairID            string `json:"pairId"`
	PairURI           string `json:"pairUri"`
	QRDataURL         string `json:"qrDataUrl"`
	ExpiresAt         string `json:"expiresAt"`
	ExpiresUnix       int64  `json:"expiresUnix"`
	Stage             string `json:"stage"` // "waiting_scan" | "awaiting_approval"
	SAS               string `json:"sas,omitempty"`
	PendingDeviceName string `json:"pendingDeviceName,omitempty"`
	PendingPlatform   string `json:"pendingPlatform,omitempty"`
	PendingDeviceID   string `json:"pendingDeviceId,omitempty"`
}

// RemoteStatus is the snapshot returned to the desktop UI and pushed via state_patch.
type RemoteStatus struct {
	Enabled              bool               `json:"enabled"`
	RelayURL             string             `json:"relayUrl"`
	HostID               string             `json:"hostId"`
	HostName             string             `json:"hostName"`
	HostNoisePubB64      string             `json:"hostNoisePubB64"`
	CloseToTray          bool               `json:"closeToTray"`
	KeepAwakeWhileActive bool               `json:"keepAwakeWhileActive"`
	RelayState           string             `json:"relayState"`
	RelayError           string             `json:"relayError,omitempty"`
	ActiveConnections    int                `json:"activeConnections"`
	OnlineDeviceIDs      []string           `json:"onlineDeviceIds"`
	Devices              []PairedDevice     `json:"devices"`
	ActivePairing        *ActivePairingInfo `json:"activePairing,omitempty"`
}

// ManagerCallbacks bridges remote lifecycle events back into the desktop Server.
type ManagerCallbacks struct {
	ServerVersion   string
	AttachSession   func(ctx context.Context, device PairedDevice, conn *ChunkedNoiseConn)
	OnStateChanged  func(status RemoteStatus)
	RevokeConnClose func(deviceID string)
}

type pendingPairSession struct {
	info        ActivePairingInfo
	psk         []byte
	expiresAt   time.Time
	failedTries int
	consumed    bool
	conn        *ChunkedNoiseConn
	peerStatic  []byte
	clientMeta  PeerClientMeta
	sas         string
	decisionCh  chan pairDecision
}

type pairDecision struct {
	approved   bool
	deviceName string
	reason     string
}

// Manager maintains outbound WebSocket control/data links to the blind relay,
// handles QR pairing approval state, and dispatches Noise_IK authenticated sessions.
type Manager struct {
	store *Store
	cb    ManagerCallbacks

	mu               sync.Mutex
	started          bool
	closed           bool
	suspended        bool
	relayState       string
	relayError       string
	cancelRun        context.CancelFunc
	ctrlConn         *websocket.Conn
	ctrlWriteMu      sync.Mutex
	reconnectNowCh   chan struct{}
	activePair       *pendingPairSession
	onlineByConnID   map[string]string // connID -> deviceID
	activeConnsByDev map[string]map[*ChunkedNoiseConn]struct{}
	pushLastSent     map[string]time.Time
}

// NewManager constructs a Manager around a loaded remote Store.
func NewManager(st *Store, cb ManagerCallbacks) *Manager {
	if cb.ServerVersion == "" {
		cb.ServerVersion = "0.2.0-desktop"
	}
	return &Manager{
		store:            st,
		cb:               cb,
		relayState:       RelayStateDisabled,
		reconnectNowCh:   make(chan struct{}, 1),
		onlineByConnID:   make(map[string]string),
		activeConnsByDev: make(map[string]map[*ChunkedNoiseConn]struct{}),
		pushLastSent:     make(map[string]time.Time),
	}
}

// Store returns the underlying remote Store.
func (m *Manager) Store() *Store {
	return m.store
}

// Start activates the outbound relay supervisor if RemoteConfig.Enabled is true.
func (m *Manager) Start() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.started = true
	enabled := m.store.Config().Enabled
	if enabled && m.cancelRun == nil {
		ctx, cancel := context.WithCancel(context.Background())
		m.cancelRun = cancel
		m.relayState = RelayStateConnecting
		m.relayError = ""
		go m.runLoop(ctx)
	} else if !enabled {
		m.relayState = RelayStateDisabled
		m.relayError = ""
	}
	m.mu.Unlock()
	m.emitState()
}

// Shutdown stops outbound relay loops, cancels pending pairing, and closes active sessions.
func (m *Manager) Shutdown() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	cancel := m.cancelRun
	m.cancelRun = nil
	ctrl := m.ctrlConn
	m.ctrlConn = nil
	pair := m.activePair
	m.activePair = nil
	conns := make([]*ChunkedNoiseConn, 0)
	for _, set := range m.activeConnsByDev {
		for c := range set {
			conns = append(conns, c)
		}
	}
	m.activeConnsByDev = make(map[string]map[*ChunkedNoiseConn]struct{})
	m.onlineByConnID = make(map[string]string)
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if ctrl != nil {
		_ = ctrl.Close(websocket.StatusGoingAway, "desktop_shutdown")
	}
	if pair != nil {
		m.finishPendingPair(pair, pairDecision{approved: false, reason: "desktop_shutdown"})
	}
	for _, c := range conns {
		_ = c.Close(websocket.StatusGoingAway, "desktop_shutdown")
	}
}

// Status builds a thread-safe RemoteStatus snapshot for the desktop UI.
func (m *Manager) Status() RemoteStatus {
	cfg := m.store.Config()
	id := m.store.Identity()
	devices := m.store.ListDevices()

	m.mu.Lock()
	relayState := m.relayState
	relayErr := m.relayError
	var pairCopy *ActivePairingInfo
	if m.activePair != nil && time.Now().Before(m.activePair.expiresAt) {
		cp := m.activePair.info
		pairCopy = &cp
	} else if m.activePair != nil && !time.Now().Before(m.activePair.expiresAt) {
		expired := m.activePair
		m.activePair = nil
		go m.finishPendingPair(expired, pairDecision{approved: false, reason: "pairing_expired"})
	}
	onlineSet := make(map[string]bool)
	activeCount := 0
	for devID, set := range m.activeConnsByDev {
		if len(set) > 0 {
			onlineSet[devID] = true
			activeCount += len(set)
		}
	}
	m.mu.Unlock()

	onlineIDs := make([]string, 0, len(onlineSet))
	for devID := range onlineSet {
		onlineIDs = append(onlineIDs, devID)
	}

	return RemoteStatus{
		Enabled:              cfg.Enabled,
		RelayURL:             cfg.RelayURL,
		HostID:               id.HostID,
		HostName:             cfg.HostName,
		HostNoisePubB64:      id.NoiseStaticPubB64,
		CloseToTray:          cfg.CloseToTray,
		KeepAwakeWhileActive: cfg.KeepAwakeWhileActive,
		RelayState:           relayState,
		RelayError:           relayErr,
		ActiveConnections:    activeCount,
		OnlineDeviceIDs:      onlineIDs,
		Devices:              devices,
		ActivePairing:        pairCopy,
	}
}

// UpdateConfig updates remote configuration and reconciles the relay connection lifecycle.
func (m *Manager) UpdateConfig(fn func(*Config) error) (RemoteStatus, error) {
	prev := m.store.Config()
	next, err := m.store.UpdateConfig(fn)
	if err != nil {
		return m.Status(), err
	}

	m.mu.Lock()
	started := m.started
	closed := m.closed
	oldCancel := m.cancelRun
	oldCtrl := m.ctrlConn
	if started && !closed {
		if !next.Enabled {
			m.cancelRun = nil
			m.ctrlConn = nil
			m.relayState = RelayStateDisabled
			m.relayError = ""
		} else if !prev.Enabled || prev.RelayURL != next.RelayURL || m.cancelRun == nil {
			m.cancelRun = nil
			m.ctrlConn = nil
			ctx, cancel := context.WithCancel(context.Background())
			m.cancelRun = cancel
			m.relayState = RelayStateConnecting
			m.relayError = ""
			go m.runLoop(ctx)
		}
	}
	m.mu.Unlock()

	if oldCancel != nil && (!next.Enabled || prev.RelayURL != next.RelayURL) {
		oldCancel()
	}
	if oldCtrl != nil && (!next.Enabled || prev.RelayURL != next.RelayURL) {
		_ = oldCtrl.Close(websocket.StatusNormalClosure, "config_updated")
	}
	if !next.Enabled {
		m.closeAllRemoteSessions(websocket.StatusGoingAway, "remote_disabled")
		m.CancelPairing()
	}

	st := m.Status()
	m.emitState()
	return st, nil
}

// TriggerImmediateReconnect wakes the outbound relay loop after OS resume or network change.
func (m *Manager) TriggerImmediateReconnect() {
	m.mu.Lock()
	m.suspended = false
	enabled := m.store.Config().Enabled
	if enabled && m.relayState == RelayStateSuspended {
		m.relayState = RelayStateConnecting
		m.relayError = ""
	}
	m.mu.Unlock()

	select {
	case m.reconnectNowCh <- struct{}{}:
	default:
	}
	m.emitState()
}

// NotifyHostSuspending informs connected mobile clients and the relay before OS sleep.
func (m *Manager) NotifyHostSuspending() {
	m.mu.Lock()
	m.suspended = true
	if m.store.Config().Enabled {
		m.relayState = RelayStateSuspended
	}
	ctrl := m.ctrlConn
	conns := make([]*ChunkedNoiseConn, 0)
	for _, set := range m.activeConnsByDev {
		for c := range set {
			conns = append(conns, c)
		}
	}
	m.mu.Unlock()

	lifecycleMsg, _ := json.Marshal(map[string]any{
		"type":  "host_lifecycle",
		"state": "suspending",
	})
	for _, c := range conns {
		wCtx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
		_ = c.WriteFrame(wCtx, lifecycleMsg)
		cancel()
		_ = c.Close(websocket.StatusGoingAway, "host_suspending")
	}
	if ctrl != nil {
		m.sendCtrlJSON(ctrl, map[string]any{"type": "host_suspending"})
		_ = ctrl.Close(websocket.StatusGoingAway, "host_suspending")
	}
	m.emitState()
}

// NotifyHostResumed resumes relay connectivity immediately after OS wake.
func (m *Manager) NotifyHostResumed() {
	m.TriggerImmediateReconnect()
}

// StartPairing generates a single-use 180s QR pairing session.
func (m *Manager) StartPairing(ttl time.Duration) (ActivePairingInfo, error) {
	cfg := m.store.Config()
	if !cfg.Enabled {
		if _, err := m.UpdateConfig(func(c *Config) error {
			c.Enabled = true
			return nil
		}); err != nil {
			return ActivePairingInfo{}, err
		}
		cfg = m.store.Config()
	}
	if ttl <= 0 {
		ttl = DefaultPairingTTL
	}

	var pairIDRaw [8]byte
	var psk [32]byte
	_, _ = rand.Read(pairIDRaw[:])
	_, _ = rand.Read(psk[:])
	pairID := "p_" + hex.EncodeToString(pairIDRaw[:])
	expiresAt := time.Now().Add(ttl)
	expiresUnix := expiresAt.Unix()

	id := m.store.Identity()
	q := url.Values{}
	q.Set("v", "1")
	q.Set("r", cfg.RelayURL)
	q.Set("h", id.HostID)
	q.Set("p", id.NoiseStaticPubB64)
	q.Set("i", pairID)
	q.Set("k", base64.RawURLEncoding.EncodeToString(psk[:]))
	q.Set("e", fmt.Sprintf("%d", expiresUnix))
	q.Set("n", cfg.HostName)
	pairURI := "agycap://pair?" + q.Encode()

	qrPNG, err := qrcode.Encode(pairURI, qrcode.Medium, 280)
	if err != nil {
		return ActivePairingInfo{}, fmt.Errorf("生成配对二维码失败: %w", err)
	}
	qrDataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(qrPNG)

	info := ActivePairingInfo{
		PairID:      pairID,
		PairURI:     pairURI,
		QRDataURL:   qrDataURL,
		ExpiresAt:   expiresAt.UTC().Format(time.RFC3339),
		ExpiresUnix: expiresUnix,
		Stage:       "waiting_scan",
	}

	sess := &pendingPairSession{
		info:       info,
		psk:        psk[:],
		expiresAt:  expiresAt,
		decisionCh: make(chan pairDecision, 1),
	}

	m.mu.Lock()
	old := m.activePair
	m.activePair = sess
	m.mu.Unlock()

	if old != nil {
		m.finishPendingPair(old, pairDecision{approved: false, reason: "superseded"})
	}
	m.emitState()
	return info, nil
}

// CancelPairing cancels any active pairing session.
func (m *Manager) CancelPairing() {
	m.mu.Lock()
	old := m.activePair
	m.activePair = nil
	m.mu.Unlock()
	if old != nil {
		m.finishPendingPair(old, pairDecision{approved: false, reason: "canceled"})
		m.emitState()
	}
}

// ApprovePairing approves the awaiting Noise_XXpsk0 pairing handshake and trusts the device.
func (m *Manager) ApprovePairing(pairID, deviceName string) (PairedDevice, error) {
	m.mu.Lock()
	pair := m.activePair
	if pair == nil || (strings.TrimSpace(pairID) != "" && pair.info.PairID != strings.TrimSpace(pairID)) {
		m.mu.Unlock()
		return PairedDevice{}, errors.New("当前没有待确认的扫码配对请求")
	}
	if pair.info.Stage != "awaiting_approval" || len(pair.peerStatic) != 32 {
		m.mu.Unlock()
		return PairedDevice{}, errors.New("手机端尚未完成扫码加密握手")
	}
	if time.Now().After(pair.expiresAt) {
		m.activePair = nil
		m.mu.Unlock()
		m.finishPendingPair(pair, pairDecision{approved: false, reason: "pairing_expired"})
		m.emitState()
		return PairedDevice{}, errors.New("配对二维码已过期，请重新生成")
	}

	finalName := strings.TrimSpace(deviceName)
	if finalName == "" {
		finalName = strings.TrimSpace(pair.clientMeta.DeviceName)
	}
	if finalName == "" {
		finalName = "我的手机"
	}
	nowISO := time.Now().UTC().Format(time.RFC3339)
	dev := PairedDevice{
		DeviceID:    DeviceIDFromNoisePub(pair.peerStatic),
		DeviceName:  finalName,
		Platform:    normalizePlatform(pair.clientMeta.Platform),
		NoisePubB64: base64.RawURLEncoding.EncodeToString(pair.peerStatic),
		PairedAt:    nowISO,
		LastSeenAt:  nowISO,
		PushToken:   strings.TrimSpace(pair.clientMeta.PushToken),
	}
	m.activePair = nil
	m.mu.Unlock()

	if err := m.store.UpsertDevice(dev); err != nil {
		m.finishPendingPair(pair, pairDecision{approved: false, reason: "persist_failed"})
		m.emitState()
		return PairedDevice{}, err
	}

	m.finishPendingPair(pair, pairDecision{approved: true, deviceName: finalName})
	m.emitState()
	return dev, nil
}

// RejectPairing rejects the active pairing session.
func (m *Manager) RejectPairing(pairID string) bool {
	m.mu.Lock()
	pair := m.activePair
	if pair == nil || (strings.TrimSpace(pairID) != "" && pair.info.PairID != strings.TrimSpace(pairID)) {
		m.mu.Unlock()
		return false
	}
	m.activePair = nil
	m.mu.Unlock()

	m.finishPendingPair(pair, pairDecision{approved: false, reason: "rejected_by_host"})
	m.emitState()
	return true
}

// RevokeDevice removes a device from devices.json and immediately drops any active connections for it.
func (m *Manager) RevokeDevice(deviceID string) bool {
	deviceID = strings.TrimSpace(deviceID)
	removed := m.store.RemoveDevice(deviceID)
	if !removed {
		return false
	}
	m.mu.Lock()
	set := m.activeConnsByDev[deviceID]
	delete(m.activeConnsByDev, deviceID)
	var toClose []*ChunkedNoiseConn
	for c := range set {
		toClose = append(toClose, c)
	}
	m.mu.Unlock()

	for _, c := range toClose {
		_ = c.Close(RelayCloseForbidden, "device_revoked")
	}
	if m.cb.RevokeConnClose != nil {
		m.cb.RevokeConnClose(deviceID)
	}
	m.emitState()
	return true
}

func (m *Manager) finishPendingPair(pair *pendingPairSession, dec pairDecision) {
	if pair == nil {
		return
	}
	select {
	case pair.decisionCh <- dec:
	default:
	}
}

func (m *Manager) closeAllRemoteSessions(code websocket.StatusCode, reason string) {
	m.mu.Lock()
	var toClose []*ChunkedNoiseConn
	for _, set := range m.activeConnsByDev {
		for c := range set {
			toClose = append(toClose, c)
		}
	}
	m.activeConnsByDev = make(map[string]map[*ChunkedNoiseConn]struct{})
	m.onlineByConnID = make(map[string]string)
	m.mu.Unlock()
	for _, c := range toClose {
		_ = c.Close(code, reason)
	}
}

func (m *Manager) runLoop(ctx context.Context) {
	backoff := 1 * time.Second
	for {
		if ctx.Err() != nil {
			return
		}
		cfg := m.store.Config()
		if !cfg.Enabled {
			return
		}

		m.mu.Lock()
		suspended := m.suspended
		if !suspended {
			m.relayState = RelayStateConnecting
		}
		m.mu.Unlock()
		if suspended {
			select {
			case <-ctx.Done():
				return
			case <-m.reconnectNowCh:
				backoff = 1 * time.Second
				continue
			case <-time.After(2 * time.Second):
				continue
			}
		}

		connectedAt := time.Now()
		err := m.connectAndServeControl(ctx, cfg.RelayURL)
		if ctx.Err() != nil || !m.store.Config().Enabled {
			return
		}
		if time.Since(connectedAt) > 15*time.Second {
			backoff = 1 * time.Second
		}

		m.mu.Lock()
		if !m.suspended && m.store.Config().Enabled {
			m.relayState = RelayStateError
			if err != nil {
				m.relayError = err.Error()
			}
		}
		m.mu.Unlock()
		m.emitState()

		timer := time.NewTimer(backoff)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-m.reconnectNowCh:
			timer.Stop()
			backoff = 1 * time.Second
		case <-timer.C:
			backoff *= 2
			if backoff > 30*time.Second {
				backoff = 30 * time.Second
			}
		}
	}
}

func (m *Manager) connectAndServeControl(ctx context.Context, relayURL string) error {
	id := m.store.Identity()
	wsURL, err := buildRelayWSURL(relayURL, "host_ctrl", id.HostID, "", "")
	if err != nil {
		return err
	}

	dialCtx, dialCancel := context.WithTimeout(ctx, 10*time.Second)
	conn, _, err := websocket.Dial(dialCtx, wsURL, nil)
	dialCancel()
	if err != nil {
		return fmt.Errorf("连接中继失败: %w", err)
	}
	conn.SetReadLimit(MaxLogicalFrameBytes)

	if err := m.sendSignedHostAuth(ctx, conn); err != nil {
		_ = conn.CloseNow()
		return err
	}

	ackCtx, ackCancel := context.WithTimeout(ctx, 8*time.Second)
	msgType, ackRaw, err := conn.Read(ackCtx)
	ackCancel()
	if err != nil || msgType != websocket.MessageText {
		_ = conn.CloseNow()
		return fmt.Errorf("中继控制鉴权未确认: %v", err)
	}
	var ack struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(ackRaw, &ack); err != nil || ack.Type != "host_auth_ok" {
		_ = conn.CloseNow()
		return errors.New("中继返回非法的控制握手响应")
	}

	m.mu.Lock()
	m.ctrlConn = conn
	m.relayState = RelayStateConnected
	m.relayError = ""
	m.mu.Unlock()
	m.emitState()

	defer func() {
		m.mu.Lock()
		if m.ctrlConn == conn {
			m.ctrlConn = nil
		}
		m.mu.Unlock()
		_ = conn.CloseNow()
	}()

	ctrlCtx, ctrlCancel := context.WithCancel(ctx)
	defer ctrlCancel()

	go func() {
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctrlCtx.Done():
				return
			case <-ticker.C:
				pCtx, pCancel := context.WithTimeout(ctrlCtx, 10*time.Second)
				pErr := conn.Ping(pCtx)
				pCancel()
				if pErr != nil {
					_ = conn.CloseNow()
					return
				}
			}
		}
	}()

	for {
		msgType, raw, err := conn.Read(ctrlCtx)
		if err != nil {
			return err
		}
		if msgType != websocket.MessageText {
			continue
		}
		var ctrlMsg struct {
			Type   string `json:"type"`
			ConnID string `json:"connId"`
			Mode   string `json:"mode"`
		}
		if err := json.Unmarshal(raw, &ctrlMsg); err != nil {
			continue
		}
		switch ctrlMsg.Type {
		case "open_conn":
			if ctrlMsg.ConnID != "" {
				go m.handleOpenConn(ctx, relayURL, ctrlMsg.ConnID, ctrlMsg.Mode)
			}
		case "conn_closed":
			// Data goroutine cleans up on socket EOF; ignore silently.
		}
	}
}

func (m *Manager) sendSignedHostAuth(ctx context.Context, conn *websocket.Conn) error {
	var nonceBytes [12]byte
	_, _ = rand.Read(nonceBytes[:])
	nonce := hex.EncodeToString(nonceBytes[:])
	issuedAt := time.Now().Unix()
	hostID, pubB64, sigB64 := m.store.SignRelayAuth(nonce, issuedAt)
	frame := map[string]any{
		"type":      "host_auth",
		"hostId":    hostID,
		"pubKey":    pubB64,
		"nonce":     nonce,
		"issuedAt":  issuedAt,
		"signature": sigB64,
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	wCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	return conn.Write(wCtx, websocket.MessageText, raw)
}

func (m *Manager) sendCtrlJSON(conn *websocket.Conn, v any) {
	raw, err := json.Marshal(v)
	if err != nil {
		return
	}
	m.ctrlWriteMu.Lock()
	defer m.ctrlWriteMu.Unlock()
	wCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = conn.Write(wCtx, websocket.MessageText, raw)
}

// NotifyOfflineDevices sends zero-plaintext push_wake signals through the relay control channel
// to paired mobile devices that have a pushToken and are currently disconnected (5s per-device debounce).
func (m *Manager) NotifyOfflineDevices(category string) int {
	switch category {
	case "needs_you", "task_done", "error", "wake":
	default:
		return 0
	}

	devices := m.store.ListDevices()
	if len(devices) == 0 {
		return 0
	}

	type pendingWake struct {
		DeviceID  string
		PushToken string
		Platform  string
	}

	now := time.Now()
	m.mu.Lock()
	ctrl := m.ctrlConn
	if m.closed || ctrl == nil || len(devices) == 0 {
		m.mu.Unlock()
		return 0
	}
	if m.pushLastSent == nil {
		m.pushLastSent = make(map[string]time.Time)
	}
	// 定期清理过期防抖记录，避免长期运行积累无用键。
	if len(m.pushLastSent) > 256 {
		cutoff := now.Add(-1 * time.Minute)
		for k, ts := range m.pushLastSent {
			if ts.Before(cutoff) {
				delete(m.pushLastSent, k)
			}
		}
	}
	var pending []pendingWake
	for _, dev := range devices {
		if len(m.activeConnsByDev[dev.DeviceID]) > 0 {
			continue
		}
		token := strings.TrimSpace(dev.PushToken)
		if token == "" {
			continue
		}
		plat := strings.ToLower(strings.TrimSpace(dev.Platform))
		if plat != "ios" && plat != "android" {
			continue
		}
		debounceKey := dev.DeviceID + ":" + category
		if last, ok := m.pushLastSent[debounceKey]; ok && now.Sub(last) < 5*time.Second {
			continue
		}
		m.pushLastSent[debounceKey] = now
		pending = append(pending, pendingWake{
			DeviceID:  dev.DeviceID,
			PushToken: token,
			Platform:  plat,
		})
	}
	m.mu.Unlock()

	for _, item := range pending {
		m.sendCtrlJSON(ctrl, map[string]any{
			"type":      "push_wake",
			"deviceId":  item.DeviceID,
			"pushToken": item.PushToken,
			"platform":  item.Platform,
			"category":  category,
		})
	}
	return len(pending)
}

func (m *Manager) handleOpenConn(parentCtx context.Context, relayURL, connID, mode string) {
	id := m.store.Identity()
	wsURL, err := buildRelayWSURL(relayURL, "host_data", id.HostID, connID, "")
	if err != nil {
		return
	}
	dialCtx, cancel := context.WithTimeout(parentCtx, 10*time.Second)
	ws, _, err := websocket.Dial(dialCtx, wsURL, nil)
	cancel()
	if err != nil {
		return
	}
	ws.SetReadLimit(MaxLogicalFrameBytes)

	if err := m.sendSignedHostAuth(parentCtx, ws); err != nil {
		_ = ws.CloseNow()
		return
	}

	if mode == "pair" {
		m.servePairingDataConn(parentCtx, ws)
		return
	}
	m.serveConnectDataConn(parentCtx, ws, connID)
}

func (m *Manager) servePairingDataConn(ctx context.Context, ws *websocket.Conn) {
	defer ws.CloseNow()

	m.mu.Lock()
	pair := m.activePair
	if pair == nil || time.Now().After(pair.expiresAt) || pair.consumed || pair.failedTries >= maxPairFailedAttempts {
		if pair != nil && time.Now().After(pair.expiresAt) {
			m.activePair = nil
		}
		m.mu.Unlock()
		_ = ws.Close(RelayCloseForbidden, "no_active_pairing")
		return
	}
	pairID := pair.info.PairID
	psk := append([]byte(nil), pair.psk...)
	m.mu.Unlock()

	cfg := m.store.Config()
	id := m.store.Identity()
	hostMeta := HostHandshakeMeta{
		HostID:        id.HostID,
		HostName:      cfg.HostName,
		ServerVersion: m.cb.ServerVersion,
	}

	res, err := ResponderPairHandshake(ctx, ws, m.store.NoiseKeypair(), id.HostID, pairID, psk, hostMeta)
	if err != nil {
		m.mu.Lock()
		if m.activePair == pair {
			pair.failedTries++
			if pair.failedTries >= maxPairFailedAttempts {
				m.activePair = nil
			}
		}
		m.mu.Unlock()
		_ = ws.Close(RelayAuthCloseUnauthorized, "pair_handshake_failed")
		m.emitState()
		return
	}

	m.mu.Lock()
	if m.activePair != pair || pair.consumed || time.Now().After(pair.expiresAt) {
		m.mu.Unlock()
		_ = res.Conn.Close(RelayCloseForbidden, "pairing_unavailable")
		return
	}
	pair.consumed = true
	pair.conn = res.Conn
	pair.peerStatic = res.PeerStatic
	pair.clientMeta = res.ClientMeta
	pair.sas = res.SAS
	pair.info.Stage = "awaiting_approval"
	pair.info.SAS = res.SAS
	pair.info.PendingDeviceID = DeviceIDFromNoisePub(res.PeerStatic)
	pair.info.PendingDeviceName = nonEmpty(res.ClientMeta.DeviceName, "手机设备")
	pair.info.PendingPlatform = normalizePlatform(res.ClientMeta.Platform)
	m.mu.Unlock()
	m.emitState()

	awaitPayload, _ := json.Marshal(map[string]any{
		"type":     "pair_status",
		"status":   "awaiting_approval",
		"sas":      res.SAS,
		"hostId":   id.HostID,
		"hostName": cfg.HostName,
	})
	wCtx, wCancel := context.WithTimeout(ctx, 5*time.Second)
	_ = res.Conn.WriteFrame(wCtx, awaitPayload)
	wCancel()

	// Wait for host operator approval, rejection, cancellation, or expiry.
	remaining := time.Until(pair.expiresAt)
	if remaining < time.Second {
		remaining = time.Second
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()

	var dec pairDecision
	select {
	case dec = <-pair.decisionCh:
	case <-timer.C:
		m.mu.Lock()
		if m.activePair == pair {
			m.activePair = nil
		}
		m.mu.Unlock()
		dec = pairDecision{approved: false, reason: "pairing_expired"}
		m.emitState()
	case <-ctx.Done():
		dec = pairDecision{approved: false, reason: "host_closed"}
	}

	if dec.approved {
		msg, _ := json.Marshal(map[string]any{
			"type":            "pair_approved",
			"deviceId":        DeviceIDFromNoisePub(res.PeerStatic),
			"deviceName":      dec.deviceName,
			"hostId":          id.HostID,
			"hostName":        cfg.HostName,
			"hostNoisePubB64": id.NoiseStaticPubB64,
		})
		sendCtx, sendCancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = res.Conn.WriteFrame(sendCtx, msg)
		sendCancel()
		time.Sleep(150 * time.Millisecond)
		_ = res.Conn.Close(websocket.StatusNormalClosure, "pair_approved")
		return
	}

	msg, _ := json.Marshal(map[string]any{
		"type":   "pair_rejected",
		"reason": nonEmpty(dec.reason, "rejected"),
	})
	sendCtx, sendCancel := context.WithTimeout(context.Background(), 3*time.Second)
	_ = res.Conn.WriteFrame(sendCtx, msg)
	sendCancel()
	time.Sleep(100 * time.Millisecond)
	_ = res.Conn.Close(RelayCloseForbidden, nonEmpty(dec.reason, "pair_rejected"))
}

func (m *Manager) serveConnectDataConn(ctx context.Context, ws *websocket.Conn, connID string) {
	cfg := m.store.Config()
	id := m.store.Identity()
	hostMeta := HostHandshakeMeta{
		HostID:        id.HostID,
		HostName:      cfg.HostName,
		ServerVersion: m.cb.ServerVersion,
	}

	noiseConn, dev, clientMeta, err := ResponderConnectHandshake(
		ctx,
		ws,
		m.store.NoiseKeypair(),
		id.HostID,
		hostMeta,
		m.store.FindDeviceByPub,
	)
	if err != nil {
		if errors.Is(err, ErrDeviceRevoked) {
			_ = ws.Close(RelayCloseForbidden, "device_revoked")
		} else {
			_ = ws.Close(RelayAuthCloseUnauthorized, "handshake_failed")
		}
		return
	}

	m.store.TouchDevice(dev.DeviceID, clientMeta.PushToken)
	dev, _ = m.store.GetDevice(dev.DeviceID)

	m.trackConn(dev.DeviceID, connID, noiseConn)
	m.emitState()

	defer func() {
		m.untrackConn(dev.DeviceID, connID, noiseConn)
		m.emitState()
	}()

	if m.cb.AttachSession != nil {
		m.cb.AttachSession(ctx, dev, noiseConn)
	} else {
		_ = noiseConn.Close(websocket.StatusInternalError, "no_session_handler")
	}
}

func (m *Manager) trackConn(deviceID, connID string, conn *ChunkedNoiseConn) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onlineByConnID[connID] = deviceID
	set := m.activeConnsByDev[deviceID]
	if set == nil {
		set = make(map[*ChunkedNoiseConn]struct{})
		m.activeConnsByDev[deviceID] = set
	}
	set[conn] = struct{}{}
}

func (m *Manager) untrackConn(deviceID, connID string, conn *ChunkedNoiseConn) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.onlineByConnID, connID)
	if set := m.activeConnsByDev[deviceID]; set != nil {
		delete(set, conn)
		if len(set) == 0 {
			delete(m.activeConnsByDev, deviceID)
		}
	}
}

func (m *Manager) emitState() {
	if m.cb.OnStateChanged == nil {
		return
	}
	m.cb.OnStateChanged(m.Status())
}

func buildRelayWSURL(base, role, hostID, connID, mode string) (string, error) {
	norm, err := NormalizeRelayURL(base)
	if err != nil {
		return "", err
	}
	u, err := url.Parse(norm)
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("v", "1")
	q.Set("role", role)
	q.Set("hostId", hostID)
	if connID != "" {
		q.Set("connId", connID)
	}
	if mode != "" {
		q.Set("mode", mode)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func normalizePlatform(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "ios":
		return "ios"
	case "android":
		return "android"
	case "macos", "darwin":
		return "macos"
	case "windows":
		return "windows"
	default:
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			return trimmed
		}
		return "mobile"
	}
}

func nonEmpty(vals ...string) string {
	for _, v := range vals {
		if trimmed := strings.TrimSpace(v); trimmed != "" {
			return trimmed
		}
	}
	return ""
}
