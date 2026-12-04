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

func writeBenchEventsJSONL(b *testing.B, sessionsDir, jamID string, seqs []int64) {
	b.Helper()
	var buf bytes.Buffer
	sampleBody := strings.Repeat("这是一个包含工具执行与代码输出的多行响应文本样本。", 8)
	for _, seq := range seqs {
		rec := EventRecord{
			Seq:   seq,
			ID:    fmt.Sprintf("evt_bench_%d", seq),
			JamID: jamID,
			Ts:    "2026-12-01T06:00:00Z",
			Type:  "assistant",
			Payload: map[string]any{
				"runId": fmt.Sprintf("run_%d", seq),
				"text":  fmt.Sprintf("#%d %s", seq, sampleBody),
			},
		}
		raw, err := json.Marshal(rec)
		if err != nil {
			b.Fatalf("json.Marshal failed: %v", err)
		}
		buf.Write(raw)
		buf.WriteByte('\n')
	}
	logPath := filepath.Join(sessionsDir, jamID+".jsonl")
	if err := os.WriteFile(logPath, buf.Bytes(), 0o600); err != nil {
		b.Fatalf("WriteFile(%s) failed: %v", logPath, err)
	}
}

func BenchmarkGetEventsBefore_Page50_From3000(b *testing.B) {
	dir := b.TempDir()
	st, err := New(dir)
	if err != nil {
		b.Fatalf("store.New failed: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "分页基准船长"})
	if err != nil {
		b.Fatalf("CreateCaptain failed: %v", err)
	}

	sessionsDir := filepath.Join(dir, sessionsDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		b.Fatalf("MkdirAll failed: %v", err)
	}
	seqs := make([]int64, 3000)
	for i := range seqs {
		seqs[i] = int64(i + 1)
	}
	writeBenchEventsJSONL(b, sessionsDir, capJam.ID, seqs)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		filtered, hasMore, err := st.GetEventsBefore(capJam.ID, 2500, 50)
		if err != nil {
			b.Fatalf("GetEventsBefore failed: %v", err)
		}
		if len(filtered) != 50 || filtered[0].Seq != 2450 || filtered[len(filtered)-1].Seq != 2499 || !hasMore {
			b.Fatalf("unexpected filtered page: len=%d hasMore=%v", len(filtered), hasMore)
		}
	}
}

func BenchmarkEventsSince_Tail10_Across20Jams(b *testing.B) {
	dir := b.TempDir()
	st, err := New(dir)
	if err != nil {
		b.Fatalf("store.New failed: %v", err)
	}

	jamIDs := make([]string, 0, 20)
	for c := 0; c < 5; c++ {
		capJam, _, err := st.CreateCaptain(CreateCaptainParams{
			Alias: fmt.Sprintf("增量基准船长-%d", c),
		})
		if err != nil {
			b.Fatalf("CreateCaptain failed: %v", err)
		}
		jamIDs = append(jamIDs, capJam.ID)
		for k := 0; k < 3; k++ {
			crewJam, _, err := st.CreateCrew(CreateCrewParams{
				CaptainID: capJam.ID,
				Title:     fmt.Sprintf("增量基准船员-%d-%d", c, k),
			})
			if err != nil {
				b.Fatalf("CreateCrew failed: %v", err)
			}
			jamIDs = append(jamIDs, crewJam.ID)
		}
	}
	if len(jamIDs) != 20 {
		b.Fatalf("expected 20 jams, got %d", len(jamIDs))
	}

	sessionsDir := filepath.Join(dir, sessionsDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		b.Fatalf("MkdirAll failed: %v", err)
	}
	const perJam = 300
	const totalEvents = 20 * perJam
	perJamSeqs := make([][]int64, 20)
	for i := range perJamSeqs {
		perJamSeqs[i] = make([]int64, 0, perJam)
	}
	for seq := int64(1); seq <= totalEvents; seq++ {
		idx := int((seq - 1) % 20)
		perJamSeqs[idx] = append(perJamSeqs[idx], seq)
	}
	for idx, jid := range jamIDs {
		writeBenchEventsJSONL(b, sessionsDir, jid, perJamSeqs[idx])
	}

	st, err = New(dir)
	if err != nil {
		b.Fatalf("reopen store failed: %v", err)
	}
	maxSeq := int64(totalEvents)
	sinceSeq := maxSeq - 10
	if probe := st.EventsSince(sinceSeq, ""); len(probe) != 10 {
		b.Fatalf("probe EventsSince expected 10 events, got %d", len(probe))
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		evts := st.EventsSince(sinceSeq, "")
		if len(evts) != 10 || evts[0].Seq != sinceSeq+1 || evts[len(evts)-1].Seq != maxSeq {
			b.Fatalf("unexpected EventsSince result: len=%d", len(evts))
		}
	}
}

func setup30JamsStore(b *testing.B, withEvents bool) (*Store, string, string, string) {
	b.Helper()
	dir := b.TempDir()
	st, err := New(dir)
	if err != nil {
		b.Fatalf("store.New failed: %v", err)
	}

	jamIDs := make([]string, 0, 30)
	capIDs := make([]string, 0, 10)
	var firstJamTitle, firstJamStatus string

	for c := 0; c < 10; c++ {
		capJam, _, err := st.CreateCaptain(CreateCaptainParams{
			Alias: fmt.Sprintf("快照基准船长-%d", c),
		})
		if err != nil {
			b.Fatalf("CreateCaptain failed: %v", err)
		}
		if c == 0 {
			firstJamTitle = capJam.Title
			firstJamStatus = capJam.Status
		}
		capIDs = append(capIDs, capJam.ID)
		jamIDs = append(jamIDs, capJam.ID)
		for k := 0; k < 2; k++ {
			crewJam, _, err := st.CreateCrew(CreateCrewParams{
				CaptainID: capJam.ID,
				Title:     fmt.Sprintf("快照基准船员-%d-%d", c, k),
			})
			if err != nil {
				b.Fatalf("CreateCrew failed: %v", err)
			}
			jamIDs = append(jamIDs, crewJam.ID)
		}
	}

	for c, capID := range capIDs {
		for t := 0; t < 3; t++ {
			if _, err := st.CreateTask(CreateTaskParams{
				CaptainID: capID,
				Title:     fmt.Sprintf("基准任务-%d-%d", c, t),
				Status:    TaskStatusInProgress,
				Priority:  TaskPriorityNormal,
			}); err != nil {
				b.Fatalf("CreateTask failed: %v", err)
			}
		}
	}

	if withEvents {
		sessionsDir := filepath.Join(dir, sessionsDirName)
		if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
			b.Fatalf("MkdirAll failed: %v", err)
		}
		var nextSeq int64 = 1
		for _, jid := range jamIDs {
			seqs := make([]int64, 300)
			for i := range seqs {
				seqs[i] = nextSeq
				nextSeq++
			}
			writeBenchEventsJSONL(b, sessionsDir, jid, seqs)
		}
		st, err = New(dir)
		if err != nil {
			b.Fatalf("reopen store failed: %v", err)
		}
	}

	for c, capID := range capIDs {
		for a := 0; a < 3; a++ {
			if _, err := st.UpsertAsk(PendingAsk{
				JamID:     capID,
				CaptainID: capID,
				Kind:      AskKindClarify,
				Status:    AskStatusLive,
				Title:     fmt.Sprintf("基准问询-%d-%d", c, a),
			}); err != nil {
				b.Fatalf("UpsertAsk failed: %v", err)
			}
		}
	}

	return st, jamIDs[0], firstJamTitle, firstJamStatus
}

