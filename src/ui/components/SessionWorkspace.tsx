import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AcpMode,
  type AntigravityModelInfo,
  type AppSettings,
  type Jam,
  type JamId,
  type PendingAsk,
  type RepoInfo,
  type WorkspaceOption,
  type WorktreeRecord,
} from '../../shared/protocol';
import { bridge, useJamEvents, type BridgeStatus } from '../bridge';
import { pathBasename } from '../utils/paths';
import {
  EmbeddedGitDiffView,
  HeaderCostPill,
} from './CaptainWorkspace';
import { ChatPane } from './ChatPane';
import { AnchoredPortalMenu, OverflowFadeText } from './chrome/AnchoredPortalMenu';
import { PaneAddMenu, type PanePickerItem } from './chrome/PaneAddMenu';
import { formatTokensCompact } from './chat/TranscriptChrome';
import {
  PERMISSION_MODE_OPTIONS,
  resolveEffectiveAcpMode,
} from './chat/PermissionModePicker';
import type { GenUiHostAction } from './GenerativeUI';
import {
  DotMatrix3x3,
  formatRelativeTime,
  IconArchive,
  IconCheck,
  IconCheckSquare,
  IconClose,
  IconDiff,
  IconEdit,
  IconExpand,
  IconExternalLink,
  IconFile,
  IconFolder,
  IconHelm,
  IconMoreH,
  IconOverview,
  IconRightPanel,
  IconSparkles,
  IconTaskStatus,
  IconThread,
  IconTrash,
  resolveThreadVisualStatus,
} from './Icons';
import { useToast } from './Toast';

export type SessionRightTab = 'overview' | 'tasks' | 'drive' | 'artifacts';
type SecondarySessionTab = Exclude<SessionRightTab, 'overview'>;

