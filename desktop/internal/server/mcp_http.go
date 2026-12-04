package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"agy-captain-desktop/internal/acp"
	"agy-captain-desktop/internal/store"
	"agy-captain-desktop/internal/worktree"
)

const (
	mcpProtocolVersion = "2025-11-25"
	maxMCPBodyBytes    = 4 * 1024 * 1024

	defaultWorktreeDiffMaxChars = 32000
	minWorktreeDiffMaxChars     = 1000
	maxWorktreeDiffMaxChars     = 120000

	defaultGitInspectMaxCount = 10
	minGitInspectMaxCount     = 1
	maxGitInspectMaxCount     = 30
	maxGitInspectOutputBytes  = 32768
	gitInspectCommandTimeout  = 15 * time.Second
)

var (
	errArchiveWorktreeDirty = errors.New("crew worktree has uncommitted changes")
	errReviewAlreadyRunning = errors.New("该 Worktree 已有独立审查船员正在运行")
)

type mcpRPCRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpRPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

type mcpRPCResponse struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Result  any             `json:"result,omitempty"`
	Error   *mcpRPCError    `json:"error,omitempty"`
}

type mcpToolDef struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema map[string]any `json:"inputSchema"`
}

type mcpTextContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type mcpCallToolResult struct {
	Content []mcpTextContent `json:"content"`
	IsError bool             `json:"isError,omitempty"`
}

// dispatchTaskSpec is the shared input shape for both MCP dispatch_crew and RPC crew.dispatch / dispatch_confirm.
type dispatchTaskSpec struct {
	Title                  string   `json:"title"`
	Brief                  string   `json:"brief"`
	Model                  string   `json:"model,omitempty"`
	Role                   string   `json:"role,omitempty"`
	Tier                   string   `json:"tier,omitempty"`
	TierReason             string   `json:"tierReason,omitempty"`
	ThoughtLevel           string   `json:"thoughtLevel,omitempty"`
	Mode                   string   `json:"mode,omitempty"`
	ExecutionTarget        string   `json:"executionTarget,omitempty"`
	Skills                 []string `json:"skills,omitempty"`
	ReviewKind             string   `json:"reviewKind,omitempty"`
	ReviewTargetWorktreeID string   `json:"reviewTargetWorktreeId,omitempty"`
	WorkspacePath          string   `json:"workspacePath,omitempty"`
	AdditionalDirs         []string `json:"additionalDirs,omitempty"`
	UseWorktree            *bool    `json:"useWorktree,omitempty"`
	TaskID                 string   `json:"taskId,omitempty"`
}

type dispatchedCrewSummary struct {
	JamID                  string   `json:"jamId"`
	Code                   string   `json:"code"`
	Title                  string   `json:"title"`
	Role                   string   `json:"role,omitempty"`
	Tier                   string   `json:"tier,omitempty"`
	TierReason             string   `json:"tierReason,omitempty"`
	WorkspacePath          string   `json:"workspacePath"`
	WorktreeID             string   `json:"worktreeId,omitempty"`
	TaskID                 string   `json:"taskId,omitempty"`
	Model                  string   `json:"model"`
	ThoughtLevel           string   `json:"thoughtLevel,omitempty"`
	Mode                   string   `json:"mode,omitempty"`
	ExecutionTarget        string   `json:"executionTarget,omitempty"`
	Skills                 []string `json:"skills,omitempty"`
	ReviewTargetWorktreeID string   `json:"reviewTargetWorktreeId,omitempty"`
	Status                 string   `json:"status"`
}

type dispatchOutcome struct {
	Status     string                  `json:"status"` // "dispatched" | "awaiting_confirmation"
	Dispatched []dispatchedCrewSummary `json:"dispatched,omitempty"`
	Ask        *store.PendingAsk       `json:"ask,omitempty"`
	AskID      string                  `json:"askId,omitempty"`
	TaskCount  int                     `json:"taskCount,omitempty"`
}

func boolPtr(v bool) *bool {
	return &v
}

func decodeMCPArgs(rawArgs json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(rawArgs)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	return json.Unmarshal(trimmed, dst)
}

func negotiateMCPProtocolVersion(rawParams json.RawMessage) string {
	negotiated := mcpProtocolVersion
	if len(bytes.TrimSpace(rawParams)) > 0 {
		var initParams struct {
			ProtocolVersion string `json:"protocolVersion"`
		}
		if err := json.Unmarshal(rawParams, &initParams); err == nil {
			switch strings.TrimSpace(initParams.ProtocolVersion) {
			case "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25":
				negotiated = strings.TrimSpace(initParams.ProtocolVersion)
			}
		}
	}
	return negotiated
}

