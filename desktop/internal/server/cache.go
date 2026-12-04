package server

import (
	"context"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

const (
	gitProbeCacheTTL = 2500 * time.Millisecond
	skillsCacheTTL   = 15 * time.Second
)

type cachedRepoInfoEntry struct {
	info      *worktree.RepoInfo
	expiresAt time.Time
}

type cachedDirtyEntry struct {
	dirty     *worktree.DirtyStatus
	expiresAt time.Time
}

type gitRepoFlight struct {
	done chan struct{}
	info *worktree.RepoInfo
	err  error
}

type gitDirtyFlight struct {
	done  chan struct{}
	dirty *worktree.DirtyStatus
	err   error
}

// gitProbeCache caches short-lived Git repo/dirty probes and coalesces
// concurrent identical probes so event bursts never spawn git.exe storms.
type gitProbeCache struct {
	mu           sync.Mutex
	gen          uint64
	keyGen       map[string]uint64
	repoEntries  map[string]cachedRepoInfoEntry
	dirtyEntries map[string]cachedDirtyEntry
	repoFlights  map[string]*gitRepoFlight
	dirtyFlights map[string]*gitDirtyFlight
}

func newGitProbeCache() *gitProbeCache {
	return &gitProbeCache{
		keyGen:       make(map[string]uint64),
		repoEntries:  make(map[string]cachedRepoInfoEntry),
		dirtyEntries: make(map[string]cachedDirtyEntry),
		repoFlights:  make(map[string]*gitRepoFlight),
		dirtyFlights: make(map[string]*gitDirtyFlight),
	}
}

func normalizeGitCacheKey(rawPath string) string {
	cleaned := filepath.Clean(strings.TrimSpace(rawPath))
	if abs, err := filepath.Abs(cleaned); err == nil {
		cleaned = filepath.Clean(abs)
	}
	if runtime.GOOS == "windows" {
		cleaned = strings.ToLower(cleaned)
	}
	return cleaned
}

func cloneRepoInfo(in *worktree.RepoInfo) *worktree.RepoInfo {
	if in == nil {
		return nil
	}
	cp := *in
	return &cp
}

func cloneDirtyStatus(in *worktree.DirtyStatus) *worktree.DirtyStatus {
	if in == nil {
		return nil
	}
	cp := *in
	if in.Files != nil {
		cp.Files = append([]string(nil), in.Files...)
	}
	return &cp
}

func (c *gitProbeCache) invalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.gen++
	clear(c.keyGen)
	clear(c.repoEntries)
	clear(c.dirtyEntries)
	c.mu.Unlock()
}

func (c *gitProbeCache) invalidateKey(targets ...string) {
	if c == nil || len(targets) == 0 {
		return
	}
	c.mu.Lock()
	for _, target := range targets {
		if strings.TrimSpace(target) == "" {
			continue
		}
		key := normalizeGitCacheKey(target)
		c.keyGen[key]++
		delete(c.repoEntries, key)
		delete(c.dirtyEntries, key)
		for entryKey, entry := range c.repoEntries {
			if entry.info != nil && entry.info.RepoRoot != "" && normalizeGitCacheKey(entry.info.RepoRoot) == key {
				c.keyGen[entryKey]++
				delete(c.repoEntries, entryKey)
				delete(c.dirtyEntries, entryKey)
			}
		}
	}
	c.mu.Unlock()
}

