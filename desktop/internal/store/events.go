package store

import (
	"bufio"
	"bytes"
	"container/list"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
)

const (
	sessionsDirName          = "sessions"
	jsonlTailThresholdBytes  = 64 * 1024
	jsonlTailMaxChunkBytes   = 4 * 1024 * 1024
	jsonlSmallTailChunkBytes = 4 * 1024
	eventTailCacheMaxJams    = 64
	eventTailCacheMaxEvents  = 300
)

type eventTailCacheEntry struct {
	jamID    string
	events   []EventRecord
	complete bool
}

var jsonlTailBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, jsonlTailThresholdBytes)
		return &b
	},
}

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

func (s *Store) sessionFileLock(jamID string) *sync.Mutex {
	key := strings.TrimSpace(jamID)
	s.sessionLocksMu.Lock()
	defer s.sessionLocksMu.Unlock()
	if s.sessionLocks == nil {
		s.sessionLocks = make(map[string]*sync.Mutex)
	}
	mu, ok := s.sessionLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		s.sessionLocks[key] = mu
	}
	return mu
}

func cloneEventSlice(in []EventRecord) []EventRecord {
	if len(in) == 0 {
		return []EventRecord{}
	}
	out := make([]EventRecord, len(in))
	copy(out, in)
	return out
}

func isValidEventRecord(rec EventRecord) bool {
	return rec.Seq != 0 || rec.Type != "" || rec.JamID != ""
}

func (s *Store) ensureEventCacheLocked() {
	if s.eventCacheList == nil {
		s.eventCacheList = list.New()
	}
	if s.eventCacheMap == nil {
		s.eventCacheMap = make(map[string]*list.Element)
	}
}

func (s *Store) cacheGetTail(jamID string, limit int) ([]EventRecord, bool) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	if s.eventCacheMap == nil {
		return nil, false
	}
	elem, ok := s.eventCacheMap[jamID]
	if !ok {
		return nil, false
	}
	s.eventCacheList.MoveToFront(elem)
	entry := elem.Value.(*eventTailCacheEntry)
	if limit <= 0 {
		if !entry.complete {
			return nil, false
		}
		return cloneEventSlice(entry.events), true
	}
	if len(entry.events) >= limit || entry.complete {
		start := 0
		if len(entry.events) > limit {
			start = len(entry.events) - limit
		}
		return cloneEventSlice(entry.events[start:]), true
	}
	return nil, false
}

func (s *Store) cacheGetBefore(jamID string, beforeSeq int64, limit int) ([]EventRecord, bool, bool) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	if s.eventCacheMap == nil {
		return nil, false, false
	}
	elem, ok := s.eventCacheMap[jamID]
	if !ok {
		return nil, false, false
	}
	s.eventCacheList.MoveToFront(elem)
	entry := elem.Value.(*eventTailCacheEntry)

	if beforeSeq <= 0 {
		if limit <= 0 {
			if !entry.complete {
				return nil, false, false
			}
			return cloneEventSlice(entry.events), false, true
		}
		n := len(entry.events)
		if n > limit {
			return cloneEventSlice(entry.events[n-limit:]), true, true
		}
		if n == limit {
			return cloneEventSlice(entry.events), !entry.complete, true
		}
		if entry.complete {
			return cloneEventSlice(entry.events), false, true
		}
		return nil, false, false
	}

	idx := sort.Search(len(entry.events), func(i int) bool {
		return entry.events[i].Seq >= beforeSeq
	})
	if limit <= 0 {
		if !entry.complete {
			return nil, false, false
		}
		return cloneEventSlice(entry.events[:idx]), false, true
	}
	if idx > limit {
		return cloneEventSlice(entry.events[idx-limit : idx]), true, true
	}
	if entry.complete {
		return cloneEventSlice(entry.events[:idx]), false, true
	}
	if idx == limit && len(entry.events) > 0 && entry.events[0].Seq < beforeSeq {
		return cloneEventSlice(entry.events[:idx]), true, true
	}
	return nil, false, false
}

