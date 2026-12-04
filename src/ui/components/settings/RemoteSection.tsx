import React, { useEffect, useState } from 'react';
import {
  type ActivePairingInfo,
  type PairedDevice,
  type RemoteStatus,
} from '../../../shared/protocol';
import { bridge } from '../../bridge';
import { copyTextSafe } from '../../utils/dom';
import {
  IconCheck,
  IconClose,
  IconCopy,
  IconRefresh,
  IconShield,
  IconTrash,
} from '../Icons';
import { useToast } from '../Toast';
import { ModalDialog } from '../ModalDialog';

export const DEFAULT_OFFICIAL_RELAY_URL = 'wss://relay.whitehole.bot/ws';

export interface RemoteSectionProps {
  remoteStatus: RemoteStatus | null;
}

function relayStateBadge(status: RemoteStatus | null): { cls: string; label: string } {
  if (!status || !status.enabled) {
    return { cls: 'badge', label: '未启用' };
  }
  switch (status.relayState) {
    case 'connected':
      return {
        cls: 'badge success',
        label:
          status.activeConnections > 0
            ? `已连接中继 · ${status.activeConnections} 台在线`
            : '已连接中继 · 待机中',
      };
    case 'connecting':
      return { cls: 'badge warning', label: '正在连接中继…' };
    case 'suspended':
      return { cls: 'badge warning', label: '系统休眠中' };
    case 'error':
      return { cls: 'badge danger', label: '连接异常（重连中）' };
    default:
      return { cls: 'badge', label: '未启用' };
  }
}

function formatIsoBrief(raw?: string): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function platformLabel(p: string): string {
  switch ((p || '').toLowerCase()) {
    case 'ios':
      return 'iOS';
    case 'android':
      return 'Android';
    case 'macos':
      return 'macOS';
    case 'windows':
      return 'Windows';
    default:
      return p || 'Mobile';
  }
}

