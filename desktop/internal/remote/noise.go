package remote

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/flynn/noise"
)

const (
	MaxNoisePlainChunk   = 60000
	MaxLogicalFrameBytes = 16 * 1024 * 1024
	FlagChunkContinue    = byte(0x00)
	FlagChunkFinal       = byte(0x01)
	HandshakeReadTimeout = 10 * time.Second
)

// CipherSuite matches Rust snow's Noise_XXpsk0_25519_ChaChaPoly_SHA256 and Noise_IK_25519_ChaChaPoly_SHA256.
var CipherSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)

var (
	ErrDeviceRevoked = errors.New("remote device not in trusted whitelist")
	ErrPairRejected  = errors.New("pairing handshake rejected")
)

// PairPrologue returns the canonical Noise prologue for Noise_XXpsk0 pairing.
func PairPrologue(hostID, pairID string) []byte {
	return []byte("agy-captain-pair-v1:" + hostID + ":" + pairID)
}

// ConnPrologue returns the canonical Noise prologue for Noise_IK reconnection.
func ConnPrologue(hostID string) []byte {
	return []byte("agy-captain-conn-v1:" + hostID)
}

// DeriveSAS derives a deterministic 6-digit Short Authentication String from the Noise handshake hash.
func DeriveSAS(handshakeHash []byte) string {
	if len(handshakeHash) < 4 {
		return "000000"
	}
	val := binary.BigEndian.Uint32(handshakeHash[:4]) % 1_000_000
	return fmt.Sprintf("%06d", val)
}

// PeerClientMeta carries device identity metadata inside encrypted Noise handshake payloads.
type PeerClientMeta struct {
	DeviceName string `json:"deviceName"`
	Platform   string `json:"platform"`
	PushToken  string `json:"pushToken,omitempty"`
}

// HostHandshakeMeta carries host identity metadata inside encrypted Noise handshake payloads.
type HostHandshakeMeta struct {
	HostID        string `json:"hostId"`
	HostName      string `json:"hostName"`
	DeviceID      string `json:"deviceId,omitempty"`
	ServerVersion string `json:"serverVersion,omitempty"`
}

// ChunkedNoiseConn wraps an underlying binary WebSocket with Noise CipherStates and
// transparent 60,000-byte message chunking up to 16 MiB logical frames.
type ChunkedNoiseConn struct {
	ws      *websocket.Conn
	sendCS  *noise.CipherState
	recvCS  *noise.CipherState
	sendMu  sync.Mutex
	recvMu  sync.Mutex
	writeMu sync.Mutex
	recvBuf []byte
}

// NewChunkedNoiseConn creates an encrypted transport over an established WebSocket.
func NewChunkedNoiseConn(ws *websocket.Conn, sendCS, recvCS *noise.CipherState) *ChunkedNoiseConn {
	return &ChunkedNoiseConn{
		ws:     ws,
		sendCS: sendCS,
		recvCS: recvCS,
	}
}

// WriteFrame encrypts and sends a complete logical payload, splitting into <=60000B chunks.
func (c *ChunkedNoiseConn) WriteFrame(ctx context.Context, plain []byte) error {
	if len(plain) > MaxLogicalFrameBytes {
		return fmt.Errorf("logical frame exceeds %d bytes limit", MaxLogicalFrameBytes)
	}

	c.sendMu.Lock()
	defer c.sendMu.Unlock()

	if len(plain) == 0 {
		chunk := []byte{FlagChunkFinal}
		cipherBytes, err := c.sendCS.Encrypt(nil, nil, chunk)
		if err != nil {
			return err
		}
		return c.writeBinary(ctx, cipherBytes)
	}

	for offset := 0; offset < len(plain); offset += MaxNoisePlainChunk {
		end := offset + MaxNoisePlainChunk
		flag := FlagChunkContinue
		if end >= len(plain) {
			end = len(plain)
			flag = FlagChunkFinal
		}
		slice := plain[offset:end]
		chunk := make([]byte, 1+len(slice))
		chunk[0] = flag
		copy(chunk[1:], slice)

		cipherBytes, err := c.sendCS.Encrypt(nil, nil, chunk)
		if err != nil {
			return err
		}
		if err := c.writeBinary(ctx, cipherBytes); err != nil {
			return err
		}
	}
	return nil
}

