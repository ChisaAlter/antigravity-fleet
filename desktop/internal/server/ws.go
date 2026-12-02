package server

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/store"
)

type clientFrame struct {
	Type      string          `json:"type"`
	Token     string          `json:"token,omitempty"`
	SinceSeq  int64           `json:"sinceSeq,omitempty"`
	CaptainID string          `json:"captainId,omitempty"`
	RootJamID string          `json:"rootJamId,omitempty"` // legacy subscribe scope alias
	ID        string          `json:"id,omitempty"`
	Method    string          `json:"method,omitempty"`
	Params    json.RawMessage `json:"params,omitempty"`
}

type serverFrame struct {
	Type          string                  `json:"type"`
	ServerVersion string                  `json:"serverVersion,omitempty"`
	LatestSeq     int64                   `json:"latestSeq,omitempty"`
	ConnectionID  string                  `json:"connectionId,omitempty"`
	Error         *RPCError               `json:"error,omitempty"`
	Seq           int64                   `json:"seq,omitempty"`
	Payload       any                     `json:"payload,omitempty"`
	Snapshot      *store.StateSnapshot    `json:"snapshot,omitempty"`
	ID            string                  `json:"id,omitempty"`
	Result        any                     `json:"result,omitempty"`
	JamID         string                  `json:"jamId,omitempty"`
	RunID         string                  `json:"runId,omitempty"`
	Stream        string                  `json:"stream,omitempty"`
	Text          string                  `json:"text,omitempty"`
	Step          *store.DeltaStepPayload `json:"step,omitempty"`
	Patch         *store.StatePatch       `json:"patch,omitempty"`
}

type wsBufferedBroadcast struct {
	raw []byte
	seq int64 // >0 when frame is a sequenced "event"
}

type wsClient struct {
	srv          *Server
	conn         *websocket.Conn
	connectionID string
	sendCh       chan []byte
	doneCh       chan struct{}

	mu              sync.RWMutex
	authenticated   bool
	subscribed      bool
	subscribing     bool
	captainScope    string
	pendingBuf      []wsBufferedBroadcast
	pendingOverflow bool
	resyncNotified  bool
	closed          bool
}

func (s *Server) handleWebSocket(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		http.Error(w, "server shutting down", http.StatusServiceUnavailable)
		return
	}

	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		InsecureSkipVerify: true,
	})
	if err != nil {
		return
	}
	conn.SetReadLimit(maxWSMessageBytes)

	client := &wsClient{
		srv:          s,
		conn:         conn,
		connectionID: "ws_" + generateTokenHex(8),
		sendCh:       make(chan []byte, wsOutboundQueueCap),
		doneCh:       make(chan struct{}),
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = conn.Close(websocket.StatusGoingAway, "server_shutdown")
		return
	}
	s.clients[client] = struct{}{}
	s.mu.Unlock()

	defer func() {
		s.removeClient(client)
		client.closeNow()
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go client.writeLoop(ctx)

	authTimer := time.AfterFunc(s.authTimeout, func() {
		client.mu.RLock()
		authed := client.authenticated
		client.mu.RUnlock()
		if !authed {
			client.rejectUnauthorized("Authentication timeout")
		}
	})
	defer authTimer.Stop()

	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			return
		}
		s.handleWSMessage(client, authTimer, raw)
	}
}

func (s *Server) removeClient(c *wsClient) {
	s.mu.Lock()
	delete(s.clients, c)
	s.mu.Unlock()
}

