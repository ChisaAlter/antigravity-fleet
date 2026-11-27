import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  FINAL_STATE_VALUES,
  isFinalState,
  type AutomationScheduleKind,
  type BotItemAsk,
  type BotItemAskOption,
  type BotItemAskQuestion,
  type BotItemLink,
  type BotItemStatus,
  type CrossBotMessageType,
} from '../shared/protocol.js';

class CtlError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'CtlError';
  }
}

const VALUE_FLAGS = new Set([
  'title',
  'task',
  'model',
  'to',
  'text',
  'state',
  'summary',
  'path',
  'version',
  'content',
  'file',
  'message',
  'prompt',
  'kind',
  'options',
  'env-keys',
  'target',
  'description',
  'done-means',
  'status',
  'link',
  'id',
  'comment',
  'ask',
  'option',
  'recommended',
  'context',
  'note',
  'reason',
  'ref',
  'label',
  'fact',
  'source',
  'name',
  'schedule',
  'why',
  'type',
  'subject',
  'body',
  'workspace',
  'repo',
  'remote-project',
  'project',
]);

const BOOLEAN_FLAGS = new Set([
  'no-worktree',
  'cloud',
  'ignore-whitespace',
  'clear-ask',
  'multi',
  'enable',
  'disable',
  'help',
  'h',
]);

const TWO_LEVEL_GROUPS = new Set([
  'item',
  'memory',
  'automation',
  'suggest',
  'drive',
]);

interface CliToken {
  flag: string;
  value?: string;
}

interface ParsedArgs {
  command: string;
  values: Map<string, string>;
  multiValues: Map<string, string[]>;
  booleans: Set<string>;
  tokens: CliToken[];
}

function recordValueFlag(
  values: Map<string, string>,
  multiValues: Map<string, string[]>,
  tokens: CliToken[],
  key: string,
  val: string,
): void {
  values.set(key, val);
  const existing = multiValues.get(key);
  if (existing) {
    existing.push(val);
  } else {
    multiValues.set(key, [val]);
  }
  tokens.push({ flag: key, value: val });
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const head = (argv[0] ?? '').trim();
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const booleans = new Set<string>();
  const tokens: CliToken[] = [];

  let command = head;
  let flagStartIndex = 1;

  if (TWO_LEVEL_GROUPS.has(head)) {
    const second = (argv[1] ?? '').trim();
    if (second === '--help' || second === '-h' || second === 'help') {
      booleans.add('help');
      return { command, values, multiValues, booleans, tokens };
    }
    if (!second || second.startsWith('-')) {
      throw new CtlError(
        'INVALID_ARGS',
        `Missing subcommand for ${head}. Use --help for usage.`,
      );
    }
    command = `${head} ${second}`;
    flagStartIndex = 2;
  }

  for (let i = flagStartIndex; i < argv.length; i += 1) {
    const raw = argv[i] ?? '';
    if (!raw.startsWith('-')) {
      throw new CtlError('INVALID_ARGS', `Unexpected positional argument: ${raw}`);
    }

    if (raw === '-h' || raw === '--help') {
      booleans.add('help');
      tokens.push({ flag: 'help' });
      continue;
    }

    if (!raw.startsWith('--')) {
      throw new CtlError('INVALID_ARGS', `Unknown flag: ${raw}`);
    }

    const eqIdx = raw.indexOf('=');
    if (eqIdx >= 0) {
      const key = raw.slice(2, eqIdx);
      const val = raw.slice(eqIdx + 1);
      if (!VALUE_FLAGS.has(key)) {
        throw new CtlError('INVALID_ARGS', `Unknown or non-value flag: --${key}`);
      }
      recordValueFlag(values, multiValues, tokens, key, val);
      continue;
    }

    const key = raw.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      booleans.add(key);
      tokens.push({ flag: key });
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      if (i + 1 >= argv.length) {
        throw new CtlError('INVALID_ARGS', `Missing value for --${key}`);
      }
      recordValueFlag(values, multiValues, tokens, key, argv[i + 1] ?? '');
      i += 1;
      continue;
    }

    throw new CtlError('INVALID_ARGS', `Unknown flag: --${key}`);
  }

  return { command, values, multiValues, booleans, tokens };
}

