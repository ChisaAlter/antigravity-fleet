import type { ShortcutAction } from '../shared/protocol';
import { formatAltShortcut, formatShortcut, isMacOS } from './platform';

export type ShortcutCategory =
  | 'global'
  | 'navigation'
  | 'composer'
  | 'approval'
  | 'editor';

export interface ShortcutCombo {
  key?: string;
  code?: string;
  ctrlOrMeta?: boolean;
  alt?: boolean;
  shift?: boolean;
  allowInEditable?: boolean;
}

export interface ShortcutDefinition {
  id: string;
  keys: string;
  description: string;
  category: ShortcutCategory;
  categoryLabel: string;
  /** Native MyGo / App-level action dispatched by App.tsx. */
  action?: ShortcutAction;
  /** Optional DOM keyboard matching descriptor. */
  combo?: ShortcutCombo;
  /** Marked true for reserved shortcuts planned in upcoming phases. */
  reserved?: boolean;
}

export const SHORTCUT_CATEGORY_ORDER: Array<{
  category: ShortcutCategory;
  label: string;
}> = [
  { category: 'global', label: '全局与面板' },
  { category: 'navigation', label: '导航与切换' },
  { category: 'composer', label: '对话输入' },
  { category: 'approval', label: '审批与弹窗' },
  { category: 'editor', label: 'Drive 编辑器' },
];

/**
 * Single source of truth for all desktop/web shortcuts and help modal entries.
 * Composer key behavior aligns 1:1 with `ChatPane.tsx` (`Enter` send/queue,
 * `Shift+Enter` newline, `Alt+Enter` / `Ctrl+Enter` interrupt).
 */
export const APP_SHORTCUTS: readonly ShortcutDefinition[] = [
  {
    id: 'command-palette',
    keys: formatShortcut('K'),
    description: '打开 / 关闭全局命令面板',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'command-palette',
    combo: { key: 'k', ctrlOrMeta: true, allowInEditable: true },
  },
  {
    id: 'new-captain',
    keys: formatShortcut('N'),
    description: '新建船长',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'new-thread',
    combo: { key: 'n', ctrlOrMeta: true },
  },
  {
    id: 'new-session',
    keys: isMacOS() ? '⌘⇧N' : 'Ctrl + Shift + N',
    description: '新建独立会话（预留）',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 'n', ctrlOrMeta: true, shift: true },
    reserved: true,
  },
  {
    id: 'toggle-sidebar',
    keys: formatShortcut('B'),
    description: '收起 / 展开左侧栏',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'toggle-sidebar',
    combo: { key: 'b', ctrlOrMeta: true },
  },
  {
    id: 'open-settings',
    keys: formatShortcut(','),
    description: '打开设置',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'open-settings',
    combo: { key: ',', ctrlOrMeta: true },
  },
  {
    id: 'toggle-shortcuts',
    keys: formatShortcut('/'),
    description: '打开 / 关闭快捷键指南',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'toggle-shortcuts',
    combo: { key: '/', code: 'Slash', ctrlOrMeta: true },
  },
  {
    id: 'nav-back',
    keys: formatAltShortcut('←'),
    description: '返回上一历史视图',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'ArrowLeft', alt: true },
  },
  {
    id: 'nav-forward',
    keys: formatAltShortcut('→'),
    description: '前进到下一历史视图',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'ArrowRight', alt: true },
  },
  {
    id: 'switch-captain-slot',
    keys: formatShortcut('1..9'),
    description: '按序号快速切换船长（预留）',
    category: 'navigation',
    categoryLabel: '导航与切换',
    reserved: true,
  },
  {
    id: 'prev-tab',
    keys: formatAltShortcut('['),
    description: '切换到上一标签页（预留）',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: '[', alt: true },
    reserved: true,
  },
  {
    id: 'next-tab',
    keys: formatAltShortcut(']'),
    description: '切换到下一标签页（预留）',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: ']', alt: true },
    reserved: true,
  },
  {
    id: 'focus-composer',
    keys: formatShortcut('L'),
    description: '聚焦对话输入框（预留）',
    category: 'composer',
    categoryLabel: '对话输入',
    combo: { key: 'l', ctrlOrMeta: true, allowInEditable: true },
    reserved: true,
  },
  {
    id: 'composer-send',
    keys: 'Enter',
    description: '发送消息（运行中时自动排队待发）',
    category: 'composer',
    categoryLabel: '对话输入',
  },
  {
    id: 'composer-newline',
    keys: 'Shift + Enter',
    description: '在输入框中换行',
    category: 'composer',
    categoryLabel: '对话输入',
  },
  {
    id: 'composer-interrupt',
    keys: `${formatAltShortcut('Enter')} / ${formatShortcut('Enter')}`,
    description: `运行中时立即打断并发送（无内容时 ${formatShortcut('Enter')} 停止回合）`,
    category: 'composer',
    categoryLabel: '对话输入',
  },
  {
    id: 'ask-quick-respond',
    keys: `${formatAltShortcut('1')} / Esc`,
    description: '快捷批准 / 拒绝当前聚焦审批卡',
    category: 'approval',
    categoryLabel: '审批与弹窗',
  },
  {
    id: 'modal-submit',
    keys: formatShortcut('Enter'),
    description: '在弹窗表单中快速提交',
    category: 'approval',
    categoryLabel: '审批与弹窗',
  },
  {
    id: 'drive-save',
    keys: formatShortcut('S'),
    description: '在 Drive 编辑器中保存文档',
    category: 'editor',
    categoryLabel: 'Drive 编辑器',
  },
];

export interface ShortcutHelpSection {
  category: ShortcutCategory;
  label: string;
  items: ShortcutDefinition[];
}

/** Return shortcuts grouped in display order for the ShortcutsHelpModal. */
export function getShortcutHelpSections(includeReserved = true): ShortcutHelpSection[] {
  const source = includeReserved ? APP_SHORTCUTS : APP_SHORTCUTS.filter((s) => !s.reserved);
  return SHORTCUT_CATEGORY_ORDER.map(({ category, label }) => ({
    category,
    label,
    items: source.filter((item) => item.category === category),
  })).filter((sec) => sec.items.length > 0);
}

/** Match a DOM KeyboardEvent against a registered shortcut combo. */
export function matchesShortcutCombo(e: KeyboardEvent, combo: ShortcutCombo): boolean {
  const wantCtrl = Boolean(combo.ctrlOrMeta);
  const hasCtrl = e.ctrlKey || e.metaKey;
  if (hasCtrl !== wantCtrl) return false;
  if (e.altKey !== Boolean(combo.alt)) return false;
  if (e.shiftKey !== Boolean(combo.shift)) return false;

  if (combo.code && e.code === combo.code) {
    return true;
  }
  if (!combo.key) return false;
  if (combo.key.length === 1) {
    return e.key.toLowerCase() === combo.key.toLowerCase();
  }
  return e.key === combo.key;
}

/** Find an active (non-reserved) App-level shortcut matching a KeyboardEvent. */
export function findMatchingAppShortcut(
  e: KeyboardEvent,
  isEditable: boolean,
): ShortcutDefinition | undefined {
  for (const def of APP_SHORTCUTS) {
    if (def.reserved || !def.combo) continue;
    if (isEditable && !def.combo.allowInEditable) continue;
    if (matchesShortcutCombo(e, def.combo)) {
      return def;
    }
  }
  return undefined;
}