func (s *Server) handleWSMessage(c *wsClient, authTimer *time.Timer, raw []byte) {
	var frame clientFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		if !c.isAuthenticated() {
			c.rejectUnauthorized("Malformed auth frame")
		}
		return
	}

	if !c.isAuthenticated() {
		if frame.Type != "auth" || frame.Token == "" {
			c.rejectUnauthorized("First frame must be auth")
			return
		}
		if !safeTokenEqual(frame.Token, s.token) {
			c.rejectUnauthorized("Invalid token")
			return
		}
		authTimer.Stop()
		c.setAuthenticated(true)
		c.sendFrame(serverFrame{
			Type:          "auth_ok",
			ServerVersion: s.serverVersion,
			LatestSeq:     s.store.LatestSeq(),
			ConnectionID:  c.connectionID,
		})
		return
	}

	switch frame.Type {
	case "subscribe":
		scope := strings.TrimSpace(frame.CaptainID)
		if scope == "" {
			scope = strings.TrimSpace(frame.RootJamID)
		}

		// Begin buffering live broadcasts before taking snapshot so no events or patches
		// emitted during SnapshotFor -> setSubscribed are lost.
		c.beginSubscribe(scope)

		latestSeq := s.store.LatestSeq()
		backlogResynced := false
		if frame.SinceSeq > 0 && frame.SinceSeq <= latestSeq {
			events := s.store.EventsSince(frame.SinceSeq, scope)
			if len(events) > wsResyncThreshold {
				backlogResynced = true
				c.sendFrame(serverFrame{
					Type:      "resync_required",
					LatestSeq: latestSeq,
					Payload: map[string]any{
						"reason":       "backlog_exceeded",
						"missedEvents": len(events),
						"latestSeq":    latestSeq,
					},
				})
			} else {
				for _, ev := range events {
					evCopy := ev
					c.sendFrame(serverFrame{
						Type:    "event",
						Seq:     evCopy.Seq,
						Payload: evCopy,
					})
				}
			}
		}

		snap := s.store.SnapshotFor(scope, 300)
		for _, j := range snap.Jams {
			s.setCachedJamCaptain(j.ID, wsScopeKeyForJam(j))
		}
		c.sendFrame(serverFrame{
			Type:     "snapshot",
			Snapshot: &snap,
		})

		pending, overflow := c.finishSubscribe()
		if overflow && !backlogResynced {
			c.sendFrame(serverFrame{
				Type:      "resync_required",
				LatestSeq: s.store.LatestSeq(),
				Payload: map[string]any{
					"reason":    "subscribe_buffer_overflow",
					"latestSeq": s.store.LatestSeq(),
				},
			})
		} else {
			for _, item := range pending {
				if item.seq > 0 && item.seq <= snap.LatestSeq {
					continue
				}
				c.enqueueBroadcast(item.raw)
			}
		}

	case "rpc":
		if frame.ID == "" || frame.Method == "" {
			if frame.ID != "" {
				c.sendFrame(serverFrame{
					Type:  "rpc_result",
					ID:    frame.ID,
					Error: &RPCError{Code: "INVALID_REQUEST", Message: "Missing rpc method or id"},
				})
			}
			return
		}
		reqID := frame.ID
		method := frame.Method
		params := append(json.RawMessage(nil), frame.Params...)
		go func() {
			res, rpcErr := s.handleRPC(context.Background(), method, params)
			if rpcErr != nil {
				c.sendFrame(serverFrame{
					Type:  "rpc_result",
					ID:    reqID,
					Error: rpcErr,
				})
				return
			}
			c.sendFrame(serverFrame{
				Type:   "rpc_result",
				ID:     reqID,
				Result: res,
			})
		}()
	}
}

// BroadcastEvent pushes an event ServerFrame to all authenticated & subscribed clients.
func (s *Server) BroadcastEvent(ev store.EventRecord) {
	s.cacheJamCaptainFromStore(ev.JamID)
	s.broadcastFrame(serverFrame{
		Type:    "event",
		Seq:     ev.Seq,
		Payload: ev,
	}, ev.JamID, ev.Seq)
}

// BroadcastDelta pushes a streaming delta ServerFrame to all authenticated & subscribed clients.
func (s *Server) BroadcastDelta(jamID, runID, stream, text string, step *store.DeltaStepPayload) {
	s.cacheJamCaptainFromStore(jamID)
	s.broadcastFrame(serverFrame{
		Type:   "delta",
		JamID:  jamID,
		RunID:  runID,
		Stream: stream,
		Text:   text,
		Step:   step,
	}, jamID, 0)
}

