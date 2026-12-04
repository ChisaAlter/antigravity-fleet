import React from 'react';
import {
  CREW_TIER_META,
  DEFAULT_COMPLEX_CREW_MODEL,
  DEFAULT_CREW_MODEL,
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
  IconSparkles,
  IconUndo,
} from '../Icons';
import { toAcpThoughtLevel } from '../../utils/paths';
import { ModelProfilePicker } from './ModelProfilePicker';
import {
  ACP_MODE_OPTIONS,
  CREW_ROLE_ROWS,
  EXECUTION_TARGET_OPTIONS,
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
  hasUnsaved?: boolean;
  worktreeBaseDir: string;
  pickingWorktreeBaseDir: boolean;
  confirmResetDefaults?: boolean;
  resettingDefaults?: boolean;
  saving?: boolean;
  onWorktreeBaseDirChange: (value: string) => void;
  onWorktreeBaseDirBlur?: () => void;
  onResetWorktreeBaseDir?: () => void;
  onPickWorktreeBaseDir: () => void;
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
  onRequestResetDefaults?: () => void;
  onConfirmResetDefaults?: () => void;
  onCancelResetDefaults?: () => void;
}

const DISPATCH_MODE_OPTIONS: Array<{ value: DispatchMode; title: string; short: string; desc: string }> = [
  {
    value: 'auto_async',
    title: '丝滑异步（默认）',
    short: '丝滑异步',
    desc: '船长拆单后直接并发派发船员执行，仅敏感权限与最终合并需你介入',
  },
  {
    value: 'confirm',
    title: '派发前需我确认',
    short: '派发确认',
    desc: '船长每次计划派发船员前，先在对话和收件箱生成派发确认卡待你批准',
  },
];

const ACP_MODE_SHORT_LABELS: Record<AcpMode, string> = {
  'accept-edits': '自动编辑',
  auto: '全自动',
  default: '默认询问',
  plan: '规划只读',
};

