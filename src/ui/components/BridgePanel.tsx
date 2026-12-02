import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  type AskAnswer,
  type AskOption,
  type CaptainMeta,
  type CaptainTask,
  type DriveFileInfo,
  type EventRecord,
  type Jam,
  type JamId,
  type PendingAsk,
  type PstackStatus,
  type SkillCatalogItem,
  type SkillCategory,
  type TaskId,
  type TaskPriority,
  type TaskStatus,
  type WorktreeRecord,
} from '../../shared/protocol';
import { bridge, useJamEvents } from '../bridge';
import { formatShortcut } from '../platform';
import {
  AgentEmbedWidget,
  GenerativeHtmlWidget,
  GenerativeUiBlock,
  type GenUiHostAction,
  resolvePathAgainstBase,
} from './GenerativeUI';
import { Markdown } from './Markdown';
import type { OpenUiHostAction } from './OpenUiAdapter';
import {
  DotMatrix3x3,
  formatRelativeTime,
  IconAlertTriangle,
  IconArchive,
  IconCheck,
  IconChevDown,
  IconCode,
  IconCopy,
  IconDiff,
  IconEdit,
  IconExternalLink,
  IconFile,
  IconOverview,
  IconPlus,
  IconRefresh,
  IconRightPanel,
  IconSearch,
  IconSend,
  IconSparkles,
  IconThread,
  IconTrash,
  LiveTimer,
} from './Icons';

const LazyOpenUiBlock = React.lazy(() =>
  import('./OpenUiAdapter').then((m) => ({ default: m.OpenUiBlock })),
);

export type BridgeTab = 'overview' | 'tasks' | 'drive' | 'artifacts';

