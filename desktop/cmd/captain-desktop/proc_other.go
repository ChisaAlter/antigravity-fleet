//go:build !windows

package main

import "os/exec"

func hideCmdWindow(_ *exec.Cmd) {}
