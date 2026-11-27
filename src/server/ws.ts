import http from 'node:http';
import crypto from 'node:crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  FINAL_STATE_VALUES,
  isFinalState,
  toRpcError,
  type AutomationScheduleKind,
  type BotAutomation,
  type BotAutomationRun,
  type BotItem,
  type BotItemAsk,
  type BotItemAskOption,
  type BotItemAskQuestion,
  type BotItemLink,
  type BotItemStatus,
  type BotMemoryView,
  type BotRosterEntry,
  type BotSuggestion,
  type CaptainMeta,
  type ClientFrame,
  type CrossBotMessageType,
  type EventRecord,
  type ExecutionTarget,
  type FinalState,
  type Jam,
  type MemoryTidySummary,
  type PendingAsk,
  type PendingAskKind,
  type ServerFrame,
  type StatePatch,
  type StateSnapshot,
  type WorktreeDiff,
  type WorktreeRecord,
} from '../shared/protocol.js';

export type RuntimeBroadcast = Extract<
  ServerFrame,
  { type: 'event' | 'delta' | 'state_patch' }
>;

export interface BridgeSpawnCrewParams {
  callerJamId: string;
  title: string;
  task: string;
  model?: string;
  workspacePath?: string;
  useWorktree?: boolean;
  executionTarget?: ExecutionTarget;
  remoteProject?: string;
}

export interface BridgeMessageAgentParams {
  callerJamId: string;
  to?: string;
  text: string;
  state?: FinalState;
}

export interface BridgeListCrewParams {
  callerJamId: string;
}

export interface BridgeListCrewResult {
  captain: CaptainMeta | null;
  crew: Array<{
    id: string;
    code: string;
    title: string;
    status: string;
    branch?: string;
    wtPath?: string;
    lastSummary?: string;
  }>;
}

export interface BridgeDriveReadParams {
  callerJamId: string;
  path: string;
  version?: number;
}

export interface BridgeDriveWriteParams {
  callerJamId: string;
  path: string;
  content: string;
  message?: string;
}

export interface BridgeAskUserParams {
  callerJamId: string;
  title?: string;
  prompt: string;
  kind?: PendingAskKind;
  options?: string[];
  envKeys?: string[];
}

export interface BridgeGetDiffParams {
  callerJamId: string;
  targetCodeOrId?: string;
  ignoreWhitespace?: boolean;
}

export interface CaptainRuntimeLike {
  store?: {
    jam(id: string): Jam | undefined;
  };
  handleRpc(method: string, params?: unknown): Promise<unknown>;
  getLatestSeq(): number;
  getSnapshot(opts?: {
    rootJamId?: string;
    eventLimit?: number;
  }): StateSnapshot | Promise<StateSnapshot>;
  getEventsSince(
    sinceSeq: number,
    rootJamId?: string,
  ): EventRecord[] | Promise<EventRecord[]>;
  subscribe(listener: (frame: RuntimeBroadcast) => void): () => void;
  bridgeSpawnCrew?(
    params: BridgeSpawnCrewParams,
  ): Promise<{ jam: Jam; worktree?: WorktreeRecord | null }>;
  bridgeMessageAgent?(
    params: BridgeMessageAgentParams,
  ): Promise<{ deliveredTo: string; threadCompletion?: boolean }>;
  bridgeListCrew?(
    params: BridgeListCrewParams,
  ): BridgeListCrewResult | Promise<BridgeListCrewResult>;
  bridgeDriveRead?(
    params: BridgeDriveReadParams,
  ):
    | { path: string; content: string; version: number }
    | Promise<{ path: string; content: string; version: number }>;
  bridgeDriveWrite?(
    params: BridgeDriveWriteParams,
  ):
    | { path: string; version: number }
    | Promise<{ path: string; version: number }>;
  bridgeAskUser?(
    params: BridgeAskUserParams,
  ): { ask: PendingAsk } | Promise<{ ask: PendingAsk }>;
  bridgeGetDiff?(params: BridgeGetDiffParams): Promise<WorktreeDiff>;
  bridgeItemAdd?(params: {
    callerJamId: string;
    title: string;
    description?: string;
    doneMeans?: string;
    status?: BotItemStatus;
    links?: BotItemLink[];
  }): Promise<BotItem>;
  bridgeItemSet?(params: {
    callerJamId: string;
    item: string;
    title?: string;
    description?: string;
    doneMeans?: string;
    status?: BotItemStatus;
    comment?: string;
    ask?: BotItemAsk | null;
  }): Promise<BotItem>;
  bridgeItemComment?(params: {
    callerJamId: string;
    item: string;
    text: string;
  }): Promise<BotItem>;
  bridgeItemDone?(params: {
    callerJamId: string;
    item: string;
    note?: string;
  }): Promise<BotItem>;
  bridgeItemCancel?(params: {
    callerJamId: string;
    item: string;
    reason: string;
  }): Promise<BotItem>;
  bridgeItemLink?(params: {
    callerJamId: string;
    item: string;
    link: BotItemLink;
  }): Promise<BotItem>;
  bridgeItemList?(params: {
    callerJamId: string;
    status?: BotItemStatus;
  }): Promise<BotItem[]>;
  bridgeItemShow?(params: {
    callerJamId: string;
    item: string;
  }): Promise<BotItem>;
  bridgeMemoryList?(params: { callerJamId: string }): Promise<BotMemoryView>;
  bridgeMemoryAdd?(params: {
    callerJamId: string;
    fact: string;
    source?: string;
  }): Promise<BotMemoryView>;
  bridgeMemoryForget?(params: {
    callerJamId: string;
    fact: string;
  }): Promise<{ memory: BotMemoryView; dropped: number }>;
  bridgeMemoryTidy?(params: {
    callerJamId: string;
  }): Promise<{ memory: BotMemoryView; summary: MemoryTidySummary }>;
  bridgeAutomationList?(params: {
    callerJamId: string;
  }): Promise<BotAutomation[]>;
  bridgeAutomationCreate?(params: {
    callerJamId: string;
    name: string;
    prompt: string;
    scheduleKind: AutomationScheduleKind;
    scheduleValue: string;
  }): Promise<BotAutomation>;
  bridgeAutomationEdit?(params: {
    callerJamId: string;
    id: string;
    enabled?: boolean;
    name?: string;
    prompt?: string;
    scheduleKind?: AutomationScheduleKind;
    scheduleValue?: string;
  }): Promise<BotAutomation>;
  bridgeAutomationRemove?(params: {
    callerJamId: string;
    id: string;
  }): Promise<{ deleted: boolean }>;
  bridgeAutomationRun?(params: {
    callerJamId: string;
    id: string;
  }): Promise<BotAutomationRun>;
  bridgeSuggestAdd?(params: {
    callerJamId: string;
    title: string;
    why: string;
    ask: string;
    link?: string;
  }): Promise<BotSuggestion>;
  bridgeRoster?(params: { callerJamId: string }): Promise<BotRosterEntry[]>;
  bridgeBotSend?(params: {
    callerJamId: string;
    to: string;
    type: CrossBotMessageType;
    subject: string;
    body?: string;
  }): Promise<{ delivered: boolean; toBotId: string }>;
}

