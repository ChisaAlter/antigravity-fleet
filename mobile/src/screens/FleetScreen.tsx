import { Scroll, Text, View, signal } from "nsh";
import { RemoteDirPickerDialog } from "../components/RemoteDirPickerDialog";
import {
  archiveSession,
  connectionMessage,
  connectionState,
  createCaptain,
  createSession,
  disconnectCurrentHost,
  getActiveHost,
  getCaptainsList,
  getJamsList,
  getLiveAsksList,
  getWorkspacesList,
  promoteSessionToCaptain,
  refreshSnapshot,
  rttMs,
  sendPingNow,
  snapshot,
  updateCaptain,
} from "../store/captainStore";
import {
  AppButton,
  AvatarBadge,
  EmptyState,
  ModalSheet,
  NoticeBanner,
  SectionHeader,
  StatusPill,
  SurfaceCard,
  TextField,
} from "../ui/components";
import { uiTokens, type BadgeTone } from "../ui/theme";

export interface FleetScreenProps {
  onOpenChat: (jamId: string) => void;
  onOpenAsks: () => void;
  onSwitchHost: () => void;
}

function statusPillInfo(st: string): { label: string; tone: BadgeTone } {
  switch (st) {
    case "connected":
      return { label: "Noise E2EE 在线", tone: "success" };
    case "connecting":
    case "handshaking":
      return { label: "加密握手中", tone: "info" };
    case "host_offline":
      return { label: "电脑离线/休眠", tone: "warning" };
    case "revoked":
      return { label: "绑定已吊销", tone: "danger" };
    case "error":
      return { label: "通道异常", tone: "danger" };
    default:
      return { label: "未连接", tone: "neutral" };
  }
}

