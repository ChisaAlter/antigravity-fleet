package main

import (
	"os"
	"path/filepath"
	"testing"
)

func writePluginSource(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "lib"), 0o755); err != nil {
		t.Fatal(err)
	}
	manifest := `{"name":"` + filepath.Base(dir) + `","version":"0.1.0","type":"module","main":"lib/index.js"}`
	if err := os.WriteFile(filepath.Join(dir, "package.json"), []byte(manifest), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "lib", "index.js"), []byte("export default class X {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLinkPluginsIntoProfileLifecycle(t *testing.T) {
	source := filepath.Join(t.TempDir(), "dsh-probe-plugin")
	writePluginSource(t, source)
	home := t.TempDir()

	cleanup, err := linkPluginsIntoProfile(home, []string{source})
	if err != nil {
		t.Fatalf("linkPluginsIntoProfile: %v", err)
	}
	target := filepath.Join(home, "profiles", "web", "node_modules", "dsh-probe-plugin")
	resolved, err := os.Readlink(target)
	if err != nil {
		t.Fatalf("linked entry is not a readable link: %v", err)
	}
	if resolved == "" {
		t.Fatal("link target is empty")
	}
	// The plugin must be readable through the link, exactly what the Host
	// resolution scan does when discovering linked profile roots.
	if _, err := os.Stat(filepath.Join(target, "lib", "index.js")); err != nil {
		t.Fatalf("plugin not readable through link: %v", err)
	}

	if err := cleanup(); err != nil {
		t.Fatalf("cleanup: %v", err)
	}
	if _, err := os.Lstat(target); !os.IsNotExist(err) {
		t.Fatalf("link still present after cleanup: %v", err)
	}
	// Cleanup must remove only the link, never the source it pointed at.
	if _, err := os.Stat(filepath.Join(source, "lib", "index.js")); err != nil {
		t.Fatalf("plugin source was touched by cleanup: %v", err)
	}
}

func TestLinkPluginsIntoProfileRejectsNameMismatch(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "dir-name")
	if err := os.MkdirAll(filepath.Join(source, "lib"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "package.json"), []byte(`{"name":"other-name"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "lib", "index.js"), []byte("export {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := linkPluginsIntoProfile(t.TempDir(), []string{source}); err == nil {
		t.Fatal("directory/manifest name mismatch must fail loud")
	}
}

func TestLinkPluginsIntoProfileRejectsUnbuilt(t *testing.T) {
	source := filepath.Join(t.TempDir(), "dsh-probe-plugin")
	if err := os.MkdirAll(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "package.json"), []byte(`{"name":"dsh-probe-plugin"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := linkPluginsIntoProfile(t.TempDir(), []string{source}); err == nil {
		t.Fatal("unbuilt plugin (no lib/index.js) must fail loud")
	}
}

func TestLinkPluginsIntoProfileNoopWithoutSources(t *testing.T) {
	cleanup, err := linkPluginsIntoProfile(t.TempDir(), nil)
	if err != nil {
		t.Fatalf("empty sources must not fail: %v", err)
	}
	if err := cleanup(); err != nil {
		t.Fatalf("noop cleanup: %v", err)
	}
}
