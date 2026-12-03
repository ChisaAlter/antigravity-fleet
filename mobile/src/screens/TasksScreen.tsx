import { Scroll, Text, View, signal } from "nsh";
import {
  commentTask,
  createTask,
  deleteTask,
  getCaptainsList,
  getTasksList,
  updateTask,
} from "../store/captainStore";
import type { CaptainTask, TaskPriority, TaskStatus } from "../types/protocol";
import {
  AppButton,
  EmptyState,
  ModalSheet,
  NoticeBanner,
  SectionHeader,
  SegmentTabs,
  StatusPill,
  SurfaceCard,
  TextField,
} from "../ui/components";
import { uiTokens, type BadgeTone } from "../ui/theme";

const STATUS_FILTER_OPTIONS = [
  { key: "all", label: "全部" },
  { key: "todo", label: "待办" },
  { key: "in_progress", label: "进行中" },
  { key: "in_review", label: "待审" },
  { key: "done", label: "已完成" },
] as const;

type TaskFilterKey = (typeof STATUS_FILTER_OPTIONS)[number]["key"];

function statusTone(st: TaskStatus): BadgeTone {
  switch (st) {
    case "done":
      return "success";
    case "in_progress":
    case "in_review":
      return "info";
    case "needs_you":
    case "waiting":
      return "warning";
    case "canceled":
      return "danger";
    default:
      return "neutral";
  }
}

