package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
)

var antigravityHomeDirFn = os.UserHomeDir

// ResolveAntigravitySettingsPath returns `~/.gemini/antigravity-cli/settings.json`.
func ResolveAntigravitySettingsPath() (string, error) {
	home, err := antigravityHomeDirFn()
	if err != nil {
		return "", err
	}
	cleaned := strings.TrimSpace(home)
	if cleaned == "" {
		return "", errors.New("无法解析用户主目录")
	}
	return filepath.Join(cleaned, ".gemini", "antigravity-cli", "settings.json"), nil
}

func buildCatalogLookup(catalog []store.AntigravityModelInfo) (byID map[string]store.AntigravityModelInfo, byNameLower map[string]store.AntigravityModelInfo) {
	defaults := store.DefaultAntigravityModels()
	byID = make(map[string]store.AntigravityModelInfo, len(defaults)+len(catalog))
	byNameLower = make(map[string]store.AntigravityModelInfo, len(defaults)+len(catalog))
	add := func(m store.AntigravityModelInfo) {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			return
		}
		if _, exists := byID[id]; !exists {
			byID[id] = m
		}
		nameLow := strings.ToLower(strings.TrimSpace(m.DisplayName))
		if nameLow != "" {
			if _, exists := byNameLower[nameLow]; !exists {
				byNameLower[nameLow] = m
			}
		}
	}
	for _, m := range catalog {
		add(m)
	}
	for _, m := range defaults {
		add(m)
	}
	return byID, byNameLower
}

// canonicalizeAntigravityModelID normalizes an Antigravity model ID or display label
// (e.g. "Gemini 4 Neon (High)" or "gemini-4-neon-max") into its canonical model ID.
func canonicalizeAntigravityModelID(raw string, catalog []store.AntigravityModelInfo) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	byID, byNameLower := buildCatalogLookup(catalog)
	if m, ok := byID[trimmed]; ok {
		return m.ID
	}
	if m, ok := byNameLower[strings.ToLower(trimmed)]; ok {
		return m.ID
	}
	if fam, tl, ok := parseKnownCLILabel(trimmed); ok {
		return acp.JoinModelAndThought(fam, tl)
	}
	fam, tl := splitAndNormalizeModelThought(trimmed, "")
	if fam != "" {
		joined := acp.JoinModelAndThought(fam, tl)
		if m, ok := byID[joined]; ok {
			return m.ID
		}
		return joined
	}
	return trimmed
}

func parseKnownCLILabel(raw string) (fam string, tl string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	lowRaw := strings.ToLower(trimmed)
	for famID, famLabel := range knownCLIFamilyLabels {
		lowLabel := strings.ToLower(famLabel)
		if lowRaw == lowLabel {
			return famID, "", true
		}
		prefix := lowLabel + " ("
		if strings.HasPrefix(lowRaw, prefix) && strings.HasSuffix(lowRaw, ")") {
			effRaw := strings.TrimSpace(strings.TrimSuffix(lowRaw[len(prefix):], ")"))
			switch effRaw {
			case "low", "medium", "high":
				return famID, effRaw, true
			case "xhigh", "max":
				return famID, "max", true
			}
		}
	}
	return "", "", false
}

var knownCLIFamilyLabels = map[string]string{
	"gemini-4-neon":     "Gemini 4 Neon",
	"gemini-4-hydrogen": "Gemini 4 Hydrogen",
	"gemini-4-carbon":   "Gemini 4 Carbon",
	"claude-opus-5-5":   "Claude Opus 5.5",
	"claude-sonnet-5-5": "Claude Sonnet 5.5",
}

func formatEffortLabelTitle(tl string) string {
	switch strings.ToLower(strings.TrimSpace(tl)) {
	case "low":
		return "Low"
	case "medium":
		return "Medium"
	case "high":
		return "High"
	case "max", "xhigh":
		return "XHigh"
	default:
		return ""
	}
}

