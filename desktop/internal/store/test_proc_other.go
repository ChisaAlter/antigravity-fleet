//go:build !windows

package store

import "os/exec"

func hideTestCmdWindow(_ *exec.Cmd) {}
