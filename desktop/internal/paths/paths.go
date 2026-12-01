// Package paths resolves Captain's external runtime locations without copying them.
package paths

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	// EnvDSHRoot overrides the deepseek-harness tree used by the desktop shell.
	EnvDSHRoot = "CAPTAIN_DSH_ROOT"
	// EnvNodeBin overrides the Node.js executable used to run the Harness CLI.
	EnvNodeBin = "CAPTAIN_NODE_BIN"
)

// DevelopmentHarnessRoot is the existing read-only checkout used during M1.
// Packaged builds never rely on it because runtime/deepseek-harness wins first.
const DevelopmentHarnessRoot = `C:\AI\Deepseek-Harness-Desktop\vendor\deepseek-harness`

// RuntimeFile describes one resolved runtime file or directory.
type RuntimeFile struct {
	Path   string
	Source string
}

// ResolveHarnessRoot resolves the deepseek-harness tree in deployment order:
// explicit override/environment, runtime/deepseek-harness beside the executable,
// then the read-only development checkout. Missing overrides are errors; missing
// optional candidates fall through.
func ResolveHarnessRoot(override string) (RuntimeFile, error) {
	if trimmed := strings.TrimSpace(override); trimmed != "" {
		return existingDir(trimmed, "override")
	}
	if env := strings.TrimSpace(os.Getenv(EnvDSHRoot)); env != "" {
		return existingDir(env, EnvDSHRoot)
	}
	if exeDir := executableDir(); exeDir != "" {
		candidate := filepath.Join(exeDir, "runtime", "deepseek-harness")
		if isDir(candidate) {
			return RuntimeFile{Path: candidate, Source: "executable runtime/deepseek-harness"}, nil
		}
	}
	if isDir(DevelopmentHarnessRoot) {
		return RuntimeFile{Path: DevelopmentHarnessRoot, Source: "development fallback"}, nil
	}
	return RuntimeFile{}, fmt.Errorf("deepseek-harness runtime not found; set %s or place runtime/deepseek-harness beside the executable", EnvDSHRoot)
}

// ResolveNodeBin resolves Node.js. CAPTAIN_NODE_BIN wins; packaged builds then
// use runtime/node beside the executable, while development falls back to PATH
// and the standard Windows Program Files install locations.
func ResolveNodeBin(override string) (RuntimeFile, error) {
	if trimmed := strings.TrimSpace(override); trimmed != "" {
		return existingFile(trimmed, "override")
	}
	if env := strings.TrimSpace(os.Getenv(EnvNodeBin)); env != "" {
		return existingFile(env, EnvNodeBin)
	}
	if exeDir := executableDir(); exeDir != "" {
		candidate := filepath.Join(exeDir, "runtime", "node", nodeExecutableName())
		if isFile(candidate) {
			return RuntimeFile{Path: candidate, Source: "executable runtime/node"}, nil
		}
	}
	if bin, err := exec.LookPath("node"); err == nil && isFile(bin) {
		return RuntimeFile{Path: bin, Source: "PATH"}, nil
	}
	if runtime.GOOS == "windows" {
		for _, dir := range windowsProgramFilesDirs() {
			candidate := filepath.Join(dir, "nodejs", "node.exe")
			if isFile(candidate) {
				return RuntimeFile{Path: candidate, Source: "Program Files"}, nil
			}
		}
	}
	return RuntimeFile{}, errors.New("Node.js not found; install Node.js 24+ or set CAPTAIN_NODE_BIN")
}

// HarnessVersion reads the version field of the resolved deepseek-harness tree.
func HarnessVersion(root string) (string, error) {
	path := filepath.Join(root, "package.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read harness package.json: %w", err)
	}
	var pkg struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(raw, &pkg); err != nil {
		return "", fmt.Errorf("parse harness package.json: %w", err)
	}
	if strings.TrimSpace(pkg.Version) == "" {
		return "", fmt.Errorf("harness package.json has no version: %s", path)
	}
	return pkg.Version, nil
}

func executableDir() string {
	exe, err := os.Executable()
	if err != nil || strings.TrimSpace(exe) == "" {
		return ""
	}
	return filepath.Dir(exe)
}

func nodeExecutableName() string {
	if runtime.GOOS == "windows" {
		return "node.exe"
	}
	return "node"
}

func windowsProgramFilesDirs() []string {
	seen := make(map[string]struct{})
	var dirs []string
	for _, value := range []string{
		os.Getenv("ProgramFiles"),
		os.Getenv("ProgramFiles(x86)"),
		`C:\Program Files`,
		`C:\Program Files (x86)`,
	} {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		if _, ok := seen[trimmed]; ok {
			continue
		}
		seen[trimmed] = struct{}{}
		dirs = append(dirs, trimmed)
	}
	return dirs
}

func existingDir(path, source string) (RuntimeFile, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = filepath.Clean(path)
	}
	if !isDir(abs) {
		return RuntimeFile{}, fmt.Errorf("%s deepseek-harness root is not a directory: %s", source, abs)
	}
	return RuntimeFile{Path: abs, Source: source}, nil
}

func existingFile(path, source string) (RuntimeFile, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = filepath.Clean(path)
	}
	if !isFile(abs) {
		return RuntimeFile{}, fmt.Errorf("%s Node.js executable is not a file: %s", source, abs)
	}
	if strings.Contains(strings.ToLower(filepath.Base(abs)), "electron") {
		return RuntimeFile{}, fmt.Errorf("%s Node.js executable looks like Electron: %s", source, abs)
	}
	return RuntimeFile{Path: abs, Source: source}, nil
}

func isDir(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

func isFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