// BroadcastStatePatch pushes a state_patch ServerFrame to all authenticated & subscribed clients.
func (s *Server) BroadcastStatePatch(patch store.StatePatch) {
	for _, j := range patch.Jams {
		s.setCachedJamCaptain(j.ID, wsScopeKeyForJam(j))
	}

	s.mu.RLock()
	clients := make([]*wsClient, 0, len(s.clients))
	for c := range s.clients {
		clients = append(clients, c)
	}
	s.mu.RUnlock()

	var sharedPayload []byte
	for _, c := range clients {
		if !c.isInterestedInBroadcast() {
			continue
		}
		capScope := c.getCaptainScope()
		if capScope == "" {
			if sharedPayload == nil {
				data, err := json.Marshal(serverFrame{Type: "state_patch", Patch: &patch})
				if err != nil {
					return
				}
				sharedPayload = data
			}
			c.deliverBroadcast(sharedPayload, 0)
			continue
		}

		filtered := s.filterPatchForCaptain(patch, capScope)
		if filtered == nil {
			continue
		}
		data, err := json.Marshal(serverFrame{Type: "state_patch", Patch: filtered})
		if err != nil {
			continue
		}
		c.deliverBroadcast(data, 0)
	}

	// Clean up removed jam cache entries ONLY AFTER all scoped clients have matched them.
	if len(patch.RemovedJamIDs) > 0 {
		s.captainCacheMu.Lock()
		for _, id := range patch.RemovedJamIDs {
			delete(s.jamCaptainCache, id)
		}
		s.captainCacheMu.Unlock()
	}
}

func (s *Server) broadcastFrame(frame serverFrame, targetJamID string, eventSeq int64) {
	s.mu.RLock()
	if len(s.clients) == 0 {
		s.mu.RUnlock()
		return
	}
	clients := make([]*wsClient, 0, len(s.clients))
	for c := range s.clients {
		clients = append(clients, c)
	}
	s.mu.RUnlock()

	var payload []byte
	for _, c := range clients {
		if !c.isInterestedInBroadcast() {
			continue
		}
		capScope := c.getCaptainScope()
		if capScope != "" && targetJamID != "" && !s.matchesCaptainScope(targetJamID, capScope) {
			continue
		}
		if payload == nil {
			data, err := json.Marshal(frame)
			if err != nil {
				return
			}
			payload = data
		}
		c.deliverBroadcast(payload, eventSeq)
	}
}

const standaloneSessionScope = "__standalone_session__"

func captainIDForJam(j store.Jam) string {
	if j.Role == store.JamRoleSession {
		return ""
	}
	if j.Role == store.RoleCaptain || j.CaptainID == "" {
		return j.ID
	}
	return j.CaptainID
}

func wsScopeKeyForJam(j store.Jam) string {
	if j.Role == store.JamRoleSession {
		return standaloneSessionScope
	}
	return captainIDForJam(j)
}

func (s *Server) getCachedJamCaptain(jamID string) (string, bool) {
	if jamID == "" {
		return "", false
	}
	s.captainCacheMu.RLock()
	val, ok := s.jamCaptainCache[jamID]
	s.captainCacheMu.RUnlock()
	return val, ok && val != ""
}

func (s *Server) setCachedJamCaptain(jamID, captainID string) {
	if jamID == "" || captainID == "" {
		return
	}
	s.captainCacheMu.Lock()
	s.jamCaptainCache[jamID] = captainID
	s.captainCacheMu.Unlock()
}

func (s *Server) cacheJamCaptainFromStore(jamID string) {
	if jamID == "" {
		return
	}
	if _, ok := s.getCachedJamCaptain(jamID); ok {
		return
	}
	if j, ok := s.store.GetJam(jamID); ok {
		s.setCachedJamCaptain(jamID, wsScopeKeyForJam(j))
	}
}

