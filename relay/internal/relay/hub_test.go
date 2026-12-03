package relay

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func mustGenerateHostKeys(t *testing.T) (string, ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return HostIDFromAuthPub(pub), pub, priv
}

func makeHostAuthFrame(hostID string, pub ed25519.PublicKey, priv ed25519.PrivateKey, nonce string, ts int64) []byte {
	msg := BuildHostAuthMessage(hostID, nonce, ts)
	sig := ed25519.Sign(priv, msg)
	raw, _ := json.Marshal(map[string]any{
		"type":      "host_auth",
		"hostId":    hostID,
		"pubKey":    base64.RawURLEncoding.EncodeToString(pub),
		"nonce":     nonce,
		"issuedAt":  ts,
		"signature": base64.RawURLEncoding.EncodeToString(sig),
	})
	return raw
}

func dialWS(t *testing.T, url string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatalf("Dial(%s): %v", url, err)
	}
	conn.SetReadLimit(DefaultMaxFrameBytes)
	return conn
}

func TestRelayAuthRejectsHijackAndNonceReplay(t *testing.T) {
	hub := NewHub(Config{})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)
	_, attackerPub, attackerPriv := mustGenerateHostKeys(t)

	// 1. Hijack attempt: claiming victim hostID with attacker key -> 4401
	c1 := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer c1.CloseNow()
	authBad := makeHostAuthFrame(hostID, attackerPub, attackerPriv, "nonce_hijack_1", time.Now().Unix())
	if err := c1.Write(context.Background(), websocket.MessageText, authBad); err != nil {
		t.Fatalf("Write hijack auth: %v", err)
	}
	_, _, err := c1.Read(context.Background())
	if websocket.CloseStatus(err) != StatusUnauthorized {
		t.Fatalf("expected 4401 on hijack attempt, got %v (status=%d)", err, websocket.CloseStatus(err))
	}

	// 2. Valid auth succeeds and receives host_auth_ok
	c2 := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer c2.CloseNow()
	const usedNonce = "nonce_valid_replay_test_1"
	authOK := makeHostAuthFrame(hostID, pub, priv, usedNonce, time.Now().Unix())
	if err := c2.Write(context.Background(), websocket.MessageText, authOK); err != nil {
		t.Fatalf("Write valid auth: %v", err)
	}
	_, ackRaw, err := c2.Read(context.Background())
	if err != nil {
		t.Fatalf("Read host_auth_ok: %v", err)
	}
	var ack map[string]any
	if err := json.Unmarshal(ackRaw, &ack); err != nil || ack["type"] != "host_auth_ok" {
		t.Fatalf("unexpected ack: %s", string(ackRaw))
	}

	// 3. Replaying exact same nonce must be rejected with 4401
	c3 := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer c3.CloseNow()
	if err := c3.Write(context.Background(), websocket.MessageText, authOK); err != nil {
		t.Fatalf("Write replay auth: %v", err)
	}
	_, _, err = c3.Read(context.Background())
	if websocket.CloseStatus(err) != StatusUnauthorized {
		t.Fatalf("expected 4401 on nonce replay, got %v (status=%d)", err, websocket.CloseStatus(err))
	}
}

func TestRelayClientReceivesHostOfflineWhenNoHostOnline(t *testing.T) {
	hub := NewHub(Config{})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, _, _ := mustGenerateHostKeys(t)
	client := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=connect")
	defer client.CloseNow()

	_, _, err := client.Read(context.Background())
	if websocket.CloseStatus(err) != StatusHostOffline {
		t.Fatalf("expected 4404 host_offline, got %v (status=%d)", err, websocket.CloseStatus(err))
	}
}

