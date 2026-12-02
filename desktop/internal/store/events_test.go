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
