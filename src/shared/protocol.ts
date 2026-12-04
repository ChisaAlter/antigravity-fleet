/**
 * Shared protocol & domain contract for agy-captain (v3).
 * Pure Captain + Crew + Official Antigravity ACP contract.
 * Zero runtime dependencies — consumed by UI and desktop bridge.
 */

// ---------------------------------------------------------------------------
// Core Identifiers / Enums
// ---------------------------------------------------------------------------

export type JamId = string;
export type CaptainId = JamId;
export type ThreadCode = string; // e.g. "CAP-1", "CREW-1", "THR-1"
export type TaskId = string;
export type TaskCode = string; // e.g. "TSK-1"
export type WorktreeId = string;
export type AskId = string;
export type EventId = string;

/** Jam role: persistent Captain, dispatched Crew, or standalone Session. */
export type JamRole = 'captain' | 'crew' | 'session';

/** How a Jam's current title was determined (manual titles are never overwritten). */
export type TitleSource = 'default' | 'prompt_preview' | 'acp_auto' | 'manual';

/** Lifecycle status of a Jam thread (1:1 aligned with Go store v3). */
export type JamStatus =
  | 'idle'
  | 'working'
  | 'waiting'
  | 'done'
  | 'error'
  | 'archived';

/** Official Antigravity ACP permission/execution mode. */
export type AcpMode = 'default' | 'accept-edits' | 'auto' | 'plan';

/** Official Antigravity ACP reasoning / thought level. */
export type AcpThoughtLevel = 'low' | 'medium' | 'high' | 'xhigh';

/** Specialized crew dispatch role (v5). */
export type CrewRole = 'coder' | 'explorer' | 'reviewer' | 'architect';

/** Dynamic difficulty tier for Captain crew dispatch routing. */
export type CrewDifficultyTier = 'standard' | 'complex';

export interface OrchestratorConfig {
  planner: string;
  executor: string;
}

export const ORCHESTRATOR_PLANNER_FAMILY_IDS = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'claude-opus-5-5',
] as const;

export const ORCHESTRATOR_EXECUTOR_FAMILY_IDS = [
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'claude-sonnet-5-5',
] as const;

export const DEFAULT_ORCHESTRATOR_CONFIG: OrchestratorConfig = {
  planner: 'gemini-4-neon-high',
  executor: 'gemini-4-hydrogen-high',
};

export function isOrchestratorModelId(modelId?: string | null): boolean {
  return (modelId ?? '').trim().toLowerCase().startsWith('gemini-pro-orchestrator');
}

/** Crew execution placement target (v5). */
export type CrewExecutionTarget = 'local' | 'lightweight' | 'remote_ssh';

/** WorkflowPolicy independent review gate enforcement mode (v5). */
export type ReviewGateMode = 'off' | 'recommend' | 'strict';

/** WorktreeRecord independent review gate status (v5). */
export type WorktreeReviewStatus = 'none' | 'running' | 'passed' | 'issues';

/** Worktree review action kind triggered by `worktree.review` (v5). */
export type WorktreeReviewKind = 'thermos' | 'interrogate' | 'deslop';

/** Unified skill catalog source (v5). */
export type SkillSource = 'drive' | 'pstack' | 'global';

/** Unified skill catalog category (v5). */
export type SkillCategory = 'workflow' | 'review' | 'research' | 'principle' | 'custom';

/** Remote SSH ACP node configuration stored in AppSettings (v5). */
export interface RemoteSSHNodeConfig {
  enabled: boolean;
  label?: string;
  host: string;
  port?: number;
  identityFile?: string;
  remoteBin?: string;
  remoteWorkspace?: string;
}

/** Per-crew model, thought level, permission mode, and execution target profile (v5). */
export interface CrewModelProfile {
  model?: string;
  thoughtLevel?: AcpThoughtLevel;
  mode?: AcpMode;
  executionTarget?: CrewExecutionTarget;
}

/** Captain dynamic difficulty tier routing configuration. */
export interface CrewDifficultyRouting {
  enabled: boolean;
  standard?: CrewModelProfile;
  complex?: CrewModelProfile;
}

export const CREW_TIER_META: Record<
  CrewDifficultyTier,
  { label: string; short: string; desc: string }
> = {
  standard: {
    label: '常规档',
    short: '常规',
    desc: '常规高效分档：优先节省额度与提升响应速度',
  },
  complex: {
    label: '高难档',
    short: '攻坚',
    desc: '高难攻坚分档：用于复杂架构、并发排障与深度审查',
  },
};

/** Default crew profile, difficulty routing, and optional per-role profile overrides (v5). */
export interface CrewDefaultsConfig {
  defaultProfile?: CrewModelProfile;
  difficultyRouting?: CrewDifficultyRouting;
  roleProfiles?: Partial<Record<CrewRole, CrewModelProfile>>;
}

/** Poteto-aligned engineering workflow orchestration & review gate policy (v5). */
export interface WorkflowPolicy {
  enabled: boolean;
  designBeforeComplexCode: boolean;
  blastRadiusBeforeCriticalEdit: boolean;
  autoDeslopBeforeReport: boolean;
  reviewGateMode: ReviewGateMode;
  enableDecisionTrail: boolean;
}

/** Read-only local pstack plugin detection metadata (v5). */
export interface PstackStatus {
  detected: boolean;
  version?: string;
  skillsDir?: string;
  skillCount: number;
}

/** Crew dispatch policy configured in AppSettings. */
export type DispatchMode = 'auto_async' | 'confirm';

/** Desktop & UI theme preference. */
export type ThemePreference = 'system' | 'light' | 'dark';

/**
 * How a user or system message is delivered to a working Jam.
 * Note: legacy fake 'steer' mode has been abolished — ACP only supports 'queue' | 'interrupt'.
 */
export type ChatDelivery = 'queue' | 'interrupt';

/**
 * Alias for `ChatDelivery` (`'queue' | 'interrupt'`).
 * Legacy fake `'steer'` mode has been completely removed.
 */
export type DeliveryMode = ChatDelivery;

/** CaptainTask lifecycle status. */
export type TaskStatus =
  | 'todo'
  | 'in_progress'
  | 'waiting'
  | 'needs_you'
  | 'in_review'
  | 'done'
  | 'canceled';

/** CaptainTask priority level. */
export type TaskPriority = 'urgent' | 'high' | 'normal' | 'low';

/** PendingAsk interactive request kind. */
export type PendingAskKind = 'permission' | 'dispatch_confirm' | 'clarify';

/** PendingAsk lifecycle status. */
export type PendingAskStatus = 'live' | 'answered' | 'dismissed';

/** Captain Drive 6-category file classification. */
export type DriveCategory =
  | 'agents'
  | 'crew'
  | 'notes'
  | 'digest'
  | 'skills'
  | 'reports'
  | 'other';

/** Git worktree lifecycle status. */
export type WorktreeStatus = 'active' | 'merged' | 'discarded' | 'orphaned';

/** Git worktree merge strategy. */
export type MergeStrategy = 'merge' | 'squash';

/** Native desktop shortcut actions forwarded from MyGo (`captain-shortcut`). */
export type ShortcutAction =
  | 'command-palette'
  | 'new-thread'
  | 'toggle-sidebar'
  | 'open-settings'
  | 'toggle-shortcuts';

