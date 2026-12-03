package remote

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/flynn/noise"
)

const (
	DefaultRelayURL = "wss://relay.whitehole.bot/ws"

	identityFilename = "identity.json"
	devicesFilename  = "devices.json"
	configFilename   = "config.json"
)

// SecretsDir returns the dedicated directory under dataDir holding remote identity
// private keys, paired devices, and relay configuration.
func SecretsDir(dataDir string) string {
	trimmed := strings.TrimSpace(dataDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(trimmed, "remote")
}

// Identity stores the host's persistent Ed25519 relay authentication keypair
// and X25519 static Noise keypair. Private keys never leave this host.
type Identity struct {
	HostID             string `json:"hostId"`
	RelayAuthPubB64    string `json:"relayAuthPubB64"`
	RelayAuthPrivB64   string `json:"relayAuthPrivB64"`
	NoiseStaticPubB64  string `json:"noiseStaticPubB64"`
	NoiseStaticPrivB64 string `json:"noiseStaticPrivB64"`
}

// PairedDevice describes a mobile device trusted by this host.
type PairedDevice struct {
	DeviceID    string `json:"deviceId"`
	DeviceName  string `json:"deviceName"`
	Platform    string `json:"platform"`
	NoisePubB64 string `json:"noisePubB64"`
	PairedAt    string `json:"pairedAt"`
	LastSeenAt  string `json:"lastSeenAt"`
	PushToken   string `json:"pushToken,omitempty"`
}

// Config stores user preferences for remote relay connectivity and lifecycle.
type Config struct {
	Enabled              bool   `json:"enabled"`
	RelayURL             string `json:"relayUrl"`
	HostName             string `json:"hostName"`
	CloseToTray          bool   `json:"closeToTray"`
	KeepAwakeWhileActive bool   `json:"keepAwakeWhileActive"`
}

// DefaultConfig returns sensible initial defaults for remote connectivity.
func DefaultConfig() Config {
	hostName, err := os.Hostname()
	if err != nil || strings.TrimSpace(hostName) == "" {
		hostName = "我的电脑"
	}
	return Config{
		Enabled:              false,
		RelayURL:             DefaultRelayURL,
		HostName:             strings.TrimSpace(hostName),
		CloseToTray:          true,
		KeepAwakeWhileActive: true,
	}
}

// NormalizeRelayURL normalizes user-supplied relay URLs into a WebSocket /ws endpoint.
func NormalizeRelayURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		trimmed = DefaultRelayURL
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("中继地址格式无效: %w", err)
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		u.Scheme = "wss"
	case "http":
		u.Scheme = "ws"
	case "wss", "ws":
	default:
		return "", fmt.Errorf("中继地址必须使用 wss:// 或 ws:// 协议: %s", raw)
	}
	if strings.TrimSpace(u.Host) == "" {
		return "", errors.New("中继地址缺少主机名")
	}
	if strings.ToLower(u.Scheme) == "ws" && !isLoopbackHost(u.Hostname()) {
		return "", errors.New("公网中继地址必须使用加密的 wss:// 协议")
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/ws"
	}
	u.RawQuery = ""
	u.Fragment = ""
	return u.String(), nil
}

