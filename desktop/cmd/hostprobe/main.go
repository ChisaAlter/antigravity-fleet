package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"agy-captain-desktop/internal/dshrpc"
	"agy-captain-desktop/internal/harness"
	"agy-captain-desktop/internal/paths"
)

const probeHomeMarker = ".captain-hostprobe-owned"

func main() {
	os.Exit(run())
}

// stringListFlag collects a repeatable string flag into a slice.
type stringListFlag []string

func (f *stringListFlag) String() string { return strings.Join(*f, ",") }

func (f *stringListFlag) Set(value string) error {
	if strings.TrimSpace(value) == "" {
		return fmt.Errorf("value must not be empty")
	}
	*f = append(*f, value)
	return nil
}

func run() int {
	hostFlag := flag.String("host", "127.0.0.1", "Host bind address")
	portFlag := flag.Int("port", 3180, "first Host port to try; the supervisor scans 50 ports")
	dshRootFlag := flag.String("dsh-root", "", "override deepseek-harness tree (CAPTAIN_DSH_ROOT wins when the flag is empty)")
	nodeBinFlag := flag.String("node-bin", "", "override Node.js executable (CAPTAIN_NODE_BIN wins when the flag is empty)")
	homeFlag := flag.String("home", "", "isolated DSH_HOME directory; default is a unique %TEMP%/captain-m1-home/run-* directory")
	timeoutFlag := flag.Duration("timeout", 2*time.Minute, "overall Host ready timeout")
	createSessionFlag := flag.Bool("create-session", true, "create one blank session after listing; no prompt or model invocation")
	var patchFlags stringListFlag
	flag.Var(&patchFlags, "patch", "cordis patch overlay file (repeatable); passed to Host boot as --patch")
	var linkPluginFlags stringListFlag
	flag.Var(&linkPluginFlags, "link-plugin", "built plugin source directory (repeatable); junctioned into the probe profile node_modules before boot")
	captainProbeFlag := flag.Bool("captain-probe", false, "probe the dsh-captain plugin RPC surface (captain/create, captain/list, captain/reports)")
	modelProbeFlag := flag.Bool("model-probe", false, "run one tiny real model prompt and wait for the assistant answer")
	crewProbeFlag := flag.Bool("crew-probe", false, "drive one real captain crew_dispatch loop with parent completion delivery")
	credentialHomeFlag := flag.String("credential-home", "", "explicit source DSH_HOME for -inherit-credential; default searches Desktop Harness home then ~/.dsh")
	var inheritCredentialFlags stringListFlag
	flag.Var(&inheritCredentialFlags, "inherit-credential", "credential reference name to copy redacted from a user DSH credential store into the throwaway probe home (repeatable)")
	flag.Parse()

	harnessRuntime, err := paths.ResolveHarnessRoot(*dshRootFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: resolve harness root: %v\n", err)
		return 1
	}
	nodeRuntime, err := paths.ResolveNodeBin(*nodeBinFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: resolve node: %v\n", err)
		return 1
	}
	version, err := paths.HarnessVersion(harnessRuntime.Path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: %v\n", err)
		return 1
	}

	home, cleanupHome, err := prepareProbeHome(*homeFlag)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: prepare DSH_HOME: %v\n", err)
		return 1
	}
	cleanupNeeded := true
	defer func() {
		if !cleanupNeeded {
			return
		}
		if err := cleanupHome(); err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: cleanup DSH_HOME %s: %v\n", home, err)
		}
	}()

	fmt.Printf("hostprobe: harness_root=%s source=%s\n", harnessRuntime.Path, harnessRuntime.Source)
	fmt.Printf("hostprobe: node_bin=%s source=%s\n", nodeRuntime.Path, nodeRuntime.Source)
	fmt.Printf("hostprobe: host_version=%s\n", version)
	fmt.Printf("hostprobe: dsh_home=%s\n", home)

	if err := inheritCredentials(home, inheritCredentialFlags, *credentialHomeFlag); err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: inherit credentials: %v\n", err)
		return 1
	}

	// Plugin links must exist before the boot-time resolution scan, so they are
	// created after the probe home exists but before the supervisor starts. The
	// unlink defer is registered after the home-cleanup defer, so it runs first.
	unlinkPlugins, err := linkPluginsIntoProfile(home, linkPluginFlags)
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: link plugins: %v\n", err)
		return 1
	}
	defer func() {
		if err := unlinkPlugins(); err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: unlink plugins: %v\n", err)
		}
	}()

	supervisor := harness.New(harness.Options{
		Launch: harness.LaunchOptions{
			HarnessRoot: harnessRuntime.Path,
			NodeBin:     nodeRuntime.Path,
			Host:        *hostFlag,
			Port:        *portFlag,
			Home:        home,
			PatchFiles:  patchFlags,
			ExtraEnv: []string{
				"DSH_TELEMETRY_DISABLED=1",
				"NODE_NO_WARNINGS=1",
			},
		},
		ReadyTimeout: *timeoutFlag,
	})
	defer supervisor.Stop()

	supervisor.Start()
	readyCtx, readyCancel := context.WithTimeout(context.Background(), *timeoutFlag)
	err = supervisor.WaitReady(readyCtx, 0)
	readyCancel()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: Host did not become ready: %v\n", err)
		printRecentLogs(supervisor.Logs())
		return 1
	}
	status := supervisor.Status()
	cookieState := "absent"
	if status.Endpoint.Cookie != "" {
		cookieState = "present"
	}
	fmt.Printf("hostprobe: endpoint=%s port=%d auth_cookie=%s\n", status.Endpoint.Origin, status.Port, cookieState)

	rpcEndpoint := dshrpc.Endpoint{Origin: status.Endpoint.Origin, Cookie: status.Endpoint.Cookie}
	client := &dshrpc.Client{Endpoint: rpcEndpoint}
	rpcCtx, rpcCancel := context.WithTimeout(context.Background(), 20*time.Second)
	sessions, err := client.ListSessions(rpcCtx)
	rpcCancel()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: rpc session/list failed: %v\n", err)
		printRecentLogs(supervisor.Logs())
		return 1
	}
	fmt.Printf("hostprobe: rpc session/list ok sessions=%d%s\n", len(sessions.Items), formatSessionIDs(sessions.Items, 5))

	mux := &dshrpc.Mux{Endpoint: rpcEndpoint}
	eventsReady, err := probeEvents(client, mux, 12*time.Second)
	_ = mux.Close()
	if err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: mux $events failed: %v\n", err)
		printRecentLogs(supervisor.Logs())
		return 1
	}
	fmt.Printf("hostprobe: mux $events ready client_id=%s host_home=%s\n", eventsReady.ClientID, eventsReady.Host.Home)

	createdSessionID := ""
	if *createSessionFlag {
		createCtx, createCancel := context.WithTimeout(context.Background(), 20*time.Second)
		created, err := client.CreateSession(createCtx, dshrpc.SessionCreateRequest{})
		createCancel()
		if err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: rpc session/create failed: %v\n", err)
			printRecentLogs(supervisor.Logs())
			return 1
		}
		createdSessionID = created.SessionID
		fmt.Printf("hostprobe: rpc session/create ok session_id=%s blank_no_model_invocation=true\n", created.SessionID)

		listCtx, listCancel := context.WithTimeout(context.Background(), 20*time.Second)
		sessions, err = client.ListSessions(listCtx)
		listCancel()
		if err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: rpc session/list after create failed: %v\n", err)
			printRecentLogs(supervisor.Logs())
			return 1
		}
		createdItem := findSessionItem(sessions.Items, created.SessionID)
		if createdItem == nil {
			fmt.Fprintf(os.Stderr, "hostprobe: created session %s missing from session/list after create\n", created.SessionID)
			return 1
		}
		fmt.Printf("hostprobe: rpc session/list after_create ok sessions=%d%s created_blank=%t created_running=%t\n",
			len(sessions.Items), formatSessionIDs(sessions.Items, 5), createdItem.Blank, createdItem.Running)
	}

	if (*modelProbeFlag || *crewProbeFlag) && createdSessionID == "" {
		fmt.Fprintln(os.Stderr, "hostprobe: -model-probe/-crew-probe require -create-session")
		return 1
	}

	if *modelProbeFlag {
		if err := probeModelLoop(client, createdSessionID); err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: %v\n", err)
			printRecentLogs(supervisor.Logs())
			return 1
		}
	}

	var captain captainView
	if *captainProbeFlag || *crewProbeFlag {
		createdCaptain, err := probeCaptain(client, createdSessionID)
		if err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: %v\n", err)
			printRecentLogs(supervisor.Logs())
			return 1
		}
		captain = createdCaptain
	}

	if *crewProbeFlag {
		if err := probeCrewLoop(client, captain.ID, createdSessionID); err != nil {
			fmt.Fprintf(os.Stderr, "hostprobe: %v\n", err)
			printRecentLogs(supervisor.Logs())
			return 1
		}
	}

	supervisor.Stop()
	if err := cleanupHome(); err != nil {
		fmt.Fprintf(os.Stderr, "hostprobe: cleanup DSH_HOME %s: %v\n", home, err)
		cleanupNeeded = false
		return 1
	}
	cleanupNeeded = false
	fmt.Printf("hostprobe: cleanup dsh_home=removed\n")
	fmt.Printf("hostprobe: ok\n")
	return 0
}

