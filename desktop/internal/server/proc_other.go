//go:build !windows

package server

import "os/exec"

func applyHideWindow(_ *exec.Cmd) {}
