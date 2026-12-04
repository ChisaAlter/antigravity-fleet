import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CAPTAIN_ALIAS_MAX_LEN,
  CREW_TIER_META,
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
  type WorkspaceOption,
  type WorktreeDiff,
  type WorktreeDiffFile,
  type WorktreeRecord,
  type WorktreeReviewKind,
  type WorktreeReviewStatus,
} from '../../shared/protocol';
import { bridge, useJamLatestEventSeq, type BridgeStatus, type StreamDelta } from '../bridge';
import { isMacOS } from '../platform';
import { copyTextSafe } from '../utils/dom';
import { isCaptainDrivePath, pathBasename } from '../utils/paths';
import type { BridgeTab, SecondaryBridgeTab } from './BridgePanel';
import {
  ChatPane,
  DiffLineList,
  classifyDiffLineKind,
  openGenUiFilePath,
  resolveGenUiCrewTarget,
  type DiffLineEntry,
} from './ChatPane';
import { formatTokensCompact } from './chat/TranscriptChrome';
import {
  PERMISSION_MODE_OPTIONS,
  resolveEffectiveAcpMode,
} from './chat/PermissionModePicker';
import { AnchoredPortalMenu, OverflowFadeText } from './chrome/AnchoredPortalMenu';
import {
  PaneAddMenu,
  type PanePickerDrilldown,
  type PanePickerItem,
  type PanePickerSubagentItem,
} from './chrome/PaneAddMenu';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';
import type { GenUiHostAction } from './chat/genUiHelpers';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconAlertCircle,
  IconArchive,
  IconBranch,
  IconCheck,
  IconCheckSquare,
  IconChevDown,
  IconClose,
  IconCloud,
  IconDiff,
  IconEdit,
  IconExpand,
  IconFile,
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
  IconSparkles,
  IconThread,
  IconTrash,
  IconUndo,
  resolveThreadVisualStatus,
} from './Icons';
import { useToast } from './Toast';

