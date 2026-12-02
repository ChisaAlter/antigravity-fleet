package main

import "strings"

const (
	darwinPathStartMarker = "__CAPTAIN_PATH_BEGIN__"
	darwinPathEndMarker   = "__CAPTAIN_PATH_END__"
)

// extractMarkedPath extracts the trimmed payload enclosed between startMarker and endMarker,
// ignoring any shell startup banners or noise emitted outside the markers.
func extractMarkedPath(raw, startMarker, endMarker string) string {
	if startMarker == "" || endMarker == "" {
		return ""
	}
	startIdx := strings.LastIndex(raw, startMarker)
	if startIdx < 0 {
		return ""
	}
	rest := raw[startIdx+len(startMarker):]
	endIdx := strings.Index(rest, endMarker)
	if endIdx < 0 {
		return ""
	}
	return strings.TrimSpace(rest[:endIdx])
}

// mergePathEntries combines existingPath, loginShellPath, and existing extraDirs
// in strict priority order without duplicates, preserving entry order.
func mergePathEntries(existingPath, loginShellPath string, extraDirs []string, pathSep byte, dirExists func(string) bool) string {
	sepStr := string(pathSep)
	seen := make(map[string]struct{})
	var out []string

	normalizeKey := func(entry string) string {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			return ""
		}
		if len(trimmed) > 1 {
			trimmed = strings.TrimRight(trimmed, "/")
			if pathSep == ';' {
				trimmed = strings.TrimRight(trimmed, `\`)
			}
		}
		if pathSep == ';' {
			return strings.ToLower(trimmed)
		}
		return trimmed
	}

	addEntry := func(entry string, verifyExists bool) {
		trimmed := strings.TrimSpace(entry)
		if trimmed == "" {
			return
		}
		if verifyExists && dirExists != nil && !dirExists(trimmed) {
			return
		}
		key := normalizeKey(trimmed)
		if key == "" {
			return
		}
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		out = append(out, trimmed)
	}

	if existingPath != "" {
		for _, part := range strings.Split(existingPath, sepStr) {
			addEntry(part, false)
		}
	}
	if loginShellPath != "" {
		for _, part := range strings.Split(loginShellPath, sepStr) {
			addEntry(part, false)
		}
	}
	for _, dir := range extraDirs {
		addEntry(dir, true)
	}
	return strings.Join(out, sepStr)
}
