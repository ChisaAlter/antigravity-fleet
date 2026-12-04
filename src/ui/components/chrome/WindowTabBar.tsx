import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CaptainId, CaptainMeta, Jam, JamId } from '../../../shared/protocol';
import { formatShortcut } from '../../platform';
import { copyTextSafe } from '../../utils/dom';
import { OverflowFadeText } from './AnchoredPortalMenu';
import { registerEscapeHandler } from './overlayEscapeStack';
import {
  CaptainAvatar,
  DotMatrix3x3,
  IconClose,
  IconCopy,
  IconExternalLink,
  IconInbox,
  IconNewThread,
  IconPause,
  IconPin,
  IconPlus,
  IconSettings,
  IconThread,
  resolveThreadVisualStatus,
  type ThreadVisualStatus,
} from '../Icons';

export type WindowTabTarget =
  | { kind: 'captain'; captainId: CaptainId }
  | { kind: 'session'; sessionId: JamId }
  | { kind: 'new_session' }
  | { kind: 'needs_you' }
  | { kind: 'settings' };

export interface WindowTabRecord {
  id: string;
  target: WindowTabTarget;
  pinned?: boolean;
}

export const WINDOW_TABS_STORAGE_KEY = 'agy-captain.window-tabs.v1';

let newSessionTabSeq = 0;

export function windowTabKey(target: WindowTabTarget): string {
  switch (target.kind) {
    case 'captain':
      return `captain:${target.captainId}`;
    case 'session':
      return `session:${target.sessionId}`;
    case 'new_session':
      return 'new_session';
    case 'needs_you':
      return 'needs_you';
    case 'settings':
      return 'settings';
  }
}

export function createNewSessionTab(): WindowTabRecord {
  newSessionTabSeq += 1;
  return {
    id: `wtab_new_${Date.now()}_${newSessionTabSeq}`,
    target: { kind: 'new_session' },
    pinned: false,
  };
}

export function createWindowTab(target: WindowTabTarget, pinned = false): WindowTabRecord {
  if (target.kind === 'new_session') {
    return createNewSessionTab();
  }
  return {
    id: `wtab:${windowTabKey(target)}`,
    target,
    pinned,
  };
}

export function createDuplicatedWindowTab(target: WindowTabTarget, pinned = false): WindowTabRecord {
  newSessionTabSeq += 1;
  if (target.kind === 'new_session') {
    return createNewSessionTab();
  }
  return {
    id: `wtab_dup_${Date.now()}_${newSessionTabSeq}:${windowTabKey(target)}`,
    target,
    pinned,
  };
}

function isValidTarget(raw: unknown): raw is WindowTabTarget {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'captain') return typeof r.captainId === 'string' && r.captainId.trim().length > 0;
  if (r.kind === 'session') return typeof r.sessionId === 'string' && r.sessionId.trim().length > 0;
  return r.kind === 'new_session' || r.kind === 'needs_you' || r.kind === 'settings';
}

function normalizePinnedOrder(tabs: WindowTabRecord[]): WindowTabRecord[] {
  const pinned: WindowTabRecord[] = [];
  const unpinned: WindowTabRecord[] = [];
  for (const tab of tabs) {
    if (tab.pinned) pinned.push(tab);
    else unpinned.push(tab);
  }
  return [...pinned, ...unpinned];
}

export function loadWindowTabs(): { tabs: WindowTabRecord[]; activeTabId: string | null } {
  if (typeof window === 'undefined') {
    return { tabs: [], activeTabId: null };
  }
  try {
    const raw = window.localStorage.getItem(WINDOW_TABS_STORAGE_KEY);
    if (!raw) return { tabs: [], activeTabId: null };
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeTabId?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.tabs)) {
      return { tabs: [], activeTabId: null };
    }
    const seenIds = new Set<string>();
    const seenKeys = new Set<string>();
    const tabs: WindowTabRecord[] = [];
    for (const item of parsed.tabs) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as { id?: unknown; target?: unknown; pinned?: unknown };
      if (typeof rec.id !== 'string' || !rec.id.trim() || seenIds.has(rec.id)) continue;
      if (!isValidTarget(rec.target)) continue;
      if (rec.target.kind !== 'new_session' && !rec.id.startsWith('wtab_dup_')) {
        const key = windowTabKey(rec.target);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      seenIds.add(rec.id);
      tabs.push({
        id: rec.id,
        target: rec.target,
        pinned: Boolean(rec.pinned),
      });
    }
    const ordered = normalizePinnedOrder(tabs);
    const activeTabId =
      typeof parsed.activeTabId === 'string' && ordered.some((t) => t.id === parsed.activeTabId)
        ? parsed.activeTabId
        : ordered[0]?.id ?? null;
    return { tabs: ordered, activeTabId };
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