func isLoopbackHost(host string) bool {
	h := strings.TrimSpace(strings.ToLower(host))
	if h == "localhost" || h == "127.0.0.1" || h == "::1" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// HostIDFromEd25519Pub computes the deterministic hostId matching relay/internal/relay.
func HostIDFromEd25519Pub(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return "h_" + base64.RawURLEncoding.EncodeToString(sum[:16])
}

// DeviceIDFromNoisePub computes a deterministic deviceId from a client's X25519 static public key.
func DeviceIDFromNoisePub(pub []byte) string {
	sum := sha256.Sum256(pub)
	return "d_" + base64.RawURLEncoding.EncodeToString(sum[:16])
}

// Store persists remote host identity, device whitelist, and config inside <dataDir>/remote.
type Store struct {
	mu       sync.RWMutex
	dir      string
	identity Identity
	authPub  ed25519.PublicKey
	authPriv ed25519.PrivateKey
	noiseKey noise.DHKey
	devices  []PairedDevice
	config   Config
}

// LoadOrInit loads or initializes <dataDir>/remote with strict 0700/0600 permissions.
func LoadOrInit(dataDir string) (*Store, error) {
	dir := SecretsDir(dataDir)
	if dir == "" {
		return nil, errors.New("remote store requires non-empty dataDir")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create remote dir: %w", err)
	}

	st := &Store{dir: dir}
	if err := st.loadOrCreateIdentity(); err != nil {
		return nil, err
	}
	if err := st.loadDevices(); err != nil {
		return nil, err
	}
	if err := st.loadConfig(); err != nil {
		return nil, err
	}
	return st, nil
}

func (s *Store) loadOrCreateIdentity() error {
	path := filepath.Join(s.dir, identityFilename)
	raw, err := os.ReadFile(path)
	if err == nil {
		var id Identity
		if uErr := json.Unmarshal(raw, &id); uErr == nil {
			if parsedErr := s.applyIdentity(id); parsedErr == nil {
				return nil
			}
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("read remote identity: %w", err)
	}

	authPub, authPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return fmt.Errorf("generate ed25519 key: %w", err)
	}
	noiseKP, err := CipherSuite.GenerateKeypair(rand.Reader)
	if err != nil {
		return fmt.Errorf("generate noise static key: %w", err)
	}

	id := Identity{
		HostID:             HostIDFromEd25519Pub(authPub),
		RelayAuthPubB64:    base64.RawURLEncoding.EncodeToString(authPub),
		RelayAuthPrivB64:   base64.RawURLEncoding.EncodeToString(authPriv),
		NoiseStaticPubB64:  base64.RawURLEncoding.EncodeToString(noiseKP.Public),
		NoiseStaticPrivB64: base64.RawURLEncoding.EncodeToString(noiseKP.Private),
	}
	if err := s.applyIdentity(id); err != nil {
		return err
	}
	return writeJSONAtomic0600(path, id)
}

func (s *Store) applyIdentity(id Identity) error {
	authPub, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(id.RelayAuthPubB64))
	if err != nil || len(authPub) != ed25519.PublicKeySize {
		return errors.New("invalid relayAuthPubB64")
	}
	authPriv, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(id.RelayAuthPrivB64))
	if err != nil || len(authPriv) != ed25519.PrivateKeySize {
		return errors.New("invalid relayAuthPrivB64")
	}
	noisePub, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(id.NoiseStaticPubB64))
	if err != nil || len(noisePub) != 32 {
		return errors.New("invalid noiseStaticPubB64")
	}
	noisePriv, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(id.NoiseStaticPrivB64))
	if err != nil || len(noisePriv) != 32 {
		return errors.New("invalid noiseStaticPrivB64")
	}
	expectedHostID := HostIDFromEd25519Pub(ed25519.PublicKey(authPub))
	if id.HostID != expectedHostID {
		id.HostID = expectedHostID
	}

	s.identity = id
	s.authPub = ed25519.PublicKey(authPub)
	s.authPriv = ed25519.PrivateKey(authPriv)
	s.noiseKey = noise.DHKey{Public: noisePub, Private: noisePriv}
	return nil
}

func (s *Store) loadDevices() error {
	path := filepath.Join(s.dir, devicesFilename)
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		s.devices = []PairedDevice{}
		return nil
	}
	if err != nil {
		return fmt.Errorf("read paired devices: %w", err)
	}
	var list []PairedDevice
	if err := json.Unmarshal(raw, &list); err != nil {
		return fmt.Errorf("parse paired devices: %w", err)
	}
	if list == nil {
		list = []PairedDevice{}
	}
	s.devices = list
	return nil
}

func (s *Store) loadConfig() error {
	path := filepath.Join(s.dir, configFilename)
	def := DefaultConfig()
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		s.config = def
		return nil
	}
	if err != nil {
		return fmt.Errorf("read remote config: %w", err)
	}
	cfg := def
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return fmt.Errorf("parse remote config: %w", err)
	}
	if norm, nErr := NormalizeRelayURL(cfg.RelayURL); nErr == nil {
		cfg.RelayURL = norm
	} else {
		cfg.RelayURL = def.RelayURL
	}
	if strings.TrimSpace(cfg.HostName) == "" {
		cfg.HostName = def.HostName
	}
	s.config = cfg
	return nil
}

// Identity returns public-safe and internal host identity metadata.
func (s *Store) Identity() Identity {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.identity
}

// NoiseKeypair returns a copy of the host static X25519 keypair.
func (s *Store) NoiseKeypair() noise.DHKey {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return noise.DHKey{
		Public:  append([]byte(nil), s.noiseKey.Public...),
		Private: append([]byte(nil), s.noiseKey.Private...),
	}
}

