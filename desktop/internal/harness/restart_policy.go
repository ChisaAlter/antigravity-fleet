package harness

import "time"

// RestartPolicy is one consistent snapshot for an ordinary failure decision.
type RestartPolicy struct {
	AutoRestart bool
	MaxAttempts int
	BaseDelay   time.Duration
}

func (p RestartPolicy) retryDelay(attempt int) (time.Duration, bool) {
	if !p.AutoRestart || attempt >= p.MaxAttempts {
		return 0, false
	}
	return p.BaseDelay << attempt, true
}