export function persistWindowTabs(tabs: WindowTabRecord[], activeTabId: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WINDOW_TABS_STORAGE_KEY, JSON.stringify({ tabs, activeTabId }));
  } catch {
    // ignore storage quota errors
  }
}

export function reconcileWindowTabsWithSnapshot(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  captainsById: Map<CaptainId, CaptainMeta>,
  jamsById: Map<JamId, Jam>,
  pendingSessionId?: JamId | null,
  pendingCaptainId?: CaptainId | null,
): { tabs: WindowTabRecord[]; activeTabId: string | null; changed: boolean } {
  let changed = false;
  const seenKeys = new Set<string>();
  const kept: WindowTabRecord[] = [];

  for (const tab of tabs) {
    const t = tab.target;
    let valid = true;
    if (t.kind === 'captain') {
      valid =
        (captainsById.has(t.captainId) && jamsById.has(t.captainId)) ||
        pendingCaptainId === t.captainId;
    } else if (t.kind === 'session') {
      const jam = jamsById.get(t.sessionId);
      valid = Boolean((jam && jam.role === 'session') || pendingSessionId === t.sessionId);
    }
    if (!valid) {
      changed = true;
      continue;
    }
    if (t.kind !== 'new_session' && !tab.id.startsWith('wtab_dup_')) {
      const k = windowTabKey(t);
      if (seenKeys.has(k)) {
        changed = true;
        continue;
      }
      seenKeys.add(k);
    }
    kept.push(tab);
  }

  const ordered = normalizePinnedOrder(kept);
  const nextActive =
    activeTabId && ordered.some((t) => t.id === activeTabId)
      ? activeTabId
      : ordered[0]?.id ?? null;
  if (nextActive !== activeTabId) changed = true;
  return { tabs: ordered, activeTabId: nextActive, changed };
}

export function openOrFocusWindowTab(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  target: WindowTabTarget,
  activeTabHasDraft = false,
  preferredTabId?: string | null,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  if (preferredTabId) {
    const preferred = tabs.find(
      (t) =>
        t.id === preferredTabId &&
        t.target.kind === target.kind &&
        (target.kind === 'new_session' || windowTabKey(t.target) === windowTabKey(target)),
    );
    if (preferred) {
      return { tabs, activeTabId: preferred.id };
    }
  }
  if (target.kind !== 'new_session') {
    const key = windowTabKey(target);
    const existing = tabs.find((t) => windowTabKey(t.target) === key);
    if (existing) {
      return { tabs, activeTabId: existing.id };
    }
    const activeTab = activeTabId ? tabs.find((t) => t.id === activeTabId) : undefined;
    if (activeTab && activeTab.target.kind === 'new_session' && !activeTab.pinned && !activeTabHasDraft) {
      const replacement = createWindowTab(target, false);
      const nextTabs = tabs.map((t) => (t.id === activeTab.id ? replacement : t));
      return { tabs: normalizePinnedOrder(nextTabs), activeTabId: replacement.id };
    }
  }
  const created = createWindowTab(target, false);
  return {
    tabs: normalizePinnedOrder([...tabs, created]),
    activeTabId: created.id,
  };
}

export function replaceActiveNewSessionTab(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  target: WindowTabTarget,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  if (target.kind !== 'new_session') {
    const key = windowTabKey(target);
    const existing = tabs.find((t) => windowTabKey(t.target) === key);
    if (existing) {
      const withoutNew = tabs.filter(
        (t) => !(t.id === activeTabId && t.target.kind === 'new_session'),
      );
      return {
        tabs: normalizePinnedOrder(withoutNew.length > 0 ? withoutNew : tabs),
        activeTabId: existing.id,
      };
    }
  }
  const activeNew =
    activeTabId &&
    tabs.find((t) => t.id === activeTabId && t.target.kind === 'new_session');
  const firstNew = activeNew || tabs.find((t) => t.target.kind === 'new_session');
  const replacement = createWindowTab(target, false);
  if (firstNew) {
    const nextTabs = tabs.map((t) => (t.id === firstNew.id ? replacement : t));
    return { tabs: normalizePinnedOrder(nextTabs), activeTabId: replacement.id };
  }
  return openOrFocusWindowTab(tabs, activeTabId, target);
}