func (c *gitProbeCache) getRepoInfo(ctx context.Context, target string) (*worktree.RepoInfo, error) {
	key := normalizeGitCacheKey(target)
	now := time.Now()

	c.mu.Lock()
	if entry, ok := c.repoEntries[key]; ok && now.Before(entry.expiresAt) {
		c.mu.Unlock()
		return cloneRepoInfo(entry.info), nil
	}
	if flight, ok := c.repoFlights[key]; ok {
		c.mu.Unlock()
		select {
		case <-flight.done:
			return cloneRepoInfo(flight.info), flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	startGen := c.gen
	startKeyGen := c.keyGen[key]
	flight := &gitRepoFlight{done: make(chan struct{})}
	c.repoFlights[key] = flight
	c.mu.Unlock()

	info, err := worktree.GetRepoInfo(ctx, target)

	c.mu.Lock()
	delete(c.repoFlights, key)
	if err == nil && info != nil && c.gen == startGen && c.keyGen[key] == startKeyGen {
		c.repoEntries[key] = cachedRepoInfoEntry{
			info:      cloneRepoInfo(info),
			expiresAt: time.Now().Add(gitProbeCacheTTL),
		}
	}
	flight.info = info
	flight.err = err
	close(flight.done)
	c.mu.Unlock()

	return cloneRepoInfo(info), err
}

func (c *gitProbeCache) checkDirty(ctx context.Context, target string) (*worktree.DirtyStatus, error) {
	key := normalizeGitCacheKey(target)
	now := time.Now()

	c.mu.Lock()
	if entry, ok := c.dirtyEntries[key]; ok && now.Before(entry.expiresAt) {
		c.mu.Unlock()
		return cloneDirtyStatus(entry.dirty), nil
	}
	if flight, ok := c.dirtyFlights[key]; ok {
		c.mu.Unlock()
		select {
		case <-flight.done:
			return cloneDirtyStatus(flight.dirty), flight.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	startGen := c.gen
	startKeyGen := c.keyGen[key]
	flight := &gitDirtyFlight{done: make(chan struct{})}
	c.dirtyFlights[key] = flight
	c.mu.Unlock()

	dirty, err := worktree.CheckDirty(ctx, target)

	c.mu.Lock()
	delete(c.dirtyFlights, key)
	if err == nil && dirty != nil && c.gen == startGen && c.keyGen[key] == startKeyGen {
		c.dirtyEntries[key] = cachedDirtyEntry{
			dirty:     cloneDirtyStatus(dirty),
			expiresAt: time.Now().Add(gitProbeCacheTTL),
		}
	}
	flight.dirty = dirty
	flight.err = err
	close(flight.done)
	c.mu.Unlock()

	return cloneDirtyStatus(dirty), err
}

type cachedSkillsEntry struct {
	skills    []store.SkillCatalogItem
	pstack    store.PstackStatus
	expiresAt time.Time
}

type skillsCache struct {
	mu      sync.Mutex
	gen     uint64
	entries map[string]cachedSkillsEntry
}

func newSkillsCache() *skillsCache {
	return &skillsCache{
		entries: make(map[string]cachedSkillsEntry),
	}
}

func cloneSkillsSlice(in []store.SkillCatalogItem) []store.SkillCatalogItem {
	if len(in) == 0 {
		return []store.SkillCatalogItem{}
	}
	out := make([]store.SkillCatalogItem, len(in))
	copy(out, in)
	return out
}

func (c *skillsCache) invalidateAll() {
	if c == nil {
		return
	}
	c.mu.Lock()
	c.gen++
	clear(c.entries)
	c.mu.Unlock()
}

func (c *skillsCache) list(captainID string, loader func(string) ([]store.SkillCatalogItem, store.PstackStatus, error)) ([]store.SkillCatalogItem, store.PstackStatus, error) {
	key := strings.TrimSpace(captainID)
	now := time.Now()

	c.mu.Lock()
	if entry, ok := c.entries[key]; ok && now.Before(entry.expiresAt) {
		skills := cloneSkillsSlice(entry.skills)
		pstack := entry.pstack
		c.mu.Unlock()
		return skills, pstack, nil
	}
	startGen := c.gen
	c.mu.Unlock()

	skills, pstack, err := loader(key)
	if err != nil {
		return nil, store.PstackStatus{}, err
	}

	c.mu.Lock()
	if c.gen == startGen {
		c.entries[key] = cachedSkillsEntry{
			skills:    cloneSkillsSlice(skills),
			pstack:    pstack,
			expiresAt: time.Now().Add(skillsCacheTTL),
		}
	}
	c.mu.Unlock()

	return cloneSkillsSlice(skills), pstack, nil
}