export interface NativeShortcutEvent {
  action: ShortcutAction;
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface NativeFileDropEvent {
  paths: string[];
  x?: number;
  y?: number;
}

// ---------------------------------------------------------------------------
// Settings & Model Defaults (aligned with Go store v3 constants)
// ---------------------------------------------------------------------------

export const DEFAULT_MODEL = 'gemini-4-neon-high';
export const DEFAULT_THOUGHT_LEVEL = 'high';
export const DEFAULT_MODE: AcpMode = 'accept-edits';
export const DEFAULT_DISPATCH_MODE: DispatchMode = 'auto_async';
export const DEFAULT_THEME: ThemePreference = 'system';
export const DEFAULT_MAX_CREW = 3;
export const MAX_CONCURRENT_CREW_LIMIT = 12;
export const DEFAULT_COMPACT_AT = 400000;

export const DEFAULT_CREW_MODEL = 'gemini-4-hydrogen-high';
export const DEFAULT_COMPLEX_CREW_MODEL = 'gemini-4-neon-high';
export const CAPTAIN_ALIAS_MAX_LEN = 48;
export const SESSION_TITLE_MAX_LEN = 48;

// ---------------------------------------------------------------------------
// Custom Models (Pi Agent OpenAI / Anthropic Compatible Endpoints, v6)
// ---------------------------------------------------------------------------

export type CustomModelProtocol = 'openai' | 'anthropic';

export type PiRuntimeSource = 'global' | 'bundled' | 'none';

export interface CustomModelConfig {
  id: string;
  name: string;
  protocol: CustomModelProtocol;
  baseUrl: string;
  apiKey: string;
  hasApiKey?: boolean;
  apiKeyHint?: string;
  clearApiKey?: boolean;
  modelId: string;
  contextWindow?: number;
  supportsThinking?: boolean;
  enabled: boolean;
}

export interface CustomModelTestResult {
  ok: boolean;
  latencyMs?: number;
  preview?: string;
  error?: string;
}

export const CUSTOM_MODEL_PREFIX = 'custom:';
export const CUSTOM_MODEL_GROUP = '自定义模型 (Pi)' as const;

export function parseCustomModelId(model?: string | null): string | null {
  const trimmed = (model ?? '').trim();
  if (!trimmed.startsWith(CUSTOM_MODEL_PREFIX)) return null;
  const id = trimmed.slice(CUSTOM_MODEL_PREFIX.length).trim();
  return id.length > 0 ? id : null;
}

export function isCustomModelId(model?: string | null): boolean {
  return parseCustomModelId(model) !== null;
}

export function formatCustomModelId(id: string): string {
  const trimmed = (id ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(CUSTOM_MODEL_PREFIX)) {
    const raw = trimmed.slice(CUSTOM_MODEL_PREFIX.length).trim();
    return raw ? `${CUSTOM_MODEL_PREFIX}${raw}` : '';
  }
  return `${CUSTOM_MODEL_PREFIX}${trimmed}`;
}

// ---------------------------------------------------------------------------
// Captain Avatar Presets & Spec Parsing (16 Fleet/Engineering Semantic Icons)
// ---------------------------------------------------------------------------

export type AvatarIconKey =
  | 'helm'
  | 'compass'
  | 'anchor'
  | 'orbit'
  | 'spark'
  | 'beacon'
  | 'radar'
  | 'shield'
  | 'terminal'
  | 'cpu'
  | 'rocket'
  | 'bolt'
  | 'branch'
  | 'layers'
  | 'cube'
  | 'telescope';

export interface AvatarPreset {
  id: AvatarIconKey;
  label: string;
  icon: AvatarIconKey;
  color: string;
  bg: string;
}

export const AVATAR_PRESETS: AvatarPreset[] = [
  {
    id: 'helm',
    label: '深海舵轮',
    icon: 'helm',
    color: '#1A73E8',
    bg: 'rgba(26, 115, 232, 0.12)',
  },
  {
    id: 'compass',
    label: '青松罗盘',
    icon: 'compass',
    color: '#188038',
    bg: 'rgba(24, 128, 56, 0.12)',
  },
  {
    id: 'anchor',
    label: '琥珀船锚',
    icon: 'anchor',
    color: '#D97706',
    bg: 'rgba(217, 119, 6, 0.12)',
  },
  {
    id: 'orbit',
    label: '星轨靛蓝',
    icon: 'orbit',
    color: '#5E35B1',
    bg: 'rgba(94, 53, 177, 0.12)',
  },
  {
    id: 'spark',
    label: '绯红星芒',
    icon: 'spark',
    color: '#D93025',
    bg: 'rgba(217, 48, 37, 0.12)',
  },
  {
    id: 'beacon',
    label: '灯塔信标',
    icon: 'beacon',
    color: '#0284C7',
    bg: 'rgba(2, 132, 199, 0.12)',
  },
  {
    id: 'radar',
    label: '声呐雷达',
    icon: 'radar',
    color: '#0D9488',
    bg: 'rgba(13, 148, 136, 0.12)',
  },
  {
    id: 'shield',
    label: '护卫盾牌',
    icon: 'shield',
    color: '#2563EB',
    bg: 'rgba(37, 99, 235, 0.12)',
  },
  {
    id: 'terminal',
    label: '舰桥终端',
    icon: 'terminal',
    color: '#334155',
    bg: 'rgba(51, 65, 85, 0.12)',
  },
  {
    id: 'cpu',
    label: '算力核心',
    icon: 'cpu',
    color: '#7C3AED',
    bg: 'rgba(124, 58, 237, 0.12)',
  },
  {
    id: 'rocket',
    label: '跃迁推进',
    icon: 'rocket',
    color: '#E11D48',
    bg: 'rgba(225, 29, 72, 0.12)',
  },
  {
    id: 'bolt',
    label: '高能脉冲',
    icon: 'bolt',
    color: '#CA8A04',
    bg: 'rgba(202, 138, 4, 0.12)',
  },
  {
    id: 'branch',
    label: '航线分支',
    icon: 'branch',
    color: '#059669',
    bg: 'rgba(5, 150, 105, 0.12)',
  },
  {
    id: 'layers',
    label: '架构栈层',
    icon: 'layers',
    color: '#4F46E5',
    bg: 'rgba(79, 70, 229, 0.12)',
  },
  {
    id: 'cube',
    label: '模块容器',
    icon: 'cube',
    color: '#EA580C',
    bg: 'rgba(234, 88, 12, 0.12)',
  },
  {
    id: 'telescope',
    label: '深空观测',
    icon: 'telescope',
    color: '#0891B2',
    bg: 'rgba(8, 145, 178, 0.12)',
  },
];

const AVATAR_PRESET_MAP = new Map<string, AvatarPreset>(
  AVATAR_PRESETS.map((p) => [p.id, p]),
);

export type CaptainAvatarSpec =
  | { kind: 'preset'; id: AvatarIconKey; preset: AvatarPreset }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'initial'; text?: string }
  | { kind: 'asset'; filename: string; url: string };

function countAvatarGraphemes(text: string): number {
  if (!text) return 0;
  try {
    if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
      const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
      let count = 0;
      for (const _ of seg.segment(text)) {
        count += 1;
        if (count > 3) break;
      }
      return count;
    }
  } catch {
    // fallback below
  }
  return Array.from(text).length;
}

