package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	drivesDirName       = "drives"
	maxSkillFileReadLen = 256 * 1024
	pstackCacheTTL      = 30 * time.Second
)

type pstackCacheEntry struct {
	detected  bool
	version   string
	skillsDir string
	checkedAt time.Time
}

type readonlySkillsCacheKey struct {
	home            string
	pstackSkillsDir string
	detected        bool
	version         string
}

type readonlySkillsCacheEntry struct {
	items       []SkillCatalogItem
	pstackCount int
	checkedAt   time.Time
}

var (
	pstackCacheMu         sync.RWMutex
	pstackCache           = make(map[string]pstackCacheEntry)
	readonlySkillsCacheMu sync.RWMutex
	readonlySkillsCache   = make(map[readonlySkillsCacheKey]readonlySkillsCacheEntry)
)

var (
	// ErrInvalidPath indicates a path failed Captain Drive confinement checks.
	ErrInvalidPath = errors.New("invalid drive path")
	// ErrPathEscape indicates a path attempted to escape the Captain Drive sandbox.
	ErrPathEscape = errors.New("path escapes captain drive root")

	coreDriveHashFiles = []string{"AGENTS.md", "CREW.md", "NOTES.md", "DIGEST.md"}

	// userHomeDirFn is package-overridable so unit tests can isolate ~/.gemini scanning.
	userHomeDirFn = os.UserHomeDir

	internalGlobalSkillDenylist = map[string]bool{
		"swarm_monitor":  true,
		"swarm-monitor":  true,
		"swarm_narrator": true,
		"swarm-narrator": true,
		"swarm_pane":     true,
		"swarm-pane":     true,
		"native_swarm":   true,
		"native-swarm":   true,
	}

	reviewSkillNames = map[string]bool{
		"thermos":                           true,
		"thermo-nuclear-review":             true,
		"thermo-nuclear-code-quality-review": true,
		"interrogate":                       true,
		"deslop":                            true,
		"no-comments":                       true,
		"make-pr-easy-to-review":            true,
		"benchmark-checklist":               true,
		"unslop":                            true,
	}

	researchSkillNames = map[string]bool{
		"how":                 true,
		"why":                 true,
		"teach":               true,
		"blast-radius":        true,
		"recall":              true,
		"ketchup":             true,
		"ketchup-video":       true,
		"in-your-own-words":   true,
		"statechart":          true,
		"what-did-i-get-done": true,
	}

	workflowSkillNames = map[string]bool{
		"poteto-mode":                       true,
		"architect":                         true,
		"arena":                             true,
		"swarm":                             true,
		"figure-it-out":                     true,
		"tdd":                               true,
		"sharpen":                           true,
		"show-me-your-work":                 true,
		"correct":                           true,
		"reflect":                           true,
		"babysit":                           true,
		"fix-ci":                            true,
		"fix-merge-conflicts":               true,
		"get-pr-comments":                   true,
		"create-verification-skill":         true,
		"maintain-verification-skill":       true,
		"create-formal-verification-skill":  true,
		"maintain-formal-verification-skill": true,
		"automate-me":                       true,
		"setup-pstack":                      true,
		"poteto-help":                       true,
		"technical-writing":                 true,
		"typescript-best-practices":         true,
		"bro":                               true,
	}
)

func (s *Store) drivesRoot() string {
	return filepath.Join(s.dataDir, drivesDirName)
}

func (s *Store) captainDriveLock(captainID string) *sync.Mutex {
	key := strings.TrimSpace(captainID)
	s.driveMu.Lock()
	defer s.driveMu.Unlock()
	if s.driveLocks == nil {
		s.driveLocks = make(map[string]*sync.Mutex)
	}
	mu, ok := s.driveLocks[key]
	if !ok {
		mu = &sync.Mutex{}
		s.driveLocks[key] = mu
	}
	return mu
}

func (s *Store) removeCaptainDriveLock(captainID string) {
	key := strings.TrimSpace(captainID)
	s.driveMu.Lock()
	defer s.driveMu.Unlock()
	if s.driveLocks != nil {
		delete(s.driveLocks, key)
	}
}

// CaptainDriveDir returns the canonical directory path for a Captain's isolated Drive.
func (s *Store) CaptainDriveDir(captainID string) (string, error) {
	cleanID, err := validateSafeID(captainID, "captainID")
	if err != nil {
		return "", err
	}
	root := s.drivesRoot()
	dir := filepath.Join(root, cleanID)
	rel, err := filepath.Rel(root, dir)
	if err != nil || strings.HasPrefix(rel, "..") || filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: %s", ErrPathEscape, captainID)
	}
	return dir, nil
}

// EnsureCaptainDrive creates <dataDir>/drives/<captainId>/ and initializes the 6-category
// structure (AGENTS.md, CREW.md, NOTES.md, DIGEST.md, skills/, reports/) idempotently.
func (s *Store) EnsureCaptainDrive(captainID, alias string) (string, error) {
	return s.EnsureCaptainDriveWithDesc(captainID, alias, "")
}

// EnsureCaptainDriveWithDesc creates <dataDir>/drives/<captainId>/ idempotently and populates
// the AGENTS.md "职责定位" section with description when initializing AGENTS.md for the first time.
func (s *Store) EnsureCaptainDriveWithDesc(captainID, alias, description string) (string, error) {
	dir, err := s.CaptainDriveDir(captainID)
	if err != nil {
		return "", err
	}

	mu := s.captainDriveLock(captainID)
	mu.Lock()
	defer mu.Unlock()

	displayAlias := strings.TrimSpace(alias)
	if displayAlias == "" {
		displayAlias = "船长"
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", fmt.Errorf("create captain drive %s: %w", dir, err)
	}
	for _, sub := range []string{"skills", "reports"} {
		if err := os.MkdirAll(filepath.Join(dir, sub), 0o755); err != nil {
			return "", fmt.Errorf("create captain drive subdir %s: %w", sub, err)
		}
	}

	templates := map[string]string{
		"AGENTS.md": defaultAgentsTemplate(displayAlias, description),
		"CREW.md":   defaultCrewTemplate(displayAlias),
		"NOTES.md":  defaultNotesTemplate(displayAlias),
		"DIGEST.md": defaultDigestTemplate(displayAlias),
	}
	for name, content := range templates {
		target := filepath.Join(dir, name)
		if _, err := os.Lstat(target); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", fmt.Errorf("stat drive template %s: %w", name, err)
		}
		if err := writeFileAtomic(target, []byte(content), 0o600); err != nil {
			return "", fmt.Errorf("init drive template %s: %w", name, err)
		}
	}
	return dir, nil
}

