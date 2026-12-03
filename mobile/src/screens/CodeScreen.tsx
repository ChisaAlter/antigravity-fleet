import { Image, Scroll, Text, View, signal } from "nsh";
import { AlertDialog, DiffView, TextView } from "nsh/base";
import {
  discardWorktree,
  getCaptainsList,
  getGitDiff,
  getWorkspacesList,
  getWorktreesList,
  listDriveFiles,
  listSkills,
  listWorkspaceFiles,
  mergeWorktree,
  readDriveFile,
  readFilePreview,
  readSkill,
  rebaseWorktree,
  reviewWorktree,
  writeDriveFile,
} from "../store/captainStore";
import type {
  DriveFileInfo,
  FilePreviewResult,
  SkillCatalogItem,
  WorkspaceFileEntry,
  WorktreeRecord,
} from "../types/protocol";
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

const CODE_TABS = [
  { key: "worktrees", label: "Worktrees", testID: "code-tab-worktrees" },
  { key: "files", label: "工作区文件", testID: "code-tab-files" },
  { key: "knowledge", label: "Drive / Skills", testID: "code-tab-knowledge" },
] as const;

type CodeTabKey = (typeof CODE_TABS)[number]["key"];

function reviewTone(st?: string): BadgeTone {
  switch (st) {
    case "passed":
      return "success";
    case "running":
      return "info";
    case "issues":
      return "warning";
    default:
      return "neutral";
  }
}

function resolveWorkspaceFilePath(root: string, entryPath: string): string {
  const trimmed = entryPath.trim();
  if (!trimmed) return root;
  if (/^(?:[a-zA-Z]:[\\/]|\\\\|\/)/.test(trimmed)) {
    return trimmed;
  }
  const sep = root.includes("\\") ? "\\" : "/";
  const normalizedRoot = root.replace(/[\\/]+$/, "");
  const normalizedRel = trimmed.replace(/^[\\/]+/, "").replace(/[\\/]+/g, sep);
  return normalizedRoot ? `${normalizedRoot}${sep}${normalizedRel}` : normalizedRel;
}

