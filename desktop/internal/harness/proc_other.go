//go:build !windows

package harness

import (
	"os/exec"
	"syscall"
)

type childJob struct{}

func bindChildJob(*exec.Cmd) *childJob { return nil }
func (*childJob) terminate() error     { return nil }
func (*childJob) close()               {}

// configureChildProcess puts the child in its own process group so stopping it
// also stops Node processes started below it.
func configureChildProcess(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func terminateWithJob(cmd *exec.Cmd, _ *childJob, force bool) error {
	return terminateProcessTree(cmd, force)
}

func terminateProcessTree(cmd *exec.Cmd, force bool) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	signal := syscall.SIGTERM
	if force {
		signal = syscall.SIGKILL
	}
	return syscall.Kill(-cmd.Process.Pid, signal)
}
