import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CAPTAIN_ALIAS_MAX_LEN,
  SESSION_TITLE_MAX_LEN,
  findAvatarPreset,
  stripMarkdownForPreview,
  type CaptainId,
  type CaptainMeta,
  type CaptainSortBy,
  type Jam,
  type JamId,
  type PendingAsk,
  type SidebarDensity,
  type SidebarViewPrefs,
  type ThemePreference,
  type ThreadCard,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatShortcut, formatShortcutCombo } from '../platform';
import {
  isCaptainDrivePath,
  loadLocalSidebarPrefs,
  pathBasename,
  sanitizeSidebarPrefs,
  saveLocalSidebarPrefs,
} from '../utils/paths';
import { useToast } from './Toast';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';
import { OverflowFadeText } from './chrome/AnchoredPortalMenu';
import {
  CaptainAvatar,
  DotMatrix3x3,
  extractCaptainInitials,
  formatRelativeTime,
  IconArchive,
  IconArrowLeft,
  IconAutomation,
  IconBranch,
  IconBrandBadge,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconCloud,
  IconCompass,
  IconDrive,
  IconEdit,
  IconEyeToggle,
  IconFolder,
  IconFolderPlus,
  IconGitPullRequest,
  IconHelm,
  IconInbox,
  IconLaptop,
  IconMonitor,
  IconMoon,
  IconMoreH,
  IconOverview,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconSun,
  IconThread,
  IconTrash,
  IconUndo,
  parseHexColor,
  resolveThreadVisualStatus,
  type IconProps,
  type ThreadVisualStatus,
} from './Icons';

export type SidebarViewMode = 'captain' | 'session' | 'new_session' | 'needs_you' | 'settings';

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
  // Wave 3 optional props (backward-compatible with App.tsx)
  prefs?: SidebarViewPrefs;
  onPrefsChange?: (patch: Partial<SidebarViewPrefs>) => void;
  onEditCaptain?: (captain: CaptainMeta) => void;
  onSelectTask?: (captainId: string, taskId: string) => void;
  onGoHome?: () => void;
  onOpenUsage?: () => void;
  onSelectSidebarNav?: (
    nav: 'sessions' | 'issues' | 'prs' | 'automations' | 'explore' | 'drive',
  ) => void;
}

type DropPosition = 'before' | 'after';
type SidebarNavKey = 'sessions' | 'issues' | 'prs' | 'automations' | 'explore' | 'drive';

interface SidebarFolder {
  id: string;
  name: string;
  captainIds: CaptainId[];
  collapsed?: boolean;
}

const CREW_COLLAPSE_LIMIT = 6;
const SIDEBAR_FOLDERS_STORAGE_KEY = 'agy-captain-sidebar-folders-v1';

// 折叠/展开侧栏时保留临时展开状态（模块级缓存，避免 unmount 丢失）
const ephemeralSidebarUi: {
  expandedCrewCaps: Record<CaptainId, boolean>;
} = {
  expandedCrewCaps: {},
};
const SIDEBAR_WIDTH_MIN = 224;
const SIDEBAR_WIDTH_MAX = 330;
const DEFAULT_SIDEBAR_WIDTH = 240;
const CAPTAIN_DRAG_MIME = 'application/x-agy-sidebar-captain';

function loadSidebarFolders(): SidebarFolder[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SIDEBAR_FOLDERS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is SidebarFolder =>
          Boolean(item) &&
          typeof item.id === 'string' &&
          typeof item.name === 'string' &&
          item.name.trim().length > 0 &&
          Array.isArray(item.captainIds),
      )
      .map((item) => ({
        id: item.id,
        name: item.name.trim(),
        captainIds: item.captainIds.filter((id): id is string => typeof id === 'string'),
        collapsed: Boolean(item.collapsed),
      }));
  } catch {
    return [];
  }
}

function saveSidebarFolders(folders: SidebarFolder[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_FOLDERS_STORAGE_KEY, JSON.stringify(folders));
  } catch {
    // ignore storage quota errors
  }
}

function resolveWorkspaceMonogram(name: string): { code: string; tone: string } {
  const code = extractCaptainInitials(name, 2);
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  const chartIdx = (hash % 8) + 1;
  return { code, tone: `is-chart-${chartIdx}` };
}

interface ResolvedSidebarPrefs {
  density: SidebarDensity;
  sortBy: CaptainSortBy;
  widthPx: number;
  collapsedCaptainIds: CaptainId[];
  archivedOpen: boolean;
}

const DEFAULT_RESOLVED_PREFS: ResolvedSidebarPrefs = {
  density: 'comfortable',
  sortBy: 'manual',
  widthPx: DEFAULT_SIDEBAR_WIDTH,
  collapsedCaptainIds: [],
  archivedOpen: false,
};

const SORT_OPTIONS: Array<{ value: CaptainSortBy; label: string; short: string }> = [
  { value: 'manual', label: '手动排序', short: '手动' },
  { value: 'recent', label: '最近活跃', short: '活跃' },
  { value: 'status', label: '状态优先', short: '状态' },
  { value: 'name', label: '按名称', short: '名称' },
];

let captainWorkspacePreloaded = false;
function preloadCaptainWorkspace(): void {
  if (captainWorkspacePreloaded) return;
  captainWorkspacePreloaded = true;
  void import('./CaptainWorkspace');
}

function prefetchCaptainResources(jamId: JamId): void {
  preloadCaptainWorkspace();
  void bridge.ensureJamEventsLoaded(jamId);
}

const IconSortLines: React.FC<IconProps> = ({ size = 14, className }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
  >
    <path d="M4 7h16M4 12h11M4 17h7" />
  </svg>
);

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function clampSidebarWidth(raw?: number | null): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_SIDEBAR_WIDTH;
  }
  return Math.round(Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, raw)));
}

function realRepoShortLabel(pathStr?: string | null, driveDir?: string | null): string {
  if (!pathStr || isCaptainDrivePath(pathStr, driveDir)) return '';
  return pathBasename(pathStr);
}

function themeLabel(cur: ThemePreference): string {
  if (cur === 'light') return '浅色';
  if (cur === 'dark') return '深色';
  return '系统';
}

function safeTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function computeFlatReorderIds(
  orderedActive: CaptainViewModel[],
  archivedCaptains: CaptainMeta[],
  draggedId: CaptainId,
  targetId: CaptainId,
  position: DropPosition,
): CaptainId[] | null {
  if (draggedId === targetId) return null;
  const ids = orderedActive.map((m) => m.cap.jamId);
  const fromIdx = ids.indexOf(draggedId);
  if (fromIdx < 0) return null;
  ids.splice(fromIdx, 1);

  const rawTargetIdx = ids.indexOf(targetId);
  if (rawTargetIdx < 0) return null;
  const insertIdx = position === 'after' ? rawTargetIdx + 1 : rawTargetIdx;
  ids.splice(insertIdx, 0, draggedId);
  return [...ids, ...archivedCaptains.map((c) => c.jamId)];
}

function computeKeyboardReorderIds(
  orderedActive: CaptainViewModel[],
  archivedCaptains: CaptainMeta[],
  captainId: CaptainId,
  direction: -1 | 1,
): CaptainId[] | null {
  const ids = orderedActive.map((m) => m.cap.jamId);
  const idx = ids.indexOf(captainId);
  const nextIdx = idx + direction;
  if (idx < 0 || nextIdx < 0 || nextIdx >= ids.length) return null;

  const tmp = ids[idx];
  ids[idx] = ids[nextIdx];
  ids[nextIdx] = tmp;
  return [...ids, ...archivedCaptains.map((c) => c.jamId)];
}

function renderMutuallyExclusiveStatus(params: {
  paused?: boolean;
  asksCount: number;
  visual: ThreadVisualStatus;
  allowCountBadge?: boolean;
}): React.ReactNode {
  const { paused, asksCount, visual, allowCountBadge = false } = params;
  if (paused) return null;
  if (allowCountBadge && asksCount > 0) {
    return (
      <span className="capy-row-alert-badge" title={`${asksCount} 条待审批`}>
        {asksCount}
      </span>
    );
  }
  if (visual.dotGrid === 'failed') {
    return <DotMatrix3x3 state="failed" tone="danger" />;
  }
  if (visual.dotGrid === 'working') {
    return <DotMatrix3x3 state="working" tone="primary" />;
  }
  if (visual.dotGrid === 'waiting') {
    return <DotMatrix3x3 state="waiting" tone="muted" />;
  }
  if (visual.showAttentionDot) {
    return (
      <span
        className="unread-blue-dot"
        title={asksCount > 0 ? `${asksCount} 条待审批` : undefined}
      />
    );
  }
  return null;
}

interface CaptainViewModel {
  cap: CaptainMeta;
  capJam: Jam;
  card?: ThreadCard;
  crewList: Jam[];
  originalIndex: number;
  capAsksCount: number;
  workingCrewCount: number;
  isOwnWorking: boolean;
  isAnyWorking: boolean;
  hasLiveAsk: boolean;
  hasUnread: boolean;
  hasAttention: boolean;
  visual: ThreadVisualStatus;
  statusRank: number;
  boundRepoLabel: string;
  subText: string;
  latestActivityMs: number;
}

// ---------------------------------------------------------------------------
// Memoized Subcomponents
// ---------------------------------------------------------------------------

