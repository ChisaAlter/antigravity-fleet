import { Scroll, Text, View, effect, signal } from "nsh";
import { captureQrImageBytes, isCameraAvailable, pickQrImageBytes } from "../platform/camera";
import {
  connectToHost,
  decodeQrAndPreview,
  pairState,
  previewPairingUri,
  resetPairingFlow,
  startPairingHandshake,
} from "../store/captainStore";
import {
  AppButton,
  NoticeBanner,
  SectionHeader,
  StatusPill,
  SurfaceCard,
  TextField,
} from "../ui/components";
import { uiTokens } from "../ui/theme";

export interface PairScreenProps {
  onPairedAndConnect: (hostId: string) => void;
  onBack: () => void;
}

export function PairScreen(props: PairScreenProps) {
  const uriDraft = signal(pairState().rawUri || "");
  const deviceAlias = signal("");
  const cameraReady = signal(false);

  let lastIncomingRaw = pairState().rawUri;
  effect(() => {
    const incoming = pairState().rawUri;
    if (incoming !== lastIncomingRaw) {
      lastIncomingRaw = incoming;
      if (incoming) {
        uriDraft.set(incoming);
      }
    }
  });

  void isCameraAvailable().then((ok) => cameraReady.set(ok));

  const handleScanCamera = async () => {
    try {
      const bytes = await captureQrImageBytes();
      if (!bytes) return;
      const ok = await decodeQrAndPreview(bytes);
      if (ok && pairState().rawUri) {
        uriDraft.set(pairState().rawUri);
      }
    } catch (err) {
      pairState.set({
        stage: "error",
        rawUri: uriDraft(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handlePickQrPhoto = async () => {
    try {
      const bytes = await pickQrImageBytes();
      if (!bytes) return;
      const ok = await decodeQrAndPreview(bytes);
      if (ok && pairState().rawUri) {
        uriDraft.set(pairState().rawUri);
      }
    } catch (err) {
      pairState.set({
        stage: "error",
        rawUri: uriDraft(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleParseManualUri = () => {
    previewPairingUri(uriDraft());
  };

  const handleStartPair = async () => {
    const rec = await startPairingHandshake(deviceAlias());
    if (rec) {
      await connectToHost(rec.hostId);
      props.onPairedAndConnect(rec.hostId);
    }
  };

  const state = () => pairState();
  const isWaitingApproval = () => state().stage === "awaiting_approval";
  const isHandshaking = () => state().stage === "handshaking";

  return (
    <Scroll style={{ flex: 1 }} contentClass="px-4 py-4 gap-4">
      <SurfaceCard class="gap-3">
        <SectionHeader
          title="配对电脑（Noise_XXpsk0 端到端加密）"
          subtitle="请扫描电脑端 Whitehole 弹出的 180 秒配对二维码，或直接粘贴 agycap://pair?... 链接。"
        />

        <View class="flex-row gap-2">
          <If when={cameraReady()}>
            <AppButton
              label="相机扫码"
              variant="primary"
              compact
              onPress={() => void handleScanCamera()}
              testID="btn-camera-scan"
            />
          </If>
          <AppButton
            label="相册选择二维码"
            variant={cameraReady() ? "secondary" : "primary"}
            compact
            onPress={() => void handlePickQrPhoto()}
            testID="btn-pick-qr"
          />
          <AppButton
            label="重置"
            variant="ghost"
            compact
            onPress={() => {
              uriDraft.set("");
              resetPairingFlow();
            }}
            testID="btn-reset-pair"
          />
        </View>
      </SurfaceCard>

      <SurfaceCard class="gap-3">
        <TextField
          testID="input-pair-uri"
          label="配对 URI（agycap://pair?...）"
          value={uriDraft()}
          placeholder="粘贴电脑端复制的 agycap://pair?v=1&..."
          multiline
          onChange={(next) => uriDraft.set(next)}
          hint="所有密钥握手均在本地 Rust Noise 引擎内完成，中继仅透传密文。"
        />

        <AppButton
          label="解析并校验配对信息"
          variant="secondary"
          fullWidth
          disabled={isHandshaking() || isWaitingApproval()}
          onPress={handleParseManualUri}
          testID="btn-parse-uri"
        />
      </SurfaceCard>

      <If when={state().stage === "error" && state().error}>
        <NoticeBanner
          testID="pair-error-banner"
          tone="danger"
          title="配对校验失败"
          message={state().error!}
        />
      </If>

      <If when={state().parsed && !isWaitingApproval()}>
        <SurfaceCard testID="pair-preview-card" class="gap-3">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">
              {state().parsed!.hostName}
            </Text>
            <StatusPill label="链接有效" tone="success" />
          </View>
          <Text class={uiTokens.caption}>中继服务器：{state().parsed!.relayUrl}</Text>
          <Text class="text-xs font-mono text-muted-foreground">
            主机标识：{state().parsed!.hostId}
          </Text>
          <TextField
            testID="input-device-alias"
            label="手机备注名称（电脑端审批弹窗可见）"
            value={deviceAlias()}
            placeholder="例如：主人的 iPhone（留空使用默认名称）"
            onChange={(next) => deviceAlias.set(next)}
          />
          <AppButton
            label={isHandshaking() ? "正在发起加密握手" : "开始端到端配对"}
            variant="primary"
            fullWidth
            busy={isHandshaking()}
            onPress={() => void handleStartPair()}
            testID="btn-start-pairing"
          />
        </SurfaceCard>
      </If>

      <If when={isWaitingApproval()}>
        <SurfaceCard testID="pair-sas-card" class="gap-3 items-center py-6">
          <StatusPill label="等待电脑端确认" tone="warning" />
          <Text class="text-sm font-medium text-foreground text-center">
            请核对电脑弹窗与下方 6 位安全校验码一致：
          </Text>
          <Text
            testID="pair-sas-digits"
            class="text-3xl font-bold font-mono tracking-widest text-primary py-2"
          >
            {state().sas ?? "------"}
          </Text>
          <Text class="text-xs text-muted-foreground text-center">
            在电脑点击「确认信任设备」后将自动切入 1-RTT Noise_IK 安全通道。
          </Text>
          <AppButton
            label="取消等待"
            variant="destructive"
            compact
            onPress={() => resetPairingFlow()}
            testID="btn-cancel-sas"
          />
        </SurfaceCard>
      </If>

      <AppButton label="返回电脑列表" variant="outline" fullWidth onPress={props.onBack} testID="btn-back-hosts" />
    </Scroll>
  );
}
