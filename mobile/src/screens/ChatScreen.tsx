import { Picker, Scroll, Text, View, effect, signal } from "nsh";
import { Input, TextView } from "nsh/base";
import { RemoteDirPickerDialog } from "../components/RemoteDirPickerDialog";
import {
  cancelChatQueueItem,
  compactChat,
  connectionState,
  dispatchCrew,
  eventsByJam,
  eventsHasMore,
  getJamsList,
  getLiveAsksList,
  listChatQueue,
  loadJamEvents,
  promoteChatQueueItem,
  resetCaptainContext,
  respondAsk,
  selectedJamId,
  sendChatMessage,
  setChatConfig,
  setChatWorkspace,
  snapshot,
  stopChat,
  streamingByJam,
} from "../store/captainStore";
import type {
  AssistantBlock,
  ChatAttachment,
  CrewRole,
  DeliveryMode,
  EventRecord,
  PendingQueueItem,
} from "../types/protocol";
import {
  AppButton,
  ModalSheet,
  NoticeBanner,
  StatusPill,
  SurfaceCard,
  TextField,
} from "../ui/components";
import { uiTokens } from "../ui/theme";

export interface ChatScreenProps {
  jamId: string;
  onSelectJam: (jamId: string) => void;
  onBack: () => void;
}

