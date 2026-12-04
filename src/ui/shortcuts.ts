import type { ShortcutAction } from '../shared/protocol';
import { formatAltShortcut, formatShortcut, formatShortcutCombo } from './platform';

export type ShortcutCategory =
  | 'global'
  | 'navigation'
  | 'composer'
  | 'approval'
  | 'editor';

export interface ShortcutComboBase {
  key?: string;
  code?: string;
  ctrlOrMeta?: boolean;
  /** Require literal Control without Meta (e.g. Ctrl+Shift+F, Ctrl+Tab on macOS). */
  ctrlOnly?: boolean;
  alt?: boolean;
  shift?: boolean;
  allowInEditable?: boolean;
}

export interface ShortcutCombo extends ShortcutComboBase {
  alternatives?: readonly ShortcutComboBase[];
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
    keys: formatShortcutCombo('N', { ctrlOrMeta: true, alt: true }),
    description: '新建船长',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'new-thread',
    combo: { key: 'n', ctrlOrMeta: true, alt: true },
  },
  {
    id: 'new-session',
    keys: formatShortcutCombo('O', { ctrlOrMeta: true, shift: true }),
    description: '新建独立会话',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 'o', ctrlOrMeta: true, shift: true },
  },
  {
    id: 'new-tab',
    keys: formatShortcut('T'),
    description: '打开新标签页',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 't', ctrlOrMeta: true },
  },
  {
    id: 'close-tab',
    keys: formatShortcut('W'),
    description: '关闭当前非固定标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'w', ctrlOrMeta: true },
  },
  {
    id: 'tab-reopen',
    keys: formatShortcutCombo('T', { ctrlOrMeta: true, shift: true }),
    description: '重新打开最近关闭的标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 't', ctrlOrMeta: true, shift: true },
  },
  {
    id: 'tab-close-others',
    keys: formatShortcutCombo('W', { ctrlOrMeta: true, alt: true }),
    description: '关闭其他非固定标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'w', ctrlOrMeta: true, alt: true },
  },
  {
    id: 'tab-pin',
    keys: formatShortcutCombo('P', { ctrlOnly: true, shift: true }),
    description: '固定 / 取消固定当前标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'p', ctrlOnly: true, shift: true },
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
    id: 'sidebar-mode',
    keys: formatAltShortcut('S'),
    description: '切换左侧栏显示模式',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 's', alt: true },
  },
  {
    id: 'pane-toggle',
    keys: formatShortcutCombo('B', { ctrlOrMeta: true, shift: true }),
    description: '收起 / 展开右侧工作面板',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 'b', ctrlOrMeta: true, shift: true },
  },
  {
    id: 'pane-fullscreen',
    keys: formatShortcutCombo('F', { ctrlOnly: true, shift: true }),
    description: '切换右侧工作面板全屏',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 'f', ctrlOnly: true, shift: true },
  },
  {
    id: 'diffs-open',
    keys: formatShortcutCombo('G', { ctrlOrMeta: true, shift: true }),
    description: '打开工作区变更 Diff 面板',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 'g', ctrlOrMeta: true, shift: true },
  },
  {
    id: 'toast-focus',
    keys: formatAltShortcut('T'),
    description: '聚焦通知提示操作',
    category: 'global',
    categoryLabel: '全局与面板',
    combo: { key: 't', alt: true },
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
    keys: formatShortcutCombo('?', { ctrlOrMeta: true, shift: true }),
    description: '打开 / 关闭快捷键指南',
    category: 'global',
    categoryLabel: '全局与面板',
    action: 'toggle-shortcuts',
    combo: { key: '?', code: 'Slash', ctrlOrMeta: true, shift: true },
  },
  {
    id: 'nav-back',
    keys: formatShortcut('['),
    description: '返回上一历史视图',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: '[', code: 'BracketLeft', ctrlOrMeta: true },
  },
  {
    id: 'nav-forward',
    keys: formatShortcut(']'),
    description: '前进到下一历史视图',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: ']', code: 'BracketRight', ctrlOrMeta: true },
  },
  {
    id: 'tab-prev',
    keys: `${formatShortcutCombo('Tab', { ctrlOnly: true, shift: true })} / ${formatShortcutCombo('←', { ctrlOrMeta: true, alt: true })}`,
    description: '切换到上一个标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: {
      key: 'Tab',
      code: 'Tab',
      ctrlOnly: true,
      shift: true,
      alternatives: [{ key: 'ArrowLeft', ctrlOrMeta: true, alt: true }],
    },
  },
  {
    id: 'tab-next',
    keys: `${formatShortcutCombo('Tab', { ctrlOnly: true })} / ${formatShortcutCombo('→', { ctrlOrMeta: true, alt: true })}`,
    description: '切换到下一个标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: {
      key: 'Tab',
      code: 'Tab',
      ctrlOnly: true,
      alternatives: [{ key: 'ArrowRight', ctrlOrMeta: true, alt: true }],
    },
  },
  {
    id: 'pane-tab-prev',
    keys: formatShortcutCombo('←', { ctrlOrMeta: true, alt: true, shift: true }),
    description: '切换到上一个右侧面板标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'ArrowLeft', ctrlOrMeta: true, alt: true, shift: true },
  },
  {
    id: 'pane-tab-next',
    keys: formatShortcutCombo('→', { ctrlOrMeta: true, alt: true, shift: true }),
    description: '切换到下一个右侧面板标签页',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: 'ArrowRight', ctrlOrMeta: true, alt: true, shift: true },
  },
  {
    id: 'switch-tab',
    keys: formatShortcut('1..9'),
    description: '按序号快速切换标签页或船长',
    category: 'navigation',
    categoryLabel: '导航与切换',
  },
  {
    id: 'prev-tab',
    keys: formatAltShortcut('['),
    description: '切换到上一条待处理事项',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: '[', alt: true },
  },
  {
    id: 'next-tab',
    keys: formatAltShortcut(']'),
    description: '切换到下一条待处理事项',
    category: 'navigation',
    categoryLabel: '导航与切换',
    combo: { key: ']', alt: true },
  },
  {
    id: 'focus-composer',
    keys: formatShortcut('I'),
    description: '聚焦对话输入框',
    category: 'composer',
    categoryLabel: '对话输入',
    combo: { key: 'i', ctrlOrMeta: true, allowInEditable: true },
  },
  {
    id: 'composer-attach',
    keys: formatShortcut('/'),
    description: '添加文件或上下文附件',
    category: 'composer',
    categoryLabel: '对话输入',
    combo: { key: '/', code: 'Slash', ctrlOrMeta: true, allowInEditable: true },
  },
  {
    id: 'thread-stop',
    keys: formatShortcut('.'),
    description: '停止当前运行中的回合',
    category: 'composer',
    categoryLabel: '对话输入',
    combo: { key: '.', code: 'Period', ctrlOrMeta: true, allowInEditable: true },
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
    keys: 'Shift+Enter',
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

function matchesSingleShortcutCombo(e: KeyboardEvent, combo: ShortcutComboBase): boolean {
  if (combo.ctrlOnly) {
    if (!e.ctrlKey || e.metaKey) return false;
  } else {
    const wantCtrl = Boolean(combo.ctrlOrMeta);
    const hasCtrl = e.ctrlKey || e.metaKey;
    if (hasCtrl !== wantCtrl) return false;
  }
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

/** Match a DOM KeyboardEvent against a registered shortcut combo. */
export function matchesShortcutCombo(e: KeyboardEvent, combo: ShortcutCombo): boolean {
  if (matchesSingleShortcutCombo(e, combo)) return true;
  if (combo.alternatives) {
    for (const altCombo of combo.alternatives) {
      if (matchesSingleShortcutCombo(e, altCombo)) return true;
    }
  }
  return false;
}

/** Lookup helper for registered shortcuts by id. */
export function getShortcutById(id: string): ShortcutDefinition | undefined {
  return APP_SHORTCUTS.find((s) => s.id === id);
}

/** Return true when a global app-level shortcut is allowed to dispatch for the given KeyboardEvent. */
export function canDispatchAppShortcut(
  e: KeyboardEvent,
  opts?: { allowInModal?: boolean; allowInEditable?: boolean },
): boolean {
  if (e.isComposing || e.keyCode === 229) return false;
  if (!opts?.allowInModal && typeof document !== 'undefined' && document.querySelector('[aria-modal="true"]')) {
    return false;
  }
  if (!opts?.allowInEditable && typeof HTMLElement !== 'undefined') {
    const target = e.target;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target instanceof HTMLSelectElement ||
      (target instanceof HTMLElement &&
        (target.isContentEditable || Boolean(target.closest('[contenteditable="true"]'))))
    ) {
      return false;
    }
  }
  return true;
}

/** Find an active (non-reserved) App-level shortcut matching a KeyboardEvent. */
export function findMatchingAppShortcut(
  e: KeyboardEvent,
  isEditable: boolean,
): ShortcutDefinition | undefined {
  if (e.isComposing || e.keyCode === 229) return undefined;
  for (const def of APP_SHORTCUTS) {
    if (def.reserved || !def.combo) continue;
    if (matchesSingleShortcutCombo(e, def.combo)) {
      if (!isEditable || def.combo.allowInEditable) return def;
    }
    if (def.combo.alternatives) {
      for (const altCombo of def.combo.alternatives) {
        const allowEditable = altCombo.allowInEditable ?? def.combo.allowInEditable;
        if (isEditable && !allowEditable) continue;
        if (matchesSingleShortcutCombo(e, altCombo)) return def;
      }
    }
  }
  return undefined;
}
