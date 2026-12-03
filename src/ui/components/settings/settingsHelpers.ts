import {
  DEFAULT_COMPACT_AT,
  DEFAULT_COMPLEX_CREW_MODEL,
  DEFAULT_CREW_MODEL,
  DEFAULT_MAX_CREW,
  DEFAULT_MODE,
  DEFAULT_THOUGHT_LEVEL,
  MAX_CONCURRENT_CREW_LIMIT,
  formatCustomModelId,
  isCustomModelId,
  splitModelId,
  type AcpMode,
  type AcpThoughtLevel,
  type AntigravityModelFamily,
  type AntigravityModelGroup,
  type CrewDefaultsConfig,
  type CrewDifficultyRouting,
  type CrewDifficultyTier,
  type CrewExecutionTarget,
  type CrewModelProfile,
  type CrewRole,
  type CustomModelConfig,
  type CustomModelProtocol,
  type EffortTier,
  type RemoteSSHNodeConfig,
  type ReviewGateMode,
  type ThemePreference,
  type WorkflowPolicy,
} from '../../../shared/protocol';

export type SettingsSectionId = 'general' | 'fleet' | 'models' | 'workflow' | 'runtime' | 'remote';

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  title: string;
  desc: string;
  keywords: string;
  autoSave?: boolean;
}

export const SETTINGS_SECTIONS: SettingsSectionMeta[] = [
  {
    id: 'general',
    title: '常规与外观',
    desc: '界面主题与本机常用项目目录',
    keywords:
      '常规 外观 主题 浅色 深色 跟随系统 theme light dark system 常用项目 目录 工作区 workspace project folder git',
    autoSave: true,
  },
  {
    id: 'fleet',
    title: '舰队与编排',
    desc: '船长模型、派发策略、难度分档与角色覆写',
    keywords:
      '舰队 编排 船长 模型 思考强度 权限模式 auto accept-edits default plan 派发 异步 确认 自动唤醒 并行船员 并发 上下文 压缩 阈值 compact 难度分档 常规档 高难档 角色覆写 coder explorer reviewer architect 轻量省内存',
  },
  {
    id: 'models',
    title: '自定义模型',
    desc: '内置 Pi 引擎与第三方 API 端点',
    keywords:
      '自定义模型 custom model pi 引擎 openai anthropic deepseek kimi glm openrouter base url api key model id 上下文窗口 思考链 推理 连通测试',
    autoSave: true,
  },
  {
    id: 'workflow',
    title: '工程工作流',
    desc: 'Poteto 方法论门禁与审计轨迹',
    keywords:
      '工程 工作流 poteto pstack 架构 architect clarify blast-radius 影响面 deslop no-comments 决策审计 decisions.tsv 审查门禁 reviewGateMode off recommend strict',
  },
  {
    id: 'runtime',
    title: '运行环境与远程节点',
    desc: 'Antigravity CLI 诊断与 SSH 远端船员',
    keywords:
      '运行环境 runtime acp 诊断 cli 路径 antigravityBinPath 登录 退出登录 探测 probe 远程节点 remote ssh host port 私钥 identityFile remoteBin remoteWorkspace',
  },
  {
    id: 'remote',
    title: '手机远控与配对',
    desc: '端到端加密中继、扫码绑定与托盘驻留',
    keywords:
      '手机 移动端 远控 配对 二维码 扫码 核对码 端到端加密 中继 relay 托盘 防休眠 设备解绑',
    autoSave: true,
  },
];

export function matchesSettingsSection(sec: SettingsSectionMeta, query: string): boolean {
  const clean = query.trim().toLowerCase();
  if (!clean) return true;
  const hay = `${sec.title} ${sec.desc} ${sec.keywords}`.toLowerCase();
  const tokens = clean.split(/\s+/).filter(Boolean);
  return tokens.every((tk) => hay.includes(tk));
}

