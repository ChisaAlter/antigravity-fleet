import React from 'react';
import {
  type RuntimeEnvironmentStatus,
  type WorkflowPolicy,
} from '../../../shared/protocol';
import { IconSparkles } from '../Icons';
import { REVIEW_GATE_OPTIONS } from './settingsHelpers';

export interface WorkflowSectionProps {
  envStatus: RuntimeEnvironmentStatus | null;
  workflowPolicy: WorkflowPolicy;
  onUpdateField: <K extends keyof WorkflowPolicy>(key: K, value: WorkflowPolicy[K]) => void;
}

export const WorkflowSection: React.FC<WorkflowSectionProps> = React.memo(
  ({ envStatus, workflowPolicy, onUpdateField }) => {
    return (
      <div className="capy-settings-stack">
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconSparkles size={15} />
            <div className="capy-settings-section-title">Poteto (pstack) 工程工作流策略</div>
            {envStatus?.pstackDetected ? (
              <span className="badge success capy-badge-right">
                已检测到本机 pstack v{envStatus.pstackVersion || '0.9'}（
                {envStatus.pstackSkillCount ?? 0} 个技能）
              </span>
            ) : (
              <span className="badge capy-badge-right">
                未检测到本机 pstack（使用内置编排策略）
              </span>
            )}
          </div>
          <div className="capy-settings-section-desc">
            将 Poteto 方法论（先设计、查影响面、完工去噪、独立审查门禁与决策审计轨迹）直接融入船长调度与 Worktree 验收闭环。
          </div>

          <div className="capy-policy-list">
            <label className="capy-policy-card">
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>启用 Poteto 工作流编排</div>
                <div className="capy-settings-section-desc">
                  自动在船长提示词注入 pstack 工具路由映射，约束复杂任务先拆解再派发船员
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                checked={workflowPolicy.enabled}
                onChange={(e) => onUpdateField('enabled', e.target.checked)}
              />
            </label>

            <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  复杂 / 跨文件改动前先 <code>/how + /architect</code> 与 <code>clarify_questions</code>
                </div>
                <div className="capy-settings-section-desc">
                  大型功能或重构先出接口契约与模块草图，明确关键设计分歧后再派编码船员
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                disabled={!workflowPolicy.enabled}
                checked={workflowPolicy.designBeforeComplexCode}
                onChange={(e) => onUpdateField('designBeforeComplexCode', e.target.checked)}
              />
            </label>

            <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  关键逻辑改动前先派探索船员跑 <code>/blast-radius</code>
                </div>
                <div className="capy-settings-section-desc">
                  修改核心路径、协议或公共接口前先实证上下游调用与影响范围
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                disabled={!workflowPolicy.enabled}
                checked={workflowPolicy.blastRadiusBeforeCriticalEdit}
                onChange={(e) =>
                  onUpdateField('blastRadiusBeforeCriticalEdit', e.target.checked)
                }
              />
            </label>

            <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  编码船员完工前自查 <code>/deslop</code> + <code>/no-comments</code>
                </div>
                <div className="capy-settings-section-desc">
                  编码船员提交汇报前自动清理冗余防守代码、AI 模板注释与无关改动
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                disabled={!workflowPolicy.enabled}
                checked={workflowPolicy.autoDeslopBeforeReport}
                onChange={(e) => onUpdateField('autoDeslopBeforeReport', e.target.checked)}
              />
            </label>

            <label className={`capy-policy-card ${!workflowPolicy.enabled ? 'is-disabled' : ''}`}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  长任务在 Drive 维护 <code>decisions.tsv</code> 决策审计轨迹
                </div>
                <div className="capy-settings-section-desc">
                  采用追加写入方式沉淀架构选择、否决原因与证据，可在右侧 Drive 面板直接查阅
                </div>
              </div>
              <input
                type="checkbox"
                className="toggle-switch"
                disabled={!workflowPolicy.enabled}
                checked={workflowPolicy.enableDecisionTrail}
                onChange={(e) => onUpdateField('enableDecisionTrail', e.target.checked)}
              />
            </label>
          </div>

          <div className="form-label">
            <span>Worktree 合并前独立审查门禁 (reviewGateMode)</span>
            <div className="capy-review-gate-grid">
              {REVIEW_GATE_OPTIONS.map((opt) => {
                const active = workflowPolicy.reviewGateMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`acp-mode-card ${active ? 'active' : ''}`}
                    onClick={() => onUpdateField('reviewGateMode', opt.value)}
                  >
                    <span className="acp-mode-card-title">{opt.title}</span>
                    <span className="acp-mode-card-desc">{opt.desc}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      </div>
    );
  },
);
