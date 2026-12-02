import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  DEFAULT_COMPACT_AT,
  DEFAULT_COMPLEX_CREW_MODEL,
  DEFAULT_CREW_MODEL,
  DEFAULT_DISPATCH_MODE,
  DEFAULT_MAX_CREW,
  DEFAULT_MODEL,
  DEFAULT_THEME,
  DEFAULT_THOUGHT_LEVEL,
  EFFORT_LABELS,
  MAX_CONCURRENT_CREW_LIMIT,
  MODEL_GROUP_ORDER,
  formatCustomModelId,
  getSupportedEfforts,
  isCustomModelId,
  mergeModelsWithCustom,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  type AcpMode,
  type AcpThoughtLevel,
  type AntigravityModelInfo,
  type AppSettings,
  type CrewDefaultsConfig,
  type CrewDifficultyRouting,
  type CrewDifficultyTier,
  type CrewExecutionTarget,
  type CrewModelProfile,
  type CrewRole,
  type CustomModelConfig,
  type CustomModelProtocol,
  type CustomModelTestResult,
  type DispatchMode,
  type EffortTier,
  type RemoteSSHNodeConfig,
  type RemoteSSHTestResult,
  type ReviewGateMode,
  type RuntimeEnvironmentStatus,
  type ThemePreference,
  type WorkflowPolicy,
  type WorkspaceOption,
} from '../../shared/protocol';
import { bridge } from '../bridge';
import { isMacOS } from '../platform';
import {
  IconAlertTriangle,
  IconBranch,
  IconCheck,
  IconChevDown,
  IconChevRight,
  IconCloud,
  IconEdit,
  IconFolder,
  IconInfo,
  IconModel,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUsers,
} from './Icons';
import { ModelFamilyEffortSelect } from './Modals';

export interface SettingsViewProps {
  settings: AppSettings | null;
  runtimeStatus: RuntimeEnvironmentStatus | null;
  models: AntigravityModelInfo[];
  recentWorkspaces: WorkspaceOption[];
  onSetTheme: (theme: ThemePreference) => void;
}

const ACP_MODE_OPTIONS: Array<{ value: AcpMode; label: string; desc: string }> = [
  {
    value: 'auto',
    label: '全自动 (auto · 推荐默认)',
    desc: '自动放行常规工具与命令调用，零打扰连续推进，推荐日常使用',
  },
  {
    value: 'accept-edits',
    label: '自动编辑 (accept-edits)',
    desc: '自动批准文件读写，执行终端命令前仍询问确认',
  },
  {
    value: 'default',
    label: '默认询问 (default)',
    desc: '敏感文件修改与命令执行前均先向你请求审批',
  },
  {
    value: 'plan',
    label: '规划只读 (plan)',
    desc: '仅分析代码与输出实施计划，不改动任何文件',
  },
];

const THEME_OPTIONS: Array<{ value: ThemePreference; label: string; desc: string }> = [
  { value: 'system', label: '跟随系统', desc: '自动同步系统亮暗外观' },
  { value: 'light', label: '浅色外观', desc: '柔灰画布与纯白浮起面板' },
  { value: 'dark', label: '深色外观', desc: '低眩光沉浸暗色主题' },
];

const EXECUTION_TARGET_OPTIONS: Array<{
  value: CrewExecutionTarget;
  title: string;
  desc: string;
}> = [
  {
    value: 'local',
    title: '本机独立进程',
    desc: '每名船员独立运行本地 ACP 进程，并发响应最快、隔离彻底',
  },
  {
    value: 'lightweight',
    title: '本机轻量模式（省内存）',
    desc: '船员空闲 60 秒自动休眠释放内存，下次唤醒自动无感恢复会话',
  },
  {
    value: 'remote_ssh',
    title: '云端 SSH 船员节点',
    desc: '通过 SSH 在远端主机运行 ACP，彻底零本机 CPU / 内存占用',
  },
];

const CREW_ROLE_ROWS: Array<{
  role: CrewRole;
  title: string;
  desc: string;
}> = [
  {
    role: 'coder',
    title: '编码船员 (coder)',
    desc: '独立 Worktree 编码、修复与单测落地',
  },
  {
    role: 'explorer',
    title: '探索船员 (explorer)',
    desc: '只读调研、影响面扫描 (/blast-radius) 与上下文取证',
  },
  {
    role: 'reviewer',
    title: '审查船员 (reviewer)',
    desc: '独立审查 Worktree Diff (/thermos、/interrogate)',
  },
  {
    role: 'architect',
    title: '架构船员 (architect)',
    desc: '接口契约设计、模块拆分与方案对比 (/architect、/arena)',
  },
];

const REVIEW_GATE_OPTIONS: Array<{
  value: ReviewGateMode;
  title: string;
  desc: string;
}> = [
  {
    value: 'off',
    title: '关闭 (off)',
    desc: '直接允许合并 Worktree，不展示强门禁提示',
  },
  {
    value: 'recommend',
    title: '推荐 (recommend)',
    desc: '合并前提醒先派独立审查，允许随时直接合并',
  },
  {
    value: 'strict',
    title: '严格 (strict)',
    desc: '未通过独立审查时拦截直接合并，需审查通过或二次确认绕过',
  },
];

const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128000;

interface CustomModelFormState {
  editingId: string | null;
  name: string;
  protocol: CustomModelProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  contextWindowInput: string;
  supportsThinking: boolean;
  showApiKey: boolean;
}

function createEmptyCustomModelForm(): CustomModelFormState {
  return {
    editingId: null,
    name: '',
    protocol: 'openai',
    baseUrl: '',
    apiKey: '',
    modelId: '',
    contextWindowInput: String(DEFAULT_CUSTOM_CONTEXT_WINDOW),
    supportsThinking: false,
    showApiKey: false,
  };
}

const IconEyeToggle: React.FC<{ visible: boolean; size?: number }> = ({ visible, size = 14 }) =>
  visible ? (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  ) : (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );

function clampMaxCrew(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_CREW;
  return Math.max(1, Math.min(MAX_CONCURRENT_CREW_LIMIT, Math.round(n)));
}

function parseMaxCrew(raw: string): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n)) return DEFAULT_MAX_CREW;
  return Math.max(1, Math.min(MAX_CONCURRENT_CREW_LIMIT, n));
}

function parseCustomContextWindow(raw: string): number {
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(n) || n < 1024) return DEFAULT_CUSTOM_CONTEXT_WINDOW;
  return Math.min(4_000_000, n);
}

