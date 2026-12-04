import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CaptainId,
  CaptainTask,
  DriveFileInfo,
  EventRecord,
  Jam,
  JamId,
  MessageEventPayload,
  TaskStatus,
  WorkspaceFileEntry,
} from '../../../shared/protocol';
import { bridge } from '../../bridge';

// ============================================================================
// 1. Draft Persistence (localStorage, throttled, capacity-capped)
// ============================================================================

export const DRAFTS_STORAGE_KEY = 'agy-captain-drafts-v1';
export const MAX_SAVED_DRAFTS = 40;
const DRAFT_THROTTLE_MS = 240;

export interface SavedDraftEntry {
  text: string;
  updatedAt: number;
}

type DraftStoreMap = Record<string, SavedDraftEntry>;

let cachedDraftStore: DraftStoreMap | null = null;
let draftStorageListenerBound = false;

function ensureDraftStorageListener(): void {
  if (draftStorageListenerBound || typeof window === 'undefined') return;
  draftStorageListenerBound = true;
  window.addEventListener('storage', (ev) => {
    if (ev.key === DRAFTS_STORAGE_KEY || ev.key === null) {
      cachedDraftStore = null;
    }
  });
}

function readDraftStore(): DraftStoreMap {
  if (typeof window === 'undefined') return {};
  ensureDraftStorageListener();
  if (cachedDraftStore !== null) return cachedDraftStore;
  try {
    const raw = window.localStorage.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) {
      cachedDraftStore = {};
      return cachedDraftStore;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      cachedDraftStore = {};
      return cachedDraftStore;
    }
    const out: DraftStoreMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || !v || typeof v !== 'object') continue;
      const rec = v as Partial<SavedDraftEntry>;
      if (typeof rec.text === 'string' && rec.text.length > 0) {
        out[k] = {
          text: rec.text,
          updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
        };
      }
    }
    cachedDraftStore = out;
    return cachedDraftStore;
  } catch {
    cachedDraftStore = {};
    return cachedDraftStore;
  }
}

function pruneDraftStore(map: DraftStoreMap, limit: number): DraftStoreMap {
  const entries = Object.entries(map).filter(([, v]) => v && typeof v.text === 'string' && v.text.length > 0);
  if (entries.length <= limit) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, limit));
}

function writeDraftStore(map: DraftStoreMap): void {
  const pruned = pruneDraftStore(map, MAX_SAVED_DRAFTS);
  cachedDraftStore = pruned;
  if (typeof window === 'undefined') return;
  const keys = Object.keys(pruned);
  try {
    if (keys.length === 0) {
      window.localStorage.removeItem(DRAFTS_STORAGE_KEY);
    } else {
      window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(pruned));
    }
  } catch {
    // Retry once with half capacity on QuotaExceededError
    try {
      const compact = pruneDraftStore(pruned, Math.max(8, Math.floor(MAX_SAVED_DRAFTS / 2)));
      cachedDraftStore = compact;
      window.localStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // Storage unavailable or strictly blocked; ignore gracefully
    }
  }
}

export function loadDraft(jamId: JamId): string {
  if (!jamId) return '';
  const store = readDraftStore();
  return store[jamId]?.text ?? '';
}

export function saveDraftNow(jamId: JamId, text: string): void {
  if (!jamId) return;
  const store = readDraftStore();
  if (!text) {
    if (!(jamId in store)) return;
    delete store[jamId];
    writeDraftStore(store);
    return;
  }
  store[jamId] = {
    text,
    updatedAt: Date.now(),
  };
  writeDraftStore(store);
}

export function clearDraft(jamId: JamId): void {
  if (!jamId) return;
  const store = readDraftStore();
  if (!(jamId in store)) return;
  delete store[jamId];
  writeDraftStore(store);
}

