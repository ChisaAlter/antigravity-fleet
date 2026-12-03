import React from 'react';
import {
  CREW_TIER_META,
  DEFAULT_COMPLEX_CREW_MODEL,
  DEFAULT_CREW_MODEL,
  DEFAULT_MODE,
  DEFAULT_THOUGHT_LEVEL,
  MAX_CONCURRENT_CREW_LIMIT,
  type AcpMode,
  type AcpThoughtLevel,
  type AntigravityModelFamily,
  type CrewDefaultsConfig,
  type CrewDifficultyTier,
  type CrewExecutionTarget,
  type CrewModelProfile,
  type CrewRole,
  type DispatchMode,
} from '../../../shared/protocol';
import {
  IconChevDown,
  IconChevRight,
  IconHelm,
  IconSparkles,
  IconUsers,
} from '../Icons';
import { ModelProfilePicker } from './ModelProfilePicker';
import {
  ACP_MODE_OPTIONS,
  CREW_ROLE_ROWS,
  EXECUTION_TARGET_OPTIONS,
  effortToThoughtLevel,
  type GroupedModelFamily,
} from './settingsHelpers';

export interface FleetSectionProps {
  defaultModel: string;
  defaultThoughtLevel: string;
  defaultMode: AcpMode | string;
  dispatchMode: DispatchMode;
  autoWakeCaptain: boolean;
  maxCrewInput: string;
  maxCrewError: string | null;
  autoCompactInput: string;
  autoCompactError: string | null;
  crewDefaults: CrewDefaultsConfig;
  remoteSshEnabled: boolean;
  families: AntigravityModelFamily[];
  groupedFamilies: GroupedModelFamily[];
  roleMatrixOpen: boolean;
  customizedRoleCount: number;
  hasUnsaved: boolean;
  onChangeCaptainModel: (model: string, thoughtLevel: AcpThoughtLevel) => void;
  onChangeDefaultMode: (mode: AcpMode) => void;
  onChangeDispatchMode: (mode: DispatchMode) => void;
  onChangeAutoWake: (enabled: boolean) => void;
  onMaxCrewInputChange: (raw: string) => void;
  onMaxCrewInputBlur: () => void;
  onAutoCompactInputChange: (raw: string) => void;
  onAutoCompactInputBlur: () => void;
  onUpdateCrewDefaultProfile: (patch: Partial<CrewModelProfile>) => void;
  onUpdateDifficultyRouting: (patch: {
    enabled?: boolean;
    standard?: Partial<CrewModelProfile>;
    complex?: Partial<CrewModelProfile>;
  }) => void;
  onToggleRoleMatrix: () => void;
  onUpdateCrewRoleProfile: (role: CrewRole, patch: Partial<CrewModelProfile>) => void;
}

const DISPATCH_MODE_OPTIONS: Array<{ value: DispatchMode; title: string; desc: string }> = [
  {
    value: 'auto_async',
    title: '丝滑异步（默认）',
    desc: '船长拆单后直接并发派发船员执行，仅敏感权限与最终合并需你介入',
  },
  {
    value: 'confirm',
    title: '派发前需我确认',
    desc: '船长每次计划派发船员前，先在对话和收件箱生成派发确认卡待你批准',
  },
];

