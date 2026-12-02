//go:build windows

package worktree

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"syscall"
	"unsafe"
)

var (
	kernel32DLL              = syscall.NewLazyDLL("kernel32.dll")
	procGetDiskFreeSpaceExW  = kernel32DLL.NewProc("GetDiskFreeSpaceExW")
)

func applyHideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}

// getDiskFreeSpaceBytes returns available free bytes for the volume hosting path.
func getDiskFreeSpaceBytes(path string) (uint64, error) {
	vol := filepath.VolumeName(path)
	target := path
	if vol != "" {
		target = vol + `\`
	}
	ptr, err := syscall.UTF16PtrFromString(target)
	if err != nil {
		return 0, fmt.Errorf("convert volume path %q: %w", target, err)
	}
	var freeBytesAvailable uint64
	var totalNumberOfBytes uint64
	var totalNumberOfFreeBytes uint64
	r1, _, callErr := procGetDiskFreeSpaceExW.Call(
		uintptr(unsafe.Pointer(ptr)),
		uintptr(unsafe.Pointer(&freeBytesAvailable)),
		uintptr(unsafe.Pointer(&totalNumberOfBytes)),
		uintptr(unsafe.Pointer(&totalNumberOfFreeBytes)),
	)
	if r1 == 0 {
		return 0, fmt.Errorf("GetDiskFreeSpaceExW(%q): %w", target, callErr)
	}
	return freeBytesAvailable, nil
}
