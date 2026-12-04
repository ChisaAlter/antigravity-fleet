import { useCallback, useSyncExternalStore } from 'react';
import type { App, McpUiHostContext } from '@modelcontextprotocol/ext-apps';
import { loadWindowTabs } from './components/chrome/WindowTabBar';
import { copyTextSafe } from './utils/dom';
import type {
  AcpThoughtLevel,
  AppSettings,
  AskAnswer,
  AskId,
  CaptainId,
  CaptainTask,
  ClientFrame,
  DeltaStepPayload,
  DirtyStatus,
  DriveChangedInfo,
  DriveFileInfo,
  EventRecord,
  FilePreviewResult,
  JamId,
  NativeFileDropEvent,
  NativeShortcutEvent,
  PstackStatus,
  RemoteSSHTestResult,
  RemoteStatus,
  RepoDiff,
  RepoInfo,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
  ShortcutAction,
  SkillCatalogItem,
  SkillSource,
  StatePatch,
  StateSnapshot,
  TaskId,
  ThemePreference,
  WorktreeDiff,
  WorktreeId,
  WorktreeReviewKind,
  WorktreeReviewResult,
} from '../shared/protocol';

export interface ConnectionEndpoint {
  port: number;
  token: string;
  source: 'mcp' | 'query';
}

export type BridgeStatus =
  | 'initializing'
  | 'waiting_tool_result'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'fallback_only'
  | 'error';

/**
 * Chronologically interleaved streaming item (thinking / tool step / prose text).
 * Preserving arrival order prevents tool calls from hiding or overwriting live thinking.
 */
export type StreamItem =
  | { kind: 'thinking'; id: string; text: string }
  | { kind: 'tool'; id: string; step: DeltaStepPayload }
  | { kind: 'text'; id: string; text: string };

export interface StreamDelta {
  runId?: string;
  /** Interleaved items in exact arrival order. */
  streamItems: StreamItem[];
  /** Legacy-compatible aggregated prose text. */
  text: string;
  /** Legacy-compatible aggregated thinking text. */
  thinking: string;
  /** Legacy-compatible latest tool summary line. */
  tool: string;
  /** Legacy-compatible ordered tool step snapshots. */
  steps: DeltaStepPayload[];
}

export interface BridgeStoreState {
  status: BridgeStatus;
  errorMessage: string | null;
  nextReconnectAt: number | null;
  endpoint: ConnectionEndpoint | null;
  snapshot: StateSnapshot | null;
  deltas: Record<JamId, StreamDelta>;
  latestSeq: number;
  hostTheme: 'light' | 'dark' | null;
  canSendMessage: boolean;
  canOpenLinks: boolean;
  isOnline: boolean;
  driveVersion: number;
  lastDriveChanged: DriveChangedInfo | null;
  eventsHasMore: Record<JamId, boolean>;
  remoteStatus: RemoteStatus | null;
}

type Listener = () => void;
type ShortcutListener = (event: NativeShortcutEvent) => void;
type FileDropListener = (event: NativeFileDropEvent) => void;
type FileDropInterceptor = (
  event: NativeFileDropEvent,
) => string[] | null | void | Promise<string[] | null | void>;
type DriveChangedListener = (info: DriveChangedInfo) => void;

const EMPTY_EVENTS: EventRecord[] = [];
const MAX_EVENTS_PER_JAM = 1200;
const MAX_PAGINATED_EVENTS_PER_JAM = 10000;
const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const STANDALONE_MISSING_AUTH_MSG =
  '独立桌面模式缺少连接鉴权参数（?port=...&token=...），请通过桌面端重新打开。';

function getRpcTimeoutMs(method: RpcMethod): number | null {
  switch (method) {
    case 'desktop.pickFolder':
    case 'desktop.pickFile':
      return null; // User OS dialog may stay open indefinitely
    case 'worktree.merge':
      return 180_000;
    case 'runtime.probe':
      return 120_000;
    default:
      return DEFAULT_RPC_TIMEOUT_MS;
  }
}

const VALID_SHORTCUT_ACTIONS = new Set<ShortcutAction>([
  'command-palette',
  'new-thread',
  'toggle-sidebar',
  'open-settings',
  'toggle-shortcuts',
]);

/**
 * Resolve `'system' | 'light' | 'dark'` to concrete `'light' | 'dark'`,
 * apply `document.documentElement.dataset.theme` + `colorScheme`, and return the resolved theme.
 */
export function resolveThemePreference(pref: ThemePreference): 'light' | 'dark' {
  if (pref === 'light' || pref === 'dark') {
    return pref;
  }
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches;
  return prefersDark ? 'dark' : 'light';
}

type ExtAppsModule = typeof import('@modelcontextprotocol/ext-apps');
let extAppsModule: ExtAppsModule | null = null;
let extAppsModulePromise: Promise<ExtAppsModule> | null = null;

function loadExtAppsModule(): Promise<ExtAppsModule> {
  if (extAppsModule) return Promise.resolve(extAppsModule);
  if (!extAppsModulePromise) {
    extAppsModulePromise = import('@modelcontextprotocol/ext-apps').then((mod) => {
      extAppsModule = mod;
      return mod;
    });
  }
  return extAppsModulePromise;
}

let zodModulePromise: Promise<typeof import('zod')> | null = null;
function loadZodModule(): Promise<typeof import('zod')> {
  if (!zodModulePromise) {
    zodModulePromise = import('zod');
  }
  return zodModulePromise;
}

export function applyDocumentTheme(pref: ThemePreference): 'light' | 'dark' {
  const resolved = resolveThemePreference(pref);
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.theme = resolved;
    document.documentElement.style.colorScheme = resolved;
  }
  try {
    extAppsModule?.applyDocumentTheme(resolved);
  } catch {
    // Ignore when running outside an MCP ext-apps host
  }
  return resolved;
}

function parseQueryEndpoint(): ConnectionEndpoint | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const portStr = params.get('port');
    const token = params.get('token');
    if (portStr && token) {
      const port = Number(portStr);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, token, source: 'query' };
      }
    }
    if (
      (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
      window.location.port &&
      token
    ) {
      const port = Number(window.location.port);
      if (Number.isInteger(port) && port > 0 && port <= 65535) {
        return { port, token, source: 'query' };
      }
    }
    return null;
  } catch {
    return null;
  }
}