func (s *Store) cacheGetSince(jamID string, sinceSeq, maxSeq int64) ([]EventRecord, bool) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	if s.eventCacheMap == nil {
		return nil, false
	}
	elem, ok := s.eventCacheMap[jamID]
	if !ok {
		return nil, false
	}
	s.eventCacheList.MoveToFront(elem)
	entry := elem.Value.(*eventTailCacheEntry)
	if !entry.complete && (len(entry.events) == 0 || entry.events[0].Seq > sinceSeq) {
		return nil, false
	}
	start := sort.Search(len(entry.events), func(i int) bool {
		return entry.events[i].Seq > sinceSeq
	})
	if start >= len(entry.events) {
		return nil, true
	}
	end := len(entry.events)
	if maxSeq >= 0 {
		end = start + sort.Search(len(entry.events)-start, func(i int) bool {
			return entry.events[start+i].Seq > maxSeq
		})
	}
	if end <= start {
		return nil, true
	}
	return cloneEventSlice(entry.events[start:end]), true
}

func (s *Store) cachePutTail(jamID string, events []EventRecord, complete bool) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	s.ensureEventCacheLocked()

	if len(events) > eventTailCacheMaxEvents {
		events = events[len(events)-eventTailCacheMaxEvents:]
		complete = false
	}
	cp := cloneEventSlice(events)

	if elem, ok := s.eventCacheMap[jamID]; ok {
		entry := elem.Value.(*eventTailCacheEntry)
		entry.events = cp
		entry.complete = complete
		s.eventCacheList.MoveToFront(elem)
		return
	}

	entry := &eventTailCacheEntry{
		jamID:    jamID,
		events:   cp,
		complete: complete,
	}
	elem := s.eventCacheList.PushFront(entry)
	s.eventCacheMap[jamID] = elem

	for s.eventCacheList.Len() > eventTailCacheMaxJams {
		back := s.eventCacheList.Back()
		if back == nil {
			break
		}
		evicted := s.eventCacheList.Remove(back).(*eventTailCacheEntry)
		delete(s.eventCacheMap, evicted.jamID)
	}
}

func (s *Store) cacheAppend(jamID string, rec EventRecord, seedIfNew bool) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	s.ensureEventCacheLocked()

	if elem, ok := s.eventCacheMap[jamID]; ok {
		entry := elem.Value.(*eventTailCacheEntry)
		if len(entry.events) >= eventTailCacheMaxEvents {
			copy(entry.events, entry.events[1:])
			entry.events[len(entry.events)-1] = rec
			entry.complete = false
		} else {
			entry.events = append(entry.events, rec)
		}
		s.eventCacheList.MoveToFront(elem)
		return
	}

	if !seedIfNew {
		return
	}
	entry := &eventTailCacheEntry{
		jamID:    jamID,
		events:   []EventRecord{rec},
		complete: true,
	}
	elem := s.eventCacheList.PushFront(entry)
	s.eventCacheMap[jamID] = elem

	for s.eventCacheList.Len() > eventTailCacheMaxJams {
		back := s.eventCacheList.Back()
		if back == nil {
			break
		}
		evicted := s.eventCacheList.Remove(back).(*eventTailCacheEntry)
		delete(s.eventCacheMap, evicted.jamID)
	}
}

func (s *Store) cacheHasJam(jamID string) bool {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	if s.eventCacheMap == nil {
		return false
	}
	_, ok := s.eventCacheMap[jamID]
	return ok
}

func (s *Store) cacheInvalidate(jamID string) {
	s.eventCacheMu.Lock()
	defer s.eventCacheMu.Unlock()
	if s.eventCacheMap == nil {
		return
	}
	if elem, ok := s.eventCacheMap[jamID]; ok {
		s.eventCacheList.Remove(elem)
		delete(s.eventCacheMap, jamID)
	}
}

// AppendEvent appends a single EventRecord to sessions/<jamId>.jsonl without rewriting state.json.
func (s *Store) AppendEvent(jamID, eventType string, payload any) (EventRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.appendEventLocked(jamID, eventType, payload)
}