function normalizeCustomModels(raw?: CustomModelConfig[] | null): CustomModelConfig[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CustomModelConfig[] = [];
  for (const item of raw) {
    if (!item) continue;
    const id = (item.id ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const ctx =
      typeof item.contextWindow === 'number' &&
      Number.isFinite(item.contextWindow) &&
      item.contextWindow >= 1024
        ? Math.round(item.contextWindow)
        : DEFAULT_CUSTOM_CONTEXT_WINDOW;
    out.push({
      id,
      name: (item.name || item.modelId || id).trim(),
      protocol: item.protocol === 'anthropic' ? 'anthropic' : 'openai',
      baseUrl: (item.baseUrl ?? '').trim(),
      apiKey: (item.apiKey ?? '').trim(),
      modelId: (item.modelId ?? '').trim(),
      contextWindow: ctx,
      supportsThinking: Boolean(item.supportsThinking),
      enabled: item.enabled !== false,
    });
  }
  return out;
}

function serializeCustomModels(list?: CustomModelConfig[] | null): string {
  return JSON.stringify(normalizeCustomModels(list));
}

function generateCustomModelId(name: string, modelId: string, existing: CustomModelConfig[]): string {
  const used = new Set(existing.map((item) => item.id.toLowerCase()));
  const rawBase = (name || modelId || 'custom')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const base = rawBase || `model-${Date.now().toString(36)}`;
  if (!used.has(base)) return base;
  let seq = 2;
  while (used.has(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

function formatContextTokensShort(tokens?: number): string {
  const n = tokens && tokens > 0 ? tokens : DEFAULT_CUSTOM_CONTEXT_WINDOW;
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (n >= 1000) {
    return `${Math.round(n / 1000)}K`;
  }
  return String(n);
}

function parseAutoCompact(raw: string): number {
  const n = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(n) && n >= 20000 ? n : DEFAULT_COMPACT_AT;
}

function normalizeThoughtLevel(level?: string | null): AcpThoughtLevel {
  const clean = (level ?? '').trim().toLowerCase();
  if (clean === 'low' || clean === 'medium' || clean === 'high' || clean === 'xhigh') {
    return clean;
  }
  if (clean === 'max') return 'xhigh';
  return DEFAULT_THOUGHT_LEVEL;
}

function effortToThoughtLevel(effort: EffortTier): AcpThoughtLevel {
  return effort === 'max' ? 'xhigh' : effort;
}

function normalizeCrewProfile(raw?: CrewModelProfile | null): CrewModelProfile {
  const out: CrewModelProfile = {};
  if (raw?.model?.trim()) out.model = raw.model.trim();
  if (raw?.thoughtLevel) out.thoughtLevel = normalizeThoughtLevel(raw.thoughtLevel);
  if (raw?.mode) out.mode = raw.mode;
  if (raw?.executionTarget) out.executionTarget = raw.executionTarget;
  return out;
}

function normalizeTierProfile(raw?: CrewModelProfile | null): CrewModelProfile {
  const cleaned = normalizeCrewProfile(raw);
  delete cleaned.mode;
  delete cleaned.executionTarget;
  if (cleaned.model && isCustomModelId(cleaned.model)) {
    cleaned.model = formatCustomModelId(cleaned.model);
  }
  return cleaned;
}

function normalizeDifficultyRouting(raw?: CrewDifficultyRouting | null): CrewDifficultyRouting {
  const standard = normalizeTierProfile(raw?.standard);
  const rawComplex = normalizeTierProfile(raw?.complex);
  const rawComplexModel = rawComplex.model?.trim() || DEFAULT_COMPLEX_CREW_MODEL;
  const complexModel = isCustomModelId(rawComplexModel)
    ? formatCustomModelId(rawComplexModel)
    : rawComplexModel;
  const complexThought = rawComplex.thoughtLevel
    ? normalizeThoughtLevel(rawComplex.thoughtLevel)
    : isCustomModelId(complexModel)
      ? undefined
      : DEFAULT_THOUGHT_LEVEL;

  return {
    enabled: raw?.enabled ?? true,
    standard,
    complex: {
      model: complexModel,
      ...(complexThought ? { thoughtLevel: complexThought } : {}),
    },
  };
}

function normalizeCrewDefaults(raw?: CrewDefaultsConfig | null): CrewDefaultsConfig {
  const def = raw?.defaultProfile;
  const roleProfiles: Partial<Record<CrewRole, CrewModelProfile>> = {};
  for (const { role } of CREW_ROLE_ROWS) {
    const cleaned = normalizeCrewProfile(raw?.roleProfiles?.[role]);
    if (Object.keys(cleaned).length > 0) {
      roleProfiles[role] = cleaned;
    }
  }
  return {
    defaultProfile: {
      model: def?.model?.trim() || DEFAULT_CREW_MODEL,
      thoughtLevel: normalizeThoughtLevel(def?.thoughtLevel),
      mode: (def?.mode as AcpMode) || 'auto',
      executionTarget: (def?.executionTarget as CrewExecutionTarget) || 'local',
    },
    difficultyRouting: normalizeDifficultyRouting(raw?.difficultyRouting),
    roleProfiles,
  };
}

function normalizeRemoteSsh(raw?: RemoteSSHNodeConfig | null): RemoteSSHNodeConfig {
  const parsedPort =
    typeof raw?.port === 'number' && Number.isFinite(raw.port) && raw.port > 0 && raw.port <= 65535
      ? Math.round(raw.port)
      : 22;
  return {
    enabled: Boolean(raw?.enabled),
    label: raw?.label ?? '',
    host: raw?.host ?? '',
    port: parsedPort,
    identityFile: raw?.identityFile ?? '',
    remoteBin: raw?.remoteBin?.trim() || 'antigravity',
    remoteWorkspace: raw?.remoteWorkspace ?? '',
  };
}

function normalizeWorkflowPolicy(raw?: WorkflowPolicy | null): WorkflowPolicy {
  const gate = raw?.reviewGateMode;
  return {
    enabled: raw?.enabled ?? true,
    designBeforeComplexCode: raw?.designBeforeComplexCode ?? true,
    blastRadiusBeforeCriticalEdit: raw?.blastRadiusBeforeCriticalEdit ?? true,
    autoDeslopBeforeReport: raw?.autoDeslopBeforeReport ?? true,
    reviewGateMode: gate === 'off' || gate === 'recommend' || gate === 'strict' ? gate : 'recommend',
    enableDecisionTrail: raw?.enableDecisionTrail ?? true,
  };
}

function serializeRemoteSsh(cfg: RemoteSSHNodeConfig): string {
  return JSON.stringify({
    enabled: Boolean(cfg.enabled),
    label: (cfg.label ?? '').trim(),
    host: (cfg.host ?? '').trim(),
    port: cfg.port || 22,
    identityFile: (cfg.identityFile ?? '').trim(),
    remoteBin: (cfg.remoteBin ?? '').trim() || 'antigravity',
    remoteWorkspace: (cfg.remoteWorkspace ?? '').trim(),
  });
}

function folderBaseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

function formatPickError(err: unknown): string {
  const rec = err as { code?: string; message?: string } | null;
  const msg = err instanceof Error ? err.message : rec?.message || String(err);
  if (rec?.code === 'FORBIDDEN') {
    return `所选目录无权访问（FORBIDDEN）：${msg}`;
  }
  return msg || '选择目录失败';
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  settings,
  runtimeStatus,
  models,
  recentWorkspaces,
  onSetTheme,
}) => {
  const [draft, setDraft] = useState<AppSettings>(() => ({
    themePreference: settings?.themePreference ?? DEFAULT_THEME,
    defaultModel: settings?.defaultModel ?? DEFAULT_MODEL,
    defaultThoughtLevel: normalizeThoughtLevel(settings?.defaultThoughtLevel),
    defaultMode: (settings?.defaultMode as AcpMode) || 'auto',
    dispatchMode: settings?.dispatchMode ?? DEFAULT_DISPATCH_MODE,
    autoWakeCaptain: settings?.autoWakeCaptain ?? true,
    maxConcurrentCrew: clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW),
    autoCompactAt: settings?.autoCompactAt ?? DEFAULT_COMPACT_AT,
    knownProjects: settings?.knownProjects ?? [],
    antigravityBinPath: settings?.antigravityBinPath ?? '',
    acpSandbox: Boolean(settings?.acpSandbox),
    acpDisableTelemetry: Boolean(settings?.acpDisableTelemetry),
    crewDefaults: normalizeCrewDefaults(settings?.crewDefaults),
    remoteSsh: normalizeRemoteSsh(settings?.remoteSsh),
    workflowPolicy: normalizeWorkflowPolicy(settings?.workflowPolicy),
    customModels: normalizeCustomModels(settings?.customModels),
  }));

  const [envStatus, setEnvStatus] = useState<RuntimeEnvironmentStatus | null>(runtimeStatus);
  const [maxCrewInput, setMaxCrewInput] = useState(
    String(clampMaxCrew(settings?.maxConcurrentCrew ?? DEFAULT_MAX_CREW)),
  );
  const [autoCompactInput, setAutoCompactInput] = useState(
    String(settings?.autoCompactAt ?? DEFAULT_COMPACT_AT),
  );
  const [sshPortInput, setSshPortInput] = useState(String(settings?.remoteSsh?.port || 22));
  const [roleMatrixOpen, setRoleMatrixOpen] = useState(false);
  const [customFormOpen, setCustomFormOpen] = useState(false);
  const [customForm, setCustomForm] = useState<CustomModelFormState>(() =>
    createEmptyCustomModelForm(),
  );
  const [customFormError, setCustomFormError] = useState<string | null>(null);
  const [testingCustomForm, setTestingCustomForm] = useState(false);
  const [customFormTestResult, setCustomFormTestResult] = useState<CustomModelTestResult | null>(
    null,
  );
  const [testingCardIds, setTestingCardIds] = useState<Record<string, boolean>>({});
  const [cardTestResults, setCardTestResults] = useState<
    Record<string, CustomModelTestResult | undefined>
  >({});
  const [testingSsh, setTestingSsh] = useState(false);
  const [sshTestResult, setSshTestResult] = useState<RemoteSSHTestResult | null>(null);
  const [newProjectPath, setNewProjectPath] = useState('');
  const [pickingFolder, setPickingFolder] = useState(false);
  const [saving, setSaving] = useState(false);
  const [applyingBinPath, setApplyingBinPath] = useState(false);
  const [probing, setProbing] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [projectBusy, setProjectBusy] = useState(false);
  const [statusFeedback, setStatusFeedback] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [binPathFeedback, setBinPathFeedback] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);
  const [runtimeMsg, setRuntimeMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  const [projectFeedback, setProjectFeedback] = useState<{
    tone: 'ok' | 'error';
    text: string;
  } | null>(null);

  const dirtyRef = useRef<Set<keyof AppSettings>>(new Set());

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    dirtyRef.current.add(key);
    setDraft((prev) => ({ ...prev, [key]: value }));
    setStatusFeedback(null);
  };

  useEffect(() => {
    if (!settings) return;
    const dirty = dirtyRef.current;
    setDraft((prev) => ({
      themePreference: settings.themePreference ?? DEFAULT_THEME,
      defaultModel: dirty.has('defaultModel') ? prev.defaultModel : settings.defaultModel,
      defaultThoughtLevel: dirty.has('defaultThoughtLevel')
        ? prev.defaultThoughtLevel
        : normalizeThoughtLevel(settings.defaultThoughtLevel),
      defaultMode: dirty.has('defaultMode')
        ? prev.defaultMode
        : (settings.defaultMode as AcpMode) || 'auto',
      dispatchMode: dirty.has('dispatchMode') ? prev.dispatchMode : settings.dispatchMode,
      autoWakeCaptain: dirty.has('autoWakeCaptain')
        ? prev.autoWakeCaptain
        : settings.autoWakeCaptain,
      maxConcurrentCrew: dirty.has('maxConcurrentCrew')
        ? prev.maxConcurrentCrew
        : clampMaxCrew(settings.maxConcurrentCrew),
      autoCompactAt: dirty.has('autoCompactAt') ? prev.autoCompactAt : settings.autoCompactAt,
      knownProjects: settings.knownProjects ?? [],
      antigravityBinPath: dirty.has('antigravityBinPath')
        ? prev.antigravityBinPath
        : settings.antigravityBinPath ?? '',
      acpSandbox: dirty.has('acpSandbox') ? prev.acpSandbox : Boolean(settings.acpSandbox),
      acpDisableTelemetry: dirty.has('acpDisableTelemetry')
        ? prev.acpDisableTelemetry
        : Boolean(settings.acpDisableTelemetry),
      crewDefaults: dirty.has('crewDefaults')
        ? prev.crewDefaults
        : normalizeCrewDefaults(settings.crewDefaults),
      remoteSsh: dirty.has('remoteSsh')
        ? prev.remoteSsh
        : normalizeRemoteSsh(settings.remoteSsh),
      workflowPolicy: dirty.has('workflowPolicy')
        ? prev.workflowPolicy
        : normalizeWorkflowPolicy(settings.workflowPolicy),
      customModels: dirty.has('customModels')
        ? prev.customModels
        : normalizeCustomModels(settings.customModels),
    }));
    if (!dirty.has('maxConcurrentCrew')) {
      setMaxCrewInput(String(clampMaxCrew(settings.maxConcurrentCrew ?? DEFAULT_MAX_CREW)));
    }
    if (!dirty.has('autoCompactAt')) {
      setAutoCompactInput(String(settings.autoCompactAt ?? DEFAULT_COMPACT_AT));
    }
    if (!dirty.has('remoteSsh')) {
      setSshPortInput(String(settings.remoteSsh?.port || 22));
    }
  }, [settings]);

  useEffect(() => {
    if (runtimeStatus) setEnvStatus(runtimeStatus);
  }, [runtimeStatus]);

  const customModels = useMemo(
    () => normalizeCustomModels(draft.customModels),
    [draft.customModels],
  );
  const catalogModels = useMemo(() => {
    const base = models.length > 0 ? models : ANTIGRAVITY_MODELS;
    return mergeModelsWithCustom(base, customModels);
  }, [models, customModels]);
  const families = useMemo(
    () => resolveModelFamilies(undefined, catalogModels).families,
    [catalogModels],
  );
  const groupedFamilies = useMemo(() => {
    return MODEL_GROUP_ORDER.map((group) => ({
      group,
      items: families.filter((f) => f.group === group),
    })).filter((g) => g.items.length > 0);
  }, [families]);

  const crewDefaults = normalizeCrewDefaults(draft.crewDefaults);
  const crewDefaultProfile = crewDefaults.defaultProfile!;
  const difficultyRouting = crewDefaults.difficultyRouting!;
  const remoteSsh = normalizeRemoteSsh(draft.remoteSsh);
  const workflowPolicy = normalizeWorkflowPolicy(draft.workflowPolicy);

  const customizedRoleCount = useMemo(() => {
    const map = crewDefaults.roleProfiles ?? {};
    return CREW_ROLE_ROWS.filter(({ role }) => {
      const p = map[role];
      return Boolean(p && (p.model || p.thoughtLevel || p.mode || p.executionTarget));
    }).length;
  }, [crewDefaults.roleProfiles]);

  const updateCrewDefaultProfile = (patch: Partial<CrewModelProfile>) => {
    const next: CrewDefaultsConfig = {
      defaultProfile: {
        ...crewDefaultProfile,
        ...patch,
      },
      difficultyRouting: crewDefaults.difficultyRouting,
      roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
    };
    updateField('crewDefaults', next);
  };

  const resolveTierProfilePatch = (
    tier: CrewDifficultyTier,
    base: CrewModelProfile | undefined,
    patch: Partial<CrewModelProfile>,
  ): CrewModelProfile => {
    const merged: CrewModelProfile = { ...(base ?? {}), ...patch };
    delete merged.mode;
    delete merged.executionTarget;
    const trimmedModel = merged.model?.trim() || '';
    if (trimmedModel) {
      if (isCustomModelId(trimmedModel)) {
        const canonical = formatCustomModelId(trimmedModel);
        merged.model = canonical;
        const fam = families.find((f) => f.id === canonical);
        if (fam && !fam.supportsThinking) {
          delete merged.thoughtLevel;
        }
      } else {
        merged.model = trimmedModel;
      }
    } else {
      delete merged.model;
    }
    if (tier === 'complex' && !merged.model) {
      merged.model = DEFAULT_COMPLEX_CREW_MODEL;
    }
    if (tier === 'complex' && merged.model && !isCustomModelId(merged.model) && !merged.thoughtLevel) {
      merged.thoughtLevel = DEFAULT_THOUGHT_LEVEL;
    }
    return merged;
  };

  const updateCrewDifficultyRouting = (patch: {
    enabled?: boolean;
    standard?: Partial<CrewModelProfile>;
    complex?: Partial<CrewModelProfile>;
  }) => {
    const cur = difficultyRouting;
    const nextRouting = normalizeDifficultyRouting({
      enabled: patch.enabled !== undefined ? patch.enabled : cur.enabled,
      standard:
        patch.standard !== undefined
          ? resolveTierProfilePatch('standard', cur.standard, patch.standard)
          : cur.standard,
      complex:
        patch.complex !== undefined
          ? resolveTierProfilePatch('complex', cur.complex, patch.complex)
          : cur.complex,
    });
    updateField('crewDefaults', {
      defaultProfile: { ...crewDefaultProfile },
      difficultyRouting: nextRouting,
      roleProfiles: { ...(crewDefaults.roleProfiles ?? {}) },
    });
  };

  const updateCrewRoleProfile = (role: CrewRole, patch: Partial<CrewModelProfile>) => {
    const cur = { ...(crewDefaults.roleProfiles?.[role] ?? {}) };
    const merged: CrewModelProfile = { ...cur, ...patch };
    const cleaned = normalizeCrewProfile(merged);
    const nextRoles: Partial<Record<CrewRole, CrewModelProfile>> = {
      ...(crewDefaults.roleProfiles ?? {}),
    };
    if (Object.keys(cleaned).length > 0) {
      nextRoles[role] = cleaned;
    } else {
      delete nextRoles[role];
    }
    updateField('crewDefaults', {
      defaultProfile: { ...crewDefaultProfile },
      difficultyRouting: crewDefaults.difficultyRouting,
      roleProfiles: nextRoles,
    });
  };

  const updateRemoteSshField = <K extends keyof RemoteSSHNodeConfig>(
    key: K,
    value: RemoteSSHNodeConfig[K],
  ) => {
    setSshTestResult(null);
    updateField('remoteSsh', {
      ...remoteSsh,
      [key]: value,
    });
  };

  const updateWorkflowPolicyField = <K extends keyof WorkflowPolicy>(
    key: K,
    value: WorkflowPolicy[K],
  ) => {
    updateField('workflowPolicy', {
      ...workflowPolicy,
      [key]: value,
    });
  };

  // Detect unsaved changes across orchestration, captain defaults, crew defaults, custom models, remote SSH & workflow policy
  const hasUnsavedMainSettings = useMemo(() => {
    if (!settings) return false;
    const maxCrewVal = parseMaxCrew(maxCrewInput);
    const compactVal = parseAutoCompact(autoCompactInput);
    const savedThought = normalizeThoughtLevel(settings.defaultThoughtLevel);
    const draftThought = normalizeThoughtLevel(draft.defaultThoughtLevel);
    const savedCrew = JSON.stringify(normalizeCrewDefaults(settings.crewDefaults));
    const draftCrew = JSON.stringify(normalizeCrewDefaults(draft.crewDefaults));
    const savedSsh = serializeRemoteSsh(normalizeRemoteSsh(settings.remoteSsh));
    const draftSsh = serializeRemoteSsh(normalizeRemoteSsh(draft.remoteSsh));
    const savedPolicy = JSON.stringify(normalizeWorkflowPolicy(settings.workflowPolicy));
    const draftPolicy = JSON.stringify(normalizeWorkflowPolicy(draft.workflowPolicy));
    const savedCustomModels = serializeCustomModels(settings.customModels);
    const draftCustomModels = serializeCustomModels(draft.customModels);

    return (
      draft.defaultModel !== settings.defaultModel ||
      draftThought !== savedThought ||
      draft.defaultMode !== (settings.defaultMode || 'auto') ||
      draft.dispatchMode !== settings.dispatchMode ||
      draft.autoWakeCaptain !== settings.autoWakeCaptain ||
      maxCrewVal !== clampMaxCrew(settings.maxConcurrentCrew) ||
      compactVal !== (settings.autoCompactAt ?? DEFAULT_COMPACT_AT) ||
      Boolean(draft.acpSandbox) !== Boolean(settings.acpSandbox) ||
      Boolean(draft.acpDisableTelemetry) !== Boolean(settings.acpDisableTelemetry) ||
      draftCrew !== savedCrew ||
      draftSsh !== savedSsh ||
      draftPolicy !== savedPolicy ||
      draftCustomModels !== savedCustomModels
    );
  }, [settings, draft, maxCrewInput, autoCompactInput]);

  const binPathDirty = useMemo(() => {
    if (!settings) return false;
    return (draft.antigravityBinPath ?? '').trim() !== (settings.antigravityBinPath ?? '').trim();
  }, [settings, draft.antigravityBinPath]);

  const hasAnyUnsaved = hasUnsavedMainSettings || binPathDirty;

  const handleResetDraft = () => {
    if (!settings) return;
    dirtyRef.current.clear();
    const resetMaxCrew = clampMaxCrew(settings.maxConcurrentCrew ?? DEFAULT_MAX_CREW);
    setDraft({
      themePreference: settings.themePreference ?? DEFAULT_THEME,
      defaultModel: settings.defaultModel ?? DEFAULT_MODEL,
      defaultThoughtLevel: normalizeThoughtLevel(settings.defaultThoughtLevel),
      defaultMode: (settings.defaultMode as AcpMode) || 'auto',
      dispatchMode: settings.dispatchMode ?? DEFAULT_DISPATCH_MODE,
      autoWakeCaptain: settings.autoWakeCaptain ?? true,
      maxConcurrentCrew: resetMaxCrew,
      autoCompactAt: settings.autoCompactAt ?? DEFAULT_COMPACT_AT,
      knownProjects: settings.knownProjects ?? [],
      antigravityBinPath: settings.antigravityBinPath ?? '',
      acpSandbox: Boolean(settings.acpSandbox),
      acpDisableTelemetry: Boolean(settings.acpDisableTelemetry),
      crewDefaults: normalizeCrewDefaults(settings.crewDefaults),
      remoteSsh: normalizeRemoteSsh(settings.remoteSsh),
      workflowPolicy: normalizeWorkflowPolicy(settings.workflowPolicy),
      customModels: normalizeCustomModels(settings.customModels),
    });
    setMaxCrewInput(String(resetMaxCrew));
    setAutoCompactInput(String(settings.autoCompactAt ?? DEFAULT_COMPACT_AT));
    setSshPortInput(String(settings.remoteSsh?.port || 22));
    setCustomFormOpen(false);
    setCustomForm(createEmptyCustomModelForm());
    setCustomFormError(null);
    setCustomFormTestResult(null);
    setCardTestResults({});
    setSshTestResult(null);
    setStatusFeedback(null);
    setBinPathFeedback(null);
  };

  const handleSave = async () => {
    setSaving(true);
    setStatusFeedback(null);
    const maxCrewVal = parseMaxCrew(maxCrewInput);
    setMaxCrewInput(String(maxCrewVal));
    const compactVal = parseAutoCompact(autoCompactInput);
    setAutoCompactInput(String(compactVal));
    const normalizedThought = normalizeThoughtLevel(draft.defaultThoughtLevel);
    const parsedPort = Number.parseInt(sshPortInput.trim(), 10);
    const cleanSsh: RemoteSSHNodeConfig = {
      enabled: Boolean(remoteSsh.enabled),
      label: (remoteSsh.label ?? '').trim() || undefined,
      host: (remoteSsh.host ?? '').trim(),
      port: Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22,
      identityFile: (remoteSsh.identityFile ?? '').trim() || undefined,
      remoteBin: (remoteSsh.remoteBin ?? '').trim() || 'antigravity',
      remoteWorkspace: (remoteSsh.remoteWorkspace ?? '').trim() || undefined,
    };
    setSshPortInput(String(cleanSsh.port));
    const cleanCustomModels = normalizeCustomModels(draft.customModels);

    try {
      const updated = await bridge.updateSettings({
        defaultModel: draft.defaultModel,
        defaultThoughtLevel: normalizedThought,
        defaultMode: draft.defaultMode,
        dispatchMode: draft.dispatchMode,
        autoWakeCaptain: draft.autoWakeCaptain,
        maxConcurrentCrew: maxCrewVal,
        autoCompactAt: compactVal,
        antigravityBinPath: (draft.antigravityBinPath ?? '').trim(),
        acpSandbox: Boolean(draft.acpSandbox),
        acpDisableTelemetry: Boolean(draft.acpDisableTelemetry),
        crewDefaults: normalizeCrewDefaults(draft.crewDefaults),
        remoteSsh: cleanSsh,
        workflowPolicy: normalizeWorkflowPolicy(draft.workflowPolicy),
        customModels: cleanCustomModels,
      });
      dirtyRef.current.clear();
      const savedMaxCrew = clampMaxCrew(updated.maxConcurrentCrew ?? maxCrewVal);
      setMaxCrewInput(String(savedMaxCrew));
      setDraft({
        ...updated,
        maxConcurrentCrew: savedMaxCrew,
        defaultThoughtLevel: normalizeThoughtLevel(updated.defaultThoughtLevel),
        crewDefaults: normalizeCrewDefaults(updated.crewDefaults),
        remoteSsh: normalizeRemoteSsh(updated.remoteSsh),
        workflowPolicy: normalizeWorkflowPolicy(updated.workflowPolicy),
        customModels: normalizeCustomModels(updated.customModels),
      });
      setStatusFeedback({ tone: 'ok', text: '全部设置已保存并实时生效' });
      setBinPathFeedback(null);
    } catch (err) {
      setStatusFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleOpenAddCustomModel = () => {
    setCustomForm(createEmptyCustomModelForm());
    setCustomFormError(null);
    setCustomFormTestResult(null);
    setCustomFormOpen(true);
  };

  const handleEditCustomModel = (item: CustomModelConfig) => {
    setCustomForm({
      editingId: item.id,
      name: item.name,
      protocol: item.protocol,
      baseUrl: item.baseUrl,
      apiKey: item.apiKey,
      modelId: item.modelId,
      contextWindowInput: String(item.contextWindow ?? DEFAULT_CUSTOM_CONTEXT_WINDOW),
      supportsThinking: Boolean(item.supportsThinking),
      showApiKey: false,
    });
    setCustomFormError(null);
    setCustomFormTestResult(null);
    setCustomFormOpen(true);
  };

  const handleToggleCustomModelEnabled = (id: string, enabled: boolean) => {
    const next = customModels.map((item) => (item.id === id ? { ...item, enabled } : item));
    updateField('customModels', next);
  };

  const handleDeleteCustomModel = (id: string) => {
    const next = customModels.filter((item) => item.id !== id);
    updateField('customModels', next);
    setCardTestResults((prev) => {
      if (!(id in prev)) return prev;
      const copy = { ...prev };
      delete copy[id];
      return copy;
    });
    if (customForm.editingId === id) {
      setCustomFormOpen(false);
      setCustomForm(createEmptyCustomModelForm());
      setCustomFormError(null);
      setCustomFormTestResult(null);
    }
  };

  const handleTestCustomModelCard = async (item: CustomModelConfig) => {
    if (!item.baseUrl.trim() || !item.apiKey.trim() || !item.modelId.trim()) {
      setCardTestResults((prev) => ({
        ...prev,
        [item.id]: { ok: false, error: '配置缺少 Base URL、API Key 或 Model ID，请先编辑补全' },
      }));
      return;
    }
    setTestingCardIds((prev) => ({ ...prev, [item.id]: true }));
    setCardTestResults((prev) => ({ ...prev, [item.id]: undefined }));
    try {
      const res = await bridge.testCustomModel({
        protocol: item.protocol,
        baseUrl: item.baseUrl.trim(),
        apiKey: item.apiKey.trim(),
        modelId: item.modelId.trim(),
        supportsThinking: Boolean(item.supportsThinking),
      });
      setCardTestResults((prev) => ({ ...prev, [item.id]: res }));
    } catch (err) {
      setCardTestResults((prev) => ({
        ...prev,
        [item.id]: { ok: false, error: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      setTestingCardIds((prev) => ({ ...prev, [item.id]: false }));
    }
  };

  const handleTestCustomModelForm = async () => {
    const baseUrl = customForm.baseUrl.trim();
    const apiKey = customForm.apiKey.trim();
    const modelId = customForm.modelId.trim();
    if (!baseUrl || !apiKey || !modelId) {
      setCustomFormTestResult({
        ok: false,
        error: '请先填写 Base URL、API Key 与 Model ID 后再测试连通',
      });
      return;
    }
    setTestingCustomForm(true);
    setCustomFormError(null);
    setCustomFormTestResult(null);
    try {
      const res = await bridge.testCustomModel({
        protocol: customForm.protocol,
        baseUrl,
        apiKey,
        modelId,
        supportsThinking: customForm.supportsThinking,
      });
      setCustomFormTestResult(res);
    } catch (err) {
      setCustomFormTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingCustomForm(false);
    }
  };

  const handleSubmitCustomModelForm = () => {
    const name = customForm.name.trim();
    const baseUrl = customForm.baseUrl.trim();
    const apiKey = customForm.apiKey.trim();
    const modelId = customForm.modelId.trim();
    if (!name) {
      setCustomFormError('请填写模型显示名称（如 DeepSeek V3.2）');
      return;
    }
    if (!baseUrl) {
      setCustomFormError('请填写 Base URL（如 https://api.deepseek.com/v1）');
      return;
    }
    if (!apiKey) {
      setCustomFormError('请填写 API Key');
      return;
    }
    if (!modelId) {
      setCustomFormError('请填写 Model ID（如 deepseek-chat）');
      return;
    }
    const contextWindow = parseCustomContextWindow(customForm.contextWindowInput);

    if (customForm.editingId) {
      const next = customModels.map((item) =>
        item.id === customForm.editingId
          ? {
              ...item,
              name,
              protocol: customForm.protocol,
              baseUrl,
              apiKey,
              modelId,
              contextWindow,
              supportsThinking: customForm.supportsThinking,
            }
          : item,
      );
      updateField('customModels', next);
    } else {
      const id = generateCustomModelId(name, modelId, customModels);
      const nextItem: CustomModelConfig = {
        id,
        name,
        protocol: customForm.protocol,
        baseUrl,
        apiKey,
        modelId,
        contextWindow,
        supportsThinking: customForm.supportsThinking,
        enabled: true,
      };
      updateField('customModels', [...customModels, nextItem]);
    }

    setCustomFormOpen(false);
    setCustomForm(createEmptyCustomModelForm());
    setCustomFormError(null);
    setCustomFormTestResult(null);
  };

  const handleTestRemoteSSH = async () => {
    const cleanHost = (remoteSsh.host ?? '').trim();
    if (!cleanHost) {
      setSshTestResult({ ok: false, error: '请先填写 SSH 主机（例如 user@dev-cloud）' });
      return;
    }
    const parsedPort = Number.parseInt(sshPortInput.trim(), 10);
    const port =
      Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 22;
    setTestingSsh(true);
    setSshTestResult(null);
    try {
      const res = await bridge.testRemoteSSH({
        host: cleanHost,
        port,
        identityFile: (remoteSsh.identityFile ?? '').trim() || undefined,
        remoteBin: (remoteSsh.remoteBin ?? '').trim() || 'antigravity',
      });
      setSshTestResult(res);
    } catch (err) {
      setSshTestResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingSsh(false);
    }
  };

  // Dedicated CLI path apply — ONLY updates `antigravityBinPath` without silently saving other unsaved blocks!
  const handleApplyBinPath = async () => {
    setApplyingBinPath(true);
    setBinPathFeedback(null);
    const cleanPath = (draft.antigravityBinPath ?? '').trim();
    try {
      const updated = await bridge.updateSettings({ antigravityBinPath: cleanPath });
      dirtyRef.current.delete('antigravityBinPath');
      setDraft((prev) => ({
        ...prev,
        antigravityBinPath: updated.antigravityBinPath ?? cleanPath,
      }));
      setBinPathFeedback({
        tone: 'ok',
        text: cleanPath
          ? '自定义 CLI 路径已应用，可点击上方「重新探测」验证'
          : '已清空自定义路径并恢复自动探测',
      });
    } catch (err) {
      setBinPathFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setApplyingBinPath(false);
    }
  };

  const handleProbeRuntime = async () => {
    setProbing(true);
    setRuntimeMsg(null);
    try {
      const res = await bridge.probeRuntime({ refresh: true, fullAcp: true });
      setEnvStatus(res.runtimeStatus);
      setRuntimeMsg({ tone: 'ok', text: '已完成官方 ACP 运行时探测与模型同步' });
    } catch (err) {
      setRuntimeMsg({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProbing(false);
    }
  };

  const handleLogoutAcp = async () => {
    setLoggingOut(true);
    setRuntimeMsg(null);
    try {
      const res = await bridge.logoutAcp();
      if (res.runtimeStatus) setEnvStatus(res.runtimeStatus);
      setConfirmLogout(false);
      setRuntimeMsg({ tone: 'ok', text: '已退出当前 Antigravity CLI 登录态' });
    } catch (err) {
      setRuntimeMsg({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoggingOut(false);
    }
  };

  const handlePickProject = async () => {
    if (pickingFolder || projectBusy) return;
    setPickingFolder(true);
    setProjectFeedback(null);
    try {
      const picked = await bridge.pickFolder(
        newProjectPath.trim() || undefined,
        '选择本机项目目录',
      );
      if (picked) setNewProjectPath(picked);
    } catch (err) {
      setProjectFeedback({ tone: 'error', text: formatPickError(err) });
    } finally {
      setPickingFolder(false);
    }
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = newProjectPath.trim();
    if (!raw) return;
    const current = draft.knownProjects ?? [];
    if (current.some((p) => p.path.toLowerCase() === raw.toLowerCase())) {
      setProjectFeedback({ tone: 'ok', text: '该目录已在常用项目列表中' });
      setNewProjectPath('');
      return;
    }
    const nextEntry: WorkspaceOption = {
      path: raw,
      name: folderBaseName(raw),
      isGit: false,
    };
    const nextList = [...current, nextEntry];
    setProjectBusy(true);
    setProjectFeedback(null);
    try {
      const updated = await bridge.updateSettings({ knownProjects: nextList });
      setDraft((prev) => ({ ...prev, knownProjects: updated.knownProjects ?? nextList }));
      setNewProjectPath('');
      setProjectFeedback({ tone: 'ok', text: '已添加到常用项目列表' });
    } catch (err) {
      setProjectFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProjectBusy(false);
    }
  };

  const handleRemoveProject = async (targetPath: string) => {
    const nextList = (draft.knownProjects ?? []).filter(
      (p) => p.path.toLowerCase() !== targetPath.toLowerCase(),
    );
    setProjectBusy(true);
    setProjectFeedback(null);
    try {
      const updated = await bridge.updateSettings({ knownProjects: nextList });
      setDraft((prev) => ({ ...prev, knownProjects: updated.knownProjects ?? nextList }));
      setProjectFeedback({ tone: 'ok', text: '已移除常用项目目录' });
    } catch (err) {
      setProjectFeedback({
        tone: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProjectBusy(false);
    }
  };

  const acpReady = Boolean(envStatus?.acpReady);
  const authRequired = Boolean(envStatus?.authRequired);
  const cliPathDisplay =
    envStatus?.antigravityBinPath ||
    (draft.antigravityBinPath ?? '').trim() ||
    '自动从系统 PATH / 官方目录探测';

  const manualPathSet = useMemo(
    () => new Set((draft.knownProjects ?? []).map((p) => p.path.toLowerCase())),
    [draft.knownProjects],
  );
  const discoveredOnly = useMemo(
    () => recentWorkspaces.filter((w) => !manualPathSet.has(w.path.toLowerCase())),
    [recentWorkspaces, manualPathSet],
  );

  return (
    <section className="capy-main-card capy-page-card">
      {/* 44px Internal Panel Header */}
      <header className="capy-card-header">
        <IconSettings size={15} />
        <span style={{ fontSize: 14, fontWeight: 550 }}>设置</span>
        {hasAnyUnsaved && (
          <span className="badge primary" style={{ marginLeft: 4 }}>
            有未保存更改
          </span>
        )}
      </header>

      <div className="capy-settings-scroll">
        <div className="capy-settings-inner">
          {/* Block 1: 外观与窗口 */}
          <section className="capy-settings-section">
            <div>
              <div className="capy-settings-section-title">1. 外观与窗口</div>
              <div className="capy-settings-section-desc">
                切换后立即同步画布色彩变量与 MyGo 原生窗口标题栏风格，也可通过侧栏底部图标一键循环切换。
              </div>
            </div>
            <div className="settings-theme-grid">
              {THEME_OPTIONS.map((opt) => {
                const active = draft.themePreference === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`acp-mode-card ${active ? 'active' : ''}`}
                    onClick={() => {
                      setDraft((prev) => ({ ...prev, themePreference: opt.value }));
                      onSetTheme(opt.value);
                    }}
                  >
                    <span className="acp-mode-card-title">{opt.label}</span>
                    <span className="acp-mode-card-desc">{opt.desc}</span>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Block 2: 船长编排策略 */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="capy-settings-section-title">2. 船长编排策略</div>
              {hasUnsavedMainSettings && (
                <span style={{ fontSize: 11, color: 'var(--primary)', marginLeft: 'auto' }}>
                  修改后请点击底部「保存设置」
                </span>
              )}
            </div>

            <div className="form-label">
              <span>默认船员派发模式</span>
              <div className="acp-mode-grid">
                {(
                  [
                    {
                      value: 'auto_async' as DispatchMode,
                      title: '丝滑异步（默认）',
                      desc: '船长拆单后直接并发派发船员执行，仅敏感权限与最终合并需你介入',
                    },
                    {
                      value: 'confirm' as DispatchMode,
                      title: '派发前需我确认',
                      desc: '船长每次计划派发船员前，先在对话和收件箱生成派发确认卡待你批准',
                    },
                  ] as const
                ).map((item) => {
                  const active = draft.dispatchMode === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      className={`acp-mode-card ${active ? 'active' : ''}`}
                      onClick={() => updateField('dispatchMode', item.value)}
                    >
                      <span className="acp-mode-card-title">{item.title}</span>
                      <span className="acp-mode-card-desc">{item.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <label className="capy-settings-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 550 }}>船员完工自动唤醒船长</div>
                <div className="capy-settings-section-desc">
                  后台船员完成任务并写入报告后，自动向船长汇报摘要以推动下一阶段
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                checked={draft.autoWakeCaptain}
                onChange={(e) => updateField('autoWakeCaptain', e.target.checked)}
              />
            </label>

            <div className="settings-grid">
              <label className="form-label">
                <span>最大并行船员数（默认 3）</span>
                <input
                  type="number"
                  min={1}
                  max={MAX_CONCURRENT_CREW_LIMIT}
                  step={1}
                  className="field-input input"
                  value={maxCrewInput}
                  onChange={(e) => {
                    dirtyRef.current.add('maxConcurrentCrew');
                    setMaxCrewInput(e.target.value);
                    const n = Number.parseInt(e.target.value.trim(), 10);
                    if (Number.isFinite(n) && n >= 1 && n <= MAX_CONCURRENT_CREW_LIMIT) {
                      setDraft((prev) => ({ ...prev, maxConcurrentCrew: n }));
                    }
                    setStatusFeedback(null);
                  }}
                  onBlur={() => {
                    const parsed = parseMaxCrew(maxCrewInput);
                    setMaxCrewInput(String(parsed));
                    updateField('maxConcurrentCrew', parsed);
                  }}
                />
              </label>

              <label className="form-label">
                <span>上下文自动压缩阈值 (tokens)</span>
                <input
                  type="number"
                  min={20000}
                  step={10000}
                  className="field-input"
                  value={autoCompactInput}
                  onChange={(e) => {
                    dirtyRef.current.add('autoCompactAt');
                    setAutoCompactInput(e.target.value);
                    setStatusFeedback(null);
                  }}
                  onBlur={() => {
                    const parsed = parseAutoCompact(autoCompactInput);
                    setAutoCompactInput(String(parsed));
                    updateField('autoCompactAt', parsed);
                  }}
                />
              </label>
            </div>
          </section>

          {/* Block 3: 船长模型与权限默认 */}
          <section className="capy-settings-section">
            <div>
              <div className="capy-settings-section-title">3. 船长模型与权限默认</div>
              <div className="capy-settings-section-desc">
                新船长默认使用的主模型与 ACP 权限策略（船员配置已独立拆至下方第 4 节）；支持官方 Antigravity 与第 5 节已启用的自定义 Pi 模型，也可随时在主面板顶栏右上角 `...` 菜单中按单个会话临时切换。
              </div>
            </div>

            <ModelFamilyEffortSelect
              label="船长默认模型与思考强度"
              value={draft.defaultModel}
              thoughtLevel={draft.defaultThoughtLevel}
              families={families}
              onChange={(nextModel, effort) => {
                updateField('defaultModel', nextModel);
                updateField('defaultThoughtLevel', effortToThoughtLevel(effort));
              }}
            />

            <div className="form-label">
              <span>船长默认 ACP 权限模式</span>
              <div className="acp-mode-grid">
                {ACP_MODE_OPTIONS.map((opt) => {
                  const active = draft.defaultMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`acp-mode-card ${active ? 'active' : ''}`}
                      onClick={() => updateField('defaultMode', opt.value)}
                    >
                      <span className="acp-mode-card-title">{opt.label}</span>
                      <span className="acp-mode-card-desc">{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Block 4: 船员专属默认与智能难度分档 */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <IconUsers size={15} />
              <div className="capy-settings-section-title">4. 船员专属默认与智能难度分档</div>
              <span className="badge primary" style={{ marginLeft: 'auto' }}>
                独立于船长默认
              </span>
            </div>
            <div className="capy-settings-section-desc">
              为派发船员配置通用默认模型、思考强度、权限模式与执行位置；支持开启「船长智能难度分档」（在 4H 与 4N 间按任务复杂度自动选档以平衡质量与额度），并可按四类角色设置固定覆写。
            </div>

            <ModelFamilyEffortSelect
              label="船员通用默认模型与思考强度"
              value={crewDefaultProfile.model || DEFAULT_CREW_MODEL}
              thoughtLevel={crewDefaultProfile.thoughtLevel}
              families={families}
              onChange={(nextModel, effort) => {
                updateCrewDefaultProfile({
                  model: nextModel,
                  thoughtLevel: effortToThoughtLevel(effort),
                });
              }}
            />

            <div className="settings-grid">
              <label className="form-label">
                <span>船员默认权限模式</span>
                <select
                  className="field-select"
                  value={crewDefaultProfile.mode || 'auto'}
                  onChange={(e) => updateCrewDefaultProfile({ mode: e.target.value as AcpMode })}
                >
                  {ACP_MODE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <div className="form-label">
                <span>当前默认执行位置</span>
                <div
                  style={{
                    fontSize: 12,
                    color: 'var(--fg-secondary)',
                    padding: '6px 9px',
                    borderRadius: 8,
                    background: 'var(--bg-secondary)',
                    border: '1px solid var(--border-secondary)',
                  }}
                >
                  {EXECUTION_TARGET_OPTIONS.find(
                    (o) => o.value === (crewDefaultProfile.executionTarget || 'local'),
                  )?.title || '本机独立进程'}
                  {crewDefaultProfile.executionTarget === 'remote_ssh' && !remoteSsh.enabled
                    ? '（尚未启用下方 SSH 节点）'
                    : ''}
                </div>
              </div>
            </div>

            <div className="form-label">
              <span>船员默认执行位置</span>
              <div className="capy-target-grid">
                {EXECUTION_TARGET_OPTIONS.map((opt) => {
                  const active = (crewDefaultProfile.executionTarget || 'local') === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`acp-mode-card ${active ? 'active' : ''}`}
                      onClick={() => updateCrewDefaultProfile({ executionTarget: opt.value })}
                    >
                      <span className="acp-mode-card-title">{opt.title}</span>
                      <span className="acp-mode-card-desc">{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 船长按任务难度智能选档卡片 */}
            <div className="capy-tier-routing-card">
              <div className="capy-tier-toggle-row">
                <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                  <IconSparkles size={14} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-primary)' }}>
                    船长按任务难度智能选档
                  </span>
                  <span className={`badge ${difficultyRouting.enabled ? 'primary' : ''}`}>
                    {difficultyRouting.enabled ? '省额度推荐' : '已关闭'}
                  </span>
                </div>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 12,
                    color: 'var(--fg-secondary)',
                    cursor: 'pointer',
                    userSelect: 'none',
                  }}
                >
                  <input
                    type="checkbox"
                    checked={difficultyRouting.enabled}
                    onChange={(e) => updateCrewDifficultyRouting({ enabled: e.target.checked })}
                  />
                  <span>启用难度分档</span>
                </label>
              </div>

              {difficultyRouting.enabled && (
                <div className="capy-crew-role-matrix">
                  {(
                    [
                      {
                        tier: 'standard' as CrewDifficultyTier,
                        title: '常规高效档（standard）',
                        desc: '常规编码、单文件修复、探索调研与单测（默认优先，节省额度）',
                      },
                      {
                        tier: 'complex' as CrewDifficultyTier,
                        title: '高难攻坚档（complex）',
                        desc: '跨模块架构、复杂并发/状态机排障与严苛审查',
                      },
                    ] as const
                  ).map(({ tier, title, desc }) => {
                    const isComplex = tier === 'complex';
                    const prof =
                      (isComplex ? difficultyRouting.complex : difficultyRouting.standard) ?? {};
                    const effectiveModel = isComplex
                      ? prof.model?.trim() || DEFAULT_COMPLEX_CREW_MODEL
                      : prof.model?.trim() || '';
                    const hasModel = Boolean(effectiveModel);
                    const split = hasModel ? splitModelId(effectiveModel, families) : null;
                    const isCustomModel = Boolean(
                      split && (split.family.isCustom || isCustomModelId(split.family.id)),
                    );
                    const customNoThinking = isCustomModel && !split?.family.supportsThinking;
                    const supportedEfforts = split ? getSupportedEfforts(split.family) : [];
                    const profEffort: EffortTier | undefined =
                      prof.thoughtLevel === 'xhigh'
                        ? 'max'
                        : (prof.thoughtLevel as EffortTier | undefined);
                    const effectiveEffort: EffortTier = isCustomModel
                      ? (profEffort ?? split?.effort ?? 'high')
                      : (split?.effort ?? profEffort ?? 'high');
                    const showReset = isComplex
                      ? effectiveModel !== DEFAULT_COMPLEX_CREW_MODEL ||
                        (!isCustomModel &&
                          Boolean(prof.thoughtLevel) &&
                          normalizeThoughtLevel(prof.thoughtLevel) !== DEFAULT_THOUGHT_LEVEL)
                      : Boolean(prof.model || prof.thoughtLevel);

                    return (
                      <div key={tier} className="capy-crew-role-row">
                        <div className="capy-crew-role-head">
                          <span className="capy-crew-role-title">{title}</span>
                          <span className="capy-crew-role-desc">{desc}</span>
                          {showReset && (
                            <button
                              type="button"
                              className="btn ghost sm"
                              style={{ marginLeft: 'auto', height: 22, fontSize: 11 }}
                              onClick={() =>
                                updateCrewDifficultyRouting({
                                  [tier]: isComplex
                                    ? {
                                        model: DEFAULT_COMPLEX_CREW_MODEL,
                                        thoughtLevel: DEFAULT_THOUGHT_LEVEL,
                                      }
                                    : { model: undefined, thoughtLevel: undefined },
                                })
                              }
                            >
                              {isComplex ? '恢复 4N 默认' : '恢复跟随默认'}
                            </button>
                          )}
                        </div>

                        <div className="capy-tier-fields">
                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>模型家族</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={split ? split.family.id : ''}
                              onChange={(e) => {
                                const famId = e.target.value;
                                if (!famId) {
                                  updateCrewDifficultyRouting({
                                    standard: { model: undefined, thoughtLevel: undefined },
                                  });
                                  return;
                                }
                                const pickedFam = families.find((f) => f.id === famId);
                                const nextId = resolveModelId(famId, effectiveEffort, families);
                                if (pickedFam?.isCustom || isCustomModelId(nextId)) {
                                  const nextThought = pickedFam?.supportsThinking
                                    ? effortToThoughtLevel(
                                        profEffort ?? pickedFam.defaultEffort ?? 'high',
                                      )
                                    : undefined;
                                  updateCrewDifficultyRouting({
                                    [tier]: { model: nextId, thoughtLevel: nextThought },
                                  });
                                  return;
                                }
                                const resolved = splitModelId(nextId, families);
                                updateCrewDifficultyRouting({
                                  [tier]: {
                                    model: nextId,
                                    thoughtLevel: effortToThoughtLevel(resolved.effort),
                                  },
                                });
                              }}
                            >
                              {!isComplex && <option value="">跟随船员通用默认</option>}
                              {groupedFamilies.map(({ group, items }) => (
                                <optgroup key={group} label={group}>
                                  {items.map((f) => (
                                    <option key={f.id} value={f.id}>
                                      {f.displayName}
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                          </label>

                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>思考强度</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={
                                customNoThinking
                                  ? ''
                                  : hasModel
                                    ? effectiveEffort
                                    : profEffort || ''
                              }
                              disabled={
                                customNoThinking || (hasModel && supportedEfforts.length <= 1)
                              }
                              title={
                                customNoThinking ? '该自定义模型不区分思考档位' : undefined
                              }
                              onChange={(e) => {
                                const val = e.target.value as '' | EffortTier;
                                if (!val) {
                                  updateCrewDifficultyRouting({
                                    [tier]: { thoughtLevel: undefined },
                                  });
                                  return;
                                }
                                if (split) {
                                  const nextId = resolveModelId(split.family.id, val, families);
                                  updateCrewDifficultyRouting({
                                    [tier]: {
                                      model: nextId,
                                      thoughtLevel: effortToThoughtLevel(val),
                                    },
                                  });
                                } else {
                                  updateCrewDifficultyRouting({
                                    [tier]: { thoughtLevel: effortToThoughtLevel(val) },
                                  });
                                }
                              }}
                            >
                              {customNoThinking ? (
                                <option value="">不区分思考档位</option>
                              ) : (
                                <>
                                  {!hasModel && <option value="">跟随默认</option>}
                                  {(hasModel
                                    ? supportedEfforts
                                    : (['low', 'medium', 'high', 'max'] as EffortTier[])
                                  ).map((t) => (
                                    <option key={t} value={t}>
                                      {EFFORT_LABELS[t].zh}
                                    </option>
                                  ))}
                                </>
                              )}
                            </select>
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 可折叠：按船员角色固定覆写（高级 · 优先级高于难度分档） */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                type="button"
                className="capy-crew-collapse-btn"
                onClick={() => setRoleMatrixOpen((v) => !v)}
              >
                {roleMatrixOpen ? <IconChevDown size={13} /> : <IconChevRight size={13} />}
                <span>按船员角色固定覆写（高级 · 优先级高于难度分档）</span>
                <span className="badge" style={{ marginLeft: 'auto' }}>
                  {customizedRoleCount > 0 ? `已自定义 ${customizedRoleCount}/4` : '全部跟随默认'}
                </span>
              </button>

              {roleMatrixOpen && (
                <div className="capy-crew-role-matrix">
                  {CREW_ROLE_ROWS.map(({ role, title, desc }) => {
                    const prof = crewDefaults.roleProfiles?.[role] ?? {};
                    const hasRoleModel = Boolean(prof.model);
                    const split = hasRoleModel ? splitModelId(prof.model!, families) : null;
                    const isCustomRoleModel = Boolean(
                      split && (split.family.isCustom || isCustomModelId(split.family.id)),
                    );
                    const customRoleNoThinking = isCustomRoleModel && !split?.family.supportsThinking;
                    const supportedEfforts = split ? getSupportedEfforts(split.family) : [];
                    const profEffort: EffortTier | undefined =
                      prof.thoughtLevel === 'xhigh'
                        ? 'max'
                        : (prof.thoughtLevel as EffortTier | undefined);
                    const effectiveEffort: EffortTier = isCustomRoleModel
                      ? (profEffort ?? split?.effort ?? 'high')
                      : (split?.effort ?? profEffort ?? 'high');

                    return (
                      <div key={role} className="capy-crew-role-row">
                        <div className="capy-crew-role-head">
                          <span className="capy-crew-role-title">{title}</span>
                          <span className="capy-crew-role-desc">{desc}</span>
                          {(prof.model || prof.thoughtLevel || prof.mode || prof.executionTarget) && (
                            <button
                              type="button"
                              className="btn ghost sm"
                              style={{ marginLeft: 'auto', height: 22, fontSize: 11 }}
                              onClick={() =>
                                updateCrewRoleProfile(role, {
                                  model: undefined,
                                  thoughtLevel: undefined,
                                  mode: undefined,
                                  executionTarget: undefined,
                                })
                              }
                            >
                              恢复跟随默认
                            </button>
                          )}
                        </div>

                        <div className="capy-crew-role-fields">
                          {/* 模型家族 */}
                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>模型家族</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={split ? split.family.id : ''}
                              onChange={(e) => {
                                const famId = e.target.value;
                                if (!famId) {
                                  updateCrewRoleProfile(role, {
                                    model: undefined,
                                    thoughtLevel: undefined,
                                  });
                                  return;
                                }
                                const nextId = resolveModelId(famId, effectiveEffort, families);
                                const resolved = splitModelId(nextId, families);
                                const nextEffort =
                                  resolved.family.isCustom && resolved.family.supportsThinking
                                    ? effectiveEffort
                                    : resolved.effort;
                                updateCrewRoleProfile(role, {
                                  model: nextId,
                                  thoughtLevel: effortToThoughtLevel(nextEffort),
                                });
                              }}
                            >
                              <option value="">自动（跟随难度分档 / 默认）</option>
                              {groupedFamilies.map(({ group, items }) => (
                                <optgroup key={group} label={group}>
                                  {items.map((f) => (
                                    <option key={f.id} value={f.id}>
                                      {f.displayName}
                                    </option>
                                  ))}
                                </optgroup>
                              ))}
                            </select>
                          </label>

                          {/* 思考强度 */}
                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>思考强度</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={
                                hasRoleModel
                                  ? effectiveEffort
                                  : prof.thoughtLevel === 'xhigh'
                                    ? 'max'
                                    : prof.thoughtLevel || ''
                              }
                              disabled={
                                customRoleNoThinking ||
                                (hasRoleModel && supportedEfforts.length <= 1)
                              }
                              title={
                                customRoleNoThinking
                                  ? '该自定义模型不区分思考档位'
                                  : undefined
                              }
                              onChange={(e) => {
                                const val = e.target.value as '' | EffortTier;
                                if (!val) {
                                  updateCrewRoleProfile(role, { thoughtLevel: undefined });
                                  return;
                                }
                                if (split) {
                                  const nextId = resolveModelId(split.family.id, val, families);
                                  updateCrewRoleProfile(role, {
                                    model: nextId,
                                    thoughtLevel: effortToThoughtLevel(val),
                                  });
                                } else {
                                  updateCrewRoleProfile(role, {
                                    thoughtLevel: effortToThoughtLevel(val),
                                  });
                                }
                              }}
                            >
                              {customRoleNoThinking ? (
                                <option value={effectiveEffort}>不区分思考档位</option>
                              ) : (
                                <>
                                  {!hasRoleModel && <option value="">跟随默认</option>}
                                  {(hasRoleModel
                                    ? supportedEfforts
                                    : (['low', 'medium', 'high', 'max'] as EffortTier[])
                                  ).map((tier) => (
                                    <option key={tier} value={tier}>
                                      {EFFORT_LABELS[tier].zh}
                                    </option>
                                  ))}
                                </>
                              )}
                            </select>
                          </label>

                          {/* 权限模式 */}
                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>权限模式</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={prof.mode || ''}
                              onChange={(e) =>
                                updateCrewRoleProfile(role, {
                                  mode: (e.target.value as AcpMode) || undefined,
                                })
                              }
                            >
                              <option value="">跟随默认</option>
                              <option value="auto">全自动 (auto)</option>
                              <option value="accept-edits">自动编辑</option>
                              <option value="default">默认询问</option>
                              <option value="plan">规划只读 (plan)</option>
                            </select>
                          </label>

                          {/* 执行位置 */}
                          <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                            <span>执行位置</span>
                            <select
                              className="field-select"
                              style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                              value={prof.executionTarget || ''}
                              onChange={(e) =>
                                updateCrewRoleProfile(role, {
                                  executionTarget:
                                    (e.target.value as CrewExecutionTarget) || undefined,
                                })
                              }
                            >
                              <option value="">跟随默认</option>
                              <option value="local">本机独立</option>
                              <option value="lightweight">轻量省内存</option>
                              <option value="remote_ssh">云端 SSH</option>
                            </select>
                          </label>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </section>

          {/* Block 5: 自定义模型（内置 Pi 引擎） */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <IconModel size={15} />
              <div className="capy-settings-section-title">5. 自定义模型（内置 Pi 引擎）</div>
              {envStatus?.piAvailable ? (
                <span
                  className="badge success"
                  style={{ marginLeft: 'auto' }}
                  title={envStatus.piPath || 'Pi 运行时已就绪'}
                >
                  Pi 引擎就绪 ·{' '}
                  {envStatus.piSource === 'bundled'
                    ? '内置'
                    : envStatus.piSource === 'global'
                      ? '全局'
                      : '可用'}
                  {envStatus.piVersion
                    ? ` v${envStatus.piVersion.replace(/^v/i, '')}`
                    : ''}
                </span>
              ) : (
                <span
                  className={`badge ${envStatus ? 'warning' : ''}`}
                  style={{ marginLeft: 'auto' }}
                  title={envStatus?.piPath || '未检测到可用 Pi 运行时'}
                >
                  {envStatus ? 'Pi 引擎未就绪' : 'Pi 引擎待探测'}
                </span>
              )}
            </div>
            <div className="capy-settings-section-desc">
              接入任意 OpenAI 兼容或 Anthropic 兼容 API（如 DeepSeek、Kimi、GLM、OpenRouter、本地网关），通过内置 Pi Coding Agent 运行；保存设置后立即可被船长、船员、4 角色矩阵与独立会话选用。
            </div>

            {customModels.length > 0 ? (
              <div className="capy-custom-model-list">
                {customModels.map((item) => {
                  const isTesting = Boolean(testingCardIds[item.id]);
                  const testRes = cardTestResults[item.id];
                  return (
                    <div
                      key={item.id}
                      className={`capy-custom-model-card ${!item.enabled ? 'is-disabled' : ''}`}
                    >
                      <div className="capy-custom-model-card-top">
                        <div className="capy-custom-model-title-group">
                          <span className="capy-custom-model-name">{item.name}</span>
                          <span
                            className={`capy-protocol-badge ${
                              item.protocol === 'anthropic' ? 'is-anthropic' : 'is-openai'
                            }`}
                          >
                            {item.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}
                          </span>
                          <span className="badge" style={{ height: 18, fontSize: 10.5 }}>
                            {formatContextTokensShort(item.contextWindow)}
                          </span>
                          {item.supportsThinking && (
                            <span className="badge primary" style={{ height: 18, fontSize: 10.5 }}>
                              思考链
                            </span>
                          )}
                        </div>

                        <div className="capy-custom-model-actions">
                          <button
                            type="button"
                            className="btn sm"
                            disabled={isTesting}
                            onClick={() => void handleTestCustomModelCard(item)}
                          >
                            <IconRefresh size={11.5} />
                            <span>{isTesting ? '测试中…' : '测试连通'}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn sm"
                            title={`编辑 ${item.name}`}
                            onClick={() => handleEditCustomModel(item)}
                          >
                            <IconEdit size={12.5} />
                          </button>
                          <button
                            type="button"
                            className="icon-btn sm"
                            title={`删除 ${item.name}`}
                            onClick={() => handleDeleteCustomModel(item.id)}
                          >
                            <IconTrash size={12.5} />
                          </button>
                          <input
                            type="checkbox"
                            className="toggle-switch"
                            aria-label={`启用 ${item.name}`}
                            title={item.enabled ? '已启用' : '已停用'}
                            checked={item.enabled}
                            onChange={(e) =>
                              handleToggleCustomModelEnabled(item.id, e.target.checked)
                            }
                          />
                        </div>
                      </div>

                      <div className="capy-custom-model-meta">
                        <code className="capy-custom-model-code">{item.modelId}</code>
                        <span className="capy-custom-model-sep">·</span>
                        <span className="capy-custom-model-url mask-fade-r" title={item.baseUrl}>
                          {item.baseUrl}
                        </span>
                      </div>

                      {testRes && (
                        <div
                          className={`capy-ssh-result ${testRes.ok ? 'is-ok' : 'is-err'}`}
                          style={{ marginTop: 2 }}
                        >
                          {testRes.ok
                            ? `连通成功${
                                typeof testRes.latencyMs === 'number'
                                  ? ` · ${testRes.latencyMs}ms`
                                  : ''
                              }${testRes.preview ? ` · ${testRes.preview}` : ''}`
                            : `连通失败：${testRes.error || '请检查 Base URL、API Key 与 Model ID'}`}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              !customFormOpen && (
                <div className="capy-custom-model-empty">
                  尚未配置自定义模型，点击下方按钮即可快速接入 OpenAI / Anthropic 兼容端点。
                </div>
              )
            )}

            {customFormOpen ? (
              <div className="capy-custom-model-form">
                <div className="capy-custom-model-form-head">
                  <span style={{ fontSize: 13, fontWeight: 600 }}>
                    {customForm.editingId ? '编辑自定义模型' : '添加自定义模型'}
                  </span>
                  <span style={{ fontSize: 11.5, color: 'var(--fg-tertiary)' }}>
                    加入列表后点击底部「保存设置」即时全端生效
                  </span>
                </div>

                <div className="capy-custom-model-grid">
                  <label className="form-label">
                    <span>显示名称</span>
                    <input
                      className="field-input"
                      value={customForm.name}
                      onChange={(e) => {
                        setCustomFormError(null);
                        setCustomForm((prev) => ({ ...prev, name: e.target.value }));
                      }}
                      placeholder="例如：DeepSeek V3.2 / Kimi K2"
                    />
                  </label>

                  <label className="form-label">
                    <span>接口协议</span>
                    <select
                      className="field-select"
                      value={customForm.protocol}
                      onChange={(e) => {
                        setCustomFormTestResult(null);
                        setCustomForm((prev) => ({
                          ...prev,
                          protocol: e.target.value as CustomModelProtocol,
                        }));
                      }}
                    >
                      <option value="openai">OpenAI 兼容 (/chat/completions)</option>
                      <option value="anthropic">Anthropic 兼容 (/v1/messages)</option>
                    </select>
                  </label>

                  <label className="form-label">
                    <span>Base URL</span>
                    <input
                      className="field-input"
                      style={{ fontFamily: 'var(--font-code)' }}
                      value={customForm.baseUrl}
                      onChange={(e) => {
                        setCustomFormError(null);
                        setCustomFormTestResult(null);
                        setCustomForm((prev) => ({ ...prev, baseUrl: e.target.value }));
                      }}
                      placeholder={
                        customForm.protocol === 'anthropic'
                          ? 'https://api.anthropic.com'
                          : 'https://api.deepseek.com/v1'
                      }
                    />
                  </label>

                  <label className="form-label">
                    <span>API Key</span>
                    <div className="capy-password-wrap">
                      <input
                        type={customForm.showApiKey ? 'text' : 'password'}
                        className="field-input"
                        style={{ fontFamily: 'var(--font-code)', paddingRight: 32 }}
                        value={customForm.apiKey}
                        onChange={(e) => {
                          setCustomFormError(null);
                          setCustomFormTestResult(null);
                          setCustomForm((prev) => ({ ...prev, apiKey: e.target.value }));
                        }}
                        placeholder="sk-..."
                      />
                      <button
                        type="button"
                        className="capy-password-eye-btn"
                        title={customForm.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                        aria-label={customForm.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                        onClick={() =>
                          setCustomForm((prev) => ({ ...prev, showApiKey: !prev.showApiKey }))
                        }
                      >
                        <IconEyeToggle visible={customForm.showApiKey} size={14} />
                      </button>
                    </div>
                  </label>

                  <label className="form-label">
                    <span>Model ID</span>
                    <input
                      className="field-input"
                      style={{ fontFamily: 'var(--font-code)' }}
                      value={customForm.modelId}
                      onChange={(e) => {
                        setCustomFormError(null);
                        setCustomFormTestResult(null);
                        setCustomForm((prev) => ({ ...prev, modelId: e.target.value }));
                      }}
                      placeholder={
                        customForm.protocol === 'anthropic'
                          ? 'claude-sonnet-4-5'
                          : 'deepseek-chat'
                      }
                    />
                  </label>

                  <label className="form-label">
                    <span>上下文窗口 (tokens)</span>
                    <input
                      type="number"
                      min={4096}
                      step={4096}
                      className="field-input"
                      value={customForm.contextWindowInput}
                      onChange={(e) =>
                        setCustomForm((prev) => ({ ...prev, contextWindowInput: e.target.value }))
                      }
                      onBlur={() =>
                        setCustomForm((prev) => ({
                          ...prev,
                          contextWindowInput: String(
                            parseCustomContextWindow(prev.contextWindowInput),
                          ),
                        }))
                      }
                    />
                  </label>
                </div>

                <label className="capy-settings-toggle-row" style={{ paddingTop: 2 }}>
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 550 }}>支持思考链 / 推理模式</div>
                    <div className="capy-settings-section-desc">
                      开启后允许按低 / 中 / 高 / 极高调节推理强度；关闭时显示「不区分思考档位」
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={customForm.supportsThinking}
                    onChange={(e) =>
                      setCustomForm((prev) => ({ ...prev, supportsThinking: e.target.checked }))
                    }
                  />
                </label>

                {customFormError && <div className="error-banner">{customFormError}</div>}

                {customFormTestResult && (
                  <div
                    className={`capy-ssh-result ${customFormTestResult.ok ? 'is-ok' : 'is-err'}`}
                  >
                    {customFormTestResult.ok
                      ? `连通成功${
                          typeof customFormTestResult.latencyMs === 'number'
                            ? ` · ${customFormTestResult.latencyMs}ms`
                            : ''
                        }${
                          customFormTestResult.preview ? ` · ${customFormTestResult.preview}` : ''
                        }`
                      : `连通失败：${customFormTestResult.error || '请求失败，请检查配置'}`}
                  </div>
                )}

                <div className="capy-custom-model-form-actions">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={
                      testingCustomForm ||
                      !customForm.baseUrl.trim() ||
                      !customForm.apiKey.trim() ||
                      !customForm.modelId.trim()
                    }
                    onClick={() => void handleTestCustomModelForm()}
                  >
                    <IconRefresh size={12} />
                    <span>{testingCustomForm ? '测试连通中…' : '测试连通'}</span>
                  </button>
                  <div style={{ flex: 1 }} />
                  <button
                    type="button"
                    className="btn sm ghost"
                    onClick={() => {
                      setCustomFormOpen(false);
                      setCustomForm(createEmptyCustomModelForm());
                      setCustomFormError(null);
                      setCustomFormTestResult(null);
                    }}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn sm primary"
                    onClick={handleSubmitCustomModelForm}
                  >
                    <IconCheck size={12} />
                    <span>{customForm.editingId ? '更新模型' : '加入列表'}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div>
                <button
                  type="button"
                  className="btn sm"
                  onClick={handleOpenAddCustomModel}
                >
                  <IconPlus size={12} />
                  <span>添加自定义模型</span>
                </button>
              </div>
            )}
          </section>

          {/* Block 6: 云端 / 远程船员节点（SSH ACP） */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <IconCloud size={15} />
              <div className="capy-settings-section-title">6. 云端 / 远程船员节点（SSH ACP）</div>
              <span className={`badge ${remoteSsh.enabled ? 'success' : ''}`} style={{ marginLeft: 'auto' }}>
                {remoteSsh.enabled ? '已启用' : '未启用'}
              </span>
            </div>

            <div className="capy-info-callout">
              <span className="capy-info-callout-icon">
                <IconInfo size={14} />
              </span>
              <div>
                <div style={{ fontWeight: 600, marginBottom: 2 }}>
                  官方 CLI 云端能力透明说明
                  {envStatus?.cloudAcpSupported === false ? '（cloudAcpSupported: false）' : ''}
                </div>
                <div style={{ color: 'var(--fg-secondary)' }}>
                  官方 <code>{isMacOS() ? 'agy' : 'antigravity.exe'} {envStatus?.acpVersion || 'v1.5.17'}</code> 的{' '}
                  <code>--remote-agent</code> 尚未开放至 <code>acp --stdio</code> 协议层。若需彻底节省本地性能，可配置一台远程云主机通过原生{' '}
                  <code>ssh &lt;host&gt; antigravity acp --stdio</code> 运行云端船员（零本机 CPU / 内存占用），或使用上方「本机轻量模式（60s 自动休眠释放内存）」。
                </div>
                {envStatus?.remoteSshAvailable === false && (
                  <div style={{ color: 'var(--warning)', marginTop: 4 }}>
                    当前本机 PATH 未检测到 <code>ssh</code> 客户端，请先安装 OpenSSH Client 后再测试连接。
                  </div>
                )}
              </div>
            </div>

            <label className="capy-settings-toggle-row">
              <div>
                <div style={{ fontSize: 13, fontWeight: 550 }}>启用云端 SSH 节点</div>
                <div className="capy-settings-section-desc">
                  开启后，派发船员弹窗与船员默认配置即可选择「云端 SSH 船员节点」
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                checked={remoteSsh.enabled}
                onChange={(e) => updateRemoteSshField('enabled', e.target.checked)}
              />
            </label>

            <div className="capy-ssh-grid">
              <label className="form-label">
                <span>节点别名 (label)</span>
                <input
                  className="field-input"
                  value={remoteSsh.label ?? ''}
                  onChange={(e) => updateRemoteSshField('label', e.target.value)}
                  placeholder="例如：东京云开发机 / Dev Cloud"
                />
              </label>

              <label className="form-label">
                <span>SSH 主机 (host)</span>
                <input
                  className="field-input"
                  style={{ fontFamily: 'var(--font-code)' }}
                  value={remoteSsh.host}
                  onChange={(e) => updateRemoteSshField('host', e.target.value)}
                  placeholder="例如：user@dev-cloud 或 ssh config 别名"
                />
              </label>

              <label className="form-label">
                <span>SSH 端口 (port，默认 22)</span>
                <input
                  type="number"
                  min={1}
                  max={65535}
                  className="field-input"
                  value={sshPortInput}
                  onChange={(e) => {
                    setSshPortInput(e.target.value);
                    const n = Number.parseInt(e.target.value.trim(), 10);
                    if (Number.isFinite(n) && n > 0 && n <= 65535) {
                      updateRemoteSshField('port', n);
                    } else {
                      dirtyRef.current.add('remoteSsh');
                      setStatusFeedback(null);
                    }
                  }}
                  onBlur={() => {
                    const n = Number.parseInt(sshPortInput.trim(), 10);
                    const valid = Number.isFinite(n) && n > 0 && n <= 65535 ? n : 22;
                    setSshPortInput(String(valid));
                    updateRemoteSshField('port', valid);
                  }}
                />
              </label>

              <label className="form-label">
                <span>私钥路径 (identityFile，可选)</span>
                <input
                  className="field-input"
                  style={{ fontFamily: 'var(--font-code)' }}
                  value={remoteSsh.identityFile ?? ''}
                  onChange={(e) => updateRemoteSshField('identityFile', e.target.value)}
                  placeholder={isMacOS() ? '例如：~/.ssh/id_ed25519' : '例如：C:\\Users\\you\\.ssh\\id_ed25519'}
                />
              </label>

              <label className="form-label">
                <span>远端 CLI 路径 (remoteBin)</span>
                <input
                  className="field-input"
                  style={{ fontFamily: 'var(--font-code)' }}
                  value={remoteSsh.remoteBin ?? 'antigravity'}
                  onChange={(e) => updateRemoteSshField('remoteBin', e.target.value)}
                  placeholder="默认：antigravity"
                />
              </label>

              <label className="form-label">
                <span>远端工作目录 (remoteWorkspace)</span>
                <input
                  className="field-input"
                  style={{ fontFamily: 'var(--font-code)' }}
                  value={remoteSsh.remoteWorkspace ?? ''}
                  onChange={(e) => updateRemoteSshField('remoteWorkspace', e.target.value)}
                  placeholder="例如：/home/dev/workspace/project"
                />
              </label>
            </div>

            <div className="capy-ssh-test-row">
              <button
                type="button"
                className="btn sm"
                disabled={testingSsh || !remoteSsh.host.trim()}
                onClick={() => void handleTestRemoteSSH()}
              >
                <IconRefresh size={12} />
                <span>{testingSsh ? '测试连接中…' : '测试连接'}</span>
              </button>
              {sshTestResult && (
                <div className={`capy-ssh-result ${sshTestResult.ok ? 'is-ok' : 'is-err'}`}>
                  {sshTestResult.ok
                    ? `连通成功 · 远端 CLI：${sshTestResult.version || 'antigravity 可用'}`
                    : `连接失败：${sshTestResult.error || '无法连接远程节点'}`}
                </div>
              )}
            </div>
          </section>

          {/* Block 7: Poteto (pstack) 工作流策略 */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <IconSparkles size={15} />
              <div className="capy-settings-section-title">7. Poteto (pstack) 工作流策略</div>
              {envStatus?.pstackDetected ? (
                <span className="badge success" style={{ marginLeft: 'auto' }}>
                  已检测到本机 pstack v{envStatus.pstackVersion || '0.9'}（
                  {envStatus.pstackSkillCount ?? 0} 个技能，原生可用）
                </span>
              ) : (
                <span className="badge" style={{ marginLeft: 'auto' }}>
                  未检测到本机 pstack（仍可用内置编排策略）
                </span>
              )}
            </div>
            <div className="capy-settings-section-desc">
              将 Poteto 工程化方法论（先设计、查影响面、完工去噪、独立审查门禁、决策审计轨迹）直接融入船长调度与 Worktree 验收闭环。
            </div>

            <div className="capy-policy-list">
              <label className="capy-policy-card">
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>启用 Poteto 工作流编排</div>
                  <div className="capy-settings-section-desc">
                    自动在船长提示词注入 pstack → Captain 工具路由映射，防止船长绕过船员系统
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  checked={workflowPolicy.enabled}
                  onChange={(e) => updateWorkflowPolicyField('enabled', e.target.checked)}
                />
              </label>

              <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    复杂/跨文件改动前先 `/how + /architect` 与 `clarify_questions`
                  </div>
                  <div className="capy-settings-section-desc">
                    大型功能或重构先出接口契约与模块草图，明确关键设计分歧后再派编码船员
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={!workflowPolicy.enabled}
                  checked={workflowPolicy.designBeforeComplexCode}
                  onChange={(e) =>
                    updateWorkflowPolicyField('designBeforeComplexCode', e.target.checked)
                  }
                />
              </label>

              <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    关键逻辑改动前先派探索船员跑 `/blast-radius`
                  </div>
                  <div className="capy-settings-section-desc">
                    修改核心路径、协议或公共接口前先实证上下游调用与影响范围
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={!workflowPolicy.enabled}
                  checked={workflowPolicy.blastRadiusBeforeCriticalEdit}
                  onChange={(e) =>
                    updateWorkflowPolicyField('blastRadiusBeforeCriticalEdit', e.target.checked)
                  }
                />
              </label>

              <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    编码船员完工前自查 `/deslop` + `/no-comments`
                  </div>
                  <div className="capy-settings-section-desc">
                    编码船员提交汇报前自动清理冗余防守代码、AI 模板注释与无关改动
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={!workflowPolicy.enabled}
                  checked={workflowPolicy.autoDeslopBeforeReport}
                  onChange={(e) =>
                    updateWorkflowPolicyField('autoDeslopBeforeReport', e.target.checked)
                  }
                />
              </label>

              <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    长任务在 Drive 维护 `decisions.tsv` 决策审计轨迹
                  </div>
                  <div className="capy-settings-section-desc">
                    采用追加写入方式沉淀架构选择、否决原因与证据，可在右侧 Drive 面板直接按表格查阅
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={!workflowPolicy.enabled}
                  checked={workflowPolicy.enableDecisionTrail}
                  onChange={(e) =>
                    updateWorkflowPolicyField('enableDecisionTrail', e.target.checked)
                  }
                />
              </label>
            </div>

            <div className="form-label">
              <span>Worktree 合并前独立审查门禁（reviewGateMode）</span>
              <div className="capy-review-gate-grid">
                {REVIEW_GATE_OPTIONS.map((opt) => {
                  const active = workflowPolicy.reviewGateMode === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`acp-mode-card ${active ? 'active' : ''}`}
                      onClick={() => updateWorkflowPolicyField('reviewGateMode', opt.value)}
                    >
                      <span className="acp-mode-card-title">{opt.title}</span>
                      <span className="acp-mode-card-desc">{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Block 8: Antigravity ACP 运行时诊断 & 常用项目目录 */}
          <section className="capy-settings-section">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <IconShield size={15} />
              <span className="capy-settings-section-title">8. Antigravity ACP 运行时诊断</span>
              <span
                className={`badge ${authRequired ? 'danger' : acpReady ? 'success' : 'warning'}`}
              >
                {authRequired ? '需要登录' : acpReady ? 'ACP 已就绪' : '未就绪'}
              </span>
              <div style={{ flex: 1 }} />
              <button
                type="button"
                className="btn sm"
                disabled={probing}
                onClick={() => void handleProbeRuntime()}
              >
                <IconRefresh size={12} />
                <span>{probing ? '探测中…' : '重新探测'}</span>
              </button>
              {confirmLogout ? (
                <div className="inline-confirm-group">
                  <span className="inline-confirm-label">确认退出？</span>
                  <button
                    type="button"
                    className="btn sm danger"
                    disabled={loggingOut}
                    onClick={() => void handleLogoutAcp()}
                  >
                    确认退出
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={loggingOut}
                    onClick={() => setConfirmLogout(false)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={loggingOut || !acpReady}
                  onClick={() => setConfirmLogout(true)}
                >
                  退出登录
                </button>
              )}
            </div>

            {authRequired && (
              <div
                className="error-banner"
                style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}
              >
                <IconAlertTriangle size={15} />
                <div>
                  <div style={{ fontWeight: 600 }}>当前 Antigravity CLI 未登录或会话已失效</div>
                  <div style={{ fontSize: 12, marginTop: 2 }}>
                    请在终端运行 <code>agy acp --login</code>
                    {isMacOS() ? (
                      <>
                        （或 <code>antigravity acp --login</code>）
                      </>
                    ) : (
                      <>
                        （或 <code>antigravity.exe acp --login</code>）
                      </>
                    )}
                    完成官方账号登录后，点击右上角「重新探测」。
                  </div>
                </div>
              </div>
            )}

            {envStatus?.error && !authRequired && (
              <div className="error-banner">{envStatus.error}</div>
            )}

            {runtimeMsg && (
              <div
                className={runtimeMsg.tone === 'error' ? 'error-banner' : undefined}
                style={
                  runtimeMsg.tone === 'ok'
                    ? { fontSize: 12, color: 'var(--primary)' }
                    : undefined
                }
              >
                {runtimeMsg.text}
              </div>
            )}

            <div className="acp-meta-grid">
              <div className="acp-meta-item">
                <span className="acp-meta-label">官方 CLI 路径</span>
                <span className="acp-meta-value code" title={cliPathDisplay}>
                  {cliPathDisplay}
                </span>
              </div>
              <div className="acp-meta-item">
                <span className="acp-meta-label">CLI 版本 / 通道</span>
                <span className="acp-meta-value">
                  {envStatus?.acpVersion || '待探测'} · {envStatus?.transport || 'acp-stdio'}
                </span>
              </div>
              <div className="acp-meta-item">
                <span className="acp-meta-label">真实订阅等级</span>
                <span className="acp-meta-value" style={{ color: 'var(--primary)' }}>
                  {envStatus?.acpTier || (authRequired ? '未登录' : '探测中 / 未知')}
                </span>
              </div>
            </div>

            <div className="form-label">
              <span>自定义 Antigravity CLI 路径（可选，留空自动探测）</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  className="field-input"
                  style={{ flex: '1 1 240px' }}
                  value={draft.antigravityBinPath ?? ''}
                  onChange={(e) => {
                    updateField('antigravityBinPath', e.target.value);
                    setBinPathFeedback(null);
                  }}
                  placeholder={
                    isMacOS()
                      ? '例如：/opt/homebrew/bin/agy 或 /usr/local/bin/antigravity'
                      : '例如：agy.exe 或 antigravity.exe 的绝对路径'
                  }
                />
                <button
                  type="button"
                  className={`btn sm ${binPathDirty ? 'primary' : ''}`}
                  style={{ height: 32 }}
                  disabled={applyingBinPath || saving || !binPathDirty}
                  onClick={() => void handleApplyBinPath()}
                >
                  {applyingBinPath ? '应用中…' : '仅应用路径'}
                </button>
              </div>
              {binPathFeedback && (
                <div
                  className={binPathFeedback.tone === 'error' ? 'error-banner' : undefined}
                  style={
                    binPathFeedback.tone === 'ok'
                      ? { fontSize: 12, color: 'var(--primary)', marginTop: 2 }
                      : { marginTop: 2 }
                  }
                >
                  {binPathFeedback.text}
                </div>
              )}
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label className="capy-policy-card">
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    启用官方终端沙盒（<code>--sandbox</code>）
                  </div>
                  <div className="capy-settings-section-desc">
                    向官方 <code>agy acp --stdio</code> 传入 <code>--sandbox</code>，限制代理终端命令的越界访问（保存后自动刷新后续官方会话）
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  checked={Boolean(draft.acpSandbox)}
                  onChange={(e) => updateField('acpSandbox', e.target.checked)}
                />
              </label>

              <label className="capy-policy-card">
                <div>
                  <div style={{ fontSize: 13, fontWeight: 550 }}>
                    禁用 Antigravity 遥测上报（<code>--disable-telemetry</code>）
                  </div>
                  <div className="capy-settings-section-desc">
                    向官方 <code>agy acp --stdio</code> 传入 <code>--disable-telemetry</code>（保存后自动刷新后续官方会话）
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  checked={Boolean(draft.acpDisableTelemetry)}
                  onChange={(e) => updateField('acpDisableTelemetry', e.target.checked)}
                />
              </label>
            </div>

            <div
              style={{
                borderRadius: 8,
                padding: '10px 12px',
                background: 'var(--bg-elevated, var(--bg-secondary))',
                border: '1px solid var(--border-secondary)',
                fontSize: 12,
                lineHeight: 1.55,
                color: 'var(--fg-secondary)',
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
              }}
            >
              <span style={{ flexShrink: 0, marginTop: 2 }}>
                <IconInfo size={14} />
              </span>
              <div>
                <div style={{ fontWeight: 600, color: 'var(--fg-primary)', marginBottom: 2 }}>
                  官方条款合规边界声明（antigravity.google/terms）
                </div>
                <div>
                  本应用为独立第三方 ACP 桌面客户端，与 Google LLC 无隶属关系。仅调用未修改的官方{' '}
                  <code>agy acp --stdio</code> 与标准 ACP/MCP/Prompt 扩展，不读取、提取、池化或代理 OAuth 凭证，也不作为原始模型代理；请根据自身场景对 AI Agent 操作与权限审批承担监督责任。
                </div>
              </div>
            </div>

            {/* 本机常用项目目录管理 */}
            <div
              style={{
                borderTop: '1px solid var(--border-secondary)',
                paddingTop: 12,
                display: 'flex',
                flexDirection: 'column',
                gap: 8,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <IconFolder size={14} />
                <span style={{ fontSize: 13, fontWeight: 550 }}>本机常用项目目录</span>
                <span className="badge" style={{ marginLeft: 'auto' }}>
                  {(draft.knownProjects ?? []).length + discoveredOnly.length} 个目录
                </span>
              </div>

              <form
                onSubmit={(e) => void handleAddProject(e)}
                style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
              >
                <div className="input-with-picker" style={{ flex: '1 1 260px' }}>
                  <input
                    className="field-input"
                    value={newProjectPath}
                    onChange={(e) => setNewProjectPath(e.target.value)}
                    placeholder={
                      isMacOS()
                        ? '输入常用代码仓库路径，如 ~/projects/my-repo'
                        : '输入常用代码仓库路径，如 C:\\Ai\\my-repo'
                    }
                  />
                  <button
                    type="button"
                    className="btn-pick-folder"
                    disabled={projectBusy || pickingFolder}
                    onClick={() => void handlePickProject()}
                  >
                    <IconFolder size={13} />
                    <span>{pickingFolder ? '选择中…' : '浏览…'}</span>
                  </button>
                </div>
                <button
                  type="submit"
                  className="btn sm primary"
                  style={{ height: 32 }}
                  disabled={projectBusy || !newProjectPath.trim()}
                >
                  <IconPlus size={12} />
                  <span>添加</span>
                </button>
              </form>

              {projectFeedback && (
                <div
                  className={projectFeedback.tone === 'error' ? 'error-banner' : undefined}
                  style={
                    projectFeedback.tone === 'ok'
                      ? { fontSize: 12, color: 'var(--primary)' }
                      : undefined
                  }
                >
                  {projectFeedback.text}
                </div>
              )}

              {(draft.knownProjects ?? []).length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {(draft.knownProjects ?? []).map((ws) => (
                    <div key={ws.path} className="capy-settings-project-row">
                      <IconFolder size={13} />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ fontSize: 12.5, fontWeight: 550 }}>{ws.name}</span>
                          {ws.isGit && (
                            <span className="badge primary" style={{ height: 17, fontSize: 10 }}>
                              <IconBranch size={10} />
                              <span style={{ marginLeft: 3 }}>{ws.branch || 'git'}</span>
                            </span>
                          )}
                        </div>
                        <div
                          className="mask-fade-r"
                          style={{
                            fontSize: 11,
                            color: 'var(--fg-tertiary)',
                            fontFamily: 'var(--font-code)',
                          }}
                          title={ws.path}
                        >
                          {ws.path}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="icon-btn sm"
                        title={`移除 ${ws.name}`}
                        disabled={projectBusy}
                        onClick={() => void handleRemoveProject(ws.path)}
                      >
                        <IconTrash size={12.5} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {discoveredOnly.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginTop: 2 }}>
                  {discoveredOnly.slice(0, 8).map((ws) => (
                    <span
                      key={ws.path}
                      className="badge"
                      title={ws.path}
                      style={{ fontSize: 11 }}
                    >
                      {ws.isGit ? <IconBranch size={10} /> : <IconFolder size={10} />}
                      <span style={{ marginLeft: 4 }}>{ws.name}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>
      </div>

      {/* Unified Always-Visible Sticky Bottom Save Bar */}
      <footer className={`capy-settings-save-bar ${hasAnyUnsaved ? 'is-dirty' : ''}`}>
        <div className="capy-settings-save-status">
          {statusFeedback ? (
            <span
              style={{
                color: statusFeedback.tone === 'error' ? 'var(--danger)' : 'var(--primary)',
                fontWeight: 500,
              }}
            >
              {statusFeedback.text}
            </span>
          ) : hasAnyUnsaved ? (
            <span style={{ color: 'var(--primary)', fontWeight: 550 }}>
              有未保存的更改 · 点击右侧「保存设置」即时生效
            </span>
          ) : (
            <span style={{ color: 'var(--fg-tertiary)' }}>所有编排与默认配置已与本地磁盘同步</span>
          )}
        </div>
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {hasAnyUnsaved && (
            <button
              type="button"
              className="btn sm ghost"
              disabled={saving}
              onClick={handleResetDraft}
            >
              撤销更改
            </button>
          )}
          <button
            type="button"
            className="btn primary"
            disabled={saving || !hasAnyUnsaved}
            onClick={() => void handleSave()}
          >
            <IconCheck size={13} />
            <span>{saving ? '保存中…' : '保存设置'}</span>
          </button>
        </div>
      </footer>
    </section>
  );
};
