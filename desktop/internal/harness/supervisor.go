// Package harness runs DeepSeek Harness (`dsh web`) as a child process and
// tracks the authenticated endpoint it serves.
package harness

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// State is the supervisor lifecycle phase.
type State int

const (
	Stopped State = iota
	Starting
	Ready
	Failed
)

func (s State) String() string {
	switch s {
	case Starting:
		return "starting"
	case Ready:
		return "ready"
	case Failed:
		return "failed"
	}
	return "stopped"
}

// Status is one observable snapshot of the supervisor.
type Status struct {
	// Generation identifies the owned process attempt, including same-port restarts.
	Generation int
	State      State
	Endpoint   Endpoint
	Err        error
	// RuntimeFailure marks a failure after the process had already reached Ready.
	RuntimeFailure bool
	Source         string
	Port           int
	HarnessRoot    string
	NodeBin        string
	Attempt        int
	FailureAt      time.Time
}

// Options configure a Supervisor.
type Options struct {
	Launch LaunchOptions
	// AutoRestart relaunches dsh after an unexpected exit, up to MaxAttempts
	// times with doubling delays from BaseDelay.
	AutoRestart bool
	MaxAttempts int
	BaseDelay   time.Duration
	// ReadyTimeout bounds one start.
	ReadyTimeout time.Duration
}

const (
	logLimit         = 300
	stopGrace        = 5 * time.Second
	stopExitBudget   = 2 * time.Second
	stopDrainGrace   = 2 * time.Second
	readyAuthTimeout = 15 * time.Second
	// restartStablePeriod prevents a short-lived Ready state from replenishing
	// the restart budget. Healthy hosts earn a fresh budget after one minute online.
	restartStablePeriod = time.Minute
)

// Supervisor owns one dsh web child at a time.
type Supervisor struct {
	opts   Options
	client *http.Client

	mu            sync.Mutex
	status        Status
	cmd           *exec.Cmd
	job           *childJob
	exited        chan struct{}
	gen           int
	attempt       int
	readyAt       time.Time
	logs          []string
	startLogs     []string
	restartTimer  *time.Timer
	launchCancel  context.CancelFunc
	statusChanged chan struct{}
}

// New returns a stopped supervisor.
func New(opts Options) *Supervisor {
	if opts.ReadyTimeout <= 0 {
		opts.ReadyTimeout = 2 * time.Minute
	}
	if opts.BaseDelay <= 0 {
		opts.BaseDelay = time.Second
	}
	if opts.MaxAttempts < 0 {
		opts.MaxAttempts = 0
	}
	return &Supervisor{
		opts:   opts,
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

// Status returns the current snapshot.
func (s *Supervisor) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

// Logs returns retained output lines, oldest first. Launch tokens are redacted.
func (s *Supervisor) Logs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.logs...)
}

// CurrentStartLogs returns evidence from the current process attempt only.
func (s *Supervisor) CurrentStartLogs() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.startLogs...)
}

// Start launches dsh unless it is already starting or ready.
func (s *Supervisor) Start() {
	s.mu.Lock()
	if s.status.State == Starting || s.status.State == Ready {
		s.mu.Unlock()
		return
	}
	s.attempt = 0
	gen := s.nextGenLocked()
	launchCtx, launchCancel := context.WithCancel(context.Background())
	s.launchCancel = launchCancel
	s.setLocked(Status{State: Starting})
	s.mu.Unlock()
	go s.run(gen, launchCtx)
}

// Restart stops the current child and starts a new one.
func (s *Supervisor) Restart() {
	s.Stop()
	s.Start()
}

// Stop ends the child, waiting for process exit within a bounded shutdown budget.
func (s *Supervisor) Stop() {
	s.mu.Lock()
	s.nextGenLocked()
	cmd, job, exited := s.cmd, s.job, s.exited
	s.cmd, s.job, s.exited = nil, nil, nil
	s.setLocked(Status{State: Stopped})
	s.mu.Unlock()

	if cmd != nil {
		if !stopChild(cmd, job, exited) {
			s.log(fmt.Sprintf("Host %d did not report exit within the shutdown budget", cmd.Process.Pid))
		}
	} else if job != nil {
		job.close()
	}
}

// WaitReady blocks until the current or a selected generation reaches Ready,
// fails, stops, or ctx ends. A target of zero means the current generation.
func (s *Supervisor) WaitReady(ctx context.Context, target int) error {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		s.mu.Lock()
		st := s.status
		if target != 0 && s.gen != target {
			s.mu.Unlock()
			return errors.New("harness runtime changed while awaiting ready")
		}
		if target == 0 || st.Generation == target {
			switch st.State {
			case Ready:
				s.mu.Unlock()
				return nil
			case Failed:
				s.mu.Unlock()
				if st.Err != nil {
					return st.Err
				}
				return errors.New("harness start failed")
			case Stopped:
				s.mu.Unlock()
				return errors.New("harness stopped")
			}
		}
		if s.statusChanged == nil {
			s.statusChanged = make(chan struct{})
		}
		changed := s.statusChanged
		s.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-changed:
		}
	}
}

