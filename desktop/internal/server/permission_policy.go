package server

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
)

// PermissionDecisionKind represents the outcome of local ACP permission policy evaluation.
type PermissionDecisionKind string

const (
	PermissionDecisionAutoAllow PermissionDecisionKind = "auto_allow"
	PermissionDecisionPrompt    PermissionDecisionKind = "prompt"
)

// PermissionEvalInput holds the normalized inputs for evaluating an ACP permission request.
type PermissionEvalInput struct {
	Jam                 store.Jam
	EffectiveMode       string
	DispatchMode        string
	ToolCall            acp.PermissionToolCall
	Command             string
	ExecCwd             string
	ToolCwd             string
	TargetPaths         []string
	AuthorizedDirs      []string
	IsRemote            bool
	HasSessionToolGrant bool
}

var readOnlyToolNames = map[string]struct{}{
	"read":              {},
	"read_file":         {},
	"view_file":         {},
	"view_file_outline": {},
	"view_code_item":    {},
	"list_dir":          {},
	"ls":                {},
	"find":              {},
	"find_by_name":      {},
	"grep":              {},
	"grep_search":       {},
	"glob":              {},
	"search":            {},
	"read_resource":     {},
	"list_resources":    {},
}

var fileEditToolNames = map[string]struct{}{
	"edit":                       {},
	"edit_file":                  {},
	"write":                      {},
	"write_file":                 {},
	"write_to_file":              {},
	"replace_file_content":       {},
	"multi_replace_file_content": {},
	"apply_patch":                {},
	"create_file":                {},
}

var dangerousToolNames = map[string]struct{}{
	"run_command":        {},
	"run_shell_command":  {},
	"bash":               {},
	"shell":              {},
	"execute":            {},
	"execute_command":    {},
	"terminal":           {},
	"command_status":     {},
	"send_command_input": {},
	"delete_file":        {},
	"remove_file":        {},
}

func isShellToolNameOrKind(name, kind string) bool {
	switch name {
	case "run_command", "run_shell_command", "bash", "shell", "execute", "execute_command", "terminal":
		return true
	}
	return kind == "execute" || kind == "shell"
}

func normalizePermissionToolKey(tc acp.PermissionToolCall) string {
	name := strings.ToLower(strings.TrimSpace(tc.Name))
	kind := strings.ToLower(strings.TrimSpace(tc.Kind))
	if isShellToolNameOrKind(name, kind) {
		return "run_command"
	}
	if name != "" {
		return name
	}
	if kind != "" {
		return kind
	}
	return strings.ToLower(strings.TrimSpace(tc.Title))
}

func normalizeShellCommandName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	trimmed = strings.ReplaceAll(trimmed, `\`, "/")
	base := strings.ToLower(filepath.Base(trimmed))
	base = strings.TrimSuffix(base, ".exe")
	return base
}

// splitShellTokens splits a single shell invocation while rejecting pipelines, chains,
// redirections, newline injection, and unquoted/double-quoted command substitution.
// Single quotes preserve characters literally (except CR/LF); double quotes support \" and \\ escapes.
func splitShellTokens(cmd string) ([]string, bool) {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" || strings.ContainsAny(trimmed, "\r\n") {
		return nil, false
	}

	var tokens []string
	var cur strings.Builder
	hasToken := false
	inSingle := false
	inDouble := false

	flush := func() {
		if hasToken || cur.Len() > 0 {
			tokens = append(tokens, cur.String())
			cur.Reset()
			hasToken = false
		}
	}

	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if inSingle {
			if ch == '\'' {
				inSingle = false
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if inDouble {
			if ch == '\\' && i+1 < len(trimmed) {
				next := trimmed[i+1]
				if next == '"' || next == '\\' || next == '$' || next == '`' {
					cur.WriteByte(next)
					i++
					continue
				}
			}
			if ch == '"' {
				inDouble = false
				continue
			}
			if ch == '`' {
				return nil, false
			}
			if ch == '$' && i+1 < len(trimmed) && (trimmed[i+1] == '(' || trimmed[i+1] == '{') {
				return nil, false
			}
			cur.WriteByte(ch)
			continue
		}

		switch ch {
		case ' ', '\t':
			flush()
		case '\'':
			inSingle = true
			hasToken = true
		case '"':
			inDouble = true
			hasToken = true
		case '|', '&', ';', '>', '<', '`':
			return nil, false
		case '$':
			if i+1 < len(trimmed) && (trimmed[i+1] == '(' || trimmed[i+1] == '{') {
				return nil, false
			}
			cur.WriteByte(ch)
			hasToken = true
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}

	if inSingle || inDouble {
		return nil, false
	}
	flush()
	if len(tokens) == 0 {
		return nil, false
	}
	return tokens, true
}

func isBareReadOnlyExecutable(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, `/\:`) {
		return false
	}
	ext := strings.ToLower(filepath.Ext(trimmed))
	return ext == "" || ext == ".exe"
}