// DeleteCaptainDrive safely removes <dataDir>/drives/<captainId>/ without following external symlinks.
func (s *Store) DeleteCaptainDrive(captainID string) error {
	dir, err := s.CaptainDriveDir(captainID)
	if err != nil {
		return err
	}

	mu := s.captainDriveLock(captainID)
	mu.Lock()
	defer func() {
		mu.Unlock()
		s.removeCaptainDriveLock(captainID)
	}()

	info, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat captain drive: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: drive root is a symlink", ErrPathEscape)
	}
	realDrivesRoot, err := filepath.EvalSymlinks(s.drivesRoot())
	if err != nil {
		return fmt.Errorf("resolve drives root: %w", err)
	}
	realDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return fmt.Errorf("resolve drive dir: %w", err)
	}
	if !isWithinDir(realDrivesRoot, realDir) || strings.EqualFold(realDrivesRoot, realDir) {
		return fmt.Errorf("%w: resolved path outside drives root", ErrPathEscape)
	}
	return os.RemoveAll(realDir)
}

// ListDriveFiles lists files and subdirectories inside a Captain's Drive, skipping any symlink escapes.
func (s *Store) ListDriveFiles(captainID string) ([]DriveFileInfo, error) {
	dir, err := s.CaptainDriveDir(captainID)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []DriveFileInfo{}, nil
		}
		return nil, fmt.Errorf("stat captain drive: %w", err)
	}
	realRoot, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return nil, fmt.Errorf("resolve captain drive: %w", err)
	}

	out := []DriveFileInfo{}
	err = filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if path == dir {
			return nil
		}
		// Never follow symlinks escaping the drive root.
		if d.Type()&os.ModeSymlink != 0 {
			resolved, rErr := filepath.EvalSymlinks(path)
			if rErr != nil || !isWithinDir(realRoot, resolved) {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
		}
		// Skip internal temp files.
		if strings.Contains(d.Name(), ".tmp.") {
			return nil
		}
		rel, rErr := filepath.Rel(dir, path)
		if rErr != nil || strings.HasPrefix(rel, "..") {
			return nil
		}
		relSlash := filepath.ToSlash(rel)
		info, iErr := d.Info()
		if iErr != nil {
			return nil
		}
		size := info.Size()
		if d.IsDir() {
			size = 0
		}
		out = append(out, DriveFileInfo{
			Path:      relSlash,
			Category:  classifyDriveCategory(relSlash),
			Size:      size,
			IsDir:     d.IsDir(),
			UpdatedAt: info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z"),
		})
		return nil
	})
	if err != nil {
		return nil, err
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return !out[i].IsDir
		}
		return out[i].Path < out[j].Path
	})
	return out, nil
}

