import type { SidebarViewPrefs } from '../../shared/protocol';

const SIDEBAR_PREFS_STORAGE_KEY = 'agy-captain-sidebar-prefs-v1';
const SIDEBAR_WIDTH_MIN = 196;
const SIDEBAR_WIDTH_MAX = 380;

export function normalizeFsPath(p?: string | null): string {
  if (!p) return '';
  return p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function pathBasename(p?: string | null): string {
  if (!p) return '';
  const clean = p.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : clean;
}

export function isCaptainDrivePath(pathStr?: string | null, driveDir?: string | null): boolean {
  const norm = normalizeFsPath(pathStr);
  if (!norm) return true;
  const normDrive = normalizeFsPath(driveDir);
  if (normDrive && (norm === normDrive || norm.startsWith(`${normDrive}/`))) {
    return true;
  }
  if (/\/drives\/cap_[a-z0-9]+(?:\/|$)/i.test(norm)) {
    return true;
  }
  const base = norm.split('/').filter(Boolean).pop() || '';
  return /^cap_[0-9a-z]{10,}$/i.test(base);
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatPickFolderError(err: unknown): string {
  const rec = err as { code?: string; message?: string } | null;
  const msg = err instanceof Error ? err.message : rec?.message || String(err);
  if (rec?.code === 'FORBIDDEN') {
    return `所选目录无权访问（FORBIDDEN）：${msg}`;
  }
  return msg || '选择目录失败';
}

export function toAcpThoughtLevel(
  raw?: string | null,
): 'low' | 'medium' | 'high' | 'xhigh' | undefined {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'low' || val === 'medium' || val === 'high' || val === 'xhigh') {
    return val;
  }
  if (val === 'max') return 'xhigh';
  return undefined;
}

export function toEffortTier(raw?: string | null): 'low' | 'medium' | 'high' | 'max' | undefined {
  const val = (raw ?? '').trim().toLowerCase();
  if (val === 'low' || val === 'medium' || val === 'high' || val === 'max') {
    return val;
  }
  if (val === 'xhigh') return 'max';
  return undefined;
}

export function sanitizeSidebarPrefs(raw: unknown): SidebarViewPrefs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const out: SidebarViewPrefs = {};
  if (rec.mode === 'list' || rec.mode === 'grid') {
    out.mode = rec.mode;
  } else if (rec.mode === 'rail') {
    out.mode = 'list';
  }
  if (rec.density === 'comfortable' || rec.density === 'compact') {
    out.density = rec.density;
  }
  if (
    rec.sortBy === 'manual' ||
    rec.sortBy === 'recent' ||
    rec.sortBy === 'status' ||
    rec.sortBy === 'name'
  ) {
    out.sortBy = rec.sortBy;
  }
  if (rec.groupBy === 'none' || rec.groupBy === 'workspace' || rec.groupBy === 'status') {
    out.groupBy = rec.groupBy;
  }
  if (typeof rec.widthPx === 'number' && Number.isFinite(rec.widthPx) && rec.widthPx > 0) {
    out.widthPx = Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(rec.widthPx)));
  }
  if (Array.isArray(rec.collapsedCaptainIds)) {
    out.collapsedCaptainIds = rec.collapsedCaptainIds.filter(
      (id): id is string => typeof id === 'string' && id.trim().length > 0,
    );
  }
  if (typeof rec.archivedOpen === 'boolean') {
    out.archivedOpen = rec.archivedOpen;
  }
  return out;
}

export function loadLocalSidebarPrefs(): SidebarViewPrefs | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_PREFS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return sanitizeSidebarPrefs(parsed);
  } catch {
    return null;
  }
}

export function saveLocalSidebarPrefs(prefs: SidebarViewPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SIDEBAR_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