func (s *Store) appendEventLocked(jamID, eventType string, payload any) (EventRecord, error) {
	if strings.TrimSpace(eventType) == "" {
		return EventRecord{}, errors.New("eventType cannot be empty")
	}
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return EventRecord{}, err
	}
	cleanJamID := strings.TrimSpace(jamID)

	jamIOMu := s.sessionFileLock(cleanJamID)
	jamIOMu.Lock()
	defer jamIOMu.Unlock()

	if !s.sessionsDirReady {
		if err := os.MkdirAll(s.sessionsDir(), 0o755); err != nil {
			return EventRecord{}, fmt.Errorf("ensure sessions dir: %w", err)
		}
		s.sessionsDirReady = true
	}

	s.state.LatestSeq++
	now := nowISO()
	rec := EventRecord{
		Seq:     s.state.LatestSeq,
		ID:      newPrefixedID("evt"),
		JamID:   cleanJamID,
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
	if err != nil && errors.Is(err, os.ErrNotExist) {
		s.sessionsDirReady = false
		if mkErr := os.MkdirAll(s.sessionsDir(), 0o755); mkErr == nil {
			s.sessionsDirReady = true
			f, err = os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		}
	}
	if err != nil {
		s.state.LatestSeq--
		return EventRecord{}, fmt.Errorf("open session log %s: %w", path, err)
	}

	seedIfNew := false
	if !s.cacheHasJam(cleanJamID) {
		if info, statErr := f.Stat(); statErr == nil && info.Size() == 0 {
			seedIfNew = true
		}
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

	s.cacheAppend(rec.JamID, rec, seedIfNew)

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == rec.JamID {
			s.state.Jams[i].UpdatedAt = now
			break
		}
	}

	return rec, nil
}

// DequeueAndAppendEvent atomically appends & fsyncs an event into sessions/<jamId>.jsonl and updates
// the Jam's PendingQueue in state.json under a single Store lock, deduplicating by queueItemID if
// a prior crash persisted the event log before saving state.json. If eventType is empty, only updates
// PendingQueue. If saveLocked fails after the event was durably appended, it rolls back the in-memory
// Jam state and returns eventEmitted=true so callers mark the item emitted and never lose or duplicate it.
func (s *Store) DequeueAndAppendEvent(jamID string, claimedItem *PendingQueueItem, nextQueue []PendingQueueItem, eventType string, payload any) (Jam, EventRecord, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	jamIdx := -1
	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			jamIdx = i
			break
		}
	}
	if jamIdx < 0 {
		return Jam{}, EventRecord{}, false, fmt.Errorf("jam not found: %s", jamID)
	}

	queueItemID := ""
	if claimedItem != nil {
		queueItemID = strings.TrimSpace(claimedItem.ID)
	}

	prev := cloneJam(s.state.Jams[jamIdx])
	var (
		ev             EventRecord
		eventEmitted   bool
		alreadyEmitted bool
	)
	if strings.TrimSpace(eventType) != "" {
		if queueItemID != "" {
			if existing, readErr := s.readEventsFromDiskAndCache(jamID, 0); readErr == nil {
				for i := len(existing) - 1; i >= 0; i-- {
					if existing[i].Type != eventType {
						continue
					}
					if pm, ok := existing[i].Payload.(map[string]any); ok {
						if prevID, _ := pm["queueItemId"].(string); strings.TrimSpace(prevID) == queueItemID {
							ev = existing[i]
							alreadyEmitted = true
							break
						}
					}
				}
			}
		}
		if !alreadyEmitted {
			appended, err := s.appendEventLocked(jamID, eventType, payload)
			if err != nil {
				return Jam{}, EventRecord{}, false, err
			}
			ev = appended
			eventEmitted = true
		}
	}

	if len(nextQueue) == 0 {
		s.state.Jams[jamIdx].PendingQueue = nil
	} else {
		copied := make([]PendingQueueItem, len(nextQueue))
		for i, item := range nextQueue {
			copied[i] = clonePendingQueueItem(item)
		}
		s.state.Jams[jamIdx].PendingQueue = copied
	}
	s.state.Jams[jamIdx].InFlightQueueItem = clonePendingQueueItemPtr(claimedItem)
	if err := s.saveLocked(); err != nil {
		s.state.Jams[jamIdx] = prev
		return Jam{}, ev, eventEmitted, err
	}
	return cloneJam(s.state.Jams[jamIdx]), ev, eventEmitted, nil
}

