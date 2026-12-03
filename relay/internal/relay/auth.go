package relay

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"sync"
	"time"
)

const (
	HostAuthPastSkew   = 5 * time.Minute
	HostAuthFutureSkew = 30 * time.Second
	NonceRetention     = HostAuthPastSkew + HostAuthFutureSkew
	MaxTrackedNonces   = 4096
)

var (
	hostIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)
	noncePattern  = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)
)

// IsValidHostID validates a relay host routing identifier.
func IsValidHostID(hostID string) bool {
	return hostIDPattern.MatchString(hostID)
}

// HostIDFromAuthPub derives the deterministic hostId ("h_<b64url(sha256(pub)[:16])>")
// from an Ed25519 relay authentication public key.
func HostIDFromAuthPub(pub ed25519.PublicKey) string {
	if len(pub) != ed25519.PublicKeySize {
		return ""
	}
	sum := sha256.Sum256(pub)
	return "h_" + base64.RawURLEncoding.EncodeToString(sum[:16])
}

// BuildHostAuthMessage builds the canonical signing payload for relay host authentication.
func BuildHostAuthMessage(hostID, nonce string, issuedAt int64) []byte {
	return []byte("agy-relay-auth-v1:" + hostID + ":" + nonce + ":" + strconv.FormatInt(issuedAt, 10))
}

// NonceWindow tracks recently observed nonces for replay prevention within a bounded TTL window.
type NonceWindow struct {
	mu      sync.Mutex
	maxSize int
	ttl     time.Duration
	entries map[string]time.Time
}

// NewNonceWindow creates a bounded replay-protection cache.
func NewNonceWindow(maxSize int, ttl time.Duration) *NonceWindow {
	if maxSize <= 0 {
		maxSize = MaxTrackedNonces
	}
	if ttl <= 0 {
		ttl = NonceRetention
	}
	return &NonceWindow{
		maxSize: maxSize,
		ttl:     ttl,
		entries: make(map[string]time.Time),
	}
}

// CheckAndRemember returns false if key was already seen within ttl.
func (w *NonceWindow) CheckAndRemember(key string, now time.Time) bool {
	if w == nil {
		return true
	}
	w.mu.Lock()
	defer w.mu.Unlock()

	cutoff := now.Add(-w.ttl)
	for k, seenAt := range w.entries {
		if seenAt.Before(cutoff) {
			delete(w.entries, k)
		}
	}
	if _, exists := w.entries[key]; exists {
		return false
	}
	if len(w.entries) >= w.maxSize {
		var oldestKey string
		var oldestTime time.Time
		for k, seenAt := range w.entries {
			if oldestKey == "" || seenAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = seenAt
			}
		}
		if oldestKey != "" {
			delete(w.entries, oldestKey)
		}
	}
	w.entries[key] = now
	return true
}

// VerifyHostAuth validates host identity binding, signature freshness, Ed25519 signature,
// and single-use nonce replay resistance.
func VerifyHostAuth(
	hostID string,
	pubB64 string,
	nonce string,
	issuedAt int64,
	sigB64 string,
	now time.Time,
	seen *NonceWindow,
) error {
	if !IsValidHostID(hostID) {
		return errors.New("invalid hostId format")
	}
	if !noncePattern.MatchString(nonce) {
		return errors.New("invalid nonce format")
	}
	nowSec := now.Unix()
	if issuedAt < nowSec-int64(HostAuthPastSkew.Seconds()) || issuedAt > nowSec+int64(HostAuthFutureSkew.Seconds()) {
		return fmt.Errorf("auth timestamp outside allowed window")
	}

	pubRaw, err := base64.RawURLEncoding.DecodeString(pubB64)
	if err != nil {
		return fmt.Errorf("invalid public key encoding: %w", err)
	}
	if len(pubRaw) != ed25519.PublicKeySize {
		return errors.New("invalid ed25519 public key length")
	}
	expectedHostID := HostIDFromAuthPub(ed25519.PublicKey(pubRaw))
	if subtle.ConstantTimeCompare([]byte(expectedHostID), []byte(hostID)) != 1 {
		return errors.New("hostId does not match relay auth public key")
	}

	sigRaw, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil {
		return fmt.Errorf("invalid signature encoding: %w", err)
	}
	if len(sigRaw) != ed25519.SignatureSize {
		return errors.New("invalid ed25519 signature length")
	}

	msg := BuildHostAuthMessage(hostID, nonce, issuedAt)
	if !ed25519.Verify(ed25519.PublicKey(pubRaw), msg, sigRaw) {
		return errors.New("invalid relay auth signature")
	}

	if seen != nil {
		if !seen.CheckAndRemember(hostID+":"+nonce, now) {
			return errors.New("replayed auth nonce")
		}
	}
	return nil
}