func normalizeDriveRelPath(relPath string) string {
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" {
		return ""
	}
	slash := strings.ReplaceAll(trimmed, `\`, "/")
	cleaned := strings.TrimPrefix(path.Clean("/"+slash), "/")
	if cleaned == "." {
		return ""
	}
	return cleaned
}

func extractBearerOrHeaderToken(r *http.Request, headerNames ...string) string {
	for _, h := range headerNames {
		if tok := strings.TrimSpace(r.Header.Get(h)); tok != "" {
			return tok
		}
	}
	auth := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

func (s *Server) authenticateMCPRequest(r *http.Request) bool {
	tok := extractBearerOrHeaderToken(r, "X-Captain-Token")
	return safeTokenEqual(tok, s.token)
}

func (s *Server) authenticateCrewMCPRequest(r *http.Request, crewJamID string) bool {
	expected := s.CrewMCPToken(crewJamID)
	if expected == "" {
		return false
	}
	tok := extractBearerOrHeaderToken(r, "X-Crew-Token", "X-Captain-Token")
	if tok == "" || safeTokenEqual(tok, s.token) {
		return false
	}
	return safeTokenEqual(tok, expected)
}

func isMCPNotification(req mcpRPCRequest) bool {
	trimmedID := bytes.TrimSpace(req.ID)
	return len(trimmedID) == 0 || bytes.Equal(trimmedID, []byte("null"))
}

// ---------------------------------------------------------------------------
// Captain HTTP MCP (/api/mcp/captain/{captainID})
// ---------------------------------------------------------------------------

func (s *Server) handleCaptainMCP(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)

	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	// Strict token authentication via X-Captain-Token or Authorization: Bearer <token>.
	if !s.authenticateMCPRequest(r) {
		writeMCPJSON(w, http.StatusUnauthorized, mcpRPCResponse{
			JSONRPC: "2.0",
			Error: &mcpRPCError{
				Code:    -32001,
				Message: "Unauthorized: missing or invalid X-Captain-Token / Bearer token",
			},
		})
		return
	}

	captainID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/api/mcp/captain/"))
	captainID = strings.Trim(captainID, "/")
	if captainID == "" || strings.Contains(captainID, "/") {
		writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32602, Message: "Invalid captainId in MCP path"},
		})
		return
	}

	if _, ok := s.store.GetCaptain(captainID); !ok {
		writeMCPJSON(w, http.StatusNotFound, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32004, Message: fmt.Sprintf("Captain not found: %s", captainID)},
		})
		return
	}

	sessionHeader := strings.TrimSpace(r.Header.Get("Mcp-Session-Id"))
	if sessionHeader == "" {
		sessionHeader = "mcp_" + captainID
	}
	w.Header().Set("Mcp-Session-Id", sessionHeader)

	switch r.Method {
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet:
		if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
			w.Header().Set("Allow", "POST, DELETE, OPTIONS")
			http.Error(w, "SSE stream on GET is not enabled; use POST for MCP JSON-RPC", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":            "agy-captain-mcp",
			"version":         s.serverVersion,
			"protocolVersion": mcpProtocolVersion,
			"captainId":       captainID,
		})
		return
	case http.MethodPost:
	default:
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}

	s.serveMCPPost(w, r, func(req mcpRPCRequest) (mcpRPCResponse, bool) {
		return s.dispatchMCPRequest(captainID, req)
	})
}

func (s *Server) serveMCPPost(w http.ResponseWriter, r *http.Request, dispatch func(mcpRPCRequest) (mcpRPCResponse, bool)) {
	body, err := io.ReadAll(io.LimitReader(r.Body, maxMCPBodyBytes+1))
	if err != nil {
		writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32700, Message: "Failed to read request body"},
		})
		return
	}
	if len(body) > maxMCPBodyBytes {
		writeMCPJSON(w, http.StatusRequestEntityTooLarge, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32600, Message: "Request payload too large"},
		})
		return
	}

	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32700, Message: "Empty JSON-RPC body"},
		})
		return
	}

	// Support both single JSON-RPC object and JSON-RPC batch array.
	if trimmed[0] == '[' {
		var batch []mcpRPCRequest
		if err := json.Unmarshal(trimmed, &batch); err != nil {
			writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
				JSONRPC: "2.0",
				Error:   &mcpRPCError{Code: -32700, Message: fmt.Sprintf("Invalid JSON batch: %v", err)},
			})
			return
		}
		responses := make([]mcpRPCResponse, 0, len(batch))
		for _, req := range batch {
			if resp, hasResp := dispatch(req); hasResp {
				responses = append(responses, resp)
			}
		}
		if len(responses) == 0 {
			w.WriteHeader(http.StatusAccepted)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(responses)
		return
	}

	var req mcpRPCRequest
	if err := json.Unmarshal(trimmed, &req); err != nil {
		writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32700, Message: fmt.Sprintf("Parse error: %v", err)},
		})
		return
	}

	resp, hasResp := dispatch(req)
	if !hasResp {
		w.WriteHeader(http.StatusAccepted)
		return
	}
	writeMCPJSON(w, http.StatusOK, resp)
}

func (s *Server) dispatchMCPRequest(captainID string, req mcpRPCRequest) (mcpRPCResponse, bool) {
	if strings.HasPrefix(req.Method, "notifications/") || isMCPNotification(req) {
		return mcpRPCResponse{}, false
	}

	resp := mcpRPCResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
	}

	switch req.Method {
	case "initialize":
		negotiatedVersion := negotiateMCPProtocolVersion(req.Params)
		resp.Result = map[string]any{
			"protocolVersion": negotiatedVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "agy-captain-mcp",
				"version": s.serverVersion,
			},
		}

	case "server/discover":
		resp.Result = map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "agy-captain-mcp",
				"version": s.serverVersion,
			},
			"tools": captainMCPToolDefinitions(),
		}

	case "ping":
		resp.Result = map[string]any{}

	case "tools/list":
		resp.Result = map[string]any{
			"tools": captainMCPToolDefinitions(),
		}

	case "tools/call":
		var callParams struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &callParams); err != nil || strings.TrimSpace(callParams.Name) == "" {
			resp.Error = &mcpRPCError{Code: -32602, Message: "Invalid tools/call params: name is required"}
			return resp, true
		}
		result := s.executeCaptainMCPTool(captainID, strings.TrimSpace(callParams.Name), callParams.Arguments)
		resp.Result = result

	default:
		resp.Error = &mcpRPCError{
			Code:    -32601,
			Message: fmt.Sprintf("Method not found: %s", req.Method),
		}
	}

	return resp, true
}

func writeMCPJSON(w http.ResponseWriter, statusCode int, payload mcpRPCResponse) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(statusCode)
	_ = json.NewEncoder(w).Encode(payload)
}

func mcpToolSuccess(data any) mcpCallToolResult {
	b, err := json.MarshalIndent(data, "", "  ")
	if err != nil {
		return mcpToolError(err.Error())
	}
	return mcpCallToolResult{
		Content: []mcpTextContent{{Type: "text", Text: string(b)}},
	}
}

func mcpToolError(msg string) mcpCallToolResult {
	return mcpCallToolResult{
		Content: []mcpTextContent{{Type: "text", Text: msg}},
		IsError: true,
	}
}

func captainMCPToolDefinitions() []mcpToolDef {
	return []mcpToolDef{
		{
			Name:        "dispatch_crew",
			Description: "【船长首选核心工具】异步派发一个或多个独立船员（Crew）到后台执行任何仓库/项目探查、目录定位、读源码、看架构、调研分析、排查问题、修改代码、写文档或运行测试任务。调用后毫秒级后台启动船员并立刻返回，绝不阻塞船长主对话；绑定 Git 仓库时代码修改类任务默认自动开启隔离 Git worktree（仅明确传 useWorktree: false 时关闭）。调用成功后请立刻用简短中文回复用户并结束本轮，绝不亲自跑命令或读源码。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"tasks": map[string]any{
						"type":        "array",
						"description": "批量派发的船员任务列表（并行启动多名船员，任一失败自动原子回滚）",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"title":                  map[string]any{"type": "string", "description": "简短中文任务标题（用于船员卡片展示）"},
								"brief":                  map[string]any{"type": "string", "description": "清晰自包含的任务指令、调研/改动目标与交付要求"},
								"role":                   map[string]any{"type": "string", "enum": []string{"coder", "explorer", "reviewer", "architect"}, "description": "可选：船员角色（coder 默认启用工作树；explorer/reviewer/architect 只读分析默认关闭工作树）"},
								"tier":                   map[string]any{"type": "string", "enum": []string{"standard", "complex"}, "description": "可选：任务难度分档（standard 常规高效档，推荐默认/不确定时优先使用以省额度；complex 高难攻坚档，用于跨模块架构、深并发排障、严审或 standard 返工升级）。使用 tier 时请省略 model"},
								"tierReason":             map[string]any{"type": "string", "description": "可选：简短中文判难理由（如：单模块接口修复 / 跨模块状态机与并发排查）"},
								"model":                  map[string]any{"type": "string", "description": "可选：单次覆盖船员模型 ID（显式指定时将覆盖 tier 分档）"},
								"thoughtLevel":           map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "xhigh"}, "description": "可选：单次覆盖思考深度（low/medium/high/xhigh）"},
								"mode":                   map[string]any{"type": "string", "enum": []string{"auto", "accept-edits", "default", "plan"}, "description": "可选：单次覆盖执行权限模式"},
								"executionTarget":        map[string]any{"type": "string", "enum": []string{"local", "lightweight", "remote_ssh"}, "description": "可选：执行位置（local 本机 / lightweight 低内存 / remote_ssh 云端 SSH；remote_ssh 强制不建本机 worktree）"},
								"skills":                 map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选：派发给船员加载执行的技能列表（如 [\"thermos\"]、[\"blast-radius\"]、[\"boost\"]）"},
								"reviewTargetWorktreeId": map[string]any{"type": "string", "description": "可选：独立审查船员绑定的目标 Worktree ID"},
								"workspacePath":          map[string]any{"type": "string", "description": "可选：目标项目绝对路径；若路径未知或未绑定项目请直接留空"},
								"additionalDirs":         map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选：额外授权访问的目录列表"},
								"useWorktree":            map[string]any{"type": "boolean", "description": "可选：是否为该船员创建隔离 Git worktree（coder 在 Git 仓默认 true；explorer/reviewer/architect 默认 false）"},
								"taskId":                 map[string]any{"type": "string", "description": "可选：关联的任务板 ID 或 TSK-N 编号"},
							},
							"required": []string{"brief"},
						},
					},
					"title":                  map[string]any{"type": "string", "description": "单条派发时的简短中文任务标题"},
					"brief":                  map[string]any{"type": "string", "description": "单条派发时的清晰自包含任务指令与交付要求"},
					"role":                   map[string]any{"type": "string", "enum": []string{"coder", "explorer", "reviewer", "architect"}, "description": "单条派发时可选船员角色（默认 coder）"},
					"tier":                   map[string]any{"type": "string", "enum": []string{"standard", "complex"}, "description": "单条派发时可选任务难度分档（standard 常规高效档，推荐默认优先；complex 高难攻坚档）。使用 tier 时请省略 model"},
					"tierReason":             map[string]any{"type": "string", "description": "单条派发时可选简短中文判难理由"},
					"model":                  map[string]any{"type": "string", "description": "单条派发时可选模型 ID（显式指定时覆盖 tier）"},
					"thoughtLevel":           map[string]any{"type": "string", "enum": []string{"low", "medium", "high", "xhigh"}, "description": "单条派发时可选思考深度"},
					"mode":                   map[string]any{"type": "string", "enum": []string{"auto", "accept-edits", "default", "plan"}, "description": "单条派发时可选执行权限模式"},
					"executionTarget":        map[string]any{"type": "string", "enum": []string{"local", "lightweight", "remote_ssh"}, "description": "单条派发时可选执行位置"},
					"skills":                 map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "单条派发时可选技能列表"},
					"reviewTargetWorktreeId": map[string]any{"type": "string", "description": "单条派发时可选被审 Worktree ID"},
					"workspacePath":          map[string]any{"type": "string", "description": "单条派发时可选目标项目绝对路径；若未知或未绑定项目请留空"},
					"additionalDirs":         map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "单条派发时可选额外授权目录列表"},
					"useWorktree":            map[string]any{"type": "boolean", "description": "单条派发时是否创建隔离 Git worktree（coder 在 Git 仓默认 true；explorer/reviewer/architect 默认 false）"},
					"taskId":                 map[string]any{"type": "string", "description": "单条派发时关联任务 ID 或 TSK-N"},
					"reason":                 map[string]any{"type": "string", "description": "可选：派发理由（确认模式展示给用户）"},
				},
			},
		},
		{
			Name:        "list_crew",
			Description: "列出当前船长麾下的所有船员线程及其实时状态、模型、Worktree、人工接管标志与摘要。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"includeArchived": map[string]any{"type": "boolean", "description": "是否包含已归档船员（默认 false）"},
				},
			},
		},
		{
			Name:        "read_crew",
			Description: "读取指定船员（支持 jamId 或 CREW-N 编号）的元信息、最近事件流摘要与 reports/<CREW-N>.md 报告内容。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"crewId": map[string]any{"type": "string", "description": "船员 Jam ID 或 CREW-N 编号"},
					"code":   map[string]any{"type": "string", "description": "可选别名：CREW-N 编号"},
					"limit":  map[string]any{"type": "integer", "description": "最多返回的最近事件条数（默认 20，上限 100）"},
				},
				"required": []string{"crewId"},
			},
		},
		{
			Name:        "message_crew",
			Description: "向已有船员追加指令、唤醒返工或解除上游阻塞后继续推进（支持 queue / interrupt 投递）。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"crewId":   map[string]any{"type": "string", "description": "船员 Jam ID 或 CREW-N 编号"},
					"code":     map[string]any{"type": "string", "description": "可选别名：CREW-N 编号"},
					"message":  map[string]any{"type": "string", "description": "发送给船员的指令内容"},
					"delivery": map[string]any{"type": "string", "enum": []string{"queue", "interrupt"}, "description": "投递模式，默认 queue"},
				},
				"required": []string{"crewId", "message"},
			},
		},
		{
			Name:        "archive_crew",
			Description: "仅在用户明确要求归档、清理或全部停止时调用：归档船员会话并从侧栏默认列表移入已归档折叠区，同时关闭其 ACP 子进程并清理干净且已合入的隔离 worktree（若存在未提交改动或未合入提交，必须显式传 force=true 才允许强制丢弃）。注意：done/idle 状态的船员不占用并发配额，船员完工后严禁自主调用本工具，必须保留其在侧栏可见以便用户查看对话、Diff 或追问。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"crewId":          map[string]any{"type": "string", "description": "船员 Jam ID 或 CREW-N 编号"},
					"code":            map[string]any{"type": "string", "description": "可选别名：CREW-N 编号"},
					"discardWorktree": map[string]any{"type": "boolean", "description": "归档时尝试清理干净且已合入的 worktree（不会强制丢弃未提交改动或未合入提交；强删须传 force=true）"},
					"force":           map[string]any{"type": "boolean", "description": "是否显式授权强制归档并丢弃存在未提交改动或未合入提交的 worktree"},
				},
				"required": []string{"crewId"},
			},
		},
		{
			Name:        "task_list",
			Description: "查询当前船长任务板上的所有任务（可按合法状态筛选）。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"status": map[string]any{
						"type": "string",
						"enum": []string{"todo", "in_progress", "waiting", "needs_you", "in_review", "done", "canceled"},
					},
				},
			},
		},
		{
			Name:        "task_create",
			Description: "在当前船长任务板中新建任务（自动分配 TSK-N 编号），支持父子任务、阻塞依赖（含 DAG 环校验）与船员指派。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"title":          map[string]any{"type": "string", "description": "任务标题"},
					"description":    map[string]any{"type": "string", "description": "任务详细说明与验收标准"},
					"status":         map[string]any{"type": "string", "enum": []string{"todo", "in_progress", "waiting", "needs_you", "in_review", "done", "canceled"}},
					"priority":       map[string]any{"type": "string", "enum": []string{"urgent", "high", "normal", "low"}},
					"parentId":       map[string]any{"type": "string", "description": "可选：父任务 ID 或 TSK-N"},
					"assigneeCrewId": map[string]any{"type": "string", "description": "可选：指派的船员 ID 或 CREW-N"},
					"assigneeHuman":  map[string]any{"type": "boolean", "description": "是否需要人工接手"},
					"blockedBy":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "前置阻塞任务 ID/TSK-N 列表"},
				},
				"required": []string{"title"},
			},
		},
		{
			Name:        "task_update",
			Description: "更新任务状态、阻塞依赖（自动检测 DAG 环）、指派关系或追加评论（支持 ID 或 TSK-N 编号）；更新为 done 时返回已解锁的下游任务清单。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"taskId":         map[string]any{"type": "string", "description": "任务 ID 或 TSK-N 编号"},
					"title":          map[string]any{"type": "string"},
					"description":    map[string]any{"type": "string"},
					"status":         map[string]any{"type": "string", "enum": []string{"todo", "in_progress", "waiting", "needs_you", "in_review", "done", "canceled"}},
					"priority":       map[string]any{"type": "string", "enum": []string{"urgent", "high", "normal", "low"}},
					"parentId":       map[string]any{"type": []string{"string", "null"}},
					"assigneeCrewId": map[string]any{"type": []string{"string", "null"}},
					"assigneeHuman":  map[string]any{"type": "boolean"},
					"blockedBy":      map[string]any{"type": "array", "items": map[string]any{"type": "string"}},
					"comment":        map[string]any{"type": "string", "description": "可选：追加一条船长进展评论"},
				},
				"required": []string{"taskId"},
			},
		},
		{
			Name:        "drive_read",
			Description: "读取当前船长专属 Drive 中的相对路径文件（如 AGENTS.md、CREW.md、NOTES.md、DIGEST.md、reports/CREW-1.md）；path 为空时列出全部 Drive 文件。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path": map[string]any{"type": "string", "description": "相对路径（为空则列出 Drive 目录清单）"},
				},
			},
		},
		{
			Name:        "drive_write",
			Description: "向当前船长专属 Drive 原子写入或追加文件（如 NOTES.md、DIGEST.md、CREW.md、skills/*/SKILL.md）并实时推送前端刷新。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"path":    map[string]any{"type": "string", "description": "相对路径（禁止 .. 或绝对路径）"},
					"content": map[string]any{"type": "string", "description": "写入的 UTF-8 内容"},
					"append":  map[string]any{"type": "boolean", "description": "可选：为 true 时原子追加到文件末尾"},
				},
				"required": []string{"path", "content"},
			},
		},
		{
			Name:        "clarify_questions",
			Description: "向用户发起结构化澄清/规划决策卡（进入 Needs you 审批流），适用于 /plan 需求确认、方案选型或关键拍板。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"title":    map[string]any{"type": "string", "description": "澄清卡片简短标题"},
					"question": map[string]any{"type": "string", "description": "需要用户确认的具体问题与上下文"},
					"options": map[string]any{
						"type":        "array",
						"description": "可选：预设选项列表（用户也可自由输入回复）",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"id":          map[string]any{"type": "string", "description": "选项唯一 ID"},
								"label":       map[string]any{"type": "string", "description": "选项展示名称"},
								"description": map[string]any{"type": "string", "description": "可选：选项说明"},
							},
						},
					},
					"taskId": map[string]any{"type": "string", "description": "可选：关联任务 ID 或 TSK-N"},
				},
				"required": []string{"title", "question"},
			},
		},
		{
			Name:        "update_digest",
			Description: "结构化更新当前船长的 DIGEST.md 态势摘要（含 Needs you 待办清单）并实时通知前端刷新 Digest 面板。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"content":       map[string]any{"type": "string", "description": "DIGEST.md Markdown 正文内容"},
					"needsYouItems": map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": "可选：需用户关注/拍板的条目列表"},
				},
				"required": []string{"content"},
			},
		},
	}
}

func (s *Server) executeCaptainMCPTool(captainID, toolName string, rawArgs json.RawMessage) mcpCallToolResult {
	switch toolName {
	case "dispatch_crew":
		return s.mcpToolDispatchCrew(captainID, rawArgs)
	case "list_crew":
		return s.mcpToolListCrew(captainID, rawArgs)
	case "read_crew":
		return s.mcpToolReadCrew(captainID, rawArgs)
	case "message_crew":
		return s.mcpToolMessageCrew(captainID, rawArgs)
	case "archive_crew":
		return s.mcpToolArchiveCrew(captainID, rawArgs)
	case "task_list":
		return s.mcpToolTaskList(captainID, rawArgs)
	case "task_create":
		return s.mcpToolTaskCreate(captainID, rawArgs)
	case "task_update":
		return s.mcpToolTaskUpdate(captainID, rawArgs)
	case "drive_read":
		return s.mcpToolDriveRead(captainID, rawArgs)
	case "drive_write":
		return s.mcpToolDriveWrite(captainID, rawArgs)
	case "clarify_questions":
		return s.mcpToolClarifyQuestions(captainID, rawArgs)
	case "update_digest":
		return s.mcpToolUpdateDigest(captainID, rawArgs)
	default:
		return mcpToolError(fmt.Sprintf("未知的船长 MCP 工具: %s", toolName))
	}
}

func normalizeCrewSkills(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	seen := make(map[string]bool, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		clean := strings.TrimPrefix(strings.TrimSpace(item), "/")
		clean = strings.TrimSpace(clean)
		if clean == "" {
			continue
		}
		key := strings.ToLower(clean)
		if seen[key] {
			continue
		}
		seen[key] = true
		out = append(out, clean)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *Server) mcpToolDispatchCrew(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Tasks                  []dispatchTaskSpec `json:"tasks"`
		Title                  string             `json:"title"`
		Brief                  string             `json:"brief"`
		Model                  string             `json:"model"`
		Role                   string             `json:"role"`
		Tier                   string             `json:"tier"`
		TierReason             string             `json:"tierReason"`
		ThoughtLevel           string             `json:"thoughtLevel"`
		Mode                   string             `json:"mode"`
		ExecutionTarget        string             `json:"executionTarget"`
		Skills                 []string           `json:"skills"`
		ReviewTargetWorktreeID string             `json:"reviewTargetWorktreeId"`
		WorkspacePath          string             `json:"workspacePath"`
		AdditionalDirs         []string           `json:"additionalDirs"`
		UseWorktree            *bool              `json:"useWorktree"`
		TaskID                 string             `json:"taskId"`
		Reason                 string             `json:"reason"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("dispatch_crew 参数解析失败: %v", err))
	}

	tasks := args.Tasks
	if len(tasks) == 0 && (strings.TrimSpace(args.Brief) != "" || strings.TrimSpace(args.Title) != "") {
		tasks = []dispatchTaskSpec{{
			Title:                  args.Title,
			Brief:                  args.Brief,
			Model:                  args.Model,
			Role:                   args.Role,
			Tier:                   args.Tier,
			TierReason:             args.TierReason,
			ThoughtLevel:           args.ThoughtLevel,
			Mode:                   args.Mode,
			ExecutionTarget:        args.ExecutionTarget,
			Skills:                 args.Skills,
			ReviewTargetWorktreeID: args.ReviewTargetWorktreeID,
			WorkspacePath:          args.WorkspacePath,
			AdditionalDirs:         args.AdditionalDirs,
			UseWorktree:            args.UseWorktree,
			TaskID:                 args.TaskID,
		}}
	}

	outcome, err := s.dispatchCrewTasks(captainID, tasks, args.Reason, false)
	if err != nil {
		return mcpToolError(err.Error())
	}
	return mcpToolSuccess(outcome)
}

func isReadOnlyDispatchTask(title, brief string) bool {
	combined := strings.ToLower(strings.TrimSpace(title + " " + brief))
	if combined == "" {
		return false
	}
	writeSignals := []string{
		"修改", "实现", "修复", "重构", "新增", "编写", "写入", "开发", "提交", "改写", "升级", "补齐", "根治", "落地", "删除",
		"fix", "implement", "refactor", "edit", "write", "add ", "create", "update", "modify", "build", "patch", "migrate",
	}
	for _, w := range writeSignals {
		if strings.Contains(combined, w) {
			return false
		}
	}
	readOnlySignals := []string{
		"只读", "read-only", "readonly", "调研", "审计", "排查分析", "查看", "概览", "结构", "定位", "摸底", "探查",
		"analyze", "analyse", "audit", "inspect", "explore", "review", "overview", "investigate", "summarize", "explain",
	}
	for _, r := range readOnlySignals {
		if strings.Contains(combined, r) {
			return true
		}
	}
	return false
}