export function ChatScreen(props: ChatScreenProps) {
  const draft = signal("");
  const attachments = signal<ChatAttachment[]>([]);
  const delivery = signal<DeliveryMode>("queue");
  const queueItems = signal<PendingQueueItem[]>([]);
  const sending = signal(false);
  const loadingMore = signal(false);
  const errorMsg = signal("");
  const expandedThinking = signal<Record<string, boolean>>({});
  const showDirPicker = signal(false);
  const showConfigModal = signal(false);
  const showCrewModal = signal(false);
  const crewTitle = signal("");
  const crewBrief = signal("");
  const crewRole = signal<CrewRole>("coder");
  const crewWorktree = signal(true);

  const jam = () => getJamsList().find((j) => j.id === props.jamId);
  const captainId = () => {
    const j = jam();
    if (!j) return undefined;
    return j.role === "captain" ? j.id : j.captainId;
  };
  const crewMembers = () => {
    const cid = captainId();
    if (!cid) return [];
    return getJamsList().filter((j) => j.id === cid || (j.captainId === cid && j.role === "crew"));
  };
  const events = () => eventsByJam()[props.jamId] ?? [];
  const hasMore = () => Boolean(eventsHasMore()[props.jamId]);
  const stream = () => streamingByJam()[props.jamId];
  const liveAsks = () => getLiveAsksList().filter((a) => a.jamId === props.jamId);
  const models = () => snapshot()?.models ?? [];

  const refreshQueue = async () => {
    try {
      const items = await listChatQueue(props.jamId);
      queueItems.set(items);
    } catch {
      // ignore if session disconnected
    }
  };

  effect(() => {
    const targetJam = props.jamId;
    selectedJamId.set(targetJam);
    errorMsg.set("");
    void loadJamEvents(targetJam).catch((err) => {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    });
    void refreshQueue();
  });

  const handleLoadEarlier = async () => {
    const list = events();
    if (list.length === 0 || loadingMore()) return;
    loadingMore.set(true);
    try {
      await loadJamEvents(props.jamId, list[0].seq);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      loadingMore.set(false);
    }
  };

  const handlePickImage = async () => {
    try {
      const picked = await Picker.pickImages({
        multiple: true,
        limit: 4,
        maxDimension: 1280,
        quality: 0.85,
        format: "compatible",
      });
      if (!picked || picked.length === 0) return;
      const next: ChatAttachment[] = [];
      for (const p of picked) {
        const buf = await p.file.arrayBuffer();
        const b64 = Buffer.from(new Uint8Array(buf)).toString("base64");
        const mime = p.file.type || "image/jpeg";
        next.push({
          kind: "image",
          name: p.file.name || "photo.jpg",
          mimeType: mime,
          data: `data:${mime};base64,${b64}`,
          size: p.file.size,
        });
      }
      attachments.update((prev) => [...prev, ...next]);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSend = async () => {
    const text = draft().trim();
    const imgs = attachments();
    if (!text && imgs.length === 0) return;
    sending.set(true);
    errorMsg.set("");
    try {
      await sendChatMessage({
        jamId: props.jamId,
        text: text || "[图片附件]",
        delivery: delivery(),
        attachments: imgs.length > 0 ? imgs : undefined,
      });
      draft.set("");
      attachments.set([]);
      await refreshQueue();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      sending.set(false);
    }
  };

  const toggleThinking = (key: string) => {
    expandedThinking.update((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderAssistantBlock = (block: AssistantBlock, key: string) => {
    if (block.type === "text") {
      return (
        <TextView
          markdown={block.text}
          selectable
          class="text-sm text-foreground"
        />
      );
    }
    if (block.type === "thinking") {
      const open = () => Boolean(expandedThinking()[key]);
      return (
        <View class="rounded-xl border border-border bg-muted/40 p-2.5 gap-1.5">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-muted-foreground">深度思考过程</Text>
            <AppButton
              label={open() ? "收起" : "展开"}
              variant="ghost"
              compact
              onPress={() => toggleThinking(key)}
            />
          </View>
          <If when={open()}>
            <Text class="text-xs text-muted-foreground">{block.text}</Text>
          </If>
        </View>
      );
    }
    return (
      <View class="rounded-xl border border-border bg-muted/30 p-2.5 gap-1">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-mono font-semibold text-foreground">
            工具：{block.toolName}
          </Text>
          <If when={block.state}>
            {(st) => <StatusPill label={st()} tone={st() === "ERROR" ? "danger" : "info"} />}
          </If>
        </View>
        <If when={block.summary}>
          {(sum) => <Text class={uiTokens.caption}>{sum()}</Text>}
        </If>
        <If when={block.output}>
          {(out) => (
            <Text class="text-xs font-mono text-muted-foreground" style={{ numberOfLines: 4 }}>
              {out()}
            </Text>
          )}
        </If>
      </View>
    );
  };

  const renderEventCard = (ev: EventRecord) => {
    const key = `${ev.jamId}-${ev.seq}`;
    if (ev.type === "message") {
      const p = ev.payload as EventRecord<"message">["payload"];
      const isUser = p.actor?.type === "user";
      return (
        <View class={isUser ? "items-end" : "items-start"}>
          <SurfaceCard
            testID={`chat-msg-${ev.seq}`}
            class={`max-w-11/12 gap-1.5 ${isUser ? "bg-primary/10 border-primary/30" : ""}`}
          >
            <Text class="text-xs font-medium text-muted-foreground">
              {isUser ? "我" : p.actor?.code || "系统"}
            </Text>
            <TextView markdown={p.text || ""} selectable class="text-sm text-foreground" />
          </SurfaceCard>
        </View>
      );
    }
    if (ev.type === "assistant") {
      const p = ev.payload as EventRecord<"assistant">["payload"];
      return (
        <SurfaceCard testID={`chat-assistant-${ev.seq}`} class="gap-2">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs font-medium text-muted-foreground">
              {p.actor?.code || jam()?.code || "Agent"} 回复
            </Text>
            <If when={p.durationMs}>
              {(ms) => <Text class={uiTokens.caption}>{(ms() / 1000).toFixed(1)}s</Text>}
            </If>
          </View>
          <Each of={p.blocks ?? []} key={(_b, idx) => `${key}-blk-${idx}`}>
            {(item, idx) => renderAssistantBlock(item(), `${key}-blk-${idx()}`)}
          </Each>
        </SurfaceCard>
      );
    }
    if (ev.type === "error") {
      const p = ev.payload as EventRecord<"error">["payload"];
      return <NoticeBanner tone="danger" title={p.code || "运行错误"} message={p.message} />;
    }
    if (ev.type === "thread_completion") {
      const p = ev.payload as EventRecord<"thread_completion">["payload"];
      return (
        <NoticeBanner
          tone={p.outcome === "completed" ? "success" : "warning"}
          title={`子任务完结 · ${p.title}`}
          message={p.summary || p.outcome}
        />
      );
    }
    if (ev.type === "compact") {
      const p = ev.payload as EventRecord<"compact">["payload"];
      return (
        <NoticeBanner tone="info" title="上下文已压缩" message={p.summary || "已完成对话历史压缩"} />
      );
    }
    return (
      <View class="px-2 py-1">
        <Text class="text-xs text-muted-foreground text-center">
          [{ev.type}] #{ev.seq}
        </Text>
      </View>
    );
  };

  const handleDispatchCrew = async () => {
    const cid = captainId();
    if (!cid || !crewBrief().trim()) return;
    try {
      const res = await dispatchCrew({
        captainId: cid,
        title: crewTitle().trim() || undefined,
        brief: crewBrief().trim(),
        role: crewRole(),
        useWorktree: crewWorktree(),
      });
      showCrewModal.set(false);
      crewTitle.set("");
      crewBrief.set("");
      if (res.jam?.id) {
        props.onSelectJam(res.jam.id);
      }
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View testID="chat-screen" style={{ flex: 1 }}>
      {/* 顶部会话信息与快捷操作 */}
      <View class="px-4 py-2.5 border-b border-border bg-card gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-1 gap-0.5">
            <Text class="text-sm font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {jam()?.code ?? ""} · {jam()?.title ?? "会话详情"}
            </Text>
            <Text class={uiTokens.caption} style={{ numberOfLines: 1 }}>
              {jam()?.workspacePath || "未设置工作区"} · {jam()?.model || "默认模型"}
            </Text>
          </View>
          <StatusPill
            label={jam()?.status ?? "idle"}
            tone={jam()?.status === "working" ? "info" : "neutral"}
          />
        </View>

        <View class="flex-row flex-wrap gap-1.5">
          <AppButton label="换目录" variant="outline" compact onPress={() => showDirPicker.set(true)} />
          <AppButton label="模型/模式" variant="outline" compact onPress={() => showConfigModal.set(true)} />
          <AppButton
            label="压缩上下文"
            variant="ghost"
            compact
            onPress={() => void compactChat(props.jamId)}
          />
          <If when={jam()?.role === "captain"}>
            <AppButton
              label="派遣 Crew"
              variant="secondary"
              compact
              onPress={() => showCrewModal.set(true)}
            />
          </If>
        </View>

        <If when={crewMembers().length > 1}>
          <Scroll horizontal scrollbar={false} contentClass="flex-row items-center gap-1.5 py-0.5">
            <Each of={crewMembers()} key={(m) => m.id}>
              {(item) => (
                <AppButton
                  label={`${item().code} ${item().role === "captain" ? "(船长)" : item().title}`}
                  variant={item().id === props.jamId ? "primary" : "secondary"}
                  compact
                  onPress={() => props.onSelectJam(item().id)}
                />
              )}
            </Each>
          </Scroll>
        </If>
      </View>

      <If when={errorMsg()}>
        {(msg) => (
          <View class="px-4 pt-2">
            <NoticeBanner tone="danger" message={msg()} />
          </View>
        )}
      </If>

      {/* 对话时间线 */}
      <Scroll style={{ flex: 1 }} contentClass="px-4 py-3 gap-3">
        <If when={hasMore()}>
          <AppButton
            label="加载更早消息"
            variant="outline"
            compact
            busy={loadingMore()}
            onPress={() => void handleLoadEarlier()}
          />
        </If>

        <If when={events().filter((e) => e.type !== "tool_result").length === 0 && !stream()}>
          <SurfaceCard class="items-center py-6 gap-1">
            <Text class="text-sm font-medium text-foreground">暂无对话记录</Text>
            <Text class={uiTokens.caption}>在下方输入指令，通过端到端加密通道发往桌面端 Agent。</Text>
          </SurfaceCard>
        </If>

        <Each of={events().filter((e) => e.type !== "tool_result")} key={(e) => `${e.jamId}-${e.seq}`}>
          {(item) => renderEventCard(item())}
        </Each>

        <If when={stream()}>
          {(s) => (
            <SurfaceCard testID="chat-streaming-card" class="gap-2 border-primary/40">
              <View class="flex-row items-center justify-between">
                <StatusPill label="正在实时输出" tone="info" />
              </View>
              <If when={s().thinking}>
                {(th) => <Text class="text-xs text-muted-foreground">{th()}</Text>}
              </If>
              <If when={s().text}>
                {(md) => (
                  <TextView
                    markdown={md()}
                    options={{ streaming: true }}
                    class="text-sm text-foreground"
                  />
                )}
              </If>
            </SurfaceCard>
          )}
        </If>

        {/* 内嵌待审批卡片 */}
        <Each of={liveAsks()} key={(a) => a.id}>
          {(item) => (
            <SurfaceCard class="gap-2 border-amber-500/40 bg-amber-500/5">
              <StatusPill label="需要你的确认" tone="warning" />
              <Text class="text-sm font-semibold text-foreground">{item().title}</Text>
              <If when={item().command}>
                {(cmd) => <Text class="text-xs font-mono text-foreground">{cmd()}</Text>}
              </If>
              <View class="flex-row flex-wrap gap-2">
                <If
                  when={item().options && item().options.length > 0}
                  else={
                    <>
                      <AppButton
                        label="允许执行"
                        variant="primary"
                        compact
                        onPress={() => void respondAsk(item().id, { decision: "approve" })}
                      />
                      <AppButton
                        label="拒绝"
                        variant="destructive"
                        compact
                        onPress={() => void respondAsk(item().id, { decision: "deny" })}
                      />
                    </>
                  }
                >
                  <Each of={item().options} key={(o) => o.optionId}>
                    {(optItem) => (
                      <AppButton
                        label={optItem().name}
                        variant="secondary"
                        compact
                        onPress={() => {
                          const opt = optItem();
                          void respondAsk(item().id, {
                            optionId: opt.optionId,
                            decision: opt.kind.includes("reject") ? "deny" : "approve",
                          });
                        }}
                      />
                    )}
                  </Each>
                </If>
              </View>
            </SurfaceCard>
          )}
        </Each>
      </Scroll>

      {/* 底部输入栏与排队控制 */}
      <View class="px-3 py-2.5 border-t border-border bg-card gap-2">
        <If when={queueItems().length > 0}>
          <View class="rounded-xl bg-muted/40 border border-border p-2 gap-1.5">
            <Text class="text-xs font-medium text-muted-foreground">
              排队消息 ({queueItems().length})
            </Text>
            <Each of={queueItems()} key={(q) => q.id}>
              {(item) => (
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs text-foreground flex-1" style={{ numberOfLines: 1 }}>
                    {item().text}
                  </Text>
                  <AppButton
                    label="插队"
                    variant="ghost"
                    compact
                    onPress={() =>
                      void promoteChatQueueItem(props.jamId, item().id).then(refreshQueue)
                    }
                  />
                  <AppButton
                    label="取消"
                    variant="ghost"
                    compact
                    onPress={() =>
                      void cancelChatQueueItem(props.jamId, item().id).then(refreshQueue)
                    }
                  />
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={attachments().length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={attachments()} key={(a, i) => `${a.name}-${i}`}>
              {(item, idx) => (
                <AppButton
                  label={`[图] ${item().name} ×`}
                  variant="secondary"
                  compact
                  onPress={() =>
                    attachments.update((prev) => prev.filter((_, i) => i !== idx()))
                  }
                />
              )}
            </Each>
          </View>
        </If>

        <View class="flex-row items-end gap-2">
          <AppButton label="附图" variant="outline" compact onPress={() => void handlePickImage()} />
          <Input
            testID="chat-composer-input"
            accessibilityLabel="发送消息输入框"
            value={draft()}
            placeholder="输入指令或问题…"
            multiline
            onChange={(e) => draft.set(e.value)}
            class="flex-1 min-h-10 max-h-28 rounded-xl border border-border bg-background px-3 py-2 text-sm text-foreground"
          />
          <If when={jam()?.status === "working"}>
            <AppButton
              label="停止"
              variant="destructive"
              compact
              onPress={() => void stopChat(props.jamId)}
              testID="btn-chat-stop"
            />
          </If>
          <AppButton
            label={delivery() === "interrupt" ? "插队发" : "发送"}
            variant="primary"
            compact
            busy={sending()}
            disabled={connectionState() !== "connected" || (!draft().trim() && attachments().length === 0)}
            onPress={() => void handleSend()}
            testID="btn-chat-send"
          />
        </View>

        <View class="flex-row items-center justify-between">
          <AppButton
            label={`投递方式：${delivery() === "interrupt" ? "立即打断 (interrupt)" : "顺序排队 (queue)"}`}
            variant="ghost"
            compact
            onPress={() => delivery.set(delivery() === "queue" ? "interrupt" : "queue")}
          />
          <If when={jam()?.role === "captain"}>
            <AppButton
              label="重置上下文"
              variant="ghost"
              compact
              onPress={() => void resetCaptainContext(props.jamId)}
            />
          </If>
        </View>
      </View>

      <RemoteDirPickerDialog
        open={showDirPicker()}
        initialPath={jam()?.workspacePath}
        title="切换当前会话工作区"
        onSelect={(path) => void setChatWorkspace(props.jamId, path)}
        onClose={() => showDirPicker.set(false)}
      />

      <ModalSheet
        open={showConfigModal()}
        title="模型与执行模式"
        onClose={() => showConfigModal.set(false)}
      >
        <Text class={uiTokens.sectionTitle}>权限模式</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={["default", "accept-edits", "auto", "plan"] as const} key={(x) => x}>
            {(item) => (
              <AppButton
                label={item()}
                variant={jam()?.acpMode === item() ? "primary" : "outline"}
                compact
                onPress={() => void setChatConfig(props.jamId, "mode", item())}
              />
            )}
          </Each>
        </View>
        <Text class={uiTokens.sectionTitle}>思考深度</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={["low", "medium", "high", "xhigh"] as const} key={(x) => x}>
            {(item) => (
              <AppButton
                label={item()}
                variant={jam()?.acpThoughtLevel === item() ? "primary" : "outline"}
                compact
                onPress={() => void setChatConfig(props.jamId, "thought_level", item())}
              />
            )}
          </Each>
        </View>
        <Text class={uiTokens.sectionTitle}>选择模型</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={models()} key={(m) => m.id}>
            {(item) => (
              <AppButton
                label={item().displayName || item().id}
                variant={jam()?.model === item().id ? "primary" : "outline"}
                compact
                onPress={() => void setChatConfig(props.jamId, "model", item().id)}
              />
            )}
          </Each>
        </View>
      </ModalSheet>

      <ModalSheet
        open={showCrewModal()}
        title="派遣专业 Crew"
        onClose={() => showCrewModal.set(false)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => showCrewModal.set(false)} />
            <AppButton label="立即派遣" variant="primary" compact onPress={() => void handleDispatchCrew()} />
          </>
        }
      >
        <TextField label="任务标题（可选）" value={crewTitle()} placeholder="例如：修复单测" onChange={(v) => crewTitle.set(v)} />
        <TextField label="任务简报" value={crewBrief()} placeholder="描述要完成的任务与验收标准" multiline onChange={(v) => crewBrief.set(v)} />
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={["coder", "explorer", "reviewer", "architect"] as const} key={(r) => r}>
            {(item) => (
              <AppButton
                label={item()}
                variant={crewRole() === item() ? "primary" : "outline"}
                compact
                onPress={() => crewRole.set(item())}
              />
            )}
          </Each>
        </View>
        <AppButton
          label={crewWorktree() ? "隔离 Worktree：开启" : "隔离 Worktree：关闭"}
          variant="secondary"
          compact
          onPress={() => crewWorktree.set(!crewWorktree())}
        />
      </ModalSheet>
    </View>
  );
}