// ReadDriveFile safely reads a UTF-8 file inside a Captain's Drive.
func (s *Store) ReadDriveFile(captainID, relPath string) (string, error) {
	target, _, err := s.resolveDriveFilePath(captainID, relPath, false)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(target)
	if err != nil {
		return "", err
	}
	if info.IsDir() {
		return "", fmt.Errorf("%w: target is a directory", ErrInvalidPath)
	}
	raw, err := os.ReadFile(target)
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// WriteDriveFile atomically writes content to a safe relative path inside a Captain's Drive.
func (s *Store) WriteDriveFile(captainID, relPath, content string) (DriveFileInfo, error) {
	return s.WriteDriveFileWithOptions(captainID, relPath, content, false)
}

// AppendDriveFile atomically appends content to a safe relative path inside a Captain's Drive
// under a per-captain mutex so concurrent appends never lose updates.
func (s *Store) AppendDriveFile(captainID, relPath, content string) (DriveFileInfo, error) {
	return s.WriteDriveFileWithOptions(captainID, relPath, content, true)
}

// WriteDriveFileWithOptions atomically writes or appends content to a safe relative path
// inside a Captain's Drive using a per-captain mutex.
func (s *Store) WriteDriveFileWithOptions(captainID, relPath, content string, appendMode bool) (DriveFileInfo, error) {
	if _, err := s.CaptainDriveDir(captainID); err != nil {
		return DriveFileInfo{}, err
	}

	mu := s.captainDriveLock(captainID)
	mu.Lock()
	defer mu.Unlock()

	target, relSlash, err := s.resolveDriveFilePath(captainID, relPath, true)
	if err != nil {
		return DriveFileInfo{}, err
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return DriveFileInfo{}, fmt.Errorf("create drive parent dir: %w", err)
	}

	finalContent := content
	if appendMode {
		if info, statErr := os.Stat(target); statErr == nil {
			if info.IsDir() {
				return DriveFileInfo{}, fmt.Errorf("%w: target is a directory", ErrInvalidPath)
			}
			existingRaw, readErr := os.ReadFile(target)
			if readErr != nil {
				return DriveFileInfo{}, fmt.Errorf("read existing drive file for append: %w", readErr)
			}
			existing := string(existingRaw)
			if existing != "" {
				if !strings.HasSuffix(existing, "\n") && !strings.HasPrefix(finalContent, "\n") {
					finalContent = existing + "\n" + finalContent
				} else {
					finalContent = existing + finalContent
				}
			}
		} else if !errors.Is(statErr, os.ErrNotExist) {
			return DriveFileInfo{}, fmt.Errorf("stat drive file for append: %w", statErr)
		}
	}

	if err := writeFileAtomic(target, []byte(finalContent), 0o600); err != nil {
		return DriveFileInfo{}, err
	}
	info, err := os.Stat(target)
	if err != nil {
		return DriveFileInfo{}, err
	}
	return DriveFileInfo{
		Path:      relSlash,
		Category:  classifyDriveCategory(relSlash),
		Size:      info.Size(),
		IsDir:     false,
		UpdatedAt: info.ModTime().UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

// ComputeDriveHashes computes SHA-256 hex digests for core Captain Drive documents
// (AGENTS.md, CREW.md, NOTES.md, DIGEST.md) to support hot-reload change detection.
func (s *Store) ComputeDriveHashes(captainID string) (map[string]string, error) {
	if _, err := s.CaptainDriveDir(captainID); err != nil {
		return nil, err
	}

	mu := s.captainDriveLock(captainID)
	mu.Lock()
	defer mu.Unlock()

	hashes := make(map[string]string, len(coreDriveHashFiles))
	for _, name := range coreDriveHashFiles {
		target, _, err := s.resolveDriveFilePath(captainID, name, false)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		info, err := os.Stat(target)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		if info.IsDir() {
			continue
		}
		raw, err := os.ReadFile(target)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return nil, err
		}
		sum := sha256.Sum256(raw)
		hashes[name] = hex.EncodeToString(sum[:])
	}
	return hashes, nil
}

// ScanSkillsCatalog scans <driveDir>/skills/*/SKILL.md safely (rejecting symlink escapes)
// and parses YAML frontmatter name and description fields.
func (s *Store) ScanSkillsCatalog(captainID string) ([]SkillCatalogItem, error) {
	driveDir, err := s.CaptainDriveDir(captainID)
	if err != nil {
		return nil, err
	}
	if _, err := os.Stat(driveDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []SkillCatalogItem{}, nil
		}
		return nil, fmt.Errorf("stat captain drive: %w", err)
	}
	realRoot, err := filepath.EvalSymlinks(driveDir)
	if err != nil {
		return nil, fmt.Errorf("resolve captain drive: %w", err)
	}

	skillsDir := filepath.Join(driveDir, "skills")
	sInfo, err := os.Lstat(skillsDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []SkillCatalogItem{}, nil
		}
		return nil, fmt.Errorf("stat skills dir: %w", err)
	}
	if sInfo.Mode()&os.ModeSymlink != 0 {
		resolved, rErr := filepath.EvalSymlinks(skillsDir)
		if rErr != nil || !isWithinDir(realRoot, resolved) {
			return []SkillCatalogItem{}, nil
		}
	}
	resolvedSkillsDir, err := filepath.EvalSymlinks(skillsDir)
	if err != nil || !isWithinDir(realRoot, resolvedSkillsDir) {
		return []SkillCatalogItem{}, nil
	}
	dirStat, err := os.Stat(resolvedSkillsDir)
	if err != nil || !dirStat.IsDir() {
		return []SkillCatalogItem{}, nil
	}

	entries, err := os.ReadDir(resolvedSkillsDir)
	if err != nil {
		return nil, fmt.Errorf("read skills dir: %w", err)
	}

	items := []SkillCatalogItem{}
	for _, entry := range entries {
		subName := entry.Name()
		if subName == "" || subName == "." || subName == ".." || strings.Contains(subName, ".tmp.") {
			continue
		}
		subPath := filepath.Join(skillsDir, subName)
		subLstat, err := os.Lstat(subPath)
		if err != nil {
			continue
		}
		if subLstat.Mode()&os.ModeSymlink != 0 {
			resolvedSub, rErr := filepath.EvalSymlinks(subPath)
			if rErr != nil || !isWithinDir(realRoot, resolvedSub) {
				continue
			}
		}
		resolvedSub, err := filepath.EvalSymlinks(subPath)
		if err != nil || !isWithinDir(realRoot, resolvedSub) {
			continue
		}
		subStat, err := os.Stat(resolvedSub)
		if err != nil || !subStat.IsDir() {
			continue
		}

		skillFilePath := filepath.Join(subPath, "SKILL.md")
		fileLstat, err := os.Lstat(skillFilePath)
		if err != nil {
			continue
		}
		if fileLstat.Mode()&os.ModeSymlink != 0 {
			resolvedFile, rErr := filepath.EvalSymlinks(skillFilePath)
			if rErr != nil || !isWithinDir(realRoot, resolvedFile) {
				continue
			}
		}
		resolvedFile, err := filepath.EvalSymlinks(skillFilePath)
		if err != nil || !isWithinDir(realRoot, resolvedFile) {
			continue
		}
		fileStat, err := os.Stat(resolvedFile)
		if err != nil || fileStat.IsDir() {
			continue
		}

		f, err := os.Open(resolvedFile)
		if err != nil {
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, maxSkillFileReadLen))
		_ = f.Close()
		if readErr != nil {
			continue
		}

		name, desc := parseSkillFrontmatter(string(raw))
		if name == "" {
			name = subName
		}
		items = append(items, SkillCatalogItem{
			Name:         name,
			Description:  desc,
			Path:         "skills/" + subName + "/SKILL.md",
			DirName:      subName,
			Source:       SkillSourceDrive,
			Category:     classifySkillCategory(SkillSourceDrive, name),
			ReadOnly:     false,
			SlashCommand: "/" + name,
		})
	}

	sort.SliceStable(items, func(i, j int) bool {
		li := strings.ToLower(items[i].Name)
		lj := strings.ToLower(items[j].Name)
		if li != lj {
			return li < lj
		}
		return items[i].Path < items[j].Path
	})
	return items, nil
}

// DetectPstackPlugin performs a strictly read-only check for the installed pstack plugin
// under ~/.gemini/config/plugins/pstack/.antigravity-plugin/plugin.json and skills/,
// caching results per home directory for 30s to avoid repeated EvalSymlinks calls.
func DetectPstackPlugin() (detected bool, version string, skillsDir string) {
	home, err := userHomeDirFn()
	if err != nil || strings.TrimSpace(home) == "" {
		return false, "", ""
	}
	homeKey := filepath.Clean(home)
	now := time.Now()

	pstackCacheMu.RLock()
	if entry, ok := pstackCache[homeKey]; ok && now.Sub(entry.checkedAt) < pstackCacheTTL {
		pstackCacheMu.RUnlock()
		return entry.detected, entry.version, entry.skillsDir
	}
	pstackCacheMu.RUnlock()

	detected, version, skillsDir = detectPstackPluginUncached(home)

	pstackCacheMu.Lock()
	if len(pstackCache) >= 16 {
		clear(pstackCache)
	}
	pstackCache[homeKey] = pstackCacheEntry{
		detected:  detected,
		version:   version,
		skillsDir: skillsDir,
		checkedAt: time.Now(),
	}
	pstackCacheMu.Unlock()

	return detected, version, skillsDir
}