export const ACP_MODE_OPTIONS: Array<{ value: AcpMode; label: string; desc: string }> = [
  {
    value: 'accept-edits',
    label: '自动编辑 (accept-edits · 推荐默认)',
    desc: '自动批准工作区内文件编辑，执行终端命令前仍询问人工审批',
  },
  {
    value: 'auto',
    label: '全自动 (auto · 高自主)',
    desc: '自动放行常规工具与可逆终端命令；需自行对 AI Agent 执行操作承担监督责任',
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

export const THEME_OPTIONS: Array<{ value: ThemePreference; label: string; desc: string }> = [
  { value: 'system', label: '跟随系统', desc: '自动同步系统亮暗外观' },
  { value: 'light', label: '浅色外观', desc: '柔灰画布与纯白浮起面板' },
  { value: 'dark', label: '深色外观', desc: '低眩光沉浸暗色主题' },
];

export const EXECUTION_TARGET_OPTIONS: Array<{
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

export const CREW_ROLE_ROWS: Array<{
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

export const REVIEW_GATE_OPTIONS: Array<{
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

export const DEFAULT_CUSTOM_CONTEXT_WINDOW = 128000;

export interface CustomModelFormState {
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

export interface GroupedModelFamily {
  group: AntigravityModelGroup;
  items: AntigravityModelFamily[];
}

export interface NumberValidationResult {
  ok: boolean;
  value: number;
  error: string | null;
}

export function createEmptyCustomModelForm(): CustomModelFormState {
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

export function clampMaxCrew(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_MAX_CREW;
  return Math.max(1, Math.min(MAX_CONCURRENT_CREW_LIMIT, Math.round(n)));
}

export function validateMaxCrewInput(raw: string): NumberValidationResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      value: DEFAULT_MAX_CREW,
      error: `请输入 1 至 ${MAX_CONCURRENT_CREW_LIMIT} 之间的整数`,
    };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1 || n > MAX_CONCURRENT_CREW_LIMIT) {
    return {
      ok: false,
      value: clampMaxCrew(n),
      error: `并行船员数范围为 1 至 ${MAX_CONCURRENT_CREW_LIMIT}`,
    };
  }
  return { ok: true, value: n, error: null };
}

export function validateAutoCompactInput(raw: string): NumberValidationResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      value: DEFAULT_COMPACT_AT,
      error: '请输入不小于 20,000 的整数',
    };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 20_000 || n > 10_000_000) {
    return {
      ok: false,
      value: Number.isFinite(n) && n > 10_000_000 ? 10_000_000 : DEFAULT_COMPACT_AT,
      error: '上下文压缩阈值范围为 20,000 至 10,000,000 tokens',
    };
  }
  return { ok: true, value: n, error: null };
}

export function validateSshPortInput(raw: string): NumberValidationResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, value: 22, error: '请输入 1 至 65535 之间的有效端口号' };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1 || n > 65535) {
    return { ok: false, value: 22, error: 'SSH 端口范围为 1 至 65535' };
  }
  return { ok: true, value: n, error: null };
}

export function validateCustomContextWindowInput(raw: string): NumberValidationResult {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      value: DEFAULT_CUSTOM_CONTEXT_WINDOW,
      error: '请输入 1,024 至 4,000,000 之间的整数',
    };
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n < 1024 || n > 4_000_000) {
    return {
      ok: false,
      value:
        Number.isFinite(n) && n > 4_000_000 ? 4_000_000 : DEFAULT_CUSTOM_CONTEXT_WINDOW,
      error: '上下文窗口范围为 1,024 至 4,000,000 tokens',
    };
  }
  return { ok: true, value: n, error: null };
}

export function normalizeCustomModels(raw?: CustomModelConfig[] | null): CustomModelConfig[] {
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

export function serializeCustomModels(list?: CustomModelConfig[] | null): string {
  return JSON.stringify(normalizeCustomModels(list));
}

export function generateCustomModelId(
  name: string,
  modelId: string,
  existing: CustomModelConfig[],
): string {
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

export function formatContextTokensShort(tokens?: number): string {
  const n = tokens && tokens > 0 ? tokens : DEFAULT_CUSTOM_CONTEXT_WINDOW;
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  }
  if (n >= 1000) {
    return `${Math.round(n / 1000)}K`;
  }
  return String(n);
}

export function normalizeThoughtLevel(level?: string | null): AcpThoughtLevel {
  const clean = (level ?? '').trim().toLowerCase();
  if (clean === 'low' || clean === 'medium' || clean === 'high' || clean === 'xhigh') {
    return clean;
  }
  if (clean === 'max') return 'xhigh';
  return DEFAULT_THOUGHT_LEVEL;
}

export function effortToThoughtLevel(effort: EffortTier): AcpThoughtLevel {
  return effort === 'max' ? 'xhigh' : effort;
}

export function thoughtLevelToEffort(raw?: string | null): EffortTier | undefined {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === 'low' || clean === 'medium' || clean === 'high') return clean;
  if (clean === 'xhigh' || clean === 'max') return 'max';
  return undefined;
}

export function normalizeCrewProfile(raw?: CrewModelProfile | null): CrewModelProfile {
  const out: CrewModelProfile = {};
  if (raw?.model?.trim()) out.model = raw.model.trim();
  if (raw?.thoughtLevel) out.thoughtLevel = normalizeThoughtLevel(raw.thoughtLevel);
  if (raw?.mode) out.mode = raw.mode;
  if (raw?.executionTarget) out.executionTarget = raw.executionTarget;
  return out;
}