func (s *Server) resolveDispatchWorkspace(rawPath string, capJam store.Jam, capMeta store.CaptainMeta) string {
	wsPath := strings.TrimSpace(rawPath)
	if wsPath != "" {
		if abs, absErr := filepath.Abs(wsPath); absErr == nil {
			abs = filepath.Clean(abs)
			if info, statErr := os.Stat(abs); statErr == nil && info.IsDir() && !store.IsRestrictedSystemDir(abs) {
				wsPath = abs
			} else if statErr != nil || !info.IsDir() {
				// Fall back cleanly when the model passes a guessed/non-existent path.
				wsPath = ""
			}
		}
	}
	if wsPath == "" {
		wsPath = capJam.WorkspacePath
	}
	if wsPath == "" {
		wsPath = capMeta.DefaultWorkspacePath
	}
	if wsPath == "" {
		wsPath = capMeta.DriveDir
	}
	if wsPath == "" || store.IsRestrictedSystemDir(wsPath) {
		safeDir := filepath.Join(s.store.DataDir(), "workspace")
		_ = os.MkdirAll(safeDir, 0o755)
		wsPath = safeDir
	}
	return wsPath
}

func (s *Server) shouldDefaultUseWorktree(wsPath string, capMeta store.CaptainMeta, role string, roleExplicit bool, title, brief string) bool {
	if wsPath == "" || isPathInside(s.store.DataDir(), wsPath) {
		return false
	}
	if capMeta.DriveDir != "" && isPathInside(capMeta.DriveDir, wsPath) {
		return false
	}
	switch role {
	case store.CrewRoleExplorer, store.CrewRoleReviewer, store.CrewRoleArchitect:
		return false
	}
	if !roleExplicit && isReadOnlyDispatchTask(title, brief) {
		return false
	}
	_, err := worktree.ResolveRepoRoot(wsPath)
	return err == nil
}

func (s *Server) validateDispatchModel(rawModel string, settings store.AppSettings) (string, error) {
	trimmed := strings.TrimSpace(rawModel)
	if trimmed == "" {
		return "", nil
	}
	if store.IsCustomModelID(trimmed) {
		canonical := store.FormatCustomModelID(trimmed)
		cm, ok := store.FindCustomModel(settings, canonical)
		if !ok {
			return "", fmt.Errorf("未找到自定义模型 %q：请在设置中配置或省略 model 参数以使用智能难度分档", canonical)
		}
		if !cm.Enabled {
			return "", fmt.Errorf("自定义模型 %q 当前已禁用，请在设置中启用后再派发或省略 model 参数", canonical)
		}
		return canonical, nil
	}
	normalized := trimmed
	if len(normalized) > 4 && strings.EqualFold(normalized[len(normalized)-4:], "-max") {
		normalized = normalized[:len(normalized)-4] + "-xhigh"
	}
	for _, m := range s.store.Models() {
		if normalized == m.ID {
			return normalized, nil
		}
		family, _ := acp.SplitModelAndThought(m.ID)
		if family != "" && normalized == family {
			return normalized, nil
		}
	}
	return "", fmt.Errorf("不支持的模型 %q：请从可用模型目录选择，或省略 model 参数以启用智能难度分档", rawModel)
}

func (s *Server) isWorktreeReviewActivelyRunning(wtID string) (store.WorktreeRecord, store.Jam, bool) {
	id := strings.TrimSpace(wtID)
	if id == "" || s == nil || s.store == nil {
		return store.WorktreeRecord{}, store.Jam{}, false
	}
	wt, ok := s.store.GetWorktree(id)
	if !ok || wt.ReviewStatus != store.WorktreeReviewRunning {
		return store.WorktreeRecord{}, store.Jam{}, false
	}
	revID := strings.TrimSpace(wt.ReviewCrewID)
	if revID == "" {
		return store.WorktreeRecord{}, store.Jam{}, false
	}
	revJam, jOk := s.store.GetJam(revID)
	if !jOk || (revJam.Status != store.JamStatusWorking && revJam.Status != store.JamStatusWaiting) {
		return store.WorktreeRecord{}, store.Jam{}, false
	}
	return wt, revJam, true
}

// dispatchCrewTasks is shared by MCP dispatch_crew, RPC crew.dispatch, and ask.respond (dispatch_confirm).
func (s *Server) dispatchCrewTasks(captainID string, tasks []dispatchTaskSpec, reason string, bypassConfirm bool) (*dispatchOutcome, error) {
	s.dispatchMu.Lock()
	locked := true
	unlock := func() {
		if locked {
			locked = false
			s.dispatchMu.Unlock()
		}
	}
	defer unlock()

	capMeta, ok := s.store.GetCaptain(captainID)
	if !ok {
		return nil, fmt.Errorf("船长不存在: %s", captainID)
	}
	if capMeta.Paused && !bypassConfirm {
		return nil, errors.New("当前船长处于暂停状态，无法派发新船员")
	}

	capJam, _ := s.store.GetJam(captainID)
	settings := s.store.GetSettings()

	type preparedTask struct {
		spec                   dispatchTaskSpec
		wsPath                 string
		useWorktree            bool
		worktreeExplicit       bool
		normalizedAddDirs      []string
		role                   string
		appliedTier            string
		tierReason             string
		model                  string
		thoughtLevel           string
		mode                   string
		execTarget             string
		skills                 []string
		reviewTargetWorktreeID string
	}

	prepared := make([]preparedTask, 0, len(tasks))
	for _, t := range tasks {
		brief := strings.TrimSpace(t.Brief)
		title := strings.TrimSpace(t.Title)
		if brief == "" && title == "" {
			continue
		}
		if brief == "" {
			brief = title
		}
		if title == "" {
			title = compactSummary(brief, 28)
		}

		rawRole := strings.ToLower(strings.TrimSpace(t.Role))
		roleExplicit := rawRole != ""
		role := rawRole
		if role == "" {
			role = store.CrewRoleCoder
		} else if !store.IsValidCrewRole(role) {
			return nil, fmt.Errorf("非法的船员角色: %q（可选值：coder, explorer, reviewer, architect）", t.Role)
		}

		rawTier := strings.ToLower(strings.TrimSpace(t.Tier))
		if rawTier != "" && !store.IsValidCrewTier(rawTier) {
			return nil, fmt.Errorf("非法的任务难度分档: %q（可选值：standard, complex）", t.Tier)
		}
		cleanTierReason := compactSummary(strings.TrimSpace(t.TierReason), 120)

		rawExecTarget := strings.ToLower(strings.TrimSpace(t.ExecutionTarget))
		if rawExecTarget != "" && !store.IsValidExecutionTarget(rawExecTarget) {
			return nil, fmt.Errorf("非法的执行位置: %q（可选值：local, lightweight, remote_ssh）", t.ExecutionTarget)
		}

		if strings.TrimSpace(t.WorkspacePath) != "" && store.IsRestrictedSystemDir(t.WorkspacePath) {
			return nil, fmt.Errorf("拒绝在受限系统目录派发船员: %s", t.WorkspacePath)
		}
		var cleanAddDirs []string
		for _, d := range t.AdditionalDirs {
			trimmed := strings.TrimSpace(d)
			if trimmed == "" {
				continue
			}
			if store.IsRestrictedSystemDir(trimmed) {
				return nil, fmt.Errorf("拒绝将受限系统目录作为船员附加目录: %s", trimmed)
			}
			cleanAddDirs = append(cleanAddDirs, trimmed)
		}

		t.Title = title
		t.Brief = brief
		t.AdditionalDirs = cleanAddDirs
		if tid := strings.TrimSpace(t.TaskID); tid != "" {
			if resolvedTask, ok := s.resolveTaskForCaptain(captainID, tid); ok {
				t.TaskID = resolvedTask.ID
			}
		}

		// Deterministic model/thought/mode/executionTarget resolution chain:
		// Role lock > Difficulty tier (when enabled) > Captain/Global defaults > Captain/Settings defaults,
		// overridden by explicit single-dispatch arguments.
		profile, appliedTier := s.store.ResolveCrewProfileWithTier(captainID, role, rawTier)

		explicitModel := strings.TrimSpace(t.Model)
		var crewModel string
		if explicitModel != "" {
			validatedModel, err := s.validateDispatchModel(explicitModel, settings)
			if err != nil {
				return nil, err
			}
			crewModel = validatedModel
			if !bypassConfirm {
				appliedTier = ""
			} else if rawTier != "" && store.IsValidCrewTier(rawTier) {
				appliedTier = rawTier
			}
		} else {
			crewModel = strings.TrimSpace(profile.Model)
			if crewModel == "" {
				crewModel = strings.TrimSpace(capJam.Model)
			}
			if crewModel == "" {
				crewModel = strings.TrimSpace(settings.DefaultModel)
			}
			if store.IsCustomModelID(crewModel) {
				crewModel = store.FormatCustomModelID(crewModel)
			}
		}
		if appliedTier == "" {
			cleanTierReason = ""
		}

		explicitThought := normalizeThoughtLevel(t.ThoughtLevel)
		crewThought := explicitThought
		if crewThought == "" && explicitModel != "" && !store.IsCustomModelID(crewModel) {
			_, tl := acp.SplitModelAndThought(crewModel)
			crewThought = normalizeThoughtLevel(tl)
		}
		if crewThought == "" && !(explicitModel != "" && store.IsCustomModelID(crewModel)) {
			crewThought = normalizeThoughtLevel(profile.ThoughtLevel)
		}
		if crewThought == "" && !store.IsCustomModelID(crewModel) {
			_, tl := acp.SplitModelAndThought(crewModel)
			crewThought = normalizeThoughtLevel(tl)
		}
		if store.IsCustomModelID(crewModel) {
			if cm, found := store.FindCustomModel(settings, crewModel); found && !cm.SupportsThinking {
				crewThought = ""
			}
		} else if crewThought == "" {
			crewThought = normalizeThoughtLevel(settings.DefaultThoughtLevel)
		}

		crewMode := strings.TrimSpace(t.Mode)
		if crewMode == "" {
			crewMode = strings.TrimSpace(profile.Mode)
		}
		if crewMode == "" {
			crewMode = strings.TrimSpace(capJam.AcpMode)
		}
		if crewMode == "" {
			crewMode = strings.TrimSpace(settings.DefaultMode)
		}
		if crewMode == "" {
			crewMode = store.DefaultMode
		}

		crewExecTarget := rawExecTarget
		if crewExecTarget == "" {
			crewExecTarget = strings.ToLower(strings.TrimSpace(profile.ExecutionTarget))
		}
		if !store.IsValidExecutionTarget(crewExecTarget) {
			crewExecTarget = store.ExecTargetLocal
		}

		cleanSkills := normalizeCrewSkills(t.Skills)
		reviewTargetWtID := strings.TrimSpace(t.ReviewTargetWorktreeID)
		if reviewTargetWtID != "" {
			if _, activeRev, running := s.isWorktreeReviewActivelyRunning(reviewTargetWtID); running {
				return nil, fmt.Errorf("%w（%s 正在审查中），请等待当前审查完成或先停止该审查员", errReviewAlreadyRunning, firstNonEmptyString(activeRev.Code, activeRev.ID))
			}
		}

		wsPath := s.resolveDispatchWorkspace(t.WorkspacePath, capJam, capMeta)
		useWt := false
		wtExplicit := false
		if crewExecTarget == store.ExecTargetRemoteSSH {
			// Force worktree off for remote_ssh so we never create a local git worktree for a cloud node.
			useWt = false
			wtExplicit = false
		} else if t.UseWorktree != nil {
			useWt = *t.UseWorktree
			wtExplicit = true
		} else {
			useWt = s.shouldDefaultUseWorktree(wsPath, capMeta, role, roleExplicit, t.Title, t.Brief)
		}

		prepared = append(prepared, preparedTask{
			spec:                   t,
			wsPath:                 wsPath,
			useWorktree:            useWt,
			worktreeExplicit:       wtExplicit,
			normalizedAddDirs:      cleanAddDirs,
			role:                   role,
			appliedTier:            appliedTier,
			tierReason:             cleanTierReason,
			model:                  crewModel,
			thoughtLevel:           crewThought,
			mode:                   crewMode,
			execTarget:             crewExecTarget,
			skills:                 cleanSkills,
			reviewTargetWorktreeID: reviewTargetWtID,
		})
	}
	if len(prepared) == 0 {
		return nil, errors.New("dispatch_crew 至少需要一条非空任务（brief 或 tasks[]）")
	}

	maxCrew := settings.MaxConcurrentCrew
	if maxCrew <= 0 {
		maxCrew = store.DefaultMaxCrew
	}

	// Enforce MaxConcurrentCrew limit atomically under s.dispatchMu.
	existingCrew := s.store.ListCrewByCaptain(captainID)
	activeCount := 0
	var activeCodes []string
	for _, c := range existingCrew {
		if c.Status == store.JamStatusWorking || c.Status == store.JamStatusWaiting {
			activeCount++
			activeCodes = append(activeCodes, c.Code)
		}
	}
	if activeCount+len(prepared) > maxCrew {
		return nil, fmt.Errorf(
			"超出最大并发船员上限（当前活跃 %d/%d：%s，本次请求新增 %d 名）。请等待部分船员完工或先归档后再派发。",
			activeCount, maxCrew, strings.Join(activeCodes, ", "), len(prepared),
		)
	}

	// Honor confirm dispatch mode when not bypassed.
	if !bypassConfirm && settings.DispatchMode == "confirm" {
		confirmTasks := make([]store.DispatchConfirmTask, 0, len(prepared))
		titles := make([]string, 0, len(prepared))
		for _, pt := range prepared {
			confirmTasks = append(confirmTasks, store.DispatchConfirmTask{
				Title:           pt.spec.Title,
				Brief:           pt.spec.Brief,
				Model:           pt.model,
				Role:            pt.role,
				Tier:            pt.appliedTier,
				TierReason:      pt.tierReason,
				ThoughtLevel:    pt.thoughtLevel,
				Mode:            pt.mode,
				ExecutionTarget: pt.execTarget,
				Skills:          append([]string(nil), pt.skills...),
				WorkspacePath:   pt.spec.WorkspacePath,
				AdditionalDirs:  append([]string(nil), pt.normalizedAddDirs...),
				UseWorktree:     pt.useWorktree,
				TaskID:          pt.spec.TaskID,
			})
			titles = append(titles, pt.spec.Title)
		}
		desc := strings.TrimSpace(reason)
		if desc == "" {
			desc = fmt.Sprintf("船长请求异步派发 %d 名船员：%s", len(confirmTasks), strings.Join(titles, "、"))
		}

		ask, err := s.store.UpsertAsk(store.PendingAsk{
			ID:          "ask_" + randomHexID(8),
			JamID:       captainID,
			CaptainID:   captainID,
			Kind:        store.AskKindDispatchConfirm,
			Status:      store.AskStatusLive,
			Title:       fmt.Sprintf("确认派发 %d 名船员", len(confirmTasks)),
			Description: desc,
			Options: []store.AskOption{
				{OptionID: "approve", Name: "批准派发", Kind: "allow_once"},
				{OptionID: "reject", Name: "取消派发", Kind: "reject_once"},
			},
			DispatchPayload: &store.DispatchConfirmPayload{
				Tasks:  confirmTasks,
				Reason: strings.TrimSpace(reason),
			},
			CreatedAt: nowISO(),
		})
		if err != nil {
			return nil, err
		}

		patch := store.StatePatch{
			Asks: []store.PendingAsk{ask},
		}
		if card, ok := s.store.BuildThreadCard(captainID); ok {
			patch.Cards = []store.ThreadCard{card}
		}
		unlock()
		s.BroadcastStatePatch(patch)
		s.SyncTaskbar()

		return &dispatchOutcome{
			Status:    "awaiting_confirmation",
			Ask:       &ask,
			AskID:     ask.ID,
			TaskCount: len(confirmTasks),
		}, nil
	}

	// Phase 1: Atomically create all Crew records and Worktrees; rollback EVERYTHING on any failure.
	type stagedCrew struct {
		jam  store.Jam
		spec dispatchTaskSpec
		wt   *store.WorktreeRecord
	}
	staged := make([]stagedCrew, 0, len(prepared))
	rollbackAll := func() {
		for i := len(staged) - 1; i >= 0; i-- {
			if staged[i].wt != nil {
				_ = worktree.Discard(staged[i].wt)
			}
			_, _ = s.store.DeleteJam(staged[i].jam.ID)
		}
	}

	for _, pt := range prepared {
		jam, _, err := s.store.CreateCrew(store.CreateCrewParams{
			CaptainID:              captainID,
			Title:                  pt.spec.Title,
			TitleSource:            store.TitleSourceManual,
			WorkspacePath:          pt.wsPath,
			AdditionalDirs:         pt.normalizedAddDirs,
			Model:                  pt.model,
			AcpThoughtLevel:        pt.thoughtLevel,
			AcpMode:                pt.mode,
			CrewRole:               pt.role,
			CrewTier:               pt.appliedTier,
			CrewTierReason:         pt.tierReason,
			ExecutionTarget:        pt.execTarget,
			AssignedSkills:         pt.skills,
			ReviewTargetWorktreeID: pt.reviewTargetWorktreeID,
			TaskID:                 pt.spec.TaskID,
		})
		if err != nil {
			rollbackAll()
			return nil, err
		}

		entry := stagedCrew{jam: jam, spec: pt.spec}
		staged = append(staged, entry)
		idx := len(staged) - 1

		if pt.useWorktree {
			repoRoot, repoErr := worktree.ResolveRepoRoot(jam.WorkspacePath)
			if repoErr != nil {
				if pt.worktreeExplicit {
					rollbackAll()
					return nil, fmt.Errorf("为船员 %s 创建隔离 worktree 失败：%w", pt.spec.Title, repoErr)
				}
				continue
			}
			wtBaseDir := strings.TrimSpace(s.store.GetSettings().WorktreeBaseDir)
			wt, wtErr := worktree.Create(repoRoot, jam.ID, wtBaseDir)
			if wtErr != nil {
				if !pt.worktreeExplicit && strings.Contains(wtErr.Error(), "HEAD 不存在") {
					// Unborn Git repository without initial commit: skip auto worktree gracefully.
					continue
				}
				rollbackAll()
				return nil, fmt.Errorf("为船员 %s 创建隔离 worktree 失败：%w", pt.spec.Title, wtErr)
			}
			wt.CaptainID = captainID
			staged[idx].wt = wt
			if saveErr := s.store.SaveWorktree(*wt); saveErr != nil {
				rollbackAll()
				return nil, saveErr
			}
			updatedJam, ok := s.store.UpdateJam(jam.ID, func(j *store.Jam) {
				j.WorktreeID = wt.ID
				j.WorkspacePath = wt.WtPath
			})
			if !ok {
				rollbackAll()
				return nil, fmt.Errorf("更新船员 %s Worktree 绑定失败", pt.spec.Title)
			}
			staged[idx].jam = updatedJam
		}
	}

	// Phase 2: All crews & worktrees succeeded — finalize tasks, working state, events, and launch!
	now := nowISO()
	var dispatched []dispatchedCrewSummary
	var createdJams []store.Jam
	var createdCards []store.ThreadCard
	var createdWorktrees []store.WorktreeRecord
	var updatedTasks []store.CaptainTask

	type launchItem struct {
		jamID string
		brief string
	}
	toLaunch := make([]launchItem, 0, len(staged))

	for i := range staged {
		jam := staged[i].jam
		spec := staged[i].spec
		if staged[i].wt != nil {
			createdWorktrees = append(createdWorktrees, *staged[i].wt)
		}

		if jam.TaskID != "" {
			if updatedTask, ok := s.store.UpdateTask(jam.TaskID, func(tk *store.CaptainTask) {
				tk.AssigneeCrewID = jam.ID
				if tk.Status == store.TaskStatusTodo || tk.Status == store.TaskStatusWaiting {
					tk.Status = store.TaskStatusInProgress
				}
			}); ok {
				updatedTasks = append(updatedTasks, updatedTask)
			}
		}

		// Mark jam as working immediately while still holding s.dispatchMu so concurrent
		// dispatch calls see accurate activeCount.
		if workingJam, ok := s.store.UpdateJam(jam.ID, func(j *store.Jam) {
			j.Status = store.JamStatusWorking
			j.ActiveRunStartedAt = now
		}); ok {
			jam = workingJam
		}
		// Atomically bind WorktreeReviewRunning BEFORE unlocking and calling EnqueuePrompt so fast-failing
		// reviewer turns never race with caller post-dispatch updates.
		if wtID := strings.TrimSpace(jam.ReviewTargetWorktreeID); wtID != "" {
			initSummary := fmt.Sprintf("正在由独立审查船员 %s 执行审查", jam.Code)
			if rk := strings.TrimSpace(spec.ReviewKind); rk != "" {
				initSummary = fmt.Sprintf("正在由独立审查船员 %s 执行 /%s 审查", jam.Code, rk)
			}
			if updatedWt, wtErr := s.store.UpdateWorktreeReview(wtID, store.WorktreeReviewRunning, jam.ID, initSummary); wtErr == nil {
				replaced := false
				for wi := range createdWorktrees {
					if createdWorktrees[wi].ID == updatedWt.ID {
						createdWorktrees[wi] = updatedWt
						replaced = true
						break
					}
				}
				if !replaced {
					createdWorktrees = append(createdWorktrees, updatedWt)
				}
			}
		}
		card, _ := s.store.BuildThreadCard(jam.ID)

		ev, evErr := s.store.AppendEvent(jam.ID, "message", map[string]any{
			"actor": map[string]any{
				"type":  "agent",
				"jamId": captainID,
				"code":  capJam.Code,
			},
			"text":     spec.Brief,
			"delivery": "queue",
		})
		if evErr == nil {
			s.BroadcastEvent(ev)
		}

		createdJams = append(createdJams, jam)
		createdCards = append(createdCards, card)
		dispatched = append(dispatched, dispatchedCrewSummary{
			JamID:                  jam.ID,
			Code:                   jam.Code,
			Title:                  jam.Title,
			Role:                   jam.CrewRole,
			Tier:                   jam.CrewTier,
			TierReason:             jam.CrewTierReason,
			WorkspacePath:          jam.WorkspacePath,
			WorktreeID:             jam.WorktreeID,
			TaskID:                 jam.TaskID,
			Model:                  jam.Model,
			ThoughtLevel:           jam.AcpThoughtLevel,
			Mode:                   jam.AcpMode,
			ExecutionTarget:        jam.ExecutionTarget,
			Skills:                 jam.AssignedSkills,
			ReviewTargetWorktreeID: jam.ReviewTargetWorktreeID,
			Status:                 jam.Status,
		})
		toLaunch = append(toLaunch, launchItem{jamID: jam.ID, brief: spec.Brief})
	}

	refreshedCap, _ := s.store.GetCaptain(captainID)
	if capCard, ok := s.store.BuildThreadCard(captainID); ok {
		createdCards = append(createdCards, capCard)
	}

	// Release dispatchMu before broadcasting and enqueuing background prompts.
	unlock()

	s.BroadcastStatePatch(store.StatePatch{
		Captains:  []store.CaptainMeta{refreshedCap},
		Jams:      createdJams,
		Cards:     createdCards,
		Tasks:     updatedTasks,
		Worktrees: createdWorktrees,
	})
	s.SyncTaskbar()

	for _, item := range toLaunch {
		if err := s.acpMgr.EnqueuePrompt(item.jamID, PromptRequest{
			Text:     item.brief,
			Delivery: "queue",
		}); err != nil {
			errMsg := fmt.Sprintf("船员任务入队失败：%v", err)
			if ev, evErr := s.store.AppendEvent(item.jamID, "error", map[string]any{
				"code":        "ENQUEUE_ERROR",
				"message":     errMsg,
				"recoverable": true,
			}); evErr == nil {
				s.BroadcastEvent(ev)
			}
			if failedJam, ok := s.store.UpdateJam(item.jamID, func(j *store.Jam) {
				j.Status = store.JamStatusError
				j.FinalState = "error"
				j.ActiveRunStartedAt = ""
				j.LastSummary = compactSummary(errMsg, 160)
			}); ok {
				var cards []store.ThreadCard
				if c, cOk := s.store.BuildThreadCard(failedJam.ID); cOk {
					cards = append(cards, c)
				}
				if failedJam.CaptainID != "" {
					if cc, ccOk := s.store.BuildThreadCard(failedJam.CaptainID); ccOk {
						cards = append(cards, cc)
					}
				}
				s.BroadcastStatePatch(store.StatePatch{
					Jams:  []store.Jam{failedJam},
					Cards: cards,
				})
			}
		}
	}

	return &dispatchOutcome{
		Status:     "dispatched",
		Dispatched: dispatched,
		TaskCount:  len(dispatched),
	}, nil
}