func detectPstackPluginUncached(home string) (detected bool, version string, skillsDir string) {
	pstackRoot := filepath.Join(home, ".gemini", "config", "plugins", "pstack")
	rootStat, err := os.Stat(pstackRoot)
	if err != nil || !rootStat.IsDir() {
		return false, "", ""
	}
	realRoot, err := filepath.EvalSymlinks(pstackRoot)
	if err != nil {
		return false, "", ""
	}

	manifestPath := filepath.Join(pstackRoot, ".antigravity-plugin", "plugin.json")
	realManifest, err := filepath.EvalSymlinks(manifestPath)
	if err != nil || !isWithinDir(realRoot, realManifest) {
		return false, "", ""
	}
	mStat, err := os.Stat(realManifest)
	if err != nil || mStat.IsDir() {
		return false, "", ""
	}

	skillsPath := filepath.Join(pstackRoot, "skills")
	realSkills, err := filepath.EvalSymlinks(skillsPath)
	if err != nil || !isWithinDir(realRoot, realSkills) {
		return false, "", ""
	}
	sStat, err := os.Stat(realSkills)
	if err != nil || !sStat.IsDir() {
		return false, "", ""
	}

	f, err := os.Open(realManifest)
	if err != nil {
		return false, "", ""
	}
	raw, readErr := io.ReadAll(io.LimitReader(f, 64*1024))
	_ = f.Close()
	if readErr != nil {
		return false, "", ""
	}

	var manifest struct {
		Name    string `json:"name"`
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return false, "", ""
	}

	return true, strings.TrimSpace(manifest.Version), skillsPath
}

// ScanAllSkillsCatalog aggregates skills from 3 controlled sources:
//  1. drive:  <driveDir>/skills/*/SKILL.md (ReadOnly: false, highest precedence)
//  2. pstack: ~/.gemini/config/plugins/pstack/skills/*/SKILL.md (ReadOnly: true)
//  3. global: ~/.gemini/config/skills/*/SKILL.md and ~/.gemini/antigravity/builtin/skills/*/SKILL.md
//     (filtering internal swarm components; ReadOnly: true).
func (s *Store) ScanAllSkillsCatalog(captainID string) ([]SkillCatalogItem, PstackStatus, error) {
	items := []SkillCatalogItem{}
	seenNames := make(map[string]bool)

	addUnique := func(batch []SkillCatalogItem) {
		for _, item := range batch {
			key := strings.ToLower(strings.TrimSpace(item.Name))
			if key == "" || seenNames[key] {
				continue
			}
			seenNames[key] = true
			items = append(items, item)
		}
	}

	// 1. Captain Drive skills (editable, highest priority).
	if strings.TrimSpace(captainID) != "" {
		driveItems, err := s.ScanSkillsCatalog(captainID)
		if err != nil {
			return nil, PstackStatus{}, err
		}
		addUnique(driveItems)
	}

	// 2 & 3. Local pstack + global & builtin readonly skills (30s TTL cached per home/pstack identity).
	detected, version, pstackSkillsDir := DetectPstackPlugin()
	pstackStatus := PstackStatus{
		Detected:  detected,
		Version:   version,
		SkillsDir: pstackSkillsDir,
	}
	homeKey := ""
	if home, err := userHomeDirFn(); err == nil && strings.TrimSpace(home) != "" {
		homeKey = filepath.Clean(home)
	}
	readonlyItems, pstackCount := scanReadonlySkillsCached(homeKey, pstackSkillsDir, detected, version)
	pstackStatus.SkillCount = pstackCount
	addUnique(readonlyItems)

	sort.SliceStable(items, func(i, j int) bool {
		li := strings.ToLower(items[i].Name)
		lj := strings.ToLower(items[j].Name)
		if li != lj {
			return li < lj
		}
		if items[i].Source != items[j].Source {
			return skillSourceRank(items[i].Source) < skillSourceRank(items[j].Source)
		}
		return items[i].Path < items[j].Path
	})

	return items, pstackStatus, nil
}

func scanReadonlySkillsCached(home, pstackSkillsDir string, detected bool, version string) ([]SkillCatalogItem, int) {
	key := readonlySkillsCacheKey{
		home:            home,
		pstackSkillsDir: pstackSkillsDir,
		detected:        detected,
		version:         version,
	}
	now := time.Now()

	readonlySkillsCacheMu.RLock()
	if entry, ok := readonlySkillsCache[key]; ok && now.Sub(entry.checkedAt) < pstackCacheTTL {
		cp := make([]SkillCatalogItem, len(entry.items))
		copy(cp, entry.items)
		pstackCount := entry.pstackCount
		readonlySkillsCacheMu.RUnlock()
		return cp, pstackCount
	}
	readonlySkillsCacheMu.RUnlock()

	var merged []SkillCatalogItem
	seen := make(map[string]bool)
	appendUnique := func(batch []SkillCatalogItem) {
		for _, item := range batch {
			k := strings.ToLower(strings.TrimSpace(item.Name))
			if k == "" || seen[k] {
				continue
			}
			seen[k] = true
			merged = append(merged, item)
		}
	}

	pstackCount := 0
	if detected && pstackSkillsDir != "" {
		pstackItems := scanSkillsDirectory(pstackSkillsDir, SkillSourcePstack, true, false)
		pstackCount = len(pstackItems)
		appendUnique(pstackItems)
	}
	if home != "" {
		globalDirs := []string{
			filepath.Join(home, ".gemini", "config", "skills"),
			filepath.Join(home, ".gemini", "antigravity", "builtin", "skills"),
		}
		for _, gd := range globalDirs {
			appendUnique(scanSkillsDirectory(gd, SkillSourceGlobal, true, true))
		}
	}

	stored := make([]SkillCatalogItem, len(merged))
	copy(stored, merged)

	readonlySkillsCacheMu.Lock()
	if len(readonlySkillsCache) >= 16 {
		clear(readonlySkillsCache)
	}
	readonlySkillsCache[key] = readonlySkillsCacheEntry{
		items:       stored,
		pstackCount: pstackCount,
		checkedAt:   time.Now(),
	}
	readonlySkillsCacheMu.Unlock()

	return merged, pstackCount
}

