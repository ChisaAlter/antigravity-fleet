// Embedded Pi extension bridging Agy Captain HTTP MCP servers and ACP permission modes.
// Uses only Node.js built-ins + global fetch so it works reliably from an isolated PI_CODING_AGENT_DIR.
import * as fs from "node:fs";

const PERM_PREFIX = "AGY_PERM::";
const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const SHELL_TOOLS = new Set(["bash"]);

function sanitizeIdentifier(raw, fallback) {
	const cleaned = String(raw || "")
		.trim()
		.replace(/[^a-zA-Z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "");
	return cleaned || fallback;
}

function normalizeJsonSchema(schema) {
	if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
		return { type: "object", properties: {} };
	}
	const copy = { ...schema };
	if (!copy.type) {
		copy.type = "object";
	}
	if (copy.type === "object" && (!copy.properties || typeof copy.properties !== "object")) {
		copy.properties = {};
	}
	return copy;
}

function parseHeaders(headersList) {
	const out = {
		"Content-Type": "application/json",
		Accept: "application/json, text/event-stream",
	};
	if (Array.isArray(headersList)) {
		for (const item of headersList) {
			if (!item || typeof item !== "object") continue;
			const name = String(item.name || "").trim();
			if (!name) continue;
			out[name] = String(item.value ?? "");
		}
	}
	return out;
}

function parseJsonOrSseResponse(text, contentType) {
	const trimmed = String(text || "").trim();
	if (!trimmed) return null;
	if ((contentType || "").toLowerCase().includes("text/event-stream") || trimmed.startsWith("event:") || trimmed.startsWith("data:")) {
		const lines = trimmed.split(/\r?\n/);
		let lastJson = null;
		for (const line of lines) {
			if (line.startsWith("data:")) {
				const payload = line.slice(5).trim();
				if (!payload || payload === "[DONE]") continue;
				try {
					lastJson = JSON.parse(payload);
				} catch {
					// Ignore non-JSON SSE chunks
				}
			}
		}
		return lastJson;
	}
	return JSON.parse(trimmed);
}

function createHttpMcpClient(serverCfg) {
	const url = String(serverCfg.url || "").trim();
	const baseHeaders = parseHeaders(serverCfg.headers);
	let sessionId = "";
	let nextId = 1;

	async function postRpc(method, params, isNotification = false, signal = undefined) {
		const headers = { ...baseHeaders };
		if (sessionId) {
			headers["Mcp-Session-Id"] = sessionId;
		}
		const body = isNotification
			? { jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) }
			: { jsonrpc: "2.0", id: nextId++, method, ...(params !== undefined ? { params } : {}) };

		const resp = await fetch(url, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal,
		});

		const returnedSession = resp.headers.get("mcp-session-id") || resp.headers.get("Mcp-Session-Id");
		if (returnedSession && returnedSession.trim()) {
			sessionId = returnedSession.trim();
		}

		if (isNotification) {
			return null;
		}

		const rawText = await resp.text();
		if (!resp.ok) {
			throw new Error(`MCP HTTP ${resp.status}: ${rawText.slice(0, 300)}`);
		}

		const parsed = parseJsonOrSseResponse(rawText, resp.headers.get("content-type") || "");
		if (!parsed) {
			return null;
		}
		if (parsed.error) {
			const code = parsed.error.code !== undefined ? `[${parsed.error.code}] ` : "";
			throw new Error(`MCP RPC error ${code}${parsed.error.message || "unknown error"}`);
		}
		return parsed.result;
	}

	return {
		async initialize() {
			await postRpc("initialize", {
				protocolVersion: "2025-11-25",
				capabilities: {},
				clientInfo: {
					name: "agy-pi-mcp-bridge",
					version: "1.0.0",
				},
			});
			try {
				await postRpc("notifications/initialized", {}, true);
			} catch {
				// Best-effort notification
			}
		},
		async listTools() {
			const res = await postRpc("tools/list", {});
			return Array.isArray(res?.tools) ? res.tools : [];
		},
		async callTool(name, args, signal) {
			return await postRpc(
				"tools/call",
				{
					name,
					arguments: args && typeof args === "object" ? args : {},
				},
				false,
				signal,
			);
		},
	};
}

function readPermissionMode() {
	const modeFile = String(process.env.AGY_PERMISSION_MODE_FILE || "").trim();
	if (modeFile) {
		try {
			const content = fs.readFileSync(modeFile, "utf8").trim().toLowerCase();
			if (content) return content;
		} catch {
			// Fallback to env var
		}
	}
	const envMode = String(process.env.AGY_PERMISSION_MODE || "").trim().toLowerCase();
	return envMode || "default";
}

function formatMcpContent(result) {
	const items = Array.isArray(result?.content) ? result.content : [];
	const out = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		if (item.type === "text" && typeof item.text === "string") {
			out.push({ type: "text", text: item.text });
		} else if (item.type === "image" && typeof item.data === "string") {
			out.push({
				type: "image",
				data: item.data,
				mimeType: item.mimeType || "image/png",
			});
		} else if (typeof item.text === "string") {
			out.push({ type: "text", text: item.text });
		} else {
			out.push({ type: "text", text: JSON.stringify(item) });
		}
	}
	if (out.length === 0) {
		out.push({ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? {}) });
	}
	return out;
}

