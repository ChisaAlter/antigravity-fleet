//go:build windows

package harness

import (
	"context"
	"os/exec"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const taskkillTimeout = 5 * time.Second

// childJob owns a Windows Job Object configured with KILL_ON_JOB_CLOSE so the
// Host process tree dies together on stop, failure, or desktop process exit.
type childJob struct {
	mu     sync.Mutex
	handle windows.Handle
}

func bindChildJob(cmd *exec.Cmd) *childJob {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil
	}
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&limits)),
		uint32(unsafe.Sizeof(limits)),
	); err != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	err = windows.AssignProcessToJobObject(job, process)
	_ = windows.CloseHandle(process)
	if err != nil {
		_ = windows.CloseHandle(job)
		return nil
	}
	return &childJob{handle: job}
}

func (j *childJob) terminate() error {
	if j == nil {
		return nil
	}
	j.mu.Lock()
	handle := j.handle
	j.mu.Unlock()
	if handle == 0 {
		return nil
	}
	return windows.TerminateJobObject(handle, 1)
}

func (j *childJob) close() {
	if j == nil {
		return
	}
	j.mu.Lock()
	handle := j.handle
	j.handle = 0
	j.mu.Unlock()
	if handle != 0 {
		_ = windows.CloseHandle(handle)
	}
}

// configureChildProcess hides the runtime console before its first instruction.
// Ordinary console descendants inherit this hidden console even when a Node
// package does not pass windowsHide.
func configureChildProcess(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.HideWindow = true
	cmd.SysProcAttr.CreationFlags &^= 0x08000000 | 0x00000008 // CREATE_NO_WINDOW | DETACHED_PROCESS
	cmd.SysProcAttr.CreationFlags |= 0x00000010               // CREATE_NEW_CONSOLE, SW_HIDE
}

func terminateWithJob(cmd *exec.Cmd, job *childJob, force bool) error {
	if job != nil {
		if err := job.terminate(); err == nil {
			return nil
		}
	}
	return terminateProcessTree(cmd, force)
}

// terminateProcessTree force-ends the child tree; force is ignored because a
// hidden console cannot receive taskkill's close request.
func terminateProcessTree(cmd *exec.Cmd, _ bool) error {
	if cmd == nil || cmd.Process == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), taskkillTimeout)
	defer cancel()
	kill := exec.CommandContext(ctx, "taskkill", "/PID", strconv.Itoa(cmd.Process.Pid), "/T", "/F")
	kill.WaitDelay = 2 * time.Second
	if kill.SysProcAttr == nil {
		kill.SysProcAttr = &syscall.SysProcAttr{}
	}
	kill.SysProcAttr.HideWindow = true
	return kill.Run()
}
