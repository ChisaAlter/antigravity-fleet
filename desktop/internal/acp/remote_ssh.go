package acp

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const (
	defaultRemoteBin        = "antigravity"
	defaultRemoteSSHTimeout = 15 * time.Second
)

// RemoteSSHConfig configures launching an official `antigravity acp --stdio` session
// on a remote host via the local `ssh` binary.
type RemoteSSHConfig struct {
	Host             string   `json:"host"`                   // e.g. user@cloud-dev.example.com or ssh config alias
	Port             int      `json:"port,omitempty"`         // default 22 (omitted when 0 so ssh config Port applies)
	IdentityFile     string   `json:"identityFile,omitempty"` // optional private key path
	RemoteBin        string   `json:"remoteBin,omitempty"`    // default "antigravity"
	ExtraArgs        []string `json:"extraArgs,omitempty"`
	Sandbox          bool     `json:"sandbox,omitempty"`
	DisableTelemetry bool     `json:"disableTelemetry,omitempty"`
}

var (
	sshLookPathFn = exec.LookPath
	sshExecCmdFn  = func(ctx context.Context, name string, args ...string) *exec.Cmd {
		cmd := exec.CommandContext(ctx, name, args...)
		applyHideWindow(cmd)
		return cmd
	}
)

// IsRemoteSSHAvailable reports whether a local `ssh` binary is available in PATH.
func IsRemoteSSHAvailable() bool {
	_, err := sshLookPathFn("ssh")
	return err == nil
}

// ValidateRemoteSSHConfig validates and normalizes cfg, rejecting any characters or
// directives that could lead to shell or SSH option injection.
func ValidateRemoteSSHConfig(cfg RemoteSSHConfig) (RemoteSSHConfig, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		return RemoteSSHConfig{}, errors.New("remote ssh host is empty")
	}
	if strings.HasPrefix(host, "-") {
		return RemoteSSHConfig{}, fmt.Errorf("remote ssh host must not start with '-': %q", host)
	}
	if err := validateSafeSSHHost(host); err != nil {
		return RemoteSSHConfig{}, err
	}

	if cfg.Port < 0 || cfg.Port > 65535 {
		return RemoteSSHConfig{}, fmt.Errorf("remote ssh port out of range (0..65535): %d", cfg.Port)
	}

	idFile := strings.TrimSpace(cfg.IdentityFile)
	if idFile != "" {
		if strings.HasPrefix(idFile, "-") {
			return RemoteSSHConfig{}, fmt.Errorf("remote ssh identityFile must not start with '-': %q", idFile)
		}
		if err := validateNoShellInjection(idFile, "identityFile"); err != nil {
			return RemoteSSHConfig{}, err
		}
	}

	remoteBin := strings.TrimSpace(cfg.RemoteBin)
	if remoteBin == "" {
		remoteBin = defaultRemoteBin
	}
	if strings.HasPrefix(remoteBin, "-") {
		return RemoteSSHConfig{}, fmt.Errorf("remote ssh remoteBin must not start with '-': %q", remoteBin)
	}
	if err := validateSafeRemoteBin(remoteBin); err != nil {
		return RemoteSSHConfig{}, err
	}

	var extraArgs []string
	if len(cfg.ExtraArgs) > 0 {
		extraArgs = make([]string, 0, len(cfg.ExtraArgs))
		for _, raw := range cfg.ExtraArgs {
			arg := strings.TrimSpace(raw)
			if arg == "" {
				continue
			}
			if err := validateSafeSSHExtraArg(arg); err != nil {
				return RemoteSSHConfig{}, err
			}
			extraArgs = append(extraArgs, arg)
		}
	}

	return RemoteSSHConfig{
		Host:             host,
		Port:             cfg.Port,
		IdentityFile:     idFile,
		RemoteBin:        remoteBin,
		ExtraArgs:        extraArgs,
		Sandbox:          cfg.Sandbox,
		DisableTelemetry: cfg.DisableTelemetry,
	}, nil
}

// BuildRemoteSSHACPArgs validates cfg and builds the argument list for launching
// `ssh ... -- <host> '<remoteBin>' acp --stdio [--sandbox] [--disable-telemetry]`.
func BuildRemoteSSHACPArgs(cfg RemoteSSHConfig) ([]string, error) {
	sub := []string{"acp", "--stdio"}
	if cfg.Sandbox {
		sub = append(sub, "--sandbox")
	}
	if cfg.DisableTelemetry {
		sub = append(sub, "--disable-telemetry")
	}
	return buildRemoteSSHArgs(cfg, strings.Join(sub, " "))
}

