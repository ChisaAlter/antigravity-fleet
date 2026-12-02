//go:build darwin

package main

import (
	"context"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const darwinLoginShellTimeout = 1500 * time.Millisecond

// ensureRuntimePath enriches PATH on macOS when launched from Finder/Dock (which omits
// Homebrew, npm/nvm, and ~/.local/bin from the default launchd GUI environment).
func ensureRuntimePath() {
	shell := strings.TrimSpace(os.Getenv("SHELL"))
	if shell == "" {
		shell = "/bin/zsh"
	}

	var loginPath string
	ctx, cancel := context.WithTimeout(context.Background(), darwinLoginShellTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, shell, "-lc", `printf "__CAPTAIN_PATH_BEGIN__%s__CAPTAIN_PATH_END__" "$PATH"`)
	cmd.Stdin = nil
	cmd.Stderr = io.Discard
	if out, err := cmd.Output(); err == nil {
		loginPath = extractMarkedPath(string(out), darwinPathStartMarker, darwinPathEndMarker)
	}

	extraDirs := []string{
		"/opt/homebrew/bin",
		"/opt/homebrew/sbin",
		"/usr/local/bin",
		"/usr/local/sbin",
	}
	if home, err := os.UserHomeDir(); err == nil {
		home = strings.TrimSpace(home)
		if home != "" {
			extraDirs = append(extraDirs,
				filepath.Join(home, ".local", "bin"),
				filepath.Join(home, ".antigravity", "bin"),
				filepath.Join(home, "bin"),
			)
		}
	}

	merged := mergePathEntries(os.Getenv("PATH"), loginPath, extraDirs, os.PathListSeparator, func(dir string) bool {
		info, err := os.Stat(dir)
		return err == nil && info.IsDir()
	})
	if merged != "" {
		_ = os.Setenv("PATH", merged)
	}
}