// ReadSkillContent safely reads the raw SKILL.md content of a skill from one of the
// 3 whitelisted sources ("drive", "pstack", "global"), blocking any path traversal or symlink escape.
func (s *Store) ReadSkillContent(captainID, source, name string) (SkillCatalogItem, string, error) {
	src := strings.ToLower(strings.TrimSpace(source))
	if src != SkillSourceDrive && src != SkillSourcePstack && src != SkillSourceGlobal {
		return SkillCatalogItem{}, "", fmt.Errorf("%w: unsupported skill source %q", ErrInvalidPath, source)
	}
	cleanName, err := validateSafeID(name, "skill name")
	if err != nil {
		return SkillCatalogItem{}, "", fmt.Errorf("%w: %v", ErrInvalidPath, err)
	}

	switch src {
	case SkillSourceDrive:
		if strings.TrimSpace(captainID) == "" {
			return SkillCatalogItem{}, "", fmt.Errorf("%w: captainId is required for drive skill", ErrInvalidPath)
		}
		driveItems, err := s.ScanSkillsCatalog(captainID)
		if err != nil {
			return SkillCatalogItem{}, "", err
		}
		for _, item := range driveItems {
			if strings.EqualFold(item.Name, cleanName) || strings.EqualFold(item.DirName, cleanName) {
				content, err := s.ReadDriveFile(captainID, item.Path)
				if err != nil {
					return SkillCatalogItem{}, "", err
				}
				return item, content, nil
			}
		}
		return SkillCatalogItem{}, "", fmt.Errorf("skill %q not found in source %q: %w", cleanName, src, os.ErrNotExist)

	case SkillSourcePstack:
		detected, _, pstackSkillsDir := DetectPstackPlugin()
		if !detected || pstackSkillsDir == "" {
			return SkillCatalogItem{}, "", fmt.Errorf("pstack plugin not detected: %w", os.ErrNotExist)
		}
		item, content, found, err := readSkillFromDirectory(pstackSkillsDir, SkillSourcePstack, true, false, cleanName)
		if err != nil {
			return SkillCatalogItem{}, "", err
		}
		if !found {
			return SkillCatalogItem{}, "", fmt.Errorf("skill %q not found in source %q: %w", cleanName, src, os.ErrNotExist)
		}
		return item, content, nil

	case SkillSourceGlobal:
		if isFilteredInternalGlobalSkill(cleanName) {
			return SkillCatalogItem{}, "", fmt.Errorf("skill %q not found in source %q: %w", cleanName, src, os.ErrNotExist)
		}
		home, err := userHomeDirFn()
		if err != nil || strings.TrimSpace(home) == "" {
			return SkillCatalogItem{}, "", fmt.Errorf("cannot resolve home dir: %w", os.ErrNotExist)
		}
		globalDirs := []string{
			filepath.Join(home, ".gemini", "config", "skills"),
			filepath.Join(home, ".gemini", "antigravity", "builtin", "skills"),
		}
		for _, gd := range globalDirs {
			item, content, found, rErr := readSkillFromDirectory(gd, SkillSourceGlobal, true, true, cleanName)
			if rErr != nil {
				return SkillCatalogItem{}, "", rErr
			}
			if found {
				return item, content, nil
			}
		}
		return SkillCatalogItem{}, "", fmt.Errorf("skill %q not found in source %q: %w", cleanName, src, os.ErrNotExist)
	}

	return SkillCatalogItem{}, "", fmt.Errorf("%w: unsupported skill source %q", ErrInvalidPath, source)
}

func skillSourceRank(source string) int {
	switch source {
	case SkillSourceDrive:
		return 0
	case SkillSourcePstack:
		return 1
	case SkillSourceGlobal:
		return 2
	default:
		return 3
	}
}

func isFilteredInternalGlobalSkill(name string) bool {
	return internalGlobalSkillDenylist[strings.ToLower(strings.TrimSpace(name))]
}

func classifySkillCategory(source, name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	if strings.HasPrefix(lower, "principle-") {
		return SkillCategoryPrinciple
	}
	if source == SkillSourceDrive || source == SkillSourceGlobal {
		return SkillCategoryCustom
	}
	if reviewSkillNames[lower] {
		return SkillCategoryReview
	}
	if researchSkillNames[lower] {
		return SkillCategoryResearch
	}
	if workflowSkillNames[lower] {
		return SkillCategoryWorkflow
	}
	if source == SkillSourcePstack {
		return SkillCategoryWorkflow
	}
	return SkillCategoryCustom
}

func scanSkillsDirectory(skillsDir, source string, readOnly, filterInternal bool) []SkillCatalogItem {
	info, err := os.Stat(skillsDir)
	if err != nil || !info.IsDir() {
		return nil
	}
	realRoot, err := filepath.EvalSymlinks(skillsDir)
	if err != nil {
		return nil
	}
	entries, err := os.ReadDir(realRoot)
	if err != nil {
		return nil
	}

	items := make([]SkillCatalogItem, 0, len(entries))
	for _, entry := range entries {
		subName := entry.Name()
		if subName == "" || subName == "." || subName == ".." || strings.Contains(subName, ".tmp.") {
			continue
		}
		if filterInternal && isFilteredInternalGlobalSkill(subName) {
			continue
		}
		subPath := filepath.Join(skillsDir, subName)
		resolvedSub, err := filepath.EvalSymlinks(subPath)
		if err != nil || !isWithinDir(realRoot, resolvedSub) {
			continue
		}
		subStat, err := os.Stat(resolvedSub)
		if err != nil || !subStat.IsDir() {
			continue
		}

		skillFilePath := filepath.Join(subPath, "SKILL.md")
		resolvedFile, err := filepath.EvalSymlinks(skillFilePath)
		if err != nil || !isWithinDir(realRoot, resolvedFile) {
			continue
		}
		fileStat, err := os.Stat(resolvedFile)
		if err != nil || fileStat.IsDir() {
			continue
		}

		f, err := os.Open(resolvedFile)
		if err != nil {
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, maxSkillFileReadLen))
		_ = f.Close()
		if readErr != nil {
			continue
		}

		name, desc := parseSkillFrontmatter(string(raw))
		if name == "" {
			name = subName
		}
		if filterInternal && isFilteredInternalGlobalSkill(name) {
			continue
		}
		items = append(items, SkillCatalogItem{
			Name:         name,
			Description:  desc,
			Path:         filepath.Clean(resolvedFile),
			DirName:      subName,
			Source:       source,
			Category:     classifySkillCategory(source, name),
			ReadOnly:     readOnly,
			SlashCommand: "/" + name,
		})
	}
	return items
}