export function replaceWindowTabById(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  sourceTabId: string | null,
  target: WindowTabTarget,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const key = windowTabKey(target);
  const existing = tabs.find((t) => windowTabKey(t.target) === key);
  const wasSourceActive = Boolean(sourceTabId && activeTabId === sourceTabId);
  if (existing) {
    const nextTabs = tabs.filter(
      (t) => !(t.id === sourceTabId && t.target.kind === 'new_session'),
    );
    return {
      tabs: normalizePinnedOrder(nextTabs.length > 0 ? nextTabs : tabs),
      activeTabId: wasSourceActive ? existing.id : activeTabId ?? existing.id,
    };
  }
  const sourceTab = sourceTabId
    ? tabs.find((t) => t.id === sourceTabId && t.target.kind === 'new_session')
    : undefined;
  const replacement = createWindowTab(target, false);
  if (sourceTab) {
    const nextTabs = tabs.map((t) => (t.id === sourceTab.id ? replacement : t));
    return {
      tabs: normalizePinnedOrder(nextTabs),
      activeTabId: wasSourceActive ? replacement.id : activeTabId ?? replacement.id,
    };
  }
  if (wasSourceActive || !activeTabId) {
    return openOrFocusWindowTab(tabs, activeTabId, target);
  }
  const appended = normalizePinnedOrder([...tabs, replacement]);
  return { tabs: appended, activeTabId };
}

export function closeWindowTab(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  tabId: string,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) {
    if (tabs.length === 0) {
      const fallback = createNewSessionTab();
      return { tabs: [fallback], activeTabId: fallback.id };
    }
    return { tabs, activeTabId: activeTabId ?? tabs[0].id };
  }
  const nextTabs = tabs.filter((t) => t.id !== tabId);
  if (nextTabs.length === 0) {
    const fallback = createNewSessionTab();
    return { tabs: [fallback], activeTabId: fallback.id };
  }
  let nextActive = activeTabId;
  if (!nextActive || nextActive === tabId || !nextTabs.some((t) => t.id === nextActive)) {
    nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)].id;
  }
  return { tabs: nextTabs, activeTabId: nextActive };
}

export function closeOtherWindowTabs(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  keepId: string,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const nextTabs = tabs.filter((t) => t.pinned || t.id === keepId);
  if (nextTabs.length === 0) {
    const fallback = createNewSessionTab();
    return { tabs: [fallback], activeTabId: fallback.id };
  }
  const nextActive =
    activeTabId && nextTabs.some((t) => t.id === activeTabId)
      ? activeTabId
      : nextTabs.some((t) => t.id === keepId)
        ? keepId
        : nextTabs[0].id;
  return { tabs: nextTabs, activeTabId: nextActive };
}

export function closeRightWindowTabs(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  anchorId: string,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const idx = tabs.findIndex((t) => t.id === anchorId);
  if (idx < 0) {
    return { tabs, activeTabId: activeTabId ?? tabs[0]?.id ?? createNewSessionTab().id };
  }
  const nextTabs = tabs.filter((t, i) => i <= idx || Boolean(t.pinned));
  const nextActive =
    activeTabId && nextTabs.some((t) => t.id === activeTabId)
      ? activeTabId
      : anchorId;
  return { tabs: nextTabs, activeTabId: nextActive };
}

export function closeLeftWindowTabs(
  tabs: WindowTabRecord[],
  activeTabId: string | null,
  anchorId: string,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const idx = tabs.findIndex((t) => t.id === anchorId);
  if (idx < 0) {
    return { tabs, activeTabId: activeTabId ?? tabs[0]?.id ?? createNewSessionTab().id };
  }
  const nextTabs = tabs.filter((t, i) => i >= idx || Boolean(t.pinned));
  const nextActive =
    activeTabId && nextTabs.some((t) => t.id === activeTabId)
      ? activeTabId
      : anchorId;
  return { tabs: nextTabs, activeTabId: nextActive };
}