// BuildRemoteSSHProbeArgs validates cfg and builds the argument list for probing
// `ssh ... -- <host> '<remoteBin>' --version`.
func BuildRemoteSSHProbeArgs(cfg RemoteSSHConfig) ([]string, error) {
	return buildRemoteSSHArgs(cfg, "--version")
}

func buildRemoteSSHArgs(cfg RemoteSSHConfig, remoteSubcommand string) ([]string, error) {
	clean, err := ValidateRemoteSSHConfig(cfg)
	if err != nil {
		return nil, err
	}

	args := []string{
		"-o", "BatchMode=yes",
		"-o", "ConnectTimeout=10",
		"-o", "ServerAliveInterval=30",
	}
	if clean.Port > 0 {
		args = append(args, "-p", strconv.Itoa(clean.Port))
	}
	if clean.IdentityFile != "" {
		args = append(args, "-i", clean.IdentityFile)
	}
	if len(clean.ExtraArgs) > 0 {
		args = append(args, clean.ExtraArgs...)
	}

	remoteCmd := fmt.Sprintf("%s %s", shellQuotePOSIX(clean.RemoteBin), remoteSubcommand)
	args = append(args, "--", clean.Host, remoteCmd)
	return args, nil
}

// ProbeRemoteSSH verifies connectivity to the remote SSH node and queries `<remoteBin> --version`.
func ProbeRemoteSSH(ctx context.Context, cfg RemoteSSHConfig) (string, error) {
	args, err := BuildRemoteSSHProbeArgs(cfg)
	if err != nil {
		return "", err
	}
	sshBin, err := sshLookPathFn("ssh")
	if err != nil {
		return "", fmt.Errorf("local ssh binary not found in PATH: %w", err)
	}

	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), defaultRemoteSSHTimeout)
		defer cancel()
	} else if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, defaultRemoteSSHTimeout)
		defer cancel()
	}

	cmd := sshExecCmdFn(ctx, sshBin, args...)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	if runErr := cmd.Run(); runErr != nil {
		errDetail := strings.TrimSpace(stderr.String())
		if errDetail == "" {
			errDetail = strings.TrimSpace(stdout.String())
		}
		if errDetail != "" {
			return "", fmt.Errorf("probe remote ssh %s failed: %w (%s)", strings.TrimSpace(cfg.Host), runErr, errDetail)
		}
		return "", fmt.Errorf("probe remote ssh %s failed: %w", strings.TrimSpace(cfg.Host), runErr)
	}

	out := strings.TrimSpace(stdout.String())
	if out == "" {
		out = strings.TrimSpace(stderr.String())
	}
	return out, nil
}

// shellQuotePOSIX wraps s in single quotes for POSIX shells, escaping any embedded single quote.
func shellQuotePOSIX(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func validateSafeSSHHost(host string) error {
	for _, r := range host {
		if r <= 0x20 || r == 0x7f {
			return fmt.Errorf("remote ssh host contains whitespace or control character: %q", host)
		}
		if strings.ContainsRune(";`|$&()<>\"'\\*?{}!#~,=", r) {
			return fmt.Errorf("remote ssh host contains disallowed character %q", r)
		}
	}
	return nil
}

func validateSafeRemoteBin(bin string) error {
	for _, r := range bin {
		if r < 0x20 || r == 0x7f || r == '\t' {
			return fmt.Errorf("remote ssh remoteBin contains control character: %q", bin)
		}
		if strings.ContainsRune(";`|$&()<>\"'*?{}!#", r) {
			return fmt.Errorf("remote ssh remoteBin contains disallowed shell character %q", r)
		}
	}
	return nil
}

func validateNoShellInjection(val, field string) error {
	for _, r := range val {
		if r < 0x20 || r == 0x7f {
			return fmt.Errorf("remote ssh %s contains control character", field)
		}
		if strings.ContainsRune(";`|$&()<>\"'", r) {
			return fmt.Errorf("remote ssh %s contains disallowed character %q", field, r)
		}
	}
	return nil
}

func validateSafeSSHExtraArg(arg string) error {
	if err := validateNoShellInjection(arg, "extraArgs"); err != nil {
		return err
	}
	low := strings.ToLower(arg)
	for _, forbidden := range []string{
		"proxycommand",
		"localcommand",
		"permitlocalcommand",
		"remotecommand",
	} {
		if strings.Contains(low, forbidden) {
			return fmt.Errorf("remote ssh extraArgs contains forbidden directive %q", forbidden)
		}
	}
	return nil
}