func readSkillFromDirectory(skillsDir, source string, readOnly, filterInternal bool, targetName string) (SkillCatalogItem, string, bool, error) {
	info, err := os.Stat(skillsDir)
	if err != nil || !info.IsDir() {
		return SkillCatalogItem{}, "", false, nil
	}
	realRoot, err := filepath.EvalSymlinks(skillsDir)
	if err != nil {
		return SkillCatalogItem{}, "", false, nil
	}
	entries, err := os.ReadDir(realRoot)
	if err != nil {
		return SkillCatalogItem{}, "", false, nil
	}

	for _, entry := range entries {
		subName := entry.Name()
		if subName == "" || subName == "." || subName == ".." || strings.Contains(subName, ".tmp.") {
			continue
		}
		if filterInternal && isFilteredInternalGlobalSkill(subName) {
			continue
		}
		subPath := filepath.Join(skillsDir, subName)
		resolvedSub, err := filepath.EvalSymlinks(subPath)
		if err != nil || !isWithinDir(realRoot, resolvedSub) {
			continue
		}
		subStat, err := os.Stat(resolvedSub)
		if err != nil || !subStat.IsDir() {
			continue
		}

		skillFilePath := filepath.Join(subPath, "SKILL.md")
		resolvedFile, err := filepath.EvalSymlinks(skillFilePath)
		if err != nil || !isWithinDir(realRoot, resolvedFile) {
			continue
		}
		fileStat, err := os.Stat(resolvedFile)
		if err != nil || fileStat.IsDir() {
			continue
		}

		f, err := os.Open(resolvedFile)
		if err != nil {
			continue
		}
		raw, readErr := io.ReadAll(io.LimitReader(f, maxSkillFileReadLen))
		_ = f.Close()
		if readErr != nil {
			continue
		}

		content := string(raw)
		name, desc := parseSkillFrontmatter(content)
		if name == "" {
			name = subName
		}
		if filterInternal && isFilteredInternalGlobalSkill(name) {
			continue
		}
		if strings.EqualFold(name, targetName) || strings.EqualFold(subName, targetName) {
			item := SkillCatalogItem{
				Name:         name,
				Description:  desc,
				Path:         filepath.Clean(resolvedFile),
				DirName:      subName,
				Source:       source,
				Category:     classifySkillCategory(source, name),
				ReadOnly:     readOnly,
				SlashCommand: "/" + name,
			}
			return item, content, true, nil
		}
	}
	return SkillCatalogItem{}, "", false, nil
}

// parseSkillFrontmatter extracts name and description from YAML frontmatter (--- ... ---).
func parseSkillFrontmatter(content string) (string, string) {
	normalized := strings.ReplaceAll(content, "\r\n", "\n")
	normalized = strings.TrimPrefix(normalized, "\uFEFF")
	lines := strings.Split(normalized, "\n")
	if len(lines) < 3 || strings.TrimSpace(lines[0]) != "---" {
		return "", ""
	}
	endIdx := -1
	for i := 1; i < len(lines); i++ {
		trimmed := strings.TrimSpace(lines[i])
		if trimmed == "---" || trimmed == "..." {
			endIdx = i
			break
		}
	}
	if endIdx <= 1 {
		return "", ""
	}

	var name, description string
	for i := 1; i < endIdx; i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		// Skip indented continuation lines outside explicit block parsing.
		if strings.HasPrefix(line, " ") || strings.HasPrefix(line, "\t") {
			continue
		}
		colonIdx := strings.IndexByte(line, ':')
		if colonIdx <= 0 {
			continue
		}
		key := strings.ToLower(strings.TrimSpace(line[:colonIdx]))
		if key != "name" && key != "description" {
			continue
		}
		valRaw := strings.TrimSpace(line[colonIdx+1:])
		var val string
		if valRaw == "|" || valRaw == ">" || valRaw == "|-" || valRaw == ">-" {
			var blockLines []string
			for j := i + 1; j < endIdx; j++ {
				nextLine := lines[j]
				if strings.TrimSpace(nextLine) == "" {
					blockLines = append(blockLines, "")
					continue
				}
				if !strings.HasPrefix(nextLine, " ") && !strings.HasPrefix(nextLine, "\t") {
					break
				}
				blockLines = append(blockLines, strings.TrimSpace(nextLine))
				i = j
			}
			if strings.HasPrefix(valRaw, ">") {
				val = strings.TrimSpace(strings.Join(blockLines, " "))
			} else {
				val = strings.TrimSpace(strings.Join(blockLines, "\n"))
			}
		} else {
			val = unquoteYAMLValue(valRaw)
		}

		if key == "name" {
			name = val
		} else if key == "description" {
			description = val
		}
	}
	return name, description
}

func unquoteYAMLValue(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 {
		if (v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'') {
			return strings.TrimSpace(v[1 : len(v)-1])
		}
	}
	return v
}

func (s *Store) resolveDriveFilePath(captainID, relPath string, allowCreate bool) (string, string, error) {
	driveDir, err := s.CaptainDriveDir(captainID)
	if err != nil {
		return "", "", err
	}
	if allowCreate {
		if err := os.MkdirAll(driveDir, 0o755); err != nil {
			return "", "", fmt.Errorf("ensure drive dir: %w", err)
		}
	}

	raw := strings.TrimSpace(relPath)
	if raw == "" {
		return "", "", fmt.Errorf("%w: empty path", ErrInvalidPath)
	}
	if strings.ContainsRune(raw, '\x00') {
		return "", "", fmt.Errorf("%w: null byte in path", ErrInvalidPath)
	}
	// Reject absolute paths, leading slash/backslash, UNC paths, and Windows drive prefixes (e.g. C:foo).
	if filepath.IsAbs(raw) || strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, `\`) || filepath.VolumeName(raw) != "" {
		return "", "", fmt.Errorf("%w: absolute path not allowed", ErrPathEscape)
	}
	if len(raw) >= 2 && raw[1] == ':' {
		return "", "", fmt.Errorf("%w: drive-prefixed path not allowed", ErrPathEscape)
	}

	normalized := strings.ReplaceAll(raw, `\`, "/")
	segments := strings.Split(normalized, "/")
	cleanSegs := make([]string, 0, len(segments))
	for _, seg := range segments {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", "", fmt.Errorf("%w: parent traversal not allowed", ErrPathEscape)
		}
		if strings.ContainsAny(seg, `:*?"<>|`) {
			return "", "", fmt.Errorf("%w: illegal character in path segment", ErrInvalidPath)
		}
		cleanSegs = append(cleanSegs, seg)
	}
	if len(cleanSegs) == 0 {
		return "", "", fmt.Errorf("%w: empty normalized path", ErrInvalidPath)
	}

	relClean := filepath.Join(cleanSegs...)
	target := filepath.Join(driveDir, relClean)
	relCheck, err := filepath.Rel(driveDir, target)
	if err != nil || relCheck == "." || strings.HasPrefix(relCheck, "..") || filepath.IsAbs(relCheck) {
		return "", "", fmt.Errorf("%w: resolved outside drive", ErrPathEscape)
	}

	realRoot, err := filepath.EvalSymlinks(driveDir)
	if err != nil {
		return "", "", fmt.Errorf("resolve drive root: %w", err)
	}

	// Verify every existing prefix component does not traverse a symlink outside realRoot.
	cur := driveDir
	for _, seg := range cleanSegs {
		cur = filepath.Join(cur, seg)
		linfo, lerr := os.Lstat(cur)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				break
			}
			return "", "", lerr
		}
		if linfo.Mode()&os.ModeSymlink != 0 {
			resolved, rErr := filepath.EvalSymlinks(cur)
			if rErr != nil {
				// Reject dangling symlinks (cannot verify target stays inside drive).
				return "", "", fmt.Errorf("%w: dangling symlink rejected", ErrPathEscape)
			}
			if !isWithinDir(realRoot, resolved) {
				return "", "", fmt.Errorf("%w: symlink escapes drive root", ErrPathEscape)
			}
		}
	}

	if !allowCreate {
		realTarget, err := filepath.EvalSymlinks(target)
		if err != nil {
			return "", "", err
		}
		if !isWithinDir(realRoot, realTarget) || strings.EqualFold(realRoot, realTarget) {
			return "", "", fmt.Errorf("%w: target outside drive root", ErrPathEscape)
		}
	}

	return target, strings.Join(cleanSegs, "/"), nil
}

