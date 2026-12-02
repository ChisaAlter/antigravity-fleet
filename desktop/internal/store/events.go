package store

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const sessionsDirName = "sessions"

func (s *Store) sessionsDir() string {
	return filepath.Join(s.dataDir, sessionsDirName)
}

func (s *Store) sessionFilePath(jamID string) (string, error) {
	cleanID, err := validateSafeID(jamID, "jamID")
	if err != nil {
		return "", err
	}
	dir := s.sessionsDir()
	target := filepath.Join(dir, cleanID+".jsonl")
	rel, err := filepath.Rel(dir, target)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", fmt.Errorf("invalid jamID path: %q", jamID)
	}
	return target, nil
}

// AppendEvent appends a single EventRecord to sessions/<jamId>.jsonl without rewriting state.json.
func (s *Store) AppendEvent(jamID, eventType string, payload any) (EventRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if strings.TrimSpace(eventType) == "" {
		return EventRecord{}, errors.New("eventType cannot be empty")
	}
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return EventRecord{}, err
	}
	if err := os.MkdirAll(s.sessionsDir(), 0o755); err != nil {
		return EventRecord{}, fmt.Errorf("ensure sessions dir: %w", err)
	}

	s.state.LatestSeq++
	now := nowISO()
	rec := EventRecord{
		Seq:     s.state.LatestSeq,
		ID:      newPrefixedID("evt"),
		JamID:   strings.TrimSpace(jamID),
		Ts:      now,
		Type:    strings.TrimSpace(eventType),
		Payload: payload,
	}

	line, err := json.Marshal(rec)
	if err != nil {
		s.state.LatestSeq--
		return EventRecord{}, fmt.Errorf("marshal event: %w", err)
	}
	line = append(line, '\n')

	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		s.state.LatestSeq--
		return EventRecord{}, fmt.Errorf("open session log %s: %w", path, err)
	}
	_, writeErr := f.Write(line)
	var syncErr error
	if writeErr == nil {
		syncErr = f.Sync()
	}
	closeErr := f.Close()
	if writeErr != nil {
		s.state.LatestSeq--
		return EventRecord{}, fmt.Errorf("append session log %s: %w", path, writeErr)
	}
	if syncErr != nil {
		return EventRecord{}, fmt.Errorf("sync session log %s: %w", path, syncErr)
	}
	if closeErr != nil {
		return EventRecord{}, fmt.Errorf("close session log %s: %w", path, closeErr)
	}

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == rec.JamID {
			s.state.Jams[i].UpdatedAt = now
			break
		}
	}

	return rec, nil
}

// GetEvents reads up to `limit` most recent events for jamID from sessions/<jamId>.jsonl
// (returns all events when limit <= 0). Missing session files yield an empty non-nil slice.
func (s *Store) GetEvents(jamID string, limit int) ([]EventRecord, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.readEventsLocked(jamID, limit)
}

// ListEvents is a convenience wrapper over GetEvents returning an empty slice on error.
func (s *Store) ListEvents(jamID string, limit int) []EventRecord {
	evts, err := s.GetEvents(jamID, limit)
	if err != nil || evts == nil {
		return []EventRecord{}
	}
	return evts
}

// DeleteEvents removes sessions/<jamId>.jsonl if it exists.
func (s *Store) DeleteEvents(jamID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deleteEventsLocked(jamID)
}

func (s *Store) deleteEventsLocked(jamID string) error {
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("delete session log %s: %w", path, err)
	}
	return nil
}

// EventsSince returns events with Seq > sinceSeq ordered ascending by Seq,
// optionally filtered to jams belonging to captainID.
func (s *Store) EventsSince(sinceSeq int64, captainID string) []EventRecord {
	s.mu.RLock()
	defer s.mu.RUnlock()

	filterCap := strings.TrimSpace(captainID)
	jamIDs := make([]string, 0, len(s.state.Jams))
	for _, j := range s.state.Jams {
		if filterCap != "" && j.ID != filterCap && j.CaptainID != filterCap {
			continue
		}
		jamIDs = append(jamIDs, j.ID)
	}

	out := []EventRecord{}
	for _, jid := range jamIDs {
		evts, err := s.readEventsLocked(jid, 0)
		if err != nil {
			continue
		}
		for _, ev := range evts {
			if ev.Seq > sinceSeq {
				out = append(out, ev)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Seq < out[j].Seq
	})
	return out
}

func (s *Store) readEventsLocked(jamID string, limit int) ([]EventRecord, error) {
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return nil, err
	}
	return readJSONLEvents(path, limit)
}