// nextGenLocked invalidates every goroutine and timer of earlier attempts.
func (s *Supervisor) nextGenLocked() int {
	if s.launchCancel != nil {
		s.launchCancel()
		s.launchCancel = nil
	}
	if s.restartTimer != nil {
		s.restartTimer.Stop()
		s.restartTimer = nil
	}
	s.gen++
	s.readyAt = time.Time{}
	return s.gen
}

func (s *Supervisor) current(gen int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gen == gen
}

func (s *Supervisor) setLocked(st Status) {
	if st.State == Ready {
		if s.status.State != Ready || s.status.Generation != s.gen {
			s.readyAt = time.Now()
		}
	} else {
		s.readyAt = time.Time{}
	}
	st.Generation = s.gen
	st.Attempt = s.attempt
	if st.State == Failed && st.FailureAt.IsZero() {
		st.FailureAt = time.Now()
	}
	s.status = st
	if s.statusChanged != nil {
		close(s.statusChanged)
		s.statusChanged = nil
	}
}

func (s *Supervisor) set(gen int, st Status) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.gen != gen {
		return false
	}
	s.setLocked(st)
	return true
}

func (s *Supervisor) log(line string, generation ...int) {
	s.mu.Lock()
	if len(generation) > 0 && generation[0] != s.gen {
		s.mu.Unlock()
		return
	}
	s.logs = append(s.logs, line)
	s.startLogs = append(s.startLogs, line)
	if len(s.startLogs) > logLimit {
		s.startLogs = append([]string(nil), s.startLogs[len(s.startLogs)-logLimit:]...)
	}
	if over := len(s.logs) - logLimit; over > 0 {
		s.logs = append([]string(nil), s.logs[over:]...)
	}
	s.mu.Unlock()
}

func (s *Supervisor) run(gen int, launchCtx context.Context) {
	s.mu.Lock()
	if s.gen != gen {
		s.mu.Unlock()
		return
	}
	launch := s.opts.Launch
	s.startLogs = nil
	s.mu.Unlock()

	port, err := FreePort(launch.Host, launch.Port)
	if err != nil {
		s.set(gen, Status{State: Failed, Err: err})
		return
	}
	plan, err := Resolve(launch, port)
	if err != nil {
		s.set(gen, Status{State: Failed, Err: err})
		return
	}
	if !s.set(gen, Status{
		State:       Starting,
		Source:      plan.Source,
		Port:        plan.Port,
		HarnessRoot: plan.HarnessRoot,
		NodeBin:     plan.NodeBin,
	}) {
		return
	}
	s.log(fmt.Sprintf("» %s %s", plan.Command, strings.Join(plan.Args, " ")), gen)

	cmd := exec.Command(plan.Command, plan.Args...)
	cmd.Env = plan.Env
	if launch.WorkingDir != "" {
		if info, statErr := os.Stat(launch.WorkingDir); statErr == nil && info.IsDir() {
			cmd.Dir = launch.WorkingDir
		} else {
			s.log("workspace unavailable; starting Host with the application's working directory", gen)
		}
	}
	configureChildProcess(cmd)

	// Own the pipe read end outside exec: Host daemons can inherit fd 1 and keep
	// the writer open after the Host itself exits.
	out, writeOut, err := os.Pipe()
	if err != nil {
		s.set(gen, Status{State: Failed, Err: err, Source: plan.Source, Port: port, HarnessRoot: plan.HarnessRoot, NodeBin: plan.NodeBin})
		return
	}
	cmd.Stdout = writeOut
	cmd.Stderr = writeOut
	exited := make(chan struct{})

	s.mu.Lock()
	if s.gen != gen {
		s.mu.Unlock()
		_ = out.Close()
		_ = writeOut.Close()
		return
	}
	if err := cmd.Start(); err != nil {
		s.mu.Unlock()
		_ = out.Close()
		_ = writeOut.Close()
		s.set(gen, Status{State: Failed, Err: err, Source: plan.Source, Port: port, HarnessRoot: plan.HarnessRoot, NodeBin: plan.NodeBin})
		return
	}
	_ = writeOut.Close()
	job := bindChildJob(cmd)
	s.cmd, s.job, s.exited = cmd, job, exited
	s.mu.Unlock()

	ready := make(chan string, 1)
	scanDone := make(chan struct{})
	go func() {
		defer close(scanDone)
		s.scan(out, ready, gen)
	}()
	var waitErr error
	go func() {
		waitErr = cmd.Wait()
		close(exited)
		select {
		case <-scanDone:
		case <-time.After(stopDrainGrace):
			s.log("Host output pipe still open after exit; closing it", gen)
		}
		_ = out.Close()
	}()

	timer := time.NewTimer(s.opts.ReadyTimeout)
	defer timer.Stop()
	for {
		select {
		case readyURL := <-ready:
			authCtx, cancel := context.WithTimeout(launchCtx, readyAuthTimeout)
			endpoint, err := redeemWithRetry(authCtx, s.client, readyURL)
			cancel()
			if err != nil {
				redactedErr := errors.New(redactLine(err.Error()))
				s.log("auth: "+redactedErr.Error(), gen)
				_ = terminateWithJob(cmd, job, true)
				confirmed := waitExit(exited, stopExitBudget)
				s.failWithExit(gen, redactedErr, plan.Source, confirmed)
				return
			}
			if !s.set(gen, Status{
				State:       Ready,
				Endpoint:    endpoint,
				Source:      plan.Source,
				Port:        plan.Port,
				HarnessRoot: plan.HarnessRoot,
				NodeBin:     plan.NodeBin,
			}) {
				return
			}
			<-exited
			s.exitedUnexpectedly(gen, waitErr, plan.Source)
			return
		case <-exited:
			s.exitedUnexpectedly(gen, waitErr, plan.Source)
			return
		case <-timer.C:
			_ = terminateWithJob(cmd, job, true)
			confirmed := waitExit(exited, stopExitBudget)
			s.failWithExit(gen, fmt.Errorf("dsh web did not become ready within %s", s.opts.ReadyTimeout), plan.Source, confirmed)
			return
		}
	}
}