export const RemoteSection: React.FC<RemoteSectionProps> = React.memo(({ remoteStatus }) => {
  const toast = useToast();
  const [relayUrlInput, setRelayUrlInput] = useState(
    remoteStatus?.relayUrl || DEFAULT_OFFICIAL_RELAY_URL,
  );
  const [hostNameInput, setHostNameInput] = useState(remoteStatus?.hostName || '');
  const [relayDirty, setRelayDirty] = useState(false);
  const [busyConfig, setBusyConfig] = useState(false);
  const [busyPair, setBusyPair] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  const [feedback, setFeedback] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);

  useEffect(() => {
    if (!remoteStatus) {
      void bridge.getRemoteStatus().catch(() => undefined);
    }
  }, [remoteStatus]);

  useEffect(() => {
    if (!remoteStatus || relayDirty) return;
    setRelayUrlInput(remoteStatus.relayUrl || DEFAULT_OFFICIAL_RELAY_URL);
    setHostNameInput(remoteStatus.hostName || '');
  }, [remoteStatus, relayDirty]);

  const activePairing = remoteStatus?.activePairing ?? null;

  useEffect(() => {
    if (!activePairing) return;
    setNowSec(Math.floor(Date.now() / 1000));
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activePairing?.pairId, activePairing?.expiresUnix]);

  const badge = relayStateBadge(remoteStatus);
  const enabled = Boolean(remoteStatus?.enabled);
  const onlineSet = new Set(remoteStatus?.onlineDeviceIds ?? []);
  const devices: PairedDevice[] = remoteStatus?.devices ?? [];
  const remainingSec = activePairing
    ? Math.max(0, activePairing.expiresUnix - nowSec)
    : 0;

  const handleToggleEnabled = async (next: boolean) => {
    setBusyConfig(true);
    setFeedback(null);
    try {
      await bridge.updateRemoteConfig({ enabled: next });
      toast.success(next ? '已开启手机端远控连接' : '已关闭手机端远控连接');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: 'error', text: msg });
      toast.error(`切换失败：${msg}`);
    } finally {
      setBusyConfig(false);
    }
  };

  const handleToggleOption = async (
    field: 'closeToTray' | 'keepAwakeWhileActive',
    val: boolean,
  ) => {
    setBusyConfig(true);
    setFeedback(null);
    try {
      await bridge.updateRemoteConfig({ [field]: val });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`保存选项失败：${msg}`);
    } finally {
      setBusyConfig(false);
    }
  };

  const handleApplyEndpoint = async (e?: React.FormEvent) => {
    e?.preventDefault();
    setBusyConfig(true);
    setFeedback(null);
    try {
      await bridge.updateRemoteConfig({
        relayUrl: relayUrlInput.trim() || DEFAULT_OFFICIAL_RELAY_URL,
        hostName: hostNameInput.trim(),
      });
      setRelayDirty(false);
      setFeedback({ tone: 'ok', text: '中继地址与电脑名称已保存并生效' });
      toast.success('远程连接设置已保存');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: 'error', text: msg });
    } finally {
      setBusyConfig(false);
    }
  };

  const handleStartPairing = async () => {
    setBusyPair(true);
    setFeedback(null);
    try {
      await bridge.startRemotePairing(180);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFeedback({ tone: 'error', text: msg });
      toast.error(`生成配对码失败：${msg}`);
    } finally {
      setBusyPair(false);
    }
  };

  const handleCancelPairing = async () => {
    setBusyPair(true);
    try {
      await bridge.cancelRemotePairing();
    } finally {
      setBusyPair(false);
    }
  };

  const handleCopyPairUri = async (uri: string) => {
    const ok = await copyTextSafe(uri);
    if (ok) {
      toast.success('已复制配对链接到剪贴板');
    } else {
      toast.error('无法自动复制，请手动选择复制');
    }
  };

  const handleRevoke = async (dev: PairedDevice) => {
    setRevokingId(dev.deviceId);
    try {
      await bridge.revokeRemoteDevice(dev.deviceId);
      toast.success(`已解绑并踢出设备「${dev.deviceName}」`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      toast.error(`解绑失败：${msg}`);
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <div className="capy-settings-stack">
      {/* 1. 手机端远控与中继设置 */}
      <div className="capy-settings-group-block">
        <div className="capy-settings-group-label-row">
          <h2 className="capy-settings-group-title">手机端端到端加密远控</h2>
          <span className={badge.cls}>{badge.label}</span>
        </div>

        <div className="capy-settings-group-bleed">
          <div className="capy-settings-group">
            <label className="capy-settings-row is-clickable">
              <div className="capy-settings-row-info">
                <div className="capy-settings-row-title">启用手机端远控连接</div>
                <div className="capy-settings-row-desc">
                  采用 Noise 端到端加密协议转发指令，中继服务器不留存任何聊天记录
                </div>
              </div>
              <div className="capy-settings-row-control">
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={busyConfig}
                  checked={enabled}
                  onChange={(e) => void handleToggleEnabled(e.target.checked)}
                />
              </div>
            </label>

            {((remoteStatus?.relayError && enabled && remoteStatus.relayState === 'error') ||
              feedback) && (
              <div className="capy-settings-row is-stacked">
                {remoteStatus?.relayError && enabled && remoteStatus.relayState === 'error' && (
                  <div className="error-banner">{remoteStatus.relayError}</div>
                )}

                {feedback && (
                  <div
                    className={
                      feedback.tone === 'error'
                        ? 'error-banner'
                        : 'capy-inline-feedback is-ok'
                    }
                  >
                    {feedback.text}
                  </div>
                )}
              </div>
            )}

            <div className="capy-settings-row is-stacked">
              <form onSubmit={(e) => void handleApplyEndpoint(e)} className="capy-settings-stack" style={{ gap: 10 }}>
                <div className="form-label">
                  <span>中继服务器地址（支持官方托管或填写自建 <code>relay/</code> 地址）</span>
                  <div className="capy-settings-inline-row">
                    <input
                      className="field-input is-code"
                      style={{ flex: '1 1 260px' }}
                      value={relayUrlInput}
                      onChange={(e) => {
                        setRelayUrlInput(e.target.value);
                        setRelayDirty(true);
                        setFeedback(null);
                      }}
                      placeholder={DEFAULT_OFFICIAL_RELAY_URL}
                    />
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={busyConfig || relayUrlInput.trim() === DEFAULT_OFFICIAL_RELAY_URL}
                      onClick={() => {
                        setRelayUrlInput(DEFAULT_OFFICIAL_RELAY_URL);
                        setRelayDirty(true);
                      }}
                    >
                      恢复官方默认
                    </button>
                  </div>
                </div>

                <div className="form-label">
                  <span>本机展示名称（手机端多电脑切换列表里显示）</span>
                  <div className="capy-settings-inline-row">
                    <input
                      className="field-input"
                      style={{ flex: '1 1 220px' }}
                      value={hostNameInput}
                      onChange={(e) => {
                        setHostNameInput(e.target.value);
                        setRelayDirty(true);
                        setFeedback(null);
                      }}
                      placeholder="例如：家里 Windows 主机"
                    />
                    <button
                      type="submit"
                      className={`btn ${relayDirty ? 'primary' : ''}`}
                      disabled={busyConfig || !relayDirty}
                    >
                      {busyConfig ? '应用中…' : '应用配置'}
                    </button>
                  </div>
                </div>
              </form>
            </div>

            <label className="capy-settings-row is-clickable">
              <div className="capy-settings-row-info">
                <div className="capy-settings-row-title">关闭桌面窗口时最小化到系统托盘</div>
                <div className="capy-settings-row-desc">
                  启用远控后点击关闭按钮仅隐藏窗口，保持后台连接（托盘右键可彻底退出）
                </div>
              </div>
              <div className="capy-settings-row-control">
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={busyConfig}
                  checked={remoteStatus?.closeToTray ?? true}
                  onChange={(e) => void handleToggleOption('closeToTray', e.target.checked)}
                />
              </div>
            </label>

            <label className="capy-settings-row is-clickable">
              <div className="capy-settings-row-info">
                <div className="capy-settings-row-title">有任务运行时阻止电脑自动休眠</div>
                <div className="capy-settings-row-desc">
                  存在执行中任务时自动保活；休眠前提前通知手机并在唤醒瞬间重连
                </div>
              </div>
              <div className="capy-settings-row-control">
                <input
                  type="checkbox"
                  className="toggle-switch"
                  disabled={busyConfig}
                  checked={remoteStatus?.keepAwakeWhileActive ?? true}
                  onChange={(e) =>
                    void handleToggleOption('keepAwakeWhileActive', e.target.checked)
                  }
                />
              </div>
            </label>

            {remoteStatus?.hostId && (
              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">本机 Host ID</div>
                  <div
                    className="capy-settings-row-desc code"
                    title={remoteStatus.hostId}
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {remoteStatus.hostId}
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 2. 扫码绑定手机 */}
      <div className="capy-settings-group-block">
        <div className="capy-settings-group-label-row">
          <h2 className="capy-settings-group-title">扫码绑定新手机</h2>
        </div>

        <div className="capy-settings-group-bleed">
          <div className="capy-settings-group">
            <div className="capy-settings-row">
              <div className="capy-settings-row-info">
                <div className="capy-settings-row-title">配对二维码</div>
                <div className="capy-settings-row-desc">
                  二维码 180 秒有效且单次作废；扫码后需本机确认 6 位安全校验码
                </div>
              </div>
              <div className="capy-settings-row-control">
                {!activePairing ? (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busyPair}
                    onClick={() => void handleStartPairing()}
                  >
                    {busyPair ? '生成中…' : '生成配对二维码'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={busyPair}
                    onClick={() => void handleCancelPairing()}
                  >
                    <IconClose size={14} />
                    <span>取消配对</span>
                  </button>
                )}
              </div>
            </div>

            {activePairing && (
              <div className="capy-settings-row capy-settings-subrow capy-remote-pair-row">
                <div className="capy-remote-qr-frame">
                  <img
                    src={activePairing.qrDataUrl}
                    alt="手机扫码配对二维码"
                    width={176}
                    height={176}
                  />
                </div>
                <div className="capy-remote-pair-info">
                  <div className="capy-settings-row-title">
                    {activePairing.stage === 'awaiting_approval'
                      ? `已扫码，请核对 6 位码：${activePairing.sas ?? ''}`
                      : '请使用手机端 App 扫描左侧二维码'}
                  </div>
                  <div className="capy-settings-row-desc">
                    剩余有效期：{remainingSec} 秒 · 配对编号 <code>{activePairing.pairId}</code>
                  </div>
                  <div className="capy-remote-pair-actions">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void handleCopyPairUri(activePairing.pairUri)}
                    >
                      <IconCopy size={14} />
                      <span>复制配对链接</span>
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busyPair}
                      onClick={() => void handleStartPairing()}
                    >
                      <IconRefresh size={14} />
                      <span>刷新二维码</span>
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 3. 已绑定设备列表 */}
      <div className="capy-settings-group-block">
        <div className="capy-settings-group-label-row">
          <h2 className="capy-settings-group-title">已绑定移动设备</h2>
          <span className="badge">{devices.length} 台</span>
        </div>

        <div className="capy-settings-group-bleed">
          <div className="capy-settings-group">
            {devices.length === 0 ? (
              <div className="capy-settings-row">
                <div className="capy-settings-row-desc">
                  暂无已绑定设备，点击上方「生成配对二维码」绑定手机或平板
                </div>
              </div>
            ) : (
              devices.map((dev) => {
                const online = onlineSet.has(dev.deviceId);
                return (
                  <div key={dev.deviceId} className="capy-settings-row">
                    <div className="capy-settings-row-info">
                      <div className="capy-settings-inline-row">
                        <span className="capy-settings-row-title">{dev.deviceName}</span>
                        <span className="badge">{platformLabel(dev.platform)}</span>
                        <span className={`badge ${online ? 'success' : ''}`}>
                          {online ? '在线' : '离线'}
                        </span>
                      </div>
                      <div className="capy-settings-row-desc">
                        最近活跃：{formatIsoBrief(dev.lastSeenAt)} · 绑定于 {formatIsoBrief(dev.pairedAt)}
                      </div>
                    </div>
                    <div className="capy-settings-row-control">
                      <button
                        type="button"
                        className="btn danger"
                        disabled={revokingId === dev.deviceId}
                        onClick={() => void handleRevoke(dev)}
                      >
                        <IconTrash size={14} />
                        <span>{revokingId === dev.deviceId ? '踢出中…' : '踢出解绑'}</span>
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

export interface RemotePairApprovalModalProps {
  pairing: ActivePairingInfo | null;
}

export const RemotePairApprovalModal: React.FC<RemotePairApprovalModalProps> = React.memo(
  ({ pairing }) => {
    const toast = useToast();
    const [deviceName, setDeviceName] = useState('');
    const [submitting, setSubmitting] = useState(false);
    const [errMsg, setErrMsg] = useState<string | null>(null);

    const visible = Boolean(pairing && pairing.stage === 'awaiting_approval');
    useEffect(() => {
      if (visible && pairing) {
        setDeviceName(pairing.pendingDeviceName || '我的手机');
        setErrMsg(null);
      }
    }, [visible, pairing?.pairId, pairing?.pendingDeviceName]);

    if (!visible || !pairing) return null;

    const handleApprove = async (e: React.FormEvent) => {
      e.preventDefault();
      setSubmitting(true);
      setErrMsg(null);
      try {
        await bridge.approveRemotePairing({
          pairId: pairing.pairId,
          deviceName: deviceName.trim() || pairing.pendingDeviceName || '我的手机',
        });
        toast.success(`已允许设备「${deviceName.trim() || '我的手机'}」绑定连接`);
      } catch (err) {
        setErrMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setSubmitting(false);
      }
    };

    const handleReject = async () => {
      setSubmitting(true);
      try {
        await bridge.rejectRemotePairing(pairing.pairId);
        toast.info('已拒绝该设备的配对请求');
      } finally {
        setSubmitting(false);
      }
    };

    return (
      <ModalDialog
        open={visible}
        busy={submitting}
        onClose={() => {
          if (!submitting) void handleReject();
        }}
        cardStyle={{ maxWidth: 420 }}
        ariaLabelledBy="remote-pair-approval-title"
      >
        <div className="modal-header">
          <div className="capy-settings-inline-row">
            <IconShield size={15} />
            <span id="remote-pair-approval-title" className="modal-title">
              确认新设备配对请求
            </span>
          </div>
          <button
            type="button"
            className="icon-btn"
            disabled={submitting}
            onClick={() => void handleReject()}
            aria-label="拒绝配对"
          >
            <IconClose size={14} />
          </button>
        </div>

        <form onSubmit={(e) => void handleApprove(e)} className="capy-remote-approval-form">
          <div className="capy-remote-approval-desc">
            有一台 <strong>{platformLabel(pairing.pendingPlatform || '')}</strong> 设备（
            {pairing.pendingDeviceName || '未命名设备'}）正在请求绑定到当前电脑。请核对手机屏幕上的 6 位安全校验码：
          </div>

          <div className="capy-remote-sas-code">
            {pairing.sas || '------'}
          </div>

          <label className="form-label">
            <span>设备备注名称</span>
            <input
              className="field-input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="例如：我的 iPhone"
            />
          </label>

          {errMsg && <div className="error-banner">{errMsg}</div>}

          <div className="modal-footer">
            <button
              type="button"
              className="btn"
              disabled={submitting}
              onClick={() => void handleReject()}
            >
              拒绝
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              <IconCheck size={14} />
              <span>{submitting ? '确认中…' : '核对一致，允许绑定'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>
    );
  },
);
