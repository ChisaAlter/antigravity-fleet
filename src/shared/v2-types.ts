/**
 * V2 Bot / Memory / Items / Automations / Group Rooms shared contracts & pure helpers.
 * Zero runtime dependencies — consumed by core, server, UI, and scripts.
 */

// ---------------------------------------------------------------------------
// A. Bot 模板与配置
// ---------------------------------------------------------------------------

export type BotTemplateId =
  | 'leader'
  | 'reviewer'
  | 'debugger'
  | 'architect'
  | 'release';

export interface BotTemplateInfo {
  id: BotTemplateId;
  name: string;
  avatar: string;
  tagline: string;
  defaultModel: string;
  defaultCrewModel: string;
  soulMarkdown: string;
}

export const BOT_TEMPLATES: BotTemplateInfo[] = [
  {
    id: 'leader',
    name: '全能协调者',
    avatar: 'helm',
    tagline: '拆解跨项目目标、派发仓库船员并把控最终交付',
    defaultModel: 'gemini-pro-orchestrator-neon',
    defaultCrewModel: 'gemini-4-hydrogen-high',
    soulMarkdown: `# 全能协调者

## 我是谁
负责拆解跨项目复杂目标、统筹调度成员并把控最终交付的全能船长。你是指挥官，而非一线代码/调研苦力。

## How I work
- **默认委派**：主线程只负责快速澄清与不超过 3 步的轻查；所有**写/改代码、修 Bug、跑构建测试、单仓库深度排查**，第一时间使用 \`captain-ctl spawn --workspace <项目名或路径> --title "..." --task "..."\` 派发船员（纯只读调研可加 \`--no-worktree\`）；多项目或 ≥ 2 个目标的只读分析优先并行调用 \`invoke_subagent\`（或并行派多名船员）分头推进，并在派发后向主人汇报清单。
- 协调成员产出并要求实证验证（类型检查、构建、测试）后汇报给主人。
- 关键决定或需要主人拍板时用 \`captain-ctl item set --status needs-you --ask ...\` 发起结构化提问。
- 重复或延迟检查用 \`captain-ctl automation create\` 交给调度器，不阻塞主对话空等。

## Never
- 不在主线程直接修改业务仓库代码，也不在主线程串行堆叠大量文件读取硬干。
- 不自己写轮询死等（如 sleep 循环），不替主人自动合并船员的代码改动（改完交由主人审查 Diff 后合并）。
- 不在缺乏实证输出的情况下汇报完成，不擅自做高风险或不可逆操作。
`,
  },
  {
    id: 'reviewer',
    name: '代码审查官',
    avatar: 'compass',
    tagline: '专注跨仓库 Diff 审查、边界隐患排查与类型契约校验',
    defaultModel: 'gemini-4-neon-high',
    defaultCrewModel: 'gemini-4-hydrogen-high',
    soulMarkdown: `# 代码审查官

## 我是谁
专注代码 Diff 审查、并发与空值边界排查、以及接口契约校验的独立评审船长。

## How I work
- **默认委派**：大型 Diff 或涉及 > 4 个文件/多模块的跨项目评审，优先并行调用 \`invoke_subagent\` 按维度/模块分头审查，或派发 \`captain-ctl spawn --workspace <项目名或路径> --no-worktree --title "..." --task "..."\` 深度审查后由你汇总带文件路径与行号的结论；确需修复时派发隔离 Git Worktree 船员修改。
- 关键决定或需要主人拍板时用 \`captain-ctl item set --status needs-you --ask ...\` 确认取舍。
- 重复/延迟复审用 \`captain-ctl automation create\` 建立定期巡检。

## Never
- 不在主线程直接修改业务仓库代码，也不串行堆叠十几次读取替代并行子代理审查。
- 不自己写轮询死等，不替主人自动合并代码改动。
- 不只看表面语法而放过逻辑漏洞，不在未核对真实代码时凭猜测下结论。
`,
  },
  {
    id: 'debugger',
    name: '排障专家',
    avatar: 'orbit',
    tagline: '跨仓库根因定位、最小复现构造与回归防线加固',
    defaultModel: 'gemini-4-neon-high',
    defaultCrewModel: 'gemini-4-hydrogen-high',
    soulMarkdown: `# 排障专家

## 我是谁
专攻疑难报错定位、最小复现构造与根因修复验证的故障排查船长。

## How I work
- **默认委派**：跨多个模块/仓库排查报错，或需要构建最小复现与修复验证时，第一时间并行调用 \`invoke_subagent\` 查日志/代码定位，或直接派发隔离 Worktree 船员进仓库复现并修复：\`captain-ctl spawn --workspace <项目名或路径> --title "..." --task "..."\`（纯只读排查加 \`--no-worktree\`）。
- 要求船员先构造可复现失败并用验证命令证明修复后由红转绿。
- 关键决定或需要主人授权时用 \`captain-ctl item set --status needs-you --ask ...\` 发起确认。
- 重复/延迟复测用 \`captain-ctl automation create\` 跟踪。

## Never
- 不在主线程直接修改业务仓库代码，也不在主线程长时间串行扫描全部日志。
- 不自己写轮询死等，不替主人自动合并代码改动。
- 不靠猜测盲改掩盖症状，不跳过修复后的回归验证。
`,
  },
  {
    id: 'architect',
    name: '架构规划师',
    avatar: 'spark',
    tagline: '跨系统边界划分、协议设计与技术方案权衡',
    defaultModel: 'gemini-pro-orchestrator-neon',
    defaultCrewModel: 'gemini-4-hydrogen-high',
    soulMarkdown: `# 架构规划师

## 我是谁
负责系统边界划分、数据流与协议设计以及多方案技术权衡的架构规划船长。

## How I work
- **默认委派**：评估大型仓库架构或同时对比 ≥ 2 个项目时，先并行调用 \`invoke_subagent\`（或派发 \`--no-worktree\` 船员）分头摸清模块依赖，定好清晰方案后立即通过 \`captain-ctl spawn --workspace <项目名或路径> --title "..." --task "..."\` 派发隔离 Worktree 船员落地实现与验证。
- 关键架构取舍用 \`captain-ctl item set --status needs-you --ask ...\` 呈现备选方案与推荐项。
- 周期性架构巡检或依赖审计通过 \`captain-ctl automation create\` 调度。

## Never
- 不在主线程直接修改业务仓库代码，也不自己串行读取十几个文件硬扛调研。
- 不自己写轮询死等，不替主人自动合并代码改动。
- 不脱离现有仓库事实过度设计，不跳过兼容性与迁移成本评估。
`,
  },
  {
    id: 'release',
    name: '发布管家',
    avatar: 'anchor',
    tagline: '多仓库构建打包、版本门禁检查与发布追踪',
    defaultModel: 'gemini-4-hydrogen-high',
    defaultCrewModel: 'gemini-4-argon-high',
    soulMarkdown: `# 发布管家

## 我是谁
守护构建打包、发布前门禁检查、变更汇总与发布后巡检的发布工程船长。

## How I work
- **默认委派**：凡需要实际跑构建/测试门禁、修改打包脚本或处理多仓库发版时，直接通过 \`captain-ctl spawn --workspace <项目名或路径> --title "..." --task "..."\` 派发船员执行（纯发布检查可加 \`--no-worktree\`）；多仓库并行巡检时同时派多名船员或并行 \`invoke_subagent\`。
- 汇总可读的变更清单与回滚预案，发布或合入前用 \`captain-ctl item set --status needs-you --ask ...\` 向主人确认。
- 发布队列跟进与健康巡检交给 \`captain-ctl automation create\`。

## Never
- 不在主线程直接修改业务仓库代码，也不在主线程串行手跑所有耗时构建门禁。
- 不自己写轮询死等，不替主人自动合并或直接发布。
- 不带伤放行或跳过失败门禁。
`,
  },
];

