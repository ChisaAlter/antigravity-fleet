package server

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/remote"
	"agy-captain-desktop/internal/store"
)

func startRealRelayProcess(t *testing.T) string {
	return startRealRelayProcessWithEnv(t, nil)
}

func startRealRelayProcessWithEnv(t *testing.T, extraEnv []string) string {
	t.Helper()
	relayDir := filepath.Clean(filepath.Join("..", "..", "..", "relay"))
	binName := "relay-server"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	binPath := filepath.Join(t.TempDir(), binName)

	buildCmd := exec.Command("go", "build", "-o", binPath, "./cmd/relay-server")
	buildCmd.Dir = relayDir
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build relay-server failed: %v\n%s", err, string(out))
	}

	// Reserve a free loopback port cleanly before launching relay-server.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	cmd := exec.Command(binPath, "-addr", addr)
	if len(extraEnv) > 0 {
		cmd.Env = append(os.Environ(), extraEnv...)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start relay-server: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})

	healthURL := "http://" + addr + "/healthz"
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		resp, gErr := http.Get(healthURL)
		if gErr == nil {
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return "ws://" + addr + "/ws"
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	t.Fatalf("relay-server did not become healthy at %s", healthURL)
	return ""
}

func dialLocalTestWS(t *testing.T, srv *Server) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wsURL := fmt.Sprintf("ws://127.0.0.1:%d/ws", srv.Port())
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial local WS: %v", err)
	}
	conn.SetReadLimit(maxWSMessageBytes)
	t.Cleanup(func() { _ = conn.CloseNow() })

	authMsg, _ := json.Marshal(map[string]any{"type": "auth", "token": srv.Token()})
	if err := conn.Write(ctx, websocket.MessageText, authMsg); err != nil {
		t.Fatalf("write local auth: %v", err)
	}
	_, raw, err := conn.Read(ctx)
	if err != nil || !strings.Contains(string(raw), `"auth_ok"`) {
		t.Fatalf("expected auth_ok, got err=%v raw=%s", err, string(raw))
	}
	subMsg, _ := json.Marshal(map[string]any{"type": "subscribe", "sinceSeq": 0})
	if err := conn.Write(ctx, websocket.MessageText, subMsg); err != nil {
		t.Fatalf("write local subscribe: %v", err)
	}
	_, snapRaw, err := conn.Read(ctx)
	if err != nil || !strings.Contains(string(snapRaw), `"snapshot"`) {
		t.Fatalf("expected local snapshot, got err=%v raw=%s", err, string(snapRaw))
	}
	return conn
}

func callLocalRPC(t *testing.T, conn *websocket.Conn, id, method string, params any) (json.RawMessage, *RPCError) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := json.Marshal(map[string]any{
		"type":   "rpc",
		"id":     id,
		"method": method,
		"params": params,
	})
	if err := conn.Write(ctx, websocket.MessageText, req); err != nil {
		t.Fatalf("local write rpc %s: %v", method, err)
	}
	for {
		_, raw, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("local read rpc %s: %v", method, err)
		}
		var f struct {
			Type   string          `json:"type"`
			ID     string          `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *RPCError       `json:"error"`
		}
		if err := json.Unmarshal(raw, &f); err != nil {
			continue
		}
		if f.Type == "rpc_result" && f.ID == id {
			return f.Result, f.Error
		}
	}
}

func callRemoteRPC(t *testing.T, conn *remote.ChunkedNoiseConn, id, method string, params any) (json.RawMessage, *RPCError) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := json.Marshal(map[string]any{
		"type":   "rpc",
		"id":     id,
		"method": method,
		"params": params,
	})
	if err := conn.WriteFrame(ctx, req); err != nil {
		t.Fatalf("remote write rpc %s: %v", method, err)
	}
	for {
		raw, err := conn.ReadFrame(ctx)
		if err != nil {
			t.Fatalf("remote read rpc %s: %v", method, err)
		}
		var f struct {
			Type   string          `json:"type"`
			ID     string          `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  *RPCError       `json:"error"`
		}
		if err := json.Unmarshal(raw, &f); err != nil {
			continue
		}
		if f.Type == "rpc_result" && f.ID == id {
			return f.Result, f.Error
		}
	}
}