// ClearJamInFlightQueueItem clears InFlightQueueItem only if it still matches itemID (or when itemID is empty).
func (s *Store) ClearJamInFlightQueueItem(jamID, itemID string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			cur := s.state.Jams[i].InFlightQueueItem
			if cur == nil {
				return nil
			}
			if itemID != "" && cur.ID != itemID {
				return nil
			}
			prev := cur
			s.state.Jams[i].InFlightQueueItem = nil
			if err := s.saveLocked(); err != nil {
				s.state.Jams[i].InFlightQueueItem = prev
				return err
			}
			return nil
		}
	}
	return nil
}

// SetJamInFlightDispatchState updates the persisted DispatchState of InFlightQueueItem when itemID matches.
func (s *Store) SetJamInFlightDispatchState(jamID, itemID, dispatchState string) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			cur := s.state.Jams[i].InFlightQueueItem
			if cur == nil {
				return fmt.Errorf("jam %s has no active inFlightQueueItem", jamID)
			}
			if itemID != "" && cur.ID != itemID {
				return fmt.Errorf("jam %s inFlightQueueItem mismatch: got %q want %q", jamID, cur.ID, itemID)
			}
			prev := clonePendingQueueItem(*cur)
			if cur.DispatchState == dispatchState {
				return nil
			}
			cur.DispatchState = dispatchState
			if err := s.saveLocked(); err != nil {
				*cur = prev
				return err
			}
			return nil
		}
	}
	return fmt.Errorf("jam not found: %s", jamID)
}

// RestoreJamInFlightQueueItem restores item into InFlightQueueItem if none is recorded,
// or updates DispatchState if the matching item is already recorded.
func (s *Store) RestoreJamInFlightQueueItem(jamID string, item PendingQueueItem) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			prev := clonePendingQueueItemPtr(s.state.Jams[i].InFlightQueueItem)
			if s.state.Jams[i].InFlightQueueItem != nil && s.state.Jams[i].InFlightQueueItem.ID != item.ID {
				return nil
			}
			cp := clonePendingQueueItem(item)
			s.state.Jams[i].InFlightQueueItem = &cp
			if err := s.saveLocked(); err != nil {
				s.state.Jams[i].InFlightQueueItem = prev
				return err
			}
			return nil
		}
	}
	return nil
}

// ClearJamPendingAndInFlight clears both PendingQueue and InFlightQueueItem atomically under Store.mu.
func (s *Store) ClearJamPendingAndInFlight(jamID string) (Jam, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	for i := range s.state.Jams {
		if s.state.Jams[i].ID == jamID {
			j := &s.state.Jams[i]
			if len(j.PendingQueue) == 0 && j.InFlightQueueItem == nil {
				return cloneJam(*j), false, nil
			}
			prev := cloneJam(*j)
			j.PendingQueue = nil
			j.InFlightQueueItem = nil
			j.UpdatedAt = nowISO()
			if err := s.saveLocked(); err != nil {
				s.state.Jams[i] = prev
				return Jam{}, false, err
			}
			return cloneJam(*j), true, nil
		}
	}
	return Jam{}, false, nil
}

// GetEvents reads up to `limit` most recent events for jamID from sessions/<jamId>.jsonl
// (returns all events when limit <= 0). Missing session files yield an empty non-nil slice.
func (s *Store) GetEvents(jamID string, limit int) ([]EventRecord, error) {
	if _, err := s.sessionFilePath(jamID); err != nil {
		return nil, err
	}
	cleanJamID := strings.TrimSpace(jamID)

	s.mu.RLock()
	if evts, ok := s.cacheGetTail(cleanJamID, limit); ok {
		s.mu.RUnlock()
		return evts, nil
	}
	s.mu.RUnlock()

	return s.readEventsFromDiskAndCache(cleanJamID, limit)
}