func (c *ChunkedNoiseConn) writeBinary(ctx context.Context, data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(ctx, websocket.MessageBinary, data)
}

// ReadFrame reads and decrypts chunks until FlagChunkFinal, returning the reassembled frame.
func (c *ChunkedNoiseConn) ReadFrame(ctx context.Context) ([]byte, error) {
	c.recvMu.Lock()
	defer c.recvMu.Unlock()

	c.recvBuf = c.recvBuf[:0]
	for {
		msgType, raw, err := c.ws.Read(ctx)
		if err != nil {
			return nil, err
		}
		if msgType != websocket.MessageBinary {
			return nil, errors.New("unexpected non-binary frame on encrypted noise channel")
		}
		plainChunk, err := c.recvCS.Decrypt(nil, nil, raw)
		if err != nil {
			return nil, fmt.Errorf("noise decrypt failed: %w", err)
		}
		if len(plainChunk) == 0 {
			return nil, errors.New("empty noise chunk missing flag byte")
		}
		flag := plainChunk[0]
		body := plainChunk[1:]
		if flag != FlagChunkContinue && flag != FlagChunkFinal {
			return nil, fmt.Errorf("invalid noise chunk flag: 0x%02x", flag)
		}
		if len(c.recvBuf)+len(body) > MaxLogicalFrameBytes {
			c.recvBuf = nil
			return nil, errors.New("reassembled noise frame exceeds 16 MiB limit")
		}
		c.recvBuf = append(c.recvBuf, body...)
		if flag == FlagChunkFinal {
			out := make([]byte, len(c.recvBuf))
			copy(out, c.recvBuf)
			c.recvBuf = c.recvBuf[:0]
			return out, nil
		}
	}
}

// Ping sends a WebSocket control ping over the underlying socket.
func (c *ChunkedNoiseConn) Ping(ctx context.Context) error {
	return c.ws.Ping(ctx)
}

// Close closes the underlying WebSocket cleanly.
func (c *ChunkedNoiseConn) Close(code websocket.StatusCode, reason string) error {
	return c.ws.Close(code, reason)
}

// CloseNow immediately tears down the underlying WebSocket.
func (c *ChunkedNoiseConn) CloseNow() error {
	return c.ws.CloseNow()
}

// PairResult holds the authenticated pairing Noise channel, remote static public key,
// client metadata, and 6-digit SAS verification code.
type PairResult struct {
	Conn       *ChunkedNoiseConn
	PeerStatic []byte
	ClientMeta PeerClientMeta
	SAS        string
}

// ResponderPairHandshake executes Noise_XXpsk0_25519_ChaChaPoly_SHA256 as the desktop responder.
func ResponderPairHandshake(
	ctx context.Context,
	ws *websocket.Conn,
	hostKey noise.DHKey,
	hostID string,
	pairID string,
	psk []byte,
	hostMeta HostHandshakeMeta,
) (*PairResult, error) {
	if len(psk) != 32 {
		return nil, errors.New("pair psk must be 32 bytes")
	}
	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           CipherSuite,
		Pattern:               noise.HandshakeXX,
		Initiator:             false,
		Prologue:              PairPrologue(hostID, pairID),
		PresharedKey:          psk,
		PresharedKeyPlacement: 0,
		StaticKeypair:         hostKey,
	})
	if err != nil {
		return nil, err
	}

	// Msg 1 (<- e)
	msg1, err := readBinaryWithTimeout(ctx, ws, HandshakeReadTimeout)
	if err != nil {
		return nil, fmt.Errorf("pair read msg1: %w", err)
	}
	if _, _, _, err := hs.ReadMessage(nil, msg1); err != nil {
		return nil, fmt.Errorf("pair process msg1: %w", err)
	}

	// Msg 2 (-> e, ee, s, es)
	metaBytes, err := json.Marshal(hostMeta)
	if err != nil {
		return nil, err
	}
	msg2, _, _, err := hs.WriteMessage(nil, metaBytes)
	if err != nil {
		return nil, fmt.Errorf("pair write msg2: %w", err)
	}
	if err := ws.Write(ctx, websocket.MessageBinary, msg2); err != nil {
		return nil, fmt.Errorf("pair send msg2: %w", err)
	}

	// Msg 3 (<- s, se)
	msg3, err := readBinaryWithTimeout(ctx, ws, HandshakeReadTimeout)
	if err != nil {
		return nil, fmt.Errorf("pair read msg3: %w", err)
	}
	clientPayload, cs1, cs2, err := hs.ReadMessage(nil, msg3)
	if err != nil {
		return nil, fmt.Errorf("pair process msg3: %w", err)
	}
	if cs1 == nil || cs2 == nil {
		return nil, errors.New("pair handshake did not split cipher states")
	}

	var clientMeta PeerClientMeta
	if len(clientPayload) > 0 {
		_ = json.Unmarshal(clientPayload, &clientMeta)
	}
	peerStatic := append([]byte(nil), hs.PeerStatic()...)
	sas := DeriveSAS(hs.ChannelBinding())

	// Responder encrypts with cs2 and decrypts with cs1.
	return &PairResult{
		Conn:       NewChunkedNoiseConn(ws, cs2, cs1),
		PeerStatic: peerStatic,
		ClientMeta: clientMeta,
		SAS:        sas,
	}, nil
}