func TestRelayBlindForwardingLargeBinaryAndClosePropagation(t *testing.T) {
	hub := NewHub(Config{})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)

	// Host control connects
	ctrl := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer ctrl.CloseNow()
	if err := ctrl.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "ctrl_nonce_1", time.Now().Unix())); err != nil {
		t.Fatalf("write ctrl auth: %v", err)
	}
	_, _, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("read ctrl auth_ok: %v", err)
	}

	// Client connects and immediately sends buffered handshake message before host_data attaches
	client := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=pair")
	defer client.CloseNow()
	preAttachPayload := []byte("early-noise-msg1-bytes")
	if err := client.Write(context.Background(), websocket.MessageBinary, preAttachPayload); err != nil {
		t.Fatalf("client early write: %v", err)
	}

	// Control receives open_conn
	_, openRaw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("ctrl read open_conn: %v", err)
	}
	var openMsg struct {
		Type   string `json:"type"`
		ConnID string `json:"connId"`
		Mode   string `json:"mode"`
	}
	if err := json.Unmarshal(openRaw, &openMsg); err != nil || openMsg.Type != "open_conn" || openMsg.Mode != "pair" || openMsg.ConnID == "" {
		t.Fatalf("unexpected open_conn frame: %s", string(openRaw))
	}

	// Host opens host_data for connId
	hostData := dialWS(t, wsURL+"/ws?v=1&role=host_data&hostId="+hostID+"&connId="+openMsg.ConnID)
	defer hostData.CloseNow()
	if err := hostData.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "data_nonce_1", time.Now().Unix())); err != nil {
		t.Fatalf("write host_data auth: %v", err)
	}

	// Host data receives flushed buffered frame
	msgType, flushed, err := hostData.Read(context.Background())
	if err != nil {
		t.Fatalf("hostData read flushed: %v", err)
	}
	if msgType != websocket.MessageBinary || !bytes.Equal(flushed, preAttachPayload) {
		t.Fatalf("unexpected flushed frame: type=%v len=%d", msgType, len(flushed))
	}

	// Bidirectional 256 KiB binary transfer
	large := make([]byte, 256*1024)
	_, _ = rand.Read(large)
	if err := hostData.Write(context.Background(), websocket.MessageBinary, large); err != nil {
		t.Fatalf("hostData write large: %v", err)
	}
	msgType, gotLarge, err := client.Read(context.Background())
	if err != nil {
		t.Fatalf("client read large: %v", err)
	}
	if msgType != websocket.MessageBinary || !bytes.Equal(gotLarge, large) {
		t.Fatalf("large binary payload mismatch: type=%v len=%d", msgType, len(gotLarge))
	}

	// Test push_wake reserved hook over host_ctrl
	pushReq, _ := json.Marshal(map[string]any{
		"type":      "push_wake",
		"deviceId":  "dev_abc",
		"pushToken": "tok_xyz",
		"platform":  "ios",
		"category":  "needs_you",
	})
	if err := ctrl.Write(context.Background(), websocket.MessageText, pushReq); err != nil {
		t.Fatalf("write push_wake: %v", err)
	}
	_, pushAckRaw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("read push_ack: %v", err)
	}
	if !strings.Contains(string(pushAckRaw), `"type":"push_ack"`) || !strings.Contains(string(pushAckRaw), `"push_not_configured"`) {
		t.Fatalf("unexpected push_ack: %s", string(pushAckRaw))
	}

	// Closing hostData propagates close to client and sends conn_closed on ctrl
	_ = hostData.Close(websocket.StatusNormalClosure, "done")
	_, _, err = client.Read(context.Background())
	if err == nil {
		t.Fatalf("expected client read to close when host_data closed")
	}
	_, closedRaw, err := ctrl.Read(context.Background())
	if err != nil || !strings.Contains(string(closedRaw), `"conn_closed"`) {
		t.Fatalf("expected conn_closed notification on ctrl, got err=%v raw=%s", err, string(closedRaw))
	}
}

