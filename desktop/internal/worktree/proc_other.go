//go:build !windows

package worktree

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
)

func applyHideWindow(_ *exec.Cmd) {}

// getDiskFreeSpaceBytes returns available free bytes for the filesystem hosting path.
func getDiskFreeSpaceBytes(path string) (uint64, error) {
	target := filepath.Clean(path)
	if abs, err := filepath.Abs(target); err == nil {
		target = abs
	}
	for {
		if _, err := os.Stat(target); err == nil {
			break
		}
		parent := filepath.Dir(target)
		if parent == target {
			break
		}
		target = parent
	}

	var st syscall.Statfs_t
	if err := syscall.Statfs(target, &st); err != nil {
		return 0, fmt.Errorf("statfs(%q): %w", target, err)
	}
	return uint64(st.Bavail) * uint64(st.Bsize), nil
}