// GetEventsBefore returns up to `limit` events strictly earlier than `beforeSeq`
// (or the latest tail when `beforeSeq <= 0`) in ascending Seq order, along with `hasMore`
// indicating whether earlier events exist.
func (s *Store) GetEventsBefore(jamID string, beforeSeq int64, limit int) ([]EventRecord, bool, error) {
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return nil, false, err
	}
	cleanJamID := strings.TrimSpace(jamID)

	s.mu.RLock()
	if evts, hasMore, ok := s.cacheGetBefore(cleanJamID, beforeSeq, limit); ok {
		s.mu.RUnlock()
		return evts, hasMore, nil
	}
	s.mu.RUnlock()

	jamIOMu := s.sessionFileLock(cleanJamID)
	jamIOMu.Lock()
	defer jamIOMu.Unlock()

	if evts, hasMore, ok := s.cacheGetBefore(cleanJamID, beforeSeq, limit); ok {
		return evts, hasMore, nil
	}

	f, err := os.Open(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []EventRecord{}, false, nil
		}
		return nil, false, fmt.Errorf("open session log %s: %w", path, err)
	}
	defer f.Close()

	info, statErr := f.Stat()
	if statErr != nil {
		return nil, false, fmt.Errorf("stat session log %s: %w", path, statErr)
	}
	if info.Size() <= 0 {
		return []EventRecord{}, false, nil
	}

	if beforeSeq <= 0 {
		if limit <= 0 {
			evts, readErr := readJSONLEventsFromFile(f, path, 0)
			if readErr != nil {
				return nil, false, readErr
			}
			if len(evts) > 0 {
				s.cachePutTail(cleanJamID, evts, len(evts) <= eventTailCacheMaxEvents)
			}
			return evts, false, nil
		}
		fetchLimit := limit + 1
		if fetchLimit < eventTailCacheMaxEvents+1 {
			fetchLimit = eventTailCacheMaxEvents + 1
		}
		evts, tailErr := readJSONLEventsTail(f, info.Size(), fetchLimit)
		if tailErr != nil {
			return nil, false, tailErr
		}
		if len(evts) > 0 {
			s.cachePutTail(cleanJamID, evts, len(evts) <= eventTailCacheMaxEvents)
		}
		hasMore := len(evts) > limit
		if hasMore {
			evts = cloneEventSlice(evts[len(evts)-limit:])
		}
		return evts, hasMore, nil
	}

	return readJSONLEventsTailBefore(f, info.Size(), beforeSeq, limit)
}

func (s *Store) readEventsFromDiskAndCache(jamID string, limit int) ([]EventRecord, error) {
	path, err := s.sessionFilePath(jamID)
	if err != nil {
		return nil, err
	}
	cleanJamID := strings.TrimSpace(jamID)

	jamIOMu := s.sessionFileLock(cleanJamID)
	jamIOMu.Lock()
	defer jamIOMu.Unlock()

	if evts, ok := s.cacheGetTail(cleanJamID, limit); ok {
		return evts, nil
	}

	readLimit := limit
	if limit > 0 && limit <= eventTailCacheMaxEvents {
		readLimit = eventTailCacheMaxEvents + 1
	}

	evts, err := readJSONLEvents(path, readLimit)
	if err != nil {
		return nil, err
	}
	if len(evts) > 0 {
		if readLimit <= 0 {
			s.cachePutTail(cleanJamID, evts, len(evts) <= eventTailCacheMaxEvents)
		} else {
			complete := len(evts) < readLimit && len(evts) <= eventTailCacheMaxEvents
			s.cachePutTail(cleanJamID, evts, complete)
		}
	}
	if limit > 0 && len(evts) > limit {
		return cloneEventSlice(evts[len(evts)-limit:]), nil
	}
	return evts, nil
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
	cleanJamID := strings.TrimSpace(jamID)

	jamIOMu := s.sessionFileLock(cleanJamID)
	jamIOMu.Lock()
	defer jamIOMu.Unlock()

	s.cacheInvalidate(cleanJamID)

	if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("delete session log %s: %w", path, err)
	}
	return nil
}

// EventsSince returns events with Seq > sinceSeq ordered ascending by Seq,
// optionally filtered to jams belonging to captainID.
func (s *Store) EventsSince(sinceSeq int64, captainID string) []EventRecord {
	return s.eventsSinceRange(sinceSeq, -1, captainID)
}

// EventsSinceUpTo returns events with sinceSeq < Seq <= maxSeq ordered ascending by Seq,
// capturing Jam membership consistently with a prior Snapshot call.
func (s *Store) EventsSinceUpTo(sinceSeq, maxSeq int64, captainID string) []EventRecord {
	if maxSeq <= sinceSeq {
		return []EventRecord{}
	}
	return s.eventsSinceRange(sinceSeq, maxSeq, captainID)
}

