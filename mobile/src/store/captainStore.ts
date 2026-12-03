import { CaptainNative } from "captain-mobile-native";
import { appInfo, batch, platform, setColorScheme, signal } from "nsh";
import { Haptics, isAvailable as mobileFeaturesAvailable } from "nsh/mobile";
import { devicePushToken, notifyNewLiveAsk, syncAppBadge } from "../platform/push";
import type {
  AntigravityModelInfo,
  AppSettings,
  AskAnswer,
  AvatarAssetData,
  CaptainId,
  CaptainMeta,
  CaptainTask,
  ChatAttachment,
  DeliveryMode,
  DeltaStepPayload,
  DirtyStatus,
  DriveFileInfo,
  EventRecord,
  FilePreviewResult,
  HostBrowseResult,
  Jam,
  JamId,
  MergeStrategy,
  PairedDevice,
  PendingAsk,
  PendingQueueItem,
  RemoteStatus,
  RepoDiff,
  RepoInfo,
  RpcContracts,
  RpcMethod,
  RpcParams,
  RpcResult,
  SkillCatalogItem,
  SkillSource,
  StatePatch,
  StateSnapshot,
  TaskPriority,
  TaskStatus,
  ThemePreference,
  WorktreeDiff,
  WorktreeId,
  WorktreeMergeResult,
  WorktreeRecord,
  WorktreeReviewKind,
  WorkspaceFileEntry,
  WorkspaceOption,
} from "../types/protocol";
import {
  type DeltaEventPayload,
  type PairedHostRecord,
  type ParsedPairingInfo,
  RelaySessionClient,
  type RemoteConnectionState,
  pairWithDesktop,
  parsePairingUri,
} from "../transport/relayClient";

export type PairStage =
  | "idle"
  | "parsed"
  | "handshaking"
  | "awaiting_approval"
  | "approved"
  | "error";

export interface PairWorkflowState {
  stage: PairStage;
  rawUri: string;
  parsed?: ParsedPairingInfo;
  sas?: string;
  error?: string;
}

export interface StreamingJamBuffer {
  text: string;
  thinking: string;
  steps: DeltaStepPayload[];
}

export const hosts = signal<PairedHostRecord[]>([]);
export const vaultDeviceId = signal<string>("");
export const vaultProtectorId = signal<string>("");
export const vaultReady = signal<boolean>(false);

export const activeHostId = signal<string | null>(null);
export const connectionState = signal<RemoteConnectionState>("disconnected");
export const connectionMessage = signal<string>("");
export const rttMs = signal<number | null>(null);
export const snapshot = signal<StateSnapshot | null>(null);

export const eventsByJam = signal<Record<string, EventRecord[]>>({});
export const eventsHasMore = signal<Record<string, boolean>>({});
export const streamingByJam = signal<Record<string, StreamingJamBuffer>>({});
export const avatarCache = signal<Record<string, string>>({});
export const remoteStatus = signal<RemoteStatus | null>(null);
export const selectedJamId = signal<string | null>(null);
export const localAppearance = signal<ThemePreference>("system");

export const pairState = signal<PairWorkflowState>({
  stage: "idle",
  rawUri: "",
});

type RpcCaller = <M extends RpcMethod>(
  method: M,
  params?: RpcParams<M>,
  timeoutMs?: number,
) => Promise<RpcResult<M>>;

let activeClient: RelaySessionClient | null = null;
let mockRpcCaller: RpcCaller | null = null;
let pairAbort: AbortController | null = null;
const avatarInFlight = new Set<string>();
let knownLiveAskIds = new Set<string>();

function resolveClientPlatform(): string {
  const os = String(platform.os);
  if (os === "ios" || os === "android") {
    return os;
  }
  return "mobile";
}

function defaultDeviceName(): string {
  const os = String(platform.os);
  if (os === "ios") return "我的 iPhone";
  if (os === "android") return "我的安卓手机";
  return "Whitehole 移动端";
}

export function triggerHaptic(kind: "selection" | "success" | "warning" | "error" | "impact"): void {
  if (!mobileFeaturesAvailable) return;
  try {
    if (kind === "selection") Haptics.selection();
    else if (kind === "impact") Haptics.impact("light");
    else Haptics.notification(kind);
  } catch {
    // 非移动端环境忽略触感调用
  }
}

export function getActiveHost(): PairedHostRecord | null {
  const id = activeHostId();
  if (!id) return null;
  return hosts().find((h) => h.hostId === id) ?? null;
}