function extractTextSummary(contentItems) {
	return contentItems
		.filter((c) => c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
}

function resolveServersFromOptionsOrEnv(options) {
	if (Array.isArray(options?.mcpServers)) {
		return options.mcpServers;
	}
	const rawServers = String(process.env.AGY_MCP_SERVERS_JSON || "").trim();
	if (!rawServers) {
		return [];
	}
	try {
		const parsed = JSON.parse(rawServers);
		return Array.isArray(parsed) ? parsed : [];
	} catch (err) {
		console.error(`[agy-mcp-bridge] invalid AGY_MCP_SERVERS_JSON: ${err instanceof Error ? err.message : String(err)}`);
		return [];
	}
}

async function connectAndRegisterMcpServer(pi, serverCfg) {
	if (!serverCfg || typeof serverCfg !== "object") return;
	const url = String(serverCfg.url || "").trim();
	if (!url) return;

	const serverName = sanitizeIdentifier(serverCfg.name, "mcp");
	const client = createHttpMcpClient(serverCfg);

	try {
		await client.initialize();
		const tools = await client.listTools();
		for (const tool of tools) {
			if (!tool || !tool.name) continue;
			const originalName = String(tool.name).trim();
			if (!originalName) continue;

			const safeTool = sanitizeIdentifier(originalName, "tool");
			const registeredName = `mcp_${serverName}_${safeTool}`;
			const description = String(tool.description || `MCP tool ${originalName} from ${serverName}`).trim();
			const snippet = description.split(/\r?\n/)[0].slice(0, 140);

			pi.registerTool({
				name: registeredName,
				label: `${serverName}:${originalName}`,
				description,
				promptSnippet: snippet,
				parameters: normalizeJsonSchema(tool.inputSchema),
				async execute(_toolCallId, params, signal) {
					const result = await client.callTool(originalName, params, signal);
					const content = formatMcpContent(result);
					if (result?.isError) {
						const errMsg = extractTextSummary(content) || `MCP tool ${registeredName} returned an error`;
						throw new Error(errMsg);
					}
					return {
						content,
						details: {
							mcpServer: serverName,
							mcpTool: originalName,
						},
					};
				},
			});
		}
	} catch (err) {
		console.error(
			`[agy-mcp-bridge] failed to initialize MCP server "${serverName}" (${url}): ${
				err instanceof Error ? err.message : String(err)
			}`,
		);
	}
}

/**
 * Create a Pi extension factory for bridging HTTP MCP servers and enforcing
 * ACP permission modes. Supports in-memory injection when running inside the
 * multi-session Pi Host as well as env-var configuration for standalone CLI runs.
 */
export function createMcpBridgeExtension(options = {}) {
	const hasInlineServers = Array.isArray(options?.mcpServers);
	const inlineServers = hasInlineServers ? options.mcpServers : null;
	const permissionModeGetter = typeof options?.getPermissionMode === "function" ? options.getPermissionMode : null;
	const allowedToolsSeed = options?.alwaysAllowedTools instanceof Set ? options.alwaysAllowedTools : null;

	return async function (pi) {
		const alwaysAllowedTools = allowedToolsSeed || new Set();
		const resolveMode = () => {
			if (permissionModeGetter) {
				return String(permissionModeGetter() || "default").trim().toLowerCase() || "default";
			}
			return readPermissionMode();
		};

		// 1. Register HTTP MCP tools concurrently for faster session bootstrap
		const servers = hasInlineServers ? inlineServers : resolveServersFromOptionsOrEnv(options);
		if (servers.length > 0) {
			await Promise.all(servers.map((serverCfg) => connectAndRegisterMcpServer(pi, serverCfg)));
		}

		// 2. Enforce ACP permission mode on tool_call lifecycle hook
		pi.on("tool_call", async (event, ctx) => {
			const mode = resolveMode();
			const toolName = String(event.toolName || "").trim();

			if (mode === "auto") {
				return undefined;
			}

			if (mode === "plan") {
				if (SHELL_TOOLS.has(toolName)) {
					return {
						block: true,
						reason: "当前处于只读计划模式 (plan)，已禁止执行 bash 操作。请使用 read/grep/find/ls 读取文件，或使用只读 MCP 工具 mcp_crew_worktree_diff / mcp_crew_git_inspect 查看 Git 改动与历史。",
					};
				}
				if (WRITE_TOOLS.has(toolName)) {
					return {
						block: true,
						reason: `当前处于只读计划模式 (plan)，已禁止执行 ${toolName} 操作。`,
					};
				}
				return undefined;
			}

			if (READ_ONLY_TOOLS.has(toolName)) {
				return undefined;
			}

			// Built-in MCP tools registered by bridge are allowed directly unless blocked elsewhere
			if (toolName.startsWith("mcp_")) {
				return undefined;
			}

			let needsPrompt = false;
			if (mode === "accept-edits") {
				if (WRITE_TOOLS.has(toolName)) {
					return undefined;
				}
				if (SHELL_TOOLS.has(toolName)) {
					needsPrompt = true;
				}
			} else {
				// "default" or any unknown mode: ask permission for writes and shell commands
				if (WRITE_TOOLS.has(toolName) || SHELL_TOOLS.has(toolName)) {
					needsPrompt = true;
				}
			}

			if (!needsPrompt || alwaysAllowedTools.has(toolName)) {
				return undefined;
			}

			if (!ctx?.ui?.select) {
				return {
					block: true,
					reason: `无法向宿主请求 ${toolName} 权限确认。`,
				};
			}

			const payload = {
				toolCallId: event.toolCallId || "",
				toolName,
				input: event.input ?? {},
			};
			const title = `${PERM_PREFIX}${JSON.stringify(payload)}`;
			const choice = await ctx.ui.select(title, ["allow_once", "allow_always", "reject_once"]);

			if (choice === "allow_always") {
				alwaysAllowedTools.add(toolName);
				return undefined;
			}
			if (choice === "allow_once") {
				return undefined;
			}

			return {
				block: true,
				reason: `用户拒绝了工具操作：${toolName}`,
			};
		});
	};
}

export default async function (pi) {
	return await createMcpBridgeExtension()(pi);
}
