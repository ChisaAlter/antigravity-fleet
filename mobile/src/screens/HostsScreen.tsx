import { Scroll, Text, View, signal } from "nsh";
import { AlertDialog } from "nsh/base";
import {
  activeHostId,
  connectionMessage,
  connectionState,
  connectToHost,
  hosts,
  refreshSnapshot,
  unpairHost,
  vaultDeviceId,
} from "../store/captainStore";
import type { PairedHostRecord } from "../transport/relayClient";
import {
  AppButton,
  EmptyState,
  NoticeBanner,
  SectionHeader,
  StatusPill,
  SurfaceCard,
} from "../ui/components";
import { uiTokens, type BadgeTone } from "../ui/theme";

export interface HostsScreenProps {
  onOpenPair: () => void;
  onOpenFleet: (hostId: string) => void;
}

function connectionLabel(state: string): { label: string; tone: BadgeTone } {
  switch (state) {
    case "connected":
      return { label: "E2EE 已连接", tone: "success" };
    case "connecting":
    case "handshaking":
      return { label: "加密握手中", tone: "info" };
    case "host_offline":
      return { label: "电脑离线/休眠", tone: "warning" };
    case "revoked":
      return { label: "绑定已吊销", tone: "danger" };
    case "error":
      return { label: "连接异常", tone: "danger" };
    default:
      return { label: "未连接", tone: "neutral" };
  }
}

export function HostsScreen(props: HostsScreenProps) {
  const busyHostId = signal<string | null>(null);

  const handleSelectHost = async (host: PairedHostRecord) => {
    busyHostId.set(host.hostId);
    try {
      await connectToHost(host.hostId);
      props.onOpenFleet(host.hostId);
    } finally {
      busyHostId.set(null);
    }
  };

  const handleUnpair = async (host: PairedHostRecord) => {
    const answer = await AlertDialog.show({
      title: `解绑 ${host.hostName}`,
      description: "解绑后本手机将移除该电脑的信任公钥，如需再次控制请重新扫码配对。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "confirm", label: "确认解绑", role: "destructive" },
      ],
    });
    if (answer.action !== "confirm") {
      return;
    }
    await unpairHost(host.hostId);
  };

  return (
    <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
      <SurfaceCard class="gap-3">
        <SectionHeader
          title="端到端加密电脑列表"
          subtitle={
            vaultDeviceId()
              ? `本机加密标识 ${vaultDeviceId()} · 一对多安全绑定`
              : "正在初始化本机密钥保险库…"
          }
          right={<StatusPill label={`${hosts().length} 台主机`} tone="info" />}
        />
        <AppButton
          label="扫码绑定新电脑"
          variant="primary"
          fullWidth
          onPress={props.onOpenPair}
          testID="btn-open-pair"
        />
      </SurfaceCard>

      <If when={connectionState() === "revoked" || connectionState() === "error"}>
        <NoticeBanner
          tone="danger"
          title="远程通道状态提示"
          message={connectionMessage() || "远程连接中断，请检查电脑是否在线或重新配对。"}
        />
      </If>

      <If
        when={hosts().length > 0}
        else={
          <EmptyState
            testID="empty-hosts-state"
            title="还没有已绑定的电脑"
            description="在电脑端 Whitehole 设置中开启「手机端远程控制」并生成 180 秒配对二维码，随后扫码或粘贴配对链接即可建立端到端加密通道。"
            actionLabel="立即去扫码配对"
            onAction={props.onOpenPair}
          />
        }
      >
        <View class="gap-3">
          <Each of={hosts()} key={(h) => h.hostId}>
            {(item) => {
              const isCurrent = () => activeHostId() === item().hostId;
              const badge = () =>
                isCurrent()
                  ? connectionLabel(connectionState())
                  : { label: "待连接", tone: "neutral" as BadgeTone };
              return (
                <SurfaceCard testID={`host-card-${item().hostId}`} class="gap-3">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-base font-semibold text-foreground">{item().hostName}</Text>
                      <Text class={uiTokens.caption}>{item().relayUrl}</Text>
                    </View>
                    <StatusPill label={badge().label} tone={badge().tone} />
                  </View>

                  <Text class="text-xs font-mono text-muted-foreground">
                    主机 ID：{item().hostId} · 别名：{item().deviceName}
                  </Text>

                  <View class="flex-row items-center gap-2 pt-1">
                    <AppButton
                      label={isCurrent() && connectionState() === "connected" ? "进入舰队" : "连接电脑"}
                      variant="primary"
                      compact
                      busy={busyHostId() === item().hostId}
                      onPress={() => {
                        const currentHost = item();
                        if (isCurrent() && connectionState() === "connected") {
                          void refreshSnapshot().catch(() => {});
                          props.onOpenFleet(currentHost.hostId);
                        } else {
                          void handleSelectHost(currentHost);
                        }
                      }}
                      testID={`btn-connect-${item().hostId}`}
                    />
                    <AppButton
                      label="解除绑定"
                      variant="destructive"
                      compact
                      onPress={() => void handleUnpair(item())}
                      testID={`btn-unpair-${item().hostId}`}
                    />
                  </View>
                </SurfaceCard>
              );
            }}
          </Each>
        </View>
      </If>
    </Scroll>
  );
}