function isSameOriginStandalone(): boolean {
  try {
    return (
      (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
      (window.location.hostname === '127.0.0.1' || window.location.hostname === 'localhost') &&
      window.parent === window
    );
  } catch {
    return false;
  }
}

function fileUriToLocalPath(fileUri: string): string {
  if (!/^file:\/\//i.test(fileUri)) {
    return fileUri;
  }
  const withoutScheme = fileUri.replace(/^file:\/\//i, '').replace(/#.*$/, '');
  let decoded = withoutScheme;
  try {
    decoded = decodeURIComponent(withoutScheme);
  } catch {
    // keep raw
  }
  return /^\/[A-Za-z]:/.test(decoded)
    ? decoded.slice(1).replace(/\//g, '\\')
    : /^[A-Za-z]:/.test(decoded)
      ? decoded.replace(/\//g, '\\')
      : decoded;
}

function extractEndpointFromToolResult(result: {
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
}): ConnectionEndpoint | null {
  const sc = result.structuredContent;
  if (sc && typeof sc.port === 'number' && typeof sc.token === 'string' && sc.token.length > 0) {
    return { port: sc.port, token: sc.token, source: 'mcp' };
  }
  const firstText = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text;
  if (firstText) {
    try {
      const parsed = JSON.parse(firstText) as Record<string, unknown>;
      if (typeof parsed.port === 'number' && typeof parsed.token === 'string' && parsed.token.length > 0) {
        return { port: parsed.port, token: parsed.token, source: 'mcp' };
      }
    } catch {
      // ignore non-json text content
    }
  }
  return null;
}

function upsertById<T extends { id: string }>(list: T[], incoming: T[]): T[] {
  if (incoming.length === 0) return list;
  const map = new Map(list.map((item) => [item.id, item]));
  for (const item of incoming) {
    map.set(item.id, item);
  }
  return Array.from(map.values());
}

function upsertByKey<T>(list: T[], incoming: T[], getKey: (item: T) => string): T[] {
  if (incoming.length === 0) return list;
  const map = new Map(list.map((item) => [getKey(item), item]));
  for (const item of incoming) {
    map.set(getKey(item), item);
  }
  return Array.from(map.values());
}

function mergeEventLists(
  base: EventRecord[],
  incoming: EventRecord[],
  maxEvents = MAX_EVENTS_PER_JAM,
): EventRecord[] {
  if (incoming.length === 0) return base;
  const cap = Math.max(maxEvents, MAX_EVENTS_PER_JAM);
  if (base.length === 0) {
    let sorted = true;
    for (let i = 1; i < incoming.length; i++) {
      if (incoming[i].seq <= incoming[i - 1].seq) {
        sorted = false;
        break;
      }
    }
    if (sorted) {
      return incoming.length > cap ? incoming.slice(-cap) : [...incoming];
    }
    const dedup = new Map<number, EventRecord>();
    for (const ev of incoming) dedup.set(ev.seq, ev);
    return Array.from(dedup.values())
      .sort((a, b) => a.seq - b.seq)
      .slice(-cap);
  }

  // O(1) / linear fast path: strictly ascending tail append (live events)
  const baseLastSeq = base[base.length - 1].seq;
  if (incoming.length === 1) {
    const ev = incoming[0];
    if (ev.seq > baseLastSeq) {
      return base.length >= cap ? [...base.slice(base.length - cap + 1), ev] : [...base, ev];
    }
  } else {
    let strictlyAfter = incoming[0].seq > baseLastSeq;
    if (strictlyAfter) {
      for (let i = 1; i < incoming.length; i++) {
        if (incoming[i].seq <= incoming[i - 1].seq) {
          strictlyAfter = false;
          break;
        }
      }
    }
    if (strictlyAfter) {
      if (base.length + incoming.length <= cap) {
        return [...base, ...incoming];
      }
      const keepFromBase = Math.max(0, cap - incoming.length);
      const trimmedBase = keepFromBase > 0 ? base.slice(base.length - keepFromBase) : [];
      return incoming.length >= cap
        ? incoming.slice(incoming.length - cap)
        : [...trimmedBase, ...incoming];
    }
  }

  // Linear fast path: strictly ascending prepend before base[0].seq (loadOlderEvents)
  const baseFirstSeq = base[0].seq;
  let strictlyBefore = incoming[incoming.length - 1].seq < baseFirstSeq;
  if (strictlyBefore) {
    for (let i = 1; i < incoming.length; i++) {
      if (incoming[i].seq <= incoming[i - 1].seq) {
        strictlyBefore = false;
        break;
      }
    }
  }
  if (strictlyBefore) {
    if (incoming.length + base.length <= cap) {
      return [...incoming, ...base];
    }
    const combined = [...incoming, ...base];
    return combined.slice(combined.length - cap);
  }

  const map = new Map<number, EventRecord>();
  for (const ev of base) map.set(ev.seq, ev);
  for (const ev of incoming) map.set(ev.seq, ev);
  return Array.from(map.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-cap);
}

function mergeStep(cur: DeltaStepPayload, incoming: DeltaStepPayload): DeltaStepPayload {
  return {
    ...cur,
    ...incoming,
    toolCallId: incoming.toolCallId ?? cur.toolCallId,
    toolName: incoming.toolName ?? cur.toolName,
    summary: incoming.summary ?? cur.summary,
    parameters: incoming.parameters !== undefined ? incoming.parameters : cur.parameters,
    output: incoming.output !== undefined ? incoming.output : cur.output,
    locations: incoming.locations !== undefined ? incoming.locations : cur.locations,
    durationMs: incoming.durationMs !== undefined ? incoming.durationMs : cur.durationMs,
  };
}

function sameStepIdentity(a: DeltaStepPayload, b: DeltaStepPayload): boolean {
  if (a.toolCallId && b.toolCallId) {
    return a.toolCallId === b.toolCallId;
  }
  return a.stepIndex === b.stepIndex;
}

function unwrapToolRpcObject<M extends RpcMethod>(
  obj: Record<string, unknown>,
): RpcResult<M> {
  if ('error' in obj && obj.error) {
    const e = obj.error as { message?: string; code?: string; data?: unknown };
    const err = new Error(e.message ?? 'RPC 错误') as Error & { code?: string; data?: unknown };
    err.code = e.code;
    err.data = e.data;
    throw err;
  }
  if ('result' in obj) {
    return obj.result as RpcResult<M>;
  }
  if ('value' in obj && Object.keys(obj).length === 1) {
    return obj.value as RpcResult<M>;
  }
  return obj as unknown as RpcResult<M>;
}

function resolveInitialPrefetchJamId(snap: StateSnapshot): JamId | null {
  const jamsById = new Map<JamId, (typeof snap.jams)[number]>();
  for (const j of snap.jams ?? []) {
    jamsById.set(j.id, j);
  }
  const captainsById = new Map<CaptainId, (typeof snap.captains)[number]>();
  for (const c of snap.captains ?? []) {
    captainsById.set(c.jamId, c);
  }

  const { tabs, activeTabId } = loadWindowTabs();
  const activeTab =
    (activeTabId ? tabs.find((t) => t.id === activeTabId) : tabs[0]) ?? null;
  if (activeTab) {
    const candidates = [activeTab, ...tabs];
    for (const candidate of candidates) {
      if (candidate.target.kind === 'captain') {
        const cid = candidate.target.captainId;
        if (captainsById.has(cid) && jamsById.has(cid)) {
          return cid;
        }
      } else if (candidate.target.kind === 'session') {
        const sJam = jamsById.get(candidate.target.sessionId);
        if (sJam && sJam.role === 'session' && sJam.status !== 'archived' && !sJam.settledAt) {
          return sJam.id;
        }
      } else {
        return null;
      }
    }
  }

  const liveCaptain =
    (snap.captains ?? []).find((c) => {
      const j = jamsById.get(c.jamId);
      return j && j.status !== 'archived' && !j.settledAt;
    }) ?? snap.captains?.[0];
  if (liveCaptain && jamsById.has(liveCaptain.jamId)) {
    return liveCaptain.jamId;
  }

  const fallbackCapJam = (snap.jams ?? []).find(
    (j) => j.role === 'captain' && j.status !== 'archived' && !j.settledAt,
  );
  if (fallbackCapJam) {
    return fallbackCapJam.id;
  }

  let newestSession: (typeof snap.jams)[number] | null = null;
  let newestUpdated = -Infinity;
  for (const j of snap.jams ?? []) {
    if (j.role === 'session' && j.status !== 'archived' && !j.settledAt) {
      const ts = Date.parse(j.updatedAt) || 0;
      if (ts > newestUpdated) {
        newestUpdated = ts;
        newestSession = j;
      }
    }
  }
  return newestSession ? newestSession.id : null;
}

const SKILLS_CACHE_TTL_MS = 30_000;

class CaptainBridge {
  private app: App | null = null;
  private appInitPromise: Promise<App> | null = null;
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private fallbackPollTimer: number | null = null;
  private resyncTimer: number | null = null;
  private remoteStatusDelayTimer: number | null = null;
  private resyncInFlight = false;
  private resyncPending = false;
  private resyncGen = 0;
  private activeResyncGen = -1;
  private resyncPendingEvents: EventRecord[] = [];
  private snapshotReqGen = 0;
  private reconnectAttempt = 0;
  private rpcCounter = 0;
  private streamItemSeq = 0;
  private pendingRpc = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: Error) => void;
      timer: number | null;
    }
  >();
  private eventsHasMoreMap = new Map<JamId, boolean>();
  private hydratedEventJams = new Set<JamId>();
  private loadingEventJams = new Map<JamId, Promise<void>>();
  private skillsCache = new Map<
    string,
    { skills: SkillCatalogItem[]; pstack: PstackStatus; cachedAt: number }
  >();
  private skillsInFlight = new Map<
    string,
    Promise<{ skills: SkillCatalogItem[]; pstack: PstackStatus }>
  >();
  private skillsCacheGen = new Map<string, number>();
  private listeners = new Set<Listener>();
  private deltaListeners = new Map<JamId, Set<Listener>>();
  private eventListeners = new Map<JamId, Set<Listener>>();
  private dirtyDeltaJamIds = new Set<JamId>();
  private deltaFlushHandle: number | null = null;
  private shortcutListeners = new Set<ShortcutListener>();
  private fileDropListeners = new Set<FileDropListener>();
  private jamFileDropListeners = new Map<JamId, Set<(paths: string[]) => void>>();
  private pendingFileDropsByJam = new Map<JamId, string[]>();
  private fileDropInterceptor: FileDropInterceptor | null = null;
  private driveChangedListeners = new Set<DriveChangedListener>();
  private nativeEventsBound = false;
  private initialized = false;
  private wsAuthenticated = false;
  private disposed = false;
  private mcpHostThemeLocked = false;
  private themeMediaQuery: MediaQueryList | null = null;

  private state: BridgeStoreState = {
    status: 'initializing',
    errorMessage: null,
    nextReconnectAt: null,
    endpoint: null,
    snapshot: null,
    deltas: {},
    latestSeq: 0,
    hostTheme: null,
    canSendMessage: false,
    canOpenLinks: false,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    driveVersion: 0,
    lastDriveChanged: null,
    eventsHasMore: {},
    remoteStatus: null,
  };

  private async ensureMcpApp(): Promise<App> {
    if (this.app) return this.app;
    if (!this.appInitPromise) {
      this.appInitPromise = loadExtAppsModule().then(({ App }) => {
        if (!this.app) {
          this.app = new App(
            { name: 'Captain', version: '0.3.0' },
            {},
            { autoResize: false },
          );
        }
        return this.app;
      });
    }
    return this.appInitPromise;
  }

  public getState(): BridgeStoreState {
    return this.state;
  }

  public subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  public isEventsHydrated(jamId: JamId): boolean {
    return this.hydratedEventJams.has(jamId);
  }

  public ensureJamEventsLoaded(jamId: JamId): Promise<void> {
    const trimmed = (jamId ?? '').trim();
    if (!trimmed || this.disposed || !this.state.snapshot) {
      return Promise.resolve();
    }
    if (this.hydratedEventJams.has(trimmed)) {
      return Promise.resolve();
    }
    const inFlight = this.loadingEventJams.get(trimmed);
    if (inFlight) {
      return inFlight;
    }
    const promise = this.loadEvents(trimmed, { limit: 300 })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.loadingEventJams.get(trimmed) === promise) {
          this.loadingEventJams.delete(trimmed);
        }
      });
    this.loadingEventJams.set(trimmed, promise);
    return promise;
  }

  public getJamDelta(jamId: JamId | null | undefined): StreamDelta | undefined {
    return jamId ? this.state.deltas[jamId] : undefined;
  }

  public hasJamDelta(jamId: JamId | null | undefined): boolean {
    return Boolean(jamId && this.state.deltas[jamId]);
  }

  public subscribeDelta(jamId: JamId, listener: Listener): () => void {
    let set = this.deltaListeners.get(jamId);
    if (!set) {
      set = new Set<Listener>();
      this.deltaListeners.set(jamId, set);
    }
    set.add(listener);
    return () => {
      const cur = this.deltaListeners.get(jamId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.deltaListeners.delete(jamId);
      }
    };
  }

  public subscribeHasDelta(jamId: JamId, listener: Listener): () => void {
    let prev = this.hasJamDelta(jamId);
    return this.subscribeDelta(jamId, () => {
      const next = this.hasJamDelta(jamId);
      if (next !== prev) {
        prev = next;
        listener();
      }
    });
  }

  public getJamEvents(jamId: JamId | null | undefined): EventRecord[] {
    if (!jamId) return EMPTY_EVENTS;
    const list = this.state.snapshot?.eventsByJam[jamId];
    return list && list.length > 0 ? list : EMPTY_EVENTS;
  }

  public getJamLatestEventSeq(jamId: JamId | null | undefined): number {
    if (!jamId) return 0;
    const list = this.state.snapshot?.eventsByJam[jamId];
    return list && list.length > 0 ? list[list.length - 1].seq : 0;
  }

  public subscribeEvents(jamId: JamId, listener: Listener): () => void {
    let set = this.eventListeners.get(jamId);
    if (!set) {
      set = new Set<Listener>();
      this.eventListeners.set(jamId, set);
    }
    set.add(listener);
    if (this.state.snapshot && !this.hydratedEventJams.has(jamId)) {
      void this.ensureJamEventsLoaded(jamId);
    }
    return () => {
      const cur = this.eventListeners.get(jamId);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.eventListeners.delete(jamId);
      }
    };
  }

  public subscribeLatestEventSeq(jamId: JamId, listener: Listener): () => void {
    let prev = this.getJamLatestEventSeq(jamId);
    return this.subscribeEvents(jamId, () => {
      const next = this.getJamLatestEventSeq(jamId);
      if (next !== prev) {
        prev = next;
        listener();
      }
    });
  }

  private notifyEventListeners(jamIds: Iterable<JamId>): void {
    for (const jamId of jamIds) {
      const set = this.eventListeners.get(jamId);
      if (!set || set.size === 0) continue;
      for (const listener of set) {
        listener();
      }
    }
  }

  private scheduleDeltaFlush(jamId: JamId): void {
    this.dirtyDeltaJamIds.add(jamId);
    if (this.deltaFlushHandle !== null || typeof window === 'undefined') {
      if (typeof window === 'undefined') {
        this.flushDirtyDeltas();
      }
      return;
    }
    const useTimeout =
      (typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
      typeof window.requestAnimationFrame !== 'function';
    if (useTimeout) {
      this.deltaFlushHandle = window.setTimeout(() => {
        this.flushDirtyDeltas();
      }, 16);
    } else {
      this.deltaFlushHandle = window.requestAnimationFrame(() => {
        this.flushDirtyDeltas();
      });
    }
  }

  private flushDirtyDeltas(): void {
    this.deltaFlushHandle = null;
    if (this.dirtyDeltaJamIds.size === 0) return;
    const ids = Array.from(this.dirtyDeltaJamIds);
    this.dirtyDeltaJamIds.clear();
    this.notifyDeltaListeners(ids);
  }

  private notifyDeltaListeners(jamIds: Iterable<JamId>): void {
    for (const jamId of jamIds) {
      this.dirtyDeltaJamIds.delete(jamId);
      const set = this.deltaListeners.get(jamId);
      if (!set || set.size === 0) continue;
      for (const listener of set) {
        listener();
      }
    }
  }

  /** Subscribe to native MyGo `captain-shortcut` events (Ctrl+K/N/B/,//). */
  public onShortcut(cb: ShortcutListener): () => void {
    this.ensureNativeEventListeners();
    this.shortcutListeners.add(cb);
    return () => {
      this.shortcutListeners.delete(cb);
    };
  }

  /** Subscribe to native MyGo `captain-file-drop` events with real OS paths. */
  public onFileDrop(cb: FileDropListener): () => void {
    this.ensureNativeEventListeners();
    this.fileDropListeners.add(cb);
    return () => {
      this.fileDropListeners.delete(cb);
    };
  }

  /**
   * Register a shell-level file-drop interceptor (e.g. App.tsx folder drops).
   * Returning a filtered path array (or empty array) prevents consumed folder paths
   * from falling through into ChatPane's attachment handler.
   */
  public setFileDropInterceptor(cb: FileDropInterceptor | null): () => void {
    this.ensureNativeEventListeners();
    this.fileDropInterceptor = cb;
    return () => {
      if (this.fileDropInterceptor === cb) {
        this.fileDropInterceptor = null;
      }
    };
  }

  public enqueueDroppedFilesForJam(jamId: JamId, paths: string[]): void {
    const trimmedId = (jamId ?? '').trim();
    const cleanPaths = paths.map((p) => p.trim()).filter(Boolean);
    if (!trimmedId || cleanPaths.length === 0) return;
    const listeners = this.jamFileDropListeners.get(trimmedId);
    if (listeners && listeners.size > 0) {
      for (const cb of listeners) {
        cb(cleanPaths);
      }
      return;
    }
    const existing = this.pendingFileDropsByJam.get(trimmedId) ?? [];
    const merged = [...existing];
    for (const p of cleanPaths) {
      if (!merged.includes(p)) {
        merged.push(p);
      }
    }
    this.pendingFileDropsByJam.set(trimmedId, merged);
  }

  public consumePendingDroppedFiles(jamId: JamId): string[] {
    const trimmedId = (jamId ?? '').trim();
    if (!trimmedId) return [];
    const queued = this.pendingFileDropsByJam.get(trimmedId);
    if (!queued || queued.length === 0) return [];
    this.pendingFileDropsByJam.delete(trimmedId);
    return queued;
  }

  public onJamFileDrop(jamId: JamId, cb: (paths: string[]) => void): () => void {
    this.ensureNativeEventListeners();
    const trimmedId = (jamId ?? '').trim();
    let set = this.jamFileDropListeners.get(trimmedId);
    if (!set) {
      set = new Set();
      this.jamFileDropListeners.set(trimmedId, set);
    }
    set.add(cb);
    return () => {
      const cur = this.jamFileDropListeners.get(trimmedId);
      if (!cur) return;
      cur.delete(cb);
      if (cur.size === 0) {
        this.jamFileDropListeners.delete(trimmedId);
      }
    };
  }

  /** Subscribe to Captain Drive modification pushes (`state_patch.driveChanged`). */
  public onDriveChanged(cb: DriveChangedListener): () => void {
    this.driveChangedListeners.add(cb);
    return () => {
      this.driveChangedListeners.delete(cb);
    };
  }

  /** Query whether a Jam has older paginated JSONL events available on the server. */
  public hasMoreEvents(jamId: JamId): boolean {
    return Boolean(this.eventsHasMoreMap.get(jamId));
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private setState(patch: Partial<BridgeStoreState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private ensureNativeEventListeners(): void {
    if (this.nativeEventsBound || typeof window === 'undefined') return;
    this.nativeEventsBound = true;
    window.addEventListener('captain-shortcut', this.handleNativeShortcut as EventListener);
    window.addEventListener('captain-file-drop', this.handleNativeFileDrop as EventListener);
  }

  private handleNativeShortcut = (ev: Event): void => {
    const detail = (ev as CustomEvent<Partial<NativeShortcutEvent>>).detail;
    if (!detail || typeof detail.action !== 'string') return;
    if (!VALID_SHORTCUT_ACTIONS.has(detail.action as ShortcutAction)) return;
    const payload: NativeShortcutEvent = {
      action: detail.action as ShortcutAction,
      key: typeof detail.key === 'string' ? detail.key : '',
      ctrl: Boolean(detail.ctrl),
      alt: Boolean(detail.alt),
      shift: Boolean(detail.shift),
    };
    for (const cb of this.shortcutListeners) {
      cb(payload);
    }
  };

  private handleNativeFileDrop = async (ev: Event): Promise<void> => {
    const detail = (ev as CustomEvent<Partial<NativeFileDropEvent>>).detail;
    if (!detail || !Array.isArray(detail.paths) || detail.paths.length === 0) return;
    const paths = detail.paths.filter((p): p is string => typeof p === 'string' && p.length > 0);
    if (paths.length === 0) return;
    const payload: NativeFileDropEvent = {
      paths,
      ...(typeof detail.x === 'number' ? { x: detail.x } : {}),
      ...(typeof detail.y === 'number' ? { y: detail.y } : {}),
    };

    let remainingPaths = paths;
    if (this.fileDropInterceptor) {
      const intercepted = await this.fileDropInterceptor(payload);
      if (Array.isArray(intercepted)) {
        remainingPaths = intercepted;
      }
    }
    if (remainingPaths.length === 0) return;

    const forwarded: NativeFileDropEvent = {
      ...payload,
      paths: remainingPaths,
    };
    for (const cb of this.fileDropListeners) {
      cb(forwarded);
    }
  };

  private applyEffectiveTheme(pref: ThemePreference): 'light' | 'dark' {
    const resolved = applyDocumentTheme(pref);
    if (this.state.hostTheme !== resolved) {
      this.setState({ hostTheme: resolved });
    }
    return resolved;
  }

  private syncThemeFromEnvironment(): void {
    if (this.mcpHostThemeLocked) return;
    const pref = this.state.snapshot?.settings?.themePreference ?? 'system';
    this.applyEffectiveTheme(pref);
  }

  private handleSystemThemeChange = (): void => {
    this.syncThemeFromEnvironment();
  };

  private initThemeSync(): void {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.themeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof this.themeMediaQuery.addEventListener === 'function') {
        this.themeMediaQuery.addEventListener('change', this.handleSystemThemeChange);
      } else if (typeof this.themeMediaQuery.addListener === 'function') {
        this.themeMediaQuery.addListener(this.handleSystemThemeChange);
      }
    }
    this.syncThemeFromEnvironment();
  }

  private applyHostContext(ctx?: McpUiHostContext): void {
    if (!ctx) return;
    if (ctx.theme) {
      this.mcpHostThemeLocked = true;
      this.applyEffectiveTheme(ctx.theme);
    }
    if (ctx.styles?.variables && extAppsModule) {
      extAppsModule.applyHostStyleVariables(ctx.styles.variables);
    }
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleWindowOnline);
      window.addEventListener('offline', this.handleWindowOffline);
    }
    this.ensureNativeEventListeners();
    this.initThemeSync();

    const queryEndpoint = parseQueryEndpoint();
    if (queryEndpoint) {
      this.setState({
        endpoint: queryEndpoint,
        status: 'connecting',
        errorMessage: null,
      });
      this.connectWebSocket(queryEndpoint);
      return;
    }

    if (isSameOriginStandalone()) {
      this.setState({
        status: 'error',
        errorMessage: STANDALONE_MISSING_AUTH_MSG,
      });
      return;
    }

    try {
      const app = await this.ensureMcpApp();
      if (this.disposed) return;

      // Register all MCP Apps handlers BEFORE calling app.connect()
      app.ontoolinput = () => {
        if (!this.state.endpoint) {
          this.setState({ status: 'waiting_tool_result' });
        }
      };

      app.ontoolresult = (result) => {
        const endpoint = extractEndpointFromToolResult(
          result as {
            structuredContent?: Record<string, unknown>;
            content?: Array<{ type?: string; text?: string }>;
          },
        );
        if (endpoint) {
          const changed =
            !this.state.endpoint ||
            this.state.endpoint.port !== endpoint.port ||
            this.state.endpoint.token !== endpoint.token;
          this.setState({
            endpoint,
            errorMessage: null,
            status: changed ? 'connecting' : this.state.status,
          });
          if (changed) {
            this.connectWebSocket(endpoint);
          }
        } else if (!this.state.snapshot) {
          void this.bootstrapViaServerTool();
        }
      };

      app.ontoolcancelled = (params) => {
        this.setState({
          status: 'error',
          errorMessage: params.reason ? `工具调用已取消：${params.reason}` : '工具调用已取消',
        });
      };

      app.onhostcontextchanged = (ctx) => {
        this.applyHostContext(ctx);
      };

      await app.connect();
      const ctx = app.getHostContext();
      this.applyHostContext(ctx);
      const caps = app.getHostCapabilities();
      this.setState({
        canSendMessage: Boolean(caps?.message),
        canOpenLinks: Boolean(caps?.openLinks),
        status: this.state.endpoint ? this.state.status : 'waiting_tool_result',
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState({
        status: 'error',
        errorMessage: `MCP Host 握手失败：${message}`,
      });
    }
  }

  private handleWindowOnline = (): void => {
    this.setState({ isOnline: true });
    if (this.disposed) return;
    if (this.state.endpoint) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        this.reconnectAttempt = 0;
        this.setState({ status: 'connecting', errorMessage: null, nextReconnectAt: null });
        this.connectWebSocket(this.state.endpoint);
      }
    } else if (this.state.status === 'fallback_only') {
      void this.refreshSnapshot();
    }
  };

  private handleWindowOffline = (): void => {
    this.setState({ isOnline: false });
  };

  private startFallbackPolling(): void {
    if (typeof window === 'undefined' || this.fallbackPollTimer !== null) return;
    this.fallbackPollTimer = window.setInterval(() => {
      if (this.disposed || this.state.status !== 'fallback_only' || !this.state.isOnline) return;
      void this.refreshSnapshot();
    }, 6000);
  }

  private stopFallbackPolling(): void {
    if (this.fallbackPollTimer !== null) {
      window.clearInterval(this.fallbackPollTimer);
      this.fallbackPollTimer = null;
    }
  }

  public async refreshSnapshot(): Promise<boolean> {
    const reqGen = ++this.snapshotReqGen;
    try {
      const snapshot = await this.rpc('state.snapshot', {});
      if (this.disposed || reqGen !== this.snapshotReqGen) {
        return false;
      }
      this.applySnapshot(snapshot);
      if (this.state.status === 'error' && !this.state.endpoint) {
        this.setState({ status: 'fallback_only', errorMessage: null });
        this.startFallbackPolling();
      } else if (this.state.errorMessage) {
        this.setState({ errorMessage: null });
      }
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!this.state.snapshot) {
        this.setState({ status: 'error', errorMessage: `刷新状态失败：${message}` });
      }
      return false;
    }
  }

  private async bootstrapViaServerTool(): Promise<void> {
    const reqGen = ++this.snapshotReqGen;
    try {
      const snapshot = await this.callToolRpc('state.snapshot', {});
      if (this.disposed || reqGen !== this.snapshotReqGen) {
        return;
      }
      this.applySnapshot(snapshot);
      this.setState({
        status: 'fallback_only',
        errorMessage: null,
      });
      this.startFallbackPolling();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState({
        status: 'error',
        errorMessage: `无法初始化连接：${message}`,
      });
    }
  }

  private connectWebSocket(endpoint: ConnectionEndpoint): void {
    if (this.disposed) return;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {
        // ignore close errors
      }
      this.ws = null;
    }
    this.wsAuthenticated = false;

    const url = `ws://127.0.0.1:${endpoint.port}`;
    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect(message);
      return;
    }

    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket) return;
      const authFrame: ClientFrame = { type: 'auth', token: endpoint.token };
      try {
        socket.send(JSON.stringify(authFrame));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          socket.close();
        } catch {
          // ignore close errors
        }
        if (this.ws === socket) {
          this.ws = null;
          this.wsAuthenticated = false;
        }
        if (!this.disposed) {
          this.scheduleReconnect(message);
        }
      }
    };

    socket.onmessage = (ev) => {
      if (this.ws !== socket) return;
      let frame: ServerFrame | (Record<string, unknown> & { type: string });
      try {
        frame = JSON.parse(String(ev.data)) as ServerFrame;
      } catch {
        return;
      }
      this.handleServerFrame(socket, frame);
    };

    socket.onerror = () => {
      // handled in onclose
    };

    socket.onclose = (ev) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.wsAuthenticated = false;
      this.rejectAllPendingRpc(new Error(`WebSocket 连接已断开 (${ev.code})`));
      if (ev.code === 4001) {
        this.setState({
          status: 'error',
          errorMessage: 'WebSocket 鉴权失败 (4001)，请重新打开 Captain。',
          nextReconnectAt: null,
        });
        return;
      }
      if (!this.disposed) {
        this.scheduleReconnect();
      }
    };
  }

  private scheduleReconnect(errorMessage?: string): void {
    if (this.disposed || !this.state.endpoint) return;
    if (this.reconnectTimer !== null) return;
    const attempt = this.reconnectAttempt++;
    const delayMs = Math.min(15000, Math.round(500 * Math.pow(1.6, attempt)));
    const nextReconnectAt = Date.now() + delayMs;
    const endpoint = this.state.endpoint;
    this.setState({
      status: 'reconnecting',
      nextReconnectAt,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    });
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.disposed) {
        this.setState({ status: 'connecting', nextReconnectAt: null });
        this.connectWebSocket(endpoint);
      }
    }, delayMs);
  }

  private applySnapshot(incoming: StateSnapshot): void {
    if (!incoming.eventsOmitted) {
      this.resyncGen++;
      if (this.resyncTimer !== null) {
        window.clearTimeout(this.resyncTimer);
        this.resyncTimer = null;
      }
    }

    const prevSnap = this.state.snapshot;
    const incomingJamIds = new Set((incoming.jams ?? []).map((j) => j.id));
    const incomingEvents = incoming.eventsByJam ?? {};
    const mergedEventsByJam: Record<JamId, EventRecord[]> = {};
    let hasMoreChanged = false;
    const setHasMore = (jamId: JamId, value: boolean): void => {
      if (this.eventsHasMoreMap.get(jamId) !== value) {
        this.eventsHasMoreMap.set(jamId, value);
        hasMoreChanged = true;
      }
    };

    if (!incoming.eventsOmitted) {
      const prevHydratedJams = new Set(this.hydratedEventJams);
      this.hydratedEventJams.clear();
      const eventCap =
        incoming.eventsLimit && incoming.eventsLimit > 0 ? incoming.eventsLimit : 300;
      const jamIdsToProcess = new Set<JamId>([
        ...incomingJamIds,
        ...(Object.keys(incomingEvents) as JamId[]),
      ]);
      for (const jamId of jamIdsToProcess) {
        const incomingList = mergeEventLists(
          [],
          incomingEvents[jamId] ?? [],
          Math.max(MAX_EVENTS_PER_JAM, (incomingEvents[jamId] ?? []).length),
        );
        const prevEvents = prevSnap?.eventsByJam?.[jamId] ?? [];
        const newerLive = prevEvents.filter((e) => e.seq > incoming.latestSeq);

        if (incomingList.length < eventCap) {
          // Non-truncated snapshot tail contains the complete history up to incoming.latestSeq.
          const merged = mergeEventLists(
            incomingList,
            newerLive,
            MAX_PAGINATED_EVENTS_PER_JAM,
          );
          mergedEventsByJam[jamId] = merged;
          if (merged.length < MAX_PAGINATED_EVENTS_PER_JAM) {
            this.hydratedEventJams.add(jamId);
            setHasMore(jamId, false);
          } else {
            setHasMore(jamId, true);
          }
          continue;
        }

        // Truncated snapshot tail: preserve prior cached events ONLY when they overlap with incomingList
        // so we never create an unreachable middle gap [prevMaxSeq+1 .. minIncomingSeq-1].
        const minIncomingSeq = incomingList[0].seq;
        const prevHistorical = prevEvents.filter((e) => e.seq <= incoming.latestSeq);
        const prevMaxSeq =
          prevHistorical.length > 0 ? prevHistorical[prevHistorical.length - 1].seq : 0;
        const overlaps = prevHistorical.length > 0 && prevMaxSeq >= minIncomingSeq;

        const maxCap = Math.min(
          MAX_PAGINATED_EVENTS_PER_JAM,
          Math.max(MAX_EVENTS_PER_JAM, prevEvents.length + incomingList.length),
        );

        if (overlaps) {
          const allUniqueSeqs = new Set<number>();
          for (const e of prevHistorical) allUniqueSeqs.add(e.seq);
          for (const e of incomingList) allUniqueSeqs.add(e.seq);
          for (const e of newerLive) allUniqueSeqs.add(e.seq);
          const trimmed = allUniqueSeqs.size > maxCap;
          mergedEventsByJam[jamId] = mergeEventLists(
            prevHistorical,
            [...incomingList, ...newerLive],
            maxCap,
          );
          if (!trimmed && prevHydratedJams.has(jamId) && this.eventsHasMoreMap.get(jamId) !== true) {
            this.hydratedEventJams.add(jamId);
            setHasMore(jamId, false);
          } else {
            setHasMore(jamId, true);
          }
        } else {
          // Disconnected prefix discarded; keep continuous suffix [minIncomingSeq .. latest] with hasMore=true.
          mergedEventsByJam[jamId] = mergeEventLists(incomingList, newerLive, maxCap);
          setHasMore(jamId, true);
        }
      }
    } else {
      for (const jamId of Array.from(this.hydratedEventJams)) {
        if (!incomingJamIds.has(jamId)) {
          this.hydratedEventJams.delete(jamId);
        }
      }
      if (prevSnap) {
        for (const [jamId, prevEvents] of Object.entries(prevSnap.eventsByJam ?? {})) {
          if (!incomingJamIds.has(jamId) || prevEvents.length === 0) continue;
          mergedEventsByJam[jamId] = prevEvents;
        }
      }
    }

    // Prune eventsHasMore entries for removed jams
    for (const jamId of Array.from(this.eventsHasMoreMap.keys())) {
      if (!incomingJamIds.has(jamId)) {
        this.eventsHasMoreMap.delete(jamId);
        hasMoreChanged = true;
      }
    }
    const nextEventsHasMore = hasMoreChanged
      ? Object.fromEntries(this.eventsHasMoreMap.entries())
      : this.state.eventsHasMore;

    if (!incoming.eventsOmitted && prevSnap) {
      this.invalidateSkillsCache();
    }

    const canAdoptOmittedWatermark =
      Boolean(incoming.eventsOmitted) &&
      !prevSnap &&
      !this.resyncInFlight &&
      this.resyncPendingEvents.length === 0;
    const prevLatestSeq = Math.max(prevSnap?.latestSeq ?? 0, this.state.latestSeq);
    const nextLatestSeq =
      !incoming.eventsOmitted || canAdoptOmittedWatermark
        ? Math.max(prevLatestSeq, incoming.latestSeq ?? 0)
        : prevLatestSeq;

    const nextSnap: StateSnapshot = {
      schemaVersion: incoming.schemaVersion ?? 3,
      latestSeq: nextLatestSeq,
      captains: incoming.captains ?? [],
      jams: incoming.jams ?? [],
      cards: incoming.cards ?? [],
      tasks: incoming.tasks ?? [],
      asks: incoming.asks ?? [],
      worktrees: incoming.worktrees ?? [],
      eventsByJam: mergedEventsByJam,
      settings: incoming.settings,
      runtimeStatus: incoming.runtimeStatus,
      models: incoming.models ?? [],
      recentWorkspaces: incoming.recentWorkspaces ?? [],
      interruptedNotices: incoming.interruptedNotices ?? [],
    };

    const nextDeltas = { ...this.state.deltas };
    const clearedDeltaIds: JamId[] = [];
    const activeIds = new Set(
      nextSnap.jams
        .filter((j) => j.status === 'working' || j.status === 'waiting')
        .map((j) => j.id),
    );
    for (const jamId of Object.keys(nextDeltas)) {
      if (!activeIds.has(jamId)) {
        delete nextDeltas[jamId];
        clearedDeltaIds.push(jamId);
      }
    }

    this.setState({
      snapshot: nextSnap,
      deltas: nextDeltas,
      latestSeq: nextLatestSeq,
      eventsHasMore: nextEventsHasMore,
    });
    if (incoming.eventsOmitted) {
      if (this.eventListeners.size > 0) {
        for (const jamId of this.eventListeners.keys()) {
          if (!this.hydratedEventJams.has(jamId)) {
            void this.ensureJamEventsLoaded(jamId);
          }
        }
      }
      if (!prevSnap) {
        const initialJamId = resolveInitialPrefetchJamId(nextSnap);
        if (initialJamId && !this.hydratedEventJams.has(initialJamId)) {
          void this.ensureJamEventsLoaded(initialJamId);
        }
      }
    }
    if (this.eventListeners.size > 0) {
      this.notifyEventListeners(this.eventListeners.keys());
    }
    if (clearedDeltaIds.length > 0) {
      this.notifyDeltaListeners(clearedDeltaIds);
    }
    this.syncThemeFromEnvironment();
    if (!incoming.eventsOmitted) {
      const wasResyncPending = this.resyncPending;
      this.resyncPending = false;
      this.resyncInFlight = false;
      this.activeResyncGen = -1;
      if (this.resyncPendingEvents.length > 0) {
        const buffered = this.resyncPendingEvents;
        this.resyncPendingEvents = [];
        this.drainBufferedResyncEvents(buffered);
      }
      if (wasResyncPending && !this.disposed && !this.resyncInFlight) {
        this.triggerResync();
      }
    }
  }

  private drainBufferedResyncEvents(buffered: EventRecord[]): void {
    const sorted = [...buffered].sort((a, b) => a.seq - b.seq);
    const seen = new Set<number>();
    for (let i = 0; i < sorted.length; i++) {
      const ev = sorted[i];
      if (seen.has(ev.seq)) continue;
      seen.add(ev.seq);
      if (ev.seq <= this.state.latestSeq) {
        continue;
      }
      if (this.state.latestSeq > 0 && ev.seq > this.state.latestSeq + 1) {
        const suffix: EventRecord[] = [];
        for (let j = i; j < sorted.length; j++) {
          const tailEv = sorted[j];
          if (!this.resyncPendingEvents.some((p) => p.seq === tailEv.seq)) {
            suffix.push(tailEv);
          }
        }
        if (suffix.length > 0) {
          this.resyncPendingEvents = [...suffix, ...this.resyncPendingEvents];
        }
        this.triggerResync();
        return;
      }
      this.applyEvent(ev.seq, ev);
    }
  }

  private triggerResync(): void {
    if (this.disposed) return;
    if (this.resyncInFlight) {
      this.resyncPending = true;
      return;
    }
    void this.runResync();
  }

  private async runResync(): Promise<void> {
    if (this.disposed || this.resyncInFlight) return;
    this.resyncInFlight = true;
    this.resyncPending = false;
    const gen = this.resyncGen;
    this.activeResyncGen = gen;
    const fallbackRefresh = async (): Promise<void> => {
      await this.refreshSnapshot();
    };

    try {
      if (!this.state.snapshot || this.state.latestSeq <= 0) {
        await fallbackRefresh();
        return;
      }

      const catchUpFrom = async (
        startCursor: number,
        maxPages: number,
      ): Promise<{ cursor: number; ok: boolean }> => {
        let cursor = startCursor;
        for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
          const page = await this.rpc('chat.eventsSince', {
            sinceSeq: cursor,
            limit: 500,
          });
          if (this.disposed || this.resyncGen !== gen) {
            return { cursor, ok: false };
          }
          const evList = page.events ?? [];
          const pageTailSeq = evList.length > 0 ? evList[evList.length - 1].seq : cursor;
          const watermark = page.hasMore
            ? Math.max(cursor, page.nextSinceSeq || pageTailSeq)
            : Math.max(cursor, page.nextSinceSeq, page.latestSeq, pageTailSeq);
          this.applyEventsBatch(evList, watermark);
          if (!page.hasMore) {
            return { cursor: Math.max(cursor, watermark), ok: true };
          }
          const nextCursor = page.nextSinceSeq || pageTailSeq;
          if (nextCursor <= cursor) {
            return { cursor, ok: false };
          }
          cursor = nextCursor;
        }
        return { cursor, ok: false };
      };

      const first = await catchUpFrom(this.state.latestSeq, 20);
      if (!first.ok) {
        if (!this.disposed && this.resyncGen === gen) {
          await fallbackRefresh();
        }
        return;
      }

      const metaSnap = await this.rpc('state.snapshot', { omitEvents: true });
      if (this.disposed || this.resyncGen !== gen) return;

      if (metaSnap.latestSeq > first.cursor) {
        const tail = await catchUpFrom(first.cursor, 10);
        if (!tail.ok || metaSnap.latestSeq > tail.cursor) {
          if (!this.disposed && this.resyncGen === gen) {
            await fallbackRefresh();
          }
          return;
        }
      }

      if (!this.disposed && this.resyncGen === gen) {
        this.applySnapshot(metaSnap);
      }
    } catch {
      if (!this.disposed && this.resyncGen === gen) {
        await fallbackRefresh();
      }
    } finally {
      if (this.activeResyncGen === gen) {
        this.resyncInFlight = false;
        this.activeResyncGen = -1;
        if (this.resyncPending && !this.disposed) {
          this.resyncPending = false;
          this.triggerResync();
        } else if (!this.disposed && this.resyncPendingEvents.length > 0) {
          const buffered = this.resyncPendingEvents;
          this.resyncPendingEvents = [];
          this.drainBufferedResyncEvents(buffered);
        }
      }
    }
  }

  private applyEventsBatch(events: EventRecord[], watermarkSeq: number): void {
    const snap = this.state.snapshot;
    if (!snap) return;

    const byJam = new Map<JamId, EventRecord[]>();
    for (const ev of events) {
      let arr = byJam.get(ev.jamId);
      if (!arr) {
        arr = [];
        byJam.set(ev.jamId, arr);
      }
      arr.push(ev);
    }

    let nextEventsByJam: Record<JamId, EventRecord[]> | null = null;
    let nextDeltas = this.state.deltas;
    let deltasCloned = false;
    const clearedDeltaIds: JamId[] = [];
    const updatedJamIds: JamId[] = [];
    let hasMoreChanged = false;
    let maxSeenSeq = Math.max(this.state.latestSeq, watermarkSeq);

    for (const [jamId, added] of byJam.entries()) {
      const existing = snap.eventsByJam[jamId] ?? [];
      const existingSeqs = new Set(existing.map((e) => e.seq));
      const fresh = added.filter((e) => !existingSeqs.has(e.seq));
      if (fresh.length === 0) continue;

      if (!nextEventsByJam) {
        nextEventsByJam = { ...snap.eventsByJam };
      }
      const totalUnique = existing.length + fresh.length;
      const maxCap = Math.min(
        MAX_PAGINATED_EVENTS_PER_JAM,
        Math.max(MAX_EVENTS_PER_JAM, totalUnique),
      );
      if (totalUnique > maxCap) {
        this.hydratedEventJams.delete(jamId);
        if (this.eventsHasMoreMap.get(jamId) !== true) {
          this.eventsHasMoreMap.set(jamId, true);
          hasMoreChanged = true;
        }
      }
      nextEventsByJam[jamId] = mergeEventLists(existing, fresh, maxCap);
      updatedJamIds.push(jamId);

      for (const ev of fresh) {
        if (ev.seq > maxSeenSeq) maxSeenSeq = ev.seq;
        if ((ev.type === 'assistant' || ev.type === 'error') && jamId in nextDeltas) {
          if (!deltasCloned) {
            nextDeltas = { ...nextDeltas };
            deltasCloned = true;
          }
          delete nextDeltas[jamId];
          clearedDeltaIds.push(jamId);
        }
      }
    }

    if (
      !nextEventsByJam &&
      maxSeenSeq <= this.state.latestSeq &&
      !hasMoreChanged
    ) {
      return;
    }

    this.state = {
      ...this.state,
      latestSeq: maxSeenSeq,
      deltas: nextDeltas,
      ...(hasMoreChanged
        ? { eventsHasMore: Object.fromEntries(this.eventsHasMoreMap.entries()) }
        : {}),
      snapshot: {
        ...snap,
        latestSeq: Math.max(snap.latestSeq, maxSeenSeq),
        eventsByJam: nextEventsByJam ?? snap.eventsByJam,
      },
    };
    if (hasMoreChanged) {
      this.emit();
    }
    if (updatedJamIds.length > 0) {
      this.notifyEventListeners(updatedJamIds);
    }
    if (clearedDeltaIds.length > 0) {
      this.notifyDeltaListeners(clearedDeltaIds);
    }
  }

  private handleServerFrame(
    socket: WebSocket,
    frame: ServerFrame | (Record<string, unknown> & { type: string }),
  ): void {
    switch (frame.type) {
      case 'auth_ok': {
        this.wsAuthenticated = true;
        this.reconnectAttempt = 0;
        this.stopFallbackPolling();
        this.setState({ status: 'connected', errorMessage: null, nextReconnectAt: null });
        const sinceSeq = this.state.snapshot ? this.state.latestSeq : 0;
        const subFrame: ClientFrame =
          this.state.snapshot && sinceSeq > 0
            ? { type: 'subscribe', sinceSeq, incremental: true }
            : { type: 'subscribe', sinceSeq, omitEvents: true };
        try {
          socket.send(JSON.stringify(subFrame));
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          try {
            socket.close();
          } catch {
            // ignore close errors
          }
          if (this.ws === socket) {
            this.ws = null;
            this.wsAuthenticated = false;
          }
          if (!this.disposed) {
            this.scheduleReconnect(message);
          }
          break;
        }
        // Server's subscribe handler always sends an authoritative snapshot frame right away.
        // Only fall back to an explicit state.snapshot RPC if we receive `resync_required` or have no snapshot.
        break;
      }
      case 'auth_error': {
        const errFrame = frame as Extract<ServerFrame, { type: 'auth_error' }>;
        this.setState({
          status: 'error',
          errorMessage: errFrame.error?.message || 'WebSocket 鉴权失败',
          nextReconnectAt: null,
        });
        break;
      }
      case 'snapshot': {
        const snapFrame = frame as Extract<ServerFrame, { type: 'snapshot' }>;
        if (!snapFrame.snapshot?.eventsOmitted) {
          this.snapshotReqGen++;
        }
        this.applySnapshot(snapFrame.snapshot);
        if (this.state.remoteStatus === null && this.remoteStatusDelayTimer === null) {
          if (typeof window !== 'undefined') {
            this.remoteStatusDelayTimer = window.setTimeout(() => {
              this.remoteStatusDelayTimer = null;
              if (!this.disposed && this.state.remoteStatus === null) {
                void this.getRemoteStatus().catch(() => undefined);
              }
            }, 1200);
          } else {
            void this.getRemoteStatus().catch(() => undefined);
          }
        }
        break;
      }
      case 'pong': {
        break;
      }
      case 'remote_state': {
        const rsFrame = frame as Extract<ServerFrame, { type: 'remote_state' }>;
        if (rsFrame.remote) {
          this.setState({ remoteStatus: rsFrame.remote });
        }
        break;
      }
      case 'resync_required': {
        const resyncFrame = frame as Extract<ServerFrame, { type: 'resync_required' }>;
        const reason = resyncFrame.payload?.reason;
        if (reason === 'backlog_exceeded') {
          // During subscribe, Go server emits resync_required right before its snapshot frame.
          // Defer briefly and cancel automatically if the snapshot arrives.
          if (this.resyncTimer !== null) {
            window.clearTimeout(this.resyncTimer);
          }
          this.resyncTimer = window.setTimeout(() => {
            this.resyncTimer = null;
            this.triggerResync();
          }, 150);
        } else {
          this.triggerResync();
        }
        break;
      }
      case 'event': {
        const evFrame = frame as Extract<ServerFrame, { type: 'event' }>;
        this.applyEvent(evFrame.seq, evFrame.payload);
        break;
      }
      case 'delta': {
        const deltaFrame = frame as Extract<ServerFrame, { type: 'delta' }>;
        this.applyDelta(deltaFrame);
        break;
      }
      case 'state_patch': {
        const patchFrame = frame as Extract<ServerFrame, { type: 'state_patch' }>;
        this.applyStatePatch(patchFrame.patch);
        break;
      }
      case 'rpc_result': {
        const resFrame = frame as Extract<ServerFrame, { type: 'rpc_result' }> & { ok?: boolean };
        const pending = this.pendingRpc.get(resFrame.id);
        if (pending) {
          this.pendingRpc.delete(resFrame.id);
          if (pending.timer !== null) {
            window.clearTimeout(pending.timer);
          }
          if (resFrame.error || resFrame.ok === false) {
            const msg = resFrame.error?.message ?? 'RPC 调用失败';
            const err = new Error(msg) as Error & { code?: string; data?: unknown };
            err.code = resFrame.error?.code;
            err.data = resFrame.error?.data;
            pending.reject(err);
          } else {
            pending.resolve(resFrame.result);
          }
        }
        break;
      }
    }
  }

  private applyEvent(seq: number, event: EventRecord): void {
    if (this.resyncInFlight && this.activeResyncGen === this.resyncGen) {
      this.resyncPendingEvents.push(event);
      return;
    }
    const snap = this.state.snapshot;
    if (!snap) return;

    const existing = snap.eventsByJam[event.jamId] ?? [];
    const lastExisting = existing.length > 0 ? existing[existing.length - 1] : null;
    if (lastExisting && event.seq <= lastExisting.seq && existing.some((e) => e.seq === event.seq)) {
      if (seq > this.state.latestSeq) {
        this.state = { ...this.state, latestSeq: seq };
      }
      return;
    }

    // Always merge in strictly ascending `seq` order with deduplication to prevent out-of-order concurrency bugs.
    const maxCap = Math.min(
      MAX_PAGINATED_EVENTS_PER_JAM,
      Math.max(MAX_EVENTS_PER_JAM, existing.length + 1),
    );
    const nextList = mergeEventLists(existing, [event], maxCap);
    let nextDeltas = this.state.deltas;
    let deltaCleared = false;
    if ((event.type === 'assistant' || event.type === 'error') && event.jamId in nextDeltas) {
      nextDeltas = { ...nextDeltas };
      delete nextDeltas[event.jamId];
      deltaCleared = true;
    }

    // Isolate per-jam event updates just like applyDelta so background jams never trigger global App re-renders.
    this.state = {
      ...this.state,
      latestSeq: Math.max(this.state.latestSeq, seq, event.seq),
      deltas: nextDeltas,
      snapshot: {
        ...snap,
        latestSeq: Math.max(snap.latestSeq, seq, event.seq),
        eventsByJam: {
          ...snap.eventsByJam,
          [event.jamId]: nextList,
        },
      },
    };
    this.notifyEventListeners([event.jamId]);
    if (deltaCleared) {
      this.notifyDeltaListeners([event.jamId]);
    }
  }

  private applyDelta(frame: Extract<ServerFrame, { type: 'delta' }>): void {
    const existing = this.state.deltas[frame.jamId];
    const runChanged = Boolean(frame.runId && existing?.runId && existing.runId !== frame.runId);
    const prev: StreamDelta =
      !existing || runChanged
        ? {
            runId: frame.runId,
            streamItems: [],
            text: '',
            thinking: '',
            tool: '',
            steps: [],
          }
        : existing;

    let nextSteps = prev.steps;
    let nextItems = prev.streamItems;

    if (frame.step) {
      const incoming = frame.step;
      nextSteps = [...prev.steps];
      let stepIdx = -1;
      for (let i = nextSteps.length - 1; i >= 0; i--) {
        if (sameStepIdentity(nextSteps[i], incoming)) {
          stepIdx = i;
          break;
        }
      }
      const merged = stepIdx >= 0 ? mergeStep(nextSteps[stepIdx], incoming) : incoming;
      if (stepIdx >= 0) {
        nextSteps[stepIdx] = merged;
      } else {
        const lastStep = nextSteps[nextSteps.length - 1];
        nextSteps.push(merged);
        if (lastStep && merged.stepIndex < lastStep.stepIndex) {
          nextSteps.sort((a, b) => a.stepIndex - b.stepIndex);
        }
      }

      // Update tool item in-place along the chronological timeline, or append if new
      nextItems = [...prev.streamItems];
      let itemIdx = -1;
      for (let i = nextItems.length - 1; i >= 0; i--) {
        const it = nextItems[i];
        if (it.kind === 'tool' && sameStepIdentity(it.step, merged)) {
          itemIdx = i;
          break;
        }
      }
      if (itemIdx >= 0) {
        const curItem = nextItems[itemIdx];
        if (curItem.kind === 'tool') {
          nextItems[itemIdx] = { kind: 'tool', id: curItem.id, step: merged };
        }
      } else {
        const stepId = merged.toolCallId || `step_${merged.stepIndex}_${++this.streamItemSeq}`;
        nextItems.push({ kind: 'tool', id: stepId, step: merged });
      }
    }

    let nextText = prev.text;
    let nextThinking = prev.thinking;
    let nextTool = prev.tool;

    if (frame.stream === 'tool') {
      if (frame.text) {
        const lines = frame.text
          .split(/\r?\n/)
          .map((l) => l.replace(/^>\s*/, '').trim())
          .filter(Boolean);
        if (lines.length > 0) {
          nextTool = lines[lines.length - 1];
        }
      }
    } else if (frame.stream === 'text' && frame.text) {
      nextText = prev.text + frame.text;
      if (nextItems === prev.streamItems) {
        nextItems = [...prev.streamItems];
      }
      const last = nextItems[nextItems.length - 1];
      if (last && last.kind === 'text') {
        nextItems[nextItems.length - 1] = {
          kind: 'text',
          id: last.id,
          text: last.text + frame.text,
        };
      } else {
        nextItems.push({
          kind: 'text',
          id: `txt_${++this.streamItemSeq}`,
          text: frame.text,
        });
      }
    } else if (frame.stream === 'thinking' && frame.text) {
      nextThinking = prev.thinking + frame.text;
      if (nextItems === prev.streamItems) {
        nextItems = [...prev.streamItems];
      }
      const last = nextItems[nextItems.length - 1];
      if (last && last.kind === 'thinking') {
        nextItems[nextItems.length - 1] = {
          kind: 'thinking',
          id: last.id,
          text: last.text + frame.text,
        };
      } else {
        nextItems.push({
          kind: 'thinking',
          id: `thk_${++this.streamItemSeq}`,
          text: frame.text,
        });
      }
    }

    const updated: StreamDelta = {
      runId: frame.runId ?? prev.runId,
      streamItems: nextItems,
      text: nextText,
      thinking: nextThinking,
      tool: nextTool,
      steps: nextSteps,
    };
    this.state = {
      ...this.state,
      deltas: {
        ...this.state.deltas,
        [frame.jamId]: updated,
      },
    };
    this.scheduleDeltaFlush(frame.jamId);
  }

  private applyStatePatch(patch: StatePatch): void {
    const snap = this.state.snapshot;
    if (!snap) return;

    let jams = snap.jams;
    if (patch.jams?.length) {
      jams = upsertById(jams, patch.jams);
    }
    if (patch.removedJamIds?.length) {
      const removed = new Set(patch.removedJamIds);
      jams = jams.filter((j) => !removed.has(j.id));
    }

    let captains = snap.captains;
    if (patch.captains?.length) {
      captains = upsertByKey(captains, patch.captains, (c) => c.jamId);
    }
    if (patch.removedCaptainIds?.length) {
      const removed = new Set(patch.removedCaptainIds);
      captains = captains.filter((c) => !removed.has(c.jamId));
    }

    let cards = snap.cards;
    if (patch.cards?.length) {
      cards = upsertByKey(cards, patch.cards, (c) => c.jamId);
    }
    if (patch.removedJamIds?.length) {
      const removed = new Set(patch.removedJamIds);
      cards = cards.filter((c) => !removed.has(c.jamId));
    }

    let tasks: CaptainTask[] = snap.tasks ?? [];
    if (patch.tasks?.length) {
      tasks = upsertById(tasks, patch.tasks);
    }
    if (patch.removedTaskIds?.length) {
      const removed = new Set(patch.removedTaskIds);
      tasks = tasks.filter((t) => !removed.has(t.id));
    }

    let asks = snap.asks;
    if (patch.asks?.length) {
      asks = upsertById(asks, patch.asks);
    }
    if (patch.removedJamIds?.length) {
      const removed = new Set(patch.removedJamIds);
      asks = asks.filter((a) => !removed.has(a.jamId));
    }

    let worktrees = snap.worktrees;
    if (patch.worktrees?.length) {
      worktrees = upsertById(worktrees, patch.worktrees);
    }
    if (patch.removedWorktreeIds?.length) {
      const removedWtSet = new Set(patch.removedWorktreeIds);
      worktrees = worktrees.filter((wt) => !removedWtSet.has(wt.id));
    }
    if (patch.removedJamIds?.length) {
      const removedJamSet = new Set(patch.removedJamIds);
      worktrees = worktrees.filter((wt) => !removedJamSet.has(wt.jamId));
    }
    if (patch.removedCaptainIds?.length) {
      const removedCapSet = new Set(patch.removedCaptainIds);
      worktrees = worktrees.filter((wt) => !wt.captainId || !removedCapSet.has(wt.captainId));
      for (const removedCapId of patch.removedCaptainIds) {
        this.invalidateSkillsCache(removedCapId);
      }
    }

    if (patch.ledgers?.length) {
      const ledgerMap = new Map(patch.ledgers.map((l) => [l.jamId, l]));
      jams = jams.map((j) => {
        const ledger = ledgerMap.get(j.id);
        return ledger ? { ...j, contextLedger: ledger } : j;
      });
    }

    let nextDeltas = this.state.deltas;
    const clearedDeltaIds: JamId[] = [];
    for (const j of jams) {
      if (j.status !== 'working' && j.status !== 'waiting' && j.id in nextDeltas) {
        if (nextDeltas === this.state.deltas) nextDeltas = { ...nextDeltas };
        delete nextDeltas[j.id];
        clearedDeltaIds.push(j.id);
      }
    }

    let eventsByJam = snap.eventsByJam;
    let hasMoreChanged = false;
    const removedEventJamIds: JamId[] = [];
    if (patch.removedJamIds?.length) {
      const nextEventsByJam = { ...eventsByJam };
      let eventsChanged = false;
      for (const removedId of patch.removedJamIds) {
        if (removedId in nextDeltas) {
          if (nextDeltas === this.state.deltas) nextDeltas = { ...nextDeltas };
          delete nextDeltas[removedId];
          clearedDeltaIds.push(removedId);
        }
        this.hydratedEventJams.delete(removedId);
        this.loadingEventJams.delete(removedId);
        if (this.eventsHasMoreMap.delete(removedId)) {
          hasMoreChanged = true;
        }
        if (removedId in nextEventsByJam) {
          delete nextEventsByJam[removedId];
          eventsChanged = true;
          removedEventJamIds.push(removedId);
        }
      }
      if (eventsChanged) {
        eventsByJam = nextEventsByJam;
      }
    }

    const driveChanged = patch.driveChanged ?? null;
    const nextDriveVersion = driveChanged ? this.state.driveVersion + 1 : this.state.driveVersion;
    const nextLastDriveChanged = driveChanged ?? this.state.lastDriveChanged;
    const nextEventsHasMore = hasMoreChanged
      ? Object.fromEntries(this.eventsHasMoreMap.entries())
      : this.state.eventsHasMore;

    this.setState({
      deltas: nextDeltas,
      driveVersion: nextDriveVersion,
      lastDriveChanged: nextLastDriveChanged,
      eventsHasMore: nextEventsHasMore,
      snapshot: {
        ...snap,
        jams,
        captains,
        cards,
        tasks,
        asks,
        worktrees,
        eventsByJam,
        settings: patch.settings ?? snap.settings,
        runtimeStatus: patch.runtimeStatus ?? snap.runtimeStatus,
        models: patch.models ?? snap.models,
        recentWorkspaces: patch.recentWorkspaces ?? snap.recentWorkspaces,
      },
    });
    if (removedEventJamIds.length > 0) {
      this.notifyEventListeners(removedEventJamIds);
    }
    if (clearedDeltaIds.length > 0) {
      this.notifyDeltaListeners(clearedDeltaIds);
    }
    if (patch.settings) {
      this.syncThemeFromEnvironment();
    }
    if (driveChanged) {
      this.invalidateSkillsForDrivePath(driveChanged.captainId, driveChanged.path);
      for (const cb of this.driveChangedListeners) {
        cb(driveChanged);
      }
    }
  }

  private rejectAllPendingRpc(err: Error): void {
    for (const [, entry] of this.pendingRpc) {
      if (entry.timer !== null) {
        window.clearTimeout(entry.timer);
      }
      entry.reject(err);
    }
    this.pendingRpc.clear();
  }

  private waitForWsReady(maxWaitMs = 4000): Promise<boolean> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsAuthenticated) {
      return Promise.resolve(true);
    }
    if (
      this.disposed ||
      !this.state.endpoint ||
      (this.state.status !== 'connecting' && this.state.status !== 'reconnecting')
    ) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        unsub();
        resolve(ok);
      };
      const timer = window.setTimeout(() => done(false), maxWaitMs);
      const unsub = this.subscribe(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsAuthenticated) {
          done(true);
        } else if (
          this.disposed ||
          this.state.status === 'error' ||
          this.state.status === 'fallback_only'
        ) {
          done(false);
        }
      });
    });
  }

  public async rpc<M extends RpcMethod>(method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
    if (
      (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.wsAuthenticated) &&
      (this.state.status === 'connecting' || this.state.status === 'reconnecting')
    ) {
      await this.waitForWsReady(4000);
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.wsAuthenticated) {
      return new Promise<RpcResult<M>>((resolve, reject) => {
        const id = `rpc_${++this.rpcCounter}_${Date.now()}`;
        const timeoutMs = getRpcTimeoutMs(method);
        const timer =
          timeoutMs !== null
            ? window.setTimeout(() => {
                this.pendingRpc.delete(id);
                reject(new Error(`RPC 超时: ${method}`));
              }, timeoutMs)
            : null;
        this.pendingRpc.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
          timer,
        });
        const frame: ClientFrame<M> = { type: 'rpc', id, method, params };
        try {
          this.ws!.send(JSON.stringify(frame));
        } catch (err) {
          this.pendingRpc.delete(id);
          if (timer !== null) {
            window.clearTimeout(timer);
          }
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    }

    return this.callToolRpc(method, params);
  }

  private async callToolRpc<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
  ): Promise<RpcResult<M>> {
    if (this.state.endpoint?.source === 'query') {
      throw new Error('WebSocket 未连接，无法在独立桌面模式下调用 RPC');
    }
    const app = await this.ensureMcpApp();

    const res = await app.callServerTool({
      name: 'captain_rpc',
      arguments: {
        method,
        params: (params ?? {}) as Record<string, unknown>,
      },
    });

    if (res.isError) {
      const txt = res.content?.find((c) => c.type === 'text')?.text ?? 'Tool 调用失败';
      throw new Error(txt);
    }

    const sc = res.structuredContent as Record<string, unknown> | undefined;
    if (sc) {
      return unwrapToolRpcObject<M>(sc);
    }

    const textItem = res.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
    if (textItem && 'text' in textItem && typeof textItem.text === 'string') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(textItem.text);
      } catch {
        throw new Error(`captain_rpc (${method}) 返回非 JSON 响应`);
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return unwrapToolRpcObject<M>(parsed as Record<string, unknown>);
      }
      return parsed as RpcResult<M>;
    }

    throw new Error(`captain_rpc (${method}) 未返回有效结果`);
  }

  // -------------------------------------------------------------------------
  // Typed Convenience RPC Wrappers (v3)
  // -------------------------------------------------------------------------

  /** On-demand load (or paginate) JSONL event history for a Jam and merge into snapshot. */
  public async loadEvents(
    jamId: JamId,
    opts?: { limit?: number; beforeSeq?: number },
  ): Promise<{ events: EventRecord[]; hasMore: boolean }> {
    const res = await this.rpc('chat.events', {
      jamId,
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts?.beforeSeq !== undefined ? { beforeSeq: opts.beforeSeq } : {}),
    });
    const incoming = res.events ?? [];
    const hasMore = Boolean(res.hasMore);
    const prevHasMore = Boolean(this.state.eventsHasMore[jamId]);
    const hasMoreChanged = prevHasMore !== hasMore;
    this.eventsHasMoreMap.set(jamId, hasMore);
    if (!opts?.beforeSeq) {
      this.hydratedEventJams.add(jamId);
    }
    const nextEventsHasMore = hasMoreChanged
      ? {
          ...this.state.eventsHasMore,
          [jamId]: hasMore,
        }
      : this.state.eventsHasMore;

    const snap = this.state.snapshot;
    if (snap) {
      const existing = snap.eventsByJam[jamId] ?? [];
      const maxCap = Math.min(
        MAX_PAGINATED_EVENTS_PER_JAM,
        Math.max(MAX_EVENTS_PER_JAM, existing.length + incoming.length),
      );
      const merged = mergeEventLists(existing, incoming, maxCap);
      const maxEvSeq = merged.length > 0 ? merged[merged.length - 1].seq : 0;
      this.state = {
        ...this.state,
        latestSeq: Math.max(this.state.latestSeq, maxEvSeq),
        eventsHasMore: nextEventsHasMore,
        snapshot: {
          ...snap,
          latestSeq: Math.max(snap.latestSeq, maxEvSeq),
          eventsByJam: {
            ...snap.eventsByJam,
            [jamId]: merged,
          },
        },
      };
      if (hasMoreChanged) {
        this.emit();
      }
      this.notifyEventListeners([jamId]);
      return { events: merged, hasMore };
    }
    if (hasMoreChanged) {
      this.setState({ eventsHasMore: nextEventsHasMore });
    }
    return { events: incoming, hasMore };
  }

  /** Load older paginated JSONL history events prior to the earliest cached seq for a Jam. */
  public async loadOlderEvents(
    jamId: JamId,
    limit = 300,
  ): Promise<{ events: EventRecord[]; loadedCount: number; hasMore: boolean }> {
    const existing = this.state.snapshot?.eventsByJam[jamId] ?? [];
    const oldestSeq = existing.length > 0 ? existing[0].seq : undefined;
    if (!oldestSeq) {
      const res = await this.loadEvents(jamId, { limit });
      return { events: res.events, loadedCount: res.events.length, hasMore: res.hasMore };
    }
    const prevCount = existing.length;
    const res = await this.loadEvents(jamId, { limit, beforeSeq: oldestSeq });
    return {
      events: res.events,
      loadedCount: Math.max(0, res.events.length - prevCount),
      hasMore: res.hasMore,
    };
  }

  public probeRuntime(
    refreshOrOpts: boolean | { refresh?: boolean; fullAcp?: boolean } = true,
  ): Promise<RpcResult<'runtime.probe'>> {
    if (typeof refreshOrOpts === 'boolean') {
      return this.rpc('runtime.probe', { refresh: refreshOrOpts, fullAcp: refreshOrOpts });
    }
    return this.rpc('runtime.probe', refreshOrOpts);
  }

  public testRemoteSSH(params: {
    host: string;
    port?: number;
    identityFile?: string;
    remoteBin?: string;
  }): Promise<RemoteSSHTestResult> {
    return this.rpc('runtime.testRemoteSSH', params);
  }

  public async clearInterruptedNotices(): Promise<RpcResult<'runtime.clearInterruptedNotices'>> {
    const res = await this.rpc('runtime.clearInterruptedNotices', {});
    const snap = this.state.snapshot;
    if (snap && (snap.interruptedNotices?.length ?? 0) > 0) {
      this.setState({
        snapshot: {
          ...snap,
          interruptedNotices: [],
        },
      });
    }
    return res;
  }

  public logoutAcp(): Promise<RpcResult<'acp.logout'>> {
    return this.rpc('acp.logout', {});
  }

  public createCaptain(params: RpcParams<'captain.create'>): Promise<RpcResult<'captain.create'>> {
    return this.rpc('captain.create', params);
  }

  public updateCaptain(params: RpcParams<'captain.update'>): Promise<RpcResult<'captain.update'>> {
    return this.rpc('captain.update', params);
  }

  public resetCaptainContext(captainId: CaptainId): Promise<RpcResult<'captain.resetContext'>> {
    return this.rpc('captain.resetContext', { captainId });
  }

  public async deleteCaptain(captainId: CaptainId): Promise<RpcResult<'captain.delete'>> {
    const res = await this.rpc('captain.delete', { captainId });
    this.invalidateSkillsCache(captainId);
    return res;
  }

  public reorderCaptains(
    captainIds: CaptainId[] | RpcParams<'captain.reorder'>,
  ): Promise<RpcResult<'captain.reorder'>> {
    const params = Array.isArray(captainIds) ? { captainIds } : captainIds;
    return this.rpc('captain.reorder', params);
  }

  public dispatchCrew(params: RpcParams<'crew.dispatch'>): Promise<RpcResult<'crew.dispatch'>> {
    return this.rpc('crew.dispatch', params);
  }

  public archiveCrew(
    jamId: JamId,
    forceOrOpts?: boolean | { force?: boolean; discardWorktree?: boolean },
  ): Promise<RpcResult<'crew.archive'>> {
    if (typeof forceOrOpts === 'object' && forceOrOpts !== null) {
      return this.rpc('crew.archive', {
        jamId,
        ...(forceOrOpts.force !== undefined ? { force: forceOrOpts.force } : {}),
        ...(forceOrOpts.discardWorktree !== undefined
          ? { discardWorktree: forceOrOpts.discardWorktree }
          : {}),
      });
    }
    return this.rpc('crew.archive', {
      jamId,
      ...(forceOrOpts !== undefined ? { force: forceOrOpts } : {}),
    });
  }

  public unarchiveCrew(jamId: JamId): Promise<RpcResult<'crew.unarchive'>> {
    return this.rpc('crew.unarchive', { jamId });
  }

  public releaseCrewPerson(jamId: JamId): Promise<RpcResult<'crew.releasePerson'>> {
    return this.rpc('crew.releasePerson', { jamId });
  }

  public deleteCrew(jamId: JamId, force?: boolean): Promise<RpcResult<'crew.delete'>> {
    return this.rpc('crew.delete', { jamId, ...(force !== undefined ? { force } : {}) });
  }

  public createSession(
    params?: RpcParams<'session.create'>,
  ): Promise<RpcResult<'session.create'>> {
    return this.rpc('session.create', params ?? {});
  }

  public updateSession(
    params: RpcParams<'session.update'>,
  ): Promise<RpcResult<'session.update'>> {
    return this.rpc('session.update', params);
  }

  public promoteSessionToCaptain(
    params: RpcParams<'session.promoteToCaptain'>,
  ): Promise<RpcResult<'session.promoteToCaptain'>> {
    return this.rpc('session.promoteToCaptain', params);
  }

  public archiveSession(sessionId: JamId): Promise<RpcResult<'session.archive'>> {
    return this.rpc('session.archive', { sessionId });
  }

  public unarchiveSession(sessionId: JamId): Promise<RpcResult<'session.unarchive'>> {
    return this.rpc('session.unarchive', { sessionId });
  }

  public deleteSession(
    sessionId: JamId,
    force?: boolean,
  ): Promise<RpcResult<'session.delete'>> {
    return this.rpc('session.delete', {
      sessionId,
      ...(force !== undefined ? { force } : {}),
    });
  }

  public testCustomModel(
    params: RpcParams<'models.testCustom'>,
  ): Promise<RpcResult<'models.testCustom'>> {
    return this.rpc('models.testCustom', params);
  }

  public sendMessage(params: RpcParams<'chat.send'>): Promise<RpcResult<'chat.send'>> {
    return this.rpc('chat.send', params);
  }

  public stopRun(jamId: JamId): Promise<RpcResult<'chat.stop'>> {
    return this.rpc('chat.stop', { jamId });
  }

  public compactChat(jamId: JamId): Promise<RpcResult<'chat.compact'>> {
    return this.rpc('chat.compact', { jamId });
  }

  public listPendingQueue(jamId: JamId): Promise<RpcResult<'chat.queue.list'>> {
    return this.rpc('chat.queue.list', { jamId });
  }

  public cancelPendingQueueItem(
    jamId: JamId,
    itemId: string,
  ): Promise<RpcResult<'chat.queue.cancel'>> {
    return this.rpc('chat.queue.cancel', { jamId, itemId });
  }

  public promotePendingQueueItem(
    jamId: JamId,
    itemId: string,
  ): Promise<RpcResult<'chat.queue.promoteInterrupt'>> {
    return this.rpc('chat.queue.promoteInterrupt', { jamId, itemId });
  }

  public setChatConfig(
    jamId: JamId,
    configId: 'model' | 'thought_level' | 'mode' | string,
    value: string,
  ): Promise<RpcResult<'chat.setConfig'>> {
    return this.rpc('chat.setConfig', { jamId, configId, value });
  }

  public setWorkspace(
    jamId: JamId,
    workspacePath: string,
    additionalDirs?: string[],
  ): Promise<RpcResult<'chat.setWorkspace'>> {
    return this.rpc('chat.setWorkspace', {
      jamId,
      workspacePath,
      ...(additionalDirs !== undefined ? { additionalDirs } : {}),
    });
  }

  public clearWorkspace(jamId: JamId): Promise<RpcResult<'chat.setWorkspace'>> {
    return this.rpc('chat.setWorkspace', {
      jamId,
      workspacePath: '',
      clear: true,
    });
  }

  public markRead(jamId: JamId): Promise<RpcResult<'chat.markRead'>> {
    return this.rpc('chat.markRead', { jamId });
  }

  public createTask(params: RpcParams<'task.create'>): Promise<RpcResult<'task.create'>> {
    return this.rpc('task.create', params);
  }

  public updateTask(params: RpcParams<'task.update'>): Promise<RpcResult<'task.update'>> {
    return this.rpc('task.update', params);
  }

  public addTaskComment(params: RpcParams<'task.comment'>): Promise<RpcResult<'task.comment'>> {
    return this.rpc('task.comment', params);
  }

  public deleteTask(taskId: TaskId): Promise<RpcResult<'task.delete'>> {
    return this.rpc('task.delete', { taskId });
  }

  public listDriveFiles(captainId: CaptainId): Promise<RpcResult<'drive.list'>> {
    return this.rpc('drive.list', { captainId });
  }

  public readDriveFile(captainId: CaptainId, path: string): Promise<RpcResult<'drive.read'>> {
    return this.rpc('drive.read', { captainId, path });
  }

  public async writeDriveFile(
    captainId: CaptainId,
    path: string,
    content: string,
  ): Promise<{ captainId: CaptainId; file: DriveFileInfo }> {
    const res = await this.rpc('drive.write', { captainId, path, content });
    this.invalidateSkillsForDrivePath(captainId, path);
    return res;
  }

  private invalidateSkillsCache(captainId?: CaptainId): void {
    const key = captainId || '';
    if (key) {
      this.skillsCache.delete(key);
      this.skillsInFlight.delete(key);
      this.skillsCacheGen.set(key, (this.skillsCacheGen.get(key) ?? 0) + 1);
      return;
    }
    this.skillsCache.clear();
    this.skillsInFlight.clear();
    for (const k of this.skillsCacheGen.keys()) {
      this.skillsCacheGen.set(k, (this.skillsCacheGen.get(k) ?? 0) + 1);
    }
  }

  private invalidateSkillsForDrivePath(captainId: CaptainId, rawPath?: string | null): void {
    const normPath = (rawPath ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normPath || normPath.startsWith('skills/')) {
      this.invalidateSkillsCache(captainId);
    }
  }

  public getCachedSkills(captainId?: CaptainId): SkillCatalogItem[] | null {
    const key = captainId || '';
    const cached = this.skillsCache.get(key);
    if (!cached) return null;
    if (Date.now() - cached.cachedAt >= SKILLS_CACHE_TTL_MS) {
      this.skillsCache.delete(key);
      return null;
    }
    return cached.skills;
  }

  public listSkills(
    captainId?: CaptainId,
  ): Promise<{ skills: SkillCatalogItem[]; pstack: PstackStatus }> {
    const key = captainId || '';
    const cached = this.skillsCache.get(key);
    if (cached && Date.now() - cached.cachedAt < SKILLS_CACHE_TTL_MS) {
      return Promise.resolve({ skills: cached.skills, pstack: cached.pstack });
    }
    if (cached) {
      this.skillsCache.delete(key);
    }
    const existing = this.skillsInFlight.get(key);
    if (existing) {
      return existing;
    }
    const gen = this.skillsCacheGen.get(key) ?? 0;
    const promise = this.rpc('skills.list', captainId !== undefined ? { captainId } : {})
      .then((res) => {
        if ((this.skillsCacheGen.get(key) ?? 0) === gen && !this.disposed) {
          this.skillsCache.set(key, {
            skills: res.skills ?? [],
            pstack: res.pstack,
            cachedAt: Date.now(),
          });
        }
        return res;
      })
      .finally(() => {
        if (this.skillsInFlight.get(key) === promise) {
          this.skillsInFlight.delete(key);
        }
      });
    this.skillsInFlight.set(key, promise);
    return promise;
  }

  public readSkill(params: {
    captainId?: CaptainId;
    source: SkillSource;
    name: string;
  }): Promise<{ skill: SkillCatalogItem; content: string }> {
    return this.rpc('skills.read', params);
  }

  public respondAsk(askId: AskId, answer: AskAnswer): Promise<RpcResult<'ask.respond'>> {
    return this.rpc('ask.respond', { askId, answer });
  }

  public dismissAsk(askId: AskId, reason?: string): Promise<RpcResult<'ask.dismiss'>> {
    return this.rpc('ask.dismiss', { askId, ...(reason !== undefined ? { reason } : {}) });
  }

  public getGitInfo(params: RpcParams<'git.info'>): Promise<RepoInfo> {
    return this.rpc('git.info', params);
  }

  public getGitDiff(params: RpcParams<'git.diff'>): Promise<RepoDiff | WorktreeDiff> {
    return this.rpc('git.diff', params);
  }

  public checkWorktreeDirty(params: RpcParams<'worktree.checkDirty'>): Promise<DirtyStatus> {
    return this.rpc('worktree.checkDirty', params);
  }

  public reviewWorktree(params: {
    worktreeId: WorktreeId;
    reviewKind: WorktreeReviewKind;
    model?: string;
    thoughtLevel?: AcpThoughtLevel;
  }): Promise<WorktreeReviewResult> {
    return this.rpc('worktree.review', params);
  }

  public mergeWorktree(params: RpcParams<'worktree.merge'>): Promise<RpcResult<'worktree.merge'>> {
    return this.rpc('worktree.merge', params);
  }

  public rebaseWorktree(
    params: RpcParams<'worktree.rebase'>,
  ): Promise<RpcResult<'worktree.rebase'>> {
    return this.rpc('worktree.rebase', params);
  }

  public discardWorktree(
    worktreeId: WorktreeId,
    archiveCrew?: boolean,
    onlyIfClean?: boolean,
  ): Promise<RpcResult<'worktree.discard'>> {
    return this.rpc('worktree.discard', {
      worktreeId,
      ...(archiveCrew !== undefined ? { archiveCrew } : {}),
      ...(onlyIfClean !== undefined ? { onlyIfClean } : {}),
    });
  }

  public listWorkspaceFiles(
    params: RpcParams<'workspace.listFiles'>,
  ): Promise<RpcResult<'workspace.listFiles'>> {
    return this.rpc('workspace.listFiles', params);
  }

  public async updateSettings(settings: Partial<AppSettings>): Promise<AppSettings> {
    if (settings.themePreference) {
      this.applyEffectiveTheme(settings.themePreference);
    }
    return this.rpc('settings.update', { settings });
  }

  /** Apply theme immediately to documentElement and synchronize with MyGo native window. */
  public async setTheme(theme: ThemePreference): Promise<'light' | 'dark'> {
    const resolved = this.applyEffectiveTheme(theme);
    try {
      await this.rpc('desktop.setTheme', { theme });
    } catch {
      // Best-effort sync with MyGo window frame
    }
    return resolved;
  }

  public async pickFolder(defaultPath?: string, title?: string): Promise<string | null> {
    const res = await this.rpc('desktop.pickFolder', { defaultPath, title });
    if (res?.canceled || !res?.path) return null;
    return res.path;
  }

  public async pickFile(params?: RpcParams<'desktop.pickFile'>): Promise<string | null> {
    const res = await this.rpc('desktop.pickFile', params ?? {});
    if (res?.canceled || !res?.path) return null;
    return res.path;
  }

  public saveAvatar(
    params: RpcParams<'desktop.saveAvatar'>,
  ): Promise<RpcResult<'desktop.saveAvatar'>> {
    return this.rpc('desktop.saveAvatar', params);
  }

  public async showInFolder(path: string): Promise<boolean> {
    try {
      const res = await this.rpc('desktop.showInFolder', { path });
      return Boolean(res?.opened);
    } catch {
      return false;
    }
  }

  public readFilePreview(path: string, maxBytes?: number): Promise<FilePreviewResult> {
    return this.rpc('desktop.readFilePreview', {
      path,
      ...(maxBytes !== undefined ? { maxBytes } : {}),
    });
  }

  public inspectPaths(paths: string[]): Promise<RpcResult<'desktop.inspectPaths'>> {
    return this.rpc('desktop.inspectPaths', { paths });
  }

  public async getRemoteStatus(): Promise<RemoteStatus> {
    const res = await this.rpc('remote.status', undefined);
    this.setState({ remoteStatus: res });
    return res;
  }

  public async updateRemoteConfig(
    params: RpcParams<'remote.updateConfig'>,
  ): Promise<RemoteStatus> {
    const res = await this.rpc('remote.updateConfig', params);
    this.setState({ remoteStatus: res });
    return res;
  }

  public async startRemotePairing(ttlSeconds?: number): Promise<RpcResult<'remote.startPairing'>> {
    const res = await this.rpc(
      'remote.startPairing',
      ttlSeconds !== undefined ? { ttlSeconds } : undefined,
    );
    void this.getRemoteStatus().catch(() => undefined);
    return res;
  }

  public async cancelRemotePairing(): Promise<RpcResult<'remote.cancelPairing'>> {
    const res = await this.rpc('remote.cancelPairing', undefined);
    void this.getRemoteStatus().catch(() => undefined);
    return res;
  }

  public async approveRemotePairing(
    params: RpcParams<'remote.approvePairing'>,
  ): Promise<RpcResult<'remote.approvePairing'>> {
    const res = await this.rpc('remote.approvePairing', params);
    void this.getRemoteStatus().catch(() => undefined);
    return res;
  }

  public async rejectRemotePairing(pairId?: string): Promise<RpcResult<'remote.rejectPairing'>> {
    const res = await this.rpc('remote.rejectPairing', { pairId });
    void this.getRemoteStatus().catch(() => undefined);
    return res;
  }

  public async revokeRemoteDevice(deviceId: string): Promise<RpcResult<'remote.revokeDevice'>> {
    const res = await this.rpc('remote.revokeDevice', { deviceId });
    void this.getRemoteStatus().catch(() => undefined);
    return res;
  }

  public async openExternalLink(url: string): Promise<void> {
    if (this.state.canOpenLinks && this.app) {
      await this.app.openLink({ url });
      return;
    }
    if (this.state.endpoint?.source === 'query' || !this.state.canOpenLinks) {
      try {
        const res = await this.rpc('desktop.openExternal', { url });
        if (res?.opened) return;
      } catch {
        // Fall back to window.open
      }
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  }

  public async openFileInHost(fileUriOrPath: string): Promise<'opened' | 'copied' | 'failed'> {
    const localPath = fileUriToLocalPath(fileUriOrPath);
    const isStandaloneDesktop =
      this.state.endpoint?.source === 'query' || !this.state.canOpenLinks;

    if (this.state.endpoint?.source !== 'query') {
      try {
        const app = await this.ensureMcpApp();
        const { z } = await loadZodModule();
        const res = await app.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: fileUriOrPath },
          },
          z.object({ isError: z.boolean().optional() }).passthrough(),
        );
        if (!res?.isError) {
          return 'opened';
        }
      } catch {
        // Fall back to desktop.openPath or copying local file path
      }
    }

    if (isStandaloneDesktop) {
      try {
        const res = await this.rpc('desktop.openPath', { path: localPath });
        if (res?.opened) {
          return 'opened';
        }
      } catch {
        // Fall back to copying local file path
      }
    }

    const copied = await copyTextSafe(localPath);
    return copied ? 'copied' : 'failed';
  }

  public forceReconnect(): void {
    const endpoint = this.state.endpoint ?? parseQueryEndpoint();
    if (endpoint) {
      this.reconnectAttempt = 0;
      this.setState({ endpoint, status: 'connecting', errorMessage: null, nextReconnectAt: null });
      this.connectWebSocket(endpoint);
      return;
    }
    if (isSameOriginStandalone()) {
      this.setState({
        status: 'error',
        errorMessage: STANDALONE_MISSING_AUTH_MSG,
        nextReconnectAt: null,
      });
      return;
    }
    if (this.state.status === 'fallback_only') {
      void this.refreshSnapshot();
      return;
    }
    if (this.state.status === 'error') {
      this.setState({ status: 'initializing', errorMessage: null, nextReconnectAt: null });
      void this.bootstrapViaServerTool();
    }
  }
}

export const bridge = new CaptainBridge();

export function useJamDelta(jamId: JamId | null | undefined): StreamDelta | undefined {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      jamId ? bridge.subscribeDelta(jamId, onStoreChange) : () => undefined,
    [jamId],
  );
  const getSnapshot = useCallback(() => bridge.getJamDelta(jamId), [jamId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useHasJamDelta(jamId: JamId | null | undefined): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      jamId ? bridge.subscribeHasDelta(jamId, onStoreChange) : () => undefined,
    [jamId],
  );
  const getSnapshot = useCallback(() => bridge.hasJamDelta(jamId), [jamId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useJamEvents(jamId: JamId | null | undefined): EventRecord[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      jamId ? bridge.subscribeEvents(jamId, onStoreChange) : () => undefined,
    [jamId],
  );
  const getSnapshot = useCallback(() => bridge.getJamEvents(jamId), [jamId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useJamLatestEventSeq(jamId: JamId | null | undefined): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      jamId ? bridge.subscribeLatestEventSeq(jamId, onStoreChange) : () => undefined,
    [jamId],
  );
  const getSnapshot = useCallback(() => bridge.getJamLatestEventSeq(jamId), [jamId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
