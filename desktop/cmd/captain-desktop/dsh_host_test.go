package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"agy-captain-desktop/internal/harness"
	"agy-captain-desktop/internal/store"
)

func TestResolveDSHHomeStaysInsideDesktopDataDir(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "captain-data")
	got := resolveDSHHome(dataDir)
	want := filepath.Join(store.ResolveDataDir(dataDir), "dsh-home")
	if got != want {
		t.Fatalf("resolveDSHHome() = %q, want %q", got, want)
	}
}

func TestNewDesktopHostPreparesStableHomeWithoutStartingProcess(t *testing.T) {
	dataDir := filepath.Join(t.TempDir(), "captain-data")
	host := newDesktopHost(dataDir)
	defer func() { _ = host.Stop() }()

	home := resolveDSHHome(dataDir)
	if info, err := os.Stat(home); err != nil || !info.IsDir() {
		t.Fatalf("DSH home was not prepared at %s: %v", home, err)
	}
	if host.supervisor == nil {
		t.Fatal("newDesktopHost did not construct a supervisor")
	}
	if got := host.supervisor.Status().State; got != harness.Stopped {
		t.Fatalf("supervisor state before Start = %s, want stopped", got)
	}
}

func TestSupervisedHostBridgeExplicitStates(t *testing.T) {
	t.Run("stopped", func(t *testing.T) {
		bridge := &supervisedHostBridge{supervisor: harness.New(harness.Options{})}
		_, err := bridge.Endpoint()
		if err == nil || !strings.Contains(err.Error(), "host is stopped") {
			t.Fatalf("Endpoint error = %v, want stopped state error", err)
		}
		if got := bridge.Snapshot().State; got != "stopped" {
			t.Fatalf("Snapshot state = %q, want stopped", got)
		}
	})

	t.Run("startup preparation failure", func(t *testing.T) {
		bridge := &supervisedHostBridge{startErr: errors.New("prepare DSH_HOME failed")}
		_, err := bridge.Endpoint()
		if err == nil || !strings.Contains(err.Error(), "startup preparation failed") {
			t.Fatalf("Endpoint error = %v, want startup preparation error", err)
		}
		snapshot := bridge.Snapshot()
		if snapshot.State != "failed" || !strings.Contains(snapshot.Error, "prepare DSH_HOME failed") {
			t.Fatalf("unexpected failure snapshot: %#v", snapshot)
		}
	})
}
