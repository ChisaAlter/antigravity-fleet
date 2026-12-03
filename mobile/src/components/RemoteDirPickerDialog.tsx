import { Text, View, effect, signal } from "nsh";
import { browseHostDir } from "../store/captainStore";
import type { HostBrowseResult } from "../types/protocol";
import {
  AppButton,
  ModalSheet,
  NoticeBanner,
  StatusPill,
  SurfaceCard,
} from "../ui/components";
import { uiTokens } from "../ui/theme";

export interface RemoteDirPickerDialogProps {
  open: boolean;
  initialPath?: string;
  title?: string;
  onSelect: (path: string) => void;
  onClose: () => void;
}

export function RemoteDirPickerDialog(props: RemoteDirPickerDialogProps) {
  const loading = signal(false);
  const error = signal("");
  const browseResult = signal<HostBrowseResult | null>(null);

  const loadPath = async (targetPath?: string) => {
    loading.set(true);
    error.set("");
    try {
      const res = await browseHostDir(targetPath);
      browseResult.set(res);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    if (props.open) {
      void loadPath(props.initialPath);
    }
  });

  const curPath = () => browseResult()?.path ?? "";

  return (
    <ModalSheet
      testID="remote-dir-picker-dialog"
      open={props.open}
      title={props.title ?? "选择电脑端工作目录"}
      onClose={props.onClose}
      footer={
        <>
          <AppButton label="取消" variant="outline" compact onPress={props.onClose} />
          <AppButton
            label="选择当前目录"
            variant="primary"
            compact
            disabled={!curPath() || browseResult()?.selectable === false}
            onPress={() => {
              const p = curPath();
              if (p) {
                props.onSelect(p);
                props.onClose();
              }
            }}
            testID="btn-confirm-remote-dir"
          />
        </>
      }
    >
      <If when={error()}>
        {(msg) => <NoticeBanner tone="danger" title="浏览目录失败" message={msg()} />}
      </If>

      <If when={browseResult()?.roots && browseResult()!.roots.length > 0}>
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-muted-foreground">快捷根目录</Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={browseResult()!.roots} key={(r) => r.path}>
              {(item) => (
                <AppButton
                  label={item().label || item().path}
                  variant="secondary"
                  compact
                  onPress={() => void loadPath(item().path)}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      <SurfaceCard class="p-3 gap-2">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-mono text-foreground flex-1" style={{ numberOfLines: 2 }}>
            {curPath() || (loading() ? "正在加载电脑目录…" : "根目录")}
          </Text>
          <If when={browseResult()?.parentPath}>
            {(parent) => (
              <AppButton
                label="上级"
                variant="outline"
                compact
                onPress={() => void loadPath(parent())}
                testID="btn-dir-parent"
              />
            )}
          </If>
        </View>
      </SurfaceCard>

      <View class="gap-1.5">
        <If
          when={browseResult()?.entries && browseResult()!.entries.length > 0}
          else={
            <Text class={uiTokens.caption}>
              {loading() ? "正在读取目录内容…" : "当前目录下没有更多子文件夹"}
            </Text>
          }
        >
          <Each of={browseResult()!.entries.filter((e) => e.isDir)} key={(e) => e.path}>
            {(item) => (
              <SurfaceCard class="p-2.5 flex-row items-center justify-between gap-2">
                <View class="flex-1 gap-0.5">
                  <Text class="text-sm font-medium text-foreground">{item().name}</Text>
                  <If when={item().isGit}>
                    <StatusPill label="Git 仓库" tone="success" />
                  </If>
                </View>
                <View class="flex-row gap-1.5">
                  <AppButton
                    label="进入"
                    variant="ghost"
                    compact
                    onPress={() => void loadPath(item().path)}
                  />
                  <If when={item().selectable}>
                    <AppButton
                      label="选中"
                      variant="secondary"
                      compact
                      onPress={() => {
                        props.onSelect(item().path);
                        props.onClose();
                      }}
                    />
                  </If>
                </View>
              </SurfaceCard>
            )}
          </Each>
        </If>
      </View>
    </ModalSheet>
  );
}
