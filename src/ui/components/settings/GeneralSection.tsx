import React from 'react';
import {
  type ThemePreference,
  type WorkspaceOption,
} from '../../../shared/protocol';
import { isMacOS } from '../../platform';
import {
  IconBranch,
  IconFolder,
  IconMoon,
  IconMonitor,
  IconPlus,
  IconSun,
  IconTrash,
} from '../Icons';
import { THEME_OPTIONS } from './settingsHelpers';

export interface GeneralSectionProps {
  themePreference: ThemePreference;
  knownProjects: WorkspaceOption[];
  discoveredOnly: WorkspaceOption[];
  newProjectPath: string;
  pickingFolder: boolean;
  projectBusy: boolean;
  projectFeedback: { tone: 'ok' | 'error'; text: string } | null;
  onSelectTheme: (theme: ThemePreference) => void;
  onNewProjectPathChange: (value: string) => void;
  onPickProject: () => void;
  onAddProject: (e: React.FormEvent) => void;
  onQuickAddProject: (ws: WorkspaceOption) => void;
  onRemoveProject: (path: string) => void;
}

const ThemeIcon: React.FC<{ value: ThemePreference }> = ({ value }) => {
  if (value === 'light') return <IconSun size={14} />;
  if (value === 'dark') return <IconMoon size={14} />;
  return <IconMonitor size={14} />;
};

export const GeneralSection: React.FC<GeneralSectionProps> = React.memo(
  ({
    themePreference,
    knownProjects,
    discoveredOnly,
    newProjectPath,
    pickingFolder,
    projectBusy,
    projectFeedback,
    onSelectTheme,
    onNewProjectPathChange,
    onPickProject,
    onAddProject,
    onQuickAddProject,
    onRemoveProject,
  }) => {
    return (
      <div className="capy-settings-stack">
        {/* 外观与主题 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">外观与主题</h2>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row is-stacked">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">界面色彩主题</div>
                  <div className="capy-settings-row-desc">
                    选择浅色、深色或跟随系统外观，切换后立即应用
                  </div>
                </div>
                <div className="capy-theme-grid">
                  {THEME_OPTIONS.map((opt) => {
                    const active = themePreference === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`capy-theme-card ${active ? 'active' : ''}`}
                        onClick={() => onSelectTheme(opt.value)}
                      >
                        <div className={`capy-theme-preview is-${opt.value}`} aria-hidden="true">
                          <span className="capy-theme-preview-sidebar" />
                          <span className="capy-theme-preview-main">
                            <span className="capy-theme-preview-line is-accent" />
                            <span className="capy-theme-preview-line" />
                            <span className="capy-theme-preview-line is-short" />
                          </span>
                        </div>
                        <div className="capy-theme-card-meta">
                          <span className="capy-theme-card-title">
                            <ThemeIcon value={opt.value} />
                            <span>{opt.label}</span>
                          </span>
                          <span className="capy-theme-card-desc">{opt.desc}</span>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* 常用项目目录 */}
        <div className="capy-settings-group-block">
          <div className="capy-settings-group-label-row">
            <h2 className="capy-settings-group-title">常用项目目录</h2>
            <span className="capy-settings-group-meta">
              {knownProjects.length + discoveredOnly.length} 个目录
            </span>
          </div>
          <div className="capy-settings-group-bleed">
            <div className="capy-settings-group">
              <div className="capy-settings-row is-stacked">
                <div className="capy-settings-row-info">
                  <div className="capy-settings-row-title">固定代码仓库目录（可选）</div>
                  <div className="capy-settings-row-desc">
                    固定后将优先出现在新建会话、命令面板与船长派发目录列表中；留空也可全局统筹
                  </div>
                </div>

                <form onSubmit={onAddProject} className="capy-settings-inline-row">
                  <div className="input-with-picker" style={{ flex: '1 1 260px' }}>
                    <input
                      className="field-input"
                      value={newProjectPath}
                      onChange={(e) => onNewProjectPathChange(e.target.value)}
                      placeholder={
                        isMacOS()
                          ? '输入常用代码仓库路径，如 ~/projects/my-repo'
                          : '输入常用代码仓库路径，如 C:\\Ai\\my-repo'
                      }
                    />
                    <button
                      type="button"
                      className="btn-pick-folder"
                      disabled={projectBusy || pickingFolder}
                      onClick={onPickProject}
                    >
                      <IconFolder size={14} />
                      <span>{pickingFolder ? '选择中…' : '浏览…'}</span>
                    </button>
                  </div>
                  <button
                    type="submit"
                    className="btn primary"
                    disabled={projectBusy || !newProjectPath.trim()}
                  >
                    <IconPlus size={14} />
                    <span>添加</span>
                  </button>
                </form>

                {projectFeedback && (
                  <div
                    className={`capy-inline-feedback ${
                      projectFeedback.tone === 'error' ? 'is-error' : 'is-ok'
                    }`}
                  >
                    {projectFeedback.text}
                  </div>
                )}
              </div>

              {knownProjects.length > 0 ? (
                knownProjects.map((ws) => (
                  <div key={ws.path} className="capy-settings-row capy-project-row">
                    <div className="capy-project-main">
                      <span className="capy-project-name">
                        {ws.isGit ? <IconBranch size={14} /> : <IconFolder size={14} />}
                        <span>{ws.name}</span>
                      </span>
                      <span className="capy-project-path code" title={ws.path}>
                        {ws.path}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      title={`移除 ${ws.name}`}
                      disabled={projectBusy}
                      onClick={() => onRemoveProject(ws.path)}
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                ))
              ) : (
                <div className="capy-settings-row capy-empty-hint">
                  暂未手动固定目录。可通过上方「浏览…」加入，或从下方最近扫描目录一键添加。
                </div>
              )}

              {discoveredOnly.length > 0 && (
                <div className="capy-settings-row is-stacked capy-discovered-projects">
                  <div className="capy-discovered-label">最近识别的工作目录（点击直接固定）</div>
                  <div className="capy-discovered-chips">
                    {discoveredOnly.slice(0, 10).map((ws) => (
                      <button
                        key={ws.path}
                        type="button"
                        className="capy-discovered-chip"
                        title={`点击添加到常用目录：${ws.path}`}
                        disabled={projectBusy}
                        onClick={() => onQuickAddProject(ws)}
                      >
                        {ws.isGit ? <IconBranch size={12} /> : <IconFolder size={12} />}
                        <span>{ws.name}</span>
                        <IconPlus size={12} />
                      </button>
                    ))}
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
