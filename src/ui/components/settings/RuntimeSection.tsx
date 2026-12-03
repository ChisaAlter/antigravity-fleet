import React from 'react';
import {
  type RemoteSSHNodeConfig,
  type RemoteSSHTestResult,
  type RuntimeEnvironmentStatus,
} from '../../../shared/protocol';
import { isMacOS } from '../../platform';
import {
  IconAlertTriangle,
  IconCloud,
  IconInfo,
  IconRefresh,
  IconShield,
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
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconShield size={15} />
            <span className="capy-settings-section-title">Antigravity ACP 运行时诊断</span>
            <span
              className={`badge ${authRequired ? 'danger' : acpReady ? 'success' : 'warning'}`}
            >
              {authRequired ? '需要登录' : acpReady ? 'ACP 已就绪' : '未就绪'}
            </span>
            <div style={{ flex: 1 }} />
            <button
              type="button"
              className="btn sm"
              disabled={probing}
              onClick={onProbeRuntime}
            >
              <IconRefresh size={12} />
              <span>{probing ? '探测中…' : '重新探测'}</span>
            </button>
            {confirmLogout ? (
              <div className="inline-confirm-group">
                <span className="inline-confirm-label">确认退出？</span>
                <button
                  type="button"
                  className="btn sm danger"
                  disabled={loggingOut}
                  onClick={onLogoutAcp}
                >
                  确认退出
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={loggingOut}
                  onClick={() => onSetConfirmLogout(false)}
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                type="button"
                className="btn sm danger"
                disabled={loggingOut || !acpReady}
                onClick={() => onSetConfirmLogout(true)}
              >
                退出登录
              </button>
            )}
          </div>

          {authRequired && (
            <div
              className="error-banner"
              style={{ display: 'flex', alignItems: 'flex-start', gap: 8 }}
            >
              <IconAlertTriangle size={15} />
              <div>
                <div style={{ fontWeight: 600 }}>当前 Antigravity CLI 未登录或会话已失效</div>
                <div style={{ fontSize: 12, marginTop: 2 }}>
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
                  完成官方账号登录后，点击右上角「重新探测」。
                </div>
              </div>
            </div>
          )}

          {envStatus?.error && !authRequired && (
            <div className="error-banner">{envStatus.error}</div>
          )}

          {runtimeMsg && (
            <div
              className={runtimeMsg.tone === 'error' ? 'error-banner' : undefined}
              style={
                runtimeMsg.tone === 'ok'
                  ? { fontSize: 12, color: 'var(--primary)', fontWeight: 500 }
                  : undefined
              }
            >
              {runtimeMsg.text}
            </div>
          )}

          <div className="acp-meta-grid">
            <div className="acp-meta-item">
              <span className="acp-meta-label">官方 CLI 路径</span>
              <span className="acp-meta-value code" title={cliPathDisplay}>
                {cliPathDisplay}
              </span>
            </div>
            <div className="acp-meta-item">
              <span className="acp-meta-label">CLI 版本 / 通道</span>
              <span className="acp-meta-value">
                {envStatus?.acpVersion || '待探测'} · {envStatus?.transport || 'acp-stdio'}
              </span>
            </div>
            <div className="acp-meta-item">
              <span className="acp-meta-label">真实订阅等级</span>
              <span className="acp-meta-value" style={{ color: 'var(--primary)' }}>
                {envStatus?.acpTier || (authRequired ? '未登录' : '探测中 / 未知')}
              </span>
            </div>
          </div>

          <div className="form-label">
            <span>自定义 Antigravity CLI 路径（可选，留空自动探测）</span>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                className="field-input"
                style={{ flex: '1 1 240px', fontFamily: 'var(--font-code)' }}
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
                className={`btn sm ${binPathDirty ? 'primary' : ''}`}
                style={{ height: 32 }}
                disabled={applyingBinPath || saving || !binPathDirty}
                onClick={onApplyBinPath}
              >
                {applyingBinPath ? '应用中…' : '仅应用路径'}
              </button>
            </div>
            {binPathFeedback && (
              <div
                className={binPathFeedback.tone === 'error' ? 'error-banner' : undefined}
                style={
                  binPathFeedback.tone === 'ok'
                    ? { fontSize: 12, color: 'var(--primary)', marginTop: 2 }
                    : { marginTop: 2 }
                }
              >
                {binPathFeedback.text}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <label className="capy-policy-card">
              <div>
                <div style={{ fontSize: 13, fontWeight: 550 }}>
                  启用官方终端沙盒（<code>--sandbox</code>）
                </div>
                <div className="capy-settings-section-desc">
                  向官方 <code>agy acp --stdio</code> 传入 <code>--sandbox</code>，限制代理终端命令的越界访问（保存后自动刷新后续官方会话）
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                checked={acpSandbox}
                onChange={(e) => onToggleAcpSandbox(e.target.checked)}
              />
            </label>

            <label className="capy-policy-card">
              <div>
                <div style={{ fontSize: 13, fontWeight: 550 }}>
                  禁用 Antigravity 遥测上报（<code>--disable-telemetry</code>）
                </div>
                <div className="capy-settings-section-desc">
                  向官方 <code>agy acp --stdio</code> 传入 <code>--disable-telemetry</code>（保存后自动刷新后续官方会话）
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                checked={acpDisableTelemetry}
                onChange={(e) => onToggleAcpDisableTelemetry(e.target.checked)}
              />
            </label>
          </div>

          <div
            style={{
              borderRadius: 8,
              padding: '10px 12px',
              background: 'var(--bg-elevated, var(--bg-secondary))',
              border: '1px solid var(--border-secondary)',
              fontSize: 12,
              lineHeight: 1.55,
              color: 'var(--fg-secondary)',
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
            }}
          >
            <span style={{ flexShrink: 0, marginTop: 2 }}>
              <IconInfo size={14} />
            </span>
            <div>
              <div style={{ fontWeight: 600, color: 'var(--fg-primary)', marginBottom: 2 }}>
                官方条款合规边界与隐私声明（antigravity.google/terms · 2026-12-01）
              </div>
              <div>
                白洞（Whitehole）为独立第三方多智能体桌面工作台，与 Google LLC 无隶属、合作或官方背书关系，
                <em>Google Antigravity™</em> 为 Google LLC 商标。本客户端以 <code>whitehole-desktop</code>{' '}
                如实标识，仅通过受支持的 ACP / MCP / Prompt 扩展调用未修改的官方 <code>agy acp --stdio</code>，
                零 OAuth 凭证读取或池化、零原始模型代理。注意：个人 Google 账号默认可能将交互数据用于改进模型，如需隐私隔离请开启上方{' '}
                <code>--disable-telemetry</code> 或在 Google 账号侧关闭数据共享；默认采用 <code>accept-edits</code>{' '}
                安全权限基线与自动唤醒 8 轮熔断保护，你仍需对 AI Agent 的文件与命令操作承担最终监督责任。
              </div>
            </div>
          </div>
        </section>

        {/* 2. 云端 / 远程船员节点（SSH ACP） */}
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconCloud size={15} />
            <div className="capy-settings-section-title">云端 / 远程船员节点（SSH ACP）</div>
            <span
              className={`badge capy-badge-right ${remoteSsh.enabled ? 'success' : ''}`}
            >
              {remoteSsh.enabled ? '已启用' : '未启用'}
            </span>
          </div>

          <div className="capy-info-callout">
            <span className="capy-info-callout-icon">
              <IconInfo size={14} />
            </span>
            <div>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>
                官方 CLI 云端能力说明
                {envStatus?.cloudAcpSupported === false ? '（cloudAcpSupported: false）' : ''}
              </div>
              <div style={{ color: 'var(--fg-secondary)' }}>
                官方 <code>{isMacOS() ? 'agy' : 'antigravity.exe'} {envStatus?.acpVersion || 'v1.5.17'}</code> 的{' '}
                <code>--remote-agent</code> 尚未开放至 <code>acp --stdio</code> 协议层。如需零本地算力占用，可通过原生{' '}
                <code>ssh &lt;host&gt; antigravity acp --stdio</code> 运行云端船员，或在「舰队与编排」启用本机轻量模式。
              </div>
              {envStatus?.remoteSshAvailable === false && (
                <div style={{ color: 'var(--warning)', marginTop: 4 }}>
                  当前本机 PATH 未检测到 <code>ssh</code> 客户端，请先安装 OpenSSH Client 后再测试连接。
                </div>
              )}
            </div>
          </div>

          <label className="capy-settings-toggle-row">
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>启用云端 SSH 节点</div>
              <div className="capy-settings-section-desc">
                开启后，派发船员弹窗与船员默认配置即可选择「云端 SSH 船员节点」
              </div>
            </div>
            <input
              type="checkbox"
              className="toggle-switch"
              checked={remoteSsh.enabled}
              onChange={(e) => onUpdateRemoteSshField('enabled', e.target.checked)}
            />
          </label>

          <div className="capy-ssh-grid">
            <label className="form-label">
              <span>节点别名 (label)</span>
              <input
                className="field-input"
                value={remoteSsh.label ?? ''}
                onChange={(e) => onUpdateRemoteSshField('label', e.target.value)}
                placeholder="例如：东京云开发机 / Dev Cloud"
              />
            </label>

            <label className="form-label">
              <span>SSH 主机 (host)</span>
              <input
                className="field-input"
                style={{ fontFamily: 'var(--font-code)' }}
                value={remoteSsh.host}
                onChange={(e) => onUpdateRemoteSshField('host', e.target.value)}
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
                className="field-input"
                style={{ fontFamily: 'var(--font-code)' }}
                value={remoteSsh.identityFile ?? ''}
                onChange={(e) => onUpdateRemoteSshField('identityFile', e.target.value)}
                placeholder={
                  isMacOS() ? '例如：~/.ssh/id_ed25519' : '例如：C:\\Users\\you\\.ssh\\id_ed25519'
                }
              />
            </label>

            <label className="form-label">
              <span>远端 CLI 路径 (remoteBin)</span>
              <input
                className="field-input"
                style={{ fontFamily: 'var(--font-code)' }}
                value={remoteSsh.remoteBin ?? 'antigravity'}
                onChange={(e) => onUpdateRemoteSshField('remoteBin', e.target.value)}
                placeholder="默认：antigravity"
              />
            </label>

            <label className="form-label">
              <span>远端工作目录 (remoteWorkspace)</span>
              <input
                className="field-input"
                style={{ fontFamily: 'var(--font-code)' }}
                value={remoteSsh.remoteWorkspace ?? ''}
                onChange={(e) => onUpdateRemoteSshField('remoteWorkspace', e.target.value)}
                placeholder="例如：/home/dev/workspace/project"
              />
            </label>
          </div>

          <div className="capy-ssh-test-row">
            <button
              type="button"
              className="btn sm"
              disabled={testingSsh || !remoteSsh.host.trim()}
              onClick={onTestRemoteSsh}
            >
              <IconRefresh size={12} />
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
        </section>
      </div>
    );
  },
);
