import React, {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  CREW_TIER_META,
  DEFAULT_MODEL,
  DEFAULT_ORCHESTRATOR_CONFIG,
  EFFORT_LABELS,
  findAntigravityModel,
  formatCustomModelId,
  getSupportedEfforts,
  isCustomModelId,
  isOrchestratorModelId,
  mergeModelsWithCustom,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  stripMarkdownForPreview,
  type AcpCommand,
  type AntigravityModelFamily,
  type AntigravityModelInfo,
  type AppSettings,
  type AskAnswer,
  type AskDiffPreview,
  type AskLocation,
  type AskOption,
  type AssistantEventPayload,
  type CaptainMeta,
  type ChatAttachment,
  type ChatDelivery,
  type ControlEventPayload,
  type DeltaStepPayload,
  type DriveFileInfo,
  type EffortTier,
  type ErrorEventPayload,
  type EventRecord,
  type Jam,
  type JamId,
  type MessageEventPayload,
  type NotificationEventPayload,
  type OrchestratorConfig,
  type PendingAsk,
  type PendingQueueItem,
  type SkillCatalogItem,
  type SkillCategory,
  type ToolResultEventPayload,
  type WorkspaceFileEntry,
  type WorkspaceOption,
  type WorktreeRecord,
} from '../../shared/protocol';
import {
  bridge,
  useHasJamDelta,
  useJamDelta,
  useJamEvents,
  type BridgeStatus,
  type StreamDelta,
  type StreamItem,
} from '../bridge';
import { formatAltShortcut, formatShortcut } from '../platform';
import type { BridgeTab } from './BridgePanel';
import { OverflowFadeText } from './chrome/AnchoredPortalMenu';
import { registerEscapeHandler } from './chrome/overlayEscapeStack';
import { resolvePathAgainstBase, type GenUiHostAction } from './chat/genUiHelpers';
import {
  ModelEffortPopover,
  deriveModelSelectionMeta,
  formatOrchestratorShortSummary,
  resolveModelProvider,
} from './chat/ModelEffortPopover';
import { copyTextSafe } from '../utils/dom';
import {
  formatBytes,
  isCaptainDrivePath,
  pathBasename,
  toAcpThoughtLevel,
  toEffortTier,
} from '../utils/paths';
import {
  DotMatrix3x3,
  IconAlertCircle,
  IconArrowDown,
  IconArrowUp,
  IconBranch,
  IconCheck,
  IconCheckSquare,
  IconChevDown,
  IconChevLeft,
  IconChevRight,
  IconChevUp,
  IconClose,
  IconCopy,
  IconDiff,
  IconDrive,
  IconFile,
  IconFolder,
  IconImage,
  IconInfo,
  IconMonitor,
  IconPaperclip,
  IconPause,
  IconPlay,
  IconPlus,
  IconProviderLogo,
  IconRefresh,
  IconSearch,
  IconShield,
  IconStop,
  IconTerminal,
  IconUndo,
  IconUsers,
} from './Icons';
import { Markdown } from './Markdown';
import {
  ActivityLine,
  ComposerAttachmentChips,
  DEFAULT_SLASH_COMMANDS,
  MessageActionRail,
  applySlashInsertion,
  computeTranscriptRowRhythm,
  findSlashCommandAtCursor,
  formatChatTimestamp,
  loadAttachmentFromPath,
  readFileAsBase64,
  type ActivityStage,
  type TranscriptRowSpacingInput,
} from './chat/TranscriptChrome';
import {
  applyMentionInsertion,
  buildMentionCatalog,
  extractPromptHistory,
  findMentionSpanAtCursor,
  useCaptainTasks,
  useComposerDraft,
  usePromptHistory,
  type MentionOption,
} from './chat/ComposerState';
import {
  VIRTUAL_TRANSCRIPT_THRESHOLD,
  VirtualTranscript,
  buildIncrementalMinimapEntries,
  createMinimapIndexCache,
  type MinimapEntry,
  type VirtualTranscriptHandle,
} from './chat/VirtualTranscript';
import {
  inferAskOptionDecisionEnhanced,
  resolveEffectiveAcpMode,
} from './chat/PermissionModePicker';
import { PermissionActionButtons } from './chat/PermissionActionButtons';
import { WorkspacePickerPopover } from './chat/WorkspacePickerPopover';
import {
  cleanToolSummary,
  formatToolDisplayName,
  toHostFileUri,
} from './chat/toolDisplay';
import { emitCaptainToast } from './Toast';

export interface ChatPaneProps {
  jam: Jam;
  captain?: CaptainMeta | null;
  crewList?: Jam[];
  events?: EventRecord[];
  delta?: StreamDelta;
  asks: PendingAsk[];
  worktree?: WorktreeRecord | null;
  recentWorkspaces?: WorkspaceOption[];
  excludeAskJamId?: JamId | null;
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus?: BridgeStatus;
  isCrewView?: boolean;
  workspaceBranch?: string | null;
  onBindWorkspace?: () => Promise<void> | void;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenBridge?: (tab?: BridgeTab) => void;
  onOpenNeedsYou?: () => void;
  onOpenSettings?: () => void;
  onReconnect?: () => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}

// ============================================================================
// Constants & Helpers
// ============================================================================

const OFFICIAL_COMMAND_ORDER = [
  'boost',
  'swarm',
  'plan',
  'goal',
  'compact',
  'browser',
  'teamwork',
  'grill-me',
  'learn',
  'schedule',
] as const;

const OFFICIAL_WORKFLOW_NAMES = new Set<string>(OFFICIAL_COMMAND_ORDER);

const FALLBACK_WORKFLOW_SKILLS = new Set([
  'poteto-mode',
  'architect',
  'arena',
  'figure-it-out',
  'tdd',
  'show-me-your-work',
  'correct',
  'reflect',
  'ketchup',
  'ketchup-video',
  'what-did-i-get-done',
  'technical-writing',
  'bro',
  'babysit',
  'fix-ci',
  'fix-merge-conflicts',
  'get-pr-comments',
  'setup-pstack',
  'poteto-help',
  'automate-me',
  'typescript-best-practices',
  'create-verification-skill',
  'maintain-verification-skill',
  'create-formal-verification-skill',
  'maintain-formal-verification-skill',
]);

const FALLBACK_REVIEW_SKILLS = new Set([
  'thermos',
  'thermo-nuclear-review',
  'thermo-nuclear-code-quality-review',
  'interrogate',
  'deslop',
  'no-comments',
  'make-pr-easy-to-review',
  'benchmark-checklist',
  'unslop',
]);

const FALLBACK_RESEARCH_SKILLS = new Set([
  'how',
  'why',
  'teach',
  'blast-radius',
  'recall',
  'sharpen',
  'in-your-own-words',
  'statechart',
]);

const FALLBACK_PRINCIPLE_SKILLS = new Set([
  'laziness-protocol',
  'foundational-thinking',
  'redesign-from-first-principles',
  'attack-the-premise',
  'subtract-before-you-add',
  'minimize-reader-load',
  'outcome-oriented-execution',
  'experience-first',
  'exhaust-the-design-space',
  'build-the-lever',
  'model-the-domain',
  'boundary-discipline',
  'type-system-discipline',
  'make-operations-idempotent',
  'migrate-callers-then-delete-legacy-apis',
  'separate-coordination-from-execution',
  'make-failures-noisy',
  'test-the-contract',
  'measure-before-optimizing',
  'keep-state-minimal',
  'prefer-composition',
  'optimize-for-deletion',
  'design-for-reversibility',
  'document-invariants',
]);

const CAPTAIN_POTETO_TEMPLATES: Record<string, string> = {
  'poteto-mode': '/poteto-mode 请按 Poteto 工程闭环统筹并按需派发船员推进：',
  architect: '/architect 先用 /how 摸清现状并给出接口与模块草图：',
  arena: '/arena 对比多个方案并融合最优解：',
  'figure-it-out': '/figure-it-out 请先定制执行方案并按需派发船员：',
  tdd: '/tdd 请派编码船员先写复现单测再修复实现：',
  'show-me-your-work': '/show-me-your-work 请在 Drive 维护决策审计轨迹并汇总：',
  thermos: '/thermos 派独立审查船员做双路安全与质量审查：',
  interrogate: '/interrogate 请派独立审查船员做对抗审查并实证问题：',
  deslop: '/deslop 请派船员清理冗余代码与废话注释：',
  'no-comments': '/no-comments 请派船员清理废话注释并保留必要不变量说明：',
  'blast-radius': '/blast-radius 在改动前先评估影响面并实证：',
  how: '/how 请统筹或派探索船员梳理现状架构与调用链：',
  why: '/why 请追溯历史动机与上下文并给出实证：',
  teach: '/teach 请并行梳理现状与历史动机并讲清楚：',
};

type SlashGroupKey = 'official' | 'workflow' | 'review' | 'research' | 'custom' | 'principle';

const SLASH_GROUP_META: Array<{ key: SlashGroupKey; label: string }> = [
  { key: 'official', label: '反重力官方指令' },
  { key: 'workflow', label: 'Poteto 工作流' },
  { key: 'review', label: '审查与去噪门禁' },
  { key: 'research', label: '调研与解释' },
  { key: 'custom', label: 'Drive & 自定义技能' },
  { key: 'principle', label: '工程原则（搜索匹配）' },
];

function inferSlashGroup(
  lowerName: string,
  skill?: SkillCatalogItem,
): { group: SlashGroupKey; isPrinciple: boolean; isPoteto: boolean } {
  if (OFFICIAL_WORKFLOW_NAMES.has(lowerName)) {
    return { group: 'official', isPrinciple: false, isPoteto: false };
  }
  if (skill) {
    if (skill.source === 'drive') {
      return { group: 'custom', isPrinciple: false, isPoteto: false };
    }
    const cat: SkillCategory = skill.category;
    if (cat === 'principle' || lowerName.startsWith('principle-')) {
      return { group: 'principle', isPrinciple: true, isPoteto: skill.source === 'pstack' };
    }
    if (cat === 'workflow') {
      return { group: 'workflow', isPrinciple: false, isPoteto: skill.source === 'pstack' };
    }
    if (cat === 'review') {
      return { group: 'review', isPrinciple: false, isPoteto: skill.source === 'pstack' };
    }
    if (cat === 'research') {
      return { group: 'research', isPrinciple: false, isPoteto: skill.source === 'pstack' };
    }
    return { group: 'custom', isPrinciple: false, isPoteto: skill.source === 'pstack' };
  }
  if (lowerName.startsWith('principle-') || FALLBACK_PRINCIPLE_SKILLS.has(lowerName)) {
    return { group: 'principle', isPrinciple: true, isPoteto: true };
  }
  if (FALLBACK_WORKFLOW_SKILLS.has(lowerName)) {
    return { group: 'workflow', isPrinciple: false, isPoteto: true };
  }
  if (FALLBACK_REVIEW_SKILLS.has(lowerName)) {
    return { group: 'review', isPrinciple: false, isPoteto: true };
  }
  if (FALLBACK_RESEARCH_SKILLS.has(lowerName)) {
    return { group: 'research', isPrinciple: false, isPoteto: true };
  }
  return { group: 'custom', isPrinciple: false, isPoteto: false };
}

type ToolResultWithLocations = ToolResultEventPayload & {
  ts: string;
  locations?: AskLocation[];
};

type ExtendedAssistantPayload = Partial<AssistantEventPayload>;

function mergeLocations(a?: AskLocation[], b?: AskLocation[]): AskLocation[] | undefined {
  if ((!a || a.length === 0) && (!b || b.length === 0)) return undefined;
  const out: AskLocation[] = [];
  const seen = new Set<string>();
  for (const list of [a, b]) {
    if (!list) continue;
    for (const loc of list) {
      if (!loc?.path) continue;
      const key = `${loc.path}:${loc.line ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(loc);
    }
  }
  return out.length > 0 ? out : undefined;
}

function isNativeDesktopWebView(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as {
    __mygo?: unknown;
    __mygo__?: unknown;
    chrome?: { webview?: unknown };
  };
  return Boolean(w.__mygo || w.__mygo__ || w.chrome?.webview);
}

function hasOpenOverlayInDom(): boolean {
  if (typeof document === 'undefined') return false;
  const matches = document.querySelectorAll(
    '[role="dialog"]:not([aria-hidden="true"]), .modal-backdrop, .capy-modal-overlay, .cmd-palette-overlay, .sidebar-context-menu, .capy-header-menu, .capy-msg-menu, .capy-pane-picker, .capy-win-tab-menu, .lightbox-overlay, .capy-drawer-backdrop, .attach-popover, .model-popover',
  );
  for (const el of matches) {
    if (!el.closest('[aria-hidden="true"]')) return true;
  }
  return false;
}

const TERMINAL_TOOL_NAMES = new Set([
  'bash',
  'run_command',
  'execute',
  'command_status',
  'send_command_input',
  'terminal',
  'shell',
]);

const LONG_OUTPUT_PREVIEW_CHARS = 1800;

function openFileWithFeedback(rawPath: string, line?: number): void {
  const uri = toHostFileUri(rawPath, line);
  if (!uri) return;
  void bridge.openFileInHost(uri).catch((err) => {
    emitCaptainToast(`打开文件失败：${err instanceof Error ? err.message : String(err)}`, 'error');
  });
}

function formatDurationMs(ms?: number): string {
  if (!ms || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const sec = Math.round(ms / 1000);
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}m` : `${min}m ${rem}s`;
}

function formatKeyParams(args: unknown): Array<{ label: string; value: string }> {
  if (!args || typeof args !== 'object') {
    return args ? [{ label: '参数', value: String(args).slice(0, 500) }] : [];
  }
  const obj = args as Record<string, unknown>;
  const priorityKeys = [
    ['command', '命令'],
    ['CommandLine', '命令'],
    ['cmd', '命令'],
    ['path', '路径'],
    ['Path', '路径'],
    ['TargetFile', '文件'],
    ['file_path', '路径'],
    ['pattern', '匹配'],
    ['query', '查询'],
    ['Query', '查询'],
    ['url', '链接'],
    ['title', '标题'],
  ] as const;
  const rows: Array<{ label: string; value: string }> = [];
  const used = new Set<string>(['oldText', 'newText', 'Target', 'Replacement', 'diff', 'patch']);
  for (const [k, label] of priorityKeys) {
    const val = obj[k];
    if (typeof val === 'string' && val.trim()) {
      used.add(k);
      rows.push({
        label,
        value: val.length > 420 ? `${val.slice(0, 420)}…` : val,
      });
    }
  }
  for (const [k, val] of Object.entries(obj)) {
    if (used.has(k) || val === undefined || val === null) continue;
    const str = typeof val === 'string' ? val : JSON.stringify(val);
    if (!str) continue;
    rows.push({
      label: k,
      value: str.length > 260 ? `${str.slice(0, 260)}…` : str,
    });
    if (rows.length >= 4) break;
  }
  return rows;
}

type RunStageKey = ActivityStage;

function inferAskOptionDecision(opt: AskOption): 'approve' | 'deny' {
  return inferAskOptionDecisionEnhanced(opt) === 'reject' ? 'deny' : 'approve';
}

function isThinkingStep(step: DeltaStepPayload): boolean {
  if (step.toolName) return false;
  const t = step.stepType.toLowerCase();
  return t.includes('think') || t.includes('thought') || t.includes('reason');
}

function formatNotificationSummary(p: NotificationEventPayload): string | null {
  if (p.internal === true) return null;
  if (p.data && (p.data as Record<string, unknown>).internal === true) return null;
  const raw = p.summary?.trim() ?? '';
  const hasCjk = /[\u4e00-\u9fff]/.test(raw);
  const code =
    p.data && typeof (p.data as Record<string, unknown>).code === 'string'
      ? String((p.data as Record<string, unknown>).code)
      : '';
  if (p.key === 'crew.joined' || p.key === 'crew.dispatched') {
    return hasCjk ? raw : `已派发船员${code ? ` · ${code}` : ''}`;
  }
  if (p.key === 'crew.archived') {
    return hasCjk ? raw : `船员已归档${code ? ` · ${code}` : ''}`;
  }
  return raw || null;
}

function isInternalHiddenEvent(ev: EventRecord): boolean {
  if (ev.type === 'tool_result') return true;
  if (ev.type === 'control') {
    const cmd = (ev.payload as Partial<ControlEventPayload> | undefined)?.command;
    return cmd !== 'reset_context';
  }
  if (ev.type === 'notification') {
    return formatNotificationSummary(ev.payload as NotificationEventPayload) === null;
  }
  return false;
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'ctx';

export interface DiffLineEntry {
  kind: DiffLineKind;
  text: string;
}

/** Classify a unified diff line into semantic display kind. */
export function classifyDiffLineKind(line: string, headerAsHunk = false): DiffLineKind {
  if (line.startsWith('@@')) return 'hunk';
  if (line.startsWith('+++') || line.startsWith('---')) {
    return headerAsHunk ? 'hunk' : 'ctx';
  }
  if (line.startsWith('+')) return 'add';
  if (line.startsWith('-')) return 'del';
  return 'ctx';
}

/** Resolve target crew ID by explicit ID or case-insensitive crew code. */
export function resolveGenUiCrewTarget(
  crewList: Jam[],
  crewId?: string,
  crewCode?: string,
): string {
  const direct = crewId?.trim() || '';
  if (direct) return direct;
  if (!crewCode) return '';
  const codeUpper = crewCode.trim().toUpperCase();
  return crewList.find((c) => c.code.toUpperCase() === codeUpper)?.id ?? '';
}

/** Resolve a GenUI file path against workspace/drive roots and open in host IDE. */
export async function openGenUiFilePath(
  rawPath: string,
  workspacePath?: string,
  driveDir?: string,
): Promise<void> {
  const resolved =
    resolvePathAgainstBase(rawPath, workspacePath) ??
    resolvePathAgainstBase(rawPath, driveDir) ??
    rawPath;
  await bridge.openFileInHost(toHostFileUri(resolved));
}

export const DiffLineList: React.FC<{
  lines: ReadonlyArray<DiffLineEntry>;
  maxLines?: number;
  expanded?: boolean;
  onExpand?: () => void;
  expandLabel?: (remaining: number) => string;
}> = React.memo(({ lines, maxLines, expanded = true, onExpand, expandLabel }) => {
  const truncated = !expanded && maxLines !== undefined && lines.length > maxLines;
  const visible = truncated ? lines.slice(0, maxLines) : lines;
  return (
    <>
      {visible.map((line, idx) => (
        <div key={idx} className={line.kind === 'ctx' ? 'diff-line' : `diff-line ${line.kind}`}>
          {line.text || ' '}
        </div>
      ))}
      {truncated && onExpand && maxLines !== undefined && (
        <button type="button" className="step-diff-more" onClick={onExpand}>
          {expandLabel ? expandLabel(lines.length - maxLines) : `展开剩余 ${lines.length - maxLines} 行`}
        </button>
      )}
    </>
  );
});

function buildDiffLinesFromPreview(preview: AskDiffPreview): DiffLineEntry[] {
  if (preview.diff && preview.diff.trim()) {
    return preview.diff
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => ({ kind: classifyDiffLineKind(line, true), text: line }));
  }
  const oldLines = preview.oldText ? preview.oldText.replace(/\r\n?/g, '\n').split('\n') : [];
  const newLines = preview.newText ? preview.newText.replace(/\r\n?/g, '\n').split('\n') : [];
  const entries: DiffLineEntry[] = [];
  for (const l of oldLines) entries.push({ kind: 'del', text: `- ${l}` });
  for (const l of newLines) entries.push({ kind: 'add', text: `+ ${l}` });
  return entries;
}

function extractStepDiffLines(args?: unknown, output?: string): DiffLineEntry[] | null {
  if (args && typeof args === 'object') {
    const obj = args as Record<string, unknown>;
    const oldText =
      typeof obj.oldText === 'string'
        ? obj.oldText
        : typeof obj.Target === 'string'
          ? obj.Target
          : typeof obj.TargetContent === 'string'
            ? obj.TargetContent
            : undefined;
    const newText =
      typeof obj.newText === 'string'
        ? obj.newText
        : typeof obj.Replacement === 'string'
          ? obj.Replacement
          : typeof obj.ReplacementContent === 'string'
            ? obj.ReplacementContent
            : undefined;
    if (oldText !== undefined || newText !== undefined) {
      return buildDiffLinesFromPreview({
        path: String(obj.path ?? obj.TargetFile ?? ''),
        oldText,
        newText,
      });
    }
    if (typeof obj.diff === 'string' && obj.diff.trim()) {
      return buildDiffLinesFromPreview({ path: '', diff: obj.diff });
    }
    if (typeof obj.patch === 'string' && obj.patch.trim()) {
      return buildDiffLinesFromPreview({ path: '', diff: obj.patch });
    }
  }
  if (output && /^(?:diff --git|@@\s+-|\+\+\+\s+|---\s+)/m.test(output)) {
    return buildDiffLinesFromPreview({ path: '', diff: output });
  }
  return null;
}

// ============================================================================
// Sub-components
// ============================================================================

const LocationPills: React.FC<{ locations?: AskLocation[] }> = React.memo(({ locations }) => {
  if (!locations || locations.length === 0) return null;
  return (
    <div className="step-locations-row">
      {locations.map((loc, idx) => {
        const base = pathBasename(loc.path) || loc.path;
        const label = loc.line ? `${base}:${loc.line}` : base;
        const uri = toHostFileUri(loc.path) + (loc.line ? `#L${loc.line}` : '');
        return (
          <a
            key={`${loc.path}-${loc.line ?? 0}-${idx}`}
            href={uri}
            className="step-location-pill"
            title={`${loc.path}${loc.line ? `:${loc.line}` : ''}（点击打开或复制路径）`}
            onClick={(e) => {
              e.preventDefault();
              openFileWithFeedback(loc.path, loc.line);
            }}
          >
            <IconFile size={11} />
            <span>{label}</span>
          </a>
        );
      })}
    </div>
  );
});

const MessageAttachmentsRow: React.FC<{
  attachments?: ChatAttachment[];
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({ attachments, onPreviewImage }) => {
  if (!attachments || attachments.length === 0) return null;
  return (
    <div className="msg-files-row">
      {attachments.map((att, idx) => {
        const key = att.id || `${att.name}-${idx}`;
        if (att.kind === 'image' && att.data) {
          const mime = att.mimeType || 'image/png';
          const src = att.data.startsWith('data:') ? att.data : `data:${mime};base64,${att.data}`;
          return (
            <button
              key={key}
              type="button"
              className="msg-image-chip"
              title={`${att.name}（点击查看大图）`}
              style={{ cursor: onPreviewImage ? 'zoom-in' : 'default' }}
              onClick={() => onPreviewImage?.(src, att.name)}
            >
              <img src={src} alt={att.name} className="msg-image-thumb" />
              <span className="msg-image-name">{att.name}</span>
            </button>
          );
        }
          const rawPath = att.path || att.name;
          const uri = att.path ? toHostFileUri(att.path) : undefined;
          return uri ? (
            <a
              key={key}
              href={uri}
              className="msg-file-pill"
              title={`${rawPath}（点击打开或复制路径）`}
              onClick={(e) => {
                e.preventDefault();
                openFileWithFeedback(att.path || rawPath);
              }}
            >
              <IconFile size={11.5} />
              <span>{att.name || pathBasename(rawPath)}</span>
            </a>
          ) : (
            <span key={key} className="msg-file-pill">
              <IconFile size={11.5} />
              <span>{att.name}</span>
            </span>
          );
        })}
      </div>
    );
  },
);

const StepDetailPanel: React.FC<{
  toolName?: string;
  thinkingText?: string;
  args?: unknown;
  output?: string;
  locations?: AskLocation[];
  isError?: boolean;
  workspacePath?: string;
  driveDir?: string;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  toolName,
  thinkingText,
  args,
  output,
  locations,
  isError,
  workspacePath,
  driveDir,
  onPreviewImage,
}) => {
  const [expandedFull, setExpandedFull] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const paramRows = useMemo(() => formatKeyParams(args), [args]);
  const diffLines = useMemo(() => extractStepDiffLines(args, output), [args, output]);
  const isTerminal = Boolean(toolName && TERMINAL_TOOL_NAMES.has(toolName.toLowerCase()));

  const fullText = (thinkingText ?? output ?? '').trim();
  const isLong = fullText.length > LONG_OUTPUT_PREVIEW_CHARS;
  const displayedText =
    isLong && !expandedFull
      ? `${fullText.slice(0, LONG_OUTPUT_PREVIEW_CHARS)}…`
      : fullText;

  const handleCopy = () => {
    const payload =
      fullText || (diffLines ? diffLines.map((l) => l.text).join('\n') : JSON.stringify(args ?? '', null, 2));
    void copyTextSafe(payload).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    });
  };

  return (
    <div className="step-detail-box">
      <div className="step-detail-actions">
        {isLong && (
          <button
            type="button"
            className="step-mini-btn"
            onClick={() => setExpandedFull((v) => !v)}
          >
            {expandedFull ? '收起长文本' : `展开全部 (${fullText.length} 字符)`}
          </button>
        )}
        {(fullText || diffLines) && (
          <button type="button" className="step-mini-btn" onClick={handleCopy}>
            {copied ? <IconCheck size={11} /> : <IconCopy size={11} />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        )}
      </div>

      <LocationPills locations={locations} />

      {thinkingText && (
        <div className="step-detail-thinking-md">
          <Markdown
            text={displayedText}
            workspacePath={workspacePath}
            driveDir={driveDir}
            onPreviewImage={onPreviewImage}
          />
        </div>
      )}

      {paramRows.length > 0 && (
        <div className="step-kv-list">
          {paramRows.map((row, i) => (
            <div key={`${row.label}-${i}`} className="step-kv-row">
              <span className="step-kv-key">{row.label}</span>
              <span className="step-kv-val">{row.value}</span>
            </div>
          ))}
        </div>
      )}

      {diffLines && diffLines.length > 0 && (
        <div className="step-diff-box">
          <DiffLineList
            lines={diffLines}
            maxLines={60}
            expanded={expandedFull}
            onExpand={() => setExpandedFull(true)}
            expandLabel={(rem) => `还有 ${rem} 行变更 · 点击展开全部`}
          />
        </div>
      )}

      {!thinkingText && output && !(diffLines && /^(?:diff --git|@@\s+-|\+\+\+\s+|---\s+)/m.test(output)) && (
        <div className={`step-output-block ${isError ? 'error' : ''} ${isTerminal ? 'terminal' : ''}`}>
          <div className="step-output-label">
            {isTerminal && <IconTerminal size={11} />}
            <span>{isError ? '错误输出' : isTerminal ? '终端输出' : '输出'}</span>
          </div>
          <pre className={`step-output-pre ${expandedFull ? 'expanded' : ''}`}>
            {displayedText}
          </pre>
        </div>
      )}
    </div>
  );
});

