import { Scroll, Text, View, signal } from "nsh";
import { DiffView } from "nsh/base";
import {
  dismissAsk,
  getCaptainsList,
  getLiveAsksList,
  respondAsk,
} from "../store/captainStore";
import type { PendingAsk } from "../types/protocol";
import {
  AppButton,
  EmptyState,
  NoticeBanner,
  SectionHeader,
  StatusPill,
  SurfaceCard,
  TextField,
} from "../ui/components";
import { uiTokens } from "../ui/theme";

export interface AsksScreenProps {
  onOpenChat: (jamId: string) => void;
}

function askKindLabel(kind: PendingAsk["kind"]): string {
  switch (kind) {
    case "permission":
      return "权限确认";
    case "dispatch_confirm":
      return "派遣确认";
    case "clarify":
      return "人工问答";
    default:
      return kind;
  }
}

export function AsksScreen(props: AsksScreenProps) {
  const noteByAsk = signal<Record<string, string>>({});
  const busyId = signal<string | null>(null);
  const errorMsg = signal("");

  const asks = () => getLiveAsksList();
  const captainName = (cid: string) =>
    getCaptainsList().find((c) => c.jamId === cid)?.alias ?? cid;

  const setAskNote = (askId: string, val: string) => {
    noteByAsk.update((prev) => ({ ...prev, [askId]: val }));
  };

  const handleRespond = async (
    askId: string,
    payload: { optionId?: string; decision?: "approve" | "deny"; text?: string },
  ) => {
    busyId.set(askId);
    errorMsg.set("");
    try {
      const note = (noteByAsk()[askId] ?? "").trim();
      await respondAsk(askId, {
        ...payload,
        ...(note ? { note } : {}),
      });
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busyId.set(null);
    }
  };

  const handleDismiss = async (askId: string) => {
    busyId.set(askId);
    errorMsg.set("");
    try {
      await dismissAsk(askId, "dismissed_from_mobile");
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busyId.set(null);
    }
  };

  return (
    <Scroll testID="asks-screen" style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
      <SectionHeader
        title="待审批与人类介入"
        subtitle={`当前共 ${asks().length} 项实时请求`}
        right={<StatusPill label={`${asks().length} 待处理`} tone={asks().length > 0 ? "warning" : "success"} />}
      />

      <If when={errorMsg()}>
        {(msg) => <NoticeBanner tone="danger" message={msg()} />}
      </If>

      <If
        when={asks().length > 0}
        else={
          <EmptyState
            testID="empty-asks-state"
            title="暂无待处理的确认请求"
            description="当桌面端 Agent 需要命令授权、代码修改确认或向你提问时，会实时推送到这里。"
          />
        }
      >
        <View class="gap-3">
          <Each of={asks()} key={(a) => a.id}>
            {(item) => {
              const isBusy = () => busyId() === item().id;
              return (
                <SurfaceCard testID={`ask-card-${item().id}`} class="gap-3">
                  <View class="flex-row items-center justify-between gap-2">
                    <StatusPill label={askKindLabel(item().kind)} tone="warning" />
                    <Text class={uiTokens.caption}>
                      Captain：{captainName(item().captainId)}
                    </Text>
                  </View>

                  <Text class="text-base font-semibold text-foreground">{item().title}</Text>

                  <If when={item().description}>
                    {(desc) => <Text class="text-xs text-muted-foreground">{desc()}</Text>}
                  </If>

                  <If when={item().command}>
                    {(cmd) => (
                      <View class="rounded-xl border border-border bg-muted/40 p-2.5">
                        <Text class="text-xs font-mono text-foreground">{cmd()}</Text>
                      </View>
                    )}
                  </If>

                  <If when={item().locations && item().locations.length > 0}>
                    <View class="gap-0.5">
                      <Each of={item().locations} key={(l, i) => `${l.path}-${i}`}>
                        {(loc) => (
                          <Text class="text-xs font-mono text-muted-foreground">
                            位置：{loc().path}
                            {loc().line !== undefined ? `:${loc().line}` : ""}
                          </Text>
                        )}
                      </Each>
                    </View>
                  </If>

                  <If when={item().diffPreview && (item().diffPreview!.diff || item().diffPreview!.oldText !== undefined)}>
                    <View class="h-56 rounded-xl border border-border overflow-hidden">
                      <DiffView
                        patch={item().diffPreview?.diff ?? null}
                        oldValue={item().diffPreview?.oldText ?? null}
                        newValue={item().diffPreview?.newText ?? null}
                        layout="unified"
                        softWrap
                        class="flex-1"
                      />
                    </View>
                  </If>

                  <If when={item().dispatchPayload?.tasks && item().dispatchPayload!.tasks.length > 0}>
                    <View class="gap-1 rounded-xl border border-border bg-muted/30 p-2.5">
                      <Text class="text-xs font-medium text-foreground">
                        待派遣 Crew（{item().dispatchPayload!.tasks.length} 项）
                      </Text>
                      <Each of={item().dispatchPayload!.tasks} key={(t, i) => `${t.title}-${i}`}>
                        {(t) => (
                          <Text class={uiTokens.caption}>
                            • {t().title}（{t().role ?? "coder"}）
                          </Text>
                        )}
                      </Each>
                    </View>
                  </If>

                  <TextField
                    value={noteByAsk()[item().id] ?? ""}
                    placeholder={item().kind === "clarify" ? "输入给 Agent 的答复…" : "附加说明（可选）"}
                    onChange={(v) => setAskNote(item().id, v)}
                    testID={`input-ask-note-${item().id}`}
                  />

                  <View class="flex-row flex-wrap gap-2">
                    <If
                      when={item().options && item().options.length > 0}
                      else={
                        <>
                          <AppButton
                            label={item().kind === "clarify" ? "提交答复" : "批准执行"}
                            variant="primary"
                            compact
                            busy={isBusy()}
                            onPress={() => {
                              const currentAsk = item();
                              void handleRespond(currentAsk.id, {
                                decision: "approve",
                                text: (noteByAsk()[currentAsk.id] ?? "").trim() || undefined,
                              });
                            }}
                            testID={`btn-ask-approve-${item().id}`}
                          />
                          <If when={item().kind !== "clarify"}>
                            <AppButton
                              label="拒绝"
                              variant="destructive"
                              compact
                              busy={isBusy()}
                              onPress={() =>
                                void handleRespond(item().id, { decision: "deny" })
                              }
                              testID={`btn-ask-deny-${item().id}`}
                            />
                          </If>
                        </>
                      }
                    >
                      <Each of={item().options} key={(o) => o.optionId}>
                        {(optItem) => (
                          <AppButton
                            label={optItem().name}
                            variant={optItem().kind.includes("reject") ? "destructive" : "primary"}
                            compact
                            busy={isBusy()}
                            onPress={() => {
                              const opt = optItem();
                              const isDeny = opt.kind.includes("reject");
                              void handleRespond(item().id, {
                                optionId: opt.optionId,
                                decision: isDeny ? "deny" : "approve",
                              });
                            }}
                            testID={`btn-ask-opt-${item().id}-${optItem().optionId}`}
                          />
                        )}
                      </Each>
                    </If>

                    <AppButton
                      label="忽略"
                      variant="ghost"
                      compact
                      busy={isBusy()}
                      onPress={() => void handleDismiss(item().id)}
                    />
                    <AppButton
                      label="查看对话"
                      variant="outline"
                      compact
                      onPress={() => props.onOpenChat(item().jamId)}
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
