package dshrpc

import (
	"net"
	"net/http"
	"time"
)

// NewHostTransport returns an HTTP transport whose idle lifetime stays below
// Node's default five-second keep-alive, avoiding reuse of a silently closed socket.
func NewHostTransport() *http.Transport {
	return &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   16,
		IdleConnTimeout:       4500 * time.Millisecond,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}