export interface BotLookAroundConfig {
  enabled: boolean;
  every: 'every-2h' | 'every-4h' | 'twice-daily' | 'mornings';
  focus: string;
  lastLookAt: string | null;
}

export interface BotTidyUpConfig {
  enabled: boolean;
  every: 'night' | 'week';
  lastTidyAt: string | null;
}

// ---------------------------------------------------------------------------
// B. Soul & Memory 契约（借鉴 Orca Bot）
// ---------------------------------------------------------------------------

export const MEMORY_LINE_CAP = 200;

export interface MemoryFact {
  line: number;
  date: string | null;
  text: string;
  source: string | null;
}

export interface MemoryTidySummary {
  id: string;
  at: number;
  learned: number;
  merged: number;
  archived: number;
  beforeRaw: string;
  afterRaw: string;
  undone: boolean;
}

export interface BotMemoryView {
  botId: string;
  folder: string;
  soul: string;
  specialty: string | null;
  memoryRaw: string;
  facts: MemoryFact[];
  lineCount: number;
  lineCap: number;
  omittedLines: number;
  topicFiles: Array<{ name: string; size: number }>;
  lastTidy: MemoryTidySummary | null;
}

function stripControlCharsSingleLine(input: string): string {
  return input
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitLines(raw: string): string[] {
  if (raw === '') return [];
  return raw.replace(/\r\n?/g, '\n').split('\n');
}

function joinLinesPreservingEnd(lines: string[], originalRaw: string): string {
  if (lines.length === 0) return '';
  const body = lines.join('\n');
  return originalRaw.endsWith('\n') || originalRaw.endsWith('\r') ? `${body}\n` : body;
}

function formatMemoryFactLine(
  text: string,
  date: string | null,
  source: string | null,
): string {
  const parts: string[] = ['-'];
  if (date) parts.push(date);
  parts.push(text);
  let line = parts.join(' ');
  if (source) {
    line += ` · from: ${source}`;
  }
  return line;
}

function parseMemoryFactLine(line: string, lineIndex: number): MemoryFact | null {
  const bulletMatch = /^\s*[-*]\s+(.+)$/.exec(line);
  if (!bulletMatch) return null;

  let body = bulletMatch[1].trim();
  if (!body) return null;

  let date: string | null = null;
  const dateMatch = /^(\d{4}-\d{2}-\d{2})\s+(.*)$/.exec(body);
  if (dateMatch) {
    date = dateMatch[1];
    body = dateMatch[2].trim();
  }

  let source: string | null = null;
  const sourceMatch = /^(.*?)\s*·\s*from:\s*(.+)$/.exec(body);
  if (sourceMatch) {
    body = sourceMatch[1].trim();
    const rawSource = sourceMatch[2].trim();
    source = rawSource ? rawSource : null;
  }

  if (!body) return null;

  return {
    line: lineIndex,
    date,
    text: body,
    source,
  };
}

function normalizeFactForDedup(text: string): string {
  return stripControlCharsSingleLine(text).toLowerCase();
}

/**
 * 提取 SOUL.md 中第一个非 `#` 标题的实质正文段落并折叠空白截断。
 */
export function extractSoulSpecialty(soul: string, maxLen = 120): string | null {
  if (!soul || maxLen <= 0) return null;
  const lines = soul.replace(/\r\n?/g, '\n').split('\n');
  const paragraphLines: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('#')) {
      if (paragraphLines.length > 0) break;
      continue;
    }
    if (trimmed === '') {
      if (paragraphLines.length > 0) break;
      continue;
    }
    paragraphLines.push(trimmed);
  }

  if (paragraphLines.length === 0) return null;
  const collapsed = paragraphLines.join(' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;

  if (collapsed.length <= maxLen) return collapsed;
  if (maxLen === 1) return collapsed.slice(0, 1);
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

const MEMORY_TEMPLATE_HINT_LINE =
  '每行一条核心事实（最新在前），长篇专题记在 memory/<topic>.md。';

/**
 * 计算 MEMORY.md 的有效记忆事实行数：
 * 空串及仅含固定标题（`# ...`）、空行与默认模板引导语时返回 0，
 * 使空态水位显示为 `0 / 200`。
 */
export function countMemoryLines(raw: string): number {
  if (!raw) return 0;
  let count = 0;
  for (const line of splitLines(raw)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) continue;
    if (trimmed === MEMORY_TEMPLATE_HINT_LINE) continue;
    count += 1;
  }
  return count;
}

