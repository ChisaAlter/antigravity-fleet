//go:build windows

package acp

import (
	"os/exec"
	"strconv"
	"syscall"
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
		tk := exec.Command("taskkill", "/PID", strconv.Itoa(pid), "/T", "/F")
		applyHideWindow(tk)
		_ = tk.Run()
	}
	_ = cmd.Process.Kill()
}
