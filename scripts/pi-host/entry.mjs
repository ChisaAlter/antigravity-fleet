#!/usr/bin/env node
/**
 * Persistent single-process, multi-session Pi Runtime Host for Agy Captain.
 *
 * Eliminates per-session Node cold boots, 1,300-file module graph overhead,
 * jiti transpilation of temporary bridge scripts, and repeated skill tree scans.
 * Each session owns isolated AuthStorage, ModelRegistry, SettingsManager,
 * SessionManager, permission mode state, and MCP bridge closure.
 */
process.env.PI_CODING_AGENT = "true";
process.env.PI_OFFLINE = "1";
process.env.PI_SKIP_VERSION_CHECK = "1";
process.emitWarning = () => {};

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";
import { VERSION } from "../../node_modules/@mariozechner/pi-coding-agent/dist/config.js";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/agent-session-services.js";
import { AuthStorage } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/auth-storage.js";
import { ModelRegistry } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/model-registry.js";
import { takeOverStdout, writeRawStdout } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/output-guard.js";
import { SessionManager } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/session-manager.js";
import { SettingsManager } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/settings-manager.js";
import { loadSkills } from "../../node_modules/@mariozechner/pi-coding-agent/dist/core/skills.js";
import { attachJsonlLineReader, serializeJsonLine } from "../../node_modules/@mariozechner/pi-coding-agent/dist/modes/rpc/jsonl.js";
import { killTrackedDetachedChildren } from "../../node_modules/@mariozechner/pi-coding-agent/dist/utils/shell.js";
import { createMcpBridgeExtension, createPermissionPolicyExtension } from "../../desktop/internal/piagent/assets/mcp-bridge-ext.mjs";

takeOverStdout();
setGlobalDispatcher(new EnvHttpProxyAgent({ bodyTimeout: 0, headersTimeout: 0 }));

const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;
const SKILLS_CACHE_TTL_MS = 30000;

const hostCwd = process.cwd();
const hostAgentDir = path.join(os.tmpdir(), "agy-pi-host-empty-agent");
const skillsCache = new Map();
const sessions = new Map();
const creatingSessions = new Map();
let nextCreateToken = 1;

const MAX_REVOKED_CREATE_REQUEST_IDS = 256;
const REVOKED_CREATE_REQUEST_TTL_MS = 5 * 60 * 1000;
const revokedCreateRequestIds = new Map();

function pruneRevokedCreateRequestIds(now = Date.now()) {
	for (const [reqId, ts] of revokedCreateRequestIds) {
		if (now - ts > REVOKED_CREATE_REQUEST_TTL_MS) {
			revokedCreateRequestIds.delete(reqId);
		}
	}
	while (revokedCreateRequestIds.size > MAX_REVOKED_CREATE_REQUEST_IDS) {
		const oldest = revokedCreateRequestIds.keys().next();
		if (oldest.done) break;
		revokedCreateRequestIds.delete(oldest.value);
	}
}

function markCreateRequestRevoked(reqId) {
	const trimmed = String(reqId || "").trim();
	if (!trimmed) return;
	const now = Date.now();
	pruneRevokedCreateRequestIds(now);
	revokedCreateRequestIds.delete(trimmed);
	revokedCreateRequestIds.set(trimmed, now);
}

function isCreateRequestRevoked(reqId) {
	const trimmed = String(reqId || "").trim();
	if (!trimmed) return false;
	pruneRevokedCreateRequestIds();
	return revokedCreateRequestIds.has(trimmed);
}

let shuttingDown = false;
let detachStdin = null;

function emit(obj) {
	writeRawStdout(serializeJsonLine(obj));
}

function emitSuccess(id, command, data) {
	if (data === undefined) {
		emit({ id, type: "response", command, success: true });
		return;
	}
	emit({ id, type: "response", command, success: true, data });
}

function emitError(id, command, message) {
	emit({ id, type: "response", command, success: false, error: message });
}