export interface BridgePanelProps {
  captain: CaptainMeta;
  captainJam: Jam;
  crewList: Jam[];
  tasks: CaptainTask[];
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  activeTab: BridgeTab;
  isDrawer?: boolean;
  canSwitchToCrewSplit?: boolean;
  splitCrewJam?: Jam | null;
  onSwitchToCrewSplit?: () => void;
  onTabChange: (tab: BridgeTab) => void;
  onClose: () => void;
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenDispatchCrew: (defaultTaskId?: TaskId) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

const TASK_GROUPS: Array<{ status: TaskStatus; label: string }> = [
  { status: 'needs_you', label: '需要你' },
  { status: 'in_progress', label: '进行中' },
  { status: 'in_review', label: '待验收' },
  { status: 'waiting', label: '等待阻塞' },
  { status: 'todo', label: '待办' },
  { status: 'done', label: '已完成' },
  { status: 'canceled', label: '已取消' },
];

const CORE_DRIVE_FILES: Array<{
  path: string;
  title: string;
  roleTag: string;
  hint: string;
}> = [
  {
    path: 'AGENTS.md',
    title: 'AGENTS.md',
    roleTag: '仅船长读',
    hint: '船长职责边界、调度原则与汇报风格',
  },
  {
    path: 'CREW.md',
    title: 'CREW.md',
    roleTag: '全体船员读',
    hint: '团队代码规范、测试命令与提交约定',
  },
  {
    path: 'NOTES.md',
    title: 'NOTES.md',
    roleTag: '工作笔记',
    hint: '长期架构决策、踩坑记录与环境备注',
  },
  {
    path: 'DIGEST.md',
    title: 'DIGEST.md',
    roleTag: '简报',
    hint: '阶段性进度总结与交接摘要',
  },
];

function inferOptionDecision(opt: AskOption): 'approve' | 'deny' {
  const k = opt.kind.toLowerCase();
  const n = opt.name.toLowerCase();
  if (
    k.includes('reject') ||
    k.includes('deny') ||
    n.includes('deny') ||
    n.includes('reject') ||
    n.includes('拒绝') ||
    n.includes('取消')
  ) {
    return 'deny';
  }
  return 'approve';
}

function isAlwaysOption(opt: AskOption): boolean {
  const k = opt.kind.toLowerCase();
  const n = opt.name.toLowerCase();
  return k.includes('always') || n.includes('always') || n.includes('始终');
}

function formatPermissionOptionLabel(opt: AskOption, decision: 'approve' | 'deny'): string {
  const low = opt.name.trim().toLowerCase();
  const kind = opt.kind.trim().toLowerCase();
  if (kind.includes('allow_always') || low === 'allow always') return '始终允许';
  if (kind.includes('allow_once') || low === 'allow once' || low === 'allow') return '允许一次';
  if (kind.includes('reject_always') || low === 'reject always') return '始终拒绝';
  if (kind.includes('reject') || low === 'deny' || low === 'reject' || low === 'reject once') {
    return '拒绝';
  }
  return opt.name || (decision === 'deny' ? '拒绝' : '允许');
}

function normalizeDrivePath(p?: string | null): string {
  if (!p) return '';
  return p.trim().replace(/\\/g, '/').replace(/^\/+/, '');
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

function realRepoShortName(pathStr?: string | null, driveDir?: string | null): string {
  if (!pathStr || isCaptainDrivePath(pathStr, driveDir)) return '';
  return pathStr.split(/[\\/]/).filter(Boolean).pop() || '';
}

function extractDigestExcerpt(markdown: string): string {
  if (!markdown) return '';
  const cleanedLines = markdown
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (/^<!--.*-->$/.test(line)) return false;
      if (/^#{1,3}\s*(digest|简报|阶段简报)\s*$/i.test(line)) return false;
      return true;
    })
    .map((line) =>
      line
        .replace(/^#{1,6}\s+/, '')
        .replace(/^[-*+]\s+/, '• ')
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1'),
    );
  if (cleanedLines.length === 0) return '';
  const joined = cleanedLines.slice(0, 4).join('\n');
  return joined.length > 220 ? `${joined.slice(0, 219).trimEnd()}…` : joined;
}

/* ==========================================================================
   Capy 1:1 Precision 14px Status Ring & Priority Micro-Glyphs
   ========================================================================== */

const TaskStatusGlyph: React.FC<{ status: TaskStatus | 'ask' }> = ({ status }) => {
  if (status === 'ask' || status === 'needs_you') {
    return (
      <svg className="capy-rp-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="var(--danger)" strokeWidth="1.5" />
        <path d="M8 5V8.5" stroke="var(--danger)" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="8" cy="11" r="0.85" fill="var(--danger)" />
      </svg>
    );
  }
  if (status === 'in_progress' || status === 'in_review') {
    return (
      <svg className="capy-rp-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6" stroke="var(--success)" strokeWidth="1.5" />
        <path d="M8 2 A6 6 0 1 1 2 8 L8 8 Z" fill="var(--success)" />
      </svg>
    );
  }
  if (status === 'done') {
    return (
      <svg className="capy-rp-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="6.2" fill="var(--success)" />
        <path d="M5.2 8.2L7.1 10.1L11 6" stroke="#fff" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === 'canceled') {
    return (
      <svg className="capy-rp-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.8" stroke="var(--fg-tertiary)" strokeWidth="1.35" opacity="0.7" />
        <path d="M5.6 5.6L10.4 10.4M10.4 5.6L5.6 10.4" stroke="var(--fg-tertiary)" strokeWidth="1.35" strokeLinecap="round" opacity="0.75" />
      </svg>
    );
  }
  return (
    <svg className="capy-rp-row-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.8" stroke="var(--fg-tertiary)" strokeWidth="1.4" />
    </svg>
  );
};

const PriorityGlyph: React.FC<{ priority: TaskPriority }> = ({ priority }) => {
  if (priority === 'urgent') {
    return (
      <span className="capy-prio-icon is-urgent" title="优先级：紧急" aria-label="紧急">
        !
      </span>
    );
  }
  const activeBars = priority === 'high' ? 3 : priority === 'normal' ? 2 : 1;
  return (
    <span
      className={`capy-prio-icon is-${priority}`}
      title={`优先级：${priority === 'high' ? '高' : priority === 'normal' ? '普通' : '低'}`}
      aria-label={`优先级 ${priority === 'high' ? '高' : priority === 'normal' ? '普通' : '低'}`}
    >
      <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <rect
          x="1.5"
          y="8.5"
          width="2.4"
          height="4"
          rx="0.7"
          fill="currentColor"
          opacity={activeBars >= 1 ? 0.85 : 0.25}
        />
        <rect
          x="5.8"
          y="5.5"
          width="2.4"
          height="7"
          rx="0.7"
          fill="currentColor"
          opacity={activeBars >= 2 ? 0.85 : 0.25}
        />
        <rect
          x="10.1"
          y="2.5"
          width="2.4"
          height="10"
          rx="0.7"
          fill="currentColor"
          opacity={activeBars >= 3 ? 0.85 : 0.25}
        />
      </svg>
    </span>
  );
};

/* ==========================================================================
   BridgePanel Root (Independent Floating Rounded White Card)
   ========================================================================== */

const BridgePanelInner: React.FC<BridgePanelProps> = ({
  captain,
  captainJam,
  crewList,
  tasks,
  asks,
  worktrees,
  activeTab,
  isDrawer = false,
  canSwitchToCrewSplit = false,
  splitCrewJam = null,
  onSwitchToCrewSplit,
  onTabChange,
  onClose,
  onSelectCrew,
  onOpenDispatchCrew,
  onRequestArchiveCrew,
  onGenUiAction,
  onPreviewImage,
}) => {
  const [focusedTask, setFocusedTask] = useState<{ id: TaskId; seq: number } | null>(null);
  const [driveOpenRequest, setDriveOpenRequest] = useState<{
    path: string;
    seq: number;
    mode?: 'preview' | 'edit';
  } | null>(null);
  const [driveDirty, setDriveDirty] = useState(false);
  const [pendingTabSwitch, setPendingTabSwitch] = useState<BridgeTab | null>(null);

  useEffect(() => {
    setFocusedTask(null);
    setDriveOpenRequest(null);
    setDriveDirty(false);
    setPendingTabSwitch(null);
  }, [captain.jamId]);

  useEffect(() => {
    if (activeTab !== 'drive') {
      setDriveDirty(false);
      setPendingTabSwitch(null);
    }
  }, [activeTab]);

  const requestTabChange = useCallback(
    (nextTab: BridgeTab) => {
      if (nextTab === activeTab) return;
      if (activeTab === 'drive' && driveDirty) {
        setPendingTabSwitch(nextTab);
        return;
      }
      setPendingTabSwitch(null);
      onTabChange(nextTab);
    },
    [activeTab, driveDirty, onTabChange],
  );

  const handleJumpToTask = useCallback(
    (taskId?: TaskId) => {
      if (taskId) {
        setFocusedTask({ id: taskId, seq: Date.now() });
      }
      onTabChange('tasks');
    },
    [onTabChange],
  );

  const handleJumpToDriveFile = useCallback(
    (relPath: string, mode?: 'preview' | 'edit') => {
      setDriveOpenRequest({ path: relPath, seq: Date.now(), mode });
      onTabChange('drive');
    },
    [onTabChange],
  );

  const handleBridgeGenUiAction = useCallback(
    (action: GenUiHostAction) => {
      if (onGenUiAction) {
        onGenUiAction(action);
        return;
      }
      if (action.type === 'open_bridge_tab') {
        requestTabChange(action.tab);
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
        return;
      }
      if (action.type === 'open_file') {
        const resolved =
          resolvePathAgainstBase(action.path, captain.defaultWorkspacePath) ??
          resolvePathAgainstBase(action.path, captain.driveDir) ??
          action.path;
        void bridge.openFileInHost(resolved);
        return;
      }
      if (action.type === 'copy') {
        void navigator.clipboard?.writeText(action.text);
        return;
      }
      if (action.type === 'fill_prompt' || action.type === 'send_prompt') {
        window.dispatchEvent(new CustomEvent('captain-genui-action', { detail: action }));
      }
    },
    [
      onGenUiAction,
      requestTabChange,
      crewList,
      onSelectCrew,
      captain.defaultWorkspacePath,
      captain.driveDir,
    ],
  );

  const liveAsks = useMemo(
    () =>
      asks
        .filter((a) => a.status === 'live')
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    [asks],
  );

  const activeCrew = useMemo(
    () =>
      crewList
        .filter((c) => c.status !== 'archived' && !c.settledAt)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [crewList],
  );

  const openTaskCount = useMemo(
    () => tasks.filter((t) => t.status !== 'done' && t.status !== 'canceled').length,
    [tasks],
  );

  const hasWorkingCrew = useMemo(
    () => crewList.some((c) => c.status === 'working'),
    [crewList],
  );

  return (
    <aside
      className={`capy-side-card bridge-panel ${isDrawer ? 'is-drawer' : ''} ${activeTab === 'artifacts' ? 'has-artifacts-active' : ''}`}
    >
      {/* 44px Capy-style Flat Header Tab Row */}
      <header className="capy-side-header">
        <div className="capy-side-tabs" role="tablist" aria-label="舰桥面板">
          {canSwitchToCrewSplit && onSwitchToCrewSplit && crewList.length > 0 && (
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="capy-side-tab capy-side-tab-crew"
              title={
                splitCrewJam
                  ? `切回船员实时分屏（${splitCrewJam.code}${splitCrewJam.title ? ` · ${splitCrewJam.title}` : ''}）`
                  : '切回船员实时分屏会话'
              }
              onClick={onSwitchToCrewSplit}
            >
              {hasWorkingCrew ? <DotMatrix3x3 small /> : <IconThread size={13} />}
              <span>{splitCrewJam ? splitCrewJam.code : '船员'}</span>
              <span className="capy-side-tab-count">
                {activeCrew.length > 0 ? activeCrew.length : crewList.length}
              </span>
            </button>
          )}

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'overview'}
            className={`capy-side-tab ${activeTab === 'overview' ? 'active' : ''}`}
            onClick={() => requestTabChange('overview')}
          >
            <IconOverview size={13.5} />
            <span>概览</span>
            {liveAsks.length > 0 && (
              <span className="capy-side-tab-badge danger">{liveAsks.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tasks'}
            className={`capy-side-tab ${activeTab === 'tasks' ? 'active' : ''}`}
            onClick={() => requestTabChange('tasks')}
          >
            <span>任务</span>
            {openTaskCount > 0 && <span className="capy-side-tab-count">{openTaskCount}</span>}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'drive'}
            className={`capy-side-tab ${activeTab === 'drive' ? 'active' : ''}`}
            onClick={() => requestTabChange('drive')}
          >
            <span>Drive</span>
            {driveDirty && activeTab === 'drive' && (
              <span className="capy-tab-alert-dot" title="有未保存修改" />
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'artifacts'}
            className={`capy-side-tab ${activeTab === 'artifacts' ? 'active' : ''}`}
            onClick={() => requestTabChange('artifacts')}
            title="产物中心：查看本对话交互视图与报告文件"
          >
            <IconSparkles size={13} />
            <span>产物</span>
          </button>
        </div>

        <button
          type="button"
          className="capy-header-icon-btn"
          title="收起右侧舰桥面板"
          aria-label="收起右侧舰桥面板"
          onClick={onClose}
        >
          <IconRightPanel size={15} />
        </button>
      </header>

      {/* Unsaved Drive draft confirmation when switching tabs */}
      {pendingTabSwitch && (
        <div className="capy-drive-confirm-bar" role="alert">
          <span>当前文档有未保存修改，放弃并切换标签页？</span>
          <div style={{ display: 'inline-flex', gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="capy-rp-mini-btn danger"
              onClick={() => {
                const target = pendingTabSwitch;
                setPendingTabSwitch(null);
                setDriveDirty(false);
                onTabChange(target);
              }}
            >
              放弃并切换
            </button>
            <button
              type="button"
              className="capy-rp-mini-btn"
              onClick={() => setPendingTabSwitch(null)}
            >
              留在此页
            </button>
          </div>
        </div>
      )}

      {/* Body */}
      <div className="capy-side-body">
        {activeTab === 'overview' && (
          <BridgeOverviewTab
            captainId={captain.jamId}
            captainAlias={captain.alias}
            workspacePath={captain.defaultWorkspacePath}
            driveDir={captain.driveDir}
            liveAsks={liveAsks}
            tasks={tasks}
            activeCrew={activeCrew}
            worktrees={worktrees}
            onSelectCrew={onSelectCrew}
            onOpenDispatchCrew={onOpenDispatchCrew}
            onRequestArchiveCrew={onRequestArchiveCrew}
            onSwitchToTasks={handleJumpToTask}
            onOpenDigest={(mode) => handleJumpToDriveFile('DIGEST.md', mode)}
            onGenUiAction={handleBridgeGenUiAction}
            onPreviewImage={onPreviewImage}
          />
        )}

        {activeTab === 'tasks' && (
          <BridgeTasksTab
            captainId={captain.jamId}
            captainAlias={captain.alias}
            tasks={tasks}
            crewList={crewList}
            focusedTask={focusedTask}
            onSelectCrew={onSelectCrew}
            onOpenDispatchCrew={onOpenDispatchCrew}
          />
        )}

        {activeTab === 'drive' && (
          <BridgeDriveTab
            captain={captain}
            openRequest={driveOpenRequest}
            onDirtyChange={setDriveDirty}
            onGenUiAction={handleBridgeGenUiAction}
            onPreviewImage={onPreviewImage}
          />
        )}

        {activeTab === 'artifacts' && (
          <BridgeArtifactsTab
            captain={captain}
            captainJam={captainJam}
            crewList={crewList}
            onOpenDriveFile={(relPath, mode) => handleJumpToDriveFile(relPath, mode)}
            onGenUiAction={handleBridgeGenUiAction}
            onPreviewImage={onPreviewImage}
          />
        )}
      </div>
    </aside>
  );
};

export const BridgePanel = React.memo(BridgePanelInner);

/* ==========================================================================
   Tab 1: 概览 — DIGEST 摘要 + 需要你 + 进行中 + 活跃船员
   ========================================================================== */

const OVERVIEW_TASK_LIMIT = 10;

const BridgeOverviewTab: React.FC<{
  captainId: string;
  captainAlias: string;
  workspacePath?: string;
  driveDir?: string;
  liveAsks: PendingAsk[];
  tasks: CaptainTask[];
  activeCrew: Jam[];
  worktrees: WorktreeRecord[];
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenDispatchCrew: (defaultTaskId?: TaskId) => void;
  onRequestArchiveCrew: (crewJam: Jam) => void;
  onSwitchToTasks: (taskId?: TaskId) => void;
  onOpenDigest: (mode?: 'preview' | 'edit') => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = ({
  captainId,
  captainAlias,
  workspacePath,
  driveDir,
  liveAsks,
  tasks,
  activeCrew,
  worktrees,
  onSelectCrew,
  onOpenDispatchCrew,
  onRequestArchiveCrew,
  onSwitchToTasks,
  onOpenDigest,
  onGenUiAction,
  onPreviewImage,
}) => {
  const [busyAskId, setBusyAskId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [clarifyReplies, setClarifyReplies] = useState<Record<string, string>>({});
  const [clarifySelections, setClarifySelections] = useState<Record<string, string | null>>({});
  const [digestExcerpt, setDigestExcerpt] = useState<string>('');
  const [digestExpanded, setDigestExpanded] = useState(false);
  const [digestShowSource, setDigestShowSource] = useState(false);
  const [digestFull, setDigestFull] = useState('');
  const [collapsed, setCollapsed] = useState<{
    needsYou: boolean;
    inProgress: boolean;
    crew: boolean;
  }>({ needsYou: false, inProgress: false, crew: false });
  const [showAllInProgress, setShowAllInProgress] = useState(false);

  const loadDigest = useCallback(async () => {
    try {
      const res = await bridge.readDriveFile(captainId, 'DIGEST.md');
      const raw = (res.content ?? '').trim();
      setDigestFull(raw);
      setDigestExcerpt(extractDigestExcerpt(raw));
    } catch {
      setDigestFull('');
      setDigestExcerpt('');
    }
  }, [captainId]);

  useEffect(() => {
    setDigestExpanded(false);
    void loadDigest();
  }, [loadDigest]);

  useEffect(() => {
    return bridge.onDriveChanged((info) => {
      if (info.captainId !== captainId) return;
      const norm = normalizeDrivePath(info.path).toLowerCase();
      if (!norm || norm === 'digest.md') {
        void loadDigest();
      }
    });
  }, [captainId, loadDigest]);

  const crewById = useMemo(() => new Map(activeCrew.map((c) => [c.id, c])), [activeCrew]);
  const worktreesById = useMemo(() => new Map(worktrees.map((w) => [w.id, w])), [worktrees]);

  const needsYouTasks = useMemo(
    () =>
      tasks
        .filter((t) => t.status === 'needs_you')
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)),
    [tasks],
  );

  const inProgressTasks = useMemo(() => {
    const order: Record<string, number> = {
      in_progress: 0,
      in_review: 1,
      waiting: 2,
      todo: 3,
    };
    return tasks
      .filter(
        (t) =>
          t.status === 'in_progress' ||
          t.status === 'in_review' ||
          t.status === 'waiting' ||
          t.status === 'todo',
      )
      .sort((a, b) => {
        const diff = (order[a.status] ?? 9) - (order[b.status] ?? 9);
        if (diff !== 0) return diff;
        return Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      });
  }, [tasks]);

  const needsYouTotal = liveAsks.length + needsYouTasks.length;
  const visibleInProgress = showAllInProgress
    ? inProgressTasks
    : inProgressTasks.slice(0, OVERVIEW_TASK_LIMIT);
  const hiddenInProgressCount = Math.max(0, inProgressTasks.length - OVERVIEW_TASK_LIMIT);

  const respondQuick = async (askId: string, answer: AskAnswer) => {
    setBusyAskId(askId);
    setErrorMsg(null);
    try {
      await bridge.respondAsk(askId, answer);
      setClarifyReplies((prev) => {
        if (!(askId in prev)) return prev;
        const next = { ...prev };
        delete next[askId];
        return next;
      });
      setClarifySelections((prev) => {
        if (!(askId in prev)) return prev;
        const next = { ...prev };
        delete next[askId];
        return next;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAskId(null);
    }
  };

  const dismissQuick = async (askId: string) => {
    setBusyAskId(askId);
    setErrorMsg(null);
    try {
      await bridge.dismissAsk(askId, '舰桥概览忽略');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAskId(null);
    }
  };

  return (
    <>
      {errorMsg && <div className="error-banner">{errorMsg}</div>}

      {/* Top Digest Summary Card (DIGEST.md) */}
      <section className="capy-digest-card" aria-label="阶段简报 DIGEST.md">
        <div className="capy-digest-head">
          <IconFile size={12.5} />
          <span className="capy-digest-title">简报 · DIGEST.md</span>
          <div style={{ marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            {digestExcerpt && (
              <>
                <button
                  type="button"
                  className="capy-rp-section-action"
                  onClick={() => setDigestShowSource((v) => !v)}
                  title={digestShowSource ? '切换到 Markdown 渲染视图' : '查看 Markdown 原文'}
                >
                  {digestShowSource ? '预览' : '源码'}
                </button>
                <button
                  type="button"
                  className="capy-rp-section-action"
                  onClick={() => setDigestExpanded((v) => !v)}
                >
                  {digestExpanded ? '收起' : '展开'}
                </button>
              </>
            )}
            <button
              type="button"
              className="capy-rp-section-action"
              title="在 Drive 中查看或编辑 DIGEST.md"
              onClick={() => onOpenDigest('edit')}
            >
              编辑
            </button>
          </div>
        </div>
        {digestExcerpt ? (
          digestShowSource ? (
            <pre className={`capy-digest-body capy-digest-source ${digestExpanded ? 'is-expanded' : ''}`}>
              {digestExpanded ? digestFull : digestExcerpt}
            </pre>
          ) : (
            <div className={`capy-digest-body capy-digest-md ${digestExpanded ? 'is-expanded' : ''}`}>
              <Markdown
                text={digestExpanded ? digestFull : digestExcerpt}
                workspacePath={workspacePath}
                driveDir={driveDir}
                onGenUiAction={onGenUiAction}
                onPreviewImage={onPreviewImage}
                stateScopeKey={`digest:${captainId}`}
              />
            </div>
          )
        ) : (
          <div className="capy-digest-empty">暂无阶段简报，可点击右上角在 Drive 中查看或编辑</div>
        )}
      </section>

      {/* Section 1: 需要你 */}
      <section className="capy-rp-section">
        <button
          type="button"
          className="capy-rp-section-bar"
          onClick={() => setCollapsed((s) => ({ ...s, needsYou: !s.needsYou }))}
        >
          <span className="capy-rp-section-title">需要你</span>
          <span className="capy-rp-section-count">{needsYouTotal}</span>
          <span className={`capy-rp-section-chev ${collapsed.needsYou ? 'collapsed' : ''}`}>
            <IconChevDown size={11} />
          </span>
        </button>

        {!collapsed.needsYou && (
          <div className="capy-rp-list">
            {needsYouTotal === 0 ? (
              <div className="capy-rp-empty">暂无待你确认事项</div>
            ) : (
              <>
                {liveAsks.map((ask) => {
                  const busy = busyAskId === ask.id;
                  const targetCrew = crewById.get(ask.jamId);
                  const kindLabel =
                    ask.kind === 'dispatch_confirm'
                      ? '派发确认'
                      : ask.kind === 'clarify'
                        ? '澄清提问'
                        : '权限审批';
                  const detailLine = ask.command || ask.description || '';
                  const clarifyText = clarifyReplies[ask.id] ?? '';
                  const clarifyOptId = clarifySelections[ask.id] ?? null;
                  const canSubmitClarify = Boolean(clarifyText.trim() || clarifyOptId);

                  return (
                    <div key={ask.id} className="capy-rp-row is-ask">
                      <TaskStatusGlyph status="ask" />
                      <div className="capy-rp-row-main">
                        <div className="capy-rp-row-title" title={ask.title || '请求确认'}>
                          {ask.title || '请求确认'}
                        </div>
                        <div className="capy-rp-row-sub" title={detailLine}>
                          <span>{kindLabel}</span>
                          <span>·</span>
                          <span>{targetCrew ? targetCrew.code : captainAlias}</span>
                          {detailLine && ask.kind !== 'clarify' && (
                            <>
                              <span>·</span>
                              <span className="mask-fade-r">{detailLine}</span>
                            </>
                          )}
                        </div>

                        {/* Clarify: preview + option chips + reply input (strictly no empty allow/deny!) */}
                        {ask.kind === 'clarify' ? (
                          <div className="capy-rp-clarify-box">
                            {ask.description && (
                              <div className="capy-rp-clarify-preview">
                                <Markdown
                                  text={ask.description}
                                  workspacePath={workspacePath}
                                  driveDir={driveDir}
                                  onGenUiAction={onGenUiAction}
                                  onPreviewImage={onPreviewImage}
                                  stateScopeKey={`ask-rp:${ask.id}`}
                                />
                              </div>
                            )}
                            {ask.options && ask.options.length > 0 && (
                              <div className="capy-rp-clarify-opts">
                                {ask.options.map((opt) => {
                                  const selected = clarifyOptId === opt.optionId;
                                  return (
                                    <button
                                      key={opt.optionId}
                                      type="button"
                                      disabled={busy}
                                      className={`capy-rp-mini-btn ${selected ? 'primary' : ''}`}
                                      title={opt.description || opt.name}
                                      onClick={() =>
                                        setClarifySelections((prev) => ({
                                          ...prev,
                                          [ask.id]: selected ? null : opt.optionId,
                                        }))
                                      }
                                    >
                                      {opt.name}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                              <input
                                className="field-input"
                                style={{ flex: 1, height: 24, padding: '0 7px', fontSize: 11.5 }}
                                placeholder="输入回复或选择上方选项…"
                                value={clarifyText}
                                disabled={busy}
                                onChange={(e) =>
                                  setClarifyReplies((prev) => ({
                                    ...prev,
                                    [ask.id]: e.target.value,
                                  }))
                                }
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.shiftKey && canSubmitClarify && !busy) {
                                    e.preventDefault();
                                    void respondQuick(ask.id, {
                                      ...(clarifyOptId ? { optionId: clarifyOptId } : {}),
                                      ...(clarifyText.trim() ? { text: clarifyText.trim() } : {}),
                                    });
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="capy-rp-mini-btn primary"
                                disabled={busy || !canSubmitClarify}
                                title={
                                  canSubmitClarify
                                    ? '提交回复并唤醒会话'
                                    : '请先选择选项或输入回复内容'
                                }
                                onClick={() => {
                                  if (!canSubmitClarify) return;
                                  void respondQuick(ask.id, {
                                    ...(clarifyOptId ? { optionId: clarifyOptId } : {}),
                                    ...(clarifyText.trim() ? { text: clarifyText.trim() } : {}),
                                  });
                                }}
                              >
                                回复
                              </button>
                            </div>
                            <div className="capy-rp-ask-actions" style={{ marginTop: 2 }}>
                              {targetCrew && (
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn ghost"
                                  onClick={() => onSelectCrew(targetCrew.id)}
                                >
                                  去对话 ({targetCrew.code})
                                </button>
                              )}
                              <button
                                type="button"
                                className="capy-rp-mini-btn ghost"
                                disabled={busy}
                                onClick={() => void dismissQuick(ask.id)}
                              >
                                忽略
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="capy-rp-ask-actions">
                            {ask.kind === 'permission' && ask.options.length > 0 ? (
                              <>
                                {ask.options.map((opt) => {
                                  const decision = inferOptionDecision(opt);
                                  const always = isAlwaysOption(opt);
                                  const label = formatPermissionOptionLabel(opt, decision);
                                  return (
                                    <button
                                      key={opt.optionId}
                                      type="button"
                                      className={`capy-rp-mini-btn ${
                                        decision === 'deny'
                                          ? 'danger'
                                          : always
                                            ? ''
                                            : 'primary'
                                      }`}
                                      title={
                                        always
                                          ? '本次会话内自动放行同类操作'
                                          : opt.description || label
                                      }
                                      disabled={busy}
                                      onClick={() =>
                                        void respondQuick(ask.id, {
                                          decision,
                                          optionId: opt.optionId,
                                        })
                                      }
                                    >
                                      {label}
                                    </button>
                                  );
                                })}
                              </>
                            ) : (
                              <>
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn danger"
                                  disabled={busy}
                                  onClick={() => void respondQuick(ask.id, { decision: 'deny' })}
                                >
                                  拒绝
                                </button>
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn primary"
                                  disabled={busy}
                                  onClick={() => void respondQuick(ask.id, { decision: 'approve' })}
                                >
                                  {ask.kind === 'dispatch_confirm' ? '批准派发' : '允许一次'}
                                </button>
                              </>
                            )}
                            {targetCrew && (
                              <button
                                type="button"
                                className="capy-rp-mini-btn ghost"
                                onClick={() => onSelectCrew(targetCrew.id)}
                              >
                                围观 {targetCrew.code}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="capy-rp-row-right">
                        <PriorityGlyph priority="urgent" />
                        <span className="capy-rp-row-time">
                          {formatRelativeTime(ask.createdAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {needsYouTasks.map((task) => {
                  const linkedCrew = task.assigneeCrewId
                    ? crewById.get(task.assigneeCrewId)
                    : undefined;
                  return (
                    <div
                      key={task.id}
                      className="capy-rp-row is-clickable"
                      onClick={() =>
                        linkedCrew ? onSelectCrew(linkedCrew.id) : onSwitchToTasks(task.id)
                      }
                    >
                      <TaskStatusGlyph status="needs_you" />
                      <div className="capy-rp-row-main">
                        <div className="capy-rp-row-title" title={task.title}>
                          {task.title}
                        </div>
                        <div className="capy-rp-row-sub">
                          <span>{task.code}</span>
                          <span>·</span>
                          <span className="mask-fade-r">
                            {linkedCrew ? linkedCrew.code : captainAlias}
                          </span>
                        </div>
                      </div>
                      <div className="capy-rp-row-right">
                        <PriorityGlyph priority={task.priority} />
                        <span className="capy-rp-row-time">
                          {formatRelativeTime(task.updatedAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}
      </section>

      {/* Section 2: 进行中 */}
      <section className="capy-rp-section">
        <div
          className="capy-rp-section-bar"
          role="button"
          tabIndex={0}
          onClick={() => setCollapsed((s) => ({ ...s, inProgress: !s.inProgress }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setCollapsed((s) => ({ ...s, inProgress: !s.inProgress }));
            }
          }}
        >
          <span className="capy-rp-section-title">进行中</span>
          <span className="capy-rp-section-count">{inProgressTasks.length}</span>
          <span className={`capy-rp-section-chev ${collapsed.inProgress ? 'collapsed' : ''}`}>
            <IconChevDown size={11} />
          </span>
          <button
            type="button"
            className="capy-rp-section-action"
            onClick={(e) => {
              e.stopPropagation();
              onSwitchToTasks();
            }}
          >
            全部
          </button>
        </div>

        {!collapsed.inProgress && (
          <div className="capy-rp-list">
            {inProgressTasks.length === 0 ? (
              <div className="capy-rp-empty">暂无进行中任务</div>
            ) : (
              <>
                {visibleInProgress.map((task) => {
                  const linkedCrew = task.assigneeCrewId
                    ? crewById.get(task.assigneeCrewId)
                    : undefined;
                  const crewWorking = linkedCrew?.status === 'working';
                  return (
                    <div
                      key={task.id}
                      className="capy-rp-row is-clickable"
                      onClick={() =>
                        linkedCrew ? onSelectCrew(linkedCrew.id) : onSwitchToTasks(task.id)
                      }
                    >
                      <TaskStatusGlyph status={task.status} />
                      <div className="capy-rp-row-main">
                        <div className="capy-rp-row-title" title={task.title}>
                          {task.title}
                        </div>
                        <div className="capy-rp-row-sub">
                          <span>{task.code}</span>
                          {linkedCrew ? (
                            <>
                              <span>·</span>
                              {crewWorking && <DotMatrix3x3 small />}
                              <span className="mask-fade-r">
                                {linkedCrew.code}
                                {linkedCrew.title ? ` ${linkedCrew.title}` : ''}
                              </span>
                            </>
                          ) : (
                            <span className="mask-fade-r">· {captainAlias}</span>
                          )}
                        </div>
                      </div>
                      <div className="capy-rp-row-right">
                        <PriorityGlyph priority={task.priority} />
                        <span className="capy-rp-row-time">
                          {formatRelativeTime(task.updatedAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}

                {hiddenInProgressCount > 0 && (
                  <button
                    type="button"
                    className="capy-rp-more-btn"
                    onClick={() => setShowAllInProgress((v) => !v)}
                  >
                    {showAllInProgress ? '收起' : `显示剩余 ${hiddenInProgressCount} 项`}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* Section 3: 活跃船员 */}
      <section className="capy-rp-section">
        <div
          className="capy-rp-section-bar"
          role="button"
          tabIndex={0}
          onClick={() => setCollapsed((s) => ({ ...s, crew: !s.crew }))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setCollapsed((s) => ({ ...s, crew: !s.crew }));
            }
          }}
        >
          <span className="capy-rp-section-title">活跃船员</span>
          <span className="capy-rp-section-count">{activeCrew.length}</span>
          <span className={`capy-rp-section-chev ${collapsed.crew ? 'collapsed' : ''}`}>
            <IconChevDown size={11} />
          </span>
          <button
            type="button"
            className="capy-rp-section-action"
            title="手动派发船员"
            onClick={(e) => {
              e.stopPropagation();
              onOpenDispatchCrew();
            }}
          >
            <IconPlus size={12} />
          </button>
        </div>

        {!collapsed.crew && (
          <div className="capy-rp-list">
            {activeCrew.length === 0 ? (
              <div className="capy-rp-empty">暂无活跃船员</div>
            ) : (
              activeCrew.map((crew) => {
                const wt = crew.worktreeId ? worktreesById.get(crew.worktreeId) : undefined;
                const isWorking = crew.status === 'working';
                const crewRepo = realRepoShortName(crew.workspacePath, driveDir);
                const subMeta = wt ? wt.branch : crewRepo || formatRelativeTime(crew.updatedAt);

                return (
                  <div
                    key={crew.id}
                    className="capy-rp-row is-clickable"
                    onClick={() => onSelectCrew(crew.id, false)}
                  >
                    <IconThread size={13.5} className="capy-rp-row-icon" />
                    <div className="capy-rp-row-main">
                      <div className="capy-rp-row-title" title={crew.title || crew.code}>
                        {crew.title || crew.code}
                      </div>
                      <div className="capy-rp-row-sub">
                        <span>{crew.code}</span>
                        <span>·</span>
                        <span className="mask-fade-r">{subMeta}</span>
                      </div>
                    </div>
                    <div className="capy-rp-row-right">
                      {isWorking ? (
                        <>
                          <DotMatrix3x3 small />
                          <LiveTimer startedAt={crew.activeRunStartedAt || crew.updatedAt} />
                        </>
                      ) : (
                        <>
                          <div className="capy-rp-row-hover-actions">
                            {wt && (
                              <button
                                type="button"
                                className="capy-sidebar-icon-btn"
                                title="查看 Diff"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectCrew(crew.id, true);
                                }}
                              >
                                <IconDiff size={12} />
                              </button>
                            )}
                            <button
                              type="button"
                              className="capy-sidebar-icon-btn"
                              title="归档船员"
                              onClick={(e) => {
                                e.stopPropagation();
                                onRequestArchiveCrew(crew);
                              }}
                            >
                              <IconArchive size={12} />
                            </button>
                          </div>
                          <span className="capy-rp-row-time row-time-hide">
                            {formatRelativeTime(crew.updatedAt)}
                          </span>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}
      </section>
    </>
  );
};

/* ==========================================================================
   Tab 2: 任务 — 含已取消分组、父任务/前置依赖编辑、删除二次确认、船长联动提示
   ========================================================================== */

const BridgeTasksTab: React.FC<{
  captainId: string;
  captainAlias: string;
  tasks: CaptainTask[];
  crewList: Jam[];
  focusedTask: { id: TaskId; seq: number } | null;
  onSelectCrew: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenDispatchCrew: (defaultTaskId?: TaskId) => void;
}> = ({
  captainId,
  captainAlias,
  tasks,
  crewList,
  focusedTask,
  onSelectCrew,
  onOpenDispatchCrew,
}) => {
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newPriority, setNewPriority] = useState<TaskPriority>('normal');
  const [newParentId, setNewParentId] = useState<TaskId>('');
  const [newBlockedBy, setNewBlockedBy] = useState<TaskId[]>([]);
  const [submitting, setSubmitting] = useState(false);

  const [expandedTaskId, setExpandedTaskId] = useState<TaskId | null>(null);
  const [editingTaskId, setEditingTaskId] = useState<TaskId | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editPriority, setEditPriority] = useState<TaskPriority>('normal');
  const [editParentId, setEditParentId] = useState<TaskId>('');
  const [editAssigneeCrewId, setEditAssigneeCrewId] = useState<JamId>('');
  const [editBlockedBy, setEditBlockedBy] = useState<TaskId[]>([]);
  const [savingEdit, setSavingEdit] = useState(false);

  const [confirmDeleteTaskId, setConfirmDeleteTaskId] = useState<TaskId | null>(null);
  const [deletingTaskId, setDeletingTaskId] = useState<TaskId | null>(null);

  const [commentDraft, setCommentDraft] = useState('');
  const [commentBusy, setCommentBusy] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({
    done: true,
    canceled: true,
  });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [taskNotice, setTaskNotice] = useState<string | null>(null);

  const taskRowRefs = useRef<Map<TaskId, HTMLDivElement>>(new Map());
  const noticeTimerRef = useRef<number | null>(null);

  const showNotice = useCallback((msg: string) => {
    setTaskNotice(msg);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    noticeTimerRef.current = window.setTimeout(() => {
      setTaskNotice(null);
      noticeTimerRef.current = null;
    }, 3200);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  const tasksById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const crewById = useMemo(() => new Map(crewList.map((c) => [c.id, c])), [crewList]);

  // Auto-focus & expand task when navigated from Overview
  useEffect(() => {
    if (!focusedTask) return;
    const target = tasksById.get(focusedTask.id);
    if (!target) return;
    setCollapsedGroups((prev) => (prev[target.status] ? { ...prev, [target.status]: false } : prev));
    setExpandedTaskId(target.id);
    setEditingTaskId(null);
    setConfirmDeleteTaskId(null);
    setCommentDraft('');
    const rafId = window.requestAnimationFrame(() => {
      const el = taskRowRefs.current.get(target.id);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [focusedTask, tasksById]);

  const toggleDepSelection = (list: TaskId[], id: TaskId): TaskId[] =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id];

  const startEditTask = (task: CaptainTask) => {
    setErrorMsg(null);
    setConfirmDeleteTaskId(null);
    setEditingTaskId(task.id);
    setEditTitle(task.title);
    setEditDesc(task.description ?? '');
    setEditPriority(task.priority);
    setEditParentId(task.parentId ?? '');
    setEditAssigneeCrewId(task.assigneeCrewId ?? '');
    setEditBlockedBy(task.blockedBy ? [...task.blockedBy] : []);
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    if (!title) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await bridge.createTask({
        captainId,
        title,
        description: newDesc.trim() || undefined,
        priority: newPriority,
        status: 'todo',
        parentId: newParentId || undefined,
        blockedBy: newBlockedBy.length > 0 ? newBlockedBy : undefined,
      });
      setNewTitle('');
      setNewDesc('');
      setNewPriority('normal');
      setNewParentId('');
      setNewBlockedBy([]);
      setCreating(false);
      showNotice('任务已创建，已同步通知船长');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const handleSaveTaskEdit = async (task: CaptainTask) => {
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) {
      setErrorMsg('任务标题不能为空');
      return;
    }
    setSavingEdit(true);
    setErrorMsg(null);
    try {
      const res = await bridge.updateTask({
        taskId: task.id,
        title: cleanTitle,
        description: editDesc.trim(),
        priority: editPriority,
        parentId: editParentId ? editParentId : null,
        assigneeCrewId: editAssigneeCrewId ? editAssigneeCrewId : null,
        blockedBy: editBlockedBy,
      });
      setEditingTaskId(null);
      if (res.unlockedTasks && res.unlockedTasks.length > 0) {
        showNotice(`任务已保存，已解锁 ${res.unlockedTasks.length} 个下游任务并通知船长`);
      } else {
        showNotice('任务详情已更新，已同步通知船长');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingEdit(false);
    }
  };

  const handleStatusChange = async (taskId: TaskId, nextStatus: TaskStatus) => {
    setErrorMsg(null);
    try {
      const res = await bridge.updateTask({ taskId, status: nextStatus });
      if (res.unlockedTasks && res.unlockedTasks.length > 0) {
        showNotice(`状态已更新并通知船长，同时解锁 ${res.unlockedTasks.length} 个下游任务`);
      } else {
        showNotice('任务状态已更新，已同步通知船长');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleAddComment = async (taskId: TaskId) => {
    const body = commentDraft.trim();
    if (!body) return;
    setCommentBusy(true);
    setErrorMsg(null);
    try {
      await bridge.addTaskComment({ taskId, body, authorType: 'user', authorName: '我' });
      setCommentDraft('');
      showNotice('评论已提交，已同步通知船长');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setCommentBusy(false);
    }
  };

  const handleDeleteTask = async (taskId: TaskId) => {
    setDeletingTaskId(taskId);
    setErrorMsg(null);
    try {
      await bridge.deleteTask(taskId);
      setConfirmDeleteTaskId(null);
      if (expandedTaskId === taskId) setExpandedTaskId(null);
      if (editingTaskId === taskId) setEditingTaskId(null);
      showNotice('任务已永久删除');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingTaskId(null);
    }
  };

  const canceledCount = useMemo(
    () => tasks.filter((t) => t.status === 'canceled').length,
    [tasks],
  );
  const activeTaskCount = tasks.length - canceledCount;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div className="capy-drive-toolbar">
        <span className="capy-rp-section-title" style={{ flex: 1 }}>
          任务清单 · {activeTaskCount}
          {canceledCount > 0 ? `（含 ${canceledCount} 已取消）` : ''}
        </span>
        <button
          type="button"
          className="capy-rp-mini-btn primary"
          onClick={() => {
            setErrorMsg(null);
            setCreating((v) => !v);
          }}
        >
          <IconPlus size={11.5} />
          <span>{creating ? '收起' : '新建'}</span>
        </button>
      </div>

      {errorMsg && <div className="error-banner">{errorMsg}</div>}
      {taskNotice && <div className="capy-rp-notice-bar">{taskNotice}</div>}

      {creating && (
        <form className="capy-rp-create-form" onSubmit={(e) => void handleCreateTask(e)}>
          <input
            className="field-input"
            autoFocus
            placeholder="任务标题（如：重构登录鉴权中间件）"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
          />
          <textarea
            className="field-textarea"
            rows={2}
            placeholder="验收标准或补充说明（可选）"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
          />
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
              <span>优先级</span>
              <select
                className="field-select"
                style={{ height: 26, padding: '0 6px', fontSize: 11.5 }}
                value={newPriority}
                onChange={(e) => setNewPriority(e.target.value as TaskPriority)}
              >
                <option value="urgent">紧急</option>
                <option value="high">高优先级</option>
                <option value="normal">普通</option>
                <option value="low">低优先级</option>
              </select>
            </label>
            <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
              <span>父任务（可选）</span>
              <select
                className="field-select"
                style={{ height: 26, padding: '0 6px', fontSize: 11.5 }}
                value={newParentId}
                onChange={(e) => setNewParentId(e.target.value)}
              >
                <option value="">无父任务</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.code} · {t.title}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {tasks.length > 0 && (
            <div className="form-label" style={{ gap: 4, fontSize: 11 }}>
              <span>前置依赖 blockedBy（多选，防环校验）</span>
              <div className="capy-task-dep-grid">
                {tasks.map((t) => {
                  const selected = newBlockedBy.includes(t.id);
                  return (
                    <button
                      key={t.id}
                      type="button"
                      className={`capy-task-dep-chip ${selected ? 'active' : ''}`}
                      title={t.title}
                      onClick={() => setNewBlockedBy((prev) => toggleDepSelection(prev, t.id))}
                    >
                      <span>{t.code}</span>
                      <span className="mask-fade-r">{t.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="capy-rp-mini-btn ghost"
              disabled={submitting}
              onClick={() => setCreating(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="capy-rp-mini-btn primary"
              disabled={submitting || !newTitle.trim()}
            >
              {submitting ? '创建中…' : '创建任务'}
            </button>
          </div>
        </form>
      )}

      {tasks.length === 0 ? (
        <div className="capy-rp-empty" style={{ padding: '16px 8px' }}>
          还没有任务单，可点击「新建」或在对话中让船长自动拆解任务。
        </div>
      ) : (
        TASK_GROUPS.map((group) => {
          const groupTasks = tasks.filter((t) => t.status === group.status);
          if (groupTasks.length === 0) return null;
          const isCollapsed = Boolean(collapsedGroups[group.status]);

          return (
            <section key={group.status} className="capy-rp-section">
              <button
                type="button"
                className="capy-rp-section-bar"
                onClick={() =>
                  setCollapsedGroups((prev) => ({
                    ...prev,
                    [group.status]: !prev[group.status],
                  }))
                }
              >
                <span className="capy-rp-section-title">{group.label}</span>
                <span className="capy-rp-section-count">{groupTasks.length}</span>
                <span className={`capy-rp-section-chev ${isCollapsed ? 'collapsed' : ''}`}>
                  <IconChevDown size={11} />
                </span>
              </button>

              {!isCollapsed && (
                <div className="capy-rp-list">
                  {groupTasks.map((task) => {
                    const isExpanded = expandedTaskId === task.id;
                    const isEditing = editingTaskId === task.id;
                    const isConfirmingDelete = confirmDeleteTaskId === task.id;
                    const linkedCrew = task.assigneeCrewId
                      ? crewById.get(task.assigneeCrewId)
                      : undefined;
                    const parentTask = task.parentId ? tasksById.get(task.parentId) : undefined;
                    const blockedCodes = (task.blockedBy ?? [])
                      .map((id) => tasksById.get(id)?.code || id.slice(0, 6))
                      .filter(Boolean);
                    const otherTasks = tasks.filter((t) => t.id !== task.id);

                    return (
                      <div
                        key={task.id}
                        ref={(el) => {
                          if (el) taskRowRefs.current.set(task.id, el);
                          else taskRowRefs.current.delete(task.id);
                        }}
                      >
                        <div
                          className={`capy-rp-row is-clickable ${isExpanded ? 'is-expanded' : ''}`}
                          onClick={() => {
                            const next = isExpanded ? null : task.id;
                            setExpandedTaskId(next);
                            setEditingTaskId(null);
                            setConfirmDeleteTaskId(null);
                            setCommentDraft('');
                          }}
                        >
                          <TaskStatusGlyph status={task.status} />
                          <div className="capy-rp-row-main">
                            <div
                              className="capy-rp-row-title"
                              style={
                                task.status === 'canceled'
                                  ? { textDecoration: 'line-through', opacity: 0.7 }
                                  : undefined
                              }
                              title={task.title}
                            >
                              {task.title}
                            </div>
                            <div className="capy-rp-row-sub">
                              <span>{task.code}</span>
                              {parentTask && <span>↑{parentTask.code}</span>}
                              {linkedCrew ? (
                                <>
                                  <span>·</span>
                                  {linkedCrew.status === 'working' && <DotMatrix3x3 small />}
                                  <span className="mask-fade-r">{linkedCrew.code}</span>
                                </>
                              ) : (
                                <span>· {captainAlias}</span>
                              )}
                              {blockedCodes.length > 0 && (
                                <span style={{ color: 'var(--warning)' }}>
                                  阻塞:{blockedCodes.join(',')}
                                </span>
                              )}
                              {(task.comments?.length ?? 0) > 0 && (
                                <span>· {task.comments.length} 评</span>
                              )}
                            </div>
                          </div>
                          <div className="capy-rp-row-right">
                            <PriorityGlyph priority={task.priority} />
                            <span className="capy-rp-row-time">
                              {formatRelativeTime(task.updatedAt)}
                            </span>
                          </div>
                        </div>

                        {isExpanded && (
                          <div className="capy-rp-task-detail">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              <select
                                className="field-select"
                                aria-label={`修改 ${task.code} 状态`}
                                style={{ height: 24, padding: '0 6px', fontSize: 11.5, width: 'auto' }}
                                value={task.status}
                                onChange={(e) =>
                                  void handleStatusChange(task.id, e.target.value as TaskStatus)
                                }
                              >
                                <option value="todo">待办</option>
                                <option value="in_progress">进行中</option>
                                <option value="waiting">等待阻塞</option>
                                <option value="needs_you">需要你</option>
                                <option value="in_review">待验收</option>
                                <option value="done">已完成</option>
                                <option value="canceled">已取消</option>
                              </select>

                              {task.status === 'canceled' && (
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn"
                                  onClick={() => void handleStatusChange(task.id, 'todo')}
                                >
                                  恢复待办
                                </button>
                              )}

                              <div style={{ flex: 1 }} />

                              <button
                                type="button"
                                className={`capy-rp-mini-btn ${isEditing ? 'primary' : 'ghost'}`}
                                title="编辑任务详情、父任务与前置依赖"
                                onClick={() =>
                                  isEditing ? setEditingTaskId(null) : startEditTask(task)
                                }
                              >
                                <IconEdit size={11} />
                                <span>{isEditing ? '取消编辑' : '编辑'}</span>
                              </button>

                              {linkedCrew ? (
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn ghost"
                                  onClick={() => onSelectCrew(linkedCrew.id)}
                                >
                                  围观 {linkedCrew.code}
                                </button>
                              ) : task.status !== 'done' && task.status !== 'canceled' ? (
                                <button
                                  type="button"
                                  className="capy-rp-mini-btn ghost"
                                  onClick={() => onOpenDispatchCrew(task.id)}
                                >
                                  + 派船员
                                </button>
                              ) : null}

                              {!isConfirmingDelete && (
                                <button
                                  type="button"
                                  className="capy-sidebar-icon-btn"
                                  title="删除任务"
                                  onClick={() => setConfirmDeleteTaskId(task.id)}
                                >
                                  <IconTrash size={12} />
                                </button>
                              )}
                            </div>

                            {/* Two-step inline delete confirmation (never 1-click delete) */}
                            {isConfirmingDelete && (
                              <div className="inline-confirm-group">
                                <span className="inline-confirm-label">
                                  确定永久删除 {task.code}？
                                </span>
                                <button
                                  type="button"
                                  className="btn sm danger"
                                  disabled={deletingTaskId === task.id}
                                  onClick={() => void handleDeleteTask(task.id)}
                                >
                                  {deletingTaskId === task.id ? '删除中…' : '确认删除'}
                                </button>
                                <button
                                  type="button"
                                  className="btn sm"
                                  disabled={deletingTaskId === task.id}
                                  onClick={() => setConfirmDeleteTaskId(null)}
                                >
                                  取消
                                </button>
                              </div>
                            )}

                            {/* Full inline task detail editor */}
                            {isEditing ? (
                              <div className="capy-task-edit-form">
                                <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                                  <span>标题</span>
                                  <input
                                    className="field-input"
                                    style={{ height: 28, fontSize: 12 }}
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                  />
                                </label>
                                <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                                  <span>描述</span>
                                  <textarea
                                    className="field-textarea"
                                    rows={3}
                                    style={{ fontSize: 12 }}
                                    value={editDesc}
                                    onChange={(e) => setEditDesc(e.target.value)}
                                    placeholder="任务背景与验收标准…"
                                  />
                                </label>
                                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                                  <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                                    <span>优先级</span>
                                    <select
                                      className="field-select"
                                      style={{ height: 26, padding: '0 6px', fontSize: 11.5 }}
                                      value={editPriority}
                                      onChange={(e) =>
                                        setEditPriority(e.target.value as TaskPriority)
                                      }
                                    >
                                      <option value="urgent">紧急</option>
                                      <option value="high">高优先级</option>
                                      <option value="normal">普通</option>
                                      <option value="low">低优先级</option>
                                    </select>
                                  </label>
                                  <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                                    <span>父任务</span>
                                    <select
                                      className="field-select"
                                      style={{ height: 26, padding: '0 6px', fontSize: 11.5 }}
                                      value={editParentId}
                                      onChange={(e) => setEditParentId(e.target.value)}
                                    >
                                      <option value="">无父任务（清空）</option>
                                      {otherTasks.map((t) => (
                                        <option key={t.id} value={t.id}>
                                          {t.code} · {t.title}
                                        </option>
                                      ))}
                                    </select>
                                  </label>
                                </div>
                                <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                                  <span>指派船员</span>
                                  <select
                                    className="field-select"
                                    style={{ height: 26, padding: '0 6px', fontSize: 11.5 }}
                                    value={editAssigneeCrewId}
                                    onChange={(e) => setEditAssigneeCrewId(e.target.value)}
                                  >
                                    <option value="">未指派（由船长跟进）</option>
                                    {crewList.map((c) => (
                                      <option key={c.id} value={c.id}>
                                        {c.code}
                                        {c.title ? ` · ${c.title}` : ''}
                                      </option>
                                    ))}
                                  </select>
                                </label>

                                {otherTasks.length > 0 && (
                                  <div className="form-label" style={{ gap: 4, fontSize: 11 }}>
                                    <span>前置依赖 blockedBy（多选，后端环检测）</span>
                                    <div className="capy-task-dep-grid">
                                      {otherTasks.map((t) => {
                                        const selected = editBlockedBy.includes(t.id);
                                        return (
                                          <button
                                            key={t.id}
                                            type="button"
                                            className={`capy-task-dep-chip ${selected ? 'active' : ''}`}
                                            title={t.title}
                                            onClick={() =>
                                              setEditBlockedBy((prev) =>
                                                toggleDepSelection(prev, t.id),
                                              )
                                            }
                                          >
                                            <span>{t.code}</span>
                                            <span className="mask-fade-r">{t.title}</span>
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}

                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <button
                                    type="button"
                                    className="capy-rp-mini-btn ghost"
                                    disabled={savingEdit}
                                    onClick={() => setEditingTaskId(null)}
                                  >
                                    取消
                                  </button>
                                  <button
                                    type="button"
                                    className="capy-rp-mini-btn primary"
                                    disabled={savingEdit || !editTitle.trim()}
                                    onClick={() => void handleSaveTaskEdit(task)}
                                  >
                                    <IconCheck size={11} />
                                    <span>{savingEdit ? '保存中…' : '保存修改'}</span>
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                {(parentTask || blockedCodes.length > 0) && (
                                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                                    {parentTask && (
                                      <span className="badge" title={parentTask.title}>
                                        父任务：{parentTask.code}
                                      </span>
                                    )}
                                    {blockedCodes.length > 0 && (
                                      <span className="badge warning">
                                        前置依赖：{blockedCodes.join(', ')}
                                      </span>
                                    )}
                                  </div>
                                )}

                                {task.description && (
                                  <div
                                    style={{
                                      fontSize: 12,
                                      color: 'var(--fg-secondary)',
                                      whiteSpace: 'pre-wrap',
                                      lineHeight: 1.5,
                                    }}
                                  >
                                    {task.description}
                                  </div>
                                )}
                              </>
                            )}

                            {task.comments && task.comments.length > 0 && (
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                {task.comments.map((c) => (
                                  <div key={c.id} className="capy-rp-comment">
                                    <div
                                      style={{
                                        display: 'flex',
                                        justifyContent: 'space-between',
                                        color: 'var(--fg-tertiary)',
                                        fontSize: 10.5,
                                      }}
                                    >
                                      <span>{c.authorName || c.authorType}</span>
                                      <span>{formatRelativeTime(c.createdAt)}</span>
                                    </div>
                                    <div style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
                                      {c.body}
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}

                            <div style={{ display: 'flex', gap: 5, alignItems: 'center' }}>
                              <input
                                className="field-input"
                                style={{ flex: 1, height: 26, fontSize: 12 }}
                                placeholder="添加评论或验收意见（自动同步通知船长）…"
                                value={commentDraft}
                                onChange={(e) => setCommentDraft(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' && !e.shiftKey) {
                                    e.preventDefault();
                                    void handleAddComment(task.id);
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="capy-rp-mini-btn primary"
                                style={{ height: 26 }}
                                disabled={commentBusy || !commentDraft.trim()}
                                onClick={() => void handleAddComment(task.id)}
                              >
                                <IconSend size={11} />
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })
      )}
    </div>
  );
};

/* ==========================================================================
   Tab 3: Captain Drive — 文件安全编辑 + decisions.tsv 表格预览 + 全量技能库浏览器
   ========================================================================== */

type DriveSubView = 'files' | 'skills';
type SkillFilterCategory = 'all' | SkillCategory;

type PendingDriveNav =
  | { type: 'list' }
  | { type: 'file'; path: string; mode?: 'preview' | 'edit' }
  | { type: 'view'; view: DriveSubView };

const SKILL_CATEGORY_FILTERS: Array<{ id: SkillFilterCategory; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'workflow', label: '工作流' },
  { id: 'review', label: '审查门禁' },
  { id: 'research', label: '调研解释' },
  { id: 'principle', label: '工程原则' },
  { id: 'custom', label: '自建' },
];

function parseTsvRows(raw: string): { headers: string[]; rows: string[][] } {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim().length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = lines[0].split('\t').map((cell) => cell.trim());
  const colCount = headers.length;
  const rows = lines.slice(1).map((line) => {
    const cells = line.split('\t').map((cell) => cell.trim());
    while (cells.length < colCount) cells.push('');
    return cells;
  });
  return { headers, rows };
}

function formatSkillSourceLabel(source: SkillCatalogItem['source']): string {
  if (source === 'pstack') return 'pstack';
  if (source === 'drive') return 'Drive';
  return '全局';
}

const BridgeDriveTab: React.FC<{
  captain: CaptainMeta;
  openRequest: { path: string; seq: number; mode?: 'preview' | 'edit' } | null;
  onDirtyChange: (dirty: boolean) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = ({ captain, openRequest, onDirtyChange, onGenUiAction, onPreviewImage }) => {
  const [driveView, setDriveView] = useState<DriveSubView>('files');
  const [files, setFiles] = useState<DriveFileInfo[]>([]);
  const [driveDir, setDriveDir] = useState<string>(captain.driveDir || '');
  const [loading, setLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [content, setContent] = useState('');
  const [originalContent, setOriginalContent] = useState('');
  const [tsvMode, setTsvMode] = useState<'table' | 'source'>('table');
  const [docMode, setDocMode] = useState<'preview' | 'edit'>('preview');
  const [loadingFile, setLoadingFile] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'error'; text: string } | null>(null);
  const [diskUpdatedBanner, setDiskUpdatedBanner] = useState(false);
  const [pendingNav, setPendingNav] = useState<PendingDriveNav | null>(null);

  // Skills Catalog state
  const [skills, setSkills] = useState<SkillCatalogItem[]>([]);
  const [pstackInfo, setPstackInfo] = useState<PstackStatus | null>(null);
  const [loadingSkills, setLoadingSkills] = useState(false);
  const [skillsLoadedCaptainId, setSkillsLoadedCaptainId] = useState<string | null>(null);
  const [skillQuery, setSkillQuery] = useState('');
  const [skillCategory, setSkillCategory] = useState<SkillFilterCategory>('all');
  const [activeSkill, setActiveSkill] = useState<SkillCatalogItem | null>(null);
  const [activeSkillContent, setActiveSkillContent] = useState('');
  const [skillShowSource, setSkillShowSource] = useState(false);
  const [loadingSkillDoc, setLoadingSkillDoc] = useState(false);
  const [skillDocError, setSkillDocError] = useState<string | null>(null);

  const feedbackTimerRef = useRef<number | null>(null);
  const selectedPathRef = useRef<string | null>(null);
  const isDirtyRef = useRef(false);
  const savingRef = useRef(false);

  const isDirty = selectedPath !== null && !loadError && content !== originalContent;
  const isTsvFile = Boolean(selectedPath && selectedPath.toLowerCase().endsWith('.tsv'));
  const isMarkdownFile = Boolean(selectedPath && /\.(md|markdown|mdx)$/i.test(selectedPath));
  const isHtmlFile = Boolean(selectedPath && /\.(html|htm)$/i.test(selectedPath));
  const isPreviewableDoc = isMarkdownFile || isHtmlFile;

  useEffect(() => {
    selectedPathRef.current = selectedPath;
  }, [selectedPath]);

  useEffect(() => {
    isDirtyRef.current = isDirty;
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    savingRef.current = saving;
  }, [saving]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      onDirtyChange(false);
    };
  }, [onDirtyChange]);

  const showFeedback = useCallback(
    (text: string, tone: 'info' | 'error' = 'info', autoHideMs?: number) => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
      setFeedback({ tone, text });
      if (autoHideMs && autoHideMs > 0) {
        feedbackTimerRef.current = window.setTimeout(() => {
          setFeedback(null);
          feedbackTimerRef.current = null;
        }, autoHideMs);
      }
    },
    [],
  );

  const loadFiles = useCallback(
    async (opts?: { silent?: boolean }) => {
      setLoading(true);
      if (!opts?.silent) {
        setFeedback(null);
      }
      try {
        const res = await bridge.listDriveFiles(captain.jamId);
        setFiles(res.files ?? []);
        if (res.driveDir) setDriveDir(res.driveDir);
      } catch (err) {
        if (!opts?.silent) {
          showFeedback(err instanceof Error ? err.message : String(err), 'error');
        }
      } finally {
        setLoading(false);
      }
    },
    [captain.jamId, showFeedback],
  );

  const loadSkills = useCallback(
    async (opts?: { silent?: boolean }) => {
      setLoadingSkills(true);
      if (!opts?.silent) {
        setFeedback(null);
      }
      try {
        const res = await bridge.listSkills(captain.jamId);
        setSkills(res.skills ?? []);
        setPstackInfo(res.pstack ?? null);
        setSkillsLoadedCaptainId(captain.jamId);
      } catch (err) {
        if (!opts?.silent) {
          showFeedback(err instanceof Error ? err.message : String(err), 'error');
        }
      } finally {
        setLoadingSkills(false);
      }
    },
    [captain.jamId, showFeedback],
  );

  const openSkillPreview = useCallback(
    async (item: SkillCatalogItem) => {
      setActiveSkill(item);
      setActiveSkillContent('');
      setSkillDocError(null);
      setSkillShowSource(false);
      setLoadingSkillDoc(true);
      try {
        const res = await bridge.readSkill({
          captainId: captain.jamId,
          source: item.source,
          name: item.name,
        });
        setActiveSkill(res.skill ?? item);
        setActiveSkillContent(res.content ?? '');
      } catch (err) {
        setSkillDocError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingSkillDoc(false);
      }
    },
    [captain.jamId],
  );

  const handleInsertSkillPrompt = useCallback(
    (skill: SkillCatalogItem) => {
      const cmd = `/${skill.name} `;
      window.dispatchEvent(
        new CustomEvent('captain-insert-prompt', {
          detail: { text: cmd, focus: true },
        }),
      );
      showFeedback(`已插入 /${skill.name} 到输入框`, 'info', 2200);
    },
    [showFeedback],
  );

  const openFileNow = useCallback(
    async (relPath: string, opts?: { silentFeedback?: boolean; mode?: 'preview' | 'edit' }) => {
      setDriveView('files');
      setSelectedPath(relPath);
      const lower = relPath.toLowerCase();
      setTsvMode(lower.endsWith('.tsv') ? 'table' : 'source');
      const previewable = /\.(md|markdown|mdx|html|htm)$/i.test(lower);
      setDocMode(previewable ? (opts?.mode ?? 'preview') : 'edit');
      setLoadingFile(true);
      setLoadError(null);
      setDiskUpdatedBanner(false);
      setPendingNav(null);
      if (!opts?.silentFeedback) {
        setFeedback(null);
      }
      try {
        const res = await bridge.readDriveFile(captain.jamId, relPath);
        const text = res.content ?? '';
        setContent(text);
        setOriginalContent(text);
        setLoadError(null);
      } catch (err) {
        // NEVER silently clear editor to allow overwriting the original file!
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingFile(false);
      }
    },
    [captain.jamId],
  );

  const requestOpenFile = useCallback(
    (relPath: string, mode?: 'preview' | 'edit') => {
      if (driveView === 'files' && selectedPath === relPath && !loadError) {
        if (mode) {
          const previewable = /\.(md|markdown|mdx|html|htm)$/i.test(relPath);
          setDocMode(previewable ? mode : 'edit');
        }
        return;
      }
      if (isDirtyRef.current) {
        setPendingNav({ type: 'file', path: relPath, mode });
        return;
      }
      void openFileNow(relPath, { mode });
    },
    [driveView, selectedPath, loadError, openFileNow],
  );

  const requestSwitchDriveView = useCallback(
    (nextView: DriveSubView) => {
      if (nextView === driveView) return;
      if (driveView === 'files' && isDirtyRef.current) {
        setPendingNav({ type: 'view', view: nextView });
        return;
      }
      setPendingNav(null);
      setDriveView(nextView);
    },
    [driveView],
  );

  const requestBackToList = useCallback(() => {
    if (isDirtyRef.current) {
      setPendingNav({ type: 'list' });
      return;
    }
    setSelectedPath(null);
    setLoadError(null);
    setDiskUpdatedBanner(false);
    setPendingNav(null);
  }, []);

  useEffect(() => {
    setSelectedPath(null);
    setContent('');
    setOriginalContent('');
    setLoadError(null);
    setDiskUpdatedBanner(false);
    setPendingNav(null);
    setActiveSkill(null);
    setActiveSkillContent('');
    setSkillDocError(null);
    setSkillsLoadedCaptainId(null);
    setDriveDir(captain.driveDir || '');
    void loadFiles();
  }, [captain.jamId, captain.driveDir, loadFiles]);

  useEffect(() => {
    if (driveView === 'skills' && skillsLoadedCaptainId !== captain.jamId && !loadingSkills) {
      void loadSkills();
    }
  }, [driveView, skillsLoadedCaptainId, captain.jamId, loadingSkills, loadSkills]);

  // Honor external jump requests (e.g. Overview -> DIGEST.md)
  useEffect(() => {
    if (!openRequest) return;
    requestOpenFile(openRequest.path, openRequest.mode);
  }, [openRequest, requestOpenFile]);

  // Real-time refresh on `drive_changed` push from backend / crew reports
  useEffect(() => {
    return bridge.onDriveChanged((info) => {
      if (info.captainId !== captain.jamId) return;
      void loadFiles({ silent: true });

      const curPath = selectedPathRef.current;
      if (!curPath) return;
      const changedNorm = normalizeDrivePath(info.path).toLowerCase();
      const curNorm = normalizeDrivePath(curPath).toLowerCase();
      if (!changedNorm || changedNorm === curNorm) {
        if (savingRef.current) return;
        if (isDirtyRef.current) {
          setDiskUpdatedBanner(true);
        } else {
          void openFileNow(curPath, { silentFeedback: true });
        }
      }
    });
  }, [captain.jamId, loadFiles, openFileNow]);

  const saveFile = async () => {
    if (!selectedPath || loadError || loadingFile || saving || !isDirty) return;
    setSaving(true);
    setFeedback(null);
    try {
      await bridge.writeDriveFile(captain.jamId, selectedPath, content);
      setOriginalContent(content);
      setDiskUpdatedBanner(false);
      showFeedback(`已保存 ${selectedPath}`, 'info', 2500);
      void loadFiles({ silent: true });
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  const confirmPendingNav = () => {
    const action = pendingNav;
    setPendingNav(null);
    if (!action) return;
    if (action.type === 'list') {
      setSelectedPath(null);
      setContent('');
      setOriginalContent('');
      setLoadError(null);
      setDiskUpdatedBanner(false);
    } else if (action.type === 'file') {
      void openFileNow(action.path, { mode: action.mode });
    } else if (action.type === 'view') {
      setSelectedPath(null);
      setContent('');
      setOriginalContent('');
      setLoadError(null);
      setDiskUpdatedBanner(false);
      setDriveView(action.view);
    }
  };

  const fileMap = useMemo(
    () => new Map(files.map((f) => [f.path.replace(/\\/g, '/'), f])),
    [files],
  );

  const reportFiles = useMemo(
    () =>
      files.filter(
        (f) => !f.isDir && (f.category === 'reports' || f.path.replace(/\\/g, '/').startsWith('reports/')),
      ),
    [files],
  );

  const skillAndOtherFiles = useMemo(() => {
    const coreSet = new Set(CORE_DRIVE_FILES.map((c) => c.path));
    return files.filter((f) => {
      if (f.isDir) return false;
      const norm = f.path.replace(/\\/g, '/');
      if (coreSet.has(norm)) return false;
      if (f.category === 'reports' || norm.startsWith('reports/')) return false;
      return true;
    });
  }, [files]);

  const parsedTsv = useMemo(
    () => (isTsvFile ? parseTsvRows(content) : { headers: [], rows: [] }),
    [isTsvFile, content],
  );

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return skills.filter((item) => {
      if (skillCategory !== 'all' && item.category !== skillCategory) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        (item.description ?? '').toLowerCase().includes(q) ||
        item.source.toLowerCase().includes(q)
      );
    });
  }, [skills, skillQuery, skillCategory]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, height: '100%', minHeight: 0 }}>
      {/* Top Toolbar */}
      <div className="capy-drive-toolbar">
        <span className="capy-rp-section-title" style={{ flex: 1 }}>
          Captain Drive
        </span>
        {driveView === 'files' && (
          <button
            type="button"
            className="capy-rp-mini-btn ghost"
            title="快速打开简报 DIGEST.md"
            onClick={() => requestOpenFile('DIGEST.md')}
          >
            <span>DIGEST</span>
          </button>
        )}
        <button
          type="button"
          className="capy-sidebar-icon-btn"
          title={driveView === 'files' ? '刷新 Drive 文件' : '刷新技能库'}
          disabled={driveView === 'files' ? loading : loadingSkills}
          onClick={() => (driveView === 'files' ? void loadFiles() : void loadSkills())}
        >
          <IconRefresh size={12.5} />
        </button>
        <button
          type="button"
          className="capy-rp-mini-btn ghost"
          title={driveDir || '在资源管理器打开 Drive 目录'}
          onClick={() => {
            if (driveDir) void bridge.showInFolder(driveDir);
          }}
        >
          <IconExternalLink size={11.5} />
          <span>打开目录</span>
        </button>
      </div>

      {/* Compact Segmented View Switch: 文件 / 技能库 */}
      <div className="capy-drive-view-switch" role="tablist" aria-label="Drive 视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={driveView === 'files'}
          className={`segmented-opt ${driveView === 'files' ? 'active' : ''}`}
          onClick={() => requestSwitchDriveView('files')}
        >
          文件
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={driveView === 'skills'}
          className={`segmented-opt ${driveView === 'skills' ? 'active' : ''}`}
          onClick={() => requestSwitchDriveView('skills')}
        >
          技能库{skills.length > 0 ? ` (${skills.length})` : ''}
        </button>
      </div>

      {feedback && (
        <div
          className={feedback.tone === 'error' ? 'error-banner' : 'capy-rp-notice-bar'}
          style={{ padding: '5px 8px', fontSize: 11.5 }}
        >
          {feedback.text}
        </div>
      )}

      {/* Unsaved draft confirmation bar */}
      {pendingNav && (
        <div className="capy-drive-confirm-bar" role="alert">
          <span>当前文档有未保存修改，确定放弃修改？</span>
          <div style={{ display: 'inline-flex', gap: 5, flexShrink: 0 }}>
            <button
              type="button"
              className="capy-rp-mini-btn danger"
              onClick={confirmPendingNav}
            >
              放弃修改
            </button>
            <button
              type="button"
              className="capy-rp-mini-btn"
              onClick={() => setPendingNav(null)}
            >
              继续编辑
            </button>
          </div>
        </div>
      )}

      {/* VIEW A: Drive Files & Safe Editor (with .tsv Table Preview) */}
      {driveView === 'files' ? (
        selectedPath ? (
          <div className="capy-drive-editor">
            <div className="capy-drive-editor-bar">
              <button
                type="button"
                className="capy-rp-mini-btn ghost"
                onClick={requestBackToList}
              >
                ← 列表
              </button>
              <span
                className="mask-fade-r"
                style={{
                  flex: 1,
                  fontFamily: 'var(--font-code)',
                  fontSize: 12,
                  fontWeight: 550,
                }}
                title={selectedPath}
              >
                {selectedPath}
                {isDirty ? ' •' : ''}
              </span>
              {isTsvFile && !loadError && !loadingFile && (
                <button
                  type="button"
                  className="capy-rp-mini-btn"
                  onClick={() => setTsvMode((m) => (m === 'table' ? 'source' : 'table'))}
                >
                  {tsvMode === 'table' ? '源码编辑' : '表格预览'}
                </button>
              )}
              {isPreviewableDoc && !loadError && !loadingFile && (
                <button
                  type="button"
                  className="capy-rp-mini-btn"
                  onClick={() => setDocMode((m) => (m === 'preview' ? 'edit' : 'preview'))}
                >
                  {docMode === 'preview' ? '源码编辑' : '效果预览'}
                </button>
              )}
              {((!isTsvFile && (!isPreviewableDoc || docMode === 'edit')) || tsvMode === 'source' || isDirty) && (
                <button
                  type="button"
                  className="capy-rp-mini-btn primary"
                  disabled={saving || loadingFile || Boolean(loadError) || !isDirty}
                  onClick={() => void saveFile()}
                >
                  <IconCheck size={11.5} />
                  <span>{saving ? '保存中…' : '保存'}</span>
                </button>
              )}
            </div>

            {/* Read error guard — locks editor and save button to prevent destructive overwrite */}
            {loadError && (
              <div className="error-banner" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                  <IconAlertTriangle size={13.5} />
                  <span>读取文档失败，已锁定编辑以防止覆盖原文件</span>
                </div>
                <div style={{ fontSize: 11.5 }}>{loadError}</div>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="capy-rp-mini-btn"
                    disabled={loadingFile}
                    onClick={() => void openFileNow(selectedPath)}
                  >
                    <IconRefresh size={11} />
                    <span>重试读取</span>
                  </button>
                  <button
                    type="button"
                    className="capy-rp-mini-btn ghost"
                    onClick={requestBackToList}
                  >
                    返回列表
                  </button>
                </div>
              </div>
            )}

            {/* External disk update notification while user holds unsaved draft */}
            {diskUpdatedBanner && !loadError && (
              <div className="capy-drive-alert-bar" role="status">
                <span>磁盘文件已更新，点击重新加载获取最新内容</span>
                <div style={{ display: 'inline-flex', gap: 5, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="capy-rp-mini-btn primary"
                    onClick={() => void openFileNow(selectedPath)}
                  >
                    重新加载
                  </button>
                  <button
                    type="button"
                    className="capy-rp-mini-btn ghost"
                    onClick={() => setDiskUpdatedBanner(false)}
                  >
                    保留草稿
                  </button>
                </div>
              </div>
            )}

            {/* TSV Native Table Preview vs Source Textarea */}
            {isTsvFile && tsvMode === 'table' && !loadError && !loadingFile ? (
              <div className="capy-tsv-wrap">
                {parsedTsv.headers.length === 0 ? (
                  <div className="capy-tsv-empty">
                    暂无制表符记录；可点击右上角切换「源码编辑」查看或写入内容
                  </div>
                ) : (
                  <table className="capy-tsv-table">
                    <thead>
                      <tr>
                        {parsedTsv.headers.map((h, idx) => (
                          <th key={`${idx}-${h}`}>{h || `列 ${idx + 1}`}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {parsedTsv.rows.length === 0 ? (
                        <tr>
                          <td colSpan={parsedTsv.headers.length} className="capy-tsv-empty">
                            仅有表头，尚无审计数据行
                          </td>
                        </tr>
                      ) : (
                        parsedTsv.rows.map((row, rIdx) => (
                          <tr key={rIdx}>
                            {row.map((cell, cIdx) => (
                              <td key={cIdx}>{cell}</td>
                            ))}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                )}
              </div>
            ) : isMarkdownFile && docMode === 'preview' && !loadError ? (
              <div className="capy-drive-preview-wrap">
                {loadingFile ? (
                  <div className="capy-rp-empty">读取中…</div>
                ) : content.trim() ? (
                  <Markdown
                    text={content}
                    workspacePath={captain.defaultWorkspacePath}
                    driveDir={driveDir || captain.driveDir}
                    onGenUiAction={onGenUiAction}
                    onPreviewImage={onPreviewImage}
                    stateScopeKey={`drive:${captain.jamId}:${selectedPath}`}
                  />
                ) : (
                  <div className="capy-rp-empty">（该 Markdown 文档为空）</div>
                )}
              </div>
            ) : isHtmlFile && docMode === 'preview' && !loadError ? (
              <div className="capy-drive-preview-wrap is-html">
                {loadingFile ? (
                  <div className="capy-rp-empty">读取中…</div>
                ) : content.trim() ? (
                  <GenerativeHtmlWidget
                    html={content}
                    isClosed={true}
                    title={selectedPath}
                    onAction={onGenUiAction}
                    stateScopeKey={`drive-html:${captain.jamId}:${selectedPath}`}
                    defaultExpanded={true}
                  />
                ) : (
                  <div className="capy-rp-empty">（该 HTML 文档为空）</div>
                )}
              </div>
            ) : (
              <textarea
                className="capy-drive-textarea"
                disabled={loadingFile || Boolean(loadError)}
                value={loadingFile ? '读取中…' : loadError ? '' : content}
                onChange={(e) => setContent(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    if (isDirty && !saving && !loadError) void saveFile();
                  }
                }}
                placeholder={
                  loadError
                    ? '读取失败，已禁用编辑'
                    : `在此编辑文档…（${formatShortcut('S')} 保存）`
                }
              />
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {/* Core 4 Drive Docs */}
            <section className="capy-rp-section">
              <div className="capy-rp-section-bar" style={{ cursor: 'default' }}>
                <span className="capy-rp-section-title">核心规则与记忆</span>
                <span className="capy-rp-section-count">{CORE_DRIVE_FILES.length}</span>
              </div>
              <div className="capy-rp-list">
                {CORE_DRIVE_FILES.map((doc) => {
                  const info = fileMap.get(doc.path);
                  return (
                    <div
                      key={doc.path}
                      className="capy-rp-row is-clickable"
                      onClick={() => requestOpenFile(doc.path)}
                    >
                      <IconFile size={13.5} className="capy-rp-row-icon" />
                      <div className="capy-rp-row-main">
                        <div
                          className="capy-rp-row-title"
                          style={{ fontFamily: 'var(--font-code)', fontSize: 12.5 }}
                        >
                          {doc.title}
                        </div>
                        <div className="capy-rp-row-sub">
                          <span className="mask-fade-r">{doc.hint}</span>
                        </div>
                      </div>
                      <div className="capy-rp-row-right">
                        <span className="capy-rp-row-time">{doc.roleTag}</span>
                        {info && <span className="capy-rp-row-time">{formatBytes(info.size)}</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* Crew Reports */}
            <section className="capy-rp-section">
              <div className="capy-rp-section-bar" style={{ cursor: 'default' }}>
                <span className="capy-rp-section-title">船员报告</span>
                <span className="capy-rp-section-count">{reportFiles.length}</span>
              </div>
              <div className="capy-rp-list">
                {reportFiles.length === 0 ? (
                  <div className="capy-rp-empty">船员完工后会自动沉淀报告到 reports/</div>
                ) : (
                  reportFiles.map((f) => (
                    <div
                      key={f.path}
                      className="capy-rp-row is-clickable"
                      onClick={() => requestOpenFile(f.path)}
                    >
                      <IconFile size={13.5} className="capy-rp-row-icon" />
                      <div className="capy-rp-row-main">
                        <div
                          className="capy-rp-row-title"
                          style={{ fontFamily: 'var(--font-code)', fontSize: 12 }}
                          title={f.path}
                        >
                          {f.path.replace(/^reports[\\/]/, '')}
                        </div>
                      </div>
                      <div className="capy-rp-row-right">
                        <span className="capy-rp-row-time">{formatRelativeTime(f.updatedAt)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>

            {/* Skills / Decisions TSV / Other Files */}
            {skillAndOtherFiles.length > 0 && (
              <section className="capy-rp-section">
                <div className="capy-rp-section-bar" style={{ cursor: 'default' }}>
                  <span className="capy-rp-section-title">决策轨迹、技能与其它</span>
                  <span className="capy-rp-section-count">{skillAndOtherFiles.length}</span>
                </div>
                <div className="capy-rp-list">
                  {skillAndOtherFiles.map((f) => {
                    const isTsv = f.path.toLowerCase().endsWith('.tsv');
                    return (
                      <div
                        key={f.path}
                        className="capy-rp-row is-clickable"
                        onClick={() => requestOpenFile(f.path)}
                      >
                        <IconFile size={13} className="capy-rp-row-icon" />
                        <div className="capy-rp-row-main">
                          <div
                            className="capy-rp-row-title"
                            style={{ fontFamily: 'var(--font-code)', fontSize: 12 }}
                            title={f.path}
                          >
                            {f.path}
                          </div>
                        </div>
                        <div className="capy-rp-row-right">
                          {isTsv && (
                            <span className="capy-skill-source-tag is-drive">表格</span>
                          )}
                          <span className="capy-rp-row-time">{formatBytes(f.size)}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </div>
        )
      ) : activeSkill ? (
        /* VIEW B-2: Read-Only Skill Detail Preview */
        <div className="capy-skill-preview">
          <div className="capy-drive-editor-bar">
            <button
              type="button"
              className="capy-rp-mini-btn ghost"
              onClick={() => {
                setActiveSkill(null);
                setActiveSkillContent('');
                setSkillDocError(null);
              }}
            >
              ← 技能库
            </button>
            <span
              className="mask-fade-r"
              style={{
                flex: 1,
                fontFamily: 'var(--font-code)',
                fontSize: 12,
                fontWeight: 600,
              }}
              title={`/${activeSkill.name}`}
            >
              /{activeSkill.name}
            </span>
            <button
              type="button"
              className="capy-rp-mini-btn"
              onClick={() => setSkillShowSource((v) => !v)}
            >
              {skillShowSource ? '效果预览' : '查看源码'}
            </button>
            <button
              type="button"
              className="capy-rp-mini-btn primary"
              onClick={() => handleInsertSkillPrompt(activeSkill)}
            >
              <IconSparkles size={11} />
              <span>插入 /{activeSkill.name}</span>
            </button>
          </div>

          <div className="capy-skill-preview-meta">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span className={`capy-skill-source-tag is-${activeSkill.source}`}>
                {formatSkillSourceLabel(activeSkill.source)}
              </span>
              <span className="capy-skill-source-tag">
                {SKILL_CATEGORY_FILTERS.find((c) => c.id === activeSkill.category)?.label ||
                  activeSkill.category}
              </span>
              {activeSkill.readOnly && <span className="capy-skill-source-tag">只读</span>}
            </div>
            {activeSkill.description && (
              <div style={{ color: 'var(--fg-primary)' }}>{activeSkill.description}</div>
            )}
            <div
              className="mask-fade-r"
              style={{ fontFamily: 'var(--font-code)', fontSize: 10.5, color: 'var(--fg-tertiary)' }}
              title={activeSkill.path}
            >
              {activeSkill.path}
            </div>
          </div>

          {skillDocError ? (
            <div className="error-banner">{skillDocError}</div>
          ) : loadingSkillDoc ? (
            <div className="capy-rp-empty">正在读取技能说明…</div>
          ) : skillShowSource ? (
            <pre className="capy-skill-preview-body">
              {activeSkillContent || '（该技能文件为空）'}
            </pre>
          ) : (
            <div className="capy-drive-preview-wrap">
              <Markdown
                text={activeSkillContent || '（该技能文件为空）'}
                workspacePath={captain.defaultWorkspacePath}
                driveDir={driveDir || captain.driveDir}
                onGenUiAction={onGenUiAction}
                onPreviewImage={onPreviewImage}
                stateScopeKey={`skill:${activeSkill.source}:${activeSkill.name}`}
              />
            </div>
          )}
        </div>
      ) : (
        /* VIEW B-1: Unified Skills Catalog Browser (Drive + pstack + global) */
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minHeight: 0 }}>
          {pstackInfo?.detected && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 11,
                color: 'var(--fg-secondary)',
                padding: '4px 8px',
                borderRadius: 7,
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border-secondary)',
                flexShrink: 0,
              }}
            >
              <IconSparkles size={11.5} />
              <span>
                已加载本机 pstack v{pstackInfo.version || '0.9'} · 共 {skills.length} 个技能
              </span>
            </div>
          )}

          <div className="capy-skill-search-wrap">
            <IconSearch size={12.5} />
            <input
              className="capy-skill-search-input"
              value={skillQuery}
              onChange={(e) => setSkillQuery(e.target.value)}
              placeholder="搜索技能名或说明，如 thermos / architect…"
            />
          </div>

          <div className="capy-skill-cat-bar">
            {SKILL_CATEGORY_FILTERS.map((cat) => {
              const active = skillCategory === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  className={`capy-skill-cat-pill ${active ? 'active' : ''}`}
                  onClick={() => setSkillCategory(cat.id)}
                >
                  {cat.label}
                </button>
              );
            })}
          </div>

          <div className="capy-skill-list">
            {loadingSkills ? (
              <div className="capy-rp-empty">正在扫描技能库…</div>
            ) : filteredSkills.length === 0 ? (
              <div className="capy-rp-empty">
                {skills.length === 0 ? '暂未发现可用技能' : '没有匹配当前筛选条件的技能'}
              </div>
            ) : (
              filteredSkills.map((item) => (
                <div
                  key={`${item.source}:${item.name}`}
                  className="capy-rp-row is-clickable"
                  onClick={() => void openSkillPreview(item)}
                >
                  <IconSparkles size={12.5} className="capy-rp-row-icon" />
                  <div className="capy-rp-row-main">
                    <div
                      className="capy-rp-row-title"
                      style={{ fontFamily: 'var(--font-code)', fontSize: 12 }}
                      title={`/${item.name}`}
                    >
                      /{item.name}
                    </div>
                    {item.description && (
                      <div className="capy-rp-row-sub">
                        <span className="mask-fade-r">{item.description}</span>
                      </div>
                    )}
                  </div>
                  <div className="capy-rp-row-right">
                    <span className={`capy-skill-source-tag is-${item.source}`}>
                      {formatSkillSourceLabel(item.source)}
                    </span>
                    <button
                      type="button"
                      className="capy-rp-mini-btn ghost"
                      title={`插入 /${item.name} 到输入框`}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleInsertSkillPrompt(item);
                      }}
                    >
                      插入
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

function formatBytes(n: number): string {
  if (!n || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

/* ==========================================================================
   Tab 4: 产物中心 (Artifacts Center) — OpenUI / GenUI / Widget / Embed / Reports
   ========================================================================== */

type ArtifactKind = 'openui' | 'ui' | 'widget' | 'embed' | 'drive-html' | 'drive-md';
type ArtifactFilter = 'all' | 'views' | 'reports';

interface ArtifactEntry {
  id: string;
  kind: ArtifactKind;
  kindLabel: string;
  category: 'views' | 'reports';
  title: string;
  sourceLabel: string;
  timestampMs: number;
  code?: string;
  embedSrc?: string;
  drivePath?: string;
}

const ARTIFACT_FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/;
const ARTIFACT_EMBED_RE =
  /^\s*<agent-embed\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>(?:\s*<\/agent-embed>)?\s*$/i;

function deriveArtifactTitle(kind: ArtifactKind, code: string, fallbackSrc?: string): string {
  if (kind === 'openui') {
    const match =
      /\bCard\s*\(\s*"([^"\n]{1,64})"/.exec(code) ??
      /\bHeader\s*\(\s*"([^"\n]{1,64})"/.exec(code);
    if (match?.[1]?.trim()) return match[1].trim();
    return 'OpenUI 交互视图';
  }
  if (kind === 'ui') {
    const match = /"title"\s*:\s*"([^"\n]{1,64})"/.exec(code);
    if (match?.[1]?.trim()) return match[1].trim();
    return '结构化交互卡';
  }
  if (kind === 'widget') {
    const match =
      /<title>([^<\n]{1,64})<\/title>/i.exec(code) ??
      /<h[12][^>]*>([^<\n]{1,64})<\/h[12]>/i.exec(code);
    if (match?.[1]?.trim()) return match[1].trim();
    return 'HTML 交互组件';
  }
  if (kind === 'embed' && fallbackSrc) {
    return fallbackSrc.split(/[\\/]/).filter(Boolean).pop() || fallbackSrc;
  }
  return '产物视图';
}

function extractArtifactsFromEvents(
  events: EventRecord[],
  jamId: JamId,
  sourceLabel: string,
): ArtifactEntry[] {
  const results: ArtifactEntry[] = [];
  for (const ev of events) {
    if (ev.type !== 'assistant') continue;
    const payload = ev.payload as
      | { blocks?: Array<{ type?: string; text?: string }> }
      | undefined;
    if (!Array.isArray(payload?.blocks)) continue;
    const tsMs = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : ev.seq;
    let cardIdx = 0;

    for (const blk of payload.blocks) {
      if (blk?.type !== 'text' || !blk.text) continue;
      const lines = blk.text.replace(/\r\n?/g, '\n').split('\n');
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        const openMatch = ARTIFACT_FENCE_OPEN_RE.exec(line);
        if (openMatch) {
          const fence = openMatch[1];
          const fenceChar = fence[0];
          const fenceLen = fence.length;
          const langLower = (openMatch[2] || '').toLowerCase();
          const codeLines: string[] = [];
          i++;
          while (i < lines.length) {
            const trimmed = lines[i].trim();
            if (
              trimmed.length >= fenceLen &&
              trimmed[0] === fenceChar &&
              new RegExp(`^${fenceChar}{${fenceLen},}$`).test(trimmed)
            ) {
              i++;
              break;
            }
            codeLines.push(lines[i]);
            i++;
          }
          const body = codeLines.join('\n').trim();
          if (!body) continue;

          let kind: ArtifactKind | null = null;
          let kindLabel = '';
          if (langLower === 'openui' || langLower === 'openui-lang') {
            kind = 'openui';
            kindLabel = 'OpenUI';
          } else if (langLower === 'ui' || langLower === 'genui') {
            kind = 'ui';
            kindLabel = 'GenUI';
          } else if (
            langLower === 'widget' ||
            langLower === 'html-widget' ||
            langLower === 'ui-html'
          ) {
            kind = 'widget';
            kindLabel = 'HTML';
          }
          if (kind) {
            results.push({
              id: `conv:${jamId}:${ev.seq}:${cardIdx++}`,
              kind,
              kindLabel,
              category: 'views',
              title: deriveArtifactTitle(kind, body),
              sourceLabel,
              timestampMs: tsMs + cardIdx * 0.001,
              code: body,
            });
          }
          continue;
        }

        const embedMatch = ARTIFACT_EMBED_RE.exec(line);
        const embedSrc = (embedMatch?.[1] || embedMatch?.[2] || '').trim();
        if (embedSrc) {
          results.push({
            id: `conv:${jamId}:${ev.seq}:${cardIdx++}`,
            kind: 'embed',
            kindLabel: 'Embed',
            category: 'views',
            title: deriveArtifactTitle('embed', '', embedSrc),
            sourceLabel,
            timestampMs: tsMs + cardIdx * 0.001,
            embedSrc,
          });
        }
        i++;
      }
    }
  }
  return results;
}

function downloadArtifactText(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeArtifactFilename(name: string, ext: string): string {
  const base = name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').trim() || 'artifact';
  return base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
}

const BridgeArtifactsTab: React.FC<{
  captain: CaptainMeta;
  captainJam: Jam;
  crewList: Jam[];
  onOpenDriveFile: (relPath: string, mode?: 'preview' | 'edit') => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = ({
  captain,
  captainJam,
  crewList,
  onOpenDriveFile,
  onGenUiAction,
  onPreviewImage,
}) => {
  const captainEvents = useJamEvents(captainJam.id);
  const [crewEventsMap, setCrewEventsMap] = useState<Record<JamId, EventRecord[]>>({});
  const [reportFiles, setReportFiles] = useState<DriveFileInfo[]>([]);
  const [driveContents, setDriveContents] = useState<
    Record<string, { content?: string; loading?: boolean; error?: string }>
  >({});
  const [loadingReports, setLoadingReports] = useState(false);
  const [filterKind, setFilterKind] = useState<ArtifactFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'preview' | 'source'>('preview');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const activeCaptainIdRef = useRef(captain.jamId);
  const driveInflightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const loadReports = useCallback(async () => {
    setLoadingReports(true);
    try {
      const res = await bridge.listDriveFiles(captain.jamId);
      const filtered = (res.files ?? []).filter((f) => {
        if (f.isDir) return false;
        const norm = f.path.replace(/\\/g, '/').toLowerCase();
        const inReports = f.category === 'reports' || norm.startsWith('reports/');
        return inReports && /\.(html|htm|md|markdown)$/i.test(norm);
      });
      setReportFiles(filtered);
    } catch {
      setReportFiles([]);
    } finally {
      setLoadingReports(false);
    }
  }, [captain.jamId]);

  const crewSig = useMemo(
    () =>
      crewList
        .filter((c) => c.status !== 'archived')
        .map((c) => `${c.id}:${c.updatedAt}`)
        .join('\n'),
    [crewList],
  );

  const loadCrewEvents = useCallback(async () => {
    const targets = crewList.filter((c) => c.status !== 'archived').slice(0, 24);
    if (targets.length === 0) {
      setCrewEventsMap({});
      return;
    }
    const entries = await Promise.all(
      targets.map(async (crew) => {
        try {
          const evs = await bridge.getJamEvents(crew.id);
          return [crew.id, evs ?? []] as const;
        } catch {
          return [crew.id, [] as EventRecord[]] as const;
        }
      }),
    );
    const next: Record<JamId, EventRecord[]> = {};
    for (const [id, evs] of entries) {
      next[id] = evs;
    }
    setCrewEventsMap(next);
  }, [crewList]);

  useEffect(() => {
    activeCaptainIdRef.current = captain.jamId;
    driveInflightRef.current.clear();
    setSelectedId(null);
    setDriveContents({});
    setViewMode('preview');
    void loadReports();
  }, [captain.jamId, loadReports]);

  useEffect(() => {
    void loadCrewEvents();
  }, [crewSig, loadCrewEvents]);

  useEffect(() => {
    return bridge.onDriveChanged((info) => {
      if (info.captainId !== captain.jamId) return;
      void loadReports();
      const norm = normalizeDrivePath(info.path);
      if (!norm) {
        driveInflightRef.current.clear();
        setDriveContents({});
      } else {
        driveInflightRef.current.delete(norm);
        setDriveContents((prev) => {
          if (!prev[norm]) return prev;
          const next = { ...prev };
          delete next[norm];
          return next;
        });
      }
    });
  }, [captain.jamId, loadReports]);

  const allArtifacts = useMemo(() => {
    const list: ArtifactEntry[] = [];
    list.push(...extractArtifactsFromEvents(captainEvents, captainJam.id, captain.alias || '船长'));
    for (const crew of crewList) {
      if (crew.status === 'archived') continue;
      const evs = crewEventsMap[crew.id];
      if (!evs || evs.length === 0) continue;
      list.push(...extractArtifactsFromEvents(evs, crew.id, crew.code));
    }
    for (const file of reportFiles) {
      const norm = file.path.replace(/\\/g, '/');
      const isHtml = /\.(html|htm)$/i.test(norm);
      list.push({
        id: `drive:${norm}`,
        kind: isHtml ? 'drive-html' : 'drive-md',
        kindLabel: isHtml ? 'HTML 报告' : 'MD 报告',
        category: 'reports',
        title: norm.replace(/^reports\//i, ''),
        sourceLabel: 'Drive',
        timestampMs: Date.parse(file.updatedAt) || 0,
        drivePath: norm,
      });
    }
    return list.sort((a, b) => b.timestampMs - a.timestampMs);
  }, [captainEvents, captainJam.id, captain.alias, crewList, crewEventsMap, reportFiles]);

  const filteredArtifacts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allArtifacts.filter((item) => {
      if (filterKind !== 'all' && item.category !== filterKind) return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.sourceLabel.toLowerCase().includes(q) ||
        item.kindLabel.toLowerCase().includes(q) ||
        (item.drivePath ?? '').toLowerCase().includes(q)
      );
    });
  }, [allArtifacts, filterKind, searchQuery]);

  const activeArtifact = useMemo(() => {
    if (filteredArtifacts.length === 0) return null;
    if (selectedId) {
      const found = filteredArtifacts.find((a) => a.id === selectedId);
      if (found) return found;
    }
    return filteredArtifacts[0];
  }, [filteredArtifacts, selectedId]);

  useEffect(() => {
    const path = activeArtifact?.drivePath;
    if (!path) return;
    const cur = driveContents[path];
    if (cur && (cur.loading || cur.content !== undefined || cur.error)) return;
    if (driveInflightRef.current.has(path)) return;
    const reqCaptainId = captain.jamId;
    driveInflightRef.current.add(path);
    setDriveContents((prev) => ({ ...prev, [path]: { loading: true } }));
    void bridge
      .readDriveFile(reqCaptainId, path)
      .then((res) => {
        driveInflightRef.current.delete(path);
        if (!mountedRef.current || activeCaptainIdRef.current !== reqCaptainId) return;
        setDriveContents((prev) => ({ ...prev, [path]: { content: res.content ?? '' } }));
      })
      .catch((err) => {
        driveInflightRef.current.delete(path);
        if (!mountedRef.current || activeCaptainIdRef.current !== reqCaptainId) return;
        setDriveContents((prev) => ({
          ...prev,
          [path]: { error: err instanceof Error ? err.message : String(err) },
        }));
      });
  }, [activeArtifact?.drivePath, captain.jamId, driveContents]);

  const handleOpenUiBridgeAction = useCallback(
    (act: OpenUiHostAction) => {
      if (!onGenUiAction) return;
      if (act.type === 'fill_prompt') {
        onGenUiAction({
          type: 'fill_prompt',
          text: act.text,
          source: act.formName || act.sourceActionType,
          context: act.context,
        });
      } else if (act.type === 'propose_send') {
        onGenUiAction({
          type: 'send_prompt',
          text: act.text,
          requireConfirm: true,
          source: act.formName || act.sourceActionType,
          context: act.context,
        });
      } else if (act.type === 'copy') {
        onGenUiAction({ type: 'copy', text: act.text });
      }
    },
    [onGenUiAction],
  );

  const activeSourceText = useMemo(() => {
    if (!activeArtifact) return '';
    if (activeArtifact.drivePath) {
      return driveContents[activeArtifact.drivePath]?.content ?? '';
    }
    return activeArtifact.code ?? (activeArtifact.embedSrc ? `<agent-embed src="${activeArtifact.embedSrc}" />` : '');
  }, [activeArtifact, driveContents]);

  const handleCopyArtifact = () => {
    if (!activeArtifact || !activeSourceText) return;
    void navigator.clipboard?.writeText(activeSourceText).then(() => {
      setCopiedId(activeArtifact.id);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId(null);
        copyTimerRef.current = null;
      }, 1600);
    });
  };

  const handleExportArtifact = () => {
    if (!activeArtifact || !activeSourceText) return;
    if (activeArtifact.kind === 'widget' || activeArtifact.kind === 'drive-html') {
      downloadArtifactText(
        sanitizeArtifactFilename(activeArtifact.title, '.html'),
        activeSourceText,
        'text/html;charset=utf-8',
      );
    } else if (activeArtifact.kind === 'drive-md') {
      downloadArtifactText(
        sanitizeArtifactFilename(activeArtifact.title, '.md'),
        activeSourceText,
        'text/markdown;charset=utf-8',
      );
    } else if (activeArtifact.kind === 'ui') {
      downloadArtifactText(
        sanitizeArtifactFilename(activeArtifact.title, '.json'),
        activeSourceText,
        'application/json;charset=utf-8',
      );
    } else {
      downloadArtifactText(
        sanitizeArtifactFilename(activeArtifact.title, '.txt'),
        activeSourceText,
        'text/plain;charset=utf-8',
      );
    }
  };

  const viewsCount = useMemo(
    () => allArtifacts.filter((a) => a.category === 'views').length,
    [allArtifacts],
  );
  const reportsCount = useMemo(
    () => allArtifacts.filter((a) => a.category === 'reports').length,
    [allArtifacts],
  );

  const driveLoadState = activeArtifact?.drivePath
    ? driveContents[activeArtifact.drivePath]
    : undefined;

  return (
    <div className="capy-artifacts-root">
      {/* Top filter + search + refresh bar */}
      <div className="capy-artifacts-toolbar">
        <div className="capy-artifacts-filters" role="tablist" aria-label="产物分类">
          <button
            type="button"
            role="tab"
            aria-selected={filterKind === 'all'}
            className={`capy-filter-chip ${filterKind === 'all' ? 'active' : ''}`}
            onClick={() => setFilterKind('all')}
          >
            全部 ({allArtifacts.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterKind === 'views'}
            className={`capy-filter-chip ${filterKind === 'views' ? 'active' : ''}`}
            onClick={() => setFilterKind('views')}
          >
            交互视图 ({viewsCount})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filterKind === 'reports'}
            className={`capy-filter-chip ${filterKind === 'reports' ? 'active' : ''}`}
            onClick={() => setFilterKind('reports')}
          >
            报告 ({reportsCount})
          </button>
        </div>

        <div className="capy-artifacts-search">
          <IconSearch size={12} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="筛选产物…"
            aria-label="筛选产物"
          />
        </div>

        <button
          type="button"
          className="capy-sidebar-icon-btn"
          title="刷新产物与报告"
          disabled={loadingReports}
          onClick={() => {
            void loadReports();
            void loadCrewEvents();
          }}
        >
          <IconRefresh size={12.5} />
        </button>
      </div>

      {filteredArtifacts.length === 0 ? (
        <div className="capy-rp-empty" style={{ marginTop: 18 }}>
          {allArtifacts.length === 0
            ? '当前对话尚无交互视图（OpenUI / GenUI / HTML 挂件）或 Drive reports/* 报告文件。'
            : '没有匹配当前筛选条件的产物。'}
        </div>
      ) : (
        <div className="capy-artifacts-layout">
          {/* Left list */}
          <div className="capy-artifacts-list" role="listbox" aria-label="产物列表">
            {filteredArtifacts.map((item) => {
              const isSelected = activeArtifact?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`capy-artifact-item ${isSelected ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedId(item.id);
                    setViewMode('preview');
                  }}
                >
                  <div className="capy-artifact-item-top">
                    <span className={`capy-artifact-kind-tag is-${item.kind}`}>
                      {item.kindLabel}
                    </span>
                    <span className="capy-artifact-source">{item.sourceLabel}</span>
                  </div>
                  <div className="capy-artifact-item-title" title={item.title}>
                    {item.title}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right full-height live preview */}
          {activeArtifact && (
            <div className="capy-artifacts-preview">
              <div className="capy-artifacts-preview-head">
                <div className="capy-artifacts-preview-title-wrap">
                  <span className={`capy-artifact-kind-tag is-${activeArtifact.kind}`}>
                    {activeArtifact.kindLabel}
                  </span>
                  <span className="capy-artifacts-preview-title" title={activeArtifact.title}>
                    {activeArtifact.title}
                  </span>
                </div>
                <div className="capy-artifacts-preview-actions">
                  <button
                    type="button"
                    className={`capy-rp-mini-btn ${viewMode === 'source' ? 'primary' : ''}`}
                    onClick={() => setViewMode((m) => (m === 'preview' ? 'source' : 'preview'))}
                    title={viewMode === 'preview' ? '查看源码' : '切换实时预览'}
                  >
                    <IconCode size={11} />
                    <span>{viewMode === 'preview' ? '源码' : '预览'}</span>
                  </button>
                  {activeSourceText && (
                    <>
                      <button
                        type="button"
                        className="capy-rp-mini-btn"
                        onClick={handleCopyArtifact}
                        title="复制产物源码"
                      >
                        {copiedId === activeArtifact.id ? (
                          <IconCheck size={11} />
                        ) : (
                          <IconCopy size={11} />
                        )}
                        <span>{copiedId === activeArtifact.id ? '已复制' : '复制'}</span>
                      </button>
                      <button
                        type="button"
                        className="capy-rp-mini-btn"
                        onClick={handleExportArtifact}
                        title="导出到本地文件"
                      >
                        <span>导出</span>
                      </button>
                    </>
                  )}
                  {activeArtifact.drivePath && (
                    <button
                      type="button"
                      className="capy-rp-mini-btn"
                      onClick={() => onOpenDriveFile(activeArtifact.drivePath!, 'edit')}
                      title="在 Drive 中编辑原文件"
                    >
                      <IconEdit size={11} />
                      <span>编辑</span>
                    </button>
                  )}
                  {activeArtifact.embedSrc && (
                    <button
                      type="button"
                      className="capy-rp-mini-btn"
                      onClick={() =>
                        onGenUiAction?.({ type: 'open_file', path: activeArtifact.embedSrc! })
                      }
                      title="在主机编辑器打开源 HTML"
                    >
                      <IconExternalLink size={11} />
                      <span>打开</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="capy-artifacts-stage">
                {driveLoadState?.loading ? (
                  <div className="capy-rp-empty">正在加载报告内容…</div>
                ) : driveLoadState?.error ? (
                  <div className="error-banner">{driveLoadState.error}</div>
                ) : viewMode === 'source' ? (
                  <pre className="capy-skill-preview-body">
                    {activeSourceText || '（无源码内容）'}
                  </pre>
                ) : activeArtifact.kind === 'openui' ? (
                  <Suspense fallback={<div className="capy-rp-empty">正在加载 OpenUI 视图…</div>}>
                    <LazyOpenUiBlock
                      response={activeArtifact.code ?? ''}
                      isStreaming={false}
                      onAction={handleOpenUiBridgeAction}
                    />
                  </Suspense>
                ) : activeArtifact.kind === 'ui' ? (
                  <GenerativeUiBlock
                    raw={activeArtifact.code ?? ''}
                    isClosed={true}
                    onAction={onGenUiAction}
                    stateScopeKey={`artifact:${activeArtifact.id}`}
                  />
                ) : activeArtifact.kind === 'widget' ? (
                  <GenerativeHtmlWidget
                    html={activeArtifact.code ?? ''}
                    isClosed={true}
                    title={activeArtifact.title}
                    onAction={onGenUiAction}
                    stateScopeKey={`artifact:${activeArtifact.id}`}
                    defaultExpanded={true}
                  />
                ) : activeArtifact.kind === 'embed' ? (
                  <AgentEmbedWidget
                    src={activeArtifact.embedSrc ?? ''}
                    workspacePath={captain.defaultWorkspacePath}
                    driveDir={captain.driveDir}
                    onAction={onGenUiAction}
                    stateScopeKey={`artifact:${activeArtifact.id}`}
                    defaultExpanded={true}
                  />
                ) : activeArtifact.kind === 'drive-html' ? (
                  <GenerativeHtmlWidget
                    html={activeSourceText}
                    isClosed={true}
                    title={activeArtifact.title}
                    onAction={onGenUiAction}
                    stateScopeKey={`artifact-drive:${activeArtifact.drivePath}`}
                    defaultExpanded={true}
                  />
                ) : (
                  <div className="capy-artifacts-md-wrap">
                    <Markdown
                      text={activeSourceText}
                      workspacePath={captain.defaultWorkspacePath}
                      driveDir={captain.driveDir}
                      onGenUiAction={onGenUiAction}
                      onPreviewImage={onPreviewImage}
                      stateScopeKey={`artifact-drive:${activeArtifact.drivePath}`}
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
