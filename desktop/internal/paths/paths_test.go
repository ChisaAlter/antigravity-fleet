package paths

import (
	"os"
	"path/filepath"
	"testing"
)

func TestResolveHarnessRootExplicitOverride(t *testing.T) {
	root := t.TempDir()
	resolved, err := ResolveHarnessRoot(root)
	if err != nil {
		t.Fatalf("ResolveHarnessRoot: %v", err)
	}
	if resolved.Path != root || resolved.Source != "override" {
		t.Fatalf("resolved = %#v", resolved)
	}
}

func TestResolveHarnessRootRejectsMissingOverride(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing")
	if _, err := ResolveHarnessRoot(missing); err == nil {
		t.Fatal("missing override must fail")
	}
}

func TestResolveNodeBinExplicitOverride(t *testing.T) {
	node := filepath.Join(t.TempDir(), "node.exe")
	if err := os.WriteFile(node, []byte(""), 0o600); err != nil {
		t.Fatal(err)
	}
	resolved, err := ResolveNodeBin(node)
	if err != nil {
		t.Fatalf("ResolveNodeBin: %v", err)
	}
	if resolved.Path != node || resolved.Source != "override" {
		t.Fatalf("resolved = %#v", resolved)
	}
}

func TestHarnessVersion(t *testing.T) {
	root := t.TempDir()
	content := []byte(`{"name":"deepseek-harness","version":"1.2.3"}`)
	if err := os.WriteFile(filepath.Join(root, "package.json"), content, 0o600); err != nil {
		t.Fatal(err)
	}
	version, err := HarnessVersion(root)
	if err != nil {
		t.Fatalf("HarnessVersion: %v", err)
	}
	if version != "1.2.3" {
		t.Fatalf("version = %q", version)
	}
}