function requireFlag(values: Map<string, string>, name: string): string {
  const val = values.get(name);
  if (val === undefined || val.trim() === '') {
    throw new CtlError('INVALID_ARGS', `Missing required flag: --${name}`);
  }
  return val;
}

function parseListFlag(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) => String(item).trim()).filter(Boolean);
      }
    } catch {
      // fall back to comma splitting
    }
  }
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizeItemStatus(raw: string, allowTerminal: boolean): BotItemStatus {
  const trimmed = raw.trim();
  const mapped =
    trimmed === 'in-progress'
      ? 'working'
      : trimmed === 'needs-you'
        ? 'needs_you'
        : trimmed;
  const valid: BotItemStatus[] = allowTerminal
    ? ['planned', 'working', 'needs_you', 'done', 'canceled']
    : ['planned', 'working', 'needs_you'];
  if (!valid.includes(mapped as BotItemStatus)) {
    throw new CtlError('INVALID_ARGS', `Invalid --status value: ${raw}`);
  }
  return mapped as BotItemStatus;
}

function parseScheduleKind(raw: string): AutomationScheduleKind {
  const trimmed = raw.trim();
  if (trimmed !== 'once' && trimmed !== 'interval' && trimmed !== 'cron') {
    throw new CtlError('INVALID_ARGS', `Invalid --kind value: ${raw}`);
  }
  return trimmed;
}

function parseLinkKind(raw: string): BotItemLink['kind'] {
  const trimmed = raw.trim();
  if (
    trimmed !== 'crew' &&
    trimmed !== 'worktree' &&
    trimmed !== 'file' &&
    trimmed !== 'url' &&
    trimmed !== 'pr'
  ) {
    throw new CtlError('INVALID_ARGS', `Invalid --kind value: ${raw}`);
  }
  return trimmed;
}

function parseCompactLinkFlag(raw: string): BotItemLink {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CtlError('INVALID_ARGS', 'Missing value for --link');
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return { kind: 'url', ref: trimmed };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const maybeKind = trimmed.slice(0, colonIdx).trim();
    if (
      maybeKind === 'crew' ||
      maybeKind === 'worktree' ||
      maybeKind === 'file' ||
      maybeKind === 'url' ||
      maybeKind === 'pr'
    ) {
      const ref = trimmed.slice(colonIdx + 1).trim();
      if (!ref) {
        throw new CtlError('INVALID_ARGS', `Missing link reference after ${maybeKind}:`);
      }
      return { kind: maybeKind, ref };
    }
  }
  return { kind: 'url', ref: trimmed };
}

function parseCrossBotType(raw: string): CrossBotMessageType {
  const trimmed = raw.trim();
  if (trimmed !== 'handoff' && trimmed !== 'question' && trimmed !== 'status') {
    throw new CtlError('INVALID_ARGS', `Invalid --type value: ${raw}`);
  }
  return trimmed;
}

