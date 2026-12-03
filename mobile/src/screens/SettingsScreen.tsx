import { Scroll, Text, View, signal } from "nsh";
import { AppSettings as SystemAppSettings } from "nsh/mobile";
import { notificationPermission, requestNotificationAccess } from "../platform/push";
import {
  applyMobileAppearance,
  connectionState,
  disconnectCurrentHost,
  fetchRemoteDevices,
  getActiveHost,
  localAppearance,
  probeRuntime,
  remoteStatus,
  revokeRemoteDevice,
  snapshot,
  updateAppSettings,
  vaultProtectorId,
} from "../store/captainStore";
import type {
  CustomModelConfig,
  CustomModelProtocol,
  ThemePreference,
} from "../types/protocol";
import {
  AppButton,
  ModalSheet,
  NoticeBanner,
  SectionHeader,
  SegmentTabs,
  StatusPill,
  SurfaceCard,
  TextField,
  ToggleRow,
} from "../ui/components";
import { uiTokens } from "../ui/theme";

export interface SettingsScreenProps {
  onSwitchHost: () => void;
}

const APPEARANCE_OPTIONS = [
  { key: "system", label: "跟随系统" },
  { key: "light", label: "浅色" },
  { key: "dark", label: "深色" },
] as const;

function formatProtectorLabel(id: string): { label: string; tone: "success" | "info" | "neutral" } {
  switch (id) {
    case "windows-dpapi":
      return { label: "Windows DPAPI", tone: "success" };
    case "apple-keychain-v1":
      return { label: "iOS Keychain", tone: "success" };
    case "android-keystore-v1":
      return { label: "Android Keystore", tone: "success" };
    case "platform-sealed-v1":
      return { label: "本地密封保护", tone: "info" };
    default:
      return { label: id || "初始化中", tone: "neutral" };
  }
}

