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

export const MOD_KEY = isMacOS() ? '⌘' : 'Ctrl';
export const ALT_KEY = isMacOS() ? '⌥' : 'Alt';

export function formatShortcut(key: string): string {
  return isMacOS() ? `⌘${key}` : `Ctrl+${key}`;
}

export function formatAltShortcut(key: string): string {
  return isMacOS() ? `⌥${key}` : `Alt+${key}`;
}
