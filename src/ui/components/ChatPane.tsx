import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CREW_TIER_META,
  DEFAULT_MODEL,
  EFFORT_LABELS,
  MODEL_GROUP_ORDER,
  findAntigravityModel,
  formatCustomModelId,
  getSupportedEfforts,
  isCustomModelId,
  mergeModelsWithCustom,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  stripMarkdownForPreview,
  type AcpCommand,
  type AntigravityModelFamily,
  type AntigravityModelInfo,
  type AppSettings,
  type AskDiffPreview,
  type AskLocation,
  type AskOption,
  type AssistantEventPayload,
  type CaptainMeta,
  type ChatAttachment,
  type ChatDelivery,
  type ControlEventPayload,
  type CrewExecutionTarget,
  type CrewRole,
  type DeltaStepPayload,
  type DriveFileInfo,
  type EffortTier,
  type ErrorEventPayload,
  type EventRecord,
  type Jam,
  type JamId,
  type MessageEventPayload,
  type NotificationEventPayload,
  type PendingAsk,
  type PendingQueueItem,
  type SkillCatalogItem,
  type SkillCategory,
  type ThreadCompletionEventPayload,
  type ToolResultEventPayload,
  type WorkspaceFileEntry,
  type WorktreeRecord,
} from '../../shared/protocol';
import { bridge, useJamDelta, useJamEvents, type BridgeStatus, type StreamDelta, type StreamItem } from '../bridge';
import { formatAltShortcut, formatShortcut } from '../platform';
import type { BridgeTab } from './BridgePanel';
import { resolvePathAgainstBase, type GenUiHostAction } from './GenerativeUI';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconAlertCircle,
  IconArrowDown,
  IconBranch,
  IconBrandBadge,
  IconCheck,
  IconCheckSquare,
  IconChevDown,
  IconChevLeft,
  IconChevRight,
  IconChevUp,
  IconClock,
  IconClose,
  IconCloud,
  IconCopy,
  IconDiff,
  IconDrive,
  IconEdit,
  IconFile,
  IconFolder,
  IconImage,
  IconInfo,
  IconModel,
  IconPaperclip,
  IconPause,
  IconPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSend,
  IconShield,
  IconSparkles,
  IconStop,
  IconTerminal,
  IconUndo,
  IconUsers,
  LiveTimer,
} from './Icons';
import { Markdown } from './Markdown';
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

export interface ChatPaneProps {
  jam: Jam;
  captain?: CaptainMeta | null;
  crewList?: Jam[];
  events?: EventRecord[];
  delta?: StreamDelta;
  asks: PendingAsk[];
  worktree?: WorktreeRecord | null;
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus?: BridgeStatus;
  isCrewView?: boolean;
  workspaceBranch?: string | null;
  onBindWorkspace?: () => Promise<void> | void;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onBackToCaptain?: () => void;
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

const CAPTAIN_STARTER_PROMPTS = [
  '先看下仓库现状并拆单',
  '用 /plan 规划一个需求',
  '把团队规范写进 CREW.md',
];

interface WorkflowStarterChip {
  label: string;
  prompt: string;
  hint: string;
}

const CAPTAIN_POTETO_LAUNCHERS: WorkflowStarterChip[] = [
  {
    label: '先研判设计 (/how + /architect)',
    prompt: '/architect 先用 /how 摸清现状并给出接口与模块草图：',
    hint: '先梳理现状与模块边界，再下发船员实现',
  },
  {
    label: '影响面评估 (/blast-radius)',
    prompt: '/blast-radius 在改动前先评估影响面并实证：',
    hint: '跨文件改动前先排查波及范围与风险点',
  },
  {
    label: '多方案竞技 (/arena)',
    prompt: '/arena 对比多个方案并融合最优解：',
    hint: '并发探索多候选方案并择优整合',
  },
  {
    label: '双路代码审查 (/thermos)',
    prompt: '/thermos 派独立审查船员做双路安全与质量审查：',
    hint: '独立审查船员执行安全/Bug 与代码质量双路门禁',
  },
];

const CREW_QUICK_LAUNCHERS: WorkflowStarterChip[] = [
  {
    label: '/boost 深度多视角推进',
    prompt: '/boost ',
    hint: '使用反重力原生 /boost 增强规划与深度推理',
  },
  {
    label: '/swarm 并行拆解子任务',
    prompt: '/swarm ',
    hint: '在船员内使用反重力原生 /swarm 并发拆解子任务',
  },
  {
    label: '/tdd 先写复现单测再修复',
    prompt: '/tdd ',
    hint: '先编写本地复现单测再动手修复实现',
  },
];

const SESSION_QUICK_LAUNCHERS: WorkflowStarterChip[] = [
  {
    label: '/boost 深度增强',
    prompt: '/boost ',
    hint: '启用反重力 /boost 多视角规划与深度推理',
  },
  {
    label: '/plan 制定计划',
    prompt: '/plan ',
    hint: '先输出清晰的实施计划再动手修改',
  },
  {
    label: '/architect 架构设计',
    prompt: '/architect ',
    hint: '梳理现状边界并给出接口与模块设计',
  },
  {
    label: '/how 调研代码',
    prompt: '/how ',
    hint: '快速梳理代码现状、调用链与实现细节',
  },
];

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

const DEFAULT_SLASH_COMMANDS: AcpCommand[] = [
  { name: 'boost', description: '反重力深度增强模式（多视角规划与推进）' },
  { name: 'swarm', description: '反重力原生蜂群并行拆解子任务' },
  { name: 'plan', description: '先输出清晰的实施计划再动手修改' },
  { name: 'goal', description: '设定长期目标并持续自主推进' },
  { name: 'compact', description: '压缩当前会话上下文窗口' },
  { name: 'browser', description: '调用反重力浏览器工具完成网页操作与验证' },
  { name: 'teamwork', description: '反重力团队协同工作流' },
  { name: 'grill-me', description: '交互式追问对齐关键设计与边界决策' },
  { name: 'learn', description: '总结并沉淀当前经验到规范与记忆' },
  { name: 'schedule', description: '安排定时或周期性执行任务' },
];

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

const CREW_ROLE_META: Record<CrewRole, { label: string; title: string }> = {
  coder: { label: '编码', title: '编码船员（负责功能实现与单测）' },
  explorer: { label: '探索', title: '探索船员（负责调研取证与影响面评估）' },
  reviewer: { label: '审查', title: '独立审查船员（负责安全/质量/对抗审查门禁）' },
  architect: { label: '架构', title: '架构船员（负责接口契约与模块设计）' },
};

const CREW_EXECUTION_TARGET_META: Record<
  CrewExecutionTarget,
  { label: string; title: string; isCloud?: boolean }
> = {
  local: { label: '本机独立', title: '本机独立 ACP 进程执行' },
  lightweight: { label: '轻量省内存', title: '本机轻量模式（闲置自动休眠释放内存）' },
  remote_ssh: {
    label: '云端 SSH',
    title: '通过远程 SSH 节点执行（零本地 CPU/内存占用）',
    isCloud: true,
  },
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

function extractHoistedCrews(steps: TurnStepEntry[], crewList?: Jam[]): Jam[] {
  if (!crewList || crewList.length === 0 || steps.length === 0) return [];

  const byId = new Map<string, Jam>();
  const byCode = new Map<string, Jam>();
  for (const crew of crewList) {
    if (crew.id) byId.set(crew.id, crew);
    if (crew.code) byCode.set(crew.code.trim().toUpperCase(), crew);
  }

  const matched: Jam[] = [];
  const seen = new Set<JamId>();
  const addMatch = (jam?: Jam) => {
    if (!jam || seen.has(jam.id)) return;
    seen.add(jam.id);
    matched.push(jam);
  };
  const matchRef = (rawId?: unknown, rawCode?: unknown) => {
    if (typeof rawId === 'string' && rawId.trim()) {
      const hit = byId.get(rawId.trim());
      if (hit) addMatch(hit);
    }
    if (typeof rawCode === 'string' && rawCode.trim()) {
      const hit = byCode.get(rawCode.trim().toUpperCase());
      if (hit) addMatch(hit);
    }
  };

  for (const step of steps) {
    if (step.kind !== 'tool') continue;
    const toolLower = (step.toolName ?? '').toLowerCase();
    if (
      !toolLower.includes('dispatch_crew') &&
      !toolLower.includes('crew_dispatch') &&
      !toolLower.includes('message_crew')
    ) {
      continue;
    }

    if (step.args && typeof step.args === 'object') {
      const argsObj = step.args as Record<string, unknown>;
      matchRef(argsObj.crewId ?? argsObj.jamId, argsObj.crewCode ?? argsObj.code);
    }

    const rawOut = step.output?.trim();
    if (!rawOut) continue;

    let parsedOk = false;
    try {
      const parsed = JSON.parse(rawOut) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        parsedOk = true;
        if (Array.isArray(parsed.dispatched)) {
          for (const item of parsed.dispatched) {
            if (!item || typeof item !== 'object') continue;
            const rec = item as Record<string, unknown>;
            matchRef(rec.jamId ?? rec.crewId ?? rec.id, rec.code ?? rec.crewCode);
          }
        }
        matchRef(
          parsed.crewId ?? parsed.jamId ?? parsed.childJamId,
          parsed.crewCode ?? parsed.code,
        );
      }
    } catch {
      // Fall back to regex matching for formatted/wrapped output strings
    }

    if (!parsedOk) {
      const codeMatches = rawOut.match(/\bCREW-\d+\b/gi);
      if (codeMatches) {
        for (const c of codeMatches) {
          addMatch(byCode.get(c.toUpperCase()));
        }
      }
      const idMatches = rawOut.match(/\bjam_[a-z0-9]+\b/gi);
      if (idMatches) {
        for (const id of idMatches) {
          addMatch(byId.get(id));
        }
      }
    }
  }

  return matched;
}

/** Normalize UI EffortTier or raw value to real Antigravity ACP thought_level enum (`low | medium | high | xhigh`). */
function toAcpThoughtLevel(raw?: string | null): 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'low') return 'low';
  if (val === 'medium') return 'medium';
  if (val === 'high') return 'high';
  if (val === 'xhigh' || val === 'max') return 'xhigh';
  return undefined;
}

/** Normalize ACP thought_level (`xhigh` / `high` / `medium` / `low`) to UI `EffortTier`. */
function toEffortTier(raw?: string | null): EffortTier | undefined {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'low') return 'low';
  if (val === 'medium') return 'medium';
  if (val === 'high') return 'high';
  if (val === 'xhigh' || val === 'max') return 'max';
  return undefined;
}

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
  return Boolean(
    document.querySelector(
      '[role="dialog"], .modal-backdrop, .capy-modal-overlay, .cmd-palette-overlay, .sidebar-context-menu, .capy-header-menu',
    ),
  );
}

function getPermissionOptionMeta(opt: AskOption): {
  decision: 'approve' | 'deny';
  tone: 'allow-always' | 'allow' | 'deny';
  scopeHint?: string;
} {
  const k = (opt.kind || '').toLowerCase();
  const id = (opt.optionId || '').toLowerCase();
  const decision = inferAskOptionDecision(opt);
  if (decision === 'deny') {
    const isAlways = k.includes('always') || id.includes('always');
    return {
      decision: 'deny',
      tone: 'deny',
      scopeHint: isAlways ? '本次会话始终拒绝' : '仅本次拒绝',
    };
  }
  if (k.includes('always') || id.includes('always')) {
    return {
      decision: 'approve',
      tone: 'allow-always',
      scopeHint: '本次会话始终允许',
    };
  }
  return {
    decision: 'approve',
    tone: 'allow',
    scopeHint: '仅允许本次',
  };
}

const TOOL_LABELS: Record<string, string> = {
  read: 'Read',
  read_file: 'Read',
  view_file: 'Read',
  write: 'Write',
  write_file: 'Write',
  write_to_file: 'Write',
  edit: 'Edit',
  edit_file: 'Edit',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  apply_patch: 'Patch',
  bash: 'Run',
  run_command: 'Run',
  command_status: 'Command',
  send_command_input: 'Input',
  execute: 'Run',
  grep_search: 'Search',
  find_by_name: 'Find',
  list_dir: 'List',
  search_web: 'Search Web',
  dispatch_crew: '派发船员',
  crew_dispatch: '派发船员',
  task_create: '创建任务',
  task_update: '更新任务',
  drive_read: '读取 Drive',
  drive_write: '写入 Drive',
  ask_user: '向你确认',
};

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

function pathBasename(p?: string | null): string {
  if (!p) return '';
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

function normalizePathCompare(p?: string | null): string {
  return (p ?? '').trim().replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
}

function isCaptainDrivePath(pathStr?: string | null, driveDir?: string | null): boolean {
  const clean = (pathStr ?? '').trim();
  if (!clean) return true;
  if (driveDir && normalizePathCompare(clean) === normalizePathCompare(driveDir)) {
    return true;
  }
  if (/[\\/]drives[\\/]cap_[a-z0-9]+(?:[\\/]|$)/i.test(clean)) {
    return true;
  }
  const base = pathBasename(clean);
  return /^cap_[0-9a-z]{10,}$/i.test(base);
}

function toFileUri(rawPath: string): string {
  const slashPath = rawPath.replace(/\\/g, '/');
  if (/^file:\/\//i.test(slashPath)) return slashPath;
  return slashPath.startsWith('/') ? `file://${slashPath}` : `file:///${slashPath}`;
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

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyPlain(text));
  }
  return Promise.resolve(fallbackCopyPlain(text));
}