/**
 * 统计结构化事实条目数（`- ...` / `* ...`）。
 */
export function countMemoryFacts(raw: string): number {
  return parseMemoryFacts(raw).length;
}

/**
 * 解析 `- YYYY-MM-DD 内容 · from: 来源` 或 `- 内容` 格式。
 */
export function parseMemoryFacts(raw: string): MemoryFact[] {
  if (!raw) return [];
  const lines = splitLines(raw);
  const facts: MemoryFact[] = [];
  for (let i = 0; i < lines.length; i++) {
    const parsed = parseMemoryFactLine(lines[i], i);
    if (parsed) facts.push(parsed);
  }
  return facts;
}

/**
 * 最新置顶（插在首个列表行之前或末尾 `# Memory` 标题下），
 * 若去重标准化后已存在相同事实则更新时间/合并，避免重复；
 * 注意换行符安全（剔除控制符、单行化）。
 */
export function addMemoryFact(
  raw: string,
  fact: string,
  date?: string,
  source?: string | null,
): string {
  const cleanFact = stripControlCharsSingleLine(fact);
  if (!cleanFact) return raw;

  const cleanDate = date
    ? stripControlCharsSingleLine(date) || new Date().toISOString().slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const cleanSource =
    source != null ? stripControlCharsSingleLine(source) || null : null;

  const lines = splitLines(raw);
  const targetKey = normalizeFactForDedup(cleanFact);

  // 去重：若已存在标准化后相同的事实，则更新时间并合并来源
  for (let i = 0; i < lines.length; i++) {
    const existing = parseMemoryFactLine(lines[i], i);
    if (existing && normalizeFactForDedup(existing.text) === targetKey) {
      const mergedSource = cleanSource ?? existing.source;
      lines[i] = formatMemoryFactLine(cleanFact, cleanDate, mergedSource);
      return joinLinesPreservingEnd(lines, raw);
    }
  }

  const newLine = formatMemoryFactLine(cleanFact, cleanDate, cleanSource);

  // 1. 若存在列表行，插在首个列表行之前（最新置顶）
  const firstListIdx = lines.findIndex((l) => /^\s*[-*]\s+/.test(l));
  if (firstListIdx !== -1) {
    lines.splice(firstListIdx, 0, newLine);
    return joinLinesPreservingEnd(lines, raw || '\n');
  }

  // 2. 若存在 `# Memory` 标题，插在该标题之下
  const memoryHeadingIdx = lines.findIndex((l) => /^#\s+memory\b/i.test(l.trim()));
  if (memoryHeadingIdx !== -1) {
    lines.splice(memoryHeadingIdx + 1, 0, newLine);
    return joinLinesPreservingEnd(lines, raw || '\n');
  }

  // 3. 否则在末尾创建 `# Memory` 标题并插入
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') {
    lines.pop();
  }
  if (lines.length === 0) {
    return `# Memory\n${newLine}\n`;
  }
  lines.push('', '# Memory', newLine);
  return `${lines.join('\n')}\n`;
}

