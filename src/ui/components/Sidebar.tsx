import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  findAvatarPreset,
  stripMarkdownForPreview,
  type CaptainId,
  type CaptainMeta,
  type Jam,
  type JamId,
  type PendingAsk,
  type ThemePreference,
  type ThreadCard,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatShortcut } from '../platform';
import {
  CaptainAvatar,
  DotMatrix3x3,
  formatRelativeTime,
  IconArchive,
  IconBranch,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCommand,
  IconEdit,
  IconHelm,
  IconInbox,
  IconMonitor,
  IconMoon,
  IconMoreH,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconSun,
  IconThread,
  IconTrash,
  IconUndo,
  LiveTimer,
} from './Icons';

export type SidebarViewMode = 'captain' | 'session' | 'needs_you' | 'settings';

export interface SidebarProps {
  captains: CaptainMeta[];
  jams: Jam[];
  asks: PendingAsk[];
  cardsByJamId: Map<JamId, ThreadCard>;
  viewMode: SidebarViewMode;
  activeCaptainId: CaptainId | null;
  activeSessionId: JamId | null;
  activeJamId: JamId | null;
  splitCrewJamId?: JamId | null;
  themePreference: ThemePreference;
  onSelectNeedsYou: () => void;
  onSelectCaptain: (captainId: CaptainId) => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId, openDiff?: boolean) => void;
  onSelectSession: (sessionJamId: JamId) => void;
  onNewCaptain: () => void;
  onCreateSession: () => void;
  onPromoteSession: (sessionJam: Jam) => void;
  onOpenCommandPalette: () => void;
  onOpenDispatchCrew: (captainId: CaptainId) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onOpenSettings: () => void;
  onSetTheme: (theme: ThemePreference) => void;
}

const CREW_COLLAPSE_LIMIT = 6;

const InlineRenameInput: React.FC<{
  value: string;
  onChange: (val: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}> = ({ value, onChange, onCommit, onCancel }) => (
  <input
    className="sidebar-rename-input"
    autoFocus
    value={value}
    onClick={(e) => e.stopPropagation()}
    onChange={(e) => onChange(e.target.value)}
    onBlur={onCommit}
    onKeyDown={(e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        onCommit();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.nativeEvent.stopImmediatePropagation();
        onCancel();
      }
    }}
  />
);

