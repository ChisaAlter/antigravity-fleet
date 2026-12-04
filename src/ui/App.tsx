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
import { bridge, type BridgeStoreState } from './bridge';
import {
  canDispatchAppShortcut,
  findMatchingAppShortcut,
} from './shortcuts';
import type { BridgeTab } from './components/BridgePanel';
import type { GenUiHostAction } from './components/GenerativeUI';
import {
  HomeComposerStage,
  deleteHomeDraft,
  getHomeDraft,
  hasHomeDraft,
  patchHomeDraft,
  pruneHomeDrafts,
  type HomeComposerSubmitPayload,
  type HomeDraft,
} from './components/HomeComposerStage';
import {
  IconAlertTriangle,
  IconBrandBadge,
  IconCheck,
  IconChevLeft,
  IconChevRight,
  IconClose,
  IconCopy,
  IconFolder,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconSidebar,
} from './components/Icons';
import {
  WindowTabBar,
  closeLeftWindowTabs,
  closeOtherWindowTabs,
  closeRightWindowTabs,
  closeWindowTab,
  createNewSessionTab,
  createWindowTab,
  duplicateWindowTab,
  loadWindowTabs,
  openOrFocusWindowTab,
  persistWindowTabs,
  reconcileWindowTabsWithSnapshot,
  reorderWindowTabs,
  replaceWindowTabById,
  togglePinWindowTab,
  windowTabKey,
  type WindowTabRecord,
  type WindowTabTarget,
} from './components/chrome/WindowTabBar';
import type { ModalState } from './components/Modals';
import {
  SETTINGS_SECTIONS,
  type SettingsSectionId,
} from './components/settings/settingsHelpers';
import { SettingsSidebar } from './components/settings/SettingsSidebar';
import { Sidebar, type SidebarViewMode } from './components/Sidebar';
import { ToastProvider, useToast } from './components/Toast';
import { formatAltShortcut, formatShortcut, isMacOS } from './platform';
import { copyTextSafe } from './utils/dom';
import {
  loadLocalSidebarPrefs,
  pathBasename,
  sanitizeSidebarPrefs,
  saveLocalSidebarPrefs,
} from './utils/paths';

const loadCaptainWorkspace = () =>
  import('./components/CaptainWorkspace').then((m) => ({ default: m.CaptainWorkspace }));
const loadSessionWorkspace = () =>
  import('./components/SessionWorkspace').then((m) => ({ default: m.SessionWorkspace }));
const loadCommandPalette = () =>
  import('./components/CommandPalette').then((m) => ({ default: m.CommandPalette }));
const loadEditCaptainModal = () =>
  import('./components/EditCaptainModal').then((m) => ({ default: m.EditCaptainModal }));
const loadImageLightbox = () =>
  import('./components/ImageLightbox').then((m) => ({ default: m.ImageLightbox }));
const loadModals = () => import('./components/Modals').then((m) => ({ default: m.Modals }));
const loadNeedsYouInbox = () =>
  import('./components/NeedsYouInbox').then((m) => ({ default: m.NeedsYouInbox }));
const loadSettingsView = () =>
  import('./components/SettingsView').then((m) => ({ default: m.SettingsView }));
const loadRemotePairApprovalModal = () =>
  import('./components/settings/RemoteSection').then((m) => ({
    default: m.RemotePairApprovalModal,
  }));

const LazyCaptainWorkspace = React.lazy(loadCaptainWorkspace);
const LazySessionWorkspace = React.lazy(loadSessionWorkspace);
const LazyCommandPalette = React.lazy(loadCommandPalette);
const LazyEditCaptainModal = React.lazy(loadEditCaptainModal);
const LazyImageLightbox = React.lazy(loadImageLightbox);
const LazyModals = React.lazy(loadModals);
const LazyNeedsYouInbox = React.lazy(loadNeedsYouInbox);
const LazySettingsView = React.lazy(loadSettingsView);
const LazyRemotePairApprovalModal = React.lazy(loadRemotePairApprovalModal);

if (typeof window !== 'undefined') {
  const initialTabs = loadWindowTabs();
  const initialActive =
    (initialTabs.activeTabId
      ? initialTabs.tabs.find((t) => t.id === initialTabs.activeTabId)
      : initialTabs.tabs[0]) ?? null;
  if (initialActive?.target.kind === 'session') {
    void loadSessionWorkspace();
  } else if (!initialActive || initialActive.target.kind === 'captain') {
    void loadCaptainWorkspace();
  }
}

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

const PINNED_CREW_TABS_STORAGE_KEY = 'agy-captain-pinned-crew-tabs-v1';
const MAX_NAV_HISTORY = 50;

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

interface NavHistoryEntry {
  viewMode: SidebarViewMode;
  captainId: CaptainId | null;
  sessionId: JamId | null;
  jamId: JamId | null;
  tabId?: string | null;
}

interface NavHistoryState {
  entries: NavHistoryEntry[];
  cursor: number;
}