const (
	jsonlTailThresholdBytes = 64 * 1024
	jsonlTailMaxChunkBytes  = 4 * 1024 * 1024
)

func readJSONLEvents(path string, limit int) ([]EventRecord, error) {
	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []EventRecord{}, nil
		}
		return nil, fmt.Errorf("open session log %s: %w", path, err)
	}
	defer f.Close()

	if limit > 0 {
		if stat, statErr := f.Stat(); statErr == nil && stat.Size() > jsonlTailThresholdBytes {
			return readJSONLEventsTail(f, stat.Size(), limit)
		}
	}

	out := []EventRecord{}
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var rec EventRecord
			if err := json.Unmarshal(trimmed, &rec); err == nil {
				out = append(out, rec)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return nil, fmt.Errorf("read session log %s: %w", path, readErr)
		}
	}

	if limit > 0 && len(out) > limit {
		trimmed := make([]EventRecord, limit)
		copy(trimmed, out[len(out)-limit:])
		return trimmed, nil
	}
	return out, nil
}

func readJSONLEventsTail(f *os.File, fileSize int64, limit int) ([]EventRecord, error) {
	chunkSize := int64(jsonlTailThresholdBytes)
	offset := fileSize
	var carry []byte
	revOut := make([]EventRecord, 0, limit)

	parseCompleteBlock := func(block []byte) bool {
		end := len(block)
		for end > 0 {
			nl := bytes.LastIndexByte(block[:end], '\n')
			var rawLine []byte
			if nl >= 0 {
				rawLine = block[nl+1 : end]
				end = nl
			} else {
				rawLine = block[:end]
				end = 0
			}
			trimmed := bytes.TrimSpace(rawLine)
			if len(trimmed) == 0 {
				continue
			}
			var rec EventRecord
			if err := json.Unmarshal(trimmed, &rec); err == nil {
				revOut = append(revOut, rec)
				if len(revOut) >= limit {
					return true
				}
			}
		}
		return false
	}

	for offset > 0 && len(revOut) < limit {
		readSize := chunkSize
		if readSize > offset {
			readSize = offset
		}
		readStart := offset - readSize
		buf := make([]byte, int(readSize)+len(carry))
		n, err := f.ReadAt(buf[:readSize], readStart)
		if err != nil && !errors.Is(err, io.EOF) {
			return nil, fmt.Errorf("read session log tail: %w", err)
		}
		if n == 0 {
			break
		}
		if n < int(readSize) {
			copy(buf[n:], carry)
			buf = buf[:n+len(carry)]
		} else if len(carry) > 0 {
			copy(buf[readSize:], carry)
		}

		offset = readStart
		if offset == 0 {
			parseCompleteBlock(buf)
			carry = nil
			break
		}

		firstNL := bytes.IndexByte(buf, '\n')
		if firstNL < 0 {
			carry = buf
			if chunkSize < jsonlTailMaxChunkBytes {
				chunkSize *= 2
			}
			continue
		}

		complete := buf[firstNL+1:]
		carry = append([]byte(nil), buf[:firstNL]...)
		if parseCompleteBlock(complete) {
			break
		}
		if chunkSize < jsonlTailMaxChunkBytes {
			chunkSize *= 2
		}
	}

	if len(revOut) < limit && len(carry) > 0 {
		parseCompleteBlock(carry)
	}

	for i, j := 0, len(revOut)-1; i < j; i, j = i+1, j-1 {
		revOut[i], revOut[j] = revOut[j], revOut[i]
	}
	return revOut, nil
}

// scanMaxSessionSeq scans sessions/*.jsonl so LatestSeq remains monotonically increasing
// across restarts even though AppendEvent never rewrites state.json.
func (s *Store) scanMaxSessionSeqLocked() int64 {
	entries, err := os.ReadDir(s.sessionsDir())
	if err != nil {
		return 0
	}
	var maxSeq int64
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".jsonl") {
			continue
		}
		fullPath := filepath.Join(s.sessionsDir(), entry.Name())
		evts, err := readJSONLEvents(fullPath, 0)
		if err != nil {
			continue
		}
		for _, ev := range evts {
			if ev.Seq > maxSeq {
				maxSeq = ev.Seq
			}
		}
	}
	return maxSeq
}