// formatAntigravityModelLabel converts an Antigravity model ID into the CLI settings label
// accepted by `antigravity.exe` (e.g. "gemini-4-neon-high" -> "Gemini 4 Neon (High)").
func formatAntigravityModelLabel(raw string, catalog []store.AntigravityModelInfo) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	byID, byNameLower := buildCatalogLookup(catalog)
	if m, ok := byID[trimmed]; ok && strings.TrimSpace(m.DisplayName) != "" {
		return strings.TrimSpace(m.DisplayName)
	}
	if m, ok := byNameLower[strings.ToLower(trimmed)]; ok && strings.TrimSpace(m.DisplayName) != "" {
		return strings.TrimSpace(m.DisplayName)
	}
	canon := canonicalizeAntigravityModelID(trimmed, catalog)
	if m, ok := byID[canon]; ok && strings.TrimSpace(m.DisplayName) != "" {
		return strings.TrimSpace(m.DisplayName)
	}
	fam, tl := splitAndNormalizeModelThought(canon, "")
	if famLabel, ok := knownCLIFamilyLabels[fam]; ok {
		if effLabel := formatEffortLabelTitle(tl); effLabel != "" {
			return fmt.Sprintf("%s (%s)", famLabel, effLabel)
		}
		return famLabel
	}
	return trimmed
}

// NormalizeOrchestratorConfig returns a trimmed copy of cfg with canonical model IDs,
// or nil when both Planner and Executor are empty.
func NormalizeOrchestratorConfig(cfg *store.OrchestratorConfig, catalog []store.AntigravityModelInfo) *store.OrchestratorConfig {
	if cfg == nil {
		return nil
	}
	planner := canonicalizeAntigravityModelID(cfg.Planner, catalog)
	executor := canonicalizeAntigravityModelID(cfg.Executor, catalog)
	if planner == "" && executor == "" {
		return nil
	}
	return &store.OrchestratorConfig{
		Planner:  planner,
		Executor: executor,
	}
}

// ReadAntigravityOrchestratorConfig reads the `"orchestrator"` block from CLI settings.json.
// Returns (nil, nil) when the file or `"orchestrator"` key does not exist.
func ReadAntigravityOrchestratorConfig(settingsPath string, catalog []store.AntigravityModelInfo) (*store.OrchestratorConfig, error) {
	data, err := os.ReadFile(settingsPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, nil
	}
	var root map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &root); err != nil {
		return nil, err
	}
	rawOrch, ok := root["orchestrator"]
	if !ok || len(bytes.TrimSpace(rawOrch)) == 0 || bytes.Equal(bytes.TrimSpace(rawOrch), []byte("null")) {
		return nil, nil
	}
	var rawCfg struct {
		Planner  string `json:"planner"`
		Executor string `json:"executor"`
	}
	if err := json.Unmarshal(rawOrch, &rawCfg); err != nil {
		return nil, err
	}
	return NormalizeOrchestratorConfig(&store.OrchestratorConfig{
		Planner:  rawCfg.Planner,
		Executor: rawCfg.Executor,
	}, catalog), nil
}

// WriteAntigravityOrchestratorConfig atomically updates only the `"orchestrator"` key in
// Antigravity CLI settings.json while preserving all existing keys verbatim.
func WriteAntigravityOrchestratorConfig(settingsPath string, cfg *store.OrchestratorConfig, catalog []store.AntigravityModelInfo) error {
	cleanPath := strings.TrimSpace(settingsPath)
	if cleanPath == "" {
		return errors.New("settingsPath 不能为空")
	}

	root := make(map[string]json.RawMessage)
	existing, err := os.ReadFile(cleanPath)
	if err != nil {
		if !os.IsNotExist(err) {
			return err
		}
	} else if trimmed := bytes.TrimSpace(existing); len(trimmed) > 0 {
		if err := json.Unmarshal(trimmed, &root); err != nil {
			return fmt.Errorf("解析 Antigravity CLI settings.json 失败: %w", err)
		}
	}

	norm := NormalizeOrchestratorConfig(cfg, catalog)
	if norm == nil {
		delete(root, "orchestrator")
	} else {
		payload := make(map[string]string, 2)
		if label := formatAntigravityModelLabel(norm.Planner, catalog); label != "" {
			payload["planner"] = label
		}
		if label := formatAntigravityModelLabel(norm.Executor, catalog); label != "" {
			payload["executor"] = label
		}
		encoded, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		root["orchestrator"] = json.RawMessage(encoded)
	}

	outBytes, err := json.MarshalIndent(root, "", "  ")
	if err != nil {
		return err
	}
	outBytes = append(outBytes, '\n')

	parentDir := filepath.Dir(cleanPath)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(parentDir, "settings.json.tmp.*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmpFile.Write(outBytes); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, cleanPath); err != nil {
		return err
	}
	cleanupTmp = false
	return nil
}