func TestRemoteE2EFullFlow(t *testing.T) {
	relayWSURL := startRealRelayProcess(t)

	dataDir := t.TempDir()
	wsDir := filepath.Join(t.TempDir(), "demo-repo")
	initTestGitRepo(t, wsDir, map[string]string{
		"README.md": "# Whitehole Remote E2E\n",
	})
	extPNG := filepath.Join(t.TempDir(), "outside.png")
	if err := os.WriteFile(extPNG, minimalValidPNG, 0o644); err != nil {
		t.Fatalf("write extPNG: %v", err)
	}

	st, err := store.New(dataDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "远控测试船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	if _, err := st.AppendEvent(capJam.ID, "message", map[string]any{"text": "initial message"}); err != nil {
		t.Fatalf("AppendEvent: %v", err)
	}
	_, err = st.UpdateSettings(func(s *store.AppSettings) {
		s.KnownProjects = []store.WorkspaceOption{{Path: wsDir, Name: "demo-repo", IsGit: true}}
		s.CustomModels = []store.CustomModelConfig{
			{
				ID:       "cm_secret_1",
				Name:     "测试自定义模型",
				Protocol: store.CustomProtocolOpenAI,
				BaseURL:  "https://api.example.com/v1",
				APIKey:   "sk-super-secret-token-123456",
				ModelID:  "deepseek-chat",
				Enabled:  true,
			},
		}
	})
	if err != nil {
		t.Fatalf("UpdateSettings: %v", err)
	}

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &mockClientFactory{},
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("server.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown() })

	// Save a custom avatar asset to verify asset.getAvatar over E2EE.
	avatarRes, avatarErr := srv.saveAvatarAsset("data:image/png;base64,"+base64.StdEncoding.EncodeToString(minimalValidPNG), "image/png")
	if avatarErr != nil {
		t.Fatalf("saveAvatarAsset: %v", avatarErr)
	}

	localWS := dialLocalTestWS(t, srv)

	// 1. Enable remote connectivity pointing to the real external relay-server process.
	_, rpcErr := callLocalRPC(t, localWS, "cfg1", "remote.updateConfig", map[string]any{
		"enabled":  true,
		"relayUrl": relayWSURL,
		"hostName": "DevPC",
	})
	if rpcErr != nil {
		t.Fatalf("remote.updateConfig failed: %v", rpcErr)
	}

	// Wait until host_ctrl connects to relay.
	deadline := time.Now().Add(5 * time.Second)
	connected := false
	for time.Now().Before(deadline) {
		raw, rErr := callLocalRPC(t, localWS, "st_"+fmt.Sprintf("%d", time.Now().UnixNano()), "remote.status", nil)
		if rErr == nil && strings.Contains(string(raw), `"relayState":"connected"`) {
			connected = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !connected {
		t.Fatalf("host did not connect to relay within 5s")
	}

	// 2. Local desktop generates 180s QR pairing info.
	pairRaw, rpcErr := callLocalRPC(t, localWS, "pair1", "remote.startPairing", map[string]any{"ttlSeconds": 180})
	if rpcErr != nil {
		t.Fatalf("remote.startPairing: %v", rpcErr)
	}
	var pairInfo remote.ActivePairingInfo
	if err := json.Unmarshal(pairRaw, &pairInfo); err != nil {
		t.Fatalf("unmarshal ActivePairingInfo: %v", err)
	}
	parsedURI, err := url.Parse(pairInfo.PairURI)
	if err != nil {
		t.Fatalf("parse PairURI: %v", err)
	}
	pq := parsedURI.Query()
	hostID := pq.Get("h")
	hostPub, _ := base64.RawURLEncoding.DecodeString(pq.Get("p"))
	pairID := pq.Get("i")
	psk, _ := base64.RawURLEncoding.DecodeString(pq.Get("k"))

	// 3. Simulated mobile device connects through relay (mode=pair) using Noise_XXpsk0.
	devKP, err := remote.CipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKeypair mobile: %v", err)
	}
	pairDialURL := fmt.Sprintf("%s?v=1&role=client&hostId=%s&mode=pair", relayWSURL, hostID)
	pairCtx, pairCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer pairCancel()
	pairWS, _, err := websocket.Dial(pairCtx, pairDialURL, nil)
	if err != nil {
		t.Fatalf("dial relay pair: %v", err)
	}
	pairWS.SetReadLimit(remote.MaxLogicalFrameBytes)

	pairConn, gotHostPub, _, mobileSAS, err := remote.InitiatorPairHandshake(
		pairCtx, pairWS, devKP, hostID, pairID, psk,
		remote.PeerClientMeta{DeviceName: "iPhone 测试机", Platform: "ios"},
	)
	if err != nil {
		t.Fatalf("InitiatorPairHandshake: %v", err)
	}
	if string(gotHostPub) != string(hostPub) {
		t.Fatalf("host Noise static pub mismatch")
	}
	awaitFrame, err := pairConn.ReadFrame(pairCtx)
	if err != nil || !strings.Contains(string(awaitFrame), `"awaiting_approval"`) || !strings.Contains(string(awaitFrame), mobileSAS) {
		t.Fatalf("expected encrypted awaiting_approval with matching SAS %s, got err=%v raw=%s", mobileSAS, err, string(awaitFrame))
	}

	// Verify desktop sees identical 6-digit SAS in remote.status.
	stRaw, _ := callLocalRPC(t, localWS, "st_pair", "remote.status", nil)
	var curStatus remote.RemoteStatus
	_ = json.Unmarshal(stRaw, &curStatus)
	if curStatus.ActivePairing == nil || curStatus.ActivePairing.Stage != "awaiting_approval" || curStatus.ActivePairing.SAS != mobileSAS {
		t.Fatalf("desktop SAS mismatch: status=%+v mobileSAS=%s", curStatus.ActivePairing, mobileSAS)
	}

	// Local operator approves pairing.
	appRaw, rpcErr := callLocalRPC(t, localWS, "app1", "remote.approvePairing", map[string]any{
		"pairId":     pairID,
		"deviceName": "主人的 iPhone",
	})
	if rpcErr != nil {
		t.Fatalf("remote.approvePairing: %v", rpcErr)
	}
	if !strings.Contains(string(appRaw), `"approved":true`) {
		t.Fatalf("unexpected approve result: %s", string(appRaw))
	}
	approvedFrame, err := pairConn.ReadFrame(pairCtx)
	if err != nil || !strings.Contains(string(approvedFrame), `"pair_approved"`) {
		t.Fatalf("expected pair_approved frame on mobile, got err=%v raw=%s", err, string(approvedFrame))
	}
	_ = pairConn.CloseNow()

	// 4. Mobile reconnects via relay (mode=connect) using 1-RTT Noise_IK.
	connectDialURL := fmt.Sprintf("%s?v=1&role=client&hostId=%s&mode=connect", relayWSURL, hostID)
	connCtx, connCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer connCancel()
	connWS, _, err := websocket.Dial(connCtx, connectDialURL, nil)
	if err != nil {
		t.Fatalf("dial relay connect: %v", err)
	}
	connWS.SetReadLimit(remote.MaxLogicalFrameBytes)
	mobileConn, hostMeta, err := remote.InitiatorConnectHandshake(
		connCtx, connWS, devKP, hostID, hostPub,
		remote.PeerClientMeta{DeviceName: "主人的 iPhone", Platform: "ios"},
	)
	if err != nil {
		t.Fatalf("InitiatorConnectHandshake: %v", err)
	}
	deviceID := hostMeta.DeviceID

	// Expect encrypted auth_ok frame immediately.
	authOKRaw, err := mobileConn.ReadFrame(connCtx)
	if err != nil || !strings.Contains(string(authOKRaw), `"auth_ok"`) {
		t.Fatalf("expected remote auth_ok, got err=%v raw=%s", err, string(authOKRaw))
	}

	// Ping / Pong test over Noise.
	_ = mobileConn.WriteFrame(connCtx, []byte(`{"type":"ping","ts":98765}`))
	pongRaw, err := mobileConn.ReadFrame(connCtx)
	if err != nil || !strings.Contains(string(pongRaw), `"pong"`) || !strings.Contains(string(pongRaw), `98765`) {
		t.Fatalf("expected pong ts=98765, got err=%v raw=%s", err, string(pongRaw))
	}

	// Subscribe with omitEvents=true -> verify eventsOmitted & redacted APIKey.
	_ = mobileConn.WriteFrame(connCtx, []byte(`{"type":"subscribe","sinceSeq":0,"omitEvents":true}`))
	snapFrameRaw, err := mobileConn.ReadFrame(connCtx)
	if err != nil {
		t.Fatalf("read remote snapshot: %v", err)
	}
	var snapFrame struct {
		Type     string              `json:"type"`
		Snapshot store.StateSnapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(snapFrameRaw, &snapFrame); err != nil || snapFrame.Type != "snapshot" {
		t.Fatalf("invalid remote snapshot frame: %s", string(snapFrameRaw))
	}
	if !snapFrame.Snapshot.EventsOmitted || len(snapFrame.Snapshot.EventsByJam) != 0 {
		t.Fatalf("expected omitted events on remote subscribe")
	}
	cm0 := snapFrame.Snapshot.Settings.CustomModels[0]
	if cm0.APIKey != "" || !cm0.HasAPIKey || cm0.APIKeyHint != "sk-***3456" {
		t.Fatalf("remote snapshot leaked or missed masked APIKey: %+v", cm0)
	}
	if strings.Contains(string(snapFrameRaw), "sk-super-secret-token-123456") {
		t.Fatalf("plaintext API key found in remote snapshot bytes")
	}

	// Verify BroadcastStatePatch does NOT leak APIKey when desktop updates theme.
	_, rpcErr = callLocalRPC(t, localWS, "theme1", "desktop.setTheme", map[string]any{"theme": "dark"})
	if rpcErr != nil {
		t.Fatalf("desktop.setTheme: %v", rpcErr)
	}
	patchRaw, err := mobileConn.ReadFrame(connCtx)
	if err != nil || !strings.Contains(string(patchRaw), `"state_patch"`) {
		t.Fatalf("expected state_patch on mobile, got err=%v raw=%s", err, string(patchRaw))
	}
	if strings.Contains(string(patchRaw), "sk-super-secret-token-123456") {
		t.Fatalf("BroadcastStatePatch leaked plaintext APIKey to remote client")
	}

	// 5. Security policy checks from remote client.
	// 5a. readFilePreview refuses <dataDir>/remote/identity.json and state.json and external PNG.
	if _, err := callRemoteRPC(t, mobileConn, "sec1", "desktop.readFilePreview", map[string]any{
		"path": filepath.Join(dataDir, "remote", "identity.json"),
	}); err == nil || err.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN reading identity.json remotely, got %v", err)
	}
	if _, err := callRemoteRPC(t, mobileConn, "sec2", "desktop.readFilePreview", map[string]any{
		"path": filepath.Join(dataDir, "state.json"),
	}); err == nil || err.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN reading state.json remotely, got %v", err)
	}
	if _, err := callRemoteRPC(t, mobileConn, "sec3", "desktop.readFilePreview", map[string]any{
		"path": extPNG,
	}); err == nil || err.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN reading out-of-workspace PNG remotely, got %v", err)
	}
	// Workspace file preview succeeds.
	if res, err := callRemoteRPC(t, mobileConn, "sec4", "desktop.readFilePreview", map[string]any{
		"path": filepath.Join(wsDir, "README.md"),
	}); err != nil || !strings.Contains(string(res), "Whitehole Remote E2E") {
		t.Fatalf("expected workspace README preview to succeed, got res=%s err=%v", string(res), err)
	}

	// 5b. chat.send refuses attachment.path pointing to identity.json.
	if _, err := callRemoteRPC(t, mobileConn, "sec5", "chat.send", map[string]any{
		"jamId": capJam.ID,
		"text":  "check secret",
		"attachments": []map[string]any{
			{"kind": "file", "path": filepath.Join(dataDir, "remote", "identity.json")},
		},
	}); err == nil {
		t.Fatalf("expected chat.send with remote identity.json attachment to fail")
	}

	// 5c. desktop.pickFolder returns REMOTE_UNSUPPORTED, remote.approvePairing returns FORBIDDEN.
	if _, err := callRemoteRPC(t, mobileConn, "sec6", "desktop.pickFolder", nil); err == nil || err.Code != "REMOTE_UNSUPPORTED" {
		t.Fatalf("expected REMOTE_UNSUPPORTED for desktop.pickFolder, got %v", err)
	}
	if _, err := callRemoteRPC(t, mobileConn, "sec7", "remote.approvePairing", map[string]any{"pairId": "x"}); err == nil || err.Code != "FORBIDDEN" {
		t.Fatalf("expected FORBIDDEN for remote.approvePairing from mobile, got %v", err)
	}

	// 5d. settings.update from remote with empty apiKey preserves existing secret while redacting reply.
	updRes, rpcErr := callRemoteRPC(t, mobileConn, "set1", "settings.update", map[string]any{
		"settings": map[string]any{
			"customModels": []map[string]any{
				{
					"id":       "cm_secret_1",
					"name":     "远程重命名模型",
					"protocol": "openai",
					"baseUrl":  "https://api.example.com/v1",
					"apiKey":   "",
					"modelId":  "deepseek-chat",
					"enabled":  true,
				},
			},
		},
	})
	if rpcErr != nil {
		t.Fatalf("remote settings.update failed: %v", rpcErr)
	}
	if strings.Contains(string(updRes), "sk-super-secret-token-123456") || !strings.Contains(string(updRes), `"hasApiKey":true`) {
		t.Fatalf("settings.update reply not properly redacted: %s", string(updRes))
	}
	if gotKey := st.GetSettings().CustomModels[0].APIKey; gotKey != "sk-super-secret-token-123456" {
		t.Fatalf("expected stored APIKey preserved, got %q", gotKey)
	}

	// 5e. asset.getAvatar & host.browseDir work over Noise.
	avRes, rpcErr := callRemoteRPC(t, mobileConn, "av1", "asset.getAvatar", map[string]any{"avatar": avatarRes.Avatar})
	if rpcErr != nil || !strings.Contains(string(avRes), base64.StdEncoding.EncodeToString(minimalValidPNG)) {
		t.Fatalf("asset.getAvatar failed: res=%s err=%v", string(avRes), rpcErr)
	}
	brRes, rpcErr := callRemoteRPC(t, mobileConn, "br1", "host.browseDir", map[string]any{"path": filepath.Dir(wsDir)})
	if rpcErr != nil || !strings.Contains(string(brRes), "demo-repo") {
		t.Fatalf("host.browseDir failed: res=%s err=%v", string(brRes), rpcErr)
	}

	// 6. Incremental reconnect after an appended event sends ONLY missed event + omitEvents snapshot.
	prevSeq := st.LatestSeq()
	newEv, err := st.AppendEvent(capJam.ID, "message", map[string]any{"text": "missed while offline"})
	if err != nil {
		t.Fatalf("AppendEvent missed: %v", err)
	}
	srv.BroadcastEvent(newEv)
	// Drain broadcast on existing mobileConn or close and reconnect with sinceSeq=prevSeq.
	_ = mobileConn.Close(websocket.StatusNormalClosure, "simulate_background")

	connWS2, _, err := websocket.Dial(connCtx, connectDialURL, nil)
	if err != nil {
		t.Fatalf("dial relay reconnect 2: %v", err)
	}
	connWS2.SetReadLimit(remote.MaxLogicalFrameBytes)
	mobileConn2, _, err := remote.InitiatorConnectHandshake(
		connCtx, connWS2, devKP, hostID, hostPub,
		remote.PeerClientMeta{DeviceName: "主人的 iPhone", Platform: "ios"},
	)
	if err != nil {
		t.Fatalf("InitiatorConnectHandshake 2: %v", err)
	}
	_, _ = mobileConn2.ReadFrame(connCtx) // auth_ok
	_ = mobileConn2.WriteFrame(connCtx, []byte(fmt.Sprintf(`{"type":"subscribe","sinceSeq":%d,"incremental":true}`, prevSeq)))

	evFrameRaw, err := mobileConn2.ReadFrame(connCtx)
	if err != nil || !strings.Contains(string(evFrameRaw), `"type":"event"`) || !strings.Contains(string(evFrameRaw), "missed while offline") {
		t.Fatalf("expected missed incremental event frame, got err=%v raw=%s", err, string(evFrameRaw))
	}
	incSnapRaw, err := mobileConn2.ReadFrame(connCtx)
	if err != nil || !strings.Contains(string(incSnapRaw), `"eventsOmitted":true`) {
		t.Fatalf("expected omitted snapshot after incremental replay, got err=%v raw=%s", err, string(incSnapRaw))
	}

	// 7. Revoking device kicks active session immediately and blocks future reconnects with 4403.
	revRaw, rpcErr := callLocalRPC(t, localWS, "rev1", "remote.revokeDevice", map[string]any{"deviceId": deviceID})
	if rpcErr != nil || !strings.Contains(string(revRaw), `"revoked":true`) {
		t.Fatalf("remote.revokeDevice failed: res=%s err=%v", string(revRaw), rpcErr)
	}
	_, readDroppedErr := mobileConn2.ReadFrame(connCtx)
	if readDroppedErr == nil {
		t.Fatalf("expected active mobileConn2 to be closed upon revocation")
	}

	// Attempt Noise_IK reconnect after revocation -> relay passes through 4403 device_revoked.
	connWS3, _, err := websocket.Dial(connCtx, connectDialURL, nil)
	if err != nil {
		t.Fatalf("dial relay revoked test: %v", err)
	}
	defer connWS3.CloseNow()
	_, _, ikErr := remote.InitiatorConnectHandshake(
		connCtx, connWS3, devKP, hostID, hostPub,
		remote.PeerClientMeta{DeviceName: "主人的 iPhone", Platform: "ios"},
	)
	if ikErr == nil {
		t.Fatalf("expected revoked device IK handshake to fail")
	}
	if websocket.CloseStatus(ikErr) != remote.RelayCloseForbidden {
		t.Fatalf("expected 4403 passthrough on revoked device, got err=%v (status=%d)", ikErr, websocket.CloseStatus(ikErr))
	}
}