const CompactDiffPreview: React.FC<{ preview: AskDiffPreview }> = React.memo(({ preview }) => {
  const lines = useMemo(() => buildDiffLinesFromPreview(preview), [preview]);
  const [showAll, setShowAll] = useState(false);

  return (
    <div className="ask-diff-box">
      {preview.path && (
        <div className="ask-diff-head">
          <IconDiff size={12} />
          <span className="ask-diff-path" title={preview.path}>
            {preview.path}
          </span>
        </div>
      )}
      <div className="ask-diff-body">
        <DiffLineList
          lines={lines}
          maxLines={40}
          expanded={showAll}
          onExpand={() => setShowAll(true)}
          expandLabel={(rem) => `展开剩余 ${rem} 行 Diff`}
        />
      </div>
    </div>
  );
});

// ============================================================================
// Transcript Grouping & Rows
// ============================================================================

interface RetryPromptPayload {
  text: string;
  attachments?: ChatAttachment[];
}

type TranscriptItem =
  | {
      kind: 'assistant_turn';
      key: string;
      events: EventRecord[];
      ts: string;
      lastUserPrompt: RetryPromptPayload | null;
    }
  | {
      kind: 'single';
      key: string;
      event: EventRecord;
      ts: string;
      lastUserPrompt: RetryPromptPayload | null;
    };

function buildTranscriptItems(events: EventRecord[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let pendingAssistant: EventRecord[] = [];
  let lastUserPrompt: RetryPromptPayload | null = null;

  const flushAssistant = () => {
    if (pendingAssistant.length === 0) return;
    const first = pendingAssistant[0];
    items.push({
      kind: 'assistant_turn',
      key: `turn-${first.jamId}-${first.seq}`,
      events: pendingAssistant,
      ts: first.ts,
      lastUserPrompt,
    });
    pendingAssistant = [];
  };

  for (const ev of events) {
    if (isInternalHiddenEvent(ev)) continue;
    if (ev.type === 'assistant') {
      const currentTurnId =
        (ev.payload as ExtendedAssistantPayload | undefined)?.turnId?.trim() || '';
      if (pendingAssistant.length > 0) {
        const prevEv = pendingAssistant[pendingAssistant.length - 1];
        const prevTurnId =
          (prevEv.payload as ExtendedAssistantPayload | undefined)?.turnId?.trim() || '';
        if (!prevTurnId || !currentTurnId || prevTurnId !== currentTurnId) {
          flushAssistant();
        }
      }
      pendingAssistant.push(ev);
      continue;
    }
    flushAssistant();
    if (ev.type === 'message') {
      const mp = ev.payload as Partial<MessageEventPayload> | undefined;
      if (mp?.actor?.type === 'user') {
        const text = mp.text ?? '';
        const msgAttachments = Array.isArray(mp.attachments) ? mp.attachments : undefined;
        if (text.trim() || (msgAttachments && msgAttachments.length > 0)) {
          lastUserPrompt = {
            text,
            ...(msgAttachments && msgAttachments.length > 0
              ? { attachments: msgAttachments }
              : {}),
          };
        }
      }
    }
    items.push({
      kind: 'single',
      key: `${ev.jamId}-${ev.seq}`,
      event: ev,
      ts: ev.ts,
      lastUserPrompt,
    });
  }
  flushAssistant();
  return items;
}

function computeIsSilentHousekeeping(
  rawReplyText: string,
  hasSilentFlag: boolean,
  isAutoWakeTurn: boolean,
): boolean {
  const strippedReply = rawReplyText.replace(/^\[SILENT\]\s*/i, '').trim();
  let isSilent =
    hasSilentFlag ||
    (isAutoWakeTurn && rawReplyText.startsWith('[SILENT]')) ||
    /^\[SILENT\](?:\s|$)/.test(rawReplyText);
  if (
    strippedReply.length > 220 ||
    /(?:^|\n)#{1,4}\s|(?:^|\n)[-*]\s|```/.test(strippedReply)
  ) {
    isSilent = false;
  }
  return isSilent;
}

function inspectAssistantTurnForRhythm(events: EventRecord[]): {
  isQuietOps: boolean;
  hasActivityLine: boolean;
} {
  let totalDurationMs = 0;
  let isAborted = false;
  let hasSilentFlag = false;
  let isAutoWakeTurn = false;
  let hasStep = false;
  const textSegments: string[] = [];

  for (const ev of events) {
    const p = ev.payload as ExtendedAssistantPayload | undefined;
    if (!p) continue;
    if (p.stopReason === 'aborted') isAborted = true;
    if (p.silentHousekeeping === true) hasSilentFlag = true;
    if (p.isAutoWake === true) isAutoWakeTurn = true;
    if (p.durationMs && p.durationMs > 0) totalDurationMs += p.durationMs;

    const blocks = Array.isArray(p.blocks) ? p.blocks : [];
    for (const block of blocks) {
      if (!block) continue;
      if (block.type === 'thinking') {
        if ((block.text ?? '').trim()) hasStep = true;
      } else if (block.type === 'tool_use') {
        hasStep = true;
      } else if (block.type === 'text') {
        if (block.text && block.text.trim()) textSegments.push(block.text);
      }
    }
  }

  const rawReplyText = textSegments.join('\n\n').trim();
  const isQuietOps = computeIsSilentHousekeeping(rawReplyText, hasSilentFlag, isAutoWakeTurn);
  const hasActivityLine = Boolean(formatDurationMs(totalDurationMs)) || hasStep || isAborted;
  return { isQuietOps, hasActivityLine };
}

interface TurnStepEntry {
  kind: 'thinking' | 'tool';
  status: 'thinking' | 'running' | 'ok' | 'error' | 'aborted';
  key: string;
  toolName?: string;
  title: string;
  paramSummary: string;
  durationMs?: number;
  thinkingText?: string;
  args?: unknown;
  output?: string;
  locations?: AskLocation[];
  isError?: boolean;
}

const StepRowEntry: React.FC<{
  step: TurnStepEntry;
  isLive?: boolean;
  open: boolean;
  onToggle: () => void;
  workspacePath?: string;
  driveDir?: string;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({ step, isLive = false, open, onToggle, workspacePath, driveDir, onPreviewImage }) => {
  const expandable = Boolean(
    step.thinkingText || step.args || step.output || step.locations?.length,
  );
  const stepDur = formatDurationMs(step.durationMs);
  const isThink = step.kind === 'thinking';
  const isRunning = step.status === 'running';
  const titleText = isThink
    ? isRunning
      ? '思考中'
      : stepDur
        ? `思考 ${stepDur}`
        : '已思考'
    : step.title;

  return (
    <div className="capy-step-entry">
      <div
        className={`capy-step-row ${expandable ? 'clickable' : 'static'} ${open ? 'open' : ''}`}
        onClick={() => expandable && onToggle()}
      >
        <span
          className={`capy-step-title ${isRunning ? 'is-active' : ''} ${
            isLive && isRunning ? 'capy-text-shimmer' : ''
          }`}
        >
          {titleText}
        </span>
        {!isThink && step.paramSummary && (
          <OverflowFadeText className="capy-step-target" title={step.paramSummary}>
            {step.paramSummary}
          </OverflowFadeText>
        )}
        {!isThink && stepDur && <span className="capy-step-dur">{stepDur}</span>}
        {step.status === 'error' && <span className="capy-step-err">失败</span>}
        {step.status === 'aborted' && <span className="capy-step-aborted">已中止</span>}
        {expandable && (
          <span className={`capy-step-chev ${open ? 'is-open' : ''}`} aria-hidden="true">
            <IconChevRight size={14} />
          </span>
        )}
      </div>
      {open && expandable && (
        <StepDetailPanel
          toolName={step.toolName}
          thinkingText={step.thinkingText}
          args={step.args}
          output={step.output}
          locations={step.locations}
          isError={step.isError}
          workspacePath={workspacePath}
          driveDir={driveDir}
          onPreviewImage={onPreviewImage}
        />
      )}
    </div>
  );
});

const ExecutionStepsSummary: React.FC<{
  steps: TurnStepEntry[];
  isLive: boolean;
  isOpen: boolean;
  onToggleOpen: () => void;
  expandedSteps: Record<string, boolean>;
  onToggleStep: (key: string) => void;
  startedAt?: string | null;
  durationMs?: number;
  isAborted?: boolean;
  liveStage?: RunStageKey;
  pendingQueueCount?: number;
  workspacePath?: string;
  driveDir?: string;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  steps,
  isLive,
  isOpen,
  onToggleOpen,
  expandedSteps,
  onToggleStep,
  startedAt,
  durationMs,
  isAborted = false,
  liveStage,
  pendingQueueCount = 0,
  workspacePath,
  driveDir,
  onPreviewImage,
}) => {
  const errorCount = useMemo(() => {
    let count = 0;
    for (const s of steps) {
      if (s.status === 'error') count++;
    }
    return count;
  }, [steps]);

  const durLabel = formatDurationMs(durationMs);
  const canExpand = steps.length > 0;

  if (!isLive && steps.length === 0 && !durLabel && !isAborted) {
    return null;
  }

  const activityState = isLive
    ? {
        kind: 'working' as const,
        stage: liveStage ?? 'thinking',
        startedAt: startedAt || new Date().toISOString(),
        pendingQueueCount,
        errorCount,
      }
    : {
        kind: 'settled' as const,
        durationLabel: durLabel || undefined,
        stepCount: steps.length,
        errorCount,
        isAborted,
      };

  return (
    <ActivityLine
      state={activityState}
      isOpen={isOpen && steps.length > 0}
      canExpand={canExpand}
      onToggleOpen={onToggleOpen}
    >
      {steps.length > 0 && (
        <div className="capy-exec-body">
          <div className={`capy-step-stream ${isLive ? 'live' : 'history'}`}>
            {steps.map((step) => (
              <StepRowEntry
                key={step.key}
                step={step}
                isLive={isLive}
                open={Boolean(expandedSteps[step.key])}
                onToggle={() => onToggleStep(step.key)}
                workspacePath={workspacePath}
                driveDir={driveDir}
                onPreviewImage={onPreviewImage}
              />
            ))}
          </div>
        </div>
      )}
    </ActivityLine>
  );
});

interface AssistantReplySegment {
  key: string;
  text: string;
  ts: string;
  modelLabel?: string;
  inputTokens: number;
  outputTokens: number;
  hasUsage: boolean;
  durLabel: string;
}