func TestRelayCapacityRateLimitAndEndpoints(t *testing.T) {
	hub := NewHub(Config{
		MaxConnsPerHost: 1,
		RateLimitPerMin: 8,
		MetricsToken:    "secret-metrics",
	})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)
	ctrl := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer ctrl.CloseNow()
	_ = ctrl.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "cap_nonce_1", time.Now().Unix()))
	_, _, _ = ctrl.Read(context.Background())

	// First client takes the single allowed slot
	c1 := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=connect")
	defer c1.CloseNow()

	// Second client exceeds MaxConnsPerHost=1 -> 4403
	c2 := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=connect")
	defer c2.CloseNow()
	_, _, err := c2.Read(context.Background())
	if websocket.CloseStatus(err) != StatusForbidden {
		t.Fatalf("expected 4403 when MaxConnsPerHost exceeded, got %v (status=%d)", err, websocket.CloseStatus(err))
	}

	// Healthz OK
	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /healthz failed: status=%v err=%v", resp, err)
	}
	resp.Body.Close()

	// Metrics requires Bearer token
	respUnauth, err := http.Get(ts.URL + "/metrics")
	if err != nil || respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on /metrics without token, got %v err=%v", respUnauth, err)
	}
	respUnauth.Body.Close()

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/metrics", nil)
	req.Header.Set("Authorization", "Bearer secret-metrics")
	respAuth, err := http.DefaultClient.Do(req)
	if err != nil || respAuth.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /metrics with token, got %v err=%v", respAuth, err)
	}
	respAuth.Body.Close()

	// Rate limiting kicks in after >8 upgrades from same IP
	got429 := false
	for i := 0; i < 10; i++ {
		r, err := http.Get(ts.URL + "/ws?v=1&role=client&hostId=" + hostID + "&mode=connect")
		if err == nil {
			r.Body.Close()
			if r.StatusCode == http.StatusTooManyRequests {
				got429 = true
				break
			}
		}
	}
	if !got429 {
		t.Fatalf("expected 429 rate limit to trigger after exceeding RateLimitPerMin")
	}
}

func TestRelayHostSuspendingClosesClients(t *testing.T) {
	hub := NewHub(Config{})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)
	ctrl := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer ctrl.CloseNow()
	_ = ctrl.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "susp_nonce_1", time.Now().Unix()))
	_, _, _ = ctrl.Read(context.Background())

	client := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=connect")
	defer client.CloseNow()

	// Drain open_conn on ctrl so client slot is registered
	_, _, _ = ctrl.Read(context.Background())

	// Host announces suspend -> client must be closed with 4404 host_offline
	_ = ctrl.Write(context.Background(), websocket.MessageText, []byte(`{"type":"host_suspending"}`))
	_, _, err := client.Read(context.Background())
	if websocket.CloseStatus(err) != StatusHostOffline {
		t.Fatalf("expected 4404 on host_suspending, got %v (status=%d)", err, websocket.CloseStatus(err))
	}
}

func TestRelayHostDataCloseCodePassthrough(t *testing.T) {
	hub := NewHub(Config{})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)
	ctrl := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer ctrl.CloseNow()
	_ = ctrl.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "pass_nonce_1", time.Now().Unix()))
	_, _, _ = ctrl.Read(context.Background())

	client := dialWS(t, wsURL+"/ws?v=1&role=client&hostId="+hostID+"&mode=connect")
	defer client.CloseNow()

	_, openRaw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("ctrl read open_conn: %v", err)
	}
	var openMsg struct {
		ConnID string `json:"connId"`
	}
	_ = json.Unmarshal(openRaw, &openMsg)

	hostData := dialWS(t, wsURL+"/ws?v=1&role=host_data&hostId="+hostID+"&connId="+openMsg.ConnID)
	defer hostData.CloseNow()
	_ = hostData.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "pass_nonce_2", time.Now().Unix()))

	// Wait briefly until hostData attaches, then hostData closes with 4403 device_revoked
	time.Sleep(30 * time.Millisecond)
	_ = hostData.Close(StatusForbidden, "device_revoked")

	_, _, readErr := client.Read(context.Background())
	if websocket.CloseStatus(readErr) != StatusForbidden {
		t.Fatalf("expected 4403 passthrough on client, got %v (status=%d)", readErr, websocket.CloseStatus(readErr))
	}
}

