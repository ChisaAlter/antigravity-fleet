package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"agy-captain-desktop/internal/dshrpc"
	"agy-captain-desktop/internal/harness"
	"agy-captain-desktop/internal/server"
	"agy-captain-desktop/internal/store"
)

const (
	dshHostPortStart           = 3180
	dshHostValidationTimeout   = 8 * time.Second
	dshHostObserverStopTimeout = time.Second
)

// desktopHost owns the asynchronous Host lifecycle for one desktop process.
// The server receives only the redacted bridge handle; this type keeps process
// ownership in main where the rest of the application lifecycle is composed.
type desktopHost struct {
	home       string
	supervisor *harness.Supervisor
	bridge     *supervisedHostBridge

	ctx    context.Context
	cancel context.CancelFunc
	done   chan struct{}

	startOnce       sync.Once
	observerStarted atomic.Bool
}

func resolveDSHHome(dataDir string) string {
	return filepath.Join(store.ResolveDataDir(dataDir), "dsh-home")
}

func newDesktopHost(dataDir string) *desktopHost {
	home := resolveDSHHome(dataDir)
	ctx, cancel := context.WithCancel(context.Background())
	h := &desktopHost{
		home:   home,
		bridge: &supervisedHostBridge{},
		ctx:    ctx,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	if err := os.MkdirAll(home, 0o755); err != nil {
		h.bridge.startErr = fmt.Errorf("prepare DSH_HOME %s: %w", home, err)
		return h
	}

	h.supervisor = harness.New(harness.Options{
		Launch: harness.LaunchOptions{
			Host: "127.0.0.1",
			Port: dshHostPortStart,
			Home: home,
			ExtraEnv: []string{
				"DSH_TELEMETRY_DISABLED=1",
				"NODE_NO_WARNINGS=1",
			},
		},
		AutoRestart:  true,
		MaxAttempts:  3,
		BaseDelay:    time.Second,
		ReadyTimeout: 2 * time.Minute,
	})
	h.bridge.supervisor = h.supervisor
	return h
}

func (h *desktopHost) Bridge() server.DSHHostBridge {
	if h == nil {
		return nil
	}
	return h.bridge
}

// Start launches the Host asynchronously. Every failure after this point is
// represented in the bridge and logs rather than blocking or killing UI startup.
func (h *desktopHost) Start() {
	if h == nil {
		return
	}
	h.startOnce.Do(func() {
		if h.supervisor == nil {
			if err := h.bridge.startErr; err != nil {
				log.Printf("[dsh-host] startup unavailable; desktop UI continues: %v", err)
			}
			return
		}
		log.Printf("[dsh-host] starting home=%s", h.home)
		h.observerStarted.Store(true)
		h.supervisor.Start()
		go h.observe(h.ctx)
	})
}

// Stop cancels validation, stops the child tree through the supervisor's
// bounded path, and waits only a small bounded amount for the observer to exit.
func (h *desktopHost) Stop() error {
	if h == nil {
		return nil
	}
	if h.cancel != nil {
		h.cancel()
	}
	if h.supervisor != nil {
		h.supervisor.Stop()
	}
	if h.observerStarted.Load() && h.done != nil {
		timer := time.NewTimer(dshHostObserverStopTimeout)
		defer timer.Stop()
		select {
		case <-h.done:
		case <-timer.C:
			log.Printf("[dsh-host] observer did not exit within %s during shutdown", dshHostObserverStopTimeout)
		}
	}
	return nil
}

func (h *desktopHost) observe(ctx context.Context) {
	defer close(h.done)
	err := h.supervisor.WaitReady(ctx, 0)
	if err != nil {
		if ctx.Err() != nil || h.supervisor.Status().State == harness.Stopped {
			return
		}
		log.Printf("[dsh-host] startup failed; desktop UI continues: %v", err)
		logRecentHostLines(h.supervisor.Logs())
		return
	}

	st := h.supervisor.Status()
	cookieState := "absent"
	if st.Endpoint.Cookie != "" {
		cookieState = "present"
	}
	log.Printf("[dsh-host] ready origin=%s port=%d generation=%d auth_cookie=%s", st.Endpoint.Origin, st.Port, st.Generation, cookieState)

	endpoint, err := h.bridge.Endpoint()
	if err != nil {
		log.Printf("[dsh-host] endpoint publication failed; desktop UI continues: %v", err)
		return
	}
	h.validateConnectivity(ctx, st.Generation, endpoint)
}

func (h *desktopHost) validateConnectivity(ctx context.Context, generation int, endpoint dshrpc.Endpoint) {
	sessions, rpcErr := validateHostRPC(ctx, endpoint)
	if ctx.Err() != nil {
		return
	}
	muxErr := validateHostMux(ctx, endpoint)
	if ctx.Err() != nil {
		return
	}
	h.bridge.noteValidation(generation, rpcErr, muxErr)

	if rpcErr != nil {
		log.Printf("[dsh-host] rpc session/list validation failed; desktop UI continues: %v", rpcErr)
	} else {
		log.Printf("[dsh-host] rpc session/list validation ok sessions=%d generation=%d", sessions, generation)
	}
	if muxErr != nil {
		log.Printf("[dsh-host] mux connectivity validation failed; desktop UI continues: %v", muxErr)
	} else {
		log.Printf("[dsh-host] mux connectivity validation ok origin=%s generation=%d", endpoint.Origin, generation)
	}
}

func validateHostRPC(ctx context.Context, endpoint dshrpc.Endpoint) (int, error) {
	callCtx, cancel := context.WithTimeout(ctx, dshHostValidationTimeout)
	defer cancel()
	client := &dshrpc.Client{Endpoint: endpoint}
	sessions, err := client.ListSessions(callCtx)
	if err != nil {
		return 0, err
	}
	return len(sessions.Items), nil
}

func validateHostMux(ctx context.Context, endpoint dshrpc.Endpoint) error {
	dialCtx, cancel := context.WithTimeout(ctx, dshHostValidationTimeout)
	mux := &dshrpc.Mux{Endpoint: endpoint}
	err := mux.Dial(dialCtx)
	cancel()
	if err != nil {
		_ = mux.Close()
		return err
	}
	return mux.Close()
}

func logRecentHostLines(lines []string) {
	const maxLines = 8
	if len(lines) == 0 {
		log.Printf("[dsh-host] host log: <no output>")
		return
	}
	start := 0
	if len(lines) > maxLines {
		start = len(lines) - maxLines
	}
	for _, line := range lines[start:] {
		log.Printf("[dsh-host] host log: %s", line)
	}
}

// supervisedHostBridge resolves the endpoint from the supervisor's current
// generation. It deliberately does not cache cookies across crashes: after a
// restart the old generation's cookie must never be handed to a server consumer.
type supervisedHostBridge struct {
	supervisor *harness.Supervisor
	startErr   error

	validationMu sync.RWMutex
	generation   int
	rpcErr       error
	muxErr       error
}

func (b *supervisedHostBridge) Endpoint() (dshrpc.Endpoint, error) {
	if b == nil {
		return dshrpc.Endpoint{}, errors.New("dsh host bridge is not configured")
	}
	if b.startErr != nil {
		return dshrpc.Endpoint{}, fmt.Errorf("startup preparation failed: %w", b.startErr)
	}
	if b.supervisor == nil {
		return dshrpc.Endpoint{}, errors.New("dsh host supervisor is not configured")
	}
	st := b.supervisor.Status()
	if st.State != harness.Ready {
		if st.Err != nil {
			return dshrpc.Endpoint{}, fmt.Errorf("host is %s: %w", st.State, st.Err)
		}
		return dshrpc.Endpoint{}, fmt.Errorf("host is %s", st.State)
	}
	origin := strings.TrimSpace(st.Endpoint.Origin)
	if origin == "" {
		return dshrpc.Endpoint{}, errors.New("host is ready without an endpoint origin")
	}
	return dshrpc.Endpoint{Origin: origin, Cookie: st.Endpoint.Cookie}, nil
}

func (b *supervisedHostBridge) Snapshot() server.DSHHostSnapshot {
	if b == nil {
		return server.DSHHostSnapshot{State: "unconfigured", Error: "dsh host bridge is not configured"}
	}
	if b.startErr != nil {
		return server.DSHHostSnapshot{State: harness.Failed.String(), Error: b.startErr.Error()}
	}
	if b.supervisor == nil {
		return server.DSHHostSnapshot{State: "unconfigured", Error: "dsh host supervisor is not configured"}
	}
	st := b.supervisor.Status()
	snapshot := server.DSHHostSnapshot{
		State:          st.State.String(),
		Origin:         st.Endpoint.Origin,
		Port:           st.Port,
		Generation:     st.Generation,
		Attempt:        st.Attempt,
		RuntimeFailure: st.RuntimeFailure,
	}
	if st.Err != nil {
		snapshot.Error = st.Err.Error()
	}

	b.validationMu.RLock()
	validatedGeneration := b.generation
	rpcErr := b.rpcErr
	muxErr := b.muxErr
	b.validationMu.RUnlock()
	if validatedGeneration == st.Generation && st.Generation != 0 {
		snapshot.RPCValidated = rpcErr == nil
		if rpcErr != nil {
			snapshot.RPCError = rpcErr.Error()
		}
		snapshot.MuxValidated = muxErr == nil
		if muxErr != nil {
			snapshot.MuxError = muxErr.Error()
		}
	}
	return snapshot
}

func (b *supervisedHostBridge) noteValidation(generation int, rpcErr, muxErr error) {
	b.validationMu.Lock()
	defer b.validationMu.Unlock()
	b.generation = generation
	b.rpcErr = rpcErr
	b.muxErr = muxErr
}
