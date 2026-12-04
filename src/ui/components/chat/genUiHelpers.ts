export type GenUiBridgeTab = 'overview' | 'tasks' | 'drive' | 'artifacts';

export type GenUiHostAction =
  | {
      type: 'fill_prompt';
      text: string;
      source?: string;
      context?: unknown;
    }
  | {
      type: 'send_prompt';
      text: string;
      requireConfirm?: boolean;
      source?: string;
      context?: unknown;
    }
  | {
      type: 'open_file';
      path: string;
      line?: number;
    }
  | {
      type: 'focus_crew';
      crewId?: string;
      crewCode?: string;
      openDiff?: boolean;
    }
  | {
      type: 'open_bridge_tab';
      tab: GenUiBridgeTab;
    }
  | {
      type: 'copy';
      text: string;
    };

const GENUI_STATE_CACHE = new Map<string, unknown>();
const MAX_GENUI_STATE_CACHE = 400;

export function getGenUiCachedState<T>(key: string | undefined, fallback: T): T {
  if (!key) return fallback;
  if (!GENUI_STATE_CACHE.has(key)) return fallback;
  const val = GENUI_STATE_CACHE.get(key) as T;
  GENUI_STATE_CACHE.delete(key);
  GENUI_STATE_CACHE.set(key, val);
  return val;
}

export function setGenUiCachedState<T>(key: string | undefined, value: T): void {
  if (!key) return;
  if (GENUI_STATE_CACHE.has(key)) {
    GENUI_STATE_CACHE.delete(key);
  } else if (GENUI_STATE_CACHE.size >= MAX_GENUI_STATE_CACHE) {
    const oldest = GENUI_STATE_CACHE.keys().next().value;
    if (oldest !== undefined) GENUI_STATE_CACHE.delete(oldest);
  }
  GENUI_STATE_CACHE.set(key, value);
}

export function resolvePathAgainstBase(rawPath: string, baseDir?: string): string {
  const cleaned = rawPath.trim();
  if (!cleaned) return '';
  if (/^file:\/\//i.test(cleaned)) {
    const withoutScheme = cleaned.replace(/^file:\/\//i, '').split('#')[0];
    let decoded = withoutScheme;
    try {
      decoded = decodeURIComponent(withoutScheme);
    } catch {
      // keep raw
    }
    return /^\/[A-Za-z]:/.test(decoded)
      ? decoded.slice(1).replace(/\//g, '\\')
      : /^[A-Za-z]:/.test(decoded)
        ? decoded.replace(/\//g, '\\')
        : decoded;
  }
  if (/^[A-Za-z]:[\\/]|^\/|^\\\\/.test(cleaned) || !baseDir?.trim()) {
    return cleaned;
  }
  const rel = cleaned.replace(/^\.[\\/]+/, '');
  const normBase = baseDir.trim().replace(/[\\/]+$/, '');
  const sep = normBase.includes('\\') && !normBase.startsWith('/') ? '\\' : '/';
  return `${normBase}${sep}${sep === '\\' ? rel.replace(/\//g, '\\') : rel.replace(/\\/g, '/')}`;
}
