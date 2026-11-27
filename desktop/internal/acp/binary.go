package acp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	defaultAntigravityCLIPath = `C:\AI\antigravity-cli\antigravity.exe`
	versionProbeTimeout       = 8 * time.Second
)

var electronGUIArtifacts = []string{
	"resources.pak",
	"chrome_100_percent.pak",
	"chrome_200_percent.pak",
	"v8_context_snapshot.bin",
	"snapshot_blob.bin",
	filepath.Join("resources", "app.asar"),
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
//  3. antigravity.exe in PATH
//  4. C:\AI\antigravity-cli\antigravity.exe
//  5. %LOCALAPPDATA%\Programs\antigravity-cli\antigravity.exe
func FindAntigravityBinary(override string) (binPath string, version string, err error) {
	if trimmed := strings.TrimSpace(override); trimmed != "" {
		validated, valErr := ValidateAntigravityBinary(trimmed)
		if valErr != nil {
			return "", "", valErr
		}
		ver, probeErr := probeBinaryVersion(validated)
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
		ver, probeErr := probeBinaryVersion(validated)
		if probeErr != nil {
			rejectionReasons = append(rejectionReasons, fmt.Sprintf("%s: %v", validated, probeErr))
			continue
		}
		return validated, ver, nil
	}

	if len(rejectionReasons) > 0 {
		return "", "", fmt.Errorf("no valid Antigravity CLI binary found (%s)", strings.Join(rejectionReasons, "; "))
	}
	return "", "", errors.New("antigravity.exe CLI binary not found in AGY_CLI_PATH, PATH, C:\\AI\\antigravity-cli, or %LOCALAPPDATA%\\Programs\\antigravity-cli")
}

func collectAntigravityCandidates() []string {
	var candidates []string
	seen := make(map[string]struct{})
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		key := strings.ToLower(filepath.Clean(p))
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		candidates = append(candidates, p)
	}

	if envPath := os.Getenv("AGY_CLI_PATH"); envPath != "" {
		add(envPath)
	}
	if inPath, err := exec.LookPath("antigravity.exe"); err == nil {
		add(inPath)
	}
	add(defaultAntigravityCLIPath)

	if localAppData := strings.TrimSpace(os.Getenv("LOCALAPPDATA")); localAppData != "" {
		add(filepath.Join(localAppData, "Programs", "antigravity-cli", "antigravity.exe"))
	} else if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		add(filepath.Join(home, "AppData", "Local", "Programs", "antigravity-cli", "antigravity.exe"))
	}

	return candidates
}

func probeBinaryVersion(binPath string) (string, error) {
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