function normalizeSkillDirs(rawDirs) {
	if (!Array.isArray(rawDirs) || rawDirs.length === 0) {
		return [];
	}
	const unique = new Set();
	for (const raw of rawDirs) {
		const trimmed = String(raw || "").trim();
		if (trimmed && fs.existsSync(trimmed)) {
			unique.add(path.resolve(trimmed));
		}
	}
	return [...unique].sort();
}

function computeSkillDirSignature(dirs) {
	const parts = [];
	for (const dir of dirs) {
		try {
			const dirStat = fs.statSync(dir);
			parts.push(`${dir}:${dirStat.mtimeMs}`);
			const entries = fs.readdirSync(dir, { withFileTypes: true });
			for (const entry of entries) {
				if (entry.name.startsWith(".") && entry.name !== ".gitignore" && entry.name !== ".ignore") {
					continue;
				}
				const full = path.join(dir, entry.name);
				try {
					const st = fs.statSync(full);
					parts.push(`${entry.name}:${st.mtimeMs}`);
					if (st.isDirectory()) {
						const skillMd = path.join(full, "SKILL.md");
						if (fs.existsSync(skillMd)) {
							parts.push(`md:${fs.statSync(skillMd).mtimeMs}`);
						}
					}
				} catch {
					// Ignore transient stat failures inside skill directory
				}
			}
		} catch {
			parts.push(`${dir}:missing`);
		}
	}
	return parts.join("|");
}

function getCachedSkills(rawDirs) {
	const dirs = normalizeSkillDirs(rawDirs);
	if (dirs.length === 0) {
		return null;
	}
	const key = dirs.join("\0");
	const now = Date.now();
	const cached = skillsCache.get(key);
	if (cached && now - cached.checkedAt < SKILLS_CACHE_TTL_MS) {
		return {
			skills: [...cached.result.skills],
			diagnostics: [...cached.result.diagnostics],
		};
	}

	const sig = computeSkillDirSignature(dirs);
	if (cached && cached.sig === sig) {
		cached.checkedAt = now;
		return {
			skills: [...cached.result.skills],
			diagnostics: [...cached.result.diagnostics],
		};
	}

	const loaded = loadSkills({
		cwd: hostCwd,
		agentDir: hostAgentDir,
		skillPaths: dirs,
		includeDefaults: false,
	});
	skillsCache.set(key, { sig, checkedAt: now, result: loaded });
	return {
		skills: [...loaded.skills],
		diagnostics: [...loaded.diagnostics],
	};
}