func (s *Server) resolveCrewForCaptain(captainID, rawRef string) (store.Jam, bool) {
	ref := strings.TrimSpace(rawRef)
	if ref == "" {
		return store.Jam{}, false
	}
	if j, ok := s.store.GetJam(ref); ok && j.Role == store.RoleCrew && j.CaptainID == captainID {
		return j, true
	}
	if j, ok := s.store.GetJamByCode(ref); ok && j.Role == store.RoleCrew && j.CaptainID == captainID {
		return j, true
	}
	return store.Jam{}, false
}

func (s *Server) resolveTaskForCaptain(captainID, rawRef string) (store.CaptainTask, bool) {
	ref := strings.TrimSpace(rawRef)
	if ref == "" {
		return store.CaptainTask{}, false
	}
	if t, ok := s.store.GetTask(ref); ok && (captainID == "" || t.CaptainID == captainID) {
		return t, true
	}
	if t, ok := s.store.GetTaskByCode(captainID, ref); ok {
		return t, true
	}
	return store.CaptainTask{}, false
}

func (s *Server) mcpToolListCrew(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		IncludeArchived bool `json:"includeArchived"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("list_crew 参数解析失败: %v", err))
	}

	crew := s.store.ListCrewByCaptain(captainID)
	items := make([]map[string]any, 0, len(crew))
	for _, c := range crew {
		if !args.IncludeArchived && c.Status == store.JamStatusArchived {
			continue
		}
		items = append(items, map[string]any{
			"jamId":                  c.ID,
			"code":                   c.Code,
			"title":                  c.Title,
			"crewRole":               c.CrewRole,
			"crewTier":               c.CrewTier,
			"crewTierReason":         c.CrewTierReason,
			"executionTarget":        c.ExecutionTarget,
			"assignedSkills":         c.AssignedSkills,
			"reviewTargetWorktreeId": c.ReviewTargetWorktreeID,
			"status":                 c.Status,
			"finalState":             c.FinalState,
			"model":                  c.Model,
			"workspacePath":          c.WorkspacePath,
			"worktreeId":             c.WorktreeID,
			"taskId":                 c.TaskID,
			"personActive":           c.PersonActive,
			"lastSummary":            c.LastSummary,
			"unread":                 c.Unread,
			"updatedAt":              c.UpdatedAt,
		})
	}
	return mcpToolSuccess(map[string]any{
		"captainId": captainID,
		"crew":      items,
		"count":     len(items),
	})
}

func (s *Server) mcpToolReadCrew(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		CrewID string `json:"crewId"`
		JamID  string `json:"jamId"`
		Code   string `json:"code"`
		Limit  int    `json:"limit"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("read_crew 参数解析失败: %v", err))
	}
	ref := firstNonEmptyString(args.CrewID, args.JamID, args.Code)
	crew, ok := s.resolveCrewForCaptain(captainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("未在当前船长麾下找到船员: %s", ref))
	}

	limit := args.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	events := s.store.ListEvents(crew.ID, limit)
	reportContent := ""
	reportExists := false
	reportNote := ""
	reportPath := fmt.Sprintf("reports/%s.md", crew.Code)
	if content, err := s.store.ReadDriveFile(captainID, reportPath); err == nil {
		reportContent = content
		reportExists = true
	} else if errors.Is(err, os.ErrNotExist) {
		reportNote = fmt.Sprintf("报告文件 %s 尚未生成（船员可能仍在执行或未调用 report_to_captain 写入报告）", reportPath)
	} else {
		reportNote = fmt.Sprintf("读取报告文件 %s 失败: %v", reportPath, err)
	}

	res := map[string]any{
		"crew": map[string]any{
			"jamId":                  crew.ID,
			"code":                   crew.Code,
			"title":                  crew.Title,
			"crewRole":               crew.CrewRole,
			"executionTarget":        crew.ExecutionTarget,
			"assignedSkills":         crew.AssignedSkills,
			"reviewTargetWorktreeId": crew.ReviewTargetWorktreeID,
			"status":                 crew.Status,
			"finalState":             crew.FinalState,
			"model":                  crew.Model,
			"workspacePath":          crew.WorkspacePath,
			"worktreeId":             crew.WorktreeID,
			"taskId":                 crew.TaskID,
			"personActive":           crew.PersonActive,
			"lastSummary":            crew.LastSummary,
			"updatedAt":              crew.UpdatedAt,
		},
		"reportPath":   reportPath,
		"reportExists": reportExists,
		"report":       reportContent,
		"events":       events,
	}
	if reportNote != "" {
		res["reportNote"] = reportNote
	}
	return mcpToolSuccess(res)
}

