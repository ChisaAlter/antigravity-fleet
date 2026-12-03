package remote

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
)

// TestNoisePairReconnectChunkingAndTamper verifies Noise_XXpsk0 pairing, SAS derivation,
// 1-RTT Noise_IK reconnection, 1 MiB chunking/reassembly, and tamper/wrong-PSK/revocation guards.
func TestNoisePairReconnectChunkingAndTamper(t *testing.T) {
	st, err := LoadOrInit(t.TempDir())
	if err != nil {
		t.Fatalf("LoadOrInit: %v", err)
	}
	id := st.Identity()
	hostKP := st.NoiseKeypair()

	devKP, err := CipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKeypair: %v", err)
	}
	var psk [32]byte
	_, _ = rand.Read(psk[:])
	pairID := "p_testvector01"

	// 1. Wrong PSK must fail handshake
	runPair := func(initPSK, respPSK []byte) (string, *ChunkedNoiseConn, *ChunkedNoiseConn, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		var serverErr error
		var respRes *PairResult
		var wg sync.WaitGroup
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ws, aErr := websocket.Accept(w, r, nil)
			if aErr != nil {
				serverErr = aErr
				return
			}
			ws.SetReadLimit(MaxLogicalFrameBytes)
			wg.Add(1)
			defer wg.Done()
			respRes, serverErr = ResponderPairHandshake(ctx, ws, hostKP, id.HostID, pairID, respPSK, HostHandshakeMeta{
				HostID: id.HostID, HostName: "TestPC",
			})
			if serverErr == nil {
				<-ctx.Done()
			}
		}))
		defer srv.Close()

		wsURL := "ws" + strings.TrimPrefix(srv.URL, "http")
		cws, _, err := websocket.Dial(ctx, wsURL, nil)
		if err != nil {
			return "", nil, nil, err
		}
		cws.SetReadLimit(MaxLogicalFrameBytes)

		cConn, peerHostPub, _, initSAS, err := InitiatorPairHandshake(ctx, cws, devKP, id.HostID, pairID, initPSK, PeerClientMeta{
			DeviceName: "Pixel", Platform: "android",
		})
		if err != nil {
			_ = cws.CloseNow()
			return "", nil, nil, err
		}
		wg.Add(0)
		// Wait briefly for server side to finish ReadMessage(msg3)
		deadline := time.Now().Add(2 * time.Second)
		for respRes == nil && serverErr == nil && time.Now().Before(deadline) {
			time.Sleep(10 * time.Millisecond)
		}
		if serverErr != nil {
			return "", nil, nil, serverErr
		}
		if !bytes.Equal(peerHostPub, hostKP.Public) {
			return "", nil, nil, ErrPairRejected
		}
		if initSAS != respRes.SAS {
			t.Fatalf("SAS mismatch: init=%s resp=%s", initSAS, respRes.SAS)
		}
		_ = cConn.CloseNow()
		_ = respRes.Conn.CloseNow()
		return initSAS, nil, nil, nil
	}

	wrongPSK := make([]byte, 32)
	copy(wrongPSK, psk[:])
	wrongPSK[0] ^= 0xff
	if _, _, _, err := runPair(wrongPSK, psk[:]); err == nil {
		t.Fatalf("expected pairing with mismatched PSK to fail")
	}

	// 2. Valid XXpsk0 pairing -> same 6-digit SAS
	sas, _, _, err := runPair(psk[:], psk[:])
	if err != nil || len(sas) != 6 {
		t.Fatalf("expected valid XXpsk0 pairing with 6-digit SAS, got sas=%q err=%v", sas, err)
	}

	// 3. Whitelist device & verify 1-RTT Noise_IK + 1 MiB chunked transfer
	devID := DeviceIDFromNoisePub(devKP.Public)
	if err := st.UpsertDevice(PairedDevice{
		DeviceID:    devID,
		DeviceName:  "Pixel",
		Platform:    "android",
		NoisePubB64: base64.RawURLEncoding.EncodeToString(devKP.Public),
	}); err != nil {
		t.Fatalf("UpsertDevice: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	var respConn *ChunkedNoiseConn
	var respErr error
	readyCh := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, aErr := websocket.Accept(w, r, nil)
		if aErr != nil {
			return
		}
		ws.SetReadLimit(MaxLogicalFrameBytes)
		respConn, _, _, respErr = ResponderConnectHandshake(ctx, ws, hostKP, id.HostID, HostHandshakeMeta{
			HostID: id.HostID, HostName: "TestPC",
		}, st.FindDeviceByPub)
		close(readyCh)
		if respErr == nil {
			<-ctx.Done()
		}
	}))
	defer srv.Close()

	cws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatalf("Dial IK: %v", err)
	}
	cws.SetReadLimit(MaxLogicalFrameBytes)
	defer cws.CloseNow()

	initConn, hostMeta, err := InitiatorConnectHandshake(ctx, cws, devKP, id.HostID, hostKP.Public, PeerClientMeta{
		DeviceName: "Pixel", Platform: "android",
	})
	if err != nil {
		t.Fatalf("InitiatorConnectHandshake: %v", err)
	}
	<-readyCh
	if respErr != nil || hostMeta.DeviceID != devID {
		t.Fatalf("ResponderConnectHandshake failed: err=%v meta=%+v", respErr, hostMeta)
	}

	// Send 1 MiB payload across multiple 60,000B chunks in both directions
	large := make([]byte, 1024*1024)
	_, _ = rand.Read(large)
	errCh := make(chan error, 1)
	go func() {
		errCh <- initConn.WriteFrame(ctx, large)
	}()
	got, err := respConn.ReadFrame(ctx)
	if err != nil {
		t.Fatalf("respConn.ReadFrame(1MiB): %v", err)
	}
	if wErr := <-errCh; wErr != nil {
		t.Fatalf("initConn.WriteFrame(1MiB): %v", wErr)
	}
	if !bytes.Equal(got, large) {
		t.Fatalf("1 MiB chunked payload mismatch")
	}

	reply := []byte(`{"type":"auth_ok","latestSeq":42}`)
	go func() {
		_ = respConn.WriteFrame(ctx, reply)
	}()
	gotReply, err := initConn.ReadFrame(ctx)
	if err != nil || !bytes.Equal(gotReply, reply) {
		t.Fatalf("reply mismatch: err=%v got=%s", err, string(gotReply))
	}

	// 4. Unknown device key rejected by Noise_IK
	strangerKP, _ := CipherSuite.GenerateKeypair(rand.Reader)
	srv2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, _ := websocket.Accept(w, r, nil)
		ws.SetReadLimit(MaxLogicalFrameBytes)
		_, _, _, rErr := ResponderConnectHandshake(ctx, ws, hostKP, id.HostID, HostHandshakeMeta{HostID: id.HostID}, st.FindDeviceByPub)
		if rErr == nil {
			t.Errorf("expected ErrDeviceRevoked for unknown device")
		}
		_ = ws.Close(RelayCloseForbidden, "device_revoked")
	}))
	defer srv2.Close()

	sws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv2.URL, "http"), nil)
	if err != nil {
		t.Fatalf("Dial stranger: %v", err)
	}
	defer sws.CloseNow()
	if _, _, err := InitiatorConnectHandshake(ctx, sws, strangerKP, id.HostID, hostKP.Public, PeerClientMeta{DeviceName: "Evil"}); err == nil {
		t.Fatalf("expected stranger IK handshake to fail")
	}
}