export function useComposerDraft(jamId: JamId): {
  draft: string;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  restoreDraft: (targetJamId: JamId, text: string) => void;
  clearPersistedDraft: (targetJamId?: JamId) => void;
  flushDraft: () => void;
} {
  const [draftState, setDraftState] = useState<{ jamId: JamId; text: string }>(() => ({
    jamId,
    text: loadDraft(jamId),
  }));

  const activeJamIdRef = useRef<JamId>(jamId);
  const pendingSaveRef = useRef<{ jamId: JamId; text: string } | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastWriteAtRef = useRef<number>(0);

  const flushDraft = useCallback(() => {
    if (timerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    if (!pending) return;
    pendingSaveRef.current = null;
    lastWriteAtRef.current = Date.now();
    saveDraftNow(pending.jamId, pending.text);
  }, []);

  const schedulePersist = useCallback(
    (targetJamId: JamId, text: string) => {
      if (!targetJamId) return;
      if (pendingSaveRef.current && pendingSaveRef.current.jamId !== targetJamId) {
        flushDraft();
      }
      pendingSaveRef.current = { jamId: targetJamId, text };
      if (typeof window === 'undefined') {
        flushDraft();
        return;
      }
      const elapsed = Date.now() - lastWriteAtRef.current;
      if (elapsed >= DRAFT_THROTTLE_MS && timerRef.current === null) {
        flushDraft();
        return;
      }
      if (timerRef.current === null) {
        const waitMs = Math.max(40, DRAFT_THROTTLE_MS - elapsed);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          flushDraft();
        }, waitMs);
      }
    },
    [flushDraft],
  );

  // Sync draft state when jamId changes, flushing any pending draft for the previous jam first
  useEffect(() => {
    if (activeJamIdRef.current !== jamId) {
      flushDraft();
      activeJamIdRef.current = jamId;
    }
    const restored = loadDraft(jamId);
    setDraftState((prev) =>
      prev.jamId === jamId && prev.text === restored ? prev : { jamId, text: restored },
    );
  }, [jamId, flushDraft]);

  // Flush on unmount and page lifecycle boundaries
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleFlush = () => flushDraft();
    window.addEventListener('beforeunload', handleFlush);
    window.addEventListener('pagehide', handleFlush);
    return () => {
      window.removeEventListener('beforeunload', handleFlush);
      window.removeEventListener('pagehide', handleFlush);
      flushDraft();
    };
  }, [flushDraft]);

  const setDraft = useCallback<React.Dispatch<React.SetStateAction<string>>>(
    (action) => {
      const currentJamId = activeJamIdRef.current;
      setDraftState((prev) => {
        const baseText = prev.jamId === currentJamId ? prev.text : loadDraft(currentJamId);
        const nextText = typeof action === 'function' ? action(baseText) : action;
        schedulePersist(currentJamId, nextText);
        if (prev.jamId === currentJamId && prev.text === nextText) return prev;
        return { jamId: currentJamId, text: nextText };
      });
    },
    [schedulePersist],
  );

  const clearPersistedDraft = useCallback((targetJamId?: JamId) => {
    const id = targetJamId ?? activeJamIdRef.current;
    if (pendingSaveRef.current?.jamId === id) {
      pendingSaveRef.current = null;
      if (timerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
    clearDraft(id);
    if (id === activeJamIdRef.current) {
      setDraftState((prev) => (prev.jamId === id && prev.text === '' ? prev : { jamId: id, text: '' }));
    }
  }, []);

  const restoreDraft = useCallback(
    (targetJamId: JamId, text: string) => {
      if (!targetJamId) return;
      if (targetJamId === activeJamIdRef.current) {
        setDraft(text);
        return;
      }
      saveDraftNow(targetJamId, text);
    },
    [setDraft],
  );

  const currentDraft = draftState.jamId === jamId ? draftState.text : loadDraft(jamId);

  return {
    draft: currentDraft,
    setDraft,
    restoreDraft,
    clearPersistedDraft,
    flushDraft,
  };
}

// ============================================================================
// 2. Prompt History Recall (ArrowUp / ArrowDown)
// ============================================================================

const MAX_PROMPT_HISTORY = 200;

/**
 * Extract deduplicated user prompts ordered newest-first (`[latest, ..., oldest]`).
 */
export function extractPromptHistory(events: EventRecord[], extraPrompts?: string[]): string[] {
  const ordered: string[] = [];
  for (const ev of events) {
    if (ev.type !== 'message') continue;
    const p = ev.payload as Partial<MessageEventPayload> | undefined;
    if (p?.actor?.type !== 'user') continue;
    const text = (p.text ?? '').trim();
    if (text) ordered.push(text);
  }
  if (extraPrompts) {
    for (const raw of extraPrompts) {
      const text = raw.trim();
      if (text) ordered.push(text);
    }
  }
  const seen = new Set<string>();
  const newestFirst: string[] = [];
  for (let i = ordered.length - 1; i >= 0; i--) {
    const item = ordered[i];
    if (seen.has(item)) continue;
    seen.add(item);
    newestFirst.push(item);
    if (newestFirst.length >= MAX_PROMPT_HISTORY) break;
  }
  return newestFirst;
}

export function isCaretOnFirstLine(value: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false;
  return !value.slice(0, Math.max(0, selectionStart)).includes('\n');
}

export function isCaretOnLastLine(value: string, selectionStart: number, selectionEnd: number): boolean {
  if (selectionStart !== selectionEnd) return false;
  return !value.slice(Math.max(0, selectionEnd)).includes('\n');
}

export function usePromptHistory(opts: {
  jamId: JamId;
  history: string[];
  draft: string;
  applyHistoryText: (text: string, caretPos: number) => void;
}): {
  handleHistoryKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => boolean;
  resetHistoryBrowsing: () => void;
} {
  const { jamId, history, draft, applyHistoryText } = opts;
  const cursorRef = useRef<number>(-1);
  const savedDraftRef = useRef<string>('');

  const resetHistoryBrowsing = useCallback(() => {
    cursorRef.current = -1;
    savedDraftRef.current = '';
  }, []);

  useEffect(() => {
    resetHistoryBrowsing();
  }, [jamId, resetHistoryBrowsing]);

  const handleHistoryKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return false;

      const el = e.currentTarget;
      const selStart = el.selectionStart ?? draft.length;
      const selEnd = el.selectionEnd ?? draft.length;

      if (e.key === 'ArrowUp') {
        if (history.length === 0) return false;
        if (cursorRef.current === -1) {
          if (draft.length > 0 && !isCaretOnFirstLine(draft, selStart, selEnd)) {
            return false;
          }
          savedDraftRef.current = draft;
          cursorRef.current = 0;
          const nextText = history[0];
          const firstNl = nextText.indexOf('\n');
          const caret = firstNl >= 0 ? firstNl : nextText.length;
          e.preventDefault();
          applyHistoryText(nextText, caret);
          return true;
        }
        if (draft.length > 0 && !isCaretOnFirstLine(draft, selStart, selEnd)) {
          return false;
        }
        if (cursorRef.current < history.length - 1) {
          cursorRef.current += 1;
          const nextText = history[cursorRef.current];
          const firstNl = nextText.indexOf('\n');
          const caret = firstNl >= 0 ? firstNl : nextText.length;
          e.preventDefault();
          applyHistoryText(nextText, caret);
          return true;
        }
        e.preventDefault();
        return true;
      }

      // ArrowDown: only handle when actively browsing history and caret is on last line
      if (cursorRef.current === -1) return false;
      if (draft.length > 0 && !isCaretOnLastLine(draft, selStart, selEnd)) {
        return false;
      }

      e.preventDefault();
      if (cursorRef.current > 0) {
        cursorRef.current -= 1;
        const nextText = history[cursorRef.current];
        applyHistoryText(nextText, nextText.length);
        return true;
      }
      const restored = savedDraftRef.current;
      cursorRef.current = -1;
      savedDraftRef.current = '';
      applyHistoryText(restored, restored.length);
      return true;
    },
    [history, draft, applyHistoryText],
  );

  return {
    handleHistoryKeyDown,
    resetHistoryBrowsing,
  };
}

