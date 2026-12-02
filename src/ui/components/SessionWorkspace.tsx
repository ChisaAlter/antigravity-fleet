import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  extractConfigOption,
  type AcpMode,
  type AntigravityModelInfo,
  type AppSettings,
  type EventRecord,
  type Jam,
  type JamId,
  type PendingAsk,
  type RepoInfo,
  type WorktreeRecord,
} from '../../shared/protocol';
import { bridge, type BridgeStatus, type StreamDelta } from '../bridge';
import {
  EmbeddedGitDiffView,
  TabContextMenu,
  reorderPinnedTabIds,
  type TabContextMenuState,
} from './CaptainWorkspace';
import { ChatPane } from './ChatPane';
import type { GenUiHostAction } from './GenerativeUI';
import {
  DotMatrix3x3,
  IconArchive,
  IconCheck,
  IconChevDown,
  IconClose,
  IconDiff,
  IconEdit,
  IconFolder,
  IconHelm,
  IconMoreH,
  IconPlus,
  IconThread,
  IconTrash,
} from './Icons';
import { useToast } from './Toast';

export interface SessionWorkspaceProps {
  sessionJam: Jam;
  allSessions: Jam[];
  pinnedSessionTabIds: JamId[];
  events: EventRecord[];
  delta?: StreamDelta;
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  subView: 'chat' | 'diff';
  noticeMsg?: string | null;
  onDismissNotice?: () => void;
  onSubViewChange: (view: 'chat' | 'diff') => void;
  onSelectSession: (sessionJamId: JamId) => void;
  onCreateSession: () => void;
  onPinSessionTab: (sessionJamId: JamId) => void;
  onUnpinSessionTab: (sessionJamId: JamId) => void;
  onReorderPinnedSessionTabs?: (nextOrder: JamId[]) => void;
  onPromoteToCaptain: (sessionJam: Jam) => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

const MODE_MENU_OPTIONS: Array<{ value: AcpMode; label: string; desc: string }> = [
  { value: 'auto', label: '全自动', desc: '自动放行常规工具调用' },
  { value: 'accept-edits', label: '自动编辑', desc: '自动读写文件，命令确认' },
  { value: 'default', label: '默认询问', desc: '敏感读写与命令均询问' },
  { value: 'plan', label: '规划只读', desc: '仅阅读分析，不改文件' },
];

const MAX_VISIBLE_SESSION_TABS = 6;

function pathBasename(pathStr?: string | null): string {
  if (!pathStr) return '';
  const clean = pathStr.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

function getSessionTabTitle(jam: Jam): string {
  const title = (jam.title ?? '').trim();
  if (title) return title;
  return jam.code || '新会话';
}

function parseSidebarSessionDrag(dt: DataTransfer | null): JamId | null {
  if (!dt) return null;
  const rawCustom = dt.getData('application/x-agy-sidebar-session');
  if (rawCustom) {
    const trimmed = rawCustom.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { jamId?: string; sessionId?: string; id?: string };
        const id = (parsed.jamId || parsed.sessionId || parsed.id || '').trim();
        if (id) return id;
      } catch {
        // fallback below
      }
    } else if (trimmed) {
      return trimmed;
    }
  }
  const rawText = dt.getData('text/plain');
  if (rawText && rawText.startsWith('agy-session:')) {
    const id = rawText.slice('agy-session:'.length).trim();
    if (id) return id;
  }
  return null;
}

function hasSidebarSessionDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  const types = Array.from(dt.types ?? []);
  if (types.includes('application/x-agy-session-tab')) return false;
  return types.includes('application/x-agy-sidebar-session') || types.includes('text/plain');
}

