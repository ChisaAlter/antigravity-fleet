//go:build windows

package store

import (
	"os/exec"
	"syscall"
)

func hideTestCmdWindow(cmd *exec.Cmd) {
	if cmd == nil {
		return
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
