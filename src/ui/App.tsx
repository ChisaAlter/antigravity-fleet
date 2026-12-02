import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  DEFAULT_THEME,
  mergeModelsWithCustom,
  type AcpThoughtLevel,
  type AppSettings,
  type CaptainId,
  type CaptainMeta,
  type InterruptedNotice,
  type Jam,
  type JamId,
  type ShortcutAction,
  type SidebarViewMode as SidebarLayoutMode,
  type SidebarViewPrefs,
  type TaskId,
  type ThemePreference,
  type ThreadCard,
  type WorktreeRecord,
} from '../shared/protocol';
import { bridge, useJamEvents, type BridgeStoreState } from './bridge';
import { APP_SHORTCUTS, findMatchingAppShortcut, matchesShortcutCombo } from './shortcuts';
import { type BridgeTab } from './components/BridgePanel';
import { CaptainWorkspace } from './components/CaptainWorkspace';
import { CommandPalette } from './components/CommandPalette';
import { EditCaptainModal } from './components/EditCaptainModal';
import type { GenUiHostAction } from './components/GenerativeUI';
import {
  IconAlertTriangle,
  IconAntigravityHelm,
  IconBrandBadge,
  IconCheck,
  IconChevLeft,
  IconChevRight,
  IconClose,
  IconCopy,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconThread,
} from './components/Icons';
import { ImageLightbox } from './components/ImageLightbox';
import { Modals, type ModalState } from './components/Modals';
import { NeedsYouInbox } from './components/NeedsYouInbox';
import { SessionWorkspace } from './components/SessionWorkspace';
import { SettingsView } from './components/SettingsView';
import { Sidebar, type SidebarViewMode } from './components/Sidebar';
import { ToastProvider, useToast } from './components/Toast';
import { formatAltShortcut, formatShortcut, isMacOS } from './platform';

function looksLikeFolderPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('\\') || trimmed.endsWith('/')) return true;
  if (/^[A-Za-z]:$/.test(trimmed)) return true;
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop() || '';
  return base.length > 0 && !/\.[A-Za-z0-9]{1,8}$/.test(base);
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

function copyCommandText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => false);
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Promise.resolve(ok);
  } catch {
    return Promise.resolve(false);
  }
}

const PINNED_CREW_TABS_STORAGE_KEY = 'agy-captain-pinned-crew-tabs-v1';
const PINNED_SESSION_TABS_STORAGE_KEY = 'agy-captain-pinned-session-tabs-v1';
const SIDEBAR_PREFS_STORAGE_KEY = 'agy-captain-sidebar-prefs-v1';
const MAX_NAV_HISTORY = 50;

function sanitizeSidebarPrefs(raw: unknown): SidebarViewPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: SidebarViewPrefs = {};
  if (rec.mode === 'list' || rec.mode === 'grid' || rec.mode === 'rail') {
    out.mode = rec.mode;
  }
  if (rec.density === 'comfortable' || rec.density === 'compact') {
    out.density = rec.density;
  }
  if (
    rec.sortBy === 'manual' ||
    rec.sortBy === 'recent' ||
    rec.sortBy === 'status' ||
    rec.sortBy === 'name'
  ) {
    out.sortBy = rec.sortBy;
  }
  if (rec.groupBy === 'none' || rec.groupBy === 'workspace' || rec.groupBy === 'status') {
    out.groupBy = rec.groupBy;
  }
  if (typeof rec.widthPx === 'number' && Number.isFinite(rec.widthPx) && rec.widthPx > 0) {
    out.widthPx = Math.min(380, Math.max(196, Math.round(rec.widthPx)));
  }
  if (Array.isArray(rec.collapsedCaptainIds)) {
    out.collapsedCaptainIds = rec.collapsedCaptainIds.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    );
  }
  if (typeof rec.archivedOpen === 'boolean') {
    out.archivedOpen = rec.archivedOpen;
  }
  return out;
}

function canonicalSidebarPrefsKey(prefs?: SidebarViewPrefs | null): string {
  if (!prefs) return '';
  return JSON.stringify({
    mode: prefs.mode ?? null,
    density: prefs.density ?? null,
    sortBy: prefs.sortBy ?? null,
    groupBy: prefs.groupBy ?? null,
    widthPx:
      typeof prefs.widthPx === 'number' && Number.isFinite(prefs.widthPx) ? prefs.widthPx : null,
    collapsedCaptainIds: Array.isArray(prefs.collapsedCaptainIds)
      ? prefs.collapsedCaptainIds
      : null,
    archivedOpen: typeof prefs.archivedOpen === 'boolean' ? prefs.archivedOpen : null,
  });
}

function loadLocalSidebarPrefs(): SidebarViewPrefs {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeSidebarPrefs(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

function saveLocalSidebarPrefs(prefs: SidebarViewPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

interface NavHistoryEntry {
  viewMode: SidebarViewMode;
  captainId: CaptainId | null;
  sessionId: JamId | null;
  jamId: JamId | null;
}

interface NavHistoryState {
  entries: NavHistoryEntry[];
  cursor: number;
}

function isSameNavEntry(a: NavHistoryEntry, b: NavHistoryEntry): boolean {
  return (
    a.viewMode === b.viewMode &&
    a.captainId === b.captainId &&
    a.sessionId === b.sessionId &&
    a.jamId === b.jamId
  );
}

function loadPinnedCrewTabs(): Record<CaptainId, JamId[]> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(PINNED_CREW_TABS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<CaptainId, JamId[]> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v)) {
        out[k] = v.filter((item): item is JamId => typeof item === 'string' && item.trim().length > 0);
      }
    }
    return out;
  } catch {
    return {};
  }
}