// ============================================================================
// 3. @ Mention Grouped Completion Engine
// ============================================================================

export type MentionGroupKey = 'crew' | 'task' | 'drive' | 'file';

export interface CoreDriveDocDef {
  path: string;
  roleTag: string;
  description: string;
}

export const CORE_DRIVE_DOCS: CoreDriveDocDef[] = [
  { path: 'NOTES.md', roleTag: '工作笔记', description: '长期架构决策、踩坑记录与环境备注' },
  { path: 'DIGEST.md', roleTag: '简报', description: '阶段性进度总结与交接摘要' },
  { path: 'AGENTS.md', roleTag: '船长指令', description: '船长职责边界、调度原则与汇报风格' },
  { path: 'CREW.md', roleTag: '团队规范', description: '团队代码规范、测试命令与提交约定' },
];

export type MentionOption =
  | {
      id: string;
      group: 'crew';
      label: string;
      description: string;
      badge: string;
      insertText: string;
      canAttach: false;
      crew: Jam;
    }
  | {
      id: string;
      group: 'task';
      label: string;
      description: string;
      badge: string;
      insertText: string;
      canAttach: false;
      task: CaptainTask;
    }
  | {
      id: string;
      group: 'drive';
      label: string;
      description: string;
      badge?: string;
      insertText: string;
      canAttach: boolean;
      path: string;
      size?: number;
    }
  | {
      id: string;
      group: 'file';
      label: string;
      description: string;
      insertText: string;
      canAttach: boolean;
      file: WorkspaceFileEntry;
    };

export interface MentionSection {
  key: MentionGroupKey;
  label: string;
  items: Array<{ item: MentionOption; idx: number }>;
}

export interface MentionCatalog {
  items: MentionOption[];
  sections: MentionSection[];
}