const AssistantTurnGroupRow: React.FC<{
  jamId: JamId;
  jamCode?: string;
  group: Extract<TranscriptItem, { kind: 'assistant_turn' }>;
  toolResultsByCallId: Map<string, ToolResultWithLocations>;
  modelDisplayById: Map<string, string>;
  canRegenerate?: boolean;
  canExcerptToNotes?: boolean;
  workspacePath?: string;
  driveDir?: string;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
  onQuoteReply?: (replyText: string) => void;
  onRegenerateTurn?: (prompt: RetryPromptPayload) => void;
  onExcerptToNotes?: (replyText: string) => Promise<boolean>;
}> = React.memo(
  ({
    jamId,
    jamCode,
    group,
    toolResultsByCallId,
    modelDisplayById,
    canRegenerate = true,
    canExcerptToNotes = false,
    workspacePath,
    driveDir,
    onGenUiAction,
    onPreviewImage,
    onQuoteReply,
    onRegenerateTurn,
    onExcerptToNotes,
  }) => {
  const firstEv = group.events[0];
  const anchorId = `ev-${jamId}-${firstEv.seq}`;
  const groupKey = `${anchorId}:turn-steps`;
  const [groupOpen, setGroupOpen] = useState<boolean>(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const onToggleStep = useCallback((key: string) => {
    setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const computed = useMemo(() => {
    const steps: TurnStepEntry[] = [];
    const textSegments: string[] = [];
    const replySegments: AssistantReplySegment[] = [];
    let totalDurationMs = 0;
    let totalIn = 0;
    let totalOut = 0;
    let hasUsage = false;
    let modelId: string | undefined;
    let isAbortedTurn = false;
    let hasSilentFlag = false;
    let isAutoWakeTurn = false;

    for (const ev of group.events) {
      const p = ev.payload as ExtendedAssistantPayload | undefined;
      if (!p) continue;
      if (p.stopReason === 'aborted') isAbortedTurn = true;
      if (p.silentHousekeeping === true) hasSilentFlag = true;
      if (p.isAutoWake === true) isAutoWakeTurn = true;
      if (p.durationMs && p.durationMs > 0) totalDurationMs += p.durationMs;
      if (p.usage) {
        hasUsage = true;
        totalIn += p.usage.inputTokens ?? 0;
        totalOut += p.usage.outputTokens ?? 0;
      }
      let evModelId = modelId;
      if (typeof p.model === 'string' && p.model) {
        modelId = p.model;
        evModelId = p.model;
      } else if (p.model && typeof p.model === 'object' && p.model.modelId) {
        modelId = p.model.modelId;
        evModelId = p.model.modelId;
      }

      let thinkIdx = 0;
      const evTextChunks: string[] = [];
      const blocks = Array.isArray(p.blocks) ? p.blocks : [];
      for (const block of blocks) {
        if (!block) continue;
        if (block.type === 'thinking') {
          const cleanThink = (block.text ?? '').trim();
          if (!cleanThink) continue;
          steps.push({
            kind: 'thinking',
            status: 'thinking',
            key: `${anchorId}:ev${ev.seq}:think:${thinkIdx++}`,
            title: '思考',
            paramSummary: cleanToolSummary(undefined, cleanThink.split('\n')[0]),
            thinkingText: cleanThink,
          });
        } else if (block.type === 'tool_use') {
          const res = block.toolCallId ? toolResultsByCallId.get(block.toolCallId) : undefined;
          const resBlocks = res && Array.isArray(res.blocks) ? res.blocks : [];
          const outputFromRes = res
            ? resBlocks
                .map((rb) => (rb?.type === 'text' ? rb.text : JSON.stringify(rb?.data, null, 2)))
                .join('\n')
            : undefined;
          const outputStr = outputFromRes || block.output;
          const stepStatus: TurnStepEntry['status'] =
            res?.isError || block.state === 'ERROR'
              ? 'error'
              : res !== undefined || block.state === 'DONE' || outputStr !== undefined
                ? 'ok'
                : 'aborted';
          const mergedLocs = mergeLocations(block.locations, res?.locations);
          steps.push({
            kind: 'tool',
            status: stepStatus,
            key: `${anchorId}:tool:${block.toolCallId || `${ev.seq}-${steps.length}`}`,
            toolName: block.toolName,
            title: formatToolDisplayName(block.toolName),
            paramSummary: cleanToolSummary(block.args, block.summary, block.toolName),
            durationMs: res?.durationMs ?? block.durationMs,
            args: block.args,
            output: outputStr,
            locations: mergedLocs,
            isError: stepStatus === 'error',
          });
        } else if (block.type === 'text') {
          if (block.text && block.text.trim()) {
            textSegments.push(block.text);
            evTextChunks.push(block.text);
          }
        }
      }

      if (evTextChunks.length > 0) {
        const segText = evTextChunks.join('\n\n').replace(/^\[SILENT\]\s*/i, '').trim();
        if (segText) {
          const evModelLabel = evModelId
            ? modelDisplayById.get(evModelId) ?? findAntigravityModel(evModelId)?.displayName ?? evModelId
            : undefined;
          replySegments.push({
            key: `seg-${ev.seq}`,
            text: segText,
            ts: formatChatTimestamp(ev.ts),
            modelLabel: evModelLabel,
            inputTokens: p.usage?.inputTokens ?? 0,
            outputTokens: p.usage?.outputTokens ?? 0,
            hasUsage: Boolean(p.usage),
            durLabel: formatDurationMs(p.durationMs),
          });
        }
      }
    }

    const errorStepCount = steps.filter((s) => s.status === 'error').length;
    const durLabel = formatDurationMs(totalDurationMs);
    const modelLabel = modelId
      ? modelDisplayById.get(modelId) ?? findAntigravityModel(modelId)?.displayName ?? modelId
      : undefined;
    const rawReplyText = textSegments.join('\n\n').trim();
    const strippedReply = rawReplyText.replace(/^\[SILENT\]\s*/i, '').trim();
    const isSilentHousekeeping = computeIsSilentHousekeeping(
      rawReplyText,
      hasSilentFlag,
      isAutoWakeTurn,
    );
    const replyText =
      isSilentHousekeeping || /^\[SILENT\](?:\s|$)/i.test(rawReplyText)
        ? strippedReply
        : rawReplyText;

    return {
      steps,
      totalDurationMs,
      errorStepCount,
      durLabel,
      modelLabel,
      totalIn,
      totalOut,
      hasUsage,
      isAbortedTurn,
      isSilentHousekeeping,
      replyText,
      replySegments,
    };
  }, [group.events, toolResultsByCallId, anchorId, modelDisplayById]);

  const {
    steps,
    totalDurationMs,
    errorStepCount,
    durLabel,
    modelLabel,
    totalIn,
    totalOut,
    hasUsage,
    isAbortedTurn,
    isSilentHousekeeping,
    replyText,
    replySegments,
  } = computed;

  if (isSilentHousekeeping) {
    const canExpandQuiet = steps.length > 0 || Boolean(replyText);
    const quietPreview = replyText ? stripMarkdownForPreview(replyText, 56) : '';
    const quietSummary =
      steps.length > 0
        ? `${steps.length} 项操作${durLabel ? ` · 耗时 ${durLabel}` : ''}`
        : `后台同步${durLabel ? ` · ${durLabel}` : ''}`;

    return (
      <div id={anchorId} className="agent-turn is-quiet-ops">
        <ActivityLine
          state={{
            kind: 'settled',
            customLabel: quietPreview && !groupOpen ? `${quietSummary} · ${quietPreview}` : quietSummary,
            stepCount: steps.length,
            errorCount: errorStepCount,
            isAborted: isAbortedTurn,
          }}
          isOpen={groupOpen && canExpandQuiet}
          canExpand={canExpandQuiet}
          onToggleOpen={() => setGroupOpen((v) => !v)}
        >
          {replyText && <div className="capy-quiet-ops-note">{replyText}</div>}
          {steps.length > 0 && (
            <div className="capy-step-stream history">
              {steps.map((step) => (
                <StepRowEntry
                  key={step.key}
                  step={step}
                  open={Boolean(expandedSteps[step.key])}
                  onToggle={() => onToggleStep(step.key)}
                  workspacePath={workspacePath}
                  driveDir={driveDir}
                  onPreviewImage={onPreviewImage}
                />
              ))}
            </div>
          )}
        </ActivityLine>
      </div>
    );
  }

  const handleExportTurnMarkdown = () => {
    if (!replyText || typeof document === 'undefined') return;
    const blob = new Blob([replyText], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${(jamCode || 'reply').replace(/[^a-zA-Z0-9_-]/g, '_')}-${firstEv.seq}.md`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const formattedTs = formatChatTimestamp(group.ts);

  return (
    <div id={anchorId} className="agent-turn">
      <ExecutionStepsSummary
        key={groupKey}
        steps={steps}
        isLive={false}
        isOpen={groupOpen}
        onToggleOpen={() => setGroupOpen((v) => !v)}
        expandedSteps={expandedSteps}
        onToggleStep={onToggleStep}
        durationMs={totalDurationMs}
        isAborted={isAbortedTurn}
        workspacePath={workspacePath}
        driveDir={driveDir}
        onPreviewImage={onPreviewImage}
      />

      {replySegments.length > 0 ? (
        replySegments.map((seg, segIdx) => {
          const isLastSeg = segIdx === replySegments.length - 1;
          const segTs = seg.ts || formattedTs || undefined;
          return (
            <div key={seg.key} className="agent-message-wrap msg-rail-host">
              <Markdown
                text={seg.text}
                onGenUiAction={onGenUiAction}
                onPreviewImage={onPreviewImage}
                workspacePath={workspacePath}
                driveDir={driveDir}
                stateScopeKey={`${jamId}:${anchorId}:${seg.key}`}
                headingIdPrefix={segIdx === 0 ? anchorId : undefined}
              />
              {isLastSeg && isAbortedTurn && <div className="msg-interrupted-note">已中止</div>}
              <MessageActionRail
                timestamp={segTs}
                copyText={seg.text}
                copyTitle="复制回复"
                onQuote={onQuoteReply ? () => onQuoteReply(seg.text) : undefined}
                onRegenerate={
                  group.lastUserPrompt && onRegenerateTurn
                    ? () => onRegenerateTurn(group.lastUserPrompt!)
                    : undefined
                }
                canRegenerate={canRegenerate}
                onExcerptToNotes={
                  canExcerptToNotes && onExcerptToNotes
                    ? () => onExcerptToNotes(seg.text)
                    : undefined
                }
                canExcerptToNotes={canExcerptToNotes}
                onExportMarkdown={handleExportTurnMarkdown}
                meta={{
                  modelLabel: seg.modelLabel || modelLabel,
                  inputTokens: seg.hasUsage ? seg.inputTokens : totalIn,
                  outputTokens: seg.hasUsage ? seg.outputTokens : totalOut,
                  hasUsage: seg.hasUsage || hasUsage,
                  durationLabel: seg.durLabel || durLabel || undefined,
                  timestamp: segTs,
                }}
              />
            </div>
          );
        })
      ) : (
        isAbortedTurn && (
          <div className="agent-message-wrap">
            <div className="msg-interrupted-note">已中止</div>
          </div>
        )
      )}
    </div>
  );
});

const EventRow: React.FC<{
  jamId: JamId;
  event: EventRecord;
  lastUserPrompt: RetryPromptPayload | null;
  workspacePath?: string;
  driveDir?: string;
  onRetryLastPrompt: (prompt: RetryPromptPayload) => void;
  onQuoteReply?: (text: string) => void;
  onOpenSettings?: () => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(
  ({
    jamId,
    event,
    lastUserPrompt,
    workspacePath,
    driveDir,
    onRetryLastPrompt,
    onQuoteReply,
    onOpenSettings,
    onGenUiAction,
    onPreviewImage,
  }) => {
    const anchorId = `ev-${jamId}-${event.seq}`;

    if (event.type === 'message') {
      const p = event.payload as Partial<MessageEventPayload> | undefined;
      if (!p) return null;
      const actor = p.actor;
      const formattedTs = formatChatTimestamp(event.ts);

      if (actor?.type === 'user') {
        const userText = p.text ?? '';
        return (
          <div id={anchorId} className="user-row">
            {userText && (
              <div className="user-bubble-wrap msg-rail-host">
                <div className="user-capsule">{userText}</div>
                <MessageActionRail
                  timestamp={formattedTs || undefined}
                  copyText={userText}
                  copyTitle="复制消息"
                  onQuote={onQuoteReply ? () => onQuoteReply(userText) : undefined}
                  meta={formattedTs ? { timestamp: formattedTs } : undefined}
                />
              </div>
            )}
            <MessageAttachmentsRow attachments={p.attachments} onPreviewImage={onPreviewImage} />
            {p.delivery === 'interrupt' && (
              <span className="user-meta">打断发送</span>
            )}
          </div>
        );
      }

      const senderLabel =
        actor?.type === 'agent'
          ? actor.code || actor.jamId || '船员'
          : actor?.service || '系统';
      const relText = p.text ?? '';

      return (
        <div id={anchorId} className="agent-turn">
          <div className="agent-rel-head">
            <span>↳ {senderLabel}</span>
          </div>
          {relText && (
            <div className="agent-message-wrap msg-rail-host">
              <Markdown
                text={relText}
                workspacePath={workspacePath}
                driveDir={driveDir}
                onGenUiAction={onGenUiAction}
                onPreviewImage={onPreviewImage}
                stateScopeKey={anchorId}
              />
              <MessageActionRail
                timestamp={formattedTs || undefined}
                copyText={relText}
                copyTitle="复制消息"
                onQuote={onQuoteReply ? () => onQuoteReply(relText) : undefined}
                meta={formattedTs ? { timestamp: formattedTs } : undefined}
              />
            </div>
          )}
          <MessageAttachmentsRow attachments={p.attachments} onPreviewImage={onPreviewImage} />
        </div>
      );
    }

    if (event.type === 'thread_completion') {
      return null;
    }

    if (event.type === 'compact') {
      return (
        <div id={anchorId} className="time-divider">
          上下文已压缩
        </div>
      );
    }

    if (event.type === 'control') {
      const p = event.payload as Partial<ControlEventPayload> | undefined;
      if (p?.command === 'reset_context') {
        return (
          <div id={anchorId} className="time-divider">
            已开启新会话上下文
          </div>
        );
      }
      return null;
    }

    if (event.type === 'notification') {
      const p = event.payload as Partial<NotificationEventPayload> | undefined;
      if (!p) return null;
      const summary = formatNotificationSummary(p as NotificationEventPayload);
      if (!summary) return null;
      return (
        <div id={anchorId} className="time-divider">
          {summary}
        </div>
      );
    }

    if (event.type === 'error') {
      const p = event.payload as Partial<ErrorEventPayload> | undefined;
      return (
        <div id={anchorId} className="error-card capy-error-card">
          <div className="capy-error-card-icon" aria-hidden="true">
            <IconAlertCircle size={16} />
          </div>
          <div className="capy-error-card-body">
            {p?.code && <div className="error-card-code">{p.code}</div>}
            <div className="error-card-msg">{p?.message || '未知错误'}</div>
            {(onOpenSettings ||
              (lastUserPrompt &&
                (lastUserPrompt.text.trim() || (lastUserPrompt.attachments?.length ?? 0) > 0))) && (
              <div className="error-card-actions">
                {lastUserPrompt &&
                  (lastUserPrompt.text.trim() || (lastUserPrompt.attachments?.length ?? 0) > 0) && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onRetryLastPrompt(lastUserPrompt)}
                  >
                    <IconRefresh size={12} />
                    <span>重试本轮</span>
                  </button>
                )}
                {onOpenSettings && (
                  <button type="button" className="btn sm ghost" onClick={onOpenSettings}>
                    打开设置
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      );
    }

    return null;
  },
);

// ============================================================================
// Interleaved Live Streaming Turn (Unified Layout with AssistantTurnGroupRow)
// ============================================================================

const LiveStreamingTurn: React.FC<{
  jam: Jam;
  delta?: StreamDelta;
  isOpen: boolean;
  onToggleOpen: () => void;
  hasSelfLiveAsk?: boolean;
  pendingQueueCount?: number;
  fallbackStartedAt?: string | null;
  workspacePath?: string;
  driveDir?: string;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  jam,
  delta,
  isOpen,
  onToggleOpen,
  hasSelfLiveAsk = false,
  pendingQueueCount = 0,
  fallbackStartedAt,
  workspacePath,
  driveDir,
  onGenUiAction,
  onPreviewImage,
}) => {
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const onToggleStep = useCallback((key: string) => {
    setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const items = useMemo<StreamItem[]>(() => {
    if (delta?.streamItems && delta.streamItems.length > 0) {
      return delta.streamItems;
    }
    const fallback: StreamItem[] = [];
    if (delta?.thinking?.trim()) {
      fallback.push({ kind: 'thinking', id: 'legacy-think', text: delta.thinking });
    }
    if (delta?.steps?.length) {
      for (const s of delta.steps) {
        fallback.push({
          kind: 'tool',
          id: s.toolCallId || `legacy-step-${s.stepIndex}`,
          step: s,
        });
      }
    }
    if (delta?.text?.trim()) {
      fallback.push({ kind: 'text', id: 'legacy-text', text: delta.text });
    }
    return fallback;
  }, [delta]);

  const { steps, liveProse, hasActiveTool, hasTailThinking } = useMemo(() => {
    const outSteps: TurnStepEntry[] = [];
    const proseSegments: string[] = [];
    let activeToolFlag = false;
    let tailThinkingFlag = false;

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const isTail = idx === items.length - 1;

      if (item.kind === 'thinking') {
        const cleanThink = item.text.trim();
        if (!cleanThink) continue;
        outSteps.push({
          kind: 'thinking',
          status: isTail ? 'running' : 'thinking',
          key: `live-think:${jam.id}:${item.id}`,
          title: '思考',
          paramSummary: cleanToolSummary(undefined, cleanThink.split('\n')[0]),
          thinkingText: cleanThink,
        });
        if (isTail) {
          tailThinkingFlag = true;
        }
      } else if (item.kind === 'tool') {
        const step = item.step;
        const thinking = isThinkingStep(step);
        const isActive = step.state === 'ACTIVE';
        const isErr = step.state === 'ERROR';
        if (thinking) {
          outSteps.push({
            kind: 'thinking',
            status: isActive && isTail ? 'running' : isErr ? 'error' : 'thinking',
            key: `live-tool:${jam.id}:${item.id}`,
            toolName: step.toolName,
            title: '思考',
            paramSummary: cleanToolSummary(step.parameters, step.summary),
            durationMs: step.durationMs,
            args: step.parameters,
            output: step.output,
            locations: step.locations,
            isError: isErr,
          });
          if (isActive && isTail) {
            tailThinkingFlag = true;
          }
        } else {
          const toolOrType = step.toolName || step.stepType;
          const label = formatToolDisplayName(toolOrType);
          const paramSummary = cleanToolSummary(step.parameters, step.summary, toolOrType);
          outSteps.push({
            kind: 'tool',
            status: isErr ? 'error' : isActive ? 'running' : 'ok',
            key: `live-tool:${jam.id}:${item.id}`,
            toolName: step.toolName,
            title: label,
            paramSummary,
            durationMs: step.durationMs,
            args: step.parameters,
            output: step.output,
            locations: step.locations,
            isError: isErr,
          });
          if (isActive) {
            activeToolFlag = true;
          }
        }
      } else if (item.kind === 'text') {
        if (item.text) proseSegments.push(item.text);
      }
    }

    if (delta?.tool && outSteps.length === 0) {
      activeToolFlag = true;
    }

    return {
      steps: outSteps,
      liveProse: proseSegments.join('\n\n'),
      hasActiveTool: activeToolFlag,
      hasTailThinking: tailThinkingFlag,
    };
  }, [items, jam.id, delta?.tool]);

  const liveStage: RunStageKey = hasSelfLiveAsk || jam.status === 'waiting'
    ? 'waiting_approval'
    : hasActiveTool
      ? 'running_tool'
      : hasTailThinking || (Boolean(delta?.thinking?.trim()) && !liveProse.trim())
        ? 'thinking'
        : !liveProse.trim() && steps.length === 0 && !delta?.tool?.trim()
          ? 'waiting_first_token'
          : 'thinking';

  const startedAt = jam.activeRunStartedAt || fallbackStartedAt || jam.updatedAt;
  const scopeId = delta?.runId ? `live:${jam.id}:${delta.runId}` : `live:${jam.id}`;

  return (
    <div className="agent-turn live-turn msg-enter">
      <ExecutionStepsSummary
        steps={steps}
        isLive={true}
        isOpen={isOpen && steps.length > 0}
        onToggleOpen={onToggleOpen}
        expandedSteps={expandedSteps}
        onToggleStep={onToggleStep}
        startedAt={startedAt}
        liveStage={liveStage}
        pendingQueueCount={pendingQueueCount}
        workspacePath={workspacePath}
        driveDir={driveDir}
        onPreviewImage={onPreviewImage}
      />

      {liveProse.trim() && (
        <div className="agent-message-wrap">
          <Markdown
            text={liveProse}
            streaming
            workspacePath={workspacePath}
            driveDir={driveDir}
            onGenUiAction={onGenUiAction}
            onPreviewImage={onPreviewImage}
            stateScopeKey={scopeId}
          />
        </div>
      )}
    </div>
  );
});

const LiveStreamingTurnSlot: React.FC<{
  jam: Jam;
  deltaOverride?: StreamDelta;
  isOpen: boolean;
  onToggleOpen: () => void;
  hasSelfLiveAsk?: boolean;
  pendingQueueCount?: number;
  fallbackStartedAt?: string;
  workspacePath?: string;
  driveDir?: string;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
  isNearBottomRef: React.MutableRefObject<boolean>;
  isProgrammaticScrollRef: React.MutableRefObject<boolean>;
  onScrollToBottom: (behavior?: ScrollBehavior) => void;
}> = React.memo(({
  jam,
  deltaOverride,
  isOpen,
  onToggleOpen,
  hasSelfLiveAsk = false,
  pendingQueueCount = 0,
  fallbackStartedAt,
  workspacePath,
  driveDir,
  onGenUiAction,
  onPreviewImage,
  isNearBottomRef,
  isProgrammaticScrollRef,
  onScrollToBottom,
}) => {
  const subscribedDelta = useJamDelta(deltaOverride !== undefined ? null : jam.id);
  const activeDelta = deltaOverride ?? subscribedDelta;
  const scrollRafRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!isNearBottomRef.current || isProgrammaticScrollRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (!isNearBottomRef.current || isProgrammaticScrollRef.current) return;
      onScrollToBottom('auto');
    });
  }, [
    jam.id,
    activeDelta?.streamItems?.length,
    activeDelta?.text,
    activeDelta?.thinking,
    activeDelta?.tool,
    isNearBottomRef,
    isProgrammaticScrollRef,
    onScrollToBottom,
  ]);

  return (
    <LiveStreamingTurn
      jam={jam}
      delta={activeDelta}
      isOpen={isOpen}
      onToggleOpen={onToggleOpen}
      hasSelfLiveAsk={hasSelfLiveAsk}
      pendingQueueCount={pendingQueueCount}
      fallbackStartedAt={fallbackStartedAt}
      workspacePath={workspacePath}
      driveDir={driveDir}
      onGenUiAction={onGenUiAction}
      onPreviewImage={onPreviewImage}
    />
  );
});

const subscribeBridgeStore = (listener: () => void) => bridge.subscribe(listener);
const getFalse = () => false;
const getTrue = () => true;

// ============================================================================
// Main ChatPane Component
// ============================================================================

interface OptimisticMsg {
  id: string;
  text: string;
  attachments?: ChatAttachment[];
  delivery: ChatDelivery;
  afterSeq: number;
}

interface SlashEntry {
  name: string;
  description: string;
  group: SlashGroupKey;
  isPrinciple?: boolean;
  isPoteto?: boolean;
  source?: SkillCatalogItem['source'];
}

const EMPTY_ATTACHMENTS: ChatAttachment[] = [];

interface AwaitingRunMeta {
  afterSeq: number;
  startedAt: string;
}

const ChatPaneInner: React.FC<ChatPaneProps> = ({
  jam,
  captain = null,
  crewList = [],
  events: eventsProp,
  delta,
  asks,
  worktree,
  recentWorkspaces = [],
  excludeAskJamId = null,
  settings,
  models,
  bridgeStatus: _bridgeStatus,
  isCrewView = false,
  workspaceBranch = null,
  onBindWorkspace,
  onSelectCrew,
  onOpenBridge,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect: _onReconnect,
  onGenUiAction,
  onPreviewImage,
}) => {
  const subscribedEvents = useJamEvents(eventsProp === undefined ? jam.id : null);
  const events = eventsProp ?? subscribedEvents;
  const subscribeHydratedEvents = useCallback(
    (listener: () => void) =>
      eventsProp !== undefined ? () => undefined : bridge.subscribeEvents(jam.id, listener),
    [eventsProp, jam.id],
  );
  const getHydratedSnapshot = useCallback(
    () => (eventsProp !== undefined ? true : bridge.isEventsHydrated(jam.id)),
    [eventsProp, jam.id],
  );
  const isEventsHydrated = useSyncExternalStore(
    subscribeHydratedEvents,
    getHydratedSnapshot,
    getTrue,
  );
  const hasSubscribedDelta = useHasJamDelta(delta !== undefined ? null : jam.id);
  const hasAnyDelta = Boolean(delta) || hasSubscribedDelta;
  const { draft, setDraft, restoreDraft, clearPersistedDraft } = useComposerDraft(jam.id);
  const [attachmentsByJam, setAttachmentsByJam] = useState<Record<JamId, ChatAttachment[]>>({});
  const attachments = attachmentsByJam[jam.id] ?? EMPTY_ATTACHMENTS;
  const setAttachmentsForJam = useCallback(
    (targetJamId: JamId, action: React.SetStateAction<ChatAttachment[]>) => {
      setAttachmentsByJam((prev) => {
        const cur = prev[targetJamId] ?? EMPTY_ATTACHMENTS;
        const next = typeof action === 'function' ? action(cur) : action;
        if (next === cur) return prev;
        if (next.length === 0) {
          if (!(targetJamId in prev)) return prev;
          const copy = { ...prev };
          delete copy[targetJamId];
          return copy;
        }
        return { ...prev, [targetJamId]: next };
      });
    },
    [],
  );
  const setAttachments = useCallback(
    (action: React.SetStateAction<ChatAttachment[]>) => {
      setAttachmentsForJam(jam.id, action);
    },
    [jam.id, setAttachmentsForJam],
  );
  const getHasMoreOlderSnapshot = useCallback(() => bridge.hasMoreEvents(jam.id), [jam.id]);
  const hasMoreOlder = useSyncExternalStore(
    subscribeBridgeStore,
    getHasMoreOlderSnapshot,
    getFalse,
  );
  const [loadingOlder, setLoadingOlder] = useState(false);

  // Popover states
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [modelQuery, setModelQuery] = useState('');
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [attachFilePickerMode, setAttachFilePickerMode] = useState(false);
  const [attachFileQuery, setAttachFileQuery] = useState('');
  const [attachFiles, setAttachFiles] = useState<WorkspaceFileEntry[]>([]);
  const [attachFilesLoading, setAttachFilesLoading] = useState(false);

  // Slash & @ Mention states
  const [slashOpen, setSlashOpen] = useState(false);
  const [slashQuery, setSlashQuery] = useState('');
  const [activeSlashIdx, setActiveSlashIdx] = useState(0);
  const [skillCatalog, setSkillCatalog] = useState<SkillCatalogItem[]>([]);

  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionFiles, setMentionFiles] = useState<WorkspaceFileEntry[]>([]);
  const [mentionTruncated, setMentionTruncated] = useState(false);
  const [mentionDriveFiles, setMentionDriveFiles] = useState<DriveFileInfo[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [activeMentionIdx, setActiveMentionIdx] = useState(0);

  // Waiting crew capsule & Approval queue states
  const [crewCapsuleOpen, setCrewCapsuleOpen] = useState(false);
  const [focusedAskIdx, setFocusedAskIdx] = useState(0);
  const [respondingAskIds, setRespondingAskIds] = useState<Record<string, boolean>>({});
  const [clarifyDraftByAskId, setClarifyDraftByAskId] = useState<Record<string, string>>({});
  const [selectedClarifyOptionByAskId, setSelectedClarifyOptionByAskId] = useState<Record<string, string>>({});

  // Action busy states
  const [pendingQueueBusyId, setPendingQueueBusyId] = useState<string | null>(null);
  const [resumingCaptain, setResumingCaptain] = useState(false);
  const [releasingPerson, setReleasingPerson] = useState(false);
  const [bindingWorkspace, setBindingWorkspace] = useState(false);
  const [workspacePopoverOpen, setWorkspacePopoverOpen] = useState(false);
  const [savingOrchestratorConfig, setSavingOrchestratorConfig] = useState(false);
  const [switchingAskAuto, setSwitchingAskAuto] = useState(false);
  const [isComposing, setIsComposing] = useState(false);

  // Optimistic / UI states
  const [localModelOverride, setLocalModelOverride] = useState<string | null>(null);
  const [localThoughtOverride, setLocalThoughtOverride] = useState<string | null>(null);
  const [activeMinimapId, setActiveMinimapId] = useState<string | null>(null);
  const [hoveredMinimap, setHoveredMinimap] = useState<{
    id: string;
    label: string;
    top: number;
  } | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [optimisticMsgs, setOptimisticMsgs] = useState<Record<string, OptimisticMsg[]>>({});
  const [awaitingRunByJam, setAwaitingRunByJam] = useState<Record<string, AwaitingRunMeta>>({});
  const [lastSentPromptByJam, setLastSentPromptByJam] = useState<Record<string, RetryPromptPayload>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [unreadBelowCount, setUnreadBelowCount] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const [liveStepsCollapsed, setLiveStepsCollapsed] = useState(false);
  const [dismissedWaitingKey, setDismissedWaitingKey] = useState<string | null>(null);
  const [pendingGenUiAction, setPendingGenUiAction] = useState<{
    text: string;
    label?: string;
  } | null>(null);

  // Refs
  const paneRootRef = useRef<HTMLElement>(null);
  const paneBodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const minimapRailRef = useRef<HTMLDivElement>(null);
  const virtualTranscriptRef = useRef<VirtualTranscriptHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const bottomWorkspaceBtnRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const isProgrammaticScrollRef = useRef(false);
  const smoothScrollTimerRef = useRef<number | null>(null);
  const runStartFallbackRef = useRef<Record<string, string>>({});
  const prevJamStatusRef = useRef<Record<string, string>>({});
  const prevJamIdForUnreadRef = useRef<JamId>(jam.id);
  const prevTailTranscriptKeyRef = useRef<string | null>(null);
  const manualStepsToggleRef = useRef<Record<string, boolean>>({});

  const attachPopoverAnchorRef = useRef<HTMLDivElement>(null);
  const modelPopoverAnchorRef = useRef<HTMLDivElement>(null);
  const crewCapsuleAnchorRef = useRef<HTMLDivElement>(null);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const mentionMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const mentionItemRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const minimapCacheRef = useRef(createMinimapIndexCache());
  const minimapEntriesRef = useRef<MinimapEntry[]>([]);
  const minimapSpyRafRef = useRef<number | null>(null);

  const onPreviewImageRef = useRef(onPreviewImage);
  onPreviewImageRef.current = onPreviewImage;

  const handlePreviewImage = useCallback((src: string, alt?: string) => {
    onPreviewImageRef.current?.(src, alt);
  }, []);

  // Listen for global Ctrl+L focus composer CustomEvent
  useEffect(() => {
    const handleFocusComposer = (ev: Event) => {
      const root = paneRootRef.current;
      if (!root) return;
      const detail = (ev as CustomEvent<{ jamId?: JamId } | undefined>).detail;
      if (detail?.jamId) {
        if (detail.jamId !== jam.id) return;
      } else {
        const activeEl = document.activeElement;
        const focusedPane = activeEl instanceof Element ? activeEl.closest('.chat-pane') : null;
        if (focusedPane) {
          if (focusedPane !== root) return;
        } else {
          const allPanes = document.querySelectorAll('.chat-pane');
          if (isCrewView && allPanes.length > 1) return;
        }
      }
      const el = textareaRef.current;
      if (!el || el.disabled) return;
      el.focus();
      const len = el.value.length;
      el.setSelectionRange(len, len);
    };
    window.addEventListener('captain-focus-composer', handleFocusComposer as EventListener);
    return () => {
      window.removeEventListener('captain-focus-composer', handleFocusComposer as EventListener);
    };
  }, [jam.id, isCrewView]);

  // Restore per-jam manual collapse preference on switch
  useEffect(() => {
    setLiveStepsCollapsed(Boolean(manualStepsToggleRef.current[jam.id]));
    setUnreadBelowCount(0);
    setPendingGenUiAction(null);
  }, [jam.id]);

  // Cleanup timers
  useEffect(() => {
    return () => {
      if (smoothScrollTimerRef.current !== null) {
        window.clearTimeout(smoothScrollTimerRef.current);
      }
      if (minimapSpyRafRef.current !== null) {
        window.cancelAnimationFrame(minimapSpyRafRef.current);
      }
    };
  }, []);

  const clearAwaitingRun = useCallback((targetId: string) => {
    setAwaitingRunByJam((prev) => {
      if (!prev[targetId]) return prev;
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
  }, []);

  const syncScrollBottomIndicator = useCallback(() => {
    const cur = scrollRef.current;
    if (!cur) return;
    const dist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
    const near = dist < 36;
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
    if (near) {
      setUnreadBelowCount(0);
    }
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
      if (behavior === 'smooth') {
        setUnreadBelowCount(0);
      }
      if (virtualTranscriptRef.current) {
        virtualTranscriptRef.current.scrollToBottom(behavior);
        return;
      }
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (!el) return;
        if (behavior === 'smooth') {
          isProgrammaticScrollRef.current = true;
          isNearBottomRef.current = true;
          if (smoothScrollTimerRef.current !== null) {
            window.clearTimeout(smoothScrollTimerRef.current);
          }
          el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          smoothScrollTimerRef.current = window.setTimeout(() => {
            isProgrammaticScrollRef.current = false;
            smoothScrollTimerRef.current = null;
            syncScrollBottomIndicator();
          }, 420);
        } else {
          el.scrollTop = el.scrollHeight;
        }
      });
    },
    [syncScrollBottomIndicator],
  );

  const handleTranscriptScroll = useCallback(() => {
    if (isProgrammaticScrollRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < 36;
    isNearBottomRef.current = near;
    setShowScrollBottom(!near);
    if (near) {
      setUnreadBelowCount(0);
    }

    if (minimapSpyRafRef.current !== null) return;
    minimapSpyRafRef.current = window.requestAnimationFrame(() => {
      minimapSpyRafRef.current = null;
      const cur = scrollRef.current;
      const entries = minimapEntriesRef.current;
      if (!cur || entries.length < 6) return;
      const curDist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
      if (curDist < 36) {
        setActiveMinimapId(entries[entries.length - 1].id);
        return;
      }
      const containerTop = cur.getBoundingClientRect().top + 56;
      const mountedRange = virtualTranscriptRef.current?.getMountedRange();
      const candidates =
        mountedRange && mountedRange.total > VIRTUAL_TRANSCRIPT_THRESHOLD
          ? entries.filter(
              (entry) =>
                entry.itemIndex >= mountedRange.start && entry.itemIndex <= mountedRange.end,
            )
          : entries;
      if (candidates.length === 0) return;

      let lo = 0;
      let hi = candidates.length - 1;
      let bestIdx = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const node = document.getElementById(candidates[mid].id);
        if (!node) {
          hi = mid - 1;
          continue;
        }
        if (node.getBoundingClientRect().top <= containerTop) {
          bestIdx = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      setActiveMinimapId(candidates[bestIdx].id);
    });
  }, []);

  const handleTranscriptWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      // User intentionally scrolled upward — immediately release auto-stick-to-bottom
      if (smoothScrollTimerRef.current !== null) {
        window.clearTimeout(smoothScrollTimerRef.current);
        smoothScrollTimerRef.current = null;
      }
      virtualTranscriptRef.current?.cancelScroll();
      isProgrammaticScrollRef.current = false;
      isNearBottomRef.current = false;
      setShowScrollBottom(true);
    }
  }, []);

  const handleLoadOlderEvents = useCallback(async () => {
    if (loadingOlder || !hasMoreOlder) return;
    const el = scrollRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;
    setLoadingOlder(true);
    setSendError(null);
    try {
      await bridge.loadOlderEvents(jam.id, 300);
      if (el) {
        isProgrammaticScrollRef.current = true;
        isNearBottomRef.current = false;
        requestAnimationFrame(() => {
          const cur = scrollRef.current;
          if (cur) {
            const addedHeight = cur.scrollHeight - prevScrollHeight;
            cur.scrollTop = prevScrollTop + Math.max(0, addedHeight);
          }
          requestAnimationFrame(() => {
            isProgrammaticScrollRef.current = false;
          });
        });
      }
    } catch (err) {
      setSendError(`加载更早历史记录失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoadingOlder(false);
    }
  }, [jam.id, loadingOlder, hasMoreOlder]);

  const adjustTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!el.value) {
      if (el.style.height !== '') {
        el.style.height = '';
      }
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 224)}px`;
  }, []);

  // Auto-resize textarea on draft change and container width resize (e.g. split pane)
  useLayoutEffect(() => {
    adjustTextareaHeight();
  }, [draft, adjustTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      adjustTextareaHeight();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [adjustTextareaHeight]);

  // Reset transient UI state on jam switch
  useEffect(() => {
    setLocalModelOverride(null);
    setLocalThoughtOverride(null);
    setSendError(null);
    setIsStopping(false);
    setModelPopoverOpen(false);
    setModelQuery('');
    setAttachMenuOpen(false);
    setAttachFilePickerMode(false);
    setWorkspacePopoverOpen(false);
    setCrewCapsuleOpen(false);
    setSlashOpen(false);
    setMentionOpen(false);
    setFocusedAskIdx(0);
    setActiveMinimapId(null);
    setHoveredMinimap(null);
    if (smoothScrollTimerRef.current !== null) {
      window.clearTimeout(smoothScrollTimerRef.current);
      smoothScrollTimerRef.current = null;
    }
    isProgrammaticScrollRef.current = false;
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
    scrollToBottom('auto');
  }, [jam.id, scrollToBottom]);

  // Sync optimistic overrides when jam props update
  useEffect(() => {
    setLocalModelOverride(null);
  }, [jam.id, jam.model]);

  useEffect(() => {
    setLocalThoughtOverride(null);
  }, [jam.id, jam.acpThoughtLevel]);

  const lastEventSeq = events.length > 0 ? events[events.length - 1].seq : 0;

  // Track jam.status transitions for persistent awaiting/stage indicator (zero artificial timeout hiding)
  useEffect(() => {
    const prevStatus = prevJamStatusRef.current[jam.id];
    prevJamStatusRef.current[jam.id] = jam.status;
    const awaitingMeta = awaitingRunByJam[jam.id];

    if (jam.status !== 'working') {
      setIsStopping(false);
      if (jam.status !== 'waiting') {
        delete runStartFallbackRef.current[jam.id];
      }
    }

    if (jam.status === 'working' || jam.status === 'error' || jam.status === 'waiting') {
      if (jam.status === 'working' && prevStatus !== 'working' && manualStepsToggleRef.current[jam.id] === undefined) {
        setLiveStepsCollapsed(false);
      }
      if (jam.status === 'working' && awaitingMeta && !runStartFallbackRef.current[jam.id]) {
        runStartFallbackRef.current[jam.id] = awaitingMeta.startedAt;
      }
      clearAwaitingRun(jam.id);
      return;
    }

    if ((jam.status === 'idle' || jam.status === 'done') && awaitingMeta) {
      const hasReply = events.some(
        (ev) =>
          ev.seq > awaitingMeta.afterSeq &&
          (ev.type === 'assistant' || ev.type === 'error' || ev.type === 'thread_completion'),
      );
      if (prevStatus === 'working' || hasReply) {
        clearAwaitingRun(jam.id);
      }
    }
  }, [jam.id, jam.status, lastEventSeq, events, awaitingRunByJam, clearAwaitingRun]);

  // Auto-scroll when near bottom (never fights active upward scroll or Minimap jump)
  const currentOptimisticList = optimisticMsgs[jam.id] ?? [];
  const promptHistory = useMemo(
    () =>
      extractPromptHistory(
        events,
        currentOptimisticList.map((m) => m.text),
      ),
    [events, currentOptimisticList],
  );
  const applyHistoryText = useCallback(
    (text: string, caretPos: number) => {
      setDraft(text);
      setSlashOpen(false);
      setMentionOpen(false);
      setSendError(null);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          const safePos = Math.max(0, Math.min(caretPos, el.value.length));
          el.setSelectionRange(safePos, safePos);
        }
      });
    },
    [setDraft],
  );
  const { handleHistoryKeyDown, resetHistoryBrowsing } = usePromptHistory({
    jamId: jam.id,
    history: promptHistory,
    draft,
    applyHistoryText,
  });

  useEffect(() => {
    if (!isNearBottomRef.current || isProgrammaticScrollRef.current) return;
    scrollToBottom('auto');
  }, [
    jam.id,
    lastEventSeq,
    currentOptimisticList.length,
    hasAnyDelta,
    scrollToBottom,
  ]);

  // Native file drop listener via bridge.onFileDrop
  const addAttachmentsFromPaths = useCallback(
    async (paths: string[], targetJamId: JamId = jam.id) => {
      for (const rawPath of paths) {
        const trimmed = rawPath.trim();
        if (!trimmed) continue;
        try {
          const att = await loadAttachmentFromPath(trimmed);
          setAttachmentsForJam(targetJamId, (prev) => {
            if (prev.some((p) => p.path && p.path === att.path)) return prev;
            return [...prev, att];
          });
        } catch (err) {
          setSendError(
            `无法附加文件「${pathBasename(trimmed) || trimmed}」：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    },
    [jam.id, setAttachmentsForJam],
  );

  useEffect(() => {
    const pending = bridge.consumePendingDroppedFiles(jam.id);
    if (pending.length > 0) {
      void addAttachmentsFromPaths(pending, jam.id);
    }
    return bridge.onJamFileDrop(jam.id, (paths) => {
      if (paths.length === 0) return;
      void addAttachmentsFromPaths(paths, jam.id);
    });
  }, [addAttachmentsFromPaths, jam.id]);

  // Close popovers on outside click or Escape via LIFO stack
  const anyPopoverOpen =
    modelPopoverOpen || attachMenuOpen || crewCapsuleOpen || slashOpen || mentionOpen;
  const hasComposerOverlayOpen = anyPopoverOpen;

  useEffect(() => {
    if (!hasComposerOverlayOpen) return;
    return registerEscapeHandler(() => {
      setModelPopoverOpen(false);
      setModelQuery('');
      setAttachMenuOpen(false);
      setAttachFilePickerMode(false);
      setCrewCapsuleOpen(false);
      setSlashOpen(false);
      setMentionOpen(false);
      return true;
    });
  }, [hasComposerOverlayOpen]);

  useEffect(() => {
    if (!anyPopoverOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (modelPopoverOpen && !modelPopoverAnchorRef.current?.contains(target)) {
        setModelPopoverOpen(false);
        setModelQuery('');
      }
      if (attachMenuOpen && !attachPopoverAnchorRef.current?.contains(target)) {
        setAttachMenuOpen(false);
        setAttachFilePickerMode(false);
      }
      if (crewCapsuleOpen && !crewCapsuleAnchorRef.current?.contains(target)) {
        setCrewCapsuleOpen(false);
      }
      if (
        slashOpen &&
        !slashMenuRef.current?.contains(target) &&
        !textareaRef.current?.contains(target)
      ) {
        setSlashOpen(false);
      }
      if (
        mentionOpen &&
        !mentionMenuRef.current?.contains(target) &&
        !textareaRef.current?.contains(target)
      ) {
        setMentionOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [
    anyPopoverOpen,
    modelPopoverOpen,
    attachMenuOpen,
    crewCapsuleOpen,
    slashOpen,
    mentionOpen,
  ]);

  // Role flags: standalone Session vs Captain main vs Crew
  const isSessionView = jam.role === 'session' || !captain;
  const isCaptainMainView = !isSessionView && !isCrewView;
  const allowNativeSwarm = isCrewView || isSessionView;
  const captainTasks = useCaptainTasks(mentionOpen && !isSessionView ? captain?.jamId : null);

  // Effective workspace path & Drive detection (never leak internal cap_01M8... IDs)
  const effectiveWorkspacePath = jam.workspacePath || captain?.defaultWorkspacePath || '';
  const isUsingDriveOnly = isSessionView
    ? !effectiveWorkspacePath.trim()
    : isCaptainDrivePath(effectiveWorkspacePath, captain?.driveDir);
  const hasBoundWorkspace = !isUsingDriveOnly && Boolean(effectiveWorkspacePath.trim());
  const workspaceDisplayName = isUsingDriveOnly
    ? ''
    : pathBasename(effectiveWorkspacePath) || effectiveWorkspacePath;

  const isCaptainPaused = isCaptainMainView && Boolean(captain?.paused);

  // Merge official models with enabled Pi custom models (idempotent if caller already merged)
  const effectiveModels = useMemo(
    () => mergeModelsWithCustom(models, settings?.customModels),
    [models, settings?.customModels],
  );

  const modelDisplayById = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of effectiveModels) {
      if (!m?.id) continue;
      const label = m.isCustom || isCustomModelId(m.id)
        ? `${m.displayName || m.name || m.id} · Pi`
        : m.displayName || m.name || m.id;
      map.set(m.id, label);
    }
    return map;
  }, [effectiveModels]);

  // Dynamic Model & Thought Level Resolution
  // Priority: local override > jam.model / jam.acpThoughtLevel / jam.acpMode > configOptions > settings
  const modelCatalog = useMemo(
    () => resolveModelFamilies(jam.configOptions, effectiveModels),
    [jam.configOptions, effectiveModels],
  );

  const effectiveModelId =
    localModelOverride ??
    (jam.model?.trim() ? jam.model : undefined) ??
    modelCatalog.currentModelValue ??
    settings?.defaultModel ??
    DEFAULT_MODEL;

  const {
    activeFamily,
    isActiveCustomModel,
    customSupportsThinking: customModelSupportsThinking,
    supportedEfforts,
    hasDynamicThoughtOptions,
    canAdjustEffort,
    currentThoughtValue,
    activeEffortTier,
  } = useMemo(
    () =>
      deriveModelSelectionMeta({
        effectiveModelId,
        families: modelCatalog.families,
        thoughtOverride: localThoughtOverride ?? jam.acpThoughtLevel,
        catalogCurrentThought: modelCatalog.currentThoughtValue,
      }),
    [
      effectiveModelId,
      modelCatalog.families,
      modelCatalog.currentThoughtValue,
      localThoughtOverride,
      jam.acpThoughtLevel,
    ],
  );

  const currentModeValue = resolveEffectiveAcpMode(
    jam.acpMode?.trim() ? jam : modelCatalog.currentModeValue ? { acpMode: modelCatalog.currentModeValue } : jam,
    settings,
  );

  const isOrchestratorModel = !isActiveCustomModel && isOrchestratorModelId(activeFamily.id);
  const orchestratorShortSummary = useMemo(
    () =>
      isOrchestratorModel
        ? formatOrchestratorShortSummary(settings?.orchestratorConfig, modelCatalog.families)
        : '',
    [isOrchestratorModel, settings?.orchestratorConfig, modelCatalog.families],
  );
  const orchestratorEffortLabel = useMemo(() => {
    if (!isOrchestratorModel) return '';
    const plannerId = settings?.orchestratorConfig?.planner?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.planner;
    const { effort } = splitModelId(plannerId, modelCatalog.families);
    return EFFORT_LABELS[effort]?.short || effort;
  }, [isOrchestratorModel, settings?.orchestratorConfig?.planner, modelCatalog.families]);

  const targetCaptainId = captain?.jamId;
  const skillLoadedForRef = useRef<string | null>(null);
  const skillDeferTimerRef = useRef<number | null>(null);
  const activeSkillsFetchRef = useRef<(() => void) | null>(null);

  // Load unified skill catalog (Drive + pstack + global) for 5-group slash menu
  useEffect(() => {
    let cancelled = false;
    const cacheKey = targetCaptainId ?? '';
    const loadSkills = () => {
      void bridge
        .listSkills(targetCaptainId)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.skills)) {
            skillLoadedForRef.current = cacheKey;
            setSkillCatalog(res.skills);
          }
        })
        .catch(() => {
          // Non-fatal: slash menu falls back to DEFAULT_SLASH_COMMANDS + jam.availableCommands
        });
    };
    activeSkillsFetchRef.current = loadSkills;

    const cached = bridge.getCachedSkills(targetCaptainId);
    if (cached) {
      skillLoadedForRef.current = cacheKey;
      setSkillCatalog(cached);
    } else {
      skillLoadedForRef.current = null;
      skillDeferTimerRef.current = window.setTimeout(() => {
        skillDeferTimerRef.current = null;
        loadSkills();
      }, 150);
    }

    const unsubDrive = bridge.onDriveChanged((info) => {
      if (
        targetCaptainId &&
        info.captainId === targetCaptainId &&
        (!info.path || info.path.startsWith('skills/'))
      ) {
        loadSkills();
      }
    });
    return () => {
      cancelled = true;
      if (activeSkillsFetchRef.current === loadSkills) {
        activeSkillsFetchRef.current = null;
      }
      if (skillDeferTimerRef.current !== null) {
        window.clearTimeout(skillDeferTimerRef.current);
        skillDeferTimerRef.current = null;
      }
      unsubDrive();
    };
  }, [targetCaptainId]);

  useEffect(() => {
    if (!slashOpen) return;
    const cacheKey = targetCaptainId ?? '';
    if (skillLoadedForRef.current === cacheKey) return;
    if (skillDeferTimerRef.current !== null) {
      window.clearTimeout(skillDeferTimerRef.current);
      skillDeferTimerRef.current = null;
    }
    const cached = bridge.getCachedSkills(targetCaptainId);
    if (cached) {
      skillLoadedForRef.current = cacheKey;
      setSkillCatalog(cached);
      return;
    }
    activeSkillsFetchRef.current?.();
  }, [slashOpen, targetCaptainId]);

  // Listen for external prompt insertion events (e.g. BridgeDriveTab skill catalog "插入到输入框")
  useEffect(() => {
    const handleInsertPrompt = (ev: Event) => {
      const root = paneRootRef.current;
      const isFocusedHere = Boolean(root && root.contains(document.activeElement));
      const anyPaneTextareaFocused = Boolean(document.querySelector('.chat-pane textarea:focus'));
      if (!isFocusedHere && !(!anyPaneTextareaFocused && !isCrewView)) {
        return;
      }
      const detail = (ev as CustomEvent<{ text?: string; focus?: boolean }>).detail;
      if (!detail || typeof detail.text !== 'string' || !detail.text) return;
      const incoming = detail.text;
      resetHistoryBrowsing();
      setDraft((prev) => {
        if (!prev.trim()) return incoming;
        if (incoming.startsWith('/')) {
          const trimmedIncoming = incoming.trim();
          if (prev.trimStart().startsWith(trimmedIncoming)) {
            return prev;
          }
          const sep = incoming.endsWith(' ') ? '' : ' ';
          return `${incoming}${sep}${prev.trimStart()}`;
        }
        return `${prev}${prev.endsWith(' ') || prev.endsWith('\n') ? '' : ' '}${incoming}`;
      });
      setSlashOpen(false);
      setSlashQuery('');
      setSendError(null);
      if (detail.focus !== false) {
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        });
      }
    };
    window.addEventListener('captain-insert-prompt', handleInsertPrompt as EventListener);
    return () => {
      window.removeEventListener('captain-insert-prompt', handleInsertPrompt as EventListener);
    };
  }, [isCrewView, resetHistoryBrowsing, setDraft]);

  // Slash commands list:
  // - Crew view allows all official Antigravity commands (including /boost & /swarm) + all Poteto skills
  // - Captain view blocks /swarm so native swarm never bypasses Crew orchestration
  // - Preserves first-seen official native entry from jam.availableCommands (never overwritten by pstack duplicate)
  const { slashEntries, slashSections } = useMemo<{
    slashEntries: SlashEntry[];
    slashSections: Array<{ key: SlashGroupKey; label: string; items: Array<{ entry: SlashEntry; idx: number }> }>;
  }>(() => {
    const defaultDescMap = new Map<string, string>();
    for (const cmd of DEFAULT_SLASH_COMMANDS) {
      const lower = cmd.name.replace(/^\//, '').trim().toLowerCase();
      if (lower && cmd.description) defaultDescMap.set(lower, cmd.description);
    }

    const skillByName = new Map<string, SkillCatalogItem>();
    for (const skill of skillCatalog) {
      const rawName = (skill.slashCommand || skill.name || '').replace(/^\//, '').trim();
      if (!rawName) continue;
      const lower = rawName.toLowerCase();
      if (!skillByName.has(lower)) {
        skillByName.set(lower, skill);
      }
    }

    const map = new Map<string, SlashEntry>();

    // 1. Seed official Antigravity commands first (guaranteed top group, never lost on cold session)
    for (const cmd of DEFAULT_SLASH_COMMANDS) {
      const name = cmd.name.replace(/^\//, '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!allowNativeSwarm && lower === 'swarm') continue;
      map.set(lower, {
        name,
        description: cmd.description ?? '',
        group: 'official',
        isPrinciple: false,
        isPoteto: false,
      });
    }

    // 2. Merge live ACP availableCommands, keeping first-seen entry per command name
    //    so later pstack duplicate names (like pstack `swarm`) NEVER overwrite official native commands!
    const seenFromAcp = new Set<string>();
    for (const cmd of jam.availableCommands ?? []) {
      const name = cmd.name.replace(/^\//, '').trim();
      if (!name) continue;
      const lower = name.toLowerCase();
      if (!allowNativeSwarm && lower === 'swarm') continue;
      if (seenFromAcp.has(lower)) continue;
      seenFromAcp.add(lower);

      const matchedSkill = skillByName.get(lower);
      if (OFFICIAL_WORKFLOW_NAMES.has(lower)) {
        const existing = map.get(lower);
        const desc = cmd.description?.trim() || existing?.description || defaultDescMap.get(lower) || '反重力官方指令';
        map.set(lower, {
          name: existing?.name || name,
          description: desc,
          group: 'official',
          isPrinciple: false,
          isPoteto: false,
        });
        continue;
      }

      if (map.has(lower)) continue;
      const inferred = inferSlashGroup(lower, matchedSkill);
      map.set(lower, {
        name,
        description: cmd.description?.trim() || matchedSkill?.description?.trim() || '工作区技能 / 命令',
        group: inferred.group,
        isPrinciple: inferred.isPrinciple,
        isPoteto: inferred.isPoteto,
        source: matchedSkill?.source,
      });
    }

    // 3. Merge skills from bridge.listSkills (Drive + pstack + global) without overwriting existing entries
    for (const skill of skillCatalog) {
      const rawName = (skill.slashCommand || skill.name || '').replace(/^\//, '').trim();
      if (!rawName) continue;
      const lower = rawName.toLowerCase();
      if (!allowNativeSwarm && lower === 'swarm') continue;
      if (map.has(lower)) continue;

      const inferred = inferSlashGroup(lower, skill);
      map.set(lower, {
        name: rawName,
        description:
          skill.description?.trim() ||
          (skill.source === 'drive' ? 'Drive 自定义技能' : 'Poteto / 全局技能'),
        group: inferred.group,
        isPrinciple: inferred.isPrinciple,
        isPoteto: inferred.isPoteto,
        source: skill.source,
      });
    }

    const q = slashQuery.trim().toLowerCase();
    const matchAllPrinciples = q.includes('prin');

    const filtered = Array.from(map.values()).filter((entry) => {
      if (entry.isPrinciple) {
        if (!q) return false;
        if (matchAllPrinciples) return true;
        return (
          entry.name.toLowerCase().includes(q) ||
          entry.description.toLowerCase().includes(q)
        );
      }
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        entry.description.toLowerCase().includes(q)
      );
    });

    const officialOrderIdx = (name: string) => {
      const idx = OFFICIAL_COMMAND_ORDER.indexOf(
        name.toLowerCase() as (typeof OFFICIAL_COMMAND_ORDER)[number],
      );
      return idx >= 0 ? idx : 999;
    };

    const sortEntries = (list: SlashEntry[], groupKey: SlashGroupKey) =>
      [...list].sort((a, b) => {
        if (q) {
          const aPref = a.name.toLowerCase().startsWith(q) ? 0 : 1;
          const bPref = b.name.toLowerCase().startsWith(q) ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
        }
        if (groupKey === 'official') {
          const diff = officialOrderIdx(a.name) - officialOrderIdx(b.name);
          if (diff !== 0) return diff;
        }
        return a.name.localeCompare(b.name, 'en');
      });

    const flat: SlashEntry[] = [];
    const sections: Array<{
      key: SlashGroupKey;
      label: string;
      items: Array<{ entry: SlashEntry; idx: number }>;
    }> = [];

    for (const meta of SLASH_GROUP_META) {
      const groupItems = sortEntries(
        filtered.filter((e) => e.group === meta.key),
        meta.key,
      );
      if (groupItems.length === 0) continue;
      const indexedItems = groupItems.map((entry) => {
        const idx = flat.length;
        flat.push(entry);
        return { entry, idx };
      });
      sections.push({
        key: meta.key,
        label: meta.label,
        items: indexedItems,
      });
    }

    return { slashEntries: flat, slashSections: sections };
  }, [jam.availableCommands, skillCatalog, slashQuery, allowNativeSwarm]);

  useEffect(() => {
    setActiveSlashIdx(0);
  }, [slashQuery, slashOpen]);

  useEffect(() => {
    if (!slashOpen) return;
    slashItemRefs.current[activeSlashIdx]?.scrollIntoView({ block: 'nearest' });
  }, [activeSlashIdx, slashOpen]);

  // @ Mention search: workspace files (debounced) + captain Drive file listing
  useEffect(() => {
    if (!mentionOpen) return;
    if (!hasBoundWorkspace) {
      setMentionFiles([]);
      setMentionTruncated(false);
      setMentionLoading(false);
      setActiveMentionIdx(0);
      return;
    }
    let cancelled = false;
    setMentionTruncated(false);
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void bridge
        .listWorkspaceFiles({
          path: effectiveWorkspacePath || undefined,
          jamId: jam.id,
          query: mentionQuery.trim() || undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          setMentionFiles(res.files ?? []);
          setMentionTruncated(Boolean(res.truncated));
          setActiveMentionIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setMentionFiles([]);
          setMentionTruncated(false);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, hasBoundWorkspace, mentionQuery, effectiveWorkspacePath, jam.id]);

  useEffect(() => {
    if (!mentionOpen || isSessionView || !captain?.jamId) {
      if (!captain?.jamId || isSessionView) setMentionDriveFiles([]);
      return;
    }
    let cancelled = false;
    void bridge
      .listDriveFiles(captain.jamId)
      .then((res) => {
        if (!cancelled && Array.isArray(res?.files)) {
          setMentionDriveFiles(res.files);
        }
      })
      .catch(() => {
        if (!cancelled) setMentionDriveFiles([]);
      });
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, isSessionView, captain?.jamId]);

  const { items: mentionOptions, sections: mentionSections } = useMemo(
    () =>
      buildMentionCatalog({
        query: mentionQuery,
        isCaptainContext: !isSessionView && Boolean(captain),
        isUsingDriveOnly,
        canAttachDriveDocs: Boolean(captain?.driveDir),
        crewList,
        tasks: captainTasks,
        driveFiles: mentionDriveFiles,
        workspaceFiles: mentionFiles,
      }),
    [
      mentionQuery,
      isSessionView,
      captain,
      isUsingDriveOnly,
      crewList,
      captainTasks,
      mentionDriveFiles,
      mentionFiles,
    ],
  );

  const safeMentionIdx =
    mentionOptions.length > 0 ? Math.min(activeMentionIdx, mentionOptions.length - 1) : 0;

  useEffect(() => {
    if (!mentionOpen) return;
    mentionItemRefs.current[safeMentionIdx]?.scrollIntoView({ block: 'nearest' });
  }, [safeMentionIdx, mentionOpen]);

  // + Attach workspace file picker search
  useEffect(() => {
    if (!attachMenuOpen || !attachFilePickerMode) return;
    let cancelled = false;
    setAttachFilesLoading(true);
    const timer = window.setTimeout(() => {
      void bridge
        .listWorkspaceFiles({
          path: effectiveWorkspacePath || undefined,
          jamId: jam.id,
          query: attachFileQuery.trim() || undefined,
          limit: 30,
        })
        .then((res) => {
          if (cancelled) return;
          setAttachFiles((res.files ?? []).filter((f) => !f.isDir));
        })
        .catch(() => {
          if (cancelled) return;
          setAttachFiles([]);
        })
        .finally(() => {
          if (!cancelled) setAttachFilesLoading(false);
        });
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [attachMenuOpen, attachFilePickerMode, attachFileQuery, effectiveWorkspacePath, jam.id]);

  // Active & review-pending crew for waiting banner & mini capsule
  const liveAsksByJamId = useMemo(() => {
    const map = new Map<JamId, PendingAsk[]>();
    for (const a of asks) {
      if (a.status !== 'live') continue;
      const list = map.get(a.jamId) ?? [];
      list.push(a);
      map.set(a.jamId, list);
    }
    return map;
  }, [asks]);

  const activeWaitingCrews = useMemo(() => {
    if (!isCaptainMainView) return [];
    return crewList.filter((c) => {
      if (c.status === 'archived') return false;
      const hasAsk = (liveAsksByJamId.get(c.id)?.length ?? 0) > 0;
      const isWorking = c.status === 'working' || c.status === 'waiting';
      return isWorking || hasAsk;
    });
  }, [crewList, isCaptainMainView, liveAsksByJamId]);

  const workingCrewCount = useMemo(
    () => activeWaitingCrews.filter((c) => c.status === 'working').length,
    [activeWaitingCrews],
  );

  // Approval queue for current pane (focused single card + queue switcher)
  const crewById = useMemo(() => new Map(crewList.map((c) => [c.id, c])), [crewList]);

  const liveAsks = useMemo(() => {
    const filtered = asks.filter((a) => {
      if (a.status !== 'live') return false;
      if (excludeAskJamId && a.jamId === excludeAskJamId) return false;
      if (!isCaptainMainView) return a.jamId === jam.id;
      return a.jamId === jam.id || (captain ? a.captainId === captain.jamId : false);
    });
    return [...filtered].sort((a, b) => {
      const aSelf = a.jamId === jam.id ? 0 : 1;
      const bSelf = b.jamId === jam.id ? 0 : 1;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });
  }, [asks, excludeAskJamId, isCaptainMainView, jam.id, captain]);

  // Keep focusedAskIdx clamped when approval queue shrinks
  useEffect(() => {
    if (liveAsks.length === 0) {
      if (focusedAskIdx !== 0) setFocusedAskIdx(0);
    } else if (focusedAskIdx >= liveAsks.length) {
      setFocusedAskIdx(liveAsks.length - 1);
    }
  }, [liveAsks.length, focusedAskIdx]);

  const safeAskIdx = liveAsks.length > 0 ? Math.min(focusedAskIdx, liveAsks.length - 1) : 0;
  const focusedAsk = liveAsks[safeAskIdx] ?? null;

  // Respond / Dismiss Ask
  const handleRespondAsk = useCallback(
    async (ask: PendingAsk, answer: AskAnswer) => {
      setRespondingAskIds((prev) => ({ ...prev, [ask.id]: true }));
      setSendError(null);
      try {
        await bridge.respondAsk(ask.id, answer);
        if (ask.kind === 'clarify') {
          setClarifyDraftByAskId((prev) => {
            const next = { ...prev };
            delete next[ask.id];
            return next;
          });
          setSelectedClarifyOptionByAskId((prev) => {
            const next = { ...prev };
            delete next[ask.id];
            return next;
          });
        }
      } catch (err) {
        setSendError(err instanceof Error ? err.message : '审批提交失败');
      } finally {
        setRespondingAskIds((prev) => {
          const next = { ...prev };
          delete next[ask.id];
          return next;
        });
      }
    },
    [],
  );

  const handleDismissAsk = useCallback(async (ask: PendingAsk, reason = '用户跳过') => {
    setRespondingAskIds((prev) => ({ ...prev, [ask.id]: true }));
    setSendError(null);
    try {
      await bridge.dismissAsk(ask.id, reason);
      if (ask.kind === 'clarify') {
        setClarifyDraftByAskId((prev) => {
          const next = { ...prev };
          delete next[ask.id];
          return next;
        });
        setSelectedClarifyOptionByAskId((prev) => {
          const next = { ...prev };
          delete next[ask.id];
          return next;
        });
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : '取消审批失败');
    } finally {
      setRespondingAskIds((prev) => {
        const next = { ...prev };
        delete next[ask.id];
        return next;
      });
    }
  }, []);

  // Global keyboard shortcuts for approval card (Alt+1 approve / Escape deny) with strict overlay & split-pane guard
  useEffect(() => {
    const canHandleFocusedAsk = () => {
      if (!focusedAsk || focusedAsk.kind === 'clarify' || respondingAskIds[focusedAsk.id]) {
        return false;
      }
      const root = paneRootRef.current;
      const activeEl = document.activeElement;
      const isFocusedHere = Boolean(root && root.contains(activeEl));
      const focusedPane = activeEl instanceof Element ? activeEl.closest('.chat-pane') : null;
      const focusedAnotherPane = Boolean(focusedPane && root && focusedPane !== root);
      if (isFocusedHere) return true;
      if (focusedAnotherPane) return false;
      if (
        isCaptainMainView &&
        focusedAsk.jamId !== jam.id &&
        document.querySelector(
          `.chat-pane[data-jam-role="crew"][data-focused-ask-id="${focusedAsk.id}"]`,
        )
      ) {
        return false;
      }
      return true;
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingRef.current) return;

      // Never bind Alt+1 to clarify (prevents submitting empty text!) or when an overlay is open
      if (
        e.altKey &&
        e.key === '1' &&
        !hasOpenOverlayInDom() &&
        canHandleFocusedAsk() &&
        focusedAsk
      ) {
        e.preventDefault();
        const approveOpt =
          focusedAsk.options.find(
            (o) => inferAskOptionDecision(o) === 'approve' && !o.kind.toLowerCase().includes('always'),
          ) ?? focusedAsk.options.find((o) => inferAskOptionDecision(o) === 'approve');
        void handleRespondAsk(focusedAsk, {
          ...(approveOpt ? { optionId: approveOpt.optionId } : {}),
          decision: 'approve',
        });
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    const unregisterAskEscape = focusedAsk
      ? registerEscapeHandler((ev) => {
          if (ev.defaultPrevented || isComposingRef.current) return false;
          if (hasComposerOverlayOpen || hasOpenOverlayInDom()) {
            return false;
          }
          if (!canHandleFocusedAsk()) return false;
          const denyOpt = focusedAsk.options.find((o) => inferAskOptionDecision(o) === 'deny');
          void handleRespondAsk(focusedAsk, {
            ...(denyOpt ? { optionId: denyOpt.optionId } : {}),
            decision: 'deny',
          });
          return true;
        })
      : undefined;
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      unregisterAskEscape?.();
    };
  }, [
    hasComposerOverlayOpen,
    focusedAsk,
    respondingAskIds,
    handleRespondAsk,
    isCaptainMainView,
    jam.id,
  ]);

  // Config change handlers (with strict rollback on RPC failure + exact custom:<id> passthrough)
  const handleSelectModelFamily = useCallback(
    async (family: AntigravityModelFamily) => {
      const efforts = getSupportedEfforts(family);
      const isCustomFam = Boolean(family.isCustom || isCustomModelId(family.id));
      const customSupportsThinking = isCustomFam ? Boolean(family.supportsThinking) : true;
      const supportsVariableEffort =
        customSupportsThinking &&
        (efforts.length > 1 || Boolean(!isCustomFam && family.thoughtOptions && family.thoughtOptions.length > 1));
      const currentSupported = supportsVariableEffort && efforts.includes(activeEffortTier);
      const nextTier: EffortTier = currentSupported
        ? activeEffortTier
        : family.defaultEffort ?? efforts[0] ?? 'high';
      const nextThought = toAcpThoughtLevel(nextTier) ?? 'high';
      const targetModelId = isCustomFam
        ? formatCustomModelId(family.id)
        : resolveModelId(family.id, nextTier, modelCatalog.families);
      const prevModel = localModelOverride;
      const prevThought = localThoughtOverride;
      setLocalModelOverride(targetModelId);
      if (!supportsVariableEffort) {
        setLocalThoughtOverride(null);
      } else if (!currentSupported) {
        setLocalThoughtOverride(nextThought);
      }
      setModelPopoverOpen(false);
      setModelQuery('');
      setSendError(null);
      try {
        await bridge.setChatConfig(jam.id, 'model', targetModelId);
        if (supportsVariableEffort && (isCustomFam || targetModelId === family.id)) {
          await bridge.setChatConfig(jam.id, 'thought_level', nextThought);
        }
      } catch (err) {
        setLocalModelOverride(prevModel);
        setLocalThoughtOverride(prevThought);
        setSendError(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [
      jam.id,
      modelCatalog.families,
      activeEffortTier,
      localModelOverride,
      localThoughtOverride,
    ],
  );

  const handleChangeOrchestratorConfig = useCallback(
    async (next: OrchestratorConfig) => {
      if (savingOrchestratorConfig) return;
      setSavingOrchestratorConfig(true);
      try {
        await bridge.updateSettings({ orchestratorConfig: next });
      } catch (err) {
        emitCaptainToast(
          `保存 Orchestrator 组合失败：${err instanceof Error ? err.message : String(err)}`,
          'error',
        );
      } finally {
        setSavingOrchestratorConfig(false);
      }
    },
    [savingOrchestratorConfig],
  );

  const handleSelectThoughtLevel = useCallback(
    async (value: string, tier?: EffortTier) => {
      const acpThought = toAcpThoughtLevel(value) ?? toAcpThoughtLevel(tier) ?? 'high';
      const resolvedTier = toEffortTier(acpThought) ?? tier ?? 'high';
      if (isActiveCustomModel && !customModelSupportsThinking) return;
      setLocalThoughtOverride(acpThought);
      setSendError(null);
      try {
        if (isActiveCustomModel) {
          await bridge.setChatConfig(jam.id, 'thought_level', acpThought);
        } else if (modelCatalog.source === 'config_options' || hasDynamicThoughtOptions) {
          await bridge.setChatConfig(jam.id, 'thought_level', acpThought);
        } else {
          const variantId = resolveModelId(activeFamily.id, resolvedTier, modelCatalog.families);
          setLocalModelOverride(variantId);
          await bridge.setChatConfig(jam.id, 'model', variantId);
          await bridge.setChatConfig(jam.id, 'thought_level', acpThought);
        }
      } catch (err) {
        setLocalThoughtOverride(null);
        setLocalModelOverride(null);
        setSendError(`切换思考强度失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [
      jam.id,
      isActiveCustomModel,
      customModelSupportsThinking,
      modelCatalog.source,
      modelCatalog.families,
      hasDynamicThoughtOptions,
      activeFamily.id,
    ],
  );

  const handleSelectModelWithThought = useCallback(
    async (family: AntigravityModelFamily, acpValue: string, tier: EffortTier) => {
      const isCustomFam = Boolean(family.isCustom || isCustomModelId(family.id));
      const acpThought = toAcpThoughtLevel(acpValue) ?? toAcpThoughtLevel(tier) ?? 'high';
      const resolvedTier = toEffortTier(acpThought) ?? tier ?? 'high';
      const targetModelId = isCustomFam
        ? formatCustomModelId(family.id)
        : resolveModelId(family.id, resolvedTier, modelCatalog.families);
      const prevModel = localModelOverride;
      const prevThought = localThoughtOverride;
      setLocalModelOverride(targetModelId);
      setLocalThoughtOverride(acpThought);
      setModelPopoverOpen(false);
      setModelQuery('');
      setSendError(null);
      try {
        await bridge.setChatConfig(jam.id, 'model', targetModelId);
        await bridge.setChatConfig(jam.id, 'thought_level', acpThought);
      } catch (err) {
        setLocalModelOverride(prevModel);
        setLocalThoughtOverride(prevThought);
        setSendError(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [jam.id, modelCatalog.families, localModelOverride, localThoughtOverride],
  );

  // Workspace bind helper for empty guidance state & Capy bottom bar
  const handleBindWorkspaceAction = useCallback(async () => {
    if (bindingWorkspace) return;
    if (onBindWorkspace) {
      setBindingWorkspace(true);
      try {
        await onBindWorkspace();
      } finally {
        setBindingWorkspace(false);
      }
      return;
    }
    setBindingWorkspace(true);
    setSendError(null);
    try {
      const picked = await bridge.pickFolder(
        isUsingDriveOnly ? undefined : effectiveWorkspacePath || undefined,
        '选择本地项目代码目录',
      );
      if (!picked) return;
      const targetJamId = isSessionView ? jam.id : captain?.jamId ?? jam.id;
      await bridge.setWorkspace(targetJamId, picked);
      emitCaptainToast(`已绑定项目目录「${pathBasename(picked) || picked}」`, 'success');
    } catch (err) {
      const msg = `绑定项目目录失败：${err instanceof Error ? err.message : String(err)}`;
      setSendError(msg);
      emitCaptainToast(msg, 'error');
    } finally {
      setBindingWorkspace(false);
    }
  }, [
    bindingWorkspace,
    onBindWorkspace,
    isUsingDriveOnly,
    effectiveWorkspacePath,
    isSessionView,
    jam.id,
    captain?.jamId,
  ]);

  const handleSelectWorkspacePath = useCallback(
    async (rawPath: string) => {
      const nextPath = rawPath.trim();
      if (!nextPath || bindingWorkspace) return;
      setBindingWorkspace(true);
      setSendError(null);
      try {
        const targetJamId = isSessionView ? jam.id : captain?.jamId ?? jam.id;
        await bridge.setWorkspace(targetJamId, nextPath);
        emitCaptainToast(`已绑定项目目录「${pathBasename(nextPath) || nextPath}」`, 'success');
      } catch (err) {
        const msg = `绑定项目目录失败：${err instanceof Error ? err.message : String(err)}`;
        setSendError(msg);
        emitCaptainToast(msg, 'error');
      } finally {
        setBindingWorkspace(false);
      }
    },
    [bindingWorkspace, isSessionView, jam.id, captain?.jamId],
  );

  const handleClearWorkspace = useCallback(async () => {
    if (bindingWorkspace) return;
    setBindingWorkspace(true);
    setSendError(null);
    try {
      const targetJamId = isSessionView ? jam.id : captain?.jamId ?? jam.id;
      await bridge.clearWorkspace(targetJamId);
      emitCaptainToast('已解除工作区绑定', 'info');
    } catch (err) {
      const msg = `解绑项目目录失败：${err instanceof Error ? err.message : String(err)}`;
      setSendError(msg);
      emitCaptainToast(msg, 'error');
    } finally {
      setBindingWorkspace(false);
    }
  }, [bindingWorkspace, isSessionView, jam.id, captain?.jamId]);

  const handleSwitchAskToAuto = useCallback(
    async (ask: PendingAsk) => {
      if (switchingAskAuto) return;
      setSwitchingAskAuto(true);
      setSendError(null);
      try {
        const targetJamId = ask.captainId || ask.jamId;
        await bridge.setChatConfig(targetJamId, 'mode', 'auto');
        emitCaptainToast('已切换为全自动模式并自动放行', 'success');
      } catch (err) {
        const msg = `切换全自动失败：${err instanceof Error ? err.message : String(err)}`;
        setSendError(msg);
        emitCaptainToast(msg, 'error');
      } finally {
        setSwitchingAskAuto(false);
      }
    },
    [switchingAskAuto],
  );

  const handleResumeCaptain = useCallback(async () => {
    if (resumingCaptain || !captain) return;
    setResumingCaptain(true);
    setSendError(null);
    try {
      await bridge.updateCaptain({ captainId: captain.jamId, paused: false });
    } catch (err) {
      setSendError(`恢复船长失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setResumingCaptain(false);
    }
  }, [captain, resumingCaptain]);

  const handleReleaseCrewPerson = useCallback(async () => {
    if (releasingPerson) return;
    setReleasingPerson(true);
    setSendError(null);
    try {
      await bridge.releaseCrewPerson(jam.id);
    } catch (err) {
      setSendError(`交还船长失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReleasingPerson(false);
    }
  }, [jam.id, releasingPerson]);

  // Pending Queue Bar Actions
  const handlePromoteQueueItem = useCallback(
    async (item: PendingQueueItem) => {
      if (pendingQueueBusyId) return;
      setPendingQueueBusyId(item.id);
      setSendError(null);
      try {
        await bridge.promotePendingQueueItem(jam.id, item.id);
      } catch (err) {
        setSendError(`立即打断发送失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPendingQueueBusyId(null);
      }
    },
    [jam.id, pendingQueueBusyId],
  );

  const handleEditQueueItem = useCallback(
    async (item: PendingQueueItem) => {
      if (pendingQueueBusyId) return;
      setPendingQueueBusyId(item.id);
      setSendError(null);
      try {
        await bridge.cancelPendingQueueItem(jam.id, item.id);
        resetHistoryBrowsing();
        setDraft((prev) => (prev.trim() ? `${item.text}\n${prev}` : item.text));
        if (item.attachments && item.attachments.length > 0) {
          setAttachmentsForJam(jam.id, (prev) => [...prev, ...item.attachments!]);
        }
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (el) {
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
          }
        });
      } catch (err) {
        setSendError(`撤回待发消息失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPendingQueueBusyId(null);
      }
    },
    [jam.id, pendingQueueBusyId, resetHistoryBrowsing, setAttachmentsForJam, setDraft],
  );

  const handleCancelQueueItem = useCallback(
    async (item: PendingQueueItem) => {
      if (pendingQueueBusyId) return;
      setPendingQueueBusyId(item.id);
      setSendError(null);
      try {
        await bridge.cancelPendingQueueItem(jam.id, item.id);
      } catch (err) {
        setSendError(`取消待发消息失败：${err instanceof Error ? err.message : String(err)}`);
      } finally {
        setPendingQueueBusyId(null);
      }
    },
    [jam.id, pendingQueueBusyId],
  );

  // Send & Stop handlers (Honest Queue / Interrupt — zero fake steer!)
  const handleSend = useCallback(
    async (
      overrideText?: string,
      overrideDelivery?: ChatDelivery,
      overrideAttachments?: ChatAttachment[],
    ): Promise<boolean> => {
      if (isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」后再发送消息。');
        return false;
      }
      const targetJamId = jam.id;
      const isOverride = overrideText !== undefined || overrideAttachments !== undefined;
      const text = (overrideText !== undefined ? overrideText : draft).trim();
      const outgoingAttachments = overrideAttachments
        ? [...overrideAttachments]
        : overrideText !== undefined
          ? []
          : [...attachments];
      if ((!text && outgoingAttachments.length === 0) || isSubmitting) return false;

      // Block `/swarm` on Captain so native swarm never bypasses Crew orchestration
      // Standalone sessions and Crew views allow `/swarm` natively.
      if (!allowNativeSwarm && /^\/swarm(?:\s|$)/i.test(text)) {
        setSlashOpen(false);
        setSendError(
          '船长工作台已内置可视化船员编排体系，请直接向船长描述并行拆单目标，无需调用原生 /swarm 命令。',
        );
        return false;
      }

      const isWorkingNow = jam.status === 'working';
      const chosenDelivery: ChatDelivery = overrideDelivery ?? 'queue';
      const acpThought = canAdjustEffort ? toAcpThoughtLevel(currentThoughtValue) : undefined;

      setSendError(null);
      setIsSubmitting(true);
      setSlashOpen(false);
      setMentionOpen(false);
      resetHistoryBrowsing();
      if (!isWorkingNow && manualStepsToggleRef.current[targetJamId] === undefined) {
        setLiveStepsCollapsed(false);
      }

      if (!isOverride) {
        clearPersistedDraft(targetJamId);
        setAttachmentsForJam(targetJamId, []);
      }

      const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      // When queuing while working, item surfaces in the pending queue bar instead of duplicating in transcript
      const shouldShowOptimistic = !isWorkingNow || chosenDelivery === 'interrupt';
      if (shouldShowOptimistic) {
        setOptimisticMsgs((prev) => ({
          ...prev,
          [targetJamId]: [
            ...(prev[targetJamId] ?? []),
            {
              id: optId,
              text,
              attachments: outgoingAttachments,
              delivery: chosenDelivery,
              afterSeq: lastEventSeq,
            },
          ],
        }));
      }
      if (text || outgoingAttachments.length > 0) {
        setLastSentPromptByJam((prev) => ({
          ...prev,
          [targetJamId]: {
            text,
            ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
          },
        }));
      }
      if (!isWorkingNow) {
        const startedAt = new Date().toISOString();
        setAwaitingRunByJam((prev) => ({
          ...prev,
          [targetJamId]: { afterSeq: lastEventSeq, startedAt },
        }));
      }
      isNearBottomRef.current = true;
      scrollToBottom('auto');

      try {
        const res = await bridge.sendMessage({
          jamId: targetJamId,
          text,
          delivery: chosenDelivery,
          ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
          model: effectiveModelId,
          acpThoughtLevel: acpThought,
          acpMode: currentModeValue,
        });
        if (res && res.accepted === false) {
          clearAwaitingRun(targetJamId);
          if (shouldShowOptimistic) {
            setOptimisticMsgs((prev) => ({
              ...prev,
              [targetJamId]: (prev[targetJamId] ?? []).filter((m) => m.id !== optId),
            }));
          }
          if (!isOverride) {
            restoreDraft(targetJamId, text);
            setAttachmentsForJam(targetJamId, outgoingAttachments);
          }
          setSendError('消息未受理，请检查当前会话状态后重试');
          return false;
        } else if (res?.queued && chosenDelivery !== 'interrupt' && shouldShowOptimistic) {
          clearAwaitingRun(targetJamId);
          setOptimisticMsgs((prev) => ({
            ...prev,
            [targetJamId]: (prev[targetJamId] ?? []).filter((m) => m.id !== optId),
          }));
        }
        return true;
      } catch (err) {
        clearAwaitingRun(targetJamId);
        if (shouldShowOptimistic) {
          setOptimisticMsgs((prev) => ({
            ...prev,
            [targetJamId]: (prev[targetJamId] ?? []).filter((m) => m.id !== optId),
          }));
        }
        if (!isOverride) {
          restoreDraft(targetJamId, text);
          setAttachmentsForJam(targetJamId, outgoingAttachments);
        }
        setSendError(err instanceof Error ? err.message : '发送消息失败');
        return false;
      } finally {
        setIsSubmitting(false);
      }
    },
    [
      isCaptainPaused,
      allowNativeSwarm,
      draft,
      attachments,
      isSubmitting,
      jam.id,
      jam.status,
      lastEventSeq,
      effectiveModelId,
      canAdjustEffort,
      currentThoughtValue,
      currentModeValue,
      resetHistoryBrowsing,
      clearPersistedDraft,
      restoreDraft,
      setAttachmentsForJam,
      clearAwaitingRun,
      scrollToBottom,
    ],
  );

  const handleStop = useCallback(async () => {
    if (isStopping) return;
    setIsStopping(true);
    setSendError(null);
    try {
      await bridge.stopRun(jam.id);
      clearAwaitingRun(jam.id);
    } catch (err) {
      setIsStopping(false);
      setSendError(err instanceof Error ? err.message : '停止当前回合失败');
    }
  }, [jam.id, isStopping, clearAwaitingRun]);

  const jamIdRef = useRef(jam.id);
  jamIdRef.current = jam.id;

  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  const handleRetryLastPrompt = useCallback((prompt: RetryPromptPayload) => {
    void handleSendRef.current(prompt.text, 'queue', prompt.attachments);
  }, []);

  const handleRegenerateTurn = useCallback((prompt: RetryPromptPayload) => {
    setLiveStepsCollapsed(false);
    void handleSendRef.current(prompt.text, 'queue', prompt.attachments);
  }, []);

  const handleToggleLiveSteps = useCallback(() => {
    setLiveStepsCollapsed((v) => {
      const next = !v;
      manualStepsToggleRef.current[jamIdRef.current] = next;
      return next;
    });
  }, []);

  const fillDraftAndFocus = useCallback((text: string) => {
    resetHistoryBrowsing();
    setDraft(text);
    setSlashOpen(false);
    setSlashQuery('');
    setSendError(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, [resetHistoryBrowsing, setDraft]);

  const quoteDepsRef = useRef({ resetHistoryBrowsing, setDraft });
  quoteDepsRef.current = { resetHistoryBrowsing, setDraft };

  const handleQuoteReply = useCallback((replyText: string) => {
    const cleaned = replyText
      .replace(/```(?:openui|openui-lang|ui|genui|widget|html-widget|ui-html|mermaid)[\s\S]*?```/gi, '[交互视图]')
      .trim();
    const lines = cleaned
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(0, 6);
    const snippet = lines.join('\n').slice(0, 320);
    const quoted = snippet
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n');
    const addition = `${quoted}\n\n`;
    quoteDepsRef.current.resetHistoryBrowsing();
    quoteDepsRef.current.setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${addition}` : addition));
    setSlashOpen(false);
    setMentionOpen(false);
    setSendError(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    });
  }, []);

  const excerptDepsRef = useRef({ captainJamId: captain?.jamId, jamCode: jam.code });
  excerptDepsRef.current = { captainJamId: captain?.jamId, jamCode: jam.code };

  const handleExcerptToNotes = useCallback(async (replyText: string): Promise<boolean> => {
    const { captainJamId: targetCaptainId, jamCode } = excerptDepsRef.current;
    if (!targetCaptainId || !replyText.trim()) return false;
    try {
      let existing = '';
      try {
        const res = await bridge.readDriveFile(targetCaptainId, 'NOTES.md');
        existing = res.content || '';
      } catch {
        existing = '';
      }
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const sourceLabel = jamCode || '对话摘录';
      const header = `## 摘录 · ${stamp}（${sourceLabel}）`;
      const entry = `${header}\n\n${replyText.trim()}\n`;
      const prefix = existing.trim() ? `${existing.trimEnd()}\n\n---\n\n` : '# 航行笔记 (NOTES)\n\n';
      await bridge.writeDriveFile(targetCaptainId, 'NOTES.md', `${prefix}${entry}`);
      return true;
    } catch (err) {
      setSendError(`摘录到 NOTES.md 失败：${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }, []);

  const genUiDepsRef = useRef({
    onGenUiAction,
    isCaptainPaused,
    fillDraftAndFocus,
    effectiveWorkspacePath,
    driveDir: captain?.driveDir,
    onSelectCrew,
    crewList,
    onOpenBridge,
  });
  genUiDepsRef.current = {
    onGenUiAction,
    isCaptainPaused,
    fillDraftAndFocus,
    effectiveWorkspacePath,
    driveDir: captain?.driveDir,
    onSelectCrew,
    crewList,
    onOpenBridge,
  };

  const handleGenUiAction = useCallback(async (action: GenUiHostAction) => {
    const deps = genUiDepsRef.current;
    if (action.type === 'fill_prompt') {
      if (deps.isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」。');
        return;
      }
      setPendingGenUiAction(null);
      deps.fillDraftAndFocus(action.text);
      deps.onGenUiAction?.(action);
      return;
    }
    if (action.type === 'send_prompt') {
      if (deps.isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」。');
        return;
      }
      setPendingGenUiAction({
        text: action.text,
        label: action.source ? `来自 ${action.source} 的发送请求` : '由交互视图发起的消息发送请求',
      });
      return;
    }
    if (action.type === 'open_file') {
      try {
        await openGenUiFilePath(action.path, deps.effectiveWorkspacePath, deps.driveDir);
      } catch (err) {
        const msg = `打开文件失败：${err instanceof Error ? err.message : String(err)}`;
        setSendError(msg);
        emitCaptainToast(msg, 'error');
      }
      return;
    }
    if (action.type === 'focus_crew') {
      if (!deps.onSelectCrew) return;
      const targetId = resolveGenUiCrewTarget(deps.crewList, action.crewId, action.crewCode);
      if (targetId) {
        deps.onSelectCrew(targetId, Boolean(action.openDiff));
      }
      return;
    }
    if (action.type === 'open_bridge_tab') {
      deps.onOpenBridge?.(action.tab);
      return;
    }
    if (action.type === 'copy') {
      await copyTextSafe(action.text);
    }
  }, []);

  // Receive forwarded GenUI actions from sibling BridgePanel / Artifacts tab
  useEffect(() => {
    const onExternalGenUiAction = (ev: Event) => {
      const detail = (
        ev as CustomEvent<(GenUiHostAction & { targetJamId?: string }) | undefined>
      ).detail;
      if (!detail || typeof detail !== 'object' || !('type' in detail)) return;
      if (detail.targetJamId) {
        if (detail.targetJamId !== jam.id) return;
      } else if (isCrewView) {
        return;
      }
      void handleGenUiAction(detail);
    };
    window.addEventListener('captain-genui-action', onExternalGenUiAction as EventListener);
    return () => {
      window.removeEventListener('captain-genui-action', onExternalGenUiAction as EventListener);
    };
  }, [jam.id, isCrewView, handleGenUiAction]);

  const syncDraftMenus = useCallback((val: string, cursor: number) => {
    const slashMatch = findSlashCommandAtCursor(val, cursor);
    if (slashMatch) {
      setSlashOpen(true);
      setSlashQuery(slashMatch.query);
      setMentionOpen(false);
      return;
    }
    setSlashOpen(false);

    const mentionMatch = findMentionSpanAtCursor(val, cursor);
    if (mentionMatch) {
      setMentionOpen(true);
      setMentionQuery(mentionMatch.query);
    } else {
      setMentionOpen(false);
    }
  }, []);

  // Draft input change -> update / and @ overlays (skip menu parsing mid-IME composition)
  const handleDraftChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const cursor = e.target.selectionStart ?? val.length;
    resetHistoryBrowsing();
    setDraft(val);
    if (isComposingRef.current) return;
    syncDraftMenus(val, cursor);
  };

  const applySlashCommand = (entry: SlashEntry) => {
    const lower = entry.name.toLowerCase();
    const insertText =
      isCaptainMainView && entry.group !== 'official' && entry.group !== 'custom'
        ? CAPTAIN_POTETO_TEMPLATES[lower] ??
          `/${entry.name} 请按船长编排规则统筹并按需派发船员执行：`
        : `/${entry.name} `;
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const { nextValue, nextCursor } = applySlashInsertion(draft, cursor, insertText);
    resetHistoryBrowsing();
    setDraft(nextValue);
    setSlashOpen(false);
    setSlashQuery('');
    setSendError(null);
    requestAnimationFrame(() => {
      const target = textareaRef.current;
      if (target) {
        target.focus();
        target.setSelectionRange(nextCursor, nextCursor);
      }
    });
  };

  const applyMentionOption = (option: MentionOption, opts?: { attachContent?: boolean }) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const { nextValue, nextCursor } = applyMentionInsertion(draft, cursor, option.insertText);
    resetHistoryBrowsing();
    setDraft(nextValue);
    setMentionOpen(false);
    setMentionQuery('');
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    });

    if (opts?.attachContent && option.canAttach) {
      if (option.group === 'file' && !option.file.isDir) {
        const rel = option.file.path;
        const fullPath =
          /^[A-Za-z]:[\\/]|^\//.test(rel) || !effectiveWorkspacePath
            ? rel
            : `${effectiveWorkspacePath.replace(/[\\/]+$/, '')}\\${rel.replace(/\//g, '\\')}`;
        void addAttachmentsFromPaths([fullPath], jam.id);
      } else if (option.group === 'drive' && captain?.driveDir) {
        const fullPath = `${captain.driveDir.replace(/[\\/]+$/, '')}\\${option.path.replace(/\//g, '\\')}`;
        void addAttachmentsFromPaths([fullPath], jam.id);
      }
    }
  };

  // Paste screenshot/images directly into composer
  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length === 0) return;
    e.preventDefault();
    const targetJamId = jam.id;
    for (const file of imageFiles) {
      try {
        const b64 = await readFileAsBase64(file);
        const name = file.name || `截图-${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}.png`;
        setAttachmentsForJam(targetJamId, (prev) => [
          ...prev,
          {
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'image',
            name,
            mimeType: file.type || 'image/png',
            data: b64,
            size: file.size,
          },
        ]);
      } catch {
        setSendError('粘贴图片读取失败');
      }
    }
  };

  const handleImageFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    const targetJamId = jam.id;
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        const b64 = await readFileAsBase64(file);
        setAttachmentsForJam(targetJamId, (prev) => [
          ...prev,
          {
            id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            kind: 'image',
            name: file.name,
            mimeType: file.type || 'image/png',
            data: b64,
            size: file.size,
          },
        ]);
      } catch {
        setSendError(`无法读取图片 ${file.name}`);
      }
    }
    e.target.value = '';
    setAttachMenuOpen(false);
  };

  // Textarea keyboard shortcuts:
  // Idle: Enter -> send ('queue'), Shift+Enter -> newline
  // Working: Enter -> queue ('queue'), Alt+Enter / Ctrl+Enter -> interrupt ('interrupt'), Shift+Enter -> newline
  // Mention open: Enter / Tab -> path reference only; Shift+Enter / Alt+Enter -> insert reference + attach file content
  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (isComposingRef.current || e.nativeEvent.isComposing) return;

    if (slashOpen && slashEntries.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveSlashIdx((i) => (i + 1) % slashEntries.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveSlashIdx((i) => (i - 1 + slashEntries.length) % slashEntries.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = slashEntries[activeSlashIdx];
        if (item) applySlashCommand(item);
        return;
      }
    }

    if (mentionOpen && mentionOptions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i + 1) % mentionOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = mentionOptions[safeMentionIdx];
        if (item) {
          const wantsAttach = e.key !== 'Tab' && (e.shiftKey || e.altKey) && item.canAttach;
          applyMentionOption(item, { attachContent: wantsAttach });
        }
        return;
      }
    }

    if (handleHistoryKeyDown(e)) {
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      if (isCaptainPaused) {
        e.preventDefault();
        return;
      }
      const isWorkingNow = jam.status === 'working';
      if (isWorkingNow) {
        if (e.altKey || e.ctrlKey || e.metaKey) {
          e.preventDefault();
          if (draft.trim() || attachments.length > 0) {
            void handleSend(undefined, 'interrupt');
          } else if (e.ctrlKey || e.metaKey) {
            void handleStop();
          }
          return;
        }
        e.preventDefault();
        void handleSend(undefined, 'queue');
        return;
      }
      if (!e.altKey && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        void handleSend(undefined, 'queue');
      }
    }
  };

  // Transcript data preparation (preserve tool_result.locations!)
  const toolResultsByCallId = useMemo(() => {
    const map = new Map<string, ToolResultWithLocations>();
    for (const ev of events) {
      if (ev.type === 'tool_result') {
        const p = ev.payload as ToolResultEventPayload & { locations?: AskLocation[] };
        if (p?.toolCallId) {
          map.set(p.toolCallId, { ...p, ts: ev.ts });
        }
      }
    }
    return map;
  }, [events]);

  const transcriptItems = useMemo(() => buildTranscriptItems(events), [events]);

  const virtualTranscriptItems = useMemo(
    () =>
      transcriptItems.map((item) => {
        let estimatedHeight = 140;
        if (item.kind === 'assistant_turn') {
          estimatedHeight = 220;
        } else if (item.event.type === 'message') {
          estimatedHeight = 84;
        } else if (
          item.event.type === 'compact' ||
          item.event.type === 'control' ||
          item.event.type === 'notification'
        ) {
          estimatedHeight = 42;
        } else {
          estimatedHeight = 112;
        }
        return { ...item, estimatedHeight };
      }),
    [transcriptItems],
  );

  const rowRhythm = useMemo(() => {
    const inputs: TranscriptRowSpacingInput[] = virtualTranscriptItems.map((item) => {
      if (item.kind === 'assistant_turn') {
        const info = inspectAssistantTurnForRhythm(item.events);
        return {
          kind: info.isQuietOps ? 'quiet_ops' : 'assistant',
          ts: item.ts,
          hasActivityLine: info.hasActivityLine,
        };
      }
      const ev = item.event;
      if (ev.type === 'message') {
        const mp = ev.payload as Partial<MessageEventPayload> | undefined;
        return {
          kind: mp?.actor?.type === 'user' ? 'user' : 'assistant',
          ts: item.ts,
          hasActivityLine: false,
        };
      }
      if (ev.type === 'thread_completion' || ev.type === 'error') {
        return { kind: 'report', ts: item.ts };
      }
      return { kind: 'marker', ts: item.ts };
    });
    return computeTranscriptRowRhythm(inputs);
  }, [virtualTranscriptItems]);

  useEffect(() => {
    const len = virtualTranscriptItems.length;
    const lastKey = len > 0 ? virtualTranscriptItems[len - 1].key : null;
    if (prevJamIdForUnreadRef.current !== jam.id) {
      prevJamIdForUnreadRef.current = jam.id;
      prevTailTranscriptKeyRef.current = lastKey;
      setUnreadBelowCount(0);
      return;
    }
    const prevTailKey = prevTailTranscriptKeyRef.current;
    if (lastKey && lastKey !== prevTailKey && !isNearBottomRef.current) {
      if (prevTailKey) {
        const prevIdx = virtualTranscriptItems.findIndex((it) => it.key === prevTailKey);
        const appended = prevIdx >= 0 ? Math.max(0, len - 1 - prevIdx) : 1;
        if (appended > 0) {
          setUnreadBelowCount((c) => c + appended);
        }
      } else if (len > 0) {
        setUnreadBelowCount((c) => c + len);
      }
    }
    prevTailTranscriptKeyRef.current = lastKey;
  }, [jam.id, virtualTranscriptItems]);

  const minimapInput = useMemo(
    () => ({ items: transcriptItems, jamId: jam.id }),
    [transcriptItems, jam.id],
  );
  const deferredMinimapInput = useDeferredValue(minimapInput);
  const minimapEntries = useMemo(
    () =>
      buildIncrementalMinimapEntries(
        deferredMinimapInput.items,
        deferredMinimapInput.jamId,
        minimapCacheRef.current,
      ),
    [deferredMinimapInput],
  );

  const minimapEntryById = useMemo(() => {
    const map = new Map<string, MinimapEntry>();
    for (const entry of minimapEntries) {
      map.set(entry.id, entry);
    }
    return map;
  }, [minimapEntries]);

  // Keep minimap entries synced for scroll-spy highlighting
  useEffect(() => {
    minimapEntriesRef.current = minimapEntries;
    if (minimapEntries.length > 0 && isNearBottomRef.current) {
      setActiveMinimapId(minimapEntries[minimapEntries.length - 1].id);
    }
  }, [minimapEntries]);

  // Minimap jump: force-mounts virtualized target if needed & smoothly scrolls to exact anchor
  const jumpToAnchor = useCallback(
    (anchorId: string) => {
      const targetEntry = minimapEntryById.get(anchorId);
      setActiveMinimapId(anchorId);
      isNearBottomRef.current = false;
      setShowScrollBottom(true);

      if (virtualTranscriptRef.current) {
        const ok = virtualTranscriptRef.current.scrollToAnchor(anchorId, targetEntry?.itemIndex);
        if (ok) return;
      }

      const el = document.getElementById(anchorId);
      if (!el) return;
      isProgrammaticScrollRef.current = true;
      if (smoothScrollTimerRef.current !== null) {
        window.clearTimeout(smoothScrollTimerRef.current);
      }
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      smoothScrollTimerRef.current = window.setTimeout(() => {
        isProgrammaticScrollRef.current = false;
        smoothScrollTimerRef.current = null;
        syncScrollBottomIndicator();
      }, 650);
    },
    [minimapEntryById, syncScrollBottomIndicator],
  );

  const pendingQueue: PendingQueueItem[] = jam.pendingQueue ?? [];

  const unmatchedOptimistic = useMemo(() => {
    return currentOptimisticList.filter((opt) => {
      if (pendingQueue.some((q) => q.text.trim() === opt.text.trim())) {
        return false;
      }
      return !events.some((ev) => {
        if (ev.seq <= opt.afterSeq || ev.type !== 'message') return false;
        const p = ev.payload as Partial<MessageEventPayload> | undefined;
        if (p?.actor?.type !== 'user') return false;
        if ((p.text ?? '').trim() !== opt.text.trim()) return false;
        if (opt.text.trim()) return true;
        return (p.attachments?.length ?? 0) === (opt.attachments?.length ?? 0);
      });
    });
  }, [currentOptimisticList, events, pendingQueue]);

  const hasConversationContent = transcriptItems.length > 0;
  const isWorking = jam.status === 'working';
  const selfLiveAsks = useMemo(
    () => liveAsks.filter((a) => a.jamId === jam.id),
    [liveAsks, jam.id],
  );
  const awaitingMeta = awaitingRunByJam[jam.id];
  const nonWorkingStageInfo = useMemo<{
    stage: RunStageKey;
    startedAt: string;
    hint: string;
  } | null>(() => {
    if (isWorking) return null;
    if (jam.status === 'waiting' || selfLiveAsks.length > 0) {
      const firstAsk = selfLiveAsks[0];
      return {
        stage: 'waiting_approval',
        startedAt: firstAsk?.createdAt || jam.activeRunStartedAt || awaitingMeta?.startedAt || jam.updatedAt,
        hint: firstAsk?.title?.trim() ?? '',
      };
    }
    if (awaitingMeta || pendingQueue.length > 0) {
      return {
        stage: 'queued',
        startedAt: awaitingMeta?.startedAt || pendingQueue[0]?.createdAt || jam.updatedAt,
        hint: pendingQueue.length > 0 ? `${pendingQueue.length} 条排队中` : '',
      };
    }
    return null;
  }, [
    isWorking,
    jam.status,
    jam.activeRunStartedAt,
    jam.updatedAt,
    selfLiveAsks,
    awaitingMeta,
    pendingQueue,
  ]);
  const showAwaitingShimmer = nonWorkingStageInfo !== null;
  const canSend =
    !isCaptainPaused && Boolean(draft.trim() || attachments.length > 0) && !isSubmitting;
  const showLiveTurn = isWorking || (hasAnyDelta && !nonWorkingStageInfo);
  const isHydratingTranscript =
    !isEventsHydrated &&
    events.length === 0 &&
    unmatchedOptimistic.length === 0 &&
    !showLiveTurn &&
    !showAwaitingShimmer;
  const isEmptySession =
    !isHydratingTranscript &&
    !hasConversationContent &&
    unmatchedOptimistic.length === 0 &&
    !showLiveTurn &&
    !showAwaitingShimmer;

  // ==========================================================================
  // Render
  // ==========================================================================

  return (
    <section
      ref={paneRootRef}
      className={`chat-pane ${isEmptySession ? 'is-empty-session' : ''}`}
      data-drop-jam-id={jam.id}
      data-jam-role={isCrewView ? 'crew' : isSessionView ? 'session' : 'captain'}
      data-focused-ask-id={focusedAsk?.id ?? ''}
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDragOver) setIsDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        // In MyGo desktop WebView2, native `captain-file-drop` already delivers OS paths — skip duplicate HTML5 onDrop!
        if (isNativeDesktopWebView()) return;
        const files = e.dataTransfer?.files;
        if (files && files.length > 0) {
          const targetJamId = jam.id;
          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            if (f.type.startsWith('image/')) {
              void readFileAsBase64(f).then((b64) => {
                setAttachmentsForJam(targetJamId, (prev) => [
                  ...prev,
                  {
                    id: `drop_${Date.now()}_${i}`,
                    kind: 'image',
                    name: f.name,
                    mimeType: f.type,
                    data: b64,
                    size: f.size,
                  },
                ]);
              });
            }
          }
        }
      }}
    >
      {sendError && (
        <div className="header-error-banner">
          <span className="header-error-banner-text">
            <IconAlertCircle size={13} />
            <span>{sendError}</span>
          </span>
          <div className="header-error-banner-actions">
            <button
              type="button"
              className="icon-btn sm"
              onClick={() => setSendError(null)}
              title="关闭提示"
            >
              <IconClose size={11} />
            </button>
          </div>
        </div>
      )}

      {/* Main Transcript Scroll Body */}
      <div ref={paneBodyRef} className="pane-body">
        {minimapEntries.length > 0 && !isEmptySession && (
          <nav
            className="transcript-minimap chat-minimap"
            aria-label="对话进度刻度"
            onMouseLeave={() => setHoveredMinimap(null)}
          >
            <div
              ref={minimapRailRef}
              className="chat-minimap-rail"
              onPointerDown={(e) => {
                if (e.button !== 0 || minimapEntries.length === 0) return;
                e.preventDefault();
                const updateFromClientY = (clientY: number) => {
                  const rail = minimapRailRef.current;
                  if (!rail || minimapEntries.length === 0) return;
                  const rect = rail.getBoundingClientRect();
                  const ratio =
                    rect.height > 0
                      ? Math.max(0, Math.min(1, (clientY - rect.top) / rect.height))
                      : 0;
                  const idx =
                    minimapEntries.length <= 1
                      ? 0
                      : Math.round(ratio * (minimapEntries.length - 1));
                  const target = minimapEntries[idx];
                  if (!target) return;
                  const bodyRect = paneBodyRef.current?.getBoundingClientRect();
                  const rawTop = bodyRect ? clientY - bodyRect.top : 0;
                  const maxTop = Math.max(8, (bodyRect?.height ?? 400) - 36);
                  setHoveredMinimap({
                    id: target.id,
                    label: target.label,
                    top: Math.max(8, Math.min(maxTop, rawTop)),
                  });
                  jumpToAnchor(target.id);
                };
                updateFromClientY(e.clientY);
                const onMove = (ev: PointerEvent) => updateFromClientY(ev.clientY);
                const onUp = () => {
                  window.removeEventListener('pointermove', onMove);
                  window.removeEventListener('pointerup', onUp);
                  window.removeEventListener('pointercancel', onUp);
                };
                window.addEventListener('pointermove', onMove);
                window.addEventListener('pointerup', onUp);
                window.addEventListener('pointercancel', onUp);
              }}
            >
              {minimapEntries.map((entry, idx) => {
                const topPct =
                  minimapEntries.length <= 1
                    ? 50
                    : (idx / (minimapEntries.length - 1)) * 100;
                const isInView = activeMinimapId === entry.id;
                const isHinted = hoveredMinimap?.id === entry.id;
                return (
                  <button
                    key={entry.id}
                    type="button"
                    style={{ top: `${topPct}%` }}
                    className={`minimap-tick capy-minimap-tick is-${entry.kind} ${isInView ? 'active' : ''}`}
                    data-in-view={isInView ? 'true' : undefined}
                    data-hinted={isHinted ? 'true' : undefined}
                    title={entry.label}
                    aria-label={entry.label}
                    onMouseEnter={(e) => {
                      const bodyRect = paneBodyRef.current?.getBoundingClientRect();
                      const btnRect = e.currentTarget.getBoundingClientRect();
                      const rawTop = bodyRect ? btnRect.top - bodyRect.top : 0;
                      const maxTop = Math.max(8, (bodyRect?.height ?? 400) - 36);
                      setHoveredMinimap({
                        id: entry.id,
                        label: entry.label,
                        top: Math.max(8, Math.min(maxTop, rawTop)),
                      });
                    }}
                    onFocus={(e) => {
                      const bodyRect = paneBodyRef.current?.getBoundingClientRect();
                      const btnRect = e.currentTarget.getBoundingClientRect();
                      const rawTop = bodyRect ? btnRect.top - bodyRect.top : 0;
                      const maxTop = Math.max(8, (bodyRect?.height ?? 400) - 36);
                      setHoveredMinimap({
                        id: entry.id,
                        label: entry.label,
                        top: Math.max(8, Math.min(maxTop, rawTop)),
                      });
                    }}
                    onBlur={() => setHoveredMinimap(null)}
                    onClick={(e) => {
                      e.stopPropagation();
                      jumpToAnchor(entry.id);
                    }}
                  >
                    <span className="capy-minimap-tick-bar" aria-hidden="true" />
                  </button>
                );
              })}
            </div>
          </nav>
        )}
        {hoveredMinimap && minimapEntries.length > 0 && !isEmptySession && (
          <div
            className="capy-minimap-tooltip"
            style={{
              position: 'absolute',
              left: 42,
              top: hoveredMinimap.top,
              maxWidth: 220,
              padding: '4px 8px',
              borderRadius: 6,
              background: 'var(--popover)',
              border: '0.5px solid var(--border-2)',
              boxShadow: 'var(--sh-overlay)',
              fontSize: 11.5,
              lineHeight: 1.35,
              color: 'var(--fg)',
              whiteSpace: 'nowrap',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              pointerEvents: 'none',
              zIndex: 30,
            }}
          >
            {hoveredMinimap.label}
          </div>
        )}

        <div
          ref={scrollRef}
          className="transcript-scroll"
          onScroll={handleTranscriptScroll}
          onWheel={handleTranscriptWheel}
        >
          <div className="transcript-col">
            {isHydratingTranscript ? (
              <div
                className="capy-transcript-skeleton"
                aria-busy="true"
                aria-label="正在加载会话记录"
              >
                <div className="capy-skel-group">
                  <div className="capy-skel-bar" style={{ width: '92%' }} />
                  <div className="capy-skel-bar" style={{ width: '48%' }} />
                </div>
                <div className="capy-skel-user">
                  <div className="capy-skel-bubble" style={{ width: '32%' }} />
                </div>
                <div className="capy-skel-group">
                  <div className="capy-skel-bar" style={{ width: '56%' }} />
                </div>
                <div className="capy-skel-group">
                  <div className="capy-skel-bar" style={{ width: '96%' }} />
                  <div className="capy-skel-bar" style={{ width: '74%' }} />
                  <div className="capy-skel-bar" style={{ width: '38%' }} />
                </div>
                <div className="capy-skel-user">
                  <div className="capy-skel-bubble" style={{ width: '24%' }} />
                </div>
                <div className="capy-skel-group">
                  <div className="capy-skel-bar" style={{ width: '88%' }} />
                  <div className="capy-skel-bar" style={{ width: '44%' }} />
                </div>
              </div>
            ) : (
              <>
            {/* History Pagination Bar (>300 events) */}
            {hasMoreOlder && (
              <div className="capy-load-older-bar">
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={loadingOlder}
                  onClick={() => void handleLoadOlderEvents()}
                >
                  <IconRefresh size={12} />
                  <span>{loadingOlder ? '正在加载更早历史…' : '加载更早历史记录'}</span>
                </button>
              </div>
            )}

            <VirtualTranscript
              key={jam.id}
              ref={virtualTranscriptRef}
              items={virtualTranscriptItems}
              scrollContainerRef={scrollRef}
              isNearBottomRef={isNearBottomRef}
              isProgrammaticScrollRef={isProgrammaticScrollRef}
              itemGap={0}
              onScrollSettlement={syncScrollBottomIndicator}
              renderItem={(item, idx) => {
                const rhythm = rowRhythm[idx];
                const gap = rhythm?.gap ?? (idx === 0 ? 'first' : 'turn');
                const showTimeDivider = rhythm?.showTimeDivider ?? false;
                const dividerLabel = rhythm?.formattedDividerTime ?? '';

                return (
                  <div key={item.key} className="transcript-row" data-row-gap={gap}>
                    {showTimeDivider && dividerLabel && (
                      <div className="time-divider">{dividerLabel}</div>
                    )}
                    {item.kind === 'assistant_turn' ? (
                      <AssistantTurnGroupRow
                        jamId={jam.id}
                        jamCode={jam.code}
                        group={item}
                        toolResultsByCallId={toolResultsByCallId}
                        modelDisplayById={modelDisplayById}
                        canRegenerate={!isCaptainPaused && !isSubmitting}
                        canExcerptToNotes={Boolean(captain?.jamId)}
                        workspacePath={effectiveWorkspacePath || undefined}
                        driveDir={captain?.driveDir}
                        onGenUiAction={handleGenUiAction}
                        onPreviewImage={handlePreviewImage}
                        onQuoteReply={handleQuoteReply}
                        onRegenerateTurn={handleRegenerateTurn}
                        onExcerptToNotes={handleExcerptToNotes}
                      />
                    ) : (
                      <EventRow
                        jamId={jam.id}
                        event={item.event}
                        lastUserPrompt={item.lastUserPrompt ?? lastSentPromptByJam[jam.id] ?? null}
                        workspacePath={effectiveWorkspacePath || undefined}
                        driveDir={captain?.driveDir}
                        onRetryLastPrompt={handleRetryLastPrompt}
                        onQuoteReply={handleQuoteReply}
                        onOpenSettings={onOpenSettings}
                        onGenUiAction={handleGenUiAction}
                        onPreviewImage={handlePreviewImage}
                      />
                    )}
                  </div>
                );
              }}
            />

            {/* Optimistic User Messages */}
            {unmatchedOptimistic.map((opt) => (
              <div key={opt.id} className="transcript-row" data-row-gap="turn">
                <div className="user-row msg-enter">
                  {opt.text && (
                    <div className="user-bubble-wrap">
                      <div className="user-capsule">{opt.text}</div>
                    </div>
                  )}
                  <MessageAttachmentsRow
                    attachments={opt.attachments}
                    onPreviewImage={handlePreviewImage}
                  />
                  {opt.delivery === 'interrupt' && (
                    <span className="user-meta">打断发送</span>
                  )}
                </div>
              </div>
            ))}

            {/* Unified Centered ActivityLine when queued or waiting approval */}
            {nonWorkingStageInfo && (
              <div className="transcript-row" data-row-gap="tight">
                <div className="agent-turn live-turn msg-enter">
                  <ActivityLine
                    state={{
                      kind: 'working',
                      stage: nonWorkingStageInfo.stage,
                      startedAt: nonWorkingStageInfo.startedAt,
                      pendingQueueCount: pendingQueue.length,
                      approvalHint:
                        nonWorkingStageInfo.stage === 'waiting_approval'
                          ? nonWorkingStageInfo.hint || undefined
                          : undefined,
                    }}
                    isOpen={false}
                    canExpand={false}
                    onToggleOpen={() => {}}
                  />
                </div>
              </div>
            )}

            {/* Chronological Interleaved Live Streaming Turn */}
            {showLiveTurn && (
              <div className="transcript-row" data-row-gap="tight">
                <LiveStreamingTurnSlot
                  jam={jam}
                  deltaOverride={delta}
                  isOpen={!liveStepsCollapsed}
                  onToggleOpen={handleToggleLiveSteps}
                  hasSelfLiveAsk={selfLiveAsks.length > 0}
                  pendingQueueCount={pendingQueue.length}
                  fallbackStartedAt={runStartFallbackRef.current[jam.id] ?? awaitingMeta?.startedAt}
                  workspacePath={effectiveWorkspacePath || undefined}
                  driveDir={captain?.driveDir}
                  onGenUiAction={handleGenUiAction}
                  onPreviewImage={handlePreviewImage}
                  isNearBottomRef={isNearBottomRef}
                  isProgrammaticScrollRef={isProgrammaticScrollRef}
                  onScrollToBottom={scrollToBottom}
                />
              </div>
            )}

            {/* Centered Waiting Banner in Pure Chinese ONLY while Crew is working or awaiting approval */}
            {isCaptainMainView && activeWaitingCrews.length > 0 && (() => {
              const waitingKey = `${jam.id}:${activeWaitingCrews.map((c) => c.id).join(',')}`;
              if (dismissedWaitingKey === waitingKey) return null;
              const askCrew = activeWaitingCrews.find(
                (c) => (liveAsksByJamId.get(c.id)?.length ?? 0) > 0 || c.finalState === 'pending_user',
              );
              const firstCrewAsk = askCrew ? liveAsksByJamId.get(askCrew.id)?.[0] : undefined;
              const waitingHasNeedsYou = Boolean(askCrew);
              return (
                <div className="transcript-row" data-row-gap="tight">
                  <div className={`waiting-on-banner ${waitingHasNeedsYou ? 'is-needs-you' : ''}`}>
                    <DotMatrix3x3
                      state={waitingHasNeedsYou ? 'needs_you' : workingCrewCount > 0 ? 'working' : 'waiting'}
                      tone={waitingHasNeedsYou ? 'primary' : 'muted'}
                    />
                    <span>等待</span>
                    {waitingHasNeedsYou && askCrew ? (
                      <button
                        type="button"
                        className="waiting-on-link is-text-link focus-gutter"
                        onClick={() => onSelectCrew?.(askCrew.id, false)}
                        title={firstCrewAsk?.title || `处理 ${askCrew.code} 审批`}
                      >
                        {`你确认 ${firstCrewAsk?.title?.trim() || askCrew.code}`}
                      </button>
                    ) : (
                      <>
                        {activeWaitingCrews.slice(0, 3).map((crew, idx) => (
                          <React.Fragment key={crew.id}>
                            {idx > 0 && <span className="waiting-on-sep">、</span>}
                            <button
                              type="button"
                              className="waiting-on-link"
                              onClick={() => onSelectCrew?.(crew.id, false)}
                              title={`围观 ${crew.code}${crew.title ? ` · ${crew.title}` : ''}`}
                            >
                              {crew.code}
                              {crew.title ? ` · ${crew.title}` : ''}
                            </button>
                          </React.Fragment>
                        ))}
                        {activeWaitingCrews.length > 3 && (
                          <span className="waiting-on-sep">等 {activeWaitingCrews.length} 项</span>
                        )}
                      </>
                    )}
                    <button
                      type="button"
                      className="waiting-on-dismiss"
                      onClick={() => setDismissedWaitingKey(waitingKey)}
                    >
                      忽略
                    </button>
                  </div>
                </div>
              );
            })()}
              </>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Interactive Dock: Scroll Pill + Grounded Composer Shell + External Bottom Bar */}
      <div className="composer-area">
        <div className="composer-inner">
          {showScrollBottom && !isEmptySession && (
            <div className="capy-scroll-bottom-float">
              <button
                type="button"
                className={`float-pill-btn scroll-pill ${unreadBelowCount > 0 ? 'has-count' : ''}`}
                onClick={() => {
                  setUnreadBelowCount(0);
                  scrollToBottom('smooth');
                }}
                title={
                  unreadBelowCount > 0
                    ? `${unreadBelowCount} 条新消息，点击回到底部`
                    : '回到底部'
                }
                aria-label="回到底部"
              >
                <IconArrowDown size={14} />
                <span className="scroll-pill-count">
                  {unreadBelowCount > 0 ? `${unreadBelowCount} 条消息` : '滚动到底部'}
                </span>
              </button>
            </div>
          )}

          {/* Capy-Style Grounded Composer Shell */}
          <div
            className={`composer-shell ${
              pendingQueue.length > 0 ||
              attachments.length > 0 ||
              Boolean(focusedAsk) ||
              activeWaitingCrews.length > 0 ||
              isCaptainPaused ||
              (isCrewView && jam.personActive === true) ||
              Boolean(pendingGenUiAction)
                ? 'is-grounded'
                : ''
            }`}
          >
            {/* Active Subagent Collapsible Ground Tray (Capy 1:1) */}
            {activeWaitingCrews.length > 0 && (
              <div
                ref={crewCapsuleAnchorRef}
                className={`capy-subagent-tray-wrap ${crewCapsuleOpen ? 'is-open' : ''}`}
              >
                {!crewCapsuleOpen ? (
                  <div className="capy-subagent-tray-bar">
                    <button
                      type="button"
                      className="capy-subagent-tray-toggle"
                      onClick={() => {
                        setCrewCapsuleOpen(true);
                        setModelPopoverOpen(false);
                        setAttachMenuOpen(false);
                      }}
                      title={`${activeWaitingCrews.length} 个活跃船员，点击展开`}
                      aria-expanded={false}
                    >
                      <DotMatrix3x3
                        small
                        state={workingCrewCount > 0 ? 'working' : 'waiting'}
                        tone={
                          activeWaitingCrews.some((c) => (liveAsksByJamId.get(c.id)?.length ?? 0) > 0)
                            ? 'primary'
                            : 'muted'
                        }
                      />
                      <span className="capy-subagent-count">{activeWaitingCrews.length}</span>
                      <IconChevUp size={12} />
                    </button>
                  </div>
                ) : (
                  <div className="capy-subagent-tray" role="region" aria-label="活跃船员列表">
                    {activeWaitingCrews.map((crew) => {
                      const crewWorking = crew.status === 'working';
                      const crewNeedsYou = (liveAsksByJamId.get(crew.id)?.length ?? 0) > 0;
                      return (
                        <button
                          key={crew.id}
                          type="button"
                          className="capy-subagent-row"
                          onClick={() => {
                            setCrewCapsuleOpen(false);
                            onSelectCrew?.(crew.id, false);
                          }}
                        >
                          <DotMatrix3x3
                            small
                            state={crewNeedsYou ? 'needs_you' : crewWorking ? 'working' : 'waiting'}
                            tone={crewNeedsYou ? 'primary' : 'muted'}
                          />
                          <OverflowFadeText className="capy-subagent-title">
                            {crew.title || '执行任务中'}
                          </OverflowFadeText>
                          <span className="capy-subagent-code">{crew.code}</span>
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="capy-subagent-collapse-bar"
                      onClick={() => setCrewCapsuleOpen(false)}
                      title="收起活跃船员"
                      aria-label="收起活跃船员"
                    >
                      <IconChevDown size={14} />
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Focused Single-Card Approval Queue */}
          {focusedAsk && (() => {
            const busy = Boolean(respondingAskIds[focusedAsk.id]);
            const sourceCrew = focusedAsk.jamId !== jam.id ? crewById.get(focusedAsk.jamId) : null;
            const clarifyText = clarifyDraftByAskId[focusedAsk.id] ?? '';
            const selectedClarifyOptId = selectedClarifyOptionByAskId[focusedAsk.id] ?? '';
            const canSubmitClarify = Boolean(selectedClarifyOptId || clarifyText.trim());

            return (
              <div className="ask-queue-container">
                {liveAsks.length > 1 && (
                  <div className="ask-queue-bar">
                    <span className="ask-queue-count">
                      待批 {safeAskIdx + 1} / {liveAsks.length}
                    </span>
                    <div className="ask-queue-nav">
                      <button
                        type="button"
                        className="icon-btn sm"
                        disabled={safeAskIdx <= 0}
                        onClick={() => setFocusedAskIdx((i) => Math.max(0, i - 1))}
                        title="上一条待批"
                      >
                        <IconChevLeft size={13} />
                      </button>
                      <button
                        type="button"
                        className="icon-btn sm"
                        disabled={safeAskIdx >= liveAsks.length - 1}
                        onClick={() =>
                          setFocusedAskIdx((i) => Math.min(liveAsks.length - 1, i + 1))
                        }
                        title="下一条待批"
                      >
                        <IconChevRight size={13} />
                      </button>
                      {onOpenNeedsYou && (
                        <button type="button" className="btn sm ghost" onClick={onOpenNeedsYou}>
                          全部收件箱
                        </button>
                      )}
                    </div>
                  </div>
                )}

                <div className={`acp-permission-card kind-${focusedAsk.kind}`}>
                  <div className="acp-permission-head">
                    {focusedAsk.kind === 'dispatch_confirm' ? (
                      <IconUsers size={14} />
                    ) : focusedAsk.kind === 'clarify' ? (
                      <IconInfo size={14} />
                    ) : (
                      <IconShield size={14} />
                    )}
                    <span className="badge warning">
                      {focusedAsk.kind === 'dispatch_confirm'
                        ? '派发确认'
                        : focusedAsk.kind === 'clarify'
                          ? '需要澄清'
                          : '权限审批'}
                    </span>
                    {sourceCrew && <span className="crew-code-pill sm">{sourceCrew.code}</span>}
                    <span className="acp-permission-title" title={focusedAsk.title}>
                      {focusedAsk.title}
                    </span>
                    {focusedAsk.toolName && (
                      <span className="badge">{formatToolDisplayName(focusedAsk.toolName)}</span>
                    )}
                  </div>

                  {focusedAsk.description && (
                    <div className="acp-permission-prompt">
                      <Markdown
                        text={focusedAsk.description}
                        workspacePath={effectiveWorkspacePath || undefined}
                        driveDir={captain?.driveDir}
                        onGenUiAction={handleGenUiAction}
                        onPreviewImage={handlePreviewImage}
                        stateScopeKey={`ask:${focusedAsk.id}`}
                      />
                    </div>
                  )}

                  <div className="acp-permission-detail">
                    {focusedAsk.command && (
                      <div className="acp-permission-target">
                        <code>{focusedAsk.command}</code>
                      </div>
                    )}

                    <LocationPills locations={focusedAsk.locations} />

                    {focusedAsk.diffPreview && (
                      <CompactDiffPreview preview={focusedAsk.diffPreview} />
                    )}

                    {focusedAsk.kind === 'dispatch_confirm' && focusedAsk.dispatchPayload && (
                      <div className="ask-dispatch-list">
                        {focusedAsk.dispatchPayload.reason && (
                          <div className="ask-dispatch-reason">
                            {focusedAsk.dispatchPayload.reason}
                          </div>
                        )}
                        {focusedAsk.dispatchPayload.tasks.map((t, idx) => (
                          <div key={idx} className="ask-dispatch-item">
                            <div className="ask-dispatch-item-head">
                              <span className="ask-dispatch-item-title">{t.title}</span>
                              {t.tier && CREW_TIER_META[t.tier] && (
                                <span
                                  className={`badge ${t.tier === 'complex' ? 'warning' : ''}`}
                                  title={CREW_TIER_META[t.tier].desc}
                                >
                                  {CREW_TIER_META[t.tier].label}
                                </span>
                              )}
                              <span className={`badge ${t.useWorktree ? 'primary' : ''}`}>
                                {t.useWorktree ? '隔离 Worktree' : '共享目录'}
                              </span>
                              {t.workspacePath && (
                                <span className="badge">{pathBasename(t.workspacePath)}</span>
                              )}
                            </div>
                            {t.tierReason && (
                              <div className="ask-dispatch-reason">
                                派发判难：{t.tierReason}
                              </div>
                            )}
                            {t.brief && <div className="ask-dispatch-item-brief">{t.brief}</div>}
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Clarify Ask: structured radio options + free text + Submit/Skip (NEVER generic Allow/Deny!) */}
                    {focusedAsk.kind === 'clarify' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {focusedAsk.options.length > 0 && (
                          <div
                            role="radiogroup"
                            aria-label="澄清选项"
                            style={{ display: 'flex', flexDirection: 'column', gap: 2 }}
                          >
                            {focusedAsk.options.map((opt, idx) => {
                              const checked = selectedClarifyOptId === opt.optionId;
                              return (
                                <button
                                  key={opt.optionId}
                                  type="button"
                                  role="radio"
                                  aria-checked={checked}
                                  disabled={busy}
                                  className={`ask-clarify-option-btn ${checked ? 'selected' : ''}`}
                                  onClick={() =>
                                    setSelectedClarifyOptionByAskId((prev) => ({
                                      ...prev,
                                      [focusedAsk.id]: checked ? '' : opt.optionId,
                                    }))
                                  }
                                >
                                  <span className="ask-clarify-option-keycap">{idx + 1}</span>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minWidth: 0 }}>
                                    <span style={{ fontWeight: 450, color: checked ? 'var(--fg)' : undefined }}>
                                      {opt.name}
                                    </span>
                                    {opt.description && (
                                      <span style={{ fontSize: 12, color: 'var(--muted-foreground-2)' }}>
                                        {opt.description}
                                      </span>
                                    )}
                                  </div>
                                  {checked && <IconCheck size={14} />}
                                </button>
                              );
                            })}
                          </div>
                        )}

                        <div className="ask-clarify-input-row">
                          <input
                            type="text"
                            className="field-input"
                            placeholder={
                              focusedAsk.options.length > 0
                                ? '可选：输入补充说明或自定义方案…'
                                : '请输入你的澄清回复…'
                            }
                            value={clarifyText}
                            disabled={busy}
                            onChange={(e) =>
                              setClarifyDraftByAskId((prev) => ({
                                ...prev,
                                [focusedAsk.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && canSubmitClarify && !busy) {
                                e.preventDefault();
                                void handleRespondAsk(focusedAsk, {
                                  ...(selectedClarifyOptId ? { optionId: selectedClarifyOptId } : {}),
                                  ...(clarifyText.trim() ? { text: clarifyText.trim() } : {}),
                                  decision: 'approve',
                                });
                              }
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Card Footer Actions */}
                  {focusedAsk.kind === 'clarify' ? (
                    <div className="acp-permission-actions">
                      <button
                        type="button"
                        className="acp-permission-btn allow"
                        disabled={busy || !canSubmitClarify}
                        onClick={() =>
                          void handleRespondAsk(focusedAsk, {
                            ...(selectedClarifyOptId ? { optionId: selectedClarifyOptId } : {}),
                            ...(clarifyText.trim() ? { text: clarifyText.trim() } : {}),
                            decision: 'approve',
                          })
                        }
                      >
                        <span>提交回复</span>
                      </button>
                      <button
                        type="button"
                        className="acp-permission-btn deny"
                        disabled={busy}
                        onClick={() => void handleDismissAsk(focusedAsk, '用户跳过澄清')}
                      >
                        <span>跳过 / 取消</span>
                      </button>
                    </div>
                  ) : focusedAsk.kind === 'permission' ? (
                    <div className="acp-permission-actions">
                      <PermissionActionButtons
                        ask={focusedAsk}
                        variant="chat"
                        busy={busy}
                        showShortcuts
                        currentMode={currentModeValue}
                        switchingToAuto={switchingAskAuto}
                        onRespond={(answer) => handleRespondAsk(focusedAsk, answer)}
                        onSwitchToAuto={() => handleSwitchAskToAuto(focusedAsk)}
                      />
                    </div>
                  ) : (
                    /* dispatch_confirm */
                    <div className="acp-permission-actions">
                      <button
                        type="button"
                        className="acp-permission-btn allow"
                        disabled={busy}
                        onClick={() => void handleRespondAsk(focusedAsk, { decision: 'approve' })}
                      >
                        <span>确认派发</span>
                        <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>
                      </button>
                      <button
                        type="button"
                        className="acp-permission-btn deny"
                        disabled={busy}
                        onClick={() => void handleRespondAsk(focusedAsk, { decision: 'deny' })}
                      >
                        <span>取消</span>
                        <kbd className="ask-kbd">Esc</kbd>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          {/* Paused Captain Lock Bar */}
          {isCaptainPaused && (
            <div className="capy-paused-lock-bar" role="status">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <IconPause size={13} />
                <span>船长已暂停，恢复后可继续对话</span>
              </span>
              <button
                type="button"
                className="btn sm primary"
                disabled={resumingCaptain}
                onClick={() => void handleResumeCaptain()}
              >
                <IconPlay size={12} />
                <span>{resumingCaptain ? '正在恢复…' : '恢复船长'}</span>
              </button>
            </div>
          )}

            {/* Crew Person-Active Takeover Banner */}
            {isCrewView && jam.personActive === true && (
              <div className="capy-person-active-banner" role="status">
                <span>你正在人工接管此船员，完工后不会自动打断船长</span>
                <button
                  type="button"
                  className="btn sm"
                  disabled={releasingPerson}
                  onClick={() => void handleReleaseCrewPerson()}
                >
                  <IconUndo size={12} />
                  <span>{releasingPerson ? '交还中…' : '交还船长'}</span>
                </button>
              </div>
            )}

            {/* Capy-Style Pending Queue Bar directly above Composer */}
            {pendingQueue.length > 0 && (
              <div className="capy-pending-queue-bar" role="region" aria-label="待发消息队列">
                {pendingQueue.map((item, idx) => {
                  const busy = pendingQueueBusyId === item.id;
                  const attCount = item.attachments?.length ?? 0;
                  const displayText =
                    item.text?.trim() || (attCount > 0 ? `已附带 ${attCount} 个附件` : '');
                  return (
                    <div key={item.id} className="capy-pending-queue-item">
                      <span className="badge" style={{ flexShrink: 0 }}>
                        待发 #{idx + 1}
                      </span>
                      <OverflowFadeText
                        className="capy-pending-queue-text"
                        title={item.text || displayText}
                      >
                        {displayText}
                      </OverflowFadeText>
                      {item.text?.trim() && attCount > 0 && (
                        <span className="badge" style={{ flexShrink: 0, fontSize: 10.5 }}>
                          +{attCount} 附件
                        </span>
                      )}
                      <div className="capy-pending-queue-actions">
                        <button
                          type="button"
                          className="btn sm primary"
                          disabled={Boolean(pendingQueueBusyId)}
                          title="中止当前回合并立即发送此条消息"
                          onClick={() => void handlePromoteQueueItem(item)}
                        >
                          {busy ? '处理中…' : '立即打断发送'}
                        </button>
                        <button
                          type="button"
                          className="btn sm"
                          disabled={Boolean(pendingQueueBusyId)}
                          title="从待发队列撤回并放回输入框编辑"
                          onClick={() => void handleEditQueueItem(item)}
                        >
                          <IconUndo size={11} />
                          <span>撤回编辑</span>
                        </button>
                        <button
                          type="button"
                          className="btn sm ghost"
                          disabled={Boolean(pendingQueueBusyId)}
                          title="取消此条排队消息"
                          onClick={() => void handleCancelQueueItem(item)}
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* GenUI / OpenUI Host Confirmation Bar for send_prompt actions */}
            {pendingGenUiAction && (
              <div className="capy-genui-confirm-bar" role="alert">
                <div className="capy-genui-confirm-main">
                  <span className="badge primary">交互视图请求发送</span>
                  <span className="capy-genui-confirm-desc">
                    {pendingGenUiAction.label}：<code>{pendingGenUiAction.text}</code>
                  </span>
                </div>
                <div className="capy-genui-confirm-actions">
                  <button
                    type="button"
                    className="btn sm primary"
                    disabled={isCaptainPaused || isSubmitting}
                    onClick={() => {
                      const textToSend = pendingGenUiAction.text;
                      setPendingGenUiAction(null);
                      setLiveStepsCollapsed(false);
                      void handleSend(textToSend, 'queue').then((ok) => {
                        if (ok) {
                          onGenUiAction?.({ type: 'send_prompt', text: textToSend });
                        }
                      });
                    }}
                  >
                    <IconArrowUp size={12} />
                    <span>确认发送</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={isCaptainPaused}
                    onClick={() => {
                      if (isCaptainPaused) {
                        setSendError('船长当前已暂停，请先点击「恢复船长」。');
                        return;
                      }
                      const textToFill = pendingGenUiAction.text;
                      setPendingGenUiAction(null);
                      fillDraftAndFocus(textToFill);
                      onGenUiAction?.({ type: 'fill_prompt', text: textToFill });
                    }}
                  >
                    <span>填回编辑框</span>
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => setPendingGenUiAction(null)}
                  >
                    <span>取消</span>
                  </button>
                </div>
              </div>
            )}

            {/* Floating Overlays: 5-Group Slash Command Menu */}
            {slashOpen && (
              <div
                ref={slashMenuRef}
                className={`slash-menu ${isEmptySession ? 'is-drop-down' : ''}`}
                role="listbox"
                aria-label="斜杠命令"
              >
                <div className="slash-menu-scroll">
                  {slashEntries.length === 0 ? (
                    <div className="model-popover-empty">未找到匹配的斜杠命令</div>
                  ) : (
                    slashSections.map((section) => (
                      <React.Fragment key={section.key}>
                        <div className="popover-section-label capy-slash-group-label">
                          {section.label}
                        </div>
                        {section.items.map(({ entry, idx }) => (
                          <button
                            key={`${section.key}-${entry.name}`}
                            ref={(el) => {
                              slashItemRefs.current[idx] = el;
                            }}
                            type="button"
                            role="option"
                            aria-selected={idx === activeSlashIdx}
                            className={`slash-menu-item ${idx === activeSlashIdx ? 'active' : ''}`}
                            onMouseEnter={() => setActiveSlashIdx(idx)}
                            onClick={() => applySlashCommand(entry)}
                          >
                            <span className="slash-menu-cmd">/{entry.name}</span>
                            <span className="slash-menu-desc">{entry.description}</span>
                          </button>
                        ))}
                      </React.Fragment>
                    ))
                  )}
                </div>
                <div className="slash-menu-footer">
                  <span className="capy-kbd-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                  <span className="capy-kbd-hint"><kbd>↵</kbd> 插入</span>
                  <span className="capy-kbd-hint"><kbd>Esc</kbd> 关闭</span>
                  {!slashQuery.trim() && (
                    <span style={{ marginLeft: 'auto', opacity: 0.78 }}>输入 prin 检索原则</span>
                  )}
                </div>
              </div>
            )}

            {/* Floating Overlays: 4-Group @ Mention Menu */}
            {mentionOpen && (
              <div
                ref={mentionMenuRef}
                className={`mention-popup ${isEmptySession ? 'is-drop-down' : ''}`}
                role="listbox"
                aria-label="提及船员、任务、Drive 文档或工作区文件"
              >
                {!hasBoundWorkspace && (
                  <div className="capy-mention-unbound-hint">
                    未绑定代码目录 · 仅展示 Drive 文档与船员/任务
                  </div>
                )}
                {mentionSections.length === 0 ? (
                  <div className="model-popover-empty">
                    {mentionLoading ? '检索中…' : '未找到匹配的船员、任务、文档或文件'}
                  </div>
                ) : (
                  <div className="mention-popup-list">
                    {mentionSections.map((section) => (
                      <React.Fragment key={section.key}>
                        <div className="popover-section-label capy-slash-group-label">
                          {section.label}
                          {section.key === 'file' && mentionLoading ? '（检索中…）' : ''}
                        </div>
                        {section.items.map(({ item, idx }) => {
                          const isActive = idx === safeMentionIdx;
                          const icon =
                            item.group === 'crew' ? (
                              <IconUsers size={14} />
                            ) : item.group === 'task' ? (
                              <IconCheckSquare size={14} />
                            ) : item.group === 'drive' ? (
                              <IconDrive size={14} />
                            ) : item.file.isDir ? (
                              <IconFolder size={14} />
                            ) : (
                              <IconFile size={14} />
                            );
                          return (
                            <div
                              key={item.id}
                              ref={(el) => {
                                mentionItemRefs.current[idx] = el;
                              }}
                              role="option"
                              aria-selected={isActive}
                              tabIndex={-1}
                              className={`mention-item ${isActive ? 'active' : ''}`}
                              onMouseEnter={() => setActiveMentionIdx(idx)}
                              onClick={() => applyMentionOption(item, { attachContent: false })}
                            >
                              <span className="capy-mention-item-icon" aria-hidden="true">
                                {icon}
                              </span>
                              <OverflowFadeText
                                className="mention-item-path"
                                title={item.label}
                              >
                                {item.label}
                              </OverflowFadeText>
                              {item.group !== 'file' && item.description && (
                                <OverflowFadeText
                                  className="capy-mention-item-desc"
                                  title={item.description}
                                >
                                  {item.description}
                                </OverflowFadeText>
                              )}
                              {'badge' in item && item.badge && (
                                <span className="capy-mention-badge">{item.badge}</span>
                              )}
                              {item.group === 'file' && item.file.size ? (
                                <span className="mention-item-size">
                                  {formatBytes(item.file.size)}
                                </span>
                              ) : null}
                            </div>
                          );
                        })}
                      </React.Fragment>
                    ))}
                  </div>
                )}
                <div className="slash-menu-footer">
                  <span className="capy-kbd-hint"><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                  <span className="capy-kbd-hint"><kbd>↵</kbd> 插入</span>
                  {mentionTruncated && <span className="text-warning">结果已截断</span>}
                  <span className="capy-kbd-hint"><kbd>Esc</kbd> 关闭</span>
                </div>
              </div>
            )}

            {/* Single-Layer Elevated Card */}
            <div className={`composer-card ${isDragOver ? 'drag-over' : ''}`}>
              {/* Hidden image picker */}
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => void handleImageFileSelect(e)}
              />

              <ComposerAttachmentChips
                attachments={attachments}
                onRemove={(idx) => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                onPreviewImage={handlePreviewImage}
              />

              <div className="composer-input-wrap">
                <textarea
                  ref={textareaRef}
                  className="composer-textarea"
                  rows={1}
                  disabled={isCaptainPaused}
                  aria-label={isCaptainPaused ? '船长已暂停，恢复后可继续对话' : '问点什么'}
                  value={draft}
                  onChange={handleDraftChange}
                  onKeyDown={handleTextareaKeyDown}
                  onPaste={(e) => void handlePaste(e)}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                    setIsComposing(true);
                  }}
                  onCompositionEnd={(e) => {
                    isComposingRef.current = false;
                    setIsComposing(false);
                    const el = e.currentTarget;
                    syncDraftMenus(el.value, el.selectionStart ?? el.value.length);
                  }}
                  onBlur={() => {
                    isComposingRef.current = false;
                    setIsComposing(false);
                  }}
                />
                {!draft && !isComposing && (
                  <div className="composer-placeholder" aria-hidden="true">
                    {isCaptainPaused ? (
                      '船长已暂停，恢复后可继续对话…'
                    ) : (
                      <>
                        问点什么
                        <span className="composer-placeholder-suffix">
                          ，输入 / 使用命令，@ 引用上下文
                        </span>
                      </>
                    )}
                  </div>
                )}
              </div>

              {/* Bottom Composer Toolbar */}
              <div className="composer-toolbar">
                {/* + Attachment Trigger & Anchored Popover */}
                <div className="composer-picker-anchor" ref={attachPopoverAnchorRef}>
                  <button
                    type="button"
                    className={`icon-btn sm composer-plus-btn ${attachMenuOpen ? 'active' : ''}`}
                    title="添加图片或工作区文件"
                    disabled={isCaptainPaused}
                    onClick={() => {
                      setAttachMenuOpen((v) => !v);
                      setAttachFilePickerMode(false);
                      setModelPopoverOpen(false);
                      setCrewCapsuleOpen(false);
                    }}
                  >
                    <IconPlus size={14} />
                  </button>

                  {attachMenuOpen && (
                    <div className="attach-popover">
                      {!attachFilePickerMode ? (
                        <>
                          <button
                            type="button"
                            className="popover-menu-item"
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <IconImage size={14} />
                            <span>添加图片（本地选择 / {formatShortcut('V')} 粘贴）</span>
                          </button>
                          <button
                            type="button"
                            className="popover-menu-item"
                            onClick={() => {
                              setAttachFilePickerMode(true);
                              setAttachFileQuery('');
                            }}
                          >
                            <IconPaperclip size={14} />
                            <span>
                              {!isSessionView && isUsingDriveOnly
                                ? '附加 Drive 文件…'
                                : '附加工作区文件…'}
                            </span>
                          </button>
                        </>
                      ) : (
                        <div className="attach-file-picker">
                          <div className="model-popover-search">
                            <IconSearch size={13} />
                            <input
                              type="text"
                              className="model-search-input"
                              placeholder={
                                !isSessionView && isUsingDriveOnly
                                  ? '搜索 Drive 文件…'
                                  : '搜索仓库文件…'
                              }
                              value={attachFileQuery}
                              autoFocus
                              onChange={(e) => setAttachFileQuery(e.target.value)}
                            />
                            <button
                              type="button"
                              className="icon-btn sm"
                              onClick={() => setAttachFilePickerMode(false)}
                              title="返回"
                            >
                              <IconClose size={11} />
                            </button>
                          </div>
                          <div className="attach-file-list">
                            {attachFilesLoading ? (
                              <div className="model-popover-empty">加载中…</div>
                            ) : attachFiles.length === 0 ? (
                              <div className="model-popover-empty">暂无可附加文件</div>
                            ) : (
                              attachFiles.map((f) => (
                                <button
                                  key={f.path}
                                  type="button"
                                  className="mention-item"
                                  onClick={() => {
                                    const fullPath =
                                      /^[A-Za-z]:[\\/]|^\//.test(f.path) || !effectiveWorkspacePath
                                        ? f.path
                                        : `${effectiveWorkspacePath.replace(/[\\/]+$/, '')}\\${f.path.replace(/\//g, '\\')}`;
                                    void addAttachmentsFromPaths([fullPath]);
                                    setAttachMenuOpen(false);
                                    setAttachFilePickerMode(false);
                                  }}
                                >
                                  <IconFile size={13} />
                                  <OverflowFadeText className="mention-item-path">{f.path}</OverflowFadeText>
                                </button>
                              ))
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Unified Model & Thought Effort Trigger + Anchored Popover */}
                <div className="composer-picker-anchor is-model" ref={modelPopoverAnchorRef}>
                  <button
                    type="button"
                    className={`composer-picker-btn composer-model-unified-btn ${modelPopoverOpen ? 'open' : ''}`}
                    onClick={() => {
                      setModelPopoverOpen((v) => !v);
                      setAttachMenuOpen(false);
                      setCrewCapsuleOpen(false);
                    }}
                    title={
                      isOrchestratorModel
                        ? `Orchestrator 组合：${orchestratorShortSummary}（点击配置规划与执行模型）`
                        : `模型与思考强度：${activeFamily.displayName}${isActiveCustomModel ? ' (Pi 自定义模型)' : ''}${canAdjustEffort ? ` · ${EFFORT_LABELS[activeEffortTier]?.zh || activeEffortTier}` : ''}`
                    }
                  >
                    <IconProviderLogo provider={resolveModelProvider(activeFamily).provider} size={14} />
                    <OverflowFadeText className="composer-picker-label">
                      {activeFamily.displayName}
                    </OverflowFadeText>
                    {isOrchestratorModel ? (
                      orchestratorEffortLabel && (
                        <span className="composer-effort-inline">{orchestratorEffortLabel}</span>
                      )
                    ) : (
                      canAdjustEffort && (
                        <span className="composer-effort-inline">
                          {EFFORT_LABELS[activeEffortTier]?.short || activeEffortTier}
                        </span>
                      )
                    )}
                    <IconChevDown size={14} className="composer-picker-chev" />
                  </button>

                  {modelPopoverOpen && (
                    <ModelEffortPopover
                      families={modelCatalog.families}
                      activeFamily={activeFamily}
                      isActiveCustomModel={isActiveCustomModel}
                      customSupportsThinking={customModelSupportsThinking}
                      supportedEfforts={supportedEfforts}
                      hasDynamicThoughtOptions={hasDynamicThoughtOptions}
                      canAdjustEffort={canAdjustEffort}
                      currentThoughtValue={currentThoughtValue}
                      activeEffortTier={activeEffortTier}
                      orchestratorConfig={settings?.orchestratorConfig}
                      savingOrchestratorConfig={savingOrchestratorConfig}
                      modelQuery={modelQuery}
                      onModelQueryChange={setModelQuery}
                      defaultGroupLabel="其他"
                      onSelectModelFamily={(fam) => void handleSelectModelFamily(fam)}
                      onSelectThoughtLevel={(acpValue, tier) =>
                        void handleSelectThoughtLevel(acpValue, tier)
                      }
                      onSelectModelWithThought={(fam, acpValue, tier) =>
                        void handleSelectModelWithThought(fam, acpValue, tier)
                      }
                      onChangeOrchestratorConfig={(next) =>
                        void handleChangeOrchestratorConfig(next)
                      }
                      onClose={() => setModelPopoverOpen(false)}
                    />
                  )}
                </div>

                <div style={{ flex: 1, minWidth: 4 }} />

                {/* Send / Stop Primary Action Button */}
                <div className="composer-send-group">
                  {isWorking ? (
                    <>
                      {canSend && (
                        <button
                          type="button"
                          className="send-btn"
                          disabled={isSubmitting}
                          onClick={() => void handleSend(undefined, 'queue')}
                          title="加入待发队列 (Enter)"
                          aria-label="排队发送"
                        >
                          <IconArrowUp size={14} />
                        </button>
                      )}
                      <button
                        type="button"
                        className="send-btn stop"
                        disabled={isStopping}
                        onClick={() => void handleStop()}
                        title="停止当前对话（不影响后台船员）"
                        aria-label="停止当前对话"
                      >
                        <IconStop size={14} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className={`send-btn ${!canSend ? 'is-idle-empty' : ''}`}
                      disabled={isCaptainPaused || isSubmitting}
                      aria-disabled={!canSend}
                      onClick={() => {
                        if (!canSend) {
                          textareaRef.current?.focus();
                          return;
                        }
                        void handleSend(undefined, 'queue');
                      }}
                      title={isCaptainPaused ? '船长已暂停' : '发送 (Enter)'}
                      aria-label="发送"
                    >
                      <IconArrowUp size={14} />
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Capy-Style Minimal Single-Line Bottom Status Bar (outside composer-shell) */}
          <div className="composer-meta-footer capy-composer-bottom-bar">
            {worktree ? (
              <button
                type="button"
                className="composer-env-link"
                onClick={() => onSelectCrew?.(jam.id, true)}
                title={`Worktree 分支：${worktree.branch}（点击查看 Diff）`}
              >
                <IconBranch size={12} />
                <span className="composer-env-text">
                  {workspaceDisplayName ? `${workspaceDisplayName} · ` : 'Worktree · '}
                  {worktree.branch}
                </span>
                <span className="composer-env-dot" aria-hidden="true" />
                <IconChevUp size={12} className="composer-picker-chev" />
              </button>
            ) : isSessionView || isCaptainMainView ? (
              <button
                ref={bottomWorkspaceBtnRef}
                type="button"
                className={`composer-env-link ${!workspaceDisplayName && isCaptainMainView ? 'is-global-runtime' : ''}`}
                disabled={bindingWorkspace}
                onClick={() => {
                  setWorkspacePopoverOpen((v) => !v);
                }}
                title={
                  workspaceDisplayName
                    ? `${effectiveWorkspacePath}${workspaceBranch ? ` (${workspaceBranch})` : ''}（点击管理或更换默认工作目录）`
                    : 'Local（点击绑定本地项目工作区）'
                }
              >
                {workspaceDisplayName ? (
                  workspaceBranch ? (
                    <IconBranch size={12} />
                  ) : (
                    <IconFolder size={12} />
                  )
                ) : (
                  <IconMonitor size={12} />
                )}
                <span className="composer-env-text">
                  {bindingWorkspace
                    ? '正在选择目录…'
                    : workspaceDisplayName
                      ? `${workspaceDisplayName}${workspaceBranch ? ` · ${workspaceBranch}` : ''}`
                      : 'Local'}
                </span>
                <span className="composer-env-dot" aria-hidden="true" />
                <IconChevUp size={12} className="composer-picker-chev" />
              </button>
            ) : (
              <span
                className="composer-env-link"
                style={{ cursor: 'default' }}
                title={effectiveWorkspacePath || 'Local'}
              >
                {workspaceDisplayName ? (
                  workspaceBranch ? (
                    <IconBranch size={12} />
                  ) : (
                    <IconFolder size={12} />
                  )
                ) : (
                  <IconMonitor size={12} />
                )}
                <span className="composer-env-text">
                  {workspaceDisplayName
                    ? workspaceBranch
                      ? `${workspaceDisplayName} · ${workspaceBranch}`
                      : workspaceDisplayName
                    : 'Local'}
                </span>
                <span className="composer-env-dot" aria-hidden="true" />
              </span>
            )}
          </div>
        </div>
      </div>

      <WorkspacePickerPopover
        open={workspacePopoverOpen}
        anchorRef={bottomWorkspaceBtnRef}
        workspacePath={isUsingDriveOnly ? '' : effectiveWorkspacePath}
        recentWorkspaces={recentWorkspaces}
        busy={bindingWorkspace}
        onClose={() => setWorkspacePopoverOpen(false)}
        onBindPath={handleSelectWorkspacePath}
        onPickNativeFolder={handleBindWorkspaceAction}
        onClearWorkspace={
          !isUsingDriveOnly && !worktree && (isSessionView || isCaptainMainView)
            ? handleClearWorkspace
            : undefined
        }
      />
    </section>
  );
};

export const ChatPane = React.memo(ChatPaneInner);