func BenchmarkSnapshotWithOptions_30Jams(b *testing.B) {
	st, _, _, _ := setup30JamsStore(b, true)

	probe := st.Snapshot()
	if len(probe.Jams) != 30 || len(probe.Captains) != 10 || len(probe.Tasks) != 30 || len(probe.Asks) != 30 || len(probe.EventsByJam) != 30 {
		b.Fatalf("unexpected probe snapshot counts: jams=%d caps=%d tasks=%d asks=%d evtJams=%d",
			len(probe.Jams), len(probe.Captains), len(probe.Tasks), len(probe.Asks), len(probe.EventsByJam))
	}
	for jid, evts := range probe.EventsByJam {
		if len(evts) != 300 {
			b.Fatalf("jam %s expected 300 events in probe, got %d", jid, len(evts))
		}
	}

	b.Run("WithEvents", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			snap := st.SnapshotWithOptions(SnapshotOptions{OmitEvents: false, EventLimit: 300})
			if snap.EventsOmitted || len(snap.Jams) != 30 || len(snap.Captains) != 10 ||
				len(snap.Tasks) != 30 || len(snap.Asks) != 30 || len(snap.EventsByJam) != 30 {
				b.Fatalf("unexpected WithEvents snapshot: omitted=%v jams=%d evtJams=%d",
					snap.EventsOmitted, len(snap.Jams), len(snap.EventsByJam))
			}
		}
	})

	b.Run("OmitEvents", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			snap := st.SnapshotWithOptions(SnapshotOptions{OmitEvents: true})
			if !snap.EventsOmitted || len(snap.Jams) != 30 || len(snap.Captains) != 10 ||
				len(snap.Tasks) != 30 || len(snap.Asks) != 30 || len(snap.EventsByJam) != 0 {
				b.Fatalf("unexpected OmitEvents snapshot: omitted=%v jams=%d evtJams=%d",
					snap.EventsOmitted, len(snap.Jams), len(snap.EventsByJam))
			}
		}
	})
}

func BenchmarkUpdateJam_NoOp(b *testing.B) {
	st, targetID, wantTitle, wantStatus := setup30JamsStore(b, false)
	if _, ok := st.GetJam(targetID); !ok {
		b.Fatalf("target jam %s missing", targetID)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		got, ok := st.UpdateJam(targetID, func(j *Jam) {
			j.Title = wantTitle
			j.Status = wantStatus
		})
		if !ok {
			b.Fatalf("UpdateJam returned ok=false")
		}
		if err := st.LastSaveError(); err != nil {
			b.Fatalf("LastSaveError non-nil: %v", err)
		}
		if got.ID != targetID || got.Title != wantTitle || got.Status != wantStatus {
			b.Fatalf("unexpected jam state after UpdateJam: %+v", got)
		}
	}
}