func TestRemotePushWakeOfflineOnly(t *testing.T) {
	type webhookEvent struct {
		Auth string
		Raw  string
	}
	hookEvents := make(chan webhookEvent, 4)
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		bodyBytes, _ := io.ReadAll(r.Body)
		hookEvents <- webhookEvent{
			Auth: r.Header.Get("Authorization"),
			Raw:  string(bodyBytes),
		}
		w.WriteHeader(http.StatusAccepted)
	}))
	defer hookSrv.Close()

	relayWSURL := startRealRelayProcessWithEnv(t, []string{
		"RELAY_PUSH_WEBHOOK_URL=" + hookSrv.URL,
		"RELAY_PUSH_WEBHOOK_TOKEN=desktop-e2e-push-secret",
	})

	dataDir := t.TempDir()
	wsDir := filepath.Join(t.TempDir(), "push-repo")
	initTestGitRepo(t, wsDir, map[string]string{"README.md": "# Push Wake E2E\n"})

	st, err := store.New(dataDir)
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
		Alias:                "推送测试船长",
		DefaultWorkspacePath: wsDir,
	})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &mockClientFactory{},
	})
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	if err := srv.Start(); err != nil {
		t.Fatalf("server.Start: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown() })

	localWS := dialLocalTestWS(t, srv)
	if _, rpcErr := callLocalRPC(t, localWS, "pw_cfg", "remote.updateConfig", map[string]any{
		"enabled":  true,
		"relayUrl": relayWSURL,
		"hostName": "PushWakePC",
	}); rpcErr != nil {
		t.Fatalf("remote.updateConfig: %v", rpcErr)
	}

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		raw, rErr := callLocalRPC(t, localWS, fmt.Sprintf("pw_st_%d", time.Now().UnixNano()), "remote.status", nil)
		if rErr == nil && strings.Contains(string(raw), `"relayState":"connected"`) {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}

	pairRaw, rpcErr := callLocalRPC(t, localWS, "pw_pair", "remote.startPairing", map[string]any{"ttlSeconds": 180})
	if rpcErr != nil {
		t.Fatalf("remote.startPairing: %v", rpcErr)
	}
	var pairInfo remote.ActivePairingInfo
	_ = json.Unmarshal(pairRaw, &pairInfo)
	parsedURI, _ := url.Parse(pairInfo.PairURI)
	pq := parsedURI.Query()
	hostID := pq.Get("h")
	hostPub, _ := base64.RawURLEncoding.DecodeString(pq.Get("p"))
	pairID := pq.Get("i")
	psk, _ := base64.RawURLEncoding.DecodeString(pq.Get("k"))

	devKP, err := remote.CipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKeypair: %v", err)
	}
	pairDialURL := fmt.Sprintf("%s?v=1&role=client&hostId=%s&mode=pair", relayWSURL, hostID)
	pairCtx, pairCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer pairCancel()
	pairWS, _, err := websocket.Dial(pairCtx, pairDialURL, nil)
	if err != nil {
		t.Fatalf("dial pair: %v", err)
	}
	pairWS.SetReadLimit(remote.MaxLogicalFrameBytes)

	pairConn, _, _, _, err := remote.InitiatorPairHandshake(
		pairCtx, pairWS, devKP, hostID, pairID, psk,
		remote.PeerClientMeta{
			DeviceName: "Push测试手机",
			Platform:   "ios",
			PushToken:  "apns_tok_abc123",
		},
	)
	if err != nil {
		t.Fatalf("InitiatorPairHandshake: %v", err)
	}
	_, _ = pairConn.ReadFrame(pairCtx) // awaiting_approval
	if _, rpcErr := callLocalRPC(t, localWS, "pw_app", "remote.approvePairing", map[string]any{
		"pairId":     pairID,
		"deviceName": "Push测试手机",
	}); rpcErr != nil {
		t.Fatalf("approvePairing: %v", rpcErr)
	}
	_, _ = pairConn.ReadFrame(pairCtx) // pair_approved
	_ = pairConn.CloseNow()

	// 连接态（设备在线）：广播 live PendingAsk 绝不触发 push_wake
	connDialURL := fmt.Sprintf("%s?v=1&role=client&hostId=%s&mode=connect", relayWSURL, hostID)
	connCtx, connCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer connCancel()
	connWS, _, err := websocket.Dial(connCtx, connDialURL, nil)
	if err != nil {
		t.Fatalf("dial connect: %v", err)
	}
	connWS.SetReadLimit(remote.MaxLogicalFrameBytes)
	mobileConn, _, err := remote.InitiatorConnectHandshake(
		connCtx, connWS, devKP, hostID, hostPub,
		remote.PeerClientMeta{
			DeviceName: "Push测试手机",
			Platform:   "ios",
			PushToken:  "apns_tok_abc123",
		},
	)
	if err != nil {
		t.Fatalf("InitiatorConnectHandshake: %v", err)
	}
	_, _ = mobileConn.ReadFrame(connCtx) // auth_ok

	askOnline, err := st.UpsertAsk(store.PendingAsk{
		JamID:     capJam.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Title:     "SECRET_ASK_ONLINE_NO_PUSH",
	})
	if err != nil {
		t.Fatalf("UpsertAsk online: %v", err)
	}
	srv.BroadcastStatePatch(store.StatePatch{Asks: []store.PendingAsk{askOnline}})

	select {
	case unexpected := <-hookEvents:
		t.Fatalf("expected 0 push webhooks while device online, got: %+v", unexpected)
	case <-time.After(300 * time.Millisecond):
	}

	// 设备离线后再广播 live PendingAsk -> 必须通过盲中继回调零明文 Webhook
	_ = mobileConn.Close(websocket.StatusNormalClosure, "app_backgrounded")
	offDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(offDeadline) {
		raw, rErr := callLocalRPC(t, localWS, fmt.Sprintf("pw_off_%d", time.Now().UnixNano()), "remote.status", nil)
		if rErr == nil && strings.Contains(string(raw), `"activeConnections":0`) {
			break
		}
		time.Sleep(40 * time.Millisecond)
	}

	askOffline, err := st.UpsertAsk(store.PendingAsk{
		JamID:     capJam.ID,
		CaptainID: capJam.ID,
		Kind:      store.AskKindPermission,
		Status:    store.AskStatusLive,
		Title:     "SECRET_ASK_TITLE_DO_NOT_LEAK",
	})
	if err != nil {
		t.Fatalf("UpsertAsk offline: %v", err)
	}
	srv.BroadcastStatePatch(store.StatePatch{Asks: []store.PendingAsk{askOffline}})

	select {
	case ev := <-hookEvents:
		if ev.Auth != "Bearer desktop-e2e-push-secret" {
			t.Fatalf("unexpected webhook Authorization header: %q", ev.Auth)
		}
		if !strings.Contains(ev.Raw, `"pushToken":"apns_tok_abc123"`) ||
			!strings.Contains(ev.Raw, `"platform":"ios"`) ||
			!strings.Contains(ev.Raw, `"category":"needs_you"`) ||
			!strings.Contains(ev.Raw, `"hostId":"`+hostID+`"`) {
			t.Fatalf("unexpected zero-plaintext push payload: %s", ev.Raw)
		}
		if strings.Contains(ev.Raw, "SECRET_ASK_TITLE_DO_NOT_LEAK") {
			t.Fatalf("push wake webhook leaked ask plaintext title: %s", ev.Raw)
		}
	case <-time.After(4 * time.Second):
		t.Fatalf("timed out waiting for offline push wake webhook")
	}
}