func isWithinDir(root, candidate string) bool {
	cleanRoot := filepath.Clean(root)
	cleanCand := filepath.Clean(candidate)
	if runtime.GOOS == "windows" {
		lowRoot := strings.ToLower(cleanRoot)
		lowCand := strings.ToLower(cleanCand)
		if lowCand == lowRoot {
			return true
		}
		sep := string(filepath.Separator)
		if !strings.HasSuffix(lowRoot, sep) {
			lowRoot += sep
		}
		return strings.HasPrefix(lowCand, lowRoot)
	}
	rel, err := filepath.Rel(cleanRoot, cleanCand)
	if err != nil {
		return false
	}
	return rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel))
}

// IsRestrictedSystemDir returns true if dir is a drive root or sensitive OS system directory
// (such as C:\, C:\Windows, System32, Program Files, Program Files (x86), ProgramData, or /etc).
func IsRestrictedSystemDir(dir string) bool {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return true
	}

	// Detect Windows drive roots even before filepath.Abs expands them (e.g. "C:", "C:\", "C:/").
	if isWindowsDriveRootRaw(trimmed) {
		return true
	}

	cleaned := filepath.Clean(trimmed)
	if abs, err := filepath.Abs(cleaned); err == nil {
		cleaned = filepath.Clean(abs)
	}

	// Normalize separators for cross-check.
	slash := strings.ReplaceAll(cleaned, `\`, "/")
	lowSlash := strings.ToLower(strings.TrimRight(slash, "/"))

	// Unix/POSIX root or core OS directories.
	if slash == "/" || lowSlash == "" {
		return true
	}
	// Windows drive root (e.g. "c:/" -> "c:").
	if len(lowSlash) == 2 && lowSlash[0] >= 'a' && lowSlash[0] <= 'z' && lowSlash[1] == ':' {
		return true
	}

	// Extract path after drive letter on Windows (e.g. "c:/windows/system32" -> "/windows/system32").
	pathNoVol := lowSlash
	if len(lowSlash) >= 2 && lowSlash[0] >= 'a' && lowSlash[0] <= 'z' && lowSlash[1] == ':' {
		pathNoVol = lowSlash[2:]
	}

	restrictedPrefixes := []string{
		"/windows",
		"/program files",
		"/program files (x86)",
		"/programdata",
		"/system volume information",
		"/$recycle.bin",
		"/recovery",
		"/boot",
		"/etc",
		"/usr",
		"/bin",
		"/sbin",
		"/lib",
		"/lib64",
		"/proc",
		"/sys",
		"/dev",
		"/system",
		"/library",
		"/applications",
		"/cores",
		"/private/etc",
		"/private/var/root",
		"/private/var/db",
	}
	for _, pref := range restrictedPrefixes {
		if pathNoVol == pref || strings.HasPrefix(pathNoVol, pref+"/") {
			return true
		}
	}

	// Exact root of /Users, /Volumes, or C:\Users (subdirs like C:\Users\alice\repo or /Volumes/WorkSSD/repo are allowed).
	if pathNoVol == "/users" || pathNoVol == "/volumes" {
		return true
	}

	// Also check runtime environment system directories on Windows.
	for _, envKey := range []string{"WINDIR", "SystemRoot", "ProgramFiles", "ProgramFiles(x86)", "ProgramData"} {
		if v := strings.TrimSpace(os.Getenv(envKey)); v != "" {
			if absEnv, err := filepath.Abs(v); err == nil {
				if isWithinDir(absEnv, cleaned) {
					return true
				}
			}
		}
	}

	return false
}

// ValidateWorkspaceDir ensures a user-bound project workspace directory is not a restricted OS folder,
// the bare user home root, Windows AppData (Roaming), or any hidden dot-directory (such as .agents, .claude, .git).
func ValidateWorkspaceDir(dir string) error {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" || strings.ContainsRune(trimmed, '\x00') {
		return errors.New("工作区路径不能为空")
	}
	if IsRestrictedSystemDir(trimmed) {
		return fmt.Errorf("禁止将受限系统目录作为工作区: %s", trimmed)
	}

	cleaned := filepath.Clean(trimmed)
	if abs, err := filepath.Abs(cleaned); err == nil {
		cleaned = filepath.Clean(abs)
	}

	if home, err := userHomeDirFn(); err == nil && strings.TrimSpace(home) != "" {
		absHome := filepath.Clean(strings.TrimSpace(home))
		if a, aErr := filepath.Abs(absHome); aErr == nil {
			absHome = filepath.Clean(a)
		}
		if samePathFold(cleaned, absHome) {
			return fmt.Errorf("禁止直接将用户主目录作为工作区，请选择具体的项目子目录: %s", cleaned)
		}
	}

	if runtime.GOOS == "windows" {
		if appData := strings.TrimSpace(os.Getenv("APPDATA")); appData != "" {
			if absAppData, err := filepath.Abs(appData); err == nil && isWithinDir(absAppData, cleaned) {
				return fmt.Errorf("禁止将系统应用配置目录作为工作区: %s", cleaned)
			}
		}
	}

	if hasDotPathSegment(cleaned) {
		return fmt.Errorf("禁止将隐藏或工具配置目录作为工作区: %s", cleaned)
	}
	return nil
}

func samePathFold(a, b string) bool {
	na := strings.TrimRight(strings.ReplaceAll(filepath.Clean(a), `\`, "/"), "/")
	nb := strings.TrimRight(strings.ReplaceAll(filepath.Clean(b), `\`, "/"), "/")
	return strings.EqualFold(na, nb)
}

func hasDotPathSegment(cleaned string) bool {
	slash := strings.ReplaceAll(filepath.Clean(cleaned), `\`, "/")
	if vol := filepath.VolumeName(cleaned); vol != "" {
		volSlash := strings.ReplaceAll(vol, `\`, "/")
		if strings.HasPrefix(strings.ToLower(slash), strings.ToLower(volSlash)) {
			slash = slash[len(volSlash):]
		}
	}
	for _, seg := range strings.Split(slash, "/") {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}

func isWindowsDriveRootRaw(raw string) bool {
	if len(raw) < 2 {
		return false
	}
	c := raw[0]
	if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')) || raw[1] != ':' {
		return false
	}
	rest := strings.Trim(raw[2:], `/\`)
	return rest == ""
}

func classifyDriveCategory(relSlash string) string {
	upper := strings.ToUpper(relSlash)
	switch {
	case upper == "AGENTS.MD":
		return "agents"
	case upper == "CREW.MD":
		return "crew"
	case upper == "NOTES.MD":
		return "notes"
	case upper == "DIGEST.MD":
		return "digest"
	case strings.HasPrefix(strings.ToLower(relSlash), "skills/") || strings.ToLower(relSlash) == "skills":
		return "skills"
	case strings.HasPrefix(strings.ToLower(relSlash), "reports/") || strings.ToLower(relSlash) == "reports":
		return "reports"
	default:
		return "other"
	}
}

func defaultAgentsTemplate(alias, description string) string {
	duty := strings.TrimSpace(description)
	if duty == "" {
		duty = "- （未指定特别职责，遵循通用船长调度规范）"
	}
	return fmt.Sprintf(`# %s · 船长调度宪章（AGENTS.md）

> 本文件仅由船长读取，用于约束调度纪律、审批边界与终验规范。

## 职责定位
%s

## 1. 严格调度分工原则
- 船长只做规划、拆单、派发、验收与汇总（可通过 Drive 工具查阅本船长文档与维护任务板）。
- 任何代码仓库扫描、读源码、改代码、编写长文档或跑构建/测试/Shell 命令，一律拆解为自包含 Brief，通过 `+"`dispatch_crew`"+` 异步派发给船员执行，严禁船长亲自下场操作代码仓库。
- 派发完毕立即回复用户结束当前回合，保持主对话框随时畅通、可随时插话调整方向。

## 2. 依赖与唤醒纪律
- 任务存在前置依赖时，使用 `+"`task_update`"+` 标注 `+"`status=\"waiting\"`"+` 与 `+"`blockedBy`"+`。
- 船员完工后自动唤醒船长时，先核对船员汇报、Drive 报告与 Diff 产物，再决定推进下游或向用户汇总汇报。

## 3. Poteto 核心工程编排纪律
- **先懂再改**：面对复杂或跨文件需求，先派 `+"`explorer`"+` 船员只读调研（`+"`/how`"+`、`+"`/blast-radius`"+`）或 `+"`architect`"+` 船员产出契约草图，再派 `+"`coder`"+` 船员在隔离 Worktree 中并行实现。
- **写审分离**：重要改动完工后，派独立 `+"`reviewer`"+` 船员执行 `+"`/thermos`"+` 或 `+"`/interrogate`"+` 独立审查，不以编写者自测替代审查门禁。
- **决策可审计**：复杂或多阶段任务的关键架构取舍，使用 `+"`drive_write(path=\"decisions.tsv\", append=true)`"+` 追加记录至 `+"`decisions.tsv`"+`。

## 4. 审批与安全边界
- 遵守用户设定的派发模式（丝滑异步或派发前确认）与命令审批策略。
- 禁止操作受限系统目录（如 Windows、System32、Program Files 或盘符根目录）。
`, alias, duty)
}