export const FleetSection: React.FC<FleetSectionProps> = React.memo(
  ({
    defaultModel,
    defaultThoughtLevel,
    defaultMode,
    dispatchMode,
    autoWakeCaptain,
    maxCrewInput,
    maxCrewError,
    autoCompactInput,
    autoCompactError,
    crewDefaults,
    remoteSshEnabled,
    families,
    groupedFamilies,
    roleMatrixOpen,
    customizedRoleCount,
    hasUnsaved,
    onChangeCaptainModel,
    onChangeDefaultMode,
    onChangeDispatchMode,
    onChangeAutoWake,
    onMaxCrewInputChange,
    onMaxCrewInputBlur,
    onAutoCompactInputChange,
    onAutoCompactInputBlur,
    onUpdateCrewDefaultProfile,
    onUpdateDifficultyRouting,
    onToggleRoleMatrix,
    onUpdateCrewRoleProfile,
  }) => {
    const crewDefaultProfile = crewDefaults.defaultProfile!;
    const difficultyRouting = crewDefaults.difficultyRouting!;

    return (
      <div className="capy-settings-stack">
        {/* 1. 船长模型与默认权限 */}
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconHelm size={15} />
            <div className="capy-settings-section-title">船长模型与默认权限</div>
            {hasUnsaved && (
              <span className="capy-settings-dirty-hint">未保存</span>
            )}
          </div>
          <div className="capy-settings-section-desc">
            新船长默认使用的主模型与 ACP 权限策略；支持官方与第 3 栏启用的自定义模型，也可在主面板顶栏菜单按单个会话切换。
          </div>

          <ModelProfilePicker
            label="船长默认模型与思考强度"
            model={defaultModel}
            thoughtLevel={defaultThoughtLevel}
            families={families}
            groupedFamilies={groupedFamilies}
            onChange={(patch) => {
              if (!patch.model) return;
              onChangeCaptainModel(
                patch.model,
                patch.thoughtLevel ?? effortToThoughtLevel('high'),
              );
            }}
          />

          <div className="form-label">
            <span>船长默认 ACP 权限模式</span>
            <div className="acp-mode-grid">
              {ACP_MODE_OPTIONS.map((opt) => {
                const active = defaultMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`acp-mode-card ${active ? 'active' : ''}`}
                    onClick={() => onChangeDefaultMode(opt.value)}
                  >
                    <span className="acp-mode-card-title">{opt.label}</span>
                    <span className="acp-mode-card-desc">{opt.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>

        {/* 2. 船长编排策略 */}
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <div className="capy-settings-section-title">舰队编排与上下文预算</div>
          </div>

          <div className="form-label">
            <span>默认船员派发模式</span>
            <div className="acp-mode-grid">
              {DISPATCH_MODE_OPTIONS.map((item) => {
                const active = dispatchMode === item.value;
                return (
                  <button
                    key={item.value}
                    type="button"
                    className={`acp-mode-card ${active ? 'active' : ''}`}
                    onClick={() => onChangeDispatchMode(item.value)}
                  >
                    <span className="acp-mode-card-title">{item.title}</span>
                    <span className="acp-mode-card-desc">{item.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <label className="capy-settings-toggle-row">
            <div>
              <div style={{ fontSize: 13, fontWeight: 600 }}>船员完工自动唤醒船长</div>
              <div className="capy-settings-section-desc">
                后台船员完成任务并写入报告后，自动向船长汇报摘要以推动下一阶段
              </div>
            </div>
            <input
              type="checkbox"
              className="toggle-switch"
              checked={autoWakeCaptain}
              onChange={(e) => onChangeAutoWake(e.target.checked)}
            />
          </label>

          <div className="settings-grid">
            <label className="form-label">
              <span>最大并行船员数（默认 3，上限 {MAX_CONCURRENT_CREW_LIMIT}）</span>
              <input
                type="number"
                min={1}
                max={MAX_CONCURRENT_CREW_LIMIT}
                step={1}
                className={`field-input ${maxCrewError ? 'is-invalid' : ''}`}
                value={maxCrewInput}
                onChange={(e) => onMaxCrewInputChange(e.target.value)}
                onBlur={onMaxCrewInputBlur}
              />
              {maxCrewError && <span className="capy-field-error">{maxCrewError}</span>}
            </label>

            <label className="form-label">
              <span>上下文自动压缩阈值 (tokens)</span>
              <input
                type="number"
                min={20000}
                step={10000}
                className={`field-input ${autoCompactError ? 'is-invalid' : ''}`}
                value={autoCompactInput}
                onChange={(e) => onAutoCompactInputChange(e.target.value)}
                onBlur={onAutoCompactInputBlur}
              />
              {autoCompactError && <span className="capy-field-error">{autoCompactError}</span>}
            </label>
          </div>
        </section>

        {/* 3. 船员专属默认与智能难度分档 */}
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconUsers size={15} />
            <div className="capy-settings-section-title">船员默认与智能难度分档</div>
            <span className="badge primary capy-badge-right">独立于船长默认</span>
          </div>
          <div className="capy-settings-section-desc">
            配置派发船员的通用模型、权限与运行位置；开启按难度智能分档后，船长会依据任务复杂度在常规档与高难档间自动选型，并支持按四类角色设置固定覆写。
          </div>

          <ModelProfilePicker
            label="船员通用默认模型与思考强度"
            model={crewDefaultProfile.model || DEFAULT_CREW_MODEL}
            thoughtLevel={crewDefaultProfile.thoughtLevel}
            families={families}
            groupedFamilies={groupedFamilies}
            onChange={(patch) =>
              onUpdateCrewDefaultProfile({
                model: patch.model,
                thoughtLevel: patch.thoughtLevel,
              })
            }
          />

          <label className="form-label">
            <span>船员默认权限模式</span>
            <select
              className="field-select"
              value={crewDefaultProfile.mode || DEFAULT_MODE}
              onChange={(e) => onUpdateCrewDefaultProfile({ mode: e.target.value as AcpMode })}
            >
              {ACP_MODE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <div className="form-label">
            <span>
              船员默认执行位置
              {crewDefaultProfile.executionTarget === 'remote_ssh' && !remoteSshEnabled
                ? '（需先在「运行环境与远程节点」启用 SSH）'
                : ''}
            </span>
            <div className="capy-target-grid">
              {EXECUTION_TARGET_OPTIONS.map((opt) => {
                const active = (crewDefaultProfile.executionTarget || 'local') === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`acp-mode-card ${active ? 'active' : ''}`}
                    onClick={() => onUpdateCrewDefaultProfile({ executionTarget: opt.value })}
                  >
                    <span className="acp-mode-card-title">{opt.title}</span>
                    <span className="acp-mode-card-desc">{opt.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* 船长按任务难度智能选档 */}
          <div className="capy-tier-routing-card">
            <div className="capy-tier-toggle-row">
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <IconSparkles size={14} />
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--fg-primary)' }}>
                  船长按任务难度智能选档
                </span>
                <span className={`badge ${difficultyRouting.enabled ? 'primary' : ''}`}>
                  {difficultyRouting.enabled ? '省额度推荐' : '已关闭'}
                </span>
              </div>
              <label className="capy-inline-switch-label">
                <span>启用难度分档</span>
                <input
                  type="checkbox"
                  className="toggle-switch"
                  checked={difficultyRouting.enabled}
                  onChange={(e) => onUpdateDifficultyRouting({ enabled: e.target.checked })}
                />
              </label>
            </div>

            {difficultyRouting.enabled ? (
              <div className="capy-crew-role-matrix">
                {(['standard', 'complex'] as CrewDifficultyTier[]).map((tier) => {
                  const isComplex = tier === 'complex';
                  const prof = (isComplex
                    ? difficultyRouting.complex
                    : difficultyRouting.standard) ?? {};
                  const showReset = isComplex
                    ? Boolean(
                        prof.model !== DEFAULT_COMPLEX_CREW_MODEL ||
                          (prof.thoughtLevel && prof.thoughtLevel !== DEFAULT_THOUGHT_LEVEL),
                      )
                    : Boolean(prof.model || prof.thoughtLevel);

                  return (
                    <div key={tier} className="capy-crew-role-row">
                      <div className="capy-crew-role-head">
                        <span className="capy-crew-role-title">
                          {CREW_TIER_META[tier].label}
                        </span>
                        <span className="capy-crew-role-desc">
                          {CREW_TIER_META[tier].desc}
                        </span>
                        {showReset && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            style={{ marginLeft: 'auto', height: 22, fontSize: 11 }}
                            onClick={() =>
                              onUpdateDifficultyRouting({
                                [tier]: isComplex
                                  ? {
                                      model: DEFAULT_COMPLEX_CREW_MODEL,
                                      thoughtLevel: DEFAULT_THOUGHT_LEVEL,
                                    }
                                  : { model: undefined, thoughtLevel: undefined },
                              })
                            }
                          >
                            {isComplex ? '恢复推荐默认' : '恢复跟随默认'}
                          </button>
                        )}
                      </div>

                      <div className="capy-tier-fields">
                        <ModelProfilePicker
                          layout="grid"
                          compact
                          allowInherit={!isComplex}
                          inheritModelLabel="跟随船员通用默认"
                          inheritThoughtLabel="跟随默认"
                          model={prof.model}
                          thoughtLevel={prof.thoughtLevel}
                          families={families}
                          groupedFamilies={groupedFamilies}
                          onChange={(patch) =>
                            onUpdateDifficultyRouting({
                              [tier]: patch,
                            })
                          }
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="capy-settings-section-desc">
                已关闭按任务难度分档；未单独设定角色覆写的船员将统一使用上方的通用默认模型。
              </div>
            )}
          </div>

          {/* 4 角色固定覆写矩阵 */}
          <div>
            <button
              type="button"
              className="capy-crew-collapse-btn"
              onClick={onToggleRoleMatrix}
            >
              {roleMatrixOpen ? <IconChevDown size={13} /> : <IconChevRight size={13} />}
              <span>按船员角色固定覆写（高级 · 优先级高于难度分档）</span>
              <span className="badge" style={{ marginLeft: 'auto' }}>
                {customizedRoleCount > 0 ? `已自定义 ${customizedRoleCount}/4` : '全部跟随默认'}
              </span>
            </button>

            {roleMatrixOpen && (
              <div className="capy-crew-role-matrix">
                {CREW_ROLE_ROWS.map(({ role, title, desc }) => {
                  const prof = crewDefaults.roleProfiles?.[role] ?? {};
                  const hasRoleOverride = Boolean(
                    prof.model || prof.thoughtLevel || prof.mode || prof.executionTarget,
                  );

                  return (
                    <div key={role} className="capy-crew-role-row">
                      <div className="capy-crew-role-head">
                        <span className="capy-crew-role-title">{title}</span>
                        <span className="capy-crew-role-desc">{desc}</span>
                        {hasRoleOverride && (
                          <button
                            type="button"
                            className="btn ghost sm"
                            style={{ marginLeft: 'auto', height: 22, fontSize: 11 }}
                            onClick={() =>
                              onUpdateCrewRoleProfile(role, {
                                model: undefined,
                                thoughtLevel: undefined,
                                mode: undefined,
                                executionTarget: undefined,
                              })
                            }
                          >
                            恢复跟随默认
                          </button>
                        )}
                      </div>

                      <div className="capy-crew-role-fields">
                        <ModelProfilePicker
                          layout="grid"
                          compact
                          allowInherit
                          inheritModelLabel="自动（跟随难度分档 / 默认）"
                          inheritThoughtLabel="跟随默认"
                          model={prof.model}
                          thoughtLevel={prof.thoughtLevel}
                          families={families}
                          groupedFamilies={groupedFamilies}
                          onChange={(patch) => onUpdateCrewRoleProfile(role, patch)}
                        />

                        <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                          <span>权限模式</span>
                          <select
                            className="field-select"
                            style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                            value={prof.mode || ''}
                            onChange={(e) =>
                              onUpdateCrewRoleProfile(role, {
                                mode: (e.target.value as AcpMode) || undefined,
                              })
                            }
                          >
                            <option value="">跟随默认</option>
                            <option value="auto">全自动 (auto)</option>
                            <option value="accept-edits">自动编辑</option>
                            <option value="default">默认询问</option>
                            <option value="plan">规划只读 (plan)</option>
                          </select>
                        </label>

                        <label className="form-label" style={{ gap: 3, fontSize: 11 }}>
                          <span>执行位置</span>
                          <select
                            className="field-select"
                            style={{ height: 30, padding: '0 8px', fontSize: 12 }}
                            value={prof.executionTarget || ''}
                            onChange={(e) =>
                              onUpdateCrewRoleProfile(role, {
                                executionTarget:
                                  (e.target.value as CrewExecutionTarget) || undefined,
                              })
                            }
                          >
                            <option value="">跟随默认</option>
                            <option value="local">本机独立</option>
                            <option value="lightweight">轻量省内存</option>
                            <option value="remote_ssh">云端 SSH</option>
                          </select>
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>
    );
  },
);
