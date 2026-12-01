package harness

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"agy-captain-desktop/internal/paths"
)

// portScanRange is how many ports after the configured one are tried.
const portScanRange = 50

// LaunchOptions selects the Harness launcher and its process environment.
type LaunchOptions struct {
	// HarnessRoot is the deepseek-harness tree. Empty uses Captain's runtime resolution.
	HarnessRoot string
	// NodeBin is the Node.js executable. Empty uses Captain's runtime resolution.
	NodeBin string
	// Host and Port are where dsh web listens; Port is the first one tried.
	Host string
	Port int
	// Home is the isolated DSH_HOME for this desktop-owned Host.
	Home string
	// WorkingDir is the child working directory when it exists.
	WorkingDir string
	// PatchFiles are absolute paths passed as repeated --patch flags.
	PatchFiles []string
	// SkipUserPlugins starts dsh in plugin recovery mode.
	SkipUserPlugins bool
	// ExtraEnv is appended to the child environment.
	ExtraEnv []string
}

// Plan is one resolved Host command line.
type Plan struct {
	Command     string
	Args        []string
	Env         []string
	Source      string
	Host        string
	Port        int
	HarnessRoot string
	NodeBin     string
}

// Resolve validates the runtime and builds one launch plan for port.
func Resolve(o LaunchOptions, port int) (Plan, error) {
	var err error
	o, err = normalizeLaunchOptions(o)
	if err != nil {
		return Plan{}, err
	}
	if o.Host == "" {
		o.Host = "127.0.0.1"
	}
	if port <= 0 || port > 65535 {
		return Plan{}, fmt.Errorf("invalid harness port %d", port)
	}

	root := o.HarnessRoot
	rootSource := "configured HarnessRoot"
	if root == "" {
		resolved, err := paths.ResolveHarnessRoot("")
		if err != nil {
			return Plan{}, err
		}
		root = resolved.Path
		rootSource = resolved.Source
	}
	binJS := filepath.Join(root, "apps", "cli", "lib", "bin.js")
	if info, err := os.Stat(binJS); err != nil || !info.Mode().IsRegular() {
		return Plan{}, fmt.Errorf("deepseek-harness CLI missing at %s", binJS)
	}
	webIndex := filepath.Join(root, "apps", "web", "dist", "index.html")
	if info, err := os.Stat(webIndex); err != nil || !info.Mode().IsRegular() {
		return Plan{}, fmt.Errorf("deepseek-harness web assets missing at %s", webIndex)
	}

	node := o.NodeBin
	nodeSource := "configured NodeBin"
	if node == "" {
		resolved, err := paths.ResolveNodeBin("")
		if err != nil {
			return Plan{}, err
		}
		node = resolved.Path
		nodeSource = resolved.Source
	}

	args := []string{binJS, "web"}
	if o.SkipUserPlugins {
		args = append(args, "--skip-user-plugins")
	}
	for _, patch := range o.PatchFiles {
		if patch != "" {
			args = append(args, "--patch", patch)
		}
	}
	args = append(args, "--host", o.Host, "--port", strconv.Itoa(port), "--no-open")

	return Plan{
		Command:     node,
		Args:        args,
		Env:         childEnv(o, root),
		Source:      fmt.Sprintf("%s; node %s", rootSource, nodeSource),
		Host:        o.Host,
		Port:        port,
		HarnessRoot: root,
		NodeBin:     node,
	}, nil
}

func normalizeLaunchOptions(o LaunchOptions) (LaunchOptions, error) {
	for _, path := range []*string{&o.HarnessRoot, &o.NodeBin, &o.Home, &o.WorkingDir} {
		if strings.TrimSpace(*path) == "" {
			*path = ""
			continue
		}
		absolute, err := filepath.Abs(*path)
		if err != nil {
			return LaunchOptions{}, fmt.Errorf("resolve launch path %q: %w", *path, err)
		}
		*path = absolute
	}
	o.PatchFiles = append([]string(nil), o.PatchFiles...)
	for i, patch := range o.PatchFiles {
		if strings.TrimSpace(patch) == "" {
			o.PatchFiles[i] = ""
			continue
		}
		absolute, err := filepath.Abs(patch)
		if err != nil {
			return LaunchOptions{}, fmt.Errorf("resolve patch path %q: %w", patch, err)
		}
		if info, err := os.Stat(absolute); err != nil || !info.Mode().IsRegular() {
			return LaunchOptions{}, fmt.Errorf("patch file missing: %s", absolute)
		}
		o.PatchFiles[i] = absolute
	}
	return o, nil
}

// childEnv inherits the desktop environment while replacing the Host-specific
// variables and removing Electron's Node compatibility switches.
func childEnv(o LaunchOptions, harnessRoot string) []string {
	env := make([]string, 0, len(os.Environ())+6)
	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		switch strings.ToUpper(key) {
		case "DSH_HOME", "DSH_HARNESS_ROOT", "ELECTRON_RUN_AS_NODE", "ELECTRON_NO_ASAR":
			continue
		}
		env = append(env, kv)
	}
	if o.Home != "" {
		env = append(env, "DSH_HOME="+o.Home)
	}
	if harnessRoot != "" {
		env = append(env, "DSH_HARNESS_ROOT="+harnessRoot)
	}
	env = append(env, "npm_config_yes=true", "npm_config_update_notifier=false")
	env = append(env, o.ExtraEnv...)
	return env
}

// FreePort returns the first port from start on host that accepts a listener.
func FreePort(host string, start int) (int, error) {
	if host == "" {
		host = "127.0.0.1"
	}
	if start <= 0 {
		start = 3080
	}
	for port := start; port < start+portScanRange && port <= 65535; port++ {
		listener, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
		if err == nil {
			_ = listener.Close()
			return port, nil
		}
	}
	return 0, fmt.Errorf("no free port in %d-%d on %s", start, start+portScanRange-1, host)
}

// readyLine matches the line dsh web prints once it serves.
var readyLine = regexp.MustCompile(`dsh web:\s*(https?://\S+)`)

// ParseReady returns the URL in a `dsh web: <url>` line.
func ParseReady(line string) (string, bool) {
	match := readyLine.FindStringSubmatch(line)
	if match == nil {
		return "", false
	}
	return match[1], true
}