function loadPinnedSessionTabs(): JamId[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(PINNED_SESSION_TABS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<JamId>();
    const out: JamId[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim().length > 0 && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

const AppInner: React.FC = () => {
  const toast = useToast();
  const [store, setStore] = useState<BridgeStoreState>(() => bridge.getState());
  const [reconnectRemainingSec, setReconnectRemainingSec] = useState<number | null>(null);
  const [pinnedCrewTabsByCaptain, setPinnedCrewTabsByCaptain] = useState<
    Record<CaptainId, JamId[]>
  >(() => loadPinnedCrewTabs());
  const [pinnedSessionTabIds, setPinnedSessionTabIds] = useState<JamId[]>(() =>
    loadPinnedSessionTabs(),
  );
  const [localSidebarPrefs, setLocalSidebarPrefs] = useState<SidebarViewPrefs>(() =>
    loadLocalSidebarPrefs(),
  );
  const [sidebarFullyHidden, setSidebarFullyHidden] = useState(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth > 900 : true,
  );
  const [bridgeOpen, setBridgeOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 1280 : true,
  );
  const [bridgeTab, setBridgeTab] = useState<BridgeTab>('overview');
  const [rightPaneModeByCaptain, setRightPaneModeByCaptain] = useState<
    Record<CaptainId, 'crew' | 'bridge'>
  >({});
  const [splitCrewIdByCaptain, setSplitCrewIdByCaptain] = useState<
    Record<CaptainId, JamId | null>
  >({});
  const [splitCrewSubViewByCaptain, setSplitCrewSubViewByCaptain] = useState<
    Record<CaptainId, 'chat' | 'diff'>
  >({});
  const [viewMode, setViewMode] = useState<SidebarViewMode>('captain');
  const [activeCaptainId, setActiveCaptainId] = useState<CaptainId | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<JamId | null>(null);
  const [activeJamId, setActiveJamId] = useState<JamId | null>(null);
  const [pendingSessionJam, setPendingSessionJam] = useState<Jam | null>(null);
  const [navState, setNavState] = useState<NavHistoryState>({ entries: [], cursor: -1 });
  const [subView, setSubView] = useState<'chat' | 'diff'>('chat');
  const [modal, setModal] = useState<ModalState>(null);
  const [editingCaptainId, setEditingCaptainId] = useState<CaptainId | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    alt?: string;
    localPath?: string;
  } | null>(null);
  const [onboardingWorkspacePath, setOnboardingWorkspacePath] = useState<string>('');
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [pendingDroppedFolder, setPendingDroppedFolder] = useState<string | null>(null);
  const [bindingFolder, setBindingFolder] = useState(false);
  const [dismissedRuntimeKey, setDismissedRuntimeKey] = useState<string | null>(null);
  const [copiedLoginCmd, setCopiedLoginCmd] = useState(false);
  const [probingRuntime, setProbingRuntime] = useState(false);
  const [clearingInterrupted, setClearingInterrupted] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [pendingSettingsLeave, setPendingSettingsLeave] = useState<(() => void) | null>(null);
  const initializedRef = useRef(false);
  const latestSidebarPrefsRef = useRef<SidebarViewPrefs>(localSidebarPrefs);
  const sidebarPrefsSeqRef = useRef(0);
  const inFlightSidebarPrefsRef = useRef(0);
  const sidebarPrefsWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastServerSidebarPrefsKeyRef = useRef<string | null>(null);
  const lastExpandedSidebarModeRef = useRef<'list' | 'grid'>('list');
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const settingsDirtyRef = useRef(settingsDirty);
  settingsDirtyRef.current = settingsDirty;
  const pendingCreatedCaptainIdRef = useRef<CaptainId | null>(null);
  const seenCrewIdsByCaptainRef = useRef<Record<CaptainId, Set<JamId>>>({});
  const lastShortcutTsRef = useRef<number>(0);
  const prevViewportWidthRef = useRef<number>(viewportWidth);

  useEffect(() => {
    if (!settingsDirty || viewMode !== 'settings') {
      setPendingSettingsLeave(null);
    }
  }, [settingsDirty, viewMode]);

  const guardLeaveSettings = useCallback((action: () => void) => {
    if (viewModeRef.current === 'settings' && settingsDirtyRef.current) {
      setPendingSettingsLeave(() => action);
      return;
    }
    action();
  }, []);

  const isNarrowViewport = viewportWidth <= 900;

  useEffect(() => {
    const handleResize = () => {
      const nextWidth = window.innerWidth;
      const prevWidth = prevViewportWidthRef.current;
      prevViewportWidthRef.current = nextWidth;
      setViewportWidth(nextWidth);
      if (prevWidth >= 1040 && nextWidth < 1040) {
        setBridgeOpen(false);
      }
      if (prevWidth > 900 && nextWidth <= 900) {
        setSidebarOpen(false);
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const closeSidebarIfNarrow = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, []);

  useEffect(() => {
    const unsub = bridge.subscribe(() => {
      setStore(bridge.getState());
    });
    void bridge.init();
    return unsub;
  }, []);

  useEffect(() => {
    if (store.status !== 'reconnecting' || !store.nextReconnectAt || !store.isOnline) {
      setReconnectRemainingSec(null);
      return;
    }
    const updateRemaining = () => {
      const diffMs = (store.nextReconnectAt ?? 0) - Date.now();
      setReconnectRemainingSec(Math.max(0, Math.ceil(diffMs / 1000)));
    };
    updateRemaining();
    const timer = window.setInterval(updateRemaining, 250);
    return () => window.clearInterval(timer);
  }, [store.status, store.nextReconnectAt, store.isOnline]);

  const snapshot = store.snapshot;
  const captains = snapshot?.captains ?? [];
  const jams = snapshot?.jams ?? [];
  const cards = snapshot?.cards ?? [];
  const tasks = snapshot?.tasks ?? [];
  const asks = snapshot?.asks ?? [];
  const worktrees = snapshot?.worktrees ?? [];
  const settings = snapshot?.settings ?? null;
  const runtimeStatus = snapshot?.runtimeStatus ?? null;
  const officialModels = snapshot?.models?.length ? snapshot.models : ANTIGRAVITY_MODELS;
  const allModels = useMemo(
    () => mergeModelsWithCustom(officialModels, settings?.customModels),
    [officialModels, settings?.customModels],
  );
  const recentWorkspaces = snapshot?.recentWorkspaces ?? [];
  const interruptedNotices: InterruptedNotice[] = snapshot?.interruptedNotices ?? [];
  const themePreference: ThemePreference = settings?.themePreference ?? DEFAULT_THEME;

  // Dual-write sidebarPrefs (controlled localSidebarPrefs + serialized RPC & stale StatePatch guard)
  useEffect(() => {
    const incomingRaw = settings?.sidebarPrefs;
    if (!incomingRaw) return;
    const incoming = sanitizeSidebarPrefs(incomingRaw);
    const incomingKey = canonicalSidebarPrefsKey(incoming);
    if (incomingKey === lastServerSidebarPrefsKeyRef.current) {
      return;
    }
    lastServerSidebarPrefsKeyRef.current = incomingKey;
    if (inFlightSidebarPrefsRef.current > 0) {
      return;
    }
    if (Object.keys(incoming).length === 0) {
      return;
    }
    const merged: SidebarViewPrefs = { ...latestSidebarPrefsRef.current, ...incoming };
    if (
      canonicalSidebarPrefsKey(merged) ===
      canonicalSidebarPrefsKey(latestSidebarPrefsRef.current)
    ) {
      return;
    }
    latestSidebarPrefsRef.current = merged;
    saveLocalSidebarPrefs(merged);
    setLocalSidebarPrefs(merged);
  }, [settings?.sidebarPrefs]);

  const sidebarPrefs = localSidebarPrefs;

  useEffect(() => {
    if (sidebarPrefs.mode === 'list' || sidebarPrefs.mode === 'grid') {
      lastExpandedSidebarModeRef.current = sidebarPrefs.mode;
    }
  }, [sidebarPrefs.mode]);

  const sidebarCollapsed = !sidebarOpen || sidebarPrefs.mode === 'rail';
  const effectiveSidebarWidth =
    isNarrowViewport || sidebarFullyHidden
      ? 0
      : sidebarCollapsed
        ? 60
        : Math.min(380, Math.max(196, sidebarPrefs.widthPx ?? 244));
  const canSplitSideBySide =
    viewportWidth >= 1040 && viewportWidth - effectiveSidebarWidth >= 700;
  const isCompactBridgeViewport = !canSplitSideBySide;

  const handleSidebarPrefsChange = useCallback((patch: Partial<SidebarViewPrefs>) => {
    if (patch.mode && patch.mode !== 'rail') {
      setSidebarFullyHidden(false);
      setSidebarOpen(true);
    }
    const next: SidebarViewPrefs = { ...latestSidebarPrefsRef.current, ...patch };
    latestSidebarPrefsRef.current = next;
    const seq = ++sidebarPrefsSeqRef.current;
    inFlightSidebarPrefsRef.current += 1;
    setLocalSidebarPrefs(next);
    saveLocalSidebarPrefs(next);

    sidebarPrefsWriteQueueRef.current = sidebarPrefsWriteQueueRef.current
      .then(async () => {
        if (seq !== sidebarPrefsSeqRef.current) {
          return;
        }
        const payload = latestSidebarPrefsRef.current;
        try {
          const updated = await bridge.updateSettings({ sidebarPrefs: payload });
          if (seq === sidebarPrefsSeqRef.current && updated?.sidebarPrefs) {
            lastServerSidebarPrefsKeyRef.current = canonicalSidebarPrefsKey(
              sanitizeSidebarPrefs(updated.sidebarPrefs),
            );
          }
        } catch {
          // Keep optimistic local preference persisted in localStorage
        }
      })
      .finally(() => {
        inFlightSidebarPrefsRef.current = Math.max(0, inFlightSidebarPrefsRef.current - 1);
      });
  }, []);

  const handleToggleSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setSidebarFullyHidden(false);
      setSidebarOpen((v) => !v);
      return;
    }
    if (sidebarFullyHidden) {
      setSidebarFullyHidden(false);
      setSidebarOpen(true);
      if (sidebarPrefs.mode === 'rail') {
        handleSidebarPrefsChange({ mode: lastExpandedSidebarModeRef.current });
      }
      return;
    }
    if (sidebarOpen && sidebarPrefs.mode !== 'rail') {
      setSidebarOpen(false);
      return;
    }
    setSidebarOpen(true);
    if (sidebarPrefs.mode === 'rail') {
      handleSidebarPrefsChange({ mode: lastExpandedSidebarModeRef.current });
    }
  }, [
    handleSidebarPrefsChange,
    isNarrowViewport,
    sidebarFullyHidden,
    sidebarOpen,
    sidebarPrefs.mode,
  ]);

  const handleToggleSidebarHidden = useCallback(() => {
    setSidebarFullyHidden((prev) => {
      const next = !prev;
      if (!next) {
        setSidebarOpen(true);
        toast.info('已恢复左侧栏显示');
      } else {
        toast.info('已彻底隐藏左侧栏，按 Ctrl+B 或通过 Ctrl+K 可随时恢复');
      }
      return next;
    });
  }, [toast]);

  const handleSetSidebarViewMode = useCallback(
    (mode: SidebarLayoutMode) => {
      handleSidebarPrefsChange({ mode });
      const label = mode === 'grid' ? '图标网格' : mode === 'rail' ? '图标轨' : '列表';
      toast.success(`侧栏已切换为「${label}」视图`);
    },
    [handleSidebarPrefsChange, toast],
  );

  const handleSetDefaultModel = useCallback(
    async (modelId: string, thoughtLevel?: AcpThoughtLevel) => {
      try {
        const patch: Partial<AppSettings> = thoughtLevel
          ? { defaultModel: modelId, defaultThoughtLevel: thoughtLevel }
          : { defaultModel: modelId };
        await bridge.updateSettings(patch);
        toast.success(
          `已切换默认模型为 ${modelId}${thoughtLevel ? ` (${thoughtLevel})` : ''}`,
        );
      } catch (err) {
        toast.error(`切换默认模型失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [toast],
  );

  const jamsById = useMemo(() => new Map<JamId, Jam>(jams.map((j) => [j.id, j])), [jams]);
  const captainsById = useMemo(
    () => new Map<CaptainId, CaptainMeta>(captains.map((c) => [c.jamId, c])),
    [captains],
  );
  const cardsByJamId = useMemo(
    () => new Map<JamId, ThreadCard>(cards.map((c) => [c.jamId, c])),
    [cards],
  );

  const allSessions = useMemo(() => {
    const list = jams
      .filter((j) => j.role === 'session')
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    if (pendingSessionJam && !list.some((j) => j.id === pendingSessionJam.id)) {
      return [pendingSessionJam, ...list];
    }
    return list;
  }, [jams, pendingSessionJam]);

  const liveAskCount = useMemo(
    () => asks.filter((a) => a.status === 'live').length,
    [asks],
  );

  // Clear pending session / captain placeholders once reflected in store snapshot
  useEffect(() => {
    if (pendingSessionJam && jamsById.has(pendingSessionJam.id)) {
      setPendingSessionJam(null);
    }
    if (
      pendingCreatedCaptainIdRef.current &&
      captainsById.has(pendingCreatedCaptainIdRef.current)
    ) {
      pendingCreatedCaptainIdRef.current = null;
    }
  }, [jamsById, captainsById, pendingSessionJam]);

  const pushNavHistory = useCallback((entry: NavHistoryEntry) => {
    setNavState((prev) => {
      const current = prev.cursor >= 0 ? prev.entries[prev.cursor] : null;
      if (current && isSameNavEntry(current, entry)) return prev;
      const base = prev.cursor >= 0 ? prev.entries.slice(0, prev.cursor + 1) : [];
      const nextEntries = [...base, entry].slice(-MAX_NAV_HISTORY);
      return {
        entries: nextEntries,
        cursor: nextEntries.length - 1,
      };
    });
  }, []);

  const isNavEntryValid = useCallback(
    (entry: NavHistoryEntry): boolean => {
      if (entry.viewMode === 'needs_you' || entry.viewMode === 'settings') return true;
      if (entry.viewMode === 'session') {
        if (!entry.sessionId) return false;
        const j = jamsById.get(entry.sessionId);
        if (j && j.role === 'session') return true;
        return Boolean(pendingSessionJam && pendingSessionJam.id === entry.sessionId);
      }
      if (!entry.captainId) return false;
      return captainsById.has(entry.captainId) && jamsById.has(entry.captainId);
    },
    [captainsById, jamsById, pendingSessionJam],
  );

  const currentNavEntry = useMemo<NavHistoryEntry>(
    () => ({
      viewMode,
      captainId: activeCaptainId,
      sessionId: activeSessionId,
      jamId: activeJamId,
    }),
    [viewMode, activeCaptainId, activeSessionId, activeJamId],
  );

  const prevValidNavIndex = useMemo(() => {
    for (let i = navState.cursor - 1; i >= 0; i -= 1) {
      const entry = navState.entries[i];
      if (entry && isNavEntryValid(entry) && !isSameNavEntry(entry, currentNavEntry)) {
        return i;
      }
    }
    return -1;
  }, [navState, isNavEntryValid, currentNavEntry]);

  const nextValidNavIndex = useMemo(() => {
    for (let i = navState.cursor + 1; i < navState.entries.length; i += 1) {
      const entry = navState.entries[i];
      if (entry && isNavEntryValid(entry) && !isSameNavEntry(entry, currentNavEntry)) {
        return i;
      }
    }
    return -1;
  }, [navState, isNavEntryValid, currentNavEntry]);

  const canNavBack = prevValidNavIndex >= 0;
  const canNavForward = nextValidNavIndex >= 0;

  const applyNavHistoryAt = useCallback(
    (targetIdx: number) => {
      const entry = navState.entries[targetIdx];
      if (!entry || !isNavEntryValid(entry)) return;
      closeSidebarIfNarrow();
      setNavState((prev) => ({ ...prev, cursor: targetIdx }));
      setViewMode(entry.viewMode);
      if (entry.viewMode === 'captain' && entry.captainId) {
        const resolvedJamId =
          entry.jamId && jamsById.has(entry.jamId) ? entry.jamId : entry.captainId;
        setActiveCaptainId(entry.captainId);
        setActiveJamId(resolvedJamId);
        setSubView('chat');
      } else if (entry.viewMode === 'session' && entry.sessionId) {
        setActiveSessionId(entry.sessionId);
        setActiveJamId(entry.sessionId);
        setSubView('chat');
      }
    },
    [navState.entries, isNavEntryValid, closeSidebarIfNarrow, jamsById],
  );

  const handleNavBack = useCallback(() => {
    if (prevValidNavIndex >= 0) {
      guardLeaveSettings(() => applyNavHistoryAt(prevValidNavIndex));
    }
  }, [prevValidNavIndex, applyNavHistoryAt, guardLeaveSettings]);

  const handleNavForward = useCallback(() => {
    if (nextValidNavIndex >= 0) {
      guardLeaveSettings(() => applyNavHistoryAt(nextValidNavIndex));
    }
  }, [nextValidNavIndex, applyNavHistoryAt, guardLeaveSettings]);

  // Initial selection & graceful recovery if active captain/crew/session disappears
  useEffect(() => {
    if (!snapshot) return;
    const liveCaptains = snapshot.captains.filter((c) => {
      const j = jamsById.get(c.jamId);
      return j && j.status !== 'archived' && !j.settledAt;
    });
    const liveSessions = snapshot.jams
      .filter((j) => j.role === 'session' && j.status !== 'archived' && !j.settledAt)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

    if (!initializedRef.current) {
      initializedRef.current = true;
      const firstCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
      if (firstCap && jamsById.has(firstCap.jamId)) {
        setViewMode('captain');
        setActiveCaptainId(firstCap.jamId);
        setActiveJamId(firstCap.jamId);
        pushNavHistory({
          viewMode: 'captain',
          captainId: firstCap.jamId,
          sessionId: null,
          jamId: firstCap.jamId,
        });
      } else if (liveSessions[0]) {
        const firstSession = liveSessions[0];
        setViewMode('session');
        setActiveSessionId(firstSession.id);
        setActiveJamId(firstSession.id);
        pushNavHistory({
          viewMode: 'session',
          captainId: null,
          sessionId: firstSession.id,
          jamId: firstSession.id,
        });
      } else {
        setViewMode('captain');
        setActiveCaptainId(null);
        setActiveSessionId(null);
        setActiveJamId(null);
      }
      return;
    }

    if (viewMode === 'captain') {
      if (activeCaptainId && pendingCreatedCaptainIdRef.current === activeCaptainId) {
        return;
      }
      if (
        !activeCaptainId ||
        !captainsById.has(activeCaptainId) ||
        !jamsById.has(activeCaptainId)
      ) {
        const fallbackCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
        if (fallbackCap && jamsById.has(fallbackCap.jamId)) {
          setActiveCaptainId(fallbackCap.jamId);
          setActiveJamId(fallbackCap.jamId);
          setSubView('chat');
        } else if (liveSessions[0]) {
          setViewMode('session');
          setActiveCaptainId(null);
          setActiveSessionId(liveSessions[0].id);
          setActiveJamId(liveSessions[0].id);
          setSubView('chat');
        } else {
          setActiveCaptainId(null);
          setActiveJamId(null);
        }
      } else if (activeJamId && !jamsById.has(activeJamId)) {
        setActiveJamId(activeCaptainId);
        setSubView('chat');
      }
    } else if (viewMode === 'session') {
      if (activeSessionId && pendingSessionJam && pendingSessionJam.id === activeSessionId) {
        return;
      }
      const existing = activeSessionId ? jamsById.get(activeSessionId) : undefined;
      if (!activeSessionId || !existing || existing.role !== 'session') {
        if (activeSessionId && captainsById.has(activeSessionId)) {
          setViewMode('captain');
          setActiveCaptainId(activeSessionId);
          setActiveSessionId(null);
          setActiveJamId(activeSessionId);
          setSubView('chat');
          return;
        }
        const fallbackSession = liveSessions[0] ?? null;
        if (fallbackSession) {
          setActiveSessionId(fallbackSession.id);
          setActiveJamId(fallbackSession.id);
          setSubView('chat');
        } else {
          const fallbackCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
          setViewMode('captain');
          setActiveSessionId(null);
          if (fallbackCap && jamsById.has(fallbackCap.jamId)) {
            setActiveCaptainId(fallbackCap.jamId);
            setActiveJamId(fallbackCap.jamId);
          } else {
            setActiveCaptainId(null);
            setActiveJamId(null);
          }
          setSubView('chat');
        }
      }
    }
  }, [
    snapshot,
    jamsById,
    captainsById,
    viewMode,
    activeCaptainId,
    activeSessionId,
    activeJamId,
    pendingSessionJam,
    pushNavHistory,
  ]);

  // Lazy-load JSONL history events whenever activeJamId changes (skip already hydrated streams)
  useEffect(() => {
    if (!snapshot || !activeJamId || !jamsById.has(activeJamId)) return;
    if (bridge.isEventsHydrated(activeJamId)) return;
    void bridge.loadEvents(activeJamId).catch(() => undefined);
  }, [snapshot !== null, activeJamId]);

  // Only invoke markRead when the active Jam actually has unread === true (avoid redundant state.json writes)
  const activeJamUnread = Boolean(activeJamId && jamsById.get(activeJamId)?.unread);
  useEffect(() => {
    if (!snapshot || !activeJamId || !activeJamUnread) return;
    void bridge.markRead(activeJamId).catch(() => undefined);
  }, [snapshot !== null, activeJamId, activeJamUnread]);

  const persistPinnedSessionTabs = useCallback((next: JamId[]) => {
    try {
      window.localStorage.setItem(PINNED_SESSION_TABS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota failures
    }
  }, []);

  // Navigation handlers
  const handleSelectCaptain = useCallback(
    (captainId: CaptainId, force = false) => {
      if (!force && (!captainsById.has(captainId) || !jamsById.has(captainId))) return;
      const run = () => {
        if (force) {
          pendingCreatedCaptainIdRef.current = captainId;
        }
        closeSidebarIfNarrow();
        setViewMode('captain');
        setActiveCaptainId(captainId);
        setActiveJamId(captainId);
        setSubView('chat');
        pushNavHistory({
          viewMode: 'captain',
          captainId,
          sessionId: activeSessionId,
          jamId: captainId,
        });
      };
      if (force) {
        setSettingsDirty(false);
        setPendingSettingsLeave(null);
        run();
        return;
      }
      guardLeaveSettings(run);
    },
    [
      captainsById,
      jamsById,
      closeSidebarIfNarrow,
      activeSessionId,
      pushNavHistory,
      guardLeaveSettings,
    ],
  );

  const handleSelectCrew = useCallback(
    (captainId: CaptainId, crewJamId: JamId, openDiff = false) => {
      if (!captainsById.has(captainId) || !jamsById.has(crewJamId)) return;
      guardLeaveSettings(() => {
        closeSidebarIfNarrow();
        setViewMode('captain');
        setActiveCaptainId(captainId);

        if (canSplitSideBySide) {
          setActiveJamId(captainId);
          setSubView('chat');
          setSplitCrewIdByCaptain((prev) => ({ ...prev, [captainId]: crewJamId }));
          setSplitCrewSubViewByCaptain((prev) => ({
            ...prev,
            [captainId]: openDiff ? 'diff' : 'chat',
          }));
          setRightPaneModeByCaptain((prev) => ({ ...prev, [captainId]: 'crew' }));
          setBridgeOpen(true);
          pushNavHistory({
            viewMode: 'captain',
            captainId,
            sessionId: activeSessionId,
            jamId: captainId,
          });
          return;
        }

        setActiveJamId(crewJamId);
        setSubView(openDiff ? 'diff' : 'chat');
        pushNavHistory({
          viewMode: 'captain',
          captainId,
          sessionId: activeSessionId,
          jamId: crewJamId,
        });
      });
    },
    [
      captainsById,
      jamsById,
      closeSidebarIfNarrow,
      canSplitSideBySide,
      activeSessionId,
      pushNavHistory,
      guardLeaveSettings,
    ],
  );

  const handleSelectMainPinnedCrew = useCallback(
    (captainId: CaptainId, crewJamId: JamId, openDiff = false) => {
      if (!captainsById.has(captainId) || !jamsById.has(crewJamId)) return;
      closeSidebarIfNarrow();
      setViewMode('captain');
      setActiveCaptainId(captainId);
      setActiveJamId(crewJamId);
      setSubView(openDiff ? 'diff' : 'chat');
      pushNavHistory({
        viewMode: 'captain',
        captainId,
        sessionId: activeSessionId,
        jamId: crewJamId,
      });
    },
    [captainsById, jamsById, closeSidebarIfNarrow, activeSessionId, pushNavHistory],
  );

  const handleSelectSession = useCallback(
    (sessionJamId: JamId) => {
      const target = jamsById.get(sessionJamId);
      const isPending = pendingSessionJam?.id === sessionJamId;
      if (!isPending && (!target || target.role !== 'session')) return;
      guardLeaveSettings(() => {
        closeSidebarIfNarrow();
        setViewMode('session');
        setActiveSessionId(sessionJamId);
        setActiveJamId(sessionJamId);
        setSubView('chat');
        pushNavHistory({
          viewMode: 'session',
          captainId: activeCaptainId,
          sessionId: sessionJamId,
          jamId: sessionJamId,
        });
      });
    },
    [
      jamsById,
      pendingSessionJam,
      closeSidebarIfNarrow,
      activeCaptainId,
      pushNavHistory,
      guardLeaveSettings,
    ],
  );

  const handleCreateSession = useCallback(async () => {
    try {
      const res = await bridge.createSession({});
      const createdJam = res?.jam;
      if (!createdJam?.id) return;
      setPendingSessionJam(createdJam);
      closeSidebarIfNarrow();
      setPinnedSessionTabIds((prev) => {
        if (prev.includes(createdJam.id)) return prev;
        const next = [...prev, createdJam.id];
        persistPinnedSessionTabs(next);
        return next;
      });
      setViewMode('session');
      setActiveSessionId(createdJam.id);
      setActiveJamId(createdJam.id);
      setSubView('chat');
      pushNavHistory({
        viewMode: 'session',
        captainId: activeCaptainId,
        sessionId: createdJam.id,
        jamId: createdJam.id,
      });
    } catch (err) {
      toast.error(
        `新建独立会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, [activeCaptainId, closeSidebarIfNarrow, persistPinnedSessionTabs, pushNavHistory, toast]);

  const handlePinSessionTab = useCallback(
    (sessionJamId: JamId, activate = true) => {
      const target = jamsById.get(sessionJamId);
      const isPending = pendingSessionJam?.id === sessionJamId;
      if (!isPending && (!target || target.role !== 'session')) return;
      setPinnedSessionTabIds((prev) => {
        if (prev.includes(sessionJamId)) return prev;
        const next = [...prev, sessionJamId];
        persistPinnedSessionTabs(next);
        return next;
      });
      if (activate) {
        closeSidebarIfNarrow();
        setViewMode('session');
        setActiveSessionId(sessionJamId);
        setActiveJamId(sessionJamId);
        setSubView('chat');
        pushNavHistory({
          viewMode: 'session',
          captainId: activeCaptainId,
          sessionId: sessionJamId,
          jamId: sessionJamId,
        });
      }
    },
    [
      jamsById,
      pendingSessionJam,
      persistPinnedSessionTabs,
      closeSidebarIfNarrow,
      activeCaptainId,
      pushNavHistory,
    ],
  );

  const handleUnpinSessionTab = useCallback(
    (sessionJamId: JamId) => {
      let nextSelected: JamId | null = null;
      setPinnedSessionTabIds((prev) => {
        const idx = prev.indexOf(sessionJamId);
        if (idx < 0) return prev;
        const filtered = prev.filter((id) => id !== sessionJamId);
        persistPinnedSessionTabs(filtered);
        if (activeSessionId === sessionJamId && filtered.length > 0) {
          nextSelected = filtered[Math.min(idx, filtered.length - 1)] ?? null;
        }
        return filtered;
      });
      if (viewMode === 'session' && activeSessionId === sessionJamId && nextSelected) {
        const targetId = nextSelected;
        setActiveSessionId(targetId);
        setActiveJamId(targetId);
        setSubView('chat');
        pushNavHistory({
          viewMode: 'session',
          captainId: activeCaptainId,
          sessionId: targetId,
          jamId: targetId,
        });
      }
    },
    [viewMode, activeSessionId, activeCaptainId, persistPinnedSessionTabs, pushNavHistory],
  );

  const handlePromoteSession = useCallback((sessionJam: Jam) => {
    setModal({ type: 'promote_session', sessionJam });
  }, []);

  const handleSelectNeedsYou = useCallback(() => {
    guardLeaveSettings(() => {
      closeSidebarIfNarrow();
      setViewMode('needs_you');
      pushNavHistory({
        viewMode: 'needs_you',
        captainId: activeCaptainId,
        sessionId: activeSessionId,
        jamId: activeJamId,
      });
    });
  }, [
    guardLeaveSettings,
    closeSidebarIfNarrow,
    activeCaptainId,
    activeSessionId,
    activeJamId,
    pushNavHistory,
  ]);

  const handleOpenSettings = useCallback(() => {
    closeSidebarIfNarrow();
    setViewMode('settings');
    pushNavHistory({
      viewMode: 'settings',
      captainId: activeCaptainId,
      sessionId: activeSessionId,
      jamId: activeJamId,
    });
  }, [closeSidebarIfNarrow, activeCaptainId, activeSessionId, activeJamId, pushNavHistory]);

  const handleSetTheme = useCallback((theme: ThemePreference) => {
    // desktop.setTheme persists themePreference and broadcasts StatePatch{Settings}; avoid redundant double write
    void bridge.setTheme(theme);
  }, []);

  const orderedActiveCaptains = useMemo(() => {
    return captains
      .filter((c) => !c.archived)
      .map((c, idx) => ({ c, idx }))
      .sort((a, b) => {
        const pinDiff = (b.c.pinned ? 1 : 0) - (a.c.pinned ? 1 : 0);
        if (pinDiff !== 0) return pinDiff;
        const orderA = typeof a.c.sortOrder === 'number' ? a.c.sortOrder : a.idx;
        const orderB = typeof b.c.sortOrder === 'number' ? b.c.sortOrder : b.idx;
        return orderA - orderB;
      })
      .map((item) => item.c);
  }, [captains]);

  const handleOpenInboxJam = useCallback(
    (captainId: CaptainId, jamId: JamId) => {
      const targetJam = jamsById.get(jamId);
      if (targetJam && targetJam.role === 'session') {
        handleSelectSession(jamId);
      } else if (captainId === jamId) {
        handleSelectCaptain(captainId);
      } else {
        handleSelectCrew(captainId, jamId, false);
      }
    },
    [jamsById, handleSelectSession, handleSelectCaptain, handleSelectCrew],
  );

  const stepPendingAsks = useCallback(
    (delta: -1 | 1) => {
      if (viewModeRef.current === 'needs_you') {
        window.dispatchEvent(new CustomEvent('captain-inbox-step', { detail: { delta } }));
        return;
      }
      const liveAsks = asks
        .filter((a) => a.status === 'live')
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
      if (liveAsks.length === 0) {
        toast.info('当前没有待处理审批');
        return;
      }
      const curIdx = liveAsks.findIndex((a) => a.jamId === activeJamId);
      const baseIdx = curIdx >= 0 ? curIdx : delta > 0 ? -1 : 0;
      const nextIdx = (baseIdx + delta + liveAsks.length) % liveAsks.length;
      const nextAsk = liveAsks[nextIdx];
      const capId =
        nextAsk.captainId || jamsById.get(nextAsk.jamId)?.captainId || nextAsk.jamId;
      handleOpenInboxJam(capId, nextAsk.jamId);
      toast.info(`待处理审批 (${nextIdx + 1}/${liveAsks.length})`);
    },
    [activeJamId, asks, handleOpenInboxJam, jamsById, toast],
  );

  // Unified Shortcut Dispatcher (MyGo native `captain-shortcut` + DOM fallback + Wave 3 reserved combos)
  const triggerShortcutAction = useCallback(
    (action: ShortcutAction) => {
      const now = Date.now();
      if (now - lastShortcutTsRef.current < 100) return;
      lastShortcutTsRef.current = now;

      switch (action) {
        case 'command-palette':
          setCmdPaletteOpen((v) => !v);
          break;
        case 'new-thread':
          setCmdPaletteOpen(false);
          setModal({ type: 'new_captain' });
          break;
        case 'toggle-sidebar':
          handleToggleSidebar();
          break;
        case 'open-settings':
          setCmdPaletteOpen(false);
          handleOpenSettings();
          break;
        case 'toggle-shortcuts':
          setModal((cur) => (cur?.type === 'shortcuts_help' ? null : { type: 'shortcuts_help' }));
          break;
      }
    },
    [handleOpenSettings, handleToggleSidebar],
  );

  useEffect(() => {
    const newSessionCombo = APP_SHORTCUTS.find((s) => s.id === 'new-session')?.combo;
    const prevTabCombo = APP_SHORTCUTS.find((s) => s.id === 'prev-tab')?.combo;
    const nextTabCombo = APP_SHORTCUTS.find((s) => s.id === 'next-tab')?.combo;
    const focusComposerCombo = APP_SHORTCUTS.find((s) => s.id === 'focus-composer')?.combo;

    const unsubNative = bridge.onShortcut((ev) => {
      triggerShortcutAction(ev.action);
    });
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const editable = isEditableEventTarget(e.target);

      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && !editable) {
        if (e.key === '[') {
          e.preventDefault();
          handleNavBack();
          return;
        }
        if (e.key === ']') {
          e.preventDefault();
          handleNavForward();
          return;
        }
      }

      // Focus composer shortcut (Ctrl+L)
      if (focusComposerCombo && matchesShortcutCombo(e, focusComposerCombo)) {
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        if (viewModeRef.current === 'needs_you' || viewModeRef.current === 'settings') {
          if (activeCaptainId) {
            handleSelectCaptain(activeCaptainId);
          } else if (activeSessionId) {
            handleSelectSession(activeSessionId);
          }
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent('captain-focus-composer'));
          }, 30);
        } else {
          window.dispatchEvent(new CustomEvent('captain-focus-composer'));
        }
        return;
      }

      // New standalone session (Ctrl+Shift+N)
      if (!editable && newSessionCombo && matchesShortcutCombo(e, newSessionCombo)) {
        e.preventDefault();
        setCmdPaletteOpen(false);
        void handleCreateSession();
        return;
      }

      // Cycle pending asks / inbox (Alt+[ / Alt+])
      if (!editable && prevTabCombo && matchesShortcutCombo(e, prevTabCombo)) {
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        stepPendingAsks(-1);
        return;
      }
      if (!editable && nextTabCombo && matchesShortcutCombo(e, nextTabCombo)) {
        if (document.querySelector('[aria-modal="true"]')) return;
        e.preventDefault();
        stepPendingAsks(1);
        return;
      }

      // Quick switch active captain slot (Ctrl+1..9)
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key >= '1' &&
        e.key <= '9' &&
        !document.querySelector('[aria-modal="true"]')
      ) {
        const slotIdx = Number(e.key) - 1;
        const target = orderedActiveCaptains[slotIdx];
        if (target) {
          e.preventDefault();
          handleSelectCaptain(target.jamId);
          return;
        }
      }

      const matched = findMatchingAppShortcut(e, editable);
      if (!matched) return;

      if (matched.id === 'nav-back') {
        e.preventDefault();
        handleNavBack();
      } else if (matched.id === 'nav-forward') {
        e.preventDefault();
        handleNavForward();
      } else if (matched.action) {
        e.preventDefault();
        triggerShortcutAction(matched.action);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unsubNative();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    activeCaptainId,
    activeSessionId,
    handleCreateSession,
    handleNavBack,
    handleNavForward,
    handleSelectCaptain,
    handleSelectSession,
    orderedActiveCaptains,
    stepPendingAsks,
    triggerShortcutAction,
  ]);

  // Shell-level folder drop interception: never leak dropped folders into ChatPane's file attachment pipeline
  useEffect(() => {
    return bridge.setFileDropInterceptor((ev) => {
      const folderPaths: string[] = [];
      const filePaths: string[] = [];
      for (const raw of ev.paths) {
        if (looksLikeFolderPath(raw)) {
          folderPaths.push(raw);
        } else {
          filePaths.push(raw);
        }
      }
      if (folderPaths.length > 0) {
        const firstFolder = folderPaths[0];
        const canBindToActive =
          (viewMode === 'captain' && Boolean(activeCaptainId)) ||
          (viewMode === 'session' && Boolean(activeSessionId));
        if (!canBindToActive) {
          setPendingDroppedFolder(null);
          setModal({ type: 'new_captain', initialWorkspacePath: firstFolder });
        } else {
          setPendingDroppedFolder(firstFolder);
        }
      }
      return filePaths;
    });
  }, [activeCaptainId, activeSessionId, viewMode]);

  const handleBindDroppedFolder = useCallback(async () => {
    const targetJamId =
      viewMode === 'session' ? activeSessionId : viewMode === 'captain' ? activeCaptainId : null;
    if (!pendingDroppedFolder || !targetJamId) return;
    setBindingFolder(true);
    try {
      await bridge.setWorkspace(targetJamId, pendingDroppedFolder);
      const folderName =
        pendingDroppedFolder.split(/[\\/]/).filter(Boolean).pop() || pendingDroppedFolder;
      toast.success(
        viewMode === 'session'
          ? `已绑定当前会话工作区为「${folderName}」`
          : `已绑定当前船长工作区为「${folderName}」`,
      );
      setPendingDroppedFolder(null);
    } catch (err) {
      toast.error(
        `绑定工作区失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBindingFolder(false);
    }
  }, [pendingDroppedFolder, viewMode, activeCaptainId, activeSessionId, toast]);

  const handleCopyLoginCmd = useCallback(() => {
    void copyCommandText('agy acp --login').then((ok) => {
      if (!ok) {
        toast.warning('未能写入剪贴板，请手动输入 agy acp --login');
        return;
      }
      setCopiedLoginCmd(true);
      toast.success('已复制 agy acp --login 命令');
      window.setTimeout(() => setCopiedLoginCmd(false), 1800);
    });
  }, [toast]);

  const handleProbeRuntimeBanner = useCallback(async () => {
    setProbingRuntime(true);
    try {
      await bridge.probeRuntime({ fullAcp: true });
      toast.success('已完成 ACP 运行时探测');
    } catch (err) {
      toast.error(`探测 ACP 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbingRuntime(false);
    }
  }, [toast]);

  const handleClearInterruptedNotices = useCallback(async () => {
    setClearingInterrupted(true);
    try {
      await bridge.clearInterruptedNotices();
    } catch (err) {
      toast.error(`清除中断提示失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingInterrupted(false);
    }
  }, [toast]);

  const handleJumpInterruptedNotice = useCallback(
    (notice: InterruptedNotice) => {
      const targetJam = jamsById.get(notice.jamId);
      if (targetJam && targetJam.role === 'session') {
        handleSelectSession(targetJam.id);
        return;
      }
      const capId = notice.captainId || targetJam?.captainId || notice.jamId;
      if (!captainsById.has(capId)) return;
      if (targetJam && targetJam.role === 'crew') {
        handleSelectCrew(capId, targetJam.id, false);
      } else {
        handleSelectCaptain(capId);
      }
    },
    [jamsById, captainsById, handleSelectCaptain, handleSelectCrew, handleSelectSession],
  );

  const persistPinnedCrewTabs = useCallback((next: Record<CaptainId, JamId[]>) => {
    try {
      window.localStorage.setItem(PINNED_CREW_TABS_STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota failures
    }
  }, []);

  const handlePinCrewTab = useCallback(
    (captainId: CaptainId, crewJamId: JamId, activate = true) => {
      setPinnedCrewTabsByCaptain((prev) => {
        const list = prev[captainId] ?? [];
        if (list.includes(crewJamId)) return prev;
        const next = { ...prev, [captainId]: [...list, crewJamId] };
        persistPinnedCrewTabs(next);
        return next;
      });
      if (activate) {
        setViewMode('captain');
        setActiveCaptainId(captainId);
        setActiveJamId(crewJamId);
        setSubView('chat');
        pushNavHistory({
          viewMode: 'captain',
          captainId,
          sessionId: activeSessionId,
          jamId: crewJamId,
        });
      }
    },
    [persistPinnedCrewTabs, activeSessionId, pushNavHistory],
  );

  const handleUnpinCrewTab = useCallback(
    (captainId: CaptainId, crewJamId: JamId) => {
      setPinnedCrewTabsByCaptain((prev) => {
        const list = prev[captainId] ?? [];
        if (!list.includes(crewJamId)) return prev;
        const filtered = list.filter((id) => id !== crewJamId);
        const next = { ...prev, [captainId]: filtered };
        persistPinnedCrewTabs(next);
        return next;
      });
      if (activeCaptainId === captainId && activeJamId === crewJamId) {
        setActiveJamId(captainId);
        setSubView('chat');
      }
    },
    [activeCaptainId, activeJamId, persistPinnedCrewTabs],
  );

  useEffect(() => {
    if (!snapshot) return;
    setPinnedCrewTabsByCaptain((prev) => {
      let changed = false;
      const next: Record<CaptainId, JamId[]> = {};
      for (const [capId, ids] of Object.entries(prev)) {
        if (!captainsById.has(capId)) {
          changed = true;
          continue;
        }
        const kept = ids.filter((id) => {
          const j = jamsById.get(id);
          return Boolean(j && j.role === 'crew' && j.captainId === capId);
        });
        if (kept.length !== ids.length) changed = true;
        if (kept.length > 0) next[capId] = kept;
      }
      if (!changed) return prev;
      persistPinnedCrewTabs(next);
      return next;
    });
  }, [snapshot, captainsById, jamsById, persistPinnedCrewTabs]);

  useEffect(() => {
    if (!snapshot) return;
    setPinnedSessionTabIds((prev) => {
      const kept = prev.filter((id) => {
        if (pendingSessionJam && pendingSessionJam.id === id) return true;
        const j = jamsById.get(id);
        return Boolean(j && j.role === 'session');
      });
      if (kept.length === prev.length) return prev;
      persistPinnedSessionTabs(kept);
      return kept;
    });
  }, [snapshot, jamsById, pendingSessionJam, persistPinnedSessionTabs]);

  // Dirty check before archiving crew
  const handleRequestArchiveCrew = useCallback(
    async (crewJam: Jam) => {
      const wt = crewJam.worktreeId
        ? worktrees.find((w) => w.id === crewJam.worktreeId) ?? null
        : worktrees.find((w) => w.jamId === crewJam.id && w.status === 'active') ?? null;

      let hasCleanActiveWorktree = false;
      if (wt && wt.status === 'active') {
        try {
          const dirty = await bridge.checkWorktreeDirty({
            worktreeId: wt.id,
            jamId: crewJam.id,
          });
          if (dirty.total > 0) {
            setModal({
              type: 'confirm_dirty_archive',
              crewJam,
              worktree: wt,
              dirty,
            });
            return;
          }
          hasCleanActiveWorktree = true;
        } catch {
          // If dirty check fails, fall through to archive attempt
        }
      }

      try {
        await bridge.archiveCrew(
          crewJam.id,
          hasCleanActiveWorktree ? { force: false, discardWorktree: true } : false,
        );
        if (activeJamId === crewJam.id && activeCaptainId) {
          setActiveJamId(activeCaptainId);
          setSubView('chat');
        }
        toast.success(`已归档船员 ${crewJam.code}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [worktrees, activeJamId, activeCaptainId, toast],
  );

  // Resolved active captain + active session + jams + scoped data
  const activeCaptain = activeCaptainId ? captainsById.get(activeCaptainId) ?? null : null;
  const activeCaptainJam = activeCaptain ? jamsById.get(activeCaptain.jamId) ?? null : null;
  const activeJam =
    activeCaptain && activeCaptainJam
      ? (activeJamId ? jamsById.get(activeJamId) : null) ?? activeCaptainJam
      : null;

  const activeSessionJam = useMemo(() => {
    if (!activeSessionId) return null;
    const fromStore = jamsById.get(activeSessionId);
    if (fromStore && fromStore.role === 'session') return fromStore;
    if (pendingSessionJam && pendingSessionJam.id === activeSessionId) return pendingSessionJam;
    return null;
  }, [activeSessionId, jamsById, pendingSessionJam]);

  const activeSessionEvents = useJamEvents(
    viewMode === 'session' ? activeSessionJam?.id : null,
  );

  const activeSessionAsks = useMemo(() => {
    if (!activeSessionJam) return [];
    return asks.filter((a) => a.jamId === activeSessionJam.id);
  }, [activeSessionJam, asks]);

  const activeCaptainCrewList = useMemo(() => {
    if (!activeCaptain) return [];
    return jams.filter((j) => j.role === 'crew' && j.captainId === activeCaptain.jamId);
  }, [activeCaptain, jams]);

  const activeCaptainTasks = useMemo(() => {
    if (!activeCaptain) return [];
    return tasks.filter((t) => t.captainId === activeCaptain.jamId);
  }, [activeCaptain, tasks]);

  const activeCaptainAsks = useMemo(() => {
    if (!activeCaptain) return [];
    const crewIdSet = new Set(activeCaptainCrewList.map((c) => c.id));
    return asks.filter(
      (a) =>
        a.captainId === activeCaptain.jamId ||
        a.jamId === activeCaptain.jamId ||
        crewIdSet.has(a.jamId),
    );
  }, [activeCaptain, activeCaptainCrewList, asks]);

  // Auto-watch newly dispatched / active crew and open right split pane side-by-side
  useEffect(() => {
    if (!activeCaptain) return;
    const capId = activeCaptain.jamId;
    const prevSeen = seenCrewIdsByCaptainRef.current[capId];
    const currentIds = new Set(activeCaptainCrewList.map((c) => c.id));

    if (!prevSeen) {
      seenCrewIdsByCaptainRef.current[capId] = currentIds;
      const activeOrLatest = [...activeCaptainCrewList]
        .filter((c) => c.status !== 'archived' && !c.settledAt)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const workingOrWaiting = activeOrLatest.find(
        (c) => c.status === 'working' || c.status === 'waiting',
      );
      if (workingOrWaiting) {
        setSplitCrewIdByCaptain((prev) =>
          prev[capId] !== undefined ? prev : { ...prev, [capId]: workingOrWaiting.id },
        );
        setRightPaneModeByCaptain((prev) =>
          prev[capId] !== undefined ? prev : { ...prev, [capId]: 'crew' },
        );
        if (canSplitSideBySide) {
          setBridgeOpen(true);
        }
      }
      return;
    }

    const newlyAdded = activeCaptainCrewList
      .filter((c) => !prevSeen.has(c.id))
      .sort(
        (a, b) =>
          Date.parse(b.createdAt || b.updatedAt) - Date.parse(a.createdAt || a.updatedAt),
      );
    seenCrewIdsByCaptainRef.current[capId] = currentIds;

    if (newlyAdded.length > 0) {
      const latestNew = newlyAdded[0];
      setSplitCrewIdByCaptain((prev) => ({ ...prev, [capId]: latestNew.id }));
      setRightPaneModeByCaptain((prev) => ({ ...prev, [capId]: 'crew' }));
      setSplitCrewSubViewByCaptain((prev) => ({ ...prev, [capId]: 'chat' }));
      if (canSplitSideBySide) {
        setBridgeOpen(true);
      }
    }
  }, [activeCaptain, activeCaptainCrewList, canSplitSideBySide]);

  const activeSplitCrewJam = useMemo(() => {
    if (!activeCaptain) return null;
    const capId = activeCaptain.jamId;
    const boundId = splitCrewIdByCaptain[capId];
    if (boundId) {
      const found = activeCaptainCrewList.find((c) => c.id === boundId);
      if (found) return found;
    }
    const candidates = [...activeCaptainCrewList].sort((a, b) => {
      const aArchived = a.status === 'archived' || Boolean(a.settledAt) ? 1 : 0;
      const bArchived = b.status === 'archived' || Boolean(b.settledAt) ? 1 : 0;
      if (aArchived !== bArchived) return aArchived - bArchived;
      return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    });
    return candidates[0] ?? null;
  }, [activeCaptain, activeCaptainCrewList, splitCrewIdByCaptain]);

  const activeRightPaneMode: 'crew' | 'bridge' =
    activeCaptain && activeSplitCrewJam
      ? (rightPaneModeByCaptain[activeCaptain.jamId] ?? 'bridge')
      : 'bridge';

  const activeSplitCrewSubView: 'chat' | 'diff' = activeCaptain
    ? (splitCrewSubViewByCaptain[activeCaptain.jamId] ?? 'chat')
    : 'chat';

  const visibleSplitCrewJamId =
    viewMode === 'captain' &&
    bridgeOpen &&
    canSplitSideBySide &&
    activeRightPaneMode === 'crew' &&
    activeSplitCrewJam
      ? activeSplitCrewJam.id
      : null;

  const splitCrewLoadJamId =
    visibleSplitCrewJamId && visibleSplitCrewJamId !== activeJamId
      ? visibleSplitCrewJamId
      : null;

  useEffect(() => {
    if (!snapshot || !splitCrewLoadJamId || !jamsById.has(splitCrewLoadJamId)) return;
    if (bridge.isEventsHydrated(splitCrewLoadJamId)) return;
    void bridge.loadEvents(splitCrewLoadJamId).catch(() => undefined);
  }, [snapshot !== null, splitCrewLoadJamId]);

  const splitCrewJamUnread = Boolean(
    splitCrewLoadJamId && jamsById.get(splitCrewLoadJamId)?.unread,
  );
  useEffect(() => {
    if (!snapshot || !splitCrewLoadJamId || !splitCrewJamUnread) return;
    void bridge.markRead(splitCrewLoadJamId).catch(() => undefined);
  }, [snapshot !== null, splitCrewLoadJamId, splitCrewJamUnread]);

  const stripContextTitle = useMemo(() => {
    if (!snapshot) return '反重力舰队';
    if (viewMode === 'settings') return '全局设置';
    if (viewMode === 'needs_you') {
      return liveAskCount > 0 ? `待你审批 (${liveAskCount})` : '待你审批';
    }
    if (viewMode === 'session' && activeSessionJam) {
      return `独立会话 · ${activeSessionJam.title || activeSessionJam.code}`;
    }
    if (activeCaptain) {
      if (activeJam && activeJam.id !== activeCaptain.jamId) {
        return `${activeCaptain.alias} · ${activeJam.title || activeJam.code}`;
      }
      return activeCaptain.alias;
    }
    return '反重力舰队';
  }, [snapshot, viewMode, liveAskCount, activeSessionJam, activeCaptain, activeJam]);

  const handleReconnect = useCallback(() => bridge.forceReconnect(), []);
  const handleOpenNewCaptainModal = useCallback(
    () =>
      setModal({
        type: 'new_captain',
        initialWorkspacePath: onboardingWorkspacePath || undefined,
      }),
    [onboardingWorkspacePath],
  );
  const handlePickOnboardingWorkspace = useCallback(async () => {
    try {
      const picked = await bridge.pickFolder(
        onboardingWorkspacePath || undefined,
        '选择舰队默认工作区目录',
      );
      if (picked) {
        setOnboardingWorkspacePath(picked);
        const name = picked.split(/[\\/]/).filter(Boolean).pop() || picked;
        toast.success(`已选定工作区「${name}」`);
      }
    } catch (err) {
      toast.error(`选择目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [onboardingWorkspacePath, toast]);
  const handleOpenCommandPalette = useCallback(() => setCmdPaletteOpen(true), []);
  const handleCreateSessionCb = useCallback(() => {
    void handleCreateSession();
  }, [handleCreateSession]);
  const handleSidebarOpenDispatchCrew = useCallback(
    (captainId: CaptainId) => setModal({ type: 'dispatch_crew', captainId }),
    [],
  );
  const handleWorkspaceOpenDispatchCrew = useCallback(
    (defaultTaskId?: TaskId) => {
      if (!activeCaptainId) return;
      setModal({ type: 'dispatch_crew', captainId: activeCaptainId, defaultTaskId });
    },
    [activeCaptainId],
  );
  const handleOpenMergeModal = useCallback(
    (worktree: WorktreeRecord, crewJam: Jam) =>
      setModal({ type: 'merge_worktree', worktree, crewJam }),
    [],
  );
  const handleRequestArchiveCrewCb = useCallback(
    (crewJam: Jam) => {
      void handleRequestArchiveCrew(crewJam);
    },
    [handleRequestArchiveCrew],
  );
  const handleToggleBridge = useCallback(() => setBridgeOpen((v) => !v), []);
  const handleOpenBridge = useCallback(
    (tab?: BridgeTab) => {
      if (!activeCaptainId) return;
      if (tab) setBridgeTab(tab);
      setRightPaneModeByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: 'bridge',
      }));
      setBridgeOpen(true);
    },
    [activeCaptainId],
  );
  const handleRightPaneModeChange = useCallback(
    (mode: 'crew' | 'bridge') => {
      if (!activeCaptainId) return;
      setRightPaneModeByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: mode,
      }));
      setBridgeOpen(true);
    },
    [activeCaptainId],
  );
  const handleCaptainSelectCrew = useCallback(
    (crewJamId: JamId, openDiff?: boolean) => {
      if (!activeCaptainId) return;
      handleSelectCrew(activeCaptainId, crewJamId, openDiff);
    },
    [activeCaptainId, handleSelectCrew],
  );
  const handleSelectSplitCrew = useCallback(
    (crewJamId: JamId, openDiff?: boolean) => {
      if (!activeCaptainId) return;
      setSplitCrewIdByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: crewJamId,
      }));
      if (openDiff !== undefined) {
        setSplitCrewSubViewByCaptain((prev) => ({
          ...prev,
          [activeCaptainId]: openDiff ? 'diff' : 'chat',
        }));
      }
      setRightPaneModeByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: 'crew',
      }));
      setBridgeOpen(true);
    },
    [activeCaptainId],
  );
  const handleSplitSubViewChange = useCallback(
    (view: 'chat' | 'diff') => {
      if (!activeCaptainId) return;
      setSplitCrewSubViewByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: view,
      }));
    },
    [activeCaptainId],
  );
  const handleSelectMainTabCrew = useCallback(
    (crewJamId: JamId, openDiff?: boolean) => {
      if (!activeCaptainId) return;
      handleSelectMainPinnedCrew(activeCaptainId, crewJamId, openDiff);
    },
    [activeCaptainId, handleSelectMainPinnedCrew],
  );
  const handlePinCrewTabCb = useCallback(
    (capId: CaptainId, crewJamId: JamId) => handlePinCrewTab(capId, crewJamId, true),
    [handlePinCrewTab],
  );
  const handleUnpinCrewTabCb = useCallback(
    (crewJamId: JamId) => {
      if (!activeCaptainId) return;
      handleUnpinCrewTab(activeCaptainId, crewJamId);
    },
    [activeCaptainId, handleUnpinCrewTab],
  );
  const handleReorderPinnedCrewTabs = useCallback(
    (capId: CaptainId, nextOrder: JamId[]) => {
      setPinnedCrewTabsByCaptain((prev) => {
        const next = { ...prev, [capId]: nextOrder };
        persistPinnedCrewTabs(next);
        return next;
      });
    },
    [persistPinnedCrewTabs],
  );
  const handleBackToCaptain = useCallback(() => {
    if (!activeCaptainId) return;
    handleSelectCaptain(activeCaptainId);
  }, [activeCaptainId, handleSelectCaptain]);
  const handlePinSessionTabCb = useCallback(
    (sessionJamId: JamId) => handlePinSessionTab(sessionJamId, true),
    [handlePinSessionTab],
  );
  const handleReorderPinnedSessionTabs = useCallback(
    (nextOrder: JamId[]) => {
      setPinnedSessionTabIds(nextOrder);
      persistPinnedSessionTabs(nextOrder);
    },
    [persistPinnedSessionTabs],
  );
  const handleSelectTask = useCallback(
    (capId: CaptainId, taskId?: TaskId) => {
      handleSelectCaptain(capId);
      setBridgeTab('tasks');
      setRightPaneModeByCaptain((prev) => ({ ...prev, [capId]: 'bridge' }));
      setBridgeOpen(true);
      if (taskId) {
        toast.info(`已打开任务板 · ${taskId}`);
      }
    },
    [handleSelectCaptain, toast],
  );
  const handleEditCaptain = useCallback((cap: CaptainMeta) => {
    setEditingCaptainId(cap.jamId);
  }, []);
  const handlePreviewImage = useCallback((src: string, alt?: string) => {
    const trimmed = src.trim();
    const localPath = /^file:\/\//i.test(trimmed)
      ? trimmed.replace(/^file:\/\//i, '')
      : /^[A-Za-z]:[\\/]|^\\\\/.test(trimmed) ||
          (trimmed.startsWith('/') && !trimmed.startsWith('//') && !trimmed.startsWith('/api/'))
        ? trimmed
        : undefined;
    setLightboxImage({ src: trimmed, alt, localPath });
  }, []);
  const handleAppGenUiAction = useCallback(
    (action: GenUiHostAction) => {
      if (action.type === 'fill_prompt') {
        toast.info('已将提示词填入输入框');
      } else if (action.type === 'send_prompt') {
        toast.success('已执行交互组件动作并发送消息');
      }
    },
    [toast],
  );

  const editingCaptain = useMemo(
    () => (editingCaptainId ? captainsById.get(editingCaptainId) ?? null : null),
    [editingCaptainId, captainsById],
  );
  const existingGroupTags = useMemo(
    () =>
      Array.from(
        new Set(
          captains
            .map((c) => (c.groupTag ?? '').trim())
            .filter(Boolean),
        ),
      ),
    [captains],
  );

  // Loading / Waiting State before first snapshot arrives
  if (!snapshot) {
    return (
      <div className="app-shell">
        <header className="capy-window-strip app-drag-header">
          <div className="capy-strip-left no-drag">
            <span className="capy-header-brand">
              <IconBrandBadge size={17} />
              <span>反重力舰队</span>
            </span>
          </div>
          <div className="capy-strip-spacer" />
        </header>

        <div className="capy-body-row sidebar-closed">
          <main className="main-surface capy-workspace-stage">
            <section className="capy-main-card">
              <div className="empty-welcome">
                <div className="empty-welcome-emblem">
                  <IconAntigravityHelm size={52} />
                </div>
                <div className="empty-welcome-title">
                  {store.status === 'error'
                    ? '无法连接到反重力舰队后端'
                    : '反重力舰队 · Antigravity Fleet 多智能体工作台'}
                </div>
                <div className="empty-welcome-sub">
                  {store.errorMessage || '正在通过本地安全服务连接官方 acp --stdio 运行时…'}
                </div>
                {(store.endpoint || store.status === 'error') && (
                  <button
                    type="button"
                    className="btn primary"
                    style={{ marginTop: 8 }}
                    onClick={handleReconnect}
                  >
                    {store.endpoint ? '重新连接' : '重试连接'}
                  </button>
                )}
              </div>
            </section>
          </main>
        </div>
      </div>
    );
  }

  const showDisconnectedBanner =
    !store.isOnline ||
    store.status === 'reconnecting' ||
    store.status === 'error' ||
    store.status === 'connecting';

  const runtimeBannerKey = runtimeStatus
    ? runtimeStatus.authRequired
      ? 'auth_required'
      : !runtimeStatus.acpReady
        ? `not_ready:${runtimeStatus.error ?? ''}`
        : null
    : null;
  const showRuntimeBanner = Boolean(runtimeBannerKey && dismissedRuntimeKey !== runtimeBannerKey);

  return (
    <div className="app-shell">
      {/* Top 38–40px Capy-style Minimal Draggable Window Strip */}
      <header className="capy-window-strip app-drag-header">
        <div className="capy-strip-left no-drag">
          <button
            type="button"
            className={`capy-strip-icon-btn ${!sidebarFullyHidden && !sidebarCollapsed ? 'active' : ''}`}
            title={
              sidebarFullyHidden
                ? `恢复显示左侧栏 (${formatShortcut('B')})`
                : sidebarCollapsed
                  ? `展开左侧栏 (${formatShortcut('B')})`
                  : `收起为 60px 图标轨 (${formatShortcut('B')})`
            }
            aria-label={
              sidebarFullyHidden || sidebarCollapsed ? '展开左侧栏' : '收起为图标轨'
            }
            onClick={handleToggleSidebar}
          >
            <IconSidebar size={15} />
          </button>
          <div className="capy-strip-nav-group" role="group" aria-label="历史导航">
            <button
              type="button"
              className="capy-strip-icon-btn"
              title={`后退 (${formatAltShortcut('←')})`}
              aria-label="后退"
              disabled={!canNavBack}
              onClick={handleNavBack}
            >
              <IconChevLeft size={15} />
            </button>
            <button
              type="button"
              className="capy-strip-icon-btn"
              title={`前进 (${formatAltShortcut('→')})`}
              aria-label="前进"
              disabled={!canNavForward}
              onClick={handleNavForward}
            >
              <IconChevRight size={15} />
            </button>
          </div>
          <button
            type="button"
            className="capy-strip-search-pill"
            title={`命令面板 (${formatShortcut('K')})`}
            aria-label="打开命令面板"
            onClick={handleOpenCommandPalette}
          >
            <IconSearch size={13} />
            <span>搜索或跳转…</span>
            <kbd>{formatShortcut('K')}</kbd>
          </button>
        </div>
        <div className="capy-strip-spacer">
          <span className="capy-strip-brand">
            <IconBrandBadge size={16} />
            <span className="capy-strip-brand-title">{stripContextTitle}</span>
          </span>
        </div>
      </header>

      {/* Global Top Status Strip (visible across 0-captain welcome, captain workspace, inbox, settings) */}
      {(showDisconnectedBanner ||
        showRuntimeBanner ||
        interruptedNotices.length > 0 ||
        pendingSettingsLeave ||
        pendingDroppedFolder) && (
        <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          {pendingSettingsLeave && (
            <div className="capy-notice-banner" role="alert">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  flex: 1,
                  minWidth: 0,
                  flexWrap: 'wrap',
                }}
              >
                <IconAlertTriangle size={13.5} />
                <span style={{ fontSize: 12 }}>
                  设置页有未保存的更改，离开将放弃本次未保存的修改。
                </span>
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => setPendingSettingsLeave(null)}
                >
                  留在设置
                </button>
                <button
                  type="button"
                  className="btn sm danger"
                  onClick={() => {
                    const action = pendingSettingsLeave;
                    setSettingsDirty(false);
                    setPendingSettingsLeave(null);
                    action();
                  }}
                >
                  放弃并离开
                </button>
              </div>
            </div>
          )}
          {showDisconnectedBanner && (
            <div
              className={store.status === 'error' ? 'header-error-banner' : 'offline-banner'}
              role="status"
            >
              <div className="offline-banner-text">
                <IconAlertTriangle size={13.5} />
                <span>
                  {!store.isOnline
                    ? '当前网络已离线，部分操作可能无法同步'
                    : store.status === 'error'
                      ? store.errorMessage || '与 Captain 后端连接异常'
                      : store.status === 'connecting'
                        ? '正在连接 Captain 本地服务…'
                        : reconnectRemainingSec !== null && reconnectRemainingSec > 0
                          ? `与 Captain 后端 WebSocket 连接已断开，${reconnectRemainingSec} 秒后自动重连…`
                          : '与 Captain 后端 WebSocket 连接已断开，正在自动重连…'}
                </span>
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => bridge.forceReconnect()}
                >
                  <IconRefresh size={11.5} />
                  <span>重新连接</span>
                </button>
              </div>
            </div>
          )}

          {showRuntimeBanner && runtimeStatus && (
            <div
              className={runtimeStatus.authRequired ? 'header-error-banner' : 'offline-banner'}
              role="alert"
            >
              <div className="header-error-banner-text">
                <IconAlertTriangle size={13.5} />
                <span>
                  {runtimeStatus.authRequired ? (
                    <>
                      <strong>Antigravity CLI 未登录或登录态已失效</strong>
                      {' · 请在终端运行 '}
                      <code>agy acp --login</code>
                      {isMacOS() ? (
                        <>
                          （或 <code>antigravity acp --login</code>）
                        </>
                      ) : (
                        <>
                          （或 <code>antigravity.exe acp --login</code>）
                        </>
                      )}
                      {'完成官方登录后重新探测'}
                    </>
                  ) : (
                    <>
                      <strong>官方 Antigravity ACP 运行时未就绪</strong>
                      {runtimeStatus.error ? ` · ${runtimeStatus.error}` : ' · 未检测到官方 Antigravity CLI，请前往设置检查路径或安装'}
                    </>
                  )}
                </span>
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={handleCopyLoginCmd}
                  title="复制 agy acp --login 命令"
                >
                  {copiedLoginCmd ? <IconCheck size={11.5} /> : <IconCopy size={11.5} />}
                  <span>{copiedLoginCmd ? '已复制命令' : '复制 agy acp --login'}</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={probingRuntime}
                  onClick={() => void handleProbeRuntimeBanner()}
                >
                  <IconRefresh size={11.5} />
                  <span>{probingRuntime ? '探测中…' : '重新探测'}</span>
                </button>
                {viewMode !== 'settings' && (
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={handleOpenSettings}
                  >
                    <IconSettings size={11.5} />
                    <span>前往设置</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn sm"
                  title="暂时隐藏"
                  onClick={() => setDismissedRuntimeKey(runtimeBannerKey)}
                >
                  <IconClose size={11} />
                </button>
              </div>
            </div>
          )}

          {interruptedNotices.length > 0 && (
            <div className="offline-banner" role="status">
              <div className="offline-banner-text" style={{ flexWrap: 'wrap' }}>
                <IconAlertTriangle size={13.5} />
                <span>
                  上次退出时有 <strong>{interruptedNotices.length}</strong> 个运行中的任务/船员被中断，已安全恢复：
                </span>
                {interruptedNotices.slice(0, 5).map((notice) => (
                  <button
                    key={notice.jamId}
                    type="button"
                    className="btn sm"
                    style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                    title={`跳转至 ${notice.code} · ${notice.title}`}
                    onClick={() => handleJumpInterruptedNotice(notice)}
                  >
                    {notice.code}
                    {notice.title ? ` · ${notice.title.slice(0, 18)}` : ''}
                  </button>
                ))}
                {interruptedNotices.length > 5 && (
                  <span style={{ fontSize: 11.5 }}>等 {interruptedNotices.length} 项</span>
                )}
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm"
                  disabled={clearingInterrupted}
                  onClick={() => void handleClearInterruptedNotices()}
                >
                  <span>{clearingInterrupted ? '清除中…' : '知道了'}</span>
                </button>
              </div>
            </div>
          )}

          {pendingDroppedFolder &&
            ((viewMode === 'captain' && activeCaptain) ||
              (viewMode === 'session' && activeSessionJam)) && (
            <div className="capy-notice-banner" role="dialog" aria-label="拖入文件夹操作">
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 7,
                  flex: 1,
                  minWidth: 0,
                  flexWrap: 'wrap',
                }}
              >
                <IconFolder size={13.5} />
                <span style={{ fontSize: 12 }}>
                  检测到拖入文件夹：
                  <code style={{ fontFamily: 'var(--font-code)', marginLeft: 4 }}>
                    {pendingDroppedFolder}
                  </code>
                </span>
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={bindingFolder}
                  onClick={() => void handleBindDroppedFolder()}
                >
                  <span>
                    {bindingFolder
                      ? '绑定中…'
                      : viewMode === 'session' && activeSessionJam
                        ? `绑定为「${activeSessionJam.title || activeSessionJam.code || '当前会话'}」工作区`
                        : `绑定为「${activeCaptain?.alias ?? ''}」工作区`}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={bindingFolder}
                  onClick={() => {
                    const folder = pendingDroppedFolder;
                    setPendingDroppedFolder(null);
                    setModal({ type: 'new_captain', initialWorkspacePath: folder });
                  }}
                >
                  <IconPlus size={11.5} />
                  <span>新建船长</span>
                </button>
                <button
                  type="button"
                  className="icon-btn sm"
                  title="取消"
                  disabled={bindingFolder}
                  onClick={() => setPendingDroppedFolder(null)}
                >
                  <IconClose size={11} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Canvas Body: Left Sidebar (or 60px collapsed rail) + Floating Rounded White Panels */}
      <div
        className={`capy-body-row ${sidebarFullyHidden || isNarrowViewport ? 'sidebar-closed' : ''} ${!sidebarFullyHidden && !isNarrowViewport && sidebarCollapsed ? 'sidebar-is-rail' : ''}`}
      >
        {sidebarOpen && !sidebarFullyHidden && isNarrowViewport && (
          <div
            className="sidebar-backdrop"
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
        )}

        {!sidebarFullyHidden && (!isNarrowViewport || sidebarOpen) && (
          <Sidebar
            captains={captains}
            jams={jams}
            asks={asks}
            cardsByJamId={cardsByJamId}
            viewMode={viewMode}
            activeCaptainId={activeCaptainId}
            activeSessionId={activeSessionId}
            activeJamId={activeJamId}
            splitCrewJamId={visibleSplitCrewJamId}
            themePreference={themePreference}
            prefs={sidebarPrefs}
            onPrefsChange={handleSidebarPrefsChange}
            onEditCaptain={handleEditCaptain}
            collapsed={!isNarrowViewport && sidebarCollapsed}
            onToggleCollapse={handleToggleSidebar}
            onSelectTask={handleSelectTask}
            onSelectNeedsYou={handleSelectNeedsYou}
            onSelectCaptain={handleSelectCaptain}
            onSelectCrew={handleSelectCrew}
            onSelectSession={handleSelectSession}
            onNewCaptain={handleOpenNewCaptainModal}
            onCreateSession={handleCreateSessionCb}
            onPromoteSession={handlePromoteSession}
            onOpenCommandPalette={handleOpenCommandPalette}
            onOpenDispatchCrew={handleSidebarOpenDispatchCrew}
            onRequestArchiveCrew={handleRequestArchiveCrewCb}
            onOpenSettings={handleOpenSettings}
            onSetTheme={handleSetTheme}
          />
        )}

        <main className="main-surface capy-workspace-stage">
          {viewMode === 'needs_you' ? (
            <section className="capy-main-card capy-page-card">
              <NeedsYouInbox
                captains={captains}
                jams={jams}
                asks={asks}
                sidebarOpen={!sidebarFullyHidden && !sidebarCollapsed}
                onToggleSidebar={handleToggleSidebar}
                onOpenJam={handleOpenInboxJam}
                onPreviewImage={handlePreviewImage}
              />
            </section>
          ) : viewMode === 'settings' ? (
            <SettingsView
              settings={settings}
              runtimeStatus={runtimeStatus}
              models={allModels}
              recentWorkspaces={recentWorkspaces}
              onSetTheme={handleSetTheme}
              onDirtyChange={setSettingsDirty}
            />
          ) : viewMode === 'session' && activeSessionJam ? (
            <SessionWorkspace
              sessionJam={activeSessionJam}
              allSessions={allSessions}
              pinnedSessionTabIds={pinnedSessionTabIds}
              events={activeSessionEvents}
              asks={activeSessionAsks}
              worktrees={worktrees}
              settings={settings}
              models={allModels}
              bridgeStatus={store.status}
              subView={subView}
              onSubViewChange={setSubView}
              onSelectSession={handleSelectSession}
              onCreateSession={handleCreateSessionCb}
              onPinSessionTab={handlePinSessionTabCb}
              onUnpinSessionTab={handleUnpinSessionTab}
              onReorderPinnedSessionTabs={handleReorderPinnedSessionTabs}
              onPromoteToCaptain={handlePromoteSession}
              onOpenNeedsYou={handleSelectNeedsYou}
              onOpenSettings={handleOpenSettings}
              onReconnect={handleReconnect}
              onGenUiAction={handleAppGenUiAction}
              onPreviewImage={handlePreviewImage}
            />
          ) : activeCaptain && activeCaptainJam && activeJam ? (
            <CaptainWorkspace
              captain={activeCaptain}
              captainJam={activeCaptainJam}
              activeJam={activeJam}
              crewList={activeCaptainCrewList}
              pinnedCrewTabIds={pinnedCrewTabsByCaptain[activeCaptain.jamId] ?? []}
              tasks={activeCaptainTasks}
              asks={activeCaptainAsks}
              worktrees={worktrees}
              settings={settings}
              models={allModels}
              bridgeStatus={store.status}
              bridgeOpen={bridgeOpen}
              bridgeTab={bridgeTab}
              subView={subView}
              isCompactViewport={isCompactBridgeViewport}
              canSplitSideBySide={canSplitSideBySide}
              rightPaneMode={activeRightPaneMode}
              splitCrewJam={activeSplitCrewJam}
              splitCrewSubView={activeSplitCrewSubView}
              onSubViewChange={setSubView}
              onToggleBridge={handleToggleBridge}
              onOpenBridge={handleOpenBridge}
              onBridgeTabChange={setBridgeTab}
              onRightPaneModeChange={handleRightPaneModeChange}
              onSelectCrew={handleCaptainSelectCrew}
              onSelectSplitCrew={handleSelectSplitCrew}
              onSplitSubViewChange={handleSplitSubViewChange}
              onSelectMainTabCrew={handleSelectMainTabCrew}
              onPinCrewTab={handlePinCrewTabCb}
              onUnpinCrewTab={handleUnpinCrewTabCb}
              onReorderPinnedCrewTabs={handleReorderPinnedCrewTabs}
              onBackToCaptain={handleBackToCaptain}
              onOpenDispatchCrew={handleWorkspaceOpenDispatchCrew}
              onOpenMergeModal={handleOpenMergeModal}
              onRequestArchiveCrew={handleRequestArchiveCrewCb}
              onOpenNeedsYou={handleSelectNeedsYou}
              onOpenSettings={handleOpenSettings}
              onReconnect={handleReconnect}
              onEditCaptain={handleEditCaptain}
              onGenUiAction={handleAppGenUiAction}
              onPreviewImage={handlePreviewImage}
            />
          ) : (
            <section className="capy-main-card">
              <header className="capy-card-header">
                <span className="capy-header-brand">
                  <IconBrandBadge size={17} />
                  <span>反重力舰队</span>
                </span>
              </header>

              <div className="empty-welcome">
                <div className="empty-welcome-emblem">
                  <IconAntigravityHelm size={52} />
                </div>
                <div className="empty-welcome-title">欢迎来到反重力舰队</div>
                <div className="empty-welcome-sub">
                  创建你的第一位常驻船长，由它通过官方 ACP 调度多船员并行开发、管理任务板与 Captain Drive，并在独立 Worktree 中安全验收合并代码；也可以随时秒开轻量独立会话。
                </div>

                {/* 舰队起步引导清单：Runtime 状态检查 → 选定工作区 → 创建首位船长 */}
                <div className="onboarding-checklist" aria-label="舰队起步引导清单">
                  <div className="onboarding-checklist-head">
                    <span>舰队起步引导清单</span>
                    <span className="onboarding-checklist-progress">
                      {(runtimeStatus?.acpReady && !runtimeStatus?.authRequired ? 1 : 0) +
                        (onboardingWorkspacePath ? 1 : 0)}{' '}
                      / 3 已就绪
                    </span>
                  </div>

                  {/* Step 1: Runtime 状态检查 */}
                  <div
                    className={`onboarding-step ${
                      runtimeStatus?.acpReady && !runtimeStatus?.authRequired
                        ? 'is-done'
                        : runtimeStatus?.authRequired || runtimeStatus?.error
                          ? 'is-warn'
                          : ''
                    }`}
                  >
                    <div className="onboarding-step-num">
                      {runtimeStatus?.acpReady && !runtimeStatus?.authRequired ? (
                        <IconCheck size={13} />
                      ) : (
                        <span>1</span>
                      )}
                    </div>
                    <div className="onboarding-step-body">
                      <div className="onboarding-step-title">Runtime 状态检查</div>
                      <div className="onboarding-step-desc">
                        {runtimeStatus?.acpReady && !runtimeStatus?.authRequired
                          ? `官方 Antigravity ACP 已就绪${runtimeStatus.acpVersion ? `（v${runtimeStatus.acpVersion}）` : ''}`
                          : runtimeStatus?.authRequired
                            ? 'Antigravity CLI 尚未登录，请执行 agy acp --login 后重测'
                            : runtimeStatus?.error || '正在检测或尚未配置 Antigravity ACP CLI'}
                      </div>
                    </div>
                    <div className="onboarding-step-actions">
                      <button
                        type="button"
                        className="btn sm"
                        disabled={probingRuntime}
                        onClick={() => void handleProbeRuntimeBanner()}
                      >
                        <IconRefresh size={11.5} />
                        <span>{probingRuntime ? '探测中…' : '重新探测'}</span>
                      </button>
                      {(!runtimeStatus?.acpReady || runtimeStatus?.authRequired) && (
                        <button type="button" className="btn sm" onClick={handleOpenSettings}>
                          <IconSettings size={11.5} />
                          <span>检查设置</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Step 2: 选定工作区 */}
                  <div className={`onboarding-step ${onboardingWorkspacePath ? 'is-done' : ''}`}>
                    <div className="onboarding-step-num">
                      {onboardingWorkspacePath ? <IconCheck size={13} /> : <span>2</span>}
                    </div>
                    <div className="onboarding-step-body">
                      <div className="onboarding-step-title">选定工作区（可选）</div>
                      <div className="onboarding-step-desc">
                        {onboardingWorkspacePath ? (
                          <code className="onboarding-ws-code" title={onboardingWorkspacePath}>
                            {onboardingWorkspacePath}
                          </code>
                        ) : (
                          '绑定本地代码仓库以启用多船员 Worktree、Git Diff 与合并验收；也可稍后绑定。'
                        )}
                      </div>
                      {!onboardingWorkspacePath && recentWorkspaces.length > 0 && (
                        <div className="onboarding-recent-chips">
                          {recentWorkspaces.slice(0, 3).map((ws) => (
                            <button
                              key={ws.path}
                              type="button"
                              className="onboarding-recent-chip"
                              title={ws.path}
                              onClick={() => setOnboardingWorkspacePath(ws.path)}
                            >
                              <IconFolder size={11} />
                              <span>{ws.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <div className="onboarding-step-actions">
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => void handlePickOnboardingWorkspace()}
                      >
                        <IconFolder size={11.5} />
                        <span>{onboardingWorkspacePath ? '更换目录' : '选择目录…'}</span>
                      </button>
                    </div>
                  </div>

                  {/* Step 3: 创建首位船长 */}
                  <div className="onboarding-step">
                    <div className="onboarding-step-num">
                      <span>3</span>
                    </div>
                    <div className="onboarding-step-body">
                      <div className="onboarding-step-title">创建首位船长</div>
                      <div className="onboarding-step-desc">
                        设置船长称号、头像与默认模型，开启舰队多智能体协作。
                      </div>
                    </div>
                    <div className="onboarding-step-actions">
                      <button
                        type="button"
                        className="btn sm primary"
                        onClick={handleOpenNewCaptainModal}
                      >
                        <IconPlus size={12} />
                        <span>创建首位船长</span>
                      </button>
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', gap: 10, marginTop: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={handleOpenNewCaptainModal}
                  >
                    <IconPlus size={14} />
                    <span>创建首位船长</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleCreateSession()}
                  >
                    <IconThread size={14} />
                    <span>新建独立会话</span>
                  </button>
                </div>
              </div>
            </section>
          )}
        </main>
      </div>

      <Modals
        modal={modal}
        jams={jams}
        captains={captains}
        tasks={tasks}
        settings={settings}
        models={allModels}
        recentWorkspaces={recentWorkspaces}
        onClose={() => setModal(null)}
        onCreatedCaptain={(captainId) => {
          setPinnedSessionTabIds((prev) => {
            if (!prev.includes(captainId)) return prev;
            const next = prev.filter((id) => id !== captainId);
            persistPinnedSessionTabs(next);
            return next;
          });
          handleSelectCaptain(captainId, true);
        }}
        onCreatedCrew={(captainId, crewJamId) => {
          handlePinCrewTab(captainId, crewJamId, !canSplitSideBySide);
          if (canSplitSideBySide) {
            setSplitCrewIdByCaptain((prev) => ({ ...prev, [captainId]: crewJamId }));
            setSplitCrewSubViewByCaptain((prev) => ({ ...prev, [captainId]: 'chat' }));
            setRightPaneModeByCaptain((prev) => ({ ...prev, [captainId]: 'crew' }));
            setBridgeOpen(true);
          }
        }}
        onSelectCrew={(captainId, crewJamId) => handleSelectCrew(captainId, crewJamId, false)}
        onOpenNeedsYou={handleSelectNeedsYou}
        onMerged={(msg) => toast.success(msg)}
        onArchived={(crewJamId) => {
          if (activeJamId === crewJamId && activeCaptainId) {
            setActiveJamId(activeCaptainId);
            setSubView('chat');
          }
          toast.info('船员已归档');
        }}
      />

      <EditCaptainModal
        captain={editingCaptain}
        open={Boolean(editingCaptain)}
        recentWorkspaces={recentWorkspaces}
        existingGroupTags={existingGroupTags}
        onClose={() => setEditingCaptainId(null)}
        onUpdated={(updated) => {
          toast.success(`已更新船长「${updated.alias}」资料`);
        }}
      />

      {lightboxImage && (
        <ImageLightbox
          src={lightboxImage.src}
          alt={lightboxImage.alt}
          localPath={lightboxImage.localPath}
          onClose={() => setLightboxImage(null)}
        />
      )}

      <CommandPalette
        open={cmdPaletteOpen}
        captains={captains}
        jams={jams}
        tasks={tasks}
        liveAskCount={liveAskCount}
        themePreference={themePreference}
        sidebarOpen={!sidebarFullyHidden && !sidebarCollapsed}
        sidebarViewMode={sidebarPrefs.mode ?? 'list'}
        sidebarFullyHidden={sidebarFullyHidden}
        bridgeOpen={bridgeOpen}
        canToggleBridge={viewMode === 'captain' && Boolean(activeCaptain)}
        models={allModels}
        defaultModel={settings?.defaultModel}
        onClose={() => setCmdPaletteOpen(false)}
        onSelectCaptain={handleSelectCaptain}
        onSelectCrew={(capId, crewId) => handleSelectCrew(capId, crewId, false)}
        onSelectSession={handleSelectSession}
        onSelectTask={handleSelectTask}
        onNewCaptain={handleOpenNewCaptainModal}
        onCreateSession={() => void handleCreateSession()}
        onOpenNeedsYou={handleSelectNeedsYou}
        onOpenSettings={handleOpenSettings}
        onToggleSidebar={handleToggleSidebar}
        onToggleSidebarHidden={handleToggleSidebarHidden}
        onSetSidebarViewMode={handleSetSidebarViewMode}
        onSetDefaultModel={handleSetDefaultModel}
        onToggleBridge={() => setBridgeOpen((v) => !v)}
        onSetTheme={handleSetTheme}
      />
    </div>
  );
};

export const App: React.FC = () => (
  <ToastProvider>
    <AppInner />
  </ToastProvider>
);