function isSafeAvatarAssetFilename(filename: string): boolean {
  if (!filename || filename.length > 128) return false;
  if (filename.includes('..') || /[\\/?#\s]/.test(filename)) return false;
  return /^[a-zA-Z0-9._-]+$/.test(filename);
}

/**
 * Parse a persisted Captain `avatar` spec string while remaining 100% backward-compatible
 * with legacy preset keys, `'🧭'`, `'initial'`, short emojis, and prefixed forms
 * (`preset:<id>`, `emoji:<char>`, `initial:<text>`, `asset:<filename>`).
 */
export function parseCaptainAvatarSpec(raw?: string | null): CaptainAvatarSpec {
  const trimmed = (raw ?? '').trim();
  const defaultPreset = AVATAR_PRESETS[0];

  if (!trimmed || trimmed === '🧭') {
    return { kind: 'preset', id: defaultPreset.id, preset: defaultPreset };
  }

  if (trimmed.startsWith('preset:')) {
    const id = trimmed.slice('preset:'.length).trim();
    const matched = AVATAR_PRESET_MAP.get(id) ?? defaultPreset;
    return { kind: 'preset', id: matched.id, preset: matched };
  }

  const directPreset = AVATAR_PRESET_MAP.get(trimmed);
  if (directPreset) {
    return { kind: 'preset', id: directPreset.id, preset: directPreset };
  }

  if (trimmed.startsWith('asset:')) {
    const filename = trimmed.slice('asset:'.length).trim();
    if (isSafeAvatarAssetFilename(filename)) {
      return {
        kind: 'asset',
        filename,
        url: `/api/avatars/${encodeURIComponent(filename)}`,
      };
    }
    return { kind: 'preset', id: defaultPreset.id, preset: defaultPreset };
  }

  if (trimmed === 'initial') {
    return { kind: 'initial' };
  }
  if (trimmed.startsWith('initial:')) {
    const text = trimmed.slice('initial:'.length).trim();
    return text ? { kind: 'initial', text } : { kind: 'initial' };
  }

  if (trimmed.startsWith('emoji:')) {
    const emoji = trimmed.slice('emoji:'.length).trim();
    if (emoji) {
      return { kind: 'emoji', emoji };
    }
    return { kind: 'preset', id: defaultPreset.id, preset: defaultPreset };
  }

  const graphemeCount = countAvatarGraphemes(trimmed);
  if (
    graphemeCount >= 1 &&
    graphemeCount <= 2 &&
    trimmed.length <= 16 &&
    !/\s/.test(trimmed)
  ) {
    return { kind: 'emoji', emoji: trimmed };
  }

  return { kind: 'initial' };
}

export function findAvatarPreset(avatar?: string | null): AvatarPreset {
  const spec = parseCaptainAvatarSpec(avatar);
  return spec.kind === 'preset' ? spec.preset : AVATAR_PRESETS[0];
}

// ---------------------------------------------------------------------------
// ACP Commands, Config Options & Antigravity Model Catalog
// ---------------------------------------------------------------------------

export interface AcpCommand {
  name: string;
  description?: string;
}

export interface ConfigOptionChoice {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOptionSnapshot {
  id: string;
  name: string;
  category?: string;
  type?: string;
  currentValue: string;
  options: ConfigOptionChoice[];
}

export type AntigravityModelGroup =
  | 'Orchestrator'
  | 'Gemini 4'
  | 'Gemini 3.8'
  | 'Partner'
  | 'Antigravity'
  | typeof CUSTOM_MODEL_GROUP;

export const MODEL_GROUP_ORDER: AntigravityModelGroup[] = [
  'Orchestrator',
  'Gemini 4',
  'Gemini 3.8',
  'Partner',
  'Antigravity',
  CUSTOM_MODEL_GROUP,
];

export interface AntigravityModelInfo {
  id: string;
  displayName: string;
  name?: string;
  group: AntigravityModelGroup | string;
  reasoning?: string;
  description?: string;
  supportsThinking?: boolean;
  contextWindow?: number;
  isCustom?: boolean;
  protocol?: CustomModelProtocol;
  customModelId?: string;
}

/**
 * Convert enabled CustomModelConfig entries into standard AntigravityModelInfo items
 * so every model picker across the app can consume them uniformly.
 */
export function buildCustomModelInfos(
  customModels?: CustomModelConfig[],
): AntigravityModelInfo[] {
  if (!customModels || customModels.length === 0) return [];
  const result: AntigravityModelInfo[] = [];
  const seen = new Set<string>();
  for (const cfg of customModels) {
    if (!cfg || cfg.enabled === false) continue;
    const id = formatCustomModelId(cfg.id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = (cfg.name || cfg.modelId || cfg.id).trim();
    const protocolLabel = cfg.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI';
    const descParts = [protocolLabel, (cfg.modelId || '').trim()].filter(Boolean);
    result.push({
      id,
      displayName: label,
      name: label,
      group: CUSTOM_MODEL_GROUP,
      ...(cfg.supportsThinking ? { reasoning: 'high' } : {}),
      ...(descParts.length > 0 ? { description: descParts.join(' · ') } : {}),
      supportsThinking: cfg.supportsThinking,
      contextWindow: cfg.contextWindow && cfg.contextWindow > 0 ? cfg.contextWindow : 128000,
      isCustom: true,
      protocol: cfg.protocol,
      customModelId: cfg.modelId,
    });
  }
  return result;
}

/**
 * Merge official Antigravity models with enabled user-configured Pi custom models.
 */
export function mergeModelsWithCustom(
  officialModels: AntigravityModelInfo[],
  customModels?: CustomModelConfig[],
): AntigravityModelInfo[] {
  const customInfos = buildCustomModelInfos(customModels);
  const officialList = (officialModels ?? []).filter(
    (m) => m && !isCustomModelId(m.id) && !m.isCustom,
  );
  if (customInfos.length === 0) return officialList;
  const seen = new Set<string>(officialList.map((m) => m.id));
  const merged = [...officialList];
  for (const info of customInfos) {
    if (!seen.has(info.id)) {
      seen.add(info.id);
      merged.push(info);
    }
  }
  return merged;
}

export const ANTIGRAVITY_MODELS: AntigravityModelInfo[] = [
  // Orchestrator
  {
    id: 'gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator (Neon)',
    group: 'Orchestrator',
    reasoning: 'high',
    description: 'Antigravity 旗舰船长编排模型（Neon）',
  },
  {
    id: 'gemini-pro-orchestrator-argon',
    displayName: 'Orchestrator (Argon)',
    group: 'Orchestrator',
    reasoning: 'medium',
    description: 'Antigravity 均衡编排模型（Argon）',
  },
  {
    id: 'gemini-pro-orchestrator',
    displayName: 'Orchestrator (Carbon)',
    group: 'Orchestrator',
    reasoning: 'medium',
    description: 'Antigravity 标准编排模型（Carbon）',
  },

  // Gemini 4
  {
    id: 'gemini-4-neon-xhigh',
    displayName: 'Gemini 4 Neon (XHigh)',
    group: 'Gemini 4',
    reasoning: 'max',
  },
  {
    id: 'gemini-4-neon-high',
    displayName: 'Gemini 4 Neon (High)',
    group: 'Gemini 4',
    reasoning: 'high',
  },
  {
    id: 'gemini-4-neon-medium',
    displayName: 'Gemini 4 Neon (Medium)',
    group: 'Gemini 4',
    reasoning: 'medium',
  },
  {
    id: 'gemini-4-neon-low',
    displayName: 'Gemini 4 Neon (Low)',
    group: 'Gemini 4',
    reasoning: 'low',
  },
  {
    id: 'gemini-4-hydrogen-xhigh',
    displayName: 'Gemini 4 Hydrogen (XHigh)',
    group: 'Gemini 4',
    reasoning: 'max',
  },
  {
    id: 'gemini-4-hydrogen-high',
    displayName: 'Gemini 4 Hydrogen (High)',
    group: 'Gemini 4',
    reasoning: 'high',
  },
  {
    id: 'gemini-4-hydrogen-medium',
    displayName: 'Gemini 4 Hydrogen (Medium)',
    group: 'Gemini 4',
    reasoning: 'medium',
  },
  {
    id: 'gemini-4-hydrogen-low',
    displayName: 'Gemini 4 Hydrogen (Low)',
    group: 'Gemini 4',
    reasoning: 'low',
  },
  {
    id: 'gemini-4-carbon-high',
    displayName: 'Gemini 4 Carbon (High)',
    group: 'Gemini 4',
    reasoning: 'high',
  },
  {
    id: 'gemini-4-carbon-medium',
    displayName: 'Gemini 4 Carbon (Medium)',
    group: 'Gemini 4',
    reasoning: 'medium',
  },
  {
    id: 'gemini-4-carbon-low',
    displayName: 'Gemini 4 Carbon (Low)',
    group: 'Gemini 4',
    reasoning: 'low',
  },

  // Partner
  {
    id: 'claude-opus-5-5-high',
    displayName: 'Claude Opus 5.5 (High)',
    group: 'Partner',
    reasoning: 'high',
  },
  {
    id: 'claude-opus-5-5-medium',
    displayName: 'Claude Opus 5.5 (Medium)',
    group: 'Partner',
    reasoning: 'medium',
  },
  {
    id: 'claude-opus-5-5-low',
    displayName: 'Claude Opus 5.5 (Low)',
    group: 'Partner',
    reasoning: 'low',
  },
  {
    id: 'claude-sonnet-5-5-high',
    displayName: 'Claude Sonnet 5.5 (High)',
    group: 'Partner',
    reasoning: 'high',
  },
  {
    id: 'claude-sonnet-5-5-medium',
    displayName: 'Claude Sonnet 5.5 (Medium)',
    group: 'Partner',
    reasoning: 'medium',
  },
  {
    id: 'claude-sonnet-5-5-low',
    displayName: 'Claude Sonnet 5.5 (Low)',
    group: 'Partner',
    reasoning: 'low',
  },
];

const ANTIGRAVITY_MODEL_MAP = new Map<string, AntigravityModelInfo>(
  ANTIGRAVITY_MODELS.map((m) => [m.id, m]),
);

export function findAntigravityModel(modelId: string): AntigravityModelInfo | undefined {
  return ANTIGRAVITY_MODEL_MAP.get(modelId);
}

export type EffortTier = 'low' | 'medium' | 'high' | 'max';

export const EFFORT_ORDER: EffortTier[] = ['low', 'medium', 'high', 'max'];

export const EFFORT_LABELS: Record<EffortTier, { zh: string; short: string; desc: string }> = {
  low: { zh: '低', short: '低', desc: '快速响应，轻量思考' },
  medium: { zh: '中等', short: '中等', desc: '均衡速度与推理质量' },
  high: { zh: '高', short: '高', desc: '深度推理（推荐）' },
  max: { zh: '最高', short: '最高', desc: '极限深度思考（XHigh）' },
};

export interface AntigravityModelFamily {
  id: string;
  displayName: string;
  group: AntigravityModelGroup;
  description?: string;
  variants: Partial<Record<EffortTier, string>>;
  defaultEffort: EffortTier;
  /** True when derived directly from an active Jam's ACP configOptions. */
  fromConfigOptions?: boolean;
  /** Raw ACP thought_level choices when dynamically supplied by the runtime. */
  thoughtOptions?: ConfigOptionChoice[];
  /** True when this family represents a Pi custom model (`custom:<id>`). */
  isCustom?: boolean;
  /** Whether the custom model declares thinking / reasoning support. */
  supportsThinking?: boolean;
  /** Context window size in tokens (custom models default to 128000). */
  contextWindow?: number;
}

export const ANTIGRAVITY_MODEL_FAMILIES: AntigravityModelFamily[] = [
  // Orchestrator
  {
    id: 'gemini-pro-orchestrator-neon',
    displayName: 'Orchestrator Neon',
    group: 'Orchestrator',
    description: 'Antigravity 旗舰船长编排模型（Neon）',
    variants: { high: 'gemini-pro-orchestrator-neon' },
    defaultEffort: 'high',
  },
  {
    id: 'gemini-pro-orchestrator-argon',
    displayName: 'Orchestrator Argon',
    group: 'Orchestrator',
    description: 'Antigravity 均衡编排模型（Argon）',
    variants: { medium: 'gemini-pro-orchestrator-argon' },
    defaultEffort: 'medium',
  },
  {
    id: 'gemini-pro-orchestrator',
    displayName: 'Orchestrator Carbon',
    group: 'Orchestrator',
    description: 'Antigravity 标准编排模型（Carbon）',
    variants: { medium: 'gemini-pro-orchestrator' },
    defaultEffort: 'medium',
  },

  // Gemini 4
  {
    id: 'gemini-4-neon',
    displayName: 'Gemini 4 Neon',
    group: 'Gemini 4',
    variants: {
      low: 'gemini-4-neon-low',
      medium: 'gemini-4-neon-medium',
      high: 'gemini-4-neon-high',
      max: 'gemini-4-neon-xhigh',
    },
    defaultEffort: 'high',
  },
  {
    id: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    group: 'Gemini 4',
    variants: {
      low: 'gemini-4-hydrogen-low',
      medium: 'gemini-4-hydrogen-medium',
      high: 'gemini-4-hydrogen-high',
      max: 'gemini-4-hydrogen-xhigh',
    },
    defaultEffort: 'high',
  },
  {
    id: 'gemini-4-carbon',
    displayName: 'Gemini 4 Carbon',
    group: 'Gemini 4',
    variants: {
      low: 'gemini-4-carbon-low',
      medium: 'gemini-4-carbon-medium',
      high: 'gemini-4-carbon-high',
    },
    defaultEffort: 'high',
  },

  // Partner
  {
    id: 'claude-opus-5-5',
    displayName: 'Claude Opus 5.5',
    group: 'Partner',
    variants: {
      low: 'claude-opus-5-5-low',
      medium: 'claude-opus-5-5-medium',
      high: 'claude-opus-5-5-high',
    },
    defaultEffort: 'high',
  },
  {
    id: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
    group: 'Partner',
    variants: {
      low: 'claude-sonnet-5-5-low',
      medium: 'claude-sonnet-5-5-medium',
      high: 'claude-sonnet-5-5-high',
    },
    defaultEffort: 'high',
  },
];

const EFFORT_FALLBACK_ORDER: Record<EffortTier, EffortTier[]> = {
  max: ['max', 'high', 'medium', 'low'],
  high: ['high', 'max', 'medium', 'low'],
  medium: ['medium', 'high', 'low', 'max'],
  low: ['low', 'medium', 'high', 'max'],
};

const SUFFIX_TO_EFFORT: Record<string, EffortTier> = {
  xhigh: 'max',
  max: 'max',
  high: 'high',
  medium: 'medium',
  low: 'low',
};

const PRESET_FAMILY_MAP = new Map<string, AntigravityModelFamily>(
  ANTIGRAVITY_MODEL_FAMILIES.map((f) => [f.id, f]),
);

function pickClosestEffort(
  preferred: EffortTier,
  variants: Partial<Record<EffortTier, string>>,
): EffortTier {
  for (const tier of EFFORT_FALLBACK_ORDER[preferred]) {
    if (variants[tier]) return tier;
  }
  return preferred;
}

function isFixedModelFamilyId(modelId: string): boolean {
  if (isCustomModelId(modelId)) return true;
  const lower = modelId.trim().toLowerCase();
  return lower.startsWith('gemini-pro-orchestrator') || lower.startsWith('gpt-oss-');
}

function buildCustomModelFamily(model: AntigravityModelInfo): AntigravityModelFamily {
  const id = formatCustomModelId(model.id);
  const displayName = (model.displayName || model.name || parseCustomModelId(id) || id).trim();
  const supportsThinking = Boolean(model.supportsThinking);
  const variants: Partial<Record<EffortTier, string>> = supportsThinking
    ? { low: id, medium: id, high: id, max: id }
    : { medium: id };
  const defaultEffort: EffortTier = supportsThinking ? 'high' : 'medium';
  return {
    id,
    displayName,
    group: CUSTOM_MODEL_GROUP,
    ...(model.description ? { description: model.description } : {}),
    variants,
    defaultEffort,
    isCustom: true,
    supportsThinking,
    contextWindow: model.contextWindow && model.contextWindow > 0 ? model.contextWindow : 128000,
  };
}

/**
 * Normalize an arbitrary group label or infer a clean group for unknown server models.
 * Unknown models are always preserved under the `'Antigravity'` fallback group.
 */
export function normalizeModelGroup(
  rawGroup?: string | null,
  modelId = '',
): AntigravityModelGroup {
  if (isCustomModelId(modelId)) {
    return CUSTOM_MODEL_GROUP;
  }
  const trimmed = (rawGroup ?? '').trim();
  if (
    trimmed === 'Orchestrator' ||
    trimmed === 'Gemini 4' ||
    trimmed === 'Gemini 3.8' ||
    trimmed === 'Partner' ||
    trimmed === 'Antigravity' ||
    trimmed === CUSTOM_MODEL_GROUP
  ) {
    return trimmed;
  }
  const lower = modelId.trim().toLowerCase();
  if (lower.includes('orchestrator')) return 'Orchestrator';
  if (lower.startsWith('gemini-4')) return 'Gemini 4';
  if (lower.startsWith('gemini-3.8')) return 'Gemini 3.8';
  if (lower.startsWith('claude-') || lower.startsWith('gpt-')) return 'Partner';
  return 'Antigravity';
}

export function extractConfigOption(
  configOptions: ConfigOptionSnapshot[] | null | undefined,
  idOrCategory: string,
): ConfigOptionSnapshot | undefined {
  if (!configOptions || configOptions.length === 0) return undefined;
  const target = idOrCategory.trim().toLowerCase();
  return configOptions.find(
    (opt) =>
      opt.id.trim().toLowerCase() === target ||
      (opt.category ?? '').trim().toLowerCase() === target,
  );
}

export interface ResolvedModelCatalog {
  families: AntigravityModelFamily[];
  source: 'config_options' | 'server_models' | 'static_fallback';
  currentModelValue?: string;
  currentThoughtValue?: string;
  thoughtOptions: ConfigOptionChoice[];
  currentModeValue?: string;
  modeOptions: ConfigOptionChoice[];
}

/**
 * Resolve model families and reasoning options with dynamic priority:
 * 1. Current Jam's live ACP `configOptions` (`model` + `thought_level` + `mode`),
 *    never silently filtering any option returned by the runtime.
 * 2. Server-discovered `models` list (grouping `-(xhigh|high|medium|low)` suffixes
 *    and keeping every unknown model under the `'Antigravity'` fallback group).
 * 3. Static `ANTIGRAVITY_MODEL_FAMILIES` fallback when neither is available yet.
 */
export function resolveModelFamilies(
  configOptions?: ConfigOptionSnapshot[] | null,
  serverModels?: AntigravityModelInfo[] | null,
): ResolvedModelCatalog {
  const modelOpt = extractConfigOption(configOptions, 'model');
  const thoughtOpt = extractConfigOption(configOptions, 'thought_level');
  const modeOpt = extractConfigOption(configOptions, 'mode');

  const thoughtOptions = thoughtOpt?.options ? [...thoughtOpt.options] : [];
  const modeOptions = modeOpt?.options ? [...modeOpt.options] : [];

  const allServerModels = serverModels ?? [];
  const customServerModels = allServerModels.filter(
    (m) => m && (isCustomModelId(m.id) || Boolean(m.isCustom)),
  );
  const officialServerModels = allServerModels.filter(
    (m) => m && !isCustomModelId(m.id) && !m.isCustom,
  );

  const customFamilyMap = new Map<string, AntigravityModelFamily>();
  for (const cm of customServerModels) {
    const fam = buildCustomModelFamily(cm);
    if (fam.id && !customFamilyMap.has(fam.id)) {
      customFamilyMap.set(fam.id, fam);
    }
  }
  const customFamilies = Array.from(customFamilyMap.values());

  const appendMissingCustomFamilies = (
    base: AntigravityModelFamily[],
  ): AntigravityModelFamily[] => {
    if (customFamilies.length === 0) return base;
    const existingIds = new Set(base.map((f) => f.id));
    const extras = customFamilies.filter((cf) => !existingIds.has(cf.id));
    return extras.length > 0 ? [...base, ...extras] : base;
  };

  // 1. Prefer live dynamic ACP configOptions from the active Jam session,
  //    while cross-referencing server-discovered variants so each non-active model
  //    preserves its exact supported effort tiers and never leaks tiers across models.
  const serverFamilies =
    officialServerModels.length > 0 ? buildFamiliesFromServerModels(officialServerModels) : [];
  const serverFamilyMap = new Map<string, AntigravityModelFamily>(
    serverFamilies.map((f) => [f.id, f]),
  );

  if (modelOpt && modelOpt.options.length > 0) {
    const currentOptValue = (modelOpt.currentValue ?? '').trim();
    const dynamicFamilies: AntigravityModelFamily[] = modelOpt.options.map((choice) => {
      const value = choice.value.trim();
      if (isCustomModelId(value)) {
        const canonicalId = formatCustomModelId(value);
        const knownCustom = customFamilyMap.get(canonicalId);
        if (knownCustom) {
          return {
            ...knownCustom,
            fromConfigOptions: true,
          };
        }
        const fallbackName = (choice.name || parseCustomModelId(canonicalId) || canonicalId).trim();
        return {
          id: canonicalId,
          displayName: fallbackName,
          group: CUSTOM_MODEL_GROUP,
          ...(choice.description ? { description: choice.description } : {}),
          variants: { high: canonicalId },
          defaultEffort: 'high',
          fromConfigOptions: true,
          isCustom: true,
        };
      }

      const serverFam = serverFamilyMap.get(value);
      const preset = PRESET_FAMILY_MAP.get(value);
      const group = serverFam?.group ?? preset?.group ?? normalizeModelGroup(undefined, value);
      const rawDisplayName = (choice.name || serverFam?.displayName || preset?.displayName || value).trim();
      const displayName = rawDisplayName.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim() || rawDisplayName;
      const description = choice.description || serverFam?.description || preset?.description;
      const fixedFamily = isFixedModelFamilyId(value);
      const isCurrentChoice = currentOptValue === value;

      const variants: Partial<Record<EffortTier, string>> = {};
      if (!fixedFamily && isCurrentChoice && thoughtOptions.length > 0) {
        for (const tChoice of thoughtOptions) {
          const tier = SUFFIX_TO_EFFORT[tChoice.value.trim().toLowerCase()];
          if (tier) {
            variants[tier] = value.endsWith(`-${tChoice.value}`) ? value : `${value}-${tChoice.value}`;
          }
        }
      }
      if (Object.keys(variants).length === 0 && !fixedFamily) {
        const knownVariants = serverFam?.variants ?? preset?.variants;
        if (knownVariants) {
          for (const tier of EFFORT_ORDER) {
            if (knownVariants[tier]) {
              variants[tier] = knownVariants[tier];
            }
          }
        }
      }
      if (Object.keys(variants).length === 0) {
        const inferredTier =
          (isCurrentChoice &&
            thoughtOpt?.currentValue &&
            SUFFIX_TO_EFFORT[thoughtOpt.currentValue.toLowerCase()]) ||
          serverFam?.defaultEffort ||
          preset?.defaultEffort ||
          'high';
        variants[inferredTier] = value;
      }

      const currentTier =
        isCurrentChoice && thoughtOpt?.currentValue
          ? SUFFIX_TO_EFFORT[thoughtOpt.currentValue.trim().toLowerCase()]
          : undefined;
      const fallbackDefault = serverFam?.defaultEffort ?? preset?.defaultEffort ?? 'high';
      const defaultEffort =
        currentTier && variants[currentTier]
          ? currentTier
          : pickClosestEffort(fallbackDefault, variants);

      return {
        id: value,
        displayName,
        group,
        ...(description ? { description } : {}),
        variants,
        defaultEffort,
        fromConfigOptions: true,
        ...(!fixedFamily && isCurrentChoice && thoughtOptions.length > 0 ? { thoughtOptions } : {}),
      };
    });

    return {
      families: appendMissingCustomFamilies(dynamicFamilies),
      source: 'config_options',
      currentModelValue: modelOpt.currentValue || undefined,
      currentThoughtValue: thoughtOpt?.currentValue || undefined,
      thoughtOptions,
      currentModeValue: modeOpt?.currentValue || undefined,
      modeOptions,
    };
  }

  // 2. Fallback to server-discovered AntigravityModelInfo list (never drops unknown or custom models)
  if (serverFamilies.length > 0) {
    const families = appendMissingCustomFamilies(serverFamilies);
    return {
      families,
      source: 'server_models',
      currentThoughtValue: thoughtOpt?.currentValue || undefined,
      thoughtOptions,
      currentModeValue: modeOpt?.currentValue || undefined,
      modeOptions,
    };
  }

  // 3. Fallback to static catalog (+ any enabled custom models)
  return {
    families: appendMissingCustomFamilies(ANTIGRAVITY_MODEL_FAMILIES),
    source: 'static_fallback',
    currentThoughtValue: thoughtOpt?.currentValue || undefined,
    thoughtOptions,
    currentModeValue: modeOpt?.currentValue || undefined,
    modeOptions,
  };
}

function buildFamiliesFromServerModels(models: AntigravityModelInfo[]): AntigravityModelFamily[] {
  const availableIds = new Set(models.map((m) => m.id));
  const coveredIds = new Set<string>();
  const result: AntigravityModelFamily[] = [];
  const byId = new Map<string, AntigravityModelFamily>();

  for (const preset of ANTIGRAVITY_MODEL_FAMILIES) {
    const filteredVariants: Partial<Record<EffortTier, string>> = {};
    for (const tier of EFFORT_ORDER) {
      const id = preset.variants[tier];
      if (id && availableIds.has(id)) {
        filteredVariants[tier] = id;
        coveredIds.add(id);
      }
    }
    if (Object.keys(filteredVariants).length === 0) continue;
    const family: AntigravityModelFamily = {
      ...preset,
      variants: filteredVariants,
      defaultEffort: filteredVariants[preset.defaultEffort]
        ? preset.defaultEffort
        : pickClosestEffort(preset.defaultEffort, filteredVariants),
    };
    result.push(family);
    byId.set(family.id, family);
  }

  for (const model of models) {
    if (coveredIds.has(model.id)) continue;
    if (isCustomModelId(model.id) || model.isCustom) {
      const customFam = buildCustomModelFamily(model);
      if (!byId.has(customFam.id)) {
        result.push(customFam);
        byId.set(customFam.id, customFam);
      }
      coveredIds.add(model.id);
      continue;
    }
    const normalizedGroup = normalizeModelGroup(model.group, model.id);
    const match = !isFixedModelFamilyId(model.id)
      ? /^(.+)-(xhigh|high|medium|low)$/.exec(model.id)
      : null;

    if (match) {
      const baseId = match[1];
      const tier = SUFFIX_TO_EFFORT[match[2]];
      const existing = byId.get(baseId);
      if (existing) {
        if (!existing.variants[tier]) {
          existing.variants[tier] = model.id;
        }
        coveredIds.add(model.id);
        continue;
      }
      const cleanName = model.displayName
        .replace(/\s*\((?:XHigh|High|Medium|Low)\)\s*$/i, '')
        .trim();
      const dynamicFamily: AntigravityModelFamily = {
        id: baseId,
        displayName: cleanName || model.displayName || baseId,
        group: normalizedGroup,
        ...(model.description ? { description: model.description } : {}),
        variants: { [tier]: model.id },
        defaultEffort: tier,
      };
      result.push(dynamicFamily);
      byId.set(baseId, dynamicFamily);
      coveredIds.add(model.id);
      continue;
    }

    const tier: EffortTier =
      model.reasoning === 'low' ||
      model.reasoning === 'medium' ||
      model.reasoning === 'high' ||
      model.reasoning === 'max'
        ? model.reasoning
        : 'medium';
    const standalone: AntigravityModelFamily = {
      id: model.id,
      displayName: model.displayName || model.id,
      group: normalizedGroup,
      ...(model.description ? { description: model.description } : {}),
      variants: { [tier]: model.id },
      defaultEffort: tier,
    };
    result.push(standalone);
    byId.set(standalone.id, standalone);
    coveredIds.add(model.id);
  }

  for (const fam of result) {
    if (!PRESET_FAMILY_MAP.has(fam.id) && !fam.isCustom) {
      fam.defaultEffort = pickClosestEffort('high', fam.variants);
    }
  }

  return result;
}

export function getSupportedEfforts(family: AntigravityModelFamily): EffortTier[] {
  return EFFORT_ORDER.filter((tier) => Boolean(family.variants[tier]));
}

export function splitModelId(
  modelId: string,
  families: AntigravityModelFamily[] = ANTIGRAVITY_MODEL_FAMILIES,
): { family: AntigravityModelFamily; familyId: string; effort: EffortTier } {
  const list = families.length > 0 ? families : ANTIGRAVITY_MODEL_FAMILIES;
  if (isCustomModelId(modelId)) {
    const canonicalId = formatCustomModelId(modelId);
    const matched = list.find((f) => f.id === canonicalId || f.id === modelId);
    if (matched) {
      return { family: matched, familyId: matched.id, effort: matched.defaultEffort };
    }
    const rawId = parseCustomModelId(canonicalId) ?? canonicalId;
    const synthetic: AntigravityModelFamily = {
      id: canonicalId,
      displayName: rawId,
      group: CUSTOM_MODEL_GROUP,
      variants: { high: canonicalId },
      defaultEffort: 'high',
      isCustom: true,
    };
    return { family: synthetic, familyId: canonicalId, effort: synthetic.defaultEffort };
  }
  for (const family of list) {
    if (family.id === modelId) {
      return { family, familyId: family.id, effort: family.defaultEffort };
    }
    for (const tier of EFFORT_ORDER) {
      if (family.variants[tier] === modelId) {
        return { family, familyId: family.id, effort: tier };
      }
    }
  }
  const fallback = list[0];
  return { family: fallback, familyId: fallback.id, effort: fallback.defaultEffort };
}

export function resolveModelId(
  familyId: string,
  preferredEffort: EffortTier = 'high',
  families: AntigravityModelFamily[] = ANTIGRAVITY_MODEL_FAMILIES,
): string {
  if (isCustomModelId(familyId)) {
    return formatCustomModelId(familyId);
  }
  const list = families.length > 0 ? families : ANTIGRAVITY_MODEL_FAMILIES;
  const family = list.find((f) => f.id === familyId) ?? list[0];
  const direct = family.variants[preferredEffort];
  if (direct) return direct;

  for (const tier of EFFORT_FALLBACK_ORDER[preferredEffort]) {
    const candidate = family.variants[tier];
    if (candidate) return candidate;
  }

  const fromDefault = family.variants[family.defaultEffort];
  if (fromDefault) return fromDefault;

  for (const tier of EFFORT_ORDER) {
    const candidate = family.variants[tier];
    if (candidate) return candidate;
  }

  return DEFAULT_MODEL;
}

/**
 * Strip common Markdown syntax into clean single-line plain text suitable for
 * sidebar thread previews, without mangling underscores inside identifiers or numbers.
 */
export function stripMarkdownForPreview(text: string, maxLen = 160): string {
  if (!text) return '';

  let out = text
    .replace(/^[ \t]*```[^\n]*$/gm, '')
    .replace(/```/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/`+/g, '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]*(?:>[ \t]?)+/gm, '')
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, '')
    .replace(/\*\*\*([^\n*]+?)\*\*\*/g, '$1')
    .replace(/\*\*([^\n*]+?)\*\*/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/(^|[^\w])___([^\n_]+?)___(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w])__([^\n_]+?)__(?=[^\w]|$)/g, '$1$2')
    .replace(/(^|[^\w*])\*(?!\s)([^\n*]+?)(?<!\s)\*(?=[^\w*]|$)/g, '$1$2')
    .replace(/(^|[^\w])_(?!\s)([^\n]+?)(?<!\s)_(?=[^\w]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

  if (maxLen > 0 && out.length > maxLen) {
    out = maxLen > 1 ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out.slice(0, maxLen);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Runtime Environment, Context Ledger & Token Usage
// ---------------------------------------------------------------------------

export interface RuntimeEnvironmentStatus {
  acpReady: boolean;
  acpVersion?: string;
  acpTier?: string;
  transport?: string;
  antigravityBinPath?: string;
  authRequired?: boolean;
  error?: string;
  pstackDetected?: boolean;
  pstackVersion?: string;
  pstackSkillCount?: number;
  remoteSshAvailable?: boolean;
  cloudAcpSupported?: boolean;
  piAvailable?: boolean;
  piVersion?: string;
  piSource?: PiRuntimeSource;
  piPath?: string;
}

export type RuntimeStatus = RuntimeEnvironmentStatus;

export type ContextSegmentKey =
  | 'system'
  | 'tools'
  | 'rules'
  | 'skills'
  | 'mcp'
  | 'environment'
  | 'conversation';

export interface ContextSegmentStats {
  key: ContextSegmentKey | string;
  bytes: number;
  tokens: number;
  ratio: number;
}

export interface ContextLedger {
  jamId: JamId;
  totalBytes: number;
  totalTokens: number;
  compactAtTokens: number;
  contextWindowTokens?: number;
  utilization: number;
  segments: Record<string, ContextSegmentStats>;
  updatedAt: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  thoughtTokens?: number;
}

// ---------------------------------------------------------------------------
// Captain, Jam, Task & PendingAsk Domain Models (Go Store v3 1:1)
// ---------------------------------------------------------------------------

export interface CaptainMeta {
  jamId: JamId;
  alias: string;
  avatar: string;
  description: string;
  defaultWorkspacePath: string;
  additionalDirs: string[];
  driveDir: string;
  paused: boolean;
  crewIds: JamId[];
  crewOverrides?: CrewDefaultsConfig;
  workflowPolicy?: WorkflowPolicy;
  accentColor?: string;
  pinned?: boolean;
  sortOrder?: number;
  groupTag?: string;
  archived?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PendingQueueItem {
  id: string;
  text: string;
  delivery: ChatDelivery;
  attachments?: ChatAttachment[];
  createdAt: string;
}

export interface Jam {
  id: JamId;
  code: ThreadCode;
  role: JamRole;
  captainId?: CaptainId;
  title: string;
  titleSource: TitleSource;
  acpSessionId?: string;
  workspacePath: string;
  additionalDirs: string[];
  worktreeId?: WorktreeId;
  model: string;
  acpThoughtLevel?: string;
  acpMode?: AcpMode | string;
  crewRole?: CrewRole;
  crewTier?: CrewDifficultyTier;
  crewTierReason?: string;
  executionTarget?: CrewExecutionTarget;
  assignedSkills?: string[];
  reviewTargetWorktreeId?: WorktreeId;
  availableCommands: AcpCommand[];
  configOptions: ConfigOptionSnapshot[];
  status: JamStatus;
  finalState?: string;
  settledAt?: string;
  activeRunStartedAt?: string;
  lastSummary?: string;
  unread: boolean;
  personActive?: boolean;
  pendingQueue?: PendingQueueItem[];
  taskId?: TaskId;
  usage?: TokenUsage | null;
  contextLedger?: ContextLedger | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskComment {
  id: string;
  authorType: 'user' | 'captain' | 'crew' | 'system' | string;
  authorId?: string;
  authorName?: string;
  body: string;
  createdAt: string;
}

export interface CaptainTask {
  id: TaskId;
  code: TaskCode;
  captainId: CaptainId;
  parentId?: TaskId;
  ownerJamId?: JamId;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  assigneeCrewId?: JamId;
  assigneeHuman: boolean;
  blockedBy: TaskId[];
  comments: TaskComment[];
  createdAt: string;
  updatedAt: string;
}

export interface AskLocation {
  path: string;
  line?: number;
}

export interface AskDiffPreview {
  path: string;
  oldText?: string;
  newText?: string;
  diff?: string;
}

export interface AskOption {
  optionId: string;
  name: string;
  kind: string;
  description?: string;
}

export interface DispatchConfirmTask {
  title: string;
  brief: string;
  model?: string;
  role?: CrewRole;
  tier?: CrewDifficultyTier;
  tierReason?: string;
  thoughtLevel?: AcpThoughtLevel;
  mode?: AcpMode;
  executionTarget?: CrewExecutionTarget;
  skills?: string[];
  reviewTargetWorktreeId?: WorktreeId;
  workspacePath?: string;
  additionalDirs?: string[];
  useWorktree?: boolean;
  taskId?: TaskId;
}

export interface DispatchTaskSpec {
  title?: string;
  brief: string;
  model?: string;
  role?: CrewRole;
  tier?: CrewDifficultyTier;
  tierReason?: string;
  thoughtLevel?: AcpThoughtLevel;
  mode?: AcpMode;
  executionTarget?: CrewExecutionTarget;
  skills?: string[];
  reviewTargetWorktreeId?: WorktreeId;
  workspacePath?: string;
  additionalDirs?: string[];
  useWorktree?: boolean;
  taskId?: TaskId;
}

export interface DispatchedCrewSummary {
  jamId: JamId;
  code: ThreadCode;
  title: string;
  role?: CrewRole;
  tier?: CrewDifficultyTier;
  tierReason?: string;
  workspacePath: string;
  worktreeId?: WorktreeId;
  taskId?: TaskId;
  model: string;
  thoughtLevel?: AcpThoughtLevel | string;
  mode?: AcpMode | string;
  executionTarget?: CrewExecutionTarget;
  skills?: string[];
  reviewTargetWorktreeId?: WorktreeId;
  status: JamStatus | string;
}

export interface DispatchConfirmPayload {
  tasks: DispatchConfirmTask[];
  reason?: string;
}

export interface AskAnswer {
  optionId?: string;
  decision?: 'approve' | 'deny' | string;
  text?: string;
  note?: string;
  rememberScope?: 'once' | 'session_tool';
}

export interface PendingAsk {
  id: AskId;
  jamId: JamId;
  captainId: CaptainId;
  kind: PendingAskKind;
  status: PendingAskStatus;
  title: string;
  description?: string;
  toolCallId?: string;
  toolName?: string;
  command?: string;
  allowSessionGrant?: boolean;
  locations: AskLocation[];
  diffPreview?: AskDiffPreview | null;
  options: AskOption[];
  dispatchPayload?: DispatchConfirmPayload | null;
  answer?: AskAnswer | null;
  createdAt: string;
  resolvedAt?: string;
}

export interface PullSummary {
  id: string;
  worktreeId: WorktreeId;
  branch: string;
  status: 'open' | 'merged' | 'closed' | 'conflict' | string;
  title?: string;
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface ThreadCard {
  jamId: JamId;
  code: ThreadCode;
  role: JamRole;
  captainId?: CaptainId;
  title: string;
  status: JamStatus;
  finalState?: string;
  model: string;
  taskId?: TaskId;
  needsYou: boolean;
  ask: boolean;
  crewNeedsYou: boolean;
  crewCount: number;
  activeCrewCount: number;
  crewMentionCount: number;
  captain?: CaptainMeta | null;
  pulls: PullSummary[];
  settledAt?: string;
  updatedAt: string;
  activeRunStartedAt?: string;
  unread: boolean;
  worktreeId?: WorktreeId;
  lastSummary?: string;
}

// ---------------------------------------------------------------------------
// Captain Drive, Attachments & Git / Worktree Models
// ---------------------------------------------------------------------------

export interface DriveFileInfo {
  path: string;
  category: DriveCategory | string;
  size: number;
  isDir: boolean;
  updatedAt: string;
}

export interface DriveChangedInfo {
  captainId: CaptainId;
  path: string;
  updatedAt: string;
}

export interface SkillCatalogItem {
  name: string;
  description?: string;
  path: string;
  dirName?: string;
  source: SkillSource;
  category: SkillCategory;
  readOnly: boolean;
  slashCommand?: string;
}

export interface InterruptedNotice {
  jamId: JamId;
  captainId?: CaptainId;
  code: ThreadCode;
  title: string;
  previousStatus: JamStatus | string;
}

export interface ChatAttachment {
  id?: string;
  kind: 'image' | 'file';
  name: string;
  path?: string;
  mimeType?: string;
  /** Base64 image data or inline preview data. */
  data?: string;
  size?: number;
}

export interface WorktreeRecord {
  id: WorktreeId;
  jamId: JamId;
  captainId?: CaptainId;
  repoRoot: string;
  wtPath: string;
  branch: string;
  baseBranch?: string;
  baseCommit?: string;
  pid?: number;
  status: WorktreeStatus;
  pendingOp?: string;
  pendingStrategy?: string;
  pendingBaseHead?: string;
  pendingBranchHead?: string;
  pendingCommitSha?: string;
  reviewStatus?: WorktreeReviewStatus;
  reviewCrewId?: JamId;
  reviewSummary?: string;
  reviewUpdatedAt?: string;
  createdAt: string;
  cleanedAt?: string;
}

export interface WorktreeDiffFile {
  path: string;
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | string;
  additions: number;
  deletions: number;
  binary?: boolean;
  patch: string;
}

export type RepoDiffFile = WorktreeDiffFile;

export interface WorktreeDiff {
  worktreeId?: WorktreeId;
  jamId?: JamId;
  branch: string;
  baseRef: string;
  ignoreWhitespace: boolean;
  files: WorktreeDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  unifiedDiff: string;
  hasConflicts?: boolean;
  conflictFiles?: string[];
  generatedAt: string;
}

export interface RepoInfo {
  isGit: boolean;
  repoRoot?: string;
  branch?: string;
  dirtyCount: number;
}

export interface RepoDiff {
  repoRoot: string;
  branch: string;
  baseRef: string;
  ignoreWhitespace: boolean;
  files: RepoDiffFile[];
  totalAdditions: number;
  totalDeletions: number;
  unifiedDiff: string;
  generatedAt: string;
}

export interface DirtyStatus {
  modified: number;
  untracked: number;
  total: number;
  files: string[];
  unmergedCommits?: number;
  unmergedCommitsUnknown?: boolean;
  unmergedCommitsError?: string;
}

export interface WorktreeMergeResult {
  ok: boolean;
  merged: boolean;
  conflicted?: boolean;
  conflictFiles?: string[];
  reviewBlocked?: boolean;
  reviewStatus?: WorktreeReviewStatus;
  error?: string;
  message?: string;
  branch?: string;
  commitSha?: string;
  commitHash?: string;
  strategy?: MergeStrategy | string;
  summary?: string;
  worktree?: WorktreeRecord;
  completedTask?: CaptainTask;
  unlockedTasks?: CaptainTask[];
}

export interface WorktreeReviewResult {
  ok: boolean;
  reviewKind: WorktreeReviewKind;
  worktreeId: WorktreeId;
  worktree: WorktreeRecord;
  jam: Jam;
  card?: ThreadCard;
}

export interface RemoteSSHTestResult {
  ok: boolean;
  version?: string;
  error?: string;
}

export interface WorkspaceOption {
  path: string;
  name: string;
  isGit: boolean;
  branch?: string;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
}

// ---------------------------------------------------------------------------
// Sidebar Preferences & Application Settings (v3 — 10 Core Fields)
// ---------------------------------------------------------------------------

export type SidebarViewMode = 'list' | 'grid' | 'rail';
export type SidebarDensity = 'comfortable' | 'compact';
export type CaptainSortBy = 'manual' | 'recent' | 'status' | 'name';
export type CaptainGroupBy = 'none' | 'workspace' | 'status';

export interface SidebarViewPrefs {
  mode?: SidebarViewMode;
  density?: SidebarDensity;
  sortBy?: CaptainSortBy;
  groupBy?: CaptainGroupBy;
  widthPx?: number;
  collapsedCaptainIds?: CaptainId[];
  archivedOpen?: boolean;
}

export interface AppSettings {
  themePreference: ThemePreference;
  defaultModel: string;
  defaultThoughtLevel: string;
  defaultMode: AcpMode | string;
  dispatchMode: DispatchMode;
  autoWakeCaptain: boolean;
  maxConcurrentCrew: number;
  autoCompactAt: number;
  knownProjects: WorkspaceOption[];
  worktreeBaseDir?: string;
  antigravityBinPath?: string;
  acpSandbox?: boolean;
  acpDisableTelemetry?: boolean;
  orchestratorConfig?: OrchestratorConfig;
  crewDefaults?: CrewDefaultsConfig;
  remoteSsh?: RemoteSSHNodeConfig;
  workflowPolicy?: WorkflowPolicy;
  customModels?: CustomModelConfig[];
  sidebarPrefs?: SidebarViewPrefs;
}

// ---------------------------------------------------------------------------
// Timeline Event Records & Streaming Payloads
// ---------------------------------------------------------------------------

export interface Actor {
  type: 'user' | 'agent' | 'system' | string;
  jamId?: JamId;
  code?: ThreadCode;
  service?: string;
}

export type AssistantBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string; presentation?: 'displayed' | 'summary' | string }
  | {
      type: 'tool_use';
      toolCallId: string;
      toolName: string;
      args?: unknown;
      summary?: string;
      output?: string;
      locations?: AskLocation[];
      durationMs?: number;
      state?: string;
    };

export interface ToolResultBlock {
  type: 'text' | 'json' | string;
  text?: string;
  data?: unknown;
}

export interface MessageEventPayload {
  actor: Actor;
  text: string;
  delivery?: DeliveryMode;
  state?: string;
  attachments?: ChatAttachment[];
  askId?: AskId;
}

export interface ControlEventPayload {
  command: string;
  actor: Actor;
  detail?: Record<string, unknown>;
}

export interface NotificationEventPayload {
  key: string;
  summary: string;
  actor: Actor;
  data?: Record<string, unknown>;
  internal?: boolean;
}

export interface AssistantEventPayload {
  actor: Actor;
  blocks: AssistantBlock[];
  stopReason: 'tool_use' | 'end_turn' | 'end_turn_tool' | 'aborted' | 'error' | string;
  model?: { modelId: string } | string;
  durationMs?: number;
  usage?: TokenUsage;
  contextLedger?: ContextLedger;
  turnId?: string;
  isAutoWake?: boolean;
  silentHousekeeping?: boolean;
}

export interface ToolResultEventPayload {
  toolCallId: string;
  toolName?: string;
  blocks: ToolResultBlock[];
  isError: boolean;
  durationMs?: number;
}

export interface ErrorEventPayload {
  code: string;
  message: string;
  recoverable: boolean;
  detail?: unknown;
}

export interface CompactEventPayload {
  mode: 'auto' | 'manual' | string;
  summary: string;
  throughSeq?: number;
  beforeTokens?: number;
  afterTokens?: number;
  actor?: Actor;
}

export interface ThreadCompletionEventPayload {
  crewJamId?: JamId;
  childJamId?: JamId;
  crewCode?: ThreadCode;
  threadCode?: ThreadCode;
  title: string;
  outcome: 'completed' | 'failed' | 'canceled' | string;
  summary: string;
  diffFilesCount?: number;
  taskId?: TaskId;
  deliveryState?: string;
  pullRequests?: PullSummary[];
  actor?: Actor;
}

export interface EventPayloadMap {
  message: MessageEventPayload;
  control: ControlEventPayload;
  notification: NotificationEventPayload;
  assistant: AssistantEventPayload;
  tool_result: ToolResultEventPayload;
  error: ErrorEventPayload;
  compact: CompactEventPayload;
  thread_completion: ThreadCompletionEventPayload;
}

export interface EventRecord<T extends keyof EventPayloadMap = keyof EventPayloadMap> {
  seq: number;
  id?: EventId;
  jamId: JamId;
  ts: string;
  type: T;
  payload: EventPayloadMap[T];
}

export interface DeltaStepPayload {
  stepIndex: number;
  state: 'ACTIVE' | 'DONE' | 'ERROR' | string;
  stepType: string;
  toolCallId?: string;
  toolName?: string;
  summary?: string;
  parameters?: unknown;
  output?: string;
  locations?: AskLocation[];
  durationMs?: number;
}

// ---------------------------------------------------------------------------
// State Snapshot & Incremental Patch (Go Store v3 1:1)
// ---------------------------------------------------------------------------

export interface StateSnapshot {
  schemaVersion: number;
  latestSeq: number;
  captains: CaptainMeta[];
  jams: Jam[];
  cards: ThreadCard[];
  tasks: CaptainTask[];
  asks: PendingAsk[];
  worktrees: WorktreeRecord[];
  eventsByJam: Record<JamId, EventRecord[]>;
  eventsOmitted?: boolean;
  eventsLimit?: number;
  settings: AppSettings;
  runtimeStatus: RuntimeEnvironmentStatus;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  interruptedNotices?: InterruptedNotice[];
}

export interface PairedDevice {
  deviceId: string;
  deviceName: string;
  platform: string;
  noisePubB64: string;
  pairedAt: string;
  lastSeenAt: string;
  pushToken?: string;
}

export interface ActivePairingInfo {
  pairId: string;
  pairUri: string;
  qrDataUrl: string;
  expiresAt: string;
  expiresUnix: number;
  stage: 'waiting_scan' | 'awaiting_approval' | string;
  sas?: string;
  pendingDeviceName?: string;
  pendingPlatform?: string;
  pendingDeviceId?: string;
}

export interface RemoteStatus {
  enabled: boolean;
  relayUrl: string;
  hostId: string;
  hostName: string;
  hostNoisePubB64: string;
  closeToTray: boolean;
  keepAwakeWhileActive: boolean;
  relayState: 'disabled' | 'connecting' | 'connected' | 'error' | 'suspended' | string;
  relayError?: string;
  activeConnections: number;
  onlineDeviceIds: string[];
  devices: PairedDevice[];
  activePairing?: ActivePairingInfo | null;
}

export interface HostBrowseRoot {
  label: string;
  path: string;
  kind: 'home' | 'project' | 'drive' | string;
}

export interface HostBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
  isGit: boolean;
  selectable: boolean;
}

export interface HostBrowseResult {
  path: string;
  parentPath?: string;
  selectable: boolean;
  roots: HostBrowseRoot[];
  entries: HostBrowseEntry[];
}

export interface AvatarAssetData {
  avatar: string;
  filename: string;
  mimeType: string;
  dataBase64: string;
}

export interface StatePatch {
  captains?: CaptainMeta[];
  removedCaptainIds?: CaptainId[];
  jams?: Jam[];
  removedJamIds?: JamId[];
  cards?: ThreadCard[];
  tasks?: CaptainTask[];
  removedTaskIds?: TaskId[];
  asks?: PendingAsk[];
  worktrees?: WorktreeRecord[];
  removedWorktreeIds?: WorktreeId[];
  driveChanged?: DriveChangedInfo;
  ledgers?: ContextLedger[];
  settings?: AppSettings;
  runtimeStatus?: RuntimeEnvironmentStatus;
  models?: AntigravityModelInfo[];
  recentWorkspaces?: WorkspaceOption[];
}

// ---------------------------------------------------------------------------
// Streamlined v3 RPC Contracts (1:1 aligned with Go server v3)
// ---------------------------------------------------------------------------

export interface RpcError {
  code: string;
  message: string;
  data?: unknown;
}

export interface FilePreviewResult {
  path: string;
  name: string;
  mimeType: string;
  isImage: boolean;
  size: number;
  data?: string;
  text?: string;
  truncated?: boolean;
}

export interface RpcContracts {
  // System & Runtime
  'state.snapshot': {
    params:
      | { captainId?: CaptainId; rootJamId?: JamId; eventLimit?: number; omitEvents?: boolean }
      | undefined;
    result: StateSnapshot;
  };
  'runtime.status': {
    params: Record<string, never> | undefined;
    result: { runtimeStatus: RuntimeEnvironmentStatus; models: AntigravityModelInfo[] };
  };
  'runtime.probe': {
    params: { refresh?: boolean; fullAcp?: boolean } | undefined;
    result: { runtimeStatus: RuntimeEnvironmentStatus; models: AntigravityModelInfo[] };
  };
  'runtime.testRemoteSSH': {
    params: {
      host: string;
      port?: number;
      identityFile?: string;
      remoteBin?: string;
    };
    result: RemoteSSHTestResult;
  };
  'runtime.clearInterruptedNotices': {
    params: Record<string, never> | undefined;
    result: { cleared: boolean };
  };
  'acp.logout': {
    params: Record<string, never> | undefined;
    result: { ok: boolean; runtimeStatus?: RuntimeEnvironmentStatus };
  };

  // Captain Lifecycle
  'captain.create': {
    params: {
      alias: string;
      avatar?: string;
      accentColor?: string;
      pinned?: boolean;
      sortOrder?: number;
      groupTag?: string;
      archived?: boolean;
      description?: string;
      defaultWorkspacePath?: string;
      workspacePath?: string;
      additionalDirs?: string[];
      model?: string;
      acpThoughtLevel?: string;
      acpMode?: AcpMode | string;
      crewOverrides?: CrewDefaultsConfig;
      workflowPolicy?: WorkflowPolicy;
      initialPrompt?: string;
    };
    result: { captain: CaptainMeta; jam: Jam; card: ThreadCard };
  };
  'captain.update': {
    params: {
      captainId: CaptainId;
      alias?: string;
      avatar?: string;
      accentColor?: string;
      pinned?: boolean;
      sortOrder?: number;
      groupTag?: string;
      archived?: boolean;
      description?: string;
      defaultWorkspacePath?: string;
      workspacePath?: string;
      clearWorkspace?: boolean;
      additionalDirs?: string[];
      paused?: boolean;
    };
    result: { captain: CaptainMeta; jam?: Jam };
  };
  'captain.reorder': {
    params: { captainIds: CaptainId[] };
    result: { captains: CaptainMeta[] };
  };
  'captain.updateConfig': {
    params: {
      captainId: CaptainId;
      crewOverrides?: CrewDefaultsConfig | null;
      workflowPolicy?: WorkflowPolicy | null;
    };
    result: { captain: CaptainMeta };
  };
  'captain.resetContext': {
    params: { captainId: CaptainId };
    result: { jam: Jam; reset: boolean };
  };
  'captain.delete': {
    params: { captainId: CaptainId };
    result: { deleted: boolean; captainId: CaptainId };
  };

  // Crew Lifecycle
  'crew.dispatch': {
    params: {
      captainId: CaptainId;
      tasks?: DispatchTaskSpec[];
      title?: string;
      brief?: string;
      model?: string;
      role?: CrewRole;
      tier?: CrewDifficultyTier;
      tierReason?: string;
      thoughtLevel?: AcpThoughtLevel;
      mode?: AcpMode;
      executionTarget?: CrewExecutionTarget;
      skills?: string[];
      reviewTargetWorktreeId?: WorktreeId;
      workspacePath?: string;
      additionalDirs?: string[];
      useWorktree?: boolean;
      taskId?: TaskId;
      reason?: string;
      bypassConfirm?: boolean;
    };
    result: {
      status?: 'dispatched' | 'awaiting_confirmation' | string;
      dispatched?: DispatchedCrewSummary[];
      jam?: Jam;
      card?: ThreadCard;
      worktree?: WorktreeRecord | null;
      ask?: PendingAsk;
      pendingConfirm?: boolean;
    };
  };
  'crew.archive': {
    params: { jamId: JamId; crewId?: JamId; force?: boolean; discardWorktree?: boolean };
    result: { jam: Jam; settledAt?: string };
  };
  'crew.unarchive': {
    params: { jamId: JamId; crewId?: JamId };
    result: { jam: Jam; unarchived: boolean };
  };
  'crew.releasePerson': {
    params: { jamId: JamId; crewId?: JamId };
    result: { jam: Jam; personActive: boolean };
  };
  'crew.delete': {
    params: { jamId: JamId; crewId?: JamId; force?: boolean };
    result: { deleted: boolean; jamId: JamId; removedWorktreeIds?: WorktreeId[] };
  };

  // Standalone Session Lifecycle (v6)
  'session.create': {
    params:
      | {
          title?: string;
          workspacePath?: string;
          additionalDirs?: string[];
          model?: string;
          acpThoughtLevel?: AcpThoughtLevel | string;
          acpMode?: AcpMode | string;
        }
      | undefined;
    result: { jam: Jam; card: ThreadCard };
  };
  'session.update': {
    params: {
      sessionId: JamId;
      jamId?: JamId;
      title?: string;
      workspacePath?: string;
      additionalDirs?: string[];
      model?: string;
      acpThoughtLevel?: AcpThoughtLevel | string;
      acpMode?: AcpMode | string;
    };
    result: { jam: Jam; card: ThreadCard };
  };
  'session.promoteToCaptain': {
    params: {
      sessionId: JamId;
      jamId?: JamId;
      alias?: string;
      description?: string;
      avatar?: string;
    };
    result: { captain: CaptainMeta; jam: Jam; card: ThreadCard };
  };
  'session.archive': {
    params: { sessionId: JamId; jamId?: JamId };
    result: { jam: Jam; card: ThreadCard };
  };
  'session.unarchive': {
    params: { sessionId: JamId; jamId?: JamId };
    result: { jam: Jam; card: ThreadCard; unarchived: boolean };
  };
  'session.delete': {
    params: { sessionId: JamId; jamId?: JamId; force?: boolean };
    result: {
      deleted: boolean;
      sessionId: JamId;
      jamId: JamId;
      removedJamIds: JamId[];
      removedWorktreeIds: WorktreeId[];
    };
  };

  // Custom Models (v6)
  'models.testCustom': {
    params: {
      modelConfigId?: string;
      protocol: CustomModelProtocol;
      baseUrl: string;
      apiKey: string;
      modelId: string;
      supportsThinking?: boolean;
    };
    result: CustomModelTestResult;
  };

  // Chat & Session Controls
  'chat.send': {
    params: {
      jamId: JamId;
      text: string;
      delivery?: DeliveryMode;
      attachments?: ChatAttachment[];
      model?: string;
      acpThoughtLevel?: string;
      acpMode?: AcpMode | string;
    };
    result: { accepted: boolean; queued?: boolean; eventSeq?: number; jam: Jam };
  };
  'chat.stop': {
    params: { jamId: JamId };
    result: { stopped: boolean; jam: Jam };
  };
  'chat.compact': {
    params: { jamId: JamId };
    result: { jamId: JamId; compacting: boolean };
  };
  'chat.queue.list': {
    params: { jamId: JamId };
    result: { jamId: JamId; items: PendingQueueItem[] };
  };
  'chat.queue.cancel': {
    params: { jamId: JamId; itemId: string };
    result: { jamId: JamId; itemId: string; removed: boolean; items: PendingQueueItem[] };
  };
  'chat.queue.promoteInterrupt': {
    params: { jamId: JamId; itemId: string };
    result: { jamId: JamId; itemId: string; promoted: boolean; items: PendingQueueItem[] };
  };
  'chat.setConfig': {
    params: {
      jamId: JamId;
      configId: 'model' | 'thought_level' | 'mode' | string;
      value: string;
    };
    result: { jam: Jam; configOptions?: ConfigOptionSnapshot[] };
  };
  'chat.setWorkspace': {
    params: {
      jamId: JamId;
      workspacePath: string;
      additionalDirs?: string[];
      clear?: boolean;
    };
    result: { jam: Jam; recentWorkspaces?: WorkspaceOption[] };
  };
  'chat.markRead': {
    params: { jamId: JamId };
    result: { jam: Jam };
  };
  'chat.events': {
    params: { jamId: JamId; limit?: number; beforeSeq?: number };
    result: { jamId: JamId; events: EventRecord[]; hasMore?: boolean };
  };
  'chat.eventsSince': {
    params: { sinceSeq: number; limit?: number; captainId?: CaptainId };
    result: {
      events: EventRecord[];
      hasMore: boolean;
      nextSinceSeq: number;
      latestSeq: number;
    };
  };

  // Task Board
  'task.list': {
    params: { captainId?: CaptainId; status?: TaskStatus } | undefined;
    result: { tasks: CaptainTask[] };
  };
  'task.create': {
    params: {
      captainId: CaptainId;
      parentId?: TaskId;
      ownerJamId?: JamId;
      title: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      assigneeCrewId?: JamId;
      assigneeHuman?: boolean;
      blockedBy?: TaskId[];
    };
    result: { task: CaptainTask };
  };
  'task.update': {
    params: {
      taskId: TaskId;
      title?: string;
      description?: string;
      status?: TaskStatus;
      priority?: TaskPriority;
      parentId?: TaskId | null;
      ownerJamId?: JamId | null;
      assigneeCrewId?: JamId | null;
      assigneeHuman?: boolean;
      blockedBy?: TaskId[];
    };
    result: { task: CaptainTask; unlockedTasks?: CaptainTask[] };
  };
  'task.comment': {
    params: {
      taskId: TaskId;
      body: string;
      authorType?: string;
      authorId?: string;
      authorName?: string;
    };
    result: { task: CaptainTask; comment?: TaskComment };
  };
  'task.delete': {
    params: { taskId: TaskId };
    result: { deleted: boolean; taskId: TaskId; updatedTasks?: CaptainTask[] };
  };

  // Captain Drive & Skills Catalog
  'drive.list': {
    params: { captainId: CaptainId };
    result: { captainId: CaptainId; driveDir?: string; files: DriveFileInfo[] };
  };
  'drive.read': {
    params: { captainId: CaptainId; path: string };
    result: { captainId: CaptainId; path: string; content: string };
  };
  'drive.write': {
    params: { captainId: CaptainId; path: string; content: string; append?: boolean };
    result: { captainId: CaptainId; file: DriveFileInfo };
  };
  'skills.list': {
    params: { captainId?: CaptainId } | undefined;
    result: { skills: SkillCatalogItem[]; pstack: PstackStatus };
  };
  'skills.read': {
    params: { captainId?: CaptainId; source: SkillSource; name: string };
    result: { skill: SkillCatalogItem; content: string };
  };

  // Pending Asks & Approvals
  'ask.respond': {
    params: { askId: AskId; answer: AskAnswer };
    result: { ask: PendingAsk; resumed?: boolean; dispatchedJamIds?: JamId[] };
  };
  'ask.dismiss': {
    params: { askId: AskId; reason?: string };
    result: { ask: PendingAsk };
  };

  // Git, Worktree & Workspace Files
  'git.info': {
    params: { path?: string; jamId?: JamId };
    result: RepoInfo;
  };
  'git.diff': {
    params: {
      path?: string;
      jamId?: JamId;
      worktreeId?: WorktreeId;
      ignoreWhitespace?: boolean;
    };
    result: RepoDiff | WorktreeDiff;
  };
  'worktree.checkDirty': {
    params: { worktreeId?: WorktreeId; jamId?: JamId; path?: string };
    result: DirtyStatus;
  };
  'worktree.review': {
    params: {
      worktreeId: WorktreeId;
      reviewKind: WorktreeReviewKind;
      model?: string;
      thoughtLevel?: AcpThoughtLevel;
    };
    result: WorktreeReviewResult;
  };
  'worktree.merge': {
    params: {
      worktreeId: WorktreeId;
      strategy?: MergeStrategy;
      commitMessage?: string;
      archiveCrew?: boolean;
      settleThread?: boolean;
      forceBypassReview?: boolean;
    };
    result: WorktreeMergeResult;
  };
  'worktree.rebase': {
    params: {
      worktreeId: WorktreeId;
      conflictFiles?: string[];
      instructions?: string;
    };
    result: {
      dispatched: boolean;
      jamId: JamId;
      worktreeId: WorktreeId;
      conflictFiles: string[];
      jam?: Jam;
    };
  };
  'worktree.discard': {
    params: { worktreeId: WorktreeId; archiveCrew?: boolean; settleThread?: boolean; onlyIfClean?: boolean };
    result: { discarded: boolean; worktree?: WorktreeRecord };
  };
  'workspace.listFiles': {
    params: { path?: string; jamId?: JamId; query?: string; limit?: number };
    result: { root: string; files: WorkspaceFileEntry[]; truncated?: boolean };
  };

  // Settings & Desktop Native Shell
  'settings.update': {
    params: { settings: Partial<AppSettings> };
    result: AppSettings;
  };
  'desktop.setTheme': {
    params: { theme: ThemePreference };
    result: { theme: ThemePreference; applied?: boolean };
  };
  'desktop.pickFolder': {
    params: { defaultPath?: string; title?: string } | undefined;
    result: { path?: string; canceled: boolean };
  };
  'desktop.pickFile': {
    params: { defaultPath?: string; title?: string; extensions?: string[] } | undefined;
    result: { path?: string; canceled: boolean };
  };
  'desktop.saveAvatar': {
    params: { data: string; mimeType?: string; captainId?: CaptainId };
    result: { avatar: string; filename: string; url: string };
  };
  'desktop.openExternal': {
    params: { url: string };
    result: { opened: boolean };
  };
  'desktop.openPath': {
    params: { path: string };
    result: { opened: boolean };
  };
  'desktop.showInFolder': {
    params: { path: string };
    result: { opened: boolean };
  };
  'desktop.readFilePreview': {
    params: { path: string; maxBytes?: number };
    result: FilePreviewResult;
  };
  'desktop.inspectPaths': {
    params: { paths: string[] };
    result: {
      items: Array<{
        path: string;
        exists: boolean;
        isDir: boolean;
        isFile: boolean;
        size: number;
      }>;
    };
  };

  // Remote Relay, Pairing, Assets & Directory Browsing
  'remote.status': {
    params: Record<string, never> | undefined;
    result: RemoteStatus;
  };
  'remote.updateConfig': {
    params: {
      enabled?: boolean;
      relayUrl?: string;
      hostName?: string;
      closeToTray?: boolean;
      keepAwakeWhileActive?: boolean;
    };
    result: RemoteStatus;
  };
  'remote.startPairing': {
    params: { ttlSeconds?: number } | undefined;
    result: ActivePairingInfo;
  };
  'remote.cancelPairing': {
    params: Record<string, never> | undefined;
    result: { canceled: boolean };
  };
  'remote.approvePairing': {
    params: { pairId?: string; deviceName?: string };
    result: { approved: boolean; device: PairedDevice };
  };
  'remote.rejectPairing': {
    params: { pairId?: string };
    result: { rejected: boolean };
  };
  'remote.listDevices': {
    params: Record<string, never> | undefined;
    result: { devices: PairedDevice[]; onlineDeviceIds: string[] };
  };
  'remote.revokeDevice': {
    params: { deviceId: string };
    result: { revoked: boolean; deviceId: string };
  };
  'asset.getAvatar': {
    params: { avatar: string };
    result: AvatarAssetData;
  };
  'host.browseDir': {
    params: { path?: string } | undefined;
    result: HostBrowseResult;
  };
}

export type RpcMethod = keyof RpcContracts;
export type RpcParams<M extends RpcMethod> = RpcContracts[M]['params'];
export type RpcResult<M extends RpcMethod> = RpcContracts[M]['result'];

// ---------------------------------------------------------------------------
// WebSocket Frame Protocol
// ---------------------------------------------------------------------------

export type ClientFrame<M extends RpcMethod = RpcMethod> =
  | { type: 'auth'; token: string }
  | { type: 'ping'; ts?: number }
  | {
      type: 'subscribe';
      sinceSeq: number;
      captainId?: CaptainId;
      rootJamId?: JamId;
      omitEvents?: boolean;
      incremental?: boolean;
    }
  | { type: 'rpc'; id: string; method: M; params: RpcParams<M> };

export type ServerFrame =
  | { type: 'auth_ok'; serverVersion: string; latestSeq: number; connectionId?: string }
  | { type: 'auth_error'; error: RpcError }
  | { type: 'pong'; ts?: number }
  | { type: 'remote_state'; remote: RemoteStatus }
  | { type: 'event'; seq: number; payload: EventRecord }
  | { type: 'snapshot'; snapshot: StateSnapshot }
  | {
      type: 'resync_required';
      latestSeq?: number;
      payload?: { reason?: string; missedEvents?: number; latestSeq?: number };
    }
  | { type: 'rpc_result'; id: string; result?: unknown; error?: RpcError }
  | {
      type: 'delta';
      jamId: JamId;
      runId?: string;
      stream: 'text' | 'thinking' | 'tool';
      text: string;
      seq?: number;
      step?: DeltaStepPayload;
    }
  | { type: 'state_patch'; patch: StatePatch };