func hasUnsafeReadOnlyShellChars(cmd string) bool {
	trimmed := strings.TrimSpace(cmd)
	if trimmed == "" {
		return true
	}
	inSingle := false
	inDouble := false
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		switch ch {
		case '\r', '\n', '|', '&', ';', '>', '<', '`', '%', '^', '!':
			return true
		case '$':
			if inDouble {
				return true
			}
			if i+1 < len(trimmed) && (trimmed[i+1] == '(' || trimmed[i+1] == '{') {
				return true
			}
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if inDouble {
			if ch == '\\' && i+1 < len(trimmed) {
				next := trimmed[i+1]
				if next == '"' || next == '\\' {
					i++
					continue
				}
			}
			if ch == '"' {
				inDouble = false
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '(', ')', '{', '}':
			return true
		}
	}
	return inSingle || inDouble
}

func isShadowedInDir(dir, prog string) bool {
	cleanDir := strings.TrimSpace(dir)
	cleanProg := strings.TrimSpace(prog)
	if cleanDir == "" || cleanProg == "" {
		return false
	}
	for _, ext := range []string{"", ".exe", ".cmd", ".bat", ".com", ".ps1"} {
		cand := filepath.Join(cleanDir, cleanProg+ext)
		info, err := os.Stat(cand)
		if err == nil {
			if !info.IsDir() {
				return true
			}
			continue
		}
		if !errors.Is(err, os.ErrNotExist) {
			// Fail closed on permission / IO / symlink-loop stat errors.
			return true
		}
	}
	return false
}

func isReadOnlyDateArgs(args []string) bool {
	for _, a := range args {
		al := strings.ToLower(strings.TrimSpace(a))
		switch al {
		case "/t", "-u", "--utc",
			"-i", "-idate", "-ihours", "-iminutes", "-iseconds", "-ins",
			"--iso-8601", "--iso-8601=date", "--iso-8601=hours", "--iso-8601=minutes", "--iso-8601=seconds", "--iso-8601=ns",
			"--rfc-3339", "--rfc-3339=date", "--rfc-3339=seconds", "--rfc-3339=ns":
			continue
		default:
			return false
		}
	}
	return true
}

func extractGitCFlagDirs(args []string) []string {
	var out []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if !strings.HasPrefix(a, "-") {
			break
		}
		if a == "-C" {
			if i+1 < len(args) {
				out = append(out, args[i+1])
				i++
			}
			continue
		}
		if strings.HasPrefix(a, "-C") && len(a) > 2 {
			out = append(out, a[2:])
			continue
		}
		if (a == "--git-dir" || a == "--work-tree") && i+1 < len(args) {
			i++
		}
	}
	return out
}

func isReadOnlyShellCommandInDir(cmd string, dirs ...string) bool {
	if hasUnsafeReadOnlyShellChars(cmd) {
		return false
	}
	tokens, ok := splitShellTokens(cmd)
	if !ok || !isBareReadOnlyExecutable(tokens[0]) {
		return false
	}
	prog := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(tokens[0])), ".exe")
	args := tokens[1:]

	var cleanDirs []string
	seenDir := make(map[string]bool, len(dirs))
	for _, d := range dirs {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" || seenDir[trimmed] {
			continue
		}
		seenDir[trimmed] = true
		cleanDirs = append(cleanDirs, trimmed)
		if isShadowedInDir(trimmed, prog) {
			return false
		}
	}
	if prog == "git" {
		for _, cTarget := range extractGitCFlagDirs(args) {
			cClean := strings.TrimSpace(cTarget)
			if cClean == "" {
				continue
			}
			if filepath.IsAbs(cClean) {
				if isShadowedInDir(cClean, prog) {
					return false
				}
				continue
			}
			if len(cleanDirs) == 0 {
				if isShadowedInDir(cClean, prog) {
					return false
				}
				continue
			}
			for _, base := range cleanDirs {
				if isShadowedInDir(filepath.Join(base, cClean), prog) {
					return false
				}
			}
		}
	}

	switch prog {
	case "git":
		return isReadOnlyGitArgs(args)
	case "rg":
		for _, a := range args {
			al := strings.ToLower(a)
			if al == "--pre" || strings.HasPrefix(al, "--pre=") || strings.HasPrefix(al, "--pre-glob") {
				return false
			}
		}
		return true
	case "find":
		for _, a := range args {
			al := strings.ToLower(a)
			switch al {
			case "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls":
				return false
			}
		}
		return true
	case "env":
		return len(args) == 0
	case "date":
		return isReadOnlyDateArgs(args)
	case "grep", "ls", "dir", "pwd", "whoami", "which", "where", "cat", "head", "tail",
		"wc", "tree", "stat", "file", "uname", "hostname", "printenv":
		return true
	default:
		return false
	}
}

