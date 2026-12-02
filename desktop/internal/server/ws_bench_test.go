package server

import (
	"fmt"
	"testing"

	"agy-captain-desktop/internal/store"
)

func setupDeltaBenchServer(b *testing.B, captainScope string) (*Server, string, *wsClient) {
	b.Helper()
	st, err := store.New(b.TempDir())
	if err != nil {
		b.Fatalf("store.New failed: %v", err)
	}
	var targetCrewID string
	var targetCapID string
	for c := 0; c < 4; c++ {
		capJam, _, err := st.CreateCaptain(store.CreateCaptainParams{
			Alias: fmt.Sprintf("基准船长-%d", c),
		})
		if err != nil {
			b.Fatalf("CreateCaptain failed: %v", err)
		}
		for k := 0; k < 4; k++ {
			crewJam, _, err := st.CreateCrew(store.CreateCrewParams{
				CaptainID: capJam.ID,
				Title:     fmt.Sprintf("流式船员-%d-%d", c, k),
			})
			if err != nil {
				b.Fatalf("CreateCrew failed: %v", err)
			}
			if c == 3 && k == 3 {
				targetCapID = capJam.ID
				targetCrewID = crewJam.ID
			}
		}
	}

	cmds := make([]store.AcpCommand, 24)
	for i := range cmds {
		cmds[i] = store.AcpCommand{
			Name:        fmt.Sprintf("skill-%d", i),
			Description: "技能命令描述示例文本",
		}
	}
	opts := []store.ConfigOptionSnapshot{
		{
			ID:           "model",
			Name:         "Model",
			Category:     "model",
			CurrentValue: "gemini-4-neon-high",
			Options: []store.ConfigOptionChoice{
				{Value: "gemini-4-neon-high", Name: "Gemini 4 Neon High"},
				{Value: "gemini-4-hydrogen", Name: "Gemini 4 Hydrogen"},
				{Value: "claude-opus-5-5", Name: "Claude Opus 5.5"},
				{Value: "claude-sonnet-5-5", Name: "Claude Sonnet 5.5"},
			},
		},
		{
			ID:           "mode",
			Name:         "Mode",
			Category:     "mode",
			CurrentValue: "auto",
			Options: []store.ConfigOptionChoice{
				{Value: "auto", Name: "Auto"},
				{Value: "plan", Name: "Plan"},
			},
		},
	}
	st.UpdateJam(targetCrewID, func(j *store.Jam) {
		j.AvailableCommands = cmds
		j.ConfigOptions = opts
		j.ContextLedger = &store.ContextLedger{
			JamID:       targetCrewID,
			TotalTokens: 42000,
			Segments: map[string]store.ContextSegmentStats{
				"system":    {Tokens: 4000, Ratio: 0.1},
				"history":   {Tokens: 20000, Ratio: 0.48},
				"tools":     {Tokens: 12000, Ratio: 0.28},
				"assistant": {Tokens: 6000, Ratio: 0.14},
			},
		}
	})

	srv, err := New(Options{Store: st})
	if err != nil {
		b.Fatalf("server.New failed: %v", err)
	}

	scope := ""
	if captainScope != "" {
		scope = targetCapID
	}
	client := &wsClient{
		srv:           srv,
		connectionID:  "ws_bench",
		sendCh:        make(chan []byte, wsOutboundQueueCap),
		doneCh:        make(chan struct{}),
		authenticated: true,
		subscribed:    true,
		captainScope:  scope,
	}
	srv.mu.Lock()
	srv.clients[client] = struct{}{}
	srv.mu.Unlock()

	return srv, targetCrewID, client
}

func BenchmarkBroadcastDelta_Unscoped(b *testing.B) {
	srv, jamID, client := setupDeltaBenchServer(b, "")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.BroadcastDelta(jamID, "run_bench_1", "text", "增量输出内容片段", nil)
		select {
		case <-client.sendCh:
		default:
		}
	}
}

func BenchmarkBroadcastDelta_Scoped(b *testing.B) {
	srv, jamID, client := setupDeltaBenchServer(b, "scoped")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		srv.BroadcastDelta(jamID, "run_bench_1", "text", "增量输出内容片段", nil)
		select {
		case <-client.sendCh:
		default:
		}
	}
}
