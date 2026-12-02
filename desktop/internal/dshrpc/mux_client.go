package dshrpc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

// ErrStreamEnd means the Host half-closed the logical stream cleanly.
var ErrStreamEnd = errors.New("dsh mux: stream end")

// ErrCarrierLost means the physical mux socket died.
var ErrCarrierLost = errors.New("dsh mux: carrier lost")

// ErrStreamOverflow means one logical stream was dropped because its reader did
// not drain frames fast enough. Other streams on the carrier remain valid.
var ErrStreamOverflow = errors.New("dsh mux: stream inbox overflow")

const (
	carrierWriteTimeout   = 10 * time.Second
	muxDialRetries        = 3
	muxDialBackoff        = 100 * time.Millisecond
	streamInboxFrames     = 256
	defaultPingInterval   = 15 * time.Second
	defaultPingTimeout    = 5 * time.Second
	defaultMuxDialTimeout = 15 * time.Second
)

type logicalStream struct {
	inbox        chan ServerFrame
	overflow     chan struct{}
	overflowOnce sync.Once
}

// Mux is one physical WebSocket that carries many logical Remote streams.
type Mux struct {
	Endpoint Endpoint
	HTTP     *http.Client

	// DialTimeout caps the WebSocket handshake. Zero uses 15s.
	DialTimeout time.Duration
	// PingInterval and PingTimeout configure client liveness checks. Negative
	// PingInterval disables client pings; the Host's own protocol pings still apply.
	PingInterval time.Duration
	PingTimeout  time.Duration
	// OnCarrierLost is invoked once when the physical socket dies unexpectedly.
	OnCarrierLost func(error)

	mu         sync.Mutex
	conn       *websocket.Conn
	streams    map[string]*logicalStream
	closed     bool
	done       chan struct{}
	readErr    error
	dialing    bool
	dialDone   chan struct{}
	dialErr    error
	loopCancel context.CancelFunc

	writeMu sync.Mutex
}

// Dial connects the physical mux socket. Cookie is sent; Origin is omitted.
func (m *Mux) Dial(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		m.mu.Lock()
		if m.conn != nil {
			m.mu.Unlock()
			return nil
		}
		if m.closed {
			m.mu.Unlock()
			return fmt.Errorf("dsh mux: closed")
		}
		if !m.dialing {
			m.dialing = true
			m.dialErr = nil
			m.dialDone = make(chan struct{})
			m.mu.Unlock()
			break
		}
		waiting := m.dialDone
		m.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waiting:
		}
	}

	conn, err := m.dialNetwork(ctx)

	m.mu.Lock()
	if err == nil && !m.closed {
		m.conn = conn
		m.streams = make(map[string]*logicalStream)
		m.done = make(chan struct{})
		m.readErr = nil
		loopCtx, loopCancel := context.WithCancel(context.Background())
		m.loopCancel = loopCancel
		go m.readLoop(conn, m.done, loopCancel)
		go m.pingLoop(loopCtx, conn)
	} else {
		if conn != nil {
			_ = conn.CloseNow()
		}
		if err == nil {
			err = fmt.Errorf("dsh mux: closed")
		}
	}
	m.dialing = false
	m.dialErr = err
	close(m.dialDone)
	m.dialDone = nil
	m.mu.Unlock()
	return err
}

func (m *Mux) dialNetwork(ctx context.Context) (*websocket.Conn, error) {
	timeout := m.DialTimeout
	if timeout <= 0 {
		timeout = defaultMuxDialTimeout
	}
	dialCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	u, err := muxURL(m.Endpoint.Origin)
	if err != nil {
		return nil, err
	}
	header := http.Header{}
	if m.Endpoint.Cookie != "" {
		header.Set("Cookie", m.Endpoint.Cookie)
	}
	opts := &websocket.DialOptions{
		HTTPClient: m.http(),
		HTTPHeader: header,
	}
	conn, _, err := websocket.Dial(dialCtx, u, opts)
	for attempt := 0; err != nil && attempt < muxDialRetries && temporaryTransport(err) && dialCtx.Err() == nil; attempt++ {
		if sleepCtx(dialCtx, muxDialBackoff<<attempt) != nil {
			break
		}
		conn, _, err = websocket.Dial(dialCtx, u, opts)
	}
	if err != nil {
		return nil, fmt.Errorf("dsh mux: dial: %w", err)
	}
	conn.SetReadLimit(32 << 20)
	return conn, nil
}

func sleepCtx(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// Reset clears a Close so Dial can be used again by an outer reconnect loop.
func (m *Mux) Reset() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.closed = false
	m.conn = nil
	m.readErr = nil
	m.streams = nil
	m.done = nil
	m.dialErr = nil
	m.loopCancel = nil
}

// Close tears down the physical socket and fails every open stream.
func (m *Mux) Close() error {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil
	}
	m.closed = true
	conn := m.conn
	done := m.done
	loopCancel := m.loopCancel
	m.conn = nil
	m.streams = make(map[string]*logicalStream)
	m.loopCancel = nil
	m.mu.Unlock()

	if loopCancel != nil {
		loopCancel()
	}
	if conn != nil {
		_ = conn.Close(websocket.StatusNormalClosure, "closed")
	}
	if done != nil {
		<-done
	}
	return nil
}

