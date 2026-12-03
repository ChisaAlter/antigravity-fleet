import { Notifications, signal } from "nsh";
import { Push } from "nsh-extra";
import type { PendingAsk } from "../types/protocol";

export const devicePushToken = signal<string | null>(null);
export const notificationPermission = signal<string>("default");
export const pushAvailable = signal<boolean>(false);

export interface PushLifecycleHandlers {
  onOpenAsks: () => void;
  onWakeReconnect: () => void;
}

/**
 * 注册系统本地通知与移动端远程推送（APNs / FCM 绑定）监听器。
 * 在无头测试或不支持推送的桌面平台上自动静默降级，绝不抛出未捕获异常。
 */
export function initPushAndNotifications(handlers: PushLifecycleHandlers): () => void {
  let disposed = false;
  const unsubs: (() => void)[] = [];

  try {
    void Notifications.permission()
      .then((perm) => {
        if (!disposed) {
          notificationPermission.set(perm);
        }
      })
      .catch(() => {});

    unsubs.push(
      Notifications.on("press", () => {
        handlers.onOpenAsks();
      }),
    );
  } catch {
    // 非通知环境安全忽略
  }

  try {
    unsubs.push(
      Push.on("token", (ev) => {
        const tok = ev?.token?.trim();
        if (tok && !disposed) {
          devicePushToken.set(tok);
        }
      }),
    );
    unsubs.push(
      Push.on("press", () => {
        handlers.onOpenAsks();
      }),
    );
    unsubs.push(
      Push.on("background", () => {
        handlers.onWakeReconnect();
        return "newData";
      }),
    );

    void Push.available()
      .then((ok) => {
        if (disposed) return;
        pushAvailable.set(ok);
        if (ok) {
          return Push.register()
            .then((res) => {
              const tok = res?.token?.trim();
              if (tok && !disposed) {
                devicePushToken.set(tok);
              }
            })
            .catch(() => {});
        }
        return undefined;
      })
      .catch(() => {});
  } catch {
    // 推送模块不可用时静默降级
  }

  return () => {
    disposed = true;
    for (const unsub of unsubs) {
      try {
        unsub();
      } catch {
        // ignore cleanup error
      }
    }
  };
}

export async function requestNotificationAccess(): Promise<string> {
  try {
    const next = await Notifications.requestPermission();
    notificationPermission.set(next);
    return next;
  } catch {
    return notificationPermission();
  }
}

export function syncAppBadge(liveAskCount: number): void {
  if (notificationPermission() !== "granted") {
    return;
  }
  const safeCount = Math.max(0, Math.floor(liveAskCount));
  void Notifications.setBadge(safeCount).catch(() => {});
}

export function notifyNewLiveAsk(ask: PendingAsk): void {
  if (notificationPermission() !== "granted") {
    return;
  }
  void Notifications.show({
    id: `ask:${ask.id}`,
    title: "Captain 等待你的确认",
    body: ask.title || "有一项工具执行或工作流需要你批准",
  }).catch(() => {});
}