const InlineRenameInput: React.FC<{
  value: string;
  maxLength?: number;
  onChange: (val: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}> = ({ value, maxLength = CAPTAIN_ALIAS_MAX_LEN, onChange, onCommit, onCancel }) => (
  <input
    className="sidebar-rename-input"
    autoFocus
    maxLength={maxLength}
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

interface SidebarCrewRowProps {
  crew: Jam;
  captainId: CaptainId;
  isSelected: boolean;
  isMenuOpen: boolean;
  isBusy: boolean;
  asksCount: number;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId, openDiff?: boolean) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onOpenMenu: (
    e: React.MouseEvent,
    kind: 'crew',
    jamId: JamId,
    captainId: CaptainId,
  ) => void;
}

const SidebarCrewRow = React.memo<SidebarCrewRowProps>(
  ({
    crew,
    captainId,
    isSelected,
    isMenuOpen,
    isBusy,
    asksCount,
    onSelectCrew,
    onRequestArchiveCrew,
    onOpenMenu,
  }) => {
    const crewVisual = resolveThreadVisualStatus({
      status: crew.status,
      needsYou: asksCount > 0 || crew.finalState === 'pending_user',
      unread: Boolean(crew.unread),
    });
    const crewStatusNode = renderMutuallyExclusiveStatus({
      asksCount,
      visual: crewVisual,
    });
    return (
      <div
        draggable
        onDragStart={(e) => {
          const payload = JSON.stringify({ captainId, jamId: crew.id });
          e.dataTransfer.setData('application/x-agy-sidebar-crew', payload);
          e.dataTransfer.setData('text/plain', `agy-crew:${captainId}:${crew.id}`);
          e.dataTransfer.effectAllowed = 'copyMove';
        }}
        className={`capy-crew-row ${isSelected ? 'selected' : ''} ${crewVisual.emphasizeTitle ? 'is-unread' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
        onClick={() => onSelectCrew(captainId, crew.id, false)}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenMenu(e, 'crew', crew.id, captainId);
        }}
        title={`${crew.code} · ${crew.title || '船员任务'}（可拖至顶部固定为标签）`}
      >
        <OverflowFadeText className={`capy-crew-title ${crewVisual.emphasizeTitle ? 'is-unread' : ''}`}>
          {crew.title || crew.code}
        </OverflowFadeText>

        <span className="capy-row-trailing">
          {crewStatusNode}
          <span className="capy-row-time">{formatRelativeTime(crew.updatedAt)}</span>
        </span>

        <div
          className="capy-row-hover-actions is-crew mask-fade-l"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            className="capy-row-hover-btn"
            title="归档会话"
            aria-label={`归档 ${crew.title || crew.code}`}
            disabled={isBusy}
            onClick={() => onRequestArchiveCrew(crew)}
          >
            <IconArchive size={14} />
          </button>
          <button
            type="button"
            className={`capy-row-hover-btn ${isMenuOpen ? 'open' : ''}`}
            title="更多操作"
            aria-label={`更多操作 ${crew.code}`}
            disabled={isBusy}
            onClick={(e) => onOpenMenu(e, 'crew', crew.id, captainId)}
          >
            <IconMoreH size={14} />
          </button>
        </div>
      </div>
    );
  },
);
SidebarCrewRow.displayName = 'SidebarCrewRow';

interface SidebarCaptainRowProps {
  model: CaptainViewModel;
  density: SidebarDensity;
  isSelected: boolean;
  isEditing: boolean;
  editingTitle: string;
  isMenuOpen: boolean;
  isCrewCollapsed: boolean;
  isCrewListExpanded: boolean;
  selectedCrewId: JamId | null;
  splitCrewId: JamId | null;
  openCrewMenuId: JamId | null;
  busyCrewId: JamId | null;
  liveAsksByJamId: Map<JamId, number>;
  canReorder: boolean;
  isDragging: boolean;
  dropIndicator: DropPosition | null;
  onSelectCaptain: (captainId: CaptainId) => void;
  onToggleCollapseCaptain: (captainId: CaptainId) => void;
  onToggleExpandCrewMore: (captainId: CaptainId) => void;
  onOpenCaptainMenu: (
    e: React.MouseEvent,
    kind: 'captain',
    jamId: JamId,
    captainId: CaptainId,
  ) => void;
  onOpenCrewMenu: (
    e: React.MouseEvent,
    kind: 'crew',
    jamId: JamId,
    captainId: CaptainId,
  ) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onStartRename: (captain: CaptainMeta) => void;
  onEditingTitleChange: (val: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId, openDiff?: boolean) => void;
  onDragStartCaptain: (e: React.DragEvent, captainId: CaptainId) => void;
  onDragOverCaptain: (e: React.DragEvent, targetCaptainId: CaptainId) => void;
  onDragLeaveCaptain: (targetCaptainId: CaptainId) => void;
  onDropCaptain: (e: React.DragEvent, targetCaptainId: CaptainId) => void;
  onDragEndCaptain: () => void;
  onKeyDownCaptain: (e: React.KeyboardEvent, captainId: CaptainId) => void;
}

const SidebarCaptainRow = React.memo<SidebarCaptainRowProps>(
  ({
    model,
    density,
    isSelected,
    isEditing,
    editingTitle,
    isMenuOpen,
    isCrewCollapsed,
    isCrewListExpanded,
    selectedCrewId,
    splitCrewId,
    openCrewMenuId,
    busyCrewId,
    liveAsksByJamId,
    canReorder,
    isDragging,
    dropIndicator,
    onSelectCaptain,
    onToggleCollapseCaptain,
    onToggleExpandCrewMore,
    onOpenCaptainMenu,
    onOpenCrewMenu,
    onRequestArchiveCrew,
    onStartRename,
    onEditingTitleChange,
    onCommitRename,
    onCancelRename,
    onSelectCrew,
    onDragStartCaptain,
    onDragOverCaptain,
    onDragLeaveCaptain,
    onDropCaptain,
    onDragEndCaptain,
    onKeyDownCaptain,
  }) => {
    const { cap, capJam, crewList, capAsksCount, hasAttention, visual: captainVisual, subText } =
      model;
    const isCompact = density === 'compact';
    const avatarSize = isCompact ? 20 : 32;

    const activeCrewInOverflow =
      Boolean(selectedCrewId || splitCrewId) &&
      crewList
        .slice(CREW_COLLAPSE_LIMIT)
        .some((c) => c.id === selectedCrewId || c.id === splitCrewId);
    const showAllCrew = isCrewListExpanded || activeCrewInOverflow;
    const visibleCrew = showAllCrew ? crewList : crewList.slice(0, CREW_COLLAPSE_LIMIT);
    const hiddenCrewCount = Math.max(0, crewList.length - CREW_COLLAPSE_LIMIT);

    const statusNode = renderMutuallyExclusiveStatus({
      paused: Boolean(cap.paused),
      asksCount: capAsksCount,
      visual: captainVisual,
      allowCountBadge: true,
    });

    return (
      <div
        className={`capy-captain-group sidebar-reorder-item ${isDragging ? 'is-dragging' : ''} ${dropIndicator ? `drop-${dropIndicator}` : ''}`}
      >
        <div
          tabIndex={0}
          draggable={canReorder && !isEditing}
          onDragStart={(e) => {
            if (!canReorder || isEditing) return;
            onDragStartCaptain(e, cap.jamId);
          }}
          onDragOver={(e) => onDragOverCaptain(e, cap.jamId)}
          onDragLeave={() => onDragLeaveCaptain(cap.jamId)}
          onDrop={(e) => onDropCaptain(e, cap.jamId)}
          onDragEnd={onDragEndCaptain}
          onKeyDown={(e) => onKeyDownCaptain(e, cap.jamId)}
          className={`capy-captain-row ${isSelected ? 'selected' : ''} ${cap.paused ? 'paused' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
          onPointerEnter={() => prefetchCaptainResources(cap.jamId)}
          onFocus={() => prefetchCaptainResources(cap.jamId)}
          onClick={() => onSelectCaptain(cap.jamId)}
          onContextMenu={(e) => {
            e.preventDefault();
            onOpenCaptainMenu(e, 'captain', cap.jamId, cap.jamId);
          }}
          title={
            canReorder
              ? `${cap.alias}（右键操作，或拖拽 / Alt+↑↓ 调整顺序）`
              : cap.alias
          }
        >
          <div className="capy-captain-avatar">
            <CaptainAvatar
              avatar={cap.avatar}
              name={cap.alias}
              size={avatarSize}
              accentColor={cap.accentColor}
              flat
            />
          </div>

          <div className="capy-captain-meta">
            <div className="capy-captain-top">
              {isEditing ? (
                <InlineRenameInput
                  value={editingTitle}
                  onChange={onEditingTitleChange}
                  onCommit={onCommitRename}
                  onCancel={onCancelRename}
                />
              ) : (
                <OverflowFadeText
                  className={`capy-captain-name ${captainVisual.emphasizeTitle ? 'is-unread' : ''}`}
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onStartRename(cap);
                  }}
                >
                  {cap.alias}
                </OverflowFadeText>
              )}

              {crewList.length > 0 && (
                <button
                  type="button"
                  className={`sidebar-cap-inline-chev ${isCrewCollapsed ? 'is-collapsed' : ''}`}
                  aria-expanded={!isCrewCollapsed}
                  aria-label={isCrewCollapsed ? `展开 ${cap.alias} 的船员` : `收起 ${cap.alias} 的船员`}
                  title={isCrewCollapsed ? '展开下属船员' : '收起下属船员'}
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleCollapseCaptain(cap.jamId);
                  }}
                >
                  {isCrewCollapsed ? <IconChevRight size={12} /> : <IconChevDown size={12} />}
                </button>
              )}

              <span className="capy-captain-top-spacer" aria-hidden="true" />

              {isCompact && statusNode && (
                <span className="capy-row-trailing" style={{ marginLeft: 0 }}>
                  {statusNode}
                </span>
              )}

              <span className="capy-row-time">{formatRelativeTime(capJam.updatedAt)}</span>
            </div>

            {!isCompact && (
              <div className="capy-captain-sub-row">
                <OverflowFadeText
                  className={`capy-captain-summary ${hasAttention ? 'has-attention' : ''}`}
                  title={subText}
                >
                  {subText}
                </OverflowFadeText>
                {statusNode}
              </div>
            )}
          </div>
        </div>

        {crewList.length > 0 && !isCrewCollapsed && (
          <div className="capy-crew-list">
            {visibleCrew.map((crew) => (
              <SidebarCrewRow
                key={crew.id}
                crew={crew}
                captainId={cap.jamId}
                isSelected={selectedCrewId === crew.id || splitCrewId === crew.id}
                isMenuOpen={openCrewMenuId === crew.id}
                isBusy={busyCrewId === crew.id}
                asksCount={liveAsksByJamId.get(crew.id) ?? 0}
                onSelectCrew={onSelectCrew}
                onRequestArchiveCrew={onRequestArchiveCrew}
                onOpenMenu={onOpenCrewMenu}
              />
            ))}

            {hiddenCrewCount > 0 && (
              <button
                type="button"
                className="capy-crew-more-btn"
                onClick={() => onToggleExpandCrewMore(cap.jamId)}
              >
                {showAllCrew ? '收起' : `显示还有 ${hiddenCrewCount} 个`}
              </button>
            )}
          </div>
        )}
      </div>
    );
  },
);
SidebarCaptainRow.displayName = 'SidebarCaptainRow';

