package dshrpc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"regexp"
	"syscall"
)

// TransportError is a failure below the HTTP envelope: the request never
// reached a well-formed Host answer.
type TransportError struct {
	Op  string
	Err error
}

func (e *TransportError) Error() string {
	return fmt.Sprintf("dsh %s: %v", e.Op, e.Err)
}

func (e *TransportError) Unwrap() error { return e.Err }

// Temporary reports whether the failure is transient by nature.
func (e *TransportError) Temporary() bool {
	return temporaryTransport(e.Err)
}

func temporaryTransport(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return true
	}
	for _, errno := range []syscall.Errno{
		syscall.ECONNRESET,
		syscall.ECONNREFUSED,
		syscall.ECONNABORTED,
		syscall.ETIMEDOUT,
		syscall.EPIPE,
		syscall.EHOSTUNREACH,
		syscall.ENETUNREACH,
	} {
		if errors.Is(err, errno) {
			return true
		}
	}
	return temporaryText.MatchString(err.Error())
}

var temporaryText = regexp.MustCompile(`(?i)connection (?:refused|reset|aborted)|actively refused|forcibly closed|no such host|host is unreachable|network is unreachable|broken pipe|timed out|timeout|i/o timeout`)

// HTTPError is a completed HTTP exchange whose status the Host rejected.
type HTTPError struct {
	Op     string
	Status int
	Body   string
}

func (e *HTTPError) Error() string {
	return fmt.Sprintf("dsh %s: HTTP %d: %s", e.Op, e.Status, e.Body)
}

// Temporary reports whether the status describes a transient rejection.
func (e *HTTPError) Temporary() bool {
	return e.Status == 429 || e.Status >= 500
}
