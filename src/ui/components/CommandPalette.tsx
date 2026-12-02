import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  findAvatarPreset,
  type CaptainId,
  type CaptainMeta,
  type CaptainTask,
  type Jam,
  type JamId,
  type ThemePreference,
} from '../../shared/protocol';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconBranch,
  IconCheckSquare,
  IconClose,
  IconInbox,
  IconNewThread,
  IconPlus,
  IconRightPanel,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconThread,
} from './Icons';
import { formatShortcut } from '../platform';

export interface CommandPaletteProps {
  open: boolean;
  captains: CaptainMeta[];
  jams: Jam[];
  tasks: CaptainTask[];
  liveAskCount: number;
  themePreference: ThemePreference;
  sidebarOpen: boolean;
  bridgeOpen: boolean;
  canToggleBridge?: boolean;
  onClose: () => void;
  onSelectCaptain: (captainId: CaptainId) => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId) => void;
  onSelectSession: (sessionJamId: JamId) => void;
  onSelectTask: (captainId: CaptainId) => void;
  onNewCaptain: () => void;
  onCreateSession: () => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onToggleSidebar: () => void;
  onToggleBridge: () => void;
  onSetTheme: (theme: ThemePreference) => void;
}

interface PaletteItem {
  id: string;
  group: string;
  title: string;
  subtitle?: string;
  badge?: string;
  shortcut?: string;
  searchText: string;
  icon: React.ReactNode;
  action: () => void;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  captains,
  jams,
  tasks,
  liveAskCount,
  themePreference,
  sidebarOpen,
  bridgeOpen,
  canToggleBridge = true,
  onClose,
  onSelectCaptain,
  onSelectCrew,
  onSelectSession,
  onSelectTask,
  onNewCaptain,
  onCreateSession,
  onOpenNeedsYou,
  onOpenSettings,
  onToggleSidebar,
  onToggleBridge,
  onSetTheme,
}) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  const jamsById = useMemo(() => new Map(jams.map((j) => [j.id, j])), [jams]);
  const captainsById = useMemo(
    () => new Map(captains.map((c) => [c.jamId, c])),
    [captains],
  );

  const allItems = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    // 1. Quick Actions
    list.push({
      id: 'act:new-captain',
      group: '快捷操作',
      title: '新建船长',
      subtitle: '创建常驻船长与专属 Drive 工作区',
      shortcut: formatShortcut('N'),
      searchText: '新建船长 new captain create',
      icon: <IconPlus size={14} />,
      action: () => {
        onClose();
        onNewCaptain();
      },
    });
    list.push({
      id: 'act:new-session',
      group: '快捷操作',
      title: '新建独立会话',
      subtitle: '秒开轻量独立对话会话，支持随时升级为船长',
      searchText: '新建独立会话 新建会话 new session thread chat',
      icon: <IconNewThread size={14} />,
      action: () => {
        onClose();
        onCreateSession();
      },
    });
    list.push({
      id: 'act:needs-you',
      group: '快捷操作',
      title: '打开待你审批收件箱',
      subtitle: liveAskCount > 0 ? `${liveAskCount} 条待处理审批或确认` : '当前无待处理审批',
      badge: liveAskCount > 0 ? String(liveAskCount) : undefined,
      searchText: '待你审批 inbox approval ask permission',
      icon: <IconInbox size={14} />,
      action: () => {
        onClose();
        onOpenNeedsYou();
      },
    });
    if (canToggleBridge) {
      list.push({
        id: 'act:toggle-bridge',
        group: '快捷操作',
        title: bridgeOpen ? '收起右侧舰桥面板' : '展开右侧舰桥面板',
        subtitle: '概览 · 任务板 · Captain Drive',
        searchText: '舰桥面板 bridge panel tasks drive 概览 任务',
        icon: <IconRightPanel size={14} />,
        action: () => {
          onClose();
          onToggleBridge();
        },
      });
    }
    list.push({
      id: 'act:toggle-sidebar',
      group: '快捷操作',
      title: sidebarOpen ? '收起左侧边栏' : '展开左侧边栏',
      shortcut: formatShortcut('B'),
      searchText: '侧栏 sidebar toggle',
      icon: <IconSidebar size={14} />,
      action: () => {
        onClose();
        onToggleSidebar();
      },
    });
    list.push({
      id: 'act:settings',
      group: '快捷操作',
      title: '打开设置',
      subtitle: '外观、编排策略、默认模型、自定义模型与 ACP 诊断',
      shortcut: formatShortcut(','),
      searchText: '设置 settings preferences model custom pi acp',
      icon: <IconSettings size={14} />,
      action: () => {
        onClose();
        onOpenSettings();
      },
    });

    const themeChoices: Array<{ value: ThemePreference; label: string; kw: string }> = [
      { value: 'light', label: '浅色外观', kw: 'light 浅色 亮色 theme 主题' },
      { value: 'dark', label: '深色外观', kw: 'dark 深色 暗色 theme 主题' },
      { value: 'system', label: '跟随系统外观', kw: 'system 系统 自动 theme 主题' },
    ];
    for (const tc of themeChoices) {
      list.push({
        id: `theme:${tc.value}`,
        group: '外观主题',
        title: `切换为${tc.label}`,
        badge: themePreference === tc.value ? '当前' : undefined,
        searchText: tc.kw,
        icon: (
          <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
            <circle cx="12" cy="12" r="8" />
            <path d="M12 4a8 8 0 0 1 0 16V4Z" fill="currentColor" stroke="none" />
          </svg>
        ),
        action: () => {
          onClose();
          onSetTheme(tc.value);
        },
      });
    }

    // 2. Captains
    for (const cap of captains) {
      const jam = jamsById.get(cap.jamId);
      if (!jam || jam.status === 'archived') continue;
      const preset = findAvatarPreset(cap.avatar);
      const isWorking = jam.status === 'working';
      list.push({
        id: `cap:${cap.jamId}`,
        group: '我的船长',
        title: cap.alias || jam.title || jam.code,
        subtitle: cap.defaultWorkspacePath || cap.description || '船长专属 Drive',
        badge: isWorking ? '运行中' : cap.paused ? '已暂停' : undefined,
        searchText: `${cap.alias} ${jam.code} ${jam.title} ${cap.description} ${cap.defaultWorkspacePath}`,
        icon: (
          <span
            style={{
              display: 'inline-flex',
              borderRadius: 6,
              background: preset.bg,
              color: preset.color,
            }}
          >
            <CaptainAvatar avatar={cap.avatar} name={cap.alias} size={20} />
          </span>
        ),
        action: () => {
          onClose();
          onSelectCaptain(cap.jamId);
        },
      });
    }

    // 3. Standalone Sessions
    const activeSessions = jams
      .filter((j) => j.role === 'session' && j.status !== 'archived' && !j.settledAt)
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const session of activeSessions) {
      const wsShort = session.workspacePath
        ? session.workspacePath.split(/[\\/]/).filter(Boolean).pop()
        : '';
      list.push({
        id: `session:${session.id}`,
        group: '独立会话',
        title: session.title || session.code || '新会话',
        subtitle:
          wsShort ||
          session.lastSummary ||
          (session.code ? `${session.code} · 独立会话` : '独立会话'),
        badge:
          session.status === 'working'
            ? '运行中'
            : session.status === 'waiting'
              ? '待确认'
              : undefined,
        searchText: `会话 session ${session.code} ${session.title} ${session.workspacePath} ${session.lastSummary ?? ''}`,
        icon: session.status === 'working' ? <DotMatrix3x3 small /> : <IconThread size={13} />,
        action: () => {
          onClose();
          onSelectSession(session.id);
        },
      });
    }

    // 4. Active Crew
    const activeCrew = jams.filter(
      (j) => j.role === 'crew' && j.status !== 'archived' && !j.settledAt,
    );
    for (const crew of activeCrew) {
      const capId = crew.captainId;
      const cap = capId ? captainsById.get(capId) : undefined;
      if (!cap) continue;
      list.push({
        id: `crew:${crew.id}`,
        group: '活跃船员',
        title: `${crew.code} · ${crew.title || '船员任务'}`,
        subtitle: `${cap.alias}${crew.workspacePath ? ` · ${crew.workspacePath.split(/[\\/]/).pop()}` : ''}`,
        badge: crew.status === 'working' ? '执行中' : crew.status === 'waiting' ? '待确认' : undefined,
        searchText: `${crew.code} ${crew.title} ${cap.alias} ${crew.workspacePath}`,
        icon: crew.status === 'working' ? <DotMatrix3x3 small /> : <IconBranch size={13} />,
        action: () => {
          onClose();
          onSelectCrew(cap.jamId, crew.id);
        },
      });
    }

    // 5. Tasks
    for (const task of tasks) {
      if (task.status === 'canceled') continue;
      const cap = captainsById.get(task.captainId);
      if (!cap) continue;
      list.push({
        id: `task:${task.id}`,
        group: '任务单',
        title: `${task.code} · ${task.title}`,
        subtitle: `${cap.alias} · ${taskStatusShortLabel(task.status)}`,
        badge: task.priority === 'urgent' ? '紧急' : task.priority === 'high' ? '高优' : undefined,
        searchText: `${task.code} ${task.title} ${task.description} ${cap.alias}`,
        icon: <IconCheckSquare size={13} />,
        action: () => {
          onClose();
          onSelectTask(cap.jamId);
        },
      });
    }

    return list;
  }, [
    captains,
    jams,
    jamsById,
    captainsById,
    tasks,
    liveAskCount,
    themePreference,
    sidebarOpen,
    bridgeOpen,
    canToggleBridge,
    onClose,
    onSelectCaptain,
    onSelectCrew,
    onSelectSession,
    onSelectTask,
    onNewCaptain,
    onCreateSession,
    onOpenNeedsYou,
    onOpenSettings,
    onToggleSidebar,
    onToggleBridge,
    onSetTheme,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    const tokens = q.split(/\s+/).filter(Boolean);
    return allItems.filter((item) => {
      const hay = `${item.title} ${item.subtitle ?? ''} ${item.searchText}`.toLowerCase();
      return tokens.every((tk) => hay.includes(tk));
    });
  }, [allItems, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-cmd-idx="${activeIdx}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open, filtered.length]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((idx) => (filtered.length > 0 ? (idx + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((idx) =>
          filtered.length > 0 ? (idx - 1 + filtered.length) % filtered.length : 0,
        );
      } else if (e.key === 'Enter') {
        const picked = filtered[activeIdx];
        if (picked) {
          e.preventDefault();
          picked.action();
        }
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [open, filtered, activeIdx, onClose]);

  if (!open) return null;

  const grouped: Array<{ group: string; items: Array<{ item: PaletteItem; flatIdx: number }> }> = [];
  const groupIndex = new Map<string, number>();
  filtered.forEach((item, flatIdx) => {
    const existing = groupIndex.get(item.group);
    if (existing !== undefined) {
      grouped[existing].items.push({ item, flatIdx });
    } else {
      groupIndex.set(item.group, grouped.length);
      grouped.push({ group: item.group, items: [{ item, flatIdx }] });
    }
  });

  return (
    <div className="cmd-palette-backdrop" onClick={onClose}>
      <div
        className="cmd-palette"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="cmd-palette-input-row">
          <IconSearch size={15} />
          <input
            ref={inputRef}
            className="cmd-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索船长、独立会话、船员、任务单（TSK-N）或快捷操作…"
          />
          {query && (
            <button
              type="button"
              className="icon-btn sm"
              title="清空搜索"
              onClick={() => setQuery('')}
            >
              <IconClose size={12} />
            </button>
          )}
          <kbd className="cmd-palette-kbd">Esc</kbd>
        </div>

        <div ref={listRef} className="cmd-palette-list">
          {grouped.length === 0 ? (
            <div
              style={{
                padding: '28px 16px',
                textAlign: 'center',
                fontSize: 13,
                color: 'var(--fg-tertiary)',
              }}
            >
              未找到匹配「{query}」的船长、会话、任务或命令
            </div>
          ) : (
            grouped.map((sec) => (
              <div key={sec.group} className="cmd-palette-group">
                <div
                  style={{
                    padding: '4px 10px',
                    fontSize: 11,
                    fontWeight: 600,
                    color: 'var(--fg-tertiary)',
                  }}
                >
                  {sec.group}
                </div>
                {sec.items.map(({ item, flatIdx }) => {
                  const active = flatIdx === activeIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-cmd-idx={flatIdx}
                      className={`cmd-palette-item ${active ? 'active' : ''}`}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={item.action}
                    >
                      <span
                        style={{
                          width: 22,
                          height: 22,
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                          color: active ? 'var(--primary)' : 'var(--fg-secondary)',
                        }}
                      >
                        {item.icon}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          className="mask-fade-r"
                          style={{ fontSize: 13, fontWeight: 500, lineHeight: 1.35 }}
                        >
                          {item.title}
                        </div>
                        {item.subtitle && (
                          <div
                            className="mask-fade-r"
                            style={{
                              fontSize: 11.5,
                              color: 'var(--fg-tertiary)',
                              marginTop: 1,
                            }}
                          >
                            {item.subtitle}
                          </div>
                        )}
                      </div>
                      {item.badge && (
                        <span className="badge primary" style={{ flexShrink: 0 }}>
                          {item.badge}
                        </span>
                      )}
                      {item.shortcut && <kbd className="cmd-palette-kbd">{item.shortcut}</kbd>}
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="cmd-palette-foot">
          <span>↑↓ 移动</span>
          <span>Enter 执行</span>
          <span>Esc 关闭</span>
          <span style={{ marginLeft: 'auto' }}>{formatShortcut('K')} 随时唤出</span>
        </div>
      </div>
    </div>
  );
};

function taskStatusShortLabel(status: CaptainTask['status']): string {
  switch (status) {
    case 'needs_you':
      return '需要你';
    case 'in_progress':
      return '进行中';
    case 'waiting':
      return '等待阻塞';
    case 'in_review':
      return '待验收';
    case 'todo':
      return '待办';
    case 'done':
      return '已完成';
    case 'canceled':
      return '已取消';
    default:
      return status;
  }
}