// InitiatorPairHandshake executes Noise_XXpsk0_25519_ChaChaPoly_SHA256 as the mobile initiator.
func InitiatorPairHandshake(
	ctx context.Context,
	ws *websocket.Conn,
	deviceKey noise.DHKey,
	hostID string,
	pairID string,
	psk []byte,
	clientMeta PeerClientMeta,
) (*ChunkedNoiseConn, []byte, HostHandshakeMeta, string, error) {
	if len(psk) != 32 {
		return nil, nil, HostHandshakeMeta{}, "", errors.New("pair psk must be 32 bytes")
	}
	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:           CipherSuite,
		Pattern:               noise.HandshakeXX,
		Initiator:             true,
		Prologue:              PairPrologue(hostID, pairID),
		PresharedKey:          psk,
		PresharedKeyPlacement: 0,
		StaticKeypair:         deviceKey,
	})
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}

	// Msg 1 (-> e)
	msg1, _, _, err := hs.WriteMessage(nil, nil)
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, msg1); err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}

	// Msg 2 (<- e, ee, s, es)
	msg2, err := readBinaryWithTimeout(ctx, ws, HandshakeReadTimeout)
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	hostPayload, _, _, err := hs.ReadMessage(nil, msg2)
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	var hostMeta HostHandshakeMeta
	if len(hostPayload) > 0 {
		_ = json.Unmarshal(hostPayload, &hostMeta)
	}

	// Msg 3 (-> s, se)
	metaBytes, err := json.Marshal(clientMeta)
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	msg3, cs1, cs2, err := hs.WriteMessage(nil, metaBytes)
	if err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, msg3); err != nil {
		return nil, nil, HostHandshakeMeta{}, "", err
	}
	if cs1 == nil || cs2 == nil {
		return nil, nil, HostHandshakeMeta{}, "", errors.New("initiator pair handshake did not split")
	}

	peerStatic := append([]byte(nil), hs.PeerStatic()...)
	sas := DeriveSAS(hs.ChannelBinding())
	// Initiator encrypts with cs1 and decrypts with cs2.
	return NewChunkedNoiseConn(ws, cs1, cs2), peerStatic, hostMeta, sas, nil
}