function fallbackCopyPlain(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function summarizeArgs(args: unknown, fallbackSummary?: string): string {
  if (fallbackSummary && fallbackSummary.trim()) {
    const clean = fallbackSummary.trim().replace(/\s+/g, ' ');
    return clean.length > 76 ? `${clean.slice(0, 76)}…` : clean;
  }
  if (!args) return '';
  if (typeof args === 'string') {
    const clean = args.trim().replace(/\s+/g, ' ');
    return clean.length > 76 ? `${clean.slice(0, 76)}…` : clean;
  }
  if (typeof args === 'object') {
    const obj = args as Record<string, unknown>;
    const candidate =
      obj.command ??
      obj.cmd ??
      obj.CommandLine ??
      obj.path ??
      obj.file_path ??
      obj.Path ??
      obj.TargetFile ??
      obj.file ??
      obj.pattern ??
      obj.query ??
      obj.Query ??
      obj.url ??
      obj.title ??
      obj.text;
    if (typeof candidate === 'string' && candidate.trim()) {
      const clean = candidate.trim().replace(/\s+/g, ' ');
      return clean.length > 76 ? `${clean.slice(0, 76)}…` : clean;
    }
    const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null);
    if (entries.length === 0) return '';
    const preview = entries
      .slice(0, 2)
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(' · ');
    return preview.length > 76 ? `${preview.slice(0, 76)}…` : preview;
  }
  return String(args).slice(0, 76);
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

function findSlashCommandAtStart(value: string): { query: string } | null {
  const match = /^\/([^\s]*)$/.exec(value);
  return match ? { query: match[1] ?? '' } : null;
}

type RunStageKey =
  | 'queued'
  | 'waiting_first_token'
  | 'thinking'
  | 'running_tool'
  | 'waiting_approval';

const RUN_STAGE_META: Record<
  RunStageKey,
  { label: string; badgeClass: string; defaultHint: string }
> = {
  queued: {
    label: '排队中',
    badgeClass: 'badge',
    defaultHint: '消息已提交，正在等待调度启动…',
  },
  waiting_first_token: {
    label: '等待首字',
    badgeClass: 'badge primary',
    defaultHint: '会话已启动，等待模型或远程节点返回首字…',
  },
  thinking: {
    label: '思考中',
    badgeClass: 'badge primary',
    defaultHint: '模型正在深度推理思考…',
  },
  running_tool: {
    label: '执行工具中',
    badgeClass: 'badge primary',
    defaultHint: '正在执行工具调用…',
  },
  waiting_approval: {
    label: '等待审批',
    badgeClass: 'badge warning',
    defaultHint: '等待你在下方确认权限或补充澄清…',
  },
};

function inferAskOptionDecision(opt: AskOption): 'approve' | 'deny' {
  const k = opt.kind.toLowerCase();
  const n = opt.name.toLowerCase();
  if (
    k.includes('reject') ||
    k.includes('deny') ||
    k.includes('cancel') ||
    n.includes('deny') ||
    n.includes('reject') ||
    n.includes('拒绝') ||
    n.includes('取消')
  ) {
    return 'deny';
  }
  return 'approve';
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

interface DiffLineEntry {
  kind: 'add' | 'del' | 'hunk' | 'ctx';
  text: string;
}

function buildDiffLinesFromPreview(preview: AskDiffPreview): DiffLineEntry[] {
  if (preview.diff && preview.diff.trim()) {
    return preview.diff.replace(/\r\n?/g, '\n').split('\n').map((line) => {
      if (line.startsWith('@@') || line.startsWith('+++') || line.startsWith('---')) {
        return { kind: 'hunk', text: line };
      }
      if (line.startsWith('+')) return { kind: 'add', text: line };
      if (line.startsWith('-')) return { kind: 'del', text: line };
      return { kind: 'ctx', text: line };
    });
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

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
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
        const uri = toFileUri(loc.path) + (loc.line ? `#L${loc.line}` : '');
        return (
          <a
            key={`${loc.path}-${loc.line ?? 0}-${idx}`}
            href={uri}
            className="md-file-link step-location-pill"
            title={`${loc.path}${loc.line ? `:${loc.line}` : ''}（点击打开或复制路径）`}
            onClick={(e) => {
              e.preventDefault();
              void bridge.openFileInHost(uri);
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
          const uri = att.path ? toFileUri(att.path) : undefined;
          return uri ? (
            <a
              key={key}
              href={uri}
              className="md-file-link msg-file-pill"
              title={`${rawPath}（点击打开或复制路径）`}
              onClick={(e) => {
                e.preventDefault();
                void bridge.openFileInHost(uri);
              }}
            >
              <IconFile size={11.5} />
              <span className="md-file-link-name">{att.name || pathBasename(rawPath)}</span>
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

const READ_TOOL_NAMES = new Set([
  'read',
  'read_file',
  'view_file',
  'grep_search',
  'find_by_name',
  'list_dir',
  'drive_read',
  'search_web',
]);

const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'write_to_file',
  'edit',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'drive_write',
]);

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
  const [outputFilter, setOutputFilter] = useState('');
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
  const outputLines = useMemo(() => (output ? output.replace(/\r\n?/g, '\n').split('\n') : []), [output]);
  const showOutputSearch = !thinkingText && Boolean(output) && (output!.length > 500 || outputLines.length > 12);

  const filteredOutputInfo = useMemo(() => {
    if (!output) return { text: '', matchCount: 0, totalLines: 0 };
    const q = outputFilter.trim().toLowerCase();
    if (!q) {
      return { text: fullText, matchCount: outputLines.length, totalLines: outputLines.length };
    }
    const matched = outputLines.filter((line) => line.toLowerCase().includes(q));
    return {
      text: matched.join('\n'),
      matchCount: matched.length,
      totalLines: outputLines.length,
    };
  }, [output, outputFilter, fullText, outputLines]);

  const activeText = outputFilter.trim() && !thinkingText ? filteredOutputInfo.text : fullText;
  const isLong = activeText.length > LONG_OUTPUT_PREVIEW_CHARS;
  const displayedText =
    isLong && !expandedFull && !outputFilter.trim()
      ? `${activeText.slice(0, LONG_OUTPUT_PREVIEW_CHARS)}…`
      : activeText;

  const handleCopy = () => {
    const payload =
      fullText || (diffLines ? diffLines.map((l) => l.text).join('\n') : JSON.stringify(args ?? '', null, 2));
    void copyTextToClipboard(payload).then((ok) => {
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
        {showOutputSearch && (
          <div className="capy-step-filter-box">
            <IconSearch size={11} />
            <input
              type="text"
              className="capy-step-filter-input"
              value={outputFilter}
              onChange={(e) => setOutputFilter(e.target.value)}
              placeholder="过滤输出关键词…"
            />
            {outputFilter.trim() && (
              <span className="capy-step-filter-count">
                {filteredOutputInfo.matchCount}/{filteredOutputInfo.totalLines}
              </span>
            )}
          </div>
        )}
        {isLong && !outputFilter.trim() && (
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
          {(expandedFull ? diffLines : diffLines.slice(0, 60)).map((line, idx) => (
            <div key={idx} className={`diff-line ${line.kind === 'ctx' ? '' : line.kind}`}>
              {line.text || ' '}
            </div>
          ))}
          {!expandedFull && diffLines.length > 60 && (
            <button
              type="button"
              className="step-diff-more"
              onClick={() => setExpandedFull(true)}
            >
              还有 {diffLines.length - 60} 行变更 · 点击展开全部
            </button>
          )}
        </div>
      )}

      {!thinkingText && output && !(diffLines && /^(?:diff --git|@@\s+-|\+\+\+\s+|---\s+)/m.test(output)) && (
        <div className={`step-output-block ${isError ? 'error' : ''} ${isTerminal ? 'terminal' : ''}`}>
          <div className="step-output-label">
            {isTerminal && <IconTerminal size={11} />}
            <span>{isError ? '错误输出' : isTerminal ? '终端输出' : '输出'}</span>
          </div>
          <pre className={`step-output-pre ${expandedFull || outputFilter.trim() ? 'expanded' : ''}`}>
            {displayedText || (outputFilter.trim() ? '（无匹配该关键词的输出行）' : '')}
          </pre>
        </div>
      )}
    </div>
  );
});

const CompactDiffPreview: React.FC<{ preview: AskDiffPreview }> = React.memo(({ preview }) => {
  const lines = useMemo(() => buildDiffLinesFromPreview(preview), [preview]);
  const [showAll, setShowAll] = useState(false);
  const visible = showAll ? lines : lines.slice(0, 40);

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
        {visible.map((line, i) => (
          <div key={i} className={`diff-line ${line.kind === 'ctx' ? '' : line.kind}`}>
            {line.text || ' '}
          </div>
        ))}
        {!showAll && lines.length > 40 && (
          <button
            type="button"
            className="step-diff-more"
            onClick={() => setShowAll(true)}
          >
            展开剩余 {lines.length - 40} 行 Diff
          </button>
        )}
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
  activeHint?: string;
  liveStage?: RunStageKey;
  liveStageLabel?: string;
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
  activeHint,
  liveStage,
  liveStageLabel,
  pendingQueueCount = 0,
  workspacePath,
  driveDir,
  onPreviewImage,
}) => {
  const [stepQuery, setStepQuery] = useState('');

  const stats = useMemo(() => {
    let readCount = 0;
    let writeCount = 0;
    let cmdCount = 0;
    let errorCount = 0;
    for (const s of steps) {
      if (s.status === 'error') errorCount++;
      if (s.kind !== 'tool') continue;
      const name = (s.toolName ?? '').toLowerCase();
      if (READ_TOOL_NAMES.has(name)) readCount++;
      else if (WRITE_TOOL_NAMES.has(name)) writeCount++;
      else if (TERMINAL_TOOL_NAMES.has(name)) cmdCount++;
    }
    return { readCount, writeCount, cmdCount, errorCount };
  }, [steps]);

  const filteredSteps = useMemo(() => {
    const q = stepQuery.trim().toLowerCase();
    if (!q) return steps;
    return steps.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        (s.toolName ?? '').toLowerCase().includes(q) ||
        s.paramSummary.toLowerCase().includes(q) ||
        (s.thinkingText ?? '').toLowerCase().includes(q) ||
        (s.output ?? '').toLowerCase().includes(q),
    );
  }, [steps, stepQuery]);

  const durLabel = formatDurationMs(durationMs);
  const canExpand = steps.length > 0;
  const showSearch = steps.length >= 4 || steps.some((s) => (s.output?.length ?? 0) > 400);

  if (!isLive && steps.length === 0 && !durLabel && !isAborted) {
    return null;
  }

  return (
    <div className="turn-steps-wrap capy-exec-capsule">
      <div className="capy-exec-capsule-bar">
        <button
          type="button"
          className={`capy-exec-capsule-row ${isOpen ? 'open' : ''} ${isLive ? 'live' : ''} ${
            stats.errorCount > 0 ? 'has-error' : ''
          }`}
          disabled={!canExpand}
          onClick={() => canExpand && onToggleOpen()}
          title={canExpand ? (isOpen ? '收起执行过程' : '展开查看执行步骤与思考过程') : undefined}
        >
          <span className="capy-exec-status-icon" aria-hidden="true">
            {isLive ? (
              <DotMatrix3x3 small />
            ) : stats.errorCount > 0 ? (
              <span className="turn-error-dot">✕</span>
            ) : isAborted ? (
              <span className="capy-exec-warn-dot" />
            ) : (
              <IconCheck size={11.5} />
            )}
          </span>

          <span
            className="capy-exec-label"
            data-run-stage={isLive ? liveStage : undefined}
            style={
              isLive && liveStage === 'waiting_approval'
                ? { color: 'var(--warning)' }
                : undefined
            }
          >
            {isLive
              ? liveStageLabel || '执行中'
              : isAborted
                ? '已中止'
                : stats.errorCount > 0
                  ? '部分失败'
                  : '执行过程'}
          </span>

          <span className="capy-exec-capsule-stats">
            {steps.length > 0 && <span className="capy-exec-stat">{steps.length} 步</span>}
            {stats.readCount > 0 && <span className="capy-exec-stat">读 {stats.readCount}</span>}
            {stats.writeCount > 0 && <span className="capy-exec-stat">改 {stats.writeCount}</span>}
            {stats.cmdCount > 0 && <span className="capy-exec-stat">命令 {stats.cmdCount}</span>}
            {stats.errorCount > 0 && (
              <span className="capy-exec-stat danger">{stats.errorCount} 失败</span>
            )}
            {isLive && pendingQueueCount > 0 && (
              <span className="capy-exec-stat">{pendingQueueCount} 条排队中</span>
            )}
            {isLive && startedAt ? (
              <span className="capy-exec-stat is-dur">
                <LiveTimer startedAt={startedAt} />
              </span>
            ) : durLabel ? (
              <span className="capy-exec-stat is-dur">{durLabel}</span>
            ) : null}
          </span>

          {isLive && !isOpen && activeHint && (
            <span className="capy-exec-live-hint mask-fade-r">{activeHint}</span>
          )}

          {canExpand && (
            <span className="capy-exec-chev">
              {isOpen ? <IconChevDown size={12} /> : <IconChevRight size={12} />}
            </span>
          )}
        </button>

        {isAborted && <span className="capy-aborted-badge">已中止</span>}
      </div>

      {isOpen && steps.length > 0 && (
        <div className="capy-exec-body">
          {showSearch && (
            <div className="capy-exec-search-row">
              <IconSearch size={12} />
              <input
                type="text"
                className="capy-exec-search-input"
                value={stepQuery}
                onChange={(e) => setStepQuery(e.target.value)}
                placeholder="筛选步骤名称、目标路径或输出内容…"
              />
              {stepQuery.trim() && (
                <button
                  type="button"
                  className="step-mini-btn"
                  onClick={() => setStepQuery('')}
                >
                  清空 ({filteredSteps.length}/{steps.length})
                </button>
              )}
            </div>
          )}

          <div className="capy-step-stream history">
            {filteredSteps.length === 0 ? (
              <div className="capy-step-empty">没有匹配「{stepQuery}」的步骤</div>
            ) : (
              filteredSteps.map((step) => {
                const open = Boolean(expandedSteps[step.key]);
                const expandable = Boolean(
                  step.thinkingText || step.args || step.output || step.locations?.length,
                );
                const stepDur = formatDurationMs(step.durationMs);
                const isThink = step.kind === 'thinking';
                const isRunning = step.status === 'running';
                return (
                  <div key={step.key} className="capy-step-entry">
                    <div
                      className={`capy-step-row ${expandable ? 'clickable' : 'static'} ${open ? 'open' : ''}`}
                      onClick={() => expandable && onToggleStep(step.key)}
                    >
                      <span className={`capy-step-title ${isRunning ? 'is-active' : ''}`}>
                        {isThink
                          ? isRunning
                            ? '思考中'
                            : stepDur
                              ? `思考 ${stepDur}`
                              : '已思考'
                          : step.title}
                      </span>
                      {!isThink && step.paramSummary && (
                        <span className="capy-step-target" title={step.paramSummary}>
                          {step.paramSummary}
                        </span>
                      )}
                      {!isThink && stepDur && (
                        <span className="capy-step-dur">{stepDur}</span>
                      )}
                      {isRunning && !isThink && (
                        <span className="capy-step-running">运行中</span>
                      )}
                      {step.status === 'error' && (
                        <span className="capy-step-err">失败</span>
                      )}
                      {step.status === 'aborted' && (
                        <span className="capy-step-aborted">已中止</span>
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
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
});

const AssistantTurnGroupRow: React.FC<{
  jamId: JamId;
  jamCode?: string;
  group: Extract<TranscriptItem, { kind: 'assistant_turn' }>;
  isLastTurn: boolean;
  defaultStepsOpen?: boolean;
  toolResultsByCallId: Map<string, ToolResultWithLocations>;
  modelDisplayById: Map<string, string>;
  crewList?: Jam[];
  canRegenerate?: boolean;
  canExcerptToNotes?: boolean;
  workspacePath?: string;
  driveDir?: string;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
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
    isLastTurn,
    defaultStepsOpen = false,
    toolResultsByCallId,
    modelDisplayById,
    crewList,
    canRegenerate = true,
    canExcerptToNotes = false,
    workspacePath,
    driveDir,
    onSelectCrew,
    onGenUiAction,
    onPreviewImage,
    onQuoteReply,
    onRegenerateTurn,
    onExcerptToNotes,
  }) => {
  const firstEv = group.events[0];
  const anchorId = `ev-${jamId}-${firstEv.seq}`;
  const groupKey = `${anchorId}:turn-steps`;
  const [groupOpen, setGroupOpen] = useState<boolean>(defaultStepsOpen);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const onToggleStep = useCallback((key: string) => {
    setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);
  const [copiedReply, setCopiedReply] = useState(false);
  const [excerptState, setExcerptState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const copyTimerRef = useRef<number | null>(null);
  const excerptTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (excerptTimerRef.current !== null) window.clearTimeout(excerptTimerRef.current);
    };
  }, []);

  const computed = useMemo(() => {
    const steps: TurnStepEntry[] = [];
    const textSegments: string[] = [];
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
      if (typeof p.model === 'string' && p.model) {
        modelId = p.model;
      } else if (p.model && typeof p.model === 'object' && p.model.modelId) {
        modelId = p.model.modelId;
      }

      let thinkIdx = 0;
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
            paramSummary: summarizeArgs(undefined, cleanThink.split('\n')[0]),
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
            title: TOOL_LABELS[block.toolName] || block.toolName || '工具调用',
            paramSummary: summarizeArgs(block.args, block.summary),
            durationMs: res?.durationMs ?? block.durationMs,
            args: block.args,
            output: outputStr,
            locations: mergedLocs,
            isError: stepStatus === 'error',
          });
        } else if (block.type === 'text') {
          if (block.text && block.text.trim()) textSegments.push(block.text);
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
    let isSilentHousekeeping =
      hasSilentFlag ||
      (isAutoWakeTurn && rawReplyText.startsWith('[SILENT]')) ||
      /^\[SILENT\](?:\s|$)/.test(rawReplyText);
    if (
      strippedReply.length > 220 ||
      /(?:^|\n)#{1,4}\s|(?:^|\n)[-*]\s|```/.test(strippedReply)
    ) {
      isSilentHousekeeping = false;
    }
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
  } = computed;

  const hoistedCrews = useMemo(
    () => (onSelectCrew ? extractHoistedCrews(steps, crewList) : []),
    [crewList, onSelectCrew, steps],
  );

  const renderHoistedCrewChips = () => {
    if (hoistedCrews.length === 0 || !onSelectCrew) return null;
    return (
      <div className="capy-hoisted-crew-list">
        {hoistedCrews.map((crew) => {
          const isWorkingCrew = crew.status === 'working';
          const dotTone =
            crew.status === 'done'
              ? 'success'
              : crew.status === 'error'
                ? 'danger'
                : crew.status === 'waiting'
                  ? 'warning'
                  : '';
          const stateText =
            crew.status === 'working'
              ? '运行中'
              : crew.status === 'waiting'
                ? '待确认'
                : crew.status === 'done'
                  ? '已完成'
                  : crew.status === 'error'
                    ? '失败'
                    : crew.status === 'archived'
                      ? '已归档'
                      : '已就绪';
          return (
            <button
              key={crew.id}
              type="button"
              className={`capy-hoisted-crew-chip is-${crew.status}`}
              onClick={() => onSelectCrew(crew.id, false)}
              title={`点击在右侧分屏打开 ${crew.code} 对话`}
            >
              {isWorkingCrew ? (
                <DotMatrix3x3 small />
              ) : (
                <span className={`crew-line-dot ${dotTone}`} aria-hidden="true" />
              )}
              <span className="crew-line-code">{crew.code}</span>
              <span className="capy-hoisted-crew-title">{crew.title || '船员任务'}</span>
              <span className="capy-hoisted-crew-action">
                {stateText} · 查看会话 ›
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  if (isSilentHousekeeping) {
    const canExpandQuiet = steps.length > 0 || Boolean(replyText);
    const quietPreview = replyText ? stripMarkdownForPreview(replyText, 56) : '';
    const quietSummary =
      steps.length > 0
        ? `${steps.length} 项操作${durLabel ? ` · 耗时 ${durLabel}` : ''}`
        : `后台同步${durLabel ? ` · ${durLabel}` : ''}`;

    return (
      <div id={anchorId} className={`agent-turn is-quiet-ops ${isLastTurn ? 'last-turn' : ''}`}>
        <div className="turn-steps-wrap is-quiet-ops">
          <button
            type="button"
            className={`turn-duration-trigger is-quiet-ops ${groupOpen ? 'open' : ''}`}
            disabled={!canExpandQuiet}
            onClick={() => canExpandQuiet && setGroupOpen((v) => !v)}
            title={canExpandQuiet ? '点击展开或收起后台操作详情' : undefined}
          >
            <span>{quietSummary}</span>
            {errorStepCount > 0 && (
              <span className="turn-duration-error">
                ，{errorStepCount} 项失败
                <span className="turn-error-dot" aria-hidden="true">✕</span>
              </span>
            )}
            {quietPreview && !groupOpen && (
              <span className="capy-quiet-ops-note">· {quietPreview}</span>
            )}
            {canExpandQuiet && (
              groupOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />
            )}
          </button>
          {isAbortedTurn && <span className="capy-aborted-badge">已中止</span>}

          {groupOpen && replyText && (
            <div className="capy-quiet-ops-note">{replyText}</div>
          )}
          {groupOpen && steps.length > 0 && (
            <div className="capy-step-stream history">
              {steps.map((step) => {
                const open = Boolean(expandedSteps[step.key]);
                const expandable = Boolean(
                  step.thinkingText || step.args || step.output || step.locations?.length,
                );
                return (
                  <div key={step.key} className="capy-step-entry">
                    <div
                      className={`capy-step-row ${expandable ? 'clickable' : 'static'} ${open ? 'open' : ''}`}
                      onClick={() => expandable && onToggleStep(step.key)}
                    >
                      <span className="capy-step-title">{step.title}</span>
                      {step.paramSummary && (
                        <span className="capy-step-target">{step.paramSummary}</span>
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
              })}
            </div>
          )}
        </div>

        {renderHoistedCrewChips()}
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

  return (
    <div id={anchorId} className={`agent-turn ${isLastTurn ? 'last-turn' : ''}`}>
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

      {renderHoistedCrewChips()}

      {replyText && (
        <Markdown
          text={replyText}
          onGenUiAction={onGenUiAction}
          onPreviewImage={onPreviewImage}
          workspacePath={workspacePath}
          driveDir={driveDir}
          stateScopeKey={`${jamId}:${anchorId}`}
          headingIdPrefix={anchorId}
        />
      )}

      {(modelLabel || hasUsage || replyText || isAbortedTurn) && (
        <div className="turn-meta-foot">
          {modelLabel && <span>{modelLabel}</span>}
          {hasUsage && (
            <span>
              输入 {formatTokens(totalIn)} / 输出 {formatTokens(totalOut)}
            </span>
          )}
          {isAbortedTurn && !replyText && (
            <span className="capy-aborted-badge">本轮已中止</span>
          )}
          <div className="turn-foot-actions">
            {replyText && onQuoteReply && (
              <button
                type="button"
                className="turn-foot-btn"
                title="引用此回复到输入框"
                onClick={() => onQuoteReply(replyText)}
              >
                <span>引用</span>
              </button>
            )}
            {group.lastUserPrompt && onRegenerateTurn && (
              <button
                type="button"
                className="turn-foot-btn"
                disabled={!canRegenerate}
                title="使用同一条用户指令重新生成本轮"
                onClick={() => onRegenerateTurn(group.lastUserPrompt!)}
              >
                <IconRefresh size={11} />
                <span>重新生成</span>
              </button>
            )}
            {replyText && canExcerptToNotes && onExcerptToNotes && (
              <button
                type="button"
                className={`turn-foot-btn ${excerptState === 'saved' ? 'copied' : ''}`}
                disabled={excerptState === 'saving'}
                title="追加摘录到船长 Drive 的 NOTES.md"
                onClick={() => {
                  setExcerptState('saving');
                  void onExcerptToNotes(replyText).then((ok) => {
                    setExcerptState(ok ? 'saved' : 'error');
                    if (excerptTimerRef.current !== null) {
                      window.clearTimeout(excerptTimerRef.current);
                    }
                    excerptTimerRef.current = window.setTimeout(() => {
                      setExcerptState('idle');
                      excerptTimerRef.current = null;
                    }, 1800);
                  });
                }}
              >
                <span>
                  {excerptState === 'saving'
                    ? '摘录中…'
                    : excerptState === 'saved'
                      ? '✓ 已存 NOTES'
                      : excerptState === 'error'
                        ? '摘录失败'
                        : '摘录到 NOTES'}
                </span>
              </button>
            )}
            {replyText && (
              <button
                type="button"
                className="turn-foot-btn"
                title="导出本条回复为 Markdown 文件"
                onClick={handleExportTurnMarkdown}
              >
                <span>导出 MD</span>
              </button>
            )}
            {replyText && (
              <button
                type="button"
                className={`turn-copy-btn ${copiedReply ? 'copied' : ''}`}
                title="复制回复内容"
                onClick={() => {
                  void copyTextToClipboard(replyText).then((ok) => {
                    if (!ok) return;
                    setCopiedReply(true);
                    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
                    copyTimerRef.current = window.setTimeout(() => {
                      setCopiedReply(false);
                      copyTimerRef.current = null;
                    }, 1600);
                  });
                }}
              >
                {copiedReply ? (
                  <span>✓ 已复制</span>
                ) : (
                  <>
                    <IconCopy size={11.5} />
                    <span>复制</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

const CrewCompletionCard: React.FC<{
  anchorId: string;
  payload: Partial<ThreadCompletionEventPayload>;
  workspacePath?: string;
  driveDir?: string;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  anchorId,
  payload,
  workspacePath,
  driveDir,
  onSelectCrew,
  onGenUiAction,
  onPreviewImage,
}) => {
  const [expanded, setExpanded] = useState(false);
  const crewId = payload.crewJamId || payload.childJamId || '';
  const code = payload.crewCode || payload.threadCode || 'CREW';
  const outcome = payload.outcome || 'completed';
  const outcomeLabel =
    outcome === 'completed'
      ? '已完成'
      : outcome === 'aborted'
        ? '已中止'
        : outcome === 'canceled'
          ? '已取消'
          : '失败';
  const outcomeTone =
    outcome === 'completed'
      ? 'success'
      : outcome === 'aborted' || outcome === 'canceled'
        ? 'muted'
        : 'danger';
  const prs = Array.isArray(payload.pullRequests) ? payload.pullRequests : [];
  const filesChanged =
    payload.diffFilesCount ??
    prs.reduce((sum, pr) => sum + (pr.filesChanged ?? 0), 0);
  const titleText = (payload.title ?? '').trim();
  const summaryText = (payload.summary ?? '').trim();
  const previewText = stripMarkdownForPreview(summaryText, 360);
  const hasDistinctSummary =
    Boolean(previewText) && previewText !== titleText && summaryText !== titleText;
  const isLongSummary =
    Boolean(summaryText) &&
    (summaryText.includes('\n') ||
      summaryText.length > 100 ||
      previewText !== summaryText);

  return (
    <div id={anchorId} className="crew-completion-line">
      <div
        className="crew-completion-row"
        onClick={() => {
          if (crewId && onSelectCrew) {
            onSelectCrew(crewId, false);
          } else if (isLongSummary) {
            setExpanded((v) => !v);
          }
        }}
        role={crewId && onSelectCrew ? 'button' : undefined}
        tabIndex={crewId && onSelectCrew ? 0 : undefined}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && crewId && onSelectCrew) {
            onSelectCrew(crewId, false);
          }
        }}
      >
        <span className={`crew-line-dot ${outcomeTone}`} aria-hidden="true" />
        <span className="crew-line-code">{code}</span>
        <span className={`crew-line-state ${outcomeTone}`}>{outcomeLabel}</span>
        <span className="crew-line-text mask-fade-r">
          {titleText ? `· ${titleText}` : previewText || '船员任务回报'}
        </span>
        {filesChanged > 0 && (
          <span className="crew-line-meta">{filesChanged} 文件</span>
        )}
        <div className="crew-line-actions" onClick={(e) => e.stopPropagation()}>
          {crewId && onSelectCrew && (
            <>
              <button
                type="button"
                className="crew-line-link"
                onClick={() => onSelectCrew(crewId, false)}
              >
                查看会话 ›
              </button>
              {filesChanged > 0 && (
                <button
                  type="button"
                  className="crew-line-link"
                  onClick={() => onSelectCrew(crewId, true)}
                >
                  Diff
                </button>
              )}
            </>
          )}
          {isLongSummary && (
            <button
              type="button"
              className="icon-btn sm"
              title={expanded ? '收起摘要' : '展开完整摘要'}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <IconChevDown size={11} /> : <IconChevRight size={11} />}
            </button>
          )}
        </div>
      </div>

      {!expanded && hasDistinctSummary && (
        <div
          className="crew-completion-preview"
          onClick={() => {
            if (crewId && onSelectCrew) {
              onSelectCrew(crewId, false);
            } else if (isLongSummary) {
              setExpanded(true);
            }
          }}
        >
          {previewText}
        </div>
      )}

      {expanded && summaryText && (
        <div className="crew-completion-expanded">
          <Markdown
            text={summaryText}
            workspacePath={workspacePath}
            driveDir={driveDir}
            onGenUiAction={onGenUiAction}
            onPreviewImage={onPreviewImage}
            stateScopeKey={`${anchorId}:completion`}
          />
        </div>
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
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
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
    onSelectCrew,
    onOpenSettings,
    onGenUiAction,
    onPreviewImage,
  }) => {
    const anchorId = `ev-${jamId}-${event.seq}`;

    if (event.type === 'message') {
      const p = event.payload as Partial<MessageEventPayload> | undefined;
      if (!p) return null;
      const actor = p.actor;
      if (actor?.type === 'user') {
        return (
          <div id={anchorId} className="user-row">
            {p.text && <div className="user-capsule">{p.text}</div>}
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

      return (
        <div id={anchorId} className="agent-turn">
          <div className="agent-rel-head">
            <span>↳ {senderLabel}</span>
          </div>
          {p.text && (
            <Markdown
              text={p.text}
              workspacePath={workspacePath}
              driveDir={driveDir}
              onGenUiAction={onGenUiAction}
              onPreviewImage={onPreviewImage}
              stateScopeKey={anchorId}
            />
          )}
          <MessageAttachmentsRow attachments={p.attachments} onPreviewImage={onPreviewImage} />
        </div>
      );
    }

    if (event.type === 'thread_completion') {
      const p = event.payload as Partial<ThreadCompletionEventPayload> | undefined;
      if (!p) return null;
      return (
        <CrewCompletionCard
          anchorId={anchorId}
          payload={p}
          workspacePath={workspacePath}
          driveDir={driveDir}
          onSelectCrew={onSelectCrew}
          onGenUiAction={onGenUiAction}
          onPreviewImage={onPreviewImage}
        />
      );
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
        <div id={anchorId} className="error-card">
          <div className="error-card-top">
            <div className="error-card-head">
              <IconAlertCircle size={14} />
              <span className="error-card-code">{p?.code || '执行出错'}</span>
            </div>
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
          </div>
          <div className="error-card-msg">{p?.message || '未知错误'}</div>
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
  crewList?: Jam[];
  isOpen: boolean;
  onToggleOpen: () => void;
  hasSelfLiveAsk?: boolean;
  pendingQueueCount?: number;
  fallbackStartedAt?: string | null;
  workspacePath?: string;
  driveDir?: string;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onGenUiAction?: (action: GenUiHostAction) => void;
  onPreviewImage?: (src: string, alt?: string) => void;
}> = React.memo(({
  jam,
  delta,
  crewList,
  isOpen,
  onToggleOpen,
  hasSelfLiveAsk = false,
  pendingQueueCount = 0,
  fallbackStartedAt,
  workspacePath,
  driveDir,
  onSelectCrew,
  onGenUiAction,
  onPreviewImage,
}) => {
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const onToggleStep = useCallback((key: string) => {
    setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const items: StreamItem[] = useMemo(() => {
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

  const { steps, liveProse, activeHint, hasActiveTool, hasTailThinking } = useMemo(() => {
    const outSteps: TurnStepEntry[] = [];
    const proseSegments: string[] = [];
    let currentHint = '';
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
          paramSummary: summarizeArgs(undefined, cleanThink.split('\n')[0]),
          thinkingText: cleanThink,
        });
        if (isTail) {
          tailThinkingFlag = true;
          currentHint = '深度思考中…';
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
            paramSummary: summarizeArgs(step.parameters, step.summary),
            durationMs: step.durationMs,
            args: step.parameters,
            output: step.output,
            locations: step.locations,
            isError: isErr,
          });
          if (isActive && isTail) {
            tailThinkingFlag = true;
            currentHint = '深度思考中…';
          }
        } else {
          const label =
            TOOL_LABELS[step.toolName ?? ''] ||
            step.toolName ||
            TOOL_LABELS[step.stepType] ||
            step.stepType ||
            '工具调用';
          const paramSummary = summarizeArgs(step.parameters, step.summary);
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
            currentHint = paramSummary ? `${label} · ${paramSummary}` : label;
          }
        }
      } else if (item.kind === 'text') {
        if (item.text) proseSegments.push(item.text);
      }
    }

    if (!currentHint && delta?.tool && outSteps.length === 0) {
      activeToolFlag = true;
      currentHint = delta.tool.trim();
    }

    return {
      steps: outSteps,
      liveProse: proseSegments.join('\n\n'),
      activeHint: currentHint,
      hasActiveTool: activeToolFlag,
      hasTailThinking: tailThinkingFlag,
    };
  }, [items, jam.id, delta?.tool]);

  const hoistedCrews = useMemo(
    () => (onSelectCrew ? extractHoistedCrews(steps, crewList) : []),
    [crewList, onSelectCrew, steps],
  );

  const liveStage: RunStageKey = hasSelfLiveAsk || jam.status === 'waiting'
    ? 'waiting_approval'
    : hasActiveTool
      ? 'running_tool'
      : hasTailThinking || (Boolean(delta?.thinking?.trim()) && !liveProse.trim())
        ? 'thinking'
        : !liveProse.trim() && steps.length === 0 && !delta?.tool?.trim()
          ? 'waiting_first_token'
          : 'thinking';
  const liveStageLabel =
    liveStage === 'thinking' && liveProse.trim() && !hasTailThinking
      ? '输出回复中'
      : RUN_STAGE_META[liveStage].label;
  const resolvedHint =
    liveStage === 'waiting_approval'
      ? RUN_STAGE_META.waiting_approval.defaultHint
      : activeHint ||
        (liveProse.trim() ? '正在流式输出回复…' : RUN_STAGE_META[liveStage].defaultHint);

  const startedAt = jam.activeRunStartedAt || fallbackStartedAt || jam.updatedAt;
  const scopeId = delta?.runId ? `live:${jam.id}:${delta.runId}` : `live:${jam.id}`;

  return (
    <div className="agent-turn live-turn msg-enter">
      <ExecutionStepsSummary
        steps={steps}
        isLive={true}
        isOpen={isOpen}
        onToggleOpen={onToggleOpen}
        expandedSteps={expandedSteps}
        onToggleStep={onToggleStep}
        startedAt={startedAt}
        activeHint={resolvedHint}
        liveStage={liveStage}
        liveStageLabel={liveStageLabel}
        pendingQueueCount={pendingQueueCount}
        workspacePath={workspacePath}
        driveDir={driveDir}
        onPreviewImage={onPreviewImage}
      />

      {hoistedCrews.length > 0 && onSelectCrew && (
        <div className="capy-hoisted-crew-list">
          {hoistedCrews.map((crew) => (
            <button
              key={crew.id}
              type="button"
              className={`capy-hoisted-crew-chip is-${crew.status}`}
              onClick={() => onSelectCrew(crew.id, false)}
            >
              {crew.status === 'working' ? (
                <DotMatrix3x3 small />
              ) : (
                <span className="crew-line-dot" aria-hidden="true" />
              )}
              <span className="crew-line-code">{crew.code}</span>
              <span className="capy-hoisted-crew-title">{crew.title || '船员任务'}</span>
              <span className="capy-hoisted-crew-action">查看会话 ›</span>
            </button>
          ))}
        </div>
      )}

      {liveProse.trim() && (
        <div className="live-stream-text">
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
  settings,
  models,
  bridgeStatus: _bridgeStatus,
  isCrewView = false,
  workspaceBranch = null,
  onBindWorkspace,
  onSelectCrew,
  onBackToCaptain,
  onOpenBridge,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect: _onReconnect,
  onGenUiAction,
  onPreviewImage,
}) => {
  const subscribedEvents = useJamEvents(eventsProp === undefined ? jam.id : null);
  const events = eventsProp ?? subscribedEvents;
  const subscribedDelta = useJamDelta(jam.id);
  const activeDelta = delta ?? subscribedDelta;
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
  const [hasMoreOlder, setHasMoreOlder] = useState<boolean>(() => bridge.hasMoreEvents(jam.id));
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
  const [isCompacting, setIsCompacting] = useState(false);
  const [bindingWorkspace, setBindingWorkspace] = useState(false);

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
  const [isDragOver, setIsDragOver] = useState(false);
  const [liveCapsuleOpen, setLiveCapsuleOpen] = useState(false);
  const [fallbackLightbox, setFallbackLightbox] = useState<{ src: string; alt?: string } | null>(null);
  const [pendingGenUiAction, setPendingGenUiAction] = useState<{
    text: string;
    label?: string;
  } | null>(null);

  // Refs
  const paneRootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const virtualTranscriptRef = useRef<VirtualTranscriptHandle>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const isProgrammaticScrollRef = useRef(false);
  const smoothScrollTimerRef = useRef<number | null>(null);
  const runStartFallbackRef = useRef<Record<string, string>>({});
  const prevJamStatusRef = useRef<Record<string, string>>({});

  const popoverContainerRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const mentionItemRefs = useRef<Record<number, HTMLDivElement | null>>({});
  const minimapCacheRef = useRef(createMinimapIndexCache());
  const minimapEntriesRef = useRef<MinimapEntry[]>([]);
  const minimapSpyRafRef = useRef<number | null>(null);

  const handlePreviewImage = useCallback(
    (src: string, alt?: string) => {
      if (onPreviewImage) {
        onPreviewImage(src, alt);
        return;
      }
      setFallbackLightbox({ src, alt });
    },
    [onPreviewImage],
  );

  useEffect(() => {
    if (!fallbackLightbox) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setFallbackLightbox(null);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [fallbackLightbox]);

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

  // Subscribe pagination hasMore state
  useEffect(() => {
    setHasMoreOlder(bridge.hasMoreEvents(jam.id));
    return bridge.subscribe(() => {
      const st = bridge.getState();
      setHasMoreOlder(Boolean(st.eventsHasMore[jam.id]));
    });
  }, [jam.id]);

  // Reset per-jam transient UI state on switch
  useEffect(() => {
    setLiveCapsuleOpen(false);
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
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = 'auto') => {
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

    if (minimapSpyRafRef.current !== null) return;
    minimapSpyRafRef.current = window.requestAnimationFrame(() => {
      minimapSpyRafRef.current = null;
      const cur = scrollRef.current;
      const entries = minimapEntriesRef.current;
      if (!cur || entries.length < 2) return;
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
      const res = await bridge.loadOlderEvents(jam.id, 300);
      setHasMoreOlder(res.hasMore);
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

  // Auto-resize textarea
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!draft || (draft.length <= 14 && !draft.includes('\n'))) {
      if (el.style.height !== '24px') {
        el.style.height = '24px';
      }
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [draft]);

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
    activeDelta?.streamItems?.length,
    activeDelta?.text,
    activeDelta?.thinking,
    activeDelta?.tool,
    scrollToBottom,
  ]);

  // Native file drop listener via bridge.onFileDrop
  const addAttachmentsFromPaths = useCallback(
    async (paths: string[], targetJamId: JamId = jam.id) => {
      for (const rawPath of paths) {
        const trimmed = rawPath.trim();
        if (!trimmed) continue;
        try {
          const preview = await bridge.readFilePreview(trimmed, 256 * 1024);
          const att: ChatAttachment = {
            id: `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            kind: preview.isImage ? 'image' : 'file',
            name: preview.name || pathBasename(trimmed),
            path: preview.path || trimmed,
            mimeType: preview.mimeType,
            data: preview.isImage ? preview.data : preview.text,
            size: preview.size,
          };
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
    return bridge.onFileDrop((ev) => {
      if (ev.paths.length === 0) return;
      const root = paneRootRef.current;
      const hasCoords = typeof ev.x === 'number' && typeof ev.y === 'number';
      if (hasCoords) {
        const target = document.elementFromPoint(ev.x!, ev.y!);
        if (!root || !target || !root.contains(target)) return;
      } else {
        const isFocusedHere = Boolean(root && root.contains(document.activeElement));
        const crewFocusedElsewhere = Boolean(
          document.querySelector('[data-jam-role="crew"] textarea:focus'),
        );
        if (!isFocusedHere && !(!isCrewView && !crewFocusedElsewhere)) {
          return;
        }
      }
      void addAttachmentsFromPaths(ev.paths);
    });
  }, [addAttachmentsFromPaths, isCrewView]);

  // Close popovers on outside click
  const anyPopoverOpen =
    modelPopoverOpen || attachMenuOpen || crewCapsuleOpen || slashOpen || mentionOpen;

  useEffect(() => {
    if (!anyPopoverOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverContainerRef.current && !popoverContainerRef.current.contains(target)) {
        setModelPopoverOpen(false);
        setModelQuery('');
        setAttachMenuOpen(false);
        setAttachFilePickerMode(false);
        setCrewCapsuleOpen(false);
        setSlashOpen(false);
        setMentionOpen(false);
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [anyPopoverOpen]);

  // Role flags: standalone Session vs Captain main vs Crew
  const isSessionView = jam.role === 'session' || !captain;
  const isCaptainMainView = !isSessionView && !isCrewView;
  const allowNativeSwarm = isCrewView || isSessionView;
  const captainTasks = useCaptainTasks(!isSessionView ? captain?.jamId : null);

  // Effective workspace path & Drive detection (never leak internal cap_01M8... IDs)
  const effectiveWorkspacePath = jam.workspacePath || captain?.defaultWorkspacePath || '';
  const isUsingDriveOnly = isSessionView
    ? !effectiveWorkspacePath.trim()
    : isCaptainDrivePath(effectiveWorkspacePath, captain?.driveDir);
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

  const { family: activeFamily, effort: parsedEffort } = useMemo(
    () => splitModelId(effectiveModelId, modelCatalog.families),
    [effectiveModelId, modelCatalog.families],
  );

  const isActiveCustomModel = Boolean(activeFamily.isCustom || isCustomModelId(effectiveModelId));
  const customModelSupportsThinking = isActiveCustomModel
    ? Boolean(activeFamily.supportsThinking)
    : true;

  const supportedEfforts = useMemo(() => getSupportedEfforts(activeFamily), [activeFamily]);
  const hasDynamicThoughtOptions = Boolean(
    !isActiveCustomModel && activeFamily.thoughtOptions && activeFamily.thoughtOptions.length > 1,
  );
  const canAdjustEffort = isActiveCustomModel
    ? customModelSupportsThinking && supportedEfforts.length > 1
    : hasDynamicThoughtOptions || supportedEfforts.length > 1;

  const currentThoughtValue =
    localThoughtOverride ??
    toAcpThoughtLevel(jam.acpThoughtLevel) ??
    toAcpThoughtLevel(modelCatalog.currentThoughtValue) ??
    toAcpThoughtLevel(parsedEffort) ??
    'high';

  const activeEffortTier: EffortTier = useMemo(() => {
    return toEffortTier(currentThoughtValue) ?? parsedEffort;
  }, [currentThoughtValue, parsedEffort]);

  const currentModeValue =
    (jam.acpMode?.trim() ? jam.acpMode : undefined) ??
    modelCatalog.currentModeValue ??
    settings?.defaultMode ??
    'auto';

  const recommendedThinkingFamily = useMemo<AntigravityModelFamily | null>(() => {
    return (
      modelCatalog.families.find((f) => f.id === 'gemini-4-neon' && getSupportedEfforts(f).length > 1) ??
      modelCatalog.families.find((f) => getSupportedEfforts(f).length > 1) ??
      null
    );
  }, [modelCatalog.families]);

  const filteredModelGroups = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    const list = q
      ? modelCatalog.families.filter(
          (f) =>
            f.displayName.toLowerCase().includes(q) ||
            f.id.toLowerCase().includes(q) ||
            f.group.toLowerCase().includes(q) ||
            (f.description ?? '').toLowerCase().includes(q),
        )
      : modelCatalog.families;

    const grouped: Array<{ group: string; families: AntigravityModelFamily[] }> = [];
    for (const g of MODEL_GROUP_ORDER) {
      const fams = list.filter((f) => f.group === g);
      if (fams.length > 0) grouped.push({ group: g, families: fams });
    }
    const knownSet = new Set<string>(MODEL_GROUP_ORDER);
    const others = list.filter((f) => !knownSet.has(f.group));
    if (others.length > 0) grouped.push({ group: '其他', families: others });
    return grouped;
  }, [modelCatalog.families, modelQuery]);

  // Load unified skill catalog (Drive + pstack + global) for 5-group slash menu
  useEffect(() => {
    let cancelled = false;
    const targetCaptainId = captain?.jamId;
    const loadSkills = () => {
      void bridge
        .listSkills(targetCaptainId)
        .then((res) => {
          if (!cancelled && Array.isArray(res?.skills)) {
            setSkillCatalog(res.skills);
          }
        })
        .catch(() => {
          // Non-fatal: slash menu falls back to DEFAULT_SLASH_COMMANDS + jam.availableCommands
        });
    };
    loadSkills();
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
      unsubDrive();
    };
  }, [captain?.jamId]);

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
    let cancelled = false;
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
          setActiveMentionIdx(0);
        })
        .catch(() => {
          if (cancelled) return;
          setMentionFiles([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 110);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionOpen, mentionQuery, effectiveWorkspacePath, jam.id]);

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

  const reviewPendingCrews = useMemo(() => {
    if (!isCaptainMainView) return [];
    const activeIds = new Set(activeWaitingCrews.map((c) => c.id));
    return crewList.filter((c) => {
      if (c.status === 'archived' || activeIds.has(c.id)) return false;
      return c.finalState === 'ready_for_review' || (c.status === 'done' && c.unread);
    });
  }, [activeWaitingCrews, crewList, isCaptainMainView]);

  const capsuleCrewItems = useMemo(
    () => [...activeWaitingCrews, ...reviewPendingCrews],
    [activeWaitingCrews, reviewPendingCrews],
  );

  const workingCrewCount = useMemo(
    () => activeWaitingCrews.filter((c) => c.status === 'working').length,
    [activeWaitingCrews],
  );

  // Approval queue for current pane (focused single card + queue switcher)
  const crewById = useMemo(() => new Map(crewList.map((c) => [c.id, c])), [crewList]);

  const liveAsks = useMemo(() => {
    const filtered = asks.filter((a) => {
      if (a.status !== 'live') return false;
      if (!isCaptainMainView) return a.jamId === jam.id;
      return a.jamId === jam.id || (captain ? a.captainId === captain.jamId : false);
    });
    return [...filtered].sort((a, b) => {
      const aSelf = a.jamId === jam.id ? 0 : 1;
      const bSelf = b.jamId === jam.id ? 0 : 1;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return Date.parse(a.createdAt) - Date.parse(b.createdAt);
    });
  }, [asks, isCaptainMainView, jam.id, captain]);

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
    async (
      ask: PendingAsk,
      answer: { optionId?: string; decision?: 'approve' | 'deny'; text?: string },
    ) => {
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
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isComposingRef.current) return;

      const root = paneRootRef.current;
      const activeEl = document.activeElement;
      const isFocusedHere = Boolean(root && root.contains(activeEl));
      const focusedPane = activeEl instanceof Element ? activeEl.closest('.chat-pane') : null;
      const focusedAnotherPane = Boolean(focusedPane && root && focusedPane !== root);
      const canHandleFocusedAsk = () => {
        if (!focusedAsk || focusedAsk.kind === 'clarify' || respondingAskIds[focusedAsk.id]) {
          return false;
        }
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

      if (e.key === 'Escape') {
        if (anyPopoverOpen || slashOpen || mentionOpen) {
          e.preventDefault();
          setModelPopoverOpen(false);
          setModelQuery('');
          setAttachMenuOpen(false);
          setAttachFilePickerMode(false);
          setCrewCapsuleOpen(false);
          setSlashOpen(false);
          setMentionOpen(false);
          return;
        }
        // Never deny focusedAsk when any modal, dialog, command palette, or menu overlay is open!
        if (hasOpenOverlayInDom()) return;
        // Never silently deny a clarify ask on Escape (clarify has explicit Submit & Skip buttons)
        if (canHandleFocusedAsk() && focusedAsk) {
          e.preventDefault();
          const denyOpt = focusedAsk.options.find((o) => inferAskOptionDecision(o) === 'deny');
          void handleRespondAsk(focusedAsk, {
            ...(denyOpt ? { optionId: denyOpt.optionId } : {}),
            decision: 'deny',
          });
        }
        return;
      }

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
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    anyPopoverOpen,
    slashOpen,
    mentionOpen,
    focusedAsk,
    respondingAskIds,
    handleRespondAsk,
    isCaptainMainView,
    jam.id,
  ]);

  // Config change handlers (with strict rollback on RPC failure + exact custom:<id> passthrough)
  const handleSelectModelFamily = useCallback(
    async (family: AntigravityModelFamily) => {
      const targetModelId =
        family.isCustom || isCustomModelId(family.id)
          ? formatCustomModelId(family.id)
          : modelCatalog.source === 'config_options'
            ? family.id
            : resolveModelId(family.id, activeEffortTier, modelCatalog.families);
      setLocalModelOverride(targetModelId);
      setModelPopoverOpen(false);
      setModelQuery('');
      setSendError(null);
      try {
        await bridge.setChatConfig(jam.id, 'model', targetModelId);
      } catch (err) {
        setLocalModelOverride(null);
        setSendError(`切换模型失败：${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [jam.id, modelCatalog.source, modelCatalog.families, activeEffortTier],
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
    } catch (err) {
      setSendError(`绑定项目目录失败：${err instanceof Error ? err.message : String(err)}`);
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

  const handleTriggerCompact = useCallback(async () => {
    if (isCompacting) return;
    setIsCompacting(true);
    setSendError(null);
    try {
      await bridge.compactChat(jam.id);
    } catch (err) {
      setSendError(`执行上下文压缩失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setIsCompacting(false);
    }
  }, [jam.id, isCompacting]);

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
    [jam.id, pendingQueueBusyId, resetHistoryBrowsing, setDraft],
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
    ) => {
      if (isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」后再发送消息。');
        return;
      }
      const targetJamId = jam.id;
      const isOverride = overrideText !== undefined || overrideAttachments !== undefined;
      const text = (overrideText !== undefined ? overrideText : draft).trim();
      const outgoingAttachments = overrideAttachments
        ? [...overrideAttachments]
        : overrideText !== undefined
          ? []
          : [...attachments];
      if ((!text && outgoingAttachments.length === 0) || isSubmitting) return;

      // Block `/swarm` on Captain so native swarm never bypasses Crew orchestration
      // Standalone sessions and Crew views allow `/swarm` natively.
      if (!allowNativeSwarm && /^\/swarm(?:\s|$)/i.test(text)) {
        setSlashOpen(false);
        setSendError(
          '船长工作台已内置可视化船员编排体系，请直接向船长描述并行拆单目标，无需调用原生 /swarm 命令。',
        );
        return;
      }

      const isWorkingNow = jam.status === 'working';
      const chosenDelivery: ChatDelivery = overrideDelivery ?? 'queue';
      const acpThought = canAdjustEffort ? toAcpThoughtLevel(currentThoughtValue) : undefined;

      setSendError(null);
      setIsSubmitting(true);
      setSlashOpen(false);
      setMentionOpen(false);
      resetHistoryBrowsing();
      if (!isWorkingNow) {
        setLiveCapsuleOpen(false);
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
        }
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

  const handleRetryLastPrompt = useCallback(
    (prompt: RetryPromptPayload) => {
      void handleSend(prompt.text, 'queue', prompt.attachments);
    },
    [handleSend],
  );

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
    resetHistoryBrowsing();
    setDraft((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${addition}` : addition));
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
  }, [resetHistoryBrowsing, setDraft]);

  const handleExcerptToNotes = useCallback(
    async (replyText: string): Promise<boolean> => {
      const targetCaptainId = captain?.jamId;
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
        const sourceLabel = jam.code || '对话摘录';
        const header = `## 摘录 · ${stamp}（${sourceLabel}）`;
        const entry = `${header}\n\n${replyText.trim()}\n`;
        const prefix = existing.trim() ? `${existing.trimEnd()}\n\n---\n\n` : '# 航行笔记 (NOTES)\n\n';
        await bridge.writeDriveFile(targetCaptainId, 'NOTES.md', `${prefix}${entry}`);
        return true;
      } catch (err) {
        setSendError(`摘录到 NOTES.md 失败：${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    },
    [captain?.jamId, jam.code],
  );

  const handleGenUiAction = useCallback(
    async (action: GenUiHostAction) => {
      onGenUiAction?.(action);
      if (action.type === 'fill_prompt') {
        if (isCaptainPaused) {
          setSendError('船长当前已暂停，请先点击「恢复船长」。');
          return;
        }
        setPendingGenUiAction(null);
        fillDraftAndFocus(action.text);
        return;
      }
      if (action.type === 'send_prompt') {
        if (isCaptainPaused) {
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
        const resolved =
          resolvePathAgainstBase(action.path, effectiveWorkspacePath) ??
          resolvePathAgainstBase(action.path, captain?.driveDir) ??
          action.path;
        try {
          await bridge.openFileInHost(resolved);
        } catch (err) {
          setSendError(`打开文件失败：${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      if (action.type === 'focus_crew') {
        if (!onSelectCrew) return;
        let targetId = action.crewId?.trim() || '';
        if (!targetId && action.crewCode) {
          const codeUpper = action.crewCode.trim().toUpperCase();
          const matched = crewList.find((c) => c.code.toUpperCase() === codeUpper);
          if (matched) targetId = matched.id;
        }
        if (targetId) {
          onSelectCrew(targetId, Boolean(action.openDiff));
        }
        return;
      }
      if (action.type === 'open_bridge_tab') {
        onOpenBridge?.(action.tab);
        return;
      }
      if (action.type === 'copy') {
        await copyTextToClipboard(action.text);
      }
    },
    [
      onGenUiAction,
      isCaptainPaused,
      fillDraftAndFocus,
      effectiveWorkspacePath,
      captain?.driveDir,
      onSelectCrew,
      crewList,
      onOpenBridge,
    ],
  );

  // Receive forwarded GenUI actions from sibling BridgePanel / Artifacts tab
  useEffect(() => {
    const onExternalGenUiAction = (ev: Event) => {
      if (isCrewView) return;
      const detail = (ev as CustomEvent<GenUiHostAction | undefined>).detail;
      if (!detail || typeof detail !== 'object' || !('type' in detail)) return;
      void handleGenUiAction(detail);
    };
    window.addEventListener('captain-genui-action', onExternalGenUiAction as EventListener);
    return () => {
      window.removeEventListener('captain-genui-action', onExternalGenUiAction as EventListener);
    };
  }, [isCrewView, handleGenUiAction]);

  const handleWorkflowChipClick = useCallback(
    (chip: WorkflowStarterChip) => {
      if (isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」。');
        return;
      }
      fillDraftAndFocus(chip.prompt);
    },
    [isCaptainPaused, fillDraftAndFocus],
  );

  // Starter chip click behavior (honest: never blindly send literal `/plan` or repo-scan without workspace)
  const handleStarterChipClick = useCallback(
    (chip: string) => {
      if (isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」。');
        return;
      }
      if (chip.includes('/plan')) {
        fillDraftAndFocus('/plan ');
        return;
      }
      if (chip === '先看下仓库现状并拆单' && isUsingDriveOnly) {
        void handleBindWorkspaceAction();
        return;
      }
      void handleSend(chip, 'queue');
    },
    [isCaptainPaused, isUsingDriveOnly, handleBindWorkspaceAction, handleSend, fillDraftAndFocus],
  );

  // Draft input change -> update / and @ overlays
  const handleDraftChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    const cursor = e.target.selectionStart ?? val.length;
    resetHistoryBrowsing();
    setDraft(val);

    const slashMatch = findSlashCommandAtStart(val);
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
  };

  const applySlashCommand = (entry: SlashEntry) => {
    const lower = entry.name.toLowerCase();
    if (isCaptainMainView && entry.group !== 'official' && entry.group !== 'custom') {
      const guided =
        CAPTAIN_POTETO_TEMPLATES[lower] ??
        `/${entry.name} 请按船长编排规则统筹并按需派发船员执行：`;
      fillDraftAndFocus(guided);
      return;
    }
    fillDraftAndFocus(`/${entry.name} `);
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
          const wantsAttach = (e.shiftKey || e.altKey) && item.canAttach;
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

  const minimapEntries = useMemo(
    () => buildIncrementalMinimapEntries(transcriptItems, jam.id, minimapCacheRef.current),
    [transcriptItems, jam.id],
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
    if (minimapEntries.length >= 2 && isNearBottomRef.current) {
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

  const crewSnapshotRef = useRef<{ sig: string; list: Jam[] }>({ sig: '', list: [] });
  const stableCrewList = useMemo(() => {
    if (!isCaptainMainView) return undefined;
    const sig = crewList
      .map((c) => `${c.id}\0${c.code}\0${c.title}\0${c.status}`)
      .join('\n');
    if (sig === crewSnapshotRef.current.sig) {
      return crewSnapshotRef.current.list;
    }
    crewSnapshotRef.current = { sig, list: crewList };
    return crewList;
  }, [isCaptainMainView, crewList]);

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
        hint: firstAsk?.title ? `待处理：${firstAsk.title}` : RUN_STAGE_META.waiting_approval.defaultHint,
      };
    }
    if (awaitingMeta || pendingQueue.length > 0) {
      return {
        stage: 'queued',
        startedAt: awaitingMeta?.startedAt || pendingQueue[0]?.createdAt || jam.updatedAt,
        hint:
          pendingQueue.length > 0
            ? `队列中已有 ${pendingQueue.length} 条消息，等待执行…`
            : RUN_STAGE_META.queued.defaultHint,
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

  // Context utilization & autoCompactAt threshold linkage
  const ledger = jam.contextLedger;
  const compactThresholdTokens = settings?.autoCompactAt || ledger?.compactAtTokens || 400000;
  const totalContextTokens = ledger?.totalTokens ?? 0;
  const contextUtilRatio =
    ledger && ledger.utilization > 0
      ? ledger.utilization
      : compactThresholdTokens > 0 && totalContextTokens > 0
        ? totalContextTokens / compactThresholdTokens
        : 0;
  const contextUtilPct =
    contextUtilRatio > 0 ? Math.min(100, Math.round(contextUtilRatio * 100)) : null;
  const showCompactHintBar =
    !isWorking &&
    !isCaptainPaused &&
    contextUtilPct !== null &&
    (contextUtilPct >= 75 ||
      (compactThresholdTokens > 0 && totalContextTokens >= compactThresholdTokens * 0.75));

  // ==========================================================================
  // Render
  // ==========================================================================

  return (
    <section
      ref={paneRootRef}
      className="chat-pane"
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
      <div className="pane-body">
        {minimapEntries.length >= 2 && (
          <nav
            className="transcript-minimap chat-minimap"
            aria-label="对话进度刻度"
            onMouseLeave={() => setHoveredMinimap(null)}
          >
            {minimapEntries.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={`minimap-tick capy-minimap-tick is-${entry.kind} ${activeMinimapId === entry.id ? 'active' : ''}`}
                title={entry.label}
                aria-label={entry.label}
                onMouseEnter={(e) => {
                  const navRect = e.currentTarget.parentElement?.getBoundingClientRect();
                  const btnRect = e.currentTarget.getBoundingClientRect();
                  const top = navRect ? btnRect.top - navRect.top : 0;
                  setHoveredMinimap({ id: entry.id, label: entry.label, top });
                }}
                onFocus={(e) => {
                  const navRect = e.currentTarget.parentElement?.getBoundingClientRect();
                  const btnRect = e.currentTarget.getBoundingClientRect();
                  const top = navRect ? btnRect.top - navRect.top : 0;
                  setHoveredMinimap({ id: entry.id, label: entry.label, top });
                }}
                onBlur={() => setHoveredMinimap(null)}
                onClick={() => jumpToAnchor(entry.id)}
              />
            ))}
          </nav>
        )}
        {hoveredMinimap && minimapEntries.length >= 2 && (
          <div
            className="capy-minimap-tooltip"
            style={{
              position: 'absolute',
              left: 26,
              top: Math.max(8, hoveredMinimap.top + 6),
              maxWidth: 220,
              padding: '4px 8px',
              borderRadius: 6,
              background: 'var(--card-bg)',
              border: '1px solid var(--border-secondary)',
              boxShadow: 'var(--sh-popover)',
              fontSize: 11.5,
              lineHeight: 1.35,
              color: 'var(--fg-primary)',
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
              onScrollSettlement={syncScrollBottomIndicator}
              renderItem={(item, idx) => {
                const prevItem = idx > 0 ? virtualTranscriptItems[idx - 1] : null;
                const showTimeDivider =
                  !prevItem ||
                  Math.abs(Date.parse(item.ts) - Date.parse(prevItem.ts)) > 10 * 60 * 1000;
                const isLastTurn = idx === virtualTranscriptItems.length - 1;

                return (
                  <React.Fragment key={item.key}>
                    {showTimeDivider && item.ts && (
                      <div className="time-divider">
                        {new Date(item.ts).toLocaleTimeString('zh-CN', {
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    )}
                    {item.kind === 'assistant_turn' ? (
                      <AssistantTurnGroupRow
                        jamId={jam.id}
                        jamCode={jam.code}
                        group={item}
                        isLastTurn={isLastTurn}
                        defaultStepsOpen={isLastTurn ? liveCapsuleOpen : false}
                        toolResultsByCallId={toolResultsByCallId}
                        modelDisplayById={modelDisplayById}
                        crewList={stableCrewList}
                        canRegenerate={!isCaptainPaused && !isSubmitting}
                        canExcerptToNotes={Boolean(captain?.jamId)}
                        workspacePath={effectiveWorkspacePath || undefined}
                        driveDir={captain?.driveDir}
                        onSelectCrew={isCaptainMainView ? onSelectCrew : undefined}
                        onGenUiAction={handleGenUiAction}
                        onPreviewImage={handlePreviewImage}
                        onQuoteReply={handleQuoteReply}
                        onRegenerateTurn={(prompt) => {
                          setLiveCapsuleOpen(false);
                          void handleSend(prompt.text, 'queue', prompt.attachments);
                        }}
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
                        onSelectCrew={onSelectCrew}
                        onOpenSettings={onOpenSettings}
                        onGenUiAction={handleGenUiAction}
                        onPreviewImage={handlePreviewImage}
                      />
                    )}
                  </React.Fragment>
                );
              }}
            />

            {/* Honest Empty Guidance State */}
            {!hasConversationContent &&
              unmatchedOptimistic.length === 0 &&
              !isWorking &&
              !showAwaitingShimmer &&
              (isSessionView ? (
                <div className="captain-empty-hero">
                  <IconBrandBadge size={42} />
                  <div className="captain-empty-title">新会话已就绪</div>
                  <div className="captain-empty-sub">
                    {workspaceDisplayName
                      ? `已关联工作区「${workspaceDisplayName}」${workspaceBranch ? `（${workspaceBranch}）` : ''}，支持官方 ACP 与 Pi 自定义模型，直接开聊或使用 /boost、/swarm 与全部 Poteto 技能。`
                      : '自由独立对话，支持官方 ACP 与 Pi 自定义模型、/boost、/swarm 与全部 Poteto 技能；也可随时绑定本地工作区目录。'}
                  </div>

                  {!workspaceDisplayName && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={bindingWorkspace}
                      onClick={() => void handleBindWorkspaceAction()}
                      style={{ marginTop: 4 }}
                    >
                      <IconFolder size={13} />
                      <span>{bindingWorkspace ? '正在绑定工作区…' : '选择工作区目录…'}</span>
                    </button>
                  )}

                  <div
                    className="captain-starter-chips capy-workflow-chips"
                    aria-label="新会话快捷指令"
                  >
                    {SESSION_QUICK_LAUNCHERS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        className="starter-chip"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                        title={chip.hint}
                        disabled={isSubmitting}
                        onClick={() => handleWorkflowChipClick(chip)}
                      >
                        <IconSparkles size={11.5} />
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : isCaptainMainView && captain ? (
                <div className="captain-empty-hero">
                  <CaptainAvatar
                    avatar={captain.avatar}
                    name={captain.alias || jam.title || '船长'}
                    size={46}
                  />
                  <div className="captain-empty-title">
                    {captain.alias || jam.title || '船长'} 已就位
                  </div>
                  <div className="captain-empty-sub">
                    {captain.description?.trim() ||
                      '直接下达目标或拆解任务，船长会统筹仓库上下文并按需派发后台船员并行推进。'}
                  </div>

                  {isUsingDriveOnly && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={bindingWorkspace}
                      onClick={() => void handleBindWorkspaceAction()}
                      style={{ marginTop: 4 }}
                    >
                      <IconFolder size={13} />
                      <span>{bindingWorkspace ? '正在绑定项目目录…' : '绑定本地项目目录…'}</span>
                    </button>
                  )}

                  <div className="captain-starter-chips">
                    {CAPTAIN_STARTER_PROMPTS.map((chip) => {
                      const label =
                        chip === '先看下仓库现状并拆单' && isUsingDriveOnly
                          ? '先绑定项目目录再看仓库现状'
                          : chip;
                      return (
                        <button
                          key={chip}
                          type="button"
                          className="starter-chip"
                          disabled={isSubmitting || isCaptainPaused || bindingWorkspace}
                          onClick={() => handleStarterChipClick(chip)}
                        >
                          {label}
                        </button>
                      );
                    })}
                  </div>

                  <div
                    className="captain-starter-chips capy-workflow-chips"
                    aria-label="Poteto 快捷工作流"
                  >
                    {CAPTAIN_POTETO_LAUNCHERS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        className="starter-chip"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                        title={chip.hint}
                        disabled={isSubmitting || isCaptainPaused}
                        onClick={() => handleWorkflowChipClick(chip)}
                      >
                        <IconSparkles size={11.5} />
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="captain-empty-hero">
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', justifyContent: 'center' }}>
                    <div className="crew-empty-code">{jam.code}</div>
                    {jam.crewRole && CREW_ROLE_META[jam.crewRole] && (
                      <span
                        className={`badge ${jam.crewRole === 'reviewer' ? 'warning' : 'primary'}`}
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                        title={CREW_ROLE_META[jam.crewRole].title}
                      >
                        {jam.crewRole === 'reviewer' && <IconShield size={11} />}
                        <span>{CREW_ROLE_META[jam.crewRole].label}</span>
                      </span>
                    )}
                    {jam.crewTier && CREW_TIER_META[jam.crewTier] && (
                      <span
                        className={`badge ${jam.crewTier === 'complex' ? 'warning' : ''}`}
                        title={
                          jam.crewTierReason
                            ? `${CREW_TIER_META[jam.crewTier].desc} · ${jam.crewTierReason}`
                            : CREW_TIER_META[jam.crewTier].desc
                        }
                      >
                        {CREW_TIER_META[jam.crewTier].label}
                      </span>
                    )}
                    {jam.executionTarget &&
                      jam.executionTarget !== 'local' &&
                      CREW_EXECUTION_TARGET_META[jam.executionTarget] && (
                        <span
                          className={`badge ${jam.executionTarget === 'remote_ssh' ? 'primary' : ''}`}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}
                          title={CREW_EXECUTION_TARGET_META[jam.executionTarget].title}
                        >
                          {CREW_EXECUTION_TARGET_META[jam.executionTarget].isCloud && (
                            <IconCloud size={11} />
                          )}
                          <span>{CREW_EXECUTION_TARGET_META[jam.executionTarget].label}</span>
                        </span>
                      )}
                  </div>
                  <div className="captain-empty-title">{jam.title || '船员已就绪'}</div>
                  <div className="captain-empty-sub">
                    {worktree
                      ? `独立分支 ${worktree.branch} 已就绪，支持 /boost /swarm 等反重力指令与 Poteto 技能。`
                      : '当前船员会话已就绪，支持 /boost /swarm 等反重力指令与 Poteto 技能。'}
                  </div>
                  <div
                    className="captain-starter-chips capy-workflow-chips"
                    aria-label="船员快捷指令"
                  >
                    {CREW_QUICK_LAUNCHERS.map((chip) => (
                      <button
                        key={chip.label}
                        type="button"
                        className="starter-chip"
                        title={chip.hint}
                        disabled={isSubmitting}
                        onClick={() => handleWorkflowChipClick(chip)}
                      >
                        {chip.label}
                      </button>
                    ))}
                  </div>
                  {onBackToCaptain && (
                    <button type="button" className="btn sm" onClick={onBackToCaptain} style={{ marginTop: 4 }}>
                      返回船长主对话
                    </button>
                  )}
                </div>
              ))}

            {/* Optimistic User Messages */}
            {unmatchedOptimistic.map((opt) => (
              <div key={opt.id} className="user-row msg-enter">
                {opt.text && <div className="user-capsule">{opt.text}</div>}
                <MessageAttachmentsRow
                  attachments={opt.attachments}
                  onPreviewImage={handlePreviewImage}
                />
                {opt.delivery === 'interrupt' && (
                  <span className="user-meta">打断发送</span>
                )}
              </div>
            ))}

            {/* Persistent Stage Status Badge when queued or waiting approval (zero arbitrary timeout hiding) */}
            {nonWorkingStageInfo && (
              <div className="agent-turn live-turn msg-enter">
                <div className="live-working-header" style={{ gap: 8, flexWrap: 'wrap' }}>
                  {nonWorkingStageInfo.stage === 'waiting_approval' ? (
                    <IconShield size={13} />
                  ) : (
                    <DotMatrix3x3 small />
                  )}
                  <span
                    className={RUN_STAGE_META[nonWorkingStageInfo.stage].badgeClass}
                    data-run-stage={nonWorkingStageInfo.stage}
                  >
                    {RUN_STAGE_META[nonWorkingStageInfo.stage].label}
                  </span>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 4,
                      fontSize: 12,
                      color: 'var(--fg-tertiary)',
                    }}
                  >
                    <IconClock size={11.5} />
                    <span>已等待</span>
                    <LiveTimer startedAt={nonWorkingStageInfo.startedAt} />
                  </span>
                </div>
                <div className="capy-step-stream live">
                  <div className="capy-step-entry">
                    <div className="capy-step-row static">
                      <span className="capy-thinking-pulse" style={{ fontSize: 12.5 }}>
                        {nonWorkingStageInfo.hint}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Chronological Interleaved Live Streaming Turn */}
            {isWorking && (
              <LiveStreamingTurn
                jam={jam}
                delta={activeDelta}
                crewList={stableCrewList}
                isOpen={liveCapsuleOpen}
                onToggleOpen={() => setLiveCapsuleOpen((v) => !v)}
                hasSelfLiveAsk={selfLiveAsks.length > 0}
                pendingQueueCount={pendingQueue.length}
                fallbackStartedAt={runStartFallbackRef.current[jam.id] ?? awaitingMeta?.startedAt}
                workspacePath={effectiveWorkspacePath || undefined}
                driveDir={captain?.driveDir}
                onSelectCrew={isCaptainMainView ? onSelectCrew : undefined}
                onGenUiAction={handleGenUiAction}
                onPreviewImage={handlePreviewImage}
              />
            )}

            {/* Centered Waiting Banner in Pure Chinese ONLY while Crew is working or awaiting approval */}
            {isCaptainMainView && activeWaitingCrews.length > 0 && (
              <div className="waiting-on-banner">
                <DotMatrix3x3 small />
                <span>等待船员</span>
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
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Interactive Dock: Floating Mini Capsule + Focused Approval Queue + Status/Queue Bars + Composer */}
      <div className="composer-area">
        <div className="composer-inner" ref={popoverContainerRef}>
          {/* Centered Floating Dock directly above Composer: [↓] + [::: N ^] */}
          {(showScrollBottom || capsuleCrewItems.length > 0) && (
            <div className="composer-float-dock">
              {showScrollBottom && (
                <button
                  type="button"
                  className="float-pill-btn scroll-pill"
                  onClick={() => scrollToBottom('smooth')}
                  title="回到底部"
                  aria-label="回到底部"
                >
                  <IconArrowDown size={13.5} />
                </button>
              )}

              {capsuleCrewItems.length > 0 && (
                <div className={`crew-mini-capsule-wrap ${crewCapsuleOpen ? 'open' : ''}`}>
                  <button
                    type="button"
                    className={`float-pill-btn crew-mini-capsule-btn ${crewCapsuleOpen ? 'open' : ''}`}
                    onClick={() => {
                      setCrewCapsuleOpen((v) => !v);
                      setModelPopoverOpen(false);
                      setAttachMenuOpen(false);
                    }}
                    title={
                      workingCrewCount > 0
                        ? `${workingCrewCount} 个船员执行中，点击展开列表`
                        : activeWaitingCrews.length > 0
                          ? `${activeWaitingCrews.length} 个船员待处理，点击展开列表`
                          : `${reviewPendingCrews.length} 个船员已完成待查看，点击展开列表`
                    }
                  >
                    {activeWaitingCrews.length > 0 ? (
                      <DotMatrix3x3 small />
                    ) : (
                      <span className="waiting-crew-dot ok" />
                    )}
                    <span className="crew-mini-count">{capsuleCrewItems.length}</span>
                    <IconChevUp size={12} className={`crew-mini-chev ${crewCapsuleOpen ? 'open' : ''}`} />
                  </button>

                  {crewCapsuleOpen && (
                    <div className="crew-mini-popover" role="dialog" aria-label="活跃船员列表">
                      <div className="crew-mini-popover-list">
                        {capsuleCrewItems.map((crew) => {
                          const crewWorking = crew.status === 'working';
                          const crewAskCount = liveAsksByJamId.get(crew.id)?.length ?? 0;
                          return (
                            <div
                              key={crew.id}
                              className="crew-mini-row"
                              onClick={() => {
                                setCrewCapsuleOpen(false);
                                onSelectCrew?.(crew.id, false);
                              }}
                              role="button"
                              tabIndex={0}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  setCrewCapsuleOpen(false);
                                  onSelectCrew?.(crew.id, false);
                                }
                              }}
                            >
                              <span className="crew-mini-row-status">
                                {crewWorking ? (
                                  <DotMatrix3x3 small />
                                ) : (
                                  <span
                                    className={`waiting-crew-dot ${crewAskCount > 0 ? 'warn' : 'ok'}`}
                                  />
                                )}
                              </span>
                              <span className="crew-mini-row-code">{crew.code}</span>
                              <span className="crew-mini-row-title mask-fade-r">
                                {crew.title || '执行任务中'}
                              </span>
                              {crewAskCount > 0 ? (
                                <span className="crew-mini-tag warn">待审批</span>
                              ) : crewWorking ? (
                                <LiveTimer startedAt={crew.activeRunStartedAt || crew.updatedAt} />
                              ) : (
                                <span className="crew-mini-tag ok">待查看</span>
                              )}
                              {crew.worktreeId && onSelectCrew && (
                                <button
                                  type="button"
                                  className="crew-mini-diff-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setCrewCapsuleOpen(false);
                                    onSelectCrew(crew.id, true);
                                  }}
                                >
                                  Diff
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      {reviewPendingCrews.length > 0 && (
                        <div className="crew-mini-popover-footer">
                          <button
                            type="button"
                            className="crew-mini-mark-read-btn"
                            onClick={() => {
                              const targets = reviewPendingCrews.filter((c) => c.unread);
                              setCrewCapsuleOpen(false);
                              for (const c of targets) {
                                void bridge.markRead(c.id).catch(() => undefined);
                              }
                            }}
                          >
                            全部标为已读
                          </button>
                        </div>
                      )}
                    </div>
                  )}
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
                      <span className="badge">{TOOL_LABELS[focusedAsk.toolName] || focusedAsk.toolName}</span>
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
                            style={{ display: 'flex', flexDirection: 'column', gap: 5 }}
                          >
                            {focusedAsk.options.map((opt) => {
                              const checked = selectedClarifyOptId === opt.optionId;
                              return (
                                <button
                                  key={opt.optionId}
                                  type="button"
                                  role="radio"
                                  aria-checked={checked}
                                  disabled={busy}
                                  className={`acp-permission-btn ${checked ? 'allow' : ''}`}
                                  style={{
                                    justifyContent: 'flex-start',
                                    textAlign: 'left',
                                    width: '100%',
                                    height: 'auto',
                                    padding: '7px 10px',
                                  }}
                                  onClick={() =>
                                    setSelectedClarifyOptionByAskId((prev) => ({
                                      ...prev,
                                      [focusedAsk.id]: checked ? '' : opt.optionId,
                                    }))
                                  }
                                >
                                  <span
                                    style={{
                                      width: 14,
                                      height: 14,
                                      borderRadius: '50%',
                                      border: '1.5px solid currentColor',
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      flexShrink: 0,
                                    }}
                                  >
                                    {checked && (
                                      <span
                                        style={{
                                          width: 7,
                                          height: 7,
                                          borderRadius: '50%',
                                          background: 'currentColor',
                                        }}
                                      />
                                    )}
                                  </span>
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }}>
                                    <span style={{ fontWeight: 550 }}>{opt.name}</span>
                                    {opt.description && (
                                      <span style={{ fontSize: 11.5, opacity: 0.8 }}>{opt.description}</span>
                                    )}
                                  </div>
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
                      {focusedAsk.options.length > 0 ? (
                        (() => {
                          const primaryApprove =
                            focusedAsk.options.find(
                              (o) =>
                                inferAskOptionDecision(o) === 'approve' &&
                                !o.kind.toLowerCase().includes('always'),
                            ) ?? focusedAsk.options.find((o) => inferAskOptionDecision(o) === 'approve');
                          const primaryDeny = focusedAsk.options.find(
                            (o) => inferAskOptionDecision(o) === 'deny',
                          );
                          return focusedAsk.options.map((opt) => {
                            const meta = getPermissionOptionMeta(opt);
                            const isPrimaryApprove = opt === primaryApprove;
                            const isPrimaryDeny = opt === primaryDeny;
                            const btnClass =
                              meta.tone === 'deny'
                                ? 'acp-permission-btn deny'
                                : meta.tone === 'allow-always'
                                  ? 'acp-permission-btn allow'
                                  : isPrimaryApprove
                                    ? 'acp-permission-btn allow'
                                    : 'acp-permission-btn';
                            return (
                              <button
                                key={opt.optionId}
                                type="button"
                                className={btnClass}
                                disabled={busy}
                                title={opt.description || meta.scopeHint}
                                onClick={() =>
                                  void handleRespondAsk(focusedAsk, {
                                    optionId: opt.optionId,
                                    decision: meta.decision,
                                  })
                                }
                              >
                                <span>{opt.name}</span>
                                {meta.tone === 'allow-always' && (
                                  <span style={{ fontSize: 10.5, opacity: 0.8 }}>（本次会话）</span>
                                )}
                                {isPrimaryApprove && <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>}
                                {isPrimaryDeny && <kbd className="ask-kbd">Esc</kbd>}
                              </button>
                            );
                          });
                        })()
                      ) : (
                        <>
                          <button
                            type="button"
                            className="acp-permission-btn allow"
                            disabled={busy}
                            onClick={() => void handleRespondAsk(focusedAsk, { decision: 'approve' })}
                          >
                            <span>允许</span>
                            <kbd className="ask-kbd">{formatAltShortcut('1')}</kbd>
                          </button>
                          <button
                            type="button"
                            className="acp-permission-btn deny"
                            disabled={busy}
                            onClick={() => void handleRespondAsk(focusedAsk, { decision: 'deny' })}
                          >
                            <span>拒绝</span>
                            <kbd className="ask-kbd">Esc</kbd>
                          </button>
                        </>
                      )}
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

          {/* Context Auto-Compact Hint Bar */}
          {showCompactHintBar && contextUtilPct !== null && (
            <div className="capy-compact-hint-bar" role="status">
              <span>
                上下文已达 {contextUtilPct}%
                {totalContextTokens > 0 ? `（${formatTokens(totalContextTokens)} tokens）` : ''}
                ，点击执行官方 /compact 压缩
              </span>
              <button
                type="button"
                className="btn sm"
                disabled={isCompacting}
                onClick={() => void handleTriggerCompact()}
              >
                <span>{isCompacting ? '正在压缩…' : '执行 /compact 压缩'}</span>
              </button>
            </div>
          )}

          {/* Capy-Style Pending Queue Bar directly above Composer */}
          {pendingQueue.length > 0 && (
            <div className="capy-pending-queue-bar" role="region" aria-label="待发消息队列">
              {pendingQueue.map((item, idx) => {
                const busy = pendingQueueBusyId === item.id;
                return (
                  <div key={item.id} className="capy-pending-queue-item">
                    <span className="badge" style={{ flexShrink: 0 }}>
                      待发 #{idx + 1}
                    </span>
                    <span
                      className="mask-fade-r"
                      style={{ flex: 1, minWidth: 0, fontSize: 12.5 }}
                      title={item.text}
                    >
                      {item.text}
                    </span>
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
                        <IconEdit size={11} />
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
                    setLiveCapsuleOpen(false);
                    void handleSend(textToSend, 'queue');
                  }}
                >
                  <IconSend size={11} />
                  <span>确认发送</span>
                </button>
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    const textToFill = pendingGenUiAction.text;
                    setPendingGenUiAction(null);
                    fillDraftAndFocus(textToFill);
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

          {/* Single-Layer Capy-Style Floating Composer */}
          <div className="composer-shell">
            {/* Floating Overlays: 5-Group Slash Command Menu */}
            {slashOpen && (
              <div className="slash-menu" role="listbox" aria-label="斜杠命令">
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
                  <span>↑↓ 选择</span>
                  <span>Enter / Tab 插入</span>
                  <span>Esc 关闭</span>
                  {!slashQuery.trim() && (
                    <span style={{ marginLeft: 'auto', opacity: 0.78 }}>输入 prin 检索原则</span>
                  )}
                </div>
              </div>
            )}

            {/* Floating Overlays: 4-Group @ Mention Menu (Crew / Task / Drive / Workspace Files) */}
            {mentionOpen && (
              <div
                className="mention-popup"
                role="listbox"
                aria-label="提及船员、任务、Drive 文档或工作区文件"
                style={{ width: 'min(440px, calc(100vw - 48px))' }}
              >
                {mentionSections.length === 0 ? (
                  <div className="model-popover-empty">
                    {mentionLoading ? '检索中…' : '未找到匹配的船员、任务、文档或文件'}
                  </div>
                ) : (
                  <div className="mention-popup-list" style={{ maxHeight: 280 }}>
                    {mentionSections.map((section) => (
                      <React.Fragment key={section.key}>
                        <div className="popover-section-label capy-slash-group-label">
                          {section.label}
                          {section.key === 'file' && mentionLoading ? '（检索中…）' : ''}
                        </div>
                        {section.items.map(({ item, idx }) => {
                          const isActive = idx === safeMentionIdx;
                          const canAttachContent = item.canAttach;
                          const icon =
                            item.group === 'crew' ? (
                              <IconUsers size={13} />
                            ) : item.group === 'task' ? (
                              <IconCheckSquare size={13} />
                            ) : item.group === 'drive' ? (
                              <IconDrive size={13} />
                            ) : item.file.isDir ? (
                              <IconFolder size={13} />
                            ) : (
                              <IconFile size={13} />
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
                              style={{ cursor: 'pointer', gap: 6 }}
                              onMouseEnter={() => setActiveMentionIdx(idx)}
                              onClick={() => applyMentionOption(item, { attachContent: false })}
                            >
                              <span style={{ display: 'inline-flex', flexShrink: 0, opacity: 0.85 }}>
                                {icon}
                              </span>
                              <span
                                className="mention-item-path mask-fade-r"
                                style={{
                                  flex: item.group === 'file' ? 1 : '0 0 auto',
                                  maxWidth: item.group === 'file' ? undefined : '44%',
                                  fontWeight: item.group === 'crew' || item.group === 'task' ? 600 : 500,
                                }}
                                title={item.label}
                              >
                                {item.label}
                              </span>
                              {item.group !== 'file' && item.description && (
                                <span
                                  className="mask-fade-r"
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    fontSize: 11.5,
                                    color: 'var(--fg-tertiary)',
                                  }}
                                  title={item.description}
                                >
                                  {item.description}
                                </span>
                              )}
                              {'badge' in item && item.badge && (
                                <span
                                  className="badge"
                                  style={{ height: 17, fontSize: 10.5, flexShrink: 0 }}
                                >
                                  {item.badge}
                                </span>
                              )}
                              {item.group === 'file' && item.file.size ? (
                                <span className="mention-item-size">
                                  {formatBytes(item.file.size)}
                                </span>
                              ) : null}
                              {canAttachContent && (
                                <div
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: 4,
                                    flexShrink: 0,
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <button
                                    type="button"
                                    className="step-mini-btn"
                                    title="仅插入路径引用 (Enter)"
                                    onClick={() =>
                                      applyMentionOption(item, { attachContent: false })
                                    }
                                    style={{
                                      fontSize: 10.5,
                                      padding: '1px 5px',
                                      borderRadius: 4,
                                      border: '1px solid var(--border-secondary)',
                                      background: 'var(--bg-secondary)',
                                      color: 'var(--fg-secondary)',
                                    }}
                                  >
                                    仅引用
                                  </button>
                                  <button
                                    type="button"
                                    className="step-mini-btn"
                                    title={`插入引用并读取文件内容作为附件 (Shift+Enter / ${formatAltShortcut('Enter')})`}
                                    onClick={() =>
                                      applyMentionOption(item, { attachContent: true })
                                    }
                                    style={{
                                      fontSize: 10.5,
                                      padding: '1px 5px',
                                      borderRadius: 4,
                                      border: '1px solid var(--primary-border-subtle)',
                                      background: 'var(--primary-soft)',
                                      color: 'var(--primary)',
                                    }}
                                  >
                                    + 附带
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </React.Fragment>
                    ))}
                  </div>
                )}
                <div className="slash-menu-footer">
                  <span>↑↓ 选择</span>
                  <span>Enter 仅引用路径</span>
                  <span>Shift+Enter 附带文件内容</span>
                  <span>Esc 关闭</span>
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

              {/* Multimodal Attachment Preview Chips */}
              {attachments.length > 0 && (
                <div className="composer-attachments">
                  {attachments.map((att, idx) => {
                    const key = att.id || `${att.name}-${idx}`;
                    const imgSrc =
                      att.kind === 'image' && att.data
                        ? att.data.startsWith('data:')
                          ? att.data
                          : `data:${att.mimeType || 'image/png'};base64,${att.data}`
                        : null;
                    return (
                      <div key={key} className="composer-attach-chip">
                        {imgSrc ? (
                          <button
                            type="button"
                            title={`预览大图：${att.name}`}
                            aria-label={`预览图片 ${att.name}`}
                            style={{
                              display: 'inline-flex',
                              padding: 0,
                              borderRadius: 4,
                              cursor: 'zoom-in',
                              flexShrink: 0,
                            }}
                            onClick={() => handlePreviewImage(imgSrc, att.name)}
                          >
                            <img src={imgSrc} alt={att.name} className="composer-attach-thumb" />
                          </button>
                        ) : (
                          <IconFile size={12.5} />
                        )}
                        <span className="composer-attach-name mask-fade-r" title={att.path || att.name}>
                          {att.name}
                        </span>
                        <button
                          type="button"
                          className="composer-attach-remove"
                          title="移除附件"
                          onClick={() =>
                            setAttachments((prev) => prev.filter((_, i) => i !== idx))
                          }
                        >
                          <IconClose size={10} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <textarea
                ref={textareaRef}
                className="composer-textarea"
                rows={1}
                disabled={isCaptainPaused}
                placeholder={
                  isCaptainPaused
                    ? '船长已暂停，恢复后可继续对话…'
                    : isWorking
                      ? `运行中… 按 Enter 加入待发队列，${formatAltShortcut('Enter')} / ${formatShortcut('Enter')} 打断并发送`
                      : isSessionView
                        ? `输入消息开始对话（支持 /boost /swarm 与 Poteto 技能，@ 引用文件，${formatShortcut('V')} 贴图）…`
                        : isCrewView
                          ? `向 ${jam.code} 补充指令（支持 /boost /swarm 与 Poteto 技能，@ 引用文件）…`
                          : `向 ${captain?.alias || '船长'} 下达目标（/ 命令，@ 引用文件，${formatShortcut('V')} 贴图）…`
                }
                value={draft}
                onChange={handleDraftChange}
                onKeyDown={handleTextareaKeyDown}
                onPaste={(e) => void handlePaste(e)}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  isComposingRef.current = false;
                }}
              />

              {/* Bottom Composer Toolbar */}
              <div className="composer-toolbar">
                {/* + Attachment Trigger & Anchored Popover */}
                <div className="composer-picker-anchor">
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
                                  <span className="mention-item-path mask-fade-r">{f.path}</span>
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
                <div className="composer-picker-anchor is-model">
                  <button
                    type="button"
                    className={`composer-picker-btn composer-model-unified-btn ${modelPopoverOpen ? 'open' : ''}`}
                    onClick={() => {
                      setModelPopoverOpen((v) => !v);
                      setAttachMenuOpen(false);
                      setCrewCapsuleOpen(false);
                    }}
                    title={`模型与思考强度：${activeFamily.displayName}${isActiveCustomModel ? ' (Pi 自定义模型)' : ''}${canAdjustEffort ? ` · ${EFFORT_LABELS[activeEffortTier]?.zh || activeEffortTier}` : ''}`}
                  >
                    <IconModel size={13} />
                    <span className="composer-picker-label mask-fade-r">
                      {activeFamily.displayName}
                    </span>
                    {isActiveCustomModel && (
                      <span
                        className="composer-effort-inline"
                        style={{
                          background: 'var(--primary-soft)',
                          color: 'var(--primary)',
                          fontWeight: 600,
                        }}
                      >
                        Pi
                      </span>
                    )}
                    {canAdjustEffort && (
                      <span className="composer-effort-inline">
                        {EFFORT_LABELS[activeEffortTier]?.short || activeEffortTier}
                      </span>
                    )}
                    <IconChevDown size={11} className="composer-picker-chev" />
                  </button>

                  {modelPopoverOpen && (
                    <div className="model-popover">
                      {/* Integrated Thought Effort Switcher (gracefully hidden when custom model does not support thinking) */}
                      {(!isActiveCustomModel || customModelSupportsThinking) && (
                        <div className="model-popover-effort-bar">
                          <div className="model-popover-effort-head">
                            <span className="popover-section-label">思考强度</span>
                            {!canAdjustEffort && (
                              <span className="model-effort-fixed-tag">固定推理</span>
                            )}
                          </div>
                          {canAdjustEffort ? (
                            <div className="model-effort-pills">
                              {hasDynamicThoughtOptions && activeFamily.thoughtOptions
                                ? activeFamily.thoughtOptions.map((opt) => {
                                    const normalizedOpt =
                                      toAcpThoughtLevel(opt.value) ?? opt.value.toLowerCase();
                                    const active =
                                      normalizedOpt ===
                                      (toAcpThoughtLevel(currentThoughtValue) ??
                                        String(currentThoughtValue).toLowerCase());
                                    const mappedTier = toEffortTier(opt.value) ?? 'high';
                                    const meta = EFFORT_LABELS[mappedTier];
                                    return (
                                      <button
                                        key={opt.value}
                                        type="button"
                                        className={`model-effort-pill ${active ? 'active' : ''}`}
                                        title={opt.description || meta?.desc}
                                        onClick={() =>
                                          void handleSelectThoughtLevel(normalizedOpt, mappedTier)
                                        }
                                      >
                                        {meta?.short || opt.name}
                                      </button>
                                    );
                                  })
                                : supportedEfforts.map((tier) => {
                                    const active = tier === activeEffortTier;
                                    const meta = EFFORT_LABELS[tier];
                                    const acpValue = toAcpThoughtLevel(tier) ?? 'high';
                                    return (
                                      <button
                                        key={tier}
                                        type="button"
                                        className={`model-effort-pill ${active ? 'active' : ''}`}
                                        title={meta.desc}
                                        onClick={() => void handleSelectThoughtLevel(acpValue, tier)}
                                      >
                                        {meta.short}
                                      </button>
                                    );
                                  })}
                            </div>
                          ) : (
                            recommendedThinkingFamily && (
                              <button
                                type="button"
                                className="model-effort-switch-hint"
                                onClick={() =>
                                  void handleSelectModelFamily(recommendedThinkingFamily)
                                }
                              >
                                切换至 {recommendedThinkingFamily.displayName} 以调节思考强度
                              </button>
                            )
                          )}
                        </div>
                      )}

                      <div className="model-popover-search">
                        <IconSearch size={13} />
                        <input
                          type="text"
                          className="model-search-input"
                          placeholder="搜索模型…"
                          value={modelQuery}
                          autoFocus
                          onChange={(e) => setModelQuery(e.target.value)}
                        />
                      </div>
                      <div className="model-popover-scroll">
                        {filteredModelGroups.length === 0 ? (
                          <div className="model-popover-empty">未找到匹配模型</div>
                        ) : (
                          filteredModelGroups.map(({ group, families }) => (
                            <div key={group}>
                              <div className="popover-section-label">{group}</div>
                              <div className="model-list">
                                {families.map((fam) => {
                                  const active = fam.id === activeFamily.id;
                                  const efforts = getSupportedEfforts(fam);
                                  const isCustomFam = Boolean(fam.isCustom || isCustomModelId(fam.id));
                                  return (
                                    <button
                                      key={fam.id}
                                      type="button"
                                      className={`model-item ${active ? 'active' : ''}`}
                                      title={fam.description || fam.id}
                                      onClick={() => void handleSelectModelFamily(fam)}
                                    >
                                      <span style={{ flex: 1, minWidth: 0 }} className="mask-fade-r">
                                        {fam.displayName}
                                      </span>
                                      {isCustomFam ? (
                                        <span
                                          className="model-item-tag"
                                          style={{
                                            background: 'var(--primary-soft)',
                                            color: 'var(--primary)',
                                          }}
                                        >
                                          Pi
                                        </span>
                                      ) : (
                                        efforts.length <= 1 &&
                                        !fam.thoughtOptions?.length && (
                                          <span className="model-item-tag">固定</span>
                                        )
                                      )}
                                      {active && <IconCheck size={12} />}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          ))
                        )}
                      </div>
                    </div>
                  )}
                </div>

                <div style={{ flex: 1, minWidth: 4 }} />

                {/* Honest Queue / Interrupt / Stop Action Buttons */}
                <div className="composer-send-group">
                  {isWorking ? (
                    <>
                      {canSend && (
                        <div className="composer-steer-split">
                          <button
                            type="button"
                            className="steer-main-btn"
                            disabled={isSubmitting}
                            onClick={() => void handleSend(undefined, 'queue')}
                            title="加入待发队列，待本轮完成后自动发送 (Enter)"
                          >
                            排队待发
                          </button>
                          <button
                            type="button"
                            className="steer-interrupt-btn"
                            disabled={isSubmitting}
                            onClick={() => void handleSend(undefined, 'interrupt')}
                            title={`中止当前回合并立即发送 (${formatAltShortcut('Enter')} / ${formatShortcut('Enter')})`}
                          >
                            打断发送
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        className="send-btn stop"
                        disabled={isStopping}
                        onClick={() => void handleStop()}
                        title="停止当前对话（不影响后台船员）"
                        aria-label="停止当前对话"
                      >
                        <IconStop size={11} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="send-btn"
                      disabled={!canSend}
                      onClick={() => void handleSend(undefined, 'queue')}
                      title={isCaptainPaused ? '船长已暂停' : '发送 (Enter)'}
                      aria-label="发送"
                    >
                      <IconSend size={14} />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Capy-Style Minimal Single-Line Bottom Status Bar */}
            <div className="composer-meta-footer capy-composer-bottom-bar">
              {isCrewView && jam.crewRole && CREW_ROLE_META[jam.crewRole] && (
                <span
                  className={`badge ${jam.crewRole === 'reviewer' ? 'warning' : 'primary'}`}
                  title={CREW_ROLE_META[jam.crewRole].title}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}
                >
                  {jam.crewRole === 'reviewer' && <IconShield size={10.5} />}
                  <span>{CREW_ROLE_META[jam.crewRole].label}</span>
                </span>
              )}

              {isCrewView && jam.crewTier && CREW_TIER_META[jam.crewTier] && (
                <span
                  className={`badge ${jam.crewTier === 'complex' ? 'warning' : ''}`}
                  title={
                    jam.crewTierReason
                      ? `${CREW_TIER_META[jam.crewTier].desc} · ${jam.crewTierReason}`
                      : CREW_TIER_META[jam.crewTier].desc
                  }
                  style={{ flexShrink: 0 }}
                >
                  {CREW_TIER_META[jam.crewTier].label}
                </span>
              )}

              {isCrewView &&
                jam.executionTarget &&
                jam.executionTarget !== 'local' &&
                CREW_EXECUTION_TARGET_META[jam.executionTarget] && (
                  <span
                    className={`badge ${jam.executionTarget === 'remote_ssh' ? 'primary' : ''}`}
                    title={CREW_EXECUTION_TARGET_META[jam.executionTarget].title}
                    style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}
                  >
                    {CREW_EXECUTION_TARGET_META[jam.executionTarget].isCloud && (
                      <IconCloud size={10.5} />
                    )}
                    <span>{CREW_EXECUTION_TARGET_META[jam.executionTarget].label}</span>
                  </span>
                )}

              {worktree ? (
                <button
                  type="button"
                  className="composer-env-link"
                  onClick={() => onSelectCrew?.(jam.id, true)}
                  title={`Worktree 分支：${worktree.branch}（点击查看 Diff）`}
                >
                  <IconBranch size={11.5} />
                  <span className="composer-env-text">
                    {workspaceDisplayName ? `${workspaceDisplayName} · ` : 'Worktree · '}
                    {worktree.branch}
                  </span>
                  <span className="composer-env-dot" aria-hidden="true" />
                </button>
              ) : isSessionView || isCaptainMainView ? (
                <button
                  type="button"
                  className="composer-env-link"
                  disabled={bindingWorkspace}
                  onClick={() => void handleBindWorkspaceAction()}
                  title={
                    workspaceDisplayName
                      ? `${effectiveWorkspacePath}${workspaceBranch ? ` (${workspaceBranch})` : ''}（点击更换工作区目录）`
                      : '点击绑定本地项目目录'
                  }
                >
                  {workspaceBranch ? <IconBranch size={11.5} /> : <IconFolder size={11.5} />}
                  <span className="composer-env-text">
                    {workspaceDisplayName
                      ? `${workspaceDisplayName}${workspaceBranch ? ` · ${workspaceBranch}` : ''}`
                      : bindingWorkspace
                        ? '正在选择目录…'
                        : '未绑定工作区 · 点击选择'}
                  </span>
                  {workspaceDisplayName && <span className="composer-env-dot" aria-hidden="true" />}
                </button>
              ) : (
                workspaceDisplayName && (
                  <span
                    className="composer-env-link"
                    style={{ cursor: 'default' }}
                    title={effectiveWorkspacePath}
                  >
                    {workspaceBranch ? <IconBranch size={11.5} /> : <IconFolder size={11.5} />}
                    <span className="composer-env-text">
                      {workspaceDisplayName}
                      {workspaceBranch ? ` · ${workspaceBranch}` : ''}
                    </span>
                    <span className="composer-env-dot" aria-hidden="true" />
                  </span>
                )
              )}

              <div
                style={{
                  marginLeft: 'auto',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  flexShrink: 0,
                }}
              >
                {contextUtilPct !== null && contextUtilPct >= 65 && (
                  <span
                    className={`composer-ctx-text ${contextUtilPct >= 85 ? 'warn' : ''}`}
                    style={{ marginLeft: 0 }}
                    title={`上下文占用 ${contextUtilPct}%（${formatTokens(totalContextTokens)} tokens）`}
                  >
                    上下文 {contextUtilPct}%
                  </span>
                )}

                {isActiveCustomModel ? (
                  <span
                    className="composer-ctx-text"
                    style={{
                      marginLeft: 0,
                      color: 'var(--primary)',
                      fontWeight: 550,
                    }}
                    title={activeFamily.description || '内置 Pi 自定义模型引擎'}
                  >
                    Pi 引擎
                  </span>
                ) : isCrewView && (contextUtilPct === null || contextUtilPct < 65) ? (
                  <span
                    className="composer-ctx-text"
                    style={{ marginLeft: 0 }}
                    title="船员原生支持 /boost /swarm 等反重力官方指令与全部 Poteto 技能"
                  >
                    支持 /boost /swarm
                  </span>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </div>

      {fallbackLightbox &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="capy-genui-modal-overlay"
            role="dialog"
            aria-modal="true"
            aria-label={fallbackLightbox.alt || '图片预览'}
            onClick={() => setFallbackLightbox(null)}
          >
            <div className="capy-image-lightbox" onClick={(e) => e.stopPropagation()}>
              <div className="capy-genui-modal-head">
                <span className="genui-card-title">{fallbackLightbox.alt || '图片预览'}</span>
                <button
                  type="button"
                  className="genui-action-btn"
                  onClick={() => setFallbackLightbox(null)}
                >
                  <IconClose size={13} />
                  <span>关闭</span>
                </button>
              </div>
              <div className="capy-image-lightbox-body">
                <img
                  src={fallbackLightbox.src}
                  alt={fallbackLightbox.alt || '预览图片'}
                  className="capy-image-lightbox-img"
                />
              </div>
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
};

export const ChatPane = React.memo(ChatPaneInner);