export function FleetScreen(props: FleetScreenProps) {
  const showNewCaptain = signal(false);
  const showNewSession = signal(false);
  const showDirPicker = signal(false);
  const dirPickerTarget = signal<"captain" | "session">("captain");

  const capAlias = signal("");
  const capDesc = signal("");
  const capWorkspace = signal("");
  const capPrompt = signal("");
  const sessTitle = signal("");
  const sessWorkspace = signal("");
  const formBusy = signal(false);
  const formError = signal("");

  const host = () => getActiveHost();
  const pill = () => statusPillInfo(connectionState());
  const captains = () => getCaptainsList().filter((c) => !c.archived);
  const jams = () => getJamsList();
  const standaloneSessions = () => jams().filter((j) => j.role === "session" && j.status !== "archived");
  const liveAsks = () => getLiveAsksList();
  const workspaces = () => getWorkspacesList();

  const submitCreateCaptain = async () => {
    const alias = capAlias().trim();
    if (!alias) {
      formError.set("请输入 Captain 名称");
      return;
    }
    formBusy.set(true);
    formError.set("");
    try {
      const res = await createCaptain({
        alias,
        description: capDesc().trim() || undefined,
        defaultWorkspacePath: capWorkspace().trim() || undefined,
        initialPrompt: capPrompt().trim() || undefined,
      });
      showNewCaptain.set(false);
      capAlias.set("");
      capDesc.set("");
      capPrompt.set("");
      props.onOpenChat(res.jam.id);
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      formBusy.set(false);
    }
  };

  const submitCreateSession = async () => {
    formBusy.set(true);
    formError.set("");
    try {
      const res = await createSession({
        title: sessTitle().trim() || undefined,
        workspacePath: sessWorkspace().trim() || undefined,
      });
      showNewSession.set(false);
      sessTitle.set("");
      props.onOpenChat(res.jam.id);
    } catch (err) {
      formError.set(err instanceof Error ? err.message : String(err));
    } finally {
      formBusy.set(false);
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
        <SurfaceCard testID="fleet-e2ee-banner" class="gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <View class="flex-1 gap-0.5">
              <Text class="text-base font-semibold text-foreground">
                {host()?.hostName ?? "未选择电脑"}
              </Text>
              <Text class={uiTokens.caption}>{host()?.relayUrl ?? ""}</Text>
            </View>
            <StatusPill label={pill().label} tone={pill().tone} />
          </View>

          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-mono text-muted-foreground">
              {rttMs() !== null ? `心跳延迟 ${rttMs()} ms · 密钥已锁定` : "端到端信道就绪"}
            </Text>
            <Text class="text-xs font-mono text-muted-foreground">
              seq #{snapshot()?.latestSeq ?? 0}
            </Text>
          </View>

          <View class="flex-row flex-wrap gap-2 pt-1">
            <AppButton
              label="刷新快照"
              variant="secondary"
              compact
              disabled={connectionState() !== "connected"}
              onPress={() => void refreshSnapshot().catch(() => {})}
              testID="btn-refresh-snapshot"
            />
            <AppButton
              label="测速 Ping"
              variant="outline"
              compact
              disabled={connectionState() !== "connected"}
              onPress={() => void sendPingNow().catch(() => {})}
              testID="btn-send-ping"
            />
            <AppButton
              label="切换/断开"
              variant="destructive"
              compact
              onPress={() => void disconnectCurrentHost().finally(() => props.onSwitchHost())}
              testID="btn-disconnect-host"
            />
          </View>
        </SurfaceCard>

        <If when={connectionMessage()}>
          {(msg) => (
            <NoticeBanner
              tone={connectionState() === "revoked" || connectionState() === "error" ? "danger" : "warning"}
              title="连接状态说明"
              message={msg()}
            />
          )}
        </If>

        <If when={liveAsks().length > 0}>
          <NoticeBanner
            testID="fleet-pending-asks-banner"
            tone="warning"
            title={`有 ${liveAsks().length} 项待审批请求`}
            message={liveAsks()[0].title}
            actionLabel="立即处理"
            onAction={props.onOpenAsks}
          />
        </If>

        <View class="flex-row gap-2">
          <AppButton
            label="新建 Captain"
            variant="primary"
            compact
            onPress={() => {
              formError.set("");
              capWorkspace.set(workspaces()[0]?.path ?? "");
              showNewCaptain.set(true);
            }}
            testID="btn-new-captain"
            class="flex-1"
          />
          <AppButton
            label="新建独立会话"
            variant="secondary"
            compact
            onPress={() => {
              formError.set("");
              sessWorkspace.set(workspaces()[0]?.path ?? "");
              showNewSession.set(true);
            }}
            testID="btn-new-session"
            class="flex-1"
          />
        </View>

        <SectionHeader
          title="Captain 舰队"
          subtitle={
            snapshot()
              ? `${captains().length} 位船长 · ${jams().length} 条会话`
              : "等待电脑端加密快照…"
          }
        />

        <If
          when={captains().length > 0}
          else={
            <EmptyState
              testID="empty-captains-state"
              title={snapshot() ? "暂无活跃 Captain" : "正在建立加密通道"}
              description={
                snapshot()
                  ? "点击上方「新建 Captain」，远程选定电脑目录即可启动旗舰 Agent。"
                  : "正在通过中继完成 1-RTT Noise_IK 握手并获取首屏摘要。"
              }
            />
          }
        >
          <View class="gap-3">
            <Each of={captains()} key={(c) => c.jamId}>
              {(item) => {
                const capJam = () => jams().find((j) => j.id === item().jamId);
                const activeCrews = () =>
                  jams().filter(
                    (j) => j.captainId === item().jamId && j.role === "crew" && j.status === "working",
                  ).length;

                return (
                  <SurfaceCard testID={`captain-card-${item().jamId}`} class="gap-3">
                    <View class="flex-row items-center gap-3">
                      <AvatarBadge name={item().alias} avatar={item().avatar} />
                      <View class="flex-1 gap-0.5">
                        <View class="flex-row items-center gap-2">
                          <Text class="text-base font-semibold text-foreground">{item().alias}</Text>
                          <If when={capJam()?.unread}>
                            <StatusPill label="未读" tone="info" />
                          </If>
                        </View>
                        <Text class={uiTokens.caption} style={{ numberOfLines: 1 }}>
                          {item().defaultWorkspacePath || "未绑定工作区目录"}
                        </Text>
                      </View>
                      <StatusPill
                        label={item().paused ? "已暂停" : capJam()?.status ?? "idle"}
                        tone={
                          item().paused
                            ? "warning"
                            : capJam()?.status === "working"
                              ? "info"
                              : capJam()?.status === "error"
                                ? "danger"
                                : "neutral"
                        }
                      />
                    </View>

                    <If when={item().description}>
                      {(desc) => <Text class="text-xs text-foreground">{desc()}</Text>}
                    </If>

                    <View class="flex-row items-center justify-between gap-2 pt-1">
                      <Text class="text-xs text-muted-foreground">
                        Crew {item().crewIds.length} 人（运行中 {activeCrews()}）
                      </Text>
                      <View class="flex-row gap-2">
                        <AppButton
                          label={item().paused ? "恢复" : "暂停"}
                          variant="outline"
                          compact
                          onPress={() => {
                            const current = item();
                            void updateCaptain({ captainId: current.jamId, paused: !current.paused });
                          }}
                        />
                        <AppButton
                          label="进入对话"
                          variant="primary"
                          compact
                          onPress={() => props.onOpenChat(item().jamId)}
                          testID={`btn-open-chat-${item().jamId}`}
                        />
                      </View>
                    </View>
                  </SurfaceCard>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={standaloneSessions().length > 0}>
          <View class="gap-2 pt-1">
            <SectionHeader title="独立会话 (Sessions)" subtitle={`${standaloneSessions().length} 条活跃`} />
            <Each of={standaloneSessions()} key={(s) => s.id}>
              {(item) => (
                <SurfaceCard testID={`session-card-${item().id}`} class="gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-sm font-semibold text-foreground">
                        {item().code} · {item().title}
                      </Text>
                      <Text class={uiTokens.caption} style={{ numberOfLines: 1 }}>
                        {item().workspacePath || "默认目录"}
                      </Text>
                    </View>
                    <StatusPill
                      label={item().status}
                      tone={item().status === "working" ? "info" : "neutral"}
                    />
                  </View>
                  <View class="flex-row gap-2 justify-end">
                    <AppButton
                      label="升格为 Captain"
                      variant="outline"
                      compact
                      onPress={() => {
                        const current = item();
                        void promoteSessionToCaptain({ sessionId: current.id, alias: current.title });
                      }}
                    />
                    <AppButton
                      label="归档"
                      variant="ghost"
                      compact
                      onPress={() => void archiveSession(item().id)}
                    />
                    <AppButton
                      label="进入对话"
                      variant="secondary"
                      compact
                      onPress={() => props.onOpenChat(item().id)}
                    />
                  </View>
                </SurfaceCard>
              )}
            </Each>
          </View>
        </If>
      </Scroll>

      <ModalSheet
        testID="modal-new-captain"
        open={showNewCaptain()}
        title="新建 Captain"
        onClose={() => showNewCaptain.set(false)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => showNewCaptain.set(false)} />
            <AppButton
              label="创建并进入对话"
              variant="primary"
              compact
              busy={formBusy()}
              onPress={() => void submitCreateCaptain()}
              testID="btn-submit-new-captain"
            />
          </>
        }
      >
        <If when={formError()}>
          {(err) => <NoticeBanner tone="danger" message={err()} />}
        </If>
        <TextField
          testID="input-new-captain-alias"
          label="Captain 名称"
          value={capAlias()}
          placeholder="例如：架构大副 / 测试负责人"
          onChange={(v) => capAlias.set(v)}
        />
        <TextField
          label="职责描述（可选）"
          value={capDesc()}
          placeholder="例如：负责 mobile/ 与 Go 服务端联调"
          onChange={(v) => capDesc.set(v)}
        />
        <View class="gap-1.5">
          <TextField
            label="电脑端工作目录"
            value={capWorkspace()}
            placeholder="从电脑目录浏览器选取或输入路径"
            onChange={(v) => capWorkspace.set(v)}
          />
          <AppButton
            label="浏览电脑目录…"
            variant="secondary"
            compact
            onPress={() => {
              dirPickerTarget.set("captain");
              showDirPicker.set(true);
            }}
            testID="btn-browse-captain-dir"
          />
        </View>
        <TextField
          label="初始指令（可选）"
          value={capPrompt()}
          placeholder="创建后立刻发送给 Captain 的第一条消息"
          multiline
          onChange={(v) => capPrompt.set(v)}
        />
      </ModalSheet>

      <ModalSheet
        testID="modal-new-session"
        open={showNewSession()}
        title="新建独立会话"
        onClose={() => showNewSession.set(false)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => showNewSession.set(false)} />
            <AppButton
              label="创建会话"
              variant="primary"
              compact
              busy={formBusy()}
              onPress={() => void submitCreateSession()}
            />
          </>
        }
      >
        <If when={formError()}>
          {(err) => <NoticeBanner tone="danger" message={err()} />}
        </If>
        <TextField
          label="会话标题（可选）"
          value={sessTitle()}
          placeholder="例如：临时排查脚本"
          onChange={(v) => sessTitle.set(v)}
        />
        <View class="gap-1.5">
          <TextField
            label="电脑端工作目录"
            value={sessWorkspace()}
            placeholder="选择目录"
            onChange={(v) => sessWorkspace.set(v)}
          />
          <AppButton
            label="浏览电脑目录…"
            variant="secondary"
            compact
            onPress={() => {
              dirPickerTarget.set("session");
              showDirPicker.set(true);
            }}
          />
        </View>
      </ModalSheet>

      <RemoteDirPickerDialog
        open={showDirPicker()}
        initialPath={dirPickerTarget() === "captain" ? capWorkspace() : sessWorkspace()}
        onSelect={(picked) => {
          if (dirPickerTarget() === "captain") capWorkspace.set(picked);
          else sessWorkspace.set(picked);
        }}
        onClose={() => showDirPicker.set(false)}
      />
    </View>
  );
}
