package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// WakeRequest carries zero-plaintext routing metadata sent by a desktop host
// to wake an offline mobile device via an external push gateway (APNs/FCM bridge).
type WakeRequest struct {
	HostID    string `json:"hostId"`
	DeviceID  string `json:"deviceId"`
	PushToken string `json:"pushToken"`
	Platform  string `json:"platform"`
	Category  string `json:"category"`
}

// PushNotifier dispatches zero-plaintext wake notifications to external gateways.
type PushNotifier interface {
	SendWake(ctx context.Context, req WakeRequest) error
}

// WebhookPushNotifier posts WakeRequest JSON payloads to an HTTPS (or loopback HTTP) webhook.
type WebhookPushNotifier struct {
	endpoint string
	token    string
	client   *http.Client
}

// NewWebhookPushNotifier validates the webhook URL and constructs a bounded HTTP client.
func NewWebhookPushNotifier(webhookURL, bearerToken string, timeout time.Duration) (*WebhookPushNotifier, error) {
	trimmed := strings.TrimSpace(webhookURL)
	if trimmed == "" {
		return nil, errors.New("push webhook URL 不能为空")
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("push webhook URL 无效: %w", err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return nil, fmt.Errorf("push webhook 必须使用 https:// 协议: %s", webhookURL)
	}
	if strings.TrimSpace(u.Host) == "" {
		return nil, errors.New("push webhook 缺少主机名")
	}
	if scheme == "http" && !isPushLoopbackHost(u.Hostname()) {
		return nil, errors.New("公网 push webhook 必须使用 https:// 协议")
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	return &WebhookPushNotifier{
		endpoint: u.String(),
		token:    strings.TrimSpace(bearerToken),
		client:   &http.Client{Timeout: timeout},
	}, nil
}

func isPushLoopbackHost(host string) bool {
	h := strings.Trim(strings.ToLower(strings.TrimSpace(host)), "[]")
	if h == "localhost" {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// SendWake forwards a zero-plaintext WakeRequest to the configured webhook endpoint.
func (w *WebhookPushNotifier) SendWake(ctx context.Context, req WakeRequest) error {
	payload := WakeRequest{
		HostID:    strings.TrimSpace(req.HostID),
		DeviceID:  strings.TrimSpace(req.DeviceID),
		PushToken: strings.TrimSpace(req.PushToken),
		Platform:  strings.TrimSpace(req.Platform),
		Category:  strings.TrimSpace(req.Category),
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, w.endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	if w.token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+w.token)
	}

	resp, err := w.client.Do(httpReq)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("push webhook returned HTTP %d", resp.StatusCode)
	}
	return nil
}
