import React, { useState } from 'react';
import {
  type CustomModelConfig,
  type CustomModelProtocol,
  type CustomModelTestResult,
  type RuntimeEnvironmentStatus,
} from '../../../shared/protocol';
import {
  IconCheck,
  IconEdit,
  IconModel,
  IconPlus,
  IconRefresh,
  IconTrash,
} from '../Icons';
import {
  formatContextTokensShort,
  validateCustomContextWindowInput,
  type CustomModelFormState,
} from './settingsHelpers';

export interface ModelsSectionProps {
  envStatus: RuntimeEnvironmentStatus | null;
  customModels: CustomModelConfig[];
  customFormOpen: boolean;
  customForm: CustomModelFormState;
  customFormError: string | null;
  savingModels?: boolean;
  testingCustomForm: boolean;
  customFormTestResult: CustomModelTestResult | null;
  testingCardIds: Record<string, boolean>;
  cardTestResults: Record<string, CustomModelTestResult | undefined>;
  onOpenAdd: () => void;
  onEdit: (item: CustomModelConfig) => void;
  onToggleEnabled: (id: string, enabled: boolean) => void;
  onDelete: (id: string) => void;
  onTestCard: (item: CustomModelConfig) => void;
  onCustomFormChange: (updater: (prev: CustomModelFormState) => CustomModelFormState) => void;
  onClearCustomFormErrors: () => void;
  onTestForm: () => void;
  onSubmitForm: () => void;
  onCancelForm: () => void;
}

const IconEyeToggle: React.FC<{ visible: boolean; size?: number }> = ({
  visible,
  size = 14,
}) =>
  visible ? (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
      <line x1="1" y1="1" x2="23" y2="23" />
    </svg>
  ) : (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );

export const ModelsSection: React.FC<ModelsSectionProps> = React.memo(
  ({
    envStatus,
    customModels,
    customFormOpen,
    customForm,
    customFormError,
    savingModels = false,
    testingCustomForm,
    customFormTestResult,
    testingCardIds,
    cardTestResults,
    onOpenAdd,
    onEdit,
    onToggleEnabled,
    onDelete,
    onTestCard,
    onCustomFormChange,
    onClearCustomFormErrors,
    onTestForm,
    onSubmitForm,
    onCancelForm,
  }) => {
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const contextValidation = validateCustomContextWindowInput(customForm.contextWindowInput);
    const contextError =
      customFormOpen && !contextValidation.ok ? contextValidation.error : null;

    return (
      <div className="capy-settings-stack">
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconModel size={15} />
            <div className="capy-settings-section-title">自定义模型（内置 Pi 引擎）</div>
            <span className="badge success">即时保存生效</span>
            {envStatus?.piAvailable ? (
              <span
                className="badge success capy-badge-right"
                title={envStatus.piPath || 'Pi 运行时已就绪'}
              >
                Pi 引擎就绪 ·{' '}
                {envStatus.piSource === 'bundled'
                  ? '内置'
                  : envStatus.piSource === 'global'
                    ? '全局'
                    : '可用'}
                {envStatus.piVersion
                  ? ` v${envStatus.piVersion.replace(/^v/i, '')}`
                  : ''}
              </span>
            ) : (
              <span
                className={`badge capy-badge-right ${envStatus ? 'warning' : ''}`}
                title={envStatus?.piPath || '未检测到可用 Pi 运行时'}
              >
                {envStatus ? 'Pi 引擎未就绪' : 'Pi 引擎待探测'}
              </span>
            )}
          </div>
          <div className="capy-settings-section-desc">
            接入 OpenAI 兼容或 Anthropic 兼容 API（如 DeepSeek、Kimi、GLM、OpenRouter 或本地网关），通过内置 Pi Coding Agent 运行；新增、编辑、启停与删除均即时保存生效，无需二次提交。
          </div>

          {customModels.length > 0 ? (
            <div className="capy-custom-model-list">
              {customModels.map((item) => {
                const isTesting = Boolean(testingCardIds[item.id]);
                const testRes = cardTestResults[item.id];
                const awaitingConfirmDelete = confirmDeleteId === item.id;
                return (
                  <div
                    key={item.id}
                    className={`capy-custom-model-card ${!item.enabled ? 'is-disabled' : ''}`}
                  >
                    <div className="capy-custom-model-card-top">
                      <div className="capy-custom-model-title-group">
                        <span className="capy-custom-model-name">{item.name}</span>
                        <span
                          className={`capy-protocol-badge ${
                            item.protocol === 'anthropic' ? 'is-anthropic' : 'is-openai'
                          }`}
                        >
                          {item.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}
                        </span>
                        <span className="badge" style={{ height: 18, fontSize: 10.5 }}>
                          {formatContextTokensShort(item.contextWindow)}
                        </span>
                        {item.supportsThinking && (
                          <span className="badge primary" style={{ height: 18, fontSize: 10.5 }}>
                            思考链
                          </span>
                        )}
                      </div>

                      <div className="capy-custom-model-actions">
                        <button
                          type="button"
                          className="btn sm"
                          disabled={isTesting}
                          onClick={() => onTestCard(item)}
                        >
                          <IconRefresh size={11.5} />
                          <span>{isTesting ? '测试中…' : '测试连通'}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn sm"
                          title={`编辑 ${item.name}`}
                          onClick={() => {
                            setConfirmDeleteId(null);
                            onEdit(item);
                          }}
                        >
                          <IconEdit size={12.5} />
                        </button>
                        {awaitingConfirmDelete ? (
                          <div className="inline-confirm-group">
                            <span className="inline-confirm-label">删除？</span>
                            <button
                              type="button"
                              className="btn sm danger"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                onDelete(item.id);
                              }}
                            >
                              确认
                            </button>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              取消
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn sm"
                            title={`删除 ${item.name}`}
                            onClick={() => setConfirmDeleteId(item.id)}
                          >
                            <IconTrash size={12.5} />
                          </button>
                        )}
                        <input
                          type="checkbox"
                          className="toggle-switch"
                          aria-label={`启用 ${item.name}`}
                          title={item.enabled ? '已启用' : '已停用'}
                          checked={item.enabled}
                          onChange={(e) => onToggleEnabled(item.id, e.target.checked)}
                        />
                      </div>
                    </div>

                    <div className="capy-custom-model-meta">
                      <span title={item.modelId}>{item.modelId}</span>
                      <span>·</span>
                      <span className="capy-custom-model-url" title={item.baseUrl}>
                        {item.baseUrl}
                      </span>
                    </div>

                    {testRes && (
                      <div
                        className={
                          testRes.ok
                            ? 'capy-test-result ok'
                            : 'capy-test-result error'
                        }
                      >
                        {testRes.ok
                          ? `连通正常（${testRes.latencyMs ?? 0}ms）${
                              testRes.preview ? ` · 回复：${testRes.preview}` : ''
                            }`
                          : `连通失败：${testRes.error || '未知错误'}`}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="capy-empty-hint">
              尚未添加自定义模型；点击下方「+ 添加自定义模型」接入第三方 API 端点。
            </div>
          )}

          {customFormOpen ? (
            <div className="capy-custom-model-form">
              <div className="capy-custom-model-form-head">
                <span>
                  {customForm.editingId ? '编辑自定义模型' : '添加自定义模型'}
                </span>
                <span className="capy-form-unsaved-note" style={{ color: 'var(--fg-tertiary)' }}>
                  点击下方按钮将直接持久化并全局生效
                </span>
              </div>

              <div className="capy-custom-model-form-grid">
                <label className="form-label">
                  <span>显示名称</span>
                  <input
                    className="field-input"
                    value={customForm.name}
                    onChange={(e) => {
                      onClearCustomFormErrors();
                      onCustomFormChange((prev) => ({ ...prev, name: e.target.value }));
                    }}
                    placeholder="例如：DeepSeek V3.2"
                  />
                </label>

                <label className="form-label">
                  <span>API 协议类型</span>
                  <select
                    className="field-select"
                    value={customForm.protocol}
                    onChange={(e) => {
                      onClearCustomFormErrors();
                      onCustomFormChange((prev) => ({
                        ...prev,
                        protocol: e.target.value as CustomModelProtocol,
                      }));
                    }}
                  >
                    <option value="openai">OpenAI 兼容 (/v1/chat/completions)</option>
                    <option value="anthropic">Anthropic 兼容 (/v1/messages)</option>
                  </select>
                </label>

                <label className="form-label">
                  <span>Base URL</span>
                  <input
                    className="field-input"
                    style={{ fontFamily: 'var(--font-code)' }}
                    value={customForm.baseUrl}
                    onChange={(e) => {
                      onClearCustomFormErrors();
                      onCustomFormChange((prev) => ({ ...prev, baseUrl: e.target.value }));
                    }}
                    placeholder={
                      customForm.protocol === 'anthropic'
                        ? 'https://api.anthropic.com'
                        : 'https://api.deepseek.com/v1'
                    }
                  />
                </label>

                <label className="form-label">
                  <span>API Key</span>
                  <div className="capy-password-wrap">
                    <input
                      type={customForm.showApiKey ? 'text' : 'password'}
                      className="field-input"
                      style={{ fontFamily: 'var(--font-code)', paddingRight: 32 }}
                      value={customForm.apiKey}
                      onChange={(e) => {
                        onClearCustomFormErrors();
                        onCustomFormChange((prev) => ({ ...prev, apiKey: e.target.value }));
                      }}
                      placeholder="sk-..."
                    />
                    <button
                      type="button"
                      className="capy-password-eye-btn"
                      title={customForm.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      aria-label={customForm.showApiKey ? '隐藏 API Key' : '显示 API Key'}
                      onClick={() =>
                        onCustomFormChange((prev) => ({
                          ...prev,
                          showApiKey: !prev.showApiKey,
                        }))
                      }
                    >
                      <IconEyeToggle visible={customForm.showApiKey} size={14} />
                    </button>
                  </div>
                </label>

                <label className="form-label">
                  <span>Model ID</span>
                  <input
                    className="field-input"
                    style={{ fontFamily: 'var(--font-code)' }}
                    value={customForm.modelId}
                    onChange={(e) => {
                      onClearCustomFormErrors();
                      onCustomFormChange((prev) => ({ ...prev, modelId: e.target.value }));
                    }}
                    placeholder={
                      customForm.protocol === 'anthropic'
                        ? 'claude-sonnet-4-5'
                        : 'deepseek-chat'
                    }
                  />
                </label>

                <label className="form-label">
                  <span>上下文窗口 (tokens)</span>
                  <input
                    type="number"
                    min={1024}
                    max={4000000}
                    step={4096}
                    className={`field-input ${contextError ? 'is-invalid' : ''}`}
                    value={customForm.contextWindowInput}
                    onChange={(e) =>
                      onCustomFormChange((prev) => ({
                        ...prev,
                        contextWindowInput: e.target.value,
                      }))
                    }
                    onBlur={() =>
                      onCustomFormChange((prev) => ({
                        ...prev,
                        contextWindowInput: String(
                          validateCustomContextWindowInput(prev.contextWindowInput).value,
                        ),
                      }))
                    }
                  />
                  {contextError && <span className="capy-field-error">{contextError}</span>}
                </label>
              </div>

              <label className="capy-settings-toggle-row" style={{ paddingTop: 2 }}>
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>支持思考链 / 推理模式</div>
                  <div className="capy-settings-section-desc">
                    开启后允许按低 / 中 / 高 / 极高调节推理强度；关闭时显示「不区分思考档位」
                  </div>
                </div>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  checked={customForm.supportsThinking}
                  onChange={(e) =>
                    onCustomFormChange((prev) => ({
                      ...prev,
                      supportsThinking: e.target.checked,
                    }))
                  }
                />
              </label>

              {customFormError && <div className="error-banner">{customFormError}</div>}

              {customFormTestResult && (
                <div
                  className={
                    customFormTestResult.ok
                      ? 'capy-test-result ok'
                      : 'capy-test-result error'
                  }
                >
                  {customFormTestResult.ok
                    ? `连通正常（${customFormTestResult.latencyMs ?? 0}ms）${
                        customFormTestResult.preview
                          ? ` · 回复：${customFormTestResult.preview}`
                          : ''
                      }`
                    : `连通失败：${customFormTestResult.error || '未知错误'}`}
                </div>
              )}

              <div className="capy-custom-model-form-footer">
                <button
                  type="button"
                  className="btn sm"
                  disabled={testingCustomForm}
                  onClick={onTestForm}
                >
                  <IconRefresh size={12} />
                  <span>{testingCustomForm ? '测试中…' : '测试连通'}</span>
                </button>
                <div style={{ flex: 1 }} />
                <button type="button" className="btn sm ghost" disabled={savingModels} onClick={onCancelForm}>
                  取消
                </button>
                <button type="button" className="btn sm primary" disabled={savingModels} onClick={onSubmitForm}>
                  <IconCheck size={12} />
                  <span>
                    {savingModels
                      ? '保存中…'
                      : customForm.editingId
                        ? '更新并立即生效'
                        : '保存并立即生效'}
                  </span>
                </button>
              </div>
            </div>
          ) : (
            <div>
              <button type="button" className="btn sm" onClick={onOpenAdd}>
                <IconPlus size={12.5} />
                <span>添加自定义模型</span>
              </button>
            </div>
          )}
        </section>
      </div>
    );
  },
);