// ---------------------------------------------------------------------------
// Main Sidebar Component
// ---------------------------------------------------------------------------

const SidebarInner: React.FC<SidebarProps> = ({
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
  prefs: propsPrefs,
  onPrefsChange,
  onEditCaptain,
  onSelectTask,
  onGoHome,
  onOpenUsage,
  onSelectSidebarNav,
}) => {
  const toast = useToast();
  const [localPrefs, setLocalPrefs] = useState<SidebarViewPrefs>(() => loadLocalSidebarPrefs() ?? {});
  const [dragWidthPx, setDragWidthPx] = useState<number | null>(null);
  const [pendingWidthPx, setPendingWidthPx] = useState<number | null>(null);
  const [folders, setFolders] = useState<SidebarFolder[]>(() => loadSidebarFolders());
  const [creatingFolderName, setCreatingFolderName] = useState<string | null>(null);
  const [editingFolderId, setEditingFolderId] = useState<string | null>(null);
  const [editingFolderName, setEditingFolderName] = useState('');
  const [optionsMenu, setOptionsMenu] = useState<{
    anchor: 'captains' | 'sessions';
    top: number;
    left: number;
    submenu: 'root' | 'sort' | 'density';
  } | null>(null);
  const [userMenu, setUserMenu] = useState<{
    top: number;
    left: number;
    submenu: 'root' | 'theme' | 'support';
  } | null>(null);
  const [expandedCrewCaps, setExpandedCrewCaps] = useState<Record<CaptainId, boolean>>(
    () => ephemeralSidebarUi.expandedCrewCaps,
  );
  const [optimisticOrderIds, setOptimisticOrderIds] = useState<CaptainId[] | null>(null);
  const [draggingCaptainId, setDraggingCaptainId] = useState<CaptainId | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    captainId: CaptainId;
    position: DropPosition;
  } | null>(null);
  const [scrollFadeState, setScrollFadeState] = useState({ top: false, bottom: false });
  const draggingCaptainRef = useRef<CaptainId | null>(null);
  const scrollAreaRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    ephemeralSidebarUi.expandedCrewCaps = expandedCrewCaps;
  }, [expandedCrewCaps]);

  const updateFolders = useCallback((updater: (prev: SidebarFolder[]) => SidebarFolder[]) => {
    setFolders((prev) => {
      const next = updater(prev);
      saveSidebarFolders(next);
      return next;
    });
  }, []);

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

  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const optionsMenuRef = useRef<HTMLDivElement>(null);
  const captainsOptionsBtnRef = useRef<HTMLButtonElement>(null);
  const sessionsOptionsBtnRef = useRef<HTMLButtonElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const userBtnRef = useRef<HTMLButtonElement>(null);

  const resolvedPrefs = useMemo<ResolvedSidebarPrefs>(() => {
    const cleanProps = sanitizeSidebarPrefs(propsPrefs);
    const cleanLocal = sanitizeSidebarPrefs(localPrefs);
    const widthPx =
      pendingWidthPx !== null
        ? clampSidebarWidth(pendingWidthPx)
        : (cleanProps.widthPx ?? cleanLocal.widthPx ?? DEFAULT_RESOLVED_PREFS.widthPx);

    return {
      density: cleanProps.density ?? cleanLocal.density ?? DEFAULT_RESOLVED_PREFS.density,
      sortBy: cleanProps.sortBy ?? cleanLocal.sortBy ?? DEFAULT_RESOLVED_PREFS.sortBy,
      widthPx,
      collapsedCaptainIds:
        cleanProps.collapsedCaptainIds ??
        cleanLocal.collapsedCaptainIds ??
        DEFAULT_RESOLVED_PREFS.collapsedCaptainIds,
      archivedOpen:
        cleanProps.archivedOpen ?? cleanLocal.archivedOpen ?? DEFAULT_RESOLVED_PREFS.archivedOpen,
    };
  }, [propsPrefs, localPrefs, pendingWidthPx]);

  useEffect(() => {
    if (pendingWidthPx === null) return;
    if (
      typeof propsPrefs?.widthPx === 'number' &&
      Math.round(propsPrefs.widthPx) === pendingWidthPx
    ) {
      setPendingWidthPx(null);
      return;
    }
    const timer = window.setTimeout(() => setPendingWidthPx(null), 900);
    return () => window.clearTimeout(timer);
  }, [pendingWidthPx, propsPrefs?.widthPx]);

  useEffect(() => {
    setOptimisticOrderIds(null);
  }, [captains]);

  const updatePrefs = useCallback(
    (patch: Partial<SidebarViewPrefs>) => {
      setLocalPrefs((prev) => {
        const next: SidebarViewPrefs = { ...prev, ...patch };
        saveLocalSidebarPrefs(next);
        return next;
      });
      onPrefsChange?.(patch);
    },
    [onPrefsChange],
  );

  const effectiveWidth = dragWidthPx !== null ? dragWidthPx : resolvedPrefs.widthPx;

  const updateScrollFades = useCallback(() => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const top = el.scrollTop > 4;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 4;
    setScrollFadeState((prev) =>
      prev.top === top && prev.bottom === bottom ? prev : { top, bottom },
    );
  }, []);

  useEffect(() => {
    const el = scrollAreaRef.current;
    if (!el) return;
    updateScrollFades();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => updateScrollFades());
    ro.observe(el);
    return () => ro.disconnect();
  }, [updateScrollFades, captains.length, jams.length, folders.length, resolvedPrefs.archivedOpen]);

  const showFeedback = useCallback(
    (kind: 'error' | 'info', message: string) => {
      if (kind === 'error') {
        toast.error(message);
      } else {
        toast.info(message);
      }
    },
    [toast],
  );

  useEffect(() => {
    if (!menuState) return;
    const raf = window.requestAnimationFrame(() => {
      const first = menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)');
      first?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [menuState]);

  useEffect(() => {
    if (!optionsMenu) return;
    const raf = window.requestAnimationFrame(() => {
      const first = optionsMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      first?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [optionsMenu?.anchor, optionsMenu?.submenu]);

  useEffect(() => {
    if (!userMenu) return;
    const raf = window.requestAnimationFrame(() => {
      const first = userMenuRef.current?.querySelector<HTMLButtonElement>(
        '[role="menuitem"]:not(:disabled)',
      );
      first?.focus();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [userMenu?.submenu]);

  useEffect(() => {
    if (!menuState && !confirmDeleteSettledId && !optionsMenu && !userMenu) return;
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuState && menuRef.current && !menuRef.current.contains(target)) {
        setMenuState(null);
        setConfirmDeleteId(null);
      }
      if (
        optionsMenu &&
        optionsMenuRef.current &&
        !optionsMenuRef.current.contains(target) &&
        !captainsOptionsBtnRef.current?.contains(target) &&
        !sessionsOptionsBtnRef.current?.contains(target)
      ) {
        setOptionsMenu(null);
      }
      if (
        userMenu &&
        userMenuRef.current &&
        !userMenuRef.current.contains(target) &&
        !userBtnRef.current?.contains(target)
      ) {
        setUserMenu(null);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      const activeMenuContainer = menuState
        ? menuRef.current
        : optionsMenu
          ? optionsMenuRef.current
          : userMenu
            ? userMenuRef.current
            : null;
      if (
        activeMenuContainer &&
        (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')
      ) {
        const items = Array.from(
          activeMenuContainer.querySelectorAll<HTMLButtonElement>(
            '[role="menuitem"]:not(:disabled)',
          ),
        );
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const idx = items.indexOf(document.activeElement as HTMLButtonElement);
        let nextIdx = 0;
        if (e.key === 'ArrowDown') {
          nextIdx = idx < 0 ? 0 : (idx + 1) % items.length;
        } else if (e.key === 'ArrowUp') {
          nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
        } else if (e.key === 'End') {
          nextIdx = items.length - 1;
        }
        items[nextIdx]?.focus();
      }
    };
    const unregisterEscape = registerEscapeHandler(() => {
      const hadMenu = Boolean(menuState);
      const hadOptions = Boolean(optionsMenu);
      const hadUser = Boolean(userMenu);
      setMenuState(null);
      setConfirmDeleteId(null);
      setConfirmDeleteSettledId(null);
      setOptionsMenu(null);
      setUserMenu(null);
      if (hadMenu) {
        menuTriggerRef.current?.focus();
      } else if (hadOptions) {
        (optionsMenu?.anchor === 'sessions'
          ? sessionsOptionsBtnRef.current
          : captainsOptionsBtnRef.current)?.focus();
      } else if (hadUser) {
        userBtnRef.current?.focus();
      }
      return true;
    });
    const handleResize = () => {
      setMenuState(null);
      setConfirmDeleteId(null);
      setOptionsMenu(null);
      setUserMenu(null);
    };
    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('resize', handleResize);
    return () => {
      unregisterEscape();
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('resize', handleResize);
    };
  }, [menuState, confirmDeleteSettledId, optionsMenu, userMenu]);

  // Right-edge resize drag handling
  const handleResizePointerDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const startX = e.clientX;
      const startWidth = effectiveWidth;
      let latestWidth = startWidth;

      setDragWidthPx(startWidth);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onMouseMove = (moveEv: MouseEvent) => {
        const delta = moveEv.clientX - startX;
        latestWidth = clampSidebarWidth(startWidth + delta);
        setDragWidthPx(latestWidth);
      };

      const finish = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', finish);
        window.removeEventListener('blur', finish);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setDragWidthPx(null);
        if (latestWidth !== resolvedPrefs.widthPx) {
          setPendingWidthPx(latestWidth);
          updatePrefs({ widthPx: latestWidth });
        }
      };

      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', finish);
      window.addEventListener('blur', finish);
    },
    [effectiveWidth, resolvedPrefs.widthPx, updatePrefs],
  );

  const handleResizeDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      e.stopPropagation();
      setDragWidthPx(null);
      setPendingWidthPx(DEFAULT_SIDEBAR_WIDTH);
      updatePrefs({ widthPx: DEFAULT_SIDEBAR_WIDTH });
    },
    [updatePrefs],
  );

  // Core Memoized Maps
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
      arr.sort((a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt));
    }
    return map;
  }, [jams]);

  const { activeCaptains, archivedCaptains } = useMemo(() => {
    const active: CaptainMeta[] = [];
    const archived: CaptainMeta[] = [];
    for (const cap of captains) {
      const jam = jamsById.get(cap.jamId);
      const isArchived =
        Boolean(cap.archived) || (jam ? jam.status === 'archived' || Boolean(jam.settledAt) : false);
      if (isArchived) {
        archived.push(cap);
      } else if (jam) {
        active.push(cap);
      }
    }
    archived.sort((a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt));
    return { activeCaptains: active, archivedCaptains: archived };
  }, [captains, jamsById]);

  const captainModels = useMemo<CaptainViewModel[]>(() => {
    const list: CaptainViewModel[] = [];
    activeCaptains.forEach((cap, originalIndex) => {
      const capJam = jamsById.get(cap.jamId);
      if (!capJam) return;
      const card = cardsByJamId.get(cap.jamId);
      const crewList = activeCrewByCaptainId.get(cap.jamId) ?? [];
      const capAsksCount = cap.paused ? 0 : liveAsksByCaptainId.get(cap.jamId) ?? 0;
      const isOwnWorking = !cap.paused && capJam.status === 'working';
      const workingCrewCount = cap.paused
        ? 0
        : crewList.filter((c) => c.status === 'working').length;
      const isAnyWorking = isOwnWorking || workingCrewCount > 0;
      const hasLiveAsk =
        !cap.paused &&
        (capAsksCount > 0 || Boolean(card?.needsYou) || Boolean(card?.crewNeedsYou));
      const hasUnread =
        !cap.paused &&
        Boolean(capJam.unread || card?.unread || crewList.some((c) => c.unread));
      const hasAttention =
        !cap.paused && Boolean(capAsksCount > 0 || card?.needsYou || capJam.unread);
      const visual = resolveThreadVisualStatus({
        status: capJam.status,
        paused: cap.paused,
        hasWorkingCrew: workingCrewCount > 0,
        needsYou: capAsksCount > 0 || Boolean(card?.needsYou),
        unread: Boolean(capJam.unread),
      });

      const statusRank = hasLiveAsk
        ? 0
        : cap.paused
          ? 4
          : isAnyWorking
            ? 1
            : hasUnread
              ? 2
              : 3;

      const rawWsPath = cap.defaultWorkspacePath || capJam.workspacePath;
      const boundRepoLabel = realRepoShortLabel(rawWsPath, cap.driveDir);

      const summaryPreview = stripMarkdownForPreview(capJam.lastSummary || '', 72);
      const descPreview = stripMarkdownForPreview(cap.description || '', 72);
      const subText =
        summaryPreview || descPreview || boundRepoLabel || capJam.title || '';

      let latestActivityMs = Math.max(
        safeTimestampMs(capJam.updatedAt),
        safeTimestampMs(cap.updatedAt),
      );
      for (const c of crewList) {
        const cMs = safeTimestampMs(c.updatedAt);
        if (cMs > latestActivityMs) latestActivityMs = cMs;
      }

      list.push({
        cap,
        capJam,
        card,
        crewList,
        originalIndex,
        capAsksCount,
        workingCrewCount,
        isOwnWorking,
        isAnyWorking,
        hasLiveAsk,
        hasUnread,
        hasAttention,
        visual,
        statusRank,
        boundRepoLabel,
        subText,
        latestActivityMs,
      });
    });
    return list;
  }, [activeCaptains, jamsById, cardsByJamId, activeCrewByCaptainId, liveAsksByCaptainId]);

  const optimisticIndexMap = useMemo(() => {
    if (!optimisticOrderIds) return null;
    return new Map(optimisticOrderIds.map((id, idx) => [id, idx]));
  }, [optimisticOrderIds]);

  const compareManual = useCallback(
    (a: CaptainViewModel, b: CaptainViewModel): number => {
      if (optimisticIndexMap) {
        const aOpt = optimisticIndexMap.get(a.cap.jamId);
        const bOpt = optimisticIndexMap.get(b.cap.jamId);
        if (aOpt !== undefined && bOpt !== undefined && aOpt !== bOpt) {
          return aOpt - bOpt;
        }
      }
      const aOrd = typeof a.cap.sortOrder === 'number' ? a.cap.sortOrder : 0;
      const bOrd = typeof b.cap.sortOrder === 'number' ? b.cap.sortOrder : 0;
      if (aOrd > 0 && bOrd > 0 && aOrd !== bOrd) return aOrd - bOrd;
      if (aOrd > 0 && bOrd <= 0) return -1;
      if (bOrd > 0 && aOrd <= 0) return 1;
      return a.originalIndex - b.originalIndex;
    },
    [optimisticIndexMap],
  );

  const sortedModels = useMemo(() => {
    const arr = [...captainModels];
    const sortBy = resolvedPrefs.sortBy;
    arr.sort((a, b) => {
      if (sortBy === 'recent') {
        if (b.latestActivityMs !== a.latestActivityMs) {
          return b.latestActivityMs - a.latestActivityMs;
        }
        return compareManual(a, b);
      }

      if (sortBy === 'status') {
        if (a.statusRank !== b.statusRank) {
          return a.statusRank - b.statusRank;
        }
        if (b.latestActivityMs !== a.latestActivityMs) {
          return b.latestActivityMs - a.latestActivityMs;
        }
        return compareManual(a, b);
      }

      if (sortBy === 'name') {
        const cmp = a.cap.alias.localeCompare(b.cap.alias, 'zh-Hans-CN', {
          sensitivity: 'base',
          numeric: true,
        });
        if (cmp !== 0) return cmp;
        return compareManual(a, b);
      }

      return compareManual(a, b);
    });
    return arr;
  }, [captainModels, resolvedPrefs.sortBy, compareManual]);

  const canReorderFull = resolvedPrefs.sortBy === 'manual';

  const collapsedCaptainSet = useMemo(
    () => new Set(resolvedPrefs.collapsedCaptainIds),
    [resolvedPrefs.collapsedCaptainIds],
  );

  const { folderGroups, ungroupedModels, folderIdByCaptainId } = useMemo(() => {
    const modelById = new Map(sortedModels.map((m) => [m.cap.jamId, m]));
    const assigned = new Set<CaptainId>();
    const mapByCap = new Map<CaptainId, string>();
    const builtFolders: Array<{ folder: SidebarFolder; items: CaptainViewModel[] }> = [];

    for (const folder of folders) {
      const items: CaptainViewModel[] = [];
      for (const cid of folder.captainIds) {
        if (assigned.has(cid)) continue;
        const m = modelById.get(cid);
        if (!m) continue;
        assigned.add(cid);
        mapByCap.set(cid, folder.id);
        items.push(m);
      }
      builtFolders.push({ folder, items });
    }

    const ungrouped = sortedModels.filter((m) => !assigned.has(m.cap.jamId));
    return { folderGroups: builtFolders, ungroupedModels: ungrouped, folderIdByCaptainId: mapByCap };
  }, [sortedModels, folders]);

  const activeSessions = useMemo(
    () =>
      jams
        .filter((j) => j.role === 'session' && j.status !== 'archived' && !Boolean(j.settledAt))
        .sort((a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt)),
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
            safeTimestampMs(b.settledAt || b.updatedAt) -
            safeTimestampMs(a.settledAt || a.updatedAt),
        ),
    [jams],
  );

  const totalArchivedCount = archivedCaptains.length + settledItems.length;

  // -------------------------------------------------------------------------
  // Actions & Handlers
  // -------------------------------------------------------------------------

  const openMenu = useCallback(
    (
      e: React.MouseEvent,
      kind: 'captain' | 'crew' | 'session',
      jamId: JamId,
      captainId?: CaptainId,
    ) => {
      e.stopPropagation();
      setOptionsMenu(null);
      setUserMenu(null);
      menuTriggerRef.current = e.currentTarget as HTMLElement;
      const rect = menuTriggerRef.current.getBoundingClientRect();
      const menuWidth = 196;
      const menuHeight = kind === 'captain' ? 304 : kind === 'session' ? 172 : 176;
      const preferredLeft =
        e.type === 'contextmenu' && e.clientX > 0
          ? e.clientX
          : rect.right - menuWidth < 8
            ? rect.right + 6
            : rect.right - menuWidth;
      const preferredTop =
        e.type === 'contextmenu' && e.clientY > 0
          ? e.clientY
          : rect.bottom + 4;
      const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - menuWidth - 8));
      const top =
        preferredTop + menuHeight > window.innerHeight
          ? Math.max(8, (e.type === 'contextmenu' ? preferredTop : rect.top) - menuHeight - 4)
          : preferredTop;
      setConfirmDeleteId(null);
      setMenuState((prev) =>
        prev?.jamId === jamId ? null : { kind, jamId, captainId, top, left },
      );
    },
    [],
  );

  const handleToggleCollapseCaptain = useCallback(
    (captainId: CaptainId) => {
      const cur = resolvedPrefs.collapsedCaptainIds;
      const exists = cur.includes(captainId);
      const next = exists ? cur.filter((id) => id !== captainId) : [...cur, captainId];
      updatePrefs({ collapsedCaptainIds: next });
    },
    [resolvedPrefs.collapsedCaptainIds, updatePrefs],
  );

  const handleToggleExpandCrewMore = useCallback((captainId: CaptainId) => {
    setExpandedCrewCaps((prev) => ({
      ...prev,
      [captainId]: !prev[captainId],
    }));
  }, []);

  const persistReorderIds = useCallback(
    async (orderedIds: CaptainId[]) => {
      setOptimisticOrderIds(orderedIds);
      try {
        await bridge.reorderCaptains(orderedIds);
      } catch (err) {
        setOptimisticOrderIds(null);
        showFeedback(
          'error',
          `保存船长排序失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
    [showFeedback],
  );

  const handleDragStartCaptain = useCallback(
    (e: React.DragEvent, captainId: CaptainId) => {
      draggingCaptainRef.current = captainId;
      setDraggingCaptainId(captainId);
      // Intentionally do NOT set 'text/plain' so CaptainWorkspace tab dropzone ignores captain drag
      e.dataTransfer.setData(CAPTAIN_DRAG_MIME, captainId);
      e.dataTransfer.effectAllowed = 'move';
    },
    [],
  );

  const handleDragOverCaptain = useCallback(
    (e: React.DragEvent, targetCaptainId: CaptainId) => {
      if (!canReorderFull) return;
      const draggedId = draggingCaptainRef.current;
      if (!draggedId || draggedId === targetCaptainId) return;
      if (!e.dataTransfer.types.includes(CAPTAIN_DRAG_MIME) && !draggingCaptainRef.current) return;

      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';

      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const position: DropPosition = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';

      setDropTarget((prev) =>
        prev && prev.captainId === targetCaptainId && prev.position === position
          ? prev
          : { captainId: targetCaptainId, position },
      );
    },
    [canReorderFull],
  );

  const handleDragLeaveCaptain = useCallback((targetCaptainId: CaptainId) => {
    setDropTarget((prev) => (prev?.captainId === targetCaptainId ? null : prev));
  }, []);

  const handleDropCaptain = useCallback(
    (e: React.DragEvent, targetCaptainId: CaptainId) => {
      const draggedId =
        e.dataTransfer.getData(CAPTAIN_DRAG_MIME) || draggingCaptainRef.current;
      setDropTarget(null);
      draggingCaptainRef.current = null;
      setDraggingCaptainId(null);

      if (!canReorderFull || !draggedId || draggedId === targetCaptainId) return;
      e.preventDefault();

      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const position: DropPosition = e.clientY < rect.top + rect.height / 2 ? 'before' : 'after';

      const orderedIds = computeFlatReorderIds(
        sortedModels,
        archivedCaptains,
        draggedId,
        targetCaptainId,
        position,
      );
      if (orderedIds) {
        void persistReorderIds(orderedIds);
      }
    },
    [canReorderFull, sortedModels, archivedCaptains, persistReorderIds],
  );

  const handleDragEndCaptain = useCallback(() => {
    draggingCaptainRef.current = null;
    setDraggingCaptainId(null);
    setDropTarget(null);
  }, []);

  const handleKeyDownCaptain = useCallback(
    (e: React.KeyboardEvent, captainId: CaptainId) => {
      if (!e.altKey) return;
      const isPrev = e.key === 'ArrowUp';
      const isNext = e.key === 'ArrowDown';
      if (!isPrev && !isNext) return;

      e.preventDefault();
      e.stopPropagation();

      if (!canReorderFull) {
        showFeedback('info', '请切换为「手动排序」后再调整船长顺序');
        return;
      }

      const orderedIds = computeKeyboardReorderIds(
        sortedModels,
        archivedCaptains,
        captainId,
        isPrev ? -1 : 1,
      );
      if (orderedIds) {
        void persistReorderIds(orderedIds);
      }
    },
    [canReorderFull, sortedModels, archivedCaptains, persistReorderIds, showFeedback],
  );

  const startRenameCaptain = useCallback((cap: CaptainMeta) => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setEditingSessionId(null);
    setEditingCaptainId(cap.jamId);
    setEditingTitle(cap.alias);
  }, []);

  const commitRenameCaptain = useCallback(async () => {
    if (!editingCaptainId) return;
    const targetId = editingCaptainId;
    const trimmed = Array.from(editingTitle.trim()).slice(0, CAPTAIN_ALIAS_MAX_LEN).join('');
    const existing = captainsById.get(targetId);
    setEditingCaptainId(null);
    if (!trimmed || !existing || trimmed === existing.alias) return;
    try {
      await bridge.updateCaptain({ captainId: targetId, alias: trimmed });
      showFeedback('info', `已重命名为「${trimmed}」`);
    } catch (err) {
      showFeedback('error', `重命名船长失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }, [editingCaptainId, editingTitle, captainsById, showFeedback]);

  const handleCommitRenameCaptain = useCallback(() => {
    void commitRenameCaptain();
  }, [commitRenameCaptain]);

  const cancelRenameCaptain = useCallback(() => {
    setEditingCaptainId(null);
  }, []);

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
    const trimmed = Array.from(editingSessionTitle.trim()).slice(0, SESSION_TITLE_MAX_LEN).join('');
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

  const handleToggleArchiveCaptain = async (cap: CaptainMeta) => {
    setMenuState(null);
    setConfirmDeleteSettledId(null);
    setBusyId(cap.jamId);
    const nextArchived = !cap.archived;
    try {
      await bridge.updateCaptain({ captainId: cap.jamId, archived: nextArchived });
      showFeedback('info', nextArchived ? `已归档船长 ${cap.alias}` : `已恢复船长 ${cap.alias}`);
      if (!nextArchived) {
        onSelectCaptain(cap.jamId);
      }
    } catch (err) {
      showFeedback(
        'error',
        `${nextArchived ? '归档' : '恢复'}船长失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleArchiveSession = async (session: Jam, mode: 'archive' | 'settle' = 'archive') => {
    setMenuState(null);
    setConfirmDeleteId(null);
    setBusyId(session.id);
    try {
      await bridge.archiveSession(session.id);
      showFeedback(
        'info',
        `${mode === 'settle' ? '已落定' : '已归档'}会话 ${session.title || session.code}`,
      );
    } catch (err) {
      showFeedback(
        'error',
        `${mode === 'settle' ? '落定' : '归档'}会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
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
    setConfirmDeleteSettledId(null);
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

  const isCompactList = resolvedPrefs.density === 'compact';

  const handleToggleOptionsMenu = useCallback(
    (anchor: 'captains' | 'sessions', e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      setMenuState(null);
      setConfirmDeleteId(null);
      setUserMenu(null);
      if (optionsMenu?.anchor === anchor) {
        setOptionsMenu(null);
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const popWidth = 240;
      const popMaxHeight = 260;
      const left = Math.max(8, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 8));
      const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - popMaxHeight));
      setOptionsMenu({ anchor, top, left, submenu: 'root' });
    },
    [optionsMenu?.anchor],
  );

  const handleToggleUserMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      setMenuState(null);
      setConfirmDeleteId(null);
      setOptionsMenu(null);
      if (userMenu) {
        setUserMenu(null);
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const popWidth = 224;
      const estHeight = 292;
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - popWidth - 8));
      const top = Math.max(8, rect.top - estHeight - 8);
      setUserMenu({ top, left, submenu: 'root' });
    },
    [userMenu],
  );

  const handleCreateFolderCommit = () => {
    const clean = creatingFolderName?.trim() ?? '';
    setCreatingFolderName(null);
    if (!clean) return;
    const newFolder: SidebarFolder = {
      id: `folder-${Date.now().toString(36)}`,
      name: clean,
      captainIds: [],
      collapsed: false,
    };
    updateFolders((prev) => [newFolder, ...prev]);
  };

  const handleCommitRenameFolder = () => {
    if (!editingFolderId) return;
    const clean = editingFolderName.trim();
    const targetId = editingFolderId;
    setEditingFolderId(null);
    if (!clean) return;
    updateFolders((prev) =>
      prev.map((f) => (f.id === targetId ? { ...f, name: clean } : f)),
    );
  };

  const handleAssignCaptainFolder = (captainId: CaptainId, targetFolderId: string | null) => {
    setMenuState(null);
    updateFolders((prev) =>
      prev.map((f) => {
        const filtered = f.captainIds.filter((id) => id !== captainId);
        if (targetFolderId && f.id === targetFolderId) {
          return { ...f, captainIds: [...filtered, captainId], collapsed: false };
        }
        return { ...f, captainIds: filtered };
      }),
    );
  };

  const handleLogoutAcp = async () => {
    setUserMenu(null);
    try {
      await bridge.logoutAcp();
      showFeedback('info', '已退出当前 ACP 登录会话');
    } catch (err) {
      showFeedback('error', `退出登录失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleSidebarNavAction = (nav: SidebarNavKey) => {
    if (nav === 'sessions') {
      if (onSelectSidebarNav) {
        onSelectSidebarNav('sessions');
      } else if (onGoHome) {
        onGoHome();
      } else {
        onCreateSession();
      }
      return;
    }
    if (nav === 'issues') {
      if (onSelectSidebarNav) {
        onSelectSidebarNav('issues');
      } else {
        onSelectNeedsYou();
      }
      return;
    }
    if (onSelectSidebarNav) {
      onSelectSidebarNav(nav);
      return;
    }
    const labels: Record<Exclude<SidebarNavKey, 'sessions' | 'issues'>, string> = {
      prs: '拉取请求',
      automations: '自动化',
      explore: '探索',
      drive: '云盘',
    };
    showFeedback('info', `${labels[nav]}面板即将打开`);
  };

  const renderContextMenu = () => {
    if (!menuState || typeof document === 'undefined') return null;
    const assignedFolderId = menuCaptain ? folderIdByCaptainId.get(menuCaptain.jamId) : undefined;
    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        aria-label={
          menuState.kind === 'captain'
            ? '船长操作菜单'
            : menuState.kind === 'crew'
              ? '船员操作菜单'
              : '会话操作菜单'
        }
        className="popover-menu sidebar-context-menu"
        style={{
          position: 'fixed',
          top: menuState.top,
          left: menuState.left,
          right: 'auto',
          minWidth: 196,
          zIndex: 'var(--z-popover)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {menuState.kind === 'captain' && menuCaptain && (
          <>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => {
                setMenuState(null);
                if (onEditCaptain) {
                  onEditCaptain(menuCaptain);
                } else {
                  startRenameCaptain(menuCaptain);
                }
              }}
            >
              <IconEdit size={14} />
              <span>编辑资料与头像</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => startRenameCaptain(menuCaptain)}
            >
              <IconEdit size={14} />
              <span>快速重命名</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => {
                setMenuState(null);
                onOpenDispatchCrew(menuCaptain.jamId);
              }}
            >
              <IconPlus size={14} />
              <span>手动派发船员</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => void handleResetContext(menuCaptain.jamId)}
            >
              <IconRefresh size={14} />
              <span>清空对话上下文</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => void handleTogglePause(menuCaptain)}
            >
              {menuCaptain.paused ? <IconPlay size={14} /> : <IconPause size={14} />}
              <span>{menuCaptain.paused ? '恢复船长' : '暂停船长'}</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => void handleToggleArchiveCaptain(menuCaptain)}
            >
              <IconArchive size={14} />
              <span>{menuCaptain.archived ? '取消归档' : '归档船长'}</span>
            </button>
            {folders.length > 0 && (
              <>
                <div role="separator" className="popover-divider" />
                {assignedFolderId && (
                  <button
                    type="button"
                    role="menuitem"
                    className="popover-menu-item"
                    onClick={() => handleAssignCaptainFolder(menuCaptain.jamId, null)}
                  >
                    <IconFolder size={14} />
                    <span>移出当前文件夹</span>
                  </button>
                )}
                {folders
                  .filter((f) => f.id !== assignedFolderId)
                  .slice(0, 4)
                  .map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      role="menuitem"
                      className="popover-menu-item"
                      onClick={() => handleAssignCaptainFolder(menuCaptain.jamId, f.id)}
                    >
                      <IconFolder size={14} />
                      <OverflowFadeText>移入「{f.name}」</OverflowFadeText>
                    </button>
                  ))}
              </>
            )}
            <div role="separator" className="popover-divider" />
            {confirmDeleteId === menuCaptain.jamId ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
                <button
                  type="button"
                  role="menuitem"
                  className="btn sm danger"
                  style={{ flex: 1, height: 26 }}
                  onClick={() => void handleDeleteCaptain(menuCaptain.jamId)}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  role="menuitem"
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
                role="menuitem"
                className="popover-menu-item danger"
                onClick={() => setConfirmDeleteId(menuCaptain.jamId)}
              >
                <IconTrash size={14} />
                <span>删除船长</span>
              </button>
            )}
          </>
        )}

        {menuState.kind === 'crew' && menuCrew && menuState.captainId && (
          <>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => {
                const capId = menuState.captainId;
                setMenuState(null);
                if (capId) onSelectCrew(capId, menuCrew.id, false);
              }}
            >
              <IconBranch size={14} />
              <span>围观船员对话</span>
            </button>
            {menuCrew.worktreeId && (
              <button
                type="button"
                role="menuitem"
                className="popover-menu-item"
                onClick={() => {
                  const capId = menuState.captainId;
                  setMenuState(null);
                  if (capId) onSelectCrew(capId, menuCrew.id, true);
                }}
              >
                <IconBranch size={14} />
                <span>查看代码变更</span>
              </button>
            )}
            {menuCrew.taskId && onSelectTask && (
              <button
                type="button"
                role="menuitem"
                className="popover-menu-item"
                onClick={() => {
                  const capId = menuState.captainId;
                  const tId = menuCrew.taskId;
                  setMenuState(null);
                  if (capId && tId) onSelectTask(capId, tId);
                }}
              >
                <IconCheck size={14} />
                <span>查看关联任务</span>
              </button>
            )}
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => {
                setMenuState(null);
                onRequestArchiveCrew(menuCrew);
              }}
            >
              <IconArchive size={14} />
              <span>归档船员</span>
            </button>
            <div role="separator" className="popover-divider" />
            {confirmDeleteId === menuCrew.id ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
                <button
                  type="button"
                  role="menuitem"
                  className="btn sm danger"
                  style={{ flex: 1, height: 26 }}
                  onClick={() => void handleDeleteCrew(menuCrew.id)}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  role="menuitem"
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
                role="menuitem"
                className="popover-menu-item danger"
                onClick={() => setConfirmDeleteId(menuCrew.id)}
              >
                <IconTrash size={14} />
                <span>删除船员</span>
              </button>
            )}
          </>
        )}

        {menuState.kind === 'session' && menuSession && (
          <>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => {
                setMenuState(null);
                onPromoteSession(menuSession);
              }}
            >
              <IconHelm size={14} />
              <span>升级为船长</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => startRenameSession(menuSession)}
            >
              <IconEdit size={14} />
              <span>重命名</span>
            </button>
            <button
              type="button"
              role="menuitem"
              className="popover-menu-item"
              onClick={() => void handleArchiveSession(menuSession, 'archive')}
            >
              <IconArchive size={14} />
              <span>归档</span>
            </button>
            <div role="separator" className="popover-divider" />
            {confirmDeleteId === menuSession.id ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
                <button
                  type="button"
                  role="menuitem"
                  className="btn sm danger"
                  style={{ flex: 1, height: 26 }}
                  onClick={() => void handleDeleteSession(menuSession.id)}
                >
                  确认删除
                </button>
                <button
                  type="button"
                  role="menuitem"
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
                role="menuitem"
                className="popover-menu-item danger"
                onClick={() => setConfirmDeleteId(menuSession.id)}
              >
                <IconTrash size={14} />
                <span>删除</span>
              </button>
            )}
          </>
        )}
      </div>,
      document.body,
    );
  };

  // -------------------------------------------------------------------------
  // Render Helpers (Flat Capy List + User Folders)
  // -------------------------------------------------------------------------

  const renderCaptainModelRow = (model: CaptainViewModel) => {
    const capId = model.cap.jamId;
    const isCaptainViewMode = viewMode === 'captain';
    const isSelected = isCaptainViewMode && activeJamId === capId;
    const isThisCaptainActive = isCaptainViewMode && activeCaptainId === capId;
    const selectedCrewId = isThisCaptainActive ? activeJamId : null;
    const splitCrewIdForCap = isThisCaptainActive ? (splitCrewJamId ?? null) : null;
    const openCrewMenuId =
      menuState?.kind === 'crew' && menuState.captainId === capId ? menuState.jamId : null;
    const busyCrewId =
      busyId && model.crewList.some((c) => c.id === busyId) ? busyId : null;

    return (
      <SidebarCaptainRow
        key={capId}
        model={model}
        density={resolvedPrefs.density}
        isSelected={isSelected}
        isEditing={editingCaptainId === capId}
        editingTitle={editingCaptainId === capId ? editingTitle : ''}
        isMenuOpen={menuState?.jamId === capId}
        isCrewCollapsed={collapsedCaptainSet.has(capId)}
        isCrewListExpanded={Boolean(expandedCrewCaps[capId])}
        selectedCrewId={selectedCrewId}
        splitCrewId={splitCrewIdForCap}
        openCrewMenuId={openCrewMenuId}
        busyCrewId={busyCrewId}
        liveAsksByJamId={liveAsksByJamId}
        canReorder={canReorderFull}
        isDragging={draggingCaptainId === capId}
        dropIndicator={dropTarget?.captainId === capId ? dropTarget.position : null}
        onSelectCaptain={onSelectCaptain}
        onToggleCollapseCaptain={handleToggleCollapseCaptain}
        onToggleExpandCrewMore={handleToggleExpandCrewMore}
        onOpenCaptainMenu={openMenu}
        onOpenCrewMenu={openMenu}
        onRequestArchiveCrew={onRequestArchiveCrew}
        onStartRename={startRenameCaptain}
        onEditingTitleChange={setEditingTitle}
        onCommitRename={handleCommitRenameCaptain}
        onCancelRename={cancelRenameCaptain}
        onSelectCrew={onSelectCrew}
        onDragStartCaptain={handleDragStartCaptain}
        onDragOverCaptain={handleDragOverCaptain}
        onDragLeaveCaptain={handleDragLeaveCaptain}
        onDropCaptain={handleDropCaptain}
        onDragEndCaptain={handleDragEndCaptain}
        onKeyDownCaptain={handleKeyDownCaptain}
      />
    );
  };

  const localHostLabel = bridge.getState()?.remoteStatus?.hostName?.trim() || 'Local';

  const renderSessionsAndArchived = () => (
    <>
      <div
        className="capy-sidebar-section-head capy-sidebar-section-sessions"
        style={{ marginTop: 12 }}
      >
        <span>会话</span>
        <div className="capy-sidebar-section-actions">
          <button
            type="button"
            className="capy-sidebar-icon-btn"
            title={`新建独立会话 (${formatShortcutCombo('O', { ctrlOrMeta: true, shift: true })})`}
            aria-label="新建独立会话"
            onClick={onCreateSession}
          >
            <IconPlus size={14} />
          </button>
          <button
            ref={sessionsOptionsBtnRef}
            type="button"
            className={`capy-sidebar-icon-btn ${optionsMenu?.anchor === 'sessions' ? 'active' : ''}`}
            aria-haspopup="menu"
            aria-expanded={optionsMenu?.anchor === 'sessions'}
            title="会话选项"
            aria-label="会话选项"
            onClick={(e) => handleToggleOptionsMenu('sessions', e)}
          >
            <IconMoreH size={14} />
          </button>
        </div>
      </div>

      {activeSessions.length > 0 && (
        <div className="capy-session-list">
          {activeSessions.map((session) => {
            const sessionSelected =
              viewMode === 'session' &&
              (activeSessionId === session.id || activeJamId === session.id);
            const sessionAsks = liveAsksByJamId.get(session.id) ?? 0;
            const sessionVisual = resolveThreadVisualStatus({
              status: session.status,
              needsYou: sessionAsks > 0 || session.finalState === 'pending_user',
              unread: Boolean(session.unread),
            });
            const sessionMenuOpen = menuState?.jamId === session.id;
            const isEditingSession = editingSessionId === session.id;
            const sessionWorkspaceName = session.workspacePath?.trim()
              ? pathBasename(session.workspacePath)
              : '';
            const wsDisplayName = sessionWorkspaceName || 'Home';
            const monogram = resolveWorkspaceMonogram(wsDisplayName);
            const isRemote = session.executionTarget === 'remote_ssh';
            const sessionStatusNode = renderMutuallyExclusiveStatus({
              asksCount: sessionAsks,
              visual: sessionVisual,
            });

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
                className={`capy-session-row has-workspace ${sessionSelected ? 'selected' : ''} ${sessionMenuOpen ? 'menu-open' : ''}`}
                onClick={() => onSelectSession(session.id)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openMenu(e, 'session', session.id);
                }}
                title={`${session.title || session.code || '新会话'} · ${session.workspacePath?.trim() || 'Home'}`}
              >
                <div className="capy-session-main-line">
                  {isEditingSession ? (
                    <InlineRenameInput
                      value={editingSessionTitle}
                      maxLength={SESSION_TITLE_MAX_LEN}
                      onChange={setEditingSessionTitle}
                      onCommit={() => void commitRenameSession()}
                      onCancel={() => setEditingSessionId(null)}
                    />
                  ) : (
                    <OverflowFadeText
                      className={`capy-session-title capy-crew-title ${sessionVisual.emphasizeTitle ? 'is-unread' : ''}`}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        startRenameSession(session);
                      }}
                    >
                      {session.title || session.code || '新会话'}
                    </OverflowFadeText>
                  )}

                  <span className="capy-row-trailing">
                    {sessionStatusNode}
                    <span className="capy-row-time">{formatRelativeTime(session.updatedAt)}</span>
                  </span>

                  <div
                    className="capy-row-hover-actions is-session mask-fade-l"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="capy-row-hover-btn"
                      title="落定"
                      aria-label={`落定 ${session.title || session.code || '会话'}`}
                      disabled={busyId === session.id}
                      onClick={() => void handleArchiveSession(session, 'settle')}
                    >
                      <IconCheck size={14} />
                    </button>
                    <button
                      type="button"
                      className="capy-row-hover-btn"
                      title="归档会话"
                      aria-label={`归档 ${session.title || session.code || '会话'}`}
                      disabled={busyId === session.id}
                      onClick={() => void handleArchiveSession(session, 'archive')}
                    >
                      <IconArchive size={14} />
                    </button>
                    <button
                      type="button"
                      className={`capy-row-hover-btn ${sessionMenuOpen ? 'open' : ''}`}
                      title="更多操作"
                      aria-label={`更多操作 ${session.title || session.code}`}
                      disabled={busyId === session.id}
                      onClick={(e) => openMenu(e, 'session', session.id)}
                    >
                      <IconMoreH size={14} />
                    </button>
                  </div>
                </div>

                <div className="capy-session-meta-line">
                  <span className={`capy-session-monogram ${monogram.tone}`} aria-hidden="true">
                    {monogram.code}
                  </span>
                  <OverflowFadeText className="capy-session-ws-tag">{wsDisplayName}</OverflowFadeText>
                  <span
                    className="capy-session-host-tag"
                    title={isRemote ? '云端节点' : localHostLabel}
                  >
                    {isRemote ? (
                      <IconCloud size={12} />
                    ) : (
                      <>
                        <IconLaptop size={12} />
                        <span>{localHostLabel}</span>
                      </>
                    )}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {totalArchivedCount > 0 && (
        <div className="capy-settled-section">
          <button
            type="button"
            className={`capy-settled-toggle ${resolvedPrefs.archivedOpen ? 'is-open' : ''}`}
            aria-expanded={resolvedPrefs.archivedOpen}
            onClick={() => updatePrefs({ archivedOpen: !resolvedPrefs.archivedOpen })}
          >
            <span>已落定</span>
            <span className="capy-settled-count">{totalArchivedCount}</span>
            <span className="capy-settled-chev" aria-hidden="true">
              {resolvedPrefs.archivedOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />}
            </span>
          </button>

          {resolvedPrefs.archivedOpen && (
            <div className="capy-settled-list">
              {archivedCaptains.map((cap) => {
                const isSel = viewMode === 'captain' && activeJamId === cap.jamId;
                const isConfirmingDel = confirmDeleteSettledId === cap.jamId;
                return (
                  <div
                    key={cap.jamId}
                    className={`capy-settled-row is-captain ${isSel ? 'selected' : ''}`}
                    title={`已归档船长 · ${cap.alias}`}
                    onClick={() => {
                      if (isConfirmingDel) return;
                      onSelectCaptain(cap.jamId);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openMenu(e, 'captain', cap.jamId, cap.jamId);
                    }}
                  >
                    <CaptainAvatar
                      avatar={cap.avatar}
                      name={cap.alias}
                      size={16}
                      accentColor={cap.accentColor}
                      flat
                    />
                    <OverflowFadeText className="capy-crew-title">{cap.alias}</OverflowFadeText>
                    {isConfirmingDel ? (
                      <div
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexShrink: 0 }}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="btn sm danger"
                          style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                          disabled={busyId === cap.jamId}
                          onClick={() => void handleDeleteCaptain(cap.jamId)}
                        >
                          确认
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          style={{ height: 20, padding: '0 6px', fontSize: 10.5 }}
                          disabled={busyId === cap.jamId}
                          onClick={() => setConfirmDeleteSettledId(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <div
                        className="capy-settled-actions"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <button
                          type="button"
                          className="capy-sidebar-icon-btn"
                          title="取消归档船长"
                          aria-label={`恢复船长 ${cap.alias}`}
                          disabled={busyId === cap.jamId}
                          onClick={() => void handleToggleArchiveCaptain(cap)}
                        >
                          <IconUndo size={11.5} />
                        </button>
                        <button
                          type="button"
                          className="capy-sidebar-icon-btn"
                          title="彻底删除船长"
                          aria-label={`删除船长 ${cap.alias}`}
                          disabled={busyId === cap.jamId}
                          onClick={() => setConfirmDeleteSettledId(cap.jamId)}
                        >
                          <IconTrash size={11.5} />
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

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
                    <OverflowFadeText className="capy-crew-title">
                      {item.title || item.code}
                    </OverflowFadeText>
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
                        className="capy-settled-actions"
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
                          <IconUndo size={12} />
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
                          <IconTrash size={12} />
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
    </>
  );

  const currentSortMeta = SORT_OPTIONS.find((o) => o.value === resolvedPrefs.sortBy) ?? SORT_OPTIONS[0];

  return (
    <aside
      className={`sidebar capy-sidebar ${isCompactList ? 'is-compact' : ''} ${dragWidthPx !== null ? 'is-resizing' : ''}`}
      style={{
        width: effectiveWidth,
        minWidth: effectiveWidth,
      }}
      aria-label="舰队导航侧栏"
    >
      {/* Scrollable Body with Capy Top Hairline + Scroll Fade Overlays */}
      <div className="capy-sidebar-scroll-wrap">
        <div
          className={`capy-sidebar-scroll-divider-top ${scrollFadeState.top ? 'is-visible' : ''}`}
          aria-hidden="true"
        />
        <div
          className={`capy-sidebar-scroll-fade-top ${scrollFadeState.top ? 'is-visible' : ''}`}
          aria-hidden="true"
        />
        <div
          ref={scrollAreaRef}
          className="capy-sidebar-scroll"
          onScroll={updateScrollFades}
        >
          <div className="capy-sidebar-section-head">
            <span>船长</span>
            <div className="capy-sidebar-section-actions">
              <button
                type="button"
                className="capy-sidebar-icon-btn"
                title={`新建船长 (${formatShortcutCombo('N', { ctrlOrMeta: true, alt: true })})`}
                aria-label="新建船长"
                onClick={onNewCaptain}
              >
                <IconPlus size={14} />
              </button>
              <button
                ref={captainsOptionsBtnRef}
                type="button"
                className={`capy-sidebar-icon-btn ${optionsMenu?.anchor === 'captains' ? 'active' : ''}`}
                aria-haspopup="menu"
                aria-expanded={optionsMenu?.anchor === 'captains'}
                title="船长选项"
                aria-label="船长选项"
                onClick={(e) => handleToggleOptionsMenu('captains', e)}
              >
                <IconMoreH size={14} />
              </button>
            </div>
          </div>

          {creatingFolderName !== null && (
            <div className="capy-sidebar-folder-create">
              <IconFolder size={13} />
              <input
                autoFocus
                type="text"
                className="sidebar-rename-input"
                value={creatingFolderName}
                placeholder="输入文件夹名称…"
                onChange={(e) => setCreatingFolderName(e.target.value)}
                onBlur={handleCreateFolderCommit}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCreateFolderCommit();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    setCreatingFolderName(null);
                  }
                }}
              />
            </div>
          )}

          {folderGroups.map(({ folder, items }) => (
            <div key={folder.id} className="capy-sidebar-folder-block">
              <div
                className={`capy-sidebar-folder-row ${folder.collapsed ? 'is-collapsed' : ''}`}
                onClick={() => {
                  if (editingFolderId === folder.id) return;
                  updateFolders((prev) =>
                    prev.map((f) =>
                      f.id === folder.id ? { ...f, collapsed: !f.collapsed } : f,
                    ),
                  );
                }}
              >
                <span className="capy-sidebar-folder-chev" aria-hidden="true">
                  {folder.collapsed ? <IconChevRight size={12} /> : <IconChevDown size={12} />}
                </span>
                <IconFolder size={13} />
                {editingFolderId === folder.id ? (
                  <InlineRenameInput
                    value={editingFolderName}
                    onChange={setEditingFolderName}
                    onCommit={handleCommitRenameFolder}
                    onCancel={() => setEditingFolderId(null)}
                  />
                ) : (
                  <OverflowFadeText
                    className="capy-sidebar-folder-name"
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      setEditingFolderId(folder.id);
                      setEditingFolderName(folder.name);
                    }}
                  >
                    {folder.name}
                  </OverflowFadeText>
                )}
                <span className="capy-sidebar-folder-count">{items.length}</span>
                <button
                  type="button"
                  className="capy-sidebar-folder-del"
                  title="删除文件夹"
                  aria-label={`删除文件夹 ${folder.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    updateFolders((prev) => prev.filter((f) => f.id !== folder.id));
                  }}
                >
                  <IconClose size={11} />
                </button>
              </div>
              {!folder.collapsed && items.map(renderCaptainModelRow)}
            </div>
          ))}

          {activeCaptains.length === 0 ? (
            <div
              className="sidebar-empty-hint"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}
            >
              <span>暂无活跃船长</span>
              <button type="button" className="btn sm" onClick={onNewCaptain}>
                新建船长
              </button>
            </div>
          ) : (
            ungroupedModels.map(renderCaptainModelRow)
          )}

          {renderSessionsAndArchived()}
        </div>
        <div
          className={`capy-sidebar-scroll-fade-bottom ${scrollFadeState.bottom ? 'is-visible' : ''}`}
          aria-hidden="true"
        />
      </div>

      {/* Bottom 49px Capy Sidebar Footer */}
      <footer className="capy-sidebar-footer" aria-label="导航与账户">
        <button
          ref={userBtnRef}
          type="button"
          className={`capy-sidebar-user-btn ${userMenu ? 'active' : ''}`}
          aria-haspopup="menu"
          aria-expanded={Boolean(userMenu)}
          aria-label="账户与设置菜单"
          title="账户与设置"
          onClick={handleToggleUserMenu}
        >
          <span className="capy-sidebar-user-avatar">
            <IconBrandBadge size={18} />
          </span>
        </button>

        <nav className="capy-sidebar-nav" aria-label="主区域">
          <button
            type="button"
            className={`capy-sidebar-nav-btn ${viewMode === 'new_session' || viewMode === 'captain' || viewMode === 'session' ? 'active' : ''}`}
            title="会话"
            aria-label="会话"
            onClick={() => handleSidebarNavAction('sessions')}
          >
            <IconOverview size={14} />
          </button>
          <button
            type="button"
            className={`capy-sidebar-nav-btn ${viewMode === 'needs_you' ? 'active' : ''}`}
            title={liveAsks.length > 0 ? `议题 (${liveAsks.length})` : '议题'}
            aria-label="议题"
            onClick={() => handleSidebarNavAction('issues')}
          >
            <IconInbox size={14} />
          </button>
          <button
            type="button"
            className="capy-sidebar-nav-btn"
            title="拉取请求"
            aria-label="拉取请求"
            onClick={() => handleSidebarNavAction('prs')}
          >
            <IconGitPullRequest size={14} />
          </button>
          <button
            type="button"
            className="capy-sidebar-nav-btn"
            title="自动化"
            aria-label="自动化"
            onClick={() => handleSidebarNavAction('automations')}
          >
            <IconAutomation size={14} />
          </button>
          <button
            type="button"
            className="capy-sidebar-nav-btn"
            title="探索"
            aria-label="探索"
            onClick={() => handleSidebarNavAction('explore')}
          >
            <IconCompass size={14} />
          </button>
          <button
            type="button"
            className="capy-sidebar-nav-btn"
            title="云盘"
            aria-label="云盘"
            onClick={() => handleSidebarNavAction('drive')}
          >
            <IconDrive size={14} />
          </button>
        </nav>
      </footer>

      {/* Right-Edge 16px Resize Handle */}
      <div
        className="sidebar-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整侧栏宽度（双击恢复默认宽度）"
        title="拖拽调整宽度（双击复位 240px）"
        onMouseDown={handleResizePointerDown}
        onDoubleClick={handleResizeDoubleClick}
      />

      {/* Capy 240px Section Options Menu */}
      {optionsMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={optionsMenuRef}
            role="menu"
            aria-label={optionsMenu.anchor === 'sessions' ? '会话选项' : '船长选项'}
            className="popover-menu capy-sidebar-menu-240"
            style={{
              position: 'fixed',
              top: optionsMenu.top,
              left: optionsMenu.left,
              right: 'auto',
              zIndex: 'var(--z-popover)',
            }}
          >
            {optionsMenu.submenu === 'root' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setOptionsMenu(null);
                    setCreatingFolderName('');
                  }}
                >
                  <IconFolderPlus size={14} />
                  <span>新建文件夹</span>
                </button>
                <div role="separator" className="popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setOptionsMenu((prev) => (prev ? { ...prev, submenu: 'sort' } : null))
                  }
                >
                  <IconSortLines size={14} />
                  <span style={{ flex: 1 }}>排序方式</span>
                  <span className="capy-menu-trailing-value">{currentSortMeta.short}</span>
                  <IconChevRight size={14} />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setOptionsMenu((prev) => (prev ? { ...prev, submenu: 'density' } : null))
                  }
                >
                  <IconEyeToggle visible={!isCompactList} size={14} />
                  <span style={{ flex: 1 }}>密度</span>
                  <span className="capy-menu-trailing-value">
                    {isCompactList ? '紧凑' : '详细'}
                  </span>
                  <IconChevRight size={14} />
                </button>
              </>
            )}

            {optionsMenu.submenu === 'sort' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setOptionsMenu((prev) => (prev ? { ...prev, submenu: 'root' } : null))
                  }
                >
                  <IconArrowLeft size={14} />
                  <span>排序方式</span>
                </button>
                <div role="separator" className="popover-divider" />
                {SORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitem"
                    className="popover-menu-item"
                    onClick={() => {
                      updatePrefs({ sortBy: opt.value });
                      setOptionsMenu(null);
                    }}
                  >
                    <span style={{ flex: 1 }}>{opt.label}</span>
                    {resolvedPrefs.sortBy === opt.value && <IconCheck size={14} />}
                  </button>
                ))}
              </>
            )}

            {optionsMenu.submenu === 'density' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setOptionsMenu((prev) => (prev ? { ...prev, submenu: 'root' } : null))
                  }
                >
                  <IconArrowLeft size={14} />
                  <span>密度</span>
                </button>
                <div role="separator" className="popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    updatePrefs({ density: 'comfortable' });
                    setOptionsMenu(null);
                  }}
                >
                  <span style={{ flex: 1 }}>详细</span>
                  {!isCompactList && <IconCheck size={14} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    updatePrefs({ density: 'compact' });
                    setOptionsMenu(null);
                  }}
                >
                  <span style={{ flex: 1 }}>紧凑</span>
                  {isCompactList && <IconCheck size={14} />}
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {/* Capy 224px Footer User Menu */}
      {userMenu &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={userMenuRef}
            role="menu"
            aria-label="用户菜单"
            className="popover-menu capy-user-menu"
            style={{
              position: 'fixed',
              top: userMenu.top,
              left: userMenu.left,
              right: 'auto',
              zIndex: 'var(--z-popover)',
            }}
          >
            {userMenu.submenu === 'root' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    (onGoHome ?? onOpenSettings)();
                  }}
                >
                  <span>完成设置</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    onOpenSettings();
                  }}
                >
                  <IconSettings size={14} />
                  <span style={{ flex: 1 }}>设置</span>
                  <span className="capy-menu-shortcut">{formatShortcutCombo(',', { ctrlOrMeta: true })}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    (onOpenUsage ?? onOpenSettings)();
                  }}
                >
                  <span>用量</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setUserMenu((prev) => (prev ? { ...prev, submenu: 'theme' } : null))
                  }
                >
                  <span style={{ flex: 1 }}>外观</span>
                  <span className="capy-menu-trailing-value">{themeLabel(themePreference)}</span>
                  <IconChevRight size={14} />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setUserMenu((prev) => (prev ? { ...prev, submenu: 'support' } : null))
                  }
                >
                  <span style={{ flex: 1 }}>支持</span>
                  <IconChevRight size={14} />
                </button>
                <div role="separator" className="popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    onOpenSettings();
                  }}
                >
                  <span style={{ flex: 1 }}>切换组织</span>
                  <IconChevRight size={14} />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item danger"
                  onClick={() => void handleLogoutAcp()}
                >
                  <span>退出登录</span>
                </button>
              </>
            )}

            {userMenu.submenu === 'theme' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setUserMenu((prev) => (prev ? { ...prev, submenu: 'root' } : null))
                  }
                >
                  <IconArrowLeft size={14} />
                  <span>外观</span>
                </button>
                <div role="separator" className="popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    onSetTheme('light');
                    setUserMenu(null);
                  }}
                >
                  <IconSun size={14} />
                  <span style={{ flex: 1 }}>浅色</span>
                  {themePreference === 'light' && <IconCheck size={14} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    onSetTheme('dark');
                    setUserMenu(null);
                  }}
                >
                  <IconMoon size={14} />
                  <span style={{ flex: 1 }}>深色</span>
                  {themePreference === 'dark' && <IconCheck size={14} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    onSetTheme('system');
                    setUserMenu(null);
                  }}
                >
                  <IconMonitor size={14} />
                  <span style={{ flex: 1 }}>跟随系统</span>
                  {themePreference === 'system' && <IconCheck size={14} />}
                </button>
              </>
            )}

            {userMenu.submenu === 'support' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() =>
                    setUserMenu((prev) => (prev ? { ...prev, submenu: 'root' } : null))
                  }
                >
                  <IconArrowLeft size={14} />
                  <span>支持</span>
                </button>
                <div role="separator" className="popover-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    onOpenCommandPalette();
                  }}
                >
                  <span style={{ flex: 1 }}>命令面板</span>
                  <span className="capy-menu-shortcut">{formatShortcut('K')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="popover-menu-item"
                  onClick={() => {
                    setUserMenu(null);
                    onOpenSettings();
                  }}
                >
                  <span>环境诊断与帮助</span>
                </button>
              </>
            )}
          </div>,
          document.body,
        )}

      {renderContextMenu()}
    </aside>
  );
};

export const Sidebar = React.memo(SidebarInner);
