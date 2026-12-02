import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ANTIGRAVITY_MODELS,
  resolveModelFamilies,
  resolveModelId,
  splitModelId,
  type AcpThoughtLevel,
  type AntigravityModelInfo,
  type CaptainId,
  type CaptainMeta,
  type CaptainTask,
  type Jam,
  type JamId,
  type SidebarViewMode,
  type TaskId,
  type ThemePreference,
} from '../../shared/protocol';
import {
  CaptainAvatar,
  type CaptainAvatarStatus,
  DotMatrix3x3,
  IconBranch,
  IconCheckSquare,
  IconClose,
  IconInbox,
  IconLayers,
  IconModel,
  IconNewThread,
  IconPlus,
  IconRightPanel,
  IconSearch,
  IconSettings,
  IconSidebar,
  IconThread,
} from './Icons';
import { formatShortcut, isMacOS } from '../platform';

export interface CommandPaletteProps {
  open: boolean;
  captains: CaptainMeta[];
  jams: Jam[];
  tasks: CaptainTask[];
  liveAskCount: number;
  themePreference: ThemePreference;
  sidebarOpen: boolean;
  sidebarViewMode?: SidebarViewMode;
  sidebarFullyHidden?: boolean;
  bridgeOpen: boolean;
  canToggleBridge?: boolean;
  models?: AntigravityModelInfo[];
  defaultModel?: string;
  onClose: () => void;
  onSelectCaptain: (captainId: CaptainId) => void;
  onSelectCrew: (captainId: CaptainId, crewJamId: JamId) => void;
  onSelectSession: (sessionJamId: JamId) => void;
  onSelectTask: (captainId: CaptainId, taskId?: TaskId) => void;
  onNewCaptain: () => void;
  onCreateSession: () => void;
  onOpenNeedsYou: () => void;
  onOpenSettings: () => void;
  onToggleSidebar: () => void;
  onToggleSidebarHidden?: () => void;
  onSetSidebarViewMode?: (mode: SidebarViewMode) => void;
  onSetDefaultModel?: (modelId: string, thoughtLevel?: AcpThoughtLevel) => void;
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

interface MruEntry {
  id: string;
  lastUsed: number;
  count: number;
}

interface FuzzyMatchResult {
  score: number;
  indices: number[];
}

const CMD_MRU_STORAGE_KEY = 'agy-captain-cmd-mru-v1';
const MAX_MRU_ENTRIES = 40;
const MAX_MRU_DISPLAY = 4;

function loadMruEntries(): MruEntry[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CMD_MRU_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is MruEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as MruEntry).id === 'string' &&
          typeof (item as MruEntry).lastUsed === 'number',
      )
      .slice(0, MAX_MRU_ENTRIES);
  } catch {
    return [];
  }
}

function saveMruEntries(entries: MruEntry[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CMD_MRU_STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_MRU_ENTRIES)));
  } catch {
    // ignore storage quota errors
  }
}

function isWordBoundary(text: string, idx: number): boolean {
  if (idx === 0) return true;
  const prev = text[idx - 1];
  const cur = text[idx];
  if (/[\s\-_/:·.[\]()（）]/.test(prev)) return true;
  if (/[a-z]/.test(prev) && /[A-Z]/.test(cur)) return true;
  return false;
}