export interface SessionWorkspaceProps {
  sessionJam: Jam;
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  recentWorkspaces?: WorkspaceOption[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  subView: 'chat' | 'diff';
  isCompactViewport?: boolean;
  rightPanelOpen?: boolean;
  onToggleRightPanel?: () => void;
  noticeMsg?: string | null;
  onDismissNotice?: () => void;
  onSubViewChange: (view: 'chat' | 'diff') => void;
  onPromoteToCaptain: (sessionJam: Jam) => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

const MODE_MENU_OPTIONS = PERMISSION_MODE_OPTIONS;

function getSessionTabTitle(jam: Jam): string {
  const title = (jam.title ?? '').trim();
  if (title) return title;
  return jam.code || '新会话';
}

const SessionWorkspaceInner: React.FC<SessionWorkspaceProps> = ({
  sessionJam,
  asks,
  worktrees,
  recentWorkspaces,
  settings,
  models,
  bridgeStatus,
  subView,
  isCompactViewport = false,
  rightPanelOpen,
  onToggleRightPanel,
  noticeMsg,
  onDismissNotice,
  onSubViewChange,
  onPromoteToCaptain,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect,
  onGenUiAction,
  onPreviewImage,
}) => {
  const { showToast } = useToast();
  const events = useJamEvents(sessionJam.id);
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renamingSession, setRenamingSession] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [menuBusy, setMenuBusy] = useState(false);
  const [localRightOpen, setLocalRightOpen] = useState(false);
  const [rightTab, setRightTab] = useState<SessionRightTab>('overview');
  const [openRightTabs, setOpenRightTabs] = useState<SecondarySessionTab[]>([]);
  const [overviewClosed, setOverviewClosed] = useState(false);
  const [isRightExpanded, setIsRightExpanded] = useState(false);
  const [rightPaneWidth, setRightPaneWidth] = useState<number>(520);
  const [hasCustomRightPaneWidth, setHasCustomRightPaneWidth] = useState(false);
  const [resizingRightPane, setResizingRightPane] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const rightOpen = rightPanelOpen !== undefined ? rightPanelOpen : localRightOpen;
  const setRightOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (onToggleRightPanel) {
        const resolved = typeof next === 'function' ? next(rightOpen) : next;
        if (resolved !== rightOpen) onToggleRightPanel();
      } else {
        setLocalRightOpen(next);
      }
    },
    [onToggleRightPanel, rightOpen],
  );
  const toggleRightPanel = useCallback(() => setRightOpen((v) => !v), [setRightOpen]);

  const lastEventSeq = events.length > 0 ? events[events.length - 1].seq : 0;

  useEffect(() => {
    setMoreMenuOpen(false);
    setConfirmDelete(false);
    setRenamingSession(false);
    setDiffFilesCount(null);
    setOverviewClosed(false);
    setRightTab('overview');
    setIsRightExpanded(false);
  }, [sessionJam.id]);

  useEffect(() => {
    if (!rightOpen || isCompactViewport) {
      setIsRightExpanded(false);
    }
  }, [isCompactViewport, rightOpen]);

  useEffect(() => {
    const handleToggleRightExpand = () => {
      if (!isCompactViewport) {
        setIsRightExpanded((v) => !v);
      }
    };
    window.addEventListener('captain-toggle-right-expand', handleToggleRightExpand);
    return () => window.removeEventListener('captain-toggle-right-expand', handleToggleRightExpand);
  }, [isCompactViewport]);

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

  const currentMode = resolveEffectiveAcpMode(sessionJam, settings) as AcpMode;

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

  const sessionTitle = getSessionTabTitle(sessionJam);
  const sessionHasAsk = (liveAsksByJamId.get(sessionJam.id) ?? 0) > 0;
  const liveSessionAsks = useMemo(
    () => asks.filter((a) => a.status === 'live' && a.jamId === sessionJam.id),
    [asks, sessionJam.id],
  );
  const sessionVisual = resolveThreadVisualStatus({
    status: sessionJam.status,
    needsYou: sessionHasAsk || sessionJam.finalState === 'pending_user',
    unread: Boolean(sessionJam.unread),
  });

  const openRightTab = useCallback(
    (tab: SessionRightTab) => {
      if (tab === 'overview') {
        setOverviewClosed(false);
      } else {
        setOpenRightTabs((prev) => (prev.includes(tab) ? prev : [...prev, tab]));
      }
      setRightTab(tab);
      setRightOpen(true);
    },
    [setRightOpen],
  );

  const closeRightTab = useCallback(
    (tab: SecondarySessionTab) => {
      const remaining = openRightTabs.filter((t) => t !== tab);
      setOpenRightTabs(remaining);
      if (rightTab === tab) {
        if (!overviewClosed) {
          setRightTab('overview');
        } else if (remaining.length > 0) {
          setRightTab(remaining[0]);
        } else {
          setRightOpen(false);
        }
      }
    },
    [openRightTabs, overviewClosed, rightTab, setRightOpen],
  );

  const closeOverviewTab = useCallback(() => {
    if (openRightTabs.length > 0) {
      setOverviewClosed(true);
      setRightTab(openRightTabs[0]);
    } else {
      setRightOpen(false);
    }
  }, [openRightTabs, setRightOpen]);

  const sessionPaneSurfaces = useMemo<PanePickerItem[]>(
    () => [
      {
        id: 'overview',
        label: '概览',
        icon: <IconOverview size={14} />,
        checked: rightOpen && !overviewClosed && rightTab === 'overview',
        keywords: ['overview', 'digest', '概览'],
        onSelect: () => openRightTab('overview'),
      },
      {
        id: 'tasks',
        label: '议题',
        icon: <IconCheckSquare size={14} />,
        checked: rightOpen && rightTab === 'tasks',
        keywords: ['tasks', 'issues', '任务', '议题'],
        onSelect: () => openRightTab('tasks'),
      },
      {
        id: 'drive',
        label: '云盘',
        icon: <IconFile size={14} />,
        checked: rightOpen && rightTab === 'drive',
        keywords: ['drive', 'files', 'workspace', '文件', '云盘'],
        onSelect: () => openRightTab('drive'),
      },
      {
        id: 'artifacts',
        label: '产物',
        icon: <IconSparkles size={14} />,
        checked: rightOpen && rightTab === 'artifacts',
        keywords: ['artifacts', 'genui', '产物'],
        onSelect: () => openRightTab('artifacts'),
      },
    ],
    [openRightTab, overviewClosed, rightOpen, rightTab],
  );

  const hasInlineSidePane = Boolean(rightOpen && !isCompactViewport);

  const handleRightPaneResizeStart = useCallback((e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    const container = splitRef.current;
    if (!container) return;
    setResizingRightPane(true);
    setHasCustomRightPaneWidth(true);
    const updateWidth = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      const maxWidth = Math.max(320, rect.width - 320);
      const nextWidth = Math.round(Math.min(maxWidth, Math.max(320, rect.right - clientX)));
      setRightPaneWidth(nextWidth);
    };
    updateWidth(e.clientX);
    const onMove = (moveEvent: PointerEvent) => updateWidth(moveEvent.clientX);
    const onUp = () => {
      setResizingRightPane(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }, []);

  const handleRightPaneResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const container = splitRef.current;
      if (!container) return;
      e.preventDefault();
      const rect = container.getBoundingClientRect();
      const stepPct = e.shiftKey ? 0.1 : 0.02;
      const delta = Math.max(8, Math.round(rect.width * stepPct));
      const signed = e.key === 'ArrowLeft' ? delta : -delta;
      const maxWidth = Math.max(320, rect.width - 320);
      setHasCustomRightPaneWidth(true);
      setRightPaneWidth((prev) => Math.round(Math.min(maxWidth, Math.max(320, prev + signed))));
    },
    [],
  );

  return (
    <div
      ref={splitRef}
      className={`capy-workspace-split ${hasInlineSidePane ? 'has-split-pane' : ''} ${
        hasInlineSidePane && isRightExpanded ? 'is-right-expanded' : ''
      }`}
      style={
        hasInlineSidePane && !isRightExpanded && hasCustomRightPaneWidth
          ? ({ '--right-panel-width': `${rightPaneWidth}px` } as React.CSSProperties)
          : undefined
      }
    >
      {/* Unified Panel Main Tile */}
      <section className="capy-main-card">
        {/* 44px Capy-style Internal Pane Tab Header */}
        <header className="capy-card-header">
          <nav
            className="capy-pane-tabs pane-tab-scroller"
            role="tablist"
            aria-label="独立会话窗格"
          >
            {renamingSession ? (
              <div className="capy-pane-tab is-session active">
                <IconThread size={14} className="capy-pane-tab-icon" />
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
            ) : (
              <button
                type="button"
                role="tab"
                aria-selected={true}
                className="capy-pane-tab is-session active is-solo"
                title={
                  sessionJam.workspacePath
                    ? `${sessionTitle} · ${sessionJam.workspacePath}`
                    : sessionTitle
                }
                onClick={() => {
                  if (subView === 'diff') {
                    onSubViewChange('chat');
                  }
                }}
                onDoubleClick={startInlineRename}
              >
                {sessionVisual.dotGrid ? (
                  <DotMatrix3x3
                    state={sessionVisual.dotGrid}
                    tone={sessionVisual.dotGrid === 'failed' ? 'danger' : 'muted'}
                  />
                ) : (
                  <IconThread size={14} className="capy-pane-tab-icon" />
                )}
                <OverflowFadeText className={`capy-pane-tab-label ${sessionVisual.emphasizeTitle ? 'is-unread' : ''}`}>
                  {sessionTitle}
                </OverflowFadeText>
                {sessionVisual.showAttentionDot && <span className="unread-blue-dot" aria-label="待你处理" />}
              </button>
            )}
          </nav>

          <PaneAddMenu
            title={sessionTitle}
            triggerTitle="打开右侧面板标签"
            triggerLabel="打开工作区视图"
            surfaces={sessionPaneSurfaces}
          />

          {/* Right Quiet Action Cluster */}
          <div className="capy-card-actions">
            <HeaderCostPill jam={sessionJam} />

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
                  setConfirmDelete(false);
                }}
              >
                <IconMoreH size={14} />
              </button>

              <AnchoredPortalMenu
                open={moreMenuOpen}
                anchorRef={moreMenuRef}
                align="right"
                ariaLabel="会话更多操作"
                onClose={() => {
                  setMoreMenuOpen(false);
                  setConfirmDelete(false);
                }}
              >
                  {canShowDiffTab && (
                    <>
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
                        <span>
                          {subView === 'diff'
                            ? '返回对话视图'
                            : `打开代码变更 Diff${displayedChangeCount > 0 ? ` (${displayedChangeCount})` : ''}`}
                        </span>
                      </button>
                      <div className="capy-menu-divider" />
                    </>
                  )}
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
                      <OverflowFadeText className="capy-menu-item-desc">
                        {boundWorkspacePath
                          ? pathBasename(boundWorkspacePath) || boundWorkspacePath
                          : '尚未绑定本地代码目录'}
                      </OverflowFadeText>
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
              </AnchoredPortalMenu>
            </div>

            {hasInlineSidePane && !isRightExpanded && (
              <button
                type="button"
                className="capy-header-icon-btn"
                title="最大化左侧主窗格"
                aria-label="最大化左侧主窗格"
                onClick={toggleRightPanel}
              >
                <IconExpand size={14} />
              </button>
            )}

            {!rightOpen && (
              <button
                type="button"
                className="capy-header-icon-btn capy-bridge-toggle"
                title="展开右侧面板"
                aria-label="展开右侧面板"
                onClick={toggleRightPanel}
              >
                <IconRightPanel size={14} />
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
              recentWorkspaces={recentWorkspaces}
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

      {rightOpen && isCompactViewport && (
        <div
          className="capy-drawer-backdrop"
          onClick={toggleRightPanel}
          aria-hidden="true"
        />
      )}

      {hasInlineSidePane && !isRightExpanded && (
        <button
          type="button"
          className={`capy-pane-resizer ${resizingRightPane ? 'is-dragging' : ''}`}
          aria-label="调整右侧分屏宽度"
          onPointerDown={handleRightPaneResizeStart}
          onKeyDown={handleRightPaneResizeKeyDown}
          onDoubleClick={() => {
            const rect = splitRef.current?.getBoundingClientRect();
            if (rect) {
              const half = Math.round(Math.max(320, Math.min(rect.width - 320, rect.width * 0.5)));
              setHasCustomRightPaneWidth(true);
              setRightPaneWidth(half);
            } else {
              setHasCustomRightPaneWidth(false);
              setRightPaneWidth(520);
            }
          }}
        />
      )}

      {rightOpen && (
        <aside
          className={`capy-side-card bridge-panel ${isCompactViewport ? 'is-drawer' : ''}`}
          aria-label="右侧面板"
        >
          <header className="capy-side-header">
            <div className="capy-side-header-left">
              <div className="pane-tab-scroller" role="tablist" aria-label="右侧面板">
                {!overviewClosed && (
                  <div
                    role="tab"
                    tabIndex={rightTab === 'overview' ? 0 : -1}
                    aria-selected={rightTab === 'overview'}
                    title="概览"
                    className={`capy-side-tab capy-pane-tab is-closable ${
                      rightTab === 'overview' ? 'active' : ''
                    }`}
                    onClick={() => openRightTab('overview')}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        openRightTab('overview');
                      }
                    }}
                  >
                    <IconOverview size={14} className="capy-pane-tab-icon" />
                    <span className="capy-pane-tab-label">概览</span>
                    <button
                      type="button"
                      tabIndex={-1}
                      className="capy-pane-tab-close"
                      title="关闭概览"
                      aria-label="关闭概览"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeOverviewTab();
                      }}
                    >
                      <IconClose size={14} />
                    </button>
                  </div>
                )}

                {openRightTabs.map((tabKey) => {
                  const meta =
                    tabKey === 'tasks'
                      ? { label: '议题', icon: <IconCheckSquare size={14} /> }
                      : tabKey === 'drive'
                        ? { label: '云盘', icon: <IconFile size={14} /> }
                        : { label: '产物', icon: <IconSparkles size={14} /> };
                  const active = rightTab === tabKey;
                  return (
                    <div
                      key={tabKey}
                      role="tab"
                      tabIndex={active ? 0 : -1}
                      aria-selected={active}
                      className={`capy-side-tab capy-pane-tab is-closable ${active ? 'active' : ''}`}
                      onClick={() => openRightTab(tabKey)}
                    >
                      {meta.icon}
                      <span className="capy-pane-tab-label">{meta.label}</span>
                      <button
                        type="button"
                        tabIndex={-1}
                        className="capy-pane-tab-close"
                        title={`关闭${meta.label}标签`}
                        aria-label={`关闭 ${meta.label}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          closeRightTab(tabKey);
                        }}
                      >
                        <IconClose size={14} />
                      </button>
                    </div>
                  );
                })}
              </div>

              <PaneAddMenu
                title={sessionTitle}
                triggerTitle="打开标签页"
                triggerLabel="打开右侧面板标签页"
                surfaces={sessionPaneSurfaces}
              />
            </div>

            <div className="capy-card-actions">
              {!isCompactViewport && (
                <button
                  type="button"
                  className="capy-header-icon-btn"
                  title={isRightExpanded ? '还原分屏' : '展开右侧窗格'}
                  aria-label={isRightExpanded ? '还原分屏' : '展开右侧窗格'}
                  onClick={() => setIsRightExpanded((v) => !v)}
                >
                  <IconExpand size={14} />
                </button>
              )}
              <button
                type="button"
                className="capy-header-icon-btn is-active"
                title="收起右侧面板"
                aria-label="收起右侧面板"
                onClick={toggleRightPanel}
              >
                <IconRightPanel size={14} />
              </button>
            </div>
          </header>

          <div className="capy-side-body">
            {rightTab === 'overview' ? (
              <div className="capy-rp-overview-stack">
                {liveSessionAsks.length > 0 && (
                  <section className="capy-rp-section">
                    <div className="capy-rp-section-bar">
                      <span className="capy-rp-section-title">需要你</span>
                      <span className="capy-rp-section-count">{liveSessionAsks.length}</span>
                    </div>
                    <div className="capy-rp-list">
                      {liveSessionAsks.map((ask) => (
                        <button
                          key={ask.id}
                          type="button"
                          className="capy-rp-row capy-rp-task-row is-clickable"
                          onClick={() => onSubViewChange('chat')}
                        >
                          <div className="capy-rp-row-top">
                            <IconTaskStatus status="ask" size={14} className="capy-rp-row-icon" />
                            <OverflowFadeText className="capy-rp-row-title is-strong">
                              {ask.title || '需要你确认'}
                            </OverflowFadeText>
                          </div>
                          <div className="capy-rp-row-meta">
                            <span>{sessionJam.code}</span>
                            <span className="capy-rp-row-time">{formatRelativeTime(ask.createdAt)}</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </section>
                )}

                <section className="capy-rp-section">
                  <div className="capy-rp-section-bar">
                    <span className="capy-rp-section-title">会话信息</span>
                  </div>
                  <div className="capy-rp-list">
                    <div className="capy-rp-row">
                      <div className="capy-rp-row-top">
                        <IconFolder size={14} className="capy-rp-row-icon" />
                        <OverflowFadeText className="capy-rp-row-title">
                          {boundWorkspacePath ? pathBasename(boundWorkspacePath) || boundWorkspacePath : '未绑定项目目录'}
                        </OverflowFadeText>
                      </div>
                      <div className="capy-rp-row-meta">
                        <span>{repoInfo?.branch || (sessionJam.model || '默认模型')}</span>
                        {sessionJam.contextLedger?.totalTokens ? (
                          <span className="capy-rp-row-time">
                            {formatTokensCompact(sessionJam.contextLedger.totalTokens)}
                          </span>
                        ) : null}
                      </div>
                    </div>
                    {canShowDiffTab && (
                      <button
                        type="button"
                        className="capy-rp-row is-clickable"
                        onClick={() => {
                          onSubViewChange('diff');
                          setGitRefreshTick((n) => n + 1);
                        }}
                      >
                        <div className="capy-rp-row-top">
                          <IconDiff size={14} className="capy-rp-row-icon" />
                          <OverflowFadeText className="capy-rp-row-title">
                            查看代码变更 ({displayedChangeCount})
                          </OverflowFadeText>
                        </div>
                      </button>
                    )}
                  </div>
                </section>
              </div>
            ) : rightTab === 'tasks' ? (
              <div className="capy-rp-empty" style={{ padding: 16 }}>
                独立会话不含多船员任务板；如需调度船员与任务管理，可在右上角菜单选择「升级为船长…」。
              </div>
            ) : rightTab === 'drive' ? (
              <div className="capy-rp-list" style={{ padding: 8 }}>
                {boundWorkspacePath ? (
                  <button
                    type="button"
                    className="capy-rp-row is-clickable"
                    onClick={() => void bridge.showInFolder(boundWorkspacePath)}
                  >
                    <div className="capy-rp-row-top">
                      <IconFolder size={14} className="capy-rp-row-icon" />
                      <OverflowFadeText className="capy-rp-row-title">
                        {boundWorkspacePath}
                      </OverflowFadeText>
                      <IconExternalLink size={13} />
                    </div>
                    <div className="capy-rp-row-meta">
                      <span>在系统文件管理器中打开</span>
                    </div>
                  </button>
                ) : (
                  <div className="capy-rp-empty">尚未绑定本地项目目录</div>
                )}
              </div>
            ) : (
              <div className="capy-rp-empty" style={{ padding: 16 }}>
                当前独立会话暂无独立产物，交互结果直接内嵌在对话流中展示。
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
};

export const SessionWorkspace = React.memo(SessionWorkspaceInner);