export function SettingsScreen(props: SettingsScreenProps) {
  const busy = signal(false);
  const canOpenSystemSettings = signal(false);
  const notice = signal<{ tone: "success" | "danger"; message: string } | null>(null);
  void SystemAppSettings.available()
    .then((ok) => canOpenSystemSettings.set(ok))
    .catch(() => {});
  if (remoteStatus() === null && connectionState() === "connected") {
    void fetchRemoteDevices().catch(() => {});
  }

  // 自定义模型编辑 Modal（远端密钥严格脱敏，留空保留原 Key）
  const editingModel = signal<CustomModelConfig | null>(null);
  const cmName = signal("");
  const cmBaseUrl = signal("");
  const cmModelId = signal("");
  const cmProtocol = signal<CustomModelProtocol>("openai");
  const cmApiKey = signal("");
  const cmClearKey = signal(false);

  const settings = () => snapshot()?.settings;
  const models = () => snapshot()?.models ?? [];
  const devices = () => remoteStatus()?.devices ?? [];
  const onlineIds = () => new Set(remoteStatus()?.onlineDeviceIds ?? []);
  const customModels = () => settings()?.customModels ?? [];

  const handleSaveModel = async () => {
    const target = editingModel();
    if (!target) return;
    if (!cmName().trim() || !cmBaseUrl().trim() || !cmModelId().trim()) {
      notice.set({ tone: "danger", message: "请填写模型名称、Base URL 与 Model ID" });
      return;
    }

    busy.set(true);
    notice.set(null);
    try {
      const updatedEntry: CustomModelConfig = {
        ...target,
        name: cmName().trim(),
        protocol: cmProtocol(),
        baseUrl: cmBaseUrl().trim(),
        modelId: cmModelId().trim(),
        apiKey: cmClearKey() ? "" : cmApiKey().trim(),
        clearApiKey: cmClearKey() || undefined,
      };
      const existing = customModels();
      const idx = existing.findIndex((m) => m.id === target.id);
      const nextList =
        idx >= 0
          ? existing.map((m) => (m.id === target.id ? updatedEntry : m))
          : [...existing, updatedEntry];
      await updateAppSettings({ customModels: nextList });
      editingModel.set(null);
      notice.set({ tone: "success", message: "已加密保存自定义模型配置（未改动之密钥已安全保留）" });
    } catch (err) {
      notice.set({ tone: "danger", message: err instanceof Error ? err.message : String(err) });
    } finally {
      busy.set(false);
    }
  };

  const openEditModel = (model?: CustomModelConfig) => {
    const m: CustomModelConfig = model ?? {
      id: `cm_${Date.now()}`,
      name: "",
      protocol: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "",
      modelId: "",
      enabled: true,
    };
    editingModel.set(m);
    cmName.set(m.name);
    cmBaseUrl.set(m.baseUrl);
    cmModelId.set(m.modelId);
    cmProtocol.set(m.protocol);
    cmApiKey.set("");
    cmClearKey.set(false);
  };

  return (
    <View testID="settings-screen" style={{ flex: 1 }}>
      <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
        <If when={notice()}>
          {(n) => <NoticeBanner tone={n().tone} message={n().message} />}
        </If>

        {/* 1. 手机端外观主题 */}
        <SurfaceCard class="gap-3">
          <SectionHeader title="移动端外观" subtitle="跟随 iOS / Android 深浅色系统设置或手动指定" />
          <SegmentTabs
            options={APPEARANCE_OPTIONS}
            value={localAppearance()}
            onChange={(mode: ThemePreference) => applyMobileAppearance(mode)}
          />
        </SurfaceCard>

        {/* 1.5 本机安全保险库与推送审批通知 */}
        <SurfaceCard class="gap-3">
          <SectionHeader
            title="密钥安全与唤醒通知"
            subtitle="设备静态私钥由硬件级安全存储封装，仅透传无明文推送信号"
            right={
              <StatusPill
                testID="vault-protector-badge"
                label={formatProtectorLabel(vaultProtectorId()).label}
                tone={formatProtectorLabel(vaultProtectorId()).tone}
              />
            }
          />
          <View class="flex-row items-center justify-between gap-2">
            <Text class={uiTokens.caption}>
              通知权限：{notificationPermission()}
            </Text>
            <View class="flex-row gap-2">
              <AppButton
                label="开启审批通知"
                variant="secondary"
                compact
                onPress={() => void requestNotificationAccess()}
                testID="btn-enable-notifications"
              />
              <If when={notificationPermission() === "denied" && canOpenSystemSettings()}>
                <AppButton
                  label="系统设置"
                  variant="outline"
                  compact
                  onPress={() => void SystemAppSettings.open().catch(() => {})}
                />
              </If>
            </View>
          </View>
        </SurfaceCard>

        {/* 2. 当前连接与信任设备管理 */}
        <SurfaceCard class="gap-3">
          <SectionHeader
            title="已绑定移动设备"
            subtitle={`当前电脑：${getActiveHost()?.hostName ?? "-"}`}
            right={
              <AppButton
                testID="btn-refresh-devices"
                label="刷新设备"
                variant="secondary"
                compact
                onPress={() => void fetchRemoteDevices().catch(() => {})}
              />
            }
          />

          <If
            when={devices().length > 0}
            else={<Text class={uiTokens.caption}>暂无已返回设备列表（点击「刷新设备」同步）</Text>}
          >
            <View class="gap-2">
              <Each of={devices()} key={(d) => d.deviceId}>
                {(item) => (
                  <View class="rounded-xl border border-border bg-muted/30 p-3 flex-row items-center justify-between gap-2">
                    <View class="flex-1 gap-0.5">
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-sm font-medium text-foreground">{item().deviceName}</Text>
                        <If when={item().deviceId === getActiveHost()?.deviceId}>
                          <StatusPill label="本机" tone="info" />
                        </If>
                      </View>
                      <Text class={uiTokens.caption}>
                        {item().platform} · {onlineIds().has(item().deviceId) ? "在线" : "离线"}
                      </Text>
                    </View>
                    <AppButton
                      label="吊销"
                      variant="destructive"
                      compact
                      onPress={() => void revokeRemoteDevice(item().deviceId)}
                    />
                  </View>
                )}
              </Each>
            </View>
          </If>

          <AppButton
            label="断开当前会话并切换电脑"
            variant="outline"
            fullWidth
            onPress={() => void disconnectCurrentHost().finally(() => props.onSwitchHost())}
          />
        </SurfaceCard>

        {/* 3. 运行时策略 */}
        <If when={settings()}>
          {(stAcc) => (
            <SurfaceCard class="gap-3">
              <SectionHeader
                title="电脑端运行时与默认策略"
                subtitle="所有修改经 Noise E2EE 实时同步至桌面端"
                right={
                  <AppButton
                    label="探测模型"
                    variant="secondary"
                    compact
                    busy={busy()}
                    onPress={() => {
                      busy.set(true);
                      void probeRuntime(true).finally(() => busy.set(false));
                    }}
                  />
                }
              />

              <ToggleRow
                label="自动唤醒 idle Captain"
                description="收到子任务完结通知时自动唤醒船长继续统筹"
                checked={stAcc().autoWakeCaptain}
                onChange={(checked) => void updateAppSettings({ autoWakeCaptain: checked })}
              />

              <Text class="text-xs font-medium text-muted-foreground">默认模型</Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={models()} key={(m) => m.id}>
                  {(m) => (
                    <AppButton
                      label={m().displayName || m().id}
                      variant={stAcc().defaultModel === m().id ? "primary" : "outline"}
                      compact
                      onPress={() => void updateAppSettings({ defaultModel: m().id })}
                    />
                  )}
                </Each>
              </View>

              <Text class="text-xs font-medium text-muted-foreground">Crew 派遣模式</Text>
              <View class="flex-row gap-2">
                <AppButton
                  label="自动异步 (auto_async)"
                  variant={stAcc().dispatchMode === "auto_async" ? "primary" : "outline"}
                  compact
                  onPress={() => void updateAppSettings({ dispatchMode: "auto_async" })}
                />
                <AppButton
                  label="需先确认 (confirm)"
                  variant={stAcc().dispatchMode === "confirm" ? "primary" : "outline"}
                  compact
                  onPress={() => void updateAppSettings({ dispatchMode: "confirm" })}
                />
              </View>

              <View class="flex-row items-center justify-between pt-1">
                <Text class="text-sm text-foreground">
                  最大并发 Crew：{stAcc().maxConcurrentCrew}
                </Text>
                <View class="flex-row gap-1.5">
                  <AppButton
                    label="-"
                    variant="outline"
                    compact
                    disabled={stAcc().maxConcurrentCrew <= 1}
                    onPress={() =>
                      void updateAppSettings({ maxConcurrentCrew: Math.max(1, stAcc().maxConcurrentCrew - 1) })
                    }
                  />
                  <AppButton
                    label="+"
                    variant="outline"
                    compact
                    disabled={stAcc().maxConcurrentCrew >= 12}
                    onPress={() =>
                      void updateAppSettings({ maxConcurrentCrew: Math.min(12, stAcc().maxConcurrentCrew + 1) })
                    }
                  />
                </View>
              </View>
            </SurfaceCard>
          )}
        </If>

        {/* 4. 自定义模型（严格密钥脱敏展示） */}
        <SurfaceCard class="gap-3">
          <SectionHeader
            title="自定义模型（密钥脱敏同步）"
            subtitle="远端仅展示掩码提示，原 API Key 永不离开电脑"
            right={
              <AppButton label="新增模型" variant="secondary" compact onPress={() => openEditModel()} />
            }
          />

          <If
            when={customModels().length > 0}
            else={<Text class={uiTokens.caption}>尚未配置自定义模型端点</Text>}
          >
            <View class="gap-2">
              <Each of={customModels()} key={(m) => m.id}>
                {(item) => (
                  <View
                    testID={`custom-model-card-${item().id}`}
                    class="rounded-xl border border-border bg-muted/30 p-3 gap-1.5"
                  >
                    <View class="flex-row items-center justify-between gap-2">
                      <Text class="text-sm font-semibold text-foreground">{item().name}</Text>
                      <StatusPill
                        label={item().hasApiKey ? item().apiKeyHint || "已配置密钥" : "无密钥"}
                        tone={item().hasApiKey ? "success" : "neutral"}
                      />
                    </View>
                    <Text class="text-xs font-mono text-muted-foreground">
                      {item().protocol} · {item().modelId} · {item().baseUrl}
                    </Text>
                    <View class="flex-row justify-end pt-1">
                      <AppButton label="编辑" variant="outline" compact onPress={() => openEditModel(item())} />
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </SurfaceCard>
      </Scroll>

      {/* 编辑自定义模型弹窗 */}
      <ModalSheet
        open={Boolean(editingModel())}
        title="配置自定义模型"
        onClose={() => editingModel.set(null)}
        footer={
          <>
            <AppButton label="取消" variant="outline" compact onPress={() => editingModel.set(null)} />
            <AppButton label="保存" variant="primary" compact busy={busy()} onPress={() => void handleSaveModel()} />
          </>
        }
      >
        <TextField label="显示名称" value={cmName()} placeholder="DeepSeek V3" onChange={(v) => cmName.set(v)} />
        <View class="flex-row gap-2">
          <AppButton
            label="OpenAI 兼容"
            variant={cmProtocol() === "openai" ? "primary" : "outline"}
            compact
            onPress={() => cmProtocol.set("openai")}
          />
          <AppButton
            label="Anthropic 兼容"
            variant={cmProtocol() === "anthropic" ? "primary" : "outline"}
            compact
            onPress={() => cmProtocol.set("anthropic")}
          />
        </View>
        <TextField label="Base URL" value={cmBaseUrl()} onChange={(v) => cmBaseUrl.set(v)} />
        <TextField label="Model ID" value={cmModelId()} onChange={(v) => cmModelId.set(v)} />
        <TextField
          label="API Key（留空将自动保留电脑端现有密钥）"
          value={cmApiKey()}
          masked
          placeholder={
            editingModel()?.hasApiKey
              ? `已保留 (${editingModel()?.apiKeyHint || "已配置"})`
              : "输入新 API Key"
          }
          onChange={(v) => cmApiKey.set(v)}
        />
        <If when={editingModel()?.hasApiKey}>
          <ToggleRow
            label="清空已有 API Key"
            checked={cmClearKey()}
            onChange={(checked) => cmClearKey.set(checked)}
          />
        </If>
      </ModalSheet>
    </View>
  );
}
