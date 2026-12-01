package harness

import (
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
)

func TestResolveExplicitRuntime(t *testing.T) {
	root := t.TempDir()
	binJS := filepath.Join(root, "apps", "cli", "lib", "bin.js")
	writeTestFile(t, binJS, "// bin\n")
	writeTestFile(t, filepath.Join(root, "apps", "web", "dist", "index.html"), "<html></html>\n")
	node := filepath.Join(t.TempDir(), "node.exe")
	writeTestFile(t, node, "")
	home := filepath.Join(t.TempDir(), "home")
	patch := filepath.Join(t.TempDir(), "overlay.patch.yml")
	writeTestFile(t, patch, "patch: true\n")

	plan, err := Resolve(LaunchOptions{
		HarnessRoot: root,
		NodeBin:     node,
		Host:        "127.0.0.1",
		Port:        4180,
		Home:        home,
		PatchFiles:  []string{patch},
		ExtraEnv:    []string{"CAPTAIN_TEST=1"},
	}, 4180)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if plan.Command != node {
		t.Fatalf("Command = %q, want %q", plan.Command, node)
	}
	wantPrefix := []string{binJS, "web", "--patch", patch, "--host", "127.0.0.1", "--port", "4180", "--no-open"}
	if !slices.Equal(plan.Args, wantPrefix) {
		t.Fatalf("Args = %#v, want %#v", plan.Args, wantPrefix)
	}
	env := strings.Join(plan.Env, "\n")
	for _, want := range []string{"DSH_HOME=" + home, "DSH_HARNESS_ROOT=" + root, "CAPTAIN_TEST=1"} {
		if !strings.Contains(env, want) {
			t.Fatalf("Env missing %q", want)
		}
	}
	for _, unwanted := range []string{"ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ASAR"} {
		if strings.Contains(env, unwanted) {
			t.Fatalf("Env must strip %s", unwanted)
		}
	}
}

func TestParseReadyAndRedactLine(t *testing.T) {
	const line = `dsh web: http://127.0.0.1:3180/?token=secret-token`
	ready, ok := ParseReady(line)
	if !ok {
		t.Fatal("ParseReady did not recognize the ready line")
	}
	if ready != "http://127.0.0.1:3180/?token=secret-token" {
		t.Fatalf("ready = %q", ready)
	}
	redacted := redactLine(line)
	if strings.Contains(redacted, "secret-token") || !strings.Contains(redacted, "token=[redacted]") {
		t.Fatalf("redactLine = %q", redacted)
	}
}

func TestFreePortScansConfiguredRange(t *testing.T) {
	port, err := FreePort("127.0.0.1", 24180)
	if err != nil {
		t.Fatalf("FreePort: %v", err)
	}
	if port < 24180 || port >= 24180+portScanRange {
		t.Fatalf("port %d outside scan range", port)
	}
	listen, err := net.Listen("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatalf("selected port is not free: %v", err)
	}
	_ = listen.Close()
}

func writeTestFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}