func isReadOnlyGitArgs(args []string) bool {
	i := 0
	for i < len(args) {
		a := args[i]
		if !strings.HasPrefix(a, "-") {
			break
		}
		switch {
		case a == "-C" || a == "--git-dir" || a == "--work-tree":
			if i+1 >= len(args) {
				return false
			}
			i += 2
		case strings.HasPrefix(a, "-C") && len(a) > 2:
			i++
		case strings.HasPrefix(a, "--git-dir=") || strings.HasPrefix(a, "--work-tree="):
			i++
		case a == "--no-pager" || a == "--bare" || a == "--no-optional-locks" || a == "--literal-pathspecs":
			i++
		default:
			return false
		}
	}
	if i >= len(args) {
		return false
	}
	sub := strings.ToLower(args[i])
	rest := args[i+1:]

	for _, a := range rest {
		al := strings.ToLower(a)
		if al == "--output" || strings.HasPrefix(al, "--output=") ||
			al == "--ext-diff" || al == "--textconv" ||
			al == "--open-files-in-pager" || strings.HasPrefix(al, "--open-files-in-pager=") {
			return false
		}
	}

	switch sub {
	case "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "cat-file",
		"describe", "shortlog", "blame", "merge-base", "name-rev",
		"for-each-ref", "count-objects", "verify-commit", "verify-tag":
		return true
	case "grep":
		for _, a := range rest {
			if a == "-O" || strings.HasPrefix(a, "-O") {
				return false
			}
		}
		return true
	case "reflog":
		if len(rest) == 0 {
			return true
		}
		first := strings.ToLower(rest[0])
		if first == "show" {
			return true
		}
		if strings.HasPrefix(first, "-") {
			for _, a := range rest {
				al := strings.ToLower(a)
				if al == "expire" || al == "delete" {
					return false
				}
			}
			return true
		}
		return false
	case "worktree":
		return len(rest) >= 1 && strings.ToLower(rest[0]) == "list"
	case "branch":
		hasListFlag := false
		for _, a := range rest {
			if a == "--" {
				break
			}
			if !strings.HasPrefix(a, "-") {
				if !hasListFlag {
					return false
				}
				continue
			}
			al := strings.ToLower(a)
			switch {
			case al == "-l" || al == "--list":
				hasListFlag = true
			case al == "-a" || al == "--all" || al == "-r" || al == "--remotes" ||
				al == "-v" || al == "-vv" || al == "--verbose" || al == "--show-current" ||
				strings.HasPrefix(al, "--contains") || strings.HasPrefix(al, "--no-contains") ||
				strings.HasPrefix(al, "--merged") || strings.HasPrefix(al, "--no-merged") ||
				strings.HasPrefix(al, "--sort=") || strings.HasPrefix(al, "--format=") ||
				al == "--points-at":
				continue
			default:
				return false
			}
		}
		return true
	case "tag":
		hasListFlag := false
		for _, a := range rest {
			if !strings.HasPrefix(a, "-") {
				if !hasListFlag {
					return false
				}
				continue
			}
			al := strings.ToLower(a)
			if al == "-l" || al == "--list" {
				hasListFlag = true
				continue
			}
			if strings.HasPrefix(al, "--contains") || strings.HasPrefix(al, "--merged") ||
				strings.HasPrefix(al, "--no-merged") || strings.HasPrefix(al, "--sort=") ||
				strings.HasPrefix(al, "--format=") || al == "--points-at" {
				continue
			}
			return false
		}
		return true
	case "remote":
		if len(rest) == 0 {
			return true
		}
		first := strings.ToLower(rest[0])
		return first == "-v" || first == "--verbose" || first == "show" || first == "get-url"
	case "config":
		hasReadFlag := false
		for _, a := range rest {
			al := strings.ToLower(strings.TrimSpace(a))
			switch {
			case al == "--get" || al == "--get-all" || al == "--get-regexp" || al == "--list" || al == "-l":
				hasReadFlag = true
			case al == "--unset" || al == "--unset-all" || al == "--remove-section" ||
				al == "--rename-section" || al == "-e" || al == "--edit" ||
				al == "--replace-all" || al == "--add" || al == "-f" || al == "--file" ||
				strings.HasPrefix(al, "--file=") || al == "set" || al == "unset":
				return false
			}
		}
		return hasReadFlag
	default:
		return false
	}
}

func isDestructiveShellTokens(prog string, args []string) bool {
	switch prog {
	case "rm", "rmdir", "del", "erase", "format", "diskpart", "shutdown", "reboot",
		"mkfs", "dd", "sudo", "su", "runas", "powershell", "pwsh", "cmd",
		"sh", "bash", "zsh", "dash", "fish", "wsl", "env", "xargs":
		return true
	case "git":
		subIdx := 0
		for subIdx < len(args) && strings.HasPrefix(args[subIdx], "-") {
			if (args[subIdx] == "-C" || args[subIdx] == "--git-dir" || args[subIdx] == "--work-tree") && subIdx+1 < len(args) {
				subIdx += 2
				continue
			}
			subIdx++
		}
		if subIdx < len(args) {
			sub := strings.ToLower(args[subIdx])
			rest := args[subIdx+1:]
			if sub == "push" {
				for _, a := range rest {
					al := strings.ToLower(a)
					if al == "-f" || al == "--force" || al == "--force-with-lease" || al == "--delete" {
						return true
					}
				}
			}
			if sub == "reset" {
				for _, a := range rest {
					if strings.EqualFold(a, "--hard") {
						return true
					}
				}
			}
			if sub == "clean" {
				for _, a := range rest {
					if strings.Contains(strings.ToLower(a), "f") {
						return true
					}
				}
			}
		}
	}
	return false
}