// SignRelayAuth produces a fresh signed host_auth payload for the relay server.
func (s *Store) SignRelayAuth(nonce string, issuedAt int64) (hostID, pubB64, sigB64 string) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	hostID = s.identity.HostID
	pubB64 = s.identity.RelayAuthPubB64
	msg := []byte("agy-relay-auth-v1:" + hostID + ":" + nonce + ":" + strconv.FormatInt(issuedAt, 10))
	sig := ed25519.Sign(s.authPriv, msg)
	sigB64 = base64.RawURLEncoding.EncodeToString(sig)
	return hostID, pubB64, sigB64
}

// Config returns the current remote configuration.
func (s *Store) Config() Config {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.config
}

// UpdateConfig mutates and atomically persists the remote configuration.
func (s *Store) UpdateConfig(fn func(*Config) error) (Config, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := s.config
	if fn != nil {
		if err := fn(&next); err != nil {
			return s.config, err
		}
	}
	norm, err := NormalizeRelayURL(next.RelayURL)
	if err != nil {
		return s.config, err
	}
	next.RelayURL = norm
	next.HostName = strings.TrimSpace(next.HostName)
	if next.HostName == "" {
		next.HostName = DefaultConfig().HostName
	}
	if err := writeJSONAtomic0600(filepath.Join(s.dir, configFilename), next); err != nil {
		return s.config, err
	}
	s.config = next
	return next, nil
}

// ListDevices returns a snapshot of paired devices.
func (s *Store) ListDevices() []PairedDevice {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]PairedDevice, len(s.devices))
	copy(out, s.devices)
	return out
}

// FindDeviceByPub looks up a trusted device by its raw 32-byte X25519 static public key.
func (s *Store) FindDeviceByPub(pub []byte) (PairedDevice, bool) {
	if len(pub) != 32 {
		return PairedDevice{}, false
	}
	targetID := DeviceIDFromNoisePub(pub)
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, dev := range s.devices {
		if dev.DeviceID == targetID {
			return dev, true
		}
	}
	return PairedDevice{}, false
}

// GetDevice looks up a trusted device by deviceId.
func (s *Store) GetDevice(deviceID string) (PairedDevice, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	for _, dev := range s.devices {
		if dev.DeviceID == deviceID {
			return dev, true
		}
	}
	return PairedDevice{}, false
}

// UpsertDevice adds or updates a paired device and persists devices.json.
func (s *Store) UpsertDevice(dev PairedDevice) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]PairedDevice, len(s.devices))
	copy(next, s.devices)
	replaced := false
	for i := range next {
		if next[i].DeviceID == dev.DeviceID {
			next[i] = dev
			replaced = true
			break
		}
	}
	if !replaced {
		next = append(next, dev)
	}
	if err := writeJSONAtomic0600(filepath.Join(s.dir, devicesFilename), next); err != nil {
		return err
	}
	s.devices = next
	return nil
}

// TouchDevice updates lastSeenAt (and optional pushToken) for a connected device.
func (s *Store) TouchDevice(deviceID, pushToken string) {
	now := time.Now().UTC().Format(time.RFC3339Nano)
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for i := range s.devices {
		if s.devices[i].DeviceID == deviceID {
			s.devices[i].LastSeenAt = now
			if strings.TrimSpace(pushToken) != "" && s.devices[i].PushToken != strings.TrimSpace(pushToken) {
				s.devices[i].PushToken = strings.TrimSpace(pushToken)
			}
			changed = true
			break
		}
	}
	if changed {
		_ = writeJSONAtomic0600(filepath.Join(s.dir, devicesFilename), s.devices)
	}
}

// RemoveDevice revokes a paired device by deviceId.
func (s *Store) RemoveDevice(deviceID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	next := make([]PairedDevice, 0, len(s.devices))
	removed := false
	for _, dev := range s.devices {
		if dev.DeviceID == deviceID {
			removed = true
			continue
		}
		next = append(next, dev)
	}
	if !removed {
		return false
	}
	if err := writeJSONAtomic0600(filepath.Join(s.dir, devicesFilename), next); err != nil {
		return false
	}
	s.devices = next
	return true
}

func writeJSONAtomic0600(path string, v any) error {
	data, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := fmt.Sprintf("%s.tmp.%s", path, hex.EncodeToString(rnd[:]))
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}