function buildProviderRegistration(modelCfg) {
	const protocol = String(modelCfg?.protocol || "openai").trim().toLowerCase();
	const isAnthropic = protocol === "anthropic";
	const apiType = isAnthropic ? "anthropic-messages" : "openai-completions";
	let baseUrl = String(modelCfg?.baseUrl || "").trim().replace(/\/+$/, "");
	let compat;
	if (isAnthropic) {
		if (baseUrl.endsWith("/messages")) {
			baseUrl = baseUrl.slice(0, -"/messages".length);
		}
		compat = { supportsEagerToolInputStreaming: false };
	} else {
		if (baseUrl.endsWith("/chat/completions")) {
			baseUrl = baseUrl.slice(0, -"/chat/completions".length);
		}
		compat = { supportsDeveloperRole: false, supportsUsageInStreaming: true };
	}

	const modelId = String(modelCfg?.modelId || "").trim();
	const displayName = String(modelCfg?.name || "").trim() || modelId;
	const ctxWindow = Number(modelCfg?.contextWindow) > 0 ? Number(modelCfg.contextWindow) : DEFAULT_CONTEXT_WINDOW;
	let maxTokens = Number(modelCfg?.maxTokens) > 0 ? Number(modelCfg.maxTokens) : DEFAULT_MAX_TOKENS;
	if (maxTokens > Math.floor(ctxWindow / 2) && ctxWindow >= 2048) {
		maxTokens = Math.floor(ctxWindow / 2);
	}

	return {
		baseUrl,
		api: apiType,
		// Non-empty placeholder required by ModelRegistry.validateProviderConfig;
		// actual secret is injected per-session into AuthStorage.inMemory().setRuntimeApiKey().
		apiKey: "__agy_runtime_auth_override__",
		compat,
		models: [
			{
				id: modelId,
				name: displayName,
				reasoning: Boolean(modelCfg?.supportsThinking),
				input: ["text", "image"],
				contextWindow: ctxWindow,
				maxTokens,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
	};
}

function createDialogPromise(sessionId, pendingMap, opts, defaultValue, request, parseResponse) {
	if (opts?.signal?.aborted) {
		return Promise.resolve(defaultValue);
	}
	const uiId = crypto.randomUUID();
	return new Promise((resolve, reject) => {
		let timeoutId;
		const cleanup = () => {
			if (timeoutId) clearTimeout(timeoutId);
			opts?.signal?.removeEventListener("abort", onAbort);
			pendingMap.delete(uiId);
		};
		const onAbort = () => {
			cleanup();
			resolve(defaultValue);
		};
		opts?.signal?.addEventListener("abort", onAbort, { once: true });
		if (opts?.timeout) {
			timeoutId = setTimeout(() => {
				cleanup();
				resolve(defaultValue);
			}, opts.timeout);
		}
		pendingMap.set(uiId, {
			resolve: (response) => {
				cleanup();
				resolve(parseResponse(response));
			},
			reject: (err) => {
				cleanup();
				reject(err);
			},
		});
		emit({ sessionId, type: "extension_ui_request", id: uiId, uiId, ...request });
	});
}

function createSessionUIContext(sessionId, pendingMap) {
	return {
		select: (title, options, opts) =>
			createDialogPromise(
				sessionId,
				pendingMap,
				opts,
				undefined,
				{ method: "select", title, options, timeout: opts?.timeout },
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			),
		confirm: (title, message, opts) =>
			createDialogPromise(
				sessionId,
				pendingMap,
				opts,
				false,
				{ method: "confirm", title, message, timeout: opts?.timeout },
				(r) => ("cancelled" in r && r.cancelled ? false : "confirmed" in r ? r.confirmed : false),
			),
		input: (title, placeholder, opts) =>
			createDialogPromise(
				sessionId,
				pendingMap,
				opts,
				undefined,
				{ method: "input", title, placeholder, timeout: opts?.timeout },
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			),
		notify(message, type) {
			emit({ sessionId, type: "extension_ui_request", id: crypto.randomUUID(), method: "notify", message, notifyType: type });
		},
		onTerminalInput() {
			return () => {};
		},
		setStatus(key, text) {
			emit({ sessionId, type: "extension_ui_request", id: crypto.randomUUID(), method: "setStatus", statusKey: key, statusText: text });
		},
		setWorkingMessage() {},
		setWorkingVisible() {},
		setWorkingIndicator() {},
		setHiddenThinkingLabel() {},
		setWidget(key, content, options) {
			if (content === undefined || Array.isArray(content)) {
				emit({ sessionId, type: "extension_ui_request", id: crypto.randomUUID(), method: "setWidget", widgetKey: key, widgetLines: content, widgetPlacement: options?.placement });
			}
		},
		setFooter() {},
		setHeader() {},
		setTitle(title) {
			emit({ sessionId, type: "extension_ui_request", id: crypto.randomUUID(), method: "setTitle", title });
		},
		async custom() {
			return undefined;
		},
		pasteToEditor(text) {
			this.setEditorText(text);
		},
		setEditorText(text) {
			emit({ sessionId, type: "extension_ui_request", id: crypto.randomUUID(), method: "set_editor_text", text });
		},
		getEditorText() {
			return "";
		},
		async editor(title, prefill) {
			return createDialogPromise(
				sessionId,
				pendingMap,
				undefined,
				undefined,
				{ method: "editor", title, prefill },
				(r) => ("cancelled" in r && r.cancelled ? undefined : "value" in r ? r.value : undefined),
			);
		},
		addAutocompleteProvider() {},
		setEditorComponent() {},
		getEditorComponent() {
			return undefined;
		},
		get theme() {
			return undefined;
		},
		getAllThemes() {
			return [];
		},
		getTheme() {
			return undefined;
		},
		setTheme() {
			return { success: false, error: "Theme switching not supported in host mode" };
		},
		getToolsExpanded() {
			return false;
		},
		setToolsExpanded() {},
	};
}

function cancelAllPendingUI(entry) {
	for (const pending of entry.pendingUIRequests.values()) {
		try {
			pending.resolve({ cancelled: true });
		} catch {
			// Ignore resolve failures during session teardown
		}
	}
	entry.pendingUIRequests.clear();
}

async function disposeSessionEntry(sessionId, entry) {
	if (!entry) return;
	cancelAllPendingUI(entry);
	try {
		if (entry.session?.isStreaming) {
			await entry.session.abort();
		}
	} catch {
		// Best-effort abort during disposal
	}
	try {
		entry.unsubscribe?.();
	} catch {
		// Ignore unsubscribe errors
	}
	try {
		entry.session?.dispose();
	} catch {
		// Ignore dispose errors
	}
	sessions.delete(sessionId);
}

async function handleCreateSession(cmd) {
	const sessionId = String(cmd.sessionId || "").trim();
	if (!sessionId) {
		throw new Error("sessionId 不能为空");
	}
	const sessionFile = String(cmd.sessionFile || "").trim();
	if (!sessionFile) {
		throw new Error("sessionFile 不能为空");
	}
	const sessionsDir = String(cmd.sessionsDir || "").trim() || path.dirname(sessionFile);
	const cwd = String(cmd.cwd || "").trim() || hostCwd;

	if (cmd.mustExist && !fs.existsSync(sessionFile)) {
		throw new Error(`未找到可恢复的 Pi 会话文件：${sessionId}`);
	}

	const createToken = nextCreateToken++;
	const createRequestId = String(cmd.createRequestId || "").trim();
	if (createRequestId && isCreateRequestRevoked(createRequestId)) {
		throw new Error(`Pi 会话创建请求已预先销毁撤销：${sessionId} (${createRequestId})`);
	}
	const abortController = new AbortController();
	const createState = { token: createToken, createRequestId, aborted: false, abortController };
	const prevCreating = creatingSessions.get(sessionId);
	if (prevCreating) {
		prevCreating.aborted = true;
		try {
			prevCreating.abortController?.abort(new Error(`Pi 会话被同 ID 新建请求替代：${sessionId}`));
		} catch {}
	}
	creatingSessions.set(sessionId, createState);

	const isCreateCancelled = () =>
		createState.aborted ||
		(createRequestId && isCreateRequestRevoked(createRequestId)) ||
		shuttingDown ||
		creatingSessions.get(sessionId)?.token !== createToken;

	const abortPartialCreate = async (partialSession = null, partialEntry = null) => {
		if (partialEntry) {
			cancelAllPendingUI(partialEntry);
		}
		try {
			partialEntry?.unsubscribe?.();
		} catch {
			// Ignore unsubscribe errors
		}
		if (partialSession?.isStreaming) {
			try {
				await partialSession.abort();
			} catch {
				// Ignore abort errors
			}
		}
		try {
			partialSession?.dispose?.();
		} catch {
			// Ignore dispose errors
		}
		throw new Error(`Pi 会话在创建期间已被取消销毁：${sessionId}`);
	};

	let partialSessionRef = null;
	let partialEntryRef = null;

	try {
		if (sessions.has(sessionId)) {
			await disposeSessionEntry(sessionId, sessions.get(sessionId));
		}
		if (isCreateCancelled()) {
			await abortPartialCreate();
		}

		fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });

		const modelCfg = cmd.model || {};
		const modelId = String(modelCfg.modelId || "").trim();
		if (!String(modelCfg.baseUrl || "").trim() || !modelId) {
			throw new Error("自定义模型 baseUrl 和 modelId 不能为空");
		}

		// Strictly per-session in-memory auth, model registry, and settings (zero shared env or disk locks).
		const authStorage = AuthStorage.inMemory();
		authStorage.setRuntimeApiKey("agy-custom", String(modelCfg.apiKey || "").trim() || "dummy-key");

		const modelRegistry = ModelRegistry.inMemory(authStorage);
		modelRegistry.registerProvider("agy-custom", buildProviderRegistration(modelCfg));

		const settingsManager = SettingsManager.inMemory({});
		const sessionState = {
			permissionMode: String(cmd.permissionMode || "default").trim().toLowerCase() || "default",
			alwaysAllowedTools: new Set(),
			pendingUIRequests: new Map(),
			permissionHookRegistered: false,
		};

		const additionalDirs = [];
		if (Array.isArray(cmd.additionalDirs)) {
			for (const d of cmd.additionalDirs) {
				const trimmed = String(d || "").trim();
				if (trimmed) additionalDirs.push(trimmed);
			}
		}

		const permExtFactory = createPermissionPolicyExtension({
			getPermissionMode: () => sessionState.permissionMode,
			alwaysAllowedTools: sessionState.alwaysAllowedTools,
			authorizedDirs: [cwd, ...additionalDirs],
			onRegistered: () => {
				sessionState.permissionHookRegistered = true;
			},
		});
		const mcpExtFactory = createMcpBridgeExtension({
			mcpServers: Array.isArray(cmd.mcpServers) ? cmd.mcpServers : [],
			registerPermissionHook: false,
			signal: abortController.signal,
		});

		const cachedSkills = getCachedSkills(cmd.skillDirs);
		const appendText = String(cmd.systemPromptAppend || "").trim();

		const services = await createAgentSessionServices({
			cwd,
			agentDir: hostAgentDir,
			authStorage,
			settingsManager,
			modelRegistry,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				extensionFactories: [permExtFactory, mcpExtFactory],
				skillsOverride: cachedSkills ? () => cachedSkills : undefined,
				appendSystemPromptOverride: appendText ? () => [appendText] : () => [],
			},
		});
		if (isCreateCancelled()) {
			await abortPartialCreate();
		}

		const extResult = services.resourceLoader.getExtensions();
		if (Array.isArray(extResult?.errors) && extResult.errors.length > 0) {
			const errSummary = extResult.errors.map((e) => e?.error || String(e)).join("; ");
			throw new Error(`Pi 扩展初始化失败，已阻止启动会话：${errSummary}`);
		}
		if (!sessionState.permissionHookRegistered) {
			throw new Error("Pi 权限审批钩子未能注册，拒绝启动会话");
		}

		const resolvedModel = services.modelRegistry.find("agy-custom", modelId);
		if (!resolvedModel) {
			throw new Error(`未能在独立注册表中解析自定义模型：agy-custom/${modelId}`);
		}

		const thinkingLevel = String(cmd.thinkingLevel || "off").trim() || "off";
		const sessionManager = SessionManager.open(sessionFile, sessionsDir, cwd);
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			model: resolvedModel,
			thinkingLevel,
		});
		partialSessionRef = created?.session || null;
		if (isCreateCancelled()) {
			await abortPartialCreate(created?.session);
		}

		const { session } = created;
		if (session.model && thinkingLevel) {
			session.setThinkingLevel(thinkingLevel);
		}

		const entry = {
			createRequestId,
			session,
			unsubscribe: null,
			sessionState,
			pendingUIRequests: sessionState.pendingUIRequests,
			get permissionMode() {
				return sessionState.permissionMode;
			},
			set permissionMode(v) {
				sessionState.permissionMode = String(v || "default").trim().toLowerCase() || "default";
			},
		};
		partialEntryRef = entry;

		await session.bindExtensions({
			uiContext: createSessionUIContext(sessionId, entry.pendingUIRequests),
			commandContextActions: {
				waitForIdle: () => session.agent.waitForIdle(),
				newSession: async () => ({ cancelled: true }),
				fork: async () => ({ cancelled: true }),
				navigateTree: async (targetId, opts) => {
					const res = await session.navigateTree(targetId, opts);
					return { cancelled: res.cancelled };
				},
				switchSession: async () => ({ cancelled: true }),
				reload: async () => {
					await session.reload();
				},
			},
			shutdownHandler: () => {},
			onError: (err) => {
				emit({
					sessionId,
					type: "extension_error",
					extensionPath: err.extensionPath,
					event: err.event,
					error: err.error,
				});
			},
		});
		if (isCreateCancelled()) {
			await abortPartialCreate(session, entry);
		}

		entry.unsubscribe = session.subscribe((event) => {
			emit({ ...event, sessionId });
		});
		if (isCreateCancelled()) {
			await abortPartialCreate(session, entry);
		}
		sessions.set(sessionId, entry);

		return {
			sessionId,
			sessionFile: session.sessionFile,
			thinkingLevel: session.thinkingLevel,
		};
	} catch (err) {
		if (isCreateCancelled()) {
			await abortPartialCreate(partialSessionRef, partialEntryRef);
		}
		throw err;
	} finally {
		if (creatingSessions.get(sessionId)?.token === createToken) {
			creatingSessions.delete(sessionId);
		}
	}
}