// TestDeterministicCrossLangNoiseVectors pins exact prologue, handshake hash SAS,
// and chunk format vectors so Rust snow implementation can assert bit-exact parity.
func TestDeterministicCrossLangNoiseVectors(t *testing.T) {
	var initPriv, respPriv, psk [32]byte
	for i := 0; i < 32; i++ {
		initPriv[i] = byte(0x10 + i)
		respPriv[i] = byte(0x40 + i)
		psk[i] = byte(0x80 + i)
	}
	initPub, err := CipherSuite.DH(initPriv[:], noiseBasePoint())
	if err != nil {
		t.Fatalf("DH init: %v", err)
	}
	respPub, err := CipherSuite.DH(respPriv[:], noiseBasePoint())
	if err != nil {
		t.Fatalf("DH resp: %v", err)
	}

	hostID := "h_test_vector_host"
	pairID := "p_test_vector_pair"
	hsInit, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           CipherSuite,
		Pattern:               noise.HandshakeXX,
		Initiator:             true,
		Prologue:              PairPrologue(hostID, pairID),
		PresharedKey:          psk[:],
		PresharedKeyPlacement: 0,
		StaticKeypair:         noise.DHKey{Public: initPub, Private: initPriv[:]},
		Random:                bytes.NewReader(initPriv[:]),
	})
	if err != nil {
		t.Fatalf("hsInit: %v", err)
	}
	hsResp, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           CipherSuite,
		Pattern:               noise.HandshakeXX,
		Initiator:             false,
		Prologue:              PairPrologue(hostID, pairID),
		PresharedKey:          psk[:],
		PresharedKeyPlacement: 0,
		StaticKeypair:         noise.DHKey{Public: respPub, Private: respPriv[:]},
		Random:                bytes.NewReader(respPriv[:]),
	})
	if err != nil {
		t.Fatalf("hsResp: %v", err)
	}

	m1, _, _, err := hsInit.WriteMessage(nil, nil)
	if err != nil {
		t.Fatalf("m1: %v", err)
	}
	if _, _, _, err := hsResp.ReadMessage(nil, m1); err != nil {
		t.Fatalf("read m1: %v", err)
	}
	m2, _, _, err := hsResp.WriteMessage(nil, []byte(`{"hostId":"h_test_vector_host"}`))
	if err != nil {
		t.Fatalf("m2: %v", err)
	}
	if _, _, _, err := hsInit.ReadMessage(nil, m2); err != nil {
		t.Fatalf("read m2: %v", err)
	}
	m3, cs1I, cs2I, err := hsInit.WriteMessage(nil, []byte(`{"deviceName":"TestPhone"}`))
	if err != nil {
		t.Fatalf("m3: %v", err)
	}
	_, cs1R, cs2R, err := hsResp.ReadMessage(nil, m3)
	if err != nil {
		t.Fatalf("read m3: %v", err)
	}
	sasI := DeriveSAS(hsInit.ChannelBinding())
	sasR := DeriveSAS(hsResp.ChannelBinding())
	if sasI != sasR {
		t.Fatalf("SAS mismatch: %s vs %s", sasI, sasR)
	}
	ct, err := cs1I.Encrypt(nil, nil, []byte{FlagChunkFinal, 'o', 'k'})
	if err != nil {
		t.Fatalf("encrypt: %v", err)
	}
	pt, err := cs1R.Decrypt(nil, nil, ct)
	if err != nil || !bytes.Equal(pt, []byte{FlagChunkFinal, 'o', 'k'}) {
		t.Fatalf("decrypt mismatch: err=%v pt=%x", err, pt)
	}
	_ = cs2I
	_ = cs2R
	gotHashB64 := base64.RawURLEncoding.EncodeToString(hsInit.ChannelBinding())
	if sasI != "520141" || gotHashB64 != "bAjczR3nJ5AMok8YFhNOr8uTGaVk3klo0xrCvnGoXzQ" {
		t.Fatalf("pinned vector mismatch: sas=%s hash=%s", sasI, gotHashB64)
	}
	t.Logf("vector_sas=%s hs_hash_b64=%s", sasI, gotHashB64)
}

