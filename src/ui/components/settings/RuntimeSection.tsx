import React from 'react';
import {
  type RemoteSSHNodeConfig,
  type RemoteSSHTestResult,
  type RuntimeEnvironmentStatus,
} from '../../../shared/protocol';
import { isMacOS } from '../../platform';
import {
  IconAlertTriangle,
  IconInfo,
  IconRefresh,
} from '../Icons';

export interface RuntimeSectionProps {
  envStatus: RuntimeEnvironmentStatus | null;
  antigravityBinPath: string;
  acpSandbox: boolean;
  acpDisableTelemetry: boolean;
  binPathDirty: boolean;
  applyingBinPath: boolean;
  saving: boolean;
  probing: boolean;
  loggingOut: boolean;
  confirmLogout: boolean;
  runtimeMsg: { tone: 'ok' | 'error'; text: string } | null;
  binPathFeedback: { tone: 'ok' | 'error'; text: string } | null;
  remoteSsh: RemoteSSHNodeConfig;
  sshPortInput: string;
  sshPortError: string | null;
  testingSsh: boolean;
  sshTestResult: RemoteSSHTestResult | null;
  onProbeRuntime: () => void;
  onSetConfirmLogout: (confirm: boolean) => void;
  onLogoutAcp: () => void;
  onChangeBinPath: (value: string) => void;
  onApplyBinPath: () => void;
  onToggleAcpSandbox: (enabled: boolean) => void;
  onToggleAcpDisableTelemetry: (enabled: boolean) => void;
  onUpdateRemoteSshField: <K extends keyof RemoteSSHNodeConfig>(
    key: K,
    value: RemoteSSHNodeConfig[K],
  ) => void;
  onRemoteSshBlur?: () => void;
  onSshPortInputChange: (raw: string) => void;
  onSshPortInputBlur: () => void;
  onTestRemoteSsh: () => void;
}