function isSameNavEntry(a: NavHistoryEntry, b: NavHistoryEntry): boolean {
  if (
    a.viewMode !== b.viewMode ||
    a.captainId !== b.captainId ||
    a.sessionId !== b.sessionId ||
    a.jamId !== b.jamId
  ) {
    return false;
  }
  if (a.viewMode === 'new_session') {
    return (a.tabId ?? null) === (b.tabId ?? null);
  }
  return true;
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

type PendingDropFolder = {
  sourceTabId: string | null;
  folder: string;
  targetViewMode: 'captain' | 'session';
  targetJamId: JamId;
  targetTitle: string;
};

const AppInner: React.FC = () => {
  const toast = useToast();
  const [store, setStore] = useState<BridgeStoreState>(() => bridge.getState());
  const [reconnectRemainingSec, setReconnectRemainingSec] = useState<number | null>(null);
  const [pinnedCrewTabsByCaptain, setPinnedCrewTabsByCaptain] = useState<
    Record<CaptainId, JamId[]>
  >(() => loadPinnedCrewTabs());
  const [tabStrip, setTabStrip] = useState<{
    tabs: WindowTabRecord[];
    activeTabId: string | null;
  }>(() => loadWindowTabs());
  const tabStripRef = useRef(tabStrip);
  tabStripRef.current = tabStrip;
  const globalDropSeqRef = useRef(0);
  const appliedFolderDropOrderByTabKeyRef = useRef<Map<string, number>>(new Map());
  const [localSidebarPrefs, setLocalSidebarPrefs] = useState<SidebarViewPrefs>(
    () => loadLocalSidebarPrefs() ?? {},
  );
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1360,
  );
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 768 : true,
  );
  const sidebarOpenRef = useRef(sidebarOpen);
  sidebarOpenRef.current = sidebarOpen;
  const userCollapsedSidebarRef = useRef(false);
  const autoCollapsedSidebarRef = useRef(
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  const closedTabsStackRef = useRef<WindowTabRecord[]>([]);
  const [sessionRightOpen, setSessionRightOpen] = useState<boolean>(false);
  const [bridgeOpen, setBridgeOpen] = useState<boolean>(false);
  const [bridgeTabByCaptain, setBridgeTabByCaptain] = useState<
    Record<CaptainId, BridgeTab>
  >({});
  const bridgeTabByCaptainRef = useRef(bridgeTabByCaptain);
  bridgeTabByCaptainRef.current = bridgeTabByCaptain;
  const [openBridgeTabsByCaptain, setOpenBridgeTabsByCaptain] = useState<
    Record<CaptainId, Array<Exclude<BridgeTab, 'overview'>>>
  >({});
  const [rightPaneModeByCaptain, setRightPaneModeByCaptain] = useState<
    Record<CaptainId, 'crew' | 'bridge'>
  >({});
  const rightPaneModeByCaptainRef = useRef(rightPaneModeByCaptain);
  rightPaneModeByCaptainRef.current = rightPaneModeByCaptain;
  const [openRightCrewIdsByCaptain, setOpenRightCrewIdsByCaptain] = useState<
    Record<CaptainId, JamId[]>
  >({});
  const openRightCrewIdsByCaptainRef = useRef(openRightCrewIdsByCaptain);
  openRightCrewIdsByCaptainRef.current = openRightCrewIdsByCaptain;
  const [splitCrewIdByCaptain, setSplitCrewIdByCaptain] = useState<
    Record<CaptainId, JamId | null>
  >({});
  const splitCrewIdByCaptainRef = useRef(splitCrewIdByCaptain);
  splitCrewIdByCaptainRef.current = splitCrewIdByCaptain;
  const [splitCrewSubViewByCaptain, setSplitCrewSubViewByCaptain] = useState<
    Record<CaptainId, 'chat' | 'diff'>
  >({});
  const [viewMode, setViewMode] = useState<SidebarViewMode>('captain');
  const [activeCaptainId, setActiveCaptainId] = useState<CaptainId | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<JamId | null>(null);
  const [activeJamId, setActiveJamId] = useState<JamId | null>(null);
  const [pendingSessionJam, setPendingSessionJam] = useState<Jam | null>(null);
  const pendingSessionJamRef = useRef(pendingSessionJam);
  pendingSessionJamRef.current = pendingSessionJam;
  const [navState, setNavState] = useState<NavHistoryState>({ entries: [], cursor: -1 });
  const [subView, setSubView] = useState<'chat' | 'diff'>('chat');
  const [modal, setModal] = useState<ModalState>(null);
  const [editingCaptainId, setEditingCaptainId] = useState<CaptainId | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{
    src: string;
    alt?: string;
    localPath?: string;
  } | null>(null);
  const [homeSubmittingByTabId, setHomeSubmittingByTabId] = useState<Record<string, boolean>>({});
  const homeSubmittingByTabIdRef = useRef(homeSubmittingByTabId);
  homeSubmittingByTabIdRef.current = homeSubmittingByTabId;
  const homeCreatedSessionByTabIdRef = useRef<
    Record<string, { jam: Jam; workspacePath: string }>
  >({});
  const [settingsSectionReq, setSettingsSectionReq] = useState<{
    section?: SettingsSectionId;
    nonce: number;
  }>({ nonce: 0 });
  const [activeSettingsSection, setActiveSettingsSection] = useState<SettingsSectionId>('general');
  const [settingsSearchQuery, setSettingsSearchQuery] = useState('');
  const [settingsSectionDirty, setSettingsSectionDirty] = useState<
    Record<SettingsSectionId, boolean>
  >({
    general: false,
    models: false,
    fleet: false,
    workflow: false,
    runtime: false,
    remote: false,
  });

  const activeWindowTab = useMemo(
    () => tabStrip.tabs.find((t) => t.id === tabStrip.activeTabId) ?? null,
    [tabStrip.tabs, tabStrip.activeTabId],
  );
  const activeHomeTabKey =
    activeWindowTab?.target.kind === 'new_session' ? activeWindowTab.id : '__home_fallback__';
  const activeHomeTabKeyRef = useRef(activeHomeTabKey);
  activeHomeTabKeyRef.current = activeHomeTabKey;

  const handleHomeWorkspacePathChange = useCallback((tabKey: string, nextPath: string) => {
    const cached = homeCreatedSessionByTabIdRef.current[tabKey];
    if (cached && cached.workspacePath !== nextPath.trim()) {
      delete homeCreatedSessionByTabIdRef.current[tabKey];
    }
  }, []);

  const updateHomeDraft = useCallback(
    (tabKey: string, patch: Partial<HomeDraft>) => {
      if (patch.workspacePath !== undefined) {
        handleHomeWorkspacePathChange(tabKey, patch.workspacePath);
      }
      patchHomeDraft(tabKey, patch);
    },
    [handleHomeWorkspacePathChange],
  );

  const hasDraftForTab = useCallback((tabId: string | null): boolean => hasHomeDraft(tabId), []);

  useEffect(() => {
    const validHomeTabIds = new Set(
      tabStrip.tabs.filter((t) => t.target.kind === 'new_session').map((t) => t.id),
    );
    validHomeTabIds.add('__home_fallback__');
    pruneHomeDrafts(validHomeTabIds);
    setHomeSubmittingByTabId((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (validHomeTabIds.has(k)) {
          next[k] = v;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const k of Object.keys(homeCreatedSessionByTabIdRef.current)) {
      if (!validHomeTabIds.has(k)) {
        delete homeCreatedSessionByTabIdRef.current[k];
      }
    }
  }, [tabStrip.tabs]);
  const [cmdPaletteOpen, setCmdPaletteOpen] = useState(false);
  const [pendingDroppedFolderByTabId, setPendingDroppedFolderByTabId] = useState<
    Record<string, PendingDropFolder>
  >({});
  const activeDropTabKey = tabStrip.activeTabId ?? '__no_tab__';
  const [bindingFolder, setBindingFolder] = useState(false);
  const [dismissedRuntimeKey, setDismissedRuntimeKey] = useState<string | null>(null);
  const [copiedLoginCmd, setCopiedLoginCmd] = useState(false);
  const [probingRuntime, setProbingRuntime] = useState(false);
  const [clearingInterrupted, setClearingInterrupted] = useState(false);
  const initializedRef = useRef(false);
  const latestSidebarPrefsRef = useRef<SidebarViewPrefs>(localSidebarPrefs);
  const sidebarPrefsSeqRef = useRef(0);
  const inFlightSidebarPrefsRef = useRef(0);
  const sidebarPrefsWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastServerSidebarPrefsKeyRef = useRef<string | null>(null);
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;
  const pendingCreatedCaptainIdRef = useRef<CaptainId | null>(null);
  const lastShortcutTsRef = useRef<number>(0);
  const prevViewportWidthRef = useRef<number>(viewportWidth);

  const isNarrowViewport = viewportWidth < 768;

  useEffect(() => {
    const handleResize = () => {
      const nextWidth = window.innerWidth;
      const prevWidth = prevViewportWidthRef.current;
      prevViewportWidthRef.current = nextWidth;
      setViewportWidth(nextWidth);
      if (prevWidth >= 768 && nextWidth < 768) {
        if (sidebarOpenRef.current) {
          autoCollapsedSidebarRef.current = true;
          setSidebarOpen(false);
        }
      } else if (prevWidth < 768 && nextWidth >= 768) {
        if (autoCollapsedSidebarRef.current && !userCollapsedSidebarRef.current) {
          autoCollapsedSidebarRef.current = false;
          setSidebarOpen(true);
        }
      }
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const closeSidebarIfNarrow = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth < 768) {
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
  const preloadedChunksRef = useRef(false);
  useEffect(() => {
    if (!snapshot || preloadedChunksRef.current) return;
    preloadedChunksRef.current = true;
    let idleId: number | null = null;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const settleTimer = window.setTimeout(() => {
      const warm = () => {
        void loadCommandPalette();
        void loadModals();
        void loadEditCaptainModal();
        void loadSettingsView();
        void loadNeedsYouInbox();
        void loadImageLightbox();
      };
      if (typeof w.requestIdleCallback === 'function') {
        idleId = w.requestIdleCallback(warm, { timeout: 2500 });
      } else {
        warm();
      }
    }, 1800);
    return () => {
      window.clearTimeout(settleTimer);
      if (idleId !== null && typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(idleId);
      }
    };
  }, [snapshot !== null]);
  const captains = snapshot?.captains ?? [];
  const jams = snapshot?.jams ?? [];
  const activeCaptainIdRef = useRef(activeCaptainId);
  activeCaptainIdRef.current = activeCaptainId;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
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

  const effectiveSidebarWidth =
    !sidebarOpen || isNarrowViewport
      ? 0
      : Math.min(330, Math.max(224, sidebarPrefs.widthPx ?? 240));
  const canSplitSideBySide = viewportWidth >= 768;
  const isCompactBridgeViewport = !canSplitSideBySide;

  const handleSidebarPrefsChange = useCallback((patch: Partial<SidebarViewPrefs>) => {
    const normalizedPatch: Partial<SidebarViewPrefs> =
      patch.mode === 'rail' ? { ...patch, mode: 'list' } : patch;
    if (normalizedPatch.mode) {
      setSidebarOpen(true);
    }
    const next: SidebarViewPrefs = { ...latestSidebarPrefsRef.current, ...normalizedPatch };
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
    setSidebarOpen((v) => {
      const next = !v;
      userCollapsedSidebarRef.current = !next;
      autoCollapsedSidebarRef.current = false;
      return next;
    });
  }, []);

  const handleSetSidebarViewMode = useCallback(
    (mode: SidebarLayoutMode) => {
      const targetMode = mode === 'rail' ? 'list' : mode;
      handleSidebarPrefsChange({ mode: targetMode });
      const label = targetMode === 'grid' ? '图标网格' : '列表';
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

  const handleSetJamMode = useCallback(
    async (jamId: JamId, mode: string) => {
      try {
        await bridge.setChatConfig(jamId, 'mode', mode);
        const labelMap: Record<string, string> = {
          auto: '全自动',
          'accept-edits': '自动允许编辑',
          default: '每次确认',
          plan: '只读规划',
        };
        toast.success(`已切换权限模式为「${labelMap[mode] ?? mode}」`);
      } catch (err) {
        toast.error(`切换权限模式失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [toast],
  );

  const jamsById = useMemo(() => new Map<JamId, Jam>(jams.map((j) => [j.id, j])), [jams]);
  const captainsById = useMemo(
    () => new Map<CaptainId, CaptainMeta>(captains.map((c) => [c.jamId, c])),
    [captains],
  );
  const jamsByIdRef = useRef(jamsById);
  jamsByIdRef.current = jamsById;
  const captainsByIdRef = useRef(captainsById);
  captainsByIdRef.current = captainsById;
  const cardsByJamId = useMemo(
    () => new Map<JamId, ThreadCard>(cards.map((c) => [c.jamId, c])),
    [cards],
  );

  const liveAskCount = useMemo(
    () => asks.filter((a) => a.status === 'live').length,
    [asks],
  );

  const liveAsksByJamId = useMemo(() => {
    const map = new Map<JamId, number>();
    for (const ask of asks) {
      if (ask.status !== 'live') continue;
      map.set(ask.jamId, (map.get(ask.jamId) ?? 0) + 1);
      if (ask.captainId && ask.captainId !== ask.jamId) {
        map.set(ask.captainId, (map.get(ask.captainId) ?? 0) + 1);
      }
    }
    return map;
  }, [asks]);

  useEffect(() => {
    persistWindowTabs(tabStrip.tabs, tabStrip.activeTabId);
  }, [tabStrip]);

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

  // Isolate dropped folder prompts by source tab and discard them whenever their tab closes or target changes.
  useEffect(() => {
    const activeTabRecord = tabStrip.activeTabId
      ? tabStrip.tabs.find((t) => t.id === tabStrip.activeTabId) ?? null
      : null;
    setPendingDroppedFolderByTabId((prev) => {
      if (Object.keys(prev).length === 0) return prev;
      let changed = false;
      const next: Record<string, PendingDropFolder> = {};
      for (const [key, item] of Object.entries(prev)) {
        const keep = (() => {
          if (item.sourceTabId !== null) {
            const srcTab = tabStrip.tabs.find((t) => t.id === item.sourceTabId);
            if (!srcTab) return false;
            if (item.targetViewMode === 'captain') {
              if (
                srcTab.target.kind !== 'captain' ||
                srcTab.target.captainId !== item.targetJamId
              ) {
                return false;
              }
            } else if (
              srcTab.target.kind !== 'session' ||
              srcTab.target.sessionId !== item.targetJamId
            ) {
              return false;
            }
          }
          if (item.sourceTabId === tabStrip.activeTabId) {
            if (viewMode !== item.targetViewMode) return false;
            if (item.targetViewMode === 'captain' && activeCaptainId !== item.targetJamId) {
              return false;
            }
            if (item.targetViewMode === 'session' && activeSessionId !== item.targetJamId) {
              return false;
            }
          } else if (
            item.sourceTabId === null &&
            activeTabRecord &&
            activeTabRecord.target.kind !== item.targetViewMode
          ) {
            return false;
          }
          if (item.targetViewMode === 'captain') {
            return captainsById.has(item.targetJamId);
          }
          const sessJam =
            jamsById.get(item.targetJamId) ??
            (pendingSessionJam?.id === item.targetJamId ? pendingSessionJam : null);
          return Boolean(sessJam && sessJam.status !== 'archived' && !sessJam.settledAt);
        })();
        if (keep) {
          next[key] = item;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [
    tabStrip.tabs,
    tabStrip.activeTabId,
    viewMode,
    activeCaptainId,
    activeSessionId,
    captainsById,
    jamsById,
    pendingSessionJam,
  ]);

  const activePendingDroppedFolder = useMemo(() => {
    const candidate = pendingDroppedFolderByTabId[activeDropTabKey];
    if (!candidate) return null;
    if (candidate.sourceTabId !== tabStrip.activeTabId) return null;
    if (candidate.targetViewMode !== viewMode) return null;
    if (candidate.targetViewMode === 'captain' && activeCaptainId !== candidate.targetJamId) {
      return null;
    }
    if (candidate.targetViewMode === 'session' && activeSessionId !== candidate.targetJamId) {
      return null;
    }
    return candidate;
  }, [
    pendingDroppedFolderByTabId,
    activeDropTabKey,
    tabStrip.activeTabId,
    viewMode,
    activeCaptainId,
    activeSessionId,
  ]);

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
      if (
        entry.viewMode === 'needs_you' ||
        entry.viewMode === 'settings' ||
        entry.viewMode === 'new_session'
      ) {
        return true;
      }
      if (entry.viewMode === 'session') {
        if (!entry.sessionId) return false;
        const j = jamsById.get(entry.sessionId);
        if (j && j.role === 'session' && j.status !== 'archived' && !j.settledAt) return true;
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
      tabId: tabStrip.activeTabId,
    }),
    [viewMode, activeCaptainId, activeSessionId, activeJamId, tabStrip.activeTabId],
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

  const activateWindowTarget = useCallback(
    (target: WindowTabTarget, recordHistory = true, explicitTabId?: string | null) => {
      closeSidebarIfNarrow();
      const targetTabId = explicitTabId !== undefined ? explicitTabId : tabStripRef.current.activeTabId;
      if (target.kind === 'captain') {
        void loadCaptainWorkspace();
        setViewMode('captain');
        setActiveCaptainId(target.captainId);
        setActiveJamId(target.captainId);
        setSubView('chat');
        if (recordHistory) {
          pushNavHistory({
            viewMode: 'captain',
            captainId: target.captainId,
            sessionId: activeSessionId,
            jamId: target.captainId,
            tabId: targetTabId,
          });
        }
      } else if (target.kind === 'session') {
        void loadSessionWorkspace();
        setViewMode('session');
        setActiveSessionId(target.sessionId);
        setActiveJamId(target.sessionId);
        setSubView('chat');
        if (recordHistory) {
          pushNavHistory({
            viewMode: 'session',
            captainId: activeCaptainId,
            sessionId: target.sessionId,
            jamId: target.sessionId,
            tabId: targetTabId,
          });
        }
      } else if (target.kind === 'new_session') {
        setViewMode('new_session');
        if (recordHistory) {
          pushNavHistory({
            viewMode: 'new_session',
            captainId: activeCaptainId,
            sessionId: activeSessionId,
            jamId: activeJamId,
            tabId: targetTabId,
          });
        }
      } else if (target.kind === 'needs_you') {
        setViewMode('needs_you');
        if (recordHistory) {
          pushNavHistory({
            viewMode: 'needs_you',
            captainId: activeCaptainId,
            sessionId: activeSessionId,
            jamId: activeJamId,
            tabId: targetTabId,
          });
        }
      } else if (target.kind === 'settings') {
        setViewMode('settings');
        if (recordHistory) {
          pushNavHistory({
            viewMode: 'settings',
            captainId: activeCaptainId,
            sessionId: activeSessionId,
            jamId: activeJamId,
            tabId: targetTabId,
          });
        }
      }
    },
    [activeCaptainId, activeJamId, activeSessionId, closeSidebarIfNarrow, pushNavHistory],
  );

  const applyNavHistoryAt = useCallback(
    (targetIdx: number) => {
      const entry = navState.entries[targetIdx];
      if (!entry || !isNavEntryValid(entry)) return;
      closeSidebarIfNarrow();
      setNavState((prev) => ({ ...prev, cursor: targetIdx }));
      setViewMode(entry.viewMode);
      if (entry.viewMode === 'captain' && entry.captainId) {
        void loadCaptainWorkspace();
        const resolvedJamId =
          entry.jamId && jamsById.has(entry.jamId) ? entry.jamId : entry.captainId;
        setActiveCaptainId(entry.captainId);
        setActiveJamId(resolvedJamId);
        setSubView('chat');
        setTabStrip((prev) =>
          openOrFocusWindowTab(
            prev.tabs,
            prev.activeTabId,
            {
              kind: 'captain',
              captainId: entry.captainId!,
            },
            hasDraftForTab(prev.activeTabId),
          ),
        );
      } else if (entry.viewMode === 'session' && entry.sessionId) {
        void loadSessionWorkspace();
        setActiveSessionId(entry.sessionId);
        setActiveJamId(entry.sessionId);
        setSubView('chat');
        setTabStrip((prev) =>
          openOrFocusWindowTab(
            prev.tabs,
            prev.activeTabId,
            {
              kind: 'session',
              sessionId: entry.sessionId!,
            },
            hasDraftForTab(prev.activeTabId),
          ),
        );
      } else if (entry.viewMode === 'new_session') {
        setTabStrip((prev) =>
          openOrFocusWindowTab(
            prev.tabs,
            prev.activeTabId,
            { kind: 'new_session' },
            hasDraftForTab(prev.activeTabId),
            entry.tabId ?? null,
          ),
        );
      } else if (entry.viewMode === 'needs_you') {
        setTabStrip((prev) =>
          openOrFocusWindowTab(
            prev.tabs,
            prev.activeTabId,
            { kind: 'needs_you' },
            hasDraftForTab(prev.activeTabId),
          ),
        );
      } else if (entry.viewMode === 'settings') {
        setTabStrip((prev) =>
          openOrFocusWindowTab(
            prev.tabs,
            prev.activeTabId,
            { kind: 'settings' },
            hasDraftForTab(prev.activeTabId),
          ),
        );
      }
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
      const reconciled = reconcileWindowTabsWithSnapshot(
        tabStripRef.current.tabs,
        tabStripRef.current.activeTabId,
        captainsById,
        jamsById,
        pendingSessionJam?.id,
        pendingCreatedCaptainIdRef.current,
      );
      if (reconciled.tabs.length > 0 && reconciled.activeTabId) {
        if (reconciled.changed) {
          setTabStrip({ tabs: reconciled.tabs, activeTabId: reconciled.activeTabId });
        }
        const activeTab = reconciled.tabs.find((t) => t.id === reconciled.activeTabId);
        if (activeTab) {
          activateWindowTarget(activeTab.target, true, activeTab.id);
          return;
        }
      }

      const firstCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
      if (firstCap && jamsById.has(firstCap.jamId)) {
        void loadCaptainWorkspace();
        const seeded = createWindowTab({ kind: 'captain', captainId: firstCap.jamId });
        setTabStrip({ tabs: [seeded], activeTabId: seeded.id });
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
        void loadSessionWorkspace();
        const firstSession = liveSessions[0];
        const seeded = createWindowTab({ kind: 'session', sessionId: firstSession.id });
        setTabStrip({ tabs: [seeded], activeTabId: seeded.id });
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
        const seeded = createNewSessionTab();
        setTabStrip({ tabs: [seeded], activeTabId: seeded.id });
        setViewMode('new_session');
        setActiveCaptainId(null);
        setActiveSessionId(null);
        setActiveJamId(null);
        pushNavHistory({
          viewMode: 'new_session',
          captainId: null,
          sessionId: null,
          jamId: null,
          tabId: seeded.id,
        });
      }
      return;
    }

    const reconciled = reconcileWindowTabsWithSnapshot(
      tabStripRef.current.tabs,
      tabStripRef.current.activeTabId,
      captainsById,
      jamsById,
      pendingSessionJam?.id,
      pendingCreatedCaptainIdRef.current,
    );
    if (reconciled.changed) {
      const prevActiveId = tabStripRef.current.activeTabId;
      let nextTabs = reconciled.tabs;
      let nextActiveId = reconciled.activeTabId;
      if (nextTabs.length === 0) {
        const fallbackCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
        if (fallbackCap && jamsById.has(fallbackCap.jamId)) {
          const seeded = createWindowTab({ kind: 'captain', captainId: fallbackCap.jamId });
          nextTabs = [seeded];
          nextActiveId = seeded.id;
        } else if (liveSessions[0]) {
          const seeded = createWindowTab({ kind: 'session', sessionId: liveSessions[0].id });
          nextTabs = [seeded];
          nextActiveId = seeded.id;
        } else {
          const seeded = createNewSessionTab();
          nextTabs = [seeded];
          nextActiveId = seeded.id;
        }
      }
      setTabStrip({ tabs: nextTabs, activeTabId: nextActiveId });
      if (nextActiveId && nextActiveId !== prevActiveId) {
        const nextTab = nextTabs.find((t) => t.id === nextActiveId);
        if (nextTab) {
          activateWindowTarget(nextTab.target, false);
          return;
        }
      }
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
          setTabStrip((prev) =>
            openOrFocusWindowTab(prev.tabs, prev.activeTabId, {
              kind: 'captain',
              captainId: fallbackCap.jamId,
            }),
          );
        } else if (liveSessions[0]) {
          setViewMode('session');
          setActiveCaptainId(null);
          setActiveSessionId(liveSessions[0].id);
          setActiveJamId(liveSessions[0].id);
          setSubView('chat');
          setTabStrip((prev) =>
            openOrFocusWindowTab(prev.tabs, prev.activeTabId, {
              kind: 'session',
              sessionId: liveSessions[0].id,
            }),
          );
        } else {
          setViewMode('new_session');
          setActiveCaptainId(null);
          setActiveSessionId(null);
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
      if (
        !activeSessionId ||
        !existing ||
        existing.role !== 'session' ||
        existing.status === 'archived' ||
        Boolean(existing.settledAt)
      ) {
        if (activeSessionId && captainsById.has(activeSessionId)) {
          setViewMode('captain');
          setActiveCaptainId(activeSessionId);
          setActiveSessionId(null);
          setActiveJamId(activeSessionId);
          setSubView('chat');
          setTabStrip((prev) =>
            openOrFocusWindowTab(prev.tabs, prev.activeTabId, {
              kind: 'captain',
              captainId: activeSessionId,
            }),
          );
          return;
        }
        const fallbackSession = liveSessions[0] ?? null;
        if (fallbackSession) {
          setActiveSessionId(fallbackSession.id);
          setActiveJamId(fallbackSession.id);
          setSubView('chat');
          setTabStrip((prev) =>
            openOrFocusWindowTab(prev.tabs, prev.activeTabId, {
              kind: 'session',
              sessionId: fallbackSession.id,
            }),
          );
        } else {
          const fallbackCap = liveCaptains[0] ?? snapshot.captains[0] ?? null;
          if (fallbackCap && jamsById.has(fallbackCap.jamId)) {
            setViewMode('captain');
            setActiveSessionId(null);
            setActiveCaptainId(fallbackCap.jamId);
            setActiveJamId(fallbackCap.jamId);
            setTabStrip((prev) =>
              openOrFocusWindowTab(prev.tabs, prev.activeTabId, {
                kind: 'captain',
                captainId: fallbackCap.jamId,
              }),
            );
          } else {
            setViewMode('new_session');
            setActiveSessionId(null);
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
    activateWindowTarget,
  ]);

  // Lazy-load JSONL history events whenever activeJamId changes (skip already hydrated streams)
  useEffect(() => {
    if (!snapshot || !activeJamId || !jamsById.has(activeJamId)) return;
    void bridge.ensureJamEventsLoaded(activeJamId);
  }, [snapshot !== null, activeJamId]);

  // Only invoke markRead when the active Jam actually has unread === true (avoid redundant state.json writes)
  const activeJamUnread = Boolean(activeJamId && jamsById.get(activeJamId)?.unread);
  useEffect(() => {
    if (!snapshot || !activeJamId || !activeJamUnread) return;
    void bridge.markRead(activeJamId).catch(() => undefined);
  }, [snapshot !== null, activeJamId, activeJamUnread]);

  const applyTabStripTransition = useCallback(
    (
      compute: (
        tabs: WindowTabRecord[],
        activeTabId: string | null,
      ) => { tabs: WindowTabRecord[]; activeTabId: string },
    ) => {
      const prev = tabStripRef.current;
      const next = compute(prev.tabs, prev.activeTabId);
      const nextIds = new Set(next.tabs.map((t) => t.id));
      const closed = prev.tabs.filter(
        (t) => !nextIds.has(t.id) && t.target.kind !== 'new_session',
      );
      if (closed.length > 0) {
        closedTabsStackRef.current = [...closedTabsStackRef.current, ...closed].slice(-25);
      }
      const nextActiveTab = next.tabs.find((t) => t.id === next.activeTabId) ?? null;
      const activeChanged = Boolean(nextActiveTab && next.activeTabId !== prev.activeTabId);
      setTabStrip(next);
      if (activeChanged && nextActiveTab) {
        activateWindowTarget(nextActiveTab.target, true, nextActiveTab.id);
      }
    },
    [activateWindowTarget],
  );

  // Navigation handlers
  const handleSelectCaptain = useCallback(
    (captainId: CaptainId, force = false) => {
      if (!force && (!captainsById.has(captainId) || !jamsById.has(captainId))) return;
      if (force) {
        pendingCreatedCaptainIdRef.current = captainId;
      }
      setTabStrip((prev) =>
        openOrFocusWindowTab(
          prev.tabs,
          prev.activeTabId,
          {
            kind: 'captain',
            captainId,
          },
          hasDraftForTab(prev.activeTabId),
        ),
      );
      activateWindowTarget({ kind: 'captain', captainId }, true);
    },
    [activateWindowTarget, captainsById, hasDraftForTab, jamsById],
  );

  const handleSelectCrew = useCallback(
    (captainId: CaptainId, crewJamId: JamId, openDiff = false) => {
      if (!captainsById.has(captainId) || !jamsById.has(crewJamId)) return;
      closeSidebarIfNarrow();
      setTabStrip((prev) =>
        openOrFocusWindowTab(
          prev.tabs,
          prev.activeTabId,
          {
            kind: 'captain',
            captainId,
          },
          hasDraftForTab(prev.activeTabId),
        ),
      );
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
    [
      captainsById,
      jamsById,
      closeSidebarIfNarrow,
      activeSessionId,
      pushNavHistory,
      hasDraftForTab,
    ],
  );

  const handleSelectMainPinnedCrew = useCallback(
    (captainId: CaptainId, crewJamId: JamId, openDiff = false) => {
      if (!captainsById.has(captainId) || !jamsById.has(crewJamId)) return;
      closeSidebarIfNarrow();
      setTabStrip((prev) =>
        openOrFocusWindowTab(
          prev.tabs,
          prev.activeTabId,
          {
            kind: 'captain',
            captainId,
          },
          hasDraftForTab(prev.activeTabId),
        ),
      );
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
    [
      captainsById,
      jamsById,
      closeSidebarIfNarrow,
      activeSessionId,
      pushNavHistory,
      hasDraftForTab,
    ],
  );

  const handleSelectSession = useCallback(
    (sessionJamId: JamId) => {
      const target = jamsById.get(sessionJamId);
      const isPending = pendingSessionJam?.id === sessionJamId;
      if (!isPending && (!target || target.role !== 'session')) return;
      setTabStrip((prev) =>
        openOrFocusWindowTab(
          prev.tabs,
          prev.activeTabId,
          {
            kind: 'session',
            sessionId: sessionJamId,
          },
          hasDraftForTab(prev.activeTabId),
        ),
      );
      activateWindowTarget({ kind: 'session', sessionId: sessionJamId }, true);
    },
    [activateWindowTarget, hasDraftForTab, jamsById, pendingSessionJam],
  );

  const handleOpenNewSessionTab = useCallback(() => {
    const existingEmptyHome = tabStripRef.current.tabs.find(
      (t) => t.target.kind === 'new_session' && !hasHomeDraft(t.id),
    );
    const nextStrip = openOrFocusWindowTab(
      tabStripRef.current.tabs,
      tabStripRef.current.activeTabId,
      { kind: 'new_session' },
      false,
      existingEmptyHome?.id ?? null,
    );
    tabStripRef.current = nextStrip;
    setTabStrip(nextStrip);
    activateWindowTarget({ kind: 'new_session' }, true, nextStrip.activeTabId);
  }, [activateWindowTarget]);

  const handleSelectWindowTab = useCallback(
    (tab: WindowTabRecord) => {
      if (tab.id === tabStripRef.current.activeTabId) {
        closeSidebarIfNarrow();
        return;
      }
      setTabStrip((prev) =>
        prev.tabs.some((t) => t.id === tab.id) ? { ...prev, activeTabId: tab.id } : prev,
      );
      activateWindowTarget(tab.target, true, tab.id);
    },
    [activateWindowTarget, closeSidebarIfNarrow],
  );

  const handleCloseWindowTab = useCallback(
    (tabId: string) => {
      applyTabStripTransition((tabs, activeId) => closeWindowTab(tabs, activeId, tabId));
    },
    [applyTabStripTransition],
  );

  const handleCloseOtherWindowTabs = useCallback(
    (tabId: string) => {
      applyTabStripTransition((tabs, activeId) => closeOtherWindowTabs(tabs, activeId, tabId));
    },
    [applyTabStripTransition],
  );

  const handleCloseLeftWindowTabs = useCallback(
    (tabId: string) => {
      applyTabStripTransition((tabs, activeId) => closeLeftWindowTabs(tabs, activeId, tabId));
    },
    [applyTabStripTransition],
  );

  const handleCloseRightWindowTabs = useCallback(
    (tabId: string) => {
      applyTabStripTransition((tabs, activeId) => closeRightWindowTabs(tabs, activeId, tabId));
    },
    [applyTabStripTransition],
  );

  const handleDuplicateWindowTab = useCallback(
    (tabId: string) => {
      applyTabStripTransition((tabs) => duplicateWindowTab(tabs, tabId));
    },
    [applyTabStripTransition],
  );

  const handleCopyWindowTabLink = useCallback(
    (tabId: string, label: string) => {
      const targetTab = tabStripRef.current.tabs.find((t) => t.id === tabId);
      const url = targetTab ? `capy://tab/${windowTabKey(targetTab.target)}` : 'capy://app';
      void copyTextSafe(url).then((ok) => {
        if (ok) {
          toast.success(`已复制「${label}」链接`);
        } else {
          toast.error('复制链接失败');
        }
      });
    },
    [toast],
  );

  const handleMoveWindowTabToNewWindow = useCallback(
    (tabId: string) => {
      const targetTab = tabStripRef.current.tabs.find((t) => t.id === tabId);
      if (!targetTab || typeof window === 'undefined') return;
      const baseHref = window.location.href.split('#')[0].split('?')[0];
      const nextUrl = `${baseHref}?tab=${encodeURIComponent(windowTabKey(targetTab.target))}`;
      const opened = window.open(nextUrl, '_blank', 'noopener');
      if (opened) {
        if (tabStripRef.current.tabs.length > 1 && !targetTab.pinned) {
          handleCloseWindowTab(tabId);
        }
      } else {
        toast.info('当前桌面窗口暂不支持独立弹窗拆出');
      }
    },
    [handleCloseWindowTab, toast],
  );

  const handleReopenClosedWindowTab = useCallback(() => {
    while (closedTabsStackRef.current.length > 0) {
      const popped = closedTabsStackRef.current.pop();
      if (!popped) break;
      const t = popped.target;
      if (t.kind === 'captain' && (!captainsById.has(t.captainId) || !jamsById.has(t.captainId))) {
        continue;
      }
      if (t.kind === 'session' && !jamsById.has(t.sessionId)) {
        continue;
      }
      setTabStrip((prev) =>
        openOrFocusWindowTab(prev.tabs, prev.activeTabId, popped.target, false),
      );
      activateWindowTarget(popped.target, true);
      return;
    }
    toast.info('没有可恢复的已关闭标签页');
  }, [activateWindowTarget, captainsById, jamsById, toast]);

  const handleTogglePinWindowTab = useCallback((tabId: string) => {
    setTabStrip((prev) => ({
      ...prev,
      tabs: togglePinWindowTab(prev.tabs, tabId),
    }));
  }, []);

  const handleReorderWindowTabs = useCallback(
    (sourceId: string, targetId: string, position: 'before' | 'after') => {
      setTabStrip((prev) => ({
        ...prev,
        tabs: reorderWindowTabs(prev.tabs, sourceId, targetId, position),
      }));
    },
    [],
  );

  const handleSubmitHomePrompt = useCallback(
    async (payload: HomeComposerSubmitPayload) => {
      const sourceTabId = tabStripRef.current.activeTabId;
      const sourceHomeKey = activeHomeTabKeyRef.current;
      if (homeSubmittingByTabIdRef.current[sourceHomeKey]) {
        return;
      }
      setHomeSubmittingByTabId((prev) => ({ ...prev, [sourceHomeKey]: true }));
      try {
        const wantWs = (payload.workspacePath || '').trim();
        const cached = homeCreatedSessionByTabIdRef.current[sourceHomeKey];
        let createdJam =
          cached?.jam?.id && cached.workspacePath === wantWs ? cached.jam : undefined;
        if (!createdJam) {
          delete homeCreatedSessionByTabIdRef.current[sourceHomeKey];
          const res = await bridge.createSession({
            workspacePath: wantWs || undefined,
            model: payload.model || undefined,
            acpThoughtLevel: payload.thoughtLevel || undefined,
            acpMode: payload.acpMode || undefined,
          });
          createdJam = res?.jam;
          if (!createdJam?.id) {
            throw new Error('创建会话失败：服务端未返回有效会话');
          }
          homeCreatedSessionByTabIdRef.current[sourceHomeKey] = {
            jam: createdJam,
            workspacePath: wantWs,
          };
        }
        await bridge.sendMessage({
          jamId: createdJam.id,
          text: payload.text,
          delivery: 'queue',
          ...(payload.attachments && payload.attachments.length > 0
            ? { attachments: payload.attachments }
            : {}),
          model: payload.model || undefined,
          acpThoughtLevel: payload.thoughtLevel || undefined,
          acpMode: payload.acpMode || undefined,
        });
        delete homeCreatedSessionByTabIdRef.current[sourceHomeKey];
        deleteHomeDraft(sourceHomeKey);
        const stillOnSource = tabStripRef.current.activeTabId === sourceTabId;
        setPendingSessionJam(createdJam);
        setTabStrip((prev) =>
          replaceWindowTabById(prev.tabs, prev.activeTabId, sourceTabId, {
            kind: 'session',
            sessionId: createdJam.id,
          }),
        );
        if (stillOnSource) {
          closeSidebarIfNarrow();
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
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        toast.error(`发送失败：${msg}`);
        throw err;
      } finally {
        setHomeSubmittingByTabId((prev) => {
          if (!(sourceHomeKey in prev)) return prev;
          const next = { ...prev };
          delete next[sourceHomeKey];
          return next;
        });
      }
    },
    [activeCaptainId, closeSidebarIfNarrow, pushNavHistory, toast],
  );

  const handlePromoteSession = useCallback((sessionJam: Jam) => {
    setModal({ type: 'promote_session', sessionJam });
  }, []);

  const handleSelectNeedsYou = useCallback(() => {
    setTabStrip((prev) =>
      openOrFocusWindowTab(
        prev.tabs,
        prev.activeTabId,
        { kind: 'needs_you' },
        hasDraftForTab(prev.activeTabId),
      ),
    );
    activateWindowTarget({ kind: 'needs_you' }, true);
  }, [activateWindowTarget, hasDraftForTab]);

  const handleOpenSettings = useCallback(
    (section?: SettingsSectionId) => {
      if (section) {
        setActiveSettingsSection(section);
        setSettingsSearchQuery('');
        setSettingsSectionReq((prev) => ({ section, nonce: prev.nonce + 1 }));
      }
      setTabStrip((prev) =>
        openOrFocusWindowTab(
          prev.tabs,
          prev.activeTabId,
          { kind: 'settings' },
          hasDraftForTab(prev.activeTabId),
        ),
      );
      activateWindowTarget({ kind: 'settings' }, true);
    },
    [activateWindowTarget, hasDraftForTab],
  );

  const handleExitSettings = useCallback(() => {
    for (let i = navState.cursor - 1; i >= 0; i -= 1) {
      const entry = navState.entries[i];
      if (entry && entry.viewMode !== 'settings' && isNavEntryValid(entry)) {
        applyNavHistoryAt(i);
        return;
      }
    }
    if (activeCaptainId && captainsById.has(activeCaptainId) && jamsById.has(activeCaptainId)) {
      const nextStrip = openOrFocusWindowTab(
        tabStripRef.current.tabs,
        tabStripRef.current.activeTabId,
        { kind: 'captain', captainId: activeCaptainId },
        false,
      );
      tabStripRef.current = nextStrip;
      setTabStrip(nextStrip);
      activateWindowTarget({ kind: 'captain', captainId: activeCaptainId }, true, nextStrip.activeTabId);
      return;
    }
    if (activeSessionId && jamsById.has(activeSessionId)) {
      const nextStrip = openOrFocusWindowTab(
        tabStripRef.current.tabs,
        tabStripRef.current.activeTabId,
        { kind: 'session', sessionId: activeSessionId },
        false,
      );
      tabStripRef.current = nextStrip;
      setTabStrip(nextStrip);
      activateWindowTarget({ kind: 'session', sessionId: activeSessionId }, true, nextStrip.activeTabId);
      return;
    }
    const existingEmptyHome = tabStripRef.current.tabs.find(
      (t) => t.target.kind === 'new_session' && !hasHomeDraft(t.id),
    );
    const nextStrip = openOrFocusWindowTab(
      tabStripRef.current.tabs,
      tabStripRef.current.activeTabId,
      { kind: 'new_session' },
      false,
      existingEmptyHome?.id ?? null,
    );
    tabStripRef.current = nextStrip;
    setTabStrip(nextStrip);
    activateWindowTarget({ kind: 'new_session' }, true, nextStrip.activeTabId);
  }, [
    navState,
    isNavEntryValid,
    applyNavHistoryAt,
    activeCaptainId,
    activeSessionId,
    captainsById,
    jamsById,
    activateWindowTarget,
  ]);

  const handleOpenSettingsDefault = useCallback(() => {
    handleOpenSettings();
  }, [handleOpenSettings]);

  const handleOpenRuntimeSettings = useCallback(() => {
    handleOpenSettings('runtime');
  }, [handleOpenSettings]);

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

  const stepRightPaneTab = useCallback(
    (delta: -1 | 1) => {
      if (viewModeRef.current !== 'captain' || !activeCaptainId) return;
      const secondaryTabs = openBridgeTabsByCaptain[activeCaptainId] ?? [];
      const crewIds = openRightCrewIdsByCaptainRef.current[activeCaptainId] ?? [];
      type RightEntry =
        | { kind: 'bridge'; tab: BridgeTab }
        | { kind: 'crew'; crewId: JamId };
      const entries: RightEntry[] = [
        { kind: 'bridge', tab: 'overview' },
        ...secondaryTabs.map((tab) => ({ kind: 'bridge' as const, tab })),
        ...crewIds.map((crewId) => ({ kind: 'crew' as const, crewId })),
      ];
      if (entries.length === 0) return;
      const curMode = rightPaneModeByCaptainRef.current[activeCaptainId] ?? 'bridge';
      const curBridgeTab = bridgeTabByCaptainRef.current[activeCaptainId] ?? 'overview';
      const curSplitCrew = splitCrewIdByCaptainRef.current[activeCaptainId];
      const curIdx = entries.findIndex((entry) =>
        curMode === 'crew'
          ? entry.kind === 'crew' && entry.crewId === curSplitCrew
          : entry.kind === 'bridge' && entry.tab === curBridgeTab,
      );
      const baseIdx = curIdx >= 0 ? curIdx : 0;
      const next = entries[(baseIdx + delta + entries.length) % entries.length];
      setBridgeOpen(true);
      if (next.kind === 'bridge') {
        setBridgeTabByCaptain((prev) => ({ ...prev, [activeCaptainId]: next.tab }));
        setRightPaneModeByCaptain((prev) => ({ ...prev, [activeCaptainId]: 'bridge' }));
      } else {
        setSplitCrewIdByCaptain((prev) => ({ ...prev, [activeCaptainId]: next.crewId }));
        setRightPaneModeByCaptain((prev) => ({ ...prev, [activeCaptainId]: 'crew' }));
      }
    },
    [activeCaptainId, openBridgeTabsByCaptain],
  );

  // Unified Shortcut Dispatcher (MyGo native `captain-shortcut` + Capy Wave 1 shortcuts)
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
          handleOpenSettingsDefault();
          break;
        case 'toggle-shortcuts':
          setModal((cur) => (cur?.type === 'shortcuts_help' ? null : { type: 'shortcuts_help' }));
          break;
      }
    },
    [handleOpenSettingsDefault, handleToggleSidebar],
  );

  useEffect(() => {
    const unsubNative = bridge.onShortcut((ev) => {
      triggerShortcutAction(ev.action);
    });
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      const editable = isEditableEventTarget(e.target);

      // Quick switch top tab (Mod+1..9) or fallback active captain slot
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key >= '1' &&
        e.key <= '9' &&
        canDispatchAppShortcut(e, { allowInEditable: true, allowInModal: false })
      ) {
        const slotIdx = Number(e.key) - 1;
        const winTabs = tabStripRef.current.tabs;
        if (winTabs.length > 1) {
          const targetTab = winTabs[slotIdx];
          if (targetTab) {
            e.preventDefault();
            handleSelectWindowTab(targetTab);
            return;
          }
        }
        const target = orderedActiveCaptains[slotIdx];
        if (target) {
          e.preventDefault();
          handleSelectCaptain(target.jamId);
          return;
        }
      }

      const matched = findMatchingAppShortcut(e, editable);
      if (!matched) return;
      if (
        !canDispatchAppShortcut(e, {
          allowInEditable: Boolean(matched.combo?.allowInEditable),
          allowInModal: matched.id === 'toggle-shortcuts',
        })
      ) {
        return;
      }

      switch (matched.id) {
        case 'new-captain':
          e.preventDefault();
          setCmdPaletteOpen(false);
          setModal({ type: 'new_captain' });
          break;
        case 'new-session':
          e.preventDefault();
          setCmdPaletteOpen(false);
          setModal({ type: 'new_session' });
          break;
        case 'new-tab':
          e.preventDefault();
          setCmdPaletteOpen(false);
          handleOpenNewSessionTab();
          break;
        case 'close-tab': {
          e.preventDefault();
          const current = tabStripRef.current;
          const activeTab = current.tabs.find((t) => t.id === current.activeTabId);
          if (
            activeTab &&
            !activeTab.pinned &&
            !(current.tabs.length === 1 && activeTab.target.kind === 'new_session')
          ) {
            handleCloseWindowTab(activeTab.id);
          }
          break;
        }
        case 'tab-reopen':
          e.preventDefault();
          handleReopenClosedWindowTab();
          break;
        case 'tab-close-others': {
          e.preventDefault();
          const activeId = tabStripRef.current.activeTabId;
          if (activeId) handleCloseOtherWindowTabs(activeId);
          break;
        }
        case 'tab-pin': {
          e.preventDefault();
          const activeId = tabStripRef.current.activeTabId;
          if (activeId) handleTogglePinWindowTab(activeId);
          break;
        }
        case 'tab-prev':
        case 'tab-next': {
          const tabs = tabStripRef.current.tabs;
          if (tabs.length > 1) {
            e.preventDefault();
            const curIdx = tabs.findIndex((t) => t.id === tabStripRef.current.activeTabId);
            const delta = matched.id === 'tab-prev' ? -1 : 1;
            const nextIdx = ((curIdx >= 0 ? curIdx : 0) + delta + tabs.length) % tabs.length;
            const nextTab = tabs[nextIdx];
            if (nextTab) handleSelectWindowTab(nextTab);
          }
          break;
        }
        case 'pane-tab-prev':
          e.preventDefault();
          stepRightPaneTab(-1);
          break;
        case 'pane-tab-next':
          e.preventDefault();
          stepRightPaneTab(1);
          break;
        case 'prev-tab':
          e.preventDefault();
          stepPendingAsks(-1);
          break;
        case 'next-tab':
          e.preventDefault();
          stepPendingAsks(1);
          break;
        case 'sidebar-mode':
          e.preventDefault();
          handleSetSidebarViewMode(latestSidebarPrefsRef.current.mode === 'grid' ? 'list' : 'grid');
          break;
        case 'pane-toggle':
          e.preventDefault();
          if (viewModeRef.current === 'captain') {
            setBridgeOpen((v) => !v);
          } else if (viewModeRef.current === 'session') {
            setSessionRightOpen((v) => !v);
          }
          break;
        case 'pane-fullscreen':
          e.preventDefault();
          if (viewModeRef.current === 'captain') {
            setBridgeOpen(true);
            window.dispatchEvent(new CustomEvent('captain-toggle-right-expand'));
          } else if (viewModeRef.current === 'session') {
            setSessionRightOpen(true);
            window.dispatchEvent(new CustomEvent('captain-toggle-right-expand'));
          }
          break;
        case 'diffs-open':
          if (viewModeRef.current === 'captain' || viewModeRef.current === 'session') {
            e.preventDefault();
            setSubView((prev) => (prev === 'diff' ? 'chat' : 'diff'));
          }
          break;
        case 'nav-back':
          e.preventDefault();
          handleNavBack();
          break;
        case 'nav-forward':
          e.preventDefault();
          handleNavForward();
          break;
        case 'focus-composer':
          e.preventDefault();
          if (viewModeRef.current === 'needs_you' || viewModeRef.current === 'settings') {
            if (activeCaptainId) handleSelectCaptain(activeCaptainId);
            else if (activeSessionId) handleSelectSession(activeSessionId);
            window.setTimeout(() => {
              window.dispatchEvent(new CustomEvent('captain-focus-composer'));
            }, 30);
          } else {
            window.dispatchEvent(new CustomEvent('captain-focus-composer'));
          }
          break;
        case 'composer-attach':
          e.preventDefault();
          document.querySelector<HTMLButtonElement>('.composer-plus-btn:not(:disabled)')?.click();
          window.dispatchEvent(new CustomEvent('captain-composer-attach'));
          break;
        case 'thread-stop': {
          const targetId =
            viewModeRef.current === 'session'
              ? activeSessionId
              : activeJamId || activeCaptainId;
          if (targetId) {
            e.preventDefault();
            void bridge.stopRun(targetId).then(
              () => toast.info('已发送停止生成指令'),
              (err) => toast.error(`停止失败：${err instanceof Error ? err.message : String(err)}`),
            );
          }
          break;
        }
        default:
          if (matched.action) {
            e.preventDefault();
            triggerShortcutAction(matched.action);
          }
          break;
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unsubNative();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    activeCaptainId,
    activeJamId,
    activeSessionId,
    handleCloseOtherWindowTabs,
    handleCloseWindowTab,
    handleNavBack,
    handleNavForward,
    handleOpenNewSessionTab,
    handleReopenClosedWindowTab,
    handleSelectCaptain,
    handleSelectSession,
    handleSelectWindowTab,
    handleSetSidebarViewMode,
    handleTogglePinWindowTab,
    orderedActiveCaptains,
    stepPendingAsks,
    stepRightPaneTab,
    toast,
    triggerShortcutAction,
  ]);

  // Shell-level folder drop interception via desktop.inspectPaths (distinguishes real dirs vs extensionless files)
  useEffect(() => {
    return bridge.setFileDropInterceptor(async (ev) => {
      const dropTabId = tabStripRef.current.activeTabId;
      const dropTabKey = dropTabId ?? '__no_tab__';
      const dropOrder = ++globalDropSeqRef.current;
      const dropHomeKey = activeHomeTabKeyRef.current;
      const dropViewMode = viewModeRef.current;
      const dropCaptainId = activeCaptainIdRef.current;
      const dropSessionId = activeSessionIdRef.current;
      const dropCaptain = dropCaptainId ? captainsByIdRef.current.get(dropCaptainId) ?? null : null;
      const dropSessionJam = dropSessionId
        ? jamsByIdRef.current.get(dropSessionId) ??
          (pendingSessionJamRef.current?.id === dropSessionId ? pendingSessionJamRef.current : null)
        : null;
      const hitDropEl =
        typeof ev.x === 'number' && typeof ev.y === 'number' && typeof document !== 'undefined'
          ? document.elementFromPoint(ev.x, ev.y)
          : null;
      const hitDropJamId =
        hitDropEl?.closest<HTMLElement>('[data-drop-jam-id]')?.getAttribute('data-drop-jam-id')?.trim() || '';
      const modalHit =
        typeof document !== 'undefined'
          ? Boolean(
              hitDropEl
                ? hitDropEl.closest('[role="dialog"]:not([aria-hidden="true"]), .modal-overlay, .modal-backdrop')
                : document.querySelector('[role="dialog"]:not([aria-hidden="true"]), .modal-overlay, .modal-backdrop'),
            )
          : false;
      if (modalHit && !hitDropJamId) {
        return ev.paths;
      }
      const focusedDropJamId =
        !hitDropJamId && typeof document !== 'undefined'
          ? document.activeElement?.closest<HTMLElement>('[data-drop-jam-id]')?.getAttribute('data-drop-jam-id')?.trim() || ''
          : '';
      const activePaneFallbackJamId =
        dropViewMode === 'captain'
          ? dropCaptainId
          : dropViewMode === 'session'
            ? dropSessionId
            : null;
      const dropTargetJamId = hitDropJamId || (modalHit ? null : focusedDropJamId || activePaneFallbackJamId);

      const folderPaths: string[] = [];
      const filePaths: string[] = [];
      try {
        const res = await bridge.inspectPaths(ev.paths);
        const byPath = new Map((res.items ?? []).map((it) => [it.path, it]));
        for (const raw of ev.paths) {
          const stat = byPath.get(raw);
          if (stat?.exists && stat.isDir) {
            folderPaths.push(raw);
          } else {
            filePaths.push(raw);
          }
        }
      } catch {
        for (const raw of ev.paths) {
          if (looksLikeFolderPath(raw)) {
            folderPaths.push(raw);
          } else {
            filePaths.push(raw);
          }
        }
      }

      const homeKeyStillValid =
        dropHomeKey === '__home_fallback__' ||
        tabStripRef.current.tabs.some((t) => t.id === dropHomeKey);
      const stillOnDropTarget =
        tabStripRef.current.activeTabId === dropTabId &&
        viewModeRef.current === dropViewMode &&
        (dropViewMode !== 'captain' || activeCaptainIdRef.current === dropCaptainId) &&
        (dropViewMode !== 'session' || activeSessionIdRef.current === dropSessionId);
      const dropTabRecord = dropTabId
        ? tabStripRef.current.tabs.find((t) => t.id === dropTabId) ?? null
        : null;
      const dropTabStillMatchesTarget = dropTabId
        ? Boolean(
            dropTabRecord &&
              ((dropViewMode === 'captain' &&
                dropTabRecord.target.kind === 'captain' &&
                dropTabRecord.target.captainId === dropCaptainId) ||
                (dropViewMode === 'session' &&
                  dropTabRecord.target.kind === 'session' &&
                  dropTabRecord.target.sessionId === dropSessionId)),
          )
        : stillOnDropTarget;

      if (folderPaths.length > 0) {
        const prevAppliedFolderOrder =
          appliedFolderDropOrderByTabKeyRef.current.get(dropTabKey) ?? 0;
        if (dropOrder >= prevAppliedFolderOrder) {
          appliedFolderDropOrderByTabKeyRef.current.set(dropTabKey, dropOrder);
          const firstFolder = folderPaths[0];
          if (dropViewMode === 'new_session') {
            setPendingDroppedFolderByTabId((prev) => {
              if (!(dropTabKey in prev)) return prev;
              const next = { ...prev };
              delete next[dropTabKey];
              return next;
            });
            if (homeKeyStillValid) {
              if (/(?:^|[\\/])\.[^\\/]+(?:[\\/]|$)/.test(firstFolder)) {
                toast.warning('不支持将 .git/.agents 等隐藏点目录绑定为工作区');
              } else {
                updateHomeDraft(dropHomeKey, { workspacePath: firstFolder });
                const folderName = pathBasename(firstFolder) || firstFolder;
                toast.success(`已选定工作区「${folderName}」`);
              }
            }
          } else if (dropViewMode === 'captain' && dropCaptain) {
            if (dropTabStillMatchesTarget && captainsByIdRef.current.has(dropCaptain.jamId)) {
              setPendingDroppedFolderByTabId((prev) => ({
                ...prev,
                [dropTabKey]: {
                  sourceTabId: dropTabId,
                  folder: firstFolder,
                  targetViewMode: 'captain',
                  targetJamId: dropCaptain.jamId,
                  targetTitle: dropCaptain.alias || dropCaptain.jamId,
                },
              }));
            }
          } else if (dropViewMode === 'session' && dropSessionJam) {
            const liveSess =
              jamsByIdRef.current.get(dropSessionJam.id) ??
              (pendingSessionJamRef.current?.id === dropSessionJam.id
                ? pendingSessionJamRef.current
                : null);
            if (
              dropTabStillMatchesTarget &&
              liveSess &&
              liveSess.status !== 'archived' &&
              !liveSess.settledAt
            ) {
              setPendingDroppedFolderByTabId((prev) => ({
                ...prev,
                [dropTabKey]: {
                  sourceTabId: dropTabId,
                  folder: firstFolder,
                  targetViewMode: 'session',
                  targetJamId: dropSessionJam.id,
                  targetTitle: dropSessionJam.title || dropSessionJam.code || '当前会话',
                },
              }));
            }
          } else if (stillOnDropTarget) {
            setModal({ type: 'new_captain', initialWorkspacePath: firstFolder });
          }
        }
      }

      if (dropViewMode === 'new_session' && filePaths.length > 0) {
        if (homeKeyStillValid) {
          const refs = filePaths.map((p) => `@${p}`).join(' ');
          patchHomeDraft(dropHomeKey, (cur) => ({
            ...cur,
            text: cur.text.trim() ? `${cur.text.trimEnd()} ${refs} ` : `${refs} `,
          }));
        }
        return [];
      }

      if (filePaths.length > 0) {
        if (dropTargetJamId) {
          bridge.enqueueDroppedFilesForJam(dropTargetJamId, filePaths);
          return [];
        }
        if (!stillOnDropTarget) {
          return [];
        }
      }

      return filePaths;
    });
  }, [toast, updateHomeDraft]);

  const handleBindDroppedFolder = useCallback(async () => {
    const drop = activePendingDroppedFolder;
    if (!drop) return;
    const dropKey = drop.sourceTabId ?? '__no_tab__';
    setBindingFolder(true);
    try {
      await bridge.setWorkspace(drop.targetJamId, drop.folder);
      const folderName = pathBasename(drop.folder) || drop.folder;
      toast.success(
        drop.targetViewMode === 'session'
          ? `已绑定当前会话工作区为「${folderName}」`
          : `已绑定当前船长工作区为「${folderName}」`,
      );
      setPendingDroppedFolderByTabId((prev) => {
        if (prev[dropKey] !== drop) return prev;
        const next = { ...prev };
        delete next[dropKey];
        return next;
      });
    } catch (err) {
      toast.error(
        `绑定工作区失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBindingFolder(false);
    }
  }, [activePendingDroppedFolder, toast]);

  const handleCopyLoginCmd = useCallback(() => {
    void copyTextSafe('agy acp --login').then((ok) => {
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
    setOpenRightCrewIdsByCaptain((prev) => {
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
      return changed ? next : prev;
    });
    setSplitCrewIdByCaptain((prev) => {
      let changed = false;
      const next: Record<CaptainId, JamId | null> = {};
      for (const [capId, id] of Object.entries(prev)) {
        if (!captainsById.has(capId)) {
          changed = true;
          continue;
        }
        if (id) {
          const j = jamsById.get(id);
          if (!j || j.role !== 'crew' || j.captainId !== capId) {
            next[capId] = null;
            changed = true;
            continue;
          }
        }
        next[capId] = id;
      }
      return changed ? next : prev;
    });
  }, [snapshot, captainsById, jamsById, persistPinnedCrewTabs]);

  const cleanupArchivedCrewView = useCallback(
    (crewJamId: JamId) => {
      if (activeJamId === crewJamId && activeCaptainId) {
        setActiveJamId(activeCaptainId);
        setSubView('chat');
      }
      setPinnedCrewTabsByCaptain((prev) => {
        let changed = false;
        const next: Record<CaptainId, JamId[]> = {};
        for (const [capId, ids] of Object.entries(prev)) {
          const kept = ids.filter((id) => id !== crewJamId);
          if (kept.length !== ids.length) changed = true;
          if (kept.length > 0) next[capId] = kept;
        }
        if (!changed) return prev;
        persistPinnedCrewTabs(next);
        return next;
      });
      const fallbackCrewByCaptain: Record<CaptainId, JamId | null> = {};
      setOpenRightCrewIdsByCaptain((prev) => {
        let changed = false;
        const next: Record<CaptainId, JamId[]> = {};
        for (const [capId, ids] of Object.entries(prev)) {
          const kept = ids.filter((id) => id !== crewJamId);
          if (kept.length !== ids.length) changed = true;
          if (kept.length > 0) {
            next[capId] = kept;
            fallbackCrewByCaptain[capId] = kept[0];
          } else {
            fallbackCrewByCaptain[capId] = null;
          }
        }
        return changed ? next : prev;
      });
      setSplitCrewIdByCaptain((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [capId, boundId] of Object.entries(next)) {
          if (boundId === crewJamId) {
            next[capId] = fallbackCrewByCaptain[capId] ?? null;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
      setRightPaneModeByCaptain((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [capId, boundId] of Object.entries(splitCrewIdByCaptainRef.current)) {
          if (boundId === crewJamId && next[capId] === 'crew' && !fallbackCrewByCaptain[capId]) {
            next[capId] = 'bridge';
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    },
    [activeJamId, activeCaptainId, persistPinnedCrewTabs],
  );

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
          if (dirty.total > 0 || (dirty.unmergedCommits ?? 0) > 0 || dirty.unmergedCommitsUnknown) {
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
          // If dirty check fails, keep non-forced archive and catch WORKTREE_DIRTY below
        }
      }

      try {
        await bridge.archiveCrew(
          crewJam.id,
          hasCleanActiveWorktree ? { force: false, discardWorktree: true } : false,
        );
        cleanupArchivedCrewView(crewJam.id);
        toast.success(`已归档船员 ${crewJam.code}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (wt && wt.status === 'active' && /(未提交|未合入|WORKTREE_DIRTY|dirty|discardWorktree)/i.test(msg)) {
          try {
            const dirty = await bridge.checkWorktreeDirty({
              worktreeId: wt.id,
              jamId: crewJam.id,
            });
            setModal({
              type: 'confirm_dirty_archive',
              crewJam,
              worktree: wt,
              dirty,
            });
            return;
          } catch {
            setModal({
              type: 'confirm_dirty_archive',
              crewJam,
              worktree: wt,
              dirty: {
                modified: 0,
                untracked: 0,
                total: 0,
                files: [],
                unmergedCommits: 0,
                unmergedCommitsUnknown: true,
                unmergedCommitsError: msg,
              },
            });
            return;
          }
        }
        toast.error(msg);
      }
    },
    [worktrees, cleanupArchivedCrewView, toast],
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

  const activeOpenBridgeTabs = useMemo(() => {
    if (!activeCaptain) return [] as Array<Exclude<BridgeTab, 'overview'>>;
    return openBridgeTabsByCaptain[activeCaptain.jamId] ?? [];
  }, [activeCaptain, openBridgeTabsByCaptain]);

  const activeOpenRightCrewIds = useMemo(() => {
    if (!activeCaptain) return [] as JamId[];
    const validIds = new Set(activeCaptainCrewList.map((c) => c.id));
    return (openRightCrewIdsByCaptain[activeCaptain.jamId] ?? []).filter((id) => validIds.has(id));
  }, [activeCaptain, activeCaptainCrewList, openRightCrewIdsByCaptain]);

  const activeSplitCrewJam = useMemo(() => {
    if (!activeCaptain) return null;
    const capId = activeCaptain.jamId;
    const boundId = splitCrewIdByCaptain[capId];
    if (boundId) {
      const found = activeCaptainCrewList.find((c) => c.id === boundId);
      if (found) return found;
    }
    for (const id of activeOpenRightCrewIds) {
      const found = activeCaptainCrewList.find((c) => c.id === id);
      if (found) return found;
    }
    return null;
  }, [activeCaptain, activeCaptainCrewList, activeOpenRightCrewIds, splitCrewIdByCaptain]);

  const activeBridgeTab: BridgeTab = useMemo(() => {
    if (!activeCaptain) return 'overview';
    const raw = bridgeTabByCaptain[activeCaptain.jamId] ?? 'overview';
    if (raw === 'overview' || activeOpenBridgeTabs.includes(raw)) return raw;
    return 'overview';
  }, [activeCaptain, activeOpenBridgeTabs, bridgeTabByCaptain]);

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
    void bridge.ensureJamEventsLoaded(splitCrewLoadJamId);
  }, [snapshot !== null, splitCrewLoadJamId]);

  const splitCrewJamUnread = Boolean(
    splitCrewLoadJamId && jamsById.get(splitCrewLoadJamId)?.unread,
  );
  useEffect(() => {
    if (!snapshot || !splitCrewLoadJamId || !splitCrewJamUnread) return;
    void bridge.markRead(splitCrewLoadJamId).catch(() => undefined);
  }, [snapshot !== null, splitCrewLoadJamId, splitCrewJamUnread]);

  const handleReconnect = useCallback(() => bridge.forceReconnect(), []);
  const handleOpenNewCaptainModal = useCallback(
    () => setModal({ type: 'new_captain' }),
    [],
  );
  const handlePickOnboardingWorkspace = useCallback(async () => {
    const tabKey = activeHomeTabKeyRef.current;
    const curWs = getHomeDraft(tabKey).workspacePath;
    try {
      const picked = await bridge.pickFolder(
        curWs || undefined,
        '选择舰队默认工作区目录',
      );
      if (picked) {
        updateHomeDraft(tabKey, { workspacePath: picked });
        const name = pathBasename(picked) || picked;
        toast.success(`已选定工作区「${name}」`);
      }
    } catch (err) {
      toast.error(`选择目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [toast, updateHomeDraft]);
  const handleOpenCommandPalette = useCallback(() => setCmdPaletteOpen(true), []);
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

  const handleBridgeTabChange = useCallback(
    (tab: BridgeTab) => {
      if (!activeCaptainId) return;
      setBridgeTabByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: tab,
      }));
      if (tab !== 'overview') {
        setOpenBridgeTabsByCaptain((prev) => {
          const list = prev[activeCaptainId] ?? [];
          if (list.includes(tab)) return prev;
          return { ...prev, [activeCaptainId]: [...list, tab] };
        });
      }
      setRightPaneModeByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: 'bridge',
      }));
    },
    [activeCaptainId],
  );

  const handleCloseBridgeTab = useCallback(
    (tab: Exclude<BridgeTab, 'overview'>) => {
      if (!activeCaptainId) return;
      setOpenBridgeTabsByCaptain((prev) => {
        const list = prev[activeCaptainId] ?? [];
        if (!list.includes(tab)) return prev;
        const nextList = list.filter((t) => t !== tab);
        const next = { ...prev };
        if (nextList.length > 0) next[activeCaptainId] = nextList;
        else delete next[activeCaptainId];
        return next;
      });
      if ((bridgeTabByCaptainRef.current[activeCaptainId] ?? 'overview') === tab) {
        setBridgeTabByCaptain((prev) => ({
          ...prev,
          [activeCaptainId]: 'overview',
        }));
      }
    },
    [activeCaptainId],
  );

  const handleOpenBridge = useCallback(
    (tab?: BridgeTab) => {
      if (!activeCaptainId) return;
      const targetTab = tab ?? bridgeTabByCaptainRef.current[activeCaptainId] ?? 'overview';
      setBridgeTabByCaptain((prev) => ({
        ...prev,
        [activeCaptainId]: targetTab,
      }));
      if (targetTab !== 'overview') {
        setOpenBridgeTabsByCaptain((prev) => {
          const list = prev[activeCaptainId] ?? [];
          if (list.includes(targetTab)) return prev;
          return { ...prev, [activeCaptainId]: [...list, targetTab] };
        });
      }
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
      setOpenRightCrewIdsByCaptain((prev) => {
        const list = prev[activeCaptainId] ?? [];
        if (list.includes(crewJamId)) return prev;
        return { ...prev, [activeCaptainId]: [...list, crewJamId] };
      });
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

  const handleCloseRightCrewTab = useCallback(
    (crewJamId: JamId) => {
      if (!activeCaptainId) return;
      const curList = openRightCrewIdsByCaptainRef.current[activeCaptainId] ?? [];
      if (!curList.includes(crewJamId)) return;
      const nextList = curList.filter((id) => id !== crewJamId);
      setOpenRightCrewIdsByCaptain((prev) => {
        const next = { ...prev };
        if (nextList.length > 0) next[activeCaptainId] = nextList;
        else delete next[activeCaptainId];
        return next;
      });
      if (splitCrewIdByCaptainRef.current[activeCaptainId] === crewJamId) {
        const fallbackCrewId = nextList[nextList.length - 1] ?? null;
        setSplitCrewIdByCaptain((prev) => ({
          ...prev,
          [activeCaptainId]: fallbackCrewId,
        }));
        if (!fallbackCrewId && rightPaneModeByCaptainRef.current[activeCaptainId] === 'crew') {
          setRightPaneModeByCaptain((prev) => ({
            ...prev,
            [activeCaptainId]: 'bridge',
          }));
          setBridgeTabByCaptain((prev) => ({
            ...prev,
            [activeCaptainId]: prev[activeCaptainId] ?? 'overview',
          }));
        }
      }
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
  const handleSelectTask = useCallback(
    (capId: CaptainId, taskId?: TaskId) => {
      handleSelectCaptain(capId);
      setBridgeTabByCaptain((prev) => ({ ...prev, [capId]: 'tasks' }));
      setOpenBridgeTabsByCaptain((prev) => {
        const list = prev[capId] ?? [];
        if (list.includes('tasks')) return prev;
        return { ...prev, [capId]: [...list, 'tasks'] };
      });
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
          <div className="capy-strip-spacer" />
        </header>

        <div className="capy-body-row sidebar-closed">
          <main className="main-surface capy-workspace-stage">
            <section className="capy-main-card">
              <div className="empty-welcome">
                <div className="empty-welcome-emblem">
                  <IconBrandBadge size={48} />
                </div>
                <div className="empty-welcome-title">
                  {store.status === 'error' ? '无法连接到 Whitehole 服务' : 'Whitehole'}
                </div>
                <div className="empty-welcome-sub">
                  {store.errorMessage || '正在连接本地服务…'}
                </div>
                <button
                  type="button"
                  className="btn primary"
                  style={{ marginTop: 8, height: 32, padding: '0 14px', fontSize: 13 }}
                  onClick={handleReconnect}
                >
                  {store.endpoint ? '立即重连' : '重试连接'}
                </button>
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
      {/* Top 40px Capy 1:1 Draggable Window Strip */}
      <header className="capy-window-strip app-drag-header">
        <div
          className={`capy-strip-sidebar-slot no-drag ${sidebarOpen && !isNarrowViewport ? 'is-aligned' : ''}`}
          style={
            sidebarOpen && !isNarrowViewport
              ? { width: effectiveSidebarWidth }
              : undefined
          }
        >
          <button
            type="button"
            className="capy-strip-icon-btn"
            title={
              sidebarOpen
                ? `收起左侧栏 (${formatShortcut('B')})`
                : `展开左侧栏 (${formatShortcut('B')})`
            }
            aria-label={sidebarOpen ? '收起左侧栏' : '展开左侧栏'}
            onClick={handleToggleSidebar}
          >
            <IconSidebar size={14} />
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
              <IconChevLeft size={14} />
            </button>
            <button
              type="button"
              className="capy-strip-icon-btn"
              title={`前进 (${formatAltShortcut('→')})`}
              aria-label="前进"
              disabled={!canNavForward}
              onClick={handleNavForward}
            >
              <IconChevRight size={14} />
            </button>
          </div>
        </div>

        <div className="capy-strip-main-slot">
          <WindowTabBar
            tabs={tabStrip.tabs}
            activeTabId={tabStrip.activeTabId}
            activeSettingsSectionTitle={
              SETTINGS_SECTIONS.find((s) => s.id === activeSettingsSection)?.title
            }
            captainsById={captainsById}
            jamsById={jamsById}
            liveAsksByJamId={liveAsksByJamId}
            liveAskCount={liveAskCount}
            onSelectTab={handleSelectWindowTab}
            onNewTab={handleOpenNewSessionTab}
            onDuplicateTab={handleDuplicateWindowTab}
            onCopyTabLink={handleCopyWindowTabLink}
            onCloseTab={handleCloseWindowTab}
            onCloseOthers={handleCloseOtherWindowTabs}
            onCloseLeft={handleCloseLeftWindowTabs}
            onCloseRight={handleCloseRightWindowTabs}
            onMoveToNewWindow={handleMoveWindowTabToNewWindow}
            onTogglePin={handleTogglePinWindowTab}
            onReorder={handleReorderWindowTabs}
          />
        </div>
      </header>

      {/* Global Top Status Strip (visible across 0-captain welcome, captain workspace, inbox, settings) */}
      {(showDisconnectedBanner ||
        showRuntimeBanner ||
        interruptedNotices.length > 0) && (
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
                        : reconnectRemainingSec !== null && reconnectRemainingSec > 0
                          ? `与 Captain 后端 WebSocket 连接已断开，${reconnectRemainingSec} 秒后自动重连…`
                          : '与 Captain 后端 WebSocket 连接已断开，正在自动重连…'}
                </span>
              </div>
              <div className="header-error-banner-actions">
                <button
                  type="button"
                  className="btn sm"
                  onClick={handleReconnect}
                >
                  <IconRefresh size={11.5} />
                  <span>立即重连</span>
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
                    onClick={handleOpenRuntimeSettings}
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
        </div>
      )}

      {activePendingDroppedFolder && (
        <div className="capy-drop-toast-card" role="dialog" aria-label="拖入文件夹操作">
          <div className="capy-drop-toast-head">
            <IconFolder size={14} />
            <span className="capy-drop-toast-title">检测到拖入文件夹</span>
            <button
              type="button"
              className="icon-btn sm"
              title="取消"
              disabled={bindingFolder}
              onClick={() => {
                const cur = activePendingDroppedFolder;
                const dropKey = cur.sourceTabId ?? '__no_tab__';
                setPendingDroppedFolderByTabId((prev) => {
                  if (prev[dropKey] !== cur) return prev;
                  const next = { ...prev };
                  delete next[dropKey];
                  return next;
                });
              }}
            >
              <IconClose size={11} />
            </button>
          </div>
          <code className="capy-drop-toast-path" title={activePendingDroppedFolder.folder}>
            {activePendingDroppedFolder.folder}
          </code>
          <div className="capy-drop-toast-actions">
            <button
              type="button"
              className="btn sm primary"
              disabled={bindingFolder}
              onClick={() => void handleBindDroppedFolder()}
            >
              <span>
                {bindingFolder
                  ? '绑定中…'
                  : `绑定到「${activePendingDroppedFolder.targetTitle}」`}
              </span>
            </button>
            <button
              type="button"
              className="btn sm"
              disabled={bindingFolder}
              onClick={() => {
                const cur = activePendingDroppedFolder;
                const dropKey = cur.sourceTabId ?? '__no_tab__';
                const folder = cur.folder;
                setPendingDroppedFolderByTabId((prev) => {
                  if (prev[dropKey] !== cur) return prev;
                  const next = { ...prev };
                  delete next[dropKey];
                  return next;
                });
                setModal({ type: 'new_captain', initialWorkspacePath: folder });
              }}
            >
              <IconPlus size={11.5} />
              <span>新建船长</span>
            </button>
          </div>
        </div>
      )}

      {/* Canvas Body: Always-mounted Left Sidebar (.is-collapsed CSS slide) + Floating Rounded White Panels */}
      <div
        className={`capy-body-row ${!sidebarOpen || isNarrowViewport ? 'sidebar-closed' : ''}`}
      >
        {sidebarOpen && isNarrowViewport && (
          <div
            className="sidebar-backdrop"
            onClick={() => setSidebarOpen(false)}
            aria-hidden="true"
          />
        )}

        <div
          className={`capy-sidebar-slot ${!sidebarOpen ? 'is-collapsed' : ''}`}
          aria-hidden={!sidebarOpen}
        >
          <div style={{ display: viewMode === 'settings' ? 'none' : 'contents' }}>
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
              onSelectTask={handleSelectTask}
              onSelectNeedsYou={handleSelectNeedsYou}
              onSelectCaptain={handleSelectCaptain}
              onSelectCrew={handleSelectCrew}
              onSelectSession={handleSelectSession}
              onNewCaptain={handleOpenNewCaptainModal}
              onCreateSession={handleOpenNewSessionTab}
              onPromoteSession={handlePromoteSession}
              onOpenCommandPalette={handleOpenCommandPalette}
              onOpenDispatchCrew={handleSidebarOpenDispatchCrew}
              onRequestArchiveCrew={handleRequestArchiveCrewCb}
              onOpenSettings={handleOpenSettingsDefault}
              onGoHome={handleOpenNewSessionTab}
              onSetTheme={handleSetTheme}
            />
          </div>
          {viewMode === 'settings' && (
            <SettingsSidebar
              activeSection={activeSettingsSection}
              searchQuery={settingsSearchQuery}
              sectionDirty={settingsSectionDirty}
              runtimeStatus={runtimeStatus}
              widthPx={isNarrowViewport ? undefined : effectiveSidebarWidth}
              sidebarCollapsed={!sidebarOpen}
              onSelectSection={(id) => {
                setActiveSettingsSection(id);
                closeSidebarIfNarrow();
              }}
              onSearchChange={setSettingsSearchQuery}
              onExitSettings={handleExitSettings}
              onToggleSidebar={handleToggleSidebar}
            />
          )}
        </div>

        <main className="main-surface capy-workspace-stage">
          {viewMode === 'needs_you' ? (
            <section className="capy-main-card capy-page-card">
              <React.Suspense fallback={<div className="empty-welcome" />}>
                <LazyNeedsYouInbox
                  captains={captains}
                  jams={jams}
                  asks={asks}
                  onOpenJam={handleOpenInboxJam}
                  onPreviewImage={handlePreviewImage}
                />
              </React.Suspense>
            </section>
          ) : viewMode === 'settings' ? (
            <React.Suspense fallback={<section className="capy-main-card capy-page-card capy-settings-page" />}>
              <LazySettingsView
                settings={settings}
                runtimeStatus={runtimeStatus}
                remoteStatus={store.remoteStatus}
                models={allModels}
                recentWorkspaces={recentWorkspaces}
                initialSection={settingsSectionReq.section}
                sectionRequestNonce={settingsSectionReq.nonce}
                activeSection={activeSettingsSection}
                searchQuery={settingsSearchQuery}
                onSelectSection={setActiveSettingsSection}
                onSearchQueryChange={setSettingsSearchQuery}
                onSectionDirtyChange={setSettingsSectionDirty}
                onSetTheme={handleSetTheme}
              />
            </React.Suspense>
          ) : viewMode === 'session' && activeSessionJam ? (
            <React.Suspense fallback={null}>
              <LazySessionWorkspace
                sessionJam={activeSessionJam}
                asks={activeSessionAsks}
                worktrees={worktrees}
                recentWorkspaces={recentWorkspaces}
                settings={settings}
                models={allModels}
                bridgeStatus={store.status}
                subView={subView}
                isCompactViewport={isCompactBridgeViewport}
                rightPanelOpen={sessionRightOpen}
                onToggleRightPanel={() => setSessionRightOpen((v) => !v)}
                onSubViewChange={setSubView}
                onPromoteToCaptain={handlePromoteSession}
                onOpenNeedsYou={handleSelectNeedsYou}
                onOpenSettings={handleOpenSettingsDefault}
                onReconnect={handleReconnect}
                onGenUiAction={handleAppGenUiAction}
                onPreviewImage={handlePreviewImage}
              />
            </React.Suspense>
          ) : viewMode === 'captain' && activeCaptain && activeCaptainJam && activeJam ? (
            <React.Suspense fallback={null}>
              <LazyCaptainWorkspace
                captain={activeCaptain}
                captainJam={activeCaptainJam}
                activeJam={activeJam}
                crewList={activeCaptainCrewList}
                pinnedCrewTabIds={pinnedCrewTabsByCaptain[activeCaptain.jamId] ?? []}
                tasks={activeCaptainTasks}
                asks={activeCaptainAsks}
                worktrees={worktrees}
                recentWorkspaces={recentWorkspaces}
                settings={settings}
                models={allModels}
                bridgeStatus={store.status}
                bridgeOpen={bridgeOpen}
                bridgeTab={activeBridgeTab}
                openBridgeTabs={activeOpenBridgeTabs}
                openRightCrewIds={activeOpenRightCrewIds}
                subView={subView}
                isCompactViewport={isCompactBridgeViewport}
                canSplitSideBySide={canSplitSideBySide}
                rightPaneMode={activeRightPaneMode}
                splitCrewJam={activeSplitCrewJam}
                splitCrewSubView={activeSplitCrewSubView}
                onSubViewChange={setSubView}
                onToggleBridge={handleToggleBridge}
                onOpenBridge={handleOpenBridge}
                onBridgeTabChange={handleBridgeTabChange}
                onCloseBridgeTab={handleCloseBridgeTab}
                onCloseRightCrewTab={handleCloseRightCrewTab}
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
                onOpenSettings={handleOpenSettingsDefault}
                onReconnect={handleReconnect}
                onEditCaptain={handleEditCaptain}
                onGenUiAction={handleAppGenUiAction}
                onPreviewImage={handlePreviewImage}
              />
            </React.Suspense>
          ) : (
            <section className="capy-main-card is-home-canvas">
              <HomeComposerStage
                key={activeHomeTabKey}
                tabKey={activeHomeTabKey}
                runtimeStatus={runtimeStatus}
                probingRuntime={probingRuntime}
                submitting={Boolean(homeSubmittingByTabId[activeHomeTabKey])}
                recentWorkspaces={recentWorkspaces}
                settings={settings}
                models={allModels}
                onPickWorkspace={handlePickOnboardingWorkspace}
                onWorkspacePathChange={handleHomeWorkspacePathChange}
                onProbeRuntime={handleProbeRuntimeBanner}
                onOpenSettings={handleOpenRuntimeSettings}
                onCopyLoginCmd={handleCopyLoginCmd}
                onNewCaptain={handleOpenNewCaptainModal}
                onSubmitPrompt={handleSubmitHomePrompt}
              />
            </section>
          )}
        </main>
      </div>

      {modal && (
        <React.Suspense fallback={null}>
          <LazyModals
            modal={modal}
            jams={jams}
            captains={captains}
            tasks={tasks}
            settings={settings}
            models={allModels}
            recentWorkspaces={recentWorkspaces}
            onClose={() => setModal(null)}
            onCreatedCaptain={(captainId) => {
              setTabStrip((prev) => {
                const existingSessionTab = prev.tabs.find(
                  (t) => t.target.kind === 'session' && t.target.sessionId === captainId,
                );
                if (!existingSessionTab) return prev;
                const promotedTarget: WindowTabTarget = { kind: 'captain', captainId };
                const promotedTab: WindowTabRecord = {
                  id: `wtab:${windowTabKey(promotedTarget)}`,
                  target: promotedTarget,
                  pinned: Boolean(existingSessionTab.pinned),
                };
                const hasCapTab = prev.tabs.some(
                  (t) => t.target.kind === 'captain' && t.target.captainId === captainId,
                );
                const nextTabs = hasCapTab
                  ? prev.tabs.filter((t) => t.id !== existingSessionTab.id)
                  : prev.tabs.map((t) => (t.id === existingSessionTab.id ? promotedTab : t));
                return {
                  tabs: nextTabs,
                  activeTabId:
                    prev.activeTabId === existingSessionTab.id ? promotedTab.id : prev.activeTabId,
                };
              });
              handleSelectCaptain(captainId, true);
            }}
            onCreatedSession={(sessionJamId) => {
              setTabStrip((prev) =>
                openOrFocusWindowTab(
                  prev.tabs,
                  prev.activeTabId,
                  { kind: 'session', sessionId: sessionJamId },
                  hasDraftForTab(prev.activeTabId),
                ),
              );
              activateWindowTarget({ kind: 'session', sessionId: sessionJamId }, true);
            }}
            onCreatedCrew={(captainId, crewJamId) => {
              handlePinCrewTab(captainId, crewJamId, false);
              toast.info('已后台派发船员执行任务', {
                action: {
                  label: '查看',
                  onClick: () => handleSelectCrew(captainId, crewJamId, false),
                },
              });
            }}
            onSelectCrew={(captainId, crewJamId) => handleSelectCrew(captainId, crewJamId, false)}
            onOpenNeedsYou={handleSelectNeedsYou}
            onMerged={(msg, archivedCrewJamId) => {
              if (archivedCrewJamId) {
                cleanupArchivedCrewView(archivedCrewJamId);
              }
              toast.success(msg);
            }}
            onArchived={(crewJamId) => {
              cleanupArchivedCrewView(crewJamId);
              toast.info('船员已归档');
            }}
          />
        </React.Suspense>
      )}

      {editingCaptain && (
        <React.Suspense fallback={null}>
          <LazyEditCaptainModal
            captain={editingCaptain}
            open
            captainJam={jamsById.get(editingCaptain.jamId) ?? null}
            settings={settings}
            recentWorkspaces={recentWorkspaces}
            existingGroupTags={existingGroupTags}
            onClose={() => setEditingCaptainId(null)}
            onUpdated={(updated) => {
              toast.success(`已更新船长「${updated.alias}」资料`);
            }}
          />
        </React.Suspense>
      )}

      {lightboxImage && (
        <React.Suspense fallback={null}>
          <LazyImageLightbox
            src={lightboxImage.src}
            alt={lightboxImage.alt}
            localPath={lightboxImage.localPath}
            onClose={() => setLightboxImage(null)}
          />
        </React.Suspense>
      )}

      {store.remoteStatus?.activePairing?.stage === 'awaiting_approval' && (
        <React.Suspense fallback={null}>
          <LazyRemotePairApprovalModal pairing={store.remoteStatus.activePairing} />
        </React.Suspense>
      )}

      {cmdPaletteOpen && (
        <React.Suspense fallback={null}>
          <LazyCommandPalette
            open
            captains={captains}
            jams={jams}
            tasks={tasks}
            liveAskCount={liveAskCount}
            themePreference={themePreference}
            sidebarOpen={sidebarOpen}
            sidebarViewMode={sidebarPrefs.mode ?? 'list'}
            bridgeOpen={bridgeOpen}
            canToggleBridge={viewMode === 'captain' && Boolean(activeCaptain)}
            models={allModels}
            defaultModel={settings?.defaultModel}
            activeJam={
              viewMode === 'session' ? activeSessionJam : viewMode === 'captain' ? activeJam : null
            }
            onSetJamMode={(jamId, mode) => void handleSetJamMode(jamId, mode)}
            onClose={() => setCmdPaletteOpen(false)}
            onSelectCaptain={handleSelectCaptain}
            onSelectCrew={(capId, crewId) => handleSelectCrew(capId, crewId, false)}
            onSelectSession={handleSelectSession}
            onSelectTask={handleSelectTask}
            onNewCaptain={handleOpenNewCaptainModal}
            onCreateSession={handleOpenNewSessionTab}
            onOpenNeedsYou={handleSelectNeedsYou}
            onOpenSettings={handleOpenSettingsDefault}
            onToggleSidebar={handleToggleSidebar}
            onSetSidebarViewMode={handleSetSidebarViewMode}
            onSetDefaultModel={handleSetDefaultModel}
            onToggleBridge={() => setBridgeOpen((v) => !v)}
            onSetTheme={handleSetTheme}
          />
        </React.Suspense>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <ToastProvider>
    <AppInner />
  </ToastProvider>
);
