import React, { useMemo, useState } from 'react';
import {
  ANTIGRAVITY_MODEL_FAMILIES,
  DEFAULT_ORCHESTRATOR_CONFIG,
  EFFORT_LABELS,
  getSupportedEfforts,
  isOrchestratorModelId,
  resolveModelId,
  splitModelId,
  type AntigravityModelFamily,
  type CustomModelConfig,
  type CustomModelProtocol,
  type CustomModelTestResult,
  type EffortTier,
  type OrchestratorConfig,
  type RuntimeEnvironmentStatus,
} from '../../../shared/protocol';
import { resolveOrchestratorRoleFamilies } from '../chat/ModelEffortPopover';
import {
  IconCheck,
  IconEdit,
  IconEyeToggle,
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
  families?: AntigravityModelFamily[];
  orchestratorConfig?: OrchestratorConfig | null;
  savingOrchestratorConfig?: boolean;
  probingRuntime?: boolean;
  customModels: CustomModelConfig[];
  customFormOpen: boolean;
  customForm: CustomModelFormState;
  customFormError: string | null;
  savingModels?: boolean;
  testingCustomForm: boolean;
  customFormTestResult: CustomModelTestResult | null;
  testingCardIds: Record<string, boolean>;
  cardTestResults: Record<string, CustomModelTestResult | undefined>;
  onChangeOrchestratorConfig?: (next: OrchestratorConfig) => void;
  onProbeRuntime?: () => void;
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

export const ModelsSection: React.FC<ModelsSectionProps> = React.memo(
  ({
    envStatus,
    families,
    orchestratorConfig,
    savingOrchestratorConfig = false,
    probingRuntime = false,
    customModels,
    customFormOpen,
    customForm,
    customFormError,
    savingModels = false,
    testingCustomForm,
    customFormTestResult,
    testingCardIds,
    cardTestResults,
    onChangeOrchestratorConfig,
    onProbeRuntime,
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

    const allFamilies = families && families.length > 0 ? families : ANTIGRAVITY_MODEL_FAMILIES;
    const officialFamilies = useMemo(
      () => allFamilies.filter((f) => !f.isCustom),
      [allFamilies],
    );
    const plannerFamilies = useMemo(
      () => resolveOrchestratorRoleFamilies('planner', officialFamilies),
      [officialFamilies],
    );
    const executorFamilies = useMemo(
      () => resolveOrchestratorRoleFamilies('executor', officialFamilies),
      [officialFamilies],
    );

    const normalizedOrchestrator = useMemo<OrchestratorConfig>(
      () => ({
        planner: orchestratorConfig?.planner?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.planner,
        executor: orchestratorConfig?.executor?.trim() || DEFAULT_ORCHESTRATOR_CONFIG.executor,
      }),
      [orchestratorConfig],
    );

    const handleChangeOrchRole = (
      role: 'planner' | 'executor',
      nextFamilyId: string,
      preferredEffort: EffortTier,
      roleFamilies: AntigravityModelFamily[],
    ) => {
      if (!onChangeOrchestratorConfig) return;
      const nextModelId = resolveModelId(nextFamilyId, preferredEffort, roleFamilies);
      onChangeOrchestratorConfig({
        ...normalizedOrchestrator,
        [role]: nextModelId,
      });
    };

    const renderOrchRoleRow = (
      role: 'planner' | 'executor',
      title: string,
      desc: string,
      roleFamilies: AntigravityModelFamily[],
    ) => {
      const currentRawId = normalizedOrchestrator[role];
      const parsed = splitModelId(currentRawId, roleFamilies);
      const roleEfforts = getSupportedEfforts(parsed.family);
      const currentEffort = parsed.effort;
      return (
        <div className="capy-settings-row" key={role}>
          <div className="capy-settings-row-info">
            <div className="capy-settings-row-title">{title}</div>
            <div className="capy-settings-row-desc">{desc}</div>
          </div>
          <div className="capy-settings-row-control capy-orch-row-controls">
            <select
              className="field-select orch-combo-select"
              aria-label={`Orchestrator ${title}`}
              disabled={savingOrchestratorConfig || !onChangeOrchestratorConfig}
              value={parsed.family.id}
              onChange={(e) =>
                handleChangeOrchRole(role, e.target.value, currentEffort, roleFamilies)
              }
            >
              {roleFamilies.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.displayName}
                </option>
              ))}
            </select>
            {roleEfforts.length > 1 && (
              <div className="orch-combo-efforts" role="group" aria-label={`${title} 思考强度`}>
                {roleEfforts.map((tier) => (
                  <button
                    key={tier}
                    type="button"
                    disabled={savingOrchestratorConfig || !onChangeOrchestratorConfig}
                    className={`orch-effort-btn ${tier === currentEffort ? 'active' : ''}`}
                    onClick={() =>
                      handleChangeOrchRole(role, parsed.family.id, tier, roleFamilies)
                    }
                  >
                    {EFFORT_LABELS[tier]?.short || tier}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      );
    };

    return (
      <div className="capy-settings-stack">
        {/* 1. Orchestrator 双模型编排组合 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">Orchestrator 编排模型组合</h2>
            <span className="capy-settings-group-meta">
              同步写入 Antigravity CLI settings.json
            </span>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              {renderOrchRoleRow(
                'planner',
                '规划者 (Planner)',
                '负责任务拆解、上下文研判与架构规划',
                plannerFamilies,
              )}
              {renderOrchRoleRow(
                'executor',
                '执行者 (Executor)',
                '负责代码修改、终端运行与测试验证',
                executorFamilies,
              )}
            </div>
          </div>
        </div>

        {/* 2. 官方 Antigravity 模型目录 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">官方 Antigravity 模型目录</h2>
            {onProbeRuntime && (
              <button
                type="button"
                className="btn ghost"
                disabled={probingRuntime}
                onClick={onProbeRuntime}
              >
                <IconRefresh size={14} />
                <span>{probingRuntime ? '探测中…' : '刷新探测'}</span>
              </button>
            )}
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              {officialFamilies.map((fam) => {
                const efforts = getSupportedEfforts(fam);
                const isOrch = isOrchestratorModelId(fam.id);
                return (
                  <div key={fam.id} className="capy-settings-row">
                    <div className="capy-settings-row-info">
                      <div className="capy-settings-row-title">{fam.displayName}</div>
                      <div className="capy-settings-row-desc">
                        {fam.group}
                        {fam.contextWindow ? ` · ${formatContextTokensShort(fam.contextWindow)}` : ''}
                      </div>
                    </div>
                    <div className="capy-settings-row-control">
                      {isOrch ? (
                        <span className="capy-model-capability-text">使用上方双模型组合</span>
                      ) : efforts.length > 1 ? (
                        <span className="capy-model-capability-pills">
                          {efforts.map((t) => EFFORT_LABELS[t]?.short || t).join(' / ')}
                        </span>
                      ) : (
                        <span className="capy-model-capability-text">标准推理</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* 3. 自定义模型（内置 Pi 引擎） */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">自定义模型（内置 Pi 引擎）</h2>
            {envStatus?.piAvailable ? (
              <span
                className="badge success"
                title={envStatus.piPath || 'Pi 运行时已就绪'}
              >
                Pi 就绪 ·{' '}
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
                className={`badge ${envStatus ? 'warning' : ''}`}
                title={envStatus?.piPath || '未检测到可用 Pi 运行时'}
              >
                {envStatus ? 'Pi 未就绪' : 'Pi 待探测'}
              </span>
            )}
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">第三方 API 端点（Pi 引擎）</div>
                  <div className="capy-settings-row-desc">
                    接入 OpenAI 兼容或 Anthropic 兼容 API（如 DeepSeek、Kimi、GLM、OpenRouter 或本地网关），通过内置 Pi Coding Agent 运行。
                  </div>
                </div>
                {!customFormOpen && (
                  <div className="capy-settings-row-control">
                    <button type="button" className="btn" onClick={onOpenAdd}>
                      <IconPlus size={14} />
                      <span>添加自定义模型</span>
                    </button>
                  </div>
                )}
              </div>

              {customModels.length > 0 ? (
                customModels.map((item) => {
                  const isTesting = Boolean(testingCardIds[item.id]);
                  const testRes = cardTestResults[item.id];
                  const awaitingConfirmDelete = confirmDeleteId === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`capy-settings-row is-stacked capy-custom-model-card ${
                        !item.enabled ? 'is-disabled' : ''
                      }`}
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
                          <span className="badge">
                            {formatContextTokensShort(item.contextWindow)}
                          </span>
                          {item.supportsThinking && (
                            <span className="badge primary">思考链</span>
                          )}
                        </div>

                        <div className="capy-custom-model-actions">
                          <button
                            type="button"
                            className="btn"
                            disabled={isTesting}
                            onClick={() => onTestCard(item)}
                          >
                            <IconRefresh size={14} />
                            <span>{isTesting ? '测试中…' : '测试连通'}</span>
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            title={`编辑 ${item.name}`}
                            onClick={() => {
                              setConfirmDeleteId(null);
                              onEdit(item);
                            }}
                          >
                            <IconEdit size={14} />
                          </button>
                          {awaitingConfirmDelete ? (
                            <div className="inline-confirm-group">
                              <span className="inline-confirm-label">删除？</span>
                              <button
                                type="button"
                                className="btn danger"
                                onClick={() => {
                                  setConfirmDeleteId(null);
                                  onDelete(item.id);
                                }}
                              >
                                确认
                              </button>
                              <button
                                type="button"
                                className="btn ghost"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="icon-btn"
                              title={`删除 ${item.name}`}
                              onClick={() => setConfirmDeleteId(item.id)}
                            >
                              <IconTrash size={14} />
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
                })
              ) : !customFormOpen ? (
                <div className="capy-settings-row capy-empty-hint">
                  尚未添加自定义模型；点击上方「添加自定义模型」接入第三方 API 端点。
                </div>
              ) : null}

              {customFormOpen && (
                <div className="capy-settings-row is-stacked capy-custom-model-form">
                  <div className="capy-custom-model-form-head">
                    <span>
                      {customForm.editingId ? '编辑自定义模型' : '添加自定义模型'}
                    </span>
                    <span className="capy-form-unsaved-note">
                      提交后直接保存并全局生效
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
                        className="field-input is-code"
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
                          className="field-input is-code capy-password-input"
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
                        className="field-input is-code"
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

                  <label className="capy-settings-row capy-settings-subrow is-clickable">
                    <div className="capy-settings-row-info">
                      <div className="capy-settings-row-title">支持思考链 / 推理模式</div>
                      <div className="capy-settings-row-desc">
                        开启后允许按低 / 中等 / 高 / 最高调节推理强度；关闭时显示标准推理
                      </div>
                    </div>
                    <div className="capy-settings-row-control">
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
                    </div>
                  </label>

                  {customFormError && (
                    <div className="capy-inline-feedback is-error">{customFormError}</div>
                  )}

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
                      className="btn"
                      disabled={testingCustomForm}
                      onClick={onTestForm}
                    >
                      <IconRefresh size={14} />
                      <span>{testingCustomForm ? '测试中…' : '测试连通'}</span>
                    </button>
                    <div style={{ flex: 1 }} />
                    <button type="button" className="btn ghost" disabled={savingModels} onClick={onCancelForm}>
                      取消
                    </button>
                    <button type="button" className="btn primary" disabled={savingModels} onClick={onSubmitForm}>
                      <IconCheck size={14} />
                      <span>
                        {savingModels ? '保存中…' : '保存并立即生效'}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  },
);
