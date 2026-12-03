import { CaptainNative, NoiseSession } from "captain-mobile-native";
import { connect, type WebSocketConnection } from "websocket";
import type {
  DeltaStepPayload,
  EventRecord,
  RemoteStatus,
  StatePatch,
  StateSnapshot,
} from "../types/protocol";

export interface ParsedPairingInfo {
  version: number;
  relayUrl: string;
  hostId: string;
  hostNoisePubB64: string;
  pairId: string;
  pairPskB64: string;
  expiresUnix: number;
  hostName: string;
}

export interface PairedHostRecord {
  hostId: string;
  hostName: string;
  relayUrl: string;
  hostNoisePubB64: string;
  deviceId: string;
  deviceName: string;
  pairedAt: string;
  lastConnectedAt: string;
}

export type RemoteConnectionState =
  | "disconnected"
  | "connecting"
  | "handshaking"
  | "connected"
  | "host_offline"
  | "revoked"
  | "error";

export interface PairApprovalInfo {
  sas: string;
  hostId: string;
  hostName: string;
}

export interface PairDesktopOptions {
  pairUri: string;
  deviceName: string;
  platform: string;
  pushToken?: string;
  signal?: AbortSignal;
  onAwaitingApproval?: (info: PairApprovalInfo) => void;
}

export interface DeltaEventPayload {
  jamId: string;
  runId?: string;
  stream: "text" | "thinking" | "tool" | string;
  text: string;
  seq?: number;
  step?: DeltaStepPayload;
}

export function parsePairingUri(raw: string): ParsedPairingInfo {
  const rawJson = CaptainNative.parsePairingUri(raw);
  return JSON.parse(rawJson) as ParsedPairingInfo;
}

function buildRelayClientUrl(relayUrl: string, hostId: string, mode: "pair" | "connect"): string {
  const sep = relayUrl.includes("?") ? "&" : "?";
  return `${relayUrl}${sep}v=1&role=client&hostId=${encodeURIComponent(hostId)}&mode=${mode}`;
}

async function readNextBinary(ws: WebSocketConnection): Promise<Uint8Array> {
  while (true) {
    const msg = await ws.read();
    if (msg === null) {
      const code = ws.closeCode;
      const reason = ws.closeReason || "";
      if (code === 4403) {
        throw new RelayCloseError(4403, "此设备的绑定已被电脑端吊销");
      }
      if (code === 4404) {
        throw new RelayCloseError(4404, "电脑未在线或正在休眠");
      }
      if (code === 4401) {
        throw new RelayCloseError(4401, "配对或连接认证被拒绝");
      }
      throw new RelayCloseError(
        code ?? 1006,
        reason ? `连接已关闭 (${code ?? 1006}): ${reason}` : `连接已关闭 (${code ?? 1006})`,
      );
    }
    if (msg instanceof Uint8Array) {
      return msg;
    }
  }
}

export class RelayCloseError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "RelayCloseError";
    this.code = code;
  }
}

/**
 * 执行一次完整的扫码绑定握手（Noise_XXpsk0 + 6 位 SAS 确认等待 + 审批结果接收）。
 */
export async function pairWithDesktop(opts: PairDesktopOptions): Promise<PairedHostRecord> {
  const parsed = parsePairingUri(opts.pairUri);
  const session = await CaptainNative.createPairSession(
    opts.pairUri,
    opts.deviceName,
    opts.platform,
    opts.pushToken ?? null,
  );
  let ws: WebSocketConnection | null = null;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    if (ws) {
      void ws.close(1000, "pair_canceled").catch(() => {});
    }
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const wsUrl = buildRelayClientUrl(parsed.relayUrl, parsed.hostId, "pair");
    ws = await connect(wsUrl);
    if (aborted) {
      throw new Error("配对已取消");
    }

    const m1 = session.takeInitialHandshake();
    await ws.write(m1);

    const m2 = await readNextBinary(ws);
    const stepJson = session.advanceHandshake(m2);
    const step = JSON.parse(stepJson) as {
      finished: boolean;
      sas?: string;
      hostMeta?: { hostId?: string; hostName?: string };
    };
    const m3 = session.takePendingOutbound();
    if (!m3) {
      throw new Error("XXpsk0 握手未生成客户端认证载荷");
    }
    await ws.write(m3);

    let sasShown = step.sas ?? "";
    if (sasShown) {
      opts.onAwaitingApproval?.({
        sas: sasShown,
        hostId: step.hostMeta?.hostId || parsed.hostId,
        hostName: step.hostMeta?.hostName || parsed.hostName,
      });
    }

    while (true) {
      const pkt = await readNextBinary(ws);
      const text = session.decryptChunkText(pkt);
      if (text === null) {
        continue;
      }
      const frame = JSON.parse(text) as {
        type: string;
        status?: string;
        sas?: string;
        reason?: string;
        deviceId?: string;
        deviceName?: string;
        hostId?: string;
        hostName?: string;
        hostNoisePubB64?: string;
      };
      if (frame.type === "pair_status" && frame.status === "awaiting_approval") {
        sasShown = frame.sas || sasShown;
        opts.onAwaitingApproval?.({
          sas: sasShown,
          hostId: frame.hostId || parsed.hostId,
          hostName: frame.hostName || parsed.hostName,
        });
      } else if (frame.type === "pair_approved") {
        return {
          hostId: frame.hostId || parsed.hostId,
          hostName: frame.hostName || parsed.hostName,
          relayUrl: parsed.relayUrl,
          hostNoisePubB64: frame.hostNoisePubB64 || parsed.hostNoisePubB64,
          deviceId: frame.deviceId || "",
          deviceName: frame.deviceName || opts.deviceName,
          pairedAt: "",
          lastConnectedAt: "",
        };
      } else if (frame.type === "pair_rejected") {
        throw new Error(
          frame.reason === "pairing_expired"
            ? "配对二维码已过期，请在电脑端重新生成"
            : frame.reason === "rejected_by_host"
              ? "电脑端已拒绝此次绑定请求"
              : `绑定请求未通过: ${frame.reason || "rejected"}`,
        );
      }
    }
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    if (ws) {
      await ws.close(1000, "done").catch(() => {});
    }
    try {
      session.dispose();
    } catch {
      // ignore double dispose
    }
  }
}

