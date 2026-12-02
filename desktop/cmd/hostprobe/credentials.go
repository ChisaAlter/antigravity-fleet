package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

// inheritCredentials copies selected credential references from an existing
// user DSH credential store into the throwaway probe home. Values are never
// printed or included in errors; the copied file disappears with the probe home.
func inheritCredentials(probeHome string, refs []string, explicitSourceHome string) error {
	if len(refs) == 0 {
		return nil
	}
	homes, err := credentialSourceHomes(explicitSourceHome)
	if err != nil {
		return err
	}
	values := make(map[string]string, len(refs))
	for _, ref := range refs {
		if !validCredentialRefName(ref) {
			return fmt.Errorf("invalid credential reference name %q", ref)
		}
		value, source, err := findCredentialRef(homes, ref)
		if err != nil {
			return err
		}
		if !source {
			return fmt.Errorf("credential reference %s not found in the source DSH homes", ref)
		}
		values[ref] = value
		fmt.Printf("hostprobe: credential ref %s copied source=found value=redacted\n", ref)
	}
	return writeProbeCredentials(probeHome, values)
}

func credentialSourceHomes(explicit string) ([]string, error) {
	if strings.TrimSpace(explicit) != "" {
		abs, err := filepath.Abs(explicit)
		if err != nil {
			return nil, err
		}
		return []string{abs}, nil
	}
	var homes []string
	if appdata := os.Getenv("APPDATA"); appdata != "" {
		homes = append(homes, filepath.Join(appdata, "Deepseek-Harness-Desktop", "dsh-home"))
	}
	if userHome, err := os.UserHomeDir(); err == nil && userHome != "" {
		homes = append(homes, filepath.Join(userHome, ".dsh"))
	}
	if len(homes) == 0 {
		return nil, fmt.Errorf("no default credential source home is known")
	}
	return homes, nil
}

func validCredentialRefName(ref string) bool {
	if ref == "" {
		return false
	}
	for _, r := range ref {
		if r >= 'A' && r <= 'Z' || r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-' || r == '.' {
			continue
		}
		return false
	}
	return true
}

func findCredentialRef(homes []string, ref string) (string, bool, error) {
	for _, home := range homes {
		path := filepath.Join(home, ".credentials.yaml")
		value, found, err := readCredentialRef(path, ref)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return "", false, fmt.Errorf("read credential reference %s: %w", ref, err)
		}
		if found {
			return value, true, nil
		}
	}
	return "", false, nil
}

func readCredentialRef(path string, ref string) (string, bool, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return "", false, err
	}
	inRefs := false
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(strings.TrimSuffix(line, "\r"))
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			inRefs = trimmed == "refs:"
			continue
		}
		if !inRefs {
			continue
		}
		key, valueText, ok := strings.Cut(strings.TrimSpace(line), ":")
		if !ok || key != ref {
			continue
		}
		value, err := parseCredentialScalar(strings.TrimSpace(valueText))
		if err != nil {
			return "", false, fmt.Errorf("parse credential reference %s in %s: %w", ref, path, err)
		}
		return value, true, nil
	}
	return "", false, nil
}

func parseCredentialScalar(raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("empty scalar")
	}
	if strings.HasPrefix(raw, "\"") {
		value, err := strconv.Unquote(raw)
		if err != nil {
			return "", fmt.Errorf("invalid double-quoted scalar")
		}
		if value == "" {
			return "", fmt.Errorf("empty credential value")
		}
		return value, nil
	}
	if strings.HasPrefix(raw, "'") {
		if len(raw) < 2 || !strings.HasSuffix(raw, "'") {
			return "", fmt.Errorf("invalid single-quoted scalar")
		}
		value := strings.ReplaceAll(raw[1:len(raw)-1], "''", "'")
		if value == "" {
			return "", fmt.Errorf("empty credential value")
		}
		return value, nil
	}
	if strings.HasPrefix(raw, "|") || strings.HasPrefix(raw, ">") {
		return "", fmt.Errorf("multi-line credential scalars are not supported by hostprobe")
	}
	if idx := strings.Index(raw, " #"); idx >= 0 {
		raw = strings.TrimSpace(raw[:idx])
	}
	if raw == "" {
		return "", fmt.Errorf("empty credential value")
	}
	return raw, nil
}

func writeProbeCredentials(home string, values map[string]string) error {
	keys := make([]string, 0, len(values))
	for key := range values {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	var out strings.Builder
	out.WriteString("version: 1\n\nrefs:\n")
	for _, key := range keys {
		out.WriteString("  ")
		out.WriteString(key)
		out.WriteString(": ")
		out.WriteString(strconv.Quote(values[key]))
		out.WriteByte('\n')
	}
	path := filepath.Join(home, ".credentials.yaml")
	if err := os.WriteFile(path, []byte(out.String()), 0o600); err != nil {
		return fmt.Errorf("write isolated credential store: %w", err)
	}
	return nil
}