func (s *Server) mcpToolMessageCrew(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		CrewID   string `json:"crewId"`
		JamID    string `json:"jamId"`
		Code     string `json:"code"`
		Message  string `json:"message"`
		Text     string `json:"text"`
		Delivery string `json:"delivery"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("message_crew 参数解析失败: %v", err))
	}

	capMeta, ok := s.store.GetCaptain(captainID)
	if !ok {
		return mcpToolError(fmt.Sprintf("船长不存在: %s", captainID))
	}
	if capMeta.Paused {
		return mcpToolError("当前船长处于暂停状态，无法向船员发送消息或唤醒船员")
	}

	ref := firstNonEmptyString(args.CrewID, args.JamID, args.Code)
	crew, ok := s.resolveCrewForCaptain(captainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("未在当前船长麾下找到船员: %s", ref))
	}
	msg := strings.TrimSpace(firstNonEmptyString(args.Message, args.Text))
	if msg == "" {
		return mcpToolError("message 不能为空")
	}

	delivery := strings.ToLower(strings.TrimSpace(args.Delivery))
	if delivery != "interrupt" {
		delivery = "queue"
	}

	// Enforce MaxConcurrentCrew when waking a non-active crew under dispatchMu.
	s.dispatchMu.Lock()
	crew, _ = s.store.GetJam(crew.ID)
	if crew.PersonActive {
		s.dispatchMu.Unlock()
		return mcpToolError(fmt.Sprintf("船员 %s 正由用户人工接管中，暂停船长自动插话。请等待用户交还对话后再联系该船员。", crew.Code))
	}
	isAlreadyActive := crew.Status == store.JamStatusWorking || crew.Status == store.JamStatusWaiting
	if !isAlreadyActive {
		settings := s.store.GetSettings()
		maxCrew := settings.MaxConcurrentCrew
		if maxCrew <= 0 {
			maxCrew = store.DefaultMaxCrew
		}
		activeCount := 0
		var activeCodes []string
		for _, c := range s.store.ListCrewByCaptain(captainID) {
			if c.Status == store.JamStatusWorking || c.Status == store.JamStatusWaiting {
				activeCount++
				activeCodes = append(activeCodes, c.Code)
			}
		}
		if activeCount >= maxCrew {
			s.dispatchMu.Unlock()
			return mcpToolError(fmt.Sprintf(
				"超出最大并发船员上限（当前活跃 %d/%d：%s），无法唤醒船员 %s。请先等待或归档其他船员。",
				activeCount, maxCrew, strings.Join(activeCodes, ", "), crew.Code,
			))
		}
	}

	updatedCrew, _ := s.store.UpdateJam(crew.ID, func(j *store.Jam) {
		if j.Status == store.JamStatusArchived || j.Status == store.JamStatusDone || j.Status == store.JamStatusError {
			j.Status = store.JamStatusIdle
			j.SettledAt = ""
		}
		j.Unread = false
	})
	s.dispatchMu.Unlock()

	s.acpMgr.emitJamAndCardPatch(updatedCrew)

	capJam, _ := s.store.GetJam(captainID)
	ev, err := s.store.AppendEvent(crew.ID, "message", map[string]any{
		"actor": map[string]any{
			"type":  "agent",
			"jamId": captainID,
			"code":  capJam.Code,
		},
		"text":     msg,
		"delivery": delivery,
	})
	if err != nil {
		return mcpToolError(err.Error())
	}
	s.BroadcastEvent(ev)

	if err := s.acpMgr.EnqueuePrompt(crew.ID, PromptRequest{
		Text:     msg,
		Delivery: delivery,
	}); err != nil {
		return mcpToolError(err.Error())
	}

	return mcpToolSuccess(map[string]any{
		"accepted": true,
		"crewId":   crew.ID,
		"crewCode": crew.Code,
		"delivery": delivery,
		"eventSeq": ev.Seq,
	})
}

func (s *Server) mcpToolArchiveCrew(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		CrewID          string `json:"crewId"`
		JamID           string `json:"jamId"`
		Code            string `json:"code"`
		DiscardWorktree bool   `json:"discardWorktree"`
		Force           bool   `json:"force"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("archive_crew 参数解析失败: %v", err))
	}
	ref := firstNonEmptyString(args.CrewID, args.JamID, args.Code)
	crew, ok := s.resolveCrewForCaptain(captainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("未在当前船长麾下找到船员: %s", ref))
	}

	archived, settledAt, err := s.archiveCrewJam(crew.ID, args.DiscardWorktree, args.Force)
	if err != nil {
		return mcpToolError(err.Error())
	}
	return mcpToolSuccess(map[string]any{
		"archived":  true,
		"crewId":    archived.ID,
		"crewCode":  archived.Code,
		"settledAt": settledAt,
	})
}

func (s *Server) archiveCrewJam(jamID string, discardWorktree bool, force bool) (store.Jam, string, error) {
	jam, ok := s.store.GetJam(jamID)
	if !ok {
		return store.Jam{}, "", fmt.Errorf("会话不存在: %s", jamID)
	}

	var activeWt *store.WorktreeRecord
	if jam.WorktreeID != "" {
		if wtSnapshot, wtOk := s.store.GetWorktree(jam.WorktreeID); wtOk && wtSnapshot.Status == "active" {
			releaseOp, lockErr := s.acpMgr.BeginWorktreeLifecycleOp(wtSnapshot, false)
			if lockErr != nil {
				return store.Jam{}, "", lockErr
			}
			defer releaseOp()

			latestJam, jFound := s.store.GetJam(jamID)
			if !jFound {
				return store.Jam{}, "", fmt.Errorf("会话不存在: %s", jamID)
			}
			jam = latestJam
			if wtLatest, latestOk := s.store.GetWorktree(wtSnapshot.ID); latestOk && wtLatest.Status == "active" {
				if wtLatest.PendingOp != "" && wtLatest.PendingOp != "discard" {
					return store.Jam{}, "", fmt.Errorf("worktree %s 正在执行 %s 收尾，请先完成对应恢复操作", wtLatest.ID, wtLatest.PendingOp)
				}
				wtCopy := wtLatest
				activeWt = &wtCopy
			}
		}
	}

	var removedWorktreeIDs []string
	var updatedWorktrees []store.WorktreeRecord
	var updatedJam store.Jam
	var settledAt string

	if activeWt != nil {
		processedWt, _, rpcErr := s.discardWorktreePhase1(*activeWt, force, true)
		if rpcErr != nil {
			if rpcErr.Code == "WORKTREE_DIRTY" {
				return store.Jam{}, "", fmt.Errorf("%w：%s", errArchiveWorktreeDirty, rpcErr.Message)
			}
			return store.Jam{}, "", errors.New(rpcErr.Message)
		}
		*activeWt = processedWt

		if latestWt, ok := s.store.GetWorktree(activeWt.ID); ok {
			activeWt.ReviewStatus = latestWt.ReviewStatus
			activeWt.ReviewCrewID = latestWt.ReviewCrewID
			activeWt.ReviewSummary = latestWt.ReviewSummary
			activeWt.ReviewUpdatedAt = latestWt.ReviewUpdatedAt
		}
		if activeWt.ReviewStatus == store.WorktreeReviewRunning {
			activeWt.ReviewStatus = store.WorktreeReviewNone
			activeWt.ReviewCrewID = ""
			activeWt.ReviewSummary = "编码船员已归档，独立审查已中止"
			activeWt.ReviewUpdatedAt = nowISO()
		}
		var jamOk bool
		var saveErr error
		updatedJam, jamOk, saveErr = s.store.CompleteWorktreeLifecycle(*activeWt, true)
		if saveErr != nil {
			return store.Jam{}, "", fmt.Errorf("保存 Worktree 清理与归档状态失败: %v", saveErr)
		}
		if jamOk {
			settledAt = updatedJam.SettledAt
		}
		removedWorktreeIDs = append(removedWorktreeIDs, activeWt.ID)
	} else {
		s.acpMgr.StopJam(jam.ID)
		s.acpMgr.InvalidateSession(jam.ID)
		settledAt = nowISO()
		updatedJam, _ = s.store.UpdateJam(jam.ID, func(j *store.Jam) {
			j.Status = store.JamStatusArchived
			j.SettledAt = settledAt
			j.Unread = false
			j.ActiveRunStartedAt = ""
			j.PersonActive = false
		})
	}

	if strings.TrimSpace(jam.ReviewTargetWorktreeID) != "" {
		if resetWT, reset := s.acpMgr.resetRunningWorktreeReview(jam.ReviewTargetWorktreeID, jam.ID, "独立审查船员已归档，请重新发起审查"); reset {
			updatedWorktrees = append(updatedWorktrees, resetWT)
		}
	}

	ev, err := s.store.AppendEvent(jam.ID, "control", map[string]any{
		"command": "archive",
		"actor":   map[string]any{"type": "system", "service": "captain"},
	})
	if err == nil {
		s.BroadcastEvent(ev)
	}

	var cards []store.ThreadCard
	if c, ok := s.store.BuildThreadCard(updatedJam.ID); ok {
		cards = append(cards, c)
	}
	if updatedJam.CaptainID != "" {
		if cc, ok := s.store.BuildThreadCard(updatedJam.CaptainID); ok {
			cards = append(cards, cc)
		}
	}
	s.BroadcastStatePatch(store.StatePatch{
		Jams:               []store.Jam{updatedJam},
		Cards:              cards,
		Worktrees:          updatedWorktrees,
		RemovedWorktreeIDs: removedWorktreeIDs,
	})
	s.SyncTaskbar()

	return updatedJam, settledAt, nil
}

func (s *Server) mcpToolTaskList(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Status string `json:"status"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("task_list 参数解析失败: %v", err))
	}
	status := strings.TrimSpace(args.Status)
	if status != "" && !store.IsValidTaskStatus(status) {
		return mcpToolError(fmt.Sprintf("非法的任务状态筛选值: %q（可选值：todo, in_progress, waiting, needs_you, in_review, done, canceled）", status))
	}
	tasks := s.store.ListTasks(captainID, status)
	return mcpToolSuccess(map[string]any{
		"captainId": captainID,
		"tasks":     tasks,
		"count":     len(tasks),
	})
}

func (s *Server) mcpToolTaskCreate(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		ParentID       string   `json:"parentId"`
		Title          string   `json:"title"`
		Description    string   `json:"description"`
		Status         string   `json:"status"`
		Priority       string   `json:"priority"`
		AssigneeCrewID string   `json:"assigneeCrewId"`
		AssigneeHuman  bool     `json:"assigneeHuman"`
		BlockedBy      []string `json:"blockedBy"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("task_create 参数解析失败: %v", err))
	}
	status := strings.TrimSpace(args.Status)
	if status != "" && !store.IsValidTaskStatus(status) {
		return mcpToolError(fmt.Sprintf("非法的任务状态: %q（可选值：todo, in_progress, waiting, needs_you, in_review, done, canceled）", status))
	}
	priority := strings.TrimSpace(args.Priority)
	if priority != "" && !store.IsValidTaskPriority(priority) {
		return mcpToolError(fmt.Sprintf("非法的任务优先级: %q（可选值：urgent, high, normal, low）", priority))
	}

	parentID := strings.TrimSpace(args.ParentID)
	if parentID != "" {
		if pt, ok := s.resolveTaskForCaptain(captainID, parentID); ok {
			parentID = pt.ID
		}
	}
	assigneeCrewID := strings.TrimSpace(args.AssigneeCrewID)
	if assigneeCrewID != "" {
		if c, ok := s.resolveCrewForCaptain(captainID, assigneeCrewID); ok {
			assigneeCrewID = c.ID
		}
	}
	blockedBy := make([]string, 0, len(args.BlockedBy))
	for _, b := range args.BlockedBy {
		if bt, ok := s.resolveTaskForCaptain(captainID, b); ok {
			blockedBy = append(blockedBy, bt.ID)
		} else if trimmed := strings.TrimSpace(b); trimmed != "" {
			blockedBy = append(blockedBy, trimmed)
		}
	}

	task, err := s.store.CreateTask(store.CreateTaskParams{
		CaptainID:      captainID,
		ParentID:       parentID,
		OwnerJamID:     captainID,
		Title:          args.Title,
		Description:    args.Description,
		Status:         status,
		Priority:       priority,
		AssigneeCrewID: assigneeCrewID,
		AssigneeHuman:  args.AssigneeHuman,
		BlockedBy:      blockedBy,
	})
	if err != nil {
		return mcpToolError(err.Error())
	}

	s.BroadcastStatePatch(store.StatePatch{
		Tasks: []store.CaptainTask{task},
	})
	return mcpToolSuccess(map[string]any{"task": task})
}

