import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CAPTAIN_ALIAS_MAX_LEN,
  findAvatarPreset,
  stripMarkdownForPreview,
  type CaptainGroupBy,
  type CaptainId,
  type CaptainMeta,
  type CaptainSortBy,
  type Jam,
  type JamId,
  type PendingAsk,
  type SidebarDensity,
  type SidebarViewMode as ProtocolSidebarViewMode,
  type SidebarViewPrefs,
  type ThemePreference,
  type ThreadCard,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { formatShortcut, isMacOS } from '../platform';
import {
  CaptainAvatar,
  DotMatrix3x3,
  formatRelativeTime,
  IconArchive,
  IconBranch,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconClose,
  IconEdit,
  IconFolder,
  IconHelm,
  IconInbox,
  IconMonitor,
  IconMoon,
  IconMoreH,
  IconPause,
  IconPin,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconSun,
  IconThread,
  IconTrash,
  IconUndo,
  LiveTimer,
  parseHexColor,
  type CaptainAvatarStatus,
  type IconProps,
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
  // Wave 3 optional props (backward-compatible with App.tsx)
  prefs?: SidebarViewPrefs;
  onPrefsChange?: (patch: Partial<SidebarViewPrefs>) => void;
  onEditCaptain?: (captain: CaptainMeta) => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onSelectTask?: (captainId: string, taskId: string) => void;
}

type StatusFilter = 'all' | 'working' | 'needs_you';
type CaptainStatusBucket = 'needs_you' | 'working' | 'unread' | 'idle' | 'paused';
type DropPosition = 'before' | 'after';

const CREW_COLLAPSE_LIMIT = 6;
const SIDEBAR_PREFS_STORAGE_KEY = 'agy-captain-sidebar-prefs-v1';
const SIDEBAR_WIDTH_MIN = 196;
const SIDEBAR_WIDTH_MAX = 380;
const DEFAULT_SIDEBAR_WIDTH = 244;
const CAPTAIN_DRAG_MIME = 'application/x-agy-sidebar-captain';

interface ResolvedSidebarPrefs {
  mode: ProtocolSidebarViewMode;
  density: SidebarDensity;
  sortBy: CaptainSortBy;
  groupBy: CaptainGroupBy;
  widthPx: number;
  collapsedCaptainIds: CaptainId[];
  archivedOpen: boolean;
}

const DEFAULT_RESOLVED_PREFS: ResolvedSidebarPrefs = {
  mode: 'list',
  density: 'comfortable',
  sortBy: 'manual',
  groupBy: 'none',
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

const GROUP_OPTIONS: Array<{ value: CaptainGroupBy; label: string; short: string }> = [
  { value: 'none', label: '不分组', short: '无' },
  { value: 'workspace', label: '按工作区', short: '工作区' },
  { value: 'status', label: '按状态', short: '状态' },
];

const STATUS_BUCKET_META: Record<
  CaptainStatusBucket,
  { rank: number; label: string; badgeText: string }
> = {
  needs_you: { rank: 0, label: '待你审批', badgeText: '待审批' },
  working: { rank: 1, label: '运行中', badgeText: '运行中' },
  unread: { rank: 2, label: '有未读', badgeText: '未读' },
  idle: { rank: 3, label: '空闲', badgeText: '待命' },
  paused: { rank: 4, label: '已暂停', badgeText: '已暂停' },
};

const STATUS_BUCKET_ORDER: CaptainStatusBucket[] = [
  'needs_you',
  'working',
  'unread',
  'idle',
  'paused',
];

// ---------------------------------------------------------------------------
// Local Sidebar View Icons (kept local to avoid editing Icons.tsx)
// ---------------------------------------------------------------------------

const IconViewList: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.9"
    strokeLinecap="round"
  >
    <circle cx="5" cy="7" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="5" cy="12" r="1.1" fill="currentColor" stroke="none" />
    <circle cx="5" cy="17" r="1.1" fill="currentColor" stroke="none" />
    <path d="M9 7H19M9 12H19M9 17H19" />
  </svg>
);

const IconViewGrid: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="4" y="4" width="6.8" height="6.8" rx="1.6" />
    <rect x="13.2" y="4" width="6.8" height="6.8" rx="1.6" />
    <rect x="4" y="13.2" width="6.8" height="6.8" rx="1.6" />
    <rect x="13.2" y="13.2" width="6.8" height="6.8" rx="1.6" />
  </svg>
);

const IconViewRail: React.FC<IconProps> = ({ size = 13, className }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <rect x="3.5" y="4" width="17" height="16" rx="2.5" />
    <path d="M8.5 4.5V19.5" />
    <circle cx="6" cy="8.5" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="6" cy="12" r="0.9" fill="currentColor" stroke="none" />
    <circle cx="6" cy="15.5" r="0.9" fill="currentColor" stroke="none" />
  </svg>
);