func (s *Server) matchesCaptainScope(jamID, captainID string) bool {
	if jamID == captainID {
		return true
	}
	if cached, ok := s.getCachedJamCaptain(jamID); ok {
		if cached == standaloneSessionScope {
			return true
		}
		return cached == captainID
	}
	if j, ok := s.store.GetJam(jamID); ok {
		key := wsScopeKeyForJam(j)
		s.setCachedJamCaptain(jamID, key)
		if key == standaloneSessionScope {
			return true
		}
		return key == captainID
	}
	return false
}

func (s *Server) filterPatchForCaptain(patch store.StatePatch, captainID string) *store.StatePatch {
	var out store.StatePatch
	hasContent := false

	for _, j := range patch.Jams {
		if j.Role == store.JamRoleSession || j.ID == captainID || captainIDForJam(j) == captainID {
			out.Jams = append(out.Jams, j)
			hasContent = true
		}
	}
	for _, id := range patch.RemovedJamIDs {
		if s.matchesCaptainScope(id, captainID) {
			out.RemovedJamIDs = append(out.RemovedJamIDs, id)
			hasContent = true
		}
	}
	for _, c := range patch.Captains {
		if c.JamID == captainID {
			out.Captains = append(out.Captains, c)
			hasContent = true
		}
	}
	for _, id := range patch.RemovedCaptainIDs {
		if id == captainID {
			out.RemovedCaptainIDs = append(out.RemovedCaptainIDs, id)
			hasContent = true
		}
	}
	for _, card := range patch.Cards {
		if card.Role == store.JamRoleSession || card.JamID == captainID || card.CaptainID == captainID {
			out.Cards = append(out.Cards, card)
			hasContent = true
		}
	}
	for _, t := range patch.Tasks {
		if t.CaptainID == captainID {
			out.Tasks = append(out.Tasks, t)
			hasContent = true
		}
	}
	if len(patch.RemovedTaskIDs) > 0 {
		out.RemovedTaskIDs = append(out.RemovedTaskIDs, patch.RemovedTaskIDs...)
		hasContent = true
	}
	for _, ask := range patch.Asks {
		if ask.CaptainID == captainID || s.matchesCaptainScope(ask.JamID, captainID) {
			out.Asks = append(out.Asks, ask)
			hasContent = true
		}
	}
	for _, wt := range patch.Worktrees {
		if wt.CaptainID == captainID || s.matchesCaptainScope(wt.JamID, captainID) {
			out.Worktrees = append(out.Worktrees, wt)
			hasContent = true
		}
	}
	if len(patch.RemovedWorktreeIDs) > 0 {
		out.RemovedWorktreeIDs = append(out.RemovedWorktreeIDs, patch.RemovedWorktreeIDs...)
		hasContent = true
	}
	if patch.DriveChanged != nil && patch.DriveChanged.CaptainID == captainID {
		dc := *patch.DriveChanged
		out.DriveChanged = &dc
		hasContent = true
	}
	for _, l := range patch.Ledgers {
		if s.matchesCaptainScope(l.JamID, captainID) {
			out.Ledgers = append(out.Ledgers, l)
			hasContent = true
		}
	}
	if patch.Settings != nil {
		out.Settings = patch.Settings
		hasContent = true
	}
	if patch.RuntimeStatus != nil {
		out.RuntimeStatus = patch.RuntimeStatus
		hasContent = true
	}
	if patch.Models != nil {
		out.Models = patch.Models
		hasContent = true
	}
	if patch.RecentWorkspaces != nil {
		out.RecentWorkspaces = patch.RecentWorkspaces
		hasContent = true
	}
	if !hasContent {
		return nil
	}
	return &out
}

func (c *wsClient) isAuthenticated() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.authenticated
}

func (c *wsClient) setAuthenticated(v bool) {
	c.mu.Lock()
	c.authenticated = v
	c.mu.Unlock()
}

func (c *wsClient) beginSubscribe(captainScope string) {
	c.mu.Lock()
	c.subscribed = false
	c.subscribing = true
	c.captainScope = captainScope
	c.pendingBuf = nil
	c.pendingOverflow = false
	c.resyncNotified = false
	c.mu.Unlock()
}

