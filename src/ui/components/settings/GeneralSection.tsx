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
  IconSettings,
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
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconSettings size={15} />
            <div className="capy-settings-section-title">外观与主题</div>
            <span className="badge success capy-badge-right">自动保存</span>
          </div>
          <div className="capy-settings-section-desc">
            选择工作台色彩外观，切换后立即应用并自动保存到本地。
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
        </section>

        {/* 本机常用项目目录 */}
        <section className="capy-settings-section">
          <div className="capy-settings-section-head">
            <IconFolder size={15} />
            <div className="capy-settings-section-title">本机常用项目目录</div>
            <span className="badge">{knownProjects.length + discoveredOnly.length} 个目录</span>
            <span className="badge success capy-badge-right">自动保存</span>
          </div>
          <div className="capy-settings-section-desc">
            固定在这里的代码仓库会优先出现在新建船长、新建会话与命令面板的工作目录列表中。
          </div>

          <form
            onSubmit={onAddProject}
            style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
          >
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
                <IconFolder size={13} />
                <span>{pickingFolder ? '选择中…' : '浏览…'}</span>
              </button>
            </div>
            <button
              type="submit"
              className="btn sm primary"
              style={{ height: 32 }}
              disabled={projectBusy || !newProjectPath.trim()}
            >
              <IconPlus size={12} />
              <span>添加</span>
            </button>
          </form>

          {projectFeedback && (
            <div
              className={projectFeedback.tone === 'error' ? 'error-banner' : undefined}
              style={
                projectFeedback.tone === 'ok'
                  ? { fontSize: 12, color: 'var(--primary)', fontWeight: 500 }
                  : undefined
              }
            >
              {projectFeedback.text}
            </div>
          )}

          {knownProjects.length > 0 ? (
            <div className="capy-project-list">
              {knownProjects.map((ws) => (
                <div key={ws.path} className="capy-project-row">
                  <div className="capy-project-main">
                    <span className="capy-project-name">
                      {ws.isGit ? <IconBranch size={13} /> : <IconFolder size={13} />}
                      <span>{ws.name}</span>
                    </span>
                    <span className="capy-project-path code" title={ws.path}>
                      {ws.path}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="icon-btn sm"
                    title={`移除 ${ws.name}`}
                    disabled={projectBusy}
                    onClick={() => onRemoveProject(ws.path)}
                  >
                    <IconTrash size={12.5} />
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <div className="capy-empty-hint">
              暂未手动固定目录。可通过上方「浏览…」加入，或从下方最近扫描的目录一键添加。
            </div>
          )}

          {discoveredOnly.length > 0 && (
            <div className="capy-discovered-projects">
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
                    {ws.isGit ? <IconBranch size={11} /> : <IconFolder size={11} />}
                    <span>{ws.name}</span>
                    <IconPlus size={10} />
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      </div>
    );
  },
);