// ResponderConnectHandshake executes 1-RTT Noise_IK_25519_ChaChaPoly_SHA256 as the desktop responder.
func ResponderConnectHandshake(
	ctx context.Context,
	ws *websocket.Conn,
	hostKey noise.DHKey,
	hostID string,
	hostMeta HostHandshakeMeta,
	verifyDevice func(peerStatic []byte) (PairedDevice, bool),
) (*ChunkedNoiseConn, PairedDevice, PeerClientMeta, error) {
	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   CipherSuite,
		Pattern:       noise.HandshakeIK,
		Initiator:     false,
		Prologue:      ConnPrologue(hostID),
		StaticKeypair: hostKey,
	})
	if err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, err
	}

	// Msg 1 (<- e, es, s, ss)
	msg1, err := readBinaryWithTimeout(ctx, ws, HandshakeReadTimeout)
	if err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, fmt.Errorf("ik read msg1: %w", err)
	}
	clientPayload, _, _, err := hs.ReadMessage(nil, msg1)
	if err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, fmt.Errorf("ik process msg1: %w", err)
	}

	peerStatic := hs.PeerStatic()
	dev, ok := verifyDevice(peerStatic)
	if !ok {
		return nil, PairedDevice{}, PeerClientMeta{}, ErrDeviceRevoked
	}

	var clientMeta PeerClientMeta
	if len(clientPayload) > 0 {
		_ = json.Unmarshal(clientPayload, &clientMeta)
	}

	hostMeta.DeviceID = dev.DeviceID
	metaBytes, err := json.Marshal(hostMeta)
	if err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, err
	}

	// Msg 2 (-> e, ee, se)
	msg2, cs1, cs2, err := hs.WriteMessage(nil, metaBytes)
	if err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, fmt.Errorf("ik write msg2: %w", err)
	}
	if cs1 == nil || cs2 == nil {
		return nil, PairedDevice{}, PeerClientMeta{}, errors.New("ik handshake did not split cipher states")
	}
	if err := ws.Write(ctx, websocket.MessageBinary, msg2); err != nil {
		return nil, PairedDevice{}, PeerClientMeta{}, fmt.Errorf("ik send msg2: %w", err)
	}

	return NewChunkedNoiseConn(ws, cs2, cs1), dev, clientMeta, nil
}

// InitiatorConnectHandshake executes 1-RTT Noise_IK_25519_ChaChaPoly_SHA256 as the mobile initiator.
func InitiatorConnectHandshake(
	ctx context.Context,
	ws *websocket.Conn,
	deviceKey noise.DHKey,
	hostID string,
	hostNoisePub []byte,
	clientMeta PeerClientMeta,
) (*ChunkedNoiseConn, HostHandshakeMeta, error) {
	if len(hostNoisePub) != 32 {
		return nil, HostHandshakeMeta{}, errors.New("hostNoisePub must be 32 bytes")
	}
	hs, err := noise.NewHandshakeState(noise.Config{
		CipherSuite:   CipherSuite,
		Pattern:       noise.HandshakeIK,
		Initiator:     true,
		Prologue:      ConnPrologue(hostID),
		StaticKeypair: deviceKey,
		PeerStatic:    hostNoisePub,
	})
	if err != nil {
		return nil, HostHandshakeMeta{}, err
	}

	metaBytes, err := json.Marshal(clientMeta)
	if err != nil {
		return nil, HostHandshakeMeta{}, err
	}
	msg1, _, _, err := hs.WriteMessage(nil, metaBytes)
	if err != nil {
		return nil, HostHandshakeMeta{}, err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, msg1); err != nil {
		return nil, HostHandshakeMeta{}, err
	}

	msg2, err := readBinaryWithTimeout(ctx, ws, HandshakeReadTimeout)
	if err != nil {
		return nil, HostHandshakeMeta{}, err
	}
	hostPayload, cs1, cs2, err := hs.ReadMessage(nil, msg2)
	if err != nil {
		return nil, HostHandshakeMeta{}, err
	}
	if cs1 == nil || cs2 == nil {
		return nil, HostHandshakeMeta{}, errors.New("initiator ik handshake did not split")
	}

	var hostMeta HostHandshakeMeta
	if len(hostPayload) > 0 {
		_ = json.Unmarshal(hostPayload, &hostMeta)
	}
	return NewChunkedNoiseConn(ws, cs1, cs2), hostMeta, nil
}

func readBinaryWithTimeout(ctx context.Context, ws *websocket.Conn, timeout time.Duration) ([]byte, error) {
	rCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	msgType, raw, err := ws.Read(rCtx)
	if err != nil {
		return nil, err
	}
	if msgType != websocket.MessageBinary {
		return nil, errors.New("expected binary noise handshake frame")
	}
	return raw, nil
}