func (c *wsClient) finishSubscribe() ([]wsBufferedBroadcast, bool) {
	c.mu.Lock()
	pending := c.pendingBuf
	overflow := c.pendingOverflow
	c.pendingBuf = nil
	c.pendingOverflow = false
	c.subscribing = false
	c.subscribed = true
	c.mu.Unlock()
	return pending, overflow
}

func (c *wsClient) isInterestedInBroadcast() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return !c.closed && c.authenticated && (c.subscribed || c.subscribing)
}

func (c *wsClient) getCaptainScope() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.captainScope
}

func (c *wsClient) deliverBroadcast(data []byte, eventSeq int64) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	if c.subscribing {
		if len(c.pendingBuf) >= wsResyncThreshold {
			c.pendingOverflow = true
			c.pendingBuf = nil
		} else if !c.pendingOverflow {
			c.pendingBuf = append(c.pendingBuf, wsBufferedBroadcast{raw: data, seq: eventSeq})
		}
		c.mu.Unlock()
		return
	}
	if !c.subscribed {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()

	c.enqueueBroadcast(data)
}

func (c *wsClient) sendFrame(frame serverFrame) {
	data, err := json.Marshal(frame)
	if err != nil {
		return
	}
	c.enqueueRaw(data)
}

// enqueueBroadcast pushes broadcast frames while reserving headroom above wsResyncThreshold
// so RPC responses and resync_required notices never get dropped or trigger slow_consumer loops.
func (c *wsClient) enqueueBroadcast(data []byte) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	if len(c.sendCh) >= wsResyncThreshold {
		needNotice := !c.resyncNotified
		c.resyncNotified = true
		c.mu.Unlock()
		if needNotice {
			latestSeq := c.srv.store.LatestSeq()
			notice, err := json.Marshal(serverFrame{
				Type:      "resync_required",
				LatestSeq: latestSeq,
				Payload: map[string]any{
					"reason":    "outbound_queue_pressure",
					"latestSeq": latestSeq,
				},
			})
			if err == nil {
				select {
				case c.sendCh <- notice:
				case <-c.doneCh:
				default:
				}
			}
		}
		return
	}
	c.mu.Unlock()

	select {
	case c.sendCh <- data:
	case <-c.doneCh:
	default:
	}
}

func (c *wsClient) enqueueRaw(data []byte) {
	c.mu.RLock()
	closed := c.closed
	c.mu.RUnlock()
	if closed {
		return
	}

	select {
	case c.sendCh <- data:
	case <-c.doneCh:
	default:
		c.closeWithStatus(websocket.StatusPolicyViolation, "slow_consumer")
	}
}

func (c *wsClient) writeLoop(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case <-c.doneCh:
			return
		case msg := <-c.sendCh:
			if len(c.sendCh) < wsResyncThreshold/2 {
				c.mu.Lock()
				if c.resyncNotified {
					c.resyncNotified = false
				}
				c.mu.Unlock()
			}
			writeCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := c.conn.Write(writeCtx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				c.closeNow()
				return
			}
		}
	}
}

func (c *wsClient) rejectUnauthorized(message string) {
	data, err := json.Marshal(serverFrame{
		Type: "auth_error",
		Error: &RPCError{
			Code:    "UNAUTHORIZED",
			Message: message,
		},
	})
	if err == nil {
		writeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = c.conn.Write(writeCtx, websocket.MessageText, data)
		cancel()
	}
	c.closeWithStatus(wsAuthCloseCode, "unauthorized")
}

func (c *wsClient) closeWithStatus(code websocket.StatusCode, reason string) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.pendingBuf = nil
	close(c.doneCh)
	c.mu.Unlock()

	_ = c.conn.Close(code, reason)
}

func (c *wsClient) closeNow() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.pendingBuf = nil
	close(c.doneCh)
	c.mu.Unlock()

	_ = c.conn.CloseNow()
}