export function CodeScreen() {
  const activeTab = signal<CodeTabKey>("worktrees");
  const errorMsg = signal("");
  const busy = signal(false);

  // Diff modal
  const diffTitle = signal("");
  const diffPatch = signal<string | null>(null);

  // Files state
  const selectedWorkspace = signal("");
  const filesRoot = signal("");
  const fileQuery = signal("");
  const filesList = signal<WorkspaceFileEntry[]>([]);
  const filePreview = signal<FilePreviewResult | null>(null);

  // Drive & Skills state
  const selectedCaptainId = signal("");
  const driveFiles = signal<DriveFileInfo[]>([]);
  const skillsList = signal<SkillCatalogItem[]>([]);
  const editingDrivePath = signal<string | null>(null);
  const editingDriveContent = signal("");
  const viewingSkill = signal<{ title: string; content: string } | null>(null);

  const worktrees = () => getWorktreesList();
  const workspaces = () => getWorkspacesList();
  const captains = () => getCaptainsList();

  const effectiveWorkspace = () => selectedWorkspace() || workspaces()[0]?.path || "";
  const effectiveCaptain = () => selectedCaptainId() || captains()[0]?.jamId || "";

  const handleViewWorktreeDiff = async (wt: WorktreeRecord) => {
    busy.set(true);
    errorMsg.set("");
    try {
      const diff = await getGitDiff({ worktreeId: wt.id });
      diffTitle.set(`分支变更 · ${wt.branch}`);
      diffPatch.set(diff.unifiedDiff || "(暂无未提交变更)");
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleViewRepoDiff = async () => {
    const ws = effectiveWorkspace();
    if (!ws) return;
    busy.set(true);
    errorMsg.set("");
    try {
      const diff = await getGitDiff({ path: ws });
      diffTitle.set(`主工作区变更 · ${diff.branch || ws}`);
      diffPatch.set(diff.unifiedDiff || "(工作区干净)");
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleMerge = async (wt: WorktreeRecord) => {
    busy.set(true);
    errorMsg.set("");
    try {
      const res = await mergeWorktree(wt.id, "squash", false);
      if (res.reviewBlocked) {
        const confirm = await AlertDialog.show({
          title: "独立审查尚未通过",
          description: res.message || "该分支审查未全部通过，是否仍然强制合并？",
          actions: [
            { id: "cancel", label: "取消", role: "cancel" },
            { id: "force", label: "强制合并", role: "destructive" },
          ],
        });
        if (confirm.action === "force") {
          await mergeWorktree(wt.id, "squash", true);
        }
      }
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const handleDiscard = async (wt: WorktreeRecord) => {
    const confirm = await AlertDialog.show({
      title: `丢弃分支 ${wt.branch}`,
      description: "丢弃后将清理独立 Worktree 目录，未合并修改无法恢复。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "discard", label: "确认丢弃", role: "destructive" },
      ],
    });
    if (confirm.action !== "discard") return;
    await discardWorktree(wt.id);
  };

  const loadFiles = async () => {
    const ws = effectiveWorkspace();
    if (!ws) {
      errorMsg.set("当前没有可用的工作区目录");
      return;
    }
    busy.set(true);
    errorMsg.set("");
    try {
      const res = await listWorkspaceFiles({
        path: ws,
        query: fileQuery().trim() || undefined,
        limit: 80,
      });
      filesRoot.set(res.root || ws);
      filesList.set(res.files ?? []);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const openFile = async (entry: WorkspaceFileEntry) => {
    if (entry.isDir) return;
    busy.set(true);
    errorMsg.set("");
    try {
      const targetPath = resolveWorkspaceFilePath(filesRoot() || effectiveWorkspace(), entry.path);
      const res = await readFilePreview(targetPath);
      filePreview.set(res);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const loadKnowledge = async () => {
    const cid = effectiveCaptain();
    busy.set(true);
    errorMsg.set("");
    try {
      if (cid) {
        const dRes = await listDriveFiles(cid);
        driveFiles.set(dRes.files ?? []);
      }
      const sList = await listSkills(cid || undefined);
      skillsList.set(sList);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const openDrive = async (file: DriveFileInfo) => {
    const cid = effectiveCaptain();
    if (!cid || file.isDir) return;
    busy.set(true);
    try {
      const content = await readDriveFile(cid, file.path);
      editingDrivePath.set(file.path);
      editingDriveContent.set(content);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const saveDrive = async () => {
    const cid = effectiveCaptain();
    const p = editingDrivePath();
    if (!cid || !p) return;
    busy.set(true);
    try {
      await writeDriveFile(cid, p, editingDriveContent());
      editingDrivePath.set(null);
      await loadKnowledge();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  const openSkill = async (skill: SkillCatalogItem) => {
    busy.set(true);
    try {
      const content = await readSkill(skill.source, skill.name, effectiveCaptain() || undefined);
      viewingSkill.set({ title: skill.name, content });
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID="code-screen" style={{ flex: 1 }}>
      <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
        <SegmentTabs
          options={CODE_TABS}
          value={activeTab()}
          onChange={(tab) => {
            activeTab.set(tab);
            if (tab === "files" && filesList().length === 0) void loadFiles();
            if (tab === "knowledge" && skillsList().length === 0) void loadKnowledge();
          }}
        />

        <If when={errorMsg()}>
          {(msg) => <NoticeBanner tone="danger" message={msg()} />}
        </If>

        {/* 1. Worktrees & Git Diff */}
        <If when={activeTab() === "worktrees"}>
          <View class="gap-3">
            <SectionHeader
              title="Git Worktree 与审查交付"
              subtitle={`共 ${worktrees().length} 个隔离分支`}
              right={
                <If when={effectiveWorkspace()}>
                  <AppButton
                    label="主仓库 Diff"
                    variant="secondary"
                    compact
                    onPress={() => void handleViewRepoDiff()}
                    testID="btn-repo-diff"
                  />
                </If>
              }
            />

            <If
              when={worktrees().length > 0}
              else={
                <EmptyState
                  testID="empty-worktrees-state"
                  title="暂无活跃 Git Worktree"
                  description="当 Crew 使用隔离分支修改代码时，可在此预览 Diff、发起审查、变基或一键合并。"
                />
              }
            >
              <Each of={worktrees()} key={(w) => w.id}>
                {(item) => (
                  <SurfaceCard testID={`worktree-card-${item().id}`} class="gap-3">
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-sm font-mono font-semibold text-foreground flex-1">
                        {item().branch}
                      </Text>
                      <StatusPill label={item().reviewStatus ?? "none"} tone={reviewTone(item().reviewStatus)} />
                    </View>
                    <Text class={uiTokens.caption} style={{ numberOfLines: 1 }}>
                      基线：{item().baseBranch || "main"} · {item().wtPath}
                    </Text>
                    <View class="flex-row flex-wrap gap-1.5">
                      <AppButton
                        label="查看 Diff"
                        variant="primary"
                        compact
                        busy={busy()}
                        onPress={() => void handleViewWorktreeDiff(item())}
                        testID={`btn-wt-diff-${item().id}`}
                      />
                      <AppButton
                        label="Thermos 审查"
                        variant="secondary"
                        compact
                        onPress={() => void reviewWorktree(item().id, "thermos")}
                      />
                      <AppButton
                        label="合并"
                        variant="outline"
                        compact
                        onPress={() => void handleMerge(item())}
                      />
                      <AppButton
                        label="变基"
                        variant="outline"
                        compact
                        onPress={() => void rebaseWorktree(item().id)}
                      />
                      <AppButton
                        label="丢弃"
                        variant="destructive"
                        compact
                        onPress={() => void handleDiscard(item())}
                      />
                    </View>
                  </SurfaceCard>
                )}
              </Each>
            </If>
          </View>
        </If>

        {/* 2. 工作区文件预览 */}
        <If when={activeTab() === "files"}>
          <View class="gap-3">
            <SectionHeader
              title="工作区文件浏览器"
              subtitle={effectiveWorkspace() || "请选择或配置工作区"}
            />

            <If when={workspaces().length > 1}>
              <Scroll horizontal scrollbar={false} contentClass="flex-row items-center gap-1.5">
                <Each of={workspaces()} key={(w) => w.path}>
                  {(item) => (
                    <AppButton
                      label={item().name || item().path}
                      variant={effectiveWorkspace() === item().path ? "primary" : "outline"}
                      compact
                      onPress={() => {
                        selectedWorkspace.set(item().path);
                        void loadFiles();
                      }}
                    />
                  )}
                </Each>
              </Scroll>
            </If>

            <View class="flex-row items-end gap-2">
              <View class="flex-1">
                <TextField
                  value={fileQuery()}
                  placeholder="筛选文件名或路径…"
                  onChange={(v) => fileQuery.set(v)}
                  onSubmit={() => void loadFiles()}
                />
              </View>
              <AppButton label="读取" variant="secondary" compact busy={busy()} onPress={() => void loadFiles()} />
            </View>

            <View class="gap-2">
              <Each of={filesList().filter((f) => !f.isDir)} key={(f) => f.path}>
                {(item) => (
                  <SurfaceCard class="p-3 flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-mono text-foreground flex-1" style={{ numberOfLines: 1 }}>
                      {item().path}
                    </Text>
                    <AppButton label="预览" variant="outline" compact onPress={() => void openFile(item())} />
                  </SurfaceCard>
                )}
              </Each>
            </View>
          </View>
        </If>

        {/* 3. Drive 与 Skills */}
        <If when={activeTab() === "knowledge"}>
          <View class="gap-3">
            <SectionHeader
              title="Captain Drive & Skills"
              subtitle="远程读写项目笔记与技能手册"
              right={
                <AppButton label="刷新" variant="secondary" compact busy={busy()} onPress={() => void loadKnowledge()} />
              }
            />

            <If when={captains().length > 0}>
              <Scroll horizontal scrollbar={false} contentClass="flex-row items-center gap-1.5">
                <Each of={captains()} key={(c) => c.jamId}>
                  {(item) => (
                    <AppButton
                      label={item().alias}
                      variant={effectiveCaptain() === item().jamId ? "primary" : "outline"}
                      compact
                      onPress={() => {
                        selectedCaptainId.set(item().jamId);
                        void loadKnowledge();
                      }}
                    />
                  )}
                </Each>
              </Scroll>
            </If>

            <Text class={uiTokens.sectionTitle}>Drive 文档 ({driveFiles().length})</Text>
            <View class="gap-2">
              <Each of={driveFiles().filter((d) => !d.isDir)} key={(d) => d.path}>
                {(item) => (
                  <SurfaceCard class="p-3 flex-row items-center justify-between gap-2">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-xs font-mono text-foreground">{item().path}</Text>
                      <Text class={uiTokens.caption}>{item().category} · {item().size} B</Text>
                    </View>
                    <AppButton label="打开/编辑" variant="outline" compact onPress={() => void openDrive(item())} />
                  </SurfaceCard>
                )}
              </Each>
            </View>

            <Text class={uiTokens.sectionTitle}>可用 Skills ({skillsList().length})</Text>
            <View class="gap-2">
              <Each of={skillsList()} key={(s) => `${s.source}:${s.name}`}>
                {(item) => (
                  <SurfaceCard class="p-3 flex-row items-center justify-between gap-2">
                    <View class="flex-1 gap-0.5">
                      <Text class="text-sm font-medium text-foreground">{item().name}</Text>
                      <If when={item().description}>
                        {(desc) => (
                          <Text class={uiTokens.caption} style={{ numberOfLines: 1 }}>
                            {desc()}
                          </Text>
                        )}
                      </If>
                    </View>
                    <AppButton label="查看" variant="ghost" compact onPress={() => void openSkill(item())} />
                  </SurfaceCard>
                )}
              </Each>
            </View>
          </View>
        </If>
      </Scroll>

      {/* 原生 Diff 预览弹窗 */}
      <ModalSheet
        testID="modal-diff-viewer"
        open={diffPatch() !== null}
        title={diffTitle() || "代码变更 Diff"}
        onClose={() => diffPatch.set(null)}
      >
        <View class="h-80 rounded-xl border border-border overflow-hidden">
          <DiffView
            patch={diffPatch()}
            layout="unified"
            softWrap
            class="flex-1"
          />
        </View>
      </ModalSheet>

      {/* 文件预览弹窗 */}
      <ModalSheet
        open={Boolean(filePreview())}
        title={filePreview()?.name ?? "文件预览"}
        onClose={() => filePreview.set(null)}
      >
        <If when={filePreview()}>
          {(fpAcc) => (
            <View class="gap-2">
              <Text class={uiTokens.caption}>{fpAcc().path} · {fpAcc().size} B</Text>
              <If when={fpAcc().isImage && fpAcc().data}>
                <Image
                  src={`data:${fpAcc().mimeType};base64,${fpAcc().data}`}
                  class="w-full h-56 rounded-xl"
                />
              </If>
              <If when={fpAcc().text !== undefined}>
                <TextView markdown={`\`\`\`\n${fpAcc().text}\n\`\`\``} selectable class="text-xs text-foreground" />
              </If>
            </View>
          )}
        </If>
      </ModalSheet>

      {/* Drive 编辑弹窗 */}
      <ModalSheet
        open={Boolean(editingDrivePath())}
        title={`编辑 Drive · ${editingDrivePath() ?? ""}`}
        onClose={() => editingDrivePath.set(null)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => editingDrivePath.set(null)} />
            <AppButton label="保存到电脑" variant="primary" compact busy={busy()} onPress={() => void saveDrive()} />
          </>
        }
      >
        <TextField
          value={editingDriveContent()}
          multiline
          onChange={(v) => editingDriveContent.set(v)}
        />
      </ModalSheet>

      {/* Skill 文档弹窗 */}
      <ModalSheet
        open={Boolean(viewingSkill())}
        title={`Skill · ${viewingSkill()?.title ?? ""}`}
        onClose={() => viewingSkill.set(null)}
      >
        <If when={viewingSkill()}>
          {(sk) => <TextView markdown={sk().content} selectable class="text-xs text-foreground" />}
        </If>
      </ModalSheet>
    </View>
  );
}