function parseItemAskFlags(
  tokens: CliToken[],
  context?: string,
): BotItemAsk | undefined {
  const questions: BotItemAskQuestion[] = [];
  let current: BotItemAskQuestion | null = null;
  let currentRecommendedOneBased: number | undefined;

  const finalizeCurrent = () => {
    if (!current) return;
    if (currentRecommendedOneBased !== undefined) {
      if (current.options.length === 0) {
        throw new CtlError(
          'INVALID_ARGS',
          `--recommended cannot be used on --ask "${current.prompt}" without --option`,
        );
      }
      if (currentRecommendedOneBased > current.options.length) {
        throw new CtlError(
          'INVALID_ARGS',
          `--recommended ${currentRecommendedOneBased} exceeds option count (${current.options.length}) for --ask "${current.prompt}"`,
        );
      }
      current.recommended = currentRecommendedOneBased - 1;
    }
    questions.push(current);
    current = null;
    currentRecommendedOneBased = undefined;
  };

  for (const token of tokens) {
    if (token.flag === 'ask') {
      finalizeCurrent();
      const prompt = (token.value ?? '').trim();
      if (!prompt) {
        throw new CtlError('INVALID_ARGS', 'Missing question prompt for --ask');
      }
      current = { prompt, options: [] };
      continue;
    }

    if (token.flag === 'option') {
      if (!current) {
        throw new CtlError('INVALID_ARGS', '--option must follow --ask <question>');
      }
      const rawOpt = (token.value ?? '').trim();
      if (!rawOpt) {
        throw new CtlError('INVALID_ARGS', 'Missing value for --option');
      }
      const pipeIdx = rawOpt.indexOf('|');
      let label: string;
      let detail: string | undefined;
      if (pipeIdx >= 0) {
        label = rawOpt.slice(0, pipeIdx).trim();
        const rawDetail = rawOpt.slice(pipeIdx + 1).trim();
        if (rawDetail) detail = rawDetail;
      } else {
        label = rawOpt;
      }
      if (!label) {
        throw new CtlError('INVALID_ARGS', `Invalid --option (empty label): ${rawOpt}`);
      }
      const opt: BotItemAskOption = detail ? { label, detail } : { label };
      current.options.push(opt);
      continue;
    }

    if (token.flag === 'recommended') {
      if (!current) {
        throw new CtlError('INVALID_ARGS', '--recommended must follow --ask <question>');
      }
      if (currentRecommendedOneBased !== undefined) {
        throw new CtlError(
          'INVALID_ARGS',
          `Duplicate --recommended for --ask "${current.prompt}"`,
        );
      }
      const rawRec = (token.value ?? '').trim();
      const recNum = Number(rawRec);
      if (!Number.isInteger(recNum) || recNum < 1) {
        throw new CtlError(
          'INVALID_ARGS',
          `Invalid --recommended (must be 1-based integer >= 1): ${rawRec}`,
        );
      }
      currentRecommendedOneBased = recNum;
      continue;
    }

    if (token.flag === 'multi') {
      if (!current) {
        throw new CtlError('INVALID_ARGS', '--multi must follow --ask <question>');
      }
      current.multi = true;
    }
  }

  finalizeCurrent();

  if (questions.length === 0) {
    return undefined;
  }

  const trimmedContext = context?.trim();
  return {
    ...(trimmedContext ? { context: trimmedContext } : {}),
    questions,
  };
}

function requireEnv(name: string): string {
  const val = (process.env[name] ?? '').trim();
  if (!val) {
    throw new CtlError('MISSING_ENV', `Missing required environment variable: ${name}`);
  }
  return val;
}

function usagePayload() {
  return {
    usage: 'captain-ctl <command> [subcommand] [options]',
    env: ['CAPTAIN_BRIDGE_URL', 'CAPTAIN_BRIDGE_TOKEN', 'CAPTAIN_JAM_ID'],
    commands: {
      spawn:
        'spawn (--workspace <项目名或路径> | --cloud [--remote-project <id|name>]) --title "..." --task "..." [--model <id>] [--no-worktree]',
      message: `message [--to <codeOrId>] --text "..." [--state ${FINAL_STATE_VALUES.join('|')}]`,
      report: `report --summary "..." [--state ${FINAL_STATE_VALUES.join('|')}]`,
      crew: 'crew',
      'drive-read': 'drive-read --path <path> [--version <n>]',
      'drive-write': 'drive-write --path <path> (--content "..." | --file <localPath>) [--message "..."]',
      ask: 'ask --prompt "..." [--title "..."] [--kind clarify|permission|env] [--options "A,B"] [--env-keys "KEY1,KEY2"]',
      diff: 'diff [--target <codeOrId>] [--ignore-whitespace]',
      'item add':
        'item add --title <t> [--description <d>] [--done-means <dm>] [--status planned|in-progress|needs-you] [--link <kind:ref|url>]',
      'item set':
        'item set --id <#n|id> [--status planned|in-progress|needs-you|done|canceled] [--title ...] [--description ...] [--done-means ...] [--comment <text>] [--link <kind:ref|url>] [--clear-ask] [--context <text>] [--ask <q> --option "标签 | 说明" ... --recommended <1-based> --multi]',
      'item comment': 'item comment --id <#n|id> --text <text>',
      'item done': 'item done --id <#n|id> [--note <text>]',
      'item cancel': 'item cancel --id <#n|id> --reason <text>',
      'item link': 'item link --id <#n|id> --kind crew|worktree|file|url|pr --ref <ref> [--label <l>]',
      'item list': 'item list [--status planned|in-progress|needs-you|done|canceled]',
      'item show': 'item show --id <#n|id>',
      'memory list': 'memory list',
      'memory add': 'memory add --fact <text> [--source <text>]',
      'memory forget': 'memory forget --fact <queryOrLine>',
      'memory tidy': 'memory tidy',
      'automation list': 'automation list',
      'automation create':
        'automation create --name <n> --prompt <p> --kind once|interval|cron --schedule <val>',
      'automation edit':
        'automation edit --id <id> [--enable|--disable] [--name ...] [--prompt ...] [--kind ...] [--schedule ...]',
      'automation remove': 'automation remove --id <id>',
      'automation run': 'automation run --id <id>',
      'suggest add': 'suggest add --title <t> --why <w> --ask <a> [--link <url>]',
      roster: 'roster',
      send: 'send --to <botName|botId> --type handoff|question|status --subject <s> [--body <b>]',
    },
  };
}

