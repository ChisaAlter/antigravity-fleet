package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"agy-captain-desktop/internal/dshrpc"
)

func probeRequestID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return "hostprobe-" + hex.EncodeToString(b[:])
}

func clipLog(text string, max int) string {
	compact := strings.Join(strings.Fields(text), " ")
	if len(compact) <= max {
		return compact
	}
	return compact[:max-1] + "…"
}

type wireContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func joinTextBlocks(blocks []wireContentBlock) string {
	parts := make([]string, 0, len(blocks))
	for _, block := range blocks {
		if block.Type == "text" && block.Text != "" {
			parts = append(parts, block.Text)
		}
	}
	return strings.Join(parts, "\n")
}

func assistantMessageText(data json.RawMessage) string {
	var payload struct {
		Message struct {
			Content []wireContentBlock `json:"content"`
		} `json:"message"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(joinTextBlocks(payload.Message.Content))
}

func directMessageText(data json.RawMessage) string {
	var payload struct {
		Content []wireContentBlock `json:"content"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return ""
	}
	return strings.TrimSpace(joinTextBlocks(payload.Content))
}

func latestAssistantText(records []dshrpc.SessionHistoryRecord) string {
	for _, record := range records {
		if record.Type != "event" || record.Event.Type != "assistant/message" {
			continue
		}
		if text := assistantMessageText(record.Event.Data); text != "" {
			return text
		}
	}
	return ""
}

// probeModelLoop proves the credential/model route with one deliberately tiny
// real model round trip. It prints only the controlled prompt's answer, never
// credential material.
func probeModelLoop(client *dshrpc.Client, sessionID string) error {
	if sessionID == "" {
		return fmt.Errorf("model probe requires a created session")
	}
	catalogCtx, catalogCancel := context.WithTimeout(context.Background(), 20*time.Second)
	catalog, err := client.SessionModelCatalog(catalogCtx)
	catalogCancel()
	if err != nil {
		return fmt.Errorf("rpc session/modelCatalog failed: %w", err)
	}
	magpieModels := 0
	for _, group := range catalog.Groups {
		if group.ID == "magpie" {
			magpieModels = len(group.Models)
		}
	}
	fmt.Printf("hostprobe: rpc session/modelCatalog ok default=%s/%s routable=%d magpie_models=%d failures=%d\n",
		catalog.Default.Provider, catalog.Default.Model, len(catalog.RoutableProviders), magpieModels, len(catalog.Failures))

	promptCtx, promptCancel := context.WithTimeout(context.Background(), 20*time.Second)
	err = client.PromptSession(promptCtx, dshrpc.SessionPromptRequest{
		RequestID: probeRequestID(),
		SessionID: sessionID,
		Mode:      "queue",
		Content: []dshrpc.PromptContentPart{{
			Type: "text",
			Text: "Reply with exactly: ok",
		}},
	})
	promptCancel()
	if err != nil {
		return fmt.Errorf("rpc session/prompt model probe failed: %w", err)
	}
	fmt.Printf("hostprobe: rpc session/prompt accepted model_probe=true\n")

	waitCtx, waitCancel := context.WithTimeout(context.Background(), 75*time.Second)
	wait, err := client.WaitSession(waitCtx, dshrpc.SessionWaitRequest{
		SessionID:   sessionID,
		TimeoutMs:   60000,
		MaxMessages: 20,
	})
	waitCancel()
	if err != nil {
		return fmt.Errorf("rpc session/wait model probe failed: %w", err)
	}
	if wait.Reason != "idle" {
		return fmt.Errorf("model probe wait reason=%s, want idle", wait.Reason)
	}
	answer := latestAssistantText(wait.Output.Records)
	if answer == "" {
		return fmt.Errorf("model probe reached idle without assistant text")
	}
	fmt.Printf("hostprobe: model probe ok session_id=%s wait_reason=%s assistant_text=%q\n",
		sessionID, wait.Reason, clipLog(answer, 160))
	return nil
}
