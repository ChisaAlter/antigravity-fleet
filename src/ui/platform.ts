type MyGoWindow = Window & {
  mygo?: {
    platform?: string;
  };
};

type NavigatorWithUAData = Navigator & {
  userAgentData?: {
    platform?: string;
  };
};

let cachedIsMac: boolean | null = null;

/**
 * Detects whether the UI is running on macOS / Darwin, preferring MyGo's native
 * platform bridge metadata and falling back to browser navigator platform strings.
 */
export function isMacOS(): boolean {
  if (cachedIsMac !== null) {
    return cachedIsMac;
  }
  if (typeof window !== 'undefined') {
    const mygoPlatform = (window as MyGoWindow).mygo?.platform;
    if (typeof mygoPlatform === 'string' && mygoPlatform.trim().length > 0) {
      cachedIsMac = mygoPlatform.toLowerCase() === 'darwin';
      return cachedIsMac;
    }
  }
  if (typeof navigator !== 'undefined') {
    const nav = navigator as NavigatorWithUAData;
    const raw = nav.userAgentData?.platform || nav.platform || nav.userAgent || '';
    cachedIsMac = /mac|darwin/i.test(raw);
    return cachedIsMac;
  }
  cachedIsMac = false;
  return cachedIsMac;
}

export interface ShortcutDisplayModifiers {
  ctrlOrMeta?: boolean;
  ctrlOnly?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export function formatShortcut(key: string): string {
  return isMacOS() ? `⌘${key}` : `Ctrl+${key}`;
}

export function formatAltShortcut(key: string): string {
  return isMacOS() ? `⌥${key}` : `Alt+${key}`;
}

/** Format a multi-modifier shortcut without stray spaces around `+`. */
export function formatShortcutCombo(key: string, mods: ShortcutDisplayModifiers = {}): string {
  if (isMacOS()) {
    const parts: string[] = [];
    if (mods.ctrlOrMeta) parts.push('⌘');
    if (mods.ctrlOnly) parts.push('⌃');
    if (mods.alt) parts.push('⌥');
    if (mods.shift) parts.push('⇧');
    parts.push(key);
    return parts.join('');
  }
  const parts: string[] = [];
  if (mods.ctrlOrMeta || mods.ctrlOnly) parts.push('Ctrl');
  if (mods.alt) parts.push('Alt');
  if (mods.shift) parts.push('Shift');
  parts.push(key);
  return parts.join('+');
}