function requireSession(sessionId) {
	const sid = String(sessionId || "").trim();
	const entry = sessions.get(sid);
	if (!entry) {
		throw new Error(`Pi 会话未注册或已销毁：${sid || "<empty>"}`);
	}
	return entry;
}

async function shutdownHost(exitCode = 0) {
	if (shuttingDown) return;
	shuttingDown = true;
	for (const creating of creatingSessions.values()) {
		creating.aborted = true;
		try {
			creating.abortController?.abort(new Error("Pi Host shutting down"));
		} catch {}
	}
	if (detachStdin) {
		try {
			detachStdin();
		} catch {}
		detachStdin = null;
	}
	const entries = [...sessions.entries()];
	await Promise.all(entries.map(([sid, entry]) => disposeSessionEntry(sid, entry)));
	try {
		killTrackedDetachedChildren();
	} catch {}
	process.exit(exitCode);
}

async function handleCommand(cmd) {
	const id = cmd.id;
	const type = cmd.type;
	try {
		switch (type) {
			case "ping":
				emitSuccess(id, "ping", { pid: process.pid, version: VERSION, protocol: 1 });
				return;

			case "create_session": {
				const data = await handleCreateSession(cmd);
				emitSuccess(id, "create_session", data);
				return;
			}

			case "prompt": {
				const entry = requireSession(cmd.sessionId);
				let preflightHandled = false;
				let postPreflightEnded = false;
				const prevUnsub = entry.unsubscribe;
				const endWatcher = entry.session.subscribe((ev) => {
					if (ev?.type === "agent_end") {
						postPreflightEnded = true;
					}
				});
				void prevUnsub;
				void entry.session
					.prompt(cmd.message, {
						images: cmd.images,
						streamingBehavior: cmd.streamingBehavior,
						source: "rpc",
						preflightResult: (didSucceed) => {
							if (preflightHandled) return;
							preflightHandled = true;
							if (didSucceed) {
								emitSuccess(id, "prompt");
							} else {
								emitError(id, "prompt", "Pi prompt preflight was rejected");
							}
						},
					})
					.catch((e) => {
						const errMsg = e instanceof Error ? e.message : String(e);
						if (!preflightHandled) {
							preflightHandled = true;
							emitError(id, "prompt", errMsg);
							return;
						}
						emit({
							sessionId: cmd.sessionId,
							type: "extension_error",
							event: "prompt",
							error: errMsg,
						});
						if (!postPreflightEnded) {
							postPreflightEnded = true;
							emit({
								sessionId: cmd.sessionId,
								type: "agent_end",
								messages: [
									{
										role: "assistant",
										stopReason: "error",
										errorMessage: errMsg || "Pi 流式生成意外中断",
									},
								],
							});
						}
					})
					.finally(() => {
						try {
							endWatcher?.();
						} catch {
							// Ignore listener cleanup errors
						}
					});
				return;
			}

			case "abort": {
				const entry = sessions.get(String(cmd.sessionId || "").trim());
				if (entry) {
					cancelAllPendingUI(entry);
					await entry.session.abort();
				}
				if (id) emitSuccess(id, "abort");
				return;
			}

			case "set_thinking_level": {
				const entry = requireSession(cmd.sessionId);
				entry.session.setThinkingLevel(cmd.level);
				emitSuccess(id, "set_thinking_level");
				return;
			}

			case "set_permission_mode": {
				const entry = requireSession(cmd.sessionId);
				entry.permissionMode = cmd.mode;
				emitSuccess(id, "set_permission_mode");
				return;
			}

			case "extension_ui_response": {
				const entry = sessions.get(String(cmd.sessionId || "").trim());
				const uiKey = String(cmd.uiId || cmd.id || "").trim();
				if (entry && uiKey) {
					const pending = entry.pendingUIRequests.get(uiKey);
					if (pending) {
						entry.pendingUIRequests.delete(uiKey);
						pending.resolve(cmd);
					}
				}
				return;
			}

			case "dispose_session": {
				const sid = String(cmd.sessionId || "").trim();
				const reqId = String(cmd.createRequestId || "").trim();
				if (reqId) {
					markCreateRequestRevoked(reqId);
				}
				if (sid) {
					const creating = creatingSessions.get(sid);
					if (creating && (!reqId || creating.createRequestId === reqId)) {
						creating.aborted = true;
						try {
							creating.abortController?.abort(new Error(`Pi 会话在创建期间已被取消销毁：${sid}`));
						} catch {}
					}
					const activeEntry = sessions.get(sid);
					if (activeEntry && (!reqId || activeEntry.createRequestId === reqId)) {
						await disposeSessionEntry(sid, activeEntry);
					}
				} else if (reqId) {
					for (const [cSid, creating] of creatingSessions) {
						if (creating && creating.createRequestId === reqId) {
							creating.aborted = true;
							try {
								creating.abortController?.abort(new Error(`Pi 会话在创建期间已被取消销毁：${cSid}`));
							} catch {}
						}
					}
					for (const [aSid, activeEntry] of sessions) {
						if (activeEntry && activeEntry.createRequestId === reqId) {
							await disposeSessionEntry(aSid, activeEntry);
						}
					}
				}
				if (id) emitSuccess(id, "dispose_session");
				return;
			}

			case "shutdown":
				if (id) emitSuccess(id, "shutdown");
				await shutdownHost(0);
				return;

			default:
				if (id) emitError(id, type || "unknown", `Unknown host command: ${type}`);
				return;
		}
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (id) {
			emitError(id, type || "unknown", message);
		} else {
			console.error(`[pi-host] unhandled error for ${type}: ${message}`);
		}
	}
}

detachStdin = attachJsonlLineReader(process.stdin, (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let cmd;
	try {
		cmd = JSON.parse(trimmed);
	} catch (err) {
		emitError(undefined, "parse", `Failed to parse host command: ${err instanceof Error ? err.message : String(err)}`);
		return;
	}
	void handleCommand(cmd);
});

process.stdin.on("end", () => {
	void shutdownHost(0);
});
process.stdin.on("close", () => {
	void shutdownHost(0);
});

for (const signal of process.platform === "win32" ? ["SIGTERM"] : ["SIGTERM", "SIGHUP"]) {
	process.on(signal, () => {
		void shutdownHost(0);
	});
}