func (s *Server) mcpToolTaskUpdate(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		TaskID         string         `json:"taskId"`
		ID             string         `json:"id"`
		Title          *string        `json:"title"`
		Description    *string        `json:"description"`
		Status         *string        `json:"status"`
		Priority       *string        `json:"priority"`
		ParentID       OptionalString `json:"parentId"`
		AssigneeCrewID OptionalString `json:"assigneeCrewId"`
		AssigneeHuman  *bool          `json:"assigneeHuman"`
		BlockedBy      *[]string      `json:"blockedBy"`
		Comment        string         `json:"comment"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("task_update 参数解析失败: %v", err))
	}

	ref := firstNonEmptyString(args.TaskID, args.ID)
	existing, ok := s.resolveTaskForCaptain(captainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("未在当前船长任务板找到任务: %s", ref))
	}

	var input store.UpdateTaskInput
	if args.Title != nil {
		trimmed := strings.TrimSpace(*args.Title)
		if trimmed == "" {
			return mcpToolError("任务标题不能为空")
		}
		input.Title = &trimmed
	}
	if args.Description != nil {
		desc := strings.TrimSpace(*args.Description)
		input.Description = &desc
	}
	if args.Status != nil {
		st := strings.TrimSpace(*args.Status)
		if !store.IsValidTaskStatus(st) {
			return mcpToolError(fmt.Sprintf("非法的任务状态: %q（可选值：todo, in_progress, waiting, needs_you, in_review, done, canceled）", st))
		}
		input.Status = &st
	}
	if args.Priority != nil {
		pr := strings.TrimSpace(*args.Priority)
		if !store.IsValidTaskPriority(pr) {
			return mcpToolError(fmt.Sprintf("非法的任务优先级: %q（可选值：urgent, high, normal, low）", pr))
		}
		input.Priority = &pr
	}
	if args.ParentID.Set {
		pid := strings.TrimSpace(args.ParentID.Value)
		if args.ParentID.Null || pid == "" {
			input.ClearParentID = true
		} else {
			if pt, ok := s.resolveTaskForCaptain(captainID, pid); ok {
				pid = pt.ID
			}
			input.ParentID = &pid
		}
	}
	if args.AssigneeCrewID.Set {
		cid := strings.TrimSpace(args.AssigneeCrewID.Value)
		if args.AssigneeCrewID.Null || cid == "" {
			input.ClearAssigneeCrewID = true
		} else {
			if c, ok := s.resolveCrewForCaptain(captainID, cid); ok {
				cid = c.ID
			}
			input.AssigneeCrewID = &cid
		}
	}
	if args.AssigneeHuman != nil {
		input.AssigneeHuman = args.AssigneeHuman
	}
	if args.BlockedBy != nil {
		resolved := make([]string, 0, len(*args.BlockedBy))
		for _, b := range *args.BlockedBy {
			if bt, ok := s.resolveTaskForCaptain(captainID, b); ok {
				resolved = append(resolved, bt.ID)
			} else if trimmed := strings.TrimSpace(b); trimmed != "" {
				resolved = append(resolved, trimmed)
			}
		}
		if err := s.store.ValidateTaskDAG(existing.ID, resolved); err != nil {
			return mcpToolError(fmt.Sprintf("任务依赖存在环路，拒绝更新: %v", err))
		}
		input.BlockedBy = &resolved
	}

	updated, err := s.store.UpdateTaskWithInput(existing.ID, input)
	if err != nil {
		return mcpToolError(fmt.Sprintf("更新任务失败: %v", err))
	}

	if body := strings.TrimSpace(args.Comment); body != "" {
		capMeta, _ := s.store.GetCaptain(captainID)
		commented, cErr := s.store.AddTaskComment(updated.ID, store.TaskComment{
			AuthorType: "captain",
			AuthorID:   captainID,
			AuthorName: capMeta.Alias,
			Body:       body,
		})
		if cErr != nil {
			return mcpToolError(fmt.Sprintf("追加任务评论失败: %v", cErr))
		}
		updated = commented
	}

	patch := store.StatePatch{
		Tasks: []store.CaptainTask{updated},
	}

	var remainingOpenTasks []map[string]any
	if updated.Status == store.TaskStatusDone || updated.Status == store.TaskStatusCanceled {
		allTasks := s.store.ListTasks(captainID, "")
		assigneeID := strings.TrimSpace(updated.AssigneeCrewID)
		assigneeHasOpenTask := false
		remainingOpenTasks = make([]map[string]any, 0)
		for _, t := range allTasks {
			if t.Status == store.TaskStatusDone || t.Status == store.TaskStatusCanceled {
				continue
			}
			if assigneeID != "" && t.AssigneeCrewID == assigneeID {
				assigneeHasOpenTask = true
			}
			remainingOpenTasks = append(remainingOpenTasks, map[string]any{
				"id":             t.ID,
				"code":           t.Code,
				"title":          t.Title,
				"status":         t.Status,
				"assigneeCrewId": t.AssigneeCrewID,
			})
		}

		if assigneeID != "" && !assigneeHasOpenTask {
			if crew, ok := s.store.GetJam(assigneeID); ok &&
				(crew.Status == store.JamStatusDone || crew.Status == store.JamStatusIdle) &&
				crew.Unread {
				hasActiveWorktree := false
				if wtID := strings.TrimSpace(crew.WorktreeID); wtID != "" {
					if wt, wtOk := s.store.GetWorktree(wtID); wtOk && wt.Status == "active" {
						hasActiveWorktree = true
					}
				}
				if !hasActiveWorktree && len(s.store.ListAsks(crew.ID, store.AskStatusLive)) == 0 {
					if clearedCrew, clearedOk := s.store.UpdateJam(crew.ID, func(j *store.Jam) {
						j.Unread = false
					}); clearedOk {
						patch.Jams = append(patch.Jams, clearedCrew)
						if cCard, cOk := s.store.BuildThreadCard(clearedCrew.ID); cOk {
							patch.Cards = append(patch.Cards, cCard)
						}
						if capCard, capOk := s.store.BuildThreadCard(captainID); capOk {
							patch.Cards = append(patch.Cards, capCard)
						}
					}
				}
			}
		}
	}

	s.BroadcastStatePatch(patch)

	res := map[string]any{"task": updated}
	if updated.Status == store.TaskStatusDone || updated.Status == store.TaskStatusCanceled {
		res["remainingOpenCount"] = len(remainingOpenTasks)
		res["remainingOpenTasks"] = remainingOpenTasks
		if len(remainingOpenTasks) > 0 {
			res["hint"] = fmt.Sprintf(
				"任务板尚有 %d 个未闭环任务（含 in_review / in_progress），请核验已被修复或覆盖的前置任务并一并调用 task_update(status=\"done\") 核销后再结项。",
				len(remainingOpenTasks),
			)
		}
	}
	if updated.Status == store.TaskStatusDone {
		unlocked := s.store.FindUnlockedTasksByDone(captainID, updated.ID)
		res["unlockedTasks"] = unlocked
	}
	return mcpToolSuccess(res)
}

func (s *Server) mcpToolDriveRead(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Path string `json:"path"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("drive_read 参数解析失败: %v", err))
	}
	relPath := strings.TrimSpace(args.Path)
	if relPath == "" {
		files, err := s.store.ListDriveFiles(captainID)
		if err != nil {
			return mcpToolError(err.Error())
		}
		return mcpToolSuccess(map[string]any{
			"captainId": captainID,
			"files":     files,
		})
	}
	content, err := s.store.ReadDriveFile(captainID, relPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return mcpToolError(fmt.Sprintf("Drive 文件不存在: %s", relPath))
		}
		return mcpToolError(err.Error())
	}
	return mcpToolSuccess(map[string]any{
		"captainId": captainID,
		"path":      normalizeDriveRelPath(relPath),
		"content":   content,
	})
}

func (s *Server) mcpToolDriveWrite(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Path    string `json:"path"`
		Content string `json:"content"`
		Append  bool   `json:"append"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("drive_write 参数解析失败: %v", err))
	}
	relPath := strings.TrimSpace(args.Path)
	if relPath == "" {
		return mcpToolError("path 不能为空")
	}

	info, err := s.store.WriteDriveFileWithOptions(captainID, relPath, args.Content, args.Append)
	if err != nil {
		return mcpToolError(err.Error())
	}
	s.broadcastDriveChanged(captainID, info.Path)
	return mcpToolSuccess(map[string]any{
		"captainId": captainID,
		"file":      info,
	})
}

type clarifyOptionInput struct {
	ID          string `json:"id"`
	OptionID    string `json:"optionId"`
	Label       string `json:"label"`
	Name        string `json:"name"`
	Description string `json:"description"`
}

func buildClarifyAskOptions(raw []clarifyOptionInput) []store.AskOption {
	opts := make([]store.AskOption, 0, len(raw))
	for i, item := range raw {
		optID := firstNonEmptyString(item.ID, item.OptionID)
		label := firstNonEmptyString(item.Label, item.Name, optID)
		if label == "" {
			continue
		}
		if optID == "" {
			optID = fmt.Sprintf("opt_%d", i+1)
		}
		opts = append(opts, store.AskOption{
			OptionID:    optID,
			Name:        label,
			Kind:        "clarify_option",
			Description: strings.TrimSpace(item.Description),
		})
	}
	return opts
}

func (s *Server) mcpToolClarifyQuestions(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Title    string               `json:"title"`
		Question string               `json:"question"`
		Options  []clarifyOptionInput `json:"options"`
		TaskID   string               `json:"taskId"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("clarify_questions 参数解析失败: %v", err))
	}

	title := strings.TrimSpace(args.Title)
	question := strings.TrimSpace(args.Question)
	if title == "" && question == "" {
		return mcpToolError("clarify_questions 需要提供 title 或 question")
	}
	if title == "" {
		title = compactSummary(question, 40)
	}
	if question == "" {
		question = title
	}

	if tid := strings.TrimSpace(args.TaskID); tid != "" {
		if tk, ok := s.resolveTaskForCaptain(captainID, tid); ok {
			if !strings.Contains(question, tk.Code) {
				question = fmt.Sprintf("[%s] %s", tk.Code, question)
			}
		}
	}

	askOpts := buildClarifyAskOptions(args.Options)
	ask, err := s.store.UpsertAsk(store.PendingAsk{
		ID:          "ask_" + randomHexID(8),
		JamID:       captainID,
		CaptainID:   captainID,
		Kind:        store.AskKindClarify,
		Status:      store.AskStatusLive,
		Title:       title,
		Description: question,
		Options:     askOpts,
		CreatedAt:   nowISO(),
	})
	if err != nil {
		return mcpToolError(err.Error())
	}

	patch := store.StatePatch{
		Asks: []store.PendingAsk{ask},
	}
	if card, ok := s.store.BuildThreadCard(captainID); ok {
		patch.Cards = []store.ThreadCard{card}
	}
	s.BroadcastStatePatch(patch)
	s.SyncTaskbar()

	return mcpToolSuccess(map[string]any{
		"status": "awaiting_user_answer",
		"askId":  ask.ID,
		"ask":    ask,
	})
}