export function TasksScreen() {
  const statusFilter = signal<TaskFilterKey>("all");
  const captainFilter = signal<string>("all");
  const showNewModal = signal(false);
  const selectedTaskId = signal<string | null>(null);

  const newTitle = signal("");
  const newDesc = signal("");
  const newPriority = signal<TaskPriority>("normal");
  const newCaptainId = signal("");
  const commentDraft = signal("");
  const busy = signal(false);
  const errorMsg = signal("");

  const captains = () => getCaptainsList();
  const tasks = () => {
    const sf = statusFilter();
    const cf = captainFilter();
    return getTasksList().filter((t) => {
      if (sf !== "all" && t.status !== sf) return false;
      if (cf !== "all" && t.captainId !== cf) return false;
      return true;
    });
  };
  const selectedTask = (): CaptainTask | undefined =>
    getTasksList().find((t) => t.id === selectedTaskId());

  const captainName = (cid: string) =>
    captains().find((c) => c.jamId === cid)?.alias ?? cid;

  const handleCreateTask = async () => {
    const cid = newCaptainId() || captains()[0]?.jamId;
    const title = newTitle().trim();
    if (!cid || !title) {
      errorMsg.set("请选择归属 Captain 并填写任务标题");
      return;
    }
    busy.set(true);
    errorMsg.set("");
    try {
      await createTask({
        captainId: cid,
        title,
        description: newDesc().trim() || undefined,
        priority: newPriority(),
      });
      showNewModal.set(false);
      newTitle.set("");
      newDesc.set("");
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleAddComment = async (taskId: string) => {
    const body = commentDraft().trim();
    if (!body) return;
    busy.set(true);
    try {
      await commentTask(taskId, body);
      commentDraft.set("");
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="tasks-screen" style={{ flex: 1 }}>
      <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
        <SectionHeader
          title="Captain 任务看板"
          subtitle={`共 ${tasks().length} 项任务`}
          right={
            <AppButton
              label="新建任务"
              variant="primary"
              compact
              onPress={() => {
                errorMsg.set("");
                newCaptainId.set(captains()[0]?.jamId ?? "");
                showNewModal.set(true);
              }}
              testID="btn-new-task"
            />
          }
        />

        <SegmentTabs
          options={STATUS_FILTER_OPTIONS}
          value={statusFilter()}
          onChange={(k) => statusFilter.set(k)}
        />

        <If when={captains().length > 1}>
          <Scroll horizontal scrollbar={false} contentClass="flex-row items-center gap-1.5">
            <AppButton
              label="全部船长"
              variant={captainFilter() === "all" ? "primary" : "outline"}
              compact
              onPress={() => captainFilter.set("all")}
            />
            <Each of={captains()} key={(c) => c.jamId}>
              {(item) => (
                <AppButton
                  label={item().alias}
                  variant={captainFilter() === item().jamId ? "primary" : "outline"}
                  compact
                  onPress={() => captainFilter.set(item().jamId)}
                />
              )}
            </Each>
          </Scroll>
        </If>

        <If when={errorMsg()}>
          {(msg) => <NoticeBanner tone="danger" message={msg()} />}
        </If>

        <If
          when={tasks().length > 0}
          else={
            <EmptyState
              testID="empty-tasks-state"
              title="当前筛选下暂无任务"
              description="可以通过右上角「新建任务」直接指派工作给指定 Captain。"
            />
          }
        >
          <View class="gap-3">
            <Each of={tasks()} key={(t) => t.id}>
              {(item) => (
                <SurfaceCard testID={`task-card-${item().id}`} class="gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-mono text-muted-foreground">
                      {item().code} · {captainName(item().captainId)}
                    </Text>
                    <View class="flex-row gap-1.5">
                      <StatusPill label={item().priority} tone={item().priority === "urgent" ? "danger" : "neutral"} />
                      <StatusPill label={item().status} tone={statusTone(item().status)} />
                    </View>
                  </View>

                  <Text class="text-base font-semibold text-foreground">{item().title}</Text>
                  <If when={item().description}>
                    {(desc) => (
                      <Text class={uiTokens.caption} style={{ numberOfLines: 2 }}>
                        {desc()}
                      </Text>
                    )}
                  </If>

                  <View class="flex-row items-center justify-between pt-1">
                    <Text class={uiTokens.caption}>
                      评论 {item().comments?.length ?? 0} 条
                    </Text>
                    <AppButton
                      label="详情与更新"
                      variant="secondary"
                      compact
                      onPress={() => selectedTaskId.set(item().id)}
                      testID={`btn-task-detail-${item().id}`}
                    />
                  </View>
                </SurfaceCard>
              )}
            </Each>
          </View>
        </If>
      </Scroll>

      {/* 新建任务弹窗 */}
      <ModalSheet
        open={showNewModal()}
        title="新建任务"
        onClose={() => showNewModal.set(false)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => showNewModal.set(false)} />
            <AppButton
              label="创建任务"
              variant="primary"
              compact
              busy={busy()}
              onPress={() => void handleCreateTask()}
              testID="btn-submit-new-task"
            />
          </>
        }
      >
        <Text class="text-xs font-medium text-muted-foreground">归属 Captain</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={captains()} key={(c) => c.jamId}>
            {(item) => (
              <AppButton
                label={item().alias}
                variant={newCaptainId() === item().jamId ? "primary" : "outline"}
                compact
                onPress={() => newCaptainId.set(item().jamId)}
              />
            )}
          </Each>
        </View>
        <TextField label="任务标题" value={newTitle()} placeholder="例如：优化中继重连机制" onChange={(v) => newTitle.set(v)} />
        <TextField label="任务详情（可选）" value={newDesc()} placeholder="背景、约束和完成标准" multiline onChange={(v) => newDesc.set(v)} />
        <Text class="text-xs font-medium text-muted-foreground">优先级</Text>
        <View class="flex-row flex-wrap gap-1.5">
          <Each of={["low", "normal", "high", "urgent"] as const} key={(p) => p}>
            {(p) => (
              <AppButton
                label={p()}
                variant={newPriority() === p() ? "primary" : "outline"}
                compact
                onPress={() => newPriority.set(p())}
              />
            )}
          </Each>
        </View>
      </ModalSheet>

      {/* 任务详情弹窗 */}
      <ModalSheet
        open={Boolean(selectedTask())}
        title={selectedTask() ? `${selectedTask()!.code} · ${selectedTask()!.title}` : "任务详情"}
        onClose={() => selectedTaskId.set(null)}
        footer={
          selectedTask() ? (
            <AppButton
              label="删除任务"
              variant="destructive"
              compact
              onPress={() => {
                const tid = selectedTask()!.id;
                selectedTaskId.set(null);
                void deleteTask(tid);
              }}
            />
          ) : undefined
        }
      >
        <If when={selectedTask()}>
          {(taskAcc) => (
            <View class="gap-3">
              <If when={taskAcc().description}>
                {(desc) => <Text class="text-sm text-foreground">{desc()}</Text>}
              </If>
              <Text class="text-xs font-medium text-muted-foreground">变更状态</Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={["todo", "in_progress", "needs_you", "in_review", "done", "canceled"] as const} key={(s) => s}>
                  {(st) => (
                    <AppButton
                      label={st()}
                      variant={taskAcc().status === st() ? "primary" : "outline"}
                      compact
                      onPress={() => void updateTask({ taskId: taskAcc().id, status: st() })}
                    />
                  )}
                </Each>
              </View>

              <Text class="text-xs font-medium text-muted-foreground">评论动态</Text>
              <View class="gap-2">
                <Each of={taskAcc().comments ?? []} key={(c) => c.id}>
                  {(c) => (
                    <SurfaceCard class="p-2.5 gap-1">
                      <Text class="text-xs font-medium text-foreground">
                        {c().authorName || c().authorType}
                      </Text>
                      <Text class="text-xs text-muted-foreground">{c().body}</Text>
                    </SurfaceCard>
                  )}
                </Each>
              </View>

              <TextField
                label="追加评论"
                value={commentDraft()}
                placeholder="输入反馈给 Captain…"
                onChange={(v) => commentDraft.set(v)}
              />
              <AppButton
                label="发表评论"
                variant="secondary"
                compact
                busy={busy()}
                onPress={() => void handleAddComment(taskAcc().id)}
              />
            </View>
          )}
        </If>
      </ModalSheet>
    </View>
  );
}