const LazyBridgePanel = React.lazy(() =>
  import('./BridgePanel').then((m) => ({ default: m.BridgePanel })),
);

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
  recentWorkspaces?: WorkspaceOption[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  bridgeOpen: boolean;
  bridgeTab: BridgeTab;
  openBridgeTabs?: SecondaryBridgeTab[];
  openRightCrewIds?: JamId[];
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
  onCloseBridgeTab?: (tab: SecondaryBridgeTab) => void;
  onCloseRightCrewTab?: (crewJamId: JamId) => void;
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

const MODE_MENU_OPTIONS = PERMISSION_MODE_OPTIONS;

export function estimateJamCostUsd(jam: Jam): number {
  const usage = jam.usage;
  if (!usage) return 0;
  const input = Math.max(0, usage.inputTokens || 0);
  const cacheRead = Math.max(0, usage.cacheReadTokens || 0);
  const cacheWrite = Math.max(0, usage.cacheWriteTokens || 0);
  const output = Math.max(0, usage.outputTokens || 0) + Math.max(0, usage.thoughtTokens || 0);
  return (input * 3 + cacheRead * 0.3 + cacheWrite * 3.75 + output * 15) / 1_000_000;
}

export const HeaderCostPill: React.FC<{ jam: Jam }> = ({ jam }) => {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  const costUsd = estimateJamCostUsd(jam);
  const usage = jam.usage;
  const ledger = jam.contextLedger;
  const totalTokens =
    usage?.totalTokens ??
    ((usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0) + (usage?.cacheReadTokens ?? 0));
  const label = costUsd > 0 ? `$${costUsd.toFixed(2)}` : '$0.00';

  return (
    <div className="capy-more-menu-anchor" ref={anchorRef}>
      <button
        type="button"
        className={`capy-header-cost-btn ${open ? 'active' : ''}`}
        title={`会话用量与估算费用 (${label})`}
        aria-label={`会话费用 ${label}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span>{label}</span>
      </button>

      <AnchoredPortalMenu
        open={open}
        anchorRef={anchorRef}
        align="right"
        className="capy-cost-popover"
        ariaLabel="会话用量统计"
        onClose={() => setOpen(false)}
      >
        <div className="capy-menu-section-label">会话用量统计</div>
        <div className="capy-cost-popover-rows">
          <div className="capy-cost-row">
            <span>估算费用</span>
            <strong className="tabular-nums">{label}</strong>
          </div>
          <div className="capy-cost-row">
            <span>输入 Tokens</span>
            <span className="tabular-nums">{formatTokensCompact(usage?.inputTokens ?? 0)}</span>
          </div>
          <div className="capy-cost-row">
            <span>输出 Tokens</span>
            <span className="tabular-nums">{formatTokensCompact(usage?.outputTokens ?? 0)}</span>
          </div>
          {(usage?.cacheReadTokens ?? 0) > 0 && (
            <div className="capy-cost-row">
              <span>缓存命中</span>
              <span className="tabular-nums">{formatTokensCompact(usage?.cacheReadTokens ?? 0)}</span>
            </div>
          )}
          <div className="capy-cost-row">
            <span>累计 Tokens</span>
            <span className="tabular-nums">{formatTokensCompact(totalTokens)}</span>
          </div>
          {ledger && ledger.totalTokens > 0 && (
            <div className="capy-cost-row">
              <span>当前上下文</span>
              <span className="tabular-nums">
                {formatTokensCompact(ledger.totalTokens)} ({Math.round((ledger.utilization ?? 0) * 100)}%)
              </span>
            </div>
          )}
        </div>
      </AnchoredPortalMenu>
    </div>
  );
};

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
    const unregisterEscape = registerEscapeHandler(() => {
      onClose();
      return true;
    });
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      unregisterEscape();
      document.removeEventListener('mousedown', handleMouseDown);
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
      <OverflowFadeText as="div" className="capy-menu-section-label">
        {menu.label}
      </OverflowFadeText>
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

function resolveCrewWorktreeRecord(
  jam: Jam,
  worktrees: WorktreeRecord[],
): WorktreeRecord | null {
  if (jam.worktreeId) {
    return worktrees.find((w) => w.id === jam.worktreeId) ?? null;
  }
  return worktrees.find((w) => w.jamId === jam.id && w.status === 'active') ?? null;
}

function useWorkspaceGitProbe(params: {
  jamId: JamId | null;
  jamStatus: Jam['status'];
  lastEventSeq: number;
  boundWorkspacePath: string;
  worktree: WorktreeRecord | null;
  subView: 'chat' | 'diff';
  gitRefreshTick: number;
}): RepoInfo | null {
  const {
    jamId,
    jamStatus,
    lastEventSeq,
    boundWorkspacePath,
    worktree,
    subView,
    gitRefreshTick,
  } = params;
  const [repoInfo, setRepoInfo] = useState<RepoInfo | null>(null);

  useEffect(() => {
    let canceled = false;

    const runProbe = async () => {
      if (!jamId) {
        setRepoInfo(null);
        return;
      }
      if (worktree) {
        try {
          const info = await bridge
            .getGitInfo({ jamId, path: worktree.wtPath })
            .catch(() => null);
          const dirty =
            info === null
              ? await bridge
                  .checkWorktreeDirty({ worktreeId: worktree.id, jamId })
                  .catch(() => null)
              : null;
          if (canceled) return;
          const liveDirty = Math.max(info?.dirtyCount ?? 0, dirty?.total ?? 0);
          setRepoInfo({
            isGit: true,
            repoRoot: info?.repoRoot || worktree.repoRoot,
            branch: info?.branch || worktree.branch,
            dirtyCount: liveDirty,
          });
        } catch {
          if (!canceled) {
            setRepoInfo({
              isGit: true,
              repoRoot: worktree.repoRoot,
              branch: worktree.branch,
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
        const info = await bridge.getGitInfo({ jamId, path: boundWorkspacePath });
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
  }, [jamId, jamStatus, lastEventSeq, boundWorkspacePath, worktree, subView, gitRefreshTick]);

  return repoInfo;
}

function useCrewMenuActions(params: {
  jam: Jam;
  currentMode: AcpMode;
  setMoreMenuOpen: (v: boolean) => void;
  setConfirmDeleteCrew: (v: boolean) => void;
  setMenuBusy: (v: boolean) => void;
  showToast: ReturnType<typeof useToast>['showToast'];
  onAfterDelete: () => void;
}) {
  const {
    jam,
    currentMode,
    setMoreMenuOpen,
    setConfirmDeleteCrew,
    setMenuBusy,
    showToast,
    onAfterDelete,
  } = params;

  const handleSelectMode = async (nextMode: AcpMode) => {
    setMoreMenuOpen(false);
    if (nextMode === currentMode) return;
    setMenuBusy(true);
    try {
      await bridge.setChatConfig(jam.id, 'mode', nextMode);
      const label = MODE_MENU_OPTIONS.find((m) => m.value === nextMode)?.label ?? nextMode;
      showToast({ tone: 'success', message: `已切换权限模式为「${label}」` });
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
      await bridge.releaseCrewPerson(jam.id);
      showToast({ tone: 'success', message: `已将船员 ${jam.code} 交还船长统筹` });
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
      await bridge.deleteCrew(jam.id);
      showToast({ tone: 'success', message: `已删除船员 ${jam.code}` });
      onAfterDelete();
    } catch (err) {
      showToast({
        tone: 'error',
        message: `删除船员失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setMenuBusy(false);
    }
  };

  return { handleSelectMode, handleReleaseCrewPerson, handleDeleteCrew };
}

const PermissionModeMenuSection: React.FC<{
  targetLabel: string;
  currentMode: AcpMode;
  onSelectMode: (mode: AcpMode) => void;
}> = ({ targetLabel, currentMode, onSelectMode }) => (
  <>
    <div className="capy-menu-section-label">权限模式（{targetLabel}）</div>
    {MODE_MENU_OPTIONS.map((opt) => {
      const active = currentMode === opt.value;
      return (
        <button
          key={opt.value}
          type="button"
          role="menuitemradio"
          aria-checked={active}
          className={`capy-menu-item ${active ? 'active' : ''}`}
          onClick={() => onSelectMode(opt.value)}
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
  </>
);

const CrewOperationsMenuItems: React.FC<{
  jam: Jam;
  canShowDiffTab: boolean;
  subView: 'chat' | 'diff';
  wtActive: boolean;
  worktree: WorktreeRecord | null;
  isArchived: boolean;
  confirmDeleteCrew: boolean;
  onCloseMenu: () => void;
  onReleasePerson: () => void;
  onToggleDiff: () => void;
  onOpenMerge: () => void;
  onUnarchive?: () => void;
  onRequestArchive: () => void;
  onSetConfirmDelete: (confirm: boolean) => void;
  onDeleteCrew: () => void;
}> = ({
  jam,
  canShowDiffTab,
  subView,
  wtActive,
  worktree,
  isArchived,
  confirmDeleteCrew,
  onCloseMenu,
  onReleasePerson,
  onToggleDiff,
  onOpenMerge,
  onUnarchive,
  onRequestArchive,
  onSetConfirmDelete,
  onDeleteCrew,
}) => (
  <>
    {jam.personActive && (
      <button type="button" role="menuitem" className="capy-menu-item" onClick={onReleasePerson}>
        <IconUndo size={13} />
        <span>交还船长统筹</span>
      </button>
    )}
    {canShowDiffTab && (
      <button type="button" role="menuitem" className="capy-menu-item" onClick={onToggleDiff}>
        <IconDiff size={13} />
        <span>{subView === 'diff' ? '返回船员对话' : '打开代码变更 Diff'}</span>
      </button>
    )}
    {wtActive && worktree && (
      <button
        type="button"
        role="menuitem"
        className="capy-menu-item"
        onClick={() => {
          onCloseMenu();
          onOpenMerge();
        }}
      >
        <IconGitMerge size={13} />
        <span>合并 Worktree 变更…</span>
      </button>
    )}
    {isArchived ? (
      onUnarchive && (
        <button type="button" role="menuitem" className="capy-menu-item" onClick={onUnarchive}>
          <IconUndo size={13} />
          <span>恢复船员</span>
        </button>
      )
    ) : (
      <button
        type="button"
        role="menuitem"
        className="capy-menu-item"
        onClick={() => {
          onCloseMenu();
          onRequestArchive();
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
          <button type="button" className="btn sm danger" onClick={onDeleteCrew}>
            删除
          </button>
          <button
            type="button"
            className="btn sm ghost"
            onClick={() => onSetConfirmDelete(false)}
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
        onClick={() => onSetConfirmDelete(true)}
      >
        <IconTrash size={13} />
        <span>删除船员</span>
      </button>
    )}
  </>
);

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
  recentWorkspaces,
  settings,
  models,
  bridgeStatus,
  bridgeOpen,
  bridgeTab,
  openBridgeTabs = [],
  openRightCrewIds = [],
  subView,
  isCompactViewport,
  rightPaneMode = 'bridge',
  splitCrewJam = null,
  splitCrewSubView = 'chat',
  noticeMsg,
  onDismissNotice,
  onSubViewChange,
  onToggleBridge,
  onOpenBridge,
  onBridgeTabChange,
  onCloseBridgeTab,
  onCloseRightCrewTab,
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
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDeleteCrew, setConfirmDeleteCrew] = useState(false);
  const [renamingCaptain, setRenamingCaptain] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [menuBusy, setMenuBusy] = useState(false);
  const [isTabDragOver, setIsTabDragOver] = useState(false);
  const [draggingCrewId, setDraggingCrewId] = useState<JamId | null>(null);
  const [dropTarget, setDropTarget] = useState<{ tabId: JamId; pos: 'before' | 'after' } | null>(null);
  const [tabMenu, setTabMenu] = useState<TabContextMenuState | null>(null);
  const [isRightPaneExpanded, setIsRightPaneExpanded] = useState(false);
  const [rightPaneWidth, setRightPaneWidth] = useState<number>(520);
  const [hasCustomRightPaneWidth, setHasCustomRightPaneWidth] = useState(false);
  const [resizingRightPane, setResizingRightPane] = useState(false);
  const splitRef = useRef<HTMLDivElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const subscribedLastEventSeq = useJamLatestEventSeq(events === undefined ? activeJam.id : null);

  const isCrewView = activeJam.id !== captainJam.id;
  const lastEventSeq =
    events !== undefined
      ? events.length > 0
        ? events[events.length - 1].seq
        : 0
      : subscribedLastEventSeq;

  useEffect(() => {
    setMoreMenuOpen(false);
    setConfirmDeleteCrew(false);
    setRenamingCaptain(false);
    setDiffFilesCount(null);
    setTabMenu(null);
  }, [activeJam.id, captain.jamId]);

  useEffect(() => {
    setIsRightPaneExpanded(false);
  }, [captain.jamId]);

  useEffect(() => {
    if (!bridgeOpen || isCompactViewport) {
      setIsRightPaneExpanded(false);
    }
  }, [bridgeOpen, isCompactViewport]);

  useEffect(() => {
    const handleToggleRightExpand = () => {
      if (!isCompactViewport) {
        setIsRightPaneExpanded((v) => !v);
      }
    };
    window.addEventListener('captain-toggle-right-expand', handleToggleRightExpand);
    return () => window.removeEventListener('captain-toggle-right-expand', handleToggleRightExpand);
  }, [isCompactViewport]);

  const activeWorktree = useMemo(
    () => (isCrewView ? resolveCrewWorktreeRecord(activeJam, worktrees) : null),
    [isCrewView, activeJam, worktrees],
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

  const repoInfo = useWorkspaceGitProbe({
    jamId: activeJam.id,
    jamStatus: activeJam.status,
    lastEventSeq,
    boundWorkspacePath,
    worktree: activeWorktree,
    subView,
    gitRefreshTick,
  });

  const canShowDiffTab = Boolean(activeWorktree || repoInfo?.isGit);
  const displayedChangeCount = Math.max(repoInfo?.dirtyCount ?? 0, diffFilesCount ?? 0);

  useEffect(() => {
    if (subView === 'diff' && !canShowDiffTab) {
      onSubViewChange('chat');
    }
  }, [subView, canShowDiffTab, onSubViewChange]);

  const currentMode = resolveEffectiveAcpMode(activeJam, settings) as AcpMode;

  const {
    handleSelectMode,
    handleReleaseCrewPerson,
    handleDeleteCrew: handleDeleteActiveCrew,
  } = useCrewMenuActions({
    jam: activeJam,
    currentMode,
    setMoreMenuOpen,
    setConfirmDeleteCrew,
    setMenuBusy,
    showToast,
    onAfterDelete: onBackToCaptain,
  });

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
    captainJam.finalState === 'pending_user';
  const captainHasUnread = Boolean(captainJam.unread);
  const captainVisual = resolveThreadVisualStatus({
    status: captainJam.status,
    paused: captain.paused,
    hasWorkingCrew,
    needsYou: captainNeedsYou,
    unread: captainHasUnread,
  });
  const showSplitCrewPane = Boolean(bridgeOpen && rightPaneMode === 'crew' && splitCrewJam);
  const selectMainPinnedCrew = onSelectMainTabCrew ?? onSelectCrew;

  const openRightCrewTabs = useMemo(() => {
    if (!openRightCrewIds.length) return [] as Jam[];
    const crewById = new Map(crewList.map((c) => [c.id, c]));
    const result: Jam[] = [];
    for (const id of openRightCrewIds) {
      const jam = crewById.get(id);
      if (jam) result.push(jam);
    }
    return result;
  }, [crewList, openRightCrewIds]);

  const handleRequestOpenBridge = useCallback(
    (tab?: BridgeTab) => {
      onOpenBridge(tab);
    },
    [onOpenBridge],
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
        const targetId = resolveGenUiCrewTarget(crewList, action.crewId, action.crewCode);
        if (targetId) onSelectCrew(targetId, Boolean(action.openDiff));
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'open_file') {
        void openGenUiFilePath(
          action.path,
          boundWorkspacePath || captain.defaultWorkspacePath,
          captain.driveDir,
        ).catch((err) => {
          showToast({
            tone: 'error',
            message: `打开文件失败：${err instanceof Error ? err.message : String(err)}`,
          });
        });
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'copy') {
        void copyTextSafe(action.text).then((ok) => {
          if (ok) {
            showToast({ tone: 'success', message: '已复制到剪贴板' });
          } else {
            showToast({ tone: 'warning', message: '复制失败，请手动选中复制' });
          }
        });
        onGenUiAction?.(action);
        return;
      }
      if (action.type === 'fill_prompt' || action.type === 'send_prompt') {
        const routedAction = { ...action, targetJamId: captain.jamId };
        if (isCrewView) {
          onBackToCaptain();
          window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent('captain-genui-action', { detail: routedAction }));
          }, 40);
        } else {
          window.dispatchEvent(new CustomEvent('captain-genui-action', { detail: routedAction }));
        }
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

  // Ctrl+Shift+S / Cmd+Shift+S shortcut for dispatching a new crew member
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== 's') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          target.closest('[contenteditable="true"]'))
      ) {
        return;
      }
      if (document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      onOpenDispatchCrew();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onOpenDispatchCrew]);

  const pendingTaskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled').length,
    [tasks],
  );

  const captainActiveWorktrees = useMemo(
    () =>
      worktrees.filter(
        (w) =>
          w.status === 'active' &&
          (w.captainId === captain.jamId ||
            crewList.some((c) => c.id === w.jamId || c.worktreeId === w.id)),
      ),
    [captain.jamId, crewList, worktrees],
  );

  const paneMenuSurfaces = useMemo<PanePickerItem[]>(() => {
    const isBridgeActive = bridgeOpen && (rightPaneMode ?? 'bridge') === 'bridge';
    return [
      {
        id: 'overview',
        label: '概览',
        icon: <IconOverview size={14} />,
        checked: isBridgeActive && bridgeTab === 'overview',
        keywords: ['overview', 'digest', '概览'],
        onSelect: () => handleRequestOpenBridge('overview'),
      },
      {
        id: 'tasks',
        label: '议题',
        icon: <IconCheckSquare size={14} />,
        badge: pendingTaskCount > 0 ? String(pendingTaskCount) : undefined,
        checked: isBridgeActive && bridgeTab === 'tasks',
        keywords: ['tasks', 'issues', '任务', '议题'],
        onSelect: () => handleRequestOpenBridge('tasks'),
      },
      {
        id: 'files',
        label: '云盘',
        icon: <IconFile size={14} />,
        checked: isBridgeActive && bridgeTab === 'drive',
        keywords: ['drive', 'files', 'notes', '文件', '云盘'],
        onSelect: () => handleRequestOpenBridge('drive'),
      },
      {
        id: 'artifacts',
        label: '产物',
        icon: <IconSparkles size={14} />,
        checked: isBridgeActive && bridgeTab === 'artifacts',
        keywords: ['artifacts', 'genui', '产物'],
        onSelect: () => handleRequestOpenBridge('artifacts'),
      },
    ];
  }, [
    bridgeOpen,
    bridgeTab,
    handleRequestOpenBridge,
    pendingTaskCount,
    rightPaneMode,
  ]);

  const paneMenuQuickActions = useMemo<PanePickerItem[]>(
    () => [
      {
        id: 'dispatch-crew',
        label: '派发新船员',
        icon: <IconPlus size={13.5} />,
        shortcut: isMacOS() ? '⌘⇧S' : 'Ctrl+Shift+S',
        keywords: ['crew', 'subagent', 'dispatch', '新建', '派发'],
        onSelect: () => onOpenDispatchCrew(),
      },
    ],
    [onOpenDispatchCrew],
  );

  const paneMenuDrilldowns = useMemo<PanePickerDrilldown[]>(() => {
    const sortedCrews = [...crewList].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    const crewItems: PanePickerItem[] = sortedCrews.map((crew) => {
      const crewDesc = (crew.title && crew.title !== crew.code ? crew.title : crew.lastSummary) || '后台会话';
      const badge =
        crew.status === 'working'
          ? '运行中'
          : crew.status === 'waiting'
            ? '待审批'
            : crew.status === 'archived' || crew.settledAt
              ? '已归档'
              : undefined;
      return {
        id: crew.id,
        label: crew.code,
        description: crewDesc,
        icon:
          crew.status === 'working' ? (
            <DotMatrix3x3 state="working" tone="muted" />
          ) : (
            <IconThread size={13} />
          ),
        badge,
        checked: activeJam.id === crew.id,
        keywords: [crew.code, crewDesc, crew.model || ''],
        onSelect: () => onPinCrewTab(captain.jamId, crew.id),
      };
    });

    const wtItems: PanePickerItem[] = captainActiveWorktrees.map((wt) => {
      const matchingCrew = crewList.find((c) => c.id === wt.jamId || c.worktreeId === wt.id);
      return {
        id: wt.id,
        label: wt.branch,
        description: matchingCrew
          ? `${matchingCrew.code}${matchingCrew.title ? ` · ${matchingCrew.title}` : ''}`
          : pathBasename(wt.wtPath) || wt.wtPath,
        icon: <IconGitMerge size={13} />,
        keywords: [wt.branch, wt.wtPath, matchingCrew?.code || ''],
        onSelect: () => {
          if (matchingCrew) {
            onPinCrewTab(captain.jamId, matchingCrew.id);
            onSelectCrew(matchingCrew.id, true);
          } else {
            onSubViewChange('diff');
            setGitRefreshTick((n) => n + 1);
          }
        },
      };
    });

    return [
      {
        id: 'all-crew-chats',
        label: '所有船员会话',
        icon: <IconThread size={13.5} />,
        count: crewItems.length,
        searchPlaceholder: '搜索船员代号或任务',
        emptyText: '尚未派发船员会话',
        items: crewItems,
      },
      {
        id: 'active-branches',
        label: '活跃分支',
        icon: <IconGitMerge size={13.5} />,
        count: wtItems.length,
        searchPlaceholder: '搜索 Worktree 分支名',
        emptyText: '当前暂无活跃分支',
        items: wtItems,
      },
    ];
  }, [
    activeJam.id,
    captain.jamId,
    captainActiveWorktrees,
    crewList,
    onPinCrewTab,
    onSelectCrew,
    onSubViewChange,
  ]);

  const paneMenuSubagents = useMemo<PanePickerSubagentItem[]>(() => {
    const activeCrews = crewList
      .filter((c) => c.status !== 'archived' && !c.settledAt)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return activeCrews.map((crew) => {
      const crewHasAsk = (liveAsksByJamId.get(crew.id) ?? 0) > 0;
      const crewVisual = resolveThreadVisualStatus({
        status: crew.status,
        needsYou: crewHasAsk || crew.finalState === 'pending_user',
        unread: Boolean(crew.unread),
      });
      const desc =
        (crew.title && crew.title !== crew.code ? crew.title : crew.lastSummary) ||
        '后台船员会话';
      const isRemoteCloud = crew.executionTarget === 'remote_ssh';
      const isReviewer = crew.crewRole === 'reviewer';
      return {
        id: crew.id,
        code: crew.code,
        description: desc,
        icon: crewVisual.dotGrid ? (
          <DotMatrix3x3 state={crewVisual.dotGrid} tone="muted" />
        ) : (
          <IconThread size={13} />
        ),
        checked: activeJam.id === crew.id,
        unread: crewVisual.showAttentionDot,
        badge:
          isReviewer || isRemoteCloud ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              {isReviewer && <IconShield size={11} />}
              {isRemoteCloud && <IconCloud size={11} />}
            </span>
          ) : undefined,
        onSelect: () => onPinCrewTab(captain.jamId, crew.id),
        onSplit: onSelectSplitCrew ? () => onSelectSplitCrew(crew.id, false) : undefined,
      };
    });
  }, [
    activeJam.id,
    captain.jamId,
    crewList,
    liveAsksByJamId,
    onPinCrewTab,
    onSelectSplitCrew,
  ]);

  const hasInlineSidePane = Boolean(bridgeOpen && !isCompactViewport);

  const rightCrewSlot = useRightCrewPanelSlot({
    captain,
    captainJam,
    splitCrewJam: showSplitCrewPane ? splitCrewJam : null,
    crewList,
    asks,
    worktrees,
    recentWorkspaces,
    settings,
    models,
    bridgeStatus,
    splitCrewSubView,
    onSwitchToOverview: () => onBridgeTabChange('overview'),
    onClose: onToggleBridge,
    onSplitSubViewChange: (view) => onSplitSubViewChange?.(view),
    onSelectCrew,
    onOpenMergeModal,
    onRequestArchiveCrew,
    onOpenNeedsYou,
    onOpenSettings,
    onReconnect,
    onOpenBridge: handleRequestOpenBridge,
    onGenUiAction,
    onPreviewImage,
  });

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
        hasInlineSidePane && isRightPaneExpanded ? 'is-right-expanded' : ''
      }`}
      style={
        hasInlineSidePane && !isRightPaneExpanded && hasCustomRightPaneWidth
          ? ({ '--right-panel-width': `${rightPaneWidth}px` } as React.CSSProperties)
          : undefined
      }
    >
      {/* Unified Panel Main Tile */}
      <section className="capy-main-card">
        {/* 44px Capy-style Internal Pane Header */}
        <header
          className={`capy-card-header ${isTabDragOver ? 'is-tab-drag-over' : ''}`}
          onDragOver={handleTabBarDragOver}
          onDragLeave={handleTabBarDragLeave}
          onDrop={handleTabBarDrop}
        >
          <nav
            className={`capy-pane-tabs pane-tab-scroller ${isTabDragOver ? 'is-drag-over' : ''}`}
            role="tablist"
            aria-label="窗格会话切换"
          >
            {renamingCaptain && !isCrewView ? (
              <div className="capy-pane-tab is-captain active">
                <span className="capy-pane-tab-avatar" style={{ color: avatarPreset.color }}>
                  <CaptainAvatar
                    avatar={captain.avatar}
                    name={captain.alias}
                    size={16}
                    accentColor={captain.accentColor}
                    flat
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
                className={`capy-pane-tab is-captain ${!isCrewView ? 'active' : ''} ${headerCrewTabs.length === 0 && !isCrewView ? 'is-solo' : ''} ${captain.paused ? 'is-paused' : ''}`}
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
                    size={16}
                    accentColor={captain.accentColor}
                    flat
                  />
                </span>
                <OverflowFadeText className={`capy-pane-tab-label ${captainVisual.emphasizeTitle ? 'is-unread' : ''}`}>
                  {captain.alias}
                </OverflowFadeText>
                {captain.paused ? (
                  <span className="capy-pane-tab-state paused">暂停</span>
                ) : captainVisual.dotGrid ? (
                  <DotMatrix3x3
                    state={captainVisual.dotGrid}
                    tone={captainVisual.dotGrid === 'failed' ? 'danger' : 'muted'}
                  />
                ) : null}
                {captainVisual.showAttentionDot && (
                  <span
                    className="unread-blue-dot"
                    title={
                      captainSelfAsksCount > 0
                        ? `${captainSelfAsksCount} 条待审批`
                        : captainHasUnread
                          ? '未读消息'
                          : '等待你的回复或确认'
                    }
                    aria-label="待你处理"
                  />
                )}
              </button>
            )}

            {headerCrewTabs.map((crew) => {
              const isActiveCrew = isCrewView && activeJam.id === crew.id;
              const crewHasAsk = (liveAsksByJamId.get(crew.id) ?? 0) > 0;
              const crewVisual = resolveThreadVisualStatus({
                status: crew.status,
                needsYou: crewHasAsk || crew.finalState === 'pending_user',
                unread: Boolean(crew.unread),
              });
              const crewTitle = (crew.title && crew.title !== crew.code ? crew.title : '') || crew.code;
              const isArchivedCrew = crew.status === 'archived' || Boolean(crew.settledAt);
              const isRemoteCloud = crew.executionTarget === 'remote_ssh';
              const isReviewer = crew.crewRole === 'reviewer';
              const isDropBefore = dropTarget?.tabId === crew.id && dropTarget.pos === 'before';
              const isDropAfter = dropTarget?.tabId === crew.id && dropTarget.pos === 'after';
              return (
                <div
                  key={crew.id}
                  role="tab"
                  tabIndex={isActiveCrew ? 0 : -1}
                  aria-selected={isActiveCrew}
                  draggable={Boolean(onReorderPinnedCrewTabs)}
                  className={`capy-pane-tab is-crew is-closable ${isActiveCrew ? 'active' : ''} ${draggingCrewId === crew.id ? 'is-dragging' : ''} ${isDropBefore ? 'is-drop-before' : ''} ${isDropAfter ? 'is-drop-after' : ''}`}
                  title={formatCrewTabTitle(crew)}
                  onClick={() => selectMainPinnedCrew(crew.id, false)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      selectMainPinnedCrew(crew.id, false);
                    }
                  }}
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
                      label: crewTitle,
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
                  {crewVisual.dotGrid ? (
                    <DotMatrix3x3
                      state={crewVisual.dotGrid}
                      tone={crewVisual.dotGrid === 'failed' ? 'danger' : 'muted'}
                    />
                  ) : isArchivedCrew ? (
                    <IconArchive size={14} className="capy-pane-tab-icon" />
                  ) : (
                    <IconThread size={14} className="capy-pane-tab-icon" />
                  )}
                  <OverflowFadeText className={`capy-pane-tab-label ${crewVisual.emphasizeTitle ? 'is-unread' : ''}`}>
                    {crewTitle}
                  </OverflowFadeText>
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
                  {crewVisual.showAttentionDot && (
                    <span className="unread-blue-dot" aria-label="待你处理" />
                  )}
                  <span className="capy-pane-tab-close-mask mask-fade-l">
                    <button
                      type="button"
                      tabIndex={-1}
                      className="capy-pane-tab-close"
                      title="从顶部移除标签（不删除船员）"
                      aria-label={`关闭 ${crewTitle} 标签`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onUnpinCrewTab(crew.id);
                      }}
                    >
                      <IconClose size={14} />
                    </button>
                  </span>
                </div>
              );
            })}
          </nav>

          <PaneAddMenu
            title={captain.alias}
            triggerTitle="打开工作区视图、派发新船员或切换子智能体"
            triggerLabel="打开工作区面板或会话"
            surfaces={paneMenuSurfaces}
            quickActions={paneMenuQuickActions}
            drilldownGroupLabel="小队"
            drilldowns={paneMenuDrilldowns}
            subagentsLabel="子智能体"
            subagents={paneMenuSubagents}
            subagentsEmptyText="暂无活跃船员，点击「派发新船员」即可创建"
          />

          {/* Right Quiet Action Cluster */}
          <div className="capy-card-actions">
            <HeaderCostPill jam={activeJam} />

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
                  setConfirmDeleteCrew(false);
                }}
              >
                <IconMoreH size={14} />
              </button>

              <AnchoredPortalMenu
                open={moreMenuOpen}
                anchorRef={moreMenuRef}
                align="right"
                ariaLabel="工作区更多操作"
                onClose={() => {
                  setMoreMenuOpen(false);
                  setConfirmDeleteCrew(false);
                }}
              >
                  <PermissionModeMenuSection
                    targetLabel={isCrewView ? activeJam.code : captain.alias}
                    currentMode={currentMode}
                    onSelectMode={(mode) => void handleSelectMode(mode)}
                  />

                  {isCrewView ? (
                    <CrewOperationsMenuItems
                      jam={activeJam}
                      canShowDiffTab={canShowDiffTab}
                      subView={subView}
                      wtActive={wtActive}
                      worktree={activeWorktree}
                      isArchived={activeJam.status === 'archived' || Boolean(activeJam.settledAt)}
                      confirmDeleteCrew={confirmDeleteCrew}
                      onCloseMenu={() => setMoreMenuOpen(false)}
                      onReleasePerson={() => void handleReleaseCrewPerson()}
                      onToggleDiff={() => {
                        setMoreMenuOpen(false);
                        onSubViewChange(subView === 'diff' ? 'chat' : 'diff');
                        setGitRefreshTick((n) => n + 1);
                      }}
                      onOpenMerge={() => {
                        if (activeWorktree) onOpenMergeModal(activeWorktree, activeJam);
                      }}
                      onRequestArchive={() => onRequestArchiveCrew(activeJam)}
                      onSetConfirmDelete={setConfirmDeleteCrew}
                      onDeleteCrew={() => void handleDeleteActiveCrew()}
                    />
                  ) : (
                    <>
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
                          <span>
                            {subView === 'diff'
                              ? '返回对话视图'
                              : `打开代码变更 Diff${displayedChangeCount > 0 ? ` (${displayedChangeCount})` : ''}`}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        className="capy-menu-item"
                        onClick={() => void handleBindWorkspace()}
                      >
                        <IconFolder size={13} />
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
                          <span>{boundWorkspacePath ? '更换项目目录…' : '绑定项目目录…'}</span>
                          <OverflowFadeText className="capy-menu-item-desc">
                            {boundWorkspacePath
                              ? pathBasename(boundWorkspacePath) || boundWorkspacePath
                              : '尚未绑定本地代码目录'}
                          </OverflowFadeText>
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
              </AnchoredPortalMenu>
            </div>

            {hasInlineSidePane && !isRightPaneExpanded && (
              <button
                type="button"
                className="capy-header-icon-btn"
                title="最大化左侧主窗格"
                aria-label="最大化左侧主窗格"
                onClick={onToggleBridge}
              >
                <IconExpand size={14} />
              </button>
            )}

            {/* Right Panel Toggle (shown when collapsed; expanded panel owns its own collapse toggle) */}
            {!bridgeOpen && (
              <button
                type="button"
                className="capy-header-icon-btn capy-bridge-toggle"
                title="展开右侧面板"
                aria-label="展开右侧面板"
                onClick={onToggleBridge}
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
              events={events}
              asks={asks}
              worktree={activeWorktree}
              recentWorkspaces={recentWorkspaces}
              excludeAskJamId={showSplitCrewPane && splitCrewJam ? splitCrewJam.id : null}
              settings={settings}
              models={models}
              bridgeStatus={bridgeStatus}
              isCrewView={isCrewView}
              workspaceBranch={repoInfo?.branch ?? null}
              onBindWorkspace={!isCrewView ? handleBindWorkspace : undefined}
              onSelectCrew={onSelectCrew}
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

      {/* Drawer Backdrop ONLY on truly narrow viewports (< 680px / insufficient split width) */}
      {bridgeOpen && isCompactViewport && (
        <div
          className="capy-drawer-backdrop"
          onClick={onToggleBridge}
          aria-hidden="true"
        />
      )}

      {/* Unified Right Split Pane (Overview / Tasks / Drive / Artifacts + Crew Tabs) */}
      {hasInlineSidePane && !isRightPaneExpanded && (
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
      {bridgeOpen && (
        <Suspense
          fallback={
            <aside className={`capy-side-card bridge-panel ${isCompactViewport ? 'is-drawer' : ''}`}>
              <div className="capy-side-body">
                <div className="capy-rp-empty">正在加载右侧面板…</div>
              </div>
            </aside>
          }
        >
          <LazyBridgePanel
            captain={captain}
            captainJam={captainJam}
            crewList={crewList}
            tasks={tasks}
            asks={asks}
            worktrees={worktrees}
            activeTab={bridgeTab}
            openBridgeTabs={openBridgeTabs}
            rightPaneMode={rightPaneMode}
            openCrewTabs={openRightCrewTabs}
            activeCrewJam={splitCrewJam}
            crewHeaderActions={rightCrewSlot.headerActions}
            crewBody={rightCrewSlot.body}
            isDrawer={isCompactViewport}
            isExpanded={isRightPaneExpanded}
            onToggleExpand={() => setIsRightPaneExpanded((v) => !v)}
            onTabChange={onBridgeTabChange}
            onCloseBridgeTab={onCloseBridgeTab}
            onSelectCrewTab={(crewJamId, openDiff) => {
              if (onSelectSplitCrew) {
                onSelectSplitCrew(crewJamId, openDiff);
              } else {
                onSelectCrew(crewJamId, openDiff);
              }
            }}
            onCloseCrewTab={onCloseRightCrewTab}
            onOpenCrewStandalone={(crewJamId) => selectMainPinnedCrew(crewJamId, false)}
            onFocusMainThread={onBackToCaptain}
            onClose={onToggleBridge}
            onSelectCrew={onSelectCrew}
            onOpenDispatchCrew={onOpenDispatchCrew}
            onRequestArchiveCrew={onRequestArchiveCrew}
            onGenUiAction={handleBridgeGenUiAction}
            onPreviewImage={onPreviewImage}
          />
        </Suspense>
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
   Unified Right Panel Crew Tab Controller (Actions + Body inside BridgePanel)
   ========================================================================== */

function useRightCrewPanelSlot(params: {
  captain: CaptainMeta;
  captainJam: Jam;
  splitCrewJam: Jam | null;
  crewList: Jam[];
  events?: EventRecord[];
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  recentWorkspaces?: WorkspaceOption[];
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  splitCrewSubView: 'chat' | 'diff';
  onSwitchToOverview: () => void;
  onClose: () => void;
  onSplitSubViewChange: (view: 'chat' | 'diff') => void;
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenMergeModal: (worktree: WorktreeRecord, crewJam: Jam) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onReconnect: () => void;
  onOpenBridge: (tab?: BridgeTab) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}): { headerActions: React.ReactNode; body: React.ReactNode } {
  const {
    captain,
    captainJam,
    splitCrewJam,
    crewList,
    events,
    asks,
    worktrees,
    recentWorkspaces,
    settings,
    models,
    bridgeStatus,
    splitCrewSubView,
    onSwitchToOverview,
    onClose,
    onSplitSubViewChange,
    onSelectCrew,
    onOpenMergeModal,
    onRequestArchiveCrew,
    onOpenNeedsYou,
    onOpenSettings,
    onReconnect,
    onOpenBridge,
    onGenUiAction,
    onPreviewImage,
  } = params;

  const { showToast } = useToast();
  const targetJam = splitCrewJam ?? captainJam;
  const subscribedLastEventSeq = useJamLatestEventSeq(
    events === undefined && splitCrewJam ? splitCrewJam.id : null,
  );
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [confirmDeleteCrew, setConfirmDeleteCrew] = useState(false);
  const [menuBusy, setMenuBusy] = useState(false);
  const [unarchiving, setUnarchiving] = useState(false);
  const [diffFilesCount, setDiffFilesCount] = useState<number | null>(null);
  const [gitRefreshTick, setGitRefreshTick] = useState(0);
  const moreMenuRef = useRef<HTMLDivElement>(null);

  const lastEventSeq =
    events !== undefined ? (events.length > 0 ? events[events.length - 1].seq : 0) : subscribedLastEventSeq;

  useEffect(() => {
    setMoreMenuOpen(false);
    setConfirmDeleteCrew(false);
    setDiffFilesCount(null);
  }, [splitCrewJam?.id, captain.jamId]);

  const splitCrewWorktree = useMemo(
    () => (splitCrewJam ? resolveCrewWorktreeRecord(splitCrewJam, worktrees) : null),
    [splitCrewJam, worktrees],
  );

  const splitBoundWorkspacePath = useMemo(() => {
    if (!splitCrewJam) return '';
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
  }, [splitCrewJam, captain.defaultWorkspacePath, captain.driveDir]);

  const repoInfo = useWorkspaceGitProbe({
    jamId: splitCrewJam ? splitCrewJam.id : null,
    jamStatus: targetJam.status,
    lastEventSeq,
    boundWorkspacePath: splitBoundWorkspacePath,
    worktree: splitCrewWorktree,
    subView: splitCrewSubView,
    gitRefreshTick,
  });

  const canShowDiffTab = Boolean(splitCrewWorktree || repoInfo?.isGit);
  const displayedChangeCount = Math.max(repoInfo?.dirtyCount ?? 0, diffFilesCount ?? 0);

  useEffect(() => {
    if (splitCrewJam && splitCrewSubView === 'diff' && !canShowDiffTab) {
      onSplitSubViewChange('chat');
    }
  }, [splitCrewJam, splitCrewSubView, canShowDiffTab, onSplitSubViewChange]);

  const splitCrewAsks = useMemo(
    () => (splitCrewJam ? asks.filter((a) => a.jamId === splitCrewJam.id) : []),
    [asks, splitCrewJam],
  );

  const currentMode = resolveEffectiveAcpMode(targetJam, settings) as AcpMode;

  const {
    handleSelectMode,
    handleReleaseCrewPerson,
    handleDeleteCrew,
  } = useCrewMenuActions({
    jam: targetJam,
    currentMode,
    setMoreMenuOpen,
    setConfirmDeleteCrew,
    setMenuBusy,
    showToast,
    onAfterDelete: () => {
      if (!splitCrewJam) return;
      const remaining = crewList.some(
        (c) => c.id !== splitCrewJam.id && c.status !== 'archived' && !c.settledAt,
      );
      if (remaining) {
        onSwitchToOverview();
      } else {
        onClose();
      }
    },
  });

  const handleUnarchiveCrew = useCallback(async () => {
    if (!splitCrewJam || unarchiving) return;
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
  }, [showToast, splitCrewJam, unarchiving]);

  const handleDiffRefreshed = useCallback((count: number) => {
    setDiffFilesCount(count);
  }, []);

  if (!splitCrewJam) {
    return { headerActions: null, body: null };
  }

  const isArchived = splitCrewJam.status === 'archived' || Boolean(splitCrewJam.settledAt);
  const wtActive = Boolean(splitCrewWorktree && splitCrewWorktree.status === 'active');

  const headerActions = (
    <>
      {isArchived && (
        <button
          type="button"
          className="capy-rp-mini-btn ghost"
          disabled={unarchiving}
          title="恢复该船员到活跃列表"
          onClick={() => void handleUnarchiveCrew()}
        >
          <IconUndo size={12.5} />
          <span>{unarchiving ? '恢复中…' : '恢复'}</span>
        </button>
      )}

      <HeaderCostPill jam={splitCrewJam} />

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
            setConfirmDeleteCrew(false);
          }}
        >
          <IconMoreH size={14} />
        </button>

        <AnchoredPortalMenu
          open={moreMenuOpen}
          anchorRef={moreMenuRef}
          align="right"
          ariaLabel="右侧船员更多操作"
          onClose={() => {
            setMoreMenuOpen(false);
            setConfirmDeleteCrew(false);
          }}
        >
          <PermissionModeMenuSection
            targetLabel={splitCrewJam.code}
            currentMode={currentMode}
            onSelectMode={(mode) => void handleSelectMode(mode)}
          />
          <CrewOperationsMenuItems
            jam={splitCrewJam}
            canShowDiffTab={canShowDiffTab}
            subView={splitCrewSubView}
            wtActive={wtActive}
            worktree={splitCrewWorktree}
            isArchived={isArchived}
            confirmDeleteCrew={confirmDeleteCrew}
            onCloseMenu={() => setMoreMenuOpen(false)}
            onReleasePerson={() => void handleReleaseCrewPerson()}
            onToggleDiff={() => {
              setMoreMenuOpen(false);
              onSplitSubViewChange(splitCrewSubView === 'diff' ? 'chat' : 'diff');
              setGitRefreshTick((n) => n + 1);
            }}
            onOpenMerge={() => {
              if (splitCrewWorktree) onOpenMergeModal(splitCrewWorktree, splitCrewJam);
            }}
            onUnarchive={() => void handleUnarchiveCrew()}
            onRequestArchive={() => onRequestArchiveCrew(splitCrewJam)}
            onSetConfirmDelete={setConfirmDeleteCrew}
            onDeleteCrew={() => void handleDeleteCrew()}
          />
        </AnchoredPortalMenu>
      </div>
    </>
  );

  const body =
    splitCrewSubView === 'diff' && canShowDiffTab ? (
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
        events={events}
        asks={splitCrewAsks}
        worktree={splitCrewWorktree}
        recentWorkspaces={recentWorkspaces}
        settings={settings}
        models={models}
        bridgeStatus={bridgeStatus}
        isCrewView={true}
        workspaceBranch={repoInfo?.branch ?? null}
        onSelectCrew={onSelectCrew}
        onOpenBridge={(tab) => onOpenBridge(tab ?? 'overview')}
        onGenUiAction={onGenUiAction}
        onPreviewImage={onPreviewImage}
        onOpenNeedsYou={onOpenNeedsYou}
        onOpenSettings={onOpenSettings}
        onReconnect={onReconnect}
      />
    );

  return { headerActions, body };
}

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
  const [loading, setLoading] = useState(true);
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
    const unregisterEscape = registerEscapeHandler(() => {
      setReviewMenuOpen(false);
      return true;
    });
    document.addEventListener('mousedown', handleMouseDown);
    return () => {
      unregisterEscape();
      document.removeEventListener('mousedown', handleMouseDown);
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
      className="capy-diff-view"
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
        <span className="capy-diff-branch-tag">
          <IconBranch size={11.5} />
          <span>{diff?.branch || worktree?.branch || 'HEAD'}</span>
        </span>
        {worktree && (
          <span className="capy-diff-meta-tag">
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
              className={`capy-diff-review-tag ${reviewMeta.className}`}
              title={reviewSummaryText || reviewMeta.defaultTitle}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
            >
              {effectiveReviewStatus === 'running' ? (
                <DotMatrix3x3 state="working" tone="muted" />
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
            {onOpenMergeModal && (() => {
              const noDiffToMerge = Boolean(diff && diff.files.length === 0);
              return (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={loading || hasConflicts || noDiffToMerge}
                  title={
                    hasConflicts
                      ? '存在合并冲突，请先派回船员 Rebase 或手动解决冲突'
                      : noDiffToMerge
                        ? '当前无新增代码变更，可直接点击「放弃并回收」'
                        : '选择 Squash 或 Merge 合并'
                  }
                  onClick={onOpenMergeModal}
                >
                  合并变更…
                </button>
              );
            })()}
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
          className="capy-diff-file-list"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 2,
            overflowY: 'auto',
            padding: 6,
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
                <span className="capy-diff-status-char">
                  {f.status[0]?.toUpperCase() || 'M'}
                </span>
                <OverflowFadeText
                  className="capy-crew-title"
                  style={{ textAlign: 'left', fontFamily: 'var(--font-code)' }}
                  title={f.path}
                >
                  {f.path}
                </OverflowFadeText>
                <span style={{ fontSize: 11, color: 'var(--diff-add)' }}>+{f.additions}</span>
                <span style={{ fontSize: 11, color: 'var(--diff-del)' }}>-{f.deletions}</span>
              </button>
            ))
          ) : (
            <div className="capy-rp-empty">
              {loading ? '正在计算变更…' : '工作区干净，暂无未提交变更'}
            </div>
          )}
        </div>

        <div style={{ minHeight: 0, overflow: 'auto' }}>
          {activeFile ? (
            <PatchViewer patch={activeFile.patch} mode={viewMode} />
          ) : (
            <div className="capy-rp-empty">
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

  const { classifiedLines, isTruncated, remainingCount, totalLines } = useMemo(() => {
    const allLines = (patch || '').split('\n');
    const truncated = !showFull && allLines.length > MAX_INITIAL_PATCH_LINES;
    const slice = truncated ? allLines.slice(0, MAX_INITIAL_PATCH_LINES) : allLines;
    return {
      classifiedLines: slice.map<DiffLineEntry>((line) => ({
        kind: classifyDiffLineKind(line, false),
        text: line,
      })),
      isTruncated: truncated,
      remainingCount: allLines.length - slice.length,
      totalLines: allLines.length,
    };
  }, [patch, showFull]);

  const truncateBanner = isTruncated ? (
    <div style={{ padding: '10px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, borderTop: '1px solid var(--border-secondary)', background: 'var(--bg-secondary)' }}>
      <span style={{ fontSize: 12, color: 'var(--fg-secondary)' }}>
        单文件 Diff 较长（共 {totalLines} 行），当前仅渲染前 {MAX_INITIAL_PATCH_LINES} 行以保持流畅
      </span>
      <button type="button" className="btn sm" onClick={() => setShowFull(true)}>
        展开剩余 {remainingCount} 行
      </button>
    </div>
  ) : null;

  if (mode === 'stacked') {
    return (
      <div className="diff-stacked">
        <DiffLineList lines={classifiedLines} />
        {truncateBanner}
      </div>
    );
  }

  const leftLines: DiffLineEntry[] = [];
  const rightLines: DiffLineEntry[] = [];
  for (const item of classifiedLines) {
    if (item.kind === 'hunk') {
      leftLines.push(item);
      rightLines.push(item);
    } else if (item.kind === 'del') {
      leftLines.push(item);
      rightLines.push({ kind: 'ctx', text: ' ' });
    } else if (item.kind === 'add') {
      leftLines.push({ kind: 'ctx', text: ' ' });
      rightLines.push(item);
    } else {
      leftLines.push(item);
      rightLines.push(item);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      <div className="diff-split">
        <div style={{ borderRight: '1px solid var(--border-secondary)', minWidth: 0, overflowX: 'auto' }}>
          <DiffLineList lines={leftLines} />
        </div>
        <div style={{ minWidth: 0, overflowX: 'auto' }}>
          <DiffLineList lines={rightLines} />
        </div>
      </div>
      {truncateBanner}
    </div>
  );
});
