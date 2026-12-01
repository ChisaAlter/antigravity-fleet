package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
)

// linkPluginsIntoProfile junctions each plugin source directory into the probe
// profile's node_modules (<home>/profiles/web/node_modules/<basename>) so the
// Host boot-time resolution scan discovers it as a linked profile root. The
// profile directory tree tolerates pre-existing content: initProfile only
// fills in missing files. The returned cleanup removes the links themselves
// (never their targets) and must run before the probe home is removed.
func linkPluginsIntoProfile(home string, sources []string) (func() error, error) {
	cleanupNoop := func() error { return nil }
	if len(sources) == 0 {
		return cleanupNoop, nil
	}
	modulesDir := filepath.Join(home, "profiles", "web", "node_modules")
	linked := []string{}
	cleanup := func() error {
		var firstErr error
		for i := len(linked) - 1; i >= 0; i-- {
			if err := os.Remove(linked[i]); err != nil && !os.IsNotExist(err) && firstErr == nil {
				firstErr = fmt.Errorf("remove plugin link %s: %w", linked[i], err)
			}
		}
		return firstErr
	}
	for _, source := range sources {
		abs, err := filepath.Abs(source)
		if err != nil {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("resolve plugin source %q: %w", source, err)
		}
		info, err := os.Stat(abs)
		if err != nil || !info.IsDir() {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("plugin source is not a directory: %s", abs)
		}
		manifestPath := filepath.Join(abs, "package.json")
		manifestRaw, err := os.ReadFile(manifestPath)
		if err != nil {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("plugin source missing package.json: %s", abs)
		}
		var manifest struct {
			Name string `json:"name"`
		}
		if err := json.Unmarshal(manifestRaw, &manifest); err != nil {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("plugin manifest unreadable: %s: %w", manifestPath, err)
		}
		name := filepath.Base(abs)
		if manifest.Name != name {
			// The loader resolves the link by its node_modules entry name, so a
			// mismatch guarantees the patch row cannot resolve. Fail loud here.
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("plugin directory name %q does not match manifest name %q: %s", name, manifest.Name, abs)
		}
		if _, err := os.Stat(filepath.Join(abs, "lib", "index.js")); err != nil {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("plugin is not built (lib/index.js missing): %s", abs)
		}
		target := filepath.Join(modulesDir, name)
		if _, err := os.Lstat(target); err == nil {
			_ = cleanup()
			return cleanupNoop, fmt.Errorf("refusing to replace existing profile node_modules entry: %s", target)
		} else if !os.IsNotExist(err) {
			_ = cleanup()
			return cleanupNoop, err
		}
		if err := os.MkdirAll(modulesDir, 0o755); err != nil {
			_ = cleanup()
			return cleanupNoop, err
		}
		if err := symlinkDir(abs, target); err != nil {
			_ = cleanup()
			return cleanupNoop, err
		}
		linked = append(linked, target)
		fmt.Printf("hostprobe: linked plugin %s -> %s\n", target, abs)
	}
	return cleanup, nil
}

// symlinkDir creates a directory link at target pointing at source: an NTFS
// junction on Windows (no SeCreateSymbolicLinkPrivilege required, matching
// Electron's fs.symlinkSync(..., 'junction')), a symlink elsewhere.
func symlinkDir(source, target string) error {
	if runtime.GOOS == "windows" {
		cmd := exec.Command("cmd", "/c", "mklink", "/J", target, source)
		out, err := cmd.CombinedOutput()
		if err != nil {
			return fmt.Errorf("mklink /J %s -> %s: %w (%s)", target, source, err, string(out))
		}
		return nil
	}
	if err := os.Symlink(source, target); err != nil {
		return fmt.Errorf("symlink %s -> %s: %w", target, source, err)
	}
	return nil
}
