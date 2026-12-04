import React from 'react';
import {
  type RuntimeEnvironmentStatus,
  type WorkflowPolicy,
} from '../../../shared/protocol';
import { REVIEW_GATE_OPTIONS } from './settingsHelpers';

export interface WorkflowSectionProps {
  envStatus: RuntimeEnvironmentStatus | null;
  workflowPolicy: WorkflowPolicy;
  onUpdateField: <K extends keyof WorkflowPolicy>(key: K, value: WorkflowPolicy[K]) => void;
}

export const WorkflowSection: React.FC<WorkflowSectionProps> = React.memo(
  ({ envStatus, workflowPolicy, onUpdateField }) => {
    const activeReviewGate =
      REVIEW_GATE_OPTIONS.find((opt) => opt.value === workflowPolicy.reviewGateMode) ??
      REVIEW_GATE_OPTIONS[1];

    return (
      <div className="capy-settings-stack">
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">Poteto (pstack) 方法论策略</h2>
            <span className={`badge ${envStatus?.pstackDetected ? 'success' : ''}`}>
              {envStatus?.pstackDetected
                ? `pstack v${envStatus.pstackVersion || '0.9'} (${envStatus.pstackSkillCount ?? 0} 技能)`
                : '内置策略'}
            </span>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <label className="capy-settings-row is-clickable">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">启用 Poteto 工作流编排</div>
                  <div className="capy-settings-row-desc">
                    在船长提示词注入 pstack 工具路由映射，约束复杂任务先拆解再派发船员
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    checked={workflowPolicy.enabled}
                    onChange={(e) => onUpdateField('enabled', e.target.checked)}
                  />
                </div>
              </label>

              <label
                className={`capy-settings-row is-clickable ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}
              >
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    复杂改动前先 <code>/how + /architect</code> 与 <code>clarify_questions</code>
                  </div>
                  <div className="capy-settings-row-desc">
                    大型功能或跨文件重构先出接口契约与模块草图，明确关键分歧后再派编码船员
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    disabled={!workflowPolicy.enabled}
                    checked={workflowPolicy.designBeforeComplexCode}
                    onChange={(e) => onUpdateField('designBeforeComplexCode', e.target.checked)}
                  />
                </div>
              </label>

              <label
                className={`capy-settings-row is-clickable ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}
              >
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    关键逻辑改动前先跑 <code>/blast-radius</code>
                  </div>
                  <div className="capy-settings-row-desc">
                    修改核心路径、协议或公共接口前先派探索船员实证上下游调用与影响面
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    disabled={!workflowPolicy.enabled}
                    checked={workflowPolicy.blastRadiusBeforeCriticalEdit}
                    onChange={(e) =>
                      onUpdateField('blastRadiusBeforeCriticalEdit', e.target.checked)
                    }
                  />
                </div>
              </label>

              <label
                className={`capy-settings-row is-clickable ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}
              >
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    编码船员完工前自查 <code>/deslop</code> + <code>/no-comments</code>
                  </div>
                  <div className="capy-settings-row-desc">
                    提交汇报前自动清理冗余防守代码、AI 模板注释与无关改动
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    disabled={!workflowPolicy.enabled}
                    checked={workflowPolicy.autoDeslopBeforeReport}
                    onChange={(e) => onUpdateField('autoDeslopBeforeReport', e.target.checked)}
                  />
                </div>
              </label>

              <label
                className={`capy-settings-row is-clickable ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}
              >
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">
                    在 Drive 维护 <code>decisions.tsv</code> 决策审计轨迹
                  </div>
                  <div className="capy-settings-row-desc">
                    追加记录架构选择、否决原因与证据，可在 Drive 面板直接查阅
                  </div>
                </div>
                <div className="capy-settings-row-control">
                  <input
                    type="checkbox"
                    className="toggle-switch"
                    disabled={!workflowPolicy.enabled}
                    checked={workflowPolicy.enableDecisionTrail}
                    onChange={(e) => onUpdateField('enableDecisionTrail', e.target.checked)}
                  />
                </div>
              </label>
            </div>
          </div>
        </div>

        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">Worktree 合并前审查门禁</h2>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">合并前审查门禁模式</div>
                  <div className="capy-settings-row-desc">{activeReviewGate.desc}</div>
                </div>
                <div className="capy-settings-row-control">
                  <div
                    className="capy-segmented"
                    role="radiogroup"
                    aria-label="Worktree 合并前审查门禁"
                  >
                    {REVIEW_GATE_OPTIONS.map((opt) => {
                      const active = workflowPolicy.reviewGateMode === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          title={opt.desc}
                          className={`capy-segmented-btn ${active ? 'is-active' : ''}`}
                          onClick={() => onUpdateField('reviewGateMode', opt.value)}
                        >
                          {opt.title}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  },
);
