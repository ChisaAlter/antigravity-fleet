package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrepareProbeHomeDefaultCleanup(t *testing.T) {
	home, cleanup, err := prepareProbeHome("")
	if err != nil {
		t.Fatalf("prepareProbeHome: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, probeHomeMarker)); err != nil {
		t.Fatalf("ownership marker missing: %v", err)
	}
	if err := cleanup(); err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if _, err := os.Stat(home); !os.IsNotExist(err) {
		t.Fatalf("home still exists or stat failed unexpectedly: %v", err)
	}
}

func TestPrepareProbeHomeRejectsNonEmptyExplicitHome(t *testing.T) {
	home := t.TempDir()
	keeper := filepath.Join(home, "keep.txt")
	if err := os.WriteFile(keeper, []byte("do not delete"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := prepareProbeHome(home); err == nil {
		t.Fatal("non-empty explicit home must fail")
	}
	if _, err := os.Stat(keeper); err != nil {
		t.Fatalf("pre-existing file was touched: %v", err)
	}
}
