import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
import { bridge, type BridgeStatus, type StreamDelta, type StreamItem } from '../bridge';
import { formatAltShortcut, formatShortcut } from '../platform';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconAlertCircle,
  IconArrowDown,
  IconBranch,
  IconCheck,
  IconChevDown,
  IconChevLeft,
  IconChevRight,
  IconChevUp,
  IconClose,
  IconCloud,
  IconCopy,
  IconDiff,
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

export interface ChatPaneProps {
  jam: Jam;
  captain?: CaptainMeta | null;
  crewList?: Jam[];
  events: EventRecord[];
  delta?: StreamDelta;
  asks: PendingAsk[];
  worktree?: WorktreeRecord | null;
  settings: AppSettings | null;
  models: AntigravityModelInfo[];
  bridgeStatus: BridgeStatus;
  isCrewView?: boolean;
  workspaceBranch?: string | null;
  onBindWorkspace?: () => Promise<void> | void;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onBackToCaptain?: () => void;
  onOpenBridge?: (tab?: 'overview' | 'tasks' | 'drive') => void;
  onOpenNeedsYou?: () => void;
  onOpenSettings?: () => void;
  onReconnect?: () => void;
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

function findMentionAtCursor(
  value: string,
  cursorPos: number,
): { start: number; end: number; query: string } | null {
  const pos = Math.max(0, Math.min(cursorPos, value.length));
  const before = value.slice(0, pos);
  const match = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (!match) return null;
  const atOffset = before.lastIndexOf('@');
  if (atOffset < 0) return null;
  return { start: atOffset, end: pos, query: match[1] ?? '' };
}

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

const MessageAttachmentsRow: React.FC<{ attachments?: ChatAttachment[] }> = React.memo(
  ({ attachments }) => {
    if (!attachments || attachments.length === 0) return null;
    return (
      <div className="msg-files-row">
        {attachments.map((att, idx) => {
          const key = att.id || `${att.name}-${idx}`;
          if (att.kind === 'image' && att.data) {
            const mime = att.mimeType || 'image/png';
            const src = att.data.startsWith('data:') ? att.data : `data:${mime};base64,${att.data}`;
            return (
              <div key={key} className="msg-image-chip" title={att.name}>
                <img src={src} alt={att.name} className="msg-image-thumb" />
                <span className="msg-image-name">{att.name}</span>
              </div>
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

const StepDetailPanel: React.FC<{
  toolName?: string;
  thinkingText?: string;
  args?: unknown;
  output?: string;
  locations?: AskLocation[];
  isError?: boolean;
}> = React.memo(({ toolName, thinkingText, args, output, locations, isError }) => {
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
    isLong && !expandedFull ? `${fullText.slice(0, LONG_OUTPUT_PREVIEW_CHARS)}…` : fullText;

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
        <div className="step-detail-section">{displayedText}</div>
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
          <pre className={`step-output-pre ${expandedFull ? 'expanded' : ''}`}>{displayedText}</pre>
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

type TranscriptItem =
  | {
      kind: 'assistant_turn';
      key: string;
      events: EventRecord[];
      ts: string;
    }
  | {
      kind: 'single';
      key: string;
      event: EventRecord;
      ts: string;
      lastUserPrompt: string | null;
    };

function buildTranscriptItems(events: EventRecord[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let pendingAssistant: EventRecord[] = [];
  let lastUserPrompt: string | null = null;

  const flushAssistant = () => {
    if (pendingAssistant.length === 0) return;
    const first = pendingAssistant[0];
    items.push({
      kind: 'assistant_turn',
      key: `turn-${first.jamId}-${first.seq}`,
      events: pendingAssistant,
      ts: first.ts,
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
      if (mp?.actor?.type === 'user' && mp.text?.trim()) {
        lastUserPrompt = mp.text;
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
  status: 'thinking' | 'ok' | 'error' | 'aborted';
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

const AssistantTurnGroupRow: React.FC<{
  jamId: JamId;
  group: Extract<TranscriptItem, { kind: 'assistant_turn' }>;
  isLastTurn: boolean;
  toolResultsByCallId: Map<string, ToolResultWithLocations>;
  modelDisplayById: Map<string, string>;
  expandedSteps: Record<string, boolean>;
  onToggleStep: (key: string) => void;
  crewList?: Jam[];
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
}> = React.memo(
  ({
    jamId,
    group,
    isLastTurn,
    toolResultsByCallId,
    modelDisplayById,
    expandedSteps,
    onToggleStep,
    crewList,
    onSelectCrew,
  }) => {
  const firstEv = group.events[0];
  const anchorId = `ev-${jamId}-${firstEv.seq}`;
  const [copiedReply, setCopiedReply] = useState(false);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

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

  const groupKey = `${anchorId}:turn-steps`;
  const isGroupOpen = Boolean(expandedSteps[groupKey]);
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

  const hoistedCrews = useMemo(
    () => (onSelectCrew ? extractHoistedCrews(steps, crewList) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [crewList, onSelectCrew, group.events, toolResultsByCallId],
  );

  const renderStepStream = () => (
    <div className="capy-step-stream history">
      {steps.map((step) => {
        const open = Boolean(expandedSteps[step.key]);
        const expandable = Boolean(
          step.thinkingText || step.args || step.output || step.locations?.length,
        );
        const stepDur = formatDurationMs(step.durationMs);
        const isThink = step.kind === 'thinking';
        return (
          <div key={step.key} className="capy-step-entry">
            <div
              className={`capy-step-row ${expandable ? 'clickable' : 'static'} ${open ? 'open' : ''}`}
              onClick={() => expandable && onToggleStep(step.key)}
            >
              <span className="capy-step-title">
                {isThink
                  ? stepDur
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
              />
            )}
          </div>
        );
      })}
    </div>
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
            className={`turn-duration-trigger is-quiet-ops ${isGroupOpen ? 'open' : ''}`}
            disabled={!canExpandQuiet}
            onClick={() => canExpandQuiet && onToggleStep(groupKey)}
            title={canExpandQuiet ? '点击展开或收起后台操作详情' : undefined}
          >
            <span>{quietSummary}</span>
            {errorStepCount > 0 && (
              <span className="turn-duration-error">
                ，{errorStepCount} 项失败
                <span className="turn-error-dot" aria-hidden="true">✕</span>
              </span>
            )}
            {quietPreview && !isGroupOpen && (
              <span className="capy-quiet-ops-note">· {quietPreview}</span>
            )}
            {canExpandQuiet && (
              isGroupOpen ? <IconChevDown size={11} /> : <IconChevRight size={11} />
            )}
          </button>
          {isAbortedTurn && <span className="capy-aborted-badge">已中止</span>}

          {isGroupOpen && replyText && (
            <div className="capy-quiet-ops-note">{replyText}</div>
          )}
          {isGroupOpen && steps.length > 0 && renderStepStream()}
        </div>

        {renderHoistedCrewChips()}
      </div>
    );
  }

  return (
    <div id={anchorId} className={`agent-turn ${isLastTurn ? 'last-turn' : ''}`}>
      {(steps.length > 0 || durLabel || isAbortedTurn) && (
        <div className="turn-steps-wrap">
          {(steps.length > 0 || durLabel) && (
            <button
              type="button"
              className={`turn-duration-trigger ${isGroupOpen ? 'open' : ''}`}
              disabled={steps.length === 0}
              onClick={() => steps.length > 0 && onToggleStep(groupKey)}
              title={steps.length > 0 ? '点击查看或收起执行步骤' : undefined}
            >
              <span>
                {durLabel ? `耗时 ${durLabel}` : `已执行 ${steps.length} 步`}
              </span>
              {errorStepCount > 0 && (
                <span className="turn-duration-error">
                  ，{errorStepCount} 项失败
                  <span className="turn-error-dot" aria-hidden="true">✕</span>
                </span>
              )}
            </button>
          )}
          {isAbortedTurn && <span className="capy-aborted-badge">已中止</span>}

          {isGroupOpen && steps.length > 0 && renderStepStream()}
        </div>
      )}

      {renderHoistedCrewChips()}

      {replyText && <Markdown text={replyText} />}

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
      )}
    </div>
  );
});

const CrewCompletionCard: React.FC<{
  anchorId: string;
  payload: Partial<ThreadCompletionEventPayload>;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
}> = React.memo(({ anchorId, payload, onSelectCrew }) => {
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
          <Markdown text={summaryText} />
        </div>
      )}
    </div>
  );
});

const EventRow: React.FC<{
  jamId: JamId;
  event: EventRecord;
  lastUserPrompt: string | null;
  onRetryLastPrompt: (text: string) => void;
  onSelectCrew?: (crewJamId: JamId, openDiff?: boolean) => void;
  onOpenSettings?: () => void;
}> = React.memo(
  ({ jamId, event, lastUserPrompt, onRetryLastPrompt, onSelectCrew, onOpenSettings }) => {
    const anchorId = `ev-${jamId}-${event.seq}`;

    if (event.type === 'message') {
      const p = event.payload as Partial<MessageEventPayload> | undefined;
      if (!p) return null;
      const actor = p.actor;
      if (actor?.type === 'user') {
        return (
          <div id={anchorId} className="user-row">
            {p.text && <div className="user-capsule">{p.text}</div>}
            <MessageAttachmentsRow attachments={p.attachments} />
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
          {p.text && <Markdown text={p.text} />}
          <MessageAttachmentsRow attachments={p.attachments} />
        </div>
      );
    }

    if (event.type === 'thread_completion') {
      const p = event.payload as Partial<ThreadCompletionEventPayload> | undefined;
      if (!p) return null;
      return <CrewCompletionCard anchorId={anchorId} payload={p} onSelectCrew={onSelectCrew} />;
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
              {lastUserPrompt && (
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
// Interleaved Live Streaming Turn
// ============================================================================

const LiveStreamingTurn: React.FC<{
  jam: Jam;
  delta?: StreamDelta;
  expandedSteps: Record<string, boolean>;
  onToggleStep: (key: string) => void;
}> = React.memo(({ jam, delta, expandedSteps, onToggleStep }) => {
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

  const lastItem = items[items.length - 1];
  const startedAt = jam.activeRunStartedAt || jam.updatedAt;
  const tailIsActiveThinking = Boolean(
    lastItem &&
      (lastItem.kind === 'thinking' ||
        (lastItem.kind === 'tool' && isThinkingStep(lastItem.step) && lastItem.step.state === 'ACTIVE')),
  );
  const tailIsStreamingText = lastItem?.kind === 'text';

  return (
    <div className="agent-turn live-turn msg-enter">
      {/* Centered muted working header in pure Chinese */}
      <div className="live-working-header">
        <span>{startedAt ? '工作中 · 已耗时' : '工作中'}</span>
        {startedAt && <LiveTimer startedAt={startedAt} />}
      </div>

      {/* Borderless minimal vertical text stream */}
      <div className="capy-step-stream live">
        {items.map((item, idx) => {
          const isTail = idx === items.length - 1;

          if (item.kind === 'thinking') {
            const key = `live-think:${jam.id}:${item.id}`;
            const isOpen = Boolean(expandedSteps[key]);
            const clean = item.text.trim();
            const expandable = clean.length > 0;
            return (
              <div key={item.id} className="capy-step-entry">
                <div
                  className={`capy-step-row ${expandable ? 'clickable' : 'static'} ${isOpen ? 'open' : ''}`}
                  onClick={() => expandable && onToggleStep(key)}
                >
                  {isTail ? (
                    <span className="capy-thinking-pulse">思考中</span>
                  ) : (
                    <span className="capy-step-title">已思考</span>
                  )}
                </div>
                {isOpen && expandable && <StepDetailPanel thinkingText={clean} />}
              </div>
            );
          }

          if (item.kind === 'tool') {
            const step = item.step;
            const thinking = isThinkingStep(step);
            const isActive = step.state === 'ACTIVE';
            const isErr = step.state === 'ERROR';
            const key = `live-tool:${jam.id}:${item.id}`;
            const isOpen = Boolean(expandedSteps[key]);
            const dur = formatDurationMs(step.durationMs);
            const hasDetail = Boolean(
              step.output || step.parameters || (step.locations && step.locations.length > 0),
            );

            if (thinking) {
              return (
                <div key={item.id} className="capy-step-entry">
                  <div
                    className={`capy-step-row ${hasDetail ? 'clickable' : 'static'} ${isOpen ? 'open' : ''}`}
                    onClick={() => hasDetail && onToggleStep(key)}
                  >
                    {isActive && isTail ? (
                      <span className="capy-thinking-pulse">思考中</span>
                    ) : (
                      <span className="capy-step-title">
                        {dur ? `思考 ${dur}` : '已思考'}
                      </span>
                    )}
                  </div>
                  {isOpen && hasDetail && (
                    <StepDetailPanel
                      toolName={step.toolName}
                      args={step.parameters}
                      output={step.output}
                      locations={step.locations}
                      isError={isErr}
                    />
                  )}
                </div>
              );
            }

            const label =
              TOOL_LABELS[step.toolName ?? ''] ||
              step.toolName ||
              TOOL_LABELS[step.stepType] ||
              step.stepType ||
              '工具调用';
            const paramSummary = summarizeArgs(step.parameters, step.summary);

            return (
              <div key={item.id} className="capy-step-entry">
                <div
                  className={`capy-step-row ${hasDetail ? 'clickable' : 'static'} ${isOpen ? 'open' : ''}`}
                  onClick={() => hasDetail && onToggleStep(key)}
                >
                  <span className={`capy-step-title ${isActive ? 'is-active' : ''}`}>
                    {label}
                  </span>
                  {paramSummary && (
                    <span className="capy-step-target" title={paramSummary}>
                      {paramSummary}
                    </span>
                  )}
                  {dur && <span className="capy-step-dur">{dur}</span>}
                  {isErr && <span className="capy-step-err">失败</span>}
                </div>
                {isOpen && hasDetail && (
                  <StepDetailPanel
                    toolName={step.toolName}
                    args={step.parameters}
                    output={step.output}
                    locations={step.locations}
                    isError={isErr}
                  />
                )}
              </div>
            );
          }

          return (
            <div key={item.id} className="live-stream-text">
              <Markdown text={item.text} />
            </div>
          );
        })}

        {!tailIsActiveThinking && !tailIsStreamingText && (
          <div className="capy-step-entry">
            <div className="capy-step-row static">
              <span className="capy-thinking-pulse">
                {delta?.tool && items.length === 0 ? `思考中 · ${delta.tool.trim()}` : '思考中'}
              </span>
            </div>
          </div>
        )}
      </div>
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

export const ChatPane: React.FC<ChatPaneProps> = ({
  jam,
  captain = null,
  crewList = [],
  events,
  delta,
  asks,
  worktree,
  settings,
  models,
  bridgeStatus,
  isCrewView = false,
  workspaceBranch = null,
  onBindWorkspace,
  onSelectCrew,
  onBackToCaptain,
  onOpenBridge: _onOpenBridge,
  onOpenNeedsYou,
  onOpenSettings,
  onReconnect,
}) => {
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [isOnline, setIsOnline] = useState<boolean>(() => bridge.getState().isOnline);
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
  const [awaitingRunJams, setAwaitingRunJams] = useState<Record<string, boolean>>({});
  const [lastSentPromptByJam, setLastSentPromptByJam] = useState<Record<string, string>>({});
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);

  // Refs
  const paneRootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  const isNearBottomRef = useRef(true);
  const isProgrammaticScrollRef = useRef(false);
  const smoothScrollTimerRef = useRef<number | null>(null);
  const awaitingTimersRef = useRef<Record<string, number>>({});
  const awaitingAfterSeqRef = useRef<Record<string, number>>({});
  const prevJamStatusRef = useRef<Record<string, string>>({});

  const popoverContainerRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const mentionItemRefs = useRef<Record<number, HTMLButtonElement | null>>({});
  const minimapIdsRef = useRef<string[]>([]);
  const minimapSpyRafRef = useRef<number | null>(null);

  // Subscribe online status & pagination hasMore state
  useEffect(() => {
    setHasMoreOlder(bridge.hasMoreEvents(jam.id));
    return bridge.subscribe(() => {
      const st = bridge.getState();
      setIsOnline(st.isOnline);
      setHasMoreOlder(Boolean(st.eventsHasMore[jam.id]));
    });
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
      for (const t of Object.values(awaitingTimersRef.current)) {
        window.clearTimeout(t);
      }
      awaitingTimersRef.current = {};
    };
  }, []);

  const clearAwaitingRun = useCallback((targetId: string) => {
    if (awaitingTimersRef.current[targetId] !== undefined) {
      window.clearTimeout(awaitingTimersRef.current[targetId]);
      delete awaitingTimersRef.current[targetId];
    }
    delete awaitingAfterSeqRef.current[targetId];
    setAwaitingRunJams((prev) => {
      if (!prev[targetId]) return prev;
      const next = { ...prev };
      delete next[targetId];
      return next;
    });
  }, []);

  const scheduleAwaitingFallback = useCallback((targetId: string) => {
    if (awaitingTimersRef.current[targetId] !== undefined) {
      window.clearTimeout(awaitingTimersRef.current[targetId]);
    }
    awaitingTimersRef.current[targetId] = window.setTimeout(() => {
      delete awaitingTimersRef.current[targetId];
      delete awaitingAfterSeqRef.current[targetId];
      setAwaitingRunJams((prev) => {
        if (!prev[targetId]) return prev;
        const next = { ...prev };
        delete next[targetId];
        return next;
      });
    }, 6500);
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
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
          const cur = scrollRef.current;
          if (cur) {
            const dist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
            const near = dist < 36;
            isNearBottomRef.current = near;
            setShowScrollBottom(!near);
          }
        }, 420);
      } else {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, []);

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
      const ids = minimapIdsRef.current;
      if (!cur || ids.length < 2) return;
      const curDist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
      if (curDist < 36) {
        setActiveMinimapId(ids[ids.length - 1]);
        return;
      }
      const containerTop = cur.getBoundingClientRect().top + 56;
      let activeId = ids[0];
      for (const id of ids) {
        const node = document.getElementById(id);
        if (!node) continue;
        if (node.getBoundingClientRect().top <= containerTop) {
          activeId = id;
        } else {
          break;
        }
      }
      setActiveMinimapId(activeId);
    });
  }, []);

  const handleTranscriptWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0) {
      // User intentionally scrolled upward — immediately release auto-stick-to-bottom
      if (smoothScrollTimerRef.current !== null) {
        window.clearTimeout(smoothScrollTimerRef.current);
        smoothScrollTimerRef.current = null;
      }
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
    if (!draft) {
      el.style.height = '24px';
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

  // Track jam.status transitions for awaiting indicator
  useEffect(() => {
    const prevStatus = prevJamStatusRef.current[jam.id];
    prevJamStatusRef.current[jam.id] = jam.status;

    if (jam.status !== 'working') {
      setIsStopping(false);
    }

    if (jam.status === 'working' || jam.status === 'error' || jam.status === 'waiting') {
      clearAwaitingRun(jam.id);
      return;
    }

    if ((jam.status === 'idle' || jam.status === 'done') && awaitingRunJams[jam.id]) {
      const afterSeq = awaitingAfterSeqRef.current[jam.id] ?? 0;
      const hasReply = events.some(
        (ev) =>
          ev.seq > afterSeq &&
          (ev.type === 'assistant' || ev.type === 'error' || ev.type === 'thread_completion'),
      );
      if (prevStatus === 'working' || hasReply) {
        clearAwaitingRun(jam.id);
      }
    }
  }, [jam.id, jam.status, lastEventSeq, events, awaitingRunJams, clearAwaitingRun]);

  // Auto-scroll when near bottom (never fights active upward scroll or Minimap jump)
  const currentOptimisticList = optimisticMsgs[jam.id] ?? [];
  useEffect(() => {
    if (!isNearBottomRef.current || isProgrammaticScrollRef.current) return;
    scrollToBottom('auto');
  }, [
    jam.id,
    lastEventSeq,
    currentOptimisticList.length,
    delta?.streamItems?.length,
    delta?.text,
    delta?.thinking,
    delta?.tool,
    scrollToBottom,
  ]);

  // Native file drop listener via bridge.onFileDrop
  const addAttachmentsFromPaths = useCallback(async (paths: string[]) => {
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
        setAttachments((prev) => {
          if (prev.some((p) => p.path && p.path === att.path)) return prev;
          return [...prev, att];
        });
      } catch (err) {
        setSendError(
          `无法附加文件「${pathBasename(trimmed) || trimmed}」：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }, []);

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
  const anyPopoverOpen = modelPopoverOpen || attachMenuOpen || crewCapsuleOpen;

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
      }
    };
    document.addEventListener('mousedown', handleMouseDown);
    return () => document.removeEventListener('mousedown', handleMouseDown);
  }, [anyPopoverOpen]);

  // Role flags: standalone Session vs Captain main vs Crew
  const isSessionView = jam.role === 'session' || !captain;
  const isCaptainMainView = !isSessionView && !isCrewView;
  const allowNativeSwarm = isCrewView || isSessionView;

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
      if (targetCaptainId && info.captainId === targetCaptainId) {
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
  }, [isCrewView]);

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

  // @ Workspace file mention search (debounced)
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
    if (!mentionOpen) return;
    mentionItemRefs.current[activeMentionIdx]?.scrollIntoView({ block: 'nearest' });
  }, [activeMentionIdx, mentionOpen]);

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

  const waitingCrewItems = useMemo(() => {
    if (!isCaptainMainView) return [];
    return crewList.filter((c) => {
      if (c.status === 'archived') return false;
      const hasAsk = (liveAsksByJamId.get(c.id)?.length ?? 0) > 0;
      const isWorking = c.status === 'working' || c.status === 'waiting';
      const isReview =
        c.finalState === 'ready_for_review' || (c.status === 'done' && c.unread);
      return isWorking || hasAsk || isReview;
    });
  }, [crewList, isCaptainMainView, liveAsksByJamId]);

  const workingCrewCount = useMemo(
    () => waitingCrewItems.filter((c) => c.status === 'working').length,
    [waitingCrewItems],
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
    [jam.id, pendingQueueBusyId],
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
    async (overrideText?: string, overrideDelivery?: ChatDelivery) => {
      if (isCaptainPaused) {
        setSendError('船长当前已暂停，请先点击「恢复船长」后再发送消息。');
        return;
      }
      const text = (overrideText ?? draft).trim();
      const outgoingAttachments = overrideText ? [] : [...attachments];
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

      if (!overrideText) {
        setDraft('');
        setAttachments([]);
      }

      const optId = `opt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      // When queuing while working, item surfaces in the pending queue bar instead of duplicating in transcript
      const shouldShowOptimistic = !isWorkingNow || chosenDelivery === 'interrupt';
      if (shouldShowOptimistic) {
        setOptimisticMsgs((prev) => ({
          ...prev,
          [jam.id]: [
            ...(prev[jam.id] ?? []),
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
      if (text) {
        setLastSentPromptByJam((prev) => ({ ...prev, [jam.id]: text }));
      }
      if (!isWorkingNow) {
        awaitingAfterSeqRef.current[jam.id] = lastEventSeq;
        setAwaitingRunJams((prev) => ({ ...prev, [jam.id]: true }));
        scheduleAwaitingFallback(jam.id);
      }
      isNearBottomRef.current = true;
      scrollToBottom('auto');

      try {
        await bridge.sendMessage({
          jamId: jam.id,
          text,
          delivery: chosenDelivery,
          ...(outgoingAttachments.length > 0 ? { attachments: outgoingAttachments } : {}),
          model: effectiveModelId,
          acpThoughtLevel: acpThought,
          acpMode: currentModeValue,
        });
      } catch (err) {
        clearAwaitingRun(jam.id);
        if (shouldShowOptimistic) {
          setOptimisticMsgs((prev) => ({
            ...prev,
            [jam.id]: (prev[jam.id] ?? []).filter((m) => m.id !== optId),
          }));
        }
        if (!overrideText) {
          setDraft(text);
          setAttachments(outgoingAttachments);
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
      scheduleAwaitingFallback,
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
    } catch (err) {
      setIsStopping(false);
      setSendError(err instanceof Error ? err.message : '停止当前回合失败');
    }
  }, [jam.id, isStopping]);

  const handleRetryLastPrompt = useCallback(
    (text: string) => {
      void handleSend(text, 'queue');
    },
    [handleSend],
  );

  const fillDraftAndFocus = useCallback((text: string) => {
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
  }, []);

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
    setDraft(val);

    const slashMatch = findSlashCommandAtStart(val);
    if (slashMatch) {
      setSlashOpen(true);
      setSlashQuery(slashMatch.query);
      setMentionOpen(false);
      return;
    }
    setSlashOpen(false);

    const mentionMatch = findMentionAtCursor(val, cursor);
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

  const applyMentionFile = (file: WorkspaceFileEntry) => {
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const match = findMentionAtCursor(draft, cursor);
    const relLabel = file.path;
    if (match) {
      const next = `${draft.slice(0, match.start)}@${relLabel} ${draft.slice(match.end)}`;
      setDraft(next);
      const nextPos = match.start + relLabel.length + 2;
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextPos, nextPos);
      });
    } else {
      setDraft((prev) => `${prev}${prev && !prev.endsWith(' ') ? ' ' : ''}@${relLabel} `);
    }
    setMentionOpen(false);
    setMentionQuery('');

    if (!file.isDir) {
      const fullPath =
        /^[A-Za-z]:[\\/]|^\//.test(file.path) || !effectiveWorkspacePath
          ? file.path
          : `${effectiveWorkspacePath.replace(/[\\/]+$/, '')}\\${file.path.replace(/\//g, '\\')}`;
      void addAttachmentsFromPaths([fullPath]);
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
    for (const file of imageFiles) {
      try {
        const b64 = await readFileAsBase64(file);
        const name = file.name || `截图-${new Date().toLocaleTimeString('zh-CN', { hour12: false }).replace(/:/g, '')}.png`;
        setAttachments((prev) => [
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
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      try {
        const b64 = await readFileAsBase64(file);
        setAttachments((prev) => [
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

    if (mentionOpen && mentionFiles.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i + 1) % mentionFiles.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveMentionIdx((i) => (i - 1 + mentionFiles.length) % mentionFiles.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = mentionFiles[activeMentionIdx];
        if (item) applyMentionFile(item);
        return;
      }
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

  const minimapEntries = useMemo(() => {
    const entries: Array<{ id: string; kind: 'user' | 'assistant'; label: string }> = [];
    for (const item of transcriptItems) {
      if (item.kind === 'assistant_turn') {
        const first = item.events[0];
        if (!first) continue;
        let preview = '助手回复';
        for (const ev of item.events) {
          const p = ev.payload as ExtendedAssistantPayload | undefined;
          const textBlock = p?.blocks?.find((b) => b?.type === 'text' && b.text?.trim());
          if (textBlock && textBlock.type === 'text') {
            const clean = textBlock.text.replace(/^\[SILENT\]\s*/i, '');
            preview = stripMarkdownForPreview(clean, 44) || preview;
            break;
          }
        }
        entries.push({
          id: `ev-${jam.id}-${first.seq}`,
          kind: 'assistant',
          label: preview,
        });
      } else if (item.event.type === 'message') {
        const p = item.event.payload as Partial<MessageEventPayload> | undefined;
        if (p?.actor?.type === 'user') {
          entries.push({
            id: `ev-${jam.id}-${item.event.seq}`,
            kind: 'user',
            label: stripMarkdownForPreview(p.text || '用户消息', 44) || '用户消息',
          });
        }
      }
    }
    return entries;
  }, [transcriptItems, jam.id]);

  // Keep minimap anchor IDs synced for scroll-spy highlighting
  useEffect(() => {
    minimapIdsRef.current = minimapEntries.map((e) => e.id);
    if (minimapEntries.length >= 2 && isNearBottomRef.current) {
      setActiveMinimapId(minimapEntries[minimapEntries.length - 1].id);
    }
  }, [minimapEntries]);

  // Minimap jump: disengage auto-scroll & pause programmatic lock during smooth scroll so streaming deltas never pull back
  const jumpToAnchor = useCallback((anchorId: string) => {
    const el = document.getElementById(anchorId);
    if (!el) return;
    setActiveMinimapId(anchorId);
    isNearBottomRef.current = false;
    isProgrammaticScrollRef.current = true;
    setShowScrollBottom(true);
    if (smoothScrollTimerRef.current !== null) {
      window.clearTimeout(smoothScrollTimerRef.current);
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    smoothScrollTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      smoothScrollTimerRef.current = null;
      const cur = scrollRef.current;
      if (cur) {
        const dist = cur.scrollHeight - cur.scrollTop - cur.clientHeight;
        const near = dist < 36;
        isNearBottomRef.current = near;
        setShowScrollBottom(!near);
      }
    }, 650);
  }, []);

  const pendingQueue: PendingQueueItem[] = jam.pendingQueue ?? [];

  const unmatchedOptimistic = useMemo(() => {
    return currentOptimisticList.filter((opt) => {
      if (pendingQueue.some((q) => q.text.trim() === opt.text.trim())) {
        return false;
      }
      return !events.some((ev) => {
        if (ev.seq <= opt.afterSeq || ev.type !== 'message') return false;
        const p = ev.payload as Partial<MessageEventPayload> | undefined;
        return p?.actor?.type === 'user' && (p.text ?? '').trim() === opt.text.trim();
      });
    });
  }, [currentOptimisticList, events, pendingQueue]);

  const toggleStep = useCallback((key: string) => {
    setExpandedSteps((prev) => ({ ...prev, [key]: !prev[key] }));
  }, []);

  const hasConversationContent = transcriptItems.length > 0;
  const isWorking = jam.status === 'working';
  const showAwaitingShimmer = !isWorking && Boolean(awaitingRunJams[jam.id]);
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
          for (let i = 0; i < files.length; i++) {
            const f = files[i];
            if (f.type.startsWith('image/')) {
              void readFileAsBase64(f).then((b64) => {
                setAttachments((prev) => [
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
      {/* Connection / Offline Banners */}
      {!isOnline && (
        <div className="offline-banner">
          <span className="offline-banner-text">
            <IconAlertCircle size={13} />
            <span>当前网络已离线，恢复连接后将自动同步状态。</span>
          </span>
        </div>
      )}

      {(bridgeStatus === 'reconnecting' || bridgeStatus === 'error') && (
        <div className="header-error-banner">
          <span className="header-error-banner-text">
            <IconAlertCircle size={13} />
            <span>
              {bridgeStatus === 'reconnecting'
                ? '正在重新连接本地 Captain 服务…'
                : '与本地 Captain 服务连接中断'}
            </span>
          </span>
          {onReconnect && (
            <div className="header-error-banner-actions">
              <button type="button" className="btn sm" onClick={onReconnect}>
                <IconRefresh size={12} />
                <span>重新连接</span>
              </button>
            </div>
          )}
        </div>
      )}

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

            {transcriptItems.map((item, idx) => {
              const prevItem = idx > 0 ? transcriptItems[idx - 1] : null;
              const showTimeDivider =
                !prevItem ||
                Math.abs(Date.parse(item.ts) - Date.parse(prevItem.ts)) > 10 * 60 * 1000;
              const isLastTurn = idx === transcriptItems.length - 1;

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
                      group={item}
                      isLastTurn={isLastTurn}
                      toolResultsByCallId={toolResultsByCallId}
                      modelDisplayById={modelDisplayById}
                      expandedSteps={expandedSteps}
                      onToggleStep={toggleStep}
                      crewList={isCaptainMainView ? crewList : undefined}
                      onSelectCrew={isCaptainMainView ? onSelectCrew : undefined}
                    />
                  ) : (
                    <EventRow
                      jamId={jam.id}
                      event={item.event}
                      lastUserPrompt={item.lastUserPrompt ?? lastSentPromptByJam[jam.id] ?? null}
                      onRetryLastPrompt={handleRetryLastPrompt}
                      onSelectCrew={onSelectCrew}
                      onOpenSettings={onOpenSettings}
                    />
                  )}
                </React.Fragment>
              );
            })}

            {/* Honest Empty Guidance State */}
            {!hasConversationContent &&
              unmatchedOptimistic.length === 0 &&
              !isWorking &&
              !showAwaitingShimmer &&
              (isSessionView ? (
                <div className="captain-empty-hero">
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
                <MessageAttachmentsRow attachments={opt.attachments} />
                {opt.delivery === 'interrupt' && (
                  <span className="user-meta">打断发送</span>
                )}
              </div>
            ))}

            {/* Awaiting Server Start Shimmer */}
            {showAwaitingShimmer && (
              <div className="agent-turn live-turn msg-enter">
                <div className="live-working-header">
                  <span>工作中</span>
                </div>
                <div className="capy-step-stream live">
                  <div className="capy-step-entry">
                    <div className="capy-step-row static">
                      <span className="capy-thinking-pulse">思考中</span>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* Chronological Interleaved Live Streaming Turn */}
            {isWorking && (
              <LiveStreamingTurn
                jam={jam}
                delta={delta}
                expandedSteps={expandedSteps}
                onToggleStep={toggleStep}
              />
            )}

            {/* Centered Waiting Banner in Pure Chinese when Crew is active or needs attention */}
            {isCaptainMainView && waitingCrewItems.length > 0 && (
              <div className="waiting-on-banner">
                <DotMatrix3x3 small />
                <span>等待船员</span>
                {waitingCrewItems.slice(0, 3).map((crew, idx) => (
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
                {waitingCrewItems.length > 3 && (
                  <span className="waiting-on-sep">等 {waitingCrewItems.length} 项</span>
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
          {(showScrollBottom || waitingCrewItems.length > 0) && (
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

              {waitingCrewItems.length > 0 && (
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
                        : `${waitingCrewItems.length} 个船员待关注，点击展开列表`
                    }
                  >
                    <DotMatrix3x3 small />
                    <span className="crew-mini-count">{waitingCrewItems.length}</span>
                    <IconChevUp size={12} className={`crew-mini-chev ${crewCapsuleOpen ? 'open' : ''}`} />
                  </button>

                  {crewCapsuleOpen && (
                    <div className="crew-mini-popover" role="dialog" aria-label="活跃船员列表">
                      <div className="crew-mini-popover-list">
                        {waitingCrewItems.map((crew) => {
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
                                <span className="crew-mini-tag ok">待验收</span>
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
                    <div className="acp-permission-prompt">{focusedAsk.description}</div>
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
                                {isPrimaryApprove && <kbd className="ask-kbd">Alt+1</kbd>}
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
                            <kbd className="ask-kbd">Alt+1</kbd>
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
                        <kbd className="ask-kbd">Alt+1</kbd>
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

            {/* Floating Overlays: @ Workspace File Mention Menu */}
            {mentionOpen && (
              <div
                className="mention-popup"
                role="listbox"
                aria-label={!isSessionView && isUsingDriveOnly ? '引用 Drive 文件' : '引用工作区文件'}
              >
                <div className="popover-section-label">
                  {!isSessionView && isUsingDriveOnly
                    ? 'Drive 文件'
                    : `工作区文件${workspaceDisplayName ? ` · ${workspaceDisplayName}` : ''}`}
                </div>
                {mentionLoading ? (
                  <div className="model-popover-empty">检索文件中…</div>
                ) : mentionFiles.length === 0 ? (
                  <div className="model-popover-empty">未找到匹配文件</div>
                ) : (
                  <div className="mention-popup-list">
                    {mentionFiles.map((file, idx) => (
                      <button
                        key={file.path}
                        ref={(el) => {
                          mentionItemRefs.current[idx] = el;
                        }}
                        type="button"
                        className={`mention-item ${idx === activeMentionIdx ? 'active' : ''}`}
                        onMouseEnter={() => setActiveMentionIdx(idx)}
                        onClick={() => applyMentionFile(file)}
                      >
                        {file.isDir ? <IconFolder size={13} /> : <IconFile size={13} />}
                        <span className="mention-item-path mask-fade-r">{file.path}</span>
                        {file.size ? (
                          <span className="mention-item-size">{formatBytes(file.size)}</span>
                        ) : null}
                      </button>
                    ))}
                  </div>
                )}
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
                          <img src={imgSrc} alt={att.name} className="composer-attach-thumb" />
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
                        <>
                          <button
                            type="button"
                            className="btn sm primary"
                            disabled={isSubmitting}
                            onClick={() => void handleSend(undefined, 'queue')}
                            title="加入待发队列，待本轮完成后自动发送 (Enter)"
                          >
                            <IconSend size={12} />
                            <span>排队待发</span>
                          </button>
                          <button
                            type="button"
                            className="btn sm"
                            disabled={isSubmitting}
                            onClick={() => void handleSend(undefined, 'interrupt')}
                            title={`中止当前回合并立即发送 (${formatAltShortcut('Enter')} / ${formatShortcut('Enter')})`}
                          >
                            <span>打断并发送</span>
                          </button>
                        </>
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
    </section>
  );
};
