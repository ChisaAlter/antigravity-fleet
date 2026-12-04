package store

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestReadJSONLEventsTailEdgeCases(t *testing.T) {
	writeRawLines := func(t *testing.T, lines []string, sep string, trailing bool) string {
		t.Helper()
		p := filepath.Join(t.TempDir(), "session.jsonl")
		body := strings.Join(lines, sep)
		if trailing && len(lines) > 0 {
			body += sep
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
		return p
	}

	makeLine := func(seq int64, text string) string {
		rec := EventRecord{
			Seq:     seq,
			ID:      fmt.Sprintf("evt_%d", seq),
			JamID:   "jam_tail_test",
			Ts:      "2026-12-01T00:00:00Z",
			Type:    "assistant",
			Payload: map[string]any{"text": text},
		}
		raw, err := json.Marshal(rec)
		if err != nil {
			t.Fatalf("json.Marshal: %v", err)
		}
		return string(raw)
	}

	t.Run("large_crlf_no_trailing_newline_corrupt_and_blank_lines", func(t *testing.T) {
		var lines []string
		pad := strings.Repeat("payload-segment-", 24)
		for i := int64(1); i <= 420; i++ {
			lines = append(lines, makeLine(i, fmt.Sprintf("msg-%d-%s", i, pad)))
			if i%50 == 0 {
				lines = append(lines, "   ", "{corrupt-json-line")
			}
		}
		p := writeRawLines(t, lines, "\r\n", false)
		st, _ := os.Stat(p)
		if st.Size() <= jsonlTailThresholdBytes {
			t.Fatalf("expected file > %d bytes to exercise tail path, got %d", jsonlTailThresholdBytes, st.Size())
		}

		full, err := readJSONLEvents(p, 0)
		if err != nil {
			t.Fatalf("full read failed: %v", err)
		}
		if len(full) != 420 {
			t.Fatalf("expected 420 valid records, got %d", len(full))
		}

		for _, limit := range []int{1, 7, 150, 420, 600} {
			got, err := readJSONLEvents(p, limit)
			if err != nil {
				t.Fatalf("tail read limit=%d failed: %v", limit, err)
			}
			wantCount := limit
			if wantCount > len(full) {
				wantCount = len(full)
			}
			if len(got) != wantCount {
				t.Fatalf("limit=%d: want %d records, got %d", limit, wantCount, len(got))
			}
			wantSlice := full[len(full)-wantCount:]
			for idx := range wantSlice {
				if got[idx].Seq != wantSlice[idx].Seq || got[idx].ID != wantSlice[idx].ID {
					t.Fatalf("limit=%d index=%d mismatch: want seq=%d got seq=%d", limit, idx, wantSlice[idx].Seq, got[idx].Seq)
				}
			}
		}
	})

	t.Run("oversized_line_exceeding_initial_chunk", func(t *testing.T) {
		var lines []string
		for i := int64(1); i <= 10; i++ {
			lines = append(lines, makeLine(i, fmt.Sprintf("small-%d", i)))
		}
		hugeText := strings.Repeat("A", 96*1024)
		lines = append(lines, makeLine(11, hugeText))
		lines = append(lines, makeLine(12, "after-huge"))
		p := writeRawLines(t, lines, "\n", true)

		got, err := readJSONLEvents(p, 3)
		if err != nil {
			t.Fatalf("tail read with huge line failed: %v", err)
		}
		if len(got) != 3 || got[0].Seq != 10 || got[1].Seq != 11 || got[2].Seq != 12 {
			t.Fatalf("unexpected seqs from tail read: %+v", got)
		}
		var body bytes.Buffer
		rawPayload, _ := json.Marshal(got[1].Payload)
		body.Write(rawPayload)
		if !bytes.Contains(body.Bytes(), []byte(hugeText)) {
			t.Fatalf("expected huge line payload intact")
		}
	})
}

func TestHalfCorruptJSONLHandling(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "损坏日志船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	_ = st.Close()

	sessionsDir := filepath.Join(dir, sessionsDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	pad := strings.Repeat("segment-", 32)
	var buf bytes.Buffer
	for seq := int64(1); seq <= 350; seq++ {
		if seq == 120 || seq == 345 {
			buf.WriteString(`{"seq":` + fmt.Sprintf("%d", seq) + `,"id":"half-written` + "\n")
			buf.WriteString("{}\n")
			continue
		}
		raw, err := json.Marshal(EventRecord{
			Seq:     seq,
			ID:      fmt.Sprintf("evt_%d", seq),
			JamID:   capJam.ID,
			Ts:      "2026-12-04T00:00:00Z",
			Type:    "assistant",
			Payload: map[string]any{"text": fmt.Sprintf("msg-%d-%s", seq, pad)},
		})
		if err != nil {
			t.Fatalf("Marshal: %v", err)
		}
		buf.Write(raw)
		buf.WriteByte('\n')
	}
	// Append trailing empty object and truncated half-line with no trailing newline.
	buf.WriteString("{}\n")
	buf.WriteString(`{"seq":999,"id":"evt_partial","jamId":"` + capJam.ID + `","payload":{"text":"cut`)

	logPath := filepath.Join(sessionsDir, capJam.ID+".jsonl")
	if err := os.WriteFile(logPath, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	reloaded, err := New(dir)
	if err != nil {
		t.Fatalf("reloaded New: %v", err)
	}
	t.Cleanup(func() { _ = reloaded.Close() })

	if reloaded.LatestSeq() != 350 {
		t.Fatalf("expected scanMaxSessionSeqLocked to skip trailing corrupt/empty lines and recover LatestSeq=350, got %d", reloaded.LatestSeq())
	}

	tail, err := reloaded.GetEvents(capJam.ID, 5)
	if err != nil || len(tail) != 5 {
		t.Fatalf("GetEvents tail failed: len=%d err=%v", len(tail), err)
	}
	if tail[0].Seq != 346 || tail[4].Seq != 350 {
		t.Fatalf("unexpected tail seqs around corrupt line: %+v", tail)
	}

	page, hasMore, err := reloaded.GetEventsBefore(capJam.ID, 125, 5)
	if err != nil || !hasMore || len(page) != 5 {
		t.Fatalf("GetEventsBefore across corrupt line failed: len=%d hasMore=%v err=%v", len(page), hasMore, err)
	}
	wantSeqs := []int64{119, 121, 122, 123, 124}
	for i, w := range wantSeqs {
		if page[i].Seq != w {
			t.Fatalf("page[%d].Seq = %d, want %d", i, page[i].Seq, w)
		}
	}

	since := reloaded.EventsSince(343, "")
	if len(since) != 6 || since[0].Seq != 344 || since[5].Seq != 350 {
		t.Fatalf("EventsSince around corrupt/empty tail failed: got len=%d (%+v)", len(since), since)
	}
}

func TestGetEventsBeforePaginationBoundaries(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "分页边界船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}
	emptyJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "空日志船长"})
	if err != nil {
		t.Fatalf("CreateCaptain empty: %v", err)
	}

	// 1. Invalid jamID and missing file.
	if _, _, err := st.GetEventsBefore("../bad", 10, 5); err == nil {
		t.Fatalf("expected invalid jamID error")
	}
	missing, hasMore, err := st.GetEventsBefore(emptyJam.ID, 100, 10)
	if err != nil || hasMore || len(missing) != 0 {
		t.Fatalf("expected empty non-error on missing file, got len=%d hasMore=%v err=%v", len(missing), hasMore, err)
	}

	// 2. Small log (100 gapped events: 10, 20, ..., 1000) fits completely in tail cache.
	sessionsDir := filepath.Join(dir, sessionsDirName)
	if err := os.MkdirAll(sessionsDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	var smallBuf bytes.Buffer
	for i := 1; i <= 100; i++ {
		raw, _ := json.Marshal(EventRecord{
			Seq:     int64(i * 10),
			ID:      fmt.Sprintf("evt_s_%d", i),
			JamID:   emptyJam.ID,
			Ts:      "2026-12-04T00:00:00Z",
			Type:    "assistant",
			Payload: map[string]any{"idx": i},
		})
		smallBuf.Write(raw)
		smallBuf.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(sessionsDir, emptyJam.ID+".jsonl"), smallBuf.Bytes(), 0o600); err != nil {
		t.Fatalf("WriteFile small: %v", err)
	}

	// Warm cache via beforeSeq <= 0.
	got, hasMore, err := st.GetEventsBefore(emptyJam.ID, 0, 50)
	if err != nil || !hasMore || len(got) != 50 || got[0].Seq != 510 || got[49].Seq != 1000 {
		t.Fatalf("beforeSeq=0 limit=50 mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Exact boundary: beforeSeq=520 has 51 earlier events (10..510) -> hasMore=true.
	got, hasMore, err = st.GetEventsBefore(emptyJam.ID, 520, 50)
	if err != nil || !hasMore || len(got) != 50 || got[0].Seq != 20 || got[49].Seq != 510 {
		t.Fatalf("beforeSeq=520 limit=50 mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Exact boundary: beforeSeq=510 has 50 earlier events (10..500) -> hasMore=false.
	got, hasMore, err = st.GetEventsBefore(emptyJam.ID, 510, 50)
	if err != nil || hasMore || len(got) != 50 || got[0].Seq != 10 || got[49].Seq != 500 {
		t.Fatalf("beforeSeq=510 limit=50 mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Earliest boundary: beforeSeq=10 -> 0 events, hasMore=false.
	got, hasMore, err = st.GetEventsBefore(emptyJam.ID, 10, 50)
	if err != nil || hasMore || len(got) != 0 {
		t.Fatalf("beforeSeq=10 limit=50 mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}

	// 3. Large log (650 events > 64KB & > 300 cache) exercises both cache hits and backward disk chunk scan.
	pad := strings.Repeat("x", 300)
	var largeBuf bytes.Buffer
	for seq := int64(1); seq <= 650; seq++ {
		text := fmt.Sprintf("large-%d-%s", seq, pad)
		if seq == 220 {
			text = strings.Repeat("H", 96*1024)
		}
		raw, _ := json.Marshal(EventRecord{
			Seq:     seq,
			ID:      fmt.Sprintf("evt_l_%d", seq),
			JamID:   capJam.ID,
			Ts:      "2026-12-04T00:00:00Z",
			Type:    "assistant",
			Payload: map[string]any{"text": text},
		})
		largeBuf.Write(raw)
		largeBuf.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(sessionsDir, capJam.ID+".jsonl"), largeBuf.Bytes(), 0o600); err != nil {
		t.Fatalf("WriteFile large: %v", err)
	}

	// Tail page (cache miss -> warms 300 tail cache: 351..650, complete=false).
	got, hasMore, err = st.GetEventsBefore(capJam.ID, 0, 50)
	if err != nil || !hasMore || len(got) != 50 || got[0].Seq != 601 || got[49].Seq != 650 {
		t.Fatalf("large tail mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Inside cache range (351..650).
	got, hasMore, err = st.GetEventsBefore(capJam.ID, 601, 50)
	if err != nil || !hasMore || len(got) != 50 || got[0].Seq != 551 || got[49].Seq != 600 {
		t.Fatalf("large cache hit mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Exact cache floor boundary: 351..650 -> beforeSeq=651 limit=300 has 300 in cache and !complete -> hasMore=true.
	got, hasMore, err = st.GetEventsBefore(capJam.ID, 651, 300)
	if err != nil || !hasMore || len(got) != 300 || got[0].Seq != 351 || got[299].Seq != 650 {
		t.Fatalf("large exact cache floor mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Across cache floor & oversized line (cache miss -> backward chunk scan).
	got, hasMore, err = st.GetEventsBefore(capJam.ID, 250, 50)
	if err != nil || !hasMore || len(got) != 50 || got[0].Seq != 200 || got[49].Seq != 249 {
		t.Fatalf("large backward scan mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
	// Exact start of large file (50 events < 51 -> hasMore=false).
	got, hasMore, err = st.GetEventsBefore(capJam.ID, 51, 50)
	if err != nil || hasMore || len(got) != 50 || got[0].Seq != 1 || got[49].Seq != 50 {
		t.Fatalf("large start boundary mismatch: len=%d hasMore=%v err=%v", len(got), hasMore, err)
	}
}

func TestConcurrentReadWriteDeleteSameJamAndHandlePool(t *testing.T) {
	dir := t.TempDir()
	st, err := New(dir)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	defer func() { _ = st.Close() }()

	capJam, _, err := st.CreateCaptain(CreateCaptainParams{Alias: "并发读写删船长"})
	if err != nil {
		t.Fatalf("CreateCaptain: %v", err)
	}

	// 1. Concurrent read/write/snapshot/delete on the same Jam without Windows sharing violations.
	var wg sync.WaitGroup
	errCh := make(chan error, 64)

	for w := 0; w < 2; w++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := st.AppendEvent(capJam.ID, "message", map[string]any{"w": worker, "i": i}); err != nil {
					errCh <- fmt.Errorf("AppendEvent: %w", err)
					return
				}
			}
		}(w)
	}
	for r := 0; r < 3; r++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 15; i++ {
				if _, err := st.GetEvents(capJam.ID, 20); err != nil {
					errCh <- fmt.Errorf("GetEvents: %w", err)
					return
				}
				if _, _, err := st.GetEventsBefore(capJam.ID, 0, 10); err != nil {
					errCh <- fmt.Errorf("GetEventsBefore: %w", err)
					return
				}
				_ = st.EventsSince(0, capJam.ID)
				_ = st.SnapshotWithOptions(SnapshotOptions{EventLimit: 10})
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 4; i++ {
			if err := st.DeleteEvents(capJam.ID); err != nil {
				errCh <- fmt.Errorf("DeleteEvents: %w", err)
				return
			}
		}
	}()
	wg.Wait()
	close(errCh)
	for e := range errCh {
		t.Fatal(e)
	}

	// 2. Append across 40 jams and verify DeleteEvents, DeleteJam, and Close leave zero Windows handle locks.
	jamIDs := make([]string, 0, 40)
	for i := 0; i < 40; i++ {
		j, _, err := st.CreateCaptain(CreateCaptainParams{Alias: fmt.Sprintf("无锁船长-%d", i)})
		if err != nil {
			t.Fatalf("CreateCaptain %d: %v", i, err)
		}
		jamIDs = append(jamIDs, j.ID)
		if _, err := st.AppendEvent(j.ID, "message", map[string]any{"idx": i}); err != nil {
			t.Fatalf("AppendEvent %d: %v", i, err)
		}
	}
	if err := st.DeleteEvents(jamIDs[39]); err != nil {
		t.Fatalf("DeleteEvents jam: %v", err)
	}
	if _, err := st.AppendEvent(jamIDs[39], "message", map[string]any{"recreated": true}); err != nil {
		t.Fatalf("AppendEvent after DeleteEvents: %v", err)
	}
	if deleted, err := st.DeleteJam(jamIDs[38]); err != nil || !deleted {
		t.Fatalf("DeleteJam jam: deleted=%v err=%v", deleted, err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	for _, jid := range jamIDs[:38] {
		logPath := filepath.Join(dir, sessionsDirName, jid+".jsonl")
		if err := os.Remove(logPath); err != nil {
			t.Fatalf("expected no open handle blocking os.Remove for %s: %v", jid, err)
		}
	}
}
