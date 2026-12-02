import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  DEFAULT_THEME,
  mergeModelsWithCustom,
  type CaptainId,
  type CaptainMeta,
  type InterruptedNotice,
  type Jam,
  type JamId,
  type ShortcutAction,
  type TaskId,
  type ThemePreference,
  type ThreadCard,
  type WorktreeRecord,
} from '../shared/protocol';
import { bridge, type BridgeStoreState } from './bridge';
import { type BridgeTab } from './components/BridgePanel';
import { CaptainWorkspace } from './components/CaptainWorkspace';
import { CommandPalette } from './components/CommandPalette';
import {
  IconAlertTriangle,
  IconAntigravityHelm,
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
import { Modals, type ModalState } from './components/Modals';
import { NeedsYouInbox } from './components/NeedsYouInbox';
import { SessionWorkspace } from './components/SessionWorkspace';
import { SettingsView } from './components/SettingsView';
import { Sidebar, type SidebarViewMode } from './components/Sidebar';
import { formatAltShortcut, formatShortcut } from './platform';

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
const MAX_NAV_HISTORY = 50;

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

export const App: React.FC = () => {
  const [store, setStore] = useState<BridgeStoreState>(() => bridge.getState());
  const [pinnedCrewTabsByCaptain, setPinnedCrewTabsByCaptain] = useState<
    Record<CaptainId, JamId[]>
  >(() => loadPinnedCrewTabs());
  const [pinnedSessionTabIds, setPinnedSessionTabIds] = useState<JamId[]>(() =>
    loadPinnedSessionTabs(),
  );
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
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [pendingDroppedFolder, setPendingDroppedFolder] = useState<string | null>(null);
  const [bindingFolder, setBindingFolder] = useState(false);
  const [dismissedRuntimeKey, setDismissedRuntimeKey] = useState<string | null>(null);
  const [copiedLoginCmd, setCopiedLoginCmd] = useState(false);
  const [probingRuntime, setProbingRuntime] = useState(false);
  const [clearingInterrupted, setClearingInterrupted] = useState(false);
  const initializedRef = useRef(false);
  const pendingCreatedCaptainIdRef = useRef<CaptainId | null>(null);
  const seenCrewIdsByCaptainRef = useRef<Record<CaptainId, Set<JamId>>>({});
  const lastShortcutTsRef = useRef<number>(0);
  const prevViewportWidthRef = useRef<number>(viewportWidth);

  const isNarrowViewport = viewportWidth <= 900;
  const canSplitSideBySide = viewportWidth >= 1040;
  const isCompactBridgeViewport = viewportWidth < 1040;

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

  const snapshot = store.snapshot;
  const captains = snapshot?.captains ?? [];
  const jams = snapshot?.jams ?? [];
  const cards = snapshot?.cards ?? [];
  const tasks = snapshot?.tasks ?? [];
  const asks = snapshot?.asks ?? [];
  const worktrees = snapshot?.worktrees ?? [];
  const eventsByJam = snapshot?.eventsByJam ?? {};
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
      setWorkspaceNotice(null);
    },
    [navState.entries, isNavEntryValid, closeSidebarIfNarrow, jamsById],
  );

  const handleNavBack = useCallback(() => {
    if (prevValidNavIndex >= 0) {
      applyNavHistoryAt(prevValidNavIndex);
    }
  }, [prevValidNavIndex, applyNavHistoryAt]);

  const handleNavForward = useCallback(() => {
    if (nextValidNavIndex >= 0) {
      applyNavHistoryAt(nextValidNavIndex);
    }
  }, [nextValidNavIndex, applyNavHistoryAt]);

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

  // Lazy-load JSONL history events whenever activeJamId changes
  useEffect(() => {
    if (!snapshot || !activeJamId || !jamsById.has(activeJamId)) return;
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
      if (force) {
        pendingCreatedCaptainIdRef.current = captainId;
      }
      closeSidebarIfNarrow();
      setViewMode('captain');
      setActiveCaptainId(captainId);
      setActiveJamId(captainId);
      setSubView('chat');
      setWorkspaceNotice(null);
      pushNavHistory({
        viewMode: 'captain',
        captainId,
        sessionId: activeSessionId,
        jamId: captainId,
      });
    },
    [captainsById, jamsById, closeSidebarIfNarrow, activeSessionId, pushNavHistory],
  );

  const handleSelectCrew = useCallback(
    (captainId: CaptainId, crewJamId: JamId, openDiff = false) => {
      if (!captainsById.has(captainId) || !jamsById.has(crewJamId)) return;
      closeSidebarIfNarrow();
      setViewMode('captain');
      setActiveCaptainId(captainId);
      setWorkspaceNotice(null);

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
    },
    [
      captainsById,
      jamsById,
      closeSidebarIfNarrow,
      canSplitSideBySide,
      activeSessionId,
      pushNavHistory,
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
      setWorkspaceNotice(null);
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
      closeSidebarIfNarrow();
      setViewMode('session');
      setActiveSessionId(sessionJamId);
      setActiveJamId(sessionJamId);
      setSubView('chat');
      setWorkspaceNotice(null);
      pushNavHistory({
        viewMode: 'session',
        captainId: activeCaptainId,
        sessionId: sessionJamId,
        jamId: sessionJamId,
      });
    },
    [jamsById, pendingSessionJam, closeSidebarIfNarrow, activeCaptainId, pushNavHistory],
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
      setWorkspaceNotice(null);
      pushNavHistory({
        viewMode: 'session',
        captainId: activeCaptainId,
        sessionId: createdJam.id,
        jamId: createdJam.id,
      });
    } catch (err) {
      setWorkspaceNotice(
        `新建独立会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }, [activeCaptainId, closeSidebarIfNarrow, persistPinnedSessionTabs, pushNavHistory]);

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
        setWorkspaceNotice(null);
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
    closeSidebarIfNarrow();
    setViewMode('needs_you');
    pushNavHistory({
      viewMode: 'needs_you',
      captainId: activeCaptainId,
      sessionId: activeSessionId,
      jamId: activeJamId,
    });
  }, [closeSidebarIfNarrow, activeCaptainId, activeSessionId, activeJamId, pushNavHistory]);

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

  // Unified Shortcut Dispatcher (MyGo native `captain-shortcut` + DOM fallback)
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
          setSidebarOpen((v) => !v);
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
    [handleOpenSettings],
  );

  useEffect(() => {
    const unsubNative = bridge.onShortcut((ev) => {
      triggerShortcutAction(ev.action);
    });
    const handleKeyDown = (e: KeyboardEvent) => {
      const editable = isEditableEventTarget(e.target);

      // Browser/Capy-style Alt+Left / Alt+Right (and macOS Cmd+[ / Cmd+]) history navigation
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !editable) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          handleNavBack();
          return;
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault();
          handleNavForward();
          return;
        }
      }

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

      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();

      // Ctrl+K is globally available to open/close the command palette
      if (key === 'k') {
        e.preventDefault();
        triggerShortcutAction('command-palette');
        return;
      }

      // Never steal focus or override editing shortcuts inside inputs/textareas/contentEditable
      if (editable) return;

      if (key === 'n') {
        e.preventDefault();
        triggerShortcutAction('new-thread');
      } else if (key === 'b') {
        e.preventDefault();
        triggerShortcutAction('toggle-sidebar');
      } else if (key === ',') {
        e.preventDefault();
        triggerShortcutAction('open-settings');
      } else if (key === '/' || e.code === 'Slash') {
        e.preventDefault();
        triggerShortcutAction('toggle-shortcuts');
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unsubNative();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [triggerShortcutAction, handleNavBack, handleNavForward]);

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
      setWorkspaceNotice(
        viewMode === 'session'
          ? `已绑定当前会话工作区为「${folderName}」`
          : `已绑定当前船长工作区为「${folderName}」`,
      );
      setPendingDroppedFolder(null);
    } catch (err) {
      setWorkspaceNotice(
        `绑定工作区失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBindingFolder(false);
    }
  }, [pendingDroppedFolder, viewMode, activeCaptainId, activeSessionId]);

  const handleCopyLoginCmd = useCallback(() => {
    void copyCommandText('agy acp --login').then((ok) => {
      if (!ok) return;
      setCopiedLoginCmd(true);
      window.setTimeout(() => setCopiedLoginCmd(false), 1800);
    });
  }, []);

  const handleProbeRuntimeBanner = useCallback(async () => {
    setProbingRuntime(true);
    try {
      await bridge.probeRuntime({ fullAcp: true });
    } catch (err) {
      setWorkspaceNotice(`探测 ACP 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setProbingRuntime(false);
    }
  }, []);

  const handleClearInterruptedNotices = useCallback(async () => {
    setClearingInterrupted(true);
    try {
      await bridge.clearInterruptedNotices();
    } catch (err) {
      setWorkspaceNotice(`清除中断提示失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setClearingInterrupted(false);
    }
  }, []);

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
        setWorkspaceNotice(`已归档船员 ${crewJam.code}`);
      } catch (err) {
        setWorkspaceNotice(err instanceof Error ? err.message : String(err));
      }
    },
    [worktrees, activeJamId, activeCaptainId],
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
    void bridge.loadEvents(splitCrewLoadJamId).catch(() => undefined);
  }, [snapshot !== null, splitCrewLoadJamId]);

  const splitCrewJamUnread = Boolean(
    splitCrewLoadJamId && jamsById.get(splitCrewLoadJamId)?.unread,
  );
  useEffect(() => {
    if (!snapshot || !splitCrewLoadJamId || !splitCrewJamUnread) return;
    void bridge.markRead(splitCrewLoadJamId).catch(() => undefined);
  }, [snapshot !== null, splitCrewLoadJamId, splitCrewJamUnread]);

  // Loading / Waiting State before first snapshot arrives
  if (!snapshot) {
    return (
      <div className="app-shell">
        <header className="capy-window-strip app-drag-header">
          <div className="capy-strip-left no-drag">
            <span className="capy-header-brand">反重力舰队</span>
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
                    onClick={() => bridge.forceReconnect()}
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
            className={`capy-strip-icon-btn ${sidebarOpen ? 'active' : ''}`}
            title={
              sidebarOpen
                ? `收起左侧栏 (${formatShortcut('B')})`
                : `展开左侧栏 (${formatShortcut('B')})`
            }
            aria-label={sidebarOpen ? '收起左侧栏' : '展开左侧栏'}
            onClick={() => setSidebarOpen((v) => !v)}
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
            className="capy-strip-icon-btn"
            title={`命令面板 (${formatShortcut('K')})`}
            aria-label="打开命令面板"
            onClick={() => setCmdPaletteOpen(true)}
          >
            <IconSearch size={14} />
          </button>
        </div>
        <div className="capy-strip-spacer" />
      </header>

      {/* Global Top Status Strip (visible across 0-captain welcome, captain workspace, inbox, settings) */}
      {(showDisconnectedBanner ||
        showRuntimeBanner ||
        interruptedNotices.length > 0 ||
        pendingDroppedFolder) && (
        <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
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
                      {'（或 '}
                      <code>antigravity.exe acp --login</code>
                      {'）完成官方登录后重新探测'}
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

      {/* Canvas Body: Left Sidebar + Floating Rounded White Panels */}
      <div className={`capy-body-row ${!sidebarOpen || isNarrowViewport ? 'sidebar-closed' : ''}`}>
        {sidebarOpen && isNarrowViewport && (
          <div
            className="sidebar-backdrop"
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
        )}

        {sidebarOpen && (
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
            onSelectNeedsYou={handleSelectNeedsYou}
            onSelectCaptain={handleSelectCaptain}
            onSelectCrew={handleSelectCrew}
            onSelectSession={handleSelectSession}
            onNewCaptain={() => setModal({ type: 'new_captain' })}
            onCreateSession={() => void handleCreateSession()}
            onPromoteSession={handlePromoteSession}
            onOpenCommandPalette={() => setCmdPaletteOpen(true)}
            onOpenDispatchCrew={(captainId) => setModal({ type: 'dispatch_crew', captainId })}
            onRequestArchiveCrew={(crewJam) => void handleRequestArchiveCrew(crewJam)}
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
                sidebarOpen={sidebarOpen}
                onToggleSidebar={() => setSidebarOpen((v) => !v)}
                onOpenJam={(captainId, jamId) => {
                  const targetJam = jamsById.get(jamId);
                  if (targetJam && targetJam.role === 'session') {
                    handleSelectSession(jamId);
                  } else if (captainId === jamId) {
                    handleSelectCaptain(captainId);
                  } else {
                    handleSelectCrew(captainId, jamId, false);
                  }
                }}
              />
            </section>
          ) : viewMode === 'settings' ? (
            <SettingsView
              settings={settings}
              runtimeStatus={runtimeStatus}
              models={allModels}
              recentWorkspaces={recentWorkspaces}
              onSetTheme={handleSetTheme}
            />
          ) : viewMode === 'session' && activeSessionJam ? (
            <SessionWorkspace
              sessionJam={activeSessionJam}
              allSessions={allSessions}
              pinnedSessionTabIds={pinnedSessionTabIds}
              events={eventsByJam[activeSessionJam.id] ?? []}
              delta={store.deltas[activeSessionJam.id]}
              asks={activeSessionAsks}
              worktrees={worktrees}
              settings={settings}
              models={allModels}
              bridgeStatus={store.status}
              subView={subView}
              noticeMsg={workspaceNotice}
              onDismissNotice={() => setWorkspaceNotice(null)}
              onSubViewChange={setSubView}
              onSelectSession={handleSelectSession}
              onCreateSession={() => void handleCreateSession()}
              onPinSessionTab={(sessionJamId) => handlePinSessionTab(sessionJamId, true)}
              onUnpinSessionTab={handleUnpinSessionTab}
              onPromoteToCaptain={handlePromoteSession}
              onOpenNeedsYou={handleSelectNeedsYou}
              onOpenSettings={handleOpenSettings}
              onReconnect={() => bridge.forceReconnect()}
            />
          ) : activeCaptain && activeCaptainJam && activeJam ? (
            <CaptainWorkspace
              captain={activeCaptain}
              captainJam={activeCaptainJam}
              activeJam={activeJam}
              crewList={activeCaptainCrewList}
              pinnedCrewTabIds={pinnedCrewTabsByCaptain[activeCaptain.jamId] ?? []}
              tasks={activeCaptainTasks}
              events={eventsByJam[activeJam.id] ?? []}
              delta={store.deltas[activeJam.id]}
              eventsByJam={eventsByJam}
              deltas={store.deltas}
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
              noticeMsg={workspaceNotice}
              onDismissNotice={() => setWorkspaceNotice(null)}
              onSubViewChange={setSubView}
              onToggleBridge={() => setBridgeOpen((v) => !v)}
              onOpenBridge={(tab) => {
                if (tab) setBridgeTab(tab);
                setRightPaneModeByCaptain((prev) => ({
                  ...prev,
                  [activeCaptain.jamId]: 'bridge',
                }));
                setBridgeOpen(true);
              }}
              onBridgeTabChange={setBridgeTab}
              onRightPaneModeChange={(mode) => {
                setRightPaneModeByCaptain((prev) => ({
                  ...prev,
                  [activeCaptain.jamId]: mode,
                }));
                setBridgeOpen(true);
              }}
              onSelectCrew={(crewJamId, openDiff) =>
                handleSelectCrew(activeCaptain.jamId, crewJamId, openDiff)
              }
              onSelectSplitCrew={(crewJamId, openDiff) => {
                setSplitCrewIdByCaptain((prev) => ({
                  ...prev,
                  [activeCaptain.jamId]: crewJamId,
                }));
                if (openDiff !== undefined) {
                  setSplitCrewSubViewByCaptain((prev) => ({
                    ...prev,
                    [activeCaptain.jamId]: openDiff ? 'diff' : 'chat',
                  }));
                }
                setRightPaneModeByCaptain((prev) => ({
                  ...prev,
                  [activeCaptain.jamId]: 'crew',
                }));
                setBridgeOpen(true);
              }}
              onSplitSubViewChange={(view) =>
                setSplitCrewSubViewByCaptain((prev) => ({
                  ...prev,
                  [activeCaptain.jamId]: view,
                }))
              }
              onSelectMainTabCrew={(crewJamId, openDiff) =>
                handleSelectMainPinnedCrew(activeCaptain.jamId, crewJamId, openDiff)
              }
              onPinCrewTab={(capId, crewJamId) => handlePinCrewTab(capId, crewJamId, true)}
              onUnpinCrewTab={(crewJamId) => handleUnpinCrewTab(activeCaptain.jamId, crewJamId)}
              onBackToCaptain={() => handleSelectCaptain(activeCaptain.jamId)}
              onOpenDispatchCrew={(defaultTaskId?: TaskId) =>
                setModal({
                  type: 'dispatch_crew',
                  captainId: activeCaptain.jamId,
                  defaultTaskId,
                })
              }
              onOpenMergeModal={(worktree: WorktreeRecord, crewJam: Jam) =>
                setModal({ type: 'merge_worktree', worktree, crewJam })
              }
              onRequestArchiveCrew={(crewJam) => void handleRequestArchiveCrew(crewJam)}
              onOpenNeedsYou={handleSelectNeedsYou}
              onOpenSettings={handleOpenSettings}
              onReconnect={() => bridge.forceReconnect()}
            />
          ) : (
            <section className="capy-main-card">
              <header className="capy-card-header">
                <span className="capy-header-brand">反重力舰队</span>
              </header>

              <div className="empty-welcome">
                <div className="empty-welcome-emblem">
                  <IconAntigravityHelm size={52} />
                </div>
                <div className="empty-welcome-title">欢迎来到反重力舰队</div>
                <div className="empty-welcome-sub">
                  创建你的第一位常驻船长，由它通过官方 ACP 调度多船员并行开发、管理任务板与 Captain Drive，并在独立 Worktree 中安全验收合并代码；也可以随时秒开轻量独立会话。
                </div>
                <div style={{ display: 'flex', gap: 10, marginTop: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setModal({ type: 'new_captain' })}
                  >
                    <IconPlus size={14} />
                    <span>新建船长</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleCreateSession()}
                  >
                    <IconThread size={14} />
                    <span>新建独立会话</span>
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={handleOpenSettings}
                  >
                    检查 ACP 运行时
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
        onMerged={(msg) => setWorkspaceNotice(msg)}
        onArchived={(crewJamId) => {
          if (activeJamId === crewJamId && activeCaptainId) {
            setActiveJamId(activeCaptainId);
            setSubView('chat');
          }
          setWorkspaceNotice('船员已归档');
        }}
      />

      <CommandPalette
        open={cmdPaletteOpen}
        captains={captains}
        jams={jams}
        tasks={tasks}
        liveAskCount={liveAskCount}
        themePreference={themePreference}
        sidebarOpen={sidebarOpen}
        bridgeOpen={bridgeOpen}
        canToggleBridge={viewMode === 'captain' && Boolean(activeCaptain)}
        onClose={() => setCmdPaletteOpen(false)}
        onSelectCaptain={handleSelectCaptain}
        onSelectCrew={(capId, crewId) => handleSelectCrew(capId, crewId, false)}
        onSelectSession={handleSelectSession}
        onSelectTask={(capId) => {
          handleSelectCaptain(capId);
          setBridgeTab('tasks');
          setBridgeOpen(true);
        }}
        onNewCaptain={() => setModal({ type: 'new_captain' })}
        onCreateSession={() => void handleCreateSession()}
        onOpenNeedsYou={handleSelectNeedsYou}
        onOpenSettings={handleOpenSettings}
        onToggleSidebar={() => setSidebarOpen((v) => !v)}
        onToggleBridge={() => setBridgeOpen((v) => !v)}
        onSetTheme={handleSetTheme}
      />
    </div>
  );
};