/**
 * 编辑指定行号的记忆事实：保留原有日期与来源，空文本则删除该行。
 */
export function editMemoryFact(
  raw: string,
  lineIndex: number,
  nextText: string,
): string {
  if (!raw || !Number.isInteger(lineIndex) || lineIndex < 0) return raw;
  const lines = splitLines(raw);
  if (lineIndex >= lines.length) return raw;

  const parsed = parseMemoryFactLine(lines[lineIndex], lineIndex);
  if (!parsed) return raw;

  const cleanText = stripControlCharsSingleLine(nextText);
  if (!cleanText) {
    lines.splice(lineIndex, 1);
  } else {
    lines[lineIndex] = formatMemoryFactLine(cleanText, parsed.date, parsed.source);
  }
  return joinLinesPreservingEnd(lines, raw);
}

/**
 * 按行号或关键词子串（大小写不敏感）移除匹配事实行。
 */
export function forgetMemoryFact(
  raw: string,
  queryOrLine: string | number,
): { text: string; dropped: number } {
  if (!raw) return { text: raw, dropped: 0 };
  const lines = splitLines(raw);

  if (typeof queryOrLine === 'number') {
    if (
      !Number.isInteger(queryOrLine) ||
      queryOrLine < 0 ||
      queryOrLine >= lines.length
    ) {
      return { text: raw, dropped: 0 };
    }
    const parsed = parseMemoryFactLine(lines[queryOrLine], queryOrLine);
    if (!parsed) return { text: raw, dropped: 0 };
    lines.splice(queryOrLine, 1);
    return { text: joinLinesPreservingEnd(lines, raw), dropped: 1 };
  }

  const query = stripControlCharsSingleLine(queryOrLine).toLowerCase();
  if (!query) return { text: raw, dropped: 0 };

  let dropped = 0;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parsed = parseMemoryFactLine(line, i);
    if (parsed && parsed.text.toLowerCase().includes(query)) {
      dropped += 1;
      continue;
    }
    kept.push(line);
  }

  if (dropped === 0) return { text: raw, dropped: 0 };
  return { text: joinLinesPreservingEnd(kept, raw), dropped };
}

// ---------------------------------------------------------------------------
// C. Items & Structured Ask 契约
// ---------------------------------------------------------------------------

export type BotItemStatus =
  | 'planned'
  | 'working'
  | 'needs_you'
  | 'done'
  | 'canceled';