export interface RelaySessionHandlers {
  onStateChange: (state: RemoteConnectionState, detail?: string) => void;
  onRttMs: (rttMs: number) => void;
  onSnapshot: (snapshot: StateSnapshot) => void;
  onPatch: (patch: StatePatch, latestSeq?: number) => void;
  onEvent: (event: EventRecord) => void;
  onDelta?: (delta: DeltaEventPayload) => void;
  onResyncRequired?: () => void;
  onRemoteState?: (remote: RemoteStatus) => void;
  getPushToken?: () => string | null;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 已绑定主机的持久 E2EE 会话控制器（Noise_IK + 心跳 + 增量订阅 + RPC 复用 + 自动重连）。
 */
export class RelaySessionClient {
  private readonly host: PairedHostRecord;
  private readonly platformName: string;
  private readonly handlers: RelaySessionHandlers;
  private ws: WebSocketConnection | null = null;
  private noise: NoiseSession | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectResolve: (() => void) | null = null;
  private stopped = false;
  private backoffMs = 1000;
  private lastSeq = 0;
  private rpcCounter = 0;
  private pendingRpcs = new Map<string, PendingRpc>();

  constructor(host: PairedHostRecord, platformName: string, handlers: RelaySessionHandlers) {
    this.host = host;
    this.platformName = platformName;
    this.handlers = handlers;
  }

  start(): void {
    this.stopped = false;
    this.backoffMs = 1000;
    void this.runConnectionLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.rejectAllRpcs(new Error("会话已主动断开"));
    await this.teardownSocket();
    this.handlers.onStateChange("disconnected");
  }

  updateLastSeq(seq: number): void {
    if (seq > this.lastSeq) {
      this.lastSeq = seq;
    }
  }