// Open starts one logical stream. Drain Recv until ErrStreamEnd or error;
// Cancel aborts early.
func (m *Mux) Open(ctx context.Context, endpoint string, payload any) (*Stream, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if endpoint == "" {
		return nil, fmt.Errorf("dsh mux: empty endpoint")
	}
	raw, err := marshalPayload(payload)
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, fmt.Errorf("dsh mux: not connected")
	}
	if m.conn == nil {
		m.mu.Unlock()
		return nil, fmt.Errorf("%w: not connected", ErrCarrierLost)
	}
	id := newID()
	ls := &logicalStream{
		inbox:    make(chan ServerFrame, streamInboxFrames),
		overflow: make(chan struct{}),
	}
	m.streams[id] = ls
	conn := m.conn
	done := m.done
	m.mu.Unlock()

	frame := ClientFrame{Type: FrameOpen, StreamID: id, Endpoint: endpoint, Payload: raw}
	if err := m.send(ctx, conn, frame); err != nil {
		m.removeStream(id)
		if ctx.Err() == nil && !m.isClosed() {
			return nil, fmt.Errorf("%w: %v", ErrCarrierLost, err)
		}
		return nil, err
	}

	streamCtx, cancel := context.WithCancel(ctx)
	stream := &Stream{
		mux:        m,
		conn:       conn,
		done:       done,
		id:         id,
		inbox:      ls.inbox,
		overflow:   ls.overflow,
		cancel:     cancel,
		streamDone: make(chan struct{}),
		cancelDone: make(chan struct{}),
	}
	go func() {
		select {
		case <-streamCtx.Done():
			stream.sendCancel()
		case <-stream.streamDone:
		case <-done:
		}
	}()
	return stream, nil
}

// Stream is one open logical Remote stream on a Mux.
type Stream struct {
	mux        *Mux
	conn       *websocket.Conn
	done       <-chan struct{}
	id         string
	inbox      chan ServerFrame
	overflow   <-chan struct{}
	cancel     context.CancelFunc
	streamDone chan struct{}
	cancelDone chan struct{}
	finishOnce sync.Once
	cancelOnce sync.Once
	terminal   atomic.Bool
}

// Recv returns the next downlink value, ErrStreamEnd, or a stream/carrier error.
func (s *Stream) Recv(ctx context.Context) (json.RawMessage, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		select {
		case frame := <-s.inbox:
			return s.handleFrame(frame)
		case <-s.overflow:
			return nil, s.overflowFailure()
		case <-s.cancelDone:
			return nil, context.Canceled
		case <-s.done:
			return s.queuedOrCarrierFailure()
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func (s *Stream) queuedOrCarrierFailure() (json.RawMessage, error) {
	select {
	case frame := <-s.inbox:
		return s.handleFrame(frame)
	default:
	}
	return nil, s.carrierFailure()
}

func (s *Stream) overflowFailure() error {
	s.finish()
	return fmt.Errorf("%w: stream %s", ErrStreamOverflow, s.id)
}

func (s *Stream) finish() {
	s.terminal.Store(true)
	s.finishOnce.Do(func() {
		close(s.streamDone)
		if s.cancel != nil {
			s.cancel()
		}
	})
}

func (s *Stream) carrierFailure() error {
	s.finish()
	s.mux.mu.Lock()
	var err error
	if s.mux.done == s.done {
		err = s.mux.readErr
	}
	s.mux.mu.Unlock()
	if err != nil {
		return fmt.Errorf("%w: %v", ErrCarrierLost, err)
	}
	return ErrCarrierLost
}

func (s *Stream) handleFrame(frame ServerFrame) (json.RawMessage, error) {
	switch frame.Type {
	case FrameItem:
		return frame.Value, nil
	case FrameEnd:
		s.finish()
		s.mux.removeStream(s.id)
		return nil, ErrStreamEnd
	case FrameError:
		s.finish()
		s.mux.removeStream(s.id)
		if frame.Error != nil {
			return nil, frame.Error
		}
		return nil, fmt.Errorf("dsh mux: stream error")
	default:
		return nil, fmt.Errorf("dsh mux: unexpected frame %q", frame.Type)
	}
}

// SendItem pushes one uplink item.
func (s *Stream) SendItem(ctx context.Context, value any) error {
	raw, err := marshalPayload(value)
	if err != nil {
		return err
	}
	return s.send(ctx, ClientFrame{Type: FrameItem, StreamID: s.id, Value: raw})
}

// End half-closes the uplink.
func (s *Stream) End(ctx context.Context) error {
	return s.send(ctx, ClientFrame{Type: FrameEnd, StreamID: s.id})
}

// Cancel aborts the logical stream on the Host.
func (s *Stream) Cancel() {
	if s.cancel != nil {
		s.cancel()
	}
}

func (s *Stream) sendCancel() {
	if s.terminal.Swap(true) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = s.send(ctx, ClientFrame{Type: FrameCancel, StreamID: s.id})
	s.mux.removeStream(s.id)
	s.cancelOnce.Do(func() { close(s.cancelDone) })
}

func (s *Stream) send(ctx context.Context, frame ClientFrame) error {
	s.mux.mu.Lock()
	current := !s.mux.closed && s.mux.conn == s.conn && s.mux.done == s.done
	s.mux.mu.Unlock()
	if !current {
		return ErrCarrierLost
	}
	return s.mux.send(ctx, s.conn, frame)
}

func (m *Mux) isClosed() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.closed
}

func (m *Mux) http() *http.Client {
	if m.HTTP != nil {
		return m.HTTP
	}
	return defaultHTTPClient
}

func (m *Mux) pingLoop(ctx context.Context, conn *websocket.Conn) {
	if conn == nil {
		return
	}
	interval := m.PingInterval
	if interval < 0 {
		return
	}
	if interval == 0 {
		interval = defaultPingInterval
	}
	timeout := m.PingTimeout
	if timeout <= 0 {
		timeout = defaultPingTimeout
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			pingCtx, cancel := context.WithTimeout(ctx, timeout)
			err := conn.Ping(pingCtx)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					_ = conn.CloseNow()
				}
				return
			}
		}
	}
}

