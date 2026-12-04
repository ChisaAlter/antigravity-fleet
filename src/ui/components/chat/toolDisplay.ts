import type { PendingAsk } from '../../../shared/protocol';

const TOOL_LABELS: Record<string, string> = {
  read: '读取文件',
  read_file: '读取文件',
  view_file: '读取文件',
  write: '写入文件',
  write_file: '写入文件',
  write_to_file: '写入文件',
  edit: '编辑文件',
  edit_file: '编辑文件',
  replace_file_content: '编辑文件',
  multi_replace_file_content: '批量编辑',
  apply_patch: '应用补丁',
  bash: '执行命令',
  run_command: '执行命令',
  execute_command: '执行命令',
  execute: '执行命令',
  command_status: '命令状态',
  send_command_input: '命令输入',
  shell: '终端命令',
  terminal: '终端命令',
  grep_search: '搜索内容',
  search: '内容搜索',
  find_by_name: '查找文件',
  list_dir: '列出目录',
  search_web: '网页搜索',
  dispatch_crew: '派发船员',
  crew_dispatch: '派发船员',
  mcp_captain_dispatch_crew: '派发船员',
  task_create: '创建任务',
  mcp_captain_task_create: '创建任务',
  task_update: '更新任务',
  mcp_captain_task_update: '更新任务',
  report_to_captain: '汇报船长',
  mcp_captain_report_to_captain: '汇报船长',
  clarify_questions: '发起澄清',
  mcp_captain_clarify_questions: '发起澄清',
  list_crews: '查看船员',
  mcp_captain_list_crews: '查看船员',
  message_crew: '通知船员',
  mcp_captain_message_crew: '通知船员',
  drive_read: '读取 Drive',
  drive_write: '写入 Drive',
  ask_user: '向你确认',
  thought: '思考',
  think: '思考',
  thinking: '思考',
};

const HIGH_RISK_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-z]*[rf][a-z]*\b/i,
  /\bdel\s+\/[sfq]/i,
  /\brmdir\s+\/s\b/i,
  /\bRemove-Item\b.*-(Recurse|Force)/i,
  /\b(format|mkfs|fdisk|diskpart)\b/i,
  /\bdd\s+if=/i,
  /\b(shutdown|reboot|halt|Stop-Computer|Restart-Computer)\b/i,
  /\b(kill\s+-9|taskkill\s+\/f)\b/i,
  /\bgit\s+push\s+.*(--force|-f)\b/i,
  /\bgit\s+reset\s+--hard\b/i,
  /\bgit\s+clean\s+-[a-z]*f/i,
  /\b(drop\s+(table|database|schema)|truncate\s+table)\b/i,
  /\b(chmod|chown)\s+-R\b/i,
  /\bsudo\b/i,
  /\breg\s+delete\b/i,
  /\bSet-ExecutionPolicy\b/i,
  /\b(Invoke-Expression|iex)\b/i,
  /\b(curl|wget)\b.*\|\s*(sh|bash|zsh|pwsh|powershell)/i,
  /\b(npm|yarn|pnpm|cargo|pip|twine)\s+publish\b/i,
];

const HIGH_RISK_PATH_PATTERN =
  /(?:^|[\\/])(?:\.ssh|\.env(?:\.[^\\/\s]+)?|id_rsa|id_ed25519|credentials|secrets?\.json|C:\\Windows|\/etc\/|\/usr\/|\/System\/)/i;

const HIGH_RISK_TOOL_PATTERN = /(delete|remove|unlink|drop|destroy|truncate|force_push|format)/i;

export function formatToolDisplayName(rawName?: string | null): string {
  const clean = (rawName ?? '').trim();
  if (!clean) return '工具调用';
  const low = clean.toLowerCase();
  if (TOOL_LABELS[low]) {
    return TOOL_LABELS[low];
  }
  if (low.startsWith('mcp__')) {
    const parts = clean.slice(5).split('__').filter(Boolean);
    if (parts.length >= 2) {
      const server = parts[0];
      const toolPart = parts.slice(1).join('_');
      const mapped = TOOL_LABELS[toolPart.toLowerCase()] ?? toolPart.replace(/_/g, ' ');
      return `${server} · ${mapped}`;
    }
  }
  if (low.startsWith('mcp_captain_')) {
    const suffix = low.slice('mcp_captain_'.length);
    return TOOL_LABELS[suffix] ?? suffix.replace(/_/g, ' ');
  }
  if (low.startsWith('mcp_')) {
    const rest = clean.slice(4);
    const mapped = TOOL_LABELS[rest.toLowerCase()];
    if (mapped) return mapped;
    return rest.replace(/_/g, ' ');
  }
  if (low.startsWith('mcp:') || low.startsWith('mcp/')) {
    const rest = clean.slice(4);
    return TOOL_LABELS[rest.toLowerCase()] ?? rest.replace(/_/g, ' ');
  }
  return clean;
}