function fuzzyMatchToken(token: string, target: string): FuzzyMatchResult | null {
  if (!token) return { score: 0, indices: [] };
  const q = token.toLowerCase();
  const hay = target.toLowerCase();

  // Fast path: contiguous substring match gets strong priority
  const subIdx = hay.indexOf(q);
  if (subIdx >= 0) {
    const indices: number[] = [];
    for (let i = 0; i < q.length; i += 1) {
      indices.push(subIdx + i);
    }
    let score = 120 + q.length * 6;
    if (subIdx === 0) score += 60;
    else if (isWordBoundary(target, subIdx)) score += 35;
    if (hay === q) score += 80;
    score -= Math.min(30, subIdx);
    return { score, indices };
  }

  // Fuzzy subsequence matching
  const indices: number[] = [];
  let qi = 0;
  let consecutive = 0;
  let score = 20;

  for (let ti = 0; ti < hay.length && qi < q.length; ti += 1) {
    if (hay[ti] === q[qi]) {
      indices.push(ti);
      consecutive += 1;
      score += 8 + consecutive * 4;
      if (isWordBoundary(target, ti)) {
        score += 14;
      }
      if (ti === qi) {
        score += 6;
      }
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi !== q.length) {
    return null;
  }

  const span = indices[indices.length - 1] - indices[0] + 1;
  score -= Math.max(0, span - q.length) * 1.5;
  return { score, indices };
}

function scorePaletteItem(
  item: PaletteItem,
  tokens: string[],
  mruRankBonus: number,
): { score: number; titleIndices: number[]; subtitleIndices: number[] } | null {
  let totalScore = mruRankBonus;
  const titleSet = new Set<number>();
  const subtitleSet = new Set<number>();

  for (const tk of tokens) {
    const titleHit = fuzzyMatchToken(tk, item.title);
    const subtitleHit = item.subtitle ? fuzzyMatchToken(tk, item.subtitle) : null;
    const extraHit = fuzzyMatchToken(tk, item.searchText);

    if (!titleHit && !subtitleHit && !extraHit) {
      return null;
    }

    let bestTokenScore = 0;
    if (titleHit) {
      bestTokenScore = Math.max(bestTokenScore, titleHit.score * 2);
      for (const idx of titleHit.indices) titleSet.add(idx);
    }
    if (subtitleHit) {
      bestTokenScore = Math.max(bestTokenScore, subtitleHit.score * 1.15);
      for (const idx of subtitleHit.indices) subtitleSet.add(idx);
    }
    if (extraHit) {
      bestTokenScore = Math.max(bestTokenScore, extraHit.score * 0.75);
    }
    totalScore += bestTokenScore;
  }

  return {
    score: totalScore,
    titleIndices: Array.from(titleSet).sort((a, b) => a - b),
    subtitleIndices: Array.from(subtitleSet).sort((a, b) => a - b),
  };
}

const HighlightedText: React.FC<{ text: string; indices?: number[] }> = React.memo(
  ({ text, indices }) => {
    if (!indices || indices.length === 0) {
      return <>{text}</>;
    }
    const hitSet = new Set(indices);
    const segments: Array<{ text: string; hit: boolean }> = [];
    let buf = '';
    let curHit = hitSet.has(0);

    for (let i = 0; i < text.length; i += 1) {
      const hit = hitSet.has(i);
      if (hit !== curHit && buf) {
        segments.push({ text: buf, hit: curHit });
        buf = '';
      }
      curHit = hit;
      buf += text[i];
    }
    if (buf) {
      segments.push({ text: buf, hit: curHit });
    }

    return (
      <>
        {segments.map((seg, idx) =>
          seg.hit ? (
            <mark key={idx} className="cmd-palette-hl">
              {seg.text}
            </mark>
          ) : (
            <React.Fragment key={idx}>{seg.text}</React.Fragment>
          ),
        )}
      </>
    );
  },
);

function mapEffortToThoughtLevel(effort: string): AcpThoughtLevel {
  if (effort === 'max') return 'xhigh';
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  return 'high';
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  open,
  captains,
  jams,
  tasks,
  liveAskCount,
  themePreference,
  sidebarOpen,
  sidebarViewMode,
  sidebarFullyHidden = false,
  bridgeOpen,
  canToggleBridge = true,
  models,
  defaultModel,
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
  onToggleSidebarHidden,
  onSetSidebarViewMode,
  onSetDefaultModel,
  onToggleBridge,
  onSetTheme,
}) => {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [mruEntries, setMruEntries] = useState<MruEntry[]>(() => loadMruEntries());
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    setMruEntries(loadMruEntries());
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  const recordMru = useCallback((id: string) => {
    const cleanId = id.replace(/^mru:/, '');
    const now = Date.now();
    setMruEntries((prev) => {
      const existing = prev.find((e) => e.id === cleanId);
      const nextEntry: MruEntry = {
        id: cleanId,
        lastUsed: now,
        count: (existing?.count ?? 0) + 1,
      };
      const next = [nextEntry, ...prev.filter((e) => e.id !== cleanId)].slice(0, MAX_MRU_ENTRIES);
      saveMruEntries(next);
      return next;
    });
  }, []);

  const jamsById = useMemo(() => new Map(jams.map((j) => [j.id, j])), [jams]);
  const captainsById = useMemo(
    () => new Map(captains.map((c) => [c.jamId, c])),
    [captains],
  );
  const liveAsksByCaptainId = useMemo(() => {
    const map = new Map<CaptainId, number>();
    for (const j of jams) {
      if (j.status === 'waiting') {
        const capId = j.role === 'captain' ? j.id : j.captainId;
        if (capId) map.set(capId, (map.get(capId) ?? 0) + 1);
      }
    }
    return map;
  }, [jams]);

  const modelCatalog = useMemo(
    () => (models && models.length > 0 ? models : ANTIGRAVITY_MODELS),
    [models],
  );
  const modelFamilies = useMemo(
    () => resolveModelFamilies(undefined, modelCatalog).families,
    [modelCatalog],
  );
  const activeDefaultFamilyId = useMemo(
    () => (defaultModel ? splitModelId(defaultModel, modelFamilies).family.id : null),
    [defaultModel, modelFamilies],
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
      shortcut: isMacOS() ? '⌘⇧N' : 'Ctrl+Shift+N',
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
        subtitle: '概览 · 任务板 · Captain Drive · 产物',
        searchText: '舰桥面板 bridge panel tasks drive artifacts 概览 任务 产物',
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
      title: sidebarOpen ? '折叠侧栏为图标轨' : '展开左侧边栏',
      shortcut: formatShortcut('B'),
      searchText: '侧栏 sidebar toggle collapse rail',
      icon: <IconSidebar size={14} />,
      action: () => {
        onClose();
        onToggleSidebar();
      },
    });
    if (onToggleSidebarHidden) {
      list.push({
        id: 'act:toggle-sidebar-hidden',
        group: '快捷操作',
        title: sidebarFullyHidden ? '恢复显示左侧栏' : '彻底隐藏左侧栏',
        subtitle: sidebarFullyHidden ? '重新显示侧栏或图标轨' : '完全释放左侧宽度空间',
        searchText: '隐藏侧栏 hide sidebar zen focus 彻底隐藏',
        icon: <IconSidebar size={14} />,
        action: () => {
          onClose();
          onToggleSidebarHidden();
        },
      });
    }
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

    // 2. Sidebar View Modes
    if (onSetSidebarViewMode) {
      const viewChoices: Array<{ mode: SidebarViewMode; title: string; desc: string; kw: string }> = [
        { mode: 'list', title: '列表视图', desc: '经典船长与船员层次列表', kw: 'list 列表 视图 sidebar view' },
        { mode: 'grid', title: '图标网格视图', desc: '大头像卡片网格 + 下方船员列表', kw: 'grid 网格 图标 视图 sidebar view' },
        { mode: 'rail', title: '图标轨视图', desc: '60px 极简头像图标轨', kw: 'rail 图标轨 极简 视图 sidebar view' },
      ];
      for (const vc of viewChoices) {
        list.push({
          id: `sidebar-mode:${vc.mode}`,
          group: '侧栏视图',
          title: `切换侧栏视图：${vc.title}`,
          subtitle: vc.desc,
          badge: sidebarViewMode === vc.mode ? '当前' : undefined,
          searchText: vc.kw,
          icon: <IconLayers size={14} />,
          action: () => {
            onClose();
            onSetSidebarViewMode(vc.mode);
          },
        });
      }
    }

    // 3. Theme Choices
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

    // 4. Quick Switch Default Model
    if (onSetDefaultModel) {
      for (const fam of modelFamilies) {
        const resolvedId = resolveModelId(fam.id, fam.defaultEffort, modelFamilies);
        const thought = fam.isCustom && !fam.supportsThinking
          ? undefined
          : mapEffortToThoughtLevel(fam.defaultEffort);
        const isCurrent = activeDefaultFamilyId === fam.id;
        list.push({
          id: `model:${fam.id}`,
          group: '默认模型',
          title: `切换默认模型：${fam.displayName}`,
          subtitle: fam.description || `${fam.group} · ${resolvedId}`,
          badge: isCurrent ? '当前' : fam.isCustom ? 'Pi' : undefined,
          searchText: `默认模型 model ${fam.displayName} ${fam.id} ${fam.group} ${resolvedId}`,
          icon: <IconModel size={14} />,
          action: () => {
            onClose();
            onSetDefaultModel(resolvedId, thought);
          },
        });
      }
    }

    // 5. Captains
    for (const cap of captains) {
      const jam = jamsById.get(cap.jamId);
      if (!jam || jam.status === 'archived' || cap.archived) continue;
      const isWorking = jam.status === 'working';
      const avatarStatus: CaptainAvatarStatus = cap.paused
        ? 'paused'
        : (liveAsksByCaptainId.get(cap.jamId) ?? 0) > 0 ||
            jam.status === 'waiting' ||
            jam.finalState === 'pending_user'
          ? 'needs_you'
          : isWorking
            ? 'working'
            : 'idle';
      list.push({
        id: `cap:${cap.jamId}`,
        group: '我的船长',
        title: cap.alias || jam.title || jam.code,
        subtitle: cap.defaultWorkspacePath || cap.description || '船长专属 Drive',
        badge: isWorking ? '运行中' : cap.paused ? '已暂停' : cap.groupTag || undefined,
        searchText: `${cap.alias} ${jam.code} ${jam.title} ${cap.description} ${cap.defaultWorkspacePath} ${cap.groupTag ?? ''}`,
        icon: (
          <CaptainAvatar
            avatar={cap.avatar}
            name={cap.alias}
            accentColor={cap.accentColor}
            status={avatarStatus}
            size={20}
          />
        ),
        action: () => {
          onClose();
          onSelectCaptain(cap.jamId);
        },
      });
    }

    // 6. Standalone Sessions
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

    // 7. Active Crew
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
        subtitle: `${cap.alias}${crew.workspacePath ? ` · ${crew.workspacePath.split(/[\\/]/).filter(Boolean).pop()}` : ''}`,
        badge: crew.status === 'working' ? '执行中' : crew.status === 'waiting' ? '待确认' : undefined,
        searchText: `${crew.code} ${crew.title} ${cap.alias} ${crew.workspacePath}`,
        icon: crew.status === 'working' ? <DotMatrix3x3 small /> : <IconBranch size={13} />,
        action: () => {
          onClose();
          onSelectCrew(cap.jamId, crew.id);
        },
      });
    }

    // 8. Tasks (TSK-N direct jump)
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
        searchText: `${task.code} ${task.title} ${task.description} ${cap.alias} task 任务`,
        icon: <IconCheckSquare size={13} />,
        action: () => {
          onClose();
          onSelectTask(cap.jamId, task.id);
        },
      });
    }

    return list;
  }, [
    captains,
    jams,
    jamsById,
    captainsById,
    liveAsksByCaptainId,
    tasks,
    liveAskCount,
    themePreference,
    sidebarOpen,
    sidebarViewMode,
    sidebarFullyHidden,
    bridgeOpen,
    canToggleBridge,
    modelFamilies,
    activeDefaultFamilyId,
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
    onToggleSidebarHidden,
    onSetSidebarViewMode,
    onSetDefaultModel,
    onToggleBridge,
    onSetTheme,
  ]);

  const mruRankMap = useMemo(() => {
    const map = new Map<string, number>();
    mruEntries.forEach((entry, idx) => {
      map.set(entry.id, Math.max(0, 48 - idx * 3));
    });
    return map;
  }, [mruEntries]);

  interface RenderedPaletteEntry {
    item: PaletteItem;
    key: string;
    titleIndices?: number[];
    subtitleIndices?: number[];
  }

  const displayedSections = useMemo(() => {
    const q = query.trim();
    if (!q) {
      const itemsById = new Map(allItems.map((it) => [it.id, it]));
      const recentItems: RenderedPaletteEntry[] = [];
      for (const entry of mruEntries) {
        const found = itemsById.get(entry.id);
        if (found) {
          recentItems.push({ item: found, key: `mru:${found.id}` });
          if (recentItems.length >= MAX_MRU_DISPLAY) break;
        }
      }

      const grouped: Array<{ group: string; entries: RenderedPaletteEntry[] }> = [];
      if (recentItems.length > 0) {
        grouped.push({ group: '最近使用', entries: recentItems });
      }
      const groupIndex = new Map<string, number>();
      for (const item of allItems) {
        const existing = groupIndex.get(item.group);
        const entry: RenderedPaletteEntry = { item, key: item.id };
        if (existing !== undefined) {
          grouped[existing].entries.push(entry);
        } else {
          groupIndex.set(item.group, grouped.length);
          grouped.push({ group: item.group, entries: [entry] });
        }
      }
      return grouped;
    }

    const tokens = q.split(/\s+/).filter(Boolean);
    const scored: Array<{
      entry: RenderedPaletteEntry;
      score: number;
    }> = [];

    for (const item of allItems) {
      const mruBonus = mruRankMap.get(item.id) ?? 0;
      const match = scorePaletteItem(item, tokens, mruBonus);
      if (!match) continue;
      scored.push({
        entry: {
          item,
          key: item.id,
          titleIndices: match.titleIndices,
          subtitleIndices: match.subtitleIndices,
        },
        score: match.score,
      });
    }

    scored.sort((a, b) => b.score - a.score);
    if (scored.length === 0) return [];
    return [{ group: `匹配结果 (${scored.length})`, entries: scored.map((s) => s.entry) }];
  }, [allItems, mruEntries, mruRankMap, query]);

  const flatEntries = useMemo(
    () => displayedSections.flatMap((sec) => sec.entries),
    [displayedSections],
  );

  const executeEntry = useCallback(
    (entry: RenderedPaletteEntry) => {
      recordMru(entry.item.id);
      entry.item.action();
    },
    [recordMru],
  );

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-cmd-idx="${activeIdx}"]`);
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, open, flatEntries.length]);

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
        setActiveIdx((idx) => (flatEntries.length > 0 ? (idx + 1) % flatEntries.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((idx) =>
          flatEntries.length > 0 ? (idx - 1 + flatEntries.length) % flatEntries.length : 0,
        );
      } else if (e.key === 'Enter') {
        const picked = flatEntries[activeIdx];
        if (picked) {
          e.preventDefault();
          executeEntry(picked);
        }
      }
    };
    window.addEventListener('keydown', handleKey, true);
    return () => window.removeEventListener('keydown', handleKey, true);
  }, [open, flatEntries, activeIdx, onClose, executeEntry]);

  if (!open) return null;

  let runningFlatIdx = 0;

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
            placeholder="模糊搜索船长、会话、船员、TSK-N 任务、视图或默认模型…"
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
          {displayedSections.length === 0 ? (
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
            displayedSections.map((sec) => (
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
                {sec.entries.map((entry) => {
                  const flatIdx = runningFlatIdx++;
                  const active = flatIdx === activeIdx;
                  const { item } = entry;
                  return (
                    <button
                      key={entry.key}
                      type="button"
                      data-cmd-idx={flatIdx}
                      className={`cmd-palette-item ${active ? 'active' : ''}`}
                      onMouseEnter={() => setActiveIdx(flatIdx)}
                      onClick={() => executeEntry(entry)}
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
                          <HighlightedText text={item.title} indices={entry.titleIndices} />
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
                            <HighlightedText
                              text={item.subtitle}
                              indices={entry.subtitleIndices}
                            />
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
          <span style={{ marginLeft: 'auto' }}>{formatShortcut('K')} · 支持模糊匹配与最近使用排序</span>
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