function normalizeFsPath(pathStr?: string | null): string {
  if (!pathStr) return '';
  return pathStr.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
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

function realRepoShortLabel(pathStr?: string | null, driveDir?: string | null): string {
  if (!pathStr || isCaptainDrivePath(pathStr, driveDir)) return '';
  return pathStr.split(/[\\/]/).filter(Boolean).pop() || '';
}

function nextThemePreference(cur: ThemePreference): ThemePreference {
  if (cur === 'light') return 'dark';
  if (cur === 'dark') return 'system';
  return 'light';
}

function themeTooltip(cur: ThemePreference): string {
  if (cur === 'light') return '外观：浅色（点击切换深色）';
  if (cur === 'dark') return '外观：深色（点击切换跟随系统）';
  return '外观：跟随系统（点击切换浅色）';
}

export const Sidebar: React.FC<SidebarProps> = ({
  captains,
  jams,
  asks,
  cardsByJamId,
  viewMode,
  activeCaptainId,
  activeSessionId,
  activeJamId,
  splitCrewJamId,
  themePreference,
  onSelectNeedsYou,
  onSelectCaptain,
  onSelectCrew,
  onSelectSession,
  onNewCaptain,
  onCreateSession,
  onPromoteSession,
  onOpenCommandPalette,
  onOpenDispatchCrew,
  onRequestArchiveCrew,
  onOpenSettings,
  onSetTheme,
}) => {
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [expandedCrewCaps, setExpandedCrewCaps] = useState<Record<CaptainId, boolean>>({});
  const [menuState, setMenuState] = useState<{
    kind: 'captain' | 'crew' | 'session';
    jamId: JamId;
    captainId?: CaptainId;
    top: number;
    left: number;
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<JamId | null>(null);
  const [confirmDeleteSettledId, setConfirmDeleteSettledId] = useState<JamId | null>(null);
  const [editingCaptainId, setEditingCaptainId] = useState<CaptainId | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [editingSessionId, setEditingSessionId] = useState<JamId | null>(null);
  const [editingSessionTitle, setEditingSessionTitle] = useState('');
  const [busyId, setBusyId] = useState<JamId | null>(null);
  const [actionFeedback, setActionFeedback] = useState<{
    kind: 'error' | 'info';
    message: string;
  } | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const showFeedback = (kind: 'error' | 'info', message: string) => {
    if (feedbackTimerRef.current !== null) {
      window.clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
    setActionFeedback({ kind, message });
    if (kind === 'info') {
      feedbackTimerRef.current = window.setTimeout(() => {
        setActionFeedback(null);
        feedbackTimerRef.current = null;
      }, 3200);
    }
  };

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!menuState && !confirmDeleteSettledId) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (menuState && menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuState(null);
        setConfirmDeleteId(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        setMenuState(null);
        setConfirmDeleteId(null);
        setConfirmDeleteSettledId(null);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuState, confirmDeleteSettledId]);

  const jamsById = useMemo(() => new Map(jams.map((j) => [j.id, j])), [jams]);
  const captainsById = useMemo(() => new Map(captains.map((c) => [c.jamId, c])), [captains]);

  const liveAsks = useMemo(() => asks.filter((a) => a.status === 'live'), [asks]);

  const liveAsksByCaptainId = useMemo(() => {
    const map = new Map<CaptainId, number>();
    for (const ask of liveAsks) {
      const targetCap = ask.captainId || jamsById.get(ask.jamId)?.captainId || ask.jamId;
      if (captainsById.has(targetCap)) {
        map.set(targetCap, (map.get(targetCap) ?? 0) + 1);
      }
    }
    return map;
  }, [liveAsks, jamsById, captainsById]);

  const liveAsksByJamId = useMemo(() => {
    const map = new Map<JamId, number>();
    for (const ask of liveAsks) {
      map.set(ask.jamId, (map.get(ask.jamId) ?? 0) + 1);
    }
    return map;
  }, [liveAsks]);

  const activeCaptains = useMemo(
    () =>
      captains.filter((cap) => {
        const jam = jamsById.get(cap.jamId);
        return jam && jam.status !== 'archived' && !jam.settledAt;
      }),
    [captains, jamsById],
  );

  const activeCrewByCaptainId = useMemo(() => {
    const map = new Map<CaptainId, Jam[]>();
    for (const j of jams) {
      if (j.role !== 'crew' || j.status === 'archived' || Boolean(j.settledAt)) continue;
      if (!j.captainId) continue;
      const arr = map.get(j.captainId) ?? [];
      arr.push(j);
      map.set(j.captainId, arr);
    }
    for (const [, arr] of map) {
      arr.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return map;
  }, [jams]);

  const activeSessions = useMemo(
    () =>
      jams
        .filter((j) => j.role === 'session' && j.status !== 'archived' && !j.settledAt)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [jams],
  );

  const settledItems = useMemo(
    () =>
      jams
        .filter(
          (j) =>
            (j.role === 'crew' || j.role === 'session') &&
            (j.status === 'archived' || Boolean(j.settledAt)),
        )
        .sort(
          (a, b) =>
            Date.parse(b.settledAt || b.updatedAt) - Date.parse(a.settledAt || a.updatedAt),
        ),
    [jams],
  );

  const openMenu = (
    e: React.MouseEvent,
    kind: 'captain' | 'crew' | 'session',
    jamId: JamId,
    captainId?: CaptainId,
  ) => {
    e.stopPropagation();
    if (menuState?.jamId === jamId) {
      setMenuState(null);
      setConfirmDeleteId(null);
      return;
    }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const menuWidth = 176;
    const menuHeight = kind === 'captain' ? 210 : kind === 'session' ? 172 : 148;
    const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
    const top =
      rect.bottom + 4 + menuHeight > window.innerHeight
        ? Math.max(8, rect.top - menuHeight - 4)
        : rect.bottom + 4;
    setConfirmDeleteId(null);
    setMenuState({ kind, jamId, captainId, top, left });
  };

  const startRenameCaptain = (cap: CaptainMeta) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setEditingSessionId(null);
    setEditingCaptainId(cap.jamId);
    setEditingTitle(cap.alias);
  };

  const commitRenameCaptain = async () => {
    if (!editingCaptainId) return;
    const targetId = editingCaptainId;
    const trimmed = editingTitle.trim().slice(0, 32);
    const existing = captainsById.get(targetId);
    setEditingCaptainId(null);
    if (!trimmed || !existing || trimmed === existing.alias) return;
    try {
      await bridge.updateCaptain({ captainId: targetId, alias: trimmed });
      showFeedback('info', `已重命名为「${trimmed}」`);
    } catch (err) {
      showFeedback('error', `重命名船长失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const startRenameSession = (session: Jam) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setEditingCaptainId(null);
    setEditingSessionId(session.id);
    setEditingSessionTitle(session.title || session.code || '');
  };

  const commitRenameSession = async () => {
    if (!editingSessionId) return;
    const targetId = editingSessionId;
    const trimmed = editingSessionTitle.trim().slice(0, 64);
    const existing = jamsById.get(targetId);
    setEditingSessionId(null);
    if (!trimmed || !existing || trimmed === existing.title) return;
    try {
      await bridge.updateSession({ sessionId: targetId, title: trimmed });
      showFeedback('info', `已重命名会话为「${trimmed}」`);
    } catch (err) {
      showFeedback('error', `重命名会话失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleArchiveSession = async (session: Jam) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setBusyId(session.id);
    try {
      await bridge.archiveSession(session.id);
      showFeedback('info', `已归档会话 ${session.title || session.code}`);
    } catch (err) {
      showFeedback('error', `归档会话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleUnarchiveSession = async (session: Jam) => {
    setConfirmDeleteSettledId(null);
    setBusyId(session.id);
    try {
      await bridge.unarchiveSession(session.id);
      showFeedback('info', `已恢复会话 ${session.title || session.code}`);
      onSelectSession(session.id);
    } catch (err) {
      showFeedback('error', `恢复会话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteSession = async (sessionJamId: JamId) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setConfirmDeleteSettledId(null);
    setBusyId(sessionJamId);
    try {
      await bridge.deleteSession(sessionJamId, true);
      showFeedback('info', '会话已删除');
    } catch (err) {
      showFeedback('error', `删除会话失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleResetContext = async (captainId: CaptainId) => {
    setMenuState(null);
    setBusyId(captainId);
    try {
      await bridge.resetCaptainContext(captainId);
      showFeedback('info', '已清空船长对话上下文');
    } catch (err) {
      showFeedback('error', `清空上下文失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePause = async (cap: CaptainMeta) => {
    setMenuState(null);
    setBusyId(cap.jamId);
    try {
      await bridge.updateCaptain({ captainId: cap.jamId, paused: !cap.paused });
      showFeedback('info', cap.paused ? `已恢复船长 ${cap.alias}` : `已暂停船长 ${cap.alias}`);
    } catch (err) {
      showFeedback(
        'error',
        `${cap.paused ? '恢复' : '暂停'}船长失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteCaptain = async (captainId: CaptainId) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setBusyId(captainId);
    try {
      await bridge.deleteCaptain(captainId);
      showFeedback('info', '船长已删除');
    } catch (err) {
      showFeedback('error', `删除船长失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleUnarchiveCrew = async (crew: Jam) => {
    setConfirmDeleteSettledId(null);
    setBusyId(crew.id);
    try {
      await bridge.unarchiveCrew(crew.id);
      showFeedback('info', `已恢复船员 ${crew.code}`);
      if (crew.captainId && captainsById.has(crew.captainId)) {
        onSelectCrew(crew.captainId, crew.id, false);
      }
    } catch (err) {
      showFeedback('error', `恢复船员失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteCrew = async (crewJamId: JamId) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setConfirmDeleteSettledId(null);
    setBusyId(crewJamId);
    try {
      await bridge.deleteCrew(crewJamId, true);
      showFeedback('info', '船员已删除');
    } catch (err) {
      showFeedback('error', `删除船员失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusyId(null);
    }
  };

  const menuCaptain =
    menuState?.captainId ? captainsById.get(menuState.captainId) ?? null : null;
  const menuCrew = menuState?.kind === 'crew' ? jamsById.get(menuState.jamId) ?? null : null;
  const menuSession =
    menuState?.kind === 'session' ? jamsById.get(menuState.jamId) ?? null : null;

  return (
    <aside className="sidebar capy-sidebar">
      {/* Scrollable Captain List + Indented Pure-Text Active Crew + Settled */}
      <div className="capy-sidebar-scroll">
        {actionFeedback && (
          <div
            className={actionFeedback.kind === 'error' ? 'error-banner' : 'capy-notice-banner'}
            style={{
              margin: '0 4px 8px',
              padding: '6px 8px',
              borderRadius: 8,
              fontSize: 11.5,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
            }}
            role={actionFeedback.kind === 'error' ? 'alert' : 'status'}
          >
            <span style={{ flex: 1, minWidth: 0, wordBreak: 'break-word' }}>
              {actionFeedback.message}
            </span>
            <button
              type="button"
              className="capy-sidebar-icon-btn"
              style={{ width: 20, height: 20, flexShrink: 0 }}
              title="关闭提示"
              onClick={() => setActionFeedback(null)}
            >
              <IconClose size={10} />
            </button>
          </div>
        )}

        <div className="capy-sidebar-section-head">
          <span>队长</span>
          <button
            type="button"
            className="capy-sidebar-icon-btn"
            title={`新建船长 (${formatShortcut('N')})`}
            aria-label="新建船长"
            onClick={onNewCaptain}
          >
            <IconPlus size={14} />
          </button>
        </div>

        {activeCaptains.length === 0 ? (
          <div className="sidebar-empty-hint">点击右上角 + 创建第一位船长</div>
        ) : (
          activeCaptains.map((cap) => {
            const capJam = jamsById.get(cap.jamId);
            if (!capJam) return null;
            const card = cardsByJamId.get(cap.jamId);
            const crewList = activeCrewByCaptainId.get(cap.jamId) ?? [];
            const isWorking = capJam.status === 'working';
            const isSelected = viewMode === 'captain' && activeJamId === cap.jamId;
            const isEditing = editingCaptainId === cap.jamId;
            const isMenuOpen = menuState?.jamId === cap.jamId;
            const capAsksCount = liveAsksByCaptainId.get(cap.jamId) ?? 0;
            const hasAttention = Boolean(capJam.unread || card?.needsYou || capAsksCount > 0);
            const preset = findAvatarPreset(cap.avatar);

            const summaryPreview = stripMarkdownForPreview(capJam.lastSummary || '', 72);
            const descPreview = stripMarkdownForPreview(cap.description || '', 72);
            const boundRepoLabel = realRepoShortLabel(
              cap.defaultWorkspacePath || capJam.workspacePath,
              cap.driveDir,
            );
            const subText = summaryPreview || descPreview || boundRepoLabel || '就绪 · 待命';

            const activeCrewInOverflow =
              viewMode === 'captain' &&
              activeCaptainId === cap.jamId &&
              crewList
                .slice(CREW_COLLAPSE_LIMIT)
                .some((c) => c.id === activeJamId || c.id === splitCrewJamId);
            const isCrewExpanded = Boolean(expandedCrewCaps[cap.jamId] || activeCrewInOverflow);
            const visibleCrew = isCrewExpanded
              ? crewList
              : crewList.slice(0, CREW_COLLAPSE_LIMIT);
            const hiddenCrewCount = Math.max(0, crewList.length - CREW_COLLAPSE_LIMIT);

            return (
              <div key={cap.jamId} className="capy-captain-group">
                <div
                  className={`capy-captain-row ${isSelected ? 'selected' : ''} ${cap.paused ? 'paused' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
                  onClick={() => onSelectCaptain(cap.jamId)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMenu(e, 'captain', cap.jamId, cap.jamId);
                  }}
                >
                  <div className="capy-captain-avatar" style={{ color: preset.color }}>
                    <CaptainAvatar avatar={cap.avatar} name={cap.alias} size={32} />
                    {cap.paused && (
                      <span className="captain-paused-badge" title="已暂停">
                        <IconPause size={8} />
                      </span>
                    )}
                  </div>

                  <div className="capy-captain-meta">
                    <div className="capy-captain-top">
                      {isEditing ? (
                        <InlineRenameInput
                          value={editingTitle}
                          onChange={setEditingTitle}
                          onCommit={() => void commitRenameCaptain()}
                          onCancel={() => setEditingCaptainId(null)}
                        />
                      ) : (
                        <span
                          className="capy-captain-name mask-fade-r"
                          onDoubleClick={(e) => {
                            e.stopPropagation();
                            startRenameCaptain(cap);
                          }}
                        >
                          {cap.alias}
                        </span>
                      )}

                      {isWorking ? (
                        <span className="row-time-hide">
                          <LiveTimer startedAt={capJam.activeRunStartedAt || capJam.updatedAt} />
                        </span>
                      ) : (
                        <span className="capy-row-time row-time-hide">
                          {formatRelativeTime(capJam.updatedAt)}
                        </span>
                      )}

                      <button
                        type="button"
                        className={`row-more-btn ${isMenuOpen ? 'open' : ''}`}
                        title={`操作 ${cap.alias}`}
                        disabled={busyId === cap.jamId}
                        onClick={(e) => openMenu(e, 'captain', cap.jamId, cap.jamId)}
                      >
                        <IconMoreH size={13} />
                      </button>
                    </div>

                    <div className="capy-captain-sub-row">
                      <span
                        className={`capy-captain-summary mask-fade-r ${hasAttention && !isWorking ? 'has-attention' : ''}`}
                        title={subText}
                      >
                        {cap.paused ? `已暂停 · ${subText}` : subText}
                      </span>
                      {isWorking ? (
                        <DotMatrix3x3 small />
                      ) : capAsksCount > 0 ? (
                        <span
                          className="capy-row-alert-badge"
                          title={`${capAsksCount} 条待审批`}
                        >
                          {capAsksCount}
                        </span>
                      ) : hasAttention ? (
                        <span className="unread-blue-dot" />
                      ) : null}
                    </div>
                  </div>
                </div>

                {/* Capy-style Pure-Text Indented Active Crew Directly Below Captain */}
                {crewList.length > 0 && (
                  <div className="capy-crew-list">
                    {visibleCrew.map((crew) => {
                      const crewWorking = crew.status === 'working';
                      const crewSelected =
                        viewMode === 'captain' &&
                        activeCaptainId === cap.jamId &&
                        (activeJamId === crew.id || splitCrewJamId === crew.id);
                      const crewAsks = liveAsksByJamId.get(crew.id) ?? 0;
                      const crewMenuOpen = menuState?.jamId === crew.id;

                      return (
                        <div
                          key={crew.id}
                          draggable
                          onDragStart={(e) => {
                            const payload = JSON.stringify({ captainId: cap.jamId, jamId: crew.id });
                            e.dataTransfer.setData('application/x-agy-sidebar-crew', payload);
                            e.dataTransfer.setData('text/plain', `agy-crew:${cap.jamId}:${crew.id}`);
                            e.dataTransfer.effectAllowed = 'copyMove';
                          }}
                          className={`capy-crew-row ${crewSelected ? 'selected' : ''} ${crewMenuOpen ? 'menu-open' : ''}`}
                          onClick={() => onSelectCrew(cap.jamId, crew.id, false)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            openMenu(e, 'crew', crew.id, cap.jamId);
                          }}
                          title={`${crew.code} · ${crew.title || '船员任务'}（可拖至顶部固定为标签）`}
                        >
                          <span className="capy-crew-title mask-fade-r">
                            {crew.title || crew.code}
                          </span>
                          {crewWorking ? (
                            <>
                              <DotMatrix3x3 small />
                              <span className="row-time-hide">
                                <LiveTimer startedAt={crew.activeRunStartedAt || crew.updatedAt} />
                              </span>
                            </>
                          ) : (
                            <>
                              {crewAsks > 0 ? (
                                <span className="capy-row-alert-dot" title="待审批" />
                              ) : crew.unread ? (
                                <span className="unread-blue-dot" />
                              ) : null}
                              <span className="capy-row-time row-time-hide">
                                {formatRelativeTime(crew.updatedAt)}
                              </span>
                            </>
                          )}
                          <button
                            type="button"
                            className={`row-more-btn ${crewMenuOpen ? 'open' : ''}`}
                            title={`操作 ${crew.code}`}
                            disabled={busyId === crew.id}
                            onClick={(e) => openMenu(e, 'crew', crew.id, cap.jamId)}
                          >
                            <IconMoreH size={12.5} />
                          </button>
                        </div>
                      );
                    })}

                    {hiddenCrewCount > 0 && (
                      <button
                        type="button"
                        className="capy-crew-more-btn"
                        onClick={() =>
                          setExpandedCrewCaps((prev) => ({
                            ...prev,
                            [cap.jamId]: !prev[cap.jamId],
                          }))
                        }
                      >
                        {isCrewExpanded ? '收起' : `显示还有 ${hiddenCrewCount} 个`}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}

        {/* Standalone Sessions Section (Capy 1:1 Dual Section Layout) */}
        <div
          className="capy-sidebar-section-head capy-sidebar-section-sessions"
          style={{ marginTop: 12 }}
        >
          <span>会话</span>
          <button
            type="button"
            className="capy-sidebar-icon-btn"
            title="新建独立会话"
            aria-label="新建独立会话"
            onClick={onCreateSession}
          >
            <IconPlus size={14} />
          </button>
        </div>

        {activeSessions.length === 0 ? (
          <div className="sidebar-empty-hint">点击右上角 + 秒开独立会话</div>
        ) : (
          <div className="capy-session-list">
            {activeSessions.map((session) => {
              const sessionWorking = session.status === 'working';
              const sessionSelected =
                viewMode === 'session' &&
                (activeSessionId === session.id || activeJamId === session.id);
              const sessionAsks = liveAsksByJamId.get(session.id) ?? 0;
              const sessionMenuOpen = menuState?.jamId === session.id;
              const isEditingSession = editingSessionId === session.id;

              return (
                <div
                  key={session.id}
                  draggable={!isEditingSession}
                  onDragStart={(e) => {
                    if (isEditingSession) return;
                    const payload = JSON.stringify({ jamId: session.id, sessionId: session.id });
                    e.dataTransfer.setData('application/x-agy-sidebar-session', payload);
                    e.dataTransfer.setData('text/plain', `agy-session:${session.id}`);
                    e.dataTransfer.effectAllowed = 'copyMove';
                  }}
                  className={`capy-session-row ${sessionSelected ? 'selected' : ''} ${sessionMenuOpen ? 'menu-open' : ''}`}
                  onClick={() => onSelectSession(session.id)}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    openMenu(e, 'session', session.id);
                  }}
                  title={`${session.title || session.code || '新会话'}（可拖至顶部固定为标签）`}
                >
                  <span className="capy-session-icon" aria-hidden="true">
                    <IconThread size={13} />
                  </span>

                  {isEditingSession ? (
                    <InlineRenameInput
                      value={editingSessionTitle}
                      onChange={setEditingSessionTitle}
                      onCommit={() => void commitRenameSession()}
                      onCancel={() => setEditingSessionId(null)}
                    />
                  ) : (
                    <span
                      className="capy-session-title capy-crew-title mask-fade-r"
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startRenameSession(session);
                      }}
                    >
                      {session.title || session.code || '新会话'}
                    </span>
                  )}

                  {sessionWorking ? (
                    <>
                      <DotMatrix3x3 small />
                      <span className="row-time-hide">
                        <LiveTimer startedAt={session.activeRunStartedAt || session.updatedAt} />
                      </span>
                    </>
                  ) : (
                    <>
                      {sessionAsks > 0 ? (
                        <span
                          className="capy-row-alert-dot is-danger"
                          style={{ background: 'var(--danger)' }}
                          title={`${sessionAsks} 条待审批`}
                        />
                      ) : session.unread ? (
                        <span className="unread-blue-dot" />
                      ) : null}
                      <span className="capy-row-time row-time-hide">
                        {formatRelativeTime(session.updatedAt)}
                      </span>
                    </>
                  )}

                  <button
                    type="button"
                    className={`row-more-btn ${sessionMenuOpen ? 'open' : ''}`}
                    title={`操作 ${session.title || session.code}`}
                    disabled={busyId === session.id}
                    onClick={(e) => openMenu(e, 'session', session.id)}
                  >
                    <IconMoreH size={12.5} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Collapsible Settled/Archived Crew & Standalone Sessions */}
        {settledItems.length > 0 && (
          <div className="capy-settled-section">
            <button
              type="button"
              className="capy-settled-toggle"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((v) => !v)}
            >
              {archivedOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />}
              <span>已归档 {settledItems.length}</span>
            </button>
            {archivedOpen && (
              <div className="capy-settled-list">
                {settledItems.map((item) => {
                  const isSession = item.role === 'session';
                  const capId = item.captainId;
                  const canOpenCrew = !isSession && Boolean(capId && captainsById.has(capId));
                  const isSel = isSession
                    ? viewMode === 'session' &&
                      (activeSessionId === item.id || activeJamId === item.id)
                    : viewMode === 'captain' &&
                      (activeJamId === item.id ||
                        (Boolean(capId) && activeCaptainId === capId && splitCrewJamId === item.id));
                  const isConfirmingDel = confirmDeleteSettledId === item.id;
                  return (
                    <div
                      key={item.id}
                      draggable={isSession || canOpenCrew}
                      onDragStart={(e) => {
                        if (isSession) {
                          const payload = JSON.stringify({ jamId: item.id, sessionId: item.id });
                          e.dataTransfer.setData('application/x-agy-sidebar-session', payload);
                          e.dataTransfer.setData('text/plain', `agy-session:${item.id}`);
                          e.dataTransfer.effectAllowed = 'copyMove';
                          return;
                        }
                        if (!capId || !captainsById.has(capId)) return;
                        const payload = JSON.stringify({ captainId: capId, jamId: item.id });
                        e.dataTransfer.setData('application/x-agy-sidebar-crew', payload);
                        e.dataTransfer.setData('text/plain', `agy-crew:${capId}:${item.id}`);
                        e.dataTransfer.effectAllowed = 'copyMove';
                      }}
                      className={`capy-settled-row ${isSel ? 'selected' : ''}`}
                      title={
                        isSession
                          ? `${item.title || item.code || '已落定会话'}（可拖至顶部固定为标签）`
                          : `${item.code} · ${item.title || '已落定船员'}（可拖至顶部固定为标签）`
                      }
                      onClick={() => {
                        if (isConfirmingDel) return;
                        if (isSession) {
                          onSelectSession(item.id);
                        } else if (capId && captainsById.has(capId)) {
                          onSelectCrew(capId, item.id, false);
                        }
                      }}
                    >
                      {isSession && (
                        <span
                          className="capy-session-icon"
                          style={{ opacity: 0.72 }}
                          aria-hidden="true"
                        >
                          <IconThread size={11.5} />
                        </span>
                      )}
                      <span className="capy-crew-title mask-fade-r">
                        {item.title || item.code}
                      </span>
                      {isConfirmingDel ? (
                        <div
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="btn sm danger"
                            style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                            disabled={busyId === item.id}
                            onClick={() =>
                              void (isSession
                                ? handleDeleteSession(item.id)
                                : handleDeleteCrew(item.id))
                            }
                          >
                            确认
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                            disabled={busyId === item.id}
                            onClick={() => setConfirmDeleteSettledId(null)}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <div
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            className="capy-sidebar-icon-btn"
                            title={isSession ? '恢复会话 (Unarchive)' : '恢复船员 (Unarchive)'}
                            aria-label={
                              isSession
                                ? `恢复会话 ${item.title || item.code}`
                                : `恢复船员 ${item.code}`
                            }
                            disabled={busyId === item.id}
                            onClick={() =>
                              void (isSession
                                ? handleUnarchiveSession(item)
                                : handleUnarchiveCrew(item))
                            }
                          >
                            <IconUndo size={11.5} />
                          </button>
                          <button
                            type="button"
                            className="capy-sidebar-icon-btn"
                            title="彻底删除"
                            aria-label={
                              isSession
                                ? `删除会话 ${item.title || item.code}`
                                : `删除船员 ${item.code}`
                            }
                            disabled={busyId === item.id}
                            onClick={() => setConfirmDeleteSettledId(item.id)}
                          >
                            <IconTrash size={11.5} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom 40px Capy-style Minimal Icon Dock */}
      <footer className="capy-sidebar-dock" aria-label="快捷工具坞">
        <button
          type="button"
          className={`capy-dock-btn ${viewMode === 'settings' ? 'active' : ''}`}
          title={`设置 (${formatShortcut(',')})`}
          aria-label="打开设置"
          onClick={onOpenSettings}
        >
          <IconSettings size={15} />
        </button>

        <button
          type="button"
          className={`capy-dock-btn ${viewMode === 'needs_you' ? 'active' : ''}`}
          title={liveAsks.length > 0 ? `待你审批 (${liveAsks.length})` : '待你审批'}
          aria-label="待你审批"
          onClick={onSelectNeedsYou}
        >
          <IconInbox size={15} />
          {liveAsks.length > 0 && (
            <span className="capy-dock-badge">
              {liveAsks.length > 9 ? '9+' : liveAsks.length}
            </span>
          )}
        </button>

        <button
          type="button"
          className="capy-dock-btn"
          title={themeTooltip(themePreference)}
          aria-label={themeTooltip(themePreference)}
          onClick={() => onSetTheme(nextThemePreference(themePreference))}
        >
          {themePreference === 'light' ? (
            <IconSun size={15} />
          ) : themePreference === 'dark' ? (
            <IconMoon size={15} />
          ) : (
            <IconMonitor size={15} />
          )}
        </button>

        <button
          type="button"
          className="capy-dock-btn"
          title={`快捷命令面板 (${formatShortcut('K')})`}
          aria-label="打开快捷命令面板"
          onClick={onOpenCommandPalette}
        >
          <IconCommand size={14.5} />
        </button>
      </footer>

      {/* Floating Context Menu */}
      {menuState && (
        <div
          ref={menuRef}
          className="popover-menu"
          style={{
            position: 'fixed',
            top: menuState.top,
            left: menuState.left,
            right: 'auto',
            minWidth: 172,
            zIndex: 80,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {menuState.kind === 'captain' && menuCaptain && (
            <>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => startRenameCaptain(menuCaptain)}
              >
                <IconEdit size={13} />
                <span>重命名船长</span>
              </button>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  setMenuState(null);
                  onOpenDispatchCrew(menuCaptain.jamId);
                }}
              >
                <IconPlus size={13} />
                <span>手动派发船员</span>
              </button>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => void handleResetContext(menuCaptain.jamId)}
              >
                <IconRefresh size={13} />
                <span>清空对话上下文</span>
              </button>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => void handleTogglePause(menuCaptain)}
              >
                {menuCaptain.paused ? <IconPlay size={13} /> : <IconPause size={13} />}
                <span>{menuCaptain.paused ? '恢复船长' : '暂停船长'}</span>
              </button>
              {confirmDeleteId === menuCaptain.jamId ? (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 5,
                    padding: '4px 6px',
                  }}
                >
                  <button
                    type="button"
                    className="btn sm danger"
                    style={{ flex: 1, height: 26 }}
                    onClick={() => void handleDeleteCaptain(menuCaptain.jamId)}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: 26 }}
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="popover-menu-item danger"
                  onClick={() => setConfirmDeleteId(menuCaptain.jamId)}
                >
                  <IconTrash size={13} />
                  <span>删除船长</span>
                </button>
              )}
            </>
          )}

          {menuState.kind === 'crew' && menuCrew && menuState.captainId && (
            <>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  const capId = menuState.captainId;
                  setMenuState(null);
                  if (capId) onSelectCrew(capId, menuCrew.id, false);
                }}
              >
                <IconBranch size={13} />
                <span>围观船员对话</span>
              </button>
              {menuCrew.worktreeId && (
                <button
                  type="button"
                  className="popover-menu-item"
                  onClick={() => {
                    const capId = menuState.captainId;
                    setMenuState(null);
                    if (capId) onSelectCrew(capId, menuCrew.id, true);
                  }}
                >
                  <IconBranch size={13} />
                  <span>查看代码变更</span>
                </button>
              )}
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  setMenuState(null);
                  onRequestArchiveCrew(menuCrew);
                }}
              >
                <IconArchive size={13} />
                <span>归档船员</span>
              </button>
              {confirmDeleteId === menuCrew.id ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
                  <button
                    type="button"
                    className="btn sm danger"
                    style={{ flex: 1, height: 26 }}
                    onClick={() => void handleDeleteCrew(menuCrew.id)}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: 26 }}
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="popover-menu-item danger"
                  onClick={() => setConfirmDeleteId(menuCrew.id)}
                >
                  <IconTrash size={13} />
                  <span>删除船员</span>
                </button>
              )}
            </>
          )}

          {menuState.kind === 'session' && menuSession && (
            <>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  setMenuState(null);
                  onPromoteSession(menuSession);
                }}
              >
                <IconHelm size={13} />
                <span>升级为船长</span>
              </button>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => startRenameSession(menuSession)}
              >
                <IconEdit size={13} />
                <span>重命名</span>
              </button>
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => void handleArchiveSession(menuSession)}
              >
                <IconArchive size={13} />
                <span>归档</span>
              </button>
              {confirmDeleteId === menuSession.id ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
                  <button
                    type="button"
                    className="btn sm danger"
                    style={{ flex: 1, height: 26 }}
                    onClick={() => void handleDeleteSession(menuSession.id)}
                  >
                    确认删除
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: 26 }}
                    onClick={() => setConfirmDeleteId(null)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="popover-menu-item danger"
                  onClick={() => setConfirmDeleteId(menuSession.id)}
                >
                  <IconTrash size={13} />
                  <span>删除</span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </aside>
  );
};