const IconSliders: React.FC<IconProps> = ({ size = 13.5, className }) => (
  <svg
    className={className}
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.85"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <line x1="4" y1="7" x2="20" y2="7" />
    <line x1="4" y1="12" x2="20" y2="12" />
    <line x1="4" y1="17" x2="20" y2="17" />
    <circle cx="9" cy="7" r="2" fill="var(--panel-bg)" />
    <circle cx="15" cy="12" r="2" fill="var(--panel-bg)" />
    <circle cx="10" cy="17" r="2" fill="var(--panel-bg)" />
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

function isValidMode(val: unknown): val is ProtocolSidebarViewMode {
  return val === 'list' || val === 'grid' || val === 'rail';
}

function isValidDensity(val: unknown): val is SidebarDensity {
  return val === 'comfortable' || val === 'compact';
}

function isValidSortBy(val: unknown): val is CaptainSortBy {
  return val === 'manual' || val === 'recent' || val === 'status' || val === 'name';
}

function isValidGroupBy(val: unknown): val is CaptainGroupBy {
  return val === 'none' || val === 'workspace' || val === 'status';
}

function loadLocalSidebarPrefs(): SidebarViewPrefs {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const out: SidebarViewPrefs = {};
    if (isValidMode(rec.mode)) out.mode = rec.mode;
    if (isValidDensity(rec.density)) out.density = rec.density;
    if (isValidSortBy(rec.sortBy)) out.sortBy = rec.sortBy;
    if (isValidGroupBy(rec.groupBy)) out.groupBy = rec.groupBy;
    if (typeof rec.widthPx === 'number' && Number.isFinite(rec.widthPx) && rec.widthPx > 0) {
      out.widthPx = clampSidebarWidth(rec.widthPx);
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
  } catch {
    return {};
  }
}

function saveLocalSidebarPrefs(prefs: SidebarViewPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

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

function safeTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function computeZoneReorderIds(
  orderedActive: CaptainViewModel[],
  archivedCaptains: CaptainMeta[],
  draggedId: CaptainId,
  targetId: CaptainId,
  position: DropPosition,
): CaptainId[] | null {
  if (draggedId === targetId) return null;
  const draggedItem = orderedActive.find((m) => m.cap.jamId === draggedId);
  const targetItem = orderedActive.find((m) => m.cap.jamId === targetId);
  if (!draggedItem || !targetItem) return null;

  const samePinZone = Boolean(draggedItem.cap.pinned) === Boolean(targetItem.cap.pinned);
  if (!samePinZone) return null;

  const isPinnedZone = Boolean(draggedItem.cap.pinned);
  const pinnedIds = orderedActive.filter((m) => Boolean(m.cap.pinned)).map((m) => m.cap.jamId);
  const normalIds = orderedActive.filter((m) => !m.cap.pinned).map((m) => m.cap.jamId);
  const zoneIds = isPinnedZone ? [...pinnedIds] : [...normalIds];

  const fromIdx = zoneIds.indexOf(draggedId);
  if (fromIdx < 0) return null;
  zoneIds.splice(fromIdx, 1);

  const rawTargetIdx = zoneIds.indexOf(targetId);
  if (rawTargetIdx < 0) return null;
  const insertIdx = position === 'after' ? rawTargetIdx + 1 : rawTargetIdx;
  zoneIds.splice(insertIdx, 0, draggedId);

  const nextActiveIds = isPinnedZone
    ? [...zoneIds, ...normalIds]
    : [...pinnedIds, ...zoneIds];
  const archivedIds = archivedCaptains.map((c) => c.jamId);
  return [...nextActiveIds, ...archivedIds];
}

function computeKeyboardReorderIds(
  orderedActive: CaptainViewModel[],
  archivedCaptains: CaptainMeta[],
  captainId: CaptainId,
  direction: -1 | 1,
): CaptainId[] | null {
  const item = orderedActive.find((m) => m.cap.jamId === captainId);
  if (!item) return null;
  const isPinnedZone = Boolean(item.cap.pinned);
  const pinnedIds = orderedActive.filter((m) => Boolean(m.cap.pinned)).map((m) => m.cap.jamId);
  const normalIds = orderedActive.filter((m) => !m.cap.pinned).map((m) => m.cap.jamId);
  const zoneIds = isPinnedZone ? [...pinnedIds] : [...normalIds];

  const idx = zoneIds.indexOf(captainId);
  const nextIdx = idx + direction;
  if (idx < 0 || nextIdx < 0 || nextIdx >= zoneIds.length) return null;

  const tmp = zoneIds[idx];
  zoneIds[idx] = zoneIds[nextIdx];
  zoneIds[nextIdx] = tmp;

  const nextActiveIds = isPinnedZone
    ? [...zoneIds, ...normalIds]
    : [...pinnedIds, ...zoneIds];
  return [...nextActiveIds, ...archivedCaptains.map((c) => c.jamId)];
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
  avatarStatus: CaptainAvatarStatus;
  statusBucket: CaptainStatusBucket;
  statusRank: number;
  accentResolved: string;
  boundRepoLabel: string;
  workspaceKey: string;
  workspaceLabel: string;
  workspaceTooltip: string;
  subText: string;
  latestActivityMs: number;
  searchBlob: string;
}

interface CaptainGroupSection {
  key: string;
  title: string;
  tooltip?: string;
  items: CaptainViewModel[];
  collapsible: boolean;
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

export interface SidebarCrewRowProps {
  crew: Jam;
  captainId: CaptainId;
  isSelected: boolean;
  isMenuOpen: boolean;
  isBusy: boolean;
  asksCount: number;
  hasTaskHandler: boolean;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId, openDiff?: boolean) => void;
  onOpenMenu: (
    e: React.MouseEvent,
    kind: 'crew',
    jamId: JamId,
    captainId: CaptainId,
  ) => void;
  onSelectTask?: (captainId: string, taskId: string) => void;
}

export const SidebarCrewRow = React.memo<SidebarCrewRowProps>(
  ({
    crew,
    captainId,
    isSelected,
    isMenuOpen,
    isBusy,
    asksCount,
    hasTaskHandler,
    onSelectCrew,
    onOpenMenu,
    onSelectTask,
  }) => {
    const crewWorking = crew.status === 'working';
    return (
      <div
        draggable
        onDragStart={(e) => {
          const payload = JSON.stringify({ captainId, jamId: crew.id });
          e.dataTransfer.setData('application/x-agy-sidebar-crew', payload);
          e.dataTransfer.setData('text/plain', `agy-crew:${captainId}:${crew.id}`);
          e.dataTransfer.effectAllowed = 'copyMove';
        }}
        className={`capy-crew-row ${isSelected ? 'selected' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
        onClick={() => onSelectCrew(captainId, crew.id, false)}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenMenu(e, 'crew', crew.id, captainId);
        }}
        title={`${crew.code} · ${crew.title || '船员任务'}（可拖至顶部固定为标签）`}
      >
        <span className="capy-crew-title mask-fade-r">{crew.title || crew.code}</span>
        {crew.taskId && hasTaskHandler && (
          <button
            type="button"
            className="sidebar-crew-task-chip"
            title="跳转到关联任务"
            onClick={(e) => {
              e.stopPropagation();
              onSelectTask?.(captainId, crew.taskId!);
            }}
          >
            任务
          </button>
        )}
        {crewWorking ? (
          <span className="capy-row-trailing row-time-hide">
            <DotMatrix3x3 small />
            <LiveTimer startedAt={crew.activeRunStartedAt || crew.updatedAt} />
          </span>
        ) : (
          <span className="capy-row-trailing row-time-hide">
            {asksCount > 0 ? (
              <span className="capy-row-alert-dot" title="待审批" />
            ) : crew.unread ? (
              <span className="unread-blue-dot" />
            ) : null}
            <span className="capy-row-time">{formatRelativeTime(crew.updatedAt)}</span>
          </span>
        )}
        <button
          type="button"
          className={`row-more-btn ${isMenuOpen ? 'open' : ''}`}
          title={`操作 ${crew.code}`}
          disabled={isBusy}
          onClick={(e) => onOpenMenu(e, 'crew', crew.id, captainId)}
        >
          <IconMoreH size={12.5} />
        </button>
      </div>
    );
  },
);
SidebarCrewRow.displayName = 'SidebarCrewRow';

export interface SidebarCaptainRowProps {
  model: CaptainViewModel;
  density: SidebarDensity;
  isSelected: boolean;
  isEditing: boolean;
  editingTitle: string;
  isMenuOpen: boolean;
  isBusy: boolean;
  isCrewCollapsed: boolean;
  isCrewListExpanded: boolean;
  selectedCrewId: JamId | null;
  splitCrewId: JamId | null;
  openCrewMenuId: JamId | null;
  busyCrewId: JamId | null;
  liveAsksByJamId: Map<JamId, number>;
  hasTaskHandler: boolean;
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
  onStartRename: (captain: CaptainMeta) => void;
  onEditingTitleChange: (val: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId, openDiff?: boolean) => void;
  onSelectTask?: (captainId: string, taskId: string) => void;
  onDragStartCaptain: (e: React.DragEvent, captainId: CaptainId) => void;
  onDragOverCaptain: (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => void;
  onDragLeaveCaptain: (targetCaptainId: CaptainId) => void;
  onDropCaptain: (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => void;
  onDragEndCaptain: () => void;
  onKeyDownCaptain: (e: React.KeyboardEvent, captainId: CaptainId) => void;
}

export const SidebarCaptainRow = React.memo<SidebarCaptainRowProps>(
  ({
    model,
    density,
    isSelected,
    isEditing,
    editingTitle,
    isMenuOpen,
    isBusy,
    isCrewCollapsed,
    isCrewListExpanded,
    selectedCrewId,
    splitCrewId,
    openCrewMenuId,
    busyCrewId,
    liveAsksByJamId,
    hasTaskHandler,
    canReorder,
    isDragging,
    dropIndicator,
    onSelectCaptain,
    onToggleCollapseCaptain,
    onToggleExpandCrewMore,
    onOpenCaptainMenu,
    onOpenCrewMenu,
    onStartRename,
    onEditingTitleChange,
    onCommitRename,
    onCancelRename,
    onSelectCrew,
    onSelectTask,
    onDragStartCaptain,
    onDragOverCaptain,
    onDragLeaveCaptain,
    onDropCaptain,
    onDragEndCaptain,
    onKeyDownCaptain,
  }) => {
    const { cap, capJam, crewList, capAsksCount, isOwnWorking, hasAttention, avatarStatus, subText } =
      model;
    const isCompact = density === 'compact';
    const avatarSize = isCompact ? 24 : 32;

    const activeCrewInOverflow =
      Boolean(selectedCrewId || splitCrewId) &&
      crewList
        .slice(CREW_COLLAPSE_LIMIT)
        .some((c) => c.id === selectedCrewId || c.id === splitCrewId);
    const showAllCrew = isCrewListExpanded || activeCrewInOverflow;
    const visibleCrew = showAllCrew ? crewList : crewList.slice(0, CREW_COLLAPSE_LIMIT);
    const hiddenCrewCount = Math.max(0, crewList.length - CREW_COLLAPSE_LIMIT);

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
          onDragOver={(e) => onDragOverCaptain(e, cap.jamId, 'vertical')}
          onDragLeave={() => onDragLeaveCaptain(cap.jamId)}
          onDrop={(e) => onDropCaptain(e, cap.jamId, 'vertical')}
          onDragEnd={onDragEndCaptain}
          onKeyDown={(e) => onKeyDownCaptain(e, cap.jamId)}
          className={`capy-captain-row ${isSelected ? 'selected' : ''} ${cap.paused ? 'paused' : ''} ${isMenuOpen ? 'menu-open' : ''}`}
          onClick={() => onSelectCaptain(cap.jamId)}
          onContextMenu={(e) => {
            e.preventDefault();
            onOpenCaptainMenu(e, 'captain', cap.jamId, cap.jamId);
          }}
          title={
            canReorder
              ? `${cap.alias}（可拖拽或按 Alt+↑/↓ 调整顺序）`
              : cap.alias
          }
        >
          <span className="sidebar-cap-chevron-slot">
            {crewList.length > 0 && (
              <button
                type="button"
                className="sidebar-cap-chevron-btn"
                aria-expanded={!isCrewCollapsed}
                aria-label={isCrewCollapsed ? `展开 ${cap.alias} 的船员` : `收起 ${cap.alias} 的船员`}
                title={isCrewCollapsed ? '展开下属船员' : '收起下属船员'}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleCollapseCaptain(cap.jamId);
                }}
              >
                {isCrewCollapsed ? <IconChevRight size={11} /> : <IconChevDown size={11} />}
              </button>
            )}
          </span>

          <div className="capy-captain-avatar">
            <CaptainAvatar
              avatar={cap.avatar}
              name={cap.alias}
              size={avatarSize}
              accentColor={cap.accentColor}
              status={avatarStatus}
            />
          </div>

          <div className="capy-captain-meta">
            <div className="capy-captain-top">
              {cap.pinned && (
                <span className="sidebar-cap-pin-icon" title="已置顶">
                  <IconPin size={10} />
                </span>
              )}
              {isEditing ? (
                <InlineRenameInput
                  value={editingTitle}
                  onChange={onEditingTitleChange}
                  onCommit={onCommitRename}
                  onCancel={onCancelRename}
                />
              ) : (
                <span
                  className="capy-captain-name mask-fade-r"
                  onDoubleClick={(e) => {
                    e.stopPropagation();
                    onStartRename(cap);
                  }}
                >
                  {cap.alias}
                </span>
              )}

              {!isCompact && cap.groupTag && (
                <span className="sidebar-cap-tag-pill" title={`分组：${cap.groupTag}`}>
                  {cap.groupTag}
                </span>
              )}

              {isCompact && crewList.length > 0 && (
                <span className="sidebar-cap-crew-badge row-time-hide" title={`${crewList.length} 名活跃船员`}>
                  {crewList.length}
                </span>
              )}

              {isOwnWorking ? (
                <span className="row-time-hide">
                  <LiveTimer startedAt={capJam.activeRunStartedAt || capJam.updatedAt} />
                </span>
              ) : (
                <span className="capy-row-time row-time-hide">
                  {formatRelativeTime(capJam.updatedAt)}
                </span>
              )}

              {isCompact && !isOwnWorking && (
                capAsksCount > 0 ? (
                  <span className="capy-row-alert-badge row-time-hide" title={`${capAsksCount} 条待审批`}>
                    {capAsksCount}
                  </span>
                ) : hasAttention ? (
                  <span className="unread-blue-dot row-time-hide" />
                ) : null
              )}

              {isCompact && isOwnWorking && (
                <span className="row-time-hide">
                  <DotMatrix3x3 small />
                </span>
              )}

              <button
                type="button"
                className={`row-more-btn ${isMenuOpen ? 'open' : ''}`}
                title={`操作 ${cap.alias}`}
                disabled={isBusy}
                onClick={(e) => onOpenCaptainMenu(e, 'captain', cap.jamId, cap.jamId)}
              >
                <IconMoreH size={13} />
              </button>
            </div>

            {!isCompact && (
              <div className="capy-captain-sub-row">
                <span
                  className={`capy-captain-summary mask-fade-r ${hasAttention && !isOwnWorking ? 'has-attention' : ''}`}
                  title={subText}
                >
                  {cap.paused ? `已暂停 · ${subText}` : subText}
                </span>
                {isOwnWorking ? (
                  <DotMatrix3x3 small />
                ) : capAsksCount > 0 ? (
                  <span className="capy-row-alert-badge" title={`${capAsksCount} 条待审批`}>
                    {capAsksCount}
                  </span>
                ) : hasAttention ? (
                  <span className="unread-blue-dot" />
                ) : null}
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
                hasTaskHandler={hasTaskHandler}
                onSelectCrew={onSelectCrew}
                onOpenMenu={onOpenCrewMenu}
                onSelectTask={onSelectTask}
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

export interface SidebarCaptainCardProps {
  model: CaptainViewModel;
  isSelected: boolean;
  isEditing: boolean;
  editingTitle: string;
  isMenuOpen: boolean;
  isBusy: boolean;
  canReorder: boolean;
  isDragging: boolean;
  dropIndicator: DropPosition | null;
  onSelectCaptain: (captainId: CaptainId) => void;
  onOpenCaptainMenu: (
    e: React.MouseEvent,
    kind: 'captain',
    jamId: JamId,
    captainId: CaptainId,
  ) => void;
  onStartRename: (captain: CaptainMeta) => void;
  onEditingTitleChange: (val: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onDragStartCaptain: (e: React.DragEvent, captainId: CaptainId) => void;
  onDragOverCaptain: (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => void;
  onDragLeaveCaptain: (targetCaptainId: CaptainId) => void;
  onDropCaptain: (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => void;
  onDragEndCaptain: () => void;
  onKeyDownCaptain: (e: React.KeyboardEvent, captainId: CaptainId) => void;
}

export const SidebarCaptainCard = React.memo<SidebarCaptainCardProps>(
  ({
    model,
    isSelected,
    isEditing,
    editingTitle,
    isMenuOpen,
    isBusy,
    canReorder,
    isDragging,
    dropIndicator,
    onSelectCaptain,
    onOpenCaptainMenu,
    onStartRename,
    onEditingTitleChange,
    onCommitRename,
    onCancelRename,
    onDragStartCaptain,
    onDragOverCaptain,
    onDragLeaveCaptain,
    onDropCaptain,
    onDragEndCaptain,
    onKeyDownCaptain,
  }) => {
    const {
      cap,
      crewList,
      capAsksCount,
      workingCrewCount,
      isAnyWorking,
      hasAttention,
      avatarStatus,
      accentResolved,
      workspaceLabel,
    } = model;

    const crewCapsuleText =
      crewList.length > 0
        ? workingCrewCount > 0
          ? `${workingCrewCount}/${crewList.length} 运行`
          : `${crewList.length} 船员`
        : cap.paused
          ? '已暂停'
          : '待命';

    return (
      <div
        role="button"
        tabIndex={0}
        draggable={canReorder && !isEditing}
        onDragStart={(e) => {
          if (!canReorder || isEditing) return;
          onDragStartCaptain(e, cap.jamId);
        }}
        onDragOver={(e) => onDragOverCaptain(e, cap.jamId, 'grid')}
        onDragLeave={() => onDragLeaveCaptain(cap.jamId)}
        onDrop={(e) => onDropCaptain(e, cap.jamId, 'grid')}
        onDragEnd={onDragEndCaptain}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            if (!isEditing) {
              e.preventDefault();
              onSelectCaptain(cap.jamId);
            }
            return;
          }
          onKeyDownCaptain(e, cap.jamId);
        }}
        className={`sidebar-captain-card ${isSelected ? 'selected' : ''} ${cap.paused ? 'paused' : ''} ${isMenuOpen ? 'menu-open' : ''} ${isDragging ? 'is-dragging' : ''} ${dropIndicator ? `drop-${dropIndicator}` : ''}`}
        style={
          isSelected
            ? {
                borderColor: accentResolved,
                boxShadow: `0 0 0 1px ${accentResolved}44, var(--sh-subtle)`,
              }
            : undefined
        }
        onClick={() => onSelectCaptain(cap.jamId)}
        onContextMenu={(e) => {
          e.preventDefault();
          onOpenCaptainMenu(e, 'captain', cap.jamId, cap.jamId);
        }}
        title={`${cap.alias} · ${workspaceLabel}${cap.groupTag ? ` · ${cap.groupTag}` : ''}${canReorder ? '（可拖拽或 Alt+↑/↓ 排序）' : ''}`}
      >
        <span
          className="sidebar-card-accent-bar"
          style={{ background: accentResolved }}
          aria-hidden="true"
        />

        {cap.pinned && (
          <span className="sidebar-card-top-left" title="已置顶">
            <IconPin size={10} />
          </span>
        )}

        <span className="sidebar-card-top-right">
          {capAsksCount > 0 ? (
            <span className="sidebar-card-ask-badge" title={`${capAsksCount} 条待审批`}>
              {capAsksCount > 99 ? '99+' : capAsksCount}
            </span>
          ) : isAnyWorking ? (
            <DotMatrix3x3 small />
          ) : hasAttention ? (
            <span className="unread-blue-dot" title="有未读更新" />
          ) : null}
        </span>

        <button
          type="button"
          className="sidebar-card-more-btn"
          title={`操作 ${cap.alias}`}
          disabled={isBusy}
          onClick={(e) => onOpenCaptainMenu(e, 'captain', cap.jamId, cap.jamId)}
        >
          <IconMoreH size={12} />
        </button>

        <div className="sidebar-card-avatar-slot">
          <CaptainAvatar
            avatar={cap.avatar}
            name={cap.alias}
            size={46}
            accentColor={cap.accentColor}
            status={avatarStatus}
          />
        </div>

        {isEditing ? (
          <InlineRenameInput
            value={editingTitle}
            onChange={onEditingTitleChange}
            onCommit={onCommitRename}
            onCancel={onCancelRename}
          />
        ) : (
          <div
            className="sidebar-card-name mask-fade-r"
            onDoubleClick={(e) => {
              e.stopPropagation();
              onStartRename(cap);
            }}
          >
            {cap.alias}
          </div>
        )}

        <span
          className={`sidebar-card-crew-pill ${workingCrewCount > 0 || isAnyWorking ? 'is-working' : cap.paused ? 'is-paused' : ''}`}
        >
          {crewCapsuleText}
        </span>
      </div>
    );
  },
);
SidebarCaptainCard.displayName = 'SidebarCaptainCard';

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
  onOpenCommandPalette: _onOpenCommandPalette,
  onOpenDispatchCrew,
  onRequestArchiveCrew,
  onOpenSettings,
  onSetTheme,
  prefs: propsPrefs,
  onPrefsChange,
  onEditCaptain,
  collapsed,
  onToggleCollapse,
  onSelectTask,
}) => {
  const [localPrefs, setLocalPrefs] = useState<SidebarViewPrefs>(() => loadLocalSidebarPrefs());
  const [dragWidthPx, setDragWidthPx] = useState<number | null>(null);
  const [pendingWidthPx, setPendingWidthPx] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [displayMenuPos, setDisplayMenuPos] = useState<{ top: number; left: number } | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [gridCrewPanelOpen, setGridCrewPanelOpen] = useState(true);
  const [expandedCrewCaps, setExpandedCrewCaps] = useState<Record<CaptainId, boolean>>({});
  const [optimisticOrderIds, setOptimisticOrderIds] = useState<CaptainId[] | null>(null);
  const [draggingCaptainId, setDraggingCaptainId] = useState<CaptainId | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    captainId: CaptainId;
    position: DropPosition;
  } | null>(null);
  const draggingCaptainRef = useRef<CaptainId | null>(null);

  const [railHover, setRailHover] = useState<{
    captainId: CaptainId;
    top: number;
    left: number;
  } | null>(null);
  const railHoverCloseTimerRef = useRef<number | null>(null);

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
  const toolbarMenuRef = useRef<HTMLDivElement>(null);
  const displayButtonRef = useRef<HTMLButtonElement>(null);
  const lastExpandedModeRef = useRef<'list' | 'grid'>('list');

  const resolvedPrefs = useMemo<ResolvedSidebarPrefs>(() => {
    const mode: ProtocolSidebarViewMode = isValidMode(propsPrefs?.mode)
      ? propsPrefs.mode
      : isValidMode(localPrefs.mode)
        ? localPrefs.mode
        : DEFAULT_RESOLVED_PREFS.mode;
    const density: SidebarDensity = isValidDensity(propsPrefs?.density)
      ? propsPrefs.density
      : isValidDensity(localPrefs.density)
        ? localPrefs.density
        : DEFAULT_RESOLVED_PREFS.density;
    const sortBy: CaptainSortBy = isValidSortBy(propsPrefs?.sortBy)
      ? propsPrefs.sortBy
      : isValidSortBy(localPrefs.sortBy)
        ? localPrefs.sortBy
        : DEFAULT_RESOLVED_PREFS.sortBy;
    const groupBy: CaptainGroupBy = isValidGroupBy(propsPrefs?.groupBy)
      ? propsPrefs.groupBy
      : isValidGroupBy(localPrefs.groupBy)
        ? localPrefs.groupBy
        : DEFAULT_RESOLVED_PREFS.groupBy;
    const rawPropsWidth =
      typeof propsPrefs?.widthPx === 'number' && propsPrefs.widthPx > 0
        ? propsPrefs.widthPx
        : undefined;
    const widthPx = clampSidebarWidth(
      pendingWidthPx ?? rawPropsWidth ?? localPrefs.widthPx ?? DEFAULT_RESOLVED_PREFS.widthPx,
    );
    const collapsedCaptainIds =
      propsPrefs?.collapsedCaptainIds ??
      localPrefs.collapsedCaptainIds ??
      DEFAULT_RESOLVED_PREFS.collapsedCaptainIds;
    const archivedOpen =
      typeof propsPrefs?.archivedOpen === 'boolean'
        ? propsPrefs.archivedOpen
        : typeof localPrefs.archivedOpen === 'boolean'
          ? localPrefs.archivedOpen
          : DEFAULT_RESOLVED_PREFS.archivedOpen;

    return {
      mode,
      density,
      sortBy,
      groupBy,
      widthPx,
      collapsedCaptainIds,
      archivedOpen,
    };
  }, [propsPrefs, localPrefs, pendingWidthPx]);

  useEffect(() => {
    if (resolvedPrefs.mode === 'list' || resolvedPrefs.mode === 'grid') {
      lastExpandedModeRef.current = resolvedPrefs.mode;
    }
  }, [resolvedPrefs.mode]);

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

  const isRail = Boolean(collapsed) || resolvedPrefs.mode === 'rail';
  const effectiveWidth = dragWidthPx !== null ? dragWidthPx : resolvedPrefs.widthPx;
  const gridCols = effectiveWidth >= 280 ? 3 : 2;

  const showFeedback = useCallback((kind: 'error' | 'info', message: string) => {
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
  }, []);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      if (railHoverCloseTimerRef.current !== null) {
        window.clearTimeout(railHoverCloseTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!menuState && !confirmDeleteSettledId && !displayMenuPos) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuState && menuRef.current && !menuRef.current.contains(target)) {
        setMenuState(null);
        setConfirmDeleteId(null);
      }
      if (
        displayMenuPos &&
        toolbarMenuRef.current &&
        !toolbarMenuRef.current.contains(target) &&
        (!displayButtonRef.current || !displayButtonRef.current.contains(target))
      ) {
        setDisplayMenuPos(null);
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
        setDisplayMenuPos(null);
        setRailHover(null);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [menuState, confirmDeleteSettledId, displayMenuPos]);

  useEffect(() => {
    if (!isRail) {
      setRailHover(null);
    }
  }, [isRail]);

  // Right-edge resize drag handling
  const handleResizePointerDown = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0 || isRail) return;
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
    [effectiveWidth, isRail, resolvedPrefs.widthPx, updatePrefs],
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

  const handleExpandFromRail = useCallback(() => {
    if (collapsed && onToggleCollapse) {
      onToggleCollapse();
    }
    if (resolvedPrefs.mode === 'rail') {
      updatePrefs({ mode: lastExpandedModeRef.current });
    }
  }, [collapsed, onToggleCollapse, resolvedPrefs.mode, updatePrefs]);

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
      const capAsksCount = liveAsksByCaptainId.get(cap.jamId) ?? 0;
      const isOwnWorking = capJam.status === 'working';
      const workingCrewCount = crewList.filter((c) => c.status === 'working').length;
      const isAnyWorking = isOwnWorking || workingCrewCount > 0;
      const hasLiveAsk =
        capAsksCount > 0 || Boolean(card?.needsYou) || Boolean(card?.crewNeedsYou);
      const hasUnread = Boolean(
        capJam.unread || card?.unread || crewList.some((c) => c.unread),
      );
      const hasAttention = Boolean(capJam.unread || card?.needsYou || capAsksCount > 0);

      const avatarStatus: CaptainAvatarStatus = cap.paused
        ? 'paused'
        : capAsksCount > 0 || card?.needsYou
          ? 'needs_you'
          : isOwnWorking
            ? 'working'
            : 'idle';

      const statusBucket: CaptainStatusBucket = hasLiveAsk
        ? 'needs_you'
        : cap.paused
          ? 'paused'
          : isAnyWorking
            ? 'working'
            : hasUnread
              ? 'unread'
              : 'idle';
      const statusRank = STATUS_BUCKET_META[statusBucket].rank;

      const rawWsPath = cap.defaultWorkspacePath || capJam.workspacePath;
      const boundRepoLabel = realRepoShortLabel(rawWsPath, cap.driveDir);
      const workspaceKey = boundRepoLabel ? normalizeFsPath(rawWsPath) : '__drive__';
      const workspaceLabel = boundRepoLabel || '独立 Drive 工作区';
      const workspaceTooltip = boundRepoLabel ? rawWsPath : '独立 Captain Drive 工作区';

      const parsedAccent = parseHexColor(cap.accentColor);
      const accentResolved = parsedAccent
        ? parsedAccent.hex
        : (cap.accentColor ?? '').trim() || findAvatarPreset(cap.avatar).color;

      const summaryPreview = stripMarkdownForPreview(capJam.lastSummary || '', 72);
      const descPreview = stripMarkdownForPreview(cap.description || '', 72);
      const subText = summaryPreview || descPreview || boundRepoLabel || '就绪 · 待命';

      let latestActivityMs = Math.max(
        safeTimestampMs(capJam.updatedAt),
        safeTimestampMs(cap.updatedAt),
      );
      for (const c of crewList) {
        const cMs = safeTimestampMs(c.updatedAt);
        if (cMs > latestActivityMs) latestActivityMs = cMs;
      }

      const crewSearchText = crewList
        .map((c) => `${c.code} ${c.title || ''}`)
        .join(' ');
      const searchBlob = [
        cap.alias,
        cap.groupTag || '',
        cap.description || '',
        boundRepoLabel,
        rawWsPath || '',
        crewSearchText,
      ]
        .join(' ')
        .toLowerCase();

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
        avatarStatus,
        statusBucket,
        statusRank,
        accentResolved,
        boundRepoLabel,
        workspaceKey,
        workspaceLabel,
        workspaceTooltip,
        subText,
        latestActivityMs,
        searchBlob,
      });
    });
    return list;
  }, [activeCaptains, jamsById, cardsByJamId, activeCrewByCaptainId, liveAsksByCaptainId]);

  const statusCounts = useMemo(() => {
    let working = 0;
    let needsYou = 0;
    for (const m of captainModels) {
      if (m.isAnyWorking) working += 1;
      if (m.hasLiveAsk || m.hasUnread) needsYou += 1;
    }
    return { all: captainModels.length, working, needsYou };
  }, [captainModels]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredModels = useMemo(() => {
    return captainModels.filter((m) => {
      if (statusFilter === 'working' && !m.isAnyWorking) return false;
      if (statusFilter === 'needs_you' && !m.hasLiveAsk && !m.hasUnread) return false;
      if (normalizedQuery && !m.searchBlob.includes(normalizedQuery)) return false;
      return true;
    });
  }, [captainModels, statusFilter, normalizedQuery]);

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
    const arr = [...filteredModels];
    const sortBy = resolvedPrefs.sortBy;
    arr.sort((a, b) => {
      // Keep pinned captains prioritized at top in all views except when grouped by status
      if (resolvedPrefs.groupBy !== 'status') {
        const aPin = a.cap.pinned ? 0 : 1;
        const bPin = b.cap.pinned ? 0 : 1;
        if (aPin !== bPin) return aPin - bPin;
      }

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
  }, [filteredModels, resolvedPrefs.sortBy, resolvedPrefs.groupBy, compareManual]);

  const groupedSections = useMemo<CaptainGroupSection[]>(() => {
    const groupBy = resolvedPrefs.groupBy;
    if (groupBy === 'none') {
      const pinnedItems = sortedModels.filter((m) => Boolean(m.cap.pinned));
      const normalItems = sortedModels.filter((m) => !m.cap.pinned);
      if (pinnedItems.length > 0 && normalItems.length > 0) {
        return [
          { key: '__pinned__', title: '置顶', items: pinnedItems, collapsible: false },
          { key: '__normal__', title: '船长', items: normalItems, collapsible: false },
        ];
      }
      return [{ key: '__all__', title: '', items: sortedModels, collapsible: false }];
    }

    if (groupBy === 'status') {
      const byStatus = new Map<CaptainStatusBucket, CaptainViewModel[]>();
      for (const m of sortedModels) {
        const arr = byStatus.get(m.statusBucket) ?? [];
        arr.push(m);
        byStatus.set(m.statusBucket, arr);
      }
      const sections: CaptainGroupSection[] = [];
      for (const bucket of STATUS_BUCKET_ORDER) {
        const items = byStatus.get(bucket);
        if (!items || items.length === 0) continue;
        items.sort((a, b) => (a.cap.pinned ? 0 : 1) - (b.cap.pinned ? 0 : 1));
        sections.push({
          key: `status:${bucket}`,
          title: STATUS_BUCKET_META[bucket].label,
          items,
          collapsible: true,
        });
      }
      return sections;
    }

    // groupBy === 'workspace'
    const byWs = new Map<string, { title: string; tooltip: string; items: CaptainViewModel[] }>();
    for (const m of sortedModels) {
      const existing = byWs.get(m.workspaceKey);
      if (existing) {
        existing.items.push(m);
      } else {
        byWs.set(m.workspaceKey, {
          title: m.workspaceLabel,
          tooltip: m.workspaceTooltip,
          items: [m],
        });
      }
    }
    const entries = Array.from(byWs.entries());
    entries.sort(([keyA, valA], [keyB, valB]) => {
      if (keyA === '__drive__' && keyB !== '__drive__') return 1;
      if (keyB === '__drive__' && keyA !== '__drive__') return -1;
      return valA.title.localeCompare(valB.title, 'zh-Hans-CN', { sensitivity: 'base' });
    });
    return entries.map(([key, val]) => ({
      key: `ws:${key}`,
      title: val.title,
      tooltip: val.tooltip,
      items: val.items,
      collapsible: true,
    }));
  }, [sortedModels, resolvedPrefs.groupBy]);

  // Flat active order for manual reorder in rail (always ungrouped & pinned-first)
  const railSortedModels = useMemo(() => {
    const arr = [...captainModels];
    arr.sort((a, b) => {
      const aPin = a.cap.pinned ? 0 : 1;
      const bPin = b.cap.pinned ? 0 : 1;
      if (aPin !== bPin) return aPin - bPin;
      if (resolvedPrefs.sortBy === 'recent') {
        return b.latestActivityMs - a.latestActivityMs || compareManual(a, b);
      }
      if (resolvedPrefs.sortBy === 'status') {
        return a.statusRank - b.statusRank || b.latestActivityMs - a.latestActivityMs || compareManual(a, b);
      }
      if (resolvedPrefs.sortBy === 'name') {
        return (
          a.cap.alias.localeCompare(b.cap.alias, 'zh-Hans-CN', {
            sensitivity: 'base',
            numeric: true,
          }) || compareManual(a, b)
        );
      }
      return compareManual(a, b);
    });
    return arr;
  }, [captainModels, resolvedPrefs.sortBy, compareManual]);

  const canReorderFull =
    resolvedPrefs.sortBy === 'manual' &&
    resolvedPrefs.groupBy === 'none' &&
    statusFilter === 'all' &&
    !normalizedQuery;
  const canReorderRail = resolvedPrefs.sortBy === 'manual';

  const collapsedCaptainSet = useMemo(
    () => new Set(resolvedPrefs.collapsedCaptainIds),
    [resolvedPrefs.collapsedCaptainIds],
  );

  const selectedGridCaptainModel = useMemo(() => {
    if (activeCaptainId) {
      const activeMatch = captainModels.find((m) => m.cap.jamId === activeCaptainId);
      if (activeMatch) return activeMatch;
    }
    return sortedModels[0] ?? captainModels[0] ?? null;
  }, [activeCaptainId, captainModels, sortedModels]);

  const hasUnfilteredSessions = useMemo(
    () => jams.some((j) => j.role === 'session' && j.status !== 'archived' && !j.settledAt),
    [jams],
  );

  const activeSessions = useMemo(
    () =>
      jams
        .filter((j) => {
          if (j.role !== 'session' || j.status === 'archived' || Boolean(j.settledAt)) {
            return false;
          }
          if (statusFilter === 'working' && j.status !== 'working') return false;
          if (
            statusFilter === 'needs_you' &&
            (liveAsksByJamId.get(j.id) ?? 0) === 0 &&
            !j.unread
          ) {
            return false;
          }
          if (normalizedQuery) {
            const txt = `${j.title || ''} ${j.code || ''}`.toLowerCase();
            if (!txt.includes(normalizedQuery)) return false;
          }
          return true;
        })
        .sort((a, b) => safeTimestampMs(b.updatedAt) - safeTimestampMs(a.updatedAt)),
    [jams, statusFilter, normalizedQuery, liveAsksByJamId],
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
      setDisplayMenuPos(null);
      setRailHover(null);
      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const menuWidth = 184;
      const menuHeight = kind === 'captain' ? 304 : kind === 'session' ? 172 : 176;
      const preferredLeft =
        rect.right - menuWidth < 8 ? rect.right + 6 : rect.right - menuWidth;
      const left = Math.max(8, Math.min(preferredLeft, window.innerWidth - menuWidth - 8));
      const top =
        rect.bottom + 4 + menuHeight > window.innerHeight
          ? Math.max(8, rect.top - menuHeight - 4)
          : rect.bottom + 4;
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
      setRailHover(null);
      // Intentionally do NOT set 'text/plain' so CaptainWorkspace tab dropzone ignores captain drag
      e.dataTransfer.setData(CAPTAIN_DRAG_MIME, captainId);
      e.dataTransfer.effectAllowed = 'move';
    },
    [],
  );

  const handleDragOverCaptain = useCallback(
    (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => {
      const canDropHere = isRail ? canReorderRail : canReorderFull;
      if (!canDropHere) return;
      const draggedId = draggingCaptainRef.current;
      if (!draggedId || draggedId === targetCaptainId) return;
      if (!e.dataTransfer.types.includes(CAPTAIN_DRAG_MIME) && !draggingCaptainRef.current) return;

      const listForOrder = isRail ? railSortedModels : sortedModels;
      const draggedItem = listForOrder.find((m) => m.cap.jamId === draggedId);
      const targetItem = listForOrder.find((m) => m.cap.jamId === targetCaptainId);
      if (!draggedItem || !targetItem) return;
      if (Boolean(draggedItem.cap.pinned) !== Boolean(targetItem.cap.pinned)) return;

      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';

      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const position: DropPosition =
        layout === 'grid'
          ? e.clientX < rect.left + rect.width / 2
            ? 'before'
            : 'after'
          : e.clientY < rect.top + rect.height / 2
            ? 'before'
            : 'after';

      setDropTarget((prev) =>
        prev && prev.captainId === targetCaptainId && prev.position === position
          ? prev
          : { captainId: targetCaptainId, position },
      );
    },
    [isRail, canReorderRail, canReorderFull, railSortedModels, sortedModels],
  );

  const handleDragLeaveCaptain = useCallback((targetCaptainId: CaptainId) => {
    setDropTarget((prev) => (prev?.captainId === targetCaptainId ? null : prev));
  }, []);

  const handleDropCaptain = useCallback(
    (e: React.DragEvent, targetCaptainId: CaptainId, layout: 'vertical' | 'grid') => {
      const canDropHere = isRail ? canReorderRail : canReorderFull;
      const draggedId =
        e.dataTransfer.getData(CAPTAIN_DRAG_MIME) || draggingCaptainRef.current;
      setDropTarget(null);
      draggingCaptainRef.current = null;
      setDraggingCaptainId(null);

      if (!canDropHere || !draggedId || draggedId === targetCaptainId) return;
      e.preventDefault();

      const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
      const position: DropPosition =
        layout === 'grid'
          ? e.clientX < rect.left + rect.width / 2
            ? 'before'
            : 'after'
          : e.clientY < rect.top + rect.height / 2
            ? 'before'
            : 'after';

      const baseOrder = isRail ? railSortedModels : sortedModels;
      const orderedIds = computeZoneReorderIds(
        baseOrder,
        archivedCaptains,
        draggedId,
        targetCaptainId,
        position,
      );
      if (orderedIds) {
        void persistReorderIds(orderedIds);
      }
    },
    [
      isRail,
      canReorderRail,
      canReorderFull,
      railSortedModels,
      sortedModels,
      archivedCaptains,
      persistReorderIds,
    ],
  );

  const handleDragEndCaptain = useCallback(() => {
    draggingCaptainRef.current = null;
    setDraggingCaptainId(null);
    setDropTarget(null);
  }, []);

  const handleKeyDownCaptain = useCallback(
    (e: React.KeyboardEvent, captainId: CaptainId) => {
      if (!e.altKey) return;
      const isPrev = e.key === 'ArrowUp' || (resolvedPrefs.mode === 'grid' && e.key === 'ArrowLeft');
      const isNext =
        e.key === 'ArrowDown' || (resolvedPrefs.mode === 'grid' && e.key === 'ArrowRight');
      if (!isPrev && !isNext) return;

      e.preventDefault();
      e.stopPropagation();

      const canReorderHere = isRail ? canReorderRail : canReorderFull;
      if (!canReorderHere) {
        showFeedback(
          'info',
          isRail
            ? '请切换为「手动排序」后再调整船长顺序'
            : '请切换为「手动排序」且关闭分组/筛选后再调整船长顺序',
        );
        return;
      }

      const baseOrder = isRail ? railSortedModels : sortedModels;
      const orderedIds = computeKeyboardReorderIds(
        baseOrder,
        archivedCaptains,
        captainId,
        isPrev ? -1 : 1,
      );
      if (orderedIds) {
        void persistReorderIds(orderedIds);
      }
    },
    [
      resolvedPrefs.mode,
      isRail,
      canReorderRail,
      canReorderFull,
      railSortedModels,
      sortedModels,
      archivedCaptains,
      persistReorderIds,
      showFeedback,
    ],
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
    const trimmed = Array.from(editingSessionTitle.trim()).slice(0, 64).join('');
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

  const handleTogglePinCaptain = async (cap: CaptainMeta) => {
    setMenuState(null);
    setBusyId(cap.jamId);
    const nextPinned = !cap.pinned;
    try {
      await bridge.updateCaptain({ captainId: cap.jamId, pinned: nextPinned });
      showFeedback('info', nextPinned ? `已置顶船长 ${cap.alias}` : `已取消置顶 ${cap.alias}`);
    } catch (err) {
      showFeedback(
        'error',
        `${nextPinned ? '置顶' : '取消置顶'}失败：${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      setBusyId(null);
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

  // Rail hover floating card helpers
  const cancelRailHoverClose = useCallback(() => {
    if (railHoverCloseTimerRef.current !== null) {
      window.clearTimeout(railHoverCloseTimerRef.current);
      railHoverCloseTimerRef.current = null;
    }
  }, []);

  const scheduleRailHoverClose = useCallback(() => {
    cancelRailHoverClose();
    railHoverCloseTimerRef.current = window.setTimeout(() => {
      setRailHover(null);
      railHoverCloseTimerRef.current = null;
    }, 140);
  }, [cancelRailHoverClose]);

  const openRailHoverFor = useCallback(
    (el: HTMLElement, captainId: CaptainId) => {
      cancelRailHoverClose();
      const rect = el.getBoundingClientRect();
      const cardHeightEstimate = 260;
      const top = Math.max(
        10,
        Math.min(rect.top, window.innerHeight - cardHeightEstimate - 12),
      );
      const left = Math.min(rect.right + 8, window.innerWidth - 260);
      setRailHover({ captainId, top, left });
    },
    [cancelRailHoverClose],
  );

  const railHoverModel = useMemo(
    () =>
      railHover ? railSortedModels.find((m) => m.cap.jamId === railHover.captainId) ?? null : null,
    [railHover, railSortedModels],
  );

  const menuCaptain =
    menuState?.captainId ? captainsById.get(menuState.captainId) ?? null : null;
  const menuCrew = menuState?.kind === 'crew' ? jamsById.get(menuState.jamId) ?? null : null;
  const menuSession =
    menuState?.kind === 'session' ? jamsById.get(menuState.jamId) ?? null : null;

  const isFiltering = statusFilter !== 'all' || normalizedQuery.length > 0;
  const hasCustomDisplay =
    isFiltering || resolvedPrefs.sortBy !== 'manual' || resolvedPrefs.groupBy !== 'none';

  const handleToggleDisplayMenu = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      setMenuState(null);
      setConfirmDeleteId(null);
      if (displayMenuPos) {
        setDisplayMenuPos(null);
        return;
      }
      const rect = e.currentTarget.getBoundingClientRect();
      const popWidth = 228;
      const popMaxHeight = 320;
      const left = Math.max(8, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 8));
      const top = Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - popMaxHeight));
      setDisplayMenuPos({ top, left });
    },
    [displayMenuPos],
  );

  // Shared context menu renderer (used across list, grid, and rail views)
  const renderContextMenu = () => {
    if (!menuState) return null;
    return (
      <div
        ref={menuRef}
        className="popover-menu"
        style={{
          position: 'fixed',
          top: menuState.top,
          left: menuState.left,
          right: 'auto',
          minWidth: 180,
          zIndex: 95,
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {menuState.kind === 'captain' && menuCaptain && (
          <>
            <button
              type="button"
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
              <IconEdit size={13} />
              <span>编辑资料与头像</span>
            </button>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => void handleTogglePinCaptain(menuCaptain)}
            >
              <IconPin size={13} />
              <span>{menuCaptain.pinned ? '取消置顶' : '置顶船长'}</span>
            </button>
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => startRenameCaptain(menuCaptain)}
            >
              <IconEdit size={13} />
              <span>快速重命名</span>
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
            <button
              type="button"
              className="popover-menu-item"
              onClick={() => void handleToggleArchiveCaptain(menuCaptain)}
            >
              <IconArchive size={13} />
              <span>{menuCaptain.archived ? '取消归档' : '归档船长'}</span>
            </button>
            {confirmDeleteId === menuCaptain.jamId ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, padding: '4px 6px' }}>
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
            {menuCrew.taskId && onSelectTask && (
              <button
                type="button"
                className="popover-menu-item"
                onClick={() => {
                  const capId = menuState.captainId;
                  const tId = menuCrew.taskId;
                  setMenuState(null);
                  if (capId && tId) onSelectTask(capId, tId);
                }}
              >
                <IconCheck size={13} />
                <span>查看关联任务</span>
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
    );
  };

  // -------------------------------------------------------------------------
  // Render Mode: Minimal 60px Icon Rail
  // -------------------------------------------------------------------------

  if (isRail) {
    let lastPinnedState: boolean | null = null;
    return (
      <aside
        className="sidebar capy-sidebar is-rail"
        style={{ width: 60, minWidth: 60, maxWidth: 60 }}
        aria-label="舰队极简图标轨"
      >
        <div className="sidebar-rail-scroll">
          {railSortedModels.map((model) => {
            const { cap, capAsksCount, hasUnread, avatarStatus, isAnyWorking } = model;
            const isSelected = viewMode === 'captain' && activeJamId === cap.jamId;
            const isSecondarySelected =
              viewMode === 'captain' && activeCaptainId === cap.jamId && !isSelected;
            const showPinnedDivider =
              lastPinnedState === true && !cap.pinned;
            lastPinnedState = Boolean(cap.pinned);

            return (
              <React.Fragment key={cap.jamId}>
                {showPinnedDivider && <div className="sidebar-rail-divider" aria-hidden="true" />}
                <div
                  className={`sidebar-rail-item sidebar-reorder-item ${draggingCaptainId === cap.jamId ? 'is-dragging' : ''} ${dropTarget?.captainId === cap.jamId ? `drop-${dropTarget.position}` : ''}`}
                >
                  <div
                    role="button"
                    tabIndex={0}
                    draggable={canReorderRail}
                    onDragStart={(e) => {
                      if (!canReorderRail) return;
                      handleDragStartCaptain(e, cap.jamId);
                    }}
                    onDragOver={(e) => handleDragOverCaptain(e, cap.jamId, 'vertical')}
                    onDragLeave={() => handleDragLeaveCaptain(cap.jamId)}
                    onDrop={(e) => handleDropCaptain(e, cap.jamId, 'vertical')}
                    onDragEnd={handleDragEndCaptain}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectCaptain(cap.jamId);
                        return;
                      }
                      handleKeyDownCaptain(e, cap.jamId);
                    }}
                    onMouseEnter={(e) => openRailHoverFor(e.currentTarget, cap.jamId)}
                    onMouseLeave={scheduleRailHoverClose}
                    onClick={() => {
                      setRailHover(null);
                      onSelectCaptain(cap.jamId);
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setRailHover(null);
                      openMenu(e, 'captain', cap.jamId, cap.jamId);
                    }}
                    className={`sidebar-rail-avatar-btn ${isSelected || isSecondarySelected ? 'selected' : ''}`}
                    aria-label={cap.alias}
                  >
                    <CaptainAvatar
                      avatar={cap.avatar}
                      name={cap.alias}
                      size={36}
                      accentColor={cap.accentColor}
                      status={avatarStatus}
                    />
                    {cap.pinned && (
                      <span className="sidebar-rail-pin-dot" title="已置顶">
                        <IconPin size={7.5} />
                      </span>
                    )}
                    {capAsksCount > 0 ? (
                      <span className="sidebar-rail-ask-badge" title={`${capAsksCount} 条待审批`}>
                        {capAsksCount > 99 ? '99+' : capAsksCount}
                      </span>
                    ) : !cap.paused && model.isAnyWorking && !model.isOwnWorking ? (
                      <span
                        className="sidebar-rail-working-dot"
                        title={`${model.workingCrewCount} 名船员运行中`}
                      />
                    ) : !cap.paused && hasUnread ? (
                      <span className="sidebar-rail-unread-dot" title="有未读消息" />
                    ) : null}
                  </div>
                </div>
              </React.Fragment>
            );
          })}

          {railSortedModels.length === 0 && (
            <button
              type="button"
              className="sidebar-rail-dock-btn"
              title="新建船长"
              onClick={onNewCaptain}
            >
              <IconPlus size={16} />
            </button>
          )}
        </div>

        <footer className="sidebar-rail-dock" aria-label="图标轨快捷操作">
          <button
            type="button"
            className="sidebar-rail-dock-btn"
            title={`新建船长 (${formatShortcut('N')})`}
            aria-label="新建船长"
            onClick={onNewCaptain}
          >
            <IconPlus size={15} />
          </button>

          <button
            type="button"
            className={`sidebar-rail-dock-btn ${viewMode === 'needs_you' ? 'active' : ''}`}
            title={liveAsks.length > 0 ? `待你审批 (${liveAsks.length})` : '待你审批'}
            aria-label="待你审批"
            onClick={onSelectNeedsYou}
          >
            <IconInbox size={15} />
            {liveAsks.length > 0 && (
              <span className="capy-dock-badge">
                {liveAsks.length > 99 ? '99+' : liveAsks.length}
              </span>
            )}
          </button>

          <button
            type="button"
            className="sidebar-rail-dock-btn"
            title="展开侧栏"
            aria-label="展开侧栏"
            onClick={handleExpandFromRail}
          >
            <IconSidebar size={15} />
          </button>

          <button
            type="button"
            className={`sidebar-rail-dock-btn ${viewMode === 'settings' ? 'active' : ''}`}
            title={`设置 (${formatShortcut(',')})`}
            aria-label="打开设置"
            onClick={onOpenSettings}
          >
            <IconSettings size={15} />
          </button>
        </footer>

        {railHover && railHoverModel && (
          <div
            className="sidebar-rail-hover-card"
            style={{ top: railHover.top, left: railHover.left }}
            onMouseEnter={cancelRailHoverClose}
            onMouseLeave={scheduleRailHoverClose}
          >
            <div
              className="sidebar-rail-hover-head"
              onClick={() => {
                setRailHover(null);
                onSelectCaptain(railHoverModel.cap.jamId);
              }}
            >
              <CaptainAvatar
                avatar={railHoverModel.cap.avatar}
                name={railHoverModel.cap.alias}
                size={28}
                accentColor={railHoverModel.cap.accentColor}
                status={railHoverModel.avatarStatus}
              />
              <div className="sidebar-rail-hover-title-col">
                <div className="sidebar-rail-hover-title-row">
                  <span className="sidebar-rail-hover-name">{railHoverModel.cap.alias}</span>
                  {railHoverModel.cap.pinned && (
                    <span className="sidebar-cap-pin-icon" title="已置顶">
                      <IconPin size={10} />
                    </span>
                  )}
                </div>
                <span
                  className="sidebar-rail-hover-ws"
                  title={railHoverModel.workspaceTooltip}
                >
                  <IconFolder size={10.5} />
                  <span>{railHoverModel.workspaceLabel}</span>
                </span>
              </div>
              {onEditCaptain && (
                <button
                  type="button"
                  className="capy-sidebar-icon-btn"
                  title="编辑资料与头像"
                  onClick={(e) => {
                    e.stopPropagation();
                    const cap = railHoverModel.cap;
                    setRailHover(null);
                    onEditCaptain(cap);
                  }}
                >
                  <IconEdit size={12} />
                </button>
              )}
              <button
                type="button"
                className="capy-sidebar-icon-btn"
                title="操作菜单"
                onClick={(e) => {
                  e.stopPropagation();
                  openMenu(
                    e,
                    'captain',
                    railHoverModel.cap.jamId,
                    railHoverModel.cap.jamId,
                  );
                }}
              >
                <IconMoreH size={13} />
              </button>
            </div>

            <div className="sidebar-rail-hover-status">
              <span
                className={`badge ${
                  railHoverModel.hasLiveAsk
                    ? 'danger'
                    : railHoverModel.isAnyWorking
                      ? 'primary'
                      : railHoverModel.cap.paused
                        ? 'warning'
                        : ''
                }`}
              >
                {STATUS_BUCKET_META[railHoverModel.statusBucket].badgeText}
              </span>
              {railHoverModel.isOwnWorking ? (
                <LiveTimer
                  startedAt={
                    railHoverModel.capJam.activeRunStartedAt ||
                    railHoverModel.capJam.updatedAt
                  }
                />
              ) : (
                <span className="sidebar-rail-hover-summary" title={railHoverModel.subText}>
                  {railHoverModel.subText}
                </span>
              )}
            </div>

            <div className="sidebar-rail-hover-crew-section">
              <div className="sidebar-rail-hover-crew-head">
                <span>活跃船员 ({railHoverModel.crewList.length})</span>
                <button
                  type="button"
                  className="capy-sidebar-icon-btn"
                  style={{ width: 20, height: 20 }}
                  title="派发船员"
                  onClick={() => {
                    setRailHover(null);
                    onOpenDispatchCrew(railHoverModel.cap.jamId);
                  }}
                >
                  <IconPlus size={11.5} />
                </button>
              </div>
              {railHoverModel.crewList.length === 0 ? (
                <div style={{ fontSize: 11, color: 'var(--fg-tertiary)', padding: '2px 2px' }}>
                  暂无活跃船员
                </div>
              ) : (
                <div className="sidebar-rail-hover-crew-list">
                  {railHoverModel.crewList.map((crew) => {
                    const crewWorking = crew.status === 'working';
                    const crewAsks = liveAsksByJamId.get(crew.id) ?? 0;
                    return (
                      <button
                        key={crew.id}
                        type="button"
                        draggable
                        onDragStart={(e) => {
                          const payload = JSON.stringify({
                            captainId: railHoverModel.cap.jamId,
                            jamId: crew.id,
                          });
                          e.dataTransfer.setData('application/x-agy-sidebar-crew', payload);
                          e.dataTransfer.setData(
                            'text/plain',
                            `agy-crew:${railHoverModel.cap.jamId}:${crew.id}`,
                          );
                          e.dataTransfer.effectAllowed = 'copyMove';
                        }}
                        className="sidebar-rail-hover-crew-btn"
                        onClick={() => {
                          setRailHover(null);
                          onSelectCrew(railHoverModel.cap.jamId, crew.id, false);
                        }}
                      >
                        <span className="sidebar-rail-hover-crew-title">
                          {crew.title || crew.code}
                        </span>
                        {crewWorking ? (
                          <DotMatrix3x3 small />
                        ) : crewAsks > 0 ? (
                          <span className="capy-row-alert-dot" />
                        ) : crew.unread ? (
                          <span className="unread-blue-dot" />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}

        {renderContextMenu()}
      </aside>
    );
  }

  // -------------------------------------------------------------------------
  // Render Mode: List / Icon Grid
  // -------------------------------------------------------------------------

  const isGridMode = resolvedPrefs.mode === 'grid';
  const isCompactList = !isGridMode && resolvedPrefs.density === 'compact';

  const renderCaptainSectionHeader = (sec: CaptainGroupSection) => {
    if (!sec.title) return null;
    if (!sec.collapsible) {
      return (
        <div className="sidebar-pin-divider">
          <span>{sec.title}</span>
          <span className="sidebar-group-count">{sec.items.length}</span>
        </div>
      );
    }
    const isCollapsed = Boolean(collapsedGroups[sec.key]);
    return (
      <button
        type="button"
        className="sidebar-group-header"
        aria-expanded={!isCollapsed}
        title={sec.tooltip || sec.title}
        onClick={() =>
          setCollapsedGroups((prev) => ({
            ...prev,
            [sec.key]: !prev[sec.key],
          }))
        }
      >
        <span className="sidebar-group-header-left">
          {isCollapsed ? <IconChevRight size={10.5} /> : <IconChevDown size={10.5} />}
          <span className="sidebar-group-title">{sec.title}</span>
        </span>
        <span className="sidebar-group-count">{sec.items.length}</span>
      </button>
    );
  };

  const renderSessionsAndArchived = () => (
    <>
      <div
        className="capy-sidebar-section-head capy-sidebar-section-sessions"
        style={{ marginTop: 12 }}
      >
        <span>会话</span>
        <button
          type="button"
          className="capy-sidebar-icon-btn"
          title={`新建独立会话 (${isMacOS() ? '⌘⇧N' : 'Ctrl+Shift+N'})`}
          aria-label="新建独立会话"
          onClick={onCreateSession}
        >
          <IconPlus size={14} />
        </button>
      </div>

      {activeSessions.length === 0 ? (
        isFiltering && hasUnfilteredSessions ? (
          <div className="sidebar-empty-hint">无匹配会话</div>
        ) : null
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
                    maxLength={64}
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
                  <span className="capy-row-trailing row-time-hide">
                    <DotMatrix3x3 small />
                    <LiveTimer startedAt={session.activeRunStartedAt || session.updatedAt} />
                  </span>
                ) : (
                  <span className="capy-row-trailing row-time-hide">
                    {sessionAsks > 0 ? (
                      <span
                        className="capy-row-alert-dot is-danger"
                        style={{ background: 'var(--danger)' }}
                        title={`${sessionAsks} 条待审批`}
                      />
                    ) : session.unread ? (
                      <span className="unread-blue-dot" />
                    ) : null}
                    <span className="capy-row-time">
                      {formatRelativeTime(session.updatedAt)}
                    </span>
                  </span>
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

      {totalArchivedCount > 0 && (
        <div className="capy-settled-section">
          <button
            type="button"
            className="capy-settled-toggle"
            aria-expanded={resolvedPrefs.archivedOpen}
            onClick={() => updatePrefs({ archivedOpen: !resolvedPrefs.archivedOpen })}
          >
            {resolvedPrefs.archivedOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />}
            <span>已归档 {totalArchivedCount}</span>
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
                    />
                    <span className="sidebar-archived-kind-pill">船长</span>
                    <span className="capy-crew-title mask-fade-r">{cap.alias}</span>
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
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flexShrink: 0 }}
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
    </>
  );

  return (
    <aside
      className={`sidebar capy-sidebar ${isCompactList ? 'is-compact' : ''} ${isGridMode ? 'is-grid' : ''} ${dragWidthPx !== null ? 'is-resizing' : ''}`}
      style={{
        width: effectiveWidth,
        minWidth: effectiveWidth,
      }}
      aria-label="舰队导航侧栏"
    >
      {/* Scrollable Body (List or Upper Grid) */}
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
          <span>船长</span>
          <div className="capy-sidebar-section-actions">
            <button
              ref={displayButtonRef}
              type="button"
              className={`capy-sidebar-icon-btn ${hasCustomDisplay || displayMenuPos ? 'active' : ''} ${hasCustomDisplay ? 'has-active-dot' : ''}`}
              aria-haspopup="dialog"
              aria-expanded={Boolean(displayMenuPos)}
              title="显示与筛选"
              aria-label="显示与筛选"
              onClick={handleToggleDisplayMenu}
            >
              <IconSliders size={13.5} />
            </button>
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
        </div>

        {isFiltering && (
          <div className="sidebar-active-filter-bar">
            <span className="sidebar-active-filter-text mask-fade-r">
              {statusFilter === 'working'
                ? '运行中'
                : statusFilter === 'needs_you'
                  ? '待处理'
                  : '筛选'}
              {searchQuery.trim() ? ` · “${searchQuery.trim()}”` : ''}
            </span>
            <button
              type="button"
              className="sidebar-search-clear"
              title="清除筛选"
              aria-label="清除筛选"
              onClick={() => {
                setSearchQuery('');
                setStatusFilter('all');
              }}
            >
              <IconClose size={10} />
            </button>
          </div>
        )}

        {activeCaptains.length === 0 ? (
          <div className="sidebar-empty-hint">点击右上角 + 创建第一位船长</div>
        ) : filteredModels.length === 0 ? (
          <div className="sidebar-empty-filter">
            <span>没有匹配的船长</span>
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                setSearchQuery('');
                setStatusFilter('all');
              }}
            >
              清除筛选
            </button>
          </div>
        ) : isGridMode ? (
          groupedSections.map((sec) => {
            const isCollapsed = sec.collapsible && Boolean(collapsedGroups[sec.key]);
            return (
              <div key={sec.key} className="sidebar-group-block">
                {renderCaptainSectionHeader(sec)}
                {!isCollapsed && (
                  <div
                    className="sidebar-captain-grid"
                    style={{ '--sidebar-grid-cols': String(gridCols) } as React.CSSProperties}
                  >
                    {sec.items.map((model) => {
                      const capId = model.cap.jamId;
                      return (
                        <SidebarCaptainCard
                          key={capId}
                          model={model}
                          isSelected={
                            viewMode === 'captain' &&
                            (activeJamId === capId || activeCaptainId === capId)
                          }
                          isEditing={editingCaptainId === capId}
                          editingTitle={editingCaptainId === capId ? editingTitle : ''}
                          isMenuOpen={menuState?.jamId === capId}
                          isBusy={busyId === capId}
                          canReorder={canReorderFull}
                          isDragging={draggingCaptainId === capId}
                          dropIndicator={
                            dropTarget?.captainId === capId ? dropTarget.position : null
                          }
                          onSelectCaptain={onSelectCaptain}
                          onOpenCaptainMenu={openMenu}
                          onStartRename={startRenameCaptain}
                          onEditingTitleChange={setEditingTitle}
                          onCommitRename={handleCommitRenameCaptain}
                          onCancelRename={cancelRenameCaptain}
                          onDragStartCaptain={handleDragStartCaptain}
                          onDragOverCaptain={handleDragOverCaptain}
                          onDragLeaveCaptain={handleDragLeaveCaptain}
                          onDropCaptain={handleDropCaptain}
                          onDragEndCaptain={handleDragEndCaptain}
                          onKeyDownCaptain={handleKeyDownCaptain}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        ) : (
          groupedSections.map((sec) => {
            const isCollapsed = sec.collapsible && Boolean(collapsedGroups[sec.key]);
            return (
              <div key={sec.key} className="sidebar-group-block">
                {renderCaptainSectionHeader(sec)}
                {!isCollapsed &&
                  sec.items.map((model) => {
                    const capId = model.cap.jamId;
                    const isCaptainViewMode = viewMode === 'captain';
                    const isSelected = isCaptainViewMode && activeJamId === capId;
                    const isThisCaptainActive = isCaptainViewMode && activeCaptainId === capId;
                    const selectedCrewId = isThisCaptainActive ? activeJamId : null;
                    const splitCrewIdForCap = isThisCaptainActive ? (splitCrewJamId ?? null) : null;
                    const openCrewMenuId =
                      menuState?.kind === 'crew' && menuState.captainId === capId
                        ? menuState.jamId
                        : null;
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
                        isBusy={busyId === capId}
                        isCrewCollapsed={normalizedQuery.length === 0 && collapsedCaptainSet.has(capId)}
                        isCrewListExpanded={Boolean(expandedCrewCaps[capId])}
                        selectedCrewId={selectedCrewId}
                        splitCrewId={splitCrewIdForCap}
                        openCrewMenuId={openCrewMenuId}
                        busyCrewId={busyCrewId}
                        liveAsksByJamId={liveAsksByJamId}
                        hasTaskHandler={Boolean(onSelectTask)}
                        canReorder={canReorderFull}
                        isDragging={draggingCaptainId === capId}
                        dropIndicator={
                          dropTarget?.captainId === capId ? dropTarget.position : null
                        }
                        onSelectCaptain={onSelectCaptain}
                        onToggleCollapseCaptain={handleToggleCollapseCaptain}
                        onToggleExpandCrewMore={handleToggleExpandCrewMore}
                        onOpenCaptainMenu={openMenu}
                        onOpenCrewMenu={openMenu}
                        onStartRename={startRenameCaptain}
                        onEditingTitleChange={setEditingTitle}
                        onCommitRename={handleCommitRenameCaptain}
                        onCancelRename={cancelRenameCaptain}
                        onSelectCrew={onSelectCrew}
                        onSelectTask={onSelectTask}
                        onDragStartCaptain={handleDragStartCaptain}
                        onDragOverCaptain={handleDragOverCaptain}
                        onDragLeaveCaptain={handleDragLeaveCaptain}
                        onDropCaptain={handleDropCaptain}
                        onDragEndCaptain={handleDragEndCaptain}
                        onKeyDownCaptain={handleKeyDownCaptain}
                      />
                    );
                  })}
              </div>
            );
          })
        )}

        {renderSessionsAndArchived()}
      </div>

      {/* Grid Mode Lower Zone: Fixed Collapsible Selected Captain Crew Panel */}
      {isGridMode && selectedGridCaptainModel && (
        <section
          className={`sidebar-grid-crew-panel ${gridCrewPanelOpen ? 'is-open' : ''}`}
          aria-label="当前选中船长的船员列表"
        >
          <div className="sidebar-grid-crew-head">
            <button
              type="button"
              className="sidebar-grid-crew-toggle"
              aria-expanded={gridCrewPanelOpen}
              onClick={() => setGridCrewPanelOpen((v) => !v)}
            >
              {gridCrewPanelOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />}
              <CaptainAvatar
                avatar={selectedGridCaptainModel.cap.avatar}
                name={selectedGridCaptainModel.cap.alias}
                size={16}
                accentColor={selectedGridCaptainModel.cap.accentColor}
              />
              <span className="sidebar-grid-crew-cap-name">
                {selectedGridCaptainModel.cap.alias}
              </span>
              <span className="sidebar-grid-crew-count">
                ({selectedGridCaptainModel.crewList.length})
              </span>
            </button>
            <button
              type="button"
              className="capy-sidebar-icon-btn"
              style={{ width: 22, height: 22 }}
              title={`为 ${selectedGridCaptainModel.cap.alias} 派发船员`}
              aria-label="派发船员"
              onClick={() => onOpenDispatchCrew(selectedGridCaptainModel.cap.jamId)}
            >
              <IconPlus size={12.5} />
            </button>
          </div>

          {gridCrewPanelOpen && (
            <div className="sidebar-grid-crew-body">
              {selectedGridCaptainModel.crewList.length === 0 ? (
                <div className="sidebar-grid-crew-empty">
                  <span>暂无活跃船员</span>
                  <button
                    type="button"
                    className="btn sm"
                    style={{ height: 22, padding: '0 7px', fontSize: 11 }}
                    onClick={() => onOpenDispatchCrew(selectedGridCaptainModel.cap.jamId)}
                  >
                    派发船员
                  </button>
                </div>
              ) : (
                selectedGridCaptainModel.crewList.map((crew) => {
                  const isCapActive =
                    viewMode === 'captain' &&
                    activeCaptainId === selectedGridCaptainModel.cap.jamId;
                  return (
                    <SidebarCrewRow
                      key={crew.id}
                      crew={crew}
                      captainId={selectedGridCaptainModel.cap.jamId}
                      isSelected={
                        isCapActive &&
                        (activeJamId === crew.id || splitCrewJamId === crew.id)
                      }
                      isMenuOpen={menuState?.jamId === crew.id}
                      isBusy={busyId === crew.id}
                      asksCount={liveAsksByJamId.get(crew.id) ?? 0}
                      hasTaskHandler={Boolean(onSelectTask)}
                      onSelectCrew={onSelectCrew}
                      onOpenMenu={openMenu}
                      onSelectTask={onSelectTask}
                    />
                  );
                })
              )}
            </div>
          )}
        </section>
      )}

      {/* Bottom 42px Balanced Dock */}
      <footer className="capy-sidebar-dock" aria-label="快捷工具坞">
        <div className="capy-dock-group">
          <button
            type="button"
            className={`capy-dock-pill ${viewMode === 'settings' ? 'active' : ''}`}
            title={`设置 (${formatShortcut(',')})`}
            aria-label="打开设置"
            onClick={onOpenSettings}
          >
            <IconSettings size={14.5} />
            <span>设置</span>
          </button>

          <button
            type="button"
            className={`capy-dock-pill ${viewMode === 'needs_you' ? 'active' : ''}`}
            title={liveAsks.length > 0 ? `待你审批 (${liveAsks.length})` : '待你审批'}
            aria-label="待你审批"
            onClick={onSelectNeedsYou}
          >
            <IconInbox size={14.5} />
            <span>待审批</span>
            {liveAsks.length > 0 && (
              <span className="capy-dock-pill-badge">
                {liveAsks.length > 99 ? '99+' : liveAsks.length}
              </span>
            )}
          </button>
        </div>

        <div className="capy-dock-actions">
          <button
            type="button"
            className="capy-dock-btn"
            title={themeTooltip(themePreference)}
            aria-label={themeTooltip(themePreference)}
            onClick={() => onSetTheme(nextThemePreference(themePreference))}
          >
            {themePreference === 'light' ? (
              <IconSun size={14.5} />
            ) : themePreference === 'dark' ? (
              <IconMoon size={14.5} />
            ) : (
              <IconMonitor size={14.5} />
            )}
          </button>
        </div>
      </footer>

      {/* Right-Edge 4px Resize Handle */}
      <div
        className="sidebar-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="拖拽调整侧栏宽度（双击恢复默认宽度）"
        title="拖拽调整宽度（双击复位 244px）"
        onMouseDown={handleResizePointerDown}
        onDoubleClick={handleResizeDoubleClick}
      />

      {displayMenuPos && (
        <div
          ref={toolbarMenuRef}
          className="popover-menu sidebar-display-popover"
          role="dialog"
          aria-label="侧栏显示与筛选"
          style={{ top: displayMenuPos.top, left: displayMenuPos.left, right: 'auto' }}
        >
          <div className="sidebar-search-wrap">
            <span className="sidebar-search-icon" aria-hidden="true">
              <IconSearch size={12} />
            </span>
            <input
              type="text"
              className="sidebar-search-input"
              value={searchQuery}
              autoFocus
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  setDisplayMenuPos(null);
                }
              }}
              placeholder="筛选船长、工作区或船员…"
              aria-label="搜索船长、工作区或船员"
            />
            {searchQuery && (
              <button
                type="button"
                className="sidebar-search-clear"
                title="清空筛选"
                aria-label="清空筛选"
                onClick={() => setSearchQuery('')}
              >
                <IconClose size={10} />
              </button>
            )}
          </div>

          <div className="sidebar-popover-group">
            <span className="sidebar-popover-label">状态</span>
            <div className="sidebar-filter-pills" role="group" aria-label="状态筛选">
              <button
                type="button"
                className={`sidebar-filter-pill ${statusFilter === 'all' ? 'active' : ''}`}
                onClick={() => setStatusFilter('all')}
              >
                <span>全部</span>
                <span className="sidebar-filter-count">{statusCounts.all}</span>
              </button>
              <button
                type="button"
                className={`sidebar-filter-pill ${statusFilter === 'working' ? 'active' : ''}`}
                onClick={() => setStatusFilter('working')}
              >
                <span>运行中</span>
                {statusCounts.working > 0 && (
                  <span className="sidebar-filter-count">{statusCounts.working}</span>
                )}
              </button>
              <button
                type="button"
                className={`sidebar-filter-pill ${statusCounts.needsYou > 0 ? 'has-alert' : ''} ${statusFilter === 'needs_you' ? 'active' : ''}`}
                onClick={() => setStatusFilter('needs_you')}
              >
                <span>待处理</span>
                {statusCounts.needsYou > 0 && (
                  <span className="sidebar-filter-count">{statusCounts.needsYou}</span>
                )}
              </button>
            </div>
          </div>

          <div className="sidebar-popover-group">
            <span className="sidebar-popover-label">视图</span>
            <div className="sidebar-popover-seg" role="tablist" aria-label="侧栏视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={resolvedPrefs.mode === 'list'}
                className={`sidebar-popover-seg-btn ${resolvedPrefs.mode === 'list' ? 'active' : ''}`}
                onClick={() => updatePrefs({ mode: 'list' })}
              >
                <IconViewList size={12} />
                <span>列表</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={resolvedPrefs.mode === 'grid'}
                className={`sidebar-popover-seg-btn ${resolvedPrefs.mode === 'grid' ? 'active' : ''}`}
                onClick={() => updatePrefs({ mode: 'grid' })}
              >
                <IconViewGrid size={12} />
                <span>网格</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={false}
                className="sidebar-popover-seg-btn"
                onClick={() => {
                  setDisplayMenuPos(null);
                  updatePrefs({ mode: 'rail' });
                }}
              >
                <IconViewRail size={12} />
                <span>图标轨</span>
              </button>
            </div>
          </div>

          {!isGridMode && (
            <div className="sidebar-popover-group">
              <span className="sidebar-popover-label">密度</span>
              <div className="sidebar-popover-seg" role="group" aria-label="列表密度">
                <button
                  type="button"
                  className={`sidebar-popover-seg-btn ${!isCompactList ? 'active' : ''}`}
                  onClick={() => updatePrefs({ density: 'comfortable' })}
                >
                  <span>舒适</span>
                </button>
                <button
                  type="button"
                  className={`sidebar-popover-seg-btn ${isCompactList ? 'active' : ''}`}
                  onClick={() => updatePrefs({ density: 'compact' })}
                >
                  <span>紧凑</span>
                </button>
              </div>
            </div>
          )}

          <div className="sidebar-popover-group">
            <span className="sidebar-popover-label">排序</span>
            <div className="sidebar-popover-seg" role="group" aria-label="排序方式">
              {SORT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`sidebar-popover-seg-btn ${resolvedPrefs.sortBy === opt.value ? 'active' : ''}`}
                  title={opt.label}
                  onClick={() => updatePrefs({ sortBy: opt.value })}
                >
                  <span>{opt.short}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="sidebar-popover-group">
            <span className="sidebar-popover-label">分组</span>
            <div className="sidebar-popover-seg" role="group" aria-label="分组方式">
              {GROUP_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`sidebar-popover-seg-btn ${resolvedPrefs.groupBy === opt.value ? 'active' : ''}`}
                  title={opt.label}
                  onClick={() => updatePrefs({ groupBy: opt.value })}
                >
                  <span>{opt.value === 'none' ? '不分组' : opt.short}</span>
                </button>
              ))}
            </div>
          </div>

          {isFiltering && (
            <button
              type="button"
              className="sidebar-popover-reset"
              onClick={() => {
                setSearchQuery('');
                setStatusFilter('all');
              }}
            >
              清除筛选条件
            </button>
          )}
        </div>
      )}

      {renderContextMenu()}
    </aside>
  );
};

export const Sidebar = React.memo(SidebarInner);
