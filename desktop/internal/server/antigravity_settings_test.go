package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
)

func TestAntigravityOrchestratorSettingsRoundTripPreservesKeys(t *testing.T) {
	home := t.TempDir()
	origHome := antigravityHomeDirFn
	antigravityHomeDirFn = func() (string, error) { return home, nil }
	t.Cleanup(func() { antigravityHomeDirFn = origHome })

	settingsPath, err := ResolveAntigravitySettingsPath()
	if err != nil {
		t.Fatalf("ResolveAntigravitySettingsPath: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}

	initial := `{
  "permissions": {
    "allow": ["mcp(akimcp/*)"]
  },
  "trustedWorkspaces": ["C:\\"]
}`
	if err := os.WriteFile(settingsPath, []byte(initial), 0o600); err != nil {
		t.Fatalf("WriteFile initial: %v", err)
	}

	catalog := store.DefaultAntigravityModels()
	err = WriteAntigravityOrchestratorConfig(settingsPath, &store.OrchestratorConfig{
		Planner:  "claude-opus-5-5-high",
		Executor: "gemini-4-neon-medium",
	}, catalog)
	if err != nil {
		t.Fatalf("WriteAntigravityOrchestratorConfig: %v", err)
	}

	raw, err := os.ReadFile(settingsPath)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	var disk map[string]any
	if err := json.Unmarshal(raw, &disk); err != nil {
		t.Fatalf("Unmarshal written settings: %v", err)
	}
	if _, ok := disk["permissions"]; !ok {
		t.Fatalf("expected permissions key to be preserved, got %#v", disk)
	}
	if _, ok := disk["trustedWorkspaces"]; !ok {
		t.Fatalf("expected trustedWorkspaces key to be preserved, got %#v", disk)
	}
	orch, ok := disk["orchestrator"].(map[string]any)
	if !ok {
		t.Fatalf("expected orchestrator object, got %T (%#v)", disk["orchestrator"], disk["orchestrator"])
	}
	if orch["planner"] != "Claude Opus 5.5 (High)" {
		t.Fatalf("planner label = %q, want %q", orch["planner"], "Claude Opus 5.5 (High)")
	}
	if orch["executor"] != "Gemini 4 Neon (Medium)" {
		t.Fatalf("executor label = %q, want %q", orch["executor"], "Gemini 4 Neon (Medium)")
	}

	readBack, err := ReadAntigravityOrchestratorConfig(settingsPath, catalog)
	if err != nil {
		t.Fatalf("ReadAntigravityOrchestratorConfig: %v", err)
	}
	if readBack == nil || readBack.Planner != "claude-opus-5-5-high" || readBack.Executor != "gemini-4-neon-medium" {
		t.Fatalf("unexpected readBack: %#v", readBack)
	}

	// Clearing orchestratorConfig removes `"orchestrator"` while keeping unrelated keys intact.
	if err := WriteAntigravityOrchestratorConfig(settingsPath, nil, catalog); err != nil {
		t.Fatalf("WriteAntigravityOrchestratorConfig clear: %v", err)
	}
	clearedRead, err := ReadAntigravityOrchestratorConfig(settingsPath, catalog)
	if err != nil {
		t.Fatalf("ReadAntigravityOrchestratorConfig after clear: %v", err)
	}
	if clearedRead != nil {
		t.Fatalf("expected nil after clearing orchestrator, got %#v", clearedRead)
	}
	rawCleared, _ := os.ReadFile(settingsPath)
	var diskCleared map[string]any
	_ = json.Unmarshal(rawCleared, &diskCleared)
	if _, exists := diskCleared["orchestrator"]; exists {
		t.Fatalf("expected orchestrator key to be deleted on clear, got %#v", diskCleared)
	}
	if _, ok := diskCleared["permissions"]; !ok {
		t.Fatalf("permissions key lost after clear")
	}
}

func TestExtractDiscoveredModelsFromSessionAndPreserveVariants(t *testing.T) {
	modelsJSON := json.RawMessage(`{
		"currentModelId": "gemini-4-neon-high",
		"availableModels": [
			{"modelId": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)"},
			{"modelId": "gemini-4-neon-xhigh", "name": "Gemini 4 Neon (XHigh)"},
			{"modelId": "gemini-4-carbon-high", "name": "Gemini 4 Carbon (High)"},
			{"modelId": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)"},
			{"modelId": "claude-opus-5-5-high", "name": "Claude Opus 5.5 (High)"},
			{"modelId": "claude-sonnet-5-5-medium", "name": "Claude Sonnet 5.5 (Medium)"}
		]
	}`)

	// Even if ConfigOptions claims xhigh is available globally on the active Neon session,
	// `extractDiscoveredModelsFromSession` must trust authoritative `models.availableModels`.
	neonOpts := []acp.ConfigOption{
		{
			ID:           "model",
			CurrentValue: "gemini-4-neon",
			Options: []acp.ConfigSelectOption{
				{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
				{Value: "gemini-4-carbon", Name: "Gemini 4 Carbon"},
				{Value: "claude-opus-5-5", Name: "Claude Opus 5.5"},
			},
		},
		{
			ID:           "thought_level",
			CurrentValue: "high",
			Options: []acp.ConfigSelectOption{
				{Value: "low", Name: "Low"},
				{Value: "medium", Name: "Medium"},
				{Value: "high", Name: "High"},
				{Value: "xhigh", Name: "Extra"},
			},
		},
	}

	discovered := extractDiscoveredModelsFromSession(modelsJSON, neonOpts, nil)
	if len(discovered) != 6 {
		t.Fatalf("discovered len = %d, want 6 (%#v)", len(discovered), discovered)
	}
	for _, m := range discovered {
		if m.ID == "gemini-4-carbon-xhigh" || m.ID == "claude-opus-5-5-xhigh" {
			t.Fatalf("unexpected xhigh variant leaked onto %q", m.ID)
		}
	}

	// Switching to Orchestrator omits `thought_level` in config_option_update.
	// `mergeConfigOptionDiscovery` must NOT wipe existing variants of known families.
	orchOpts := []acp.ConfigOption{
		{
			ID:           "model",
			CurrentValue: "gemini-pro-orchestrator-neon",
			Options: []acp.ConfigSelectOption{
				{Value: "gemini-4-neon", Name: "Gemini 4 Neon"},
				{Value: "gemini-4-carbon", Name: "Gemini 4 Carbon"},
				{Value: "gemini-pro-orchestrator-neon", Name: "Orchestrator (Neon)"},
				{Value: "claude-opus-5-5", Name: "Claude Opus 5.5"},
				{Value: "claude-sonnet-5-5", Name: "Claude Sonnet 5.5"},
			},
		},
	}
	if merged := mergeConfigOptionDiscovery(discovered, orchOpts); merged != nil {
		t.Fatalf("expected nil (no overwrites) when all families already exist, got %#v", merged)
	}
}

func TestRPCSettingsUpdateOrchestratorConfig(t *testing.T) {
	home := t.TempDir()
	origHome := antigravityHomeDirFn
	antigravityHomeDirFn = func() (string, error) { return home, nil }
	t.Cleanup(func() { antigravityHomeDirFn = origHome })

	st, err := store.New(t.TempDir())
	if err != nil {
		t.Fatalf("store.New: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	srv, err := New(Options{
		Store:         st,
		ClientFactory: &mockClientFactory{},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	t.Cleanup(func() { _ = srv.Shutdown() })

	rawParams := json.RawMessage(`{
		"orchestratorConfig": {
			"planner": "gemini-4-carbon-high",
			"executor": "claude-sonnet-5-5-medium"
		}
	}`)
	res, rpcErr := srv.rpcSettingsUpdate(context.Background(), rawParams)
	if rpcErr != nil {
		t.Fatalf("rpcSettingsUpdate error: %v", rpcErr)
	}
	updated, ok := res.(store.AppSettings)
	if !ok {
		t.Fatalf("unexpected result type %T", res)
	}
	if updated.OrchestratorConfig == nil ||
		updated.OrchestratorConfig.Planner != "gemini-4-carbon-high" ||
		updated.OrchestratorConfig.Executor != "claude-sonnet-5-5-medium" {
		t.Fatalf("unexpected OrchestratorConfig: %#v", updated.OrchestratorConfig)
	}

	settingsPath, err := ResolveAntigravitySettingsPath()
	if err != nil {
		t.Fatalf("ResolveAntigravitySettingsPath: %v", err)
	}
	onDisk, err := ReadAntigravityOrchestratorConfig(settingsPath, st.Models())
	if err != nil {
		t.Fatalf("ReadAntigravityOrchestratorConfig: %v", err)
	}
	if onDisk == nil || onDisk.Planner != "gemini-4-carbon-high" || onDisk.Executor != "claude-sonnet-5-5-medium" {
		t.Fatalf("unexpected on-disk orchestrator config: %#v", onDisk)
	}
}