func waitExit(exited <-chan struct{}, budget time.Duration) bool {
	if exited == nil {
		return true
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-exited:
		return true
	case <-timer.C:
		return false
	}
}

func stopChild(cmd *exec.Cmd, job *childJob, exited <-chan struct{}) bool {
	defer func() {
		if job != nil {
			job.close()
		}
	}()
	if cmd == nil {
		return true
	}
	_ = terminateWithJob(cmd, job, false)
	if waitExit(exited, stopGrace) {
		return true
	}
	_ = terminateWithJob(cmd, job, true)
	return waitExit(exited, stopExitBudget)
}

var tokenQueryPattern = regexp.MustCompile(`([?&]token=)[^\s]+`)

func redactLine(line string) string {
	return tokenQueryPattern.ReplaceAllString(line, `${1}[redacted]`)
}

// scan copies output lines into the bounded log and reports the first ready URL.
func (s *Supervisor) scan(r io.Reader, ready chan<- string, generation int) {
	scanner := bufio.NewScanner(crToLF{r})
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	sent := false
	for scanner.Scan() {
		line := scanner.Text()
		if readyURL, ok := ParseReady(line); ok && !sent {
			sent = true
			ready <- readyURL
		}
		s.log(redactLine(line), generation)
	}
}

type crToLF struct{ r io.Reader }

func (c crToLF) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	for i := 0; i < n; i++ {
		if p[i] == '\r' {
			p[i] = '\n'
		}
	}
	return n, err
}

func (s *Supervisor) exitedUnexpectedly(gen int, waitErr error, source string) {
	if !s.current(gen) {
		return
	}
	if waitErr == nil {
		waitErr = errors.New("dsh web exited")
	}
	s.log("exit: "+waitErr.Error(), gen)
	s.failWithExit(gen, fmt.Errorf("dsh web exited: %w", waitErr), source, true)
}

func (s *Supervisor) restartPolicy() RestartPolicy {
	return RestartPolicy{
		AutoRestart: s.opts.AutoRestart,
		MaxAttempts: s.opts.MaxAttempts,
		BaseDelay:   s.opts.BaseDelay,
	}
}

// failWithExit records the failure, or schedules a restart when attempts remain.
func (s *Supervisor) failWithExit(gen int, err error, source string, confirmedExit bool) {
	policy := s.restartPolicy()
	s.mu.Lock()
	if s.gen != gen {
		s.mu.Unlock()
		return
	}
	if s.status.State == Ready && !s.readyAt.IsZero() && time.Since(s.readyAt) >= restartStablePeriod {
		s.attempt = 0
	}
	runtimeFailure := s.status.State == Ready
	s.readyAt = time.Time{}
	s.cmd, s.exited = nil, nil
	if s.job != nil {
		s.job.close()
		s.job = nil
	}
	delay, retry := policy.retryDelay(s.attempt)
	if !confirmedExit || !retry {
		s.setLocked(Status{State: Failed, Err: err, Source: source, RuntimeFailure: runtimeFailure})
		s.mu.Unlock()
		return
	}
	s.attempt++
	attempt := s.attempt
	next := s.nextGenLocked()
	launchCtx, launchCancel := context.WithCancel(context.Background())
	s.launchCancel = launchCancel
	s.setLocked(Status{State: Starting, Err: err, Source: source, RuntimeFailure: runtimeFailure})
	s.restartTimer = time.AfterFunc(delay, func() {
		s.run(next, launchCtx)
	})
	s.mu.Unlock()
	s.log(fmt.Sprintf("restart %d/%d in %s", attempt, policy.MaxAttempts, delay), next)
}
