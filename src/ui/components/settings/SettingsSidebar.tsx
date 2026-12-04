import React, { useEffect, useMemo, useRef } from 'react';
import type { RuntimeEnvironmentStatus } from '../../../shared/protocol';
import {
  IconArrowLeft,
  IconClose,
  IconCloud,
  IconModel,
  IconRadar,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconSparkles,
  IconUsers,
} from '../Icons';
import {
  SETTINGS_NAV_GROUPS,
  SETTINGS_SECTIONS,
  matchesSettingsSection,
  type SettingsSectionId,
} from './settingsHelpers';

export const SETTINGS_SECTION_ICONS: Record<SettingsSectionId, React.ReactNode> = {
  general: <IconSettings size={14} />,
  models: <IconModel size={14} />,
  fleet: <IconUsers size={14} />,
  workflow: <IconSparkles size={14} />,
  runtime: <IconCloud size={14} />,
  remote: <IconRadar size={14} />,
};

export interface SettingsSidebarProps {
  activeSection: SettingsSectionId;
  searchQuery: string;
  sectionDirty?: Record<SettingsSectionId, boolean>;
  runtimeStatus: RuntimeEnvironmentStatus | null;
  widthPx?: number;
  sidebarCollapsed?: boolean;
  onSelectSection: (id: SettingsSectionId) => void;
  onSearchChange: (query: string) => void;
  onExitSettings: () => void;
  onToggleSidebar?: () => void;
}

export const SettingsSidebar: React.FC<SettingsSidebarProps> = React.memo(
  ({
    activeSection,
    searchQuery,
    runtimeStatus,
    widthPx,
    sidebarCollapsed = false,
    onSelectSection,
    onSearchChange,
    onExitSettings,
    onToggleSidebar,
  }) => {
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const hasSearchQuery = searchQuery.trim().length > 0;
    const matchedIds = useMemo(
      () => new Set(SETTINGS_SECTIONS.filter((s) => matchesSettingsSection(s, searchQuery)).map((s) => s.id)),
      [searchQuery],
    );

    const sectionsById = useMemo(
      () => new Map(SETTINGS_SECTIONS.map((s) => [s.id, s])),
      [],
    );

    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
          e.preventDefault();
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, []);

    const acpReady = Boolean(runtimeStatus?.acpReady && !runtimeStatus?.authRequired);
    const authRequired = Boolean(runtimeStatus?.authRequired);
    const dotClass = acpReady ? 'is-ok' : authRequired ? 'is-warn' : 'is-off';
    const footerLabel = acpReady
      ? `Antigravity${runtimeStatus?.acpVersion ? ` ${runtimeStatus.acpVersion}` : ' CLI 已就绪'}`
      : authRequired
        ? 'Antigravity 需登录'
        : '点击配置 CLI 运行环境';

    return (
      <aside
        className="sidebar capy-sidebar capy-settings-sidebar"
        style={
          widthPx && widthPx > 0
            ? { width: widthPx, minWidth: widthPx }
            : undefined
        }
        aria-label="设置导航侧栏"
      >
        <header className="settings-sidebar-header">
          <button
            type="button"
            className="settings-sidebar-back-btn"
            onClick={onExitSettings}
            title="返回工作区"
          >
            <IconArrowLeft size={14} />
            <span>设置</span>
          </button>
          <button
            type="button"
            className="icon-btn settings-sidebar-collapse-btn"
            onClick={() => onToggleSidebar?.()}
            title={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
            aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'}
          >
            <IconSidebar size={14} />
          </button>
        </header>

        <div className="settings-sidebar-search-wrap">
          <IconSearch size={14} className="settings-sidebar-search-icon" />
          <input
            ref={searchInputRef}
            type="text"
            className="capy-settings-search-input settings-sidebar-search-input"
            placeholder="搜索设置"
            value={searchQuery}
            aria-label="搜索设置项"
            onChange={(e) => onSearchChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && searchQuery) {
                e.stopPropagation();
                onSearchChange('');
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="settings-sidebar-search-clear"
              title="清空搜索"
              aria-label="清空搜索"
              onClick={() => onSearchChange('')}
            >
              <IconClose size={12} />
            </button>
          )}
        </div>

        <div className="settings-sidebar-nav" role="region" aria-label="设置分类">
          {SETTINGS_NAV_GROUPS.map((group) => (
            <nav key={group.id} className="capy-settings-nav-group" aria-label={group.label}>
              <div className="capy-settings-nav-label">{group.label}</div>
              {group.sectionIds.map((secId) => {
                const sec = sectionsById.get(secId);
                if (!sec) return null;
                const active = !hasSearchQuery && activeSection === sec.id;
                const matched = matchedIds.has(sec.id);
                return (
                  <button
                    key={sec.id}
                    type="button"
                    className={`capy-settings-nav-item settings-sidebar-item ${
                      active ? 'is-active' : ''
                    } ${hasSearchQuery && !matched ? 'is-dimmed' : ''}`}
                    onClick={() => {
                      onSelectSection(sec.id);
                      if (hasSearchQuery) onSearchChange('');
                    }}
                  >
                    <span className="capy-settings-nav-icon">{SETTINGS_SECTION_ICONS[sec.id]}</span>
                    <span className="settings-sidebar-item-label">{sec.title}</span>
                  </button>
                );
              })}
            </nav>
          ))}
        </div>

        <div className="capy-sidebar-dock settings-sidebar-footer">
          <button
            type="button"
            className={`settings-sidebar-status-btn ${activeSection === 'runtime' && !hasSearchQuery ? 'is-active' : ''}`}
            onClick={() => {
              onSelectSection('runtime');
              if (hasSearchQuery) onSearchChange('');
            }}
            title={runtimeStatus?.error || footerLabel}
          >
            <span className={`settings-sidebar-status-dot ${dotClass}`} aria-hidden="true" />
            <span className="settings-sidebar-status-text">{footerLabel}</span>
          </button>
        </div>
      </aside>
    );
  },
);
