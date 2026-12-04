import { useSyncExternalStore } from 'react';

const SAFE_HTTP_URL_RE = /^https?:\/\/\S+$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/g;

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyText(text));
  }
  return Promise.resolve(fallbackCopyText(text));
}

export function readDocumentIsDark(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.documentElement;
  return el.getAttribute('data-theme') === 'dark' || el.classList.contains('dark');
}

const darkModeListeners = new Set<() => void>();
let darkModeObserver: MutationObserver | null = null;
let cachedIsDark = false;

function subscribeDocumentDarkMode(listener: () => void): () => void {
  darkModeListeners.add(listener);
  if (typeof document !== 'undefined' && !darkModeObserver) {
    cachedIsDark = readDocumentIsDark();
    darkModeObserver = new MutationObserver(() => {
      const next = readDocumentIsDark();
      if (next !== cachedIsDark) {
        cachedIsDark = next;
        for (const cb of darkModeListeners) {
          cb();
        }
      }
    });
    darkModeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'class'],
    });
  }
  return () => {
    darkModeListeners.delete(listener);
    if (darkModeListeners.size === 0 && darkModeObserver) {
      darkModeObserver.disconnect();
      darkModeObserver = null;
    }
  };
}

function getDocumentDarkSnapshot(): boolean {
  const live = readDocumentIsDark();
  cachedIsDark = live;
  return live;
}

function getDocumentDarkServerSnapshot(): boolean {
  return false;
}

export function useDocumentDarkMode(): boolean {
  return useSyncExternalStore(
    subscribeDocumentDarkMode,
    getDocumentDarkSnapshot,
    getDocumentDarkServerSnapshot,
  );
}

export function isSafeHttpUrl(rawUrl: unknown): rawUrl is string {
  if (typeof rawUrl !== 'string') return false;
  const cleaned = rawUrl.replace(CONTROL_CHAR_RE, '').trim();
  if (!SAFE_HTTP_URL_RE.test(cleaned)) return false;
  try {
    const parsed = new URL(cleaned);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