export function duplicateWindowTab(
  tabs: WindowTabRecord[],
  tabId: string,
): { tabs: WindowTabRecord[]; activeTabId: string } {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) {
    const fallback = createNewSessionTab();
    return { tabs: [...tabs, fallback], activeTabId: fallback.id };
  }
  const source = tabs[idx];
  const copy = createDuplicatedWindowTab(source.target, Boolean(source.pinned));
  const nextTabs = normalizePinnedOrder([
    ...tabs.slice(0, idx + 1),
    copy,
    ...tabs.slice(idx + 1),
  ]);
  return { tabs: nextTabs, activeTabId: copy.id };
}

export function togglePinWindowTab(tabs: WindowTabRecord[], tabId: string): WindowTabRecord[] {
  const next = tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t));
  return normalizePinnedOrder(next);
}

export function reorderWindowTabs(
  tabs: WindowTabRecord[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
): WindowTabRecord[] {
  if (!sourceId || !targetId || sourceId === targetId) return tabs;
  const source = tabs.find((t) => t.id === sourceId);
  const target = tabs.find((t) => t.id === targetId);
  if (!source || !target) return tabs;
  if (Boolean(source.pinned) !== Boolean(target.pinned)) return tabs;
  const without = tabs.filter((t) => t.id !== sourceId);
  const targetIdx = without.findIndex((t) => t.id === targetId);
  if (targetIdx < 0) return tabs;
  const insertAt = position === 'before' ? targetIdx : targetIdx + 1;
  return normalizePinnedOrder([
    ...without.slice(0, insertAt),
    source,
    ...without.slice(insertAt),
  ]);
}

export interface WindowTabBarProps {
  tabs: WindowTabRecord[];
  activeTabId: string | null;
  activeSettingsSectionTitle?: string;
  captainsById: Map<CaptainId, CaptainMeta>;
  jamsById: Map<JamId, Jam>;
  liveAsksByJamId: Map<JamId, number>;
  liveAskCount: number;
  onSelectTab: (tab: WindowTabRecord) => void;
  onNewTab: () => void;
  onDuplicateTab?: (tabId: string) => void;
  onCopyTabLink?: (tabId: string, label: string) => void;
  onCloseTab: (tabId: string) => void;
  onCloseOthers: (tabId: string) => void;
  onCloseLeft?: (tabId: string) => void;
  onCloseRight: (tabId: string) => void;
  onMoveToNewWindow?: (tabId: string) => void;
  onTogglePin: (tabId: string) => void;
  onReorder: (sourceId: string, targetId: string, position: 'before' | 'after') => void;
}

interface TabMenuState {
  tabId: string;
  label: string;
  targetKey: string;
  pinned: boolean;
  canCloseOne: boolean;
  hasOthers: boolean;
  hasLeft: boolean;
  hasRight: boolean;
  x: number;
  y: number;
}

const WIN_TAB_DRAG_MIME = 'application/x-agy-window-tab';

export const WindowTabBar: React.FC<WindowTabBarProps> = React.memo(
  ({
    tabs,
    activeTabId,
    activeSettingsSectionTitle,
    captainsById,
    jamsById,
    liveAsksByJamId,
    liveAskCount,
    onSelectTab,
    onNewTab,
    onDuplicateTab,
    onCopyTabLink,
    onCloseTab,
    onCloseOthers,
    onCloseLeft,
    onCloseRight,
    onMoveToNewWindow,
    onTogglePin,
    onReorder,
  }) => {
    const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
    const [dropTarget, setDropTarget] = useState<{
      tabId: string;
      pos: 'before' | 'after';
    } | null>(null);
    const [contextMenu, setContextMenu] = useState<TabMenuState | null>(null);
    const [isCrowded, setIsCrowded] = useState(false);
    const [narrowTabIds, setNarrowTabIds] = useState<Set<string>>(() => new Set());
    const menuRef = useRef<HTMLDivElement | null>(null);
    const tabsTrackRef = useRef<HTMLDivElement | null>(null);
    const tabRefs = useRef<Map<string, HTMLDivElement>>(new Map());

    const measureTabWidths = useCallback(() => {
      const track = tabsTrackRef.current;
      if (!track) return;
      const nextNarrow = new Set<string>();
      let unpinnedCrowded = track.scrollWidth > track.clientWidth + 2;
      for (const tab of tabs) {
        const el = tabRefs.current.get(tab.id);
        if (!el) continue;
        const w = el.getBoundingClientRect().width;
        if (!tab.pinned && w > 0 && w < 88) {
          nextNarrow.add(tab.id);
          unpinnedCrowded = true;
        }
      }
      setIsCrowded((prev) => (prev === unpinnedCrowded ? prev : unpinnedCrowded));
      setNarrowTabIds((prev) => {
        if (prev.size === nextNarrow.size && Array.from(prev).every((id) => nextNarrow.has(id))) {
          return prev;
        }
        return nextNarrow;
      });
    }, [tabs]);

    useLayoutEffect(() => {
      measureTabWidths();
    }, [measureTabWidths]);

    useEffect(() => {
      const track = tabsTrackRef.current;
      if (!track || typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => {
        measureTabWidths();
      });
      observer.observe(track);
      for (const tab of tabs) {
        const el = tabRefs.current.get(tab.id);
        if (el) observer.observe(el);
      }
      return () => observer.disconnect();
    }, [measureTabWidths, tabs]);

    useLayoutEffect(() => {
      if (!activeTabId) return;
      const el = tabRefs.current.get(activeTabId);
      el?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }, [activeTabId]);

    useEffect(() => {
      const track = tabsTrackRef.current;
      if (!track) return;
      const handleWheel = (e: WheelEvent) => {
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && track.scrollWidth > track.clientWidth) {
          e.preventDefault();
          track.scrollLeft += e.deltaY;
        }
      };
      track.addEventListener('wheel', handleWheel, { passive: false });
      return () => track.removeEventListener('wheel', handleWheel);
    }, []);

    useEffect(() => {
      if (!contextMenu) return;
      const focusFirstTimer = window.requestAnimationFrame(() => {
        const firstItem = menuRef.current?.querySelector<HTMLButtonElement>(
          '[role="menuitem"]:not(:disabled)',
        );
        firstItem?.focus();
      });
      const onPointerDown = (e: PointerEvent) => {
        if (menuRef.current?.contains(e.target as Node)) return;
        setContextMenu(null);
      };
      const unregisterEscape = registerEscapeHandler(() => {
        const tabEl = tabRefs.current.get(contextMenu.tabId);
        setContextMenu(null);
        tabEl?.focus();
        return true;
      });
      const onKeyDown = (e: KeyboardEvent) => {
        if (
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          e.key === 'Home' ||
          e.key === 'End'
        ) {
          const items = Array.from(
            menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ??
              [],
          );
          if (items.length === 0) return;
          e.preventDefault();
          e.stopPropagation();
          const idx = items.indexOf(document.activeElement as HTMLButtonElement);
          let nextIdx = 0;
          if (e.key === 'ArrowDown') {
            nextIdx = idx < 0 ? 0 : (idx + 1) % items.length;
          } else if (e.key === 'ArrowUp') {
            nextIdx = idx <= 0 ? items.length - 1 : idx - 1;
          } else if (e.key === 'End') {
            nextIdx = items.length - 1;
          }
          items[nextIdx]?.focus();
        }
      };
      const onResize = () => setContextMenu(null);
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('keydown', onKeyDown, true);
      window.addEventListener('resize', onResize);
      return () => {
        unregisterEscape();
        window.cancelAnimationFrame(focusFirstTimer);
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('keydown', onKeyDown, true);
        window.removeEventListener('resize', onResize);
      };
    }, [contextMenu]);

    const workingCrewCaptainIds = useMemo(() => {
      const ids = new Set<CaptainId>();
      for (const jam of jamsById.values()) {
        if (jam.role === 'crew' && jam.captainId && jam.status === 'working') {
          ids.add(jam.captainId);
        }
      }
      return ids;
    }, [jamsById]);

    const describeTab = useCallback(
      (tab: WindowTabRecord): {
        label: string;
        titleAttr: string;
        icon: React.ReactNode;
        dotGrid: ThreadVisualStatus['dotGrid'];
        showAttentionDot: boolean;
        emphasizeTitle: boolean;
        paused: boolean;
      } => {
        const t = tab.target;
        if (t.kind === 'captain') {
          const cap = captainsById.get(t.captainId);
          const capJam = jamsById.get(t.captainId);
          const label = cap?.alias || capJam?.title || capJam?.code || '船长';
          const askCount = liveAsksByJamId.get(t.captainId) ?? 0;
          const visual = resolveThreadVisualStatus({
            status: capJam?.status,
            paused: cap?.paused,
            hasWorkingCrew: workingCrewCaptainIds.has(t.captainId),
            needsYou: askCount > 0 || capJam?.finalState === 'pending_user',
            unread: Boolean(capJam?.unread),
          });
          return {
            label,
            titleAttr: cap?.defaultWorkspacePath
              ? `${label} · ${cap.defaultWorkspacePath}`
              : label,
            icon: (
              <CaptainAvatar
                avatar={cap?.avatar ?? 'helm'}
                name={label}
                size={16}
                accentColor={cap?.accentColor}
                flat
              />
            ),
            dotGrid: visual.dotGrid,
            showAttentionDot: visual.showAttentionDot,
            emphasizeTitle: visual.emphasizeTitle,
            paused: Boolean(cap?.paused),
          };
        }
        if (t.kind === 'session') {
          const jam = jamsById.get(t.sessionId);
          const label = (jam?.title || '').trim() || jam?.code || '独立会话';
          const askCount = liveAsksByJamId.get(t.sessionId) ?? 0;
          const visual = resolveThreadVisualStatus({
            status: jam?.status,
            needsYou: askCount > 0 || jam?.finalState === 'pending_user',
            unread: Boolean(jam?.unread),
          });
          return {
            label,
            titleAttr: jam?.workspacePath ? `${label} · ${jam.workspacePath}` : label,
            icon: <IconThread size={14} />,
            dotGrid: visual.dotGrid,
            showAttentionDot: visual.showAttentionDot,
            emphasizeTitle: visual.emphasizeTitle,
            paused: false,
          };
        }
        if (t.kind === 'needs_you') {
          const label = liveAskCount > 0 ? `待你审批 (${liveAskCount})` : '待你审批';
          return {
            label,
            titleAttr: label,
            icon: <IconInbox size={14} />,
            dotGrid: null,
            showAttentionDot: false,
            emphasizeTitle: liveAskCount > 0,
            paused: false,
          };
        }
        if (t.kind === 'settings') {
          const settingsLabel = (activeSettingsSectionTitle || '').trim() || '设置';
          return {
            label: settingsLabel,
            titleAttr: activeSettingsSectionTitle ? `设置 · ${settingsLabel}` : '设置',
            icon: <IconSettings size={14} />,
            dotGrid: null,
            showAttentionDot: false,
            emphasizeTitle: false,
            paused: false,
          };
        }
        return {
          label: '新会话',
          titleAttr: '新会话',
          icon: <IconNewThread size={14} />,
          dotGrid: null,
          showAttentionDot: false,
          emphasizeTitle: false,
          paused: false,
        };
      },
      [captainsById, jamsById, liveAsksByJamId, liveAskCount, activeSettingsSectionTitle, workingCrewCaptainIds],
    );

    const newTabShortcut = useMemo(() => formatShortcut('T'), []);

    const menuPosition = useMemo(() => {
      if (!contextMenu || typeof window === 'undefined') return null;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const left = Math.max(8, Math.min(contextMenu.x, vw - 208));
      const top = Math.max(8, Math.min(contextMenu.y, vh - 332));
      return { left, top };
    }, [contextMenu]);

    return (
      <div className={`capy-win-bar ${isCrowded ? 'is-crowded' : ''}`}>
        <div className="capy-win-tabs" data-crowded={isCrowded ? 'true' : 'false'}>
          <div
            ref={tabsTrackRef}
            className="capy-win-tabs-track"
            data-crowded={isCrowded ? 'true' : 'false'}
            role="tablist"
            aria-label="窗口选项卡"
          >
            {tabs.map((tab, idx) => {
              const isActive = tab.id === activeTabId;
              const isPinned = Boolean(tab.pinned);
              const isNarrowTab = narrowTabIds.has(tab.id);
              const info = describeTab(tab);
              const isDropBefore = dropTarget?.tabId === tab.id && dropTarget.pos === 'before';
              const isDropAfter = dropTarget?.tabId === tab.id && dropTarget.pos === 'after';
              const showClose = !isPinned;
              const hasStatusIndicator =
                Boolean(info.dotGrid) || info.showAttentionDot || info.paused;
              const cornerTone =
                info.dotGrid === 'failed'
                  ? 'failed'
                  : info.showAttentionDot
                    ? 'attention'
                    : info.dotGrid === 'working' || info.dotGrid === 'waiting'
                      ? 'working'
                      : null;

              return (
                <div
                  key={tab.id}
                  ref={(el) => {
                    if (el) tabRefs.current.set(tab.id, el);
                    else tabRefs.current.delete(tab.id);
                  }}
                  role="tab"
                  tabIndex={isActive ? 0 : -1}
                  aria-selected={isActive}
                  title={info.titleAttr}
                  draggable
                  data-narrow={isNarrowTab ? 'true' : 'false'}
                  className={`capy-win-tab @container/window-tab ${isActive ? 'active' : ''} ${
                    isPinned ? 'is-pinned' : ''
                  } ${info.paused ? 'is-paused' : ''} ${
                    isNarrowTab ? 'is-narrow' : ''
                  } ${draggingTabId === tab.id ? 'is-dragging' : ''} ${
                    isDropBefore ? 'is-drop-before' : ''
                  } ${isDropAfter ? 'is-drop-after' : ''}`}
                  onClick={() => onSelectTab(tab)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectTab(tab);
                      return;
                    }
                    if (tabs.length === 0) return;
                    let nextIdx: number | null = null;
                    if (e.key === 'ArrowRight') {
                      nextIdx = (idx + 1) % tabs.length;
                    } else if (e.key === 'ArrowLeft') {
                      nextIdx = (idx - 1 + tabs.length) % tabs.length;
                    } else if (e.key === 'Home') {
                      nextIdx = 0;
                    } else if (e.key === 'End') {
                      nextIdx = tabs.length - 1;
                    }
                    if (nextIdx !== null) {
                      e.preventDefault();
                      const nextTab = tabs[nextIdx];
                      if (nextTab) {
                        const nextEl = tabRefs.current.get(nextTab.id);
                        nextEl?.focus();
                        nextEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                      }
                    }
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1 && !isPinned) {
                      e.preventDefault();
                      e.stopPropagation();
                      onCloseTab(tab.id);
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const hasOthers = tabs.some((other) => !other.pinned && other.id !== tab.id);
                    const hasLeft = tabs.slice(0, idx).some((left) => !left.pinned);
                    const hasRight = tabs.slice(idx + 1).some((right) => !right.pinned);
                    const canCloseOne = !(tabs.length === 1 && tab.target.kind === 'new_session');
                    setContextMenu({
                      tabId: tab.id,
                      label: info.label,
                      targetKey: windowTabKey(tab.target),
                      pinned: isPinned,
                      canCloseOne,
                      hasOthers,
                      hasLeft,
                      hasRight,
                      x: e.clientX,
                      y: e.clientY,
                    });
                  }}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData(WIN_TAB_DRAG_MIME, tab.id);
                    setDraggingTabId(tab.id);
                  }}
                  onDragOver={(e) => {
                    const types = Array.from(e.dataTransfer?.types ?? []);
                    if (!draggingTabId && !types.includes(WIN_TAB_DRAG_MIME)) return;
                    const draggingTab = tabs.find((t) => t.id === draggingTabId);
                    if (draggingTab && Boolean(draggingTab.pinned) !== isPinned) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    if (dropTarget?.tabId !== tab.id || dropTarget.pos !== pos) {
                      setDropTarget({ tabId: tab.id, pos });
                    }
                  }}
                  onDrop={(e) => {
                    const sourceId = e.dataTransfer.getData(WIN_TAB_DRAG_MIME) || draggingTabId;
                    if (!sourceId) return;
                    e.preventDefault();
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    const pos: 'before' | 'after' =
                      e.clientX < rect.left + rect.width / 2 ? 'before' : 'after';
                    onReorder(sourceId, tab.id, pos);
                    setDraggingTabId(null);
                    setDropTarget(null);
                  }}
                  onDragEnd={() => {
                    setDraggingTabId(null);
                    setDropTarget(null);
                  }}
                >
                  <span className={`capy-win-tab-icon ${isActive ? 'is-active' : 'is-inactive'}`}>
                    {info.icon}
                    {cornerTone && (
                      <span
                        className={`capy-win-tab-corner-dot is-${cornerTone}`}
                        aria-hidden="true"
                      />
                    )}
                  </span>
                  {!isPinned && (
                    <OverflowFadeText className={`capy-win-tab-label ${info.emphasizeTitle ? 'is-unread' : ''}`}>
                      {info.label}
                    </OverflowFadeText>
                  )}

                  {hasStatusIndicator && (
                    <span className="capy-win-tab-status" aria-hidden="true">
                      {info.paused ? (
                        <IconPause size={12} className="capy-win-tab-paused-icon" />
                      ) : info.dotGrid ? (
                        <DotMatrix3x3
                          state={info.dotGrid}
                          tone={info.dotGrid === 'failed' ? 'danger' : 'muted'}
                        />
                      ) : null}
                      {info.showAttentionDot && <span className="capy-win-tab-dot is-unread" />}
                    </span>
                  )}

                  {showClose && (
                    <span className="capy-win-tab-close-mask mask-fade-l">
                      <button
                        type="button"
                        tabIndex={-1}
                        className="capy-win-tab-close"
                        title="关闭标签页"
                        aria-label={`关闭 ${info.label}`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={(e) => {
                          e.stopPropagation();
                          onCloseTab(tab.id);
                        }}
                      >
                        <IconClose size={14} />
                      </button>
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          <button
            type="button"
            className="capy-win-tab-add"
            aria-label="新建会话标签"
            title={`新建会话标签 (${newTabShortcut})`}
            onClick={onNewTab}
          >
            <IconPlus size={14} />
          </button>
        </div>

        <div className="capy-win-drag-fill" aria-hidden="true" />

        {contextMenu &&
          menuPosition &&
          typeof document !== 'undefined' &&
          createPortal(
            <div
              ref={menuRef}
              role="menu"
              className="popover-menu capy-win-tab-menu"
              style={{ left: menuPosition.left, top: menuPosition.top }}
            >
              <OverflowFadeText as="div" className="capy-menu-section-label">
                {contextMenu.label}
              </OverflowFadeText>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                onClick={() => {
                  onTogglePin(contextMenu.tabId);
                  setContextMenu(null);
                }}
              >
                <IconPin size={12.5} />
                <span>{contextMenu.pinned ? '取消固定标签页' : '固定标签页'}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                onClick={() => {
                  setContextMenu(null);
                  onNewTab();
                }}
              >
                <IconPlus size={12.5} />
                <span>新建标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!onDuplicateTab}
                onClick={() => {
                  const id = contextMenu.tabId;
                  setContextMenu(null);
                  onDuplicateTab?.(id);
                }}
              >
                <IconCopy size={12.5} />
                <span>复制标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                onClick={() => {
                  const { tabId, label, targetKey } = contextMenu;
                  setContextMenu(null);
                  if (onCopyTabLink) {
                    onCopyTabLink(tabId, label);
                  } else {
                    void copyTextSafe(`capy://tab/${targetKey}`);
                  }
                }}
              >
                <IconCopy size={12.5} />
                <span>复制链接</span>
              </button>
              <div className="capy-menu-divider" />
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!contextMenu.canCloseOne}
                onClick={() => {
                  onCloseTab(contextMenu.tabId);
                  setContextMenu(null);
                }}
              >
                <span>关闭</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!contextMenu.hasOthers}
                onClick={() => {
                  onCloseOthers(contextMenu.tabId);
                  setContextMenu(null);
                }}
              >
                <span>关闭其他标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!contextMenu.hasLeft || !onCloseLeft}
                onClick={() => {
                  const id = contextMenu.tabId;
                  setContextMenu(null);
                  onCloseLeft?.(id);
                }}
              >
                <span>关闭左侧标签页</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!contextMenu.hasRight}
                onClick={() => {
                  onCloseRight(contextMenu.tabId);
                  setContextMenu(null);
                }}
              >
                <span>关闭右侧标签页</span>
              </button>
              <div className="capy-menu-divider" />
              <button
                type="button"
                role="menuitem"
                className="capy-menu-item"
                disabled={!onMoveToNewWindow}
                onClick={() => {
                  const id = contextMenu.tabId;
                  setContextMenu(null);
                  onMoveToNewWindow?.(id);
                }}
              >
                <IconExternalLink size={12.5} />
                <span>移至新窗口</span>
              </button>
            </div>,
            document.body,
          )}
      </div>
    );
  },
);
