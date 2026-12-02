package piagent

// Config configures a custom model backed by the embedded Pi (--mode rpc) engine.
type Config struct {
	ID               string `json:"id"`
	Name             string `json:"name"`
	Protocol         string `json:"protocol"` // "openai" | "anthropic"
	BaseURL          string `json:"baseUrl"`
	APIKey           string `json:"apiKey"`
	ModelID          string `json:"modelId"`
	ContextWindow    int    `json:"contextWindow"`
	SupportsThinking bool   `json:"supportsThinking"`
	SessionsDir      string `json:"sessionsDir,omitempty"`
}

// PiRuntimeInfo describes the detected Pi CLI runtime on the local machine.
type PiRuntimeInfo struct {
	Available bool     `json:"available"`
	Source    string   `json:"source"` // "global" | "bundled" | "none"
	Command   string   `json:"command"`
	Args      []string `json:"args"`
	Path      string   `json:"path"`
	Version   string   `json:"version"`
}

// PiHostRuntimeInfo describes the detected persistent single-process multi-session
// Pi Runtime Host (`node` + bundled single-file host or source entry).
type PiHostRuntimeInfo struct {
	Available bool   `json:"available"`
	Source    string `json:"source"` // "bundled-host" | "source-host" | "none"
	Command   string `json:"command"`
	Script    string `json:"script"`
	Version   string `json:"version"`
}