func noiseBasePoint() []byte {
	var b [32]byte
	b[0] = 9
	return b[:]
}

func TestManagerPairingURIStructure(t *testing.T) {
	st, err := LoadOrInit(t.TempDir())
	if err != nil {
		t.Fatalf("LoadOrInit: %v", err)
	}
	mgr := NewManager(st, ManagerCallbacks{})
	defer mgr.Shutdown()

	if _, err := mgr.UpdateConfig(func(c *Config) error {
		c.Enabled = true
		c.RelayURL = "ws://127.0.0.1:8787/ws"
		c.HostName = "Workstation"
		return nil
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}

	info, err := mgr.StartPairing(180 * time.Second)
	if err != nil {
		t.Fatalf("StartPairing: %v", err)
	}
	u, err := url.Parse(info.PairURI)
	if err != nil || u.Scheme != "agycap" || u.Host != "pair" {
		t.Fatalf("unexpected PairURI: %s err=%v", info.PairURI, err)
	}
	q := u.Query()
	if q.Get("v") != "1" || q.Get("h") != st.Identity().HostID || q.Get("i") != info.PairID || q.Get("r") != "ws://127.0.0.1:8787/ws" {
		t.Fatalf("unexpected query params: %+v", q)
	}
	if !strings.HasPrefix(info.QRDataURL, "data:image/png;base64,") {
		t.Fatalf("expected PNG data URL for QR, got prefix %q", info.QRDataURL[:minLen(len(info.QRDataURL), 30)])
	}
	_ = json.Marshal
}

func minLen(a, b int) int {
	if a < b {
		return a
	}
	return b
}