var subcommandToolFlags = map[string]map[string]bool{
	"git": {
		"-c":         true, // note: only exact -C matches below for case sensitivity; -c (config override) handled safely below
		"--git-dir":  true,
		"--work-tree": true,
		"--namespace": true,
	},
	"npm": {
		"--prefix":    true,
		"--workspace": true,
		"-w":          true,
		"--userconfig": true,
	},
	"pnpm": {
		"-c":          true,
		"--dir":       true,
		"--filter":    true,
		"-f":          true,
		"--workspace": true,
	},
	"yarn": {
		"--cwd": true,
	},
	"bun": {
		"--cwd": true,
	},
	"cargo": {
		"--manifest-path": true,
		"-p":              true,
		"--package":       true,
	},
	"go": {
		"-c": true,
	},
	"docker": {
		"-h":        true,
		"--host":    true,
		"--context": true,
		"-c":        true,
	},
	"kubectl": {
		"-n":           true,
		"--namespace":  true,
		"--context":    true,
		"--kubeconfig": true,
	},
	"gh": {
		"-r":     true,
		"--repo": true,
	},
	"make": {
		"-c":     true,
		"-f":     true,
		"--file": true,
	},
	"dotnet": {},
	"pip":    {},
	"pip3":   {},
	"uv":     {"--directory": true, "--project": true},
	"poetry": {"-c": true, "--directory": true},
}