export function applyMobileAppearance(next: ThemePreference): void {
  localAppearance.set(next);
  try {
    setColorScheme(next);
  } catch {
    // ignore in unsupported hosts
  }
}

async function callActiveRpc<M extends RpcMethod>(
  method: M,
  params?: RpcParams<M>,
  timeoutMs = 20000,
): Promise<RpcResult<M>> {
  if (mockRpcCaller) {
    return mockRpcCaller(method, params, timeoutMs);
  }
  if (!activeClient || connectionState() !== "connected") {
    throw new Error("当前未连接到电脑端加密会话");
  }
  return activeClient.callRpc<RpcResult<M>>(method, params, timeoutMs);
}

/**
 * 启动时加载 Rust 安全保险库中的本机密钥与多台电脑绑定清单。
 */
export async function initVault(): Promise<void> {
  try {
    const raw = await CaptainNative.loadVault();
    const summary = JSON.parse(raw) as {
      deviceId: string;
      noiseStaticPubB64: string;
      protectorId?: string;
      hosts: PairedHostRecord[];
    };
    batch(() => {
      vaultDeviceId.set(summary.deviceId);
      vaultProtectorId.set(summary.protectorId ?? "");
      hosts.set(summary.hosts ?? []);
      vaultReady.set(true);
    });
  } catch (err) {
    vaultReady.set(true);
    connectionMessage.set(err instanceof Error ? err.message : String(err));
  }
}

export function resetPairingFlow(): void {
  if (pairAbort) {
    pairAbort.abort();
    pairAbort = null;
  }
  pairState.set({
    stage: "idle",
    rawUri: "",
  });
}