const EXEC_TARGET_SHORT_LABELS: Record<CrewExecutionTarget, string> = {
  local: '本机独立',
  lightweight: '轻量省内存',
  remote_ssh: '云端 SSH',
};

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
    worktreeBaseDir,
    pickingWorktreeBaseDir,
    confirmResetDefaults = false,
    resettingDefaults = false,
    saving = false,
    onWorktreeBaseDirChange,
    onWorktreeBaseDirBlur,
    onResetWorktreeBaseDir,
    onPickWorktreeBaseDir,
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
    onRequestResetDefaults,
    onConfirmResetDefaults,
    onCancelResetDefaults,
  }) => {
    const crewDefaultProfile = crewDefaults.defaultProfile!;
    const difficultyRouting = crewDefaults.difficultyRouting!;
    const activeAcpMode =
      ACP_MODE_OPTIONS.find((opt) => opt.value === defaultMode) ?? ACP_MODE_OPTIONS[0];
    const activeDispatchMode =
      DISPATCH_MODE_OPTIONS.find((item) => item.value === dispatchMode) ??
      DISPATCH_MODE_OPTIONS[0];
    const currentExecTarget = (crewDefaultProfile.executionTarget || 'local') as CrewExecutionTarget;
    const activeExecTarget =
      EXECUTION_TARGET_OPTIONS.find((opt) => opt.value === currentExecTarget) ??
      EXECUTION_TARGET_OPTIONS[0];

    return (
      <div className="capy-settings-stack">
        {/* 1. 船长模型与默认权限 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">船长默认模型与权限</h2>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row is-stacked">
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
                      patch.thoughtLevel ?? toAcpThoughtLevel('high') ?? 'high',
                    );
                  }}
                />
              </div>

              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">船长默认 ACP 权限模式</div>
                  <div className="capy-settings-row-desc">{activeAcpMode.desc}</div>
                </div>
                <div className="capy-settings-row-control">
                  <div
                    className="capy-segmented"
                    role="radiogroup"
                    aria-label="船长默认 ACP 权限模式"
                  >
                    {ACP_MODE_OPTIONS.map((opt) => {
                      const active = defaultMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={opt.desc}
                          className={`capy-segmented-btn ${active ? 'is-active' : ''}`}
                          onClick={() => onChangeDefaultMode(opt.value)}
                        >
                          {ACP_MODE_SHORT_LABELS[opt.value]}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 2. 舰队编排与上下文预算 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">调度策略与工作树存储</h2>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">默认船员派发模式</div>
                  <div className="capy-settings-row-desc">{activeDispatchMode.desc}</div>
                </div>
                <div className="capy-settings-row-control">
                  <div
                    className="capy-segmented"
                    role="radiogroup"
                    aria-label="默认船员派发模式"
                  >
                    {DISPATCH_MODE_OPTIONS.map((item) => {
                      const active = dispatchMode === item.value;
                      return (
                        <button
                          key={item.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={item.desc}
                          className={`capy-segmented-btn ${active ? 'is-active' : ''}`}
                          onClick={() => onChangeDispatchMode(item.value)}
                        >
                          {item.short}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">船员完工自动唤醒船长</div>
                  <div className="capy-settings-row-desc">
                    后台船员完成任务并写入报告后，自动向船长汇报摘要以推动下一阶段
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={autoWakeCaptain}
                    onChange={(e) => onChangeAutoWake(e.target.checked)}
                  />
                </div>
              </label>

              <div className="capy-settings-row is-stacked">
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
              </div>

              <div className="capy-settings-row is-stacked">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">Worktree 存储根目录（可选）</div>
                  <div className="capy-settings-row-desc">
                    新派发船员的 Git Worktree 将创建在此目录下，便于把占用迁出 C 盘（留空则使用默认数据目录）
                  </div>
                </div>
                <div className="capy-settings-inline-row">
                  <input
                    className="field-input is-code"
                    style={{ flex: '1 1 260px' }}
                    value={worktreeBaseDir}
                    placeholder="留空则使用默认数据目录下的 worktrees"
                    aria-label="Worktree 存储根目录"
                    onChange={(e) => onWorktreeBaseDirChange(e.target.value)}
                    onBlur={() => onWorktreeBaseDirBlur?.()}
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={pickingWorktreeBaseDir}
                    onClick={onPickWorktreeBaseDir}
                  >
                    {pickingWorktreeBaseDir ? '选择中…' : '选择目录…'}
                  </button>
                  {worktreeBaseDir.trim() && (
                    <button
                      type="button"
                      className="btn ghost"
                      onClick={() =>
                        onResetWorktreeBaseDir ? onResetWorktreeBaseDir() : onWorktreeBaseDirChange('')
                      }
                    >
                      恢复默认
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 3. 船员专属默认与智能难度分档 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">船员默认模型与智能难度分档</h2>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row is-stacked">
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
              </div>

              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">船员默认权限模式</div>
                  <div className="capy-settings-row-desc">未指定角色覆写时生效</div>
                </div>
                <div className="capy-settings-row-control">
                  <select
                    className="field-select"
                    style={{ minWidth: 210 }}
                    value={crewDefaultProfile.mode || ''}
                    onChange={(e) =>
                      onUpdateCrewDefaultProfile({
                        mode: (e.target.value || undefined) as AcpMode | undefined,
                      })
                    }
                  >
                    <option value="">跟随船长权限模式（默认）</option>
                    {ACP_MODE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    船员默认执行位置
                    {currentExecTarget === 'remote_ssh' && !remoteSshEnabled
                      ? '（需先在「运行环境与节点」启用 SSH）'
                      : ''}
                  </div>
                  <div className="capy-settings-row-desc">{activeExecTarget.desc}</div>
                </div>
                <div className="capy-settings-row-control">
                  <div
                    className="capy-segmented"
                    role="radiogroup"
                    aria-label="船员默认执行位置"
                  >
                    {EXECUTION_TARGET_OPTIONS.map((opt) => {
                      const active = currentExecTarget === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={opt.desc}
                          className={`capy-segmented-btn ${active ? 'is-active' : ''}`}
                          onClick={() => onUpdateCrewDefaultProfile({ executionTarget: opt.value })}
                        >
                          {EXEC_TARGET_SHORT_LABELS[opt.value]}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title capy-settings-inline-row">
                    <IconSparkles size={14} />
                    <span>船长按任务难度智能选档</span>
                    <span className={`badge ${difficultyRouting.enabled ? 'primary' : ''}`}>
                      {difficultyRouting.enabled ? '省额度推荐' : '已关闭'}
                    </span>
                  </div>
                  {!difficultyRouting.enabled && (
                    <div className="capy-settings-row-desc">
                      已关闭按任务难度分档；未单独设定角色覆写的船员将统一使用上方的通用默认模型。
                    </div>
                  )}
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={difficultyRouting.enabled}
                    onChange={(e) => onUpdateDifficultyRouting({ enabled: e.target.checked })}
                  />
                </div>
              </label>

              {difficultyRouting.enabled &&
                (['standard', 'complex'] as CrewDifficultyTier[]).map((tier) => {
                  const isComplex = tier === 'complex';
                  const prof =
                    (isComplex ? difficultyRouting.complex : difficultyRouting.standard) ?? {};
                  const showReset = isComplex
                    ? Boolean(
                        prof.model !== DEFAULT_COMPLEX_CREW_MODEL ||
                          (prof.thoughtLevel && prof.thoughtLevel !== DEFAULT_THOUGHT_LEVEL),
                      )
                    : Boolean(prof.model || prof.thoughtLevel);

                  return (
                    <div key={tier} className="capy-settings-row is-stacked capy-settings-subrow">
                      <div className="capy-crew-role-head">
                        <span className="capy-crew-role-title">{CREW_TIER_META[tier].label}</span>
                        <span className="capy-crew-role-desc">{CREW_TIER_META[tier].desc}</span>
                        {showReset && (
                          <button
                            type="button"
                            className="btn ghost capy-badge-right"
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

              <button
                type="button"
                className="capy-settings-row capy-crew-collapse-btn"
                onClick={onToggleRoleMatrix}
              >
                {roleMatrixOpen ? <IconChevDown size={14} /> : <IconChevRight size={14} />}
                <span>按船员角色固定覆写（优先级高于难度分档）</span>
                <span className="badge capy-badge-right">
                  {customizedRoleCount > 0 ? `已自定义 ${customizedRoleCount}/4` : '全部跟随默认'}
                </span>
              </button>

              {roleMatrixOpen &&
                CREW_ROLE_ROWS.map(({ role, title, desc }) => {
                  const prof = crewDefaults.roleProfiles?.[role] ?? {};
                  const hasRoleOverride = Boolean(
                    prof.model || prof.thoughtLevel || prof.mode || prof.executionTarget,
                  );

                  return (
                    <div
                      key={role}
                      className="capy-settings-row is-stacked capy-settings-subrow capy-crew-role-row"
                    >
                      <div className="capy-crew-role-head">
                        <span className="capy-crew-role-title">{title}</span>
                        <span className="capy-crew-role-desc">{desc}</span>
                        {hasRoleOverride && (
                          <button
                            type="button"
                            className="btn ghost capy-badge-right"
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

                        <label className="form-label capy-compact-field-label">
                          <span>权限模式</span>
                          <select
                            className="field-select is-compact"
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

                        <label className="form-label capy-compact-field-label">
                          <span>执行位置</span>
                          <select
                            className="field-select is-compact"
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
          </div>
        </div>

        {/* 4. 重置与维护 */}
        {onRequestResetDefaults && (
          <div className="capy-settings-group-block">
            <div className="capy-settings-group-label-row">
              <h2 className="capy-settings-group-title">重置与维护</h2>
            </div>
            <div className="capy-settings-group-bleed">
              <div className="capy-settings-group">
                <div className="capy-settings-row">
                  <div className="capy-settings-row-info">
                    <div className="capy-settings-row-title">恢复出厂默认设置</div>
                    <div className="capy-settings-row-desc">
                      重置主题、模型、派发策略、工作流与 SSH 为默认配置，保留常用目录与自定义模型
                    </div>
                  </div>
                  <div className="capy-settings-row-control">
                    {confirmResetDefaults ? (
                      <div className="inline-confirm-group capy-settings-reset-confirm">
                        <span className="inline-confirm-label">确认恢复默认？</span>
                        <button
                          type="button"
                          className="btn danger"
                          disabled={resettingDefaults || saving}
                          onClick={onConfirmResetDefaults}
                        >
                          {resettingDefaults ? '恢复中…' : '确认恢复'}
                        </button>
                        <button
                          type="button"
                          className="btn ghost"
                          disabled={resettingDefaults}
                          onClick={onCancelResetDefaults}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn"
                        disabled={saving || resettingDefaults}
                        onClick={onRequestResetDefaults}
                      >
                        <IconUndo size={14} />
                        <span>恢复默认设置</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);