func (s *Server) mcpToolUpdateDigest(captainID string, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Content       string   `json:"content"`
		NeedsYouItems []string `json:"needsYouItems"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("update_digest 参数解析失败: %v", err))
	}

	content := strings.TrimSpace(args.Content)
	cleanNeeds := make([]string, 0, len(args.NeedsYouItems))
	for _, item := range args.NeedsYouItems {
		if t := strings.TrimSpace(item); t != "" {
			cleanNeeds = append(cleanNeeds, t)
		}
	}
	if content == "" && len(cleanNeeds) == 0 {
		return mcpToolError("update_digest 需要提供 content 或 needsYouItems")
	}

	var finalContent string
	if len(cleanNeeds) > 0 && !strings.Contains(strings.ToLower(content), "## needs you") {
		var sb strings.Builder
		sb.WriteString("## Needs you\n")
		for _, item := range cleanNeeds {
			sb.WriteString("- ")
			sb.WriteString(item)
			sb.WriteByte('\n')
		}
		if content != "" {
			sb.WriteByte('\n')
			sb.WriteString(content)
			sb.WriteByte('\n')
		}
		finalContent = sb.String()
	} else {
		finalContent = content + "\n"
	}

	info, err := s.store.WriteDriveFileWithOptions(captainID, "DIGEST.md", finalContent, false)
	if err != nil {
		return mcpToolError(err.Error())
	}
	s.broadcastDriveChanged(captainID, info.Path)
	return mcpToolSuccess(map[string]any{
		"captainId":     captainID,
		"file":          info,
		"needsYouCount": len(cleanNeeds),
	})
}

// ---------------------------------------------------------------------------
// Isolated Crew HTTP MCP (/api/mcp/crew/{crewJamID})
// ---------------------------------------------------------------------------

func (s *Server) handleCrewMCP(w http.ResponseWriter, r *http.Request) {
	setCORSHeaders(w)

	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	crewJamID := strings.TrimSpace(strings.TrimPrefix(r.URL.Path, "/api/mcp/crew/"))
	crewJamID = strings.Trim(crewJamID, "/")
	if crewJamID == "" || strings.Contains(crewJamID, "/") {
		writeMCPJSON(w, http.StatusBadRequest, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32602, Message: "Invalid crewJamId in MCP path"},
		})
		return
	}

	// Strictly enforce crew-scoped HMAC token (rejects captain token & sibling crew tokens).
	if !s.authenticateCrewMCPRequest(r, crewJamID) {
		writeMCPJSON(w, http.StatusUnauthorized, mcpRPCResponse{
			JSONRPC: "2.0",
			Error: &mcpRPCError{
				Code:    -32001,
				Message: "Unauthorized: missing or invalid crew MCP token",
			},
		})
		return
	}

	crewJam, ok := s.store.GetJam(crewJamID)
	if !ok || crewJam.Role != store.RoleCrew || strings.TrimSpace(crewJam.CaptainID) == "" {
		writeMCPJSON(w, http.StatusNotFound, mcpRPCResponse{
			JSONRPC: "2.0",
			Error:   &mcpRPCError{Code: -32004, Message: fmt.Sprintf("Crew jam not found: %s", crewJamID)},
		})
		return
	}

	sessionHeader := strings.TrimSpace(r.Header.Get("Mcp-Session-Id"))
	if sessionHeader == "" {
		sessionHeader = "mcp_crew_" + crewJamID
	}
	w.Header().Set("Mcp-Session-Id", sessionHeader)

	switch r.Method {
	case http.MethodDelete:
		w.WriteHeader(http.StatusNoContent)
		return
	case http.MethodGet:
		if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "text/event-stream") {
			w.Header().Set("Allow", "POST, DELETE, OPTIONS")
			http.Error(w, "SSE stream on GET is not enabled; use POST for MCP JSON-RPC", http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":            "agy-crew-mcp",
			"version":         s.serverVersion,
			"protocolVersion": mcpProtocolVersion,
			"crewJamId":       crewJamID,
			"captainId":       crewJam.CaptainID,
		})
		return
	case http.MethodPost:
	default:
		http.Error(w, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}

	s.serveMCPPost(w, r, func(req mcpRPCRequest) (mcpRPCResponse, bool) {
		return s.dispatchCrewMCPRequest(crewJamID, req)
	})
}

func (s *Server) dispatchCrewMCPRequest(crewJamID string, req mcpRPCRequest) (mcpRPCResponse, bool) {
	if strings.HasPrefix(req.Method, "notifications/") || isMCPNotification(req) {
		return mcpRPCResponse{}, false
	}

	resp := mcpRPCResponse{
		JSONRPC: "2.0",
		ID:      req.ID,
	}

	switch req.Method {
	case "initialize":
		negotiatedVersion := negotiateMCPProtocolVersion(req.Params)
		resp.Result = map[string]any{
			"protocolVersion": negotiatedVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "agy-crew-mcp",
				"version": s.serverVersion,
			},
		}

	case "server/discover":
		resp.Result = map[string]any{
			"protocolVersion": mcpProtocolVersion,
			"capabilities": map[string]any{
				"tools": map[string]any{},
			},
			"serverInfo": map[string]any{
				"name":    "agy-crew-mcp",
				"version": s.serverVersion,
			},
			"tools": crewMCPToolDefinitions(),
		}

	case "ping":
		resp.Result = map[string]any{}

	case "tools/list":
		resp.Result = map[string]any{
			"tools": crewMCPToolDefinitions(),
		}

	case "tools/call":
		var callParams struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		}
		if err := json.Unmarshal(req.Params, &callParams); err != nil || strings.TrimSpace(callParams.Name) == "" {
			resp.Error = &mcpRPCError{Code: -32602, Message: "Invalid tools/call params: name is required"}
			return resp, true
		}
		resp.Result = s.executeCrewMCPTool(crewJamID, strings.TrimSpace(callParams.Name), callParams.Arguments)

	default:
		resp.Error = &mcpRPCError{
			Code:    -32601,
			Message: fmt.Sprintf("Method not found: %s", req.Method),
		}
	}

	return resp, true
}

func crewMCPToolDefinitions() []mcpToolDef {
	return []mcpToolDef{
		{
			Name:        "report_to_captain",
			Description: "向船长提交阶段性进展或最终交付报告；传入 reportMarkdown 时自动原子写入船长 Drive 的 reports/<CREW-CODE>.md（零跨目录权限摩擦）；独立审查船员可通过 reviewVerdict 回写被审 Worktree 的审查门禁状态。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"state":          map[string]any{"type": "string", "enum": []string{"working", "final"}, "description": "汇报状态：working（阶段进展）或 final（最终交付）"},
					"summary":        map[string]any{"type": "string", "description": "简明扼要的进展/结论摘要"},
					"reportMarkdown": map[string]any{"type": "string", "description": "可选：完整 Markdown 报告内容，将自动写入 reports/<CREW-CODE>.md"},
					"reviewVerdict":  map[string]any{"type": "string", "enum": []string{"passed", "issues"}, "description": "可选（独立审查船员专用）：审查结论 passed（通过）或 issues（存在问题需修复）"},
				},
				"required": []string{"state", "summary"},
			},
		},
		{
			Name:        "issue_read",
			Description: "只读查看分配给当前船员或与其关联的任务详情与历史评论。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"taskId": map[string]any{"type": "string", "description": "可选：指定任务 ID 或 TSK-N；留空则返回分配给当前船员的全部任务"},
				},
			},
		},
		{
			Name:        "issue_update",
			Description: "更新分配给当前船员的任务状态（仅允许 in_progress / in_review / needs_you / waiting）并附进展评论。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"taskId":  map[string]any{"type": "string", "description": "任务 ID 或 TSK-N（若当前船员已绑定主任务可省略）"},
					"status":  map[string]any{"type": "string", "enum": []string{"in_progress", "in_review", "needs_you", "waiting"}, "description": "可选：推进后的任务状态"},
					"comment": map[string]any{"type": "string", "description": "可选：追加的进展/验收说明评论"},
				},
				"required": []string{"taskId"},
			},
		},
		{
			Name:        "clarify_questions",
			Description: "当船员执行任务遇阻且需要用户亲自拍板时，直接向用户发起结构化澄清卡（进入 Needs you 收件箱）。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"title":    map[string]any{"type": "string", "description": "澄清卡片简短标题"},
					"question": map[string]any{"type": "string", "description": "需用户决策的具体问题"},
					"options": map[string]any{
						"type":        "array",
						"description": "可选：预设选项列表",
						"items": map[string]any{
							"type": "object",
							"properties": map[string]any{
								"id":          map[string]any{"type": "string"},
								"label":       map[string]any{"type": "string"},
								"description": map[string]any{"type": "string"},
							},
						},
					},
				},
				"required": []string{"title", "question"},
			},
		},
		{
			Name:        "worktree_diff",
			Description: "只读获取当前船员关联 Worktree（优先目标被审 Worktree）或工作区 Git 仓库的完整变更 Diff 与文件清单；在只读 plan 模式下也可安全调用。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"ignoreWhitespace": map[string]any{"type": "boolean", "description": "可选：是否忽略空白字符差异（默认 false）"},
					"maxDiffChars":     map[string]any{"type": "integer", "description": "可选：返回 unifiedDiff 的最大字符数（默认 32000，限制在 1000..120000）"},
				},
			},
		},
		{
			Name:        "git_inspect",
			Description: "只读执行白名单 Git 巡检命令（status / log / diff / show），用于查看仓库状态、提交历史及指定提交或相对路径变更；在只读 plan 模式下也可安全调用。",
			InputSchema: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action":   map[string]any{"type": "string", "enum": []string{"status", "log", "diff", "show"}, "description": "必填：只读 Git 巡检动作（status / log / diff / show）"},
					"rev":      map[string]any{"type": "string", "description": "可选（action=show 时必填）：提交哈希、分支/标签或范围（如 HEAD~1、main..HEAD），严禁以 '-' 开头"},
					"path":     map[string]any{"type": "string", "description": "可选：工作区内相对路径，禁止绝对路径、'-' 开头或 '..' 逃逸"},
					"maxCount": map[string]any{"type": "integer", "description": "可选（action=log 时生效）：最多返回的提交条数（默认 10，限制在 1..30）"},
				},
				"required": []string{"action"},
			},
		},
	}
}

func (s *Server) executeCrewMCPTool(crewJamID, toolName string, rawArgs json.RawMessage) mcpCallToolResult {
	crewJam, ok := s.store.GetJam(crewJamID)
	if !ok || crewJam.Role != store.RoleCrew || strings.TrimSpace(crewJam.CaptainID) == "" {
		return mcpToolError(fmt.Sprintf("船员会话不存在: %s", crewJamID))
	}

	switch toolName {
	case "report_to_captain":
		return s.crewToolReportToCaptain(crewJam, rawArgs)
	case "issue_read":
		return s.crewToolIssueRead(crewJam, rawArgs)
	case "issue_update":
		return s.crewToolIssueUpdate(crewJam, rawArgs)
	case "clarify_questions":
		return s.crewToolClarifyQuestions(crewJam, rawArgs)
	case "worktree_diff":
		return s.crewToolWorktreeDiff(crewJam, rawArgs)
	case "git_inspect":
		return s.crewToolGitInspect(crewJam, rawArgs)
	default:
		return mcpToolError(fmt.Sprintf("船员无权调用或未知的 MCP 工具: %s", toolName))
	}
}

func (s *Server) crewToolReportToCaptain(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		State          string `json:"state"`
		Summary        string `json:"summary"`
		ReportMarkdown string `json:"reportMarkdown"`
		ReviewVerdict  string `json:"reviewVerdict"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("report_to_captain 参数解析失败: %v", err))
	}
	state := strings.ToLower(strings.TrimSpace(args.State))
	if state == "" {
		state = "working"
	}
	if state != "working" && state != "final" {
		return mcpToolError(fmt.Sprintf("非法的汇报 state: %q（仅支持 working 或 final）", state))
	}
	summary := strings.TrimSpace(args.Summary)
	if summary == "" {
		return mcpToolError("summary 不能为空")
	}
	verdict := strings.ToLower(strings.TrimSpace(args.ReviewVerdict))
	if verdict != "" && verdict != store.WorktreeReviewPassed && verdict != store.WorktreeReviewIssues {
		return mcpToolError(fmt.Sprintf("非法的 reviewVerdict: %q（仅支持 passed 或 issues）", verdict))
	}

	var reportPath string
	var reportFile *store.DriveFileInfo
	if md := strings.TrimSpace(args.ReportMarkdown); md != "" {
		reportPath = fmt.Sprintf("reports/%s.md", crew.Code)
		info, err := s.store.WriteDriveFileWithOptions(crew.CaptainID, reportPath, args.ReportMarkdown, false)
		if err != nil {
			return mcpToolError(fmt.Sprintf("写入船员报告 %s 失败: %v", reportPath, err))
		}
		reportFile = &info
		s.broadcastDriveChanged(crew.CaptainID, info.Path)
	}

	shortSummary := compactSummary(summary, 180)
	updatedCrew, _ := s.store.UpdateJam(crew.ID, func(j *store.Jam) {
		j.LastSummary = shortSummary
	})

	var updatedWorktrees []store.WorktreeRecord
	var reviewedWt *store.WorktreeRecord
	if targetWtID := strings.TrimSpace(crew.ReviewTargetWorktreeID); targetWtID != "" && verdict != "" {
		if curWt, ok := s.store.GetWorktree(targetWtID); ok && (strings.TrimSpace(curWt.ReviewCrewID) == "" || strings.TrimSpace(curWt.ReviewCrewID) == crew.ID) {
			if wt, wtErr := s.store.UpdateWorktreeReview(targetWtID, verdict, crew.ID, shortSummary); wtErr == nil {
				wtCopy := wt
				reviewedWt = &wtCopy
				updatedWorktrees = append(updatedWorktrees, wt)
			}
		}
	}

	evPayload := map[string]any{
		"key":        "crew.report",
		"state":      state,
		"summary":    summary,
		"reportPath": reportPath,
		"actor": map[string]any{
			"type":  "agent",
			"jamId": crew.ID,
			"code":  crew.Code,
		},
	}
	if verdict != "" {
		evPayload["reviewVerdict"] = verdict
	}
	ev, evErr := s.store.AppendEvent(crew.ID, "notification", evPayload)
	if evErr == nil {
		s.BroadcastEvent(ev)
	}

	var cards []store.ThreadCard
	if c, ok := s.store.BuildThreadCard(updatedCrew.ID); ok {
		cards = append(cards, c)
	}
	if cc, ok := s.store.BuildThreadCard(crew.CaptainID); ok {
		cards = append(cards, cc)
	}
	s.BroadcastStatePatch(store.StatePatch{
		Jams:      []store.Jam{updatedCrew},
		Cards:     cards,
		Worktrees: updatedWorktrees,
	})

	res := map[string]any{
		"ok":       true,
		"state":    state,
		"crewId":   crew.ID,
		"crewCode": crew.Code,
		"summary":  shortSummary,
	}
	if reportPath != "" {
		res["reportPath"] = reportPath
	}
	if reportFile != nil {
		res["file"] = reportFile
	}
	if verdict != "" {
		res["reviewVerdict"] = verdict
	}
	if reviewedWt != nil {
		res["worktree"] = reviewedWt
	}
	return mcpToolSuccess(res)
}

func (s *Server) crewToolIssueRead(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		TaskID string `json:"taskId"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("issue_read 参数解析失败: %v", err))
	}

	allTasks := s.store.ListTasks(crew.CaptainID, "")
	assigned := make([]store.CaptainTask, 0)
	relatedIDs := make(map[string]bool)
	for _, t := range allTasks {
		if t.AssigneeCrewID == crew.ID || (crew.TaskID != "" && t.ID == crew.TaskID) {
			assigned = append(assigned, t)
			relatedIDs[t.ID] = true
			if t.ParentID != "" {
				relatedIDs[t.ParentID] = true
			}
			for _, dep := range t.BlockedBy {
				relatedIDs[dep] = true
			}
		}
	}

	ref := strings.TrimSpace(args.TaskID)
	if ref == "" {
		return mcpToolSuccess(map[string]any{
			"crewId": crew.ID,
			"tasks":  assigned,
			"count":  len(assigned),
		})
	}

	target, ok := s.resolveTaskForCaptain(crew.CaptainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("任务不存在: %s", ref))
	}
	if !relatedIDs[target.ID] {
		return mcpToolError(fmt.Sprintf("无权读取未分配给当前船员且非关联依赖的任务: %s", target.Code))
	}
	return mcpToolSuccess(map[string]any{
		"task": target,
	})
}

func isAllowedCrewTaskStatus(st string) bool {
	switch st {
	case store.TaskStatusInProgress, store.TaskStatusInReview, store.TaskStatusNeedsYou, store.TaskStatusWaiting:
		return true
	default:
		return false
	}
}

func (s *Server) crewToolIssueUpdate(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		TaskID  string  `json:"taskId"`
		Status  *string `json:"status"`
		Comment string  `json:"comment"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("issue_update 参数解析失败: %v", err))
	}

	ref := firstNonEmptyString(args.TaskID, crew.TaskID)
	if ref == "" {
		return mcpToolError("taskId 不能为空")
	}
	existing, ok := s.resolveTaskForCaptain(crew.CaptainID, ref)
	if !ok {
		return mcpToolError(fmt.Sprintf("未找到任务: %s", ref))
	}
	if existing.AssigneeCrewID != crew.ID && existing.ID != crew.TaskID {
		return mcpToolError(fmt.Sprintf("无权更新未分配给当前船员的任务: %s", existing.Code))
	}

	var input store.UpdateTaskInput
	statusChanged := false
	nextStatus := existing.Status
	if args.Status != nil {
		st := strings.TrimSpace(*args.Status)
		if !isAllowedCrewTaskStatus(st) {
			return mcpToolError(fmt.Sprintf("船员仅可将任务状态更新为 in_progress / in_review / needs_you / waiting，拒绝状态: %q", st))
		}
		input.Status = &st
		statusChanged = st != existing.Status
		nextStatus = st
	}

	updated := existing
	if input.Status != nil {
		var err error
		updated, err = s.store.UpdateTaskWithInput(existing.ID, input)
		if err != nil {
			return mcpToolError(fmt.Sprintf("更新任务状态失败: %v", err))
		}
	}

	commentBody := strings.TrimSpace(args.Comment)
	if commentBody != "" {
		commented, err := s.store.AddTaskComment(updated.ID, store.TaskComment{
			AuthorType: "crew",
			AuthorID:   crew.ID,
			AuthorName: crew.Code,
			Body:       commentBody,
		})
		if err != nil {
			return mcpToolError(fmt.Sprintf("追加任务评论失败: %v", err))
		}
		updated = commented
	}

	s.BroadcastStatePatch(store.StatePatch{
		Tasks: []store.CaptainTask{updated},
	})

	if statusChanged && (nextStatus == store.TaskStatusNeedsYou || nextStatus == store.TaskStatusInReview) {
		crewBusy := crew.Status == store.JamStatusWorking || (s.acpMgr != nil && s.acpMgr.IsJamBusy(crew.ID))
		if nextStatus == store.TaskStatusNeedsYou || !crewBusy {
			summary := fmt.Sprintf("船员 %s 将任务 %s（%s）状态推进为 %s", crew.Code, updated.Code, updated.Title, nextStatus)
			if commentBody != "" {
				summary += "：" + compactSummary(commentBody, 120)
			}
			if s.acpMgr != nil {
				s.acpMgr.NotifyTaskEvent(crew.CaptainID, summary, updated.OwnerJamID)
			}
		}
	}

	return mcpToolSuccess(map[string]any{
		"task": updated,
	})
}

