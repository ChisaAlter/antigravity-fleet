package acp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	legacyAntigravityCLIPath = `C:\AI\antigravity-cli\antigravity.exe`
	versionProbeTimeout      = 8 * time.Second
)

var (
	lookPathFn     = exec.LookPath
	probeVersionFn = probeBinaryVersion
)

var electronGUIArtifacts = []string{
	"resources.pak",
	"chrome_100_percent.pak",
	"chrome_200_percent.pak",
	"v8_context_snapshot.bin",
	"snapshot_blob.bin",
	filepath.Join("resources", "app.asar"),
	filepath.Join("..", "Resources", "app.asar"),
	filepath.Join("..", "Resources", "electron.asar"),
	filepath.Join("..", "Frameworks", "Electron Framework.framework"),
}

// isElectronDesktopGUI returns true if the executable resides in a directory
// containing Electron desktop GUI assets (such as resources.pak), preventing
// accidental launch of the desktop IDE executable instead of the standalone CLI.
func isElectronDesktopGUI(binPath string) bool {
	if strings.TrimSpace(binPath) == "" {
		return false
	}
	dir := filepath.Dir(binPath)
	for _, artifact := range electronGUIArtifacts {
		if _, err := os.Stat(filepath.Join(dir, artifact)); err == nil {
			return true
		}
	}
	return false
}

// ValidateAntigravityBinary verifies that binPath points to an existing file
// and is not an Electron desktop GUI binary.
func ValidateAntigravityBinary(binPath string) (string, error) {
	cleaned := strings.TrimSpace(binPath)
	if cleaned == "" {
		return "", errors.New("antigravity binary path is empty")
	}
	abs, err := filepath.Abs(cleaned)
	if err != nil {
		abs = filepath.Clean(cleaned)
	}
	info, err := os.Stat(abs)
	if err != nil {
		return "", fmt.Errorf("antigravity binary not accessible at %s: %w", abs, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("antigravity binary path %s is a directory", abs)
	}
	if isElectronDesktopGUI(abs) {
		return "", fmt.Errorf("rejected Electron desktop GUI binary at %s (found Electron GUI resources such as resources.pak)", abs)
	}
	return abs, nil
}

// FindAntigravityBinary locates the standalone Antigravity CLI executable and probes its version.
// Search order:
//  1. explicit override (errors immediately if invalid or an Electron GUI binary)
//  2. AGY_CLI_PATH environment variable
//  3. agy.exe / agy in PATH
//  4. antigravity.exe / antigravity in PATH
//  5. %LOCALAPPDATA%\Programs\antigravity-cli\{agy,antigravity}.exe
//  6. ~/.local/bin/{agy,antigravity}.exe
//  7. C:\AI\antigravity-cli\antigravity.exe (legacy fallback)
func FindAntigravityBinary(override string) (binPath string, version string, err error) {
	if trimmed := strings.TrimSpace(override); trimmed != "" {
		validated, valErr := ValidateAntigravityBinary(trimmed)
		if valErr != nil {
			return "", "", valErr
		}
		ver, probeErr := probeVersionFn(validated)
		if probeErr != nil {
			return "", "", probeErr
		}
		return validated, ver, nil
	}

	candidates := collectAntigravityCandidates()
	var rejectionReasons []string

	for _, candidate := range candidates {
		if strings.TrimSpace(candidate) == "" {
			continue
		}
		validated, valErr := ValidateAntigravityBinary(candidate)
		if valErr != nil {
			if _, statErr := os.Stat(candidate); statErr == nil {
				rejectionReasons = append(rejectionReasons, valErr.Error())
			}
			continue
		}
		ver, probeErr := probeVersionFn(validated)
		if probeErr != nil {
			rejectionReasons = append(rejectionReasons, fmt.Sprintf("%s: %v", validated, probeErr))
			continue
		}
		return validated, ver, nil
	}

	if len(rejectionReasons) > 0 {
		return "", "", fmt.Errorf("no valid Antigravity CLI binary found (%s)", strings.Join(rejectionReasons, "; "))
	}
	if runtime.GOOS == "windows" {
		return "", "", errors.New("official Antigravity CLI (agy / antigravity.exe) not found in AGY_CLI_PATH, PATH, %LOCALAPPDATA%\\Programs\\antigravity-cli, ~/.local/bin, or C:\\AI\\antigravity-cli")
	}
	return "", "", errors.New("official Antigravity CLI (agy / antigravity) not found in AGY_CLI_PATH, PATH, /opt/homebrew/bin, /usr/local/bin, ~/.local/bin, or ~/.antigravity/bin")
}

func collectAntigravityCandidates() []string {
	var candidates []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		key := filepath.Clean(p)
		if runtime.GOOS == "windows" {
			key = strings.ToLower(key)
		}
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		candidates = append(candidates, p)
	}

	if envPath := os.Getenv("AGY_CLI_PATH"); envPath != "" {
		add(envPath)
	}

	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		home = ""
	} else {
		home = strings.TrimSpace(home)
	}

	if runtime.GOOS == "windows" {
		for _, cmdName := range []string{"agy.exe", "agy", "antigravity.exe", "antigravity"} {
			if inPath, err := lookPathFn(cmdName); err == nil {
				add(inPath)
			}
		}

		localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA"))
		if localAppData == "" && home != "" {
			localAppData = filepath.Join(home, "AppData", "Local")
		}
		if localAppData != "" {
			add(filepath.Join(localAppData, "Programs", "antigravity-cli", "agy.exe"))
			add(filepath.Join(localAppData, "Programs", "antigravity-cli", "antigravity.exe"))
		}

		if home != "" {
			add(filepath.Join(home, ".local", "bin", "agy.exe"))
			add(filepath.Join(home, ".local", "bin", "antigravity.exe"))
		}

		add(legacyAntigravityCLIPath)
		return candidates
	}

	for _, cmdName := range []string{"agy", "antigravity"} {
		if inPath, err := lookPathFn(cmdName); err == nil {
			add(inPath)
		}
	}
	for _, sysDir := range []string{"/opt/homebrew/bin", "/usr/local/bin"} {
		add(filepath.Join(sysDir, "agy"))
		add(filepath.Join(sysDir, "antigravity"))
	}
	if home != "" {
		add(filepath.Join(home, ".local", "bin", "agy"))
		add(filepath.Join(home, ".local", "bin", "antigravity"))
		add(filepath.Join(home, ".antigravity", "bin", "agy"))
		add(filepath.Join(home, ".antigravity", "bin", "antigravity"))
		if runtime.GOOS == "darwin" {
			add(filepath.Join(home, "Library", "Application Support", "antigravity-cli", "agy"))
			add(filepath.Join(home, "Library", "Application Support", "antigravity-cli", "antigravity"))
		}
	}

	return candidates
}