const BRIDGE_TIMEOUT_MS = 15_000;

async function requestBridge(
  baseUrl: string,
  token: string,
  method: 'GET' | 'POST',
  routePath: string,
  body?: unknown,
): Promise<unknown> {
  const url = `${baseUrl.replace(/\/+$/, '')}${routePath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
  };
  const init: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(BRIDGE_TIMEOUT_MS),
  };

  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body ?? {});
  }

  let res: Response;
  try {
    res = await fetch(url, init);
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new CtlError(
        'BRIDGE_TIMEOUT',
        `Request to Captain bridge timed out after ${BRIDGE_TIMEOUT_MS}ms (${url})`,
      );
    }
    throw new CtlError(
      'BRIDGE_UNREACHABLE',
      `Failed to connect to Captain bridge (${url}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawText = await res.text();
  let parsed: unknown = null;
  if (rawText) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { raw: rawText };
    }
  }

  if (!res.ok) {
    const errRecord =
      parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    const code = typeof errRecord.code === 'string' && errRecord.code ? errRecord.code : `HTTP_${res.status}`;
    const message =
      typeof errRecord.message === 'string' && errRecord.message
        ? errRecord.message
        : typeof errRecord.error === 'string' && errRecord.error
          ? errRecord.error
          : `HTTP ${res.status} ${res.statusText}`;
    throw new CtlError(code, message, {
      status: res.status,
      ...(errRecord.data !== undefined ? { data: errRecord.data } : {}),
    });
  }

  return parsed;
}