func defaultCrewTemplate(alias string) string {
	return fmt.Sprintf(`# %s · 船员协作铁律（CREW.md）

> 本文件会自动注入该船长麾下所有船员的系统提示词，请保持精炼且可落地。

## 1. 交付与边界
- 严格遵守任务 Brief 指定的文件所有权与工作目录，不擅自修改无关模块。
- **先懂再改**：动手前先通读受影响的接口与调用链，避免基于猜测做局部补丁。

## 2. 实证验收与工程质量（Poteto 核心纪律）
- **实证验收（`+"`prove-it-works`"+`）**：改动代码后必须运行对应的编译、测试或可观测验证命令获取真实输出，绝不凭臆测宣称通过。
- **根因修复（`+"`fix-root-causes`"+`）**：排查缺陷时追踪到问题首次发生的根因处修复，不靠掩盖症状的脆弱兜底糊弄过关。
- **代码去噪（`+"`/deslop`"+`）**：完工汇报前自查清理废话注释、死代码与无关改动，保持 Diff 精炼清晰。

## 3. 汇报格式
- 完工汇报需包含：修改的文件清单、关键设计/实现摘要、实际执行的验证命令及输出结论。
- 若遇到阻塞、契约冲突或超出权限的决策点，立即明确说明阻塞原因并等待船长或用户指示。

## 4. 临时文件与环境
- 优先复用本机现有工具链与缓存；任务创建的临时目录必须在结束前彻底回收。
`, alias)
}

func defaultNotesTemplate(alias string) string {
	return fmt.Sprintf(`# %s · 工作笔记与决策记录（NOTES.md）

> 记录跨任务复用的架构权衡、接口契约与环境注意事项。
> 任务实时状态请以任务板为准，此处仅引用任务编号（如 TSK-1），不重复抄写进度。

## 架构与契约备忘
- （暂无记录）
`, alias)
}

func defaultDigestTemplate(alias string) string {
	return fmt.Sprintf(`# %s · 最新工作简报（DIGEST.md）

> 面向用户的阶段性成果摘要与待决策事项。

## 当前概览
- 船长已就绪，等待下达目标。
`, alias)
}