export function normalizeTierProfile(raw?: CrewModelProfile | null): CrewModelProfile {
  const cleaned = normalizeCrewProfile(raw);
  delete cleaned.mode;
  delete cleaned.executionTarget;
  if (cleaned.model && isCustomModelId(cleaned.model)) {
    cleaned.model = formatCustomModelId(cleaned.model);
  }
  return cleaned;
}

export function normalizeDifficultyRouting(
  raw?: CrewDifficultyRouting | null,
): CrewDifficultyRouting {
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

export function resolveTierProfilePatch(
  tier: CrewDifficultyTier,
  base: CrewModelProfile | undefined,
  patch: Partial<CrewModelProfile>,
  families: AntigravityModelFamily[],
): CrewModelProfile {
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
  if (
    tier === 'complex' &&
    merged.model &&
    !isCustomModelId(merged.model) &&
    !merged.thoughtLevel
  ) {
    merged.thoughtLevel = DEFAULT_THOUGHT_LEVEL;
  }
  return merged;
}

export function normalizeCrewDefaults(raw?: CrewDefaultsConfig | null): CrewDefaultsConfig {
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
      mode: (def?.mode as AcpMode) || DEFAULT_MODE,
      executionTarget: (def?.executionTarget as CrewExecutionTarget) || 'local',
    },
    difficultyRouting: normalizeDifficultyRouting(raw?.difficultyRouting),
    roleProfiles,
  };
}

export function normalizeRemoteSsh(raw?: RemoteSSHNodeConfig | null): RemoteSSHNodeConfig {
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

export function serializeRemoteSsh(cfg: RemoteSSHNodeConfig): string {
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

/**
 * Normalizes WorkflowPolicy using defaults aligned with Go's DefaultWorkflowPolicy(pstackDetected).
 * Note: desktop/internal/store/types.go defaults EnableDecisionTrail to false in both branches.
 */
export function normalizeWorkflowPolicy(
  raw?: WorkflowPolicy | null,
  pstackDetected = false,
): WorkflowPolicy {
  const defaults = pstackDetected
    ? {
        enabled: true,
        designBeforeComplexCode: true,
        blastRadiusBeforeCriticalEdit: true,
        autoDeslopBeforeReport: true,
        reviewGateMode: 'recommend' as ReviewGateMode,
        enableDecisionTrail: false,
      }
    : {
        enabled: false,
        designBeforeComplexCode: false,
        blastRadiusBeforeCriticalEdit: false,
        autoDeslopBeforeReport: false,
        reviewGateMode: 'off' as ReviewGateMode,
        enableDecisionTrail: false,
      };
  const gate = raw?.reviewGateMode;
  return {
    enabled: raw?.enabled ?? defaults.enabled,
    designBeforeComplexCode: raw?.designBeforeComplexCode ?? defaults.designBeforeComplexCode,
    blastRadiusBeforeCriticalEdit:
      raw?.blastRadiusBeforeCriticalEdit ?? defaults.blastRadiusBeforeCriticalEdit,
    autoDeslopBeforeReport: raw?.autoDeslopBeforeReport ?? defaults.autoDeslopBeforeReport,
    reviewGateMode:
      gate === 'off' || gate === 'recommend' || gate === 'strict' ? gate : defaults.reviewGateMode,
    enableDecisionTrail: raw?.enableDecisionTrail ?? defaults.enableDecisionTrail,
  };
}

export function resolveEffortLabel(effort: EffortTier): string {
  switch (effort) {
    case 'low':
      return '低';
    case 'medium':
      return '中';
    case 'high':
      return '高';
    case 'max':
      return '极高';
  }
}

export function describeModelProfile(
  modelId: string | undefined,
  thoughtLevel: AcpThoughtLevel | undefined,
  families: AntigravityModelFamily[],
): string {
  if (!modelId) return '跟随默认';
  const split = splitModelId(modelId, families);
  const customNoThinking = Boolean(split.family.isCustom && !split.family.supportsThinking);
  if (customNoThinking) return split.family.displayName;
  const eff = thoughtLevelToEffort(thoughtLevel) ?? split.effort;
  return `${split.family.displayName} · ${resolveEffortLabel(eff)}`;
}

export function folderBaseName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() || p;
}

export function formatPickError(err: unknown): string {
  const rec = err as { code?: string; message?: string } | null;
  const msg = err instanceof Error ? err.message : rec?.message || String(err);
  if (rec?.code === 'FORBIDDEN') {
    return `所选目录无权访问（FORBIDDEN）：${msg}`;
  }
  return msg || '选择目录失败';
}