export function previewPairingUri(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    pairState.set({
      stage: "error",
      rawUri: raw,
      error: "请先粘贴配对链接或选择包含二维码的图片",
    });
    return false;
  }
  try {
    const parsed = parsePairingUri(trimmed);
    pairState.set({
      stage: "parsed",
      rawUri: trimmed,
      parsed,
    });
    return true;
  } catch (err) {
    pairState.set({
      stage: "error",
      rawUri: raw,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function decodeQrAndPreview(bytes: Uint8Array): Promise<boolean> {
  try {
    const text = CaptainNative.decodeQrBytes(bytes);
    return previewPairingUri(text);
  } catch (err) {
    pairState.set({
      stage: "error",
      rawUri: "",
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export async function startPairingHandshake(customDeviceName?: string): Promise<PairedHostRecord | null> {
  const cur = pairState();
  if (!cur.rawUri || !cur.parsed) {
    return null;
  }

  if (pairAbort) {
    pairAbort.abort();
  }
  const abort = new AbortController();
  pairAbort = abort;

  pairState.set({
    stage: "handshaking",
    rawUri: cur.rawUri,
    parsed: cur.parsed,
  });

  try {
    const record = await pairWithDesktop({
      pairUri: cur.rawUri,
      deviceName: customDeviceName?.trim() || defaultDeviceName(),
      platform: resolveClientPlatform(),
      pushToken: devicePushToken() ?? undefined,
      signal: abort.signal,
      onAwaitingApproval: (info) => {
        pairState.set({
          stage: "awaiting_approval",
          rawUri: cur.rawUri,
          parsed: cur.parsed,
          sas: info.sas,
        });
      },
    });

    const updatedJson = await CaptainNative.savePairedHost(JSON.stringify(record));
    const nextHosts = JSON.parse(updatedJson) as PairedHostRecord[];
    batch(() => {
      hosts.set(nextHosts);
      pairState.set({
        stage: "approved",
        rawUri: "",
        parsed: cur.parsed,
      });
    });
    triggerHaptic("success");
    return record;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pairState.set({
      stage: "error",
      rawUri: cur.rawUri,
      parsed: cur.parsed,
      error: msg,
    });
    triggerHaptic("error");
    return null;
  } finally {
    if (pairAbort === abort) {
      pairAbort = null;
    }
  }
}

function mergeSnapshotById<T>(
  prev: T[],
  upserts: T[] | undefined,
  removedIds: string[] | undefined,
  getId: (item: T) => string,
): T[] {
  let next = [...prev];
  if (removedIds && removedIds.length > 0) {
    const removedSet = new Set(removedIds);
    next = next.filter((item) => !removedSet.has(getId(item)));
  }
  if (upserts && upserts.length > 0) {
    const map = new Map(next.map((item) => [getId(item), item]));
    for (const item of upserts) {
      map.set(getId(item), item);
    }
    next = Array.from(map.values());
  }
  return next;
}

function applyStatePatch(prev: StateSnapshot, patch: StatePatch, latestSeq?: number): StateSnapshot {
  return {
    ...prev,
    latestSeq: latestSeq ?? prev.latestSeq,
    captains: mergeSnapshotById(prev.captains, patch.captains, patch.removedCaptainIds, (c) => c.jamId),
    jams: mergeSnapshotById(prev.jams, patch.jams, patch.removedJamIds, (j) => j.id),
    cards: patch.cards ? mergeSnapshotById(prev.cards, patch.cards, patch.removedJamIds, (c) => c.jamId) : prev.cards,
    tasks: mergeSnapshotById(prev.tasks, patch.tasks, patch.removedTaskIds, (t) => t.id),
    worktrees: mergeSnapshotById(prev.worktrees, patch.worktrees, patch.removedWorktreeIds, (w) => w.id),
    asks: patch.asks ?? prev.asks,
    settings: patch.settings ?? prev.settings,
    runtimeStatus: patch.runtimeStatus ?? prev.runtimeStatus,
    models: patch.models ?? prev.models,
    recentWorkspaces: patch.recentWorkspaces ?? prev.recentWorkspaces,
  };
}

function mergeEventsSorted(existing: EventRecord[], incoming: EventRecord[]): EventRecord[] {
  const bySeq = new Map<number, EventRecord>();
  for (const ev of existing) {
    bySeq.set(ev.seq, ev);
  }
  for (const ev of incoming) {
    bySeq.set(ev.seq, ev);
  }
  return Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
}

function handleIncomingEvent(record: EventRecord): void {
  const jamId = record.jamId;
  if (!jamId) return;

  eventsByJam.update((prev) => ({
    ...prev,
    [jamId]: mergeEventsSorted(prev[jamId] ?? [], [record]),
  }));

  if (record.type === "assistant" || record.type === "error") {
    streamingByJam.update((prev) => {
      if (!prev[jamId]) return prev;
      const next = { ...prev };
      delete next[jamId];
      return next;
    });
  }
}

function handleIncomingDelta(delta: DeltaEventPayload): void {
  streamingByJam.update((prev) => {
    const cur = prev[delta.jamId] ?? { text: "", thinking: "", steps: [] };
    if (delta.stream === "thinking") {
      return {
        ...prev,
        [delta.jamId]: { ...cur, thinking: cur.thinking + delta.text },
      };
    }
    if (delta.stream === "tool" && delta.step) {
      const idx = cur.steps.findIndex((s) => s.stepIndex === delta.step!.stepIndex);
      const nextSteps = [...cur.steps];
      if (idx >= 0) {
        nextSteps[idx] = delta.step;
      } else {
        nextSteps.push(delta.step);
      }
      return {
        ...prev,
        [delta.jamId]: { ...cur, steps: nextSteps },
      };
    }
    return {
      ...prev,
      [delta.jamId]: { ...cur, text: cur.text + delta.text },
    };
  });
}

function prefetchCaptainAvatars(captainsList: CaptainMeta[]): void {
  for (const cap of captainsList) {
    if (cap.avatar && cap.avatar.startsWith("captain-avatar://")) {
      void ensureAvatarDataUrl(cap.avatar);
    }
  }
}

export async function ensureAvatarDataUrl(avatarSpec: string): Promise<string | null> {
  if (!avatarSpec || !avatarSpec.startsWith("captain-avatar://")) {
    return null;
  }
  const existing = avatarCache()[avatarSpec];
  if (existing) return existing;
  if (avatarInFlight.has(avatarSpec)) return null;

  avatarInFlight.add(avatarSpec);
  try {
    const res = (await callActiveRpc("asset.getAvatar", { avatar: avatarSpec })) as AvatarAssetData;
    const dataUrl = `data:${res.mimeType || "image/png"};base64,${res.dataBase64}`;
    avatarCache.update((prev) => ({ ...prev, [avatarSpec]: dataUrl }));
    return dataUrl;
  } catch {
    return null;
  } finally {
    avatarInFlight.delete(avatarSpec);
  }
}

export async function connectToHost(hostId: string): Promise<void> {
  const target = hosts().find((h) => h.hostId === hostId);
  if (!target) {
    return;
  }
  mockRpcCaller = null;
  knownLiveAskIds = new Set<string>();
  syncAppBadge(0);
  if (activeClient) {
    await activeClient.stop();
    activeClient = null;
  }

  batch(() => {
    activeHostId.set(target.hostId);
    snapshot.set(null);
    eventsByJam.set({});
    eventsHasMore.set({});
    streamingByJam.set({});
    remoteStatus.set(null);
    rttMs.set(null);
    connectionMessage.set("");
    connectionState.set("connecting");
  });

  const client = new RelaySessionClient(target, resolveClientPlatform(), {
    getPushToken: () => devicePushToken(),
    onStateChange: (st, detail) => {
      batch(() => {
        connectionState.set(st);
        connectionMessage.set(detail ?? "");
      });
      if (st === "connected") {
        void CaptainNative.touchPairedHost(target.hostId).catch(() => {});
        void fetchRemoteDevices().catch(() => {});
      }
    },
    onRttMs: (ms) => rttMs.set(ms),
    onSnapshot: (snap) => {
      snapshot.set(snap);
      if (snap.eventsByJam && !snap.eventsOmitted) {
        eventsByJam.update((prev) => ({ ...prev, ...snap.eventsByJam }));
      }
      const liveIds = new Set<string>();
      for (const ask of snap.asks ?? []) {
        if (ask.status === "live") liveIds.add(ask.id);
      }
      knownLiveAskIds = liveIds;
      syncAppBadge(liveIds.size);
      prefetchCaptainAvatars(snap.captains ?? []);
    },
    onPatch: (patch, seq) => {
      const current = snapshot();
      if (current) {
        const next = applyStatePatch(current, patch, seq);
        snapshot.set(next);
        if (patch.asks) {
          const nextLive = new Set<string>();
          for (const ask of next.asks ?? []) {
            if (ask.status === "live") {
              nextLive.add(ask.id);
              if (!knownLiveAskIds.has(ask.id)) {
                notifyNewLiveAsk(ask);
              }
            }
          }
          knownLiveAskIds = nextLive;
          syncAppBadge(nextLive.size);
        }
        if (patch.captains) {
          prefetchCaptainAvatars(patch.captains);
        }
      }
    },
    onEvent: handleIncomingEvent,
    onDelta: handleIncomingDelta,
    onRemoteState: (remote) => remoteStatus.set(remote),
    onResyncRequired: () => {
      void refreshSnapshot().then(() => {
        const jam = selectedJamId();
        if (jam) {
          return loadJamEvents(jam);
        }
        return undefined;
      }).catch(() => {});
    },
  });

  activeClient = client;
  client.start();
}

export function handleAppForegroundOrNetworkResume(): void {
  activeClient?.reconnectNow();
}

export async function disconnectCurrentHost(): Promise<void> {
  mockRpcCaller = null;
  knownLiveAskIds = new Set<string>();
  syncAppBadge(0);
  if (activeClient) {
    const client = activeClient;
    activeClient = null;
    await client.stop();
  }
  batch(() => {
    activeHostId.set(null);
    selectedJamId.set(null);
    connectionState.set("disconnected");
    connectionMessage.set("");
    rttMs.set(null);
    snapshot.set(null);
    eventsByJam.set({});
    eventsHasMore.set({});
    streamingByJam.set({});
    remoteStatus.set(null);
  });
}

export async function refreshSnapshot(): Promise<void> {
  const fresh = await callActiveRpc("state.snapshot", { omitEvents: true });
  snapshot.set(fresh);
  activeClient?.updateLastSeq(fresh.latestSeq ?? 0);
  prefetchCaptainAvatars(fresh.captains ?? []);
}

export async function sendPingNow(): Promise<void> {
  if (!activeClient || connectionState() !== "connected") {
    return;
  }
  await activeClient.sendEncryptedText(JSON.stringify({ type: "ping", ts: Date.now() }));
}

export async function unpairHost(hostId: string): Promise<void> {
  const host = hosts().find((h) => h.hostId === hostId);
  if (host && activeHostId() === hostId && connectionState() === "connected") {
    await callActiveRpc("remote.revokeDevice", { deviceId: host.deviceId }).catch(() => {});
  }
  if (activeHostId() === hostId) {
    await disconnectCurrentHost();
  }
  const updatedJson = await CaptainNative.removePairedHost(hostId);
  hosts.set(JSON.parse(updatedJson) as PairedHostRecord[]);
}

// ---------------------------------------------------------------------------
// 按需聊天记录与全量 E2EE 业务 RPC Actions
// ---------------------------------------------------------------------------

export async function loadJamEvents(jamId: JamId, beforeSeq?: number): Promise<EventRecord[]> {
  const res = await callActiveRpc("chat.events", {
    jamId,
    limit: 80,
    ...(beforeSeq !== undefined ? { beforeSeq } : {}),
  });
  eventsByJam.update((prev) => ({
    ...prev,
    [jamId]: mergeEventsSorted(prev[jamId] ?? [], res.events ?? []),
  }));
  eventsHasMore.update((prev) => ({
    ...prev,
    [jamId]: Boolean(res.hasMore),
  }));
  if (beforeSeq === undefined) {
    void callActiveRpc("chat.markRead", { jamId }).catch(() => {});
  }
  return res.events ?? [];
}

export async function sendChatMessage(params: {
  jamId: JamId;
  text: string;
  delivery?: DeliveryMode;
  attachments?: ChatAttachment[];
}) {
  triggerHaptic("impact");
  return callActiveRpc("chat.send", params);
}

export async function stopChat(jamId: JamId) {
  triggerHaptic("warning");
  return callActiveRpc("chat.stop", { jamId });
}

export async function compactChat(jamId: JamId) {
  return callActiveRpc("chat.compact", { jamId });
}

export async function setChatConfig(
  jamId: JamId,
  configId: "model" | "thought_level" | "mode" | string,
  value: string,
) {
  triggerHaptic("selection");
  return callActiveRpc("chat.setConfig", { jamId, configId, value });
}

export async function setChatWorkspace(jamId: JamId, workspacePath: string, additionalDirs?: string[]) {
  return callActiveRpc("chat.setWorkspace", { jamId, workspacePath, additionalDirs });
}

export async function listChatQueue(jamId: JamId): Promise<PendingQueueItem[]> {
  const res = await callActiveRpc("chat.queue.list", { jamId });
  return res.items ?? [];
}

export async function cancelChatQueueItem(jamId: JamId, itemId: string) {
  return callActiveRpc("chat.queue.cancel", { jamId, itemId });
}

export async function promoteChatQueueItem(jamId: JamId, itemId: string) {
  return callActiveRpc("chat.queue.promoteInterrupt", { jamId, itemId });
}

export async function createCaptain(params: RpcContracts["captain.create"]["params"]) {
  triggerHaptic("success");
  const res = await callActiveRpc("captain.create", params);
  await refreshSnapshot();
  return res;
}

export async function updateCaptain(params: RpcContracts["captain.update"]["params"]) {
  const res = await callActiveRpc("captain.update", params);
  await refreshSnapshot();
  return res;
}

export async function resetCaptainContext(captainId: CaptainId) {
  const res = await callActiveRpc("captain.resetContext", { captainId });
  eventsByJam.update((prev) => {
    const next = { ...prev };
    delete next[captainId];
    return next;
  });
  return res;
}

export async function deleteCaptain(captainId: CaptainId) {
  const res = await callActiveRpc("captain.delete", { captainId });
  await refreshSnapshot();
  return res;
}

export async function createSession(params?: RpcContracts["session.create"]["params"]) {
  triggerHaptic("success");
  const res = await callActiveRpc("session.create", params);
  await refreshSnapshot();
  return res;
}

export async function promoteSessionToCaptain(params: RpcContracts["session.promoteToCaptain"]["params"]) {
  const res = await callActiveRpc("session.promoteToCaptain", params);
  await refreshSnapshot();
  return res;
}

export async function archiveSession(sessionId: JamId) {
  const res = await callActiveRpc("session.archive", { sessionId });
  await refreshSnapshot();
  return res;
}

export async function deleteSession(sessionId: JamId, force = false) {
  const res = await callActiveRpc("session.delete", { sessionId, force });
  await refreshSnapshot();
  return res;
}

export async function dispatchCrew(params: RpcContracts["crew.dispatch"]["params"]) {
  triggerHaptic("success");
  const res = await callActiveRpc("crew.dispatch", params);
  await refreshSnapshot();
  return res;
}

export async function archiveCrew(jamId: JamId, discardWorktree = false) {
  const res = await callActiveRpc("crew.archive", { jamId, discardWorktree });
  await refreshSnapshot();
  return res;
}

export async function deleteCrew(jamId: JamId, force = false) {
  const res = await callActiveRpc("crew.delete", { jamId, force });
  await refreshSnapshot();
  return res;
}

export async function respondAsk(askId: string, answer: AskAnswer) {
  triggerHaptic(answer.decision === "deny" ? "warning" : "success");
  const res = await callActiveRpc("ask.respond", { askId, answer });
  await refreshSnapshot();
  return res;
}

export async function dismissAsk(askId: string, reason?: string) {
  triggerHaptic("warning");
  const res = await callActiveRpc("ask.dismiss", { askId, reason });
  await refreshSnapshot();
  return res;
}

export async function createTask(params: {
  captainId: CaptainId;
  title: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
}) {
  triggerHaptic("success");
  const res = await callActiveRpc("task.create", params);
  await refreshSnapshot();
  return res;
}

export async function updateTask(params: {
  taskId: string;
  title?: string;
  description?: string;
  status?: TaskStatus;
  priority?: TaskPriority;
}) {
  triggerHaptic("selection");
  const res = await callActiveRpc("task.update", params);
  await refreshSnapshot();
  return res;
}

export async function commentTask(taskId: string, body: string) {
  const res = await callActiveRpc("task.comment", {
    taskId,
    body,
    authorType: "user",
    authorName: getActiveHost()?.deviceName ?? "移动端用户",
  });
  await refreshSnapshot();
  return res;
}

export async function deleteTask(taskId: string) {
  const res = await callActiveRpc("task.delete", { taskId });
  await refreshSnapshot();
  return res;
}

export async function getGitInfo(params: { path?: string; jamId?: JamId }): Promise<RepoInfo> {
  return callActiveRpc("git.info", params);
}

export async function getGitDiff(params: {
  path?: string;
  jamId?: JamId;
  worktreeId?: WorktreeId;
  ignoreWhitespace?: boolean;
}): Promise<RepoDiff | WorktreeDiff> {
  return callActiveRpc("git.diff", params);
}

export async function checkWorktreeDirty(params: {
  worktreeId?: WorktreeId;
  jamId?: JamId;
  path?: string;
}): Promise<DirtyStatus> {
  return callActiveRpc("worktree.checkDirty", params);
}

export async function reviewWorktree(worktreeId: WorktreeId, reviewKind: WorktreeReviewKind) {
  triggerHaptic("impact");
  const res = await callActiveRpc("worktree.review", { worktreeId, reviewKind });
  await refreshSnapshot();
  return res;
}

export async function mergeWorktree(
  worktreeId: WorktreeId,
  strategy: MergeStrategy = "squash",
  forceBypassReview = false,
): Promise<WorktreeMergeResult> {
  triggerHaptic("success");
  const res = await callActiveRpc("worktree.merge", {
    worktreeId,
    strategy,
    archiveCrew: true,
    settleThread: true,
    forceBypassReview,
  });
  await refreshSnapshot();
  return res;
}

export async function rebaseWorktree(worktreeId: WorktreeId, instructions?: string) {
  const res = await callActiveRpc("worktree.rebase", { worktreeId, instructions });
  await refreshSnapshot();
  return res;
}

export async function discardWorktree(worktreeId: WorktreeId) {
  triggerHaptic("warning");
  const res = await callActiveRpc("worktree.discard", {
    worktreeId,
    archiveCrew: true,
    settleThread: true,
  });
  await refreshSnapshot();
  return res;
}

export async function listWorkspaceFiles(params: {
  path?: string;
  jamId?: JamId;
  query?: string;
  limit?: number;
}): Promise<{ root: string; files: WorkspaceFileEntry[] }> {
  return callActiveRpc("workspace.listFiles", params);
}

export async function readFilePreview(path: string, maxBytes = 128 * 1024): Promise<FilePreviewResult> {
  return callActiveRpc("desktop.readFilePreview", { path, maxBytes });
}

export async function listDriveFiles(captainId: CaptainId): Promise<{ files: DriveFileInfo[]; driveDir?: string }> {
  return callActiveRpc("drive.list", { captainId });
}

export async function readDriveFile(captainId: CaptainId, path: string): Promise<string> {
  const res = await callActiveRpc("drive.read", { captainId, path });
  return res.content;
}

export async function writeDriveFile(captainId: CaptainId, path: string, content: string) {
  return callActiveRpc("drive.write", { captainId, path, content });
}

export async function listSkills(captainId?: CaptainId): Promise<SkillCatalogItem[]> {
  const res = await callActiveRpc("skills.list", captainId ? { captainId } : undefined);
  return res.skills ?? [];
}

export async function readSkill(source: SkillSource, name: string, captainId?: CaptainId): Promise<string> {
  const res = await callActiveRpc("skills.read", { source, name, captainId });
  return res.content;
}

export async function browseHostDir(path?: string): Promise<HostBrowseResult> {
  return callActiveRpc("host.browseDir", path ? { path } : {});
}

export async function updateAppSettings(settingsPatch: Partial<AppSettings>): Promise<AppSettings> {
  triggerHaptic("selection");
  const res = await callActiveRpc("settings.update", { settings: settingsPatch });
  snapshot.update((prev) => (prev ? { ...prev, settings: res } : prev));
  return res;
}

export async function probeRuntime(refresh = true): Promise<AntigravityModelInfo[]> {
  const res = await callActiveRpc("runtime.probe", { refresh, fullAcp: false });
  snapshot.update((prev) =>
    prev
      ? {
          ...prev,
          runtimeStatus: res.runtimeStatus,
          models: res.models,
        }
      : prev,
  );
  return res.models ?? [];
}

export async function fetchRemoteDevices(): Promise<{ devices: PairedDevice[]; onlineDeviceIds: string[] }> {
  const res = await callActiveRpc("remote.listDevices", {});
  remoteStatus.update((prev) => {
    if (prev) {
      return {
        ...prev,
        devices: res.devices,
        onlineDeviceIds: res.onlineDeviceIds,
      };
    }
    const host = getActiveHost();
    return {
      enabled: true,
      relayUrl: host?.relayUrl ?? "",
      hostId: host?.hostId ?? "",
      hostName: host?.hostName ?? "",
      hostNoisePubB64: host?.hostNoisePubB64 ?? "",
      closeToTray: false,
      keepAwakeWhileActive: false,
      relayState: connectionState(),
      activeConnections: res.onlineDeviceIds.length,
      devices: res.devices,
      onlineDeviceIds: res.onlineDeviceIds,
    };
  });
  return res;
}

export async function revokeRemoteDevice(deviceId: string) {
  triggerHaptic("warning");
  const res = await callActiveRpc("remote.revokeDevice", { deviceId });
  await fetchRemoteDevices().catch(() => {});
  return res;
}

// ---------------------------------------------------------------------------
// 选择器与开发测试辅助
// ---------------------------------------------------------------------------

export function getCaptainsList(): CaptainMeta[] {
  return snapshot()?.captains ?? [];
}

export function getJamsList(): Jam[] {
  return snapshot()?.jams ?? [];
}

export function getWorkspacesList(): WorkspaceOption[] {
  return snapshot()?.recentWorkspaces ?? [];
}

export function getLiveAsksList(): PendingAsk[] {
  return (snapshot()?.asks ?? []).filter((a) => a.status === "live");
}

export function getTasksList(): CaptainTask[] {
  return snapshot()?.tasks ?? [];
}

export function getWorktreesList(): WorktreeRecord[] {
  return snapshot()?.worktrees ?? [];
}

/**
 * 仅用于开发环境与无头 UI 自动化测试（`appInfo().development === true`）的快照注入器。
 */
export function hydrateMockSessionForTest(params: {
  host: PairedHostRecord;
  snapshot: StateSnapshot;
  eventsByJam?: Record<string, EventRecord[]>;
  remoteStatus?: RemoteStatus;
  protectorId?: string;
  rpcHandler?: RpcCaller;
}): void {
  if (!appInfo().development) {
    throw new Error("hydrateMockSessionForTest 仅允许在开发或测试构建中调用");
  }
  mockRpcCaller = params.rpcHandler ?? null;
  batch(() => {
    hosts.update((prev) => {
      const rest = prev.filter((h) => h.hostId !== params.host.hostId);
      return [params.host, ...rest];
    });
    activeHostId.set(params.host.hostId);
    vaultProtectorId.set(params.protectorId ?? "windows-dpapi");
    connectionState.set("connected");
    connectionMessage.set("");
    rttMs.set(18);
    snapshot.set(params.snapshot);
    eventsByJam.set(params.eventsByJam ?? {});
    remoteStatus.set(params.remoteStatus ?? null);
  });
}
