package main

import (
	"sync/atomic"
	"testing"

	"agy-captain-desktop/internal/remote"
)

func TestKeepAwakeGuardIdempotentAndLifecycleCloseDecision(t *testing.T) {
	var acquires atomic.Int32
	var releases atomic.Int32

	guard := NewKeepAwakeGuard(func() func() {
		acquires.Add(1)
		return func() {
			releases.Add(1)
		}
	})

	// Duplicate SetActive(true) only acquires once; SetActive(false) releases once.
	guard.SetActive(false)
	guard.SetActive(true)
	guard.SetActive(true)
	if acquires.Load() != 1 || releases.Load() != 0 {
		t.Fatalf("expected 1 acquire / 0 release, got %d / %d", acquires.Load(), releases.Load())
	}

	guard.SetActive(false)
	guard.Release()
	if acquires.Load() != 1 || releases.Load() != 1 {
		t.Fatalf("expected 1 acquire / 1 release, got %d / %d", acquires.Load(), releases.Load())
	}

	ctrl := NewDesktopLifecycleController()
	if !ctrl.ShouldHideOnClose(true) {
		t.Fatalf("expected ShouldHideOnClose(true) == true before BeginQuit")
	}
	if ctrl.ShouldHideOnClose(false) {
		t.Fatalf("expected ShouldHideOnClose(false) == false")
	}
	ctrl.BeginQuit()
	if ctrl.ShouldHideOnClose(true) {
		t.Fatalf("expected ShouldHideOnClose(true) == false after BeginQuit")
	}

	if got := formatTrayStatusLabel(remote.RemoteStatus{Enabled: false}); got != "手机远控：未启用" {
		t.Fatalf("unexpected disabled label: %q", got)
	}
	if got := formatTrayStatusLabel(remote.RemoteStatus{
		Enabled:           true,
		RelayState:        remote.RelayStateConnected,
		ActiveConnections: 2,
	}); got != "手机远控：已连接中继（2 台在线）" {
		t.Fatalf("unexpected connected label: %q", got)
	}
}
