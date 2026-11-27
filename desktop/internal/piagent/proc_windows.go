//go:build windows

package piagent

import (
	"context"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

// applyHideWindow configures the Windows subprocess to start without creating a console window.
func applyHideWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

// killProcessTree forcefully terminates a subprocess and any child processes on Windows.
func killProcessTree(cmd *exec.Cmd) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	pid := cmd.Process.Pid
	if pid > 0 {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		tk := exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
		applyHideWindow(tk)
		_ = tk.Run()
	}
	_ = cmd.Process.Kill()
}