const EMPTY_TASKS: CaptainTask[] = [];

function noopSubscribe(): () => void {
  return () => undefined;
}

function getEmptyTasks(): CaptainTask[] {
  return EMPTY_TASKS;
}

/**
 * Subscribe to the live BridgeStore task list for a given captain without altering parent props.
 */
export function useCaptainTasks(captainId?: CaptainId | null): CaptainTask[] {
  const cacheRef = useRef<{
    captainId: string | null;
    source: CaptainTask[] | undefined;
    result: CaptainTask[];
  }>({ captainId: null, source: undefined, result: EMPTY_TASKS });

  const subscribe = useCallback(
    (listener: () => void) => (captainId ? bridge.subscribe(listener) : noopSubscribe()),
    [captainId],
  );

  const getSnapshot = useCallback((): CaptainTask[] => {
    if (!captainId) return EMPTY_TASKS;
    const allTasks = bridge.getState().snapshot?.tasks;
    const cache = cacheRef.current;
    if (cache.captainId === captainId && cache.source === allTasks) {
      return cache.result;
    }
    const nextFiltered = allTasks ? allTasks.filter((t) => t.captainId === captainId) : EMPTY_TASKS;
    const nextResult = nextFiltered.length > 0 ? nextFiltered : EMPTY_TASKS;
    if (
      cache.captainId === captainId &&
      cache.result.length === nextResult.length &&
      cache.result.every((t, idx) => t === nextResult[idx])
    ) {
      cache.source = allTasks;
      return cache.result;
    }
    cache.captainId = captainId;
    cache.source = allTasks;
    cache.result = nextResult;
    return nextResult;
  }, [captainId]);

  return useSyncExternalStore(subscribe, getSnapshot, getEmptyTasks);
}

const CREW_STATUS_LABEL: Record<string, string> = {
  working: '执行中',
  waiting: '待确认',
  done: '已完成',
  error: '失败',
  idle: '待命',
};

const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  needs_you: '需要你',
  in_progress: '进行中',
  in_review: '待验收',
  waiting: '等待阻塞',
  todo: '待办',
  done: '已完成',
  canceled: '已取消',
};

const TASK_STATUS_SORT_ORDER: Record<TaskStatus, number> = {
  needs_you: 0,
  in_progress: 1,
  in_review: 2,
  waiting: 3,
  todo: 4,
  done: 5,
  canceled: 6,
};