// EventsSincePage returns up to limit events with Seq > sinceSeq ordered ascending along with
// a pagination flag (hasMore) and the store LatestSeq observed when planning the page.
func (s *Store) EventsSincePage(sinceSeq int64, captainID string, limit int) ([]EventRecord, bool, int64) {
	if limit <= 0 {
		limit = 500
	} else if limit > 2000 {
		limit = 2000
	}
	s.mu.RLock()
	latestSeq := s.state.LatestSeq
	filterCap := strings.TrimSpace(captainID)
	jamIDs := make([]string, 0, len(s.state.Jams))
	for _, j := range s.state.Jams {
		if filterCap != "" && j.ID != filterCap && j.CaptainID != filterCap {
			continue
		}
		jamIDs = append(jamIDs, j.ID)
	}
	if latestSeq <= 0 || sinceSeq >= latestSeq {
		s.mu.RUnlock()
		return []EventRecord{}, false, latestSeq
	}
	out, uncached := s.collectCachedEventsSinceLocked(jamIDs, sinceSeq, latestSeq)
	s.mu.RUnlock()

	out = s.collectUncachedEventsSince(out, uncached, sinceSeq, latestSeq)
	if len(out) > limit {
		return out[:limit], true, latestSeq
	}
	return out, false, latestSeq
}

func (s *Store) eventsSinceRange(sinceSeq, maxSeq int64, captainID string) []EventRecord {
	if maxSeq >= 0 && maxSeq <= sinceSeq {
		return []EventRecord{}
	}
	s.mu.RLock()
	filterCap := strings.TrimSpace(captainID)
	jamIDs := make([]string, 0, len(s.state.Jams))
	for _, j := range s.state.Jams {
		if filterCap != "" && j.ID != filterCap && j.CaptainID != filterCap {
			continue
		}
		jamIDs = append(jamIDs, j.ID)
	}
	out, uncached := s.collectCachedEventsSinceLocked(jamIDs, sinceSeq, maxSeq)
	s.mu.RUnlock()

	return s.collectUncachedEventsSince(out, uncached, sinceSeq, maxSeq)
}

func (s *Store) collectCachedEventsSinceLocked(jamIDs []string, sinceSeq, maxSeq int64) ([]EventRecord, []string) {
	var out []EventRecord
	var uncached []string
	for _, jid := range jamIDs {
		if cached, covered := s.cacheGetSince(jid, sinceSeq, maxSeq); covered {
			if len(cached) > 0 {
				out = append(out, cached...)
			}
			continue
		}
		uncached = append(uncached, jid)
	}
	return out, uncached
}

func (s *Store) collectUncachedEventsSince(out []EventRecord, jamIDs []string, sinceSeq, maxSeq int64) []EventRecord {
	for _, jid := range jamIDs {
		path, err := s.sessionFilePath(jid)
		if err != nil {
			continue
		}
		jamIOMu := s.sessionFileLock(jid)
		jamIOMu.Lock()
		if cached, covered := s.cacheGetSince(jid, sinceSeq, maxSeq); covered {
			if len(cached) > 0 {
				out = append(out, cached...)
			}
			jamIOMu.Unlock()
			continue
		}
		f, err := os.Open(path)
		if err == nil {
			if info, statErr := f.Stat(); statErr == nil && info.Size() > 0 {
				if evts, tailErr := readJSONLEventsTailSince(f, info.Size(), sinceSeq, maxSeq); tailErr == nil && len(evts) > 0 {
					out = append(out, evts...)
				}
			}
			_ = f.Close()
		}
		jamIOMu.Unlock()
	}
	if len(out) > 1 {
		sort.Slice(out, func(i, j int) bool {
			return out[i].Seq < out[j].Seq
		})
	}
	if out == nil {
		return []EventRecord{}
	}
	return out
}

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
		if stat, statErr := f.Stat(); statErr == nil {
			if stat.Size() <= 0 {
				return []EventRecord{}, nil
			}
			if stat.Size() > jsonlTailThresholdBytes {
				return readJSONLEventsTail(f, stat.Size(), limit)
			}
		}
	}
	return readJSONLEventsFromFile(f, path, limit)
}