type cachedBinaryVersion struct {
	size        int64
	modTimeNano int64
	version     string
}

type binaryVersionFlight struct {
	done    chan struct{}
	version string
	err     error
}

var (
	versionCacheMu sync.Mutex
	versionCache   = make(map[string]cachedBinaryVersion)
	versionFlights = make(map[string]*binaryVersionFlight)
)

func binaryCacheKey(binPath string) string {
	key := filepath.Clean(binPath)
	if abs, err := filepath.Abs(key); err == nil {
		key = filepath.Clean(abs)
	}
	if runtime.GOOS == "windows" {
		key = strings.ToLower(key)
	}
	return key
}

func probeBinaryVersion(binPath string) (string, error) {
	key := binaryCacheKey(binPath)
	for {
		if info, statErr := os.Stat(binPath); statErr == nil {
			versionCacheMu.Lock()
			if entry, ok := versionCache[key]; ok &&
				entry.size == info.Size() &&
				entry.modTimeNano == info.ModTime().UnixNano() {
				versionCacheMu.Unlock()
				return entry.version, nil
			}
			if flight, ok := versionFlights[key]; ok {
				versionCacheMu.Unlock()
				<-flight.done
				return flight.version, flight.err
			}
			flight := &binaryVersionFlight{done: make(chan struct{})}
			versionFlights[key] = flight
			versionCacheMu.Unlock()

			ver, err := runBinaryVersionProbe(binPath)

			versionCacheMu.Lock()
			delete(versionFlights, key)
			if err == nil {
				if postInfo, postErr := os.Stat(binPath); postErr == nil {
					versionCache[key] = cachedBinaryVersion{
						size:        postInfo.Size(),
						modTimeNano: postInfo.ModTime().UnixNano(),
						version:     ver,
					}
				}
			}
			flight.version = ver
			flight.err = err
			close(flight.done)
			versionCacheMu.Unlock()
			return ver, err
		}

		return runBinaryVersionProbe(binPath)
	}
}

func runBinaryVersionProbe(binPath string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), versionProbeTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, binPath, "--version")
	applyHideWindow(cmd)
	out, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("failed to probe version via %s --version: %w", binPath, err)
	}
	return strings.TrimSpace(string(out)), nil
}