function summarizeArgsObject(obj: Record<string, unknown>): string {
  const titleVal = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (titleVal) return titleVal;

  if (Array.isArray(obj.tasks) && obj.tasks.length > 0) {
    const first = obj.tasks[0] as Record<string, unknown> | undefined;
    const firstTitle = first && typeof first.title === 'string' ? first.title.trim() : '';
    if (firstTitle) {
      return obj.tasks.length > 1 ? `${firstTitle} 等 ${obj.tasks.length} 项` : firstTitle;
    }
  }

  const candidate =
    obj.command ??
    obj.cmd ??
    obj.CommandLine ??
    obj.path ??
    obj.file_path ??
    obj.Path ??
    obj.TargetFile ??
    obj.file ??
    obj.AbsolutePath ??
    obj.SearchPath ??
    obj.DirectoryPath ??
    obj.pattern ??
    obj.query ??
    obj.Query ??
    obj.url ??
    obj.text ??
    obj.summary;
  if (typeof candidate === 'string' && candidate.trim()) {
    return candidate.trim();
  }

  const entries = Object.entries(obj).filter(([, v]) => v !== undefined && v !== null);
  if (entries.length === 0) return '';
  return entries
    .slice(0, 2)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join(' · ');
}

export function cleanToolSummary(
  args: unknown,
  fallbackSummary?: string | null,
  toolName?: string | null,
): string {
  const truncate = (s: string) => {
    const compact = s.trim().replace(/\s+/g, ' ');
    return compact.length > 76 ? `${compact.slice(0, 76)}…` : compact;
  };

  let rawSummary = (fallbackSummary ?? '').trim();
  if (rawSummary) {
    const cleanTool = (toolName ?? '').trim();
    if (/^run\s+/i.test(rawSummary)) {
      const rest = rawSummary.slice(4).trim();
      const restLow = rest.toLowerCase();
      if (
        (cleanTool && restLow === cleanTool.toLowerCase()) ||
        restLow.startsWith('mcp_') ||
        Boolean(TOOL_LABELS[restLow])
      ) {
        rawSummary = '';
      } else {
        rawSummary = rest;
      }
    } else if (cleanTool && rawSummary.toLowerCase() === cleanTool.toLowerCase()) {
      rawSummary = '';
    }
  }

  if (rawSummary) {
    return truncate(rawSummary);
  }
  if (!args) return '';
  if (typeof args === 'string') {
    return truncate(args);
  }
  if (typeof args === 'object') {
    const derived = summarizeArgsObject(args as Record<string, unknown>);
    return derived ? truncate(derived) : '';
  }
  return truncate(String(args));
}

export function isHighRiskPermission(ask: PendingAsk): boolean {
  if (ask.kind !== 'permission') return true;
  const tool = (ask.toolName ?? '').trim();
  const cmd = (ask.command ?? '').trim();
  const title = (ask.title ?? '').trim();

  if (HIGH_RISK_TOOL_PATTERN.test(tool)) return true;
  if (cmd && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(cmd))) return true;
  if (title && HIGH_RISK_COMMAND_PATTERNS.some((re) => re.test(title))) return true;
  if (cmd && HIGH_RISK_PATH_PATTERN.test(cmd)) return true;
  if (ask.locations?.some((loc) => HIGH_RISK_PATH_PATTERN.test(loc.path))) return true;
  if (/^(run_command|execute_command|bash|shell|terminal)$/i.test(tool) && !cmd) return true;
  return false;
}

export function toHostFileUri(rawPath: string, line?: number): string {
  const clean = rawPath.trim();
  if (!clean) return '';
  const slashPath = clean.replace(/\\/g, '/');
  const base = /^file:\/\//i.test(slashPath)
    ? slashPath
    : slashPath.startsWith('/')
      ? `file://${slashPath}`
      : `file:///${slashPath}`;
  if (line && line > 0 && !/#L\d+/i.test(base)) {
    return `${base}#L${line}`;
  }
  return base;
}