func TestHubPushWakeWebhook(t *testing.T) {
	type capturedCall struct {
		Auth string
		Req  WakeRequest
	}
	calls := make(chan capturedCall, 4)
	var failNext atomic.Bool

	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		var req WakeRequest
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		calls <- capturedCall{Auth: r.Header.Get("Authorization"), Req: req}
		if failNext.Load() {
			http.Error(w, "downstream err", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	notifier, err := NewWebhookPushNotifier(hookSrv.URL, "push-secret-xyz", 2*time.Second)
	if err != nil {
		t.Fatalf("NewWebhookPushNotifier failed: %v", err)
	}

	// 公网 http:// 必须拒绝
	if _, err := NewWebhookPushNotifier("http://push.example.com/wake", "", time.Second); err == nil {
		t.Fatalf("expected non-loopback http webhook URL to be rejected")
	}

	hub := NewHub(Config{PushNotifier: notifier})
	defer hub.Shutdown()
	ts := httptest.NewServer(hub.Handler())
	defer ts.Close()
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")

	hostID, pub, priv := mustGenerateHostKeys(t)
	ctrl := dialWS(t, wsURL+"/ws?v=1&role=host_ctrl&hostId="+hostID)
	defer ctrl.CloseNow()
	_ = ctrl.Write(context.Background(), websocket.MessageText, makeHostAuthFrame(hostID, pub, priv, "pw_nonce_1", time.Now().Unix()))
	_, _, _ = ctrl.Read(context.Background())

	// 1. 合法 push_wake 成功送达 webhook 并回 ack
	req1, _ := json.Marshal(map[string]any{
		"type":      "push_wake",
		"deviceId":  "dev_wake_1",
		"pushToken": "apns_tok_123",
		"platform":  "ios",
		"category":  "needs_you",
	})
	if err := ctrl.Write(context.Background(), websocket.MessageText, req1); err != nil {
		t.Fatalf("write push_wake 1: %v", err)
	}
	_, ack1Raw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("read push_ack 1: %v", err)
	}
	if !strings.Contains(string(ack1Raw), `"delivered":true`) || !strings.Contains(string(ack1Raw), `"reason":"ok"`) {
		t.Fatalf("expected delivered ok ack, got: %s", string(ack1Raw))
	}

	got := <-calls
	if got.Auth != "Bearer push-secret-xyz" ||
		got.Req.HostID != hostID ||
		got.Req.DeviceID != "dev_wake_1" ||
		got.Req.PushToken != "apns_tok_123" ||
		got.Req.Platform != "ios" ||
		got.Req.Category != "needs_you" {
		t.Fatalf("unexpected webhook payload: %+v", got)
	}

	// 2. 下游返回 500 -> delivered=false reason=push_failed 且控制通道保持存活
	failNext.Store(true)
	req2, _ := json.Marshal(map[string]any{
		"type":      "push_wake",
		"deviceId":  "dev_wake_1",
		"pushToken": "apns_tok_123",
		"platform":  "ios",
		"category":  "error",
	})
	if err := ctrl.Write(context.Background(), websocket.MessageText, req2); err != nil {
		t.Fatalf("write push_wake 2: %v", err)
	}
	_, ack2Raw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("read push_ack 2: %v", err)
	}
	if !strings.Contains(string(ack2Raw), `"delivered":false`) || !strings.Contains(string(ack2Raw), `"reason":"push_failed"`) {
		t.Fatalf("expected push_failed ack, got: %s", string(ack2Raw))
	}
	<-calls

	// 3. 非法 category -> invalid_push_wake（不请求下游）
	badReq, _ := json.Marshal(map[string]any{
		"type":      "push_wake",
		"deviceId":  "dev_wake_1",
		"pushToken": "apns_tok_123",
		"platform":  "ios",
		"category":  "secret_chat_text",
	})
	if err := ctrl.Write(context.Background(), websocket.MessageText, badReq); err != nil {
		t.Fatalf("write bad push_wake: %v", err)
	}
	_, badAckRaw, err := ctrl.Read(context.Background())
	if err != nil {
		t.Fatalf("read bad push_ack: %v", err)
	}
	if !strings.Contains(string(badAckRaw), `"reason":"invalid_push_wake"`) {
		t.Fatalf("expected invalid_push_wake ack, got: %s", string(badAckRaw))
	}
}