func readJSONLEventsFromFile(f *os.File, path string, limit int) ([]EventRecord, error) {
	out := []EventRecord{}
	reader := bufio.NewReaderSize(f, jsonlTailThresholdBytes)
	for {
		line, readErr := reader.ReadBytes('\n')
		trimmed := bytes.TrimSpace(line)
		if len(trimmed) > 0 {
			var rec EventRecord
			if err := json.Unmarshal(trimmed, &rec); err == nil && isValidEventRecord(rec) {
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

func reverseEventsInPlace(evts []EventRecord) {
	for i, j := 0, len(evts)-1; i < j; i, j = i+1, j-1 {
		evts[i], evts[j] = evts[j], evts[i]
	}
}

func fastExtractLeadingSeq(trimmed []byte) (int64, bool) {
	const prefix = `{"seq":`
	if !bytes.HasPrefix(trimmed, []byte(prefix)) {
		return 0, false
	}
	i := len(prefix)
	for i < len(trimmed) && trimmed[i] == ' ' {
		i++
	}
	if i >= len(trimmed) || trimmed[i] < '0' || trimmed[i] > '9' {
		return 0, false
	}
	var seq int64
	for i < len(trimmed) {
		c := trimmed[i]
		if c >= '0' && c <= '9' {
			digit := int64(c - '0')
			if seq > (math.MaxInt64-digit)/10 {
				return 0, false
			}
			seq = seq*10 + digit
			i++
			continue
		}
		if c == ',' || c == '}' || c == ' ' {
			return seq, true
		}
		return 0, false
	}
	return 0, false
}

func scanJSONLBackward(f *os.File, fileSize int64, initialChunk int64, onLine func(trimmed []byte) bool) error {
	if fileSize <= 0 {
		return nil
	}
	if initialChunk <= 0 {
		initialChunk = jsonlTailThresholdBytes
	}

	bufPtr := jsonlTailBufPool.Get().(*[]byte)
	poolBuf := *bufPtr
	defer func() {
		if cap(poolBuf) <= 256*1024 {
			*bufPtr = poolBuf[:cap(poolBuf)]
			jsonlTailBufPool.Put(bufPtr)
		}
	}()

	chunkSize := initialChunk
	offset := fileSize
	var carry []byte

	visitBlock := func(block []byte) bool {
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
			if onLine(trimmed) {
				return true
			}
		}
		return false
	}

	stopped := false
	for offset > 0 {
		readSize := chunkSize
		if len(carry) > 0 && chunkSize <= int64(cap(poolBuf)) {
			avail := int64(cap(poolBuf)) - int64(len(carry))
			if avail >= jsonlSmallTailChunkBytes && avail < readSize {
				readSize = avail
			}
		}
		if readSize > offset {
			readSize = offset
		}
		readStart := offset - readSize
		need := int(readSize) + len(carry)

		var buf []byte
		if need <= cap(poolBuf) {
			buf = poolBuf[:need]
		} else {
			buf = make([]byte, need)
		}

		n, err := f.ReadAt(buf[:readSize], readStart)
		if err != nil && !errors.Is(err, io.EOF) {
			return fmt.Errorf("read session log tail: %w", err)
		}
		if n == 0 {
			break
		}
		if n < int(readSize) {
			if len(carry) > 0 {
				copy(buf[n:], carry)
			}
			buf = buf[:n+len(carry)]
		} else if len(carry) > 0 {
			copy(buf[readSize:], carry)
		}

		offset = readStart
		if offset == 0 {
			stopped = visitBlock(buf)
			carry = carry[:0]
			break
		}

		firstNL := bytes.IndexByte(buf, '\n')
		if firstNL < 0 {
			if cap(carry) >= len(buf) {
				carry = carry[:len(buf)]
				copy(carry, buf)
			} else {
				carry = append([]byte(nil), buf...)
			}
			if chunkSize < jsonlTailMaxChunkBytes {
				chunkSize *= 2
			}
			continue
		}

		complete := buf[firstNL+1:]
		if cap(carry) >= firstNL {
			carry = carry[:firstNL]
			copy(carry, buf[:firstNL])
		} else {
			carry = append([]byte(nil), buf[:firstNL]...)
		}
		if visitBlock(complete) {
			stopped = true
			break
		}
		if chunkSize < jsonlTailThresholdBytes {
			chunkSize *= 2
		}
	}

	if !stopped && len(carry) > 0 {
		visitBlock(carry)
	}
	return nil
}

func readJSONLEventsTail(f *os.File, fileSize int64, limit int) ([]EventRecord, error) {
	if limit <= 0 {
		limit = eventTailCacheMaxEvents
	}
	initialChunk := int64(jsonlTailThresholdBytes)
	if limit <= 16 {
		initialChunk = jsonlSmallTailChunkBytes
	}
	revOut := make([]EventRecord, 0, limit)
	if err := scanJSONLBackward(f, fileSize, initialChunk, func(trimmed []byte) bool {
		var rec EventRecord
		if err := json.Unmarshal(trimmed, &rec); err == nil && isValidEventRecord(rec) {
			revOut = append(revOut, rec)
			if len(revOut) >= limit {
				return true
			}
		}
		return false
	}); err != nil {
		return nil, err
	}
	reverseEventsInPlace(revOut)
	return revOut, nil
}

func readJSONLEventsTailBefore(f *os.File, fileSize int64, beforeSeq int64, limit int) ([]EventRecord, bool, error) {
	capHint := 64
	if limit > 0 {
		capHint = limit + 1
	}
	revOut := make([]EventRecord, 0, capHint)
	hasMore := false
	if err := scanJSONLBackward(f, fileSize, jsonlTailThresholdBytes, func(trimmed []byte) bool {
		if beforeSeq > 0 {
			if fastSeq, ok := fastExtractLeadingSeq(trimmed); ok && fastSeq >= beforeSeq {
				return false
			}
		}
		var rec EventRecord
		if err := json.Unmarshal(trimmed, &rec); err != nil || !isValidEventRecord(rec) {
			return false
		}
		if beforeSeq > 0 && rec.Seq >= beforeSeq {
			return false
		}
		revOut = append(revOut, rec)
		if limit > 0 && len(revOut) > limit {
			hasMore = true
			return true
		}
		return false
	}); err != nil {
		return nil, false, err
	}
	if hasMore && limit > 0 && len(revOut) > limit {
		revOut = revOut[:limit]
	}
	reverseEventsInPlace(revOut)
	return revOut, hasMore, nil
}

func readJSONLEventsTailSince(f *os.File, fileSize int64, sinceSeq, maxSeq int64) ([]EventRecord, error) {
	revOut := make([]EventRecord, 0, 16)
	if err := scanJSONLBackward(f, fileSize, jsonlSmallTailChunkBytes, func(trimmed []byte) bool {
		if maxSeq >= 0 {
			if fastSeq, ok := fastExtractLeadingSeq(trimmed); ok && fastSeq > maxSeq {
				return false
			}
		}
		var rec EventRecord
		if err := json.Unmarshal(trimmed, &rec); err != nil || !isValidEventRecord(rec) {
			return false
		}
		if rec.Seq > 0 && rec.Seq <= sinceSeq {
			return true
		}
		if rec.Seq > sinceSeq && (maxSeq < 0 || rec.Seq <= maxSeq) {
			revOut = append(revOut, rec)
		}
		return false
	}); err != nil {
		return nil, err
	}
	reverseEventsInPlace(revOut)
	return revOut, nil
}

// scanMaxSessionSeqLocked scans the tail of sessions/*.jsonl so LatestSeq remains monotonically
// increasing across restarts without reading or deserializing entire session logs.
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
		f, err := os.Open(fullPath)
		if err != nil {
			continue
		}
		info, statErr := f.Stat()
		if statErr != nil || info.Size() <= 0 {
			_ = f.Close()
			continue
		}
		evts, tailErr := readJSONLEventsTail(f, info.Size(), 1)
		_ = f.Close()
		if tailErr != nil || len(evts) == 0 {
			continue
		}
		if evts[0].Seq > maxSeq {
			maxSeq = evts[0].Seq
		}
	}
	return maxSeq
}