  async callRpc<T = unknown>(method: string, params?: unknown, timeoutMs = 20000): Promise<T> {
    const id = `m_${++this.rpcCounter}_${Date.now()}`;
    const payload = JSON.stringify({
      type: "rpc",
      id,
      method,
      params: params ?? {},
    });

    await this.sendEncryptedText(payload);

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        reject(new Error(`RPC ${method} 超时`));
      }, timeoutMs);
      this.pendingRpcs.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
    });
  }

  async sendEncryptedText(text: string): Promise<void> {
    if (!this.ws || !this.noise || !this.noise.isReady) {
      throw new Error("加密连接尚未就绪");
    }
    const chunks = this.noise.encryptText(text);
    for (const chunk of chunks) {
      await this.ws.write(chunk);
    }
  }

  private async runConnectionLoop(): Promise<void> {
    while (!this.stopped) {
      let retryDelayMs = this.backoffMs;
      let shouldStop = false;

      try {
        await this.connectOnce();
        this.backoffMs = 1000;
        retryDelayMs = 1500;
      } catch (err) {
        if (this.stopped) {
          break;
        }
        if (err instanceof RelayCloseError && err.code === 4403) {
          this.handlers.onStateChange("revoked", err.message);
          shouldStop = true;
        } else if (err instanceof RelayCloseError && err.code === 4404) {
          this.handlers.onStateChange("host_offline", err.message);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          this.handlers.onStateChange("error", msg);
        }
      } finally {
        this.clearHeartbeat();
        this.rejectAllRpcs(new Error("远程连接已中断"));
        await this.teardownSocket();
      }

      if (shouldStop || this.stopped) {
        this.stopped = true;
        break;
      }

      await new Promise<void>((resolve) => {
        this.reconnectResolve = resolve;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.reconnectResolve = null;
          resolve();
        }, retryDelayMs);
      });
      this.backoffMs = Math.min(this.backoffMs * 2, 15000);
    }
  }

  /**
   * 手机从后台切回前台、系统休眠唤醒或网络恢复在线时立即触发重连/心跳探活。
   */
  reconnectNow(): void {
    if (this.stopped) return;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.backoffMs = 1000;
      const resolve = this.reconnectResolve;
      this.reconnectResolve = null;
      resolve?.();
      return;
    }
    if (this.ws && this.noise?.isReady) {
      void this.sendEncryptedText(JSON.stringify({ type: "ping", ts: Date.now() })).catch(() => {});
    }
  }

  private async connectOnce(): Promise<void> {
    this.handlers.onStateChange("connecting");
    const session = await CaptainNative.createConnectSession(
      this.host.hostId,
      this.host.hostNoisePubB64,
      this.host.deviceName,
      this.platformName,
      this.handlers.getPushToken?.() ?? null,
    );
    this.noise = session;

    const wsUrl = buildRelayClientUrl(this.host.relayUrl, this.host.hostId, "connect");
    const ws = await connect(wsUrl);
    this.ws = ws;

    this.handlers.onStateChange("handshaking");
    const ikM1 = session.takeInitialHandshake();
    await ws.write(ikM1);

    const ikM2 = await readNextBinary(ws);
    session.advanceHandshake(ikM2);

    const authRaw = await this.readDecryptedText(ws, session);
    const authFrame = JSON.parse(authRaw) as {
      type: string;
      latestSeq?: number;
    };
    if (authFrame.type !== "auth_ok") {
      throw new Error(`预期 auth_ok，实际收到 ${authFrame.type}`);
    }

    this.backoffMs = 1000;
    this.handlers.onStateChange("connected");
    this.startHeartbeat();

    const subPayload =
      this.lastSeq > 0
        ? { type: "subscribe", sinceSeq: this.lastSeq, incremental: true }
        : { type: "subscribe", sinceSeq: 0, omitEvents: true };
    await this.sendEncryptedText(JSON.stringify(subPayload));

    while (!this.stopped) {
      const text = await this.readDecryptedText(ws, session);
      this.dispatchFrame(text);
    }
  }

  private async readDecryptedText(ws: WebSocketConnection, session: NoiseSession): Promise<string> {
    while (true) {
      const pkt = await readNextBinary(ws);
      const out = session.decryptChunkText(pkt);
      if (out !== null) {
        return out;
      }
    }
  }

  private dispatchFrame(rawText: string): void {
    const frame = JSON.parse(rawText) as {
      type: string;
      id?: string;
      result?: unknown;
      error?: { code?: string; message?: string };
      ts?: number;
      seq?: number;
      latestSeq?: number;
      snapshot?: StateSnapshot;
      patch?: StatePatch;
      payload?: EventRecord;
      event?: EventRecord;
      remote?: RemoteStatus;
      jamId?: string;
      runId?: string;
      stream?: string;
      text?: string;
      step?: DeltaStepPayload;
    };

    switch (frame.type) {
      case "pong":
        if (typeof frame.ts === "number") {
          this.handlers.onRttMs(Math.max(0, Date.now() - frame.ts));
        }
        break;
      case "snapshot":
        if (frame.snapshot) {
          this.updateLastSeq(frame.snapshot.latestSeq ?? 0);
          this.handlers.onSnapshot(frame.snapshot);
        }
        break;
      case "state_patch":
        if (typeof frame.latestSeq === "number") {
          this.updateLastSeq(frame.latestSeq);
        }
        if (frame.patch) {
          this.handlers.onPatch(frame.patch, frame.latestSeq);
        }
        break;
      case "event": {
        const record = frame.payload ?? frame.event;
        if (record) {
          const seq = record.seq ?? frame.seq ?? 0;
          this.updateLastSeq(seq);
          this.handlers.onEvent({ ...record, seq });
        }
        break;
      }
      case "delta":
        if (frame.jamId) {
          this.handlers.onDelta?.({
            jamId: frame.jamId,
            runId: frame.runId,
            stream: frame.stream ?? "text",
            text: frame.text ?? "",
            seq: frame.seq,
            step: frame.step,
          });
        }
        break;
      case "resync_required":
        this.handlers.onResyncRequired?.();
        break;
      case "remote_state":
        if (frame.remote) {
          this.handlers.onRemoteState?.(frame.remote);
        }
        break;
      case "rpc_result":
        if (frame.id) {
          const pending = this.pendingRpcs.get(frame.id);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingRpcs.delete(frame.id);
            if (frame.error) {
              pending.reject(new Error(frame.error.message || frame.error.code || "RPC 调用失败"));
            } else {
              pending.resolve(frame.result);
            }
          }
        }
        break;
      default:
        break;
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeat();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.noise?.isReady) {
        void this.sendEncryptedText(JSON.stringify({ type: "ping", ts: Date.now() })).catch(() => {});
      }
    }, 20000);
  }

  private clearHeartbeat(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const resolve = this.reconnectResolve;
    this.reconnectResolve = null;
    resolve?.();
  }

  private async teardownSocket(): Promise<void> {
    const ws = this.ws;
    this.ws = null;
    const noise = this.noise;
    this.noise = null;
    if (ws) {
      await ws.close(1000, "teardown").catch(() => {});
    }
    if (noise) {
      try {
        noise.dispose();
      } catch {
        // ignore
      }
    }
  }

  private rejectAllRpcs(err: Error): void {
    for (const [, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRpcs.clear();
  }
}