func probeEvents(client *dshrpc.Client, mux *dshrpc.Mux, timeout time.Duration) (dshrpc.EventsReady, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	readyCh := make(chan dshrpc.EventsReady, 1)
	errCh := make(chan error, 1)
	handler := dshrpc.EventsFuncs{
		Ready: func(ready dshrpc.EventsReady) {
			select {
			case readyCh <- ready:
			default:
			}
		},
	}
	go func() {
		errCh <- client.FollowEvents(ctx, mux, handler)
	}()

	select {
	case ready := <-readyCh:
		cancel()
		select {
		case err := <-errCh:
			if err != nil && !errors.Is(err, context.Canceled) {
				return dshrpc.EventsReady{}, fmt.Errorf("$events follower failed after ready: %w", err)
			}
		case <-time.After(2 * time.Second):
			return dshrpc.EventsReady{}, fmt.Errorf("$events follower did not stop after cancellation")
		}
		return ready, nil
	case err := <-errCh:
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return dshrpc.EventsReady{}, fmt.Errorf("$events ended before ready: %w", err)
		}
		return dshrpc.EventsReady{}, err
	case <-ctx.Done():
		return dshrpc.EventsReady{}, fmt.Errorf("$events did not send ready within %s", timeout)
	}
}

func prepareProbeHome(requested string) (string, func() error, error) {
	var home string
	var base string
	createdHome := false
	if strings.TrimSpace(requested) != "" {
		abs, err := filepath.Abs(requested)
		if err != nil {
			return "", nil, err
		}
		home = abs
		entries, readErr := os.ReadDir(home)
		switch {
		case readErr == nil && len(entries) > 0:
			return "", nil, fmt.Errorf("requested home is not empty: %s", home)
		case readErr == nil:
			// An explicitly supplied empty directory is adopted only after the
			// ownership marker is written; it is not removed if setup fails first.
		case os.IsNotExist(readErr):
			createdHome = true
		case readErr != nil:
			return "", nil, readErr
		}
		if err := os.MkdirAll(home, 0o755); err != nil {
			return "", nil, err
		}
	} else {
		base = filepath.Join(os.TempDir(), "captain-m1-home")
		if err := os.MkdirAll(base, 0o755); err != nil {
			return "", nil, err
		}
		created, err := os.MkdirTemp(base, "run-")
		if err != nil {
			return "", nil, err
		}
		home = created
		createdHome = true
	}

	marker := filepath.Join(home, probeHomeMarker)
	if err := os.WriteFile(marker, []byte("created by hostprobe; safe to remove with this directory\n"), 0o600); err != nil {
		if createdHome {
			_ = os.RemoveAll(home)
		}
		return "", nil, err
	}
	cleanup := func() error {
		if _, err := os.Stat(marker); err != nil {
			return fmt.Errorf("ownership marker missing for %s: %w", home, err)
		}
		if err := os.RemoveAll(home); err != nil {
			return err
		}
		if base != "" {
			// Remove the shared probe parent only while it is empty. Other concurrent
			// probe runs keep their own run-* directories and are not touched.
			_ = os.Remove(base)
		}
		return nil
	}
	return home, cleanup, nil
}

func findSessionItem(items []dshrpc.SessionListItem, sessionID string) *dshrpc.SessionListItem {
	for i := range items {
		if items[i].SessionID == sessionID {
			return &items[i]
		}
	}
	return nil
}

func formatSessionIDs(items []dshrpc.SessionListItem, limit int) string {
	if len(items) == 0 || limit <= 0 {
		return ""
	}
	ids := make([]string, 0, min(len(items), limit))
	for i, item := range items {
		if i >= limit {
			break
		}
		ids = append(ids, item.SessionID)
	}
	suffix := ""
	if len(items) > limit {
		suffix = ",..."
	}
	return " ids=" + strings.Join(ids, ",") + suffix
}

func printRecentLogs(lines []string) {
	const maxLines = 30
	if len(lines) == 0 {
		fmt.Fprintln(os.Stderr, "hostprobe: Host log: <no output>")
		return
	}
	start := 0
	if len(lines) > maxLines {
		start = len(lines) - maxLines
	}
	fmt.Fprintf(os.Stderr, "hostprobe: recent Host log (%d/%d lines):\n", len(lines)-start, len(lines))
	for _, line := range lines[start:] {
		fmt.Fprintf(os.Stderr, "  %s\n", line)
	}
}