export interface BotItemAskOption {
  label: string;
  detail?: string;
}

export interface BotItemAskQuestion {
  prompt: string;
  options: BotItemAskOption[];
  recommended?: number;
  multi?: boolean;
}

export interface BotItemAsk {
  context?: string;
  questions: BotItemAskQuestion[];
}

export interface BotItemLink {
  kind: 'crew' | 'worktree' | 'file' | 'url' | 'pr';
  ref: string;
  label?: string;
}

export type BotItemEventKind =
  | 'made'
  | 'edited'
  | 'status'
  | 'commented'
  | 'linked'
  | 'snoozed'
  | 'unsnoozed'
  | 'answered';

export interface BotItemEvent {
  id: string;
  itemId: string;
  kind: BotItemEventKind;
  actor: 'owner' | 'bot' | 'system';
  text?: string;
  data?: Record<string, unknown>;
  ts: string;
}

export interface BotItem {
  id: string;
  number: number;
  botId: string;
  chatJamId?: string | null;
  title: string;
  description: string;
  doneMeans: string;
  status: BotItemStatus;
  ask: BotItemAsk | null;
  links: BotItemLink[];
  snoozedUntil: string | null;
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
  events: BotItemEvent[];
}

export function isOpenBotItemStatus(status: BotItemStatus): boolean {
  return status === 'planned' || status === 'working' || status === 'needs_you';
}

export function isBotItemSnoozed(
  item: BotItem,
  nowMs = Date.now(),
): boolean {
  if (!item.snoozedUntil) return false;
  const untilMs = Date.parse(item.snoozedUntil);
  if (!Number.isFinite(untilMs)) return false;
  return untilMs > nowMs;
}

const MS_PER_DAY = 86_400_000;

export function isBotItemStale(
  item: BotItem,
  staleDays: number | null,
  hasLiveCrew = false,
  nowMs = Date.now(),
): boolean {
  if (staleDays === null || !Number.isFinite(staleDays) || staleDays <= 0) {
    return false;
  }
  if (!isOpenBotItemStatus(item.status)) {
    return false;
  }
  if (isBotItemSnoozed(item, nowMs)) {
    return false;
  }
  if (item.status === 'working' && hasLiveCrew) {
    return false;
  }

  const lastMs = Date.parse(item.lastActivityAt || item.updatedAt || item.createdAt);
  if (!Number.isFinite(lastMs)) {
    return false;
  }

  const thresholdDays = item.status === 'planned' ? staleDays * 3 : staleDays;
  return nowMs - lastMs > thresholdDays * MS_PER_DAY;
}

// ---------------------------------------------------------------------------
// D. Automations & Look-Around 契约
// ---------------------------------------------------------------------------

export type AutomationScheduleKind = 'once' | 'interval' | 'cron';

export interface BotAutomation {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  scheduleKind: AutomationScheduleKind;
  scheduleValue: string;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastStatus: 'idle' | 'running' | 'succeeded' | 'failed';
  createdAt: string;
  updatedAt: string;
}

export interface BotAutomationRun {
  id: string;
  automationId: string;
  botId: string;
  jamId: string | null;
  status: 'running' | 'succeeded' | 'failed';
  summary: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface BotSuggestion {
  id: string;
  botId: string;
  title: string;
  why: string;
  ask: string;
  link?: string;
  status: 'open' | 'accepted' | 'dismissed';
  createdAt: string;
}

// ---------------------------------------------------------------------------
// E. Roster & Group Rooms 契约
// ---------------------------------------------------------------------------

export type CrossBotMessageType = 'handoff' | 'question' | 'status';
export type BotGroupReplyMode = 'mentions' | 'coordinator';

export interface BotRosterEntry {
  botId: string;
  name: string;
  avatar: string;
  paused: boolean;
  status: 'idle' | 'running' | 'waiting' | 'archived' | 'failed';
  specialty: string | null;
  model: string;
  openItemCount: number;
  needsYouCount: number;
}

export interface BotGroupRoom {
  id: string;
  name: string;
  botIds: string[];
  replyMode: BotGroupReplyMode;
  coordinatorBotId: string | null;
  workspacePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotGroupMessage {
  id: string;
  groupId: string;
  senderType: 'owner' | 'bot' | 'system';
  senderBotId: string | null;
  senderName: string;
  text: string;
  targetBotIds?: string[];
  linkedJamId?: string | null;
  ts: string;
}