func isValidEnvAssignmentToken(tok string) (key string, ok bool) {
	eq := strings.IndexByte(tok, '=')
	if eq <= 0 {
		return "", false
	}
	k := tok[:eq]
	for i := 0; i < len(k); i++ {
		c := k[i]
		if !((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || c == '_' || (i > 0 && c >= '0' && c <= '9')) {
			return "", false
		}
	}
	return strings.ToUpper(k), true
}

func isSensitiveEnvAssignment(upperKey string) bool {
	if strings.HasPrefix(upperKey, "LD_") || strings.HasPrefix(upperKey, "DYLD_") || strings.HasPrefix(upperKey, "GIT_") {
		return true
	}
	switch upperKey {
	case "PATH", "PYTHONPATH", "NODE_OPTIONS", "BASH_ENV", "ENV", "PROMPT_COMMAND":
		return true
	}
	return false
}

func isSafeSubcommandToken(tok string) bool {
	if tok == "" || len(tok) > 48 {
		return false
	}
	for i := 0; i < len(tok); i++ {
		c := tok[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if i == 0 && !isAlphaNum {
			return false
		}
		if !isAlphaNum && c != ':' && c != '_' && c != '-' {
			return false
		}
	}
	return true
}

func consumesValueFlag(prog, rawFlag string) (consumesNext bool, unsafeFlag bool) {
	if prog == "git" {
		// Lowercase -c overrides git config (including alias/core.sshCommand), so keep un-remembered.
		if rawFlag == "-c" || rawFlag == "--config-env" || strings.HasPrefix(rawFlag, "--config-env=") {
			return false, true
		}
		if rawFlag == "-C" || rawFlag == "--git-dir" || rawFlag == "--work-tree" || rawFlag == "--namespace" {
			return true, false
		}
		return false, false
	}
	flags, ok := subcommandToolFlags[prog]
	if !ok {
		return false, false
	}
	if prog == "pnpm" && rawFlag == "-C" {
		return true, false
	}
	if prog == "make" && (rawFlag == "-C" || rawFlag == "-f" || rawFlag == "--file") {
		return true, false
	}
	if prog == "docker" && (rawFlag == "-H" || rawFlag == "-c" || rawFlag == "--host" || rawFlag == "--context") {
		return true, false
	}
	if prog == "gh" && (rawFlag == "-R" || rawFlag == "--repo") {
		return true, false
	}
	if prog == "go" && rawFlag == "-C" {
		return true, false
	}
	if prog == "poetry" && (rawFlag == "-C" || rawFlag == "--directory") {
		return true, false
	}
	return flags[strings.ToLower(rawFlag)], false
}

// permissionGrantKey derives a fine-grained session permission grant key and reports
// whether "remember for session" is safe for this invocation.
// Compound shell pipelines, sensitive env overrides, and shell wrappers return ("", false);
// subcommand-based CLIs hash <prog>:<sub>, while interpreters/single-command CLIs hash <prog>.
func permissionGrantKey(tc acp.PermissionToolCall, command string) (string, bool) {
	baseKey := normalizePermissionToolKey(tc)
	if baseKey != "run_command" {
		if baseKey == "" {
			return "", false
		}
		return baseKey, true
	}

	trimmedCmd := strings.TrimSpace(command)
	if trimmedCmd == "" {
		return "", false
	}
	tokens, ok := splitShellTokens(trimmedCmd)
	if !ok {
		return "", false
	}

	startIdx := 0
	for startIdx < len(tokens) {
		envKey, isEnv := isValidEnvAssignmentToken(tokens[startIdx])
		if !isEnv {
			break
		}
		if isSensitiveEnvAssignment(envKey) {
			return "", false
		}
		startIdx++
	}
	if startIdx >= len(tokens) {
		return "", false
	}

	prog := normalizeShellCommandName(tokens[startIdx])
	args := tokens[startIdx+1:]
	if prog == "" || isDestructiveShellTokens(prog, args) {
		return "", false
	}

	if _, isSubcommandCLI := subcommandToolFlags[prog]; !isSubcommandCLI {
		return "run_command:" + prog, true
	}

	sub := ""
	i := 0
	for i < len(args) {
		a := args[i]
		if a == "--" {
			break
		}
		if strings.HasPrefix(a, "-") {
			consumesNext, unsafeFlag := consumesValueFlag(prog, a)
			if unsafeFlag {
				return "", false
			}
			if consumesNext && i+1 < len(args) {
				i += 2
				continue
			}
			i++
			continue
		}
		cand := strings.ToLower(strings.TrimSpace(a))
		if isSafeSubcommandToken(cand) {
			sub = cand
		}
		break
	}
	if sub != "" {
		return "run_command:" + prog + ":" + sub, true
	}
	return "run_command:" + prog, true
}

const maxPolicySymlinkHops = 40

func resolvePolicyPathBestEffort(rawPath string) (string, bool) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" {
		return "", false
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", false
	}
	cur := filepath.Clean(abs)
	var tail []string
	hops := 0
	for {
		info, lstatErr := os.Lstat(cur)
		if lstatErr != nil {
			if errors.Is(lstatErr, os.ErrNotExist) {
				parent := filepath.Dir(cur)
				if parent == "" || parent == cur {
					return "", false
				}
				tail = append([]string{filepath.Base(cur)}, tail...)
				cur = parent
				continue
			}
			return "", false
		}

		if info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 || runtime.GOOS == "windows" {
			linkTarget, readErr := os.Readlink(cur)
			if readErr == nil {
				hops++
				if strings.TrimSpace(linkTarget) == "" || hops > maxPolicySymlinkHops {
					return "", false
				}
				next := strings.TrimSpace(linkTarget)
				next = strings.TrimPrefix(next, `\??\`)
				next = strings.TrimPrefix(next, `\\?\`)
				if !filepath.IsAbs(next) {
					next = filepath.Join(filepath.Dir(cur), next)
				}
				parts := append([]string{filepath.Clean(next)}, tail...)
				cur = filepath.Clean(filepath.Join(parts...))
				tail = nil
				continue
			}
			if info.Mode()&os.ModeSymlink != 0 {
				return "", false
			}
		}

		realCur, evalErr := filepath.EvalSymlinks(cur)
		if evalErr == nil {
			parts := append([]string{filepath.Clean(realCur)}, tail...)
			return filepath.Clean(filepath.Join(parts...)), true
		}
		if !errors.Is(evalErr, os.ErrNotExist) {
			return "", false
		}
		return "", false
	}
}

func resolveToolExecutionCwd(in PermissionEvalInput) (string, bool) {
	rawToolCwd := strings.TrimSpace(in.ToolCwd)
	if rawToolCwd == "" {
		return "", true
	}
	if in.IsRemote {
		return "", false
	}
	baseCwd := firstNonEmptyString(in.ExecCwd, in.Jam.WorkspacePath)
	cand := rawToolCwd
	if !filepath.IsAbs(cand) {
		if baseCwd == "" {
			return "", false
		}
		cand = filepath.Join(baseCwd, cand)
	}
	abs, err := filepath.Abs(cand)
	if err != nil {
		return "", false
	}
	abs = filepath.Clean(abs)
	info, err := os.Stat(abs)
	if err != nil || !info.IsDir() {
		return "", false
	}
	realCwd, ok := resolvePolicyPathBestEffort(abs)
	if !ok {
		return "", false
	}
	return realCwd, true
}

func isFileEditWithinAuthorizedDirs(in PermissionEvalInput) bool {
	if in.IsRemote || len(in.TargetPaths) == 0 {
		return false
	}
	toolCwd, toolCwdOK := resolveToolExecutionCwd(in)
	if !toolCwdOK {
		return false
	}
	rawRoots := make([]string, 0, 2+len(in.Jam.AdditionalDirs)+len(in.AuthorizedDirs))
	if strings.TrimSpace(in.ExecCwd) != "" {
		rawRoots = append(rawRoots, in.ExecCwd)
	}
	if strings.TrimSpace(in.Jam.WorkspacePath) != "" {
		rawRoots = append(rawRoots, in.Jam.WorkspacePath)
	}
	rawRoots = append(rawRoots, in.Jam.AdditionalDirs...)
	rawRoots = append(rawRoots, in.AuthorizedDirs...)

	realRoots := make([]string, 0, len(rawRoots))
	seen := make(map[string]bool, len(rawRoots))
	for _, r := range rawRoots {
		realRoot, ok := resolvePolicyPathBestEffort(r)
		if !ok {
			continue
		}
		key := strings.ToLower(realRoot)
		if seen[key] {
			continue
		}
		seen[key] = true
		realRoots = append(realRoots, realRoot)
	}
	if len(realRoots) == 0 {
		return false
	}

	baseCwd := firstNonEmptyString(toolCwd, in.ExecCwd, in.Jam.WorkspacePath)
	for _, rawTarget := range in.TargetPaths {
		trimmed := strings.TrimSpace(rawTarget)
		if trimmed == "" {
			return false
		}
		cand := trimmed
		if !filepath.IsAbs(cand) {
			if baseCwd == "" {
				return false
			}
			cand = filepath.Join(baseCwd, cand)
		}
		realTarget, ok := resolvePolicyPathBestEffort(cand)
		if !ok {
			return false
		}
		inside := false
		for _, root := range realRoots {
			if isPathInside(root, realTarget) {
				inside = true
				break
			}
		}
		if !inside {
			return false
		}
	}
	return true
}

func isReadOnlyToolCall(in PermissionEvalInput) bool {
	kind := strings.ToLower(strings.TrimSpace(in.ToolCall.Kind))
	name := strings.ToLower(strings.TrimSpace(in.ToolCall.Name))

	if isShellToolNameOrKind(name, kind) {
		if in.IsRemote {
			return false
		}
		toolCwd, ok := resolveToolExecutionCwd(in)
		if !ok {
			return false
		}
		dirs := make([]string, 0, 3)
		if toolCwd != "" {
			dirs = append(dirs, toolCwd)
		}
		dirs = append(dirs, in.ExecCwd, in.Jam.WorkspacePath)
		return isReadOnlyShellCommandInDir(in.Command, dirs...)
	}

	switch kind {
	case "execute", "shell", "edit", "write", "delete":
		return false
	}

	if _, dangerous := dangerousToolNames[name]; dangerous {
		return false
	}
	if _, editable := fileEditToolNames[name]; editable {
		return false
	}
	if strings.HasPrefix(name, "mcp_") || strings.HasPrefix(name, "mcp__") {
		return false
	}
	if _, ok := readOnlyToolNames[name]; ok {
		return true
	}
	if name == "" {
		switch kind {
		case "read", "search", "fetch", "list":
			return true
		}
	}
	return false
}

func isFileEditToolCall(tc acp.PermissionToolCall) bool {
	kind := strings.ToLower(strings.TrimSpace(tc.Kind))
	switch kind {
	case "execute", "shell", "delete":
		return false
	}

	name := strings.ToLower(strings.TrimSpace(tc.Name))
	if _, dangerous := dangerousToolNames[name]; dangerous {
		return false
	}
	if _, ok := fileEditToolNames[name]; ok {
		return true
	}
	if name == "" && (kind == "edit" || kind == "write") {
		return true
	}
	return false
}

// canUseSessionToolGrant checks whether an ACP tool call is eligible to use or receive
// a session-scoped blanket tool grant (single source of truth for initial eval, cached grant, and batch approval).
func canUseSessionToolGrant(in PermissionEvalInput) bool {
	toolKey, keySafe := permissionGrantKey(in.ToolCall, in.Command)
	if toolKey == "" || !keySafe {
		return false
	}
	if strings.TrimSpace(in.ToolCwd) != "" {
		if _, ok := resolveToolExecutionCwd(in); !ok {
			return false
		}
	}
	if isFileEditToolCall(in.ToolCall) {
		return isFileEditWithinAuthorizedDirs(in)
	}
	kind := strings.ToLower(strings.TrimSpace(in.ToolCall.Kind))
	name := strings.ToLower(strings.TrimSpace(in.ToolCall.Name))
	if isShellToolNameOrKind(name, kind) {
		if in.IsRemote {
			return false
		}
		_, ok := resolveToolExecutionCwd(in)
		return ok
	}
	return !in.IsRemote
}

// EvaluatePermissionPolicy determines whether an incoming ACP permission request can be
// auto-approved immediately under the Jam's effective permission mode, built-in MCP scope,
// or session-scoped tool grant, or whether it must surface as a PendingAsk.
func EvaluatePermissionPolicy(in PermissionEvalInput) PermissionDecisionKind {
	if in.Jam.Role == store.RoleCaptain && isBuiltInCaptainMCPTool(in.ToolCall) {
		return PermissionDecisionAutoAllow
	}
	if in.Jam.Role == store.RoleCrew && isBuiltInCrewMCPTool(in.ToolCall) {
		return PermissionDecisionAutoAllow
	}
	if in.HasSessionToolGrant && canUseSessionToolGrant(in) {
		return PermissionDecisionAutoAllow
	}

	mode := strings.ToLower(strings.TrimSpace(in.EffectiveMode))
	switch mode {
	case "auto":
		return PermissionDecisionAutoAllow
	case "accept-edits":
		if isReadOnlyToolCall(in) || (isFileEditToolCall(in.ToolCall) && isFileEditWithinAuthorizedDirs(in)) {
			return PermissionDecisionAutoAllow
		}
		return PermissionDecisionPrompt
	case "plan":
		if isReadOnlyToolCall(in) {
			return PermissionDecisionAutoAllow
		}
		return PermissionDecisionPrompt
	default:
		// default mode: allow read-only tools and read-only shell commands; prompt for writes, mutations, and external MCP.
		if isReadOnlyToolCall(in) {
			return PermissionDecisionAutoAllow
		}
		return PermissionDecisionPrompt
	}
}

func pickAutoAllowOptionID(opts []store.AskOption) string {
	for _, opt := range opts {
		if isRejectAskOption(opt) || isAlwaysAskOption(opt) {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if (k == "allow_once" || ((k == "" || k == "allow") && (id == "allow_once" || id == "allow-once"))) && strings.TrimSpace(opt.OptionID) != "" {
			return strings.TrimSpace(opt.OptionID)
		}
	}
	for _, opt := range opts {
		if isRejectAskOption(opt) {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if (k == "allow_always" || ((k == "" || k == "allow") && (id == "allow_always" || id == "allow-always"))) && strings.TrimSpace(opt.OptionID) != "" {
			return strings.TrimSpace(opt.OptionID)
		}
	}
	return ""
}

func isRejectAskOption(opt store.AskOption) bool {
	k := strings.ToLower(strings.TrimSpace(opt.Kind))
	id := strings.ToLower(strings.TrimSpace(opt.OptionID))
	return strings.Contains(k, "reject") ||
		strings.Contains(k, "deny") ||
		strings.Contains(k, "cancel") ||
		strings.Contains(id, "reject") ||
		strings.Contains(id, "deny") ||
		strings.Contains(id, "cancel")
}

func isAlwaysAskOption(opt store.AskOption) bool {
	if isRejectAskOption(opt) {
		return false
	}
	k := strings.ToLower(strings.TrimSpace(opt.Kind))
	id := strings.ToLower(strings.TrimSpace(opt.OptionID))
	n := strings.ToLower(strings.TrimSpace(opt.Name))
	return strings.Contains(k, "always") ||
		strings.Contains(id, "always") ||
		strings.Contains(n, "always") ||
		strings.Contains(n, "始终")
}

func pickOnceAllowOptionID(opts []store.AskOption) string {
	for _, opt := range opts {
		if isRejectAskOption(opt) || isAlwaysAskOption(opt) {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		if k == "allow_once" && strings.TrimSpace(opt.OptionID) != "" {
			return strings.TrimSpace(opt.OptionID)
		}
	}
	for _, opt := range opts {
		if isRejectAskOption(opt) || isAlwaysAskOption(opt) {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if (k == "" || k == "allow_once") && (id == "allow_once" || id == "allow-once") && strings.TrimSpace(opt.OptionID) != "" {
			return strings.TrimSpace(opt.OptionID)
		}
	}
	for _, opt := range opts {
		if isRejectAskOption(opt) || isAlwaysAskOption(opt) {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(opt.Kind))
		id := strings.ToLower(strings.TrimSpace(opt.OptionID))
		if (k == "allow" || (k == "" && id == "allow")) && strings.TrimSpace(opt.OptionID) != "" {
			return strings.TrimSpace(opt.OptionID)
		}
	}
	return ""
}

func normalizePermissionAnswer(ans store.AskAnswer, opts []store.AskOption, allowSessionGrant bool) (optionID string, cancelled bool, grantSession bool, normalized store.AskAnswer, err error) {
	normalized = ans
	dec := strings.ToLower(strings.TrimSpace(ans.Decision))
	reqID := strings.TrimSpace(ans.OptionID)

	if dec == "" && reqID == "" {
		return "", true, false, store.AskAnswer{}, errors.New("权限审批回复不能为空")
	}

	isExplicitApprove := false
	isExplicitDeny := false
	switch dec {
	case "":
	case "approve", "allow":
		isExplicitApprove = true
	case "deny", "reject", "cancel":
		isExplicitDeny = true
	default:
		return "", true, false, store.AskAnswer{}, fmt.Errorf("非法的权限审批决定: %q", ans.Decision)
	}

	var matchedOpt *store.AskOption
	if reqID != "" {
		for i := range opts {
			if strings.EqualFold(strings.TrimSpace(opts[i].OptionID), reqID) {
				matchedOpt = &opts[i]
				break
			}
		}
	}

	if matchedOpt != nil {
		optIsReject := isRejectAskOption(*matchedOpt)
		if isExplicitApprove && optIsReject {
			return "", true, false, store.AskAnswer{}, fmt.Errorf("权限审批决定 %q 与所选拒绝选项 %q 矛盾", ans.Decision, matchedOpt.OptionID)
		}
		if isExplicitDeny && !optIsReject {
			return "", true, false, store.AskAnswer{}, fmt.Errorf("权限审批决定 %q 与所选允许选项 %q 矛盾", ans.Decision, matchedOpt.OptionID)
		}
		if optIsReject {
			optionID = strings.TrimSpace(matchedOpt.OptionID)
			normalized.Decision = "deny"
			normalized.OptionID = optionID
			normalized.RememberScope = ""
			return optionID, false, false, normalized, nil
		}
		// Approval option matched
		if isAlwaysAskOption(*matchedOpt) && !allowSessionGrant {
			downgraded := pickOnceAllowOptionID(opts)
			if downgraded == "" {
				return "", true, false, store.AskAnswer{}, errors.New("当前高危或受限操作禁止始终允许，且无单次允许选项可降级")
			}
			optionID = downgraded
			grantSession = false
		} else {
			optionID = strings.TrimSpace(matchedOpt.OptionID)
			grantSession = allowSessionGrant && (isAlwaysAskOption(*matchedOpt) || strings.EqualFold(strings.TrimSpace(ans.RememberScope), "session_tool"))
		}
		normalized.Decision = "approve"
		normalized.OptionID = optionID
		if grantSession {
			normalized.RememberScope = "session_tool"
		} else {
			normalized.RememberScope = ""
		}
		return optionID, false, grantSession, normalized, nil
	}

	// No option matched in opts
	if len(opts) > 0 && reqID != "" {
		// Allow safe downgrade ONLY when a restricted prompt receives exact "allow_always" approval.
		lowReq := strings.ToLower(reqID)
		forgedAlwaysApprove := !allowSessionGrant && (dec == "" || isExplicitApprove) && lowReq == "allow_always"
		if !forgedAlwaysApprove {
			return "", true, false, store.AskAnswer{}, fmt.Errorf("未知的权限选项 ID: %q", ans.OptionID)
		}
		downgraded := pickOnceAllowOptionID(opts)
		if downgraded == "" {
			return "", true, false, store.AskAnswer{}, fmt.Errorf("权限选项 %q 无效，且无可降级的单次允许选项", ans.OptionID)
		}
		normalized.Decision = "approve"
		normalized.OptionID = downgraded
		normalized.RememberScope = ""
		return downgraded, false, false, normalized, nil
	}
	if len(opts) == 0 && reqID != "" {
		return "", true, false, store.AskAnswer{}, fmt.Errorf("当前审批无可选选项，拒绝未知 optionId %q", ans.OptionID)
	}

	if isExplicitDeny {
		optionID = pickPermissionOption(opts, "reject")
		if optionID == "" {
			cancelled = true
		}
		normalized.Decision = "deny"
		normalized.OptionID = optionID
		normalized.RememberScope = ""
		return optionID, cancelled, false, normalized, nil
	}

	if isExplicitApprove {
		wantAlwaysReq := strings.EqualFold(strings.TrimSpace(ans.RememberScope), "session_tool")
		if wantAlwaysReq && allowSessionGrant {
			for _, opt := range opts {
				if isAlwaysAskOption(opt) && strings.TrimSpace(opt.OptionID) != "" {
					optionID = strings.TrimSpace(opt.OptionID)
					break
				}
			}
		}
		if optionID == "" {
			optionID = pickOnceAllowOptionID(opts)
		}
		if optionID == "" && allowSessionGrant {
			optionID = pickAutoAllowOptionID(opts)
		}
		if len(opts) > 0 && optionID == "" {
			return "", true, false, store.AskAnswer{}, errors.New("未找到匹配的允许选项")
		}
		chosenIsAlways := false
		if optionID != "" {
			for _, opt := range opts {
				if strings.EqualFold(strings.TrimSpace(opt.OptionID), optionID) {
					chosenIsAlways = isAlwaysAskOption(opt)
					break
				}
			}
		}
		grantSession = allowSessionGrant && (chosenIsAlways || wantAlwaysReq)
		normalized.Decision = "approve"
		normalized.OptionID = optionID
		if grantSession {
			normalized.RememberScope = "session_tool"
		} else {
			normalized.RememberScope = ""
		}
		return optionID, false, grantSession, normalized, nil
	}

	// len(opts) == 0 with unrecognized non-empty OptionID and empty Decision: fail closed.
	return "", true, false, store.AskAnswer{}, fmt.Errorf("权限选项 %q 未匹配任何候选选项且未指定明确决定", ans.OptionID)
}