export const RuntimeSection: React.FC<RuntimeSectionProps> = React.memo(
  ({
    envStatus,
    antigravityBinPath,
    acpSandbox,
    acpDisableTelemetry,
    binPathDirty,
    applyingBinPath,
    saving,
    probing,
    loggingOut,
    confirmLogout,
    runtimeMsg,
    binPathFeedback,
    remoteSsh,
    sshPortInput,
    sshPortError,
    testingSsh,
    sshTestResult,
    onProbeRuntime,
    onSetConfirmLogout,
    onLogoutAcp,
    onChangeBinPath,
    onApplyBinPath,
    onToggleAcpSandbox,
    onToggleAcpDisableTelemetry,
    onUpdateRemoteSshField,
    onRemoteSshBlur,
    onSshPortInputChange,
    onSshPortInputBlur,
    onTestRemoteSsh,
  }) => {
    const acpReady = Boolean(envStatus?.acpReady);
    const authRequired = Boolean(envStatus?.authRequired);
    const cliPathDisplay =
      envStatus?.antigravityBinPath ||
      antigravityBinPath.trim() ||
      '自动从系统 PATH / 官方目录探测';

    return (
      <div className="capy-settings-stack">
        {/* 1. Antigravity ACP 运行时诊断 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">Antigravity ACP 运行时</h2>
            <span
              className={`badge ${authRequired ? 'danger' : acpReady ? 'success' : 'warning'}`}
            >
              {authRequired ? '需要登录' : acpReady ? 'ACP 已就绪' : '未就绪'}
            </span>
          </div>

          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">连接状态与账号凭证</div>
                  <div className="capy-settings-row-desc">
                    检测本地 Antigravity CLI 可用性与订阅等级
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <button
                    type="button"
                    className="btn"
                    disabled={probing}
                    onClick={onProbeRuntime}
                  >
                    <IconRefresh size={14} />
                    <span>{probing ? '探测中…' : '重新探测'}</span>
                  </button>
                  {confirmLogout ? (
                    <div className="inline-confirm-group">
                      <span className="inline-confirm-label">确认退出？</span>
                      <button
                        type="button"
                        className="btn danger"
                        disabled={loggingOut}
                        onClick={onLogoutAcp}
                      >
                        确认退出
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={loggingOut}
                        onClick={() => onSetConfirmLogout(false)}
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn danger"
                      disabled={loggingOut || !acpReady}
                      onClick={() => onSetConfirmLogout(true)}
                    >
                      退出登录
                    </button>
                  )}
                </div>
              </div>

              {(authRequired || (envStatus?.error && !authRequired) || runtimeMsg) && (
                <div className="capy-settings-row is-stacked">
                  {authRequired && (
                    <div className="error-banner capy-runtime-alert">
                      <IconAlertTriangle size={14} />
                      <div className="capy-runtime-alert-body">
                        <div className="capy-runtime-alert-title">
                          当前 Antigravity CLI 未登录或会话已失效
                        </div>
                        <div className="capy-runtime-alert-desc">
                          请在终端运行 <code>agy acp --login</code>
                          {isMacOS() ? (
                            <>
                              （或 <code>antigravity acp --login</code>）
                            </>
                          ) : (
                            <>
                              （或 <code>antigravity.exe acp --login</code>）
                            </>
                          )}
                          完成官方账号登录后，点击「重新探测」。
                        </div>
                      </div>
                    </div>
                  )}

                  {envStatus?.error && !authRequired && (
                    <div className="error-banner">{envStatus.error}</div>
                  )}

                  {runtimeMsg && (
                    <div
                      className={
                        runtimeMsg.tone === 'error'
                          ? 'error-banner'
                          : 'capy-inline-feedback is-ok'
                      }
                    >
                      {runtimeMsg.text}
                    </div>
                  )}
                </div>
              )}

              <div className="capy-settings-row acp-meta-item">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">官方 CLI 路径</div>
                </div>
                <div className="capy-settings-row-control">
                  <span className="acp-meta-value code" title={cliPathDisplay}>
                    {cliPathDisplay}
                  </span>
                </div>
              </div>

              <div className="capy-settings-row acp-meta-item">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">CLI 版本 / 通道</div>
                </div>
                <div className="capy-settings-row-control">
                  <span className="acp-meta-value">
                    {envStatus?.acpVersion || '待探测'} · {envStatus?.transport || 'acp-stdio'}
                  </span>
                </div>
              </div>

              <div className="capy-settings-row acp-meta-item">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">真实订阅等级</div>
                </div>
                <div className="capy-settings-row-control">
                  <span className="acp-meta-value is-primary">
                    {envStatus?.acpTier || (authRequired ? '未登录' : '探测中 / 未知')}
                  </span>
                </div>
              </div>

              <div className="capy-settings-row is-stacked">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">自定义 Antigravity CLI 路径</div>
                  <div className="capy-settings-row-desc">留空时自动从系统 PATH 或官方目录探测</div>
                </div>
                <div className="capy-settings-inline-row">
                  <input
                    className="field-input is-code"
                    style={{ flex: '1 1 240px' }}
                    value={antigravityBinPath}
                    onChange={(e) => onChangeBinPath(e.target.value)}
                    placeholder={
                      isMacOS()
                        ? '例如：/opt/homebrew/bin/agy 或 /usr/local/bin/antigravity'
                        : '例如：agy.exe 或 antigravity.exe 的绝对路径'
                    }
                  />
                  <button
                    type="button"
                    className={`btn ${binPathDirty ? 'primary' : ''}`}
                    disabled={applyingBinPath || saving}
                    onClick={onApplyBinPath}
                  >
                    {applyingBinPath ? '应用中…' : '应用路径'}
                  </button>
                </div>
                {binPathFeedback && (
                  <div
                    className={
                      binPathFeedback.tone === 'error'
                        ? 'error-banner'
                        : 'capy-inline-feedback is-ok'
                    }
                  >
                    {binPathFeedback.text}
                  </div>
                )}
              </div>

              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    启用官方终端沙盒 (<code>--sandbox</code>)
                  </div>
                  <div className="capy-settings-row-desc">
                    限制代理终端命令的越界访问（保存后自动刷新后续官方会话）
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={acpSandbox}
                    onChange={(e) => onToggleAcpSandbox(e.target.checked)}
                  />
                </div>
              </label>

              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    禁用 Antigravity 遥测上报 (<code>--disable-telemetry</code>)
                  </div>
                  <div className="capy-settings-row-desc">
                    向官方 <code>agy acp --stdio</code> 传入禁用遥测参数
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={acpDisableTelemetry}
                    onChange={(e) => onToggleAcpDisableTelemetry(e.target.checked)}
                  />
                </div>
              </label>

              <div className="capy-settings-row capy-info-callout">
                <span className="capy-info-callout-icon">
                  <IconInfo size={14} />
                </span>
                <div className="capy-info-callout-body">
                  <div className="capy-info-callout-title">
                    官方条款合规边界与隐私声明（antigravity.google/terms）
                  </div>
                  <div className="capy-info-callout-desc">
                    Whitehole 为独立第三方多智能体桌面工作台，与 Google LLC 无隶属、合作或官方背书关系，
                    <em>Google Antigravity™</em> 为 Google LLC 商标。本客户端以 <code>whitehole-desktop</code>{' '}
                    如实标识，仅通过受支持的 ACP / MCP 扩展调用未修改的官方 CLI，零 OAuth 凭证读取或代理。
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 2. 云端 / 远程船员节点（SSH ACP） */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">远程 SSH 船员节点</h2>
            <span className={`badge ${remoteSsh.enabled ? 'success' : ''}`}>
              {remoteSsh.enabled ? '已启用' : '未启用'}
            </span>
          </div>

          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">启用云端 SSH 节点</div>
                  <div className="capy-settings-row-desc">
                    通过原生 <code>ssh &lt;host&gt; antigravity acp --stdio</code> 在远程机器运行船员
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={remoteSsh.enabled}
                    onChange={(e) => onUpdateRemoteSshField('enabled', e.target.checked)}
                  />
                </div>
              </label>

              {envStatus?.remoteSshAvailable === false && (
                <div className="capy-settings-row is-stacked">
                  <div className="capy-inline-feedback is-warn">
                    当前本机 PATH 未检测到 <code>ssh</code> 客户端，请先安装 OpenSSH Client 后再测试连接。
                  </div>
                </div>
              )}

              <div className="capy-settings-row is-stacked">
                <div className="capy-ssh-grid">
                  <label className="form-label">
                    <span>节点别名 (label)</span>
                    <input
                      className="field-input"
                      value={remoteSsh.label ?? ''}
                      onChange={(e) => onUpdateRemoteSshField('label', e.target.value)}
                      onBlur={() => onRemoteSshBlur?.()}
                      placeholder="例如：东京云开发机 / Dev Cloud"
                    />
                  </label>

                  <label className="form-label">
                    <span>SSH 主机 (host)</span>
                    <input
                      className="field-input is-code"
                      value={remoteSsh.host}
                      onChange={(e) => onUpdateRemoteSshField('host', e.target.value)}
                      onBlur={() => onRemoteSshBlur?.()}
                      placeholder="例如：user@dev-cloud 或 ssh config 别名"
                    />
                  </label>

                  <label className="form-label">
                    <span>SSH 端口 (port，默认 22)</span>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      className={`field-input ${sshPortError ? 'is-invalid' : ''}`}
                      value={sshPortInput}
                      onChange={(e) => onSshPortInputChange(e.target.value)}
                      onBlur={onSshPortInputBlur}
                    />
                    {sshPortError && <span className="capy-field-error">{sshPortError}</span>}
                  </label>

                  <label className="form-label">
                    <span>私钥路径 (identityFile，可选)</span>
                    <input
                      className="field-input is-code"
                      value={remoteSsh.identityFile ?? ''}
                      onChange={(e) => onUpdateRemoteSshField('identityFile', e.target.value)}
                      onBlur={() => onRemoteSshBlur?.()}
                      placeholder={
                        isMacOS() ? '例如：~/.ssh/id_ed25519' : '例如：C:\\Users\\you\\.ssh\\id_ed25519'
                      }
                    />
                  </label>

                  <label className="form-label">
                    <span>远端 CLI 路径 (remoteBin)</span>
                    <input
                      className="field-input is-code"
                      value={remoteSsh.remoteBin ?? 'antigravity'}
                      onChange={(e) => onUpdateRemoteSshField('remoteBin', e.target.value)}
                      onBlur={() => onRemoteSshBlur?.()}
                      placeholder="默认：antigravity"
                    />
                  </label>

                  <label className="form-label">
                    <span>远端工作目录 (remoteWorkspace)</span>
                    <input
                      className="field-input is-code"
                      value={remoteSsh.remoteWorkspace ?? ''}
                      onChange={(e) => onUpdateRemoteSshField('remoteWorkspace', e.target.value)}
                      onBlur={() => onRemoteSshBlur?.()}
                      placeholder="例如：/home/dev/workspace/project"
                    />
                  </label>
                </div>

                <div className="capy-ssh-test-row">
                  <button
                    type="button"
                    className="btn"
                    disabled={testingSsh || !remoteSsh.host.trim()}
                    onClick={onTestRemoteSsh}
                  >
                    <IconRefresh size={14} />
                    <span>{testingSsh ? '测试连接中…' : '测试连接'}</span>
                  </button>
                  {sshTestResult && (
                    <div className={`capy-ssh-result ${sshTestResult.ok ? 'is-ok' : 'is-err'}`}>
                      {sshTestResult.ok
                        ? `连通成功 · 远端 CLI：${sshTestResult.version || 'antigravity 可用'}`
                        : `连接失败：${sshTestResult.error || '无法连接远程节点'}`}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  },
);