async function run(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    throw new CtlError('INVALID_ARGS', 'No command specified. Use --help for usage.');
  }

  if (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(`${JSON.stringify(usagePayload(), null, 2)}\n`);
    return;
  }

  const { command, values, multiValues, booleans, tokens } = parseCliArgs(argv);
  if (booleans.has('help')) {
    process.stdout.write(`${JSON.stringify(usagePayload(), null, 2)}\n`);
    return;
  }

  const bridgeUrl = requireEnv('CAPTAIN_BRIDGE_URL');
  const bridgeToken = requireEnv('CAPTAIN_BRIDGE_TOKEN');
  const callerJamId = requireEnv('CAPTAIN_JAM_ID');

  let result: unknown;

  switch (command) {
    case 'spawn': {
      const title = requireFlag(values, 'title');
      const task = requireFlag(values, 'task');
      const model = values.get('model')?.trim() || undefined;
      const workspacePath =
        values.get('workspace')?.trim() || values.get('repo')?.trim() || undefined;
      const isCloud = booleans.has('cloud');
      const remoteProject =
        values.get('remote-project')?.trim() || values.get('project')?.trim() || undefined;
      const useWorktree = isCloud ? false : !booleans.has('no-worktree');
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/spawn', {
        callerJamId,
        title,
        task,
        ...(model ? { model } : {}),
        ...(workspacePath ? { workspacePath } : {}),
        ...(isCloud ? { executionTarget: 'cloud' } : {}),
        ...(remoteProject ? { remoteProject } : {}),
        useWorktree,
      });
      break;
    }

    case 'message': {
      const text = requireFlag(values, 'text');
      const to = values.get('to')?.trim() || undefined;
      const state = values.get('state')?.trim() || undefined;
      if (state && !isFinalState(state)) {
        throw new CtlError(
          'INVALID_ARGS',
          `Invalid --state value: ${state}. Expected one of: ${FINAL_STATE_VALUES.join(', ')}`,
        );
      }
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/message', {
        callerJamId,
        ...(to ? { to } : {}),
        text,
        ...(state ? { state } : {}),
      });
      break;
    }

    case 'report': {
      const summary = values.get('summary') ?? values.get('text');
      if (summary === undefined || summary.trim() === '') {
        throw new CtlError('INVALID_ARGS', 'Missing required flag: --summary');
      }
      const state = values.get('state')?.trim() || 'final';
      if (!isFinalState(state)) {
        throw new CtlError(
          'INVALID_ARGS',
          `Invalid --state value: ${state}. Expected one of: ${FINAL_STATE_VALUES.join(', ')}`,
        );
      }
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/message', {
        callerJamId,
        text: summary,
        state,
      });
      break;
    }

    case 'crew': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      result = await requestBridge(bridgeUrl, bridgeToken, 'GET', `/api/captain/crew?${qs.toString()}`);
      break;
    }

    case 'drive-read':
    case 'drive read': {
      const drivePath = requireFlag(values, 'path');
      const qs = new URLSearchParams({ jamId: callerJamId, path: drivePath });
      const versionRaw = values.get('version');
      if (versionRaw !== undefined) {
        const versionNum = Number(versionRaw);
        if (!Number.isInteger(versionNum) || versionNum < 0) {
          throw new CtlError('INVALID_ARGS', `Invalid --version: ${versionRaw}`);
        }
        qs.set('version', String(versionNum));
      }
      result = await requestBridge(bridgeUrl, bridgeToken, 'GET', `/api/captain/drive?${qs.toString()}`);
      break;
    }

    case 'drive-write':
    case 'drive write': {
      const drivePath = requireFlag(values, 'path');
      const rawContent = values.get('content');
      const filePath = values.get('file');
      if (rawContent !== undefined && filePath !== undefined) {
        throw new CtlError('INVALID_ARGS', 'Specify either --content or --file, not both');
      }
      if (rawContent === undefined && filePath === undefined) {
        throw new CtlError('INVALID_ARGS', 'Either --content or --file is required');
      }
      let content: string;
      if (filePath !== undefined) {
        const resolved = path.resolve(process.cwd(), filePath);
        try {
          content = fs.readFileSync(resolved, 'utf8');
        } catch (err) {
          throw new CtlError(
            'FILE_READ_ERROR',
            `Failed to read --file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      } else {
        content = rawContent ?? '';
      }
      const message = values.get('message')?.trim() || undefined;
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/drive', {
        callerJamId,
        path: drivePath,
        content,
        ...(message ? { message } : {}),
      });
      break;
    }

    case 'ask': {
      const prompt = requireFlag(values, 'prompt');
      const title = values.get('title')?.trim() || undefined;
      const kind = values.get('kind')?.trim() || undefined;
      if (kind && !['clarify', 'permission', 'env'].includes(kind)) {
        throw new CtlError('INVALID_ARGS', `Invalid --kind value: ${kind}`);
      }
      const options = parseListFlag(values.get('options'));
      const envKeys = parseListFlag(values.get('env-keys'));
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/ask', {
        callerJamId,
        prompt,
        ...(title ? { title } : {}),
        ...(kind ? { kind } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(envKeys !== undefined ? { envKeys } : {}),
      });
      break;
    }

    case 'diff': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      const target = values.get('target')?.trim();
      if (target) {
        qs.set('target', target);
      }
      if (booleans.has('ignore-whitespace')) {
        qs.set('ignoreWhitespace', '1');
      }
      result = await requestBridge(bridgeUrl, bridgeToken, 'GET', `/api/captain/diff?${qs.toString()}`);
      break;
    }

    case 'item add': {
      const title = requireFlag(values, 'title').trim();
      const description = values.get('description');
      const doneMeans = values.get('done-means');
      const rawStatus = values.get('status');
      const status =
        rawStatus !== undefined ? normalizeItemStatus(rawStatus, false) : undefined;
      const rawLinks = multiValues.get('link');
      let links: BotItemLink[] | undefined;
      if (rawLinks) {
        links = rawLinks.map((v) => parseCompactLinkFlag(v));
        if (links.length === 0) {
          throw new CtlError('INVALID_ARGS', 'Missing value for --link');
        }
      }
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/add', {
        callerJamId,
        title,
        ...(description !== undefined ? { description } : {}),
        ...(doneMeans !== undefined ? { doneMeans } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(links !== undefined ? { links } : {}),
      });
      break;
    }

    case 'item set': {
      const item = requireFlag(values, 'id').trim();
      const status = values.has('status')
        ? normalizeItemStatus(requireFlag(values, 'status'), true)
        : undefined;
      const title = values.has('title') ? requireFlag(values, 'title').trim() : undefined;
      const description = values.get('description');
      const doneMeans = values.get('done-means');
      const comment = values.has('comment') ? requireFlag(values, 'comment').trim() : undefined;
      const parsedAsk = parseItemAskFlags(tokens, values.get('context'));
      const clearAsk = booleans.has('clear-ask');
      if (clearAsk && parsedAsk !== undefined) {
        throw new CtlError('INVALID_ARGS', 'Cannot combine --clear-ask with --ask');
      }
      const ask: BotItemAsk | null | undefined = clearAsk ? null : parsedAsk;
      const rawLinks = multiValues.get('link');
      const links = rawLinks ? rawLinks.map((v) => parseCompactLinkFlag(v)) : undefined;

      const hasCoreUpdate =
        status !== undefined ||
        title !== undefined ||
        description !== undefined ||
        doneMeans !== undefined ||
        comment !== undefined ||
        ask !== undefined;

      if (!hasCoreUpdate && (!links || links.length === 0)) {
        throw new CtlError(
          'INVALID_ARGS',
          'item set requires at least one update flag (--status, --title, --description, --done-means, --comment, --link, --ask, --clear-ask)',
        );
      }

      if (hasCoreUpdate) {
        result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/set', {
          callerJamId,
          item,
          ...(title !== undefined ? { title } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(doneMeans !== undefined ? { doneMeans } : {}),
          ...(status !== undefined ? { status } : {}),
          ...(comment !== undefined ? { comment } : {}),
          ...(ask !== undefined ? { ask } : {}),
        });
      }

      if (links && links.length > 0) {
        for (const link of links) {
          result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/link', {
            callerJamId,
            item,
            link,
          });
        }
      }
      break;
    }

    case 'item comment': {
      const item = requireFlag(values, 'id').trim();
      const text = requireFlag(values, 'text').trim();
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/comment', {
        callerJamId,
        item,
        text,
      });
      break;
    }

    case 'item done': {
      const item = requireFlag(values, 'id').trim();
      const note = values.get('note')?.trim() || undefined;
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/done', {
        callerJamId,
        item,
        ...(note ? { note } : {}),
      });
      break;
    }

    case 'item cancel': {
      const item = requireFlag(values, 'id').trim();
      const reason = requireFlag(values, 'reason').trim();
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/cancel', {
        callerJamId,
        item,
        reason,
      });
      break;
    }

    case 'item link': {
      const item = requireFlag(values, 'id').trim();
      const kind = parseLinkKind(requireFlag(values, 'kind'));
      const ref = requireFlag(values, 'ref').trim();
      const label = values.get('label')?.trim() || undefined;
      const link: BotItemLink = label ? { kind, ref, label } : { kind, ref };
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/item/link', {
        callerJamId,
        item,
        link,
      });
      break;
    }

    case 'item list': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      if (values.has('status')) {
        qs.set('status', normalizeItemStatus(requireFlag(values, 'status'), true));
      }
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'GET',
        `/api/captain/item/list?${qs.toString()}`,
      );
      break;
    }

    case 'item show': {
      const item = requireFlag(values, 'id').trim();
      const qs = new URLSearchParams({ jamId: callerJamId, item });
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'GET',
        `/api/captain/item/show?${qs.toString()}`,
      );
      break;
    }

    case 'memory list': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'GET',
        `/api/captain/memory/list?${qs.toString()}`,
      );
      break;
    }

    case 'memory add': {
      const fact = requireFlag(values, 'fact').trim();
      const source = values.get('source')?.trim() || undefined;
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/memory/add', {
        callerJamId,
        fact,
        ...(source ? { source } : {}),
      });
      break;
    }

    case 'memory forget': {
      const fact = requireFlag(values, 'fact').trim();
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/memory/forget', {
        callerJamId,
        fact,
      });
      break;
    }

    case 'memory tidy': {
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/memory/tidy', {
        callerJamId,
      });
      break;
    }

    case 'automation list': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'GET',
        `/api/captain/automation/list?${qs.toString()}`,
      );
      break;
    }

    case 'automation create': {
      const name = requireFlag(values, 'name').trim();
      const prompt = requireFlag(values, 'prompt').trim();
      const scheduleKind = parseScheduleKind(requireFlag(values, 'kind'));
      const scheduleValue = requireFlag(values, 'schedule').trim();
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'POST',
        '/api/captain/automation/create',
        {
          callerJamId,
          name,
          prompt,
          scheduleKind,
          scheduleValue,
        },
      );
      break;
    }

    case 'automation edit': {
      const id = requireFlag(values, 'id').trim();
      const hasEnable = booleans.has('enable');
      const hasDisable = booleans.has('disable');
      if (hasEnable && hasDisable) {
        throw new CtlError('INVALID_ARGS', 'Specify either --enable or --disable, not both');
      }
      const enabled = hasEnable ? true : hasDisable ? false : undefined;
      const name = values.has('name') ? requireFlag(values, 'name').trim() : undefined;
      const prompt = values.has('prompt') ? requireFlag(values, 'prompt').trim() : undefined;
      const scheduleKind = values.has('kind')
        ? parseScheduleKind(requireFlag(values, 'kind'))
        : undefined;
      const scheduleValue = values.has('schedule')
        ? requireFlag(values, 'schedule').trim()
        : undefined;

      if (
        enabled === undefined &&
        name === undefined &&
        prompt === undefined &&
        scheduleKind === undefined &&
        scheduleValue === undefined
      ) {
        throw new CtlError(
          'INVALID_ARGS',
          'automation edit requires at least one update flag (--enable, --disable, --name, --prompt, --kind, --schedule)',
        );
      }

      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'POST',
        '/api/captain/automation/edit',
        {
          callerJamId,
          id,
          ...(enabled !== undefined ? { enabled } : {}),
          ...(name !== undefined ? { name } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(scheduleKind !== undefined ? { scheduleKind } : {}),
          ...(scheduleValue !== undefined ? { scheduleValue } : {}),
        },
      );
      break;
    }

    case 'automation remove': {
      const id = requireFlag(values, 'id').trim();
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'POST',
        '/api/captain/automation/remove',
        {
          callerJamId,
          id,
        },
      );
      break;
    }

    case 'automation run': {
      const id = requireFlag(values, 'id').trim();
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'POST',
        '/api/captain/automation/run',
        {
          callerJamId,
          id,
        },
      );
      break;
    }

    case 'suggest add': {
      const title = requireFlag(values, 'title').trim();
      const why = requireFlag(values, 'why').trim();
      const ask = requireFlag(values, 'ask').trim();
      const link = values.get('link')?.trim() || undefined;
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/suggest', {
        callerJamId,
        title,
        why,
        ask,
        ...(link ? { link } : {}),
      });
      break;
    }

    case 'roster': {
      const qs = new URLSearchParams({ jamId: callerJamId });
      result = await requestBridge(
        bridgeUrl,
        bridgeToken,
        'GET',
        `/api/captain/roster?${qs.toString()}`,
      );
      break;
    }

    case 'send': {
      const to = requireFlag(values, 'to').trim();
      const type = parseCrossBotType(requireFlag(values, 'type'));
      const subject = requireFlag(values, 'subject').trim();
      const body = values.get('body');
      result = await requestBridge(bridgeUrl, bridgeToken, 'POST', '/api/captain/bot-send', {
        callerJamId,
        to,
        type,
        subject,
        ...(body !== undefined ? { body } : {}),
      });
      break;
    }

    default:
      throw new CtlError('INVALID_ARGS', `Unknown command: ${command}`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

run().catch((err) => {
  const code = err instanceof CtlError ? err.code : 'CTL_ERROR';
  const error = err instanceof Error ? err.message : String(err);
  const detail = err instanceof CtlError ? err.detail : undefined;
  process.stderr.write(
    `${JSON.stringify({ ok: false, code, error, ...(detail !== undefined ? { detail } : {}) })}\n`,
  );
  process.exit(1);
});
