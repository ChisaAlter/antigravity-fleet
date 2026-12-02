package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func BenchmarkReadJSONLEvents_Tail300_From3000(b *testing.B) {
	dir := b.TempDir()
	st, err := New(dir)
	if err != nil {
		b.Fatalf("store.New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "日志基准船长"})
	if err != nil {
		b.Fatalf("CreateCaptain failed: %v", err)
	}

	sessionsDir := filepath.Join(dir, sessionsDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		b.Fatalf("MkdirAll failed: %v", err)
	}
	var buf bytes.Buffer
	sampleBody := strings.Repeat("这是一个包含工具执行与代码输出的多行响应文本样本。", 12)
	for i := 1; i <= 3000; i++ {
		rec := EventRecord{
			Seq:   int64(i),
			ID:    fmt.Sprintf("evt_bench_%d", i),
			JamID: capJam.ID,
			Ts:    "2026-12-01T06:00:00Z",
			Type:  "assistant",
			Payload: map[string]any{
				"runId": fmt.Sprintf("run_%d", i),
				"text":  fmt.Sprintf("#%d %s", i, sampleBody),
			},
		}
		raw, err := json.Marshal(rec)
		if err != nil {
			b.Fatalf("json.Marshal failed: %v", err)
		}
		buf.Write(raw)
		buf.WriteByte('\n')
	}
	logPath := filepath.Join(sessionsDir, capJam.ID+".jsonl")
	if err := os.WriteFile(logPath, buf.Bytes(), 0o600); err != nil {
		b.Fatalf("WriteFile failed: %v", err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		evts, err := st.GetEvents(capJam.ID, 300)
		if err != nil {
			b.Fatalf("GetEvents failed: %v", err)
		}
		if len(evts) != 300 {
			b.Fatalf("expected 300 events, got %d", len(evts))
		}
	}
}