const SessionWorkspaceInner: React.FC<SessionWorkspaceProps> = ({
  sessionJam,
  allSessions,
  pinnedSessionTabIds,
  events,
  asks,
  worktrees,
  settings,
  models,
  bridgeStatus,
  subView,
  noticeMsg,
  onDismissNotice,
  onSubViewChange,
  onSelectSession,
  onCreateSession,
  onPinSessionTab,
  onUnpinSessionTab,
  onReorderPinnedSessionTabs,
  onPromoteToCaptain,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect,
  onGenUiAction,
  onPreviewImage,
}) => {
  const { showToast } = useToast();
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [overflowMenuOpen, setOverflowMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renamingSession, setRenamingSession] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [menuBusy, setMenuBusy] = useState(false);
  const [isTabDragOver, setIsTabDragOver] = useState(false);
  const [draggingSessionId, setDraggingSessionId] = useState<JamId | null>(null);
  const [dropTarget, setDropTarget] = useState<{ tabId: JamId; pos: 'before' | 'after' } | null>(null);
  const [tabMenu, setTabMenu] = useState<TabContextMenuState | null>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const overflowMenuRef = useRef<HTMLDivElement>(null);

  const lastEventSeq = events.length > 0 ? events[events.length - 1].seq : 0;

  useEffect(() => {
    setMoreMenuOpen(false);
    setOverflowMenuOpen(false);
    setConfirmDelete(false);
    setRenamingSession(false);
    setDiffFilesCount(null);
    setTabMenu(null);
  }, [sessionJam.id]);

  // Close header menus on outside click or capture-phase Escape
  useEffect(() => {
    if (!moreMenuOpen && !overflowMenuOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreMenuOpen && moreMenuRef.current && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
        setConfirmDelete(false);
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
        setConfirmDelete(false);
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
    if (sessionJam.worktreeId) {
      return worktrees.find((w) => w.id === sessionJam.worktreeId) ?? null;
    }
    return null;
  }, [sessionJam.worktreeId, worktrees]);

  const boundWorkspacePath = (sessionJam.workspacePath ?? '').trim();

  const liveAsksByJamId = useMemo(() => {
    const map = new Map<JamId, number>();
    for (const ask of asks) {
      if (ask.status !== 'live') continue;
      map.set(ask.jamId, (map.get(ask.jamId) ?? 0) + 1);
    }
    return map;
  }, [asks]);

  const pinnedIdSet = useMemo(() => new Set<JamId>(pinnedSessionTabIds), [pinnedSessionTabIds]);

  // Build displayed tabs: pinned session tabs + ensure active sessionJam is always visible.
  const headerSessionTabs = useMemo(() => {
    const byId = new Map<JamId, Jam>(allSessions.map((s) => [s.id, s]));
    byId.set(sessionJam.id, sessionJam);
    const ordered: Jam[] = [];
    const seen = new Set<JamId>();

    if (!pinnedIdSet.has(sessionJam.id)) {
      ordered.push(sessionJam);
      seen.add(sessionJam.id);
    }
    for (const id of pinnedSessionTabIds) {
      if (seen.has(id)) continue;
      const found = byId.get(id);
      if (found) {
        ordered.push(found);
        seen.add(id);
      }
    }
    if (ordered.length === 0) {
      ordered.push(sessionJam);
    }
    return ordered;
  }, [allSessions, sessionJam, pinnedSessionTabIds, pinnedIdSet]);

  const { visibleTabs, overflowTabs } = useMemo(() => {
    if (headerSessionTabs.length <= MAX_VISIBLE_SESSION_TABS) {
      return { visibleTabs: headerSessionTabs, overflowTabs: [] as Jam[] };
    }
    const baseVisible = headerSessionTabs.slice(0, MAX_VISIBLE_SESSION_TABS);
    const baseOverflow = headerSessionTabs.slice(MAX_VISIBLE_SESSION_TABS);
    if (!baseVisible.some((s) => s.id === sessionJam.id)) {
      const idxInOverflow = baseOverflow.findIndex((s) => s.id === sessionJam.id);
      if (idxInOverflow >= 0) {
        const bumped = baseVisible[baseVisible.length - 1];
        const nextVisible = [...baseVisible.slice(0, -1), baseOverflow[idxInOverflow]];
        const nextOverflow = [
          bumped,
          ...baseOverflow.slice(0, idxInOverflow),
          ...baseOverflow.slice(idxInOverflow + 1),
        ];
        return { visibleTabs: nextVisible, overflowTabs: nextOverflow };
      }
    }
    return { visibleTabs: baseVisible, overflowTabs: baseOverflow };
  }, [headerSessionTabs, sessionJam.id]);

  const handleTabBarDragOver = (e: React.DragEvent) => {
    if (!hasSidebarSessionDrag(e.dataTransfer)) return;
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
    const sessionId = parseSidebarSessionDrag(e.dataTransfer);
    if (!sessionId) return;
    e.preventDefault();
    e.stopPropagation();
    onPinSessionTab(sessionId);
  };

  // Probe Git repo status when a local directory is bound
  useEffect(() => {
    let canceled = false;
    if (!boundWorkspacePath) {
      setRepoInfo(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void bridge
        .getGitInfo({ jamId: sessionJam.id, path: boundWorkspacePath })
        .then((info) => {
          if (!canceled) setRepoInfo(info);
        })
        .catch(() => {
          if (!canceled) setRepoInfo(null);
        });
    }, 600);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [
    sessionJam.id,
    sessionJam.status,
    lastEventSeq,
    boundWorkspacePath,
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
    () => extractConfigOption(sessionJam.configOptions, 'mode'),
    [sessionJam.configOptions],
  );
  const currentMode: AcpMode = (
    sessionJam.acpMode ||
    modeConfigOpt?.currentValue ||
    settings?.defaultMode ||
    'auto'
  ) as AcpMode;

  const handleSelectMode = async (nextMode: AcpMode) => {
    setMoreMenuOpen(false);
    if (nextMode === currentMode) return;
    setMenuBusy(true);
    try {
      await bridge.setChatConfig(sessionJam.id, 'mode', nextMode);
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
        '选择会话绑定的本地项目目录',
      );
      if (!picked) return;
      await bridge.setWorkspace(sessionJam.id, picked);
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
  }, [boundWorkspacePath, sessionJam.id, showToast]);

  const startInlineRename = () => {
    setMoreMenuOpen(false);
    setRenameDraft(getSessionTabTitle(sessionJam));
    setRenamingSession(true);
  };

  const commitInlineRename = async () => {
    const trimmed = renameDraft.trim().slice(0, 60);
    setRenamingSession(false);
    if (!trimmed || trimmed === (sessionJam.title ?? '').trim()) return;
    try {
      await bridge.updateSession({ sessionId: sessionJam.id, title: trimmed });
      showToast({ tone: 'success', message: `已重命名会话为「${trimmed}」` });
    } catch (err) {
      showToast({
        tone: 'error',
        message: `重命名失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  };

  const handleArchiveSession = async () => {
    setMoreMenuOpen(false);
    setMenuBusy(true);
    try {
      await bridge.archiveSession(sessionJam.id);
      if (pinnedIdSet.has(sessionJam.id)) {
        onUnpinSessionTab(sessionJam.id);
      }
      const fallback = allSessions.find(
        (s) => s.id !== sessionJam.id && s.status !== 'archived' && !s.settledAt,
      );
      if (fallback) {
        onSelectSession(fallback.id);
      }
      showToast({ tone: 'success', message: `已归档会话「${getSessionTabTitle(sessionJam)}」` });
    } catch (err) {
      showToast({
        tone: 'error',
        message: `归档会话失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleDeleteSession = async () => {
    setMoreMenuOpen(false);
    setConfirmDelete(false);
    setMenuBusy(true);
    try {
      await bridge.deleteSession(sessionJam.id);
      if (pinnedIdSet.has(sessionJam.id)) {
        onUnpinSessionTab(sessionJam.id);
      }
      const fallback = allSessions.find(
        (s) => s.id !== sessionJam.id && s.status !== 'archived' && !s.settledAt,
      );
      if (fallback) {
        onSelectSession(fallback.id);
      }
      showToast({ tone: 'info', message: `已删除会话「${getSessionTabTitle(sessionJam)}」` });
    } catch (err) {
      showToast({
        tone: 'error',
        message: `删除会话失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  };

  const handleDiffRefreshed = useCallback((count: number) => {
    setDiffFilesCount(count);
  }, []);

  const handleCloseOtherSessionTabs = useCallback(
    (keepId: JamId) => {
      const next = pinnedSessionTabIds.filter((id) => id === keepId);
      if (onReorderPinnedSessionTabs) {
        onReorderPinnedSessionTabs(next);
      } else {
        for (const id of pinnedSessionTabIds) {
          if (id !== keepId) onUnpinSessionTab(id);
        }
      }
    },
    [onReorderPinnedSessionTabs, onUnpinSessionTab, pinnedSessionTabIds],
  );

  const handleCloseRightSessionTabs = useCallback(
    (anchorId: JamId) => {
      const idx = headerSessionTabs.findIndex((s) => s.id === anchorId);
      if (idx < 0) return;
      const keepVisible = new Set(headerSessionTabs.slice(0, idx + 1).map((s) => s.id));
      const next = pinnedSessionTabIds.filter((id) => keepVisible.has(id));
      if (onReorderPinnedSessionTabs) {
        onReorderPinnedSessionTabs(next);
      } else {
        for (const id of pinnedSessionTabIds) {
          if (!keepVisible.has(id)) onUnpinSessionTab(id);
        }
      }
    },
    [headerSessionTabs, onReorderPinnedSessionTabs, onUnpinSessionTab, pinnedSessionTabIds],
  );

  return (
    <div className="capy-workspace-split">
      {/* Independent Floating Main Rounded White Card (No Right Bridge Panel for Capy-clean Session Focus) */}
      <section className="capy-main-card">
        {/* 44px Capy-style Internal Pane Tab Header */}
        <header
          className={`capy-card-header ${isTabDragOver ? 'is-tab-drag-over' : ''}`}
          onDragOver={handleTabBarDragOver}
          onDragLeave={handleTabBarDragLeave}
          onDrop={handleTabBarDrop}
        >
          <nav
            className={`capy-pane-tabs ${isTabDragOver ? 'is-drag-over' : ''}`}
            role="tablist"
            aria-label="独立会话标签"
          >
            {visibleTabs.map((tabSession) => {
              const isActive = tabSession.id === sessionJam.id;
              const isWorking = tabSession.status === 'working';
              const hasAsk = (liveAsksByJamId.get(tabSession.id) ?? 0) > 0;
              const title = getSessionTabTitle(tabSession);
              const isPinned = pinnedIdSet.has(tabSession.id);
              const showClose = isPinned && (headerSessionTabs.length > 1 || !isActive);
              const canDragReorder = Boolean(onReorderPinnedSessionTabs && isPinned);
              const isDropBefore = dropTarget?.tabId === tabSession.id && dropTarget.pos === 'before';
              const isDropAfter = dropTarget?.tabId === tabSession.id && dropTarget.pos === 'after';

              if (renamingSession && isActive) {
                return (
                  <div key={tabSession.id} className="capy-pane-tab is-session active">
                    <IconThread size={12.5} className="capy-pane-tab-icon" />
                    <input
                      className="capy-inline-rename-input"
                      autoFocus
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
                          setRenamingSession(false);
                        }
                      }}
                    />
                  </div>
                );
              }

              return (
                <button
                  key={tabSession.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  draggable={canDragReorder}
                  className={`capy-pane-tab is-session ${isActive ? 'active' : ''} ${draggingSessionId === tabSession.id ? 'is-dragging' : ''} ${isDropBefore ? 'is-drop-before' : ''} ${isDropAfter ? 'is-drop-after' : ''}`}
                  title={
                    tabSession.workspacePath
                      ? `${title} · ${tabSession.workspacePath}`
                      : title
                  }
                  onClick={() => {
                    if (!isActive) {
                      onSelectSession(tabSession.id);
                    } else if (subView === 'diff') {
                      onSubViewChange('chat');
                    }
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1 && showClose) {
                      e.preventDefault();
                      e.stopPropagation();
                      onUnpinSessionTab(tabSession.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const fullIdx = headerSessionTabs.findIndex((s) => s.id === tabSession.id);
                    const hasPinnedRight =
                      fullIdx >= 0 &&
                      headerSessionTabs.slice(fullIdx + 1).some((s) => pinnedIdSet.has(s.id));
                    const hasPinnedOthers = pinnedSessionTabIds.some((id) => id !== tabSession.id);
                    setTabMenu({
                      x: e.clientX,
                      y: e.clientY,
                      tabId: tabSession.id,
                      label: title,
                      isActive,
                      canCloseOne: showClose,
                      hasOthers: hasPinnedOthers,
                      hasRight: hasPinnedRight,
                    });
                  }}
                  onDragStart={(e) => {
                    if (!canDragReorder) return;
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('application/x-agy-session-tab', tabSession.id);
                    setDraggingSessionId(tabSession.id);
                  }}
                  onDragOver={(e) => {
                    if (!canDragReorder) return;
                    const types = Array.from(e.dataTransfer?.types ?? []);
                    if (!draggingSessionId && !types.includes('application/x-agy-session-tab')) return;
                    e.preventDefault();
                    e.stopPropagation();
                    e.dataTransfer.dropEffect = 'move';
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    if (dropTarget?.tabId !== tabSession.id || dropTarget.pos !== pos) {
                      setDropTarget({ tabId: tabSession.id, pos });
                    }
                  }}
                  onDrop={(e) => {
                    if (!canDragReorder || !onReorderPinnedSessionTabs) return;
                    const sourceId =
                      e.dataTransfer.getData('application/x-agy-session-tab') || draggingSessionId;
                    if (!sourceId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    const nextOrder = reorderPinnedTabIds(
                      pinnedSessionTabIds,
                      sourceId,
                      tabSession.id,
                      pos,
                    );
                    if (nextOrder !== pinnedSessionTabIds) {
                      onReorderPinnedSessionTabs(nextOrder);
                    }
                    setDraggingSessionId(null);
                    setDropTarget(null);
                  }}
                  onDragEnd={() => {
                    setDraggingSessionId(null);
                    setDropTarget(null);
                  }}
                >
                  {isWorking ? (
                    <DotMatrix3x3 small />
                  ) : (
                    <IconThread size={12.5} className="capy-pane-tab-icon" />
                  )}
                  <span className="capy-pane-tab-label mask-fade-r">{title}</span>
                  {hasAsk && <span className="capy-tab-alert-dot" aria-label="待审批" />}
                  {showClose && (
                    <span
                      role="button"
                      tabIndex={-1}
                      className="capy-pane-tab-close"
                      title="从顶部移除标签（不删除会话）"
                      aria-label={`关闭 ${title} 标签`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUnpinSessionTab(tabSession.id);
                      }}
                    >
                      <IconClose size={10} />
                    </span>
                  )}
                </button>
              );
            })}

            {overflowTabs.length > 0 && (
              <div className="capy-more-menu-anchor" ref={overflowMenuRef}>
                <button
                  type="button"
                  className={`capy-pane-tab is-session ${overflowMenuOpen ? 'active' : ''}`}
                  title={`查看其余 ${overflowTabs.length} 个已固定会话`}
                  aria-expanded={overflowMenuOpen}
                  aria-label={`其余 ${overflowTabs.length} 个会话`}
                  onClick={() => {
                    setOverflowMenuOpen((v) => !v);
                    setMoreMenuOpen(false);
                  }}
                >
                  <span className="capy-pane-tab-code">+{overflowTabs.length}</span>
                  <IconChevDown size={11} />
                </button>

                {overflowMenuOpen && (
                  <div
                    className="popover-menu capy-header-menu"
                    role="menu"
                    style={{ left: 0, right: 'auto' }}
                  >
                    <div className="capy-menu-section-label">
                      更多固定会话（{overflowTabs.length}）
                    </div>
                    {overflowTabs.map((tabSession) => {
                      const isWorking = tabSession.status === 'working';
                      const hasAsk = (liveAsksByJamId.get(tabSession.id) ?? 0) > 0;
                      const title = getSessionTabTitle(tabSession);
                      return (
                        <button
                          key={tabSession.id}
                          type="button"
                          role="menuitem"
                          className="capy-menu-item"
                          onClick={() => {
                            setOverflowMenuOpen(false);
                            onSelectSession(tabSession.id);
                          }}
                        >
                          {isWorking ? <DotMatrix3x3 small /> : <IconThread size={12.5} />}
                          <span
                            className="mask-fade-r"
                            style={{ flex: 1, minWidth: 0, textAlign: 'left' }}
                          >
                            {title}
                          </span>
                          {hasAsk && <span className="capy-tab-alert-dot" aria-label="待审批" />}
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
              title="新建独立会话"
              aria-label="新建独立会话"
              onClick={onCreateSession}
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

            {/* Quiet ... More Menu */}
            <div className="capy-more-menu-anchor" ref={moreMenuRef}>
              <button
                type="button"
                className={`capy-header-icon-btn ${moreMenuOpen ? 'active' : ''}`}
                title="会话操作与权限模式"
                aria-label="更多操作"
                aria-expanded={moreMenuOpen}
                disabled={menuBusy}
                onClick={() => {
                  setMoreMenuOpen((v) => !v);
                  setOverflowMenuOpen(false);
                  setConfirmDelete(false);
                }}
              >
                <IconMoreH size={15} />
              </button>

              {moreMenuOpen && (
                <div className="popover-menu capy-header-menu" role="menu">
                  <div className="capy-menu-section-label">权限模式</div>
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
                        <div
                          style={{
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 1,
                            flex: 1,
                            minWidth: 0,
                          }}
                        >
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

                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => void handleBindWorkspace()}
                  >
                    <IconFolder size={13} />
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1,
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <span>{boundWorkspacePath ? '更换项目目录…' : '绑定项目目录…'}</span>
                      <span className="capy-menu-item-desc mask-fade-r">
                        {boundWorkspacePath
                          ? pathBasename(boundWorkspacePath) || boundWorkspacePath
                          : '尚未绑定本地代码目录'}
                      </span>
                    </div>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      onPromoteToCaptain(sessionJam);
                    }}
                  >
                    <IconHelm size={13} />
                    <div
                      style={{
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 1,
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      <span>升级为船长…</span>
                      <span className="capy-menu-item-desc">保留上下文并开启船员编排</span>
                    </div>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    className="capy-menu-item"
                    onClick={startInlineRename}
                  >
                    <IconEdit size={13} />
                    <span>重命名会话</span>
                  </button>

                  {sessionJam.status !== 'archived' && !sessionJam.settledAt && (
                    <button
                      type="button"
                      role="menuitem"
                      className="capy-menu-item"
                      onClick={() => void handleArchiveSession()}
                    >
                      <IconArchive size={13} />
                      <span>归档会话</span>
                    </button>
                  )}

                  {confirmDelete ? (
                    <div
                      className="capy-menu-item"
                      style={{ justifyContent: 'space-between', gap: 6, cursor: 'default' }}
                    >
                      <span style={{ color: 'var(--danger)', fontSize: 12 }}>确认删除？</span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          className="btn sm danger"
                          onClick={() => void handleDeleteSession()}
                        >
                          删除
                        </button>
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => setConfirmDelete(false)}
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
                      onClick={() => setConfirmDelete(true)}
                    >
                      <IconTrash size={13} />
                      <span>删除会话</span>
                    </button>
                  )}
                </div>
              )}
            </div>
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

        {/* Main Card Body: Centered ChatPane or Embedded Git Diff */}
        <div className="capy-main-card-body">
          {subView === 'diff' && canShowDiffTab ? (
            <EmbeddedGitDiffView
              jam={sessionJam}
              workspacePath={boundWorkspacePath || undefined}
              worktree={activeWorktree}
              onDiffRefreshed={handleDiffRefreshed}
              onDiscarded={(msg) => {
                showToast({ tone: 'info', message: msg });
                onSubViewChange('chat');
              }}
            />
          ) : (
            <ChatPane
              jam={sessionJam}
              captain={null}
              crewList={[]}
              events={events}
              asks={asks}
              worktree={activeWorktree}
              settings={settings}
              models={models}
              bridgeStatus={bridgeStatus}
              isCrewView={false}
              workspaceBranch={repoInfo?.branch ?? null}
              onBindWorkspace={handleBindWorkspace}
              onGenUiAction={onGenUiAction}
              onPreviewImage={onPreviewImage}
              onOpenNeedsYou={onOpenNeedsYou}
              onOpenSettings={onOpenSettings}
              onReconnect={onReconnect}
            />
          )}
        </div>
      </section>

      <TabContextMenu
        menu={tabMenu}
        onClose={() => setTabMenu(null)}
        onActivate={onSelectSession}
        onCloseOne={onUnpinSessionTab}
        onCloseOthers={handleCloseOtherSessionTabs}
        onCloseRight={handleCloseRightSessionTabs}
      />
    </div>
  );
};

export const SessionWorkspace = React.memo(SessionWorkspaceInner);