export function buildMentionCatalog(params: {
  query: string;
  isCaptainContext: boolean;
  isUsingDriveOnly: boolean;
  canAttachDriveDocs: boolean;
  crewList: Jam[];
  tasks: CaptainTask[];
  driveFiles: DriveFileInfo[];
  workspaceFiles: WorkspaceFileEntry[];
}): MentionCatalog {
  const {
    query,
    isCaptainContext,
    isUsingDriveOnly,
    canAttachDriveDocs,
    crewList,
    tasks,
    driveFiles,
    workspaceFiles,
  } = params;

  const q = query.trim().toLowerCase();
  const matches = (...fields: Array<string | undefined | null>) => {
    if (!q) return true;
    return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(q));
  };

  const items: MentionOption[] = [];
  const sections: MentionSection[] = [];

  const pushSection = (key: MentionGroupKey, label: string, groupItems: MentionOption[]) => {
    if (groupItems.length === 0) return;
    const indexed = groupItems.map((item) => {
      const idx = items.length;
      items.push(item);
      return { item, idx };
    });
    sections.push({ key, label, items: indexed });
  };

  // Group 1: Non-archived Crew under current Captain (@CREW-N)
  if (isCaptainContext) {
    const activeCrew = crewList
      .filter((c) => c.status !== 'archived')
      .filter((c) => matches(c.code, c.title, c.crewRole, CREW_STATUS_LABEL[c.status]))
      .slice(0, q ? 12 : 8)
      .map<MentionOption>((crew) => ({
        id: `crew:${crew.id}`,
        group: 'crew',
        label: `@${crew.code}`,
        description: crew.title && crew.title !== crew.code ? crew.title : '后台船员',
        badge: CREW_STATUS_LABEL[crew.status] ?? crew.status,
        insertText: `@${crew.code}`,
        canAttach: false,
        crew,
      }));
    pushSection('crew', '船员', activeCrew);
  }

  // Group 2: Tasks associated with current Captain (TSK-N)
  if (isCaptainContext) {
    const sortedTasks = [...tasks]
      .filter((t) =>
        matches(t.code, t.title, t.description, TASK_STATUS_LABEL[t.status] ?? t.status),
      )
      .sort((a, b) => {
        const orderDiff =
          (TASK_STATUS_SORT_ORDER[a.status] ?? 9) - (TASK_STATUS_SORT_ORDER[b.status] ?? 9);
        if (orderDiff !== 0) return orderDiff;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .slice(0, q ? 14 : 8)
      .map<MentionOption>((task) => ({
        id: `task:${task.id}`,
        group: 'task',
        label: task.code,
        description: task.title || '未命名任务',
        badge: TASK_STATUS_LABEL[task.status] ?? task.status,
        insertText: task.code,
        canAttach: false,
        task,
      }));
    pushSection('task', '任务', sortedTasks);
  }

  // Group 3: Captain Drive Docs (NOTES.md, DIGEST.md, AGENTS.md, CREW.md + dynamic Drive files)
  const driveDocPaths = new Set<string>();
  if (isCaptainContext) {
    const driveOptions: MentionOption[] = [];
    const driveFileByPath = new Map<string, DriveFileInfo>();
    for (const df of driveFiles) {
      if (!df.isDir && df.path) {
        driveFileByPath.set(df.path.replace(/\\/g, '/').toLowerCase(), df);
      }
    }

    for (const core of CORE_DRIVE_DOCS) {
      const norm = core.path.toLowerCase();
      driveDocPaths.add(norm);
      const matchedLive = driveFileByPath.get(norm);
      if (!matches(core.path, core.roleTag, core.description)) continue;
      driveOptions.push({
        id: `drive:${core.path}`,
        group: 'drive',
        label: core.path,
        description: core.description,
        badge: core.roleTag,
        insertText: `@${core.path}`,
        canAttach: canAttachDriveDocs,
        path: core.path,
        size: matchedLive?.size,
      });
    }

    for (const df of driveFiles) {
      if (df.isDir || !df.path) continue;
      const cleanPath = df.path.replace(/\\/g, '/');
      const norm = cleanPath.toLowerCase();
      if (driveDocPaths.has(norm)) continue;
      driveDocPaths.add(norm);
      if (!matches(cleanPath, df.category)) continue;
      driveOptions.push({
        id: `drive:${cleanPath}`,
        group: 'drive',
        label: cleanPath,
        description: df.category ? `Drive · ${df.category}` : 'Drive 文档',
        insertText: `@${cleanPath}`,
        canAttach: canAttachDriveDocs,
        path: cleanPath,
        size: df.size,
      });
      if (driveOptions.length >= (q ? 12 : 8)) break;
    }

    pushSection('drive', 'Drive 文档', driveOptions);
  }

  // Group 4: Workspace Files (supports path-only insertion vs attach file content)
  const fileOptions: MentionOption[] = [];
  for (const file of workspaceFiles) {
    if (isUsingDriveOnly) {
      const norm = file.path.replace(/\\/g, '/').toLowerCase();
      if (driveDocPaths.has(norm)) continue;
    }
    fileOptions.push({
      id: `file:${file.path}`,
      group: 'file',
      label: file.path,
      description: file.isDir ? '目录' : '工作区文件',
      insertText: `@${file.path}`,
      canAttach: !file.isDir,
      file,
    });
  }
  pushSection(
    'file',
    isCaptainContext && isUsingDriveOnly ? '其他工作区 / Drive 文件' : '工作区文件',
    fileOptions,
  );

  return { items, sections };
}

export function findMentionSpanAtCursor(
  value: string,
  cursorPos: number,
): { start: number; end: number; query: string } | null {
  const pos = Math.max(0, Math.min(cursorPos, value.length));
  const before = value.slice(0, pos);
  const match = /(?:^|\s)@([^\s]*)$/.exec(before);
  if (!match) return null;
  const atOffset = before.lastIndexOf('@');
  if (atOffset < 0) return null;
  return { start: atOffset, end: pos, query: match[1] ?? '' };
}

export function applyMentionInsertion(
  value: string,
  cursorPos: number,
  insertText: string,
): { nextValue: string; nextCursor: number } {
  const match = findMentionSpanAtCursor(value, cursorPos);
  if (match) {
    const after = value.slice(match.end);
    const needsSpace = !after || !/^\s/.test(after);
    const inserted = needsSpace ? `${insertText} ` : insertText;
    const nextValue = `${value.slice(0, match.start)}${inserted}${after}`;
    return {
      nextValue,
      nextCursor: match.start + inserted.length,
    };
  }
  const prefix = value && !/\s$/.test(value) ? `${value} ` : value;
  const nextValue = `${prefix}${insertText} `;
  return {
    nextValue,
    nextCursor: nextValue.length,
  };
}