func (s *Server) crewToolClarifyQuestions(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Title    string               `json:"title"`
		Question string               `json:"question"`
		Options  []clarifyOptionInput `json:"options"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("clarify_questions 参数解析失败: %v", err))
	}

	title := strings.TrimSpace(args.Title)
	question := strings.TrimSpace(args.Question)
	if title == "" && question == "" {
		return mcpToolError("clarify_questions 需要提供 title 或 question")
	}
	if title == "" {
		title = compactSummary(question, 40)
	}
	if question == "" {
		question = title
	}

	ask, err := s.store.UpsertAsk(store.PendingAsk{
		ID:          "ask_" + randomHexID(8),
		JamID:       crew.ID,
		CaptainID:   crew.CaptainID,
		Kind:        store.AskKindClarify,
		Status:      store.AskStatusLive,
		Title:       title,
		Description: question,
		Options:     buildClarifyAskOptions(args.Options),
		CreatedAt:   nowISO(),
	})
	if err != nil {
		return mcpToolError(err.Error())
	}

	updatedCrew, _ := s.store.UpdateJam(crew.ID, func(j *store.Jam) {
		j.Status = store.JamStatusWaiting
		j.FinalState = "pending_user"
		j.Unread = true
	})

	var cards []store.ThreadCard
	var tasks []store.CaptainTask
	if updatedCrew.TaskID != "" {
		if updatedTask, tOk := s.store.UpdateTask(updatedCrew.TaskID, func(tk *store.CaptainTask) {
			if tk.Status == store.TaskStatusInProgress || tk.Status == store.TaskStatusTodo || tk.Status == store.TaskStatusWaiting {
				tk.Status = store.TaskStatusNeedsYou
			}
		}); tOk {
			tasks = append(tasks, updatedTask)
		}
	}
	if c, ok := s.store.BuildThreadCard(updatedCrew.ID); ok {
		cards = append(cards, c)
	}
	if cc, ok := s.store.BuildThreadCard(crew.CaptainID); ok {
		cards = append(cards, cc)
	}

	s.BroadcastStatePatch(store.StatePatch{
		Asks:  []store.PendingAsk{ask},
		Jams:  []store.Jam{updatedCrew},
		Cards: cards,
		Tasks: tasks,
	})
	s.SyncTaskbar()

	return mcpToolSuccess(map[string]any{
		"status": "awaiting_user_answer",
		"askId":  ask.ID,
		"ask":    ask,
	})
}

type crewDiffFileSummary struct {
	Path      string `json:"path"`
	OldPath   string `json:"oldPath,omitempty"`
	Status    string `json:"status"`
	Additions int    `json:"additions"`
	Deletions int    `json:"deletions"`
	Binary    bool   `json:"binary,omitempty"`
}

func summarizeCrewDiffFiles(files []store.WorktreeDiffFile) []crewDiffFileSummary {
	out := make([]crewDiffFileSummary, 0, len(files))
	for _, f := range files {
		out = append(out, crewDiffFileSummary{
			Path:      f.Path,
			OldPath:   f.OldPath,
			Status:    f.Status,
			Additions: f.Additions,
			Deletions: f.Deletions,
			Binary:    f.Binary,
		})
	}
	return out
}

func clampInt(val, minVal, maxVal int) int {
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}

func truncateStringByRunes(s string, maxRunes int) (string, bool) {
	if maxRunes <= 0 {
		if s == "" {
			return "", false
		}
		return "", true
	}
	if utf8.RuneCountInString(s) <= maxRunes {
		return s, false
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return s[:i], true
		}
		count++
	}
	return s, false
}

func trimTrailingIncompleteUTF8(b []byte) []byte {
	if len(b) == 0 {
		return b
	}
	start := len(b) - 1
	minIdx := len(b) - 4
	if minIdx < 0 {
		minIdx = 0
	}
	for start >= minIdx && (b[start]&0xC0) == 0x80 {
		start--
	}
	if start >= minIdx && (b[start]&0x80) != 0 && !utf8.FullRune(b[start:]) {
		return b[:start]
	}
	return b
}

type limitedCaptureBuffer struct {
	limit     int
	buf       bytes.Buffer
	truncated bool
}

func (b *limitedCaptureBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		if len(p) > 0 {
			b.truncated = true
		}
		return len(p), nil
	}
	rem := b.limit - b.buf.Len()
	if rem > 0 {
		n := len(p)
		if n > rem {
			n = rem
			b.truncated = true
		}
		b.buf.Write(p[:n])
	} else if len(p) > 0 {
		b.truncated = true
	}
	return len(p), nil
}

func (s *Server) resolveCrewTargetWorktreeAndDir(crew store.Jam) (*store.WorktreeRecord, string, error) {
	if reviewTargetID := strings.TrimSpace(crew.ReviewTargetWorktreeID); reviewTargetID != "" {
		wt, ok := s.store.GetWorktree(reviewTargetID)
		if !ok {
			return nil, "", fmt.Errorf("未找到目标 Worktree 记录: %s", reviewTargetID)
		}
		return &wt, wt.WtPath, nil
	}
	if wtID := strings.TrimSpace(crew.WorktreeID); wtID != "" {
		wt, ok := s.store.GetWorktree(wtID)
		if !ok {
			return nil, "", fmt.Errorf("未找到关联 Worktree 记录: %s", wtID)
		}
		return &wt, wt.WtPath, nil
	}
	wsDir := strings.TrimSpace(crew.WorkspacePath)
	if wsDir == "" {
		return nil, "", errors.New("当前船员未绑定 Worktree 或工作区目录")
	}
	return nil, wsDir, nil
}

func (s *Server) crewToolWorktreeDiff(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		IgnoreWhitespace bool `json:"ignoreWhitespace"`
		MaxDiffChars     *int `json:"maxDiffChars"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("worktree_diff 参数解析失败: %v", err))
	}

	maxDiffChars := defaultWorktreeDiffMaxChars
	if args.MaxDiffChars != nil {
		maxDiffChars = clampInt(*args.MaxDiffChars, minWorktreeDiffMaxChars, maxWorktreeDiffMaxChars)
	}

	wt, targetDir, err := s.resolveCrewTargetWorktreeAndDir(crew)
	if err != nil {
		return mcpToolError(err.Error())
	}

	var (
		worktreeID     string
		repoRoot       string
		branch         string
		baseRef        string
		rawFiles       []store.WorktreeDiffFile
		totalAdditions int
		totalDeletions int
		unifiedDiff    string
		hasConflicts   bool
		conflictFiles  []string
	)

	if wt != nil {
		diff, diffErr := worktree.Diff(wt, args.IgnoreWhitespace)
		if diffErr != nil {
			return mcpToolError(fmt.Sprintf("计算 Worktree Diff 失败: %v", diffErr))
		}
		worktreeID = wt.ID
		branch = diff.Branch
		baseRef = diff.BaseRef
		rawFiles = diff.Files
		totalAdditions = diff.TotalAdditions
		totalDeletions = diff.TotalDeletions
		unifiedDiff = diff.UnifiedDiff
		hasConflicts = diff.HasConflicts
		conflictFiles = diff.ConflictFiles
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), gitInspectCommandTimeout)
		defer cancel()
		repoDiff, diffErr := worktree.GetRepoDiff(ctx, targetDir, args.IgnoreWhitespace)
		if diffErr != nil {
			return mcpToolError(fmt.Sprintf("计算仓库 Diff 失败: %v", diffErr))
		}
		repoRoot = repoDiff.RepoRoot
		branch = repoDiff.Branch
		baseRef = repoDiff.BaseRef
		rawFiles = repoDiff.Files
		totalAdditions = repoDiff.TotalAdditions
		totalDeletions = repoDiff.TotalDeletions
		unifiedDiff = repoDiff.UnifiedDiff
	}

	truncatedDiff, truncated := truncateStringByRunes(unifiedDiff, maxDiffChars)
	res := map[string]any{
		"ok":             true,
		"worktreeId":     worktreeID,
		"branch":         branch,
		"baseRef":        baseRef,
		"files":          summarizeCrewDiffFiles(rawFiles),
		"totalAdditions": totalAdditions,
		"totalDeletions": totalDeletions,
		"unifiedDiff":    truncatedDiff,
		"truncated":      truncated,
	}
	if repoRoot != "" {
		res["repoRoot"] = repoRoot
	}
	if hasConflicts {
		res["hasConflicts"] = true
		res["conflictFiles"] = conflictFiles
	}
	return mcpToolSuccess(res)
}

func validateGitInspectRev(raw string) (string, error) {
	rev := strings.TrimSpace(raw)
	if rev == "" {
		return "", nil
	}
	if strings.HasPrefix(rev, "-") {
		return "", fmt.Errorf("非法的 rev 参数（禁止以 '-' 开头）: %q", raw)
	}
	if strings.HasPrefix(rev, ":") || strings.HasPrefix(rev, "/") || strings.HasPrefix(rev, "..") || strings.HasSuffix(rev, "..") || filepath.VolumeName(rev) != "" {
		return "", fmt.Errorf("非法的 rev 参数: %q", raw)
	}
	if strings.Contains(rev, ":/") || strings.Contains(rev, "../") || strings.Contains(rev, `..\`) || strings.Contains(rev, "/..") || strings.Contains(rev, `\..`) || strings.Contains(rev, "....") {
		return "", fmt.Errorf("非法的 rev 参数（包含路径穿越或无效范围语法）: %q", raw)
	}
	for _, r := range rev {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			return "", fmt.Errorf("非法的 rev 参数（禁止包含空白或控制字符）: %q", raw)
		}
		switch r {
		case '\\', '$', '`', ';', '|', '&', '<', '>', '(', ')', '"', '\'', '*', '?', '[', ']':
			return "", fmt.Errorf("非法的 rev 参数（包含禁止字符 %q）: %q", r, raw)
		}
	}
	return rev, nil
}

func validateGitInspectPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	for _, r := range trimmed {
		if unicode.IsControl(r) {
			return "", fmt.Errorf("非法的 path 参数（包含控制字符）: %q", raw)
		}
	}
	if strings.HasPrefix(trimmed, "-") || strings.HasPrefix(trimmed, ":") {
		return "", fmt.Errorf("非法的 path 参数（禁止以 '-' 或 ':' 开头）: %q", raw)
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, `\`) || filepath.VolumeName(trimmed) != "" {
		return "", fmt.Errorf("非法的 path 参数（禁止绝对路径）: %q", raw)
	}
	osCleaned := filepath.Clean(filepath.FromSlash(trimmed))
	slashCleaned := path.Clean(strings.ReplaceAll(trimmed, `\`, "/"))
	if osCleaned == ".." || strings.HasPrefix(osCleaned, ".."+string(filepath.Separator)) ||
		slashCleaned == ".." || strings.HasPrefix(slashCleaned, "../") {
		return "", fmt.Errorf("非法的 path 参数（禁止路径穿越）: %q", raw)
	}
	if strings.HasPrefix(slashCleaned, "-") || strings.HasPrefix(slashCleaned, ":") {
		return "", fmt.Errorf("非法的 path 参数（规范化后禁止以 '-' 或 ':' 开头）: %q", raw)
	}
	if filepath.IsAbs(osCleaned) || filepath.VolumeName(osCleaned) != "" {
		return "", fmt.Errorf("非法的 path 参数（规范化后为绝对路径）: %q", raw)
	}
	return slashCleaned, nil
}

func (s *Server) crewToolGitInspect(crew store.Jam, rawArgs json.RawMessage) mcpCallToolResult {
	var args struct {
		Action   string `json:"action"`
		Rev      string `json:"rev"`
		Path     string `json:"path"`
		MaxCount *int   `json:"maxCount"`
	}
	if err := decodeMCPArgs(rawArgs, &args); err != nil {
		return mcpToolError(fmt.Sprintf("git_inspect 参数解析失败: %v", err))
	}

	action := strings.ToLower(strings.TrimSpace(args.Action))
	rev, err := validateGitInspectRev(args.Rev)
	if err != nil {
		return mcpToolError(err.Error())
	}
	cleanPath, err := validateGitInspectPath(args.Path)
	if err != nil {
		return mcpToolError(err.Error())
	}

	maxCount := defaultGitInspectMaxCount
	if args.MaxCount != nil {
		maxCount = clampInt(*args.MaxCount, minGitInspectMaxCount, maxGitInspectMaxCount)
	}

	gitArgs := []string{"-c", "core.longpaths=true", "-c", "core.quotepath=false", "-c", "color.ui=false"}
	switch action {
	case "status":
		if rev != "" {
			return mcpToolError("git_inspect 当 action=status 时不支持 rev 参数")
		}
		gitArgs = append(gitArgs, "status", "--short", "--branch")
		if cleanPath != "" {
			gitArgs = append(gitArgs, "--", cleanPath)
		}
	case "log":
		gitArgs = append(gitArgs, "log", "--oneline", "-n", strconv.Itoa(maxCount))
		if rev != "" {
			gitArgs = append(gitArgs, rev)
		}
		if cleanPath != "" {
			gitArgs = append(gitArgs, "--", cleanPath)
		}
	case "diff":
		gitArgs = append(gitArgs, "diff")
		if rev != "" {
			gitArgs = append(gitArgs, rev)
		}
		if cleanPath != "" {
			gitArgs = append(gitArgs, "--", cleanPath)
		}
	case "show":
		if rev == "" {
			return mcpToolError("git_inspect 当 action=show 时必须提供 rev 参数")
		}
		gitArgs = append(gitArgs, "show", "--stat", "--patch", rev)
		if cleanPath != "" {
			gitArgs = append(gitArgs, "--", cleanPath)
		}
	default:
		return mcpToolError(fmt.Sprintf("非法的 git_inspect action: %q（仅支持 status / log / diff / show）", args.Action))
	}

	_, targetDir, err := s.resolveCrewTargetWorktreeAndDir(crew)
	if err != nil {
		return mcpToolError(err.Error())
	}
	absDir, err := filepath.Abs(targetDir)
	if err != nil {
		return mcpToolError(fmt.Sprintf("解析目标目录失败: %v", err))
	}
	absDir = filepath.Clean(absDir)
	info, err := os.Stat(absDir)
	if err != nil || !info.IsDir() {
		return mcpToolError(fmt.Sprintf("目标目录不存在: %s", absDir))
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitInspectCommandTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, "git", gitArgs...)
	cmd.Dir = absDir
	applyHideWindow(cmd)

	stdoutBuf := &limitedCaptureBuffer{limit: maxGitInspectOutputBytes}
	stderrBuf := &limitedCaptureBuffer{limit: maxGitInspectOutputBytes}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	runErr := cmd.Run()
	if runErr != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return mcpToolError("git_inspect 命令执行超时（15s）")
		}
		errMsg := strings.TrimSpace(stderrBuf.buf.String())
		if errMsg == "" {
			errMsg = strings.TrimSpace(stdoutBuf.buf.String())
		}
		if errMsg == "" {
			errMsg = runErr.Error()
		}
		return mcpToolError(fmt.Sprintf("git %s 执行失败: %s", action, errMsg))
	}

	outBytes := append([]byte(nil), stdoutBuf.buf.Bytes()...)
	stderrBytes := stderrBuf.buf.Bytes()
	truncated := stdoutBuf.truncated || stderrBuf.truncated
	if len(stderrBytes) > 0 {
		if len(outBytes) > 0 && outBytes[len(outBytes)-1] != '\n' {
			outBytes = append(outBytes, '\n')
		}
		outBytes = append(outBytes, stderrBytes...)
	}
	if len(outBytes) > maxGitInspectOutputBytes {
		outBytes = outBytes[:maxGitInspectOutputBytes]
		truncated = true
	}
	if truncated {
		outBytes = trimTrailingIncompleteUTF8(outBytes)
	}

	return mcpToolSuccess(map[string]any{
		"ok":        true,
		"action":    action,
		"dir":       absDir,
		"output":    string(outBytes),
		"truncated": truncated,
	})
}
