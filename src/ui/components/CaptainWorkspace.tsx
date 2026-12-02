import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CAPTAIN_ALIAS_MAX_LEN,
  CREW_TIER_META,
  extractConfigOption,
  findAvatarPreset,
  type AcpMode,
  type AntigravityModelInfo,
  type AppSettings,
  type CaptainId,
  type CaptainMeta,
  type CaptainTask,
  type CrewRole,
  type EventRecord,
  type Jam,
  type JamId,
  type PendingAsk,
  type RepoDiff,
  type RepoInfo,
  type TaskId,
  type WorktreeDiff,
  type WorktreeDiffFile,
  type WorktreeRecord,
  type WorktreeReviewKind,
  type WorktreeReviewStatus,
} from '../../shared/protocol';
import { bridge, useJamEvents, type BridgeStatus, type StreamDelta } from '../bridge';
import { BridgePanel, type BridgeTab } from './BridgePanel';
import { ChatPane } from './ChatPane';
import { resolvePathAgainstBase, type GenUiHostAction } from './GenerativeUI';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconAlertCircle,
  IconArchive,
  IconBranch,
  IconCheck,
  IconChevDown,
  IconClose,
  IconCloud,
  IconDiff,
  IconEdit,
  IconFolder,
  IconGitMerge,
  IconMoreH,
  IconOverview,
  IconPalette,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconRightPanel,
  IconShield,
  IconThread,
  IconTrash,
  IconUndo,
  type CaptainAvatarStatus,
} from './Icons';
import { useToast } from './Toast';