func (m *Mux) readLoop(conn *websocket.Conn, done chan struct{}, cancelLoop context.CancelFunc) {
	var closeDone sync.Once
	finishDone := func() {
		if cancelLoop != nil {
			cancelLoop()
		}
		if done != nil {
			closeDone.Do(func() { close(done) })
		}
	}
	defer finishDone()
	notifyLost := func(err error) {
		_ = conn.CloseNow()
		callback := m.retireCarrier(conn, done, err)
		finishDone()
		if callback != nil {
			callback(err)
		}
	}
	for {
		var frame ServerFrame
		err := wsjson.Read(context.Background(), conn, &frame)
		if err != nil {
			notifyLost(err)
			return
		}
		if err := frame.Validate(); err != nil {
			notifyLost(err)
			return
		}
		m.mu.Lock()
		if m.closed || m.conn != conn || m.done != done {
			m.mu.Unlock()
			return
		}
		ls := m.streams[frame.StreamID]
		m.mu.Unlock()
		if ls == nil {
			continue
		}
		select {
		case ls.inbox <- frame:
		default:
			m.dropOverflowedStream(conn, done, frame.StreamID, ls)
		}
	}
}

func (m *Mux) retireCarrier(conn *websocket.Conn, done chan struct{}, err error) func(error) {
	m.mu.Lock()
	if m.closed || m.conn != conn || m.done != done {
		m.mu.Unlock()
		return nil
	}
	m.readErr = err
	m.conn = nil
	m.streams = make(map[string]*logicalStream)
	callback := m.OnCarrierLost
	m.mu.Unlock()
	return callback
}

func (m *Mux) removeStream(id string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.streams, id)
}

func (m *Mux) send(ctx context.Context, conn *websocket.Conn, frame ClientFrame) error {
	if err := frame.Validate(); err != nil {
		return err
	}
	m.writeMu.Lock()
	defer m.writeMu.Unlock()
	// A frame write must never inherit the cancelling context of one stream:
	// websocket write cancellation closes the entire shared carrier.
	writeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), carrierWriteTimeout)
	defer cancel()
	return wsjson.Write(writeCtx, conn, frame)
}

func (m *Mux) dropOverflowedStream(conn *websocket.Conn, done chan struct{}, id string, ls *logicalStream) {
	m.mu.Lock()
	current := !m.closed && m.conn == conn && m.done == done && m.streams[id] == ls
	if current {
		delete(m.streams, id)
	}
	m.mu.Unlock()
	if !current {
		return
	}
	ls.overflowOnce.Do(func() { close(ls.overflow) })
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = m.send(ctx, conn, ClientFrame{Type: FrameCancel, StreamID: id})
	}()
}

func muxURL(origin string) (string, error) {
	u, err := url.Parse(origin)
	if err != nil {
		return "", err
	}
	switch u.Scheme {
	case "http":
		u.Scheme = "ws"
	case "https":
		u.Scheme = "wss"
	case "ws", "wss":
	default:
		return "", fmt.Errorf("dsh mux: unsupported origin scheme %q", u.Scheme)
	}
	u.Path = MuxPath
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func marshalPayload(payload any) (json.RawMessage, error) {
	if payload == nil {
		return json.RawMessage(`{}`), nil
	}
	switch value := payload.(type) {
	case json.RawMessage:
		if len(value) == 0 {
			return json.RawMessage(`{}`), nil
		}
		return value, nil
	case []byte:
		if len(value) == 0 {
			return json.RawMessage(`{}`), nil
		}
		return json.RawMessage(value), nil
	default:
		raw, err := json.Marshal(value)
		if err != nil {
			return nil, err
		}
		return raw, nil
	}
}
