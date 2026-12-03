package server

import (
	"context"

	"github.com/coder/websocket"

	"agy-captain-desktop/internal/remote"
)

// SessionKind identifies whether an RPC / streaming client is local (loopback desktop WebView)
// or authenticated remotely over the end-to-end encrypted relay channel.
type SessionKind string

const (
	SessionLocal  SessionKind = "local"
	SessionRemote SessionKind = "remote"
)

// SessionContext carries caller identity and policy boundary metadata into RPC handlers.
type SessionContext struct {
	Kind         SessionKind
	DeviceID     string
	DeviceName   string
	ConnectionID string
}

type sessionContextKey struct{}

// WithSessionContext attaches SessionContext to ctx.
func WithSessionContext(ctx context.Context, meta SessionContext) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, sessionContextKey{}, meta)
}

// SessionFromContext retrieves SessionContext from ctx, defaulting to SessionLocal
// for direct in-process or local test callers.
func SessionFromContext(ctx context.Context) SessionContext {
	if ctx == nil {
		return SessionContext{Kind: SessionLocal}
	}
	if meta, ok := ctx.Value(sessionContextKey{}).(SessionContext); ok && meta.Kind != "" {
		return meta
	}
	return SessionContext{Kind: SessionLocal}
}

func isRemoteSession(ctx context.Context) bool {
	return SessionFromContext(ctx).Kind == SessionRemote
}

type frameTransport interface {
	ReadFrame(ctx context.Context) ([]byte, error)
	WriteFrame(ctx context.Context, raw []byte) error
	Ping(ctx context.Context) error
	Close(code websocket.StatusCode, reason string) error
	CloseNow() error
}

type wsFrameTransport struct {
	conn *websocket.Conn
}

func (t *wsFrameTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	_, raw, err := t.conn.Read(ctx)
	return raw, err
}

func (t *wsFrameTransport) WriteFrame(ctx context.Context, raw []byte) error {
	return t.conn.Write(ctx, websocket.MessageText, raw)
}

func (t *wsFrameTransport) Ping(ctx context.Context) error {
	return t.conn.Ping(ctx)
}

func (t *wsFrameTransport) Close(code websocket.StatusCode, reason string) error {
	return t.conn.Close(code, reason)
}

func (t *wsFrameTransport) CloseNow() error {
	return t.conn.CloseNow()
}

type noiseFrameTransport struct {
	conn *remote.ChunkedNoiseConn
}

func (t *noiseFrameTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	return t.conn.ReadFrame(ctx)
}

func (t *noiseFrameTransport) WriteFrame(ctx context.Context, raw []byte) error {
	return t.conn.WriteFrame(ctx, raw)
}

func (t *noiseFrameTransport) Ping(ctx context.Context) error {
	return t.conn.Ping(ctx)
}

func (t *noiseFrameTransport) Close(code websocket.StatusCode, reason string) error {
	return t.conn.Close(code, reason)
}

func (t *noiseFrameTransport) CloseNow() error {
	return t.conn.CloseNow()
}