const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

class HttpApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'HttpApiError';
  }
}

export interface WsServerOptions {
  runtime: CaptainRuntimeLike;
  serverVersion: string;
  host?: string;
  port?: number;
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  token?: string;
}

interface ClientState {
  ws: WebSocket;
  connectionId: string;
  authenticated: boolean;
  subscribed: boolean;
  isAlive: boolean;
  rootJamId?: string;
  authTimer: NodeJS.Timeout | null;
}

function logErr(msg: string): void {
  process.stderr.write(`[captain-ws] ${msg}\n`);
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class WsServer {
  public readonly token: string;
  public readonly host: string;
  public port = 0;

  private readonly runtime: CaptainRuntimeLike;
  private readonly serverVersion: string;
  private readonly requestedPort: number;
  private readonly authTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly clients = new Set<ClientState>();
  private readonly jamRootCache = new Map<string, string>();

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private unsubscribeRuntime: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(options: WsServerOptions) {
    this.runtime = options.runtime;
    this.serverVersion = options.serverVersion;
    this.host = options.host ?? '127.0.0.1';
    this.requestedPort = options.port ?? 0;
    this.authTimeoutMs = options.authTimeoutMs ?? 5000;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.token = options.token ?? crypto.randomBytes(32).toString('hex');
  }

  async start(): Promise<{ host: string; port: number; token: string }> {
    if (this.httpServer) {
      return { host: this.host, port: this.port, token: this.token };
    }

    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        logErr(`Unhandled HTTP error: ${err instanceof Error ? err.message : String(err)}`);
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            ok: false,
            code: 'INTERNAL_ERROR',
            error: err instanceof Error ? err.message : String(err),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    this.httpServer = httpServer;

    const wss = new WebSocketServer({
      server: httpServer,
      maxPayload: 16 * 1024 * 1024,
    });
    this.wss = wss;

    wss.on('connection', (ws) => {
      this.handleConnection(ws);
    });

    wss.on('error', (err) => {
      logErr(`WebSocketServer error: ${err instanceof Error ? err.message : String(err)}`);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        httpServer.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        httpServer.off('error', onError);
        const addr = httpServer.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to resolve bound HTTP address'));
          return;
        }
        this.port = addr.port;
        resolve();
      };
      httpServer.once('error', onError);
      httpServer.once('listening', onListening);
      httpServer.listen(this.requestedPort, this.host);
    });

    this.unsubscribeRuntime = this.runtime.subscribe((frame) => {
      this.broadcast(frame);
    });

    if (this.heartbeatIntervalMs > 0) {
      this.heartbeatTimer = setInterval(() => {
        this.runHeartbeat();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref();
    }

    logErr(`Listening on http://${this.host}:${this.port} (ws://${this.host}:${this.port})`);
    return { host: this.host, port: this.port, token: this.token };
  }

  private runHeartbeat(): void {
    if (this.closed) return;
    for (const client of [...this.clients]) {
      if (!client.isAlive) {
        if (client.authTimer) {
          clearTimeout(client.authTimer);
          client.authTimer = null;
        }
        this.clients.delete(client);
        try {
          client.ws.terminate();
        } catch {
          // ignore
        }
        continue;
      }
      client.isAlive = false;
      if (client.ws.readyState === WebSocket.OPEN) {
        try {
          client.ws.ping();
        } catch {
          // ignore
        }
      }
    }
  }

  private static readonly CORS_HEADERS: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Cache-Control': 'no-store',
  };

  private sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    if (res.headersSent) return;
    res.writeHead(status, {
      ...WsServer.CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
    });
    res.end(JSON.stringify(payload));
  }

  private authenticateHttpRequest(req: http.IncomingMessage): boolean {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match) return false;
    const provided = match[1].trim();
    if (!provided) return false;
    return safeTokenEqual(provided, this.token);
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const contentLengthHeader = req.headers['content-length'];
    if (typeof contentLengthHeader === 'string' && contentLengthHeader.trim()) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > MAX_HTTP_BODY_BYTES) {
        throw new HttpApiError(
          413,
          'PAYLOAD_TOO_LARGE',
          `Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes limit`,
        );
      }
    }

    const raw = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        totalBytes += buf.length;
        if (totalBytes > MAX_HTTP_BODY_BYTES) {
          fail(
            new HttpApiError(
              413,
              'PAYLOAD_TOO_LARGE',
              `Request body exceeds ${MAX_HTTP_BODY_BYTES} bytes limit`,
            ),
          );
          return;
        }
        chunks.push(buf);
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        if (totalBytes === 0) {
          fail(new HttpApiError(400, 'BAD_REQUEST', 'Request body is required'));
          return;
        }
        resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
      });

      req.on('error', (err) => {
        fail(new HttpApiError(400, 'BAD_REQUEST', err.message || 'Request stream error'));
      });

      req.on('aborted', () => {
        fail(new HttpApiError(400, 'BAD_REQUEST', 'Request aborted'));
      });
    });

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new HttpApiError(400, 'BAD_REQUEST', 'Invalid JSON body');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpApiError(400, 'BAD_REQUEST', 'JSON body must be an object');
    }

    return parsed as Record<string, unknown>;
  }

  private requireNonEmptyString(value: unknown, field: string): string {
    if (typeof value !== 'string' || !value.trim()) {
      throw new HttpApiError(400, 'BAD_REQUEST', `Missing or invalid required field: ${field}`);
    }
    return value.trim();
  }

  private optionalString(value: unknown, field: string): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid field: ${field}`);
    }
    return value;
  }

  private optionalNonEmptyString(value: unknown, field: string): string | undefined {
    const str = this.optionalString(value, field);
    if (str === undefined) return undefined;
    const trimmed = str.trim();
    return trimmed ? trimmed : undefined;
  }

  private requireQueryJamId(url: URL): string {
    return this.requireNonEmptyString(
      url.searchParams.get('jamId') ?? url.searchParams.get('callerJamId'),
      'jamId',
    );
  }

  private normalizeBotItemStatus(value: unknown, field = 'status'): BotItemStatus {
    if (typeof value !== 'string' || !value.trim()) {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}`);
    }
    const raw = value.trim();
    if (raw === 'in-progress') return 'working';
    if (raw === 'needs-you') return 'needs_you';
    if (
      raw === 'planned' ||
      raw === 'working' ||
      raw === 'needs_you' ||
      raw === 'done' ||
      raw === 'canceled'
    ) {
      return raw;
    }
    throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}: ${raw}`);
  }

  private parseBotItemLink(value: unknown, field = 'link'): BotItemLink {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}: expected object`);
    }
    const rec = value as Record<string, unknown>;
    const kind = rec.kind;
    if (
      kind !== 'crew' &&
      kind !== 'worktree' &&
      kind !== 'file' &&
      kind !== 'url' &&
      kind !== 'pr'
    ) {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}.kind: ${String(kind)}`);
    }
    const ref = this.requireNonEmptyString(rec.ref, `${field}.ref`);
    const label = this.optionalNonEmptyString(rec.label, `${field}.label`);
    return label ? { kind, ref, label } : { kind, ref };
  }

  private parseBotItemLinks(value: unknown): BotItemLink[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
      throw new HttpApiError(400, 'BAD_REQUEST', 'Invalid links: expected array');
    }
    return value.map((entry, idx) => this.parseBotItemLink(entry, `links[${idx}]`));
  }

  private parseBotItemAsk(value: unknown): BotItemAsk | null {
    if (value === null) return null;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new HttpApiError(400, 'BAD_REQUEST', 'Invalid ask: expected object or null');
    }
    const rec = value as Record<string, unknown>;
    const context = this.optionalNonEmptyString(rec.context, 'ask.context');
    if (!Array.isArray(rec.questions) || rec.questions.length === 0) {
      throw new HttpApiError(400, 'BAD_REQUEST', 'Invalid ask.questions: expected non-empty array');
    }
    const questions: BotItemAskQuestion[] = rec.questions.map((rawQ, idx) => {
      if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
        throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ask.questions[${idx}]`);
      }
      const qRec = rawQ as Record<string, unknown>;
      const prompt = this.requireNonEmptyString(qRec.prompt, `ask.questions[${idx}].prompt`);
      if (!Array.isArray(qRec.options)) {
        throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ask.questions[${idx}].options`);
      }
      const options: BotItemAskOption[] = qRec.options.map((rawOpt, optIdx) => {
        if (!rawOpt || typeof rawOpt !== 'object' || Array.isArray(rawOpt)) {
          throw new HttpApiError(
            400,
            'BAD_REQUEST',
            `Invalid ask.questions[${idx}].options[${optIdx}]`,
          );
        }
        const optRec = rawOpt as Record<string, unknown>;
        const label = this.requireNonEmptyString(
          optRec.label,
          `ask.questions[${idx}].options[${optIdx}].label`,
        );
        const detail = this.optionalNonEmptyString(
          optRec.detail,
          `ask.questions[${idx}].options[${optIdx}].detail`,
        );
        return detail ? { label, detail } : { label };
      });

      const q: BotItemAskQuestion = { prompt, options };
      if (qRec.recommended !== undefined) {
        if (
          typeof qRec.recommended !== 'number' ||
          !Number.isInteger(qRec.recommended) ||
          qRec.recommended < 0
        ) {
          throw new HttpApiError(
            400,
            'BAD_REQUEST',
            `Invalid ask.questions[${idx}].recommended`,
          );
        }
        q.recommended = qRec.recommended;
      }
      if (qRec.multi !== undefined) {
        if (typeof qRec.multi !== 'boolean') {
          throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ask.questions[${idx}].multi`);
        }
        q.multi = qRec.multi;
      }
      return q;
    });

    return { ...(context ? { context } : {}), questions };
  }

  private parseAutomationScheduleKind(
    value: unknown,
    field = 'scheduleKind',
  ): AutomationScheduleKind {
    if (value !== 'once' && value !== 'interval' && value !== 'cron') {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}: ${String(value)}`);
    }
    return value;
  }

  private parseCrossBotMessageType(value: unknown, field = 'type'): CrossBotMessageType {
    if (value !== 'handoff' && value !== 'question' && value !== 'status') {
      throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ${field}: ${String(value)}`);
    }
    return value;
  }

  private requireBridgeMethod<K extends keyof CaptainRuntimeLike>(
    methodName: K,
    status = 500,
    code = 'NOT_IMPLEMENTED',
  ): NonNullable<CaptainRuntimeLike[K]> {
    const fn = this.runtime[methodName];
    if (typeof fn !== 'function') {
      throw new HttpApiError(status, code, `Runtime does not implement ${String(methodName)}`);
    }
    return fn.bind(this.runtime) as NonNullable<CaptainRuntimeLike[K]>;
  }

  private requireV2BridgeMethod<K extends keyof CaptainRuntimeLike>(
    methodName: K,
  ): NonNullable<CaptainRuntimeLike[K]> {
    return this.requireBridgeMethod(methodName, 501, 'NOT_SUPPORTED');
  }

  private assertCaptainOrSideChat(callerJamId: string, actionLabel: string): void {
    const store = this.runtime.store;
    if (!store) return;
    const jam = store.jam(callerJamId);
    if (!jam) {
      throw new HttpApiError(404, 'NOT_FOUND', `Caller thread not found: ${callerJamId}`);
    }
    if (!jam.isCaptain && !jam.isSideChat) {
      throw new HttpApiError(
        403,
        'FORBIDDEN',
        `Permission denied for ${actionLabel}: only Captain or SideChat threads are allowed.`,
      );
    }
  }

  private handleBridgeError(res: http.ServerResponse, err: unknown): void {
    if (err instanceof HttpApiError) {
      this.sendJson(res, err.status, {
        ok: false,
        code: err.code,
        error: err.message,
        message: err.message,
        ...(err.data !== undefined ? { data: err.data } : {}),
      });
      return;
    }

    const rpcErr = toRpcError(err);
    let status = 500;
    if (rpcErr.code === 'FORBIDDEN') status = 403;
    else if (rpcErr.code === 'NOT_FOUND') status = 404;
    else if (rpcErr.code === 'NOT_SUPPORTED') status = 501;
    else if (
      rpcErr.code === 'INVALID_PARAMS' ||
      rpcErr.code === 'INVALID_REQUEST' ||
      rpcErr.code === 'BAD_REQUEST'
    ) {
      status = 400;
    } else if (rpcErr.code === 'CONFLICT') {
      status = 409;
    }

    this.sendJson(res, status, {
      ok: false,
      code: rpcErr.code,
      error: rpcErr.message,
      message: rpcErr.message,
      ...(rpcErr.data !== undefined ? { data: rpcErr.data } : {}),
    });
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, WsServer.CORS_HEADERS);
      res.end();
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${this.host}:${this.port || 80}`);
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/health') {
      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (pathname.startsWith('/api/captain/')) {
      if (!this.authenticateHttpRequest(req)) {
        this.sendJson(res, 401, {
          ok: false,
          code: 'UNAUTHORIZED',
          error: 'Missing or invalid Bearer token',
          message: 'Missing or invalid Bearer token',
        });
        return;
      }

      try {
        if (method === 'POST' && pathname === '/api/captain/spawn') {
          const body = await this.readJsonBody(req);
          const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
          this.assertCaptainOrSideChat(callerJamId, 'spawn');
          const title = this.requireNonEmptyString(body.title, 'title');
          const task = this.requireNonEmptyString(body.task, 'task');
          const model =
            typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
          const workspacePath =
            typeof body.workspacePath === 'string' && body.workspacePath.trim()
              ? body.workspacePath.trim()
              : typeof body.workspace === 'string' && body.workspace.trim()
                ? body.workspace.trim()
                : undefined;
          const useWorktree =
            typeof body.useWorktree === 'boolean' ? body.useWorktree : undefined;
          let executionTarget: ExecutionTarget | undefined;
          if (body.executionTarget !== undefined) {
            if (body.executionTarget !== 'local' && body.executionTarget !== 'cloud') {
              throw new HttpApiError(
                400,
                'BAD_REQUEST',
                `Invalid executionTarget: ${String(body.executionTarget)}. Expected 'local' or 'cloud'.`,
              );
            }
            executionTarget = body.executionTarget;
          }
          const remoteProject = this.optionalNonEmptyString(body.remoteProject, 'remoteProject');

          const spawnCrew = this.requireBridgeMethod('bridgeSpawnCrew');
          const result = await spawnCrew({
            callerJamId,
            title,
            task,
            model,
            workspacePath,
            useWorktree: executionTarget === 'cloud' ? false : useWorktree,
            ...(executionTarget ? { executionTarget } : {}),
            ...(remoteProject ? { remoteProject } : {}),
          });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && pathname === '/api/captain/message') {
          const body = await this.readJsonBody(req);
          const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
          const text = this.requireNonEmptyString(body.text, 'text');
          const to = typeof body.to === 'string' && body.to.trim() ? body.to.trim() : undefined;
          let state: FinalState | undefined;
          if (body.state !== undefined) {
            const rawState = this.requireNonEmptyString(body.state, 'state');
            if (!isFinalState(rawState)) {
              throw new HttpApiError(
                400,
                'BAD_REQUEST',
                `Invalid state: ${rawState}. Expected one of: ${FINAL_STATE_VALUES.join(', ')}`,
              );
            }
            state = rawState;
          }

          const messageAgent = this.requireBridgeMethod('bridgeMessageAgent');
          const result = await messageAgent({ callerJamId, to, text, state });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/captain/crew') {
          const callerJamId = this.requireNonEmptyString(
            url.searchParams.get('jamId') ?? url.searchParams.get('callerJamId'),
            'jamId',
          );
          const listCrew = this.requireBridgeMethod('bridgeListCrew');
          const result = await listCrew({ callerJamId });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/captain/drive') {
          const callerJamId = this.requireNonEmptyString(
            url.searchParams.get('jamId') ?? url.searchParams.get('callerJamId'),
            'jamId',
          );
          const drivePath = this.requireNonEmptyString(url.searchParams.get('path'), 'path');
          const versionRaw = url.searchParams.get('version');
          let version: number | undefined;
          if (versionRaw !== null && versionRaw.trim() !== '') {
            const parsedVersion = Number(versionRaw);
            if (!Number.isInteger(parsedVersion) || parsedVersion < 0) {
              throw new HttpApiError(400, 'BAD_REQUEST', `Invalid version: ${versionRaw}`);
            }
            version = parsedVersion;
          }
          const driveRead = this.requireBridgeMethod('bridgeDriveRead');
          const result = await driveRead({ callerJamId, path: drivePath, version });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && pathname === '/api/captain/drive') {
          const body = await this.readJsonBody(req);
          const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
          const drivePath = this.requireNonEmptyString(body.path, 'path');
          if (typeof body.content !== 'string') {
            throw new HttpApiError(400, 'BAD_REQUEST', 'Missing or invalid required field: content');
          }
          const message =
            typeof body.message === 'string' && body.message.trim()
              ? body.message.trim()
              : undefined;

          const driveWrite = this.requireBridgeMethod('bridgeDriveWrite');
          const result = await driveWrite({
            callerJamId,
            path: drivePath,
            content: body.content,
            message,
          });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && pathname === '/api/captain/ask') {
          const body = await this.readJsonBody(req);
          const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
          const prompt = this.requireNonEmptyString(body.prompt, 'prompt');
          const title =
            typeof body.title === 'string' && body.title.trim() ? body.title.trim() : undefined;
          let kind: PendingAskKind | undefined;
          if (body.kind !== undefined) {
            if (body.kind !== 'clarify' && body.kind !== 'permission' && body.kind !== 'env') {
              throw new HttpApiError(400, 'BAD_REQUEST', `Invalid ask kind: ${String(body.kind)}`);
            }
            kind = body.kind;
          }
          const options = Array.isArray(body.options)
            ? body.options.map((v) => String(v)).filter((v) => v.length > 0)
            : undefined;
          const envKeys = Array.isArray(body.envKeys)
            ? body.envKeys.map((v) => String(v)).filter((v) => v.length > 0)
            : undefined;

          const askUser = this.requireBridgeMethod('bridgeAskUser');
          const result = await askUser({ callerJamId, title, prompt, kind, options, envKeys });
          this.sendJson(res, 200, result);
          return;
        }

        if (method === 'GET' && pathname === '/api/captain/diff') {
          const callerJamId = this.requireNonEmptyString(
            url.searchParams.get('jamId') ?? url.searchParams.get('callerJamId'),
            'jamId',
          );
          const targetRaw = (
            url.searchParams.get('target') ??
            url.searchParams.get('targetCodeOrId') ??
            ''
          ).trim();
          const iwRaw = (url.searchParams.get('ignoreWhitespace') ?? '').trim().toLowerCase();
          const ignoreWhitespace = iwRaw === '1' || iwRaw === 'true';

          const getDiff = this.requireBridgeMethod('bridgeGetDiff');
          const result = await getDiff({
            callerJamId,
            ...(targetRaw ? { targetCodeOrId: targetRaw } : {}),
            ignoreWhitespace,
          });
          this.sendJson(res, 200, result);
          return;
        }

        if (await this.handleV2BridgeRoute(method, pathname, url, req, res)) {
          return;
        }

        this.sendJson(res, 404, {
          ok: false,
          code: 'NOT_FOUND',
          error: 'not_found',
          message: `Route not found: ${method} ${pathname}`,
        });
        return;
      } catch (err) {
        this.handleBridgeError(res, err);
        return;
      }
    }

    this.sendJson(res, 404, {
      ok: false,
      code: 'NOT_FOUND',
      error: 'not_found',
      message: `Route not found: ${method} ${pathname}`,
    });
  }

  private async handleV2BridgeRoute(
    method: string,
    pathname: string,
    url: URL,
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<boolean> {
    if (method === 'POST' && pathname === '/api/captain/item/add') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const title = this.requireNonEmptyString(body.title, 'title');
      const description = this.optionalString(body.description, 'description');
      const doneMeans = this.optionalString(body.doneMeans, 'doneMeans');
      const status =
        body.status !== undefined ? this.normalizeBotItemStatus(body.status) : undefined;
      const links = this.parseBotItemLinks(body.links);

      const itemAdd = this.requireV2BridgeMethod('bridgeItemAdd');
      const result = await itemAdd({
        callerJamId,
        title,
        ...(description !== undefined ? { description } : {}),
        ...(doneMeans !== undefined ? { doneMeans } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(links !== undefined ? { links } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/item/set') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const item = this.requireNonEmptyString(body.item ?? body.id, 'item');
      const title =
        body.title !== undefined ? this.requireNonEmptyString(body.title, 'title') : undefined;
      const description = this.optionalString(body.description, 'description');
      const doneMeans = this.optionalString(body.doneMeans, 'doneMeans');
      const status =
        body.status !== undefined ? this.normalizeBotItemStatus(body.status) : undefined;
      const comment = this.optionalNonEmptyString(body.comment, 'comment');
      const ask = body.ask !== undefined ? this.parseBotItemAsk(body.ask) : undefined;

      const itemSet = this.requireV2BridgeMethod('bridgeItemSet');
      const result = await itemSet({
        callerJamId,
        item,
        ...(title !== undefined ? { title } : {}),
        ...(description !== undefined ? { description } : {}),
        ...(doneMeans !== undefined ? { doneMeans } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(comment !== undefined ? { comment } : {}),
        ...(ask !== undefined ? { ask } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/item/comment') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const item = this.requireNonEmptyString(body.item ?? body.id, 'item');
      const text = this.requireNonEmptyString(body.text, 'text');

      const itemComment = this.requireV2BridgeMethod('bridgeItemComment');
      const result = await itemComment({ callerJamId, item, text });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/item/done') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      this.assertCaptainOrSideChat(callerJamId, 'item/done');
      const item = this.requireNonEmptyString(body.item ?? body.id, 'item');
      const note = this.optionalNonEmptyString(body.note, 'note');

      const itemDone = this.requireV2BridgeMethod('bridgeItemDone');
      const result = await itemDone({
        callerJamId,
        item,
        ...(note !== undefined ? { note } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/item/cancel') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      this.assertCaptainOrSideChat(callerJamId, 'item/cancel');
      const item = this.requireNonEmptyString(body.item ?? body.id, 'item');
      const reason = this.requireNonEmptyString(body.reason, 'reason');

      const itemCancel = this.requireV2BridgeMethod('bridgeItemCancel');
      const result = await itemCancel({ callerJamId, item, reason });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/item/link') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const item = this.requireNonEmptyString(body.item ?? body.id, 'item');
      const link = this.parseBotItemLink(body.link, 'link');

      const itemLink = this.requireV2BridgeMethod('bridgeItemLink');
      const result = await itemLink({ callerJamId, item, link });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/captain/item/list') {
      const callerJamId = this.requireQueryJamId(url);
      const rawStatus = url.searchParams.get('status');
      const status =
        rawStatus !== null && rawStatus.trim() !== ''
          ? this.normalizeBotItemStatus(rawStatus)
          : undefined;

      const itemList = this.requireV2BridgeMethod('bridgeItemList');
      const result = await itemList({
        callerJamId,
        ...(status !== undefined ? { status } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/captain/item/show') {
      const callerJamId = this.requireQueryJamId(url);
      const item = this.requireNonEmptyString(
        url.searchParams.get('item') ?? url.searchParams.get('id'),
        'item',
      );

      const itemShow = this.requireV2BridgeMethod('bridgeItemShow');
      const result = await itemShow({ callerJamId, item });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/captain/memory/list') {
      const callerJamId = this.requireQueryJamId(url);
      const memoryList = this.requireV2BridgeMethod('bridgeMemoryList');
      const result = await memoryList({ callerJamId });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/memory/add') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const fact = this.requireNonEmptyString(body.fact, 'fact');
      const source = this.optionalNonEmptyString(body.source, 'source');

      const memoryAdd = this.requireV2BridgeMethod('bridgeMemoryAdd');
      const result = await memoryAdd({
        callerJamId,
        fact,
        ...(source !== undefined ? { source } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/memory/forget') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      this.assertCaptainOrSideChat(callerJamId, 'memory/forget');
      const fact = this.requireNonEmptyString(body.fact, 'fact');

      const memoryForget = this.requireV2BridgeMethod('bridgeMemoryForget');
      const result = await memoryForget({ callerJamId, fact });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/memory/tidy') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');

      const memoryTidy = this.requireV2BridgeMethod('bridgeMemoryTidy');
      const result = await memoryTidy({ callerJamId });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/captain/automation/list') {
      const callerJamId = this.requireQueryJamId(url);
      const automationList = this.requireV2BridgeMethod('bridgeAutomationList');
      const result = await automationList({ callerJamId });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/automation/create') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const name = this.requireNonEmptyString(body.name, 'name');
      const prompt = this.requireNonEmptyString(body.prompt, 'prompt');
      const scheduleKind = this.parseAutomationScheduleKind(body.scheduleKind);
      const scheduleValue = this.requireNonEmptyString(body.scheduleValue, 'scheduleValue');

      const automationCreate = this.requireV2BridgeMethod('bridgeAutomationCreate');
      const result = await automationCreate({
        callerJamId,
        name,
        prompt,
        scheduleKind,
        scheduleValue,
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/automation/edit') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const id = this.requireNonEmptyString(body.id, 'id');
      let enabled: boolean | undefined;
      if (body.enabled !== undefined) {
        if (typeof body.enabled !== 'boolean') {
          throw new HttpApiError(400, 'BAD_REQUEST', 'Invalid field: enabled');
        }
        enabled = body.enabled;
      }
      const name =
        body.name !== undefined ? this.requireNonEmptyString(body.name, 'name') : undefined;
      const prompt =
        body.prompt !== undefined ? this.requireNonEmptyString(body.prompt, 'prompt') : undefined;
      const scheduleKind =
        body.scheduleKind !== undefined
          ? this.parseAutomationScheduleKind(body.scheduleKind)
          : undefined;
      const scheduleValue =
        body.scheduleValue !== undefined
          ? this.requireNonEmptyString(body.scheduleValue, 'scheduleValue')
          : undefined;

      const automationEdit = this.requireV2BridgeMethod('bridgeAutomationEdit');
      const result = await automationEdit({
        callerJamId,
        id,
        ...(enabled !== undefined ? { enabled } : {}),
        ...(name !== undefined ? { name } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(scheduleKind !== undefined ? { scheduleKind } : {}),
        ...(scheduleValue !== undefined ? { scheduleValue } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/automation/remove') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      this.assertCaptainOrSideChat(callerJamId, 'automation/remove');
      const id = this.requireNonEmptyString(body.id, 'id');

      const automationRemove = this.requireV2BridgeMethod('bridgeAutomationRemove');
      const result = await automationRemove({ callerJamId, id });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/automation/run') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const id = this.requireNonEmptyString(body.id, 'id');

      const automationRun = this.requireV2BridgeMethod('bridgeAutomationRun');
      const result = await automationRun({ callerJamId, id });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/suggest') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      const title = this.requireNonEmptyString(body.title, 'title');
      const why = this.requireNonEmptyString(body.why, 'why');
      const ask = this.requireNonEmptyString(body.ask, 'ask');
      const link = this.optionalNonEmptyString(body.link, 'link');

      const suggestAdd = this.requireV2BridgeMethod('bridgeSuggestAdd');
      const result = await suggestAdd({
        callerJamId,
        title,
        why,
        ask,
        ...(link !== undefined ? { link } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && pathname === '/api/captain/roster') {
      const callerJamId = this.requireQueryJamId(url);
      const roster = this.requireV2BridgeMethod('bridgeRoster');
      const result = await roster({ callerJamId });
      this.sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/captain/bot-send') {
      const body = await this.readJsonBody(req);
      const callerJamId = this.requireNonEmptyString(body.callerJamId, 'callerJamId');
      this.assertCaptainOrSideChat(callerJamId, 'bot-send');
      const to = this.requireNonEmptyString(body.to, 'to');
      const type = this.parseCrossBotMessageType(body.type);
      const subject = this.requireNonEmptyString(body.subject, 'subject');
      const bodyText = this.optionalString(body.body, 'body');

      const botSend = this.requireV2BridgeMethod('bridgeBotSend');
      const result = await botSend({
        callerJamId,
        to,
        type,
        subject,
        ...(bodyText !== undefined ? { body: bodyText } : {}),
      });
      this.sendJson(res, 200, result);
      return true;
    }

    return false;
  }

  private handleConnection(ws: WebSocket): void {
    if (this.closed) {
      ws.close(1001, 'server_shutdown');
      return;
    }

    const state: ClientState = {
      ws,
      connectionId: crypto.randomUUID(),
      authenticated: false,
      subscribed: false,
      isAlive: true,
      authTimer: null,
    };
    this.clients.add(state);

    state.authTimer = setTimeout(() => {
      if (!state.authenticated) {
        this.rejectUnauthorized(state, 'Authentication timeout');
      }
    }, this.authTimeoutMs);
    state.authTimer.unref();

    ws.on('pong', () => {
      state.isAlive = true;
    });

    ws.on('message', (data) => {
      state.isAlive = true;
      void this.handleMessage(state, data).catch((err) => {
        logErr(`Unhandled message error: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    ws.on('close', () => {
      if (state.authTimer) {
        clearTimeout(state.authTimer);
        state.authTimer = null;
      }
      this.clients.delete(state);
    });

    ws.on('error', (err) => {
      logErr(`Client socket error (${state.connectionId}): ${err.message}`);
    });
  }

  private rejectUnauthorized(state: ClientState, message: string): void {
    if (state.authTimer) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
    this.sendFrame(state.ws, {
      type: 'auth_error',
      error: { code: 'UNAUTHORIZED', message },
    });
    try {
      state.ws.close(4001, 'unauthorized');
    } catch {
      // ignore close errors on half-closed socket
    }
  }

  private async handleMessage(state: ClientState, data: RawData): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToString(data));
    } catch {
      if (!state.authenticated) {
        this.rejectUnauthorized(state, 'Malformed auth frame');
      }
      return;
    }

    if (!parsed || typeof parsed !== 'object') {
      if (!state.authenticated) {
        this.rejectUnauthorized(state, 'Invalid auth frame');
      }
      return;
    }

    const frame = parsed as Partial<ClientFrame> & Record<string, unknown>;

    if (!state.authenticated) {
      if (frame.type !== 'auth' || typeof frame.token !== 'string') {
        this.rejectUnauthorized(state, 'First frame must be auth');
        return;
      }
      if (!safeTokenEqual(frame.token, this.token)) {
        this.rejectUnauthorized(state, 'Invalid token');
        return;
      }

      if (state.authTimer) {
        clearTimeout(state.authTimer);
        state.authTimer = null;
      }
      state.authenticated = true;

      this.sendFrame(state.ws, {
        type: 'auth_ok',
        serverVersion: this.serverVersion,
        latestSeq: this.runtime.getLatestSeq(),
        connectionId: state.connectionId,
      });
      return;
    }

    if (frame.type === 'subscribe') {
      const sinceSeq =
        typeof frame.sinceSeq === 'number' && Number.isFinite(frame.sinceSeq)
          ? frame.sinceSeq
          : 0;
      const rootJamId =
        typeof frame.rootJamId === 'string' && frame.rootJamId.length > 0
          ? frame.rootJamId
          : undefined;
      state.rootJamId = rootJamId;
      state.subscribed = false;

      const latestSeq = this.runtime.getLatestSeq();

      if (sinceSeq <= 0 || sinceSeq > latestSeq) {
        const snapshot = await this.runtime.getSnapshot({ rootJamId });
        this.sendFrame(state.ws, { type: 'snapshot', snapshot });
      } else {
        const [events, snapshot] = await Promise.all([
          this.runtime.getEventsSince(sinceSeq, rootJamId),
          this.runtime.getSnapshot({ rootJamId }),
        ]);
        for (const ev of events) {
          this.sendFrame(state.ws, { type: 'event', seq: ev.seq, payload: ev });
        }
        this.sendFrame(state.ws, { type: 'snapshot', snapshot });
      }

      if (state.ws.readyState === WebSocket.OPEN && this.clients.has(state)) {
        state.subscribed = true;
      }
      return;
    }

    if (frame.type === 'rpc') {
      const id = typeof frame.id === 'string' ? frame.id : '';
      const method = typeof frame.method === 'string' ? frame.method : '';
      if (!id || !method) {
        if (id) {
          this.sendFrame(state.ws, {
            type: 'rpc_result',
            id,
            error: { code: 'INVALID_REQUEST', message: 'Missing rpc method or id' },
          });
        }
        return;
      }

      try {
        const result = await this.runtime.handleRpc(method, frame.params);
        this.sendFrame(state.ws, {
          type: 'rpc_result',
          id,
          result,
        });
      } catch (err) {
        this.sendFrame(state.ws, {
          type: 'rpc_result',
          id,
          error: toRpcError(err),
        });
      }
    }
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(frame));
    } catch (err) {
      logErr(`Failed to send frame: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private resolveJamRoot(jamId: string): string | undefined {
    const jam = this.runtime.store?.jam(jamId);
    if (jam) {
      const rootId = jam.rootJamId || jam.id;
      this.jamRootCache.set(jamId, rootId);
      return rootId;
    }
    return this.jamRootCache.get(jamId);
  }

  private matchesRootScope(jamId: string, rootJamId: string): boolean {
    if (jamId === rootJamId) return true;
    const resolved = this.resolveJamRoot(jamId);
    if (resolved !== undefined) {
      return resolved === rootJamId;
    }
    return !this.runtime.store;
  }

  private filterStatePatchForRoot(patch: StatePatch, rootJamId: string): StatePatch | null {
    const filtered: StatePatch = {};
    let hasContent = false;

    const assignArray = <K extends keyof StatePatch>(
      key: K,
      list: StatePatch[K] | undefined,
      pred?: (item: NonNullable<StatePatch[K]> extends Array<infer U> ? U : never) => boolean,
    ) => {
      if (!Array.isArray(list)) return;
      const next = pred ? (list as unknown[]).filter(pred as (x: unknown) => boolean) : list;
      if (next.length > 0) {
        (filtered as Record<string, unknown>)[key] = next;
        hasContent = true;
      }
    };

    if (Array.isArray(patch.jams)) {
      for (const j of patch.jams) {
        this.jamRootCache.set(j.id, j.rootJamId || j.id);
      }
      assignArray('jams', patch.jams, (j) => j.rootJamId === rootJamId || j.id === rootJamId);
    }
    assignArray('removedJamIds', patch.removedJamIds, (id) => this.matchesRootScope(id, rootJamId));
    assignArray('captains', patch.captains, (c) => this.matchesRootScope(c.jamId, rootJamId));
    assignArray('removedCaptainIds', patch.removedCaptainIds, (id) => this.matchesRootScope(id, rootJamId));
    assignArray('cards', patch.cards, (c) => c.rootJamId === rootJamId || c.jamId === rootJamId);
    assignArray(
      'asks',
      patch.asks,
      (a) => a.rootJamId === rootJamId || this.matchesRootScope(a.jamId, rootJamId),
    );
    assignArray('worktrees', patch.worktrees, (w) => this.matchesRootScope(w.jamId, rootJamId));
    assignArray('ledgers', patch.ledgers, (l) => this.matchesRootScope(l.jamId, rootJamId));
    assignArray('items', patch.items, (it) => this.matchesRootScope(it.botId, rootJamId));
    assignArray('removedItemIds', patch.removedItemIds);
    assignArray('automations', patch.automations, (a) => this.matchesRootScope(a.botId, rootJamId));
    assignArray('removedAutomationIds', patch.removedAutomationIds);
    assignArray('automationRuns', patch.automationRuns, (r) => this.matchesRootScope(r.botId, rootJamId));
    assignArray('suggestions', patch.suggestions, (s) => this.matchesRootScope(s.botId, rootJamId));
    assignArray('memoryViews', patch.memoryViews, (m) => this.matchesRootScope(m.botId, rootJamId));
    assignArray('groups', patch.groups);
    assignArray('removedGroupIds', patch.removedGroupIds);
    assignArray('groupMessages', patch.groupMessages);

    if (patch.settings !== undefined) {
      filtered.settings = patch.settings;
      hasContent = true;
    }
    if (patch.runtimeStatus !== undefined) {
      filtered.runtimeStatus = patch.runtimeStatus;
      hasContent = true;
    }
    if (patch.recentWorkspaces !== undefined) {
      filtered.recentWorkspaces = patch.recentWorkspaces;
      hasContent = true;
    }

    return hasContent ? filtered : null;
  }

  private filterBroadcastForRoot(frame: RuntimeBroadcast, rootJamId: string): RuntimeBroadcast | null {
    if (frame.type === 'event') {
      return this.matchesRootScope(frame.payload.jamId, rootJamId) ? frame : null;
    }
    if (frame.type === 'delta') {
      return this.matchesRootScope(frame.jamId, rootJamId) ? frame : null;
    }
    if (frame.type === 'state_patch') {
      const filteredPatch = this.filterStatePatchForRoot(frame.patch, rootJamId);
      return filteredPatch ? { type: 'state_patch', patch: filteredPatch } : null;
    }
    return frame;
  }

  private broadcast(frame: RuntimeBroadcast): void {
    if (this.closed) return;
    let payload: string | null = null;
    for (const client of this.clients) {
      if (!client.authenticated || !client.subscribed) continue;
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      try {
        if (client.rootJamId) {
          const scoped = this.filterBroadcastForRoot(frame, client.rootJamId);
          if (!scoped) continue;
          client.ws.send(JSON.stringify(scoped));
          continue;
        }
        if (payload === null) {
          payload = JSON.stringify(frame);
        }
        client.ws.send(payload);
      } catch (err) {
        logErr(`Broadcast error (${client.connectionId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    if (this.unsubscribeRuntime) {
      try {
        this.unsubscribeRuntime();
      } catch {
        // ignore
      }
      this.unsubscribeRuntime = null;
    }

    for (const client of this.clients) {
      if (client.authTimer) {
        clearTimeout(client.authTimer);
        client.authTimer = null;
      }
      try {
        if (
          client.ws.readyState === WebSocket.OPEN ||
          client.ws.readyState === WebSocket.CONNECTING
        ) {
          client.ws.close(1001, 'server_shutdown');
          setTimeout(() => {
            if (client.ws.readyState !== WebSocket.CLOSED) {
              client.ws.terminate();
            }
          }, 300).unref();
        }
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
      this.wss = null;
    }

    if (this.httpServer) {
      await new Promise<void>((resolve) => {
        this.httpServer!.close(() => resolve());
      });
      this.httpServer = null;
    }
  }
}