export interface CaptainWorkspaceProps {
  captain: CaptainMeta;
  captainJam: Jam;
  activeJam: Jam;
  crewList: Jam[];
  pinnedCrewTabIds: JamId[];
  tasks: CaptainTask[];
  events?: EventRecord[];
  delta?: StreamDelta;
  deltas?: Record<JamId, StreamDelta | undefined>;
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  bridgeOpen: boolean;
  bridgeTab: BridgeTab;
  subView: 'chat' | 'diff';
  isCompactViewport: boolean;
  canSplitSideBySide?: boolean;
  rightPaneMode?: 'crew' | 'bridge';
  splitCrewJam?: Jam | null;
  splitCrewSubView?: 'chat' | 'diff';
  noticeMsg?: string | null;
  onDismissNotice?: () => void;
  onSubViewChange: (view: 'chat' | 'diff') => void;
  onToggleBridge: () => void;
  onOpenBridge: (tab?: BridgeTab) => void;
  onBridgeTabChange: (tab: BridgeTab) => void;
  onRightPaneModeChange?: (mode: 'crew' | 'bridge') => void;
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onSelectSplitCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onSplitSubViewChange?: (view: 'chat' | 'diff') => void;
  onSelectMainTabCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onPinCrewTab: (captainId: CaptainId, crewJamId: JamId) => void;
  onUnpinCrewTab: (crewJamId: JamId) => void;
  onReorderPinnedCrewTabs?: (captainId: CaptainId, nextOrder: JamId[]) => void;
  onBackToCaptain: () => void;
  onOpenDispatchCrew: (defaultTaskId?: TaskId) => void;
  onOpenMergeModal: (worktree: WorktreeRecord, crewJam: Jam) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onEditCaptain?: (captain: CaptainMeta) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

const MODE_MENU_OPTIONS: Array<{ value: AcpMode; label: string; desc: string }> = [
  { value: 'auto', label: '全自动', desc: '自动放行常规工具调用' },
  { value: 'accept-edits', label: '自动编辑', desc: '自动读写文件，命令确认' },
  { value: 'default', label: '默认询问', desc: '敏感读写与命令均询问' },
  { value: 'plan', label: '规划只读', desc: '仅阅读分析，不改文件' },
];

const MAX_VISIBLE_CREW_TABS = 5;

const CREW_ROLE_LABELS: Record<CrewRole, string> = {
  coder: '编码',
  explorer: '探索',
  reviewer: '审查',
  architect: '架构',
};

function formatCrewTabTitle(crew: Jam): string {
  const crewTitle = crew.title && crew.title !== crew.code ? crew.title : '';
  const isRemoteCloud = crew.executionTarget === 'remote_ssh';
  const roleLabel = crew.crewRole ? CREW_ROLE_LABELS[crew.crewRole] : '';
  const tierMeta = crew.crewTier ? CREW_TIER_META[crew.crewTier] : undefined;
  const tierText = tierMeta
    ? ` · ${tierMeta.label}${crew.crewTierReason ? `（${crew.crewTierReason}）` : ''}`
    : '';
  return `${crew.code}${roleLabel ? ` [${roleLabel}]` : ''}${tierText}${isRemoteCloud ? ' · 云端 SSH' : ''}${crewTitle ? ` · ${crewTitle}` : ''}`;
}

export function reorderPinnedTabIds(
  currentIds: JamId[],
  sourceId: JamId,
  targetId: JamId,
  position: 'before' | 'after',
): JamId[] {
  if (!sourceId || !targetId || sourceId === targetId) return currentIds;
  if (!currentIds.includes(sourceId) || !currentIds.includes(targetId)) return currentIds;
  const without = currentIds.filter((id) => id !== sourceId);
  const targetIdx = without.indexOf(targetId);
  if (targetIdx < 0) return currentIds;
  const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
  return [...without.slice(0, insertAt), sourceId, ...without.slice(insertAt)];
}

export function computeTabCloseOthers(currentIds: JamId[], keepId: JamId): JamId[] {
  return currentIds.filter((id) => id === keepId);
}

export function computeTabCloseRight(currentIds: JamId[], anchorId: JamId): JamId[] {
  const idx = currentIds.indexOf(anchorId);
  if (idx < 0) return currentIds;
  return currentIds.slice(0, idx + 1);
}

export interface TabContextMenuState {
  x: number;
  y: number;
  tabId: JamId;
  label: string;
  isActive: boolean;
  canCloseOne: boolean;
  hasOthers: boolean;
  hasRight: boolean;
}

export const TabContextMenu: React.FC<{
  menu: TabContextMenuState | null;
  onClose: () => void;
  onActivate: (tabId: JamId) => void;
  onCloseOne: (tabId: JamId) => void;
  onCloseOthers: (tabId: JamId) => void;
  onCloseRight: (tabId: JamId) => void;
}> = ({ menu, onClose, onActivate, onCloseOne, onCloseOthers, onCloseRight }) => {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menu, onClose]);

  if (!menu) return null;
  const clampedX = Math.max(8, Math.min(menu.x, (typeof window !== 'undefined' ? window.innerWidth : 1280) - 196));
  const clampedY = Math.max(8, Math.min(menu.y, (typeof window !== 'undefined' ? window.innerHeight : 720) - 180));

  return (
    <div
      ref={menuRef}
      className="popover-menu capy-tab-context-menu"
      role="menu"
      aria-label={`${menu.label} 标签操作`}
      style={{ left: clampedX, top: clampedY }}
    >
      <div className="capy-menu-section-label mask-fade-r">{menu.label}</div>
      {!menu.isActive && (
        <button
          type="button"
          role="menuitem"
          className="capy-menu-item"
          onClick={() => {
            onActivate(menu.tabId);
            onClose();
          }}
        >
          <span>切换到此标签</span>
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        className="capy-menu-item"
        disabled={!menu.canCloseOne}
        onClick={() => {
          onCloseOne(menu.tabId);
          onClose();
        }}
      >
        <span>关闭此标签</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="capy-menu-item"
        disabled={!menu.hasOthers}
        onClick={() => {
          onCloseOthers(menu.tabId);
          onClose();
        }}
      >
        <span>关闭其他标签</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="capy-menu-item"
        disabled={!menu.hasRight}
        onClick={() => {
          onCloseRight(menu.tabId);
          onClose();
        }}
      >
        <span>关闭右侧标签</span>
      </button>
    </div>
  );
};

const WORKTREE_REVIEW_OPTIONS: Array<{
  kind: WorktreeReviewKind;
  label: string;
  desc: string;
}> = [
  {
    kind: 'thermos',
    label: '/thermos 双路审查（推荐）',
    desc: '独立审查船员并行执行安全/Bug 与代码质量双路门禁',
  },
  {
    kind: 'interrogate',
    label: '/interrogate 对抗审查',
    desc: '多视角质疑并仅保留可运行实证的缺陷问题',
  },
  {
    kind: 'deslop',
    label: '/deslop 去噪整理',
    desc: '清理冗余代码、死分支与废话注释，提升可维护性',
  },
];

const REVIEW_STATUS_META: Record<
  WorktreeReviewStatus,
  { label: string; className: string; defaultTitle: string }
> = {
  none: {
    label: '未审查',
    className: 'capy-review-badge-none',
    defaultTitle: '该 Worktree 尚未执行独立代码审查',
  },
  running: {
    label: '审查中',
    className: 'capy-review-badge-running',
    defaultTitle: '独立审查船员正在检查当前 Worktree 变更',
  },
  passed: {
    label: '审查通过',
    className: 'capy-review-badge-passed',
    defaultTitle: '独立代码审查已通过',
  },
  issues: {
    label: '发现问题',
    className: 'capy-review-badge-issues',
    defaultTitle: '独立审查发现了待处理问题，请查看摘要或审查船员详情',
  },
};

function normalizeFsPath(pathStr?: string | null): string {
  if (!pathStr) return '';
  return pathStr.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function pathBasename(pathStr?: string | null): string {
  if (!pathStr) return '';
  const clean = pathStr.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

function isCaptainDrivePath(pathStr?: string | null, driveDir?: string | null): boolean {
  const norm = normalizeFsPath(pathStr);
  if (!norm) return true;
  const normDrive = normalizeFsPath(driveDir);
  if (normDrive && (norm === normDrive || norm.startsWith(`${normDrive}/`))) {
    return true;
  }
  if (/\/drives\/cap_[a-z0-9]+(?:\/|$)/i.test(norm)) {
    return true;
  }
  const base = norm.split('/').filter(Boolean).pop() || '';
  if (/^cap_[0-9a-z]{10,}$/i.test(base)) {
    return true;
  }
  return false;
}

const CaptainWorkspaceInner: React.FC<CaptainWorkspaceProps> = ({
  captain,
  captainJam,
  activeJam,
  crewList,
  pinnedCrewTabIds,
  tasks,
  events,
  asks,
  worktrees,
  settings,
  models,
  bridgeStatus,
  bridgeOpen,
  bridgeTab,
  subView,
  isCompactViewport,
  canSplitSideBySide = false,
  rightPaneMode = 'bridge',
  splitCrewJam = null,
  splitCrewSubView = 'chat',
  noticeMsg,
  onDismissNotice,
  onSubViewChange,
  onToggleBridge,
  onOpenBridge,
  onBridgeTabChange,
  onRightPaneModeChange,
  onSelectCrew,
  onSelectSplitCrew,
  onSplitSubViewChange,
  onSelectMainTabCrew,
  onPinCrewTab,
  onUnpinCrewTab,
  onReorderPinnedCrewTabs,
  onBackToCaptain,
  onOpenDispatchCrew,
  onOpenMergeModal,
  onRequestArchiveCrew,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect,
  onEditCaptain,
  onGenUiAction,
  onPreviewImage,
}) => {
  const { showToast } = useToast();
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [confirmDeleteCrew, setConfirmDeleteCrew] = useState(false);
  const [renamingCaptain, setRenamingCaptain] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [menuBusy, setMenuBusy] = useState(false);
  const [isTabDragOver, setIsTabDragOver] = useState(false);
  const [draggingCrewId, setDraggingCrewId] = useState<JamId | null>(null);
  const [dropTarget, setDropTarget] = useState<{ tabId: JamId; pos: 'before' | 'after' } | null>(null);
  const [tabMenu, setTabMenu] = useState<TabContextMenuState | null>(null);
  const [bridgeDrawerTab, setBridgeDrawerTab] = useState<BridgeTab | null>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);

  const subscribedEvents = useJamEvents(events === undefined ? activeJam.id : null);
  const resolvedEvents = events ?? subscribedEvents;

  const isCrewView = activeJam.id !== captainJam.id;
  const lastEventSeq = resolvedEvents.length > 0 ? resolvedEvents[resolvedEvents.length - 1].seq : 0;

  useEffect(() => {
    setMoreMenuOpen(false);
    setOverflowMenuOpen(false);
    setConfirmDeleteCrew(false);
    setRenamingCaptain(false);
    setDiffFilesCount(null);
    setTabMenu(null);
  }, [activeJam.id, captain.jamId]);

  useEffect(() => {
    setBridgeDrawerTab(null);
  }, [captain.jamId]);

  useEffect(() => {
    if (!bridgeDrawerTab) return;
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setBridgeDrawerTab(null);
      }
    };
    window.addEventListener('keydown', handleEscape, true);
    return () => window.removeEventListener('keydown', handleEscape, true);
  }, [bridgeDrawerTab]);

  // Close menus on outside click or capture-phase Escape (prevent Escape bleed-through to ChatPane)
  useEffect(() => {
    if (!moreMenuOpen && !overflowMenuOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
        setConfirmDeleteCrew(false);
      }
      if (overflowMenuOpen && overflowMenuRef.current && !overflowMenuRef.current.contains(target)) {
        setOverflowMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setMoreMenuOpen(false);
        setOverflowMenuOpen(false);
        setConfirmDeleteCrew(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [moreMenuOpen, overflowMenuOpen]);

  const activeWorktree = useMemo(() => {
    if (!isCrewView) return null;
    if (activeJam.worktreeId) {
      return worktrees.find((w) => w.id === activeJam.worktreeId) ?? null;
    }
    return worktrees.find((w) => w.jamId === activeJam.id && w.status === 'active') ?? null;
  }, [isCrewView, activeJam.id, activeJam.worktreeId, worktrees]);

  const captainLiveAsksCount = useMemo(
    () => asks.filter((a) => a.status === 'live').length,
    [asks],
  );

  const liveAsksByJamId = useMemo(() => {
    const map = new Map<JamId, number>();
    for (const ask of asks) {
      if (ask.status !== 'live') continue;
      map.set(ask.jamId, (map.get(ask.jamId) ?? 0) + 1);
    }
    return map;
  }, [asks]);

  const boundWorkspacePath = useMemo(() => {
    if (activeJam.workspacePath && !isCaptainDrivePath(activeJam.workspacePath, captain.driveDir)) {
      return activeJam.workspacePath;
    }
    if (
      !isCrewView &&
      captain.defaultWorkspacePath &&
      !isCaptainDrivePath(captain.defaultWorkspacePath, captain.driveDir)
    ) {
      return captain.defaultWorkspacePath;
    }
    return '';
  }, [activeJam.workspacePath, captain.defaultWorkspacePath, captain.driveDir, isCrewView]);

  // Top bar ONLY renders crew tabs explicitly pinned (dragged from left sidebar or manually created).
  // Clicking a subagent/crew in the sidebar or bridge panel switches the view WITHOUT adding a top tab.
  const headerCrewTabs = useMemo(() => {
    if (!pinnedCrewTabIds.length) return [] as Jam[];
    const crewById = new Map<JamId, Jam>(crewList.map((c) => [c.id, c]));
    const pinned: Jam[] = [];
    for (const id of pinnedCrewTabIds) {
      const jam = crewById.get(id);
      if (jam) pinned.push(jam);
    }
    return pinned;
  }, [crewList, pinnedCrewTabIds]);

  const parseSidebarCrewDrag = (
    dt: DataTransfer | null,
  ): { captainId: CaptainId; jamId: JamId } | null => {
    if (!dt) return null;
    const rawJson = dt.getData('application/x-agy-sidebar-crew');
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson) as { captainId?: string; jamId?: string };
        if (parsed.captainId && parsed.jamId) {
          return { captainId: parsed.captainId, jamId: parsed.jamId };
        }
      } catch {
        // fallback to text/plain
      }
    }
    const rawText = dt.getData('text/plain');
    if (rawText && rawText.startsWith('agy-crew:')) {
      const parts = rawText.split(':');
      if (parts.length >= 3 && parts[1] && parts[2]) {
        return { captainId: parts[1], jamId: parts.slice(2).join(':') };
      }
    }
    return null;
  };

  const hasSidebarCrewDrag = (dt: DataTransfer | null): boolean => {
    if (!dt) return false;
    const types = Array.from(dt.types ?? []);
    if (types.includes('application/x-agy-crew-tab')) return false;
    return types.includes('application/x-agy-sidebar-crew') || types.includes('text/plain');
  };

  const handleTabBarDragOver = (e: React.DragEvent) => {
    if (!hasSidebarCrewDrag(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    if (!isTabDragOver) setIsTabDragOver(true);
  };

  const handleTabBarDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsTabDragOver(false);
  };

  const handleTabBarDrop = (e: React.DragEvent) => {
    setIsTabDragOver(false);
    const payload = parseSidebarCrewDrag(e.dataTransfer);
    if (!payload) return;
    e.preventDefault();
    e.stopPropagation();
    onPinCrewTab(payload.captainId, payload.jamId);
  };

  // Keep active crew ALWAYS visible in header tabs; tuck >5 crews into +N dropdown switcher
  const { visibleCrewTabs, overflowCrewTabs } = useMemo(() => {
    if (headerCrewTabs.length <= MAX_VISIBLE_CREW_TABS) {
      return { visibleCrewTabs: headerCrewTabs, overflowCrewTabs: [] as Jam[] };
    }
    const baseVisible = headerCrewTabs.slice(0, MAX_VISIBLE_CREW_TABS);
    const baseOverflow = headerCrewTabs.slice(MAX_VISIBLE_CREW_TABS);
    if (isCrewView && !baseVisible.some((c) => c.id === activeJam.id)) {
      const idxInOverflow = baseOverflow.findIndex((c) => c.id === activeJam.id);
      if (idxInOverflow >= 0) {
        const bumped = baseVisible[baseVisible.length - 1];
        const nextVisible = [...baseVisible.slice(0, -1), baseOverflow[idxInOverflow]];
        const nextOverflow = [
          bumped,
          ...baseOverflow.slice(0, idxInOverflow),
          ...baseOverflow.slice(idxInOverflow + 1),
        ];
        return { visibleCrewTabs: nextVisible, overflowCrewTabs: nextOverflow };
      }
    }
    return { visibleCrewTabs: baseVisible, overflowCrewTabs: baseOverflow };
  }, [headerCrewTabs, isCrewView, activeJam.id]);

  // Live Git info & Worktree dirty count probe (refreshes on jam switch, tab switch, event completion, manual refresh)
  useEffect(() => {
    let canceled = false;

    const runProbe = async () => {
      if (activeWorktree) {
        try {
          const info = await bridge
            .getGitInfo({ jamId: activeJam.id, path: activeWorktree.wtPath })
            .catch(() => null);
          const dirty =
            info === null
              ? await bridge
                  .checkWorktreeDirty({ worktreeId: activeWorktree.id, jamId: activeJam.id })
                  .catch(() => null)
              : null;
          if (canceled) return;
          const liveDirty = Math.max(info?.dirtyCount ?? 0, dirty?.total ?? 0);
          setRepoInfo({
            isGit: true,
            repoRoot: info?.repoRoot || activeWorktree.repoRoot,
            branch: info?.branch || activeWorktree.branch,
            dirtyCount: liveDirty,
          });
        } catch {
          if (!canceled) {
            setRepoInfo({
              isGit: true,
              repoRoot: activeWorktree.repoRoot,
              branch: activeWorktree.branch,
              dirtyCount: 0,
            });
          }
        }
        return;
      }

      if (!boundWorkspacePath) {
        setRepoInfo(null);
        return;
      }

      try {
        const info = await bridge.getGitInfo({ jamId: activeJam.id, path: boundWorkspacePath });
        if (!canceled) setRepoInfo(info);
      } catch {
        if (!canceled) setRepoInfo(null);
      }
    };

    const timer = window.setTimeout(() => {
      void runProbe();
    }, 600);

    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [
    activeJam.id,
    activeJam.status,
    lastEventSeq,
    boundWorkspacePath,
    activeWorktree,
    subView,
    gitRefreshTick,
  ]);

  const canShowDiffTab = Boolean(activeWorktree || repoInfo?.isGit);
  const displayedChangeCount = Math.max(repoInfo?.dirtyCount ?? 0, diffFilesCount ?? 0);

  useEffect(() => {
    if (subView === 'diff' && !canShowDiffTab) {
      onSubViewChange('chat');
    }
  }, [subView, canShowDiffTab, onSubViewChange]);

  const modeConfigOpt = useMemo(
    () => extractConfigOption(activeJam.configOptions, 'mode'),
    [activeJam.configOptions],
  );
  const currentMode: AcpMode = (
    activeJam.acpMode ||
    modeConfigOpt?.currentValue ||
    settings?.defaultMode ||
    'auto'
  ) as AcpMode;

  const handleSelectMode = async (nextMode: AcpMode) => {
    setMoreMenuOpen(false);
    if (nextMode === currentMode) return;
    setMenuBusy(true);
    try {
      await bridge.setChatConfig(activeJam.id, 'mode', nextMode);
      const label = MODE_MENU_OPTIONS.find((m) => m.value === nextMode)?.label ?? nextMode;
      showToast({ tone: 'success', message: `已切换权限模式为「${label}」` });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleBindWorkspace = useCallback(async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      const picked = await bridge.pickFolder(
        boundWorkspacePath || undefined,
        '选择船长绑定的本地项目目录',
      );
      if (!picked) return;
      await bridge.setWorkspace(captain.jamId, picked);
      showToast({
        tone: 'success',
        message: `已绑定项目目录「${pathBasename(picked) || picked}」`,
      });
      setGitRefreshTick((n) => n + 1);
    } catch (err) {
      showToast({
        tone: 'error',
        message: `绑定项目目录失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  }, [boundWorkspacePath, captain.jamId, showToast]);

  const handleResetContext = async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      await bridge.resetCaptainContext(captain.jamId);
      showToast({ tone: 'success', message: '已清空船长对话上下文' });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleTogglePause = async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      await bridge.updateCaptain({ captainId: captain.jamId, paused: !captain.paused });
      showToast({
        tone: 'info',
        message: captain.paused ? `已恢复船长 ${captain.alias}` : `已暂停船长 ${captain.alias}`,
      });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleReleaseCrewPerson = async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      await bridge.releaseCrewPerson(activeJam.id);
      showToast({ tone: 'success', message: `已将船员 ${activeJam.code} 交还船长统筹` });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleDeleteActiveCrew = async () => {
    setMoreMenuOpen(false);
    setConfirmDeleteCrew(false);
    setMenuBusy(true);
    try {
      await bridge.deleteCrew(activeJam.id);
      showToast({ tone: 'success', message: `已删除船员 ${activeJam.code}` });
      onBackToCaptain();
    } catch (err) {
      showToast({
        tone: 'error',
        message: `删除船员失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  };

  const startInlineRename = () => {
    if (isCrewView) return;
    setMoreMenuOpen(false);
    setRenameDraft(captain.alias);
    setRenamingCaptain(true);
  };

  const commitInlineRename = async () => {
    const trimmed = Array.from(renameDraft.trim()).slice(0, CAPTAIN_ALIAS_MAX_LEN).join('');
    setRenamingCaptain(false);
    if (!trimmed || trimmed === captain.alias) return;
    try {
      await bridge.updateCaptain({ captainId: captain.jamId, alias: trimmed });
      showToast({ tone: 'success', message: `已重命名船长为「${trimmed}」` });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleDiffRefreshed = useCallback((count: number) => {
    setDiffFilesCount(count);
  }, []);

  const avatarPreset = findAvatarPreset(captain.avatar);
  const wtActive = Boolean(activeWorktree && activeWorktree.status === 'active');
  const hasWorkingCrew = useMemo(() => crewList.some((c) => c.status === 'working'), [crewList]);
  const captainSelfAsksCount = liveAsksByJamId.get(captainJam.id) ?? 0;
  const captainNeedsYou =
    captainSelfAsksCount > 0 ||
    captainJam.status === 'waiting' ||
    captainJam.finalState === 'pending_user';
  const captainHasUnread = Boolean(captainJam.unread);
  const captainAvatarStatus: CaptainAvatarStatus = captain.paused
    ? 'paused'
    : captainNeedsYou
      ? 'needs_you'
      : captainJam.status === 'working'
        ? 'working'
        : 'idle';
  const showSplitCrewPane = Boolean(
    bridgeOpen && canSplitSideBySide && rightPaneMode === 'crew' && splitCrewJam,
  );
  const selectMainPinnedCrew = onSelectMainTabCrew ?? onSelectCrew;

  const handleRequestOpenBridge = useCallback(
    (tab?: BridgeTab) => {
      const targetTab = tab ?? bridgeTab ?? 'overview';
      if (showSplitCrewPane) {
        onBridgeTabChange(targetTab);
        setBridgeDrawerTab(targetTab);
        return;
      }
      onOpenBridge(tab);
    },
    [bridgeTab, onBridgeTabChange, onOpenBridge, showSplitCrewPane],
  );

  const handleCloseOtherCrewTabs = useCallback(
    (keepId: JamId) => {
      const next = computeTabCloseOthers(pinnedCrewTabIds, keepId);
      if (onReorderPinnedCrewTabs) {
        onReorderPinnedCrewTabs(captain.jamId, next);
      } else {
        for (const id of pinnedCrewTabIds) {
          if (id !== keepId) onUnpinCrewTab(id);
        }
      }
    },
    [captain.jamId, onReorderPinnedCrewTabs, onUnpinCrewTab, pinnedCrewTabIds],
  );

  const handleCloseRightCrewTabs = useCallback(
    (anchorId: JamId) => {
      const next = computeTabCloseRight(pinnedCrewTabIds, anchorId);
      if (onReorderPinnedCrewTabs) {
        onReorderPinnedCrewTabs(captain.jamId, next);
      } else {
        const keep = new Set(next);
        for (const id of pinnedCrewTabIds) {
          if (!keep.has(id)) onUnpinCrewTab(id);
        }
      }
    },
    [captain.jamId, onReorderPinnedCrewTabs, onUnpinCrewTab, pinnedCrewTabIds],
  );

  const handleBridgeGenUiAction = useCallback(
    (action: GenUiHostAction) => {
      if (action.type === 'open_bridge_tab') {
        handleRequestOpenBridge(action.tab);
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'focus_crew') {
        let targetId = action.crewId?.trim() || '';
        if (!targetId && action.crewCode) {
          const codeUpper = action.crewCode.trim().toUpperCase();
          const matched = crewList.find((c) => c.code.toUpperCase() === codeUpper);
          if (matched) targetId = matched.id;
        }
        if (targetId) onSelectCrew(targetId, Boolean(action.openDiff));
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'open_file') {
        const resolved =
          resolvePathAgainstBase(action.path, boundWorkspacePath || captain.defaultWorkspacePath) ??
          resolvePathAgainstBase(action.path, captain.driveDir) ??
          action.path;
        void bridge.openFileInHost(resolved).catch((err) => {
          showToast({
            tone: 'error',
            message: `打开文件失败：${err instanceof Error ? err.message : String(err)}`,
          });
        });
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'copy') {
        void navigator.clipboard
          ?.writeText(action.text)
          .then(() => {
            showToast({ tone: 'success', message: '已复制到剪贴板' });
          })
          .catch(() => {
            showToast({ tone: 'warning', message: '复制失败，请手动选中复制' });
          });
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'fill_prompt' || action.type === 'send_prompt') {
        if (isCrewView) {
          onBackToCaptain();
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent('captain-genui-action', { detail: action }));
          }, 40);
        } else {
          window.dispatchEvent(new CustomEvent('captain-genui-action', { detail: action }));
        }
        onGenUiAction?.(action);
        return;
      }
      onGenUiAction?.(action);
    },
    [
      boundWorkspacePath,
      captain.defaultWorkspacePath,
      captain.driveDir,
      crewList,
      handleRequestOpenBridge,
      isCrewView,
      onBackToCaptain,
      onGenUiAction,
      onSelectCrew,
      showToast,
    ],
  );

  return (
    <div className={`capy-workspace-split ${showSplitCrewPane ? 'is-crew-split' : ''}`}>
      {/* Independent Floating Main Rounded White Card */}
      <section className="capy-main-card">
        {/* 44px Capy-style Internal Pane Header */}
        <header
          className={`capy-card-header ${isTabDragOver ? 'is-tab-drag-over' : ''}`}
          onDragOver={handleTabBarDragOver}
          onDragLeave={handleTabBarDragLeave}
          onDrop={handleTabBarDrop}
        >
          <nav
            className={`capy-pane-tabs ${isTabDragOver ? 'is-drag-over' : ''}`}
            role="tablist"
            aria-label="窗格会话切换"
          >
            {renamingCaptain && !isCrewView ? (
              <div className="capy-pane-tab is-captain active">
                <span className="capy-pane-tab-avatar" style={{ color: avatarPreset.color }}>
                  <CaptainAvatar
                    avatar={captain.avatar}
                    name={captain.alias}
                    size={18}
                    accentColor={captain.accentColor}
                    status={captainAvatarStatus}
                  />
                </span>
                <input
                  className="capy-inline-rename-input"
                  autoFocus
                  maxLength={CAPTAIN_ALIAS_MAX_LEN}
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onBlur={() => void commitInlineRename()}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void commitInlineRename();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      e.stopPropagation();
                      setRenamingCaptain(false);
                    }
                  }}
                />
              </div>
            ) : (
              <button
                type="button"
                role="tab"
                aria-selected={!isCrewView}
                className={`capy-pane-tab is-captain ${!isCrewView ? 'active' : ''} ${captain.paused ? 'is-paused' : ''}`}
                title={
                  boundWorkspacePath
                    ? `${captain.alias}${captain.paused ? '（已暂停）' : ''} · ${boundWorkspacePath}`
                    : `${captain.alias}${captain.paused ? '（已暂停）' : ''}（未绑定代码目录）`
                }
                onClick={() => {
                  if (isCrewView) {
                    onBackToCaptain();
                  } else if (subView === 'diff') {
                    onSubViewChange('chat');
                  }
                }}
              >
                <span
                  className={`capy-pane-tab-avatar ${onEditCaptain ? 'is-editable' : ''}`}
                  style={{ color: captain.accentColor || avatarPreset.color }}
                  role={onEditCaptain ? 'button' : undefined}
                  tabIndex={onEditCaptain ? 0 : undefined}
                  title={onEditCaptain ? `编辑船长资料与头像（${captain.alias}）` : undefined}
                  aria-label={onEditCaptain ? `编辑船长 ${captain.alias} 资料与头像` : undefined}
                  onClick={(e) => {
                    if (!onEditCaptain) return;
                    e.stopPropagation();
                    onEditCaptain(captain);
                  }}
                  onKeyDown={(e) => {
                    if (!onEditCaptain) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      onEditCaptain(captain);
                    }
                  }}
                >
                  <CaptainAvatar
                    avatar={captain.avatar}
                    name={captain.alias}
                    size={18}
                    accentColor={captain.accentColor}
                    status={captainAvatarStatus}
                  />
                </span>
                <span className="capy-pane-tab-label mask-fade-r">{captain.alias}</span>
                {captain.paused ? (
                  <span className="capy-pane-tab-state paused">暂停</span>
                ) : captainJam.status === 'working' ? (
                  <DotMatrix3x3 small />
                ) : null}
                {captainNeedsYou ? (
                  <span
                    className="capy-tab-alert-dot"
                    title={captainSelfAsksCount > 0 ? `${captainSelfAsksCount} 条待审批` : '等待你的回复或确认'}
                    aria-label="待你处理"
                  />
                ) : captainHasUnread ? (
                  <span className="unread-blue-dot" title="未读消息" aria-label="未读" />
                ) : null}
              </button>
            )}

            {visibleCrewTabs.map((crew) => {
              const isActiveCrew = isCrewView && activeJam.id === crew.id;
              const crewWorking = crew.status === 'working';
              const crewHasAsk = (liveAsksByJamId.get(crew.id) ?? 0) > 0;
              const crewTitle = crew.title && crew.title !== crew.code ? crew.title : '';
              const isRemoteCloud = crew.executionTarget === 'remote_ssh';
              const isReviewer = crew.crewRole === 'reviewer';
              const isDropBefore = dropTarget?.tabId === crew.id && dropTarget.pos === 'before';
              const isDropAfter = dropTarget?.tabId === crew.id && dropTarget.pos === 'after';
              return (
                <button
                  key={crew.id}
                  type="button"
                  role="tab"
                  aria-selected={isActiveCrew}
                  draggable={Boolean(onReorderPinnedCrewTabs)}
                  className={`capy-pane-tab is-crew ${isActiveCrew ? 'active' : ''} ${draggingCrewId === crew.id ? 'is-dragging' : ''} ${isDropBefore ? 'is-drop-before' : ''} ${isDropAfter ? 'is-drop-after' : ''}`}
                  title={formatCrewTabTitle(crew)}
                  onClick={() => selectMainPinnedCrew(crew.id, false)}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      e.stopPropagation();
                      onUnpinCrewTab(crew.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const fullIdx = headerCrewTabs.findIndex((c) => c.id === crew.id);
                    setTabMenu({
                      x: e.clientX,
                      y: e.clientY,
                      tabId: crew.id,
                      label: crew.code,
                      isActive: isActiveCrew,
                      canCloseOne: true,
                      hasOthers: headerCrewTabs.length > 1,
                      hasRight: fullIdx >= 0 && fullIdx < headerCrewTabs.length - 1,
                    });
                  }}
                  onDragStart={(e) => {
                    if (!onReorderPinnedCrewTabs) return;
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('application/x-agy-crew-tab', crew.id);
                    setDraggingCrewId(crew.id);
                  }}
                  onDragOver={(e) => {
                    if (!onReorderPinnedCrewTabs) return;
                    const types = Array.from(e.dataTransfer?.types ?? []);
                    if (!draggingCrewId && !types.includes('application/x-agy-crew-tab')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'move';
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    if (dropTarget?.tabId !== crew.id || dropTarget.pos !== pos) {
                      setDropTarget({ tabId: crew.id, pos });
                    }
                  }}
                  onDrop={(e) => {
                    if (!onReorderPinnedCrewTabs) return;
                    const sourceId = e.dataTransfer.getData('application/x-agy-crew-tab') || draggingCrewId;
                    if (!sourceId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    const nextOrder = reorderPinnedTabIds(pinnedCrewTabIds, sourceId, crew.id, pos);
                    if (nextOrder !== pinnedCrewTabIds) {
                      onReorderPinnedCrewTabs(captain.jamId, nextOrder);
                    }
                    setDraggingCrewId(null);
                    setDropTarget(null);
                  }}
                  onDragEnd={() => {
                    setDraggingCrewId(null);
                    setDropTarget(null);
                  }}
                >
                  {crewWorking ? (
                    <DotMatrix3x3 small />
                  ) : (
                    <IconThread size={12.5} className="capy-pane-tab-icon" />
                  )}
                  <span className="capy-pane-tab-code">{crew.code}</span>
                  {isReviewer && (
                    <span
                      className="capy-tab-micro-badge is-reviewer"
                      title="独立审查船员"
                      style={{ display: 'inline-flex', alignItems: 'center', opacity: 0.82, flexShrink: 0 }}
                    >
                      <IconShield size={11} />
                    </span>
                  )}
                  {isRemoteCloud && (
                    <span
                      className="capy-tab-micro-badge is-cloud"
                      title="云端 SSH 节点执行"
                      style={{ display: 'inline-flex', alignItems: 'center', opacity: 0.82, flexShrink: 0 }}
                    >
                      <IconCloud size={11.5} />
                    </span>
                  )}
                  {crewTitle && headerCrewTabs.length <= 3 && (
                    <span className="capy-pane-tab-sub mask-fade-r">{crewTitle}</span>
                  )}
                  {crewHasAsk && <span className="capy-tab-alert-dot" aria-label="待审批" />}
                  <span
                    role="button"
                    tabIndex={-1}
                    className="capy-pane-tab-close"
                    title="从顶部移除标签（不删除船员）"
                    aria-label={`关闭 ${crew.code} 标签`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onUnpinCrewTab(crew.id);
                    }}
                  >
                    <IconClose size={10} />
                  </span>
                </button>
              );
            })}

            {overflowCrewTabs.length > 0 && (
              <div className="capy-more-menu-anchor" ref={overflowMenuRef}>
                <button
                  type="button"
                  className={`capy-pane-tab is-crew ${overflowMenuOpen ? 'active' : ''}`}
                  title={`查看其余 ${overflowCrewTabs.length} 个活跃船员`}
                  aria-expanded={overflowMenuOpen}
                  aria-label={`其余 ${overflowCrewTabs.length} 个船员`}
                  onClick={() => {
                    setOverflowMenuOpen((v) => !v);
                    setMoreMenuOpen(false);
                  }}
                >
                  <span className="capy-pane-tab-code">+{overflowCrewTabs.length}</span>
                  <IconChevDown size={11} />
                </button>

                {overflowMenuOpen && (
                  <div className="popover-menu capy-header-menu" role="menu" style={{ left: 0, right: 'auto' }}>
                    <div className="capy-menu-section-label">
                      更多活跃船员（{overflowCrewTabs.length}）
                    </div>
                    {overflowCrewTabs.map((crew) => {
                      const crewWorking = crew.status === 'working';
                      const crewHasAsk = (liveAsksByJamId.get(crew.id) ?? 0) > 0;
                      const crewTitle = crew.title && crew.title !== crew.code ? crew.title : '执行任务中';
                      const isRemoteCloud = crew.executionTarget === 'remote_ssh';
                      const isReviewer = crew.crewRole === 'reviewer';
                      return (
                        <button
                          key={crew.id}
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          title={formatCrewTabTitle(crew)}
                          onClick={() => {
                            setOverflowMenuOpen(false);
                            selectMainPinnedCrew(crew.id, false);
                          }}
                        >
                          {crewWorking ? (
                            <DotMatrix3x3 small />
                          ) : (
                            <IconThread size={12.5} />
                          )}
                          <span style={{ fontFamily: 'var(--font-code)', fontSize: 11.5, flexShrink: 0 }}>
                            {crew.code}
                          </span>
                          {isReviewer && (
                            <span title="独立审查船员" style={{ display: 'inline-flex', opacity: 0.8, flexShrink: 0 }}>
                              <IconShield size={11} />
                            </span>
                          )}
                          {isRemoteCloud && (
                            <span title="云端 SSH 节点" style={{ display: 'inline-flex', opacity: 0.8, flexShrink: 0 }}>
                              <IconCloud size={11.5} />
                            </span>
                          )}
                          <span className="mask-fade-r" style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                            {crewTitle}
                          </span>
                          {crewHasAsk && <span className="capy-tab-alert-dot" aria-label="待审批" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              className="capy-pane-add-btn"
              title="手动派发船员"
              aria-label="手动派发船员"
              onClick={() => onOpenDispatchCrew()}
            >
              <IconPlus size={13.5} />
            </button>
          </nav>

          {/* Right Quiet Action Cluster */}
          <div className="capy-card-actions">
            {canShowDiffTab && (
              <button
                type="button"
                className={`capy-diff-toggle-btn ${subView === 'diff' ? 'active' : ''}`}
                title={subView === 'diff' ? '返回对话视图' : '查看 Git 变更 Diff'}
                onClick={() => {
                  const next = subView === 'diff' ? 'chat' : 'diff';
                  onSubViewChange(next);
                  setGitRefreshTick((n) => n + 1);
                }}
              >
                <IconDiff size={13.5} />
                <span>{subView === 'diff' ? '对话' : '变更'}</span>
                {subView !== 'diff' && displayedChangeCount > 0 && (
                  <span className="capy-view-count">{displayedChangeCount}</span>
                )}
              </button>
            )}

            {isCrewView && wtActive && activeWorktree && (
              <button
                type="button"
                className="capy-header-icon-btn is-merge"
                title="合并 Worktree 变更"
                aria-label="合并 Worktree 变更"
                onClick={() => onOpenMergeModal(activeWorktree, activeJam)}
              >
                <IconGitMerge size={14} />
              </button>
            )}

            {isCrewView && activeJam.status !== 'archived' && !activeJam.settledAt && (
              <button
                type="button"
                className="capy-header-icon-btn"
                title="归档船员（将先检查脏工作树）"
                aria-label="归档船员"
                onClick={() => onRequestArchiveCrew(activeJam)}
              >
                <IconArchive size={14} />
              </button>
            )}

            {/* Quiet ... More Menu (Strictly Scoped: Captain Controls vs Crew Controls) */}
            <div className="capy-more-menu-anchor" ref={moreMenuRef}>
              <button
                type="button"
                className={`capy-header-icon-btn ${moreMenuOpen ? 'active' : ''}`}
                title="更多操作与权限模式"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                disabled={menuBusy}
                onClick={() => {
                  setMoreMenuOpen((v) => !v);
                  setOverflowMenuOpen(false);
                  setConfirmDeleteCrew(false);
                }}
              >
                <IconMoreH size={15} />
              </button>

              {moreMenuOpen && (
                <div className="popover-menu capy-header-menu" role="menu">
                  <div className="capy-menu-section-label">
                    权限模式（{isCrewView ? activeJam.code : captain.alias}）
                  </div>
                  {MODE_MENU_OPTIONS.map((opt) => {
                    const active = currentMode === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={active}
                        className={`capy-menu-item ${active ? 'active' : ''}`}
                        onClick={() => void handleSelectMode(opt.value)}
                      >
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
                          <span>{opt.label}</span>
                          <span className="capy-menu-item-desc">{opt.desc}</span>
                        </div>
                        {active && (
                          <span className="capy-menu-check">
                            <IconCheck size={12.5} />
                          </span>
                        )}
                      </button>
                    );
                  })}

                  <div className="capy-menu-divider" />

                  {isCrewView ? (
                    <>
                      {activeJam.personActive && (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => void handleReleaseCrewPerson()}
                        >
                          <IconUndo size={13} />
                          <span>交还船长统筹</span>
                        </button>
                      )}
                      {canShowDiffTab && (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onSubViewChange(subView === 'diff' ? 'chat' : 'diff');
                            setGitRefreshTick((n) => n + 1);
                          }}
                        >
                          <IconDiff size={13} />
                          <span>{subView === 'diff' ? '返回船员对话' : '打开代码变更 Diff'}</span>
                        </button>
                      )}
                      {wtActive && activeWorktree && (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onOpenMergeModal(activeWorktree, activeJam);
                          }}
                        >
                          <IconGitMerge size={13} />
                          <span>合并 Worktree 变更…</span>
                        </button>
                      )}
                      {activeJam.status !== 'archived' && !activeJam.settledAt && (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onRequestArchiveCrew(activeJam);
                          }}
                        >
                          <IconArchive size={13} />
                          <span>归档船员</span>
                        </button>
                      )}
                      {confirmDeleteCrew ? (
                        <div
                          className="capy-menu-item"
                          style={{ justifyContent: 'space-between', gap: 6, cursor: 'default' }}
                        >
                          <span style={{ color: 'var(--danger)', fontSize: 12 }}>确认删除？</span>
                          <div style={{ display: 'flex', gap: 4 }}>
                            <button
                              type="button"
                              className="btn sm danger"
                              onClick={() => void handleDeleteActiveCrew()}
                            >
                              删除
                            </button>
                            <button
                              type="button"
                              className="btn sm ghost"
                              onClick={() => setConfirmDeleteCrew(false)}
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item danger"
                          onClick={() => setConfirmDeleteCrew(true)}
                        >
                          <IconTrash size={13} />
                          <span>删除船员</span>
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className="capy-menu-item"
                        onClick={() => void handleBindWorkspace()}
                      >
                        <IconFolder size={13} />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
                          <span>{boundWorkspacePath ? '更换项目目录…' : '绑定项目目录…'}</span>
                          <span className="capy-menu-item-desc mask-fade-r">
                            {boundWorkspacePath
                              ? pathBasename(boundWorkspacePath) || boundWorkspacePath
                              : '尚未绑定本地代码目录'}
                          </span>
                        </div>
                      </button>
                      {onEditCaptain && (
                        <button
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => {
                            setMoreMenuOpen(false);
                            onEditCaptain(captain);
                          }}
                        >
                          <IconPalette size={13} />
                          <span>编辑船长资料/头像…</span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className="capy-menu-item"
                        onClick={startInlineRename}
                      >
                        <IconEdit size={13} />
                        <span>重命名船长</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="capy-menu-item"
                        onClick={() => void handleResetContext()}
                      >
                        <IconRefresh size={13} />
                        <span>清空对话上下文</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="capy-menu-item"
                        onClick={() => void handleTogglePause()}
                      >
                        {captain.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                        <span>{captain.paused ? '恢复船长' : '暂停船长'}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Bridge / Split Crew Panel Toggle (shown only when collapsed; expanded panel owns its own close toggle) */}
            {!bridgeOpen && (
              <button
                type="button"
                className={`capy-header-icon-btn capy-bridge-toggle ${hasWorkingCrew || splitCrewJam ? 'has-crew-hint' : ''}`}
                title={
                  splitCrewJam
                    ? `展开右侧分屏（${splitCrewJam.code}）`
                    : hasWorkingCrew
                      ? '展开右侧分屏（有船员运行中）'
                      : '展开右侧舰桥面板'
                }
                aria-label="展开右侧分屏或舰桥面板"
                onClick={onToggleBridge}
              >
                <IconRightPanel size={15} />
                {hasWorkingCrew ? (
                  <DotMatrix3x3 small />
                ) : splitCrewJam ? (
                  <span className="capy-bridge-crew-dot" aria-hidden="true" />
                ) : null}
                {captainLiveAsksCount > 0 && <span className="capy-bridge-alert-dot" />}
              </button>
            )}
          </div>
        </header>

        {/* Notice Banner (retained only when caller explicitly passes noticeMsg) */}
        {noticeMsg && (
          <div className="capy-notice-banner">
            <span>{noticeMsg}</span>
            <button
              type="button"
              className="capy-header-icon-btn"
              style={{ width: 22, height: 22 }}
              title="关闭"
              onClick={() => onDismissNotice?.()}
            >
              <IconClose size={11} />
            </button>
          </div>
        )}

        {/* Main Card Body: ChatPane or Embedded Diff */}
        <div className="capy-main-card-body">
          {subView === 'diff' && canShowDiffTab ? (
            <EmbeddedGitDiffView
              jam={activeJam}
              workspacePath={boundWorkspacePath || activeJam.workspacePath}
              worktree={activeWorktree}
              onSelectCrew={onSelectCrew}
              onOpenMergeModal={
                activeWorktree && activeWorktree.status === 'active'
                  ? () => onOpenMergeModal(activeWorktree, activeJam)
                  : undefined
              }
              onDiffRefreshed={handleDiffRefreshed}
              onRebaseDispatched={(msg) => {
                showToast({ tone: 'success', message: msg });
                onSubViewChange('chat');
              }}
              onDiscarded={(msg) => {
                showToast({ tone: 'info', message: msg });
                onSubViewChange('chat');
              }}
            />
          ) : (
            <ChatPane
              jam={activeJam}
              captain={captain}
              crewList={crewList}
              events={resolvedEvents}
              asks={asks}
              worktree={activeWorktree}
              settings={settings}
              models={models}
              bridgeStatus={bridgeStatus}
              isCrewView={isCrewView}
              workspaceBranch={repoInfo?.branch ?? null}
              onBindWorkspace={!isCrewView ? handleBindWorkspace : undefined}
              onSelectCrew={onSelectCrew}
              onBackToCaptain={onBackToCaptain}
              onOpenBridge={handleRequestOpenBridge}
              onGenUiAction={onGenUiAction}
              onPreviewImage={onPreviewImage}
              onOpenNeedsYou={onOpenNeedsYou}
              onOpenSettings={onOpenSettings}
              onReconnect={onReconnect}
            />
          )}
        </div>
      </section>

      {/* Drawer Backdrop on Compact Screens OR Slide-Over Bridge Drawer over Split Crew */}
      {((bridgeOpen && !showSplitCrewPane && isCompactViewport) ||
        (showSplitCrewPane && bridgeDrawerTab !== null)) && (
        <div
          className="capy-drawer-backdrop"
          onClick={() => {
            if (showSplitCrewPane && bridgeDrawerTab !== null) {
              setBridgeDrawerTab(null);
            } else {
              onToggleBridge();
            }
          }}
          aria-hidden="true"
        />
      )}

      {/* Right Split Pane: Live Crew Chat/Diff OR BridgePanel */}
      {showSplitCrewPane && splitCrewJam ? (
        <SplitCrewPane
          captain={captain}
          splitCrewJam={splitCrewJam}
          crewList={crewList}
          tasks={tasks}
          asks={asks}
          worktrees={worktrees}
          settings={settings}
          models={models}
          bridgeStatus={bridgeStatus}
          splitCrewSubView={splitCrewSubView}
          captainLiveAsksCount={captainLiveAsksCount}
          liveAsksByJamId={liveAsksByJamId}
          onClose={onToggleBridge}
          onSwitchToBridgeTab={(tab) => {
            onBridgeTabChange(tab);
            setBridgeDrawerTab(tab);
          }}
          onSelectSplitCrew={(crewJamId, openDiff) => {
            if (onSelectSplitCrew) {
              onSelectSplitCrew(crewJamId, openDiff);
            } else {
              onSelectCrew(crewJamId, openDiff);
            }
          }}
          onSplitSubViewChange={(view) => onSplitSubViewChange?.(view)}
          onSelectCrew={onSelectCrew}
          onOpenMergeModal={onOpenMergeModal}
          onRequestArchiveCrew={onRequestArchiveCrew}
          onOpenNeedsYou={onOpenNeedsYou}
          onOpenSettings={onOpenSettings}
          onReconnect={onReconnect}
          onGenUiAction={onGenUiAction}
          onPreviewImage={onPreviewImage}
        />
      ) : bridgeOpen ? (
        <BridgePanel
          captain={captain}
          captainJam={captainJam}
          crewList={crewList}
          tasks={tasks}
          asks={asks}
          worktrees={worktrees}
          activeTab={bridgeTab}
          isDrawer={isCompactViewport}
          canSwitchToCrewSplit={Boolean(canSplitSideBySide && crewList.length > 0)}
          splitCrewJam={splitCrewJam}
          onSwitchToCrewSplit={() => onRightPaneModeChange?.('crew')}
          onTabChange={onBridgeTabChange}
          onClose={onToggleBridge}
          onSelectCrew={onSelectCrew}
          onOpenDispatchCrew={onOpenDispatchCrew}
          onRequestArchiveCrew={onRequestArchiveCrew}
          onGenUiAction={handleBridgeGenUiAction}
          onPreviewImage={onPreviewImage}
        />
      ) : null}

      {/* Slide-Over Bridge/Artifacts Drawer while Split Crew Remains Visible */}
      {showSplitCrewPane && splitCrewJam && bridgeDrawerTab !== null && (
        <BridgePanel
          captain={captain}
          captainJam={captainJam}
          crewList={crewList}
          tasks={tasks}
          asks={asks}
          worktrees={worktrees}
          activeTab={bridgeDrawerTab}
          isDrawer={true}
          canSwitchToCrewSplit={true}
          splitCrewJam={splitCrewJam}
          onSwitchToCrewSplit={() => setBridgeDrawerTab(null)}
          onTabChange={(tab) => {
            setBridgeDrawerTab(tab);
            onBridgeTabChange(tab);
          }}
          onClose={() => setBridgeDrawerTab(null)}
          onSelectCrew={(crewJamId, openDiff) => {
            setBridgeDrawerTab(null);
            onSelectCrew(crewJamId, openDiff);
          }}
          onOpenDispatchCrew={(defaultTaskId) => {
            setBridgeDrawerTab(null);
            onOpenDispatchCrew(defaultTaskId);
          }}
          onRequestArchiveCrew={onRequestArchiveCrew}
          onGenUiAction={handleBridgeGenUiAction}
          onPreviewImage={onPreviewImage}
        />
      )}

      <TabContextMenu
        menu={tabMenu}
        onClose={() => setTabMenu(null)}
        onActivate={(tabId) => selectMainPinnedCrew(tabId, false)}
        onCloseOne={onUnpinCrewTab}
        onCloseOthers={handleCloseOtherCrewTabs}
        onCloseRight={handleCloseRightCrewTabs}
      />
    </div>
  );
};

export const CaptainWorkspace = React.memo(CaptainWorkspaceInner);

/* ==========================================================================
   Right Split Pane: Full Live Crew Chat + Diff + Switcher + Bridge Tabs
   ========================================================================== */

const SplitCrewPane: React.FC<{
  captain: CaptainMeta;
  splitCrewJam: Jam;
  crewList: Jam[];
  tasks: CaptainTask[];
  events?: EventRecord[];
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  splitCrewSubView: 'chat' | 'diff';
  captainLiveAsksCount: number;
  liveAsksByJamId: Map<JamId, number>;
  onClose: () => void;
  onSwitchToBridgeTab: (tab: BridgeTab) => void;
  onSelectSplitCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onSplitSubViewChange: (view: 'chat' | 'diff') => void;
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenMergeModal: (worktree: WorktreeRecord, crewJam: Jam) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  captain,
  splitCrewJam,
  crewList,
  tasks,
  events,
  asks,
  worktrees,
  settings,
  models,
  bridgeStatus,
  splitCrewSubView,
  captainLiveAsksCount,
  liveAsksByJamId,
  onClose,
  onSwitchToBridgeTab,
  onSelectSplitCrew,
  onSplitSubViewChange,
  onSelectCrew,
  onOpenMergeModal,
  onRequestArchiveCrew,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect,
  onGenUiAction,
  onPreviewImage,
}) => {
  const { showToast } = useToast();
  const subscribedEvents = useJamEvents(events === undefined ? splitCrewJam.id : null);
  const resolvedEvents = events ?? subscribedEvents;
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDeleteCrew, setConfirmDeleteCrew] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);
  const [unarchiving, setUnarchiving] = useState(false);
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const switcherRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const lastEventSeq = resolvedEvents.length > 0 ? resolvedEvents[resolvedEvents.length - 1].seq : 0;

  useEffect(() => {
    setSwitcherOpen(false);
    setMoreMenuOpen(false);
    setConfirmDeleteCrew(false);
    setDiffFilesCount(null);
  }, [splitCrewJam.id, captain.jamId]);

  useEffect(() => {
    if (!switcherOpen && !moreMenuOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (switcherOpen && switcherRef.current && !switcherRef.current.contains(target)) {
        setSwitcherOpen(false);
      }
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
        setConfirmDeleteCrew(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setSwitcherOpen(false);
        setMoreMenuOpen(false);
        setConfirmDeleteCrew(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [switcherOpen, moreMenuOpen]);

  const splitCrewWorktree = useMemo(() => {
    if (splitCrewJam.worktreeId) {
      return worktrees.find((w) => w.id === splitCrewJam.worktreeId) ?? null;
    }
    return worktrees.find((w) => w.jamId === splitCrewJam.id && w.status === 'active') ?? null;
  }, [splitCrewJam.id, splitCrewJam.worktreeId, worktrees]);

  const splitBoundWorkspacePath = useMemo(() => {
    if (splitCrewJam.workspacePath && !isCaptainDrivePath(splitCrewJam.workspacePath, captain.driveDir)) {
      return splitCrewJam.workspacePath;
    }
    if (
      captain.defaultWorkspacePath &&
      !isCaptainDrivePath(captain.defaultWorkspacePath, captain.driveDir)
    ) {
      return captain.defaultWorkspacePath;
    }
    return '';
  }, [splitCrewJam.workspacePath, captain.defaultWorkspacePath, captain.driveDir]);

  useEffect(() => {
    let canceled = false;

    const runProbe = async () => {
      if (splitCrewWorktree) {
        try {
          const info = await bridge
            .getGitInfo({ jamId: splitCrewJam.id, path: splitCrewWorktree.wtPath })
            .catch(() => null);
          const dirty =
            info === null
              ? await bridge
                  .checkWorktreeDirty({ worktreeId: splitCrewWorktree.id, jamId: splitCrewJam.id })
                  .catch(() => null)
              : null;
          if (canceled) return;
          const liveDirty = Math.max(info?.dirtyCount ?? 0, dirty?.total ?? 0);
          setRepoInfo({
            isGit: true,
            repoRoot: info?.repoRoot || splitCrewWorktree.repoRoot,
            branch: info?.branch || splitCrewWorktree.branch,
            dirtyCount: liveDirty,
          });
        } catch {
          if (!canceled) {
            setRepoInfo({
              isGit: true,
              repoRoot: splitCrewWorktree.repoRoot,
              branch: splitCrewWorktree.branch,
              dirtyCount: 0,
            });
          }
        }
        return;
      }

      if (!splitBoundWorkspacePath) {
        setRepoInfo(null);
        return;
      }

      try {
        const info = await bridge.getGitInfo({
          jamId: splitCrewJam.id,
          path: splitBoundWorkspacePath,
        });
        if (!canceled) setRepoInfo(info);
      } catch {
        if (!canceled) setRepoInfo(null);
      }
    };

    const timer = window.setTimeout(() => {
      void runProbe();
    }, 600);

    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [
    splitCrewJam.id,
    splitCrewJam.status,
    lastEventSeq,
    splitBoundWorkspacePath,
    splitCrewWorktree,
    splitCrewSubView,
    gitRefreshTick,
  ]);

  const canShowDiffTab = Boolean(splitCrewWorktree || repoInfo?.isGit);
  const displayedChangeCount = Math.max(repoInfo?.dirtyCount ?? 0, diffFilesCount ?? 0);

  useEffect(() => {
    if (splitCrewSubView === 'diff' && !canShowDiffTab) {
      onSplitSubViewChange('chat');
    }
  }, [splitCrewSubView, canShowDiffTab, onSplitSubViewChange]);

  const splitCrewAsks = useMemo(
    () => asks.filter((a) => a.jamId === splitCrewJam.id),
    [asks, splitCrewJam.id],
  );

  const openTaskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled').length,
    [tasks],
  );

  const sortedCrewGroups = useMemo(() => {
    const active: Jam[] = [];
    const archived: Jam[] = [];
    const sorted = [...crewList].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const c of sorted) {
      if (c.status === 'archived' || Boolean(c.settledAt)) {
        archived.push(c);
      } else {
        active.push(c);
      }
    }
    return { active, archived };
  }, [crewList]);

  const modeConfigOpt = useMemo(
    () => extractConfigOption(splitCrewJam.configOptions, 'mode'),
    [splitCrewJam.configOptions],
  );
  const currentMode: AcpMode = (
    splitCrewJam.acpMode ||
    modeConfigOpt?.currentValue ||
    settings?.defaultMode ||
    'auto'
  ) as AcpMode;

  const handleSelectMode = async (nextMode: AcpMode) => {
    setMoreMenuOpen(false);
    if (nextMode === currentMode) return;
    setMenuBusy(true);
    try {
      await bridge.setChatConfig(splitCrewJam.id, 'mode', nextMode);
      const label = MODE_MENU_OPTIONS.find((m) => m.value === nextMode)?.label ?? nextMode;
      showToast({ tone: 'success', message: `已切换权限模式为「${label}」` });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleUnarchiveCrew = async () => {
    if (unarchiving) return;
    setMoreMenuOpen(false);
    setUnarchiving(true);
    try {
      await bridge.unarchiveCrew(splitCrewJam.id);
      showToast({ tone: 'success', message: `已恢复船员 ${splitCrewJam.code}` });
    } catch (err) {
      showToast({
        tone: 'error',
        message: `恢复船员失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setUnarchiving(false);
    }
  };

  const handleReleaseCrewPerson = async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      await bridge.releaseCrewPerson(splitCrewJam.id);
      showToast({ tone: 'success', message: `已将船员 ${splitCrewJam.code} 交还船长统筹` });
    } catch (err) {
      showToast({ tone: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleDeleteCrew = async () => {
    setMoreMenuOpen(false);
    setConfirmDeleteCrew(false);
    setMenuBusy(true);
    try {
      await bridge.deleteCrew(splitCrewJam.id);
    } catch (err) {
      showToast({
        tone: 'error',
        message: `删除船员失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleDiffRefreshed = useCallback((count: number) => {
    setDiffFilesCount(count);
  }, []);

  const isArchived = splitCrewJam.status === 'archived' || Boolean(splitCrewJam.settledAt);
  const wtActive = Boolean(splitCrewWorktree && splitCrewWorktree.status === 'active');
  const crewTitle =
    splitCrewJam.title && splitCrewJam.title !== splitCrewJam.code ? splitCrewJam.title : '';
  const crewWorking = splitCrewJam.status === 'working';

  return (
    <aside className="capy-split-crew-card" aria-label={`船员分屏会话 ${splitCrewJam.code}`}>
      {/* 44px Split Crew Card Header */}
      <header className="capy-side-header capy-split-header">
        <div className="capy-split-header-left">
          {/* Active Crew Switcher Pill (does NOT add top tabs to left card) */}
          <div className="capy-split-crew-switcher" ref={switcherRef}>
            <button
              type="button"
              className={`capy-split-crew-trigger ${switcherOpen ? 'open' : ''}`}
              aria-expanded={crewList.length > 1 ? switcherOpen : undefined}
              title={
                crewList.length > 1
                  ? `${splitCrewJam.code}${crewTitle ? ` · ${crewTitle}` : ''}（点击切换右侧船员）`
                  : `${splitCrewJam.code}${crewTitle ? ` · ${crewTitle}` : ''}`
              }
              onClick={() => {
                if (crewList.length <= 1) return;
                setSwitcherOpen((v) => !v);
                setMoreMenuOpen(false);
              }}
            >
              {crewWorking ? (
                <DotMatrix3x3 small />
              ) : (
                <IconThread size={12.5} className="capy-pane-tab-icon" />
              )}
              <span className="capy-split-crew-code">{splitCrewJam.code}</span>
              {crewTitle && (
                <span className="capy-split-crew-title mask-fade-r">· {crewTitle}</span>
              )}
              {crewList.length > 1 && (
                <IconChevDown size={11} className="capy-split-crew-chev" />
              )}
            </button>

            {switcherOpen && crewList.length > 1 && (
              <div className="popover-menu capy-header-menu capy-split-crew-menu" role="menu">
                {sortedCrewGroups.active.length > 0 && (
                  <>
                    <div className="capy-menu-section-label">
                      活跃船员（{sortedCrewGroups.active.length}）
                    </div>
                    {sortedCrewGroups.active.map((crew) => {
                      const active = crew.id === splitCrewJam.id;
                      const working = crew.status === 'working';
                      const hasAsk = (liveAsksByJamId.get(crew.id) ?? 0) > 0;
                      const title = crew.title && crew.title !== crew.code ? crew.title : '船员任务';
                      return (
                        <button
                          key={crew.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`capy-menu-item ${active ? 'active' : ''}`}
                          onClick={() => {
                            setSwitcherOpen(false);
                            onSelectSplitCrew(crew.id, false);
                          }}
                        >
                          {working ? <DotMatrix3x3 small /> : <IconThread size={12.5} />}
                          <span style={{ fontFamily: 'var(--font-code)', fontSize: 11.5, flexShrink: 0 }}>
                            {crew.code}
                          </span>
                          <span className="mask-fade-r" style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                            {title}
                          </span>
                          {hasAsk && <span className="capy-tab-alert-dot" aria-label="待审批" />}
                          {active && (
                            <span className="capy-menu-check">
                              <IconCheck size={12.5} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </>
                )}

                {sortedCrewGroups.archived.length > 0 && (
                  <>
                    {sortedCrewGroups.active.length > 0 && <div className="capy-menu-divider" />}
                    <div className="capy-menu-section-label">
                      已归档（{sortedCrewGroups.archived.length}）
                    </div>
                    {sortedCrewGroups.archived.map((crew) => {
                      const active = crew.id === splitCrewJam.id;
                      const title = crew.title && crew.title !== crew.code ? crew.title : '已归档船员';
                      return (
                        <button
                          key={crew.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          className={`capy-menu-item ${active ? 'active' : ''}`}
                          style={{ opacity: active ? 1 : 0.78 }}
                          onClick={() => {
                            setSwitcherOpen(false);
                            onSelectSplitCrew(crew.id, false);
                          }}
                        >
                          <IconArchive size={12} />
                          <span style={{ fontFamily: 'var(--font-code)', fontSize: 11.5, flexShrink: 0 }}>
                            {crew.code}
                          </span>
                          <span className="mask-fade-r" style={{ flex: 1, minWidth: 0, textAlign: 'left' }}>
                            {title}
                          </span>
                          {active && (
                            <span className="capy-menu-check">
                              <IconCheck size={12.5} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            )}
          </div>

          {/* Quick Bridge Tabs: 概览 / 任务 / Drive / 产物 */}
          <div className="capy-split-bridge-tabs" role="tablist" aria-label="快览右侧舰桥抽屉">
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="capy-side-tab"
              title="右滑抽屉快览舰桥概览"
              onClick={() => onSwitchToBridgeTab('overview')}
            >
              <IconOverview size={12.5} />
              <span className="capy-side-tab-label">概览</span>
              {captainLiveAsksCount > 0 && (
                <span className="capy-side-tab-badge danger">{captainLiveAsksCount}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="capy-side-tab"
              title="右滑抽屉快览舰桥任务板"
              onClick={() => onSwitchToBridgeTab('tasks')}
            >
              <span className="capy-side-tab-label">任务</span>
              {openTaskCount > 0 && <span className="capy-side-tab-count">{openTaskCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="capy-side-tab"
              title="右滑抽屉快览 Captain Drive"
              onClick={() => onSwitchToBridgeTab('drive')}
            >
              <span className="capy-side-tab-label">Drive</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="capy-side-tab"
              title="右滑抽屉快览产物画廊"
              onClick={() => onSwitchToBridgeTab('artifacts')}
            >
              <span className="capy-side-tab-label">产物</span>
            </button>
          </div>
        </div>

        {/* Right Crew Action Cluster */}
        <div className="capy-card-actions">
          {isArchived && (
            <button
              type="button"
              className="capy-diff-toggle-btn"
              disabled={unarchiving}
              title="恢复该船员到活跃列表"
              onClick={() => void handleUnarchiveCrew()}
            >
              <IconUndo size={12.5} />
              <span>{unarchiving ? '恢复中…' : '恢复'}</span>
            </button>
          )}

          {canShowDiffTab && (
            <button
              type="button"
              className={`capy-diff-toggle-btn ${splitCrewSubView === 'diff' ? 'active' : ''}`}
              title={splitCrewSubView === 'diff' ? '返回对话视图' : '查看 Git 变更 Diff'}
              onClick={() => {
                const next = splitCrewSubView === 'diff' ? 'chat' : 'diff';
                onSplitSubViewChange(next);
                setGitRefreshTick((n) => n + 1);
              }}
            >
              <IconDiff size={13.5} />
              <span>{splitCrewSubView === 'diff' ? '对话' : '变更'}</span>
              {splitCrewSubView !== 'diff' && displayedChangeCount > 0 && (
                <span className="capy-view-count">{displayedChangeCount}</span>
              )}
            </button>
          )}

          {wtActive && splitCrewWorktree && (
            <button
              type="button"
              className="capy-header-icon-btn is-merge"
              title="合并 Worktree 变更"
              aria-label="合并 Worktree 变更"
              onClick={() => onOpenMergeModal(splitCrewWorktree, splitCrewJam)}
            >
              <IconGitMerge size={14} />
            </button>
          )}

          {!isArchived && (
            <button
              type="button"
              className="capy-header-icon-btn"
              title="归档船员（将先检查脏工作树）"
              aria-label="归档船员"
              onClick={() => onRequestArchiveCrew(splitCrewJam)}
            >
              <IconArchive size={14} />
            </button>
          )}

          <div className="capy-more-menu-anchor" ref={moreMenuRef}>
            <button
              type="button"
              className={`capy-header-icon-btn ${moreMenuOpen ? 'active' : ''}`}
              title="更多操作与权限模式"
              aria-label="更多操作"
              aria-expanded={moreMenuOpen}
              disabled={menuBusy}
              onClick={() => {
                setMoreMenuOpen((v) => !v);
                setSwitcherOpen(false);
                setConfirmDeleteCrew(false);
              }}
            >
              <IconMoreH size={15} />
            </button>

            {moreMenuOpen && (
              <div className="popover-menu capy-header-menu" role="menu">
                <div className="capy-menu-section-label">
                  权限模式（{splitCrewJam.code}）
                </div>
                {MODE_MENU_OPTIONS.map((opt) => {
                  const active = currentMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className={`capy-menu-item ${active ? 'active' : ''}`}
                      onClick={() => void handleSelectMode(opt.value)}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
                        <span>{opt.label}</span>
                        <span className="capy-menu-item-desc">{opt.desc}</span>
                      </div>
                      {active && (
                        <span className="capy-menu-check">
                          <IconCheck size={12.5} />
                        </span>
                      )}
                    </button>
                  );
                })}

                <div className="capy-menu-divider" />

                {splitCrewJam.personActive && (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => void handleReleaseCrewPerson()}
                  >
                    <IconUndo size={13} />
                    <span>交还船长统筹</span>
                  </button>
                )}

                {canShowDiffTab && (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onSplitSubViewChange(splitCrewSubView === 'diff' ? 'chat' : 'diff');
                      setGitRefreshTick((n) => n + 1);
                    }}
                  >
                    <IconDiff size={13} />
                    <span>{splitCrewSubView === 'diff' ? '返回船员对话' : '打开代码变更 Diff'}</span>
                  </button>
                )}

                {wtActive && splitCrewWorktree && (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onOpenMergeModal(splitCrewWorktree, splitCrewJam);
                    }}
                  >
                    <IconGitMerge size={13} />
                    <span>合并 Worktree 变更…</span>
                  </button>
                )}

                {isArchived ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => void handleUnarchiveCrew()}
                  >
                    <IconUndo size={13} />
                    <span>恢复船员</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onRequestArchiveCrew(splitCrewJam);
                    }}
                  >
                    <IconArchive size={13} />
                    <span>归档船员</span>
                  </button>
                )}

                {confirmDeleteCrew ? (
                  <div
                    className="capy-menu-item"
                    style={{ justifyContent: 'space-between', gap: 6, cursor: 'default' }}
                  >
                    <span style={{ color: 'var(--danger)', fontSize: 12 }}>确认删除？</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      <button
                        type="button"
                        className="btn sm danger"
                        onClick={() => void handleDeleteCrew()}
                      >
                        删除
                      </button>
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => setConfirmDeleteCrew(false)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item danger"
                    onClick={() => setConfirmDeleteCrew(true)}
                  >
                    <IconTrash size={13} />
                    <span>删除船员</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="capy-header-icon-btn"
            title="收起右侧分屏"
            aria-label="收起右侧分屏"
            onClick={onClose}
          >
            <IconRightPanel size={15} />
          </button>
        </div>
      </header>

      <div className="capy-main-card-body">
        {splitCrewSubView === 'diff' && canShowDiffTab ? (
          <EmbeddedGitDiffView
            jam={splitCrewJam}
            workspacePath={splitBoundWorkspacePath || splitCrewJam.workspacePath}
            worktree={splitCrewWorktree}
            onSelectCrew={onSelectCrew}
            onOpenMergeModal={
              wtActive && splitCrewWorktree
                ? () => onOpenMergeModal(splitCrewWorktree, splitCrewJam)
                : undefined
            }
            onDiffRefreshed={handleDiffRefreshed}
            onRebaseDispatched={(msg) => {
              showToast({ tone: 'success', message: msg });
              onSplitSubViewChange('chat');
            }}
            onDiscarded={(msg) => {
              showToast({ tone: 'info', message: msg });
              onSplitSubViewChange('chat');
            }}
          />
        ) : (
          <ChatPane
            jam={splitCrewJam}
            captain={captain}
            crewList={crewList}
            events={resolvedEvents}
            asks={splitCrewAsks}
            worktree={splitCrewWorktree}
            settings={settings}
            models={models}
            bridgeStatus={bridgeStatus}
            isCrewView={true}
            workspaceBranch={repoInfo?.branch ?? null}
            onSelectCrew={onSelectCrew}
            onBackToCaptain={() => onSwitchToBridgeTab('overview')}
            onOpenBridge={(tab) => onSwitchToBridgeTab(tab ?? 'overview')}
            onGenUiAction={onGenUiAction}
            onPreviewImage={onPreviewImage}
            onOpenNeedsYou={onOpenNeedsYou}
            onOpenSettings={onOpenSettings}
            onReconnect={onReconnect}
          />
        )}
      </div>
    </aside>
  );
});

/* ==========================================================================
   Embedded Git / Worktree Diff Viewer
   ========================================================================== */

export const EmbeddedGitDiffView: React.FC<{
  jam: Jam;
  workspacePath?: string;
  worktree: WorktreeRecord | null;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenMergeModal?: () => void;
  onDiffRefreshed?: (filesCount: number) => void;
  onRebaseDispatched?: (msg: string) => void;
  onDiscarded?: (msg: string) => void;
}> = ({
  jam,
  workspacePath,
  worktree,
  onSelectCrew,
  onOpenMergeModal,
  onDiffRefreshed,
  onRebaseDispatched,
  onDiscarded,
}) => {
  const [diff, setDiff] = useState<RepoDiff | WorktreeDiff | null>(null);
  const [selectedFilePath, setSelectedFilePath] = useState('');
  const [viewMode, setViewMode] = useState<'stacked' | 'split'>('stacked');
  const [ignoreWs, setIgnoreWs] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rebasing, setRebasing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [reviewMenuOpen, setReviewMenuOpen] = useState(false);
  const [dispatchingReviewKind, setDispatchingReviewKind] = useState<WorktreeReviewKind | null>(null);
  const [dispatchedReview, setDispatchedReview] = useState<{
    crewId: JamId;
    crewCode: string;
    kind: WorktreeReviewKind;
  } | null>(null);
  const reviewMenuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setReviewMenuOpen(false);
    setDispatchedReview(null);
  }, [worktree?.id]);

  useEffect(() => {
    if (!reviewMenuOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (reviewMenuRef.current && !reviewMenuRef.current.contains(e.target as Node)) {
        setReviewMenuOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setReviewMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [reviewMenuOpen]);

  const loadDiff = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await bridge.getGitDiff({
        ...(worktree
          ? { worktreeId: worktree.id }
          : { jamId: jam.id, path: workspacePath || jam.workspacePath }),
        ignoreWhitespace: ignoreWs,
      });
      setDiff(res);
      onDiffRefreshed?.(res.files.length);
      setSelectedFilePath((prev) => {
        if (res.files.length === 0) return '';
        if (prev && res.files.some((f) => f.path === prev)) return prev;
        return res.files[0].path;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [worktree, jam.id, jam.workspacePath, workspacePath, ignoreWs, onDiffRefreshed]);

  useEffect(() => {
    setConfirmDiscard(false);
    void loadDiff();
  }, [loadDiff]);

  const activeFile: WorktreeDiffFile | null = useMemo(() => {
    if (!diff || diff.files.length === 0) return null;
    return diff.files.find((f) => f.path === selectedFilePath) ?? diff.files[0];
  }, [diff, selectedFilePath]);

  const handleDiscard = async () => {
    if (!worktree) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      await bridge.discardWorktree(worktree.id, true);
      setConfirmDiscard(false);
      onDiscarded?.('已放弃变更并回收 Worktree');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const hasConflicts = Boolean(diff && 'hasConflicts' in diff && diff.hasConflicts);
  const conflictFiles: string[] = useMemo(() => {
    if (!diff || !('conflictFiles' in diff) || !Array.isArray(diff.conflictFiles)) return [];
    return diff.conflictFiles.filter((f): f is string => typeof f === 'string' && f.trim().length > 0);
  }, [diff]);

  const handleDispatchRebase = async () => {
    if (!worktree || rebasing) return;
    setRebasing(true);
    setErrorMsg(null);
    try {
      await bridge.rebaseWorktree({
        worktreeId: worktree.id,
        ...(conflictFiles.length > 0 ? { conflictFiles } : {}),
      });
      onRebaseDispatched?.(`已派回船员 ${jam.code} 自动执行 Rebase 并解决冲突`);
    } catch (err) {
      setErrorMsg(`派回 Rebase 失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setRebasing(false);
    }
  };

  const handleDispatchReview = async (reviewKind: WorktreeReviewKind) => {
    if (!worktree || dispatchingReviewKind) return;
    setReviewMenuOpen(false);
    setDispatchingReviewKind(reviewKind);
    setErrorMsg(null);
    try {
      const res = await bridge.reviewWorktree({
        worktreeId: worktree.id,
        reviewKind,
      });
      if (res?.jam?.id) {
        setDispatchedReview({
          crewId: res.jam.id,
          crewCode: res.jam.code || '审查船员',
          kind: reviewKind,
        });
      }
    } catch (err) {
      setErrorMsg(`派发独立审查失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDispatchingReviewKind(null);
    }
  };

  const effectiveReviewStatus: WorktreeReviewStatus =
    worktree?.reviewStatus ?? (dispatchedReview ? 'running' : 'none');
  const reviewMeta = REVIEW_STATUS_META[effectiveReviewStatus] ?? REVIEW_STATUS_META.none;
  const effectiveReviewCrewId = worktree?.reviewCrewId || dispatchedReview?.crewId;
  const reviewSummaryText = worktree?.reviewSummary?.trim() || '';

  return (
    <div
      className="v2-page"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        flex: 1,
        minHeight: 0,
        padding: '14px 18px',
        overflow: 'hidden',
      }}
    >
      {/* Toolbar */}
      <div className="capy-diff-toolbar">
        <span className="badge primary" style={{ fontFamily: 'var(--font-code)' }}>
          <IconBranch size={11} />
          <span style={{ marginLeft: 4 }}>{diff?.branch || worktree?.branch || 'HEAD'}</span>
        </span>
        {worktree && (
          <span className="badge" style={{ fontFamily: 'var(--font-code)' }}>
            Worktree
          </span>
        )}
        <button
          type="button"
          className="icon-btn sm"
          title="刷新代码变更"
          disabled={loading}
          onClick={() => void loadDiff()}
        >
          <IconRefresh size={13} />
        </button>

        <div className="segmented-row" style={{ width: 108 }}>
          <button
            type="button"
            className={`segmented-opt ${viewMode === 'stacked' ? 'active' : ''}`}
            style={{ height: 24 }}
            onClick={() => setViewMode('stacked')}
          >
            堆叠
          </button>
          <button
            type="button"
            className={`segmented-opt ${viewMode === 'split' ? 'active' : ''}`}
            style={{ height: 24 }}
            onClick={() => setViewMode('split')}
          >
            分栏
          </button>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={ignoreWs}
            onChange={(e) => setIgnoreWs(e.target.checked)}
          />
          <span>忽略空白</span>
        </label>

        {diff && (
          <span style={{ fontSize: 12, fontVariantNumeric: 'tabular-nums' }}>
            <span style={{ color: 'var(--diff-add)' }}>+{diff.totalAdditions}</span>{' '}
            <span style={{ color: 'var(--diff-del)' }}>-{diff.totalDeletions}</span>
          </span>
        )}

        {worktree && worktree.status === 'active' && (
          <div className="capy-diff-toolbar-actions">
            {/* Independent Review Gate Status Badge */}
            <span
              className={`badge capy-review-badge ${reviewMeta.className}`}
              title={reviewSummaryText || reviewMeta.defaultTitle}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {effectiveReviewStatus === 'running' ? (
                <DotMatrix3x3 small />
              ) : effectiveReviewStatus === 'passed' ? (
                <IconCheck size={11} />
              ) : effectiveReviewStatus === 'issues' ? (
                <IconAlertCircle size={11} />
              ) : (
                <IconShield size={11} />
              )}
              <span>{reviewMeta.label}</span>
            </span>

            {/* Quick jump to reviewer crew when running or previously assigned */}
            {effectiveReviewCrewId && onSelectCrew && (
              <button
                type="button"
                className="btn sm"
                title="跳转到独立审查船员会话查看详情"
                onClick={() => onSelectCrew(effectiveReviewCrewId, false)}
              >
                <span>查看审查船员</span>
              </button>
            )}

            {/* Independent Review Action Menu */}
            <div className="capy-more-menu-anchor" ref={reviewMenuRef} style={{ position: 'relative' }}>
              <button
                type="button"
                className={`btn sm ${reviewMenuOpen ? 'active' : ''}`}
                disabled={loading || Boolean(dispatchingReviewKind)}
                aria-expanded={reviewMenuOpen}
                title="派发独立审查船员执行代码审查或去噪整理"
                onClick={() => setReviewMenuOpen((v) => !v)}
              >
                <IconShield size={12.5} />
                <span>
                  {dispatchingReviewKind ? `派发 /${dispatchingReviewKind}…` : '派独立审查'}
                </span>
                <IconChevDown size={11} />
              </button>

              {reviewMenuOpen && (
                <div
                  className="popover-menu capy-header-menu capy-review-menu"
                  role="menu"
                  style={{ right: 0, left: 'auto', minWidth: 268, zIndex: 70 }}
                >
                  <div className="capy-menu-section-label">选择独立审查门禁</div>
                  {WORKTREE_REVIEW_OPTIONS.map((opt) => (
                    <button
                      key={opt.kind}
                      type="button"
                      role="menuitem"
                      className="capy-menu-item"
                      disabled={Boolean(dispatchingReviewKind)}
                      onClick={() => void handleDispatchReview(opt.kind)}
                    >
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, flex: 1, minWidth: 0 }}>
                        <span style={{ fontWeight: opt.kind === 'thermos' ? 600 : 500 }}>
                          {opt.label}
                        </span>
                        <span className="capy-menu-item-desc">{opt.desc}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {confirmDiscard ? (
              <div className="inline-confirm-group">
                <span className="inline-confirm-label">确认丢弃改动？</span>
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={loading}
                  onClick={() => void handleDiscard()}
                >
                  确认丢弃
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={loading}
                  onClick={() => setConfirmDiscard(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn sm danger"
                disabled={loading}
                onClick={() => setConfirmDiscard(true)}
              >
                放弃并回收
              </button>
            )}
            {onOpenMergeModal && (
              <button
                type="button"
                className="btn sm primary"
                disabled={loading || hasConflicts}
                title={hasConflicts ? '存在合并冲突，请先派回船员 Rebase 或手动解决冲突' : '选择 Squash 或 Merge 合并'}
                onClick={onOpenMergeModal}
              >
                合并变更…
              </button>
            )}
          </div>
        )}
      </div>

      {/* Independent Review Summary / Dispatch Feedback Sub-line */}
      {worktree && (reviewSummaryText || dispatchedReview) && (
        <div
          className={`capy-review-summary-bar ${reviewMeta.className}`}
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            padding: '6px 10px',
            borderRadius: 8,
            border: '1px solid var(--border-secondary)',
            background: 'var(--bg-secondary)',
            fontSize: 12,
            color: 'var(--fg-secondary)',
          }}
        >
          <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
            {reviewSummaryText
              ? `审查结论：${reviewSummaryText}`
              : dispatchedReview
                ? `已派出独立审查船员 ${dispatchedReview.crewCode} 执行 /${dispatchedReview.kind} 审查。`
                : ''}
          </span>
          {effectiveReviewCrewId && onSelectCrew && (
            <button
              type="button"
              className="btn sm"
              onClick={() => onSelectCrew(effectiveReviewCrewId, false)}
            >
              前往查看 {dispatchedReview?.crewCode || '审查船员'}
            </button>
          )}
        </div>
      )}

      {hasConflicts && (
        <div
          className="error-banner"
          style={{
            flexShrink: 0,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
            <span>
              检测到当前 Worktree 与目标分支存在合并冲突
              {conflictFiles.length > 0 ? `（涉及 ${conflictFiles.length} 个文件）` : ''}
              ，请先解决冲突后再合并。
            </span>
            {worktree && worktree.status === 'active' && (
              <button
                type="button"
                className="btn sm primary"
                disabled={rebasing || loading}
                onClick={() => void handleDispatchRebase()}
              >
                {rebasing ? '正在派回船员…' : '派回船员自动 Rebase'}
              </button>
            )}
          </div>
          {conflictFiles.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {conflictFiles.slice(0, 8).map((file) => (
                <code
                  key={file}
                  style={{
                    fontSize: 11.5,
                    padding: '2px 6px',
                    borderRadius: 4,
                    background: 'var(--bg-tertiary)',
                    color: 'var(--fg-primary)',
                  }}
                >
                  {file}
                </code>
              ))}
              {conflictFiles.length > 8 && (
                <span style={{ fontSize: 11.5, opacity: 0.85 }}>
                  等共 {conflictFiles.length} 个冲突文件
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {errorMsg && (
        <div className="error-banner" style={{ flexShrink: 0 }}>
          {errorMsg}
        </div>
      )}

      {/* File list + Diff Viewer (Responsive layout controlled by styles.css `.v2-split`) */}
      <div className="v2-split" style={{ flex: 1, minHeight: 0 }}>
        <div
          className="v2-card"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 3,
            overflowY: 'auto',
            padding: 8,
            minHeight: 0,
          }}
        >
          {diff && diff.files.length > 0 ? (
            diff.files.map((f) => (
              <button
                key={f.path}
                type="button"
                className={`capy-crew-row ${activeFile?.path === f.path ? 'selected' : ''}`}
                style={{ width: '100%', height: 28, padding: '0 8px', fontSize: 12 }}
                onClick={() => setSelectedFilePath(f.path)}
              >
                <span className="badge" style={{ fontSize: 10 }}>
                  {f.status[0]?.toUpperCase() || 'M'}
                </span>
                <span
                  className="capy-crew-title mask-fade-r"
                  style={{ textAlign: 'left', fontFamily: 'var(--font-code)' }}
                  title={f.path}
                >
                  {f.path}
                </span>
                <span style={{ fontSize: 11, color: 'var(--diff-add)' }}>+{f.additions}</span>
                <span style={{ fontSize: 11, color: 'var(--diff-del)' }}>-{f.deletions}</span>
              </button>
            ))
          ) : (
            <div className="rp-empty-inline">
              {loading ? '正在计算变更…' : '工作区干净，暂无未提交变更'}
            </div>
          )}
        </div>

        <div style={{ minHeight: 0, overflow: 'auto' }}>
          {activeFile ? (
            <PatchViewer patch={activeFile.patch} mode={viewMode} />
          ) : (
            <div className="rp-empty-inline">
              {loading ? '加载 Diff 中…' : '选择左侧文件查看差异，或等待船员产出代码修改'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

const MAX_INITIAL_PATCH_LINES = 1200;

const PatchViewer: React.FC<{ patch: string; mode: 'stacked' | 'split' }> = React.memo(({ patch, mode }) => {
  const [showFull, setShowFull] = useState(false);
  useEffect(() => {
    setShowFull(false);
  }, [patch]);

  const allLines = useMemo(() => (patch || '').split('\n'), [patch]);
  const isTruncated = !showFull && allLines.length > MAX_INITIAL_PATCH_LINES;
  const lines = isTruncated ? allLines.slice(0, MAX_INITIAL_PATCH_LINES) : allLines;
  const remainingCount = allLines.length - lines.length;

  const truncateBanner = isTruncated ? (
    <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, borderTop: '1px solid var(--border-secondary)', background: 'var(--bg-secondary)' }}>
      <span style={{ fontSize: 12, color: 'var(--fg-secondary)' }}>
        单文件 Diff 较长（共 {allLines.length} 行），当前仅渲染前 {MAX_INITIAL_PATCH_LINES} 行以保持流畅
      </span>
      <button type="button" className="btn sm" onClick={() => setShowFull(true)}>
        展开剩余 {remainingCount} 行
      </button>
    </div>
  ) : null;

  if (mode === 'stacked') {
    return (
      <div className="diff-stacked">
        {lines.map((line, i) => {
          const cls =
            line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : '';
          return (
            <div key={i} className={`diff-line ${cls}`}>
              {line || ' '}
            </div>
          );
        })}
        {truncateBanner}
      </div>
    );
  }

  const leftLines: Array<{ text: string; cls: string }> = [];
  const rightLines: Array<{ text: string; cls: string }> = [];
  for (const line of lines) {
    if (line.startsWith('@@')) {
      leftLines.push({ text: line, cls: 'hunk' });
      rightLines.push({ text: line, cls: 'hunk' });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      leftLines.push({ text: line, cls: 'del' });
      rightLines.push({ text: ' ', cls: '' });
    } else if (line.startsWith('+') && !line.startsWith('+++')) {
      leftLines.push({ text: ' ', cls: '' });
      rightLines.push({ text: line, cls: 'add' });
    } else {
      leftLines.push({ text: line, cls: '' });
      rightLines.push({ text: line, cls: '' });
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="diff-split">
        <div style={{ borderRight: '1px solid var(--border-secondary)', minWidth: 0, overflowX: 'auto' }}>
          {leftLines.map((l, i) => (
            <div key={i} className={`diff-line ${l.cls}`}>
              {l.text || ' '}
            </div>
          ))}
        </div>
        <div style={{ minWidth: 0, overflowX: 'auto' }}>
          {rightLines.map((l, i) => (
            <div key={i} className={`diff-line ${l.cls}`}>
              {l.text || ' '}
            </div>
          ))}
        </div>
      </div>
      {truncateBanner}
    </div>
  );
});
