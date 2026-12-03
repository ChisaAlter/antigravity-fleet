package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"agy-captain-relay/internal/relay"
)

func envString(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func envInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil || n <= 0 {
		return fallback
	}
	return n
}

func envBool(key string) bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv(key)))
	return v == "1" || v == "true" || v == "yes"
}

func main() {
	addr := flag.String("addr", envString("RELAY_ADDR", ":8787"), "listen address")
	maxHosts := flag.Int("max-hosts", envInt("RELAY_MAX_HOSTS", relay.DefaultMaxHosts), "maximum concurrent hosts")
	maxConnsPerHost := flag.Int("max-conns-per-host", envInt("RELAY_MAX_CONNS_PER_HOST", relay.DefaultMaxConnsPerHost), "maximum concurrent data channels per host")
	rateLimit := flag.Int("rate-limit", envInt("RELAY_RATE_LIMIT_PER_MIN", relay.DefaultRateLimitPerMin), "max WebSocket upgrades per IP per minute")
	metricsToken := flag.String("metrics-token", envString("RELAY_METRICS_TOKEN", ""), "optional Bearer token for /metrics")
	tlsCert := flag.String("tls-cert", envString("RELAY_TLS_CERT", ""), "optional TLS certificate file path")
	tlsKey := flag.String("tls-key", envString("RELAY_TLS_KEY", ""), "optional TLS private key file path")
	trustProxy := flag.Bool("trust-proxy", envBool("RELAY_TRUST_PROXY"), "trust X-Forwarded-For / X-Real-IP headers")
	pushWebhookURL := flag.String("push-webhook-url", envString("RELAY_PUSH_WEBHOOK_URL", ""), "optional push wake webhook endpoint URL")
	pushWebhookToken := flag.String("push-webhook-token", envString("RELAY_PUSH_WEBHOOK_TOKEN", ""), "optional Bearer token for push webhook")
	pushTimeoutMs := flag.Int("push-timeout-ms", envInt("RELAY_PUSH_TIMEOUT_MS", 3000), "push webhook HTTP timeout in milliseconds")
	flag.Parse()

	var pushNotifier relay.PushNotifier
	if strings.TrimSpace(*pushWebhookURL) != "" {
		n, err := relay.NewWebhookPushNotifier(*pushWebhookURL, *pushWebhookToken, time.Duration(*pushTimeoutMs)*time.Millisecond)
		if err != nil {
			log.Fatalf("invalid push webhook configuration: %v", err)
		}
		pushNotifier = n
	}

	hub := relay.NewHub(relay.Config{
		MaxHosts:         *maxHosts,
		MaxConnsPerHost:  *maxConnsPerHost,
		RateLimitPerMin:  *rateLimit,
		MetricsToken:     *metricsToken,
		TrustProxyHeader: *trustProxy,
		PushNotifier:     pushNotifier,
	})

	srv := &http.Server{
		Addr:              *addr,
		Handler:           hub.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		log.Printf("agy-captain-relay listening on %s", *addr)
		if *tlsCert != "" && *tlsKey != "" {
			errCh <- srv.ListenAndServeTLS(*tlsCert, *tlsKey)
		} else {
			errCh <- srv.ListenAndServe()
		}
	}()

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)

	select {
	case err := <-errCh:
		if err != nil && err != http.ErrServerClosed {
			log.Fatalf("relay server exited: %v", err)
		}
	case sig := <-sigCh:
		log.Printf("received %s, shutting down relay...", sig)
		hub.Shutdown()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}
}
